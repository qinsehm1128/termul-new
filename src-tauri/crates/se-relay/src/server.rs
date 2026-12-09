//! The relay server: QUIC host registration, client stream/datagram forwarding,
//! and a TCP/HTTP fallback listener bound to the same port.
//!
//! Wire summary (all framing below is defined by [`se_transport`]):
//!
//! * Host registration rides on an `se-relay/1` bidi stream whose first bytes
//!   are the 3-byte channel header [`ChannelKind::RelayRegister`], followed by
//!   a [`Frame::Text`] JSON `{"type":"register","secret":...,"hostId":...}`.
//! * Each client bidi stream is replayed to the host on a fresh host bidi
//!   stream prefixed with `[0x53,0x01,0x11]` + the client id (u64 big-endian).
//! * Client datagrams are wrapped with the relay envelope (`0x12`) and un-wrapped
//!   on the way back, so the host sees the client id and client sees the host's
//!   raw datagram.
//! * TCP connections are either answered directly (`GET /relay-status`) or
//!   tunneled over a host bidi stream prefixed with `[0x53,0x01,0x12]`.

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use quinn::{Connection, Endpoint, RecvStream, SendStream, VarInt};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Mutex, RwLock};
use tracing::{debug, info, warn};

use se_transport::{
    channel_header_bytes, decode_relay_datagram, encode_desktop_keyframe_uni, encode_frame,
    encode_relay_datagram, load_or_generate_identity, read_channel_header, read_frame_for,
    read_relay_desktop_keyframe_uni, write_frame, CertIdentity, ChannelKind,
    ControlClientDatagramLimit, ControlClientHello, ControlClientHelloOk, ControlPunchCandidates,
    Frame, FrameType, NatKind, ObservedEndpoint, TransportCandidate, ALPN_SE_RELAY, ALPN_SE_WIRE,
    APP_ERR_AUTH_FAILED, APP_ERR_GOING_AWAY,
};

use crate::config::{ConfigError, RelayConfig};

/// How long the TCP listener waits for a client's first bytes.
const INITIAL_READ_TIMEOUT: Duration = Duration::from_secs(5);

/// Upper bound on the bytes sniffed from a TCP connection before deciding
/// whether it is a `GET /relay-status` probe or a tunneled request.
const INITIAL_READ_LIMIT: usize = 4096;

/// Grace given to deliver `register_err` before closing an unauthorized host.
/// Closing immediately can discard the just-queued frame; this keeps the
/// connection alive long enough for the peer to read the error.
const AUTH_FAIL_CLOSE_GRACE: Duration = Duration::from_millis(500);

