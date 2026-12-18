//! Narrow ACP + relay host used by the shared-live web layer.
//!
//! Two implementations:
//! - [`InProcessAcpWebHost`] — today's standalone/fallback path (direct
//!   `AcpManager` + `WsRelaySink` calls).
//! - [`CoreAcpWebHost`] — desktop Core mode (ACP Core IPC). Durable
//!   admission stays inside the Core; the GUI keeps a live-only
//!   [`WsRelaySink`] fed by [`CoreRelayHost`] so `/ws` subscribe/replay
//!   keep the existing `WsRelaySink` API (smaller diff than trait-ifying
//!   every relay call site in `web/ws.rs`).

use super::acp::{
    AcpCoreClient, ACP_CONNECTION_CHANGED_EVENT, METHOD_ANSWER_QUESTION, METHOD_AUTHENTICATE,
    METHOD_CANCEL_PROMPT, METHOD_CLOSE_SESSION, METHOD_COMPOSER_CONTROLS,
    METHOD_CONVERSATION_ID_FOR_SESSION, METHOD_DISPOSE_EPHEMERAL_SESSION, METHOD_HISTORY_CURSOR,
    METHOD_HISTORY_GET, METHOD_HISTORY_GET_PAGE, METHOD_HISTORY_LIST, METHOD_HISTORY_OPEN,
    METHOD_IS_EPHEMERAL_SESSION, METHOD_IS_TURN_ACTIVE, METHOD_LIST_RUNNING_NAMESPACES,
    METHOD_LIST_SESSIONS, METHOD_LOAD_SESSION, METHOD_NEW_SESSION, METHOD_OWNS_SESSION,
    METHOD_PERMISSION_INFO, METHOD_QUESTION_INFO, METHOD_REGISTER_CONVERSATION_BINDING,
    METHOD_REGISTER_DISCOVERED_SESSION, METHOD_RESPOND_PERMISSION, METHOD_RESUME_SESSION,
    METHOD_RETIRE_SESSION, METHOD_SEND_PROMPT, METHOD_SET_CONFIG_OPTION, METHOD_SET_MODE,
    METHOD_SET_MODEL, METHOD_SET_PERMISSION_POLICY, METHOD_SPAWN_AGENT,
    METHOD_STABLE_AGENT_NAMESPACE, METHOD_WAIT_TURN_IDLE,
};
use super::acp_handles::AcpServiceHandle;
use super::ipc::CoreError;
use crate::acp::config::{AgentConfig, AgentId, PermissionPolicy, SessionId};
use crate::acp::manager::{
    NewSessionOutcome, SessionCreationContext, SessionReopenOutcome, SpawnOutcome,
};
use crate::acp::AcpManager;
use crate::conversation::ConversationId;
use crate::web::sink::{AcpEvent, EventSink, WsRelaySink};
use agent_client_protocol::schema::v1::{
    ContentBlock, ListSessionsResponse, McpServer, SessionConfigOption, StopReason,
};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::oneshot;

/// Stable error when shared-live cannot resolve either an in-process stack
/// or a Core-backed host.
pub const SHARED_LIVE_UNAVAILABLE: &str = "SHARED_LIVE_UNAVAILABLE";

/// Agent + session owning an outstanding permission or question request.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequestInfo {
    pub agent_id: AgentId,
    pub session_id: String,
}

/// Prompt turn that has been accepted and is awaiting completion.
pub struct HostStartedPrompt {
    completion: oneshot::Receiver<Result<StopReason, String>>,
}

/// Manager + relay methods the web layer actually calls.
#[async_trait]
pub trait AcpWebHost: Send + Sync {
    fn in_process_manager(&self) -> Option<Arc<AcpManager>>;
    fn live_relay(&self) -> Arc<WsRelaySink>;
    fn acp_service(&self) -> AcpServiceHandle;
    fn has_persisted_history(&self) -> bool;
    fn is_core_backed(&self) -> bool {
        self.in_process_manager().is_none()
    }
    fn scheduled_tasks(&self) -> Option<Arc<crate::scheduled_tasks::ScheduledTaskService>>;
    fn conversation_creation(
        &self,
    ) -> Option<Arc<crate::conversation::ConversationCreationService>>;
    fn pty_manager(&self) -> Option<Arc<crate::pty::PtyManager>>;

    async fn list_agents(&self) -> Vec<AgentId>;
    async fn list_running_namespaces(&self) -> Vec<(String, Option<String>)>;
    async fn set_permission_policy(
        &self,
        agent_id: &AgentId,
        policy: PermissionPolicy,
    ) -> Result<(), String>;
    async fn stable_agent_namespace(&self, agent_id: &AgentId) -> Result<Option<String>, String>;
    async fn conversation_id_for_current_session(&self, session_id: &str)
        -> Option<ConversationId>;
    async fn register_conversation_binding(
        &self,
        session_id: &str,
        conversation_id: ConversationId,
    );

