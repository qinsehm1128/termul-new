//! Axum router for the ACP web server (standalone `se-server` + desktop).
//!
//! Exposes `/health`, the live WS upgrade at `/ws`, and static serving of the
//! web client: from disk `ServeDir` in dev (`dist-web/` on disk) or the
//! embedded `rust-embed` bundle in release. The `/ws` route is registered
//! explicitly AHEAD of the static fallback so it is not shadowed by the static
//! mount (AC1).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::{
    extract::{ConnectInfo, Request},
    http::{header, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Router,
};

use crate::acp::{
    AcpCatalogService, AcpInstallService, AcpManager, FileProjectRegistry, WorkspaceManifestService,
};
use crate::pty::PtyManager;
use crate::trackers::{CwdTracker, ExitCodeTracker, GitTracker, TerminalEventHub};
use crate::web::auth::{
    capability_middleware, IngressProvenance, RemoteAccessAuthority, RemoteRouteClass,
};
use crate::web::catalog_api;
use crate::web::cli_session_api;
use crate::web::conversation_api;
use crate::web::conversation_lifecycle_api;
use crate::web::editor_workspaces_api;
use crate::web::fs_api;
use crate::web::git_api;
use crate::web::install_api;
use crate::web::log_api;
use crate::web::mcp_probe_api;
use crate::web::mcp_servers_api;
use crate::web::memory_index_api;
use crate::web::project_registry::ProjectRegistry;
use crate::web::projects_api;
use crate::web::quick_terminal_api;
use crate::web::scheduled_tasks_api;
use crate::web::search_api;
use crate::web::session_workspace_api;
use crate::web::sink::WsRelaySink;
use crate::web::skills_api;
use crate::web::store::WebStore;
use crate::web::terminal_ws::terminal_ws_upgrade;
use crate::web::workspace_api;
use crate::web::worktree_api;
use crate::web::worktree_ops_api;
use crate::web::ws::{ws_upgrade, AppState, HistoryMode};

use super::assets;

pub(super) fn classified_routes(
    routes: Router<AppState>,
    route_class: RemoteRouteClass,
) -> Router<AppState> {
    routes
        .layer(middleware::from_fn(capability_middleware))
        .layer(Extension(route_class))
}

