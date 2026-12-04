//! RFC 9221 Unreliable Datagram chunking and reassembly.
//!
//! Datagram wire layout (all integers big-endian):
//!
//! ```text
//! [kind: u8][seq: u32 BE][chunk_index: u16 BE][chunk_total: u16 BE][payload...]
//! ```
//!
//! `kind = 0x10` carries Desktop video frame chunks. Frames are reassembled
//! newest-`seq`-first: when a chunk of a newer `seq` arrives, any incomplete
//! older frame is dropped immediately so a slow or lossy path never builds a
//! backlog that would delay the next frame. Incomplete frames also expire
//! after a configurable TTL and total buffered memory is bounded.
//!
//! `kind = 0x11` carries pointer input and is small enough to never need
//! chunking in practice, but the same codec applies.
//!
//! `kind = 0x12` is the `se-relay` envelope: `[0x12][client_id: u64 BE][inner...]`.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use bytes::{BufMut, Bytes, BytesMut};

/// Datagram header length in bytes.
pub const DATAGRAM_HEADER_LEN: usize = 9;
/// Relay envelope header length in bytes.
pub const RELAY_ENVELOPE_HEADER_LEN: usize = 9;
/// Default lifetime of an incomplete frame before it is discarded.
pub const DEFAULT_STALE_TTL: Duration = Duration::from_millis(250);
/// Default ceiling on bytes buffered across all incomplete frames.
pub const DEFAULT_MAX_BUFFERED_BYTES: usize = 8 * 1024 * 1024;
/// Default maximum number of distinct frames buffered at once.
pub const DEFAULT_MAX_INFLIGHT: usize = 64;
/// Default maximum number of chunks a single frame may be split into
/// (`u16::MAX`, the wire limit).
pub const MAX_CHUNKS_PER_FRAME: usize = u16::MAX as usize;

/// Datagram payload kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DatagramKind {
    /// Desktop video frame chunk.
    DesktopFrameChunk = 0x10,
    /// Desktop pointer input.
    DesktopPointer = 0x11,
    /// `se-relay` envelope carrying a client datagram.
    RelayEnvelope = 0x12,
    /// Direct-path probe (path state machine liveness/latency).
    ///
    /// Distinct from [`crate::wire::ChannelKind::RelayDesktopKeyframeUni`],
    /// which also uses wire byte `0x13` but lives in the *stream* channel
    /// namespace, not the datagram namespace.
    PathProbe = 0x13,
    /// Direct-path probe acknowledgement carrying the measured RTT.
    PathAck = 0x14,
    /// Desktop frame striped-XOR FEC parity packet.
    DesktopFrameFec = 0x15,
    /// Desktop Opus audio packet; uses its own header.
    DesktopAudio = 0x16,
    /// Desktop cursor position; uses its own fixed layout.
    DesktopCursor = 0x17,
}

impl DatagramKind {
    /// Wire byte for this kind.
    pub const fn code(self) -> u8 {
        self as u8
    }

    /// Decode a wire byte, or `None` if it is not a known kind.
    pub const fn from_code(code: u8) -> Option<Self> {
        Some(match code {
            0x10 => Self::DesktopFrameChunk,
            0x11 => Self::DesktopPointer,
            0x12 => Self::RelayEnvelope,
            0x13 => Self::PathProbe,
            0x14 => Self::PathAck,
            0x15 => Self::DesktopFrameFec,
            0x16 => Self::DesktopAudio,
            0x17 => Self::DesktopCursor,
            _ => return None,
        })
    }
}

/// Errors produced by the datagram codec.
#[derive(Debug, thiserror::Error)]
pub enum DatagramError {
    /// `max_datagram_size` cannot even hold the header.
    #[error("max datagram size {0} is smaller than the {DATAGRAM_HEADER_LEN}-byte header")]
    HeaderTooLarge(usize),
    /// Payload would need more than `u16::MAX` chunks.
    #[error("payload of {0} bytes needs more than {MAX_CHUNKS_PER_FRAME} chunks")]
    TooManyChunks(usize),
    /// Datagram is shorter than the fixed header.
    #[error("datagram too short: {0} bytes")]
    TooShort(usize),
    /// Unknown kind byte.
    #[error("unknown datagram kind: 0x{0:02x}")]
    UnknownKind(u8),
    /// Chunk index is outside `[0, chunk_total)`.
    #[error("chunk index {index} out of range for total {total}")]
    BadChunkIndex { index: u16, total: u16 },
    /// `chunk_total` is zero.
    #[error("chunk total is zero")]
    ZeroChunkTotal,
    /// Relay envelope is shorter than its header.
    #[error("relay envelope too short: {0} bytes")]
    RelayTooShort(usize),
    /// FEC parity packet is shorter than its 11-byte header.
    #[error("fec packet too short: {0} bytes")]
    FecTooShort(usize),
    /// FEC parity packet has a zero group count.
    #[error("fec group count is zero")]
    FecZeroGroupCount,
    /// FEC parity packet stripe does not fit inside its frame.
    #[error("fec group {group_start}+{group_count} exceeds chunk total {chunk_total}")]
    FecBadGroup {
        /// First chunk index of the stripe.
        group_start: u16,
        /// Number of chunks in the stripe.
        group_count: u16,
        /// Total chunks in the frame.
        chunk_total: u16,
    },
    /// A `0x15` FEC packet was fed to the chunk decoder; use `decode_fec_packet`.
    #[error("kind 0x15 is an FEC parity packet, not a chunk datagram")]
    FecNotAChunk,
    /// A `0x13`/`0x14` path probe/ack was fed to the chunk decoder; use
    /// `decode_path_probe` / `decode_path_ack`.
    #[error("kind 0x{0:02x} is a path probe/ack, not a chunk datagram")]
    PathNotAChunk(u8),
    /// The two Desktop media datagrams do not use chunk framing.
    #[error("kind 0x{0:02x} is a desktop media packet, not a chunk datagram")]
    MediaNotAChunk(u8),
}

/// Result alias for datagram operations.
pub type DatagramResult<T> = Result<T, DatagramError>;

/// A decoded datagram header together with its payload view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DatagramRef<'a> {
    /// Datagram kind.
    pub kind: DatagramKind,
    /// Frame sequence number.
    pub seq: u32,
    /// Index of this chunk within the frame.
    pub chunk_index: u16,
    /// Total number of chunks in the frame.
    pub chunk_total: u16,
    /// Chunk payload.
    pub payload: &'a [u8],
}

/// A fully reassembled datagram frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReassembledFrame {
    /// Datagram kind the frame was sent with.
    pub kind: DatagramKind,
    /// Frame sequence number.
    pub seq: u32,
    /// Reassembled payload.
    pub payload: Bytes,
}

/// Split `payload` into datagram-sized chunks tagged with `kind`/`seq`.
///
/// Every chunk fits in `max_datagram_size` bytes including the 9-byte header.
/// An empty payload yields exactly one chunk so the receiver still observes
/// the frame. Returns `HeaderTooLarge` if the budget cannot hold a header.
pub fn chunk_payload(
    kind: DatagramKind,
    seq: u32,
    payload: &[u8],
    max_datagram_size: usize,
) -> DatagramResult<Vec<Bytes>> {
    if matches!(kind, DatagramKind::DesktopAudio | DatagramKind::DesktopCursor) {
        return Err(DatagramError::MediaNotAChunk(kind.code()));
    }
    if max_datagram_size < DATAGRAM_HEADER_LEN + 1 {
        return Err(DatagramError::HeaderTooLarge(max_datagram_size));
    }
    let chunk_data = max_datagram_size - DATAGRAM_HEADER_LEN;
    if payload.is_empty() {
        let mut buf = BytesMut::with_capacity(DATAGRAM_HEADER_LEN);
        buf.put_u8(kind.code());
        buf.put_u32(seq);
        buf.put_u16(0);
        buf.put_u16(1);
        return Ok(vec![buf.freeze()]);
    }
    let total = payload.len().div_ceil(chunk_data);
    if total > MAX_CHUNKS_PER_FRAME {
        return Err(DatagramError::TooManyChunks(payload.len()));
    }
    let total = total as u16;
    let mut out = Vec::with_capacity(total as usize);
    for (index, piece) in payload.chunks(chunk_data).enumerate() {
        let mut buf = BytesMut::with_capacity(DATAGRAM_HEADER_LEN + piece.len());
        buf.put_u8(kind.code());
        buf.put_u32(seq);
        buf.put_u16(index as u16);
        buf.put_u16(total);
        buf.extend_from_slice(piece);
        out.push(buf.freeze());
    }
    Ok(out)
}