/// The relay's own version, reported in `register_ok` and `/relay-status`.
const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Errors surfaced when starting the relay.
#[derive(Debug, thiserror::Error)]
pub enum RelayError {
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error("identity error: {0}")]
    Identity(#[from] se_transport::IdentityError),
    #[error("quic error: {0}")]
    Quic(#[from] se_transport::QuicError),
    #[error("io error: {0}")]
    Io(#[from] io::Error),
}

/// One live host registration.
#[derive(Clone)]
struct HostConnection {
    conn: Connection,
    /// Monotonic generation; a replaced host must not clear a newer one.
    generation: u64,
    host_id: String,
    /// Candidate addresses the host advertised (LAN/Tailnet/P2P/Relay).
    candidates: Vec<TransportCandidate>,
    /// Public endpoint the relay observed for the host's QUIC connection.
    observed_addr: Option<String>,
    /// Host-reported NAT classification (`cone` / `symmetric` / `unknown`).
    nat: String,
    /// Relay-initiated JSON (e.g. `punch_candidates`) forwarded to the host
    /// over its register control stream by `host_ping_loop`.
    signal_tx: mpsc::Sender<serde_json::Value>,
}

/// Tracked forwarding task for one in-flight IDR keyframe uni-stream.
struct KeyframeTask {
    seq: u32,
    abort: tokio::task::AbortHandle,
}

/// Shared, lock-protected relay state.
struct RelayState {
    relay_secret: String,
    spki_sha256: String,
    quic_port: u16,
    host: RwLock<Option<HostConnection>>,
    host_generation: Mutex<u64>,
    clients: RwLock<HashMap<u64, Connection>>,
    next_client_id: Mutex<u64>,
    /// Latest in-flight IDR forwarding task per client. A newer IDR aborts the
    /// older task so a slow keyframe can never delay the newest one.
    keyframe_tasks: Mutex<HashMap<u64, KeyframeTask>>,
}

impl RelayState {
    /// Install `conn` as the active host, replacing (and closing) any prior one.
    async fn install_host(
        &self,
        conn: &Connection,
        host_id: &str,
        candidates: Vec<TransportCandidate>,
        observed_addr: Option<String>,
        nat: String,
        signal_tx: mpsc::Sender<serde_json::Value>,
    ) -> u64 {
        let generation = {
            let mut generation = self.host_generation.lock().await;
            *generation += 1;
            *generation
        };
        let mut guard = self.host.write().await;
        if let Some(previous) = guard.take() {
            warn!(
                old_generation = previous.generation,
                host_id = %previous.host_id,
                "relay: replacing previous host"
            );
            previous.conn.close(
                VarInt::from_u32(APP_ERR_GOING_AWAY),
                b"replaced by newer host",
            );
        }
        *guard = Some(HostConnection {
            conn: conn.clone(),
            generation,
            host_id: host_id.to_string(),
            candidates,
            observed_addr,
            nat,
            signal_tx,
        });
        generation
    }

    /// Clear the host slot only if it still belongs to `generation`.
    async fn clear_host_if_generation(&self, generation: u64) {
        let mut guard = self.host.write().await;
        let matches = guard
            .as_ref()
            .is_some_and(|host| host.generation == generation);
        if matches {
            guard.take();
        }
    }

    async fn current_host(&self) -> Option<HostConnection> {
        self.host.read().await.clone()
    }

    async fn add_client(&self, client_id: u64, conn: Connection) {
        self.clients.write().await.insert(client_id, conn);
    }

    async fn remove_client(&self, client_id: u64) {
        self.clients.write().await.remove(&client_id);
    }

    async fn client(&self, client_id: u64) -> Option<Connection> {
        self.clients.read().await.get(&client_id).cloned()
    }

    /// Begin forwarding a newer IDR for `client_id`.
    ///
    /// Aborts the in-flight keyframe task when `seq` is newer and returns
    /// `true`; an out-of-order older keyframe returns `false` and must be
    /// dropped by the caller without touching the wire.
    async fn begin_keyframe(&self, client_id: u64, seq: u32) -> bool {
        let previous = {
            let mut guard = self.keyframe_tasks.lock().await;
            match guard.get(&client_id) {
                Some(existing) if !seq_is_newer(seq, existing.seq) => return false,
                Some(_) => guard.remove(&client_id),
                None => None,
            }
        };
        if let Some(previous) = previous {
            previous.abort.abort();
            debug!(
                client_id,
                seq,
                previous_seq = previous.seq,
                "relay: newer IDR superseded in-flight keyframe stream"
            );
        }
        true
    }

    /// Record the forwarding task for `seq`, aborting it when a newer task
    /// won the race between spawning and registration.
    async fn install_keyframe(&self, client_id: u64, seq: u32, abort: tokio::task::AbortHandle) {
        let mut guard = self.keyframe_tasks.lock().await;
        match guard.get(&client_id) {
            Some(existing) if seq_is_newer(existing.seq, seq) => abort.abort(),
            _ => {
                guard.insert(client_id, KeyframeTask { seq, abort });
            }
        }
    }

    /// Remove the task entry after it finishes, but only when it is still the
    /// recorded one (a newer IDR may already have replaced it).
    async fn finish_keyframe(&self, client_id: u64, seq: u32) {
        let mut guard = self.keyframe_tasks.lock().await;
        if guard.get(&client_id).is_some_and(|task| task.seq == seq) {
            guard.remove(&client_id);
        }
    }

    /// Drop and abort every keyframe task for `client_id` (client gone).
    async fn clear_keyframes(&self, client_id: u64) {
        let previous = self.keyframe_tasks.lock().await.remove(&client_id);
        if let Some(previous) = previous {
            previous.abort.abort();
        }
    }
}

/// Map each `se-wire/1` / `se-relay/1` channel kind to its Quinn stream
/// priority (`i32`; higher values are scheduled first).
///
/// Control heartbeats and page/API HTTP-RPC must never queue behind a 4 Mbps
/// reliable desktop video stream; interactive ACP/Terminal channels sit in the
/// middle; desktop video (both reliable bidi and IDR uni-streams) stays at the
/// lowest priority (`0`).
pub(crate) const fn channel_stream_priority(kind: ChannelKind) -> i32 {
    match kind {
        ChannelKind::Control | ChannelKind::HttpRpc => 20,
        ChannelKind::Acp | ChannelKind::Terminal => 10,
        ChannelKind::Desktop
        | ChannelKind::DesktopKeyframeUni
        | ChannelKind::RelayDesktopKeyframeUni => 0,
        ChannelKind::RelayTcpStream
        | ChannelKind::RelayRegister
        | ChannelKind::RelayClientStream => 15,
    }
}

/// Serial-number comparison for wrapping `u32` sequence numbers.
fn seq_is_newer(candidate: u32, current: u32) -> bool {
    candidate != current && candidate.wrapping_sub(current) < u32::MAX / 2
}

/// A running relay: the bound address, the pinned SPKI, and the tasks to stop.
pub struct RunningRelay {
    /// The actual bound address (concrete even when a `:0` port was requested).
    pub addr: SocketAddr,
    /// The QUIC/UDP port, identical to the TCP port.
    pub quic_port: u16,
    /// Hex SHA-256 of the certificate's SubjectPublicKeyInfo (the client pin).
    pub spki_sha256: String,
    endpoint: Endpoint,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    closed: bool,
}

impl RunningRelay {
    /// Stop accepting new connections and close every live QUIC connection.
    pub fn shutdown(mut self) {
        self.close();
    }

    fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.endpoint
            .close(VarInt::from_u32(APP_ERR_GOING_AWAY), b"relay shutting down");
        for task in self.tasks.drain(..) {
            task.abort();
        }
    }
}

impl Drop for RunningRelay {
    fn drop(&mut self) {
        self.close();
    }
}

/// Marker type exposing the relay entrypoint.
pub struct RelayServer;

impl RelayServer {
    /// Start the relay with `config`.
    pub async fn start(config: RelayConfig) -> Result<RunningRelay, RelayError> {
        start(config).await
    }
}

/// Load (or generate) the relay's TLS identity from `config.cert_dir`.
pub fn load_identity(config: &RelayConfig) -> Result<CertIdentity, RelayError> {
    Ok(load_or_generate_identity(
        &config.cert_dir,
        &config.san_names,
    )?)
}

/// Load/generate the identity, persist `spki.txt`, and return the SPKI hex.
///
/// Used by both `start` and `--print-spki`.
pub fn persist_spki(config: &RelayConfig) -> Result<String, RelayError> {
    let identity = load_identity(config)?;
    let spki = identity.spki_sha256.clone();
    let path = config.cert_dir.join("spki.txt");
    std::fs::write(&path, format!("{spki}\n"))?;
    Ok(spki)
}

/// Start the relay: bind TCP first (so `:0` yields a concrete port), bind the
/// QUIC/UDP endpoint on the exact same port, then spawn both accept loops.
pub async fn start(config: RelayConfig) -> Result<RunningRelay, RelayError> {
    let identity = load_identity(&config)?;
    let spki_sha256 = identity.spki_sha256.clone();
    let spki_path = config.cert_dir.join("spki.txt");
    std::fs::write(&spki_path, format!("{spki_sha256}\n"))?;

    // Bind TCP before UDP so a `:0` request lets us learn the OS-assigned port
    // and then reuse it for QUIC. The two protocols never collide on a port.
    let tcp_listener = TcpListener::bind(config.listen_addr).await?;
    let addr = tcp_listener.local_addr()?;
    let quic_port = addr.port();

    let endpoint = se_transport::bind_server(addr, &identity, &[ALPN_SE_RELAY, ALPN_SE_WIRE])?;
    let observe_port = config.observe_port;

    let state = Arc::new(RelayState {
        relay_secret: config.relay_secret,
        spki_sha256: spki_sha256.clone(),
        quic_port,
        host: RwLock::new(None),
        host_generation: Mutex::new(0),
        clients: RwLock::new(HashMap::new()),
        next_client_id: Mutex::new(1),
        keyframe_tasks: Mutex::new(HashMap::new()),
    });

    let mut tasks = vec![
        tokio::spawn(quic_accept_loop(state.clone(), endpoint.clone())),
        tokio::spawn(tcp_accept_loop(state, tcp_listener)),
    ];
    // Optional secondary observer used for two-port symmetric-NAT detection.
    // Failure to bind is non-fatal: the primary QUIC observation still works.
    if let Some(observe_port) = observe_port {
        let observe_addr = SocketAddr::new(addr.ip(), observe_port);
        match tokio::net::UdpSocket::bind(observe_addr).await {
            Ok(socket) => {
                info!(%observe_addr, "se-relay STUN-style observer listening (UDP)");
                tasks.push(tokio::spawn(stun_observe_loop(socket)));
            }
            Err(error) => {
                warn!(%observe_addr, %error, "se-relay: could not bind observe_port; continuing without it");
            }
        }
    }

    info!(
        addr = %addr,
        quic_port,
        spki = %spki_sha256,
        "se-relay listening (QUIC + TCP)"
    );

    Ok(RunningRelay {
        addr,
        quic_port,
        spki_sha256,
        endpoint,
        tasks,
        closed: false,
    })
}

/// Negotiated ALPN for a completed connection, if the handshake exposed it.
fn negotiated_alpn(conn: &Connection) -> Option<Vec<u8>> {
    let data = conn.handshake_data()?;
    let data = data
        .downcast::<quinn::crypto::rustls::HandshakeData>()
        .ok()?;
    data.protocol.clone()
}

/// Stateless STUN-style observer: echo `[0x53,0x54,0x55,0x4E][addr_utf8]`.
///
/// A peer probes this secondary port from a second local socket; comparing the
/// returned public port against the port the main QUIC observation reported
/// reveals whether its NAT is endpoint-independent (cone) or symmetric.
fn stun_magic() -> [u8; 4] {
    [0x53, 0x54, 0x55, 0x4E]
}

async fn stun_observe_loop(socket: tokio::net::UdpSocket) {
    let mut buf = [0u8; 512];
    loop {
        match socket.recv_from(&mut buf).await {
            Ok((_len, peer)) => {
                let mut reply = Vec::with_capacity(4 + 32);
                reply.extend_from_slice(&stun_magic());
                reply.extend_from_slice(peer.to_string().as_bytes());
                if let Err(error) = socket.send_to(&reply, peer).await {
                    debug!(%peer, %error, "relay: STUN observer send failed");
                }
            }
            Err(error) => {
                debug!(%error, "relay: STUN observer receive failed");
                return;
            }
        }
    }
}

/// Accept QUIC connections forever, dispatching by negotiated ALPN.
async fn quic_accept_loop(state: Arc<RelayState>, endpoint: Endpoint) {
    while let Some(incoming) = endpoint.accept().await {
        let state = state.clone();
        tokio::spawn(async move {
            let conn = match incoming.await {
                Ok(conn) => conn,
                Err(error) => {
                    debug!(%error, "relay: QUIC handshake failed");
                    return;
                }
            };
            match negotiated_alpn(&conn).as_deref() {
                Some(ALPN_SE_RELAY) => handle_host(state, conn).await,
                _ => handle_client(state, conn).await,
            }
        });
    }
}

/// Constant-time secret comparison.
fn secret_matches(provided: &str, expected: &str) -> bool {
    bool::from(provided.as_bytes().ct_eq(expected.as_bytes()))
}

#[derive(Debug, Deserialize)]
struct RegisterRequest {
    #[serde(rename = "type", default)]
    msg_type: String,
    #[serde(default)]
    secret: String,
    #[serde(default, rename = "hostId")]
    host_id: String,
    #[serde(default)]
    version: String,
    /// Candidate addresses the host advertises (additive; older hosts omit it).
    #[serde(default)]
    candidates: Vec<TransportCandidate>,
    /// Host-reported NAT classification (additive; older hosts omit it).
    #[serde(default)]
    nat: Option<String>,
}

#[derive(Debug, Serialize)]
struct RegisterOk<'a> {
    #[serde(rename = "type")]
    msg_type: &'a str,
    #[serde(rename = "relayVersion")]
    relay_version: &'a str,
    #[serde(rename = "spkiSha256")]
    spki_sha256: &'a str,
    /// Public endpoints the relay observed for this host (built-in STUN).
    observed: Vec<ObservedEndpoint>,
}

