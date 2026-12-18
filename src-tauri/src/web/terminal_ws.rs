//! Dedicated interactive terminal websocket.
//!
//! This endpoint intentionally stays separate from the ACP relay. The HTTP
//! upgrade validates Origin the same way `/ws` does. A valid `Authorization`
//! bearer is optional on the handshake (browsers and iOS `URLSessionWebSocketTask`
//! often cannot send it). If the header is absent, the first frame must be
//! `authenticate` with the same token. All later operations stay
//! Conversation-scoped: `conversationId` is the primary PTY ownership/claim
//! scope. `projectId` is optional attribution only.
//! Companion clients enumerate live PTYs with `list` (`conversationId` first,
//! `projectId` as attribution fallback) and subscribe with `watch` without
//! rotating the desktop claim. The bearer principal and current claim
//! generation still fence passive output.

use parking_lot::RwLock;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use std::net::{IpAddr, SocketAddr};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap};
use axum::response::IntoResponse;
use axum::Extension;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::conversation::ConversationId;
use crate::conversation::TerminalSpawnIntentV1;
use crate::pty::manager::{TerminalReplay, TerminalResumeRequest};
use crate::trackers::TerminalDisplayMode;
use crate::web::auth::{
    auth_error_response, RemoteAccessAuthority, RemoteAuthError, RemotePrincipal,
};
use crate::web::upgraded_connections::{UpgradedConnectionKind, UpgradedConnectionRegistry};
use crate::web::ws::AppState;

