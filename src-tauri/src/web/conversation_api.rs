//! Thin HTTP adapters for the shared Conversation application service.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::IntoResponse,
    Extension, Json,
};
use serde::{Deserialize, Serialize};

use crate::conversation::migration::{RecoveryActionResult, RecoveryAuthorizationClass};
use crate::conversation::{
    ConversationAggregateMutationOutcome, ConversationApplicationService, ConversationId,
    ExecutionTarget, LegacyConversationKey, LegacyConversationResolution, ProjectAttachment,
};
use crate::web::auth::{status_for_code, RemoteAccessAuthority, RemoteCapability, RemotePrincipal};
use crate::web::fs_api::IpcBody;
use crate::web::ws::AppState;
use serde_json::{json, Value};

fn service(state: &AppState) -> Result<Arc<ConversationApplicationService>, (String, String)> {
    state.conversation.clone().ok_or_else(|| {
        (
            "CONVERSATION_SERVICE_UNAVAILABLE".to_string(),
            "bootstrap-published Conversation application service is unavailable".to_string(),
        )
    })
}

fn parse_host_error(error: String) -> (String, String) {
    match error.split_once(':') {
        Some((code, detail)) if !code.is_empty() && !code.contains(' ') => {
            (code.to_string(), detail.to_string())
        }
        _ => ("ACP_CORE".to_string(), error),
    }
}

async fn host_conversation<T: serde::de::DeserializeOwned>(
    state: &AppState,
    method: &str,
    params: Value,
) -> Result<T, (String, String)> {
    let value = state
        .acp
        .conversation_request(method, params)
        .await
        .map_err(parse_host_error)?;
    serde_json::from_value(value).map_err(|error| ("ACP_CORE".to_string(), error.to_string()))
}

fn prefer_core_for_read(state: &AppState) -> bool {
    let acp = state.acp.acp_service();
    acp.core_client().is_some() || (state.conversation.is_none() && state.acp.is_core_backed())
}

fn prefer_core_for_write(state: &AppState) -> bool {
    let acp = state.acp.acp_service();
    acp.core_client().is_some()
        || acp.is_lazy_core()
        || (state.conversation.is_none() && state.acp.is_core_backed())
}

pub async fn host_status(
    State(state): State<AppState>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
) -> impl IntoResponse {
    if let Err(error) = require(&authority, &principal, RemoteCapability::Read) {
        return respond(Err(error));
    }
    if prefer_core_for_read(&state) {
        return respond(
            host_conversation(
                &state,
                crate::core::acp::METHOD_CONVERSATION_HOST_STATUS,
                Value::Null,
            )
            .await
            .map(redact_host_status),
        );
    }
    match service(&state) {
        Ok(service) => respond(
            service
                .host_status()
                .map(redact_host_status)
                .map_err(|error| (error.code, error.detail)),
        ),
        Err(error) => respond(Err(error)),
    }
}

pub async fn list(
    State(state): State<AppState>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
) -> impl IntoResponse {
    if let Err(error) = require(&authority, &principal, RemoteCapability::Read) {
        return respond(Err(error));
    }
    if prefer_core_for_read(&state) {
        return respond(
            host_conversation(
                &state,
                crate::core::acp::METHOD_CONVERSATION_LIST,
                Value::Null,
            )
            .await,
        );
    }
    match service(&state) {
        Ok(service) => respond(Ok(service.list_conversations())),
        Err(error) => respond(Err(error)),
    }
}

pub async fn get(
    State(state): State<AppState>,
    Path(conversation_id): Path<String>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
) -> impl IntoResponse {
    let result = match require(&authority, &principal, RemoteCapability::Read)
        .and_then(|()| parse_id(&conversation_id))
    {
        Err(error) => Err(error),
        Ok(conversation_id) if prefer_core_for_read(&state) => {
            host_conversation(
                &state,
                crate::core::acp::METHOD_CONVERSATION_GET,
                json!({ "conversationId": conversation_id }),
            )
            .await
        }
        Ok(conversation_id) => match service(&state) {
            Ok(service) => service
                .get_conversation(conversation_id)
                .map_err(|error| (error.code, error.detail)),
            Err(error) => Err(error),
        },
    };
    respond(result)
}

pub async fn current_binding(
    State(state): State<AppState>,
    Path(conversation_id): Path<String>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
) -> impl IntoResponse {
    let result = match require(&authority, &principal, RemoteCapability::Read)
        .and_then(|()| parse_id(&conversation_id))
    {
        Err(error) => Err(error),
        Ok(conversation_id) if prefer_core_for_read(&state) => {
            host_conversation(
                &state,
                crate::core::acp::METHOD_CONVERSATION_GET_BINDING,
                json!({ "conversationId": conversation_id }),
            )
            .await
        }
        Ok(conversation_id) => match service(&state) {
            Ok(service) => service
                .current_binding(conversation_id)
                .map_err(|error| (error.code, error.detail)),
            Err(error) => Err(error),
        },
    };
    respond(result)
}