#[derive(Debug, Serialize)]
struct RegisterErr<'a> {
    #[serde(rename = "type")]
    msg_type: &'a str,
    code: &'a str,
    message: &'a str,
}

#[derive(Debug, Serialize)]
struct StatusBody<'a> {
    ok: bool,
    version: &'a str,
    #[serde(rename = "spkiSha256")]
    spki_sha256: &'a str,
    #[serde(rename = "hostConnected")]
    host_connected: bool,
    #[serde(rename = "quicPort")]
    quic_port: u16,
}

/// Reply `register_err` + close with `APP_ERR_AUTH_FAILED`.
async fn reject_unauthorized(tx: &mut SendStream, conn: &Connection) {
    let err = RegisterErr {
        msg_type: "register_err",
        code: "UNAUTHORIZED",
        message: "invalid relay secret",
    };
    if let Ok(bytes) = serde_json::to_vec(&err) {
        let _ = write_frame(tx, &Frame::text(bytes)).await;
        let _ = tx.flush().await;
    }
    // Deliver the frame before tearing the connection down: closing immediately
    // can discard the just-queued stream data, so the peer would only observe
    // the close code. The spawned task holds a connection handle across the
    // grace so the implicit-close-on-last-handle path cannot fire first.
    let conn = conn.clone();
    tokio::spawn(async move {
        tokio::time::sleep(AUTH_FAIL_CLOSE_GRACE).await;
        conn.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"UNAUTHORIZED");
    });
}