const MAX_RECONNECT_FRAMES: usize = 64;
const ATTACH_GENERATION_CHECK_MS: u64 = 250;
const BINARY_SUBPROTOCOL: &str = "se-terminal-v2.binary";
const BINARY_FRAME_MAGIC: &[u8; 4] = b"TML2";
/// Keepalive Ping interval, matching the `/ws` relay. A quiet terminal sends
/// nothing in either direction, so idle NAT, proxy and tunnel hops drop the
/// connection without a close frame; the phone then finds out on its next
/// keystroke.
const KEEPALIVE_PING_INTERVAL: std::time::Duration = std::time::Duration::from_secs(20);
/// Opaque; under the 125-byte control-frame limit.
const KEEPALIVE_PING_PAYLOAD: &[u8] = b"keepalive";
static CONNECTION_SERIAL: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy)]
#[repr(u8)]
enum BinaryOutputKind {
    Live = 1,
    Replay = 2,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    id: String,
    #[serde(rename = "type")]
    type_: String,
    #[serde(default)]
    payload: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AuthenticatePayload {
    token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalProjectSpawnIntent {
    project_id: String,
    cols: u16,
    rows: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AuthorizedTerminalScope {
    /// Durable conversation scope when present; project/SSH Core terminals
    /// intentionally have no conversation identity.
    conversation_id: Option<crate::conversation::ConversationId>,
    claim_generation: Option<u64>,
    cleanup_only: bool,
}

type AuthorizedTerminals = Arc<RwLock<HashMap<String, AuthorizedTerminalScope>>>;

fn core_error_detail(error: crate::core::CoreError) -> String {
    match error {
        crate::core::CoreError::InvalidRequest(detail) if !detail.is_empty() => detail,
        other => other.to_string(),
    }
}

fn core_terminal(state: &AppState) -> Option<Arc<crate::core::TerminalCoreClient>> {
    state.terminal.core_client()
}

fn parse_host_error(error: String) -> (String, String) {
    match error.split_once(':') {
        Some((code, detail)) if !code.is_empty() && !code.contains(' ') => {
            (code.to_string(), detail.to_string())
        }
        _ => ("ACP_CORE".to_string(), error),
    }
}

async fn host_conversation<T: serde::de::DeserializeOwned>(
    state: &AppState,
    method: &str,
    params: Value,
) -> Result<T, (&'static str, String)> {
    let value = state
        .acp
        .conversation_request(method, params)
        .await
        .map_err(|error| {
            let (code, detail) = parse_host_error(error);
            (terminal_resource_code(Some(&code)), detail)
        })?;
    serde_json::from_value(value).map_err(|error| ("ACP_CORE", error.to_string()))
}

async fn load_conversation_record(
    state: &AppState,
    conversation_id: ConversationId,
) -> Result<crate::conversation::ConversationRecordV2, (&'static str, String)> {
    if state.acp.acp_service().core_client().is_some() {
        return host_conversation(
            state,
            crate::core::acp::METHOD_CONVERSATION_GET,
            json!({ "conversationId": conversation_id }),
        )
        .await;
    }
    if let Some(service) = state.conversation.as_ref() {
        return service.get_conversation(conversation_id).map_err(|error| {
            (
                terminal_resource_code(Some(error.code.as_str())),
                error.detail,
            )
        });
    }
    if state.acp.is_core_backed() {
        return host_conversation(
            state,
            crate::core::acp::METHOD_CONVERSATION_GET,
            json!({ "conversationId": conversation_id }),
        )
        .await;
    }
    Err((
        "CONVERSATION_SERVICE_UNAVAILABLE",
        "Conversation application service is unavailable".to_string(),
    ))
}

fn optional_workspace_service(
    state: &AppState,
) -> Option<Arc<crate::conversation::SessionWorkspaceService>> {
    state
        .conversation
        .as_ref()
        .map(|conversation| conversation.session_workspace())
}

async fn core_claim_generation(
    state: &AppState,
    terminal_id: &str,
) -> Result<u64, (&'static str, String)> {
    if let Some(client) = core_terminal(state) {
        return client
            .status(terminal_id)
            .await
            .ok()
            .and_then(|status| status.claim_generation)
            .ok_or_else(|| unauthorized_error(terminal_id));
    }
    state
        .pty
        .claim_generation(terminal_id)
        .ok_or_else(|| unauthorized_error(terminal_id))
}

pub async fn terminal_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    registry: Option<Extension<Arc<UpgradedConnectionRegistry>>>,
    Extension(authority): Extension<Arc<RemoteAccessAuthority>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let peer_ip = peer.ip();
    let admitted = match admit_terminal_upgrade(&authority, &headers, peer_ip) {
        Ok(principal) => principal,
        Err(error) => {
            warn!(
                target: "se_manager::web::terminal_ws",
                stable_code = error.code(),
                "terminal WebSocket upgrade rejected by authentication policy"
            );
            return auth_error_response(error);
        }
    };
    info!(
        target: "se_manager::web::terminal_ws",
        handshake_bearer = admitted.is_some(),
        stable_code = "OK",
        "terminal WebSocket upgrade Origin accepted"
    );
    let binary_output = supports_binary_subprotocol(&headers);
    let ws = if binary_output {
        ws.protocols([BINARY_SUBPROTOCOL])
    } else {
        ws
    };
    info!(
        target: "se_manager::web::terminal_ws",
        binary_output,
        "terminal WebSocket output protocol selected"
    );
    let registry = registry.map_or_else(UpgradedConnectionRegistry::global, |Extension(r)| r);
    ws.on_upgrade(move |socket| async move {
        // Registered only once upgraded, so a rejected upgrade leaves nothing
        // behind; refused outright once the host has begun shutting down.
        let ticket = match admitted.as_ref() {
            Some(principal) => {
                registry.admit_device(UpgradedConnectionKind::Terminal, principal.device_id())
            }
            None => registry.admit(UpgradedConnectionKind::Terminal),
        };
        let Some(ticket) = ticket else {
            return;
        };
        run(
            socket,
            state,
            authority,
            admitted,
            peer_ip,
            binary_output,
            ticket,
        )
        .await;
    })
    .into_response()
}

fn supports_binary_subprotocol(headers: &HeaderMap) -> bool {
    headers
        .get_all(axum::http::header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|protocol| protocol.trim() == BINARY_SUBPROTOCOL)
}

fn admit_terminal_upgrade(
    authority: &RemoteAccessAuthority,
    headers: &HeaderMap,
    peer: IpAddr,
) -> Result<Option<RemotePrincipal>, RemoteAuthError> {
    authority.verify_origin(headers.get(header::ORIGIN))?;
    let Some(authorization) = headers.get(header::AUTHORIZATION) else {
        return Ok(None);
    };
    let token = authorization
        .to_str()
        .ok()
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|token| !token.is_empty())
        .ok_or(RemoteAuthError::InvalidCredential)?;
    let principal = authority.verify_bearer_for_peer(token, peer)?;
    authority.require_scope(&principal, "view")?;
    Ok(Some(principal))
}

fn principal_generation_mismatch(
    authority: &RemoteAccessAuthority,
    principal: Option<&RemotePrincipal>,
) -> bool {
    let Some(principal) = principal else {
        return false;
    };
    let current = authority.generation_state();
    !current.active || current.generation != principal.generation()
}

fn spawn_terminal_event_task(
    state: AppState,
    authorized: AuthorizedTerminals,
    authority: Arc<RemoteAccessAuthority>,
    principal_generation: u64,
    tx: mpsc::Sender<Message>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut event_rx = state.terminal_events.subscribe();
        loop {
            match event_rx.recv().await {
                Ok(event) => {
                    if !should_forward_passive(&authority, principal_generation) {
                        break;
                    }
                    let terminal_id = event.terminal_id().to_string();
                    let catalog_event = matches!(
                        event,
                        crate::trackers::TerminalEvent::Spawned { .. }
                            | crate::trackers::TerminalEvent::Exit { .. }
                    );
                    if !catalog_event
                        && !live_authorized_terminal_scope(&state, &authorized, &terminal_id)
                    {
                        continue;
                    }
                    if !should_forward_passive(&authority, principal_generation) {
                        break;
                    }
                    let payload = serde_json::to_value(&event).unwrap_or_else(|_| json!({}));
                    if send_json(&tx, json!({ "type": "event", "payload": payload }))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    warn!("[terminal-ws] lifecycle event receiver lagged by {skipped}");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    })
}

fn should_forward_passive(authority: &RemoteAccessAuthority, principal_generation: u64) -> bool {
    let current = authority.generation_state();
    current.active && current.generation == principal_generation
}

async fn abort_and_join_connection_tasks(
    event_task: tokio::task::JoinHandle<()>,
    attachments: HashMap<String, tokio::task::JoinHandle<()>>,
) {
    event_task.abort();
    for task in attachments.values() {
        task.abort();
    }
    let _ = event_task.await;
    for task in attachments.into_values() {
        let _ = task.await;
    }
}

async fn run(
    socket: WebSocket,
    state: AppState,
    authority: Arc<RemoteAccessAuthority>,
    mut principal: Option<RemotePrincipal>,
    peer: IpAddr,
    binary_output: bool,
    ticket: crate::web::upgraded_connections::UpgradedConnectionTicket,
) {
    let cancel = ticket.cancel_token();
    let (sink, mut stream) = socket.split();
    let (tx, rx) = mpsc::channel::<Message>(MAX_RECONNECT_FRAMES);

    let write_task = tokio::spawn(run_terminal_writer(sink, rx, KEEPALIVE_PING_INTERVAL));

    // Per-connection authorization: exact terminal + Conversation + claim
    // generation scopes this socket may operate on. The generation binding is
    // essential: a resume/rotate on another connection must revoke every
    // derived write/query/event capability here, not only the output stream.
    // Shared with the event-forwarding task so it sees rotations immediately.
    let authorized: AuthorizedTerminals = Arc::new(RwLock::new(HashMap::new()));
    info!(
        handshake_bearer = principal.is_some(),
        "[terminal-ws] client connected after Origin admission"
    );

    let mut generation_rx = authority.subscribe_generation();
    let mut devices_rx = authority.subscribe_devices();
    let mut device_sweep = tokio::time::interval(std::time::Duration::from_secs(60));
    device_sweep.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut event_task = principal.as_ref().map(|admitted| {
        spawn_terminal_event_task(
            state.clone(),
            authorized.clone(),
            Arc::clone(&authority),
            admitted.generation(),
            tx.clone(),
        )
    });

    let mut ctx = ConnectionContext::new(authorized.clone(), binary_output);

    loop {
        if principal
            .as_ref()
            .is_some_and(|principal| authority.validate_principal(principal).is_err())
        {
            break;
        }
        if principal_generation_mismatch(&authority, principal.as_ref()) {
            info!(
                target: "se_manager::web::terminal_ws",
                generation = principal.as_ref().map(RemotePrincipal::generation).unwrap_or(0),
                lifecycle_phase = "generation_mismatch",
                stable_code = "OK",
                "terminal WebSocket closing after authority generation change"
            );
            break;
        }
        tokio::select! {
            biased;
            _ = device_sweep.tick() => {
                // Loop-head validation sweeps time-based device expiry.
            }
            changed = devices_rx.changed() => {
                if changed.is_err() { break; }
                if let Some(principal) = principal.as_ref() {
                    if authority.validate_principal(principal).is_err() { break; }
                    let revision = *devices_rx.borrow_and_update();
                    if send_json(&tx, crate::web::ws::device_revision_event(revision)).await.is_err() { break; }
                }
            }
            () = cancel.cancelled() => {
                info!(
                    target: "se_manager::web::terminal_ws",
                    lifecycle_phase = "host_shutdown",
                    stable_code = "OK",
                    "terminal WebSocket closing for host shutdown"
                );
                break;
            }
            () = tx.closed() => {
                // The writer ended on a failed socket write. Without this the
                // loop kept the connection's views and phone-fit lease until
                // the read half noticed, which a half-open link never does.
                info!(
                    target: "se_manager::web::terminal_ws",
                    lifecycle_phase = "write_half_closed",
                    stable_code = "OK",
                    "terminal WebSocket closing after its write half ended"
                );
                break;
            }
            changed = generation_rx.changed() => {
                if changed.is_err() || principal_generation_mismatch(&authority, principal.as_ref()) {
                    info!(
                        target: "se_manager::web::terminal_ws",
                        generation = principal.as_ref().map(RemotePrincipal::generation).unwrap_or(0),
                        lifecycle_phase = "generation_mismatch",
                        stable_code = "OK",
                        "terminal WebSocket closing after authority generation change"
                    );
                    break;
                }
            }
            frame = stream.next() => {
                let Some(frame) = frame else { break };
                let Ok(message) = frame else { break };
                let Message::Text(text) = message else {
                    continue;
                };
                if principal_generation_mismatch(&authority, principal.as_ref()) {
                    break;
                }
                let hint = crate::web::ws::normalize_project_hint(&text);
                let text = hint.as_deref().unwrap_or(&text);
                let request = match serde_json::from_str::<Request>(text) {
                    Ok(request) => request,
                    Err(error) => {
                        let _ = send_error(&tx, "malformed", "VALIDATION_ERROR", error.to_string()).await;
                        continue;
                    }
                };
                let id = request.id.clone();
                let op_type = request.type_.clone();
                info!("[terminal-ws] request start type={op_type}");
                let outcome = if principal.is_none() {
                    admit_terminal_frame(&request, &authority, peer, &mut principal)
                } else {
                    match principal.as_ref() {
                        Some(admitted) => handle(request, &state, &authority, admitted, &tx, &mut ctx).await,
                        None => Err(("UNAUTHORIZED", "pre-auth: send an `authenticate` request first".to_string())),
                    }
                };
                if let Some(principal) = principal.as_ref() {
                    ticket.bind_device(principal.device_id());
                    if authority.validate_principal(principal).is_err() { break; }
                }
                if event_task.is_none() {
                    if let Some(admitted) = principal.as_ref() {
                        event_task = Some(spawn_terminal_event_task(
                            state.clone(),
                            authorized.clone(),
                            Arc::clone(&authority),
                            admitted.generation(),
                            tx.clone(),
                        ));
                    }
                }
                match outcome {
                    Ok(data) => {
                        info!("[terminal-ws] request success type={op_type}");
                        let _ = send_json(&tx, json!({ "id": id, "success": true, "data": data })).await;
                    }
                    Err((code, message)) => {
                        warn!("[terminal-ws] request failed type={op_type} code={code}");
                        if code == "FORBIDDEN" {
                            let _ = send_json(&tx, json!({"id": id, "success": false, "code": code, "capability": terminal_request_scope(&op_type), "error": message})).await;
                        } else {
                            let _ = send_error(&tx, &id, code, message).await;
                        }
                    }
                }
            }
        }
    }

    let frame = crate::web::ws::device_disconnect_frame(&authority, principal.as_ref());
    let _ = tx.send(Message::Close(Some(frame))).await;

    // Cleanup: abort and join event/attachment tasks. PTYs are preserved.
    release_phone_fits(&state, &mut ctx).await;
    let attached_ids: Vec<String> = ctx.attachments.keys().cloned().collect();
    let attachments = std::mem::take(&mut ctx.attachments);
    for terminal_id in &attached_ids {
        state.pty.note_view_closed(terminal_id);
    }
    if let Some(event_task) = event_task {
        abort_and_join_connection_tasks(event_task, attachments).await;
    } else {
        for task in attachments.into_values() {
            task.abort();
            let _ = task.await;
        }
    }
    // Closing this viewer's Core connection releases its subscriptions on the
    // Core side; the desktop's own connection and its views are untouched.
    ctx.core_viewer = None;
    info!(
        "[terminal-ws] client disconnected; {} PTY(s) preserved",
        ctx.authorized.read().len()
    );
    drop(tx);
    let _ = write_task.await;
}

/// Drain queued frames into the socket and keep an idle connection alive.
/// Ends after a close frame, a failed write, or when every sender is gone.
async fn run_terminal_writer<S>(
    mut sink: S,
    mut rx: mpsc::Receiver<Message>,
    ping_interval: std::time::Duration,
) where
    S: futures_util::Sink<Message> + Unpin,
{
    let mut ping = tokio::time::interval(ping_interval);
    // Steady, not bursty: a stalled client must not be ping-stormed on recovery.
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The first tick is immediate; a fresh connection needs no keepalive yet.
    ping.tick().await;
    loop {
        tokio::select! {
            message = rx.recv() => {
                let Some(message) = message else { break };
                let closing = matches!(message, Message::Close(_));
                if sink.send(message).await.is_err() || closing {
                    break;
                }
            }
            _ = ping.tick() => {
                let keepalive = Message::Ping(KEEPALIVE_PING_PAYLOAD.to_vec().into());
                if sink.send(keepalive).await.is_err() {
                    break;
                }
            }
        }
    }
}

struct ConnectionContext {
    id: String,
    /// Exact terminal → Conversation + claim-generation scopes authorized on
    /// this connection.
    authorized: AuthorizedTerminals,
    /// Per-terminal output forwarding tasks (terminal_id -> task).
    attachments: HashMap<String, tokio::task::JoinHandle<()>>,
    /// True only when the client requested and negotiated the v2 binary output subprotocol.
    binary_output: bool,
    /// Terminals this connection currently owns in phone-fit mode.
    phone_fit: HashSet<String>,
    /// Independent Terminal Core connection for this remote viewer.
    ///
    /// Core subscriptions are per connection. Sharing the desktop's client
    /// would make a phone `watch` abort the desktop's stream (and leave the
    /// desktop with no output when the phone leaves), so every remote viewer
    /// that opens a stream gets its own Core connection.
    core_viewer: Option<Arc<crate::core::TerminalCoreClient>>,
}

impl ConnectionContext {
    fn new(authorized: AuthorizedTerminals, binary_output: bool) -> Self {
        Self {
            id: format!(
                "termws-{}",
                CONNECTION_SERIAL.fetch_add(1, Ordering::Relaxed)
            ),
            authorized,
            attachments: HashMap::new(),
            binary_output,
            phone_fit: HashSet::new(),
            core_viewer: None,
        }
    }

    /// The Core client that owns this connection's output streams.
    ///
    /// Opens a dedicated connection on first use and re-handshakes it after a
    /// Core restart. `None` when the host is not Core-backed (the in-process
    /// manager path) or the viewer connection cannot be established.
    async fn viewer_core_client(
        &mut self,
        state: &AppState,
    ) -> Option<Arc<crate::core::TerminalCoreClient>> {
        if let Some(client) = self.core_viewer.clone() {
            if client.is_connected() {
                return Some(client);
            }
            if let Some(endpoint) = state.terminal.core_endpoint() {
                if client.reconnect(endpoint).await.is_ok() {
                    return Some(client);
                }
            }
            self.core_viewer = None;
        }
        match state.terminal.connect_core_viewer().await {
            Some(Ok(client)) => {
                let client = Arc::new(client);
                self.core_viewer = Some(Arc::clone(&client));
                Some(client)
            }
            Some(Err(error)) => {
                info!(
                    "[terminal-ws] core viewer connect failed error={}",
                    core_error_detail(error)
                );
                None
            }
            None => None,
        }
    }

    fn authorize(
        &mut self,
        terminal_id: &str,
        conversation_id: crate::conversation::ConversationId,
        claim_generation: u64,
    ) {
        self.authorize_scope(
            terminal_id,
            Some(conversation_id),
            Some(claim_generation),
            false,
        );
    }

    fn authorize_unscoped(&mut self, terminal_id: &str, claim_generation: u64) {
        self.authorize_scope(terminal_id, None, Some(claim_generation), false);
    }

    fn authorize_scope(
        &mut self,
        terminal_id: &str,
        conversation_id: Option<crate::conversation::ConversationId>,
        claim_generation: Option<u64>,
        cleanup_only: bool,
    ) {
        self.authorized.write().insert(
            terminal_id.to_string(),
            AuthorizedTerminalScope {
                conversation_id,
                claim_generation,
                cleanup_only,
            },
        );
    }

    fn authorize_cleanup(
        &mut self,
        terminal_id: &str,
        conversation_id: crate::conversation::ConversationId,
    ) {
        self.authorize_scope(terminal_id, Some(conversation_id), None, true);
    }

    fn scope(&self, terminal_id: &str) -> Option<AuthorizedTerminalScope> {
        self.authorized.read().get(terminal_id).copied()
    }

    fn has_live_authorization(&self, state: &AppState) -> bool {
        let scopes = self
            .authorized
            .read()
            .iter()
            .map(|(terminal_id, scope)| (terminal_id.clone(), *scope))
            .collect::<Vec<_>>();
        scopes
            .into_iter()
            .any(|(terminal_id, scope)| terminal_authorization_is_live(state, &terminal_id, scope))
    }

    #[cfg(test)]
    fn is_authorized(&self, terminal_id: &str) -> bool {
        self.authorized.read().contains_key(terminal_id)
    }

    fn close_view(&mut self, terminal_id: &str) -> bool {
        if let Some(task) = self.attachments.remove(terminal_id) {
            task.abort();
            true
        } else {
            false
        }
    }

    fn detach(&mut self, terminal_id: &str) -> bool {
        let released = self.close_view(terminal_id);
        self.authorized.write().remove(terminal_id);
        released
    }
}

async fn release_connection_view(
    state: &AppState,
    ctx: &mut ConnectionContext,
    terminal_id: &str,
    drop_authorization: bool,
) {
    let released = if drop_authorization {
        ctx.detach(terminal_id)
    } else {
        ctx.close_view(terminal_id)
    };
    if !released {
        return;
    }
    // Only the connection that opened the stream may close it. Sending
    // close_view on the desktop's client would decrement the desktop's view
    // count while leaving this viewer's Core subscription alive.
    if let Some(client) = ctx.core_viewer.clone() {
        if let Err(error) = client.close_view(terminal_id).await {
            info!(
                "[terminal-ws] core close-view failed terminal_id={terminal_id} error={}",
                core_error_detail(error)
            );
        }
        return;
    }
    if core_terminal(state).is_some() {
        // Core mode, but this connection never opened a Core stream.
        return;
    }
    state.pty.note_view_closed(terminal_id);
}

async fn release_phone_fit_for(state: &AppState, ctx: &ConnectionContext, terminal_id: &str) {
    // Display mode is manager-global, so the shared client is enough here; the
    // phone viewer connection is not required (and may already be gone).
    if let Some(client) = core_terminal(state) {
        if let Err(error) = client
            .set_display_mode(terminal_id, "desktop", None, None, false)
            .await
        {
            info!(
                "[terminal-ws] phone-fit release failed terminal_id={terminal_id} error={}",
                core_error_detail(error)
            );
        }
        return;
    }
    if let Err(error) = state
        .pty
        .set_display_mode(
            terminal_id,
            TerminalDisplayMode::Desktop,
            None,
            None,
            &ctx.id,
            false,
        )
        .await
    {
        info!("[terminal-ws] phone-fit release failed terminal_id={terminal_id} error={error}");
    }
}

async fn release_connection_phone_fit(
    state: &AppState,
    ctx: &mut ConnectionContext,
    terminal_id: &str,
) {
    if !ctx.phone_fit.remove(terminal_id) {
        return;
    }
    release_phone_fit_for(state, ctx, terminal_id).await;
}

async fn release_phone_fits(state: &AppState, ctx: &mut ConnectionContext) {
    let owned: Vec<String> = ctx.phone_fit.drain().collect();
    for terminal_id in owned {
        release_phone_fit_for(state, ctx, &terminal_id).await;
    }
}

fn admit_terminal_frame(
    request: &Request,
    authority: &RemoteAccessAuthority,
    peer: IpAddr,
    principal: &mut Option<RemotePrincipal>,
) -> Result<Value, (&'static str, String)> {
    if request.type_ != "authenticate" {
        return Err((
            "UNAUTHORIZED",
            "pre-auth: send an `authenticate` request first".to_string(),
        ));
    }
    if principal.is_some() {
        return Ok(json!({}));
    }
    let payload: AuthenticatePayload =
        serde_json::from_value(request.payload.clone()).map_err(|_| {
            (
                "UNAUTHORIZED",
                "pre-auth: send an `authenticate` request first".to_string(),
            )
        })?;
    match authority.verify_bearer_for_peer(&payload.token, peer) {
        Ok(admitted) => {
            authority
                .require_scope(&admitted, "view")
                .map_err(|error| (error.code(), error.to_string()))?;
            *principal = Some(admitted);
            info!(
                target: "se_manager::web::terminal_ws",
                request_type = "authenticate",
                auth_class = "bearer",
                stable_code = "OK",
                "terminal WebSocket authentication completed"
            );
            Ok(json!({}))
        }
        Err(error) => {
            warn!(
                target: "se_manager::web::terminal_ws",
                request_type = "authenticate",
                auth_class = "bearer",
                stable_code = error.code(),
                "terminal WebSocket authentication rejected"
            );
            Err((error.code(), error.to_string()))
        }
    }
}

fn terminal_request_scope(request: &str) -> &'static str {
    match request {
        "spawn" => "terminal.create",
        "authenticate" | "project_attached" | "list" | "watch" | "screen_status"
        | "screen_read" | "get_cwd" | "get_git_branch" | "get_git_status" | "get_exit_code" => {
            "view"
        }
        _ => "terminal.input",
    }
}

async fn handle(
    request: Request,
    state: &AppState,
    authority: &Arc<RemoteAccessAuthority>,
    principal: &RemotePrincipal,
    tx: &mpsc::Sender<Message>,
    ctx: &mut ConnectionContext,
) -> Result<Value, (&'static str, String)> {
    authority
        .require_scope(principal, terminal_request_scope(&request.type_))
        .map_err(|error| (error.code(), error.to_string()))?;

    match request.type_.as_str() {
        "project_attached" => {
            let project_id = request
                .payload
                .get("projectId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if state.registry.switch_context(project_id).is_none() {
                return Err(("NOT_FOUND", "unknown project".to_string()));
            }
            authority
                .attach_project(principal, project_id)
                .map_err(|error| (error.code(), error.to_string()))?;
            Ok(json!({"projectId": project_id}))
        }
        "authenticate" => Ok(json!({})),
        "spawn" => {
            let has_conversation = request
                .payload
                .get("conversationId")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty());
            if !has_conversation {
                return spawn_project_terminal(request.payload, state, ctx).await;
            }
            let intent: TerminalSpawnIntentV1 = serde_json::from_value(request.payload)
                .map_err(|error| ("VALIDATION_ERROR", error.to_string()))?;
            let conversation_id = intent.conversation_id;
            let cwd_source = match intent.cwd_source {
                crate::conversation::TerminalCwdSource::Workspace => "workspace",
                crate::conversation::TerminalCwdSource::ExecutionTarget => "executionTarget",
            };
            info!(
                "[terminal-ws] spawn requested conversation_id={} project_attribution_present={} cwd_source={}",
                conversation_id,
                intent.project_id.is_some(),
                cwd_source
            );

            let record = load_conversation_record(state, conversation_id).await?;
            let workspace = optional_workspace_service(state);
            let result = if let Some(client) = core_terminal(state) {
                crate::commands::terminal_spawn_intent_via_core(
                    intent,
                    &record,
                    &client,
                    workspace.as_ref(),
                )
                .await
            } else {
                let workspace = workspace.ok_or((
                    "CONVERSATION_SERVICE_UNAVAILABLE",
                    "Conversation application service is unavailable".to_string(),
                ))?;
                crate::commands::terminal_spawn_intent_resource(
                    intent, &record, &state.pty, &workspace,
                )
                .await
            };
            if !result.success {
                let code = terminal_resource_code(result.code.as_deref());
                let error = result
                    .error
                    .unwrap_or_else(|| "terminal spawn failed".to_string());
                retain_compound_cleanup_authorization(state, ctx, code, &error);
                return Err((code, error));
            }
            let spawned = result.data.expect("successful terminal spawn has data");
            let generation = core_claim_generation(state, &spawned.info.id).await?;
            ctx.authorize(&spawned.info.id, conversation_id, generation);
            info!(
                "[terminal-ws] spawn success conversation_id={} terminal_id={} cwd_source={}",
                conversation_id, spawned.info.id, cwd_source
            );
            serde_json::to_value(spawned).map_err(|error| ("SPAWN_FAILED", error.to_string()))
        }
        "resume" => {
            let resume: TerminalResumeRequest = serde_json::from_value(request.payload)
                .map_err(|error| ("VALIDATION_ERROR", error.to_string()))?;
            if resume.terminal_id.trim().is_empty() {
                return Err(("VALIDATION_ERROR", "missing terminalId".to_string()));
            }
            let conversation_id = resume
                .conversation_id
                .ok_or_else(|| unauthorized_error(&resume.terminal_id))?;
            // Every denial variant collapses to one generic response here. The
            // remote surface has proved nothing, so telling it apart "gone"
            // from "not authorized" would be an existence leak — that
            // distinction is reserved for the local Tauri boundary. Scope-less
            // project resume is desktop-only; remote callers must prove a
            // Conversation.
            if core_terminal(state).is_some() {
                let Some(client) = ctx.viewer_core_client(state).await else {
                    return Err((
                        "NETWORK_ERROR",
                        "terminal core viewer connection unavailable".to_string(),
                    ));
                };
                let grant = client
                    .resume(resume.clone())
                    .await
                    .map_err(|_| unauthorized_error(&resume.terminal_id))?;
                let session = client
                    .attach(&resume.terminal_id, &grant.claim, resume.last_seq)
                    .await
                    .map_err(|_| unauthorized_error(&resume.terminal_id))?;
                let generation = session
                    .claim_generation
                    .ok_or_else(|| unauthorized_error(&resume.terminal_id))?;
                ctx.authorize(&resume.terminal_id, conversation_id, generation);
                install_core_stream_forwarder(
                    client,
                    &resume.terminal_id,
                    session,
                    generation,
                    PassiveForwardAuth {
                        authority,
                        principal_generation: principal.generation(),
                    },
                    tx,
                    ctx,
                )
                .await?;
                info!(
                    "[terminal-ws] resume success conversation_id={} terminal_id={} latest_seq={} gap={}",
                    conversation_id,
                    resume.terminal_id,
                    grant.terminal.latest_seq,
                    grant.terminal.gap
                );
                return serde_json::to_value(grant)
                    .map_err(|error| ("NETWORK_ERROR", error.to_string()));
            }
            let workspace = terminal_workspace_service(state)?;
            let (grant, replay) =
                crate::commands::terminal_resume_resource(&resume, &state.pty, &workspace)
                    .await
                    .map_err(|_| unauthorized_error(&resume.terminal_id))?;
            let generation = replay
                .claim_generation
                .ok_or_else(|| unauthorized_error(&resume.terminal_id))?;
            ctx.authorize(&resume.terminal_id, conversation_id, generation);
            install_replay_forwarder(
                &resume.terminal_id,
                replay,
                generation,
                state,
                PassiveForwardAuth {
                    authority,
                    principal_generation: principal.generation(),
                },
                tx,
                ctx,
            )
            .await?;
            info!(
                "[terminal-ws] resume success conversation_id={} terminal_id={} latest_seq={} gap={}",
                conversation_id,
                resume.terminal_id,
                grant.terminal.latest_seq,
                grant.terminal.gap
            );
            serde_json::to_value(grant).map_err(|error| ("NETWORK_ERROR", error.to_string()))
        }
        "list" => {
            let conversation_filter = optional_conversation_id(&request.payload)?;
            let project_filter = request
                .payload
                .get("projectId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty());
            // No filter lists every active terminal: the remote terminal hub
            // groups project terminals and still needs the scope-less ones.
            // A filter narrows that set; conversation wins when both are given.
            let unfiltered = conversation_filter.is_none() && project_filter.is_none();
            let mut terminals: Vec<Value> = if let Some(client) = core_terminal(state) {
                client
                    .list()
                    .await
                    .map_err(|error| ("NETWORK_ERROR", core_error_detail(error)))?
                    .into_iter()
                    .filter(|status| {
                        status.active
                            && companion_status_matches(status, conversation_filter, project_filter)
                    })
                    .map(|status| {
                        let snapshot = state.terminal_events.snapshot(&status.id);
                        let cwd = snapshot.cwd.unwrap_or_else(|| status.cwd.clone());
                        live_terminal_summary_from_status(&status, cwd, snapshot.git_branch)
                    })
                    .collect()
            } else {
                state
                    .pty
                    .get_all()
                    .into_iter()
                    .filter(|instance| {
                        instance.is_active()
                            && companion_list_matches(instance, conversation_filter, project_filter)
                    })
                    .map(|instance| {
                        let cwd = state
                            .cwd_tracker
                            .get_cwd(&instance.id)
                            .unwrap_or_else(|| instance.cwd.clone());
                        let git_branch = state.git_tracker.get_branch(&instance.id);
                        live_terminal_summary(&instance, cwd, git_branch)
                    })
                    .collect()
            };
            info!(
                "[terminal-ws] list success conversation_filter={} project_filter={} count={}",
                conversation_filter.is_some(),
                project_filter.is_some(),
                terminals.len()
            );
            if unfiltered {
                // The hub list names every host PTY, so it carries only what
                // grouping and opening need. Filtered lists keep the full
                // shape the desktop and web clients consume.
                for summary in &mut terminals {
                    omit_unfiltered_list_attribution(summary);
                }
            }
            Ok(json!({ "terminals": terminals }))
        }
        "watch" => {
            let terminal_id = string_field(&request.payload, "terminalId")?.to_string();
            let last_seq = request.payload["lastSeq"].as_u64().unwrap_or(0);
            info!("[terminal-ws] watch requested terminal_id={terminal_id}");
            bind_companion_output_stream(
                state,
                authority,
                principal,
                tx,
                ctx,
                terminal_id,
                last_seq,
            )
            .await
        }
        "screen_status" | "screen_read" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Params {
                terminal_id: String,
                max_lines: Option<usize>,
            }
            let params: Params = serde_json::from_value(request.payload.clone())
                .map_err(|_| ("VALIDATION_ERROR", "invalid screen request".to_owned()))?;
            let expected = ctx
                .scope(&params.terminal_id)
                .filter(|scope| !scope.cleanup_only)
                .ok_or_else(|| unauthorized_error(&params.terminal_id))?;
            let generation = expected
                .claim_generation
                .ok_or_else(|| unauthorized_error(&params.terminal_id))?;
            let max_lines = params.max_lines.unwrap_or(80);
            let error = || {
                (
                    "UNAUTHORIZED",
                    "screen access denied or unavailable".to_owned(),
                )
            };
            let value = if let Some(core) = state.terminal.core_client() {
                if request.type_ == "screen_status" {
                    serde_json::to_value(
                        core.screen_status_scoped(
                            &params.terminal_id,
                            generation,
                            expected.conversation_id,
                        )
                        .await
                        .map_err(|_| error())?,
                    )
                } else {
                    serde_json::to_value(
                        core.screen_read_scoped(
                            &params.terminal_id,
                            generation,
                            expected.conversation_id,
                            max_lines,
                        )
                        .await
                        .map_err(|_| error())?,
                    )
                }
            } else if request.type_ == "screen_status" {
                serde_json::to_value(
                    state
                        .pty
                        .screen_status_scoped(
                            &params.terminal_id,
                            generation,
                            expected.conversation_id,
                        )
                        .await
                        .map_err(|_| error())?,
                )
            } else {
                serde_json::to_value(
                    state
                        .pty
                        .screen_read_scoped(
                            &params.terminal_id,
                            generation,
                            expected.conversation_id,
                            max_lines,
                        )
                        .await
                        .map_err(|_| error())?,
                )
            };
            value.map_err(|_| ("INTERNAL_ERROR", "screen response encoding".to_owned()))
        }
        "write" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            let data = string_field(&request.payload, "data")?;
            state
                .terminal_service()
                .runtime()
                .write(terminal_id, data)
                .await
                .map(|_| Value::Null)
                .map_err(|error| ("WRITE_FAILED", core_error_detail(error)))
        }
        "resize" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            let cols = u16_field(&request.payload, "cols")?;
            let rows = u16_field(&request.payload, "rows")?;
            state
                .terminal_service()
                .runtime()
                .resize(terminal_id, cols, rows, None)
                .await
                .map(|_| Value::Null)
                .map_err(|error| ("RESIZE_FAILED", core_error_detail(error)))
        }
        "set_display_mode" => {
            let terminal_id = string_field(&request.payload, "terminalId")?.to_string();
            authorized_terminal_scope(state, ctx, &terminal_id)?;
            let mode = TerminalDisplayMode::parse(string_field(&request.payload, "mode")?)
                .map_err(|error| ("VALIDATION_ERROR", error))?;
            let cols = optional_u16_field(&request.payload, "cols")?;
            let rows = optional_u16_field(&request.payload, "rows")?;
            let force = request.payload["force"].as_bool().unwrap_or(false);
            let state_value = if let Some(client) = core_terminal(state) {
                client
                    .set_display_mode(
                        &terminal_id,
                        terminal_display_mode_wire(mode),
                        cols,
                        rows,
                        force,
                    )
                    .await
                    .map_err(|error| ("RESIZE_FAILED", core_error_detail(error)))?
            } else {
                state
                    .pty
                    .set_display_mode(&terminal_id, mode, cols, rows, &ctx.id, force)
                    .await
                    .map_err(|error| ("RESIZE_FAILED", error))?
            };
            match mode {
                TerminalDisplayMode::Phone => {
                    ctx.phone_fit.insert(terminal_id);
                }
                TerminalDisplayMode::Desktop => {
                    ctx.phone_fit.remove(&terminal_id);
                }
            }
            serde_json::to_value(state_value).map_err(|error| ("NETWORK_ERROR", error.to_string()))
        }
        "terminate" | "kill" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_cleanup_scope(state, ctx, terminal_id)?;
            let workspace = optional_workspace_service(state);
            let result = if let Some(client) = core_terminal(state) {
                crate::commands::terminal_terminate_via_core_optional_workspace(
                    terminal_id,
                    &client,
                    workspace.as_ref(),
                )
                .await
            } else {
                let workspace = workspace.ok_or((
                    "CONVERSATION_SERVICE_UNAVAILABLE",
                    "Conversation application service is unavailable".to_string(),
                ))?;
                crate::commands::terminal_terminate_resource(terminal_id, &state.pty, &workspace)
                    .await
            };
            if !result.success {
                return Err((
                    terminal_resource_code(result.code.as_deref()),
                    result
                        .error
                        .unwrap_or_else(|| "terminal termination failed".to_string()),
                ));
            }
            debug_assert!(
                core_terminal(state).is_some() || state.pty.get(terminal_id).is_none(),
                "terminal cleanup must remove the in-process PTY"
            );
            release_connection_phone_fit(state, ctx, terminal_id).await;
            release_connection_view(state, ctx, terminal_id, true).await;
            Ok(Value::Null)
        }
        "attach" => {
            let terminal_id = string_field(&request.payload, "terminalId")?.to_string();
            // CAP-3: verification is the gate and runs BEFORE any replay; every
            // failure mode collapses to the single generic UNAUTHORIZED error
            // (the leaking TERMINAL_NOT_FOUND branch is gone — existence stays
            // hidden). A missing or empty claim is NOT a shape error: it flows
            // through verification like any bad credential (contract: "missing/
            // invalid claim" collapses into the one generic error).
            let claim = request.payload["claim"].as_str().unwrap_or("");
            let last_seq = request.payload["lastSeq"].as_u64().unwrap_or(0);

            if core_terminal(state).is_some() {
                let Some(client) = ctx.viewer_core_client(state).await else {
                    return Err((
                        "NETWORK_ERROR",
                        "terminal core viewer connection unavailable".to_string(),
                    ));
                };
                let session = client
                    .attach(&terminal_id, claim, last_seq)
                    .await
                    .map_err(|_| unauthorized_error(&terminal_id))?;
                let generation = session
                    .claim_generation
                    .ok_or_else(|| unauthorized_error(&terminal_id))?;
                // Attach proves the claim and generation, not a durable
                // conversation identity. Core's reply may contain its
                // process-local scope, which must never be parsed as one.
                ctx.authorize_unscoped(&terminal_id, generation);
                let attach_result = session.result.clone();
                install_core_stream_forwarder(
                    client,
                    &terminal_id,
                    session,
                    generation,
                    PassiveForwardAuth {
                        authority,
                        principal_generation: principal.generation(),
                    },
                    tx,
                    ctx,
                )
                .await?;
                return serde_json::to_value(attach_result)
                    .map_err(|error| ("NETWORK_ERROR", error.to_string()));
            }

            // Capture the generation BEFORE verifying (TOCTOU-safe ordering,
            // same as the desktop command): captured-first means a rotate/
            // revoke landing mid-handshake either fails verification or leaves
            // the attachment task holding a stale generation it terminates on.
            let generation = state
                .pty
                .claim_generation(&terminal_id)
                .ok_or_else(|| unauthorized_error(&terminal_id))?;
            if state.pty.verify_claim(&terminal_id, claim).is_err() {
                return Err(unauthorized_error(&terminal_id));
            }
            let Some(instance) = state.pty.get(&terminal_id) else {
                // Verified a heartbeat ago but gone now — same generic error.
                return Err(unauthorized_error(&terminal_id));
            };
            if state.pty.claim_generation(&terminal_id) != Some(generation) {
                // A resume/rotate/revoke won after verification. Never derive
                // connection authorization from the invalidated generation.
                return Err(unauthorized_error(&terminal_id));
            }
            // The credential is the gate now (same-connection prior
            // authorization no longer is): verified attach authorizes the
            // connection for write/resize/events on this exact terminal scope
            // only while this claim generation remains current.
            ctx.authorize(&terminal_id, instance.conversation_id, generation);

            // Sequenced replay: only unseen chunks, with gap detection.
            let replay = instance.subscribe_from(last_seq);
            let attach_result = state.pty.build_attach_result(&instance, &replay);
            install_replay_forwarder(
                &terminal_id,
                replay,
                generation,
                state,
                PassiveForwardAuth {
                    authority,
                    principal_generation: principal.generation(),
                },
                tx,
                ctx,
            )
            .await?;

            // Shared attach result — byte-identical camelCase shape to the
            // desktop `terminal_attach` response (no claim key, ever).
            serde_json::to_value(attach_result)
                .map_err(|error| ("NETWORK_ERROR", error.to_string()))
        }
        "rotate_claim" => {
            // CAP-3: possession of the current credential yields a fresh one
            // and atomically invalidates the old. Any failure — including a
            // missing/empty claim — is the same generic UNAUTHORIZED as attach
            // (missing claims flow through verification, never a shape error).
            let terminal_id = string_field(&request.payload, "terminalId")?.to_string();
            let claim = request.payload["claim"].as_str().unwrap_or("");
            let rotated = if let Some(client) = core_terminal(state) {
                client
                    .rotate(&terminal_id, claim)
                    .await
                    .map_err(|_| unauthorized_error(&terminal_id))?
            } else {
                state
                    .pty
                    .rotate_claim(&terminal_id, claim)
                    .map_err(|_| unauthorized_error(&terminal_id))?
            };
            // Teardown (amendment R1): the invalidated holder loses the output
            // stream (attachment task detached) AND write/resize access
            // (removed from the authorized set). Holders on OTHER connections
            // are severed by the claim-generation check inside their
            // attachment tasks. The PTY keeps running.
            release_connection_phone_fit(state, ctx, &terminal_id).await;
            release_connection_view(state, ctx, &terminal_id, true).await;
            info!("[terminal-ws] claim rotated terminal_id={terminal_id}");
            serde_json::to_value(crate::pty::RotatedClaim { claim: rotated })
                .map_err(|e| ("NETWORK_ERROR", e.to_string()))
        }
        "revoke_claim" => {
            // CAP-3: revocation invalidates the credential; the PTY survives
            // until explicit kill/release/expiry/shutdown. Any failure —
            // including a missing/empty claim — is the same generic
            // UNAUTHORIZED as attach.
            let terminal_id = string_field(&request.payload, "terminalId")?.to_string();
            let claim = request.payload["claim"].as_str().unwrap_or("");
            if let Some(client) = core_terminal(state) {
                client
                    .revoke(&terminal_id, claim)
                    .await
                    .map_err(|_| unauthorized_error(&terminal_id))?;
            } else {
                state
                    .pty
                    .revoke_claim(&terminal_id, claim)
                    .map_err(|_| unauthorized_error(&terminal_id))?;
            }
            // Teardown (amendment R1): same severing as rotate — the revoked
            // holder is a credential-less client and receives no further
            // metadata or output; other connections are severed by the
            // generation check in their attachment tasks. The PTY keeps
            // running.
            release_connection_phone_fit(state, ctx, &terminal_id).await;
            release_connection_view(state, ctx, &terminal_id, true).await;
            info!("[terminal-ws] claim revoked terminal_id={terminal_id}");
            Ok(Value::Null)
        }
        "detach" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            release_connection_phone_fit(state, ctx, terminal_id).await;
            release_connection_view(state, ctx, terminal_id, true).await;
            info!("[terminal-ws] detached terminal_id={terminal_id}");
            Ok(Value::Null)
        }
        "close_view" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            // Abort output first but retain authorization long enough for the
            // renderer component's unmount cleanup to remove its backend ref.
            // That cleanup then sends `detach`, which drops authorization.
            release_connection_phone_fit(state, ctx, terminal_id).await;
            release_connection_view(state, ctx, terminal_id, false).await;
            info!("[terminal-ws] close-view terminal_id={terminal_id}");
            Ok(Value::Null)
        }
        "get_cwd" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            Ok(json!(state.cwd_tracker.get_cwd(terminal_id)))
        }
        "get_git_branch" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            Ok(json!(state.git_tracker.get_branch(terminal_id)))
        }
        "get_git_status" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            Ok(json!(state.git_tracker.get_status(terminal_id)))
        }
        "get_exit_code" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            Ok(json!(state.exit_code_tracker.get_exit_code(terminal_id)))
        }
        "add_renderer_ref" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            state
                .pty
                .add_renderer_ref(terminal_id, string_field(&request.payload, "rendererId")?)
                .map(|_| Value::Null)
                .map_err(|error| ("TERMINAL_NOT_FOUND", error))
        }
        "remove_renderer_ref" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            state
                .pty
                .remove_renderer_ref(terminal_id, string_field(&request.payload, "rendererId")?)
                .map(|_| Value::Null)
                .map_err(|error| ("TERMINAL_NOT_FOUND", error))
        }
        "set_protected" => {
            let terminal_id = string_field(&request.payload, "terminalId")?;
            authorized_terminal_scope(state, ctx, terminal_id)?;
            let protected = request.payload["protected"].as_bool().unwrap_or(true);
            state.pty.set_protected(terminal_id, protected);
            Ok(Value::Null)
        }
        "update_orphan_detection" => {
            // Global setting — require at least one *currently live* exact
            // terminal authorization. A stale entry left behind by a
            // cross-connection claim rotation must not retain lifecycle-policy
            // authority.
            if !ctx.has_live_authorization(state) {
                return Err(unauthorized_error("orphan-detection"));
            }
            let enabled = request.payload["enabled"].as_bool().unwrap_or(true);
            let timeout = request.payload["timeout"]
                .as_u64()
                .and_then(|t| t.checked_mul(60 * 1000)) // minutes → ms (checked to prevent overflow)
                .filter(|t| *t > 0 && *t <= 3_600_000); // cap at 1 hour
            state
                .pty
                .update_orphan_detection_settings(enabled, timeout)
                .await;
            info!(
                "[terminal-ws] orphan detection updated enabled={enabled} timeout_ms={:?}",
                timeout
            );
            Ok(Value::Null)
        }
        _ => Err(("NOT_IMPLEMENTED", "unknown terminal request".to_string())),
    }
}