pub async fn open(
    State(state): State<AppState>,
    Path(conversation_id): Path<String>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
) -> impl IntoResponse {
    let result = match require(&authority, &principal, RemoteCapability::Read)
        .and_then(|()| parse_id(&conversation_id))
    {
        Ok(conversation_id) if prefer_core_for_read(&state) => {
            host_conversation(
                &state,
                crate::core::acp::METHOD_CONVERSATION_OPEN,
                json!({ "conversationId": conversation_id }),
            )
            .await
        }
        Ok(conversation_id) => match service(&state) {
            Ok(service) => service
                .open_conversation(conversation_id)
                .await
                .map_err(|error| (error.code, error.detail)),
            Err(error) => Err(error),
        },
        Err(error) => Err(error),
    };
    respond(result)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenameRequest {
    title: String,
}

pub async fn rename(
    State(state): State<AppState>,
    Path(conversation_id): Path<String>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
    Json(request): Json<RenameRequest>,
) -> impl IntoResponse {
    let result = match require(&authority, &principal, RemoteCapability::Mutate)
        .and_then(|()| parse_id(&conversation_id))
    {
        Ok(conversation_id) if prefer_core_for_write(&state) => {
            host_conversation(
                &state,
                crate::core::acp::METHOD_CONVERSATION_RENAME,
                json!({
                    "conversationId": conversation_id,
                    "title": request.title,
                }),
            )
            .await
        }
        Ok(conversation_id) => match service(&state) {
            Ok(service) => service
                .rename_conversation(conversation_id, request.title)
                .await
                .map_err(|error| (error.code, error.detail)),
            Err(error) => Err(error),
        },
        Err(error) => Err(error),
    };
    respond(result)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AttachProjectRequest {
    expected_revision: u64,
    attachment: ProjectAttachment,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DetachProjectRequest {
    expected_revision: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateExecutionTargetRequest {
    expected_revision: u64,
    execution_target: ExecutionTarget,
}

pub async fn attach_project(
    State(state): State<AppState>,
    Path(conversation_id): Path<String>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
    body: Bytes,
) -> impl IntoResponse {
    if let Err(error) = require(&authority, &principal, RemoteCapability::Mutate) {
        return respond::<ConversationAggregateMutationOutcome>(Err(error));
    }
    let conversation_id = match parse_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return respond::<ConversationAggregateMutationOutcome>(Err(error)),
    };
    let request: AttachProjectRequest = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return respond::<ConversationAggregateMutationOutcome>(Err((
                "VALIDATION_ERROR".to_string(),
                format!("payload validation failed: {error}"),
            )))
        }
    };
    let result = if prefer_core_for_write(&state) {
        host_conversation(
            &state,
            crate::core::acp::METHOD_CONVERSATION_ATTACH_PROJECT,
            json!({
                "conversationId": conversation_id,
                "expectedRevision": request.expected_revision,
                "attachment": request.attachment,
            }),
        )
        .await
    } else {
        match service(&state) {
            Ok(service) => service
                .attach_project(
                    conversation_id,
                    request.expected_revision,
                    request.attachment,
                )
                .await
                .map_err(|error| (error.code, error.detail)),
            Err(error) => Err(error),
        }
    };
    respond(result)
}

pub async fn detach_project(
    State(state): State<AppState>,
    Path(conversation_id): Path<String>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
    body: Bytes,
) -> impl IntoResponse {
    if let Err(error) = require(&authority, &principal, RemoteCapability::Mutate) {
        return respond::<ConversationAggregateMutationOutcome>(Err(error));
    }
    let conversation_id = match parse_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return respond::<ConversationAggregateMutationOutcome>(Err(error)),
    };
    let request: DetachProjectRequest = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return respond::<ConversationAggregateMutationOutcome>(Err((
                "VALIDATION_ERROR".to_string(),
                format!("payload validation failed: {error}"),
            )))
        }
    };
    let result = if prefer_core_for_write(&state) {
        host_conversation(
            &state,
            crate::core::acp::METHOD_CONVERSATION_DETACH_PROJECT,
            json!({
                "conversationId": conversation_id,
                "expectedRevision": request.expected_revision,
            }),
        )
        .await
    } else {
        match service(&state) {
            Ok(service) => service
                .detach_project(conversation_id, request.expected_revision)
                .await
                .map_err(|error| (error.code, error.detail)),
            Err(error) => Err(error),
        }
    };
    respond(result)
}

pub async fn update_execution_target(
    State(state): State<AppState>,
    Path(conversation_id): Path<String>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
    body: Bytes,
) -> impl IntoResponse {
    if let Err(error) = require(&authority, &principal, RemoteCapability::Mutate) {
        return respond::<ConversationAggregateMutationOutcome>(Err(error));
    }
    let conversation_id = match parse_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return respond::<ConversationAggregateMutationOutcome>(Err(error)),
    };
    let request: UpdateExecutionTargetRequest = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return respond::<ConversationAggregateMutationOutcome>(Err((
                "VALIDATION_ERROR".to_string(),
                format!("payload validation failed: {error}"),
            )))
        }
    };
    let result = if prefer_core_for_write(&state) {
        host_conversation(
            &state,
            crate::core::acp::METHOD_CONVERSATION_UPDATE_EXECUTION_TARGET,
            json!({
                "conversationId": conversation_id,
                "expectedRevision": request.expected_revision,
                "executionTarget": request.execution_target,
            }),
        )
        .await
    } else {
        match service(&state) {
            Ok(service) => service
                .update_execution_target(
                    conversation_id,
                    request.expected_revision,
                    request.execution_target,
                )
                .await
                .map_err(|error| (error.code, error.detail)),
            Err(error) => Err(error),
        }
    };
    respond(result)
}

