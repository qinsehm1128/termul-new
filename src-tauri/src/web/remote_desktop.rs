//! Authenticated remote desktop transport. Pixels and input text never enter logs.
use std::{
    net::{IpAddr, SocketAddr},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use axum::{
    body::Body,
    extract::{
        ws::{CloseFrame, Message, WebSocket},
        ConnectInfo, Extension, Query, WebSocketUpgrade,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use super::{
    auth::{RemoteAccessAuthority, RemoteAuthError, RemotePrincipal},
    upgraded_connections::{UpgradedConnectionKind, UpgradedConnectionTicket},
};
use crate::{
    remote::desktop::DesktopService,
    screen::{
        self, CaptureOptions, ImageFormat, InputController, Modifiers, MouseButton, StreamCodec,
        StreamConfig, StreamEvent, StreamReceiver, StreamSession,
    },
};

const VIDEO_QUEUE: usize = 4;
static NEXT_VIEWER: AtomicU64 = AtomicU64::new(1);

/// Live desktop loss rate in permille (0..=1000), updated from client `stats`
/// reports and host queue drops. The QUIC transport reads it to toggle FEC
/// without depending on any streaming internals.
static DESKTOP_LOSS_PERMILLE: std::sync::atomic::AtomicU32 =
    std::sync::atomic::AtomicU32::new(0);

/// Live loss rate for transport FEC. Reset to 0 when a stream starts/stops.
pub(crate) fn current_loss_permille() -> u32 {
    DESKTOP_LOSS_PERMILLE.load(Ordering::Relaxed)
}

fn record_desktop_loss_permille(value: u32) {
    DESKTOP_LOSS_PERMILLE.store(value.min(1000), Ordering::Relaxed);
}

type DesktopResult<T> = Result<T, &'static str>;

/// Test-only capture override: the transport start path runs on the test
/// thread (current-thread runtime), so a thread-local fake capture lets the
/// wire negotiation be exercised without screen-recording permission.
#[cfg(test)]
type TestCapture =
    Box<dyn FnMut(&str, u32) -> Result<image::RgbaImage, screen::ScreenError> + Send + 'static>;

#[cfg(test)]
thread_local! {
    static TEST_CAPTURE: std::cell::RefCell<Option<TestCapture>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn set_test_capture(capture: TestCapture) {
    TEST_CAPTURE.with(|slot| *slot.borrow_mut() = Some(capture));
}

/// Test-only clipboard override, mirroring the capture hook. The run loop is
/// driven by the current-thread test runtime, so a thread-local is enough.
#[cfg(test)]
type TestClipboard = Box<dyn screen::Clipboard>;

#[cfg(test)]
thread_local! {
    static TEST_CLIPBOARD: std::cell::RefCell<Option<TestClipboard>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn set_test_clipboard(clipboard: TestClipboard) {
    TEST_CLIPBOARD.with(|slot| *slot.borrow_mut() = Some(clipboard));
}

fn clipboard_backend() -> Arc<dyn screen::Clipboard> {
    #[cfg(test)]
    if let Some(clipboard) = TEST_CLIPBOARD.with(|slot| slot.borrow_mut().take()) {
        return Arc::from(clipboard);
    }
    Arc::new(screen::SystemClipboard)
}

/// Starts a capture session, honoring the test-only fake capture if installed.
fn start_session(
    config: StreamConfig,
) -> Result<(StreamSession, StreamReceiver), screen::ScreenError> {
    #[cfg(test)]
    if let Some(capture) = TEST_CAPTURE.with(|slot| slot.borrow_mut().take()) {
        return StreamSession::start_with_capture(config, capture);
    }
    StreamSession::start(config)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AccessFailure {
    code: &'static str,
    capability: &'static str,
}
impl AccessFailure {
    fn new(code: &'static str, capability: &'static str) -> Self {
        Self { code, capability }
    }
}

fn error_body(code: &'static str, capability: Option<&'static str>, websocket: bool) -> Value {
    let mut value = json!({"code":code});
    if websocket {
        value["type"] = json!("error");
    } else {
        value["error"] = json!(code);
    }
    if let Some(capability) = capability {
        value["capability"] = json!(capability);
    }
    value
}
fn error(code: &'static str) -> Response {
    error_with_capability(code, None)
}
fn access_error(failure: AccessFailure) -> Response {
    error_with_capability(failure.code, Some(failure.capability))
}
fn error_with_capability(code: &'static str, capability: Option<&'static str>) -> Response {
    let status = match code {
        "UNAUTHORIZED" | "DEVICE_REVOKED" => StatusCode::UNAUTHORIZED,
        "DISPLAY_NOT_FOUND" => StatusCode::NOT_FOUND,
        "SCREEN_UNSUPPORTED" => StatusCode::NOT_IMPLEMENTED,
        "CAPTURE_FAILED" | "INPUT_FAILED" => StatusCode::INTERNAL_SERVER_ERROR,
        "INVALID_REQUEST" => StatusCode::BAD_REQUEST,
        _ => StatusCode::FORBIDDEN,
    };
    (status, Json(error_body(code, capability, false))).into_response()
}

fn gate(supported: bool, view: bool, control: bool, input: bool) -> DesktopResult<()> {
    if !supported {
        return Err("SCREEN_UNSUPPORTED");
    }
    if !view {
        return Err("DESKTOP_DISABLED");
    }
    if input && !control {
        return Err("CONTROL_DISABLED");
    }
    Ok(())
}

fn authorize(
    authority: &RemoteAccessAuthority,
    principal: &RemotePrincipal,
    service: &DesktopService,
    input: bool,
) -> Result<(), AccessFailure> {
    authority
        .require_scope(principal, "screen.view")
        .map_err(|e| AccessFailure::new(e.code(), "screen.view"))?;
    if input {
        authority
            .require_scope(principal, "screen.control")
            .map_err(|e| AccessFailure::new(e.code(), "screen.control"))?;
    }
    gate(
        screen::supported(),
        service.view_enabled(),
        service.control_enabled(),
        input,
    )
    .map_err(|code| {
        AccessFailure::new(
            code,
            if code == "CONTROL_DISABLED" {
                "screen.control"
            } else {
                "screen.view"
            },
        )
    })
}

pub async fn info(
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
    service: Option<Extension<Arc<DesktopService>>>,
) -> Response {
    let service = service.map_or_else(DesktopService::global, |Extension(s)| s);
    if let Err(e) = authority.require_scope(&principal, "screen.view") {
        return access_error(AccessFailure::new(e.code(), "screen.view"));
    }
    // Unsupported info is deliberately discoverable; no native display API is called on Linux.
    if screen::supported() && !service.view_enabled() {
        return error("DESKTOP_DISABLED");
    }
    let mut value = serde_json::to_value(service.settings()).unwrap_or_else(|_| json!({}));
    let displays = if screen::supported() {
        match screen::list_displays_async().await {
            Ok(v) => v,
            Err(screen::ScreenError::ScreenPermissionRequired) => vec![],
            Err(e) => return error(e.code()),
        }
    } else {
        vec![]
    };
    // Seams are additive: clients that do not know `displayTopology` keep the
    // flat `displays` list and stay on the per-display pointer model.
    value["displayTopology"] = json!(screen::Topology::new(displays.iter().cloned()).links());
    value["displays"] = json!(displays);
    // `codecs` is additive: old clients ignore it, new clients only send
    // `codec`/`bitrate` when `h264` is listed. Probed once and cached.
    value["codecs"] = json!(screen::available_codecs());
    // `streamFeatures` is additive too: it tells a new client that this host
    // accepts `start.features`, so the very first stream can negotiate them
    // (an old host rejects unknown `start` keys). `meta.features` remains the
    // per-stream answer.
    value["streamFeatures"] = json!(host_stream_features());
    Json(value).into_response()
}

/// Optional stream features this host can offer on some codec right now.
fn host_stream_features() -> Vec<&'static str> {
    let mut features = Vec::new();
    if screen::ltr_supported(screen::VideoCodec::H264)
        || screen::ltr_supported(screen::VideoCodec::Hevc)
    {
        features.push("ltr");
    }
    features.push("delayAbr");
    features
}

#[derive(Deserialize)]
pub struct ScreenshotQuery {
    display: String,
    format: Option<String>,
    quality: Option<u8>,
}

pub async fn screenshot(
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    Extension(principal): Extension<RemotePrincipal>,
    service: Option<Extension<Arc<DesktopService>>>,
    Query(query): Query<ScreenshotQuery>,
) -> Response {
    let service = service.map_or_else(DesktopService::global, |Extension(service)| service);
    if let Err(failure) = authorize(&authority, &principal, &service, false) {
        return access_error(failure);
    }
    let format = match query.format.as_deref().unwrap_or("jpeg") {
        "jpeg" => ImageFormat::Jpeg {
            quality: query.quality.unwrap_or(80).clamp(1, 100),
        },
        "png" => ImageFormat::Png,
        _ => return error("INVALID_REQUEST"),
    };
    let id = NEXT_VIEWER.fetch_add(1, Ordering::Relaxed);
    let mut stop = service.subscribe_stop();
    service.viewer_started(id, query.display.clone());
    let result = tokio::select! {
        biased;
        _ = stop.recv() => Err(screen::ScreenError::CaptureFailed("desktop stopped".into())),
        result = screen::capture_async(query.display.clone(), CaptureOptions { format, ..Default::default() }) => result,
    };
    service.viewer_stopped(id);
    // Do not deliver a capture that raced desktop consent or device revocation.
    let result = authorize(&authority, &principal, &service, false)
        .and_then(|_| result.map_err(|e| AccessFailure::new(e.code(), "screen.view")));
    let code = result.as_ref().map(|_| "OK").unwrap_or_else(|e| e.code);
    log::info!(
        "desktop_screenshot device_id={} display={} stable_code={}",
        principal.device_id(),
        query.display,
        code
    );
    match result {
        Ok(image) => Response::builder()
            .header("content-type", image.mime)
            .header("cache-control", "no-store")
            .body(Body::from(image.bytes))
            .unwrap()
            .into_response(),
        Err(failure) => access_error(failure),
    }
}

// Defense in depth: a paired device cannot grant itself consent, even via loopback.
fn require_desktop_operator(
    principal: Option<Extension<RemotePrincipal>>,
    ingress: Option<Extension<super::auth::IngressProvenance>>,
    peer: SocketAddr,
) -> DesktopResult<()> {
    let Some(Extension(principal)) = principal else {
        return Err("UNAUTHORIZED");
    };
    if !peer.ip().is_loopback()
        || !principal.is_legacy()
        || !matches!(
            ingress,
            Some(Extension(super::auth::IngressProvenance::LocalOperator))
        )
    {
        return Err("FORBIDDEN");
    }
    Ok(())
}
// These routes are classified LocalOperator, never remotely callable even with a paired token.
pub async fn get_settings(
    principal: Option<Extension<RemotePrincipal>>,
    ingress: Option<Extension<super::auth::IngressProvenance>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
) -> Response {
    if let Err(code) = require_desktop_operator(principal, ingress, peer) {
        return error(code);
    }
    Json(DesktopService::global().settings()).into_response()
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsBody {
    view_enabled: bool,
    control_enabled: bool,
}
pub async fn set_settings(
    principal: Option<Extension<RemotePrincipal>>,
    ingress: Option<Extension<super::auth::IngressProvenance>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<SettingsBody>,
) -> Response {
    if let Err(code) = require_desktop_operator(principal, ingress, peer) {
        return error(code);
    }
    match DesktopService::global().set_settings(body.view_enabled, body.control_enabled) {
        Ok(settings) => Json(settings).into_response(),
        Err(_) => error("SETTINGS_FAILED"),
    }
}
pub async fn emergency_stop(
    principal: Option<Extension<RemotePrincipal>>,
    ingress: Option<Extension<super::auth::IngressProvenance>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
) -> Response {
    if let Err(code) = require_desktop_operator(principal, ingress, peer) {
        return error(code);
    }
    match DesktopService::global().emergency_stop() {
        Ok(()) => Json(json!({"ok":true})).into_response(),
        Err(_) => error("SETTINGS_FAILED"),
    }
}

pub async fn stream(
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    registry: Option<Extension<Arc<super::upgraded_connections::UpgradedConnectionRegistry>>>,
    service: Option<Extension<Arc<DesktopService>>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let principal = match upgrade_principal(&authority, peer.ip(), &headers) {
        Ok(v) => v,
        Err(e) => return access_error(AccessFailure::new(e.code(), "screen.view")),
    };
    let registry = registry.map_or_else(
        super::upgraded_connections::UpgradedConnectionRegistry::global,
        |Extension(r)| r,
    );
    let service = service.map_or_else(DesktopService::global, |Extension(s)| s);
    ws.max_message_size(screen::MAX_CLIPBOARD_BYTES + 16 * 1024)
        .on_upgrade(move |socket| async move {
            let ticket = match &principal {
                Some(p) => registry.admit_device(UpgradedConnectionKind::Desktop, p.device_id()),
                None => registry.admit(UpgradedConnectionKind::Desktop),
            };
            if let Some(ticket) = ticket {
                run(socket, authority, principal, peer.ip(), ticket, service).await;
            }
        })
        .into_response()
}
fn upgrade_principal(
    authority: &RemoteAccessAuthority,
    peer: IpAddr,
    headers: &HeaderMap,
) -> Result<Option<RemotePrincipal>, RemoteAuthError> {
    authority.verify_origin(headers.get(axum::http::header::ORIGIN))?;
    let Some(header) = headers.get(axum::http::header::AUTHORIZATION) else {
        return Ok(None);
    };
    let token = header
        .to_str()
        .ok()
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or(RemoteAuthError::InvalidCredential)?;
    let principal = authority.verify_bearer_for_peer(token, peer)?;
    authority.require_scope(&principal, "screen.view")?;
    Ok(Some(principal))
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum ClientMessage {
    Authenticate {
        #[serde(default)]
        id: Option<String>,
        payload: AuthPayload,
    },
    Start {
        display: String,
        fps: Option<u32>,
        #[serde(rename = "maxWidth")]
        max_width: Option<u32>,
        quality: Option<u8>,
        /// Frozen P1 protocol: `"h264"` or `"jpeg"`, default JPEG.
        codec: Option<StreamCodec>,
        /// H.264 average bitrate in kbps (500..=20000, default 4000).
        bitrate: Option<u32>,
        /// Client-declared optional features (`"ltr"`, `"delayAbr"`). Absent
        /// on old iOS, which then gets exactly the pre-feature behaviour.
        #[serde(default)]
        features: Vec<String>,
    },
    SwitchDisplay {
        display: String,
    },
    Keyframe,
    Stop,
    Pointer {
        display: String,
        u: f64,
        v: f64,
    },
    Button {
        button: MouseButton,
        down: bool,
    },
    Click {
        display: String,
        button: MouseButton,
        count: u8,
    },
    Scroll {
        display: String,
        dx: i32,
        dy: i32,
    },
    Key {
        code: String,
        down: bool,
        #[serde(default)]
        modifiers: Modifiers,
    },
    Text {
        text: String,
    },
    ClipboardSet {
        text: String,
    },
    ClipboardGet,
    Reconfigure {
        fps: Option<u32>,
        #[serde(rename = "maxWidth")]
        max_width: Option<u32>,
        bitrate: Option<u32>,
        quality: Option<u32>,
    },
    /// Client reception report for closed-loop ABR. View-only: a viewer that
    /// cannot control the desktop still reports loss so the host can adapt.
    Stats {
        #[serde(rename = "ackedSeq")]
        acked_seq: u32,
        #[serde(rename = "lostFrames")]
        lost_frames: u32,
        #[serde(rename = "receivedFrames")]
        received_frames: u32,
        #[serde(rename = "jitterMs")]
        jitter_ms: u32,
        #[serde(rename = "rttMs")]
        rtt_ms: u32,
        /// Long-term-reference tokens the client decoded and now holds. Only
        /// meaningful after `meta.features` listed `ltr`.
        #[serde(default, rename = "ltrAcks")]
        ltr_acks: Option<Vec<u64>>,
        /// Queuing-delay estimate in ms; only after `delayAbr` was negotiated.
        #[serde(default, rename = "queueMs")]
        queue_ms: Option<u32>,
        /// Delay trend (ms per 4 frames); only after `delayAbr` was negotiated.
        #[serde(default, rename = "trendMs")]
        trend_ms: Option<i32>,
    },
    /// Client lost picture continuity after `fromSeq` and asks for an LTR
    /// refresh. Same permission as `stats`; the wire key is camelCase.
    Recover {
        #[serde(rename = "fromSeq")]
        from_seq: u64,
    },
}

/// Server-initiated text messages that are not tied to a request id.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerMessage {
    ClipboardSync { text: String },
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AuthPayload {
    token: String,
}
impl ClientMessage {
    fn input(&self) -> bool {
        matches!(
            self,
            Self::Pointer { .. }
                | Self::Button { .. }
                | Self::Click { .. }
                | Self::Scroll { .. }
                | Self::Key { .. }
                | Self::Text { .. }
                | Self::ClipboardSet { .. }
                | Self::ClipboardGet
        )
    }
}

struct LiveStream {
    session: StreamSession,
    receiver: StreamReceiver,
    display: String,
    /// Negotiated `meta.features` for this stream; every later meta echoes it.
    features: Vec<&'static str>,
}
impl Drop for LiveStream {
    fn drop(&mut self) {
        self.session.stop();
    }
}

fn send_json(tx: &mpsc::Sender<Message>, value: Value) -> bool {
    tx.try_send(Message::Text(value.to_string().into())).is_ok()
}
fn send_error(tx: &mpsc::Sender<Message>, code: &'static str) -> bool {
    send_json(tx, error_body(code, None, true))
}
fn send_access_error(tx: &mpsc::Sender<Message>, failure: AccessFailure) -> bool {
    send_json(tx, error_body(failure.code, Some(failure.capability), true))
}

struct DesktopClose {
    code: u16,
    reason: &'static str,
    error: Option<Value>,
}
impl DesktopClose {
    fn normal() -> Self {
        Self {
            code: 1000,
            reason: "closed",
            error: None,
        }
    }
    fn failure(failure: AccessFailure) -> Self {
        Self {
            code: if failure.code == "DEVICE_REVOKED" {
                1008
            } else {
                1000
            },
            reason: failure.code,
            error: Some(error_body(failure.code, Some(failure.capability), true)),
        }
    }
    fn stopped() -> Self {
        Self::failure(AccessFailure::new("DESKTOP_STOPPED", "screen.view"))
    }
}

fn cancellation_close(
    authority: &RemoteAccessAuthority,
    principal: Option<&RemotePrincipal>,
    active: bool,
) -> DesktopClose {
    if let Some(principal) = principal {
        if let Err(error) = authority.require_scope(principal, "screen.view") {
            return DesktopClose::failure(AccessFailure::new(error.code(), "screen.view"));
        }
        if active {
            if let Err(error) = authority.require_scope(principal, "screen.control") {
                return DesktopClose::failure(AccessFailure::new(error.code(), "screen.control"));
            }
        }
    }
    // Registry-wide shutdown/cancellation is not proof that the device was revoked.
    let mut close = DesktopClose::stopped();
    close.code = 1001;
    close
}
// A transport drop invalidates delta ancestry; recovery is mandatory and never awaits the writer.
// `recover(true)` is called when the dropped packet was itself the repair frame
// (keyframe or LTR refresh): the follow-up must then bypass the coalesce window.
fn send_frame(tx: &mpsc::Sender<Message>, bytes: Vec<u8>, recover: impl FnOnce(bool)) -> bool {
    match tx.try_send(Message::Binary(bytes.into())) {
        Ok(()) => true,
        Err(mpsc::error::TrySendError::Full(dropped)) => {
            let was_repair = match dropped {
                Message::Binary(bytes) => dropped_packet_is_repair(&bytes),
                _ => false,
            };
            log::info!("desktop_frame_dropped reason=queue_full repair={was_repair}");
            recover(was_repair);
            true
        }
        Err(mpsc::error::TrySendError::Closed(_)) => false,
    }
}

/// Whether a desktop binary packet is a self-contained repair frame: a JPEG
/// keyframe, an H.264/HEVC IDR, or an LTR refresh (`recovery: true`).
fn dropped_packet_is_repair(bytes: &[u8]) -> bool {
    if bytes.len() < 4 {
        return false;
    }
    let Ok(header_len) = <[u8; 4]>::try_from(&bytes[..4]) else {
        return false;
    };
    let header_len = u32::from_be_bytes(header_len) as usize;
    if header_len == 0 || header_len > screen::MAX_HEADER_BYTES {
        return false;
    }
    let Some(end) = 4usize.checked_add(header_len).filter(|end| *end <= bytes.len()) else {
        return false;
    };
    let Ok(header) = serde_json::from_slice::<serde_json::Value>(&bytes[4..end]) else {
        return false;
    };
    let is_video = matches!(header["type"].as_str(), Some("h264" | "hevc"));
    header["type"] == "key"
        || (is_video && header["key"] == true)
        || (is_video && header["recovery"] == true)
}

// Dropping a controller synchronously invalidates its native-emission token
// and flushes all queued requests, without disturbing the viewer.
fn drop_controller(
    input: &mut Option<InputController>,
    active: &mut bool,
    service: &DesktopService,
    id: u64,
) {
    if let Some(controller) = input.take() {
        controller.invalidate();
        drop(controller);
    }
    *active = false;
    service.controller_stopped(id);
}

fn recheck_controller(
    tx: &mpsc::Sender<Message>,
    authority: &RemoteAccessAuthority,
    principal: &RemotePrincipal,
    input: &mut Option<InputController>,
    active: &mut bool,
    service: &DesktopService,
    id: u64,
) -> bool {
    if input.is_some()
        && authority
            .require_scope(principal, "screen.control")
            .is_err()
    {
        drop_controller(input, active, service, id);
        return send_json(
            tx,
            json!({"type":"control_state","enabled":false,"active":false}),
        ) && send_access_error(tx, AccessFailure::new("FORBIDDEN", "screen.control"));
    }
    true
}

/// Rebinds the live input controller to a different display without revoking
/// control: queued input for the previous display is discarded and the cached
/// topology is refreshed, while the controller token/generation stay valid.
fn rebind_controller(input: &mut Option<InputController>, display: &str) {
    let Some(controller) = input.as_ref() else {
        return;
    };
    controller.flush_pending();
    if let Err(error) = controller.refresh_displays() {
        log::debug!(
            "operation=desktop_display_rebind_failed display={display} stable_code={}",
            error.code()
        );
    }
}

fn send_clipboard_sync(tx: &mpsc::Sender<Message>, text: &str) -> bool {
    match serde_json::to_value(ServerMessage::ClipboardSync {
        text: text.to_owned(),
    }) {
        Ok(value) => send_json(tx, value),
        Err(_) => false,
    }
}

async fn run(
    socket: WebSocket,
    authority: Arc<RemoteAccessAuthority>,
    principal: Option<RemotePrincipal>,
    peer: IpAddr,
    ticket: UpgradedConnectionTicket,
    service: Arc<DesktopService>,
) {
    run_with_input(socket, authority, principal, peer, ticket, service, None).await;
}

async fn run_with_input(
    socket: WebSocket,
    authority: Arc<RemoteAccessAuthority>,
    mut principal: Option<RemotePrincipal>,
    peer: IpAddr,
    ticket: UpgradedConnectionTicket,
    service: Arc<DesktopService>,
    initial_input: Option<InputController>,
) {
    let id = NEXT_VIEWER.fetch_add(1, Ordering::Relaxed);
    let cancel = ticket.cancel_token();
    if let Some(p) = &principal {
        ticket.bind_device(p.device_id());
    }
    let mut stops = service.subscribe_stop();
    let mut devices = authority.subscribe_devices();
    let (mut sink, mut source) = socket.split();
    let (tx, mut rx) = mpsc::channel(VIDEO_QUEUE);
    let (close_tx, mut close_rx) = oneshot::channel::<DesktopClose>();
    let writer = tokio::spawn(async move {
        let close = loop {
            tokio::select! {
                biased;
                reason = &mut close_rx => break reason.unwrap_or_else(|_|DesktopClose::normal()),
                msg = rx.recv() => match msg {
                    Some(msg) => {
                        tokio::select! {
                            biased;
                            reason = &mut close_rx => break reason.unwrap_or_else(|_|DesktopClose::normal()),
                            sent = tokio::time::timeout(Duration::from_secs(10), sink.send(msg)) => {
                                if !matches!(sent, Ok(Ok(()))) { let mut close=DesktopClose::normal(); close.code=1001; close.reason="slow consumer"; break close }
                            }
                        }
                    }
                    None => break DesktopClose::normal(),
                }
            }
        };
        // Deliver the terminal policy error directly, ahead of queued video and Close.
        if let Some(error) = close.error {
            let _ = tokio::time::timeout(
                Duration::from_secs(1),
                sink.send(Message::Text(error.to_string().into())),
            )
            .await;
        }
        let _ = tokio::time::timeout(
            Duration::from_secs(1),
            sink.send(Message::Close(Some(CloseFrame {
                code: close.code,
                reason: close.reason.into(),
            }))),
        )
        .await;
    });
    let mut stream: Option<LiveStream> = None;
    let mut input = initial_input;
    let mut control_active = false;
    let mut last_control = service.control_enabled();
    let mut pump = tokio::time::interval(Duration::from_millis(15));
    pump.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
    heartbeat.tick().await;
    let clipboard = clipboard_backend();
    let mut clipboard_active = false;
    let mut last_clipboard: Option<u64> = None;
    let mut clipboard_tick = tokio::time::interval(Duration::from_secs(1));
    clipboard_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    clipboard_tick.tick().await;
    let auth_deadline = tokio::time::sleep(Duration::from_secs(10));
    tokio::pin!(auth_deadline);
    let mut close = DesktopClose::normal();
    loop {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => { close = cancellation_close(&authority,principal.as_ref(),control_active); break; }
            _ = stops.recv() => { close = DesktopClose::failure(AccessFailure::new(if service.view_enabled(){"DESKTOP_STOPPED"}else{"DESKTOP_DISABLED"},"screen.view")); break; }
            _ = &mut auth_deadline, if principal.is_none() => { close = DesktopClose::failure(AccessFailure::new("UNAUTHORIZED","screen.view")); break; }
            _ = heartbeat.tick() => {
                if tx.try_send(Message::Ping(vec![].into())).is_err() { break; }
            }
            changed = devices.changed() => {
                if changed.is_err() { break; }
                if let Some(p) = &principal {
                    if let Err(error)=authority.require_scope(p,"screen.view") { close=DesktopClose::failure(AccessFailure::new(error.code(),"screen.view")); break; }
                    if !recheck_controller(&tx,&authority,p,&mut input,&mut control_active,&service,id) { break; }
                }
            }
            _ = pump.tick() => {
                if writer.is_finished() { break; }
                if let Some(p) = &principal {
                    if let Err(error)=authority.require_scope(p,"screen.view") { close=DesktopClose::failure(AccessFailure::new(error.code(),"screen.view")); break; }
                    if !recheck_controller(&tx,&authority,p,&mut input,&mut control_active,&service,id) { break; }
                    let enabled = service.control_enabled();
                    if last_control && !enabled { close=DesktopClose::failure(AccessFailure::new("CONTROL_DISABLED","screen.control")); break; }
                    if !enabled {
                        input = None;
                        control_active = false;
                        clipboard_active = false;
                        last_clipboard = None;
                    }
                    if enabled != last_control {
                        last_control = enabled;
                        if !send_json(&tx,json!({"type":"control_state","enabled":enabled,"active":input.is_some()})) {break}
                    }
                }
                if let Some(live) = &stream {
                    if !service.view_enabled() { close=DesktopClose::failure(AccessFailure::new("DESKTOP_DISABLED","screen.view")); break; }
                    match live.receiver.try_recv() {
                        Ok(StreamEvent::Frame(packet)) => {
                            let ltr = live.features.contains(&"ltr");
                            let session = &live.session;
                            if !send_frame(&tx,packet,|was_repair| {
                                session.note_host_queue_drop();
                                record_desktop_loss_permille(session.loss_permille());
                                log::info!("desktop_frame_recover reason=queue_full ltr={ltr} was_repair={was_repair}");
                                match (was_repair, ltr) {
                                    // The repair frame itself was lost: do not wait for the window.
                                    (true, true) => session.request_recovery_now(),
                                    (true, false) => session.request_keyframe_now(),
                                    // Any other drop: ask for an LTR refresh when the client can
                                    // decode one, otherwise for a full keyframe.
                                    (false, true) => session.request_recovery(),
                                    (false, false) => session.request_keyframe(),
                                }
                            }) { break; }
                        }
                        Ok(StreamEvent::Error(e)) => { send_error(&tx,e.code()); stop_stream(&mut stream,&service,id,&principal,"CAPTURE_FAILED"); }
                        Err(std::sync::mpsc::TryRecvError::Disconnected) => { stop_stream(&mut stream,&service,id,&principal,"OK"); }
                        Err(std::sync::mpsc::TryRecvError::Empty) => {}
                    }
                }
            }
            _ = clipboard_tick.tick() => {
                if !clipboard_active { continue; }
                let Some(p) = &principal else {
                    clipboard_active = false;
                    continue;
                };
                if !service.control_enabled()
                    || authority.require_scope(p, "screen.control").is_err()
                {
                    clipboard_active = false;
                    last_clipboard = None;
                    continue;
                }
                match clipboard.read_text() {
                    Ok(text) if screen::clipboard_payload_within_limit(&text) => {
                        let fingerprint = screen::clipboard_fingerprint(&text);
                        if last_clipboard != Some(fingerprint) {
                            last_clipboard = Some(fingerprint);
                            log::debug!(
                                "desktop_clipboard_sync device_id={} bytes={}",
                                p.device_id(),
                                text.len()
                            );
                            if !send_clipboard_sync(&tx, &text) { break; }
                        }
                    }
                    Ok(_) => {
                        // Oversized host clipboard: never forward it.
                        log::debug!(
                            "desktop_clipboard_skipped device_id={} stable_code=TOO_LARGE",
                            p.device_id()
                        );
                    }
                    Err(error) => {
                        log::warn!(
                            "desktop_clipboard_read_failed device_id={} stable_code={}",
                            p.device_id(),
                            error.code()
                        );
                        // Stop polling until the client explicitly re-enables.
                        clipboard_active = false;
                    }
                }
            }
            message = source.next() => {
                let text = match message {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Binary(bytes))) => match decode_binary_json_frame(&bytes) {
                        Ok(text) => text.into(),
                        Err(reason) => {
                            log::warn!("desktop_invalid_frame reason={reason} bytes={}", bytes.len());
                            if !send_error(&tx, "INVALID_REQUEST") { break }
                            continue;
                        }
                    },
                    Some(Ok(Message::Ping(bytes))) => { if tx.try_send(Message::Pong(bytes)).is_err(){break} continue },
                    Some(Ok(Message::Pong(_))) => continue,
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                };
                let msg = match serde_json::from_str::<ClientMessage>(&text) { Ok(msg) => msg, Err(_) => { if !send_error(&tx,"INVALID_REQUEST") {break} continue } };
                if let ClientMessage::Authenticate { id: request_id, payload } = msg {
                    if principal.is_none() {
                        match authority.verify_bearer_for_peer(&payload.token,peer).and_then(|p| {authority.require_scope(&p,"screen.view")?;Ok(p)}) {
                            Ok(p) => { ticket.bind_device(p.device_id()); principal=Some(p); }
                            Err(e) => { close=DesktopClose::failure(AccessFailure::new(e.code(),"screen.view")); break; }
                        }
                    }
                    if !send_json(&tx,json!({"id":request_id,"type":"response","success":true,"payload":{}})) {break}
                    continue;
                }
                let Some(p) = &principal else { close=DesktopClose::failure(AccessFailure::new("UNAUTHORIZED","screen.view")); break };
                if let Err(rejected) = if matches!(msg,ClientMessage::Stop) { Ok(()) } else { authorize(&authority,p,&service,msg.input()) } {
                    if msg.input() { log::warn!("desktop_input_rejected device_id={} display={} stable_code={}",p.device_id(),stream.as_ref().map(|s|s.display.as_str()).unwrap_or("none"),rejected.code); }
                    if rejected.code == "FORBIDDEN" && rejected.capability == "screen.control" {
                        drop_controller(&mut input,&mut control_active,&service,id);
                        if !send_json(&tx,json!({"type":"control_state","enabled":false,"active":false})) || !send_access_error(&tx,rejected) { break; }
                        continue;
                    }
                    close=DesktopClose::failure(rejected); break;
                }
                let is_input=msg.input();
                let result: DesktopResult<()> = match msg {
                    ClientMessage::Start {display,fps,max_width,quality,codec,bitrate,features} => {
                        let requested_codec = codec.unwrap_or(StreamCodec::Jpeg);
                        let requested_bitrate = bitrate.unwrap_or(0);
                        match screen::list_displays_async().await {
                            Err(e) => Err(e.code()),
                            Ok(displays) if !displays.iter().any(|d|d.id==display) => Err("DISPLAY_NOT_FOUND"),
                            Ok(displays) => {
                                drop_controller(&mut input,&mut control_active,&service,id);
                                clipboard_active=false;
                                last_clipboard=None;
                                stop_stream(&mut stream,&service,id,&principal,"OK");
                                record_desktop_loss_permille(0);
                                match start_session(StreamConfig {
                                    display:display.clone(),
                                    fps:fps.unwrap_or(0),
                                    max_width:max_width.unwrap_or(1920),
                                    quality:quality.unwrap_or(80),
                                    queue_capacity:2,
                                    codec:requested_codec,
                                    bitrate_kbps:requested_bitrate,
                                }) {
                                    Err(e) => Err(e.code()),
                                    Ok((session,receiver)) => {
                                        // The session reports the codec it actually negotiated.
                                        let codec = session.codec();
                                        let fps = screen::clamp_fps(codec, Some(fps.unwrap_or(0)));
                                        let bitrate_kbps = screen::clamp_bitrate_kbps(Some(requested_bitrate));
                                        service.viewer_started(id,display.clone());
                                        log::info!(
                                            "desktop_stream_start device_id={} display={} stable_code=OK codec={} requested_codec={} fps={} bitrate_kbps={}",
                                            p.device_id(),display,codec.as_str(),requested_codec.as_str(),fps,bitrate_kbps
                                        );
                                        if requested_codec != codec {
                                            log::warn!(
                                                "desktop_h264_fallback device_id={} requested={} codec={}",
                                                p.device_id(),requested_codec.as_str(),codec.as_str()
                                            );
                                        }
                                        // Feature negotiation (plan §0): the host lists a capability
                                        // only when the client declared it AND the host can do it now.
                                        // `ltr` needs a video codec whose encoder lists EnableLTR
                                        // (probed per codec before this meta, no encoder needed yet).
                                        // `delayAbr` needs nothing from the encoder.
                                        let client_features = features;
                                        let host_ltr = match codec {
                                            StreamCodec::H264 => screen::ltr_supported(screen::VideoCodec::H264),
                                            StreamCodec::Hevc => screen::ltr_supported(screen::VideoCodec::Hevc),
                                            StreamCodec::Jpeg => false,
                                        };
                                        let features: Vec<&str> = [
                                            ("ltr", host_ltr),
                                            ("delayAbr", true),
                                        ]
                                        .into_iter()
                                        .filter(|(name, capable)| {
                                            *capable && client_features.iter().any(|f| f == name)
                                        })
                                        .map(|(name, _)| name)
                                        .collect();
                                        let ltr = features.contains(&"ltr");
                                        let delay_abr = features.contains(&"delayAbr");
                                        session.set_client_features(ltr, delay_abr);
                                        log::info!(
                                            "desktop_features device_id={} client={:?} negotiated={:?}",
                                            p.device_id(), client_features, features
                                        );
                                        let cursor_hidden=session.cursor_hidden();
                                        stream=Some(LiveStream{session,receiver,display:display.clone(),features:features.clone()});
                                        if !send_json(&tx,json!({"type":"meta","displays":displays,"display":display,"fps":fps,"codec":codec.as_str(),"bitrate":bitrate_kbps,"maxWidth":max_width.unwrap_or(1920),"cursorHidden":cursor_hidden,"features":features})) {break}
                                        if !send_json(&tx,json!({"type":"control_state","enabled":service.control_enabled(),"active":false})) {break}
                                        Ok(())
                                    }
                                }
                            }
                        }
                    }
                    ClientMessage::SwitchDisplay{display} => {
                        match (&mut stream,screen::list_displays_async().await) {
                            (_,Err(e))=>Err(e.code()),
                            (Some(live),Ok(displays)) if displays.iter().any(|d|d.id==display) => {
                                match live.session.switch_display(display.clone()) {
                                    Err(e) => Err(e.code()),
                                    Ok(()) => {
                                        // Preserve active control: flush input queued
                                        // for the old display and rebind the cached
                                        // topology instead of dropping the controller.
                                        rebind_controller(&mut input,&display);
                                        live.display=display.clone();
                                        service.set_viewer_display(id,display.clone());
                                        let settings=live.session.settings();
                                        if !send_json(&tx,json!({"type":"control_state","enabled":service.control_enabled() && authority.require_scope(p,"screen.control").is_ok(),"active":control_active && input.is_some()})){break}
                                        if !send_json(&tx,json!({"type":"meta","displays":displays,"display":display,"fps":settings.fps,"codec":live.session.codec().as_str(),"bitrate":settings.bitrate_kbps,"maxWidth":settings.max_width,"cursorHidden":live.session.cursor_hidden(),"features":live.features})){break}
                                        Ok(())
                                    }
                                }
                            }
                            _=>Err("DISPLAY_NOT_FOUND"),
                        }
                    }
                    ClientMessage::Reconfigure{fps,max_width,bitrate,quality} => {
                        match &stream {
                            None => Err("INVALID_REQUEST"),
                            Some(live) => match live.session.reconfigure(fps,max_width,bitrate,quality) {
                                Err(e) => Err(e.code()),
                                Ok(settings) => match screen::list_displays_async().await {
                                    Err(e) => Err(e.code()),
                                    Ok(displays) => {
                                        log::info!(
                                            "desktop_stream_reconfigure device_id={} display={} stable_code=OK fps={} max_width={} bitrate_kbps={} quality={}",
                                            p.device_id(),live.display,settings.fps,settings.max_width,settings.bitrate_kbps,settings.quality
                                        );
                                        if !send_json(&tx,json!({"type":"meta","displays":displays,"display":live.display,"fps":settings.fps,"codec":live.session.codec().as_str(),"bitrate":settings.bitrate_kbps,"maxWidth":settings.max_width,"cursorHidden":live.session.cursor_hidden(),"features":live.features})){break}
                                        Ok(())
                                    }
                                }
                            }
                        }
                    }
                    ClientMessage::ClipboardSet{text} => {
                        if !screen::clipboard_payload_within_limit(&text) {
                            log::warn!(
                                "desktop_clipboard_set device_id={} bytes={} stable_code=TOO_LARGE",
                                p.device_id(),text.len()
                            );
                            Err("INVALID_REQUEST")
                        } else {
                            match clipboard.write_text(&text) {
                                Ok(()) => {
                                    clipboard_active=true;
                                    // Suppress the echo the next poll would see.
                                    last_clipboard=Some(screen::clipboard_fingerprint(&text));
                                    log::info!(
                                        "desktop_clipboard_set device_id={} bytes={} stable_code=OK",
                                        p.device_id(),text.len()
                                    );
                                    Ok(())
                                }
                                Err(error) => {
                                    log::warn!(
                                        "desktop_clipboard_set device_id={} bytes={} stable_code={}",
                                        p.device_id(),text.len(),error.code()
                                    );
                                    Err(error.code())
                                }
                            }
                        }
                    }
                    ClientMessage::ClipboardGet => {
                        clipboard_active=true;
                        match clipboard.read_text() {
                            Ok(text) if screen::clipboard_payload_within_limit(&text) => {
                                last_clipboard=Some(screen::clipboard_fingerprint(&text));
                                log::info!(
                                    "desktop_clipboard_get device_id={} bytes={} stable_code=OK",
                                    p.device_id(),text.len()
                                );
                                if !send_clipboard_sync(&tx,&text) {break}
                                Ok(())
                            }
                            Ok(_) => {
                                log::warn!(
                                    "desktop_clipboard_get device_id={} stable_code=TOO_LARGE",
                                    p.device_id()
                                );
                                Err("INVALID_REQUEST")
                            }
                            Err(error) => {
                                log::warn!(
                                    "desktop_clipboard_get device_id={} stable_code={}",
                                    p.device_id(),error.code()
                                );
                                clipboard_active=false;
                                Err(error.code())
                            }
                        }
                    }
                    ClientMessage::Keyframe => { if let Some(live)=&stream {live.session.request_keyframe();Ok(())} else {Err("INVALID_REQUEST")} }
                    ClientMessage::Recover { from_seq } => {
                        // View-only continuity repair; same permission as stats.
                        match &stream {
                            None => Err("INVALID_REQUEST"),
                            Some(live) => {
                                log::info!(
                                    "desktop_recover device_id={} from_seq={from_seq} ltr={}",
                                    p.device_id(),
                                    live.features.contains(&"ltr")
                                );
                                live.session.request_recovery();
                                Ok(())
                            }
                        }
                    }
                    ClientMessage::Stats{acked_seq,lost_frames,received_frames,jitter_ms,rtt_ms,ltr_acks,queue_ms,trend_ms} => {
                        // View-only telemetry: no `screen.control` required.
                        match &stream {
                            None => Ok(()),
                            Some(live) => {
                                // Acknowledged LTR tokens only count when `ltr` was negotiated.
                                if live.features.contains(&"ltr") {
                                    if let Some(tokens) = ltr_acks.as_deref() {
                                        live.session.acknowledge_ltr(tokens);
                                    }
                                }
                                let permille=live.session.report_stats(screen::ClientStats {
                                    acked_seq,lost_frames,received_frames,jitter_ms,rtt_ms,
                                    queue_ms,trend_ms,
                                });
                                record_desktop_loss_permille(permille);
                                log::debug!(
                                    "desktop_stats device_id={} loss_permille={permille} rtt_ms={rtt_ms} jitter_ms={jitter_ms} queue_ms={queue_ms:?} trend_ms={trend_ms:?}",
                                    p.device_id()
                                );
                                Ok(())
                            }
                        }
                    }
                    ClientMessage::Stop => { close=DesktopClose::stopped(); break; }
                    msg => {
                        let result=inject(msg,&stream,&mut input,&authority,p);
                        if result.is_ok() && !control_active {
                            control_active=true;
                            clipboard_active=true;
                            service.controller_active(id);
                            if !send_json(&tx,json!({"type":"control_state","enabled":true,"active":true})){break}
                        }
                        if let Err(rejected)=&result {
                            log::warn!("desktop_input_rejected device_id={} display={} stable_code={}",p.device_id(),stream.as_ref().map(|s|s.display.as_str()).unwrap_or("none"),rejected);
                        }
                        result
                    }
                };
                if let Err(e)=result {if !send_access_error(&tx,AccessFailure::new(e,if is_input{"screen.control"}else{"screen.view"})){break}}
            }
        }
    }
    stop_stream(
        &mut stream,
        &service,
        id,
        &principal,
        close
            .error
            .as_ref()
            .and_then(|error| error["code"].as_str())
            .unwrap_or("OK"),
    );
    drop(input);
    let _ = close_tx.send(close);
    drop(tx);
    let _ = writer.await;
}

fn stop_stream(
    stream: &mut Option<LiveStream>,
    service: &DesktopService,
    id: u64,
    principal: &Option<RemotePrincipal>,
    code: &str,
) {
    if let Some(live) = stream.take() {
        log::info!(
            "desktop_stream_stop device_id={} display={} stable_code={}",
            principal
                .as_ref()
                .map(|p| p.device_id())
                .unwrap_or("legacy"),
            live.display,
            code
        );
        drop(live);
    }
    record_desktop_loss_permille(0);
    service.viewer_stopped(id);
}
fn inject(
    msg: ClientMessage,
    stream: &Option<LiveStream>,
    input: &mut Option<InputController>,
    authority: &Arc<RemoteAccessAuthority>,
    principal: &RemotePrincipal,
) -> DesktopResult<()> {
    let display = &stream.as_ref().ok_or("INVALID_REQUEST")?.display;
    if input.is_none() {
        let authority = Arc::clone(authority);
        let principal = principal.clone();
        *input = Some(
            InputController::with_authorization(Some(Arc::new(move || {
                authority
                    .require_scope(&principal, "screen.control")
                    .is_ok()
            })))
            .map_err(|e| e.code())?,
        )
    }
    let controller = input.as_ref().ok_or("INPUT_PERMISSION_REQUIRED")?;
    let result = match msg {
        ClientMessage::Pointer { display: d, u, v } if &d == display => {
            controller.pointer_move(display, u, v)
        }
        ClientMessage::Button { button, down } => controller.button(display, button, down),
        ClientMessage::Click {
            display: d,
            button,
            count,
        } if &d == display => controller.click(display, &button, count),
        ClientMessage::Scroll { display: d, dx, dy } if &d == display => {
            controller.scroll(display, dx, dy)
        }
        ClientMessage::Key {
            code,
            down,
            modifiers,
        } => controller.key(display, &code, down, modifiers),
        ClientMessage::Text { text } => controller.text(display, &text),
        _ => return Err("INVALID_REQUEST"),
    };
    result.map_err(|e| e.code())
}

fn decode_binary_json_frame(bytes: &[u8]) -> Result<String, &'static str> {
    let text = std::str::from_utf8(bytes).map_err(|_| "binary_non_utf8")?;
    if !text.trim_start().starts_with('{') {
        return Err("binary_non_json");
    }
    Ok(text.to_owned())
}

#[cfg(test)]
#[path = "remote_desktop_shutdown_tests.rs"]
mod shutdown_tests;

#[cfg(test)]
#[path = "remote_desktop_tests.rs"]
mod transport_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn gate_defaults_and_unsupported() {
        assert_eq!(gate(true, false, false, false), Err("DESKTOP_DISABLED"));
        assert_eq!(gate(true, true, false, true), Err("CONTROL_DISABLED"));
        assert_eq!(gate(false, true, false, false), Err("SCREEN_UNSUPPORTED"));
        assert!(gate(true, true, false, false).is_ok());
    }
    #[test]
    fn ws_messages_parse_and_reject_ambiguous_payloads() {
        for text in [
            r#"{"type":"start","display":"1","maxWidth":1024,"fps":3}"#,
            r#"{"type":"switch_display","display":"2"}"#,
            r#"{"type":"keyframe"}"#,
            r#"{"type":"stop"}"#,
            r#"{"type":"pointer","display":"1","u":0.3,"v":0.4}"#,
            r#"{"type":"button","button":"left","down":true}"#,
            r#"{"type":"click","display":"1","button":"left","count":2}"#,
            r#"{"type":"scroll","display":"1","dx":0,"dy":20}"#,
            r#"{"type":"key","code":"KeyA","down":true,"modifiers":{"shift":true}}"#,
            r#"{"type":"text","text":"hello"}"#,
            r#"{"type":"clipboard_set","text":"hello"}"#,
            r#"{"type":"clipboard_get"}"#,
            r#"{"type":"reconfigure","fps":30,"maxWidth":1920,"bitrate":4000,"quality":80}"#,
            r#"{"type":"reconfigure"}"#,
            r#"{"id":"1","type":"authenticate","payload":{"token":"secret"}}"#,
        ] {
            assert!(
                serde_json::from_str::<ClientMessage>(text).is_ok(),
                "{text}"
            );
        }
        // `maxWidth` is camelCase on the wire; snake_case is rejected.
        assert!(serde_json::from_str::<ClientMessage>(
            r#"{"type":"reconfigure","max_width":1920}"#
        )
        .is_err());
        // Reconfigure fields are optional but typed.
        assert!(serde_json::from_str::<ClientMessage>(
            r#"{"type":"reconfigure","fps":-1}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ClientMessage>(
            r#"{"type":"clipboard_set","text":42}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ClientMessage>(
            r#"{"type":"start","display":"1","token":"bad"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ClientMessage>(
            r#"{"type":"pointer","display":"1","u":null,"v":0}"#
        )
        .is_err());
    }
    #[tokio::test]
    async fn full_video_queue_drops_without_waiting_and_requests_keyframe() {
        let (tx, mut rx) = mpsc::channel(1);
        tx.try_send(Message::Binary(vec![1].into())).unwrap();
        let recovered = std::sync::atomic::AtomicBool::new(false);
        let was_repair = std::sync::atomic::AtomicBool::new(true);
        // A non-desktop packet is never classified as a repair frame.
        assert!(send_frame(&tx, vec![2], |repair| {
            was_repair.store(repair, Ordering::SeqCst);
            recovered.store(true, Ordering::SeqCst)
        }));
        assert!(recovered.load(Ordering::SeqCst));
        assert!(!was_repair.load(Ordering::SeqCst));
        assert!(matches!(rx.try_recv(),Ok(Message::Binary(bytes)) if bytes.as_ref()==[1]));
        assert!(rx.try_recv().is_err());
        drop(rx);
        assert!(!send_frame(&tx, vec![3], |_| panic!(
            "closed transport is not pressure"
        )));
    }

    /// RV-008: the dropped packet is classified so the caller can bypass the
    /// coalesce window when the lost frame was itself the repair.
    #[tokio::test]
    async fn dropped_repair_frames_are_recognized_and_bypass_the_window() {
        fn packet(header: &str) -> Vec<u8> {
            let mut out = (header.len() as u32).to_be_bytes().to_vec();
            out.extend_from_slice(header.as_bytes());
            out.extend_from_slice(b"media");
            out
        }
        let refresh = packet(r#"{"type":"h264","display":"1","seq":4,"w":2,"h":2,"key":false,"ps":[],"len":5,"recovery":true}"#);
        let idr = packet(r#"{"type":"h264","display":"1","seq":5,"w":2,"h":2,"key":true,"ps":[4,4],"len":9}"#);
        let delta = packet(r#"{"type":"h264","display":"1","seq":6,"w":2,"h":2,"key":false,"ps":[],"len":5}"#);
        let jpeg_key = packet(r#"{"type":"key","display":"1","seq":7,"w":2,"h":2,"tiles":[]}"#);
        let jpeg_tiles = packet(r#"{"type":"tiles","display":"1","seq":8,"w":2,"h":2,"tiles":[]}"#);
        assert!(dropped_packet_is_repair(&refresh), "LTR refresh is a repair frame");
        assert!(dropped_packet_is_repair(&idr), "IDR is a repair frame");
        assert!(!dropped_packet_is_repair(&delta), "a delta is not");
        assert!(dropped_packet_is_repair(&jpeg_key));
        assert!(!dropped_packet_is_repair(&jpeg_tiles));
        assert!(!dropped_packet_is_repair(b"xx"));
        // The classification is what reaches the caller: a dropped refresh
        // reports `true`, a dropped delta reports `false`.
        for (bytes, expected) in [(refresh, true), (delta, false)] {
            let (tx, mut rx) = mpsc::channel(1);
            tx.try_send(Message::Binary(vec![1].into())).unwrap();
            let seen = std::sync::atomic::AtomicBool::new(!expected);
            assert!(send_frame(&tx, bytes, |repair| seen.store(repair, Ordering::SeqCst)));
            assert_eq!(seen.load(Ordering::SeqCst), expected);
            drop(rx);
        }
    }
    #[test]
    fn binary_json_pointer_frame_decodes_cleanly_and_rejects_non_json() {
        let pointer = br#"{"type":"pointer","display":"macos:1","u":0.25,"v":0.75}"#;
        let text = decode_binary_json_frame(pointer).expect("valid UTF-8 JSON binary frame");
        assert!(serde_json::from_str::<ClientMessage>(&text).is_ok());

        assert_eq!(decode_binary_json_frame(&[0xff, 0xfe]), Err("binary_non_utf8"));
        assert_eq!(decode_binary_json_frame(b"not-json"), Err("binary_non_json"));
    }
}
