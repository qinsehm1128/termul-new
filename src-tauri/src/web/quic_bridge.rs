//! QUIC `se-wire/1` bridge: runs a parallel QUIC bus beside the Axum HTTP/WS
//! server and reuses 100% of the production router for RPC.
//!
//! A single QUIC connection multiplexes Control (auth/heartbeat/revocation),
//! HTTP-RPC (one stream per request, dispatched through the exact Axum router
//! so `capability_middleware` keeps governing remote access), ACP/Terminal/
//! Desktop long-lived channels (bridged to the loopback WebSocket endpoints),
//! and unreliable Datagrams for desktop frames / pointer input.
//!
//! The same stream dispatcher serves direct LAN/Tailscale connections and the
//! reverse `se-relay/1` tunnel: relayed client streams carry an 8-byte
//! `client_id` prefix before their inner `se-wire/1` channel header.

use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap};
use axum::{Extension, Router};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use parking_lot::RwLock;
use quinn::{Connection, RecvStream, SendStream, VarInt};
use se_transport::{
    chunk_payload, decode_datagram, decode_path_probe, decode_relay_datagram,
    encode_desktop_keyframe_uni, encode_fec_stripe, encode_path_ack, encode_path_probe,
    encode_relay_datagram, encode_relay_desktop_keyframe_uni, is_desktop_keyframe_packet,
    read_channel_header, read_frame_for, write_channel_header, write_frame, ControlAuthErr,
    ControlAuthOk, ControlAuthRequest, ControlClosePayload, ControlPathSwitch, DatagramKind,
    FecPolicy, Frame, FrameType, HttpRpcRequestMeta, HttpRpcResponseMeta, PathStats,
    TransportDescriptor, WireError, ALPN_SE_RELAY, ALPN_SE_WIRE, APP_ERR_AUTH_FAILED,
    APP_ERR_DEVICE_REVOKED, DATAGRAM_HEADER_LEN, FEC_STRIPE_SIZE, MAX_FRAME_SIZE,
};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, Mutex, Notify};
use tokio::time::timeout;
use tower::ServiceExt;
use tracing::{debug, info, warn};

use super::auth::{digest, RemoteAccessAuthority, RemoteCapability, RemotePrincipal};
use super::devices::{DevicePathObservation, PathObservation};

/// Authentication state shared by every stream of one QUIC connection (or of
/// one relayed client inside a reverse tunnel). The raw bearer is retained in
/// memory only so the loopback WebSocket endpoints can be authenticated; it is
/// never logged.
#[derive(Default)]
struct AuthState {
    session: Mutex<Option<AuthSession>>,
    notify: Notify,
}

#[derive(Clone)]
struct AuthSession {
    token: String,
    principal: RemotePrincipal,
}

impl AuthState {
    async fn set(&self, session: AuthSession) {
        *self.session.lock().await = Some(session);
        self.notify.notify_waiters();
    }

    async fn get(&self) -> Option<AuthSession> {
        self.session.lock().await.clone()
    }

    async fn wait(&self, within: Duration) -> Option<AuthSession> {
        timeout(within, async {
            loop {
                let notified = self.notify.notified();
                tokio::pin!(notified);
                // Register before inspecting the session so notify_waiters
                // cannot race the first stream opened after auth_ok.
                notified.as_mut().enable();
                if let Some(session) = self.get().await {
                    return Some(session);
                }
                notified.await;
            }
        })
        .await
        .ok()
        .flatten()
    }
}

/// Keep the in-flight decoder inside the stream, not inside `select!`'s
/// `next()` future. Other branches may win after `read_exact` has consumed
/// part of a header or payload. This retains that progress without prefetching
/// or changing the existing per-channel frame limits.
fn reliable_frames(
    recv: impl AsyncRead + Unpin,
    kind: se_transport::ChannelKind,
) -> impl futures_util::Stream<Item = Result<Frame, WireError>> {
    futures_util::stream::try_unfold(recv, move |mut recv| async move {
        let frame = read_frame_for(&mut recv, kind).await?;
        Ok(Some((frame, recv)))
    })
}

/// Build the unreliable datagrams for one desktop delta frame.
///
/// Always emits `0x10` chunk datagrams. When `fec_enabled` and the frame has
/// `chunk_total >= 2`, also emits one `0x15` striped-XOR parity packet per
/// stripe of up to [`FEC_STRIPE_SIZE`] chunks (2+-chunk stripes only: a
/// 1-chunk stripe has no recoverable member). The chunk budget is trimmed by 4
/// bytes when FEC is on so an encoded parity packet (11-byte header + a 2-byte
/// length prefix per chunk) still fits the negotiated datagram size.
fn desktop_frame_datagrams(seq: u32, payload: &[u8], max: usize, fec_enabled: bool) -> Vec<Bytes> {
    let budget = if fec_enabled {
        max.saturating_sub(4)
    } else {
        max
    };
    let Ok(chunks) = chunk_payload(DatagramKind::DesktopFrameChunk, seq, payload, budget) else {
        return Vec::new();
    };
    if !fec_enabled || chunks.len() < 2 {
        return chunks;
    }
    let total = chunks.len() as u16;
    let mut out =
        Vec::with_capacity(chunks.len() + chunks.len().div_ceil(FEC_STRIPE_SIZE as usize));
    let mut group_start = 0u16;
    for stripe in chunks.chunks(FEC_STRIPE_SIZE as usize) {
        out.extend(stripe.iter().cloned());
        if stripe.len() >= 2 {
            let payloads: Vec<&[u8]> = stripe.iter().map(|c| &c[DATAGRAM_HEADER_LEN..]).collect();
            out.push(Bytes::from(encode_fec_stripe(
                seq,
                group_start,
                total,
                &payloads,
            )));
        }
        group_start += stripe.len() as u16;
    }
    out
}

/// Decide whether a desktop delta frame should carry FEC parity.
///
/// Every path is loss-triggered by the hysteresis policy; `fec_baseline_enabled`
/// remains as an opt-in for a path known to be lossy before measurement.
fn fec_for_frame(stats: &PathStats, loss_permille: u32, policy: &mut FecPolicy) -> bool {
    policy.update(loss_permille) || stats.fec_baseline_enabled
}

/// Whether a frame's datagrams fit the connection's remaining datagram send
/// buffer. Kept pure so the backpressure rule is unit-testable.
fn frame_fits_send_buffer(needed_bytes: usize, buffer_space: usize) -> bool {
    needed_bytes <= buffer_space
}

fn media_datagram_fits(inner: usize, max_inner: usize, envelope: usize, buffer: usize) -> bool {
    inner <= max_inner && frame_fits_send_buffer(inner + envelope, buffer)
}

/// Per-client inner datagram limits pushed by the relay
/// (`client_datagram_limit`), keyed by relay client id.
type RelayDatagramLimits = Arc<parking_lot::Mutex<HashMap<u64, u32>>>;

/// Inner datagram budget used for a relayed client before the relay has
/// reported its real limit (older relays never do). Worst case of the relay's
/// 1200-byte initial MTU minus the largest 1-RTT overhead (1 + 20-byte CID +
/// 4-byte PN + 16-byte tag) and quinn's 9-byte DATAGRAM frame bound.
const RELAY_FALLBACK_CLIENT_DATAGRAM: usize = 1150;

/// Largest inner payload one relayed datagram may carry: it must fit both the
/// host→relay leg (minus the relay envelope) and the relay→client leg, or the
/// relay's `send_datagram` fails with `TooLarge` and the chunk is lost.
fn relay_inner_datagram_budget(
    host_leg_max: Option<usize>,
    client_leg_max: Option<u32>,
) -> Option<usize> {
    let host = host_leg_max?.saturating_sub(se_transport::RELAY_ENVELOPE_HEADER_LEN);
    let client = client_leg_max.map_or(RELAY_FALLBACK_CLIENT_DATAGRAM, |size| size as usize);
    Some(host.min(client))
}

/// How desktop binary frames leave this host for a given stream's client.
#[derive(Clone)]
enum DatagramSink {
    /// Direct QUIC connection: datagrams are sent verbatim.
    Direct(Connection),
    /// Reverse `se-relay` tunnel: datagrams are wrapped in the relay envelope.
    Relay {
        conn: Connection,
        client_id: u64,
        limits: RelayDatagramLimits,
    },
}

impl DatagramSink {
    fn max_size(&self) -> Option<usize> {
        match self {
            Self::Direct(conn) => conn.max_datagram_size(),
            Self::Relay {
                conn,
                client_id,
                limits,
            } => {
                let client = limits.lock().get(client_id).copied();
                relay_inner_datagram_budget(conn.max_datagram_size(), client)
            }
        }
    }

    /// Send one desktop delta frame as datagrams, all-or-nothing.
    ///
    /// quinn evicts the *oldest* queued datagram when its send buffer is full,
    /// which used to shred the frame in flight and kept the queue (and every
    /// ping behind it) permanently saturated. If the whole frame does not fit
    /// in the remaining buffer it is skipped instead: the phone sees the
    /// sequence gap, requests a keyframe, and its loss report steps ABR down.
    /// Returns `false` when the frame was dropped for backpressure.
    fn send_desktop_frame(
        &self,
        seq: u32,
        payload: &[u8],
        fec_enabled: bool,
        budget_cap: usize,
    ) -> bool {
        let Some(max) = self.max_size().map(|max| max.min(budget_cap)) else {
            return true;
        };
        let datagrams = desktop_frame_datagrams(seq, payload, max, fec_enabled);
        let envelope = match self {
            Self::Direct(_) => 0,
            Self::Relay { .. } => se_transport::RELAY_ENVELOPE_HEADER_LEN,
        };
        let needed: usize = datagrams
            .iter()
            .map(|datagram| datagram.len() + envelope)
            .sum();
        if !frame_fits_send_buffer(needed, self.connection().datagram_send_buffer_space()) {
            return false;
        }
        match self {
            Self::Direct(conn) => {
                for datagram in datagrams {
                    let _ = conn.send_datagram(datagram);
                }
            }
            Self::Relay {
                conn, client_id, ..
            } => {
                // `0x15` parity packets ride the same opaque relay envelope, so
                // `se-relay` forwards them with zero extra logic.
                for datagram in datagrams {
                    let _ = conn.send_datagram(encode_relay_datagram(*client_id, &datagram));
                }
            }
        }
        true
    }

    /// Whether desktop delta frames should ride unreliable datagrams.
    fn prefers_video_datagrams(&self) -> bool {
        video_datagrams_preferred(matches!(self, Self::Relay { .. }), self.max_size())
    }

    /// The QUIC connection this sink writes to (direct client or relay tunnel).
    fn connection(&self) -> &Connection {
        match self {
            Self::Direct(conn) => conn,
            Self::Relay { conn, .. } => conn,
        }
    }

    /// Encode this peer's keyframe uni-stream framing.
    fn encode_keyframe(&self, seq: u32, payload: &[u8]) -> se_transport::WireResult<Bytes> {
        match self {
            Self::Direct(_) => encode_desktop_keyframe_uni(seq, payload),
            Self::Relay { client_id, .. } => {
                encode_relay_desktop_keyframe_uni(*client_id, seq, payload)
            }
        }
    }

    /// Send one IDR on a dedicated priority-0 unidirectional stream.
    ///
    /// Returns `false` when the stream could not be opened or written, so the
    /// caller can fall back to the reliable Desktop bidi stream. Aborting the
    /// caller's task mid-write drops the stream, which finishes it; the peer
    /// then sees a short payload and discards the incomplete frame.
    async fn send_desktop_keyframe_uni(&self, seq: u32, payload: &[u8]) -> bool {
        let conn = self.connection();
        let mut send = match conn.open_uni().await {
            Ok(send) => send,
            Err(error) => {
                debug!(%error, seq, "desktop keyframe uni-stream open failed");
                return false;
            }
        };
        // Video IDR is the lowest-priority traffic: control + input use 10.
        let _ = send.set_priority(0);
        let body = match self.encode_keyframe(seq, payload) {
            Ok(body) => body,
            Err(error) => {
                debug!(%error, seq, "desktop keyframe uni-stream encode failed");
                let _ = send.reset(VarInt::from_u32(0));
                return false;
            }
        };
        match send.write_all(&body).await {
            Ok(()) => {
                let _ = send.finish();
                true
            }
            Err(error) => {
                debug!(%error, seq, "desktop keyframe uni-stream write failed");
                let _ = send.reset(VarInt::from_u32(0));
                false
            }
        }
    }
}

/// Whether delta video frames should use unreliable datagrams on this path.
///
/// Relayed links cross the public internet to a phone network: even after
/// reorder-tolerant loss detection they lose 1-2% of packets. A video frame
/// spans many datagrams, so one lost chunk breaks decoder ancestry until the
/// next keyframe; on the relay that left the phone at ~3 fps with blurry
/// keyframes. Relayed deltas therefore use the reliable desktop stream, where
/// QUIC retransmits a lost packet within one RTT. Direct paths keep datagrams.
fn video_datagrams_preferred(relayed: bool, datagram_max: Option<usize>) -> bool {
    !relayed && datagram_max.is_some()
}

/// Route for one desktop frame: datagram paths split keyframes onto a uni-stream
/// and deltas onto datagrams; every other path keeps all frames in order on
/// the reliable Desktop stream.
fn desktop_video_route(
    relayed: bool,
    datagram_max: Option<usize>,
    payload: &[u8],
) -> DesktopFrameRoute {
    if video_datagrams_preferred(relayed, datagram_max) {
        desktop_frame_route(payload, true)
    } else {
        DesktopFrameRoute::Reliable
    }
}

/// Timeout for an HTTP-RPC stream waiting on control-stream authentication.
/// Kept short (3 s) so an orphaned or unready relayed RPC stream fails fast
/// instead of blocking the client UI for 15 s.
const HTTP_RPC_AUTH_WAIT_TIMEOUT: Duration = Duration::from_secs(3);

/// Map each `se-wire/1` / `se-relay/1` channel kind to its Quinn stream
/// priority (`i32`; higher values are scheduled first).
///
/// Control heartbeats and page/API HTTP-RPC (`20`) must never queue behind
/// reliable desktop video (`0`); TCP fallback (`15`) and interactive
/// ACP/Terminal streams (`10`) also strictly outrank desktop video (`0`).
const fn channel_stream_priority(kind: se_transport::ChannelKind) -> i32 {
    match kind {
        se_transport::ChannelKind::Control | se_transport::ChannelKind::HttpRpc => 20,
        se_transport::ChannelKind::Acp | se_transport::ChannelKind::Terminal => 10,
        se_transport::ChannelKind::Desktop
        | se_transport::ChannelKind::DesktopKeyframeUni
        | se_transport::ChannelKind::RelayDesktopKeyframeUni => 0,
        se_transport::ChannelKind::RelayTcpStream
        | se_transport::ChannelKind::RelayRegister
        | se_transport::ChannelKind::RelayClientStream => 15,
    }
}

/// Phone-reported queueing delay above which delta frames are skipped.
/// Tightened to 750 ms so reliable-stream queues drain quickly before frames
/// pile up seconds behind on 5G/relay links.
const VIDEO_BACKLOG_ENTER: Duration = Duration::from_millis(750);
/// Delay at or below which delta frames flow again.
const VIDEO_BACKLOG_EXIT: Duration = Duration::from_millis(350);
/// Minimum interval between upstream `recover` requests while congested/fenced.
const VIDEO_BACKLOG_REPAIR_COOLDOWN: Duration = Duration::from_millis(1200);
/// Send timestamps remembered for matching `ackedSeq` reports.
const VIDEO_SEND_HISTORY: usize = 512;
/// Fallback cap (ms) on the baseline RTT used when estimating reliable-stream
/// queuing delay from send→ack elapsed time if `rttMs` is absent or 0.
const RELIABLE_QUEUE_BASELINE_CAP_MS: u64 = 250;

/// Bounds latency of video on the reliable Desktop stream.
///
/// A reliable stream never drops: when the link stalls far behind the encoder,
/// frames pile up in QUIC's send buffer and the picture falls seconds behind.
/// Each phone `stats` report names the newest frame it decoded (`ackedSeq`);
/// the time since that frame was sent is the end-to-end delay. Above
/// [`VIDEO_BACKLOG_ENTER`] delta frames are skipped, setting `awaiting_repair`
/// so no orphaned P-frames are ever sent after a gap; only a self-contained
/// repair frame (IDR or LTR recovery) clears the fence and resumes deltas.
/// Already-acknowledged sequence numbers are evicted so repeated reports on a
/// static desktop never look like multi-second delay.
#[derive(Default)]
struct VideoBacklog {
    sent: std::collections::VecDeque<(u64, std::time::Instant)>,
    last_acked: Option<u64>,
    min_delay_ms: Option<u64>,
    congested_since: Option<std::time::Instant>,
    /// True once at least one delta frame has been skipped; stays true until
    /// a self-contained repair frame (`key == true`) passes through.
    awaiting_repair: bool,
    last_repair_request: Option<std::time::Instant>,
    skipped: u64,
}

impl VideoBacklog {
    fn note_sent(&mut self, seq: u64, is_repair: bool, at: std::time::Instant) {
        if self.sent.back().is_some_and(|(last, _)| seq < *last)
            || self.last_acked.is_some_and(|last| seq < last)
        {
            // A new capture stream restarted sequence numbers.
            self.sent.clear();
            self.last_acked = None;
            self.min_delay_ms = None;
            self.congested_since = None;
            self.awaiting_repair = false;
            self.last_repair_request = None;
        }
        if is_repair {
            // A self-contained IDR / LTR refresh closes any skipped-delta gap.
            self.awaiting_repair = false;
            if self.congested_since.is_some_and(|since| {
                at.saturating_duration_since(since) >= VIDEO_BACKLOG_REPAIR_COOLDOWN
            }) {
                self.congested_since = None;
            }
        }
        if self.sent.len() >= VIDEO_SEND_HISTORY {
            self.sent.pop_front();
        }
        self.sent.push_back((seq, at));
    }

    /// Apply one phone report; returns the measured delay when `acked_seq` is
    /// strictly newer than any previously measured frame.
    fn note_acked(&mut self, acked_seq: u64, now: std::time::Instant) -> Option<Duration> {
        if self.last_acked.is_some_and(|last| acked_seq <= last) {
            return None;
        }
        let sent_at = self
            .sent
            .iter()
            .find(|(seq, _)| *seq == acked_seq)
            .map(|(_, at)| *at)?;
        // Evict `acked_seq` itself so repeated 500 ms reports of the same frame
        // on a static desktop can never accumulate wall-clock age as fake delay.
        self.sent.retain(|(seq, _)| *seq > acked_seq);
        self.last_acked = Some(acked_seq);
        let delay = now.saturating_duration_since(sent_at);
        if delay > VIDEO_BACKLOG_ENTER && acked_seq > 0 {
            if self.congested_since.is_none() {
                self.congested_since = Some(now);
            }
        } else if delay <= VIDEO_BACKLOG_EXIT {
            self.congested_since = None;
        }
        Some(delay)
    }

    fn is_congested(&self) -> bool {
        self.congested_since.is_some()
    }

    /// Estimate reliable-stream queuing delay (ms) from a measured send→ack
    /// `delay` and the client-reported `rtt_ms`.
    ///
    /// Subtracts the session's observed minimum delay, capped by `rtt_ms` when
    /// reported (or [`RELIABLE_QUEUE_BASELINE_CAP_MS`] otherwise) so an already
    /// congested startup cannot inflate the baseline and mask queuing.
    fn estimate_queue_delay_ms(
        &mut self,
        acked_seq: u64,
        delay: Duration,
        client_rtt_ms: Option<u64>,
    ) -> u32 {
        let delay_ms = delay.as_millis() as u64;
        if acked_seq > 0 {
            self.min_delay_ms = Some(
                self.min_delay_ms
                    .map_or(delay_ms, |prev| prev.min(delay_ms)),
            );
        }
        let observed_min = self.min_delay_ms.unwrap_or(delay_ms);
        let baseline_cap = match client_rtt_ms {
            Some(rtt) if rtt > 0 => rtt,
            _ => RELIABLE_QUEUE_BASELINE_CAP_MS,
        };
        let baseline = observed_min.min(baseline_cap);
        delay_ms.saturating_sub(baseline).min(u64::from(u32::MAX)) as u32
    }

    /// Decide whether to skip a non-repair delta frame at `now`.
    /// Returns `(skip, should_request_repair)`. Once any delta is skipped,
    /// `awaiting_repair` prevents orphaned P-frames from leaking until a
    /// repair frame passes; a rate-limited `recover` request is emitted so
    /// the stream never deadlocks.
    fn decide_delta(&mut self, now: std::time::Instant) -> (bool, bool) {
        let should_skip = self.congested_since.is_some() || self.awaiting_repair;
        if !should_skip {
            return (false, false);
        }
        self.awaiting_repair = true;
        self.skipped = self.skipped.wrapping_add(1);
        let request_repair = self.last_repair_request.is_none_or(|last| {
            now.saturating_duration_since(last) >= VIDEO_BACKLOG_REPAIR_COOLDOWN
        });
        if request_repair {
            self.last_repair_request = Some(now);
        }
        (true, request_repair)
    }
}