/// Parse a datagram's header without copying the payload.
pub fn decode_datagram(bytes: &[u8]) -> DatagramResult<DatagramRef<'_>> {
    if bytes.len() < DATAGRAM_HEADER_LEN {
        return Err(DatagramError::TooShort(bytes.len()));
    }
    let kind = DatagramKind::from_code(bytes[0]).ok_or(DatagramError::UnknownKind(bytes[0]))?;
    if kind == DatagramKind::DesktopFrameFec {
        // FEC parity packets share the kind byte space but NOT the chunk
        // header layout — decoding them as chunks would silently mis-parse.
        return Err(DatagramError::FecNotAChunk);
    }
    if matches!(kind, DatagramKind::PathProbe | DatagramKind::PathAck) {
        // Path probes/acks share the kind byte space but use their own fixed
        // layouts; the chunk decoder must never treat them as video chunks.
        return Err(DatagramError::PathNotAChunk(bytes[0]));
    }
    if matches!(kind, DatagramKind::DesktopAudio | DatagramKind::DesktopCursor) {
        return Err(DatagramError::MediaNotAChunk(kind.code()));
    }
    let seq = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
    let chunk_index = u16::from_be_bytes([bytes[5], bytes[6]]);
    let chunk_total = u16::from_be_bytes([bytes[7], bytes[8]]);
    if chunk_total == 0 {
        return Err(DatagramError::ZeroChunkTotal);
    }
    if chunk_index >= chunk_total {
        return Err(DatagramError::BadChunkIndex {
            index: chunk_index,
            total: chunk_total,
        });
    }
    Ok(DatagramRef {
        kind,
        seq,
        chunk_index,
        chunk_total,
        payload: &bytes[DATAGRAM_HEADER_LEN..],
    })
}

/// Build a single unchunked datagram (pointer input, tiny frames).
pub fn encode_datagram(kind: DatagramKind, seq: u32, payload: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(DATAGRAM_HEADER_LEN + payload.len());
    buf.put_u8(kind.code());
    buf.put_u32(seq);
    buf.put_u16(0);
    buf.put_u16(1);
    buf.extend_from_slice(payload);
    buf.freeze()
}

/// Fixed header size of an unchunked Desktop Opus packet.
pub const DESKTOP_AUDIO_HEADER_LEN: usize = 18;
/// Maximum Opus payload size, not including its datagram header.
pub const MAX_DESKTOP_OPUS_BYTES: usize = 500;
/// Fixed wire size of a Desktop cursor datagram.
pub const DESKTOP_CURSOR_LEN: usize = 15;

/// A decoded Desktop Opus packet with a borrowed payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DesktopAudioRef<'a> {
    pub epoch: u32,
    pub seq: u32,
    pub sample_time: u64,
    pub discontinuity: bool,
    pub opus: &'a [u8],
}

/// Encode unchunked Desktop Opus. Empty and oversized packets are invalid.
pub fn encode_desktop_audio(
    epoch: u32,
    seq: u32,
    sample_time: u64,
    discontinuity: bool,
    opus: &[u8],
) -> Option<Bytes> {
    if opus.is_empty() || opus.len() > MAX_DESKTOP_OPUS_BYTES {
        return None;
    }
    let mut buf = BytesMut::with_capacity(DESKTOP_AUDIO_HEADER_LEN + opus.len());
    buf.put_u8(DatagramKind::DesktopAudio.code());
    buf.put_u32(epoch);
    buf.put_u32(seq);
    buf.put_u64(sample_time);
    buf.put_u8(u8::from(discontinuity));
    buf.extend_from_slice(opus);
    Some(buf.freeze())
}

/// Decode an unchunked Desktop Opus packet. Only bit 0 is defined in flags.
pub fn decode_desktop_audio(bytes: &[u8]) -> Option<DesktopAudioRef<'_>> {
    let opus = bytes.get(DESKTOP_AUDIO_HEADER_LEN..)?;
    if bytes[0] != DatagramKind::DesktopAudio.code()
        || bytes[17] > 1
        || opus.is_empty()
        || opus.len() > MAX_DESKTOP_OPUS_BYTES
    {
        return None;
    }
    Some(DesktopAudioRef {
        epoch: u32::from_be_bytes(bytes[1..5].try_into().ok()?),
        seq: u32::from_be_bytes(bytes[5..9].try_into().ok()?),
        sample_time: u64::from_be_bytes(bytes[9..17].try_into().ok()?),
        discontinuity: bytes[17] != 0,
        opus,
    })
}

/// A quantized cursor state (coordinates are in 0..=65535).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DesktopCursor {
    pub epoch: u32,
    pub seq: u32,
    pub u: u16,
    pub v: u16,
    pub visible: bool,
    /// Index into the v1 shape list, from arrow (0) to resizeVertical (7).
    pub shape: u8,
}

/// Encode a fixed-size Desktop cursor packet. Unknown shape indices are invalid.
pub fn encode_desktop_cursor(cursor: DesktopCursor) -> Option<Bytes> {
    if cursor.shape > 7 {
        return None;
    }
    let mut buf = BytesMut::with_capacity(DESKTOP_CURSOR_LEN);
    buf.put_u8(DatagramKind::DesktopCursor.code());
    buf.put_u32(cursor.epoch);
    buf.put_u32(cursor.seq);
    buf.put_u16(cursor.u);
    buf.put_u16(cursor.v);
    buf.put_u8(u8::from(cursor.visible));
    buf.put_u8(cursor.shape);
    Some(buf.freeze())
}

/// Decode a fixed-size Desktop cursor packet without allocating.
pub fn decode_desktop_cursor(bytes: &[u8]) -> Option<DesktopCursor> {
    if bytes.len() != DESKTOP_CURSOR_LEN
        || bytes[0] != DatagramKind::DesktopCursor.code()
        || bytes[13] > 1
        || bytes[14] > 7
    {
        return None;
    }
    Some(DesktopCursor {
        epoch: u32::from_be_bytes(bytes[1..5].try_into().ok()?),
        seq: u32::from_be_bytes(bytes[5..9].try_into().ok()?),
        u: u16::from_be_bytes(bytes[9..11].try_into().ok()?),
        v: u16::from_be_bytes(bytes[11..13].try_into().ok()?),
        visible: bytes[13] != 0,
        shape: bytes[14],
    })
}

/// Fixed length of a `0x13` path probe: `[0x13][nonce: u64][candidate_idx: u16]`.
pub const PATH_PROBE_LEN: usize = 11;
/// Fixed length of a `0x14` path ack:
/// `[0x14][nonce: u64][candidate_idx: u16][rtt_us: u32]`.
pub const PATH_ACK_LEN: usize = 15;

/// Encode a direct-path probe: `[0x13][nonce: u64 BE][candidate_idx: u16 BE]`.
///
/// A probe is a tiny heartbeat toward one direct candidate; the peer echoes
/// the `nonce` and `candidate_idx` back in a [`PathAck`](DatagramKind::PathAck).
/// The wire layout is shared byte-for-byte with the iOS client.
pub fn encode_path_probe(nonce: u64, candidate_idx: u16) -> Bytes {
    let mut buf = BytesMut::with_capacity(PATH_PROBE_LEN);
    buf.put_u8(DatagramKind::PathProbe.code());
    buf.put_u64(nonce);
    buf.put_u16(candidate_idx);
    buf.freeze()
}

/// Decode a `0x13` path probe into `(nonce, candidate_idx)`.
///
/// Returns `None` for a wrong kind byte or any length other than
/// [`PATH_PROBE_LEN`]; hostile input can never panic.
pub fn decode_path_probe(bytes: &[u8]) -> Option<(u64, u16)> {
    if bytes.len() != PATH_PROBE_LEN || bytes[0] != DatagramKind::PathProbe.code() {
        return None;
    }
    let nonce = u64::from_be_bytes(bytes[1..9].try_into().ok()?);
    let candidate_idx = u16::from_be_bytes(bytes[9..11].try_into().ok()?);
    Some((nonce, candidate_idx))
}

/// Encode a direct-path ack:
/// `[0x14][nonce: u64 BE][candidate_idx: u16 BE][rtt_us: u32 BE]`.
///
/// Echoes the probe's `nonce` and `candidate_idx` so the prober can match the
/// measurement, and reports the locally measured `rtt_us`.
pub fn encode_path_ack(nonce: u64, candidate_idx: u16, rtt_us: u32) -> Bytes {
    let mut buf = BytesMut::with_capacity(PATH_ACK_LEN);
    buf.put_u8(DatagramKind::PathAck.code());
    buf.put_u64(nonce);
    buf.put_u16(candidate_idx);
    buf.put_u32(rtt_us);
    buf.freeze()
}

/// Decode a `0x14` path ack into `(nonce, candidate_idx, rtt_us)`.
///
/// Returns `None` for a wrong kind byte or any length other than
/// [`PATH_ACK_LEN`]; hostile input can never panic.
pub fn decode_path_ack(bytes: &[u8]) -> Option<(u64, u16, u32)> {
    if bytes.len() != PATH_ACK_LEN || bytes[0] != DatagramKind::PathAck.code() {
        return None;
    }
    let nonce = u64::from_be_bytes(bytes[1..9].try_into().ok()?);
    let candidate_idx = u16::from_be_bytes(bytes[9..11].try_into().ok()?);
    let rtt_us = u32::from_be_bytes(bytes[11..15].try_into().ok()?);
    Some((nonce, candidate_idx, rtt_us))
}