/// Canonical API route registry. Each boundary is assigned an identifier-free
/// static class before authentication/logging middleware runs.
fn api_routes(provenance: IngressProvenance) -> Router<AppState> {
    let mcp_routes = if provenance.allows_local_operator_mutation() {
        Router::<AppState>::new()
            .route(
                "/mcp-servers",
                get(mcp_servers_api::get).put(mcp_servers_api::put),
            )
            .route("/mcp-servers/probe", post(mcp_probe_api::probe))
            .route(
                "/mcp/config",
                get(mcp_servers_api::get).put(mcp_servers_api::put_config),
            )
            .route("/mcp/status", get(mcp_servers_api::status))
            .route(
                "/mcp/host/access",
                get(super::mcp_host_api::get_access).put(super::mcp_host_api::put_access),
            )
            .route("/mcp/host/call", post(super::mcp_host_api::call))
            .route(
                "/mcp/host/access/preview",
                post(super::mcp_host_api::preview_access)
                    .layer(axum::extract::DefaultBodyLimit::max(1024 * 1024)),
            )
            .route("/mcp/probe", post(mcp_probe_api::probe))
    } else {
        Router::<AppState>::new()
            .route("/mcp-servers", get(mcp_servers_api::get))
            .route("/mcp/config", get(mcp_servers_api::get))
            .route("/mcp/status", get(mcp_servers_api::status))
            .route(
                "/mcp/host/access",
                get(super::mcp_host_api::get_access).put(super::mcp_host_api::put_access),
            )
            .route("/mcp/host/call", post(super::mcp_host_api::call))
            .route(
                "/mcp/host/access/preview",
                post(super::mcp_host_api::preview_access)
                    .layer(axum::extract::DefaultBodyLimit::max(1024 * 1024)),
            )
    };

    classified_routes(
        Router::<AppState>::new().route("/health", get(health_check)),
        RemoteRouteClass::Health,
    )
    .merge(super::devices_api::routes())
    .merge(classified_routes(
        Router::<AppState>::new().route(
            "/remote/attachments/stage",
            post(super::remote_attachments_api::stage).layer(axum::extract::DefaultBodyLimit::max(
                super::remote_attachments_api::BODY_LIMIT,
            )),
        ),
        RemoteRouteClass::RemoteAttachment,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/remote/desktop/info", get(super::remote_desktop::info))
            .route(
                "/remote/desktop/screenshot",
                get(super::remote_desktop::screenshot),
            )
            .route("/remote/desktop/stream", get(super::remote_desktop::stream)),
        RemoteRouteClass::RemoteDesktop,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route(
                "/remote-desktop/settings",
                get(super::remote_desktop::get_settings).put(super::remote_desktop::set_settings),
            )
            .route(
                "/remote-desktop/stop",
                post(super::remote_desktop::emergency_stop),
            )
            .route(
                "/api/remote-desktop/settings",
                get(super::remote_desktop::get_settings).put(super::remote_desktop::set_settings),
            )
            .route(
                "/api/remote-desktop/stop",
                post(super::remote_desktop::emergency_stop),
            ),
        RemoteRouteClass::LocalOperator,
    ))
    .merge(classified_routes(
        Router::<AppState>::new().route("/ws", get(ws_upgrade)),
        RemoteRouteClass::AcpWebSocket,
    ))
    .merge(classified_routes(
        Router::<AppState>::new().route("/terminal/ws", get(terminal_ws_upgrade)),
        RemoteRouteClass::TerminalWebSocket,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/projects", get(projects_api::list))
            .route("/projects/default", post(projects_api::set_default_project))
            .route("/editor-workspaces", get(editor_workspaces_api::list))
            .route(
                "/editor-workspaces/parse",
                post(editor_workspaces_api::parse),
            ),
        RemoteRouteClass::Project,
    ))
    .merge(classified_routes(mcp_routes, RemoteRouteClass::Mcp))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/fs/mkdir", post(fs_api::mkdir))
            .route("/fs/write", post(fs_api::write))
            .route("/fs/ls", get(fs_api::ls))
            .route("/fs/browse", get(fs_api::browse))
            .route("/fs/read", get(fs_api::read))
            .route("/fs/image", get(fs_api::image))
            .route("/fs/asset", get(fs_api::asset))
            .route("/fs/preview/{*path}", get(fs_api::preview_asset))
            .route("/fs/info", get(fs_api::info))
            .route("/fs/delete", post(fs_api::delete))
            .route("/fs/rename", post(fs_api::rename))
            .route("/fs/copy", post(fs_api::copy))
            .route("/fs/copy-into", post(fs_api::copy_into))
            .route("/fs/resolve-paths", post(fs_api::resolve_paths))
            .route("/shells", get(fs_api::shells)),
        RemoteRouteClass::Filesystem,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/git/init", post(fs_api::git_init))
            .route("/git/ignore-rules", post(fs_api::git_ignore_rules))
            .route("/git/status", post(git_api::get_status))
            .route("/git/diff", post(git_api::get_diff))
            .route("/git/stage", post(git_api::stage))
            .route("/git/unstage", post(git_api::unstage))
            .route("/git/discard", post(git_api::discard))
            .route("/git/log", post(git_api::get_log))
            .route("/git/commit", post(git_api::commit))
            .route("/git/push", post(git_api::push))
            .route("/git/commit-context", post(git_api::get_commit_context))
            .route("/git/checkout-branch", post(git_api::checkout_branch))
            .route("/git/create-branch", post(git_api::create_branch))
            .route("/git/stash-save", post(git_api::stash_save))
            .route("/git/stash-list", get(git_api::stash_list))
            .route("/git/stash-apply", post(git_api::stash_apply))
            .route("/git/stash-pop", post(git_api::stash_pop))
            .route("/git/stash-drop", post(git_api::stash_drop))
            .route("/git/branch-list", get(git_api::branch_list))
            .route("/git/branch-switch", post(git_api::branch_switch))
            .route("/git/branch-create", post(git_api::branch_create)),
        RemoteRouteClass::Git,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/search/rg-info", get(search_api::rg_info))
            .route("/search/content", post(search_api::content))
            .route("/search/cancel", post(search_api::cancel)),
        RemoteRouteClass::Search,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/skills", get(skills_api::list))
            .route("/skills/status", get(skills_api::status))
            .route("/skills/sync", post(skills_api::sync))
            .route("/skills/preview", post(skills_api::preview))
            .route("/skills/install-preview", post(skills_api::install_preview))
            .route(
                "/skills/operations/{job_id}",
                get(skills_api::operation_status),
            )
            .route(
                "/skills/operations/cancel",
                post(skills_api::cancel_operation),
            )
            .route("/skills/install", post(skills_api::install))
            .route("/skills/project", post(skills_api::project))
            .route("/skills/repair", post(skills_api::repair))
            .route("/skills/{name}", get(skills_api::read)),
        RemoteRouteClass::Skill,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route(
                "/agent-chat/{terminal_id}",
                get(super::agent_chat_api::snapshot),
            )
            .route(
                "/agent-chat/{terminal_id}/send",
                post(super::agent_chat_api::send),
            )
            .route(
                "/agent-chat/{terminal_id}/control",
                post(super::agent_chat_api::control),
            ),
        RemoteRouteClass::AgentChat,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/agent-hooks/status", get(super::agent_hooks_api::status))
            .route("/agent-hooks/state", get(super::agent_hooks_api::sync)),
        RemoteRouteClass::AgentHooksStatus,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/agent-hooks/reload", post(super::agent_hooks_api::reload))
            .route("/agent-hooks/probe", post(super::agent_hooks_api::probe))
            .route(
                "/agent-hooks/preview",
                post(super::agent_hooks_api::preview),
            )
            .route(
                "/agent-hooks/confirm",
                post(super::agent_hooks_api::confirm),
            )
            .route(
                "/agent-hooks/install",
                post(super::agent_hooks_api::install),
            )
            .route(
                "/agent-hooks/uninstall",
                post(super::agent_hooks_api::uninstall),
            )
            .route(
                "/api/agent-hooks/infer-permission-answered",
                post(super::agent_hooks_api::infer_permission_answered),
            ),
        RemoteRouteClass::AgentHooksManage,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route(
                "/agent-hooks/resume-plan",
                post(super::agent_hooks_api::resume_plan),
            )
            .route(
                "/agent-hooks/resume-spawn",
                post(super::agent_hooks_api::resume_spawn),
            ),
        RemoteRouteClass::AgentHooksResume,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route(
                "/cli-sessions",
                get(cli_session_api::list_get).post(cli_session_api::list_post),
            )
            .route("/cli-sessions/live", get(cli_session_api::live_get))
            .route("/cli-sessions/resolve", post(cli_session_api::resolve_post)),
        RemoteRouteClass::CliSession,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            // Build is the one mutating route, and it mirrors the single
            // explicit user action in the desktop UI. Nothing on a startup,
            // mount or list path reaches it.
            .route("/memory-index/build", post(memory_index_api::build_post))
            .route("/memory-index/cancel", post(memory_index_api::cancel_post))
            .route("/memory-index/status", post(memory_index_api::status_post))
            .route("/memory-index/search", post(memory_index_api::search_post))
            .route(
                "/memory-index/sessions",
                post(memory_index_api::sessions_post),
            )
            .route(
                "/memory-index/session",
                post(memory_index_api::session_post),
            ),
        RemoteRouteClass::MemoryIndex,
    ))
    .merge(classified_routes(
        Router::<AppState>::new().route("/log/frontend-error", post(log_api::frontend_error)),
        RemoteRouteClass::FrontendLog,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/workspace/{projectId}", get(workspace_api::get))
            .route("/workspace/{projectId}/write", post(workspace_api::write))
            .route("/workspace/{projectId}/delete", post(workspace_api::delete)),
        RemoteRouteClass::Workspace,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route(
                "/conversations/host-status",
                get(conversation_api::host_status),
            )
            .route("/conversations", get(conversation_api::list))
            .route(
                "/conversations/resolve-legacy",
                post(conversation_api::resolve_legacy),
            )
            .route(
                "/conversations/{conversationId}",
                get(conversation_api::get),
            )
            .route(
                "/conversations/{conversationId}/binding",
                get(conversation_api::current_binding),
            )
            .route(
                "/conversations/{conversationId}/open",
                post(conversation_api::open),
            )
            .route(
                "/conversations/{conversationId}/rename",
                post(conversation_api::rename),
            )
            .route(
                "/conversations/{conversationId}/attach-project",
                post(conversation_api::attach_project),
            )
            .route(
                "/conversations/{conversationId}/detach-project",
                post(conversation_api::detach_project),
            )
            .route(
                "/conversations/{conversationId}/execution-target",
                post(conversation_api::update_execution_target),
            )
            .route(
                "/conversations/{conversationId}/workspace",
                get(session_workspace_api::get).post(session_workspace_api::write),
            )
            .route(
                "/conversations/{conversationId}/lifecycle/detach",
                post(conversation_lifecycle_api::detach),
            )
            .route(
                "/conversations/{conversationId}/lifecycle/rebind",
                post(conversation_lifecycle_api::rebind),
            )
            .route(
                "/conversations/{conversationId}/lifecycle/suspend",
                post(conversation_lifecycle_api::suspend),
            )
            .route(
                "/conversations/{conversationId}/lifecycle/replace",
                post(conversation_lifecycle_api::replace),
            )
            .route(
                "/conversations/{conversationId}/lifecycle/delete",
                post(conversation_lifecycle_api::delete),
            ),
        RemoteRouteClass::Conversation,
    ))
    .merge(classified_routes(
        Router::<AppState>::new().route(
            "/conversation-recovery/resolve",
            post(conversation_api::resolve_recovery),
        ),
        RemoteRouteClass::Recovery,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/scheduled-tasks", get(scheduled_tasks_api::list))
            .route(
                "/scheduled-tasks/preview",
                post(scheduled_tasks_api::preview),
            )
            .route(
                "/scheduled-tasks/drafts",
                post(scheduled_tasks_api::create_draft),
            )
            .route("/scheduled-tasks/{taskId}", get(scheduled_tasks_api::get))
            .route(
                "/scheduled-tasks/{taskId}/draft",
                post(scheduled_tasks_api::update_draft),
            )
            .route(
                "/scheduled-tasks/{taskId}/activate",
                post(scheduled_tasks_api::activate),
            )
            .route(
                "/scheduled-tasks/{taskId}/pause",
                post(scheduled_tasks_api::pause),
            )
            .route(
                "/scheduled-tasks/{taskId}/resume",
                post(scheduled_tasks_api::resume),
            )
            .route(
                "/scheduled-tasks/{taskId}/delete",
                post(scheduled_tasks_api::delete_task),
            )
            .route(
                "/scheduled-tasks/{taskId}/run",
                post(scheduled_tasks_api::run_now),
            )
            .route(
                "/scheduled-tasks/{taskId}/runs",
                get(scheduled_tasks_api::list_runs),
            )
            .route(
                "/scheduled-tasks/{taskId}/runs/{runId}/retry",
                post(scheduled_tasks_api::retry_run),
            )
            .route(
                "/scheduled-tasks/{taskId}/audit",
                get(scheduled_tasks_api::list_audit),
            ),
        RemoteRouteClass::ScheduledTask,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route(
                "/quick-terminals",
                get(quick_terminal_api::list).post(quick_terminal_api::create),
            )
            .route("/quick-terminals/open", post(quick_terminal_api::open))
            .route("/quick-terminals/rename", post(quick_terminal_api::rename))
            .route("/quick-terminals/delete", post(quick_terminal_api::delete))
            .route("/quick-terminals/close", post(quick_terminal_api::close))
            .route(
                "/quick-terminals/create-terminal",
                post(quick_terminal_api::create_terminal),
            )
            .route(
                "/quick-terminals/close-terminal",
                post(quick_terminal_api::close_terminal),
            ),
        RemoteRouteClass::QuickTerminal,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/acp/catalog", get(catalog_api::list))
            .route("/acp/catalog/opt-in", post(catalog_api::set_opt_in)),
        RemoteRouteClass::AcpCatalog,
    ))
    .merge(classified_routes(
        Router::<AppState>::new().route("/acp/install", post(install_api::install)),
        RemoteRouteClass::AcpInstall,
    ))
    .merge(classified_routes(
        Router::<AppState>::new()
            .route("/worktree/list", post(worktree_api::list))
            .route("/worktree/create", post(worktree_api::create))
            .route("/worktree/remove", post(worktree_api::remove))
            .route("/worktree/branches", get(worktree_api::branches))
            .route("/worktree/check-dirty", get(worktree_api::check_dirty))
            .route(
                "/worktree/resolve-base-branch",
                post(worktree_api::resolve_base_branch),
            )
            .route(
                "/worktree/copy-include-files",
                post(worktree_api::copy_include_files),
            )
            .merge(worktree_ops_api::routes()),
        RemoteRouteClass::Worktree,
    ))
    .merge(super::plugins_api::routes())
}

