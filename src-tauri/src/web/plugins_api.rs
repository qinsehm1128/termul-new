//! Browser/phone facade over the desktop Plugin Core.
//!
//! Every operation still runs in the desktop Core: this module only adapts the
//! same JSON payloads the Tauri commands take to HTTP, and returns the standard
//! `IpcBody` envelope with HTTP 200 for domain errors. Host-context publish /
//! heartbeat are deliberately absent: they describe the desktop main window.
use super::{auth::RemoteRouteClass, fs_api::IpcBody, router::classified_routes, ws::AppState};
use crate::core::plugin::{METHOD_PROCESS_CONTROL, METHOD_PROCESS_LIST, METHOD_PROCESS_LOGS};
use crate::core::PluginServiceHandle;
use crate::plugin_capability_gateway::{
    dispatch_pure_capability, evaluate_capability_gate, redact_capability_value, CapabilitiesReply,
    HostInvokeReply, HostInvokeRequest, PluginHostGatewayState, PollEventsReply, PollEventsRequest,
    SubscribeEventsRequest, SubscriptionAck, WHITELISTED_EVENT_PREFIXES,
};
use crate::plugin_capability_registry::{
    callable_capabilities_by_group, catalog_revision, CapabilityExposure, CapabilityGroup,
};
use crate::plugin_ui_protocol::{respond_web_with_headers, web_session_url, PluginUiSessions};
use axum::{
    body::Body,
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        Extension, FromRequestParts, Json, Path, Query, Request,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use futures::{SinkExt, StreamExt};
use se_plugin_protocol::*;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio_tungstenite::tungstenite::Message as UpstreamMessage;

/// `None` is the standalone `se-server` and a desktop that has not started a
/// Plugin Core; routes degrade to `PLUGIN_CORE_UNAVAILABLE`.
type PluginService = Option<PluginServiceHandle>;

fn log_failure(operation: &'static str, code: &str) {
    // Stable codes only: never payloads, tokens, config values or session ids.
    log::warn!(
        target: "se_manager::web::plugins",
        "operation={} stable_code={}",
        operation,
        code
    );
}

fn unavailable<T>() -> IpcBody<T> {
    log_failure("plugin_call", PLUGIN_CORE_UNAVAILABLE);
    IpcBody::err("Plugin Core is unavailable", PLUGIN_CORE_UNAVAILABLE)
}

fn invalid<T>() -> IpcBody<T> {
    log_failure("plugin_request_invalid", PLUGIN_INVALID_REQUEST);
    IpcBody::err("Invalid plugin request", PLUGIN_INVALID_REQUEST)
}

async fn call<T, P>(service: &PluginService, method: &str, payload: P) -> IpcBody<T>
where
    T: DeserializeOwned,
    P: Serialize,
{
    let Some(service) = service else {
        return unavailable();
    };
    let Some(client) = service.client() else {
        return unavailable();
    };
    let payload = match serde_json::to_value(payload) {
        Ok(value) => value,
        Err(_) => return invalid(),
    };
    match client.request(method, payload).await {
        Ok(value) => match serde_json::from_value(value) {
            Ok(value) => IpcBody::ok(value),
            Err(_) => invalid(),
        },
        Err(error) => {
            log_failure("plugin_domain", &error.code);
            IpcBody::err(error.message, error.code)
        }
    }
}

async fn respond_typed<R, T>(service: &PluginService, method: &str, body: Value) -> Response
where
    R: DeserializeOwned + Serialize,
    T: DeserializeOwned + Serialize,
{
    // No Plugin Core is an availability condition, not a malformed request.
    if service.is_none() {
        return Json(unavailable::<T>()).into_response();
    }
    match serde_json::from_value::<R>(body) {
        Ok(payload) => Json(call::<T, _>(service, method, payload).await).into_response(),
        Err(_) => Json(invalid::<T>()).into_response(),
    }
}

// ---------------------------------------------------------------------------
// Plugins class: view + plugins.use
// ---------------------------------------------------------------------------

async fn plugin_list(Extension(plugins): Extension<PluginService>) -> Response {
    Json(call::<PluginSnapshot, _>(&plugins, METHOD_LIST, ListRequest {}).await).into_response()
}

async fn get_view(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<GetViewRequest, ViewSnapshot>(&plugins, METHOD_GET_VIEW, body).await
}

async fn dispatch_action(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<ActionEvent, ViewSnapshot>(&plugins, METHOD_ACTION, body).await
}

async fn execute_command(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<ExecuteCommandRequest, CommandReply>(&plugins, METHOD_COMMAND, body).await
}

async fn host_ui(Extension(plugins): Extension<PluginService>) -> Response {
    let Some(service) = plugins.as_ref() else {
        return Json(unavailable::<HostUiSnapshot>()).into_response();
    };
    match service.host_ui_snapshot().await {
        Ok(value) => Json(IpcBody::ok(value)).into_response(),
        Err(error) => {
            log_failure("plugin_host_ui", &error.code);
            Json(IpcBody::<HostUiSnapshot>::err(error.message, error.code)).into_response()
        }
    }
}

async fn dismiss_host_ui(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<HostUiDismissRequest, HostUiDismissResult>(
        &plugins,
        METHOD_HOST_UI_DISMISS,
        body,
    )
    .await
}

async fn execute_contribution(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<ExecuteContributionRequest, CommandReply>(
        &plugins,
        METHOD_CONTRIBUTION_EXECUTE,
        body,
    )
    .await
}

/// Same flattened reply as the desktop adapter, plus the browser URL.
#[derive(Serialize)]
struct WebOpenBody {
    #[serde(flatten)]
    session: WebOpenReply,
    url: String,
}

async fn web_open(
    Extension(plugins): Extension<PluginService>,
    Extension(sessions): Extension<Arc<PluginUiSessions>>,
    Json(body): Json<Value>,
) -> Response {
    let Some(service) = plugins.as_ref() else {
        return Json(unavailable::<WebOpenBody>()).into_response();
    };
    let request = match serde_json::from_value::<WebOpenRequest>(body) {
        Ok(request) => request,
        Err(_) => return Json(invalid::<WebOpenBody>()).into_response(),
    };
    let Some(client) = service.client() else {
        return Json(unavailable::<WebOpenBody>()).into_response();
    };
    let payload = match serde_json::to_value(&request) {
        Ok(value) => value,
        Err(_) => return Json(invalid::<WebOpenBody>()).into_response(),
    };
    let reply = match client.request(WEB_OPEN_METHOD, payload).await {
        Ok(value) => match serde_json::from_value::<WebOpenReply>(value) {
            Ok(reply) => reply,
            Err(_) => return Json(invalid::<WebOpenBody>()).into_response(),
        },
        Err(error) => {
            log_failure("plugin_web_open", &error.code);
            return Json(IpcBody::<WebOpenBody>::err(error.message, error.code)).into_response();
        }
    };
    // Track the session in the web-owned set so `/plugin-ui` serves only
    // tuples opened through this route.
    if let Err(error) = sessions.insert(&reply) {
        log_failure("plugin_web_open_session", &error.code);
        return Json(IpcBody::<WebOpenBody>::err(error.message, error.code)).into_response();
    }
    Json(IpcBody::ok(WebOpenBody {
        url: web_session_url(&reply),
        session: reply,
    }))
    .into_response()
}

async fn web_request(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<WebRequest, Value>(&plugins, WEB_REQUEST_METHOD, body).await
}

async fn web_read(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<WebReadRequest, WebReadReply>(&plugins, WEB_READ_METHOD, body).await
}

async fn web_close(
    Extension(plugins): Extension<PluginService>,
    Extension(sessions): Extension<Arc<PluginUiSessions>>,
    Json(body): Json<Value>,
) -> Response {
    if plugins.is_none() {
        return Json(unavailable::<WebCloseReply>()).into_response();
    }
    let request = match serde_json::from_value::<WebCloseRequest>(body) {
        Ok(request) => request,
        Err(_) => return Json(invalid::<WebCloseReply>()).into_response(),
    };
    // Mirror the desktop adapter: forget the web session even if Core errors.
    sessions.remove(&request.session_id);
    Json(call::<WebCloseReply, _>(&plugins, WEB_CLOSE_METHOD, request).await).into_response()
}

// ---------------------------------------------------------------------------
// PluginsManage class: manage only (never grantable to a paired device)
// ---------------------------------------------------------------------------

async fn install(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<InstallRequest, PluginInfo>(&plugins, METHOD_INSTALL, body).await
}

async fn set_enabled(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<SetEnabledRequest, PluginInfo>(&plugins, METHOD_SET_ENABLED, body).await
}

async fn reload(Extension(plugins): Extension<PluginService>, Json(body): Json<Value>) -> Response {
    respond_typed::<ReloadRequest, PluginInfo>(&plugins, METHOD_RELOAD, body).await
}

async fn uninstall(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<UninstallRequest, UninstallResult>(&plugins, METHOD_UNINSTALL, body).await
}

async fn get_config(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<GetConfigRequest, ConfigSnapshot>(&plugins, METHOD_GET_CONFIG, body).await
}

async fn set_config(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    respond_typed::<SetConfigRequest, ConfigSnapshot>(&plugins, METHOD_SET_CONFIG, body).await
}

async fn process_list(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    use crate::core::plugin::parse_process_list_request;
    let Some(request) = parse_value(body, parse_process_list_request) else {
        return Json(invalid::<crate::core::plugin::ProcessListReply>()).into_response();
    };
    Json(
        call::<crate::core::plugin::ProcessListReply, _>(&plugins, METHOD_PROCESS_LIST, request)
            .await,
    )
    .into_response()
}

async fn process_logs(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    use crate::core::plugin::parse_process_logs_request;
    let Some(request) = parse_value(body, parse_process_logs_request) else {
        return Json(invalid::<HostProcessLogsReply>()).into_response();
    };
    Json(call::<HostProcessLogsReply, _>(&plugins, METHOD_PROCESS_LOGS, request).await)
        .into_response()
}

async fn process_control(
    Extension(plugins): Extension<PluginService>,
    Json(body): Json<Value>,
) -> Response {
    use crate::core::plugin::parse_process_control_request;
    let Some(request) = parse_value(body, parse_process_control_request) else {
        return Json(invalid::<HostProcessStatus>()).into_response();
    };
    Json(call::<HostProcessStatus, _>(&plugins, METHOD_PROCESS_CONTROL, request).await)
        .into_response()
}

fn parse_value<T>(body: Value, parser: fn(&[u8]) -> Result<T, PluginError>) -> Option<T> {
    let bytes = serde_json::to_vec(&body).ok()?;
    parser(&bytes).ok()
}

// ---------------------------------------------------------------------------
// PluginUi class: authorized by the exact session tuple, not by a bearer
// ---------------------------------------------------------------------------

async fn plugin_ui(
    Extension(plugins): Extension<PluginService>,
    Extension(sessions): Extension<Arc<PluginUiSessions>>,
    request: Request,
) -> Response {
    let Some(service) = plugins.as_ref() else {
        log_failure("plugin_ui_asset", PLUGIN_CORE_UNAVAILABLE);
        return StatusCode::NOT_FOUND.into_response();
    };
    // Remote clients replay `Accept-Encoding`/`If-None-Match`; forwarding them lets
    // the protocol layer gzip multi-megabyte bundles and answer a 304 on refresh.
    let accept_encoding = request
        .headers()
        .get(axum::http::header::ACCEPT_ENCODING)
        .and_then(|value| value.to_str().ok());
    let if_none_match = request
        .headers()
        .get(axum::http::header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok());
    respond_web_with_headers(
        request.method(),
        request.uri(),
        accept_encoding,
        if_none_match,
        &sessions,
        service,
    )
    .await
    .map(Body::from)
}

// ---------------------------------------------------------------------------
// PluginUi websocket proxy: same-origin `/ws` for the loopback sidecar
// ---------------------------------------------------------------------------

/// The plugin's `endpoint` command result, as emitted by the native side.
#[derive(serde::Deserialize)]
struct EndpointReply {
    ready: bool,
    port: u16,
    token: String,
}

fn endpoint_target(value: Value) -> Option<(u16, String)> {
    let reply: CommandReply = serde_json::from_value(value).ok()?;
    let endpoint: EndpointReply = serde_json::from_value(reply.result).ok()?;
    if !endpoint.ready
        || endpoint.port == 0
        || endpoint.token.is_empty()
        || endpoint.token.len() > 512
    {
        return None;
    }
    Some((endpoint.port, endpoint.token))
}

/// Proxies one browser websocket to the plugin's loopback sidecar.
///
/// The destination is never client-controlled: it is resolved from the tracked
/// session tuple through the plugin's own `endpoint` command, which can only
/// report `127.0.0.1`. The per-launch token stays server-side and is never
/// logged.
async fn plugin_ui_ws(
    Extension(plugins): Extension<PluginService>,
    Extension(sessions): Extension<Arc<PluginUiSessions>>,
    Path((plugin_id, generation, session_id)): Path<(String, String, String)>,
    request: Request,
) -> Response {
    if !sessions.contains(&plugin_id, &generation, &session_id) {
        // Only tuples issued through `POST /plugins/web/open` may open a tunnel.
        log::warn!(
            target: "se_manager::web::plugins",
            "operation=plugin_ui_ws stable_code=session_not_found"
        );
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some(service) = plugins.as_ref() else {
        log_failure("plugin_ui_ws", PLUGIN_CORE_UNAVAILABLE);
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Some(client) = service.client() else {
        log_failure("plugin_ui_ws", PLUGIN_CORE_UNAVAILABLE);
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let command_request = json!({
        "id": plugin_id,
        "generation": generation,
        "commandId": "endpoint",
        "args": {},
    });
    let target = match client.request(METHOD_COMMAND, command_request).await {
        Ok(value) => endpoint_target(value),
        Err(error) => {
            log_failure("plugin_ui_ws_endpoint", &error.code);
            None
        }
    };
    let Some((port, token)) = target else {
        log::warn!(
            target: "se_manager::web::plugins",
            "operation=plugin_ui_ws stable_code=endpoint_unavailable"
        );
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    // `port` is a validated u16 from Core; the origin is always loopback.
    let Ok(mut url) = url::Url::parse(&format!("ws://127.0.0.1:{port}/")) else {
        log::warn!(
            target: "se_manager::web::plugins",
            "operation=plugin_ui_ws stable_code=upstream_url_invalid"
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    url.query_pairs_mut().append_pair("token", &token);
    let upstream = match tokio_tungstenite::connect_async(url.as_str()).await {
        Ok((stream, _)) => stream,
        Err(_) => {
            log::warn!(
                target: "se_manager::web::plugins",
                "operation=plugin_ui_ws stable_code=upstream_connect_failed"
            );
            return StatusCode::BAD_GATEWAY.into_response();
        }
    };
    log::info!(
        target: "se_manager::web::plugins",
        "operation=plugin_ui_ws stable_code=connected"
    );
    // Extract last: a plain asset GET on the shared wildcard route never sets
    // upgrade state, and only `/ws` rewrites here.
    let (mut parts, _) = request.into_parts();
    let ws = match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(ws) => ws,
        Err(rejection) => return rejection.into_response(),
    };
    ws.on_upgrade(move |client| relay_plugin_ws(client, upstream))
}

fn client_frame_to_upstream(message: WsMessage) -> UpstreamMessage {
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
    match message {
        WsMessage::Text(text) => UpstreamMessage::Text(text.as_str().into()),
        WsMessage::Binary(bytes) => UpstreamMessage::Binary(bytes.to_vec().into()),
        WsMessage::Ping(payload) => UpstreamMessage::Ping(payload.to_vec().into()),
        WsMessage::Pong(payload) => UpstreamMessage::Pong(payload.to_vec().into()),
        WsMessage::Close(frame) => UpstreamMessage::Close(frame.map(|frame| {
            tokio_tungstenite::tungstenite::protocol::CloseFrame {
                code: CloseCode::from(u16::from(frame.code)),
                reason: frame.reason.as_str().into(),
            }
        })),
    }
}

fn upstream_frame_to_client(message: UpstreamMessage) -> Option<WsMessage> {
    use axum::extract::ws::{CloseCode, CloseFrame};
    match message {
        UpstreamMessage::Text(text) => Some(WsMessage::Text(text.as_str().into())),
        UpstreamMessage::Binary(bytes) => Some(WsMessage::Binary(bytes.to_vec().into())),
        UpstreamMessage::Ping(payload) => Some(WsMessage::Ping(payload.to_vec().into())),
        UpstreamMessage::Pong(payload) => Some(WsMessage::Pong(payload.to_vec().into())),
        UpstreamMessage::Close(frame) => Some(WsMessage::Close(frame.map(|frame| CloseFrame {
            code: CloseCode::from(u16::from(frame.code)),
            reason: frame.reason.as_str().into(),
        }))),
        // Raw frames are never yielded while reading.
        UpstreamMessage::Frame(_) => None,
    }
}

/// Full-duplex frame relay; exits cleanly when either side closes.
async fn relay_plugin_ws(
    client: WebSocket,
    upstream: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    let (mut client_tx, mut client_rx) = client.split();
    let (mut upstream_tx, mut upstream_rx) = upstream.split();
    loop {
        tokio::select! {
            incoming = client_rx.next() => {
                let Some(Ok(message)) = incoming else { break };
                let closing = matches!(message, WsMessage::Close(_));
                if upstream_tx.send(client_frame_to_upstream(message)).await.is_err() {
                    break;
                }
                if closing {
                    break;
                }
            }
            incoming = upstream_rx.next() => {
                let Some(Ok(message)) = incoming else { break };
                let closing = matches!(message, UpstreamMessage::Close(_));
                if let Some(message) = upstream_frame_to_client(message) {
                    if client_tx.send(message).await.is_err() {
                        break;
                    }
                }
                if closing {
                    break;
                }
            }
        }
    }
    let _ = client_tx.close().await;
    let _ = upstream_tx.close().await;
    log::info!(
        target: "se_manager::web::plugins",
        "operation=plugin_ui_ws stable_code=closed"
    );
}

// ---------------------------------------------------------------------------
// Unified plugin capability & event gateway HTTP twins (Phase 2 web parity)
// ---------------------------------------------------------------------------

static WEB_HOST_GATEWAY: std::sync::OnceLock<PluginHostGatewayState> = std::sync::OnceLock::new();

fn web_host_gateway() -> &'static PluginHostGatewayState {
    WEB_HOST_GATEWAY.get_or_init(PluginHostGatewayState::default)
}

#[derive(serde::Deserialize)]
struct HostCapabilitiesQuery {
    group: Option<String>,
}

async fn host_capabilities(Query(query): Query<HostCapabilitiesQuery>) -> Response {
    let parsed_group = match query.group.as_deref() {
        Some("A" | "a") => Some(CapabilityGroup::A),
        Some("B" | "b") => Some(CapabilityGroup::B),
        Some("C" | "c") => Some(CapabilityGroup::C),
        Some(_) => return Json(invalid::<CapabilitiesReply>()).into_response(),
        None => None,
    };
    let capabilities = callable_capabilities_by_group(parsed_group);
    Json(IpcBody::ok(CapabilitiesReply {
        revision: catalog_revision(),
        capabilities,
        event_topics: WHITELISTED_EVENT_PREFIXES,
    }))
    .into_response()
}

async fn host_invoke(Json(request): Json<HostInvokeRequest>) -> Response {
    let gateway = web_host_gateway();
    let desc = match evaluate_capability_gate(
        &gateway.confirmations,
        &request.plugin_id,
        &request.op,
        request.confirmation_token.as_deref(),
    ) {
        Ok(desc) => desc,
        Err(error) => {
            log_failure("plugin_host_invoke", error.code);
            return Json(IpcBody::<HostInvokeReply>::err(error.message, error.code)).into_response();
        }
    };
    let params = request.params;
    match dispatch_pure_capability(desc.op, &params, &[]) {
        Some(Ok(mut data)) => {
            if desc.exposure == CapabilityExposure::OpenRedacted {
                redact_capability_value(&mut data);
            }
            Json(IpcBody::ok(HostInvokeReply {
                op: desc.op.to_string(),
                exposure: desc.exposure,
                data,
            }))
            .into_response()
        }
        Some(Err(error)) => {
            log_failure("plugin_host_invoke", error.code);
            Json(IpcBody::<HostInvokeReply>::err(error.message, error.code)).into_response()
        }
        None => {
            log_failure("plugin_host_invoke", "CAPABILITY_UNAVAILABLE");
            Json(IpcBody::<HostInvokeReply>::err(
                format!(
                    "Capability `{}` requires the desktop host runtime",
                    desc.op
                ),
                "CAPABILITY_UNAVAILABLE",
            ))
            .into_response()
        }
    }
}

async fn host_subscribe(Json(request): Json<SubscribeEventsRequest>) -> Response {
    let gateway = web_host_gateway();
    match gateway
        .event_bus
        .subscribe(&request.plugin_id, request.topics)
    {
        Ok(ack) => Json(IpcBody::ok(ack)).into_response(),
        Err(error) => {
            log_failure("plugin_host_subscribe", error.code);
            Json(IpcBody::<SubscriptionAck>::err(error.message, error.code)).into_response()
        }
    }
}

async fn host_poll(Json(request): Json<PollEventsRequest>) -> Response {
    let gateway = web_host_gateway();
    match gateway.event_bus.poll(
        &request.plugin_id,
        &request.subscription_id,
        request.after_sequence,
        request.limit.unwrap_or(32),
    ) {
        Ok(reply) => Json(IpcBody::ok(reply)).into_response(),
        Err(error) => {
            log_failure("plugin_host_poll", error.code);
            Json(IpcBody::<PollEventsReply>::err(error.message, error.code)).into_response()
        }
    }
}

// ---------------------------------------------------------------------------
// Route table
// ---------------------------------------------------------------------------

pub fn routes() -> Router<AppState> {
    let plugins = classified_routes(
        Router::<AppState>::new()
            .route("/plugins", get(plugin_list))
            .route("/plugins/view", post(get_view))
            .route("/plugins/action", post(dispatch_action))
            .route("/plugins/command", post(execute_command))
            .route("/plugins/host-ui", get(host_ui))
            .route("/plugins/host-ui/dismiss", post(dismiss_host_ui))
            .route("/plugins/contribution", post(execute_contribution))
            .route("/plugins/host/capabilities", get(host_capabilities))
            .route("/plugins/host/invoke", post(host_invoke))
            .route("/plugins/host/subscribe", post(host_subscribe))
            .route("/plugins/host/poll", post(host_poll))
            .route("/plugins/web/open", post(web_open))
            .route("/plugins/web/request", post(web_request))
            .route("/plugins/web/read", post(web_read))
            .route("/plugins/web/close", post(web_close)),
        RemoteRouteClass::Plugins,
    );
    let manage = classified_routes(
        Router::<AppState>::new()
            .route("/plugins/install", post(install))
            .route("/plugins/enabled", post(set_enabled))
            .route("/plugins/reload", post(reload))
            .route("/plugins/uninstall", post(uninstall))
            .route("/plugins/config/get", post(get_config))
            .route("/plugins/config/set", post(set_config))
            .route("/plugins/processes", post(process_list))
            .route("/plugins/processes/logs", post(process_logs))
            .route("/plugins/processes/control", post(process_control)),
        RemoteRouteClass::PluginsManage,
    );
    let ui = classified_routes(
        // A dedicated prefix avoids matchit's wildcard/parameter sibling
        // conflict with `/plugin-ui/{*rest}`; the browser resolves it in
        // `resolveSocketUrl`.
        Router::<AppState>::new()
            .route(
                "/plugin-ui-ws/{plugin_id}/{generation}/{session_id}",
                get(plugin_ui_ws),
            )
            .route("/plugin-ui/{*rest}", get(plugin_ui).head(plugin_ui)),
        RemoteRouteClass::PluginUi,
    );
    plugins.merge(manage).merge(ui)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::auth::RemoteAccessAuthority;
    use crate::web::devices::{PairRequest, GRANTABLE_SCOPES};
    use axum::{
        body::{to_bytes, Body as AxumBody},
        http::Request as HttpRequest,
        Router,
    };
    use serde_json::json;
    use tower::ServiceExt;

    fn state() -> AppState {
        let pty = crate::web::test_pty_manager();
        let terminal = crate::core::TerminalServiceHandle::in_process(Arc::clone(&pty));
        crate::web::test_state_with_terminal(pty, terminal)
    }

    fn build_app(plugins: PluginService) -> (Router, Arc<RemoteAccessAuthority>) {
        let (router, authority, _) = build_app_with_sessions(plugins);
        (router, authority)
    }

    fn build_app_with_sessions(
        plugins: PluginService,
    ) -> (Router, Arc<RemoteAccessAuthority>, Arc<PluginUiSessions>) {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        authority.adopt_or_issue_desktop_credential(None).unwrap();
        let sessions = Arc::new(PluginUiSessions::default());
        let router = routes()
            .layer(Extension(Arc::clone(&authority)))
            .layer(Extension(plugins))
            .layer(Extension(Arc::clone(&sessions)))
            .with_state(state());
        (router, authority, sessions)
    }

    fn opened_session() -> WebOpenReply {
        WebOpenReply {
            boot_id: "boot".into(),
            plugin_id: "org.qincode.board".into(),
            view_id: "qin-board".into(),
            generation: "11111111-1111-4111-8111-111111111111".into(),
            session_id: "abcdef01-2345-4678-89ab-cdef01234567".into(),
            nonce: "nonce".into(),
            package_digest: "digest".into(),
            entry: "index.html".into(),
            allow: vec![],
            shim_version: 1,
        }
    }

    fn paired(authority: &RemoteAccessAuthority, scopes: Vec<&str>) -> String {
        let code = authority.issue_pairing_code().unwrap().code;
        let paired = authority
            .pair_device(PairRequest {
                code,
                name: "Phone".into(),
                platform: "ios".into(),
            })
            .unwrap();
        authority
            .set_device_scopes(
                &paired.device_id,
                scopes.into_iter().map(str::to_owned).collect(),
            )
            .unwrap();
        paired.device_token
    }

    fn request(method: &str, uri: &str, bearer: Option<&str>) -> HttpRequest<AxumBody> {
        let mut builder = HttpRequest::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json");
        if let Some(token) = bearer {
            builder = builder.header("authorization", format!("Bearer {token}"));
        }
        builder.body(AxumBody::from("{}")).unwrap()
    }

    /// `WebSocketUpgrade` rejects before the handler unless the upgrade
    /// handshake headers are present.
    fn ws_request(uri: &str, bearer: Option<&str>) -> HttpRequest<AxumBody> {
        let mut builder = HttpRequest::builder()
            .method("GET")
            .uri(uri)
            .header("connection", "upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==");
        if let Some(token) = bearer {
            builder = builder.header("authorization", format!("Bearer {token}"));
        }
        builder.body(AxumBody::empty()).unwrap()
    }

    async fn json_body(response: Response) -> Value {
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn view_scope_reads_but_posts_plugins_use_and_manage_refuses_devices() {
        let (app, authority) = build_app(None);
        // Only `view`: GET /plugins reaches the handler (200 + unavailable Core),
        // but a state-changing op is denied with the plugins.use capability.
        let token = paired(&authority, vec!["view"]);
        let response = app
            .clone()
            .oneshot(request("GET", "/plugins", Some(&token)))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            json_body(response).await["code"],
            json!(PLUGIN_CORE_UNAVAILABLE)
        );
        let denied = app
            .clone()
            .oneshot(request("POST", "/plugins/action", Some(&token)))
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            json_body(denied).await,
            json!({"code": "FORBIDDEN", "capability": "plugins.use"})
        );

        // A device granted every grantable scope still cannot reach manage.
        let token = paired(&authority, GRANTABLE_SCOPES.to_vec());
        for (method, uri) in [
            ("POST", "/plugins/install"),
            ("POST", "/plugins/enabled"),
            ("POST", "/plugins/reload"),
            ("POST", "/plugins/uninstall"),
            ("POST", "/plugins/config/get"),
            ("POST", "/plugins/config/set"),
            ("POST", "/plugins/processes"),
            ("POST", "/plugins/processes/logs"),
            ("POST", "/plugins/processes/control"),
        ] {
            let response = app
                .clone()
                .oneshot(request(method, uri, Some(&token)))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{uri}");
            assert_eq!(
                json_body(response).await,
                json!({"code": "FORBIDDEN", "capability": "manage"}),
                "{uri}"
            );
        }
    }

    #[tokio::test]
    async fn anonymous_is_rejected_and_unavailable_core_is_stable() {
        let (app, _) = build_app(None);
        let anonymous = app.oneshot(request("GET", "/plugins", None)).await.unwrap();
        assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);

        // A paired device with `plugins.use` reaches the handler for a domain
        // call, which answers PLUGIN_CORE_UNAVAILABLE with HTTP 200 rather than
        // an error status.
        let (app, authority) = build_app(None);
        let token = paired(&authority, vec!["view", "plugins.use"]);
        let response = app
            .oneshot(request("POST", "/plugins/web/open", Some(&token)))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            json_body(response).await["code"],
            json!(PLUGIN_CORE_UNAVAILABLE)
        );
    }

    #[tokio::test]
    async fn plugin_ui_refuses_sessions_never_opened_through_the_web_route() {
        let (app, authority) = build_app(None);
        let token = paired(&authority, vec!["view"]);
        let response = app
            .oneshot(request(
                "GET",
                "/plugin-ui/org.example.plugin/01234567-89ab-4def-8123-456789abcdef/abcdef01-2345-4678-89ab-cdef01234567/ui/index.html",
                Some(&token),
            ))
            .await
            .unwrap();
        // PluginUi requires no bearer; with no Core/session it is a plain 404.
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn plugin_ui_ws_refuses_sessions_never_opened_through_the_web_route() {
        let (app, authority, sessions) = build_app_with_sessions(None);
        let token = paired(&authority, vec!["view"]);
        // A real, live tuple exists, but the request forges the generation.
        sessions.insert(&opened_session()).unwrap();
        let response = app
            .oneshot(ws_request(
                "/plugin-ui-ws/org.qincode.board/22222222-2222-4222-8222-222222222222/abcdef01-2345-4678-89ab-cdef01234567",
                Some(&token),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        // No session at all is rejected before any Core call.
        let (app, authority, _) = build_app_with_sessions(None);
        let token = paired(&authority, vec!["view"]);
        let response = app
            .oneshot(ws_request(
                "/plugin-ui-ws/org.qincode.board/11111111-1111-4111-8111-111111111111/abcdef01-2345-4678-89ab-cdef01234567",
                Some(&token),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn plugin_ui_ws_routes_tracked_sessions_to_the_endpoint_handler() {
        let (app, authority, sessions) = build_app_with_sessions(None);
        let token = paired(&authority, vec!["view"]);
        sessions.insert(&opened_session()).unwrap();
        let response = app
            .oneshot(ws_request(
                "/plugin-ui-ws/org.qincode.board/11111111-1111-4111-8111-111111111111/abcdef01-2345-4678-89ab-cdef01234567",
                Some(&token),
            ))
            .await
            .unwrap();
        // Reached the ws handler (Core unavailable), not the asset wildcard (404).
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }
}