    async fn spawn(&self, config: AgentConfig) -> Result<SpawnOutcome, String>;
    async fn kill(&self, agent_id: &AgentId) -> Result<(), String>;
    async fn authenticate(&self, agent_id: &AgentId, method_id: String) -> Result<(), String>;
    async fn new_session_with_context(
        &self,
        agent_id: &AgentId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
        context: SessionCreationContext,
    ) -> Result<NewSessionOutcome, String>;
    async fn load_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
    ) -> Result<SessionReopenOutcome, String>;
    async fn resume_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
    ) -> Result<SessionReopenOutcome, String>;
    async fn close_session(&self, agent_id: &AgentId, session_id: SessionId) -> Result<(), String>;
    async fn dispose_ephemeral_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String>;
    async fn is_ephemeral_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String>;
    async fn list_sessions(
        &self,
        agent_id: &AgentId,
        cwd: Option<String>,
        cursor: Option<String>,
    ) -> Result<ListSessionsResponse, String>;
    async fn composer_controls(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<SessionReopenOutcome, String>;
    async fn cancel_prompt(&self, agent_id: &AgentId, session_id: SessionId) -> Result<(), String>;
    async fn set_mode(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        mode_id: String,
    ) -> Result<(), String>;
    async fn set_model(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        model_id: String,
    ) -> Result<(), String>;
    async fn set_config_option(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        config_id: String,
        value_id: String,
    ) -> Result<Vec<SessionConfigOption>, String>;
    async fn ensure_session_on_live_agent(
        &self,
        agent_id: &AgentId,
        session_id: &SessionId,
    ) -> Result<AgentId, String>;
    async fn start_prompt(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        content: Vec<ContentBlock>,
        turn_id: Option<String>,
    ) -> Result<HostStartedPrompt, String>;
    async fn wait_prompt(&self, started: HostStartedPrompt) -> Result<StopReason, String>;
    async fn persist_user_prompt(&self, sid: &str, payload: Value) -> Result<(), String>;
    async fn retire_session(&self, sid: &str) -> Result<(), String>;
    async fn respond_permission(
        &self,
        agent_id: &AgentId,
        request_id: String,
        option_id: Option<String>,
    ) -> Result<(), String>;
    async fn answer_question(
        &self,
        agent_id: &AgentId,
        question_id: String,
        values: Value,
    ) -> Result<(), String>;
    async fn permission_info(&self, request_id: &str) -> Result<PermissionRequestInfo, String>;
    async fn question_info(&self, question_id: &str) -> Result<PermissionRequestInfo, String>;
    async fn register_discovered_session(
        &self,
        session_id: String,
        agent_id: AgentId,
        cwd: String,
        title: Option<String>,
        updated_at: Option<u64>,
        project_id: Option<String>,
    ) -> Result<Value, String>;
    async fn history_list(&self) -> Result<Value, String>;
    async fn history_get(&self, session_id: &str) -> Result<Value, String>;
    async fn history_get_page(
        &self,
        session_id: &str,
        after_seq: u64,
        limit: usize,
        target_last_seq: Option<u64>,
    ) -> Result<Value, String>;
    async fn history_cursor(&self, session_id: &str) -> Result<Value, String>;
    async fn history_open(&self, session_id: &str) -> Result<Value, String>;
    async fn conversation_request(&self, method: &str, params: Value) -> Result<Value, String>;
    async fn scheduled_task_request(&self, method: &str, params: Value) -> Result<Value, String>;
    async fn memory_request(&self, method: &str, params: Value) -> Result<Value, String>;
    async fn owns_session(&self, agent_id: &AgentId, session_id: SessionId)
        -> Result<bool, String>;
    async fn is_turn_active(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String>;
    async fn wait_turn_idle(&self, agent_id: &AgentId, session_id: SessionId)
        -> Result<(), String>;
}

/// Cloneable web-layer handle. `Deref`s to [`AcpWebHost`] so existing
/// `acp.spawn().await` call sites keep working after the type swap.
#[derive(Clone)]
pub struct AcpWebHostHandle {
    inner: Arc<dyn AcpWebHost>,
}

impl AcpWebHostHandle {
    pub fn in_process(manager: Arc<AcpManager>, relay: Arc<WsRelaySink>) -> Self {
        Self {
            inner: Arc::new(InProcessAcpWebHost { manager, relay }),
        }
    }

    pub fn core(client: Arc<AcpCoreClient>, relay: Arc<WsRelaySink>) -> Self {
        Self {
            inner: Arc::new(CoreAcpWebHost {
                client: CoreClientSource::Ready(client),
                relay,
                read_only_history: None,
                read_only_memory: None,
            }),
        }
    }

    /// Core-mode host backed by a handle whose ACP Core process has not started
    /// yet. Read-only probes return empty results without spawning; mutating
    /// user actions lazily start the Core through `ensure_core_client`.
    pub fn lazy_core(handle: AcpServiceHandle, relay: Arc<WsRelaySink>) -> Self {
        Self::lazy_core_with_read_only(handle, relay, None, None)
    }

    /// Core-mode lazy host wired with desktop read-only history and memory
    /// adapters so shared-live browser reads never start `--acp-core` while
    /// transparently switching to Core RPC as soon as Core is running.
    pub fn lazy_core_with_read_only(
        handle: AcpServiceHandle,
        relay: Arc<WsRelaySink>,
        read_only_history: Option<Arc<crate::conversation::ConversationPersistenceAdapter>>,
        read_only_memory: Option<Arc<crate::memory_index::service::MemoryIndexService>>,
    ) -> Self {
        Self {
            inner: Arc::new(CoreAcpWebHost {
                client: CoreClientSource::Lazy(handle),
                relay,
                read_only_history,
                read_only_memory,
            }),
        }
    }

    pub fn from_arc(inner: Arc<dyn AcpWebHost>) -> Self {
        Self { inner }
    }
}

impl std::ops::Deref for AcpWebHostHandle {
    type Target = dyn AcpWebHost;
    fn deref(&self) -> &Self::Target {
        &*self.inner
    }
}

/// Direct in-process manager + relay. Byte-for-byte today's fallback.
pub struct InProcessAcpWebHost {
    pub manager: Arc<AcpManager>,
    pub relay: Arc<WsRelaySink>,
}

/// Core-IPC host. Durable writes stay in the Core; `relay` is the GUI-side
/// live fan-out populated by [`CoreRelayHost`].
#[derive(Clone)]
pub enum CoreClientSource {
    /// A connected core client (core already running).
    Ready(Arc<AcpCoreClient>),
    /// Lazy core handle: the process starts only on a real user action.
    Lazy(AcpServiceHandle),
}

impl CoreClientSource {
    /// Current connected client, if any, without starting the Core.
    fn ready(&self) -> Option<Arc<AcpCoreClient>> {
        match self {
            Self::Ready(client) => Some(Arc::clone(client)),
            Self::Lazy(handle) => handle.core_client(),
        }
    }

    /// Client for a user action: starts a lazy Core process on demand.
    async fn action(&self) -> Result<Arc<AcpCoreClient>, String> {
        match self {
            Self::Ready(client) => Ok(Arc::clone(client)),
            Self::Lazy(handle) => match handle.core_client() {
                Some(client) => Ok(client),
                None => handle
                    .ensure_core_client()
                    .await
                    .map_err(|error| error.command_message()),
            },
        }
    }

    fn handle(&self) -> AcpServiceHandle {
        match self {
            Self::Ready(client) => AcpServiceHandle::from_core_client_arc(Arc::clone(client)),
            Self::Lazy(handle) => handle.clone(),
        }
    }

    async fn action_core(&self) -> Result<Arc<AcpCoreClient>, CoreError> {
        match self {
            Self::Ready(client) => Ok(Arc::clone(client)),
            Self::Lazy(handle) => match handle.core_client() {
                Some(client) => Ok(client),
                None => handle.ensure_core_client().await,
            },
        }
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, CoreError> {
        let client = self.action_core().await?;
        client.request(method, params).await
    }

    pub async fn list_agents(&self) -> Result<Vec<AgentId>, CoreError> {
        let client = self.action_core().await?;
        client.list_agents().await
    }

    pub async fn kill_agent(&self, agent_id: &AgentId) -> Result<(), CoreError> {
        let client = self.action_core().await?;
        client.kill_agent(agent_id).await
    }
}

pub struct CoreAcpWebHost {
    pub client: CoreClientSource,
    pub relay: Arc<WsRelaySink>,
    pub read_only_history: Option<Arc<crate::conversation::ConversationPersistenceAdapter>>,
    pub read_only_memory: Option<Arc<crate::memory_index::service::MemoryIndexService>>,
}

/// Subscribes to ACP Core events and admits them into a GUI-side live-only
/// `WsRelaySink` so late WS subscribers get bounded in-memory replay.
pub struct CoreRelayHost;

impl CoreRelayHost {
    pub fn start(client: Arc<AcpCoreClient>, relay: Arc<WsRelaySink>) {
        let mut events = client.subscribe_events();
        tauri::async_runtime::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(envelope) => {
                        let _ = EventSink::emit(
                            &*relay,
                            &AcpEvent {
                                sid: envelope.sid,
                                type_: intern_event_type(&envelope.type_),
                                payload: envelope.data,
                            },
                        );
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        log::warn!(
                            target: "se_manager::core",
                            "operation=acp_relay_host stable_code=LAGGED skipped={skipped}"
                        );
                        emit_live_connection_resync(&relay, false, "lagged");
                        emit_live_connection_resync(&relay, true, "lagged");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }
}

fn core_err(error: CoreError) -> String {
    error.command_message()
}

fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|error| error.to_string())
}

fn decode_new_session(value: Value) -> Result<NewSessionOutcome, String> {
    let session_id = value
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| "newSession response missing sessionId".to_string())?;
    let conversation_id = value
        .get("conversationId")
        .and_then(Value::as_str)
        .and_then(|raw| ConversationId::parse(raw).ok());
    Ok(NewSessionOutcome {
        persistence: "conversation",
        conversation_id,
        workspace_cwd: value
            .get("workspaceCwd")
            .and_then(Value::as_str)
            .map(str::to_string),
        execution_cwd: value
            .get("executionCwd")
            .and_then(Value::as_str)
            .map(str::to_string),
        session_id: SessionId::new(session_id),
        modes: value
            .get("modes")
            .cloned()
            .and_then(|modes| serde_json::from_value(modes).ok()),
        models: value
            .get("models")
            .cloned()
            .and_then(|models| serde_json::from_value(models).ok()),
        config_options: value
            .get("configOptions")
            .cloned()
            .and_then(|options| serde_json::from_value(options).ok()),
    })
}

