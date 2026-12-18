// Module declarations
mod acp;
mod acp_binary_install;
mod acp_registry_snapshot;
pub mod agent_accounts;
pub mod agent_chat;
pub mod agent_hooks;
mod agent_registry;
/// Runtime-neutral AI channel, credential, analysis, and Fx contracts.
/// No provider I/O and no keyring access live in this skeleton.
pub mod ai_channels;
pub use se_foundation::brand;
mod browser_tab_manager;
pub mod cli;
mod cli_session;
mod commands;
pub mod doctor;
pub mod github;
pub mod plugin_capability_gateway;
pub mod plugin_capability_registry;
mod plugin_commands;
mod plugin_ui_protocol;
mod preview_protocol;
pub use se_agent_session as conversation;
pub mod core;
/// The injectable seam every OS-keychain read/write goes through. Public
/// because the brand-migration harness in `tests/` links this crate as an
/// external dependency and has to be able to substitute the backend.
pub mod credentials;
mod editor_workspaces;
/// OS-level "open with" hand-off: cold-start arguments, second-instance
/// launches, and `RunEvent::Opened` URLs. Public because `main` records the
/// launcher arguments before Tauri starts.
pub mod external_open;
mod file_pasteboard;
mod fs_copy;
/// Batch resolution of reported file paths (diff headers, stack traces,
/// terminal links) into existing absolute paths.
mod fs_resolver;
mod fs_watcher;
mod git_clone;
use se_foundation::host_admission;
pub mod conversation_host;
#[cfg(test)]
mod conversation_host_tests;
pub mod conversation_roots;
mod keybinding_schemes;
pub mod legacy_appdata;
mod logging;
mod macos_permissions;
/// Runtime-neutral contracts for the independent HTTP-first MCP Core.
pub mod mcp_core;
/// Cross-agent conversation memory index: normalizes Claude Code / Codex / pi
/// transcripts into one shape, stores a searchable projection host-private per
/// project, and serves it over MCP. Public because the standalone binary's
/// read-only MCP subcommand links this crate.
pub mod memory_index;
/// Read-only probe for pre-rename brand data (T-MIG-DETECT). Public because the
/// brand-migration integration tests link this crate as an external dependency.
pub mod migration_detect;
/// User-initiated merge orchestrator for the pre-rename roots (T-MIG-RUN).
pub mod migration_run;
mod migrations;
mod project_gitignore;
mod pty_tauri;
mod screen;
pub use se_terminal_core::quick_terminal;
mod quick_terminal_commands;
mod quick_terminal_migration;
/// Shared host-backed staging for remote screenshot attachments typed into a
/// terminal (remote-only; the desktop paste flow uses the clipboard).
pub mod remote_attachments;
use se_foundation::path_validation;
use se_pty as pty;
mod remote;
pub mod scheduled_tasks;
mod secure_storage;
// Opt-in `se-server` self-update subsystem. The library module itself is
// intentionally NOT feature-gated so its full test suite — including signature
// verification — runs under the spec's default `cargo test` gate. Only the
// standalone binary wiring (server_main.rs) is gated by `standalone-server`.
pub mod server_update;
use se_foundation::shell_paths;
// Desktop-side channel manifest fetch for the insider/nightly updater path.
// Routes the manifest fetch through Rust (reqwest) so CSP/CORS do not block it.
pub mod skills;
pub mod ssh;
pub mod system_hotkeys;
use se_pty::trackers;
mod updater_api;
pub mod usage;
pub mod web;
pub use web::file_preview;
/// Local memory timeline for the GUI and the WebKit helpers it owns. macOS
/// only: it relies on Darwin `libproc` (`proc_pid_rusage`, `proc_pidinfo`).
#[cfg(target_os = "macos")]
mod webview_memory;
pub mod webview_storage_handoff;
pub mod worktree;
mod worktree_ops_commands;

// The credential paths the brand migration has to be able to exercise for real.
// `secure_storage` and `ssh` stay private: only the two credential surfaces are
// re-exported, not the Tauri commands or the SSH manager around them.
pub use secure_storage::{keyring_delete, keyring_get, keyring_set};
pub use ssh::credential_store as ssh_credential_store;
pub use ssh::known_hosts_migration;

#[cfg(target_os = "windows")]
use crate::shell_paths::git_bash_paths;
use migrations::MigrationManager;
use remote::RemoteServerState;
use serde::{Deserialize, Serialize};
use std::env;
use std::path::Path;
use std::process::Command;
use std::sync::OnceLock;
use std::sync::{Arc, Mutex, RwLock};
use tauri::{Emitter, Manager, RunEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_store::StoreExt;

#[cfg(not(target_os = "linux"))]
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};

/// Install the same persisted desktop consent service for the headless host.
/// There is no local Tauri renderer to receive banner events in this process.
#[cfg(feature = "standalone-server")]
pub fn initialize_headless_remote_desktop(app_data_dir: std::path::PathBuf) -> Result<(), String> {
    let store = Arc::new(remote::TunnelConfigStore::new(app_data_dir));
    remote::desktop::DesktopService::initialize(store, |_| {}).map(|_| ())
}

const MENU_ID_CHECK_FOR_UPDATES: &str = "check-for-updates";
const MENU_ID_RELOAD: &str = "view-reload";
const MENU_ID_TOGGLE_DEVTOOLS: &str = "view-toggle-devtools";
const MENU_ID_ZOOM_RESET: &str = "view-zoom-reset";
const MENU_ID_ZOOM_IN: &str = "view-zoom-in";
const MENU_ID_ZOOM_OUT: &str = "view-zoom-out";
const MENU_ID_TOGGLE_FULLSCREEN: &str = "view-toggle-fullscreen";
const MENU_ID_LEARN_MORE: &str = "help-learn-more";
const MENU_ID_REVEAL_LOGS: &str = "help-reveal-logs";
const MENU_ID_EXPORT_LOG_FILE: &str = "help-export-log-file";
const MENU_ID_COPY_LOG_CONTENTS: &str = "help-copy-log-contents";
const MENU_ID_EXPORT_LOG_DEFAULT: &str = "help-export-log-default";
const MENU_ID_CLOSE_TAB: &str = "window-close-tab";
const MENU_ID_SELECT_ALL: &str = "edit-select-all";
const MENU_EVENT_CLOSE_TAB: &str = "menu:close-tab";
/// Must stay equal to `MENU_EVENT_SELECT_ALL` in
/// `src/renderer/hooks/use-menu-select-all.ts` — the renderer listens for this
/// exact topic, and a rename on one side silently disables Select All.
const MENU_EVENT_SELECT_ALL: &str = "menu:select-all";
const MENU_EVENT_CHECK_FOR_UPDATES_TRIGGERED: &str = "updater:check-for-updates-triggered";

// Tray menu IDs
const TRAY_ID: &str = "se-manager-tray";
const TRAY_MENU_SHOW: &str = "tray-show";
const TRAY_MENU_QUIT: &str = "tray-quit";
/// Quits and also shuts down both Cores, ending every terminal and agent
/// session. Plain quit leaves the Cores running for the next launch to adopt.
#[cfg(unix)]
const TRAY_MENU_QUIT_END_SESSIONS: &str = "tray-quit-end-sessions";
#[cfg(target_os = "macos")]
const MENU_ID_QUIT_END_SESSIONS: &str = "app-quit-end-sessions";
const TRAY_QUIT_REQUESTED_EVENT: &str = "tray:quit-requested";
const LEARN_MORE_URL: &str = "https://github.com/qinsehm1128/termul-new";
const DEFAULT_ZOOM_FACTOR: f64 = 1.0;
const MIN_ZOOM_FACTOR: f64 = 0.5;
const MAX_ZOOM_FACTOR: f64 = 3.0;
const ZOOM_STEP: f64 = 0.1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NativeUiLanguage {
    En,
    ZhCn,
}

static NATIVE_UI_LANGUAGE: OnceLock<RwLock<NativeUiLanguage>> = OnceLock::new();

#[cfg(test)]
const NATIVE_APP_MENU_LABEL_KEYS: &[&str] = &[
    "menu.file",
    "menu.edit",
    "menu.view",
    "menu.window",
    "menu.help",
    "menu.undo",
    "menu.redo",
    "menu.cut",
    "menu.copy",
    "menu.paste",
    "menu.selectAll",
    "menu.reload",
    "menu.actualSize",
    "menu.zoomIn",
    "menu.zoomOut",
    "menu.toggleFullscreen",
    "menu.toggleDevtools",
    "menu.closeTab",
    "menu.minimize",
    "menu.maximize",
    "menu.closeWindow",
    "menu.checkUpdates",
    "menu.learnMore",
    "menu.revealLogs",
    "menu.exportLog",
    "menu.copyLogs",
    "menu.exportLogDefault",
    "menu.about",
    "menu.services",
    "menu.hide",
    "menu.hideOthers",
    "menu.showAll",
    "menu.quit",
    "menu.quitKeepSessions",
    "menu.quitEndSessions",
    "tray.show",
    "tray.quit",
    "tray.quitKeepSessions",
    "tray.quitEndSessions",
    "dialog.error",
    "dialog.success",
    "dialog.copied",
    "log.files",
    "log.resolvePath",
    "log.notFound",
    "log.exportSuccess",
    "log.exportFailed",
    "log.copyFailed",
    "log.copySuccess",
    "log.readFailed",
    "log.defaultDirFailed",
];

#[derive(Debug, Default, PartialEq, Eq)]
struct AppMenuSuspensionState {
    suspended: bool,
}

impl AppMenuSuspensionState {
    fn is_suspended(&self) -> bool {
        self.suspended
    }

    fn suspend(&mut self) {
        self.suspended = true;
    }

    fn restore(&mut self) {
        self.suspended = false;
    }
}

static APP_MENU_SUSPENSION_STATE: OnceLock<Mutex<AppMenuSuspensionState>> = OnceLock::new();

fn app_menu_suspension_state() -> &'static Mutex<AppMenuSuspensionState> {
    APP_MENU_SUSPENSION_STATE.get_or_init(|| Mutex::new(AppMenuSuspensionState::default()))
}

/// Serializes native UI language updates (language state + app-menu rebuild +
/// tray replacement) so concurrent `set_native_ui_language` calls cannot
/// reorder and leave stale labels installed. Distinct from the app-menu
/// suspension state, which only tracks menu rebuild suspension.
static NATIVE_UI_LANGUAGE_STATE: OnceLock<Mutex<()>> = OnceLock::new();

fn native_ui_language_state() -> &'static Mutex<()> {
    NATIVE_UI_LANGUAGE_STATE.get_or_init(|| Mutex::new(()))
}

fn native_ui_language() -> NativeUiLanguage {
    *NATIVE_UI_LANGUAGE
        .get_or_init(|| RwLock::new(NativeUiLanguage::En))
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn update_native_ui_language(language: &str) {
    let language = if language.eq_ignore_ascii_case("zh-CN") {
        NativeUiLanguage::ZhCn
    } else {
        NativeUiLanguage::En
    };
    *NATIVE_UI_LANGUAGE
        .get_or_init(|| RwLock::new(NativeUiLanguage::En))
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = language;
}

fn native_label_for(language: NativeUiLanguage, key: &str) -> &str {
    match (language, key) {
        (NativeUiLanguage::ZhCn, "menu.file") => "文件",
        (NativeUiLanguage::ZhCn, "menu.edit") => "编辑",
        (NativeUiLanguage::ZhCn, "menu.view") => "视图",
        (NativeUiLanguage::ZhCn, "menu.window") => "窗口",
        (NativeUiLanguage::ZhCn, "menu.help") => "帮助",
        (NativeUiLanguage::ZhCn, "menu.undo") => "撤销",
        (NativeUiLanguage::ZhCn, "menu.redo") => "重做",
        (NativeUiLanguage::ZhCn, "menu.cut") => "剪切",
        (NativeUiLanguage::ZhCn, "menu.copy") => "复制",
        (NativeUiLanguage::ZhCn, "menu.paste") => "粘贴",
        (NativeUiLanguage::ZhCn, "menu.selectAll") => "全选",
        (NativeUiLanguage::ZhCn, "menu.reload") => "重新加载",
        (NativeUiLanguage::ZhCn, "menu.actualSize") => "实际大小",
        (NativeUiLanguage::ZhCn, "menu.zoomIn") => "放大",
        (NativeUiLanguage::ZhCn, "menu.zoomOut") => "缩小",
        (NativeUiLanguage::ZhCn, "menu.toggleFullscreen") => "切换全屏",
        (NativeUiLanguage::ZhCn, "menu.toggleDevtools") => "切换开发者工具",
        (NativeUiLanguage::ZhCn, "menu.closeTab") => "关闭标签页",
        (NativeUiLanguage::ZhCn, "menu.minimize") => "最小化",
        (NativeUiLanguage::ZhCn, "menu.maximize") => "最大化",
        (NativeUiLanguage::ZhCn, "menu.closeWindow") => "关闭窗口",
        (NativeUiLanguage::ZhCn, "menu.checkUpdates") => "检查更新...",
        (NativeUiLanguage::ZhCn, "menu.learnMore") => "了解更多",
        (NativeUiLanguage::ZhCn, "menu.revealLogs") => "显示日志文件",
        (NativeUiLanguage::ZhCn, "menu.exportLog") => "导出日志文件...",
        (NativeUiLanguage::ZhCn, "menu.copyLogs") => "复制日志内容",
        (NativeUiLanguage::ZhCn, "menu.exportLogDefault") => "将日志导出到默认目录",
        (NativeUiLanguage::ZhCn, "menu.about") => "关于 Se Manager",
        (NativeUiLanguage::ZhCn, "menu.services") => "服务",
        (NativeUiLanguage::ZhCn, "menu.hide") => "隐藏 Se",
        (NativeUiLanguage::ZhCn, "menu.hideOthers") => "隐藏其他应用",
        (NativeUiLanguage::ZhCn, "menu.showAll") => "全部显示",
        (NativeUiLanguage::ZhCn, "menu.quit") => "退出 Se",
        (NativeUiLanguage::ZhCn, "menu.quitKeepSessions") => "退出 Se（保留终端）",
        (NativeUiLanguage::ZhCn, "menu.quitEndSessions") => "退出 Se 并结束所有终端",
        (NativeUiLanguage::ZhCn, "tray.show") => "显示 Se",
        (NativeUiLanguage::ZhCn, "tray.quit") => "退出 Se",
        (NativeUiLanguage::ZhCn, "tray.quitKeepSessions") => "退出 Se（保留终端）",
        (NativeUiLanguage::ZhCn, "tray.quitEndSessions") => "退出 Se 并结束所有终端",
        (NativeUiLanguage::ZhCn, "dialog.error") => "错误",
        (NativeUiLanguage::ZhCn, "dialog.success") => "成功",
        (NativeUiLanguage::ZhCn, "dialog.copied") => "已复制",
        (NativeUiLanguage::ZhCn, "log.files") => "日志文件",
        (NativeUiLanguage::ZhCn, "log.resolvePath") => "无法确定日志文件路径",
        (NativeUiLanguage::ZhCn, "log.notFound") => "日志文件尚不存在",
        (NativeUiLanguage::ZhCn, "log.exportSuccess") => "日志文件已成功导出到",
        (NativeUiLanguage::ZhCn, "log.exportFailed") => "导出日志文件失败",
        (NativeUiLanguage::ZhCn, "log.copyFailed") => "复制到剪贴板失败",
        (NativeUiLanguage::ZhCn, "log.copySuccess") => "日志内容已复制到剪贴板。",
        (NativeUiLanguage::ZhCn, "log.readFailed") => "读取日志文件失败",
        (NativeUiLanguage::ZhCn, "log.defaultDirFailed") => "无法确定默认目录（下载或桌面）",
        (_, "menu.file") => "File",
        (_, "menu.edit") => "Edit",
        (_, "menu.view") => "View",
        (_, "menu.window") => "Window",
        (_, "menu.help") => "Help",
        (_, "menu.undo") => "Undo",
        (_, "menu.redo") => "Redo",
        (_, "menu.cut") => "Cut",
        (_, "menu.copy") => "Copy",
        (_, "menu.paste") => "Paste",
        (_, "menu.selectAll") => "Select All",
        (_, "menu.reload") => "Reload",
        (_, "menu.actualSize") => "Actual Size",
        (_, "menu.zoomIn") => "Zoom In",
        (_, "menu.zoomOut") => "Zoom Out",
        (_, "menu.toggleFullscreen") => "Toggle Full Screen",
        (_, "menu.toggleDevtools") => "Toggle DevTools",
        (_, "menu.closeTab") => "Close Tab",
        (_, "menu.minimize") => "Minimize",
        (_, "menu.maximize") => "Maximize",
        (_, "menu.closeWindow") => "Close Window",
        (_, "menu.checkUpdates") => "Check for Updates...",
        (_, "menu.learnMore") => "Learn More",
        (_, "menu.revealLogs") => "Reveal Log File",
        (_, "menu.exportLog") => "Export Log File...",
        (_, "menu.copyLogs") => "Copy Log Contents",
        (_, "menu.exportLogDefault") => "Export Log to Default Directory",
        (_, "menu.about") => "About Se Manager",
        (_, "menu.services") => "Services",
        (_, "menu.hide") => "Hide Se",
        (_, "menu.hideOthers") => "Hide Others",
        (_, "menu.showAll") => "Show All",
        (_, "menu.quit") => "Quit Se",
        (_, "menu.quitKeepSessions") => "Quit Se (Keep Terminals Running)",
        (_, "menu.quitEndSessions") => "Quit Se and End All Terminals",
        (_, "tray.show") => "Show Se",
        (_, "tray.quit") => "Quit Se",
        (_, "tray.quitKeepSessions") => "Quit Se (Keep Terminals Running)",
        (_, "tray.quitEndSessions") => "Quit Se and End All Terminals",
        (_, "dialog.error") => "Error",
        (_, "dialog.success") => "Success",
        (_, "dialog.copied") => "Copied",
        (_, "log.files") => "Log Files",
        (_, "log.resolvePath") => "Could not resolve log file path",
        (_, "log.notFound") => "Log file does not exist yet",
        (_, "log.exportSuccess") => "Log file successfully exported to",
        (_, "log.exportFailed") => "Failed to export log file",
        (_, "log.copyFailed") => "Failed to copy to clipboard",
        (_, "log.copySuccess") => "Log contents successfully copied to clipboard.",
        (_, "log.readFailed") => "Failed to read log file",
        (_, "log.defaultDirFailed") => {
            "Could not resolve a default directory (Downloads or Desktop)"
        }
        _ => key,
    }
}

fn native_label(key: &'static str) -> &'static str {
    native_label_for(native_ui_language(), key)
}

struct ViewMenuState {
    zoom_factor: Mutex<f64>,
}

impl Default for ViewMenuState {
    fn default() -> Self {
        Self {
            zoom_factor: Mutex::new(DEFAULT_ZOOM_FACTOR),
        }
    }
}

#[cfg(target_os = "windows")]
fn resolve_executable_from_path(command: &str) -> Option<String> {
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};

    if command.contains('\\') || command.contains('/') {
        let candidate = Path::new(command);
        return candidate.exists().then(|| command.to_string());
    }

    let path_var = env::var_os("PATH")?;
    let pathext_var =
        env::var_os("PATHEXT").unwrap_or_else(|| OsString::from(".COM;.EXE;.BAT;.CMD"));

    let command_path = Path::new(command);
    let has_extension = command_path.extension().is_some();

    let mut extensions: Vec<OsString> = Vec::new();
    if has_extension {
        extensions.push(OsString::new());
    } else {
        extensions.push(OsString::new());
        for ext in pathext_var
            .to_string_lossy()
            .split(';')
            .filter(|s| !s.trim().is_empty())
        {
            extensions.push(OsString::from(ext.trim()));
        }
    }

    for dir in env::split_paths(&path_var) {
        for ext in &extensions {
            let candidate: PathBuf = if ext.is_empty() {
                dir.join(command)
            } else {
                dir.join(format!("{}{}", command, ext.to_string_lossy()))
            };
            if candidate.exists() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }

    None
}

// Re-exports for commands
pub use acp::{
    AcpCatalogService, AcpInstallService, AcpManager, ChatHistoryStore, FileProjectRegistry,
    SessionPersistence, WorkspaceManifestService,
};
pub fn set_acp_npm_local_root(path: std::path::PathBuf) {
    acp::npm_local::set_root(path);
}
// Host-injected `plan` MCP tool: the `--internal-mcp-plan-server`
// subcommand branch in `main.rs` + `server_main.rs` reaches `host_mcp::CHILD_ARG`
// + `host_mcp::child::run()` through this re-export (the `acp` module itself is
// private). See `acp/host_mcp/mod.rs` + spec `spec-acp-host-todo-plan-tool.md`.
pub use acp::host_mcp;
pub use conversation::{
    AgentSessionBinding, ConversationErrorCode, ConversationId, ConversationLifecycleState,
    ConversationRecordV2, CreationPartition, ExecutionTarget, ProjectAttachment,
    TerminalResourceRef,
};
pub use pty::{PtyManager, SpawnOptions};

/// Identity this app advertises to the shells it spawns (`TERM_PROGRAM`).
pub fn terminal_program() -> pty::TerminalProgram {
    pty::TerminalProgram {
        name: brand::canonical().display_name.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    }
}
pub use scheduled_tasks::ScheduledTaskStore;
pub use trackers::{CwdTracker, ExitCodeTracker, GitTracker, TerminalEventHub};
// Desktop ACP event sink: wraps the Tauri `AppHandle` so the dispatcher's
// `Vec<Arc<dyn EventSink>>` fan-out reaches the renderer as `acp:*` events
// (byte-for-byte unchanged from before Story 1.1). The headless `se-server`
// binary (Story 1.2) will instead pass a `WsRelaySink`-backed list with no
// `AppHandle` at all.
use web::{
    PermissionRendezvous, ProjectRegistry, QuestionRendezvous, RemoteAccessAuthority,
    TauriEventSink, WsRelaySink,
};

/// Synthetic project id used when `terminal_open` targets an unregistered
/// directory. Quick terminals are keyed by their own id; this value only keeps
/// the quick-terminal target shape valid.
const MCP_UNREGISTERED_PROJECT_ID: &str = "mcp-unregistered";

/// Open a project terminal for the workspace MCP provider. Returns the PTY id.
pub async fn mcp_open_project_terminal(
    terminal: &crate::core::TerminalServiceHandle,
    project_id: &str,
    cwd: String,
    engine: se_pty::screen::TerminalScreenEngine,
) -> Result<String, crate::mcp_core::host_capabilities::HostCapabilityError> {
    let options =
        crate::commands::project_spawn_options_from_intent(project_id, cwd, 120, 32, engine);
    terminal
        .runtime()
        .spawn_trusted(options)
        .await
        .map_err(|_| {
            crate::mcp_core::host_capabilities::HostCapabilityError::new(
                "TERMINAL_SPAWN_FAILED",
                "Terminal could not be opened",
            )
        })
}

/// Create and open a quick terminal for the workspace MCP provider. Returns
/// `(terminal_id, quick_terminal_id, target_route)`.
pub async fn mcp_open_quick_terminal(
    terminal: &crate::core::TerminalServiceHandle,
    cwd: String,
    title: Option<String>,
) -> Result<(String, String, String), crate::mcp_core::host_capabilities::HostCapabilityError> {
    let unavailable = || {
        crate::mcp_core::host_capabilities::HostCapabilityError::new(
            "TERMINAL_SPAWN_FAILED",
            "Quick terminal could not be opened",
        )
    };
    let created =
        crate::quick_terminal_commands::request::<_, crate::quick_terminal::QuickTerminalRecord>(
            terminal,
            crate::quick_terminal::METHOD_CREATE,
            &crate::quick_terminal::CreateQuickTerminal {
                target: se_quick_terminal::QuickTerminalTarget::ProjectRoot {
                    project_id: MCP_UNREGISTERED_PROJECT_ID.to_string(),
                    project_root: cwd,
                },
                title,
            },
        )
        .await;
    let record = created.data.ok_or_else(unavailable)?;
    let opened =
        crate::quick_terminal_commands::request::<_, crate::quick_terminal::QuickTerminalOpened>(
            terminal,
            crate::quick_terminal::METHOD_OPEN,
            &crate::quick_terminal::OpenQuickTerminal {
                id: record.id,
                cols: 120,
                rows: 32,
                terminal_id: None,
            },
        )
        .await;
    let opened = opened.data.ok_or_else(unavailable)?;
    Ok((
        opened.terminal_id,
        record.id.to_string(),
        format!("/quick-terminals/{}", record.id),
    ))
}

/// Dispatch an authorized single-line startup command into a newly spawned PTY.
/// Brief settling allows interactive shells (e.g. zsh/fish) to open stdin without
/// discarding early input, while `se-pty` buffers all stdout/stderr from spawn so
/// late-attaching UI clients replay the complete first-screen output.
pub async fn mcp_dispatch_initial_command(
    terminal: &crate::core::TerminalServiceHandle,
    terminal_id: &str,
    command: &str,
) -> Result<(), crate::mcp_core::host_capabilities::HostCapabilityError> {
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let payload = format!("{command}\r");
    match terminal.runtime().write(terminal_id, &payload).await {
        Ok(()) => {
            log::info!(
                target: "se_manager::mcp_core::workspace",
                "operation=mcp_terminal_initial_command terminal_id={} bytes={} stable_code=OK",
                terminal_id,
                command.len()
            );
            Ok(())
        }
        Err(_) => {
            log::warn!(
                target: "se_manager::mcp_core::workspace",
                "operation=mcp_terminal_initial_command terminal_id={} bytes={} stable_code=TERMINAL_WRITE_FAILED",
                terminal_id,
                command.len()
            );
            Err(
                crate::mcp_core::host_capabilities::HostCapabilityError::new(
                    "TERMINAL_WRITE_FAILED",
                    "Initial command could not be dispatched",
                ),
            )
        }
    }
}

/// Desktop host effects for the workspace MCP provider: renderer events,
/// shared-live broadcasts and real PTY/quick-terminal creation.
struct DesktopWorkspaceActions {
    app: tauri::AppHandle,
    registry: Arc<ProjectRegistry>,
}

#[async_trait::async_trait]
impl crate::mcp_core::host_service::WorkspaceHostActions for DesktopWorkspaceActions {
    async fn on_project_imported(
        &self,
        project: &crate::web::project_registry::ProjectSummary,
        group_id: Option<&str>,
        activate: bool,
    ) -> Result<(), crate::mcp_core::host_capabilities::HostCapabilityError> {
        use tauri::{Emitter, Manager};
        let _ = self.app.emit_to(
            "main",
            "se:mcp-workspace-project-mutated",
            serde_json::json!({
                "action": "import",
                "project": {
                    "id": project.id,
                    "name": project.name,
                    "path": project.path,
                    "color": project.color,
                },
                "groupId": group_id,
                "activate": activate,
            }),
        );
        if let Some(relay) = self.app.try_state::<Arc<WsRelaySink>>() {
            let default_id = self.registry.snapshot().default_project_id;
            web::broadcast_projects_changed(&relay, default_id.as_deref());
        }
        Ok(())
    }

    async fn on_project_removed(
        &self,
        project_id: &str,
    ) -> Result<(), crate::mcp_core::host_capabilities::HostCapabilityError> {
        use tauri::{Emitter, Manager};
        let _ = self.app.emit_to(
            "main",
            "se:mcp-workspace-project-mutated",
            serde_json::json!({"action": "remove", "projectId": project_id}),
        );
        if let Some(relay) = self.app.try_state::<Arc<WsRelaySink>>() {
            let default_id = self.registry.snapshot().default_project_id;
            web::broadcast_projects_changed(&relay, default_id.as_deref());
        }
        Ok(())
    }

    async fn open_terminal(
        &self,
        request: crate::mcp_core::host_service::OpenTerminalRequest,
    ) -> Result<
        crate::mcp_core::host_service::OpenTerminalOutcome,
        crate::mcp_core::host_capabilities::HostCapabilityError,
    > {
        use tauri::{Emitter, Manager};
        let terminal = self
            .app
            .try_state::<crate::core::TerminalServiceHandle>()
            .map(|state| state.inner().clone())
            .ok_or_else(|| {
                crate::mcp_core::host_capabilities::HostCapabilityError::new(
                    "HOST_UNAVAILABLE",
                    "Terminal service is unavailable",
                )
            })?;
        let mut project_id = None;
        let mut quick_terminal_id = None;
        let (terminal_id, target_route) = match request.project_id.as_deref() {
            Some(id) => {
                let engine = self
                    .registry
                    .switch_context(id)
                    .map(|context| context.terminal_screen_engine)
                    .unwrap_or_default();
                let terminal_id =
                    mcp_open_project_terminal(&terminal, id, request.cwd.clone(), engine).await?;
                project_id = Some(id.to_string());
                (
                    terminal_id.clone(),
                    format!("/?projectId={id}&terminalId={terminal_id}"),
                )
            }
            None => {
                let (terminal_id, quick_id, route) =
                    mcp_open_quick_terminal(&terminal, request.cwd.clone(), request.title.clone())
                        .await?;
                quick_terminal_id = Some(quick_id);
                (terminal_id, route)
            }
        };
        let focused_window = if request.focus_window {
            match self.app.get_webview_window("main") {
                Some(window) => {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                    true
                }
                None => false,
            }
        } else {
            false
        };
        let _ = self.app.emit_to(
            "main",
            "se:mcp-open-terminal",
            serde_json::json!({
                "terminalId": terminal_id,
                "projectId": project_id,
                "quickTerminalId": quick_terminal_id,
                "cwd": request.cwd,
                "title": request.title,
                "targetRoute": target_route,
            }),
        );
        let command_dispatched = if let Some(command) = request.initial_command.as_deref() {
            mcp_dispatch_initial_command(&terminal, &terminal_id, command).await?;
            true
        } else {
            false
        };
        Ok(crate::mcp_core::host_service::OpenTerminalOutcome {
            terminal_id,
            project_id,
            quick_terminal_id,
            cwd: request.cwd,
            title: request.title,
            target_route,
            focused_window,
            command_dispatched,
            host_mode: "desktop".to_string(),
        })
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    pub name: String,
    pub path: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DetectedShells {
    pub available: Vec<ShellInfo>,
    pub default: Option<ShellInfo>,
}

/// Cache for shell detection results to avoid repeated `where` command spawns
static AVAILABLE_SHELLS_CACHE: OnceLock<Vec<ShellInfo>> = OnceLock::new();
static CACHE_CALL_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[tauri::command]
fn detect_shells() -> Result<DetectedShells, String> {
    detect_shells_inner()
}

/// Reusable shell-detection entry point (same logic as the `detect_shells`
/// Tauri command, without the `#[tauri::command]` macro). The HTTP `/shells`
/// route (`web::fs_api::shells`) calls this directly so the web/remote path
/// can reach shell detection without a Tauri runtime.
pub(crate) fn detect_shells_inner() -> Result<DetectedShells, String> {
    let count = CACHE_CALL_COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    log::debug!("[ShellDetect] detect_shells called (call #{})", count);

    let shells = AVAILABLE_SHELLS_CACHE.get_or_init(|| {
        log::debug!("[ShellDetect] Computing available shells (cached)");
        get_available_shells()
    });
    let default = get_default_shell_info();

    Ok(DetectedShells {
        available: shells.clone(),
        default,
    })
}

#[tauri::command]
fn get_default_shell() -> Result<ShellInfo, String> {
    get_default_shell_info().ok_or_else(|| "No default shell found".to_string())
}

#[tauri::command]
fn get_home_directory() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        Ok(env::var("USERPROFILE")
            .or_else(|_| env::var("HOME"))
            .unwrap_or_else(|_| "C:\\".to_string()))
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(env::var("HOME").unwrap_or_else(|_| "/tmp".to_string()))
    }
}

/// Temporarily remove the native application menu so its keyboard accelerators
/// (e.g. `Cmd+W`, `Cmd+R`, `Cmd+C`) stop intercepting key events before they
/// reach the webview. The renderer's shortcut recorder calls this while it is
/// capturing a keybinding so the user can record any combination, including
/// ones that collide with a menu accelerator. No-op on Linux (no app menu).
#[tauri::command]
fn suspend_app_menu(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(target_os = "linux"))]
    {
        let mut state = app_menu_suspension_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.is_suspended() {
            app.remove_menu().map_err(|e| e.to_string())?;
            state.suspend();
            log::debug!("[native-ui] app menu suspended");
        }
    }
    #[cfg(target_os = "linux")]
    let _ = &app;
    Ok(())
}