/// Build the ACP web-server Axum router (serves the web client + WS + health).
///
/// `ws_relay` is threaded into the router state so `/ws` can subscribe clients
/// and replay cursors (Story 1.4). The `/ws` + `/health` routes are registered
/// BEFORE the static fallback so the static mount cannot shadow them (AC1).
///
/// `project_root` (PR-S4) is the containment boundary for the OPERATION
/// routes (`/git/*`, `/skills`, `/search/content`) — enforced by
/// [`git_api::ensure_within_project_boundary`] (accepts the default
/// `project_root` or any registered, non-archived project root; rejects
/// with `OUTSIDE_PROJECT_ROOT`). The `/fs/*` browse/read routes (`ls`/`browse`/
/// `read`/`info`/`image`) apply ingress provenance and canonical project-root
/// checks for remote access, while trusted loopback retains desktop parity.
/// `/fs/*` writes (`mkdir`/`write`/`delete`/`rename`/`copy`) stay loopback-only
/// (`check_local_only`, `FORBIDDEN`).
/// Resolved by the caller from `ServerConfig::project_root` (or its default).
///
/// The static fallback serves from disk `ServeDir` in dev (`dist-web/` on disk)
/// or from the embedded `Assets` bundle in release — see
/// [`assets::static_fallback`].
#[allow(clippy::too_many_arguments)]
pub fn router(
    acp: crate::core::AcpWebHostHandle,
    pty: Arc<PtyManager>,
    terminal: crate::core::TerminalServiceHandle,
    terminal_events: TerminalEventHub,
    cwd_tracker: Arc<CwdTracker>,
    git_tracker: Arc<GitTracker>,
    exit_code_tracker: Arc<ExitCodeTracker>,
    ws_relay: Arc<WsRelaySink>,
    registry: Arc<ProjectRegistry>,
    registry_persistence: Option<Arc<parking_lot::Mutex<FileProjectRegistry>>>,
    projects_file: Option<PathBuf>,
    project_root: PathBuf,
    history_mode: HistoryMode,
    conversation: Option<Arc<crate::conversation::ConversationApplicationService>>,
    conversation_creation: Option<Arc<crate::conversation::ConversationCreationService>>,
    workspace_manifest: Option<Arc<WorkspaceManifestService>>,
    acp_catalog: Option<Arc<AcpCatalogService>>,
    acp_install: Option<Arc<AcpInstallService>>,
    memory_index: Option<Arc<crate::memory_index::service::MemoryIndexService>>,
    skills_hub: Option<Arc<crate::skills::service::SkillsHubService>>,
    store: Option<Arc<WebStore>>,
    authority: Arc<RemoteAccessAuthority>,
) -> Router {
    crate::commands::register_hook_owner_resolver(terminal.clone());
    #[cfg(not(test))]
    if let (Some(conversation), Some(manifest), Some(store)) =
        (&conversation, &workspace_manifest, &store)
    {
        crate::cli_session::identity_gc::register(crate::cli_session::identity_gc::GcContext {
            repository: Arc::clone(conversation.session_workspace().repository()),
            manifest_root: manifest.root().to_path_buf(),
            layout_file: store.path().to_path_buf(),
            terminal: terminal.clone(),
        });
    }
    #[cfg(not(test))]
    if crate::agent_hooks::start().is_err() {
        log::error!(target: "se_manager::agent_hooks", "operation=agent_hook_receiver kind=start_failed count=1");
    }
    crate::agent_chat::start(terminal.clone());
    let chat_relay = Arc::downgrade(&ws_relay);
    crate::agent_chat::subscribe(Arc::new(move |event| {
        if let (Some(relay), Ok(payload)) = (chat_relay.upgrade(), serde_json::to_value(event)) {
            let sinks: Vec<Arc<dyn super::sink::EventSink>> = vec![relay];
            let _ = super::sink::fan_out(&sinks, None, "agent-chat-updated", &payload);
        }
    }));
    let hook_relay = Arc::downgrade(&ws_relay);
    crate::agent_hooks::state::subscribe(Arc::new(move |event| {
        if let (Some(relay), Ok(payload)) = (hook_relay.upgrade(), serde_json::to_value(event)) {
            let sinks: Vec<Arc<dyn super::sink::EventSink>> = vec![relay];
            let _ = super::sink::fan_out(&sinks, None, "agent-hooks-state", &payload);
        }
    }));
    if let Some(manager) = acp.in_process_manager() {
        manager.set_terminal_service(terminal.clone());
    }
    let provenance = authority.ingress_provenance();
    let mut r = api_routes(provenance);
    // Static fallback: disk ServeDir in dev (dist-web/ on disk) or the embedded
    // bundle in release. `/health` + `/ws` are registered above so the static
    // mount cannot shadow them (Story 1.3 AC1).
    if assets::dist_web_ready() {
        r = r.fallback_service(assets::static_service());
    } else {
        r = r.fallback(assets::serve_embedded);
    }
    // CAP-1: wrap the initial project_root in `Arc<RwLock<PathBuf>>` so the
    // registry can rebind it in place on a project switch (the handle is
    // the *same* `Arc` `AppState.project_root` owns). Register it with the
    // registry before building `AppState` so `set` / `set_default_project`
    // mutations can recompute + write the canonical path here.
    let project_root_handle = std::sync::Arc::new(parking_lot::RwLock::new(project_root));
    registry.set_project_root_handle(std::sync::Arc::clone(&project_root_handle));

    r.with_state(AppState {
        acp,
        terminal,
        pty,
        terminal_events,
        cwd_tracker,
        git_tracker,
        exit_code_tracker,
        relay: ws_relay,
        registry,
        registry_persistence,
        projects_file: projects_file.map(Arc::new),
        history_mode,
        conversation,
        conversation_creation,
        workspace_manifest,
        acp_catalog,
        acp_install,
        memory_index,
        skills_hub,
        store,
        project_root: project_root_handle,
    })
    .layer(Extension(provenance))
    .layer(Extension(authority))
}