fn bool_field(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn intern_event_type(value: &str) -> &'static str {
    use crate::acp::events::{
        EVENT_AGENT_CRASHED, EVENT_AGENT_DISCONNECTED, EVENT_AGENT_ERROR, EVENT_AGENT_SPAWNED,
        EVENT_COMMANDS_UPDATE, EVENT_CONFIG_OPTIONS_UPDATE, EVENT_MESSAGE_CHUNK, EVENT_MODE_UPDATE,
        EVENT_PERMISSION_REQUEST, EVENT_PLAN_UPDATE, EVENT_PROMPT_COMPLETE, EVENT_QUESTION_REQUEST,
        EVENT_SESSION_CLOSED, EVENT_SESSION_CREATED, EVENT_SESSION_INFO_UPDATE, EVENT_TOOL_CALL,
        EVENT_TOOL_CALL_UPDATE, EVENT_USAGE_UPDATE,
    };
    match value {
        EVENT_AGENT_SPAWNED => EVENT_AGENT_SPAWNED,
        EVENT_SESSION_CREATED => EVENT_SESSION_CREATED,
        EVENT_MESSAGE_CHUNK => EVENT_MESSAGE_CHUNK,
        EVENT_TOOL_CALL => EVENT_TOOL_CALL,
        EVENT_TOOL_CALL_UPDATE => EVENT_TOOL_CALL_UPDATE,
        EVENT_PLAN_UPDATE => EVENT_PLAN_UPDATE,
        EVENT_COMMANDS_UPDATE => EVENT_COMMANDS_UPDATE,
        EVENT_MODE_UPDATE => EVENT_MODE_UPDATE,
        EVENT_CONFIG_OPTIONS_UPDATE => EVENT_CONFIG_OPTIONS_UPDATE,
        EVENT_PERMISSION_REQUEST => EVENT_PERMISSION_REQUEST,
        EVENT_QUESTION_REQUEST => EVENT_QUESTION_REQUEST,
        EVENT_PROMPT_COMPLETE => EVENT_PROMPT_COMPLETE,
        EVENT_AGENT_ERROR => EVENT_AGENT_ERROR,
        EVENT_AGENT_CRASHED => EVENT_AGENT_CRASHED,
        EVENT_SESSION_CLOSED => EVENT_SESSION_CLOSED,
        EVENT_AGENT_DISCONNECTED => EVENT_AGENT_DISCONNECTED,
        EVENT_SESSION_INFO_UPDATE => EVENT_SESSION_INFO_UPDATE,
        EVENT_USAGE_UPDATE => EVENT_USAGE_UPDATE,
        ACP_CONNECTION_CHANGED_EVENT => ACP_CONNECTION_CHANGED_EVENT,
        other => intern_unknown_event_type(other),
    }
}

fn emit_live_connection_resync(relay: &WsRelaySink, connected: bool, reason: &str) {
    let _ = EventSink::emit(
        relay,
        &AcpEvent {
            sid: None,
            type_: intern_event_type(ACP_CONNECTION_CHANGED_EVENT),
            payload: json!({
                "connected": connected,
                "reason": reason,
            }),
        },
    );
}

fn intern_unknown_event_type(value: &str) -> &'static str {
    static INTERN: std::sync::OnceLock<parking_lot::Mutex<HashMap<String, &'static str>>> =
        std::sync::OnceLock::new();
    let mut map = INTERN
        .get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
        .lock();
    if let Some(existing) = map.get(value).copied() {
        return existing;
    }
    let leaked: &'static str = Box::leak(value.to_string().into_boxed_str());
    map.insert(value.to_string(), leaked);
    leaked
}

fn in_process_permission_info(
    relay: &WsRelaySink,
    request_id: &str,
) -> Result<PermissionRequestInfo, String> {
    let Some(rdz) = relay.rendezvous() else {
        return Err("unknown permission request".into());
    };
    let agent_id = rdz
        .agent_for_request(request_id)
        .ok_or_else(|| format!("unknown permission request: {request_id}"))?;
    let session_id = rdz
        .session_for_request(request_id)
        .ok_or_else(|| format!("unknown permission request: {request_id}"))?;
    Ok(PermissionRequestInfo {
        agent_id,
        session_id,
    })
}

fn in_process_question_info(
    relay: &WsRelaySink,
    question_id: &str,
) -> Result<PermissionRequestInfo, String> {
    let Some(rdz) = relay.question_rendezvous() else {
        return Err("unknown question request".into());
    };
    let agent_id = rdz
        .agent_for_question(question_id)
        .ok_or_else(|| format!("unknown question request: {question_id}"))?;
    let session_id = rdz
        .session_for_question(question_id)
        .ok_or_else(|| format!("unknown question request: {question_id}"))?;
    Ok(PermissionRequestInfo {
        agent_id,
        session_id,
    })
}

fn in_process_history_cursor(relay: &WsRelaySink, session_id: &str) -> Result<Value, String> {
    let watermark = if let Some(persistence) = relay.conversation_persistence() {
        persistence.last_seq(session_id).unwrap_or(0)
    } else {
        relay
            .persistence()
            .map(|persistence| persistence.last_seq(session_id).unwrap_or(0))
            .unwrap_or(0)
    };
    Ok(json!({ "sessionId": session_id, "watermark": watermark }))
}

fn in_process_history_open(relay: &WsRelaySink, session_id: &str) -> Result<Value, String> {
    if relay.conversation_persistence().is_some() || relay.persistence().is_some() {
        Ok(json!({ "sessionId": session_id }))
    } else {
        Err("persisted history is unavailable".into())
    }
}

fn json_question_values(values: Value) -> Result<Option<Vec<String>>, String> {
    if values.is_null() {
        Ok(None)
    } else {
        serde_json::from_value(values).map_err(|error| error.to_string())
    }
}

#[async_trait]
impl AcpWebHost for InProcessAcpWebHost {
    fn in_process_manager(&self) -> Option<Arc<AcpManager>> {
        Some(Arc::clone(&self.manager))
    }

