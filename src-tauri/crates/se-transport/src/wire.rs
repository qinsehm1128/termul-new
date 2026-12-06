//! `se-wire/1` binary multiplexing codec.
//!
//! Every QUIC bidirectional stream begins with a 3-byte channel header
//! `[magic=0x53, version=0x01, channel_kind]`, followed by any number of
//! frames in the form `[frame_type: u8][payload_len: u32 BE][payload]`
//! (all integers are big-endian).
//!
//! Frame payloads are bounded by `max_len` (16 MiB for ordinary channels and
//! 64 MiB for the Desktop channel) so a hostile or buggy peer cannot make the
//! reader allocate unbounded memory. The limit is enforced on the length
//! prefix *before* any payload buffer is allocated.

use std::io;

use bytes::{BufMut, Bytes, BytesMut};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// ALPN identifier for client ↔ host (direct or via `se-relay`).
pub const ALPN_SE_WIRE: &[u8] = b"se-wire/1";
/// ALPN identifier for the host → `se-relay` reverse tunnel.
pub const ALPN_SE_RELAY: &[u8] = b"se-relay/1";

/// First byte of every channel header (`'S'`).
pub const WIRE_MAGIC: u8 = 0x53;
/// Current `se-wire` protocol version.
pub const WIRE_VERSION: u8 = 0x01;
/// Length of the channel header in bytes.
pub const CHANNEL_HEADER_LEN: usize = 3;
/// Length of the frame header (`type` + `len`) in bytes.
pub const FRAME_HEADER_LEN: usize = 5;

/// Maximum frame payload for every channel except `Desktop`.
pub const MAX_FRAME_SIZE: usize = 16 * 1024 * 1024;
/// Maximum frame payload on the `Desktop` channel (keyframes).
pub const MAX_DESKTOP_FRAME_SIZE: usize = 64 * 1024 * 1024;

/// Peer closed the connection because this device was revoked.
pub const APP_ERR_DEVICE_REVOKED: u32 = 0x4401;
/// Peer closed the connection because authentication failed.
pub const APP_ERR_AUTH_FAILED: u32 = 0x4402;
/// Peer is shutting down gracefully; clients should reconnect elsewhere.
pub const APP_ERR_GOING_AWAY: u32 = 0x4400;

/// Length of the Ping/Pong payload (nonce/timestamp).
pub const PING_PAYLOAD_LEN: usize = 8;

/// Which multiplexed channel a QUIC stream carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelKind {
    /// Control / auth / heartbeat; one long-lived stream per connection.
    Control = 0x01,
    /// HTTP-over-QUIC RPC; one bidirectional stream per request.
    HttpRpc = 0x02,
    /// ACP conversation; one long-lived bidirectional stream.
    Acp = 0x03,
    /// Terminal PTY; one long-lived bidirectional stream.
    Terminal = 0x04,
    /// Remote Desktop control and keyframes; opened on demand.
    Desktop = 0x05,
    /// Desktop keyframe (IDR) on a dedicated unidirectional stream.
    ///
    /// Unlike the multiplexed bidirectional channels, this kind does not ride
    /// on a bidi stream and never carries the 3-byte channel header; its wire
    /// layout is the self-describing uni-stream header
    /// `[0x06][seq: u32 BE][len: u32 BE][payload]`.
    DesktopKeyframeUni = 0x06,
    /// `se-relay` host registration (ALPN `se-relay/1`).
    RelayRegister = 0x10,
    /// `se-relay` client stream (ALPN `se-relay/1`).
    RelayClientStream = 0x11,
    /// `se-relay` TCP fallback stream (ALPN `se-relay/1`).
    RelayTcpStream = 0x12,
    /// `se-relay` host → client desktop keyframe uni-stream envelope:
    /// `[0x13][client_id: u64 BE][seq: u32 BE][len: u32 BE][payload]`.
    RelayDesktopKeyframeUni = 0x13,
}

impl ChannelKind {
    /// Wire byte for this channel kind.
    pub const fn code(self) -> u8 {
        self as u8
    }

    /// Decode a wire byte, or `None` if it is not a known channel.
    pub const fn from_code(code: u8) -> Option<Self> {
        Some(match code {
            0x01 => Self::Control,
            0x02 => Self::HttpRpc,
            0x03 => Self::Acp,
            0x04 => Self::Terminal,
            0x05 => Self::Desktop,
            0x06 => Self::DesktopKeyframeUni,
            0x10 => Self::RelayRegister,
            0x11 => Self::RelayClientStream,
            0x12 => Self::RelayTcpStream,
            0x13 => Self::RelayDesktopKeyframeUni,
            _ => return None,
        })
    }

    /// Maximum frame payload accepted on this channel.
    pub const fn max_frame_size(self) -> usize {
        match self {
            Self::Desktop => MAX_DESKTOP_FRAME_SIZE,
            _ => MAX_FRAME_SIZE,
        }
    }
}

impl TryFrom<u8> for ChannelKind {
    type Error = WireError;

    fn try_from(code: u8) -> Result<Self, Self::Error> {
        Self::from_code(code).ok_or(WireError::UnknownChannelKind(code))
    }
}

/// Stream frame type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FrameType {
    /// Text / JSON payload.
    Text = 0x01,
    /// Binary payload.
    Binary = 0x02,
    /// Heartbeat probe; payload is an 8-byte nonce/timestamp.
    Ping = 0x03,
    /// Heartbeat reply; payload echoes the Ping payload.
    Pong = 0x04,
    /// Close / error; payload is JSON `{ code, message }`.
    Close = 0x05,
}

impl FrameType {
    /// Wire byte for this frame type.
    pub const fn code(self) -> u8 {
        self as u8
    }

    /// Decode a wire byte, or `None` if it is not a known frame type.
    pub const fn from_code(code: u8) -> Option<Self> {
        Some(match code {
            0x01 => Self::Text,
            0x02 => Self::Binary,
            0x03 => Self::Ping,
            0x04 => Self::Pong,
            0x05 => Self::Close,
            _ => return None,
        })
    }
}

impl TryFrom<u8> for FrameType {
    type Error = WireError;

    fn try_from(code: u8) -> Result<Self, Self::Error> {
        Self::from_code(code).ok_or(WireError::UnknownFrameType(code))
    }
}

/// A decoded stream frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    /// Frame type.
    pub frame_type: FrameType,
    /// Frame payload (`Bytes` so it can be forwarded without copying).
    pub payload: Bytes,
}

impl Frame {
    /// Build a Text frame from a UTF-8 string.
    pub fn text(s: impl Into<Bytes>) -> Self {
        Self {
            frame_type: FrameType::Text,
            payload: s.into(),
        }
    }

    /// Build a Binary frame.
    pub fn binary(b: impl Into<Bytes>) -> Self {
        Self {
            frame_type: FrameType::Binary,
            payload: b.into(),
        }
    }

    /// Build a Ping frame carrying `nonce`.
    pub fn ping(nonce: [u8; PING_PAYLOAD_LEN]) -> Self {
        Self {
            frame_type: FrameType::Ping,
            payload: Bytes::copy_from_slice(&nonce),
        }
    }

    /// Build a Pong frame echoing `nonce`.
    pub fn pong(nonce: [u8; PING_PAYLOAD_LEN]) -> Self {
        Self {
            frame_type: FrameType::Pong,
            payload: Bytes::copy_from_slice(&nonce),
        }
    }

    /// Build a Close frame from a JSON payload.
    pub fn close_json<T: serde::Serialize>(payload: &T) -> Result<Self, WireError> {
        Ok(Self {
            frame_type: FrameType::Close,
            payload: Bytes::from(serde_json::to_vec(payload)?),
        })
    }

    /// Interpret the payload as UTF-8 text.
    pub fn as_text(&self) -> Option<&str> {
        if self.frame_type != FrameType::Text {
            return None;
        }
        std::str::from_utf8(&self.payload).ok()
    }

    /// Parse the payload as JSON.
    pub fn as_json<T: serde::de::DeserializeOwned>(&self) -> Option<T> {
        serde_json::from_slice(&self.payload).ok()
    }

    /// If this is a Ping/Pong frame, return its 8-byte nonce.
    pub fn ping_nonce(&self) -> Option<[u8; PING_PAYLOAD_LEN]> {
        if !matches!(self.frame_type, FrameType::Ping | FrameType::Pong) {
            return None;
        }
        let nonce: [u8; PING_PAYLOAD_LEN] = self.payload.as_ref().try_into().ok()?;
        Some(nonce)
    }
}

