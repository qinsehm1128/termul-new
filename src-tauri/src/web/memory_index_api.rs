//! HTTP handlers for the memory index (desktop shared-live + se-server).
//!
//! Mirrors `memory_index::commands` one-for-one and reuses the same
//! [`MemoryIndexService`], per the repository's rule that web route modules
//! mirror their Tauri command domains rather than duplicating behavior.
//!
//! Every handler takes the project root explicitly. Unlike the injected MCP
//! child — which resolves it from the calling agent's own session — these are
//! called by the app's own UI on behalf of a user who has that project open, so
//! naming it is correct.
//!
//! What the fence inside the service does **not** decide is whether this caller
//! may name that root at all: it enforces "exactly one project per request", not
//! "a project you are entitled to". Over HTTP the caller is not necessarily the
//! app's own UI — `termul-server` exists to be reached remotely — so the root is
//! checked against the project registry here first. See
//! [`authorized_project_root`].

use axum::{extract::State, http::StatusCode, response::IntoResponse, Json};
use std::path::{Component, Path, PathBuf};
use tokio::task::spawn_blocking;
use tracing::{error, info, warn};

use crate::memory_index::commands::{throttled, MEMORY_INDEX_PROGRESS_EVENT};
use crate::memory_index::commands::{
    MemoryIndexBuildArgs, MemoryIndexListArgs, MemoryIndexScopeArgs, MemoryIndexSearchArgs,
    MemoryIndexSessionArgs,
};
use crate::memory_index::ingest::{IngestOptions, IngestReport};
use crate::memory_index::service::{MemoryIndexStatus, MemorySearchResponse, MemorySessionDetail};
use crate::memory_index::types::IndexedSession;
use crate::web::cli_session_api::allowed_scope_roots_from_registry;
use crate::web::fs_api::IpcBody;
use crate::web::ws::AppState;

/// Error code returned when a caller names a project root it may not name.
pub const ERR_ROOT_NOT_REGISTERED: &str = "MEMORY_INDEX_ROOT_NOT_REGISTERED";

/// Proxy a memory-index RPC over `AcpWebHost` into the same `IpcBody` wire shape.
macro_rules! proxy_memory_host {
    ($state:expr, $body:ty, $method:expr, $params:expr) => {{
        let body = match $state.acp.memory_request($method, $params).await {
            Ok(value) => match serde_json::from_value::<$body>(value) {
                Ok(data) => IpcBody::ok(data),
                Err(error) => IpcBody::<$body>::err(error.to_string(), "MEMORY_INDEX_UNAVAILABLE"),
            },
            Err(error) => IpcBody::<$body>::err(error, "MEMORY_INDEX_UNAVAILABLE"),
        };
        return (StatusCode::OK, Json(body));
    }};
}

/// Read-only route resolution:
/// - If `--acp-core` is running (`core_client().is_some()`), proxy to Core.
/// - Otherwise (including lazy Core before start), use local read-only
///   `state.memory_index` with zero Core launch.
/// - Fallback to `state.acp.memory_request` only if `state.memory_index` is
///   absent in a Core-backed host (which still honors lazy zero-spawn).
macro_rules! read_service_or_host {
    ($state:expr, $body:ty, $method:expr, $params:expr) => {{
        if $state.acp.acp_service().core_client().is_some() {
            proxy_memory_host!($state, $body, $method, $params);
        }
        match $state.memory_index.clone() {
            Some(service) => service,
            None if $state.acp.is_core_backed() => {
                proxy_memory_host!($state, $body, $method, $params);
            }
            None => {
                return (
                    StatusCode::OK,
                    Json(IpcBody::<$body>::err(
                        "memory index service unavailable".to_string(),
                        "MEMORY_INDEX_UNAVAILABLE",
                    )),
                )
            }
        }
    }};
}

