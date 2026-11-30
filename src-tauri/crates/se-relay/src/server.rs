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
use tokio::sync::{Mutex, RwLock};
use tracing::{debug, info, warn};

use se_transport::{
    channel_header_bytes, decode_relay_datagram, encode_relay_datagram, load_or_generate_identity,
    read_channel_header, read_frame_for, write_frame, CertIdentity, ChannelKind, Frame, FrameType,
    ALPN_SE_RELAY, ALPN_SE_WIRE, APP_ERR_AUTH_FAILED, APP_ERR_GOING_AWAY,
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
}

impl RelayState {
    /// Install `conn` as the active host, replacing (and closing) any prior one.
    async fn install_host(&self, conn: &Connection, host_id: &str) -> u64 {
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
            previous
                .conn
                .close(VarInt::from_u32(APP_ERR_GOING_AWAY), b"replaced by newer host");
        }
        *guard = Some(HostConnection {
            conn: conn.clone(),
            generation,
            host_id: host_id.to_string(),
        });
        generation
    }

    /// Clear the host slot only if it still belongs to `generation`.
    async fn clear_host_if_generation(&self, generation: u64) {
        let mut guard = self.host.write().await;
        let matches = guard.as_ref().is_some_and(|host| host.generation == generation);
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
    Ok(load_or_generate_identity(&config.cert_dir, &config.san_names)?)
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

    let state = Arc::new(RelayState {
        relay_secret: config.relay_secret,
        spki_sha256: spki_sha256.clone(),
        quic_port,
        host: RwLock::new(None),
        host_generation: Mutex::new(0),
        clients: RwLock::new(HashMap::new()),
        next_client_id: Mutex::new(1),
    });

    let tasks = vec![
        tokio::spawn(quic_accept_loop(state.clone(), endpoint.clone())),
        tokio::spawn(tcp_accept_loop(state, tcp_listener)),
    ];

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
}

#[derive(Debug, Serialize)]
struct RegisterOk<'a> {
    #[serde(rename = "type")]
    msg_type: &'a str,
    #[serde(rename = "relayVersion")]
    relay_version: &'a str,
    #[serde(rename = "spkiSha256")]
    spki_sha256: &'a str,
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

    let generation = state.install_host(&conn, &request.host_id).await;
    let ok = RegisterOk {
        msg_type: "register_ok",
        relay_version: VERSION,
        spki_sha256: &state.spki_sha256,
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

    let pings = tokio::spawn(host_ping_loop(tx, rx, kind));
    let datagrams = tokio::spawn(host_datagram_loop(state.clone(), conn.clone()));

    let closed = conn.closed().await;
    info!(%closed, "relay: host connection closed");

    pings.abort();
    datagrams.abort();
    state.clear_host_if_generation(generation).await;
    info!(host_id = %request.host_id, "relay: host disconnected");
}

/// Answer `Ping` frames on the host's register stream with `Pong`.
async fn host_ping_loop(mut tx: SendStream, mut rx: RecvStream, kind: ChannelKind) {
    loop {
        match read_frame_for(&mut rx, kind).await {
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
        }
    }
}

/// Forward host datagrams to the addressed client (unwrapping the envelope).
async fn host_datagram_loop(state: Arc<RelayState>, conn: Connection) {
    loop {
        match conn.read_datagram().await {
            Ok(datagram) => {
                if let Some((client_id, inner)) = decode_relay_datagram(datagram.as_ref()) {
                    if let Some(client) = state.client(client_id).await {
                        if let Err(error) = client.send_datagram(Bytes::copy_from_slice(inner)) {
                            debug!(client_id, %error, "relay: client datagram send failed");
                        }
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

    loop {
        tokio::select! {
            _ = conn.closed() => break,
            accepted = conn.accept_bi() => match accepted {
                Ok((tx, rx)) => {
                    let state = state.clone();
                    tokio::spawn(forward_client_stream(state, client_id, tx, rx));
                }
                Err(_) => break,
            },
        }
    }

    datagrams.abort();
    state.remove_client(client_id).await;
    debug!(client_id, "relay: client connection closed");
}

/// Wrap each client datagram with the relay envelope and send it to the host.
async fn client_datagram_loop(state: Arc<RelayState>, conn: Connection, client_id: u64) {
    loop {
        match conn.read_datagram().await {
            Ok(datagram) => {
                if let Some(host) = state.current_host().await {
                    let wrapped = encode_relay_datagram(client_id, datagram.as_ref());
                    if let Err(error) = host.conn.send_datagram(wrapped) {
                        debug!(client_id, %error, "relay: host datagram send failed");
                    }
                }
            }
            Err(_) => return,
        }
    }
}

/// Open a host bidi stream, write the `RelayClientStream` header, then pump.
async fn forward_client_stream(
    state: Arc<RelayState>,
    client_id: u64,
    mut client_tx: SendStream,
    client_rx: RecvStream,
) {
    let Some(host) = state.current_host().await else {
        debug!(client_id, "relay: no host connected; resetting client stream");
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

    let mut header = [0u8; 11];
    header[..3].copy_from_slice(&channel_header_bytes(ChannelKind::RelayClientStream));
    header[3..].copy_from_slice(&client_id.to_be_bytes());
    if let Err(error) = host_tx.write_all(&header).await {
        debug!(client_id, %error, "relay: failed writing relay stream header");
        let _ = client_tx.reset(VarInt::from_u32(APP_ERR_GOING_AWAY));
        return;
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

    let initial = match tokio::time::timeout(INITIAL_READ_TIMEOUT, read_initial(&mut stream)).await {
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