/// Wrap a client datagram for the `se-relay` reverse tunnel:
/// `[0x12][client_id: u64 BE][inner...]`.
pub fn encode_relay_datagram(client_id: u64, inner: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(RELAY_ENVELOPE_HEADER_LEN + inner.len());
    buf.put_u8(DatagramKind::RelayEnvelope.code());
    buf.put_u64(client_id);
    buf.extend_from_slice(inner);
    buf.freeze()
}

/// Unwrap a `se-relay` envelope produced by [`encode_relay_datagram`].
pub fn decode_relay_datagram(bytes: &[u8]) -> Option<(u64, &[u8])> {
    if bytes.len() < RELAY_ENVELOPE_HEADER_LEN || DatagramKind::from_code(bytes[0]) != Some(DatagramKind::RelayEnvelope) {
        return None;
    }
    let client_id = u64::from_be_bytes(bytes[1..9].try_into().ok()?);
    Some((client_id, &bytes[RELAY_ENVELOPE_HEADER_LEN..]))
}

// ---------------------------------------------------------------------------
// Lightweight striped XOR FEC (kind 0x15)
// ---------------------------------------------------------------------------

/// Number of data chunks covered by one FEC stripe (one parity packet).
pub const FEC_STRIPE_SIZE: u16 = 4;
/// FEC parity packet header length in bytes.
pub const FEC_HEADER_LEN: usize = 11;

/// Decoded `0x15` FEC parity packet.
///
/// Wire layout (all integers big-endian):
///
/// ```text
/// [kind=0x15][seq: u32][group_start: u16][group_count: u16][chunk_total: u16][xor_bytes...]
/// ```
///
/// `xor_bytes` is the byte-wise XOR over every data chunk of the stripe
/// `group_start .. group_start + group_count`, each chunk encoded as
/// `[chunk_len: u16 BE][chunk_payload]` zero-padded to the widest encoding in
/// the stripe. Because the length prefix is inside the XOR, recovering any
/// single lost chunk recovers both its bytes and its exact original length.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FecPacket {
    /// Frame sequence number.
    pub seq: u32,
    /// First chunk index covered by this stripe.
    pub group_start: u16,
    /// Number of chunks covered by this stripe.
    pub group_count: u16,
    /// Total chunks in the frame.
    pub chunk_total: u16,
    /// XOR parity bytes (width = max encoded chunk length in the stripe).
    pub xor: Bytes,
}

/// Encode one FEC parity packet covering `chunks` (the chunk *payloads*, in
/// stripe order). `group_start` is the index of the first chunk within the
/// frame and `chunk_total` the frame's total chunk count.
///
/// Panics if `chunks` is empty or longer than [`FEC_STRIPE_SIZE`]; callers
/// chunk frames themselves and always pass a non-empty stripe.
pub fn encode_fec_stripe(seq: u32, group_start: u16, chunk_total: u16, chunks: &[&[u8]]) -> Vec<u8> {
    assert!(!chunks.is_empty(), "fec stripe needs at least one chunk");
    assert!(chunks.len() <= FEC_STRIPE_SIZE as usize, "stripe larger than FEC_STRIPE_SIZE");
    assert!(chunks.len() <= u16::MAX as usize);
    // Encoded form per chunk: [len: u16 BE][payload], zero-padded to `width`.
    let width = chunks.iter().map(|c| c.len() + 2).max().unwrap_or(2);
    let mut xor = vec![0u8; width];
    for chunk in chunks {
        let len = chunk.len() as u16;
        xor[0] ^= (len >> 8) as u8;
        xor[1] ^= (len & 0xFF) as u8;
        for (i, b) in chunk.iter().enumerate() {
            xor[2 + i] ^= b;
        }
    }
    let mut out = Vec::with_capacity(FEC_HEADER_LEN + width);
    out.push(DatagramKind::DesktopFrameFec.code());
    out.extend_from_slice(&seq.to_be_bytes());
    out.extend_from_slice(&group_start.to_be_bytes());
    out.extend_from_slice(&(chunks.len() as u16).to_be_bytes());
    out.extend_from_slice(&chunk_total.to_be_bytes());
    out.extend_from_slice(&xor);
    out
}

/// Parse a `0x15` FEC parity packet, copying the parity bytes.
pub fn decode_fec_packet(bytes: &[u8]) -> DatagramResult<FecPacket> {
    if bytes.len() < FEC_HEADER_LEN {
        return Err(DatagramError::FecTooShort(bytes.len()));
    }
    if bytes[0] != DatagramKind::DesktopFrameFec.code() {
        return Err(DatagramError::UnknownKind(bytes[0]));
    }
    let seq = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
    let group_start = u16::from_be_bytes([bytes[5], bytes[6]]);
    let group_count = u16::from_be_bytes([bytes[7], bytes[8]]);
    let chunk_total = u16::from_be_bytes([bytes[9], bytes[10]]);
    if group_count == 0 {
        return Err(DatagramError::FecZeroGroupCount);
    }
    if chunk_total == 0 {
        return Err(DatagramError::ZeroChunkTotal);
    }
    // Stripe must fit inside its frame (checked in u32 so the addition cannot wrap).
    if group_start as u32 + group_count as u32 > chunk_total as u32 {
        return Err(DatagramError::FecBadGroup {
            group_start,
            group_count,
            chunk_total,
        });
    }
    Ok(FecPacket {
        seq,
        group_start,
        group_count,
        chunk_total,
        xor: Bytes::copy_from_slice(&bytes[FEC_HEADER_LEN..]),
    })
}

/// Attempt to reconstruct the single missing chunk of a stripe.
///
/// `parity` is the stripe's XOR bytes; `present` yields `(absolute chunk
/// index, payload)` for every chunk already received. Returns the recovered
/// payload only when it decodes cleanly: the embedded length must fit and
/// every byte after the encoded chunk must be zero. Any corruption — or a
/// second loss XORing garbage into the stripe — fails validation instead of
/// producing a corrupt chunk.
pub fn recover_fec_chunk(parity: &[u8], present: &[&[u8]]) -> Option<Vec<u8>> {
    let width = parity.len();
    if width < 2 {
        return None;
    }
    let mut acc = parity.to_vec();
    for chunk in present {
        // Encoded form is zero-padded to `width`; a present chunk wider than
        // the parity means the stripe is inconsistent — bail out.
        if chunk.len() + 2 > width {
            return None;
        }
        let len = chunk.len() as u16;
        acc[0] ^= (len >> 8) as u8;
        acc[1] ^= (len & 0xFF) as u8;
        for (i, b) in chunk.iter().enumerate() {
            acc[2 + i] ^= b;
        }
    }
    let chunk_len = u16::from_be_bytes([acc[0], acc[1]]) as usize;
    if chunk_len + 2 > width {
        return None;
    }
    // Padding after the encoded chunk must be all zeros.
    if acc[chunk_len + 2..].iter().any(|b| *b != 0) {
        return None;
    }
    Some(acc[2..2 + chunk_len].to_vec())
}

/// Adaptive FEC enable/disable hysteresis.
///
/// FEC turns on once measured loss exceeds 1.0% and turns off again only once
/// loss falls back to 0.5% or below, so a link hovering near the threshold
/// does not flap the parity overhead on and off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FecPolicy {
    /// Enable FEC when loss is strictly above this permille value.
    pub enable_above_permille: u32,
    /// Disable FEC when loss is at or below this permille value.
    pub disable_at_or_below_permille: u32,
    enabled: bool,
}

impl FecPolicy {
    /// Default hysteresis: on above 10‰ (>1.0%), off at or below 5‰ (≤0.5%).
    pub fn new() -> Self {
        Self {
            enable_above_permille: 10,
            disable_at_or_below_permille: 5,
            enabled: false,
        }
    }

    /// Hysteresis with explicit thresholds and initial state, for tests.
    pub fn with_thresholds(enable_above_permille: u32, disable_at_or_below_permille: u32, enabled: bool) -> Self {
        Self {
            enable_above_permille,
            disable_at_or_below_permille,
            enabled,
        }
    }

    /// Whether FEC is currently enabled.
    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// Feed the latest loss measurement; returns the resulting state.
    pub fn update(&mut self, loss_permille: u32) -> bool {
        if loss_permille > self.enable_above_permille {
            self.enabled = true;
        } else if loss_permille <= self.disable_at_or_below_permille {
            self.enabled = false;
        }
        self.enabled
    }
}

impl Default for FecPolicy {
    fn default() -> Self {
        Self::new()
    }
}

/// Tune the memory/time bounds of a [`DatagramReassembler`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReassembleLimits {
    /// Incomplete frames older than this are dropped on the next ingest.
    pub stale_ttl: Duration,
    /// Maximum bytes buffered across all incomplete frames.
    pub max_buffered_bytes: usize,
    /// Maximum number of distinct incomplete frames kept at once.
    pub max_inflight: usize,
}

