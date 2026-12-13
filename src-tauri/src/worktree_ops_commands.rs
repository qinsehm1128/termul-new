//! Tauri IPC commands for the Worktree Ops Suite, Global Memory Search, and
//! System Hotkeys scanner — mirroring `web::worktree_ops_api` one-for-one.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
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
use crate::memory_index::commands::HostMemoryIndex;
use crate::memory_index::service::{MemoryIndexService, MemorySearchRequest, MemorySearchResponse};
use crate::system_hotkeys::{scan_system_hotkeys, SystemHotkeyConflict};
use crate::usage::{UsageScanReport, UsageScanner};
use crate::web::worktree_ops_api::{
    ConfigLoadResponse, GlobalMemorySearchHit, GlobalMemorySearchRequest,
    GlobalMemorySearchResponse,
};
use crate::worktree::cleanup::{
    execute_cleanup, scan_cleanup_candidates, CleanupExecutionResult, CleanupScanOptions,
    CleanupScanReport,
};
use crate::worktree::config::{
    build_setup_env_vars, load_project_config, RepoTrustRecord, WorktreeTrustStore,
};
use crate::worktree::ports::{
    kill_port, probe_port_url, scan_listening_ports, KillPortResult, ListeningPort, PortProbeResult,
};

#[derive(Debug, Serialize)]
pub struct CmdBody<T> {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

impl<T> CmdBody<T> {
    fn ok(data: T) -> Self {
        Self {
            success: true,
            data: Some(data),
            error: None,
            code: None,
        }
    }