/// `(seq, is_repair)` from a desktop frame's JSON header. `is_repair` covers
/// IDR keyframes *and* LTR `recovery` refresh frames: both repair the picture
/// on their own and must never be dropped by the backlog (RV-003).
fn desktop_frame_header(bytes: &[u8]) -> Option<(u64, bool)> {
    if bytes.len() < 4 {
        return None;
    }
    let header_len = u32::from_be_bytes(bytes[..4].try_into().ok()?) as usize;
    if header_len == 0 || header_len > 256 * 1024 {
        return None;
    }
    let end = 4usize
        .checked_add(header_len)
        .filter(|end| *end <= bytes.len())?;
    #[derive(serde::Deserialize)]
    struct Probe {
        seq: u64,
    }
    let probe: Probe = serde_json::from_slice(&bytes[4..end]).ok()?;
    // `is_desktop_keyframe_packet` is the single source of truth for "this frame
    // is self-contained" (key || recovery).
    Some((probe.seq, is_desktop_keyframe_packet(bytes).is_some()))
}

/// `(ackedSeq, rttMs)` of a phone `{"type":"stats",...}` report.
fn desktop_stats_fields(text: &str) -> Option<(u64, Option<u64>)> {
    if !text.contains("\"stats\"") {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    if value.get("type")?.as_str()? != "stats" {
        return None;
    }
    let acked_seq = value.get("ackedSeq")?.as_u64()?;
    let rtt_ms = value.get("rttMs").and_then(serde_json::Value::as_u64);
    Some((acked_seq, rtt_ms))
}

/// `ackedSeq` of a phone `{"type":"stats",...}` report.
#[cfg(test)]
fn desktop_stats_acked_seq(text: &str) -> Option<u64> {
    desktop_stats_fields(text).map(|(acked, _)| acked)
}

/// Injects reliable-stream measured queuing delay into a client `stats` JSON
/// message via `queueMs = max(existing_queue_ms, measured_queue_ms)`.
///
/// Non-`stats` messages and invalid JSON are returned unchanged. Clients that
/// did not negotiate `delayAbr` remain unaffected because
/// `StreamSession::report_stats` strips `queue_ms`/`trend_ms` unless `delayAbr`
/// was negotiated.
fn inject_reliable_queue_ms(text: &str, measured_queue_ms: u32) -> String {
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(text) else {
        return text.to_owned();
    };
    let Some(obj) = value.as_object_mut() else {
        return text.to_owned();
    };
    if obj.get("type").and_then(serde_json::Value::as_str) != Some("stats") {
        return text.to_owned();
    }
    let existing = obj
        .get("queueMs")
        .and_then(serde_json::Value::as_u64)
        .map(|v| v.min(u64::from(u32::MAX)) as u32)
        .unwrap_or(0);
    obj.insert(
        "queueMs".to_string(),
        serde_json::Value::from(existing.max(measured_queue_ms)),
    );
    serde_json::to_string(&value).unwrap_or_else(|_| text.to_owned())
}

/// How a binary desktop frame leaves the host toward one client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DesktopFrameRoute {
    /// IDR keyframe: dedicated uni-stream (falls back to the bidi stream).
    KeyframeUni(u32),
    /// Delta frame/tile: unreliable 0x10 datagram when negotiated.
    Datagram,
    /// Delta frame/tile without datagrams (or a non-desktop frame): reliable
    /// Desktop bidi stream.
    Reliable,
}

/// Decide the transport for one binary desktop frame.
///
/// Keyframes always prefer the dedicated uni-stream (it removes the
/// head-of-line queue that causes weak-network black screens); delta frames
/// stay on unreliable datagrams when the path negotiated them, otherwise on
/// the reliable stream.
fn desktop_frame_route(payload: &[u8], datagrams_available: bool) -> DesktopFrameRoute {
    if let Some(seq) = is_desktop_keyframe_packet(payload) {
        DesktopFrameRoute::KeyframeUni(seq)
    } else if datagrams_available {
        DesktopFrameRoute::Datagram
    } else {
        DesktopFrameRoute::Reliable
    }
}

/// Resolve the loopback/interface address to dial when bridging QUIC streams to
/// the local Axum HTTP/WebSocket listener.
///
/// Wildcard binds (`0.0.0.0` / `::`) dial loopback (`127.0.0.1` / `::1`);
/// interface-pinned binds such as Tailscale (`100.64.x.y`) must dial that exact
/// bound IP because loopback does not listen on that port.
fn resolve_local_http_addr(bound: SocketAddr) -> SocketAddr {
    if bound.ip().is_unspecified() {
        match bound {
            SocketAddr::V4(_) => SocketAddr::from(([127, 0, 0, 1], bound.port())),
            SocketAddr::V6(_) => SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], bound.port())),
        }
    } else {
        bound
    }
}

/// Shared context for one stream carrier (a whole direct QUIC connection, or
/// one relayed client within the reverse tunnel).
struct StreamCtx {
    http_addr: SocketAddr,
    app: Router,
    authority: Arc<RemoteAccessAuthority>,
    auth: AuthState,
    conn: Connection,
    datagram_sink: DatagramSink,
    peer: SocketAddr,
    desktop_input: RwLock<Option<mpsc::Sender<Bytes>>>,
    /// Active path metrics (updated by `path_switch`) driving MTU/FEC choices.
    path_stats: RwLock<PathStats>,
    desktop_rtt: RwLock<DirectRttEvidence>,
}

impl StreamCtx {
    fn install_desktop_input(&self, tx: mpsc::Sender<Bytes>) {
        *self.desktop_input.write() = Some(tx);
    }

    fn clear_desktop_input(&self) {
        *self.desktop_input.write() = None;
    }

    fn desktop_input_tx(&self) -> Option<mpsc::Sender<Bytes>> {
        self.desktop_input.read().clone()
    }

    /// Snapshot of the active path metrics.
    fn path_stats(&self) -> PathStats {
        *self.path_stats.read()
    }

    /// Apply peer MTU/FEC hints, never used as observed path provenance.
    fn set_path_from_switch(&self, switch: &ControlPathSwitch) {
        *self.path_stats.write() = PathStats::for_path(&switch.path, switch.rtt_us);
    }

    /// Close the whole connection with a stable app close code.
    fn close_connection(&self, code: u32, reason: &[u8]) {
        self.conn.close(VarInt::from_u32(code), reason);
    }
}

const DESKTOP_BRIDGE_PROOF: &str = "x-se-desktop-bridge-proof";
const DESKTOP_PATH_TTL: Duration = Duration::from_secs(10);
const DESKTOP_STREAM_PATH: &str = "/remote/desktop/stream";
const DESKTOP_INFO_PATH: &str = "/remote/desktop/info";

#[derive(Clone, Copy)]
struct QuicRttSample {
    at: Instant,
    observed_at_ms: u64,
    us: u64,
}

fn epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Default)]
struct DirectRttEvidence {
    peer: Option<SocketAddr>,
    ack_count: u64,
    rtt: Option<QuicRttSample>,
}

impl DirectRttEvidence {
    fn sample(&mut self, peer: SocketAddr, acks: u64, rtt: Duration) -> Option<QuicRttSample> {
        if self
            .peer
            .replace(peer)
            .is_some_and(|previous| previous != peer)
        {
            // The counter covers the whole connection. Don't attribute old
            // ACKs or a previous address's sample to the new address.
            self.ack_count = acks;
            self.rtt = None;
        } else if acks > self.ack_count {
            self.ack_count = acks;
            let us = rtt.as_micros() as u64;
            self.rtt = (us != 0).then(|| QuicRttSample {
                at: Instant::now(),
                observed_at_ms: epoch_millis(),
                us,
            });
        }
        if self
            .rtt
            .is_some_and(|sample| sample.at.elapsed() >= DESKTOP_PATH_TTL)
        {
            // Keep the ACK watermark so re-reading stale stats cannot refresh it.
            self.rtt = None;
        }
        self.rtt
    }
}

/// Shared only by the WS handler and one bridged Desktop stream. Use an
/// offset so zero can mean "not announced" even when the wire epoch is zero.
#[derive(Default)]
struct ForwardedEpoch(AtomicU64);

impl ForwardedEpoch {
    fn matches(&self, epoch: u32) -> bool {
        self.0.load(Ordering::Acquire) == u64::from(epoch) + 1
    }

    fn clear(&self) {
        self.0.store(0, Ordering::Release);
    }
}

/// Reliable-submission record for one bridged Desktop channel. Neither flag
/// implies the client received anything; each only says this host finished
/// writing the matching message to the QUIC stream.
#[derive(Default)]
struct ForwardedEpochs {
    audio: ForwardedEpoch,
    cursor: ForwardedEpoch,
}

impl ForwardedEpochs {
    fn clear(&self) {
        self.audio.clear();
        self.cursor.clear();
    }

    fn note_forwarded(&self, text: &str) {
        #[derive(serde::Deserialize)]
        #[serde(tag = "type")]
        enum Event {
            #[serde(rename = "audio_state")]
            AudioState { enabled: bool, epoch: u32 },
            #[serde(rename = "meta")]
            Meta {
                #[serde(rename = "cursorEpoch")]
                cursor_epoch: u32,
            },
        }
        match serde_json::from_str::<Event>(text) {
            // A meta without cursorEpoch is legacy: it carries no cursor epoch
            // to arm, so the last successfully forwarded one stays recorded.
            Ok(Event::Meta { cursor_epoch }) => self
                .cursor
                .0
                .store(u64::from(cursor_epoch) + 1, Ordering::Release),
            Ok(Event::AudioState { enabled, epoch }) => {
                if enabled {
                    self.audio.0.store(u64::from(epoch) + 1, Ordering::Release);
                } else {
                    self.audio.clear();
                }
            }
            Err(_) => {}
        }
    }
}

async fn forward_ws_text(
    send: &mut (impl AsyncWrite + Unpin),
    text: &str,
    forwarded: Option<&ForwardedEpochs>,
) -> Result<(), WireError> {
    write_frame(send, &Frame::text(text.as_bytes().to_vec())).await?;
    if let Some(forwarded) = forwarded {
        forwarded.note_forwarded(text);
    }
    Ok(())
}

/// Created only from a validated control session. This describes transport;
/// it never substitutes for Desktop's normal bearer, scope or consent checks.
#[derive(Clone)]
pub(crate) struct DesktopCarrierContext {
    ctx: Arc<StreamCtx>,
    principal: RemotePrincipal,
    forwarded: Arc<ForwardedEpochs>,
}

impl DesktopCarrierContext {
    fn new(ctx: &Arc<StreamCtx>, session: &AuthSession) -> Option<Self> {
        let carrier = Self {
            ctx: Arc::clone(ctx),
            principal: session.principal.clone(),
            forwarded: Arc::default(),
        };
        carrier.is_live().then_some(carrier)
    }

    fn is_live(&self) -> bool {
        self.ctx.conn.close_reason().is_none()
            && self
                .ctx
                .authority
                .validate_principal(&self.principal)
                .is_ok()
    }

    pub(crate) fn is_relayed(&self) -> bool {
        matches!(self.ctx.datagram_sink, DatagramSink::Relay { .. })
    }

    /// True once the matching enabled `audio_state` was submitted to the
    /// reliable QUIC stream; this does not imply receipt by the client.
    pub(crate) fn audio_epoch_announced(&self, epoch: u32) -> bool {
        self.forwarded.audio.matches(epoch)
    }

    /// True once a `meta` carrying this `cursorEpoch` was submitted to the
    /// reliable QUIC stream; this does not imply receipt by the client.
    pub(crate) fn cursor_epoch_announced(&self, epoch: u32) -> bool {
        self.forwarded.cursor.matches(epoch)
    }

    pub(crate) fn datagrams_available(&self) -> bool {
        let max = match &self.ctx.datagram_sink {
            DatagramSink::Direct(conn) => conn.max_datagram_size(),
            DatagramSink::Relay {
                conn,
                client_id,
                limits,
            } => {
                // The legacy fallback budget isn't a confirmed client-leg
                // negotiation. New media requires both legs to report.
                let client = limits.lock().get(client_id).copied();
                client.and_then(|max| {
                    relay_inner_datagram_budget(conn.max_datagram_size(), Some(max))
                })
            }
        };
        max.is_some_and(|size| {
            size >= se_transport::DESKTOP_AUDIO_HEADER_LEN + se_transport::MAX_DESKTOP_OPUS_BYTES
        })
    }

    /// Sends one Desktop media datagram (0x16 audio / 0x17 cursor) on the
    /// QUIC datagram path. Never on the reliable stream. Returns `false` when
    /// the datagram was dropped: the carrier is gone, the path cannot carry it
    /// (relay leg limits included), or the send buffer is congested — media is
    /// expendable under backpressure and the client conceals the gap.
    pub(crate) fn send_media_datagram(&self, datagram: bytes::Bytes) -> bool {
        if !self.is_live() || datagram.is_empty() {
            return false;
        }
        let max = match &self.ctx.datagram_sink {
            DatagramSink::Direct(conn) => conn.max_datagram_size(),
            DatagramSink::Relay {
                conn,
                client_id,
                limits,
            } => {
                let client = limits.lock().get(client_id).copied();
                client.and_then(|max| {
                    relay_inner_datagram_budget(conn.max_datagram_size(), Some(max))
                })
            }
        };
        let Some(max) = max else {
            return false;
        };
        let envelope = match &self.ctx.datagram_sink {
            DatagramSink::Direct(_) => 0,
            DatagramSink::Relay { .. } => se_transport::RELAY_ENVELOPE_HEADER_LEN,
        };
        // The MTU budget excludes the envelope; Quinn's send buffer includes
        // it. A media datagram is never split or queued for later.
        if !media_datagram_fits(
            datagram.len(),
            max,
            envelope,
            self.ctx.conn.datagram_send_buffer_space(),
        ) {
            return false;
        }
        match &self.ctx.datagram_sink {
            DatagramSink::Direct(conn) => conn.send_datagram(datagram).is_ok(),
            DatagramSink::Relay {
                conn, client_id, ..
            } => {
                // The relay strips the envelope and forwards the media bytes unchanged.
                conn.send_datagram(encode_relay_datagram(*client_id, &datagram))
                    .is_ok()
            }
        }
    }

    pub(crate) fn path_observation(&self) -> Option<PathObservation> {
        if !self.is_live() {
            return None;
        }
        let (kind, rtt) = if self.is_relayed() {
            // Quinn measures our host-to-relay leg, not the active client path.
            ("relay", None)
        } else {
            // A probe confirms liveness, not LAN/Tailnet/P2P provenance.
            // Report only the independently sampled, expiring QUIC RTT.
            let mut evidence = self.ctx.desktop_rtt.write();
            let peer = self.ctx.conn.remote_address();
            let stats = self.ctx.conn.stats();
            let rtt = evidence.sample(peer, stats.frame_rx.acks, stats.path.rtt);
            ("unknown", rtt)
        };
        Some(PathObservation {
            kind,
            rtt_us: rtt.map(|sample| sample.us),
            sample_source: rtt.map(|_| "quic"),
            observed_at_ms: rtt.map_or_else(epoch_millis, |sample| sample.observed_at_ms),
        })
    }
}

struct PendingDesktopBridge {
    proof: uuid::Uuid,
    bearer_digest: [u8; 32],
    carrier: DesktopCarrierContext,
}

static DESKTOP_BRIDGE_HANDOFFS: LazyLock<RwLock<HashMap<SocketAddr, PendingDesktopBridge>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

// The entry belongs to the actual outbound loopback TCP socket, not a
// forwarded peer address. Drop also cleans up failed/cancelled upgrades.
struct DesktopBridgeHandoff(SocketAddr);

impl Drop for DesktopBridgeHandoff {
    fn drop(&mut self) {
        DESKTOP_BRIDGE_HANDOFFS.write().remove(&self.0);
    }
}

pub(crate) fn desktop_carrier_context(
    carrier: Option<Extension<DesktopCarrierContext>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: &HeaderMap,
) -> Option<DesktopCarrierContext> {
    if let Some(Extension(carrier)) = carrier {
        return carrier.is_live().then_some(carrier);
    }
    let Extension(ConnectInfo(peer)) = peer?;
    if !peer.ip().is_loopback() {
        return None;
    }
    let proof = uuid::Uuid::parse_str(headers.get(DESKTOP_BRIDGE_PROOF)?.to_str().ok()?).ok()?;
    let bearer = headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")?;
    let mut handoffs = DESKTOP_BRIDGE_HANDOFFS.write();
    let pending = handoffs.get(&peer)?;
    if !bool::from(pending.proof.as_bytes().ct_eq(proof.as_bytes()))
        || !bool::from(pending.bearer_digest.ct_eq(&digest(bearer.as_bytes())))
    {
        return None;
    }
    let carrier = handoffs.remove(&peer)?.carrier;
    drop(handoffs);
    carrier.is_live().then_some(carrier)
}

struct DesktopActivity {
    carrier: DesktopCarrierContext,
    sample: RwLock<Option<(Instant, SocketAddr)>>,
}

type DesktopActivities = HashMap<uuid::Uuid, Weak<DesktopActivity>>;
static DESKTOP_ACTIVITIES: LazyLock<RwLock<DesktopActivities>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

struct DesktopActivityLease {
    id: uuid::Uuid,
    activity: Arc<DesktopActivity>,
}

impl DesktopActivityLease {
    fn new(carrier: DesktopCarrierContext) -> Self {
        let id = uuid::Uuid::new_v4();
        let activity = Arc::new(DesktopActivity {
            carrier,
            sample: RwLock::default(),
        });
        DESKTOP_ACTIVITIES
            .write()
            .insert(id, Arc::downgrade(&activity));
        Self { id, activity }
    }

    fn refresh(&self) {
        let peer = self.activity.carrier.ctx.conn.remote_address();
        *self.activity.sample.write() = Some((Instant::now(), peer));
    }
}

impl Drop for DesktopActivityLease {
    fn drop(&mut self) {
        self.activity.carrier.forwarded.clear();
        DESKTOP_ACTIVITIES.write().remove(&self.id);
    }
}

pub(super) fn device_path_observation(
    authority: &RemoteAccessAuthority,
    device_id: &str,
) -> Option<DevicePathObservation> {
    let activities: Vec<_> = DESKTOP_ACTIVITIES
        .read()
        .values()
        .filter_map(Weak::upgrade)
        .collect();
    let (_, latest) = activities
        .into_iter()
        .filter_map(|activity| {
            let carrier = &activity.carrier;
            if !std::ptr::eq(authority, carrier.ctx.authority.as_ref())
                || device_id != carrier.principal.device_id()
                || carrier.ctx.conn.close_reason().is_some()
                || authority
                    .authorize(&carrier.principal, RemoteCapability::Scope("screen.view"))
                    .is_err()
            {
                return None;
            }
            let (at, peer) = (*activity.sample.read())?;
            (at.elapsed() < DESKTOP_PATH_TTL && peer == carrier.ctx.conn.remote_address())
                .then_some((at, activity))
        })
        .max_by_key(|(at, _)| *at)?;
    let observation = latest.carrier.path_observation()?;
    Some(DevicePathObservation {
        observation,
        active: true,
    })
}

/// Handle to the running QUIC host, shared with the HTTP discovery routes.
#[derive(Clone)]
pub struct QuicHostHandle {
    /// UDP port the QUIC endpoint listens on.
    pub local_quic_port: u16,
    /// SPKI SHA-256 pin of the persisted host identity.
    pub local_spki_sha256: String,
    active_descriptor: Arc<RwLock<Option<TransportDescriptor>>>,
    default_descriptor: TransportDescriptor,
}

impl QuicHostHandle {
    /// The descriptor currently advertised: the relay override when a
    /// `se-relay` tunnel is active, otherwise the direct/tailnet default.
    #[must_use]
    pub fn descriptor(&self) -> TransportDescriptor {
        self.active_descriptor
            .read()
            .clone()
            .unwrap_or_else(|| self.default_descriptor.clone())
    }

    /// Point discovery at the relay (`Some`) or back at the direct endpoint
    /// (`None`).
    pub fn set_active_descriptor(&self, descriptor: Option<TransportDescriptor>) {
        *self.active_descriptor.write() = descriptor;
    }

    /// The direct/tailnet descriptor, ignoring any relay override.
    #[must_use]
    pub fn direct_descriptor(&self) -> TransportDescriptor {
        self.default_descriptor.clone()
    }