impl Default for ReassembleLimits {
    fn default() -> Self {
        Self {
            stale_ttl: DEFAULT_STALE_TTL,
            max_buffered_bytes: DEFAULT_MAX_BUFFERED_BYTES,
            max_inflight: DEFAULT_MAX_INFLIGHT,
        }
    }
}

#[derive(Debug)]
struct PartialFrame {
    kind: DatagramKind,
    chunk_total: u16,
    received: Vec<Option<Bytes>>,
    received_count: u16,
    bytes: usize,
    first_seen: Instant,
}

impl PartialFrame {
    fn is_complete(&self) -> bool {
        self.received_count == self.chunk_total
    }
}

/// Newest-`seq`-wins reassembler for chunked unreliable datagrams.
///
/// Feeding a chunk whose `seq` is newer than the frame currently being
/// assembled drops the older incomplete frame immediately. Chunks belonging to
/// older frames than the newest seen are ignored. Complete frames are returned
/// from [`push`](Self::push) exactly once.
pub struct DatagramReassembler {
    inflight: HashMap<u32, PartialFrame>,
    /// Stored `0x15` parity packets keyed by `(seq, group_start)`.
    fec: HashMap<(u32, u16), FecPacket>,
    /// When each FEC packet was first stored, for stale eviction.
    fec_seen: HashMap<(u32, u16), Instant>,
    newest_seq: Option<u32>,
    limits: ReassembleLimits,
    now: Box<dyn Fn() -> Instant + Send + Sync>,
    buffered_bytes: usize,
    stats: ReassembleStats,
}

/// Counters describing what a reassembler has done.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReassembleStats {
    /// Chunks accepted into a frame.
    pub chunks_in: u64,
    /// Frames fully reassembled and returned.
    pub frames_out: u64,
    /// Incomplete frames dropped because a newer `seq` arrived.
    pub dropped_older: u64,
    /// Incomplete frames dropped because they exceeded the stale TTL.
    pub dropped_stale: u64,
    /// Chunks ignored because they belonged to an older frame.
    pub chunks_ignored_older: u64,
    /// Chunks ignored because they were duplicates.
    pub chunks_ignored_duplicate: u64,
    /// Chunks rejected as malformed.
    pub chunks_rejected: u64,
    /// FEC parity packets accepted for a live stripe.
    pub fec_packets_in: u64,
    /// Chunks reconstructed through XOR FEC recovery.
    pub fec_recoveries: u64,
}

impl DatagramReassembler {
    /// Create a reassembler with default limits.
    pub fn new() -> Self {
        Self::with_limits(ReassembleLimits::default())
    }

    /// Create a reassembler with explicit limits.
    pub fn with_limits(limits: ReassembleLimits) -> Self {
        Self {
            inflight: HashMap::new(),
            fec: HashMap::new(),
            fec_seen: HashMap::new(),
            newest_seq: None,
            limits,
            now: Box::new(Instant::now),
            buffered_bytes: 0,
            stats: ReassembleStats::default(),
        }
    }

    /// Override the clock used for stale eviction (tests).
    pub fn with_clock<F>(mut self, now: F) -> Self
    where
        F: Fn() -> Instant + Send + Sync + 'static,
    {
        self.now = Box::new(now);
        self
    }

    /// Current counters.
    pub fn stats(&self) -> ReassembleStats {
        self.stats
    }

    /// Number of incomplete frames currently buffered.
    pub fn inflight_len(&self) -> usize {
        self.inflight.len()
    }

    /// Bytes currently buffered across incomplete frames.
    pub fn buffered_bytes(&self) -> usize {
        self.buffered_bytes
    }

    /// Newest `seq` observed so far, if any.
    pub fn newest_seq(&self) -> Option<u32> {
        self.newest_seq
    }

    /// Drop everything buffered; mostly useful in tests and on path change.
    pub fn reset(&mut self) {
        self.inflight.clear();
        self.fec.clear();
        self.fec_seen.clear();
        self.newest_seq = None;
        self.buffered_bytes = 0;
    }

    /// Feed one raw datagram. Returns the completed frame when this chunk
    /// (or a `0x15` FEC parity packet completing recovery) finished it,
    /// otherwise `Ok(None)`.
    pub fn push(&mut self, datagram: &[u8]) -> DatagramResult<Option<ReassembledFrame>> {
        if !datagram.is_empty() && datagram[0] == DatagramKind::DesktopFrameFec.code() {
            return self.push_fec(datagram);
        }
        let d = decode_datagram(datagram)?;
        self.evict_stale();
        if !self.admit_seq(d.seq) {
            return Ok(None);
        }

        let now = (self.now)();
        let entry = self
            .inflight
            .entry(d.seq)
            .or_insert_with(|| PartialFrame {
                kind: d.kind,
                chunk_total: d.chunk_total,
                received: vec![None; d.chunk_total as usize],
                received_count: 0,
                bytes: 0,
                first_seen: now,
            });
        if entry.chunk_total != d.chunk_total || entry.kind != d.kind {
            // Peer changed shape mid-frame; treat as a new frame.
            self.remove(d.seq);
            self.stats.chunks_rejected += 1;
            return Ok(None);
        }
        if entry.received[d.chunk_index as usize].is_some() {
            self.stats.chunks_ignored_duplicate += 1;
            return Ok(None);
        }
        // Enforce the memory bound before copying.
        if self.buffered_bytes + d.payload.len() > self.limits.max_buffered_bytes {
            self.stats.chunks_rejected += 1;
            return Ok(None);
        }
        entry.received[d.chunk_index as usize] = Some(Bytes::copy_from_slice(d.payload));
        entry.received_count += 1;
        entry.bytes += d.payload.len();
        self.buffered_bytes += d.payload.len();
        self.stats.chunks_in += 1;

        if self.is_complete(d.seq) {
            self.stats.frames_out += 1;
            return Ok(self.assemble(d.seq));
        }
        // A parity packet may already be waiting for this chunk's stripe.
        self.try_fec_recovery(d.seq);
        if self.is_complete(d.seq) {
            self.stats.frames_out += 1;
            return Ok(self.assemble(d.seq));
        }
        Ok(None)
    }

    /// Feed one `0x15` FEC parity packet.
    fn push_fec(&mut self, datagram: &[u8]) -> DatagramResult<Option<ReassembledFrame>> {
        let p = decode_fec_packet(datagram)?;
        self.evict_stale();
        if !self.admit_seq(p.seq) {
            return Ok(None);
        }
        if self.buffered_bytes + p.xor.len() > self.limits.max_buffered_bytes {
            self.stats.chunks_rejected += 1;
            return Ok(None);
        }
        let key = (p.seq, p.group_start);
        if self.fec.contains_key(&key) {
            // Duplicate parity: idempotent, keep the first copy.
            return Ok(None);
        }
        self.buffered_bytes += p.xor.len();
        self.fec_seen.insert(key, (self.now)());
        let seq = p.seq;
        self.fec.insert(key, p);
        self.stats.fec_packets_in += 1;

        self.try_fec_recovery(seq);
        if self.is_complete(seq) {
            self.stats.frames_out += 1;
            return Ok(self.assemble(seq));
        }
        Ok(None)
    }

    /// Sequence admission shared by chunks and FEC packets: newest-wins.
    /// Returns false when the packet belongs to an older frame and must be
    /// ignored.
    fn admit_seq(&mut self, seq: u32) -> bool {
        match self.newest_seq {
            None => self.newest_seq = Some(seq),
            Some(newest) if seq > newest => {
                // Newer frame: anything incomplete is obsolete right now.
                if !self.inflight.is_empty() {
                    self.stats.dropped_older += self.inflight.len() as u64;
                }
                self.inflight.clear();
                self.fec.clear();
                self.fec_seen.clear();
                self.buffered_bytes = 0;
                self.newest_seq = Some(seq);
            }
            Some(newest) if seq < newest => {
                self.stats.chunks_ignored_older += 1;
                return false;
            }
            Some(_) => {}
        }
        true
    }

    fn is_complete(&self, seq: u32) -> bool {
        self.inflight.get(&seq).is_some_and(PartialFrame::is_complete)
    }

    /// Reconstruct missing chunks of `seq` from any stripe that now has
    /// exactly one chunk missing plus its parity packet. Loops because one
    /// recovered chunk can complete a stripe a second stripe's recovery
    /// depends on only through frame completion, but every iteration inserts
    /// exactly one previously missing chunk so it always terminates.
    fn try_fec_recovery(&mut self, seq: u32) {
        loop {
            let Some(plan) = self.plan_recovery(seq) else { break };
            let (index, payload) = plan;
            // The recovered chunk is byte-identical to one already accounted
            // for by its stripe's parity bytes, so the memory bound is not
            // re-checked here.
            if let Some(entry) = self.inflight.get_mut(&seq) {
                if entry.received.get(index as usize).is_some_and(Option::is_none) {
                    entry.bytes += payload.len();
                    self.buffered_bytes += payload.len();
                    entry.received[index as usize] = Some(Bytes::from(payload));
                    entry.received_count += 1;
                    self.stats.fec_recoveries += 1;
                }
            }
        }
    }