/// Reject a project root the caller has no claim to, before the service sees it.
///
/// `cli_session_api` does the same class of check for its own routes and is the
/// reason this exists — the desktop Tauri command passes no allowlist because
/// local IPC is the app itself, while the HTTP route passes one because the
/// caller may be remote. The memory index had only the first half.
///
/// One thing is deliberately **stricter** than `cli_session::scope`, whose
/// predicate also accepts a path that *contains* a registered project
/// (`root.starts_with(path)`). That leniency is harmless there: `scopePaths`
/// only choose which vendor folders get walked, and every session still carries
/// its own `cwd`. Here the named root *becomes* the fence and the index
/// namespace, so accepting an ancestor would let `{"projectRoot": "/Users/qs"}`
/// build and then read one index over every project on the machine.
///
/// Fails closed: with no registered project and no current project root there is
/// nothing a remote caller may name.
fn authorized_project_root(state: &AppState, requested: &str) -> Result<PathBuf, String> {
    let trimmed = requested.trim();
    if trimmed.is_empty() {
        return Err("projectRoot is required".to_string());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("projectRoot must be absolute and must not contain '..'".to_string());
    }

    let mut roots = allowed_scope_roots_from_registry(&state.registry);
    let current = state.project_root.read().clone();
    if !current.as_os_str().is_empty() {
        roots.push(current);
    }
    if is_registered(&path, &roots) {
        return Ok(path);
    }
    warn!(
        target: "se_manager::web::memory_index_api",
        "operation=memory_index_root_rejected registered_roots={}",
        roots.len()
    );
    Err(format!(
        "{} is not a registered project root",
        path.display()
    ))
}

/// Component-wise containment, one direction only. `Path::starts_with` compares
/// whole components, so `/repo-fork` is not inside `/repo`.
fn is_registered(path: &Path, roots: &[PathBuf]) -> bool {
    roots
        .iter()
        .any(|root| !root.as_os_str().is_empty() && (path == root || path.starts_with(root)))
}

/// Resolve the requested root or return the shared rejection body.
macro_rules! root_or_reject {
    ($state:expr, $requested:expr, $body:ty) => {
        match authorized_project_root(&$state, &$requested) {
            Ok(root) => root,
            Err(message) => {
                return (
                    StatusCode::OK,
                    Json(IpcBody::<$body>::err(message, ERR_ROOT_NOT_REGISTERED)),
                )
            }
        }
    };
}

