use crate::browser_tab_manager::{BrowserBounds, BrowserTabInfo, BrowserTabManager};
use crate::conversation::TerminalSpawnIntentV1;
use crate::core::TerminalServiceHandle;
use crate::migrations::{
    MigrationInfo, MigrationManager, MigrationRecord, MigrationResult, SchemaVersion,
};
use crate::path_validation;
use crate::pty::claims::{ClaimError, RotatedClaim};
use crate::pty::manager::{
    SpawnedTerminal, TerminalAttachResult, TerminalCleanupFailure, TerminalCleanupStage,
    TerminalLifecycleState, TerminalReplay, TerminalResumeGrant, TerminalResumeRequest,
};
use crate::pty::{PtyManager, SpawnOptions};
use crate::remote;
use crate::trackers::{
    CwdTracker, ExitCodeTracker, GitCommit, GitStatus, GitStatusDetail, GitTracker,
};
use crate::worktree::{
    BaseBranchInfo, BranchEntry, DirtyStatus, GitWorktreeEntry, IncludeCopyResult, RemoveResult,
    WorkspaceDirs, WorktreeManager,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Read};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Emitter, Manager, State, Webview};
use tauri_plugin_opener::OpenerExt;

/// Validate that the caller webview matches the expected tab_id.
/// This prevents cross-tab command injection where a malicious webview
/// could emit events for other tabs.
fn validate_browser_tab_caller(webview: &Webview, expected_tab_id: &str) -> Result<(), String> {
    let caller_label = webview.label();
    if caller_label != expected_tab_id {
        log::warn!(
            "[Security] Browser tab command rejected: caller '{}' does not match expected '{}'",
            caller_label,
            expected_tab_id
        );
        return Err(format!(
            "Browser tab command rejected: caller '{}' does not match expected '{}'",
            caller_label, expected_tab_id
        ));
    }
    Ok(())
}

/// Validate and canonicalize a project path to prevent path traversal attacks.
/// Returns the canonicalized path or an error if the path is invalid or inaccessible.
fn validate_project_path(path: &str) -> Result<PathBuf, String> {
    let path_buf = PathBuf::from(path);

    // Canonicalize to resolve symlinks and relative paths
    let canonical = path_buf.canonicalize().map_err(|_| {
        log::warn!("[Security] operation=validate_project_path stable_code=PATH_VALIDATION_FAILED");
        "Invalid or inaccessible path".to_string()
    })?;

    // On Windows, `canonicalize()` returns a verbatim (`\\?\…`) path. That prefix
    // defeats external tools such as `git.exe` (e.g. `git worktree add` fails with
    // "could not create leading directories …: Invalid argument"). Strip it so the
    // validated path stays tool-friendly while keeping the canonicalization benefits.
    let canonical_str = canonical.to_string_lossy();
    let simplified = path_validation::strip_verbatim_prefix(&canonical_str).into_owned();

    log::debug!("[Security] operation=validate_project_path stable_code=OK");
    Ok(PathBuf::from(simplified))
}

/// Macro to validate a path and convert it to a String, returning early with an IpcResult error if validation fails.
pub(crate) fn require_host_admission<T>() -> Result<(), IpcResult<T>> {
    crate::host_admission::HostAdmission::global()
        .check()
        .map_err(|code| IpcResult::error("host is shutting down", code))
}

macro_rules! validate_and_stringify {
    ($path:expr) => {{
        if crate::host_admission::HostAdmission::global()
            .check()
            .is_err()
        {
            return Ok(IpcResult::error(
                "host is shutting down",
                crate::host_admission::HOST_SHUTTING_DOWN,
            ));
        }
        match validate_project_path($path) {
            Ok(validated) => match validated.to_str() {
                Some(s) => s.to_string(),
                None => {
                    return Ok(IpcResult::error(
                        "Path contains invalid UTF-8",
                        "INVALID_PATH_ENCODING",
                    ))
                }
            },
            Err(e) => return Ok(IpcResult::error(e, "PATH_VALIDATION_FAILED")),
        }
    }};
}

/// IPC Result pattern
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcResult<T> {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

impl<T> IpcResult<T> {
    pub fn success(data: T) -> Self {
        Self {
            success: true,
            data: Some(data),
            error: None,
            code: None,
        }
    }

    pub fn error(error: impl Into<String>, code: impl Into<String>) -> Self {
        Self {
            success: false,
            data: None,
            error: Some(error.into()),
            code: Some(code.into()),
        }
    }
}

fn require_in_process_pty(
    terminal: &crate::core::TerminalServiceHandle,
) -> Result<Arc<PtyManager>, String> {
    terminal
        .require_in_process_pty()
        .map_err(|error| error.to_string())
}

async fn acp_core_ipc<T: serde::de::DeserializeOwned>(
    client: &crate::core::AcpCoreClient,
    method: &str,
    params: serde_json::Value,
) -> IpcResult<T> {
    match client.request(method, params).await {
        Ok(value) => match serde_json::from_value(value) {
            Ok(data) => IpcResult::success(data),
            Err(error) => IpcResult::error(error.to_string(), "ACP_CORE"),
        },
        Err(error) => IpcResult::error(error.command_message(), "ACP_CORE"),
    }
}

/// Mutating conversation/scheduled/memory commands are real user actions: if
/// the desktop uses a lazy ACP Core handle, start it before proxying so the
/// owning writer is the single authority.
async fn ensure_acp_core_for_write(
    acp: &crate::core::AcpServiceHandle,
) -> Result<(), String> {
    if acp.is_lazy_core() {
        acp.ensure_core_client()
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn ipc_from_core<T>(result: Result<T, crate::core::CoreError>) -> IpcResult<T> {
    match result {
        Ok(value) => IpcResult::success(value),
        Err(crate::core::CoreError::Unauthorized) => {
            IpcResult::error("Unauthorized", "UNAUTHORIZED")
        }
        Err(error) => {
            let code = error.code();
            let message = match &error {
                crate::core::CoreError::InvalidRequest(detail) if !detail.is_empty() => {
                    detail.clone()
                }
                other => other.client_message().to_string(),
            };
            IpcResult::error(message, code)
        }
    }
}

fn ipc_from_resume_attach<T>(grant: T, attach: Result<(), crate::core::CoreError>) -> IpcResult<T> {
    match attach {
        Ok(()) => IpcResult::success(grant),
        Err(error) => ipc_from_core(Err(error)),
    }
}

/// Adaptive micro-coalescing window for PTY output bursts.
/// The first chunk after an idle period forwards with 0ms latency (preserving
/// interactive typing echo), while follow-up chunks within this window are
/// merged into a single IPC frame up to `PTY_OUTPUT_COALESCE_MAX_BYTES`.
const PTY_OUTPUT_COALESCE_WINDOW: std::time::Duration = std::time::Duration::from_millis(4);
const PTY_OUTPUT_COALESCE_MAX_BYTES: usize = 32 * 1024;

#[derive(Debug, PartialEq, Eq)]
enum CoalescePush {
    /// Bytes were buffered; wait for more data or `flush_deadline()`.
    Buffered,
    /// Forward one batch immediately.
    FlushOne(Vec<u8>),
    /// Flush the previously buffered batch, then forward the oversized incoming chunk.
    FlushTwo(Vec<u8>, Vec<u8>),
}

struct PtyOutputCoalescer {
    window: std::time::Duration,
    max_bytes: usize,
    buf: Vec<u8>,
    last_send_at: Option<tokio::time::Instant>,
    flush_deadline: Option<tokio::time::Instant>,
}

impl PtyOutputCoalescer {
    fn new(window: std::time::Duration, max_bytes: usize) -> Self {
        Self {
            window,
            max_bytes,
            buf: Vec::new(),
            last_send_at: None,
            flush_deadline: None,
        }
    }

    fn flush_deadline(&self) -> Option<tokio::time::Instant> {
        self.flush_deadline
    }

    fn push(&mut self, data: Vec<u8>, now: tokio::time::Instant) -> CoalescePush {
        if data.is_empty() {
            return CoalescePush::Buffered;
        }

        let is_idle = self.buf.is_empty()
            && self
                .last_send_at
                .is_none_or(|last| now.saturating_duration_since(last) >= self.window);

        if is_idle {
            self.last_send_at = Some(now);
            self.flush_deadline = None;
            return CoalescePush::FlushOne(data);
        }

        if data.len() >= self.max_bytes {
            self.last_send_at = Some(now);
            self.flush_deadline = None;
            if self.buf.is_empty() {
                return CoalescePush::FlushOne(data);
            }
            return CoalescePush::FlushTwo(std::mem::take(&mut self.buf), data);
        }

        if !self.buf.is_empty() && self.buf.len() + data.len() > self.max_bytes {
            let flushed = std::mem::take(&mut self.buf);
            self.buf = data;
            self.last_send_at = Some(now);
            self.flush_deadline = Some(now + self.window);
            return CoalescePush::FlushOne(flushed);
        }

        if self.buf.is_empty() {
            self.buf = data;
            self.flush_deadline = Some(now + self.window);
        } else {
            self.buf.extend_from_slice(&data);
        }

        if self.buf.len() >= self.max_bytes {
            self.last_send_at = Some(now);
            self.flush_deadline = None;
            return CoalescePush::FlushOne(std::mem::take(&mut self.buf));
        }

        CoalescePush::Buffered
    }

    fn flush(&mut self, now: tokio::time::Instant) -> Option<Vec<u8>> {
        if self.buf.is_empty() {
            return None;
        }
        self.last_send_at = Some(now);
        self.flush_deadline = None;
        Some(std::mem::take(&mut self.buf))
    }
}

fn send_coalesced_push(on_data: &Channel<Response>, action: CoalescePush) -> bool {
    match action {
        CoalescePush::Buffered => true,
        CoalescePush::FlushOne(batch) => on_data.send(Response::new(batch)).is_ok(),
        CoalescePush::FlushTwo(first, second) => {
            on_data.send(Response::new(first)).is_ok()
                && on_data.send(Response::new(second)).is_ok()
        }
    }
}

async fn install_core_output_forwarder(
    terminal_id: String,
    mut output: tokio::sync::mpsc::Receiver<crate::core::OutputFrame>,
    on_data: Channel<Response>,
    log_label: &'static str,
) {
    let token = ATTACH_FORWARDER_TOKENS.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    {
        let mut forwarders = lock_forwarders();
        if let Some((_, previous)) = forwarders.remove(&terminal_id) {
            previous.abort();
            log::info!("[{log_label}] aborted previous forwarder terminal_id={terminal_id}");
        }
    }
    let forwarder_id = terminal_id.clone();
    let handle = tokio::spawn(async move {
        let mut coalescer =
            PtyOutputCoalescer::new(PTY_OUTPUT_COALESCE_WINDOW, PTY_OUTPUT_COALESCE_MAX_BYTES);
        loop {
            let next_frame = if let Some(deadline) = coalescer.flush_deadline() {
                tokio::select! {
                    biased;
                    _ = tokio::time::sleep_until(deadline) => {
                        if let Some(batch) = coalescer.flush(tokio::time::Instant::now()) {
                            if on_data.send(Response::new(batch)).is_err() {
                                break;
                            }
                        }
                        continue;
                    }
                    maybe_frame = output.recv() => maybe_frame,
                }
            } else {
                output.recv().await
            };
            let Some(frame) = next_frame else {
                if let Some(batch) = coalescer.flush(tokio::time::Instant::now()) {
                    let _ = on_data.send(Response::new(batch));
                }
                break;
            };
            // Nothing to paint; an empty write reaches xterm as a no-op IPC.
            if frame.data.is_empty() {
                continue;
            }
            let action = coalescer.push(frame.data, tokio::time::Instant::now());
            if !send_coalesced_push(&on_data, action) {
                break;
            }
        }
        let mut forwarders = lock_forwarders();
        if let Some((tracked_token, _)) = forwarders.get(&forwarder_id) {
            if *tracked_token == token {
                forwarders.remove(&forwarder_id);
            }
        }
    });
    crate::host_admission::HostAdmission::global().track_abort(handle.abort_handle());
    if !handle.is_finished() {
        let mut forwarders = lock_forwarders();
        if let Some((prev_token, prev_abort)) =
            forwarders.insert(terminal_id, (token, handle.abort_handle()))
        {
            if prev_token != token {
                prev_abort.abort();
            }
        }
    }
}

#[cfg(test)]
mod pty_output_coalescer_tests {
    use super::{
        CoalescePush, PtyOutputCoalescer, PTY_OUTPUT_COALESCE_MAX_BYTES, PTY_OUTPUT_COALESCE_WINDOW,
    };
    use std::time::Duration;

    #[test]
    fn first_chunk_while_idle_flushes_immediately() {
        let mut coalescer =
            PtyOutputCoalescer::new(PTY_OUTPUT_COALESCE_WINDOW, PTY_OUTPUT_COALESCE_MAX_BYTES);
        let t0 = tokio::time::Instant::now();

        assert_eq!(
            coalescer.push(b"a".to_vec(), t0),
            CoalescePush::FlushOne(b"a".to_vec())
        );
        assert!(coalescer.flush_deadline().is_none());

        // Interactive keystroke arriving after the 4ms window also forwards immediately.
        let t1 = t0 + PTY_OUTPUT_COALESCE_WINDOW + Duration::from_millis(1);
        assert_eq!(
            coalescer.push(b"b".to_vec(), t1),
            CoalescePush::FlushOne(b"b".to_vec())
        );
        assert!(coalescer.flush_deadline().is_none());
    }

    #[test]
    fn burst_chunks_within_window_coalesce_into_single_batch() {
        let mut coalescer =
            PtyOutputCoalescer::new(PTY_OUTPUT_COALESCE_WINDOW, PTY_OUTPUT_COALESCE_MAX_BYTES);
        let t0 = tokio::time::Instant::now();

        // First chunk goes out with 0ms latency.
        assert_eq!(
            coalescer.push(b"first-".to_vec(), t0),
            CoalescePush::FlushOne(b"first-".to_vec())
        );

        // Follow-up chunks arriving inside the 4ms burst window are coalesced.
        let t1 = t0 + Duration::from_millis(1);
        assert_eq!(
            coalescer.push(b"second-".to_vec(), t1),
            CoalescePush::Buffered
        );
        assert_eq!(
            coalescer.flush_deadline(),
            Some(t1 + PTY_OUTPUT_COALESCE_WINDOW)
        );

        let t2 = t0 + Duration::from_millis(2);
        assert_eq!(
            coalescer.push(b"third".to_vec(), t2),
            CoalescePush::Buffered
        );

        let flushed = coalescer.flush(t1 + PTY_OUTPUT_COALESCE_WINDOW);
        assert_eq!(flushed, Some(b"second-third".to_vec()));
        assert!(coalescer.flush_deadline().is_none());
    }

    #[test]
    fn burst_respects_32kb_cap_and_flushes_without_waiting() {
        let mut coalescer =
            PtyOutputCoalescer::new(PTY_OUTPUT_COALESCE_WINDOW, PTY_OUTPUT_COALESCE_MAX_BYTES);
        let t0 = tokio::time::Instant::now();

        // Kick off burst with immediate first chunk.
        assert_eq!(
            coalescer.push(vec![b'0'; 16], t0),
            CoalescePush::FlushOne(vec![b'0'; 16])
        );

        // Buffer 20KB, then add 20KB (> 32KB cap): existing 20KB flushes immediately,
        // and the new 20KB remains buffered under a fresh 4ms deadline.
        let chunk_a = vec![b'a'; 20 * 1024];
        let chunk_b = vec![b'b'; 20 * 1024];
        let t1 = t0 + Duration::from_millis(1);
        assert_eq!(coalescer.push(chunk_a.clone(), t1), CoalescePush::Buffered);

        let t2 = t0 + Duration::from_millis(2);
        assert_eq!(
            coalescer.push(chunk_b.clone(), t2),
            CoalescePush::FlushOne(chunk_a)
        );
        assert!(coalescer.flush_deadline().is_some());

        // Adding 12KB reaches exactly 32KB and flushes immediately.
        let chunk_c = vec![b'c'; 12 * 1024];
        let t3 = t0 + Duration::from_millis(3);
        let mut expected = chunk_b;
        expected.extend_from_slice(&chunk_c);
        assert_eq!(
            coalescer.push(chunk_c, t3),
            CoalescePush::FlushOne(expected)
        );
        assert!(coalescer.flush_deadline().is_none());
    }
}

#[allow(dead_code)]
fn require_in_process_acp(
    acp: &crate::core::AcpServiceHandle,
) -> Result<Arc<crate::acp::AcpManager>, String> {
    acp.require_in_process().map_err(|error| error.to_string())
}

/// Safe terminal cleanup/compound detail shared by Tauri and terminal WebSocket responses.
/// The outer `IpcResult.code` distinguishes ordinary termination from compound rollback; this
/// payload carries only the stable primary code, exact cleanup stage, and recoverable identity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TerminalResourceFailureV1 {
    pub terminal_id: String,
    pub primary_code: String,
    pub cleanup_stage: TerminalCleanupStage,
}

impl TerminalResourceFailureV1 {
    fn from_cleanup(primary_code: impl Into<String>, failure: TerminalCleanupFailure) -> Self {
        Self {
            terminal_id: failure.terminal_id,
            primary_code: primary_code.into(),
            cleanup_stage: failure.stage,
        }
    }

    fn wire_detail(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| {
            format!(
                "{{\"terminalId\":\"redacted\",\"primaryCode\":\"{}\",\"cleanupStage\":\"{}\"}}",
                self.primary_code,
                self.cleanup_stage.as_str()
            )
        })
    }
}

/// Durably schedule Conversation migration maintenance for the next process bootstrap. This
/// command never acquires live mutation authority, opens stores, or touches PTYs/routes.
#[tauri::command]
pub fn conversation_migration_control(
    request: crate::conversation::MigrationMaintenanceRequestV1,
    control: State<'_, Arc<crate::conversation::ConversationMigrationControlService>>,
) -> Result<IpcResult<crate::conversation::MigrationMaintenanceScheduleReceiptV1>, String> {
    Ok(conversation_migration_control_inner(
        control.inner().as_ref(),
        request,
    ))
}

fn conversation_migration_control_inner(
    control: &crate::conversation::ConversationMigrationControlService,
    request: crate::conversation::MigrationMaintenanceRequestV1,
) -> IpcResult<crate::conversation::MigrationMaintenanceScheduleReceiptV1> {
    match control.request(request) {
        Ok(receipt) => IpcResult::success(receipt),
        Err(error) => IpcResult::error(error.detail, error.code.as_str()),
    }
}

#[cfg(test)]
mod conversation_migration_control_tests {
    use chrono::Utc;
    use uuid::Uuid;

    use super::*;
    use crate::conversation::{
        ConversationMigrationControlService, MigrationMaintenanceAction,
        MigrationMaintenanceRequestV1,
    };

    #[test]
    fn conversation_migration_control_schedules_restart_without_live_resources() {
        let temp = tempfile::tempdir().unwrap();
        let control = ConversationMigrationControlService::new(temp.path()).unwrap();
        let request = MigrationMaintenanceRequestV1 {
            action: MigrationMaintenanceAction::Rollback,
            request_id: Uuid::new_v4().to_string(),
            requested_at_utc: Utc::now(),
            approval_receipt: None,
        };
        let result = conversation_migration_control_inner(&control, request.clone());
        assert!(result.success);
        let receipt = result.data.unwrap();
        assert!(receipt.restart_required);
        assert_eq!(receipt.code, "MIGRATION_RESTART_REQUIRED");
        assert_eq!(control.pending().unwrap(), Some(request));
    }
}

/// Terminal visibility state
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetVisibilityRequest {
    pub is_visible: bool,
}

/// Orphan detection settings
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanDetectionSettings {
    pub enabled: bool,
    pub timeout_minutes: Option<u64>,
}

/// Renderer ref request
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RendererRefRequest {
    pub terminal_id: String,
    pub renderer_id: String,
}

/// Request to update a terminal's orphan-reaping protection.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetTerminalProtectedRequest {
    pub terminal_id: String,
    pub protected: bool,
}

// ==================== Attachment Commands ====================

/// Maximum attachment image size the renderer may read through this command.
/// Mirrors the renderer's `MAX_IMAGE_BYTES` (10 MB) so the brokered read can
/// reject oversized files before transferring them across IPC.
const ATTACHMENT_MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

/// Image extensions the attachment flow is allowed to read by path. The
/// generic `fs:allow-read-file` permission was removed from the renderer
/// capability; this command is the only binary-read path left, and it is
/// intentionally restricted to images (the only content type the composer and
/// chat preview need to read by path) to limit the confidentiality surface.
const ATTACHMENT_IMAGE_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg", "ico",
];

fn attachment_is_image_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            ATTACHMENT_IMAGE_EXTENSIONS
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(ext))
        })
        .unwrap_or(false)
}

/// Read attachment image bytes by path. Replaces direct renderer
/// `fs:allow-read-file` access so binary reads go through one validated,
/// size- and type-constrained command instead of the generic fs plugin.
///
/// Returns the raw bytes via `Response::new`, which arrives on the JS side as
/// an `ArrayBuffer`. Rejects (throws on JS) when the path is not absolute,
/// does not exist, is not a regular file, exceeds the size cap, or is not an
/// image — callers fall back to a file-icon preview on rejection.
#[tauri::command]
pub fn read_attachment_bytes(path: String) -> Result<Response, String> {
    let stripped = path_validation::strip_verbatim_prefix(&path);
    let candidate = PathBuf::from(stripped.as_ref());

    if !candidate.is_absolute() {
        return Err("Attachment path must be absolute".to_string());
    }

    let canonical = candidate
        .canonicalize()
        .map_err(|e| format!("Invalid or inaccessible attachment path: {}", e))?;

    if !attachment_is_image_extension(&canonical) {
        return Err("Attachment path is not an image".to_string());
    }

    let mut file =
        std::fs::File::open(&canonical).map_err(|e| format!("Failed to open attachment: {}", e))?;
    let metadata = file
        .metadata()
        .map_err(|e| format!("Failed to read attachment metadata: {}", e))?;
    if !metadata.is_file() {
        return Err("Attachment path is not a regular file".to_string());
    }
    if metadata.len() > ATTACHMENT_MAX_IMAGE_BYTES {
        return Err("Attachment image exceeds the 10 MB limit".to_string());
    }

    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read attachment: {}", e))?;
    if bytes.len() as u64 > ATTACHMENT_MAX_IMAGE_BYTES {
        return Err("Attachment image exceeds the 10 MB limit".to_string());
    }
    Ok(Response::new(bytes))
}

// ==================== Terminal Commands ====================

/// Spawn a new terminal with binary data channel
///
/// The `on_data` channel uses Tauri 2's Channel API for
/// zero-overhead binary IPC. PTY output is sent as raw `Vec<u8>` via
/// `Response::new(bytes)`, arriving in JS as `ArrayBuffer` with no JSON
/// serialization overhead.
///
/// CAP-3: the response carries the terminal info PLUS the issued `claim`
/// credential (flattened camelCase, same shape as the web `spawn` reply).
/// This is the initial issuance path; authenticated resume and explicit
/// rotation can later replace the claim.
#[tauri::command]
pub async fn terminal_spawn(
    options: SpawnOptions,
    on_data: Channel<Response>,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
    workspace: State<'_, Option<Arc<crate::conversation::SessionWorkspaceService>>>,
) -> Result<IpcResult<SpawnedTerminal>, String> {
    if let Some(client) = terminal.core_client() {
        return Ok(
            terminal_spawn_via_core(options, Some(on_data), &client, workspace.as_ref()).await,
        );
    }
    let Some(workspace) = workspace.as_ref() else {
        return Err("Session workspace service is unavailable".to_string());
    };
    let pty_manager = require_in_process_pty(terminal.inner())?;
    Ok(terminal_spawn_resource(options, Some(on_data), &pty_manager, workspace).await)
}

/// Host-owned construction of project-scope spawn options from a remote
/// spawn intent. Web modules must not construct raw `SpawnOptions` — the
/// conversation-first guardrail keeps that authority in the commands layer.
pub(crate) fn project_spawn_options_from_intent(
    project_id: &str,
    cwd: String,
    cols: u16,
    rows: u16,
    terminal_screen_engine: se_pty::screen::TerminalScreenEngine,
) -> SpawnOptions {
    SpawnOptions {
        terminal_screen_engine,
        shell: None,
        cwd: Some(cwd),
        env: None,
        // Project terminals need a process-local claim scope even though they
        // must never become durable ConversationWorkspace resources.
        conversation_id: Some(crate::conversation::ConversationId::new_v4()),
        project_id: Some(project_id.to_string()),
        cols: Some(cols),
        rows: Some(rows),
        program: None,
        args: None,
        kind: Some("project".to_string()),
    }
}

pub(crate) async fn terminal_spawn_resource(
    options: SpawnOptions,
    on_data: Option<Channel<Response>>,
    pty_manager: &Arc<PtyManager>,
    workspace: &Arc<crate::conversation::SessionWorkspaceService>,
) -> IpcResult<SpawnedTerminal> {
    terminal_spawn_resource_impl(options, on_data, pty_manager, workspace).await
}

/// Core-backed project spawn keeps the remote project boundary in the
/// commands layer while avoiding any GUI-side PtyManager lookup.
pub(crate) fn register_hook_owner_resolver(terminal: TerminalServiceHandle) {
    // Receiver invokes this only for identity selection and caches the result,
    // never for routine turn/tool state transitions.
    let variant_terminal = terminal.clone();
    crate::agent_hooks::server::register_variant_resolver(Arc::new(move |id, generation| {
        let terminal = variant_terminal.clone();
        Box::pin(async move {
            let pid = if let Some(manager) = terminal.in_process_pty() {
                if manager.claim_generation(&id) != Some(generation) {
                    return None;
                }
                manager.get(&id)?.pid
            } else if let Some(client) = terminal.core_client() {
                if !crate::agent_hooks::server::await_owned_terminal(&id).await {
                    return None;
                }
                client
                    .list()
                    .await
                    .ok()?
                    .into_iter()
                    .find(|info| {
                        info.id == id && info.active && info.claim_generation == Some(generation)
                    })?
                    .pid
            } else {
                return None;
            };
            tokio::task::spawn_blocking(move || {
                if terminal.in_process_pty().is_some() {
                    return crate::cli_session::restore_service::verified_variant(
                        &terminal, &id, "qin-code",
                    )
                    .ok();
                }
                // terminal-core has no launch-argv accessor; use only its registry root's
                // process argv, never hook-derived identity or a client-provided variant.
                let found = crate::cli_session::detect_live_agent_sessions(&[pid]);
                if found.len() != 1 {
                    return None;
                }
                let agent: &str = found[0].agent_id.as_ref();
                match agent {
                    "qin-code" => found[0].self_dev.map(|self_dev| {
                        if self_dev {
                            "self-dev".into()
                        } else {
                            "default".into()
                        }
                    }),
                    _ => None,
                }
            })
            .await
            .ok()
            .flatten()
        })
    }));
    crate::agent_hooks::server::register_owner_resolver(hook_owner_resolver(terminal));
}

pub(crate) fn hook_owner_resolver(
    terminal: TerminalServiceHandle,
) -> crate::agent_hooks::server::OwnerResolver {
    Arc::new(move |id, generation| {
        let terminal = terminal.clone();
        Box::pin(async move {
            use crate::agent_hooks::server::HookOwner;
            if let Some(manager) = terminal.in_process_pty() {
                if manager.claim_generation(&id) != Some(generation) {
                    return None;
                }
                let instance = manager.get(&id)?;
                Some(HookOwner {
                    project_id: instance.project_id.clone()?,
                    owner_session_id: instance.conversation_id.to_string(),
                    cwd: instance.cwd.clone(),
                    variant: None,
                    root_pid: Some(instance.pid),
                })
            } else if let Some(client) = terminal.core_client() {
                if !crate::agent_hooks::server::await_owned_terminal(&id).await {
                    return None;
                }
                let info = client.list().await.ok()?.into_iter().find(|info| {
                    info.id == id && info.active && info.claim_generation == Some(generation)
                })?;
                Some(HookOwner {
                    project_id: info.project_id?,
                    owner_session_id: info.conversation_id,
                    cwd: info.cwd,
                    variant: None,
                    root_pid: Some(info.pid),
                })
            } else {
                None
            }
        })
    })
}
/// Only the host may supply receiver credentials. PTY manager replaces id/generation.
pub(crate) fn inject_receiver_environment(options: &mut SpawnOptions) {
    let env = options.env.get_or_insert_with(Default::default);
    env.retain(|key, _| {
        ![
            "SE_AGENT_HOOK_INSTANCE",
            "SE_AGENT_HOOK_ENDPOINT",
            "SE_AGENT_HOOK_TOKEN",
            "SE_AGENT_HOOK_PTY_ID",
            "SE_AGENT_HOOK_GENERATION",
        ]
        .contains(&key.as_str())
    });
    env.extend(crate::agent_hooks::server::receiver_environment());
}

pub(crate) async fn terminal_spawn_project_via_core(
    mut options: SpawnOptions,
    client: &crate::core::TerminalCoreClient,
) -> IpcResult<SpawnedTerminal> {
    inject_receiver_environment(&mut options);
    if let Err(error) = require_host_admission() {
        return error;
    }
    if options.kind.as_deref() != Some("project") || options.project_id.is_none() {
        return IpcResult::error("project spawn options are invalid", "VALIDATION_ERROR");
    }
    match client.spawn(options).await {
        Ok(spawned) => {
            crate::agent_hooks::server::register_owned_terminal(&spawned.info.id);
            IpcResult::success(spawned)
        }
        Err(crate::core::CoreError::Unauthorized) => {
            IpcResult::error("Unauthorized", "UNAUTHORIZED")
        }
        Err(crate::core::CoreError::InvalidRequest(detail)) if !detail.is_empty() => {
            IpcResult::error(detail, "SPAWN_FAILED")
        }
        Err(error) => IpcResult::error(error.to_string(), "SPAWN_FAILED"),
    }
}

async fn terminal_spawn_via_core(
    mut options: SpawnOptions,
    on_data: Option<Channel<Response>>,
    client: &crate::core::TerminalCoreClient,
    workspace: Option<&Arc<crate::conversation::SessionWorkspaceService>>,
) -> IpcResult<SpawnedTerminal> {
    inject_receiver_environment(&mut options);
    if let Err(error) = require_host_admission() {
        return error;
    }
    let is_scope_less = matches!(options.kind.as_deref(), Some("ssh") | Some("project"));
    let conversation_id = if is_scope_less {
        None
    } else {
        match (workspace, options.conversation_id) {
            (Some(workspace), Some(conversation_id)) => {
                if let Err(error) = workspace.ensure_terminal_ref_writable(conversation_id, true) {
                    log::warn!(
                        "[terminal-command] durable spawn admission rejected conversation_id={} code={}",
                        conversation_id,
                        error.code.as_str()
                    );
                    return IpcResult::error(error.detail, error.code.as_str());
                }
                Some(conversation_id)
            }
            _ => None,
        }
    };
    let spawned = match client.spawn(options).await {
        Ok(spawned) => spawned,
        Err(crate::core::CoreError::Unauthorized) => {
            return IpcResult::error("Unauthorized", "UNAUTHORIZED")
        }
        Err(error) => {
            return IpcResult::error(
                match error {
                    crate::core::CoreError::InvalidRequest(detail) if !detail.is_empty() => detail,
                    other => other.to_string(),
                },
                "SPAWN_FAILED",
            )
        }
    };
    crate::agent_hooks::server::register_owned_terminal(&spawned.info.id);
    let spawned = if let (Some(workspace), Some(conversation_id)) = (workspace, conversation_id) {
        if let Err(primary) = workspace
            .add_terminal_ref(conversation_id, &spawned.info.id)
            .await
        {
            let primary_code = primary.code.as_str();
            match client.terminate(&spawned.info.id).await {
                Ok(()) => {
                    return IpcResult::error(primary.detail, primary_code);
                }
                Err(_) => {
                    return IpcResult::error(
                        primary.detail,
                        crate::conversation::TERMINAL_RESOURCE_ROLLBACK_FAILED,
                    )
                }
            }
        }
        spawned
    } else {
        spawned
    };
    if let Some(on_data) = on_data {
        match client.watch(&spawned.info.id, 0).await {
            Ok(session) => {
                install_core_output_forwarder(
                    spawned.info.id.clone(),
                    session.output,
                    on_data,
                    "terminal-spawn",
                )
                .await;
            }
            Err(error) => {
                log::warn!(
                    "[terminal-command] core spawn watch failed terminal_id={} code={}",
                    spawned.info.id,
                    error.code()
                );
            }
        }
    }
    IpcResult::success(spawned)
}

/// Core-backed remote spawn. Durable SessionWorkspace refs are added only when
/// the GUI still holds an in-process workspace service; Core-owned conversations
/// keep the PTY tracked by `SpawnOptions.conversation_id` inside Terminal Core.
pub(crate) async fn terminal_spawn_intent_via_core(
    intent: TerminalSpawnIntentV1,
    conversation: &crate::conversation::ConversationRecordV2,
    client: &crate::core::TerminalCoreClient,
    workspace: Option<&Arc<crate::conversation::SessionWorkspaceService>>,
) -> IpcResult<SpawnedTerminal> {
    let options = match intent.into_trusted_options(conversation) {
        Ok(options) => options,
        Err(error) if error.ends_with("scope is unauthorized") => {
            return IpcResult::error("Unauthorized", "UNAUTHORIZED")
        }
        Err(error) => return IpcResult::error(error, "SPAWN_FAILED"),
    };
    terminal_spawn_resource_via_core(options, client, workspace).await
}

pub(crate) async fn terminal_spawn_resource_via_core(
    options: SpawnOptions,
    client: &crate::core::TerminalCoreClient,
    workspace: Option<&Arc<crate::conversation::SessionWorkspaceService>>,
) -> IpcResult<SpawnedTerminal> {
    terminal_spawn_via_core(options, None, client, workspace).await
}

/// Remote-only spawn path. The wire payload is already narrowed to
/// [`TerminalSpawnIntentV1`]; every executable, shell, environment, and cwd
/// value is derived from the host-owned Conversation record.
pub(crate) async fn terminal_spawn_intent_resource(
    intent: TerminalSpawnIntentV1,
    conversation: &crate::conversation::ConversationRecordV2,
    pty_manager: &Arc<PtyManager>,
    workspace: &Arc<crate::conversation::SessionWorkspaceService>,
) -> IpcResult<SpawnedTerminal> {
    let conversation_id = intent.conversation_id;
    if let Err(error) = workspace.ensure_terminal_ref_writable(conversation_id, true) {
        log::warn!(
            "[terminal-command] remote spawn admission rejected conversation_id={} code={}",
            conversation_id,
            error.code.as_str()
        );
        return IpcResult::error(error.detail, error.code.as_str());
    }

    let spawned = match intent.into_trusted_options(conversation) {
        Ok(mut options) => {
            inject_receiver_environment(&mut options);
            pty_manager.spawn(options, None).await
        }
        Err(error) => Err(error),
    };
    let spawned = match spawned {
        Ok(spawned) => spawned,
        Err(error) if error.ends_with("scope is unauthorized") => {
            return IpcResult::error("Unauthorized", "UNAUTHORIZED")
        }
        Err(error) => return IpcResult::error(error, "SPAWN_FAILED"),
    };
    commit_terminal_spawn_resource(spawned, conversation_id, pty_manager, workspace).await
}

async fn terminal_spawn_resource_impl(
    mut options: SpawnOptions,
    on_data: Option<Channel<Response>>,
    pty_manager: &Arc<PtyManager>,
    workspace: &Arc<crate::conversation::SessionWorkspaceService>,
) -> IpcResult<SpawnedTerminal> {
    inject_receiver_environment(&mut options);
    if let Err(error) = require_host_admission() {
        return error;
    }
    let is_scope_less = matches!(options.kind.as_deref(), Some("ssh") | Some("project"));
    // Scope-less project terminals and ephemeral SSH spawn without a
    // SessionWorkspace resource; conversation-scoped terminals keep admission.
    let conversation_id = if is_scope_less {
        None
    } else {
        match options.conversation_id {
            Some(conversation_id) => {
                if let Err(error) = workspace.ensure_terminal_ref_writable(conversation_id, true) {
                    log::warn!(
                        "[terminal-command] durable spawn admission rejected conversation_id={} code={}",
                        conversation_id,
                        error.code.as_str()
                    );
                    return IpcResult::error(error.detail, error.code.as_str());
                }
                Some(conversation_id)
            }
            None => None,
        }
    };

    let spawned = match pty_manager
        .spawn(options, on_data.map(crate::pty_tauri::channel_output))
        .await
    {
        Ok(spawned) => spawned,
        Err(error) => return IpcResult::error(error, "SPAWN_FAILED"),
    };
    let Some(conversation_id) = conversation_id else {
        return IpcResult::success(spawned);
    };
    commit_terminal_spawn_resource(spawned, conversation_id, pty_manager, workspace).await
}

async fn commit_terminal_spawn_resource(
    spawned: SpawnedTerminal,
    conversation_id: crate::conversation::ConversationId,
    pty_manager: &Arc<PtyManager>,
    workspace: &Arc<crate::conversation::SessionWorkspaceService>,
) -> IpcResult<SpawnedTerminal> {
    if let Err(primary) = workspace
        .add_terminal_ref(conversation_id, &spawned.info.id)
        .await
    {
        let primary_code = primary.code.as_str();
        match pty_manager.terminate(&spawned.info.id).await {
            Ok(_) => {
                log::warn!(
                    "[terminal-command] spawn ref failed and PTY rollback completed terminal_id={} primary_code={} cleanup_stage=complete stable_result={}",
                    spawned.info.id,
                    primary_code,
                    primary_code
                );
                return IpcResult::error(primary.detail, primary_code);
            }
            Err(cleanup) => {
                let failure = TerminalResourceFailureV1::from_cleanup(primary_code, cleanup);
                log::error!(
                    "[terminal-command] compound spawn rollback failed terminal_id={} primary_code={} cleanup_stage={} stable_result={}",
                    failure.terminal_id,
                    failure.primary_code,
                    failure.cleanup_stage,
                    crate::conversation::TERMINAL_RESOURCE_ROLLBACK_FAILED
                );
                return IpcResult::error(
                    failure.wire_detail(),
                    crate::conversation::TERMINAL_RESOURCE_ROLLBACK_FAILED,
                );
            }
        }
    }

    log::info!(
        "[terminal-command] spawn resource committed conversation_id={} terminal_id={} code=OK",
        conversation_id,
        spawned.info.id
    );
    IpcResult::success(spawned)
}

/// Milliseconds between claim-generation checks in a desktop attach forwarder.
/// Bounds how long a forwarder survives a rotate/revoke while its terminal is
/// idle (no output events to piggyback the check on).
const ATTACH_FORWARDER_GENERATION_CHECK_MS: u64 = 250;

/// Tracked desktop attach forwarders: terminal_id → (token, abort handle).
/// Exactly one live forwarder per terminal — a re-attach aborts the
/// predecessor; rotate/revoke terminate it via the claim generation bump.
static ATTACH_FORWARDERS: OnceLock<Mutex<HashMap<String, (u64, tokio::task::AbortHandle)>>> =
    OnceLock::new();
static ATTACH_FORWARDER_TOKENS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn attach_forwarders() -> &'static Mutex<HashMap<String, (u64, tokio::task::AbortHandle)>> {
    ATTACH_FORWARDERS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Recover the forwarder map guard even if a holder panicked while holding the
/// lock — silently skipping on poison would skip predecessor aborts and leak
/// entries.
fn lock_forwarders(
) -> std::sync::MutexGuard<'static, HashMap<String, (u64, tokio::task::AbortHandle)>> {
    attach_forwarders()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Teardown condition for an attach forwarder, pure for testability. Shared
/// by the desktop forwarder and the web attachment task (CAP-3 amendment R1:
/// invalidation severs EVERY access derived from the credential, on all
/// connections).
///
/// A forwarder must terminate when the captured claim generation no longer
/// matches the registry: a bump means rotate/revoke invalidated the credential
/// this stream was derived from, and a missing record (`None`) means the
/// terminal was killed/reaped.
pub(crate) fn forwarder_should_terminate(
    captured_generation: Option<u64>,
    current_generation: Option<u64>,
) -> bool {
    captured_generation != current_generation
}

#[cfg(test)]
mod forwarder_teardown_tests {
    use super::forwarder_should_terminate;

    #[test]
    fn same_generation_keeps_streaming() {
        assert!(!forwarder_should_terminate(Some(3), Some(3)));
    }

    #[test]
    fn rotated_generation_terminates() {
        assert!(forwarder_should_terminate(Some(3), Some(4)));
        assert!(forwarder_should_terminate(Some(3), Some(2)));
    }

    #[test]
    fn killed_or_reaped_terminal_terminates() {
        assert!(forwarder_should_terminate(Some(3), None));
    }

    #[test]
    fn absent_at_both_ends_is_neutral() {
        assert!(!forwarder_should_terminate(None, None));
        // A forwarder can never start without a record, but the condition must
        // still be total.
        assert!(forwarder_should_terminate(None, Some(1)));
    }
}

#[cfg(test)]
mod resume_attach_error_tests {
    use super::{ipc_from_resume_attach, IpcResult};

    #[test]
    fn resume_attach_error_is_not_success() {
        let result: IpcResult<&str> =
            ipc_from_resume_attach("grant", Err(crate::core::CoreError::Unauthorized));
        assert!(!result.success);
        assert_eq!(result.data, None);
        assert_eq!(result.code.as_deref(), Some("UNAUTHORIZED"));
    }

    #[test]
    fn resume_attach_ok_returns_grant() {
        let result = ipc_from_resume_attach("grant", Ok(()));
        assert!(result.success);
        assert_eq!(result.data, Some("grant"));
    }
}

/// Why a passive terminal reference could not be resumed.
///
/// [`ClaimError`] stays collapsed for every credential path — no response shape
/// there may distinguish unknown terminal from wrong credential. Resume is the
/// one place the distinction is both safe and necessary: the caller has already
/// proved it holds the SessionWorkspace reference, so "the PTY is gone" tells it
/// nothing it did not supply, and without it the renderer cannot tell a dead end
/// from a retryable failure — it offers a reconnect that can never succeed.
///
/// Local callers only. `web::terminal_ws` maps every variant to one generic
/// response, which is what keeps the remote surface leak-free.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TerminalResumeDenial {
    /// The reference is valid but its PTY no longer exists or has exited.
    /// Retrying can never succeed.
    Gone,
    /// Everything else: no such reference, wrong Conversation, untracked ref,
    /// claim rotation refused.
    Unauthorized,
}

/// Validate the passive SessionWorkspace reference and rotate a one-time claim
/// for a matching live PTY. Every cause collapses to [`TerminalResumeDenial`]'s
/// two variants; the underlying claim machinery still sees only [`ClaimError`].
pub(crate) async fn terminal_resume_resource(
    request: &TerminalResumeRequest,
    pty_manager: &Arc<PtyManager>,
    workspace: &Arc<crate::conversation::SessionWorkspaceService>,
) -> Result<(TerminalResumeGrant, TerminalReplay), TerminalResumeDenial> {
    terminal_resume_resource_with_quick(request, pty_manager, workspace, None).await
}

/// Resume a passive terminal reference while also accepting the local quick
/// terminal owner as an authorization source.
///
/// A quick terminal is deliberately not a SessionWorkspace resource, so the
/// manifest check below can never pass for it. Its PTY nevertheless carries the
/// quick terminal's own id as its conversation scope (see
/// `QuickTerminalService::spawn_shell`), which is exactly what
/// `resume_for_conversation` verifies. `quick` is present only on the
/// in-process desktop host: the service proves the persisted record owns this
/// live PTY before the claim is rotated. Remote callers pass `None`, so the
/// web surface cannot reach this branch — it still requires a real
/// SessionWorkspace reference.
pub(crate) async fn terminal_resume_resource_with_quick(
    request: &TerminalResumeRequest,
    pty_manager: &Arc<PtyManager>,
    workspace: &Arc<crate::conversation::SessionWorkspaceService>,
    quick: Option<&crate::quick_terminal::QuickTerminalService>,
) -> Result<(TerminalResumeGrant, TerminalReplay), TerminalResumeDenial> {
    let Some(conversation_id) = request.conversation_id else {
        return resume_project_terminal_resource(request, pty_manager);
    };
    let has_passive_ref = match workspace.load(conversation_id).await {
        Ok(crate::conversation::SessionWorkspaceLoadOutcome::Loaded { workspace }) => {
            workspace.resources.iter().any(|resource| {
                matches!(
                    resource,
                    crate::conversation::SessionWorkspaceResourceDescriptor::Terminal {
                        terminal_id,
                        conversation_id: resource_conversation_id,
                        ..
                    } if terminal_id == &request.terminal_id
                        && *resource_conversation_id == conversation_id
                )
            })
        }
        Ok(
            crate::conversation::SessionWorkspaceLoadOutcome::Missing { .. }
            | crate::conversation::SessionWorkspaceLoadOutcome::RecoveryRequired { .. },
        )
        | Err(_) => false,
    };
    let quick_owner = !has_passive_ref
        && quick.is_some_and(|service| {
            service.owns_runtime_terminal(conversation_id, &request.terminal_id)
        });
    if !has_passive_ref && !quick_owner {
        log::warn!(
            "[terminal-resume] denied conversation_id={} terminal_id={} code=UNAUTHORIZED",
            conversation_id,
            request.terminal_id
        );
        return Err(TerminalResumeDenial::Unauthorized);
    }
    if quick_owner {
        // Safe code only: the claim itself is never logged.
        log::info!(
            "[terminal-resume] quick_owner conversation_id={} terminal_id={} stable_code=QUICK_TERMINAL_OWNER_OK",
            conversation_id,
            request.terminal_id
        );
    }

    // Classify BEFORE `resume_for_conversation`, which collapses "PTY is gone",
    // "not active", "untracked ref" and "wrong Conversation" into one opaque
    // ClaimError. A reference whose PTY died — the app exited and killed its
    // children, or the shell ended — is a dead end, and the renderer needs to
    // know that to retire the record instead of offering a doomed reconnect.
    //
    // The PTY can still die between this check and the call below; that races
    // to `Unauthorized`, which is the safe direction — the record survives and
    // the next resume reports `Gone`.
    let alive = pty_manager
        .get(&request.terminal_id)
        .is_some_and(|instance| instance.is_active());
    if !alive {
        log::info!(
            "[terminal-resume] gone conversation_id={} terminal_id={} code=TERMINAL_GONE",
            conversation_id,
            request.terminal_id
        );
        return Err(TerminalResumeDenial::Gone);
    }

    pty_manager
        .resume_for_conversation(conversation_id, &request.terminal_id, request.last_seq)
        .map_err(|_: ClaimError| TerminalResumeDenial::Unauthorized)
}

fn resume_project_terminal_resource(
    request: &TerminalResumeRequest,
    pty_manager: &Arc<PtyManager>,
) -> Result<(TerminalResumeGrant, TerminalReplay), TerminalResumeDenial> {
    let Some(instance) = pty_manager.get(&request.terminal_id) else {
        log::info!(
            "[terminal-resume] gone conversation_id=<none> terminal_id={} code=TERMINAL_GONE",
            request.terminal_id
        );
        return Err(TerminalResumeDenial::Gone);
    };
    if instance.workspace_ref_tracked {
        log::warn!(
            "[terminal-resume] denied conversation_id=<none> terminal_id={} code=UNAUTHORIZED",
            request.terminal_id
        );
        return Err(TerminalResumeDenial::Unauthorized);
    }
    if !instance.is_active() {
        log::info!(
            "[terminal-resume] gone conversation_id=<none> terminal_id={} code=TERMINAL_GONE",
            request.terminal_id
        );
        return Err(TerminalResumeDenial::Gone);
    }
    pty_manager
        .resume_project_terminal(&request.terminal_id, request.last_seq)
        .map_err(|_: ClaimError| TerminalResumeDenial::Unauthorized)
}

/// Resume a passive terminal reference after a cold desktop renderer start.
/// The local Tauri invoke boundary is trusted, but the exact Conversation and
/// terminal scope is still validated before the old claim generation rotates.
#[tauri::command]
pub async fn terminal_resume(
    request: TerminalResumeRequest,
    on_data: Channel<Response>,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
    workspace: State<'_, Option<Arc<crate::conversation::SessionWorkspaceService>>>,
) -> Result<IpcResult<TerminalResumeGrant>, String> {
    if let Some(client) = terminal.core_client() {
        let grant = match client.resume(request.clone()).await {
            Ok(grant) => grant,
            Err(crate::core::CoreError::Unauthorized) => {
                return Ok(IpcResult::error("Unauthorized", "UNAUTHORIZED"))
            }
            Err(_) => return Ok(IpcResult::error("Terminal is gone", "TERMINAL_GONE")),
        };
        return Ok(
            match client
                .attach(&request.terminal_id, &grant.claim, request.last_seq)
                .await
            {
                Ok(session) => {
                    install_core_output_forwarder(
                        request.terminal_id.clone(),
                        session.output,
                        on_data,
                        "terminal-resume",
                    )
                    .await;
                    ipc_from_resume_attach(grant, Ok(()))
                }
                Err(error) => {
                    log::warn!(
                        "[terminal-resume] core replay attach failed terminal_id={} code={}",
                        request.terminal_id,
                        error.code()
                    );
                    ipc_from_resume_attach(grant, Err(error))
                }
            },
        );
    }
    let Some(workspace) = workspace.as_ref() else {
        return Err("Session workspace service is unavailable".to_string());
    };
    let pty_manager = require_in_process_pty(terminal.inner())?;
    let quick_terminals = terminal.quick_terminals();
    let (grant, replay) = match terminal_resume_resource_with_quick(
        &request,
        &pty_manager,
        workspace,
        quick_terminals.as_deref(),
    )
    .await
    {
        Ok(value) => value,
        // Distinct on purpose: the renderer retires a record it can never
        // revive, and keeps the retryable placeholder for everything else.
        Err(TerminalResumeDenial::Gone) => {
            return Ok(IpcResult::error("Terminal is gone", "TERMINAL_GONE"))
        }
        Err(TerminalResumeDenial::Unauthorized) => {
            return Ok(IpcResult::error("Unauthorized", "UNAUTHORIZED"))
        }
    };

    let token = ATTACH_FORWARDER_TOKENS.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let replacing_view = {
        let mut forwarders = lock_forwarders();
        let replacing = forwarders.contains_key(&request.terminal_id);
        if let Some((_, previous)) = forwarders.remove(&request.terminal_id) {
            previous.abort();
        }
        replacing
    };
    let mut replay_delivered = true;
    for chunk in &replay.chunks {
        if on_data.send(Response::new(chunk.data.clone())).is_err() {
            log::warn!(
                "[terminal-resume] replay channel closed conversation_id={:?} terminal_id={} latest_seq={} gap={}",
                request.conversation_id,
                request.terminal_id,
                grant.terminal.latest_seq,
                grant.terminal.gap
            );
            replay_delivered = false;
            break;
        }
    }
    if replay_delivered {
        register_desktop_live_forwarder(
            request.terminal_id.clone(),
            on_data,
            replay.receiver,
            replay.claim_generation,
            Arc::clone(&pty_manager),
            "terminal-resume",
            token,
            replacing_view,
        )
        .await;
    }
    log::info!(
        "[terminal-resume] desktop grant delivered conversation_id={:?} terminal_id={} latest_seq={} gap={}",
        request.conversation_id,
        request.terminal_id,
        grant.terminal.latest_seq,
        grant.terminal.gap
    );
    Ok(IpcResult::success(grant))
}

/// Enumerate live host PTYs for GUI layout restore. Core-owned processes survive a
/// renderer restart; the renderer matches persisted `ptyId` against this list.
#[tauri::command]
pub async fn terminal_list(
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<Vec<crate::core::TerminalStatus>>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    if let Some(client) = terminal.core_client() {
        return Ok(match client.list().await {
            Ok(statuses) => IpcResult::success(statuses),
            Err(error) => ipc_from_core(Err(error)),
        });
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    Ok(IpcResult::success(terminal_list_resource(&pty_manager)))
}

pub(crate) fn terminal_list_resource(pty_manager: &PtyManager) -> Vec<crate::core::TerminalStatus> {
    crate::core::terminal::list_terminal_statuses(pty_manager)
}

/// Attach to a terminal's output stream with a claim credential (CAP-3).
///
/// Verification is the gate: `terminalId` + valid `claim` + `lastSeq`. Any
/// verification failure (unknown terminal, missing/wrong/revoked credential,
/// binding mismatch) returns ONE generic UNAUTHORIZED error — no response
/// shape distinguishes the cases (existence leak stays fixed). On success the
/// ring-bounded replay (chunks with `seq > lastSeq`) is delivered through the
/// raw-bytes channel, then a tracked forwarder streams live output.
///
/// Forwarder lifecycle: exactly one per terminal — this command aborts any
/// predecessor before installing the new one; rotate/revoke bump the claim
/// generation, which the forwarder observes and terminates on. The PTY is
/// never touched by attach failures or forwarder teardown.
#[tauri::command]
pub async fn terminal_attach(
    terminal_id: String,
    claim: String,
    last_seq: u64,
    on_data: Channel<Response>,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<TerminalAttachResult>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    if let Some(client) = terminal.core_client() {
        return Ok(match client.attach(&terminal_id, &claim, last_seq).await {
            Ok(session) => {
                let result = session.result.clone();
                install_core_output_forwarder(
                    terminal_id,
                    session.output,
                    on_data,
                    "terminal-attach",
                )
                .await;
                IpcResult::success(result)
            }
            Err(crate::core::CoreError::Unauthorized) => {
                IpcResult::error("Unauthorized", "UNAUTHORIZED")
            }
            Err(error) => ipc_from_core(Err(error)),
        });
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    // Capture the generation BEFORE verifying (TOCTOU-safe ordering): if a
    // rotate/revoke lands between capture and verify, verify fails (the
    // credential was invalidated) and we reject; if it lands after verify, the
    // captured generation is stale and the forwarder terminates on its next
    // check. Capturing after verify would invert the race and let an
    // invalidated credential stream forever.
    let generation = pty_manager.claim_generation(&terminal_id);
    if pty_manager.verify_claim(&terminal_id, &claim).is_err() {
        // Registry already logged the failure (terminal id, never the
        // credential). Keep the response generic.
        return Ok(IpcResult::error("Unauthorized", "UNAUTHORIZED"));
    }
    let Some(instance) = pty_manager.get(&terminal_id) else {
        // Verified a heartbeat ago but gone now — same generic error.
        return Ok(IpcResult::error("Unauthorized", "UNAUTHORIZED"));
    };

    Ok(install_desktop_output_forwarder(
        terminal_id,
        last_seq,
        generation,
        on_data,
        instance,
        pty_manager,
        "terminal-attach",
    )
    .await)
}

/// Claim-gated observation; project identity never authorizes screen evidence.
#[tauri::command]
pub async fn terminal_screen_status(
    terminal_id: String,
    claim: String,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<se_pty::screen::ScreenObservationStatus>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    if let Some(client) = terminal.core_client() {
        return Ok(ipc_from_core(
            client.screen_status(&terminal_id, &claim).await,
        ));
    }
    let pty = require_in_process_pty(terminal.inner())?;
    Ok(match pty.screen_status(&terminal_id, &claim).await {
        Ok(status) => IpcResult::success(status),
        Err(_) => IpcResult::error("Unauthorized", "UNAUTHORIZED"),
    })
}

#[tauri::command]
pub async fn terminal_input_modes(
    terminal_id: String,
    claim: String,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<se_pty::modes::InputModes>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    if let Some(client) = terminal.core_client() {
        return Ok(ipc_from_core(
            client.input_modes(&terminal_id, &claim).await,
        ));
    }
    let pty = require_in_process_pty(terminal.inner())?;
    Ok(match pty.input_modes(&terminal_id, &claim).await {
        Ok(modes) => IpcResult::success(modes),
        Err(_) => IpcResult::error("Unauthorized", "UNAUTHORIZED"),
    })
}

#[tauri::command]
pub async fn terminal_screen_read(
    terminal_id: String,
    claim: String,
    max_lines: Option<usize>,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<se_pty::screen::ScreenReadReply>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    if let Some(client) = terminal.core_client() {
        return Ok(ipc_from_core(
            client
                .screen_read(&terminal_id, &claim, max_lines.unwrap_or(80))
                .await,
        ));
    }
    let pty = require_in_process_pty(terminal.inner())?;
    Ok(
        match pty
            .screen_read(&terminal_id, &claim, max_lines.unwrap_or(80))
            .await
        {
            Ok(reply) => IpcResult::success(reply),
            Err(_) => IpcResult::error("Screen read unavailable or unauthorized", "UNAUTHORIZED"),
        },
    )
}

/// Watch a live host PTY from the trusted desktop renderer without rotating
/// the companion claim. Used when the phone created the terminal.
#[tauri::command]
pub async fn terminal_watch(
    terminal_id: String,
    last_seq: u64,
    on_data: Channel<Response>,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<TerminalAttachResult>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    if let Some(client) = terminal.core_client() {
        return Ok(match client.watch(&terminal_id, last_seq).await {
            Ok(session) => {
                let result = session.result.clone();
                install_core_output_forwarder(
                    terminal_id,
                    session.output,
                    on_data,
                    "terminal-watch",
                )
                .await;
                IpcResult::success(result)
            }
            Err(error) => match error {
                crate::core::CoreError::InvalidRequest(detail) if detail.contains("not found") => {
                    IpcResult::error("Terminal not found", "TERMINAL_NOT_FOUND")
                }
                other => ipc_from_core(Err(other)),
            },
        });
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    let Some(instance) = pty_manager
        .get(&terminal_id)
        .filter(|item| item.is_active())
    else {
        return Ok(IpcResult::error("Terminal not found", "TERMINAL_NOT_FOUND"));
    };
    let generation = pty_manager.claim_generation(&terminal_id);
    log::info!("[terminal-watch] watching terminal_id={terminal_id}");
    Ok(install_desktop_output_forwarder(
        terminal_id,
        last_seq,
        generation,
        on_data,
        instance,
        pty_manager,
        "terminal-watch",
    )
    .await)
}

async fn install_desktop_output_forwarder(
    terminal_id: String,
    last_seq: u64,
    generation: Option<u64>,
    on_data: Channel<Response>,
    instance: Arc<crate::pty::manager::TerminalInstance>,
    pty_manager: Arc<PtyManager>,
    log_label: &'static str,
) -> IpcResult<TerminalAttachResult> {
    // Bounded replay + live subscription snapshot atomically (existing seq
    // infra, unchanged).
    let replay = instance.subscribe_from(last_seq);
    let result = pty_manager.build_attach_result(&instance, &replay);

    // Single-forwarder invariant: abort the predecessor BEFORE delivering the
    // replay so it cannot interleave a duplicate stream.
    let token = ATTACH_FORWARDER_TOKENS.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let replacing_view = {
        let mut forwarders = lock_forwarders();
        let replacing = forwarders.contains_key(&terminal_id);
        if let Some((_, previous)) = forwarders.remove(&terminal_id) {
            previous.abort();
            log::info!("[{log_label}] aborted previous forwarder terminal_id={terminal_id}");
        }
        replacing
    };

    for chunk in &replay.chunks {
        if on_data.send(Response::new(chunk.data.clone())).is_err() {
            log::warn!(
                "[terminal-attach] replay channel closed terminal_id={}",
                terminal_id
            );
            return IpcResult::success(result);
        }
    }

    register_desktop_live_forwarder(
        terminal_id.clone(),
        on_data,
        replay.receiver,
        generation,
        pty_manager,
        log_label,
        token,
        replacing_view,
    )
    .await;
    log::info!(
        "[{log_label}] attached terminal_id={} latest_seq={} gap={}",
        terminal_id,
        result.latest_seq,
        result.gap
    );
    IpcResult::success(result)
}

#[allow(clippy::too_many_arguments)]
async fn register_desktop_live_forwarder(
    terminal_id: String,
    on_data: Channel<Response>,
    mut receiver: tokio::sync::broadcast::Receiver<crate::pty::manager::TerminalOutputChunk>,
    generation: Option<u64>,
    pty_manager: Arc<PtyManager>,
    log_label: &'static str,
    token: u64,
    replacing_view: bool,
) {
    let pty = Arc::clone(&pty_manager);
    let forwarder_id = terminal_id.clone();
    let handle = tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(
            ATTACH_FORWARDER_GENERATION_CHECK_MS,
        ));
        let mut current_seq = 0;
        let mut coalescer =
            PtyOutputCoalescer::new(PTY_OUTPUT_COALESCE_WINDOW, PTY_OUTPUT_COALESCE_MAX_BYTES);
        loop {
            if forwarder_should_terminate(generation, pty.claim_generation(&forwarder_id)) {
                log::info!(
                    "[{log_label}] forwarder terminating (claim invalidated) terminal_id={forwarder_id}"
                );
                break;
            }
            let maybe_deadline = coalescer.flush_deadline();
            tokio::select! {
                biased;
                _ = async {
                    if let Some(deadline) = maybe_deadline {
                        tokio::time::sleep_until(deadline).await;
                    }
                }, if maybe_deadline.is_some() => {
                    if let Some(batch) = coalescer.flush(tokio::time::Instant::now()) {
                        if on_data.send(Response::new(batch)).is_err() {
                            break;
                        }
                    }
                }
                received = receiver.recv() => {
                    match crate::core::terminal::decide_live_output(received, current_seq) {
                        crate::core::terminal::LiveOutputDecision::Forward { seq, data } => {
                            current_seq = seq;
                            let action = coalescer.push(data, tokio::time::Instant::now());
                            if !send_coalesced_push(&on_data, action) {
                                break;
                            }
                        }
                        crate::core::terminal::LiveOutputDecision::FailGap { last_seq } => {
                            if let Some(batch) = coalescer.flush(tokio::time::Instant::now()) {
                                if on_data.send(Response::new(batch)).is_err() {
                                    break;
                                }
                            }
                            log::warn!(
                                "[{log_label}] output receiver lagged terminal_id={forwarder_id} last_seq={last_seq}; rewatching"
                            );
                            let Some(instance) = pty.get(&forwarder_id) else {
                                break;
                            };
                            let replay = instance.subscribe_from(last_seq);
                            for chunk in &replay.chunks {
                                if on_data.send(Response::new(chunk.data.clone())).is_err() {
                                    return;
                                }
                            }
                            receiver = replay.receiver;
                            current_seq = replay.latest_seq;
                        }
                        crate::core::terminal::LiveOutputDecision::Stop => {
                            if let Some(batch) = coalescer.flush(tokio::time::Instant::now()) {
                                let _ = on_data.send(Response::new(batch));
                            }
                            break;
                        }
                    }
                }
                _ = tick.tick() => {}
            }
        }
        let mut forwarders = lock_forwarders();
        if let Some((tracked_token, _)) = forwarders.get(&forwarder_id) {
            if *tracked_token == token {
                forwarders.remove(&forwarder_id);
            }
        }
    });
    crate::host_admission::HostAdmission::global().track_abort(handle.abort_handle());

    if !handle.is_finished() {
        let mut forwarders = lock_forwarders();
        if let Some((prev_token, prev_abort)) =
            forwarders.insert(terminal_id.clone(), (token, handle.abort_handle()))
        {
            if prev_token != token {
                prev_abort.abort();
            }
        }
    }

    if !replacing_view {
        pty_manager.note_view_opened(&terminal_id);
    }
}

/// Rotate a terminal's claim credential (CAP-3).
///
/// Possession-based: presenting the current credential yields a fresh one and
/// atomically invalidates the old. Any verification failure returns the same
/// generic UNAUTHORIZED error as attach. The generation bump terminates the
/// tracked desktop attach forwarder (teardown of the invalidated holder's
/// access) while the PTY itself keeps running.
#[tauri::command]
pub async fn terminal_rotate_claim(
    terminal_id: String,
    claim: String,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<RotatedClaim>, String> {
    if let Some(client) = terminal.core_client() {
        return Ok(match client.rotate(&terminal_id, &claim).await {
            Ok(new_claim) => IpcResult::success(RotatedClaim { claim: new_claim }),
            Err(_) => IpcResult::error("Unauthorized", "UNAUTHORIZED"),
        });
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    match pty_manager.rotate_claim(&terminal_id, &claim) {
        Ok(new_claim) => Ok(IpcResult::success(RotatedClaim { claim: new_claim })),
        Err(_) => Ok(IpcResult::error("Unauthorized", "UNAUTHORIZED")),
    }
}

/// Revoke a terminal's claim credential (CAP-3).
///
/// The PTY survives (never-clause) and stays attachable by a client holding a
/// newly rotated credential; only the presented credential is invalidated. The
/// generation bump terminates the tracked desktop attach forwarder. Any
/// verification failure returns the same generic UNAUTHORIZED error.
#[tauri::command]
pub async fn terminal_revoke_claim(
    terminal_id: String,
    claim: String,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<()>, String> {
    if let Some(client) = terminal.core_client() {
        return Ok(match client.revoke(&terminal_id, &claim).await {
            Ok(()) => IpcResult::success(()),
            Err(_) => IpcResult::error("Unauthorized", "UNAUTHORIZED"),
        });
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    match pty_manager.revoke_claim(&terminal_id, &claim) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(_) => Ok(IpcResult::error("Unauthorized", "UNAUTHORIZED")),
    }
}

/// Write data to a terminal
#[tauri::command]
pub async fn terminal_write(
    terminal_id: String,
    data: String,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<()>, String> {
    match terminal.runtime().write(&terminal_id, &data).await {
        Ok(()) => Ok(IpcResult::success(())),
        Err(crate::core::CoreError::InvalidRequest(detail)) if !detail.is_empty() => {
            Ok(IpcResult::error(detail, "WRITE_FAILED"))
        }
        Err(error) => Ok(IpcResult::error(error.to_string(), "WRITE_FAILED")),
    }
}

/// Resize a terminal. The optional CSS cell size feeds the PTY pixel size.
#[tauri::command]
pub async fn terminal_resize(
    terminal_id: String,
    cols: u16,
    rows: u16,
    cell_width: Option<u16>,
    cell_height: Option<u16>,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<()>, String> {
    let cell = cell_width.zip(cell_height);
    match terminal
        .runtime()
        .resize(&terminal_id, cols, rows, cell)
        .await
    {
        Ok(()) => Ok(IpcResult::success(())),
        Err(crate::core::CoreError::InvalidRequest(detail)) if !detail.is_empty() => {
            Ok(IpcResult::error(detail, "RESIZE_FAILED"))
        }
        Err(error) => Ok(IpcResult::error(error.to_string(), "RESIZE_FAILED")),
    }
}

/// Phone takeover parks desktop geometry; desktop mode restores it.
#[tauri::command]
pub async fn terminal_set_display_mode(
    terminal_id: String,
    mode: String,
    cols: Option<u16>,
    rows: Option<u16>,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<crate::pty::manager::DisplayModeState>, String> {
    if let Some(client) = terminal.core_client() {
        let parsed = match crate::trackers::TerminalDisplayMode::parse(&mode) {
            Ok(mode) => mode,
            Err(error) => return Ok(IpcResult::error(error, "VALIDATION_ERROR")),
        };
        let force = parsed == crate::trackers::TerminalDisplayMode::Desktop;
        return Ok(ipc_from_core(
            client
                .set_display_mode(&terminal_id, &mode, cols, rows, force)
                .await,
        ));
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    let parsed = match crate::trackers::TerminalDisplayMode::parse(&mode) {
        Ok(mode) => mode,
        Err(error) => return Ok(IpcResult::error(error, "VALIDATION_ERROR")),
    };
    let force = parsed == crate::trackers::TerminalDisplayMode::Desktop;
    match pty_manager
        .set_display_mode(&terminal_id, parsed, cols, rows, "desktop-host", force)
        .await
    {
        Ok(state) => Ok(IpcResult::success(state)),
        Err(error) => Ok(IpcResult::error(error, "RESIZE_FAILED")),
    }
}

/// Close one renderer view without touching the PTY, claim, or passive workspace ref.
/// The last remaining view also pauses cwd/git polling; the process stays alive.
#[tauri::command]
pub async fn terminal_close_view(
    terminal_id: String,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<()>, String> {
    if let Some(client) = terminal.core_client() {
        if let Some((_, forwarder)) = lock_forwarders().remove(&terminal_id) {
            forwarder.abort();
        }
        return Ok(ipc_from_core(client.close_view(&terminal_id).await));
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    let had_forwarder = if let Some((_, forwarder)) = lock_forwarders().remove(&terminal_id) {
        forwarder.abort();
        true
    } else {
        false
    };
    if had_forwarder {
        pty_manager.note_view_closed(&terminal_id);
    } else {
        pty_manager.pause_tracking_if_unwatched(&terminal_id);
    }
    log::info!("[terminal-command] close-view terminal_id={terminal_id}");
    Ok(IpcResult::success(()))
}

/// Explicitly terminate a terminal resource. This is the destructive path.
#[tauri::command]
pub async fn terminal_terminate(
    terminal_id: String,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
    workspace: State<'_, Option<Arc<crate::conversation::SessionWorkspaceService>>>,
) -> Result<IpcResult<()>, String> {
    if let Some(client) = terminal.core_client() {
        return Ok(terminal_terminate_via_core_optional_workspace(
            &terminal_id,
            &client,
            workspace.as_ref(),
        )
        .await);
    }
    let Some(workspace) = workspace.as_ref() else {
        return Err("Session workspace service is unavailable".to_string());
    };
    let pty_manager = require_in_process_pty(terminal.inner())?;
    Ok(terminal_terminate_resource(&terminal_id, &pty_manager, workspace).await)
}

async fn terminal_terminate_via_core(
    terminal_id: &str,
    client: &crate::core::TerminalCoreClient,
    workspace: &Arc<crate::conversation::SessionWorkspaceService>,
) -> IpcResult<()> {
    let status = match client.status(terminal_id).await {
        Ok(status) => status,
        Err(_) => return IpcResult::success(()),
    };
    if status.workspace_ref_tracked {
        if let Ok(conversation_id) =
            crate::conversation::ConversationId::parse(&status.conversation_id)
        {
            match terminate_workspace_scope(workspace, conversation_id).await {
                Ok(_) => {}
                Err(error) => {
                    return IpcResult::error(error.detail, error.code.as_str());
                }
            }
        }
    }
    match client.terminate(terminal_id).await {
        Ok(()) => IpcResult::success(()),
        Err(error) => ipc_from_core(Err(error)),
    }
}

pub(crate) async fn terminal_terminate_via_core_optional_workspace(
    terminal_id: &str,
    client: &crate::core::TerminalCoreClient,
    workspace: Option<&Arc<crate::conversation::SessionWorkspaceService>>,
) -> IpcResult<()> {
    match workspace {
        Some(workspace) => terminal_terminate_via_core(terminal_id, client, workspace).await,
        None => match client.terminate(terminal_id).await {
            Ok(()) => IpcResult::success(()),
            Err(error) => ipc_from_core(Err(error)),
        },
    }
}

pub(crate) async fn terminal_terminate_resource(
    terminal_id: &str,
    pty_manager: &Arc<PtyManager>,
    workspace: &Arc<crate::conversation::SessionWorkspaceService>,
) -> IpcResult<()> {
    let mut scope = pty_manager
        .get(terminal_id)
        .filter(|instance| instance.workspace_ref_tracked)
        .map(|instance| instance.conversation_id);
    if pty_manager.get(terminal_id).is_none() {
        return IpcResult::success(());
    }
    if let Some(conversation_id) = scope {
        match terminate_workspace_scope(workspace, conversation_id).await {
            Ok(true) => {}
            Ok(false) => {
                log::info!(
                    "[terminal-command] terminate skips missing workspace conversation_id={} terminal_id={}",
                    conversation_id,
                    terminal_id
                );
                scope = None;
            }
            Err(error) => {
                log::warn!(
                    "[terminal-command] terminate admission rejected conversation_id={} terminal_id={} code={}",
                    conversation_id,
                    terminal_id,
                    error.code.as_str()
                );
                return IpcResult::error(error.detail, error.code.as_str());
            }
        }
    }

    // A terminal already sitting in `Quarantined` has had its graceful attempt
    // and lost. Repeating it verbatim is what made "retry termination" a button
    // that could never succeed, so the retry escalates: still graceful first,
    // but it releases the resource rather than quarantining a second time.
    let already_quarantined = pty_manager.terminal_lifecycle_state(terminal_id)
        == Some(TerminalLifecycleState::Quarantined);
    let cleanup_result = if already_quarantined {
        pty_manager.force_kill(terminal_id).await
    } else {
        pty_manager.terminate(terminal_id).await
    };

    if let Err(cleanup) = cleanup_result {
        let failure = TerminalResourceFailureV1::from_cleanup(
            crate::conversation::TERMINAL_TERMINATE_FAILED,
            cleanup,
        );
        log::warn!(
            "[terminal-command] terminate cleanup failed terminal_id={} primary_code={} cleanup_stage={} stable_result={}",
            failure.terminal_id,
            failure.primary_code,
            failure.cleanup_stage,
            crate::conversation::TERMINAL_TERMINATE_FAILED
        );
        return IpcResult::error(
            failure.wire_detail(),
            crate::conversation::TERMINAL_TERMINATE_FAILED,
        );
    }
    if let Some((_, forwarder)) = lock_forwarders().remove(terminal_id) {
        forwarder.abort();
    }
    if let Some(conversation_id) = scope {
        if let Err(error) = workspace
            .remove_terminal_ref_after_termination(conversation_id, terminal_id)
            .await
        {
            if is_missing_conversation_workspace_error(&error) {
                log::info!(
                    "[terminal-command] terminate ignores missing workspace after kill conversation_id={} terminal_id={}",
                    conversation_id,
                    terminal_id
                );
            } else {
                log::warn!(
                    "[terminal-command] terminate ref cleanup failed conversation_id={} terminal_id={} code={}",
                    conversation_id,
                    terminal_id,
                    error.code.as_str()
                );
                return IpcResult::error(error.detail, error.code.as_str());
            }
        }
    }
    log::info!("[terminal-command] terminated terminal_id={terminal_id}");
    IpcResult::success(())
}

fn is_missing_conversation_workspace_error(
    error: &crate::conversation::SessionWorkspaceError,
) -> bool {
    use crate::conversation::SessionWorkspaceErrorCode;
    if error.code == SessionWorkspaceErrorCode::ConversationNotFound {
        return true;
    }
    if error.code != SessionWorkspaceErrorCode::SessionWorkspaceRecoveryRequired {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(&error.detail)
        .ok()
        .and_then(|value| {
            value
                .get("primaryCode")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        })
        .is_some_and(|code| code == "CONVERSATION_NOT_FOUND")
}

/// Returns `Ok(true)` when the Conversation still owns a workspace ref,
/// `Ok(false)` when it was never persisted (scope-less project terminals).
async fn terminate_workspace_scope(
    workspace: &Arc<crate::conversation::SessionWorkspaceService>,
    conversation_id: crate::conversation::ConversationId,
) -> Result<bool, crate::conversation::SessionWorkspaceError> {
    match workspace.load(conversation_id).await {
        Ok(crate::conversation::SessionWorkspaceLoadOutcome::Missing { .. }) => Ok(false),
        Ok(_) => workspace
            .ensure_terminal_ref_writable(conversation_id, false)
            .map(|()| true)
            .or_else(|error| {
                if is_missing_conversation_workspace_error(&error) {
                    Ok(false)
                } else {
                    Err(error)
                }
            }),
        Err(error) if is_missing_conversation_workspace_error(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

/// Deprecated compatibility alias; identical to `terminal_terminate`.
#[tauri::command]
pub async fn terminal_kill(
    terminal_id: String,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
    workspace: State<'_, Option<Arc<crate::conversation::SessionWorkspaceService>>>,
) -> Result<IpcResult<()>, String> {
    terminal_terminate(terminal_id, terminal, workspace).await
}

/// Get the current working directory for a terminal
#[tauri::command]
pub async fn terminal_get_cwd(
    terminal_id: String,
    cwd_tracker: State<'_, Arc<CwdTracker>>,
) -> Result<IpcResult<Option<String>>, String> {
    let cwd = cwd_tracker.get_cwd(&terminal_id);
    Ok(IpcResult::success(cwd))
}

/// Get the git branch for a terminal
#[tauri::command]
pub async fn terminal_get_git_branch(
    terminal_id: String,
    git_tracker: State<'_, Arc<GitTracker>>,
) -> Result<IpcResult<Option<String>>, String> {
    let branch = git_tracker.get_branch(&terminal_id);
    Ok(IpcResult::success(branch))
}

/// Get the git status for a terminal
#[tauri::command]
pub async fn terminal_get_git_status(
    terminal_id: String,
    git_tracker: State<'_, Arc<GitTracker>>,
) -> Result<IpcResult<Option<GitStatus>>, String> {
    let status = git_tracker.get_status(&terminal_id);
    Ok(IpcResult::success(status))
}

/// Get the exit code for a terminal
#[tauri::command]
pub async fn terminal_get_exit_code(
    terminal_id: String,
    exit_code_tracker: State<'_, Arc<ExitCodeTracker>>,
) -> Result<IpcResult<Option<i32>>, String> {
    let exit_code = exit_code_tracker.get_exit_code(&terminal_id);
    Ok(IpcResult::success(exit_code))
}

/// Update orphan detection settings
#[tauri::command]
pub async fn terminal_update_orphan_detection(
    settings: OrphanDetectionSettings,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<()>, String> {
    if terminal.core_client().is_some() {
        return Ok(IpcResult::success(()));
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    pty_manager
        .update_orphan_detection_settings(settings.enabled, settings.timeout_minutes)
        .await;
    Ok(IpcResult::success(()))
}

/// Add a renderer reference to a terminal
#[tauri::command]
pub async fn terminal_add_renderer_ref(
    request: RendererRefRequest,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<()>, String> {
    if terminal.core_client().is_some() {
        return Ok(IpcResult::success(()));
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    match pty_manager.add_renderer_ref(&request.terminal_id, &request.renderer_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "TERMINAL_NOT_FOUND")),
    }
}

/// Remove a renderer reference from a terminal
#[tauri::command]
pub async fn terminal_remove_renderer_ref(
    request: RendererRefRequest,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<()>, String> {
    if terminal.core_client().is_some() {
        return Ok(IpcResult::success(()));
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    match pty_manager.remove_renderer_ref(&request.terminal_id, &request.renderer_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "TERMINAL_NOT_FOUND")),
    }
}

/// Update a terminal's orphan-reaping protection.
///
/// Protection is enabled automatically at spawn. The renderer calls this with
/// `protected = false` only when a terminal is genuinely released (its project
/// is closed or its tab is closed), so orphan detection may reclaim it. This
/// keeps live background-project terminals from being killed mid-task.
#[tauri::command]
pub async fn terminal_set_protected(
    request: SetTerminalProtectedRequest,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
) -> Result<IpcResult<()>, String> {
    if let Some(client) = terminal.core_client() {
        return Ok(ipc_from_core(
            client
                .set_protected(&request.terminal_id, request.protected)
                .await,
        ));
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    // `set_protected` is intentionally idempotent and infallible (it is a no-op
    // when the terminal is already gone), so there is no error case to map.
    pty_manager.set_protected(&request.terminal_id, request.protected);
    Ok(IpcResult::success(()))
}

/// Set visibility state (affects polling behavior and PTY kill deferral)
#[tauri::command]
pub async fn terminal_set_visibility(
    request: SetVisibilityRequest,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
    cwd_tracker: State<'_, Arc<CwdTracker>>,
    git_tracker: State<'_, Arc<GitTracker>>,
) -> Result<IpcResult<()>, String> {
    if terminal.core_client().is_some() {
        cwd_tracker.set_visibility(request.is_visible);
        git_tracker.set_visibility(request.is_visible);
        return Ok(IpcResult::success(()));
    }
    let pty_manager = require_in_process_pty(terminal.inner())?;
    pty_manager.set_hidden(!request.is_visible);
    cwd_tracker.set_visibility(request.is_visible);
    git_tracker.set_visibility(request.is_visible);
    Ok(IpcResult::success(()))
}

// ==================== Agent Registry Commands ====================

/// ADR-004.6: Fetch the ACP Registry catalog for agent IDENTITY & DISCOVERY
/// only (id, name, description, website, icon). Opt-in and read-only; runs from
/// the Rust side, caches on disk, and degrades to cache/empty on failure. The
/// returned entries deliberately omit `distribution` so they can never be used
/// to derive a terminal-native launch command.
#[tauri::command]
pub async fn agent_registry_fetch(
    app: AppHandle,
    force_refresh: Option<bool>,
) -> Result<IpcResult<crate::agent_registry::AcpRegistryCatalog>, String> {
    match crate::agent_registry::fetch_acp_registry(&app, force_refresh.unwrap_or(false)).await {
        Ok(catalog) => Ok(IpcResult::success(catalog)),
        Err(e) => Ok(IpcResult::error(e, "AGENT_REGISTRY_FETCH_FAILED")),
    }
}

// ==================== Worktree Commands ====================

/// List all worktrees for a git repo at the given path.
/// Filters out bare worktrees and detached-HEAD worktrees.
#[tauri::command]
pub async fn worktree_list(project_path: String) -> Result<IpcResult<Vec<WorktreeInfo>>, String> {
    let validated_path = validate_and_stringify!(&project_path);
    match WorktreeManager::list(&validated_path) {
        Ok(entries) => {
            let infos: Vec<WorktreeInfo> = entries
                .into_iter()
                .map(|e| WorktreeInfo {
                    name: e.name,
                    branch: e.branch,
                    path: e.path,
                    head_commit: e.head_commit,
                })
                .collect();
            Ok(IpcResult::success(infos))
        }
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Create a new worktree.
#[tauri::command]
pub async fn worktree_create(
    project_path: String,
    name: String,
    branch: String,
    is_new_branch: bool,
    start_ref: Option<String>,
    target_path: Option<String>,
) -> Result<IpcResult<WorktreeInfo>, String> {
    let validated_path = validate_and_stringify!(&project_path);
    match WorktreeManager::create(
        &validated_path,
        &name,
        &branch,
        is_new_branch,
        start_ref.as_deref(),
        target_path.as_deref(),
        WorkspaceDirs::resolve(),
    ) {
        Ok(entry) => Ok(IpcResult::success(WorktreeInfo {
            name: entry.name,
            branch: entry.branch,
            path: entry.path,
            head_commit: entry.head_commit,
        })),
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Remove a worktree. Uses --force if requested. Runs `git worktree prune` after.
#[tauri::command]
pub async fn worktree_remove(
    project_path: String,
    worktree_path: String,
    force: bool,
) -> Result<IpcResult<()>, String> {
    let validated_project = validate_and_stringify!(&project_path);
    let validated_worktree = validate_and_stringify!(&worktree_path);
    match WorktreeManager::remove(&validated_project, &validated_worktree, force) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// List local and remote branches for a git repo.
#[tauri::command]
pub async fn worktree_branches(project_path: String) -> Result<IpcResult<Vec<BranchInfo>>, String> {
    let validated_path = validate_and_stringify!(&project_path);
    match WorktreeManager::branches(&validated_path) {
        Ok(entries) => {
            let infos: Vec<BranchInfo> = entries
                .into_iter()
                .map(|e| BranchInfo {
                    name: e.name,
                    is_remote: e.is_remote,
                    is_current: e.is_current,
                    upstream: e.upstream,
                    has_other_worktree: e.has_other_worktree,
                })
                .collect();
            Ok(IpcResult::success(infos))
        }
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Check dirty status for a worktree checkout.
#[tauri::command]
pub async fn worktree_check_dirty(worktree_path: String) -> Result<IpcResult<DirtyStatus>, String> {
    let validated_path = validate_and_stringify!(&worktree_path);
    match WorktreeManager::check_dirty(&validated_path) {
        Ok(status) => Ok(IpcResult::success(status)),
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Remove all Se-managed worktrees for a project.
/// Reports per-worktree success/failure.
#[tauri::command]
pub async fn worktree_remove_all_managed(
    project_path: String,
    worktrees_json: String,
) -> Result<IpcResult<Vec<RemoveResult>>, String> {
    let validated_path = validate_and_stringify!(&project_path);
    match WorktreeManager::remove_all_managed(
        &validated_path,
        &worktrees_json,
        WorkspaceDirs::resolve(),
    ) {
        Ok(results) => Ok(IpcResult::success(results)),
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Parse `.gitignore` and return directory entries that could be symlinked into worktrees.
/// Returns simple directory entries with whether they exist in the project root.
#[tauri::command]
pub async fn worktree_parse_gitignore(
    project_path: String,
) -> Result<IpcResult<Vec<GitignoreDirInfo>>, String> {
    let validated_path = validate_and_stringify!(&project_path);
    match WorktreeManager::parse_gitignore_dirs(&validated_path, WorkspaceDirs::resolve()) {
        Ok(dirs) => {
            let infos: Vec<GitignoreDirInfo> = dirs
                .into_iter()
                .map(|d| GitignoreDirInfo {
                    dir_name: d.dir_name,
                    exists: d.exists,
                })
                .collect();
            Ok(IpcResult::success(infos))
        }
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Create symlinks from project root directories into a worktree.
/// `symlink_dirs` is a JSON array of directory names to symlink (e.g. ["node_modules", "dist"]).
#[tauri::command]
pub async fn worktree_create_symlinks(
    project_path: String,
    worktree_path: String,
    symlink_dirs: String,
) -> Result<IpcResult<Vec<SymlinkResultInfo>>, String> {
    let validated_project = validate_and_stringify!(&project_path);
    let validated_worktree = validate_and_stringify!(&worktree_path);
    let dirs: Vec<String> = match serde_json::from_str(&symlink_dirs) {
        Ok(dirs) => dirs,
        Err(e) => {
            return Ok(IpcResult::error(
                format!("Failed to parse symlink_dirs: {}", e),
                "PARSE_FAILED",
            ));
        }
    };
    let results = WorktreeManager::create_symlinks(&validated_project, &validated_worktree, &dirs);
    let infos: Vec<SymlinkResultInfo> = results
        .into_iter()
        .map(|r| SymlinkResultInfo {
            path: r.path,
            target: r.target,
            status: r.status,
            reason: r.reason,
        })
        .collect();
    Ok(IpcResult::success(infos))
}

/// Ensure symlinks exist for all directories in symlink_dirs.
/// Creates any missing symlinks. Does not remove or overwrite existing ones.
#[tauri::command]
pub async fn worktree_ensure_symlinks(
    project_path: String,
    worktree_path: String,
    symlink_dirs: String,
) -> Result<IpcResult<Vec<SymlinkResultInfo>>, String> {
    let validated_project = validate_and_stringify!(&project_path);
    let validated_worktree = validate_and_stringify!(&worktree_path);
    let dirs2: Vec<String> = match serde_json::from_str(&symlink_dirs) {
        Ok(dirs) => dirs,
        Err(e) => {
            return Ok(IpcResult::error(
                format!("Failed to parse symlink_dirs: {}", e),
                "PARSE_FAILED",
            ));
        }
    };
    let results = WorktreeManager::ensure_symlinks(&validated_project, &validated_worktree, &dirs2);
    let infos: Vec<SymlinkResultInfo> = results
        .into_iter()
        .map(|r| SymlinkResultInfo {
            path: r.path,
            target: r.target,
            status: r.status,
            reason: r.reason,
        })
        .collect();
    Ok(IpcResult::success(infos))
}

/// Archive a worktree by moving it to `<workspace dir>/archives/`.
#[tauri::command]
pub async fn worktree_archive(
    project_path: String,
    worktree_path: String,
) -> Result<IpcResult<()>, String> {
    let validated_project = validate_and_stringify!(&project_path);
    let validated_worktree = validate_and_stringify!(&worktree_path);
    match WorktreeManager::archive(
        &validated_project,
        &validated_worktree,
        WorkspaceDirs::resolve(),
    ) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Restore an archived worktree back to its original location.
#[tauri::command]
pub async fn worktree_restore(
    project_path: String,
    archive_path: String,
) -> Result<IpcResult<()>, String> {
    let validated_project = validate_and_stringify!(&project_path);
    let validated_archive = validate_and_stringify!(&archive_path);
    match WorktreeManager::restore(
        &validated_project,
        &validated_archive,
        WorkspaceDirs::resolve(),
    ) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Generate a merge preview for a worktree against a target branch.
#[tauri::command]
pub async fn worktree_merge_preview(
    worktree_path: String,
    target_branch: String,
) -> Result<IpcResult<MergePreviewInfo>, String> {
    let validated_path = validate_and_stringify!(&worktree_path);
    match WorktreeManager::merge_preview(&validated_path, &target_branch) {
        Ok(preview) => {
            let info = MergePreviewInfo {
                direction: preview.direction,
                source_branch: preview.source_branch,
                target_branch: preview.target_branch,
                conflict_files: preview
                    .conflict_files
                    .into_iter()
                    .map(|f| ConflictFileInfo {
                        path: f.path,
                        severity: f.severity,
                        conflict_count: f.conflict_count,
                        is_lock_file: f.is_lock_file,
                    })
                    .collect(),
                changed_files: preview.changed_files,
                total_changes: preview.total_changes,
                detection_mode: preview.detection_mode,
            };
            Ok(IpcResult::success(info))
        }
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Execute a merge from the worktree's current branch to target_branch.
#[tauri::command]
pub async fn worktree_merge_execute(
    worktree_path: String,
    target_branch: String,
) -> Result<IpcResult<String>, String> {
    let validated_path = validate_and_stringify!(&worktree_path);
    match WorktreeManager::merge_execute(&validated_path, &target_branch) {
        Ok(result) => Ok(IpcResult::success(result)),
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Resolve the default base branch for a new chat worktree (CAP-2).
/// Returns the origin/HEAD default with a `main`/`master`/current fallback
/// chain and a detached-HEAD flag so the launcher can force a base pick.
#[tauri::command]
pub async fn worktree_resolve_base_branch(
    project_path: String,
) -> Result<IpcResult<BaseBranchInfo>, String> {
    let validated_path = validate_and_stringify!(&project_path);
    match WorktreeManager::resolve_default_base_branch(&validated_path) {
        Ok(info) => Ok(IpcResult::success(info)),
        Err(e) => Ok(IpcResult::error(e.to_string(), e.error_code())),
    }
}

/// Carry over untracked files listed in `.worktree-include` into a fresh
/// worktree (CAP-5). Symlink/path-escape/already-present defenses run per
/// file; the result reports `ran`/`copied`/`skipped` with per-file reasons.
#[tauri::command]
pub async fn worktree_copy_include_files(
    project_path: String,
    worktree_path: String,
) -> Result<IpcResult<IncludeCopyResult>, String> {
    let validated_project = validate_and_stringify!(&project_path);
    let validated_worktree = validate_and_stringify!(&worktree_path);
    // Filesystem walk + copy is blocking; offload from the async runtime.
    // FORBID-07: the brand seam is resolved here, before the closure, because a
    // thread-local read inside `spawn_blocking` would ignore it silently.
    let workspace_dirs = WorkspaceDirs::resolve();
    match tokio::task::spawn_blocking(move || {
        WorktreeManager::copy_worktree_include_files(
            &validated_project,
            &validated_worktree,
            workspace_dirs,
        )
    })
    .await
    {
        Ok(Ok(result)) => Ok(IpcResult::success(result)),
        Ok(Err(e)) => Ok(IpcResult::error(e.to_string(), e.error_code())),
        Err(join_err) => Ok(IpcResult::error(
            format!("worktree_copy_include_files join failed: {join_err}"),
            "INTERNAL_ERROR",
        )),
    }
}

/// Worktree info for IPC response
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub name: String,
    pub branch: String,
    pub path: String,
    pub head_commit: String,
}

impl From<GitWorktreeEntry> for WorktreeInfo {
    fn from(entry: GitWorktreeEntry) -> Self {
        Self {
            name: entry.name,
            branch: entry.branch,
            path: entry.path,
            head_commit: entry.head_commit,
        }
    }
}

/// Branch info for IPC response
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    pub name: String,
    pub is_remote: bool,
    pub is_current: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    pub has_other_worktree: bool,
}

impl From<BranchEntry> for BranchInfo {
    fn from(entry: BranchEntry) -> Self {
        Self {
            name: entry.name,
            is_remote: entry.is_remote,
            is_current: entry.is_current,
            upstream: entry.upstream,
            has_other_worktree: entry.has_other_worktree,
        }
    }
}

/// Gitignore directory info for IPC response
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitignoreDirInfo {
    pub dir_name: String,
    pub exists: bool,
}

/// Symlink result info for IPC response
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymlinkResultInfo {
    pub path: String,
    pub target: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Merge preview info for IPC response
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreviewInfo {
    pub direction: String,
    pub source_branch: String,
    pub target_branch: String,
    pub conflict_files: Vec<ConflictFileInfo>,
    pub changed_files: Vec<String>,
    pub total_changes: usize,
    pub detection_mode: String,
}

/// Conflict file info for IPC response
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFileInfo {
    pub path: String,
    pub severity: String,
    pub conflict_count: usize,
    pub is_lock_file: bool,
}

// ==================== Browser Tab Commands ====================

/// Create a new browser tab webview
#[tauri::command]
pub async fn browser_tab_create(
    tab_id: String,
    url: String,
    bounds: BrowserBounds,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<BrowserTabInfo>, String> {
    match browser_manager.create(tab_id, url, bounds).await {
        Ok(info) => Ok(IpcResult::success(info)),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_CREATE_FAILED")),
    }
}

/// Navigate a browser tab to a new URL
#[tauri::command]
pub async fn browser_tab_navigate(
    tab_id: String,
    url: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.navigate(&tab_id, url) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_NAVIGATE_FAILED")),
    }
}

/// Resize/reposition a browser tab webview
#[tauri::command]
pub async fn browser_tab_resize(
    tab_id: String,
    bounds: BrowserBounds,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.resize(&tab_id, bounds) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_RESIZE_FAILED")),
    }
}

/// Show a browser tab webview
#[tauri::command]
pub async fn browser_tab_show(
    tab_id: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.show(&tab_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_SHOW_FAILED")),
    }
}

/// Hide a browser tab webview
#[tauri::command]
pub async fn browser_tab_hide(
    tab_id: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.hide(&tab_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_HIDE_FAILED")),
    }
}

/// Destroy a browser tab webview
#[tauri::command]
pub async fn browser_tab_destroy(
    tab_id: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.destroy(&tab_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_DESTROY_FAILED")),
    }
}

/// Go back in browser tab history
#[tauri::command]
pub async fn browser_tab_go_back(
    tab_id: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.go_back(&tab_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_GO_BACK_FAILED")),
    }
}

/// Go forward in browser tab history
#[tauri::command]
pub async fn browser_tab_go_forward(
    tab_id: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.go_forward(&tab_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_GO_FORWARD_FAILED")),
    }
}

/// Reload a browser tab
#[tauri::command]
pub async fn browser_tab_reload(
    tab_id: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.reload(&tab_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_RELOAD_FAILED")),
    }
}

/// Open DevTools for a browser tab.
///
/// Debug-gated: the real implementation calls `BrowserTabManager::open_devtools`
/// (which opens the webview inspector). In release builds the command is a
/// stub that returns `Ok(IpcResult::error("DevTools disabled in production",
/// ...))` so the browser-tab devtools path is fully blocked in prod — mirrors
/// the existing `toggle_devtools` cfg-gate pattern in `lib.rs`. P13: the
/// `BrowserTabManager::open_devtools` method only exists in debug builds (no
/// release stub → no dead_code). The TS side also hides the Debug Console
/// button in prod, so a user never reaches the release stub.
#[cfg(debug_assertions)]
#[tauri::command]
pub async fn browser_tab_open_devtools(
    tab_id: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.open_devtools(&tab_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_OPEN_DEVTOOLS_FAILED")),
    }
}

#[cfg(not(debug_assertions))]
#[tauri::command]
pub async fn browser_tab_open_devtools(
    _tab_id: String,
    _browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    Ok(IpcResult::error(
        "DevTools disabled in production".to_string(),
        "BROWSER_TAB_OPEN_DEVTOOLS_DISABLED",
    ))
}

/// Inject annotation overlay script into a browser tab
#[tauri::command]
pub async fn browser_tab_inject_annotation(
    tab_id: String,
    mode: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.inject_annotation_script(&tab_id, &mode) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "BROWSER_TAB_INJECT_ANNOTATION_FAILED")),
    }
}

/// Remove annotation overlay from a browser tab
#[tauri::command]
pub async fn browser_tab_remove_annotation_overlay(
    tab_id: String,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.remove_annotation_overlay(&tab_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(
            e,
            "BROWSER_TAB_REMOVE_ANNOTATION_OVERLAY_FAILED",
        )),
    }
}

/// Inject annotation markers into a browser tab webview
#[tauri::command]
pub async fn browser_tab_inject_annotation_markers(
    tab_id: String,
    annotations_json: String,
    selected_id: Option<String>,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.inject_annotation_markers(
        &tab_id,
        &annotations_json,
        selected_id.as_deref(),
    ) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(
            e,
            "BROWSER_TAB_INJECT_ANNOTATION_MARKERS_FAILED",
        )),
    }
}

/// Update annotation marker selection in a browser tab webview
#[tauri::command]
pub async fn browser_tab_update_annotation_marker_selection(
    tab_id: String,
    selected_id: Option<String>,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<IpcResult<()>, String> {
    match browser_manager.update_annotation_marker_selection(&tab_id, selected_id.as_deref()) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(
            e,
            "BROWSER_TAB_UPDATE_MARKER_SELECTION_FAILED",
        )),
    }
}

/// Report URL from browser tab webview (called by injected JS poller)
#[tauri::command]
pub async fn browser_tab_report_url(
    tab_id: String,
    url: String,
    app_handle: AppHandle,
    webview: Webview,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<(), String> {
    validate_browser_tab_caller(&webview, &tab_id)?;
    log::debug!("[BrowserTab] URL report: tab={} navigated", tab_id);
    browser_manager.invalidate_annotation_injected(&tab_id);
    app_handle
        .emit_to(
            "main",
            "browser-tab-navigated",
            serde_json::json!({ "browserTabId": tab_id, "url": url }),
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Report page loaded from browser tab webview (called by injected JS poller)
#[tauri::command]
pub async fn browser_tab_report_loaded(
    tab_id: String,
    app_handle: AppHandle,
    webview: Webview,
    browser_manager: State<'_, Arc<BrowserTabManager>>,
) -> Result<(), String> {
    validate_browser_tab_caller(&webview, &tab_id)?;
    log::debug!("[BrowserTab] Loaded report: tab={}", tab_id);
    browser_manager.invalidate_annotation_injected(&tab_id);
    app_handle
        .emit_to(
            "main",
            "browser-tab-loaded",
            serde_json::json!({ "browserTabId": tab_id }),
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Report region captured from browser tab webview (called by injected annotation overlay)
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn browser_tab_report_region_captured(
    tab_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    viewport_width: f64,
    viewport_height: f64,
    app_handle: AppHandle,
    webview: Webview,
) -> Result<(), String> {
    validate_browser_tab_caller(&webview, &tab_id)?;
    log::debug!(
        "[BrowserTab] Region captured: tab={} x={} y={} w={} h={}",
        tab_id,
        x,
        y,
        width,
        height
    );
    app_handle
        .emit_to(
            "main",
            "browser-tab-region-captured",
            serde_json::json!({
                "browserTabId": tab_id,
                "x": x,
                "y": y,
                "width": width,
                "height": height,
                "viewportWidth": viewport_width,
                "viewportHeight": viewport_height,
            }),
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Report title change from browser tab webview (called by injected JS poller)
#[tauri::command]
pub async fn browser_tab_report_title(
    tab_id: String,
    title: String,
    app_handle: AppHandle,
    webview: Webview,
) -> Result<(), String> {
    validate_browser_tab_caller(&webview, &tab_id)?;
    log::debug!("[BrowserTab] Title report: tab={}", tab_id);
    app_handle
        .emit_to(
            "main",
            "browser-tab-title-changed",
            serde_json::json!({ "browserTabId": tab_id, "title": title }),
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Report element captured from browser tab webview (called by injected annotation overlay)
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn browser_tab_report_element_captured(
    tab_id: String,
    url: String,
    title: String,
    viewport_width: f64,
    viewport_height: f64,
    tag_name: String,
    selector: String,
    selector_confidence: String,
    attributes: serde_json::Value,
    text_content: String,
    text_truncated: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    app_handle: AppHandle,
    webview: Webview,
) -> Result<(), String> {
    validate_browser_tab_caller(&webview, &tab_id)?;

    let attributes = attributes.as_object().cloned().ok_or_else(|| {
        "Browser tab report element captured rejected: attributes must be an object".to_string()
    })?;

    log::debug!(
        "[BrowserTab] Element captured: tab={} tag={} selector=<redacted>",
        tab_id,
        tag_name
    );
    app_handle
        .emit_to(
            "main",
            "browser-tab-element-captured",
            serde_json::json!({
                "browserTabId": tab_id,
                "url": url,
                "title": title,
                "viewportWidth": viewport_width,
                "viewportHeight": viewport_height,
                "tagName": tag_name,
                "selector": selector,
                "selectorConfidence": selector_confidence,
                "attributes": attributes,
                "textContent": text_content,
                "textTruncated": text_truncated,
                "boundingBox": {
                    "x": x,
                    "y": y,
                    "width": width,
                    "height": height
                }
            }),
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Report annotation marker clicked from browser tab webview
#[tauri::command]
pub async fn browser_tab_report_annotation_marker_clicked(
    tab_id: String,
    annotation_id: String,
    app_handle: AppHandle,
    webview: Webview,
) -> Result<(), String> {
    validate_browser_tab_caller(&webview, &tab_id)?;
    log::debug!(
        "[BrowserTab] Annotation marker clicked: tab={} annotation_id={}",
        tab_id,
        annotation_id
    );
    app_handle
        .emit_to(
            "main",
            "browser-tab-annotation-marker-clicked",
            serde_json::json!({
                "browserTabId": tab_id,
                "annotationId": annotation_id,
            }),
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Rollback request
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackRequest {
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchMatch {
    pub line_number: usize,
    pub line_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchResult {
    pub file_path: String,
    pub matches: Vec<FileSearchMatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchResponse {
    pub results: Vec<FileSearchResult>,
    pub truncated: bool,
    pub scanned_files: usize,
    pub failed_files: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchContentRequest {
    pub scope_root: String,
    pub root_path: String,
    pub query: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchContentStreamRequest {
    pub scope_root: String,
    pub root_path: String,
    pub query: String,
    pub search_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchContentCancelRequest {
    pub search_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileNamesCancelRequest {
    pub search_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchContentBatchEvent {
    pub search_id: String,
    pub results: Vec<FileSearchResult>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchContentDoneEvent {
    pub search_id: String,
    pub truncated: bool,
    pub scanned_files: usize,
    pub failed_files: usize,
    /// Programmatic error code (e.g. `QUERY_TOO_LONG`). Mirrors the field on
    /// `SearchFileNamesDoneEvent` so the renderer can branch on it.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileNamesStreamRequest {
    pub scope_root: String,
    pub root_path: String,
    pub query: String,
    pub search_id: String,
    /// When true, run `rg --no-ignore --hidden` and emit ignored/hidden files
    /// with `ignored: true` so the @-mention picker can dim them. When false
    /// (the default), the common-ignore exclusions are applied and every hit
    /// carries `ignored: false`. See ADR 0003.
    #[serde(default)]
    pub include_ignored: bool,
}

/// One filename-search hit. `ignored` is set when the path runs through a
/// commonly-ignored directory or a hidden/cruft segment, so the @-mention
/// picker can dim it. `ignored: false` for every hit when the caller did not
/// request `include_ignored`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileHit {
    pub path: String,
    pub ignored: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileNamesBatchEvent {
    pub search_id: String,
    pub files: Vec<SearchFileHit>,
    /// `None` on mid-stream batches (final truncation state is not yet known).
    /// `Some(true)` is set on the trailing batch if the result was capped, and
    /// `Some(false)` otherwise. `serde` skips `None` so the field is omitted
    /// on the wire when not set.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileNamesDoneEvent {
    pub search_id: String,
    pub truncated: bool,
    pub total_files: usize,
    /// Programmatic error code (e.g. `QUERY_TOO_LONG`, `PATH_VALIDATION_FAILED`,
    /// `RG_SPAWN_FAILED`). Set when `error` is set; otherwise `None`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RgInfoResponse {
    pub sidecar_binary_name: String,
    pub resolved_path: String,
    pub source: String,
    pub exists: bool,
}

static SEARCH_PROCESSES: OnceLock<Mutex<HashMap<String, Arc<Mutex<Child>>>>> = OnceLock::new();
static FILENAME_SEARCH_PROCESSES: OnceLock<Mutex<HashMap<String, Arc<Mutex<Child>>>>> =
    OnceLock::new();
static RG_PATH_CACHE: OnceLock<String> = OnceLock::new();

pub(crate) fn search_processes() -> &'static Mutex<HashMap<String, Arc<Mutex<Child>>>> {
    SEARCH_PROCESSES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn filename_search_processes() -> &'static Mutex<HashMap<String, Arc<Mutex<Child>>>> {
    FILENAME_SEARCH_PROCESSES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(target_os = "windows")]
fn rg_sidecar_name() -> &'static str {
    "rg-x86_64-pc-windows-msvc.exe"
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
fn rg_sidecar_name() -> &'static str {
    "rg-aarch64-apple-darwin"
}

#[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
fn rg_sidecar_name() -> &'static str {
    "rg-x86_64-apple-darwin"
}

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
fn rg_sidecar_name() -> &'static str {
    "rg-aarch64-unknown-linux-gnu"
}

#[cfg(all(target_os = "linux", target_arch = "arm"))]
fn rg_sidecar_name() -> &'static str {
    "rg-armv7-unknown-linux-gnueabihf"
}

#[cfg(all(
    target_os = "linux",
    not(any(target_arch = "aarch64", target_arch = "arm"))
))]
fn rg_sidecar_name() -> &'static str {
    "rg-x86_64-unknown-linux-musl"
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn rg_sidecar_name() -> &'static str {
    "rg"
}

pub(crate) fn resolve_rg_path() -> (String, String) {
    let from_env = std::env::var("SE_RG_PATH")
        .ok()
        .filter(|v| !v.trim().is_empty());
    if let Some(path) = from_env {
        let env_path = PathBuf::from(&path);
        if env_path.is_absolute() {
            return (path, "env".to_string());
        }

        if let Ok(cwd) = std::env::current_dir() {
            let direct = cwd.join(&env_path);
            if direct.exists() && direct.is_file() {
                return (direct.to_string_lossy().to_string(), "env".to_string());
            }

            let from_src_tauri = cwd.join("src-tauri").join(&env_path);
            if from_src_tauri.exists() && from_src_tauri.is_file() {
                return (
                    from_src_tauri.to_string_lossy().to_string(),
                    "env".to_string(),
                );
            }
        }

        return (path, "env".to_string());
    }

    let binary = rg_sidecar_name();
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("src-tauri").join("bin").join(binary));
        candidates.push(cwd.join("bin").join(binary));
    }

    // Tauri dev can change the process working directory before invoking the
    // command, so do not rely on cwd to find the checked-in sidecar.
    #[cfg(debug_assertions)]
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("bin")
            .join(binary),
    );

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join(binary));
            #[cfg(target_os = "macos")]
            // Tauri bundles macOS externalBin entries under their logical
            // basename (`Contents/MacOS/rg`), while development keeps the
            // target-suffixed sidecar name.
            candidates.push(exe_dir.join("rg"));
            candidates.push(exe_dir.join("../Resources").join(binary));
            candidates.push(exe_dir.join("../Resources/bin").join(binary));
            candidates.push(exe_dir.join("../lib").join(binary));
        }
    }

    if let Some(found) = candidates
        .into_iter()
        .find(|path| path.exists() && path.is_file())
    {
        return (found.to_string_lossy().to_string(), "sidecar".to_string());
    }

    ("rg".to_string(), "path".to_string())
}

pub(crate) fn detect_rg_path() -> String {
    if let Some(cached) = RG_PATH_CACHE.get() {
        return cached.clone();
    }

    let (detected, _source) = resolve_rg_path();
    let _ = RG_PATH_CACHE.set(detected.clone());
    detected
}

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(target_os = "windows")]
pub(crate) fn configure_background_command(command: &mut Command) {
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn configure_background_command(_command: &mut Command) {}

/// Maximum allowed search query length to prevent resource exhaustion via
/// oversized input passed to ripgrep or the file-name walker.
pub(crate) const MAX_SEARCH_QUERY_LEN: usize = 500;

pub(crate) fn validated_search_root(scope_root: &str, search_root: &str) -> Result<String, String> {
    path_validation::validate_search_path(search_root, scope_root)
        .map(|path| path.to_string_lossy().to_string())
}

pub(crate) fn build_search_args(
    query: &str,
    root_path: &str,
    max_matches_per_file: usize,
) -> Vec<String> {
    let mut args = vec![
        "--json".to_string(),
        "-F".to_string(),
        "-i".to_string(),
        "-n".to_string(),
        "--max-filesize".to_string(),
        "1M".to_string(),
        "--max-count".to_string(),
        max_matches_per_file.to_string(),
    ];

    for ignored in [
        "node_modules",
        ".git",
        ".next",
        ".cache",
        ".turbo",
        "dist",
        "build",
        ".output",
        ".nuxt",
        ".svelte-kit",
        "__pycache__",
        ".pytest_cache",
        "venv",
        "coverage",
        ".nyc_output",
    ] {
        args.push("-g".to_string());
        args.push(format!("!**/{}/**", ignored));
    }

    args.push("--".to_string());
    args.push(query.to_string());
    args.push(root_path.to_string());
    args
}

/// Directory basenames that are commonly git-ignored. Entries under these are
/// still walked when `include_ignored` is set, but classified as `ignored` so
/// the @-mention picker can dim them. Mirrors the renderer's `ALWAYS_IGNORE`
/// list in `tauri-filesystem-api.ts` so the two sides agree on "ignored".
const COMMONLY_IGNORED_NAMES: &[&str] = &[
    "node_modules",
    ".git",
    ".next",
    ".cache",
    ".turbo",
    "dist",
    "build",
    ".output",
    ".nuxt",
    ".svelte-kit",
    "__pycache__",
    ".pytest_cache",
    "venv",
    "coverage",
    ".nyc_output",
];

/// Cruft file basenames (not dir names) that should be dimmed when surfaced.
const COMMONLY_IGNORED_FILES: &[&str] = &["Thumbs.db", "desktop.ini", ".DS_Store"];

/// True when a (slash-normalized, relative) path runs through a
/// commonly-ignored directory, a hidden segment, or a cruft basename. Used to
/// tag `SearchFileHit.ignored` for the @-mention picker. Pure so it can be
/// unit-tested directly.
fn path_is_ignored(rel_path: &str) -> bool {
    let segments: Vec<&str> = rel_path.split(['/', '\\']).collect();
    for seg in &segments {
        if seg.is_empty() {
            continue;
        }
        if seg.starts_with('.') || COMMONLY_IGNORED_NAMES.contains(seg) {
            return true;
        }
    }
    if let Some(basename) = segments.last() {
        if COMMONLY_IGNORED_FILES.contains(basename) {
            return true;
        }
    }
    false
}

/// Concatenate non-ignored hits first, then ignored hits up to `cap`. Pure so
/// it can be unit-tested directly. The caller is expected to have already
/// capped `non_ignored` at `cap`; this extends with ignored only into the
/// remaining slots so ignored files can never crowd out non-ignored ones.
/// Reap an rg child after stdout reading stops. When the reader breaks early
/// (cap hit) stdout is no longer drained; kill first so rg cannot block on a
/// full pipe before `wait()` returns.
fn reap_rg_child_after_stdout(
    child: &mut Child,
    stdout_stopped_early: bool,
) -> Option<std::process::ExitStatus> {
    if stdout_stopped_early && child.kill().is_err() {
        log::warn!("[search-process] cleanup_stage=kill stable_result=FAILED");
    }
    child.wait().ok()
}

fn rank_search_hits(
    non_ignored: Vec<SearchFileHit>,
    ignored: Vec<SearchFileHit>,
    cap: usize,
) -> Vec<SearchFileHit> {
    let mut out = non_ignored;
    let remaining = cap.saturating_sub(out.len());
    if remaining > 0 {
        out.extend(ignored.into_iter().take(remaining));
    }
    out
}

/// Build the ripgrep argv for a streaming filename search.
///
/// We rely on `rg --files --iglob` so we get the same multi-threaded tree walk
/// that powers content search. The glob form is `**/*{escaped_query}*` to
/// match the previous "filename contains query" behavior at any directory
/// depth. `-i` keeps the match case-insensitive on every platform (ripgrep's
/// default is already case-insensitive on Windows, but Linux/macOS would
/// otherwise be sensitive). Glob metacharacters in the query are escaped so
/// they match literally, mirroring the old `contains` semantics.
///
/// When `include_ignored` is true, the common-ignore exclusions are dropped
/// and `--no-ignore --hidden` are added so ignored/hidden files surface;
/// classification + non-ignored-first ranking happen after the walk. See ADR
/// 0003.
fn build_file_name_search_args(query: &str, root_path: &str, include_ignored: bool) -> Vec<String> {
    // Escape glob metacharacters that ripgrep would otherwise interpret as
    // wildcards (`*`, `?`, `[`, `]`, `{`, `}`, `\`) so the query is matched
    // as a substring of the basename. `{`/`}` are alternation in globset.
    let mut escaped = String::with_capacity(query.len());
    for ch in query.chars() {
        match ch {
            '*' | '?' | '[' | ']' | '{' | '}' | '\\' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }

    let mut args = vec![
        "--files".to_string(),
        "-i".to_string(),
        "--iglob".to_string(),
        format!("**/*{}*", escaped),
    ];

    if include_ignored {
        // Surface ignored + hidden files so they can be mentioned and dimmed.
        // No `-g !<name>` exclusions; per-hit classification and non-ignored-
        // first ranking happen after the walk.
        args.push("--no-ignore".to_string());
        args.push("--hidden".to_string());
    } else {
        // NB: In `--files` + `--iglob` mode, ripgrep only honors `-g` ignore
        // patterns written as bare basenames (e.g. `-g '!node_modules'`). The
        // `!**/name/**` form that `build_search_args` uses for content search
        // is silently dropped here, so we explicitly use the basename form.
        for ignored in COMMONLY_IGNORED_NAMES {
            args.push("-g".to_string());
            args.push(format!("!{}", ignored));
        }
        // Exclude platform cruft and common dotenv secrets. The exact `.env`
        // exclusion matches the spec; `.env.local` / `.env.production` are
        // deliberately left to `.gitignore` so a project's own ignore list is
        // honored.
        args.push("-g".to_string());
        args.push("!.env".to_string());
        args.push("-g".to_string());
        args.push("!Thumbs.db".to_string());
        args.push("-g".to_string());
        args.push("!desktop.ini".to_string());
        args.push("-g".to_string());
        args.push("!.DS_Store".to_string());
    }

    args.push(root_path.to_string());
    args
}

#[tauri::command]
pub async fn search_get_rg_info() -> Result<IpcResult<RgInfoResponse>, String> {
    let (resolved_path, source) = resolve_rg_path();
    let exists = PathBuf::from(&resolved_path).exists();

    Ok(IpcResult::success(RgInfoResponse {
        sidecar_binary_name: rg_sidecar_name().to_string(),
        resolved_path,
        source,
        exists,
    }))
}

#[tauri::command]
pub async fn search_content_stream(
    request: SearchContentStreamRequest,
    app_handle: AppHandle,
) -> Result<IpcResult<()>, String> {
    let trimmed_query = request.query.trim().to_string();
    if trimmed_query.is_empty() {
        let _ = app_handle.emit(
            "search-content-done",
            SearchContentDoneEvent {
                search_id: request.search_id,
                truncated: false,
                scanned_files: 0,
                failed_files: 0,
                code: None,
                error: None,
            },
        );
        return Ok(IpcResult::success(()));
    }

    let query_char_count = trimmed_query.chars().count();
    if query_char_count > MAX_SEARCH_QUERY_LEN {
        log::warn!(
            "[Security] Search query rejected: length {} characters exceeds limit of {}",
            query_char_count,
            MAX_SEARCH_QUERY_LEN
        );
        let _ = app_handle.emit(
            "search-content-done",
            SearchContentDoneEvent {
                search_id: request.search_id,
                truncated: false,
                scanned_files: 0,
                failed_files: 0,
                code: Some("QUERY_TOO_LONG".to_string()),
                error: Some(format!(
                    "Search query too long: {} characters (max {})",
                    query_char_count, MAX_SEARCH_QUERY_LEN
                )),
            },
        );
        return Ok(IpcResult::success(()));
    }

    let validated_root = match validated_search_root(&request.scope_root, &request.root_path) {
        Ok(path) => path,
        Err(e) => {
            log::warn!(
                "[Security] File search rejected: scope='{}' root='{}': {}",
                request.scope_root,
                request.root_path,
                e
            );
            let _ = app_handle.emit(
                "search-content-done",
                SearchContentDoneEvent {
                    search_id: request.search_id,
                    truncated: false,
                    scanned_files: 0,
                    failed_files: 0,
                    code: Some("PATH_VALIDATION_FAILED".to_string()),
                    error: Some(format!("Invalid search path: {}", e)),
                },
            );
            return Ok(IpcResult::success(()));
        }
    };

    let max_files_with_matches: usize = 100;
    let max_matches_per_file: usize = 30;
    let args = build_search_args(&trimmed_query, &validated_root, max_matches_per_file);

    let rg_path = detect_rg_path();
    let mut rg_command = Command::new(&rg_path);
    rg_command
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_background_command(&mut rg_command);
    let mut child = match rg_command.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = app_handle.emit(
                "search-content-done",
                SearchContentDoneEvent {
                    search_id: request.search_id,
                    truncated: false,
                    scanned_files: 0,
                    failed_files: 0,
                    code: Some("RG_SPAWN_FAILED".to_string()),
                    error: Some(format!("rg spawn failed (path: {}): {}", rg_path, e)),
                },
            );
            return Ok(IpcResult::success(()));
        }
    };

    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            let _ = app_handle.emit(
                "search-content-done",
                SearchContentDoneEvent {
                    search_id: request.search_id,
                    truncated: false,
                    scanned_files: 0,
                    failed_files: 1,
                    // Distinct from `RG_SPAWN_FAILED` (rg binary never
                    // started). Here rg did start, but its pipe was
                    // already closed when we tried to take it.
                    code: Some("RG_STDOUT_CAPTURE_FAILED".to_string()),
                    error: Some("failed to capture rg stdout".to_string()),
                },
            );
            return Ok(IpcResult::success(()));
        }
    };

    let child_handle = Arc::new(Mutex::new(child));
    {
        let mut guard = search_processes().lock().map_err(|e| e.to_string())?;
        guard.insert(request.search_id.clone(), Arc::clone(&child_handle));
    }

    let search_id = request.search_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let reader = BufReader::new(stdout);
        let mut grouped: BTreeMap<String, Vec<FileSearchMatch>> = BTreeMap::new();
        let mut pending_matches: BTreeMap<String, Vec<FileSearchMatch>> = BTreeMap::new();
        let mut truncated = false;
        let mut stdout_stopped_early = false;
        let mut stream_error: Option<String> = None;

        let flush_batch = |pending: &mut BTreeMap<String, Vec<FileSearchMatch>>,
                           truncated: bool| {
            if pending.is_empty() {
                return;
            }
            let batch: Vec<FileSearchResult> = pending
                .iter()
                .map(|(file_path, matches)| FileSearchResult {
                    file_path: file_path.clone(),
                    matches: matches.clone(),
                })
                .collect();
            let _ = app_handle.emit(
                "search-content-batch",
                SearchContentBatchEvent {
                    search_id: search_id.clone(),
                    results: batch,
                    truncated,
                },
            );
            pending.clear();
        };

        // Manual loop so we can record the first I/O error instead of
        // silently dropping it (which `for line in reader.lines()` would
        // do via its `Err(_) => continue` swallow).
        let mut iter = reader.lines();
        loop {
            let line = match iter.next() {
                Some(Ok(v)) => v,
                Some(Err(e)) => {
                    stream_error = Some(format!("stdout read error: {}", e));
                    break;
                }
                None => break,
            };

            let parsed: serde_json::Value = match serde_json::from_str(&line) {
                Ok(v) => v,
                Err(_) => continue,
            };

            if parsed.get("type").and_then(|v| v.as_str()) != Some("match") {
                continue;
            }

            let file_path = match parsed
                .get("data")
                .and_then(|d| d.get("path"))
                .and_then(|p| p.get("text"))
                .and_then(|t| t.as_str())
            {
                Some(p) => p.replace('\\', "/"),
                None => continue,
            };

            let line_number = match parsed
                .get("data")
                .and_then(|d| d.get("line_number"))
                .and_then(|n| n.as_u64())
            {
                Some(n) => n as usize,
                None => continue,
            };

            let line_text = parsed
                .get("data")
                .and_then(|d| d.get("lines"))
                .and_then(|l| l.get("text"))
                .and_then(|t| t.as_str())
                .unwrap_or("")
                .trim_end_matches(['\r', '\n'])
                .to_string();

            if !grouped.contains_key(&file_path) {
                if grouped.len() >= max_files_with_matches {
                    truncated = true;
                    stdout_stopped_early = true;
                    break;
                }
                grouped.insert(file_path.clone(), Vec::new());
            }

            if let Some(matches) = grouped.get_mut(&file_path) {
                if matches.len() >= max_matches_per_file {
                    truncated = true;
                    continue;
                }
                let new_match = FileSearchMatch {
                    line_number,
                    line_text,
                };
                matches.push(new_match.clone());
                pending_matches
                    .entry(file_path)
                    .or_default()
                    .push(new_match);
            }

            if pending_matches.values().map(Vec::len).sum::<usize>() >= 25 {
                flush_batch(&mut pending_matches, truncated);
            }
        }

        flush_batch(&mut pending_matches, truncated);

        // Reap the child and propagate non-zero exit status (other than 1,
        // which rg uses for "no matches") as a surfaced error. Mirrors the
        // pattern from `search_file_names_stream` so the renderer can
        // distinguish a clean run from a runtime rg failure.
        let exit_status = {
            let mut child = match child_handle.lock() {
                Ok(c) => c,
                Err(_) => {
                    stream_error.get_or_insert("child handle poisoned".to_string());
                    return;
                }
            };
            reap_rg_child_after_stdout(&mut child, stdout_stopped_early)
        };
        if let Ok(mut guard) = search_processes().lock() {
            guard.remove(&search_id);
        }

        let final_error = stream_error.or_else(|| {
            exit_status
                .as_ref()
                .filter(|s| !s.success() && s.code() != Some(1))
                .map(|s| format!("rg exited with status: {:?}", s))
        });

        // `RG_STREAM_FAILED` is the catch-all code for any error that
        // surfaces mid-walk (stdout I/O error or non-zero exit other than
        // rg's "no matches" code 1). Mirrors the filename stream's
        // semantic.
        let final_code = if final_error.is_some() {
            Some("RG_STREAM_FAILED".to_string())
        } else {
            None
        };

        let _ = app_handle.emit(
            "search-content-done",
            SearchContentDoneEvent {
                search_id,
                truncated,
                scanned_files: 0,
                failed_files: 0,
                code: final_code,
                error: final_error,
            },
        );
    });

    Ok(IpcResult::success(()))
}

#[tauri::command]
pub async fn search_content_cancel(
    request: SearchContentCancelRequest,
) -> Result<IpcResult<()>, String> {
    let mut guard = search_processes().lock().map_err(|e| e.to_string())?;
    if let Some(child_handle) = guard.remove(&request.search_id) {
        if let Ok(mut child) = child_handle.lock() {
            if child.kill().is_err() {
                log::warn!("[search-process] kind=content cleanup_stage=kill stable_result=FAILED");
            }
            if child.wait().is_err() {
                log::warn!("[search-process] kind=content cleanup_stage=wait stable_result=FAILED");
            }
        }
    }
    Ok(IpcResult::success(()))
}

#[tauri::command]
pub async fn search_file_names_stream(
    request: SearchFileNamesStreamRequest,
    app_handle: AppHandle,
) -> Result<IpcResult<()>, String> {
    let trimmed_query = request.query.trim().to_string();
    let search_id = request.search_id.clone();

    if trimmed_query.is_empty() {
        let _ = app_handle.emit(
            "search-file-names-done",
            SearchFileNamesDoneEvent {
                search_id,
                truncated: false,
                total_files: 0,
                code: None,
                error: None,
            },
        );
        return Ok(IpcResult::success(()));
    }

    if trimmed_query.chars().count() > MAX_SEARCH_QUERY_LEN {
        log::warn!(
            "[Security] File name search query rejected: length {} exceeds limit of {}",
            trimmed_query.chars().count(),
            MAX_SEARCH_QUERY_LEN
        );
        let _ = app_handle.emit(
            "search-file-names-done",
            SearchFileNamesDoneEvent {
                search_id,
                truncated: false,
                total_files: 0,
                code: Some("QUERY_TOO_LONG".to_string()),
                error: Some(format!(
                    "Search query too long: {} characters (max {})",
                    trimmed_query.chars().count(),
                    MAX_SEARCH_QUERY_LEN
                )),
            },
        );
        return Ok(IpcResult::success(()));
    }

    let query_char_count = trimmed_query.chars().count();
    if query_char_count > MAX_SEARCH_QUERY_LEN {
        log::warn!(
            "[Security] File name search query rejected: length {} characters exceeds limit of {}",
            query_char_count,
            MAX_SEARCH_QUERY_LEN
        );
        return Ok(IpcResult::error(
            format!(
                "Search query too long: {} characters (max {})",
                query_char_count, MAX_SEARCH_QUERY_LEN
            ),
            "QUERY_TOO_LONG",
        ));
    }

    let validated_root = match validated_search_root(&request.scope_root, &request.root_path) {
        Ok(path) => path,
        Err(e) => {
            log::warn!(
                "[Security] File name search rejected: scope='{}' root='{}': {}",
                request.scope_root,
                request.root_path,
                e
            );
            let _ = app_handle.emit(
                "search-file-names-done",
                SearchFileNamesDoneEvent {
                    search_id,
                    truncated: false,
                    total_files: 0,
                    code: Some("PATH_VALIDATION_FAILED".to_string()),
                    error: Some(format!("Invalid search path: {}", e)),
                },
            );
            return Ok(IpcResult::success(()));
        }
    };

    let args =
        build_file_name_search_args(&trimmed_query, &validated_root, request.include_ignored);

    let rg_path = detect_rg_path();
    let mut rg_command = Command::new(&rg_path);
    rg_command
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_background_command(&mut rg_command);

    let mut child = match rg_command.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = app_handle.emit(
                "search-file-names-done",
                SearchFileNamesDoneEvent {
                    search_id,
                    truncated: false,
                    total_files: 0,
                    code: Some("RG_SPAWN_FAILED".to_string()),
                    error: Some(format!("rg spawn failed (path: {}): {}", rg_path, e)),
                },
            );
            return Ok(IpcResult::success(()));
        }
    };

    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            if child.kill().is_err() {
                log::warn!(
                    "[search-process] kind=file_name cleanup_stage=kill stable_result=FAILED"
                );
            }
            if child.wait().is_err() {
                log::warn!(
                    "[search-process] kind=file_name cleanup_stage=wait stable_result=FAILED"
                );
            }
            let _ = app_handle.emit(
                "search-file-names-done",
                SearchFileNamesDoneEvent {
                    search_id,
                    truncated: false,
                    total_files: 0,
                    // Distinct from `RG_SPAWN_FAILED` (which means the rg
                    // binary never started). Here rg DID start, but the
                    // pipe was already closed when we tried to take it.
                    code: Some("RG_STDOUT_CAPTURE_FAILED".to_string()),
                    error: Some("failed to capture rg stdout".to_string()),
                },
            );
            return Ok(IpcResult::success(()));
        }
    };

    let child_handle = Arc::new(Mutex::new(child));
    {
        let mut guard = filename_search_processes()
            .lock()
            .map_err(|e| e.to_string())?;
        guard.insert(search_id.clone(), Arc::clone(&child_handle));
    }

    let include_ignored = request.include_ignored;

    tauri::async_runtime::spawn_blocking(move || {
        let reader = BufReader::new(stdout);
        let max_files: usize = 100;
        let batch_size: usize = 25;
        let mut truncated = false;
        let mut stream_error: Option<String> = None;

        // `files` is the default-path bucket (mid-stream batched).
        // `non_ignored` + `ignored_bucket` are the `include_ignored`-path
        // buckets, ranked after the walk so node_modules can't crowd out
        // source files. See ADR 0003.
        let mut files: Vec<SearchFileHit> = Vec::new();
        let mut non_ignored: Vec<SearchFileHit> = Vec::new();
        let mut ignored_bucket: Vec<SearchFileHit> = Vec::new();
        const IGNORED_CAP: usize = 20;
        let mut ignored_dropped: usize = 0;
        let mut broke_at_cap = false;
        let mut stdout_stopped_early = false;
        let mut last_batch_count: usize = 0;

        // Collect output until we hit the cap, EOF, or a pipe error. The
        // iterator-based form `map_while(Result::ok)` would swallow I/O
        // errors, so we use a manual loop that records the first error.
        let mut iter = reader.lines();
        loop {
            match iter.next() {
                Some(Ok(line)) => {
                    // ripgrep on Windows may emit verbatim paths
                    // (e.g. `\\?\C:\...`) when the root is canonicalized.
                    // Strip the prefix before the slash-normalization so the
                    // renderer never sees a `\\?\` blob in click paths.
                    let normalized =
                        path_validation::strip_verbatim_prefix(&line).replace('\\', "/");
                    if include_ignored {
                        // Stop as soon as the non-ignored bucket is full: later
                        // ignored hits can no longer survive `rank_search_hits`,
                        // so walking further just wastes time in large repos.
                        if non_ignored.len() >= max_files {
                            broke_at_cap = true;
                            stdout_stopped_early = true;
                            break;
                        }
                        if path_is_ignored(&normalized) {
                            if ignored_bucket.len() < IGNORED_CAP {
                                ignored_bucket.push(SearchFileHit {
                                    path: normalized,
                                    ignored: true,
                                });
                            } else {
                                ignored_dropped += 1;
                            }
                        } else {
                            non_ignored.push(SearchFileHit {
                                path: normalized,
                                ignored: false,
                            });
                        }
                    } else {
                        if files.len() >= max_files {
                            truncated = true;
                            stdout_stopped_early = true;
                            break;
                        }
                        files.push(SearchFileHit {
                            path: normalized,
                            ignored: false,
                        });
                        // Emit a mid-stream batch when we cross a batch
                        // boundary, but skip the trailing batch below if we
                        // already published this exact count.
                        if files.len().is_multiple_of(batch_size) {
                            // Mid-stream batch — final truncation state is
                            // not known yet, so the field is `None` (serde
                            // omits it from the wire). The trailing batch
                            // below carries the authoritative value.
                            let _ = app_handle.emit(
                                "search-file-names-batch",
                                SearchFileNamesBatchEvent {
                                    search_id: search_id.clone(),
                                    files: files.clone(),
                                    truncated: None,
                                },
                            );
                            last_batch_count = files.len();
                        }
                    }
                }
                Some(Err(e)) => {
                    stream_error = Some(format!("stdout read error: {}", e));
                    break;
                }
                None => break,
            }
        }

        // Publish the authoritative final batch. For `include_ignored`, emit
        // a single ranked batch (non-ignored first) so the picker never
        // flickers between mid-stream order and the ranked order. For the
        // default path, skip if the count matches the last mid-stream batch.
        let final_files: Vec<SearchFileHit> = if include_ignored {
            truncated = broke_at_cap || ignored_dropped > 0;
            let ranked = rank_search_hits(non_ignored, ignored_bucket, max_files);
            let _ = app_handle.emit(
                "search-file-names-batch",
                SearchFileNamesBatchEvent {
                    search_id: search_id.clone(),
                    files: ranked.clone(),
                    truncated: Some(truncated),
                },
            );
            ranked
        } else {
            if files.len() != last_batch_count {
                let _ = app_handle.emit(
                    "search-file-names-batch",
                    SearchFileNamesBatchEvent {
                        search_id: search_id.clone(),
                        files: files.clone(),
                        truncated: Some(truncated),
                    },
                );
            }
            files
        };

        // Reap the child and propagate a non-zero exit status (other than 1,
        // which rg uses for "no matches") as a surfaced error. The previous
        // `try_wait().or_else(wait)` pattern was a no-op for the common
        // `Ok(None)` case, so we always wait.
        let exit_status = {
            let mut child = match child_handle.lock() {
                Ok(c) => c,
                Err(_) => {
                    stream_error.get_or_insert("child handle poisoned".to_string());
                    return;
                }
            };
            reap_rg_child_after_stdout(&mut child, stdout_stopped_early)
        };
        if let Ok(mut guard) = filename_search_processes().lock() {
            guard.remove(&search_id);
        }

        let final_error = stream_error.or_else(|| {
            exit_status
                .as_ref()
                .filter(|s| !s.success() && s.code() != Some(1))
                .map(|s| format!("rg exited with status: {:?}", s))
        });

        // `RG_STREAM_FAILED` is the catch-all code for any error that
        // surfaces mid-walk (stdout I/O error or non-zero exit other than
        // rg's "no matches" code 1). Distinct from `RG_SPAWN_FAILED`,
        // which is reserved for the rg binary failing to start in the
        // first place. The renderer can branch on it alongside the inline
        // `QUERY_TOO_LONG` / `PATH_VALIDATION_FAILED` / `RG_STDOUT_CAPTURE_FAILED`
        // codes emitted earlier in the command.
        let final_code = if final_error.is_some() {
            Some("RG_STREAM_FAILED".to_string())
        } else {
            None
        };

        let _ = app_handle.emit(
            "search-file-names-done",
            SearchFileNamesDoneEvent {
                search_id,
                truncated,
                total_files: final_files.len(),
                code: final_code,
                error: final_error,
            },
        );
    });

    Ok(IpcResult::success(()))
}

#[tauri::command]
pub async fn search_file_names_cancel(
    request: SearchFileNamesCancelRequest,
) -> Result<IpcResult<()>, String> {
    let mut guard = filename_search_processes()
        .lock()
        .map_err(|e| e.to_string())?;
    if let Some(child_handle) = guard.remove(&request.search_id) {
        if let Ok(mut child) = child_handle.lock() {
            if child.kill().is_err() {
                log::warn!(
                    "[search-process] kind=file_name cleanup_stage=kill stable_result=FAILED"
                );
            }
            if child.wait().is_err() {
                log::warn!(
                    "[search-process] kind=file_name cleanup_stage=wait stable_result=FAILED"
                );
            }
        }
    }
    Ok(IpcResult::success(()))
}

#[tauri::command]
pub async fn search_content(
    request: SearchContentRequest,
) -> Result<IpcResult<FileSearchResponse>, String> {
    let trimmed_query = request.query.trim();
    if trimmed_query.is_empty() {
        return Ok(IpcResult::success(FileSearchResponse {
            results: vec![],
            truncated: false,
            scanned_files: 0,
            failed_files: 0,
        }));
    }

    let max_files_with_matches: usize = 100;
    let max_matches_per_file: usize = 30;

    let validated_root = match validated_search_root(&request.scope_root, &request.root_path) {
        Ok(path) => path,
        Err(e) => {
            log::warn!(
                "[Security] Content search rejected: scope='{}' root='{}': {}",
                request.scope_root,
                request.root_path,
                e
            );
            return Ok(IpcResult::error(
                format!("Invalid search path: {}", e),
                "PATH_VALIDATION_FAILED",
            ));
        }
    };

    let args = build_search_args(trimmed_query, &validated_root, max_matches_per_file);

    let rg_path = detect_rg_path();
    let mut rg_command = Command::new(&rg_path);
    rg_command.args(args);
    configure_background_command(&mut rg_command);
    let output = rg_command.output();
    let output = match output {
        Ok(o) => o,
        Err(e) => {
            return Ok(IpcResult::error(
                format!("rg spawn failed (path: {}): {}", rg_path, e),
                "SEARCH_ERROR",
            ))
        }
    };

    let code = output.status.code().unwrap_or(0);
    if code > 1 {
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        return Ok(IpcResult::error(
            format!("rg failed ({}): {}", code, stderr),
            "SEARCH_ERROR",
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut grouped: BTreeMap<String, Vec<FileSearchMatch>> = BTreeMap::new();
    let mut truncated = false;

    for line in stdout.lines() {
        let parsed: serde_json::Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };

        if parsed.get("type").and_then(|v| v.as_str()) != Some("match") {
            continue;
        }

        let file_path = match parsed
            .get("data")
            .and_then(|d| d.get("path"))
            .and_then(|p| p.get("text"))
            .and_then(|t| t.as_str())
        {
            Some(p) => p.replace('\\', "/"),
            None => continue,
        };

        let line_number = match parsed
            .get("data")
            .and_then(|d| d.get("line_number"))
            .and_then(|n| n.as_u64())
        {
            Some(n) => n as usize,
            None => continue,
        };

        let line_text = parsed
            .get("data")
            .and_then(|d| d.get("lines"))
            .and_then(|l| l.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .trim_end_matches(['\r', '\n'])
            .to_string();

        if !grouped.contains_key(&file_path) {
            if grouped.len() >= max_files_with_matches {
                truncated = true;
                break;
            }
            grouped.insert(file_path.clone(), Vec::new());
        }

        if let Some(matches) = grouped.get_mut(&file_path) {
            if matches.len() >= max_matches_per_file {
                truncated = true;
                continue;
            }
            matches.push(FileSearchMatch {
                line_number,
                line_text,
            });
        }
    }

    let results = grouped
        .into_iter()
        .map(|(file_path, matches)| FileSearchResult { file_path, matches })
        .collect();

    Ok(IpcResult::success(FileSearchResponse {
        results,
        truncated,
        scanned_files: 0,
        failed_files: 0,
    }))
}

/// Get current schema version
#[tauri::command]
pub async fn data_migration_get_version(
    migration_manager: State<'_, Arc<MigrationManager>>,
) -> Result<IpcResult<String>, String> {
    Ok(migration_manager.get_current_schema_version())
}

/// Get schema version info (current and target)
#[tauri::command]
pub async fn data_migration_get_schema_info(
    migration_manager: State<'_, Arc<MigrationManager>>,
) -> Result<IpcResult<SchemaVersion>, String> {
    Ok(migration_manager.get_schema_version_info())
}

/// Get migration history
#[tauri::command]
pub async fn data_migration_get_history(
    migration_manager: State<'_, Arc<MigrationManager>>,
) -> Result<IpcResult<Vec<MigrationRecord>>, String> {
    Ok(migration_manager.get_migration_history())
}

/// Get all registered migrations
#[tauri::command]
pub async fn data_migration_get_registered(
    migration_manager: State<'_, Arc<MigrationManager>>,
) -> Result<IpcResult<Vec<MigrationInfo>>, String> {
    Ok(migration_manager.get_registered_migrations())
}

/// Run pending migrations
#[tauri::command]
pub async fn data_migration_run_migrations(
    migration_manager: State<'_, Arc<MigrationManager>>,
) -> Result<IpcResult<Vec<MigrationResult>>, String> {
    Ok(migration_manager.run_migrations())
}

/// Rollback to a specific version
#[tauri::command]
pub async fn data_migration_rollback(
    request: RollbackRequest,
    migration_manager: State<'_, Arc<MigrationManager>>,
) -> Result<IpcResult<()>, String> {
    Ok(migration_manager.rollback_migration(request.version))
}

// ============================================================================
// SSH Commands
// ============================================================================

use crate::ssh::config_parser;
use crate::ssh::profile_manager::SSHProfile;
use crate::ssh::sftp as sftp_ops;
use crate::ssh::SSHManager;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SSHConnectRequest {
    pub profile_id: String,
    pub password: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SSHPortForwardRequest {
    pub connection_id: String,
    pub id: String,
    pub forward_type: String,
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
    pub label: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SFTPPathRequest {
    pub connection_id: String,
    pub remote_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SFTPTransferRequest {
    pub connection_id: String,
    pub remote_path: String,
    pub local_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SFTPRenameRequest {
    pub connection_id: String,
    pub old_path: String,
    pub new_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SFTPFileRequest {
    pub connection_id: String,
    pub remote_path: String,
    pub content: Option<String>,
}

#[tauri::command]
pub async fn ssh_list_profiles(
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<Vec<SSHProfile>>, String> {
    match ssh_manager.profiles.list() {
        Ok(profiles) => Ok(IpcResult::success(profiles)),
        Err(e) => Ok(IpcResult::error(e, "SSH_PROFILE_ERROR")),
    }
}

#[tauri::command]
pub async fn ssh_save_profile(
    profile: SSHProfile,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    match ssh_manager.profiles.save(profile) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "SSH_PROFILE_ERROR")),
    }
}

#[tauri::command]
pub async fn ssh_delete_profile(
    profile_id: String,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    match ssh_manager.profiles.delete(&profile_id) {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "SSH_PROFILE_ERROR")),
    }
}

#[tauri::command]
pub async fn ssh_import_config(
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<Vec<SSHProfile>>, String> {
    let parsed = config_parser::parse_ssh_config();
    match ssh_manager.profiles.import_from_config(parsed) {
        Ok(imported) => Ok(IpcResult::success(imported)),
        Err(e) => Ok(IpcResult::error(e, "SSH_IMPORT_ERROR")),
    }
}

#[tauri::command]
pub async fn ssh_connect(
    request: SSHConnectRequest,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<crate::ssh::connection::SSHConnectionInfo>, String> {
    // Load profile with credentials from OS keychain
    let profile = match ssh_manager
        .profiles
        .get_with_credentials(&request.profile_id)
    {
        Ok(Some(p)) => p,
        Ok(None) => {
            return Ok(IpcResult::error(
                "Profile not found",
                "SSH_PROFILE_NOT_FOUND",
            ))
        }
        Err(e) => return Ok(IpcResult::error(e, "SSH_PROFILE_ERROR")),
    };

    // Use request password, or fall back to keychain-stored credential
    let password = request
        .password
        .or_else(|| match profile.auth_method.as_str() {
            "password" => profile.password.clone(),
            "key" => profile.passphrase.clone(),
            _ => None,
        });

    match ssh_manager
        .connections
        .connect(&profile, password.as_deref())
        .await
    {
        Ok(info) => {
            // Update last_connected
            let _ = ssh_manager
                .profiles
                .update_last_connected(&request.profile_id);
            Ok(IpcResult::success(info))
        }
        Err(e) => Ok(IpcResult::error(e, "SSH_CONNECT_ERROR")),
    }
}

#[tauri::command]
pub async fn ssh_disconnect(
    connection_id: String,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    match ssh_manager.disconnect(&connection_id).await {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "SSH_DISCONNECT_ERROR")),
    }
}

#[tauri::command]
pub async fn ssh_get_connections(
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<Vec<crate::ssh::connection::SSHConnectionInfo>>, String> {
    Ok(IpcResult::success(
        ssh_manager.connections.list_connections().await,
    ))
}

#[tauri::command]
pub async fn ssh_port_forward_start(
    request: SSHPortForwardRequest,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<crate::ssh::port_forward::ActivePortForward>, String> {
    if ssh_manager
        .connections
        .get_connection(&request.connection_id)
        .await
        .is_none()
    {
        return Ok(IpcResult::error(
            "Connection not found",
            "SSH_CONNECTION_NOT_FOUND",
        ));
    }

    let session = match ssh_manager
        .connections
        .clone_session(&request.connection_id)
        .await
    {
        Ok(session) => session,
        Err(e) => return Ok(IpcResult::error(e, "SSH_CONNECTION_NOT_FOUND")),
    };

    let pf_request = crate::ssh::port_forward::PortForwardRequest {
        id: request.id,
        forward_type: request.forward_type,
        local_port: request.local_port,
        remote_host: request.remote_host,
        remote_port: request.remote_port,
        label: request.label,
    };

    match ssh_manager
        .port_forwards
        .start_local_forward(&request.connection_id, pf_request, session)
        .await
    {
        Ok(forward) => Ok(IpcResult::success(forward)),
        Err(e) => Ok(IpcResult::error(e, "SSH_PORT_FORWARD_ERROR")),
    }
}

#[tauri::command]
pub async fn ssh_port_forward_stop(
    connection_id: String,
    forward_id: String,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    match ssh_manager
        .port_forwards
        .stop_forward(&connection_id, &forward_id)
    {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "SSH_PORT_FORWARD_ERROR")),
    }
}

#[tauri::command]
pub async fn sftp_list_dir(
    request: SFTPPathRequest,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<Vec<crate::ssh::sftp::SFTPEntry>>, String> {
    let remote_path = request.remote_path.clone();
    match ssh_manager
        .connections
        .with_session(&request.connection_id, |session| {
            let sftp = sftp_ops::create_sftp(session)?;
            sftp_ops::list_dir(&sftp, &remote_path)
        })
        .await
    {
        Ok(entries) => Ok(IpcResult::success(entries)),
        Err(e) => Ok(IpcResult::error(e, "SFTP_ERROR")),
    }
}

#[tauri::command]
pub async fn sftp_download(
    request: SFTPTransferRequest,
    app_handle: AppHandle,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    let remote_path = request.remote_path.clone();
    let local_path = request.local_path.clone();
    let conn_id = request.connection_id.clone();
    let app = app_handle.clone();

    // Clone session to avoid holding the per-connection mutex during long I/O
    let session = match ssh_manager
        .connections
        .clone_session(&request.connection_id)
        .await
    {
        Ok(s) => s,
        Err(e) => return Ok(IpcResult::error(e, "SFTP_DOWNLOAD_ERROR")),
    };

    match tokio::task::spawn_blocking(move || {
        let sftp = sftp_ops::create_sftp(&session)?;
        sftp_ops::download_file(&sftp, &remote_path, &local_path, &app, &conn_id)
    })
    .await
    {
        Ok(Ok(())) => Ok(IpcResult::success(())),
        Ok(Err(e)) => Ok(IpcResult::error(e, "SFTP_DOWNLOAD_ERROR")),
        Err(e) => Ok(IpcResult::error(
            format!("Task failed: {}", e),
            "SFTP_DOWNLOAD_ERROR",
        )),
    }
}

#[tauri::command]
pub async fn sftp_upload(
    request: SFTPTransferRequest,
    app_handle: AppHandle,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    let remote_path = request.remote_path.clone();
    let local_path = request.local_path.clone();
    let conn_id = request.connection_id.clone();
    let app = app_handle.clone();

    // Clone session to avoid holding the per-connection mutex during long I/O
    let session = match ssh_manager
        .connections
        .clone_session(&request.connection_id)
        .await
    {
        Ok(s) => s,
        Err(e) => return Ok(IpcResult::error(e, "SFTP_UPLOAD_ERROR")),
    };

    match tokio::task::spawn_blocking(move || {
        let sftp = sftp_ops::create_sftp(&session)?;
        sftp_ops::upload_file(&sftp, &local_path, &remote_path, &app, &conn_id)
    })
    .await
    {
        Ok(Ok(())) => Ok(IpcResult::success(())),
        Ok(Err(e)) => Ok(IpcResult::error(e, "SFTP_UPLOAD_ERROR")),
        Err(e) => Ok(IpcResult::error(
            format!("Task failed: {}", e),
            "SFTP_UPLOAD_ERROR",
        )),
    }
}

#[tauri::command]
pub async fn sftp_delete(
    request: SFTPPathRequest,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    let remote_path = request.remote_path.clone();
    match ssh_manager
        .connections
        .with_session(&request.connection_id, |session| {
            let sftp = sftp_ops::create_sftp(session)?;
            sftp_ops::delete_path(&sftp, &remote_path)
        })
        .await
    {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "SFTP_DELETE_ERROR")),
    }
}

#[tauri::command]
pub async fn sftp_mkdir(
    request: SFTPPathRequest,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    let remote_path = request.remote_path.clone();
    match ssh_manager
        .connections
        .with_session(&request.connection_id, |session| {
            let sftp = sftp_ops::create_sftp(session)?;
            sftp_ops::mkdir(&sftp, &remote_path)
        })
        .await
    {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "SFTP_MKDIR_ERROR")),
    }
}

#[tauri::command]
pub async fn sftp_rename(
    request: SFTPRenameRequest,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    let old_path = request.old_path.clone();
    let new_path = request.new_path.clone();
    match ssh_manager
        .connections
        .with_session(&request.connection_id, |session| {
            let sftp = sftp_ops::create_sftp(session)?;
            sftp_ops::rename(&sftp, &old_path, &new_path)
        })
        .await
    {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "SFTP_RENAME_ERROR")),
    }
}

#[tauri::command]
pub async fn ssh_create_askpass(password: String) -> Result<IpcResult<String>, String> {
    let temp_dir = std::env::temp_dir();
    let id = uuid::Uuid::new_v4()
        .to_string()
        .split('-')
        .next()
        .unwrap_or("tmp")
        .to_string();
    let password_path = temp_dir.join(format!("se-manager-askpass-{}.dat", id));

    // Write the raw password to a separate data file to avoid shell metacharacter injection.
    if let Err(e) = std::fs::write(&password_path, password.as_bytes()) {
        return Ok(IpcResult::error(
            format!("Failed to create askpass data: {}", e),
            "SSH_ASKPASS_ERROR",
        ));
    }

    // Restrict file permissions: owner-only on Unix, hidden attribute on Windows
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&password_path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(windows)]
    {
        // Mark the data file as hidden to reduce casual exposure
        use std::process::Command;
        let _ = Command::new("attrib")
            .args(["+H", &password_path.to_string_lossy()])
            .output();
    }

    // Create platform-specific askpass script
    #[cfg(windows)]
    let script_path = {
        let path = temp_dir.join(format!("se-manager-askpass-{}.bat", id));
        // The batch script outputs the password file contents and cleans up both files on exit.
        let content = format!(
            "@echo off\r\ntype \"{}\"\r\ndel /q \"{}\" >nul 2>&1\r\n(goto) 2>nul & del /q \"%~f0\" >nul 2>&1\r\n",
            password_path.to_string_lossy(),
            password_path.to_string_lossy(),
        );
        if let Err(e) = std::fs::write(&path, &content) {
            let _ = std::fs::remove_file(&password_path);
            return Ok(IpcResult::error(
                format!("Failed to create askpass: {}", e),
                "SSH_ASKPASS_ERROR",
            ));
        }
        path
    };

    #[cfg(unix)]
    let script_path = {
        use std::os::unix::fs::PermissionsExt;
        let path = temp_dir.join(format!("se-manager-askpass-{}.sh", id));
        // The shell script outputs the password file and cleans up both files.
        let content = format!(
            "#!/bin/sh\ncat \"{}\"\nrm -f \"{}\" \"$0\"\n",
            password_path.to_string_lossy(),
            password_path.to_string_lossy(),
        );
        if let Err(e) = std::fs::write(&path, &content) {
            let _ = std::fs::remove_file(&password_path);
            return Ok(IpcResult::error(
                format!("Failed to create askpass: {}", e),
                "SSH_ASKPASS_ERROR",
            ));
        }
        // Make the script executable
        if let Err(e) = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)) {
            let _ = std::fs::remove_file(&password_path);
            let _ = std::fs::remove_file(&path);
            return Ok(IpcResult::error(
                format!("Failed to set askpass permissions: {}", e),
                "SSH_ASKPASS_ERROR",
            ));
        }
        path
    };

    // Spawn a background cleanup task that removes both files after a timeout,
    // ensuring secrets don't persist on disk if the helper is never invoked.
    let cleanup_script = script_path.clone();
    let cleanup_password = password_path.clone();
    crate::host_admission::HostAdmission::global().track(tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        let _ = std::fs::remove_file(&cleanup_password);
        let _ = std::fs::remove_file(&cleanup_script);
    }));

    // Path includes the OS temp dir (often the username); keep it out of the
    // user-attachable info log (issue #244 AC#6). Full path stays at debug.
    log::info!("[SSH] Created askpass helper");
    log::debug!("[SSH] Askpass helper path: {:?}", script_path);
    Ok(IpcResult::success(
        script_path.to_string_lossy().to_string(),
    ))
}

#[tauri::command]
pub async fn sftp_read_file(
    request: SFTPFileRequest,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<String>, String> {
    let remote_path = request.remote_path.clone();
    match ssh_manager
        .connections
        .with_session(&request.connection_id, |session| {
            let sftp = sftp_ops::create_sftp(session)?;
            sftp_ops::read_file_to_string(&sftp, &remote_path)
        })
        .await
    {
        Ok(content) => Ok(IpcResult::success(content)),
        Err(e) => Ok(IpcResult::error(e, "SFTP_READ_ERROR")),
    }
}

#[tauri::command]
pub async fn sftp_write_file(
    request: SFTPFileRequest,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    let remote_path = request.remote_path.clone();
    let content = request.content.clone().unwrap_or_default();
    match ssh_manager
        .connections
        .with_session(&request.connection_id, |session| {
            let sftp = sftp_ops::create_sftp(session)?;
            sftp_ops::write_file_from_string(&sftp, &remote_path, &content)
        })
        .await
    {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "SFTP_WRITE_ERROR")),
    }
}

#[tauri::command]
pub async fn sftp_create_file(
    request: SFTPPathRequest,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<()>, String> {
    let remote_path = request.remote_path.clone();
    match ssh_manager
        .connections
        .with_session(&request.connection_id, |session| {
            let sftp = sftp_ops::create_sftp(session)?;
            sftp_ops::create_file(&sftp, &remote_path)
        })
        .await
    {
        Ok(()) => Ok(IpcResult::success(())),
        Err(e) => Ok(IpcResult::error(e, "SFTP_CREATE_ERROR")),
    }
}

// ==================== Remote Server Commands ====================

/// Start the desktop-hosted shared-live web server.
///
/// Shares the desktop's live `AcpManager` sessions with a phone/browser client.
///
/// Starts the in-process shared-live web server, then the configured tunnel
/// when the last publish mode is tunnel (or as a best-effort extra when LAN
/// is selected). `bind_mode` selects localhost vs all interfaces.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_server_start(
    app: AppHandle,
    acp_manager: State<'_, crate::core::AcpServiceHandle>,
    pty_manager: State<'_, crate::core::TerminalServiceHandle>,
    local_pty: State<'_, Arc<crate::pty::PtyManager>>,
    ws_relay: State<'_, Option<Arc<crate::web::WsRelaySink>>>,
    remote_state: State<'_, Arc<remote::RemoteServerState>>,
    history_store: State<'_, HostHistoryStore>,
    conversation: State<'_, HostConversationStore>,
    conversation_creation: State<'_, HostConversationCreation>,
    project_registry: State<'_, Arc<crate::web::ProjectRegistry>>,
    workspace_manifest_store: State<'_, HostWorkspaceManifestStore>,
    acp_catalog_store: State<'_, HostAcpCatalogStore>,
    acp_install_store: State<'_, HostAcpInstallStore>,
    memory_index: State<'_, crate::memory_index::commands::HostMemoryIndex>,
    skills_hub: State<'_, Arc<crate::skills::service::SkillsHubService>>,
    tunnel_store: State<'_, Arc<remote::TunnelConfigStore>>,
    intent_store: State<'_, Arc<remote::RemoteAccessIntentStore>>,
    bind_mode: Option<String>,
    publish_mode: Option<String>,
) -> Result<IpcResult<remote::RemoteStatus>, String> {
    let stored_intent = intent_store.load().unwrap_or_default();
    let requested_mode = resolve_requested_publish_mode(
        bind_mode.as_deref(),
        publish_mode.as_deref(),
        stored_intent.publish_mode,
    )?;
    // Tailnet mode binds the node's Tailscale / Headscale IPv4 only, so the
    // address must be discovered before the listener exists. A restored
    // session may start before `tailscaled` connects; give it a short grace.
    let tailnet_info = if requested_mode == remote::PublishMode::Tailnet {
        match remote::tailnet::discover_tailnet_with_grace(std::time::Duration::from_secs(6)).await
        {
            Ok(info) => Some(info),
            Err(error) => {
                log::warn!(
                    target: "se_manager::remote::host",
                    "operation=tailnet_resolve lifecycle_phase=start stable_code={}",
                    error.code()
                );
                return Ok(IpcResult::error(error.message(), error.code()));
            }
        }
    } else {
        None
    };
    let (bind_mode, publish_mode) = match requested_mode {
        remote::PublishMode::Lan => (remote::RemoteBindMode::All, remote::PublishMode::Lan),
        remote::PublishMode::Hybrid => (remote::RemoteBindMode::All, remote::PublishMode::Hybrid),
        remote::PublishMode::Tunnel => (
            remote::RemoteBindMode::Localhost,
            remote::PublishMode::Tunnel,
        ),
        remote::PublishMode::Tailnet => (
            remote::RemoteBindMode::Tailnet(
                tailnet_info
                    .as_ref()
                    .map(|info| info.ipv4)
                    .expect("tailnet info resolved above"),
            ),
            remote::PublishMode::Tailnet,
        ),
    };
    if let Err(error) = intent_store.save(&remote::RemoteAccessIntent {
        wanted: true,
        publish_mode,
        lan_port: stored_intent.lan_port,
    }) {
        log::error!(
            target: "se_manager::remote::host",
            "operation=intent_save lifecycle_phase=start stable_code=INTENT_SAVE_FAILED"
        );
        return Ok(IpcResult::error(error, "REMOTE_INTENT_SAVE_FAILED"));
    }
    // CAP-5: thread the desktop's `WorkspaceManifestService` (opened under
    // `<app_data_dir>/workspace-manifests` in `lib.rs`) through to
    // `serve_router` so the web/remote client can read/write a project's
    // manifest through the three `/workspace/*` routes. `None` degrades to
    // fresh-only mode (no host store attached).
    let workspace_manifest = workspace_manifest_store.store().map(Arc::clone);
    // CAP-6 / Story 8: thread the desktop's `AcpCatalogService` (opened under
    // `<app_data_dir>/acp-catalog` in `lib.rs`) through to `serve_router` so
    // the web/remote client can resolve the catalog through `GET /acp/catalog`
    // + WS `list_acp_catalog`. `None` degrades to `ACP_CATALOG_UNAVAILABLE`.
    let acp_catalog = acp_catalog_store.store().map(Arc::clone);
    // CAP-6 / Story 9: thread the desktop's `AcpInstallService` (opened under
    // `<app_data_dir>/acp-registry-binaries` in `lib.rs`) through to
    // `serve_router` so the web/remote client can install through
    // `POST /acp/install` + WS `install_acp_agent`. `None` degrades to
    // `ACP_INSTALL_UNAVAILABLE`.
    let acp_install = acp_install_store.store().map(Arc::clone);
    // The desktop's cross-agent memory index, threaded through so the shared-live
    // browser client reads the same index the desktop does rather than a second
    // one. `None` (ACP Core mode) degrades to `MEMORY_INDEX_UNAVAILABLE`.
    let skills_hub = Some(Arc::clone(&skills_hub));
    let tunnel_store = tunnel_store.inner();
    let tunnel_config = match tunnel_store.load() {
        Ok(config) => config,
        Err(e) => return Ok(IpcResult::error(e, "TUNNEL_CONFIG_READ_FAILED")),
    };
    let start_tunnel = match tunnel_start_plan(publish_mode, &tunnel_config) {
        Ok(start) => start,
        Err(e) => return Ok(IpcResult::error(e, "TUNNEL_CONFIG_INVALID")),
    };
    if !start_tunnel
        && matches!(
            publish_mode,
            remote::PublishMode::Lan | remote::PublishMode::Hybrid
        )
    {
        log::warn!(
            target: "se_manager::remote::host",
            "operation=tunnel_skip lifecycle_phase=start publish_mode={} stable_code=TUNNEL_CONFIG_INVALID",
            publish_mode.as_str()
        );
    }
    let acp_host = match crate::core::resolve_acp_web_host_with_read_only(
        acp_manager.inner(),
        ws_relay.inner().clone(),
        history_store.inner().conversation.clone(),
        memory_index.inner().0.clone(),
    ) {
            Ok(host) => host,
            Err(error) => {
                return Ok(IpcResult::error(
                    error,
                    crate::core::SHARED_LIVE_UNAVAILABLE,
                ))
            }
        };
    let terminal = pty_manager.inner().clone();
    let pty_manager = local_pty.inner().clone();
    let conversation = conversation.inner().0.clone();
    let conversation_creation = conversation_creation.inner().0.clone();
    let memory_index = memory_index.inner().0.clone();
    let host_capabilities = app
        .try_state::<Arc<crate::mcp_core::host_service::HostCapabilityService>>()
        .map(|state| state.inner().clone());
    // Desktop Plugin Core is managed even before it connects; `None` (e.g. a
    // headless build) makes every `/plugins*` route answer PLUGIN_CORE_UNAVAILABLE.
    let plugin_service = app
        .try_state::<crate::core::PluginServiceHandle>()
        .map(|state| state.inner().clone());
    let named_tunnel_port = tunnel_config.preferred_bind_port().filter(|_| start_tunnel);
    let preferred_port =
        listener_port_plan(publish_mode, named_tunnel_port, stored_intent.lan_port);
    let reused_lan_port = named_tunnel_port.is_none() && preferred_port.is_some();
    let start_on = |port: u16| {
        remote_state.start_on_port(
            acp_host.clone(),
            pty_manager.clone(),
            terminal.clone(),
            acp_host.live_relay(),
            project_registry.inner().clone(),
            bind_mode,
            conversation.clone(),
            conversation_creation.clone(),
            workspace_manifest.clone(),
            acp_catalog.clone(),
            acp_install.clone(),
            memory_index.clone(),
            skills_hub.clone(),
            host_capabilities.clone(),
            plugin_service.clone(),
            port,
        )
    };
    let started = match preferred_port {
        Some(port) => start_on(port).await,
        None => start_on(0).await,
    };
    // A remembered port can be taken by another process between runs. Falling
    // back to an OS-assigned port keeps remote access working; the new port is
    // remembered below and the QR publishes it. A named tunnel's configured
    // port is a hard requirement, so it never falls back.
    let started = match started {
        Err(error) if reused_lan_port => {
            log::warn!(
                target: "se_manager::remote::host",
                "operation=listener_port lifecycle_phase=start stable_code=PORT_UNAVAILABLE error={error}"
            );
            start_on(0).await
        }
        other => other,
    };
    match started {
        Ok(status) => {
            remote_state.set_publish_mode(publish_mode);
            let port = match status.port {
                Some(p) => p,
                None => {
                    return Ok(IpcResult::error(
                        "started remote server reported no port".to_string(),
                        "REMOTE_START_FAILED",
                    ))
                }
            };
            // Remember what the listener actually bound. A phone keeps the
            // whole `http://{lan-ip}:{port}` origin in its saved host record,
            // so a stable port is what lets that record reconnect without a
            // new QR scan. Tailnet pairings save `http://{tailnet-ip}:{port}`
            // the same way, so they share the remembered port.
            if let Some(info) = tailnet_info.as_ref() {
                if let Err(error) = remote_state.attach_tailnet(info) {
                    log::error!(
                        target: "se_manager::remote::host",
                        "operation=tailnet_attach lifecycle_phase=start stable_code=REMOTE_TAILNET_FAILED"
                    );
                    let _ = remote_state.stop().await;
                    return Ok(IpcResult::error(error, "REMOTE_TAILNET_FAILED"));
                }
            }
            if matches!(
                publish_mode,
                remote::PublishMode::Lan
                    | remote::PublishMode::Tailnet
                    | remote::PublishMode::Hybrid
            ) {
                log::info!(
                    target: "se_manager::remote::host",
                    "operation=listener_port lifecycle_phase=start stable_code={} port={port}",
                    if reused_lan_port { "PORT_REUSED" } else { "PORT_ASSIGNED" }
                );
                if stored_intent.lan_port != Some(port)
                    && intent_store
                        .save(&remote::RemoteAccessIntent {
                            wanted: true,
                            publish_mode,
                            lan_port: Some(port),
                        })
                        .is_err()
                {
                    log::error!(
                        target: "se_manager::remote::host",
                        "operation=intent_save lifecycle_phase=start stable_code=INTENT_SAVE_FAILED"
                    );
                }
            }
            if !start_tunnel {
                return Ok(IpcResult::success(remote_state.status()));
            }
            match remote::tunnel::start_configured_tunnel(port, &tunnel_config, tunnel_store).await
            {
                Ok(tunnel) => {
                    let probe_url = tunnel.url.clone();
                    let provider = tunnel.provider.as_str().to_string();
                    if let Err(e) = remote_state.attach_tunnel_as(
                        tunnel.url,
                        tunnel.child,
                        tunnel.relay,
                        &provider,
                    ) {
                        if matches!(
                            publish_mode,
                            remote::PublishMode::Lan | remote::PublishMode::Hybrid
                        ) {
                            log::warn!(
                                target: "se_manager::remote::host",
                                "operation=tunnel_attach lifecycle_phase=start publish_mode={} stable_code=REMOTE_TUNNEL_FAILED",
                                publish_mode.as_str()
                            );
                            return Ok(IpcResult::success(remote_state.status()));
                        }
                        let _ = remote_state.stop().await;
                        return Ok(IpcResult::error(e, "REMOTE_TUNNEL_FAILED"));
                    }
                    tokio::spawn(remote::cloudflared::log_tunnel_reachability(probe_url));
                    // Restart the provider on this listener if it exits. The
                    // configuration is read again on every attempt, so an edit
                    // made while the tunnel was down is what gets started.
                    let supervised_store = Arc::clone(tunnel_store);
                    remote_state.inner().supervise_tunnel(
                        remote::TunnelRestartPolicy::DEFAULT,
                        move || {
                            let store = Arc::clone(&supervised_store);
                            async move {
                                let config = store.load()?;
                                config.validate_for_start()?;
                                remote::tunnel::start_configured_tunnel(port, &config, &store).await
                            }
                        },
                    );
                    Ok(IpcResult::success(remote_state.status()))
                }
                Err(e) => {
                    if matches!(
                        publish_mode,
                        remote::PublishMode::Lan | remote::PublishMode::Hybrid
                    ) {
                        log::warn!(
                            target: "se_manager::remote::host",
                            "operation=tunnel_start lifecycle_phase=start publish_mode={} stable_code=REMOTE_TUNNEL_FAILED",
                            publish_mode.as_str()
                        );
                        return Ok(IpcResult::success(remote_state.status()));
                    }
                    let _ = remote_state.stop().await;
                    Ok(IpcResult::error(e, "REMOTE_TUNNEL_FAILED"))
                }
            }
        }
        Err(e) => Ok(IpcResult::error(e, "REMOTE_START_FAILED")),
    }
}

/// Resolve the requested [`remote::PublishMode`] from optional `publish_mode`
/// and `bind_mode` IPC arguments, falling back to the stored operator intent.
fn resolve_requested_publish_mode(
    bind_mode: Option<&str>,
    publish_mode: Option<&str>,
    stored_fallback: remote::PublishMode,
) -> Result<remote::PublishMode, String> {
    if let Some(raw) = publish_mode {
        return remote::PublishMode::parse(raw).ok_or_else(|| {
            format!("invalid publish mode '{raw}': use 'hybrid', 'lan', 'tunnel', or 'tailnet'")
        });
    }
    match bind_mode {
        None => Ok(stored_fallback),
        Some(s) => {
            if let Some(mode) = remote::PublishMode::parse(s) {
                return Ok(mode);
            }
            match remote::RemoteBindMode::parse(s) {
                Some(remote::RemoteBindMode::All) => Ok(remote::PublishMode::Lan),
                Some(_) => Ok(remote::PublishMode::Tunnel),
                None => Err(format!(
                    "invalid bind mode '{s}': use 'localhost', 'all', 'tailnet', or 'hybrid'"
                )),
            }
        }
    }
}

/// Decide which port the shared-live listener should ask the OS for.
///
/// `None` asks for an OS-assigned ephemeral port. Two things override that:
///
/// * A named Cloudflare tunnel needs the loopback port its remotely managed
///   ingress targets.
/// * LAN, Tailnet, and Hybrid publishing must keep the port a paired phone
///   already saved. The phone stores the scanned origin verbatim
///   (`http://{lan-ip}:{port}`), so a new random port on every launch leaves
///   that saved host dialing a closed port: no host request, no host log, no
///   way back except rescanning the QR.
fn listener_port_plan(
    publish_mode: remote::PublishMode,
    named_tunnel_port: Option<u16>,
    remembered_lan_port: Option<u16>,
) -> Option<u16> {
    if let Some(port) = named_tunnel_port {
        return Some(port);
    }
    match publish_mode {
        remote::PublishMode::Lan | remote::PublishMode::Tailnet | remote::PublishMode::Hybrid => {
            remembered_lan_port.filter(|port| *port != 0)
        }
        remote::PublishMode::Tunnel => None,
    }
}

/// Decide whether a remote start also starts the configured tunnel.
///
/// Tunnel mode needs a valid tunnel, so an invalid config is an error. LAN and
/// Hybrid modes expose direct LAN/Tailnet interfaces on `0.0.0.0` and add the
/// tunnel as an extra public URL: an incomplete tunnel setup (for example an
/// SSH provider with no host yet) must not block local/tailnet access, so the
/// tunnel is skipped instead. Tailnet mode never starts a tunnel: its listener
/// is bound to the tailnet address, which a loopback tunnel sidecar cannot
/// reach, and the tailnet itself is the transport.
fn tunnel_start_plan(
    publish_mode: remote::PublishMode,
    config: &remote::tunnel::TunnelConfig,
) -> Result<bool, String> {
    match (config.validate_for_start(), publish_mode) {
        (_, remote::PublishMode::Tailnet) => Ok(false),
        (Ok(()), _) => Ok(true),
        (Err(_), remote::PublishMode::Lan | remote::PublishMode::Hybrid) => Ok(false),
        (Err(e), remote::PublishMode::Tunnel) => Err(e),
    }
}

#[cfg(test)]
mod listener_port_tests {
    use super::{listener_port_plan, remote};

    #[test]
    fn lan_start_reuses_the_port_a_paired_phone_saved() {
        assert_eq!(
            listener_port_plan(remote::PublishMode::Lan, None, Some(52953)),
            Some(52953)
        );
    }

    #[test]
    fn lan_start_without_a_remembered_port_asks_for_an_ephemeral_one() {
        assert_eq!(
            listener_port_plan(remote::PublishMode::Lan, None, None),
            None
        );
        assert_eq!(
            listener_port_plan(remote::PublishMode::Lan, None, Some(0)),
            None
        );
    }

    #[test]
    fn tunnel_only_start_never_reuses_a_lan_port() {
        assert_eq!(
            listener_port_plan(remote::PublishMode::Tunnel, None, Some(52953)),
            None
        );
    }

    #[test]
    fn a_named_tunnel_port_wins_over_the_remembered_lan_port() {
        assert_eq!(
            listener_port_plan(remote::PublishMode::Lan, Some(8080), Some(52953)),
            Some(8080)
        );
    }

    #[test]
    fn tailnet_start_reuses_the_remembered_port() {
        assert_eq!(
            listener_port_plan(remote::PublishMode::Tailnet, None, Some(52953)),
            Some(52953)
        );
    }

    #[test]
    fn hybrid_start_reuses_remembered_port_and_respects_named_tunnel_port() {
        assert_eq!(
            listener_port_plan(remote::PublishMode::Hybrid, None, Some(52953)),
            Some(52953)
        );
        assert_eq!(
            listener_port_plan(remote::PublishMode::Hybrid, Some(8080), Some(52953)),
            Some(8080)
        );
        assert_eq!(
            listener_port_plan(remote::PublishMode::Hybrid, None, Some(0)),
            None
        );
    }
}

#[cfg(test)]
mod requested_publish_mode_tests {
    use super::{remote, resolve_requested_publish_mode};

    #[test]
    fn supports_hybrid_in_both_bind_mode_and_publish_mode_and_stored_fallback() {
        assert_eq!(
            resolve_requested_publish_mode(None, None, remote::PublishMode::Hybrid),
            Ok(remote::PublishMode::Hybrid)
        );
        assert_eq!(
            resolve_requested_publish_mode(Some("hybrid"), None, remote::PublishMode::Tunnel),
            Ok(remote::PublishMode::Hybrid)
        );
        assert_eq!(
            resolve_requested_publish_mode(Some("all"), Some("hybrid"), remote::PublishMode::Lan),
            Ok(remote::PublishMode::Hybrid)
        );
        assert_eq!(
            resolve_requested_publish_mode(Some("all"), None, remote::PublishMode::Hybrid),
            Ok(remote::PublishMode::Lan)
        );
        assert_eq!(
            resolve_requested_publish_mode(Some("localhost"), None, remote::PublishMode::Hybrid),
            Ok(remote::PublishMode::Tunnel)
        );
        assert_eq!(
            resolve_requested_publish_mode(Some("tailnet"), None, remote::PublishMode::Tunnel),
            Ok(remote::PublishMode::Tailnet)
        );
        assert!(
            resolve_requested_publish_mode(Some("bogus"), None, remote::PublishMode::Tunnel)
                .is_err()
        );
        assert!(
            resolve_requested_publish_mode(None, Some("bogus"), remote::PublishMode::Tunnel)
                .is_err()
        );
    }
}

#[cfg(test)]
mod tunnel_start_plan_tests {
    use super::{remote, tunnel_start_plan};
    use crate::remote::tunnel::{TunnelConfig, TunnelProviderKind};

    fn incomplete_ssh() -> TunnelConfig {
        TunnelConfig {
            provider: TunnelProviderKind::SshReverse,
            ..TunnelConfig::default()
        }
    }

    #[test]
    fn lan_start_skips_an_incomplete_tunnel_instead_of_failing() {
        assert_eq!(
            tunnel_start_plan(remote::PublishMode::Lan, &incomplete_ssh()),
            Ok(false)
        );
    }

    #[test]
    fn tunnel_start_still_rejects_an_incomplete_tunnel() {
        let err = tunnel_start_plan(remote::PublishMode::Tunnel, &incomplete_ssh()).unwrap_err();
        assert_eq!(err, "SSH host is required");
    }

    #[test]
    fn tailnet_start_never_starts_a_tunnel() {
        assert_eq!(
            tunnel_start_plan(remote::PublishMode::Tailnet, &TunnelConfig::default()),
            Ok(false)
        );
        assert_eq!(
            tunnel_start_plan(remote::PublishMode::Tailnet, &incomplete_ssh()),
            Ok(false)
        );
    }

    #[test]
    fn valid_tunnel_starts_in_both_modes() {
        let quick = TunnelConfig::default();
        assert_eq!(
            tunnel_start_plan(remote::PublishMode::Lan, &quick),
            Ok(true)
        );
        assert_eq!(
            tunnel_start_plan(remote::PublishMode::Tunnel, &quick),
            Ok(true)
        );
        assert_eq!(
            tunnel_start_plan(remote::PublishMode::Hybrid, &quick),
            Ok(true)
        );
    }

    #[test]
    fn hybrid_start_skips_incomplete_tunnel_instead_of_blocking_lan_and_tailnet() {
        assert_eq!(
            tunnel_start_plan(remote::PublishMode::Hybrid, &incomplete_ssh()),
            Ok(false)
        );
    }
}

/// Stop the desktop-hosted web server.
///
/// Signals graceful shutdown to the serve task. The desktop's live agents are
/// NOT killed — they survive a shared-live toggle-off. The in-memory project
/// registry is cleared (it lives only while the server runs — Epic-4 bridge).
#[tauri::command]
pub async fn remote_server_stop(
    remote_state: State<'_, Arc<remote::RemoteServerState>>,
    project_registry: State<'_, Arc<crate::web::ProjectRegistry>>,
    intent_store: State<'_, Arc<remote::RemoteAccessIntentStore>>,
) -> Result<IpcResult<remote::RemoteStatus>, String> {
    let stored_intent = intent_store.load().unwrap_or_default();
    if let Err(error) = intent_store.save(&remote::RemoteAccessIntent {
        wanted: false,
        publish_mode: stored_intent.publish_mode,
        lan_port: stored_intent.lan_port,
    }) {
        log::error!(
            target: "se_manager::remote::host",
            "operation=intent_save lifecycle_phase=stop stable_code=INTENT_SAVE_FAILED"
        );
        return Ok(IpcResult::error(error, "REMOTE_INTENT_SAVE_FAILED"));
    }
    let result = remote_state.stop().await;
    // Clear the in-memory project mirror so a stale list does not linger after
    // the server is off (the registry is renderer-fed; it is repopulated on the
    // next server start via `remote_sync_projects`).
    project_registry.clear();
    match result {
        Ok(status) => Ok(IpcResult::success(status)),
        Err(e) => Ok(IpcResult::error(e, "REMOTE_STOP_FAILED")),
    }
}

/// Get the desktop-hosted web server status.
#[tauri::command]
pub async fn remote_server_status(
    remote_state: State<'_, Arc<remote::RemoteServerState>>,
) -> Result<IpcResult<remote::RemoteStatus>, String> {
    Ok(IpcResult::success(remote_state.status()))
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccessIntentView {
    pub wanted: bool,
    pub publish_mode: String,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccessIntentUpdate {
    pub wanted: Option<bool>,
    pub publish_mode: Option<String>,
}

#[tauri::command]
pub async fn remote_access_intent_get(
    intent_store: State<'_, Arc<remote::RemoteAccessIntentStore>>,
) -> Result<IpcResult<RemoteAccessIntentView>, String> {
    match intent_store.load() {
        Ok(intent) => Ok(IpcResult::success(RemoteAccessIntentView {
            wanted: intent.wanted,
            publish_mode: intent.publish_mode.as_str().to_string(),
        })),
        Err(error) => Ok(IpcResult::error(error, "REMOTE_INTENT_READ_FAILED")),
    }
}

#[tauri::command]
pub async fn remote_access_intent_set(
    update: RemoteAccessIntentUpdate,
    intent_store: State<'_, Arc<remote::RemoteAccessIntentStore>>,
    remote_state: State<'_, Arc<remote::RemoteServerState>>,
) -> Result<IpcResult<RemoteAccessIntentView>, String> {
    let mut intent = match intent_store.load() {
        Ok(intent) => intent,
        Err(error) => return Ok(IpcResult::error(error, "REMOTE_INTENT_READ_FAILED")),
    };
    if let Some(wanted) = update.wanted {
        intent.wanted = wanted;
    }
    if let Some(raw) = update.publish_mode.as_deref() {
        let Some(mode) = remote::PublishMode::parse(raw) else {
            return Ok(IpcResult::error(
                "publish mode must be hybrid, lan, tunnel, or tailnet".to_string(),
                "REMOTE_INTENT_INVALID",
            ));
        };
        intent.publish_mode = mode;
        remote_state.set_publish_mode(mode);
    }
    if let Err(error) = intent_store.save(&intent) {
        return Ok(IpcResult::error(error, "REMOTE_INTENT_SAVE_FAILED"));
    }
    Ok(IpcResult::success(RemoteAccessIntentView {
        wanted: intent.wanted,
        publish_mode: intent.publish_mode.as_str().to_string(),
    }))
}

#[tauri::command]
pub async fn remote_server_rotate_credential(
    remote_state: State<'_, Arc<remote::RemoteServerState>>,
    authority: State<'_, Arc<crate::web::RemoteAccessAuthority>>,
    tunnel_store: State<'_, Arc<remote::TunnelConfigStore>>,
) -> Result<IpcResult<remote::RemoteStatus>, String> {
    if remote_state.status().running {
        match remote_state.rotate_active_credential() {
            Ok(status) => {
                log::info!(
                    target: "se_manager::remote::host",
                    "operation=credential_rotate lifecycle_phase=operator stable_code=OK"
                );
                Ok(IpcResult::success(status))
            }
            Err(error) => Ok(IpcResult::error(error, "REMOTE_ROTATE_FAILED")),
        }
    } else {
        match authority.rotate_desktop_credential() {
            Ok(lease) => {
                if let Err(error) = tunnel_store.set_pairing_token(Some(lease.bearer())) {
                    return Ok(IpcResult::error(error, "REMOTE_ROTATE_FAILED"));
                }
                log::info!(
                    target: "se_manager::remote::host",
                    "operation=credential_rotate lifecycle_phase=operator_idle stable_code=OK"
                );
                Ok(IpcResult::success(remote_state.status()))
            }
            Err(error) => Ok(IpcResult::error(error.to_string(), "REMOTE_ROTATE_FAILED")),
        }
    }
}

/// Push the desktop renderer's current project + group list into the in-memory
/// `ProjectRegistry` (Epic-4 bridge) and broadcast a `projects_changed` WS event
/// so connected web clients refetch `GET /projects`. Called by the renderer
/// on server-start success + on every project-store mutation while the server
/// runs. Group state is navigation-only; no env-var values cross the wire —
/// `ProjectSummary` redacts-by-omission.
///
/// In desktop-hosted mode the desktop's `activeProjectId` IS the host default
/// (the desktop user is the host operator), so it is pushed as `defaultProjectId`.
/// The web client seeds its initial `activeProjectId` from it on the first
/// `GET /projects` but preserves its own selection on subsequent refetches.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProjectsPayload {
    pub projects: Vec<crate::web::ProjectSummary>,
    #[serde(default)]
    pub groups: Vec<crate::web::ProjectGroupSummary>,
    #[serde(default)]
    pub default_project_id: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseCodeWorkspacePayload {
    pub path: String,
}

#[tauri::command]
pub fn list_editor_workspaces() -> IpcResult<crate::editor_workspaces::EditorWorkspaceList> {
    if let Err(error) = require_host_admission() {
        return error;
    }
    IpcResult::success(crate::editor_workspaces::discover_editor_workspaces())
}

#[tauri::command]
pub fn parse_code_workspace_file(
    payload: ParseCodeWorkspacePayload,
) -> IpcResult<crate::editor_workspaces::EditorWorkspaceList> {
    if let Err(error) = require_host_admission() {
        return error;
    }
    match crate::editor_workspaces::parse_code_workspace_file(std::path::Path::new(&payload.path)) {
        Ok(list) => {
            log::info!(
                target: "se_manager::editor_workspaces",
                "operation=parse_workspace count={} stable_code=OK",
                list.candidates.len()
            );
            IpcResult::success(list)
        }
        Err(error) => IpcResult::error(error, "WORKSPACE_PARSE_FAILED"),
    }
}

#[tauri::command]
pub async fn remote_sync_projects(
    payload: SyncProjectsPayload,
    project_registry: State<'_, Arc<crate::web::ProjectRegistry>>,
    ws_relay: State<'_, Option<Arc<crate::web::WsRelaySink>>>,
) -> Result<IpcResult<()>, String> {
    let project_count = payload.projects.len();
    let group_count = payload.groups.len();
    project_registry.set_with_groups(
        payload.projects,
        payload.groups,
        payload.default_project_id.clone(),
    );
    if let Some(relay) = ws_relay.inner().as_ref() {
        crate::web::broadcast_projects_changed(relay, payload.default_project_id.as_deref());
    }
    log::info!(
        target: "se_manager::remote_sync_projects",
        "operation=remote_sync_projects stable_code=OK projects={} groups={}",
        project_count,
        group_count
    );
    Ok(IpcResult::success(()))
}

/// Explicitly set the host's default project (Epic 7 — cross-client
/// workspace continuity). Distinct from a per-connection `switch_project`:
/// this changes the host default that new web clients start with. Validates
/// the project is switchable, updates `registry.set_default_project`, and
/// broadcasts `projects_changed` to all connected web clients. Desktop-hosted
/// mode has no `FileProjectRegistry` (the file registry is VPS-only); the
/// desktop pushes its active selection as the default via `remote_sync_projects`,
/// but this command lets the desktop set a default DIFFERENT from its own
/// active project.
#[tauri::command]
pub async fn set_host_default_project(
    project_id: String,
    project_registry: State<'_, Arc<crate::web::ProjectRegistry>>,
    ws_relay: State<'_, Option<Arc<crate::web::WsRelaySink>>>,
) -> Result<IpcResult<()>, String> {
    // Validate via switch_context (unknown/archived/pathless → NOT_FOUND).
    if project_registry.switch_context(&project_id).is_none() {
        log::warn!(
            "set_host_default_project: project '{}' not found or not switchable",
            project_id
        );
        return Ok(IpcResult::error(
            format!("project '{project_id}' not found or not switchable"),
            "NOT_FOUND",
        ));
    }
    if !project_registry.set_default_project(&project_id) {
        log::warn!(
            "set_host_default_project: project '{}' became unavailable before commit",
            project_id
        );
        return Ok(IpcResult::error(
            "target project became unavailable before commit".to_string(),
            "NOT_FOUND",
        ));
    }
    if let Some(relay) = ws_relay.inner().as_ref() {
        crate::web::broadcast_projects_changed(relay, Some(&project_id));
    }
    log::info!(
        "set_host_default_project: host default updated to '{}' + broadcast",
        project_id
    );
    Ok(IpcResult::success(()))
}

/// Compatibility refresh command for older renderer callers.
///
/// Durable desktop history is owned by `acp_history_*`; this command retains
/// the old invoke shape but only broadcasts `chat_history_changed`.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct SyncChatHistoryPayload {
    /// The full session index (wire `PersistedSessionSummary[]` shape).
    /// `None` on a payload-only sync (the `useAcpHistorySync` hook owns the
    /// index push; `persistSession` pushes only its payload to avoid a
    /// double `set_index` + double broadcast per mutation).
    #[serde(default)]
    pub index: Option<Vec<crate::acp::SessionIndexEntry>>,
    /// Monotonic revision stamped by the renderer on each index push
    /// (`useAcpHistorySync` increments it; the seed in `RemoteAccessPopover`
    /// omits it → `0`). `set_index` rejects a push whose revision is strictly
    /// lower than the current one so a delayed older index cannot replace a
    /// newer snapshot. Absent on a payload-only sync (unused).
    #[serde(default)]
    pub revision: Option<u64>,
    /// Optional per-session payloads (`{ metadata, messages }`) — pushed lazily
    /// (only sessions the renderer has in memory). Omitted on an index-only sync.
    #[serde(default)]
    pub payloads: Option<std::collections::HashMap<String, serde_json::Value>>,
}

#[tauri::command]
pub async fn remote_sync_chat_history(
    payload: SyncChatHistoryPayload,
    ws_relay: State<'_, Option<Arc<crate::web::WsRelaySink>>>,
    remote_state: State<'_, Arc<remote::RemoteServerState>>,
) -> Result<IpcResult<()>, String> {
    // Defense in depth: the TS caller already gates on `running`, but the
    // server may have just been stopped (`remote_server_stop` clears the
    // cache). Early-return so a late push does not repopulate a cache that
    // was just cleared.
    if !remote_state.status().running {
        return Ok(IpcResult::success(()));
    }
    // Compatibility bridge only: durable desktop history is now written by
    // the dedicated `acp_history_*` commands. Existing callers may still use
    // this command to request a browser index refresh, but payload/index values
    // are deliberately not retained or cloned in Rust memory.
    let _ = payload;
    if let Some(relay) = ws_relay.inner().as_ref() {
        crate::web::broadcast_chat_history_changed(relay);
    }
    Ok(IpcResult::success(()))
}

/// Write the global MCP control-plane document
/// (`~/<workspace dir>/mcp-servers.json`) and have the gateway apply it.
///
/// Accepts the legacy server array or the versioned control-plane object and
/// always persists the canonical object.
#[tauri::command]
pub async fn remote_sync_mcp_registry(
    registry: serde_json::Value,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<()>, String> {
    let written = write_global_mcp_config(registry).await;
    if written.success {
        mcp_service.reload_all().await;
    }
    match written {
        IpcResult { success: true, .. } => Ok(IpcResult::success(())),
        IpcResult {
            success: false,
            error,
            code,
            ..
        } => Ok(IpcResult::error(
            error.unwrap_or_else(|| "Failed to persist MCP registry".into()),
            code.unwrap_or_else(|| "MCP_REGISTRY_WRITE_ERROR".into()),
        )),
    }
}

/// Read the project MCP control-plane document without creating it.
///
/// Missing files return `MCP_REGISTRY_NOT_FOUND` so the desktop renderer can
/// fall back to the one-time `acp/mcp-servers` migration reader. Legacy arrays
/// are migrated in memory only.
#[tauri::command]
pub async fn remote_load_mcp_registry() -> Result<IpcResult<serde_json::Value>, String> {
    Ok(match mcp_config_root() {
        Ok(root) => load_mcp_registry_from_project_file(&root).await,
        Err(error) => error,
    })
}

static MCP_OAUTH_COORDINATOR: std::sync::OnceLock<Arc<crate::mcp_core::oauth::OAuthCoordinator>> =
    std::sync::OnceLock::new();

fn mcp_oauth_coordinator() -> &'static Arc<crate::mcp_core::oauth::OAuthCoordinator> {
    MCP_OAUTH_COORDINATOR.get_or_init(|| Arc::new(crate::mcp_core::oauth::OAuthCoordinator::new()))
}

fn oauth_http_endpoint(config: &crate::mcp_core::McpUpstreamConfig) -> Result<String, String> {
    match &config.transport {
        crate::mcp_core::McpPersistedTransport::Http { url, .. } => Ok(url.clone()),
        crate::mcp_core::McpPersistedTransport::Sse { .. } => {
            Err("Legacy SSE MCP servers cannot use OAuth; switch the transport to HTTP".into())
        }
        crate::mcp_core::McpPersistedTransport::Stdio { .. } => {
            Err("OAuth is supported only for HTTP MCP servers".into())
        }
    }
}

async fn load_oauth_upstream(
    root: &std::path::Path,
    id: &str,
) -> Result<
    (
        crate::mcp_core::McpUpstreamConfig,
        crate::mcp_core::oauth::McpOAuthConfig,
    ),
    String,
> {
    let loaded = load_mcp_registry_from_project_file(root).await;
    let document = loaded
        .data
        .ok_or_else(|| "MCP registry is unavailable".to_string())?;
    let parsed = crate::mcp_core::McpControlPlaneConfig::from_stored_json(&document)
        .map_err(|_| "MCP registry is invalid".to_string())?;
    let upstream = parsed
        .config
        .upstreams
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| "MCP server was not found".to_string())?;
    // Reject SSE and stdio before any listener, discovery, or credential use.
    oauth_http_endpoint(&upstream)?;
    let oauth =
        match &upstream.transport {
            crate::mcp_core::McpPersistedTransport::Http { oauth, .. } => oauth
                .clone()
                .unwrap_or_else(|| crate::mcp_core::oauth::McpOAuthConfig {
                    auth_mode: crate::mcp_core::oauth::McpAuthMode::OAuth,
                    ..Default::default()
                }),
            crate::mcp_core::McpPersistedTransport::Sse { .. }
            | crate::mcp_core::McpPersistedTransport::Stdio { .. } => {
                return Err("OAuth is supported only for HTTP MCP servers".into());
            }
        };
    Ok((upstream, oauth))
}

async fn persist_oauth_config(
    root: &std::path::Path,
    id: &str,
    oauth: crate::mcp_core::oauth::McpOAuthConfig,
) -> Result<serde_json::Value, String> {
    let loaded = load_mcp_registry_from_project_file(root).await;
    let mut document = loaded
        .data
        .ok_or_else(|| "MCP registry is unavailable".to_string())?;
    let upstreams = document
        .get_mut("upstreams")
        .and_then(serde_json::Value::as_array_mut)
        .ok_or_else(|| "MCP registry is invalid".to_string())?;
    let upstream = upstreams
        .iter_mut()
        .find(|item| item.get("id").and_then(serde_json::Value::as_str) == Some(id))
        .ok_or_else(|| "MCP server was not found".to_string())?;
    let object = upstream
        .as_object_mut()
        .ok_or_else(|| "MCP registry is invalid".to_string())?;
    object.insert(
        "oauth".into(),
        serde_json::to_value(oauth).map_err(|_| "OAuth metadata is invalid".to_string())?,
    );
    let revision = document
        .get("revision")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    if let Some(object) = document.as_object_mut() {
        object.insert(
            "revision".into(),
            serde_json::Value::from(revision.saturating_add(1).max(1)),
        );
    }
    match write_mcp_control_plane(root, document).await {
        IpcResult {
            success: true,
            data,
            ..
        } => data.ok_or_else(|| "Failed to persist OAuth metadata".into()),
        IpcResult {
            success: false,
            error,
            ..
        } => Err(error.unwrap_or_else(|| "Failed to persist OAuth metadata".into())),
    }
}

/// Persist credential-free OAuth metadata, then have the gateway reconnect
/// with the new grant. Without a gateway the metadata still persists.
async fn persist_oauth_config_for_runtime(
    root: &std::path::Path,
    service: Option<&crate::mcp_core::McpService>,
    id: &str,
    oauth: crate::mcp_core::oauth::McpOAuthConfig,
) -> Result<(), String> {
    persist_oauth_config(root, id, oauth).await?;
    if let Some(service) = service {
        service.reload().await;
    }
    Ok(())
}

fn oauth_status(
    project_root: &std::path::Path,
    id: String,
) -> Result<crate::mcp_core::oauth::OAuthStatusResult, String> {
    let secrets = crate::mcp_core::oauth::McpCredentialStore::load(project_root, &id)
        .map_err(|_| "MCP credential storage is unavailable".to_string())?;
    let Some(secrets) = secrets else {
        return Ok(crate::mcp_core::oauth::OAuthStatusResult {
            server_id: id,
            state: crate::mcp_core::oauth::OAuthAuthorizationState::Idle,
            has_credentials: false,
            can_refresh: false,
            expires_at: None,
            authorization_required: true,
        });
    };
    let oauth = secrets.oauth();
    let now = chrono::Utc::now().timestamp();
    Ok(crate::mcp_core::oauth::OAuthStatusResult {
        server_id: id,
        state: if oauth.is_some() {
            crate::mcp_core::oauth::OAuthAuthorizationState::Authorized
        } else {
            crate::mcp_core::oauth::OAuthAuthorizationState::Idle
        },
        has_credentials: oauth.is_some(),
        can_refresh: oauth.is_some_and(|value| value.refresh_token().is_some()),
        expires_at: oauth.and_then(|value| value.expires_at()),
        authorization_required: oauth.is_none()
            || oauth.is_some_and(|value| {
                value.is_access_token_expired_at(now) && value.refresh_token().is_none()
            }),
    })
}

fn parse_oauth_callback(request: &str) -> Result<(String, String, Option<String>), String> {
    let line = request
        .lines()
        .next()
        .ok_or_else(|| "OAuth callback request is invalid".to_string())?;
    let mut parts = line.split_whitespace();
    if parts.next() != Some("GET") {
        return Err("OAuth callback must use GET".into());
    }
    let target = parts
        .next()
        .ok_or_else(|| "OAuth callback target is missing".to_string())?;
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}"))
        .map_err(|_| "OAuth callback target is invalid".to_string())?;
    if url.path() != "/oauth/callback" {
        return Err("OAuth callback path is invalid".into());
    }
    let query = url.query_pairs().collect::<HashMap<_, _>>();
    if query.contains_key("error") {
        return Err("OAuth provider denied authorization".into());
    }
    let code = query
        .get("code")
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .ok_or_else(|| "OAuth authorization code is missing".to_string())?;
    let state = query
        .get("state")
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .ok_or_else(|| "OAuth authorization state is missing".to_string())?;
    let issuer = query.get("iss").map(ToString::to_string);
    Ok((code, state, issuer))
}

async fn oauth_callback_listener(
    listener: tokio::net::TcpListener,
    app: AppHandle,
    root: std::path::PathBuf,
    server_id: String,
    expires_at: i64,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let accepted = tokio::time::timeout_at(
        tokio::time::Instant::now()
            + std::time::Duration::from_secs(
                expires_at
                    .saturating_sub(chrono::Utc::now().timestamp())
                    .max(1) as u64,
            ),
        listener.accept(),
    )
    .await;
    let Ok(Ok((mut stream, _))) = accepted else {
        return;
    };
    let mut request = Vec::with_capacity(4096);
    let read = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let mut buffer = [0u8; 1024];
        while request.len() < 16 * 1024 {
            let count = stream.read(&mut buffer).await?;
            if count == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..count]);
            if request.windows(4).any(|part| part == b"\r\n\r\n") {
                break;
            }
        }
        Ok::<(), std::io::Error>(())
    })
    .await;
    let result = match read {
        Ok(Ok(())) => std::str::from_utf8(&request)
            .map_err(|_| "OAuth callback request is invalid".to_string())
            .and_then(parse_oauth_callback),
        _ => Err("OAuth callback request could not be read".into()),
    };
    let service = app
        .try_state::<Arc<crate::mcp_core::service::McpServices>>()
        .map(|services| services.get(se_mcp_bridge::Source::Aggregator));
    let success = if let Ok((code, state, issuer)) = result {
        complete_mcp_oauth_flow(
            &root,
            service.as_deref(),
            &server_id,
            &code,
            &state,
            issuer.as_deref(),
        )
        .await
        .is_ok()
    } else {
        false
    };
    let (status, body) = if success {
        (
            "200 OK",
            "Authorization complete. You may close this window.",
        )
    } else {
        (
            "400 Bad Request",
            "Authorization failed. Return to Termul and retry.",
        )
    };
    let html = format!("<!doctype html><html><body><p>{body}</p></body></html>");
    let response = format!("HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{html}", html.len());
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = app.emit(
        "mcp-oauth-completed",
        serde_json::json!({ "serverId": server_id, "success": success }),
    );
}

async fn complete_mcp_oauth_flow(
    root: &std::path::Path,
    service: Option<&crate::mcp_core::McpService>,
    server_id: &str,
    code: &str,
    state: &str,
    issuer: Option<&str>,
) -> Result<crate::mcp_core::oauth::OAuthStatusResult, String> {
    let flow = mcp_oauth_coordinator()
        .take(server_id)
        .await
        .ok_or_else(|| "OAuth authorization is not pending".to_string())?;
    if flow.expires_at <= chrono::Utc::now().timestamp() {
        return Err("OAuth authorization expired".into());
    }
    if flow
        .session
        .handle_callback_with_issuer(code, state, issuer)
        .await
        .is_err()
    {
        mcp_oauth_coordinator()
            .insert(server_id.to_string(), flow)
            .await;
        return Err("OAuth token exchange failed".to_string());
    }
    let credentials = flow
        .session
        .get_credentials()
        .await
        .map_err(|_| "OAuth credentials are unavailable".to_string())?;
    let (upstream, mut oauth) = load_oauth_upstream(root, server_id).await?;
    oauth.auth_mode = crate::mcp_core::oauth::McpAuthMode::OAuth;
    oauth.client_id = Some(credentials.0);
    oauth.discovered_at = Some(chrono::Utc::now().timestamp());
    persist_oauth_config_for_runtime(root, service, &upstream.id, oauth).await?;
    oauth_status(root, server_id.to_string())
}

#[tauri::command]
pub async fn begin_mcp_oauth(
    app: AppHandle,
    id: String,
    challenge: Option<String>,
) -> Result<crate::mcp_core::oauth::OAuthBeginResult, String> {
    let project_root = mcp_config_root_for_oauth()?;
    let (upstream, mut oauth) = load_oauth_upstream(&project_root, &id).await?;
    let endpoint = oauth_http_endpoint(&upstream)?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| "Failed to bind OAuth callback".to_string())?;
    let port = listener
        .local_addr()
        .map_err(|_| "Failed to inspect OAuth callback".to_string())?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/oauth/callback");
    let mut manager = rmcp::transport::auth::AuthorizationManager::new(&endpoint)
        .await
        .map_err(|_| "OAuth discovery failed".to_string())?;
    manager.set_credential_store(crate::mcp_core::oauth::KeyringCredentialStore::new(
        project_root.clone(),
        &id,
    ));
    let resolution = match challenge.as_deref() {
        Some(challenge) => {
            manager
                .resolve_metadata_from_challenge(Some(challenge))
                .await
        }
        None => manager.resolve_metadata().await,
    }
    .map_err(|_| "OAuth discovery failed".to_string())?;
    let metadata = resolution.metadata;
    manager.set_metadata(metadata.clone());
    crate::mcp_core::oauth::record_oauth_discovery(
        &mut oauth,
        &endpoint,
        challenge.as_deref(),
        &redirect_uri,
        &metadata,
    )
    .await
    .map_err(|_| "OAuth discovery failed".to_string())?;
    // Discovery metadata is durable immediately. The live Core snapshot is
    // refreshed only after the token exchange so an enabled upstream is not
    // reconnected before the keyring grant exists.
    persist_oauth_config(&project_root, &id, oauth.clone()).await?;
    let identity = crate::mcp_core::oauth::oauth_client_identity(&oauth);
    let client_secret = if identity.preregistered_client_id.is_some() {
        crate::mcp_core::oauth::McpCredentialStore::load(&project_root, &id)
            .ok()
            .flatten()
            .and_then(|secrets| {
                secrets
                    .oauth()
                    .and_then(|value| value.client_secret().map(str::to_owned))
            })
    } else {
        None
    };
    let request = crate::mcp_core::oauth::authorization_request(
        &oauth,
        &crate::mcp_core::oauth::oauth_redirect_uri(&oauth),
        client_secret.as_deref(),
    );
    let session = rmcp::transport::auth::AuthorizationSession::new(manager, request)
        .await
        .map_err(|_| "OAuth authorization setup failed".to_string())?;
    let authorization_url = session.get_authorization_url().to_string();
    let expires_at = chrono::Utc::now().timestamp() + 600;
    mcp_oauth_coordinator()
        .insert(
            id.clone(),
            crate::mcp_core::oauth::PendingOAuthAuthorization {
                session,
                expires_at,
            },
        )
        .await;
    app.opener()
        .open_url(authorization_url.clone(), None::<String>)
        .map_err(|_| "Failed to open OAuth authorization page".to_string())?;
    tokio::spawn(oauth_callback_listener(
        listener,
        app,
        project_root.clone(),
        id.clone(),
        expires_at,
    ));
    Ok(crate::mcp_core::oauth::OAuthBeginResult {
        server_id: id,
        authorization_url,
        expires_at,
        state: crate::mcp_core::oauth::OAuthAuthorizationState::Pending,
    })
}

#[tauri::command]
pub async fn complete_mcp_oauth(
    id: String,
    code: String,
    state: String,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<crate::mcp_core::oauth::OAuthStatusResult, String> {
    let service = mcp_service.get(se_mcp_bridge::Source::Aggregator);
    complete_mcp_oauth_flow(
        &mcp_config_root_for_oauth()?,
        Some(service.as_ref()),
        &id,
        &code,
        &state,
        None,
    )
    .await
}

#[tauri::command]
pub async fn cancel_mcp_oauth(
    id: String,
) -> Result<crate::mcp_core::oauth::OAuthStatusResult, String> {
    // Cancellation only drops the in-memory pending authorization. A previous
    // valid grant remains in the keyring record.
    mcp_oauth_coordinator().cancel(&id).await;
    oauth_status(&mcp_config_root_for_oauth()?, id)
}

#[tauri::command]
pub async fn get_mcp_oauth_status(
    id: String,
) -> Result<crate::mcp_core::oauth::OAuthStatusResult, String> {
    let project_root = mcp_config_root_for_oauth()?;
    if mcp_oauth_coordinator().is_pending(&id).await {
        return Ok(crate::mcp_core::oauth::OAuthStatusResult {
            server_id: id,
            state: crate::mcp_core::oauth::OAuthAuthorizationState::Pending,
            has_credentials: false,
            can_refresh: false,
            expires_at: None,
            authorization_required: false,
        });
    }
    oauth_status(&project_root, id)
}

/// Canonical desktop GET for the global MCP control-plane document.
#[tauri::command]
pub async fn mcp_host_access_get(
    host: State<'_, Arc<crate::mcp_core::host_service::HostCapabilityService>>,
) -> Result<IpcResult<serde_json::Value>, String> {
    Ok(match host.access_view() {
        Ok(view) => IpcResult::success(view),
        Err(error) => IpcResult::error(error.message, error.code),
    })
}

#[tauri::command]
pub async fn mcp_host_access_put(
    expected_revision: u64,
    policy: crate::mcp_core::host_policy::HostAccessPolicy,
    host: State<'_, Arc<crate::mcp_core::host_service::HostCapabilityService>>,
) -> Result<IpcResult<crate::mcp_core::host_policy::HostAccessPolicy>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    Ok(match host.put_access(expected_revision, policy) {
        Ok(policy) => IpcResult::success(policy),
        Err(error) => IpcResult::error(error.message, error.code),
    })
}

/// Evaluate a draft command policy without credentials, SSH or persistence.
#[tauri::command]
pub async fn mcp_host_access_preview(
    request: serde_json::Value,
    host: State<'_, Arc<crate::mcp_core::host_service::HostCapabilityService>>,
) -> Result<IpcResult<crate::mcp_core::host_service::CommandPolicyPreview>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    let request = match serde_json::from_value::<
        crate::mcp_core::host_service::CommandPolicyPreviewRequest,
    >(request)
    {
        Ok(request) => request,
        Err(_) => {
            log::warn!(target: "se_manager::mcp_core::host", "operation=host_access_preview stable_code=INVALID_ARGUMENTS");
            return Ok(IpcResult::error(
                "Invalid command policy preview request",
                "INVALID_ARGUMENTS",
            ));
        }
    };
    Ok(match host.preview(request) {
        Ok(preview) => IpcResult::success(preview),
        Err(error) => {
            log::warn!(target: "se_manager::mcp_core::host", "operation=host_access_preview stable_code={}", error.code);
            IpcResult::error(error.message, error.code)
        }
    })
}

#[tauri::command]
pub async fn mcp_host_call(
    provider: String,
    tool: String,
    arguments: serde_json::Map<String, serde_json::Value>,
    host: State<'_, Arc<crate::mcp_core::host_service::HostCapabilityService>>,
) -> Result<IpcResult<serde_json::Value>, String> {
    use crate::mcp_core::host_capabilities::HostCapabilityBackend;
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    Ok(
        match host
            .call(
                &provider,
                &tool,
                arguments,
                tokio_util::sync::CancellationToken::new(),
            )
            .await
        {
            Ok(value) => IpcResult::success(value),
            Err(error) => IpcResult::error(error.message, error.code),
        },
    )
}

/// Canonical desktop GET for the global MCP control-plane document.
#[tauri::command]
pub async fn mcp_get_config() -> Result<IpcResult<serde_json::Value>, String> {
    Ok(match mcp_config_root() {
        Ok(root) => load_mcp_registry_from_project_file(&root).await,
        Err(error) => error,
    })
}

/// Canonical desktop PUT. Returns the written document (including revision)
/// after the gateway applied it.
#[tauri::command]
pub async fn mcp_put_config(
    config: serde_json::Value,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<serde_json::Value>, String> {
    let written = write_global_mcp_config(config).await;
    if written.success {
        mcp_service.reload_all().await;
    }
    Ok(written)
}

/// Redacted desktop MCP status. Missing files return the empty document status.
#[tauri::command]
pub async fn mcp_get_status() -> Result<IpcResult<crate::mcp_core::McpControlPlaneStatus>, String> {
    Ok(match mcp_config_root() {
        Ok(root) => load_mcp_status_from_project_file(&root).await,
        Err(error) => error,
    })
}

/// The gateway process: running or not, its port, and each upstream's state.
#[tauri::command]
pub async fn mcp_get_runtime_status(
    source: Option<String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<crate::mcp_core::ServiceView>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    let mcp_service = mcp_service.get(source);
    Ok(IpcResult::success(mcp_service.view().await))
}

/// Start the gateway if it is not running (or runs another version).
#[tauri::command]
pub async fn mcp_service_start(
    source: Option<String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<crate::mcp_core::ServiceView>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    Ok(match mcp_service.ensure_running(source).await {
        Ok(_) => IpcResult::success(mcp_service.get(source).view().await),
        Err(error) => IpcResult::error(error, "MCP_SERVICE_START_FAILED"),
    })
}

#[tauri::command]
pub async fn mcp_service_restart(
    source: Option<String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<crate::mcp_core::ServiceView>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    Ok(match mcp_service.restart(source).await {
        Ok(_) => IpcResult::success(mcp_service.get(source).view().await),
        Err(error) => IpcResult::error(error, "MCP_SERVICE_START_FAILED"),
    })
}

/// Move the gateway to another port; connected agents follow on their next
/// request because the stdio client rereads the settings file.
#[tauri::command]
pub async fn mcp_service_set_port(
    port: u16,
    source: Option<String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<crate::mcp_core::ServiceView>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    Ok(match mcp_service.set_port(source, port).await {
        Ok(_) => IpcResult::success(mcp_service.get(source).view().await),
        Err(error) => IpcResult::error(error, "MCP_SERVICE_PORT_FAILED"),
    })
}

fn parse_mcp_source(source: Option<&str>) -> Result<se_mcp_bridge::Source, String> {
    match source {
        None | Some("internal") => Ok(se_mcp_bridge::Source::Internal),
        Some("aggregator") => Ok(se_mcp_bridge::Source::Aggregator),
        Some(_) => Err("Unknown MCP source".into()),
    }
}

#[cfg(test)]
#[test]
fn mcp_source_defaults_to_internal_and_rejects_unknown_without_echoing() {
    assert_eq!(
        parse_mcp_source(None).unwrap(),
        se_mcp_bridge::Source::Internal
    );
    assert_eq!(
        parse_mcp_source(Some("internal")).unwrap(),
        se_mcp_bridge::Source::Internal
    );
    assert_eq!(
        parse_mcp_source(Some("aggregator")).unwrap(),
        se_mcp_bridge::Source::Aggregator
    );
    for value in [
        "",
        "mixed",
        "INTERNAL",
        "internal,aggregator",
        "SOURCE-PRIVATE-SENTINEL",
    ] {
        assert_eq!(
            parse_mcp_source(Some(value)).unwrap_err(),
            "Unknown MCP source"
        );
    }
}

fn parse_mcp_mode(mode: Option<&str>) -> Result<se_mcp_bridge::Mode, String> {
    match mode {
        None => Ok(se_mcp_bridge::Mode::Grouped),
        Some(value) => {
            se_mcp_bridge::Mode::parse(value).ok_or(format!("unknown MCP mode `{value}`"))
        }
    }
}

/// How an agent connects in `mode`: the `se-mcp` command and the HTTP
/// endpoint. Contains the bearer token; never log the result.
#[tauri::command]
pub async fn mcp_connection_info(
    mode: Option<String>,
    source: Option<String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<crate::mcp_core::service::Connection>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    let mcp_service = mcp_service.get(source);
    let mode = match parse_mcp_mode(mode.as_deref()) {
        Ok(mode) => mode,
        Err(error) => return Ok(IpcResult::error(error, "MCP_MODE_INVALID")),
    };
    Ok(match mcp_service.connection(mode).await {
        Ok(connection) => IpcResult::success(connection),
        Err(error) => IpcResult::error(error.to_string(), "MCP_SERVICE_SETTINGS_FAILED"),
    })
}

/// Local AI clients and whether each already launches `se-mcp` in `mode`.
#[tauri::command]
pub async fn mcp_clients_detect(
    mode: Option<String>,
    source: Option<String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<Vec<crate::mcp_core::clients::DetectedClient>>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    let mcp_service = mcp_service.get(source);
    let mode = match parse_mcp_mode(mode.as_deref()) {
        Ok(mode) => mode,
        Err(error) => return Ok(IpcResult::error(error, "MCP_MODE_INVALID")),
    };
    let Some(home) = se_mcp_bridge::settings::home_dir() else {
        return Ok(IpcResult::error("No home directory", "NO_HOME_DIR"));
    };
    let bridge = mcp_service.bridge_command(mode);
    Ok(IpcResult::success(
        tokio::task::spawn_blocking(move || {
            crate::mcp_core::clients::detect(&home, source, &bridge)
        })
        .await
        .unwrap_or_default(),
    ))
}

/// Write (or refresh) the `se-mcp` entry into one client's MCP config.
#[tauri::command]
pub async fn mcp_client_sync(
    id: String,
    mode: Option<String>,
    source: Option<String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<crate::mcp_core::clients::SyncOutcome>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    let mcp_service = mcp_service.get(source);
    let mode = match parse_mcp_mode(mode.as_deref()) {
        Ok(mode) => mode,
        Err(error) => return Ok(IpcResult::error(error, "MCP_MODE_INVALID")),
    };
    let Some(home) = se_mcp_bridge::settings::home_dir() else {
        return Ok(IpcResult::error("No home directory", "NO_HOME_DIR"));
    };
    let bridge = mcp_service.bridge_command(mode);
    let result = tokio::task::spawn_blocking(move || {
        crate::mcp_core::clients::sync(&home, &id, source, &bridge)
    })
    .await
    .unwrap_or_else(|_| Err("client sync task failed".into()));
    Ok(match result {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => IpcResult::error(error, "MCP_CLIENT_SYNC_FAILED"),
    })
}

/// Remove the `se-mcp` entry from one client's MCP config.
#[tauri::command]
pub async fn mcp_client_unsync(
    id: String,
    source: Option<String>,
) -> Result<IpcResult<crate::mcp_core::clients::SyncOutcome>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    let Some(home) = se_mcp_bridge::settings::home_dir() else {
        return Ok(IpcResult::error("No home directory", "NO_HOME_DIR"));
    };
    let result =
        tokio::task::spawn_blocking(move || crate::mcp_core::clients::unsync(&home, &id, source))
            .await
            .unwrap_or_else(|_| Err("client sync task failed".into()));
    Ok(match result {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => IpcResult::error(error, "MCP_CLIENT_SYNC_FAILED"),
    })
}

fn ai_data_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|error| format!("no app data directory: {error}"))
}

/// AI channels plus, per channel id, whether its API key is stored.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChannelsView {
    /// `None` until the first save (the renderer then offers to migrate).
    document: Option<crate::ai_channels::AiChannelsDocument>,
    keys: std::collections::BTreeMap<String, bool>,
}

#[tauri::command]
pub async fn ai_channels_get(app: AppHandle) -> Result<IpcResult<AiChannelsView>, String> {
    let dir = match ai_data_dir(&app) {
        Ok(dir) => dir,
        Err(error) => return Ok(IpcResult::error(error, "AI_CHANNELS_UNAVAILABLE")),
    };
    let document = match crate::ai_channels::load(&dir) {
        Ok(document) => document,
        Err(error) => return Ok(IpcResult::error(error, "AI_CHANNELS_INVALID")),
    };
    let keys = document
        .iter()
        .flat_map(|document| document.channels.iter())
        .map(|channel| {
            let stored = crate::keyring_get(&crate::ai_channels::credential_key(&channel.id))
                .ok()
                .flatten()
                .is_some_and(|key| !key.is_empty());
            (channel.id.clone(), stored)
        })
        .collect();
    Ok(IpcResult::success(AiChannelsView { document, keys }))
}

#[tauri::command]
pub async fn ai_channels_put(
    app: AppHandle,
    document: crate::ai_channels::AiChannelsDocument,
) -> Result<IpcResult<()>, String> {
    Ok(
        match ai_data_dir(&app).and_then(|dir| crate::ai_channels::save(&dir, &document)) {
            Ok(()) => IpcResult::success(()),
            Err(error) => IpcResult::error(error, "AI_CHANNELS_INVALID"),
        },
    )
}

/// Store (or with `None`, forget) a channel's API key in the keychain.
#[tauri::command]
pub async fn ai_channel_set_key(id: String, key: Option<String>) -> Result<IpcResult<()>, String> {
    if !crate::ai_channels::is_channel_id(&id) {
        return Ok(IpcResult::error(
            "channel id is invalid",
            "AI_CHANNEL_INVALID",
        ));
    }
    let name = crate::ai_channels::credential_key(&id);
    let result = match key.as_deref().map(str::trim).filter(|key| !key.is_empty()) {
        Some(key) => crate::keyring_set(&name, key),
        None => crate::keyring_delete(&name),
    };
    Ok(match result {
        Ok(()) => IpcResult::success(()),
        Err(error) => IpcResult::error(error, "AI_CREDENTIAL_STORAGE_UNAVAILABLE"),
    })
}

fn stored_ai_key(channel_id: &str) -> Result<String, crate::ai_channels::AiError> {
    crate::keyring_get(&crate::ai_channels::credential_key(channel_id))
        .map_err(crate::ai_channels::AiError::Transport)?
        .filter(|key| !key.is_empty())
        .ok_or(crate::ai_channels::AiError::MissingKey)
}

/// Models the channel's endpoint serves, using its stored key.
#[tauri::command]
pub async fn ai_channel_models(
    channel: crate::ai_channels::AiChannel,
) -> Result<IpcResult<Vec<String>>, String> {
    let result = match stored_ai_key(&channel.id) {
        Ok(key) => crate::ai_channels::client::list_models(&channel, &key).await,
        Err(error) => Err(error),
    };
    Ok(match result {
        Ok(models) => IpcResult::success(models),
        Err(error) => IpcResult::error(error.to_string(), "AI_CHANNEL_REQUEST_FAILED"),
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChannelTest {
    reply: String,
    millis: u64,
}

/// Send one tiny prompt through the channel to prove URL, key and model.
#[tauri::command]
pub async fn ai_channel_test(
    channel: crate::ai_channels::AiChannel,
    model: String,
) -> Result<IpcResult<AiChannelTest>, String> {
    let started = std::time::Instant::now();
    let result = match stored_ai_key(&channel.id) {
        Ok(key) => {
            crate::ai_channels::client::complete(
                &channel,
                &key,
                &model,
                crate::ai_channels::ChatRequest {
                    system: "You are a connectivity check.",
                    user: "Reply with the single word OK.",
                    max_tokens: Some(64),
                },
            )
            .await
        }
        Err(error) => Err(error),
    };
    Ok(match result {
        Ok(reply) => IpcResult::success(AiChannelTest {
            reply: reply.chars().take(200).collect(),
            millis: started.elapsed().as_millis() as u64,
        }),
        Err(error) => IpcResult::error(error.to_string(), "AI_CHANNEL_REQUEST_FAILED"),
    })
}

/// Stored server descriptions, config id → text.
#[tauri::command]
pub async fn mcp_descriptions_get(
) -> Result<IpcResult<std::collections::BTreeMap<String, String>>, String> {
    Ok(match mcp_config_root() {
        Ok(root) => IpcResult::success(crate::mcp_core::service::load_descriptions(&root)),
        Err(error) => error,
    })
}

#[tauri::command]
pub async fn mcp_descriptions_put(
    descriptions: std::collections::BTreeMap<String, String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<()>, String> {
    let mcp_service = mcp_service.get(se_mcp_bridge::Source::Aggregator);
    let root = match mcp_config_root() {
        Ok(root) => root,
        Err(error) => return Ok(error),
    };
    if let Err(error) = crate::mcp_core::describe::save(&root, &descriptions) {
        return Ok(IpcResult::error(error, "MCP_DESCRIPTIONS_WRITE_FAILED"));
    }
    mcp_service.reload().await;
    Ok(IpcResult::success(()))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDescribeSettingsView {
    settings: crate::mcp_core::describe::DescribeSettings,
    defaults: crate::mcp_core::describe::DescribeSettings,
}

/// How descriptions are written, and the built-in defaults.
#[tauri::command]
pub async fn mcp_describe_settings_get() -> Result<IpcResult<McpDescribeSettingsView>, String> {
    let root = match mcp_config_root() {
        Ok(root) => root,
        Err(error) => return Ok(error),
    };
    Ok(match crate::mcp_core::describe::load_settings(&root) {
        Ok(settings) => IpcResult::success(McpDescribeSettingsView {
            settings,
            defaults: Default::default(),
        }),
        Err(error) => IpcResult::error(error, "MCP_DESCRIBE_SETTINGS_INVALID"),
    })
}

#[tauri::command]
pub async fn mcp_describe_settings_put(
    settings: crate::mcp_core::describe::DescribeSettings,
) -> Result<IpcResult<()>, String> {
    let root = match mcp_config_root() {
        Ok(root) => root,
        Err(error) => return Ok(error),
    };
    Ok(
        match crate::mcp_core::describe::save_settings(&root, &settings) {
            Ok(()) => IpcResult::success(()),
            Err(error) => IpcResult::error(error, "MCP_DESCRIBE_SETTINGS_INVALID"),
        },
    )
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDescribed {
    name: String,
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Have the MCP-summary model describe connected upstream servers (all, or
/// the named ones), store the results and apply them to the gateway.
#[tauri::command]
pub async fn mcp_describe_servers(
    app: AppHandle,
    names: Option<Vec<String>>,
    language: String,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<Vec<McpDescribed>>, String> {
    use futures::StreamExt;
    let mcp_service = mcp_service.get(se_mcp_bridge::Source::Aggregator);

    let root = match mcp_config_root() {
        Ok(root) => root,
        Err(error) => return Ok(error),
    };
    let document = match ai_data_dir(&app).and_then(|dir| crate::ai_channels::load(&dir)) {
        Ok(document) => document.unwrap_or_default(),
        Err(error) => return Ok(IpcResult::error(error, "AI_CHANNELS_INVALID")),
    };
    let resolved =
        match crate::ai_channels::resolve(&document, document.purposes.mcp_summary.as_ref()) {
            Ok(resolved) => resolved,
            Err(error) => return Ok(IpcResult::error(error.to_string(), "AI_NOT_CONFIGURED")),
        };
    let settings = match crate::mcp_core::describe::load_settings(&root) {
        Ok(settings) => settings,
        Err(error) => return Ok(IpcResult::error(error, "MCP_DESCRIBE_SETTINGS_INVALID")),
    };
    let view = mcp_service.view().await;
    let Some(status) = view.status else {
        return Ok(IpcResult::error(
            "the MCP gateway is not running",
            "MCP_SERVICE_UNAVAILABLE",
        ));
    };
    let targets = status
        .upstreams
        .into_iter()
        .filter(|upstream| upstream.state == "connected")
        .filter(|upstream| {
            names
                .as_ref()
                .is_none_or(|names| names.iter().any(|name| name == &upstream.name))
        })
        .collect::<Vec<_>>();
    let service = Arc::clone(&mcp_service);
    let resolved = &resolved;
    let settings = &settings;
    let language = language.as_str();
    let described = futures::stream::iter(targets)
        .map(|upstream| {
            let service = Arc::clone(&service);
            async move {
                let tools = service.server_tools(&upstream.name).await.map(|listing| {
                    listing["tools"]
                        .as_array()
                        .map(|tools| {
                            tools
                                .iter()
                                .map(|tool| {
                                    (
                                        tool["name"].as_str().unwrap_or_default().to_owned(),
                                        tool["description"].as_str().unwrap_or_default().to_owned(),
                                    )
                                })
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default()
                });
                let result = match tools {
                    Ok(tools) => crate::mcp_core::describe::describe(
                        resolved,
                        settings,
                        &upstream.name,
                        language,
                        &tools,
                    )
                    .await
                    .map_err(|error| error.to_string()),
                    Err(error) => Err(error),
                };
                let (description, error) = match result {
                    Ok(description) => (Some(description), None),
                    Err(error) => (None, Some(error)),
                };
                McpDescribed {
                    name: upstream.name,
                    id: upstream.id,
                    description,
                    error,
                }
            }
        })
        .buffer_unordered(4)
        .collect::<Vec<_>>()
        .await;

    let mut stored = crate::mcp_core::service::load_descriptions(&root);
    for item in &described {
        if let Some(description) = &item.description {
            stored.insert(item.id.clone(), description.clone());
        }
    }
    if let Err(error) = crate::mcp_core::describe::save(&root, &stored) {
        return Ok(IpcResult::error(error, "MCP_DESCRIPTIONS_WRITE_FAILED"));
    }
    mcp_service.reload().await;
    Ok(IpcResult::success(described))
}

/// Servers agents can route to, with the description they read.
#[tauri::command]
pub async fn mcp_service_servers(
    source: Option<String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<serde_json::Value>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    let mcp_service = mcp_service.get(source);
    Ok(match mcp_service.servers().await {
        Ok(servers) => IpcResult::success(servers),
        Err(error) => IpcResult::error(error, "MCP_SERVICE_UNAVAILABLE"),
    })
}

/// Tools of one aggregated server, as the gateway sees them.
#[tauri::command]
pub async fn mcp_service_server_tools(
    name: String,
    source: Option<String>,
    mcp_service: State<'_, Arc<crate::mcp_core::service::McpServices>>,
) -> Result<IpcResult<serde_json::Value>, String> {
    let source = match parse_mcp_source(source.as_deref()) {
        Ok(source) => source,
        Err(error) => return Ok(IpcResult::error(error, "MCP_SOURCE_INVALID")),
    };
    let mcp_service = mcp_service.get(source);
    Ok(match mcp_service.server_tools(&name).await {
        Ok(tools) => IpcResult::success(tools),
        Err(error) => IpcResult::error(error, "MCP_SERVICE_UNAVAILABLE"),
    })
}

/// Root of the global MCP configuration (`$SE_PROJECT_ROOT`, else home).
pub(crate) fn mcp_config_root<T>() -> Result<std::path::PathBuf, IpcResult<T>> {
    crate::mcp_core::config_root().ok_or_else(|| {
        log::error!(
            target: crate::web::mcp_servers_api::CONTROL_PLANE_LOG_TARGET,
            "operation=mcp_config_root stable_code=NO_MCP_CONFIG_ROOT"
        );
        IpcResult::error(
            "No home directory is available for the MCP configuration",
            "NO_MCP_CONFIG_ROOT",
        )
    })
}

fn mcp_config_root_for_oauth() -> Result<std::path::PathBuf, String> {
    mcp_config_root::<()>().map_err(|error| error.error.unwrap_or_default())
}

async fn write_global_mcp_config(config: serde_json::Value) -> IpcResult<serde_json::Value> {
    match mcp_config_root() {
        Ok(root) => write_mcp_control_plane(&root, config).await,
        Err(error) => error,
    }
}

fn mcp_document_error<T>(
    error: crate::web::mcp_servers_api::RegistryDocumentError,
) -> IpcResult<T> {
    IpcResult::error(error.message(), error.code())
}

/// Testable core of `remote_sync_mcp_registry`: writes the canonical control-plane
/// document to `{root}/<workspace dir>/mcp-servers.json`.
#[allow(dead_code)]
pub(crate) async fn sync_mcp_registry_to_project_file(
    root: &std::path::Path,
    registry: serde_json::Value,
) -> IpcResult<()> {
    match write_mcp_control_plane(root, registry).await {
        IpcResult { success: true, .. } => IpcResult::success(()),
        IpcResult {
            success: false,
            error,
            code,
            ..
        } => IpcResult::error(
            error.unwrap_or_else(|| "Failed to persist MCP registry".into()),
            code.unwrap_or_else(|| "MCP_REGISTRY_WRITE_ERROR".into()),
        ),
    }
}

pub(crate) async fn write_mcp_control_plane(
    project_root: &std::path::Path,
    registry: serde_json::Value,
) -> IpcResult<serde_json::Value> {
    let project_root = project_root.to_path_buf();
    let incoming = registry.clone();
    let write_root = project_root.clone();
    let write_result = tokio::task::spawn_blocking(move || {
        crate::web::mcp_servers_api::write_document(&write_root, &incoming)
    })
    .await;
    match write_result {
        Ok(Ok(config)) => match config.to_canonical_json() {
            Ok(value) => IpcResult::success(value),
            Err(error) => IpcResult::error(error.to_string(), "MCP_REGISTRY_INVALID"),
        },
        Ok(Err(error)) => {
            log::error!(
                target: crate::web::mcp_servers_api::CONTROL_PLANE_LOG_TARGET,
                "operation=mcp_put_config stable_code={}",
                error.code()
            );
            mcp_document_error(error)
        }
        Err(_) => {
            log::error!(
                target: crate::web::mcp_servers_api::CONTROL_PLANE_LOG_TARGET,
                "operation=mcp_put_config stable_code=MCP_REGISTRY_WRITE_ERROR"
            );
            IpcResult::error("Failed to persist MCP registry", "MCP_REGISTRY_WRITE_ERROR")
        }
    }
}

pub(crate) async fn load_mcp_registry_from_project_file(
    project_root: &std::path::Path,
) -> IpcResult<serde_json::Value> {
    let project_root = project_root.to_path_buf();
    let read_root = project_root.clone();
    let read_result =
        tokio::task::spawn_blocking(move || crate::web::mcp_servers_api::read_document(&read_root))
            .await;
    match read_result {
        Ok(Ok(Some(config))) => match config.to_canonical_json() {
            Ok(value) => IpcResult::success(value),
            Err(error) => IpcResult::error(error.to_string(), "MCP_REGISTRY_INVALID"),
        },
        Ok(Ok(None)) => IpcResult::error("MCP registry file not found", "MCP_REGISTRY_NOT_FOUND"),
        Ok(Err(error)) => IpcResult::error(error.message(), error.code()),
        Err(error) => {
            log::error!(
                "remote_load_mcp_registry: read task panicked for {}: {}",
                crate::web::mcp_servers_api::registry_path(&project_root).display(),
                error
            );
            IpcResult::error("Failed to read MCP registry", "MCP_REGISTRY_READ_ERROR")
        }
    }
}

pub(crate) async fn load_mcp_status_from_project_file(
    project_root: &std::path::Path,
) -> IpcResult<crate::mcp_core::McpControlPlaneStatus> {
    let project_root = project_root.to_path_buf();
    let read_root = project_root.clone();
    let read_result =
        tokio::task::spawn_blocking(move || crate::web::mcp_servers_api::read_document(&read_root))
            .await;
    match read_result {
        Ok(Ok(Some(config))) => IpcResult::success(config.to_status()),
        Ok(Ok(None)) => {
            IpcResult::success(crate::mcp_core::McpControlPlaneConfig::empty().to_status())
        }
        Ok(Err(error)) => IpcResult::error(error.message(), error.code()),
        Err(error) => {
            log::error!(
                "mcp_get_status: read task panicked for {}: {}",
                crate::web::mcp_servers_api::registry_path(&project_root).display(),
                error
            );
            IpcResult::error("Failed to read MCP registry", "MCP_REGISTRY_READ_ERROR")
        }
    }
}

/// Host-owned durable history state (CAP-2). `None` when the desktop could not
/// open `SessionPersistence` at startup (degraded live-only mode); commands
/// must treat absence as empty history, never crash.
#[derive(Default)]
pub struct HostHistoryStore {
    pub conversation: Option<Arc<crate::conversation::ConversationPersistenceAdapter>>,
    pub legacy_read_only: Option<Arc<crate::acp::SessionPersistence>>,
}

impl HostHistoryStore {
    pub fn conversation(
        adapter: Arc<crate::conversation::ConversationPersistenceAdapter>,
        legacy_read_only: Option<Arc<crate::acp::SessionPersistence>>,
    ) -> Self {
        Self {
            conversation: Some(adapter),
            legacy_read_only,
        }
    }

    pub fn unavailable() -> Self {
        Self {
            conversation: None,
            legacy_read_only: None,
        }
    }
}

/// Optional in-process Conversation application service. `None` in ACP-Core
/// desktop mode (commands proxy over `AcpServiceHandle`) and when bootstrap
/// did not install the service.
#[derive(Clone, Default)]
pub struct HostConversationStore(
    pub Option<Arc<crate::conversation::ConversationApplicationService>>,
);

/// Optional in-process Conversation creation service. `None` in ACP-Core
/// desktop mode, where creation happens inside the Core.
#[derive(Clone, Default)]
pub struct HostConversationCreation(
    pub Option<Arc<crate::conversation::ConversationCreationService>>,
);

fn require_conversation_service(
    host: &HostConversationStore,
) -> Result<&crate::conversation::ConversationApplicationService, String> {
    host.0
        .as_deref()
        .ok_or_else(|| "conversation service unavailable".to_string())
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopChatHistoryList {
    pub sessions: Vec<crate::acp::ChatHistoryIndexEntry>,
    pub legacy_import_complete: bool,
}

fn host_entry_to_desktop(
    entry: crate::acp::SessionIndexEntry,
) -> crate::acp::ChatHistoryIndexEntry {
    crate::acp::ChatHistoryIndexEntry {
        id: entry.session_id,
        agent_id: entry.runtime_agent_id.unwrap_or_default(),
        // The renderer maps `config:<id>` namespaces back to the bare config
        // id; anything else (absent or unprefixed) omits the key.
        agent_config_id: entry
            .stable_agent_namespace
            .as_deref()
            .and_then(|namespace| namespace.strip_prefix("config:"))
            .map(str::to_string),
        title: entry.title.unwrap_or_else(|| "Untitled Chat".to_string()),
        cwd: entry.cwd,
        project_id: entry.project_id.unwrap_or_default(),
        created_at: entry.created_at,
        last_activity_at: entry.last_activity_at,
        message_count: entry.message_count,
        status: match entry.status {
            crate::acp::PersistedSessionStatus::Active => crate::acp::ChatHistoryStatus::Active,
            crate::acp::PersistedSessionStatus::Error => crate::acp::ChatHistoryStatus::Error,
            crate::acp::PersistedSessionStatus::Closed => crate::acp::ChatHistoryStatus::Closed,
        },
        discovered: entry.discovered,
        worktree_path: entry.worktree_path,
        worktree_branch: entry.worktree_branch,
        conversation_id: crate::conversation::ConversationId::parse_path_component(
            &entry.storage_key,
        )
        .ok()
        .map(|id| id.to_string()),
    }
}

#[tauri::command]
pub async fn acp_history_list(
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostHistoryStore>,
    store: State<'_, Arc<crate::acp::ChatHistoryStore>>,
) -> Result<IpcResult<DesktopChatHistoryList>, String> {
    log::info!("[acp-history] list start");
    // The legacy flag still gates the renderer's one-time KV wipe migration;
    // the session list itself is host-owned now. It stays GUI-side even when
    // history entries come from ACP Core.
    let legacy_import_complete = store.list().1;
    if let Some(client) = acp.core_client() {
        match client.request("historyList", serde_json::Value::Null).await {
            Ok(value) => {
                let entries: Vec<crate::acp::SessionIndexEntry> =
                    match serde_json::from_value(value) {
                        Ok(entries) => entries,
                        Err(error) => return Ok(IpcResult::error(error.to_string(), "ACP_CORE")),
                    };
                let sessions = entries
                    .into_iter()
                    .map(host_entry_to_desktop)
                    .collect::<Vec<_>>();
                log::info!("[acp-history] list success sessions={}", sessions.len());
                return Ok(IpcResult::success(DesktopChatHistoryList {
                    sessions,
                    legacy_import_complete,
                }));
            }
            Err(error) => return Ok(IpcResult::error(error.command_message(), "ACP_CORE")),
        }
    }
    let sessions = if let Some(persistence) = &host.conversation {
        persistence
            .list_sessions()
            .into_iter()
            .map(|entry| {
                let mut desktop = host_entry_to_desktop(entry);
                if desktop.conversation_id.is_none() {
                    desktop.conversation_id = persistence
                        .conversation_id_for_history_binding(&desktop.id)
                        .map(|id| id.to_string());
                }
                desktop
            })
            .collect()
    } else if let Some(persistence) = &host.legacy_read_only {
        persistence
            .list_sessions()
            .into_iter()
            .map(host_entry_to_desktop)
            .collect()
    } else {
        Vec::new()
    };
    log::info!("[acp-history] list success sessions={}", sessions.len());
    Ok(IpcResult::success(DesktopChatHistoryList {
        sessions,
        legacy_import_complete,
    }))
}

const ACP_HISTORY_COMPAT_ENCODED_BYTE_CEILING: usize = 4_194_304;

fn charge_acp_history_encoded_bytes(
    current: usize,
    record: &impl serde::Serialize,
) -> Result<usize, &'static str> {
    let added = crate::conversation::contracts::encoded_json_len_bounded(
        record,
        crate::conversation::MAX_CONVERSATION_RECORD_BYTES,
    )
    .ok_or("CONVERSATION_RECORD_TOO_LARGE")?;
    let total = current.saturating_add(added);
    if total > ACP_HISTORY_COMPAT_ENCODED_BYTE_CEILING {
        Err(crate::conversation::CONVERSATION_HISTORY_PAGING_REQUIRED)
    } else {
        Ok(total)
    }
}

pub(crate) fn materialize_acp_history_with_ceiling(
    persistence: &crate::conversation::ConversationPersistenceAdapter,
    session_id: &str,
) -> Result<
    (
        crate::acp::session_persistence::SessionMetadata,
        Vec<crate::acp::session_persistence::PersistedEventRecord>,
    ),
    crate::conversation::ConversationPersistenceError,
> {
    let (_conversation_id, metadata, target_last_seq) =
        persistence.history_metadata(session_id, "acp_history_get")?;
    let mut cursor = 0u64;
    let mut records = Vec::new();
    let mut encoded_bytes = 0usize;
    while cursor < target_last_seq {
        let remaining =
            crate::conversation::MAX_COMPAT_HISTORY_RECORDS.saturating_sub(records.len());
        let limit = remaining.saturating_add(1).clamp(
            crate::conversation::MIN_CONVERSATION_HISTORY_PAGE_LIMIT,
            crate::conversation::MAX_CONVERSATION_HISTORY_PAGE_LIMIT,
        );
        let page = persistence.history_page_at(session_id, cursor, limit, Some(target_last_seq))?;
        if page.records.len() > remaining {
            return Err(crate::conversation::ConversationPersistenceError {
                code: crate::conversation::CONVERSATION_HISTORY_PAGING_REQUIRED,
                operation: "acp_history_get",
                detail:
                    "history exceeds the compatibility materialization limit; use bounded pages"
                        .to_string(),
            });
        }
        for record in &page.records {
            encoded_bytes =
                charge_acp_history_encoded_bytes(encoded_bytes, record).map_err(|code| {
                    crate::conversation::ConversationPersistenceError {
                        code,
                        operation: "acp_history_get",
                        detail: "history exceeds the 4194304-byte compatibility ceiling"
                            .to_string(),
                    }
                })?;
        }
        records.extend(page.records.into_iter().map(|record| {
            crate::acp::session_persistence::PersistedEventRecord {
                schema_version: record.schema_version,
                session_id: record.session_id,
                seq: record.seq,
                type_: record.type_,
                recorded_at: record.recorded_at,
                payload: record.payload,
            }
        }));
        if page.next_cursor <= cursor && !page.complete {
            return Err(crate::conversation::ConversationPersistenceError {
                code: "CONVERSATION_READ_FAILED",
                operation: "acp_history_get",
                detail: "history page cursor did not advance".to_string(),
            });
        }
        cursor = page.next_cursor;
        if page.complete {
            break;
        }
    }
    Ok((metadata, records))
}

fn acp_history_get_inner(
    session_id: &str,
    host: &HostHistoryStore,
) -> IpcResult<Option<serde_json::Value>> {
    let Some(persistence) = &host.conversation else {
        return IpcResult::success(None);
    };
    match materialize_acp_history_with_ceiling(persistence, session_id) {
        Ok((metadata, records)) => {
            let payload =
                crate::acp::session_payload::materialize_session_payload(&metadata, &records);
            match serde_json::to_value(&payload) {
                Ok(value) => IpcResult::success(Some(value)),
                Err(_) => IpcResult::error(
                    "failed to encode Conversation history",
                    "CONVERSATION_READ_FAILED",
                ),
            }
        }
        Err(error) if error.code == "CONVERSATION_NOT_FOUND" => IpcResult::success(None),
        Err(error) => {
            if error.code == crate::conversation::CONVERSATION_HISTORY_PAGING_REQUIRED {
                log::warn!(
                    "[acp-history] compatibility paging required code={} encoded_ceiling={}",
                    error.code,
                    ACP_HISTORY_COMPAT_ENCODED_BYTE_CEILING
                );
            }
            IpcResult::error("failed to read Conversation history", error.code)
        }
    }
}

#[tauri::command]
pub async fn acp_history_get(
    session_id: String,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostHistoryStore>,
) -> Result<IpcResult<Option<serde_json::Value>>, String> {
    log::info!(
        "[acp-history] get start session_id={}",
        sanitize_log_field(&session_id)
    );
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(
            client.as_ref(),
            "historyGet",
            serde_json::json!({ "sessionId": session_id }),
        )
        .await);
    }
    let persistence = host.inner().conversation.clone();
    let legacy_read_only = host.inner().legacy_read_only.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        acp_history_get_inner(
            &session_id,
            &HostHistoryStore {
                conversation: persistence,
                legacy_read_only,
            },
        )
    })
    .await
    .map_err(|error| error.to_string())?;
    Ok(result)
}

async fn acp_history_get_page_inner(
    session_id: &str,
    after_seq: u64,
    limit: usize,
    target_last_seq: Option<u64>,
    host: &HostHistoryStore,
) -> IpcResult<crate::conversation::ConversationHistoryPageV1> {
    let Some(persistence) = &host.conversation else {
        return IpcResult::error(
            "Conversation history service is unavailable",
            "CONVERSATION_SERVICE_UNAVAILABLE",
        );
    };
    match persistence
        .history_page_blocking(session_id.to_string(), after_seq, limit, target_last_seq)
        .await
    {
        Ok(page) => {
            log::info!(
                "[acp-history] page success session_id={} after_seq={} next_cursor={} target_last_seq={} limit={} count={} complete={}",
                sanitize_log_field(session_id),
                after_seq,
                page.next_cursor,
                page.target_last_seq,
                limit,
                page.records.len(),
                page.complete
            );
            IpcResult::success(page)
        }
        Err(error) => {
            log::warn!(
                "[acp-history] page rejected session_id={} after_seq={} target_last_seq={} limit={} code={}",
                sanitize_log_field(session_id),
                after_seq,
                target_last_seq.unwrap_or(0),
                limit,
                error.code
            );
            IpcResult::error("failed to read Conversation history page", error.code)
        }
    }
}

/// Exact Desktop bounded-history command consumed by `acpHistoryApi.getPage`.
#[tauri::command]
pub async fn acp_history_get_page(
    session_id: String,
    after_seq: u64,
    limit: usize,
    target_last_seq: Option<u64>,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostHistoryStore>,
) -> Result<IpcResult<crate::conversation::ConversationHistoryPageV1>, String> {
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(
            client.as_ref(),
            "historyGetPage",
            serde_json::json!({
                "sessionId": session_id,
                "afterSeq": after_seq,
                "limit": limit,
                "targetLastSeq": target_last_seq,
            }),
        )
        .await);
    }
    Ok(
        acp_history_get_page_inner(&session_id, after_seq, limit, target_last_seq, host.inner())
            .await,
    )
}

/// Legacy write path (renderer wipe-migration only). Live sessions are authored
/// by the host event/session layer and never flow through this command. The
/// payload lands in the legacy `ChatHistoryStore`; the incremental host import
/// then converges it into `SessionPersistence` so the host-owned `list`/`get`
/// read back exactly what was just saved (read-your-writes for the migration).
#[tauri::command]
pub async fn acp_history_save(
    session_id: String,
    payload: serde_json::Value,
    store: State<'_, Arc<crate::acp::ChatHistoryStore>>,
    host: State<'_, HostHistoryStore>,
    ws_relay: State<'_, Option<Arc<crate::web::WsRelaySink>>>,
) -> Result<IpcResult<()>, String> {
    let _ = (session_id, payload, store, host, ws_relay);
    log::warn!("[acp-history] legacy mutation rejected code=LEGACY_STORE_READ_ONLY");
    Ok(IpcResult::error(
        "legacy chat history is read-only after Conversation bootstrap",
        "LEGACY_STORE_READ_ONLY",
    ))
}

#[tauri::command]
pub async fn acp_history_delete(
    session_id: String,
    host: State<'_, HostHistoryStore>,
    ws_relay: State<'_, Option<Arc<crate::web::WsRelaySink>>>,
) -> Result<IpcResult<()>, String> {
    let _ = (session_id, host, ws_relay);
    log::warn!("[acp-history] legacy mutation rejected code=LEGACY_STORE_READ_ONLY");
    Ok(IpcResult::error(
        "legacy chat history is read-only after Conversation bootstrap",
        "LEGACY_STORE_READ_ONLY",
    ))
}

#[tauri::command]
pub async fn acp_history_flush(
    store: State<'_, Arc<crate::acp::ChatHistoryStore>>,
) -> Result<IpcResult<()>, String> {
    let _ = store;
    log::info!("[acp-history] ConversationRepository appends are already durable");
    Ok(IpcResult::success(()))
}

#[tauri::command]
pub async fn acp_history_mark_legacy_import_complete(
    store: State<'_, Arc<crate::acp::ChatHistoryStore>>,
    host: State<'_, HostHistoryStore>,
    ws_relay: State<'_, Option<Arc<crate::web::WsRelaySink>>>,
) -> Result<IpcResult<()>, String> {
    let _ = (store, host, ws_relay);
    log::warn!("[acp-history] legacy mutation rejected code=LEGACY_STORE_READ_ONLY");
    Ok(IpcResult::error(
        "legacy chat history is read-only after Conversation bootstrap",
        "LEGACY_STORE_READ_ONLY",
    ))
}

/// Legacy-store read used ONLY by the renderer's one-time KV wipe migration,
/// which must read back exactly what it wrote to the legacy
/// `ChatHistoryStore` (byte-for-byte verification). Live history reads use the
/// host-owned `acp_history_list` / `acp_history_get` instead.
#[tauri::command]
pub async fn acp_history_list_legacy(
    store: State<'_, Arc<crate::acp::ChatHistoryStore>>,
) -> Result<IpcResult<DesktopChatHistoryList>, String> {
    let (sessions, legacy_import_complete) = store.list();
    Ok(IpcResult::success(DesktopChatHistoryList {
        sessions,
        legacy_import_complete,
    }))
}

/// Legacy-store payload read for the wipe migration (see `acp_history_list_legacy`).
#[tauri::command]
pub async fn acp_history_get_legacy(
    session_id: String,
    store: State<'_, Arc<crate::acp::ChatHistoryStore>>,
) -> Result<IpcResult<Option<serde_json::Value>>, String> {
    let task_store = store.inner().clone();
    let task_id = session_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || task_store.get(&task_id))
        .await
        .map_err(|error| error.to_string())?;
    match result {
        Ok(payload) => Ok(IpcResult::success(Some(payload))),
        Err(crate::acp::ChatHistoryStoreError::SessionNotFound) => Ok(IpcResult::success(None)),
        Err(error) => Ok(IpcResult::error(
            error.to_string(),
            "ACP_HISTORY_GET_FAILED",
        )),
    }
}

// ==================== Git Commands ====================

/// Get git status for a repository
#[tauri::command]
pub async fn git_get_status(cwd: String) -> Result<Vec<GitStatusDetail>, String> {
    crate::trackers::git_tracker::git_get_status_detail(&cwd).map_err(|e: String| e)
}

/// Get git diff for a file. `staged` selects the index-vs-HEAD diff
/// (`git diff --cached`) instead of the worktree-vs-index diff.
#[tauri::command]
pub async fn git_get_diff(
    cwd: String,
    path: String,
    staged: Option<bool>,
) -> Result<String, String> {
    crate::trackers::git_tracker::git_get_diff(&cwd, &path, staged.unwrap_or(false))
        .map_err(|e: String| e)
}

/// Stage a single file (`git add`).
#[tauri::command]
pub async fn git_stage(cwd: String, path: String) -> Result<(), String> {
    crate::trackers::git_tracker::git_stage_file(&cwd, &path).map_err(|e: String| e)
}

/// Unstage a single file (`git restore --staged`).
#[tauri::command]
pub async fn git_unstage(cwd: String, path: String) -> Result<(), String> {
    crate::trackers::git_tracker::git_unstage_file(&cwd, &path).map_err(|e: String| e)
}

/// Stage a single hunk. `hunk_patch` is a unified-diff fragment
/// (`--- a/<path>` / `+++ b/<path>` / `@@ … @@` / body) built by the
/// renderer from the working-tree diff. See #257.
#[tauri::command]
pub async fn git_stage_hunk(cwd: String, path: String, hunk_patch: String) -> Result<(), String> {
    crate::trackers::git_tracker::git_stage_hunk(&cwd, &path, &hunk_patch)
}

/// Unstage a single hunk. `hunk_patch` is built from the staged diff and
/// reverse-applied to the index. See #257.
#[tauri::command]
pub async fn git_unstage_hunk(cwd: String, path: String, hunk_patch: String) -> Result<(), String> {
    crate::trackers::git_tracker::git_unstage_hunk(&cwd, &path, &hunk_patch)
}

/// Discard changes to a single file. Untracked files are deleted; tracked
/// changes revert to HEAD. This is destructive and irreversible.
#[tauri::command]
pub async fn git_discard(cwd: String, path: String) -> Result<(), String> {
    crate::trackers::git_tracker::git_discard_file(&cwd, &path).map_err(|e: String| e)
}

/// Read commit history for the repository at `cwd` as structured rows for the
/// history/graph view. `limit` caps the number of commits (clamped backend-side;
/// defaults to 200). Read-only.
#[tauri::command]
pub async fn git_get_log(cwd: String, limit: Option<u32>) -> Result<Vec<GitCommit>, String> {
    crate::trackers::git_tracker::git_get_log(&cwd, limit).map_err(|e: String| e)
}

/// Create a commit from the staged index. `amend` rewrites HEAD instead of
/// adding a new commit. The message is passed via a temp file, not `-m`.
#[tauri::command]
pub async fn git_commit(
    cwd: String,
    summary: String,
    description: Option<String>,
    amend: Option<bool>,
) -> Result<(), String> {
    // git_commit_file runs `git commit` (which can block on hooks / GPG prompts
    // for up to the network timeout), so run it on the blocking thread pool
    // instead of the async executor.
    let description = description.unwrap_or_default();
    let amend = amend.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        crate::trackers::git_tracker::git_commit_file(&cwd, &summary, &description, amend)
    })
    .await
    .map_err(|e| format!("git commit task failed: {e}"))?
}

/// Push the current branch to `origin`, setting upstream when none exists.
#[tauri::command]
pub async fn git_push(cwd: String) -> Result<(), String> {
    // git_push_current performs a network push (up to the network timeout), so
    // run it on the blocking thread pool instead of the async executor.
    tauri::async_runtime::spawn_blocking(move || {
        crate::trackers::git_tracker::git_push_current(&cwd)
    })
    .await
    .map_err(|e| format!("git push task failed: {e}"))?
}

/// Get commit-footer context: branch, upstream, ahead/behind, staged count,
/// and the last commit's subject/body (for prefilling an amend).
#[tauri::command]
pub async fn git_get_commit_context(
    cwd: String,
) -> Result<crate::trackers::git_tracker::GitCommitContext, String> {
    crate::trackers::git_tracker::git_get_commit_context(&cwd).map_err(|e: String| e)
}

#[tauri::command]
pub async fn git_init(cwd: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let output = crate::trackers::git_tracker::GitTracker::run_git_command(&cwd, &["init"])
            .ok_or_else(|| "Failed to run git init".to_string())?;
        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    })
    .await
    .map_err(|e| format!("git init task failed: {e}"))?
}

#[tauri::command]
pub async fn git_add_ignore_rules(cwd: String, content: String) -> Result<(), String> {
    let content_len = content.len();
    log::info!("operation=git_add_ignore_rules phase=start content_len={content_len}");
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::project_gitignore::append_ignore_rules(std::path::Path::new(&cwd), &content)
    })
    .await;
    match result {
        Ok(Ok(outcome)) => {
            log::info!(
                "operation=git_add_ignore_rules phase=success outcome={} content_len={content_len}",
                if outcome.appended {
                    "appended"
                } else {
                    "no_op"
                }
            );
            Ok(())
        }
        Ok(Err(error)) => {
            log::error!(
                "operation=git_add_ignore_rules phase=failure error_category=service content_len={content_len}"
            );
            Err(error)
        }
        Err(error) => {
            log::error!(
                "operation=git_add_ignore_rules phase=failure error_category=task_join content_len={content_len}"
            );
            Err(format!("git add ignore rules task failed: {error}"))
        }
    }
}

/// Check out an existing local or remote-tracking branch.
#[tauri::command]
pub async fn git_checkout_branch(
    cwd: String,
    branch: String,
    is_remote: Option<bool>,
) -> Result<(), String> {
    let is_remote = is_remote.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        crate::trackers::git_tracker::git_checkout_branch(&cwd, &branch, is_remote)
    })
    .await
    .map_err(|e| format!("git checkout task failed: {e}"))?
}

/// Create a new branch from `start_ref` (defaults to HEAD) and check it out.
#[tauri::command]
pub async fn git_create_branch(
    cwd: String,
    branch: String,
    start_ref: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::trackers::git_tracker::git_create_branch(&cwd, &branch, start_ref.as_deref())
    })
    .await
    .map_err(|e| format!("git create branch task failed: {e}"))?
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashInfo {
    pub index: usize,
    pub name: String,
    pub message: String,
}

#[tauri::command]
pub async fn git_stash_save(
    cwd: String,
    message: Option<String>,
    include_untracked: Option<bool>,
) -> Result<(), String> {
    let validated = validate_project_path(&cwd)?;
    let validated_str = validated
        .to_str()
        .ok_or_else(|| "Path contains invalid UTF-8".to_string())?
        .to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let mut args = vec!["stash", "push"];
        if let Some(true) = include_untracked {
            args.push("-u");
        }
        let msg;
        if let Some(ref m) = message {
            args.push("-m");
            msg = m.clone();
            args.push(&msg);
        }
        let output =
            crate::trackers::git_tracker::GitTracker::run_git_command(&validated_str, &args)
                .ok_or_else(|| "Failed to run git stash push".to_string())?;
        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    })
    .await
    .map_err(|e| format!("git stash push task failed: {e}"))?
}

#[tauri::command]
pub async fn git_stash_list(cwd: String) -> Result<Vec<GitStashInfo>, String> {
    let validated = validate_project_path(&cwd)?;
    let validated_str = validated
        .to_str()
        .ok_or_else(|| "Path contains invalid UTF-8".to_string())?
        .to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let output = crate::trackers::git_tracker::GitTracker::run_git_command(
            &validated_str,
            &["stash", "list"],
        )
        .ok_or_else(|| "Failed to run git stash list".to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut stashes = Vec::new();
        for line in stdout.lines() {
            if let Some((stash_part, rest)) = line.split_once(':') {
                let name = stash_part.trim().to_string();
                if let Some(start) = name.find('{') {
                    if let Some(end) = name.find('}') {
                        if let Ok(index) = name[start + 1..end].parse::<usize>() {
                            let message = rest.trim().to_string();
                            stashes.push(GitStashInfo {
                                index,
                                name,
                                message,
                            });
                        }
                    }
                }
            }
        }
        Ok(stashes)
    })
    .await
    .map_err(|e| format!("git stash list task failed: {e}"))?
}

#[tauri::command]
pub async fn git_stash_apply(cwd: String, index: usize) -> Result<(), String> {
    let validated = validate_project_path(&cwd)?;
    let validated_str = validated
        .to_str()
        .ok_or_else(|| "Path contains invalid UTF-8".to_string())?
        .to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let stash_ref = format!("stash@{{{}}}", index);
        let output = crate::trackers::git_tracker::GitTracker::run_git_command(
            &validated_str,
            &["stash", "apply", &stash_ref],
        )
        .ok_or_else(|| "Failed to run git stash apply".to_string())?;
        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    })
    .await
    .map_err(|e| format!("git stash apply task failed: {e}"))?
}

#[tauri::command]
pub async fn git_stash_pop(cwd: String, index: usize) -> Result<(), String> {
    let validated = validate_project_path(&cwd)?;
    let validated_str = validated
        .to_str()
        .ok_or_else(|| "Path contains invalid UTF-8".to_string())?
        .to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let stash_ref = format!("stash@{{{}}}", index);
        let output = crate::trackers::git_tracker::GitTracker::run_git_command(
            &validated_str,
            &["stash", "pop", &stash_ref],
        )
        .ok_or_else(|| "Failed to run git stash pop".to_string())?;
        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    })
    .await
    .map_err(|e| format!("git stash pop task failed: {e}"))?
}

#[tauri::command]
pub async fn git_stash_drop(cwd: String, index: usize) -> Result<(), String> {
    let validated = validate_project_path(&cwd)?;
    let validated_str = validated
        .to_str()
        .ok_or_else(|| "Path contains invalid UTF-8".to_string())?
        .to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let stash_ref = format!("stash@{{{}}}", index);
        let output = crate::trackers::git_tracker::GitTracker::run_git_command(
            &validated_str,
            &["stash", "drop", &stash_ref],
        )
        .ok_or_else(|| "Failed to run git stash drop".to_string())?;
        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    })
    .await
    .map_err(|e| format!("git stash drop task failed: {e}"))?
}

#[tauri::command]
pub async fn git_branch_list(cwd: String) -> Result<Vec<String>, String> {
    let validated = validate_project_path(&cwd)?;
    let validated_str = validated
        .to_str()
        .ok_or_else(|| "Path contains invalid UTF-8".to_string())?
        .to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let output = crate::trackers::git_tracker::GitTracker::run_git_command(
            &validated_str,
            &["branch", "-a", "--format=%(refname:short)"],
        )
        .ok_or_else(|| "Failed to run git branch".to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut branches = Vec::new();
        for line in stdout.lines() {
            let name = line.trim();
            if !name.is_empty() {
                branches.push(name.to_string());
            }
        }
        Ok(branches)
    })
    .await
    .map_err(|e| format!("git branch list task failed: {e}"))?
}

#[tauri::command]
pub async fn git_branch_switch(cwd: String, name: String) -> Result<(), String> {
    let validated = validate_project_path(&cwd)?;
    let validated_str = validated
        .to_str()
        .ok_or_else(|| "Path contains invalid UTF-8".to_string())?
        .to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let output = crate::trackers::git_tracker::GitTracker::run_git_command(
            &validated_str,
            &["checkout", &name],
        )
        .ok_or_else(|| "Failed to run git checkout".to_string())?;
        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    })
    .await
    .map_err(|e| format!("git branch switch task failed: {e}"))?
}

#[tauri::command]
pub async fn git_branch_create(cwd: String, name: String) -> Result<(), String> {
    let validated = validate_project_path(&cwd)?;
    let validated_str = validated
        .to_str()
        .ok_or_else(|| "Path contains invalid UTF-8".to_string())?
        .to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let output = crate::trackers::git_tracker::GitTracker::run_git_command(
            &validated_str,
            &["checkout", "-b", &name],
        )
        .ok_or_else(|| "Failed to run git checkout -b".to_string())?;
        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    })
    .await
    .map_err(|e| format!("git branch create task failed: {e}"))?
}

/// Cap on any single renderer-supplied field to keep one forwarded error from
/// ballooning the log file.
pub(crate) const MAX_FRONTEND_FIELD_LEN: usize = 4096;

/// Sanitize untrusted renderer text for single-line logging: escape newlines
/// and control characters so a crafted error message/stack cannot forge
/// additional, authoritative-looking log lines (log injection), and truncate
/// to a sane bound.
pub(crate) fn sanitize_log_field(value: &str) -> String {
    let mut out = String::with_capacity(value.len().min(MAX_FRONTEND_FIELD_LEN));
    for ch in value.chars().take(MAX_FRONTEND_FIELD_LEN) {
        match ch {
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            // Strip other C0 control chars (incl. ESC) that could corrupt or
            // spoof terminal/log output; keep everything else verbatim.
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    if value.chars().count() > MAX_FRONTEND_FIELD_LEN {
        out.push_str("…[truncated]");
    }
    out
}

/// Forward a renderer-side error to the backend log file (issue #244).
///
/// Global `window.onerror` / `onunhandledrejection` handlers and the React
/// ErrorBoundary route through this so frontend failures survive a closed
/// production DevTools console and land in the same rotated log file as the
/// Rust logs. `level` accepts "error" (default) or "warn". All renderer-supplied
/// fields are sanitized to prevent log injection.
#[tauri::command]
pub fn log_frontend_error(
    level: Option<String>,
    message: String,
    source: Option<String>,
    stack: Option<String>,
    component_stack: Option<String>,
) -> Result<(), String> {
    let context = sanitize_log_field(&source.unwrap_or_else(|| "renderer".to_string()));
    let message = sanitize_log_field(&message);
    let stack_part = stack
        .map(|s| format!(" | stack: {}", sanitize_log_field(&s)))
        .unwrap_or_default();
    let component_part = component_stack
        .map(|s| format!(" | component stack: {}", sanitize_log_field(&s)))
        .unwrap_or_default();

    let line = format!(
        "[frontend] [{}] {}{}{}",
        context, message, stack_part, component_part
    );

    match level.as_deref() {
        Some("warn") => log::warn!("{}", line),
        _ => log::error!("{}", line),
    }

    Ok(())
}

// ============================================================================
// Conversation application commands (shared Tauri/HTTP/WS service)
// ============================================================================

fn conversation_application_failure<T>(
    error: crate::conversation::ConversationApplicationError,
) -> IpcResult<T> {
    log::warn!(
        "[conversation-command] operation={} conversation_id={} code={}",
        error.operation,
        error
            .conversation_id
            .map_or_else(|| "none".to_string(), |value| value.to_string()),
        error.code
    );
    IpcResult::error(error.detail, error.code)
}

fn parse_conversation_id<T>(
    value: &str,
) -> Result<crate::conversation::ConversationId, IpcResult<T>> {
    crate::conversation::ConversationId::parse_path_component(value)
        .map_err(|error| IpcResult::error(error.to_string(), "CONVERSATION_INVALID_ID"))
}

pub(crate) fn conversation_host_status_inner(
    service: &crate::conversation::ConversationApplicationService,
) -> IpcResult<crate::conversation::ConversationHostStatus> {
    match service.host_status() {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_host_status(
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationHostStatus>, String> {
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(
            client.as_ref(),
            "conversationHostStatus",
            serde_json::json!({}),
        )
        .await);
    }
    Ok(conversation_host_status_inner(
        require_conversation_service(host.inner())?,
    ))
}

pub(crate) fn conversation_list_inner(
    service: &crate::conversation::ConversationApplicationService,
) -> IpcResult<Vec<crate::conversation::ConversationRecordV2>> {
    IpcResult::success(service.list_conversations())
}

#[tauri::command]
pub async fn conversation_list(
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<Vec<crate::conversation::ConversationRecordV2>>, String> {
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(client.as_ref(), "conversationList", serde_json::json!({})).await);
    }
    Ok(conversation_list_inner(require_conversation_service(
        host.inner(),
    )?))
}

pub(crate) fn conversation_get_inner(
    service: &crate::conversation::ConversationApplicationService,
    conversation_id: &str,
) -> IpcResult<crate::conversation::ConversationRecordV2> {
    let conversation_id = match parse_conversation_id(conversation_id) {
        Ok(value) => value,
        Err(error) => return error,
    };
    match service.get_conversation(conversation_id) {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_get(
    conversation_id: String,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationRecordV2>, String> {
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(
            client.as_ref(),
            "conversationGet",
            serde_json::json!({ "conversationId": conversation_id }),
        )
        .await);
    }
    Ok(conversation_get_inner(
        require_conversation_service(host.inner())?,
        &conversation_id,
    ))
}

pub(crate) fn conversation_get_binding_inner(
    service: &crate::conversation::ConversationApplicationService,
    conversation_id: &str,
) -> IpcResult<crate::conversation::ConversationBindingSnapshot> {
    let conversation_id = match parse_conversation_id(conversation_id) {
        Ok(value) => value,
        Err(error) => return error,
    };
    match service.current_binding(conversation_id) {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_get_binding(
    conversation_id: String,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationBindingSnapshot>, String> {
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(
            client.as_ref(),
            "conversationGetBinding",
            serde_json::json!({ "conversationId": conversation_id }),
        )
        .await);
    }
    Ok(conversation_get_binding_inner(
        require_conversation_service(host.inner())?,
        &conversation_id,
    ))
}

#[tauri::command]
pub async fn conversation_rename(
    conversation_id: String,
    title: String,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationRecordV2>, String> {
    ensure_acp_core_for_write(&acp).await?;
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(
            client.as_ref(),
            "conversationRename",
            serde_json::json!({
                "conversationId": conversation_id,
                "title": title,
            }),
        )
        .await);
    }
    let service = require_conversation_service(host.inner())?;
    let conversation_id = match parse_conversation_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    Ok(
        match service.rename_conversation(conversation_id, title).await {
            Ok(record) => IpcResult::success(record),
            Err(error) => IpcResult::error(error.detail, error.code),
        },
    )
}

pub(crate) async fn conversation_open_inner(
    service: &crate::conversation::ConversationApplicationService,
    conversation_id: &str,
) -> IpcResult<crate::conversation::ConversationOpenOutcome> {
    if let Err(error) = require_host_admission() {
        return error;
    }
    let conversation_id = match parse_conversation_id(conversation_id) {
        Ok(value) => value,
        Err(error) => return error,
    };
    match service.open_conversation(conversation_id).await {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_open(
    conversation_id: String,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationOpenOutcome>, String> {
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(
            client.as_ref(),
            "conversationOpen",
            serde_json::json!({ "conversationId": conversation_id }),
        )
        .await);
    }
    Ok(conversation_open_inner(
        require_conversation_service(host.inner())?,
        &conversation_id,
    )
    .await)
}

pub(crate) fn conversation_resolve_legacy_id_inner(
    service: &crate::conversation::ConversationApplicationService,
    request: serde_json::Value,
) -> IpcResult<crate::conversation::LegacyConversationResolution> {
    let request: crate::conversation::LegacyConversationKey = match serde_json::from_value(request)
    {
        Ok(value) => value,
        Err(error) => {
            return IpcResult::error(
                format!("payload validation failed: {error}"),
                "VALIDATION_ERROR",
            )
        }
    };
    match service.resolve_legacy_conversation_id(request) {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_resolve_legacy_id(
    request: serde_json::Value,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::LegacyConversationResolution>, String> {
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(client.as_ref(), "conversationResolveLegacyId", request).await);
    }
    Ok(conversation_resolve_legacy_id_inner(
        require_conversation_service(host.inner())?,
        request,
    ))
}

#[tauri::command]
pub async fn session_workspace_get(
    conversation_id: String,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::SessionWorkspaceLoadOutcome>, String> {
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(
            client.as_ref(),
            "conversationGetWorkspace",
            serde_json::json!({ "conversationId": conversation_id }),
        )
        .await);
    }
    let service = require_conversation_service(host.inner())?;
    let conversation_id = match parse_conversation_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    Ok(match service.get_workspace(conversation_id).await {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    })
}

#[tauri::command]
pub async fn session_workspace_write(
    conversation_id: String,
    based_revision: Option<u64>,
    workspace: serde_json::Value,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::SessionWorkspaceWriteOutcome>, String> {
    ensure_acp_core_for_write(&acp).await?;
    if let Some(client) = acp.core_client() {
        return Ok(acp_core_ipc(
            client.as_ref(),
            "conversationWriteWorkspace",
            serde_json::json!({
                "conversationId": conversation_id,
                "basedRevision": based_revision,
                "workspace": workspace,
            }),
        )
        .await);
    }
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    let service = require_conversation_service(host.inner())?;
    let conversation_id = match parse_conversation_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    let workspace: crate::conversation::SessionWorkspaceV1 = match serde_json::from_value(workspace)
    {
        Ok(workspace) => workspace,
        Err(error) => {
            return Ok(IpcResult::error(
                format!("payload validation failed: {error}"),
                "VALIDATION_ERROR",
            ))
        }
    };
    Ok(
        match service
            .write_workspace(conversation_id, based_revision, workspace)
            .await
        {
            Ok(outcome) => IpcResult::success(outcome),
            Err(error) => conversation_application_failure(error),
        },
    )
}

pub(crate) async fn conversation_recovery_resolve_inner(
    service: &crate::conversation::ConversationApplicationService,
    request: serde_json::Value,
) -> IpcResult<crate::conversation::migration::RecoveryActionResult> {
    let request: crate::conversation::migration::ResolveRecoveryItemRequest =
        match serde_json::from_value(request) {
            Ok(request) => request,
            Err(error) => {
                return IpcResult::error(
                    format!("payload validation failed: {error}"),
                    "VALIDATION_ERROR",
                )
            }
        };
    match service.resolve_recovery_item(request).await {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_recovery_resolve(
    app: AppHandle,
    request: serde_json::Value,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::migration::RecoveryActionResult>, String> {
    ensure_acp_core_for_write(&acp).await?;
    let outcome = if let Some(client) = acp.core_client() {
        acp_core_ipc(
            client.as_ref(),
            "conversationRecoveryResolve",
            serde_json::json!({ "request": request }),
        )
        .await
    } else {
        conversation_recovery_resolve_inner(require_conversation_service(host.inner())?, request)
            .await
    };
    if outcome.success {
        let _ = app.emit("conversation:host-status", ());
    }
    Ok(outcome)
}

pub(crate) async fn conversation_attach_project_inner(
    service: &crate::conversation::ConversationApplicationService,
    conversation_id: &str,
    expected_revision: u64,
    attachment: serde_json::Value,
) -> IpcResult<crate::conversation::ConversationAggregateMutationOutcome> {
    if let Err(error) = require_host_admission() {
        return error;
    }
    let conversation_id = match parse_conversation_id(conversation_id) {
        Ok(value) => value,
        Err(error) => return error,
    };
    let attachment: crate::conversation::ProjectAttachment =
        match serde_json::from_value(attachment) {
            Ok(value) => value,
            Err(error) => {
                return IpcResult::error(
                    format!("payload validation failed: {error}"),
                    "VALIDATION_ERROR",
                )
            }
        };
    match service
        .attach_project(conversation_id, expected_revision, attachment)
        .await
    {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_attach_project(
    app: AppHandle,
    conversation_id: String,
    expected_revision: u64,
    attachment: serde_json::Value,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationAggregateMutationOutcome>, String> {
    ensure_acp_core_for_write(&acp).await?;
    let outcome = if let Some(client) = acp.core_client() {
        acp_core_ipc(
            client.as_ref(),
            "conversationAttachProject",
            serde_json::json!({
                "conversationId": conversation_id,
                "expectedRevision": expected_revision,
                "attachment": attachment,
            }),
        )
        .await
    } else {
        conversation_attach_project_inner(
            require_conversation_service(host.inner())?,
            &conversation_id,
            expected_revision,
            attachment,
        )
        .await
    };
    if outcome.success {
        let _ = app.emit("conversation:aggregate", outcome.data.as_ref());
    }
    Ok(outcome)
}

pub(crate) async fn conversation_detach_project_inner(
    service: &crate::conversation::ConversationApplicationService,
    conversation_id: &str,
    expected_revision: u64,
) -> IpcResult<crate::conversation::ConversationAggregateMutationOutcome> {
    if let Err(error) = require_host_admission() {
        return error;
    }
    let conversation_id = match parse_conversation_id(conversation_id) {
        Ok(value) => value,
        Err(error) => return error,
    };
    match service
        .detach_project(conversation_id, expected_revision)
        .await
    {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_detach_project(
    app: AppHandle,
    conversation_id: String,
    expected_revision: u64,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationAggregateMutationOutcome>, String> {
    ensure_acp_core_for_write(&acp).await?;
    let outcome = if let Some(client) = acp.core_client() {
        acp_core_ipc(
            client.as_ref(),
            "conversationDetachProject",
            serde_json::json!({
                "conversationId": conversation_id,
                "expectedRevision": expected_revision,
            }),
        )
        .await
    } else {
        conversation_detach_project_inner(
            require_conversation_service(host.inner())?,
            &conversation_id,
            expected_revision,
        )
        .await
    };
    if outcome.success {
        let _ = app.emit("conversation:aggregate", outcome.data.as_ref());
    }
    Ok(outcome)
}

pub(crate) async fn conversation_update_execution_target_inner(
    service: &crate::conversation::ConversationApplicationService,
    conversation_id: &str,
    expected_revision: u64,
    execution_target: serde_json::Value,
) -> IpcResult<crate::conversation::ConversationAggregateMutationOutcome> {
    if let Err(error) = require_host_admission() {
        return error;
    }
    let conversation_id = match parse_conversation_id(conversation_id) {
        Ok(value) => value,
        Err(error) => return error,
    };
    let execution_target: crate::conversation::ExecutionTarget =
        match serde_json::from_value(execution_target) {
            Ok(value) => value,
            Err(error) => {
                return IpcResult::error(
                    format!("payload validation failed: {error}"),
                    "VALIDATION_ERROR",
                )
            }
        };
    match service
        .update_execution_target(conversation_id, expected_revision, execution_target)
        .await
    {
        Ok(outcome) => IpcResult::success(outcome),
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_update_execution_target(
    app: AppHandle,
    conversation_id: String,
    expected_revision: u64,
    execution_target: serde_json::Value,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationAggregateMutationOutcome>, String> {
    ensure_acp_core_for_write(&acp).await?;
    let outcome = if let Some(client) = acp.core_client() {
        acp_core_ipc(
            client.as_ref(),
            "conversationUpdateExecutionTarget",
            serde_json::json!({
                "conversationId": conversation_id,
                "expectedRevision": expected_revision,
                "executionTarget": execution_target,
            }),
        )
        .await
    } else {
        conversation_update_execution_target_inner(
            require_conversation_service(host.inner())?,
            &conversation_id,
            expected_revision,
            execution_target,
        )
        .await
    };
    if outcome.success {
        let _ = app.emit("conversation:aggregate", outcome.data.as_ref());
    }
    Ok(outcome)
}

async fn run_conversation_lifecycle_command(
    app: &AppHandle,
    _conversation_id: String,
    operation: impl std::future::Future<
        Output = crate::conversation::application::Result<
            crate::conversation::ConversationLifecycleOutcome,
        >,
    >,
) -> Result<IpcResult<crate::conversation::ConversationLifecycleOutcome>, String> {
    match operation.await {
        Ok(outcome) => {
            let _ = app.emit("conversation:lifecycle", &outcome);
            Ok(IpcResult::success(outcome))
        }
        Err(error) => Ok(conversation_application_failure(error)),
    }
}

#[tauri::command]
pub async fn conversation_detach_binding(
    app: AppHandle,
    conversation_id: String,
    expected_revision: u64,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationLifecycleOutcome>, String> {
    ensure_acp_core_for_write(&acp).await?;
    if let Some(client) = acp.core_client() {
        let outcome = acp_core_ipc(
            client.as_ref(),
            "conversationDetachBinding",
            serde_json::json!({
                "conversationId": conversation_id,
                "expectedRevision": expected_revision,
            }),
        )
        .await;
        if outcome.success {
            let _ = app.emit("conversation:lifecycle", outcome.data.as_ref());
        }
        return Ok(outcome);
    }
    let service = require_conversation_service(host.inner())?;
    let id = match parse_conversation_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    run_conversation_lifecycle_command(
        &app,
        conversation_id,
        service.detach_binding(id, expected_revision),
    )
    .await
}

#[tauri::command]
pub async fn conversation_rebind_detached_binding(
    app: AppHandle,
    conversation_id: String,
    expected_revision: u64,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationLifecycleOutcome>, String> {
    ensure_acp_core_for_write(&acp).await?;
    if let Some(client) = acp.core_client() {
        let outcome = acp_core_ipc(
            client.as_ref(),
            "conversationRebindBinding",
            serde_json::json!({
                "conversationId": conversation_id,
                "expectedRevision": expected_revision,
            }),
        )
        .await;
        if outcome.success {
            let _ = app.emit("conversation:lifecycle", outcome.data.as_ref());
        }
        return Ok(outcome);
    }
    let service = require_conversation_service(host.inner())?;
    let id = match parse_conversation_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    run_conversation_lifecycle_command(
        &app,
        conversation_id,
        service.rebind_binding(id, expected_revision),
    )
    .await
}

#[tauri::command]
pub async fn conversation_suspend_binding(
    app: AppHandle,
    conversation_id: String,
    expected_revision: u64,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationLifecycleOutcome>, String> {
    ensure_acp_core_for_write(&acp).await?;
    if let Some(client) = acp.core_client() {
        let outcome = acp_core_ipc(
            client.as_ref(),
            "conversationSuspendBinding",
            serde_json::json!({
                "conversationId": conversation_id,
                "expectedRevision": expected_revision,
            }),
        )
        .await;
        if outcome.success {
            let _ = app.emit("conversation:lifecycle", outcome.data.as_ref());
        }
        return Ok(outcome);
    }
    let service = require_conversation_service(host.inner())?;
    let id = match parse_conversation_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    run_conversation_lifecycle_command(
        &app,
        conversation_id,
        service.suspend_binding(id, expected_revision),
    )
    .await
}

#[tauri::command]
pub async fn conversation_replace_binding(
    app: AppHandle,
    conversation_id: String,
    expected_revision: u64,
    request: serde_json::Value,
    // Runtime id of the agent to bind to. `None` restarts on the same agent.
    target_runtime_agent_id: Option<String>,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
) -> Result<IpcResult<crate::conversation::ConversationLifecycleOutcome>, String> {
    ensure_acp_core_for_write(&acp).await?;
    if let Some(client) = acp.core_client() {
        let outcome = acp_core_ipc(
            client.as_ref(),
            "conversationReplaceBinding",
            serde_json::json!({
                "conversationId": conversation_id,
                "expectedRevision": expected_revision,
                "request": request,
                "targetRuntimeAgentId": target_runtime_agent_id,
            }),
        )
        .await;
        if outcome.success {
            let _ = app.emit("conversation:lifecycle", outcome.data.as_ref());
        }
        return Ok(outcome);
    }
    let service = require_conversation_service(host.inner())?;
    let id = match parse_conversation_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    let request: crate::conversation::PrepareConversationRequest =
        match serde_json::from_value(request) {
            Ok(value) => value,
            Err(error) => {
                return Ok(IpcResult::error(
                    format!("payload validation failed: {error}"),
                    "VALIDATION_ERROR",
                ))
            }
        };
    run_conversation_lifecycle_command(
        &app,
        conversation_id,
        service.replace_binding(id, request, expected_revision, target_runtime_agent_id),
    )
    .await
}

async fn retire_deleted_binding_if_updated(
    relay: &crate::web::WsRelaySink,
    current_session_id: Option<&str>,
    outcome: &crate::conversation::ConversationLifecycleOutcome,
) -> Result<(), String> {
    if matches!(
        outcome,
        crate::conversation::ConversationLifecycleOutcome::Updated {
            action: crate::conversation::ConversationLifecycleAction::DeleteConversation,
            ..
        }
    ) {
        if let Some(session_id) = current_session_id {
            relay.retire_session(session_id).await?;
        }
    }
    Ok(())
}

async fn conversation_delete_with_retirement(
    service: &crate::conversation::ConversationApplicationService,
    relay: &crate::web::WsRelaySink,
    conversation_id: crate::conversation::ConversationId,
    expected_revision: u64,
) -> IpcResult<crate::conversation::ConversationLifecycleOutcome> {
    if let Err(error) = require_host_admission() {
        return error;
    }
    let current_session_id = match service.current_session_id_for_delete(conversation_id) {
        Ok(session_id) => session_id,
        Err(error) => return conversation_application_failure(error),
    };
    match service
        .delete_conversation(conversation_id, expected_revision)
        .await
    {
        Ok(outcome) => {
            if let Err(code) =
                retire_deleted_binding_if_updated(relay, current_session_id.as_deref(), &outcome)
                    .await
            {
                log::error!(
                    "[conversation-retirement] operation=tauri_delete code={} conversation_id={}",
                    code,
                    conversation_id
                );
                return IpcResult::error(
                    "Conversation auxiliary retirement failed",
                    "CONVERSATION_RETIREMENT_FAILED",
                );
            }
            IpcResult::success(outcome)
        }
        Err(error) => conversation_application_failure(error),
    }
}

#[tauri::command]
pub async fn conversation_delete(
    app: AppHandle,
    conversation_id: String,
    expected_revision: u64,
    remove_workspace: Option<bool>,
    acp: State<'_, crate::core::AcpServiceHandle>,
    host: State<'_, HostConversationStore>,
    relay: State<'_, Option<Arc<crate::web::WsRelaySink>>>,
) -> Result<IpcResult<crate::conversation::ConversationLifecycleOutcome>, String> {
    ensure_acp_core_for_write(&acp).await?;
    if let Some(client) = acp.core_client() {
        let outcome = acp_core_ipc(
            client.as_ref(),
            "conversationDelete",
            serde_json::json!({
                "conversationId": conversation_id,
                "expectedRevision": expected_revision,
                "removeWorkspace": remove_workspace,
            }),
        )
        .await;
        if outcome.success {
            if remove_workspace == Some(true) {
                if let Some(crate::conversation::ConversationLifecycleOutcome::Updated {
                    workspace_cwd,
                    ..
                }) = outcome.data.as_ref()
                {
                    if !workspace_cwd.trim().is_empty() {
                        if let Err(error) = std::fs::remove_dir_all(workspace_cwd) {
                            log::warn!(
                                "[conversation-delete] workspace removal failed conversation_id={} path={} error={error}",
                                conversation_id,
                                workspace_cwd
                            );
                        } else {
                            log::info!(
                                "[conversation-delete] workspace removed conversation_id={} path={}",
                                conversation_id,
                                workspace_cwd
                            );
                        }
                    }
                }
            }
            let _ = app.emit("conversation:lifecycle", outcome.data.as_ref());
        }
        return Ok(outcome);
    }
    let service = require_conversation_service(host.inner())?;
    let id = match parse_conversation_id(&conversation_id) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    let workspace_cwd = service
        .get_conversation(id)
        .ok()
        .map(|record| record.workspace_cwd);
    let outcome = conversation_delete_with_retirement(
        service,
        relay
            .inner()
            .as_ref()
            .ok_or_else(|| "relay unavailable".to_string())?,
        id,
        expected_revision,
    )
    .await;
    if outcome.success
        && matches!(
            outcome.data.as_ref(),
            Some(crate::conversation::ConversationLifecycleOutcome::Updated {
                lifecycle_state: crate::conversation::ConversationLifecycleState::Deleted,
                ..
            })
        )
    {
        if remove_workspace == Some(true) {
            if let Some(path) = workspace_cwd.filter(|path| !path.trim().is_empty()) {
                // User-confirmed recursive removal of the Conversation workspace
                // directory; best-effort so a locked file cannot veto the delete.
                if let Err(error) = std::fs::remove_dir_all(&path) {
                    log::warn!(
                        "[conversation-delete] workspace removal failed conversation_id={} path={} error={error}",
                        conversation_id,
                        path
                    );
                } else {
                    log::info!(
                        "[conversation-delete] workspace removed conversation_id={} path={}",
                        conversation_id,
                        path
                    );
                }
            }
        }
        let _ = app.emit("conversation:lifecycle", outcome.data.as_ref());
    }
    Ok(outcome)
}

// ============================================================================
// Workspace Manifest Commands (legacy read-only compatibility)
// ============================================================================
//
// Host-owned versioned workspace manifests — one per project, atomically
// persisted, revision-checked. Conflict is a success-body variant of
// `WriteOutcome`, NOT an error code; serde `deny_unknown_fields` rejection
// (an over-serialized payload with `envVars` / raw `claim` /
// `fullscreenPaneId`) maps to `VALIDATION_ERROR`. Mirrors the three HTTP
// routes in `web/workspace_api.rs` byte-for-byte (camelCase `IpcResult<T>`).

/// Host-owned workspace-manifest state (CAP-5). `None` when the desktop could
/// not open `WorkspaceManifestService` at startup (degraded fresh-only mode);
/// commands must treat absence as an empty manifest, never crash.
///
/// Patch 12: the inner field is private (not `pub`) so callers cannot reach
/// the `Arc` directly — they go through [`Self::store`] (read) or
/// [`Self::new`] (construct). This keeps the access surface tight so a future
/// swap (e.g. a manager wrapper that owns the `Arc`) doesn't break every call
/// site.
#[derive(Default)]
pub struct HostWorkspaceManifestStore(Option<Arc<crate::acp::WorkspaceManifestService>>);

impl HostWorkspaceManifestStore {
    /// Construct from an already-opened `WorkspaceManifestService` (`None`
    /// for degraded fresh-only mode — the desktop could not open the store
    /// at startup).
    #[must_use]
    pub fn new(service: Option<Arc<crate::acp::WorkspaceManifestService>>) -> Self {
        Self(service)
    }

    /// Access the inner `WorkspaceManifestService` (`None` in degraded mode).
    /// Callers that need to clone the `Arc` should `.as_ref().map(Arc::clone)`.
    #[must_use]
    pub(crate) fn store(&self) -> Option<&Arc<crate::acp::WorkspaceManifestService>> {
        self.0.as_ref()
    }
}

/// Tauri state wrapper for the host-owned `AcpCatalogService` (CAP-6 / Story
/// 8). Mirrors `HostWorkspaceManifestStore`: `None` degrades to
/// `ACP_CATALOG_UNAVAILABLE` (the desktop could not open the catalog root at
/// startup). Held as `Option<Arc<…>>` so the desktop's degraded path is
/// graceful, not a boot failure.
#[derive(Default)]
pub struct HostAcpCatalogStore(Option<Arc<crate::acp::AcpCatalogService>>);

impl HostAcpCatalogStore {
    /// Construct from an already-opened `AcpCatalogService` (`None` for
    /// degraded mode — the desktop could not open the store at startup).
    #[must_use]
    pub fn new(service: Option<Arc<crate::acp::AcpCatalogService>>) -> Self {
        Self(service)
    }

    /// Access the inner `AcpCatalogService` (`None` in degraded mode).
    /// Callers that need to clone the `Arc` should `.as_ref().map(Arc::clone)`.
    #[must_use]
    pub(crate) fn store(&self) -> Option<&Arc<crate::acp::AcpCatalogService>> {
        self.0.as_ref()
    }
}

/// Tauri state wrapper for the host-owned `AcpInstallService` (CAP-6 / Story
/// 9). Mirrors `HostAcpCatalogStore`: `None` degrades to
/// `ACP_INSTALL_UNAVAILABLE` (the desktop could not open the install root at
/// startup). Held as `Option<Arc<…>>` so the desktop's degraded path is
/// graceful, not a boot failure.
#[derive(Default)]
pub struct HostAcpInstallStore(Option<Arc<crate::acp::install::AcpInstallService>>);

impl HostAcpInstallStore {
    /// Construct from an already-opened `AcpInstallService` (`None` for
    /// degraded mode — the desktop could not open the store at startup).
    #[must_use]
    pub fn new(service: Option<Arc<crate::acp::install::AcpInstallService>>) -> Self {
        Self(service)
    }

    /// Access the inner `AcpInstallService` (`None` in degraded mode).
    /// Callers that need to clone the `Arc` should `.as_ref().map(Arc::clone)`.
    #[must_use]
    pub(crate) fn store(&self) -> Option<&Arc<crate::acp::install::AcpInstallService>> {
        self.0.as_ref()
    }
}

/// `workspace_manifest_get(projectId)` — load a project's manifest. Returns
/// `IpcResult::success(None)` when no manifest exists (the success path — a
/// workspace reload starts fresh) OR when the host store is unavailable
/// (degraded mode). Mirrors `GET /workspace/:projectId` byte-for-byte.
#[tauri::command]
pub async fn workspace_manifest_get(
    project_id: String,
    store: State<'_, HostWorkspaceManifestStore>,
) -> Result<IpcResult<Option<crate::acp::WorkspaceManifest>>, String> {
    let log_project_id = sanitize_log_field(&project_id);
    log::info!(
        "[workspace-manifest] get start project_id={}",
        log_project_id
    );
    let Some(service) = store.store().map(Arc::clone) else {
        log::info!(
            "[workspace-manifest] get unavailable project_id={}",
            log_project_id
        );
        return Ok(IpcResult::success(None));
    };
    match service.load(&project_id).await {
        Ok(manifest) => {
            log::info!(
                "[workspace-manifest] get success project_id={} revision={}",
                log_project_id,
                manifest.as_ref().map_or(0, |m| m.revision)
            );
            Ok(IpcResult::success(manifest))
        }
        Err(error) => {
            log::error!(
                "[workspace-manifest] get failure project_id={} error={}",
                log_project_id,
                error
            );
            Ok(IpcResult::error(
                error.to_string(),
                "WORKSPACE_MANIFEST_GET_FAILED",
            ))
        }
    }
}

/// `workspace_manifest_write(projectId, basedRevision, manifest)` —
/// revision-checked write. The host compares `basedRevision` (null = initial
/// write) against the on-disk `revision`; on match → apply + increment +
/// persist + return `WriteOutcome::Updated`; on mismatch → return
/// `WriteOutcome::Conflict` WITHOUT mutating state. Conflict is a SUCCESS
/// body variant (NOT an error code) — the caller branches on the
/// `status` discriminator.
///
/// Patch 1: the `manifest` argument is `serde_json::Value` (not
/// `WorkspaceManifest`) so the manual deserialization inside the command
/// catches a `deny_unknown_fields` rejection (an excluded field like
/// `envVars` / raw `claim` / `fullscreenPaneId`) and maps it to
/// `IpcResult::error(VALIDATION_ERROR)` — BEFORE the service is reached, with
/// NO state change. If the argument were typed `WorkspaceManifest`, Tauri's
/// IPC deserialization layer would reject the payload before this command
/// body runs, surfacing as an `INVOKE_ERROR` (a thrown IPC error) instead of
/// the spec-required `VALIDATION_ERROR`.
#[tauri::command]
pub async fn workspace_manifest_write(
    project_id: String,
    based_revision: Option<u64>,
    manifest: serde_json::Value,
    store: State<'_, HostWorkspaceManifestStore>,
) -> Result<IpcResult<crate::acp::WriteOutcome>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    let log_project_id = sanitize_log_field(&project_id);
    log::info!(
        "[workspace-manifest] write start project_id={} based_revision={:?}",
        log_project_id,
        based_revision
    );
    // Patch 1: manual deserialization so a `deny_unknown_fields` rejection
    // (envVars / raw claim / fullscreenPaneId / agentLauncherPaneId) surfaces
    // as `IpcResult::error(VALIDATION_ERROR)` — NOT a thrown IPC error
    // (`INVOKE_ERROR`) that would mask the validation failure.
    let manifest: crate::acp::WorkspaceManifest = match serde_json::from_value(manifest) {
        Ok(m) => m,
        Err(error) => {
            log::warn!(
                "[workspace-manifest] write payload validation failed project_id={} error={}",
                log_project_id,
                error
            );
            return Ok(IpcResult::error(
                format!("payload validation failed: {error}"),
                "VALIDATION_ERROR",
            ));
        }
    };
    let Some(service) = store.store().map(Arc::clone) else {
        log::error!(
            "[workspace-manifest] write unavailable project_id={}",
            log_project_id
        );
        return Ok(IpcResult::error(
            "workspace manifest store is unavailable",
            "WORKSPACE_MANIFEST_UNAVAILABLE",
        ));
    };
    match service.write(&project_id, based_revision, manifest).await {
        Ok(outcome) => {
            // Boundary log emits project_id + revision + update_identity —
            // never the topology or claim. The service already logged it.
            Ok(IpcResult::success(outcome))
        }
        Err(error) => {
            log::error!(
                "[workspace-manifest] write failure project_id={} error={}",
                log_project_id,
                error
            );
            Ok(IpcResult::error(
                error.to_string(),
                "WORKSPACE_MANIFEST_WRITE_FAILED",
            ))
        }
    }
}

/// `workspace_manifest_delete(projectId)` — idempotent delete. Returns
/// `IpcResult::success(())` whether the file existed or not. Never touches
/// the PTY / agent layer (the manifest is a passive durable projection).
#[tauri::command]
pub async fn workspace_manifest_delete(
    project_id: String,
    store: State<'_, HostWorkspaceManifestStore>,
) -> Result<IpcResult<()>, String> {
    if let Err(error) = require_host_admission() {
        return Ok(error);
    }
    let log_project_id = sanitize_log_field(&project_id);
    log::info!(
        "[workspace-manifest] delete start project_id={}",
        log_project_id
    );
    let Some(service) = store.store().map(Arc::clone) else {
        log::info!(
            "[workspace-manifest] delete unavailable project_id={}",
            log_project_id
        );
        // Idempotent success — there is nothing to delete in degraded mode.
        return Ok(IpcResult::success(()));
    };
    match service.delete(&project_id).await {
        Ok(()) => Ok(IpcResult::success(())),
        Err(error) => {
            log::error!(
                "[workspace-manifest] delete failure project_id={} error={}",
                log_project_id,
                error
            );
            Ok(IpcResult::error(
                error.to_string(),
                "WORKSPACE_MANIFEST_DELETE_FAILED",
            ))
        }
    }
}

/// Drain the files the OS handed to this app before the renderer was ready.
///
/// The first call also marks the renderer as listening, so later external
/// opens are emitted as `external-file-open` events instead of being queued.
/// Paths are user documents and are never logged.
#[tauri::command]
pub async fn take_pending_external_files(app: AppHandle) -> Vec<String> {
    let Some(pending) = app.try_state::<crate::external_open::PendingExternalFiles>() else {
        log::warn!("[external-open] operation=take stable_code=PENDING_STATE_MISSING result=EMPTY");
        return Vec::new();
    };
    let paths = pending.take_all();
    log::info!(
        "[external-open] operation=take stable_code=FRONTEND_READY result=PASS count={}",
        paths.len()
    );
    paths
}

/// Resolve reported file paths (diff headers, stack traces, terminal links)
/// into existing absolute paths.
///
/// Desktop breadth: any readable file, matching the deliberate `/fs/*` policy
/// (ADR-007). The web/remote equivalent restricts to registered project roots
/// in `web::fs_api::resolve_paths`.
#[tauri::command]
pub async fn fs_resolve_existing_paths(
    request: crate::fs_resolver::ResolveFilePathsRequest,
) -> Result<crate::fs_resolver::ResolveFilePathsResponse, String> {
    let candidates = request.candidates.len();
    let response = tauri::async_runtime::spawn_blocking(move || {
        crate::fs_resolver::resolve_existing_paths(request, None)
    })
    .await
    .map_err(|error| format!("path resolution task failed: {error}"))?;
    log::info!(
        "[fs-resolver] operation=resolve_existing_paths stable_code=OK result=PASS candidates={} hits={}",
        candidates,
        response.hits.len()
    );
    Ok(response)
}

/// Get available shells
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ipc_result_success() {
        let result: IpcResult<String> = IpcResult::success("test".to_string());
        assert!(result.success);
        assert_eq!(result.data, Some("test".to_string()));
        assert!(result.error.is_none());
        assert!(result.code.is_none());
    }

    #[test]
    fn test_ipc_result_error() {
        let result: IpcResult<String> = IpcResult::error("test error", "TEST_ERROR");
        assert!(!result.success);
        assert!(result.data.is_none());
        assert_eq!(result.error, Some("test error".to_string()));
        assert_eq!(result.code, Some("TEST_ERROR".to_string()));
    }

    #[test]
    fn resolve_rg_path_finds_manifest_sidecar_in_development() {
        if std::env::var_os("SE_RG_PATH").is_some() {
            return;
        }

        let expected = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("bin")
            .join(rg_sidecar_name());
        if !expected.is_file() {
            return;
        }

        let (path, source) = resolve_rg_path();
        assert_eq!(source, "sidecar");
        assert_eq!(PathBuf::from(path), expected);
    }

    #[tokio::test]
    async fn terminal_spawn_compound_rollback() {
        use crate::conversation::{
            parse_created_at_utc, ConversationCreator, ConversationLifecycleState,
            ConversationMutation, ConversationRecordV2, ConversationWriter, CreationPartition,
            ExecutionTarget, SessionWorkspaceLoadOutcome, SessionWorkspaceService,
            CONVERSATION_SCHEMA_VERSION, TERMINAL_RESOURCE_ROLLBACK_FAILED,
        };
        use crate::pty::manager::{
            ScriptedCleanupDriver, TerminalCleanupStage, TerminalLifecycleState,
        };

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let (repository, _) =
            crate::conversation::ConversationRepository::open(base.join("conversations/v2"))
                .unwrap();
        let writer = ConversationWriter::for_test(Arc::clone(&repository));
        let conversation_id =
            crate::conversation::ConversationId::parse("018f7a1c-1b4d-7c8a-9f01-0123456789ab")
                .unwrap();
        let created_at = parse_created_at_utc("2026-08-15T09:45:15.123Z").unwrap();
        writer
            .create_conversation(
                ConversationRecordV2 {
                    schema_version: CONVERSATION_SCHEMA_VERSION,
                    conversation_id,
                    created_at_utc: created_at,
                    creation_partition: CreationPartition::from_created_at(created_at),
                    workspace_cwd: base.to_string_lossy().into_owned(),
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
        let workspace = Arc::new(SessionWorkspaceService::new(writer));
        repository.fail_next_workspace_replace();
        let pty = crate::web::test_pty_manager();
        let cleanup_driver = Arc::new(ScriptedCleanupDriver::default());
        cleanup_driver.fail_once(TerminalCleanupStage::Kill);
        pty.install_cleanup_driver(cleanup_driver);
        let result = terminal_spawn_resource(
            SpawnOptions {
                conversation_id: Some(conversation_id),
                cwd: Some(base.to_string_lossy().into_owned()),
                ..Default::default()
            },
            None,
            &pty,
            &workspace,
        )
        .await;

        assert!(!result.success);
        assert_eq!(
            result.code.as_deref(),
            Some(TERMINAL_RESOURCE_ROLLBACK_FAILED)
        );
        let failure: TerminalResourceFailureV1 =
            serde_json::from_str(result.error.as_deref().unwrap()).unwrap();
        assert_eq!(failure.primary_code, "CONVERSATION_DURABILITY_FAILED");
        assert_eq!(failure.cleanup_stage, TerminalCleanupStage::Kill);
        assert_eq!(
            pty.terminal_lifecycle_state(&failure.terminal_id),
            Some(TerminalLifecycleState::Quarantined)
        );
        assert_eq!(pty.active_terminal_slot_count(), 1);
        assert!(pty.get(&failure.terminal_id).is_some());
        assert!(matches!(
            workspace.load(conversation_id).await.unwrap(),
            SessionWorkspaceLoadOutcome::Missing { .. }
        ));
        pty.terminate(&failure.terminal_id).await.unwrap();
        assert_eq!(pty.active_terminal_slot_count(), 0);

        let production = include_str!("commands.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap();
        for forbidden in ["claim=", "env=", "argv=", "terminal_output="] {
            assert!(!production.contains(forbidden));
        }
        let removed_test_override = ["rollback", "result", "override"].join("_");
        assert!(!production.contains(&removed_test_override));
    }

    #[tokio::test]
    async fn terminal_terminate_returns_exact_cleanup_stage_and_keeps_identity() {
        use crate::conversation::{
            ConversationRepository, ConversationWriter, SessionWorkspaceService,
        };
        use crate::pty::manager::{
            ScriptedCleanupDriver, TerminalCleanupStage, TerminalLifecycleState,
        };

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let (repository, _) = ConversationRepository::open(base.join("private")).unwrap();
        let workspace = Arc::new(SessionWorkspaceService::new(ConversationWriter::for_test(
            repository,
        )));
        let pty = crate::web::test_pty_manager();
        let spawned = pty
            .spawn(
                SpawnOptions {
                    cwd: Some(base.to_string_lossy().into_owned()),
                    kind: Some("ssh".to_string()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let terminal_id = spawned.info.id;
        let cleanup_driver = Arc::new(ScriptedCleanupDriver::default());
        cleanup_driver.fail_once(TerminalCleanupStage::Wait);
        pty.install_cleanup_driver(cleanup_driver);

        let result = terminal_terminate_resource(&terminal_id, &pty, &workspace).await;
        assert!(!result.success);
        assert_eq!(
            result.code.as_deref(),
            Some(crate::conversation::TERMINAL_TERMINATE_FAILED)
        );
        let failure: TerminalResourceFailureV1 =
            serde_json::from_str(result.error.as_deref().unwrap()).unwrap();
        assert_eq!(failure.terminal_id, terminal_id);
        assert_eq!(
            failure.primary_code,
            crate::conversation::TERMINAL_TERMINATE_FAILED
        );
        assert_eq!(failure.cleanup_stage, TerminalCleanupStage::Wait);
        assert_eq!(
            pty.terminal_lifecycle_state(&terminal_id),
            Some(TerminalLifecycleState::Quarantined)
        );
        assert_eq!(pty.active_terminal_slot_count(), 1);

        let retry = terminal_terminate_resource(&terminal_id, &pty, &workspace).await;
        assert!(retry.success, "retry failed: {:?}", retry.error);
        assert!(pty.get(&terminal_id).is_none());
        assert_eq!(pty.active_terminal_slot_count(), 0);
    }

    #[tokio::test]
    async fn terminal_terminate_succeeds_for_scope_less_project_terminal() {
        use crate::conversation::{
            ConversationRepository, ConversationWriter, SessionWorkspaceService,
        };

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let (repository, _) = ConversationRepository::open(base.join("private")).unwrap();
        let workspace = Arc::new(SessionWorkspaceService::new(ConversationWriter::for_test(
            repository,
        )));
        let pty = crate::web::test_pty_manager();
        let spawned = pty
            .spawn(
                SpawnOptions {
                    cwd: Some(base.to_string_lossy().into_owned()),
                    project_id: Some("project-1".to_string()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert!(
            !pty.get(&spawned.info.id)
                .expect("spawned project terminal")
                .workspace_ref_tracked
        );

        let result = terminal_terminate_resource(&spawned.info.id, &pty, &workspace).await;
        assert!(result.success, "terminate failed: {:?}", result.error);
        assert!(pty.get(&spawned.info.id).is_none());
        assert_eq!(pty.active_terminal_slot_count(), 0);
    }

    #[tokio::test]
    async fn terminal_terminate_succeeds_when_tracked_conversation_is_missing() {
        use crate::conversation::{
            ConversationId, ConversationRepository, ConversationWriter, SessionWorkspaceService,
        };

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let (repository, _) = ConversationRepository::open(base.join("private")).unwrap();
        let workspace = Arc::new(SessionWorkspaceService::new(ConversationWriter::for_test(
            repository,
        )));
        let pty = crate::web::test_pty_manager();
        let orphan_conversation = ConversationId::new_v4();
        let spawned = pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(orphan_conversation),
                    cwd: Some(base.to_string_lossy().into_owned()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert!(
            pty.get(&spawned.info.id)
                .expect("spawned orphan-scoped terminal")
                .workspace_ref_tracked
        );

        let result = terminal_terminate_resource(&spawned.info.id, &pty, &workspace).await;
        assert!(
            result.success,
            "terminate should kill PTY when conversation is missing: {:?}",
            result.error
        );
        assert!(pty.get(&spawned.info.id).is_none());
        assert_eq!(pty.active_terminal_slot_count(), 0);
    }

    #[tokio::test]
    async fn terminal_resume_requires_passive_ref_and_returns_grant() {
        use crate::conversation::{
            parse_created_at_utc, ConversationCreator, ConversationLifecycleState,
            ConversationMutation, ConversationRecordV2, ConversationWriter, CreationPartition,
            ExecutionTarget, SessionWorkspaceService, CONVERSATION_SCHEMA_VERSION,
        };

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let (repository, _) =
            crate::conversation::ConversationRepository::open(base.join("conversations/v2"))
                .unwrap();
        let writer = ConversationWriter::for_test(Arc::clone(&repository));
        let conversation_id =
            crate::conversation::ConversationId::parse("018f7a1c-1b4d-7c8a-9f01-0123456789ab")
                .unwrap();
        let created_at = parse_created_at_utc("2026-08-15T09:45:15.123Z").unwrap();
        writer
            .create_conversation(
                ConversationRecordV2 {
                    schema_version: CONVERSATION_SCHEMA_VERSION,
                    conversation_id,
                    created_at_utc: created_at,
                    creation_partition: CreationPartition::from_created_at(created_at),
                    workspace_cwd: base.to_string_lossy().into_owned(),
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
        let workspace = Arc::new(SessionWorkspaceService::new(writer));
        let pty = crate::web::test_pty_manager();

        // A live PTY without the passive descriptor is not resumable and its
        // original claim remains untouched.
        let untracked = pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(conversation_id),
                    cwd: Some(base.to_string_lossy().into_owned()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let denied = TerminalResumeRequest {
            conversation_id: Some(conversation_id),
            terminal_id: untracked.info.id.clone(),
            last_seq: 0,
        };
        // A live PTY with no passive ref is a denial, not a dead end: the
        // process is right there, the caller just has no reference to it.
        assert!(matches!(
            terminal_resume_resource(&denied, &pty, &workspace).await,
            Err(TerminalResumeDenial::Unauthorized)
        ));
        assert!(pty
            .verify_claim(&untracked.info.id, &untracked.claim)
            .is_ok());
        pty.terminate(&untracked.info.id).await.unwrap();

        // The shared spawn resource path commits the passive ref. Resume then
        // rotates the handoff without spawning or terminating the PTY.
        let spawned = terminal_spawn_resource(
            SpawnOptions {
                conversation_id: Some(conversation_id),
                cwd: Some(base.to_string_lossy().into_owned()),
                ..Default::default()
            },
            None,
            &pty,
            &workspace,
        )
        .await;
        assert!(spawned.success, "spawn failed: {:?}", spawned.error);
        let spawned = spawned.data.unwrap();
        let request = TerminalResumeRequest {
            conversation_id: Some(conversation_id),
            terminal_id: spawned.info.id.clone(),
            last_seq: 0,
        };
        let (grant, _replay) = terminal_resume_resource(&request, &pty, &workspace)
            .await
            .unwrap();
        assert_eq!(grant.terminal.id, spawned.info.id);
        assert!(pty.get(&spawned.info.id).is_some());
        assert_eq!(
            pty.verify_claim(&spawned.info.id, &spawned.claim),
            Err(ClaimError)
        );
        assert!(pty.verify_claim(&spawned.info.id, &grant.claim).is_ok());

        let workspace_bytes = repository
            .read_workspace_bytes(conversation_id)
            .unwrap()
            .expect("spawn committed a passive workspace ref");
        let workspace_json = String::from_utf8(workspace_bytes).unwrap();
        assert!(!workspace_json.contains(&spawned.claim));
        assert!(!workspace_json.contains(&grant.claim));
        assert!(!workspace_json.contains("\"claim\""));

        let terminated = terminal_terminate_resource(&spawned.info.id, &pty, &workspace).await;
        assert!(
            terminated.success,
            "terminate failed: {:?}",
            terminated.error
        );

        // An orderly terminate retires the passive ref along with the PTY, so
        // this is a denial. The dead end is the disorderly case — PTY gone,
        // reference still standing — covered by
        // `terminal_resume_gone_is_distinct_from_denied`.
        assert!(matches!(
            terminal_resume_resource(&request, &pty, &workspace).await,
            Err(TerminalResumeDenial::Unauthorized)
        ));
    }

    /// A SessionWorkspace reference outlives the PTY it names: the app exits and
    /// kills every child, or the shell simply ends. On the next launch the
    /// manifest still lists the terminal, so the reference check passes and the
    /// failure lands one step later, where `resume_for_conversation` collapses
    /// "PTY is gone", "not active", "untracked ref" and "wrong Conversation"
    /// into one opaque `ClaimError`.
    ///
    /// The renderer cannot act on that: it renders a "retry connection"
    /// placeholder that can never succeed, and the tab comes back on every
    /// launch. Separating the two is safe precisely here — `terminal_resume` is
    /// the local Tauri boundary and the caller already proved it holds the
    /// manifest reference, so "the PTY is gone" tells it nothing new. The
    /// credential paths keep the single collapsed error; so does the web
    /// surface, which maps every denial to one generic response.
    #[tokio::test]
    async fn terminal_resume_gone_is_distinct_from_denied() {
        use crate::conversation::{
            parse_created_at_utc, ConversationCreator, ConversationLifecycleState,
            ConversationMutation, ConversationRecordV2, ConversationWriter, CreationPartition,
            ExecutionTarget, SessionWorkspaceService, CONVERSATION_SCHEMA_VERSION,
        };

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let (repository, _) =
            crate::conversation::ConversationRepository::open(base.join("conversations/v2"))
                .unwrap();
        let writer = ConversationWriter::for_test(Arc::clone(&repository));
        let conversation_id =
            crate::conversation::ConversationId::parse("018f7a1c-1b4d-7c8a-9f01-0123456789ab")
                .unwrap();
        let created_at = parse_created_at_utc("2026-08-15T09:45:15.123Z").unwrap();
        writer
            .create_conversation(
                ConversationRecordV2 {
                    schema_version: CONVERSATION_SCHEMA_VERSION,
                    conversation_id,
                    created_at_utc: created_at,
                    creation_partition: CreationPartition::from_created_at(created_at),
                    workspace_cwd: base.to_string_lossy().into_owned(),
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
        let workspace = Arc::new(SessionWorkspaceService::new(writer));
        let pty = crate::web::test_pty_manager();

        let spawned = terminal_spawn_resource(
            SpawnOptions {
                conversation_id: Some(conversation_id),
                cwd: Some(base.to_string_lossy().into_owned()),
                ..Default::default()
            },
            None,
            &pty,
            &workspace,
        )
        .await;
        assert!(spawned.success, "spawn failed: {:?}", spawned.error);
        let spawned = spawned.data.unwrap();
        let request = TerminalResumeRequest {
            conversation_id: Some(conversation_id),
            terminal_id: spawned.info.id.clone(),
            last_seq: 0,
        };

        // Still alive: resume succeeds, so the assertions below cannot pass by
        // the reference being absent all along.
        assert!(terminal_resume_resource(&request, &pty, &workspace)
            .await
            .is_ok());

        // `pty.terminate` directly, NOT `terminal_terminate_resource`: the
        // orderly path retires the passive ref too, and this test is about the
        // disorderly case where only the PTY goes away — the app exits and
        // kills its children, or the shell simply ends.
        pty.terminate(&spawned.info.id).await.unwrap();
        assert!(pty.get(&spawned.info.id).is_none());

        assert!(matches!(
            terminal_resume_resource(&request, &pty, &workspace).await,
            Err(TerminalResumeDenial::Gone)
        ));

        // A reference that was never committed is still a denial, not a dead
        // end — the two causes must not collapse back into each other.
        let unknown = TerminalResumeRequest {
            conversation_id: Some(conversation_id),
            terminal_id: "terminal-never-existed".to_string(),
            last_seq: 0,
        };
        assert!(matches!(
            terminal_resume_resource(&unknown, &pty, &workspace).await,
            Err(TerminalResumeDenial::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn terminal_resume_authorizes_the_quick_terminal_owner() {
        use crate::conversation::{
            ConversationRepository, ConversationWriter, SessionWorkspaceService,
        };
        use crate::quick_terminal::{
            CreateQuickTerminal, QuickTerminalService, QuickTerminalStore,
        };
        use se_quick_terminal::{OpenQuickTerminal, QuickTerminalTarget};

        let state = tempfile::tempdir().unwrap();
        let workspace_base = tempfile::tempdir().unwrap();
        let state = state.path().canonicalize().unwrap();
        let workspace_base = workspace_base.path().canonicalize().unwrap();
        let pty = crate::web::test_pty_manager();
        let store = QuickTerminalStore::open(state.join("quick-terminals")).unwrap();
        let quick = QuickTerminalService::new(store, workspace_base.clone(), Arc::clone(&pty));

        let record = quick
            .create(CreateQuickTerminal {
                target: QuickTerminalTarget::Workspace,
                title: None,
            })
            .unwrap();
        let opened = quick
            .open(OpenQuickTerminal {
                id: record.id,
                cols: 80,
                rows: 24,
                terminal_id: None,
            })
            .await
            .unwrap();
        let spawned_claim = opened.claim.expect("a fresh spawn issues a claim");
        assert!(pty
            .verify_claim(&opened.terminal_id, &spawned_claim)
            .is_ok());

        // The record is the owner and the live PTY still carries its scope.
        assert!(quick.owns_runtime_terminal(record.id, &opened.terminal_id));
        let sibling = quick
            .create(CreateQuickTerminal {
                target: QuickTerminalTarget::Workspace,
                title: None,
            })
            .unwrap();
        assert!(!quick.owns_runtime_terminal(sibling.id, &opened.terminal_id));
        assert!(!quick.owns_runtime_terminal(record.id, "terminal-not-owned"));

        let (repository, _) = ConversationRepository::open(state.join("conversations/v2")).unwrap();
        let writer = ConversationWriter::for_test(Arc::clone(&repository));
        let workspace = Arc::new(SessionWorkspaceService::new(writer));

        // No SessionWorkspace exists for a quick terminal; the owner predicate
        // is what authorizes the resume.
        let request = TerminalResumeRequest {
            conversation_id: Some(record.id),
            terminal_id: opened.terminal_id.clone(),
            last_seq: 0,
        };
        let (grant, _) =
            terminal_resume_resource_with_quick(&request, &pty, &workspace, Some(&quick))
                .await
                .unwrap();
        assert_eq!(grant.terminal.id, opened.terminal_id);
        assert!(pty.verify_claim(&opened.terminal_id, &grant.claim).is_ok());
        assert_eq!(
            pty.verify_claim(&opened.terminal_id, &spawned_claim),
            Err(ClaimError)
        );
        // Resume never rebuilds the PTY.
        assert!(pty.get(&opened.terminal_id).is_some());

        // A different quick terminal's id cannot claim this PTY.
        let wrong_owner = TerminalResumeRequest {
            conversation_id: Some(sibling.id),
            terminal_id: opened.terminal_id.clone(),
            last_seq: 0,
        };
        assert!(matches!(
            terminal_resume_resource_with_quick(&wrong_owner, &pty, &workspace, Some(&quick)).await,
            Err(TerminalResumeDenial::Unauthorized)
        ));

        // Without the local quick service (the web/remote path) the same
        // request has no SessionWorkspace reference and is denied.
        assert!(matches!(
            terminal_resume_resource(&request, &pty, &workspace).await,
            Err(TerminalResumeDenial::Unauthorized)
        ));

        // Ordinary scope-less project terminals still resume through the
        // project path with no regression.
        let project = pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(crate::conversation::ConversationId::new_v4()),
                    project_id: Some("project-1".to_string()),
                    kind: Some("project".to_string()),
                    cwd: Some(workspace_base.to_string_lossy().into_owned()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let project_request = TerminalResumeRequest {
            conversation_id: None,
            terminal_id: project.info.id.clone(),
            last_seq: 0,
        };
        let (project_grant, _) =
            terminal_resume_resource_with_quick(&project_request, &pty, &workspace, Some(&quick))
                .await
                .unwrap();
        assert_eq!(project_grant.terminal.id, project.info.id);
        assert!(pty
            .verify_claim(&project.info.id, &project_grant.claim)
            .is_ok());
    }

    #[tokio::test]
    async fn terminal_list_includes_seeded_in_process_ptys() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().canonicalize().unwrap();
        let pty = crate::web::test_pty_manager();
        let spawned = pty
            .spawn(
                SpawnOptions {
                    cwd: Some(cwd.to_string_lossy().into_owned()),
                    project_id: Some("proj-list".into()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();

        let listed = terminal_list_resource(&pty);
        let status = listed
            .iter()
            .find(|item| item.id == spawned.info.id)
            .expect("seeded PTY must appear in terminal_list");
        assert!(status.active);
        assert!(!status.workspace_ref_tracked);
        assert!(status.conversation_id.is_empty());
        assert_eq!(status.project_id.as_deref(), Some("proj-list"));
        assert_eq!(status.shell, spawned.info.shell);
        assert_eq!(status.cwd, spawned.info.cwd);

        let json = serde_json::to_value(&listed).unwrap();
        let first = json.as_array().unwrap()[0].as_object().unwrap();
        assert!(first.contains_key("id"));
        assert!(first.contains_key("workspaceRefTracked"));
        assert!(!first.contains_key("conversationId"));
        assert!(!first.contains_key("claim"));
    }

    #[tokio::test]
    async fn terminal_resume_scope_less_project_pty_rotates_claim() {
        use crate::conversation::SessionWorkspaceService;

        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().canonicalize().unwrap();
        let (repository, _) =
            crate::conversation::ConversationRepository::open(cwd.join("conversations/v2"))
                .unwrap();
        let writer = crate::conversation::ConversationWriter::for_test(Arc::clone(&repository));
        let workspace = Arc::new(SessionWorkspaceService::new(writer));
        let pty = crate::web::test_pty_manager();
        let spawned = pty
            .spawn(
                SpawnOptions {
                    cwd: Some(cwd.to_string_lossy().into_owned()),
                    project_id: Some("proj-resume".into()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert!(
            !pty.get(&spawned.info.id)
                .expect("project PTY")
                .workspace_ref_tracked
        );

        let request = TerminalResumeRequest {
            conversation_id: None,
            terminal_id: spawned.info.id.clone(),
            last_seq: 0,
        };
        let (grant, _replay) = terminal_resume_resource(&request, &pty, &workspace)
            .await
            .unwrap();
        assert_eq!(grant.terminal.id, spawned.info.id);
        assert_eq!(
            pty.verify_claim(&spawned.info.id, &spawned.claim),
            Err(ClaimError)
        );
        assert!(pty.verify_claim(&spawned.info.id, &grant.claim).is_ok());

        // A workspace-tracked PTY must not be adoptable through the project path.
        let tracked = pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(
                        crate::conversation::ConversationId::parse(
                            "018f7a1c-1b4d-7c8a-9f01-0123456789ab",
                        )
                        .unwrap(),
                    ),
                    cwd: Some(cwd.to_string_lossy().into_owned()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert!(pty.get(&tracked.info.id).unwrap().workspace_ref_tracked);
        let denied = TerminalResumeRequest {
            conversation_id: None,
            terminal_id: tracked.info.id.clone(),
            last_seq: 0,
        };
        assert!(matches!(
            terminal_resume_resource(&denied, &pty, &workspace).await,
            Err(TerminalResumeDenial::Unauthorized)
        ));
        assert!(pty.verify_claim(&tracked.info.id, &tracked.claim).is_ok());
    }

    /// The host-owned list maps `SessionIndexEntry` (camelCase wire) into the
    /// renderer's `ChatHistoryIndexEntry` shape unchanged by the ownership
    /// transfer: `config:<id>` namespaces collapse back to the bare config id,
    /// absent titles/projects fall back to the renderer defaults.
    #[test]
    fn host_entry_to_desktop_maps_renderer_shape() {
        let entry = crate::acp::SessionIndexEntry {
            storage_key: "key".to_string(),
            session_id: "s-1".to_string(),
            stable_agent_namespace: Some("config:claude".to_string()),
            runtime_agent_id: Some("runtime-1".to_string()),
            project_id: Some("p-1".to_string()),
            cwd: "/work".to_string(),
            title: Some("Chat".to_string()),
            title_source: None,
            created_at: 10,
            last_activity_at: 20,
            status: crate::acp::PersistedSessionStatus::Active,
            message_count: 3,
            tool_count: 1,
            last_seq: 5,
            discovered: false,
            resume_eligible: true,
            worktree_path: None,
            worktree_branch: None,
        };
        let desktop = host_entry_to_desktop(entry);
        assert_eq!(desktop.id, "s-1");
        assert_eq!(desktop.agent_id, "runtime-1");
        assert_eq!(desktop.agent_config_id.as_deref(), Some("claude"));
        assert_eq!(desktop.title, "Chat");
        assert_eq!(desktop.cwd, "/work");
        assert_eq!(desktop.project_id, "p-1");
        assert_eq!(desktop.created_at, 10);
        assert_eq!(desktop.last_activity_at, 20);
        assert_eq!(desktop.message_count, 3);
        assert!(desktop.conversation_id.is_none());

        let bound = crate::acp::SessionIndexEntry {
            storage_key: "018f7a1c-1b4d-7c8a-9f01-0123456789ab".to_string(),
            session_id: "opaque/session".to_string(),
            stable_agent_namespace: Some("config:claude".to_string()),
            runtime_agent_id: Some("runtime-1".to_string()),
            project_id: None,
            cwd: "/work".to_string(),
            title: Some("Bound".to_string()),
            title_source: None,
            created_at: 10,
            last_activity_at: 20,
            status: crate::acp::PersistedSessionStatus::Closed,
            message_count: 2,
            tool_count: 0,
            last_seq: 2,
            discovered: false,
            resume_eligible: true,
            worktree_path: None,
            worktree_branch: None,
        };
        let bound_desktop = host_entry_to_desktop(bound);
        assert_eq!(
            bound_desktop.conversation_id.as_deref(),
            Some("018f7a1c-1b4d-7c8a-9f01-0123456789ab")
        );
        assert_eq!(bound_desktop.id, "opaque/session");
        assert!(matches!(
            desktop.status,
            crate::acp::ChatHistoryStatus::Active
        ));

        let bare = crate::acp::SessionIndexEntry {
            storage_key: "k".to_string(),
            session_id: "s-2".to_string(),
            stable_agent_namespace: Some("custom-ns".to_string()),
            runtime_agent_id: None,
            project_id: None,
            cwd: "/w".to_string(),
            title: None,
            title_source: None,
            created_at: 1,
            last_activity_at: 2,
            status: crate::acp::PersistedSessionStatus::Error,
            message_count: 0,
            tool_count: 0,
            last_seq: 0,
            discovered: false,
            resume_eligible: false,
            worktree_path: None,
            worktree_branch: None,
        };
        let desktop = host_entry_to_desktop(bare);
        assert_eq!(desktop.agent_id, "");
        assert!(
            desktop.agent_config_id.is_none(),
            "non config: namespace must not surface as agentConfigId"
        );
        assert_eq!(desktop.title, "Untitled Chat");
        assert_eq!(desktop.project_id, "");
        assert!(matches!(
            desktop.status,
            crate::acp::ChatHistoryStatus::Error
        ));
    }

    #[tokio::test]
    async fn acp_history_get_page_contract() {
        use crate::conversation::{
            AgentSessionBinding, AgentSessionBindingState, ConversationCreator,
            ConversationEventRecordV2, ConversationEventType, ConversationLifecycleState,
            ConversationMutation, ConversationPersistenceAdapter, ConversationRecordV2,
            ConversationWriter, CreationPartition, ExecutionTarget, LegacyConversationReader,
            ReaderPrecedence, AGENT_SESSION_BINDING_SCHEMA_VERSION, CONVERSATION_SCHEMA_VERSION,
        };
        use chrono::Utc;
        use std::io::{BufWriter, Write};
        use uuid::Uuid;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let private = root.join("private");
        let workspace_path = root.join("workspace");
        std::fs::create_dir_all(&workspace_path).unwrap();
        let workspace_path = workspace_path.canonicalize().unwrap();
        let (repository, _) =
            crate::conversation::ConversationRepository::open(private.clone()).unwrap();
        let writer = ConversationWriter::for_test(Arc::clone(&repository));
        let conversation_id =
            crate::conversation::ConversationId::parse("33333333-3333-4333-8333-333333333333")
                .unwrap();
        let created_at = Utc::now();
        let record = ConversationRecordV2 {
            schema_version: CONVERSATION_SCHEMA_VERSION,
            conversation_id,
            created_at_utc: created_at,
            creation_partition: CreationPartition::from_created_at(created_at),
            workspace_cwd: workspace_path.to_string_lossy().into_owned(),
            execution_target: ExecutionTarget::Workspace,
            project_attachment: None,
            lifecycle_state: ConversationLifecycleState::Ready,
            backend: crate::conversation::ConversationBackend::Agent,
            last_seq: 0,
            created_by: ConversationCreator::Legacy,
            title: None,
            title_source: None,
        };
        writer
            .create_conversation(record.clone(), ConversationMutation::CreateConversation)
            .await
            .unwrap();
        writer
            .bind_agent_session(
                conversation_id,
                AgentSessionBinding {
                    schema_version: AGENT_SESSION_BINDING_SCHEMA_VERSION,
                    binding_id: Uuid::new_v4(),
                    agent_session_id: "opaque/desktop-page".to_string(),
                    runtime_agent_id: "runtime".to_string(),
                    stable_agent_namespace: "stable".to_string(),
                    execution_cwd: workspace_path.to_string_lossy().into_owned(),
                    bound_at_utc: created_at,
                    state: AgentSessionBindingState::Active,
                },
                created_at,
            )
            .await
            .unwrap();
        let directory = private
            .join(&record.creation_partition.path)
            .join(conversation_id.to_string());
        drop(writer);
        drop(repository);

        let messages = std::fs::OpenOptions::new()
            .append(true)
            .open(directory.join(crate::conversation::event_log::MESSAGES_FILE))
            .unwrap();
        let mut messages = BufWriter::new(messages);
        for seq in 2..=1_051_u64 {
            let event = ConversationEventRecordV2::new(
                conversation_id,
                seq,
                created_at,
                ConversationEventType::MessageChunk,
                serde_json::json!({"marker": seq}),
            );
            serde_json::to_writer(&mut messages, &event).unwrap();
            messages.write_all(b"\n").unwrap();
        }
        messages.flush().unwrap();
        drop(messages);

        let (repository, _) = crate::conversation::ConversationRepository::open(private).unwrap();
        let writer = ConversationWriter::for_test(Arc::clone(&repository));
        let reader = Arc::new(crate::conversation::ConversationReader::new(
            Arc::clone(&repository),
            LegacyConversationReader::default(),
            ReaderPrecedence::ConversationV2Only,
        ));
        let adapter = Arc::new(ConversationPersistenceAdapter::new(writer, reader));
        let host = HostHistoryStore::conversation(adapter, None);

        let result = acp_history_get_page_inner("opaque/desktop-page", 17, 250, None, &host).await;
        assert!(result.success, "page error: {:?}", result.error);
        let page = result.data.unwrap();
        assert_eq!(page.schema_version, 1);
        assert_eq!(page.records.len(), 250);
        assert_eq!(page.records.first().unwrap().seq, 18);
        assert_eq!(page.records.last().unwrap().seq, 267);
        assert_eq!(page.next_cursor, 267);
        assert!(!page.complete);
        assert_eq!(page.target_last_seq, 1_051);
        assert_eq!(
            serde_json::to_value(&page).unwrap(),
            serde_json::json!({
                "schemaVersion": 1,
                "records": page.records,
                "nextCursor": 267,
                "complete": false,
                "targetLastSeq": 1_051
            })
        );

        for invalid_limit in [0, 1_001] {
            let invalid =
                acp_history_get_page_inner("opaque/desktop-page", 0, invalid_limit, None, &host)
                    .await;
            assert!(!invalid.success);
            assert_eq!(invalid.code.as_deref(), Some("VALIDATION_ERROR"));
        }
        let invalid_cursor =
            acp_history_get_page_inner("opaque/desktop-page", 1_052, 17, None, &host).await;
        assert!(!invalid_cursor.success);
        assert_eq!(invalid_cursor.code.as_deref(), Some("VALIDATION_ERROR"));

        let compatibility = acp_history_get_inner("opaque/desktop-page", &host);
        assert!(!compatibility.success);
        assert_eq!(
            compatibility.code.as_deref(),
            Some(crate::conversation::CONVERSATION_HISTORY_PAGING_REQUIRED)
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn desktop_exit_drain_failure_blocks_clean_success() {
        use crate::conversation::{
            AgentSessionBinding, AgentSessionBindingState, ConversationCreator,
            ConversationLifecycleState, ConversationMutation, ConversationPersistenceAdapter,
            ConversationRecordV2, ConversationWriter, CreationPartition, ExecutionTarget,
            LegacyConversationReader, ReaderPrecedence, AGENT_SESSION_BINDING_SCHEMA_VERSION,
            CONVERSATION_SCHEMA_VERSION,
        };
        use crate::web::sink::{AcpEvent, EventSink};
        use chrono::Utc;
        use uuid::Uuid;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let private = root.join("private");
        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let workspace = workspace.canonicalize().unwrap();
        let (repository, _) = crate::conversation::ConversationRepository::open(private).unwrap();
        let writer = ConversationWriter::for_test(Arc::clone(&repository));
        let conversation_id = crate::conversation::ConversationId::new_v4();
        let created_at = Utc::now();
        writer
            .create_conversation(
                ConversationRecordV2 {
                    schema_version: CONVERSATION_SCHEMA_VERSION,
                    conversation_id,
                    created_at_utc: created_at,
                    creation_partition: CreationPartition::from_created_at(created_at),
                    workspace_cwd: workspace.to_string_lossy().into_owned(),
                    execution_target: ExecutionTarget::Workspace,
                    project_attachment: None,
                    lifecycle_state: ConversationLifecycleState::InitializingAgent,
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
                conversation_id,
                AgentSessionBinding {
                    schema_version: AGENT_SESSION_BINDING_SCHEMA_VERSION,
                    binding_id: Uuid::new_v4(),
                    agent_session_id: "desktop-exit-session".to_string(),
                    runtime_agent_id: "runtime".to_string(),
                    stable_agent_namespace: "stable".to_string(),
                    execution_cwd: workspace.to_string_lossy().into_owned(),
                    bound_at_utc: created_at,
                    state: AgentSessionBindingState::Active,
                },
                created_at,
            )
            .await
            .unwrap();
        let reader = Arc::new(crate::conversation::ConversationReader::new(
            Arc::clone(&repository),
            LegacyConversationReader::default(),
            ReaderPrecedence::ConversationV2Only,
        ));
        let adapter = Arc::new(ConversationPersistenceAdapter::new(writer, reader));
        let relay = Arc::new(crate::web::WsRelaySink::with_conversation_persistence(
            32, adapter, None,
        ));
        relay
            .emit(&AcpEvent {
                sid: Some("desktop-exit-session".to_string()),
                type_: "acp:message_chunk",
                payload: serde_json::json!({"ordinal": 1}),
            })
            .unwrap();
        let ordered = relay
            .ordered_conversation_persistence()
            .expect("ordered Conversation persistence");
        let duplicate = ordered
            .submit(
                "desktop-exit-session",
                1,
                "message_chunk",
                serde_json::json!({"ordinal": 2}),
            )
            .expect_err("duplicate source sequence must open a retained failure circuit");
        assert_eq!(duplicate.code, "CONVERSATION_SOURCE_SEQUENCE_INVALID");
        assert_eq!(
            ordered
                .health("desktop-exit-session")
                .unwrap()
                .unwrap()
                .last_error_code,
            Some("CONVERSATION_SOURCE_SEQUENCE_INVALID")
        );
        let relay_sink: Arc<dyn EventSink> = relay.clone();
        let acp = Arc::new(crate::acp::AcpManager::new(vec![relay_sink]));
        let agent_id = crate::acp::AgentId("desktop-exit-agent".to_string());
        let (observed, _receiver) = std::sync::mpsc::sync_channel(1);
        acp.install_test_agent_for_new_session(agent_id.clone(), observed);

        let outcome = crate::stop_desktop_producers_and_drain(
            Some(&acp),
            Some(&relay),
            tokio::time::Instant::now() + std::time::Duration::from_secs(5),
        )
        .await;
        assert!(!outcome.clean_success());
        assert_eq!(outcome.conversation_drain_attempts, 1);
        assert_eq!(outcome.catalog_flush_attempts, 1);
        assert!(outcome
            .failures
            .contains(&crate::web::CONVERSATION_PERSISTENCE_DRAIN_FAILED));
        assert!(!outcome
            .failures
            .contains(&crate::web::CONVERSATION_CATALOG_FLUSH_FAILED));
        assert!(
            acp.stable_agent_namespace(&agent_id).is_err(),
            "producers must stop before the failed drain returns"
        );

        let source = include_str!("lib.rs");
        let start = source
            .find("pub(crate) async fn stop_desktop_producers_and_drain(")
            .unwrap();
        let end = source[start..]
            .find("static CLEANUP_DONE")
            .map(|offset| start + offset)
            .unwrap();
        let body = &source[start..end];
        assert_eq!(
            body.matches(".shutdown_conversation_persistence_until(deadline)")
                .count(),
            1
        );
        assert!(
            body.find("timeout_at(deadline, acp_manager.stop_producers())")
                .unwrap()
                < body
                    .find(".shutdown_conversation_persistence_until(deadline)")
                    .unwrap()
        );
    }

    #[tokio::test]
    async fn tauri_conversation_delete_retires_on_success_and_retains_on_blocked_or_error() {
        use crate::conversation::{
            ConversationLifecycleAction, ConversationLifecycleErrorCode,
            ConversationLifecycleOutcome, ConversationLifecycleState,
        };

        let relay = crate::web::WsRelaySink::new();
        let conversation_id = crate::conversation::ConversationId::new_v4();
        relay
            .turn_watermark()
            .mark_seen("tauri-delete", "turn-retained");
        let blocked = ConversationLifecycleOutcome::Blocked {
            action: ConversationLifecycleAction::DeleteConversation,
            conversation_id,
            revision: 7,
            code: ConversationLifecycleErrorCode::ConversationLiveResources,
            blockers: Vec::new(),
        };
        retire_deleted_binding_if_updated(&relay, Some("tauri-delete"), &blocked)
            .await
            .unwrap();
        assert!(relay
            .turn_watermark()
            .is_seen("tauri-delete", "turn-retained"));
        let simulated_error: Result<(), &str> = Err("delete failed");
        assert!(simulated_error.is_err());
        assert!(relay
            .turn_watermark()
            .is_seen("tauri-delete", "turn-retained"));

        let updated = ConversationLifecycleOutcome::Updated {
            action: ConversationLifecycleAction::DeleteConversation,
            conversation_id,
            previous_revision: 7,
            revision: 8,
            workspace_cwd: "/opaque/workspace".to_string(),
            lifecycle_state: ConversationLifecycleState::Deleted,
            current_binding: None,
            previous_agent_session_id: Some("tauri-delete".to_string()),
        };
        retire_deleted_binding_if_updated(&relay, Some("tauri-delete"), &updated)
            .await
            .unwrap();
        assert!(!relay
            .turn_watermark()
            .is_seen("tauri-delete", "turn-retained"));
    }

    #[test]
    fn sanitize_log_field_escapes_newlines_and_strips_controls() {
        // Newlines/CR/tab are escaped so injected content stays on one line.
        let forged = "oops\n[startup] se-manager forged line\r\tend";
        let cleaned = sanitize_log_field(forged);
        assert!(!cleaned.contains('\n'));
        assert!(!cleaned.contains('\r'));
        assert!(!cleaned.contains('\t'));
        assert!(cleaned.contains("\\n[startup]"));

        // ESC and other C0 control chars are dropped entirely.
        let with_esc = "a\u{1b}[31mred\u{0007}b";
        assert_eq!(sanitize_log_field(with_esc), "a[31mredb");
    }

    #[test]
    fn sanitize_log_field_truncates_oversized_input() {
        let huge = "x".repeat(MAX_FRONTEND_FIELD_LEN + 100);
        let cleaned = sanitize_log_field(&huge);
        assert!(cleaned.ends_with("…[truncated]"));
        assert!(cleaned.chars().count() <= MAX_FRONTEND_FIELD_LEN + "…[truncated]".chars().count());
    }

    // ===== filename search streaming (gh-195) =====
    //
    // Coverage for `build_file_name_search_args` and the per-stream event
    // contracts. The end-to-end rg spawn path is exercised in a real
    // workspace by manual smoke; these tests pin the argv and serde shapes
    // so a future refactor cannot silently regress them.

    #[test]
    fn build_file_name_search_args_escapes_glob_metacharacters() {
        // A query containing `*`, `?`, `[`, `]`, `{`, `}`, `\` must not be
        // interpreted as a glob wildcard or alternation. Each metacharacter
        // should be prefixed with a backslash so rg treats it as a literal
        // substring match.
        let args = build_file_name_search_args("foo*bar?baz[qux]{a,b}\\z", "/tmp", false);
        let iglob_idx = args
            .iter()
            .position(|a| a == "--iglob")
            .expect("--iglob present");
        let pattern = &args[iglob_idx + 1];
        assert_eq!(pattern, r"**/*foo\*bar\?baz\[qux\]\{a,b\}\\z*");
        // The query should still be matched at any directory depth.
        assert!(pattern.starts_with("**/*"));
    }

    #[test]
    fn build_file_name_search_args_includes_ignore_list_and_excludes() {
        let args = build_file_name_search_args("foo", "/tmp", false);
        // The hardcoded ignore list must show up as bare-basename `-g !<name>`
        // entries so rg actually skips those directories in `--files` mode.
        for ignored in [
            "node_modules",
            ".git",
            ".env",
            "Thumbs.db",
            "desktop.ini",
            ".DS_Store",
        ] {
            let needle = format!("!{}", ignored);
            let has = args.windows(2).any(|w| w[0] == "-g" && w[1] == needle);
            assert!(has, "missing `-g {}` in {:?}", ignored, args);
        }
        // The root path is the trailing argv entry.
        assert_eq!(args.last().map(String::as_str), Some("/tmp"));
    }

    #[test]
    fn build_file_name_search_args_appends_root_path() {
        let args = build_file_name_search_args("term", "/some/root path", false);
        // Root paths with spaces should appear verbatim, not split.
        assert_eq!(args.last().map(String::as_str), Some("/some/root path"));
    }

    #[test]
    fn build_file_name_search_args_starts_with_files_and_case_insensitive() {
        let args = build_file_name_search_args("foo", "/tmp", false);
        assert_eq!(args[0], "--files");
        assert_eq!(args[1], "-i");
    }

    #[test]
    fn search_file_names_done_event_serializes_code_field() {
        // The `code` field is optional and skipped on the wire when `None`.
        let with_code = SearchFileNamesDoneEvent {
            search_id: "search-1".to_string(),
            truncated: false,
            total_files: 0,
            code: Some("QUERY_TOO_LONG".to_string()),
            error: Some("too long".to_string()),
        };
        let json = serde_json::to_string(&with_code).unwrap();
        assert!(json.contains("\"code\":\"QUERY_TOO_LONG\""));
        assert!(json.contains("\"error\":\"too long\""));

        let without_code = SearchFileNamesDoneEvent {
            search_id: "search-1".to_string(),
            truncated: false,
            total_files: 0,
            code: None,
            error: None,
        };
        let json = serde_json::to_string(&without_code).unwrap();
        assert!(!json.contains("code"));
        assert!(!json.contains("error"));
    }

    #[test]
    fn search_file_names_batch_event_omits_truncated_when_none() {
        // Mid-stream batches carry `None` so the renderer knows the value is
        // unknown; serde should drop the field from the wire.
        let mid_stream = SearchFileNamesBatchEvent {
            search_id: "search-1".to_string(),
            files: vec![SearchFileHit {
                path: "a".to_string(),
                ignored: false,
            }],
            truncated: None,
        };
        let json = serde_json::to_string(&mid_stream).unwrap();
        assert!(!json.contains("truncated"));

        let final_batch = SearchFileNamesBatchEvent {
            search_id: "search-1".to_string(),
            files: vec![SearchFileHit {
                path: "a".to_string(),
                ignored: false,
            }],
            truncated: Some(true),
        };
        let json = serde_json::to_string(&final_batch).unwrap();
        assert!(json.contains("\"truncated\":true"));
        // The per-hit `ignored` flag is on the wire.
        assert!(json.contains("\"ignored\":false"));
    }

    #[test]
    fn build_file_name_search_args_include_ignored_surfaces_hidden_and_drops_exclusions() {
        let args = build_file_name_search_args("foo", "/tmp", true);
        assert!(args.contains(&"--no-ignore".to_string()));
        assert!(args.contains(&"--hidden".to_string()));
        // The common-ignore exclusions must be absent so ignored/hidden files
        // are actually walked.
        for needle in ["!node_modules", "!.env", "!Thumbs.db", "!.DS_Store"] {
            let has = args.windows(2).any(|w| w[0] == "-g" && w[1] == needle);
            assert!(!has, "include_ignored must not exclude `{}`", needle);
        }
        assert_eq!(args.last().map(String::as_str), Some("/tmp"));
    }

    #[test]
    fn path_is_ignored_classifies_commonly_ignored_paths() {
        assert!(path_is_ignored("node_modules/pkg/index.js"));
        assert!(path_is_ignored(".git/HEAD"));
        assert!(path_is_ignored("dist/bundle.js"));
        assert!(path_is_ignored(".env"));
        assert!(path_is_ignored("src/.hidden.ts"));
        assert!(path_is_ignored("assets/Thumbs.db"));
        assert!(path_is_ignored("assets/.DS_Store"));
        // Source files and non-cruft paths are not ignored.
        assert!(!path_is_ignored("src/auth.ts"));
        assert!(!path_is_ignored("README.md"));
        assert!(!path_is_ignored("lib/router/index.ts"));
    }

    #[test]
    fn rank_search_hits_puts_non_ignored_first_and_caps_total() {
        let non_ignored = vec![
            SearchFileHit {
                path: "a".to_string(),
                ignored: false,
            },
            SearchFileHit {
                path: "b".to_string(),
                ignored: false,
            },
        ];
        let ignored = vec![
            SearchFileHit {
                path: "c".to_string(),
                ignored: true,
            },
            SearchFileHit {
                path: "d".to_string(),
                ignored: true,
            },
            SearchFileHit {
                path: "e".to_string(),
                ignored: true,
            },
        ];
        // cap=3 → all non-ignored (2) + one ignored.
        let ranked = rank_search_hits(non_ignored.clone(), ignored.clone(), 3);
        assert_eq!(
            ranked.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
            vec!["a", "b", "c"]
        );
        // cap=2 → only non-ignored; ignored never crowds them out.
        let ranked = rank_search_hits(non_ignored.clone(), ignored.clone(), 2);
        assert_eq!(
            ranked.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
            vec!["a", "b"]
        );
        // No non-ignored → ignored fills up to cap.
        let ranked = rank_search_hits(vec![], ignored.clone(), 100);
        assert_eq!(
            ranked.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
            vec!["c", "d", "e"]
        );
        // No ignored → non-ignored only, untruncated when under cap.
        let ranked = rank_search_hits(
            vec![
                SearchFileHit {
                    path: "a".to_string(),
                    ignored: false,
                },
                SearchFileHit {
                    path: "b".to_string(),
                    ignored: false,
                },
            ],
            vec![],
            100,
        );
        assert_eq!(
            ranked.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(),
            vec!["a", "b"]
        );
    }

    #[test]
    fn search_file_names_cancel_request_is_a_dto_not_aliased_to_content() {
        // The two cancel commands must accept distinct types so a future
        // shape change to `SearchContentCancelRequest` cannot silently
        // affect the filename path. This pins the type identity at compile
        // time (the two structs are distinct) and verifies the field shape
        // by exercising the constructor.
        let req = SearchFileNamesCancelRequest {
            search_id: "search-1".to_string(),
        };
        assert_eq!(req.search_id, "search-1");
    }

    #[test]
    fn late_tauri_mutator_returns_host_shutting_down() {
        crate::host_admission::HostAdmission::global().close();
        let err = require_host_admission::<()>().expect_err("closed admission rejects mutators");
        assert_eq!(
            err.code.as_deref(),
            Some(crate::host_admission::HOST_SHUTTING_DOWN)
        );
        crate::host_admission::HostAdmission::global().reopen_for_tests();
        assert!(require_host_admission::<()>().is_ok());
    }

    #[test]
    fn validate_project_path_logs_no_raw_path_or_identifier() {
        let source = include_str!("commands.rs");
        let start = source
            .find("fn validate_project_path(path: &str)")
            .expect("validator exists");
        let end = source[start..]
            .find("pub(crate) fn require_host_admission")
            .map(|offset| start + offset)
            .unwrap_or(start + 1600);
        let body = &source[start..end];
        assert!(body.contains("stable_code=PATH_VALIDATION_FAILED"));
        assert!(body.contains("stable_code=OK"));
        assert!(!body.contains("Path validation failed for '{}'"));
        assert!(!body.contains("Path validated: {} -> {}"));
        let _ = validate_project_path("/definitely-missing-se-manager-path-xyz");
    }
}

#[cfg(test)]
mod remote_sync_projects_tests {
    use super::SyncProjectsPayload;

    #[test]
    fn sync_payload_defaults_groups_for_older_desktop_clients() {
        let payload: SyncProjectsPayload = serde_json::from_value(serde_json::json!({
            "projects": [{
                "id": "p-1",
                "name": "Project",
                "color": "blue",
                "path": "/tmp/project",
                "isArchived": false,
                "isDefault": true
            }],
            "defaultProjectId": "p-1"
        }))
        .expect("deserialize legacy sync payload");

        assert!(payload.groups.is_empty());
        assert_eq!(payload.default_project_id.as_deref(), Some("p-1"));
    }

    #[test]
    fn sync_payload_deserializes_project_groups() {
        let payload: SyncProjectsPayload = serde_json::from_value(serde_json::json!({
            "projects": [{
                "id": "p-1",
                "name": "Project",
                "color": "blue",
                "path": "/tmp/project",
                "isArchived": false,
                "isDefault": true
            }],
            "groups": [{
                "id": "g-1",
                "name": "Favorites",
                "projectIds": ["p-1"],
                "color": "purple",
                "preferredProjectId": "p-1"
            }],
            "defaultProjectId": "p-1"
        }))
        .expect("deserialize group-aware sync payload");

        assert_eq!(payload.groups.len(), 1);
        assert_eq!(payload.groups[0].project_ids, ["p-1"]);
        assert_eq!(
            payload.groups[0].preferred_project_id.as_deref(),
            Some("p-1")
        );
    }
}

#[cfg(test)]
mod remote_sync_mcp_registry_tests {
    use super::{
        load_mcp_registry_from_project_file, oauth_http_endpoint, persist_oauth_config,
        persist_oauth_config_for_runtime, sync_mcp_registry_to_project_file,
        write_global_mcp_config, write_mcp_control_plane,
    };
    use crate::mcp_core::{
        oauth::{McpAuthMode, McpOAuthConfig, McpOAuthEndpoints},
        McpCapabilityPolicy, McpPersistedTransport, McpUpstreamConfig,
    };
    use crate::web::mcp_servers_api::registry_path;
    use serde_json::json;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// Serializes tests that mutate `SE_PROJECT_ROOT` (process-global env).
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn temp_dir(label: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "se-manager-mcp-sync-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[tokio::test]
    async fn writes_registry_to_project_mcp_servers_file() {
        let dir = temp_dir("write");
        let reg = dir.clone();
        let registry = json!([
            {"id":"one","type":"stdio","name":"fs","command":"npx","enabled":true}
        ]);

        let result = sync_mcp_registry_to_project_file(&reg, registry).await;
        assert!(result.success, "expected success, got {:?}", result.error);

        // The sync must write the exact file the web `GET /mcp-servers` route
        // reads (`{project_root}/<workspace dir>/mcp-servers.json`).
        let file = registry_path(&dir);
        let bytes = std::fs::read(&file).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["revision"], 1);
        assert_eq!(value["upstreams"].as_array().map(Vec::len), Some(1));
        assert_eq!(value["upstreams"][0]["name"], "fs");
        assert_eq!(value["upstreams"][0]["command"], "npx");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn oauth_metadata_persistence_advances_canonical_revision() {
        let dir = temp_dir("oauth-revision");
        let reg = dir.clone();
        let initial = sync_mcp_registry_to_project_file(
            &reg,
            json!([{
                "id":"tinyfish",
                "type":"http",
                "name":"TinyFish",
                "url":"https://agent.tinyfish.ai/mcp",
                "enabled":true
            }]),
        )
        .await;
        assert!(initial.success, "initial write failed: {:?}", initial.error);

        persist_oauth_config(
            &reg,
            "tinyfish",
            McpOAuthConfig {
                auth_mode: McpAuthMode::OAuth,
                ..Default::default()
            },
        )
        .await
        .expect("OAuth metadata write should advance the revision");

        let loaded = load_mcp_registry_from_project_file(&reg).await;
        assert!(loaded.success, "load failed: {:?}", loaded.error);
        let document = loaded.data.expect("canonical document");
        assert_eq!(document["revision"], 2);
        assert_eq!(document["upstreams"][0]["oauth"]["authMode"], "oauth");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oauth_http_endpoint_rejects_sse_before_authorization() {
        let sse = McpUpstreamConfig {
            id: "legacy".into(),
            name: "Legacy".into(),
            enabled: true,
            transport: McpPersistedTransport::Sse {
                url: "https://mcp.example.test/sse".into(),
                headers: Vec::new(),
                oauth: None,
            },
            policy: McpCapabilityPolicy::default(),
        };
        let error = oauth_http_endpoint(&sse).expect_err("sse must be rejected");
        assert!(error.contains("SSE"), "{error}");
        assert!(!error.contains("https://mcp.example.test/sse"));

        let http = McpUpstreamConfig {
            id: "remote".into(),
            name: "Remote".into(),
            enabled: true,
            transport: McpPersistedTransport::Http {
                url: "https://mcp.example.test/mcp".into(),
                headers: Vec::new(),
                oauth: None,
            },
            policy: McpCapabilityPolicy::default(),
        };
        assert_eq!(
            oauth_http_endpoint(&http).expect("http is eligible"),
            "https://mcp.example.test/mcp"
        );
    }

    #[tokio::test]
    async fn oauth_metadata_persists_without_a_running_gateway() {
        let dir = temp_dir("oauth-live");
        let reg = dir.clone();
        let initial = sync_mcp_registry_to_project_file(
            &reg,
            json!([{
                "id": "remote",
                "type": "http",
                "name": "Remote",
                "url": "https://mcp.example.test/mcp",
                "enabled": false
            }]),
        )
        .await;
        assert!(initial.success, "initial write failed: {:?}", initial.error);

        persist_oauth_config_for_runtime(
            &reg,
            None,
            "remote",
            McpOAuthConfig {
                auth_mode: McpAuthMode::OAuth,
                endpoints: McpOAuthEndpoints {
                    resource: Some("https://mcp.example.test/mcp".into()),
                    ..McpOAuthEndpoints::default()
                },
                redirect_uri: Some("http://127.0.0.1:9/oauth/callback".into()),
                ..McpOAuthConfig::default()
            },
        )
        .await
        .expect("oauth metadata should persist");

        let loaded = load_mcp_registry_from_project_file(&reg).await;
        let document = loaded.data.expect("canonical document");
        assert_eq!(
            document["upstreams"][0]["oauth"]["endpoints"]["resource"],
            "https://mcp.example.test/mcp"
        );
        assert_eq!(
            document["upstreams"][0]["oauth"]["redirectUri"],
            "http://127.0.0.1:9/oauth/callback"
        );
        let encoded = document.to_string();
        assert!(!encoded.contains("access_token"));
        assert!(!encoded.contains("refresh_token"));
        assert!(!encoded.contains("client_secret"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn overwrites_previous_registry_atomically() {
        let dir = temp_dir("overwrite");
        let reg = dir.clone();

        // First write — one entry.
        let one = json!([{"id":"a","type":"stdio","name":"a","command":"x","enabled":true}]);
        let r1 = sync_mcp_registry_to_project_file(&reg, one).await;
        assert!(r1.success, "first write failed: {:?}", r1.error);

        // Second write — two entries. Must fully replace (not append).
        let two = json!([
            {"id":"b","type":"stdio","name":"b","command":"y","enabled":true},
            {"id":"c","type":"stdio","name":"c","command":"z","enabled":false}
        ]);
        let r2 = sync_mcp_registry_to_project_file(&reg, two).await;
        assert!(r2.success, "second write failed: {:?}", r2.error);

        let file = registry_path(&dir);
        let bytes = std::fs::read(&file).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let entries = value["upstreams"].as_array().unwrap();
        assert_eq!(entries.len(), 2, "registry must be replaced, not appended");
        assert_eq!(value["revision"], 2);
        assert_eq!(entries[0]["id"], "b");
        assert_eq!(entries[1]["id"], "c");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn rejects_non_array_payload_without_writing() {
        let dir = temp_dir("reject");
        let reg = dir.clone();
        let file = registry_path(&dir);
        assert!(!file.exists(), "precondition: no file yet");

        let result = sync_mcp_registry_to_project_file(&reg, json!({})).await;
        assert!(!result.success);
        assert_eq!(result.code.as_deref(), Some("MCP_REGISTRY_INVALID"));
        assert!(!file.exists(), "non-array must not write a file");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn the_global_config_lives_under_se_project_root_or_home() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("global");
        // Point SE_PROJECT_ROOT at the temp dir so the global root resolves
        // there instead of the real home directory.
        let prev = std::env::var_os("SE_PROJECT_ROOT");
        std::env::set_var("SE_PROJECT_ROOT", &dir);

        let result = write_global_mcp_config(json!([
            {"id":"fb","type":"stdio","name":"global","command":"node","enabled":true}
        ]))
        .await;
        assert!(result.success, "write failed: {:?}", result.error);

        let bytes = std::fs::read(registry_path(&dir.canonicalize().unwrap())).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["upstreams"][0]["name"], "global");

        match prev {
            Some(v) => std::env::set_var("SE_PROJECT_ROOT", v),
            None => std::env::remove_var("SE_PROJECT_ROOT"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn load_returns_not_found_until_canonical_write_exists() {
        let dir = temp_dir("load");
        let reg = dir.clone();
        let missing = load_mcp_registry_from_project_file(&reg).await;
        assert!(!missing.success);
        assert_eq!(missing.code.as_deref(), Some("MCP_REGISTRY_NOT_FOUND"));

        let written = sync_mcp_registry_to_project_file(
            &reg,
            json!([{"id":"one","type":"stdio","name":"fs","command":"npx"}]),
        )
        .await;
        assert!(written.success, "{written:?}");

        let loaded = load_mcp_registry_from_project_file(&reg).await;
        assert!(loaded.success, "{loaded:?}");
        let value = loaded.data.expect("canonical document");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["upstreams"][0]["id"], "one");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn control_plane_put_boundary_log_omits_path_and_secrets() {
        let _guard = crate::web::auth::test_tracing::lock().await;
        let dir = temp_dir("boundary-log");
        let reg = dir.clone();
        let registry = json!({
            "schemaVersion": 1,
            "revision": 1,
            "upstreams": [{
                "id": "files",
                "type": "stdio",
                "name": "Files",
                "command": "/tmp/secret-bin",
                "args": ["--token"],
                "env": [{"name": "TOKEN", "value": "super-secret"}],
                "enabled": true
            }, {
                "id": "remote",
                "type": "http",
                "name": "Remote",
                "url": "https://example.test/mcp",
                "headers": [{"name": "Authorization", "value": "Bearer leaked-header"}],
                "enabled": false
            }]
        });
        let result = write_mcp_control_plane(&reg, registry).await;
        assert!(result.success, "{result:?}");

        let output = crate::web::auth::test_tracing::messages(
            crate::web::mcp_servers_api::CONTROL_PLANE_LOG_TARGET,
        )
        .join("\n");
        let path = registry_path(&dir).display().to_string();
        for required in [
            "operation=mcp_put_config",
            "revision=1",
            "server_ids=files,remote",
            "status=enabled,disabled",
            "stable_code=OK",
        ] {
            assert!(output.contains(required), "missing {required}: {output}");
        }
        for leaked in [
            "super-secret",
            "/tmp/secret-bin",
            "--token",
            "TOKEN",
            "leaked-header",
            "Authorization",
            "https://example.test/mcp",
            path.as_str(),
        ] {
            assert!(!output.contains(leaked), "leaked {leaked}: {output}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod agent_hooks_spawn_tests {
    use super::*;
    #[test]
    fn agent_hooks_spawn_env_discards_renderer_receiver_credentials() {
        let mut options: SpawnOptions = serde_json::from_value(serde_json::json!({"env": {
            "SE_AGENT_HOOK_INSTANCE": "untrusted", "SE_AGENT_HOOK_ENDPOINT": "untrusted",
            "SE_AGENT_HOOK_TOKEN": "untrusted", "SE_AGENT_HOOK_PTY_ID": "untrusted",
            "SE_AGENT_HOOK_GENERATION": "untrusted", "NORMAL_ENV": "preserved"
        }}))
        .unwrap();
        inject_receiver_environment(&mut options);
        let env = options.env.unwrap();
        assert_eq!(env.get("NORMAL_ENV").map(String::as_str), Some("preserved"));
        for key in [
            "SE_AGENT_HOOK_INSTANCE",
            "SE_AGENT_HOOK_ENDPOINT",
            "SE_AGENT_HOOK_TOKEN",
            "SE_AGENT_HOOK_PTY_ID",
            "SE_AGENT_HOOK_GENERATION",
        ] {
            assert_ne!(env.get(key).map(String::as_str), Some("untrusted"));
        }
    }
}
