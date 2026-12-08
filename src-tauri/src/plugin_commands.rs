//! GUI-only RPC adapters. This module never constructs a PluginHost or loads a library.
use crate::commands::IpcResult;
use crate::core::plugin::{
    parse_process_control_request, parse_process_list_request, parse_process_logs_request,
    ProcessListReply,
};
use crate::core::PluginServiceHandle;
use se_plugin_protocol::*;
use serde::{de::DeserializeOwned, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

#[path = "plugin_window_hit_test.rs"]
pub mod hit_test;
pub use hit_test::{HitRect, PluginHitTestState};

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
        if close_floating_for_plugin(app, state.inner(), plugin_id) > 0 {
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

// ── Multi-window floating plugin windows ────────────────────────────────────
// Each plugin may own up to FLOATING_MAX_PER_PLUGIN transparent, always-on-top
// floating windows (up to FLOATING_MAX_TOTAL host-wide). Default `id == "floating"`
// retains the legacy `FLOATING_LABEL` (`"plugin-floating"`) for full backwards
// compatibility; additional named windows use deterministic safe labels
// `"plugin-floating--<8-char-plugin-hash>--<id>"`.

pub const FLOATING_LABEL: &str = "plugin-floating";
const FLOATING_DEFAULT_ID: &str = "floating";
const FLOATING_DEFAULT_ENTRY: &str = "index.html";
const FLOATING_DEFAULT_WIDTH: f64 = 240.0;
const FLOATING_DEFAULT_HEIGHT: f64 = 220.0;
const FLOATING_MIN_SIZE: f64 = 48.0;
const FLOATING_MAX_SIZE: f64 = 640.0;
const FLOATING_MAX_ENTRY_BYTES: usize = 256;
const FLOATING_ID_MAX: usize = 64;
const FLOATING_MARGIN: f64 = 24.0;
const FLOATING_MAX_PER_PLUGIN: usize = 4;
const FLOATING_MAX_TOTAL: usize = 8;

pub const PLUGIN_POPUP_MENU_PREFIX: &str = "se-plugin-popup:";
const POPUP_MENU_MAX_ITEMS: usize = 64;
const POPUP_MENU_MAX_DEPTH: usize = 3;
const POPUP_MENU_TEXT_MAX_CHARS: usize = 128;
const POPUP_MENU_DISMISS_GRACE_MS: u64 = 150;
const POPUP_MENU_TIMEOUT_SECS: u64 = 60;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FloatingWindowOwner {
    pub plugin_id: String,
    pub view_id: String,
    pub generation: String,
    pub id: String,
}

#[derive(Default)]
pub struct PluginFloatingWindowState(Mutex<HashMap<String, FloatingWindowOwner>>);

impl PluginFloatingWindowState {
    pub fn owner(&self) -> Option<FloatingWindowOwner> {
        self.owner_for_label(FLOATING_LABEL)
    }
    pub fn owner_for_label(&self, label: &str) -> Option<FloatingWindowOwner> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(label)
            .cloned()
    }
    pub fn is_active(&self) -> bool {
        !self
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .is_empty()
    }
    pub fn is_active_label(&self, label: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .contains_key(label)
    }
    fn owns_label(&self, label: &str, plugin_id: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(label)
            .is_some_and(|owner| owner.plugin_id == plugin_id)
    }
    fn can_open(&self, label: &str, plugin_id: &str) -> Result<(), PluginError> {
        let map = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let replacing = map.contains_key(label);
        let replacing_same_plugin = map
            .get(label)
            .is_some_and(|owner| owner.plugin_id == plugin_id);
        let plugin_count = map
            .values()
            .filter(|owner| owner.plugin_id == plugin_id)
            .count();
        if !replacing && map.len() >= FLOATING_MAX_TOTAL {
            return Err(PluginError::new(
                PLUGIN_INVALID_REQUEST,
                "Floating window host limit reached",
            ));
        }
        if !replacing_same_plugin && plugin_count >= FLOATING_MAX_PER_PLUGIN {
            return Err(PluginError::new(
                PLUGIN_INVALID_REQUEST,
                "Floating window per-plugin limit reached",
            ));
        }
        Ok(())
    }
    fn set_label(&self, label: String, owner: FloatingWindowOwner) {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(label, owner);
    }
    fn remove_label(&self, label: &str) -> Option<FloatingWindowOwner> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(label)
    }
    fn remove_all_for_plugin(&self, plugin_id: &str) -> Vec<String> {
        let mut map = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let labels: Vec<String> = map
            .iter()
            .filter(|(_, owner)| owner.plugin_id == plugin_id)
            .map(|(label, _)| label.clone())
            .collect();
        for label in &labels {
            map.remove(label);
        }
        labels
    }
    fn remove_all(&self) -> Vec<String> {
        let mut map = self.0.lock().unwrap_or_else(|error| error.into_inner());
        map.drain().map(|(label, _)| label).collect()
    }
}

fn plugin_hash_8(plugin_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(plugin_id.as_bytes());
    hex::encode(&digest[..4])
}

/// Computes the deterministic, Tauri-safe window label for a plugin floating window.
/// Default `id == "floating"` maps to `FLOATING_LABEL` (`"plugin-floating"`);
/// all other ids map to `"plugin-floating--<8-char-plugin-hash>--<id>"`.
pub fn floating_window_label(plugin_id: &str, id: &str) -> String {
    if id == FLOATING_DEFAULT_ID {
        FLOATING_LABEL.to_string()
    } else {
        format!("{FLOATING_LABEL}--{}--{id}", plugin_hash_8(plugin_id))
    }
}