/// Handle a `se-relay/1` host connection: register, then serve pings and datagrams.
async fn handle_host(state: Arc<RelayState>, conn: Connection) {
    let (mut tx, mut rx) = match conn.accept_bi().await {
        Ok(streams) => streams,
        Err(error) => {
            debug!(%error, "relay: host closed before registering");
            return;
        }
    };

    let kind = match read_channel_header(&mut rx).await {
        Ok(kind) => kind,
        Err(error) => {
            warn!(%error, "relay: invalid host registration header");
            conn.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"UNAUTHORIZED");
            return;
        }
    };
    if kind != ChannelKind::RelayRegister {
        warn!(?kind, "relay: host opened a non-register stream");
        conn.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"UNAUTHORIZED");
        return;
    }

    let frame = match read_frame_for(&mut rx, kind).await {
        Ok(frame) => frame,
        Err(error) => {
            warn!(%error, "relay: host register frame read failed");
            conn.close(VarInt::from_u32(APP_ERR_AUTH_FAILED), b"UNAUTHORIZED");
            return;
        }
    };
    let request: RegisterRequest = match frame.as_json() {
        Some(request) => request,
        None => {
            warn!("relay: host register payload is not valid JSON");
            reject_unauthorized(&mut tx, &conn).await;
            return;
        }
    };
    if request.msg_type != "register" || !secret_matches(&request.secret, &state.relay_secret) {
        reject_unauthorized(&mut tx, &conn).await;
        return;
    }

    // Built-in STUN: the relay always knows the host's public endpoint from
    // the QUIC connection's remote address — no external STUN needed.
    let observed_addr = conn.remote_address().to_string();
    let host_nat = request.nat.clone().unwrap_or_else(|| "unknown".to_string());
    // Relay-initiated JSON (punch_candidates) is queued here and forwarded to
    // the host over its register control stream by `host_ping_loop`.
    let (signal_tx, signal_rx) = mpsc::channel::<serde_json::Value>(16);

    let generation = state
        .install_host(
            &conn,
            &request.host_id,
            request.candidates.clone(),
            Some(observed_addr.clone()),
            host_nat,
            signal_tx,
        )
        .await;
    let ok = RegisterOk {
        msg_type: "register_ok",
        relay_version: VERSION,
        spki_sha256: &state.spki_sha256,
        observed: vec![ObservedEndpoint::new("relay", observed_addr)],
    };
    match serde_json::to_vec(&ok) {
        Ok(bytes) => {
            if write_frame(&mut tx, &Frame::text(bytes)).await.is_err() {
                state.clear_host_if_generation(generation).await;
                return;
            }
            let _ = tx.flush().await;
        }
        Err(error) => {
            warn!(%error, "relay: failed to encode register_ok");
            state.clear_host_if_generation(generation).await;
            return;
        }
    }

    info!(host_id = %request.host_id, version = %request.version, "relay: host registered");
    let register_priority = channel_stream_priority(ChannelKind::Control);
    if let Err(error) = tx.set_priority(register_priority) {
        debug!(priority = register_priority, %error, "relay: failed setting host register stream priority");
    }

    let pings = tokio::spawn(host_ping_loop(tx, rx, kind, signal_rx));
    let datagrams = tokio::spawn(host_datagram_loop(state.clone(), conn.clone()));
    let keyframes = tokio::spawn(host_keyframe_uni_loop(state.clone(), conn.clone()));

    let closed = conn.closed().await;
    info!(%closed, "relay: host connection closed");

    pings.abort();
    datagrams.abort();
    keyframes.abort();
    state.clear_host_if_generation(generation).await;
    info!(host_id = %request.host_id, "relay: host disconnected");
}

/// Accept host-initiated unidirectional streams carrying IDR keyframes and
/// forward each one to the addressed client on a fresh client uni-stream.
///
/// Wire: host sends `[0x13][client_id][seq][len][payload]`; the relay opens
/// `client_conn.open_uni()` with priority 0 (video IDR is the lowest priority)
/// and writes the direct framing `[0x06][seq][len][payload]` before finishing
/// cleanly. A newer IDR for the same client aborts the previous in-flight
/// forwarding task, so a slow keyframe never delays its replacement.
async fn host_keyframe_uni_loop(state: Arc<RelayState>, conn: Connection) {
    loop {
        let recv = match conn.accept_uni().await {
            Ok(recv) => recv,
            Err(_) => return,
        };
        let state = state.clone();
        tokio::spawn(async move {
            let mut recv = recv;
            match read_relay_desktop_keyframe_uni(&mut recv).await {
                Ok((client_id, header, payload)) => {
                    let Some(client) = state.client(client_id).await else {
                        debug!(client_id, "relay: keyframe for unknown/closed client");
                        return;
                    };
                    if !state.begin_keyframe(client_id, header.seq).await {
                        debug!(
                            client_id,
                            seq = header.seq,
                            "relay: dropping out-of-order older IDR"
                        );
                        return;
                    }
                    let seq = header.seq;
                    let state_for_task = state.clone();
                    let task = tokio::spawn(async move {
                        forward_keyframe_to_client(client, seq, payload).await;
                        state_for_task.finish_keyframe(client_id, seq).await;
                    });
                    let abort = task.abort_handle();
                    // A tiny keyframe may already be done; do not leave a
                    // finished handle behind in the registry.
                    if !abort.is_finished() {
                        state.install_keyframe(client_id, seq, abort).await;
                    }
                }
                Err(error) => debug!(%error, "relay: invalid host keyframe uni-stream"),
            }
        });
    }
}

/// Forward one IDR payload to a client on a dedicated priority-0 uni-stream.
///
/// The stream is intentionally not awaited by the caller: a new IDR may abort
/// this task. Dropping a partially written `SendStream` finishes it, so the
/// client observes a short payload and discards the incomplete frame, which is
/// exactly the stale-cancellation semantics we need.
async fn forward_keyframe_to_client(client: Connection, seq: u32, payload: Bytes) {
    let mut send = match client.open_uni().await {
        Ok(send) => send,
        Err(error) => {
            debug!(%error, seq, "relay: could not open client keyframe uni-stream");
            return;
        }
    };
    // Video IDR is the lowest-priority traffic (0): control/RPC use 20,
    // TCP fallback uses 15, and ACP/terminal streams use 10.
    let keyframe_priority = channel_stream_priority(ChannelKind::DesktopKeyframeUni);
    if let Err(error) = send.set_priority(keyframe_priority) {
        debug!(%error, seq, priority = keyframe_priority, "relay: failed setting keyframe uni-stream priority");
    }
    let body = match encode_desktop_keyframe_uni(seq, &payload) {
        Ok(body) => body,
        Err(error) => {
            debug!(%error, seq, "relay: could not encode keyframe uni-stream");
            let _ = send.reset(VarInt::from_u32(0));
            return;
        }
    };
    if let Err(error) = send.write_all(&body).await {
        debug!(%error, seq, "relay: keyframe uni-stream write failed");
        let _ = send.reset(VarInt::from_u32(0));
        return;
    }
    if let Err(error) = send.finish() {
        debug!(%error, seq, "relay: keyframe uni-stream finish failed");
    }
}