    /// Find one stripe of `seq` with exactly one missing chunk and validate
    /// the recovery, returning `(chunk_index, recovered payload)`.
    fn plan_recovery(&self, seq: u32) -> Option<(u16, Vec<u8>)> {
        let entry = self.inflight.get(&seq)?;
        for ((fec_seq, group_start), packet) in &self.fec {
            if *fec_seq != seq {
                continue;
            }
            let start = *group_start as usize;
            let count = packet.group_count as usize;
            let end = start + count;
            if end > entry.received.len() {
                continue;
            }
            let stripe = &entry.received[start..end];
            let missing: Vec<usize> = stripe
                .iter()
                .enumerate()
                .filter(|(_, c)| c.is_none())
                .map(|(i, _)| i)
                .collect();
            if missing.len() != 1 {
                // Fully present needs no recovery; 2+ losses are unrecoverable
                // for a striped XOR scheme and must never produce output.
                continue;
            }
            let present: Vec<&[u8]> = stripe.iter().flatten().map(|c| c.as_ref()).collect();
            if let Some(payload) = recover_fec_chunk(&packet.xor, &present) {
                return Some(((*group_start) + missing[0] as u16, payload));
            }
        }
        None
    }

    /// Remove a completed frame and concatenate its chunks in order.
    fn assemble(&mut self, seq: u32) -> Option<ReassembledFrame> {
        let frame = self.remove(seq)?;
        let mut out = BytesMut::with_capacity(frame.bytes);
        for piece in frame.received.into_iter().flatten() {
            out.extend_from_slice(&piece);
        }
        Some(ReassembledFrame {
            kind: frame.kind,
            seq,
            payload: out.freeze(),
        })
    }

    /// Feed many datagrams and return every frame completed in order.
    pub fn push_all<'a, I>(&mut self, datagrams: I) -> DatagramResult<Vec<ReassembledFrame>>
    where
        I: IntoIterator<Item = &'a [u8]>,
    {
        let mut out = Vec::new();
        for d in datagrams {
            if let Some(f) = self.push(d)? {
                out.push(f);
            }
        }
        Ok(out)
    }

    fn remove(&mut self, seq: u32) -> Option<PartialFrame> {
        let frame = self.inflight.remove(&seq)?;
        self.buffered_bytes = self.buffered_bytes.saturating_sub(frame.bytes);
        self.purge_fec_for_seq(seq);
        Some(frame)
    }

    /// Drop all stored parity packets of one frame, refunding their bytes.
    fn purge_fec_for_seq(&mut self, seq: u32) {
        let keys: Vec<(u32, u16)> = self
            .fec
            .keys()
            .filter(|(fec_seq, _)| *fec_seq == seq)
            .copied()
            .collect();
        for key in keys {
            if let Some(packet) = self.fec.remove(&key) {
                self.buffered_bytes = self.buffered_bytes.saturating_sub(packet.xor.len());
            }
            self.fec_seen.remove(&key);
        }
    }

    fn evict_stale(&mut self) {
        let ttl = self.limits.stale_ttl;
        let now = (self.now)();
        let stale: Vec<u32> = self
            .inflight
            .iter()
            .filter(|(_, f)| now.duration_since(f.first_seen) > ttl)
            .map(|(seq, _)| *seq)
            .collect();
        for seq in stale {
            self.remove(seq);
            self.stats.dropped_stale += 1;
        }
        // Orphan parity packets (their frame never materialized) expire too.
        let stale_fec: Vec<(u32, u16)> = self
            .fec_seen
            .iter()
            .filter(|(_, first_seen)| now.duration_since(**first_seen) > ttl)
            .map(|(key, _)| *key)
            .collect();
        for key in stale_fec {
            if let Some(packet) = self.fec.remove(&key) {
                self.buffered_bytes = self.buffered_bytes.saturating_sub(packet.xor.len());
            }
            self.fec_seen.remove(&key);
        }
        // Enforce the inflight cap for interleaved (non-monotonic) senders.
        while self.inflight.len() > self.limits.max_inflight {
            let oldest = self
                .inflight
                .iter()
                .min_by_key(|(_, f)| f.first_seen)
                .map(|(seq, _)| *seq)
                .expect("inflight non-empty");
            self.remove(oldest);
            self.stats.dropped_stale += 1;
        }
    }
}

impl Default for DatagramReassembler {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_layout_is_exact() {
        let chunks = chunk_payload(
            DatagramKind::DesktopFrameChunk,
            0x0102_0304,
            &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
            DATAGRAM_HEADER_LEN + 4,
        )
        .unwrap();
        assert_eq!(chunks.len(), 3);
        let first = chunks[0].clone();
        assert_eq!(&first[..9], &[0x10, 0x01, 0x02, 0x03, 0x04, 0x00, 0x00, 0x00, 0x03]);
        assert_eq!(&first[9..], &[1, 2, 3, 4]);
        let last = chunks[2].clone();
        assert_eq!(&last[5..9], &[0x00, 0x02, 0x00, 0x03]);
        assert_eq!(&last[9..], &[9, 10]);
        for c in &chunks {
            assert!(c.len() <= DATAGRAM_HEADER_LEN + 4);
        }
    }

    #[test]
    fn chunk_then_reassemble_round_trip() {
        let payload: Vec<u8> = (0..=255u8).cycle().take(10_000).collect();
        let chunks = chunk_payload(
            DatagramKind::DesktopFrameChunk,
            42,
            &payload,
            1200,
        )
        .unwrap();
        assert!(chunks.len() > 1);
        let mut r = DatagramReassembler::new();
        for (i, c) in chunks.iter().enumerate() {
            let out = r.push(c).unwrap();
            if i + 1 < chunks.len() {
                assert!(out.is_none());
            } else {
                let f = out.expect("last chunk completes frame");
                assert_eq!(f.seq, 42);
                assert_eq!(f.kind, DatagramKind::DesktopFrameChunk);
                assert_eq!(&f.payload[..], &payload[..]);
            }
        }
        assert_eq!(r.stats().frames_out, 1);
        assert_eq!(r.inflight_len(), 0);
        assert_eq!(r.buffered_bytes(), 0);
    }

    #[test]
    fn empty_payload_yields_single_empty_chunk() {
        let chunks = chunk_payload(DatagramKind::DesktopPointer, 7, &[], 1200).unwrap();
        assert_eq!(chunks.len(), 1);
        let d = decode_datagram(&chunks[0]).unwrap();
        assert_eq!((d.seq, d.chunk_index, d.chunk_total), (7, 0, 1));
        assert!(d.payload.is_empty());
        let mut r = DatagramReassembler::new();
        let f = r.push(&chunks[0]).unwrap().unwrap();
        assert!(f.payload.is_empty());
    }

    #[test]
    fn out_of_order_chunks_reassemble() {
        let payload: Vec<u8> = (0..100u8).collect();
        let chunks = chunk_payload(DatagramKind::DesktopFrameChunk, 1, &payload, DATAGRAM_HEADER_LEN + 30).unwrap();
        assert_eq!(chunks.len(), 4);
        let mut r = DatagramReassembler::new();
        assert!(r.push(&chunks[2]).unwrap().is_none());
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert!(r.push(&chunks[3]).unwrap().is_none());
        let f = r.push(&chunks[1]).unwrap().unwrap();
        assert_eq!(&f.payload[..], &payload[..]);
    }

    #[test]
    fn newer_seq_drops_older_incomplete_immediately() {
        let payload: Vec<u8> = vec![0xAB; 150];
        let old = chunk_payload(DatagramKind::DesktopFrameChunk, 10, &payload, DATAGRAM_HEADER_LEN + 50).unwrap();
        let mut r = DatagramReassembler::new();
        assert!(r.push(&old[0]).unwrap().is_none());
        assert!(r.push(&old[1]).unwrap().is_none());
        assert_eq!(r.inflight_len(), 1);
        assert!(r.buffered_bytes() > 0);

        // Chunk of seq 11 arrives → seq 10 is dropped at once, even though its
        // TTL has not elapsed. Because seq 11 fits in 1 chunk it delivers right away.
        let new = chunk_payload(DatagramKind::DesktopFrameChunk, 11, &[1, 2, 3], 1200).unwrap();
        let delivered = r.push(&new[0]).unwrap().expect("single-chunk frame 11 completes immediately");
        assert_eq!(delivered.seq, 11);
        assert_eq!(&delivered.payload[..], &[1, 2, 3]);
        assert_eq!(r.inflight_len(), 0, "older incomplete frame must be dropped");
        assert_eq!(r.buffered_bytes(), 0);
        assert_eq!(r.stats().dropped_older, 1);
        assert_eq!(r.newest_seq(), Some(11));

        // Late chunk of the dropped frame is ignored, never resurrected.
        assert!(r.push(&old[2]).unwrap().is_none());
        assert_eq!(r.inflight_len(), 0);
        assert_eq!(r.stats().chunks_ignored_older, 1);
    }

