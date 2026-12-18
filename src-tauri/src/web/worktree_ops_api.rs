//! Axum HTTP router for the Wave 1B Worktree Ops Suite + Global Memory Search
//! (full Desktop / Web / iOS parity).
//!
//! Exposes transport-neutral `IpcBody<T>` endpoints mirroring the Tauri command
//! domain:
//! - Worktree local port scanner / probe / safe kill (`worktree::ports`)
//! - `.se-manager.yaml` / `orca.yaml` config load, SHA-256 trust & env vars (`worktree::config`)
//! - Merged / stale worktree cleanup scan & explicit execute (`worktree::cleanup`)
//! - Incremental Claude / Codex usage scanner (`usage`)
//! - Multi-account profile management & rate-limit rotation (`agent_accounts`)
//! - Environment Doctor (`doctor`)
//! - Lightweight `gh` CLI GitHub bridge & work-item URL parser (`github`)
//! - macOS Symbolic Hotkeys conflict scanner (`system_hotkeys`)
//! - Global Memory Search (`POST /api/memory/search` backed by `memory_index`)

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use tokio::task::spawn_blocking;

use crate::agent_accounts::{
    AccountListSnapshot, AccountManager, AddAccountInput, AgentAccountProfile, AgentProvider,
};
use crate::doctor::{run_doctor, DoctorOptions, DoctorReport};
use crate::github::{
    check_gh_availability, fetch_work_item_metadata, get_branch_pr_status, parse_work_item_url,
    toggle_pr_auto_merge, AutoMergeResult, BranchPrStatus, GhAvailability, GhBridgeResponse,
    ParsedWorkItem, WorkItemMetadata,
};
use crate::memory_index::service::{MemorySearchRequest, MemorySearchResponse};
use crate::memory_index::store::MemorySearchHit;
use crate::memory_index::types::CompactionRecord;
use crate::system_hotkeys::{scan_system_hotkeys, SystemHotkeyConflict};
use crate::usage::{UsageScanReport, UsageScanner};
use crate::web::auth::IngressProvenance;
use crate::web::cli_session_api::allowed_scope_roots_from_registry;
use crate::web::fs_api::{check_local_only, resolve_request_path, IpcBody};
use crate::web::git_api::ensure_within_project_boundary;
use crate::web::ws::AppState;
use crate::worktree::cleanup::{
    execute_cleanup, scan_cleanup_candidates, CleanupExecutionResult, CleanupScanOptions,
    CleanupScanReport,
};
use crate::worktree::config::{
    build_setup_env_vars, load_project_config, LoadedWorktreeConfig, RepoTrustRecord,
    TrustEvaluation, WorktreeTrustStore,
};
use crate::worktree::ports::{
    kill_port, probe_port_url, scan_listening_ports, KillPortResult, ListeningPort, PortProbeResult,
};

type RouteErr<T> = (StatusCode, Json<IpcBody<T>>);

/// Build the Wave 1B Axum sub-router ready to be merged in `web/router.rs`.
pub fn routes() -> Router<AppState> {
    Router::<AppState>::new()
        // P1-1: Local port scanner
        .route("/worktree/ports/scan", post(ports_scan))
        .route("/worktree/ports/kill", post(ports_kill))
        .route("/worktree/ports/probe", post(ports_probe))
        // P1-2: Declarative config & SHA-256 trust
        .route("/worktree/config/load", post(config_load))
        .route("/worktree/config/trust", post(config_trust_approve))
        .route("/worktree/config/revoke", post(config_trust_revoke))
        .route("/worktree/config/env", post(config_env))
        // P1-9: Worktree cleanup scanner
        .route("/worktree/cleanup/scan", post(cleanup_scan))
        .route("/worktree/cleanup/execute", post(cleanup_execute))
        // P1-6: Incremental usage scanner
        .route("/usage/scan", post(usage_scan))
        // P1-6: Multi-account manager
        .route("/agent-accounts", get(accounts_list).post(accounts_add))
        .route("/agent-accounts/remove", post(accounts_remove))
        .route("/agent-accounts/active", post(accounts_set_active))
        .route(
            "/agent-accounts/rate-limit",
            post(accounts_mark_rate_limited),
        )
        .route("/agent-accounts/rotate", post(accounts_rotate))
        // P1-9: Environment doctor
        .route("/doctor/run", post(doctor_run))
        // P2-4: Lightweight `gh` CLI GitHub bridge
        .route("/github/status", get(github_availability))
        .route("/github/parse-url", post(github_parse_url))
        .route("/github/work-item", post(github_fetch_work_item))
        .route("/github/pr-status", post(github_pr_status))
        .route("/github/auto-merge", post(github_toggle_auto_merge))
        // P2-5: macOS symbolic hotkeys scanner
        .route("/system/hotkeys", get(system_hotkeys_scan))
        // Web & iOS parity: Global memory search across authorized project roots
        .route("/api/memory/search", post(memory_global_search))
}