/// Answer `Ping` frames on the host's register stream with `Pong`, and forward
/// relay-initiated JSON messages (e.g. `punch_candidates`) to the host.
async fn host_ping_loop(
    mut tx: SendStream,
    mut rx: RecvStream,
    kind: ChannelKind,
    mut signal_rx: mpsc::Receiver<serde_json::Value>,
) {
    loop {
        tokio::select! {
            frame = read_frame_for(&mut rx, kind) => match frame {
                Ok(frame) if frame.frame_type == FrameType::Ping => {
                    if let Some(nonce) = frame.ping_nonce() {
                        if write_frame(&mut tx, &Frame::pong(nonce)).await.is_err() {
                            return;
                        }
                        if tx.flush().await.is_err() {
                            return;
                        }
                    }
                }
                Ok(_) => {}
                Err(_) => return,
            },
            signal = signal_rx.recv() => match signal {
                Some(value) => {
                    let Ok(bytes) = serde_json::to_vec(&value) else { continue };
                    if write_frame(&mut tx, &Frame::text(bytes)).await.is_err() {
                        return;
                    }
                    if tx.flush().await.is_err() {
                        return;
                    }
                }
                // Every sender dropped (host connection torn down).
                None => return,
            },
        }
    }
}

/// Datagram forwarding counters, logged at most once per
/// [`DATAGRAM_STATS_INTERVAL`] so a congested hop is visible in the journal.
///
/// quinn's `send_datagram` silently evicts the *oldest* queued datagram when
/// the send buffer is full, so the relay used to drop video with no trace.
/// The relay now checks the remaining buffer first and drops the *new*
/// datagram instead (counting it), which keeps already-queued chunks of the
/// current frame intact.
#[derive(Default)]
struct DatagramForwardStats {
    forwarded: u64,
    dropped_full: u64,
    /// Larger than the receiving leg's `max_datagram_size` (sender mis-sized).
    too_large: u64,
    send_errors: u64,
    since: Option<std::time::Instant>,
}

const DATAGRAM_STATS_INTERVAL: Duration = Duration::from_secs(5);

impl DatagramForwardStats {
    fn note(&mut self, direction: &'static str, client_id: u64) {
        let now = std::time::Instant::now();
        let since = *self.since.get_or_insert(now);
        if now.duration_since(since) < DATAGRAM_STATS_INTERVAL {
            return;
        }
        if self.dropped_full > 0 || self.too_large > 0 || self.send_errors > 0 {
            warn!(
                direction,
                client_id,
                forwarded = self.forwarded,
                dropped_full = self.dropped_full,
                too_large = self.too_large,
                send_errors = self.send_errors,
                "relay: datagram forwarding dropped under congestion"
            );
        }
        *self = Self {
            since: Some(now),
            ..Self::default()
        };
    }
}

/// Forward one datagram without letting quinn evict older queued datagrams.
fn forward_datagram(conn: &Connection, payload: Bytes, stats: &mut DatagramForwardStats) {
    if conn.datagram_send_buffer_space() < payload.len() {
        stats.dropped_full += 1;
        return;
    }
    match conn.send_datagram(payload) {
        Ok(()) => stats.forwarded += 1,
        Err(quinn::SendDatagramError::TooLarge) => stats.too_large += 1,
        Err(error) => {
            stats.send_errors += 1;
            debug!(%error, "relay: datagram send failed");
        }
    }
}

/// How often the relay re-reads a client's datagram limit.
const CLIENT_DATAGRAM_LIMIT_POLL: Duration = Duration::from_millis(500);

/// Push `client_datagram_limit` to the host whenever the relay→client
/// `max_datagram_size` (PMTU discovery, black-hole fallback) or the host
/// registration changes, so the host sizes relayed desktop chunks to fit.
async fn client_datagram_limit_loop(state: Arc<RelayState>, conn: Connection, client_id: u64) {
    let mut last: Option<(u64, u32)> = None;
    let mut link = ClientLinkStats::default();
    let mut floor: Option<u32> = None;
    loop {
        link.note(&conn, client_id);
        let size = conservative_datagram_limit(&mut floor, current_client_datagram_limit(&conn));
        if let Some(host) = state.current_host().await {
            let changed = last != Some((host.generation, size));
            if changed && push_client_datagram_limit(&host, client_id, size) {
                if last.map(|(_, previous)| previous) != Some(size) {
                    info!(
                        client_id,
                        max_datagram_size = size,
                        "relay: client datagram limit"
                    );
                }
                last = Some((host.generation, size));
            }
        }
        tokio::select! {
            _ = conn.closed() => return,
            _ = tokio::time::sleep(CLIENT_DATAGRAM_LIMIT_POLL) => {}
        }
    }
}

/// How often the relay logs the relay→client QUIC path quality.
const CLIENT_LINK_STATS_INTERVAL: Duration = Duration::from_secs(5);

/// Per-interval relay→client path quality (loss, RTT, congestion window), so a
/// lossy or narrow phone leg is visible in the journal instead of guessed.
#[derive(Default)]
struct ClientLinkStats {
    since: Option<std::time::Instant>,
    sent_packets: u64,
    lost_packets: u64,
    sent_bytes: u64,
    congestion_events: u64,
}

impl ClientLinkStats {
    fn note(&mut self, conn: &Connection, client_id: u64) {
        let now = std::time::Instant::now();
        let stats = conn.stats();
        let Some(since) = self.since else {
            *self = Self::snapshot(now, &stats);
            return;
        };
        let elapsed = now.duration_since(since);
        if elapsed < CLIENT_LINK_STATS_INTERVAL {
            return;
        }
        let sent = stats.path.sent_packets.saturating_sub(self.sent_packets);
        let lost = stats.path.lost_packets.saturating_sub(self.lost_packets);
        let bytes = stats.udp_tx.bytes.saturating_sub(self.sent_bytes);
        let congestion = stats
            .path
            .congestion_events
            .saturating_sub(self.congestion_events);
        if sent > 0 {
            let loss_permille = lost.saturating_mul(1000) / sent.max(1);
            let kbps = bytes.saturating_mul(8) / elapsed.as_millis().max(1) as u64;
            info!(
                client_id,
                sent_packets = sent,
                lost_packets = lost,
                loss_permille,
                tx_kbps = kbps,
                congestion_events = congestion,
                rtt_ms = stats.path.rtt.as_millis() as u64,
                cwnd = stats.path.cwnd,
                "relay: client link"
            );
        }
        *self = Self::snapshot(now, &stats);
    }

    fn snapshot(now: std::time::Instant, stats: &quinn::ConnectionStats) -> Self {
        Self {
            since: Some(now),
            sent_packets: stats.path.sent_packets,
            lost_packets: stats.path.lost_packets,
            sent_bytes: stats.udp_tx.bytes,
            congestion_events: stats.path.congestion_events,
        }
    }
}