pub async fn resolve_legacy(
    State(state): State<AppState>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
    body: Bytes,
) -> impl IntoResponse {
    if let Err(error) = require(&authority, &principal, RemoteCapability::Read) {
        return respond::<LegacyConversationResolution>(Err(error));
    }
    let request: LegacyConversationKey = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return respond::<LegacyConversationResolution>(Err((
                "VALIDATION_ERROR".to_string(),
                format!("payload validation failed: {error}"),
            )))
        }
    };
    let result = if prefer_core_for_read(&state) {
        let params = serde_json::to_value(&request).unwrap_or(Value::Null);
        host_conversation(
            &state,
            crate::core::acp::METHOD_CONVERSATION_RESOLVE_LEGACY_ID,
            params,
        )
        .await
    } else {
        match service(&state) {
            Ok(service) => service
                .resolve_legacy_conversation_id(request)
                .map_err(|error| (error.code, error.detail)),
            Err(error) => Err(error),
        }
    };
    respond(result)
}

pub async fn resolve_recovery(
    State(state): State<AppState>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
    body: Bytes,
) -> impl IntoResponse {
    let request: crate::conversation::migration::ResolveRecoveryItemRequest =
        match serde_json::from_slice(&body) {
            Ok(value) => value,
            Err(error) => {
                return respond::<RecoveryActionResult>(Err((
                    "VALIDATION_ERROR".to_string(),
                    format!("payload validation failed: {error}"),
                )))
            }
        };
    let is_mutation = request.action.authorization() == RecoveryAuthorizationClass::Mutation;
    let capability = if is_mutation {
        RemoteCapability::Mutate
    } else {
        RemoteCapability::RecoveryInspect
    };
    if let Err(error) = require(&authority, &principal, capability) {
        return respond::<RecoveryActionResult>(Err(error));
    }
    let use_core = if is_mutation {
        prefer_core_for_write(&state)
    } else {
        prefer_core_for_read(&state)
    };
    let result = if use_core {
        host_conversation(
            &state,
            crate::core::acp::METHOD_CONVERSATION_RECOVERY_RESOLVE,
            json!({ "request": request }),
        )
        .await
    } else {
        match service(&state) {
            Ok(service) => service
                .resolve_recovery_item(request)
                .await
                .map_err(|error| (error.code, error.detail)),
            Err(error) => Err(error),
        }
    };
    respond(result)
}

fn require(
    authority: &RemoteAccessAuthority,
    principal: &RemotePrincipal,
    capability: RemoteCapability,
) -> Result<(), (String, String)> {
    authority
        .authorize(principal, capability)
        .map_err(|error| (error.code().to_string(), error.to_string()))
}

fn redact_host_status(
    mut status: crate::conversation::application::ConversationHostStatus,
) -> crate::conversation::application::ConversationHostStatus {
    for item in &mut status.recovery_items {
        item.source_paths.clear();
        item.source_sha256.clear();
        item.candidate_facts.clear();
        item.provenance.clear();
    }
    status
}

fn parse_id(value: &str) -> Result<ConversationId, (String, String)> {
    ConversationId::parse_path_component(value)
        .map_err(|error| ("CONVERSATION_INVALID_ID".to_string(), error.to_string()))
}

