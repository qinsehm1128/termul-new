//! GUI-only RPC adapters. This module never constructs a PluginHost or loads a library.
use crate::commands::IpcResult;
use crate::core::plugin::{
    parse_process_control_request, parse_process_list_request, parse_process_logs_request,
    ProcessListReply,
};
use crate::core::PluginServiceHandle;
use se_plugin_protocol::*;
use serde::{de::DeserializeOwned, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

async fn call<T: DeserializeOwned, P: Serialize>(
    service: &PluginServiceHandle,
    method: &str,
    payload: P,
) -> IpcResult<T> {
    let Some(client) = service.client() else {
        return IpcResult::error("Plugin Core is unavailable", PLUGIN_CORE_UNAVAILABLE);
    };
    let payload = match serde_json::to_value(payload) {
        Ok(value) => value,
        Err(_) => return IpcResult::error("Invalid plugin request", PLUGIN_INVALID_REQUEST),
    };
    match client.request(method, payload).await {
        Ok(value) => match serde_json::from_value(value) {
            Ok(value) => IpcResult::success(value),
            Err(_) => IpcResult::error("Invalid Plugin Core response", PLUGIN_INVALID_REQUEST),
        },
        Err(error) => IpcResult::error(error.message, error.code),
    }
}

#[tauri::command(async)]
pub fn plugin_list(
    service: tauri::State<'_, PluginServiceHandle>,
) -> impl std::future::Future<Output = IpcResult<PluginSnapshot>> + Send + 'static {
    let service = service.inner().clone();
    async move { call(&service, METHOD_LIST, ListRequest {}).await }
}
macro_rules! command {
    ($name:ident, $method:ident, $request:ty, $reply:ty) => {
        #[tauri::command(async)]
        pub fn $name(
            service: tauri::State<'_, PluginServiceHandle>,
            payload: $request,
        ) -> impl std::future::Future<Output = IpcResult<$reply>> + Send + 'static {
            let service = service.inner().clone();
            async move { call(&service, $method, payload).await }
        }
    };
}
command!(plugin_install, METHOD_INSTALL, InstallRequest, PluginInfo);
fn teardown_floating_owner(app: &tauri::AppHandle, plugin_id: &str) {
    if let Some(state) = app.try_state::<PluginFloatingWindowState>() {
        if close_floating(app, state.inner(), Some(plugin_id)) {
            log::info!(
                target: "se_manager::core",
                "operation=plugin_floating_window_teardown plugin_id={plugin_id} result=CLOSED"
            );
        }
    }
}

#[tauri::command(async)]
pub fn plugin_set_enabled(
    app: tauri::AppHandle,
    service: tauri::State<'_, PluginServiceHandle>,
    payload: SetEnabledRequest,
) -> impl std::future::Future<Output = IpcResult<PluginInfo>> + Send + 'static {
    let service = service.inner().clone();
    let plugin_id = payload.id.clone();
    let enabled = payload.enabled;
    async move {
        let result = call(&service, METHOD_SET_ENABLED, payload).await;
        // Disabling the owner must never leave its floating window behind.
        if result.success && !enabled {
            teardown_floating_owner(&app, &plugin_id);
        }
        result
    }
}

#[tauri::command(async)]
pub fn plugin_reload(
    app: tauri::AppHandle,
    service: tauri::State<'_, PluginServiceHandle>,
    payload: ReloadRequest,
) -> impl std::future::Future<Output = IpcResult<PluginInfo>> + Send + 'static {
    let service = service.inner().clone();
    let plugin_id = payload.id.clone();
    async move {
        let result = call(&service, METHOD_RELOAD, payload).await;
        if result.success {
            teardown_floating_owner(&app, &plugin_id);
        }
        result
    }
}

#[tauri::command(async)]
pub fn plugin_uninstall(
    app: tauri::AppHandle,
    service: tauri::State<'_, PluginServiceHandle>,
    payload: UninstallRequest,
) -> impl std::future::Future<Output = IpcResult<UninstallResult>> + Send + 'static {
    let service = service.inner().clone();
    let plugin_id = payload.id.clone();
    async move {
        let result = call(&service, METHOD_UNINSTALL, payload).await;
        if result.success {
            teardown_floating_owner(&app, &plugin_id);
        }
        result
    }
}
command!(
    plugin_get_view,
    METHOD_GET_VIEW,
    GetViewRequest,
    ViewSnapshot
);
command!(
    plugin_dispatch_action,
    METHOD_ACTION,
    ActionEvent,
    ViewSnapshot
);
command!(
    plugin_execute_command,
    METHOD_COMMAND,
    ExecuteCommandRequest,
    CommandReply
);
command!(
    plugin_get_config,
    METHOD_GET_CONFIG,
    GetConfigRequest,
    ConfigSnapshot
);
command!(
    plugin_set_config,
    METHOD_SET_CONFIG,
    SetConfigRequest,
    ConfigSnapshot
);

fn require_main_window(label: &str) -> Result<(), PluginError> {
    if label == "main" {
        Ok(())
    } else {
        log::warn!(target: "se_manager::core", "operation=host_context_publish rejected=untrusted_window");
        Err(PluginError::new(
            PLUGIN_INVALID_REQUEST,
            "Host context requires the main window",
        ))
    }
}

// Value admission deliberately keeps serde's value-bearing errors out of Tauri replies.
fn host_payload<T>(
    payload: serde_json::Value,
    parser: fn(&[u8]) -> Result<T, PluginError>,
) -> Result<T, PluginError> {
    let invalid = || PluginError::new(PLUGIN_INVALID_REQUEST, "Invalid plugin request");
    let bytes = serde_json::to_vec(&payload).map_err(|_| invalid())?;
    parser(&bytes).map_err(|_| invalid())
}
fn host_result<T>(result: Result<T, PluginError>) -> IpcResult<T> {
    match result {
        Ok(value) => IpcResult::success(value),
        Err(error) => IpcResult::error(error.message, error.code),
    }
}

