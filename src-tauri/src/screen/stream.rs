//! Low-frame-rate desktop capture on a dedicated, joinable thread.
//!
//! `StreamEvent::Frame` is ready to send as a WebSocket binary message. Poll
//! `StreamReceiver::try_recv` from an async host, or use `recv_timeout` only on
//! a blocking thread. A receiver must preserve order; if the *transport* drops
//! a frame, it must discard subsequent deltas and call `request_keyframe()`.
//! The internal bounded queue repairs its own drops by replacing the backlog
//! with a full keyframe, never a delta whose baseline has been discarded.

use super::codec::{
    self, Frame, FrameHeader, FrameType, H264Frame, H264FrameType, H264Header, StreamCodec, Tile,
    TILE_SIZE,
};
use super::h264::{self, H264Encoder};
use super::{capture_raw, supported, ScreenError};
use image::{codecs::jpeg::JpegEncoder, Rgb, RgbImage, RgbaImage};
use std::{
    collections::VecDeque,
    sync::{
        mpsc::{RecvTimeoutError, TryRecvError},
        Arc, Condvar, Mutex, MutexGuard,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

/// JPEG defaults stay identical to the pre-P1 transport.
pub const DEFAULT_FPS: u32 = codec::DEFAULT_FPS_JPEG;
pub const MAX_FPS: u32 = codec::MAX_FPS_JPEG;

fn capture_error(message: impl ToString) -> ScreenError {
    ScreenError::CaptureFailed(message.to_string())
}

/// Exact raw-pixel differ. JPEG is lossy, but baselines are compared in raw
/// pixels so compression artifacts do not cause continuous idle updates.
pub struct FrameDiffer {
    previous: Option<RgbaImage>,
    display: Option<String>,
    quality: u8,
}

impl Default for FrameDiffer {
    fn default() -> Self {
        Self::new(75)
    }
}

impl FrameDiffer {
    pub fn new(quality: u8) -> Self {
        Self {
            previous: None,
            display: None,
            quality: quality.clamp(1, 100),
        }
    }

    pub fn reset(&mut self) {
        self.previous = None;
        self.display = None;
    }

    /// Applies a hot-reconfigured JPEG quality without discarding the current
    /// baseline, so the next tick still emits only changed tiles.
    pub fn set_quality(&mut self, quality: u8) {
        self.quality = quality.clamp(1, 100);
    }

    /// First image, display/size changes, explicit requests and all-tile
    /// changes produce one full JPEG. Identical images produce `None`.
    /// Callers dropping an output must force a keyframe before sending deltas.
    pub fn diff(
        &mut self,
        display: &str,
        seq: u64,
        image: &RgbaImage,
        force_keyframe: bool,
    ) -> Result<Option<Frame>, ScreenError> {
        let (w, h) = image.dimensions();
        if w == 0
            || h == 0
            || w > codec::MAX_DIMENSION
            || h > codec::MAX_DIMENSION
            || u64::from(w) * u64::from(h) > codec::MAX_PIXELS
            || display.trim().is_empty()
            || display.len() > 256
        {
            return Err(capture_error("invalid capture dimensions or display id"));
        }
        let key = force_keyframe
            || self.display.as_deref() != Some(display)
            || self
                .previous
                .as_ref()
                .is_none_or(|old| old.dimensions() != (w, h));
        let mut changed = Vec::new();
        if !key {
            let old = self.previous.as_ref().unwrap();
            for y in (0..h).step_by(TILE_SIZE as usize) {
                for x in (0..w).step_by(TILE_SIZE as usize) {
                    let tw = TILE_SIZE.min(w - x);
                    let th = TILE_SIZE.min(h - y);
                    if !tile_equal(old, image, x, y, tw, th) {
                        changed.push((x, y, tw, th));
                    }
                }
            }
            if changed.is_empty() {
                return Ok(None);
            }
        }
        let total_tiles = w.div_ceil(TILE_SIZE) as usize * h.div_ceil(TILE_SIZE) as usize;
        let key = key || changed.len() == total_tiles || changed.len() > codec::MAX_TILES;
        if key {
            changed = vec![(0, 0, w, h)];
        }
        let mut jpeg = Vec::new();
        let mut tiles = Vec::with_capacity(changed.len());
        for (x, y, w, h) in changed {
            let start = jpeg.len();
            let rgb = RgbImage::from_fn(w, h, |dx, dy| {
                let pixel = image.get_pixel(x + dx, y + dy);
                Rgb([pixel[0], pixel[1], pixel[2]])
            });
            JpegEncoder::new_with_quality(&mut jpeg, self.quality)
                .encode_image(&rgb)
                .map_err(capture_error)?;
            tiles.push(Tile {
                x,
                y,
                w,
                h,
                len: (jpeg.len() - start) as u32,
            });
            if jpeg.len() > codec::MAX_PACKET_BYTES {
                return Err(capture_error("encoded capture exceeds packet limit"));
            }
        }
        self.previous = Some(image.clone());
        self.display = Some(display.to_owned());
        Ok(Some(Frame {
            header: FrameHeader {
                r#type: if key {
                    FrameType::Key
                } else {
                    FrameType::Tiles
                },
                display: display.to_owned(),
                seq,
                w,
                h,
                tiles,
            },
            jpeg,
        }))
    }
}

fn tile_equal(a: &RgbaImage, b: &RgbaImage, x: u32, y: u32, w: u32, h: u32) -> bool {
    let stride = a.width() as usize * 4;
    let width = w as usize * 4;
    (y..y + h).all(|row| {
        let start = row as usize * stride + x as usize * 4;
        a.as_raw()[start..start + width] == b.as_raw()[start..start + width]
    })
}

#[derive(Debug, Clone)]
pub struct StreamConfig {
    pub display: String,
    /// Clamped per negotiated codec: 1..=5 for JPEG, 1..=30 for H.264.
    /// A value of zero selects the codec default (3fps / 30fps).
    pub fps: u32,
    /// Capture width, clamped to 1..=1920; zero selects 1920.
    pub max_width: u32,
    pub quality: u8,
    /// Clamped to 1..=4. No unbounded frame backlog is allowed.
    pub queue_capacity: usize,
    /// Requested transport codec; falls back to JPEG when H.264 is unavailable.
    pub codec: StreamCodec,
    /// H.264 average bitrate in kbps, clamped to 500..=20000.
    pub bitrate_kbps: u32,
}

impl Default for StreamConfig {
    fn default() -> Self {
        Self {
            display: String::new(),
            fps: DEFAULT_FPS,
            max_width: 1920,
            quality: 75,
            queue_capacity: 2,
            codec: StreamCodec::Jpeg,
            bitrate_kbps: codec::DEFAULT_BITRATE_KBPS,
        }
    }
}

/// Clamped settings actually in effect for a live session. `reconfigure`
/// returns this so the transport can echo an authoritative `meta` message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamSettings {
    pub fps: u32,
    pub max_width: u32,
    pub quality: u8,
    pub bitrate_kbps: u32,
}