// ============================================================================
// Request / Response DTOs
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortsScanRequest {
    #[serde(default)]
    pub worktree_paths: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortKillRequest {
    pub pid: u32,
    pub port: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortProbeRequest {
    pub port: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigLoadRequest {
    pub project_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigLoadResponse {
    pub loaded: Option<LoadedWorktreeConfig>,
    pub trust: Option<TrustEvaluation>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigTrustRequest {
    pub project_path: String,
    pub sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigEnvRequest {
    pub root_path: String,
    pub worktree_path: String,
    pub workspace_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupScanRequest {
    pub project_path: String,
    #[serde(flatten)]
    pub options: CleanupScanOptions,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupExecuteRequest {
    pub project_path: String,
    pub worktree_paths: Vec<String>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub delete_branches: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageScanRequest {
    #[serde(default)]
    pub since_date: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountsListQuery {
    #[serde(default)]
    pub provider: Option<AgentProvider>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRemoveRequest {
    pub account_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSetActiveRequest {
    pub provider: AgentProvider,
    pub account_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRateLimitRequest {
    pub account_id: String,
    pub cooldown_secs: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRotateRequest {
    pub provider: AgentProvider,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseWorkItemUrlRequest {
    pub url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchWorkItemRequest {
    pub url: String,
    #[serde(default)]
    pub project_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchPrStatusRequest {
    pub project_path: String,
    #[serde(default)]
    pub branch: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleAutoMergeRequest {
    pub project_path: String,
    #[serde(default)]
    pub pr_number: Option<u64>,
    pub enable: bool,
    #[serde(default)]
    pub method: Option<String>,
}

/// Request body for `POST /api/memory/search`.
///
/// When `projectRoot` is provided, searches that single authorized project.
/// When omitted, searches across all authorized registered project roots in the
/// host registry (global search for Web & iOS clients).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalMemorySearchRequest {
    #[serde(default)]
    pub project_root: Option<String>,
    pub query: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub agents: Vec<String>,
    #[serde(default)]
    pub include_unscoped: bool,
    #[serde(default)]
    pub include_stale: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalMemorySearchHit {
    pub project_root: String,
    pub project_key: String,
    #[serde(flatten)]
    pub hit: MemorySearchHit,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalMemorySearchResponse {
    pub query: String,
    pub projects_searched: usize,
    pub compactions: Vec<CompactionRecord>,
    pub hits: Vec<GlobalMemorySearchHit>,
    pub stale_hits_omitted: u32,
}

// ============================================================================
// Boundary & Auth Helpers
// ============================================================================

fn check_write_provenance<T>(
    provenance: Option<Extension<IngressProvenance>>,
) -> Result<(), RouteErr<T>> {
    if let Some(Extension(prov)) = provenance {
        if let Some(forbidden) = check_local_only::<T>(prov) {
            return Err((StatusCode::OK, Json(forbidden)));
        }
    }
    Ok(())
}

fn resolve_authorized_path<T>(
    raw: &str,
    state: &AppState,
    provenance: Option<Extension<IngressProvenance>>,
    is_write: bool,
) -> Result<String, RouteErr<T>> {
    if is_write {
        check_write_provenance::<T>(provenance)?;
    }
    let resolved = match resolve_request_path(Path::new(raw)) {
        Ok(p) => p,
        Err((msg, code)) => return Err((StatusCode::OK, Json(IpcBody::<T>::err(msg, code)))),
    };
    let outside = {
        let root = state.project_root.read();
        ensure_within_project_boundary::<T>(&resolved, &root, &state.registry)
    };
    if let Some(err) = outside {
        return Err((StatusCode::OK, Json(err)));
    }
    let simplified =
        crate::path_validation::strip_verbatim_prefix(&resolved.to_string_lossy()).into_owned();
    if simplified.is_empty() {
        return Err((
            StatusCode::OK,
            Json(IpcBody::<T>::err(
                "path resolved to empty string",
                "INVALID_PATH_ENCODING",
            )),
        ));
    }
    Ok(simplified)
}

fn authorized_memory_roots(
    state: &AppState,
    requested: Option<&str>,
) -> Result<Vec<PathBuf>, String> {
    let mut allowed = allowed_scope_roots_from_registry(&state.registry);
    let current = state.project_root.read().clone();
    if !current.as_os_str().is_empty() && !allowed.iter().any(|r| r == &current) {
        allowed.push(current);
    }

    if let Some(req) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let path = PathBuf::from(req);
        if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err("projectRoot must be absolute and must not contain '..'".to_string());
        }
        let ok = allowed
            .iter()
            .any(|root| !root.as_os_str().is_empty() && (path == *root || path.starts_with(root)));
        if !ok {
            return Err(format!(
                "{} is not a registered project root",
                path.display()
            ));
        }
        return Ok(vec![path]);
    }

    Ok(allowed)
}

// ============================================================================
// Handlers: P1-1 Ports
// ============================================================================

pub async fn ports_scan(
    State(state): State<AppState>,
    Json(req): Json<PortsScanRequest>,
) -> impl IntoResponse {
    let mut authorized_paths = Vec::with_capacity(req.worktree_paths.len());
    for raw in &req.worktree_paths {
        if let Ok(valid) = resolve_authorized_path::<Vec<ListeningPort>>(raw, &state, None, false) {
            authorized_paths.push(valid);
        }
    }
    let body = match spawn_blocking(move || scan_listening_ports(&authorized_paths)).await {
        Ok(ports) => IpcBody::ok(ports),
        Err(e) => IpcBody::<Vec<ListeningPort>>::err(e.to_string(), "PORTS_SCAN_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn ports_kill(
    provenance: Option<Extension<IngressProvenance>>,
    Json(req): Json<PortKillRequest>,
) -> impl IntoResponse {
    if let Err(resp) = check_write_provenance::<KillPortResult>(provenance) {
        return resp;
    }
    let body = match spawn_blocking(move || kill_port(req.pid, req.port)).await {
        Ok(Ok(res)) => IpcBody::ok(res),
        Ok(Err(msg)) => IpcBody::<KillPortResult>::err(msg, "PORT_KILL_REJECTED"),
        Err(e) => IpcBody::<KillPortResult>::err(e.to_string(), "PORT_KILL_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn ports_probe(Json(req): Json<PortProbeRequest>) -> impl IntoResponse {
    let body = match spawn_blocking(move || probe_port_url(req.port)).await {
        Ok(res) => IpcBody::ok(res),
        Err(e) => IpcBody::<PortProbeResult>::err(e.to_string(), "PORT_PROBE_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

// ============================================================================
// Handlers: P1-2 Config & Trust
// ============================================================================

pub async fn config_load(
    State(state): State<AppState>,
    Json(req): Json<ConfigLoadRequest>,
) -> impl IntoResponse {
    let project_path =
        match resolve_authorized_path::<ConfigLoadResponse>(&req.project_path, &state, None, false)
        {
            Ok(p) => p,
            Err(resp) => return resp,
        };
    // FORBID-07: resolve brand seam on request thread before entering spawn_blocking.
    let trust_store = WorktreeTrustStore::default_store();
    let body = match spawn_blocking(move || {
        let loaded = load_project_config(Path::new(&project_path))?;
        let trust = loaded
            .as_ref()
            .map(|cfg| trust_store.evaluate(&project_path, cfg));
        Ok::<_, String>(ConfigLoadResponse { loaded, trust })
    })
    .await
    {
        Ok(Ok(res)) => IpcBody::ok(res),
        Ok(Err(msg)) => IpcBody::<ConfigLoadResponse>::err(msg, "WORKTREE_CONFIG_PARSE_ERROR"),
        Err(e) => IpcBody::<ConfigLoadResponse>::err(e.to_string(), "WORKTREE_CONFIG_LOAD_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn config_trust_approve(
    State(state): State<AppState>,
    provenance: Option<Extension<IngressProvenance>>,
    Json(req): Json<ConfigTrustRequest>,
) -> impl IntoResponse {
    let project_path = match resolve_authorized_path::<RepoTrustRecord>(
        &req.project_path,
        &state,
        provenance,
        true,
    ) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let trust_store = WorktreeTrustStore::default_store();
    let sha = req.sha256;
    let body = match spawn_blocking(move || trust_store.approve(&project_path, &sha)).await {
        Ok(Ok(rec)) => IpcBody::ok(rec),
        Ok(Err(msg)) => IpcBody::<RepoTrustRecord>::err(msg, "TRUST_APPROVE_FAILED"),
        Err(e) => IpcBody::<RepoTrustRecord>::err(e.to_string(), "TRUST_APPROVE_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn config_trust_revoke(
    State(state): State<AppState>,
    provenance: Option<Extension<IngressProvenance>>,
    Json(req): Json<ConfigLoadRequest>,
) -> impl IntoResponse {
    let project_path =
        match resolve_authorized_path::<bool>(&req.project_path, &state, provenance, true) {
            Ok(p) => p,
            Err(resp) => return resp,
        };
    let trust_store = WorktreeTrustStore::default_store();
    let body = match spawn_blocking(move || trust_store.revoke(&project_path)).await {
        Ok(Ok(removed)) => IpcBody::ok(removed),
        Ok(Err(msg)) => IpcBody::<bool>::err(msg, "TRUST_REVOKE_FAILED"),
        Err(e) => IpcBody::<bool>::err(e.to_string(), "TRUST_REVOKE_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn config_env(
    State(state): State<AppState>,
    Json(req): Json<ConfigEnvRequest>,
) -> impl IntoResponse {
    let root_path = match resolve_authorized_path::<BTreeMap<String, String>>(
        &req.root_path,
        &state,
        None,
        false,
    ) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let worktree_path = match resolve_authorized_path::<BTreeMap<String, String>>(
        &req.worktree_path,
        &state,
        None,
        false,
    ) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let env = build_setup_env_vars(&root_path, &worktree_path, &req.workspace_name);
    (StatusCode::OK, Json(IpcBody::ok(env)))
}

// ============================================================================
// Handlers: P1-9 Worktree Cleanup
// ============================================================================

pub async fn cleanup_scan(
    State(state): State<AppState>,
    Json(req): Json<CleanupScanRequest>,
) -> impl IntoResponse {
    let project_path = match resolve_authorized_path::<CleanupScanReport>(
        &req.project_path,
        &state,
        None,
        false,
    ) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let options = req.options;
    let body = match spawn_blocking(move || scan_cleanup_candidates(&project_path, &options)).await
    {
        Ok(Ok(report)) => IpcBody::ok(report),
        Ok(Err(e)) => IpcBody::<CleanupScanReport>::err(e.to_string(), e.error_code()),
        Err(e) => IpcBody::<CleanupScanReport>::err(e.to_string(), "CLEANUP_SCAN_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn cleanup_execute(
    State(state): State<AppState>,
    provenance: Option<Extension<IngressProvenance>>,
    Json(req): Json<CleanupExecuteRequest>,
) -> impl IntoResponse {
    let project_path = match resolve_authorized_path::<Vec<CleanupExecutionResult>>(
        &req.project_path,
        &state,
        provenance,
        true,
    ) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let mut validated_targets = Vec::with_capacity(req.worktree_paths.len());
    for wt in &req.worktree_paths {
        match resolve_authorized_path::<Vec<CleanupExecutionResult>>(wt, &state, None, false) {
            Ok(valid) => validated_targets.push(valid),
            Err(resp) => return resp,
        }
    }
    let force = req.force;
    let delete_branches = req.delete_branches;
    let body = match spawn_blocking(move || {
        execute_cleanup(&project_path, &validated_targets, force, delete_branches)
    })
    .await
    {
        Ok(results) => IpcBody::ok(results),
        Err(e) => {
            IpcBody::<Vec<CleanupExecutionResult>>::err(e.to_string(), "CLEANUP_EXECUTE_FAILED")
        }
    };
    (StatusCode::OK, Json(body))
}

// ============================================================================
// Handlers: P1-6 Usage & Multi-Account
// ============================================================================

pub async fn usage_scan(Json(req): Json<UsageScanRequest>) -> impl IntoResponse {
    let scanner = UsageScanner::default_scanner();
    let since = req.since_date;
    let body = match spawn_blocking(move || scanner.scan(since.as_deref())).await {
        Ok(Ok(report)) => IpcBody::ok(report),
        Ok(Err(msg)) => IpcBody::<UsageScanReport>::err(msg, "USAGE_SCAN_FAILED"),
        Err(e) => IpcBody::<UsageScanReport>::err(e.to_string(), "USAGE_SCAN_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn accounts_list(Query(query): Query<AccountsListQuery>) -> impl IntoResponse {
    let manager = AccountManager::default_manager();
    let body = match spawn_blocking(move || manager.list(query.provider)).await {
        Ok(snapshot) => IpcBody::ok(snapshot),
        Err(e) => IpcBody::<AccountListSnapshot>::err(e.to_string(), "ACCOUNTS_LIST_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn accounts_add(
    provenance: Option<Extension<IngressProvenance>>,
    Json(input): Json<AddAccountInput>,
) -> impl IntoResponse {
    if let Err(resp) = check_write_provenance::<AgentAccountProfile>(provenance) {
        return resp;
    }
    let manager = AccountManager::default_manager();
    let body = match spawn_blocking(move || manager.add_account(input)).await {
        Ok(Ok(profile)) => IpcBody::ok(profile),
        Ok(Err(msg)) => IpcBody::<AgentAccountProfile>::err(msg, "ACCOUNT_ADD_FAILED"),
        Err(e) => IpcBody::<AgentAccountProfile>::err(e.to_string(), "ACCOUNT_ADD_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn accounts_remove(
    provenance: Option<Extension<IngressProvenance>>,
    Json(req): Json<AccountRemoveRequest>,
) -> impl IntoResponse {
    if let Err(resp) = check_write_provenance::<bool>(provenance) {
        return resp;
    }
    let manager = AccountManager::default_manager();
    let body = match spawn_blocking(move || manager.remove_account(&req.account_id)).await {
        Ok(Ok(removed)) => IpcBody::ok(removed),
        Ok(Err(msg)) => IpcBody::<bool>::err(msg, "ACCOUNT_REMOVE_FAILED"),
        Err(e) => IpcBody::<bool>::err(e.to_string(), "ACCOUNT_REMOVE_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn accounts_set_active(
    provenance: Option<Extension<IngressProvenance>>,
    Json(req): Json<AccountSetActiveRequest>,
) -> impl IntoResponse {
    if let Err(resp) = check_write_provenance::<AccountListSnapshot>(provenance) {
        return resp;
    }
    let manager = AccountManager::default_manager();
    let body = match spawn_blocking(move || -> Result<AccountListSnapshot, String> {
        manager.set_active_account(req.provider, &req.account_id)?;
        Ok(manager.list(None))
    })
    .await
    {
        Ok(Ok(snapshot)) => IpcBody::ok(snapshot),
        Ok(Err(msg)) => IpcBody::<AccountListSnapshot>::err(msg, "ACCOUNT_ACTIVATE_FAILED"),
        Err(e) => IpcBody::<AccountListSnapshot>::err(e.to_string(), "ACCOUNT_ACTIVATE_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn accounts_mark_rate_limited(
    provenance: Option<Extension<IngressProvenance>>,
    Json(req): Json<AccountRateLimitRequest>,
) -> impl IntoResponse {
    if let Err(resp) = check_write_provenance::<AgentAccountProfile>(provenance) {
        return resp;
    }
    let manager = AccountManager::default_manager();
    let body = match spawn_blocking(move || {
        manager.mark_rate_limited(&req.account_id, req.cooldown_secs, None)
    })
    .await
    {
        Ok(Ok(profile)) => IpcBody::ok(profile),
        Ok(Err(msg)) => IpcBody::<AgentAccountProfile>::err(msg, "ACCOUNT_RATE_LIMIT_FAILED"),
        Err(e) => IpcBody::<AgentAccountProfile>::err(e.to_string(), "ACCOUNT_RATE_LIMIT_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn accounts_rotate(
    provenance: Option<Extension<IngressProvenance>>,
    Json(req): Json<AccountRotateRequest>,
) -> impl IntoResponse {
    if let Err(resp) = check_write_provenance::<Option<AgentAccountProfile>>(provenance) {
        return resp;
    }
    let manager = AccountManager::default_manager();
    let body =
        match spawn_blocking(move || manager.switch_next_available_account(req.provider, None))
            .await
        {
            Ok(Ok(profile)) => IpcBody::ok(profile),
            Ok(Err(msg)) => {
                IpcBody::<Option<AgentAccountProfile>>::err(msg, "ACCOUNT_ROTATE_FAILED")
            }
            Err(e) => {
                IpcBody::<Option<AgentAccountProfile>>::err(e.to_string(), "ACCOUNT_ROTATE_FAILED")
            }
        };
    (StatusCode::OK, Json(body))
}

// ============================================================================
// Handlers: P1-9 Doctor
// ============================================================================

pub async fn doctor_run(
    State(state): State<AppState>,
    Json(mut options): Json<DoctorOptions>,
) -> impl IntoResponse {
    if let Some(ref raw_path) = options.project_path {
        match resolve_authorized_path::<DoctorReport>(raw_path, &state, None, false) {
            Ok(valid) => options.project_path = Some(valid),
            Err(resp) => return resp,
        }
    }
    // Resolve app_data_dir on the request thread so `brand::canonical()` stays thread-local safe.
    if options.app_data_dir.is_none() {
        let workspace_dir = crate::brand::canonical().workspace_dir;
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            options.app_data_dir = Some(
                PathBuf::from(home)
                    .join(workspace_dir)
                    .to_string_lossy()
                    .to_string(),
            );
        }
    }
    let body = match spawn_blocking(move || run_doctor(&options)).await {
        Ok(report) => IpcBody::ok(report),
        Err(e) => IpcBody::<DoctorReport>::err(e.to_string(), "DOCTOR_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

// ============================================================================
// Handlers: P2-4 GitHub Bridge
// ============================================================================

pub async fn github_availability() -> impl IntoResponse {
    let body = match spawn_blocking(check_gh_availability).await {
        Ok(avail) => IpcBody::ok(avail),
        Err(e) => IpcBody::<GhAvailability>::err(e.to_string(), "GH_STATUS_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

pub async fn github_parse_url(Json(req): Json<ParseWorkItemUrlRequest>) -> impl IntoResponse {
    let parsed: Option<ParsedWorkItem> = parse_work_item_url(&req.url);
    (StatusCode::OK, Json(IpcBody::ok(parsed)))
}

pub async fn github_fetch_work_item(
    State(state): State<AppState>,
    Json(req): Json<FetchWorkItemRequest>,
) -> impl IntoResponse {
    let cwd = match req.project_path.as_deref() {
        Some(raw) => match resolve_authorized_path::<GhBridgeResponse<WorkItemMetadata>>(
            raw, &state, None, false,
        ) {
            Ok(valid) => Some(valid),
            Err(resp) => return resp,
        },
        None => None,
    };
    let url = req.url;
    let body = match spawn_blocking(move || fetch_work_item_metadata(&url, cwd.as_deref())).await {
        Ok(resp) => IpcBody::ok(resp),
        Err(e) => {
            IpcBody::<GhBridgeResponse<WorkItemMetadata>>::err(e.to_string(), "GH_WORK_ITEM_FAILED")
        }
    };
    (StatusCode::OK, Json(body))
}

pub async fn github_pr_status(
    State(state): State<AppState>,
    Json(req): Json<BranchPrStatusRequest>,
) -> impl IntoResponse {
    let project_path = match resolve_authorized_path::<GhBridgeResponse<Option<BranchPrStatus>>>(
        &req.project_path,
        &state,
        None,
        false,
    ) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let branch = req.branch;
    let body = match spawn_blocking(move || get_branch_pr_status(&project_path, branch.as_deref()))
        .await
    {
        Ok(resp) => IpcBody::ok(resp),
        Err(e) => IpcBody::<GhBridgeResponse<Option<BranchPrStatus>>>::err(
            e.to_string(),
            "GH_PR_STATUS_FAILED",
        ),
    };
    (StatusCode::OK, Json(body))
}

pub async fn github_toggle_auto_merge(
    State(state): State<AppState>,
    provenance: Option<Extension<IngressProvenance>>,
    Json(req): Json<ToggleAutoMergeRequest>,
) -> impl IntoResponse {
    let project_path = match resolve_authorized_path::<GhBridgeResponse<AutoMergeResult>>(
        &req.project_path,
        &state,
        provenance,
        true,
    ) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let pr_number = req.pr_number;
    let enable = req.enable;
    let method = req.method;
    let body = match spawn_blocking(move || {
        toggle_pr_auto_merge(&project_path, pr_number, enable, method.as_deref())
    })
    .await
    {
        Ok(resp) => IpcBody::ok(resp),
        Err(e) => {
            IpcBody::<GhBridgeResponse<AutoMergeResult>>::err(e.to_string(), "GH_AUTO_MERGE_FAILED")
        }
    };
    (StatusCode::OK, Json(body))
}

// ============================================================================
// Handlers: P2-5 System Hotkeys
// ============================================================================

pub async fn system_hotkeys_scan() -> impl IntoResponse {
    let body = match spawn_blocking(scan_system_hotkeys).await {
        Ok(hotkeys) => IpcBody::ok(hotkeys),
        Err(e) => IpcBody::<Vec<SystemHotkeyConflict>>::err(e.to_string(), "SYSTEM_HOTKEYS_FAILED"),
    };
    (StatusCode::OK, Json(body))
}

// ============================================================================
// Handlers: Global Memory Search (`POST /api/memory/search`)
// ============================================================================

pub async fn memory_global_search(
    State(state): State<AppState>,
    Json(req): Json<GlobalMemorySearchRequest>,
) -> impl IntoResponse {
    let roots = match authorized_memory_roots(&state, req.project_root.as_deref()) {
        Ok(roots) => roots,
        Err(msg) => {
            return (
                StatusCode::OK,
                Json(IpcBody::<GlobalMemorySearchResponse>::err(
                    msg,
                    "MEMORY_INDEX_ROOT_NOT_REGISTERED",
                )),
            );
        }
    };

    let search_req = MemorySearchRequest {
        query: req.query.clone(),
        limit: req.limit,
        agents: req.agents.clone(),
        include_unscoped: req.include_unscoped,
        include_stale: req.include_stale,
    };

    // Local in-process / read-only MemoryIndexService path (used when Core is not running)
    if state.acp.acp_service().core_client().is_none() {
        if let Some(service) = state.memory_index.clone() {
            let limit = req.limit.unwrap_or(20);
            let query_str = req.query.clone();
            let body = match spawn_blocking(move || {
                let mut all_hits: Vec<GlobalMemorySearchHit> = Vec::new();
                let mut all_compactions: Vec<CompactionRecord> = Vec::new();
                let mut stale_omitted: u32 = 0;
                let projects_searched = roots.len();

                for root in roots {
                    let root_str = root.to_string_lossy().to_string();
                    if let Ok(resp) = service.search(&root, &search_req) {
                        stale_omitted = stale_omitted.saturating_add(resp.stale_hits_omitted);
                        all_compactions.extend(resp.compactions);
                        for hit in resp.hits {
                            all_hits.push(GlobalMemorySearchHit {
                                project_root: root_str.clone(),
                                project_key: resp.project_key.clone(),
                                hit,
                            });
                        }
                    }
                }

                if all_hits.len() > limit {
                    all_hits.truncate(limit);
                }
                if all_compactions.len() > limit {
                    all_compactions.truncate(limit);
                }

                GlobalMemorySearchResponse {
                    query: query_str,
                    projects_searched,
                    compactions: all_compactions,
                    hits: all_hits,
                    stale_hits_omitted: stale_omitted,
                }
            })
            .await
            {
                Ok(resp) => IpcBody::ok(resp),
                Err(e) => IpcBody::<GlobalMemorySearchResponse>::err(
                    e.to_string(),
                    "MEMORY_INDEX_SEARCH_FAILED",
                ),
            };
            return (StatusCode::OK, Json(body));
        }
    }

    // Core-backed RPC proxy fallback (mirrors `memory_index_api.rs`)
    if state.acp.is_core_backed() {
        let limit = req.limit.unwrap_or(20);
        let mut all_hits: Vec<GlobalMemorySearchHit> = Vec::new();
        let mut all_compactions: Vec<CompactionRecord> = Vec::new();
        let mut stale_omitted: u32 = 0;
        let projects_searched = roots.len();

        for root in roots {
            let root_str = root.to_string_lossy().to_string();
            let params = serde_json::json!({
                "projectRoot": root_str,
                "query": search_req.query,
                "limit": search_req.limit,
                "agents": search_req.agents,
                "includeUnscoped": search_req.include_unscoped,
                "includeStale": search_req.include_stale,
            });
            if let Ok(val) = state
                .acp
                .memory_request(crate::core::acp::METHOD_MEMORY_SEARCH, params)
                .await
            {
                if let Ok(resp) = serde_json::from_value::<MemorySearchResponse>(val) {
                    stale_omitted = stale_omitted.saturating_add(resp.stale_hits_omitted);
                    all_compactions.extend(resp.compactions);
                    for hit in resp.hits {
                        all_hits.push(GlobalMemorySearchHit {
                            project_root: root_str.clone(),
                            project_key: resp.project_key.clone(),
                            hit,
                        });
                    }
                }
            }
        }

        if all_hits.len() > limit {
            all_hits.truncate(limit);
        }
        if all_compactions.len() > limit {
            all_compactions.truncate(limit);
        }

        return (
            StatusCode::OK,
            Json(IpcBody::ok(GlobalMemorySearchResponse {
                query: req.query,
                projects_searched,
                compactions: all_compactions,
                hits: all_hits,
                stale_hits_omitted: stale_omitted,
            })),
        );
    }

    (
        StatusCode::OK,
        Json(IpcBody::<GlobalMemorySearchResponse>::err(
            "memory index service unavailable",
            "MEMORY_INDEX_UNAVAILABLE",
        )),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_builds_without_duplicate_path_panics() {
        let _router: Router<AppState> = routes();
    }

    #[tokio::test]
    async fn github_parse_url_handler_returns_parsed_item() {
        let resp = github_parse_url(Json(ParseWorkItemUrlRequest {
            url: "https://github.com/acme/termul/issues/101".to_string(),
        }))
        .await
        .into_response();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn system_hotkeys_scan_handler_returns_ok() {
        let resp = system_hotkeys_scan().await.into_response();
        assert_eq!(resp.status(), StatusCode::OK);
    }
}