/// Restore the native application menu removed by `suspend_app_menu`. Rebuilds
/// the menu from scratch so accelerators resume working once recording ends.
#[tauri::command]
fn restore_app_menu(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(target_os = "linux"))]
    {
        let mut state = app_menu_suspension_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.is_suspended() {
            let menu = build_app_menu(&app).map_err(|e| e.to_string())?;
            app.set_menu(menu).map_err(|e| e.to_string())?;
            state.restore();
            log::debug!("[native-ui] app menu restored");
        }
    }
    #[cfg(target_os = "linux")]
    let _ = &app;
    Ok(())
}

#[tauri::command]
fn set_native_ui_language(app: tauri::AppHandle, language: String) -> Result<(), String> {
    // Serialize the complete native UI update: language state + app-menu rebuild
    // + tray replacement, so a stale concurrent call cannot install older labels.
    let _guard = native_ui_language_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    update_native_ui_language(&language);

    #[cfg(not(target_os = "linux"))]
    {
        let state = app_menu_suspension_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.is_suspended() {
            log::debug!("[native-ui] deferred app menu language rebuild while suspended");
        } else {
            let menu = build_app_menu(&app).map_err(|error| {
                log::error!(
                    "[native-ui] build_app_menu failed for language={}: {error}",
                    language
                );
                error.to_string()
            })?;
            app.set_menu(menu).map_err(|error| {
                log::error!(
                    "[native-ui] app.set_menu failed for language={}: {error}",
                    language
                );
                error.to_string()
            })?;
        }
    }

    #[cfg(desktop)]
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let menu = build_tray_menu(&app).map_err(|error| {
            log::error!(
                "[native-ui] build_tray_menu failed for language={}: {error}",
                language
            );
            error.to_string()
        })?;
        tray.set_menu(Some(menu)).map_err(|error| {
            log::error!(
                "[native-ui] tray.set_menu failed for language={}: {error}",
                language
            );
            error.to_string()
        })?;
        let _ = tray.set_tooltip(Some("Se Manager"));
    }

    log::info!("[native-ui] applied language={}", language);
    Ok(())
}

/// How often archives past the retention are swept while the app runs.
const LOG_RETENTION_SWEEP_INTERVAL: std::time::Duration =
    std::time::Duration::from_secs(6 * 60 * 60);

/// Sweep the log directory on an interval with the retention last reported by
/// the renderer. The first sweep happens when the renderer reports it.
fn spawn_log_retention_sweep(log_dir: std::path::PathBuf) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(LOG_RETENTION_SWEEP_INTERVAL);
        interval.tick().await;
        loop {
            interval.tick().await;
            let dir = log_dir.clone();
            if let Ok(removed) = tauri::async_runtime::spawn_blocking(move || {
                logging::prune_logs_with_current_retention(&dir)
            })
            .await
            {
                if !removed.is_empty() {
                    log::info!("[logs] operation=retention_sweep removed={}", removed.len());
                }
            }
        }
    });
}

/// Adopt the user's log retention (days) and delete older archives now.
#[tauri::command]
async fn set_log_retention_days(app: tauri::AppHandle, days: u32) -> Result<(), String> {
    let log_dir = app
        .path()
        .app_log_dir()
        .map_err(|error| format!("could not resolve log directory: {error}"))?;
    let removed = tauri::async_runtime::spawn_blocking(move || {
        logging::set_log_retention_days(&log_dir, days)
    })
    .await
    .map_err(|error| format!("log retention sweep failed: {error}"))?;
    log::info!(
        "[logs] operation=retention days={days} removed={}",
        removed.len()
    );
    Ok(())
}

#[tauri::command]
fn reveal_log_dir_command(app: tauri::AppHandle) -> Result<(), String> {
    reveal_log_dir(&app)
}

#[tauri::command]
fn export_log_file_command(app: tauri::AppHandle) -> Result<(), String> {
    export_log_file(&app)
}

#[tauri::command]
fn copy_log_contents_command(app: tauri::AppHandle) -> Result<(), String> {
    copy_log_contents(&app)
}

#[tauri::command]
fn export_log_to_default_command(app: tauri::AppHandle) -> Result<(), String> {
    export_log_to_default(&app)
}

/// Probe the macOS privacy grants the settings panel reports on.
///
/// `active` names the ids whose probe may make macOS show a prompt; anything
/// omitted comes back as `notProbed`. Runs off the UI thread because a probe
/// spawns `codesign` and touches the network stack.
#[tauri::command]
async fn macos_permissions_report_command(
    app: tauri::AppHandle,
    active: Option<Vec<String>>,
) -> Result<macos_permissions::PermissionReport, String> {
    let bundle_id = Some(app.config().identifier.clone());
    let active = active.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        macos_permissions::collect_report(&active, bundle_id)
    })
    .await
    .map_err(|error| error.to_string())
}

/// Open the System Settings pane governing a probe id.
///
/// Takes an id, never a URL: the mapping lives in `macos_permissions` so the
/// renderer cannot hand an arbitrary URL to the system opener. Waits for the
/// launch to report back — off the UI thread — so a failure surfaces in the
/// panel instead of leaving a button that appears to do nothing.
#[tauri::command]
async fn macos_open_privacy_pane_command(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || macos_permissions::open_privacy_pane(&id))
        .await
        .map_err(|error| error.to_string())?
}

fn get_default_shell_info() -> Option<ShellInfo> {
    #[cfg(target_os = "windows")]
    {
        let comspec = env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string());
        let (name, display_name) = if comspec.to_lowercase().contains("powershell") {
            ("powershell", "PowerShell")
        } else {
            ("cmd", "Command Prompt")
        };
        Some(ShellInfo {
            name: name.to_string(),
            path: comspec,
            display_name: display_name.to_string(),
            args: None,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let shell = env::var("SHELL").ok()?;
        let name = shell.split('/').next_back().unwrap_or("sh").to_string();
        let display_name = shell_display_name(&name);
        Some(ShellInfo {
            name,
            path: shell,
            display_name,
            args: None,
        })
    }
}

fn shell_display_name(name: &str) -> String {
    match name {
        "powershell" => "PowerShell".to_string(),
        "pwsh" => "PowerShell 7".to_string(),
        "cmd" => "Command Prompt".to_string(),
        "git-bash" => "Git Bash".to_string(),
        "wsl" => "WSL".to_string(),
        "bash" => "Bash".to_string(),
        "zsh" => "Zsh".to_string(),
        "fish" => "Fish".to_string(),
        "sh" => "Shell".to_string(),
        other => other.to_string(),
    }
}

fn get_available_shells() -> Vec<ShellInfo> {
    let mut shells: Vec<ShellInfo> = Vec::new();

    #[cfg(target_os = "windows")]
    {
        // CRITICAL: Check explicit paths FIRST, then PATH entries
        // This ensures the correct shell is found when multiple versions exist
        let mut candidates = vec![
            // PowerShell 7 explicit paths (checked first)
            ("pwsh", r"C:\Program Files\PowerShell\7\pwsh.exe", None),
            ("pwsh", r"C:\Program Files\PowerShell\6\pwsh.exe", None),
            // Windows PowerShell 5 (explicit path)
            (
                "powershell",
                r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
                None,
            ),
            // PATH-based fallbacks (checked last)
            ("pwsh", "pwsh.exe", None),
            ("powershell", "powershell.exe", None),
            ("cmd", "cmd.exe", None),
            ("wsl", "wsl.exe", None),
        ];

        // Git Bash via PATH
        candidates.push(("git-bash", "bash.exe", None));

        // Add primary paths from shared constants
        for path in git_bash_paths::PRIMARY_PATHS {
            candidates.push(("git-bash", path, None));
        }

        // Add fallback paths from shared constants
        for path in git_bash_paths::FALLBACK_PATHS {
            candidates.push(("git-bash", path, None));
        }

        for (name, path, args) in candidates {
            if is_shell_available(path) {
                // Skip duplicate names
                if !shells.iter().any(|s| s.name == name) {
                    shells.push(ShellInfo {
                        name: name.to_string(),
                        path: path.to_string(),
                        display_name: shell_display_name(name),
                        args: args.map(|a: &str| vec![a.to_string()]),
                    });
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let mut push_unique = |name: &str, path: &str| {
            if !is_shell_available(path) {
                return;
            }
            if shells
                .iter()
                .any(|existing| existing.name == name || existing.path == path)
            {
                return;
            }
            shells.push(ShellInfo {
                name: name.to_string(),
                path: path.to_string(),
                display_name: shell_display_name(name),
                args: None,
            });
        };

        // Prefer the login SHELL so picking "Zsh" matches Ghostty / Terminal.app.
        if let Ok(login) = env::var("SHELL") {
            if let Some(name) = Path::new(&login).file_name().and_then(|s| s.to_str()) {
                push_unique(name, &login);
            }
        }

        for prefix in crate::shell_paths::unix_shell_paths::PREFIXES {
            for name in ["zsh", "bash", "fish", "sh"] {
                push_unique(name, &format!("{prefix}/{name}"));
            }
        }
    }

    shells
}

#[cfg(target_os = "windows")]
fn is_builtin_windows_shell(shell_path: &str) -> bool {
    let normalized = shell_path.to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "cmd"
            | "cmd.exe"
            | "powershell"
            | "powershell.exe"
            | "pwsh"
            | "pwsh.exe"
            | "wsl"
            | "wsl.exe"
    )
}

fn is_shell_available(shell_path: &str) -> bool {
    log::debug!("[ShellDetect] Checking availability: {}", shell_path);
    #[cfg(target_os = "windows")]
    {
        if !shell_path.contains('\\') && !shell_path.contains('/') {
            if is_builtin_windows_shell(shell_path) {
                log::debug!(
                    "[ShellDetect] Built-in Windows shell, skipping PATH resolution: {}",
                    shell_path
                );
                return true;
            }

            let resolved = resolve_executable_from_path(shell_path);
            if resolved.is_some() {
                log::debug!(
                    "[ShellDetect] Resolved from PATH without spawning cmd: {}",
                    shell_path
                );
            }
            return resolved.is_some();
        }

        Path::new(shell_path).exists()
    }
    #[cfg(not(target_os = "windows"))]
    {
        Path::new(shell_path).exists()
    }
}

/// Register default application migrations
///
/// This function is called during app setup to register all known migrations.
/// Add new migrations here as the application schema evolves.
fn register_default_migrations(_manager: &MigrationManager) {
    // Intentionally left empty until real migrations are implemented.
}

fn get_main_webview_window<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<tauri::WebviewWindow<R>, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "Main webview window not found".to_string())
}

fn set_zoom_factor<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    zoom_factor: f64,
) -> Result<(), String> {
    let state = app
        .try_state::<ViewMenuState>()
        .ok_or_else(|| "View menu state is not initialized".to_string())?;
    let mut current_zoom = state
        .zoom_factor
        .lock()
        .map_err(|_| "View menu zoom state is unavailable".to_string())?;

    let clamped_zoom = zoom_factor.clamp(MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR);
    get_main_webview_window(app)?
        .set_zoom(clamped_zoom)
        .map_err(|error| error.to_string())?;
    *current_zoom = clamped_zoom;
    Ok(())
}

fn adjust_zoom_factor<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    delta: f64,
) -> Result<(), String> {
    let state = app
        .try_state::<ViewMenuState>()
        .ok_or_else(|| "View menu state is not initialized".to_string())?;
    let current_zoom = state
        .zoom_factor
        .lock()
        .map_err(|_| "View menu zoom state is unavailable".to_string())?;
    let next_zoom = (*current_zoom + delta).clamp(MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR);
    drop(current_zoom);

    set_zoom_factor(app, next_zoom)
}

fn toggle_fullscreen<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    let webview_window = get_main_webview_window(app)?;
    let is_fullscreen = webview_window
        .is_fullscreen()
        .map_err(|error| error.to_string())?;
    webview_window
        .set_fullscreen(!is_fullscreen)
        .map_err(|error| error.to_string())
}

fn reload_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    get_main_webview_window(app)?
        .reload()
        .map_err(|error| error.to_string())
}

#[cfg(debug_assertions)]
fn toggle_devtools<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    let webview_window = get_main_webview_window(app)?;

    if webview_window.is_devtools_open() {
        webview_window.close_devtools();
    } else {
        webview_window.open_devtools();
    }

    Ok(())
}

#[cfg(not(debug_assertions))]
fn toggle_devtools<R: tauri::Runtime>(_app: &tauri::AppHandle<R>) -> Result<(), String> {
    Err("DevTools are not available in this build".to_string())
}

#[cfg(target_os = "windows")]
pub(crate) fn open_external_url(url: &str) -> Result<(), String> {
    Command::new("cmd")
        .args(["/C", "start", "", url])
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
pub(crate) fn open_external_url(url: &str) -> Result<(), String> {
    Command::new("open")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
pub(crate) fn open_external_url(url: &str) -> Result<(), String> {
    Command::new("xdg-open")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(desktop)]
fn build_tray_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};

    let show_item =
        MenuItemBuilder::with_id(TRAY_MENU_SHOW, native_label("tray.show")).build(app)?;
    let separator = PredefinedMenuItem::separator(app)?;

    // Unix Cores outlive the GUI, so quitting offers keeping or ending their
    // sessions. Windows runs the Cores in-process: quit always ends them.
    #[cfg(unix)]
    {
        let quit_keep =
            MenuItemBuilder::with_id(TRAY_MENU_QUIT, native_label("tray.quitKeepSessions"))
                .build(app)?;
        let quit_end = MenuItemBuilder::with_id(
            TRAY_MENU_QUIT_END_SESSIONS,
            native_label("tray.quitEndSessions"),
        )
        .build(app)?;
        MenuBuilder::new(app)
            .item(&show_item)
            .item(&separator)
            .item(&quit_keep)
            .item(&quit_end)
            .build()
    }

    #[cfg(not(unix))]
    {
        let quit_item =
            MenuItemBuilder::with_id(TRAY_MENU_QUIT, native_label("tray.quit")).build(app)?;
        MenuBuilder::new(app)
            .item(&show_item)
            .item(&separator)
            .item(&quit_item)
            .build()
    }
}

#[cfg(not(target_os = "linux"))]
fn build_app_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    #[cfg(not(target_os = "macos"))]
    let file_menu = SubmenuBuilder::new(app, native_label("menu.file"))
        .quit_with_text(native_label("menu.quit"))
        .build()?;

    // Select All is NOT the predefined item. On macOS that one carries the
    // Cmd+A key equivalent and fires `selectAll:`, and an NSMenu key equivalent
    // is consumed by AppKit before the event ever reaches the webview — so
    // CodeMirror's own `Mod-a` binding never runs. `selectAll:` then selects the
    // *DOM*, and CodeMirror keeps only the lines near the viewport in the DOM,
    // so "select all + copy" in the editor yielded just the rendered slice.
    // Routing the accelerator through the renderer lets the focused editor
    // select its whole document; `use-menu-select-all.ts` falls back to the
    // document-wide selection the predefined item used to provide.
    let select_all = MenuItemBuilder::with_id(MENU_ID_SELECT_ALL, native_label("menu.selectAll"))
        .accelerator("CmdOrCtrl+A")
        .build(app)?;

    let edit_menu = SubmenuBuilder::new(app, native_label("menu.edit"))
        .undo_with_text(native_label("menu.undo"))
        .redo_with_text(native_label("menu.redo"))
        .separator()
        .cut_with_text(native_label("menu.cut"))
        .copy_with_text(native_label("menu.copy"))
        .paste_with_text(native_label("menu.paste"))
        .item(&select_all)
        .build()?;

    let reload = MenuItemBuilder::with_id(MENU_ID_RELOAD, native_label("menu.reload"))
        .accelerator("CmdOrCtrl+R")
        .build(app)?;
    let zoom_reset =
        MenuItemBuilder::with_id(MENU_ID_ZOOM_RESET, native_label("menu.actualSize")).build(app)?;
    let zoom_in =
        MenuItemBuilder::with_id(MENU_ID_ZOOM_IN, native_label("menu.zoomIn")).build(app)?;
    let zoom_out =
        MenuItemBuilder::with_id(MENU_ID_ZOOM_OUT, native_label("menu.zoomOut")).build(app)?;
    let toggle_fullscreen = MenuItemBuilder::with_id(
        MENU_ID_TOGGLE_FULLSCREEN,
        native_label("menu.toggleFullscreen"),
    )
    .build(app)?;

    let view_menu = {
        let builder = SubmenuBuilder::new(app, native_label("menu.view")).item(&reload);

        #[cfg(debug_assertions)]
        let builder = {
            let toggle_devtools = MenuItemBuilder::with_id(
                MENU_ID_TOGGLE_DEVTOOLS,
                native_label("menu.toggleDevtools"),
            )
            .accelerator("CmdOrCtrl+Shift+I")
            .build(app)?;
            builder.item(&toggle_devtools)
        };

        builder
            .separator()
            .item(&zoom_reset)
            .item(&zoom_in)
            .item(&zoom_out)
            .separator()
            .item(&toggle_fullscreen)
            .build()?
    };

    #[cfg(target_os = "macos")]
    let window_menu = {
        let close_tab = MenuItemBuilder::with_id(MENU_ID_CLOSE_TAB, native_label("menu.closeTab"))
            .accelerator("Cmd+W")
            .build(app)?;
        SubmenuBuilder::new(app, native_label("menu.window"))
            .minimize_with_text(native_label("menu.minimize"))
            .maximize_with_text(native_label("menu.maximize"))
            .separator()
            .item(&close_tab)
            .build()?
    };

    #[cfg(not(target_os = "macos"))]
    let window_menu = SubmenuBuilder::new(app, native_label("menu.window"))
        .minimize_with_text(native_label("menu.minimize"))
        .maximize_with_text(native_label("menu.maximize"))
        .separator()
        .close_window_with_text(native_label("menu.closeWindow"))
        .build()?;

    let check_for_updates =
        MenuItemBuilder::with_id(MENU_ID_CHECK_FOR_UPDATES, native_label("menu.checkUpdates"))
            .accelerator("CmdOrCtrl+Shift+U")
            .build(app)?;
    let learn_more =
        MenuItemBuilder::with_id(MENU_ID_LEARN_MORE, native_label("menu.learnMore")).build(app)?;
    let reveal_logs =
        MenuItemBuilder::with_id(MENU_ID_REVEAL_LOGS, native_label("menu.revealLogs"))
            .build(app)?;
    let export_log_file =
        MenuItemBuilder::with_id(MENU_ID_EXPORT_LOG_FILE, native_label("menu.exportLog"))
            .build(app)?;
    let copy_log_contents =
        MenuItemBuilder::with_id(MENU_ID_COPY_LOG_CONTENTS, native_label("menu.copyLogs"))
            .build(app)?;
    let export_log_default = MenuItemBuilder::with_id(
        MENU_ID_EXPORT_LOG_DEFAULT,
        native_label("menu.exportLogDefault"),
    )
    .build(app)?;

    let help_menu = SubmenuBuilder::new(app, native_label("menu.help"))
        .item(&check_for_updates)
        .separator()
        .item(&reveal_logs)
        .item(&export_log_file)
        .item(&copy_log_contents)
        .item(&export_log_default)
        .item(&learn_more)
        .build()?;

    #[cfg(target_os = "macos")]
    {
        // Cmd+Q keeps the Cores (and every terminal) running; the second item
        // ends them too. It goes through the renderer's dirty-file prompt.
        let quit_end_sessions = MenuItemBuilder::with_id(
            MENU_ID_QUIT_END_SESSIONS,
            native_label("menu.quitEndSessions"),
        )
        .build(app)?;
        let app_menu = SubmenuBuilder::new(app, app.package_info().name.clone())
            .about_with_text(native_label("menu.about"), None)
            .separator()
            .services_with_text(native_label("menu.services"))
            .separator()
            .hide_with_text(native_label("menu.hide"))
            .hide_others_with_text(native_label("menu.hideOthers"))
            .show_all_with_text(native_label("menu.showAll"))
            .separator()
            .quit_with_text(native_label("menu.quitKeepSessions"))
            .item(&quit_end_sessions)
            .build()?;

        MenuBuilder::new(app)
            .item(&app_menu)
            .item(&edit_menu)
            .item(&view_menu)
            .item(&window_menu)
            .item(&help_menu)
            .build()
    }

    #[cfg(not(target_os = "macos"))]
    MenuBuilder::new(app)
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&window_menu)
        .item(&help_menu)
        .build()
}

fn handle_menu_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, event: tauri::menu::MenuEvent) {
    if plugin_commands::handle_plugin_popup_menu_event(app, event.id().as_ref()) {
        return;
    }
    #[cfg(target_os = "macos")]
    if event.id() == MENU_ID_QUIT_END_SESSIONS {
        request_renderer_quit(app, true);
        return;
    }
    if event.id() == MENU_ID_CHECK_FOR_UPDATES {
        if let Err(error) = app.emit(MENU_EVENT_CHECK_FOR_UPDATES_TRIGGERED, ()) {
            log::error!("Failed to emit updater menu event: {}", error);
        }
    } else if event.id() == MENU_ID_RELOAD {
        if let Err(error) = reload_main_window(app) {
            log::error!("Failed to reload main window from menu: {}", error);
        }
    } else if event.id() == MENU_ID_TOGGLE_DEVTOOLS {
        if let Err(error) = toggle_devtools(app) {
            log::error!("Failed to toggle devtools from menu: {}", error);
        }
    } else if event.id() == MENU_ID_ZOOM_RESET {
        if let Err(error) = set_zoom_factor(app, DEFAULT_ZOOM_FACTOR) {
            log::error!("Failed to reset zoom from menu: {}", error);
        }
    } else if event.id() == MENU_ID_ZOOM_IN {
        if let Err(error) = adjust_zoom_factor(app, ZOOM_STEP) {
            log::error!("Failed to zoom in from menu: {}", error);
        }
    } else if event.id() == MENU_ID_ZOOM_OUT {
        if let Err(error) = adjust_zoom_factor(app, -ZOOM_STEP) {
            log::error!("Failed to zoom out from menu: {}", error);
        }
    } else if event.id() == MENU_ID_TOGGLE_FULLSCREEN {
        if let Err(error) = toggle_fullscreen(app) {
            log::error!("Failed to toggle fullscreen from menu: {}", error);
        }
    } else if event.id() == MENU_ID_LEARN_MORE {
        if let Err(error) = open_external_url(LEARN_MORE_URL) {
            log::error!("Failed to open Learn More link from menu: {}", error);
        }
    } else if event.id() == MENU_ID_REVEAL_LOGS {
        if let Err(error) = reveal_log_dir(app) {
            log::error!("Failed to reveal log directory from menu: {}", error);
        }
    } else if event.id() == MENU_ID_EXPORT_LOG_FILE {
        if let Err(error) = export_log_file(app) {
            log::error!("Failed to export log file from menu: {}", error);
        }
    } else if event.id() == MENU_ID_COPY_LOG_CONTENTS {
        if let Err(error) = copy_log_contents(app) {
            log::error!("Failed to copy log contents from menu: {}", error);
        }
    } else if event.id() == MENU_ID_EXPORT_LOG_DEFAULT {
        if let Err(error) = export_log_to_default(app) {
            log::error!(
                "Failed to export log to default directory from menu: {}",
                error
            );
        }
    } else if event.id() == MENU_ID_CLOSE_TAB {
        if let Err(error) = app.emit(MENU_EVENT_CLOSE_TAB, ()) {
            log::error!("Failed to emit close-tab menu event: {}", error);
        }
    } else if event.id() == MENU_ID_SELECT_ALL {
        if let Err(error) = app.emit(MENU_EVENT_SELECT_ALL, ()) {
            log::error!("Failed to emit select-all menu event: {}", error);
        }
    }
}