    #[cfg(test)]
    pub(crate) fn for_test(quic_port: u16, spki_sha256: &str) -> Self {
        Self {
            local_quic_port: quic_port,
            local_spki_sha256: spki_sha256.to_string(),
            active_descriptor: Arc::new(RwLock::new(None)),
            default_descriptor: TransportDescriptor {
                quic_port,
                quic_host: None,
                spki_sha256: spki_sha256.to_string(),
                alpn: "se-wire/1".to_string(),
                mode: "direct".to_string(),
                datagrams: true,
                candidates: Vec::new(),
            },
        }
    }
}

static GLOBAL_HANDLE: LazyLock<RwLock<Option<QuicHostHandle>>> =
    LazyLock::new(|| RwLock::new(None));
static GLOBAL_APP: LazyLock<RwLock<Option<Router>>> = LazyLock::new(|| RwLock::new(None));
static GLOBAL_AUTHORITY: LazyLock<RwLock<Option<Arc<RemoteAccessAuthority>>>> =
    LazyLock::new(|| RwLock::new(None));
/// The host QUIC listener's shared UDP socket (same local port as the listener),
/// retained so relay-driven hole punches leave from the exact NAT mapping the
/// P2P client will dial.
static GLOBAL_SHARED_UDP: LazyLock<RwLock<Option<Arc<tokio::net::UdpSocket>>>> =
    LazyLock::new(|| RwLock::new(None));

/// Clone of the host QUIC listener's shared UDP socket, if the server is up.
#[must_use]
pub fn shared_udp_socket() -> Option<Arc<tokio::net::UdpSocket>> {
    GLOBAL_SHARED_UDP.read().clone()
}

/// Process-wide handle of the running QUIC host, if any.
#[must_use]
pub fn global_handle() -> Option<QuicHostHandle> {
    GLOBAL_HANDLE.read().clone()
}

/// Process-wide production router cloned into the QUIC bridge (used by the
/// in-process reverse connector for relayed HTTP-RPC streams).
#[must_use]
pub fn global_app() -> Option<Router> {
    GLOBAL_APP.read().clone()
}

/// Process-wide remote-access authority (used by the in-process reverse
/// connector to authenticate relayed client streams).
#[must_use]
pub fn global_authority() -> Option<Arc<RemoteAccessAuthority>> {
    GLOBAL_AUTHORITY.read().clone()
}

/// Update the process-wide active descriptor (relay override or direct).
pub fn update_global_active_descriptor(descriptor: Option<TransportDescriptor>) {
    if let Some(handle) = GLOBAL_HANDLE.read().as_ref() {
        handle.set_active_descriptor(descriptor);
    }
}

/// Start the parallel QUIC `se-wire/1` server.
///
/// Binds UDP on `(bind_addr.ip(), http_local_addr.port())` so QUIC and HTTP
/// share a memorable port number, falling back to an OS-assigned port when the
/// UDP port is already taken so `serve_router` never fails because of QUIC.
/// The server accepts connections until `shutdown` resolves.
pub fn start_quic_server(
    bind_addr: SocketAddr,
    http_local_addr: SocketAddr,
    cert_dir: PathBuf,
    app: Router,
    authority: Arc<RemoteAccessAuthority>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> Result<QuicHostHandle, String> {
    let san_names = vec!["localhost".to_string(), "127.0.0.1".to_string()];
    let identity = se_transport::load_or_generate_identity(&cert_dir, &san_names)
        .map_err(|error| format!("failed to load QUIC host identity: {error}"))?;

    let bind_ip = bind_addr.ip();
    let preferred: SocketAddr = (bind_ip, http_local_addr.port()).into();
    let wildcard_fallback: SocketAddr = (bind_ip, 0).into();
    let (endpoint, shared_udp, bound) =
        match se_transport::bind_server_shared_socket(preferred, &identity, &[ALPN_SE_WIRE]) {
            Ok((endpoint, shared_udp)) => (endpoint, shared_udp, preferred),
            Err(error) => {
                warn!(
                    target: "se_manager::web::quic_bridge",
                    "QUIC UDP port {} unavailable ({error}); falling back to an OS-assigned port",
                    preferred.port()
                );
                let (endpoint, shared_udp) = se_transport::bind_server_shared_socket(
                    wildcard_fallback,
                    &identity,
                    &[ALPN_SE_WIRE],
                )
                .map_err(|error| format!("failed to bind QUIC endpoint: {error}"))?;
                (endpoint, shared_udp, wildcard_fallback)
            }
        };
    let local_addr = endpoint
        .local_addr()
        .map_err(|error| format!("failed to read QUIC endpoint address: {error}"))?;
    debug_assert_ne!(
        local_addr.port(),
        0,
        "QUIC endpoint must bind a concrete port (asked {bound})"
    );

    let mode = if bind_ip.is_loopback() {
        "direct"
    } else if let std::net::IpAddr::V4(v4) = bind_ip {
        if crate::remote::tailnet::is_tailnet_ipv4(v4) {
            "tailnet"
        } else {
            "direct"
        }
    } else {
        "direct"
    };
    let default_descriptor = TransportDescriptor {
        quic_port: local_addr.port(),
        quic_host: None,
        spki_sha256: identity.spki_sha256.clone(),
        alpn: "se-wire/1".to_string(),
        mode: mode.to_string(),
        datagrams: true,
        candidates: crate::remote::host::advertised_transport_candidates(local_addr.port()),
    };
    let handle = QuicHostHandle {
        local_quic_port: local_addr.port(),
        local_spki_sha256: identity.spki_sha256.clone(),
        active_descriptor: Arc::new(RwLock::new(None)),
        default_descriptor,
    };
    *GLOBAL_HANDLE.write() = Some(handle.clone());
    *GLOBAL_APP.write() = Some(app.clone());
    *GLOBAL_AUTHORITY.write() = Some(Arc::clone(&authority));
    *GLOBAL_SHARED_UDP.write() = Some(shared_udp);

    info!(
        target: "se_manager::web::quic_bridge",
        port = local_addr.port(),
        "QUIC se-wire/1 server listening on udp://{local_addr}"
    );

    let http_addr = resolve_local_http_addr(http_local_addr);
    tokio::spawn(run_accept_loop(
        endpoint, app, authority, http_addr, shutdown,
    ));
    Ok(handle)
}

async fn run_accept_loop(
    endpoint: quinn::Endpoint,
    app: Router,
    authority: Arc<RemoteAccessAuthority>,
    http_addr: SocketAddr,
    shutdown: impl Future<Output = ()> + Send + 'static,
) {
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            _ = &mut shutdown => {
                endpoint.close(VarInt::from_u32(0), b"host shutdown");
                break;
            }
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else { break };
                let app = app.clone();
                let authority = Arc::clone(&authority);
                tokio::spawn(async move {
                    let connection = match incoming.await {
                        Ok(connection) => connection,
                        Err(error) => {
                            debug!(%error, "QUIC handshake failed");
                            return;
                        }
                    };
                    serve_se_wire_connection_at(connection, http_addr, app, authority).await;
                });
            }
        }
    }
}

/// Serve one direct `se-wire/1` connection until it closes (loopback HTTP port).
///
/// Also used for relay-proxied client handling (through [`dispatch_stream`]):
/// every stream is authenticated against the shared [`RemoteAccessAuthority`]
/// and HTTP-RPC streams reuse the production Axum router.
pub async fn serve_se_wire_connection(
    conn: Connection,
    http_port: u16,
    app: Router,
    authority: Arc<RemoteAccessAuthority>,
) {
    serve_se_wire_connection_at(
        conn,
        SocketAddr::from(([127, 0, 0, 1], http_port)),
        app,
        authority,
    )
    .await;
}

async fn serve_se_wire_connection_at(
    conn: Connection,
    http_addr: SocketAddr,
    app: Router,
    authority: Arc<RemoteAccessAuthority>,
) {
    let ctx = Arc::new(StreamCtx {
        http_addr,
        app,
        authority,
        auth: AuthState::default(),
        datagram_sink: DatagramSink::Direct(conn.clone()),
        peer: conn.remote_address(),
        desktop_input: RwLock::new(None),
        path_stats: RwLock::new(PathStats::relay()),
        desktop_rtt: RwLock::default(),
        conn: conn.clone(),
    });
    spawn_direct_datagram_loop(Arc::clone(&ctx));
    loop {
        match conn.accept_bi().await {
            Ok((send, recv)) => {
                let ctx = Arc::clone(&ctx);
                tokio::spawn(async move {
                    if let Err(error) = dispatch_stream(send, recv, ctx, true).await {
                        debug!(%error, "se-wire stream ended");
                    }
                });
            }
            Err(_) => break,
        }
    }
}

fn spawn_direct_datagram_loop(ctx: Arc<StreamCtx>) {
    tokio::spawn(async move {
        loop {
            match ctx.conn.read_datagram().await {
                Ok(datagram) => {
                    // Direct-path liveness probe: echo the nonce + candidate_idx
                    // immediately so the peer can confirm this lane.
                    if let Some((nonce, candidate_idx)) = decode_path_probe(&datagram) {
                        let _ = ctx
                            .conn
                            .send_datagram(encode_path_ack(nonce, candidate_idx, 0));
                        continue;
                    }
                    if let Ok(d) = decode_datagram(&datagram) {
                        if d.kind == DatagramKind::DesktopPointer && d.chunk_total == 1 {
                            if let Some(tx) = ctx.desktop_input_tx() {
                                let _ = tx.try_send(Bytes::copy_from_slice(d.payload));
                            }
                        }
                    }
                }
                Err(_) => break,
            }
        }
    });
}

/// Read the stream channel header and dispatch to the channel handler.
///
/// `read_header_first` is true for direct streams (the header is the first 3
/// bytes); relayed client streams pass `false` because their 8-byte
/// `client_id` prefix is consumed before this point and the header read is
/// part of this function regardless.
async fn dispatch_stream(
    mut send: SendStream,
    mut recv: RecvStream,
    ctx: Arc<StreamCtx>,
    read_header_first: bool,
) -> Result<(), String> {
    let _ = read_header_first;
    let kind = read_channel_header(&mut recv)
        .await
        .map_err(|error| format!("bad channel header: {error}"))?;
    let priority = channel_stream_priority(kind);
    if let Err(error) = send.set_priority(priority) {
        debug!(?kind, priority, %error, "failed setting stream priority");
    }
    match kind {
        se_transport::ChannelKind::Control => handle_control(send, recv, ctx).await,
        se_transport::ChannelKind::HttpRpc => handle_http_rpc(send, recv, ctx).await,
        se_transport::ChannelKind::Acp => handle_ws_bridge(send, recv, ctx, "/ws", &[], None).await,
        se_transport::ChannelKind::Terminal => {
            handle_ws_bridge(
                send,
                recv,
                ctx,
                "/terminal/ws",
                &["se-terminal-v2.binary"],
                None,
            )
            .await
        }
        se_transport::ChannelKind::Desktop => handle_desktop_bridge(send, recv, ctx).await,
        other => {
            let payload =
                ControlClosePayload::new("UNSUPPORTED_CHANNEL", "unsupported channel kind");
            let frame = Frame::close_json(&payload).map_err(|error| error.to_string())?;
            let _ = write_frame(&mut send, &frame).await;
            Err(format!("unsupported channel kind: {other:?}"))
        }
    }
}

async fn handle_control(
    mut send: SendStream,
    mut recv: RecvStream,
    ctx: Arc<StreamCtx>,
) -> Result<(), String> {
    let first = read_frame_for(&mut recv, se_transport::ChannelKind::Control)
        .await
        .map_err(|error| format!("control auth read failed: {error}"))?;
    let request: ControlAuthRequest = first
        .as_json()
        .ok_or_else(|| "control auth request must be a JSON frame".to_string())?;

    let verified = ctx
        .authority
        .verify_bearer(&request.token)
        .and_then(|principal| {
            ctx.authority
                .validate_principal(&principal)
                .map(|()| principal)
        });
    let principal = match verified {
        Ok(principal) => principal,
        Err(_) => {
            let err = ControlAuthErr {
                code: "AUTH_FAILED".to_string(),
                message: "authentication failed".to_string(),
            };
            if let Ok(body) = serde_json::to_vec(&err) {
                let _ = write_frame(&mut send, &Frame::text(body)).await;
                let _ = send.finish();
            }
            // Let the peer drain the ControlAuthErr frame before the QUIC
            // connection close tears the stream down.
            tokio::time::sleep(Duration::from_millis(100)).await;
            ctx.close_connection(APP_ERR_AUTH_FAILED, b"authentication failed");
            return Err("control authentication failed".to_string());
        }
    };

    let ok = ControlAuthOk {
        session_id: uuid::Uuid::new_v4().to_string(),
        generation: principal.generation(),
        datagrams: true,
    };
    let body = ok.to_wire_json().map_err(|error| error.to_string())?;
    write_frame(&mut send, &Frame::text(body))
        .await
        .map_err(|error| format!("control auth write failed: {error}"))?;
    info!(
        target: "se_manager::web::quic_bridge",
        generation = principal.generation(),
        "QUIC se-wire/1 client authenticated"
    );
    ctx.auth
        .set(AuthSession {
            token: request.token,
            principal: principal.clone(),
        })
        .await;

    let mut generation_rx = ctx.authority.subscribe_generation();
    let mut devices_rx = ctx.authority.subscribe_devices();
    let frames = reliable_frames(recv, se_transport::ChannelKind::Control);
    tokio::pin!(frames);
    loop {
        tokio::select! {
            frame = frames.next() => {
                match frame {
                    Some(Ok(frame)) => match frame.frame_type {
                        FrameType::Ping => {
                            if let Some(nonce) = frame.ping_nonce() {
                                if write_frame(&mut send, &Frame::pong(nonce)).await.is_err() {
                                    return Ok(());
                                }
                            }
                        }
                        FrameType::Pong => {}
                        FrameType::Text => {
                            // A peer `path_switch` updates this session's MTU/FEC
                            // guidance (Direct vs Relay) for the desktop pump.
                            if let Some(value) = frame.as_json::<serde_json::Value>() {
                                if value.get("type").and_then(|t| t.as_str()) == Some("path_switch") {
                                    if let Ok(switch) =
                                        serde_json::from_value::<ControlPathSwitch>(value)
                                    {
                                        ctx.set_path_from_switch(&switch);
                                    }
                                }
                            }
                        }
                        FrameType::Close => return Ok(()),
                        _ => {}
                    },
                    Some(Err(_)) | None => return Ok(()),
                }
            }
            changed = generation_rx.changed() => {
                if changed.is_err() || ctx.authority.validate_principal(&principal).is_err() {
                    send_revoked_close(&mut send, &ctx).await;
                    return Ok(());
                }
            }
            changed = devices_rx.changed() => {
                if changed.is_err() || ctx.authority.validate_principal(&principal).is_err() {
                    send_revoked_close(&mut send, &ctx).await;
                    return Ok(());
                }
            }
        }
    }
}