/// Errors produced by the `se-wire/1` codec.
#[derive(Debug, thiserror::Error)]
pub enum WireError {
    /// Underlying stream I/O failure.
    #[error("wire io error: {0}")]
    Io(#[from] io::Error),
    /// Channel header did not start with `[0x53, 0x01]`.
    #[error("bad channel header: magic=0x{magic:02x} version=0x{version:02x}")]
    BadHeader { magic: u8, version: u8 },
    /// Unknown channel kind byte.
    #[error("unknown channel kind: 0x{0:02x}")]
    UnknownChannelKind(u8),
    /// Unknown frame type byte.
    #[error("unknown frame type: 0x{0:02x}")]
    UnknownFrameType(u8),
    /// Peer declared a payload longer than the caller's limit.
    #[error("frame payload too large: {len} bytes exceeds limit {max_len}")]
    FrameTooLarge { len: u32, max_len: usize },
    /// Ping/Pong frame did not carry exactly 8 bytes.
    #[error("invalid ping payload length: {0}")]
    InvalidPingLen(usize),
    /// JSON (de)serialization failure.
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    /// `TransportDescriptor` carried an empty or malformed SPKI pin.
    #[error("invalid SPKI pin: must be 64 lowercase hex characters")]
    InvalidPin,
    /// `TransportDescriptor` carried an ALPN this crate does not speak.
    #[error("unsupported ALPN: {0}")]
    UnsupportedAlpn(String),
}

/// Result alias for codec operations.
pub type WireResult<T> = Result<T, WireError>;

/// Structural equality: two errors are equal when they are the same variant
/// with the same payload. `io::Error` and `serde_json::Error` are compared by
/// their `Display` output because they do not implement `PartialEq`.
impl PartialEq for WireError {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Io(a), Self::Io(b)) => a.to_string() == b.to_string(),
            (Self::BadHeader { magic: am, version: av }, Self::BadHeader { magic: bm, version: bv }) => {
                am == bm && av == bv
            }
            (Self::UnknownChannelKind(a), Self::UnknownChannelKind(b)) => a == b,
            (Self::UnknownFrameType(a), Self::UnknownFrameType(b)) => a == b,
            (
                Self::FrameTooLarge { len: al, max_len: am },
                Self::FrameTooLarge { len: bl, max_len: bm },
            ) => al == bl && am == bm,
            (Self::InvalidPingLen(a), Self::InvalidPingLen(b)) => a == b,
            (Self::Json(a), Self::Json(b)) => a.to_string() == b.to_string(),
            (Self::InvalidPin, Self::InvalidPin) => true,
            (Self::UnsupportedAlpn(a), Self::UnsupportedAlpn(b)) => a == b,
            _ => false,
        }
    }
}

/// Encode the 3-byte channel header.
pub fn channel_header_bytes(kind: ChannelKind) -> [u8; CHANNEL_HEADER_LEN] {
    [WIRE_MAGIC, WIRE_VERSION, kind.code()]
}

/// Write the 3-byte channel header (`[0x53, 0x01, kind]`).
pub async fn write_channel_header<W>(writer: &mut W, kind: ChannelKind) -> WireResult<()>
where
    W: AsyncWrite + Unpin,
{
    writer.write_all(&channel_header_bytes(kind)).await?;
    Ok(())
}

/// Read and validate the 3-byte channel header.
pub async fn read_channel_header<R>(reader: &mut R) -> WireResult<ChannelKind>
where
    R: AsyncRead + Unpin,
{
    let mut header = [0u8; CHANNEL_HEADER_LEN];
    reader.read_exact(&mut header).await?;
    decode_channel_header(&header)
}

/// Decode a channel header from bytes (no I/O).
pub fn decode_channel_header(bytes: &[u8]) -> WireResult<ChannelKind> {
    if bytes.len() < CHANNEL_HEADER_LEN {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "channel header shorter than 3 bytes",
        )
        .into());
    }
    let [magic, version, kind] = [bytes[0], bytes[1], bytes[2]];
    if magic != WIRE_MAGIC || version != WIRE_VERSION {
        return Err(WireError::BadHeader { magic, version });
    }
    ChannelKind::try_from(kind)
}

/// Encode a frame (header + payload) into a freshly allocated buffer.
pub fn encode_frame(frame: &Frame) -> Bytes {
    let len = frame.payload.len();
    debug_assert!(len <= u32::MAX as usize);
    let mut out = BytesMut::with_capacity(FRAME_HEADER_LEN + len);
    out.put_u8(frame.frame_type.code());
    out.put_u32(len as u32);
    out.extend_from_slice(&frame.payload);
    out.freeze()
}

/// Write a frame (`[frame_type][len: u32 BE][payload]`).
pub async fn write_frame<W>(writer: &mut W, frame: &Frame) -> WireResult<()>
where
    W: AsyncWrite + Unpin,
{
    let len = frame.payload.len();
    if len > u32::MAX as usize {
        return Err(WireError::FrameTooLarge {
            len: u32::MAX,
            max_len: u32::MAX as usize,
        });
    }
    let mut header = [0u8; FRAME_HEADER_LEN];
    header[0] = frame.frame_type.code();
    header[1..5].copy_from_slice(&(len as u32).to_be_bytes());
    writer.write_all(&header).await?;
    writer.write_all(&frame.payload).await?;
    Ok(())
}

/// Read one frame, refusing any payload longer than `max_len`.
///
/// The length prefix is checked before the payload buffer is allocated, so an
/// oversized frame never causes a large allocation. On rejection the stream is
/// left at an unknown position and should be discarded.
pub async fn read_frame<R>(reader: &mut R, max_len: usize) -> WireResult<Frame>
where
    R: AsyncRead + Unpin,
{
    let mut header = [0u8; FRAME_HEADER_LEN];
    reader.read_exact(&mut header).await?;
    decode_frame_header(header, max_len, reader).await
}

/// Read one frame using the default limit for `kind`.
pub async fn read_frame_for<R>(reader: &mut R, kind: ChannelKind) -> WireResult<Frame>
where
    R: AsyncRead + Unpin,
{
    read_frame(reader, kind.max_frame_size()).await
}

async fn decode_frame_header<R>(
    header: [u8; FRAME_HEADER_LEN],
    max_len: usize,
    reader: &mut R,
) -> WireResult<Frame>
where
    R: AsyncRead + Unpin,
{
    let frame_type = FrameType::try_from(header[0])?;
    let len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]);
    if len as usize > max_len {
        return Err(WireError::FrameTooLarge {
            len,
            max_len: max_len.min(u32::MAX as usize),
        });
    }
    let mut payload = vec![0u8; len as usize];
    reader.read_exact(&mut payload).await?;
    Ok(Frame {
        frame_type,
        payload: Bytes::from(payload),
    })
}

/// Read exactly `len` bytes as the Ping/Pong nonce from a decoded frame.
pub fn ping_nonce(frame: &Frame) -> WireResult<[u8; PING_PAYLOAD_LEN]> {
    frame.ping_nonce().ok_or(WireError::InvalidPingLen(frame.payload.len()))
}

// ---------------------------------------------------------------------------
// Desktop keyframe (IDR) dedicated unidirectional streams
// ---------------------------------------------------------------------------
//
// Weak-network remote-desktop black screens come from large IDR keyframes
// queuing behind earlier frames on the ordered Desktop bidi stream. Sending
// each IDR on its own cancellable unidirectional stream sidesteps the queue:
// a newer IDR cancels the in-flight older one (best-effort reset / abort),
// and explicit QUIC stream priorities keep control + input above video.
//
// Wire layouts (self-describing; no 3-byte channel header):
//
// ```text
// direct: [0x06][seq: u32 BE][len: u32 BE][payload]
// relay:  [0x13][client_id: u64 BE][seq: u32 BE][len: u32 BE][payload]
// ```
//
// `payload` is the verbatim binary desktop frame packet
// (`[u32 BE jsonLen][JSON header][media bytes]`).

/// Maximum accepted desktop frame payload on keyframe uni-streams (32 MiB).
pub const MAX_DESKTOP_FRAME_BYTES: u32 = 32 * 1024 * 1024;

/// Length of the direct keyframe uni-stream header (`kind + seq + len`).
pub const KEYFRAME_UNI_HEADER_LEN: usize = 9;
/// Length of the relay keyframe uni-stream header (`kind + client_id + seq + len`).
pub const RELAY_KEYFRAME_UNI_HEADER_LEN: usize = 17;