/// Open the OS log directory (where the rotated log file lives) in the system
/// file manager so users can locate and attach it to bug reports (issue #244).
fn reveal_log_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    let log_dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("could not resolve log directory: {}", e))?;

    // The plugin creates the directory lazily on first write; ensure it exists
    // so revealing it never fails on a fresh install that hasn't logged yet.
    if !log_dir.exists() {
        std::fs::create_dir_all(&log_dir)
            .map_err(|e| format!("could not create log directory: {}", e))?;
    }

    open_external_url(&log_dir.to_string_lossy())
}

fn show_log_action_error<R: tauri::Runtime>(app: &tauri::AppHandle<R>, message: &str) {
    app.dialog()
        .message(message)
        .title(native_label("dialog.error"))
        .kind(MessageDialogKind::Error)
        .show(|_| {});
}

fn export_log_file<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    let log_path = match logging::log_file_path(app) {
        Some(path) => path,
        None => {
            let msg = native_label("log.resolvePath");
            show_log_action_error(app, msg);
            return Err(msg.to_string());
        }
    };

    if !log_path.exists() {
        let msg = native_label("log.notFound");
        show_log_action_error(app, msg);
        return Err(msg.to_string());
    }

    let app_handle = app.clone();
    app.dialog()
        .file()
        .add_filter(native_label("log.files"), &["log"])
        .set_file_name(logging::log_file_base_name())
        .save_file(move |file_path| {
            if let Some(tauri_plugin_dialog::FilePath::Path(dest_path)) = file_path {
                match std::fs::copy(&log_path, &dest_path) {
                    Ok(_) => {
                        app_handle
                            .dialog()
                            .message(format!(
                                "{} {}",
                                native_label("log.exportSuccess"),
                                dest_path.display()
                            ))
                            .title(native_label("dialog.success"))
                            .kind(MessageDialogKind::Info)
                            .show(|_| {});
                    }
                    Err(e) => {
                        app_handle
                            .dialog()
                            .message(format!("{}: {}", native_label("log.exportFailed"), e))
                            .title(native_label("dialog.error"))
                            .kind(MessageDialogKind::Error)
                            .show(|_| {});
                    }
                }
            }
        });

    Ok(())
}

fn copy_log_contents<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    let log_path = match logging::log_file_path(app) {
        Some(path) => path,
        None => {
            let msg = native_label("log.resolvePath");
            show_log_action_error(app, msg);
            return Err(msg.to_string());
        }
    };

    if !log_path.exists() {
        let msg = native_label("log.notFound");
        show_log_action_error(app, msg);
        return Err(msg.to_string());
    }

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        match std::fs::read_to_string(&log_path) {
            Ok(contents) => {
                if let Err(e) = app_handle.clipboard().write_text(contents) {
                    app_handle
                        .dialog()
                        .message(format!("{}: {}", native_label("log.copyFailed"), e))
                        .title(native_label("dialog.error"))
                        .kind(MessageDialogKind::Error)
                        .show(|_| {});
                } else {
                    app_handle
                        .dialog()
                        .message(native_label("log.copySuccess"))
                        .title(native_label("dialog.copied"))
                        .kind(MessageDialogKind::Info)
                        .show(|_| {});
                }
            }
            Err(e) => {
                app_handle
                    .dialog()
                    .message(format!("{}: {}", native_label("log.readFailed"), e))
                    .title(native_label("dialog.error"))
                    .kind(MessageDialogKind::Error)
                    .show(|_| {});
            }
        }
    });

    Ok(())
}

fn export_log_to_default<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    let log_path = match logging::log_file_path(app) {
        Some(path) => path,
        None => {
            let msg = native_label("log.resolvePath");
            show_log_action_error(app, msg);
            return Err(msg.to_string());
        }
    };

    if !log_path.exists() {
        let msg = native_label("log.notFound");
        show_log_action_error(app, msg);
        return Err(msg.to_string());
    }

    let default_dir = match app
        .path()
        .download_dir()
        .or_else(|_| app.path().desktop_dir())
    {
        Ok(dir) => dir,
        Err(e) => {
            let msg = format!("{}: {}", native_label("log.defaultDirFailed"), e);
            show_log_action_error(app, &msg);
            return Err(msg);
        }
    };

    let dest_path = default_dir.join(logging::log_file_base_name());
    let app_handle = app.clone();

    tauri::async_runtime::spawn(async move {
        match std::fs::copy(&log_path, &dest_path) {
            Ok(_) => {
                app_handle
                    .dialog()
                    .message(format!(
                        "{} {}",
                        native_label("log.exportSuccess"),
                        dest_path.display()
                    ))
                    .title(native_label("dialog.success"))
                    .kind(MessageDialogKind::Info)
                    .show(|_| {});
            }
            Err(e) => {
                app_handle
                    .dialog()
                    .message(format!("{}: {}", native_label("log.exportFailed"), e))
                    .title(native_label("dialog.error"))
                    .kind(MessageDialogKind::Error)
                    .show(|_| {});
            }
        }
    });

    Ok(())
}

/// Desktop pairing starts empty. The host adopts the settings-file bearer
/// only when remote access is actually started — never on app launch.
fn provision_desktop_remote_authority() -> Result<RemoteAccessAuthority, String> {
    Ok(RemoteAccessAuthority::desktop_memory())
}

fn clear_desktop_remote_generation() {}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct DesktopExitDurabilityOutcome {
    pub failures: Vec<&'static str>,
    pub conversation_drain_attempts: usize,
    pub catalog_flush_attempts: usize,
    pub pty_shutdown: Option<crate::pty::manager::PtyShutdownReceipt>,
}

impl DesktopExitDurabilityOutcome {
    #[must_use]
    pub fn clean_success(&self) -> bool {
        self.failures.is_empty()
            && self
                .pty_shutdown
                .is_none_or(|receipt| receipt.clean_success())
    }
}

/// Stop all ACP producers before awaiting the retained Conversation coordinator exactly once.
/// The caller owns later PTY/browser/legacy-store cleanup and converts any failure into a non-zero
/// bounded Desktop exit rather than reporting false clean success.
pub(crate) async fn stop_desktop_producers_and_drain(
    acp_manager: Option<&AcpManager>,
    ws_relay: Option<&WsRelaySink>,
    deadline: tokio::time::Instant,
) -> DesktopExitDurabilityOutcome {
    let mut outcome = DesktopExitDurabilityOutcome::default();
    let producer_stop_failed = match acp_manager {
        Some(acp_manager) => {
            match tokio::time::timeout_at(deadline, acp_manager.stop_producers()).await {
                Ok(Ok(())) => false,
                Ok(Err(_)) | Err(_) => true,
            }
        }
        None => true,
    };
    if producer_stop_failed {
        log::error!(
            "[desktop-exit] shutdown_phase=stop_acp_producers stable_code={} result=FAILED",
            crate::web::ACP_PRODUCER_STOP_FAILED
        );
        outcome.failures.push(crate::web::ACP_PRODUCER_STOP_FAILED);
    }

    outcome.conversation_drain_attempts = 1;
    let drain_result = match ws_relay {
        Some(ws_relay) => {
            ws_relay
                .shutdown_conversation_persistence_until(deadline)
                .await
        }
        None => Err("Conversation relay is unavailable".to_string()),
    };
    if drain_result.is_err() {
        log::error!(
            "[desktop-exit] shutdown_phase=drain_conversation_persistence stable_code={} result=FAILED",
            crate::web::CONVERSATION_PERSISTENCE_DRAIN_FAILED
        );
        outcome
            .failures
            .push(crate::web::CONVERSATION_PERSISTENCE_DRAIN_FAILED);
    } else {
        log::info!(
            "[desktop-exit] shutdown_phase=drain_conversation_persistence stable_code=OK result=PASS"
        );
    }

    outcome.catalog_flush_attempts = 1;
    let catalog_result = match ws_relay {
        Some(ws_relay) => ws_relay.flush_catalog_until(deadline).await,
        None => Err("Conversation relay is unavailable".to_string()),
    };
    match catalog_result {
        Ok(receipt) => log::info!(
            "[desktop-exit] shutdown_phase=flush_conversation_catalog stable_code=OK result=PASS requested_generation={} flushed_generation={} write_count={}",
            receipt.requested_generation,
            receipt.flushed_generation,
            receipt.write_count
        ),
        Err(_) => {
            log::error!(
                "[desktop-exit] shutdown_phase=flush_conversation_catalog stable_code={} result=FAILED",
                crate::web::CONVERSATION_CATALOG_FLUSH_FAILED
            );
            outcome
                .failures
                .push(crate::web::CONVERSATION_CATALOG_FLUSH_FAILED);
        }
    }
    outcome
}

static CLEANUP_DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
// Claimed synchronously when we enter the async cleanup path and never reset.
// Prevents a second ExitRequested (e.g. an OS exit signal, or the exit(0) we
// call at the end of cleanup re-entering before the first task finishes) from
// spawning a duplicate cleanup that races kill_all()/destroy_all()/exit(0).
// CLEANUP_DONE still marks final completion so the trailing exit(0) re-entry
// returns immediately via the check above.
static CLEANUP_IN_PROGRESS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Set by `restart_app`: the graceful exit below restarts the app once its
/// cleanup is done instead of exiting. A plain `relaunch()` cannot run that
/// cleanup: Tauri ignores `prevent_exit` for its restart code, and the cleanup
/// task's trailing `exit()` then raced the restart and could end the process
/// before the new instance was spawned.
static RESTART_AFTER_CLEANUP: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Set by "Quit and End All Terminals" right before the renderer closes the
/// window: the graceful exit then shuts both Cores down as well. A plain quit
/// leaves them running so the next launch adopts every terminal and agent.
static QUIT_ENDS_CORE_SESSIONS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Per-Core budget for the "end all sessions" exit stage. The ACP Core's own
/// shutdown bounds its catalog flush at 5s; this leaves room for the reply.
const END_CORE_SESSION_BUDGET: std::time::Duration = std::time::Duration::from_secs(7);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QuitRequestedPayload {
    end_core_sessions: bool,
}

/// Hand a quit request to the renderer, which runs the dirty-file prompt and
/// persistence flush before closing the window (a direct `app.exit` would
/// bypass both). `end_core_sessions` travels with the request so the renderer
/// can confirm it only once the user did not cancel.
fn request_renderer_quit<R: tauri::Runtime>(app: &tauri::AppHandle<R>, end_core_sessions: bool) {
    log::info!("[desktop-exit] operation=quit_requested end_core_sessions={end_core_sessions}");
    let _ = app.emit_to(
        "main",
        TRAY_QUIT_REQUESTED_EVENT,
        QuitRequestedPayload { end_core_sessions },
    );
}

/// Restart the GUI after the same graceful cleanup a quit runs. Cores keep
/// running and are adopted by the new instance.
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    RESTART_AFTER_CLEANUP.store(true, std::sync::atomic::Ordering::SeqCst);
    log::info!("[desktop-exit] operation=restart_requested stable_code=GRACEFUL_RESTART");
    app.exit(0);
}

#[tauri::command]
fn set_quit_ends_core_sessions(enabled: bool) {
    QUIT_ENDS_CORE_SESSIONS.store(enabled, std::sync::atomic::Ordering::SeqCst);
    log::info!("[desktop-exit] operation=quit_mode end_core_sessions={enabled}");
}

/// "Quit and End All Terminals": shut down both Cores before the GUI exits.
/// ACP first, so agents stop before the terminals they may be driving.
#[cfg(unix)]
async fn end_core_sessions_on_exit(
    acp_service: Option<&crate::core::AcpServiceHandle>,
    terminal_service: Option<&crate::core::TerminalServiceHandle>,
    deadline: tokio::time::Instant,
) {
    if let Some(client) = acp_service.and_then(|service| service.core_client()) {
        let stage = deadline.min(tokio::time::Instant::now() + END_CORE_SESSION_BUDGET);
        log_end_core_session(
            "end_acp_core",
            tokio::time::timeout_at(stage, client.shutdown()).await,
        );
    }
    if let Some(client) = terminal_service.and_then(|service| service.core_client()) {
        let stage = deadline.min(tokio::time::Instant::now() + END_CORE_SESSION_BUDGET);
        log_end_core_session(
            "end_terminal_core",
            tokio::time::timeout_at(stage, client.shutdown()).await,
        );
    }
}

#[cfg(unix)]
fn log_end_core_session(
    phase: &str,
    outcome: Result<Result<(), crate::core::CoreError>, tokio::time::error::Elapsed>,
) {
    match outcome {
        Ok(Ok(())) => {
            log::info!("[desktop-exit] shutdown_phase={phase} stable_code=OK result=PASS")
        }
        Ok(Err(error)) => log::error!(
            "[desktop-exit] shutdown_phase={phase} stable_code=CORE_SHUTDOWN_FAILED result=FAILED error={error}"
        ),
        Err(_) => log::error!(
            "[desktop-exit] shutdown_phase={phase} stable_code=CORE_SHUTDOWN_FAILED result=TIMEOUT"
        ),
    }
}

/// Budget for the `RunEvent::Exit` reap. Deliberately tighter than the graceful
/// path's five seconds: this runs inside the platform's terminate callback,
/// which force-kills the process if it overstays, and a partial reap beats being
/// cut off mid-way with nothing killed at all.
const LAST_RESORT_PTY_CLEANUP_DEADLINE: std::time::Duration = std::time::Duration::from_secs(2);

/// Slice of the `RunEvent::Exit` budget reserved for winding the ACP agents
/// down, taken before the PTY reap so the two stages share one bounded budget.
///
/// Deliberately small: `stop_producers` SENDS `AcpCommand::Shutdown` on an
/// unbounded channel — which never blocks — before it joins the driver threads,
/// so every agent has already been told to stop by the time this expires. Only
/// the join half is sacrificed, and the agents keep winding down in parallel
/// with the PTY reap that follows.
const LAST_RESORT_ACP_REAP_DEADLINE: std::time::Duration = std::time::Duration::from_millis(800);

/// Live identity of one Core endpoint, as its Hello acknowledgement reports it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CoreRuntimeIdentity {
    build_id: Option<String>,
    active_resources: u32,
}

/// Build identities of the components this install is running right now. The
/// settings page compares them with the downloaded release before an update.
/// A Core that is not listening (in-process fallback or not started) is `None`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ComponentRuntimeIdentities {
    gui_native: String,
    acp_core: Option<CoreRuntimeIdentity>,
    terminal_core: Option<CoreRuntimeIdentity>,
    plugin_core: Option<CoreRuntimeIdentity>,
}

async fn probe_core_runtime_identity(
    profile_root: &Path,
    role: crate::core::CoreRole,
) -> Option<CoreRuntimeIdentity> {
    let endpoint = crate::core::CoreEndpoint::for_profile(profile_root, role);
    match crate::core::launcher::probe_endpoint(&endpoint, role).await {
        Ok(ack) => Some(CoreRuntimeIdentity {
            build_id: ack.component_build_id,
            active_resources: ack.active_resources,
        }),
        Err(error) => {
            log::info!(
                target: "se_manager::core",
                "operation=component_runtime_identity role={} stable_code=CORE_NOT_LISTENING error_code={}",
                role.endpoint_name(),
                error.code()
            );
            None
        }
    }
}

#[tauri::command]
async fn component_runtime_identities(
    app: tauri::AppHandle,
) -> Result<ComponentRuntimeIdentities, String> {
    let profile_root = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("failed to resolve app data directory: {error}"))?;
    Ok(ComponentRuntimeIdentities {
        gui_native: crate::core::component_build_id(crate::core::CoreRole::Gui),
        acp_core: probe_core_runtime_identity(&profile_root, crate::core::CoreRole::AcpCore).await,
        terminal_core: probe_core_runtime_identity(
            &profile_root,
            crate::core::CoreRole::TerminalCore,
        )
        .await,
        plugin_core: probe_core_runtime_identity(&profile_root, crate::core::CoreRole::PluginCore)
            .await,
    })
}

/// One Core as the settings runtime panel shows it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CoreProcessStatus {
    /// `separate`: its own process the GUI talks to; `inProcess`: runs inside
    /// the GUI (Windows, or the fallback when the Core could not start).
    mode: &'static str,
    running: bool,
    pid: Option<u32>,
    started_at_ms: Option<u64>,
    build_id: Option<String>,
    active_resources: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GuiProcessStatus {
    pid: u32,
    started_at_ms: Option<u64>,
    build_id: String,
    version: String,
}

/// What is running right now and what each Core holds, so the user can see
/// whether terminals and agents survived a restart instead of guessing.
/// `terminals` / `agents` are `None` when the owning service cannot be asked.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CoreRuntimeStatus {
    gui: GuiProcessStatus,
    acp_core: CoreProcessStatus,
    terminal_core: CoreProcessStatus,
    plugin_core: CoreProcessStatus,
    terminals: Option<Vec<crate::core::terminal::TerminalStatus>>,
    agents: Option<Vec<crate::acp::AgentId>>,
}

async fn core_process_status(
    profile_root: &Path,
    role: crate::core::CoreRole,
    separate: bool,
) -> CoreProcessStatus {
    if !separate {
        let pid = std::process::id();
        return CoreProcessStatus {
            mode: "inProcess",
            running: true,
            pid: Some(pid),
            started_at_ms: process_started_at_ms(pid),
            build_id: None,
            active_resources: 0,
        };
    }
    let endpoint = crate::core::CoreEndpoint::for_profile(profile_root, role);
    match crate::core::launcher::probe_endpoint_with_pid(&endpoint, role).await {
        Ok((ack, pid)) => CoreProcessStatus {
            mode: "separate",
            running: true,
            pid,
            started_at_ms: pid.and_then(process_started_at_ms),
            build_id: ack.component_build_id,
            active_resources: ack.active_resources,
        },
        Err(_) => CoreProcessStatus {
            mode: "separate",
            running: false,
            pid: None,
            started_at_ms: None,
            build_id: None,
            active_resources: 0,
        },
    }
}

/// When `pid` started, in milliseconds since the Unix epoch.
#[cfg(target_os = "macos")]
fn process_started_at_ms(pid: u32) -> Option<u64> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let written = unsafe {
        libc::proc_pidinfo(
            i32::try_from(pid).ok()?,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if written != size {
        return None;
    }
    let info = unsafe { info.assume_init() };
    Some(info.pbi_start_tvsec * 1000 + info.pbi_start_tvusec / 1000)
}

/// When `pid` started, in milliseconds since the Unix epoch: field 22 of
/// `/proc/<pid>/stat` counts clock ticks since boot, `btime` is the boot time.
#[cfg(target_os = "linux")]
fn process_started_at_ms(pid: u32) -> Option<u64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The command name may contain spaces; the fields after it do not.
    let after_comm = &stat[stat.rfind(')')? + 1..];
    let start_ticks: u64 = after_comm.split_whitespace().nth(19)?.parse().ok()?;
    let boot_secs: u64 = std::fs::read_to_string("/proc/stat")
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("btime "))?
        .trim()
        .parse()
        .ok()?;
    let ticks_per_sec = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).ok()?;
    if ticks_per_sec == 0 {
        return None;
    }
    Some(boot_secs * 1000 + start_ticks * 1000 / ticks_per_sec)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn process_started_at_ms(_pid: u32) -> Option<u64> {
    None
}

#[tauri::command]
async fn core_runtime_status(app: tauri::AppHandle) -> Result<CoreRuntimeStatus, String> {
    let profile_root = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("failed to resolve app data directory: {error}"))?;
    let acp = app.try_state::<crate::core::AcpServiceHandle>();
    let acp_separate = acp
        .as_ref()
        .is_some_and(|handle| handle.uses_separate_core());
    let acp_client = acp.as_ref().and_then(|handle| handle.core_client());
    let terminal_client = app
        .try_state::<crate::core::TerminalServiceHandle>()
        .and_then(|handle| handle.core_client());
    let gui_pid = std::process::id();

    let terminals = match &terminal_client {
        Some(client) => client.list().await.ok(),
        None => None,
    };
    let agents = match &acp_client {
        Some(client) => client.list_agents().await.ok(),
        None => match acp.as_ref() {
            // Honest empty list: a lazy separate Core has not started and owns no agents.
            Some(handle) if handle.is_lazy_core() => Some(Vec::new()),
            Some(handle) => handle
                .require_in_process()
                .ok()
                .map(|manager| manager.list_agents()),
            None => None,
        },
    };
    Ok(CoreRuntimeStatus {
        gui: GuiProcessStatus {
            pid: gui_pid,
            started_at_ms: process_started_at_ms(gui_pid),
            build_id: crate::core::component_build_id(crate::core::CoreRole::Gui),
            version: app.package_info().version.to_string(),
        },
        acp_core: core_process_status(
            &profile_root,
            crate::core::CoreRole::AcpCore,
            acp_separate,
        )
        .await,
        terminal_core: core_process_status(
            &profile_root,
            crate::core::CoreRole::TerminalCore,
            terminal_client.is_some(),
        )
        .await,
        // Even an absent Plugin Core is separate: foreign code never runs in the GUI.
        plugin_core: core_process_status(&profile_root, crate::core::CoreRole::PluginCore, true)
            .await,
        terminals,
        agents,
    })
}

/// Restart one Core on the user's request. ACP/Terminal resources end;
/// Plugin Core restarts reconnect the GUI's plugin RPC/event client.
#[tauri::command]
async fn restart_core(app: tauri::AppHandle, role: String) -> Result<(), String> {
    #[cfg(any(unix, windows))]
    {
        let role = match role.as_str() {
            "acpCore" => crate::core::CoreRole::AcpCore,
            "terminalCore" => crate::core::CoreRole::TerminalCore,
            "pluginCore" => crate::core::CoreRole::PluginCore,
            other => return Err(format!("unknown core: {other}")),
        };
        let profile_root = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("failed to resolve app data directory: {error}"))?;
        restart_core_on_request(&app, &profile_root, role).await
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (app, role);
        Err("separate Core restart is unsupported on this platform".to_string())
    }
}

fn pending_update_plan(app_handle: &tauri::AppHandle) -> Option<serde_json::Value> {
    let store = app_handle.store("update-plan.json").ok()?;
    store.get("pending_update_plan")
}

fn clear_pending_update_plan(app_handle: &tauri::AppHandle) {
    let Ok(store) = app_handle.store("update-plan.json") else {
        return;
    };
    store.delete("pending_update_plan");
    if let Err(error) = store.save() {
        log::warn!(
            target: "se_manager::core",
            "operation=update_plan_clear stable_code=STORE_SAVE_FAILED detail={}",
            error
        );
    }
}

fn record_pending_component_identity(
    app_handle: &tauri::AppHandle,
    component: &str,
    build_id: Option<&str>,
) {
    let Some(build_id) = build_id else {
        return;
    };
    let Some(mut plan) = pending_update_plan(app_handle) else {
        return;
    };
    let Some(current) = plan
        .get_mut("currentComponentBuildIds")
        .and_then(serde_json::Value::as_object_mut)
    else {
        return;
    };
    current.insert(
        component.to_string(),
        serde_json::Value::String(build_id.to_string()),
    );
    if let Some(object) = plan.as_object_mut() {
        let status = object.get("status").and_then(serde_json::Value::as_str);
        // Identity observations must not hide a deferred Terminal Core or a
        // failed sibling. `completed` is not a stored status; the plan is deleted.
        if !matches!(status, Some("failed") | Some("deferred")) {
            object.insert(
                "status".to_string(),
                serde_json::Value::String("reconciling".to_string()),
            );
        }
        object.insert(
            "updatedAt".to_string(),
            serde_json::Value::String(chrono::Utc::now().to_rfc3339()),
        );
    }
    let Ok(store) = app_handle.store("update-plan.json") else {
        return;
    };
    store.set("pending_update_plan", plan);
    let _ = store.save();
}

fn mark_pending_update_deferred(
    app_handle: &tauri::AppHandle,
    component: &str,
    build_id: Option<&str>,
) {
    let Some(mut plan) = pending_update_plan(app_handle) else {
        return;
    };
    let deferred = plan
        .get_mut("deferredComponents")
        .and_then(serde_json::Value::as_array_mut);
    if let Some(deferred) = deferred {
        if !deferred
            .iter()
            .any(|value| value.as_str() == Some(component))
        {
            deferred.push(serde_json::Value::String(component.to_string()));
        }
    }
    if let Some(build_id) = build_id {
        if let Some(current) = plan
            .get_mut("currentComponentBuildIds")
            .and_then(serde_json::Value::as_object_mut)
        {
            current.insert(
                component.to_string(),
                serde_json::Value::String(build_id.to_string()),
            );
        }
    }
    if let Some(object) = plan.as_object_mut() {
        let prefix = format!("{component}: ");
        let own_error = object
            .get("lastError")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|error| error.starts_with(&prefix));
        if own_error {
            object.remove("lastError");
        }
        // Another component's failure stays visible. Deferral must not mark it done.
        if object.get("lastError").is_none() {
            object.insert(
                "status".to_string(),
                serde_json::Value::String("deferred".to_string()),
            );
        }
        object.insert(
            "updatedAt".to_string(),
            serde_json::Value::String(chrono::Utc::now().to_rfc3339()),
        );
    }
    let Ok(store) = app_handle.store("update-plan.json") else {
        return;
    };
    store.set("pending_update_plan", plan);
    if let Err(error) = store.save() {
        log::warn!(
            target: "se_manager::core",
            "operation=update_plan_deferred stable_code=STORE_SAVE_FAILED detail={}",
            error
        );
    }
}

fn mark_pending_update_failed(app_handle: &tauri::AppHandle, component: &str, stable_code: &str) {
    let Some(mut plan) = pending_update_plan(app_handle) else {
        return;
    };
    let Some(object) = plan.as_object_mut() else {
        return;
    };
    object.insert(
        "status".to_string(),
        serde_json::Value::String("failed".to_string()),
    );
    object.insert(
        "lastError".to_string(),
        serde_json::Value::String(format!("{component}: {stable_code}")),
    );
    object.insert(
        "updatedAt".to_string(),
        serde_json::Value::String(chrono::Utc::now().to_rfc3339()),
    );
    let Ok(store) = app_handle.store("update-plan.json") else {
        return;
    };
    store.set("pending_update_plan", plan);
    if let Err(error) = store.save() {
        log::warn!(
            target: "se_manager::core",
            "operation=update_plan_failed stable_code=STORE_SAVE_FAILED detail={}",
            error
        );
        return;
    }
    log::error!(
        target: "se_manager::core",
        "operation=update_plan_failed component={component} stable_code={stable_code}"
    );
}

/// Drops this component's failure or deferral after a successful reconcile step.
/// The other component's `lastError` and `deferredComponents` entry stay put.
fn note_component_reconciled(app_handle: &tauri::AppHandle, component: &str) {
    let Some(mut plan) = pending_update_plan(app_handle) else {
        return;
    };
    let Some(object) = plan.as_object_mut() else {
        return;
    };
    let prefix = format!("{component}: ");
    let cleared_error = object
        .get("lastError")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|error| error.starts_with(&prefix));
    if cleared_error {
        object.remove("lastError");
    }
    let mut removed_deferral = false;
    if let Some(deferred) = object
        .get_mut("deferredComponents")
        .and_then(serde_json::Value::as_array_mut)
    {
        let before = deferred.len();
        deferred.retain(|value| value.as_str() != Some(component));
        removed_deferral = deferred.len() != before;
    }
    if !cleared_error && !removed_deferral {
        return;
    }
    let still_deferred = object
        .get("deferredComponents")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|items| !items.is_empty());
    if object.get("lastError").is_none() {
        object.insert(
            "status".to_string(),
            serde_json::Value::String(
                if still_deferred {
                    "deferred"
                } else {
                    "reconciling"
                }
                .to_string(),
            ),
        );
    }
    object.insert(
        "updatedAt".to_string(),
        serde_json::Value::String(chrono::Utc::now().to_rfc3339()),
    );
    let Ok(store) = app_handle.store("update-plan.json") else {
        return;
    };
    store.set("pending_update_plan", plan);
    let _ = store.save();
}