    fn err(error: impl Into<String>, code: impl Into<String>) -> Self {
        Self {
            success: false,
            data: None,
            error: Some(error.into()),
            code: Some(code.into()),
        }
    }
}

fn trust_store_for_app(app: &AppHandle) -> WorktreeTrustStore {
    app.path()
        .app_data_dir()
        .map(|dir| WorktreeTrustStore::in_data_dir(&dir))
        .unwrap_or_else(|_| WorktreeTrustStore::default_store())
}

fn usage_scanner_for_app(app: &AppHandle) -> UsageScanner {
    app.path()
        .app_data_dir()
        .map(|dir| UsageScanner::with_data_dir(&dir))
        .unwrap_or_else(|_| UsageScanner::default_scanner())
}

fn account_manager_for_app(app: &AppHandle) -> AccountManager {
    app.path()
        .app_data_dir()
        .map(|dir| AccountManager::in_data_dir(&dir))
        .unwrap_or_else(|_| AccountManager::default_manager())
}

// ============================================================================
// P1-1: Worktree local port scanner
// ============================================================================

#[tauri::command]
pub async fn worktree_ports_scan(
    worktree_paths: Vec<String>,
) -> Result<CmdBody<Vec<ListeningPort>>, String> {
    Ok(
        match spawn_blocking(move || scan_listening_ports(&worktree_paths)).await {
            Ok(ports) => CmdBody::ok(ports),
            Err(e) => CmdBody::err(e.to_string(), "PORTS_SCAN_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn worktree_ports_kill(pid: u32, port: u16) -> Result<CmdBody<KillPortResult>, String> {
    Ok(match spawn_blocking(move || kill_port(pid, port)).await {
        Ok(Ok(res)) => CmdBody::ok(res),
        Ok(Err(msg)) => CmdBody::err(msg, "PORT_KILL_FAILED"),
        Err(e) => CmdBody::err(e.to_string(), "PORT_KILL_FAILED"),
    })
}

#[tauri::command]
pub async fn worktree_ports_probe(port: u16) -> Result<CmdBody<PortProbeResult>, String> {
    Ok(match spawn_blocking(move || probe_port_url(port)).await {
        Ok(res) => CmdBody::ok(res),
        Err(e) => CmdBody::err(e.to_string(), "PORT_PROBE_FAILED"),
    })
}

// ============================================================================
// P1-2: Declarative `.se-manager.yaml` / `orca.yaml` config & SHA-256 trust
// ============================================================================

#[tauri::command]
pub async fn worktree_config_load(
    app: AppHandle,
    project_path: String,
) -> Result<CmdBody<ConfigLoadResponse>, String> {
    let store = trust_store_for_app(&app);
    Ok(
        match spawn_blocking(move || -> Result<ConfigLoadResponse, String> {
            let loaded = load_project_config(Path::new(&project_path))?;
            let trust = loaded
                .as_ref()
                .map(|cfg| store.evaluate(&project_path, cfg));
            Ok(ConfigLoadResponse { loaded, trust })
        })
        .await
        {
            Ok(Ok(resp)) => CmdBody::ok(resp),
            Ok(Err(msg)) => CmdBody::err(msg, "CONFIG_LOAD_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "CONFIG_LOAD_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn worktree_config_trust(
    app: AppHandle,
    project_path: String,
    sha256: String,
) -> Result<CmdBody<RepoTrustRecord>, String> {
    let store = trust_store_for_app(&app);
    Ok(
        match spawn_blocking(move || store.approve(&project_path, &sha256)).await {
            Ok(Ok(record)) => CmdBody::ok(record),
            Ok(Err(msg)) => CmdBody::err(msg, "CONFIG_TRUST_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "CONFIG_TRUST_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn worktree_config_revoke(
    app: AppHandle,
    project_path: String,
) -> Result<CmdBody<bool>, String> {
    let store = trust_store_for_app(&app);
    Ok(
        match spawn_blocking(move || store.revoke(&project_path)).await {
            Ok(Ok(revoked)) => CmdBody::ok(revoked),
            Ok(Err(msg)) => CmdBody::err(msg, "CONFIG_REVOKE_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "CONFIG_REVOKE_FAILED"),
        },
    )
}

#[tauri::command]
pub fn worktree_config_env(
    root_path: String,
    worktree_path: String,
    workspace_name: String,
) -> CmdBody<BTreeMap<String, String>> {
    CmdBody::ok(build_setup_env_vars(
        &root_path,
        &worktree_path,
        &workspace_name,
    ))
}

// ============================================================================
// P1-9: Worktree cleanup scanner
// ============================================================================

#[tauri::command]
pub async fn worktree_cleanup_scan(
    project_path: String,
    base_branch: Option<String>,
    stale_days: Option<u64>,
    include_active: Option<bool>,
) -> Result<CmdBody<CleanupScanReport>, String> {
    let mut opts = CleanupScanOptions::default();
    if let Some(base) = base_branch {
        opts.base_branch = Some(base);
    }
    if let Some(days) = stale_days {
        opts.stale_days = days;
    }
    if let Some(inc) = include_active {
        opts.include_active = inc;
    }
    Ok(
        match spawn_blocking(move || scan_cleanup_candidates(&project_path, &opts)).await {
            Ok(Ok(report)) => CmdBody::ok(report),
            Ok(Err(err)) => CmdBody::err(err.to_string(), "CLEANUP_SCAN_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "CLEANUP_SCAN_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn worktree_cleanup_execute(
    project_path: String,
    worktree_paths: Vec<String>,
    force: Option<bool>,
    delete_branches: Option<bool>,
) -> Result<CmdBody<Vec<CleanupExecutionResult>>, String> {
    let force = force.unwrap_or(false);
    let delete_branches = delete_branches.unwrap_or(false);
    Ok(
        match spawn_blocking(move || {
            execute_cleanup(&project_path, &worktree_paths, force, delete_branches)
        })
        .await
        {
            Ok(results) => CmdBody::ok(results),
            Err(e) => CmdBody::err(e.to_string(), "CLEANUP_EXECUTE_FAILED"),
        },
    )
}

// ============================================================================
// P1-6: Usage & Multi-Account
// ============================================================================

#[tauri::command]
pub async fn usage_scan(
    app: AppHandle,
    since_date: Option<String>,
) -> Result<CmdBody<UsageScanReport>, String> {
    let scanner = usage_scanner_for_app(&app);
    Ok(
        match spawn_blocking(move || scanner.scan(since_date.as_deref())).await {
            Ok(Ok(report)) => CmdBody::ok(report),
            Ok(Err(msg)) => CmdBody::err(msg, "USAGE_SCAN_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "USAGE_SCAN_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn agent_accounts_list(
    app: AppHandle,
    provider: Option<AgentProvider>,
) -> Result<CmdBody<AccountListSnapshot>, String> {
    let manager = account_manager_for_app(&app);
    Ok(match spawn_blocking(move || manager.list(provider)).await {
        Ok(snapshot) => CmdBody::ok(snapshot),
        Err(e) => CmdBody::err(e.to_string(), "ACCOUNTS_LIST_FAILED"),
    })
}

#[tauri::command]
pub async fn agent_accounts_add(
    app: AppHandle,
    input: AddAccountInput,
) -> Result<CmdBody<AgentAccountProfile>, String> {
    let manager = account_manager_for_app(&app);
    Ok(
        match spawn_blocking(move || manager.add_account(input)).await {
            Ok(Ok(profile)) => CmdBody::ok(profile),
            Ok(Err(msg)) => CmdBody::err(msg, "ACCOUNT_ADD_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "ACCOUNT_ADD_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn agent_accounts_remove(
    app: AppHandle,
    account_id: String,
) -> Result<CmdBody<bool>, String> {
    let manager = account_manager_for_app(&app);
    Ok(
        match spawn_blocking(move || manager.remove_account(&account_id)).await {
            Ok(Ok(removed)) => CmdBody::ok(removed),
            Ok(Err(msg)) => CmdBody::err(msg, "ACCOUNT_REMOVE_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "ACCOUNT_REMOVE_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn agent_accounts_set_active(
    app: AppHandle,
    provider: AgentProvider,
    account_id: String,
) -> Result<CmdBody<AccountListSnapshot>, String> {
    let manager = account_manager_for_app(&app);
    Ok(
        match spawn_blocking(move || -> Result<AccountListSnapshot, String> {
            manager.set_active_account(provider, &account_id)?;
            Ok(manager.list(None))
        })
        .await
        {
            Ok(Ok(snapshot)) => CmdBody::ok(snapshot),
            Ok(Err(msg)) => CmdBody::err(msg, "ACCOUNT_ACTIVATE_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "ACCOUNT_ACTIVATE_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn agent_accounts_mark_rate_limited(
    app: AppHandle,
    account_id: String,
    cooldown_secs: i64,
) -> Result<CmdBody<AgentAccountProfile>, String> {
    let manager = account_manager_for_app(&app);
    Ok(
        match spawn_blocking(move || manager.mark_rate_limited(&account_id, cooldown_secs, None))
            .await
        {
            Ok(Ok(profile)) => CmdBody::ok(profile),
            Ok(Err(msg)) => CmdBody::err(msg, "ACCOUNT_RATE_LIMIT_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "ACCOUNT_RATE_LIMIT_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn agent_accounts_rotate(
    app: AppHandle,
    provider: AgentProvider,
) -> Result<CmdBody<Option<AgentAccountProfile>>, String> {
    let manager = account_manager_for_app(&app);
    Ok(
        match spawn_blocking(move || manager.switch_next_available_account(provider, None)).await {
            Ok(Ok(next)) => CmdBody::ok(next),
            Ok(Err(msg)) => CmdBody::err(msg, "ACCOUNT_ROTATE_FAILED"),
            Err(e) => CmdBody::err(e.to_string(), "ACCOUNT_ROTATE_FAILED"),
        },
    )
}

// ============================================================================
// P1-9: Environment Doctor
// ============================================================================

#[tauri::command]
pub async fn doctor_run(
    app: AppHandle,
    options: Option<DoctorOptions>,
) -> Result<CmdBody<DoctorReport>, String> {
    let mut opts = options.unwrap_or_default();
    if opts.app_data_dir.is_none() {
        if let Ok(dir) = app.path().app_data_dir() {
            opts.app_data_dir = Some(dir.to_string_lossy().into_owned());
        }
    }
    Ok(match spawn_blocking(move || run_doctor(&opts)).await {
        Ok(report) => CmdBody::ok(report),
        Err(e) => CmdBody::err(e.to_string(), "DOCTOR_RUN_FAILED"),
    })
}

// ============================================================================
// P2-4: Lightweight `gh` CLI GitHub Bridge & Global Memory Search
// ============================================================================

#[tauri::command]
pub async fn github_status() -> Result<CmdBody<GhAvailability>, String> {
    Ok(match spawn_blocking(check_gh_availability).await {
        Ok(avail) => CmdBody::ok(avail),
        Err(e) => CmdBody::err(e.to_string(), "GH_STATUS_FAILED"),
    })
}

#[tauri::command]
pub fn github_parse_url(url: String) -> CmdBody<Option<ParsedWorkItem>> {
    CmdBody::ok(parse_work_item_url(&url))
}

#[tauri::command]
pub async fn github_work_item(
    url: String,
    project_path: Option<String>,
) -> Result<CmdBody<GhBridgeResponse<WorkItemMetadata>>, String> {
    Ok(
        match spawn_blocking(move || fetch_work_item_metadata(&url, project_path.as_deref())).await
        {
            Ok(resp) => CmdBody::ok(resp),
            Err(e) => CmdBody::err(e.to_string(), "GH_WORK_ITEM_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn github_pr_status(
    project_path: String,
    branch: Option<String>,
) -> Result<CmdBody<GhBridgeResponse<Option<BranchPrStatus>>>, String> {
    Ok(
        match spawn_blocking(move || get_branch_pr_status(&project_path, branch.as_deref())).await {
            Ok(resp) => CmdBody::ok(resp),
            Err(e) => CmdBody::err(e.to_string(), "GH_PR_STATUS_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn github_auto_merge(
    project_path: String,
    pr_number: Option<u64>,
    enable: bool,
    method: Option<String>,
) -> Result<CmdBody<GhBridgeResponse<AutoMergeResult>>, String> {
    Ok(
        match spawn_blocking(move || {
            toggle_pr_auto_merge(&project_path, pr_number, enable, method.as_deref())
        })
        .await
        {
            Ok(resp) => CmdBody::ok(resp),
            Err(e) => CmdBody::err(e.to_string(), "GH_AUTO_MERGE_FAILED"),
        },
    )
}

#[tauri::command]
pub async fn memory_global_search(
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostMemoryIndex>,
    request: GlobalMemorySearchRequest,
) -> Result<CmdBody<GlobalMemorySearchResponse>, String> {
    let limit = request.limit.unwrap_or(20);
    let roots: Vec<PathBuf> = match request.project_root.as_deref().map(str::trim) {
        Some(path) if !path.is_empty() => vec![PathBuf::from(path)],
        _ => Vec::new(),
    };

    if roots.is_empty() {
        return Ok(CmdBody::ok(GlobalMemorySearchResponse {
            query: request.query,
            projects_searched: 0,
            compactions: Vec::new(),
            hits: Vec::new(),
            stale_hits_omitted: 0,
        }));
    }

    let search_req = MemorySearchRequest {
        query: request.query.clone(),
        limit: request.limit,
        agents: request.agents.clone(),
        include_unscoped: request.include_unscoped,
        include_stale: request.include_stale,
    };

    if let Some(client) = acp.core_client() {
        let mut compactions = Vec::new();
        let mut hits = Vec::new();
        let mut stale_hits_omitted = 0u32;
        let mut searched = 0usize;
        for root in &roots {
            let root_str = root.to_string_lossy().into_owned();
            let params = serde_json::json!({
                "projectRoot": root_str,
                "request": search_req,
            });
            if let Ok(val) = client.request("memorySearch", params).await {
                if let Ok(resp) = serde_json::from_value::<MemorySearchResponse>(val) {
                    searched += 1;
                    stale_hits_omitted = stale_hits_omitted.saturating_add(resp.stale_hits_omitted);
                    compactions.extend(resp.compactions);
                    for hit in resp.hits {
                        hits.push(GlobalMemorySearchHit {
                            project_root: root_str.clone(),
                            project_key: resp.project_key.clone(),
                            hit,
                        });
                    }
                }
            }
        }
        hits.truncate(limit);
        return Ok(CmdBody::ok(GlobalMemorySearchResponse {
            query: request.query,
            projects_searched: searched,
            compactions,
            hits,
            stale_hits_omitted,
        }));
    }

    let Some(service): Option<std::sync::Arc<MemoryIndexService>> = host.0.clone() else {
        return Ok(CmdBody::err(
            "memory index service unavailable",
            "MEMORY_SEARCH_UNAVAILABLE",
        ));
    };
    let query_str = request.query.clone();
    Ok(
        match spawn_blocking(move || {
            let mut compactions = Vec::new();
            let mut hits = Vec::new();
            let mut stale_hits_omitted = 0u32;
            let mut searched = 0usize;
            for root in &roots {
                if let Ok(resp) = service.search(root, &search_req) {
                    searched += 1;
                    stale_hits_omitted = stale_hits_omitted.saturating_add(resp.stale_hits_omitted);
                    compactions.extend(resp.compactions);
                    let root_str = root.to_string_lossy().into_owned();
                    for hit in resp.hits {
                        hits.push(GlobalMemorySearchHit {
                            project_root: root_str.clone(),
                            project_key: resp.project_key.clone(),
                            hit,
                        });
                    }
                }
            }
            hits.truncate(limit);
            GlobalMemorySearchResponse {
                query: query_str,
                projects_searched: searched,
                compactions,
                hits,
                stale_hits_omitted,
            }
        })
        .await
        {
            Ok(resp) => CmdBody::ok(resp),
            Err(e) => CmdBody::err(e.to_string(), "MEMORY_SEARCH_FAILED"),
        },
    )
}

// ============================================================================
// P2-5: macOS AppleSymbolicHotKeys scanner
// ============================================================================

#[tauri::command]
pub async fn system_hotkeys_scan() -> Result<CmdBody<Vec<SystemHotkeyConflict>>, String> {
    Ok(match spawn_blocking(scan_system_hotkeys).await {
        Ok(hotkeys) => CmdBody::ok(hotkeys),
        Err(e) => CmdBody::err(e.to_string(), "SYSTEM_HOTKEYS_FAILED"),
    })
}