/// A decoded keyframe uni-stream header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyframeUniHeader {
    /// Frame sequence number (truncated `u32` of the JSON header's `seq`).
    pub seq: u32,
    /// Payload length in bytes; never above [`MAX_DESKTOP_FRAME_BYTES`].
    pub len: u32,
}

/// Encode the direct keyframe uni-stream header: `[0x06][seq][len]` followed
/// by `payload`. Enforces the 32 MiB payload ceiling.
pub fn encode_desktop_keyframe_uni(seq: u32, payload: &[u8]) -> WireResult<Bytes> {
    if payload.len() > MAX_DESKTOP_FRAME_BYTES as usize {
        return Err(WireError::FrameTooLarge {
            len: payload.len().min(u32::MAX as usize) as u32,
            max_len: MAX_DESKTOP_FRAME_BYTES as usize,
        });
    }
    let mut out = BytesMut::with_capacity(KEYFRAME_UNI_HEADER_LEN + payload.len());
    out.put_u8(ChannelKind::DesktopKeyframeUni.code());
    out.put_u32(seq);
    out.put_u32(payload.len() as u32);
    out.extend_from_slice(payload);
    Ok(out.freeze())
}

/// Encode the relay keyframe uni-stream header: `[0x13][client_id][seq][len]`
/// followed by `payload`. Enforces the 32 MiB payload ceiling.
pub fn encode_relay_desktop_keyframe_uni(client_id: u64, seq: u32, payload: &[u8]) -> WireResult<Bytes> {
    if payload.len() > MAX_DESKTOP_FRAME_BYTES as usize {
        return Err(WireError::FrameTooLarge {
            len: payload.len().min(u32::MAX as usize) as u32,
            max_len: MAX_DESKTOP_FRAME_BYTES as usize,
        });
    }
    let mut out = BytesMut::with_capacity(RELAY_KEYFRAME_UNI_HEADER_LEN + payload.len());
    out.put_u8(ChannelKind::RelayDesktopKeyframeUni.code());
    out.put_u64(client_id);
    out.put_u32(seq);
    out.put_u32(payload.len() as u32);
    out.extend_from_slice(payload);
    Ok(out.freeze())
}

fn bad_keyframe_header() -> WireError {
    io::Error::new(io::ErrorKind::InvalidData, "malformed keyframe uni-stream header").into()
}

fn decode_len(bytes: &[u8]) -> WireResult<u32> {
    let len = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    if len > MAX_DESKTOP_FRAME_BYTES {
        return Err(WireError::FrameTooLarge {
            len,
            max_len: MAX_DESKTOP_FRAME_BYTES as usize,
        });
    }
    Ok(len)
}

/// Decode a direct keyframe uni-stream header without I/O. `bytes` must
/// contain at least the 9-byte header; the payload may still be missing.
pub fn decode_desktop_keyframe_uni_header(bytes: &[u8]) -> WireResult<KeyframeUniHeader> {
    if bytes.len() < KEYFRAME_UNI_HEADER_LEN {
        return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "keyframe uni header shorter than 9 bytes").into());
    }
    if bytes[0] != ChannelKind::DesktopKeyframeUni.code() {
        return Err(bad_keyframe_header());
    }
    let seq = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
    let len = decode_len(&bytes[5..9])?;
    Ok(KeyframeUniHeader { seq, len })
}

/// Decode a relay keyframe uni-stream header without I/O. Returns the
/// `client_id` alongside the direct header fields.
pub fn decode_relay_desktop_keyframe_uni_header(bytes: &[u8]) -> WireResult<(u64, KeyframeUniHeader)> {
    if bytes.len() < RELAY_KEYFRAME_UNI_HEADER_LEN {
        return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "relay keyframe uni header shorter than 17 bytes").into());
    }
    if bytes[0] != ChannelKind::RelayDesktopKeyframeUni.code() {
        return Err(bad_keyframe_header());
    }
    let client_id = u64::from_be_bytes(bytes[1..9].try_into().map_err(|_| bad_keyframe_header())?);
    let seq = u32::from_be_bytes([bytes[9], bytes[10], bytes[11], bytes[12]]);
    let len = decode_len(&bytes[13..17])?;
    Ok((client_id, KeyframeUniHeader { seq, len }))
}

/// Read one direct keyframe uni-stream fully: header plus exactly `len`
/// payload bytes. The length cap is enforced before any allocation.
pub async fn read_desktop_keyframe_uni<R>(reader: &mut R) -> WireResult<(KeyframeUniHeader, Bytes)>
where
    R: AsyncRead + Unpin,
{
    let mut header = [0u8; KEYFRAME_UNI_HEADER_LEN];
    reader.read_exact(&mut header).await?;
    let header = decode_desktop_keyframe_uni_header(&header)?;
    let mut payload = vec![0u8; header.len as usize];
    reader.read_exact(&mut payload).await?;
    Ok((header, Bytes::from(payload)))
}

/// Read one relay keyframe uni-stream fully: header plus exactly `len`
/// payload bytes. The length cap is enforced before any allocation.
pub async fn read_relay_desktop_keyframe_uni<R>(reader: &mut R) -> WireResult<(u64, KeyframeUniHeader, Bytes)>
where
    R: AsyncRead + Unpin,
{
    let mut header = [0u8; RELAY_KEYFRAME_UNI_HEADER_LEN];
    reader.read_exact(&mut header).await?;
    let (client_id, header) = decode_relay_desktop_keyframe_uni_header(&header)?;
    let mut payload = vec![0u8; header.len as usize];
    reader.read_exact(&mut payload).await?;
    Ok((client_id, header, Bytes::from(payload)))
}

/// Inspect one binary desktop frame packet and, when it is a self-contained
/// repair frame (an IDR keyframe or an LTR `recovery` refresh), return its
/// sequence number truncated to `u32`.
///
/// Binary desktop packets are `[u32 BE jsonLen][JSON header][media bytes]` for
/// both codecs:
///
/// * JPEG keyframe: `{"type":"key", ..., "seq": N}`
/// * H.264 keyframe: `{"type":"h264", ..., "key": true, "seq": N}`
/// * H.264/HEVC LTR refresh: `{"type":"h264", "key": false, "recovery": true, "seq": N}`
///
/// The LTR refresh is P-sized but repairs the picture on its own, so it takes
/// the keyframe route (priority uni-stream) instead of being split into lossy
/// datagrams.
///
/// Anything malformed, truncated, oversized or not a repair frame yields `None`.
/// The function allocates nothing beyond serde's small header parse and never
/// panics on hostile input.
pub fn is_desktop_keyframe_packet(bytes: &[u8]) -> Option<u32> {
    const MAX_HEADER_BYTES: usize = 256 * 1024;
    if bytes.len() < 4 {
        return None;
    }
    let header_len = u32::from_be_bytes(bytes[..4].try_into().ok()?) as usize;
    if header_len == 0 || header_len > MAX_HEADER_BYTES {
        return None;
    }
    let end = 4usize.checked_add(header_len).filter(|end| *end <= bytes.len())?;
    #[derive(serde::Deserialize)]
    struct KeyProbe {
        #[serde(default, rename = "type")]
        frame_type: String,
        #[serde(default)]
        key: bool,
        #[serde(default)]
        recovery: bool,
        seq: u64,
    }
    let probe: KeyProbe = serde_json::from_slice(&bytes[4..end]).ok()?;
    let video = probe.frame_type == "h264" || probe.frame_type == "hevc";
    let is_repair = probe.frame_type == "key"
        || (video && probe.key)
        || (video && probe.recovery);
    is_repair.then_some(probe.seq as u32)
}

// ---------------------------------------------------------------------------
// Typed control messages
// ---------------------------------------------------------------------------

/// Client → host authentication request (first frame on the Control channel).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlAuthRequest {
    /// Bearer token previously issued by `/pair`.
    pub token: String,
    /// Client-provided device identifier (matches the paired device record).
    #[serde(default)]
    pub device_id: String,
    /// Human-readable client name, e.g. "SeRemote (iPhone)".
    #[serde(default)]
    pub client_name: String,
    /// Protocol version the client speaks; currently `1`.
    #[serde(default = "default_protocol_version")]
    pub protocol_version: u8,
    /// Client capabilities, e.g. `["desktop", "terminal", "acp"]`.
    #[serde(default)]
    pub capabilities: Vec<String>,
}

const fn default_protocol_version() -> u8 {
    WIRE_VERSION
}

/// Host → client: authentication succeeded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlAuthOk {
    /// Server-assigned session identifier.
    pub session_id: String,
    /// Authorization generation the client was admitted under.
    pub generation: u64,
    /// Whether the host can deliver desktop frames over unreliable datagrams.
    pub datagrams: bool,
}