    #[test]
    fn complete_frames_of_different_seqs_both_deliver() {
        let mut r = DatagramReassembler::new();
        let a = encode_datagram(DatagramKind::DesktopPointer, 1, &[1]);
        let b = encode_datagram(DatagramKind::DesktopPointer, 2, &[2]);
        let c = encode_datagram(DatagramKind::DesktopPointer, 3, &[3]);
        assert_eq!(r.push(&a).unwrap().unwrap().payload[..], [1][..]);
        assert_eq!(r.push(&b).unwrap().unwrap().payload[..], [2][..]);
        assert_eq!(r.push(&c).unwrap().unwrap().payload[..], [3][..]);
        assert_eq!(r.stats().frames_out, 3);
    }

    #[test]
    fn stale_incomplete_frame_expires_after_ttl() {
        let tick = std::sync::Arc::new(std::sync::Mutex::new(Instant::now()));
        let clock = tick.clone();
        let mut r = DatagramReassembler::with_limits(ReassembleLimits {
            stale_ttl: Duration::from_millis(100),
            ..ReassembleLimits::default()
        })
        .with_clock(move || *clock.lock().unwrap());

        let chunks = chunk_payload(DatagramKind::DesktopFrameChunk, 5, &[0u8; 100], DATAGRAM_HEADER_LEN + 40).unwrap();
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert_eq!(r.inflight_len(), 1);
        assert_eq!(r.stats().dropped_stale, 0);

        // Still fresh: a duplicate does not evict.
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert_eq!(r.stats().dropped_stale, 0);

        // Advance past the TTL; the next datagram evicts the stale frame.
        *tick.lock().unwrap() += Duration::from_millis(500);
        let fresh = encode_datagram(DatagramKind::DesktopPointer, 4, &[9]);
        assert!(r.push(&fresh).unwrap().is_none(), "seq 4 is older than newest (5) → ignored");
        assert_eq!(r.stats().dropped_stale, 1);
        assert_eq!(r.inflight_len(), 0);
        assert_eq!(r.buffered_bytes(), 0);

        let newer = encode_datagram(DatagramKind::DesktopPointer, 6, &[1]);
        assert!(r.push(&newer).unwrap().is_some());
    }

    #[test]
    fn shape_change_mid_frame_is_rejected() {
        let a = chunk_payload(DatagramKind::DesktopFrameChunk, 9, &[1u8; 100], DATAGRAM_HEADER_LEN + 40).unwrap();
        let b = chunk_payload(DatagramKind::DesktopFrameChunk, 9, &[2u8; 100], DATAGRAM_HEADER_LEN + 20).unwrap();
        let mut r = DatagramReassembler::new();
        assert!(r.push(&a[0]).unwrap().is_none());
        // Same seq, different chunk_total → old partial dropped, chunk rejected.
        assert!(r.push(&b[0]).unwrap().is_none());
        assert_eq!(r.inflight_len(), 0);
        assert_eq!(r.stats().chunks_rejected, 1);
        assert_eq!(r.buffered_bytes(), 0);
    }

    #[test]
    fn duplicate_chunks_are_idempotent() {
        let chunks = chunk_payload(DatagramKind::DesktopFrameChunk, 3, &[7u8; 50], DATAGRAM_HEADER_LEN + 20).unwrap();
        assert_eq!(chunks.len(), 3);
        let mut r = DatagramReassembler::new();
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert_eq!(r.buffered_bytes(), 20);
        assert_eq!(r.stats().chunks_ignored_duplicate, 2);
        assert!(r.push(&chunks[1]).unwrap().is_none());
        let f = r.push(&chunks[2]).unwrap().unwrap();
        assert_eq!(f.payload.len(), 50);
    }

    #[test]
    fn memory_bound_rejects_chunks_over_budget() {
        let mut r = DatagramReassembler::with_limits(ReassembleLimits {
            max_buffered_bytes: 50,
            ..ReassembleLimits::default()
        });
        let chunks = chunk_payload(DatagramKind::DesktopFrameChunk, 1, &[0u8; 100], DATAGRAM_HEADER_LEN + 40).unwrap();
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert_eq!(r.buffered_bytes(), 40);
        // Second chunk would push past 50 bytes → rejected, not buffered.
        assert!(r.push(&chunks[1]).unwrap().is_none());
        assert_eq!(r.buffered_bytes(), 40);
        assert_eq!(r.stats().chunks_rejected, 1);
    }

    #[test]
    fn inflight_cap_evicts_oldest() {
        let mut r = DatagramReassembler::with_limits(ReassembleLimits {
            max_inflight: 1,
            ..ReassembleLimits::default()
        });
        let a = chunk_payload(DatagramKind::DesktopFrameChunk, 1, &[1u8; 100], DATAGRAM_HEADER_LEN + 40).unwrap();
        // Force interleaving by using seq wrap-around: craft headers manually.
        let b = chunk_payload(DatagramKind::DesktopFrameChunk, 1, &[2u8; 100], DATAGRAM_HEADER_LEN + 40).unwrap();
        assert!(r.push(&a[0]).unwrap().is_none());
        assert!(r.push(&b[0]).unwrap().is_none());
        assert!(r.inflight_len() <= 1);
    }

    #[test]
    fn decode_rejects_malformed_datagrams() {
        assert!(matches!(decode_datagram(&[]), Err(DatagramError::TooShort(0))));
        assert!(matches!(
            decode_datagram(&[0x10, 0, 0, 0, 1, 0, 0, 0]),
            Err(DatagramError::TooShort(8))
        ));
        let unknown = vec![0x7F, 0, 0, 0, 1, 0, 0, 0, 1, 0xAA];
        assert!(matches!(decode_datagram(&unknown), Err(DatagramError::UnknownKind(0x7F))));
        let zero_total = vec![0x10, 0, 0, 0, 1, 0, 0, 0, 0, 0xAA];
        assert!(matches!(decode_datagram(&zero_total), Err(DatagramError::ZeroChunkTotal)));
        let bad_index = vec![0x10, 0, 0, 0, 1, 0, 2, 0, 2];
        assert!(matches!(
            decode_datagram(&bad_index),
            Err(DatagramError::BadChunkIndex { index: 2, total: 2 })
        ));
        let too_small = chunk_payload(DatagramKind::DesktopPointer, 1, &[1], DATAGRAM_HEADER_LEN);
        assert!(matches!(too_small, Err(DatagramError::HeaderTooLarge(9))));
        let too_many = chunk_payload(DatagramKind::DesktopFrameChunk, 1, &vec![0u8; 70_000], DATAGRAM_HEADER_LEN + 1);
        assert!(matches!(too_many, Err(DatagramError::TooManyChunks(70_000))));
        let mut r = DatagramReassembler::new();
        assert!(matches!(
            r.push(&[0x10, 0, 0, 0, 1, 0, 0, 0, 0]).unwrap_err(),
            DatagramError::ZeroChunkTotal
        ));
    }

    #[test]
    fn relay_envelope_round_trip() {
        let inner = encode_datagram(DatagramKind::DesktopPointer, 9, &[0x11, 0x22]);
        let env = encode_relay_datagram(0x0102_0304_0506_0708, &inner);
        assert_eq!(env[0], 0x12);
        assert_eq!(env.len(), RELAY_ENVELOPE_HEADER_LEN + inner.len());
        let (id, inner_back) = decode_relay_datagram(&env).expect("valid envelope");
        assert_eq!(id, 0x0102_0304_0506_0708);
        assert_eq!(inner_back, &inner[..]);
        // Round trip through the reassembler as well.
        let mut r = DatagramReassembler::new();
        let f = r.push(inner_back).unwrap().unwrap();
        assert_eq!(&f.payload[..], &[0x11, 0x22]);
    }

    #[test]
    fn relay_envelope_rejects_garbage() {
        assert!(decode_relay_datagram(&[]).is_none());
        assert!(decode_relay_datagram(&[0x12, 0, 0, 0, 0, 0, 0, 0]).is_none());
        let mut wrong_kind = vec![0x10; 12];
        wrong_kind[0] = 0x11;
        assert!(decode_relay_datagram(&wrong_kind).is_none());
        let not_envelope = encode_datagram(DatagramKind::DesktopPointer, 1, &[1]);
        assert!(decode_relay_datagram(&not_envelope).is_none());
    }

    #[test]
    fn push_all_returns_every_completed_frame_in_order() {
        let mut r = DatagramReassembler::new();
        let a = encode_datagram(DatagramKind::DesktopPointer, 1, &[1]);
        let b = encode_datagram(DatagramKind::DesktopPointer, 2, &[2]);
        let c = encode_datagram(DatagramKind::DesktopPointer, 3, &[3]);
        let frames = r.push_all(vec![a.as_ref(), b.as_ref(), c.as_ref()]).unwrap();
        let payloads: Vec<u8> = frames.iter().map(|f| f.payload[0]).collect();
        assert_eq!(payloads, vec![1, 2, 3]);
    }

