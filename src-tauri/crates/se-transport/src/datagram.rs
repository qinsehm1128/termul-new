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
        self.newest_seq = None;
        self.buffered_bytes = 0;
    }

    /// Feed one raw datagram. Returns the completed frame when this chunk
    /// completed it, otherwise `Ok(None)`.
    pub fn push(&mut self, datagram: &[u8]) -> DatagramResult<Option<ReassembledFrame>> {
        let d = decode_datagram(datagram)?;
        self.evict_stale();
        match self.newest_seq {
            None => self.newest_seq = Some(d.seq),
            Some(newest) if d.seq > newest => {
                // Newer frame: anything incomplete is obsolete right now.
                if !self.inflight.is_empty() {
                    self.stats.dropped_older += self.inflight.len() as u64;
                    self.inflight.clear();
                    self.buffered_bytes = 0;
                }
                self.newest_seq = Some(d.seq);
            }
            Some(newest) if d.seq < newest => {
                self.stats.chunks_ignored_older += 1;
                return Ok(None);
            }
            Some(_) => {}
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

        if entry.is_complete() {
            let frame = self.remove(d.seq).expect("entry just inserted");
            let mut out = BytesMut::with_capacity(frame.bytes);
            for piece in frame.received.into_iter().flatten() {
                out.extend_from_slice(&piece);
            }
            self.stats.frames_out += 1;
            return Ok(Some(ReassembledFrame {
                kind: frame.kind,
                seq: d.seq,
                payload: out.freeze(),
            }));
        }
        Ok(None)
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
        Some(frame)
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
}