    fn live_relay(&self) -> Arc<WsRelaySink> {
        Arc::clone(&self.relay)
    }

    fn acp_service(&self) -> AcpServiceHandle {
        AcpServiceHandle::in_process(Arc::clone(&self.manager))
    }

    fn has_persisted_history(&self) -> bool {
        self.relay.has_persisted_history()
    }

    fn is_core_backed(&self) -> bool {
        false
    }

    fn scheduled_tasks(&self) -> Option<Arc<crate::scheduled_tasks::ScheduledTaskService>> {
        self.manager.scheduled_tasks()
    }

    fn conversation_creation(
        &self,
    ) -> Option<Arc<crate::conversation::ConversationCreationService>> {
        self.manager.conversation_creation()
    }

    fn pty_manager(&self) -> Option<Arc<crate::pty::PtyManager>> {
        self.manager.pty_manager()
    }

    async fn list_agents(&self) -> Vec<AgentId> {
        self.manager.list_agents()
    }

    async fn list_running_namespaces(&self) -> Vec<(String, Option<String>)> {
        self.manager.list_running_namespaces()
    }

    async fn set_permission_policy(
        &self,
        agent_id: &AgentId,
        policy: PermissionPolicy,
    ) -> Result<(), String> {
        self.manager.set_permission_policy(agent_id, policy)
    }

    async fn stable_agent_namespace(&self, agent_id: &AgentId) -> Result<Option<String>, String> {
        self.manager.stable_agent_namespace(agent_id)
    }

    async fn conversation_id_for_current_session(
        &self,
        session_id: &str,
    ) -> Option<ConversationId> {
        self.manager.conversation_id_for_current_session(session_id)
    }

    async fn register_conversation_binding(
        &self,
        session_id: &str,
        conversation_id: ConversationId,
    ) {
        self.manager
            .register_conversation_binding(session_id, conversation_id);
    }

    async fn spawn(&self, config: AgentConfig) -> Result<SpawnOutcome, String> {
        self.manager.spawn(config).await
    }

    async fn kill(&self, agent_id: &AgentId) -> Result<(), String> {
        self.manager.kill(agent_id).await
    }

    async fn authenticate(&self, agent_id: &AgentId, method_id: String) -> Result<(), String> {
        self.manager.authenticate(agent_id, method_id).await
    }

    async fn new_session_with_context(
        &self,
        agent_id: &AgentId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
        context: SessionCreationContext,
    ) -> Result<NewSessionOutcome, String> {
        self.manager
            .new_session_with_context(agent_id, cwd, mcp_servers, context)
            .await
    }