fn respond<T: Serialize>(result: Result<T, (String, String)>) -> (StatusCode, Json<IpcBody<T>>) {
    match result {
        Ok(value) => (StatusCode::OK, Json(IpcBody::ok(value))),
        Err((code, detail)) => (status_for_code(&code), Json(IpcBody::err(detail, code))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conversation::contracts::{
        parse_created_at_utc, AgentSessionBinding, AgentSessionBindingState, ConversationCreator,
        ConversationLifecycleState, ConversationRecordV2, CreationPartition, ExecutionTarget,
        AGENT_SESSION_BINDING_SCHEMA_VERSION, CONVERSATION_SCHEMA_VERSION,
    };
    use crate::conversation::migration::{
        CreatedAtSource, IdentityDecision, MigrationHostMode, MigrationMapEntryV1, MigrationMapV1,
        MigrationPhase, ReaderPrecedence, RecoveryItemV1, MIGRATION_MAP_SCHEMA_VERSION,
    };
    use crate::conversation::{
        ConversationMutation, ConversationReader, ConversationRepository, ConversationWriter,
        LegacyConversationReader, SessionWorkspaceService,
    };
    use crate::web::ws::HistoryMode;
    use axum::body::Body;
    use axum::extract::ConnectInfo;
    use axum::http::Request;
    use axum::routing::{get, post};
    use std::net::SocketAddr;
    use tower::ServiceExt;
    use uuid::Uuid;

    const ID: &str = "018f7a1c-1b4d-7c8a-9f01-0123456789ab";

    async fn state_with_repository() -> (tempfile::TempDir, Arc<ConversationRepository>, AppState) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp
            .path()
            .canonicalize()
            .unwrap()
            .join("state/conversations/v2");
        let (repository, _) = ConversationRepository::open(root).unwrap();
        let writer = ConversationWriter::for_test(Arc::clone(&repository));
        let id = ConversationId::parse(ID).unwrap();
        let created_at = parse_created_at_utc("2026-08-15T09:45:15.123Z").unwrap();
        writer
            .create_conversation(
                ConversationRecordV2 {
                    schema_version: CONVERSATION_SCHEMA_VERSION,
                    conversation_id: id,
                    created_at_utc: created_at,
                    creation_partition: CreationPartition::from_created_at(created_at),
                    workspace_cwd: "/visible/conversation".to_string(),
                    execution_target: ExecutionTarget::Workspace,
                    project_attachment: None,
                    lifecycle_state: ConversationLifecycleState::Ready,
                    backend: crate::conversation::ConversationBackend::Agent,
                    last_seq: 0,
                    created_by: ConversationCreator::Legacy,
                    title: None,
                    title_source: None,
                },
                ConversationMutation::CreateConversation,
            )
            .await
            .unwrap();
        let reader = Arc::new(ConversationReader::new(
            Arc::clone(&repository),
            LegacyConversationReader::default(),
            ReaderPrecedence::ConversationV2Only,
        ));
        let map = MigrationMapV1 {
            schema_version: MIGRATION_MAP_SCHEMA_VERSION,
            operation_id: Uuid::new_v4(),
            entries: vec![MigrationMapEntryV1 {
                source_key: "legacy_chat_history:0:payloads/history-one.json".to_string(),
                legacy_storage_key: Some("storage-one".to_string()),
                legacy_agent_session_id: Some("agent-session-one".to_string()),
                conversation_id: id,
                identity_decision: IdentityDecision::AllocatedInvalidUuid,
                created_at_source: Some(CreatedAtSource::HostMetadata),
                source_record_sha256: "a".repeat(64),
            }],
        };
        let workspace = Arc::new(SessionWorkspaceService::new(Arc::clone(&writer)));
        let conversation = Arc::new(ConversationApplicationService::new(
            reader,
            writer,
            workspace,
            &map,
            MigrationHostMode::Standalone,
            MigrationPhase::Finalized,
            ReaderPrecedence::ConversationV2Only,
        ));
        let pty = crate::web::test_pty_manager();
        let relay = Arc::new(crate::web::sink::WsRelaySink::new());
        (
            temp,
            repository,
            AppState {
                acp: crate::core::AcpWebHostHandle::in_process(
                    Arc::new(crate::acp::AcpManager::new(vec![])),
                    Arc::clone(&relay),
                ),
                terminal: crate::core::TerminalServiceHandle::in_process(Arc::clone(&pty)),
                terminal_events: pty.terminal_events(),
                cwd_tracker: pty.cwd_tracker(),
                git_tracker: pty.git_tracker(),
                exit_code_tracker: pty.exit_code_tracker(),
                pty,
                relay,
                registry: Arc::new(crate::web::ProjectRegistry::new()),
                registry_persistence: None,
                projects_file: None,
                history_mode: HistoryMode::LiveOnly,
                conversation: Some(conversation),
                conversation_creation: None,
                workspace_manifest: None,
                acp_catalog: None,
                acp_install: None,
                memory_index: None,
                skills_hub: None,
                store: None,
                project_root: Arc::new(parking_lot::RwLock::new(std::env::temp_dir())),
            },
        )
    }

    async fn state() -> (tempfile::TempDir, AppState) {
        let (temp, _repository, state) = state_with_repository().await;
        (temp, state)
    }

    async fn state_with_bound_session() -> (tempfile::TempDir, AppState) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp
            .path()
            .canonicalize()
            .unwrap()
            .join("state/conversations/v2");
        let (repository, _) = ConversationRepository::open(root).unwrap();
        let writer = ConversationWriter::for_test(Arc::clone(&repository));
        let id = ConversationId::parse(ID).unwrap();
        let created_at = parse_created_at_utc("2026-08-15T09:45:15.123Z").unwrap();
        writer
            .create_conversation(
                ConversationRecordV2 {
                    schema_version: CONVERSATION_SCHEMA_VERSION,
                    conversation_id: id,
                    created_at_utc: created_at,
                    creation_partition: CreationPartition::from_created_at(created_at),
                    workspace_cwd: "/visible/conversation".to_string(),
                    execution_target: ExecutionTarget::Workspace,
                    project_attachment: None,
                    lifecycle_state: ConversationLifecycleState::Ready,
                    backend: crate::conversation::ConversationBackend::Agent,
                    last_seq: 0,
                    created_by: ConversationCreator::Legacy,
                    title: None,
                    title_source: None,
                },
                ConversationMutation::CreateConversation,
            )
            .await
            .unwrap();
        writer
            .bind_agent_session(
                id,
                AgentSessionBinding {
                    schema_version: AGENT_SESSION_BINDING_SCHEMA_VERSION,
                    binding_id: Uuid::new_v4(),
                    agent_session_id: "opaque/phone-binding".to_string(),
                    runtime_agent_id: "claude-acp".to_string(),
                    stable_agent_namespace: "config:acp-registry:claude-acp".to_string(),
                    execution_cwd: "/visible/conversation".to_string(),
                    bound_at_utc: created_at,
                    state: AgentSessionBindingState::Active,
                },
                created_at,
            )
            .await
            .unwrap();
        let reader = Arc::new(ConversationReader::new(
            Arc::clone(&repository),
            LegacyConversationReader::default(),
            ReaderPrecedence::ConversationV2Only,
        ));
        let map = MigrationMapV1 {
            schema_version: MIGRATION_MAP_SCHEMA_VERSION,
            operation_id: Uuid::new_v4(),
            entries: vec![],
        };
        let workspace = Arc::new(SessionWorkspaceService::new(Arc::clone(&writer)));
        let conversation = Arc::new(ConversationApplicationService::new(
            reader,
            writer,
            workspace,
            &map,
            MigrationHostMode::Standalone,
            MigrationPhase::Finalized,
            ReaderPrecedence::ConversationV2Only,
        ));
        let pty = crate::web::test_pty_manager();
        let relay = Arc::new(crate::web::sink::WsRelaySink::new());
        (
            temp,
            AppState {
                acp: crate::core::AcpWebHostHandle::in_process(
                    Arc::new(crate::acp::AcpManager::new(vec![])),
                    Arc::clone(&relay),
                ),
                terminal: crate::core::TerminalServiceHandle::in_process(Arc::clone(&pty)),
                terminal_events: pty.terminal_events(),
                cwd_tracker: pty.cwd_tracker(),
                git_tracker: pty.git_tracker(),
                exit_code_tracker: pty.exit_code_tracker(),
                pty,
                relay,
                registry: Arc::new(crate::web::ProjectRegistry::new()),
                registry_persistence: None,
                projects_file: None,
                history_mode: HistoryMode::LiveOnly,
                conversation: Some(conversation),
                conversation_creation: None,
                workspace_manifest: None,
                acp_catalog: None,
                acp_install: None,
                memory_index: None,
                skills_hub: None,
                store: None,
                project_root: Arc::new(parking_lot::RwLock::new(std::env::temp_dir())),
            },
        )
    }

    fn app(state: AppState) -> axum::Router {
        let authority = Arc::new(RemoteAccessAuthority::for_tests("conversation-api-token"));
        let principal = authority.verify_bearer("conversation-api-token").unwrap();
        axum::Router::new()
            .route("/conversations/host-status", get(host_status))
            .route("/conversations", get(list))
            .route("/conversations/resolve-legacy", post(resolve_legacy))
            .route("/conversations/{conversationId}", get(super::get))
            .route(
                "/conversations/{conversationId}/binding",
                get(super::current_binding),
            )
            .route("/conversations/{conversationId}/open", post(open))
            .route("/conversation-recovery/resolve", post(resolve_recovery))
            .with_state(state)
            .layer(Extension(principal))
            .layer(Extension(authority))
    }

    async fn json<T: serde::de::DeserializeOwned>(response: axum::response::Response) -> T {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn list_get_open_status_and_exact_legacy_route_share_camel_case_envelopes() {
        let (_temp, state) = state().await;
        let app = app(state);
        let list_response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/conversations")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let list_body: IpcBody<Vec<ConversationRecordV2>> = json(list_response).await;
        assert!(list_body.success);
        assert_eq!(list_body.data.unwrap()[0].conversation_id.to_string(), ID);

        let binding_response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/conversations/{ID}/binding"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let binding_body: IpcBody<crate::conversation::ConversationBindingSnapshot> =
            json(binding_response).await;
        assert!(binding_body.success);
        let snapshot = binding_body.data.unwrap();
        assert_eq!(snapshot.conversation_id.to_string(), ID);
        assert!(snapshot.binding.is_none());

        for (source_kind, value) in [
            ("legacyStorageKey", "storage-one"),
            ("legacyAgentSessionId", "agent-session-one"),
            ("legacyChatHistoryId", "history-one"),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/conversations/resolve-legacy")
                        .header("content-type", "application/json")
                        .body(Body::from(
                            serde_json::to_vec(&serde_json::json!({
                                "sourceKind": source_kind,
                                "value": value
                            }))
                            .unwrap(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            let body: IpcBody<LegacyConversationResolution> = json(response).await;
            assert!(body.success);
            assert_eq!(body.data.unwrap().canonical_route, format!("#/c/{ID}"));
        }
    }

    #[tokio::test]
    async fn current_binding_returns_active_agent_session() {
        let (_temp, state) = state_with_bound_session().await;
        let response = app(state)
            .oneshot(
                Request::builder()
                    .uri(format!("/conversations/{ID}/binding"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let body: IpcBody<crate::conversation::ConversationBindingSnapshot> = json(response).await;
        assert!(body.success);
        let snapshot = body.data.unwrap();
        assert_eq!(snapshot.conversation_id.to_string(), ID);
        let binding = snapshot.binding.expect("active binding");
        assert_eq!(binding.agent_session_id, "opaque/phone-binding");
        assert_eq!(binding.runtime_agent_id, "claude-acp");
    }

    fn seed_recovery(repository: &ConversationRepository) -> RecoveryItemV1 {
        use crate::conversation::migration::{
            RecoveryKind, RecoveryProvenanceV1, RecoveryQueueV1, RecoverySeverity,
        };
        let item = RecoveryItemV1::new(
            RecoveryKind::AmbiguousWorkspaceManifest,
            RecoverySeverity::Warning,
            vec!["legacy_workspace_manifests/0/shared.json".to_string()],
            vec![ConversationId::parse(ID).unwrap()],
            vec!["e".repeat(64)],
            vec![serde_json::json!({"candidate":"preserved"})],
            vec![RecoveryProvenanceV1 {
                source_kind: "legacy_workspace_manifests".to_string(),
                relative_path: "legacy_workspace_manifests/0/shared.json".to_string(),
                sha256: "e".repeat(64),
                preserved_read_only: true,
            }],
        );
        let state_root = repository
            .root()
            .parent()
            .and_then(std::path::Path::parent)
            .unwrap();
        RecoveryQueueV1::new(Uuid::new_v4(), vec![item.clone()])
            .persist(
                &state_root
                    .join("conversation-migrations")
                    .join("workspace-recovery-v1"),
            )
            .unwrap();
        item
    }

    #[tokio::test]
    async fn recovery_actions_and_remote_forbidden_use_exact_shared_contract() {
        let cases = [
            ("inspect", serde_json::json!({}), None),
            (
                "associateConversation",
                serde_json::json!({"conversationId":ID}),
                Some("21aee10a-56b8-4624-a5e7-586c25dc8d1f"),
            ),
            (
                "startEmptyWorkspace",
                serde_json::json!({"conversationId":ID,"expectedWorkspaceRevision":null}),
                Some("d70c2b93-71bc-4df0-85a5-15bd1b7cf452"),
            ),
            (
                "dismissPreservedSource",
                serde_json::json!({"reasonCode":"deferLegacyProjection"}),
                Some("b025313d-df5d-4254-af4f-535b47ea570f"),
            ),
        ];
        for (action, payload, idempotency_key) in cases {
            let (_temp, repository, state) = state_with_repository().await;
            let item = seed_recovery(&repository);
            let mut request = serde_json::json!({
                "recoveryId":item.recovery_id,
                "expectedRevision":item.revision,
                "action":action,
                "payload":payload
            });
            if let Some(key) = idempotency_key {
                request
                    .as_object_mut()
                    .unwrap()
                    .insert("idempotencyKey".to_string(), serde_json::json!(key));
            }
            let response = app(state)
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/conversation-recovery/resolve")
                        .header("content-type", "application/json")
                        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3000))))
                        .body(Body::from(serde_json::to_vec(&request).unwrap()))
                        .unwrap(),
                )
                .await
                .unwrap();
            let body: IpcBody<RecoveryActionResult> = json(response).await;
            assert!(body.success, "{action}: {:?}", body.error);
            let result = body.data.unwrap();
            assert_eq!(serde_json::to_value(result.action).unwrap(), action);
            assert_eq!(result.source_paths, item.source_paths);
            assert_eq!(result.source_sha256, item.source_sha256);
            assert_eq!(result.candidate_facts, item.candidate_facts);
            assert_eq!(result.provenance, item.provenance);
        }

        let (_temp, repository, state) = state_with_repository().await;
        let item = seed_recovery(&repository);
        let response = app(state)
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/conversation-recovery/resolve")
                    .extension(ConnectInfo(SocketAddr::from(([192, 168, 1, 5], 3000))))
                    .body(Body::from(
                        serde_json::to_vec(&serde_json::json!({
                            "recoveryId":item.recovery_id,
                            "expectedRevision":item.revision,
                            "idempotencyKey":"21aee10a-56b8-4624-a5e7-586c25dc8d1f",
                            "action":"associateConversation",
                            "payload":{"conversationId":ID}
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let body: IpcBody<RecoveryActionResult> = json(response).await;
        assert!(
            body.success,
            "authenticated proxy requests must not rely on peer IP"
        );
    }

    #[tokio::test]
    async fn legacy_not_found_and_payload_validation_keep_stable_codes() {
        let (_temp, state) = state().await;
        let app = app(state);
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/conversations/resolve-legacy")
                    .body(Body::from(
                        r#"{"sourceKind":"legacyStorageKey","value":"missing"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let body: IpcBody<LegacyConversationResolution> = json(response).await;
        assert_eq!(body.code.as_deref(), Some("CONVERSATION_NOT_FOUND"));

        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/conversations/resolve-legacy")
                    .body(Body::from(
                        r#"{"sourceKind":"legacy_storage_key","value":"x"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body: IpcBody<LegacyConversationResolution> = json(response).await;
        assert_eq!(body.code.as_deref(), Some("VALIDATION_ERROR"));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn web_remote_lazy_core_reads_zero_spawn_writes_lazy_start_and_reads_switch_to_core() {
        use crate::conversation::{
            ConversationBootstrap, SessionWorkspaceLocator, SessionWorkspaceProjectionState,
            SessionWorkspaceV1,
        };
        use crate::core::acp::{run_acp_core_with_roots, AcpCoreClient};
        use crate::core::{CoreEndpoint, CoreError, CoreRole};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let profile = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let state_root = profile.path().canonicalize().unwrap();
        let workspace_root = workspace.path().canonicalize().unwrap();

        // Seed one canonical conversation on disk before the GUI boots read-only.
        let seeded_id = ConversationId::parse(ID).unwrap();
        {
            let seed_bootstrap = ConversationBootstrap::run(
                crate::conversation_roots::desktop(state_root.clone(), workspace_root.clone()),
                MigrationHostMode::Desktop,
            )
            .expect("seed bootstrap");
            let created_at = parse_created_at_utc("2026-08-15T09:45:15.123Z").unwrap();
            let partition = CreationPartition::from_created_at(created_at);
            let canonical_ws_dir = SessionWorkspaceLocator::new(workspace_root.clone())
                .expect("workspace locator")
                .workspace_dir(seeded_id, &partition)
                .expect("canonical workspace dir");
            std::fs::create_dir_all(&canonical_ws_dir).unwrap();
            seed_bootstrap
                .writer
                .create_conversation(
                    ConversationRecordV2 {
                        schema_version: CONVERSATION_SCHEMA_VERSION,
                        conversation_id: seeded_id,
                        created_at_utc: created_at,
                        creation_partition: partition,
                        workspace_cwd: canonical_ws_dir.to_string_lossy().into_owned(),
                        execution_target: ExecutionTarget::Workspace,
                        project_attachment: None,
                        lifecycle_state: ConversationLifecycleState::Ready,
                        backend: crate::conversation::ConversationBackend::Agent,
                        last_seq: 0,
                        created_by: ConversationCreator::Legacy,
                        title: Some("Initial Disk Title".to_string()),
                        title_source: None,
                    },
                    ConversationMutation::CreateConversation,
                )
                .await
                .unwrap();
        }

        // Open read-only bootstrap just like desktop lazy-core mode in lib.rs.
        let read_only = ConversationBootstrap::open_read_only(
            crate::conversation_roots::desktop(state_root.clone(), workspace_root.clone()),
            MigrationHostMode::Desktop,
        )
        .expect("read-only bootstrap");

        // Configure a lazy AcpServiceHandle whose launcher starts a real in-process ACP Core.
        let launches = Arc::new(AtomicUsize::new(0));
        let server_slot: Arc<tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>> =
            Arc::new(tokio::sync::Mutex::new(None));
        let acp_handle = crate::core::AcpServiceHandle::lazy_core();
        {
            let launches = Arc::clone(&launches);
            let server_slot = Arc::clone(&server_slot);
            let state_root = state_root.clone();
            let workspace_root = workspace_root.clone();
            acp_handle.set_core_launcher(Arc::new(move || {
                let launches = Arc::clone(&launches);
                let server_slot = Arc::clone(&server_slot);
                let state_root = state_root.clone();
                let workspace_root = workspace_root.clone();
                Box::pin(async move {
                    launches.fetch_add(1, Ordering::SeqCst);
                    let endpoint = CoreEndpoint::for_profile(&state_root, CoreRole::AcpCore);
                    let srv_state = state_root.clone();
                    let srv_ws = workspace_root.clone();
                    let task = tokio::spawn(async move {
                        if let Err(error) = run_acp_core_with_roots(srv_state, srv_ws).await {
                            panic!("test run_acp_core_with_roots failed: {error:?}");
                        }
                    });
                    *server_slot.lock().await = Some(task);
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
                    loop {
                        match AcpCoreClient::connect(&endpoint).await {
                            Ok(client) => return Ok(Arc::new(client)),
                            Err(_) if tokio::time::Instant::now() < deadline => {
                                tokio::time::sleep(Duration::from_millis(25)).await;
                            }
                            Err(error) => {
                                return Err(CoreError::InvalidRequest(format!(
                                    "test acp core did not start: {error}"
                                )))
                            }
                        }
                    }
                })
            }));
        }

        let relay = Arc::new(crate::web::sink::WsRelaySink::new());
        let acp_host = crate::core::resolve_acp_web_host_with_read_only(
            &acp_handle,
            Some(Arc::clone(&relay)),
            Some(Arc::clone(&read_only.persistence_adapter)),
            Some(Arc::new(
                crate::memory_index::service::MemoryIndexService::new(state_root.clone()),
            )),
        )
        .expect("lazy core web host");
        let pty = crate::web::test_pty_manager();
        let state = AppState {
            acp: acp_host.clone(),
            terminal: crate::core::TerminalServiceHandle::in_process(Arc::clone(&pty)),
            terminal_events: pty.terminal_events(),
            cwd_tracker: pty.cwd_tracker(),
            git_tracker: pty.git_tracker(),
            exit_code_tracker: pty.exit_code_tracker(),
            pty,
            relay,
            registry: Arc::new(crate::web::ProjectRegistry::new()),
            registry_persistence: None,
            projects_file: None,
            history_mode: HistoryMode::Server,
            conversation: Some(Arc::clone(&read_only.application)),
            conversation_creation: None,
            workspace_manifest: None,
            acp_catalog: None,
            acp_install: None,
            memory_index: Some(Arc::new(
                crate::memory_index::service::MemoryIndexService::new(state_root.clone()),
            )),
            skills_hub: None,
            store: None,
            project_root: Arc::new(parking_lot::RwLock::new(workspace_root.clone())),
        };

        let authority = Arc::new(RemoteAccessAuthority::for_tests("lazy-core-web-token"));
        let principal = authority.verify_bearer("lazy-core-web-token").unwrap();
        let router = axum::Router::new()
            .route("/conversations", get(list))
            .route("/conversations/{conversationId}", get(super::get))
            .route("/conversations/{conversationId}/rename", post(rename))
            .route(
                "/conversations/{conversationId}/workspace",
                get(crate::web::session_workspace_api::get)
                    .post(crate::web::session_workspace_api::write),
            )
            .with_state(state.clone())
            .layer(Extension(principal))
            .layer(Extension(authority));

        // 1. Before Core starts: pure HTTP reads + CoreAcpWebHost history reads succeed with 0 launches.
        let list_res = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/conversations")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list_res.status(), StatusCode::OK);
        let list_body: IpcBody<Vec<ConversationRecordV2>> = json(list_res).await;
        assert!(list_body.success);
        let records = list_body.data.unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].title.as_deref(), Some("Initial Disk Title"));

        let ws_get_res = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/conversations/{ID}/workspace"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ws_get_res.status(), StatusCode::OK);

        let history_entries = acp_host
            .history_list()
            .await
            .expect("read-only history_list must succeed before core starts");
        assert!(history_entries.is_array());
        assert_eq!(
            launches.load(Ordering::SeqCst),
            0,
            "pure reads must never start lazy --acp-core"
        );
        assert!(acp_handle.core_client().is_none());

        // 2. Write operation (rename) lazily starts Core and succeeds (no LEGACY_COMPATIBILITY_READ_ONLY).
        let rename_res = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/conversations/{ID}/rename"))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"title":"Renamed Via Lazy Core"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rename_res.status(), StatusCode::OK);
        let rename_body: IpcBody<ConversationRecordV2> = json(rename_res).await;
        assert!(
            rename_body.success,
            "rename must succeed via Core instead of LEGACY_COMPATIBILITY_READ_ONLY: {:?}",
            rename_body.code
        );
        assert_eq!(
            rename_body.data.as_ref().and_then(|r| r.title.as_deref()),
            Some("Renamed Via Lazy Core")
        );
        assert_eq!(
            launches.load(Ordering::SeqCst),
            1,
            "write must lazily launch ACP Core exactly once"
        );
        assert!(acp_handle.core_client().is_some());

        // Write workspace through Core as well.
        let workspace_doc = SessionWorkspaceV1 {
            schema_version: 1,
            conversation_id: seeded_id,
            revision: 0,
            updated_at_utc: String::new(),
            update_identity: Some("web-lazy-test".to_string()),
            topology: None,
            active_pane_id: None,
            resources: Vec::new(),
            projection_state: SessionWorkspaceProjectionState::Native,
        };
        let ws_write_res = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/conversations/{ID}/workspace"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&json!({
                            "basedRevision": null,
                            "workspace": workspace_doc,
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ws_write_res.status(), StatusCode::OK);
        let ws_write_body: Value = json(ws_write_res).await;
        assert_eq!(ws_write_body["success"], json!(true));
        assert_eq!(ws_write_body["data"]["status"], json!("updated"));
        assert_eq!(ws_write_body["data"]["revision"], json!(1));

        // 3. After Core starts, reads transparently switch to Core and see the new title & workspace!
        let get_after = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/conversations/{ID}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(get_after.status(), StatusCode::OK);
        let get_after_body: IpcBody<ConversationRecordV2> = json(get_after).await;
        assert_eq!(
            get_after_body.data.as_ref().and_then(|r| r.title.as_deref()),
            Some("Renamed Via Lazy Core"),
            "reads after Core starts must transparently switch to core_client() instead of stale read-only snapshot"
        );

        let ws_get_after = router
            .oneshot(
                Request::builder()
                    .uri(format!("/conversations/{ID}/workspace"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ws_get_after.status(), StatusCode::OK);
        let ws_get_after_body: Value = json(ws_get_after).await;
        assert_eq!(ws_get_after_body["data"]["status"], json!("loaded"));
        assert_eq!(ws_get_after_body["data"]["workspace"]["revision"], json!(1));

        // Cleanly shut down the test Core server so zero background tasks remain.
        if let Some(client) = acp_handle.core_client() {
            let _ = client.shutdown().await;
        }
        let task = server_slot.lock().await.take();
        if let Some(task) = task {
            let _ = tokio::time::timeout(Duration::from_secs(10), task).await;
        }
    }
}