impl ControlAuthOk {
    /// Serialize with `"type": "auth_ok"` included for cross-platform clients (iOS Swift + Rust).
    pub fn to_wire_json(&self) -> Result<Vec<u8>, serde_json::Error> {
        serde_json::to_vec(&serde_json::json!({
            "type": "auth_ok",
            "session_id": self.session_id,
            "generation": self.generation,
            "datagrams": self.datagrams,
        }))
    }
}

/// Host → client: authentication failed; the host closes with
/// `APP_ERR_AUTH_FAILED` afterwards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlAuthErr {
    /// Stable machine-readable error code (never a secret).
    pub code: String,
    /// Human-readable message (never a secret).
    pub message: String,
}

/// Payload of a `Close` frame: `{ code, message }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlClosePayload {
    /// Stable machine-readable code, e.g. `DEVICE_REVOKED`.
    pub code: String,
    /// Human-readable message.
    pub message: String,
}

impl ControlClosePayload {
    /// Build a payload.
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

/// Stable close codes carried in `ControlClosePayload::code`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseCode {
    /// This device was revoked by the host.
    DeviceRevoked,
    /// The authorization generation changed; the client must re-pair.
    GenerationChanged,
    /// Authentication failed.
    AuthFailed,
    /// The host is shutting down.
    GoingAway,
}

impl CloseCode {
    /// Wire string for this code.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DeviceRevoked => "DEVICE_REVOKED",
            Self::GenerationChanged => "GENERATION_CHANGED",
            Self::AuthFailed => "AUTH_FAILED",
            Self::GoingAway => "GOING_AWAY",
        }
    }

    /// Parse a close code string.
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "DEVICE_REVOKED" => Self::DeviceRevoked,
            "GENERATION_CHANGED" => Self::GenerationChanged,
            "AUTH_FAILED" => Self::AuthFailed,
            "GOING_AWAY" => Self::GoingAway,
            _ => return None,
        })
    }
}

/// A public address the relay observed for a peer, tagged with its vantage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObservedEndpoint {
    /// Which observer reported this address (e.g. `relay`).
    pub src: String,
    /// The observed `ip:port`.
    pub addr: String,
}

impl ObservedEndpoint {
    /// Build an observed endpoint.
    pub fn new(src: impl Into<String>, addr: impl Into<String>) -> Self {
        Self {
            src: src.into(),
            addr: addr.into(),
        }
    }
}

/// NAT behaviour inferred from how a peer's public mapping changed between
/// two observations from the same local port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NatKind {
    /// Same public port for both probes: endpoint-independent (cone) mapping.
    Cone,
    /// Different public ports: address/port-dependent (symmetric) mapping.
    Symmetric,
    /// Fewer than two observations; classification is not possible.
    Unknown,
}

impl NatKind {
    /// Wire/JSON string for this classification.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Cone => "cone",
            Self::Symmetric => "symmetric",
            Self::Unknown => "unknown",
        }
    }

    /// Parse a classification string; unknown inputs map to [`Self::Unknown`].
    pub fn parse(s: &str) -> Self {
        match s {
            "cone" => Self::Cone,
            "symmetric" => Self::Symmetric,
            _ => Self::Unknown,
        }
    }
}

/// Serialize a typed control message and inject its `"type"` discriminator,
/// keeping the field names exactly as serde renders them (camelCase for the
/// rendezvous messages) so encode and decode agree across platforms.
fn control_message_with_type<T: Serialize>(value: &T, kind: &str) -> Result<Vec<u8>, serde_json::Error> {
    let mut value = serde_json::to_value(value)?;
    if let serde_json::Value::Object(ref mut map) = value {
        map.insert(
            "type".to_string(),
            serde_json::Value::String(kind.to_string()),
        );
    }
    serde_json::to_vec(&value)
}

/// Client → relay/peer: advertise this client and ask for observed endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlClientHello {
    /// Target host id when the relay serves more than one host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    /// Client's private LAN addresses (`ip:port`), for L1 direct attempts.
    #[serde(default)]
    pub client_lan: Vec<String>,
    /// Client's Tailnet addresses (`ip:port`), for L2 direct attempts.
    #[serde(default)]
    pub client_tailnet: Vec<String>,
}

impl ControlClientHello {
    /// Serialize with `"type": "client_hello"` for cross-platform clients.
    pub fn to_wire_json(&self) -> Result<Vec<u8>, serde_json::Error> {
        control_message_with_type(self, "client_hello")
    }
}

/// Relay → client: assignment plus the client's relay-observed endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlClientHelloOk {
    /// Relay-assigned client id (matches the relay datagram envelope id).
    pub client_id: u64,
    /// Public endpoints the relay observed for this client.
    #[serde(default)]
    pub observed: Vec<ObservedEndpoint>,
    /// Inferred NAT classification (`cone` / `symmetric` / `unknown`).
    #[serde(default)]
    pub nat: String,
}

impl ControlClientHelloOk {
    /// Serialize with `"type": "client_hello_ok"`.
    pub fn to_wire_json(&self) -> Result<Vec<u8>, serde_json::Error> {
        control_message_with_type(self, "client_hello_ok")
    }
}

/// Relay → both peers: the full candidate picture for a hole-punch attempt.
///
/// Carries each side's observed public endpoint plus its advertised LAN and
/// Tailnet addresses, and the aggregate NAT verdict, so both ends can start
/// punching toward each other without another round trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlPunchCandidates {
    /// Client the punch is for.
    pub client_id: u64,
    /// Host's relay-observed public endpoint, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_observed: Option<String>,
    /// Host's private LAN addresses.
    #[serde(default)]
    pub host_lan: Vec<String>,
    /// Host's Tailnet addresses.
    #[serde(default)]
    pub host_tailnet: Vec<String>,
    /// Client's relay-observed public endpoint, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_observed: Option<String>,
    /// Client's private LAN addresses.
    #[serde(default)]
    pub client_lan: Vec<String>,
    /// Client's Tailnet addresses.
    #[serde(default)]
    pub client_tailnet: Vec<String>,
    /// Aggregate NAT verdict (`cone` / `symmetric` / `unknown`).
    #[serde(default)]
    pub nat: String,
}

impl ControlPunchCandidates {
    /// Serialize with `"type": "punch_candidates"`.
    pub fn to_wire_json(&self) -> Result<Vec<u8>, serde_json::Error> {
        control_message_with_type(self, "punch_candidates")
    }
}

/// Relay → host: the largest inner datagram the relay can currently forward to
/// one client (`quinn::Connection::max_datagram_size` of the relay→client leg).
///
/// It is re-sent whenever the value changes (PMTU discovery, black-hole
/// fallback) or a new host registers. The host must size relayed desktop
/// chunks to fit, otherwise the relay's `send_datagram` fails with
/// `TooLarge` and the chunk is lost.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlClientDatagramLimit {
    /// Relay-assigned client id (matches the relay datagram envelope id).
    pub client_id: u64,
    /// Max inner datagram bytes (relay envelope excluded); 0 = client gone.
    pub max_datagram_size: u32,
}

impl ControlClientDatagramLimit {
    /// Wire `type` tag.
    pub const TYPE: &'static str = "client_datagram_limit";

    /// Serialize with `"type": "client_datagram_limit"`.
    pub fn to_wire_json(&self) -> Result<Vec<u8>, serde_json::Error> {
        control_message_with_type(self, Self::TYPE)
    }
}

/// Peer → peer: this session switched its active path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlPathSwitch {
    /// New active path (`relay` / `lan` / `tailnet` / `p2p`).
    pub path: String,
    /// The address now in use (`ip:port`, empty for relay).
    #[serde(default)]
    pub addr: String,
    /// Measured round-trip time on the new path, microseconds.
    #[serde(default)]
    pub rtt_us: u32,
    /// Why the switch happened (e.g. `path_failed`, `upgrade`).
    #[serde(default)]
    pub reason: String,
}

impl ControlPathSwitch {
    /// Serialize with `"type": "path_switch"`.
    pub fn to_wire_json(&self) -> Result<Vec<u8>, serde_json::Error> {
        control_message_with_type(self, "path_switch")
    }
}

/// Serialize HTTP headers as a JSON object `{ "k": "v" }` (matching iOS Swift
/// `[String: String]`), while deserializing either a JSON object or a legacy
/// `[["k", "v"]]` array of pairs.
mod headers_wire {
    use serde::de::{MapAccess, SeqAccess, Visitor};
    use serde::ser::SerializeMap;
    use serde::{Deserializer, Serializer};
    use std::fmt;