async fn publish_host_context_from_window(
    service: &PluginServiceHandle,
    label: &str,
    payload: serde_json::Value,
) -> IpcResult<HostContextAck> {
    host_result(
        async {
            require_main_window(label)?;
            service
                .publish_host_context(host_payload(payload, parse_host_context_publish_request)?)
                .await
        }
        .await,
    )
}
async fn heartbeat_host_context_from_window(
    service: &PluginServiceHandle,
    label: &str,
    payload: serde_json::Value,
) -> IpcResult<HostContextAck> {
    host_result(
        async {
            require_main_window(label)?;
            service
                .heartbeat_host_context(host_payload(
                    payload,
                    parse_host_context_heartbeat_request,
                )?)
                .await
        }
        .await,
    )
}
#[tauri::command(async)]
pub fn plugin_publish_host_context(
    window: tauri::WebviewWindow,
    service: tauri::State<'_, PluginServiceHandle>,
    payload: serde_json::Value,
) -> impl std::future::Future<Output = IpcResult<HostContextAck>> + Send + 'static {
    let service = service.inner().clone();
    let label = window.label().to_owned();
    async move { publish_host_context_from_window(&service, &label, payload).await }
}
#[tauri::command(async)]
pub fn plugin_heartbeat_host_context(
    window: tauri::WebviewWindow,
    service: tauri::State<'_, PluginServiceHandle>,
    payload: serde_json::Value,
) -> impl std::future::Future<Output = IpcResult<HostContextAck>> + Send + 'static {
    let service = service.inner().clone();
    let label = window.label().to_owned();
    async move { heartbeat_host_context_from_window(&service, &label, payload).await }
}
#[tauri::command(async)]
pub fn plugin_get_host_ui(
    service: tauri::State<'_, PluginServiceHandle>,
    payload: serde_json::Value,
) -> impl std::future::Future<Output = IpcResult<HostUiSnapshot>> + Send + 'static {
    let service = service.inner().clone();
    async move {
        host_result(
            async {
                host_payload(payload, parse_host_ui_get_request)?;
                service.host_ui_snapshot().await
            }
            .await,
        )
    }
}
macro_rules! host_command {
    ($name:ident, $parser:ident, $operation:ident, $reply:ty) => {
        #[tauri::command(async)]
        pub fn $name(
            service: tauri::State<'_, PluginServiceHandle>,
            payload: serde_json::Value,
        ) -> impl std::future::Future<Output = IpcResult<$reply>> + Send + 'static {
            let service = service.inner().clone();
            async move {
                host_result(
                    async { service.$operation(host_payload(payload, $parser)?).await }.await,
                )
            }
        }
    };
}
host_command!(
    plugin_dismiss_host_ui,
    parse_host_ui_dismiss_request,
    dismiss_host_ui,
    HostUiDismissResult
);
host_command!(
    plugin_execute_contribution,
    parse_execute_contribution_request,
    execute_contribution,
    CommandReply
);

// ── Single floating plugin window ───────────────────────────────────────────
// At most one transparent, always-on-top plugin window exists host-wide. The
// label is fixed so every command can find it; ownership is tracked separately.

pub const FLOATING_LABEL: &str = "plugin-floating";
const FLOATING_DEFAULT_ID: &str = "floating";
const FLOATING_DEFAULT_ENTRY: &str = "index.html";
const FLOATING_DEFAULT_WIDTH: f64 = 240.0;
const FLOATING_DEFAULT_HEIGHT: f64 = 220.0;
const FLOATING_MIN_SIZE: f64 = 80.0;
const FLOATING_MAX_SIZE: f64 = 640.0;
const FLOATING_MAX_ENTRY_BYTES: usize = 256;
const FLOATING_ID_MAX: usize = 64;
const FLOATING_MARGIN: f64 = 24.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FloatingWindowOwner {
    pub plugin_id: String,
    pub view_id: String,
    pub generation: String,
    pub id: String,
}

#[derive(Default)]
pub struct PluginFloatingWindowState(Mutex<Option<FloatingWindowOwner>>);

impl PluginFloatingWindowState {
    pub fn owner(&self) -> Option<FloatingWindowOwner> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }
    pub fn is_active(&self) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .is_some()
    }
    fn owns(&self, plugin_id: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .is_some_and(|owner| owner.plugin_id == plugin_id)
    }
    fn set(&self, owner: FloatingWindowOwner) {
        *self.0.lock().unwrap_or_else(|error| error.into_inner()) = Some(owner);
    }
    fn clear(&self) {
        *self.0.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
}

fn floating_invalid() -> PluginError {
    PluginError::new(PLUGIN_INVALID_REQUEST, "Invalid plugin window request")
}

fn is_safe_floating_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= FLOATING_ID_MAX
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// Rejects traversal, absolute/foreign paths and control characters while
/// keeping an optional `?query` suffix for the plugin router.
fn validate_floating_entry(entry: &str) -> Result<(), PluginError> {
    let path = entry.split('?').next().unwrap_or_default();
    let valid = !entry.is_empty()
        && entry.len() <= FLOATING_MAX_ENTRY_BYTES
        && !path.is_empty()
        && !path.starts_with('/')
        && !entry.contains("..")
        && !entry.contains('\\')
        && !entry.contains("://")
        && !entry.chars().any(|c| c.is_control());
    if valid {
        Ok(())
    } else {
        Err(floating_invalid())
    }
}

fn clamp_floating_size(value: Option<f64>, default: f64) -> f64 {
    match value {
        Some(value) if value.is_finite() => value.clamp(FLOATING_MIN_SIZE, FLOATING_MAX_SIZE),
        _ => default,
    }
}