/// Same as [`router`], but with an injectable static-root for unit tests.
///
/// Patch 9: this variant ALWAYS sets `workspace_manifest: None` so the
/// `/workspace/*` routes run in degraded fresh-only mode (get → `Ok(None)`;
/// write → `WORKSPACE_MANIFEST_UNAVAILABLE`; delete → `Ok(())`). It is
/// intended for tests/dev only — production callers must use [`router`]
/// (which threads the real `WorkspaceManifestService`) so the web/remote
/// client gets a live manifest store. Adding a `workspace_manifest`
/// parameter here would break every test call site for no real benefit
/// (the tests do not exercise the manifest routes); the doc comment
/// surfaces the degraded behavior loudly enough that a production caller
/// won't silently pick this variant.
pub fn router_with_static(
    acp: Arc<AcpManager>,
    pty: Arc<PtyManager>,
    ws_relay: Arc<WsRelaySink>,
    registry: Arc<ProjectRegistry>,
    static_dir: &Path,
    project_root: PathBuf,
) -> Router {
    acp.set_terminal_service(crate::core::TerminalServiceHandle::in_process(Arc::clone(
        &pty,
    )));
    let terminal = crate::core::TerminalServiceHandle::in_process(Arc::clone(&pty));
    let acp = crate::core::AcpWebHostHandle::in_process(acp, Arc::clone(&ws_relay));
    api_routes(IngressProvenance::LocalOperator)
        .fallback_service(assets::static_service_from(static_dir))
        // CAP-1: same RwLock wrap + handle registration as `router`.
        .with_state({
            let project_root_handle = std::sync::Arc::new(parking_lot::RwLock::new(project_root));
            registry.set_project_root_handle(std::sync::Arc::clone(&project_root_handle));
            AppState {
                acp,
                terminal,
                // Same degrade rationale as the manifest/catalog services above:
                // this variant exists for fixtures that do not exercise the
                // memory routes, which then report MEMORY_INDEX_UNAVAILABLE.
                memory_index: None,
                skills_hub: None,
                terminal_events: pty.terminal_events(),
                cwd_tracker: pty.cwd_tracker(),
                git_tracker: pty.git_tracker(),
                exit_code_tracker: pty.exit_code_tracker(),
                pty,
                relay: ws_relay,
                registry,
                registry_persistence: None,
                projects_file: None,
                history_mode: HistoryMode::LiveOnly,
                conversation: None,
                conversation_creation: None,
                workspace_manifest: None,
                acp_catalog: None,
                acp_install: None,
                store: None,
                project_root: project_root_handle,
            }
        })
        .layer(Extension(IngressProvenance::LocalOperator))
        .layer(Extension(Arc::new(RemoteAccessAuthority::unconfigured())))
}