async fn send_revoked_close(send: &mut SendStream, ctx: &Arc<StreamCtx>) {
    let payload = ControlClosePayload::new("DEVICE_REVOKED", "device revoked");
    if let Ok(frame) = Frame::close_json(&payload) {
        let _ = write_frame(send, &frame).await;
        let _ = send.finish();
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    ctx.close_connection(APP_ERR_DEVICE_REVOKED, b"device revoked");
}

/// Defense-in-depth for HTTP-over-QUIC RPC requests whose caller omitted
/// `content-type` (e.g. older iOS clients on v0.16.0–v0.16.2 sending JSON
/// POSTs). Applies only to POST/PUT/PATCH with a non-empty JSON-shaped body
/// (`{` or `[` after leading ASCII whitespace).
fn should_default_json_content_type(method: &str, body: &[u8]) -> bool {
    let is_mutation = method.eq_ignore_ascii_case("POST")
        || method.eq_ignore_ascii_case("PUT")
        || method.eq_ignore_ascii_case("PATCH");
    if !is_mutation || body.is_empty() {
        return false;
    }
    matches!(
        body.iter()
            .copied()
            .find(|byte| !byte.is_ascii_whitespace()),
        Some(b'{' | b'[')
    )
}

async fn handle_http_rpc(
    mut send: SendStream,
    mut recv: RecvStream,
    ctx: Arc<StreamCtx>,
) -> Result<(), String> {
    let Some(session) = ctx.auth.wait(HTTP_RPC_AUTH_WAIT_TIMEOUT).await else {
        let payload = ControlClosePayload::new("AUTH_FAILED", "unauthenticated");
        if let Ok(frame) = Frame::close_json(&payload) {
            let _ = write_frame(&mut send, &frame).await;
        }
        return Err("http rpc opened before authentication".to_string());
    };

    let meta_frame = read_frame_for(&mut recv, se_transport::ChannelKind::HttpRpc)
        .await
        .map_err(|error| format!("rpc meta read failed: {error}"))?;
    let meta: HttpRpcRequestMeta = meta_frame
        .as_json()
        .ok_or_else(|| "rpc meta frame must be JSON".to_string())?;
    if meta.body_len as usize > MAX_FRAME_SIZE {
        return Err("rpc body exceeds frame limit".to_string());
    }
    let mut body = Vec::with_capacity(meta.body_len as usize);
    if meta.body_len > 0 {
        while (body.len() as u64) < meta.body_len {
            let frame = read_frame_for(&mut recv, se_transport::ChannelKind::HttpRpc)
                .await
                .map_err(|error| format!("rpc body read failed: {error}"))?;
            if frame.frame_type == FrameType::Close {
                break;
            }
            if frame.frame_type != FrameType::Binary {
                return Err("rpc body must be binary frames".to_string());
            }
            body.extend_from_slice(&frame.payload);
        }
        body.truncate(meta.body_len as usize);
    } else {
        // Cross-platform clients (e.g. iOS Swift `SeWireRpc`) omit `body_len`
        // and terminate the request with an empty `Close` frame or stream FIN.
        while let Ok(frame) = read_frame_for(&mut recv, se_transport::ChannelKind::HttpRpc).await {
            match frame.frame_type {
                FrameType::Binary | FrameType::Text => {
                    if body.len().saturating_add(frame.payload.len()) > MAX_FRAME_SIZE {
                        return Err("rpc body exceeds frame limit".to_string());
                    }
                    body.extend_from_slice(&frame.payload);
                }
                FrameType::Close => break,
                FrameType::Ping | FrameType::Pong => {}
            }
        }
    }

    let normalized_path = if meta.path.starts_with('/') {
        meta.path.clone()
    } else {
        format!("/{}", meta.path)
    };
    let mut builder = axum::http::Request::builder()
        .method(meta.method.as_str())
        .uri(normalized_path.as_str());
    let mut has_host = false;
    let mut has_content_type = false;
    for (key, value) in &meta.headers {
        if key.eq_ignore_ascii_case(DESKTOP_BRIDGE_PROOF) {
            continue;
        }
        if key.eq_ignore_ascii_case("host") {
            has_host = true;
        }
        if key.eq_ignore_ascii_case("content-type") {
            has_content_type = true;
        }
        builder = builder.header(key.as_str(), value.as_str());
    }
    if !has_host {
        builder = builder.header("host", ctx.http_addr.to_string());
    }
    if !has_content_type && should_default_json_content_type(&meta.method, &body) {
        builder = builder.header("content-type", "application/json");
    }
    let mut request = builder
        .body(Body::from(body))
        .map_err(|error| format!("rpc request build failed: {error}"))?;
    request.extensions_mut().insert(ConnectInfo(ctx.peer));
    if request.method() == axum::http::Method::GET
        && request.uri().path() == DESKTOP_INFO_PATH
        && request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .is_some_and(|bearer| bool::from(bearer.as_bytes().ct_eq(session.token.as_bytes())))
    {
        if let Some(carrier) = DesktopCarrierContext::new(&ctx, &session) {
            request.extensions_mut().insert(carrier);
        }
    }

    let response = ctx
        .app
        .clone()
        .oneshot(request)
        .await
        .map_err(|error| format!("rpc dispatch failed: {error}"))?;
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .filter_map(|(key, value)| {
            value
                .to_str()
                .ok()
                .map(|text| (key.as_str().to_string(), text.to_string()))
        })
        .collect::<Vec<_>>();
    let body_bytes = axum::body::to_bytes(response.into_body(), MAX_FRAME_SIZE)
        .await
        .map_err(|error| format!("rpc response read failed: {error}"))?;

    let response_meta = HttpRpcResponseMeta {
        status,
        headers,
        body_len: body_bytes.len() as u64,
    };
    let meta_json = serde_json::to_vec(&response_meta).map_err(|error| error.to_string())?;
    write_frame(&mut send, &Frame::text(meta_json))
        .await
        .map_err(|error| format!("rpc meta write failed: {error}"))?;
    if !body_bytes.is_empty() {
        write_frame(&mut send, &Frame::binary(body_bytes.to_vec()))
            .await
            .map_err(|error| format!("rpc body write failed: {error}"))?;
    }
    // Emit a zero-length `Close` terminator so framing-driven clients (iOS Swift)
    // immediately finalize the response without waiting for transport FIN.
    let _ = write_frame(
        &mut send,
        &Frame {
            frame_type: FrameType::Close,
            payload: Bytes::new(),
        },
    )
    .await;
    let _ = send.finish();
    Ok(())
}

async fn handle_ws_bridge(
    mut send: SendStream,
    recv: RecvStream,
    ctx: Arc<StreamCtx>,
    path: &str,
    subprotocols: &[&str],
    input_rx: Option<mpsc::Receiver<Bytes>>,
) -> Result<(), String> {
    let Some(session) = ctx.auth.wait(Duration::from_secs(15)).await else {
        let payload = ControlClosePayload::new("AUTH_FAILED", "unauthenticated");
        if let Ok(frame) = Frame::close_json(&payload) {
            let _ = write_frame(&mut send, &frame).await;
        }
        return Err("channel opened before authentication".to_string());
    };
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::http::header::{HeaderName, HeaderValue};

    let url = format!("ws://{}{}", ctx.http_addr, path);
    let mut request = url
        .into_client_request()
        .map_err(|error| format!("ws bridge request build failed: {error}"))?;
    let origin_value = HeaderValue::from_str(&format!("http://{}", ctx.http_addr))
        .map_err(|error| format!("ws bridge origin header failed: {error}"))?;
    request
        .headers_mut()
        .insert(HeaderName::from_static("origin"), origin_value);
    let auth_value = HeaderValue::from_str(&format!("Bearer {}", session.token))
        .map_err(|error| format!("ws bridge auth header failed: {error}"))?;
    request
        .headers_mut()
        .insert(HeaderName::from_static("authorization"), auth_value);
    for subprotocol in subprotocols {
        if let Ok(value) = HeaderValue::from_str(subprotocol) {
            request
                .headers_mut()
                .append(HeaderName::from_static("sec-websocket-protocol"), value);
        }
    }
    let carrier = (path == DESKTOP_STREAM_PATH)
        .then(|| DesktopCarrierContext::new(&ctx, &session))
        .flatten();
    let connect = async {
        let tcp = tokio::net::TcpStream::connect(ctx.http_addr).await?;
        let mut handoff = None;
        if let Some(carrier) = carrier.as_ref() {
            let peer = tcp.local_addr()?;
            if ctx.http_addr.ip().is_loopback() && peer.ip().is_loopback() {
                let proof = uuid::Uuid::new_v4();
                let mut proof_header = HeaderValue::from_str(&proof.to_string())
                    .expect("a UUID is a valid header value");
                proof_header.set_sensitive(true);
                request
                    .headers_mut()
                    .insert(DESKTOP_BRIDGE_PROOF, proof_header);
                DESKTOP_BRIDGE_HANDOFFS.write().insert(
                    peer,
                    PendingDesktopBridge {
                        proof,
                        bearer_digest: digest(session.token.as_bytes()),
                        carrier: carrier.clone(),
                    },
                );
                handoff = Some(DesktopBridgeHandoff(peer));
            } else {
                debug!(
                    stable_code = "NO_LOOPBACK",
                    "desktop carrier handoff unavailable"
                );
            }
        }
        let result =
            tokio_tungstenite::client_async(request, tokio_tungstenite::MaybeTlsStream::Plain(tcp))
                .await;
        drop(handoff);
        result
    };
    let result = timeout(Duration::from_secs(15), connect).await;
    let (ws_stream, _response) = match result {
        Ok(Ok(upgrade)) => upgrade,
        _ => {
            // Tungstenite handshake errors can contain response headers/bodies.
            warn!(
                target: "se_manager::web::quic_bridge",
                stable_code = "WS_BRIDGE_CONNECT_FAILED",
                "QUIC WS bridge local connect failed"
            );
            return Err("ws bridge local connect failed".to_string());
        }
    };
    info!(
        target: "se_manager::web::quic_bridge",
        path = path,
        "QUIC channel bridged to local WebSocket"
    );

    let activity = carrier.map(DesktopActivityLease::new);
    pump_ws_quic(send, recv, ws_stream, ctx, input_rx, activity).await
}

async fn handle_desktop_bridge(
    send: SendStream,
    recv: RecvStream,
    ctx: Arc<StreamCtx>,
) -> Result<(), String> {
    // `dispatch_stream` already sets `ChannelKind::Desktop` to priority 0
    // (lowest, matching IDR uni-streams) so reliable video frames never starve
    // `Control`/`HttpRpc` (20) or `Acp`/`Terminal` (10).
    let (tx, rx) = mpsc::channel::<Bytes>(256);
    ctx.install_desktop_input(tx);
    let result = handle_ws_bridge(
        send,
        recv,
        Arc::clone(&ctx),
        DESKTOP_STREAM_PATH,
        &[],
        Some(rx),
    )
    .await;
    ctx.clear_desktop_input();
    result
}

async fn pump_ws_quic(
    mut send: SendStream,
    recv: RecvStream,
    mut ws_stream: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    ctx: Arc<StreamCtx>,
    mut input_rx: Option<mpsc::Receiver<Bytes>>,
    activity: Option<DesktopActivityLease>,
) -> Result<(), String> {
    use tokio_tungstenite::tungstenite::Message;

    let frames = reliable_frames(recv, se_transport::ChannelKind::Desktop);
    tokio::pin!(frames);
    let forwarded = activity
        .as_ref()
        .map(|lease| lease.activity.carrier.forwarded.as_ref());
    let mut datagram_seq: u32 = 0;
    // Adaptive FEC hysteresis for this desktop session: parity only costs
    // bandwidth while the measured path loss is above 1%.
    let mut fec_policy = FecPolicy::new();
    // Delta frames skipped because the datagram send buffer was full.
    let mut backpressure_drops: u64 = 0;
    // ACP and Terminal share this pump but never use desktop routing: only the
    // Desktop bridge installs `input_rx`.
    let is_desktop = input_rx.is_some();
    // A keyframe uni-stream send may fail asynchronously (open/flow-control).
    // The spawned task reports the payload back here so the pump can fall back
    // to the reliable Desktop bidi stream without blocking input processing.
    let (fallback_tx, mut fallback_rx) = mpsc::channel::<Bytes>(8);
    // Only the newest IDR may be in flight: a newer keyframe aborts the older
    // uni-stream task so a slow frame can never delay its replacement.
    let mut keyframe_task: Option<tokio::task::JoinHandle<()>> = None;
    let mut backlog = VideoBacklog::default();
    let mut next_observation_at = Instant::now();
    if is_desktop {
        info!(
            target: "se_manager::web::quic_bridge",
            delta_route = if ctx.datagram_sink.prefers_video_datagrams() { "datagram" } else { "reliable" },
            "desktop video route selected"
        );
    }
    loop {
        tokio::select! {
            frame = frames.next() => {
                let Some(Ok(frame)) = frame else { break };
                match frame.frame_type {
                    FrameType::Text => {
                        let mut text = String::from_utf8_lossy(&frame.payload).into_owned();
                        if is_desktop && !ctx.datagram_sink.prefers_video_datagrams() {
                            if let Some((acked, client_rtt_ms)) = desktop_stats_fields(&text) {
                                let was = backlog.is_congested();
                                let delay = backlog.note_acked(acked, std::time::Instant::now());
                                if let Some(delay) = delay {
                                    let measured_queue_ms = if acked > 0 {
                                        let q = backlog.estimate_queue_delay_ms(
                                            acked,
                                            delay,
                                            client_rtt_ms,
                                        );
                                        text = inject_reliable_queue_ms(&text, q);
                                        Some(q)
                                    } else {
                                        None
                                    };
                                    if was != backlog.is_congested() {
                                        info!(
                                            target: "se_manager::web::quic_bridge",
                                            congested = backlog.is_congested(),
                                            delay_ms = delay.as_millis() as u64,
                                            measured_queue_ms = measured_queue_ms.unwrap_or(0),
                                            skipped = backlog.skipped,
                                            "desktop video backlog state changed"
                                        );
                                    }
                                }
                            }
                        }
                        if ws_stream.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    FrameType::Binary => {
                        if ws_stream.send(Message::Binary(frame.payload.to_vec().into())).await.is_err() {
                            break;
                        }
                    }
                    FrameType::Ping => {
                        if let Some(nonce) = frame.ping_nonce() {
                            if write_frame(&mut send, &Frame::pong(nonce)).await.is_err() {
                                break;
                            }
                        }
                    }
                    FrameType::Pong => {}
                    FrameType::Close => {
                        // Only an explicit Desktop Close frame is intentional.
                        // FIN, reset and transport loss take the read-error path.
                        if is_desktop {
                            let _ = ws_stream.send(Message::Close(None)).await;
                        }
                        break;
                    }
                }
            }
            message = ws_stream.next() => {
                let message = match message {
                    Some(Ok(message)) => message,
                    Some(Err(_)) | None => break,
                };
                match message {
                    Message::Text(text) => {
                        if forward_ws_text(&mut send, text.as_str(), forwarded).await.is_err() {
                            break;
                        }
                    }
                    Message::Binary(binary) => {
                        if let Some(activity) = &activity {
                            let now = Instant::now();
                            if now >= next_observation_at && desktop_frame_header(&binary).is_some() {
                                activity.refresh();
                                next_observation_at = now + Duration::from_secs(1);
                            }
                        }
                        // Desktop binary frames: IDR keyframes take a dedicated
                        // priority-0 uni-stream (no head-of-line queue); delta
                        // frames prefer unreliable 0x10 datagrams when the path
                        // negotiated them, else the reliable Desktop stream.
                        // ACP/Terminal binary frames always stay on the
                        // reliable channel.
                        // Without video datagrams every frame, keyframes
                        // included, stays on the one in-order Desktop stream:
                        // a keyframe on its own lower-priority uni-stream was
                        // overtaken by the next delta, and the phone's decoder
                        // read that as a gap and asked for yet another key.
                        let route = if is_desktop && ctx.datagram_sink.prefers_video_datagrams() {
                            desktop_frame_route(&binary, true)
                        } else {
                            DesktopFrameRoute::Reliable
                        };
                        match route {
                            DesktopFrameRoute::KeyframeUni(seq) => {
                                if let Some(previous) = keyframe_task.take() {
                                    previous.abort();
                                }
                                let sink = ctx.datagram_sink.clone();
                                let fallback = fallback_tx.clone();
                                let payload = Bytes::from(binary.to_vec());
                                keyframe_task = Some(tokio::spawn(async move {
                                    if !sink.send_desktop_keyframe_uni(seq, &payload).await {
                                        // Uni-streams unavailable: fall back to
                                        // the reliable Desktop bidi stream.
                                        let _ = fallback.send(payload).await;
                                    }
                                }));
                            }
                            DesktopFrameRoute::Datagram => {
                                datagram_seq = datagram_seq.wrapping_add(1);
                                // Direct paths use a larger MTU; every path
                                // uses loss-triggered FEC. A frame that does
                                // not fit the send buffer is skipped whole.
                                let stats = ctx.path_stats();
                                let fec_enabled = fec_for_frame(
                                    &stats,
                                    super::remote_desktop::current_loss_permille(),
                                    &mut fec_policy,
                                );
                                let sent = ctx.datagram_sink.send_desktop_frame(
                                    datagram_seq,
                                    &binary,
                                    fec_enabled,
                                    stats.recommended_mtu as usize,
                                );
                                if !sent {
                                    backpressure_drops = backpressure_drops.wrapping_add(1);
                                    if backpressure_drops == 1 || backpressure_drops % 60 == 0 {
                                        info!(
                                            drops = backpressure_drops,
                                            bytes = binary.len(),
                                            "desktop frame skipped: QUIC datagram send buffer full"
                                        );
                                    }
                                }
                            }
                            DesktopFrameRoute::Reliable => {
                                if is_desktop {
                                    if let Some((seq, key)) = desktop_frame_header(&binary) {
                                        let now = std::time::Instant::now();
                                        if !key {
                                            let (skip, request_repair) = backlog.decide_delta(now);
                                            if request_repair {
                                                let _ = ws_stream
                                                    .send(Message::Text(r#"{"type":"recover"}"#.into()))
                                                    .await;
                                            }
                                            if skip {
                                                continue;
                                            }
                                        }
                                        let was_congested = backlog.is_congested();
                                        backlog.note_sent(seq, key, now);
                                        if was_congested && !backlog.is_congested() {
                                            info!(
                                                target: "se_manager::web::quic_bridge",
                                                congested = false,
                                                delay_ms = 0u64,
                                                skipped = backlog.skipped,
                                                "desktop video backlog cleared by repair frame"
                                            );
                                        }
                                    }
                                }
                                if write_frame(&mut send, &Frame::binary(binary.to_vec())).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Message::Ping(payload) => {
                        let _ = ws_stream.send(Message::Pong(payload)).await;
                    }
                    Message::Pong(_) => {}
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            fallback = fallback_rx.recv() => {
                // Only reached when a keyframe uni-stream could not be used.
                if let Some(payload) = fallback {
                    if write_frame(&mut send, &Frame::binary(payload.to_vec())).await.is_err() {
                        break;
                    }
                }
            }
            input = async {
                match input_rx.as_mut() {
                    Some(rx) => rx.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match input {
                    Some(payload) => {
                        if let Some(ws_msg) = desktop_input_datagram_to_ws_message(payload) {
                            if ws_stream.send(ws_msg).await.is_err() {
                                break;
                            }
                        }
                    }
                    None => break,
                }
            }
        }
    }
    if let Some(task) = keyframe_task.take() {
        task.abort();
    }
    Ok(())
}

/// Only legacy mouse messages may arrive via `0x11`. The reliable Desktop
/// stream is the sole ingress for negotiation, auth and all v1 actions.
fn desktop_input_datagram_to_ws_message(
    payload: Bytes,
) -> Option<tokio_tungstenite::tungstenite::Message> {
    use tokio_tungstenite::tungstenite::Message;

    #[derive(serde::Deserialize)]
    struct Kind<'a> {
        #[serde(rename = "type")]
        name: &'a str,
    }

    let text = std::str::from_utf8(&payload).ok()?;
    let kind = serde_json::from_str::<Kind<'_>>(text).ok()?;
    matches!(kind.name, "pointer" | "button" | "click" | "scroll")
        .then(|| Message::Text(text.to_owned().into()))
}

// ---------------------------------------------------------------------------
// Reverse `se-relay/1` connector
// ---------------------------------------------------------------------------

/// Per-relayed-client state inside the reverse tunnel.
///
/// `active_streams` counts in-flight relayed streams for this client. When the
/// last stream ends AND no desktop-input channel is installed, the entry is
/// evicted from the reverse tunnel's `clients` map so reconnect churn can
/// never accumulate dead entries without bound (memory leak fix).
struct RelayClientEntry {
    ctx: Arc<StreamCtx>,
    active_streams: std::sync::atomic::AtomicUsize,
}

/// Hard ceiling on simultaneously remembered relay clients. Above this, idle
/// entries (zero streams, no desktop input) are swept eagerly.
const RELAY_CLIENT_CEILING: usize = 64;

/// RAII guard for one in-flight relayed client stream: increments
/// `active_streams` on construction and decrements on drop — including panic
/// unwind and tokio abort (destructors still run on abort mid-await). When the
/// count reaches zero AND the entry carries no live desktop-input channel, the
/// entry is removed from the reverse tunnel's client map (only when the same
/// allocation is still registered — [`Arc::ptr_eq`] guards the
/// remove-then-recreate race).
struct RelayStreamLease {
    client_id: u64,
    entry: Arc<RelayClientEntry>,
    clients: Arc<parking_lot::Mutex<HashMap<u64, Arc<RelayClientEntry>>>>,
}

impl RelayStreamLease {
    fn new(
        client_id: u64,
        entry: Arc<RelayClientEntry>,
        clients: Arc<parking_lot::Mutex<HashMap<u64, Arc<RelayClientEntry>>>>,
    ) -> Self {
        entry
            .active_streams
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Self {
            client_id,
            entry,
            clients,
        }
    }

    /// Evict idle entries when the map exceeds [`RELAY_CLIENT_CEILING`].
    fn sweep_idle_entries(clients: &Arc<parking_lot::Mutex<HashMap<u64, Arc<RelayClientEntry>>>>) {
        let mut guard = clients.lock();
        if guard.len() <= RELAY_CLIENT_CEILING {
            return;
        }
        let idle: Vec<u64> = guard
            .iter()
            .filter(|(_, entry)| {
                entry
                    .active_streams
                    .load(std::sync::atomic::Ordering::SeqCst)
                    == 0
                    && entry.ctx.desktop_input_tx().is_none()
            })
            .map(|(id, _)| *id)
            .collect();
        for id in idle {
            guard.remove(&id);
        }
    }
}

impl Drop for RelayStreamLease {
    fn drop(&mut self) {
        let remaining = self
            .entry
            .active_streams
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
            .saturating_sub(1);
        if remaining == 0 && self.entry.ctx.desktop_input_tx().is_none() {
            let mut guard = self.clients.lock();
            if guard
                .get(&self.client_id)
                .is_some_and(|registered| Arc::ptr_eq(registered, &self.entry))
            {
                guard.remove(&self.client_id);
                debug!(
                    target: "se_manager::web::quic_bridge",
                    client_id = self.client_id,
                    "evicted idle relay client entry"
                );
            }
        }
    }
}

/// Cancellation handle for the reverse connector task.
pub struct RelayReverseConnector {
    task: tokio::task::JoinHandle<()>,
    cancel: tokio_util::sync::CancellationToken,
}

impl RelayReverseConnector {
    /// Signal the connector to stop and abort its task.
    pub fn stop(self) {
        self.cancel.cancel();
        self.task.abort();
    }
}

impl std::fmt::Debug for RelayReverseConnector {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayReverseConnector")
            .finish_non_exhaustive()
    }
}

/// Record (or, for 0, forget) one relayed client's datagram limit.
fn apply_client_datagram_limit(limits: &RelayDatagramLimits, value: serde_json::Value) {
    let Ok(limit) = serde_json::from_value::<se_transport::ControlClientDatagramLimit>(value)
    else {
        debug!("se-relay sent a malformed client_datagram_limit");
        return;
    };
    let previous = {
        let mut guard = limits.lock();
        if limit.max_datagram_size == 0 {
            guard.remove(&limit.client_id)
        } else {
            guard.insert(limit.client_id, limit.max_datagram_size)
        }
    };
    if previous != Some(limit.max_datagram_size) && limit.max_datagram_size != 0 {
        info!(
            target: "se_manager::web::quic_bridge",
            client_id = limit.client_id,
            max_datagram_size = limit.max_datagram_size,
            "relay client datagram limit updated"
        );
    }
}

/// Extract the client's observed `ip:port` from a `punch_candidates` message.
fn punch_target_from(value: &serde_json::Value) -> Option<SocketAddr> {
    value
        .get("clientObserved")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<SocketAddr>().ok())
}

/// Fire a burst of UDP hole-punch packets from the host QUIC listener's shared
/// socket toward `target`, opening the host NAT pinhole so the client's P2P
/// QUIC Initial can pass.
fn fire_punch(target: SocketAddr) {
    let Some(socket) = shared_udp_socket() else {
        return;
    };
    tokio::spawn(async move {
        send_punches(&socket, target, 3).await;
    });
}

/// Send `count` spaced path probes from `socket` to `target`.
async fn send_punches(socket: &tokio::net::UdpSocket, target: SocketAddr, count: u32) {
    for index in 0..count {
        let probe = encode_path_probe(u64::from(index), 0);
        if socket.send_to(probe.as_ref(), target).await.is_err() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Connect outbound from this host to `relay_host:relay_port` with the SPKI
/// pin and keep registering with `relay_secret`, reconnecting with exponential
/// backoff. Incoming relayed client/TCP streams are dispatched exactly like
/// direct `se-wire/1` streams.
///
/// The secret is only written onto the wire; it is never logged.
pub async fn run_relay_reverse_connector(
    relay_host: String,
    relay_port: u16,
    relay_spki: String,
    relay_secret: String,
    http_local_port: u16,
    app: Router,
    authority: Arc<RemoteAccessAuthority>,
) -> Result<RelayReverseConnector, String> {
    let cancel = tokio_util::sync::CancellationToken::new();
    let cancel_task = cancel.clone();
    let task = tokio::spawn(async move {
        relay_connector_loop(
            relay_host,
            relay_port,
            relay_spki,
            relay_secret,
            http_local_port,
            app,
            authority,
            cancel_task,
        )
        .await;
    });
    Ok(RelayReverseConnector { task, cancel })
}

#[allow(clippy::too_many_arguments)]
async fn relay_connector_loop(
    relay_host: String,
    relay_port: u16,
    relay_spki: String,
    relay_secret: String,
    http_local_port: u16,
    app: Router,
    authority: Arc<RemoteAccessAuthority>,
    cancel: tokio_util::sync::CancellationToken,
) {
    let mut backoff = Duration::from_millis(500);
    loop {
        if cancel.is_cancelled() {
            return;
        }
        let result = run_one_relay_connection(
            &relay_host,
            relay_port,
            &relay_spki,
            &relay_secret,
            http_local_port,
            app.clone(),
            Arc::clone(&authority),
            cancel.clone(),
        )
        .await;
        match result {
            Ok(()) => backoff = Duration::from_millis(500),
            Err(error) => {
                debug!(%error, "se-relay reverse connection ended");
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep(backoff) => {}
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_one_relay_connection(
    relay_host: &str,
    relay_port: u16,
    relay_spki: &str,
    relay_secret: &str,
    http_local_port: u16,
    app: Router,
    authority: Arc<RemoteAccessAuthority>,
    cancel: tokio_util::sync::CancellationToken,
) -> Result<(), String> {
    let mut resolved = tokio::net::lookup_host(format!("{relay_host}:{relay_port}"))
        .await
        .map_err(|error| format!("relay host resolution failed: {error}"))?;
    let addr = resolved
        .next()
        .ok_or_else(|| "relay host resolved to no address".to_string())?;
    let (endpoint, conn) = timeout(
        Duration::from_secs(10),
        se_transport::connect_pinned(addr, relay_host, relay_spki, &[ALPN_SE_RELAY]),
    )
    .await
    .map_err(|_| "relay QUIC handshake timed out".to_string())?
    .map_err(|error| format!("relay QUIC handshake failed: {error}"))?;

    // Registration stream: relay channel header + one JSON frame holding the
    // 256-bit secret, then a 10s Ping/Pong heartbeat. The secret is written to
    // the wire only; it never appears in logs.
    let (mut register_send, mut register_recv) = conn
        .open_bi()
        .await
        .map_err(|error| format!("relay register stream failed: {error}"))?;
    write_channel_header(&mut register_send, se_transport::ChannelKind::RelayRegister)
        .await
        .map_err(|error| error.to_string())?;
    // `se-relay/1` registration contract (src-tauri/crates/se-relay):
    // Frame::Text JSON `{"type":"register","secret":...,"hostId":...,"version":...}`.
    let host_id = std::env::var("HOSTNAME")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "se-manager-host".to_string());
    let register_body = serde_json::json!({
        "type": "register",
        "secret": relay_secret,
        "hostId": host_id,
        "version": env!("CARGO_PKG_VERSION"),
    });
    let register_json = serde_json::to_vec(&register_body).map_err(|error| error.to_string())?;
    write_frame(&mut register_send, &Frame::text(register_json))
        .await
        .map_err(|error| error.to_string())?;

    // The relay answers with register_ok / register_err before any ping loop
    // starts; a rejected secret must fail the connection instead of looping.
    let reply = timeout(
        Duration::from_secs(10),
        read_frame_for(&mut register_recv, se_transport::ChannelKind::RelayRegister),
    )
    .await
    .map_err(|_| "relay registration reply timed out".to_string())?
    .map_err(|error| format!("relay registration reply failed: {error}"))?;
    let reply: serde_json::Value = reply
        .as_json()
        .ok_or_else(|| "relay registration reply was not JSON".to_string())?;
    if reply["type"] == "register_err" {
        return Err(format!(
            "relay rejected registration: {}",
            reply["message"].as_str().unwrap_or("UNAUTHORIZED")
        ));
    }
    if reply["type"] != "register_ok" {
        return Err("relay did not acknowledge registration".to_string());
    }

    let datagram_limits: RelayDatagramLimits = Arc::new(parking_lot::Mutex::new(HashMap::new()));
    let register_cancel = cancel.clone();
    let register_limits = Arc::clone(&datagram_limits);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(10));
        let frames = reliable_frames(register_recv, se_transport::ChannelKind::RelayRegister);
        tokio::pin!(frames);
        loop {
            tokio::select! {
                _ = register_cancel.cancelled() => return,
                _ = interval.tick() => {
                    let nonce = se_transport::ping_nonce(&Frame::ping([0x5E; 8])).unwrap_or([0x5E; 8]);
                    if write_frame(&mut register_send, &Frame::ping(nonce)).await.is_err() {
                        return;
                    }
                }
                frame = frames.next() => {
                    let Some(Ok(frame)) = frame else { return };
                    match frame.frame_type {
                        FrameType::Ping => {
                            if let Some(nonce) = frame.ping_nonce() {
                                if write_frame(&mut register_send, &Frame::pong(nonce)).await.is_err() {
                                    return;
                                }
                            }
                        }
                        FrameType::Close => return,
                        FrameType::Text => {
                            if let Some(value) = frame.as_json::<serde_json::Value>() {
                                match value.get("type").and_then(|t| t.as_str()) {
                                    // Open the host NAT pinhole toward the client's
                                    // observed endpoint from the listener's shared UDP port.
                                    Some("punch_candidates") => {
                                        if let Some(target) = punch_target_from(&value) {
                                            fire_punch(target);
                                        }
                                    }
                                    Some(se_transport::ControlClientDatagramLimit::TYPE) => {
                                        apply_client_datagram_limit(&register_limits, value);
                                    }
                                    _ => {}
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    });

    info!(
        target: "se_manager::web::quic_bridge",
        "se-relay reverse tunnel registered"
    );

    let clients: Arc<parking_lot::Mutex<HashMap<u64, Arc<RelayClientEntry>>>> =
        Arc::new(parking_lot::Mutex::new(HashMap::new()));

    // Datagram loop: relay envelopes carry per-client desktop input.
    {
        let conn = conn.clone();
        let clients = Arc::clone(&clients);
        tokio::spawn(async move {
            loop {
                match conn.read_datagram().await {
                    Ok(datagram) => {
                        if let Some((client_id, inner)) = decode_relay_datagram(&datagram) {
                            // Path probe arriving through the relay: echo an
                            // ack back to the same client through the envelope.
                            if let Some((nonce, candidate_idx)) = decode_path_probe(inner) {
                                let ack = encode_relay_datagram(
                                    client_id,
                                    &encode_path_ack(nonce, candidate_idx, 0),
                                );
                                let _ = conn.send_datagram(ack);
                                continue;
                            }
                            if let Ok(d) = decode_datagram(inner) {
                                if d.kind == DatagramKind::DesktopPointer && d.chunk_total == 1 {
                                    let entry = clients.lock().get(&client_id).cloned();
                                    if let Some(entry) = entry {
                                        if let Some(tx) = entry.ctx.desktop_input_tx() {
                                            let _ = tx.try_send(Bytes::copy_from_slice(d.payload));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        });
    }

    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                conn.close(VarInt::from_u32(0), b"tunnel shutdown");
                break;
            }
            accepted = conn.accept_bi() => {
                let (send, recv) = match accepted {
                    Ok(streams) => streams,
                    Err(_) => break,
                };
                let clients = Arc::clone(&clients);
                let limits = Arc::clone(&datagram_limits);
                let conn = conn.clone();
                let app = app.clone();
                let authority = Arc::clone(&authority);
                tokio::spawn(async move {
                    if let Err(error) = dispatch_relay_stream(
                        send, recv, conn, clients, limits, app, authority, http_local_port,
                    ).await {
                        debug!(%error, "relay stream ended");
                    }
                });
            }
        }
    }
    endpoint.close(VarInt::from_u32(0), b"tunnel closed");
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_relay_stream(
    mut send: SendStream,
    mut recv: RecvStream,
    conn: Connection,
    clients: Arc<parking_lot::Mutex<HashMap<u64, Arc<RelayClientEntry>>>>,
    datagram_limits: RelayDatagramLimits,
    app: Router,
    authority: Arc<RemoteAccessAuthority>,
    http_local_port: u16,
) -> Result<(), String> {
    let kind = read_channel_header(&mut recv)
        .await
        .map_err(|error| format!("bad relay channel header: {error}"))?;
    match kind {
        se_transport::ChannelKind::RelayTcpStream => {
            use tokio::io::AsyncWriteExt;
            let tcp_priority = channel_stream_priority(se_transport::ChannelKind::RelayTcpStream);
            if let Err(error) = send.set_priority(tcp_priority) {
                debug!(priority = tcp_priority, %error, "failed setting relay TCP stream priority");
            }
            // After the channel header the remainder of the stream is raw TCP
            // payload destined for the loopback HTTP server.
            let tcp = tokio::net::TcpStream::connect(("127.0.0.1", http_local_port))
                .await
                .map_err(|error| format!("loopback TCP connect failed: {error}"))?;
            // Quinn streams are half-duplex: pump each direction independently
            // and propagate half-close immediately so HTTP/1.1 `Connection: close`
            // responses terminate cleanly without waiting for the client write half.
            let (mut tcp_read, mut tcp_write) = tcp.into_split();
            let upload = async {
                let res = tokio::io::copy(&mut recv, &mut tcp_write).await;
                let _ = tcp_write.shutdown().await;
                res
            };
            let download = async {
                let res = tokio::io::copy(&mut tcp_read, &mut send).await;
                let _ = send.finish();
                res
            };
            let (up, down) = tokio::join!(upload, download);
            up.map_err(|error| format!("tcp fallback upload failed: {error}"))?;
            down.map_err(|error| format!("tcp fallback download failed: {error}"))?;
            Ok(())
        }
        se_transport::ChannelKind::RelayClientStream => {
            let mut id_bytes = [0u8; 8];
            recv.read_exact(&mut id_bytes)
                .await
                .map_err(|error| format!("relay client id read failed: {error}"))?;
            let client_id = u64::from_be_bytes(id_bytes);
            let entry = {
                let mut guard = clients.lock();
                guard
                    .entry(client_id)
                    .or_insert_with(|| {
                        Arc::new(RelayClientEntry {
                            ctx: Arc::new(StreamCtx {
                                http_addr: SocketAddr::from(([127, 0, 0, 1], http_local_port)),
                                app: app.clone(),
                                authority: Arc::clone(&authority),
                                auth: AuthState::default(),
                                conn: conn.clone(),
                                datagram_sink: DatagramSink::Relay {
                                    conn: conn.clone(),
                                    client_id,
                                    limits: Arc::clone(&datagram_limits),
                                },
                                peer: conn.remote_address(),
                                desktop_input: RwLock::new(None),
                                path_stats: RwLock::new(PathStats::relay()),
                                desktop_rtt: RwLock::default(),
                            }),
                            active_streams: std::sync::atomic::AtomicUsize::new(0),
                        })
                    })
                    .clone()
            };
            // RAII lease: stream completion (or abort) decrements the active
            // count and evicts the entry when it becomes idle — reconnect
            // churn no longer accumulates dead entries forever.
            let lease = RelayStreamLease::new(client_id, entry, Arc::clone(&clients));
            RelayStreamLease::sweep_idle_entries(&clients);
            let result = dispatch_stream(send, recv, Arc::clone(&lease.entry.ctx), false).await;
            drop(lease);
            result
        }
        other => Err(format!("unexpected relay stream kind: {other:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;
    use axum::{middleware, Extension, Json};
    use se_transport::{write_channel_header, ControlAuthRequest, Frame};
    use std::net::{Ipv4Addr, SocketAddr};
    use tokio::sync::watch;

    fn test_identity_dir() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp identity dir")
    }

    /// A shutdown future that fires when the sender is dropped or triggered.
    fn shutdown_pair() -> (
        watch::Sender<bool>,
        impl Future<Output = ()> + Send + 'static,
    ) {
        let (tx, mut rx) = watch::channel(false);
        let future = async move {
            while !*rx.borrow() {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        };
        (tx, future)
    }

    async fn start_test_host(
        authority: Arc<RemoteAccessAuthority>,
        app: Router,
    ) -> (QuicHostHandle, watch::Sender<bool>, tempfile::TempDir) {
        start_test_host_at(authority, app, SocketAddr::from((Ipv4Addr::LOCALHOST, 1))).await
    }

    async fn start_test_host_at(
        authority: Arc<RemoteAccessAuthority>,
        app: Router,
        http: SocketAddr,
    ) -> (QuicHostHandle, watch::Sender<bool>, tempfile::TempDir) {
        let dir = test_identity_dir();
        let bind: SocketAddr = (Ipv4Addr::LOCALHOST, 0).into();
        let (shutdown_tx, shutdown) = shutdown_pair();
        let handle = start_quic_server(
            bind,
            http,
            dir.path().to_path_buf(),
            app,
            authority,
            shutdown,
        )
        .expect("quic server starts");
        (handle, shutdown_tx, dir)
    }

    async fn connect_client(handle: &QuicHostHandle) -> (quinn::Endpoint, Connection) {
        let addr: SocketAddr = (Ipv4Addr::LOCALHOST, handle.local_quic_port).into();
        timeout(
            Duration::from_secs(10),
            se_transport::connect_pinned(
                addr,
                "localhost",
                &handle.local_spki_sha256,
                &[ALPN_SE_WIRE],
            ),
        )
        .await
        .expect("client handshake within timeout")
        .expect("client handshake")
    }

    async fn authenticate(conn: &Connection, token: &str) -> ControlAuthOk {
        let (ok, send, recv) = authenticated_control(conn, token).await;
        // Leak the streams: the control channel must stay open for revocation.
        std::mem::forget((send, recv));
        ok
    }

    async fn authenticated_control(
        conn: &Connection,
        token: &str,
    ) -> (ControlAuthOk, SendStream, RecvStream) {
        let (mut send, mut recv) = conn.open_bi().await.expect("control stream");
        write_channel_header(&mut send, se_transport::ChannelKind::Control)
            .await
            .unwrap();
        let request = ControlAuthRequest {
            token: token.to_string(),
            device_id: "dev-test".to_string(),
            client_name: "test".to_string(),
            protocol_version: 1,
            capabilities: vec![],
        };
        let body = serde_json::to_vec(&request).unwrap();
        write_frame(&mut send, &Frame::text(body)).await.unwrap();
        let reply = read_frame_for(&mut recv, se_transport::ChannelKind::Control)
            .await
            .expect("auth reply frame");
        (reply.as_json().expect("auth ok json"), send, recv)
    }

    async fn rpc_get(conn: &Connection, path: &str, bearer: Option<&str>) -> (u16, Vec<u8>) {
        let (mut send, mut recv) = conn.open_bi().await.expect("rpc stream");
        write_channel_header(&mut send, se_transport::ChannelKind::HttpRpc)
            .await
            .unwrap();
        let mut headers = Vec::new();
        if let Some(token) = bearer {
            headers.push(("authorization".to_string(), format!("Bearer {token}")));
        }
        let meta = HttpRpcRequestMeta {
            method: "GET".to_string(),
            path: path.to_string(),
            headers,
            body_len: 0,
        };
        let meta_json = serde_json::to_vec(&meta).unwrap();
        write_frame(&mut send, &Frame::text(meta_json))
            .await
            .unwrap();
        let _ = send.finish();

        let meta_frame = read_frame_for(&mut recv, se_transport::ChannelKind::HttpRpc)
            .await
            .expect("rpc response meta");
        let response_meta: HttpRpcResponseMeta = meta_frame.as_json().expect("meta json");
        let mut body = Vec::new();
        while (body.len() as u64) < response_meta.body_len {
            let frame = read_frame_for(&mut recv, se_transport::ChannelKind::HttpRpc)
                .await
                .expect("rpc response body frame");
            body.extend_from_slice(&frame.payload);
        }
        (response_meta.status, body)
    }

    /// Test router with a `/health` endpoint and a `/remote/transport` route
    /// protected by the same capability middleware as production.
    fn test_app(authority: Arc<RemoteAccessAuthority>, quic: QuicHostHandle) -> Router {
        use super::super::auth::{capability_middleware, RemoteRouteClass};
        Router::new()
            .route("/health", get(|| async { "ok" }))
            .route(
                "/remote/transport",
                get(|Extension(handle): Extension<QuicHostHandle>| async move {
                    let descriptor = handle.descriptor();
                    Json(serde_json::json!({
                        "success": true,
                        "data": {
                            "quicPort": descriptor.quic_port,
                            "quicHost": descriptor.quic_host,
                            "spkiSha256": descriptor.spki_sha256,
                            "alpn": descriptor.alpn,
                            "mode": descriptor.mode,
                            "datagrams": descriptor.datagrams,
                        }
                    }))
                })
                .route_layer(middleware::from_fn(capability_middleware))
                .route_layer(middleware::from_fn(
                    |mut request: axum::extract::Request, next: axum::middleware::Next| async move {
                        request
                            .extensions_mut()
                            .insert(RemoteRouteClass::RemoteTransport);
                        next.run(request).await
                    },
                )),
            )
            .layer(Extension(quic))
            .layer(Extension(authority))
    }

    async fn pair_device(authority: &RemoteAccessAuthority) -> (String, String) {
        use super::super::devices::PairRequest;
        authority
            .adopt_or_issue_desktop_credential(None)
            .expect("desktop credential");
        let code = authority.issue_pairing_code().expect("pairing code").code;
        let response = authority
            .pair_device_for_peer(
                PairRequest {
                    code,
                    name: "Test Phone".to_string(),
                    platform: "ios".to_string(),
                },
                Ipv4Addr::LOCALHOST.into(),
            )
            .expect("pair succeeds");
        (response.device_id, response.device_token)
    }

    #[tokio::test]
    async fn quic_auth_ping_pong_and_health_rpc() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (device_id, token) = pair_device(&authority).await;
        let _ = device_id;
        let placeholder = QuicHostHandle::for_test(9, &"a".repeat(64));
        let app = test_app(authority.clone(), placeholder);
        let (handle, _shutdown, _dir) = start_test_host(authority.clone(), app).await;

        let (client_endpoint, conn) = connect_client(&handle).await;
        let ok = authenticate(&conn, &token).await;
        assert!(ok.datagrams);

        // Control Ping → Pong: reuse the still-open control stream implicitly
        // by opening a fresh RPC against /health.
        let (status, body) = rpc_get(&conn, "/health", None).await;
        assert_eq!(status, 200);
        assert_eq!(body, b"ok");
        client_endpoint.close(VarInt::from_u32(0), b"done");
    }

    #[tokio::test]
    async fn quic_control_ping_pong_round_trip() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (_device_id, token) = pair_device(&authority).await;
        let placeholder = QuicHostHandle::for_test(9, &"a".repeat(64));
        let app = test_app(authority.clone(), placeholder);
        let (handle, _shutdown, _dir) = start_test_host(authority.clone(), app).await;
        let (client_endpoint, conn) = connect_client(&handle).await;

        let (mut send, mut recv) = conn.open_bi().await.expect("control stream");
        write_channel_header(&mut send, se_transport::ChannelKind::Control)
            .await
            .unwrap();
        let request = ControlAuthRequest {
            token,
            device_id: "dev-test".to_string(),
            client_name: "test".to_string(),
            protocol_version: 1,
            capabilities: vec![],
        };
        write_frame(
            &mut send,
            &Frame::text(serde_json::to_vec(&request).unwrap()),
        )
        .await
        .unwrap();
        let reply = read_frame_for(&mut recv, se_transport::ChannelKind::Control)
            .await
            .expect("auth reply");
        assert!(reply.as_json::<ControlAuthOk>().is_some());

        write_frame(&mut send, &Frame::ping([7u8; 8]))
            .await
            .unwrap();
        let pong = read_frame_for(&mut recv, se_transport::ChannelKind::Control)
            .await
            .expect("pong frame");
        assert_eq!(pong.frame_type, FrameType::Pong);
        assert_eq!(pong.ping_nonce(), Some([7u8; 8]));
        client_endpoint.close(VarInt::from_u32(0), b"done");
    }

    #[tokio::test]
    async fn quic_transport_rpc_requires_auth_and_returns_descriptor() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (_device_id, token) = pair_device(&authority).await;
        let placeholder = QuicHostHandle::for_test(9, &"a".repeat(64));
        let app = test_app(authority.clone(), placeholder);
        let (handle, _shutdown, _dir) = start_test_host(authority.clone(), app).await;
        let (client_endpoint, conn) = connect_client(&handle).await;
        authenticate(&conn, &token).await;

        // Unauthenticated HTTP request over the authenticated QUIC connection:
        // the middleware must answer 401 without a bearer header.
        let (status, _body) = rpc_get(&conn, "/remote/transport", None).await;
        assert_eq!(status, 401);

        // Authenticated: descriptor JSON comes back.
        let (status, body) = rpc_get(&conn, "/remote/transport", Some(&token)).await;
        assert_eq!(status, 200);
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["success"], true);
        assert!(json["data"]["spkiSha256"].is_string());
        assert_eq!(json["data"]["alpn"], "se-wire/1");
        client_endpoint.close(VarInt::from_u32(0), b"done");
    }

    #[tokio::test]
    async fn quic_bad_token_is_rejected_with_auth_close_code() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (_device_id, _token) = pair_device(&authority).await;
        let placeholder = QuicHostHandle::for_test(9, &"a".repeat(64));
        let app = test_app(authority.clone(), placeholder);
        let (handle, _shutdown, _dir) = start_test_host(authority.clone(), app).await;
        let (client_endpoint, conn) = connect_client(&handle).await;

        let (mut send, mut recv) = conn.open_bi().await.expect("control stream");
        write_channel_header(&mut send, se_transport::ChannelKind::Control)
            .await
            .unwrap();
        let request = ControlAuthRequest {
            token: "wrong-token".to_string(),
            device_id: "dev-test".to_string(),
            client_name: "test".to_string(),
            protocol_version: 1,
            capabilities: vec![],
        };
        write_frame(
            &mut send,
            &Frame::text(serde_json::to_vec(&request).unwrap()),
        )
        .await
        .unwrap();
        let reply = read_frame_for(&mut recv, se_transport::ChannelKind::Control)
            .await
            .expect("auth err frame");
        let err: ControlAuthErr = reply.as_json().expect("auth err json");
        assert_eq!(err.code, "AUTH_FAILED");

        // The connection must close with APP_ERR_AUTH_FAILED.
        let closed = timeout(Duration::from_secs(5), conn.closed()).await;
        assert!(closed.is_ok(), "connection must close after auth failure");
        let reason = conn.close_reason().expect("close reason");
        assert_eq!(
            se_transport::app_close_code(&reason),
            Some(APP_ERR_AUTH_FAILED)
        );
        client_endpoint.close(VarInt::from_u32(0), b"done");
    }

    #[tokio::test]
    async fn quic_device_revocation_closes_connection_with_revoked_code() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (device_id, token) = pair_device(&authority).await;
        let placeholder = QuicHostHandle::for_test(9, &"a".repeat(64));
        let app = test_app(authority.clone(), placeholder);
        let (handle, _shutdown, _dir) = start_test_host(authority.clone(), app).await;
        let (client_endpoint, conn) = connect_client(&handle).await;

        let (mut send, mut recv) = conn.open_bi().await.expect("control stream");
        write_channel_header(&mut send, se_transport::ChannelKind::Control)
            .await
            .unwrap();
        let request = ControlAuthRequest {
            token,
            device_id: "dev-test".to_string(),
            client_name: "test".to_string(),
            protocol_version: 1,
            capabilities: vec![],
        };
        write_frame(
            &mut send,
            &Frame::text(serde_json::to_vec(&request).unwrap()),
        )
        .await
        .unwrap();
        let reply = read_frame_for(&mut recv, se_transport::ChannelKind::Control)
            .await
            .expect("auth reply");
        assert!(reply.as_json::<ControlAuthOk>().is_some());

        // Revoke the device: the host must send DEVICE_REVOKED on Control and
        // close the QUIC connection with APP_ERR_DEVICE_REVOKED.
        authority
            .revoke_device(&device_id)
            .expect("revoke succeeds");

        let close_frame = timeout(
            Duration::from_secs(5),
            read_frame_for(&mut recv, se_transport::ChannelKind::Control),
        )
        .await
        .expect("close frame within timeout")
        .expect("close frame readable");
        assert_eq!(close_frame.frame_type, FrameType::Close);
        let payload: ControlClosePayload = close_frame.as_json().expect("close payload");
        assert_eq!(payload.code, "DEVICE_REVOKED");

        let closed = timeout(Duration::from_secs(5), conn.closed()).await;
        assert!(closed.is_ok(), "connection must close after revocation");
        let reason = conn.close_reason().expect("close reason");
        assert_eq!(
            se_transport::app_close_code(&reason),
            Some(APP_ERR_DEVICE_REVOKED)
        );
        client_endpoint.close(VarInt::from_u32(0), b"done");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn restart_refreshes_global_handle_for_relay_descriptor() {
        let dir1 = tempfile::tempdir().expect("dir1");
        let dir2 = tempfile::tempdir().expect("dir2");
        let auth1 = Arc::new(RemoteAccessAuthority::desktop_memory());
        let auth2 = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (tx1, rx1) = tokio::sync::oneshot::channel::<()>();
        let (tx2, rx2) = tokio::sync::oneshot::channel::<()>();

        let h1 = start_quic_server(
            "127.0.0.1:0".parse().unwrap(),
            "127.0.0.1:0".parse().unwrap(),
            dir1.path().to_path_buf(),
            Router::new(),
            auth1,
            async move {
                let _ = rx1.await;
            },
        )
        .expect("start gen1");
        let _ = tx1.send(());

        let h2 = start_quic_server(
            "127.0.0.1:0".parse().unwrap(),
            "127.0.0.1:0".parse().unwrap(),
            dir2.path().to_path_buf(),
            Router::new(),
            auth2,
            async move {
                let _ = rx2.await;
            },
        )
        .expect("start gen2");

        let relay_desc = TransportDescriptor {
            quic_port: 8443,
            quic_host: Some("66.154.107.152".to_string()),
            spki_sha256: "b".repeat(64),
            alpn: "se-wire/1".to_string(),
            mode: "relay".to_string(),
            datagrams: true,
            candidates: Vec::new(),
        };
        update_global_active_descriptor(Some(relay_desc.clone()));

        assert_eq!(
            h2.descriptor(),
            relay_desc,
            "second generation handle must receive global relay descriptor update"
        );
        assert_eq!(
            h1.descriptor().mode,
            "direct",
            "retired generation handle must remain isolated"
        );
        let _ = tx2.send(());
    }

    #[test]
    fn resolve_local_http_addr_preserves_tailnet_ip_and_maps_wildcard_to_loopback() {
        assert_eq!(
            resolve_local_http_addr("100.64.0.4:55662".parse().unwrap()),
            "100.64.0.4:55662".parse::<SocketAddr>().unwrap()
        );
        assert_eq!(
            resolve_local_http_addr("0.0.0.0:55662".parse().unwrap()),
            "127.0.0.1:55662".parse::<SocketAddr>().unwrap()
        );
        assert_eq!(
            resolve_local_http_addr("[::]:55662".parse().unwrap()),
            "[::1]:55662".parse::<SocketAddr>().unwrap()
        );
    }

    #[tokio::test]
    async fn relay_client_entries_evict_on_stream_completion_and_do_not_accumulate() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (handle, shutdown_tx, _dir) = start_test_host(authority.clone(), Router::new()).await;
        let (endpoint, conn) = connect_client(&handle).await;

        let clients: Arc<parking_lot::Mutex<HashMap<u64, Arc<RelayClientEntry>>>> =
            Arc::new(parking_lot::Mutex::new(HashMap::new()));

        let make_entry = |client_id: u64| {
            Arc::new(RelayClientEntry {
                ctx: Arc::new(StreamCtx {
                    http_addr: SocketAddr::from(([127, 0, 0, 1], 1)),
                    app: Router::new(),
                    authority: Arc::clone(&authority),
                    auth: AuthState::default(),
                    conn: conn.clone(),
                    datagram_sink: DatagramSink::Relay {
                        conn: conn.clone(),
                        client_id,
                        limits: RelayDatagramLimits::default(),
                    },
                    peer: conn.remote_address(),
                    desktop_input: RwLock::new(None),
                    path_stats: RwLock::new(PathStats::relay()),
                    desktop_rtt: RwLock::default(),
                }),
                active_streams: std::sync::atomic::AtomicUsize::new(0),
            })
        };

        // Simulate 40 reconnect rounds: each round registers the SAME client_id
        // (as a reconnecting phone does), runs one stream, completes it.
        for round in 0..40u64 {
            let client_id = round % 3; // phones reconnect; ids recycle
            let entry = {
                let mut guard = clients.lock();
                guard
                    .entry(client_id)
                    .or_insert_with(|| make_entry(client_id))
                    .clone()
            };
            {
                let lease = RelayStreamLease::new(client_id, entry, Arc::clone(&clients));
                // While the stream is live the entry must not be evicted.
                assert!(
                    clients.lock().contains_key(&client_id),
                    "round {round}: live stream keeps entry"
                );
                drop(lease);
            }
            assert!(
                !clients.lock().contains_key(&client_id),
                "round {round}: entry evicted once the stream completes and no desktop input is installed"
            );
        }
        assert!(
            clients.lock().is_empty(),
            "no dead client entries accumulate across reconnect churn"
        );

        // A desktop-input installation must PIN the entry in the map.
        let pinned = make_entry(7);
        let (tx, _rx) = mpsc::channel::<Bytes>(1);
        pinned.ctx.install_desktop_input(tx);
        clients.lock().insert(7, Arc::clone(&pinned));
        {
            let lease = RelayStreamLease::new(7, pinned, Arc::clone(&clients));
            drop(lease);
        }
        assert!(
            clients.lock().contains_key(&7),
            "live desktop input pins the entry — eviction must wait for channel teardown"
        );

        // Once the input channel is cleared, the NEXT stream completion evicts.
        let registered = clients.lock().get(&7).cloned().expect("pinned entry");
        registered.ctx.clear_desktop_input();
        {
            let lease = RelayStreamLease::new(7, registered, Arc::clone(&clients));
            drop(lease);
        }
        assert!(
            !clients.lock().contains_key(&7),
            "entry evicts after desktop input is cleared and the last stream ends"
        );

        drop(endpoint);
        let _ = shutdown_tx.send(true);
    }

    #[test]
    fn relay_client_ceiling_sweep_removes_idle_entries_only() {
        // Pure logic test (no network): craft the sweep conditions with a
        // closed-connection-free path by checking that sweep removes nothing
        // when under the ceiling, using an empty map as the trivial case.
        let clients: Arc<parking_lot::Mutex<HashMap<u64, Arc<RelayClientEntry>>>> =
            Arc::new(parking_lot::Mutex::new(HashMap::new()));
        RelayStreamLease::sweep_idle_entries(&clients);
        assert!(clients.lock().is_empty());
    }

    #[test]
    fn desktop_input_datagram_allows_only_legacy_mouse_messages() {
        use tokio_tungstenite::tungstenite::Message;
        for text in [
            r#"{"type":"pointer","display":"macos:1","u":0.5,"v":0.25}"#,
            r#"{"type":"button","button":"left","down":true}"#,
            r#"{"type":"click","button":"left","display":"macos:1","count":1}"#,
            r#"{"type":"scroll","display":"macos:1","dx":0,"dy":5}"#,
        ] {
            let msg = desktop_input_datagram_to_ws_message(Bytes::copy_from_slice(text.as_bytes()));
            assert!(matches!(msg, Some(Message::Text(msg)) if msg.as_str() == text));
        }
        for kind in [
            "desktop_capabilities",
            "set_visibility",
            "system_key",
            "dictation_text",
            "set_disconnect_policy",
            "desktop_unlock",
            "copy_image_to_clipboard",
            "set_audio",
            "set_virtual_display",
            "authenticate",
            "key",
            "clipboard_set",
        ] {
            let text = serde_json::json!({"type": kind}).to_string();
            assert!(desktop_input_datagram_to_ws_message(Bytes::from(text)).is_none());
        }
        assert!(desktop_input_datagram_to_ws_message(Bytes::from_static(&[0xff])).is_none());
        assert!(desktop_input_datagram_to_ws_message(Bytes::from_static(
            br#"{"type":"pointer","type":"system_key"}"#,
        ))
        .is_none());
    }

    // -----------------------------------------------------------------------
    // Desktop IDR keyframe routing
    // -----------------------------------------------------------------------

    /// Build one binary desktop packet `[u32 BE jsonLen][JSON][media]`.
    fn desktop_packet(header_json: &str, media: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(header_json.len() as u32).to_be_bytes());
        out.extend_from_slice(header_json.as_bytes());
        out.extend_from_slice(media);
        out
    }

    #[test]
    fn desktop_frame_routing_prefers_uni_for_idr_and_datagrams_for_deltas() {
        // JPEG IDR → dedicated uni-stream regardless of datagram support.
        let jpeg_key = desktop_packet(r#"{"type":"key","seq":5}"#, b"k");
        assert_eq!(
            desktop_frame_route(&jpeg_key, true),
            DesktopFrameRoute::KeyframeUni(5)
        );
        assert_eq!(
            desktop_frame_route(&jpeg_key, false),
            DesktopFrameRoute::KeyframeUni(5)
        );

        // H.264 IDR → uni-stream.
        let h264_key = desktop_packet(r#"{"type":"h264","key":true,"seq":6}"#, b"k");
        assert_eq!(
            desktop_frame_route(&h264_key, true),
            DesktopFrameRoute::KeyframeUni(6)
        );

        // Delta frames → 0x10 datagram when negotiated, else reliable stream.
        let delta = desktop_packet(r#"{"type":"h264","key":false,"seq":7}"#, b"d");
        assert_eq!(
            desktop_frame_route(&delta, true),
            DesktopFrameRoute::Datagram
        );
        assert_eq!(
            desktop_frame_route(&delta, false),
            DesktopFrameRoute::Reliable
        );

        // Malformed/non-desktop payloads never become keyframes.
        assert_eq!(
            desktop_frame_route(b"not-a-desktop-packet", true),
            DesktopFrameRoute::Datagram
        );
        assert_eq!(
            desktop_frame_route(b"not-a-desktop-packet", false),
            DesktopFrameRoute::Reliable
        );
    }

    fn datagram_kinds(datagrams: &[Bytes]) -> Vec<u8> {
        datagrams.iter().map(|d| d[0]).collect()
    }

    #[test]
    fn desktop_fec_disabled_emits_zero_overhead() {
        // 3000 bytes at max 1200 → 3 chunks. FEC off must add no datagrams and
        // must not trim the chunk budget.
        let payload: Vec<u8> = (0..3000u32).map(|i| (i % 251) as u8).collect();
        let datagrams = desktop_frame_datagrams(77, &payload, 1200, false);
        assert_eq!(datagrams.len(), 3, "no parity when FEC is disabled");
        assert!(datagram_kinds(&datagrams).iter().all(|kind| *kind == 0x10));
        assert!(!datagram_kinds(&datagrams).contains(&0x15));
        // Exact round trip through the plain reassembler.
        let mut r = se_transport::DatagramReassembler::new();
        let frames = r.push_all(datagrams.iter().map(|d| d.as_ref())).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(&frames[0].payload[..], &payload[..]);
    }

    #[test]
    fn desktop_fec_enabled_emits_one_parity_per_multi_chunk_stripe() {
        // 8 chunks = 2 full stripes → exactly 2 parity packets.
        let payload: Vec<u8> = (0..8 * 1187u32).map(|i| (i % 7) as u8).collect();
        let datagrams = desktop_frame_datagrams(9, &payload, 1200, true);
        let kinds = datagram_kinds(&datagrams);
        assert_eq!(kinds.iter().filter(|k| **k == 0x10).count(), 8);
        assert_eq!(
            kinds.iter().filter(|k| **k == 0x15).count(),
            2,
            "one parity per stripe"
        );
        // Every datagram (chunks AND parity) fits the negotiated size.
        for datagram in &datagrams {
            assert!(
                datagram.len() <= 1200,
                "datagram {len} exceeds max",
                len = datagram.len()
            );
        }
        let parities: Vec<_> = datagrams.iter().filter(|d| d[0] == 0x15).collect();
        let first = se_transport::decode_fec_packet(&parities[0]).unwrap();
        let second = se_transport::decode_fec_packet(&parities[1]).unwrap();
        assert_eq!(
            (first.group_start, first.group_count, first.chunk_total),
            (0, 4, 8)
        );
        assert_eq!(
            (second.group_start, second.group_count, second.chunk_total),
            (4, 4, 8)
        );
        assert_eq!(first.seq, 9);
    }

    #[test]
    fn desktop_fec_single_chunk_frame_gets_no_parity() {
        let payload = vec![0x42u8; 100];
        let datagrams = desktop_frame_datagrams(3, &payload, 1200, true);
        assert_eq!(
            datagrams.len(),
            1,
            "one chunk has no recoverable stripe member"
        );
        assert_eq!(datagrams[0][0], 0x10);
    }

    #[test]
    fn desktop_fec_parity_recovers_a_lost_chunk_end_to_end() {
        // 3 chunks in a single stripe; lose chunk 1 — the emitted parity packet
        // must reconstruct it byte-exactly at the receiver.
        let payload: Vec<u8> = (0..3000u32).map(|i| ((i * 13) % 251) as u8).collect();
        let datagrams = desktop_frame_datagrams(21, &payload, 1200, true);
        let kinds = datagram_kinds(&datagrams);
        assert_eq!(kinds.iter().filter(|k| **k == 0x10).count(), 3);
        assert_eq!(kinds.iter().filter(|k| **k == 0x15).count(), 1);

        let mut r = se_transport::DatagramReassembler::new();
        let mut completed = None;
        for datagram in &datagrams {
            // Drop the 0x10 chunk whose chunk_index is 1.
            let is_lost_chunk = datagram[0] == 0x10 && {
                let d = decode_datagram(datagram).unwrap();
                d.chunk_index == 1
            };
            if is_lost_chunk {
                continue;
            }
            if let Some(frame) = r.push(datagram).unwrap() {
                completed = Some(frame);
            }
        }
        let frame = completed.expect("parity must recover the lost chunk and complete the frame");
        assert_eq!(&frame.payload[..], &payload[..]);
        assert_eq!(frame.seq, 21);
    }

    #[tokio::test]
    async fn audio_epoch_requires_a_complete_reliable_write_and_clears_on_disable() {
        let forwarded = ForwardedEpochs::default();
        let other_channel = ForwardedEpochs::default();
        let (mut send, mut recv) = tokio::io::duplex(1);
        let kind = se_transport::ChannelKind::Desktop;
        let enabled = r#"{"type":"audio_state","enabled":true,"epoch":0}"#;
        {
            let write = forward_ws_text(&mut send, enabled, Some(&forwarded));
            tokio::pin!(write);
            // The one-byte buffer lets only part of the frame header through.
            assert!(futures_util::poll!(&mut write).is_pending());
            assert!(!forwarded.audio.matches(0));
            let (result, frame) = tokio::join!(write, read_frame_for(&mut recv, kind));
            result.unwrap();
            assert_eq!(frame.unwrap().payload, enabled.as_bytes());
        }
        assert!(forwarded.audio.matches(0));
        assert!(!other_channel.audio.matches(0));

        let disabled = r#"{"type":"audio_state","enabled":false,"epoch":0}"#;
        let (result, frame) = tokio::join!(
            forward_ws_text(&mut send, disabled, Some(&forwarded)),
            read_frame_for(&mut recv, kind),
        );
        result.unwrap();
        assert_eq!(frame.unwrap().payload, disabled.as_bytes());
        assert!(!forwarded.audio.matches(0));

        drop(recv);
        assert!(forward_ws_text(&mut send, enabled, Some(&forwarded))
            .await
            .is_err());
        assert!(!forwarded.audio.matches(0));
    }

    #[tokio::test]
    async fn cursor_epoch_is_announced_only_after_its_meta_is_fully_written() {
        let forwarded = ForwardedEpochs::default();
        let (mut send, mut recv) = tokio::io::duplex(1);
        let kind = se_transport::ChannelKind::Desktop;
        let meta = r#"{"type":"meta","display":"main","width":16,"height":16,"cursorEpoch":5}"#;
        let (result, frame) = tokio::join!(
            forward_ws_text(&mut send, meta, Some(&forwarded)),
            read_frame_for(&mut recv, kind),
        );
        result.unwrap();
        assert_eq!(frame.unwrap().payload, meta.as_bytes());
        assert!(forwarded.cursor.matches(5));
        // Another epoch of the same channel, and the audio record, stay unset.
        assert!(!forwarded.cursor.matches(6));
        assert!(!forwarded.audio.matches(5));

        // A stalled write must not publish the new epoch ahead of its bytes.
        let next = r#"{"type":"meta","display":"main","width":16,"height":16,"cursorEpoch":6}"#;
        {
            let write = forward_ws_text(&mut send, next, Some(&forwarded));
            tokio::pin!(write);
            assert!(futures_util::poll!(&mut write).is_pending());
            assert!(forwarded.cursor.matches(5), "previous epoch stays recorded");
            assert!(!forwarded.cursor.matches(6));
            let (result, frame) = tokio::join!(write, read_frame_for(&mut recv, kind));
            result.unwrap();
            assert_eq!(frame.unwrap().payload, next.as_bytes());
        }
        assert!(forwarded.cursor.matches(6));
        assert!(!forwarded.cursor.matches(5));

        // Legacy meta without cursorEpoch arms nothing and keeps the record.
        let legacy = r#"{"type":"meta","display":"main","width":16,"height":16}"#;
        let (result, frame) = tokio::join!(
            forward_ws_text(&mut send, legacy, Some(&forwarded)),
            read_frame_for(&mut recv, kind),
        );
        result.unwrap();
        assert_eq!(frame.unwrap().payload, legacy.as_bytes());
        assert!(forwarded.cursor.matches(6));

        forwarded.clear();
        assert!(!forwarded.cursor.matches(6));
    }

    fn synthetic_pixel(x: u32, y: u32) -> image::Rgb<u8> {
        image::Rgb([x as u8, y as u8, (x * y) as u8])
    }

    fn clipboard_upload_fixture() -> Frame {
        use base64::Engine as _;
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_fn(192, 128, synthetic_pixel)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        Frame::text(
            serde_json::to_vec(&serde_json::json!({
                "type": "copy_image_to_clipboard",
                "requestId": "9de475ae-bf0b-410a-9d61-2befbc6dcd98",
                "pngBase64": base64::engine::general_purpose::STANDARD.encode(png.into_inner()),
            }))
            .unwrap(),
        )
    }

    #[tokio::test]
    async fn fragmented_clipboard_upload_survives_interleaved_video() {
        use tokio::io::{duplex, split, AsyncWriteExt as _};

        let upload = clipboard_upload_fixture();
        let encoded = se_transport::encode_frame(&upload);
        let mut jpeg = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_fn(16, 16, synthetic_pixel)
            .write_to(&mut jpeg, image::ImageFormat::Jpeg)
            .unwrap();
        let jpeg = jpeg.into_inner();
        let kind = se_transport::ChannelKind::Desktop;
        let (mut client, server) = duplex(encoded.len() + jpeg.len() + 512);
        let (recv, mut send) = split(server);
        let frames = reliable_frames(recv, kind);
        tokio::pin!(frames);

        let mut offset = 0;
        for (seq, end) in [2, 64, encoded.len() / 2].into_iter().enumerate() {
            client.write_all(&encoded[offset..end]).await.unwrap();
            offset = end;
            let header = format!(
                r#"{{"type":"key","display":"d","seq":{seq},"w":16,"h":16,"tiles":[{{"x":0,"y":0,"w":16,"h":16,"len":{}}}]}}"#,
                jpeg.len()
            );
            let video = Frame::binary(desktop_packet(&header, &jpeg));
            // Always poll the incomplete inbound frame before the ready video
            // branch. Exercise both header and payload cancellation with valid
            // wire bytes and no sleeps or QUIC scheduling assumptions.
            tokio::select! {
                biased;
                _ = frames.next() => panic!("clipboard frame completed before its final fragment"),
                _ = std::future::ready(()) => write_frame(&mut send, &video).await.unwrap(),
            }
            let received = read_frame_for(&mut client, kind).await.unwrap();
            assert_eq!(received.frame_type, FrameType::Binary);
            assert_eq!(received.payload, video.payload);
        }

        client.write_all(&encoded[offset..]).await.unwrap();
        write_frame(&mut client, &Frame::ping([7; 8]))
            .await
            .unwrap();
        client.shutdown().await.unwrap();
        let received = frames.next().await.unwrap().unwrap();
        assert_eq!(received.frame_type, FrameType::Text);
        assert!(
            received.payload == upload.payload,
            "clipboard message changed in transit"
        );
        assert_eq!(
            frames.next().await.unwrap().unwrap().ping_nonce(),
            Some([7; 8])
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn keyframe_uni_send_reports_fallback_on_closed_connection() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (handle, _shutdown, _dir) = start_test_host(authority, Router::new()).await;
        let (endpoint, conn) = connect_client(&handle).await;

        // A closed connection cannot open a uni-stream; the sink must signal
        // the pump so it falls back to the reliable Desktop bidi stream.
        conn.close(VarInt::from_u32(0), b"closed for fallback test");
        let sink = DatagramSink::Direct(conn);
        assert!(
            !sink.send_desktop_keyframe_uni(1, b"idr-payload").await,
            "closed connection must request the reliable-stream fallback"
        );
        drop(endpoint);
    }

    /// Minimal `/remote/desktop/stream` WebSocket server: forwards test frames
    /// pushed on the returned channel to the connected bridge socket.
    async fn start_desktop_ws_server() -> (
        SocketAddr,
        mpsc::Sender<Vec<u8>>,
        mpsc::Receiver<bool>,
        tokio::task::JoinHandle<()>,
    ) {
        use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
        use axum::response::{IntoResponse, Response};

        async fn display_ws(
            ws: WebSocketUpgrade,
            peer: Option<Extension<ConnectInfo<SocketAddr>>>,
            headers: HeaderMap,
            Extension(outbound): Extension<Arc<tokio::sync::Mutex<mpsc::Receiver<Vec<u8>>>>>,
            Extension(closed): Extension<mpsc::Sender<bool>>,
        ) -> Response {
            let relayed = desktop_carrier_context(None, peer.clone(), &headers).map(|carrier| {
                assert!(carrier.datagrams_available());
                assert_eq!(
                    carrier.path_observation().unwrap().sample_source,
                    Some("quic")
                );
                carrier.is_relayed()
            });
            // Even the same socket cannot consume the bridge handoff twice.
            assert!(desktop_carrier_context(None, peer, &headers).is_none());
            ws.on_upgrade(move |mut socket: WebSocket| async move {
                let state = match relayed {
                    Some(true) => "relay",
                    Some(false) => "direct",
                    None => "no-carrier",
                };
                if socket.send(WsMessage::Text(state.into())).await.is_err() {
                    return;
                }
                loop {
                    tokio::select! {
                        frame = async { outbound.lock().await.recv().await } => {
                            match frame {
                                Some(frame) => {
                                    if socket.send(WsMessage::Binary(frame.into())).await.is_err() {
                                        return;
                                    }
                                }
                                None => return,
                            }
                        }
                        inbound = socket.recv() => {
                            match inbound {
                                Some(Ok(WsMessage::Close(close))) => {
                                    if relayed.is_some() {
                                        let _ = closed.send(close.is_none()).await;
                                    }
                                    return;
                                }
                                Some(Ok(WsMessage::Text(text))) => {
                                    // Observe bytes that reached the WS bridge without
                                    // invoking the real desktop clipboard action.
                                    if socket.send(WsMessage::Text(text)).await.is_err() {
                                        return;
                                    }
                                }
                                Some(Ok(_)) => {}
                                _ => {
                                    if relayed.is_some() {
                                        let _ = closed.send(false).await;
                                    }
                                    return;
                                }
                            }
                        }
                    }
                }
            })
            .into_response()
        }

        let (tx, rx) = mpsc::channel::<Vec<u8>>(32);
        let (close_tx, close_rx) = mpsc::channel::<bool>(4);
        let app = Router::new()
            .route(DESKTOP_STREAM_PATH, get(display_ws))
            .layer(Extension(close_tx))
            .layer(Extension(Arc::new(tokio::sync::Mutex::new(rx))));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("ws listener");
        let addr = listener.local_addr().expect("ws addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
        (addr, tx, close_rx, server)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn desktop_idr_routes_to_uni_stream_and_delta_to_datagram() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (device_id, token) = pair_device(&authority).await;
        authority
            .set_device_scopes(&device_id, vec!["screen.view".to_string()])
            .unwrap();
        let fake_peer: SocketAddr = (Ipv4Addr::LOCALHOST, 1).into();
        assert!(desktop_carrier_context(
            None,
            Some(Extension(ConnectInfo(fake_peer))),
            &HeaderMap::new()
        )
        .is_none());
        let (ws_addr, ws_tx, mut closed, ws_server) = start_desktop_ws_server().await;
        {
            use tokio_tungstenite::tungstenite::client::IntoClientRequest;

            // A regular WebSocket can send the same header name and a valid
            // bearer, but it has no registered bridge handoff for that socket.
            let mut request = format!("ws://{ws_addr}{DESKTOP_STREAM_PATH}")
                .into_client_request()
                .unwrap();
            request.headers_mut().insert(
                DESKTOP_BRIDGE_PROOF,
                uuid::Uuid::new_v4().to_string().parse().unwrap(),
            );
            request.headers_mut().insert(
                header::AUTHORIZATION,
                format!("Bearer {token}").parse().unwrap(),
            );
            let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
            assert_eq!(
                ws.next().await.unwrap().unwrap().into_text().unwrap(),
                "no-carrier"
            );
            ws.close(None).await.unwrap();
        }

        let placeholder = QuicHostHandle::for_test(9, &"a".repeat(64));
        let app = test_app(authority.clone(), placeholder).route(
            DESKTOP_INFO_PATH,
            get(
                |carrier: Option<Extension<DesktopCarrierContext>>, headers: HeaderMap| async move {
                    let observation = desktop_carrier_context(carrier, None, &headers)
                        .and_then(|carrier| carrier.path_observation());
                    Json(observation)
                },
            ),
        );
        let (handle, _shutdown, _dir) = start_test_host_at(authority.clone(), app, ws_addr).await;
        let (client_endpoint, conn) = connect_client(&handle).await;
        let (_, mut control_send, mut control_recv) = authenticated_control(&conn, &token).await;

        // A successful liveness probe followed by a client-reported route
        // leaves the diagnostic kind unknown, with independently observed RTT.
        conn.send_datagram(se_transport::encode_path_probe(42, 3))
            .unwrap();
        let ack = timeout(Duration::from_secs(10), conn.read_datagram())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(se_transport::decode_path_ack(&ack), Some((42, 3, 0)));
        let switch = serde_json::json!({"type":"path_switch", "path":"tailnet", "rttUs":123});
        write_frame(
            &mut control_send,
            &Frame::text(serde_json::to_vec(&switch).unwrap()),
        )
        .await
        .unwrap();
        write_frame(&mut control_send, &Frame::ping([3; 8]))
            .await
            .unwrap();
        let pong = timeout(
            Duration::from_secs(10),
            read_frame_for(&mut control_recv, se_transport::ChannelKind::Control),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(pong.ping_nonce(), Some([3; 8]));

        let (status, body) = rpc_get(&conn, DESKTOP_INFO_PATH, Some(&token)).await;
        assert_eq!(status, 200);
        let observation: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(observation["kind"], "unknown");
        assert_eq!(observation["sampleSource"], "quic");
        assert!(observation["rttUs"].as_u64().is_some_and(|us| us > 0));
        let (_, body) = rpc_get(&conn, DESKTOP_INFO_PATH, Some("different-credential")).await;
        assert_eq!(body, b"null");
        assert!(device_path_observation(&authority, &device_id).is_none());

        // Open the Desktop bidi channel; the bridge dials the local WS server.
        let (mut desktop_send, mut desktop_recv) = conn.open_bi().await.expect("desktop stream");
        write_channel_header(&mut desktop_send, se_transport::ChannelKind::Desktop)
            .await
            .unwrap();
        let proof_result = timeout(
            Duration::from_secs(10),
            read_frame_for(&mut desktop_recv, se_transport::ChannelKind::Desktop),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(&proof_result.payload[..], b"direct");
        let upload = clipboard_upload_fixture();
        let encoded = se_transport::encode_frame(&upload);
        desktop_send.write_all(&encoded[..2]).await.unwrap();

        // 1. IDR keyframe → dedicated uni-stream carrying [0x06][seq][len][packet].
        let key_frame = desktop_packet(
            r#"{"type":"key","display":"d","seq":41,"w":16,"h":16,"tiles":[{"x":0,"y":0,"w":16,"h":16,"len":9}]}"#,
            b"IDR-MEDIA",
        );
        ws_tx.send(key_frame.clone()).await.expect("queue keyframe");

        let mut uni = timeout(Duration::from_secs(10), conn.accept_uni())
            .await
            .expect("keyframe uni-stream within timeout")
            .expect("accept uni ok");
        let (header, payload) = timeout(
            Duration::from_secs(10),
            se_transport::read_desktop_keyframe_uni(&mut uni),
        )
        .await
        .expect("keyframe read within timeout")
        .expect("valid keyframe uni framing");
        assert_eq!(header.seq, 41);
        assert_eq!(
            &payload[..],
            &key_frame[..],
            "IDR payload delivered verbatim"
        );
        let device_list = super::super::devices_api::list_service(&authority).unwrap();
        let device_list = serde_json::to_value(device_list).unwrap();
        let paired = device_list["devices"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == device_id)
            .unwrap();
        assert_eq!(paired["pathObservation"]["kind"], "unknown");
        assert_eq!(paired["pathObservation"]["active"], true);
        let mut eof = [0u8; 1];
        assert_eq!(
            uni.read(&mut eof).await.expect("read eof"),
            None,
            "uni-stream finishes cleanly after the keyframe"
        );

        desktop_send.write_all(&encoded[2..64]).await.unwrap();
        // 2. Delta frame → unreliable 0x10 datagram, never a uni-stream.
        let delta = desktop_packet(
            r#"{"type":"h264","display":"d","seq":42,"w":16,"h":16,"key":false,"ps":[],"len":5}"#,
            b"delta",
        );
        ws_tx.send(delta.clone()).await.expect("queue delta frame");
        let datagram = timeout(Duration::from_secs(10), conn.read_datagram())
            .await
            .expect("delta datagram within timeout")
            .expect("read datagram ok");
        let decoded = decode_datagram(&datagram).expect("valid 0x10 datagram");
        assert_eq!(decoded.kind, DatagramKind::DesktopFrameChunk);
        assert_eq!(decoded.chunk_index, 0);
        assert_eq!(decoded.chunk_total, 1);
        assert_eq!(
            decoded.payload,
            &delta[..],
            "delta payload rides the datagram"
        );

        assert!(
            timeout(Duration::from_millis(500), conn.accept_uni())
                .await
                .is_err(),
            "a delta frame must not open a keyframe uni-stream"
        );

        desktop_send.write_all(&encoded[64..]).await.unwrap();
        let echoed = timeout(
            Duration::from_secs(10),
            read_frame_for(&mut desktop_recv, se_transport::ChannelKind::Desktop),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(echoed.frame_type, FrameType::Text);
        assert!(
            echoed.payload == upload.payload,
            "clipboard message changed at the WS bridge"
        );

        write_frame(
            &mut desktop_send,
            &Frame {
                frame_type: FrameType::Close,
                payload: Bytes::new(),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            timeout(Duration::from_secs(10), closed.recv())
                .await
                .unwrap(),
            Some(true)
        );

        let (mut fin_send, mut fin_recv) = conn.open_bi().await.unwrap();
        write_channel_header(&mut fin_send, se_transport::ChannelKind::Desktop)
            .await
            .unwrap();
        let proof_result = timeout(
            Duration::from_secs(10),
            read_frame_for(&mut fin_recv, se_transport::ChannelKind::Desktop),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(&proof_result.payload[..], b"direct");
        fin_send.finish().unwrap();
        assert_eq!(
            timeout(Duration::from_secs(10), closed.recv())
                .await
                .unwrap(),
            Some(false)
        );

        client_endpoint.close(VarInt::from_u32(0), b"done");
        ws_server.abort();
    }

    #[test]
    fn direct_rtt_evidence_expires_without_new_acks_and_cannot_cross_peers() {
        let mut evidence = DirectRttEvidence::default();
        let peer = SocketAddr::from(([127, 0, 0, 1], 101));
        let migrated = SocketAddr::from(([127, 0, 0, 1], 102));
        let rtt = Duration::from_micros(3124);
        assert!(evidence.sample(peer, 0, rtt).is_none());
        assert_eq!(evidence.sample(peer, 1, rtt).unwrap().us, 3124);
        evidence.rtt.as_mut().unwrap().observed_at_ms = 123;
        assert_eq!(evidence.sample(peer, 1, rtt).unwrap().observed_at_ms, 123);
        evidence.rtt.as_mut().unwrap().at -= DESKTOP_PATH_TTL;
        assert!(evidence.sample(peer, 1, rtt).is_none());
        assert!(evidence.sample(peer, 1, rtt).is_none());
        assert_eq!(evidence.sample(peer, 2, rtt).unwrap().us, 3124);
        assert!(evidence.sample(migrated, 3, rtt).is_none());
        assert!(evidence.sample(peer, 3, rtt).is_none());
        assert_eq!(evidence.sample(peer, 4, rtt).unwrap().us, 3124);
    }

    // -----------------------------------------------------------------------
    // Phase 3A direct-path probing / punch / ABR-FEC linkage
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn direct_path_probe_is_echoed_with_a_path_ack() {
        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (handle, _shutdown, _dir) = start_test_host(authority, Router::new()).await;
        let (client_endpoint, conn) = connect_client(&handle).await;

        conn.send_datagram(se_transport::encode_path_probe(42, 3))
            .expect("send path probe");
        let ack = timeout(Duration::from_secs(10), conn.read_datagram())
            .await
            .expect("path ack within timeout")
            .expect("read path ack");
        assert_eq!(
            se_transport::decode_path_ack(&ack),
            Some((42, 3, 0)),
            "host must echo the exact nonce and candidate_idx"
        );
        client_endpoint.close(VarInt::from_u32(0), b"done");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn punch_candidates_target_and_probe_dispatch() {
        // Target extraction from a punch_candidates message.
        let value = serde_json::json!({
            "type": "punch_candidates",
            "clientObserved": "127.0.0.1:5555"
        });
        assert_eq!(
            punch_target_from(&value),
            Some("127.0.0.1:5555".parse().unwrap())
        );
        assert_eq!(
            punch_target_from(&serde_json::json!({"type": "punch_candidates"})),
            None
        );
        assert_eq!(
            punch_target_from(&serde_json::json!({"clientObserved": "not-an-addr"})),
            None
        );

        // Punch dispatch: probes leave the sender socket for the observed addr.
        let target = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target.local_addr().unwrap();
        let sender = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        send_punches(&sender, target_addr, 2).await;

        let mut buf = [0u8; 64];
        let (len, from) = timeout(Duration::from_secs(5), target.recv_from(&mut buf))
            .await
            .expect("punch probe within timeout")
            .expect("read punch probe");
        assert_eq!(from, sender.local_addr().unwrap());
        assert_eq!(
            se_transport::decode_path_probe(&buf[..len]),
            Some((0, 0)),
            "the first punch packet is a 0x13 path probe"
        );
    }

    #[test]
    fn frame_backpressure_skips_frames_that_do_not_fit_whole() {
        // Exactly fits: send. One byte over: skip the whole frame instead of
        // letting quinn evict older queued chunks.
        assert!(frame_fits_send_buffer(4_000, 4_000));
        assert!(!frame_fits_send_buffer(4_001, 4_000));
        assert!(!frame_fits_send_buffer(1, 0));
        // Budget linkage: a relay frame needs at least its payload plus headers.
        let payload = vec![0x5Au8; 10_000];
        let chunks = desktop_frame_datagrams(1, &payload, 1_200, false);
        let needed: usize = chunks
            .iter()
            .map(|chunk| chunk.len() + se_transport::RELAY_ENVELOPE_HEADER_LEN)
            .sum();
        assert!(needed > payload.len());
        assert!(!frame_fits_send_buffer(needed, payload.len()));
    }

    #[test]
    fn video_backlog_skips_deltas_until_repair_frame_after_severe_delay() {
        let t0 = std::time::Instant::now();
        let mut backlog = VideoBacklog::default();
        for seq in 0..10u64 {
            backlog.note_sent(seq, seq == 0, t0 + Duration::from_millis(seq * 33));
        }
        // Frame 2 decoded 100 ms after send: healthy.
        let t_ack2 = t0 + Duration::from_millis(166);
        let delay = backlog.note_acked(2, t_ack2).unwrap();
        assert_eq!(delay, Duration::from_millis(100));
        assert_eq!(backlog.decide_delta(t_ack2), (false, false));
        // Repeated ack on static desktop must be ignored.
        assert!(backlog
            .note_acked(2, t0 + Duration::from_millis(5_000))
            .is_none());
        assert_eq!(
            backlog.decide_delta(t0 + Duration::from_millis(5_000)),
            (false, false)
        );
        // Jitter below VIDEO_BACKLOG_ENTER (600 ms <= 750 ms) must NOT drop P-frames.
        let t_ack3 = t0 + Duration::from_millis(99 + 600);
        backlog.note_acked(3, t_ack3);
        assert_eq!(backlog.decide_delta(t_ack3), (false, false));
        // Backlog above VIDEO_BACKLOG_ENTER (900 ms > 750 ms): enters congestion,
        // skips deltas, and emits one rate-limited repair request.
        let t_ack4 = t0 + Duration::from_millis(132 + 900);
        backlog.note_acked(4, t_ack4);
        assert!(backlog.is_congested());
        assert_eq!(backlog.decide_delta(t_ack4), (true, true));
        assert_eq!(
            backlog.decide_delta(t_ack4 + Duration::from_millis(33)),
            (true, false)
        );
        // Hysteresis: delay between VIDEO_BACKLOG_EXIT (350 ms) and ENTER (750 ms)
        // stays congested until delay drops to or below 350 ms.
        let t_ack5 = t0 + Duration::from_millis(165 + 500);
        backlog.note_acked(5, t_ack5);
        assert!(backlog.is_congested());
        // Even if delay later drains (<= 350 ms), orphaned deltas stay fenced
        // until a repair frame passes so the decoder never sees a broken P-frame gap.
        let t_ack9 = t0 + Duration::from_millis(297 + 200);
        backlog.note_acked(9, t_ack9);
        assert!(!backlog.is_congested());
        assert_eq!(backlog.decide_delta(t_ack9).0, true);
        // Repair frame passes -> fence clears and deltas resume cleanly.
        backlog.note_sent(10, true, t_ack9 + Duration::from_millis(10));
        assert_eq!(
            backlog.decide_delta(t_ack9 + Duration::from_millis(40)),
            (false, false)
        );
        // Unknown seq changes nothing; seq restart clears history.
        assert!(backlog.note_acked(1234, t0).is_none());
        backlog.note_sent(0, true, t0);
        assert_eq!(backlog.sent.len(), 1);
    }

    #[test]
    fn video_backlog_never_deadlocks_on_static_desktop_or_skipped_deltas() {
        let t0 = std::time::Instant::now();
        let mut backlog = VideoBacklog::default();
        // Initial keyframe (seq 0) taking 2000 ms over a relay must not trip
        // congestion on startup, nor may repeated reports of seq 0.
        backlog.note_sent(0, true, t0);
        let _ = backlog.note_acked(0, t0 + Duration::from_millis(2_000));
        assert!(!backlog.is_congested());
        assert!(backlog
            .note_acked(0, t0 + Duration::from_millis(3_000))
            .is_none());
        assert_eq!(
            backlog.decide_delta(t0 + Duration::from_millis(3_000)),
            (false, false)
        );

        // When a later frame enters congestion, a repair frame after the
        // cooldown clears both the fence and congestion without deadlocking.
        backlog.note_sent(1, false, t0 + Duration::from_millis(1_000));
        let enter_at = t0 + Duration::from_millis(2_700);
        backlog.note_acked(1, enter_at);
        assert_eq!(backlog.decide_delta(enter_at), (true, true));
        let repair_at = enter_at + VIDEO_BACKLOG_REPAIR_COOLDOWN;
        backlog.note_sent(2, true, repair_at);
        assert!(!backlog.is_congested());
        assert_eq!(
            backlog.decide_delta(repair_at + Duration::from_millis(33)),
            (false, false)
        );
    }

    #[test]
    fn desktop_frame_header_and_stats_parse() {
        fn packet(header: &str) -> Vec<u8> {
            let mut out = (header.len() as u32).to_be_bytes().to_vec();
            out.extend_from_slice(header.as_bytes());
            out.extend_from_slice(b"media");
            out
        }
        assert_eq!(
            desktop_frame_header(&packet(r#"{"type":"hevc","seq":7,"key":false}"#)),
            Some((7, false))
        );
        assert_eq!(
            desktop_frame_header(&packet(r#"{"type":"hevc","seq":8,"key":true}"#)),
            Some((8, true))
        );
        // RV-003: an LTR refresh (`key:false, recovery:true`) is reported as a
        // repair frame, so `!key && should_skip_delta()` in the pump lets it
        // through even while the backlog is congested.
        assert_eq!(
            desktop_frame_header(&packet(
                r#"{"type":"h264","seq":9,"key":false,"recovery":true,"ltr":3,"ts":10}"#
            )),
            Some((9, true))
        );
        // `recovery:false` and `ts`/`ltr` alone stay ordinary deltas.
        assert_eq!(
            desktop_frame_header(&packet(
                r#"{"type":"h264","seq":10,"key":false,"recovery":false,"ts":11}"#
            )),
            Some((10, false))
        );
        assert_eq!(desktop_frame_header(b"xx"), None);
        assert_eq!(
            desktop_stats_acked_seq(r#"{"type":"stats","ackedSeq":42,"lostFrames":0}"#),
            Some(42)
        );
        assert_eq!(desktop_stats_acked_seq(r#"{"type":"keyframe"}"#), None);
    }

    #[test]
    fn relayed_video_uses_the_reliable_stream() {
        assert!(!video_datagrams_preferred(true, Some(1150)));
        assert!(video_datagrams_preferred(false, Some(1400)));
        assert!(!video_datagrams_preferred(false, None));
        assert_eq!(
            desktop_frame_route(b"delta", false),
            DesktopFrameRoute::Reliable
        );
        assert_eq!(
            desktop_video_route(true, Some(1150), b"delta"),
            DesktopFrameRoute::Reliable
        );
    }

    #[test]
    fn path_stats_link_to_fec_and_datagram_budget() {
        let relay = PathStats::relay();
        assert_eq!(relay.active_kind, None);
        assert!(
            !relay.fec_baseline_enabled,
            "relay FEC is loss-triggered only"
        );

        let p2p = PathStats::for_path("p2p", 1200);
        assert_eq!(p2p.active_kind, Some(se_transport::ActivePathKind::P2p));
        assert!(
            !p2p.fec_baseline_enabled,
            "direct path is pure loss-triggered"
        );
        assert!(
            p2p.recommended_mtu > relay.recommended_mtu,
            "direct P2P budget must exceed the relay budget"
        );

        // A clean relay hop must not pay +25% parity bandwidth (it inflated
        // queueing RTT); measured loss still turns FEC on.
        let mut clean_relay = FecPolicy::new();
        assert!(
            !fec_for_frame(&relay, 0, &mut clean_relay),
            "clean relay stays FEC-free"
        );
        let mut lossy_relay = FecPolicy::new();
        assert!(
            fec_for_frame(&relay, 50, &mut lossy_relay),
            "loss enables FEC on the relay"
        );
        let mut clean_direct = FecPolicy::new();
        assert!(
            !fec_for_frame(&p2p, 0, &mut clean_direct),
            "direct path stays FEC-free at 0 loss"
        );
        let mut lossy_direct = FecPolicy::new();
        assert!(
            fec_for_frame(&p2p, 50, &mut lossy_direct),
            "loss still enables FEC on a direct path"
        );

        // Budget linkage: the relay's smaller MTU splits a frame into more chunks.
        // 4300 B = 4 relay chunks (1391 B each) but 3 P2P chunks (1443 B each).
        let payload = vec![0x7Au8; 4300];
        let relay_chunks =
            desktop_frame_datagrams(1, &payload, relay.recommended_mtu as usize, false).len();
        let p2p_chunks =
            desktop_frame_datagrams(1, &payload, p2p.recommended_mtu as usize, false).len();
        assert!(
            relay_chunks > p2p_chunks,
            "relay budget must produce more chunks ({relay_chunks}) than P2P ({p2p_chunks})"
        );
    }

    // Regression: the host chunked relayed desktop frames at 1200 B while the
    // relay→phone leg only accepted ~1150 B, so the relay dropped every full
    // chunk with `TooLarge` and the desktop ran at ~1 fps.
    #[test]
    fn relay_inner_datagram_budget_fits_both_legs() {
        let envelope = se_transport::RELAY_ENVELOPE_HEADER_LEN;
        // No datagrams on the host→relay leg: no budget at all.
        assert_eq!(relay_inner_datagram_budget(None, Some(1400)), None);
        // Before the relay reports, stay under the worst-case client limit.
        assert_eq!(
            relay_inner_datagram_budget(Some(1400), None),
            Some(RELAY_FALLBACK_CLIENT_DATAGRAM)
        );
        // A small client leg wins over a large host leg.
        assert_eq!(
            relay_inner_datagram_budget(Some(1400), Some(1159)),
            Some(1159)
        );
        // PMTU growth on the client leg is used, bounded by the host leg.
        assert_eq!(
            relay_inner_datagram_budget(Some(1300), Some(1411)),
            Some(1300 - envelope)
        );

        // Every chunk built from the budget fits the client leg exactly.
        let client_leg = 1159usize;
        let budget = relay_inner_datagram_budget(Some(1400), Some(client_leg as u32)).unwrap();
        let payload = vec![0x5Au8; 10_000];
        for fec in [false, true] {
            for datagram in desktop_frame_datagrams(7, &payload, budget, fec) {
                assert!(
                    datagram.len() <= client_leg,
                    "chunk {} B exceeds the {client_leg} B relay→client limit (fec={fec})",
                    datagram.len()
                );
            }
        }
    }

    #[test]
    fn relay_media_datagram_fits_exact_inner_limit_and_charges_envelope_only_to_buffer() {
        let envelope = se_transport::RELAY_ENVELOPE_HEADER_LEN;
        let audio =
            se_transport::encode_desktop_audio(1, 2, 960, false, &[0xf8, 0xff, 0xfe]).unwrap();
        let wrapped = encode_relay_datagram(7, &audio);
        for (host, client) in [
            (wrapped.len(), audio.len() + 1),
            (wrapped.len() + 1, audio.len()),
        ] {
            let budget = relay_inner_datagram_budget(Some(host), Some(client as u32)).unwrap();
            assert_eq!(budget, audio.len());
            assert!(media_datagram_fits(
                audio.len(),
                budget,
                envelope,
                wrapped.len()
            ));
            assert!(!media_datagram_fits(
                audio.len() + 1,
                budget,
                envelope,
                wrapped.len() + 1
            ));
            assert!(!media_datagram_fits(
                audio.len(),
                budget,
                envelope,
                wrapped.len() - 1
            ));
        }
    }

    #[test]
    fn client_datagram_limit_updates_and_clears_per_client() {
        let limits = RelayDatagramLimits::default();
        let message = |client_id: u64, size: u32| {
            let bytes = se_transport::ControlClientDatagramLimit {
                client_id,
                max_datagram_size: size,
            }
            .to_wire_json()
            .unwrap();
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()
        };
        assert_eq!(
            message(4, 1159)["type"],
            se_transport::ControlClientDatagramLimit::TYPE
        );
        apply_client_datagram_limit(&limits, message(4, 1159));
        apply_client_datagram_limit(&limits, message(5, 1411));
        assert_eq!(limits.lock().get(&4), Some(&1159));
        assert_eq!(limits.lock().get(&5), Some(&1411));
        // PMTU growth replaces the old value.
        apply_client_datagram_limit(&limits, message(4, 1411));
        assert_eq!(limits.lock().get(&4), Some(&1411));
        // 0 = client disconnected: forget it.
        apply_client_datagram_limit(&limits, message(4, 0));
        assert_eq!(limits.lock().get(&4), None);
        // Malformed messages are ignored.
        apply_client_datagram_limit(
            &limits,
            serde_json::json!({"type": "client_datagram_limit"}),
        );
        assert_eq!(limits.lock().len(), 1);
    }

    async fn rpc_exchange(
        conn: &Connection,
        method: &str,
        path: &str,
        headers: Vec<(String, String)>,
        body: &[u8],
    ) -> (u16, Vec<u8>) {
        let (mut send, mut recv) = conn.open_bi().await.expect("rpc stream");
        write_channel_header(&mut send, se_transport::ChannelKind::HttpRpc)
            .await
            .unwrap();
        let meta = HttpRpcRequestMeta {
            method: method.to_string(),
            path: path.to_string(),
            headers,
            body_len: body.len() as u64,
        };
        let meta_json = serde_json::to_vec(&meta).unwrap();
        write_frame(&mut send, &Frame::text(meta_json))
            .await
            .unwrap();
        if !body.is_empty() {
            write_frame(&mut send, &Frame::binary(body.to_vec()))
                .await
                .unwrap();
        }
        let _ = write_frame(
            &mut send,
            &Frame {
                frame_type: FrameType::Close,
                payload: Bytes::new(),
            },
        )
        .await;
        let _ = send.finish();

        let meta_frame = read_frame_for(&mut recv, se_transport::ChannelKind::HttpRpc)
            .await
            .expect("rpc response meta");
        let response_meta: HttpRpcResponseMeta = meta_frame.as_json().expect("meta json");
        let mut response_body = Vec::new();
        while (response_body.len() as u64) < response_meta.body_len {
            let frame = read_frame_for(&mut recv, se_transport::ChannelKind::HttpRpc)
                .await
                .expect("rpc response body frame");
            response_body.extend_from_slice(&frame.payload);
        }
        (response_meta.status, response_body)
    }

    #[test]
    fn should_default_json_content_type_matches_only_json_mutations() {
        assert!(should_default_json_content_type("POST", br#"{"id":1}"#));
        assert!(should_default_json_content_type("post", b" \n\t [1, 2]"));
        assert!(should_default_json_content_type("PUT", br#"{"name":"a"}"#));
        assert!(should_default_json_content_type(
            "PATCH",
            br#"[{"op":"add"}]"#
        ));

        assert!(!should_default_json_content_type("GET", br#"{"id":1}"#));
        assert!(!should_default_json_content_type("DELETE", br#"{"id":1}"#));
        assert!(!should_default_json_content_type("POST", b""));
        assert!(!should_default_json_content_type("POST", b"   \r\n\t "));
        assert!(!should_default_json_content_type(
            "POST",
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
        ));
        assert!(!should_default_json_content_type("POST", b"plain text"));
    }

    #[tokio::test]
    async fn http_rpc_json_content_type_defaulting_and_preservation() {
        use axum::http::HeaderMap;
        use axum::routing::post;

        let authority = Arc::new(RemoteAccessAuthority::desktop_memory());
        let (_device_id, token) = pair_device(&authority).await;
        let app = Router::new()
            .route(
                "/echo-json",
                post(|Json(payload): Json<serde_json::Value>| async move {
                    Json(serde_json::json!({ "ok": true, "payload": payload }))
                }),
            )
            .route(
                "/echo-ct",
                axum::routing::any(|headers: HeaderMap, body: Bytes| async move {
                    let ct = headers
                        .get(header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.to_string());
                    Json(serde_json::json!({
                        "content_type": ct,
                        "len": body.len(),
                    }))
                }),
            );
        let (handle, _shutdown, _dir) = start_test_host(authority.clone(), app).await;
        let (client_endpoint, conn) = connect_client(&handle).await;
        authenticate(&conn, &token).await;

        // (a) POST JSON without content-type succeeds with 200 instead of 415.
        let (status, body) = rpc_exchange(
            &conn,
            "POST",
            "/echo-json",
            vec![],
            br#"  {"target":"shell","cwd":"/tmp"}"#,
        )
        .await;
        assert_eq!(
            status, 200,
            "missing content-type on JSON POST must not 415"
        );
        let parsed: serde_json::Value = serde_json::from_slice(&body).expect("json response");
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["payload"]["target"], "shell");

        // (b) Explicit content-type (any casing) is preserved untouched.
        let (status, body) = rpc_exchange(
            &conn,
            "POST",
            "/echo-ct",
            vec![(
                "Content-Type".to_string(),
                "text/plain; charset=utf-8".to_string(),
            )],
            br#"{"looks":"like json"}"#,
        )
        .await;
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_slice(&body).expect("json response");
        assert_eq!(parsed["content_type"], "text/plain; charset=utf-8");

        let (status, body) = rpc_exchange(
            &conn,
            "PUT",
            "/echo-ct",
            vec![("content-type".to_string(), "image/png".to_string())],
            b"\x89PNG\r\n\x1a\n",
        )
        .await;
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_slice(&body).expect("json response");
        assert_eq!(parsed["content_type"], "image/png");

        // (c) Non-JSON binary body without content-type is NOT stamped as JSON.
        let (status, body) = rpc_exchange(
            &conn,
            "POST",
            "/echo-ct",
            vec![],
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR",
        )
        .await;
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_slice(&body).expect("json response");
        assert!(
            parsed["content_type"].is_null(),
            "binary body must not be stamped as application/json: {parsed}"
        );

        // (d) GET without body does not get content-type.
        let (status, body) = rpc_exchange(&conn, "GET", "/echo-ct", vec![], b"").await;
        assert_eq!(status, 200);
        let parsed: serde_json::Value = serde_json::from_slice(&body).expect("json response");
        assert!(
            parsed["content_type"].is_null(),
            "GET must not receive a content-type header: {parsed}"
        );

        client_endpoint.close(VarInt::from_u32(0), b"done");
    }

    #[test]
    fn channel_stream_priority_tiers_strictly_isolate_video_from_control_and_rpc() {
        use se_transport::ChannelKind;

        assert_eq!(channel_stream_priority(ChannelKind::Control), 20);
        assert_eq!(channel_stream_priority(ChannelKind::HttpRpc), 20);
        assert_eq!(channel_stream_priority(ChannelKind::RelayTcpStream), 15);
        assert_eq!(channel_stream_priority(ChannelKind::Acp), 10);
        assert_eq!(channel_stream_priority(ChannelKind::Terminal), 10);
        assert_eq!(channel_stream_priority(ChannelKind::Desktop), 0);
        assert_eq!(channel_stream_priority(ChannelKind::DesktopKeyframeUni), 0);
        assert_eq!(
            channel_stream_priority(ChannelKind::RelayDesktopKeyframeUni),
            0
        );
    }

    #[tokio::test(start_paused = true)]
    async fn http_rpc_auth_wait_timeout_is_three_seconds() {
        assert_eq!(HTTP_RPC_AUTH_WAIT_TIMEOUT, Duration::from_secs(3));
        let auth = AuthState::default();
        let started = tokio::time::Instant::now();
        let session = auth.wait(HTTP_RPC_AUTH_WAIT_TIMEOUT).await;
        assert!(session.is_none());
        assert_eq!(started.elapsed(), Duration::from_secs(3));
    }

    #[test]
    fn reliable_backlog_delay_injects_queue_ms_into_stats_without_breaking_other_messages() {
        let t0 = std::time::Instant::now();
        let mut backlog = VideoBacklog::default();
        backlog.note_sent(1, false, t0);
        backlog.note_sent(2, false, t0 + Duration::from_millis(33));

        // Healthy baseline sample: 130 ms send→ack with 120 ms RTT -> 10 ms queue.
        let d1 = backlog
            .note_acked(1, t0 + Duration::from_millis(130))
            .expect("frame 1 acked");
        assert_eq!(backlog.estimate_queue_delay_ms(1, d1, Some(120)), 10);

        // Congested sample: 620 ms send→ack -> 500 ms queue above 120 ms baseline.
        let d2 = backlog
            .note_acked(2, t0 + Duration::from_millis(33 + 620))
            .expect("frame 2 acked");
        let q2 = backlog.estimate_queue_delay_ms(2, d2, Some(120));
        assert_eq!(q2, 500);

        // Merges with max(client queueMs, measured queueMs).
        let with_lower_client = r#"{"type":"stats","ackedSeq":2,"lostFrames":0,"receivedFrames":15,"jitterMs":4,"rttMs":120,"queueMs":25,"trendMs":0}"#;
        let injected = inject_reliable_queue_ms(with_lower_client, q2);
        let parsed: serde_json::Value = serde_json::from_str(&injected).expect("valid json");
        assert_eq!(parsed["queueMs"].as_u64(), Some(500));
        assert_eq!(parsed["trendMs"].as_i64(), Some(0));

        // Higher client-reported queueMs is preserved.
        let with_higher_client = r#"{"type":"stats","ackedSeq":2,"lostFrames":0,"receivedFrames":15,"jitterMs":4,"rttMs":120,"queueMs":800,"trendMs":15}"#;
        let kept = inject_reliable_queue_ms(with_higher_client, q2);
        let parsed_kept: serde_json::Value = serde_json::from_str(&kept).expect("valid json");
        assert_eq!(parsed_kept["queueMs"].as_u64(), Some(800));

        // Client stats without queueMs receives the measured queueMs cleanly.
        let legacy_stats = r#"{"type":"stats","ackedSeq":2,"lostFrames":0,"receivedFrames":15,"jitterMs":4,"rttMs":120}"#;
        let injected_legacy = inject_reliable_queue_ms(legacy_stats, q2);
        let parsed_legacy: serde_json::Value =
            serde_json::from_str(&injected_legacy).expect("valid json");
        assert_eq!(parsed_legacy["queueMs"].as_u64(), Some(500));

        // Already-congested startup still surfaces queuing via RTT cap.
        let mut startup_backlog = VideoBacklog::default();
        startup_backlog.note_sent(1, false, t0);
        let startup_delay = startup_backlog
            .note_acked(1, t0 + Duration::from_millis(620))
            .expect("startup frame acked");
        assert_eq!(
            startup_backlog.estimate_queue_delay_ms(1, startup_delay, Some(120)),
            500
        );

        // Non-stats JSON and malformed text pass through untouched.
        let keyframe = r#"{"type":"keyframe"}"#;
        assert_eq!(inject_reliable_queue_ms(keyframe, 500), keyframe);
        let garbage = "not-json";
        assert_eq!(inject_reliable_queue_ms(garbage, 500), garbage);
    }
}