fn core_update_component_name(role: crate::core::CoreRole) -> &'static str {
    match role {
        crate::core::CoreRole::AcpCore => "acpCore",
        crate::core::CoreRole::TerminalCore => "terminalCore",
        crate::core::CoreRole::PluginCore => "pluginCore",
        crate::core::CoreRole::Gui => "guiNative",
    }
}

fn required_update_cores(plan: &serde_json::Value) -> Vec<(&'static str, crate::core::CoreRole)> {
    let cores = [
        ("acpCore", crate::core::CoreRole::AcpCore),
        ("terminalCore", crate::core::CoreRole::TerminalCore),
        ("pluginCore", crate::core::CoreRole::PluginCore),
    ];
    match plan
        .get("requiredActions")
        .and_then(serde_json::Value::as_array)
    {
        Some(required) => cores
            .into_iter()
            .filter(|(name, _)| required.iter().any(|value| value.as_str() == Some(*name)))
            .collect(),
        None => cores.to_vec(),
    }
}

fn configure_pending_core_update_policy(app_handle: &tauri::AppHandle) {
    let policy =
        pending_update_plan(app_handle).and_then(|plan| plan.get("componentPolicy").cloned());
    crate::core::launcher::configure_update_policy(policy.as_ref());
}

/// Blocking form for the synchronous setup path only. Async callers (the Core
/// supervisor) must await [`finalize_pending_core_update_plan_async`]: calling
/// `block_on` from a Tokio worker panics and ended the supervisor task.
#[cfg(any(unix, windows))]
fn finalize_pending_core_update_plan(app_handle: &tauri::AppHandle, profile_root: &Path) {
    tauri::async_runtime::block_on(finalize_pending_core_update_plan_async(
        app_handle,
        profile_root,
    ));
}

#[cfg(any(unix, windows))]
async fn finalize_pending_core_update_plan_async(
    app_handle: &tauri::AppHandle,
    profile_root: &Path,
) {
    let Some(plan) = pending_update_plan(app_handle) else {
        return;
    };
    let Some(policy) = plan.get("componentPolicy") else {
        return;
    };
    let Some(components) = policy.get("components") else {
        return;
    };
    let legacy_metadata = policy
        .get("metadataState")
        .and_then(serde_json::Value::as_str)
        == Some("legacy");
    let required = required_update_cores(&plan);
    let complete = async {
        let mut assessments = Vec::with_capacity(required.len());
        for (name, role) in required {
            let Some(entry) = components.get(name) else {
                assessments
                    .push(crate::core::launcher::RequiredCoreIdentityAssessment::FailedClosed);
                continue;
            };
            let action = entry
                .get("action")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let endpoint = crate::core::CoreEndpoint::for_profile(profile_root, role);
            let Ok(ack) = crate::core::launcher::probe_endpoint(&endpoint, role).await else {
                let lazy_unstarted_acp = role == crate::core::CoreRole::AcpCore
                    && app_handle
                        .try_state::<crate::core::AcpServiceHandle>()
                        .is_some_and(|handle| handle.is_lazy_core());
                assessments.push(if lazy_unstarted_acp {
                    // A lazy AcpCore with no listener is not a live mismatched
                    // process; the next user action will spawn the current binary.
                    crate::core::launcher::RequiredCoreIdentityAssessment::Satisfied
                } else {
                    crate::core::launcher::RequiredCoreIdentityAssessment::PendingReplacement
                });
                continue;
            };
            record_pending_component_identity(app_handle, name, ack.component_build_id.as_deref());
            let identity_matches = if legacy_metadata {
                crate::core::classify_core_identity(&ack, role)
                    == crate::core::CoreIdentityState::Current
            } else {
                entry
                    .get("buildId")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|expected| {
                        !expected.trim().is_empty()
                            && ack.component_build_id.as_deref() == Some(expected)
                    })
            };
            assessments.push(crate::core::launcher::assess_required_core_identity(
                action,
                identity_matches,
                ack.active_resources,
            ));
        }
        crate::core::launcher::required_core_identities_allow_finalization(&assessments)
    }
    .await;
    if complete {
        clear_pending_update_plan(app_handle);
        crate::core::launcher::configure_update_policy(None);
        log::info!(
            target: "se_manager::core",
            "operation=update_plan_reconcile stable_code=COMPLETED"
        );
    }
}

fn refuse_in_process_fallback(operation: &str, error: &crate::core::CoreError) -> String {
    log::error!(
        target: "se_manager::core",
        "operation={operation} stable_code=LIVE_CORE_UNREACHABLE detail=refusing_in_process_fallback",
    );
    format!(
        "{operation} is live but the GUI client failed to connect ({}); refusing in-process fallback",
        error.code()
    )
}

#[cfg(unix)]
fn core_allows_in_process_fallback(app_data_dir: &Path, role: crate::core::CoreRole) -> bool {
    tauri::async_runtime::block_on(async {
        let endpoint = crate::core::CoreEndpoint::for_profile(app_data_dir, role);
        crate::core::launcher::probe_endpoint_presence(&endpoint, role)
            .await
            .allows_in_process_fallback()
    })
}