pub async fn build_post(
    State(state): State<AppState>,
    Json(mut args): Json<MemoryIndexBuildArgs>,
) -> impl IntoResponse {
    // Authorization first: an unauthorized root is rejected the same way
    // whether or not this host happens to have the service wired up.
    let project_root = root_or_reject!(state, args.project_root, IngestReport);
    args.project_root = project_root.to_string_lossy().into_owned();
    let params = serde_json::to_value(&args).unwrap_or(serde_json::Value::Null);
    if state.acp.is_core_backed() {
        proxy_memory_host!(
            state,
            IngestReport,
            crate::core::acp::METHOD_MEMORY_BUILD,
            params
        );
    }
    let Some(service) = state.memory_index.clone() else {
        return (
            StatusCode::OK,
            Json(IpcBody::<IngestReport>::err(
                "memory index service unavailable".to_string(),
                "MEMORY_INDEX_UNAVAILABLE",
            )),
        );
    };
    info!(
        target: "se_manager::web::memory_index_api",
        "operation=memory_index_build full_rebuild={}",
        args.full_rebuild
    );
    let relay = std::sync::Arc::clone(&state.relay);
    let body = match spawn_blocking(move || {
        // Same throttle the desktop uses, so the two surfaces show motion at the
        // same rate rather than one of them flooding its transport.
        let mut emit = throttled(
            move |progress: &crate::memory_index::ingest::IngestProgress| {
                broadcast_progress(&relay, progress);
            },
        );
        service.build(
            &project_root,
            &IngestOptions {
                full_rebuild: args.full_rebuild,
                index_unscoped: args.index_unscoped,
                ..IngestOptions::default()
            },
            &mut emit,
        )
    })
    .await
    {
        Ok(Ok(report)) => IpcBody::ok(report),
        Ok(Err(error)) => {
            error!(
                target: "se_manager::web::memory_index_api",
                "operation=memory_index_build_failed code={}",
                error.code
            );
            IpcBody::<IngestReport>::err(error.detail, error.code)
        }
        Err(error) => IpcBody::<IngestReport>::err(error.to_string(), "MEMORY_INDEX_BUILD_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

/// Fan one progress tick out to subscribed WebSocket clients.
///
/// Delivery is best-effort by design: a browser that missed a tick gets the next
/// one, and the build must not slow down or fail because a client went away.
fn broadcast_progress(
    relay: &std::sync::Arc<crate::web::sink::WsRelaySink>,
    progress: &crate::memory_index::ingest::IngestProgress,
) {
    let Ok(payload) = serde_json::to_value(progress) else {
        return;
    };
    let relay_arc: std::sync::Arc<crate::web::sink::WsRelaySink> = std::sync::Arc::clone(relay);
    let sinks: Vec<std::sync::Arc<dyn crate::web::sink::EventSink>> = vec![relay_arc];
    if let Err(error) =
        crate::web::sink::fan_out(&sinks, None, MEMORY_INDEX_PROGRESS_EVENT, &payload)
    {
        tracing::debug!(
            target: "se_manager::web::memory_index_api",
            "operation=memory_index_progress_degraded code={}",
            error.code
        );
    }
}

/// Ask a running build to stop. `false` means nothing was running.
pub async fn cancel_post(
    State(state): State<AppState>,
    Json(mut args): Json<MemoryIndexScopeArgs>,
) -> impl IntoResponse {
    let project_root = root_or_reject!(state, args.project_root, bool);
    args.project_root = project_root.to_string_lossy().into_owned();
    let params = serde_json::to_value(&args).unwrap_or(serde_json::Value::Null);
    let acp = state.acp.acp_service();
    if acp.core_client().is_some() {
        proxy_memory_host!(state, bool, crate::core::acp::METHOD_MEMORY_CANCEL, params);
    }
    if acp.is_lazy_core() {
        return (StatusCode::OK, Json(IpcBody::ok(false)));
    }
    let service = read_service_or_host!(state, bool, crate::core::acp::METHOD_MEMORY_CANCEL, params);
    let body = match service.cancel_build(&project_root) {
        Ok(cancelled) => IpcBody::ok(cancelled),
        Err(error) => IpcBody::<bool>::err(error.detail, error.code),
    };
    (StatusCode::OK, Json(body))
}

pub async fn status_post(
    State(state): State<AppState>,
    Json(mut args): Json<MemoryIndexScopeArgs>,
) -> impl IntoResponse {
    // Authorization first: an unauthorized root is rejected the same way
    // whether or not this host happens to have the service wired up.
    let project_root = root_or_reject!(state, args.project_root, MemoryIndexStatus);
    args.project_root = project_root.to_string_lossy().into_owned();
    let params = serde_json::to_value(&args).unwrap_or(serde_json::Value::Null);
    let service = read_service_or_host!(
        state,
        MemoryIndexStatus,
        crate::core::acp::METHOD_MEMORY_STATUS,
        params
    );
    let body = match spawn_blocking(move || service.status(&project_root)).await {
        Ok(Ok(status)) => IpcBody::ok(status),
        Ok(Err(error)) => IpcBody::<MemoryIndexStatus>::err(error.detail, error.code),
        Err(error) => {
            IpcBody::<MemoryIndexStatus>::err(error.to_string(), "MEMORY_INDEX_STATUS_FAILED")
        }
    };
    (StatusCode::OK, Json(body))
}

pub async fn search_post(
    State(state): State<AppState>,
    Json(mut args): Json<MemoryIndexSearchArgs>,
) -> impl IntoResponse {
    // Authorization first: an unauthorized root is rejected the same way
    // whether or not this host happens to have the service wired up.
    let project_root = root_or_reject!(state, args.project_root, MemorySearchResponse);
    args.project_root = project_root.to_string_lossy().into_owned();
    let params = serde_json::to_value(&args).unwrap_or(serde_json::Value::Null);
    let service = read_service_or_host!(
        state,
        MemorySearchResponse,
        crate::core::acp::METHOD_MEMORY_SEARCH,
        params
    );
    info!(
        target: "se_manager::web::memory_index_api",
        "operation=memory_index_search agents={}",
        args.request.agents.len()
    );
    let body = match spawn_blocking(move || service.search(&project_root, &args.request)).await {
        Ok(Ok(response)) => IpcBody::ok(response),
        Ok(Err(error)) => IpcBody::<MemorySearchResponse>::err(error.detail, error.code),
        Err(error) => {
            IpcBody::<MemorySearchResponse>::err(error.to_string(), "MEMORY_INDEX_SEARCH_FAILED")
        }
    };
    (StatusCode::OK, Json(body))
}

pub async fn sessions_post(
    State(state): State<AppState>,
    Json(mut args): Json<MemoryIndexListArgs>,
) -> impl IntoResponse {
    // Authorization first: an unauthorized root is rejected the same way
    // whether or not this host happens to have the service wired up.
    let project_root = root_or_reject!(state, args.project_root, Vec<IndexedSession>);
    args.project_root = project_root.to_string_lossy().into_owned();
    let params = serde_json::to_value(&args).unwrap_or(serde_json::Value::Null);
    let service = read_service_or_host!(
        state,
        Vec<IndexedSession>,
        crate::core::acp::METHOD_MEMORY_SESSIONS,
        params
    );
    let body = match spawn_blocking(move || {
        service.list_sessions(
            &project_root,
            args.limit,
            args.include_unscoped,
            &args.agents,
        )
    })
    .await
    {
        Ok(Ok(sessions)) => IpcBody::ok(sessions),
        Ok(Err(error)) => IpcBody::<Vec<IndexedSession>>::err(error.detail, error.code),
        Err(error) => {
            IpcBody::<Vec<IndexedSession>>::err(error.to_string(), "MEMORY_INDEX_LIST_FAILED")
        }
    };
    (StatusCode::OK, Json(body))
}

pub async fn session_post(
    State(state): State<AppState>,
    Json(mut args): Json<MemoryIndexSessionArgs>,
) -> impl IntoResponse {
    // Authorization first: an unauthorized root is rejected the same way
    // whether or not this host happens to have the service wired up.
    let project_root = root_or_reject!(state, args.project_root, Option<MemorySessionDetail>);
    args.project_root = project_root.to_string_lossy().into_owned();
    let params = serde_json::to_value(&args).unwrap_or(serde_json::Value::Null);
    let service = read_service_or_host!(
        state,
        Option<MemorySessionDetail>,
        crate::core::acp::METHOD_MEMORY_SESSION,
        params
    );
    let body = match spawn_blocking(move || {
        service.get_session(
            &project_root,
            &args.session_key,
            args.limit,
            args.include_stale,
            args.include_unscoped,
        )
    })
    .await
    {
        Ok(Ok(detail)) => IpcBody::ok(detail),
        Ok(Err(error)) => IpcBody::<Option<MemorySessionDetail>>::err(error.detail, error.code),
        Err(error) => IpcBody::<Option<MemorySessionDetail>>::err(
            error.to_string(),
            "MEMORY_INDEX_SESSION_FAILED",
        ),
    };
    (StatusCode::OK, Json(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::AcpManager;
    use crate::web::project_registry::ProjectRegistry;
    use crate::web::sink::WsRelaySink;
    use crate::web::test_pty_manager;
    use crate::web::ws::HistoryMode;
    use axum::body::Body;
    use axum::http::Request;
    use axum::routing::post;
    use axum::Router;
    use std::sync::Arc;
    use tower::ServiceExt;

    fn test_state(project_root: &Path) -> AppState {
        let relay = Arc::new(WsRelaySink::new());
        let pty = test_pty_manager();
        AppState {
            acp: crate::core::AcpWebHostHandle::in_process(
                Arc::new(AcpManager::new(vec![])),
                Arc::clone(&relay),
            ),
            terminal: crate::core::TerminalServiceHandle::in_process(Arc::clone(&pty)),
            terminal_events: pty.terminal_events(),
            cwd_tracker: pty.cwd_tracker(),
            git_tracker: pty.git_tracker(),
            exit_code_tracker: pty.exit_code_tracker(),
            pty,
            relay,
            registry: Arc::new(ProjectRegistry::new()),
            registry_persistence: None,
            projects_file: None,
            history_mode: HistoryMode::LiveOnly,
            conversation: None,
            conversation_creation: None,
            project_root: Arc::new(parking_lot::RwLock::new(project_root.to_path_buf())),
            workspace_manifest: None,
            acp_catalog: None,
            acp_install: None,
            memory_index: None,
            skills_hub: None,
            store: None,
        }
    }

    /// The finding this check exists for: an authenticated remote caller naming
    /// `$HOME` would otherwise get one index built over every project on the
    /// machine, because the service's fence enforces "one root per request", not
    /// "a root you are entitled to".
    #[test]
    fn an_ancestor_of_a_registered_project_is_rejected() {
        let state = test_state(Path::new("/Users/qs/project/me/termul"));
        let error = authorized_project_root(&state, "/Users/qs").unwrap_err();
        assert!(
            error.contains("not a registered project root"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn the_current_project_root_is_accepted() {
        let state = test_state(Path::new("/Users/qs/project/me/termul"));
        assert_eq!(
            authorized_project_root(&state, "/Users/qs/project/me/termul").unwrap(),
            PathBuf::from("/Users/qs/project/me/termul")
        );
        // A directory inside it is still that project's tree.
        assert!(authorized_project_root(&state, "/Users/qs/project/me/termul/src").is_ok());
    }

    /// `Path::starts_with` compares whole components, which is the reason a
    /// sibling with a shared prefix is not admitted.
    #[test]
    fn a_sibling_sharing_a_name_prefix_is_not_inside_the_project() {
        let state = test_state(Path::new("/repo"));
        assert!(authorized_project_root(&state, "/repo-fork").is_err());
        assert!(authorized_project_root(&state, "/repo").is_ok());
    }

    #[test]
    fn traversal_and_relative_roots_are_rejected_before_any_lookup() {
        let state = test_state(Path::new("/repo"));
        for bad in ["", "   ", "relative/path", "/repo/../etc"] {
            assert!(
                authorized_project_root(&state, bad).is_err(),
                "{bad:?} should have been rejected"
            );
        }
    }

    /// With nothing registered there is nothing a remote caller may name.
    #[test]
    fn an_empty_registry_and_empty_project_root_admit_nothing() {
        let state = test_state(Path::new(""));
        assert!(authorized_project_root(&state, "/Users/qs").is_err());
        assert!(authorized_project_root(&state, "/").is_err());
    }

    /// End to end through the route, so the rejection body shape is verified and
    /// the check is proven to run before anything else in the handler.
    #[tokio::test]
    async fn the_route_rejects_an_unregistered_root_with_the_scope_error_code() {
        let state = test_state(Path::new("/Users/qs/project/me/termul"));
        let app = Router::new()
            .route("/memory-index/build", post(build_post))
            .with_state(state);
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/memory-index/build")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"projectRoot":"/Users/qs"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["success"], serde_json::json!(false));
        assert_eq!(
            body["code"],
            serde_json::json!(ERR_ROOT_NOT_REGISTERED),
            "body was {body}"
        );
    }

    #[tokio::test]
    async fn lazy_core_memory_web_reads_and_cancel_succeed_without_starting_core() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let state_dir = tempfile::tempdir().unwrap();
        let project_dir = tempfile::tempdir().unwrap();
        let project_root = project_dir.path().canonicalize().unwrap();
        let project_root_str = project_root.to_string_lossy().into_owned();

        let launches = Arc::new(AtomicUsize::new(0));
        let launches_clone = Arc::clone(&launches);
        let acp_handle = crate::core::AcpServiceHandle::lazy_core();
        acp_handle.set_core_launcher(Arc::new(move || {
            launches_clone.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                Err(crate::core::CoreError::InvalidRequest(
                    "memory reads/cancel over HTTP must not start lazy --acp-core".into(),
                ))
            })
        }));

        let memory_service = Arc::new(crate::memory_index::service::MemoryIndexService::new(
            state_dir.path().to_path_buf(),
        ));
        let relay = Arc::new(WsRelaySink::new());
        let pty = test_pty_manager();
        let state = AppState {
            acp: crate::core::resolve_acp_web_host_with_read_only(
                &acp_handle,
                Some(Arc::clone(&relay)),
                None,
                Some(Arc::clone(&memory_service)),
            )
            .unwrap(),
            terminal: crate::core::TerminalServiceHandle::in_process(Arc::clone(&pty)),
            terminal_events: pty.terminal_events(),
            cwd_tracker: pty.cwd_tracker(),
            git_tracker: pty.git_tracker(),
            exit_code_tracker: pty.exit_code_tracker(),
            pty,
            relay,
            registry: Arc::new(ProjectRegistry::new()),
            registry_persistence: None,
            projects_file: None,
            history_mode: HistoryMode::LiveOnly,
            conversation: None,
            conversation_creation: None,
            project_root: Arc::new(parking_lot::RwLock::new(project_root.clone())),
            workspace_manifest: None,
            acp_catalog: None,
            acp_install: None,
            memory_index: Some(memory_service),
            skills_hub: None,
            store: None,
        };

        let app = Router::new()
            .route("/memory-index/status", post(status_post))
            .route("/memory-index/search", post(search_post))
            .route("/memory-index/sessions", post(sessions_post))
            .route("/memory-index/session", post(session_post))
            .route("/memory-index/cancel", post(cancel_post))
            .with_state(state);

        let post_json = |app: Router, uri: &'static str, payload: serde_json::Value| async move {
            let response = app
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(uri)
                        .header("content-type", "application/json")
                        .body(Body::from(serde_json::to_vec(&payload).unwrap()))
                        .unwrap(),
                )
                .await
                .unwrap();
            let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap();
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()
        };

        let status = post_json(
            app.clone(),
            "/memory-index/status",
            serde_json::json!({ "projectRoot": project_root_str }),
        )
        .await;
        assert_eq!(status["success"], serde_json::json!(true));
        assert_eq!(status["data"]["exists"], serde_json::json!(false));

        let search = post_json(
            app.clone(),
            "/memory-index/search",
            serde_json::json!({ "projectRoot": project_root_str, "query": "needle" }),
        )
        .await;
        assert_eq!(search["success"], serde_json::json!(true));
        assert_eq!(search["data"]["hits"], serde_json::json!([]));

        let sessions = post_json(
            app.clone(),
            "/memory-index/sessions",
            serde_json::json!({ "projectRoot": project_root_str }),
        )
        .await;
        assert_eq!(sessions["success"], serde_json::json!(true));
        assert_eq!(sessions["data"], serde_json::json!([]));

        let session = post_json(
            app.clone(),
            "/memory-index/session",
            serde_json::json!({ "projectRoot": project_root_str, "sessionKey": "missing" }),
        )
        .await;
        assert_eq!(session["success"], serde_json::json!(true));
        assert_eq!(session["data"], serde_json::json!(null));

        let cancel = post_json(
            app,
            "/memory-index/cancel",
            serde_json::json!({ "projectRoot": project_root_str }),
        )
        .await;
        assert_eq!(cancel["success"], serde_json::json!(true));
        assert_eq!(cancel["data"], serde_json::json!(false));

        assert_eq!(
            launches.load(Ordering::SeqCst),
            0,
            "memory web reads/cancel must never launch lazy --acp-core"
        );
        assert!(acp_handle.core_client().is_none());
    }
}