/// quinn's `max_datagram_size` rises after an MTU probe and falls back when a
/// probe is black-holed. Chunks sized for the higher value are then rejected
/// as `TooLarge` mid-frame, so the host is only ever told the lowest limit
/// this client has shown.
pub(crate) fn conservative_datagram_limit(floor: &mut Option<u32>, size: u32) -> u32 {
    if size == 0 {
        return floor.unwrap_or(0);
    }
    let lowest = floor.map_or(size, |current| current.min(size));
    *floor = Some(lowest);
    lowest
}

fn current_client_datagram_limit(conn: &Connection) -> u32 {
    conn.max_datagram_size()
        .map_or(0, |size| u32::try_from(size).unwrap_or(u32::MAX))
}

/// Queue one `client_datagram_limit` on the host's register stream. Returns
/// `false` when the signal queue is full so the caller retries next poll.
fn push_client_datagram_limit(
    host: &HostConnection,
    client_id: u64,
    max_datagram_size: u32,
) -> bool {
    let message = ControlClientDatagramLimit {
        client_id,
        max_datagram_size,
    };
    let Some(value) = message
        .to_wire_json()
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
    else {
        return true;
    };
    host.signal_tx.try_send(value).is_ok()
}

/// Forward host datagrams to the addressed client (unwrapping the envelope).
async fn host_datagram_loop(state: Arc<RelayState>, conn: Connection) {
    let mut stats = DatagramForwardStats::default();
    loop {
        match conn.read_datagram().await {
            Ok(datagram) => {
                if let Some((client_id, inner)) = decode_relay_datagram(datagram.as_ref()) {
                    if let Some(client) = state.client(client_id).await {
                        forward_datagram(&client, Bytes::copy_from_slice(inner), &mut stats);
                        stats.note("host_to_client", client_id);
                    } else {
                        debug!(client_id, "relay: datagram for unknown/closed client");
                    }
                } else {
                    debug!("relay: dropping malformed host datagram");
                }
            }
            Err(_) => return,
        }
    }
}

/// Handle a `se-wire/1` client connection: tag streams and datagrams by id.
async fn handle_client(state: Arc<RelayState>, conn: Connection) {
    let client_id = {
        let mut next = state.next_client_id.lock().await;
        let id = *next;
        *next += 1;
        id
    };
    state.add_client(client_id, conn.clone()).await;
    debug!(client_id, "relay: client connection accepted");

    let datagrams = tokio::spawn(client_datagram_loop(state.clone(), conn.clone(), client_id));
    let limits = tokio::spawn(client_datagram_limit_loop(
        state.clone(),
        conn.clone(),
        client_id,
    ));

    loop {
        tokio::select! {
            _ = conn.closed() => break,
            accepted = conn.accept_bi() => match accepted {
                Ok((tx, rx)) => {
                    let state = state.clone();
                    let remote = conn.remote_address();
                    tokio::spawn(route_client_stream(state, client_id, tx, rx, remote));
                }
                Err(_) => break,
            },
        }
    }

    datagrams.abort();
    limits.abort();
    // 0 tells the host to forget this client's limit.
    if let Some(host) = state.current_host().await {
        let _ = push_client_datagram_limit(&host, client_id, 0);
    }
    state.clear_keyframes(client_id).await;
    state.remove_client(client_id).await;
    debug!(client_id, "relay: client connection closed");
}

/// Wrap each client datagram with the relay envelope and send it to the host.
async fn client_datagram_loop(state: Arc<RelayState>, conn: Connection, client_id: u64) {
    let mut stats = DatagramForwardStats::default();
    loop {
        match conn.read_datagram().await {
            Ok(datagram) => {
                if let Some(host) = state.current_host().await {
                    let wrapped = encode_relay_datagram(client_id, datagram.as_ref());
                    forward_datagram(&host.conn, wrapped, &mut stats);
                    stats.note("client_to_host", client_id);
                }
            }
            Err(_) => return,
        }
    }
}

/// Peek an accepted client stream and either handle `client_hello` locally or
/// forward it to the host unchanged.
///
/// The 3-byte channel header (and, for Control streams, the first frame) is
/// consumed here so a `client_hello` can be recognised. Anything that is not a
/// rendezvous hello is replayed to the host via `prefix`, so ordinary clients
/// (which never send `client_hello`) are forwarded byte-for-byte as before.
async fn route_client_stream(
    state: Arc<RelayState>,
    client_id: u64,
    tx: SendStream,
    mut rx: RecvStream,
    client_remote: SocketAddr,
) {
    let kind = match read_channel_header(&mut rx).await {
        Ok(kind) => kind,
        Err(error) => {
            debug!(client_id, %error, "relay: bad client channel header");
            return;
        }
    };
    let mut prefix = channel_header_bytes(kind).to_vec();
    if kind == ChannelKind::Control {
        let frame = match read_frame_for(&mut rx, kind).await {
            Ok(frame) => frame,
            Err(_) => return,
        };
        let is_hello = frame.as_json::<serde_json::Value>().is_some_and(|value| {
            value.get("type").and_then(|t| t.as_str()) == Some("client_hello")
        });
        if is_hello {
            handle_client_hello(state, client_id, tx, frame, client_remote).await;
            return;
        }
        // Preserve the exact bytes (header + first frame) for the host.
        prefix.extend_from_slice(&encode_frame(&frame));
    }
    forward_client_stream(state, client_id, kind, tx, rx, prefix).await;
}

