//! Tauri IPC for the memory index.
//!
//! Mirrors `web::memory_index_api` one-for-one and calls the same
//! [`MemoryIndexService`]; a capability that answered differently on desktop
//! than over HTTP would be a parity bug by construction.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use tauri::{AppHandle, Emitter, State};

use super::ingest::{IngestOptions, IngestProgress, IngestReport};
use super::service::{
    MemoryIndexService, MemoryIndexStatus, MemorySearchRequest, MemorySearchResponse,
    MemorySessionDetail,
};
use super::types::IndexedSession;

/// Optional in-process memory-index service. `None` in ACP-Core desktop mode
/// (commands proxy over `AcpServiceHandle`).
#[derive(Clone, Default)]
pub struct HostMemoryIndex(pub Option<Arc<crate::memory_index::service::MemoryIndexService>>);

async fn via_core<T: DeserializeOwned>(
    client: &crate::core::AcpCoreClient,
    method: &str,
    params: serde_json::Value,
) -> Result<T, String> {
    let value = client
        .request(method, params)
        .await
        .map_err(|error| error.command_message())?;
    serde_json::from_value(value).map_err(|error| error.to_string())
}

fn require_service(host: &HostMemoryIndex) -> Result<Arc<MemoryIndexService>, String> {
    host.0
        .clone()
        .ok_or_else(|| "memory index service unavailable".to_string())
}

/// Progress event name.
///
/// The `acp:` prefix is the app's existing event-bus convention, not a claim
/// that this is an ACP event: `AcpTransport::onEvent` is the one subscription
/// path the renderer has that works on both surfaces, and it maps `acp:x` to the
/// WebSocket type `x`. Inventing a second bus for one event would mean the
/// browser client silently gets no progress at all.
pub const MEMORY_INDEX_PROGRESS_EVENT: &str = "acp:memory_index_progress";

/// Shortest gap between two progress events.
///
/// The walk reports once per file — 3139 of them on the measured corpus, and an
/// incremental pass skips through unchanged files far faster than a human eye
/// or a React render can follow. Throttling here rather than in `ingest` keeps
/// the walk's own reporting exact for tests while bounding what crosses the IPC
/// boundary. The last event of a build is always sent (see `throttled`).
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(150);

/// Wrap a progress sink so it fires at most once per [`PROGRESS_MIN_INTERVAL`],
/// plus always on the first and last file of each vendor.
///
/// "Last file" is knowable without lookahead because [`IngestProgress`] carries
/// `files_seen` and `files_total`: the final event of a vendor is the one where
/// they are equal, and that is the event a progress bar must not miss or it
/// sticks at 97%.
pub(crate) fn throttled(mut sink: impl FnMut(&IngestProgress)) -> impl FnMut(IngestProgress) {
    let mut last_sent: Option<Instant> = None;
    move |progress: IngestProgress| {
        let boundary = progress.files_seen <= 1 || progress.files_seen >= progress.files_total;
        let due = last_sent.is_none_or(|at| at.elapsed() >= PROGRESS_MIN_INTERVAL);
        if boundary || due {
            last_sent = Some(Instant::now());
            sink(&progress);
        }
    }
}