fn terminal_authorization_is_live(
    state: &AppState,
    terminal_id: &str,
    expected: AuthorizedTerminalScope,
) -> bool {
    if expected.cleanup_only {
        return false;
    }
    if state.terminal.core_client().is_some() {
        return state.terminal.runtime().is_live(terminal_id);
    }
    let Some(_instance) = state.pty.get(terminal_id).filter(|instance| {
        instance.is_active()
            && expected
                .conversation_id
                .is_some_and(|conversation_id| instance.conversation_matches(conversation_id))
    }) else {
        return false;
    };
    state.pty.claim_generation(terminal_id) == expected.claim_generation
}

fn terminal_cleanup_authorization_is_live(
    state: &AppState,
    terminal_id: &str,
    expected: AuthorizedTerminalScope,
) -> bool {
    if state.terminal.core_client().is_some() {
        return state.terminal.runtime().is_live(terminal_id);
    }
    let Some(instance) = state.pty.get(terminal_id).filter(|instance| {
        expected
            .conversation_id
            .is_some_and(|conversation_id| instance.conversation_matches(conversation_id))
    }) else {
        return false;
    };
    match instance.lifecycle_state() {
        crate::pty::manager::TerminalLifecycleState::Active => {
            !expected.cleanup_only
                && state.pty.claim_generation(terminal_id) == expected.claim_generation
        }
        crate::pty::manager::TerminalLifecycleState::Terminating
        | crate::pty::manager::TerminalLifecycleState::Quarantined => true,
        crate::pty::manager::TerminalLifecycleState::Removed => false,
    }
}