fn desktop_terminal_service(
    app_data_dir: &Path,
    workspace_base: &Path,
    local_pty: Arc<PtyManager>,
    app_handle: tauri::AppHandle,
) -> Result<crate::core::TerminalServiceHandle, String> {
    #[cfg(unix)]
    {
        match launch_desktop_terminal_core(app_data_dir) {
            Ok((client, deferred, build_id)) => {
                if deferred {
                    mark_pending_update_deferred(&app_handle, "terminalCore", build_id.as_deref());
                } else {
                    note_component_reconciled(&app_handle, "terminalCore");
                }
                let mut events = client.subscribe_events();
                let mirror = pty_tauri::desktop_terminal_events(app_handle);
                tauri::async_runtime::spawn(async move {
                    loop {
                        match events.recv().await {
                            Ok(event) => mirror.emit(event),
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                });
                log::info!(
                    target: "se_manager::core",
                    "operation=desktop_terminal_core stable_code=READY"
                );
                return Ok(crate::core::TerminalServiceHandle::from_core_client_at(
                    client,
                    crate::core::CoreEndpoint::for_profile(
                        app_data_dir,
                        crate::core::CoreRole::TerminalCore,
                    ),
                ));
            }
            Err(error) => {
                let failure_code = crate::core::launcher::reconciliation_failure_code(&error);
                mark_pending_update_failed(&app_handle, "terminalCore", failure_code);
                if failure_code == "UNSUPPORTED_COMPONENT" {
                    return Err(format!(
                        "desktop_terminal_core reconciliation failed ({failure_code})"
                    ));
                }
                if !core_allows_in_process_fallback(
                    app_data_dir,
                    crate::core::CoreRole::TerminalCore,
                ) {
                    return Err(refuse_in_process_fallback("desktop_terminal_core", &error));
                }
                log::warn!(
                    target: "se_manager::core",
                    "operation=desktop_terminal_core stable_code={} detail=falling_back_in_process",
                    error.code()
                );
            }
        }
    }
    #[cfg(not(unix))]
    {
        log::info!(
            target: "se_manager::core",
            "operation=desktop_terminal_core stable_code=ACTIVATION_DEFERRED detail=in_process_fallback platform={}",
            std::env::consts::OS
        );
        let _ = app_handle;
    }
    Ok(crate::quick_terminal::with_local_service(
        crate::core::TerminalServiceHandle::in_process(local_pty),
        app_data_dir,
        workspace_base,
    ))
}

#[cfg(unix)]
fn launch_desktop_terminal_core(
    app_data_dir: &Path,
) -> Result<(crate::core::TerminalCoreClient, bool, Option<String>), crate::core::CoreError> {
    let config = crate::core::CoreLaunchConfig::for_current_executable(app_data_dir)?;
    tauri::async_runtime::block_on(async {
        let process =
            crate::core::ensure_core(crate::core::CoreRole::TerminalCore, &config).await?;
        let deferred = process.reconciliation_deferred;
        let build_id = process.remote_build_id.clone();
        let mut last_error = None;
        for _ in 0..3 {
            match crate::core::TerminalCoreClient::connect(&process.endpoint).await {
                Ok(client) => return Ok((client, deferred, build_id)),
                Err(error) => {
                    last_error = Some(error);
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
        }
        if !process.reused {
            let _ =
                crate::core::launcher::terminate_owned_core(process.role, &process.endpoint).await;
        }
        Err(last_error.expect("terminal core connect retry records an error"))
    })
}

fn desktop_acp_service(
    app_data_dir: &Path,
    conversation_workspace_base: &Path,
    app_handle: tauri::AppHandle,
) -> Result<Option<crate::core::AcpServiceHandle>, String> {
    #[cfg(unix)]
    {
        // Safety: desktop setup is single-threaded here; the ACP Core process
        // reads this workspace root at spawn and does not race later mutations.
        unsafe {
            std::env::set_var("TERMUL_CORE_WORKSPACE_ROOT", conversation_workspace_base);
        }
        // Zero default spawn: the ACP Core process starts lazily on the first
        // user action (see `AcpServiceHandle::ensure_core_client`). The setup
        // below installs the launcher, which owns the shared live relay and
        // terminal handle the started core must be wired to.
        let _ = (app_data_dir, app_handle);
        Ok(Some(crate::core::AcpServiceHandle::lazy_core()))
    }
    #[cfg(not(unix))]
    {
        log::info!(
            target: "se_manager::core",
            "operation=desktop_acp_core stable_code=ACTIVATION_DEFERRED detail=in_process_fallback platform={}",
            std::env::consts::OS
        );
        let _ = (app_data_dir, conversation_workspace_base, app_handle);
        Ok(None)
    }
}

#[cfg(unix)]
fn launch_desktop_acp_core(
    app_data_dir: &Path,
) -> Result<crate::core::AcpCoreClient, crate::core::CoreError> {
    let config = crate::core::CoreLaunchConfig::for_current_executable(app_data_dir)?;
    tauri::async_runtime::block_on(async {
        let process = crate::core::ensure_core(crate::core::CoreRole::AcpCore, &config).await?;
        let mut last_error = None;
        for _ in 0..3 {
            match crate::core::AcpCoreClient::connect(&process.endpoint).await {
                Ok(client) => return Ok(client),
                Err(error) => {
                    last_error = Some(error);
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
        }
        if !process.reused {
            let _ =
                crate::core::launcher::terminate_owned_core(process.role, &process.endpoint).await;
        }
        Err(last_error.expect("acp core connect retry records an error"))
    })
}

#[cfg(any(unix, windows))]
const CORE_SUPERVISE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(3);
#[cfg(any(unix, windows))]
const ACP_CONNECTION_CHANGED_EVENT: &str = "acp:connection_changed";
#[cfg(any(unix, windows))]
const TERMINAL_CORE_RESTARTED_EVENT: &str = "terminal:core_restarted";

#[cfg(any(unix, windows))]
#[derive(Clone, Serialize)]
struct AcpConnectionChangedPayload {
    connected: bool,
}

#[cfg(any(unix, windows))]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalCoreRestartedPayload {
    live_terminal_ids: Vec<String>,
}

/// Plugin code is never loaded by the GUI. Startup failure leaves an empty,
/// managed handle so commands can report unavailable and supervision can recover.
fn desktop_plugin_service(
    profile_root: &Path,
    app_handle: &tauri::AppHandle,
) -> crate::core::PluginServiceHandle {
    let service = crate::core::PluginServiceHandle::default();
    #[cfg(any(unix, windows))]
    {
        // Keep startup ordered with supervision/restart/exit. A detached initial
        // connect could reconnect after cleanup; instead bound the entire attempt
        // and keep the permanent handle disconnected on failure.
        let result = tauri::async_runtime::block_on(async {
            tokio::time::timeout(std::time::Duration::from_secs(15), async {
                let config = crate::core::CoreLaunchConfig::for_current_executable(profile_root)?;
                let process =
                    crate::core::ensure_core(crate::core::CoreRole::PluginCore, &config).await?;
                note_component_reconciled(app_handle, "pluginCore");
                service.connect(&process.endpoint).await
            })
            .await
        });
        match result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                log::warn!(target: "se_manager::core", "operation=plugin_core_connect role=plugin-core error={error}");
            }
            Err(_) => {
                log::warn!(target: "se_manager::core", "operation=plugin_core_connect role=plugin-core error=startup_timeout");
            }
        }
    }
    #[cfg(not(any(unix, windows)))]
    let _ = (profile_root, app_handle);
    service
}

fn emit_plugin_connection(app_handle: &tauri::AppHandle, connected: bool, boot_id: Option<String>) {
    use se_plugin_protocol::{ConnectionState, PluginConnectionEvent};
    let _ = app_handle.emit(
        "plugins:connection_changed",
        PluginConnectionEvent {
            state: if connected {
                ConnectionState::Connected
            } else {
                ConnectionState::Disconnected
            },
            boot_id,
        },
    );
}

fn bridge_plugin_events(app_handle: tauri::AppHandle, service: crate::core::PluginServiceHandle) {
    // Subscribe to the permanent handle, not a replaceable startup client.
    let mut events = service.subscribe_events();
    emit_plugin_connection(&app_handle, service.is_connected(), service.boot_id());
    tauri::async_runtime::spawn(async move {
        loop {
            match events.recv().await {
                Ok(crate::core::plugin::PluginClientEvent::Changed(event)) => {
                    // Includes HostUiChanged; consumers recover via the same snapshot/reconnect bridge.
                    let _ = app_handle.emit("plugins:changed", event);
                }
                Ok(crate::core::plugin::PluginClientEvent::ConnectionChanged(event)) => {
                    let _ = app_handle.emit("plugins:connection_changed", event);
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    // Force consumers to discard stale views and fetch a snapshot.
                    // Do not invent a sequence number in the Core's event stream.
                    emit_plugin_connection(&app_handle, false, None);
                    if service.is_connected() {
                        emit_plugin_connection(&app_handle, true, service.boot_id());
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// Probe all separate desktop cores on a fixed 3s tick. Dead endpoints are respawned
/// via `ensure_core` and the live client is reconnected in place so event
/// mirrors keep their broadcast receivers. In-process fallback is skipped
/// (no core client in app state). GUI exit tears the task down with the runtime.
#[cfg(any(unix, windows))]
fn supervise_desktop_cores(app_handle: tauri::AppHandle, profile_root: std::path::PathBuf) {
    let supervise_terminal = app_handle
        .try_state::<crate::core::TerminalServiceHandle>()
        .is_some_and(|handle| handle.core_client().is_some());
    tauri::async_runtime::spawn(async move {
        let mut acp_ready = false;
        let mut terminal_ready = supervise_terminal;
        let mut acp_misses = 0u32;
        let mut terminal_misses = 0u32;
        // Always supervise Plugin Core, including failed initial launch/connect.
        let mut plugin_ready = app_handle
            .try_state::<crate::core::PluginServiceHandle>()
            .is_some_and(|handle| handle.is_connected());
        let mut plugin_misses = 0u32;
        let mut ticker = tokio::time::interval(CORE_SUPERVISE_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticker.tick().await;
        loop {
            ticker.tick().await;
            // Once exit starts the GUI must not respawn a Core it is about to
            // leave running — or, for "Quit and End All Terminals", one it is
            // deliberately shutting down.
            if CLEANUP_IN_PROGRESS.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            // Dynamic: a lazy AcpCore is not probed or spawned until the first
            // user action starts it; once started it is supervised from then on.
            let supervise_acp = app_handle
                .try_state::<crate::core::AcpServiceHandle>()
                .is_some_and(|handle| handle.core_client().is_some());
            supervise_one_core(
                &app_handle,
                &profile_root,
                crate::core::CoreRole::AcpCore,
                &mut acp_ready,
                &mut acp_misses,
                supervise_acp,
            )
            .await;
            supervise_one_core(
                &app_handle,
                &profile_root,
                crate::core::CoreRole::TerminalCore,
                &mut terminal_ready,
                &mut terminal_misses,
                supervise_terminal,
            )
            .await;
            supervise_one_core(
                &app_handle,
                &profile_root,
                crate::core::CoreRole::PluginCore,
                &mut plugin_ready,
                &mut plugin_misses,
                true,
            )
            .await;
        }
    });
}

#[cfg(any(unix, windows))]
async fn supervise_one_core(
    app_handle: &tauri::AppHandle,
    profile_root: &Path,
    role: crate::core::CoreRole,
    ready: &mut bool,
    consecutive_misses: &mut u32,
    supervised: bool,
) {
    if !supervised {
        return;
    }
    // A user-requested restart stops the Core on purpose and starts the next
    // one itself; probing now would race it with a second spawn.
    if manual_restart_flag(role).is_some_and(|flag| flag.load(std::sync::atomic::Ordering::SeqCst))
    {
        *consecutive_misses = 0;
        return;
    }

    if reconcile_pending_core(app_handle, profile_root, role, ready, consecutive_misses).await {
        return;
    }

    let endpoint = crate::core::CoreEndpoint::for_profile(profile_root, role);
    if crate::core::launcher::probe_endpoint(&endpoint, role)
        .await
        .is_ok()
    {
        *consecutive_misses = 0;
        // Endpoint health alone does not mean the GUI event/RPC client survived.
        if role == crate::core::CoreRole::PluginCore
            && !app_handle
                .try_state::<crate::core::PluginServiceHandle>()
                .is_some_and(|handle| handle.is_connected())
        {
            *ready = reconnect_supervised_core(app_handle, &endpoint, role).await;
        } else {
            *ready = true;
        }
        return;
    }
    *consecutive_misses = consecutive_misses.saturating_add(1);
    if !crate::core::launcher::should_declare_core_death(*consecutive_misses) {
        return;
    }
    if *ready {
        log::info!(
            target: "se_manager::core",
            "operation=core_restart role={} stable_code=RESTARTING reason=endpoint_unreachable",
            role.endpoint_name()
        );
        if role == crate::core::CoreRole::AcpCore {
            let _ = app_handle.emit(
                ACP_CONNECTION_CHANGED_EVENT,
                AcpConnectionChangedPayload { connected: false },
            );
        }
    }
    if role == crate::core::CoreRole::PluginCore {
        if let Some(handle) = app_handle.try_state::<crate::core::PluginServiceHandle>() {
            handle.disconnect().await;
        }
    }
    *ready = false;
    if restart_and_reconnect(app_handle, profile_root, role).await {
        finalize_pending_core_update_plan_async(app_handle, profile_root).await;
        announce_core_restarted(app_handle, role).await;
        *ready = true;
        *consecutive_misses = 0;
    }
}

#[cfg(any(unix, windows))]
static ACP_CORE_MANUAL_RESTART: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
#[cfg(any(unix, windows))]
static TERMINAL_CORE_MANUAL_RESTART: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
#[cfg(any(unix, windows))]
static PLUGIN_CORE_MANUAL_RESTART: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(any(unix, windows))]
fn manual_restart_flag(
    role: crate::core::CoreRole,
) -> Option<&'static std::sync::atomic::AtomicBool> {
    match role {
        crate::core::CoreRole::AcpCore => Some(&ACP_CORE_MANUAL_RESTART),
        crate::core::CoreRole::TerminalCore => Some(&TERMINAL_CORE_MANUAL_RESTART),
        crate::core::CoreRole::PluginCore => Some(&PLUGIN_CORE_MANUAL_RESTART),
        crate::core::CoreRole::Gui => None,
    }
}

#[cfg(any(unix, windows))]
async fn announce_core_restarted(app_handle: &tauri::AppHandle, role: crate::core::CoreRole) {
    match role {
        crate::core::CoreRole::AcpCore => {
            let _ = app_handle.emit(
                ACP_CONNECTION_CHANGED_EVENT,
                AcpConnectionChangedPayload { connected: true },
            );
        }
        crate::core::CoreRole::TerminalCore => {
            emit_terminal_core_restarted(app_handle).await;
        }
        crate::core::CoreRole::PluginCore => {
            if let Some(handle) = app_handle.try_state::<crate::core::PluginServiceHandle>() {
                emit_plugin_connection(app_handle, handle.is_connected(), handle.boot_id());
            }
        }
        crate::core::CoreRole::Gui => {}
    }
}

/// Heals a pending update plan entry after an explicit user-requested manual
/// Core restart brings the current binary up cleanly. In particular, if a
/// degraded `legacy` plan marked a component (such as `pluginCore`) as
/// `unsupported`, automatic reconciliation stays fail-closed while manual
/// restart replaces that stuck entry with the live Core's build identity so
/// subsequent startups and plan finalization do not deadlock forever.
fn reconcile_manual_restart_plan_value(
    plan: &mut serde_json::Value,
    component: &str,
    live_build_id: Option<&str>,
) -> bool {
    let Some(object) = plan.as_object_mut() else {
        return false;
    };
    let mut changed = false;

    let valid_live_build_id = live_build_id
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.starts_with("legacy:"));

    if let Some(build_id) = valid_live_build_id {
        if let Some(policy) = object
            .get_mut("componentPolicy")
            .and_then(serde_json::Value::as_object_mut)
        {
            let replacement = serde_json::json!({
                "buildId": build_id,
                "action": "preserve",
            });
            let mut healed_unsupported = false;
            if let Some(entry) = policy
                .get_mut("components")
                .and_then(serde_json::Value::as_object_mut)
                .and_then(|components| components.get_mut(component))
            {
                let is_unsupported =
                    entry.get("action").and_then(serde_json::Value::as_str) == Some("unsupported");
                let has_legacy_build_id = entry
                    .get("buildId")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|value| value.starts_with("legacy:"));
                if is_unsupported || (component == "pluginCore" && has_legacy_build_id) {
                    *entry = replacement.clone();
                    healed_unsupported = true;
                    changed = true;
                }
            }
            // Keep the optional top-level `pluginCore` extension aligned so
            // neither TypeScript nor Rust rejects the plan for conflicting duplicates.
            if component == "pluginCore" && healed_unsupported && policy.contains_key("pluginCore")
            {
                policy.insert("pluginCore".to_string(), replacement);
            }
        }

        if let Some(current) = object
            .get_mut("currentComponentBuildIds")
            .and_then(serde_json::Value::as_object_mut)
        {
            if current.get(component).and_then(serde_json::Value::as_str) != Some(build_id) {
                current.insert(
                    component.to_string(),
                    serde_json::Value::String(build_id.to_string()),
                );
                changed = true;
            }
        }
    }

    let prefix = format!("{component}: ");
    if object
        .get("lastError")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|error| error.starts_with(&prefix))
    {
        object.remove("lastError");
        changed = true;
    }

    if let Some(deferred) = object
        .get_mut("deferredComponents")
        .and_then(serde_json::Value::as_array_mut)
    {
        let before = deferred.len();
        deferred.retain(|value| value.as_str() != Some(component));
        if deferred.len() != before {
            changed = true;
        }
    }

    if !changed {
        return false;
    }

    let still_deferred = object
        .get("deferredComponents")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|items| !items.is_empty());
    if object.get("lastError").is_none() {
        object.insert(
            "status".to_string(),
            serde_json::Value::String(
                if still_deferred {
                    "deferred"
                } else {
                    "reconciling"
                }
                .to_string(),
            ),
        );
    }
    object.insert(
        "updatedAt".to_string(),
        serde_json::Value::String(chrono::Utc::now().to_rfc3339()),
    );
    true
}

#[cfg(any(unix, windows))]
async fn note_manual_core_restart_in_update_plan(
    app_handle: &tauri::AppHandle,
    profile_root: &Path,
    role: crate::core::CoreRole,
) {
    let Some(mut plan) = pending_update_plan(app_handle) else {
        return;
    };
    let component = core_update_component_name(role);
    let endpoint = crate::core::CoreEndpoint::for_profile(profile_root, role);
    let live_build_id = crate::core::launcher::probe_endpoint(&endpoint, role)
        .await
        .ok()
        .and_then(|ack| ack.component_build_id)
        .or_else(|| Some(crate::core::component_build_id(role)));
    if reconcile_manual_restart_plan_value(&mut plan, component, live_build_id.as_deref()) {
        match app_handle.store("update-plan.json") {
            Ok(store) => {
                store.set("pending_update_plan", plan);
                if let Err(error) = store.save() {
                    log::warn!(
                        target: "se_manager::core",
                        "operation=core_restart role={} stable_code=UPDATE_PLAN_SAVE_FAILED detail={}",
                        role.endpoint_name(),
                        error
                    );
                }
            }
            Err(error) => {
                log::warn!(
                    target: "se_manager::core",
                    "operation=core_restart role={} stable_code=UPDATE_PLAN_STORE_OPEN_FAILED detail={}",
                    role.endpoint_name(),
                    error
                );
            }
        }
    }
    finalize_pending_core_update_plan_async(app_handle, profile_root).await;
}

#[cfg(any(unix, windows))]
async fn restart_core_on_request(
    app_handle: &tauri::AppHandle,
    profile_root: &Path,
    role: crate::core::CoreRole,
) -> Result<(), String> {
    let Some(flag) = manual_restart_flag(role) else {
        return Err("only the ACP, Terminal and Plugin Cores can be restarted".to_string());
    };
    let runs_separately = match role {
        crate::core::CoreRole::AcpCore => app_handle
            .try_state::<crate::core::AcpServiceHandle>()
            .is_some_and(|handle| handle.uses_separate_core()),
        crate::core::CoreRole::TerminalCore => app_handle
            .try_state::<crate::core::TerminalServiceHandle>()
            .is_some_and(|handle| handle.core_client().is_some()),
        crate::core::CoreRole::PluginCore => true,
        crate::core::CoreRole::Gui => false,
    };
    if !runs_separately {
        return Err("this Core runs inside the app; restart the app instead".to_string());
    }
    if flag.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Err("a restart of this Core is already in progress".to_string());
    }
    log::info!(
        target: "se_manager::core",
        "operation=core_restart role={} stable_code=RESTARTING reason=user_request",
        role.endpoint_name()
    );
    if role == crate::core::CoreRole::AcpCore {
        let _ = app_handle.emit(
            ACP_CONNECTION_CHANGED_EVENT,
            AcpConnectionChangedPayload { connected: false },
        );
    }
    if role == crate::core::CoreRole::PluginCore {
        if let Some(handle) = app_handle.try_state::<crate::core::PluginServiceHandle>() {
            handle.disconnect().await;
        }
    }
    let endpoint = crate::core::CoreEndpoint::for_profile(profile_root, role);
    let result = if !crate::core::launcher::stop_core(&endpoint, role).await {
        Err("the Core did not stop in time".to_string())
    } else {
        // The Core is now confirmed stopped at the user's explicit request.
        // Clear any pending update directive for this role (such as a degraded
        // legacy `UNSUPPORTED_COMPONENT` lock) so spawning the current installed
        // binary is never deadlocked by a stale update plan.
        if crate::core::launcher::update_reconciliation_pending(role) {
            crate::core::launcher::clear_update_directive(role);
            log::info!(
                target: "se_manager::core",
                "operation=core_restart role={} stable_code=CLEARED_UPDATE_DIRECTIVE reason=user_request",
                role.endpoint_name()
            );
        }
        match restart_and_reconnect_with_reason(app_handle, profile_root, role).await {
            Ok(()) => {
                note_manual_core_restart_in_update_plan(app_handle, profile_root, role).await;
                announce_core_restarted(app_handle, role).await;
                Ok(())
            }
            Err(reason) => {
                log::warn!(
                    target: "se_manager::core",
                    "operation=core_restart role={} stable_code=START_FAILED detail={}",
                    role.endpoint_name(),
                    reason
                );
                // The supervisor picks it up again once the flag is cleared.
                Err(format!(
                    "the Core stopped but did not start again ({reason})"
                ))
            }
        }
    };
    flag.store(false, std::sync::atomic::Ordering::SeqCst);
    result
}

/// After Terminal Core restart+reconnect, tell the renderer which PTYs still
/// exist so stale store records can degrade to `exited` without retirement.
#[cfg(any(unix, windows))]
async fn emit_terminal_core_restarted(app_handle: &tauri::AppHandle) {
    let live_terminal_ids = match app_handle
        .try_state::<crate::core::TerminalServiceHandle>()
        .and_then(|handle| handle.core_client())
    {
        Some(client) => client
            .list()
            .await
            .map(|list| list.into_iter().map(|status| status.id).collect())
            .unwrap_or_default(),
        None => Vec::new(),
    };
    let _ = app_handle.emit(
        TERMINAL_CORE_RESTARTED_EVENT,
        TerminalCoreRestartedPayload { live_terminal_ids },
    );
}

/// Applies one pending Core identity decision. A deferred Terminal Core is
/// recorded and left running. A freshly spawned Core is reconnected in place;
/// this does not call `ensure_core` again, so a failed reconnect cannot spawn
/// a second peer. Failures persist `failed` / `lastError` and do not clear the
/// plan or the other component's deferral.
#[cfg(any(unix, windows))]
async fn reconcile_pending_core(
    app_handle: &tauri::AppHandle,
    profile_root: &Path,
    role: crate::core::CoreRole,
    ready: &mut bool,
    consecutive_misses: &mut u32,
) -> bool {
    if !crate::core::launcher::update_reconciliation_pending(role) {
        return false;
    }
    let component = core_update_component_name(role);
    let Ok(config) = crate::core::CoreLaunchConfig::for_current_executable(profile_root) else {
        mark_pending_update_failed(app_handle, component, "RECONCILE_FAILED");
        return true;
    };
    let process = match crate::core::ensure_core(role, &config).await {
        Ok(process) => process,
        Err(error) => {
            mark_pending_update_failed(
                app_handle,
                component,
                crate::core::launcher::reconciliation_failure_code(&error),
            );
            return true;
        }
    };
    if process.reconciliation_deferred {
        mark_pending_update_deferred(app_handle, component, process.remote_build_id.as_deref());
        return true;
    }
    note_component_reconciled(app_handle, component);
    let plugin_client_ready = role != crate::core::CoreRole::PluginCore
        || app_handle
            .try_state::<crate::core::PluginServiceHandle>()
            .is_some_and(|handle| handle.is_connected());
    if process.reused && plugin_client_ready {
        crate::core::launcher::clear_update_directive(role);
        finalize_pending_core_update_plan_async(app_handle, profile_root).await;
        return true;
    }
    if reconnect_supervised_core(app_handle, &process.endpoint, role).await {
        crate::core::launcher::clear_update_directive(role);
        finalize_pending_core_update_plan_async(app_handle, profile_root).await;
        *ready = true;
        *consecutive_misses = 0;
    } else {
        mark_pending_update_failed(app_handle, component, "RECONNECT_FAILED");
    }
    true
}

#[cfg(any(unix, windows))]
async fn reconnect_supervised_core(
    app_handle: &tauri::AppHandle,
    endpoint: &crate::core::CoreEndpoint,
    role: crate::core::CoreRole,
) -> bool {
    match role {
        crate::core::CoreRole::AcpCore => {
            let Some(handle) = app_handle.try_state::<crate::core::AcpServiceHandle>() else {
                return false;
            };
            if handle.uses_separate_core() && handle.core_client().is_none() {
                return handle.ensure_core_client().await.is_ok();
            }
            let Some(client) = handle.core_client() else {
                return false;
            };
            client.reconnect(endpoint).await.is_ok()
        }
        crate::core::CoreRole::TerminalCore => {
            let Some(client) = app_handle
                .try_state::<crate::core::TerminalServiceHandle>()
                .and_then(|handle| handle.core_client())
            else {
                return false;
            };
            client.reconnect(endpoint).await.is_ok()
        }
        crate::core::CoreRole::PluginCore => {
            let Some(handle) = app_handle.try_state::<crate::core::PluginServiceHandle>() else {
                return false;
            };
            handle.connect(endpoint).await.is_ok()
        }
        crate::core::CoreRole::Gui => false,
    }
}

#[cfg(any(unix, windows))]
async fn restart_and_reconnect(
    app_handle: &tauri::AppHandle,
    profile_root: &Path,
    role: crate::core::CoreRole,
) -> bool {
    restart_and_reconnect_with_reason(app_handle, profile_root, role)
        .await
        .is_ok()
}

#[cfg(any(unix, windows))]
async fn restart_and_reconnect_with_reason(
    app_handle: &tauri::AppHandle,
    profile_root: &Path,
    role: crate::core::CoreRole,
) -> Result<(), String> {
    let config = crate::core::CoreLaunchConfig::for_current_executable(profile_root)
        .map_err(|error| error.to_string())?;
    let process = crate::core::ensure_core(role, &config)
        .await
        .map_err(|error| error.to_string())?;
    if reconnect_supervised_core(app_handle, &process.endpoint, role).await {
        Ok(())
    } else {
        Err("failed to reconnect GUI client".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Keep the legacy importer linkable for compatibility tests and older internal callers, but
    // never invoke it after the synchronous Conversation bootstrap cutover.
    let _legacy_import_compatibility_symbol = crate::acp::import_chat_history;

    // Install the panic hook before anything can panic so Rust panics are
    // captured to the log file with a backtrace (issue #244).
    logging::install_panic_hook();
    logging::install_desktop_tracing_bridge();

    let builder = tauri::Builder::default()
        .manage(Arc::new(plugin_ui_protocol::PluginUiSessions::default()))
        .manage(plugin_commands::PluginFloatingWindowState::default())
        .manage(plugin_commands::PluginHitTestState::default())
        .manage(plugin_commands::PluginPopupMenuState::default())
        .manage(plugin_capability_gateway::PluginHostGatewayState::default())
        // Seeded from the launcher arguments collected in `main`, so files
        // opened from Finder/Explorer before the webview exists survive the
        // boot and are drained by `take_pending_external_files`.
        .manage(external_open::PendingExternalFiles::from_cold_start())
        .register_asynchronous_uri_scheme_protocol("se-plugin", |context, request, responder| {
            let app = context.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let service = app.state::<core::PluginServiceHandle>();
                let sessions = app.state::<Arc<plugin_ui_protocol::PluginUiSessions>>();
                let response = plugin_ui_protocol::respond(request, &sessions, &service).await;
                responder.respond(response);
            });
        })
        .register_asynchronous_uri_scheme_protocol("se-preview", |_context, request, responder| {
            tauri::async_runtime::spawn(async move {
                let response =
                    tokio::task::spawn_blocking(move || preview_protocol::respond(request))
                        .await
                        .unwrap_or_else(|_| {
                            tauri::http::Response::builder()
                                .status(tauri::http::StatusCode::INTERNAL_SERVER_ERROR)
                                .body(b"preview task failed".to_vec())
                                .unwrap()
                        });
                responder.respond(response);
            });
        });

    // Native menu bar:
    // - macOS: top OS menu (expected, native UX)
    // - Windows: hidden behind decorations:false (custom title bar handles it)
    // - Linux/GTK: would render as a separate widget bar inside the window,
    //   creating a double bar with the custom title bar. Skip the native menu
    //   on Linux and let the custom title bar / shortcuts cover those actions.
    #[cfg(not(target_os = "linux"))]
    let builder = builder
        .menu(build_app_menu)
        .on_menu_event(handle_menu_event);

    #[cfg(target_os = "linux")]
    let builder = builder.on_menu_event(handle_menu_event);

    // WebKit ends the page's process when it outgrows its memory limit, while
    // the terminals carry on in the Cores. Tauri's default handler reloads the
    // page but only logs at debug level, so a renderer crash left no trace.
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        log::warn!(
            "[webview] web content process terminated label={}; reloading",
            webview.label()
        );
        crate::webview_memory::record_web_content_termination(webview.label());
        if let Err(error) = webview.reload() {
            log::error!(
                "[webview] reload after termination failed label={}: {error}",
                webview.label()
            );
        }
    });

    // Single-instance must be the first plugin: Tauri initializes plugins in
    // registration order, so duplicate launches must be rejected before any
    // other plugin performs setup or side effects. The plugin is desktop-only.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
        // A second launch carries the files the user opened with this app.
        // `cwd` is the launcher's working directory, so relative arguments
        // resolve the same way they did for the original process.
        let files = external_open::collect_paths_from_args(
            args.iter().skip(1).map(std::ffi::OsString::from),
            Some(std::path::Path::new(&cwd)),
        );
        if !files.is_empty() {
            external_open::dispatch_paths(
                app,
                files.into_iter().map(std::path::PathBuf::from).collect(),
            );
            return;
        }
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            // Unminimize before focus so the restored window is reliably
            // foregrounded on every platform.
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));

    let mut builder = builder
        // Logging is first among the remaining plugins so the global logger is
        // installed before their setup code emits log lines.
        .plugin(logging::build_log_plugin())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init());

    // MCP Bridge in all builds
    builder = builder.plugin(tauri_plugin_mcp_bridge::init());

    let app = builder
        .setup(|app| {
            let handle = app.handle().clone();
            if let Ok(resource_dir) = handle.path().resource_dir() {
                agent_hooks::resources::set_builtin_resource_dir(resource_dir);
            }

            // Startup diagnostic banner (issue #244): version, OS/arch, build
            // channel, session id, and resolved log path on a single line.
            logging::log_startup_banner(&handle);

            // The app-managed SSH host-key store migrates unconditionally, here,
            // rather than through the merge banner like the other legacy roots:
            // SSH is used this session whether or not the user ever starts the
            // merge, and a store left behind under the pre-rename name reads as
            // empty, turning every previously trusted host into an unknown one
            // that accept-new would re-trust. Run synchronously on the setup
            // thread — `brand::canonical()` is thread-local (FORBID-07).
            if !crate::brand::is_canary_build() {
                crate::ssh::known_hosts_migration::run_at_startup();
            }

            // WebView storage does not always ride along with app_data_dir
            // (M-05). Windows keeps `EBWebView` under %LOCALAPPDATA%, outside
            // the Roaming tree `legacy_appdata` carries forward, so it needs
            // this extra pass; Linux's webview directory is already inside
            // app_data_dir and macOS cannot be migrated by copying at all —
            // both are no-ops here. Same setup thread, same reason (FORBID-07).
            if !crate::brand::is_canary_build() {
                crate::webview_storage_handoff::run_at_startup(&handle);
            }

            // Local memory timeline (macOS): samples the GUI and its WebKit
            // helpers into the normal rotated log, so a later renderer
            // termination can be read against the readings that preceded it.
            #[cfg(target_os = "macos")]
            crate::webview_memory::start();

            // Conversation admission is the first app-managed storage/resource boundary.
            let app_data_dir = handle
                .path()
                .app_data_dir()
                .map_err(|error| format!("failed to resolve app data directory: {error}"))?;
            // Cores log next to the GUI log. The file prefix reads the brand
            // seam, so it is resolved here on the setup thread (FORBID-07).
            match handle.path().app_log_dir() {
                Ok(log_dir) => {
                    if let Err(error) = logging::attach_gui_log_dir(&log_dir) {
                        eprintln!("could not open the GUI log in {}: {error}", log_dir.display());
                    }
                    spawn_log_retention_sweep(log_dir.clone());
                    crate::core::launcher::configure_core_logging(
                        log_dir,
                        logging::core_log_file_prefix(),
                    )
                }
                Err(error) => log::warn!(
                    target: "se_manager::core",
                    "operation=core_log_dir stable_code=CORE_LOG_UNAVAILABLE error={error}"
                ),
            }
            let conversation_workspace_base = std::env::var("SE_CONVERSATION_WORKSPACE_ROOT")
                .ok()
                .filter(|value| !value.trim().is_empty())
                .map(std::path::PathBuf::from)
                // Named by the brand seam, not a literal (T-A16). Resolved on
                // the setup thread, where the override lives (FORBID-07); the
                // `or_else`/`map` closures run inline here, not off-thread.
                // T-M06 keeps the pre-rename sibling root listable and openable
                // — the user's files there are never moved.
                .or_else(|| {
                    handle
                        .path()
                        .document_dir()
                        .ok()
                        .map(|path| path.join(crate::brand::canonical().display_name))
                })
                .or_else(|| {
                    log::warn!(
                        "[conversation-bootstrap] document directory unavailable; using home directory"
                    );
                    handle
                        .path()
                        .home_dir()
                        .ok()
                        .map(|path| path.join(crate::brand::canonical().display_name))
                })
                .ok_or_else(|| {
                    "CONVERSATION_ROOT_INVALID: no document or home directory is available"
                        .to_string()
                })?;
            configure_pending_core_update_policy(&handle);
            let acp_core_handle = desktop_acp_service(
                &app_data_dir,
                &conversation_workspace_base,
                handle.clone(),
            )?;
            let conversation_bootstrap = if acp_core_handle.is_none() {
                let conversation_bootstrap = crate::conversation::ConversationBootstrap::run(
                    crate::conversation_roots::desktop(
                        app_data_dir.clone(),
                        conversation_workspace_base.clone(),
                    ),
                    crate::conversation::MigrationHostMode::Desktop,
                )
                .map_err(|error| error.to_string())?;
                log::info!(
                    "[conversation-bootstrap] desktop repository ready phase={:?} precedence={:?} recovery_count={}",
                    conversation_bootstrap.migration_phase,
                    conversation_bootstrap.reader_precedence,
                    conversation_bootstrap.recovery_item_count
                );
                app.manage(Arc::clone(&conversation_bootstrap.repository));
                app.manage(Arc::clone(&conversation_bootstrap.reader));
                app.manage(Arc::clone(&conversation_bootstrap.creation));
                app.manage(Arc::clone(&conversation_bootstrap.persistence_adapter));
                // Publish the exact bootstrap-owned ordering/shutdown authority. Relay construction
                // below resolves this same core; no second writer task set is admitted.
                app.manage(Arc::clone(&conversation_bootstrap.ordered_persistence));
                app.manage(Arc::clone(&conversation_bootstrap.workspace));
                app.manage(Option::<Arc<crate::conversation::SessionWorkspaceService>>::Some(
                    Arc::clone(&conversation_bootstrap.workspace),
                ));
                app.manage(Arc::clone(&conversation_bootstrap.application));
                let conversation_migration_control = Arc::new(
                    crate::conversation::ConversationMigrationControlService::new(&app_data_dir)
                        .map_err(|error| error.to_string())?,
                );
                app.manage(conversation_migration_control);
                Some(conversation_bootstrap)
            } else {
                // Separate ACP Core is lazy (not started until the first user
                // action). Open the canonical Conversation store read-only so
                // history/conversation queries work before the Core exists;
                // mutating commands lazily start the Core and proxy to it.
                let bootstrap = crate::conversation::ConversationBootstrap::open_read_only(
                    crate::conversation_roots::desktop(
                        app_data_dir.clone(),
                        conversation_workspace_base.clone(),
                    ),
                    crate::conversation::MigrationHostMode::Desktop,
                )
                .map_err(|error| error.to_string())?;
                log::info!(
                    "[conversation-bootstrap] desktop repository ready read_only=true phase={:?} precedence={:?} recovery_count={}",
                    bootstrap.migration_phase,
                    bootstrap.reader_precedence,
                    bootstrap.recovery_item_count
                );
                app.manage(Arc::clone(&bootstrap.repository));
                app.manage(Arc::clone(&bootstrap.reader));
                app.manage(Arc::clone(&bootstrap.persistence_adapter));
                app.manage(Arc::clone(&bootstrap.workspace));
                app.manage(Arc::clone(&bootstrap.application));
                Some(bootstrap)
            };

            let identity_gc_repository = if acp_core_handle.is_none() {
                conversation_bootstrap
                    .as_ref()
                    .map(|bootstrap| Arc::clone(&bootstrap.repository))
            } else {
                None
            };

            // Window chrome is configured before show(). macOS overlay settings
            // live in tauri.conf.json — avoid set_decorations(true) there because
            // it resets hiddenTitle/full-size content view. Win/Linux drop native
            // frame so the HTML titlebar owns window controls.
            #[cfg(target_os = "macos")]
            {
                if let Some(window) = app.get_webview_window("main") {
                    if let Err(e) = window.set_title_bar_style(tauri::TitleBarStyle::Overlay) {
                        log::warn!("[macOS] Failed to set overlay title bar style: {}", e);
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                if let Some(window) = app.get_webview_window("main") {
                    if let Err(e) = window.set_decorations(false) {
                        log::warn!("Failed to disable native window decorations: {}", e);
                    }
                }
            }

            app.manage(ViewMenuState::default());
            app.manage(Arc::new(git_clone::GitCloneRegistry::default()));

            // Transport-neutral terminal event fan-out: desktop events remain
            // byte-compatible while the web terminal socket subscribes to the
            // same lifecycle/metadata stream.
            let terminal_events = pty_tauri::desktop_terminal_events(handle.clone());

            let cwd_tracker = Arc::new(CwdTracker::new(terminal_events.clone()));
            app.manage(cwd_tracker.clone());

            let git_tracker = Arc::new(GitTracker::with_cwd_tracker(
                cwd_tracker.clone(),
                terminal_events.clone(),
            ));
            app.manage(git_tracker.clone());

            let exit_code_tracker = Arc::new(ExitCodeTracker::new(terminal_events.clone()));
            app.manage(exit_code_tracker.clone());

            let pty_manager = Arc::new(PtyManager::new(
                terminal_events.clone(),
                cwd_tracker,
                git_tracker,
                exit_code_tracker,
                terminal_program(),
            ));
            let terminal_handle = desktop_terminal_service(
                &app_data_dir,
                &conversation_workspace_base,
                Arc::clone(&pty_manager),
                handle.clone(),
            )?;
            app.manage(pty_manager.clone());
            agent_chat::start(terminal_handle.clone());
            let chat_app = handle.clone();
            agent_chat::subscribe(Arc::new(move |event| {
                let _ = chat_app.emit("agent-chat-updated", event);
            }));
            app.manage(terminal_handle.clone());
            let plugin_service = desktop_plugin_service(&app_data_dir, &handle);
            bridge_plugin_events(handle.clone(), plugin_service.clone());
            app.manage(plugin_service);
            #[cfg(any(unix, windows))]
            finalize_pending_core_update_plan(&handle, &app_data_dir);

            // Create Browser Tab Manager
            let browser_tab_manager =
                Arc::new(browser_tab_manager::BrowserTabManager::new(handle.clone()));
            app.manage(browser_tab_manager);

            // Desktop renderer chat history lives outside tauri-plugin-store so
            // loading unrelated preferences never materializes full transcripts
            // in the WebView. The app-data path is mandatory for safe startup.
            let chat_history_root = app_data_dir.join("acp-chat-history");
            let chat_history_store = ChatHistoryStore::open_read_only(chat_history_root)
                .map_err(|error| format!("failed to open ACP chat history store: {error}"))?;
            log::info!(
                "[acp-history] store ready path={}",
                chat_history_store.root().display()
            );

            // ConversationRepository is the sole live history writer after bootstrap.
            // The legacy `acp-sessions` root was already inventoried/migrated synchronously and
            // is not opened as a live SessionPersistence store.
            app.manage(chat_history_store);
            if let Some(conversation_bootstrap) = conversation_bootstrap.as_ref() {
                app.manage(commands::HostHistoryStore::conversation(
                    Arc::clone(&conversation_bootstrap.persistence_adapter),
                    None,
                ));
            } else {
                app.manage(commands::HostHistoryStore::unavailable());
            }

            // CAP-5 / Story 5: open the host-owned workspace-manifests root
            // under `<app_data_dir>/workspace-manifests`. The desktop owns its
            // own root — NEVER shared with a standalone `se-server` on the
            // same machine (two processes on one JSONL store would corrupt
            // both). `None` degrades to fresh-only mode (the
            // `workspace_manifest_*` commands return `Ok(None)` / idempotent
            // success; the web routes follow suit).
            let workspace_manifests_root = app_data_dir.join("workspace-manifests");
            let workspace_manifest_service =
                match tauri::async_runtime::block_on(WorkspaceManifestService::open_read_only(
                    workspace_manifests_root.clone(),
                )) {
                    Ok(service) => {
                        log::info!(
                            "[workspace-manifest] host service ready path={}",
                            service.root().display()
                        );
                        Some(service)
                    }
                    Err(error) => {
                        // Degrade, don't crash: workspace manifests become
                        // fresh-only, the app must still boot.
                        log::error!(
                            "[workspace-manifest] host service unavailable path={} error={error}",
                            workspace_manifests_root.display()
                        );
                        None
                    }
                };
            app.manage(commands::HostWorkspaceManifestStore::new(
                workspace_manifest_service.clone(),
            ));

            // CAP-6 / Story 8: open the host-owned ACP catalog root under
            // `<app_data_dir>/acp-catalog`. The desktop owns its own root —
            // NEVER shared with a standalone `se-server` on the same
            // machine. The catalog embeds the trusted `agents.json` at build
            // time, optionally augments with the explicitly-approved CDN
            // registry snapshot, probes real runtime availability, and
            // computes the 5-state `SupportedAcpAgentStatus` per agent.
            // `None` degrades to `ACP_CATALOG_UNAVAILABLE` (the catalog
            // commands/routes return the error code; the app must still boot).
            let acp_catalog_root = handle
                .path()
                .app_data_dir()
                .map_err(|error| format!("failed to resolve app data directory: {error}"))?
                .join("acp-catalog");
            let acp_catalog_service =
                match tauri::async_runtime::block_on(
                    crate::acp::AcpCatalogService::open(acp_catalog_root.clone()),
                ) {
                    Ok(service) => {
                        log::info!(
                            "[acp-catalog] host service ready path={}",
                            service.root().display()
                        );
                        Some(service)
                    }
                    Err(error) => {
                        log::error!(
                            "[acp-catalog] host service unavailable path={} error={error}",
                            acp_catalog_root.display()
                        );
                        None
                    }
                };
            app.manage(commands::HostAcpCatalogStore::new(
                acp_catalog_service.clone(),
            ));

            // CAP-6 / Story 9: open the host-owned verified-atomic ACP install
            // root. The desktop owns its own root under
            // `<app_data_dir>/acp-registry-binaries` (NEVER shared with a
            // standalone `se-server` on the same machine). The install
            // service downloads + verifies (sha256) + extracts + atomically
            // activates ACP agent archives resolved from the catalog, records
            // an installed-agents manifest, and exposes `install_agent(agentId)`
            // across all three transports. `None` degrades to
            // `ACP_INSTALL_UNAVAILABLE`.
            let acp_install_root = handle
                .path()
                .app_data_dir()
                .map_err(|error| format!("failed to resolve app data directory: {error}"))?
                .join("acp-registry-binaries");
            crate::acp::npm_local::set_root(
                handle
                    .path()
                    .app_data_dir()
                    .map_err(|error| format!("failed to resolve app data directory: {error}"))?
                    .join("acp-npm-packages"),
            );
            let acp_install_service =
                match acp_catalog_service.as_ref().zip(Some(acp_install_root.clone())) {
                    Some((catalog, root)) => {
                        match tauri::async_runtime::block_on(
                            crate::acp::install::AcpInstallService::open(
                                root.clone(),
                                std::sync::Arc::clone(catalog),
                            ),
                        ) {
                            Ok(service) => {
                                log::info!(
                                    "[acp-install] host service ready path={}",
                                    service.root().display()
                                );
                                Some(service)
                            }
                            Err(error) => {
                                log::error!(
                                    "[acp-install] host service unavailable path={} error={error}",
                                    root.display()
                                );
                                None
                            }
                        }
                    }
                    None => {
                        log::warn!(
                            "[acp-install] host service unavailable (catalog store is None)"
                        );
                        None
                    }
                };
            app.manage(commands::HostAcpInstallStore::new(
                acp_install_service.clone(),
            ));

            // Filesystem watch is not ACP-owned; keep it available in both
            // in-process fallback and ACP Core desktop modes.
            app.manage(crate::fs_watcher::FsWatcherService::new());

            if acp_core_handle.is_none() {
                let conversation_bootstrap = conversation_bootstrap.expect(
                    "in-process ACP composition requires Conversation bootstrap",
                );
                // Create ACP Manager — spawns/owns ACP agent subprocesses.
                //
                // Desktop mode fans ACP events out to TWO sinks: `TauriEventSink`
                // (the renderer's `acp:*` events, byte-for-byte unchanged) and a
                // `WsRelaySink` (the shared-live web server's per-session event log
                // + subscriber set). `fan_out` serializes once and fans N, so adding
                // the second sink does not change the `TauriEventSink` payloads.
                // With host persistence attached, the relay additionally durables
                // every session-scoped event (the same seam the standalone server
                // uses) — transport-agnostic, so desktop-origin and browser-origin
                // sessions are persisted identically.
                //
                // The shared-live web server (`remote/host.rs`) pulls both
                // `Arc<AcpManager>` and `Arc<WsRelaySink>` as Tauri state and serves
                // the desktop's live sessions to a browser/phone over the LAN.
                let mut sinks: Vec<Arc<dyn crate::web::EventSink>> =
                    vec![Arc::new(TauriEventSink::new(handle.clone()))];
                let ws_relay = Arc::new(WsRelaySink::with_conversation_persistence(
                    4096,
                    Arc::clone(&conversation_bootstrap.persistence_adapter),
                    None,
                ));
                let relay_ordered = ws_relay
                    .ordered_conversation_persistence()
                    .ok_or_else(|| anyhow::anyhow!("desktop relay is missing ordered persistence"))?;
                if !relay_ordered.shares_authority(&conversation_bootstrap.ordered_persistence) {
                    return Err(anyhow::anyhow!(
                        "desktop relay did not retain the bootstrap ordering authority"
                    )
                    .into());
                }
                sinks.push(ws_relay.clone());
                let acp_manager = Arc::new(AcpManager::with_conversation_services(
                    sinks,
                    Arc::clone(&conversation_bootstrap.creation),
                    Arc::clone(&conversation_bootstrap.persistence_adapter),
                ));
                acp_manager.set_terminal_service(terminal_handle.clone());
                let acp_handle = crate::core::AcpServiceHandle::in_process(Arc::clone(&acp_manager));
                let lifecycle =
                    crate::conversation_host::lifecycle_from_terminal(
                        Arc::clone(&acp_manager),
                        terminal_handle.clone(),
                    )
                    .map_err(|error| error.to_string())?;
                let lifecycle = match crate::conversation::LifecycleOperationJournal::open(
                    &app_data_dir,
                ) {
                    Ok(journal) => lifecycle.with_journal(std::sync::Arc::new(journal)),
                    Err(error) => {
                        log::error!(
                            "[conversation-lifecycle] journal open failed path={} error={error}",
                            app_data_dir.display()
                        );
                        lifecycle
                    }
                };
                crate::conversation_host::attach(&conversation_bootstrap.application, lifecycle)
                    .map_err(|error| error.to_string())?;
                // Attach the server-side permission rendezvous so a phone can
                // respond to `acp:permission_request` over WS. The desktop renderer
                // still responds via the `acp_respond_permission` Tauri command
                // (direct `AcpManager::respond_permission`); the rendezvous's
                // at-most-one `take_permission` gate ensures whichever path responds
                // first wins.
                //
                // Capture the runtime handle explicitly (`tauri::async_runtime`)
                // rather than relying on `Handle::try_current()` — `setup` runs on
                // the main thread and is not guaranteed to be inside a tokio runtime
                // context, so capturing the handle here keeps `arm_timeout` reliable
                // when it runs later on the agent driver thread.
                let rendezvous = Arc::new(PermissionRendezvous::with_handle_and_policy(
                    Arc::clone(&acp_manager),
                    std::time::Duration::from_secs(60),
                    std::time::Duration::from_secs(15),
                    tauri::async_runtime::handle().inner().clone(),
                ));
                ws_relay.set_rendezvous(rendezvous);
                // Attach the server-side question rendezvous so a phone attached
                // to a desktop host can answer structured questions over WS too
                // (desktop renderer answers via the `acp_answer_question` Tauri
                // command; first-response-wins across both paths).
                let question_rendezvous = Arc::new(QuestionRendezvous::with_handle(
                    Arc::clone(&acp_manager),
                    std::time::Duration::from_secs(60),
                    tauri::async_runtime::handle().inner().clone(),
                ));
                ws_relay.set_question_rendezvous(question_rendezvous);
                let scheduled_task_root = app_data_dir.join("scheduled-tasks").join("v1");
                let scheduled_task_store = Arc::new(
                    crate::scheduled_tasks::ScheduledTaskStore::open_with_legacy_root(
                        scheduled_task_root.join("catalog"),
                        Some(scheduled_task_root.join("projects")),
                    )
                    .map_err(|error| format!("failed to open scheduled task store: {error}"))?,
                );
                let scheduled_task_executor = Arc::new(
                    crate::scheduled_tasks::AcpScheduledTaskExecutor::new(
                        Arc::clone(&acp_manager),
                        Arc::clone(&ws_relay),
                    ),
                );
                let scheduled_tasks = crate::scheduled_tasks::ScheduledTaskService::new(
                    scheduled_task_store,
                    scheduled_task_executor,
                );
                acp_manager.set_scheduled_tasks(&scheduled_tasks);
                // Cross-agent memory index. Host-private by construction: the state
                // root is Tauri's `app_data_dir()`, the same tree Termul's own
                // conversations live in, and never the user's project directory.
                let memory_index = Arc::new(crate::memory_index::service::MemoryIndexService::new(app_data_dir.clone()));
                acp_manager.set_memory_index(&memory_index);
                log::info!(
                    "[memory-index] boundary=service_ready host=desktop state_root={}",
                    memory_index.state_root().display()
                );
                app.manage(Arc::clone(&memory_index));

                // Sessions created here reach the standalone MCP gateway
                // through the settings file, reread per session.
                if let Some(root) = crate::mcp_core::config_root() {
                    for source in [se_mcp_bridge::Source::Internal, se_mcp_bridge::Source::Aggregator] {
                        acp_manager.use_mcp_gateway_file(source, crate::mcp_core::gateway_settings_path(&root, source));
                    }
                }

                scheduled_tasks.start_on(tauri::async_runtime::handle().inner());
                log::info!(
                    "[scheduled-task] boundary=service_started host=desktop root={}",
                    scheduled_tasks.store().root().display()
                );
                app.manage(Arc::clone(&scheduled_tasks));
                app.manage(acp_handle);
                app.manage(acp_manager);
                app.manage(Option::<Arc<WsRelaySink>>::Some(ws_relay.clone()));
                app.manage(ws_relay);
                app.manage(commands::HostConversationStore(Some(Arc::clone(
                    &conversation_bootstrap.application,
                ))));
                quick_terminal_migration::spawn_startup_migration(
                    handle.clone(),
                    Arc::new(quick_terminal_migration::LocalConversations(Arc::clone(
                        &conversation_bootstrap.application,
                    ))),
                    terminal_handle.clone(),
                );
                app.manage(commands::HostConversationCreation(Some(Arc::clone(
                    &conversation_bootstrap.creation,
                ))));
                app.manage(crate::scheduled_tasks::commands::HostScheduledTasks(Some(
                    Arc::clone(&scheduled_tasks),
                )));
                app.manage(crate::memory_index::commands::HostMemoryIndex(Some(
                    Arc::clone(&memory_index),
                )));
            } else if let Some(acp_core_handle) = acp_core_handle {
                app.manage(acp_core_handle.clone());
                app.manage(Option::<Arc<crate::conversation::SessionWorkspaceService>>::Some(
                    Arc::clone(&conversation_bootstrap.as_ref().expect("read-only bootstrap").workspace),
                ));
                app.manage(commands::HostConversationStore(Some(Arc::clone(
                    &conversation_bootstrap.as_ref().expect("read-only bootstrap").application,
                ))));
                app.manage(commands::HostConversationCreation(None));
                app.manage(crate::scheduled_tasks::commands::HostScheduledTasks(None));
                let memory_index = Arc::new(
                    crate::memory_index::service::MemoryIndexService::new(app_data_dir.clone()),
                );
                app.manage(crate::memory_index::commands::HostMemoryIndex(Some(
                    memory_index,
                )));
                // One shared live-only relay per GUI process, fed from the ACP
                // Core event stream. Every GUI consumer (project broadcast,
                // history refresh, shared-live subscribers) sees the same fan-out
                // instead of each caller minting a divergent relay.
                let live_relay = Arc::new(WsRelaySink::new());
                app.manage(Option::<Arc<WsRelaySink>>::Some(Arc::clone(&live_relay)));
                #[cfg(unix)]
                {
                    let start_handle = handle.clone();
                    let start_terminal = terminal_handle.clone();
                    let start_data_dir = app_data_dir.clone();
                    acp_core_handle.set_core_launcher(Arc::new(move || {
                        let app_handle = start_handle.clone();
                        let relay = Arc::clone(&live_relay);
                        let terminal_handle = start_terminal.clone();
                        let app_data_dir = start_data_dir.clone();
                        Box::pin(async move {
                            let client = tokio::task::spawn_blocking(move || {
                                launch_desktop_acp_core(&app_data_dir)
                            })
                            .await
                            .map_err(|error| {
                                crate::core::CoreError::InvalidRequest(format!(
                                    "acp core launcher join failed: {error}"
                                ))
                            })??;
                            let client = Arc::new(client);
                            note_component_reconciled(&app_handle, "acpCore");
                            let mut events = client.subscribe_events();
                            let emitter =
                                crate::web::sink::CoalescingTauriEmitter::new(app_handle.clone());
                            tauri::async_runtime::spawn(async move {
                                loop {
                                    match events.recv().await {
                                        Ok(envelope) => {
                                            emitter
                                                .emit_event(&envelope.type_, envelope.data.clone());
                                        }
                                        Err(tokio::sync::broadcast::error::RecvError::Lagged(
                                            _,
                                        )) => continue,
                                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                            break
                                        }
                                    }
                                }
                            });
                            quick_terminal_migration::spawn_startup_migration(
                                app_handle.clone(),
                                Arc::new(quick_terminal_migration::AcpCoreConversations(
                                    Arc::clone(&client),
                                )),
                                terminal_handle,
                            );
                            crate::core::web_host::CoreRelayHost::start(
                                Arc::clone(&client),
                                Arc::clone(&relay),
                            );
                            log::info!(
                                target: "se_manager::core",
                                "operation=desktop_acp_core stable_code=READY"
                            );
                            Ok(client)
                        })
                    }));
                }
                #[cfg(not(unix))]
                {
                    let _ = &live_relay;
                }
                log::info!(
                    target: "se_manager::core",
                    "[desktop-exit-independent] acp core owns conversation writer stable_code=CORE_OWNED"
                );
            }

            #[cfg(any(unix, windows))]
            supervise_desktop_cores(handle.clone(), app_data_dir.clone());

            // In-memory project registry (Epic-4 bridge) — renderer-fed via
            // `remote_sync_projects`; the source for `GET /projects` +
            // `switch_project` cwd resolution on the shared-live web server.
            // Lives only while the server runs; cleared on `remote_server_stop`.
            let project_registry = Arc::new(ProjectRegistry::new());
            let skills_hub = Arc::new(
                crate::skills::service::SkillsHubService::from_host(
                    app_data_dir.clone(),
                    Arc::clone(&project_registry),
                )
                .map_err(|error| error.into_string())?,
            );
            log::info!(
                target: "se_manager::skills",
                "operation=skills_hub_ready host=desktop root={}",
                skills_hub.root().path().display()
            );
            app.manage(Arc::clone(&skills_hub));
            {
                let service = Arc::clone(&skills_hub);
                let app_handle = handle.clone();
                let _ = std::thread::Builder::new()
                    .name("skills-hub-watcher".into())
                    .spawn(move || {
                        crate::skills::service::SkillsHubService::run_watch_loop(
                            service,
                            move |event| {
                                let _ = app_handle.emit(&event.kind, &event);
                            },
                        );
                    });
            }
            app.manage(Arc::clone(&project_registry));
            commands::register_hook_owner_resolver(app.state::<core::TerminalServiceHandle>().inner().clone());
            if let (Some(repository), Some(manifest)) = (&identity_gc_repository, &workspace_manifest_service) {
                cli_session::identity_gc::register(cli_session::identity_gc::GcContext {
                    repository: Arc::clone(repository),
                    manifest_root: manifest.root().to_path_buf(),
                    layout_file: app_data_dir.join("termul-data.json"),
                    terminal: app.state::<core::TerminalServiceHandle>().inner().clone(),
                });
            }
            if agent_hooks::start().is_err() {
                log::error!(target: "se_manager::agent_hooks", "operation=agent_hook_receiver kind=start_failed count=1");
            }
            let hook_handle = handle.clone();
            let hook_projects = Arc::clone(&project_registry);
            agent_hooks::state::subscribe(Arc::new(move |response| {
                use tauri::Emitter;
                let response = agent_hooks::state::filter_response(response, &|project| hook_projects.find_path(project).is_some());
                let empty = match &response {
                    agent_hooks::contract::HookStateSyncResponse::Snapshot { states, tombstones, .. } |
                    agent_hooks::contract::HookStateSyncResponse::Delta { states, tombstones, .. } => states.is_empty() && tombstones.is_empty(),
                };
                if !empty { let _ = hook_handle.emit("agent-hooks-state", response); }
            }));

            // The two MCP sources have independent settings, credentials and
            // lifecycles. They keep serving agents after the window closes.
            if let (Some(root), Ok(executable), Ok(profile_root)) = (
                crate::mcp_core::config_root(),
                std::env::current_exe(),
                handle.path().app_data_dir(),
            ) {
                let log_dir = handle.path().app_log_dir().ok();
                let services = Arc::new(crate::mcp_core::service::McpServices::new(
                    root,
                    executable,
                    profile_root,
                    log_dir,
                ));
                app.manage(Arc::clone(&services));
                tauri::async_runtime::spawn(async move {
                    for source in [se_mcp_bridge::Source::Internal, se_mcp_bridge::Source::Aggregator] {
                        if services.ensure_running(source).await.is_err() {
                            log::warn!(
                                target: "se_manager::mcp_core::service",
                                "operation=mcp_service_ensure source={} stable_code=MCP_SERVICE_START_FAILED",
                                source.as_str()
                            );
                        }
                    }
                });
            }

            // Create SSH Manager
            let ssh_manager = Arc::new(ssh::SSHManager::new(handle.clone()));
            app.manage(Arc::clone(&ssh_manager));
            {
                use crate::mcp_core::{host_adapters::{DesktopProfiles, HostCredentials}, host_bridge::{HostBridge, descriptor_path}, host_policy::HostPolicyStore, host_service::HostCapabilityService};
                let profiles = Arc::new(DesktopProfiles(ssh_manager));
                let credentials = Arc::new(HostCredentials::new(
                    Some(crate::credentials::backend()),
                    crate::brand::canonical().keychain_ssh_service.into(),
                    crate::brand::LEGACY.keychain_ssh_service.into(),
                ));
                match HostPolicyStore::open(app_data_dir.join("mcp-host-policy.json")) {
                    Ok(policy) => {
                        match crate::mcp_core::host_adapters::production_host_ssh(profiles.clone(), credentials, &app_data_dir) {
                        Ok(ssh) => {
                        let ssh = Arc::new(ssh);
                        let capabilities = Arc::new(HostCapabilityService::new(Arc::new(policy), profiles, project_registry.clone(), ssh, "desktop").with_workspace_actions(Arc::new(DesktopWorkspaceActions { app: handle.clone(), registry: project_registry.clone() })));
                        app.manage(capabilities.clone());
                        if let Some(root) = crate::mcp_core::config_root() {
                            let path = descriptor_path(&crate::mcp_core::gateway_settings_path(&root, se_mcp_bridge::Source::Internal));
                            let bridge_handle = handle.clone();
                            tauri::async_runtime::spawn(async move {
                                match HostBridge::bind(capabilities).await {
                                    Ok(bridge) if bridge.endpoint.publish(&path).is_ok() => { bridge_handle.manage(bridge); }
                                    _ => log::error!(target: "se_manager::mcp_core::host", "operation=host_bridge_start stable_code=HOST_BRIDGE_UNAVAILABLE"),
                                }
                            });
                        }
                        }
                        Err(_) => log::error!(target: "se_manager::mcp_core::host", "operation=host_jobs_load stable_code=JOB_STORE_UNAVAILABLE"),
                        }
                    }
                    Err(_) => log::error!(target: "se_manager::mcp_core::host", "operation=host_access_load stable_code=POLICY_UNAVAILABLE"),
                }
            }

            // Create Migration Manager
            let migration_manager = Arc::new(MigrationManager::new(handle.clone()));
            app.manage(migration_manager.clone());

            // Pairing bearers persist in remote-tunnel/secrets.json while
            // wanted. Start adopts that generation; launch does not touch
            // the OS keyring.
            let tunnel_store = Arc::new(remote::TunnelConfigStore::new(app_data_dir.clone()));
            let desktop_events_app = app.handle().clone();
            let desktop_service = remote::desktop::DesktopService::initialize(
                Arc::clone(&tunnel_store),
                move |state| {
                    let _ = desktop_events_app.emit(remote::desktop::STATE_EVENT, state);
                },
            )
            .map_err(std::io::Error::other)?;
            #[cfg(desktop)]
            match app
                .handle()
                .plugin(tauri_plugin_global_shortcut::Builder::new().build())
            {
                Ok(()) => desktop_service.install_emergency_shortcut(app.handle().clone()),
                Err(error) => log::warn!(target: "se_manager::remote::desktop",
                    "operation=desktop_emergency_shortcut_init stable_code=SHORTCUT_FAILED error={error}; app-local emergency stop remains available"),
            }
            app.manage(desktop_service);
            let remote_authority = Arc::new(provision_desktop_remote_authority()?);
            remote_authority.configure_device_store(
                app_data_dir.join("remote-tunnel").join("devices.json"),
            )?;
            app.manage(Arc::clone(&remote_authority));
            // Revision-only notifications never expose device credentials.
            let mut device_changes = remote_authority.subscribe_devices();
            let device_events_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                while device_changes.changed().await.is_ok() {
                    let revision = *device_changes.borrow_and_update();
                    let _ = device_events_app.emit("remote:devices-changed", serde_json::json!({ "revision": revision }));
                }
            });

            // The shared-live host receives the exact same authority instance
            // managed above and threads it into the HTTP/ACP WebSocket router.
            let remote_state = Arc::new(
                RemoteServerState::with_desktop_authority(remote_authority)
                    .with_pairing_store(Arc::clone(&tunnel_store)),
            );
            app.manage(remote_state);
            app.manage(tunnel_store);
            app.manage(Arc::new(remote::RemoteAccessIntentStore::new(app_data_dir)));

            // Register default migrations
            register_default_migrations(migration_manager.as_ref());

            let migration_result = migration_manager.run_migrations();
            let mut migration_failures = Vec::new();

            if !migration_result.success {
                migration_failures.push(
                    migration_result
                        .error
                        .clone()
                        .unwrap_or_else(|| "unknown migration error".to_string()),
                );
            }

            if let Some(results) = migration_result.data.as_ref() {
                for result in results.iter().filter(|result| !result.success) {
                    migration_failures.push(format!(
                        "Migration {} failed: {}",
                        result.version,
                        result.error.as_deref().unwrap_or("unknown migration error")
                    ));
                }

                if migration_failures.is_empty() && !results.is_empty() {
                    log::info!(
                        "Completed {} data migration(s) during startup",
                        results.len()
                    );
                }
            }

            if !migration_failures.is_empty() {
                let failure_message = format!(
                    "Data migration startup failed:\n{}",
                    migration_failures.join("\n")
                );

                let _ = app.emit("startup-migration-failed", failure_message.clone());
                log::error!("{}", failure_message);

                return Err(anyhow::anyhow!(failure_message).into());
            }

            // ── System Tray Icon ────────────────────────────────────────────
            // Buat tray icon dengan menu klik kanan seperti Telegram.
            // Klik icon → show/focus window.
            // Close button (X) → minimize ke tray, bukan quit.
            #[cfg(desktop)]
            {
                use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

                let tray_menu = build_tray_menu(&handle)?;

                let _tray = TrayIconBuilder::with_id(TRAY_ID)
                    .tooltip("Se Manager")
                    .icon(app.default_window_icon().cloned().unwrap())
                    .menu(&tray_menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event({
                        let app_handle = handle.clone();
                        move |_tray, event| match event.id().as_ref() {
                            id if id == TRAY_MENU_SHOW => {
                                if let Some(window) = app_handle.get_webview_window("main") {
                                    let _ = window.show();
                                    let _ = window.unminimize();
                                    let _ = window.set_focus();
                                }
                            }
                            id if id == TRAY_MENU_QUIT => {
                                // Let the renderer run the existing dirty-file
                                // prompt and persistence flush before it destroys
                                // the window. Direct app.exit(0) would bypass it.
                                request_renderer_quit(&app_handle, false);
                            }
                            #[cfg(unix)]
                            id if id == TRAY_MENU_QUIT_END_SESSIONS => {
                                request_renderer_quit(&app_handle, true);
                            }
                            _ => {}
                        }
                    })
                    .on_tray_icon_event({
                        let app_handle = handle.clone();
                        move |_tray, event| {
                            if let TrayIconEvent::Click {
                                button: MouseButton::Left,
                                button_state: MouseButtonState::Up,
                                ..
                            } = event
                            {
                                if let Some(window) = app_handle.get_webview_window("main") {
                                    let _ = window.show();
                                    let _ = window.unminimize();
                                    let _ = window.set_focus();
                                }
                            }
                        }
                    })
                    .build(app)?;

            }
            // ── End Tray ────────────────────────────────────────────────────

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            remote::desktop::get_remote_desktop_settings,
            remote::desktop::set_remote_desktop_settings,
            remote::desktop::remote_desktop_emergency_stop,
            // Quit mode for "Quit and End All Terminals"
            set_quit_ends_core_sessions,
            // Graceful GUI restart (update install, "Restart GUI")
            restart_app,
            // Shell detection commands
            detect_shells,
            get_default_shell,
            get_home_directory,
            file_preview::read_image_preview,
            preview_protocol::open_file_in_browser,
            suspend_app_menu,
            restore_app_menu,
            set_native_ui_language,
            reveal_log_dir_command,
            set_log_retention_days,
            export_log_file_command,
            copy_log_contents_command,
            export_log_to_default_command,
            // macOS privacy (TCC) settings panel
            macos_permissions_report_command,
            macos_open_privacy_pane_command,
            // Updater: running component build identities
            component_runtime_identities,
            core_runtime_status,
            restart_core,
            plugin_commands::plugin_web_open,
            plugin_commands::plugin_web_close,
            plugin_commands::plugin_web_read,
            plugin_commands::plugin_web_request,
            plugin_commands::plugin_process_list,
            plugin_commands::plugin_process_logs,
            plugin_commands::plugin_process_control,
            plugin_commands::plugin_list,
            plugin_commands::plugin_install,
            plugin_commands::plugin_set_enabled,
            plugin_commands::plugin_reload,
            plugin_commands::plugin_uninstall,
            plugin_commands::plugin_get_view,
            plugin_commands::plugin_dispatch_action,
            plugin_commands::plugin_execute_command,
            plugin_commands::plugin_get_config,
            plugin_commands::plugin_set_config,
            plugin_commands::plugin_publish_host_context,
            plugin_commands::plugin_heartbeat_host_context,
            plugin_commands::plugin_get_host_ui,
            plugin_commands::plugin_dismiss_host_ui,
            plugin_commands::plugin_execute_contribution,
            plugin_commands::plugin_window_open_floating,
            plugin_commands::plugin_window_close_floating,
            plugin_commands::plugin_window_focus_main,
            plugin_commands::plugin_window_set_ignore_cursor_events,
            plugin_commands::plugin_window_start_dragging,
            plugin_commands::plugin_window_get_position,
            plugin_commands::plugin_window_get_cursor,
            plugin_commands::plugin_window_set_position,
            plugin_commands::plugin_window_set_bounds,
            plugin_commands::plugin_window_set_hit_rects,
            plugin_commands::plugin_window_popup_menu,
            plugin_capability_gateway::plugin_host_capabilities,
            plugin_capability_gateway::plugin_host_invoke,
            plugin_capability_gateway::plugin_host_authorize_renderer_op,
            plugin_capability_gateway::plugin_host_confirm_capability,
            plugin_capability_gateway::plugin_host_subscribe_events,
            plugin_capability_gateway::plugin_host_poll_events,
            // Restart-required Conversation migration maintenance
            commands::conversation_migration_control,
            // Terminal commands
            commands::terminal_spawn,
            commands::terminal_resume,
            commands::terminal_list,
            commands::terminal_attach,
            commands::terminal_screen_status,
            commands::terminal_input_modes,
            commands::terminal_screen_read,
            commands::terminal_watch,
            commands::terminal_rotate_claim,
            commands::terminal_revoke_claim,
            commands::terminal_write,
            commands::terminal_resize,
            commands::terminal_set_display_mode,
            commands::terminal_close_view,
            commands::terminal_terminate,
            commands::terminal_kill,
            commands::terminal_get_cwd,
            commands::terminal_get_git_branch,
            commands::terminal_get_git_status,
            commands::terminal_get_exit_code,
            commands::terminal_update_orphan_detection,
            commands::terminal_add_renderer_ref,
            commands::terminal_remove_renderer_ref,
            commands::terminal_set_protected,
            commands::terminal_set_visibility,
            // Agent registry (ADR-004.6: identity/discovery, opt-in, read-only)
            commands::agent_registry_fetch,
            // Browser tab commands
            commands::browser_tab_create,
            commands::browser_tab_navigate,
            commands::browser_tab_resize,
            commands::browser_tab_show,
            commands::browser_tab_hide,
            commands::browser_tab_destroy,
            commands::browser_tab_go_back,
            commands::browser_tab_go_forward,
            commands::browser_tab_reload,
            commands::browser_tab_open_devtools,
            commands::browser_tab_inject_annotation,
            commands::browser_tab_remove_annotation_overlay,
            commands::browser_tab_inject_annotation_markers,
            commands::browser_tab_update_annotation_marker_selection,
            // Browser tab URL sync commands (called by injected JS)
            commands::browser_tab_report_url,
            commands::browser_tab_report_loaded,
            commands::browser_tab_report_region_captured,
            commands::browser_tab_report_element_captured,
            commands::browser_tab_report_title,
            commands::browser_tab_report_annotation_marker_clicked,
            // Worktree commands
            commands::worktree_list,
            commands::worktree_create,
            commands::worktree_remove,
            commands::worktree_branches,
            commands::worktree_check_dirty,
            commands::worktree_remove_all_managed,
            commands::worktree_parse_gitignore,
            commands::worktree_create_symlinks,
            commands::worktree_ensure_symlinks,
            commands::worktree_archive,
            commands::worktree_restore,
            commands::worktree_merge_preview,
            commands::worktree_merge_execute,
            // Worktree-isolated agent chat (CAP-2 base resolution + CAP-5 include carry-over)
            commands::worktree_resolve_base_branch,
            commands::worktree_copy_include_files,
            // Filesystem/search commands
            commands::search_get_rg_info,
            commands::search_content,
            commands::search_content_stream,
            commands::search_content_cancel,
            commands::search_file_names_stream,
            commands::search_file_names_cancel,
            // Attachment binary reads (brokered; fs:allow-read-file is not granted)
            commands::read_attachment_bytes,
            // SSH commands
            commands::ssh_list_profiles,
            commands::ssh_save_profile,
            commands::ssh_delete_profile,
            commands::ssh_import_config,
            commands::ssh_connect,
            commands::ssh_disconnect,
            commands::ssh_get_connections,
            commands::ssh_port_forward_start,
            commands::ssh_port_forward_stop,
            commands::sftp_list_dir,
            commands::sftp_download,
            commands::sftp_upload,
            commands::sftp_delete,
            commands::sftp_mkdir,
            commands::sftp_rename,
            // SSH askpass helper
            commands::ssh_create_askpass,
            // SFTP file operations
            commands::sftp_read_file,
            commands::sftp_write_file,
            commands::sftp_create_file,
            // Data migration commands
            commands::data_migration_get_version,
            commands::data_migration_get_history,
            commands::data_migration_run_migrations,
            commands::data_migration_get_schema_info,
            commands::data_migration_get_registered,
            commands::data_migration_rollback,
            // Git commands
            commands::git_get_status,
            commands::git_get_diff,
            commands::git_stage,
            commands::git_unstage,
            commands::git_stage_hunk,
            commands::git_unstage_hunk,
            commands::git_discard,
            commands::git_get_log,
            commands::git_commit,
            commands::git_push,
            commands::git_get_commit_context,
            commands::git_init,
            commands::git_add_ignore_rules,
            git_clone::git_clone,
            git_clone::git_clone_cancel,
            commands::git_checkout_branch,
            commands::git_create_branch,
            commands::git_stash_save,
            commands::git_stash_list,
            commands::git_stash_apply,
            commands::git_stash_pop,
            commands::git_stash_drop,
            commands::git_branch_list,
            commands::git_branch_switch,
            commands::git_branch_create,
            // Secure storage commands
            secure_storage::secure_storage_set,
            secure_storage::secure_storage_get,
            secure_storage::secure_storage_delete,
            // ACP (Agent Client Protocol) commands — ADR-003 P0
            acp::commands::acp_spawn_agent,
            acp::commands::acp_kill_agent,
            acp::commands::acp_list_agents,
            acp::commands::acp_set_permission_policy,
            acp::commands::acp_new_session,
            acp::commands::acp_load_session,
            acp::commands::acp_resume_session,
            acp::commands::acp_close_session,
            acp::commands::acp_dispose_ephemeral_session,
            acp::commands::acp_list_sessions,
            acp::commands::acp_register_discovered_session,
            acp::commands::acp_send_prompt,
            acp::commands::acp_cancel_prompt,
            acp::commands::acp_set_config_option,
            acp::commands::acp_set_mode,
            acp::commands::acp_set_model,
            acp::commands::acp_respond_permission,
            acp::commands::acp_answer_question,
            acp::commands::acp_authenticate,
            acp::commands::acp_probe_runtime,
            acp::commands::acp_set_turn_timeout,
            acp::commands::acp_set_turn_idle_timeout,
            acp::commands::acp_set_session_new_timeout,
            acp::commands::acp_set_session_reopen_timeout,
            acp::commands::acp_set_first_prompt_warmup_timeout,
            acp::commands::acp_set_prefer_local_npm_install,
            acp::commands::acp_probe_mcp_server,
            // CAP-6 / Story 8: ACP catalog (host-owned resolution).
            acp::commands::acp_list_catalog,
            acp::commands::acp_set_catalog_opt_in,
            // CAP-6 / Story 9: ACP install (host-owned verified-atomic install).
            acp::commands::acp_install_agent,
            acp_registry_snapshot::acp_fetch_registry_snapshot,
            acp_binary_install::acp_install_registry_binary,
            // Desktop updater: channel manifest fetch (CSP/CORS-free server-side
            // reqwest for the insider/nightly paths).
            updater_api::updater_fetch_channel_manifest,
            updater_api::updater_download,
            updater_api::updater_install,
            // Agent Skills (Zed-compatible SKILL.md packages)
            skills::commands::list_agent_skills_cmd,
            skills::commands::read_agent_skill_cmd,
            skills::commands::skills_status_cmd,
            skills::commands::skills_refresh_cmd,
            skills::commands::skills_sync_cmd,
            skills::commands::skills_install_cmd,
            skills::commands::skills_preview_cmd,
            skills::commands::skills_operation_status_cmd,
            skills::commands::skills_cancel_operation_cmd,
            skills::commands::skills_install_preview_cmd,
            skills::commands::skills_project_cmd,
            skills::commands::skills_repair_cmd,
            // Host-level AI scheduled tasks
            scheduled_tasks::commands::scheduled_task_preview,
            scheduled_tasks::commands::scheduled_task_list,
            scheduled_tasks::commands::scheduled_task_get,
            scheduled_tasks::commands::scheduled_task_draft_create,
            scheduled_tasks::commands::scheduled_task_draft_update,
            scheduled_tasks::commands::scheduled_task_activate,
            scheduled_tasks::commands::scheduled_task_pause,
            scheduled_tasks::commands::scheduled_task_resume,
            scheduled_tasks::commands::scheduled_task_delete,
            scheduled_tasks::commands::scheduled_task_run_now,
            scheduled_tasks::commands::scheduled_task_retry_run,
            scheduled_tasks::commands::scheduled_task_list_runs,
            scheduled_tasks::commands::scheduled_task_list_audit,
            cli_session::commands::list_cli_sessions_cmd,
            cli_session::commands::resolve_cli_sessions_cmd,
            agent_chat::commands::agent_chat_snapshot,
            agent_chat::commands::agent_chat_send,
            agent_chat::commands::agent_chat_control,
            agent_hooks::commands::agent_hooks_status_cmd,
            agent_hooks::commands::agent_hooks_reload_cmd,
            agent_hooks::commands::agent_hooks_probe_cmd,
            agent_hooks::commands::agent_hooks_preview_cmd,
            agent_hooks::commands::agent_hooks_confirm_cmd,
            agent_hooks::commands::agent_hooks_install_cmd,
            agent_hooks::commands::agent_hooks_uninstall_cmd,
            agent_hooks::commands::agent_hooks_open_folder_cmd,
            agent_hooks::commands::agent_hooks_state_cmd,
            agent_hooks::commands::agent_hooks_resume_plan_cmd,
            agent_hooks::commands::agent_hooks_resume_spawn_cmd,
            cli_session::commands::detect_live_agent_sessions_cmd,
            memory_index::commands::memory_index_build_cmd,
            memory_index::commands::memory_index_status_cmd,
            memory_index::commands::memory_index_search_cmd,
            memory_index::commands::memory_index_sessions_cmd,
            memory_index::commands::memory_index_session_cmd,
            // Remote server commands
            commands::remote_server_start,
            commands::remote_server_stop,
            commands::remote_server_status,
            commands::remote_access_intent_get,
            commands::remote_access_intent_set,
            commands::remote_server_rotate_credential,
            web::devices_api::remote_devices_list,
            web::devices_api::remote_pairing_code,
            web::devices_api::remote_device_rename,
            web::devices_api::remote_device_set_permissions,
            web::devices_api::remote_device_grant_all,
            web::devices_api::remote_device_disconnect,
            web::devices_api::remote_device_revoke,
            web::devices_api::remote_devices_disconnect_all,
            web::devices_api::remote_devices_audit,
            remote::tunnel::commands::tunnel_config_get,
            remote::tunnel::commands::tunnel_config_set,
            remote::tunnel::commands::tunnel_ssh_config_hosts,
            remote::tunnel::commands::se_relay_deploy,
            remote::tunnel::commands::se_relay_probe,
            commands::remote_sync_projects,
            commands::list_editor_workspaces,
            commands::parse_code_workspace_file,
            commands::set_host_default_project,
            commands::remote_sync_chat_history,
            commands::remote_sync_mcp_registry,
            commands::remote_load_mcp_registry,
            commands::mcp_host_access_get,
            commands::mcp_host_access_put,
            commands::mcp_host_access_preview,
            commands::mcp_host_call,
            commands::mcp_get_config,
            commands::mcp_put_config,
            commands::mcp_get_status,
            commands::mcp_get_runtime_status,
            commands::mcp_service_start,
            commands::mcp_service_restart,
            commands::mcp_service_set_port,
            commands::mcp_service_server_tools,
            commands::mcp_service_servers,
            commands::mcp_connection_info,
            commands::mcp_clients_detect,
            commands::mcp_client_sync,
            commands::mcp_client_unsync,
            keybinding_schemes::keybinding_schemes_load,
            commands::mcp_descriptions_get,
            commands::mcp_descriptions_put,
            commands::mcp_describe_servers,
            commands::mcp_describe_settings_get,
            commands::mcp_describe_settings_put,
            commands::ai_channels_get,
            commands::ai_channels_put,
            commands::ai_channel_set_key,
            commands::ai_channel_models,
            commands::ai_channel_test,
            commands::begin_mcp_oauth,
            commands::complete_mcp_oauth,
            commands::cancel_mcp_oauth,
            commands::get_mcp_oauth_status,
            fs_watcher::fs_watcher_subscribe,
            fs_watcher::fs_watcher_set_roots,
            // OS "open with" hand-off + precise path resolution
            commands::take_pending_external_files,
            commands::fs_resolve_existing_paths,
            fs_copy::fs_copy_entries,
            file_pasteboard::pasteboard_write_file_paths,
            file_pasteboard::pasteboard_read_file_paths,
            file_pasteboard::drag_pasteboard_file_paths,
            // Desktop ACP renderer-history storage
            commands::acp_history_list,
            commands::acp_history_get,
            commands::acp_history_get_page,
            commands::acp_history_save,
            commands::acp_history_delete,
            commands::acp_history_flush,
            commands::acp_history_mark_legacy_import_complete,
            commands::acp_history_list_legacy,
            commands::acp_history_get_legacy,
            // Frontend error forwarding (issue #244)
            commands::log_frontend_error,
            // Shared Conversation application service
            commands::conversation_host_status,
            commands::conversation_list,
            commands::conversation_get,
            commands::conversation_get_binding,
            commands::conversation_rename,
            commands::conversation_open,
            quick_terminal_commands::quick_terminal_list,
            quick_terminal_commands::quick_terminal_create,
            quick_terminal_commands::quick_terminal_open,
            quick_terminal_commands::quick_terminal_rename,
            quick_terminal_commands::quick_terminal_delete,
            quick_terminal_commands::quick_terminal_close,
            quick_terminal_commands::quick_terminal_create_terminal,
            quick_terminal_commands::quick_terminal_close_terminal,
            commands::conversation_resolve_legacy_id,
            commands::conversation_attach_project,
            commands::conversation_detach_project,
            commands::conversation_update_execution_target,
            // Per-Conversation SessionWorkspace (Conversation stage 5)
            commands::session_workspace_get,
            commands::session_workspace_write,
            commands::conversation_recovery_resolve,
            // Explicit Conversation Chat/ACP lifecycle
            commands::conversation_detach_binding,
            commands::conversation_rebind_detached_binding,
            commands::conversation_suspend_binding,
            commands::conversation_replace_binding,
            commands::conversation_delete,
            // Pre-rename brand data: the read-only probe, the journal read, and
            // the merge the user starts from the banner or the settings panel.
            // The two reads are safe to call at any time; the merge is never
            // triggered automatically.
            migration_detect::detect_legacy_brand_data,
            migration_run::brand_migration_last_run,
            migration_run::run_brand_migration,
            // macOS WebView storage handoff across the identifier rename (M-05)
            webview_storage_handoff::webview_storage_handoff_capture,
            webview_storage_handoff::webview_storage_handoff_pending,
            webview_storage_handoff::webview_storage_handoff_mark_consumed,
            // Workspace manifest (legacy read-only compatibility)
            commands::workspace_manifest_get,
            commands::workspace_manifest_write,
            commands::workspace_manifest_delete,
            // Agent Hooks permission-answered immediate inference (P0-1)
            agent_hooks::commands::agent_hooks_infer_permission_answered_cmd,
            // Worktree Ops Suite, Usage, Multi-Account, Doctor, GitHub, Global Memory & System Hotkeys
            worktree_ops_commands::worktree_ports_scan,
            worktree_ops_commands::worktree_ports_kill,
            worktree_ops_commands::worktree_ports_probe,
            worktree_ops_commands::worktree_config_load,
            worktree_ops_commands::worktree_config_trust,
            worktree_ops_commands::worktree_config_revoke,
            worktree_ops_commands::worktree_config_env,
            worktree_ops_commands::worktree_cleanup_scan,
            worktree_ops_commands::worktree_cleanup_execute,
            worktree_ops_commands::usage_scan,
            worktree_ops_commands::agent_accounts_list,
            worktree_ops_commands::agent_accounts_add,
            worktree_ops_commands::agent_accounts_remove,
            worktree_ops_commands::agent_accounts_set_active,
            worktree_ops_commands::agent_accounts_mark_rate_limited,
            worktree_ops_commands::agent_accounts_rotate,
            worktree_ops_commands::doctor_run,
            worktree_ops_commands::github_status,
            worktree_ops_commands::github_parse_url,
            worktree_ops_commands::github_work_item,
            worktree_ops_commands::github_pr_status,
            worktree_ops_commands::github_auto_merge,
            worktree_ops_commands::memory_global_search,
            worktree_ops_commands::system_hotkeys_scan,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        // A destroyed main window ends the session; never leave a floating pet
        // window orphaned on the desktop.
        if let RunEvent::WindowEvent { label, event, .. } = &event {
            if label == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                plugin_commands::close_floating_on_main_destroyed(app_handle);
            }
        }

        // macOS/iOS hand "Open With" documents to the running app as Apple
        // Events, which surface here and never as argv. Windows/Linux deliver
        // the same files through argv (cold start) or the single-instance
        // callback. The variant does not exist on other platforms.
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
        if let RunEvent::Opened { urls } = &event {
            let paths: Vec<std::path::PathBuf> = urls
                .iter()
                .filter(|url| url.scheme() == "file")
                .filter_map(|url| url.to_file_path().ok())
                .collect();
            if !paths.is_empty() {
                external_open::dispatch_paths(app_handle, paths);
            }
        }

        // `ExitRequested` is emitted by tauri-runtime-wry in exactly two places:
        // when the LAST window is Destroyed, and when `AppHandle::exit()` is
        // called. macOS Cmd+Q takes neither path — `applicationWillTerminate`
        // drives `AppState::exit()` -> `Event::LoopDestroyed` -> `RunEvent::Exit`
        // — so the graceful handler below never ran on a normal quit and every
        // PTY was left orphaned. `Exit` cannot be prevented and the loop is
        // already gone, so this is a bounded, best-effort reap: kill the child
        // processes, skip the durable-persistence stages that need real async
        // time. When the graceful path did run, `CLEANUP_DONE` short-circuits it.
        if matches!(event, RunEvent::Exit) {
            crate::remote::desktop::DesktopService::stop_host_media();
            // Last reading before the process goes away. Cheap (one sample) and
            // non-blocking, so it fits inside the bounded exit reap.
            #[cfg(target_os = "macos")]
            crate::webview_memory::record_exit();
            CLEANUP_IN_PROGRESS.store(true, std::sync::atomic::Ordering::SeqCst);
            if let Some(service) = app_handle.try_state::<crate::core::PluginServiceHandle>() {
                tauri::async_runtime::block_on(service.disconnect());
            }
            crate::core::launcher::detach_owned_cores();
            if CLEANUP_DONE.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            // Both managers are resolved independently. The PTY manager used to
            // gate this arm with a `let ... else { return }`, which would have
            // silently skipped the ACP stage as well.
            let acp_manager = app_handle
                .try_state::<Arc<AcpManager>>()
                .map(|state| state.inner().clone());
            let terminal_service = app_handle
                .try_state::<crate::core::TerminalServiceHandle>()
                .map(|state| state.inner().clone());
            let pty_manager = terminal_service
                .as_ref()
                .filter(|service| !service.owns_core_process())
                .and_then(|_| {
                    app_handle
                        .try_state::<Arc<pty::PtyManager>>()
                        .map(|state| state.inner().clone())
                });
            if acp_manager.is_none() && pty_manager.is_none() {
                return;
            }
            tauri::async_runtime::block_on(async move {
                let started = tokio::time::Instant::now();
                // ACP first: an adapter that outlives the app keeps its own
                // children alive (including the injected plan MCP server, whose
                // stdin-EOF exit never fires while the orphaned adapter holds
                // the pipe open). Telling the agents to stop early also lets
                // them wind down while the PTY reap below runs.
                if let Some(acp_manager) = acp_manager {
                    match tokio::time::timeout_at(
                        started + LAST_RESORT_ACP_REAP_DEADLINE,
                        acp_manager.stop_producers(),
                    )
                    .await
                    {
                        Ok(Ok(())) => log::info!(
                            "[desktop-exit] shutdown_phase=stop_acp_producers_on_loop_exit stable_code=OK result=PASS"
                        ),
                        Ok(Err(error)) => log::error!(
                            "[desktop-exit] shutdown_phase=stop_acp_producers_on_loop_exit stable_code={} result=FAILED error={error}",
                            crate::web::ACP_PRODUCER_STOP_FAILED
                        ),
                        // The shutdown was still delivered; only the join was
                        // cut short. Logged as a distinct outcome so a slow
                        // agent teardown is not mistaken for a failed one.
                        Err(_) => log::warn!(
                            "[desktop-exit] shutdown_phase=stop_acp_producers_on_loop_exit stable_code={} result=SIGNALLED_NOT_JOINED",
                            crate::web::ACP_PRODUCER_STOP_FAILED
                        ),
                    }
                }
                if let Some(pty_manager) = pty_manager {
                    // Core-owned PTYs live in the Terminal Core process and are
                    // not in this manager. This reap only covers the in-process
                    // fallback / shared-live seam.
                    let receipt = pty_manager
                        .kill_all_until(started + LAST_RESORT_PTY_CLEANUP_DEADLINE)
                        .await;
                    log::info!(
                        "[desktop-exit] shutdown_phase=cleanup_ptys_on_loop_exit stable_code={} result={} attempted={} succeeded={} failed={} in_flight={} elapsed_ms={}",
                        if receipt.clean_success() { "OK" } else { crate::web::PTY_CLEANUP_FAILED },
                        if receipt.clean_success() { "PASS" } else { "FAILED" },
                        receipt.attempted,
                        receipt.succeeded,
                        receipt.failed,
                        receipt.in_flight,
                        receipt.elapsed_ms
                    );
                }
            });
            return;
        }
        if let RunEvent::ExitRequested { api, code, .. } = event {
            if CLEANUP_DONE.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            // Tauri's own restart cannot be prevented: the loop is about to
            // exit and restart. Do not spawn the graceful cleanup here, its
            // trailing exit() would race the restart and could end the process
            // before the new instance starts. The Exit arm does the bounded reap.
            if code == Some(tauri::RESTART_EXIT_CODE) {
                CLEANUP_IN_PROGRESS.store(true, std::sync::atomic::Ordering::SeqCst);
                log::warn!(
                    "[desktop-exit] operation=restart stable_code=UNGRACEFUL_RESTART result=LOOP_EXIT_REAP"
                );
                return;
            }
            api.prevent_exit();
            if CLEANUP_IN_PROGRESS
                .compare_exchange(
                    false,
                    true,
                    std::sync::atomic::Ordering::SeqCst,
                    std::sync::atomic::Ordering::SeqCst,
                )
                .is_err()
            {
                return;
            }
            crate::host_admission::HostAdmission::global().close();
            crate::remote::desktop::DesktopService::stop_host_media();

            let browser_tab_manager = app_handle
                .try_state::<Arc<browser_tab_manager::BrowserTabManager>>()
                .map(|state| state.inner().clone());
            let ssh_manager = app_handle
                .try_state::<Arc<ssh::SSHManager>>()
                .map(|state| state.inner().clone());
            let remote_state = app_handle
                .try_state::<Arc<RemoteServerState>>()
                .map(|state| state.inner().clone());
            let acp_manager = app_handle
                .try_state::<Arc<AcpManager>>()
                .map(|state| state.inner().clone());
            let ws_relay = app_handle
                .try_state::<Arc<WsRelaySink>>()
                .map(|state| state.inner().clone());
            let acp_service = app_handle
                .try_state::<crate::core::AcpServiceHandle>()
                .map(|state| state.inner().clone());
            let scheduled_tasks = app_handle
                .try_state::<Arc<crate::scheduled_tasks::ScheduledTaskService>>()
                .map(|state| state.inner().clone());
            let terminal_service = app_handle
                .try_state::<crate::core::TerminalServiceHandle>()
                .map(|state| state.inner().clone());
            let pty_manager = terminal_service
                .as_ref()
                .filter(|service| !service.owns_core_process())
                .and_then(|_| {
                    app_handle
                        .try_state::<Arc<PtyManager>>()
                        .map(|state| state.inner().clone())
                });
            let app_handle_clone = app_handle.clone();

            // The run callback may execute outside a Tokio reactor; Tauri owns this runtime.
            tauri::async_runtime::spawn(async move {
                let deadline = tokio::time::Instant::now()
                    + crate::conversation::DEFAULT_DRAIN_TIMEOUT;
                crate::host_admission::HostAdmission::global()
                    .drain_until(deadline)
                    .await;
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                let connection_receipt =
                    crate::web::upgraded_connections::UpgradedConnectionRegistry::global()
                        .join_all(remaining)
                        .await;
                log::info!(
                    "[desktop-exit] shutdown_phase=join_upgraded_connections stable_code=OK active={} failed={} timed_out={}",
                    connection_receipt.active,
                    connection_receipt.failed,
                    connection_receipt.timed_out
                );

                // Close remote ingress before producer stop. Shared-live remains non-owning and
                // its stop path never drains Desktop-global Conversation persistence.
                if let Some(remote_state) = remote_state {
                    match tokio::time::timeout_at(deadline, remote_state.shutdown_keep_credential())
                        .await
                    {
                        Ok(Ok(_)) => {}
                        Ok(Err(error)) => log::error!(
                            "[desktop-exit] shutdown_phase=stop_remote stable_code=REMOTE_STOP_FAILED result=FAILED error={error}"
                        ),
                        Err(_) => log::error!(
                            "[desktop-exit] shutdown_phase=stop_remote stable_code=REMOTE_STOP_TIMEOUT result=FAILED"
                        ),
                    }
                }

                if let Some(scheduled_tasks) = scheduled_tasks {
                    scheduled_tasks
                        .shutdown(deadline.saturating_duration_since(tokio::time::Instant::now()))
                        .await;
                }

                #[cfg(unix)]
                if QUIT_ENDS_CORE_SESSIONS.load(std::sync::atomic::Ordering::SeqCst) {
                    end_core_sessions_on_exit(
                        acp_service.as_ref(),
                        terminal_service.as_ref(),
                        deadline,
                    )
                    .await;
                }

                let mut durability = if acp_service
                    .as_ref()
                    .is_some_and(crate::core::AcpServiceHandle::owns_core_process)
                {
                    log::info!(
                        "[desktop-exit] shutdown_phase=acp_drain stable_code=CORE_OWNED_SKIP result=NOT_APPLICABLE"
                    );
                    DesktopExitDurabilityOutcome::default()
                } else {
                    stop_desktop_producers_and_drain(
                        acp_manager.as_deref(),
                        ws_relay.as_deref(),
                        deadline,
                    )
                    .await
                };

                if let Some(ssh_manager) = ssh_manager {
                    if tokio::time::timeout_at(deadline, ssh_manager.shutdown())
                        .await
                        .is_err()
                    {
                        log::error!(
                            "[desktop-exit] shutdown_phase=shutdown_ssh stable_code=REMOTE_STAGE_TIMEOUT result=FAILED"
                        );
                    }
                }
                if let Some(pty_manager) = pty_manager {
                    // Core-owned PTYs live in the Terminal Core process and are
                    // not in this manager. This reap only covers the in-process
                    // fallback / shared-live seam.
                    let receipt = pty_manager.kill_all_until(deadline).await;
                    log::info!(
                        "[desktop-exit] shutdown_phase=cleanup_ptys stable_code={} result={} attempted={} succeeded={} failed={} in_flight={} elapsed_ms={}",
                        if receipt.clean_success() {
                            "OK"
                        } else {
                            crate::web::PTY_CLEANUP_FAILED
                        },
                        if receipt.clean_success() { "PASS" } else { "FAILED" },
                        receipt.attempted,
                        receipt.succeeded,
                        receipt.failed,
                        receipt.in_flight,
                        receipt.elapsed_ms
                    );
                    if !receipt.clean_success() {
                        durability.failures.push(crate::web::PTY_CLEANUP_FAILED);
                    }
                    durability.pty_shutdown = Some(receipt);
                } else if terminal_service
                    .as_ref()
                    .is_some_and(crate::core::TerminalServiceHandle::owns_core_process)
                {
                    log::info!(
                        "[desktop-exit] shutdown_phase=cleanup_ptys stable_code=CORE_OWNED_SKIP result=NOT_APPLICABLE attempted=0 succeeded=0 failed=0 in_flight=0 elapsed_ms=0"
                    );
                } else {
                    log::error!(
                        "[desktop-exit] shutdown_phase=cleanup_ptys stable_code={} result=FAILED attempted=0 succeeded=0 failed=0 in_flight=0 elapsed_ms=0",
                        crate::web::PTY_CLEANUP_FAILED
                    );
                    durability.failures.push(crate::web::PTY_CLEANUP_FAILED);
                }
                let mut clean_exit = durability.clean_success();

                if let Some(acp_manager) = acp_manager {
                    match tokio::time::timeout_at(deadline, acp_manager.shutdown_persistence()).await {
                        Ok(Ok(())) => {}
                        Ok(Err(_)) | Err(_) => {
                            log::error!(
                                "[desktop-exit] shutdown_phase=shutdown_acp_persistence stable_code={} result=FAILED",
                                crate::web::ACP_PERSISTENCE_SHUTDOWN_FAILED
                            );
                            clean_exit = false;
                        }
                    }
                }
                if let Some(browser_tab_manager) = browser_tab_manager {
                    browser_tab_manager.destroy_all();
                }
                clear_desktop_remote_generation();

                CLEANUP_DONE.store(true, std::sync::atomic::Ordering::SeqCst);
                let exit_code = if clean_exit { 0 } else { 1 };
                log::info!(
                    "[desktop-exit] shutdown_phase=complete stable_code={} result={} exit_code={}",
                    if clean_exit { "OK" } else { "DESKTOP_EXIT_DEGRADED" },
                    if clean_exit { "PASS" } else { "FAILED" },
                    exit_code
                );
                if RESTART_AFTER_CLEANUP.load(std::sync::atomic::Ordering::SeqCst) {
                    log::info!(
                        "[desktop-exit] operation=restart stable_code=RESTARTING result=PASS"
                    );
                    if relaunch_via_launch_services_after_exit() {
                        app_handle_clone.exit(0);
                    } else {
                        app_handle_clone.request_restart();
                    }
                } else {
                    app_handle_clone.exit(exit_code);
                }
            });
        }
    });
}