    async fn load_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
    ) -> Result<SessionReopenOutcome, String> {
        self.manager
            .load_session(agent_id, session_id, cwd, Vec::new(), mcp_servers)
            .await
    }

    async fn resume_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
    ) -> Result<SessionReopenOutcome, String> {
        self.manager
            .resume_session(agent_id, session_id, cwd, Vec::new(), mcp_servers)
            .await
    }

    async fn close_session(&self, agent_id: &AgentId, session_id: SessionId) -> Result<(), String> {
        self.manager.close_session(agent_id, session_id).await
    }

    async fn dispose_ephemeral_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        self.manager
            .dispose_ephemeral_session(agent_id, session_id)
            .await
    }

    async fn is_ephemeral_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String> {
        self.manager
            .is_ephemeral_session(agent_id, session_id)
            .await
    }

    async fn list_sessions(
        &self,
        agent_id: &AgentId,
        cwd: Option<String>,
        cursor: Option<String>,
    ) -> Result<ListSessionsResponse, String> {
        self.manager.list_sessions(agent_id, cwd, cursor).await
    }

    async fn composer_controls(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<SessionReopenOutcome, String> {
        self.manager.composer_controls(agent_id, session_id).await
    }

    async fn cancel_prompt(&self, agent_id: &AgentId, session_id: SessionId) -> Result<(), String> {
        self.manager.cancel_prompt(agent_id, session_id).await
    }

    async fn set_mode(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        mode_id: String,
    ) -> Result<(), String> {
        self.manager.set_mode(agent_id, session_id, mode_id).await
    }

    async fn set_model(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        model_id: String,
    ) -> Result<(), String> {
        self.manager.set_model(agent_id, session_id, model_id).await
    }

    async fn set_config_option(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        config_id: String,
        value_id: String,
    ) -> Result<Vec<SessionConfigOption>, String> {
        self.manager
            .set_config_option(agent_id, session_id, config_id, value_id)
            .await
    }

    async fn ensure_session_on_live_agent(
        &self,
        agent_id: &AgentId,
        session_id: &SessionId,
    ) -> Result<AgentId, String> {
        self.manager
            .ensure_session_on_live_agent(agent_id, session_id)
            .await
    }

    async fn start_prompt(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        content: Vec<ContentBlock>,
        turn_id: Option<String>,
    ) -> Result<HostStartedPrompt, String> {
        let started = self
            .manager
            .start_prompt(agent_id, session_id, content, turn_id)
            .await?;
        Ok(HostStartedPrompt {
            completion: started.into_completion(),
        })
    }

    async fn wait_prompt(&self, started: HostStartedPrompt) -> Result<StopReason, String> {
        started
            .completion
            .await
            .map_err(|_| "agent thread dropped the prompt reply".to_string())?
    }

    async fn persist_user_prompt(&self, sid: &str, payload: Value) -> Result<(), String> {
        self.relay
            .persist_user_prompt(sid, payload)
            .await
            .map(|_| ())
    }

    async fn retire_session(&self, sid: &str) -> Result<(), String> {
        self.relay.retire_session(sid).await
    }

    async fn respond_permission(
        &self,
        agent_id: &AgentId,
        request_id: String,
        option_id: Option<String>,
    ) -> Result<(), String> {
        self.manager
            .respond_permission(agent_id, request_id, option_id)
            .await
    }

    async fn answer_question(
        &self,
        agent_id: &AgentId,
        question_id: String,
        values: Value,
    ) -> Result<(), String> {
        self.manager
            .answer_question(agent_id, question_id, json_question_values(values)?)
            .await
    }

    async fn permission_info(&self, request_id: &str) -> Result<PermissionRequestInfo, String> {
        in_process_permission_info(&self.relay, request_id)
    }

    async fn question_info(&self, question_id: &str) -> Result<PermissionRequestInfo, String> {
        in_process_question_info(&self.relay, question_id)
    }

    async fn register_discovered_session(
        &self,
        session_id: String,
        agent_id: AgentId,
        cwd: String,
        title: Option<String>,
        updated_at: Option<u64>,
        project_id: Option<String>,
    ) -> Result<Value, String> {
        let persistence = self
            .manager
            .persistence()
            .ok_or_else(|| "session persistence unavailable".to_string())?;
        let metadata = persistence
            .register_discovered_session(
                crate::acp::SessionRegistration {
                    session_id,
                    stable_agent_namespace: self.manager.stable_agent_namespace(&agent_id)?,
                    runtime_agent_id: Some(agent_id.0),
                    project_id,
                    cwd: cwd.into(),
                    ..Default::default()
                },
                title,
                updated_at,
            )
            .await
            .map_err(|error| error.to_string())?;
        serde_json::to_value(&metadata).map_err(|error| error.to_string())
    }

    async fn history_list(&self) -> Result<Value, String> {
        if let Some(persistence) = self.relay.conversation_persistence() {
            return serde_json::to_value(persistence.list_sessions())
                .map_err(|error| error.to_string());
        }
        let persistence = self
            .relay
            .persistence()
            .ok_or_else(|| "persisted history is unavailable".to_string())?;
        serde_json::to_value(persistence.list_sessions()).map_err(|error| error.to_string())
    }

    async fn history_get(&self, session_id: &str) -> Result<Value, String> {
        let _ = session_id;
        Err("use the in-process relay persistence path".into())
    }

    async fn history_get_page(
        &self,
        _session_id: &str,
        _after_seq: u64,
        _limit: usize,
        _target_last_seq: Option<u64>,
    ) -> Result<Value, String> {
        Err("use the in-process relay persistence path".into())
    }

    async fn history_cursor(&self, session_id: &str) -> Result<Value, String> {
        in_process_history_cursor(&self.relay, session_id)
    }

    async fn history_open(&self, session_id: &str) -> Result<Value, String> {
        in_process_history_open(&self.relay, session_id)
    }

    async fn conversation_request(&self, _method: &str, _params: Value) -> Result<Value, String> {
        Err("CONVERSATION_SERVICE_UNAVAILABLE:bootstrap-published Conversation application service is unavailable".into())
    }

    async fn scheduled_task_request(&self, _method: &str, _params: Value) -> Result<Value, String> {
        Err("SCHEDULED_TASK_SERVICE_UNAVAILABLE:scheduled task service is unavailable".into())
    }

    async fn memory_request(&self, _method: &str, _params: Value) -> Result<Value, String> {
        Err("MEMORY_INDEX_UNAVAILABLE:memory index service unavailable".into())
    }

    async fn owns_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String> {
        self.manager.owns_session(agent_id, session_id).await
    }

    async fn is_turn_active(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String> {
        self.manager.is_turn_active(agent_id, session_id).await
    }

    async fn wait_turn_idle(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        self.manager.wait_turn_idle(agent_id, session_id).await
    }
}

#[async_trait]
impl AcpWebHost for CoreAcpWebHost {
    fn in_process_manager(&self) -> Option<Arc<AcpManager>> {
        None
    }

    fn live_relay(&self) -> Arc<WsRelaySink> {
        Arc::clone(&self.relay)
    }

    fn acp_service(&self) -> AcpServiceHandle {
        self.client.handle()
    }

    fn has_persisted_history(&self) -> bool {
        true
    }

    fn is_core_backed(&self) -> bool {
        true
    }

    fn scheduled_tasks(&self) -> Option<Arc<crate::scheduled_tasks::ScheduledTaskService>> {
        None
    }

    fn conversation_creation(
        &self,
    ) -> Option<Arc<crate::conversation::ConversationCreationService>> {
        None
    }

    fn pty_manager(&self) -> Option<Arc<crate::pty::PtyManager>> {
        None
    }

    async fn list_agents(&self) -> Vec<AgentId> {
        match self.client.ready() {
            Some(client) => client.list_agents().await.unwrap_or_default(),
            None => Vec::new(),
        }
    }

    async fn list_running_namespaces(&self) -> Vec<(String, Option<String>)> {
        let Some(client) = self.client.ready() else {
            return Vec::new();
        };
        match client
            .request(METHOD_LIST_RUNNING_NAMESPACES, Value::Null)
            .await
        {
            Ok(value) => decode(value).unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    }

    async fn set_permission_policy(
        &self,
        agent_id: &AgentId,
        policy: PermissionPolicy,
    ) -> Result<(), String> {
        let Some(client) = self.client.ready() else {
            return Ok(());
        };
        client
            .request(
                METHOD_SET_PERMISSION_POLICY,
                json!({ "agentId": agent_id, "policy": policy }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }

    async fn stable_agent_namespace(&self, agent_id: &AgentId) -> Result<Option<String>, String> {
        let Some(client) = self.client.ready() else {
            return Ok(None);
        };
        let value = client
            .request(
                METHOD_STABLE_AGENT_NAMESPACE,
                json!({ "agentId": agent_id }),
            )
            .await
            .map_err(core_err)?;
        Ok(value
            .get("namespace")
            .and_then(Value::as_str)
            .map(str::to_string))
    }

    async fn conversation_id_for_current_session(
        &self,
        session_id: &str,
    ) -> Option<ConversationId> {
        let client = self.client.ready()?;
        let value = client
            .request(
                METHOD_CONVERSATION_ID_FOR_SESSION,
                json!({ "sessionId": session_id }),
            )
            .await
            .ok()?;
        value
            .get("conversationId")
            .and_then(Value::as_str)
            .and_then(|raw| ConversationId::parse(raw).ok())
    }

    async fn register_conversation_binding(
        &self,
        session_id: &str,
        conversation_id: ConversationId,
    ) {
        let Ok(client) = self.client.action().await else {
            return;
        };
        let _ = client
            .request(
                METHOD_REGISTER_CONVERSATION_BINDING,
                json!({
                    "sessionId": session_id,
                    "conversationId": conversation_id,
                }),
            )
            .await;
    }

    async fn spawn(&self, config: AgentConfig) -> Result<SpawnOutcome, String> {
        let client = self.client.action().await?;
        let value = client
            .request(
                METHOD_SPAWN_AGENT,
                serde_json::to_value(&config).map_err(|error| error.to_string())?,
            )
            .await
            .map_err(core_err)?;
        decode(value)
    }

    async fn kill(&self, agent_id: &AgentId) -> Result<(), String> {
        let Some(client) = self.client.ready() else {
            return Ok(());
        };
        client.kill_agent(agent_id).await.map_err(core_err)
    }

    async fn authenticate(&self, agent_id: &AgentId, method_id: String) -> Result<(), String> {
        let client = self.client.action().await?;
        client
            .request(
                METHOD_AUTHENTICATE,
                json!({ "agentId": agent_id, "methodId": method_id }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }

    async fn new_session_with_context(
        &self,
        agent_id: &AgentId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
        context: SessionCreationContext,
    ) -> Result<NewSessionOutcome, String> {
        let value = self
            .client
            .request(
                METHOD_NEW_SESSION,
                json!({
                    "agentId": agent_id,
                    "cwd": cwd,
                    "mcpServers": mcp_servers,
                    "ephemeral": context.ephemeral,
                    "projectId": context.project_id,
                    "worktreePath": context.worktree_path,
                    "worktreeBranch": context.worktree_branch,
                    "conversationId": context.conversation_id,
                    "projectAttachment": context.project_attachment,
                    "executionTarget": context.execution_target,
                }),
            )
            .await
            .map_err(core_err)?;
        decode_new_session(value)
    }

    async fn load_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
    ) -> Result<SessionReopenOutcome, String> {
        let value = self
            .client
            .request(
                METHOD_LOAD_SESSION,
                json!({
                    "agentId": agent_id,
                    "sessionId": session_id,
                    "cwd": cwd,
                    "mcpServers": mcp_servers,
                }),
            )
            .await
            .map_err(core_err)?;
        decode(value)
    }

    async fn resume_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
    ) -> Result<SessionReopenOutcome, String> {
        let value = self
            .client
            .request(
                METHOD_RESUME_SESSION,
                json!({
                    "agentId": agent_id,
                    "sessionId": session_id,
                    "cwd": cwd,
                    "mcpServers": mcp_servers,
                }),
            )
            .await
            .map_err(core_err)?;
        decode(value)
    }

    async fn close_session(&self, agent_id: &AgentId, session_id: SessionId) -> Result<(), String> {
        let Some(client) = self.client.ready() else {
            return Ok(());
        };
        client
            .request(
                METHOD_CLOSE_SESSION,
                json!({ "agentId": agent_id, "sessionId": session_id }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }

    async fn dispose_ephemeral_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        let Some(client) = self.client.ready() else {
            return Ok(());
        };
        client
            .request(
                METHOD_DISPOSE_EPHEMERAL_SESSION,
                json!({ "agentId": agent_id, "sessionId": session_id }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }

    async fn is_ephemeral_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String> {
        let Some(client) = self.client.ready() else {
            return Ok(false);
        };
        let value = client
            .request(
                METHOD_IS_EPHEMERAL_SESSION,
                json!({ "agentId": agent_id, "sessionId": session_id }),
            )
            .await
            .map_err(core_err)?;
        Ok(bool_field(&value, "ephemeral"))
    }

    async fn list_sessions(
        &self,
        agent_id: &AgentId,
        cwd: Option<String>,
        cursor: Option<String>,
    ) -> Result<ListSessionsResponse, String> {
        let Some(client) = self.client.ready() else {
            return Ok(ListSessionsResponse::new(Vec::new()));
        };
        let value = client
            .request(
                METHOD_LIST_SESSIONS,
                json!({ "agentId": agent_id, "cwd": cwd, "cursor": cursor }),
            )
            .await
            .map_err(core_err)?;
        decode(value)
    }

    async fn composer_controls(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<SessionReopenOutcome, String> {
        let Some(client) = self.client.ready() else {
            return Err("session is not live".into());
        };
        let value = client
            .request(
                METHOD_COMPOSER_CONTROLS,
                json!({ "agentId": agent_id, "sessionId": session_id }),
            )
            .await
            .map_err(core_err)?;
        decode(value)
    }

    async fn cancel_prompt(&self, agent_id: &AgentId, session_id: SessionId) -> Result<(), String> {
        let Some(client) = self.client.ready() else {
            return Ok(());
        };
        client
            .request(
                METHOD_CANCEL_PROMPT,
                json!({ "agentId": agent_id, "sessionId": session_id }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }

    async fn set_mode(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        mode_id: String,
    ) -> Result<(), String> {
        self.client
            .request(
                METHOD_SET_MODE,
                json!({ "agentId": agent_id, "sessionId": session_id, "modeId": mode_id }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }

    async fn set_model(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        model_id: String,
    ) -> Result<(), String> {
        self.client
            .request(
                METHOD_SET_MODEL,
                json!({ "agentId": agent_id, "sessionId": session_id, "modelId": model_id }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }

    async fn set_config_option(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        config_id: String,
        value_id: String,
    ) -> Result<Vec<SessionConfigOption>, String> {
        let value = self
            .client
            .request(
                METHOD_SET_CONFIG_OPTION,
                json!({
                    "agentId": agent_id,
                    "sessionId": session_id,
                    "configId": config_id,
                    "valueId": value_id,
                }),
            )
            .await
            .map_err(core_err)?;
        decode(value)
    }

    async fn ensure_session_on_live_agent(
        &self,
        agent_id: &AgentId,
        session_id: &SessionId,
    ) -> Result<AgentId, String> {
        let owns = self.owns_session(agent_id, session_id.clone()).await?;
        if owns {
            Ok(agent_id.clone())
        } else {
            Err("session does not belong to the supplied live agent".into())
        }
    }

    async fn start_prompt(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        content: Vec<ContentBlock>,
        turn_id: Option<String>,
    ) -> Result<HostStartedPrompt, String> {
        let client = self.client.action().await?;
        let agent_id = agent_id.clone();
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            let result = async {
                let value = client
                    .request(
                        METHOD_SEND_PROMPT,
                        json!({
                            "agentId": agent_id,
                            "sessionId": session_id,
                            "content": content,
                            "turnId": turn_id,
                        }),
                    )
                    .await
                    .map_err(core_err)?;
                decode::<StopReason>(value)
            }
            .await;
            let _ = tx.send(result);
        });
        Ok(HostStartedPrompt { completion: rx })
    }

    async fn wait_prompt(&self, started: HostStartedPrompt) -> Result<StopReason, String> {
        started
            .completion
            .await
            .map_err(|_| "acp core dropped the prompt reply".to_string())?
    }

    async fn persist_user_prompt(&self, sid: &str, payload: Value) -> Result<(), String> {
        // Live fan-out on the GUI-side relay so phone WS subscribers see
        // `user_prompt` immediately. Durable admission stays inside Core
        // `sendPrompt` (this relay is live-only in Core mode).
        self.relay
            .persist_user_prompt(sid, payload)
            .await
            .map(|_| ())
    }

    async fn retire_session(&self, sid: &str) -> Result<(), String> {
        if let Some(client) = self.client.ready() {
            client
                .request(METHOD_RETIRE_SESSION, json!({ "sessionId": sid }))
                .await
                .map(|_| ())
                .map_err(core_err)?;
        }
        let _ = self.relay.retire_session(sid).await;
        Ok(())
    }

    async fn respond_permission(
        &self,
        agent_id: &AgentId,
        request_id: String,
        option_id: Option<String>,
    ) -> Result<(), String> {
        self.client
            .request(
                METHOD_RESPOND_PERMISSION,
                json!({
                    "agentId": agent_id,
                    "requestId": request_id,
                    "optionId": option_id,
                }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }

    async fn answer_question(
        &self,
        agent_id: &AgentId,
        question_id: String,
        values: Value,
    ) -> Result<(), String> {
        self.client
            .request(
                METHOD_ANSWER_QUESTION,
                json!({
                    "agentId": agent_id,
                    "questionId": question_id,
                    "values": values,
                }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }

    async fn permission_info(&self, request_id: &str) -> Result<PermissionRequestInfo, String> {
        let Some(client) = self.client.ready() else {
            return Err(format!("unknown permission request: {request_id}"));
        };
        let value = client
            .request(METHOD_PERMISSION_INFO, json!({ "requestId": request_id }))
            .await
            .map_err(core_err)?;
        decode(value)
    }

    async fn question_info(&self, question_id: &str) -> Result<PermissionRequestInfo, String> {
        let Some(client) = self.client.ready() else {
            return Err(format!("unknown question request: {question_id}"));
        };
        let value = client
            .request(METHOD_QUESTION_INFO, json!({ "questionId": question_id }))
            .await
            .map_err(core_err)?;
        decode(value)
    }

    async fn register_discovered_session(
        &self,
        session_id: String,
        agent_id: AgentId,
        cwd: String,
        title: Option<String>,
        updated_at: Option<u64>,
        project_id: Option<String>,
    ) -> Result<Value, String> {
        self.client
            .request(
                METHOD_REGISTER_DISCOVERED_SESSION,
                json!({
                    "sessionId": session_id,
                    "agentId": agent_id,
                    "cwd": cwd,
                    "title": title,
                    "updatedAt": updated_at,
                    "projectId": project_id,
                }),
            )
            .await
            .map_err(core_err)
    }

    async fn history_list(&self) -> Result<Value, String> {
        if let Some(client) = self.client.ready() {
            return client
                .request(METHOD_HISTORY_LIST, Value::Null)
                .await
                .map_err(core_err);
        }
        if let Some(persistence) = &self.read_only_history {
            return serde_json::to_value(persistence.list_sessions())
                .map_err(|error| error.to_string());
        }
        Ok(json!([]))
    }

    async fn history_get(&self, session_id: &str) -> Result<Value, String> {
        if let Some(client) = self.client.ready() {
            return client
                .request(METHOD_HISTORY_GET, json!({ "sessionId": session_id }))
                .await
                .map_err(core_err);
        }
        let Some(persistence) = self.read_only_history.clone() else {
            return Ok(Value::Null);
        };
        let session_id = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            match crate::commands::materialize_acp_history_with_ceiling(&persistence, &session_id) {
                Ok((metadata, records)) => {
                    let payload = crate::acp::session_payload::materialize_session_payload(
                        &metadata, &records,
                    );
                    serde_json::to_value(&payload).map_err(|error| error.to_string())
                }
                Err(error) if error.code == "CONVERSATION_NOT_FOUND" => Ok(Value::Null),
                Err(error) => Err(format!(
                    "failed to read Conversation history: {}:{}",
                    error.code, error.detail
                )),
            }
        })
        .await
        .map_err(|error| format!("history_get join failed: {error}"))?
    }

    async fn history_get_page(
        &self,
        session_id: &str,
        after_seq: u64,
        limit: usize,
        target_last_seq: Option<u64>,
    ) -> Result<Value, String> {
        if let Some(client) = self.client.ready() {
            return client
                .request(
                    METHOD_HISTORY_GET_PAGE,
                    json!({
                        "sessionId": session_id,
                        "afterSeq": after_seq,
                        "limit": limit,
                        "targetLastSeq": target_last_seq,
                    }),
                )
                .await
                .map_err(core_err);
        }
        let Some(persistence) = self.read_only_history.clone() else {
            return Err("CONVERSATION_NOT_FOUND:session payload not found".into());
        };
        let page = persistence
            .history_page_blocking(session_id.to_string(), after_seq, limit, target_last_seq)
            .await
            .map_err(|error| {
                format!(
                    "failed to read Conversation history page: {}:{}",
                    error.code, error.detail
                )
            })?;
        serde_json::to_value(&page).map_err(|error| error.to_string())
    }

    async fn history_cursor(&self, session_id: &str) -> Result<Value, String> {
        if let Some(client) = self.client.ready() {
            return client
                .request(METHOD_HISTORY_CURSOR, json!({ "sessionId": session_id }))
                .await
                .map_err(core_err);
        }
        let watermark = self
            .read_only_history
            .as_ref()
            .map(|persistence| persistence.last_seq(session_id).unwrap_or(0))
            .unwrap_or(0);
        Ok(json!({ "sessionId": session_id, "watermark": watermark }))
    }

    async fn history_open(&self, session_id: &str) -> Result<Value, String> {
        if let Some(client) = self.client.ready() {
            return client
                .request(METHOD_HISTORY_OPEN, json!({ "sessionId": session_id }))
                .await
                .map_err(core_err);
        }
        let Some(persistence) = &self.read_only_history else {
            return Err("session payload not found".into());
        };
        match persistence.last_seq(session_id) {
            Ok(_) => Ok(json!({ "sessionId": session_id })),
            Err(error) if error.code == "CONVERSATION_NOT_FOUND" => {
                Err("session payload not found".into())
            }
            Err(error) => Err(format!(
                "failed to open persisted session: {}: {}",
                error.code, error.detail
            )),
        }
    }

    async fn conversation_request(&self, method: &str, params: Value) -> Result<Value, String> {
        self.client.request(method, params).await.map_err(core_err)
    }

    async fn scheduled_task_request(&self, method: &str, params: Value) -> Result<Value, String> {
        self.client.request(method, params).await.map_err(core_err)
    }

    async fn memory_request(&self, method: &str, params: Value) -> Result<Value, String> {
        use super::acp::{
            METHOD_MEMORY_BUILD, METHOD_MEMORY_CANCEL, METHOD_MEMORY_SEARCH, METHOD_MEMORY_SESSION,
            METHOD_MEMORY_SESSIONS, METHOD_MEMORY_STATUS,
        };
        use crate::memory_index::commands::{
            MemoryIndexListArgs, MemoryIndexScopeArgs, MemoryIndexSearchArgs,
            MemoryIndexSessionArgs,
        };
        use std::path::PathBuf;

        if method == METHOD_MEMORY_BUILD {
            return self.client.request(method, params).await.map_err(core_err);
        }
        if let Some(client) = self.client.ready() {
            return client.request(method, params).await.map_err(core_err);
        }
        if method == METHOD_MEMORY_CANCEL {
            return Ok(Value::Bool(false));
        }
        if matches!(
            method,
            METHOD_MEMORY_STATUS
                | METHOD_MEMORY_SEARCH
                | METHOD_MEMORY_SESSIONS
                | METHOD_MEMORY_SESSION
        ) {
            let Some(service) = self.read_only_memory.clone() else {
                return Err("MEMORY_INDEX_UNAVAILABLE:memory index service unavailable".into());
            };
            return match method {
                METHOD_MEMORY_STATUS => {
                    let args: MemoryIndexScopeArgs =
                        serde_json::from_value(params).map_err(|error| error.to_string())?;
                    let status = tokio::task::spawn_blocking(move || {
                        service
                            .status(&PathBuf::from(args.project_root))
                            .map_err(|error| error.to_string())
                    })
                    .await
                    .map_err(|error| format!("memory index status join failed: {error}"))??;
                    serde_json::to_value(status).map_err(|error| error.to_string())
                }
                METHOD_MEMORY_SEARCH => {
                    let args: MemoryIndexSearchArgs =
                        serde_json::from_value(params).map_err(|error| error.to_string())?;
                    let response = tokio::task::spawn_blocking(move || {
                        service
                            .search(&PathBuf::from(args.project_root), &args.request)
                            .map_err(|error| error.to_string())
                    })
                    .await
                    .map_err(|error| format!("memory index search join failed: {error}"))??;
                    serde_json::to_value(response).map_err(|error| error.to_string())
                }
                METHOD_MEMORY_SESSIONS => {
                    let args: MemoryIndexListArgs =
                        serde_json::from_value(params).map_err(|error| error.to_string())?;
                    let sessions = tokio::task::spawn_blocking(move || {
                        service
                            .list_sessions(
                                &PathBuf::from(args.project_root),
                                args.limit,
                                args.include_unscoped,
                                &args.agents,
                            )
                            .map_err(|error| error.to_string())
                    })
                    .await
                    .map_err(|error| format!("memory index sessions join failed: {error}"))??;
                    serde_json::to_value(sessions).map_err(|error| error.to_string())
                }
                METHOD_MEMORY_SESSION => {
                    let args: MemoryIndexSessionArgs =
                        serde_json::from_value(params).map_err(|error| error.to_string())?;
                    let session = tokio::task::spawn_blocking(move || {
                        service
                            .get_session(
                                &PathBuf::from(args.project_root),
                                &args.session_key,
                                args.limit,
                                args.include_stale,
                                args.include_unscoped,
                            )
                            .map_err(|error| error.to_string())
                    })
                    .await
                    .map_err(|error| format!("memory index session join failed: {error}"))??;
                    serde_json::to_value(session).map_err(|error| error.to_string())
                }
                _ => unreachable!(),
            };
        }
        self.client.request(method, params).await.map_err(core_err)
    }

    async fn owns_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String> {
        let Some(client) = self.client.ready() else {
            return Ok(false);
        };
        let value = client
            .request(
                METHOD_OWNS_SESSION,
                json!({ "agentId": agent_id, "sessionId": session_id }),
            )
            .await
            .map_err(core_err)?;
        Ok(bool_field(&value, "owns"))
    }

    async fn is_turn_active(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String> {
        let Some(client) = self.client.ready() else {
            return Ok(false);
        };
        let value = client
            .request(
                METHOD_IS_TURN_ACTIVE,
                json!({ "agentId": agent_id, "sessionId": session_id }),
            )
            .await
            .map_err(core_err)?;
        Ok(bool_field(&value, "active"))
    }

    async fn wait_turn_idle(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        let Some(client) = self.client.ready() else {
            return Ok(());
        };
        client
            .request(
                METHOD_WAIT_TURN_IDLE,
                json!({ "agentId": agent_id, "sessionId": session_id }),
            )
            .await
            .map(|_| ())
            .map_err(core_err)
    }
}

/// Build a shared-live ACP host from the desktop service handle.
///
/// Core mode uses the Core client + a GUI-side live relay (started with
/// [`CoreRelayHost`] if the caller has not already done so). Fallback uses
/// the in-process manager. Returns [`SHARED_LIVE_UNAVAILABLE`] when neither
/// is present.
pub fn resolve_acp_web_host(
    acp: &AcpServiceHandle,
    relay: Option<Arc<WsRelaySink>>,
) -> Result<AcpWebHostHandle, String> {
    resolve_acp_web_host_with_read_only(acp, relay, None, None)
}

/// Build a shared-live ACP host from the desktop service handle, wiring
/// optional read-only history and memory adapters for lazy Core mode so
/// read-only shared-live queries never start `--acp-core`.
pub fn resolve_acp_web_host_with_read_only(
    acp: &AcpServiceHandle,
    relay: Option<Arc<WsRelaySink>>,
    read_only_history: Option<Arc<crate::conversation::ConversationPersistenceAdapter>>,
    read_only_memory: Option<Arc<crate::memory_index::service::MemoryIndexService>>,
) -> Result<AcpWebHostHandle, String> {
    if let Some(client) = acp.core_client() {
        let relay = match relay {
            Some(relay) => relay,
            None => {
                let relay = Arc::new(WsRelaySink::new());
                CoreRelayHost::start(Arc::clone(&client), Arc::clone(&relay));
                relay
            }
        };
        return Ok(AcpWebHostHandle::core(client, relay));
    }
    if acp.is_lazy_core() {
        // Lazy desktop Core: resolve a host without starting `--acp-core`.
        // Read probes use local read-only adapters (or stay empty) until a real
        // user action starts the Core, then transparently switch to Core RPC.
        let relay = relay.unwrap_or_default();
        return Ok(AcpWebHostHandle::lazy_core_with_read_only(
            acp.clone(),
            relay,
            read_only_history,
            read_only_memory,
        ));
    }
    let manager = acp.in_process_manager().ok_or_else(|| {
        format!("{SHARED_LIVE_UNAVAILABLE}: neither ACP Core nor in-process manager is available")
    })?;
    let relay = relay.ok_or_else(|| {
        format!("{SHARED_LIVE_UNAVAILABLE}: in-process shared-live requires a WS relay")
    })?;
    Ok(AcpWebHostHandle::in_process(manager, relay))
}

#[cfg(test)]
mod lazy_web_host_tests {
    use super::*;

    #[tokio::test]
    async fn resolve_lazy_core_host_does_not_start_core_and_read_probes_stay_empty() {
        let handle = AcpServiceHandle::lazy_core();
        let host = resolve_acp_web_host(&handle, None)
            .expect("lazy core handle must resolve without SHARED_LIVE_UNAVAILABLE");
        assert!(host.is_core_backed());
        assert!(host.list_agents().await.is_empty());
        assert!(host.list_running_namespaces().await.is_empty());
        assert!(handle.core_client().is_none(), "resolving the web host must not start the lazy core");
    }

    #[tokio::test]
    async fn lazy_core_web_host_idempotent_cleanup_and_reads_never_start_core() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let launches = Arc::new(AtomicUsize::new(0));
        let launches_clone = Arc::clone(&launches);
        let handle = AcpServiceHandle::lazy_core();
        handle.set_core_launcher(Arc::new(move || {
            launches_clone.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                Err(CoreError::InvalidRequest(
                    "lazy core must not be started by read or idempotent cleanup".into(),
                ))
            })
        }));

        let host = resolve_acp_web_host(&handle, None).expect("lazy core web host");
        let agent = AgentId::new();
        let session = SessionId::new("session-1");

        host.kill(&agent).await.expect("kill must be idempotent");
        host.close_session(&agent, session.clone())
            .await
            .expect("close_session must be idempotent");
        host.dispose_ephemeral_session(&agent, session.clone())
            .await
            .expect("dispose_ephemeral_session must be idempotent");
        host.cancel_prompt(&agent, session.clone())
            .await
            .expect("cancel_prompt must be idempotent");
        assert!(host
            .list_sessions(&agent, None, None)
            .await
            .expect("list_sessions must stay empty")
            .sessions
            .is_empty());
        assert!(!host
            .owns_session(&agent, session.clone())
            .await
            .expect("owns_session must be false"));
        assert!(!host
            .is_turn_active(&agent, session.clone())
            .await
            .expect("is_turn_active must be false"));
        host.wait_turn_idle(&agent, session.clone())
            .await
            .expect("wait_turn_idle must be idempotent");
        assert!(!host
            .is_ephemeral_session(&agent, session.clone())
            .await
            .expect("is_ephemeral_session must be false"));
        assert_eq!(
            host.history_list().await.expect("history_list"),
            json!([])
        );
        assert_eq!(
            host.history_get("missing").await.expect("history_get"),
            Value::Null
        );
        assert_eq!(
            host.history_cursor("missing").await.expect("history_cursor"),
            json!({ "sessionId": "missing", "watermark": 0 })
        );
        assert_eq!(
            host.memory_request(
                crate::core::acp::METHOD_MEMORY_CANCEL,
                json!({ "projectRoot": "/tmp" })
            )
            .await
            .expect("memoryCancel must be idempotent"),
            Value::Bool(false)
        );

        assert_eq!(
            launches.load(Ordering::SeqCst),
            0,
            "reads and idempotent cleanup must never start lazy --acp-core"
        );
        assert!(handle.core_client().is_none());
    }
}