/// Handle a `client_hello`: reply `client_hello_ok` with the relay-observed
/// endpoint, then push `punch_candidates` to both the client and the host.
async fn handle_client_hello(
    state: Arc<RelayState>,
    client_id: u64,
    mut tx: SendStream,
    frame: Frame,
    client_remote: SocketAddr,
) {
    let control_priority = channel_stream_priority(ChannelKind::Control);
    if let Err(error) = tx.set_priority(control_priority) {
        debug!(client_id, priority = control_priority, %error, "relay: failed setting client_hello priority");
    }
    let hello: ControlClientHello = match frame.as_json() {
        Some(hello) => hello,
        None => {
            debug!(client_id, "relay: malformed client_hello");
            let _ = tx.finish();
            return;
        }
    };
    let client_observed = client_remote.to_string();
    let observed = vec![ObservedEndpoint::new("relay", client_observed.clone())];
    // One relay observation cannot distinguish cone from symmetric on its own.
    let client_nat = se_transport::path::classify_nat(&observed);
    let ok = ControlClientHelloOk {
        client_id,
        observed,
        nat: client_nat.as_str().to_string(),
    };
    if let Ok(bytes) = ok.to_wire_json() {
        if write_frame(&mut tx, &Frame::text(bytes)).await.is_err() {
            return;
        }
    }

    let Some(host) = state.current_host().await else {
        // No host yet: the client still gets its assignment; the punch will be
        // retried when the host registers and another hello is sent.
        let _ = tx.flush().await;
        let _ = tx.finish();
        return;
    };

    let aggregate = aggregate_nat(&host.nat, client_nat);
    let punch = ControlPunchCandidates {
        client_id,
        host_observed: host.observed_addr.clone(),
        host_lan: candidates_of_kind(&host.candidates, "lan"),
        host_tailnet: candidates_of_kind(&host.candidates, "tailnet"),
        client_observed: Some(client_observed),
        client_lan: hello.client_lan.clone(),
        client_tailnet: hello.client_tailnet.clone(),
        nat: aggregate,
    };
    // To the client on this rendezvous stream.
    if let Ok(bytes) = punch.to_wire_json() {
        let _ = write_frame(&mut tx, &Frame::text(bytes)).await;
        let _ = tx.flush().await;
    }
    // To the host over its register control stream (same JSON incl. "type").
    if let Ok(bytes) = punch.to_wire_json() {
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if host.signal_tx.send(value).await.is_err() {
                debug!(client_id, "relay: host signaling channel closed");
            }
        }
    }
    let _ = tx.finish();
}

/// Extract the addresses of one candidate kind (`lan` / `tailnet` / ...).
fn candidates_of_kind(candidates: &[TransportCandidate], kind: &str) -> Vec<String> {
    candidates
        .iter()
        .filter(|candidate| candidate.kind == kind)
        .map(|candidate| candidate.addr.clone())
        .collect()
}

/// Combine the host and client NAT verdicts: one symmetric side defeats a P2P
/// punch; only a cone-on-both verdict allows it.
fn aggregate_nat(host_nat: &str, client_nat: NatKind) -> String {
    let host = NatKind::parse(host_nat);
    if matches!(host, NatKind::Symmetric) || matches!(client_nat, NatKind::Symmetric) {
        NatKind::Symmetric.as_str().to_string()
    } else if matches!(host, NatKind::Cone) && matches!(client_nat, NatKind::Cone) {
        NatKind::Cone.as_str().to_string()
    } else {
        NatKind::Unknown.as_str().to_string()
    }
}

/// Open a host bidi stream, write the `RelayClientStream` header, replay any
/// already-consumed `prefix`, then pump the remaining bytes.
async fn forward_client_stream(
    state: Arc<RelayState>,
    client_id: u64,
    kind: ChannelKind,
    mut client_tx: SendStream,
    client_rx: RecvStream,
    prefix: Vec<u8>,
) {
    let Some(host) = state.current_host().await else {
        debug!(
            client_id,
            "relay: no host connected; resetting client stream"
        );
        let _ = client_tx.reset(VarInt::from_u32(APP_ERR_GOING_AWAY));
        return;
    };

    let (mut host_tx, host_rx) = match host.conn.open_bi().await {
        Ok(streams) => streams,
        Err(error) => {
            debug!(client_id, %error, "relay: could not open host stream");
            let _ = client_tx.reset(VarInt::from_u32(APP_ERR_GOING_AWAY));
            return;
        }
    };
    // Tier QUIC stream scheduling by channel kind on both legs so control/RPC
    // (20) and interactive ACP/terminal streams (10) never queue behind
    // reliable desktop video or IDR uni-streams (0).
    let priority = channel_stream_priority(kind);
    if let Err(error) = host_tx.set_priority(priority) {
        debug!(client_id, ?kind, priority, %error, "relay: failed setting host stream priority");
    }
    if let Err(error) = client_tx.set_priority(priority) {
        debug!(client_id, ?kind, priority, %error, "relay: failed setting client stream priority");
    }

    let mut header = [0u8; 11];
    header[..3].copy_from_slice(&channel_header_bytes(ChannelKind::RelayClientStream));
    header[3..].copy_from_slice(&client_id.to_be_bytes());
    if let Err(error) = host_tx.write_all(&header).await {
        debug!(client_id, %error, "relay: failed writing relay stream header");
        let _ = client_tx.reset(VarInt::from_u32(APP_ERR_GOING_AWAY));
        return;
    }
    if !prefix.is_empty() {
        if let Err(error) = host_tx.write_all(&prefix).await {
            debug!(client_id, %error, "relay: failed replaying client stream prefix");
            let _ = client_tx.reset(VarInt::from_u32(APP_ERR_GOING_AWAY));
            return;
        }
    }

    debug!(client_id, "relay: tunneling client stream to host");
    relay_streams(client_tx, client_rx, host_tx, host_rx).await;
}

/// Accept TCP connections forever.
async fn tcp_accept_loop(state: Arc<RelayState>, listener: TcpListener) {
    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                debug!(%peer, "relay: accepted TCP connection");
                let state = state.clone();
                tokio::spawn(handle_tcp(state, stream));
            }
            Err(error) => {
                // Transient accept errors (e.g. EMFILE) are not fatal.
                debug!(%error, "relay: TCP accept error");
            }
        }
    }
}