#[derive(Debug)]
pub enum StreamEvent {
    Frame(Vec<u8>),
    /// Terminal error; the receiver disconnects after this event is consumed.
    Error(ScreenError),
}

struct State {
    queue: VecDeque<StreamEvent>,
    display: String,
    generation: u64,
    force_keyframe: bool,
    stopped: bool,
    closed: bool,
    receiver_alive: bool,
    /// Keyframe requests folded into an already pending/sent IDR.
    coalesced_keyframes: u64,
    /// Last accepted (non-coalesced) keyframe request.
    last_keyframe_request: Option<Instant>,
    /// Last IDR actually published; requests inside the coalesce window wait
    /// for that IDR instead of bumping the generation again.
    last_keyframe_sent: Option<Instant>,
    /// Live, already-clamped settings. `reconfigure` mutates these in place so
    /// the socket and its input controller are never torn down.
    fps: u32,
    max_width: u32,
    quality: u8,
    bitrate_kbps: u32,
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    capacity: usize,
    /// Minimum spacing between accepted keyframe requests: one frame interval,
    /// never less than 250 ms.
    keyframe_coalesce_window: Duration,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn fail(&self, error: ScreenError) {
        let mut state = self.lock();
        if !state.stopped && state.receiver_alive {
            state.queue.clear();
            state.queue.push_back(StreamEvent::Error(error));
        }
        state.closed = true;
        self.changed.notify_all();
    }
}

/// One consumer, with standard mpsc-style empty/disconnected distinctions.
/// Dropping the receiver also requests capture-thread shutdown.
pub struct StreamReceiver {
    shared: Arc<Shared>,
}

impl StreamReceiver {
    pub fn try_recv(&self) -> Result<StreamEvent, TryRecvError> {
        let mut state = self.shared.lock();
        if let Some(event) = state.queue.pop_front() {
            Ok(event)
        } else if state.closed || state.stopped {
            Err(TryRecvError::Disconnected)
        } else {
            Err(TryRecvError::Empty)
        }
    }

    pub fn recv_timeout(&self, timeout: Duration) -> Result<StreamEvent, RecvTimeoutError> {
        let start = Instant::now();
        let mut state = self.shared.lock();
        loop {
            if let Some(event) = state.queue.pop_front() {
                return Ok(event);
            }
            if state.closed || state.stopped {
                return Err(RecvTimeoutError::Disconnected);
            }
            let remaining = timeout.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                return Err(RecvTimeoutError::Timeout);
            }
            state = self
                .shared
                .changed
                .wait_timeout(state, remaining)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
}

impl Drop for StreamReceiver {
    fn drop(&mut self) {
        let mut state = self.shared.lock();
        state.receiver_alive = false;
        state.stopped = true;
        state.queue.clear();
        self.shared.changed.notify_all();
    }
}

/// Owns the dedicated capture thread; dropping it always signals and joins.
/// An OS capture already in progress must return before the join can finish.
pub struct StreamSession {
    shared: Arc<Shared>,
    worker: Option<JoinHandle<()>>,
    /// Codec negotiated at start; reported by `meta` so clients never guess.
    codec: StreamCodec,
}

impl StreamSession {
    pub fn start(config: StreamConfig) -> Result<(Self, StreamReceiver), ScreenError> {
        if !supported() {
            return Err(ScreenError::Unsupported);
        }
        Self::start_with_capture(config, capture_raw)
    }