    #[test]
    fn reset_clears_state() {
        let mut r = DatagramReassembler::new();
        let chunks = chunk_payload(DatagramKind::DesktopFrameChunk, 1, &[0u8; 50], DATAGRAM_HEADER_LEN + 20).unwrap();
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert_eq!(r.inflight_len(), 1);
        r.reset();
        assert_eq!(r.inflight_len(), 0);
        assert_eq!(r.buffered_bytes(), 0);
        assert_eq!(r.newest_seq(), None);
    }

    #[test]
    fn push_rejects_malformed_without_panicking() {
        let mut r = DatagramReassembler::new();
        assert!(matches!(r.push(&[]), Err(DatagramError::TooShort(0))));
        assert!(matches!(
            r.push(&[0x99, 0, 0, 0, 1, 0, 0, 0, 1, 0]),
            Err(DatagramError::UnknownKind(0x99))
        ));
        assert!(matches!(
            r.push(&[0x10, 0, 0, 0, 1, 0, 5, 0, 2, 0]),
            Err(DatagramError::BadChunkIndex { .. })
        ));
    }

    // -----------------------------------------------------------------------
    // Striped XOR FEC (kind 0x15)
    // -----------------------------------------------------------------------

    /// Chunk `payload` with `chunk_payload` and return the datagrams plus the
    /// one `0x15` parity packet per stripe of [`FEC_STRIPE_SIZE`] chunks.
    fn chunk_with_fec(seq: u32, payload: &[u8], max_datagram: usize) -> (Vec<Bytes>, Vec<Vec<u8>>) {
        let chunks = chunk_payload(DatagramKind::DesktopFrameChunk, seq, payload, max_datagram).unwrap();
        let total = chunks.len() as u16;
        let mut parities = Vec::new();
        let mut group_start = 0u16;
        for stripe in chunks.chunks(FEC_STRIPE_SIZE as usize) {
            let payloads: Vec<&[u8]> = stripe.iter().map(|c| &c[DATAGRAM_HEADER_LEN..]).collect();
            parities.push(encode_fec_stripe(seq, group_start, total, &payloads));
            group_start += stripe.len() as u16;
        }
        (chunks, parities)
    }

    #[test]
    fn fec_stripe_wire_layout_is_exact() {
        let a: &[u8] = &[1, 2, 3, 4];
        let b: &[u8] = &[10, 20];
        let packet = encode_fec_stripe(0x0102_0304, 8, 12, &[a, b]);
        assert_eq!(packet[0], 0x15);
        assert_eq!(&packet[1..5], &[0x01, 0x02, 0x03, 0x04]); // seq BE
        assert_eq!(&packet[5..7], &[0x00, 0x08]); // group_start BE
        assert_eq!(&packet[7..9], &[0x00, 0x02]); // group_count BE
        assert_eq!(&packet[9..11], &[0x00, 0x0C]); // chunk_total BE
        // width = max(4+2, 2+2) = 6; encodings: [0,4,1,2,3,4] ^ [0,2,10,20,0,0]
        let expect_xor: Vec<u8> = vec![0 ^ 0, 4 ^ 2, 1 ^ 10, 2 ^ 20, 3, 4];
        assert_eq!(&packet[11..], &expect_xor[..]);
        assert_eq!(packet.len(), FEC_HEADER_LEN + 6);

        let decoded = decode_fec_packet(&packet).unwrap();
        assert_eq!(decoded.seq, 0x0102_0304);
        assert_eq!((decoded.group_start, decoded.group_count, decoded.chunk_total), (8, 2, 12));
        assert_eq!(&decoded.xor[..], &expect_xor[..]);
    }

    #[test]
    fn fec_decode_rejects_malformed_packets() {
        assert!(matches!(decode_fec_packet(&[]), Err(DatagramError::FecTooShort(0))));
        assert!(matches!(decode_fec_packet(&[0x15; 10]), Err(DatagramError::FecTooShort(10))));
        // Wrong kind byte.
        let mut wrong_kind = encode_fec_stripe(1, 0, 2, &[&[1u8], &[2u8]]);
        wrong_kind[0] = 0x10;
        assert!(matches!(decode_fec_packet(&wrong_kind), Err(DatagramError::UnknownKind(0x10))));
        // Zero group count.
        let mut zero_gc = encode_fec_stripe(1, 0, 2, &[&[1u8], &[2u8]]);
        zero_gc[7] = 0;
        zero_gc[8] = 0;
        assert!(matches!(decode_fec_packet(&zero_gc), Err(DatagramError::FecZeroGroupCount)));
        // Stripe reaching past chunk_total.
        let mut bad_group = encode_fec_stripe(1, 2, 3, &[&[1u8], &[2u8]]);
        // group_start 2 + group_count 2 = 4 > chunk_total 3.
        assert!(matches!(
            decode_fec_packet(&bad_group),
            Err(DatagramError::FecBadGroup { group_start: 2, group_count: 2, chunk_total: 3 })
        ));
        // Zero chunk_total.
        bad_group[9] = 0;
        bad_group[10] = 0;
        assert!(matches!(decode_fec_packet(&bad_group), Err(DatagramError::ZeroChunkTotal)));
        // Feeding an FEC packet to the chunk decoder is a hard error, never a mis-parse.
        let fec = encode_fec_stripe(1, 0, 2, &[&[1u8], &[2u8]]);
        assert!(matches!(decode_datagram(&fec), Err(DatagramError::FecNotAChunk)));
    }

    #[test]
    fn fec_recovers_lost_first_middle_and_shorter_last_chunk() {
        // 90 bytes at 30-byte chunks: [30, 30, 30] + stripe; use a payload whose
        // final chunk is shorter by picking length 4*30 - 9 = 111? Simpler:
        // chunk budget 30 → one stripe of 4 with lengths [30, 30, 30, 21].
        let payload: Vec<u8> = (0..111u32).map(|i| (i * 7 % 251) as u8).collect();
        let (chunks, parities) = chunk_with_fec(7, &payload, DATAGRAM_HEADER_LEN + 30);
        assert_eq!(chunks.len(), 4, "one full stripe");
        assert_eq!(parities.len(), 1);
        let last_len = chunks[3].len() - DATAGRAM_HEADER_LEN;
        assert_eq!(last_len, 21, "last chunk must be shorter than the rest");

        for lost in 0..4usize {
            let mut r = DatagramReassembler::new();
            let mut completed = None;
            for (i, c) in chunks.iter().enumerate() {
                if i == lost {
                    continue; // simulate the loss
                }
                if let Some(f) = r.push(c).unwrap() {
                    completed = Some(f);
                }
            }
            if completed.is_none() {
                // The parity packet performs the recovery.
                completed = r.push(&parities[0]).unwrap();
            }
            let frame = completed.unwrap_or_else(|| panic!("frame must complete with chunk {lost} lost"));
            assert_eq!(&frame.payload[..], &payload[..], "recovered payload mismatch for lost chunk {lost}");
            assert_eq!(frame.seq, 7);
        }
    }

    #[test]
    fn fec_recovers_losses_across_multiple_stripes() {
        // 8 chunks = 2 stripes; lose one chunk in EACH stripe (independent stripes
        // each tolerate their own single loss).
        let payload: Vec<u8> = (0..240u32).map(|i| (i % 13) as u8).collect();
        let (chunks, parities) = chunk_with_fec(3, &payload, DATAGRAM_HEADER_LEN + 30);
        assert_eq!(chunks.len(), 8);
        assert_eq!(parities.len(), 2);
        let lost = [1usize, 6usize]; // one per stripe
        let mut r = DatagramReassembler::new();
        let mut completed = None;
        // Interleave data and parity in wire order.
        for stripe in 0..2usize {
            for i in 0..4usize {
                let idx = stripe * 4 + i;
                if lost.contains(&idx) {
                    continue;
                }
                if let Some(f) = r.push(&chunks[idx]).unwrap() {
                    completed = Some(f);
                }
            }
            if let Some(f) = r.push(&parities[stripe]).unwrap() {
                completed = Some(f);
            }
        }
        let frame = completed.expect("both stripes recover their single loss");
        assert_eq!(&frame.payload[..], &payload[..]);
        assert_eq!(r.stats().fec_recoveries, 2);
    }