fn resolve_target_label(caller_label: &str, plugin_id: &str, id: Option<&str>) -> String {
    match id {
        Some(id) => floating_window_label(plugin_id, id),
        None if caller_label == "main" => FLOATING_LABEL.to_string(),
        None => caller_label.to_string(),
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

fn is_safe_floating_window_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= FLOATING_ID_MAX
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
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
        "tauri-index.html#/plugin-floating?pluginId={}&viewId={}&generation={}&entry={}&windowId={}",
        percent_encode(&request.plugin_id),
        percent_encode(&request.view_id),
        percent_encode(&request.generation),
        percent_encode(&request.entry),
        percent_encode(&request.id),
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

/// Clamp a user-repositioned floating window inside full monitor bounds:
/// - Horizontally keep the full window onscreen so expanded bubbles never clip off-edge.
/// - Vertically keep top below the menu bar (`area.y`), while allowing placement down into
///   the bottom Dock area so at least `min(win_height, 48px)` remains visible instead of
///   forcibly yanking a bottom-parked pet upward by ~137px whenever a bubble opens/closes.
fn clamp_position_in_full_monitor(
    x: f64,
    y: f64,
    win_width: f64,
    win_height: f64,
    area: LogicalWorkArea,
) -> (f64, f64) {
    let max_x = area.x + (area.width - win_width).max(0.0);
    let visible_tail = win_height.min(48.0);
    let max_y = area.y + (area.height - visible_tail).max(0.0);
    (x.clamp(area.x, max_x), y.clamp(area.y, max_y))
}

fn resolve_floating_bounds_position(
    requested: (f64, f64),
    win_width: f64,
    win_height: f64,
    areas: &[LogicalWorkArea],
) -> Option<(f64, f64)> {
    let primary = *areas.first()?;
    let (req_x, req_y) = requested;
    if !req_x.is_finite() || !req_y.is_finite() {
        return None;
    }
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
    Some(clamp_position_in_full_monitor(
        req_x, req_y, win_width, win_height, target,
    ))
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

fn monitor_full_bounds(monitor: &tauri::Monitor) -> Option<LogicalWorkArea> {
    let scale = monitor.scale_factor();
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let pos = monitor.position();
    let size = monitor.size();
    let work = monitor.work_area();
    let x = pos.x as f64 / scale;
    let full_top = pos.y as f64 / scale;
    let full_bottom = (pos.y + size.height as i32) as f64 / scale;
    // Keep top safely below the menu bar while extending bottom through the full screen
    // (including the Dock zone on macOS) so user-dragged pets stay where dropped.
    let top = (work.position.y as f64 / scale).max(full_top);
    let height = (full_bottom - top).max(1.0);
    Some(LogicalWorkArea {
        x,
        y: top,
        width: size.width as f64 / scale,
        height,
    })
}

fn collect_monitor_full_bounds(app: &tauri::AppHandle) -> Vec<LogicalWorkArea> {
    let mut areas = Vec::new();
    if let Ok(Some(primary)) = app.primary_monitor() {
        if let Some(area) = monitor_full_bounds(&primary) {
            areas.push(area);
        }
    }
    if let Ok(monitors) = app.available_monitors() {
        for monitor in monitors {
            if let Some(area) = monitor_full_bounds(&monitor) {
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
    if !is_safe_floating_window_id(&id) {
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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingCursorReply {
    pub x: f64,
    pub y: f64,
    pub window_x: f64,
    pub window_y: f64,
    pub window_width: f64,
    pub window_height: f64,
    pub dx: f64,
    pub dy: f64,
    pub distance: f64,
    pub angle: f64,
    pub inside: bool,
}

#[must_use]
pub fn compute_floating_cursor_reply(
    cursor: (f64, f64),
    win_pos: (f64, f64),
    win_size: (f64, f64),
) -> FloatingCursorReply {
    let (x, y) = cursor;
    let (window_x, window_y) = win_pos;
    let window_width = win_size.0.max(0.0);
    let window_height = win_size.1.max(0.0);
    let center_x = window_x + window_width / 2.0;
    let center_y = window_y + window_height / 2.0;
    let dx = x - center_x;
    let dy = y - center_y;
    let distance = dx.hypot(dy);
    let angle = dy.atan2(dx);
    let inside = x >= window_x
        && x <= window_x + window_width
        && y >= window_y
        && y <= window_y + window_height;
    FloatingCursorReply {
        x,
        y,
        window_x,
        window_y,
        window_width,
        window_height,
        dx,
        dy,
        distance,
        angle,
        inside,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingBoundsReply {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingHitRectsReply {
    pub active: bool,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatingPopupMenuReply {
    pub selected: bool,
    pub action_id: Option<String>,
}

fn plugin_window_trusted(
    label: &str,
    floating: &PluginFloatingWindowState,
) -> Result<(), PluginError> {
    if label == "main" || floating.is_active_label(label) {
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
    if label == "main" || floating.owns_label(label, plugin_id) {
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
    if let Some(owner) = floating.owner_for_label(label) {
        if owner.plugin_id == request.id
            && owner.view_id == request.view_id
            && owner.generation == request.generation
        {
            return Ok(());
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

fn clear_window_side_state(app: &tauri::AppHandle, label: &str) {
    if let Some(hit_test) = app.try_state::<PluginHitTestState>() {
        hit_test.clear_window(label);
    }
    if let Some(popup_menus) = app.try_state::<PluginPopupMenuState>() {
        popup_menus.cancel_for_window(label);
    }
}

/// macOS `NSStatusWindowLevel` (`kCGStatusWindowLevel = 25`): renders above
/// macOS Dock (`kCGDockWindowLevel = 20`) while staying well below native
/// `NSMenu` (`NSPopUpMenuWindowLevel = 101`).
pub const MACOS_ALWAYS_ON_TOP_WINDOW_LEVEL: isize = 25;
/// `NSWindowCollectionBehaviorCanJoinAllSpaces (1 << 0) |
///  NSWindowCollectionBehaviorFullScreenAuxiliary (1 << 8)`.
pub const MACOS_ALWAYS_ON_TOP_COLLECTION_BEHAVIOR: usize = (1 << 0) | (1 << 8);
/// Mutually exclusive AppKit collection behavior bits that must be cleared
/// before ORing `CanJoinAllSpaces | FullScreenAuxiliary`:
/// `MoveToActiveSpace (1 << 1)` and `FullScreenPrimary (1 << 7)`.
const MACOS_COLLECTION_BEHAVIOR_CONFLICT_MASK: usize = (1 << 1) | (1 << 7);

#[must_use]
pub const fn merge_macos_floating_collection_behavior(current: usize) -> usize {
    (current & !MACOS_COLLECTION_BEHAVIOR_CONFLICT_MASK) | MACOS_ALWAYS_ON_TOP_COLLECTION_BEHAVIOR
}

fn floating_window_plugin_prefix(plugin_id: &str) -> String {
    format!("{FLOATING_LABEL}--{}--", plugin_hash_8(plugin_id))
}

#[cfg(target_os = "macos")]
fn apply_macos_floating_window_level(window: &tauri::WebviewWindow, always_on_top: bool) {
    if !always_on_top {
        return;
    }
    let win = window.clone();
    let label = window.label().to_string();
    let label_for_err = label.clone();
    if let Err(error) = window.run_on_main_thread(move || {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;

        match win.ns_window() {
            Ok(raw) if !raw.is_null() => {
                let ns_win = raw.cast::<AnyObject>();
                // SAFETY: Runs on the AppKit main thread for a live `tauri::WebviewWindow`;
                // `ns_window()` yields a valid `NSWindow *` supporting `setLevel:` (`NSInteger`)
                // and `collectionBehavior` / `setCollectionBehavior:` (`NSUInteger`).
                let next_behavior = unsafe {
                    let _: () = msg_send![ns_win, setLevel: MACOS_ALWAYS_ON_TOP_WINDOW_LEVEL];
                    let current_behavior: usize = msg_send![ns_win, collectionBehavior];
                    let next = merge_macos_floating_collection_behavior(current_behavior);
                    let _: () = msg_send![ns_win, setCollectionBehavior: next];
                    next
                };
                log::info!(
                    target: "se_manager::core",
                    "operation=plugin_floating_window_macos_level label={label} level={MACOS_ALWAYS_ON_TOP_WINDOW_LEVEL} collection_behavior=0x{next_behavior:x}"
                );
            }
            Ok(_) => {
                log::warn!(
                    target: "se_manager::core",
                    "operation=plugin_floating_window_macos_level label={label} result=NULL_NS_WINDOW"
                );
            }
            Err(error) => {
                log::warn!(
                    target: "se_manager::core",
                    "operation=plugin_floating_window_macos_level label={label} result=FAILED error={error}"
                );
            }
        }
    }) {
        log::warn!(
            target: "se_manager::core",
            "operation=plugin_floating_window_macos_level label={label_for_err} phase=dispatch result=FAILED error={error}"
        );
    }
}

#[cfg(not(target_os = "macos"))]
fn apply_macos_floating_window_level(_window: &tauri::WebviewWindow, _always_on_top: bool) {}

fn destroy_floating_window(window: &tauri::WebviewWindow) {
    let label = window.label().to_string();
    if let Err(error) = window.hide() {
        log::debug!(
            target: "se_manager::core",
            "operation=plugin_floating_window_hide label={label} error={error}"
        );
    }
    if let Err(error) = window.destroy() {
        log::warn!(
            target: "se_manager::core",
            "operation=plugin_floating_window_destroy label={label} result=FAILED error={error}"
        );
    }
}

/// Closes a single floating window by label (optionally only when `owner` owns
/// it), clears its tracking entry, hit-test rects, and pending popup menus.
fn close_floating_label(
    app: &tauri::AppHandle,
    state: &PluginFloatingWindowState,
    label: &str,
    owner: Option<&str>,
) -> bool {
    if let Some(plugin_id) = owner {
        if !state.owns_label(label, plugin_id) {
            return false;
        }
    }
    state.remove_label(label);
    clear_window_side_state(app, label);
    if let Some(window) = app.get_webview_window(label) {
        destroy_floating_window(&window);
        true
    } else {
        false
    }
}

/// Closes all floating windows owned by `plugin_id` (including any orphaned
/// webview windows sharing its plugin-scoped label prefix) and clears side state.
fn close_floating_for_plugin(
    app: &tauri::AppHandle,
    state: &PluginFloatingWindowState,
    plugin_id: &str,
) -> usize {
    let mut labels = state.remove_all_for_plugin(plugin_id);
    let prefix = floating_window_plugin_prefix(plugin_id);
    for existing_label in app.webview_windows().keys() {
        if existing_label.starts_with(&prefix) && !labels.iter().any(|l| l == existing_label) {
            labels.push(existing_label.clone());
        }
    }
    let mut closed = 0usize;
    for label in labels {
        clear_window_side_state(app, &label);
        if let Some(window) = app.get_webview_window(&label) {
            destroy_floating_window(&window);
            closed += 1;
        }
    }
    closed
}

/// Closes all tracked floating windows across all plugins (plus any orphaned
/// `plugin-floating--*` webview windows).
fn close_all_floating(app: &tauri::AppHandle, state: &PluginFloatingWindowState) -> usize {
    let mut labels = state.remove_all();
    if !labels.iter().any(|l| l == FLOATING_LABEL) {
        labels.push(FLOATING_LABEL.to_string());
    }
    for existing_label in app.webview_windows().keys() {
        if existing_label.starts_with("plugin-floating--")
            && !labels.iter().any(|l| l == existing_label)
        {
            labels.push(existing_label.clone());
        }
    }
    let mut closed = 0usize;
    for label in labels {
        clear_window_side_state(app, &label);
        if let Some(window) = app.get_webview_window(&label) {
            destroy_floating_window(&window);
            closed += 1;
        }
    }
    if let Some(hit_test) = app.try_state::<PluginHitTestState>() {
        hit_test.clear_all();
    }
    if let Some(popup_menus) = app.try_state::<PluginPopupMenuState>() {
        popup_menus.cancel_all();
    }
    closed
}

pub fn close_floating_on_main_destroyed(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<PluginFloatingWindowState>() {
        if close_all_floating(app, state.inner()) > 0 {
            log::info!(
                target: "se_manager::core",
                "operation=plugin_floating_window_teardown reason=main_destroyed result=CLOSED"
            );
        }
    }
}

fn finish_floating_open(
    floating: &PluginFloatingWindowState,
    label: String,
    request: FloatingWindowOpen,
) -> IpcResult<FloatingOpenReply> {
    floating.set_label(
        label.clone(),
        FloatingWindowOwner {
            plugin_id: request.plugin_id.clone(),
            view_id: request.view_id.clone(),
            generation: request.generation.clone(),
            id: request.id.clone(),
        },
    );
    log::info!(
        target: "se_manager::core",
        "operation=plugin_window_open_floating plugin_id={} view_id={} id={} label={} width={} height={} transparent={} always_on_top={} click_through={}",
        request.plugin_id,
        request.view_id,
        request.id,
        label,
        request.width,
        request.height,
        request.transparent,
        request.always_on_top,
        request.click_through
    );
    IpcResult::success(FloatingOpenReply {
        opened: true,
        label,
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
    let target_label = floating_window_label(&request.plugin_id, &request.id);
    // A floating window must never replace a default window owned by a different plugin.
    if window.label() != "main" {
        if let Some(existing) = floating.owner_for_label(&target_label) {
            if existing.plugin_id != request.plugin_id {
                return IpcResult::error(
                    "Plugin window is not owned by this plugin",
                    PLUGIN_INVALID_REQUEST,
                );
            }
        }
    }
    if let Err(error) = floating.can_open(&target_label, &request.plugin_id) {
        return IpcResult::error(error.message, error.code);
    }
    let route = floating_route_url(&request);
    let areas = collect_monitor_work_areas(&app);
    let requested_pos = request.x.zip(request.y);
    let clamped_pos =
        resolve_floating_position(requested_pos, request.width, request.height, &areas);

    // If this exact label already exists and belongs to the same plugin, update it
    // in place instead of destroying/rebuilding (prevents async Cocoa ghost windows
    // and visible reload flashes when a plugin re-syncs its floating window).
    if let (Some(existing_owner), Some(existing)) = (
        floating.owner_for_label(&target_label),
        app.get_webview_window(&target_label),
    ) {
        if existing_owner.plugin_id == request.plugin_id {
            let route_changed = existing_owner.view_id != request.view_id
                || existing_owner.generation != request.generation;
            if route_changed {
                if let Some(target) = existing.url().ok().and_then(|base| base.join(&route).ok()) {
                    if let Err(error) = existing.navigate(target) {
                        return IpcResult::error(
                            format!("Unable to open plugin window: {error}"),
                            PLUGIN_INVALID_REQUEST,
                        );
                    }
                }
            }
            let _ = existing.set_always_on_top(request.always_on_top);
            if route_changed || requested_pos.is_some() {
                let _ = existing.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                    request.width,
                    request.height,
                )));
            }
            if let Some(req_pos) = requested_pos {
                let full_bounds = collect_monitor_full_bounds(&app);
                if let Some((x, y)) = resolve_floating_bounds_position(
                    req_pos,
                    request.width,
                    request.height,
                    &full_bounds,
                ) {
                    let _ = existing
                        .set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
                }
            }
            let _ = existing.set_ignore_cursor_events(request.click_through);
            let _ = existing.show();
            apply_macos_floating_window_level(&existing, request.always_on_top);
            return finish_floating_open(floating.inner(), target_label, request);
        }
    }

    // Replace only the matching label (preserving other floating windows).
    close_floating_label(&app, floating.inner(), &target_label, None);
    let mut builder = WebviewWindowBuilder::new(
        &app,
        &target_label,
        WebviewUrl::App(PathBuf::from(route.clone())),
    )
    .transparent(request.transparent)
    .decorations(false)
    .shadow(false)
    .always_on_top(request.always_on_top)
    .skip_taskbar(true)
    .resizable(false)
    .inner_size(request.width, request.height);
    if let Some((x, y)) = clamped_pos {
        builder = builder.position(x, y);
    }
    match builder.build() {
        Ok(created) => {
            if let Err(error) = created.set_ignore_cursor_events(request.click_through) {
                log::warn!(
                    target: "se_manager::core",
                    "operation=plugin_floating_window_ignore_cursor label={target_label} result=FAILED error={error}"
                );
            }
            apply_macos_floating_window_level(&created, request.always_on_top);
            finish_floating_open(floating.inner(), target_label, request)
        }
        // The previous window can still be tearing down; reuse it instead of failing.
        Err(tauri::Error::WebviewLabelAlreadyExists(_)) => {
            let Some(existing) = app.get_webview_window(&target_label) else {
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
            let _ = existing.show();
            apply_macos_floating_window_level(&existing, request.always_on_top);
            finish_floating_open(floating.inner(), target_label, request)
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
            .is_some_and(|id| !is_safe_floating_window_id(id))
    {
        return IpcResult::error("Invalid plugin window request", PLUGIN_INVALID_REQUEST);
    }
    let from_main = window.label() == "main";
    if let Err(error) = verify_floating_caller(&window, floating.inner(), &request.plugin_id) {
        return IpcResult::error(error.message, error.code);
    }
    let target_label =
        resolve_target_label(window.label(), &request.plugin_id, request.id.as_deref());
    let closed = close_floating_label(
        &app,
        floating.inner(),
        &target_label,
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
    #[serde(default)]
    id: Option<String>,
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
    if !is_plugin_id(&request.plugin_id)
        || request
            .id
            .as_deref()
            .is_some_and(|id| !is_safe_floating_window_id(id))
    {
        return IpcResult::error("Invalid plugin window request", PLUGIN_INVALID_REQUEST);
    }
    let target_label =
        resolve_target_label(window.label(), &request.plugin_id, request.id.as_deref());
    if let Err(error) = verify_owned_floating_action(
        window.label(),
        &target_label,
        floating.inner(),
        &request.plugin_id,
    ) {
        return IpcResult::error(error.message, error.code);
    }
    let Some(target) = app.get_webview_window(&target_label) else {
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
    #[serde(default)]
    id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowSetPositionRequest {
    plugin_id: String,
    #[serde(default)]
    id: Option<String>,
    x: f64,
    y: f64,
}

fn parse_floating_owner_only(
    payload: serde_json::Value,
) -> Result<(String, Option<String>), PluginError> {
    let request: FloatingWindowOwnerOnlyRequest =
        serde_json::from_value(payload).map_err(|_| floating_invalid())?;
    if !is_plugin_id(&request.plugin_id)
        || request
            .id
            .as_deref()
            .is_some_and(|id| !is_safe_floating_window_id(id))
    {
        return Err(floating_invalid());
    }
    Ok((request.plugin_id, request.id))
}

fn parse_floating_set_position(
    payload: serde_json::Value,
) -> Result<(String, Option<String>, f64, f64), PluginError> {
    let request: FloatingWindowSetPositionRequest =
        serde_json::from_value(payload).map_err(|_| floating_invalid())?;
    if !is_plugin_id(&request.plugin_id)
        || request
            .id
            .as_deref()
            .is_some_and(|id| !is_safe_floating_window_id(id))
        || !request.x.is_finite()
        || !request.y.is_finite()
    {
        return Err(floating_invalid());
    }
    Ok((request.plugin_id, request.id, request.x, request.y))
}

fn verify_owned_floating_action(
    caller_label: &str,
    target_label: &str,
    floating: &PluginFloatingWindowState,
    plugin_id: &str,
) -> Result<(), PluginError> {
    verify_floating_caller_label(caller_label, floating, plugin_id)?;
    if !floating.owns_label(target_label, plugin_id) {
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
    let (plugin_id, id) = match parse_floating_owner_only(payload) {
        Ok(parsed) => parsed,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    let target_label = resolve_target_label(window.label(), &plugin_id, id.as_deref());
    if let Err(error) =
        verify_owned_floating_action(window.label(), &target_label, floating.inner(), &plugin_id)
    {
        return IpcResult::error(error.message, error.code);
    }
    let Some(target) = app.get_webview_window(&target_label) else {
        return IpcResult::error("Plugin window is not open", PLUGIN_INVALID_REQUEST);
    };
    match target.start_dragging() {
        Ok(()) => {
            log::debug!(
                target: "se_manager::core",
                "operation=plugin_window_start_dragging plugin_id={plugin_id} label={target_label} result=STARTED"
            );
            IpcResult::success(FloatingDragReply { dragging: true })
        }
        Err(error) => {
            log::warn!(
                target: "se_manager::core",
                "operation=plugin_window_start_dragging plugin_id={plugin_id} label={target_label} result=FAILED error={error}"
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
    let (plugin_id, id) = match parse_floating_owner_only(payload) {
        Ok(parsed) => parsed,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    let target_label = resolve_target_label(window.label(), &plugin_id, id.as_deref());
    if let Err(error) =
        verify_owned_floating_action(window.label(), &target_label, floating.inner(), &plugin_id)
    {
        return IpcResult::error(error.message, error.code);
    }
    let Some(target) = app.get_webview_window(&target_label) else {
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
                "operation=plugin_window_get_position plugin_id={plugin_id} label={target_label} result=FAILED error={error}"
            );
            IpcResult::error(
                format!("Unable to read plugin window position: {error}"),
                PLUGIN_INVALID_REQUEST,
            )
        }
    }
}

#[tauri::command]
pub fn plugin_window_get_cursor(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingCursorReply> {
    let (plugin_id, id) = match parse_floating_owner_only(payload) {
        Ok(parsed) => parsed,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    let target_label = resolve_target_label(window.label(), &plugin_id, id.as_deref());
    if let Err(error) =
        verify_owned_floating_action(window.label(), &target_label, floating.inner(), &plugin_id)
    {
        return IpcResult::error(error.message, error.code);
    }
    let Some(target) = app.get_webview_window(&target_label) else {
        return IpcResult::error("Plugin window is not open", PLUGIN_INVALID_REQUEST);
    };
    let scale = target
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let win_pos = match target.outer_position() {
        Ok(pos) => (pos.x as f64 / scale, pos.y as f64 / scale),
        Err(error) => {
            log::warn!(
                target: "se_manager::core",
                "operation=plugin_window_get_cursor plugin_id={plugin_id} label={target_label} phase=position result=FAILED error={error}"
            );
            return IpcResult::error(
                format!("Unable to read plugin window position: {error}"),
                PLUGIN_INVALID_REQUEST,
            );
        }
    };
    let win_size = match target.outer_size() {
        Ok(size) => (size.width as f64 / scale, size.height as f64 / scale),
        Err(error) => {
            log::warn!(
                target: "se_manager::core",
                "operation=plugin_window_get_cursor plugin_id={plugin_id} label={target_label} phase=size result=FAILED error={error}"
            );
            return IpcResult::error(
                format!("Unable to read plugin window size: {error}"),
                PLUGIN_INVALID_REQUEST,
            );
        }
    };
    let Some(cursor) = hit_test::query_global_cursor_logical(&app, Some(&target)) else {
        return IpcResult::error(
            "Unable to query global cursor position",
            PLUGIN_INVALID_REQUEST,
        );
    };
    IpcResult::success(compute_floating_cursor_reply(cursor, win_pos, win_size))
}

#[tauri::command]
pub fn plugin_window_set_position(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingPositionReply> {
    let (plugin_id, id, req_x, req_y) = match parse_floating_set_position(payload) {
        Ok(parsed) => parsed,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    let target_label = resolve_target_label(window.label(), &plugin_id, id.as_deref());
    if let Err(error) =
        verify_owned_floating_action(window.label(), &target_label, floating.inner(), &plugin_id)
    {
        return IpcResult::error(error.message, error.code);
    }
    let Some(target) = app.get_webview_window(&target_label) else {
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
    let areas = collect_monitor_full_bounds(&app);
    let (x, y) = resolve_floating_bounds_position((req_x, req_y), win_w, win_h, &areas)
        .unwrap_or((req_x.max(0.0), req_y.max(0.0)));
    match target.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y))) {
        Ok(()) => {
            log::info!(
                target: "se_manager::core",
                "operation=plugin_window_set_position plugin_id={plugin_id} label={target_label} req=({req_x:.1},{req_y:.1}) final=({x:.1},{y:.1})"
            );
            IpcResult::success(FloatingPositionReply { x, y })
        }
        Err(error) => {
            log::warn!(
                target: "se_manager::core",
                "operation=plugin_window_set_position plugin_id={plugin_id} label={target_label} result=FAILED error={error}"
            );
            IpcResult::error(
                format!("Unable to move plugin window: {error}"),
                PLUGIN_INVALID_REQUEST,
            )
        }
    }
}

// ── Primitive 2: Anchored window bounds (`plugin_window_set_bounds`) ────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BoundsAnchor {
    #[default]
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
    BottomCenter,
    Center,
}

#[derive(Debug, Clone, PartialEq)]
struct FloatingWindowSetBounds {
    plugin_id: String,
    id: Option<String>,
    width: f64,
    height: f64,
    x: Option<f64>,
    y: Option<f64>,
    anchor: BoundsAnchor,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowSetBoundsRequest {
    plugin_id: String,
    #[serde(default)]
    id: Option<String>,
    width: f64,
    height: f64,
    #[serde(default)]
    x: Option<f64>,
    #[serde(default)]
    y: Option<f64>,
    #[serde(default)]
    anchor: BoundsAnchor,
}

fn parse_floating_set_bounds(
    payload: serde_json::Value,
) -> Result<FloatingWindowSetBounds, PluginError> {
    let request: FloatingWindowSetBoundsRequest =
        serde_json::from_value(payload).map_err(|_| floating_invalid())?;
    if !is_plugin_id(&request.plugin_id)
        || request
            .id
            .as_deref()
            .is_some_and(|id| !is_safe_floating_window_id(id))
        || !request.width.is_finite()
        || !request.height.is_finite()
        || request.width <= 0.0
        || request.height <= 0.0
    {
        return Err(floating_invalid());
    }
    let (x, y) = match (request.x, request.y) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => (Some(x), Some(y)),
        (None, None) => (None, None),
        _ => return Err(floating_invalid()),
    };
    Ok(FloatingWindowSetBounds {
        plugin_id: request.plugin_id,
        id: request.id,
        width: request.width.clamp(FLOATING_MIN_SIZE, FLOATING_MAX_SIZE),
        height: request.height.clamp(FLOATING_MIN_SIZE, FLOATING_MAX_SIZE),
        x,
        y,
        anchor: request.anchor,
    })
}

/// Computes the new top-left logical origin `(new_x, new_y)` so that the
/// specified `anchor` point of the window remains fixed on screen after a resize.
pub fn compute_anchored_origin(
    cur_x: f64,
    cur_y: f64,
    cur_w: f64,
    cur_h: f64,
    new_w: f64,
    new_h: f64,
    anchor: BoundsAnchor,
) -> (f64, f64) {
    match anchor {
        BoundsAnchor::TopLeft => (cur_x, cur_y),
        BoundsAnchor::TopRight => (cur_x + (cur_w - new_w), cur_y),
        BoundsAnchor::BottomLeft => (cur_x, cur_y + (cur_h - new_h)),
        BoundsAnchor::BottomRight => (cur_x + (cur_w - new_w), cur_y + (cur_h - new_h)),
        BoundsAnchor::BottomCenter => (cur_x + (cur_w - new_w) / 2.0, cur_y + (cur_h - new_h)),
        BoundsAnchor::Center => (cur_x + (cur_w - new_w) / 2.0, cur_y + (cur_h - new_h) / 2.0),
    }
}

#[tauri::command]
pub fn plugin_window_set_bounds(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingBoundsReply> {
    let request = match parse_floating_set_bounds(payload) {
        Ok(parsed) => parsed,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    let target_label =
        resolve_target_label(window.label(), &request.plugin_id, request.id.as_deref());
    if let Err(error) = verify_owned_floating_action(
        window.label(),
        &target_label,
        floating.inner(),
        &request.plugin_id,
    ) {
        return IpcResult::error(error.message, error.code);
    }
    let Some(target) = app.get_webview_window(&target_label) else {
        return IpcResult::error("Plugin window is not open", PLUGIN_INVALID_REQUEST);
    };
    let scale = target
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let cur_pos = match target.outer_position() {
        Ok(pos) => (pos.x as f64 / scale, pos.y as f64 / scale),
        Err(error) => {
            return IpcResult::error(
                format!("Unable to read plugin window position: {error}"),
                PLUGIN_INVALID_REQUEST,
            );
        }
    };
    let cur_size = match target.inner_size() {
        Ok(size) => (size.width as f64 / scale, size.height as f64 / scale),
        Err(error) => {
            return IpcResult::error(
                format!("Unable to read plugin window size: {error}"),
                PLUGIN_INVALID_REQUEST,
            );
        }
    };
    // No-op resize with no explicit target coordinates: leave the window untouched
    // so a redundant setBounds call never shifts or re-clamps a user-dragged position.
    if request.x.is_none()
        && request.y.is_none()
        && (cur_size.0 - request.width).abs() < 0.5
        && (cur_size.1 - request.height).abs() < 0.5
    {
        return IpcResult::success(FloatingBoundsReply {
            x: cur_pos.0,
            y: cur_pos.1,
            width: cur_size.0,
            height: cur_size.1,
        });
    }
    let desired_pos = match (request.x, request.y) {
        (Some(x), Some(y)) => (x, y),
        _ => compute_anchored_origin(
            cur_pos.0,
            cur_pos.1,
            cur_size.0,
            cur_size.1,
            request.width,
            request.height,
            request.anchor,
        ),
    };
    let areas = collect_monitor_full_bounds(&app);
    let (x, y) =
        resolve_floating_bounds_position(desired_pos, request.width, request.height, &areas)
            .unwrap_or((desired_pos.0.max(0.0), desired_pos.1.max(0.0)));
    // Resize before positioning so Cocoa's bottom-left resize anchoring never shifts our final top-left origin.
    if let Err(error) = target.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
        request.width,
        request.height,
    ))) {
        log::warn!(
            target: "se_manager::core",
            "operation=plugin_window_set_bounds plugin_id={} label={target_label} phase=resize result=FAILED error={error}",
            request.plugin_id
        );
        return IpcResult::error(
            format!("Unable to resize plugin window: {error}"),
            PLUGIN_INVALID_REQUEST,
        );
    }
    if let Err(error) =
        target.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)))
    {
        log::warn!(
            target: "se_manager::core",
            "operation=plugin_window_set_bounds plugin_id={} label={target_label} phase=position result=FAILED error={error}",
            request.plugin_id
        );
        return IpcResult::error(
            format!("Unable to move plugin window: {error}"),
            PLUGIN_INVALID_REQUEST,
        );
    }
    log::info!(
        target: "se_manager::core",
        "operation=plugin_window_set_bounds plugin_id={} label={target_label} cur=({:.1},{:.1},{:.0}x{:.0}) explicit_xy={} desired=({:.1},{:.1}) final=({:.1},{:.1},{:.0}x{:.0})",
        request.plugin_id,
        cur_pos.0,
        cur_pos.1,
        cur_size.0,
        cur_size.1,
        request.x.is_some(),
        desired_pos.0,
        desired_pos.1,
        x,
        y,
        request.width,
        request.height
    );
    IpcResult::success(FloatingBoundsReply {
        x,
        y,
        width: request.width,
        height: request.height,
    })
}

// ── Primitive 3: Region hit-testing (`plugin_window_set_hit_rects`) ─────────

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowHitRectsRequest {
    plugin_id: String,
    #[serde(default)]
    id: Option<String>,
    rects: Vec<HitRect>,
}

fn parse_floating_hit_rects(
    payload: serde_json::Value,
) -> Result<(String, Option<String>, Vec<HitRect>), PluginError> {
    let request: FloatingWindowHitRectsRequest =
        serde_json::from_value(payload).map_err(|_| floating_invalid())?;
    if !is_plugin_id(&request.plugin_id)
        || request
            .id
            .as_deref()
            .is_some_and(|id| !is_safe_floating_window_id(id))
    {
        return Err(floating_invalid());
    }
    hit_test::validate_hit_rects(&request.rects).map_err(|_| floating_invalid())?;
    Ok((request.plugin_id, request.id, request.rects))
}

#[tauri::command]
pub fn plugin_window_set_hit_rects(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    hit_test: tauri::State<'_, PluginHitTestState>,
    payload: serde_json::Value,
) -> IpcResult<FloatingHitRectsReply> {
    let (plugin_id, id, rects) = match parse_floating_hit_rects(payload) {
        Ok(parsed) => parsed,
        Err(error) => return IpcResult::error(error.message, error.code),
    };
    let target_label = resolve_target_label(window.label(), &plugin_id, id.as_deref());
    if let Err(error) =
        verify_owned_floating_action(window.label(), &target_label, floating.inner(), &plugin_id)
    {
        return IpcResult::error(error.message, error.code);
    }
    if app.get_webview_window(&target_label).is_none() {
        return IpcResult::error("Plugin window is not open", PLUGIN_INVALID_REQUEST);
    }
    let count = hit_test.set_rects(&app, &target_label, rects);
    IpcResult::success(FloatingHitRectsReply {
        active: count > 0,
        count,
    })
}

// ── Primitive 4: Native popup menu (`plugin_window_popup_menu`) ─────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PopupMenuItemKind {
    #[default]
    Item,
    Separator,
    Submenu,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PopupMenuItem {
    #[serde(default)]
    pub kind: PopupMenuItemKind,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub checked: Option<bool>,
    #[serde(default)]
    pub items: Option<Vec<PopupMenuItem>>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FloatingWindowPopupMenuRequest {
    plugin_id: String,
    #[serde(default)]
    id: Option<String>,
    items: Vec<PopupMenuItem>,
    #[serde(default)]
    x: Option<f64>,
    #[serde(default)]
    y: Option<f64>,
}

struct ParsedPopupMenuRequest {
    plugin_id: String,
    id: Option<String>,
    items: Vec<PopupMenuItem>,
    position: Option<(f64, f64)>,
}

fn is_valid_menu_text(value: &str) -> bool {
    let chars = value.chars().count();
    (1..=POPUP_MENU_TEXT_MAX_CHARS).contains(&chars) && !value.chars().any(|c| c.is_control())
}

fn validate_popup_items(
    items: &[PopupMenuItem],
    depth: usize,
    total_count: &mut usize,
) -> Result<(), PluginError> {
    if items.is_empty() || depth > POPUP_MENU_MAX_DEPTH {
        return Err(floating_invalid());
    }
    for item in items {
        *total_count += 1;
        if *total_count > POPUP_MENU_MAX_ITEMS {
            return Err(floating_invalid());
        }
        match item.kind {
            PopupMenuItemKind::Separator => {
                if item.items.as_ref().is_some_and(|sub| !sub.is_empty()) {
                    return Err(floating_invalid());
                }
            }
            PopupMenuItemKind::Item => {
                let id = item.id.as_deref().ok_or_else(floating_invalid)?;
                let label = item.label.as_deref().ok_or_else(floating_invalid)?;
                if !is_valid_menu_text(id)
                    || !is_valid_menu_text(label)
                    || item.items.as_ref().is_some_and(|sub| !sub.is_empty())
                {
                    return Err(floating_invalid());
                }
            }
            PopupMenuItemKind::Submenu => {
                let label = item.label.as_deref().ok_or_else(floating_invalid)?;
                let children = item.items.as_deref().ok_or_else(floating_invalid)?;
                if !is_valid_menu_text(label) || depth >= POPUP_MENU_MAX_DEPTH {
                    return Err(floating_invalid());
                }
                validate_popup_items(children, depth + 1, total_count)?;
            }
        }
    }
    Ok(())
}

fn parse_floating_popup_menu(
    payload: serde_json::Value,
) -> Result<ParsedPopupMenuRequest, PluginError> {
    let request: FloatingWindowPopupMenuRequest =
        serde_json::from_value(payload).map_err(|_| floating_invalid())?;
    if !is_plugin_id(&request.plugin_id)
        || request
            .id
            .as_deref()
            .is_some_and(|id| !is_safe_floating_window_id(id))
    {
        return Err(floating_invalid());
    }
    let position = match (request.x, request.y) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => Some((x, y)),
        (None, None) => None,
        _ => return Err(floating_invalid()),
    };
    let mut total = 0usize;
    validate_popup_items(&request.items, 1, &mut total)?;
    Ok(ParsedPopupMenuRequest {
        plugin_id: request.plugin_id,
        id: request.id,
        items: request.items,
        position,
    })
}

pub fn encode_popup_menu_item_id(nonce: &str, action_id: &str) -> String {
    format!("{PLUGIN_POPUP_MENU_PREFIX}{nonce}:{action_id}")
}

pub fn decode_popup_menu_item_id(menu_id: &str) -> Option<(&str, &str)> {
    let rest = menu_id.strip_prefix(PLUGIN_POPUP_MENU_PREFIX)?;
    let (nonce, action_id) = rest.split_once(':')?;
    if nonce.is_empty() || action_id.is_empty() {
        return None;
    }
    Some((nonce, action_id))
}

struct PendingPopupMenu {
    window_label: String,
    sender: tokio::sync::oneshot::Sender<String>,
}

#[derive(Clone, Default)]
pub struct PluginPopupMenuState {
    pending: Arc<Mutex<HashMap<String, PendingPopupMenu>>>,
}

impl PluginPopupMenuState {
    pub fn register(
        &self,
        nonce: String,
        window_label: String,
    ) -> tokio::sync::oneshot::Receiver<String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pending.retain(|_, entry| entry.window_label != window_label);
        pending.insert(
            nonce,
            PendingPopupMenu {
                window_label,
                sender: tx,
            },
        );
        rx
    }

    pub fn resolve(&self, menu_id: &str) -> bool {
        let Some((nonce, action_id)) = decode_popup_menu_item_id(menu_id) else {
            return false;
        };
        let entry = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(nonce);
        if let Some(pending) = entry {
            let _ = pending.sender.send(action_id.to_string());
            true
        } else {
            false
        }
    }

    pub fn remove(&self, nonce: &str) {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(nonce);
    }

    pub fn cancel_for_window(&self, window_label: &str) {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|_, entry| entry.window_label != window_label);
    }

    pub fn cancel_all(&self) {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }
}

/// Dispatches native `on_menu_event` notifications for plugin popup menus.
/// Returns `true` when `menu_id` belonged to a pending plugin popup menu.
pub fn handle_plugin_popup_menu_event<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    menu_id: &str,
) -> bool {
    if !menu_id.starts_with(PLUGIN_POPUP_MENU_PREFIX) {
        return false;
    }
    let Some(state) = app.try_state::<PluginPopupMenuState>() else {
        return false;
    };
    state.resolve(menu_id)
}

fn build_submenu(
    app: &tauri::AppHandle,
    nonce: &str,
    label: &str,
    enabled: bool,
    items: &[PopupMenuItem],
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    use tauri::menu::{CheckMenuItemBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
    let mut builder = SubmenuBuilder::new(app, label).enabled(enabled);
    for item in items {
        match item.kind {
            PopupMenuItemKind::Separator => {
                let sep = PredefinedMenuItem::separator(app)?;
                builder = builder.item(&sep);
            }
            PopupMenuItemKind::Item => {
                let encoded = encode_popup_menu_item_id(nonce, item.id.as_deref().unwrap_or(""));
                let text = item.label.as_deref().unwrap_or("");
                let item_enabled = item.enabled.unwrap_or(true);
                if let Some(checked) = item.checked {
                    let check = CheckMenuItemBuilder::with_id(encoded, text)
                        .enabled(item_enabled)
                        .checked(checked)
                        .build(app)?;
                    builder = builder.item(&check);
                } else {
                    let entry = MenuItemBuilder::with_id(encoded, text)
                        .enabled(item_enabled)
                        .build(app)?;
                    builder = builder.item(&entry);
                }
            }
            PopupMenuItemKind::Submenu => {
                let sub = build_submenu(
                    app,
                    nonce,
                    item.label.as_deref().unwrap_or(""),
                    item.enabled.unwrap_or(true),
                    item.items.as_deref().unwrap_or(&[]),
                )?;
                builder = builder.item(&sub);
            }
        }
    }
    builder.build()
}

fn build_popup_menu(
    app: &tauri::AppHandle,
    nonce: &str,
    items: &[PopupMenuItem],
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
    let mut builder = MenuBuilder::new(app);
    for item in items {
        match item.kind {
            PopupMenuItemKind::Separator => {
                let sep = PredefinedMenuItem::separator(app)?;
                builder = builder.item(&sep);
            }
            PopupMenuItemKind::Item => {
                let encoded = encode_popup_menu_item_id(nonce, item.id.as_deref().unwrap_or(""));
                let text = item.label.as_deref().unwrap_or("");
                let item_enabled = item.enabled.unwrap_or(true);
                if let Some(checked) = item.checked {
                    let check = CheckMenuItemBuilder::with_id(encoded, text)
                        .enabled(item_enabled)
                        .checked(checked)
                        .build(app)?;
                    builder = builder.item(&check);
                } else {
                    let entry = MenuItemBuilder::with_id(encoded, text)
                        .enabled(item_enabled)
                        .build(app)?;
                    builder = builder.item(&entry);
                }
            }
            PopupMenuItemKind::Submenu => {
                let sub = build_submenu(
                    app,
                    nonce,
                    item.label.as_deref().unwrap_or(""),
                    item.enabled.unwrap_or(true),
                    item.items.as_deref().unwrap_or(&[]),
                )?;
                builder = builder.item(&sub);
            }
        }
    }
    builder.build()
}

#[tauri::command(async)]
pub fn plugin_window_popup_menu(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    floating: tauri::State<'_, PluginFloatingWindowState>,
    popup_menus: tauri::State<'_, PluginPopupMenuState>,
    payload: serde_json::Value,
) -> impl std::future::Future<Output = IpcResult<FloatingPopupMenuReply>> + Send + 'static {
    let parsed = parse_floating_popup_menu(payload);
    let caller_label = window.label().to_owned();
    let validated = parsed.and_then(|request| {
        let target_label =
            resolve_target_label(&caller_label, &request.plugin_id, request.id.as_deref());
        verify_owned_floating_action(
            &caller_label,
            &target_label,
            floating.inner(),
            &request.plugin_id,
        )?;
        Ok((request, target_label))
    });
    let popup_menus = popup_menus.inner().clone();
    async move {
        let (request, target_label) = match validated {
            Ok(ok) => ok,
            Err(error) => return IpcResult::error(error.message, error.code),
        };
        if app.get_webview_window(&target_label).is_none() {
            return IpcResult::error("Plugin window is not open", PLUGIN_INVALID_REQUEST);
        }

        let nonce = uuid::Uuid::new_v4().simple().to_string();
        let mut selection_rx = popup_menus.register(nonce.clone(), target_label.clone());
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();

        let app_for_main = app.clone();
        let target_for_main = target_label.clone();
        let nonce_for_main = nonce.clone();
        let items_for_main = request.items;
        let position_for_main = request.position;

        if let Err(error) = app.run_on_main_thread(move || {
            let result = (|| -> Result<(), String> {
                let Some(target) = app_for_main.get_webview_window(&target_for_main) else {
                    return Err("Plugin window is not open".to_string());
                };
                let menu = build_popup_menu(&app_for_main, &nonce_for_main, &items_for_main)
                    .map_err(|err| format!("Unable to build popup menu: {err}"))?;
                match position_for_main {
                    Some((x, y)) => target
                        .popup_menu_at(
                            &menu,
                            tauri::Position::Logical(tauri::LogicalPosition::new(x, y)),
                        )
                        .map_err(|err| format!("Unable to display popup menu: {err}")),
                    None => target
                        .popup_menu(&menu)
                        .map_err(|err| format!("Unable to display popup menu: {err}")),
                }
            })();
            let _ = done_tx.send(result);
        }) {
            popup_menus.remove(&nonce);
            return IpcResult::error(
                format!("Unable to schedule popup menu: {error}"),
                PLUGIN_INVALID_REQUEST,
            );
        }

        let reply = tokio::select! {
            selected = &mut selection_rx => {
                match selected {
                    Ok(action_id) => IpcResult::success(FloatingPopupMenuReply {
                        selected: true,
                        action_id: Some(action_id),
                    }),
                    Err(_) => IpcResult::success(FloatingPopupMenuReply {
                        selected: false,
                        action_id: None,
                    }),
                }
            }
            done = done_rx => {
                match done {
                    Ok(Err(message)) => IpcResult::error(message, PLUGIN_INVALID_REQUEST),
                    Err(_) => IpcResult::success(FloatingPopupMenuReply {
                        selected: false,
                        action_id: None,
                    }),
                    Ok(Ok(())) => {
                        // On macOS/Windows `popup_menu` blocks until selection or dismissal;
                        // allow a brief grace window for deferred menu event delivery.
                        // On Linux/GTK `popup_menu` returns immediately, so wait up to the timeout.
                        #[cfg(target_os = "linux")]
                        let wait = std::time::Duration::from_secs(POPUP_MENU_TIMEOUT_SECS);
                        #[cfg(not(target_os = "linux"))]
                        let wait = std::time::Duration::from_millis(POPUP_MENU_DISMISS_GRACE_MS);

                        match tokio::time::timeout(wait, &mut selection_rx).await {
                            Ok(Ok(action_id)) => IpcResult::success(FloatingPopupMenuReply {
                                selected: true,
                                action_id: Some(action_id),
                            }),
                            _ => IpcResult::success(FloatingPopupMenuReply {
                                selected: false,
                                action_id: None,
                            }),
                        }
                    }
                }
            }
            _ = tokio::time::sleep(std::time::Duration::from_secs(POPUP_MENU_TIMEOUT_SECS)) => {
                IpcResult::success(FloatingPopupMenuReply {
                    selected: false,
                    action_id: None,
                })
            }
        };

        popup_menus.remove(&nonce);
        reply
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
        assert_eq!((clamped.width, clamped.height), (48.0, 640.0));
        assert!(clamped.transparent && clamped.always_on_top && clamped.click_through);

        let route = floating_route_url(&clamped);
        assert!(route.starts_with(
            "tauri-index.html#/plugin-floating?pluginId=qin.board&viewId=qin-board&generation="
        ));
        assert!(
            route.ends_with("&entry=index.html%3Fview%3Dpet&windowId=commander-pet"),
            "{route}"
        );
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
        assert_eq!(
            floating_cap["windows"],
            serde_json::json!([FLOATING_LABEL, "plugin-floating--*"])
        );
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

        state.set_label(FLOATING_LABEL.to_string(), owner.clone());

        // Positive: main and the active floating owner are allowed.
        assert!(verify_floating_caller_label("main", &state, &owner.plugin_id).is_ok());
        assert!(verify_floating_caller_label(FLOATING_LABEL, &state, &owner.plugin_id).is_ok());

        // Named secondary floating window for the same plugin is independently tracked and authorized.
        let bubble_label = floating_window_label(&owner.plugin_id, "bubble");
        assert_ne!(bubble_label, FLOATING_LABEL);
        assert!(bubble_label.starts_with("plugin-floating--"));
        assert!(bubble_label.ends_with("--bubble"));
        let bubble_owner = FloatingWindowOwner {
            id: "bubble".to_string(),
            ..owner.clone()
        };
        state.set_label(bubble_label.clone(), bubble_owner);
        assert!(verify_floating_caller_label(&bubble_label, &state, &owner.plugin_id).is_ok());
        assert!(verify_floating_caller_label(&bubble_label, &state, "org.other.plugin").is_err());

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
        assert!(verify_floating_web_open(&bubble_label, &state, &exact).is_ok());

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
        // Positive request parsing (with and without optional id)
        assert_eq!(
            parse_floating_owner_only(serde_json::json!({"pluginId": "org.qincode.board"}))
                .unwrap(),
            ("org.qincode.board".to_string(), None)
        );
        assert_eq!(
            parse_floating_owner_only(serde_json::json!({
                "pluginId": "org.qincode.board",
                "id": "bubble"
            }))
            .unwrap(),
            ("org.qincode.board".to_string(), Some("bubble".to_string()))
        );
        assert_eq!(
            parse_floating_set_position(serde_json::json!({
                "pluginId": "org.qincode.board",
                "x": 120.5,
                "y": 340.0
            }))
            .unwrap(),
            ("org.qincode.board".to_string(), None, 120.5, 340.0)
        );
        assert_eq!(
            parse_floating_set_position(serde_json::json!({
                "pluginId": "org.qincode.board",
                "id": "hud",
                "x": 12.0,
                "y": 34.0
            }))
            .unwrap(),
            (
                "org.qincode.board".to_string(),
                Some("hud".to_string()),
                12.0,
                34.0
            )
        );

        // Negative request parsing: invalid pluginId, invalid id, extra fields, missing or non-finite coords
        for bad in [
            serde_json::json!({}),
            serde_json::json!({"pluginId": "Bad.Upper"}),
            serde_json::json!({"pluginId": "org.qincode.board", "id": "bad/id"}),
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
            serde_json::json!({"pluginId": "org.qincode.board", "id": "bad.dot", "x": 10.0, "y": 20.0}),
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
        assert!(verify_owned_floating_action(
            FLOATING_LABEL,
            FLOATING_LABEL,
            &state,
            "org.qincode.board"
        )
        .is_err());
        assert!(
            verify_owned_floating_action("main", FLOATING_LABEL, &state, "org.qincode.board")
                .is_err()
        );

        state.set_label(
            FLOATING_LABEL.to_string(),
            FloatingWindowOwner {
                plugin_id: "org.qincode.board".to_string(),
                view_id: "qin-board".to_string(),
                generation: "22222222-2222-4222-8222-222222222222".to_string(),
                id: "floating".to_string(),
            },
        );

        // Positive: owning plugin from floating window or main
        assert!(verify_owned_floating_action(
            FLOATING_LABEL,
            FLOATING_LABEL,
            &state,
            "org.qincode.board"
        )
        .is_ok());
        assert!(
            verify_owned_floating_action("main", FLOATING_LABEL, &state, "org.qincode.board")
                .is_ok()
        );
        // Negative: different plugin even from main or floating, or any third window
        assert!(
            verify_owned_floating_action("main", FLOATING_LABEL, &state, "org.other.plugin")
                .is_err()
        );
        assert!(verify_owned_floating_action(
            FLOATING_LABEL,
            FLOATING_LABEL,
            &state,
            "org.other.plugin"
        )
        .is_err());
        for third_window in ["secondary", "", "plugin-floating-2"] {
            assert!(verify_owned_floating_action(
                third_window,
                FLOATING_LABEL,
                &state,
                "org.qincode.board"
            )
            .is_err());
        }
    }

    #[test]
    fn multi_window_labels_caps_and_target_resolution() {
        assert_eq!(
            floating_window_label("org.alpha", "floating"),
            FLOATING_LABEL
        );
        let bubble = floating_window_label("org.alpha", "bubble");
        let hud = floating_window_label("org.alpha", "hud");
        let other_bubble = floating_window_label("org.beta", "bubble");
        assert!(bubble.starts_with("plugin-floating--"));
        assert!(bubble.ends_with("--bubble"));
        assert_ne!(bubble, hud);
        assert_ne!(bubble, other_bubble);
        assert_eq!(bubble, floating_window_label("org.alpha", "bubble"));

        // Target resolution: None resolves to caller's own label for floating windows, or FLOATING_LABEL for main.
        assert_eq!(
            resolve_target_label("main", "org.alpha", None),
            FLOATING_LABEL
        );
        assert_eq!(resolve_target_label(&bubble, "org.alpha", None), bubble);
        assert_eq!(resolve_target_label(&bubble, "org.alpha", Some("hud")), hud);

        // Per-plugin cap (4) and host-wide cap (8)
        let state = PluginFloatingWindowState::default();
        let make_owner = |plugin_id: &str, id: &str| FloatingWindowOwner {
            plugin_id: plugin_id.to_string(),
            view_id: "view".to_string(),
            generation: "22222222-2222-4222-8222-222222222222".to_string(),
            id: id.to_string(),
        };
        for idx in 0..FLOATING_MAX_PER_PLUGIN {
            let id = format!("w{idx}");
            let label = floating_window_label("org.alpha", &id);
            assert!(state.can_open(&label, "org.alpha").is_ok());
            state.set_label(label, make_owner("org.alpha", &id));
        }
        // 5th distinct window for org.alpha is rejected, but reopening an existing one is allowed.
        let fifth = floating_window_label("org.alpha", "w4");
        assert!(state.can_open(&fifth, "org.alpha").is_err());
        let first = floating_window_label("org.alpha", "w0");
        assert!(state.can_open(&first, "org.alpha").is_ok());

        // org.beta can open 4 more windows, filling host-wide cap of 8.
        for idx in 0..FLOATING_MAX_PER_PLUGIN {
            let id = format!("w{idx}");
            let label = floating_window_label("org.beta", &id);
            assert!(state.can_open(&label, "org.beta").is_ok());
            state.set_label(label, make_owner("org.beta", &id));
        }
        // 9th window host-wide for org.gamma is rejected.
        let ninth = floating_window_label("org.gamma", "w0");
        assert!(state.can_open(&ninth, "org.gamma").is_err());

        // Removing all windows for org.alpha leaves org.beta untouched.
        let removed = state.remove_all_for_plugin("org.alpha");
        assert_eq!(removed.len(), FLOATING_MAX_PER_PLUGIN);
        assert!(state.can_open(&ninth, "org.gamma").is_ok());

        // parse_floating_hit_rects accepts valid payloads (including empty clear) and rejects bad ones.
        let (pid, wid, rects) = parse_floating_hit_rects(serde_json::json!({
            "pluginId": "org.alpha",
            "id": "bubble",
            "rects": [{ "x": 4.0, "y": 8.0, "width": 88.0, "height": 72.0 }]
        }))
        .unwrap();
        assert_eq!(pid, "org.alpha");
        assert_eq!(wid.as_deref(), Some("bubble"));
        assert_eq!(rects.len(), 1);

        let (_, _, cleared) = parse_floating_hit_rects(serde_json::json!({
            "pluginId": "org.alpha",
            "rects": []
        }))
        .unwrap();
        assert!(cleared.is_empty());

        for bad in [
            serde_json::json!({"pluginId": "org.alpha", "rects": [{"x": 0.0, "y": 0.0, "width": -1.0, "height": 10.0}]}),
            serde_json::json!({"pluginId": "org.alpha", "id": "bad/id", "rects": []}),
            serde_json::json!({"pluginId": "org.alpha", "rects": [], "extra": 1}),
        ] {
            assert!(parse_floating_hit_rects(bad).is_err());
        }
    }

    #[test]
    fn set_bounds_anchored_origin_preserves_all_six_anchor_invariants() {
        let (cur_x, cur_y, cur_w, cur_h) = (500.0, 400.0, 120.0, 100.0);
        let (new_w, new_h) = (260.0, 180.0);

        // top-left: origin stays fixed
        let (x, y) = compute_anchored_origin(
            cur_x,
            cur_y,
            cur_w,
            cur_h,
            new_w,
            new_h,
            BoundsAnchor::TopLeft,
        );
        assert_eq!((x, y), (500.0, 400.0));

        // top-right: right edge & top edge stay fixed
        let (x, y) = compute_anchored_origin(
            cur_x,
            cur_y,
            cur_w,
            cur_h,
            new_w,
            new_h,
            BoundsAnchor::TopRight,
        );
        assert_eq!(x + new_w, cur_x + cur_w);
        assert_eq!(y, cur_y);

        // bottom-left: left edge & bottom edge stay fixed
        let (x, y) = compute_anchored_origin(
            cur_x,
            cur_y,
            cur_w,
            cur_h,
            new_w,
            new_h,
            BoundsAnchor::BottomLeft,
        );
        assert_eq!(x, cur_x);
        assert_eq!(y + new_h, cur_y + cur_h);

        // bottom-right: right edge & bottom edge stay fixed
        let (x, y) = compute_anchored_origin(
            cur_x,
            cur_y,
            cur_w,
            cur_h,
            new_w,
            new_h,
            BoundsAnchor::BottomRight,
        );
        assert_eq!(x + new_w, cur_x + cur_w);
        assert_eq!(y + new_h, cur_y + cur_h);

        // bottom-center: horizontal center & bottom edge stay fixed
        let (x, y) = compute_anchored_origin(
            cur_x,
            cur_y,
            cur_w,
            cur_h,
            new_w,
            new_h,
            BoundsAnchor::BottomCenter,
        );
        assert_eq!((x, y), (430.0, 320.0));
        assert_eq!(x + new_w / 2.0, cur_x + cur_w / 2.0);
        assert_eq!(y + new_h, cur_y + cur_h);

        // center: both horizontal and vertical center stay fixed
        let (x, y) = compute_anchored_origin(
            cur_x,
            cur_y,
            cur_w,
            cur_h,
            new_w,
            new_h,
            BoundsAnchor::Center,
        );
        assert_eq!(x + new_w / 2.0, cur_x + cur_w / 2.0);
        assert_eq!(y + new_h / 2.0, cur_y + cur_h / 2.0);

        // Shrinking with bottom-center also keeps invariants exact
        let (sx, sy) = compute_anchored_origin(
            430.0,
            320.0,
            260.0,
            180.0,
            96.0,
            96.0,
            BoundsAnchor::BottomCenter,
        );
        assert_eq!(sx + 96.0 / 2.0, 430.0 + 260.0 / 2.0);
        assert_eq!(sy + 96.0, 320.0 + 180.0);

        // Parser clamping & validation
        let parsed = parse_floating_set_bounds(serde_json::json!({
            "pluginId": "org.qincode.board",
            "id": "hud",
            "width": 12.0,
            "height": 900.0,
            "anchor": "bottom-center"
        }))
        .unwrap();
        assert_eq!(parsed.width, FLOATING_MIN_SIZE);
        assert_eq!(parsed.height, FLOATING_MAX_SIZE);
        assert_eq!(parsed.anchor, BoundsAnchor::BottomCenter);
        assert_eq!(parsed.id.as_deref(), Some("hud"));

        for bad in [
            serde_json::json!({"pluginId": "org.qincode.board", "width": 0.0, "height": 100.0}),
            serde_json::json!({"pluginId": "org.qincode.board", "width": 100.0, "height": -10.0}),
            serde_json::json!({"pluginId": "org.qincode.board", "width": 100.0, "height": 100.0, "x": 10.0}),
            serde_json::json!({"pluginId": "org.qincode.board", "width": 100.0, "height": 100.0, "anchor": "invalid"}),
        ] {
            assert!(parse_floating_set_bounds(bad).is_err());
        }
    }

    #[tokio::test]
    async fn popup_menu_validation_id_codec_and_state_resolution() {
        let encoded = encode_popup_menu_item_id("abc123", "pet:feed");
        assert_eq!(encoded, "se-plugin-popup:abc123:pet:feed");
        assert_eq!(
            decode_popup_menu_item_id(&encoded),
            Some(("abc123", "pet:feed"))
        );
        assert_eq!(decode_popup_menu_item_id("unrelated:id"), None);
        assert_eq!(decode_popup_menu_item_id("se-plugin-popup::action"), None);
        assert_eq!(decode_popup_menu_item_id("se-plugin-popup:nonce:"), None);

        // Valid nested menu up to depth 3
        let valid = parse_floating_popup_menu(serde_json::json!({
            "pluginId": "org.qincode.board",
            "items": [
                { "id": "open", "label": "Open" },
                { "kind": "separator" },
                { "id": "mute", "label": "Mute", "checked": true, "enabled": true },
                {
                    "kind": "submenu",
                    "label": "Level 2",
                    "items": [
                        {
                            "kind": "submenu",
                            "label": "Level 3",
                            "items": [
                                { "id": "deep", "label": "Leaf" }
                            ]
                        }
                    ]
                }
            ],
            "x": 100.0,
            "y": 200.0
        }))
        .unwrap();
        assert_eq!(valid.position, Some((100.0, 200.0)));
        assert_eq!(valid.items.len(), 4);

        // Reject depth 4 submenu
        assert!(parse_floating_popup_menu(serde_json::json!({
            "pluginId": "org.qincode.board",
            "items": [{
                "kind": "submenu",
                "label": "L1",
                "items": [{
                    "kind": "submenu",
                    "label": "L2",
                    "items": [{
                        "kind": "submenu",
                        "label": "L3",
                        "items": [{ "id": "too-deep", "label": "Too Deep" }]
                    }]
                }]
            }]
        }))
        .is_err());

        // Reject > 64 items
        let too_many: Vec<_> = (0..=POPUP_MENU_MAX_ITEMS)
            .map(|i| serde_json::json!({ "id": format!("i{i}"), "label": format!("Item {i}") }))
            .collect();
        assert!(parse_floating_popup_menu(serde_json::json!({
            "pluginId": "org.qincode.board",
            "items": too_many
        }))
        .is_err());

        // Reject empty items and half-specified coords
        assert!(parse_floating_popup_menu(serde_json::json!({
            "pluginId": "org.qincode.board",
            "items": []
        }))
        .is_err());
        assert!(parse_floating_popup_menu(serde_json::json!({
            "pluginId": "org.qincode.board",
            "items": [{ "id": "a", "label": "A" }],
            "x": 10.0
        }))
        .is_err());

        // Pending oneshot resolution & cancellation
        let menus = PluginPopupMenuState::default();
        let rx = menus.register("nonce1".to_string(), FLOATING_LABEL.to_string());
        assert!(!menus.resolve("other-menu-id"));
        assert!(menus.resolve("se-plugin-popup:nonce1:action-ok"));
        assert_eq!(rx.await.unwrap(), "action-ok");
        // Second click on same nonce is ignored
        assert!(!menus.resolve("se-plugin-popup:nonce1:action-ok"));

        // Registering a new popup on the same window cancels the previous one
        let rx_old = menus.register("nonce2".to_string(), FLOATING_LABEL.to_string());
        let rx_new = menus.register("nonce3".to_string(), FLOATING_LABEL.to_string());
        assert!(rx_old.await.is_err());
        menus.cancel_for_window(FLOATING_LABEL);
        assert!(rx_new.await.is_err());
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

    #[test]
    fn floating_bounds_position_preserves_bottom_dock_zone_without_snapping_upward() {
        // Real MacBook Pro 16" logical full bounds below 33px menu bar: y=33..1117 (height=1084).
        // Unlike work_area (which stops at y=1004 due to Dock and yanked y=1045 up to y=908),
        // full monitor bounds keep a user-parked pet at (1632, 1045) rock-solid on bubble expand/shrink.
        let full = LogicalWorkArea {
            x: 0.0,
            y: 33.0,
            width: 1728.0,
            height: 1084.0,
        };
        assert_eq!(
            resolve_floating_bounds_position((1632.0, 1045.0), 96.0, 96.0, &[full]),
            Some((1632.0, 1045.0))
        );
        // Expanding horizontally to 236px keeps the bubble fully inside horizontal screen bounds
        // while still preserving the bottom-anchored y without jumping upward by 137px.
        assert_eq!(
            resolve_floating_bounds_position((1562.0, 957.0), 236.0, 184.0, &[full]),
            Some((1492.0, 957.0))
        );
        // Top still clamps below menu bar and far off-bottom clamps keeping >= 48px visible.
        assert_eq!(
            resolve_floating_bounds_position((800.0, -20.0), 96.0, 96.0, &[full]),
            Some((800.0, 33.0))
        );
        assert_eq!(
            resolve_floating_bounds_position((800.0, 2000.0), 96.0, 96.0, &[full]),
            Some((800.0, 1069.0))
        );
    }

    #[test]
    fn macos_floating_window_level_sits_above_dock_and_below_popup_menu() {
        const MACOS_DOCK_LEVEL: isize = 20;
        const MACOS_POPUP_MENU_LEVEL: isize = 101;
        assert!(
            MACOS_ALWAYS_ON_TOP_WINDOW_LEVEL > MACOS_DOCK_LEVEL,
            "always_on_top plugin windows must sit above macOS Dock (layer 20)"
        );
        assert!(
            MACOS_ALWAYS_ON_TOP_WINDOW_LEVEL < MACOS_POPUP_MENU_LEVEL,
            "always_on_top plugin windows must stay below native NSMenu (layer 101)"
        );
        // Clearing mutually exclusive MoveToActiveSpace (1<<1) and FullScreenPrimary (1<<7)
        // prevents AppKit NSInvalidArgumentException while preserving unrelated bits.
        let initial = (1usize << 1) | (1usize << 7) | (1usize << 4);
        let merged = merge_macos_floating_collection_behavior(initial);
        assert_eq!(merged & (1 << 0), 1 << 0, "CanJoinAllSpaces must be set");
        assert_eq!(merged & (1 << 8), 1 << 8, "FullScreenAuxiliary must be set");
        assert_eq!(merged & (1 << 1), 0, "MoveToActiveSpace must be cleared");
        assert_eq!(merged & (1 << 7), 0, "FullScreenPrimary must be cleared");
        assert_eq!(merged & (1 << 4), 1 << 4, "unrelated bits preserved");
    }

    #[test]
    fn floating_plugin_prefix_matches_all_scoped_labels_for_plugin() {
        let prefix = floating_window_plugin_prefix("org.qincode.board");
        let pet_label = floating_window_label("org.qincode.board", "commander-pet");
        let other_label = floating_window_label("org.other.plugin", "commander-pet");
        assert!(pet_label.starts_with(&prefix));
        assert!(!other_label.starts_with(&prefix));
    }

    #[test]
    fn floating_cursor_reply_computes_center_relative_delta_angle_and_inside() {
        // Window at (1000, 500) size 96x96 -> center at (1048, 548).
        let outside = compute_floating_cursor_reply(
            (1048.0 + 300.0, 548.0 - 400.0),
            (1000.0, 500.0),
            (96.0, 96.0),
        );
        assert_eq!(outside.dx, 300.0);
        assert_eq!(outside.dy, -400.0);
        assert!((outside.distance - 500.0).abs() < 1e-6);
        assert!(!outside.inside);

        let inside = compute_floating_cursor_reply((1048.0, 548.0), (1000.0, 500.0), (96.0, 96.0));
        assert_eq!(inside.dx, 0.0);
        assert_eq!(inside.dy, 0.0);
        assert_eq!(inside.distance, 0.0);
        assert!(inside.inside);
    }
}