    pub(crate) fn start_with_capture<F>(
        mut config: StreamConfig,
        capture: F,
    ) -> Result<(Self, StreamReceiver), ScreenError>
    where
        F: FnMut(&str, u32) -> Result<RgbaImage, ScreenError> + Send + 'static,
    {
        if config.display.trim().is_empty() || config.display.len() > 256 {
            return Err(ScreenError::DisplayNotFound);
        }
        // H.264 is only advertised when a VideoToolbox session can be created;
        // a request for it on Windows/Linux or a broken host falls back to JPEG.
        let requested_codec = config.codec;
        if requested_codec == StreamCodec::H264 && !h264::available() {
            config.codec = StreamCodec::Jpeg;
            log::warn!("desktop_h264_fallback requested=h264 codec=jpeg reason=unavailable");
        }
        config.fps = codec::clamp_fps(config.codec, Some(config.fps));
        config.bitrate_kbps = codec::clamp_bitrate_kbps(Some(config.bitrate_kbps));
        config.max_width = if config.max_width == 0 {
            1920
        } else {
            config.max_width.min(1920)
        };
        config.quality = config.quality.clamp(1, 100);
        let effective_codec = config.codec;
        if requested_codec != effective_codec {
            log::info!(
                "desktop_codec_negotiated requested={} codec={}",
                requested_codec.as_str(),
                effective_codec.as_str()
            );
        }
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                queue: VecDeque::new(),
                display: config.display.clone(),
                generation: 0,
                force_keyframe: true,
                stopped: false,
                closed: false,
                receiver_alive: true,
                coalesced_keyframes: 0,
                last_keyframe_request: None,
                last_keyframe_sent: None,
                fps: config.fps,
                max_width: config.max_width,
                quality: config.quality,
                bitrate_kbps: config.bitrate_kbps,
            }),
            changed: Condvar::new(),
            capacity: config.queue_capacity.clamp(1, 4),
            keyframe_coalesce_window: Duration::from_secs_f64(1.0 / f64::from(config.fps.max(1)))
                .max(Duration::from_millis(250)),
        });
        let thread_shared = shared.clone();
        let worker = thread::Builder::new()
            .name("desktop-capture".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    capture_loop(&thread_shared, &config, capture);
                }));
                if result.is_err() {
                    thread_shared.fail(capture_error("desktop capture worker panicked"));
                }
                thread_shared.lock().closed = true;
                thread_shared.changed.notify_all();
            })
            .map_err(capture_error)?;
        Ok((
            Self {
                shared: shared.clone(),
                worker: Some(worker),
                codec: effective_codec,
            },
            StreamReceiver { shared },
        ))
    }

    /// Codec actually negotiated for this session (JPEG after any fallback).
    pub fn codec(&self) -> StreamCodec {
        self.codec
    }

    pub fn request_keyframe(&self) {
        let now = Instant::now();
        let mut state = self.shared.lock();
        // Coalesce: an IDR is already pending (start/switch/overflow), or one
        // was sent inside the coalesce window (>= 250 ms, one per frame
        // interval). Bumping the generation here would make every in-flight
        // capture stale and starve the canvas.
        let pending = state.force_keyframe;
        let recently_sent = state.last_keyframe_sent.is_some_and(|sent| {
            now.saturating_duration_since(sent) < self.shared.keyframe_coalesce_window
        });
        let recently_requested = state.last_keyframe_request.is_some_and(|request| {
            now.saturating_duration_since(request) < Duration::from_millis(250)
        });
        if pending || recently_sent || recently_requested {
            state.coalesced_keyframes = state.coalesced_keyframes.wrapping_add(1);
            let coalesced = state.coalesced_keyframes;
            drop(state);
            // Rate-limited count only: no per-request line.
            if coalesced == 1 || coalesced % 30 == 0 {
                log::info!("operation=desktop_keyframe_coalesced count={coalesced}");
            }
            return;
        }
        state.force_keyframe = true;
        state.generation = state.generation.wrapping_add(1);
        state.last_keyframe_request = Some(now);
        state.queue.clear();
        self.shared.changed.notify_all();
    }

    /// Clears queued frames for the old display. An in-flight old capture is
    /// discarded by generation, and the new display starts with a keyframe.
    pub fn switch_display(&self, display: impl Into<String>) -> Result<(), ScreenError> {
        let display = display.into();
        if display.trim().is_empty() || display.len() > 256 {
            return Err(ScreenError::DisplayNotFound);
        }
        let mut state = self.shared.lock();
        if state.stopped || state.closed {
            return Err(capture_error("stream already stopped"));
        }
        state.display = display;
        state.generation = state.generation.wrapping_add(1);
        state.force_keyframe = true;
        state.queue.clear();
        self.shared.changed.notify_all();
        Ok(())
    }

    /// Clamped settings currently in effect for the live session.
    pub fn settings(&self) -> StreamSettings {
        let state = self.shared.lock();
        StreamSettings {
            fps: state.fps,
            max_width: state.max_width,
            quality: state.quality,
            bitrate_kbps: state.bitrate_kbps,
        }
    }

    /// Updates capture/encoder settings in place. No socket, queue, generation
    /// or input controller is torn down: the capture thread reads these values
    /// on its next tick, applies a live H.264 bitrate change through
    /// `H264Encoder::set_bitrate`, and forces a keyframe when fps or capture
    /// width changed so the decoder can resynchronize immediately.
    pub fn reconfigure(
        &self,
        fps: Option<u32>,
        max_width: Option<u32>,
        bitrate: Option<u32>,
        quality: Option<u32>,
    ) -> Result<StreamSettings, ScreenError> {
        let mut state = self.shared.lock();
        if state.stopped || state.closed {
            return Err(capture_error("stream already stopped"));
        }
        let next_fps = fps.map_or(state.fps, |value| codec::clamp_fps(self.codec, Some(value)));
        let next_max_width = max_width.map_or(state.max_width, |value| {
            if value == 0 {
                1920
            } else {
                value.min(1920)
            }
        });
        let next_bitrate = bitrate.map_or(state.bitrate_kbps, |value| {
            codec::clamp_bitrate_kbps(Some(value))
        });
        let next_quality = quality.map_or(state.quality, |value| value.clamp(1, 100) as u8);
        let geometry_changed = next_fps != state.fps || next_max_width != state.max_width;
        state.fps = next_fps;
        state.max_width = next_max_width;
        state.bitrate_kbps = next_bitrate;
        state.quality = next_quality;
        if geometry_changed {
            // Resolution/fps changes are not transparent to a decoder; publish a
            // fresh IDR instead of letting deltas reference the old geometry.
            state.force_keyframe = true;
        }
        let settings = StreamSettings {
            fps: state.fps,
            max_width: state.max_width,
            quality: state.quality,
            bitrate_kbps: state.bitrate_kbps,
        };
        drop(state);
        self.shared.changed.notify_all();
        Ok(settings)
    }

    pub fn stop(&mut self) {
        {
            let mut state = self.shared.lock();
            state.stopped = true;
            state.queue.clear();
            self.shared.changed.notify_all();
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Drop for StreamSession {
    fn drop(&mut self) {
        self.stop();
    }
}

fn capture_loop<F>(shared: &Shared, config: &StreamConfig, mut capture: F)
where
    F: FnMut(&str, u32) -> Result<RgbaImage, ScreenError>,
{
    let mut next_capture = Instant::now();
    let mut differ = FrameDiffer::new(config.quality);
    let mut h264_state = H264State::default();
    let mut seq = 0u64;
    // Boundaries only: start/stop/errors at info, aggregate stats at debug and
    // never more than once per 30 s. A per-tick info line would be 30 lines/s.
    let mut ticks = 0u64;
    let mut published = 0u64;
    let mut errors = 0u64;
    let mut last_stats = Instant::now();
    log::info!(
        "operation=desktop_capture_start display={} codec={} fps={} max_width={}",
        config.display,
        config.codec.as_str(),
        config.fps,
        config.max_width
    );
    loop {
        let (display, generation, force_keyframe, fps, max_width, quality, bitrate_kbps) = {
            let mut state = shared.lock();
            loop {
                if state.stopped || !state.receiver_alive {
                    log::info!(
                        "operation=desktop_capture_stop display={} ticks={ticks} frames={published} errors={errors}",
                        state.display
                    );
                    return;
                }
                let remaining = next_capture.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                state = shared
                    .changed
                    .wait_timeout(state, remaining)
                    .unwrap_or_else(|e| e.into_inner())
                    .0;
            }
            (
                state.display.clone(),
                state.generation,
                std::mem::take(&mut state.force_keyframe),
                state.fps,
                state.max_width,
                state.quality,
                state.bitrate_kbps,
            )
        };
        // Count from capture start: even a flood of switch/keyframe requests
        // cannot exceed the currently configured maximum capture rate.
        next_capture =
            Instant::now() + Duration::from_secs_f64(1.0 / f64::from(fps.max(1)));
        let capture_started = Instant::now();
        let result: Result<bool, ScreenError> = (|| {
            let image = capture(&display, max_width)?;
            differ.set_quality(quality);
            let did_publish = match config.codec {
                StreamCodec::H264 => capture_h264(
                    shared,
                    generation,
                    &display,
                    seq,
                    &image,
                    force_keyframe,
                    &mut h264_state,
                    bitrate_kbps,
                    fps,
                )?,
                StreamCodec::Jpeg => match differ.diff(&display, seq, &image, force_keyframe)? {
                    Some(frame) => {
                        publish_frame(shared, generation, frame, &image, &mut differ)?;
                        true
                    }
                    None => false,
                },
            };
            if did_publish {
                seq = seq
                    .checked_add(1)
                    .ok_or_else(|| capture_error("frame sequence exhausted"))?;
            }
            Ok(did_publish)
        })();
        ticks = ticks.saturating_add(1);
        if last_stats.elapsed() >= Duration::from_secs(30) {
            log::debug!(
                "operation=desktop_capture_stats codec={} ticks={ticks} frames={published} errors={errors}",
                config.codec.as_str()
            );
            last_stats = Instant::now();
        }
        if matches!(&result, Ok(true)) {
            published = published.saturating_add(1);
        }
        if let Err(error) = result {
            errors = errors.saturating_add(1);
            log::info!(
                "operation=desktop_capture_error stable_code={} duration_ms={}",
                error.code(),
                capture_started.elapsed().as_millis()
            );
            let mut state = shared.lock();
            if state.stopped {
                return;
            }
            if state.generation != generation {
                // A display switch supersedes failures of an old capture.
                differ.reset();
                continue;
            }
            state.queue.clear();
            state.queue.push_back(StreamEvent::Error(error));
            state.closed = true;
            shared.changed.notify_all();
            return;
        }
        if result == Ok(true) {
            published = published.saturating_add(1);
        }
    }
}

/// Single producer only. Locks cover tiny queue/control operations, never OS
/// capture, JPEG encoding or socket I/O. On overflow discard the entire stale
/// dependency chain, not merely its oldest keyframe, and publish a new key.
fn publish_frame(
    shared: &Shared,
    generation: u64,
    mut frame: Frame,
    image: &RgbaImage,
    differ: &mut FrameDiffer,
) -> Result<(), ScreenError> {
    let dropped = {
        let mut state = shared.lock();
        if state.stopped || !state.receiver_alive || state.generation != generation {
            return Ok(());
        }
        if state.queue.len() >= shared.capacity {
            state.queue.clear();
            true
        } else {
            false
        }
    };
    if dropped && frame.header.r#type != FrameType::Key {
        frame = differ
            .diff(&frame.header.display, frame.header.seq, image, true)?
            .ok_or_else(|| capture_error("keyframe was not produced"))?;
    }
    let packet = codec::encode_frame(&frame).map_err(capture_error)?;
    let mut state = shared.lock();
    if !state.stopped && state.receiver_alive && state.generation == generation {
        state.queue.push_back(StreamEvent::Frame(packet));
        shared.changed.notify_all();
    }
    Ok(())
}

#[derive(Default)]
struct H264State {
    encoder: Option<H264Encoder>,
    /// Cheap change detection: `(width, height, fingerprint)`. A full RGBA
    /// copy per frame (~8 MiB at 1080p, 30 fps) is never retained.
    last_frame: Option<(u32, u32, u64)>,
    /// Set after a dropped frame or queue overflow: the next frame must be an IDR.
    force_keyframe: bool,
    /// Effective bitrate after oversize/encode-failure step-downs.
    bitrate_kbps: Option<u32>,
    /// Bitrate last requested by `reconfigure`; a change resets step-down state
    /// so an explicit new target is not masked by an earlier failure.
    configured_bitrate_kbps: Option<u32>,
    /// Bitrate last applied to the live encoder, used to avoid redundant
    /// `VTSessionSetProperty` calls on every tick.
    applied_bitrate_kbps: Option<u32>,
    /// Consecutive encode failures; a fresh encoder gets three attempts.
    encode_failures: u32,
}

/// 64-bit fingerprint of one canvas. Hashing costs one pass with no
/// allocation; a collision would at worst skip one tick until the periodic IDR.
fn frame_fingerprint(width: u32, height: u32, image: &RgbaImage) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    width.hash(&mut hasher);
    height.hash(&mut hasher);
    image.as_raw().hash(&mut hasher);
    hasher.finish()
}