/// Serve one TCP connection: status probe, 503 when offline, or tunneled proxy.
async fn handle_tcp(state: Arc<RelayState>, mut stream: TcpStream) {
    let _ = stream.set_nodelay(true);

    let initial = match tokio::time::timeout(INITIAL_READ_TIMEOUT, read_initial(&mut stream)).await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(error)) => {
            debug!(%error, "relay: TCP initial read failed");
            return;
        }
        Err(_) => {
            debug!("relay: TCP initial read timed out");
            return;
        }
    };
    if initial.is_empty() {
        return;
    }

    let first_line = initial.split(|byte| *byte == b'\n').next().unwrap_or(&[]);
    let request_line = String::from_utf8_lossy(first_line);
    debug!(len = initial.len(), line = %request_line, "relay: tcp initial request");
    if request_line.starts_with("GET /relay-status ") {
        let body = status_body(&state).await;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}"
        );
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.flush().await;
        let _ = stream.shutdown().await;
        return;
    }

    let Some(host) = state.current_host().await else {
        debug!("relay: no host online; returning 503");
        let response = "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nse-relay host offline";
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.flush().await;
        let _ = stream.shutdown().await;
        return;
    };

    debug!("relay: proxying tcp request to host");
    let (mut host_tx, host_rx) = match host.conn.open_bi().await {
        Ok(streams) => streams,
        Err(error) => {
            debug!(%error, "relay: could not open host TCP stream");
            let _ = stream.shutdown().await;
            return;
        }
    };
    let tcp_priority = channel_stream_priority(ChannelKind::RelayTcpStream);
    if let Err(error) = host_tx.set_priority(tcp_priority) {
        debug!(priority = tcp_priority, %error, "relay: failed setting host TCP stream priority");
    }

    if let Err(error) = host_tx
        .write_all(&channel_header_bytes(ChannelKind::RelayTcpStream))
        .await
    {
        debug!(%error, "relay: failed writing TCP relay header");
        return;
    }
    if let Err(error) = host_tx.write_all(&initial).await {
        debug!(%error, "relay: failed forwarding initial TCP bytes");
        return;
    }

    let (tcp_rx, tcp_tx) = stream.into_split();
    relay_streams(tcp_tx, tcp_rx, host_tx, host_rx).await;
}

/// Read the client's opening bytes: up to the first newline or the read limit.
async fn read_initial(stream: &mut TcpStream) -> io::Result<Vec<u8>> {
    let mut buffer = Vec::with_capacity(INITIAL_READ_LIMIT);
    let mut chunk = [0u8; 1024];
    loop {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if buffer.contains(&b'\n') || buffer.len() >= INITIAL_READ_LIMIT {
            break;
        }
    }
    Ok(buffer)
}

/// Build the `/relay-status` JSON body.
async fn status_body(state: &RelayState) -> String {
    let body = StatusBody {
        ok: true,
        version: VERSION,
        spki_sha256: &state.spki_sha256,
        host_connected: state.host.read().await.is_some(),
        quic_port: state.quic_port,
    };
    serde_json::to_string(&body).unwrap_or_else(|_| "{\"ok\":false}".to_string())
}

/// Copy bytes in both directions between a client stream and a host stream,
/// finishing each side cleanly on EOF.
async fn relay_streams<CR, CW, HR, HW>(client_tx: CW, client_rx: CR, host_tx: HW, host_rx: HR)
where
    CR: AsyncRead + Unpin,
    CW: AsyncWrite + Unpin,
    HR: AsyncRead + Unpin,
    HW: AsyncWrite + Unpin,
{
    let client_to_host = async move {
        let mut client_rx = client_rx;
        let mut host_tx = host_tx;
        let copied = tokio::io::copy(&mut client_rx, &mut host_tx).await;
        let _ = host_tx.shutdown().await;
        copied
    };
    let host_to_client = async move {
        let mut host_rx = host_rx;
        let mut client_tx = client_tx;
        let copied = tokio::io::copy(&mut host_rx, &mut client_tx).await;
        let _ = client_tx.shutdown().await;
        copied
    };
    let (to_host, to_client) = tokio::join!(client_to_host, host_to_client);
    debug!(?to_host, ?to_client, "relay: stream finished");
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::timeout;

    fn test_state() -> RelayState {
        RelayState {
            relay_secret: "secret".to_string(),
            spki_sha256: "0".repeat(64),
            quic_port: 0,
            host: RwLock::new(None),
            host_generation: Mutex::new(0),
            clients: RwLock::new(HashMap::new()),
            next_client_id: Mutex::new(1),
            keyframe_tasks: Mutex::new(HashMap::new()),
        }
    }

    #[test]
    fn seq_comparison_handles_wraparound() {
        assert!(seq_is_newer(2, 1));
        assert!(!seq_is_newer(1, 2));
        assert!(!seq_is_newer(5, 5));
        // Wraparound: 0 is newer than u32::MAX.
        assert!(seq_is_newer(0, u32::MAX));
        assert!(!seq_is_newer(u32::MAX, 0));
    }

    #[tokio::test]
    async fn stale_keyframe_task_is_aborted_and_older_seq_rejected() {
        let state = test_state();

        // Client 1: start forwarding IDR #10.
        assert!(state.begin_keyframe(1, 10).await, "first IDR is accepted");
        let first = tokio::spawn(std::future::pending::<()>());
        state.install_keyframe(1, 10, first.abort_handle()).await;

        // An out-of-order older IDR must never supersede the in-flight one.
        assert!(!state.begin_keyframe(1, 9).await, "older IDR rejected");
        assert!(
            !first.is_finished(),
            "older IDR must not abort the current task"
        );

        // A newer IDR aborts the previous task before spawning its own stream.
        assert!(state.begin_keyframe(1, 11).await, "newer IDR accepted");
        let second = tokio::spawn(std::future::pending::<()>());
        state.install_keyframe(1, 11, second.abort_handle()).await;

        let aborted = timeout(Duration::from_secs(2), async {
            while !first.is_finished() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        assert!(aborted.is_ok(), "superseded keyframe task must be aborted");
        assert!(!second.is_finished(), "the newest task keeps running");

        // A racing install of an out-of-order task aborts that task, not the newest.
        let stale = tokio::spawn(std::future::pending::<()>());
        state.install_keyframe(1, 10, stale.abort_handle()).await;
        let stale_aborted = timeout(Duration::from_secs(2), async {
            while !stale.is_finished() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        assert!(stale_aborted.is_ok(), "out-of-order racing task is aborted");
        assert!(
            !second.is_finished(),
            "newest task survives a stale install"
        );

        // Completion cleanup only removes the matching sequence.
        state.finish_keyframe(1, 10).await;
        assert!(state.keyframe_tasks.lock().await.contains_key(&1));
        state.finish_keyframe(1, 11).await;
        assert!(!state.keyframe_tasks.lock().await.contains_key(&1));

        second.abort();
    }

    #[tokio::test]
    async fn clear_keyframes_aborts_every_task_for_the_client() {
        let state = test_state();
        assert!(state.begin_keyframe(7, 1).await);
        let task = tokio::spawn(std::future::pending::<()>());
        state.install_keyframe(7, 1, task.abort_handle()).await;

        state.clear_keyframes(7).await;
        assert!(!state.keyframe_tasks.lock().await.contains_key(&7));
        let aborted = timeout(Duration::from_secs(2), async {
            while !task.is_finished() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        assert!(aborted.is_ok(), "client teardown aborts its keyframe task");
    }
}