/// Liveness probe. Loopback (and tests without ConnectInfo) stay open so the
/// desktop can check itself. Non-loopback callers must present the pairing bearer.
async fn health_check(
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    request: Request,
) -> Response {
    let peer = request
        .extensions()
        .get::<ConnectInfo<std::net::SocketAddr>>()
        .map(|info| info.0.ip());
    if health_probe_is_local(peer) {
        return (StatusCode::OK, "OK").into_response();
    }
    let token = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or("");
    match authority
        .verify_bearer_for_peer(token, peer.unwrap_or(std::net::IpAddr::from([0, 0, 0, 0])))
    {
        Ok(_) => (StatusCode::OK, "OK").into_response(),
        Err(error) => crate::web::auth::auth_error_response(error),
    }
}

fn health_probe_is_local(peer: Option<std::net::IpAddr>) -> bool {
    match peer {
        None => true,
        Some(ip) => ip.is_loopback() || ip.is_unspecified(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tower::ServiceExt;

    /// Temp directory removed on drop (including panic paths).
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock")
                .as_nanos();
            let path = std::env::temp_dir().join(format!("se-manager-web-assets-{label}-{nanos}"));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn route_test_state(root: &Path) -> AppState {
        let relay = Arc::new(WsRelaySink::new());
        let pty = crate::web::test_pty_manager();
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
            workspace_manifest: None,
            acp_catalog: None,
            acp_install: None,
            memory_index: None,
            skills_hub: None,
            store: None,
            project_root: Arc::new(parking_lot::RwLock::new(root.to_path_buf())),
        }
    }

    fn test_router_with_fixture(dir: &Path) -> Router {
        // PR-S4: `router_with_static` now requires a project root for the
        // fs_api boundary. The fixture tests under `assets.rs` only exercise
        // `/health` and `/ws` (no fs routes), so any existing directory works;
        // we pass the OS temp dir for symmetry with the legacy default.
        router_with_static(
            Arc::new(AcpManager::new(vec![])),
            crate::web::test_pty_manager(),
            Arc::new(WsRelaySink::new()),
            Arc::new(crate::web::project_registry::ProjectRegistry::new()),
            dir,
            std::env::temp_dir(),
        )
    }

    #[tokio::test]
    async fn public_tunnel_loopback_cannot_reach_any_local_mutation_class() {
        const TOKEN: &str = "public-router-test-token";
        let _log_guard = crate::web::auth::test_tracing::lock().await;
        let authority = Arc::new(RemoteAccessAuthority::for_tests(TOKEN));
        authority
            .set_public_origin(url::Url::parse("https://public.example.test").unwrap())
            .unwrap();
        authority.set_ingress_provenance(IngressProvenance::PublicTunnel);
        let app = api_routes(IngressProvenance::PublicTunnel)
            .with_state(route_test_state(std::env::temp_dir().as_path()))
            .layer(Extension(IngressProvenance::PublicTunnel))
            .layer(Extension(authority));

        for (path, method, body, omitted) in [
            (
                "/fs/write",
                "POST",
                r#"{"path":"/tmp/se-manager-public-denied","content":"x"}"#,
                false,
            ),
            ("/git/stage", "POST", r#"{"cwd":"/tmp","path":"x"}"#, false),
            (
                "/git/ignore-rules",
                "POST",
                r#"{"cwd":"/tmp","content":"x"}"#,
                false,
            ),
            (
                "/worktree/create",
                "POST",
                r#"{"projectPath":"/tmp","name":"n","branch":"b","isNewBranch":true}"#,
                false,
            ),
            ("/workspace/opaque/write", "POST", "{}", false),
            (
                "/projects/default",
                "POST",
                r#"{"projectId":"opaque"}"#,
                false,
            ),
            ("/acp/install", "POST", r#"{"agentId":"opaque"}"#, false),
            (
                "/log/frontend-error",
                "POST",
                r#"{"message":"opaque"}"#,
                false,
            ),
            ("/mcp-servers/probe", "POST", "{}", true),
            ("/mcp/probe", "POST", "{}", true),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(path)
                        .header("content-type", "application/json")
                        .header("authorization", format!("Bearer {TOKEN}"))
                        .header("origin", "https://public.example.test")
                        .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                            [127, 0, 0, 1],
                            40123,
                        ))))
                        .body(Body::from(body))
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let text = String::from_utf8_lossy(&body);
            if omitted {
                assert_eq!(status, StatusCode::NOT_FOUND, "path={path} body={text}");
            } else {
                assert_eq!(status, StatusCode::OK, "path={path} body={text}");
                assert!(text.contains("FORBIDDEN"), "path={path} body={text}");
            }
        }

        let local_authority = Arc::new(RemoteAccessAuthority::for_tests(TOKEN));
        local_authority
            .set_public_origin(url::Url::parse("https://public.example.test").unwrap())
            .unwrap();
        let local = api_routes(IngressProvenance::LocalOperator)
            .with_state(route_test_state(std::env::temp_dir().as_path()))
            .layer(Extension(IngressProvenance::LocalOperator))
            .layer(Extension(local_authority));
        let local_response = local
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/fs/write")
                    .header("content-type", "application/json")
                    .header("authorization", format!("Bearer {TOKEN}"))
                    .header("origin", "https://public.example.test")
                    .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                        [127, 0, 0, 1],
                        40124,
                    ))))
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_ne!(local_response.status(), StatusCode::NOT_FOUND);
        let local_body = axum::body::to_bytes(local_response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(!String::from_utf8_lossy(&local_body).contains("FORBIDDEN"));
    }

    #[tokio::test]
    async fn image_and_info_routes_require_bearer_and_allow_project_reads() {
        const TOKEN: &str = "image-route-token";
        let dir = TempDir::new("image-auth");
        let image = dir.path().join("image.png");
        std::fs::write(&image, b"\x89PNG\r\n\x1a\n").unwrap();
        let authority = Arc::new(RemoteAccessAuthority::for_tests(TOKEN));
        let app = api_routes(IngressProvenance::PublicTunnel)
            .with_state(route_test_state(dir.path()))
            .layer(Extension(IngressProvenance::PublicTunnel))
            .layer(Extension(authority));
        for route in ["image", "info"] {
            let uri = format!("/fs/{route}?path={}", image.display());
            let denied = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(&uri)
                        .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                            [127, 0, 0, 1],
                            1234,
                        ))))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(denied.status(), StatusCode::UNAUTHORIZED, "{route}");
            let allowed = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(&uri)
                        .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                        .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                            [127, 0, 0, 1],
                            1234,
                        ))))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(allowed.status(), StatusCode::OK, "{route}");
            if route == "image" {
                assert_eq!(allowed.headers()[header::CONTENT_TYPE], "image/png");
            } else {
                let body = axum::body::to_bytes(allowed.into_body(), 4096)
                    .await
                    .unwrap();
                assert!(
                    serde_json::from_slice::<serde_json::Value>(&body).unwrap()["success"]
                        .as_bool()
                        .unwrap()
                );
            }
        }
    }

    #[tokio::test]
    async fn health_returns_ok() {
        let dir = TempDir::new("health");
        let resp = test_router_with_fixture(dir.path())
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .body(Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("router response");
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("read body");
        assert_eq!(&body[..], b"OK");
    }

    #[tokio::test]
    async fn health_requires_bearer_from_lan_peer() {
        const TOKEN: &str = "health-lan-token";
        let authority = Arc::new(RemoteAccessAuthority::for_tests(TOKEN));
        let app = api_routes(IngressProvenance::PublicTunnel)
            .with_state(route_test_state(std::env::temp_dir().as_path()))
            .layer(Extension(IngressProvenance::PublicTunnel))
            .layer(Extension(authority));
        let denied = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                        [10, 0, 0, 5],
                        1,
                    ))))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        let allowed = app
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                    .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                        [10, 0, 0, 5],
                        1,
                    ))))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(allowed.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn ws_route_no_longer_returns_501_placeholder() {
        let dir = TempDir::new("ws");
        let resp = test_router_with_fixture(dir.path())
            .oneshot(
                Request::builder()
                    .uri("/ws")
                    .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                        [127, 0, 0, 1],
                        3000,
                    ))))
                    .body(Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("router response");
        // Story 1.4: /ws is now a live WS upgrade handler. A non-WS GET (no
        // Upgrade headers) is rejected with a 4xx (400/426) — NOT the old 501
        // placeholder (AC1).
        assert_ne!(
            resp.status(),
            StatusCode::NOT_IMPLEMENTED,
            "/ws must not return the old 501 placeholder"
        );
        assert!(
            resp.status().is_client_error(),
            "/ws non-WS request should be a 4xx rejection, got {}",
            resp.status()
        );
    }

    #[tokio::test]
    async fn root_serves_index_html_from_fixture() {
        let dir = TempDir::new("root");
        fs::write(
            dir.path().join("index.html"),
            "<!doctype html><html><body>se-manager-web-fixture</body></html>",
        )
        .expect("write index.html");
        fs::create_dir_all(dir.path().join("assets")).expect("assets dir");
        fs::write(dir.path().join("assets/app.js"), "console.log('fixture');")
            .expect("write asset");

        let app = test_router_with_fixture(dir.path());

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/")
                    .body(Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("router response");
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("read body");
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains("se-manager-web-fixture"),
            "expected fixture marker in body, got: {text}"
        );

        let asset = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/assets/app.js")
                    .body(Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("asset response");
        assert_eq!(asset.status(), StatusCode::OK);

        // SPA fallback: unmatched path still returns index.html
        let spa = app
            .oneshot(
                Request::builder()
                    .uri("/some/deep/client-route")
                    .body(Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("spa response");
        assert_eq!(spa.status(), StatusCode::OK);
        let spa_body = axum::body::to_bytes(spa.into_body(), usize::MAX)
            .await
            .expect("read spa body");
        assert!(String::from_utf8_lossy(&spa_body).contains("se-manager-web-fixture"));
    }

    #[tokio::test]
    async fn missing_dist_web_yields_404_not_503_stub() {
        let dir = TempDir::new("missing");
        // Empty dir — no index.html
        let resp = test_router_with_fixture(dir.path())
            .oneshot(
                Request::builder()
                    .uri("/")
                    .body(Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("router response");
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("read body");
        let text = String::from_utf8_lossy(&body);
        assert!(
            !text.contains("Static bundle not embedded yet"),
            "must not return the old 503 stub text, got: {text}"
        );
    }

    #[tokio::test]
    async fn nonexistent_static_root_yields_404() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let missing = std::env::temp_dir().join(format!("se-manager-web-assets-absent-{nanos}"));
        assert!(!missing.exists(), "path must not exist");

        let resp = test_router_with_fixture(&missing)
            .oneshot(
                Request::builder()
                    .uri("/")
                    .body(Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("router response");
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn quick_terminal_close_is_a_registered_route() {
        let dir = TempDir::new("quick-terminal-close");
        fs::write(dir.path().join("index.html"), "<html>fixture</html>").expect("index");
        let status = |path: &'static str| {
            let router = test_router_with_fixture(dir.path());
            async move {
                router
                    .oneshot(
                        Request::builder()
                            .method("POST")
                            .uri(path)
                            .header("content-type", "application/json")
                            .body(Body::from("{}"))
                            .expect("build request"),
                    )
                    .await
                    .expect("router response")
                    .status()
            }
        };
        let registered = status("/quick-terminals/delete").await;
        assert_ne!(registered, status("/quick-terminals/not-a-route").await);
        assert_eq!(status("/quick-terminals/close").await, registered);
        assert_eq!(status("/quick-terminals/create-terminal").await, registered);
        assert_eq!(status("/quick-terminals/close-terminal").await, registered);
    }

    #[tokio::test]
    async fn quick_terminal_tab_routes_require_bearer_before_body_extraction() {
        let _log_guard = crate::web::auth::test_tracing::lock().await;
        let authority = Arc::new(RemoteAccessAuthority::for_tests("quick-tabs-token"));
        let app = api_routes(IngressProvenance::LocalOperator)
            .with_state(route_test_state(std::env::temp_dir().as_path()))
            .layer(Extension(IngressProvenance::LocalOperator))
            .layer(Extension(authority));
        for path in [
            "/quick-terminals/create-terminal",
            "/quick-terminals/close-terminal",
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri(path)
                        .header("content-type", "application/json")
                        .body(Body::from("{}"))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
        }
    }

    fn tiny_png() -> Vec<u8> {
        let image = image::RgbaImage::from_pixel(3, 2, image::Rgba([9, 8, 7, 255]));
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut out, image::ImageFormat::Png)
            .expect("encode png");
        out.into_inner()
    }

    #[tokio::test]
    async fn attachment_stage_requires_bearer_and_returns_absolute_path() {
        const TOKEN: &str = "attachment-stage-token";
        let authority = Arc::new(RemoteAccessAuthority::for_tests(TOKEN));
        let app = api_routes(IngressProvenance::LocalOperator)
            .with_state(route_test_state(std::env::temp_dir().as_path()))
            .layer(Extension(IngressProvenance::LocalOperator))
            .layer(Extension(authority));
        let png = tiny_png();

        let denied = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/remote/attachments/stage")
                    .header(header::CONTENT_TYPE, "image/png")
                    .body(Body::from(png.clone()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);

        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/remote/attachments/stage")
                    .header(header::CONTENT_TYPE, "image/png")
                    .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                    .body(Body::from(png))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).expect("json body");
        assert_eq!(json["success"], serde_json::Value::Bool(true));
        let staged_path = json["data"]["path"].as_str().expect("absolute path");
        assert!(staged_path.starts_with('/'), "{staged_path}");
        assert!(staged_path.ends_with(".png"), "{staged_path}");
        assert_eq!(json["data"]["width"], 3);
        assert_eq!(json["data"]["height"], 2);
        assert_eq!(json["data"]["mime"], "image/png");
        let _ = fs::remove_file(staged_path);
    }

    #[tokio::test]
    async fn attachment_stage_rejects_wrong_content_type() {
        const TOKEN: &str = "attachment-content-type-token";
        let authority = Arc::new(RemoteAccessAuthority::for_tests(TOKEN));
        let app = api_routes(IngressProvenance::LocalOperator)
            .with_state(route_test_state(std::env::temp_dir().as_path()))
            .layer(Extension(IngressProvenance::LocalOperator))
            .layer(Extension(authority));
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/remote/attachments/stage")
                    // A syntactically invalid MIME type: `image/gif` and other
                    // non-raster images are valid generic file uploads now.
                    .header(header::CONTENT_TYPE, "not-a-mime")
                    .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                    .body(Body::from(tiny_png()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).expect("json body");
        assert_eq!(json["success"], serde_json::Value::Bool(false));
        assert_eq!(json["code"], "UNSUPPORTED_MEDIA_TYPE");
    }

    #[tokio::test]
    async fn attachment_stage_requires_terminal_input_scope() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (_lease, _) = authority
            .adopt_or_issue_desktop_credential(None)
            .expect("desktop credential");
        let code = authority.issue_pairing_code().expect("pairing code");
        let paired = authority
            .pair_device(crate::web::devices::PairRequest {
                code: code.code,
                name: "Phone".into(),
                platform: "ios".into(),
            })
            .expect("pair device");
        authority
            .set_device_scopes(&paired.device_id, vec!["view".to_string()])
            .expect("restrict scopes");

        let app = api_routes(IngressProvenance::LocalOperator)
            .with_state(route_test_state(std::env::temp_dir().as_path()))
            .layer(Extension(IngressProvenance::LocalOperator))
            .layer(Extension(authority));
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/remote/attachments/stage")
                    .header(header::CONTENT_TYPE, "image/png")
                    .header(
                        header::AUTHORIZATION,
                        format!("Bearer {}", paired.device_token),
                    )
                    .body(Body::from(tiny_png()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).expect("json body");
        assert_eq!(json["code"], "FORBIDDEN");
        assert_eq!(json["capability"], "terminal.input");
    }

    fn asset_uri(path: &Path) -> String {
        format!(
            "/fs/asset?path={}",
            path.to_string_lossy()
                .replace(' ', "%20")
                .replace('\\', "%5C")
        )
    }

    #[tokio::test]
    async fn attachment_stage_accepts_generic_file_and_sanitizes_traversal_name() {
        const TOKEN: &str = "attachment-generic-token";
        let authority = Arc::new(RemoteAccessAuthority::for_tests(TOKEN));
        let app = api_routes(IngressProvenance::LocalOperator)
            .with_state(route_test_state(std::env::temp_dir().as_path()))
            .layer(Extension(IngressProvenance::LocalOperator))
            .layer(Extension(authority));
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/remote/attachments/stage")
                    .header(header::CONTENT_TYPE, "application/pdf")
                    .header("x-attachment-filename", "../../evil.pdf")
                    .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                    .body(Body::from("%PDF-1.4 fixture"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).expect("json body");
        assert_eq!(json["data"]["mime"], "application/pdf");
        assert_eq!(json["data"]["fileName"], "evil.pdf");
        assert_eq!(json["data"]["width"], 0);
        assert_eq!(json["data"]["height"], 0);
        let staged_path = json["data"]["path"].as_str().expect("absolute path");
        assert!(staged_path.starts_with('/'), "{staged_path}");
        assert!(staged_path.ends_with(".pdf"), "{staged_path}");
        assert_eq!(fs::read(staged_path).unwrap(), b"%PDF-1.4 fixture");
        let _ = fs::remove_file(staged_path);
    }

    #[tokio::test]
    async fn attachment_stage_rejects_oversized_file() {
        const TOKEN: &str = "attachment-oversize-token";
        let authority = Arc::new(RemoteAccessAuthority::for_tests(TOKEN));
        let app = api_routes(IngressProvenance::LocalOperator)
            .with_state(route_test_state(std::env::temp_dir().as_path()))
            .layer(Extension(IngressProvenance::LocalOperator))
            .layer(Extension(authority));
        let oversize = vec![b'a'; super::super::remote_attachments_api::BODY_LIMIT + 1];
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/remote/attachments/stage")
                    .header(header::CONTENT_TYPE, "application/octet-stream")
                    .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                    .body(Body::from(oversize))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn fs_asset_requires_bearer_and_serves_project_file() {
        const TOKEN: &str = "fs-asset-token";
        let dir = TempDir::new("fs-asset");
        let file = dir.path().join("index.html");
        fs::write(&file, "<html>preview</html>").expect("write asset");
        let authority = Arc::new(RemoteAccessAuthority::for_tests(TOKEN));
        let app = api_routes(IngressProvenance::LocalOperator)
            .with_state(route_test_state(dir.path()))
            .layer(Extension(IngressProvenance::LocalOperator))
            .layer(Extension(authority));
        let uri = asset_uri(&file);

        let denied = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(uri.clone())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);

        let response = app
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()["content-type"],
            "text/html; charset=utf-8"
        );
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.headers()["cache-control"], "no-store");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(body.as_ref(), b"<html>preview</html>");
    }

    #[tokio::test]
    async fn api_routes_keep_priority_over_static_fallback() {
        let dir = TempDir::new("priority");
        fs::write(dir.path().join("index.html"), "<html>fixture</html>").expect("index");
        // Even if someone drops health.html, /health must stay the probe.
        fs::write(dir.path().join("health"), "not-the-probe").expect("health file");

        let resp = test_router_with_fixture(dir.path())
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .body(Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("router response");
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("read body");
        assert_eq!(&body[..], b"OK");
    }
}