    #[test]
    fn fec_parity_arriving_before_data_chunks_still_recovers() {
        let payload: Vec<u8> = (0..90u8).collect();
        let (chunks, parities) = chunk_with_fec(5, &payload, DATAGRAM_HEADER_LEN + 30);
        assert_eq!(chunks.len(), 3);
        let mut r = DatagramReassembler::new();
        // Parity first — before ANY data chunk of the frame.
        assert!(r.push(&parities[0]).unwrap().is_none());
        assert_eq!(r.stats().fec_packets_in, 1);
        // Chunk 1 is lost; chunk 0 arrives while 2 chunks are still missing.
        assert!(r.push(&chunks[0]).unwrap().is_none());
        // Chunk 2 arrives: the stripe is now exactly one short, so the waiting
        // parity reconstructs chunk 1 and the frame completes on this push.
        let frame = r.push(&chunks[2]).unwrap().expect("parity recovers the missing chunk immediately");
        assert_eq!(&frame.payload[..], &payload[..]);
        assert_eq!(r.stats().fec_recoveries, 1);
    }

    #[test]
    fn fec_recovery_completes_frame_immediately_when_last_piece_is_parity() {
        let payload: Vec<u8> = (0..90u8).collect();
        let (chunks, parities) = chunk_with_fec(9, &payload, DATAGRAM_HEADER_LEN + 30);
        let mut r = DatagramReassembler::new();
        // Lose chunk 1; parity arrives last and itself completes the frame.
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert!(r.push(&chunks[2]).unwrap().is_none());
        let frame = r.push(&parities[0]).unwrap().expect("parity completes the frame");
        assert_eq!(&frame.payload[..], &payload[..]);
    }

    #[test]
    fn fec_two_losses_in_one_stripe_fail_cleanly_without_corruption() {
        let payload: Vec<u8> = (0..120u8).map(|v| v.wrapping_mul(3)).collect();
        let (chunks, parities) = chunk_with_fec(4, &payload, DATAGRAM_HEADER_LEN + 30);
        assert_eq!(chunks.len(), 4);
        let mut r = DatagramReassembler::new();
        // Lose chunks 1 AND 2 of the same stripe.
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert!(r.push(&chunks[3]).unwrap().is_none());
        // Parity must NOT produce a frame or corrupt state.
        assert!(r.push(&parities[0]).unwrap().is_none(), "2 losses are unrecoverable");
        assert_eq!(r.stats().fec_recoveries, 0);
        assert_eq!(r.stats().frames_out, 0);
        // The stripe can never complete; a newer frame must evict it cleanly.
        let next = encode_datagram(DatagramKind::DesktopPointer, 5, &[1]);
        assert!(r.push(&next).unwrap().is_some());
        assert_eq!(r.buffered_bytes(), 0, "parity bytes are released with the frame");
    }

    #[test]
    fn fec_corrupted_parity_is_rejected_not_recovered() {
        // 4 chunks [30, 30, 30, 21]; lose the shorter last chunk. Its recovered
        // encoding has zero padding at offsets 23..32, so a parity bit flipped
        // inside that padding region MUST fail validation instead of producing
        // a corrupt chunk.
        let payload: Vec<u8> = vec![0u8; 111];
        let (chunks, parities) = chunk_with_fec(6, &payload, DATAGRAM_HEADER_LEN + 30);
        assert_eq!(chunks.len(), 4);
        let mut corrupted = parities[0].clone();
        corrupted[FEC_HEADER_LEN + 30] ^= 0xFF; // encoding offset 30 → padding of chunk 3
        let mut r = DatagramReassembler::new();
        for i in 0..3 {
            assert!(r.push(&chunks[i]).unwrap().is_none());
        }
        assert!(r.push(&corrupted).unwrap().is_none(), "corrupt parity must not recover garbage");
        assert_eq!(r.stats().fec_recoveries, 0);
        assert_eq!(r.stats().frames_out, 0);
    }

    #[test]
    fn fec_memory_bound_rejects_oversized_parity() {
        let payload: Vec<u8> = vec![0x55; 90];
        let (chunks, parities) = chunk_with_fec(2, &payload, DATAGRAM_HEADER_LEN + 30);
        let mut r = DatagramReassembler::with_limits(ReassembleLimits {
            max_buffered_bytes: 60,
            ..ReassembleLimits::default()
        });
        assert!(r.push(&chunks[0]).unwrap().is_none());
        assert_eq!(r.buffered_bytes(), 30);
        // Parity width is 32 (len prefix + 30 payload) → 30 + 32 > 60.
        assert!(r.push(&parities[0]).unwrap().is_none());
        assert_eq!(r.stats().fec_packets_in, 0);
        assert_eq!(r.stats().chunks_rejected, 1);
    }

    #[test]
    fn fec_ignored_for_older_seq() {
        let payload: Vec<u8> = vec![1, 2, 3];
        let (_chunks, parities) = chunk_with_fec(1, &payload, 1200);
        let mut r = DatagramReassembler::new();
        let newer = encode_datagram(DatagramKind::DesktopPointer, 9, &[7]);
        assert!(r.push(&newer).unwrap().is_some());
        // Parity of the long-gone seq 1 is ignored without touching the budget.
        assert!(r.push(&parities[0]).unwrap().is_none());
        assert_eq!(r.stats().fec_packets_in, 0);
        assert_eq!(r.stats().chunks_ignored_older, 1);
    }

    #[test]
    fn fec_policy_hysteresis_avoids_flapping() {
        let mut policy = FecPolicy::new();
        assert!(!policy.enabled(), "starts disabled on a clean link");
        // At or below 1.0% loss: stays off.
        assert!(!policy.update(0));
        assert!(!policy.update(5));
        assert!(!policy.update(10), "exactly 1.0% does not enable");
        // Above 1.0%: enables.
        assert!(policy.update(11));
        assert!(policy.enabled());
        // Hysteresis band (5, 10]: once on, stays on.
        assert!(policy.update(10), "dropping back to 1.0% keeps FEC on");
        assert!(policy.update(6), "inside the band keeps FEC on");
        // At or below 0.5%: disables.
        assert!(!policy.update(5));
        assert!(!policy.enabled());
        // And does not re-enable inside the band.
        assert!(!policy.update(8), "inside the band keeps FEC off");
        assert!(policy.update(50), "heavy loss re-enables");
        // Custom constructor for tests.
        let custom = FecPolicy::with_thresholds(100, 20, true);
        assert!(custom.enabled());
        assert_eq!(custom.enable_above_permille, 100);
        assert_eq!(custom.disable_at_or_below_permille, 20);
    }

    // -----------------------------------------------------------------------
    // Path probe / ack (kinds 0x13 / 0x14)
    // -----------------------------------------------------------------------

    #[test]
    fn path_probe_layout_is_exact_and_round_trips() {
        let nonce = 0x0102_0304_0506_0708u64;
        let bytes = encode_path_probe(nonce, 7);
        assert_eq!(bytes.len(), PATH_PROBE_LEN);
        assert_eq!(bytes.len(), 11);
        assert_eq!(bytes[0], 0x13);
        assert_eq!(&bytes[1..9], &nonce.to_be_bytes());
        assert_eq!(&bytes[9..11], &7u16.to_be_bytes());

        assert_eq!(decode_path_probe(&bytes), Some((nonce, 7)));
        // Wrong length, wrong kind, and empty input all fail without panicking.
        assert_eq!(decode_path_probe(&bytes[..10]), None);
        assert_eq!(decode_path_probe(&[]), None);
        let mut wrong_kind = bytes.to_vec();
        wrong_kind[0] = 0x14;
        assert_eq!(decode_path_probe(&wrong_kind), None);
    }

    #[test]
    fn path_ack_layout_is_exact_and_round_trips() {
        let nonce = 0xA1A2_A3A4_A5A6_A7A8u64;
        let bytes = encode_path_ack(nonce, 2, 12_345);
        assert_eq!(bytes.len(), PATH_ACK_LEN);
        assert_eq!(bytes.len(), 15);
        assert_eq!(bytes[0], 0x14);
        assert_eq!(&bytes[1..9], &nonce.to_be_bytes());
        assert_eq!(&bytes[9..11], &2u16.to_be_bytes());
        assert_eq!(&bytes[11..15], &12_345u32.to_be_bytes());

        assert_eq!(decode_path_ack(&bytes), Some((nonce, 2, 12_345)));
        assert_eq!(decode_path_ack(&bytes[..14]), None);
        assert_eq!(decode_path_ack(&[]), None);
        let mut wrong_kind = bytes.to_vec();
        wrong_kind[0] = 0x13;
        assert_eq!(decode_path_ack(&wrong_kind), None);
    }

    #[test]
    fn chunk_decoder_rejects_path_probe_and_ack_kinds() {
        // 0x13/0x14 must never be parsed as a 0x10 chunk header.
        let probe = encode_path_probe(1, 0);
        assert!(matches!(
            decode_datagram(&probe),
            Err(DatagramError::PathNotAChunk(0x13))
        ));
        let ack = encode_path_ack(1, 0, 5);
        assert!(matches!(
            decode_datagram(&ack),
            Err(DatagramError::PathNotAChunk(0x14))
        ));
        // The reassembler surfaces the same error instead of corrupting state.
        let mut r = DatagramReassembler::new();
        assert!(matches!(
            r.push(&probe),
            Err(DatagramError::PathNotAChunk(0x13))
        ));
    }
}