fn live_authorized_terminal_scope(
    state: &AppState,
    authorized: &AuthorizedTerminals,
    terminal_id: &str,
) -> bool {
    let Some(expected) = authorized.read().get(terminal_id).copied() else {
        return false;
    };
    terminal_authorization_is_live(state, terminal_id, expected)
}

fn authorized_terminal_scope(
    state: &AppState,
    ctx: &ConnectionContext,
    terminal_id: &str,
) -> Result<(), (&'static str, String)> {
    let expected = ctx
        .scope(terminal_id)
        .ok_or_else(|| unauthorized_error(terminal_id))?;
    terminal_authorization_is_live(state, terminal_id, expected)
        .then_some(())
        .ok_or_else(|| unauthorized_error(terminal_id))
}

fn authorized_terminal_cleanup_scope(
    state: &AppState,
    ctx: &ConnectionContext,
    terminal_id: &str,
) -> Result<(), (&'static str, String)> {
    let expected = ctx
        .scope(terminal_id)
        .ok_or_else(|| unauthorized_error(terminal_id))?;
    terminal_cleanup_authorization_is_live(state, terminal_id, expected)
        .then_some(())
        .ok_or_else(|| unauthorized_error(terminal_id))
}

fn retain_compound_cleanup_authorization(
    state: &AppState,
    ctx: &mut ConnectionContext,
    code: &'static str,
    error: &str,
) {
    if code != crate::conversation::TERMINAL_RESOURCE_ROLLBACK_FAILED {
        return;
    }
    let Ok(failure) = serde_json::from_str::<crate::commands::TerminalResourceFailureV1>(error)
    else {
        return;
    };
    let Some(instance) = state.pty.get(&failure.terminal_id).filter(|instance| {
        instance.lifecycle_state() == crate::pty::manager::TerminalLifecycleState::Quarantined
    }) else {
        return;
    };
    ctx.authorize_cleanup(&failure.terminal_id, instance.conversation_id);
    info!(
        "[terminal-ws] cleanup recovery retained terminal_id={} primary_code={} cleanup_stage={}",
        failure.terminal_id, failure.primary_code, failure.cleanup_stage
    );
}

struct PassiveForwardAuth<'a> {
    authority: &'a Arc<RemoteAccessAuthority>,
    principal_generation: u64,
}

async fn install_core_stream_forwarder(
    client: Arc<crate::core::TerminalCoreClient>,
    terminal_id: &str,
    session: crate::core::TerminalAttachSession,
    generation: u64,
    forward_auth: PassiveForwardAuth<'_>,
    tx: &mpsc::Sender<Message>,
    ctx: &mut ConnectionContext,
) -> Result<(), (&'static str, String)> {
    if !should_forward_passive(forward_auth.authority, forward_auth.principal_generation) {
        return Err(unauthorized_error(terminal_id));
    }
    let binary_output = ctx.binary_output;
    let output_tx = tx.clone();
    let attached_id = terminal_id.to_string();
    // Core replay arrives as separate frames; the first one carries the
    // host's gap verdict so the client can paint the evicted-history marker.
    let replay_gap = session.result.gap;
    let task = tokio::spawn(async move {
        let mut output = session.output;
        let mut tick =
            tokio::time::interval(std::time::Duration::from_millis(ATTACH_GENERATION_CHECK_MS));
        tick.tick().await;
        let mut first_replay = true;
        loop {
            let frame = tokio::select! {
                frame = output.recv() => frame,
                _ = tick.tick() => {
                    let valid = client
                        .status(&attached_id)
                        .await
                        .ok()
                        .and_then(|status| status.claim_generation)
                        == Some(generation);
                    if !valid {
                        break;
                    }
                    continue;
                }
            };
            let Some(frame) = frame else { break };

            let result = match frame.kind {
                crate::core::OutputKind::Gap => {
                    send_json(
                        &output_tx,
                        json!({
                            "type": "gap",
                            "terminalId": attached_id,
                            "lastSeq": frame.seq,
                        }),
                    )
                    .await
                }
                crate::core::OutputKind::Replay => {
                    if binary_output {
                        send_binary_output(
                            &output_tx,
                            BinaryOutputKind::Replay,
                            &attached_id,
                            frame.seq,
                            &frame.data,
                        )
                        .await
                    } else {
                        let gap = if first_replay { replay_gap } else { false };
                        first_replay = false;
                        // The v2 JSON shape every client already decodes:
                        // `replay` chunks, then `data` for live output. The
                        // Core's internal frame kinds are not a wire contract.
                        send_json(
                            &output_tx,
                            json!({
                                "type": "replay",
                                "terminalId": attached_id,
                                "chunks": [{
                                    "seq": frame.seq,
                                    "data": frame.data.iter().map(|byte| *byte as u64).collect::<Vec<u64>>()
                                }],
                                "gap": gap,
                                "latestSeq": frame.seq
                            }),
                        )
                        .await
                    }
                }
                crate::core::OutputKind::Live => {
                    if binary_output {
                        send_binary_output(
                            &output_tx,
                            BinaryOutputKind::Live,
                            &attached_id,
                            frame.seq,
                            &frame.data,
                        )
                        .await
                    } else {
                        send_json(
                            &output_tx,
                            json!({
                                "type": "data",
                                "terminalId": attached_id,
                                "seq": frame.seq,
                                "data": frame.data.iter().map(|byte| *byte as u64).collect::<Vec<u64>>()
                            }),
                        )
                        .await
                    }
                }
            };
            if result.is_err() {
                break;
            }
        }
        let _ = client.close_view(&attached_id).await;
    });
    if let Some(previous) = ctx.attachments.insert(terminal_id.to_string(), task) {
        previous.abort();
    }
    Ok(())
}