fn percent_encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for &byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn floating_route_url(request: &FloatingWindowOpen) -> String {
    format!(
        "tauri-index.html#/plugin-floating?pluginId={}&viewId={}&generation={}&entry={}",
        percent_encode(&request.plugin_id),
        percent_encode(&request.view_id),
        percent_encode(&request.generation),
        percent_encode(&request.entry),
    )
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct LogicalWorkArea {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn clamp_position_in_work_area(
    x: f64,
    y: f64,
    win_width: f64,
    win_height: f64,
    area: LogicalWorkArea,
) -> (f64, f64) {
    let max_x = area.x + (area.width - win_width).max(0.0);
    let max_y = area.y + (area.height - win_height).max(0.0);
    (x.clamp(area.x, max_x), y.clamp(area.y, max_y))
}

fn resolve_floating_position(
    requested: Option<(f64, f64)>,
    win_width: f64,
    win_height: f64,
    areas: &[LogicalWorkArea],
) -> Option<(f64, f64)> {
    let primary = *areas.first()?;
    match requested {
        Some((req_x, req_y)) if req_x.is_finite() && req_y.is_finite() => {
            let center_x = req_x + win_width / 2.0;
            let center_y = req_y + win_height / 2.0;
            let target = areas
                .iter()
                .copied()
                .find(|area| {
                    center_x >= area.x
                        && center_x <= area.x + area.width
                        && center_y >= area.y
                        && center_y <= area.y + area.height
                })
                .unwrap_or(primary);
            Some(clamp_position_in_work_area(
                req_x, req_y, win_width, win_height, target,
            ))
        }
        _ => {
            let default_x = primary.x + primary.width - win_width - FLOATING_MARGIN;
            let default_y = primary.y + primary.height - win_height - FLOATING_MARGIN;
            Some(clamp_position_in_work_area(
                default_x, default_y, win_width, win_height, primary,
            ))
        }
    }
}

fn monitor_work_area(monitor: &tauri::Monitor) -> Option<LogicalWorkArea> {
    let scale = monitor.scale_factor();
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let area = monitor.work_area();
    Some(LogicalWorkArea {
        x: area.position.x as f64 / scale,
        y: area.position.y as f64 / scale,
        width: area.size.width as f64 / scale,
        height: area.size.height as f64 / scale,
    })
}

fn collect_monitor_work_areas(app: &tauri::AppHandle) -> Vec<LogicalWorkArea> {
    let mut areas = Vec::new();
    if let Ok(Some(primary)) = app.primary_monitor() {
        if let Some(area) = monitor_work_area(&primary) {
            areas.push(area);
        }
    }
    if let Ok(monitors) = app.available_monitors() {
        for monitor in monitors {
            if let Some(area) = monitor_work_area(&monitor) {
                if !areas.iter().any(|existing| existing == &area) {
                    areas.push(area);
                }
            }
        }
    }
    areas
}

#[derive(Debug, Clone, PartialEq)]
pub struct FloatingWindowOpen {
    pub plugin_id: String,
    pub view_id: String,
    pub generation: String,
    pub id: String,
    pub entry: String,
    pub width: f64,
    pub height: f64,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub transparent: bool,
    pub always_on_top: bool,
    pub click_through: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowOpenRequest {
    plugin_id: String,
    view_id: String,
    generation: String,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    entry: Option<String>,
    #[serde(default)]
    width: Option<f64>,
    #[serde(default)]
    height: Option<f64>,
    #[serde(default)]
    x: Option<f64>,
    #[serde(default)]
    y: Option<f64>,
    #[serde(default)]
    transparent: bool,
    #[serde(default)]
    always_on_top: bool,
    #[serde(default)]
    click_through: bool,
}

fn parse_floating_open(payload: serde_json::Value) -> Result<FloatingWindowOpen, PluginError> {
    let invalid = floating_invalid;
    let request: FloatingWindowOpenRequest =
        serde_json::from_value(payload).map_err(|_| invalid())?;
    if !is_plugin_id(&request.plugin_id) || !is_uuid(&request.generation) {
        return Err(invalid());
    }
    if !is_safe_floating_id(&request.view_id) {
        return Err(invalid());
    }
    let id = request
        .id
        .unwrap_or_else(|| FLOATING_DEFAULT_ID.to_string());
    if !is_safe_floating_id(&id) {
        return Err(invalid());
    }
    let entry = request
        .entry
        .unwrap_or_else(|| FLOATING_DEFAULT_ENTRY.to_string());
    validate_floating_entry(&entry)?;
    let (x, y) = match (request.x, request.y) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => (Some(x), Some(y)),
        (None, None) => (None, None),
        _ => return Err(invalid()),
    };
    Ok(FloatingWindowOpen {
        plugin_id: request.plugin_id,
        view_id: request.view_id,
        generation: request.generation,
        id,
        entry,
        width: clamp_floating_size(request.width, FLOATING_DEFAULT_WIDTH),
        height: clamp_floating_size(request.height, FLOATING_DEFAULT_HEIGHT),
        x,
        y,
        transparent: request.transparent,
        always_on_top: request.always_on_top,
        click_through: request.click_through,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingOpenReply {
    pub opened: bool,
    pub label: String,
    pub id: String,
    pub width: f64,
    pub height: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingCloseReply {
    pub closed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingFocusReply {
    pub focused: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingIgnoreCursorReply {
    pub ignored: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingDragReply {
    pub dragging: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingPositionReply {
    pub x: f64,
    pub y: f64,
}

fn plugin_window_trusted(
    label: &str,
    floating: &PluginFloatingWindowState,
) -> Result<(), PluginError> {
    if label == "main" || (label == FLOATING_LABEL && floating.is_active()) {
        Ok(())
    } else {
        log::warn!(
            target: "se_manager::core",
            "operation=plugin_window rejected=untrusted_window"
        );
        Err(PluginError::new(
            PLUGIN_INVALID_REQUEST,
            "Plugin window requires the main window",
        ))
    }
}

fn verify_floating_caller_label(
    label: &str,
    floating: &PluginFloatingWindowState,
    plugin_id: &str,
) -> Result<(), PluginError> {
    if label == "main" || (label == FLOATING_LABEL && floating.owns(plugin_id)) {
        Ok(())
    } else {
        log::warn!(
            target: "se_manager::core",
            "operation=plugin_floating_window rejected=untrusted_window"
        );
        Err(PluginError::new(
            PLUGIN_INVALID_REQUEST,
            "Plugin window requires the main window",
        ))
    }
}

fn verify_floating_caller(
    window: &tauri::WebviewWindow,
    floating: &PluginFloatingWindowState,
    plugin_id: &str,
) -> Result<(), PluginError> {
    verify_floating_caller_label(window.label(), floating, plugin_id)
}

fn verify_floating_web_open(
    label: &str,
    floating: &PluginFloatingWindowState,
    request: &WebOpenRequest,
) -> Result<(), PluginError> {
    if label == "main" {
        return Ok(());
    }
    if label == FLOATING_LABEL {
        if let Some(owner) = floating.owner() {
            if owner.plugin_id == request.id
                && owner.view_id == request.view_id
                && owner.generation == request.generation
            {
                return Ok(());
            }
        }
    }
    log::warn!(
        target: "se_manager::core",
        "operation=plugin_web_open rejected=untrusted_window"
    );
    Err(PluginError::new(
        PLUGIN_INVALID_REQUEST,
        "Plugin window requires the main window",
    ))
}

/// Closes the tracked floating window (optionally only when `owner` owns it) and
/// always clears the single-owner state.
fn close_floating(
    app: &tauri::AppHandle,
    state: &PluginFloatingWindowState,
    owner: Option<&str>,
) -> bool {
    if let Some(plugin_id) = owner {
        if !state.owns(plugin_id) {
            return false;
        }
    }
    let existed = if let Some(window) = app.get_webview_window(FLOATING_LABEL) {
        let _ = window.destroy();
        true
    } else {
        false
    };
    state.clear();
    existed
}

pub fn close_floating_on_main_destroyed(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<PluginFloatingWindowState>() {
        if close_floating(app, state.inner(), None) {
            log::info!(
                target: "se_manager::core",
                "operation=plugin_floating_window_teardown reason=main_destroyed result=CLOSED"
            );
        }
    }
}

fn finish_floating_open(
    floating: &PluginFloatingWindowState,
    request: FloatingWindowOpen,
) -> IpcResult<FloatingOpenReply> {
    floating.set(FloatingWindowOwner {
        plugin_id: request.plugin_id.clone(),
        view_id: request.view_id.clone(),
        generation: request.generation.clone(),
        id: request.id.clone(),
    });
    log::info!(
        target: "se_manager::core",
        "operation=plugin_window_open_floating plugin_id={} view_id={} id={} width={} height={} transparent={} always_on_top={} click_through={}",
        request.plugin_id,
        request.view_id,
        request.id,
        request.width,
        request.height,
        request.transparent,
        request.always_on_top,
        request.click_through
    );
    IpcResult::success(FloatingOpenReply {
        opened: true,
        label: FLOATING_LABEL.to_string(),
        id: request.id,
        width: request.width,
        height: request.height,
    })
}

#[tauri::command]
pub fn plugin_window_open_floating(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingOpenReply> {
    let request = match parse_floating_open(payload) {
        Ok(request) => request,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    if let Err(error) = verify_floating_caller(&window, floating.inner(), &request.plugin_id) {
        return IpcResult::error(error.message, error.code);
    }
    // At most one floating window: replace any previous owner first.
    close_floating(&app, floating.inner(), None);
    let route = floating_route_url(&request);
    let mut builder = WebviewWindowBuilder::new(
        &app,
        FLOATING_LABEL,
        WebviewUrl::App(PathBuf::from(route.clone())),
    )
    .transparent(request.transparent)
    .decorations(false)
    .shadow(false)
    .always_on_top(request.always_on_top)
    .skip_taskbar(true)
    .resizable(false)
    .inner_size(request.width, request.height);
    let areas = collect_monitor_work_areas(&app);
    let requested_pos = request.x.zip(request.y);
    let clamped_pos =
        resolve_floating_position(requested_pos, request.width, request.height, &areas);
    if let Some((x, y)) = clamped_pos {
        builder = builder.position(x, y);
    }
    match builder.build() {
        Ok(window) => {
            if let Err(error) = window.set_ignore_cursor_events(request.click_through) {
                log::warn!(
                    target: "se_manager::core",
                    "operation=plugin_floating_window_ignore_cursor result=FAILED error={error}"
                );
            }
            finish_floating_open(floating.inner(), request)
        }
        // The previous window can still be tearing down; reuse it instead of failing.
        Err(tauri::Error::WebviewLabelAlreadyExists(_)) => {
            let Some(existing) = app.get_webview_window(FLOATING_LABEL) else {
                return IpcResult::error("Plugin window is already open", PLUGIN_INVALID_REQUEST);
            };
            let target = existing.url().ok().and_then(|base| base.join(&route).ok());
            let Some(target) = target else {
                return IpcResult::error("Unable to open plugin window", PLUGIN_INVALID_REQUEST);
            };
            if let Err(error) = existing.navigate(target) {
                return IpcResult::error(
                    format!("Unable to open plugin window: {error}"),
                    PLUGIN_INVALID_REQUEST,
                );
            }
            let _ = existing.set_always_on_top(request.always_on_top);
            let _ = existing.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                request.width,
                request.height,
            )));
            if let Some((x, y)) = clamped_pos {
                let _ = existing
                    .set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
            }
            let _ = existing.set_ignore_cursor_events(request.click_through);
            finish_floating_open(floating.inner(), request)
        }
        Err(error) => IpcResult::error(
            format!("Unable to open plugin window: {error}"),
            PLUGIN_INVALID_REQUEST,
        ),
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowCloseRequest {
    plugin_id: String,
    #[serde(default)]
    id: Option<String>,
}

#[tauri::command]
pub fn plugin_window_close_floating(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingCloseReply> {
    let request: FloatingWindowCloseRequest = match serde_json::from_value(payload) {
        Ok(request) => request,
        Err(_) => return IpcResult::error("Invalid plugin window request", PLUGIN_INVALID_REQUEST),
    };
    if !is_plugin_id(&request.plugin_id)
        || request
            .id
            .as_deref()
            .is_some_and(|id| !is_safe_floating_id(id))
    {
        return IpcResult::error("Invalid plugin window request", PLUGIN_INVALID_REQUEST);
    }
    let from_main = window.label() == "main";
    if let Err(error) = verify_floating_caller(&window, floating.inner(), &request.plugin_id) {
        return IpcResult::error(error.message, error.code);
    }
    let closed = close_floating(
        &app,
        floating.inner(),
        if from_main {
            None
        } else {
            Some(&request.plugin_id)
        },
    );
    IpcResult::success(FloatingCloseReply { closed })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowFocusMainRequest {
    plugin_id: String,
    #[serde(default)]
    view_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[tauri::command]
pub fn plugin_window_focus_main(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingFocusReply> {
    let request: FloatingWindowFocusMainRequest = match serde_json::from_value(payload) {
        Ok(request) => request,
        Err(_) => return IpcResult::error("Invalid plugin window request", PLUGIN_INVALID_REQUEST),
    };
    if !is_plugin_id(&request.plugin_id)
        || request
            .view_id
            .as_deref()
            .is_some_and(|view| !is_safe_floating_id(view))
        || request.session_id.as_deref().is_some_and(|session| {
            !(1..=128).contains(&session.chars().count()) || session.chars().any(|c| c.is_control())
        })
    {
        return IpcResult::error("Invalid plugin window request", PLUGIN_INVALID_REQUEST);
    }
    if let Err(error) = verify_floating_caller(&window, floating.inner(), &request.plugin_id) {
        return IpcResult::error(error.message, error.code);
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
    let _ = app.emit(
        "plugin:focus-main",
        serde_json::json!({
            "pluginId": request.plugin_id,
            "viewId": request.view_id,
            "sessionId": request.session_id,
        }),
    );
    log::info!(target: "se_manager::core", "operation=plugin_window_focus_main result=FOCUSED");
    IpcResult::success(FloatingFocusReply { focused: true })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowCursorRequest {
    plugin_id: String,
    ignore: bool,
}

#[tauri::command]
pub fn plugin_window_set_ignore_cursor_events(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingIgnoreCursorReply> {
    let request: FloatingWindowCursorRequest = match serde_json::from_value(payload) {
        Ok(request) => request,
        Err(_) => return IpcResult::error("Invalid plugin window request", PLUGIN_INVALID_REQUEST),
    };
    if !is_plugin_id(&request.plugin_id) {
        return IpcResult::error("Invalid plugin window request", PLUGIN_INVALID_REQUEST);
    }
    if let Err(error) = verify_floating_caller(&window, floating.inner(), &request.plugin_id) {
        return IpcResult::error(error.message, error.code);
    }
    if !floating.owns(&request.plugin_id) {
        return IpcResult::error(
            "Plugin window is not owned by this plugin",
            PLUGIN_INVALID_REQUEST,
        );
    }
    let Some(target) = app.get_webview_window(FLOATING_LABEL) else {
        return IpcResult::error("Plugin window is not open", PLUGIN_INVALID_REQUEST);
    };
    match target.set_ignore_cursor_events(request.ignore) {
        Ok(()) => IpcResult::success(FloatingIgnoreCursorReply {
            ignored: request.ignore,
        }),
        Err(error) => IpcResult::error(
            format!("Unable to update cursor events: {error}"),
            PLUGIN_INVALID_REQUEST,
        ),
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowOwnerOnlyRequest {
    plugin_id: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowSetPositionRequest {
    plugin_id: String,
    x: f64,
    y: f64,
}

fn parse_floating_owner_only(payload: serde_json::Value) -> Result<String, PluginError> {
    let request: FloatingWindowOwnerOnlyRequest =
        serde_json::from_value(payload).map_err(|_| floating_invalid())?;
    if !is_plugin_id(&request.plugin_id) {
        return Err(floating_invalid());
    }
    Ok(request.plugin_id)
}

fn parse_floating_set_position(
    payload: serde_json::Value,
) -> Result<(String, f64, f64), PluginError> {
    let request: FloatingWindowSetPositionRequest =
        serde_json::from_value(payload).map_err(|_| floating_invalid())?;
    if !is_plugin_id(&request.plugin_id) || !request.x.is_finite() || !request.y.is_finite() {
        return Err(floating_invalid());
    }
    Ok((request.plugin_id, request.x, request.y))
}

fn verify_owned_floating_action(
    label: &str,
    floating: &PluginFloatingWindowState,
    plugin_id: &str,
) -> Result<(), PluginError> {
    verify_floating_caller_label(label, floating, plugin_id)?;
    if !floating.owns(plugin_id) {
        return Err(PluginError::new(
            PLUGIN_INVALID_REQUEST,
            "Plugin window is not owned by this plugin",
        ));
    }
    Ok(())
}

#[tauri::command]
pub fn plugin_window_start_dragging(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingDragReply> {
    let plugin_id = match parse_floating_owner_only(payload) {
        Ok(plugin_id) => plugin_id,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    if let Err(error) = verify_owned_floating_action(window.label(), floating.inner(), &plugin_id) {
        return IpcResult::error(error.message, error.code);
    }
    let Some(target) = app.get_webview_window(FLOATING_LABEL) else {
        return IpcResult::error("Plugin window is not open", PLUGIN_INVALID_REQUEST);
    };
    match target.start_dragging() {
        Ok(()) => {
            log::debug!(
                target: "se_manager::core",
                "operation=plugin_window_start_dragging plugin_id={plugin_id} result=STARTED"
            );
            IpcResult::success(FloatingDragReply { dragging: true })
        }
        Err(error) => {
            log::warn!(
                target: "se_manager::core",
                "operation=plugin_window_start_dragging plugin_id={plugin_id} result=FAILED error={error}"
            );
            IpcResult::error(
                format!("Unable to drag plugin window: {error}"),
                PLUGIN_INVALID_REQUEST,
            )
        }
    }
}

#[tauri::command]
pub fn plugin_window_get_position(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingPositionReply> {
    let plugin_id = match parse_floating_owner_only(payload) {
        Ok(plugin_id) => plugin_id,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    if let Err(error) = verify_owned_floating_action(window.label(), floating.inner(), &plugin_id) {
        return IpcResult::error(error.message, error.code);
    }
    let Some(target) = app.get_webview_window(FLOATING_LABEL) else {
        return IpcResult::error("Plugin window is not open", PLUGIN_INVALID_REQUEST);
    };
    let scale = target
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    match target.outer_position() {
        Ok(pos) => IpcResult::success(FloatingPositionReply {
            x: (pos.x as f64 / scale).round(),
            y: (pos.y as f64 / scale).round(),
        }),
        Err(error) => {
            log::warn!(
                target: "se_manager::core",
                "operation=plugin_window_get_position plugin_id={plugin_id} result=FAILED error={error}"
            );
            IpcResult::error(
                format!("Unable to read plugin window position: {error}"),
                PLUGIN_INVALID_REQUEST,
            )
        }
    }
}

#[tauri::command]
pub fn plugin_window_set_position(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingPositionReply> {
    let (plugin_id, req_x, req_y) = match parse_floating_set_position(payload) {
        Ok(parsed) => parsed,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    if let Err(error) = verify_owned_floating_action(window.label(), floating.inner(), &plugin_id) {
        return IpcResult::error(error.message, error.code);
    }
    let Some(target) = app.get_webview_window(FLOATING_LABEL) else {
        return IpcResult::error("Plugin window is not open", PLUGIN_INVALID_REQUEST);
    };
    let scale = target
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let (win_w, win_h) = target
        .outer_size()
        .ok()
        .map(|size| (size.width as f64 / scale, size.height as f64 / scale))
        .unwrap_or((FLOATING_DEFAULT_WIDTH, FLOATING_DEFAULT_HEIGHT));
    let areas = collect_monitor_work_areas(&app);
    let (x, y) = resolve_floating_position(Some((req_x, req_y)), win_w, win_h, &areas)
        .unwrap_or((req_x.max(0.0), req_y.max(0.0)));
    match target.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y))) {
        Ok(()) => IpcResult::success(FloatingPositionReply { x, y }),
        Err(error) => {
            log::warn!(
                target: "se_manager::core",
                "operation=plugin_window_set_position plugin_id={plugin_id} result=FAILED error={error}"
            );
            IpcResult::error(
                format!("Unable to move plugin window: {error}"),
                PLUGIN_INVALID_REQUEST,
            )
        }
    }
}

/// GUI addition to the frozen Core reply: W4 uses `url` on every platform.
#[derive(Serialize)]
pub struct PluginWebOpenReply {
    #[serde(flatten)]
    session: WebOpenReply,
    url: String,
}

#[tauri::command(async)]
pub fn plugin_web_open(
    window: tauri::WebviewWindow,
    service: tauri::State<'_, PluginServiceHandle>,
    sessions: tauri::State<'_, std::sync::Arc<crate::plugin_ui_protocol::PluginUiSessions>>,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> impl std::future::Future<Output = IpcResult<PluginWebOpenReply>> + Send + 'static {
    let service = service.inner().clone();
    let sessions = sessions.inner().clone();
    let label = window.label().to_owned();
    let request = host_payload(payload, parse_web_open_request);
    let trusted = match &request {
        Ok(parsed) => verify_floating_web_open(&label, floating.inner(), parsed),
        Err(_) => plugin_window_trusted(&label, floating.inner()),
    };
    async move {
        host_result(
            async {
                trusted?;
                let session = service.web_open(request?).await?;
                sessions.insert(&session)?;
                let url = crate::plugin_ui_protocol::session_url(&session);
                Ok(PluginWebOpenReply { session, url })
            }
            .await,
        )
    }
}

#[tauri::command(async)]
pub fn plugin_web_close(
    window: tauri::WebviewWindow,
    service: tauri::State<'_, PluginServiceHandle>,
    sessions: tauri::State<'_, std::sync::Arc<crate::plugin_ui_protocol::PluginUiSessions>>,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> impl std::future::Future<Output = IpcResult<WebCloseReply>> + Send + 'static {
    let service = service.inner().clone();
    let sessions = sessions.inner().clone();
    let label = window.label().to_owned();
    let trusted = plugin_window_trusted(&label, floating.inner());
    async move {
        host_result(
            async {
                trusted?;
                let request = host_payload(payload, parse_web_close_request)?;
                sessions.remove(&request.session_id);
                service.web_close(request).await
            }
            .await,
        )
    }
}

// Only the trusted main renderer can use these adapters; plugin frames have no Tauri IPC.
macro_rules! web_command {
    ($name:ident, $parser:path, $operation:ident, $reply:ty) => {
        #[tauri::command(async)]
        pub fn $name(
            window: tauri::WebviewWindow,
            service: tauri::State<'_, PluginServiceHandle>,
            payload: serde_json::Value,
        ) -> impl std::future::Future<Output = IpcResult<$reply>> + Send + 'static {
            let service = service.inner().clone();
            let label = window.label().to_owned();
            async move {
                host_result(
                    async {
                        require_main_window(&label)?;
                        service.$operation(host_payload(payload, $parser)?).await
                    }
                    .await,
                )
            }
        }
    };
}
// Web adapters additionally accept the tracked floating window so a plugin's
// desktop window can broker its own asset/HTTP reads.
macro_rules! floating_web_command {
    ($name:ident, $parser:path, $operation:ident, $reply:ty) => {
        #[tauri::command(async)]
        pub fn $name(
            window: tauri::WebviewWindow,
            service: tauri::State<'_, PluginServiceHandle>,
            floating: tauri::State<'_, PluginFloatingWindowState>,
            payload: serde_json::Value,
        ) -> impl std::future::Future<Output = IpcResult<$reply>> + Send + 'static {
            let service = service.inner().clone();
            let label = window.label().to_owned();
            let trusted = plugin_window_trusted(&label, floating.inner());
            async move {
                host_result(
                    async {
                        trusted?;
                        service.$operation(host_payload(payload, $parser)?).await
                    }
                    .await,
                )
            }
        }
    };
}
floating_web_command!(
    plugin_web_read,
    parse_web_read_request,
    web_read,
    WebReadReply
);
floating_web_command!(
    plugin_web_request,
    parse_web_request,
    web_request,
    serde_json::Value
);
web_command!(
    plugin_process_list,
    parse_process_list_request,
    process_list,
    ProcessListReply
);
web_command!(
    plugin_process_logs,
    parse_process_logs_request,
    process_logs,
    HostProcessLogsReply
);
web_command!(
    plugin_process_control,
    parse_process_control_request,
    process_control,
    HostProcessStatus
);

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn non_main_window_cannot_publish_host_context() {
        let service = PluginServiceHandle::default();
        for label in ["secondary", "", "main-other"] {
            let result =
                publish_host_context_from_window(&service, label, serde_json::json!({})).await;
            assert_eq!(result.code.as_deref(), Some(PLUGIN_INVALID_REQUEST));
            let result =
                heartbeat_host_context_from_window(&service, label, serde_json::json!({})).await;
            assert_eq!(result.code.as_deref(), Some(PLUGIN_INVALID_REQUEST));
        }
        assert!(require_main_window("main").is_ok());
        let result = heartbeat_host_context_from_window(
            &service,
            "main",
            serde_json::json!({"sourceId": uuid::Uuid::new_v4().to_string()}),
        )
        .await;
        assert_eq!(result.code.as_deref(), Some(PLUGIN_CORE_UNAVAILABLE));
    }

    #[test]
    fn malformed_host_payload_diagnostics_are_static() {
        let error = host_payload(
            serde_json::json!({"sourceId": "private-value", "private-key": "secret"}),
            parse_host_context_heartbeat_request,
        )
        .unwrap_err();
        assert_eq!(error.code, PLUGIN_INVALID_REQUEST);
        assert_eq!(error.message, "Invalid plugin request");
    }
    #[tokio::test]
    async fn unavailable_service_is_managed_without_loading_plugins() {
        let service = PluginServiceHandle::default();
        let result: IpcResult<PluginSnapshot> = call(&service, METHOD_LIST, ListRequest {}).await;
        assert!(!result.success);
        assert_eq!(result.code.as_deref(), Some(PLUGIN_CORE_UNAVAILABLE));
    }

    fn floating_base() -> serde_json::Value {
        serde_json::json!({
            "pluginId": "qin.board",
            "viewId": "qin-board",
            "generation": "22222222-2222-4222-8222-222222222222",
        })
    }

    #[test]
    fn floating_open_request_defaults_clamps_and_routes() {
        let request = parse_floating_open(floating_base()).unwrap();
        assert_eq!(request.id, "floating");
        assert_eq!(request.entry, "index.html");
        assert_eq!((request.width, request.height), (240.0, 220.0));
        assert!(!request.transparent && !request.always_on_top && !request.click_through);

        let mut payload = floating_base();
        payload["id"] = serde_json::json!("commander-pet");
        payload["entry"] = serde_json::json!("index.html?view=pet");
        payload["width"] = serde_json::json!(10.0);
        payload["height"] = serde_json::json!(9_999.0);
        payload["transparent"] = serde_json::json!(true);
        payload["alwaysOnTop"] = serde_json::json!(true);
        payload["clickThrough"] = serde_json::json!(true);
        let clamped = parse_floating_open(payload).unwrap();
        assert_eq!(clamped.id, "commander-pet");
        assert_eq!(clamped.entry, "index.html?view=pet");
        assert_eq!((clamped.width, clamped.height), (80.0, 640.0));
        assert!(clamped.transparent && clamped.always_on_top && clamped.click_through);

        let route = floating_route_url(&clamped);
        assert!(route.starts_with(
            "tauri-index.html#/plugin-floating?pluginId=qin.board&viewId=qin-board&generation="
        ));
        assert!(route.ends_with("&entry=index.html%3Fview%3Dpet"), "{route}");
    }

    #[test]
    fn floating_open_request_rejects_unsafe_values() {
        for entry in [
            "../secret",
            "/index.html",
            "ui\\index.html",
            "http://evil",
            "index.html\n",
        ] {
            let mut payload = floating_base();
            payload["entry"] = serde_json::json!(entry);
            assert!(parse_floating_open(payload).is_err(), "{entry}");
        }
        for (key, value) in [
            ("id", serde_json::json!("bad/id")),
            ("viewId", serde_json::json!("")),
            ("generation", serde_json::json!("not-a-uuid")),
            ("pluginId", serde_json::json!("Qin.Board")),
            ("extra", serde_json::json!(true)),
        ] {
            let mut payload = floating_base();
            payload[key] = value;
            assert!(parse_floating_open(payload).is_err(), "{key}");
        }
    }

    #[test]
    fn floating_capability_manifest_is_least_privilege_and_isolated_from_main() {
        let default_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("default.json must parse");
        assert_eq!(
            default_cap["windows"],
            serde_json::json!(["main"]),
            "default.json must stay strictly scoped to main and never include plugin-floating"
        );

        let floating_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/plugin-floating.json"))
                .expect("plugin-floating.json must parse");
        assert_eq!(floating_cap["identifier"], "plugin-floating");
        assert_eq!(floating_cap["local"], serde_json::json!(true));
        assert!(
            floating_cap.get("remote").is_none(),
            "plugin-floating capability must never grant remote/iframe URL origins"
        );
        assert_eq!(floating_cap["windows"], serde_json::json!([FLOATING_LABEL]));
        assert_eq!(
            floating_cap["permissions"],
            serde_json::json!(["core:event:allow-listen", "core:event:allow-unlisten"])
        );
    }

    #[tokio::test]
    async fn floating_window_caller_and_web_open_boundaries_are_enforced() {
        let state = PluginFloatingWindowState::default();
        let owner = FloatingWindowOwner {
            plugin_id: "org.qincode.board".to_string(),
            view_id: "qin-board".to_string(),
            generation: "22222222-2222-4222-8222-222222222222".to_string(),
            id: "commander-pet".to_string(),
        };

        // Inactive floating window cannot act even for its own plugin.
        assert!(verify_floating_caller_label(FLOATING_LABEL, &state, &owner.plugin_id).is_err());

        state.set(owner.clone());

        // Positive: main and the active floating owner are allowed.
        assert!(verify_floating_caller_label("main", &state, &owner.plugin_id).is_ok());
        assert!(verify_floating_caller_label(FLOATING_LABEL, &state, &owner.plugin_id).is_ok());

        // Negative: mismatched plugin or any third window is rejected even while floating is active.
        assert!(verify_floating_caller_label(FLOATING_LABEL, &state, "org.other.plugin").is_err());
        for third_window in ["secondary", "", "plugin-floating-2"] {
            assert!(
                verify_floating_caller_label(third_window, &state, &owner.plugin_id).is_err(),
                "third window {third_window:?} must be rejected"
            );
        }

        // Web open boundary: floating window can ONLY open its own (plugin_id, view_id, generation).
        let exact = WebOpenRequest {
            id: owner.plugin_id.clone(),
            view_id: owner.view_id.clone(),
            generation: owner.generation.clone(),
        };
        assert!(verify_floating_web_open("main", &state, &exact).is_ok());
        assert!(verify_floating_web_open(FLOATING_LABEL, &state, &exact).is_ok());

        for mismatched in [
            WebOpenRequest {
                id: "org.other.plugin".to_string(),
                ..exact.clone()
            },
            WebOpenRequest {
                view_id: "other-view".to_string(),
                ..exact.clone()
            },
            WebOpenRequest {
                generation: "99999999-9999-4999-8999-999999999999".to_string(),
                ..exact.clone()
            },
        ] {
            assert!(verify_floating_web_open(FLOATING_LABEL, &state, &mismatched).is_err());
        }
        assert!(verify_floating_web_open("secondary", &state, &exact).is_err());

        // Floating window is still rejected by main-only host context publishing commands.
        let service = PluginServiceHandle::default();
        assert_eq!(
            publish_host_context_from_window(&service, FLOATING_LABEL, serde_json::json!({}))
                .await
                .code
                .as_deref(),
            Some(PLUGIN_INVALID_REQUEST)
        );
        assert_eq!(
            heartbeat_host_context_from_window(&service, FLOATING_LABEL, serde_json::json!({}))
                .await
                .code
                .as_deref(),
            Some(PLUGIN_INVALID_REQUEST)
        );
    }

    #[test]
    fn floating_drag_and_position_requests_enforce_strict_payloads_and_ownership() {
        // Positive request parsing
        assert_eq!(
            parse_floating_owner_only(serde_json::json!({"pluginId": "org.qincode.board"}))
                .unwrap(),
            "org.qincode.board"
        );
        assert_eq!(
            parse_floating_set_position(serde_json::json!({
                "pluginId": "org.qincode.board",
                "x": 120.5,
                "y": 340.0
            }))
            .unwrap(),
            ("org.qincode.board".to_string(), 120.5, 340.0)
        );

        // Negative request parsing: invalid pluginId, extra fields, missing or non-finite coords
        for bad in [
            serde_json::json!({}),
            serde_json::json!({"pluginId": "Bad.Upper"}),
            serde_json::json!({"pluginId": "org.qincode.board", "extra": 1}),
        ] {
            assert!(parse_floating_owner_only(bad).is_err());
        }
        for bad_pos in [
            serde_json::json!({"pluginId": "org.qincode.board", "x": 100.0}),
            serde_json::json!({"pluginId": "org.qincode.board", "y": 100.0}),
            serde_json::json!({"pluginId": "org.qincode.board", "x": "100", "y": 20.0}),
            serde_json::json!({"pluginId": "org.qincode.board", "x": 10.0, "y": 20.0, "extra": true}),
            serde_json::json!({"pluginId": "Bad.Upper", "x": 10.0, "y": 20.0}),
        ] {
            assert!(parse_floating_set_position(bad_pos).is_err());
        }

        // openFloating rejects half-specified coordinates and accepts paired finite coords
        let mut half_pos = floating_base();
        half_pos["x"] = serde_json::json!(120.0);
        assert!(parse_floating_open(half_pos).is_err());
        let mut full_pos = floating_base();
        full_pos["x"] = serde_json::json!(120.0);
        full_pos["y"] = serde_json::json!(80.0);
        let parsed = parse_floating_open(full_pos).unwrap();
        assert_eq!((parsed.x, parsed.y), (Some(120.0), Some(80.0)));

        // Ownership & caller boundary for start_dragging / get_position / set_position
        let state = PluginFloatingWindowState::default();
        assert!(verify_owned_floating_action(FLOATING_LABEL, &state, "org.qincode.board").is_err());
        assert!(verify_owned_floating_action("main", &state, "org.qincode.board").is_err());

        state.set(FloatingWindowOwner {
            plugin_id: "org.qincode.board".to_string(),
            view_id: "qin-board".to_string(),
            generation: "22222222-2222-4222-8222-222222222222".to_string(),
            id: "commander-pet".to_string(),
        });

        // Positive: owning plugin from floating window or main
        assert!(verify_owned_floating_action(FLOATING_LABEL, &state, "org.qincode.board").is_ok());
        assert!(verify_owned_floating_action("main", &state, "org.qincode.board").is_ok());
        // Negative: different plugin even from main or floating, or any third window
        assert!(verify_owned_floating_action("main", &state, "org.other.plugin").is_err());
        assert!(verify_owned_floating_action(FLOATING_LABEL, &state, "org.other.plugin").is_err());
        for third_window in ["secondary", "", "plugin-floating-2"] {
            assert!(
                verify_owned_floating_action(third_window, &state, "org.qincode.board").is_err()
            );
        }
    }

    #[test]
    fn floating_position_is_clamped_safely_within_visible_monitor_work_areas() {
        let primary = LogicalWorkArea {
            x: 0.0,
            y: 25.0,
            width: 1440.0,
            height: 875.0,
        };
        let secondary = LogicalWorkArea {
            x: 1440.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        let areas = [primary, secondary];

        // Default position sits at primary bottom-right with margin
        assert_eq!(
            resolve_floating_position(None, 240.0, 220.0, &areas),
            Some((1176.0, 656.0))
        );
        // Valid in-bounds position on secondary monitor is preserved
        assert_eq!(
            resolve_floating_position(Some((1600.0, 200.0)), 240.0, 220.0, &areas),
            Some((1600.0, 200.0))
        );
        // Negative / off-screen / under-menubar coordinates clamp onto primary visible work area
        assert_eq!(
            resolve_floating_position(Some((-500.0, -300.0)), 240.0, 220.0, &areas),
            Some((0.0, 25.0))
        );
        // Far off-screen coordinates (e.g., unplugged monitor) clamp back onto primary work area
        assert_eq!(
            resolve_floating_position(Some((9999.0, 9999.0)), 240.0, 220.0, &[primary]),
            Some((1200.0, 680.0))
        );
        // Non-finite inputs fall back safely to default bottom-right
        assert_eq!(
            resolve_floating_position(Some((f64::NAN, 100.0)), 240.0, 220.0, &[primary]),
            Some((1176.0, 656.0))
        );
        // Empty monitor list yields None safely without panic
        assert_eq!(
            resolve_floating_position(Some((10.0, 10.0)), 240.0, 220.0, &[]),
            None
        );
    }
}