    pub fn serialize<S>(headers: &[(String, String)], serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut map = serializer.serialize_map(Some(headers.len()))?;
        for (k, v) in headers {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Vec<(String, String)>, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct HeadersVisitor;
        impl<'de> Visitor<'de> for HeadersVisitor {
            type Value = Vec<(String, String)>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object or array of [key, value] header pairs")
            }
            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut out = Vec::new();
                while let Some((k, v)) = map.next_entry::<String, String>()? {
                    out.push((k, v));
                }
                Ok(out)
            }
            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let mut out = Vec::new();
                while let Some(pair) = seq.next_element::<(String, String)>()? {
                    out.push(pair);
                }
                Ok(out)
            }
        }
        deserializer.deserialize_any(HeadersVisitor)
    }
}

/// HTTP request metadata sent as the first frame of an `HttpRpc` stream.
///
/// The body, if any, is sent as a subsequent `Binary` frame so the metadata
/// frame stays small and parseable before the body arrives.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpRpcRequestMeta {
    /// HTTP method, e.g. `GET`.
    pub method: String,
    /// Request path including the query string, e.g. `/api/state?x=1`.
    pub path: String,
    /// Request headers.
    #[serde(default, with = "headers_wire", skip_serializing_if = "Vec::is_empty")]
    pub headers: Vec<(String, String)>,
    /// Total body length in bytes that follows in `Binary` frames.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub body_len: u64,
}

/// HTTP response metadata sent as the first frame of an `HttpRpc` stream reply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpRpcResponseMeta {
    /// HTTP status code.
    pub status: u16,
    /// Response headers.
    #[serde(default, with = "headers_wire", skip_serializing_if = "Vec::is_empty")]
    pub headers: Vec<(String, String)>,
    /// Total body length in bytes that follows in `Binary` frames.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub body_len: u64,
}

fn is_zero(v: &u64) -> bool {
    *v == 0
}

/// One reachable address for a host, ordered by the candidate ladder the
/// client walks (L1 LAN → L2 Tailnet → L3 P2P reflexive → L4 Relay).
///
/// `addr` is always `ip:port`; `dns` optionally carries a MagicDNS/host name
/// the client may prefer to resolve first. Everything is additive on the wire
/// (`candidates` defaults to empty), so older hosts keep advertising/receiving
/// a descriptor with no candidate list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransportCandidate {
    /// Candidate class: `lan`, `tailnet`, `p2p` or `relay`.
    pub kind: String,
    /// Reachable `ip:port`.
    pub addr: String,
    /// Optional resolvable name for the same endpoint (e.g. MagicDNS).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dns: Option<String>,
}

impl TransportCandidate {
    /// Build a candidate.
    pub fn new(kind: impl Into<String>, addr: impl Into<String>, dns: Option<String>) -> Self {
        Self {
            kind: kind.into(),
            addr: addr.into(),
            dns,
        }
    }
}

/// One reachable hybrid endpoint (HTTP/WS origin + optional QUIC endpoint)
/// advertised alongside [`TransportDescriptor`] so clients can concurrently
/// race `LAN > Tailnet > Relay` on cold start and network transitions.
///
/// Additive on the wire: older iOS/web clients ignore `endpoints` and
/// `httpOrigins` safely.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransportEndpoint {
    /// Endpoint class: `"lan"`, `"tailnet"`, or `"relay"`.
    pub kind: String,
    /// Reachable HTTP/HTTPS origin (e.g. `http://192.168.1.10:59048`,
    /// `http://100.64.0.2:59048`, `http://45.119.99.93:8443`, `https://...`).
    pub origin_url: String,
    /// Optional QUIC host for this endpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quic_host: Option<String>,
    /// Optional QUIC UDP port for this endpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quic_port: Option<u16>,
    /// Optional resolvable DNS name (e.g. Tailscale MagicDNS).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dns: Option<String>,
}

impl TransportEndpoint {
    /// Build an endpoint entry.
    pub fn new(
        kind: impl Into<String>,
        origin_url: impl Into<String>,
        quic_host: Option<String>,
        quic_port: Option<u16>,
        dns: Option<String>,
    ) -> Self {
        Self {
            kind: kind.into(),
            origin_url: origin_url.into(),
            quic_host,
            quic_port,
            dns,
        }
    }

    /// Priority rank for hybrid racing: `lan` (0) < `tailnet` (1) < `relay` (2).
    pub fn priority_rank(&self) -> u8 {
        match self.kind.to_ascii_lowercase().as_str() {
            "lan" => 0,
            "tailnet" => 1,
            "relay" => 2,
            _ => 3,
        }
    }
}

/// CamelCase transport discovery payload combining [`TransportDescriptor`]
/// with additive multi-endpoint advertisement (`endpoints` and `httpOrigins`).
///
/// Exposed via `/info`, `/pair`, and `/remote/transport`. Older clients ignore
/// unknown fields (`candidates`, `endpoints`, `httpOrigins`) safely, and when
/// empty those collections are omitted from JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridTransportDescriptor {
    pub quic_port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quic_host: Option<String>,
    pub spki_sha256: String,
    pub alpn: String,
    pub mode: String,
    pub datagrams: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub candidates: Vec<TransportCandidate>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub endpoints: Vec<TransportEndpoint>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub http_origins: Vec<String>,
}

impl HybridTransportDescriptor {
    /// Build a canonical camelCase hybrid descriptor from a base
    /// [`TransportDescriptor`] and zero or more reachable endpoints.
    ///
    /// Endpoints are deduplicated by normalized `origin_url` and sorted in
    /// strict hybrid priority order (`lan` -> `tailnet` -> `relay`).
    pub fn from_descriptor(
        descriptor: &TransportDescriptor,
        endpoints: Vec<TransportEndpoint>,
    ) -> Self {
        let mut normalized: Vec<TransportEndpoint> = Vec::with_capacity(endpoints.len());
        let mut seen_origins = std::collections::HashSet::new();
        let mut sorted = endpoints;
        sorted.sort_by(|a, b| {
            a.priority_rank()
                .cmp(&b.priority_rank())
                .then_with(|| a.origin_url.cmp(&b.origin_url))
        });
        for mut ep in sorted {
            let trimmed = ep.origin_url.trim().trim_end_matches('/').to_string();
            if trimmed.is_empty() {
                continue;
            }
            let key = trimmed.to_ascii_lowercase();
            if seen_origins.insert(key) {
                ep.origin_url = trimmed;
                normalized.push(ep);
            }
        }
        let http_origins: Vec<String> = normalized
            .iter()
            .map(|ep| ep.origin_url.clone())
            .collect();
        Self {
            quic_port: descriptor.quic_port,
            quic_host: descriptor.quic_host.clone(),
            spki_sha256: descriptor.spki_sha256.clone(),
            alpn: descriptor.alpn.clone(),
            mode: descriptor.mode.clone(),
            datagrams: descriptor.datagrams,
            candidates: descriptor.candidates.clone(),
            endpoints: normalized,
            http_origins,
        }
    }
}

/// Transport discovery contract exposed via `/info`, `/pair` and
/// `/remote/transport`.
///
/// `spki_sha256` is the lowercase hex SHA-256 of the host certificate's
/// SubjectPublicKeyInfo DER and is the *only* trust anchor the client uses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransportDescriptor {
    /// UDP port the host's QUIC endpoint listens on.
    pub quic_port: u16,
    /// Optional host override (relay hostname or LAN address).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quic_host: Option<String>,
    /// Lowercase hex SHA-256 of the host certificate SPKI (64 chars).
    pub spki_sha256: String,
    /// ALPN identifier, `se-wire/1`.
    pub alpn: String,
    /// Deployment mode: `lan`, `tailscale` or `relay`.
    pub mode: String,
    /// Whether the path supports QUIC unreliable datagrams.
    pub datagrams: bool,
    /// Ordered candidate addresses (LAN/Tailnet/P2P/Relay) so a client can
    /// race direct paths before falling back to the relay. Empty for hosts
    /// that predate candidate discovery.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub candidates: Vec<TransportCandidate>,
}

impl TransportDescriptor {
    /// Validate the descriptor before it is used to pin a connection.
    ///
    /// Rejects empty pins, non-64-char pins, non-hex pins and unknown ALPNs so
    /// a malformed descriptor can never degrade into "trust anything".
    pub fn validate(&self) -> Result<(), WireError> {
        if !is_valid_spki_pin(&self.spki_sha256) {
            return Err(WireError::InvalidPin);
        }
        if self.alpn.as_bytes() != ALPN_SE_WIRE {
            return Err(WireError::UnsupportedAlpn(self.alpn.clone()));
        }
        Ok(())
    }
}