/// macOS: hand the relaunch to LaunchServices once this process has exited.
///
/// Tauri's restart execs the bundle binary directly while this process is
/// still alive, so the new instance can meet the old single-instance socket
/// and quit, or be rejected right after an update swapped the bundle. A
/// detached `open -n` that waits for our pid to disappear starts the app the
/// same way a Dock click does. Returns false when the relauncher could not be
/// started, so the caller falls back to Tauri's restart.
#[cfg(target_os = "macos")]
fn relaunch_via_launch_services_after_exit() -> bool {
    let bundle = std::env::current_exe().ok().and_then(|exe| {
        exe.ancestors()
            .nth(3)
            .filter(|p| p.extension().is_some_and(|ext| ext == "app"))
            .map(std::path::Path::to_path_buf)
    });
    let Some(bundle) = bundle else {
        log::warn!("[desktop-exit] operation=relaunch stable_code=NO_APP_BUNDLE result=FALLBACK");
        return false;
    };
    let script =
        "while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; exec /usr/bin/open -n \"$2\"";
    match std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(script)
        .arg("se-relaunch")
        .arg(std::process::id().to_string())
        .arg(&bundle)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(_) => {
            log::info!(
                "[desktop-exit] operation=relaunch stable_code=LAUNCH_SERVICES result=SCHEDULED"
            );
            true
        }
        Err(e) => {
            log::warn!(
                "[desktop-exit] operation=relaunch stable_code=RELAUNCHER_SPAWN_FAILED result=FALLBACK kind={:?}",
                e.kind()
            );
            false
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn relaunch_via_launch_services_after_exit() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn component_runtime_identities_serialize_in_the_renderer_shape() {
        let value = serde_json::to_value(ComponentRuntimeIdentities {
            gui_native: "gui-build".to_string(),
            acp_core: None,
            terminal_core: Some(CoreRuntimeIdentity {
                build_id: Some("terminal-build".to_string()),
                active_resources: 3,
            }),
            plugin_core: Some(CoreRuntimeIdentity {
                build_id: Some("plugin-build".to_string()),
                active_resources: 2,
            }),
        })
        .expect("serialize");
        assert_eq!(
            value,
            serde_json::json!({
                "guiNative": "gui-build",
                "acpCore": null,
                "terminalCore": { "buildId": "terminal-build", "activeResources": 3 },
                "pluginCore": { "buildId": "plugin-build", "activeResources": 2 }
            })
        );
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn plugin_core_has_an_independent_restart_flag_and_update_identity() {
        use crate::core::CoreRole;
        assert_eq!(
            core_update_component_name(CoreRole::PluginCore),
            "pluginCore"
        );
        assert_eq!(
            required_update_cores(&serde_json::json!({ "requiredActions": ["pluginCore"] })),
            vec![("pluginCore", CoreRole::PluginCore)]
        );
        assert_eq!(required_update_cores(&serde_json::json!({})).len(), 3);
        assert!(std::ptr::eq(
            manual_restart_flag(CoreRole::PluginCore).unwrap(),
            &PLUGIN_CORE_MANUAL_RESTART
        ));
        assert!(!std::ptr::eq(
            manual_restart_flag(CoreRole::PluginCore).unwrap(),
            manual_restart_flag(CoreRole::TerminalCore).unwrap()
        ));
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn absent_plugin_core_still_reports_separate_mode() {
        let profile = tempfile::tempdir().expect("profile");
        let status =
            core_process_status(profile.path(), crate::core::CoreRole::PluginCore, true).await;
        assert_eq!(status.mode, "separate");
        assert!(!status.running);
        assert!(status.pid.is_none());
    }

    #[test]
    fn plugin_gui_setup_never_falls_back_and_exit_only_disconnects() {
        let source = include_str!("lib.rs");
        let setup = source
            .split("fn desktop_plugin_service(")
            .nth(1)
            .unwrap()
            .split("fn emit_plugin_connection(")
            .next()
            .unwrap();
        assert!(setup.contains("PluginServiceHandle::default()"));
        assert!(setup.contains("CoreRole::PluginCore"));
        assert!(!setup.contains("in_process"));
        let supervisor = source
            .split("fn supervise_desktop_cores(")
            .nth(1)
            .unwrap()
            .split("async fn supervise_one_core(")
            .next()
            .unwrap();
        assert!(supervisor.contains("CoreRole::PluginCore,"));
        assert!(supervisor.contains("&mut plugin_misses,\n                true,"));
        let exit = source
            .split("if matches!(event, RunEvent::Exit) {")
            .nth(1)
            .unwrap()
            .split("if let RunEvent::ExitRequested")
            .next()
            .unwrap();
        assert!(exit.contains("service.disconnect()"));
        assert!(exit.contains("detach_owned_cores()"));
        assert!(!exit.contains("plugin.shutdown"));
    }

    #[test]
    fn graceful_restart_runs_cleanup_before_restarting() {
        let source = include_str!("lib.rs");
        let requested = source
            .split("if let RunEvent::ExitRequested { api, code, .. } = event {")
            .nth(1)
            .expect("ExitRequested arm");
        let restart_guard = requested
            .find("code == Some(tauri::RESTART_EXIT_CODE)")
            .expect("unpreventable restart must be recognised");
        let spawn = requested
            .find("tauri::async_runtime::spawn(async move {")
            .expect("graceful cleanup task");
        assert!(
            restart_guard < spawn,
            "an unpreventable restart must not spawn a cleanup whose exit() races the restart"
        );
        let cleanup = &requested[spawn..];
        let done = cleanup
            .find("CLEANUP_DONE.store(true")
            .expect("cleanup done");
        let restart = cleanup
            .find("relaunch_via_launch_services_after_exit()")
            .expect("restart after cleanup");
        assert!(done < restart, "the restart must follow the cleanup");
        let fallback = cleanup
            .find("app_handle_clone.request_restart()")
            .expect("Tauri restart stays the fallback");
        assert!(restart < fallback);
        assert!(cleanup.contains("RESTART_AFTER_CLEANUP.load"));
        let command = source
            .split("fn restart_app(app: tauri::AppHandle) {")
            .nth(1)
            .expect("restart_app command")
            .split("\n}\n")
            .next()
            .unwrap();
        assert!(command.contains("RESTART_AFTER_CLEANUP.store(true"));
        assert!(command.contains("app.exit(0)"));
        assert!(!command.contains("request_restart"));
        assert!(source.contains("            restart_app,\n"));
    }

    #[test]
    fn async_core_supervision_never_blocks_on_the_update_plan() {
        let source = include_str!("lib.rs");
        for name in [
            "async fn supervise_one_core(",
            "async fn reconcile_pending_core(",
        ] {
            let body = source
                .split(name)
                .nth(1)
                .expect("supervisor fn")
                .split("\n}\n")
                .next()
                .unwrap();
            assert!(
                !body.contains("finalize_pending_core_update_plan("),
                "{name} runs on a Tokio worker; block_on there panics"
            );
        }
    }

    #[test]
    fn core_process_status_serializes_in_the_renderer_shape() {
        let value = serde_json::to_value(CoreProcessStatus {
            mode: "separate",
            running: true,
            pid: Some(42),
            started_at_ms: Some(1_000),
            build_id: Some("acp-build".to_string()),
            active_resources: 2,
        })
        .expect("serialize");
        assert_eq!(
            value,
            serde_json::json!({
                "mode": "separate",
                "running": true,
                "pid": 42,
                "startedAtMs": 1000,
                "buildId": "acp-build",
                "activeResources": 2
            })
        );
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn process_started_at_ms_reports_when_this_process_started() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_millis() as u64;
        let started = process_started_at_ms(std::process::id()).expect("start time");
        assert!(started <= now, "started {started} is after now {now}");
        assert!(
            now - started < 3_600_000,
            "started {started} is over an hour before now {now}"
        );
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn process_started_at_ms_is_none_for_a_missing_process() {
        assert_eq!(process_started_at_ms(i32::MAX as u32), None);
    }

    #[test]
    fn desktop_remote_bootstrap_uses_memory_authority_until_start() {
        let source = include_str!("lib.rs");
        let helper_start = source
            .find("fn provision_desktop_remote_authority()")
            .expect("desktop authority helper");
        let helper_end = source[helper_start..]
            .find("fn clear_desktop_remote_generation()")
            .map(|offset| helper_start + offset)
            .expect("desktop authority helper boundary");
        let helper = &source[helper_start..helper_end];
        assert!(helper.contains("desktop_memory()"));
        assert!(!helper.contains("issue_or_load_desktop"));
        assert!(!helper.contains("keyring"));
    }

    /// `RunEvent::ExitRequested` is emitted only when the last window is
    /// Destroyed or `AppHandle::exit()` is called. A macOS Cmd+Q reaches neither:
    /// `applicationWillTerminate` -> `AppState::exit()` -> `Event::LoopDestroyed`
    /// -> `RunEvent::Exit`. Handling `ExitRequested` alone therefore orphaned
    /// every PTY on a normal quit, so the `Exit` arm is the load-bearing one.
    #[test]
    fn loop_exit_reaps_ptys_since_platform_quit_skips_exit_requested() {
        let source = include_str!("lib.rs");
        let run_start = source
            .find("app.run(|app_handle, event| {")
            .expect("run event closure");
        let run = &source[run_start..];
        let exit_arm = run
            .find("matches!(event, RunEvent::Exit)")
            .expect("RunEvent::Exit arm");
        let requested_arm = run
            .find("if let RunEvent::ExitRequested")
            .expect("RunEvent::ExitRequested arm");
        assert!(
            exit_arm < requested_arm,
            "the Exit arm must be reached on a platform-driven quit"
        );
        let arm = &run[exit_arm..requested_arm];
        assert!(
            arm.contains("kill_all_until"),
            "the Exit arm must actually reap the PTYs"
        );
        assert!(
            arm.contains("LAST_RESORT_PTY_CLEANUP_DEADLINE"),
            "the reap must be bounded — the platform force-kills a slow terminate callback"
        );
        assert!(
            arm.contains("CLEANUP_DONE"),
            "a completed graceful shutdown must short-circuit the reap"
        );
    }

    /// The same platform quit that orphaned every PTY also orphaned every ACP
    /// adapter: the `Exit` arm reaped only the PTYs. An adapter that outlives
    /// the app keeps its own children alive — including the injected plan MCP
    /// server, which waits on a stdin EOF the orphaned adapter never sends.
    #[test]
    fn graceful_exit_skips_cleanup_failure_for_core_owned_ptys() {
        let source = include_str!("lib.rs");
        let branch_start = source
            .find("} else if terminal_service")
            .expect("Core-owned cleanup branch");
        let branch_end = source[branch_start..]
            .find("let mut clean_exit")
            .map(|offset| branch_start + offset)
            .expect("cleanup result boundary");
        let branch = &source[branch_start..branch_end];
        assert!(branch.contains("owns_core_process"));
        assert!(branch.contains("CORE_OWNED_SKIP"));
        assert!(!branch.contains("kill_all_until"));
    }

    #[test]
    fn the_mcp_gateway_outlives_the_window() {
        let source = include_str!("lib.rs");
        assert!(source.contains("service.ensure_running()"));
        assert!(source.contains("use_mcp_gateway_file("));
        assert!(source.contains("mcp_get_runtime_status"));
        // Exit paths must not stop it: agents outside Se Manager still use it.
        let start = source
            .find("if matches!(event, RunEvent::Exit)")
            .expect("RunEvent::Exit arm");
        let end = source.rfind("#[cfg(test)]").expect("test module");
        assert!(!source[start..end].contains("McpService"));
    }

    #[test]
    fn desktop_adopts_acp_core_and_skips_core_owned_acp_drain() {
        let source = include_str!("lib.rs");
        assert!(
            source.contains("operation=desktop_acp_core stable_code=READY"),
            "desktop ACP Core ready log must stay in source"
        );
        let acp_fn = source
            .find("fn desktop_acp_service(")
            .expect("desktop_acp_service");
        let acp_end = source[acp_fn..]
            .find("fn launch_desktop_acp_core(")
            .map(|offset| acp_fn + offset)
            .expect("launch_desktop_acp_core follows desktop_acp_service");
        let acp = &source[acp_fn..acp_end];
        assert!(
            acp.contains("AcpServiceHandle::lazy_core()"),
            "desktop setup must return a lazy ACP Core handle (zero default spawn)"
        );
        assert!(
            !acp.contains("launch_desktop_acp_core("),
            "app setup must never launch the ACP Core process eagerly"
        );
        assert!(
            source.contains("stable_code=ACTIVATION_DEFERRED detail=in_process_fallback"),
            "non-unix Core activation must be an explicit deferred fallback, not silent"
        );
        let drain_start = source
            .find("shutdown_phase=acp_drain")
            .expect("ACP drain classification");
        let drain = &source[drain_start.saturating_sub(400)..drain_start + 280];
        assert!(drain.contains("CORE_OWNED_SKIP"));
        assert!(drain.contains("owns_core_process"));
        assert!(!drain.contains("stopProducers"));
        assert!(!drain.contains("client.shutdown"));
    }

    #[test]
    fn live_core_uses_read_only_conversation_store_until_lazy_core_starts() {
        let source = include_str!("lib.rs");
        let acp_fn = source
            .find("fn desktop_acp_service(")
            .expect("desktop_acp_service");
        let acp_end = source[acp_fn..]
            .find("fn launch_desktop_acp_core(")
            .map(|offset| acp_fn + offset)
            .expect("launch_desktop_acp_core follows desktop_acp_service");
        let acp = &source[acp_fn..acp_end];
        assert!(
            acp.contains("AcpServiceHandle::lazy_core()"),
            "ACP Core is lazy: started only by first user action"
        );
        assert!(
            source.contains("let conversation_bootstrap = if acp_core_handle.is_none()"),
            "GUI ConversationBootstrap stays split between in-process fallback and read-only lazy mode"
        );
        let read_only_start = source
            .find("// Separate ACP Core is lazy")
            .expect("read-only bootstrap for lazy ACP Core");
        let read_only = &source[read_only_start..read_only_start + 2200];
        assert!(read_only.contains("ConversationBootstrap::open_read_only("));
        let branch_start = source
            .find("} else if let Some(acp_core_handle) = acp_core_handle {")
            .expect("separate core branch");
        let branch = &source[branch_start..branch_start + 1200];
        assert!(branch.contains("HostConversationStore(Some("));
        assert!(branch.contains("HostConversationCreation(None)"));
        assert!(
            branch.contains("HostMemoryIndex(Some("),
            "lazy Core desktop branch must register read-only HostMemoryIndex(Some(...))"
        );
        assert!(
            source.contains("HostHistoryStore::conversation("),
            "history store must back read-only reads before the Core starts"
        );
    }

    #[test]
    fn reconciliation_persists_failures_without_clearing_or_double_spawning() {
        let source = include_str!("lib.rs");
        let start = source
            .find("async fn reconcile_pending_core(")
            .expect("reconcile_pending_core");
        let end = source[start..]
            .find("async fn reconnect_supervised_core(")
            .map(|offset| start + offset)
            .expect("reconnect boundary");
        let body = &source[start..end];
        assert!(body.contains("mark_pending_update_failed"));
        assert!(body.contains("\"RECONNECT_FAILED\""));
        assert!(body.contains("mark_pending_update_deferred"));
        assert!(
            !body.contains("clear_pending_update_plan"),
            "a single Core failure must not clear the shared plan"
        );
        assert!(
            !body.contains("restart_and_reconnect"),
            "pending reconciliation must reconnect the core it already ensured"
        );
        assert!(!body.contains("remove_stale_socket"));
        assert!(!body.contains("terminate_owned_core"));
        assert_eq!(
            body.matches("ensure_core(").count(),
            1,
            "one ensure_core per reconcile tick; reconnect must not spawn another"
        );
        let deferred = body.find("reconciliation_deferred").expect("defer branch");
        let reconnect = body
            .find("reconnect_supervised_core")
            .expect("reconnect after spawn");
        assert!(
            deferred < reconnect,
            "an active Terminal mismatch returns before reconnect"
        );
        assert!(
            body[deferred..reconnect].contains("return true;"),
            "deferred Terminal Core must not fall through into replacement reconnect"
        );
        let terminal_fn = source
            .find("fn desktop_terminal_service(")
            .expect("desktop_terminal_service");
        let terminal_end = source[terminal_fn..]
            .find("fn launch_desktop_terminal_core(")
            .map(|offset| terminal_fn + offset)
            .expect("terminal launch boundary");
        let terminal = &source[terminal_fn..terminal_end];
        let refuse = terminal
            .find("refuse_in_process_fallback(\"desktop_terminal_core\"")
            .expect("live Terminal Core refuses fallback");
        let fallback = terminal
            .find("detail=falling_back_in_process")
            .expect("absent terminal fallback");
        assert!(refuse < fallback);
        let unsupported = terminal
            .find("failure_code == \"UNSUPPORTED_COMPONENT\"")
            .expect("unsupported Terminal Core update must fail closed");
        assert!(
            unsupported < fallback,
            "unsupported Terminal Core updates must not fall back in process"
        );
        assert!(source.contains("CORE_OWNED_SKIP"));
        assert!(source.contains("owns_core_process"));
    }

    #[test]
    fn terminal_core_restart_emits_live_ids_once() {
        let source = include_str!("lib.rs");
        assert!(
            source.contains("\"terminal:core_restarted\""),
            "additive renderer event name must stay in source"
        );
        let helper_start = source
            .find("async fn emit_terminal_core_restarted")
            .expect("terminal core restart emit helper");
        let helper_end = source[helper_start..]
            .find("async fn restart_and_reconnect")
            .map(|offset| helper_start + offset)
            .expect("restart_and_reconnect follows the emit helper");
        let helper = &source[helper_start..helper_end];
        assert!(helper.contains("TERMINAL_CORE_RESTARTED_EVENT"));
        assert!(helper.contains("live_terminal_ids"));
        assert!(helper.contains(".list()"));
        assert_eq!(
            helper.matches("app_handle.emit(").count(),
            1,
            "exactly one terminal:core_restarted emission after reconnect"
        );
    }

    #[test]
    fn loop_exit_also_reaps_acp_agents_not_just_ptys() {
        let source = include_str!("lib.rs");
        let run_start = source
            .find("app.run(|app_handle, event| {")
            .expect("run event closure");
        let run = &source[run_start..];
        let exit_arm = run
            .find("matches!(event, RunEvent::Exit)")
            .expect("RunEvent::Exit arm");
        let requested_arm = run
            .find("if let RunEvent::ExitRequested")
            .expect("RunEvent::ExitRequested arm");
        let arm = &run[exit_arm..requested_arm];
        assert!(
            arm.contains("stop_producers"),
            "the Exit arm must wind the ACP agents down, not only the PTYs"
        );
        assert!(
            arm.contains("LAST_RESORT_ACP_REAP_DEADLINE"),
            "the ACP stage must be bounded — it shares the terminate callback's budget"
        );
        let acp_stage = arm.find("stop_producers").expect("acp stage");
        let pty_stage = arm.find("kill_all_until").expect("pty stage");
        assert!(
            acp_stage < pty_stage,
            "shutdown must be signalled to the agents before the PTY reap, so they wind down in parallel with it"
        );
        assert!(
            !arm.contains("else {\n                return;\n            };"),
            "neither manager may gate the other's stage with an early return"
        );
    }

    #[test]
    fn desktop_history_page_command_is_registered() {
        let source = include_str!("lib.rs");
        let handler_start = source
            .find(".invoke_handler(tauri::generate_handler![")
            .expect("production invoke handler start");
        let handler_tail = &source[handler_start..];
        let handler_end = handler_tail
            .find("])\n        .build")
            .expect("production invoke handler end");
        let handler = &handler_tail[..handler_end];
        assert_eq!(
            handler.matches("commands::acp_history_get_page,").count(),
            1
        );
    }

    #[tokio::test(start_paused = true)]
    async fn desktop_catalog_flush_failed_blocks_clean_exit_under_host_deadline_and_later_mutation_responsive(
    ) {
        use crate::conversation::{
            AgentSessionBinding, AgentSessionBindingState, ConversationCreator,
            ConversationEventType, ConversationLifecycleState, ConversationMutation,
            ConversationRecordV2, ConversationWriter, CreationPartition, ExecutionTarget,
            AGENT_SESSION_BINDING_SCHEMA_VERSION, CONVERSATION_SCHEMA_VERSION,
        };
        use crate::web::sink::{AcpEvent, EventSink};
        use chrono::Utc;
        use serde_json::json;
        use std::time::Duration;
        use uuid::Uuid;

        let temp = tempfile::tempdir().unwrap();
        let bootstrap = crate::conversation::ConversationBootstrap::run(
            crate::conversation_roots::desktop(
                temp.path().join("state"),
                temp.path().join("visible"),
            ),
            crate::conversation::MigrationHostMode::Desktop,
        )
        .unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let workspace = workspace.canonicalize().unwrap();
        let conversation_id = crate::conversation::ConversationId::new_v4();
        let created_at = Utc::now();
        bootstrap
            .writer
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
        bootstrap
            .writer
            .bind_agent_session(
                conversation_id,
                AgentSessionBinding {
                    schema_version: AGENT_SESSION_BINDING_SCHEMA_VERSION,
                    binding_id: Uuid::new_v4(),
                    agent_session_id: "desktop-catalog-failure".to_string(),
                    runtime_agent_id: "runtime-desktop-exit".to_string(),
                    stable_agent_namespace: "config:desktop-exit".to_string(),
                    execution_cwd: workspace.to_string_lossy().into_owned(),
                    bound_at_utc: created_at,
                    state: AgentSessionBindingState::Active,
                },
                created_at,
            )
            .await
            .unwrap();

        let relay = Arc::new(WsRelaySink::with_conversation_persistence(
            32,
            Arc::clone(&bootstrap.persistence_adapter),
            None,
        ));
        assert!(relay
            .ordered_conversation_persistence()
            .unwrap()
            .shares_authority(&bootstrap.ordered_persistence));
        bootstrap.repository.reset_catalog_write_counters();
        bootstrap.repository.fail_next_catalog_writes(usize::MAX);
        relay
            .emit(&AcpEvent {
                sid: Some("desktop-catalog-failure".to_string()),
                type_: "acp:message_chunk",
                payload: json!({"ordinal": 1}),
            })
            .unwrap();
        let pending_generation = bootstrap.repository.catalog_pending_generation();
        let relay_sink: Arc<dyn EventSink> = relay.clone();
        let acp = Arc::new(AcpManager::new(vec![relay_sink]));

        let outcome = stop_desktop_producers_and_drain(
            Some(&acp),
            Some(&relay),
            tokio::time::Instant::now() + Duration::from_millis(50),
        )
        .await;
        assert!(!outcome.clean_success());
        assert_eq!(outcome.conversation_drain_attempts, 1);
        assert_eq!(outcome.catalog_flush_attempts, 1);
        assert!(outcome
            .failures
            .contains(&crate::web::CONVERSATION_CATALOG_FLUSH_FAILED));
        assert_eq!(
            bootstrap.repository.catalog_pending_generation(),
            pending_generation,
            "failed final generation remains retryable"
        );

        let mutation_started = std::time::Instant::now();
        ConversationWriter::append_event(
            &bootstrap.writer,
            conversation_id,
            Utc::now(),
            ConversationEventType::MessageChunk,
            json!({"ordinal": 2}),
            ConversationMutation::AcpEventAppend,
        )
        .await
        .expect("later canonical mutation remains responsive");
        assert!(mutation_started.elapsed() < Duration::from_secs(1));
        assert!(bootstrap.repository.catalog_pending_generation() > pending_generation);
    }

    #[test]
    fn native_ui_labels_cover_supported_languages() {
        for key in NATIVE_APP_MENU_LABEL_KEYS {
            let english = native_label_for(NativeUiLanguage::En, key);
            let simplified_chinese = native_label_for(NativeUiLanguage::ZhCn, key);
            assert_ne!(english, *key, "missing English native menu label for {key}");
            assert_ne!(
                simplified_chinese, *key,
                "missing Simplified Chinese native menu label for {key}"
            );
            assert!(
                !english.is_empty(),
                "empty English native menu label for {key}"
            );
            assert!(
                !simplified_chinese.is_empty(),
                "empty Simplified Chinese native menu label for {key}"
            );
        }

        assert_eq!(native_label_for(NativeUiLanguage::En, "menu.copy"), "Copy");
        assert_eq!(
            native_label_for(NativeUiLanguage::ZhCn, "menu.copy"),
            "复制"
        );
        assert_eq!(
            native_label_for(NativeUiLanguage::ZhCn, "log.copySuccess"),
            "日志内容已复制到剪贴板。"
        );
    }

    /// Select All is a custom menu item, so the accelerator only works if the
    /// renderer listens for the exact topic emitted here. Nothing else fails
    /// when the two drift: the menu builds, the click is handled, the emit
    /// succeeds, and Cmd+A silently does nothing.
    #[test]
    fn select_all_menu_topic_matches_the_renderer_listener() {
        let hook_path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../src/renderer/hooks/use-menu-select-all.ts"
        );
        let hook = std::fs::read_to_string(hook_path)
            .expect("renderer select-all hook should be readable from the repo checkout");

        assert!(
            hook.contains(&format!("'{MENU_EVENT_SELECT_ALL}'")),
            "{hook_path} does not listen for '{MENU_EVENT_SELECT_ALL}' — \
             the native Select All item would emit into the void"
        );
    }

    #[test]
    fn app_menu_suspension_defers_language_rebuilds_until_restore() {
        let mut state = AppMenuSuspensionState::default();
        assert!(!state.is_suspended());

        state.suspend();
        assert!(state.is_suspended());

        state.restore();
        assert!(!state.is_suspended());
    }

    #[test]
    fn native_ui_labels_preserve_unknown_keys() {
        assert_eq!(
            native_label_for(NativeUiLanguage::ZhCn, "unknown.key"),
            "unknown.key"
        );
    }

    #[cfg(target_os = "windows")]
    fn with_test_comspec<T>(f: impl FnOnce() -> T) -> T {
        use std::ffi::OsString;

        struct ComspecGuard(Option<OsString>);

        impl Drop for ComspecGuard {
            fn drop(&mut self) {
                if let Some(value) = &self.0 {
                    std::env::set_var("COMSPEC", value);
                } else {
                    std::env::remove_var("COMSPEC");
                }
            }
        }

        let _guard = ComspecGuard(std::env::var_os("COMSPEC"));
        std::env::set_var("COMSPEC", r"C:\Windows\System32\cmd.exe");
        f()
    }

    #[test]
    fn test_fallback_shell() {
        #[cfg(target_os = "windows")]
        let shell = with_test_comspec(|| get_default_shell_info().unwrap());
        #[cfg(not(target_os = "windows"))]
        let shell = get_default_shell_info().unwrap();

        #[cfg(target_os = "windows")]
        assert_eq!(shell.name, "cmd");
        #[cfg(not(target_os = "windows"))]
        assert!(shell.name == "sh" || shell.name == "bash" || shell.name == "zsh");
    }

    #[test]
    fn test_get_default_shell_returns_some() {
        let shell = get_default_shell_info();
        assert!(shell.is_some());
    }

    #[test]
    fn test_get_available_shells_not_empty() {
        let shells = get_available_shells();
        assert!(!shells.is_empty());
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn test_available_shells_prefer_login_shell_path() {
        let Ok(login) = env::var("SHELL") else {
            return;
        };
        let Some(name) = Path::new(&login).file_name().and_then(|s| s.to_str()) else {
            return;
        };
        if !Path::new(&login).exists() {
            return;
        }
        let shells = get_available_shells();
        let listed = shells.iter().find(|shell| shell.name == name);
        assert_eq!(
            listed.map(|shell| shell.path.as_str()),
            Some(login.as_str())
        );
    }

    #[test]
    fn test_get_home_directory_command() {
        let result = get_home_directory();
        assert!(result.is_ok());
        assert!(!result.unwrap().is_empty());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_is_builtin_windows_shell() {
        assert!(is_builtin_windows_shell("cmd"));
        assert!(is_builtin_windows_shell("CMD.EXE"));
        assert!(is_builtin_windows_shell("powershell"));
        assert!(is_builtin_windows_shell("pwsh"));
        assert!(is_builtin_windows_shell("wsl"));
        assert!(!is_builtin_windows_shell("bash.exe"));
        assert!(!is_builtin_windows_shell("git-bash"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_resolve_executable_from_path_nonexistent() {
        let result = resolve_executable_from_path("definitely-not-a-real-shell-xyz");
        assert!(result.is_none());
    }

    // ========== Git Bash candidate sync tests ==========

    #[cfg(target_os = "windows")]
    #[test]
    fn test_git_bash_primary_candidates_defined() {
        // Verify primary Git Bash candidates are defined (compile-time guard)
        const { assert!(!git_bash_paths::PRIMARY_PATHS.is_empty()) };

        // Verify specific well-known paths exist
        assert!(git_bash_paths::PRIMARY_PATHS
            .iter()
            .any(|p| p.contains("Program Files") && p.contains("Git\\bin")));
        assert!(git_bash_paths::PRIMARY_PATHS
            .iter()
            .any(|p| p.contains("Git\\usr\\bin")));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_git_bash_fallback_candidates_defined() {
        // Verify fallback Git Bash candidates are defined (compile-time guard)
        const { assert!(!git_bash_paths::FALLBACK_PATHS.is_empty()) };

        // All fallback paths should contain bash.exe
        for path in git_bash_paths::FALLBACK_PATHS {
            assert!(
                path.contains("bash.exe"),
                "Fallback path should contain bash.exe: {}",
                path
            );
        }
    }

    #[test]
    fn test_git_bash_shell_display_name() {
        let display_name = shell_display_name("git-bash");
        assert_eq!(display_name, "Git Bash");
    }

    #[test]
    fn manual_restart_heals_degraded_legacy_plugin_core_update_plan_without_dropping_other_deferrals(
    ) {
        let live_plugin_build =
            "termul-pluginCore-v1-sha256:2a840b7dc9960d40c9b4ca914665f74ddc818dd631769f9ffbe90a5cb3afcba3";
        let mut plan = serde_json::json!({
            "schemaVersion": 1,
            "targetVersion": "0.19.6",
            "componentPolicy": {
                "schemaVersion": 1,
                "targetVersion": "0.19.6",
                "metadataState": "legacy",
                "components": {
                    "renderer": { "buildId": "legacy:0.19.6:renderer", "action": "restart" },
                    "guiNative": { "buildId": "legacy:0.19.6:guiNative", "action": "restart" },
                    "acpCore": { "buildId": "legacy:0.19.6:acpCore", "action": "restart" },
                    "terminalCore": { "buildId": "legacy:0.19.6:terminalCore", "action": "defer-if-active" },
                    "pluginCore": { "buildId": "legacy:0.19.6:pluginCore", "action": "unsupported" }
                }
            },
            "status": "failed",
            "currentComponentBuildIds": {
                "terminalCore": "termul-terminalCore-v1-sha256:old",
                "acpCore": "termul-acpCore-v1-sha256:current",
                "pluginCore": live_plugin_build
            },
            "requiredActions": ["renderer", "guiNative", "acpCore", "terminalCore", "pluginCore"],
            "deferredComponents": ["terminalCore"],
            "lastError": "pluginCore: UNSUPPORTED_COMPONENT"
        });

        assert!(reconcile_manual_restart_plan_value(
            &mut plan,
            "pluginCore",
            Some(live_plugin_build),
        ));
        assert_eq!(
            plan["componentPolicy"]["components"]["pluginCore"],
            serde_json::json!({
                "buildId": live_plugin_build,
                "action": "preserve",
            })
        );
        assert!(
            plan.get("lastError").is_none(),
            "pluginCore error must be cleared after manual restart"
        );
        assert_eq!(
            plan["deferredComponents"],
            serde_json::json!(["terminalCore"]),
            "terminalCore deferral must remain intact"
        );
        assert_eq!(plan["status"], "deferred");

        // The healed entry has an explicit non-legacy buildId + `preserve` action
        // so both `configure_update_policy` and `finalize_pending_core_update_plan_async`
        // treat Plugin Core as valid and satisfiable on the next startup.
        let healed_entry = &plan["componentPolicy"]["components"]["pluginCore"];
        let check_action = healed_entry["action"].as_str().unwrap();
        let check_build_id = healed_entry["buildId"].as_str().unwrap();
        assert!(!check_build_id.starts_with("legacy:"));
        assert_eq!(
            crate::core::launcher::assess_required_core_identity(check_action, true, 0),
            crate::core::launcher::RequiredCoreIdentityAssessment::Satisfied
        );
    }

    #[test]
    fn manual_restart_clears_update_directive_after_stop_and_surfaces_failure_reason() {
        let source = include_str!("lib.rs");
        let start = source
            .find("async fn restart_core_on_request(")
            .expect("restart_core_on_request");
        let end = source[start..]
            .find("async fn emit_terminal_core_restarted")
            .map(|offset| start + offset)
            .expect("emit_terminal_core_restarted boundary");
        let body = &source[start..end];
        let stop_pos = body.find("stop_core(&endpoint, role)").expect("stop_core");
        let clear_pos = body
            .find("clear_update_directive(role)")
            .expect("clear_update_directive");
        let spawn_pos = body
            .find("restart_and_reconnect_with_reason")
            .expect("restart_and_reconnect_with_reason");
        let heal_pos = body
            .find("note_manual_core_restart_in_update_plan")
            .expect("note_manual_core_restart_in_update_plan");
        assert!(
            stop_pos < clear_pos && clear_pos < spawn_pos && spawn_pos < heal_pos,
            "manual restart must stop -> clear blocking directive -> spawn -> heal/finalize plan"
        );
    }
}