/// Arguments shared by every command. `projectRoot` is a single path on
/// purpose: the memory index is per-project, and a list here would be the first
/// step toward serving one project's history as another's.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryIndexScopeArgs {
    pub project_root: String,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryIndexBuildArgs {
    pub project_root: String,
    #[serde(default)]
    pub full_rebuild: bool,
    #[serde(default)]
    pub index_unscoped: bool,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryIndexSearchArgs {
    pub project_root: String,
    #[serde(flatten)]
    pub request: MemorySearchRequest,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryIndexListArgs {
    pub project_root: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub include_unscoped: bool,
    #[serde(default)]
    pub agents: Vec<String>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryIndexSessionArgs {
    pub project_root: String,
    pub session_key: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub include_stale: bool,
    /// Mirrors the same field on the list and search requests: a session the
    /// listing surfaced must be openable on the same terms.
    #[serde(default)]
    pub include_unscoped: bool,
}

/// Build or refresh a project's index.
///
/// The only mutating command, and the only one the UI is allowed to call from a
/// user action. Runs on a blocking thread: a full build walks tens of thousands
/// of files and took 154 s over this project's real corpus.
#[tauri::command]
pub async fn memory_index_build_cmd(
    app: AppHandle,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostMemoryIndex>,
    args: MemoryIndexBuildArgs,
) -> Result<IngestReport, String> {
    if acp.is_lazy_core() {
        acp.ensure_core_client()
            .await
            .map_err(|error| error.to_string())?;
    }
    if let Some(client) = acp.core_client() {
        return via_core(
            client.as_ref(),
            "memoryBuild",
            serde_json::to_value(&args).map_err(|error| error.to_string())?,
        )
        .await;
    }
    let service = require_service(host.inner())?;
    log::info!(
        target: "se_manager::memory_index",
        "operation=memory_index_build full_rebuild={} index_unscoped={}",
        args.full_rebuild,
        args.index_unscoped
    );
    tokio::task::spawn_blocking(move || {
        let mut emit = throttled(move |progress: &IngestProgress| {
            let _ = app.emit(MEMORY_INDEX_PROGRESS_EVENT, progress);
        });
        service
            .build(
                &PathBuf::from(args.project_root),
                &IngestOptions {
                    full_rebuild: args.full_rebuild,
                    index_unscoped: args.index_unscoped,
                    ..IngestOptions::default()
                },
                &mut emit,
            )
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("memory index build join failed: {error}"))?
}

/// Ask a running build to stop. `false` means nothing was running.
pub(crate) async fn memory_index_cancel_inner(
    acp: &crate::core::AcpServiceHandle,
    host: &HostMemoryIndex,
    args: MemoryIndexScopeArgs,
) -> Result<bool, String> {
    if let Some(client) = acp.core_client() {
        return via_core(
            client.as_ref(),
            "memoryCancel",
            serde_json::to_value(&args).map_err(|error| error.to_string())?,
        )
        .await;
    }
    if acp.is_lazy_core() {
        return Ok(false);
    }
    require_service(host)?
        .cancel_build(&PathBuf::from(args.project_root))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_index_cancel_cmd(
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostMemoryIndex>,
    args: MemoryIndexScopeArgs,
) -> Result<bool, String> {
    memory_index_cancel_inner(acp.inner(), host.inner(), args).await
}

pub(crate) async fn memory_index_status_inner(
    acp: &crate::core::AcpServiceHandle,
    host: &HostMemoryIndex,
    args: MemoryIndexScopeArgs,
) -> Result<MemoryIndexStatus, String> {
    if let Some(client) = acp.core_client() {
        return via_core(
            client.as_ref(),
            "memoryStatus",
            serde_json::to_value(&args).map_err(|error| error.to_string())?,
        )
        .await;
    }
    let service = require_service(host)?;
    tokio::task::spawn_blocking(move || {
        service
            .status(&PathBuf::from(args.project_root))
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("memory index status join failed: {error}"))?
}

#[tauri::command]
pub async fn memory_index_status_cmd(
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostMemoryIndex>,
    args: MemoryIndexScopeArgs,
) -> Result<MemoryIndexStatus, String> {
    memory_index_status_inner(acp.inner(), host.inner(), args).await
}

pub(crate) async fn memory_index_search_inner(
    acp: &crate::core::AcpServiceHandle,
    host: &HostMemoryIndex,
    args: MemoryIndexSearchArgs,
) -> Result<MemorySearchResponse, String> {
    if let Some(client) = acp.core_client() {
        return via_core(
            client.as_ref(),
            "memorySearch",
            serde_json::to_value(&args).map_err(|error| error.to_string())?,
        )
        .await;
    }
    let service = require_service(host)?;
    tokio::task::spawn_blocking(move || {
        service
            .search(&PathBuf::from(args.project_root), &args.request)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("memory index search join failed: {error}"))?
}

#[tauri::command]
pub async fn memory_index_search_cmd(
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostMemoryIndex>,
    args: MemoryIndexSearchArgs,
) -> Result<MemorySearchResponse, String> {
    memory_index_search_inner(acp.inner(), host.inner(), args).await
}

pub(crate) async fn memory_index_sessions_inner(
    acp: &crate::core::AcpServiceHandle,
    host: &HostMemoryIndex,
    args: MemoryIndexListArgs,
) -> Result<Vec<IndexedSession>, String> {
    if let Some(client) = acp.core_client() {
        return via_core(
            client.as_ref(),
            "memorySessions",
            serde_json::to_value(&args).map_err(|error| error.to_string())?,
        )
        .await;
    }
    let service = require_service(host)?;
    tokio::task::spawn_blocking(move || {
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
    .map_err(|error| format!("memory index sessions join failed: {error}"))?
}

#[tauri::command]
pub async fn memory_index_sessions_cmd(
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostMemoryIndex>,
    args: MemoryIndexListArgs,
) -> Result<Vec<IndexedSession>, String> {
    memory_index_sessions_inner(acp.inner(), host.inner(), args).await
}

pub(crate) async fn memory_index_session_inner(
    acp: &crate::core::AcpServiceHandle,
    host: &HostMemoryIndex,
    args: MemoryIndexSessionArgs,
) -> Result<Option<MemorySessionDetail>, String> {
    if let Some(client) = acp.core_client() {
        return via_core(
            client.as_ref(),
            "memorySession",
            serde_json::to_value(&args).map_err(|error| error.to_string())?,
        )
        .await;
    }
    let service = require_service(host)?;
    tokio::task::spawn_blocking(move || {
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
    .map_err(|error| format!("memory index session join failed: {error}"))?
}

#[tauri::command]
pub async fn memory_index_session_cmd(
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostMemoryIndex>,
    args: MemoryIndexSessionArgs,
) -> Result<Option<MemorySessionDetail>, String> {
    memory_index_session_inner(acp.inner(), host.inner(), args).await
}

#[cfg(test)]
mod lazy_core_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn lazy_core_memory_reads_and_cancel_succeed_without_starting_core() {
        let state_dir = tempfile::tempdir().unwrap();
        let project_dir = tempfile::tempdir().unwrap();
        let project_root = project_dir
            .path()
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned();

        let launches = Arc::new(AtomicUsize::new(0));
        let launches_clone = Arc::clone(&launches);
        let acp = crate::core::AcpServiceHandle::lazy_core();
        acp.set_core_launcher(Arc::new(move || {
            launches_clone.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                Err(crate::core::CoreError::InvalidRequest(
                    "memory reads and cancel must not start lazy --acp-core".into(),
                ))
            })
        }));

        let host = HostMemoryIndex(Some(Arc::new(MemoryIndexService::new(
            state_dir.path().to_path_buf(),
        ))));

        let status = memory_index_status_inner(
            &acp,
            &host,
            MemoryIndexScopeArgs {
                project_root: project_root.clone(),
            },
        )
        .await
        .expect("status must succeed before core starts");
        assert!(!status.exists);
        assert_eq!(status.session_count, 0);

        let search = memory_index_search_inner(
            &acp,
            &host,
            MemoryIndexSearchArgs {
                project_root: project_root.clone(),
                request: MemorySearchRequest {
                    query: "hello".to_string(),
                    limit: Some(10),
                    agents: Vec::new(),
                    include_unscoped: false,
                    include_stale: false,
                },
            },
        )
        .await
        .expect("search must succeed before core starts");
        assert!(search.hits.is_empty());

        let sessions = memory_index_sessions_inner(
            &acp,
            &host,
            MemoryIndexListArgs {
                project_root: project_root.clone(),
                limit: Some(10),
                include_unscoped: false,
                agents: Vec::new(),
            },
        )
        .await
        .expect("sessions must succeed before core starts");
        assert!(sessions.is_empty());

        let detail = memory_index_session_inner(
            &acp,
            &host,
            MemoryIndexSessionArgs {
                project_root: project_root.clone(),
                session_key: "missing-session".to_string(),
                limit: Some(10),
                include_stale: false,
                include_unscoped: false,
            },
        )
        .await
        .expect("session detail must succeed before core starts");
        assert!(detail.is_none());

        let cancelled = memory_index_cancel_inner(
            &acp,
            &host,
            MemoryIndexScopeArgs { project_root },
        )
        .await
        .expect("cancel must be idempotent before core starts");
        assert!(!cancelled);

        assert_eq!(launches.load(Ordering::SeqCst), 0);
        assert!(acp.core_client().is_none());
    }
}