/// Recovers from a failed/oversize encode: drop the session, demand an IDR on
/// the next tick (even when the canvas did not change) and halve the bitrate.
/// Returns an error after three consecutive failures so a permanently broken
/// encoder still terminates the stream instead of spinning forever.
fn recover_from_encode_failure(
    state: &mut H264State,
    configured_bitrate_kbps: u32,
) -> Result<(), ScreenError> {
    state.encoder = None;
    state.applied_bitrate_kbps = None;
    state.force_keyframe = true;
    state.encode_failures = state.encode_failures.saturating_add(1);
    let current = state.bitrate_kbps.unwrap_or(configured_bitrate_kbps);
    state.bitrate_kbps = Some((current / 2).max(codec::MIN_BITRATE_KBPS));
    if state.encode_failures >= 3 {
        return Err(capture_error("h264 encoding failed"));
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum H264Publish {
    Sent,
    /// The queue overflowed and this delta lost its baseline: wait for an IDR.
    DroppedNeedsKeyframe,
    /// A display switch or stop superseded this frame.
    Stale,
}

/// Single producer only, like `publish_frame`. On overflow the whole backlog is
/// discarded; a delta frame is never published after its baseline was dropped.
fn publish_h264_packet(
    shared: &Shared,
    generation: u64,
    keyframe: bool,
    packet: Vec<u8>,
) -> Result<H264Publish, ScreenError> {
    let mut state = shared.lock();
    if state.stopped || !state.receiver_alive || state.generation != generation {
        return Ok(H264Publish::Stale);
    }
    let overflow = state.queue.len() >= shared.capacity;
    if overflow {
        state.queue.clear();
        if !keyframe {
            return Ok(H264Publish::DroppedNeedsKeyframe);
        }
    }
    state.queue.push_back(StreamEvent::Frame(packet));
    shared.changed.notify_all();
    Ok(H264Publish::Sent)
}

/// One H.264 tick: skip unchanged frames, encode, then publish under the same
/// bounded-queue and keyframe rules as the JPEG path.
#[allow(clippy::too_many_arguments)]
fn capture_h264(
    shared: &Shared,
    generation: u64,
    display: &str,
    seq: u64,
    image: &RgbaImage,
    requested_keyframe: bool,
    state: &mut H264State,
    bitrate_kbps: u32,
    fps: u32,
) -> Result<bool, ScreenError> {
    let (width, height) = image.dimensions();
    if width == 0
        || height == 0
        || width > codec::MAX_DIMENSION
        || height > codec::MAX_DIMENSION
        || u64::from(width) * u64::from(height) > codec::MAX_PIXELS
        || display.trim().is_empty()
        || display.len() > 256
    {
        return Err(capture_error("invalid capture dimensions or display id"));
    }
    let (even_width, even_height) = (h264::even_dimension(width), h264::even_dimension(height));
    if !h264::can_encode(even_width, even_height) {
        return Err(capture_error("capture too small for h264"));
    }
    let mut force_keyframe = requested_keyframe || state.force_keyframe;
    // Unchanged screen: the client already holds a decodable frame. A forced
    // keyframe (including retry after an encode failure) always re-encodes.
    let unchanged = !force_keyframe
        && state.last_frame.is_some_and(|(w, h, fingerprint)| {
            w == width && h == height && fingerprint == frame_fingerprint(width, height, image)
        });
    if unchanged {
        return Ok(false);
    }
    if state.configured_bitrate_kbps != Some(bitrate_kbps) {
        // An explicit reconfigure target resets any prior step-down so the new
        // value is actually honored by the next live encoder update.
        state.configured_bitrate_kbps = Some(bitrate_kbps);
        state.bitrate_kbps = Some(bitrate_kbps);
        state.applied_bitrate_kbps = None;
    }
    let effective_bitrate_kbps = state.bitrate_kbps.unwrap_or(bitrate_kbps);
    // A new session starts with an IDR, which also covers display switches and
    // resolution changes (both recreate the encoder).
    if state.encoder.as_ref().map(H264Encoder::dimensions) != Some((even_width, even_height)) {
        state.encoder = None;
        force_keyframe = true;
        match H264Encoder::new(even_width, even_height, effective_bitrate_kbps, fps) {
            Ok(encoder) => {
                log::info!(
                    "desktop_h264_encoder_ready width={even_width} height={even_height} \
                     bitrate_kbps={effective_bitrate_kbps} fps={fps}"
                );
                state.encoder = Some(encoder);
                // The freshly created session already carries this bitrate.
                state.applied_bitrate_kbps = Some(effective_bitrate_kbps);
            }
            Err(error) => {
                log::warn!("desktop_h264_encoder_failed reason={}", error.reason());
                return Err(capture_error("h264 encoder unavailable"));
            }
        }
    }
    // Hot bitrate change: VideoToolbox accepts a live AverageBitRate update on
    // an existing H.264 session (and DataRateLimits is refreshed with it).
    if state.applied_bitrate_kbps != Some(effective_bitrate_kbps) {
        if let Some(encoder) = state.encoder.as_mut() {
            match encoder.set_bitrate(effective_bitrate_kbps) {
                Ok(()) => state.applied_bitrate_kbps = Some(effective_bitrate_kbps),
                Err(error) => {
                    log::warn!("desktop_h264_set_bitrate_failed reason={}", error.reason());
                }
            }
        }
    }
    let encode_result = match state.encoder.as_mut() {
        Some(encoder) => encoder.encode(image, force_keyframe),
        None => return Err(capture_error("h264 encoder unavailable")),
    };
    let encoded = match encode_result {
        Ok(Some(encoded)) => {
            state.encode_failures = 0;
            encoded
        }
        Ok(None) => return Ok(false),
        Err(error) => {
            log::warn!("desktop_h264_encode_failed reason={}", error.reason());
            // Retry the same canvas as a smaller IDR on the next tick.
            recover_from_encode_failure(state, bitrate_kbps)?;
            return Ok(false);
        }
    };
    let header = H264Header {
        r#type: H264FrameType::H264,
        display: display.to_owned(),
        seq,
        w: encoded.width,
        h: encoded.height,
        key: encoded.keyframe,
        ps: if encoded.keyframe {
            vec![encoded.sps.len() as u32, encoded.pps.len() as u32]
        } else {
            Vec::new()
        },
        len: encoded.sample.len() as u32,
    };
    let packet = match codec::encode_h264_frame(&H264Frame {
        header,
        payload: encoded.payload(),
    }) {
        Ok(packet) => packet,
        Err(error) => {
            // Oversized or rejected framing: never a silent drop.
            log::warn!("desktop_h264_packet_rejected reason={error}");
            recover_from_encode_failure(state, bitrate_kbps)?;
            return Ok(false);
        }
    };
    let outcome = publish_h264_packet(shared, generation, encoded.keyframe, packet)?;
    state.last_frame = Some((width, height, frame_fingerprint(width, height, image)));
    match outcome {
        H264Publish::Sent => {
            state.force_keyframe = false;
            if encoded.keyframe {
                shared.lock().last_keyframe_sent = Some(Instant::now());
            }
            Ok(true)
        }
        H264Publish::DroppedNeedsKeyframe => {
            state.force_keyframe = true;
            Ok(false)
        }
        H264Publish::Stale => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

    fn canvas() -> RgbaImage {
        RgbaImage::from_pixel(256, 256, Rgba([0, 0, 0, 255]))
    }

    fn paint(image: &mut RgbaImage, x: u32, y: u32, color: [u8; 4]) {
        for dy in 0..128 {
            for dx in 0..128 {
                image.put_pixel(x + dx, y + dy, Rgba(color));
            }
        }
    }

    fn event_frame(event: StreamEvent) -> Frame {
        match event {
            StreamEvent::Frame(packet) => codec::decode_frame(&packet).unwrap(),
            StreamEvent::Error(error) => panic!("unexpected stream error: {error:?}"),
        }
    }

    fn shared(capacity: usize) -> Shared {
        Shared {
            state: Mutex::new(State {
                queue: VecDeque::new(),
                display: "1".into(),
                generation: 0,
                force_keyframe: false,
                stopped: false,
                closed: false,
                receiver_alive: true,
                coalesced_keyframes: 0,
                last_keyframe_request: None,
                last_keyframe_sent: None,
                fps: 3,
                max_width: 1920,
                quality: 75,
                bitrate_kbps: codec::DEFAULT_BITRATE_KBPS,
            }),
            changed: Condvar::new(),
            capacity,
            keyframe_coalesce_window: Duration::from_millis(250),
        }
    }

    fn session_over(shared: Arc<Shared>) -> StreamSession {
        session_over_codec(shared, StreamCodec::Jpeg)
    }

    fn session_over_codec(shared: Arc<Shared>, codec: StreamCodec) -> StreamSession {
        StreamSession {
            shared,
            worker: None,
            codec,
        }
    }

    #[test]
    fn reconfigure_clamps_settings_and_forces_an_idr_on_geometry_change() {
        let state = Arc::new(shared(2));
        let session = session_over(state.clone());
        assert_eq!(
            session.settings(),
            StreamSettings {
                fps: 3,
                max_width: 1920,
                quality: 75,
                bitrate_kbps: codec::DEFAULT_BITRATE_KBPS,
            }
        );
        let updated = session
            .reconfigure(Some(99), Some(9_999), Some(100), Some(0))
            .unwrap();
        // JPEG is capped at 5 fps; width at 1920; bitrate at 500 kbps.
        assert_eq!(updated.fps, 5);
        assert_eq!(updated.max_width, 1920);
        assert_eq!(updated.bitrate_kbps, 500);
        assert_eq!(updated.quality, 1);
        let state = state.lock();
        assert!(!state.stopped && !state.closed, "reconfigure must stay live");
        assert_eq!(state.fps, 5);
        assert_eq!(state.max_width, 1920);
        assert_eq!(state.bitrate_kbps, 500);
        assert_eq!(state.quality, 1);
        assert!(state.force_keyframe, "geometry changes must force an IDR");
    }

    #[test]
    fn reconfigure_uses_the_h264_ceiling_and_keeps_the_generation() {
        let state = Arc::new(shared(2));
        state.lock().generation = 7;
        let session = session_over_codec(state.clone(), StreamCodec::H264);
        let updated = session
            .reconfigure(Some(120), Some(320), Some(99_000), Some(101))
            .unwrap();
        assert_eq!(updated.fps, 30);
        assert_eq!(updated.max_width, 320);
        assert_eq!(updated.bitrate_kbps, 20_000);
        assert_eq!(updated.quality, 100);
        let state = state.lock();
        assert_eq!(state.generation, 7, "reconfigure must not switch displays");
        assert!(!state.stopped && !state.closed);
        assert!(state.force_keyframe);
    }

    #[test]
    fn reconfigure_without_changes_keeps_the_current_keyframe_policy() {
        let state = Arc::new(shared(2));
        let session = session_over(state.clone());
        let updated = session.reconfigure(None, None, None, None).unwrap();
        assert_eq!(updated, session.settings());
        assert!(
            !state.lock().force_keyframe,
            "an empty reconfigure must not force an extra IDR"
        );
    }

    #[test]
    fn reconfigure_rejects_a_stopped_stream() {
        let state = Arc::new(shared(2));
        state.lock().stopped = true;
        let session = session_over(state);
        assert!(session.reconfigure(Some(10), None, None, None).is_err());
    }

    #[test]
    fn stopped_stream_settings_remain_readable() {
        // Reporting state must never panic or block after shutdown.
        let state = Arc::new(shared(1));
        let session = session_over(state);
        assert_eq!(session.settings().fps, 3);
    }

    #[test]
    fn no_change_produces_no_delta() {
        let mut differ = FrameDiffer::default();
        let image = canvas();
        let first = differ.diff("1", 1, &image, false).unwrap().unwrap();
        assert_eq!(first.header.r#type, FrameType::Key);
        assert_eq!(first.header.tiles.len(), 1);
        assert!(differ.diff("1", 2, &image, false).unwrap().is_none());
    }

    #[test]
    fn one_pixel_change_sends_only_one_tile() {
        let mut differ = FrameDiffer::default();
        let mut image = canvas();
        differ.diff("1", 1, &image, false).unwrap();
        image.put_pixel(200, 100, Rgba([255, 0, 0, 255]));
        let frame = differ.diff("1", 2, &image, false).unwrap().unwrap();
        assert_eq!(frame.header.r#type, FrameType::Tiles);
        assert_eq!(frame.header.tiles.len(), 1);
        let tile = &frame.header.tiles[0];
        assert_eq!((tile.x, tile.y, tile.w, tile.h), (128, 0, 128, 128));
        assert_eq!(
            codec::decode_frame(&codec::encode_frame(&frame).unwrap()).unwrap(),
            frame
        );
    }

    #[test]
    fn full_change_resize_switch_and_request_send_keyframes() {
        let mut differ = FrameDiffer::default();
        differ.diff("1", 1, &canvas(), false).unwrap();
        let image = RgbaImage::from_pixel(256, 256, Rgba([255, 255, 255, 255]));
        let full = differ.diff("1", 2, &image, false).unwrap().unwrap();
        assert_eq!(full.header.r#type, FrameType::Key);
        assert_eq!(full.header.tiles.len(), 1);
        for (display, force) in [("1", true), ("2", false)] {
            assert_eq!(
                differ
                    .diff(display, 3, &image, force)
                    .unwrap()
                    .unwrap()
                    .header
                    .r#type,
                FrameType::Key
            );
        }
        let resized = RgbaImage::from_pixel(129, 17, Rgba([0, 0, 0, 255]));
        assert_eq!(
            differ
                .diff("2", 4, &resized, false)
                .unwrap()
                .unwrap()
                .header
                .r#type,
            FrameType::Key
        );
    }

    #[test]
    fn edge_tiles_have_actual_remaining_dimensions() {
        let mut differ = FrameDiffer::default();
        let mut image = RgbaImage::from_pixel(129, 131, Rgba([0, 0, 0, 255]));
        differ.diff("1", 0, &image, false).unwrap();
        image.put_pixel(128, 130, Rgba([255, 0, 0, 255]));
        let frame = differ.diff("1", 1, &image, false).unwrap().unwrap();
        let t = &frame.header.tiles[0];
        assert_eq!((t.x, t.y, t.w, t.h), (128, 128, 1, 3));
        codec::encode_frame(&frame).unwrap();
    }

    #[test]
    fn overflow_discards_dependency_chain_and_reconstructs_latest_canvas() {
        for capacity in [1, 2] {
            let shared = shared(capacity);
            let mut differ = FrameDiffer::default();
            let mut image = canvas();
            let first = differ.diff("1", 0, &image, false).unwrap().unwrap();
            publish_frame(&shared, 0, first, &image, &mut differ).unwrap();
            paint(&mut image, 0, 0, [255, 0, 0, 255]);
            let delta = differ.diff("1", 1, &image, false).unwrap().unwrap();
            assert_eq!(delta.header.r#type, FrameType::Tiles);
            publish_frame(&shared, 0, delta, &image, &mut differ).unwrap();
            paint(&mut image, 128, 128, [0, 0, 255, 255]);
            let delta = differ.diff("1", 2, &image, false).unwrap().unwrap();
            publish_frame(&shared, 0, delta, &image, &mut differ).unwrap();
            let mut state = shared.lock();
            assert_eq!(state.queue.len(), 1);
            let recovered = event_frame(state.queue.pop_front().unwrap());
            assert_eq!(recovered.header.r#type, FrameType::Key);
            assert_eq!(recovered.header.seq, 2);
            let decoded = image::load_from_memory(&recovered.jpeg).unwrap().to_rgb8();
            assert!(decoded.get_pixel(64, 64)[0] > 240);
            assert!(decoded.get_pixel(192, 192)[2] > 240);
        }
    }

    #[test]
    fn stale_inflight_display_frame_is_discarded() {
        let shared = shared(1);
        shared.lock().generation = 1;
        let mut differ = FrameDiffer::default();
        let image = canvas();
        let frame = differ.diff("1", 0, &image, false).unwrap().unwrap();
        publish_frame(&shared, 0, frame, &image, &mut differ).unwrap();
        assert!(shared.lock().queue.is_empty());
    }

    #[test]
    fn h264_overflow_drops_deltas_until_an_idr() {
        let stream = shared(1);
        assert_eq!(
            publish_h264_packet(&stream, 0, true, vec![1]).unwrap(),
            H264Publish::Sent
        );
        // Queue full: the delta's baseline would be gone, so it is dropped and
        // the backlog cleared instead of forwarding later deltas.
        assert_eq!(
            publish_h264_packet(&stream, 0, false, vec![2]).unwrap(),
            H264Publish::DroppedNeedsKeyframe
        );
        assert!(stream.lock().queue.is_empty());
        // An IDR is self-contained and always recoverable, even into a full queue.
        assert_eq!(
            publish_h264_packet(&stream, 0, true, vec![3]).unwrap(),
            H264Publish::Sent
        );
        assert_eq!(
            publish_h264_packet(&stream, 0, true, vec![4]).unwrap(),
            H264Publish::Sent
        );
        // Frames from a superseded display generation are never published.
        assert_eq!(
            publish_h264_packet(&stream, 7, true, vec![5]).unwrap(),
            H264Publish::Stale
        );
    }

    #[test]
    fn h264_unchanged_frames_and_invalid_geometry_are_skipped() {
        let stream = shared(2);
        let mut state = H264State::default();
        let image = canvas();
        // A tiny canvas has no even dimensions to encode at.
        assert!(capture_h264(
            &stream,
            0,
            "1",
            0,
            &RgbaImage::from_pixel(1, 1, Rgba([0, 0, 0, 255])),
            true,
            &mut state,
            4000,
            30
        )
        .is_err());
        // Pretend a frame was already encoded and is identical: no packet.
        state.last_frame = Some((256, 256, frame_fingerprint(256, 256, &image)));
        assert!(!capture_h264(&stream, 0, "1", 0, &image, false, &mut state, 4000, 30).unwrap());
        assert!(stream.lock().queue.is_empty());
        let unchanged_fingerprint = frame_fingerprint(256, 256, &image);
        let mut changed = image.clone();
        changed.put_pixel(0, 0, Rgba([1, 2, 3, 4]));
        assert_ne!(
            unchanged_fingerprint,
            frame_fingerprint(256, 256, &changed),
            "a changed canvas must never look unchanged"
        );
        // Odd geometry is cropped, and h264::even_dimension is the single rule.
        assert_eq!(h264::even_dimension(1919), 1918);
        assert_eq!(h264::even_dimension(1080), 1080);
    }

    /// RV-005: a pending IDR absorbs further requests without bumping the
    /// generation, so in-flight captures stay publishable.
    #[test]
    fn keyframe_requests_are_coalesced_into_a_pending_idr() {
        let shared_state = Arc::new(shared(2));
        shared_state.lock().force_keyframe = true;
        let session = session_over(shared_state.clone());
        session.request_keyframe();
        session.request_keyframe();
        session.request_keyframe();
        let state = shared_state.lock();
        assert_eq!(state.generation, 0, "pending IDR must not be superseded");
        assert_eq!(state.coalesced_keyframes, 3);
    }

    /// RV-005: repeated requests inside the coalesce window do not starve the
    /// capture loop, so frames keep arriving.
    #[test]
    fn twenty_back_to_back_keyframe_requests_still_publish_frames() {
        let tick = Arc::new(AtomicU64::new(0));
        let counter = tick.clone();
        let config = StreamConfig {
            display: "1".into(),
            fps: 30,
            max_width: 128,
            queue_capacity: 4,
            ..StreamConfig::default()
        };
        let (mut session, receiver) = StreamSession::start_with_capture(config, move |_, _| {
            let n = counter.fetch_add(1, Ordering::SeqCst) as u8;
            Ok(RgbaImage::from_fn(128, 128, |x, y| {
                Rgba([x as u8, y as u8, n, 255])
            }))
        })
        .unwrap();
        // Drain the start IDR so the window is tied to a real publication.
        receiver.recv_timeout(Duration::from_secs(2)).unwrap();
        let mut received = 0;
        for _ in 0..20 {
            session.request_keyframe();
            while let Ok(_) = receiver.try_recv() {
                received += 1;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while received == 0 && Instant::now() < deadline {
            if receiver.recv_timeout(Duration::from_millis(200)).is_ok() {
                received += 1;
            }
        }
        assert!(
            received > 0,
            "20 rapid keyframe requests must not starve the stream"
        );
        session.stop();
    }

    /// RV-003: an encode failure/oversize drops the session, forces an IDR on
    /// the next tick and halves the bitrate; three failures terminate.
    #[test]
    fn encode_failure_forces_an_idr_and_steps_the_bitrate_down() {
        let mut state = H264State::default();
        state.bitrate_kbps = Some(4_000);
        recover_from_encode_failure(&mut state, 4_000).unwrap();
        assert!(state.encoder.is_none());
        assert!(state.force_keyframe);
        assert_eq!(state.bitrate_kbps, Some(2_000));
        recover_from_encode_failure(&mut state, 4_000).unwrap();
        assert_eq!(state.bitrate_kbps, Some(1_000));
        assert!(recover_from_encode_failure(&mut state, 4_000).is_err());
        assert_eq!(state.encode_failures, 3);
    }

    /// RV-003: an unchanged canvas is still re-encoded when a keyframe is forced.
    #[test]
    fn forced_keyframe_reencodes_an_unchanged_canvas() {
        let _guard = h264::lock_test_encoder();
        if !h264::available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let shared = Arc::new(shared(2));
        let mut state = H264State::default();
        let image = canvas();
        state.last_frame = Some((256, 256, frame_fingerprint(256, 256, &image)));
        assert!(capture_h264(&shared, 0, "1", 0, &image, true, &mut state, 4_000, 30).unwrap());
        let packet = match shared.lock().queue.pop_front() {
            Some(StreamEvent::Frame(packet)) => packet,
            other => panic!("expected a published frame, got {other:?}"),
        };
        assert!(codec::decode_h264_frame(&packet).unwrap().header.key);
    }

    /// Full H.264 session over synthetic frames: negotiation, IDR first, then
    /// deltas, all through the frozen wire framing. Needs no screen permission.
    #[test]
    fn h264_session_emits_idr_then_deltas() {
        let _guard = h264::lock_test_encoder();
        if !h264::available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let tick = Arc::new(AtomicU64::new(0));
        let counter = tick.clone();
        let config = StreamConfig {
            display: "1".into(),
            fps: 30,
            max_width: 256,
            quality: 80,
            queue_capacity: 4,
            codec: StreamCodec::H264,
            bitrate_kbps: 4_000,
        };
        let (mut session, receiver) = StreamSession::start_with_capture(config, move |_, _| {
            let n = counter.fetch_add(1, Ordering::SeqCst) as u32;
            Ok(RgbaImage::from_fn(256, 256, |x, y| {
                Rgba([
                    (x as u8).wrapping_add(n as u8),
                    y as u8,
                    (n & 0xff) as u8,
                    255,
                ])
            }))
        })
        .unwrap();
        assert_eq!(session.codec(), StreamCodec::H264);
        let first = match receiver.recv_timeout(Duration::from_secs(5)).unwrap() {
            StreamEvent::Frame(packet) => codec::decode_h264_frame(&packet).unwrap(),
            StreamEvent::Error(error) => panic!("unexpected stream error: {error:?}"),
        };
        assert!(first.header.key, "the first frame must be an IDR");
        assert_eq!(first.header.ps.len(), 2);
        assert_eq!(first.sps()[0] & 0x1f, 7);
        assert_eq!(first.pps()[0] & 0x1f, 8);
        assert_eq!((first.header.w, first.header.h), (256, 256));
        let mut deltas = 0;
        for _ in 0..6 {
            let frame = match receiver.recv_timeout(Duration::from_secs(5)) {
                Ok(StreamEvent::Frame(packet)) => codec::decode_h264_frame(&packet).unwrap(),
                Ok(StreamEvent::Error(error)) => panic!("unexpected stream error: {error:?}"),
                Err(error) => panic!("missing frame: {error:?}"),
            };
            if !frame.header.key {
                deltas += 1;
                assert!(frame.header.ps.is_empty());
            }
        }
        assert!(deltas > 0, "later frames must be deltas");
        session.stop();
    }

    #[test]
    fn thread_keyframe_switch_rate_limit_and_stop() {
        let starts = Arc::new(Mutex::new(Vec::new()));
        let capture_starts = starts.clone();
        let config = StreamConfig {
            display: "1".into(),
            fps: 99,
            max_width: 9999,
            ..StreamConfig::default()
        };
        let (mut session, receiver) = StreamSession::start_with_capture(config, move |_, width| {
            assert_eq!(width, 1920);
            capture_starts.lock().unwrap().push(Instant::now());
            Ok(canvas())
        })
        .unwrap();
        let first = event_frame(receiver.recv_timeout(Duration::from_secs(2)).unwrap());
        assert_eq!(first.header.r#type, FrameType::Key);
        assert!(matches!(receiver.try_recv(), Err(TryRecvError::Empty)));
        session.request_keyframe();
        let second = event_frame(receiver.recv_timeout(Duration::from_secs(2)).unwrap());
        assert_eq!(second.header.r#type, FrameType::Key);
        session.switch_display("2").unwrap();
        let switched = event_frame(receiver.recv_timeout(Duration::from_secs(2)).unwrap());
        assert_eq!(switched.header.display, "2");
        assert_eq!(switched.header.r#type, FrameType::Key);
        let starts = starts.lock().unwrap();
        for pair in starts.windows(2) {
            assert!(pair[1].duration_since(pair[0]) >= Duration::from_millis(190));
        }
        drop(starts);
        session.stop();
        assert!(matches!(
            receiver.try_recv(),
            Err(TryRecvError::Disconnected)
        ));
        assert!(session.worker.is_none());
    }

    #[test]
    fn idle_receiver_times_out_and_capture_errors_disconnect() {
        let (session, receiver) = StreamSession::start_with_capture(
            StreamConfig {
                display: "1".into(),
                ..StreamConfig::default()
            },
            |_, _| Ok(canvas()),
        )
        .unwrap();
        receiver.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(matches!(
            receiver.recv_timeout(Duration::from_millis(30)),
            Err(RecvTimeoutError::Timeout)
        ));
        drop(session);
        assert!(matches!(
            receiver.try_recv(),
            Err(TryRecvError::Disconnected)
        ));

        let (_session, receiver) = StreamSession::start_with_capture(
            StreamConfig {
                display: "1".into(),
                ..StreamConfig::default()
            },
            |_, _| Err(ScreenError::ScreenPermissionRequired),
        )
        .unwrap();
        assert!(matches!(
            receiver.recv_timeout(Duration::from_secs(2)).unwrap(),
            StreamEvent::Error(ScreenError::ScreenPermissionRequired)
        ));
        assert!(matches!(
            receiver.try_recv(),
            Err(TryRecvError::Disconnected)
        ));
    }

    #[test]
    fn drop_joins_worker_and_receiver_drop_stops_capture() {
        struct Dropped(Arc<AtomicBool>);
        impl Drop for Dropped {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let dropped = Arc::new(AtomicBool::new(false));
        let guard = Dropped(dropped.clone());
        let (session, receiver) = StreamSession::start_with_capture(
            StreamConfig {
                display: "1".into(),
                ..StreamConfig::default()
            },
            move |_, _| {
                let _ = &guard;
                Ok(canvas())
            },
        )
        .unwrap();
        receiver.recv_timeout(Duration::from_secs(2)).unwrap();
        drop(receiver);
        drop(session);
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn worker_panics_are_reported_as_terminal_errors() {
        let (_session, receiver) = StreamSession::start_with_capture(
            StreamConfig {
                display: "1".into(),
                ..StreamConfig::default()
            },
            |_, _| panic!("mock capture panic"),
        )
        .unwrap();
        assert!(matches!(
            receiver.recv_timeout(Duration::from_secs(2)).unwrap(),
            StreamEvent::Error(ScreenError::CaptureFailed(_))
        ));
        assert!(matches!(
            receiver.try_recv(),
            Err(TryRecvError::Disconnected)
        ));
    }
}