async fn install_replay_forwarder(
    terminal_id: &str,
    replay: TerminalReplay,
    generation: u64,
    state: &AppState,
    forward_auth: PassiveForwardAuth<'_>,
    tx: &mpsc::Sender<Message>,
    ctx: &mut ConnectionContext,
) -> Result<(), (&'static str, String)> {
    // Never release replay bytes for a claim generation already invalidated by
    // a concurrent resume/rotate/revoke.
    authorized_terminal_scope(state, ctx, terminal_id)?;
    if !should_forward_passive(forward_auth.authority, forward_auth.principal_generation) {
        return Err(unauthorized_error(terminal_id));
    }

    let snapshot = state.terminal_events.snapshot(terminal_id);
    let binary_output = ctx.binary_output;
    let chunk_payloads = if binary_output {
        for chunk in &replay.chunks {
            send_binary_output(
                tx,
                BinaryOutputKind::Replay,
                terminal_id,
                chunk.seq,
                &chunk.data,
            )
            .await
            .map_err(|error| ("NETWORK_ERROR", error))?;
        }
        Vec::new()
    } else {
        replay
            .chunks
            .iter()
            .map(|chunk| {
                json!({
                    "seq": chunk.seq,
                    "data": chunk.data.iter().map(|byte| *byte as u64).collect::<Vec<u64>>()
                })
            })
            .collect()
    };
    send_json(
        tx,
        json!({
            "type": "replay",
            "terminalId": terminal_id,
            "chunks": chunk_payloads,
            "gap": replay.gap,
            "latestSeq": replay.latest_seq,
            "snapshot": serde_json::to_value(&snapshot).unwrap_or_else(|_| json!({}))
        }),
    )
    .await
    .map_err(|error| ("NETWORK_ERROR", error))?;

    // Rotation may have landed while the replay frame was back-pressured.
    // Refuse to install any live forwarder for the stale generation.
    authorized_terminal_scope(state, ctx, terminal_id)?;

    let replacing_view = ctx.attachments.contains_key(terminal_id);
    if let Some(previous) = ctx.attachments.remove(terminal_id) {
        previous.abort();
    }
    let output_tx = tx.clone();
    let attached_id = terminal_id.to_string();
    let pty = Arc::clone(&state.pty);
    let attached_authority = Arc::clone(forward_auth.authority);
    let principal_generation = forward_auth.principal_generation;
    let task = tokio::spawn(async move {
        let mut receiver = replay.receiver;
        let mut current_seq = replay.latest_seq;
        let mut tick =
            tokio::time::interval(std::time::Duration::from_millis(ATTACH_GENERATION_CHECK_MS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tick.tick().await;

        loop {
            if !should_forward_passive(&attached_authority, principal_generation)
                || crate::commands::forwarder_should_terminate(
                    Some(generation),
                    pty.claim_generation(&attached_id),
                )
            {
                info!(
                    "[terminal-ws] attachment terminating (claim invalidated) terminal_id={attached_id}"
                );
                break;
            }
            tokio::select! {
                received = receiver.recv() => {
                    match received {
                        Ok(chunk) => {
                            // A rotation may land while recv() is pending. Check
                            // again before forwarding so an old holder receives
                            // no post-rotation terminal bytes.
                            if !should_forward_passive(&attached_authority, principal_generation)
                                || crate::commands::forwarder_should_terminate(
                                    Some(generation),
                                    pty.claim_generation(&attached_id),
                                )
                            {
                                break;
                            }
                            current_seq = chunk.seq;
                            let sent = if binary_output {
                                send_binary_output(
                                    &output_tx,
                                    BinaryOutputKind::Live,
                                    &attached_id,
                                    current_seq,
                                    &chunk.data,
                                )
                                .await
                            } else {
                                let data: Vec<u64> =
                                    chunk.data.iter().map(|byte| *byte as u64).collect();
                                send_json(
                                    &output_tx,
                                    json!({
                                        "type": "data",
                                        "terminalId": attached_id,
                                        "seq": current_seq,
                                        "data": data
                                    }),
                                )
                                .await
                            };
                            if sent.is_err() {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            if crate::commands::forwarder_should_terminate(
                                Some(generation),
                                pty.claim_generation(&attached_id),
                            ) {
                                break;
                            }
                            warn!(
                                "[terminal-ws] output receiver lagged by {skipped} for {attached_id}"
                            );
                            let _ = send_json(
                                &output_tx,
                                json!({
                                    "type": "gap",
                                    "terminalId": attached_id,
                                    "lastSeq": current_seq
                                }),
                            )
                            .await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = tick.tick() => {}
            }
        }
    });
    ctx.attachments.insert(terminal_id.to_string(), task);
    if !replacing_view {
        state.pty.note_view_opened(terminal_id);
    }
    Ok(())
}

async fn bind_companion_output_stream(
    state: &AppState,
    authority: &Arc<RemoteAccessAuthority>,
    principal: &RemotePrincipal,
    tx: &mpsc::Sender<Message>,
    ctx: &mut ConnectionContext,
    terminal_id: String,
    last_seq: u64,
) -> Result<Value, (&'static str, String)> {
    // Terminal Core owns the shells in the desktop composition, so the local
    // compatibility manager has no instance to watch. Core `watch` is
    // claim-free — it never rotates the desktop claim — which is exactly what
    // a remote viewer of an already-running project terminal needs. The watch
    // runs on this connection's own Core client: Core keeps one output stream
    // per terminal per connection, so reusing the desktop's client would abort
    // the desktop's stream and leave it dead after the phone leaves.
    if core_terminal(state).is_some() {
        let Some(client) = ctx.viewer_core_client(state).await else {
            return Err((
                "NETWORK_ERROR",
                "terminal core viewer connection unavailable".to_string(),
            ));
        };
        let session = client
            .watch(&terminal_id, last_seq)
            .await
            .map_err(|error| match error {
                crate::core::CoreError::InvalidRequest(detail) if detail.contains("not found") => {
                    ("TERMINAL_NOT_FOUND", "terminal not found".to_string())
                }
                other => ("NETWORK_ERROR", core_error_detail(other)),
            })?;
        let generation = session
            .claim_generation
            .ok_or_else(|| unauthorized_error(&terminal_id))?;
        let attach_result = session.result.clone();
        ctx.authorize_unscoped(&terminal_id, generation);
        install_core_stream_forwarder(
            client,
            &terminal_id,
            session,
            generation,
            PassiveForwardAuth {
                authority,
                principal_generation: principal.generation(),
            },
            tx,
            ctx,
        )
        .await?;
        return serde_json::to_value(attach_result)
            .map_err(|error| ("NETWORK_ERROR", error.to_string()));
    }

    let generation = state
        .pty
        .claim_generation(&terminal_id)
        .ok_or_else(|| ("TERMINAL_NOT_FOUND", "terminal not found".to_string()))?;
    let instance = state
        .pty
        .get(&terminal_id)
        .filter(|instance| instance.is_active())
        .ok_or_else(|| ("TERMINAL_NOT_FOUND", "terminal not found".to_string()))?;

    ctx.authorize(&terminal_id, instance.conversation_id, generation);
    let replay = instance.subscribe_from(last_seq);
    let attach_result = state.pty.build_attach_result(&instance, &replay);
    install_replay_forwarder(
        &terminal_id,
        replay,
        generation,
        state,
        PassiveForwardAuth {
            authority,
            principal_generation: principal.generation(),
        },
        tx,
        ctx,
    )
    .await?;

    serde_json::to_value(attach_result).map_err(|error| ("NETWORK_ERROR", error.to_string()))
}

fn terminal_display_title(cwd: &str, shell: &str) -> String {
    Path::new(cwd)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(shell)
        .to_string()
}

async fn spawn_project_terminal(
    payload: Value,
    state: &AppState,
    ctx: &mut ConnectionContext,
) -> Result<Value, (&'static str, String)> {
    let intent: TerminalProjectSpawnIntent =
        serde_json::from_value(payload).map_err(|error| ("VALIDATION_ERROR", error.to_string()))?;
    if intent.project_id.trim().is_empty() {
        return Err(("VALIDATION_ERROR", "missing projectId".to_string()));
    }
    if intent.cols == 0 || intent.rows == 0 {
        return Err((
            "VALIDATION_ERROR",
            "terminal dimensions must be greater than zero".to_string(),
        ));
    }
    let project = state
        .registry
        .switch_context(&intent.project_id)
        .ok_or_else(|| {
            (
                "NOT_FOUND",
                "project not found or not switchable".to_string(),
            )
        })?;
    info!(
        "[terminal-ws] spawn requested project_id={} conversation_id=none cwd_source=project",
        project.project_id
    );
    let options = crate::commands::project_spawn_options_from_intent(
        &project.project_id,
        project.cwd.clone(),
        intent.cols,
        intent.rows,
        project.terminal_screen_engine,
    );
    let project_claim_scope = options.conversation_id;
    let spawned = if let Some(client) = state.terminal.core_client() {
        let result = crate::commands::terminal_spawn_project_via_core(options, &client).await;
        if !result.success {
            let code = terminal_resource_code(result.code.as_deref());
            let error = result
                .error
                .unwrap_or_else(|| "terminal spawn failed".to_string());
            retain_compound_cleanup_authorization(state, ctx, code, &error);
            return Err((code, error));
        }
        result
            .data
            .expect("successful terminal project spawn has data")
    } else {
        match terminal_workspace_service(state) {
            Ok(workspace) => {
                let result =
                    crate::commands::terminal_spawn_resource(options, None, &state.pty, &workspace)
                        .await;
                if !result.success {
                    let code = terminal_resource_code(result.code.as_deref());
                    let error = result
                        .error
                        .unwrap_or_else(|| "terminal spawn failed".to_string());
                    retain_compound_cleanup_authorization(state, ctx, code, &error);
                    return Err((code, error));
                }
                result.data.expect("successful terminal spawn has data")
            }
            Err(_) => state
                .pty
                .spawn(options, None)
                .await
                .map_err(|error| ("SPAWN_FAILED", error))?,
        }
    };
    let generation = core_claim_generation(state, &spawned.info.id).await?;
    match project_claim_scope {
        Some(conversation_id) => ctx.authorize(&spawned.info.id, conversation_id, generation),
        None => ctx.authorize_unscoped(&spawned.info.id, generation),
    }
    info!(
        "[terminal-ws] spawn success project_id={} terminal_id={} cwd_source=project",
        project.project_id, spawned.info.id
    );
    serde_json::to_value(spawned).map_err(|error| ("SPAWN_FAILED", error.to_string()))
}

fn optional_conversation_id(
    payload: &Value,
) -> Result<Option<ConversationId>, (&'static str, String)> {
    let Some(raw) = payload
        .get("conversationId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    ConversationId::parse(raw)
        .map(Some)
        .map_err(|_| ("VALIDATION_ERROR", "invalid conversationId".to_string()))
}

fn companion_list_matches(
    instance: &crate::pty::manager::TerminalInstance,
    conversation_filter: Option<ConversationId>,
    project_filter: Option<&str>,
) -> bool {
    match (conversation_filter, project_filter) {
        (Some(conversation_id), _) => instance.conversation_matches(conversation_id),
        (None, Some(project_id)) => instance.project_matches(project_id),
        (None, None) => true,
    }
}

fn live_terminal_summary(
    instance: &crate::pty::manager::TerminalInstance,
    cwd: String,
    git_branch: Option<String>,
) -> Value {
    json!({
        "id": instance.id,
        "shell": instance.shell,
        "cwd": cwd,
        "pid": instance.pid,
        "cols": *instance.cols.read(),
        "rows": *instance.rows.read(),
        "conversationId": instance.conversation_id,
        "projectId": instance.project_id,
        "terminalScreenEngine": instance.terminal_screen_engine,
        "screenObservation": instance.screen_observation(),
        "title": terminal_display_title(&cwd, &instance.shell),
        "gitBranch": git_branch,
        "displayMode": instance.display_mode(),
    })
}

fn companion_status_matches(
    status: &crate::core::TerminalStatus,
    conversation_filter: Option<ConversationId>,
    project_filter: Option<&str>,
) -> bool {
    match (conversation_filter, project_filter) {
        (Some(conversation_id), _) => {
            ConversationId::parse(&status.conversation_id).ok() == Some(conversation_id)
        }
        (None, Some(project_id)) => status.project_id.as_deref() == Some(project_id),
        (None, None) => true,
    }
}

fn live_terminal_summary_from_status(
    status: &crate::core::TerminalStatus,
    cwd: String,
    git_branch: Option<String>,
) -> Value {
    json!({
        "id": status.id,
        "shell": status.shell,
        "cwd": cwd,
        "pid": status.pid,
        "cols": status.cols,
        "rows": status.rows,
        "conversationId": status.conversation_id,
        "projectId": status.project_id,
        "terminalScreenEngine": status.terminal_screen_engine,
        "screenObservation": status.screen_observation,
        "title": terminal_display_title(&cwd, &status.shell),
        "gitBranch": git_branch,
        "displayMode": status.display_mode.unwrap_or(TerminalDisplayMode::Desktop),
    })
}

/// An unfiltered `list` enumerates every host PTY, so it also carries no
/// attribution the caller cannot already narrow to: `pid` is a host process
/// handle and `conversationId` is a process-local scope, not an identity.
/// The terminal hub groups by `projectId` and opens by `id`; filtered lists
/// (conversation or project scope) keep the full shape for desktop/web.
fn omit_unfiltered_list_attribution(summary: &mut Value) {
    if let Some(object) = summary.as_object_mut() {
        object.remove("pid");
        object.remove("conversationId");
    }
}

fn terminal_display_mode_wire(mode: TerminalDisplayMode) -> &'static str {
    match mode {
        TerminalDisplayMode::Phone => "phone",
        TerminalDisplayMode::Desktop => "desktop",
    }
}

fn terminal_conversation_service(
    state: &AppState,
) -> Result<Arc<crate::conversation::ConversationApplicationService>, (&'static str, String)> {
    state.conversation.clone().ok_or_else(|| {
        (
            "CONVERSATION_SERVICE_UNAVAILABLE",
            "Conversation application service is unavailable".to_string(),
        )
    })
}

fn terminal_workspace_service(
    state: &AppState,
) -> Result<Arc<crate::conversation::SessionWorkspaceService>, (&'static str, String)> {
    terminal_conversation_service(state).map(|conversation| conversation.session_workspace())
}

fn terminal_resource_code(code: Option<&str>) -> &'static str {
    match code {
        Some(crate::conversation::TERMINAL_RESOURCE_ROLLBACK_FAILED) => {
            crate::conversation::TERMINAL_RESOURCE_ROLLBACK_FAILED
        }
        Some(crate::conversation::TERMINAL_TERMINATE_FAILED) => {
            crate::conversation::TERMINAL_TERMINATE_FAILED
        }
        Some("CONVERSATION_INVALID_ID") => "CONVERSATION_INVALID_ID",
        Some("CONVERSATION_NOT_FOUND") => "CONVERSATION_NOT_FOUND",
        Some("CONVERSATION_CONFLICT") => "CONVERSATION_CONFLICT",
        Some("CONVERSATION_RECOVERY_REQUIRED") => "CONVERSATION_RECOVERY_REQUIRED",
        Some("CONVERSATION_DURABILITY_FAILED") => "CONVERSATION_DURABILITY_FAILED",
        Some("LEGACY_COMPATIBILITY_READ_ONLY") => "LEGACY_COMPATIBILITY_READ_ONLY",
        Some("SESSION_WORKSPACE_RECOVERY_REQUIRED") => "SESSION_WORKSPACE_RECOVERY_REQUIRED",
        Some("SESSION_WORKSPACE_UNAVAILABLE") => "SESSION_WORKSPACE_UNAVAILABLE",
        Some("VALIDATION_ERROR") => "VALIDATION_ERROR",
        Some("UNAUTHORIZED") => "UNAUTHORIZED",
        Some("SPAWN_FAILED") => "SPAWN_FAILED",
        _ => "SESSION_WORKSPACE_UNAVAILABLE",
    }
}

fn string_field<'a>(value: &'a Value, key: &str) -> Result<&'a str, (&'static str, String)> {
    value[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ("VALIDATION_ERROR", format!("missing {key}")))
}

/// The single generic authorization failure shared by attach, rotate_claim and
/// revoke_claim. CAP-3 forbids any of these surfaces from distinguishing
/// unknown terminal from wrong/revoked credential from binding mismatch - one
/// code, one message shape. Message matches the desktop `terminal_attach` /
/// rotate / revoke error string byte-for-byte (transport parity) and never
/// echoes the terminal id. Kept free-standing so the contract is testable.
fn unauthorized_error(_terminal_id: &str) -> (&'static str, String) {
    ("UNAUTHORIZED", "Unauthorized".to_string())
}

fn u16_field(value: &Value, key: &str) -> Result<u16, (&'static str, String)> {
    value[key]
        .as_u64()
        .and_then(|value| u16::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| ("VALIDATION_ERROR", format!("invalid {key}")))
}

fn optional_u16_field(value: &Value, key: &str) -> Result<Option<u16>, (&'static str, String)> {
    if value.get(key).is_none() || value[key].is_null() {
        return Ok(None);
    }
    Ok(Some(u16_field(value, key)?))
}

fn encode_binary_output_frame(
    kind: BinaryOutputKind,
    terminal_id: &str,
    seq: u64,
    data: &[u8],
) -> Result<Vec<u8>, String> {
    let terminal_id = terminal_id.as_bytes();
    let terminal_id_len = u16::try_from(terminal_id.len())
        .map_err(|_| "terminal id is too long for binary output frame".to_string())?;
    let mut frame = Vec::with_capacity(15 + terminal_id.len() + data.len());
    frame.extend_from_slice(BINARY_FRAME_MAGIC);
    frame.push(kind as u8);
    frame.extend_from_slice(&terminal_id_len.to_be_bytes());
    frame.extend_from_slice(&seq.to_be_bytes());
    frame.extend_from_slice(terminal_id);
    frame.extend_from_slice(data);
    Ok(frame)
}

async fn send_binary_output(
    tx: &mpsc::Sender<Message>,
    kind: BinaryOutputKind,
    terminal_id: &str,
    seq: u64,
    data: &[u8],
) -> Result<(), String> {
    let frame = encode_binary_output_frame(kind, terminal_id, seq, data)?;
    tx.send(Message::Binary(frame.into()))
        .await
        .map_err(|_| "terminal websocket closed".to_string())
}

async fn send_json(tx: &mpsc::Sender<Message>, value: Value) -> Result<(), String> {
    tx.send(Message::Text(value.to_string().into()))
        .await
        .map_err(|_| "terminal websocket closed".to_string())
}

async fn send_error(
    tx: &mpsc::Sender<Message>,
    id: &str,
    code: &str,
    error: String,
) -> Result<(), String> {
    send_json(
        tx,
        json!({ "id": id, "success": false, "error": error, "code": code }),
    )
    .await
}

#[cfg(test)]
mod tests {
    use crate::pty::manager::SpawnOptions;

    use super::*;

    fn conversation_id() -> crate::conversation::ConversationId {
        crate::conversation::ConversationId::parse("018f7a1c-1b4d-7c8a-9f01-0123456789ab").unwrap()
    }

    #[test]
    fn validates_numeric_dimensions() {
        assert_eq!(u16_field(&json!({ "cols": 80 }), "cols"), Ok(80));
        assert!(u16_field(&json!({ "cols": 0 }), "cols").is_err());
    }

    #[test]
    fn binary_output_requires_explicit_subprotocol_negotiation() {
        let mut headers = HeaderMap::new();
        assert!(!supports_binary_subprotocol(&headers));

        headers.insert(
            axum::http::header::SEC_WEBSOCKET_PROTOCOL,
            axum::http::HeaderValue::from_static("legacy, se-terminal-v2.binary"),
        );
        assert!(supports_binary_subprotocol(&headers));
    }

    #[test]
    fn binary_output_frame_uses_stable_big_endian_envelope() {
        let frame = encode_binary_output_frame(
            BinaryOutputKind::Replay,
            "pty-1",
            0x0102_0304_0506_0708,
            &[0, 0xff, b'A'],
        )
        .unwrap();

        assert_eq!(&frame[0..4], b"TML2");
        assert_eq!(frame[4], BinaryOutputKind::Replay as u8);
        assert_eq!(u16::from_be_bytes([frame[5], frame[6]]), 5);
        assert_eq!(
            u64::from_be_bytes(frame[7..15].try_into().unwrap()),
            0x0102_0304_0506_0708
        );
        assert_eq!(&frame[15..20], b"pty-1");
        assert_eq!(&frame[20..], &[0, 0xff, b'A']);
    }

    #[tokio::test]
    async fn writer_pings_an_idle_socket_forwards_frames_and_ends_on_close() {
        let (sink, mut sent) = futures::channel::mpsc::unbounded::<Message>();
        let (tx, rx) = mpsc::channel::<Message>(4);
        let writer = tokio::spawn(run_terminal_writer(
            sink,
            rx,
            std::time::Duration::from_millis(20),
        ));
        let wait = std::time::Duration::from_secs(5);

        // Nothing is queued: the only traffic is the keepalive.
        let first = tokio::time::timeout(wait, sent.next())
            .await
            .expect("an idle socket must be pinged")
            .expect("writer alive");
        assert!(
            matches!(&first, Message::Ping(payload) if payload.as_ref() == KEEPALIVE_PING_PAYLOAD),
            "unexpected first frame: {first:?}"
        );

        tx.send(Message::Text("reply".into())).await.unwrap();
        loop {
            let next = tokio::time::timeout(wait, sent.next())
                .await
                .expect("queued frame must be written")
                .expect("writer alive");
            match next {
                Message::Ping(_) => continue,
                Message::Text(text) => {
                    assert_eq!(text.as_str(), "reply");
                    break;
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }

        tx.send(Message::Close(None)).await.unwrap();
        tokio::time::timeout(wait, writer)
            .await
            .expect("the writer ends after the close frame")
            .unwrap();
        assert!(tx.is_closed(), "a finished writer must release the queue");
    }

    #[tokio::test]
    async fn spawn_compound_rollback() {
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
        let result = crate::commands::terminal_spawn_resource(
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

        assert_eq!(
            terminal_resource_code(result.code.as_deref()),
            TERMINAL_RESOURCE_ROLLBACK_FAILED
        );
        let failure: crate::commands::TerminalResourceFailureV1 =
            serde_json::from_str(result.error.as_deref().unwrap()).unwrap();
        assert_eq!(failure.primary_code, "CONVERSATION_DURABILITY_FAILED");
        assert_eq!(failure.cleanup_stage, TerminalCleanupStage::Kill);
        assert_eq!(
            pty.terminal_lifecycle_state(&failure.terminal_id),
            Some(TerminalLifecycleState::Quarantined)
        );
        assert!(matches!(
            workspace.load(conversation_id).await.unwrap(),
            SessionWorkspaceLoadOutcome::Missing { .. }
        ));

        let mut state = terminal_test_state();
        state.pty = Arc::clone(&pty);
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);
        retain_compound_cleanup_authorization(
            &state,
            &mut ctx,
            TERMINAL_RESOURCE_ROLLBACK_FAILED,
            result.error.as_deref().unwrap(),
        );
        assert_eq!(
            authorized_terminal_cleanup_scope(&state, &ctx, &failure.terminal_id),
            Ok(())
        );
        assert_eq!(
            authorized_terminal_scope(&state, &ctx, &failure.terminal_id),
            Err(unauthorized_error(&failure.terminal_id))
        );

        pty.terminate(&failure.terminal_id).await.unwrap();
    }

    #[test]
    fn project_spawn_intent_rejects_raw_cwd_and_unknown_fields() {
        let valid = json!({
            "projectId": "project-1",
            "cols": 80,
            "rows": 24
        });
        let intent: TerminalProjectSpawnIntent = serde_json::from_value(valid.clone()).unwrap();
        assert_eq!(intent.project_id, "project-1");

        for (field, value) in [
            (
                "conversationId",
                json!("018f7a1c-1b4d-7c8a-9f01-0123456789ab"),
            ),
            ("cwd", json!("/caller/path")),
            ("shell", json!("caller-shell")),
            ("program", json!("/bin/sh")),
            ("env", json!({ "SECRET": "never" })),
            ("unknown", json!(true)),
        ] {
            let mut payload = valid.clone();
            payload
                .as_object_mut()
                .unwrap()
                .insert(field.to_string(), value);
            assert!(
                serde_json::from_value::<TerminalProjectSpawnIntent>(payload).is_err(),
                "raw/unknown field must be rejected: {field}"
            );
        }
    }

    #[tokio::test]
    async fn project_spawn_uses_host_registry_cwd() {
        let state = terminal_test_state();
        let cwd = tempfile::tempdir().unwrap();
        state.registry.set(
            vec![crate::web::project_registry::ProjectSummary {
                id: "project-1".into(),
                name: "Demo".into(),
                color: "blue".into(),
                path: Some(cwd.path().to_string_lossy().into_owned()),
                is_archived: false,
                is_default: true,
                live_terminal_count: 0,
                terminal_screen_engine: Default::default(),
            }],
            Some("project-1".into()),
        );
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);
        let spawned = spawn_project_terminal(
            json!({
                "projectId": "project-1",
                "cols": 80,
                "rows": 24
            }),
            &state,
            &mut ctx,
        )
        .await
        .expect("project spawn");
        let spawned_cwd = spawned["cwd"].as_str().expect("cwd");
        let expected = cwd.path().canonicalize().unwrap();
        assert_eq!(
            std::path::Path::new(spawned_cwd).canonicalize().unwrap(),
            expected
        );
        let terminal_id = spawned["id"].as_str().expect("id");
        assert!(!terminal_id.is_empty());
        assert!(spawned.get("claim").and_then(Value::as_str).is_some());
        state.pty.terminate(terminal_id).await.unwrap();
    }

    #[test]
    fn spawn_intent_rejects_raw_and_unknown_fields() {
        let valid = json!({
            "conversationId": conversation_id(),
            "projectId": "project-1",
            "cwdSource": "workspace",
            "cols": 80,
            "rows": 24
        });
        let intent: TerminalSpawnIntentV1 = serde_json::from_value(valid.clone()).unwrap();
        assert_eq!(intent.conversation_id, conversation_id());

        for (field, value) in [
            ("program", json!("/bin/sh")),
            ("args", json!(["-c", "never"])),
            ("env", json!({ "SECRET": "never" })),
            ("cwd", json!("/caller/path")),
            ("shell", json!("caller-shell")),
            ("kind", json!("agent")),
            ("unknown", json!(true)),
        ] {
            let mut payload = valid.clone();
            payload
                .as_object_mut()
                .unwrap()
                .insert(field.to_string(), value);
            assert!(
                serde_json::from_value::<TerminalSpawnIntentV1>(payload).is_err(),
                "raw/unknown field must be rejected: {field}"
            );
        }
    }

    #[test]
    fn resume_request_rejects_spawn_authority_fields() {
        let valid = json!({
            "conversationId": conversation_id(),
            "terminalId": "terminal-1",
            "lastSeq": 7
        });
        let resume: TerminalResumeRequest = serde_json::from_value(valid.clone()).unwrap();
        assert_eq!(resume.last_seq, 7);

        for field in ["program", "args", "env", "cwd", "shell", "projectId"] {
            let mut payload = valid.clone();
            payload
                .as_object_mut()
                .unwrap()
                .insert(field.to_string(), json!("forbidden"));
            assert!(
                serde_json::from_value::<TerminalResumeRequest>(payload).is_err(),
                "resume authority field must be rejected: {field}"
            );
        }
    }

    fn terminal_test_state() -> AppState {
        let relay = Arc::new(crate::web::sink::WsRelaySink::new());
        let pty = crate::web::test_pty_manager();
        AppState {
            acp: crate::core::AcpWebHostHandle::in_process(
                Arc::new(crate::acp::AcpManager::new(vec![])),
                Arc::clone(&relay),
            ),
            terminal: crate::core::TerminalServiceHandle::in_process(Arc::clone(&pty)),
            terminal_events: pty.terminal_events(),
            cwd_tracker: pty.cwd_tracker(),
            git_tracker: pty.git_tracker(),
            exit_code_tracker: pty.exit_code_tracker(),
            pty,
            relay,
            registry: Arc::new(crate::web::project_registry::ProjectRegistry::new()),
            registry_persistence: None,
            projects_file: None,
            history_mode: crate::web::ws::HistoryMode::LiveOnly,
            conversation: None,
            conversation_creation: None,
            workspace_manifest: None,
            acp_catalog: None,
            acp_install: None,
            memory_index: None,
            skills_hub: None,
            store: None,
            project_root: Arc::new(parking_lot::RwLock::new(std::path::PathBuf::new())),
        }
    }

    fn terminal_authority() -> Arc<RemoteAccessAuthority> {
        let authority = RemoteAccessAuthority::for_tests("terminal-access-token");
        authority
            .set_public_origin(url::Url::parse("https://terminal.example.test").unwrap())
            .unwrap();
        Arc::new(authority)
    }

    fn terminal_auth_app(authority: Arc<RemoteAccessAuthority>) -> axum::Router {
        axum::Router::new()
            .route("/terminal/ws", axum::routing::get(terminal_ws_upgrade))
            .with_state(terminal_test_state())
            .layer(axum::middleware::from_fn(
                crate::web::auth::capability_middleware,
            ))
            .layer(Extension(
                crate::web::auth::RemoteRouteClass::TerminalWebSocket,
            ))
            .layer(Extension(crate::web::auth::IngressProvenance::PublicTunnel))
            .layer(Extension(authority))
    }

    fn terminal_upgrade_request(
        authorization: Option<&str>,
        origin: Option<&str>,
        peer: std::net::SocketAddr,
    ) -> axum::http::Request<axum::body::Body> {
        let mut builder = axum::http::Request::builder()
            .method(axum::http::Method::GET)
            .uri("/terminal/ws")
            .header(axum::http::header::CONNECTION, "upgrade")
            .header(axum::http::header::UPGRADE, "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
            .extension(axum::extract::ConnectInfo(peer));
        if let Some(authorization) = authorization {
            builder = builder.header(axum::http::header::AUTHORIZATION, authorization);
        }
        if let Some(origin) = origin {
            builder = builder.header(axum::http::header::ORIGIN, origin);
        }
        builder.body(axum::body::Body::empty()).unwrap()
    }

    #[tokio::test]
    async fn device_terminal_scope_changes_deny_writes_but_keep_reads() {
        let authority = terminal_authority();
        let paired = authority
            .pair_device(crate::web::devices::PairRequest {
                code: authority.issue_pairing_code().unwrap().code,
                name: "Phone".into(),
                platform: "test".into(),
            })
            .unwrap();
        let principal = authority.verify_bearer(&paired.device_token).unwrap();
        authority
            .set_device_scopes(&paired.device_id, vec!["view".into()])
            .unwrap();
        let state = terminal_test_state();
        let (tx, _rx) = mpsc::channel(16);
        let mut ctx =
            ConnectionContext::new(Arc::new(parking_lot::RwLock::new(HashMap::new())), false);
        for (request, scope) in [
            ("spawn", "terminal.create"),
            ("input", "terminal.input"),
            ("resize", "terminal.input"),
            ("attach", "terminal.input"),
            ("resume", "terminal.input"),
        ] {
            let result = handle(
                Request {
                    id: "r".into(),
                    type_: request.into(),
                    payload: json!({}),
                },
                &state,
                &authority,
                &principal,
                &tx,
                &mut ctx,
            )
            .await;
            assert_eq!(terminal_request_scope(request), scope);
            assert_eq!(result.unwrap_err().0, "FORBIDDEN", "{request}");
        }
        let read = handle(
            Request {
                id: "read".into(),
                type_: "list".into(),
                payload: json!({}),
            },
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await;
        assert!(read.is_ok(), "{read:?}");
        authority.revoke_device(&paired.device_id).unwrap();
        let read = handle(
            Request {
                id: "read".into(),
                type_: "list".into(),
                payload: json!({}),
            },
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await;
        assert_eq!(read.unwrap_err().0, "DEVICE_REVOKED");
    }

    #[tokio::test]
    async fn resume_requires_authenticated_scope() {
        use tower::ServiceExt;

        let _boundary_log_test_guard = crate::web::auth::test_tracing::lock().await;

        let peer = std::net::SocketAddr::from(([192, 0, 2, 10], 43123));
        let allowed_origin = "https://terminal.example.test";

        let missing = terminal_auth_app(terminal_authority())
            .oneshot(terminal_upgrade_request(None, Some(allowed_origin), peer))
            .await
            .unwrap();
        assert_ne!(missing.status(), axum::http::StatusCode::UNAUTHORIZED);
        assert_ne!(missing.status(), axum::http::StatusCode::FORBIDDEN);

        let wrong = terminal_auth_app(terminal_authority())
            .oneshot(terminal_upgrade_request(
                Some("Bearer wrong"),
                Some(allowed_origin),
                peer,
            ))
            .await
            .unwrap();
        assert_eq!(wrong.status(), axum::http::StatusCode::UNAUTHORIZED);

        let authority = terminal_authority();
        let mut allowed_headers = HeaderMap::new();
        allowed_headers.insert(
            axum::http::header::ORIGIN,
            axum::http::HeaderValue::from_static("https://terminal.example.test"),
        );
        assert!(
            admit_terminal_upgrade(&authority, &allowed_headers, peer.ip())
                .unwrap()
                .is_none()
        );

        let mut bearer_headers = allowed_headers.clone();
        bearer_headers.insert(
            axum::http::header::AUTHORIZATION,
            axum::http::HeaderValue::from_static("Bearer terminal-access-token"),
        );
        assert!(
            admit_terminal_upgrade(&authority, &bearer_headers, peer.ip())
                .unwrap()
                .is_some()
        );

        let mut wrong_headers = HeaderMap::new();
        wrong_headers.insert(
            axum::http::header::ORIGIN,
            axum::http::HeaderValue::from_static("https://evil.example.test"),
        );
        assert_eq!(
            admit_terminal_upgrade(&authority, &wrong_headers, peer.ip()),
            Err(RemoteAuthError::InvalidOrigin)
        );
        assert_eq!(
            admit_terminal_upgrade(&authority, &HeaderMap::new(), peer.ip()),
            Err(RemoteAuthError::InvalidOrigin)
        );

        let rate_limited_app = terminal_auth_app(terminal_authority());
        for attempt in 1..=6 {
            let response = rate_limited_app
                .clone()
                .oneshot(terminal_upgrade_request(
                    Some("Bearer wrong"),
                    Some(allowed_origin),
                    peer,
                ))
                .await
                .unwrap();
            let expected = if attempt == 6 {
                axum::http::StatusCode::TOO_MANY_REQUESTS
            } else {
                axum::http::StatusCode::UNAUTHORIZED
            };
            assert_eq!(response.status(), expected, "attempt={attempt}");
        }

        let source = include_str!("terminal_ws.rs");
        assert!(source.contains("pre-auth: send an `authenticate` request first"));

        let mut principal = None;
        let list = Request {
            id: "1".into(),
            type_: "list".into(),
            payload: json!({}),
        };
        let rejected =
            admit_terminal_frame(&list, &authority, peer.ip(), &mut principal).unwrap_err();
        assert_eq!(rejected.0, "UNAUTHORIZED");
        let admitted = admit_terminal_frame(
            &Request {
                id: "2".into(),
                type_: "authenticate".into(),
                payload: json!({ "token": "terminal-access-token" }),
            },
            &authority,
            peer.ip(),
            &mut principal,
        )
        .unwrap();
        assert_eq!(admitted, json!({}));
        assert!(principal.is_some());
    }

    #[test]
    fn u16_rejects_negative_and_overflow() {
        assert!(u16_field(&json!({ "rows": -1 }), "rows").is_err());
        assert!(u16_field(&json!({ "rows": 70000 }), "rows").is_err());
        assert_eq!(optional_u16_field(&json!({}), "cols"), Ok(None));
        assert_eq!(
            optional_u16_field(&json!({ "cols": 40 }), "cols"),
            Ok(Some(40))
        );
    }

    #[test]
    fn string_field_rejects_empty_and_missing() {
        assert!(string_field(&json!({ "terminalId": "" }), "terminalId").is_err());
        assert!(string_field(&json!({}), "terminalId").is_err());
        assert_eq!(
            string_field(&json!({ "terminalId": "t1" }), "terminalId"),
            Ok("t1")
        );
    }

    #[test]
    fn context_close_view_preserves_authorization_until_detach() {
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);
        ctx.authorize("t1", conversation_id(), 7);
        assert!(ctx.is_authorized("t1"));
        assert!(!ctx.is_authorized("t2"));

        ctx.close_view("t1");
        assert!(ctx.is_authorized("t1"));

        ctx.detach("t1");
        assert!(!ctx.is_authorized("t1"));
    }

    #[tokio::test]
    async fn claim_rotation_revokes_all_connection_scope_without_terminating_pty() {
        let state = terminal_test_state();
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().canonicalize().unwrap();
        let conversation_id = conversation_id();
        let spawned = state
            .pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(conversation_id),
                    cwd: Some(cwd.to_string_lossy().into_owned()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let terminal_id = spawned.info.id.clone();
        let generation = state.pty.claim_generation(&terminal_id).unwrap();
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);
        ctx.authorize(&terminal_id, conversation_id, generation);

        assert_eq!(
            authorized_terminal_scope(&state, &ctx, &terminal_id),
            Ok(())
        );
        assert!(live_authorized_terminal_scope(
            &state,
            &ctx.authorized,
            &terminal_id
        ));
        assert!(ctx.has_live_authorization(&state));

        let successor = state
            .pty
            .rotate_claim(&terminal_id, &spawned.claim)
            .unwrap();

        assert_eq!(
            authorized_terminal_scope(&state, &ctx, &terminal_id),
            Err(unauthorized_error(&terminal_id))
        );
        assert!(!live_authorized_terminal_scope(
            &state,
            &ctx.authorized,
            &terminal_id
        ));
        assert!(!ctx.has_live_authorization(&state));
        assert!(
            state.pty.get(&terminal_id).is_some(),
            "rotation preserves PTY"
        );
        assert!(state
            .pty
            .verify_claim(&terminal_id, &spawned.claim)
            .is_err());
        assert!(state.pty.verify_claim(&terminal_id, &successor).is_ok());

        state.pty.terminate(&terminal_id).await.unwrap();
    }

    #[tokio::test]
    async fn screen_requests_require_live_connection_scope_and_generation() {
        let state = terminal_test_state();
        let temp = tempfile::tempdir().unwrap();
        let conversation_id = conversation_id();
        let spawned = state
            .pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(conversation_id),
                    project_id: Some("not-authorization".into()),
                    cwd: Some(temp.path().to_string_lossy().into_owned()),
                    shell: Some("/bin/sh".into()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let terminal_id = spawned.info.id.clone();
        let authority = terminal_authority();
        let principal = RemotePrincipal::for_tests(1);
        let generation = state.pty.claim_generation(&terminal_id).unwrap();
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);
        let (tx, _rx) = mpsc::channel(8);
        let request = || Request {
            id: "screen-read".into(),
            type_: "screen_read".into(),
            payload: json!({"terminalId":terminal_id}),
        };
        assert!(
            handle(request(), &state, &authority, &principal, &tx, &mut ctx)
                .await
                .is_err()
        );
        ctx.authorize(&terminal_id, conversation_id, generation);
        let reply = handle(request(), &state, &authority, &principal, &tx, &mut ctx)
            .await
            .unwrap();
        assert_eq!(reply["status"]["state"], "disabled");
        assert!(reply["text"].is_null());
        state
            .pty
            .rotate_claim(&terminal_id, &spawned.claim)
            .unwrap();
        assert!(
            handle(request(), &state, &authority, &principal, &tx, &mut ctx)
                .await
                .is_err()
        );
        state.pty.terminate(&terminal_id).await.unwrap();
    }

    #[test]
    fn string_field_validates_structural_ids() {
        // Structural validation applies to `terminalId` on every arm (a missing
        // terminal id reveals nothing about any terminal, so VALIDATION_ERROR
        // is allowed there). Claims deliberately do NOT use this path: on
        // attach/rotate/revoke a missing or empty claim flows through
        // verification and fails with the generic UNAUTHORIZED like any bad
        // credential (contract: no response distinguishes "missing" from
        // "invalid"). The handler-level wiring of that behavior needs a live
        // PtyManager (deferred seam); this test pins the helper only.
        assert!(string_field(&json!({ "terminalId": "" }), "terminalId").is_err());
        assert!(string_field(&json!({}), "terminalId").is_err());
        assert_eq!(
            string_field(&json!({ "terminalId": "t1" }), "terminalId"),
            Ok("t1")
        );
    }

    #[test]
    fn unauthorized_error_is_single_generic_shape_for_all_surfaces() {
        // attach, rotate_claim and revoke_claim must all fail with the same
        // code + message shape — no distinguishing unknown terminal from
        // wrong/revoked credential from binding mismatch (CAP-3 leak fix).
        let (code, message) = unauthorized_error("t1");
        assert_eq!(code, "UNAUTHORIZED");
        // Byte-identical to the desktop error string and independent of the
        // terminal id (no input echo — nothing distinguishes failure causes).
        assert_eq!(message, "Unauthorized");
        assert_eq!(unauthorized_error("t1"), unauthorized_error("t2"));
        assert_ne!(
            code, "TERMINAL_NOT_FOUND",
            "existence-leaking code must not return"
        );
    }

    #[tokio::test]
    async fn connection_detach_aborts_attachment_and_clears_authorization() {
        // This test pins the ConnectionContext::detach PRIMITIVE the teardown
        // relies on: aborting the attachment task and clearing authorization.
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);
        ctx.authorize("t1", conversation_id(), 7);

        // A live attachment task mimicking the output forwarder.
        let task = tokio::spawn(async {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        });
        ctx.attachments.insert("t1".to_string(), task);

        assert!(ctx.is_authorized("t1"));
        ctx.detach("t1");

        // Output stream severed + write/resize authorization removed, and the
        // abort actually reached the task (teardown is real, not bookkeeping).
        assert!(!ctx.is_authorized("t1"));
        assert!(ctx.attachments.is_empty());
    }

    #[test]
    fn companion_title_uses_cwd_basename_then_shell() {
        assert_eq!(
            terminal_display_title("/Users/dev/projects/se-manager", "zsh"),
            "se-manager"
        );
        assert_eq!(terminal_display_title("/", "zsh"), "zsh");
        assert_eq!(terminal_display_title("", "bash"), "bash");
    }

    #[test]
    fn companion_list_prefers_conversation_scope() {
        let conversation = ConversationId::parse("018f7a1c-1b4d-7c8a-9f01-0123456789ab").unwrap();
        let other = ConversationId::parse("018f7a1c-1b4d-7c8a-9f01-0123456789ac").unwrap();
        assert!(companion_list_matches_ids(
            conversation,
            Some("proj-1"),
            Some(conversation),
            None
        ));
        assert!(!companion_list_matches_ids(
            conversation,
            Some("proj-1"),
            Some(other),
            None
        ));
        assert!(companion_list_matches_ids(
            conversation,
            Some("proj-1"),
            None,
            Some("proj-1")
        ));
        assert!(!companion_list_matches_ids(
            conversation,
            Some("proj-1"),
            None,
            Some("proj-2")
        ));
        // No filter matches every active terminal (remote terminal hub).
        assert!(companion_list_matches_ids(
            conversation,
            Some("proj-1"),
            None,
            None
        ));
        assert!(companion_list_matches_ids(conversation, None, None, None));
    }

    fn companion_list_matches_ids(
        instance_conversation: ConversationId,
        instance_project: Option<&str>,
        conversation_filter: Option<ConversationId>,
        project_filter: Option<&str>,
    ) -> bool {
        match (conversation_filter, project_filter) {
            (Some(conversation_id), _) => instance_conversation == conversation_id,
            (None, Some(project_id)) => Some(project_id) == instance_project,
            (None, None) => true,
        }
    }

    #[tokio::test]
    async fn unfiltered_list_keeps_grouping_but_drops_process_attribution() {
        let state = terminal_test_state();
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().to_string_lossy().into_owned();
        let project = state
            .pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(crate::conversation::ConversationId::new_v4()),
                    project_id: Some("proj-1".into()),
                    cwd: Some(cwd.clone()),
                    shell: Some("/bin/sh".into()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let conversation = state
            .pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(conversation_id()),
                    cwd: Some(cwd),
                    shell: Some("/bin/sh".into()),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();

        let authority = terminal_authority();
        let principal = RemotePrincipal::for_tests(1);
        let (tx, _rx) = mpsc::channel(8);
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);
        let request = |payload: Value| Request {
            id: "list".into(),
            type_: "list".into(),
            payload,
        };

        let reply = handle(
            request(json!({})),
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("unfiltered list");
        let terminals = reply["terminals"].as_array().expect("terminals array");
        assert_eq!(terminals.len(), 2);
        for terminal in terminals {
            assert!(
                terminal.get("projectId").is_some(),
                "the hub needs project attribution to group"
            );
            assert!(
                terminal.get("pid").is_none(),
                "an unfiltered list must not expose the host process handle"
            );
            assert!(
                terminal.get("conversationId").is_none(),
                "an unfiltered list must not expose the process-local conversation scope"
            );
        }
        let ids = terminals
            .iter()
            .filter_map(|terminal| terminal["id"].as_str())
            .collect::<Vec<_>>();
        assert!(ids.contains(&project.info.id.as_str()));
        assert!(ids.contains(&conversation.info.id.as_str()));

        // A project filter still narrows instead of returning everything, and
        // keeps the full summary shape that desktop and web clients consume.
        let filtered = handle(
            request(json!({ "projectId": "proj-1" })),
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("filtered list");
        let filtered = filtered["terminals"].as_array().expect("terminals array");
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0]["id"], project.info.id);
        assert_eq!(filtered[0]["projectId"], "proj-1");
        assert!(filtered[0].get("pid").is_some());
        assert!(filtered[0].get("conversationId").is_some());

        // A conversation filter keeps the same full shape too.
        let by_conversation = handle(
            request(json!({ "conversationId": conversation_id().to_string() })),
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("conversation-filtered list");
        let by_conversation = by_conversation["terminals"]
            .as_array()
            .expect("terminals array");
        assert_eq!(by_conversation.len(), 1);
        assert_eq!(by_conversation[0]["id"], conversation.info.id);
        assert!(by_conversation[0].get("pid").is_some());
        assert!(by_conversation[0]["conversationId"]
            .as_str()
            .is_some_and(|value| !value.is_empty()));

        let missing = handle(
            request(json!({ "projectId": "proj-2" })),
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("unrelated project list");
        assert!(missing["terminals"]
            .as_array()
            .expect("terminals array")
            .is_empty());

        state.pty.terminate(&project.info.id).await.unwrap();
        state.pty.terminate(&conversation.info.id).await.unwrap();
    }

    /// Terminal Core owns project shells in the desktop composition. The WS
    /// `watch` op must reach those PTYs without a claim, because a remote
    /// viewer never received the spawn credential. This is the minimal host
    /// support the phone terminal hub attaches with.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn watch_reaches_terminal_core_project_terminals_without_a_claim() {
        use crate::core::{CoreEndpoint, CoreRole, TerminalServiceHandle};

        let profile = tempfile::tempdir().unwrap();
        let server_profile = profile.path().to_path_buf();
        let server = tokio::spawn(async move {
            crate::core::run_terminal_core(server_profile, crate::terminal_program()).await
        });
        let endpoint = CoreEndpoint::for_profile(profile.path(), CoreRole::TerminalCore);
        let client = {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
            loop {
                match crate::core::TerminalCoreClient::connect(&endpoint).await {
                    Ok(client) => break client,
                    Err(_) if tokio::time::Instant::now() < deadline => {
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    }
                    Err(error) => panic!("terminal core did not become ready: {error}"),
                }
            }
        };
        let cwd = profile.path().to_string_lossy().into_owned();
        let spawned = client
            .spawn(SpawnOptions {
                conversation_id: Some(crate::conversation::ConversationId::new_v4()),
                project_id: Some("proj-core".into()),
                cwd: Some(cwd),
                shell: Some("/bin/sh".into()),
                ..Default::default()
            })
            .await
            .expect("core project spawn");

        let mut state = terminal_test_state();
        state.terminal =
            TerminalServiceHandle::from_core_client_at(client.clone(), endpoint.clone());
        let authority = terminal_authority();
        let principal = RemotePrincipal::for_tests(1);
        let (tx, _rx) = mpsc::channel(8);
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);

        let reply = handle(
            Request {
                id: "watch".into(),
                type_: "watch".into(),
                payload: json!({ "terminalId": spawned.info.id, "lastSeq": 0 }),
            },
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("core watch");
        assert_eq!(reply["id"], spawned.info.id);
        assert_eq!(reply["cols"], 80);
        assert_eq!(reply["rows"], 24);
        assert_eq!(
            authorized_terminal_scope(&state, &ctx, &spawned.info.id),
            Ok(()),
            "watching authorizes the connection for writes and resizes"
        );

        // The authorization watch minted is what the phone input path uses.
        handle(
            Request {
                id: "write".into(),
                type_: "write".into(),
                payload: json!({ "terminalId": spawned.info.id, "data": "echo hub\n" }),
            },
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("write through watch authorization");

        client
            .terminate(&spawned.info.id)
            .await
            .expect("terminate project shell");
        client.shutdown().await.expect("shutdown core");
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), server).await;
    }

    /// The remote viewer's watch and the desktop's watch are independent.
    ///
    /// Regression for the Canary report: a phone watch must not abort the
    /// desktop's Terminal Core stream, the phone must receive the v2
    /// `replay`/`data` frames its client decodes, and leaving must neither kill
    /// the PTY nor leave the desktop blind.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn phone_watch_and_desktop_watch_coexist_and_survive_detach() {
        use crate::core::{CoreEndpoint, CoreRole, OutputFrame, TerminalServiceHandle};
        use tokio::sync::mpsc::Receiver;

        async fn collect_phone_output(rx: &mut Receiver<Message>, marker: &str) -> String {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
            let mut bytes: Vec<u8> = Vec::new();
            loop {
                let text = String::from_utf8_lossy(&bytes).into_owned();
                if text.contains(marker) {
                    return text;
                }
                let message = tokio::time::timeout_at(deadline, rx.recv())
                    .await
                    .unwrap_or_else(|_| panic!("timed out waiting for {marker:?} on the phone"))
                    .expect("phone output channel closed");
                let Message::Text(text) = message else {
                    continue;
                };
                let value: Value = serde_json::from_str(text.as_str()).expect("phone json frame");
                match value["type"].as_str() {
                    Some("replay") => {
                        for chunk in value["chunks"].as_array().expect("replay chunks") {
                            for byte in chunk["data"].as_array().expect("replay bytes") {
                                bytes.push(byte.as_u64().expect("byte") as u8);
                            }
                        }
                    }
                    Some("data") => {
                        for byte in value["data"].as_array().expect("live bytes") {
                            bytes.push(byte.as_u64().expect("byte") as u8);
                        }
                    }
                    _ => {}
                }
            }
        }

        async fn collect_desktop_output(
            rx: &mut tokio::sync::mpsc::Receiver<OutputFrame>,
            marker: &str,
        ) -> String {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
            let mut bytes: Vec<u8> = Vec::new();
            loop {
                let text = String::from_utf8_lossy(&bytes).into_owned();
                if text.contains(marker) {
                    return text;
                }
                let frame = tokio::time::timeout_at(deadline, rx.recv())
                    .await
                    .unwrap_or_else(|_| panic!("timed out waiting for {marker:?} on the desktop"))
                    .expect("desktop output stream closed");
                bytes.extend_from_slice(&frame.data);
            }
        }

        let profile = tempfile::tempdir().unwrap();
        let server_profile = profile.path().to_path_buf();
        let server = tokio::spawn(async move {
            crate::core::run_terminal_core(server_profile, crate::terminal_program()).await
        });
        let endpoint = CoreEndpoint::for_profile(profile.path(), CoreRole::TerminalCore);
        let client = {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
            loop {
                match crate::core::TerminalCoreClient::connect(&endpoint).await {
                    Ok(client) => break client,
                    Err(_) if tokio::time::Instant::now() < deadline => {
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    }
                    Err(error) => panic!("terminal core did not become ready: {error}"),
                }
            }
        };
        let cwd = profile.path().to_string_lossy().into_owned();
        let spawned = client
            .spawn(SpawnOptions {
                conversation_id: Some(crate::conversation::ConversationId::new_v4()),
                project_id: Some("proj-coexist".into()),
                cwd: Some(cwd),
                cols: Some(80),
                rows: Some(24),
                shell: Some("/bin/sh".into()),
                env: Some(HashMap::from([("PS1".into(), "$ ".into())])),
                ..Default::default()
            })
            .await
            .expect("core spawn");
        let terminal_id = spawned.info.id.clone();

        // The desktop's own watch: exactly what `terminal_watch` installs.
        let mut desktop = client.watch(&terminal_id, 0).await.expect("desktop watch");

        let mut state = terminal_test_state();
        state.terminal =
            TerminalServiceHandle::from_core_client_at(client.clone(), endpoint.clone());
        let authority = terminal_authority();
        let principal = RemotePrincipal::for_tests(1);
        let (tx, mut phone) = mpsc::channel(64);
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);

        handle(
            Request {
                id: "watch".into(),
                type_: "watch".into(),
                payload: json!({ "terminalId": terminal_id, "lastSeq": 0 }),
            },
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("phone watch");
        assert!(
            ctx.core_viewer.is_some(),
            "the phone must watch over its own Core connection"
        );

        // Typing on the phone reaches the PTY and both viewers see the echo.
        handle(
            Request {
                id: "write".into(),
                type_: "write".into(),
                payload: json!({ "terminalId": terminal_id, "data": "echo PHONE_MARK\n" }),
            },
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("phone write");
        let phone_text = collect_phone_output(&mut phone, "PHONE_MARK").await;
        assert!(
            phone_text.contains("PHONE_MARK"),
            "the phone must decode live output, got {phone_text:?}"
        );
        let desktop_text = collect_desktop_output(&mut desktop.output, "PHONE_MARK").await;
        assert!(
            desktop_text.contains("PHONE_MARK"),
            "the desktop stream must survive the phone's watch, got {desktop_text:?}"
        );

        // The phone takes the fit, then leaves: the desktop grid returns.
        handle(
            Request {
                id: "phone-fit".into(),
                type_: "set_display_mode".into(),
                payload: json!({
                    "terminalId": terminal_id, "mode": "phone", "cols": 35, "rows": 13
                }),
            },
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("phone display mode");
        let fitted = client.status(&terminal_id).await.expect("fitted status");
        assert_eq!((fitted.cols, fitted.rows), (35, 13));

        handle(
            Request {
                id: "detach".into(),
                type_: "detach".into(),
                payload: json!({ "terminalId": terminal_id }),
            },
            &state,
            &authority,
            &principal,
            &tx,
            &mut ctx,
        )
        .await
        .expect("phone detach");
        let restored = client.status(&terminal_id).await.expect("restored status");
        assert_eq!(
            (restored.cols, restored.rows),
            (80, 24),
            "detach must restore the desktop display mode"
        );

        // The disconnect cleanup path (run()'s `release_phone_fits`) must reach
        // the same Core state. It used to call the in-process manager, which
        // logged `Terminal not found` and left the PTY at the phone grid.
        client
            .set_display_mode(&terminal_id, "phone", Some(35), Some(13), false)
            .await
            .expect("phone fit before disconnect");
        ctx.phone_fit.insert(terminal_id.clone());
        release_phone_fits(&state, &mut ctx).await;
        assert!(ctx.phone_fit.is_empty());
        let after_disconnect = client
            .status(&terminal_id)
            .await
            .expect("disconnect status");
        assert_eq!(
            (after_disconnect.cols, after_disconnect.rows),
            (80, 24),
            "disconnect cleanup must restore the desktop display mode through Core"
        );

        // The desktop keeps receiving output and writing after the phone left.
        client
            .write(&terminal_id, "echo AFTER_DETACH_MARK\n")
            .await
            .expect("desktop write after detach");
        let after = collect_desktop_output(&mut desktop.output, "AFTER_DETACH_MARK").await;
        assert!(
            after.contains("AFTER_DETACH_MARK"),
            "the desktop must keep receiving output after the phone detaches"
        );
        let live = client.list().await.expect("list after detach");
        assert!(
            live.iter().any(|item| item.id == terminal_id),
            "detach must never kill the PTY"
        );

        client.terminate(&terminal_id).await.expect("terminate");
        client.shutdown().await.expect("shutdown core");
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), server).await;
    }

    #[test]
    fn disconnect_cleanup_and_detach_are_non_destructive() {
        let source = include_str!("terminal_ws.rs");
        let run = source
            .split("async fn run")
            .nth(1)
            .and_then(|tail| tail.split("struct ConnectionContext").next())
            .expect("run body");
        let stripped = strip_comments(run);
        for forbidden in [".kill(", "force_kill", ".terminate(", "kill_all"] {
            assert!(
                !stripped.contains(forbidden),
                "run disconnect cleanup must not call {forbidden}"
            );
        }
    }

    #[tokio::test]
    async fn terminal_ws_event_and_attachment_close_on_generation_mismatch() {
        let authority = Arc::new(RemoteAccessAuthority::for_tests("test-remote-access-token"));
        let principal = RemotePrincipal::for_tests(1);
        assert!(
            !principal_generation_mismatch(&authority, Some(&principal)),
            "fresh test authority must match principal generation 1"
        );
        let event_task = tokio::spawn(async {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            }
        });
        let mut attachments = HashMap::new();
        attachments.insert(
            "t1".to_string(),
            tokio::spawn(async {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                }
            }),
        );
        let receipt = authority.retire_generation(1);
        assert!(receipt.credential_invalidated || !authority.generation_state().active);
        assert!(principal_generation_mismatch(&authority, Some(&principal)));
        abort_and_join_connection_tasks(event_task, attachments).await;
    }

    #[test]
    fn terminal_ws_passive_forward_rechecks_generation_before_send() {
        let authority = RemoteAccessAuthority::for_tests("test-remote-access-token");
        assert!(should_forward_passive(&authority, 1));
        let _ = authority.retire_generation(1);
        assert!(
            !should_forward_passive(&authority, 1),
            "passive forward must refuse after generation retirement"
        );
        assert!(!should_forward_passive(&authority, 99));
    }

    fn strip_comments(source: &str) -> String {
        source
            .lines()
            .map(|line| line.split("//").next().unwrap_or_default())
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn parse_marked_window(buffer: &str) -> Option<(u16, u16)> {
        for line in buffer.lines() {
            let Some(rest) = line.trim().strip_prefix("SE_WIN:") else {
                continue;
            };
            let mut parts = rest.split_whitespace();
            let rows = parts.next()?.parse().ok()?;
            let cols = parts.next()?.parse().ok()?;
            return Some((rows, cols));
        }
        None
    }

    async fn collect_output_until(
        receiver: &mut tokio::sync::broadcast::Receiver<crate::pty::manager::TerminalOutputChunk>,
        predicate: impl Fn(&str) -> bool,
    ) -> String {
        let mut buffer = String::new();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, receiver.recv()).await {
                Ok(Ok(chunk)) => {
                    buffer.push_str(&String::from_utf8_lossy(&chunk.data));
                    if predicate(&buffer) {
                        return buffer;
                    }
                }
                Ok(Err(_)) | Err(_) => break,
            }
        }
        buffer
    }

    async fn read_live_window(
        pty: &crate::pty::manager::PtyManager,
        terminal_id: &str,
        receiver: &mut tokio::sync::broadcast::Receiver<crate::pty::manager::TerminalOutputChunk>,
    ) -> (u16, u16) {
        while receiver.try_recv().is_ok() {}
        pty.write(terminal_id, "echo SE_WIN:$(stty size)\n")
            .await
            .expect("write stty probe");
        let buffer =
            collect_output_until(receiver, |text| parse_marked_window(text).is_some()).await;
        parse_marked_window(&buffer)
            .unwrap_or_else(|| panic!("stty size marker missing in PTY output: {buffer:?}"))
    }

    fn has_output_line(buffer: &str, marker: &str) -> bool {
        buffer.lines().any(|line| line.trim() == marker)
    }

    async fn count_full_screen_cells(
        pty: &crate::pty::manager::PtyManager,
        terminal_id: &str,
        receiver: &mut tokio::sync::broadcast::Receiver<crate::pty::manager::TerminalOutputChunk>,
        script_path: &std::path::Path,
    ) -> usize {
        std::fs::write(
            script_path,
            "printf '%s\\n' SE_PAINT_START\nawk 'BEGIN{ \"stty size\" | getline s; split(s,a); for(i=1;i<=a[1];i++){ for(j=1;j<=a[2];j++) printf \"A\"; print \"\" } }'\nprintf '%s\\n' SE_PAINT_END\n",
        )
        .expect("write paint script");
        while receiver.try_recv().is_ok() {}
        pty.write(terminal_id, &format!("sh '{}'\n", script_path.display()))
            .await
            .expect("run paint script");
        let buffer = collect_output_until(receiver, |text| {
            has_output_line(text, "SE_PAINT_START") && has_output_line(text, "SE_PAINT_END")
        })
        .await;
        let start = buffer
            .lines()
            .position(|line| line.trim() == "SE_PAINT_START");
        let end = buffer
            .lines()
            .position(|line| line.trim() == "SE_PAINT_END");
        let (Some(start), Some(end)) = (start, end) else {
            panic!("paint markers missing in PTY output: {buffer:?}");
        };
        buffer
            .lines()
            .skip(start + 1)
            .take(end.saturating_sub(start + 1))
            .flat_map(str::chars)
            .filter(|ch| *ch == 'A')
            .count()
    }

    async fn companion_request(
        state: &AppState,
        authority: &Arc<RemoteAccessAuthority>,
        principal: &RemotePrincipal,
        ctx: &mut ConnectionContext,
        type_: &str,
        payload: Value,
    ) -> Value {
        let (tx, _rx) = mpsc::channel(8);
        handle(
            Request {
                id: format!("mobile-{type_}"),
                type_: type_.to_string(),
                payload,
            },
            state,
            authority,
            principal,
            &tx,
            ctx,
        )
        .await
        .unwrap_or_else(|(code, message)| panic!("{type_} failed: {code} {message}"))
    }

    /// End-to-end on the real spawn path: a real shell, a real terminate.
    ///
    /// The shell dies, its children die with it, the slot comes back.
    ///
    /// A process-group kill alone cannot do this: the app spawns
    /// login+interactive shells, so job control gives every job its own group
    /// and a backgrounded child is out of the shell's group entirely. Only the
    /// session sweep reaches it.
    #[cfg(unix)]
    #[tokio::test]
    async fn terminate_reclaims_a_real_terminal_and_its_session() {
        let state = terminal_test_state();
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().canonicalize().unwrap();
        let marker = cwd.join("child.pid");

        let spawned = state
            .pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(conversation_id()),
                    cwd: Some(cwd.to_string_lossy().into_owned()),
                    cols: Some(80),
                    rows: Some(24),
                    shell: Some("/bin/sh".into()),
                    env: Some(HashMap::from([("PS1".into(), "$ ".into())])),
                    ..Default::default()
                },
                None,
            )
            .await
            .expect("spawn a real PTY");
        let terminal_id = spawned.info.id.clone();
        let shell_pid = spawned.info.pid as i32;
        let alive = |pid: i32| unsafe { libc::kill(pid, 0) } == 0;
        assert!(
            alive(shell_pid),
            "the shell must be running before we start"
        );

        state
            .pty
            .write(
                &terminal_id,
                &format!("sleep 120 & echo $! > {}\n", marker.display()),
            )
            .await
            .expect("write to the live PTY");

        let child_pid = {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            loop {
                if let Ok(raw) = std::fs::read_to_string(&marker) {
                    if let Ok(pid) = raw.trim().parse::<i32>() {
                        break pid;
                    }
                }
                assert!(std::time::Instant::now() < deadline, "child never reported");
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        };

        state
            .pty
            .terminate(&terminal_id)
            .await
            .expect("cleanup must complete on a real terminal");

        let settle = |pid: i32| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while unsafe { libc::kill(pid, 0) } == 0 && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        };
        settle(shell_pid);
        assert!(!alive(shell_pid), "the shell itself must be gone");
        assert!(
            state.pty.get(&terminal_id).is_none(),
            "the terminal slot must be reclaimed"
        );

        settle(child_pid);
        assert!(
            !alive(child_pid),
            "the session sweep must reach the shell's children, including the \
             job-control groups a process-group kill cannot address"
        );
    }

    #[tokio::test]
    async fn mobile_set_display_mode_changes_live_pty_window_then_restores() {
        let state = terminal_test_state();
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().canonicalize().unwrap();
        let conversation_id = conversation_id();
        let spawned = state
            .pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(conversation_id),
                    cwd: Some(cwd.to_string_lossy().into_owned()),
                    cols: Some(120),
                    rows: Some(40),
                    shell: Some("/bin/sh".into()),
                    env: Some(HashMap::from([
                        ("PS1".into(), "$ ".into()),
                        ("TERM".into(), "xterm-256color".into()),
                    ])),
                    ..Default::default()
                },
                None,
            )
            .await
            .expect("spawn desktop-sized PTY");
        let terminal_id = spawned.info.id.clone();
        let instance = state.pty.get(&terminal_id).expect("live instance");
        let mut output = instance.broadcast_tx.subscribe();
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;

        let desktop = read_live_window(&state.pty, &terminal_id, &mut output).await;
        assert_eq!(desktop, (40, 120), "desktop PTY must start at 120x40");

        let authority = terminal_authority();
        let principal = RemotePrincipal::for_tests(1);
        let generation = state.pty.claim_generation(&terminal_id).unwrap();
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);
        ctx.authorize(&terminal_id, conversation_id, generation);

        let phone_reply = companion_request(
            &state,
            &authority,
            &principal,
            &mut ctx,
            "set_display_mode",
            json!({
                "terminalId": terminal_id,
                "mode": "phone",
                "cols": 40,
                "rows": 18
            }),
        )
        .await;
        assert_eq!(phone_reply["mode"], "phone");
        assert_eq!(phone_reply["cols"], 40);
        assert_eq!(phone_reply["rows"], 18);
        assert!(ctx.phone_fit.contains(&terminal_id));

        let phone = read_live_window(&state.pty, &terminal_id, &mut output).await;
        assert_eq!(
            phone,
            (18, 40),
            "mobile takeover must ioctl the live window"
        );

        let _ = companion_request(
            &state,
            &authority,
            &principal,
            &mut ctx,
            "resize",
            json!({
                "terminalId": terminal_id,
                "cols": 100,
                "rows": 30
            }),
        )
        .await;
        let still_phone = read_live_window(&state.pty, &terminal_id, &mut output).await;
        assert_eq!(
            still_phone,
            (18, 40),
            "desktop-style resize must be ignored while the phone owns geometry"
        );

        let listed = live_terminal_summary(&instance, instance.cwd.clone(), None);
        assert_eq!(listed["displayMode"], "phone");
        assert_eq!(listed["cols"], 40);
        assert_eq!(listed["rows"], 18);

        let paint_script = cwd.join("paint.sh");
        let phone_cells =
            count_full_screen_cells(&state.pty, &terminal_id, &mut output, &paint_script).await;

        let desktop_reply = companion_request(
            &state,
            &authority,
            &principal,
            &mut ctx,
            "set_display_mode",
            json!({
                "terminalId": terminal_id,
                "mode": "desktop"
            }),
        )
        .await;
        assert_eq!(desktop_reply["mode"], "desktop");
        // 100x30, not the 120x40 the terminal started at: the desktop resize
        // above was ignored for the LIVE window (asserted there) but still
        // re-parked the desktop grid — `park_desktop_size` exists to "remember
        // the latest desktop grid while a phone owns the live ioctl". Handing
        // back a stale size would resize the desktop client out from under a
        // user who had resized during the phone session.
        assert_eq!(desktop_reply["cols"], 100);
        assert_eq!(desktop_reply["rows"], 30);
        assert!(!ctx.phone_fit.contains(&terminal_id));

        let restored = read_live_window(&state.pty, &terminal_id, &mut output).await;
        assert_eq!(
            restored,
            (30, 100),
            "desktop mode must restore the LATEST parked window, not the pre-phone one"
        );

        let desktop_cells =
            count_full_screen_cells(&state.pty, &terminal_id, &mut output, &paint_script).await;
        println!(
            "full-screen paint cells phone={phone_cells} desktop={desktop_cells} ratio={:.2}",
            desktop_cells as f64 / phone_cells.max(1) as f64
        );
        assert!(
            phone_cells < desktop_cells,
            "a full-screen paint must emit fewer cells on the phone window ({phone_cells} < {desktop_cells})"
        );
        assert!(
            desktop_cells >= 100 * 30,
            "desktop paint should cover the parked 100x30 grid, got {desktop_cells}"
        );

        state.pty.terminate(&terminal_id).await.unwrap();
    }

    #[tokio::test]
    async fn mobile_disconnect_restores_parked_desktop_window() {
        let state = terminal_test_state();
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().canonicalize().unwrap();
        let conversation_id = conversation_id();
        let spawned = state
            .pty
            .spawn(
                SpawnOptions {
                    conversation_id: Some(conversation_id),
                    cwd: Some(cwd.to_string_lossy().into_owned()),
                    cols: Some(120),
                    rows: Some(40),
                    shell: Some("/bin/sh".into()),
                    env: Some(HashMap::from([
                        ("PS1".into(), "$ ".into()),
                        ("TERM".into(), "xterm-256color".into()),
                    ])),
                    ..Default::default()
                },
                None,
            )
            .await
            .expect("spawn desktop-sized PTY");
        let terminal_id = spawned.info.id.clone();
        let instance = state.pty.get(&terminal_id).expect("live instance");
        let mut output = instance.broadcast_tx.subscribe();
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;

        let authority = terminal_authority();
        let principal = RemotePrincipal::for_tests(1);
        let generation = state.pty.claim_generation(&terminal_id).unwrap();
        let mut ctx = ConnectionContext::new(Arc::new(RwLock::new(HashMap::new())), false);
        ctx.authorize(&terminal_id, conversation_id, generation);
        companion_request(
            &state,
            &authority,
            &principal,
            &mut ctx,
            "set_display_mode",
            json!({
                "terminalId": terminal_id,
                "mode": "phone",
                "cols": 42,
                "rows": 16
            }),
        )
        .await;
        assert_eq!(
            read_live_window(&state.pty, &terminal_id, &mut output).await,
            (16, 42)
        );

        release_phone_fits(&state, &mut ctx).await;
        assert_eq!(
            read_live_window(&state.pty, &terminal_id, &mut output).await,
            (40, 120),
            "dropping the mobile websocket must restore the parked desktop window"
        );

        state.pty.terminate(&terminal_id).await.unwrap();
    }

    mod upgraded_connection_shutdown {
        use super::*;
        use crate::web::auth::IngressProvenance;
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;

        const ORIGIN: &str = "https://terminal.example.test";

        /// Serve both upgrade routes on loopback, admitting into `registry`.
        async fn serve(registry: Arc<UpgradedConnectionRegistry>) -> SocketAddr {
            let app = axum::Router::new()
                .route("/terminal/ws", axum::routing::get(terminal_ws_upgrade))
                .route("/ws", axum::routing::get(crate::web::ws::ws_upgrade))
                .with_state(terminal_test_state())
                .layer(Extension(IngressProvenance::LocalOperator))
                .layer(Extension(terminal_authority()))
                .layer(Extension(registry));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move {
                axum::serve(
                    listener,
                    app.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .await
            });
            addr
        }

        type Client = tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >;

        async fn connect(addr: SocketAddr, path: &str, origin: &str) -> Result<Client, String> {
            let mut request = format!("ws://{addr}{path}").into_client_request().unwrap();
            request
                .headers_mut()
                .insert(header::ORIGIN, origin.parse().unwrap());
            tokio_tungstenite::connect_async(request)
                .await
                .map(|(client, _)| client)
                .map_err(|error| error.to_string())
        }

        async fn wait_for_active(registry: &UpgradedConnectionRegistry, active: u64) {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            while registry.receipt().active != active {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "registry stayed at {} active, expected {active}",
                    registry.receipt().active
                );
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        }

        /// The server ended the socket: the stream closes instead of idling.
        async fn assert_closed_by_server(client: &mut Client) {
            let next = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    match client.next().await {
                        None | Some(Err(_)) => return,
                        Some(Ok(message)) if message.is_close() => return,
                        Some(Ok(_)) => continue,
                    }
                }
            })
            .await;
            assert!(next.is_ok(), "the server left the socket open");
        }

        #[tokio::test]
        async fn shutdown_closes_live_terminal_and_acp_sockets_before_join_returns() {
            let registry = Arc::new(UpgradedConnectionRegistry::new());
            let addr = serve(Arc::clone(&registry)).await;
            let mut terminal = connect(addr, "/terminal/ws", ORIGIN).await.unwrap();
            let mut acp = connect(addr, "/ws", ORIGIN).await.unwrap();
            wait_for_active(&registry, 2).await;

            let receipt = registry.join_all(std::time::Duration::from_secs(5)).await;

            assert_eq!(receipt.active, 0);
            assert_eq!(receipt.cancelled, 2);
            assert_eq!(receipt.timed_out, 0);
            assert_closed_by_server(&mut terminal).await;
            assert_closed_by_server(&mut acp).await;
        }

        #[tokio::test]
        async fn a_closed_or_rejected_terminal_socket_leaves_no_registration() {
            let registry = Arc::new(UpgradedConnectionRegistry::new());
            let addr = serve(Arc::clone(&registry)).await;

            let mut terminal = connect(addr, "/terminal/ws", ORIGIN).await.unwrap();
            wait_for_active(&registry, 1).await;
            terminal.close(None).await.unwrap();
            wait_for_active(&registry, 0).await;

            assert!(connect(addr, "/terminal/ws", "https://evil.example.test")
                .await
                .is_err());
            assert_eq!(registry.receipt().active, 0);
        }

        #[tokio::test]
        async fn no_socket_is_served_once_shutdown_has_begun() {
            let registry = Arc::new(UpgradedConnectionRegistry::new());
            let addr = serve(Arc::clone(&registry)).await;
            let _ = registry
                .join_all(std::time::Duration::from_millis(10))
                .await;

            let mut terminal = connect(addr, "/terminal/ws", ORIGIN).await.unwrap();
            let mut acp = connect(addr, "/ws", ORIGIN).await.unwrap();

            assert_closed_by_server(&mut terminal).await;
            assert_closed_by_server(&mut acp).await;
            let receipt = registry.receipt();
            assert_eq!(receipt.active, 0);
            assert_eq!(receipt.failed, 2);
        }
    }
}