/// Returns true if `pin` is a well-formed lowercase hex SHA-256 pin.
pub fn is_valid_spki_pin(pin: &str) -> bool {
    pin.len() == 64
        && pin
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_kind_round_trip() {
        for kind in [
            ChannelKind::Control,
            ChannelKind::HttpRpc,
            ChannelKind::Acp,
            ChannelKind::Terminal,
            ChannelKind::Desktop,
            ChannelKind::DesktopKeyframeUni,
            ChannelKind::RelayRegister,
            ChannelKind::RelayClientStream,
            ChannelKind::RelayTcpStream,
            ChannelKind::RelayDesktopKeyframeUni,
        ] {
            assert_eq!(ChannelKind::from_code(kind.code()), Some(kind));
            assert_eq!(channel_header_bytes(kind), [0x53, 0x01, kind.code()]);
        }
        assert_eq!(ChannelKind::from_code(0x00), None);
        assert_eq!(ChannelKind::from_code(0x07), None);
        assert!(ChannelKind::try_from(0x07u8).is_err());
    }

    #[test]
    fn keyframe_uni_direct_header_round_trip() {
        let payload = b"fake-jpeg-payload";
        let encoded = encode_desktop_keyframe_uni(7, payload).unwrap();
        assert_eq!(encoded[0], 0x06);
        assert_eq!(&encoded[1..5], &7u32.to_be_bytes());
        assert_eq!(&encoded[5..9], &(payload.len() as u32).to_be_bytes());
        assert_eq!(&encoded[9..], payload);

        let header = decode_desktop_keyframe_uni_header(&encoded).unwrap();
        assert_eq!(header, KeyframeUniHeader { seq: 7, len: payload.len() as u32 });

        // Truncated input must error, never panic.
        assert!(decode_desktop_keyframe_uni_header(&encoded[..4]).is_err());
        assert!(decode_desktop_keyframe_uni_header(&[]).is_err());
        let mut wrong_kind = encoded.to_vec();
        wrong_kind[0] = 0x13;
        assert!(decode_desktop_keyframe_uni_header(&wrong_kind).is_err());

        // Lengths above 32 MiB are rejected before allocation.
        let mut huge = encoded.to_vec();
        huge[5..9].copy_from_slice(&(MAX_DESKTOP_FRAME_BYTES + 1).to_be_bytes());
        assert!(matches!(
            decode_desktop_keyframe_uni_header(&huge),
            Err(WireError::FrameTooLarge { .. })
        ));

        // Encode rejects oversize payloads.
        let too_big = vec![0u8; MAX_DESKTOP_FRAME_BYTES as usize + 1];
        assert!(matches!(
            encode_desktop_keyframe_uni(1, &too_big),
            Err(WireError::FrameTooLarge { .. })
        ));
    }

    #[test]
    fn keyframe_uni_relay_header_round_trip() {
        let payload = b"h264-avcc-sample";
        let encoded = encode_relay_desktop_keyframe_uni(0xDEAD_BEEF, 42, payload).unwrap();
        assert_eq!(encoded[0], 0x13);
        assert_eq!(&encoded[1..9], &0xDEAD_BEEFu64.to_be_bytes());
        assert_eq!(&encoded[9..13], &42u32.to_be_bytes());
        assert_eq!(&encoded[13..17], &(payload.len() as u32).to_be_bytes());
        assert_eq!(&encoded[17..], payload);

        let (client_id, header) = decode_relay_desktop_keyframe_uni_header(&encoded).unwrap();
        assert_eq!(client_id, 0xDEAD_BEEF);
        assert_eq!(header, KeyframeUniHeader { seq: 42, len: payload.len() as u32 });

        assert!(decode_relay_desktop_keyframe_uni_header(&encoded[..9]).is_err());
        let mut wrong_kind = encoded.to_vec();
        wrong_kind[0] = 0x06;
        assert!(decode_relay_desktop_keyframe_uni_header(&wrong_kind).is_err());

        let mut huge = encoded.to_vec();
        huge[13..17].copy_from_slice(&(MAX_DESKTOP_FRAME_BYTES + 5).to_be_bytes());
        assert!(matches!(
            decode_relay_desktop_keyframe_uni_header(&huge),
            Err(WireError::FrameTooLarge { .. })
        ));

        let too_big = vec![0u8; MAX_DESKTOP_FRAME_BYTES as usize + 1];
        assert!(matches!(
            encode_relay_desktop_keyframe_uni(1, 1, &too_big),
            Err(WireError::FrameTooLarge { .. })
        ));
    }

    #[test]
    fn keyframe_uni_async_read_round_trip() {
        use tokio::io::duplex;
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let (mut tx, mut rx) = duplex(4096);
            let payload = vec![0xABu8; 1000];
            tx.write_all(&encode_desktop_keyframe_uni(9, &payload).unwrap()).await.unwrap();
            tx.flush().await.unwrap();
            let (header, got) = read_desktop_keyframe_uni(&mut rx).await.unwrap();
            assert_eq!(header.seq, 9);
            assert_eq!(header.len, 1000);
            assert_eq!(&got[..], &payload[..]);

            let (mut tx, mut rx) = duplex(4096);
            tx.write_all(&encode_relay_desktop_keyframe_uni(55, 9, &payload).unwrap()).await.unwrap();
            tx.flush().await.unwrap();
            let (client_id, header, got) = read_relay_desktop_keyframe_uni(&mut rx).await.unwrap();
            assert_eq!(client_id, 55);
            assert_eq!(header.seq, 9);
            assert_eq!(&got[..], &payload[..]);

            // An empty payload is legal: len 0 reads back zero bytes.
            let (mut tx, mut rx) = duplex(64);
            tx.write_all(&encode_desktop_keyframe_uni(1, &[]).unwrap()).await.unwrap();
            tx.flush().await.unwrap();
            let (_, got) = read_desktop_keyframe_uni(&mut rx).await.unwrap();
            assert!(got.is_empty());
        });
    }

    #[test]
    fn is_desktop_keyframe_packet_detects_jpeg_and_h264_keyframes() {
        fn packet(header_json: &str, media: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&(header_json.len() as u32).to_be_bytes());
            out.extend_from_slice(header_json.as_bytes());
            out.extend_from_slice(media);
            out
        }

        // JPEG keyframe: type "key".
        let jpeg_key = packet(
            r#"{"type":"key","display":"macos:1","seq":99,"w":1920,"h":1080,"tiles":[{"x":0,"y":0,"w":1920,"h":1080,"len":4}]}"#,
            b"jpeg",
        );
        assert_eq!(is_desktop_keyframe_packet(&jpeg_key), Some(99));

        // JPEG delta tiles: type "tiles" is NOT a keyframe.
        let jpeg_tiles = packet(
            r#"{"type":"tiles","display":"macos:1","seq":100,"w":1920,"h":1080,"tiles":[{"x":0,"y":0,"w":128,"h":128,"len":4}]}"#,
            b"jpeg",
        );
        assert_eq!(is_desktop_keyframe_packet(&jpeg_tiles), None);

        // H.264 IDR: type "h264" with key true.
        let h264_key = packet(
            r#"{"type":"h264","display":"macos:1","seq":7,"w":1280,"h":720,"key":true,"ps":[10,5],"len":100}"#,
            b"avcc",
        );
        assert_eq!(is_desktop_keyframe_packet(&h264_key), Some(7));

        // H.264 P-frame: key false.
        let h264_delta = packet(
            r#"{"type":"h264","display":"macos:1","seq":8,"w":1280,"h":720,"key":false,"ps":[],"len":50}"#,
            b"avcc",
        );
        assert_eq!(is_desktop_keyframe_packet(&h264_delta), None);

        // Malformed inputs never panic and never yield a sequence.
        assert_eq!(is_desktop_keyframe_packet(&[]), None);
        assert_eq!(is_desktop_keyframe_packet(&[0, 0, 0]), None);
        assert_eq!(is_desktop_keyframe_packet(&[0, 0, 0, 0]), None);
        assert_eq!(is_desktop_keyframe_packet(&[0, 0, 0, 5]), None); // truncated header
        assert_eq!(is_desktop_keyframe_packet(&[0xFF, 0xFF, 0xFF, 0xFF]), None); // huge header
        let mut bad_json = Vec::new();
        bad_json.extend_from_slice(&5u32.to_be_bytes());
        bad_json.extend_from_slice(b"xxxxx");
        assert_eq!(is_desktop_keyframe_packet(&bad_json), None);

        // u64 seq truncates to u32 without overflow panics.
        let big_seq = packet(r#"{"type":"key","seq":4294967297}"#, b"x");
        assert_eq!(is_desktop_keyframe_packet(&big_seq), Some(1));
    }

    /// RV-003: an LTR `recovery` refresh is P-sized (`key: false`) but repairs
    /// the picture on its own, so it must take the keyframe route (priority
    /// uni-stream) rather than being split into lossy datagrams.
    #[test]
    fn is_desktop_keyframe_packet_routes_ltr_recovery_frames_like_keyframes() {
        fn packet(header_json: &str, media: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&(header_json.len() as u32).to_be_bytes());
            out.extend_from_slice(header_json.as_bytes());
            out.extend_from_slice(media);
            out
        }

        // H.264 LTR refresh: key false, recovery true.
        let h264_refresh = packet(
            r#"{"type":"h264","display":"macos:1","seq":21,"w":1280,"h":720,"key":false,"ps":[],"len":40,"ltr":7,"recovery":true,"ts":123}"#,
            b"avcc",
        );
        assert_eq!(is_desktop_keyframe_packet(&h264_refresh), Some(21));

        // HEVC LTR refresh: same rule.
        let hevc_refresh = packet(
            r#"{"type":"hevc","display":"macos:1","seq":22,"w":1280,"h":720,"key":false,"ps":[],"len":40,"recovery":true}"#,
            b"hvcc",
        );
        assert_eq!(is_desktop_keyframe_packet(&hevc_refresh), Some(22));

        // `recovery: false` and `recovery` on a non-video frame are ignored.
        let h264_delta_with_ltr = packet(
            r#"{"type":"h264","display":"macos:1","seq":23,"w":1280,"h":720,"key":false,"ps":[],"len":40,"ltr":7,"recovery":false,"ts":124}"#,
            b"avcc",
        );
        assert_eq!(is_desktop_keyframe_packet(&h264_delta_with_ltr), None);
        let tiles_with_recovery = packet(
            r#"{"type":"tiles","display":"macos:1","seq":24,"w":2,"h":2,"tiles":[],"recovery":true}"#,
            b"jpeg",
        );
        assert_eq!(is_desktop_keyframe_packet(&tiles_with_recovery), None);

        // A delta carrying only `ts`/`ltr` (delay ABR without refresh) is still
        // a plain delta.
        let ts_only_delta = packet(
            r#"{"type":"h264","display":"macos:1","seq":25,"w":1280,"h":720,"key":false,"ps":[],"len":40,"ts":125}"#,
            b"avcc",
        );
        assert_eq!(is_desktop_keyframe_packet(&ts_only_delta), None);
    }

    #[test]
    fn is_desktop_keyframe_packet_detects_hevc_idr_not_hevc_delta() {
        fn packet(header_json: &str, media: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&(header_json.len() as u32).to_be_bytes());
            out.extend_from_slice(header_json.as_bytes());
            out.extend_from_slice(media);
            out
        }

        // HEVC IDR: type "hevc" with key true routes onto the keyframe uni-stream.
        let hevc_key = packet(
            r#"{"type":"hevc","display":"macos:1","seq":11,"w":1280,"h":720,"key":true,"ps":[10,5],"len":100}"#,
            b"hvcc",
        );
        assert_eq!(is_desktop_keyframe_packet(&hevc_key), Some(11));

        // HEVC delta (P-frame): key false must NOT match.
        let hevc_delta = packet(
            r#"{"type":"hevc","display":"macos:1","seq":12,"w":1280,"h":720,"key":false,"ps":[],"len":50}"#,
            b"hvcc",
        );
        assert_eq!(is_desktop_keyframe_packet(&hevc_delta), None);

        // HEVC with the key field absent entirely must NOT match either.
        let hevc_no_key_field = packet(
            r#"{"type":"hevc","display":"macos:1","seq":13,"w":1280,"h":720,"ps":[],"len":50}"#,
            b"hvcc",
        );
        assert_eq!(is_desktop_keyframe_packet(&hevc_no_key_field), None);
    }

    #[test]
    fn desktop_channel_has_larger_limit() {
        assert_eq!(ChannelKind::Control.max_frame_size(), MAX_FRAME_SIZE);
        assert_eq!(ChannelKind::Desktop.max_frame_size(), MAX_DESKTOP_FRAME_SIZE);
        assert_eq!(ChannelKind::RelayTcpStream.max_frame_size(), MAX_FRAME_SIZE);
    }

    #[test]
    fn frame_type_round_trip() {
        for ft in [
            FrameType::Text,
            FrameType::Binary,
            FrameType::Ping,
            FrameType::Pong,
            FrameType::Close,
        ] {
            assert_eq!(FrameType::from_code(ft.code()), Some(ft));
        }
        assert_eq!(FrameType::from_code(0x06), None);
        assert!(FrameType::try_from(0x99u8).is_err());
    }

    #[test]
    fn decode_channel_header_rejects_bad_magic_or_version() {
        assert_eq!(
            decode_channel_header(&[0x53, 0x01, 0x01]),
            Ok(ChannelKind::Control)
        );
        assert!(matches!(
            decode_channel_header(&[0x52, 0x01, 0x01]),
            Err(WireError::BadHeader { magic: 0x52, version: 0x01 })
        ));
        assert!(matches!(
            decode_channel_header(&[0x53, 0x02, 0x01]),
            Err(WireError::BadHeader { magic: 0x53, version: 0x02 })
        ));
        assert!(matches!(
            decode_channel_header(&[0x53, 0x01, 0x7f]),
            Err(WireError::UnknownChannelKind(0x7f))
        ));
        assert!(matches!(
            decode_channel_header(&[0x53]),
            Err(WireError::Io(_))
        ));
    }

    #[test]
    fn encode_frame_layout_is_exact() {
        let frame = Frame::binary(Bytes::from_static(&[0xAA, 0xBB, 0xCC]));
        let bytes = encode_frame(&frame);
        assert_eq!(&bytes[..5], &[0x02, 0x00, 0x00, 0x00, 0x03]);
        assert_eq!(&bytes[5..], &[0xAA, 0xBB, 0xCC]);

        let empty = Frame::text("");
        assert_eq!(&encode_frame(&empty)[..], &[0x01, 0, 0, 0, 0]);

        let big = Frame::binary(vec![0u8; 70_000]);
        assert_eq!(&encode_frame(&big)[..5], &[0x02, 0x00, 0x01, 0x11, 0x70]);
    }

    #[test]
    fn ping_nonce_requires_eight_bytes_on_ping_frames() {
        let nonce = [1u8, 2, 3, 4, 5, 6, 7, 8];
        let ping = Frame::ping(nonce);
        assert_eq!(ping_nonce(&ping), Ok(nonce));
        assert_eq!(ping_nonce(&Frame::pong(nonce)), Ok(nonce));
        assert_eq!(ping_nonce(&Frame::ping(nonce)).unwrap(), nonce);

        let bad = Frame {
            frame_type: FrameType::Ping,
            payload: Bytes::from_static(&[1, 2, 3]),
        };
        assert!(matches!(ping_nonce(&bad), Err(WireError::InvalidPingLen(3))));
        assert!(ping_nonce(&Frame::text("12345678")).is_err());
    }

    #[test]
    fn frame_json_helpers() {
        let f = Frame::text(r#"{"a":1}"#);
        assert_eq!(f.as_text(), Some(r#"{"a":1}"#));
        assert_eq!(f.as_json::<serde_json::Value>().unwrap()["a"], 1);
        assert!(Frame::binary(b"{}" as &[u8]).as_text().is_none());

        let close = Frame::close_json(&ControlClosePayload::new("DEVICE_REVOKED", "bye")).unwrap();
        assert_eq!(close.frame_type, FrameType::Close);
        let parsed: ControlClosePayload = close.as_json().unwrap();
        assert_eq!(parsed.code, "DEVICE_REVOKED");
        assert_eq!(CloseCode::parse(&parsed.code), Some(CloseCode::DeviceRevoked));
    }

    #[test]
    fn close_code_round_trip() {
        for code in [
            CloseCode::DeviceRevoked,
            CloseCode::GenerationChanged,
            CloseCode::AuthFailed,
            CloseCode::GoingAway,
        ] {
            assert_eq!(CloseCode::parse(code.as_str()), Some(code));
        }
        assert_eq!(CloseCode::parse("nope"), None);
    }

    #[test]
    fn transport_descriptor_validation() {
        let good = TransportDescriptor {
            quic_port: 4433,
            quic_host: Some("192.168.1.10".into()),
            spki_sha256: "ab".repeat(32),
            alpn: "se-wire/1".into(),
            mode: "lan".into(),
            datagrams: true,
            candidates: Vec::new(),
        };
        assert!(good.validate().is_ok());

        let json = serde_json::to_value(&good).unwrap();
        assert_eq!(json["alpn"], "se-wire/1");
        assert_eq!(json["spki_sha256"], "ab".repeat(32));
        assert_eq!(json["datagrams"], true);
        let back: TransportDescriptor = serde_json::from_value(json).unwrap();
        assert_eq!(back, good);

        let mut empty_pin = good.clone();
        empty_pin.spki_sha256 = String::new();
        assert!(matches!(empty_pin.validate(), Err(WireError::InvalidPin)));

        let mut short = good.clone();
        short.spki_sha256 = "abcd".into();
        assert!(matches!(short.validate(), Err(WireError::InvalidPin)));

        let mut upper = good.clone();
        upper.spki_sha256 = "AB".repeat(32);
        assert!(matches!(upper.validate(), Err(WireError::InvalidPin)));

        let mut non_hex = good.clone();
        non_hex.spki_sha256 = "zz".repeat(32);
        assert!(matches!(non_hex.validate(), Err(WireError::InvalidPin)));

        let mut wrong_alpn = good.clone();
        wrong_alpn.alpn = "se-relay/1".into();
        assert!(matches!(
            wrong_alpn.validate(),
            Err(WireError::UnsupportedAlpn(a)) if a == "se-relay/1"
        ));

        let mut no_host = good;
        no_host.quic_host = None;
        let json = serde_json::to_value(&no_host).unwrap();
        assert!(json.get("quic_host").is_none());
    }

    #[test]
    fn typed_control_messages_json_shape() {
        let req = ControlAuthRequest {
            token: "t".into(),
            device_id: "d".into(),
            client_name: "iPhone".into(),
            protocol_version: 1,
            capabilities: vec!["desktop".into()],
        };
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(v["token"], "t");
        assert_eq!(v["protocol_version"], 1);
        assert_eq!(v["capabilities"], serde_json::json!(["desktop"]));
        let back: ControlAuthRequest = serde_json::from_value(v).unwrap();
        assert_eq!(back, req);

        let ok = ControlAuthOk {
            session_id: "s".into(),
            generation: 7,
            datagrams: true,
        };
        let v = serde_json::to_value(&ok).unwrap();
        assert_eq!(v["generation"], 7);
        assert_eq!(serde_json::from_value::<ControlAuthOk>(v).unwrap(), ok);

        let err = ControlAuthErr {
            code: "AUTH_FAILED".into(),
            message: "bad token".into(),
        };
        let v = serde_json::to_value(&err).unwrap();
        assert_eq!(v["code"], "AUTH_FAILED");

        let req_meta = HttpRpcRequestMeta {
            method: "POST".into(),
            path: "/api/terminal".into(),
            headers: vec![("content-type".into(), "application/json".into())],
            body_len: 12,
        };
        let v = serde_json::to_value(&req_meta).unwrap();
        assert_eq!(v["headers"]["content-type"], "application/json");
        assert_eq!(serde_json::from_value::<HttpRpcRequestMeta>(v).unwrap(), req_meta);
        // Also accept legacy array-of-pairs header form and iOS minimal auth JSON.
        let legacy: HttpRpcRequestMeta = serde_json::from_str(
            r#"{"method":"GET","path":"/health","headers":[["x-test","1"]]}"#,
        )
        .unwrap();
        assert_eq!(legacy.headers, vec![("x-test".into(), "1".into())]);
        let ios_auth: ControlAuthRequest = serde_json::from_str(
            r#"{"type":"auth","token":"tok","client":"ios","binaryTerminal":true}"#,
        )
        .unwrap();
        assert_eq!(ios_auth.token, "tok");
        assert_eq!(ios_auth.protocol_version, WIRE_VERSION);
        let ok_wire: serde_json::Value = serde_json::from_slice(&ok.to_wire_json().unwrap()).unwrap();
        assert_eq!(ok_wire["type"], "auth_ok");

        let resp_meta = HttpRpcResponseMeta {
            status: 200,
            headers: vec![],
            body_len: 0,
        };
        let v = serde_json::to_value(&resp_meta).unwrap();
        assert_eq!(v["status"], 200);
        assert_eq!(serde_json::from_value::<HttpRpcResponseMeta>(v).unwrap(), resp_meta);
    }

    #[test]
    fn http_rpc_meta_omits_default_empty_collections() {
        let meta = HttpRpcRequestMeta {
            method: "GET".into(),
            path: "/info".into(),
            headers: vec![],
            body_len: 0,
        };
        let s = serde_json::to_string(&meta).unwrap();
        assert!(!s.contains("\"headers\":[]"), "empty headers should be omitted: {s}");
        assert!(!s.contains("body_len"), "zero body_len should be omitted: {s}");
    }

    #[test]
    fn hybrid_transport_descriptor_sorts_dedupes_and_stays_backward_compatible() {
        let base = TransportDescriptor {
            quic_port: 8443,
            quic_host: Some("45.119.99.93".into()),
            spki_sha256: "ab".repeat(32),
            alpn: "se-wire/1".into(),
            mode: "relay".into(),
            datagrams: true,
            candidates: vec![
                TransportCandidate::new("lan", "192.168.1.10:59048", None),
                TransportCandidate::new("tailnet", "100.64.0.2:59048", Some("mac.ts.net".into())),
            ],
        };
        let hybrid = HybridTransportDescriptor::from_descriptor(
            &base,
            vec![
                TransportEndpoint::new(
                    "relay",
                    "http://45.119.99.93:8443/",
                    Some("45.119.99.93".into()),
                    Some(8443),
                    None,
                ),
                TransportEndpoint::new(
                    "tailnet",
                    "http://100.64.0.2:59048",
                    Some("100.64.0.2".into()),
                    Some(59048),
                    Some("mac.ts.net".into()),
                ),
                TransportEndpoint::new(
                    "lan",
                    "http://192.168.1.10:59048",
                    Some("192.168.1.10".into()),
                    Some(59048),
                    None,
                ),
                // Duplicate origin must be collapsed.
                TransportEndpoint::new("lan", "http://192.168.1.10:59048/", None, None, None),
            ],
        );

        let json = serde_json::to_value(&hybrid).unwrap();
        assert_eq!(json["quicPort"], 8443);
        assert_eq!(json["quicHost"], "45.119.99.93");
        assert_eq!(json["spkiSha256"], "ab".repeat(32));
        assert_eq!(json["candidates"].as_array().unwrap().len(), 2);
        let endpoints = json["endpoints"].as_array().unwrap();
        assert_eq!(endpoints.len(), 3);
        assert_eq!(endpoints[0]["kind"], "lan");
        assert_eq!(endpoints[0]["originUrl"], "http://192.168.1.10:59048");
        assert_eq!(endpoints[1]["kind"], "tailnet");
        assert_eq!(endpoints[1]["dns"], "mac.ts.net");
        assert_eq!(endpoints[2]["kind"], "relay");
        assert_eq!(endpoints[2]["originUrl"], "http://45.119.99.93:8443");
        assert_eq!(
            json["httpOrigins"],
            serde_json::json!([
                "http://192.168.1.10:59048",
                "http://100.64.0.2:59048",
                "http://45.119.99.93:8443"
            ])
        );

        // Old clients that only know the legacy 6 camelCase fields still decode safely.
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct LegacyClientDescriptor {
            quic_port: u16,
            quic_host: Option<String>,
            spki_sha256: String,
            alpn: String,
            mode: String,
            datagrams: bool,
        }
        let legacy: LegacyClientDescriptor = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(legacy.quic_port, 8443);
        assert_eq!(legacy.quic_host.as_deref(), Some("45.119.99.93"));
        assert_eq!(legacy.spki_sha256, "ab".repeat(32));
        assert_eq!(legacy.alpn, "se-wire/1");
        assert_eq!(legacy.mode, "relay");
        assert!(legacy.datagrams);

        // Empty endpoints/httpOrigins are omitted on wire.
        let minimal = HybridTransportDescriptor::from_descriptor(&base, Vec::new());
        let minimal_json = serde_json::to_value(&minimal).unwrap();
        assert!(minimal_json.get("endpoints").is_none());
        assert!(minimal_json.get("httpOrigins").is_none());
    }
}
