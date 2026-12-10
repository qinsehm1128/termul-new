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
use super::h264::{self, H264Encoder, VideoCodec};
use super::sck;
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

/// Client-side reception report used by the closed-loop ABR controller.
///
/// Fields are per-interval counters from the client (roughly once per 500 ms).
/// `queue_ms`/`trend_ms` are the delay-based signals the new iOS sends only
/// after negotiating `delayAbr`; a report without them takes the legacy path.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ClientStats {
    pub acked_seq: u32,
    pub lost_frames: u32,
    pub received_frames: u32,
    pub jitter_ms: u32,
    pub rtt_ms: u32,
    /// Queuing delay estimate (one-way delay minus its recent minimum).
    pub queue_ms: Option<u32>,
    /// Delay trend: linear-regression slope over the last samples, ms per 4 frames.
    pub trend_ms: Option<i32>,
}

impl ClientStats {
    /// Loss in parts-per-thousand over this reporting interval.
    pub fn loss_permille(&self) -> u32 {
        let lost = u64::from(self.lost_frames);
        let total = lost + u64::from(self.received_frames);
        if total == 0 {
            0
        } else {
            ((lost * 1000) / total).min(1000) as u32
        }
    }
}

/// Closed-loop adaptive bitrate / frame-rate controller.
///
/// Tracks the user's configured ceiling separately from the effective values
/// the encoder actually uses, so a user `reconfigure` is never silently
/// overridden by a previous step-down:
///
/// * loss > 2%, RTT > 180 ms, or a host queue drop: multiply bitrate by 0.75
///   (floor 500 kbps); at > 8% loss while already near the floor, step FPS
///   down the 60 -> 30 -> 15 ladder.
/// * clean link (no loss, RTT < 120 ms, jitter < 40 ms): add 10% (minimum
///   300 kbps) per interval up to the ceiling and recover FPS one ladder step
///   toward the target.
#[derive(Debug, Clone)]
pub struct AbrController {
    target_bitrate_kbps: u32,
    target_fps: u32,
    min_fps: u32,
    effective_bitrate_kbps: u32,
    effective_fps: u32,
    last_loss_permille: u32,
    // -- Delay-driven path (only when the client reports queue_ms/trend_ms) --
    /// Consecutive overuse reports; a step-down needs two of them.
    overuse_reports: u32,
    /// Normal reports still required before the bitrate may ramp again.
    hold_reports: u32,
    /// Consecutive normal reports (ramp needs three).
    normal_reports: u32,
    /// Latest delay figures, surfaced for the periodic ABR log line.
    last_queue_ms: Option<u32>,
    last_trend_ms: Option<i32>,
    /// True after the last report took the delay path.
    delay_mode: bool,
    /// Last timestamp a host queue drop stepped the bitrate down, used to
    /// coalesce burst drops inside a single tick or cooldown window.
    last_drop_backoff: Option<Instant>,
}

/// Overuse: trend above this many ms (per 4 frames) is congestion.
const DELAY_TREND_OVERUSE_MS: i32 = 12;
/// Overuse: queued delay above this many ms is congestion.
const DELAY_QUEUE_OVERUSE_MS: u32 = 180;
/// Severe overload: act on a single report.
const DELAY_QUEUE_SEVERE_MS: u32 = 500;
/// Normal: trend at or below this and queue below this.
const DELAY_TREND_NORMAL_MS: i32 = 6;
const DELAY_QUEUE_NORMAL_MS: u32 = 80;
/// Excellent link queue threshold for accelerated low-bitrate recovery.
const DELAY_QUEUE_EXCELLENT_MS: u32 = 40;
/// Reports to hold after a back-off before the ramp may start.
const DELAY_HOLD_REPORTS: u32 = 1;
/// Consecutive normal reports before each ramp step.
const DELAY_RAMP_NORMAL_REPORTS: u32 = 2;
/// Bitrate ceiling below which an excellent link uses accelerated recovery.
const FAST_RECOVERY_CEILING_KBPS: u32 = 2_000;
/// Text-first weak-network threshold: step FPS down whenever bitrate drops at
/// or below this level so every remaining frame keeps enough bits for sharp text.
const FPS_PROTECT_BITRATE_KBPS: u32 = 1_800;
/// Minimum bitrate required before stepping FPS back up on recovery so a
/// low-bitrate link does not dilute per-frame text clarity too early.
const FPS_RECOVERY_MIN_BITRATE_KBPS: u32 = 1_600;
/// Cooldown window for coalescing burst host queue drops into one ABR step-down.
const QUEUE_DROP_COOLDOWN: Duration = Duration::from_millis(500);

impl AbrController {
    pub fn new(target_bitrate_kbps: u32, target_fps: u32, min_fps: u32) -> Self {
        Self::new_with_initial_bitrate(
            target_bitrate_kbps,
            target_bitrate_kbps,
            target_fps,
            min_fps,
        )
    }

    /// Creates an ABR controller whose ceiling is `target_bitrate_kbps` while
    /// starting the encoder at `initial_bitrate_kbps` (clamped into
    /// `MIN_BITRATE_KBPS..=target_bitrate_kbps`), so relayed paths can probe up
    /// from a conservative start without losing the user's configured ceiling.
    pub fn new_with_initial_bitrate(
        target_bitrate_kbps: u32,
        initial_bitrate_kbps: u32,
        target_fps: u32,
        min_fps: u32,
    ) -> Self {
        let target_bitrate_kbps =
            target_bitrate_kbps.clamp(codec::MIN_BITRATE_KBPS, codec::MAX_BITRATE_KBPS);
        let effective_bitrate_kbps =
            initial_bitrate_kbps.clamp(codec::MIN_BITRATE_KBPS, target_bitrate_kbps);
        let min_fps = min_fps.max(1).min(target_fps.max(1));
        Self {
            target_bitrate_kbps,
            target_fps: target_fps.max(1),
            min_fps,
            effective_bitrate_kbps,
            effective_fps: target_fps.max(1),
            last_loss_permille: 0,
            overuse_reports: 0,
            hold_reports: 0,
            normal_reports: 0,
            last_queue_ms: None,
            last_trend_ms: None,
            delay_mode: false,
            last_drop_backoff: None,
        }
    }

    /// Caps the current effective bitrate without changing `target_bitrate_kbps`,
    /// allowing ABR to climb back toward the ceiling once the link proves clean.
    pub fn cap_initial_bitrate(&mut self, max_bitrate_kbps: u32) {
        let cap = max_bitrate_kbps.clamp(codec::MIN_BITRATE_KBPS, self.target_bitrate_kbps);
        self.effective_bitrate_kbps = self.effective_bitrate_kbps.min(cap);
    }

    pub fn effective_bitrate_kbps(&self) -> u32 {
        self.effective_bitrate_kbps
    }

    pub fn effective_fps(&self) -> u32 {
        self.effective_fps
    }

    pub fn target_bitrate_kbps(&self) -> u32 {
        self.target_bitrate_kbps
    }

    pub fn target_fps(&self) -> u32 {
        self.target_fps
    }

    pub fn last_loss_permille(&self) -> u32 {
        self.last_loss_permille
    }

    /// `("delay"|"legacy", queue_ms, trend_ms)` of the last report, for the
    /// periodic ABR log line.
    pub fn last_report(&self) -> (&'static str, Option<u32>, Option<i32>) {
        let mode = if self.delay_mode { "delay" } else { "legacy" };
        (mode, self.last_queue_ms, self.last_trend_ms)
    }

    /// A user `reconfigure` changed the ceiling. Effective values are pulled
    /// back under the new ceiling but never reset upward for free.
    pub fn set_targets(&mut self, target_bitrate_kbps: u32, target_fps: u32) {
        let bitrate = target_bitrate_kbps.clamp(codec::MIN_BITRATE_KBPS, codec::MAX_BITRATE_KBPS);
        let fps = target_fps.max(1);
        if bitrate == self.target_bitrate_kbps && fps == self.target_fps {
            return;
        }
        // A raised ceiling lets the ramp recover; a lowered one caps now.
        self.target_bitrate_kbps = bitrate;
        self.target_fps = fps;
        self.min_fps = self.min_fps.min(fps);
        self.effective_bitrate_kbps = self.effective_bitrate_kbps.min(bitrate);
        self.effective_fps = self.effective_fps.min(fps);
        // A new ceiling is an explicit operator action: the hold-after-backoff
        // and the ramp confirmation restart from it.
        self.overuse_reports = 0;
        self.hold_reports = 0;
        self.normal_reports = 0;
        self.last_drop_backoff = None;
    }

    fn near_bitrate_floor(&self) -> bool {
        self.effective_bitrate_kbps <= codec::MIN_BITRATE_KBPS.saturating_mul(2)
    }

    fn step_bitrate_down(&mut self) {
        self.effective_bitrate_kbps = ((self.effective_bitrate_kbps as u64 * 3) / 4)
            .max(u64::from(codec::MIN_BITRATE_KBPS)) as u32;
    }

    fn step_bitrate_up(&mut self) {
        let increment = (self.effective_bitrate_kbps / 10).max(300);
        self.effective_bitrate_kbps = self
            .effective_bitrate_kbps
            .saturating_add(increment)
            .min(self.target_bitrate_kbps);
    }

    fn step_fps_down(&mut self) {
        let next = if self.effective_fps > 30 {
            30
        } else if self.effective_fps > 15 {
            15
        } else if self.effective_fps > 10 {
            10
        } else {
            self.min_fps
        };
        self.effective_fps = next.max(self.min_fps).min(self.effective_fps);
    }

    fn step_fps_up(&mut self) {
        let next = if self.effective_fps < 10 {
            10.min(self.target_fps)
        } else if self.effective_fps < 15 {
            15.min(self.target_fps)
        } else if self.effective_fps < 30 {
            30.min(self.target_fps)
        } else {
            self.target_fps
        };
        self.effective_fps = next.max(self.effective_fps);
    }

    /// Applies one client reception report.
    pub fn on_stats(&mut self, stats: ClientStats) {
        let loss = stats.loss_permille();
        self.last_loss_permille = loss;
        if stats.queue_ms.is_some() || stats.trend_ms.is_some() {
            self.on_delay_stats(stats, loss);
            return;
        }
        self.delay_mode = false;
        let congested = loss > 20 || stats.rtt_ms > 180;
        if congested {
            self.step_bitrate_down();
            if loss > 80 && self.near_bitrate_floor() {
                self.step_fps_down();
            }
            return;
        }
        let clean = loss == 0 && stats.rtt_ms < 120 && stats.jitter_ms < 40;
        if clean {
            self.step_bitrate_up();
            if self.effective_fps < self.target_fps {
                self.step_fps_up();
            }
        }
        // Mild loss / moderate RTT: hold, do not oscillate.
    }

    /// Delay-driven control (GCC-style trend + AIMD), used only when the
    /// client reports `queueMs`/`trendMs`. The trend is the primary signal; the
    /// queue estimate corroborates it because its baseline drifts up during a
    /// long queue. After any back-off the bitrate holds for `DELAY_HOLD_REPORTS`
    /// and ramps only after `DELAY_RAMP_NORMAL_REPORTS` consecutive normal
    /// reports, which prevents a slow sawtooth against that drifting baseline.
    fn on_delay_stats(&mut self, stats: ClientStats, loss: u32) {
        self.delay_mode = true;
        let queue_ms = stats.queue_ms;
        let trend_ms = stats.trend_ms;
        self.last_queue_ms = queue_ms;
        self.last_trend_ms = trend_ms;
        let severe = queue_ms.is_some_and(|queue| queue > DELAY_QUEUE_SEVERE_MS);
        let overuse = trend_ms.is_some_and(|trend| trend > DELAY_TREND_OVERUSE_MS)
            || queue_ms.is_some_and(|queue| queue > DELAY_QUEUE_OVERUSE_MS);
        // Fallback: heavy loss always costs bitrate, delay signals or not.
        let loss_backstop = loss > 100;

        if severe {
            self.effective_bitrate_kbps = ((self.effective_bitrate_kbps as u64 * 78) / 100)
                .max(u64::from(codec::MIN_BITRATE_KBPS))
                as u32;
            if self.effective_bitrate_kbps <= FPS_PROTECT_BITRATE_KBPS {
                self.step_fps_down();
            }
            self.reset_after_backoff();
            return;
        }
        if overuse || loss_backstop {
            self.overuse_reports = self.overuse_reports.saturating_add(1);
            self.normal_reports = 0;
            if self.overuse_reports >= 2 || loss_backstop {
                self.effective_bitrate_kbps = ((self.effective_bitrate_kbps as u64 * 85) / 100)
                    .max(u64::from(codec::MIN_BITRATE_KBPS))
                    as u32;
                // Text-first weak-network ladder: when bandwidth drops at or
                // below 1.8 Mbps on a 1080p+ desktop, step FPS down (30 -> 15
                // -> 10 -> 6) so each frame gets more bits for crisp text.
                if self.effective_bitrate_kbps <= FPS_PROTECT_BITRATE_KBPS {
                    self.step_fps_down();
                }
                self.reset_after_backoff();
            }
            return;
        }
        self.overuse_reports = 0;

        let normal = trend_ms.is_none_or(|trend| trend <= DELAY_TREND_NORMAL_MS)
            && queue_ms.is_some_and(|queue| queue < DELAY_QUEUE_NORMAL_MS)
            && loss < 20;
        if !normal {
            // Mild delay: hold, do not oscillate.
            self.normal_reports = 0;
            return;
        }
        if self.hold_reports > 0 {
            self.hold_reports = self.hold_reports.saturating_sub(1);
            return;
        }
        self.normal_reports = self.normal_reports.saturating_add(1);
        if self.normal_reports < DELAY_RAMP_NORMAL_REPORTS {
            return;
        }
        // Hybrid multiplicative + additive recovery:
        // - Excellent link (< 40 ms queue, 0 loss) while repairing from low
        //   bitrate (< 2 Mbps): +max(18%, 300 kbps) per report (~3-4 s from
        //   500 kbps back to 2500+ kbps).
        // - Normal relay link (< 80 ms queue, < 2% loss): +max(12%, 200 kbps)
        //   per report so a 500 kbps trough climbs past 2000 kbps within 5 s.
        let excellent = queue_ms.is_some_and(|queue| queue < DELAY_QUEUE_EXCELLENT_MS) && loss == 0;
        let current = self.effective_bitrate_kbps;
        let increment = if excellent && current < FAST_RECOVERY_CEILING_KBPS {
            ((u64::from(current) * 18) / 100).max(300) as u32
        } else {
            ((u64::from(current) * 12) / 100).max(200) as u32
        };
        self.effective_bitrate_kbps = current
            .saturating_add(increment)
            .min(self.target_bitrate_kbps);
        // Only recover FPS once bitrate can sustain crisp per-frame text
        // (or has already reached the user's configured target ceiling).
        if self.effective_fps < self.target_fps
            && (self.effective_bitrate_kbps >= FPS_RECOVERY_MIN_BITRATE_KBPS
                || self.effective_bitrate_kbps >= self.target_bitrate_kbps)
        {
            self.step_fps_up();
        }
    }

    /// After a back-off: hold for the configured number of reports and require
    /// a fresh run of normal reports before ramping.
    fn reset_after_backoff(&mut self) {
        self.overuse_reports = 0;
        self.normal_reports = 0;
        self.hold_reports = DELAY_HOLD_REPORTS;
    }

    /// The host could not push a frame (transport or internal queue full).
    ///
    /// Burst drops within `QUEUE_DROP_COOLDOWN` coalesce into at most one
    /// bitrate step-down so a momentary stall cannot repeatedly slash bitrate.
    pub fn on_queue_drop(&mut self) {
        self.on_queue_drops_at(1, Instant::now());
    }

    /// Applies `drops` host queue drops observed at `now`, coalescing any burst
    /// within a tick or `QUEUE_DROP_COOLDOWN` into at most one step-down.
    pub fn on_queue_drops_at(&mut self, drops: u32, now: Instant) -> bool {
        if drops == 0 {
            return false;
        }
        if self
            .last_drop_backoff
            .is_some_and(|at| now.saturating_duration_since(at) < QUEUE_DROP_COOLDOWN)
        {
            return false;
        }
        self.step_bitrate_down();
        if self.effective_bitrate_kbps <= FPS_PROTECT_BITRATE_KBPS {
            self.step_fps_down();
        }
        // A host-side queue drop is a backoff too: the delay path must not
        // ramp straight back up on the next report.
        self.reset_after_backoff();
        self.last_drop_backoff = Some(now);
        true
    }
}

/// Puts an unanswered keyframe / LTR refresh request back for the next tick
/// of the same stream generation. A keyframe still wins over a refresh.
fn rearm_repair(shared: &Shared, stamp: (u64, u64), force_keyframe: bool, force_ltr_refresh: bool) {
    let mut state = shared.lock();
    if !state.admits(stamp) {
        return;
    }
    state.force_keyframe |= force_keyframe;
    state.force_ltr_refresh =
        !state.force_keyframe && (state.force_ltr_refresh || force_ltr_refresh);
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
    /// Optional conservative starting bitrate cap (kbps) applied to ABR while
    /// keeping `bitrate_kbps` as the ramp-up ceiling (used on relayed paths).
    pub initial_bitrate_kbps: Option<u32>,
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
            initial_bitrate_kbps: None,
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
    paused: bool,
    visibility_epoch: u64,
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
    /// Pending cap applied to ABR's effective bitrate on the next capture tick
    /// without altering the configured `bitrate_kbps` ceiling.
    pending_bitrate_cap: Option<u32>,
    /// Latest client reception report, consumed by the capture thread's ABR
    /// controller. Only the newest report matters; older ones are stale.
    pending_stats: Option<ClientStats>,
    /// Host-side queue drops since the last ABR tick.
    queue_drops: u32,
    /// Latest client-reported loss in permille, surfaced to the transport so
    /// FEC can be toggled without a second stats path.
    loss_permille: u32,
    /// Pending LTR refresh request; consumed by the next capture tick.
    force_ltr_refresh: bool,
    /// LTR tokens issued by this session's encoder (bounded, newest last).
    ltr_issued: VecDeque<u64>,
    /// Tokens the client has acknowledged. Only tokens in `ltr_issued` are
    /// accepted; cleared on IDR publish, encoder recreate, encode failure and
    /// display switch (an IDR invalidates every earlier reference).
    ltr_acked: Vec<u64>,
    /// True once the client declared `ltr` in `start.features`.
    client_ltr: bool,
    /// True once the client declared `delayAbr` in `start.features`.
    client_delay_abr: bool,
    /// Mirrored from the live encoder session so the transport can report it
    /// without reaching into the capture thread.
    encoder_ltr_enabled: bool,
    audio_grant: Option<crate::remote::desktop::MediaConsent>,
    audio_status: AudioStatus,
    /// Audio epoch/sequence stamps for the 0x16 datagrams; bumped on every
    /// (re)start so the client flushes its jitter buffer.
    audio_epoch: u32,
    audio_seq: u32,
    /// Encoded packets waiting for the transport (bounded, newest last).
    audio_queue: VecDeque<super::audio::AudioPacket>,
    audio_dropped: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AudioStatus {
    Off,
    Pending,
    Active,
    Unavailable,
}

impl State {
    fn restart_audio(&mut self) {
        static NEXT_EPOCH: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
        self.audio_epoch = NEXT_EPOCH.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.audio_seq = 0;
        self.audio_queue.clear();
        self.audio_status = if self.audio_grant.is_some() && !self.paused {
            AudioStatus::Pending
        } else {
            AudioStatus::Off
        };
    }

    fn admits(&self, stamp: (u64, u64)) -> bool {
        !self.stopped
            && !self.paused
            && self.receiver_alive
            && (self.generation, self.visibility_epoch) == stamp
    }
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    capacity: usize,
    /// Minimum spacing between accepted keyframe requests: one frame interval,
    /// never less than 250 ms.
    keyframe_coalesce_window: Duration,
}

/// Most recent acknowledged LTR tokens kept (the encoder rotates LTRs).
const MAX_LTR_TOKENS: usize = 8;

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Declares which negotiated features the client supports. Called once at
    /// `start` with the host/client intersection.
    fn set_client_features(&self, ltr: bool, delay_abr: bool) {
        let mut state = self.lock();
        state.client_ltr = ltr;
        state.client_delay_abr = delay_abr;
    }

    /// Records a token the encoder attached to a published frame.
    fn note_ltr_issued(&self, token: u64) {
        let mut state = self.lock();
        if state.ltr_issued.back() == Some(&token) {
            return;
        }
        state.ltr_issued.push_back(token);
        while state.ltr_issued.len() > MAX_LTR_TOKENS {
            let dropped = state.ltr_issued.pop_front();
            if let Some(dropped) = dropped {
                state.ltr_acked.retain(|acked| *acked != dropped);
            }
        }
    }

    /// Applies client acknowledgements: only tokens this session issued are
    /// accepted. Returns the number of newly acknowledged tokens.
    fn acknowledge_ltr(&self, tokens: &[u64]) -> usize {
        let mut state = self.lock();
        let before = state.ltr_acked.len();
        for token in tokens {
            if state.ltr_issued.contains(token) && !state.ltr_acked.contains(token) {
                state.ltr_acked.push(*token);
            }
        }
        // Bound the set by the issued list (which is itself bounded).
        let inner = &mut *state;
        let issued = &inner.ltr_issued;
        inner.ltr_acked.retain(|token| issued.contains(token));
        let added = state.ltr_acked.len().saturating_sub(before);
        if added > 0 {
            log::info!(
                "operation=desktop_ltr_ack added={added} acked={}",
                state.ltr_acked.len()
            );
        }
        added
    }

    /// Clears all LTR bookkeeping: an IDR, encoder recreate, encode failure or
    /// display switch makes every earlier reference unusable.
    fn clear_ltr(&self, reason: &str) {
        let mut state = self.lock();
        let cleared = state.ltr_acked.len();
        state.ltr_issued.clear();
        state.ltr_acked.clear();
        if cleared > 0 {
            log::info!("operation=desktop_ltr_cleared reason={reason} tokens={cleared}");
        }
    }

    /// Cumulative acknowledged set to attach to the next encoded frame.
    fn acked_ltr_tokens(&self) -> Vec<u64> {
        self.lock().ltr_acked.clone()
    }

    /// True when the client declared `ltr` and at least one issued token has
    /// been acknowledged, i.e. a refresh can actually be encoded as a P frame.
    fn ltr_refresh_available(&self) -> bool {
        let state = self.lock();
        state.client_ltr && !state.ltr_acked.is_empty()
    }

    /// Whether `stats` may carry the delay fields (client declared `delayAbr`).
    fn client_delay_abr(&self) -> bool {
        self.lock().client_delay_abr
    }

    /// Records a client reception report for the next ABR tick.
    fn report_stats(&self, stats: ClientStats) -> u32 {
        let loss = stats.loss_permille();
        let mut state = self.lock();
        state.pending_stats = Some(stats);
        state.loss_permille = loss;
        loss
    }

    /// Records a host queue drop (transport backpressure) for ABR and loss.
    fn note_queue_drop(&self) {
        let mut state = self.lock();
        state.queue_drops = state.queue_drops.saturating_add(1);
        // A dropped frame the client never sees is real loss even before its
        // next report arrives.
        state.loss_permille = state.loss_permille.max(20);
    }

    /// Drains ABR inputs for one capture tick.
    fn take_abr_inputs(&self) -> (Option<ClientStats>, u32) {
        let mut state = self.lock();
        (
            state.pending_stats.take(),
            std::mem::take(&mut state.queue_drops),
        )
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

    /// Drains encoded audio for one transport tick.
    fn take_audio(&self) -> Vec<super::audio::AudioPacket> {
        let mut state = self.lock();
        if state
            .audio_grant
            .as_ref()
            .is_some_and(|grant| grant.is_current())
        {
            state.audio_queue.drain(..).collect()
        } else {
            state.audio_queue.clear();
            Vec::new()
        }
    }

    /// Stamps one raw packet from the capture with the stream's epoch/seq and
    /// queues it for the transport. Oldest packets are dropped on overflow;
    /// the client conceals the gap through `seq` with PLC.
    fn stamp_audio(&self, epoch: u32, sample_time: u64, discontinuity: bool, opus: Vec<u8>) {
        if opus.is_empty() || opus.len() > se_transport::MAX_DESKTOP_OPUS_BYTES {
            return;
        }
        let mut state = self.lock();
        if state.stopped
            || state.closed
            || state.paused
            || !state.receiver_alive
            || state.audio_epoch != epoch
            || state.audio_status != AudioStatus::Active
            || !state
                .audio_grant
                .as_ref()
                .is_some_and(|grant| grant.is_current())
        {
            return;
        }
        let seq = state.audio_seq;
        state.audio_seq = state.audio_seq.wrapping_add(1);
        let packet = super::audio::AudioPacket {
            epoch: state.audio_epoch,
            seq,
            sample_time,
            // seq 0 of an epoch always flags: the stream just (re)started.
            discontinuity: discontinuity || seq == 0,
            opus,
        };
        while state.audio_queue.len() >= super::audio::MAX_QUEUED_PACKETS {
            state.audio_queue.pop_front();
            state.audio_dropped = state.audio_dropped.saturating_add(1);
        }
        state.audio_queue.push_back(packet);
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

    /// Drains encoded Opus packets queued since the last call. The transport
    /// sends each as one 0x16 datagram; audio never rides the reliable stream.
    pub fn take_audio(&self) -> Vec<super::audio::AudioPacket> {
        self.shared.take_audio()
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

/// Where captured pixels come from.
enum CaptureSource {
    /// Test hook or `xcap` fallback (`RgbaImage`, CPU-resized).
    Rgba(Box<dyn FnMut(&str, u32) -> Result<RgbaImage, ScreenError> + Send + 'static>),
    /// Native macOS ScreenCaptureKit: hardware-scaled BGRA `CVPixelBuffer`s.
    #[cfg(target_os = "macos")]
    Sck(SckSource),
}

#[cfg(target_os = "macos")]
struct SckSource {
    capture: Option<sck::SckCapture>,
    /// Whether the open capture was created with system audio.
    audio: bool,
}

#[cfg(target_os = "macos")]
impl SckSource {
    /// Opens a stream for `display`, scaling in hardware to `max_width`.
    fn open(display: &str, max_width: u32, audio: bool) -> Result<Self, ScreenError> {
        let display_id = sck::parse_display_id(display).ok_or(ScreenError::DisplayNotFound)?;
        let (pixel_width, pixel_height) = super::display_pixel_size(display)?;
        let (width, height) = sck::target_size(pixel_width, pixel_height, max_width)
            .ok_or_else(|| capture_error("invalid ScreenCaptureKit target size"))?;
        // Configure at the maximum capture rate: ABR throttles consumption, so
        // FPS step-downs never need to recreate the stream (and never stall it).
        let capture =
            sck::SckCapture::new_with_audio(display_id, width, height, codec::MAX_FPS_H264, audio)?;
        Ok(Self {
            capture: Some(capture),
            audio,
        })
    }

    /// Drains encoded Opus packets from the open capture into the stream's
    /// audio queue. Called from the capture thread every tick; a static desktop
    /// still ticks at the capture rate so packets never wait longer than a frame.
    fn drain_audio(&mut self, shared: &Shared, epoch: u32) {
        let Some(capture) = self.capture.as_mut().filter(|_| self.audio) else {
            return;
        };
        // Non-blocking: anything already encoded is taken; the capture thread
        // returns to frames immediately.
        while let sck::AudioPoll::Packet(packet) = capture.next_audio(Duration::ZERO) {
            shared.stamp_audio(epoch, packet.sample_time, packet.discontinuity, packet.opus);
        }
    }
}

/// Owns the dedicated capture thread; dropping it always signals and joins.
/// An OS capture already in progress must return before the join can finish.
pub struct StreamSession {
    shared: Arc<Shared>,
    worker: Option<JoinHandle<()>>,
    /// Codec negotiated at start; reported by `meta` so clients never guess.
    codec: StreamCodec,
    /// True only when the native ScreenCaptureKit path is capturing with
    /// `showsCursor = false`; false for the `xcap` fallback.
    cursor_hidden: bool,
}

impl StreamSession {
    pub fn start(config: StreamConfig) -> Result<(Self, StreamReceiver), ScreenError> {
        if !supported() {
            return Err(ScreenError::Unsupported);
        }
        Self::start_inner(config, None)
    }

    pub(crate) fn start_with_capture<F>(
        config: StreamConfig,
        capture: F,
    ) -> Result<(Self, StreamReceiver), ScreenError>
    where
        F: FnMut(&str, u32) -> Result<RgbaImage, ScreenError> + Send + 'static,
    {
        Self::start_inner(config, Some(Box::new(capture)))
    }

    fn start_inner(
        mut config: StreamConfig,
        test_capture: Option<
            Box<dyn FnMut(&str, u32) -> Result<RgbaImage, ScreenError> + Send + 'static>,
        >,
    ) -> Result<(Self, StreamReceiver), ScreenError> {
        if config.display.trim().is_empty() || config.display.len() > 256 {
            return Err(ScreenError::DisplayNotFound);
        }
        // Hardware video codecs are only advertised when a VideoToolbox session
        // can actually be created; a request on Windows/Linux or a broken host
        // falls back to JPEG.
        let requested_codec = config.codec;
        config.codec = match requested_codec {
            StreamCodec::H264 if !h264::available() => {
                log::warn!("desktop_h264_fallback requested=h264 codec=jpeg reason=unavailable");
                StreamCodec::Jpeg
            }
            StreamCodec::Hevc if !h264::available_hevc() => {
                log::warn!("desktop_hevc_fallback requested=hevc codec=jpeg reason=unavailable");
                StreamCodec::Jpeg
            }
            codec => codec,
        };
        config.fps = codec::clamp_fps(config.codec, Some(config.fps));
        config.bitrate_kbps = codec::clamp_bitrate_kbps(Some(config.bitrate_kbps));
        config.initial_bitrate_kbps = config
            .initial_bitrate_kbps
            .map(|kbps| codec::clamp_bitrate_kbps(Some(kbps)).min(config.bitrate_kbps));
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
        // Prefer the zero-copy native path for video codecs; any start failure
        // falls back to `xcap` and reports `cursorHidden: false`.
        let (source, cursor_hidden) = if let Some(capture) = test_capture {
            (CaptureSource::Rgba(capture), false)
        } else {
            #[cfg(target_os = "macos")]
            {
                if effective_codec.is_video() && sck::available() {
                    match SckSource::open(&config.display, config.max_width, false) {
                        Ok(source) => (CaptureSource::Sck(source), true),
                        Err(error) => {
                            log::warn!(
                                "operation=desktop_sck_fallback stable_code={}",
                                error.code()
                            );
                            (CaptureSource::Rgba(Box::new(capture_raw)), false)
                        }
                    }
                } else {
                    (CaptureSource::Rgba(Box::new(capture_raw)), false)
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                (CaptureSource::Rgba(Box::new(capture_raw)), false)
            }
        };
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                queue: VecDeque::new(),
                display: config.display.clone(),
                generation: 0,
                force_keyframe: true,
                paused: false,
                visibility_epoch: 0,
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
                pending_bitrate_cap: None,
                pending_stats: None,
                queue_drops: 0,
                loss_permille: 0,
                force_ltr_refresh: false,
                ltr_issued: VecDeque::new(),
                ltr_acked: Vec::new(),
                client_ltr: false,
                client_delay_abr: false,
                encoder_ltr_enabled: false,
                audio_grant: None,
                audio_status: AudioStatus::Off,
                audio_epoch: 0,
                audio_seq: 0,
                audio_queue: VecDeque::new(),
                audio_dropped: 0,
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
                    capture_loop(&thread_shared, &config, source);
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
                cursor_hidden,
            },
            StreamReceiver { shared },
        ))
    }

    /// Codec actually negotiated for this session (JPEG after any fallback).
    pub fn codec(&self) -> StreamCodec {
        self.codec
    }

    /// True when the native ScreenCaptureKit path hides the OS cursor.
    pub fn cursor_hidden(&self) -> bool {
        self.cursor_hidden
    }

    /// Feeds one client reception report to the ABR controller. Returns the
    /// report's loss in permille for the transport's FEC hook. The delay
    /// fields are honored only when the client negotiated `delayAbr`.
    pub fn report_stats(&self, stats: ClientStats) -> u32 {
        let stats = if self.shared.client_delay_abr() {
            stats
        } else {
            ClientStats {
                queue_ms: None,
                trend_ms: None,
                ..stats
            }
        };
        self.shared.report_stats(stats)
    }

    /// Declares the negotiated feature set (host ∩ client) for this session.
    pub fn set_client_features(&self, ltr: bool, delay_abr: bool) {
        self.shared.set_client_features(ltr, delay_abr);
    }

    /// Applies client LTR acknowledgements. Only tokens this session issued
    /// are accepted; returns how many were newly acknowledged.
    pub fn acknowledge_ltr(&self, tokens: &[u64]) -> usize {
        self.shared.acknowledge_ltr(tokens)
    }

    /// True when the client negotiated `delayAbr` (stats may carry delay fields).
    pub fn client_delay_abr(&self) -> bool {
        self.shared.client_delay_abr()
    }

    /// True when the live encoder session has LTR enabled.
    pub fn ltr_enabled(&self) -> bool {
        self.shared.lock().encoder_ltr_enabled
    }

    /// Latest client-reported loss in permille (0 when unknown/clean).
    pub fn loss_permille(&self) -> u32 {
        self.shared.lock().loss_permille
    }

    /// Records a host-side queue drop (transport backpressure) for ABR.
    pub fn note_host_queue_drop(&self) {
        self.shared.note_queue_drop();
    }

    /// Caps ABR's effective bitrate on the next capture tick without lowering
    /// the configured target ceiling (e.g. after a relayed `reconfigure`).
    pub fn cap_effective_bitrate(&self, max_bitrate_kbps: u32) {
        let mut state = self.shared.lock();
        let cap = codec::clamp_bitrate_kbps(Some(max_bitrate_kbps)).min(state.bitrate_kbps);
        state.pending_bitrate_cap = Some(
            state
                .pending_bitrate_cap
                .map_or(cap, |existing| existing.min(cap)),
        );
        drop(state);
        self.shared.changed.notify_all();
    }

    pub fn request_keyframe(&self) {
        self.request_keyframe_inner(false);
    }

    /// Host-side drop of the IDR itself: the replacement must not wait behind
    /// the coalesce window (RV-008).
    pub fn request_keyframe_now(&self) {
        self.request_keyframe_inner(true);
    }

    fn request_keyframe_inner(&self, bypass_coalesce: bool) {
        let now = Instant::now();
        let mut state = self.shared.lock();
        // A keyframe request always supersedes a pending refresh (IDR wins) and
        // invalidates every LTR: the IDR resets the client's reference buffer.
        let had_refresh = std::mem::take(&mut state.force_ltr_refresh);
        if !state.force_keyframe && !state.ltr_acked.is_empty() {
            log::info!(
                "operation=desktop_ltr_cleared reason=keyframe tokens={}",
                state.ltr_acked.len()
            );
        }
        state.ltr_acked.clear();
        state.ltr_issued.clear();
        // Coalesce: an IDR is already pending (start/switch/overflow), or one
        // was sent inside the coalesce window (>= 250 ms, one per frame
        // interval). Bumping the generation here would make every in-flight
        // capture stale and starve the canvas.
        let pending = state.force_keyframe;
        // A refresh this request just cancelled must become an IDR now, never
        // be coalesced away (that would leave the client with no repair).
        let bypass_coalesce = bypass_coalesce || had_refresh;
        let recently_sent = !bypass_coalesce
            && state.last_keyframe_sent.is_some_and(|sent| {
                now.saturating_duration_since(sent) < self.shared.keyframe_coalesce_window
            });
        let recently_requested = !bypass_coalesce
            && state.last_keyframe_request.is_some_and(|request| {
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

    /// Client `recover`: asks for an LTR refresh frame. Shares the keyframe
    /// coalesce window. Falls back to a full keyframe when the client did not
    /// negotiate `ltr` or no issued token has been acknowledged yet. An IDR
    /// pending on the same tick wins and clears the acknowledged set.
    /// `bypass_coalesce` is for the host-side drop of the very key/recovery
    /// frame that should have repaired the picture (RV-008).
    pub fn request_recovery(&self) {
        self.request_recovery_inner(false);
    }

    pub fn request_recovery_now(&self) {
        self.request_recovery_inner(true);
    }

    fn request_recovery_inner(&self, bypass_coalesce: bool) {
        if !self.shared.ltr_refresh_available() {
            self.request_keyframe_inner(bypass_coalesce);
            return;
        }
        let now = Instant::now();
        let mut state = self.shared.lock();
        let pending = state.force_keyframe || state.force_ltr_refresh;
        let recently_sent = !bypass_coalesce
            && state.last_keyframe_sent.is_some_and(|sent| {
                now.saturating_duration_since(sent) < self.shared.keyframe_coalesce_window
            });
        let recently_requested = !bypass_coalesce
            && state.last_keyframe_request.is_some_and(|request| {
                now.saturating_duration_since(request) < Duration::from_millis(250)
            });
        if pending || recently_sent || recently_requested {
            state.coalesced_keyframes = state.coalesced_keyframes.wrapping_add(1);
            let coalesced = state.coalesced_keyframes;
            drop(state);
            if coalesced == 1 || coalesced % 30 == 0 {
                log::info!("operation=desktop_recovery_coalesced count={coalesced}");
            }
            return;
        }
        state.force_ltr_refresh = true;
        state.last_keyframe_request = Some(now);
        state.queue.clear();
        log::info!(
            "operation=desktop_recovery_requested acked={}",
            state.ltr_acked.len()
        );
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
        if state.audio_grant.is_some() {
            state.restart_audio();
        }
        state.generation = state.generation.wrapping_add(1);
        state.force_keyframe = true;
        state.force_ltr_refresh = false;
        // The new display starts with an IDR: every earlier reference is gone.
        state.ltr_issued.clear();
        state.ltr_acked.clear();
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
            state.force_ltr_refresh = false;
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

    /// Pause the producer without dropping the session or changing generation.
    /// Audio stops with the picture (hide, lock, sleep) and resumes on a new
    /// epoch so the client flushes its jitter buffer.
    pub(crate) fn set_paused(&self, paused: bool) {
        let mut state = self.shared.lock();
        if state.paused == paused {
            return;
        }
        state.paused = paused;
        state.visibility_epoch = state.visibility_epoch.wrapping_add(1);
        state.ltr_issued.clear();
        state.ltr_acked.clear();
        state
            .queue
            .retain(|event| matches!(event, StreamEvent::Error(_)));
        state.force_keyframe = true;
        state.force_ltr_refresh = false;
        state.pending_stats = None;
        if state.audio_grant.is_some() {
            state.restart_audio();
        }
        self.shared.changed.notify_all();
    }

    /// A grant is an operator-consent generation, not just a requested flag.
    pub(crate) fn set_audio_grant(&self, grant: Option<crate::remote::desktop::MediaConsent>) {
        let mut state = self.shared.lock();
        if state.stopped || state.closed {
            return;
        }
        state.audio_grant = grant;
        state.restart_audio();
        self.shared.changed.notify_all();
    }

    pub(crate) fn audio_status(&self) -> (u32, AudioStatus) {
        let state = self.shared.lock();
        (state.audio_epoch, state.audio_status)
    }

    pub fn stop(&mut self) {
        {
            let mut state = self.shared.lock();
            state.stopped = true;
            state.queue.clear();
            state.loss_permille = 0;
            state.pending_stats = None;
            state.queue_drops = 0;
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

/// A captured frame, either CPU RGBA (`xcap`/tests) or a hardware-retained
/// ScreenCaptureKit `CVPixelBuffer`. Never converted between the two.
enum CapturedFrame {
    Rgba(RgbaImage),
    #[cfg(target_os = "macos")]
    Pixel(sck::CapturedBuffer),
}

impl CaptureSource {
    fn suspend(&mut self) {
        #[cfg(target_os = "macos")]
        if let Self::Sck(source) = self {
            source.capture = None;
        }
    }

    fn acquire(
        &mut self,
        display: &str,
        max_width: u32,
        audio: bool,
    ) -> Result<Option<CapturedFrame>, ScreenError> {
        match self {
            Self::Rgba(capture) => Ok(Some(CapturedFrame::Rgba(capture(display, max_width)?))),
            #[cfg(target_os = "macos")]
            Self::Sck(source) => {
                // The audio-enabled source was already admitted above.
                if !audio {
                    source.ensure(display, max_width, false, None)?;
                }
                // ScreenCaptureKit only emits on content changes; a short wait
                // catches the frame for this tick without busy-spinning.
                match source
                    .capture
                    .as_mut()
                    .expect("SCK source opened by ensure")
                    .next_frame(Duration::from_millis(8))
                {
                    sck::Poll::Frame(buffer) => Ok(Some(CapturedFrame::Pixel(buffer))),
                    sck::Poll::Timeout | sck::Poll::Reset => Ok(None),
                }
            }
        }
    }

    /// An audio-open failure leaves (or reopens) a video-only source.
    fn ensure_audio(
        &mut self,
        display: &str,
        max_width: u32,
        grant: &crate::remote::desktop::MediaConsent,
    ) -> bool {
        match self {
            Self::Rgba(_) => {
                let _ = (display, max_width, grant);
                false
            }
            #[cfg(target_os = "macos")]
            Self::Sck(source) => {
                source.ensure(display, max_width, true, Some(grant)).is_ok()
                    && source
                        .capture
                        .as_ref()
                        .is_some_and(|capture| capture.captures_audio())
            }
        }
    }

    /// Drains audio packets that SCK already encoded (SCK source only).
    fn drain_audio(&mut self, shared: &Shared, epoch: u32) {
        #[cfg(target_os = "macos")]
        if let Self::Sck(source) = self {
            source.drain_audio(shared, epoch);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (self, shared, epoch);
    }
}

#[cfg(target_os = "macos")]
impl SckSource {
    /// Rebinds to a different display, capture width or audio mode. FPS is
    /// deliberately not part of the identity: SCK runs at the ceiling and ABR
    /// throttles.
    fn ensure(
        &mut self,
        display: &str,
        max_width: u32,
        audio: bool,
        grant: Option<&crate::remote::desktop::MediaConsent>,
    ) -> Result<(), ScreenError> {
        // Stop the old audio source before any potentially blocking setup.
        if self.audio && !audio {
            self.capture = None;
        }
        let display_id = sck::parse_display_id(display).ok_or(ScreenError::DisplayNotFound)?;
        let (pixel_width, pixel_height) = super::display_pixel_size(display)?;
        let (width, height) = sck::target_size(pixel_width, pixel_height, max_width)
            .ok_or_else(|| capture_error("invalid ScreenCaptureKit target size"))?;
        if self.capture.as_ref().is_some_and(|capture| {
            capture.display_id() == display_id
                && capture.dimensions() == (width, height)
                && self.audio == audio
        }) {
            return Ok(());
        }
        self.capture = None;
        if grant.is_some_and(|g| !g.is_current()) {
            return Err(capture_error("audio consent revoked"));
        }
        let admit = || grant.is_none_or(|grant| grant.is_current());
        self.capture = Some(sck::SckCapture::new_with_audio_admission(
            display_id,
            width,
            height,
            codec::MAX_FPS_H264,
            audio,
            &admit,
        )?);
        self.audio = audio;
        Ok(())
    }
}

fn capture_loop(shared: &Shared, config: &StreamConfig, mut source: CaptureSource) {
    let mut next_capture = Instant::now();
    let mut differ = FrameDiffer::new(config.quality);
    let mut video_state = H264State::default();
    // Allow video streams to step down to 6 fps under weak 5G/relay links so
    // per-frame bit budget stays high enough to read dense terminal text.
    let min_fps = match config.codec {
        StreamCodec::H264 | StreamCodec::Hevc => 6.min(config.fps.max(1)),
        StreamCodec::Jpeg => codec::clamp_fps(config.codec, Some(0)).min(15),
    };
    let initial_bitrate = config.initial_bitrate_kbps.unwrap_or(config.bitrate_kbps);
    let mut abr = AbrController::new_with_initial_bitrate(
        config.bitrate_kbps,
        initial_bitrate,
        config.fps,
        min_fps,
    );
    let mut seq = 0u64;
    // Boundaries only: start/stop/errors at info, aggregate stats at debug and
    // never more than once per 30 s. A per-tick info line would be 30 lines/s.
    let mut ticks = 0u64;
    let mut published = 0u64;
    let mut errors = 0u64;
    let mut last_stats = Instant::now();
    let mut last_abr_log = Instant::now();
    let mut source_visibility_epoch = 0;
    let mut source_audio_epoch = None;
    log::info!(
        "operation=desktop_capture_start codec={} fps={} max_width={}",
        config.codec.as_str(),
        config.fps,
        config.max_width
    );
    loop {
        let (
            display,
            stamp,
            force_keyframe,
            force_ltr_refresh,
            fps,
            max_width,
            quality,
            bitrate_kbps,
            pending_bitrate_cap,
        ) = {
            let mut state = shared.lock();
            loop {
                if state.stopped || !state.receiver_alive {
                    log::info!(
                        "operation=desktop_capture_stop ticks={ticks} frames={published} errors={errors}"
                    );
                    return;
                }
                if state.paused {
                    // Closing the native capture can block. Never hold the
                    // queue/state lock across that call.
                    drop(state);
                    source.suspend();
                    state = shared
                        .changed
                        .wait_while(shared.lock(), |state| {
                            state.paused && !state.stopped && state.receiver_alive
                        })
                        .unwrap_or_else(|e| e.into_inner());
                    next_capture = Instant::now();
                    continue;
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
                (state.generation, state.visibility_epoch),
                std::mem::take(&mut state.force_keyframe),
                std::mem::take(&mut state.force_ltr_refresh),
                state.fps,
                state.max_width,
                state.quality,
                state.bitrate_kbps,
                state.pending_bitrate_cap.take(),
            )
        };
        // Closed-loop ABR: a user reconfigure moves the ceiling; client stats
        // and host queue drops move the effective values below it.
        abr.set_targets(bitrate_kbps, fps);
        if let Some(cap) = pending_bitrate_cap {
            abr.cap_initial_bitrate(cap);
        }
        // A hide/show during native work still retires the old SCK source,
        // including its retained frames. A fresh encoder starts with an IDR.
        if source_visibility_epoch != stamp.1 {
            source.suspend();
            video_state = H264State::default();
            differ.reset();
            source_visibility_epoch = stamp.1;
        }
        let (audio_epoch, grant, audio_status) = {
            let mut state = shared.lock();
            if !state.admits(stamp) {
                continue;
            }
            if state.audio_grant.as_ref().is_some_and(|g| !g.is_current()) {
                state.audio_grant = None;
                state.restart_audio();
            }
            (
                state.audio_epoch,
                state.audio_grant.clone(),
                state.audio_status,
            )
        };
        let (stats, drops) = shared.take_abr_inputs();
        if let Some(stats) = stats {
            abr.on_stats(stats);
        }
        if drops > 0 {
            abr.on_queue_drops_at(drops, Instant::now());
        }
        let effective_bitrate_kbps = abr.effective_bitrate_kbps();
        let effective_fps = abr.effective_fps();
        // Count from capture start: even a flood of switch/keyframe requests
        // cannot exceed the currently configured capture rate.
        next_capture =
            Instant::now() + Duration::from_secs_f64(1.0 / f64::from(effective_fps.max(1)));
        let capture_started = Instant::now();
        let result: Result<bool, ScreenError> = (|| {
            let mut audio = grant.as_ref().is_some_and(|g| g.is_current())
                && audio_status != AudioStatus::Unavailable;
            if audio {
                if source_audio_epoch.is_some_and(|previous| previous != audio_epoch) {
                    source.suspend();
                }
                let ready = source.ensure_audio(&display, max_width, grant.as_ref().unwrap());
                let mut state = shared.lock();
                let admitted = state.admits(stamp)
                    && state.audio_epoch == audio_epoch
                    && grant.as_ref().is_some_and(|g| g.is_current());
                if admitted {
                    state.audio_status = if ready {
                        AudioStatus::Active
                    } else {
                        AudioStatus::Unavailable
                    };
                }
                drop(state);
                if !admitted {
                    source.suspend();
                    return Ok(false);
                }
                audio = ready;
                if audio {
                    source.drain_audio(shared, audio_epoch);
                }
            }
            source_audio_epoch = audio.then_some(audio_epoch);
            let acquired = source.acquire(&display, max_width, audio)?;
            let mut is_still_refine = false;
            let frame = match acquired {
                Some(frame) => frame,
                None => {
                    // Static desktop: if the last frame was encoded at a low
                    // bitrate during motion, send ONE high-bitrate refinement
                    // P-frame once the screen has settled for 400 ms so dense
                    // terminal/code text snaps into sharp focus.
                    if matches!(config.codec, StreamCodec::H264 | StreamCodec::Hevc)
                        && !force_keyframe
                        && !force_ltr_refresh
                        && should_refine_still(
                            video_state.last_motion_at,
                            video_state.last_encoded_bitrate_kbps,
                            video_state.still_refined,
                            Instant::now(),
                        )
                    {
                        if let Some(settled) = video_state.still_frame.take() {
                            is_still_refine = true;
                            settled
                        } else {
                            return Ok(false);
                        }
                    } else {
                        return Ok(false);
                    }
                }
            };
            if !shared.lock().admits(stamp) {
                return Ok(false);
            }
            let did_publish = match config.codec {
                StreamCodec::H264 | StreamCodec::Hevc => {
                    let codec = VideoCodec::from_stream(config.codec)
                        .ok_or_else(|| capture_error("invalid video codec"))?;
                    let encode_bitrate = if is_still_refine {
                        video_state.last_frame = None;
                        bitrate_kbps.max(STILL_REFINE_BOOST_KBPS)
                    } else {
                        effective_bitrate_kbps
                    };
                    let now = Instant::now();
                    let mut encode_force_keyframe = force_keyframe;
                    let mut encode_force_ltr_refresh = force_ltr_refresh;
                    let mut clarity_refresh_trough = None;
                    if is_still_refine {
                        if video_state.last_encoded_bitrate_kbps
                            < STILL_REFINE_KEYFRAME_THRESHOLD_KBPS
                            && !encode_force_keyframe
                            && !encode_force_ltr_refresh
                        {
                            if shared.ltr_refresh_available() {
                                encode_force_ltr_refresh = true;
                            } else {
                                encode_force_keyframe = true;
                            }
                        }
                    } else if should_trigger_clarity_refresh(
                        video_state.degraded_trough_kbps,
                        encode_bitrate,
                        video_state.last_clarity_refresh,
                        now,
                    ) {
                        clarity_refresh_trough = video_state.degraded_trough_kbps;
                        if !encode_force_keyframe && !encode_force_ltr_refresh {
                            if shared.ltr_refresh_available() {
                                encode_force_ltr_refresh = true;
                            } else {
                                encode_force_keyframe = true;
                            }
                        }
                    }
                    let input = match &frame {
                        CapturedFrame::Rgba(image) => FrameInput::Rgba(image),
                        #[cfg(target_os = "macos")]
                        CapturedFrame::Pixel(buffer) => FrameInput::Pixel(buffer),
                    };
                    let published_now = capture_video(
                        shared,
                        stamp,
                        &display,
                        seq,
                        input,
                        encode_force_keyframe,
                        encode_force_ltr_refresh,
                        &mut video_state,
                        encode_bitrate,
                        effective_fps,
                        codec,
                    )?;
                    if published_now {
                        if is_still_refine {
                            let from_kbps = video_state.last_encoded_bitrate_kbps;
                            log::info!(
                                "operation=desktop_still_refine seq={seq} from_kbps={from_kbps} boost_kbps={encode_bitrate} keyframe={encode_force_keyframe} ltr_refresh={encode_force_ltr_refresh}"
                            );
                            video_state.still_refined = true;
                            video_state.last_encoded_bitrate_kbps = encode_bitrate;
                            if encode_force_keyframe || encode_force_ltr_refresh {
                                video_state.degraded_trough_kbps = None;
                                video_state.last_clarity_refresh = Some(now);
                            }
                        } else {
                            if let Some(trough) = clarity_refresh_trough {
                                log::info!(
                                    "operation=desktop_clarity_refresh trough_kbps={trough} recovered_kbps={encode_bitrate} keyframe={encode_force_keyframe} ltr_refresh={encode_force_ltr_refresh}"
                                );
                                video_state.degraded_trough_kbps = None;
                                video_state.last_clarity_refresh = Some(now);
                            } else if encode_bitrate < CLARITY_TROUGH_THRESHOLD_KBPS {
                                video_state.degraded_trough_kbps = Some(
                                    video_state
                                        .degraded_trough_kbps
                                        .map_or(encode_bitrate, |prev| prev.min(encode_bitrate)),
                                );
                            }
                            video_state.last_motion_at = Some(now);
                            video_state.last_encoded_bitrate_kbps = encode_bitrate;
                            video_state.still_refined = false;
                            // Retain the settled frame only when encoded below
                            // the clarity threshold so high-bitrate streams
                            // hold zero extra buffers.
                            video_state.still_frame =
                                (encode_bitrate < STILL_REFINE_TRIGGER_KBPS).then_some(frame);
                        }
                    }
                    published_now
                }
                StreamCodec::Jpeg => match &frame {
                    CapturedFrame::Rgba(image) => {
                        differ.set_quality(quality);
                        match differ.diff(&display, seq, image, force_keyframe)? {
                            Some(jpeg) => {
                                publish_frame(shared, stamp, jpeg, image, &mut differ)?;
                                true
                            }
                            None => false,
                        }
                    }
                    // JPEG only ever runs over the `xcap` path.
                    #[cfg(target_os = "macos")]
                    CapturedFrame::Pixel(_) => false,
                },
            };
            if did_publish {
                seq = seq
                    .checked_add(1)
                    .ok_or_else(|| capture_error("frame sequence exhausted"))?;
            }
            Ok(did_publish)
        })();
        // A repair request taken this tick but not answered (static desktop: no
        // new SCK sample, the encoder dropped the frame, or the publish went
        // stale) is re-armed for the next picture instead of being lost.
        if matches!(&result, Ok(false)) && (force_keyframe || force_ltr_refresh) {
            rearm_repair(shared, stamp, force_keyframe, force_ltr_refresh);
        }
        ticks = ticks.saturating_add(1);
        if last_abr_log.elapsed() >= Duration::from_secs(10) {
            let (mode, queue_ms, trend_ms) = abr.last_report();
            log::info!(
                "desktop_abr mode={mode} bitrate={} fps={} queue_ms={} trend_ms={} loss={}",
                abr.effective_bitrate_kbps(),
                abr.effective_fps(),
                queue_ms.map_or(-1, |queue| queue as i64),
                trend_ms.unwrap_or(0),
                abr.last_loss_permille()
            );
            last_abr_log = Instant::now();
        }
        if last_stats.elapsed() >= Duration::from_secs(30) {
            log::debug!(
                "operation=desktop_capture_stats codec={} ticks={ticks} frames={published} errors={errors} \
                 abr_bitrate_kbps={} abr_fps={} loss_permille={}",
                config.codec.as_str(),
                abr.effective_bitrate_kbps(),
                abr.effective_fps(),
                abr.last_loss_permille()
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
            if !state.admits(stamp) {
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
    }
}

/// Single producer only. Locks cover tiny queue/control operations, never OS
/// capture, JPEG encoding or socket I/O. On overflow discard the entire stale
/// dependency chain, not merely its oldest keyframe, and publish a new key.
fn publish_frame(
    shared: &Shared,
    stamp: (u64, u64),
    mut frame: Frame,
    image: &RgbaImage,
    differ: &mut FrameDiffer,
) -> Result<(), ScreenError> {
    let dropped = {
        let mut state = shared.lock();
        if !state.admits(stamp) {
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
    if state.admits(stamp) {
        state.queue.push_back(StreamEvent::Frame(packet));
        shared.changed.notify_all();
    }
    Ok(())
}

/// Settle time after the last moving frame before sending one sharp P-frame.
const STILL_REFINE_DELAY: Duration = Duration::from_millis(400);
/// Frames encoded below this bitrate trigger a single still-screen refinement.
const STILL_REFINE_TRIGGER_KBPS: u32 = 2_500;
/// Temporary encoder bitrate used for the one-shot crisp refinement frame.
const STILL_REFINE_BOOST_KBPS: u32 = 6_000;
/// When a still screen was last encoded below this bitrate, still refinement
/// forces an LTR refresh / keyframe to clear the blurry high-QP reference.
const STILL_REFINE_KEYFRAME_THRESHOLD_KBPS: u32 = 1_500;
/// Frames encoded below this bitrate record a low-bitrate visual trough.
const CLARITY_TROUGH_THRESHOLD_KBPS: u32 = 1_400;
/// Bitrate gain above the recorded trough needed before firing a clarity refresh.
const CLARITY_REFRESH_MIN_GAIN_KBPS: u32 = 500;
/// Minimum recovered bitrate needed before firing a clarity refresh.
const CLARITY_REFRESH_MIN_BITRATE_KBPS: u32 = 1_500;
/// Cooldown between automatic post-trough clarity refreshes.
const CLARITY_REFRESH_COOLDOWN: Duration = Duration::from_secs(2);

fn should_refine_still(
    last_motion_at: Option<Instant>,
    last_encoded_bitrate_kbps: u32,
    still_refined: bool,
    now: Instant,
) -> bool {
    !still_refined
        && last_encoded_bitrate_kbps > 0
        && last_encoded_bitrate_kbps < STILL_REFINE_TRIGGER_KBPS
        && last_motion_at.is_some_and(|at| now.saturating_duration_since(at) >= STILL_REFINE_DELAY)
}

fn should_trigger_clarity_refresh(
    trough_kbps: Option<u32>,
    current_bitrate_kbps: u32,
    last_refresh: Option<Instant>,
    now: Instant,
) -> bool {
    let Some(trough) = trough_kbps else {
        return false;
    };
    if current_bitrate_kbps < CLARITY_REFRESH_MIN_BITRATE_KBPS
        || current_bitrate_kbps < trough.saturating_add(CLARITY_REFRESH_MIN_GAIN_KBPS)
    {
        return false;
    }
    last_refresh.is_none_or(|last| now.saturating_duration_since(last) >= CLARITY_REFRESH_COOLDOWN)
}

#[derive(Default)]
struct H264State {
    encoder: Option<H264Encoder>,
    /// Cheap change detection: `(width, height, fingerprint)`. A full RGBA
    /// copy per frame (~8 MiB at 1080p, 30 fps) is never retained.
    last_frame: Option<(u32, u32, u64)>,
    /// Last captured frame retained only while encoded below
    /// `STILL_REFINE_TRIGGER_KBPS`, dropped immediately after refinement or reset.
    still_frame: Option<CapturedFrame>,
    last_motion_at: Option<Instant>,
    last_encoded_bitrate_kbps: u32,
    still_refined: bool,
    /// Lowest bitrate observed when a frame was encoded below
    /// `CLARITY_TROUGH_THRESHOLD_KBPS`; cleared after a clarity refresh or IDR.
    degraded_trough_kbps: Option<u32>,
    /// Timestamp of the last automatic post-trough clarity refresh.
    last_clarity_refresh: Option<Instant>,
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
    /// Codec the live encoder was created for; a HEVC/H.264 switch recreates it.
    configured_codec: Option<VideoCodec>,
    /// Stream start, for the per-stream publish timestamp in the frame header.
    started: Option<Instant>,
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

/// `recover_from_encode_failure` plus the session-wide LTR reset: the encoder
/// is dropped, so every token it issued is void (RV-004).
fn recover_from_encode_failure_clearing_ltr(
    shared: &Shared,
    state: &mut H264State,
    configured_bitrate_kbps: u32,
) -> Result<(), ScreenError> {
    shared.clear_ltr("encode_failure");
    shared.lock().encoder_ltr_enabled = false;
    recover_from_encode_failure(state, configured_bitrate_kbps)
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
    stamp: (u64, u64),
    keyframe: bool,
    packet: Vec<u8>,
) -> Result<H264Publish, ScreenError> {
    let mut state = shared.lock();
    if !state.admits(stamp) {
        return Ok(H264Publish::Stale);
    }
    let overflow = state.queue.len() >= shared.capacity;
    if overflow {
        state.queue.clear();
        // Host-side backpressure feeds the closed-loop ABR controller.
        state.queue_drops = state.queue_drops.saturating_add(1);
        state.loss_permille = state.loss_permille.max(20);
        if !keyframe {
            return Ok(H264Publish::DroppedNeedsKeyframe);
        }
    }
    state.queue.push_back(StreamEvent::Frame(packet));
    shared.changed.notify_all();
    Ok(H264Publish::Sent)
}

/// One frame's pixel source for the video encoder.
enum FrameInput<'a> {
    Rgba(&'a RgbaImage),
    #[cfg(target_os = "macos")]
    Pixel(&'a sck::CapturedBuffer),
}

impl FrameInput<'_> {
    fn dimensions(&self) -> (u32, u32) {
        match self {
            Self::Rgba(image) => image.dimensions(),
            #[cfg(target_os = "macos")]
            Self::Pixel(buffer) => (buffer.width(), buffer.height()),
        }
    }

    /// Zero-copy pixel-buffer input skips the identical-canvas check (the
    /// hardware stream already only emits on change).
    fn rgba(&self) -> Option<&RgbaImage> {
        match self {
            Self::Rgba(image) => Some(image),
            #[cfg(target_os = "macos")]
            Self::Pixel(_) => None,
        }
    }
}

/// One video tick (H.264 or HEVC): skip unchanged RGBA frames, encode (zero-copy
/// for ScreenCaptureKit buffers), then publish under the same bounded-queue and
/// keyframe rules as the JPEG path.
#[allow(clippy::too_many_arguments)]
fn capture_video(
    shared: &Shared,
    stamp: (u64, u64),
    display: &str,
    seq: u64,
    input: FrameInput<'_>,
    requested_keyframe: bool,
    requested_ltr_refresh: bool,
    state: &mut H264State,
    bitrate_kbps: u32,
    fps: u32,
    codec: VideoCodec,
) -> Result<bool, ScreenError> {
    let (width, height) = input.dimensions();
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
        return Err(capture_error("capture too small for video"));
    }
    let mut force_keyframe = requested_keyframe || state.force_keyframe;
    // An IDR pending on the same tick wins over a refresh (RV-014): the IDR
    // invalidates every acknowledged LTR, so the refresh is dropped here and
    // the acknowledged set is cleared when the IDR is published.
    let force_ltr_refresh = requested_ltr_refresh && !force_keyframe;
    // Unchanged screen: the client already holds a decodable frame. A forced
    // keyframe (including retry after an encode failure) or a pending LTR
    // refresh always re-encodes, even on a static canvas (RV-007).
    if let Some(image) = input.rgba() {
        let unchanged = !force_keyframe
            && !force_ltr_refresh
            && state.last_frame.is_some_and(|(w, h, fingerprint)| {
                w == width && h == height && fingerprint == frame_fingerprint(width, height, image)
            });
        if unchanged {
            return Ok(false);
        }
    }
    if state.configured_bitrate_kbps != Some(bitrate_kbps) {
        // An explicit reconfigure target resets any prior step-down so the new
        // value is actually honored by the next live encoder update.
        state.configured_bitrate_kbps = Some(bitrate_kbps);
        state.bitrate_kbps = Some(bitrate_kbps);
        state.applied_bitrate_kbps = None;
    }
    let effective_bitrate_kbps = state.bitrate_kbps.unwrap_or(bitrate_kbps);
    // A new session starts with an IDR, which also covers display switches,
    // resolution changes and codec changes (all recreate the encoder).
    let recreate = state.encoder.as_ref().map(H264Encoder::dimensions)
        != Some((even_width, even_height))
        || state.configured_codec != Some(codec);
    if recreate {
        // A new encoder session invalidates every token the previous one issued.
        shared.clear_ltr("encoder_recreate");
        state.encoder = None;
        state.still_frame = None;
        state.still_refined = false;
        state.degraded_trough_kbps = None;
        force_keyframe = true;
        match H264Encoder::new_with_codec(
            codec,
            even_width,
            even_height,
            effective_bitrate_kbps,
            fps,
        ) {
            Ok(encoder) => {
                log::info!(
                    "desktop_video_encoder_ready codec={} width={even_width} height={even_height} \
                     bitrate_kbps={effective_bitrate_kbps} fps={fps} ltr={}",
                    codec.stream_codec().as_str(),
                    encoder.ltr_enabled()
                );
                shared.lock().encoder_ltr_enabled = encoder.ltr_enabled();
                state.encoder = Some(encoder);
                state.configured_codec = Some(codec);
                // The freshly created session already carries this bitrate.
                state.applied_bitrate_kbps = Some(effective_bitrate_kbps);
            }
            Err(error) => {
                log::warn!("desktop_video_encoder_failed reason={}", error.reason());
                return Err(capture_error("video encoder unavailable"));
            }
        }
    }
    // Hot bitrate change: VideoToolbox accepts a live AverageBitRate update on
    // an existing session (and DataRateLimits is refreshed with it).
    if state.applied_bitrate_kbps != Some(effective_bitrate_kbps) {
        if let Some(encoder) = state.encoder.as_mut() {
            match encoder.set_bitrate(effective_bitrate_kbps) {
                Ok(()) => state.applied_bitrate_kbps = Some(effective_bitrate_kbps),
                Err(error) => {
                    log::warn!("desktop_video_set_bitrate_failed reason={}", error.reason());
                }
            }
        }
    }
    // Cumulative acknowledged LTR set, attached to every frame (RV-006).
    let acked = shared.acked_ltr_tokens();
    let encode_result = match (state.encoder.as_mut(), &input) {
        (Some(encoder), FrameInput::Rgba(image)) => {
            encoder.encode(image, force_keyframe, force_ltr_refresh, &acked)
        }
        #[cfg(target_os = "macos")]
        (Some(encoder), FrameInput::Pixel(buffer)) => {
            encoder.encode_pixel_buffer(buffer.as_ptr(), force_keyframe, force_ltr_refresh, &acked)
        }
        (None, _) => return Err(capture_error("video encoder unavailable")),
    };
    let encoded = match encode_result {
        Ok(Some(encoded)) => {
            state.encode_failures = 0;
            encoded
        }
        Ok(None) => return Ok(false),
        Err(error) => {
            log::warn!("desktop_video_encode_failed reason={}", error.reason());
            // Retry the same canvas as a smaller IDR on the next tick.
            recover_from_encode_failure_clearing_ltr(shared, state, bitrate_kbps)?;
            return Ok(false);
        }
    };
    let (frame_type, ps) = match encoded.codec {
        VideoCodec::H264 => (
            H264FrameType::H264,
            if encoded.keyframe {
                vec![encoded.sps.len() as u32, encoded.pps.len() as u32]
            } else {
                Vec::new()
            },
        ),
        VideoCodec::Hevc => (
            H264FrameType::Hevc,
            if encoded.keyframe {
                vec![
                    encoded.vps.len() as u32,
                    encoded.sps.len() as u32,
                    encoded.pps.len() as u32,
                ]
            } else {
                Vec::new()
            },
        ),
    };
    // Per-stream publish timestamp: milliseconds since the first encoded
    // frame, monotonic within a session (resets on a new stream).
    let started = *state.started.get_or_insert_with(Instant::now);
    let ts_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
    let header = H264Header {
        r#type: frame_type,
        display: display.to_owned(),
        seq,
        w: encoded.width,
        h: encoded.height,
        key: encoded.keyframe,
        ps,
        len: encoded.sample.len() as u32,
        ltr: encoded.ltr_token,
        recovery: encoded.recovery.then_some(true),
        ts: Some(ts_ms),
    };
    let packet = match codec::encode_h264_frame(&H264Frame {
        header,
        payload: encoded.payload(),
    }) {
        Ok(packet) => packet,
        Err(error) => {
            // Oversized or rejected framing: never a silent drop.
            log::warn!("desktop_video_packet_rejected reason={error}");
            recover_from_encode_failure_clearing_ltr(shared, state, bitrate_kbps)?;
            return Ok(false);
        }
    };
    let outcome = publish_h264_packet(shared, stamp, encoded.keyframe, packet)?;
    if let Some(image) = input.rgba() {
        state.last_frame = Some((width, height, frame_fingerprint(width, height, image)));
    }
    match outcome {
        H264Publish::Sent => {
            state.force_keyframe = false;
            if encoded.keyframe {
                // An IDR retires every earlier reference: the client's DPB no
                // longer holds the LTRs it had acknowledged (RV-004).
                shared.lock().last_keyframe_sent = Some(Instant::now());
                shared.clear_ltr("idr_published");
            } else {
                if let Some(token) = encoded.ltr_token {
                    shared.note_ltr_issued(token);
                }
                if encoded.recovery {
                    log::info!(
                        "operation=desktop_ltr_refresh_sent seq={seq} bytes={}",
                        encoded.sample.len()
                    );
                }
            }
            Ok(true)
        }
        H264Publish::DroppedNeedsKeyframe => {
            // The dropped frame's baseline is gone: the next frame must be an
            // IDR, so the acknowledged set is void too.
            shared.clear_ltr("queue_overflow");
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

    #[test]
    fn rapid_visibility_change_discards_blocked_capture_and_starts_with_new_key() {
        let (entered, blocked) = std::sync::mpsc::channel();
        let (release, resume) = std::sync::mpsc::channel();
        let mut first = true;
        let (session, receiver) = StreamSession::start_with_capture(
            StreamConfig {
                display: "test".into(),
                ..Default::default()
            },
            move |_, _| {
                let size = if std::mem::take(&mut first) {
                    entered.send(()).unwrap();
                    resume.recv_timeout(Duration::from_secs(2)).unwrap();
                    16
                } else {
                    32
                };
                Ok(RgbaImage::from_pixel(
                    size,
                    size,
                    image::Rgba([0, 0, 0, 255]),
                ))
            },
        )
        .unwrap();
        blocked.recv_timeout(Duration::from_secs(2)).unwrap();
        session.set_paused(true);
        session.set_paused(false);
        release.send(()).unwrap();
        let frame = event_frame(receiver.recv_timeout(Duration::from_secs(2)).unwrap());
        assert_eq!(frame.header.r#type, FrameType::Key);
        assert_eq!(
            frame.header.w, 32,
            "the 16px frame finished after the hide/show and must not publish"
        );
        assert_eq!(session.shared.lock().generation, 0);
    }

    #[test]
    fn audio_opt_out_fences_queued_and_deferred_epochs_even_after_reenable() {
        use crate::remote::desktop::{DesktopService, DesktopSettingsUpdate};
        let service = DesktopService::for_tests(true, true);
        let opt_in = |allowed| {
            service
                .update_settings(DesktopSettingsUpdate {
                    allow_audio: Some(allowed),
                    ..Default::default()
                })
                .unwrap()
        };
        opt_in(true);
        let grant = service.audio_consent().unwrap();
        let shared = shared(2);
        let active = {
            let mut state = shared.lock();
            state.audio_grant = Some(grant.clone());
            state.restart_audio();
            state.audio_status = AudioStatus::Active;
            state.audio_epoch
        };
        shared.stamp_audio(active, 1, false, vec![1]);
        assert_eq!(shared.lock().audio_queue.len(), 1);
        opt_in(false);
        opt_in(true);
        assert!(
            !grant.is_current(),
            "deferred Start must not consume an invalidated grant"
        );
        assert_eq!(
            grant.while_current(|| panic!("revoked audio reached transmit")),
            None::<()>
        );
        shared.stamp_audio(active, 2, false, vec![2]);
        assert!(shared.take_audio().is_empty());
    }

    #[test]
    fn audio_with_non_native_capture_never_reports_enabled() {
        use crate::remote::desktop::{DesktopService, DesktopSettingsUpdate};
        let service = DesktopService::for_tests(true, true);
        service
            .update_settings(DesktopSettingsUpdate {
                allow_audio: Some(true),
                ..Default::default()
            })
            .unwrap();
        let (session, receiver) = StreamSession::start_with_capture(
            StreamConfig {
                display: "test".into(),
                ..Default::default()
            },
            |_, _| Ok(RgbaImage::from_pixel(32, 32, image::Rgba([1, 2, 3, 255]))),
        )
        .unwrap();
        session.set_audio_grant(service.audio_consent());
        let deadline = Instant::now() + Duration::from_secs(2);
        while session.audio_status().1 == AudioStatus::Pending && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(session.audio_status().1, AudioStatus::Unavailable);
        let epoch = session.audio_status().0;
        session.set_paused(true);
        session.set_paused(false);
        assert_ne!(session.audio_status().0, epoch);
        assert_ne!(session.audio_status().1, AudioStatus::Active);
        assert!(receiver.take_audio().is_empty());
    }

    #[test]
    fn pause_keeps_capture_generation_and_resume_publishes_keyframe() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&calls);
        let (session, rx) = StreamSession::start_with_capture(
            StreamConfig {
                display: "1".into(),
                ..Default::default()
            },
            move |_, _| {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(RgbaImage::new(64, 64))
            },
        )
        .unwrap();
        assert_eq!(
            event_frame(rx.recv_timeout(Duration::from_secs(2)).unwrap())
                .header
                .r#type,
            FrameType::Key
        );
        let generation = session.shared.lock().generation;
        session.set_paused(true);
        assert!(matches!(
            rx.recv_timeout(Duration::from_millis(300)),
            Err(RecvTimeoutError::Timeout)
        ));
        let paused = calls.load(Ordering::SeqCst);
        assert!(matches!(
            rx.recv_timeout(Duration::from_millis(300)),
            Err(RecvTimeoutError::Timeout)
        ));
        assert_eq!(calls.load(Ordering::SeqCst), paused);
        session.set_paused(false);
        assert_eq!(
            event_frame(rx.recv_timeout(Duration::from_secs(2)).unwrap())
                .header
                .r#type,
            FrameType::Key
        );
        assert_eq!(session.shared.lock().generation, generation);
    }

    fn shared(capacity: usize) -> Shared {
        Shared {
            state: Mutex::new(State {
                queue: VecDeque::new(),
                display: "1".into(),
                generation: 0,
                force_keyframe: false,
                paused: false,
                visibility_epoch: 0,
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
                pending_bitrate_cap: None,
                pending_stats: None,
                queue_drops: 0,
                loss_permille: 0,
                force_ltr_refresh: false,
                ltr_issued: VecDeque::new(),
                ltr_acked: Vec::new(),
                client_ltr: false,
                client_delay_abr: false,
                encoder_ltr_enabled: false,
                audio_grant: None,
                audio_status: AudioStatus::Off,
                audio_epoch: 0,
                audio_seq: 0,
                audio_queue: VecDeque::new(),
                audio_dropped: 0,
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
            cursor_hidden: false,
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
        assert!(
            !state.stopped && !state.closed,
            "reconfigure must stay live"
        );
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
        assert_eq!(updated.fps, 60, "video codecs now allow up to 60 fps");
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
            publish_frame(&shared, (0, 0), first, &image, &mut differ).unwrap();
            paint(&mut image, 0, 0, [255, 0, 0, 255]);
            let delta = differ.diff("1", 1, &image, false).unwrap().unwrap();
            assert_eq!(delta.header.r#type, FrameType::Tiles);
            publish_frame(&shared, (0, 0), delta, &image, &mut differ).unwrap();
            paint(&mut image, 128, 128, [0, 0, 255, 255]);
            let delta = differ.diff("1", 2, &image, false).unwrap().unwrap();
            publish_frame(&shared, (0, 0), delta, &image, &mut differ).unwrap();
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
        publish_frame(&shared, (0, 0), frame, &image, &mut differ).unwrap();
        assert!(shared.lock().queue.is_empty());
    }

    #[test]
    fn h264_overflow_drops_deltas_until_an_idr() {
        let stream = shared(1);
        assert_eq!(
            publish_h264_packet(&stream, (0, 0), true, vec![1]).unwrap(),
            H264Publish::Sent
        );
        // Queue full: the delta's baseline would be gone, so it is dropped and
        // the backlog cleared instead of forwarding later deltas.
        assert_eq!(
            publish_h264_packet(&stream, (0, 0), false, vec![2]).unwrap(),
            H264Publish::DroppedNeedsKeyframe
        );
        assert!(stream.lock().queue.is_empty());
        // An IDR is self-contained and always recoverable, even into a full queue.
        assert_eq!(
            publish_h264_packet(&stream, (0, 0), true, vec![3]).unwrap(),
            H264Publish::Sent
        );
        assert_eq!(
            publish_h264_packet(&stream, (0, 0), true, vec![4]).unwrap(),
            H264Publish::Sent
        );
        // Frames from a superseded display generation are never published.
        assert_eq!(
            publish_h264_packet(&stream, (7, 0), true, vec![5]).unwrap(),
            H264Publish::Stale
        );
    }

    #[test]
    fn h264_unchanged_frames_and_invalid_geometry_are_skipped() {
        let stream = shared(2);
        let mut state = H264State::default();
        let image = canvas();
        // A tiny canvas has no even dimensions to encode at.
        assert!(capture_video(
            &stream,
            (0, 0),
            "1",
            0,
            FrameInput::Rgba(&RgbaImage::from_pixel(1, 1, Rgba([0, 0, 0, 255]))),
            true,
            false,
            &mut state,
            4000,
            30,
            VideoCodec::H264,
        )
        .is_err());
        // Pretend a frame was already encoded and is identical: no packet.
        state.last_frame = Some((256, 256, frame_fingerprint(256, 256, &image)));
        assert!(!capture_video(
            &stream,
            (0, 0),
            "1",
            0,
            FrameInput::Rgba(&image),
            false,
            false,
            &mut state,
            4000,
            30,
            VideoCodec::H264,
        )
        .unwrap());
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
        assert!(capture_video(
            &shared,
            (0, 0),
            "1",
            0,
            FrameInput::Rgba(&image),
            true,
            false,
            &mut state,
            4_000,
            30,
            VideoCodec::H264,
        )
        .unwrap());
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
            initial_bitrate_kbps: None,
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

    // -- Closed-loop ABR ----------------------------------------------------

    fn loss_report(lost: u32, received: u32) -> ClientStats {
        ClientStats {
            lost_frames: lost,
            received_frames: received,
            ..ClientStats::default()
        }
    }

    #[test]
    fn client_stats_loss_permille_is_bounded_and_handles_idle_reports() {
        assert_eq!(loss_report(0, 0).loss_permille(), 0);
        assert_eq!(loss_report(0, 100).loss_permille(), 0);
        assert_eq!(loss_report(5, 95).loss_permille(), 50);
        assert_eq!(loss_report(10, 90).loss_permille(), 100);
        assert_eq!(loss_report(100, 0).loss_permille(), 1000);
        // Saturates rather than overflowing on hostile counters.
        assert_eq!(
            ClientStats {
                lost_frames: u32::MAX,
                received_frames: u32::MAX,
                ..ClientStats::default()
            }
            .loss_permille(),
            500
        );
    }

    #[test]
    fn abr_steps_bitrate_down_on_loss_and_rtt_with_a_floor() {
        let mut abr = AbrController::new(4_000, 60, 15);
        abr.on_stats(loss_report(5, 95)); // 5% loss -> step down
        assert_eq!(abr.effective_bitrate_kbps(), 3_000);
        abr.on_stats(ClientStats {
            rtt_ms: 250,
            ..ClientStats::default()
        });
        assert_eq!(abr.effective_bitrate_kbps(), 2_250);
        // Repeated congestion never crosses the 500 kbps floor.
        for _ in 0..40 {
            abr.on_stats(loss_report(90, 10));
        }
        assert_eq!(abr.effective_bitrate_kbps(), codec::MIN_BITRATE_KBPS);
        assert_eq!(
            abr.effective_fps(),
            15,
            "severe loss near the floor drops FPS"
        );
    }

    #[test]
    fn abr_steps_fps_down_the_60_30_15_ladder_only_near_the_floor() {
        let mut abr = AbrController::new(4_000, 60, 15);
        // High loss while still far above the floor only reduces bitrate.
        abr.on_stats(loss_report(90, 10));
        assert!(abr.effective_bitrate_kbps() > codec::MIN_BITRATE_KBPS * 2);
        assert_eq!(abr.effective_fps(), 60);
        // Drain the bitrate; the FPS ladder engages only near the floor.
        let mut guard = 0;
        while abr.effective_fps() == 60 && guard < 100 {
            abr.on_stats(loss_report(90, 10));
            guard += 1;
        }
        assert!(abr.effective_bitrate_kbps() <= codec::MIN_BITRATE_KBPS.saturating_mul(2));
        assert_eq!(abr.effective_fps(), 30);
        abr.on_stats(loss_report(90, 10));
        assert_eq!(abr.effective_fps(), 15);
        abr.on_stats(loss_report(90, 10));
        assert_eq!(abr.effective_fps(), 15, "never below the 15 fps floor");
    }

    #[test]
    fn abr_recovers_bitrate_and_fps_on_a_clean_link() {
        let mut abr = AbrController::new(4_000, 60, 15);
        for _ in 0..20 {
            abr.on_stats(loss_report(90, 10));
        }
        assert_eq!(abr.effective_bitrate_kbps(), codec::MIN_BITRATE_KBPS);
        assert_eq!(abr.effective_fps(), 15);
        // Clean reports ramp bitrate by >=300 kbps and recover FPS one step.
        abr.on_stats(ClientStats::default());
        assert!(abr.effective_bitrate_kbps() > codec::MIN_BITRATE_KBPS);
        assert_eq!(abr.effective_fps(), 30);
        abr.on_stats(ClientStats::default());
        assert_eq!(abr.effective_fps(), 60);
        for _ in 0..40 {
            abr.on_stats(ClientStats::default());
        }
        assert_eq!(
            abr.effective_bitrate_kbps(),
            4_000,
            "never above the ceiling"
        );
        assert_eq!(abr.effective_fps(), 60);
    }

    #[test]
    fn abr_holds_steady_for_mild_congestion() {
        let mut abr = AbrController::new(4_000, 60, 15);
        abr.on_stats(ClientStats {
            lost_frames: 1,
            received_frames: 200, // 0.5% loss: not > 2%
            rtt_ms: 150,
            jitter_ms: 60,
            ..ClientStats::default()
        });
        assert_eq!(abr.effective_bitrate_kbps(), 4_000);
        assert_eq!(abr.effective_fps(), 60);
    }

    #[test]
    fn abr_queue_drops_trigger_a_step_down() {
        let mut abr = AbrController::new(4_000, 60, 15);
        abr.on_queue_drop();
        assert_eq!(abr.effective_bitrate_kbps(), 3_000);
        let mut abr = AbrController::new(600, 30, 15);
        abr.on_queue_drop();
        assert_eq!(abr.effective_bitrate_kbps(), codec::MIN_BITRATE_KBPS);
        assert_eq!(abr.effective_fps(), 15);
    }

    #[test]
    fn abr_target_changes_are_respected_without_free_upgrades() {
        let mut abr = AbrController::new(4_000, 60, 15);
        abr.on_stats(loss_report(90, 10));
        let low = abr.effective_bitrate_kbps();
        assert!(low < 4_000);
        // A lower ceiling caps immediately.
        abr.set_targets(1_000, 30);
        assert_eq!(abr.target_bitrate_kbps(), 1_000);
        assert!(abr.effective_bitrate_kbps() <= 1_000);
        assert!(abr.effective_fps() <= 30);
        // A raised ceiling does not teleport the effective bitrate.
        abr.set_targets(20_000, 60);
        assert!(abr.effective_bitrate_kbps() <= low.max(1_000));
    }

    #[test]
    fn abr_lowers_fps_to_6_on_weak_link_and_recovers_ladder() {
        let mut abr = AbrController::new(4_000, 30, 6);
        for _ in 0..25 {
            abr.on_stats(ClientStats {
                queue_ms: Some(550),
                trend_ms: Some(25),
                ..ClientStats::default()
            });
        }
        assert_eq!(abr.effective_bitrate_kbps(), codec::MIN_BITRATE_KBPS);
        assert_eq!(
            abr.effective_fps(),
            6,
            "weak-network video steps down to 6 fps"
        );
        // Clean delay reports climb 6 -> 10 -> 15 -> 30 once bitrate recovers
        // past the clarity-protection threshold.
        let mut seen = vec![abr.effective_fps()];
        for _ in 0..25 {
            abr.on_stats(ClientStats {
                queue_ms: Some(0),
                trend_ms: Some(0),
                ..ClientStats::default()
            });
            if *seen.last().unwrap() != abr.effective_fps() {
                seen.push(abr.effective_fps());
            }
        }
        assert_eq!(seen, vec![6, 10, 15, 30]);
    }

    #[test]
    fn still_refinement_triggers_once_after_low_bitrate_motion() {
        let t0 = Instant::now();
        // High-bitrate frame does not need refinement.
        assert!(!should_refine_still(
            Some(t0),
            STILL_REFINE_TRIGGER_KBPS,
            false,
            t0 + STILL_REFINE_DELAY
        ));
        // Too soon after motion: wait for settle.
        assert!(!should_refine_still(
            Some(t0),
            500,
            false,
            t0 + Duration::from_millis(200)
        ));
        // Settled after low-bitrate motion: refine once.
        assert!(should_refine_still(
            Some(t0),
            500,
            false,
            t0 + STILL_REFINE_DELAY
        ));
        // Already refined: never repeat.
        assert!(!should_refine_still(
            Some(t0),
            500,
            true,
            t0 + Duration::from_secs(5)
        ));
    }

    /// Session-level wiring: a stats report is visible to the transport and the
    /// capture thread consumes it exactly once.
    #[test]
    fn session_reports_loss_and_drains_abr_inputs() {
        let shared_state = Arc::new(shared(2));
        let session = session_over(shared_state.clone());
        assert_eq!(session.loss_permille(), 0);
        let permille = session.report_stats(loss_report(5, 95));
        assert_eq!(permille, 50);
        assert_eq!(session.loss_permille(), 50);
        let (stats, drops) = shared_state.take_abr_inputs();
        assert_eq!(stats.map(|stats| stats.lost_frames), Some(5));
        assert_eq!(drops, 0);
        assert!(shared_state.take_abr_inputs().0.is_none());
        session.note_host_queue_drop();
        let (_, drops) = shared_state.take_abr_inputs();
        assert_eq!(drops, 1);
        assert!(session.loss_permille() >= 20);
    }

    // -- LTR tokens and recovery requests --------------------------------------

    fn ltr_session(capacity: usize) -> (Arc<Shared>, StreamSession) {
        let shared = Arc::new(shared(capacity));
        shared.set_client_features(true, true);
        let session = session_over_codec(shared.clone(), StreamCodec::H264);
        (shared, session)
    }

    #[test]
    fn ltr_tokens_are_only_accepted_after_issue_and_are_bounded() {
        let (shared, _session) = ltr_session(2);
        // A token the encoder never issued is ignored.
        assert_eq!(shared.acknowledge_ltr(&[7, 9]), 0);
        assert!(!shared.ltr_refresh_available());
        shared.note_ltr_issued(7);
        shared.note_ltr_issued(9);
        assert_eq!(shared.acknowledge_ltr(&[7, 9, 11]), 2);
        assert!(shared.ltr_refresh_available());
        assert_eq!(shared.acked_ltr_tokens(), vec![7, 9]);
        // Re-acking adds nothing.
        assert_eq!(shared.acknowledge_ltr(&[7]), 0);
        // The issued set is bounded to the newest 8 tokens; an evicted token's
        // acknowledgement is dropped with it.
        for token in 10..=17u64 {
            shared.note_ltr_issued(token);
        }
        assert_eq!(shared.lock().ltr_issued.len(), 8);
        assert_eq!(shared.lock().ltr_issued.front(), Some(&10));
        assert_eq!(shared.acked_ltr_tokens(), Vec::<u64>::new());
        shared.acknowledge_ltr(&[10, 17]);
        assert_eq!(shared.acked_ltr_tokens(), vec![10, 17]);
        // Without the negotiated `ltr` feature no refresh is available.
        shared.set_client_features(false, true);
        assert!(!shared.ltr_refresh_available());
    }

    #[test]
    fn ltr_tokens_are_cleared_on_idr_request_switch_and_recreate() {
        let (shared, session) = ltr_session(2);
        shared.note_ltr_issued(1);
        shared.acknowledge_ltr(&[1]);
        assert!(shared.ltr_refresh_available());
        // A keyframe request (IDR wins) clears the acknowledged set.
        session.request_keyframe();
        assert!(shared.lock().force_keyframe);
        assert!(shared.acked_ltr_tokens().is_empty());
        assert!(shared.lock().ltr_issued.is_empty());
        // Issued tokens survive a plain ack, but a display switch retires them.
        shared.note_ltr_issued(2);
        shared.acknowledge_ltr(&[2]);
        session.switch_display("2").unwrap();
        assert!(shared.lock().ltr_issued.is_empty());
        assert!(shared.lock().ltr_acked.is_empty());
        assert!(!shared.ltr_refresh_available());
        // The explicit clear helper logs and empties both sets.
        shared.note_ltr_issued(3);
        shared.acknowledge_ltr(&[3]);
        shared.clear_ltr("test");
        assert!(shared.lock().ltr_acked.is_empty());
    }

    #[test]
    fn recovery_request_falls_back_to_keyframe_without_ltr_and_coalesces_with_it() {
        // No negotiated `ltr`: recover is exactly a keyframe request.
        let shared = Arc::new(shared(2));
        let session = session_over_codec(shared.clone(), StreamCodec::H264);
        session.request_recovery();
        let state = shared.lock();
        assert!(state.force_keyframe);
        assert!(!state.force_ltr_refresh);
        drop(state);
        // With `ltr` negotiated but no acknowledged token: still a keyframe.
        let (shared, session) = ltr_session(2);
        session.request_recovery();
        let state = shared.lock();
        assert!(state.force_keyframe, "no acked token -> keyframe");
        assert!(!state.force_ltr_refresh);
        drop(state);
        // With an acknowledged token the request is a refresh, and a second
        // request inside the window is coalesced, not stacked.
        let (shared, session) = ltr_session(2);
        shared.note_ltr_issued(5);
        shared.acknowledge_ltr(&[5]);
        session.request_recovery();
        session.request_recovery();
        let state = shared.lock();
        assert!(!state.force_keyframe);
        assert!(state.force_ltr_refresh);
        assert_eq!(state.coalesced_keyframes, 1);
        drop(state);
        // An IDR pending on the same tick wins over the refresh and clears the
        // acknowledged set (RV-014).
        session.request_keyframe();
        let state = shared.lock();
        assert!(state.force_keyframe);
        assert!(!state.force_ltr_refresh);
        assert!(state.ltr_acked.is_empty());
    }

    #[test]
    fn unanswered_repair_is_rearmed_for_the_same_generation_only() {
        let live = Arc::new(shared(2));
        let generation = live.lock().generation;
        // Static desktop: the refresh taken this tick produced no frame.
        rearm_repair(&live, (generation, 0), false, true);
        assert!(live.lock().force_ltr_refresh);
        // A keyframe re-armed on top wins over the refresh.
        rearm_repair(&live, (generation, 0), true, false);
        let state = live.lock();
        assert!(state.force_keyframe);
        assert!(!state.force_ltr_refresh);
        drop(state);
        // A request from an older generation is never resurrected.
        let fresh = Arc::new(shared(2));
        let stale = fresh.lock().generation.wrapping_add(1);
        rearm_repair(&fresh, (stale, 0), true, true);
        let state = fresh.lock();
        assert!(!state.force_keyframe);
        assert!(!state.force_ltr_refresh);
    }

    #[test]
    fn recovery_now_bypasses_the_coalesce_window() {
        let (shared, session) = ltr_session(2);
        shared.note_ltr_issued(5);
        shared.acknowledge_ltr(&[5]);
        // Make the window look "recently sent/requested" so a normal request
        // would be coalesced away.
        {
            let mut state = shared.lock();
            state.last_keyframe_sent = Some(Instant::now());
            state.last_keyframe_request = Some(Instant::now());
        }
        session.request_recovery();
        assert!(
            !shared.lock().force_ltr_refresh,
            "window still blocks a normal request"
        );
        // The host dropped the repair frame itself: it must not wait.
        session.request_recovery_now();
        let state = shared.lock();
        assert!(state.force_ltr_refresh, "bypass must accept the request");
    }

    /// RV-007: a pending refresh re-encodes an unchanged canvas; otherwise a
    /// static desktop could never answer a `recover`.
    #[test]
    fn forced_ltr_refresh_reencodes_an_unchanged_canvas() {
        let _guard = h264::lock_test_encoder();
        if !h264::available() {
            eprintln!("skipping: VideoToolbox unavailable on this host");
            return;
        }
        let (stream, _session) = ltr_session(2);
        let mut state = H264State::default();
        let image = canvas();
        // Publish the first IDR so the encoder exists and the canvas is known.
        assert!(capture_video(
            &stream,
            (0, 0),
            "1",
            0,
            FrameInput::Rgba(&image),
            true,
            false,
            &mut state,
            4_000,
            30,
            VideoCodec::H264,
        )
        .unwrap());
        stream.lock().queue.clear();
        // Same canvas, no request: nothing is encoded.
        assert!(!capture_video(
            &stream,
            (0, 0),
            "1",
            1,
            FrameInput::Rgba(&image),
            false,
            false,
            &mut state,
            4_000,
            30,
            VideoCodec::H264,
        )
        .unwrap());
        assert!(stream.lock().queue.is_empty());
        // Same canvas with a pending refresh: a frame is produced.
        assert!(capture_video(
            &stream,
            (0, 0),
            "1",
            2,
            FrameInput::Rgba(&image),
            false,
            true,
            &mut state,
            4_000,
            30,
            VideoCodec::H264,
        )
        .unwrap());
        let packet = match stream.lock().queue.pop_front() {
            Some(StreamEvent::Frame(packet)) => packet,
            other => panic!("expected a published frame, got {other:?}"),
        };
        let frame = codec::decode_h264_frame(&packet).unwrap();
        assert!(
            frame.header.ts.is_some(),
            "every video frame carries a publish ts"
        );
    }

    // -- Delay-driven ABR (RV-010) ---------------------------------------------

    fn delay_report(queue_ms: u32, trend_ms: i32) -> ClientStats {
        ClientStats {
            queue_ms: Some(queue_ms),
            trend_ms: Some(trend_ms),
            ..ClientStats::default()
        }
    }

    #[test]
    fn delay_abr_steps_down_only_after_two_overuse_reports() {
        let mut abr = AbrController::new(4_000, 60, 15);
        abr.on_stats(delay_report(200, 20));
        assert_eq!(
            abr.effective_bitrate_kbps(),
            4_000,
            "one report is not enough"
        );
        abr.on_stats(delay_report(200, 20));
        assert_eq!(abr.effective_bitrate_kbps(), 3_400, "two reports: x0.85");
        assert_eq!(abr.effective_fps(), 60);
        assert_eq!(abr.last_report().0, "delay");
    }

    #[test]
    fn delay_abr_severe_overload_acts_immediately() {
        let mut abr = AbrController::new(4_000, 60, 15);
        // A single 450 ms jitter spike stays below DELAY_QUEUE_SEVERE_MS (500 ms)
        // and only counts as one overuse report without cutting immediately.
        abr.on_stats(delay_report(450, 0));
        assert_eq!(
            abr.effective_bitrate_kbps(),
            4_000,
            "single 450 ms spike is not severe"
        );
        abr.on_stats(delay_report(550, 0));
        assert_eq!(
            abr.effective_bitrate_kbps(),
            3_120,
            "severe (> 500 ms): x0.78 on the first report"
        );
    }

    #[test]
    fn delay_abr_holds_after_backoff_then_ramps_after_two_normal_reports() {
        let mut abr = AbrController::new(4_000, 60, 15);
        abr.on_stats(delay_report(200, 20));
        abr.on_stats(delay_report(200, 20));
        let backed_off = abr.effective_bitrate_kbps();
        assert_eq!(backed_off, 3_400);
        // One normal report is consumed by the post-backoff hold.
        abr.on_stats(delay_report(10, 0));
        assert_eq!(
            abr.effective_bitrate_kbps(),
            backed_off,
            "hold after backoff"
        );
        // Two more normal reports are needed before the first ramp step.
        abr.on_stats(delay_report(10, 0));
        assert_eq!(
            abr.effective_bitrate_kbps(),
            backed_off,
            "no ramp before 2 normal reports"
        );
        abr.on_stats(delay_report(10, 0));
        assert_eq!(abr.effective_bitrate_kbps(), 3_808, "ramp is +12%");
        // Further normal reports keep ramping (already past the gate), never above ceiling.
        for _ in 0..20 {
            abr.on_stats(delay_report(10, 0));
        }
        assert_eq!(abr.effective_bitrate_kbps(), 4_000, "capped at the target");
    }

    #[test]
    fn delay_abr_loss_backstop_still_applies() {
        let mut abr = AbrController::new(4_000, 60, 15);
        abr.on_stats(ClientStats {
            lost_frames: 20,
            received_frames: 80, // 20% loss
            queue_ms: Some(10),
            trend_ms: Some(0),
            ..ClientStats::default()
        });
        assert_eq!(
            abr.effective_bitrate_kbps(),
            3_400,
            "heavy loss costs bitrate at once"
        );
    }

    #[test]
    fn delay_abr_without_delay_fields_takes_the_legacy_path() {
        let mut abr = AbrController::new(4_000, 60, 15);
        abr.on_stats(loss_report(5, 95)); // 5% loss -> legacy x0.75
        assert_eq!(abr.effective_bitrate_kbps(), 3_000);
        assert_eq!(abr.last_report().0, "legacy");
    }

    #[test]
    fn session_gates_delay_stats_and_acks_on_negotiated_features() {
        let (shared, session) = ltr_session(2);
        assert!(session.client_delay_abr());
        let _ = session.report_stats(delay_report(200, 20));
        let (stats, _) = shared.take_abr_inputs();
        assert_eq!(
            stats.unwrap().queue_ms,
            Some(200),
            "delayAbr negotiated: fields kept"
        );
        // Without `delayAbr` the delay fields are stripped before the ABR sees them.
        session.set_client_features(true, false);
        let _ = session.report_stats(delay_report(200, 20));
        let (stats, _) = shared.take_abr_inputs();
        let stats = stats.unwrap();
        assert_eq!((stats.queue_ms, stats.trend_ms), (None, None));
    }

    #[test]
    fn abr_initial_bitrate_starts_capped_and_ramps_to_target() {
        let mut abr = AbrController::new_with_initial_bitrate(4_000, 1_500, 30, 6);
        assert_eq!(abr.target_bitrate_kbps(), 4_000);
        assert_eq!(abr.effective_bitrate_kbps(), 1_500);

        // No-op per-tick set_targets must not wipe delay-ABR ramp counters.
        abr.set_targets(4_000, 30);
        abr.on_stats(delay_report(10, 0));
        assert_eq!(
            abr.effective_bitrate_kbps(),
            1_500,
            "first clean report warms the ramp counter"
        );
        abr.set_targets(4_000, 30);
        abr.on_stats(delay_report(10, 0));
        assert_eq!(
            abr.effective_bitrate_kbps(),
            1_800,
            "2nd clean report ramps +max(18%, 300) on an excellent link below 2 Mbps"
        );
        abr.set_targets(4_000, 30);
        abr.on_stats(delay_report(10, 0));
        assert_eq!(
            abr.effective_bitrate_kbps(),
            2_124,
            "3rd clean report continues fast low-bitrate recovery"
        );

        // Clean link climbs all the way up to the user ceiling quickly.
        for _ in 0..20 {
            abr.set_targets(4_000, 30);
            abr.on_stats(delay_report(10, 0));
        }
        assert_eq!(abr.effective_bitrate_kbps(), 4_000);

        // cap_initial_bitrate caps effective bitrate while preserving target.
        abr.cap_initial_bitrate(1_500);
        assert_eq!(abr.effective_bitrate_kbps(), 1_500);
        assert_eq!(abr.target_bitrate_kbps(), 4_000);
    }

    #[test]
    fn abr_queue_only_reliable_delay_stats_back_off_with_zero_loss_and_recover() {
        let mut abr = AbrController::new_with_initial_bitrate(4_000, 1_500, 30, 6);
        // Reliable QUIC stream hides packet loss (loss = 0), but host-measured
        // queuing delay above DELAY_QUEUE_SEVERE_MS (> 500 ms) must still back off.
        abr.on_stats(ClientStats {
            acked_seq: 10,
            lost_frames: 0,
            received_frames: 30,
            jitter_ms: 5,
            rtt_ms: 120,
            queue_ms: Some(550),
            trend_ms: None,
        });
        assert_eq!(abr.last_report().0, "delay");
        assert_eq!(
            abr.effective_bitrate_kbps(),
            1_170,
            "severe reliable queue delay cuts bitrate x0.78 even with zero loss"
        );
        assert_eq!(
            abr.effective_fps(),
            15,
            "below 1.8 Mbps steps FPS down immediately to protect text clarity"
        );

        // Two overuse reports (> 180 ms) with no-op set_targets in between also cut.
        abr.on_stats(ClientStats {
            acked_seq: 11,
            lost_frames: 0,
            received_frames: 30,
            queue_ms: Some(220),
            trend_ms: None,
            ..ClientStats::default()
        });
        abr.set_targets(4_000, 30);
        abr.on_stats(ClientStats {
            acked_seq: 12,
            lost_frames: 0,
            received_frames: 30,
            queue_ms: Some(220),
            trend_ms: None,
            ..ClientStats::default()
        });
        assert_eq!(abr.effective_bitrate_kbps(), 994);
        assert_eq!(
            abr.effective_fps(),
            10,
            "continued weak link steps FPS down"
        );

        // Once queue clears (< 80 ms), queue-only delay reports recover after
        // hold (1) + normal (2) reports.
        let low = abr.effective_bitrate_kbps();
        for _ in 0..3 {
            abr.on_stats(ClientStats {
                acked_seq: 20,
                lost_frames: 0,
                received_frames: 30,
                queue_ms: Some(15),
                trend_ms: None,
                ..ClientStats::default()
            });
        }
        assert!(
            abr.effective_bitrate_kbps() > low,
            "queue-only healthy reports recover bitrate"
        );
    }

    #[test]
    fn abr_burst_queue_drops_coalesce_within_cooldown() {
        let mut abr = AbrController::new(4_000, 30, 6);
        let t0 = Instant::now();
        // A burst of 3 dropped frames in a single 33 ms tick must trigger at most
        // one step-down (4000 -> 3000), never 0.75^3 = 1687 kbps.
        assert!(abr.on_queue_drops_at(3, t0));
        assert_eq!(abr.effective_bitrate_kbps(), 3_000);
        // Additional drops inside the 500 ms cooldown window are throttled.
        assert!(!abr.on_queue_drops_at(2, t0 + Duration::from_millis(100)));
        assert!(!abr.on_queue_drops_at(5, t0 + Duration::from_millis(499)));
        assert_eq!(abr.effective_bitrate_kbps(), 3_000);
        // Once cooldown elapses, the next drop applies one more step-down.
        assert!(abr.on_queue_drops_at(2, t0 + QUEUE_DROP_COOLDOWN));
        assert_eq!(abr.effective_bitrate_kbps(), 2_250);
        // Zero drops never step down.
        assert!(!abr.on_queue_drops_at(0, t0 + Duration::from_secs(2)));
        assert_eq!(abr.effective_bitrate_kbps(), 2_250);
        // Calling public `on_queue_drop()` twice back-to-back also coalesces.
        let mut abr2 = AbrController::new(4_000, 30, 6);
        abr2.on_queue_drop();
        abr2.on_queue_drop();
        assert_eq!(abr2.effective_bitrate_kbps(), 3_000);
    }

    #[test]
    fn abr_fast_recovery_from_trough_under_relay_queue() {
        let mut abr = AbrController::new(4_000, 30, 6);
        for _ in 0..15 {
            abr.on_stats(delay_report(550, 25));
        }
        assert_eq!(abr.effective_bitrate_kbps(), codec::MIN_BITRATE_KBPS);
        assert_eq!(abr.effective_fps(), 6);

        // Under typical 5G + relay jitter (55 ms queue, +2 ms trend), bitrate must
        // climb smoothly from 500 kbps to >= 2000 kbps within 10 reports (5 s).
        for _ in 0..10 {
            abr.on_stats(delay_report(55, 2));
        }
        assert!(
            abr.effective_bitrate_kbps() >= 2_000,
            "expected >= 2000 kbps within 10 relay reports, got {}",
            abr.effective_bitrate_kbps()
        );

        // Under an excellent link (< 40 ms queue, 0 loss), recovery from 500 kbps
        // is even faster: reaches >= 2500 kbps within 9 reports (4.5 s).
        let mut fast = AbrController::new(4_000, 30, 6);
        for _ in 0..15 {
            fast.on_stats(delay_report(550, 25));
        }
        assert_eq!(fast.effective_bitrate_kbps(), codec::MIN_BITRATE_KBPS);
        for _ in 0..9 {
            fast.on_stats(delay_report(15, 0));
        }
        assert!(
            fast.effective_bitrate_kbps() >= 2_500,
            "expected >= 2500 kbps within 9 excellent reports, got {}",
            fast.effective_bitrate_kbps()
        );
    }

    #[test]
    fn clarity_refresh_triggers_after_trough_recovery_and_respects_cooldown() {
        let t0 = Instant::now();
        // No low-bitrate trough recorded -> never trigger.
        assert!(!should_trigger_clarity_refresh(None, 3_000, None, t0));
        // Still below minimum recovered bitrate (1500 kbps) -> wait.
        assert!(!should_trigger_clarity_refresh(Some(500), 1_400, None, t0));
        // Gain above trough below +500 kbps -> wait.
        assert!(!should_trigger_clarity_refresh(
            Some(1_200),
            1_600,
            None,
            t0
        ));
        // Recovered past both thresholds -> trigger.
        assert!(should_trigger_clarity_refresh(Some(500), 1_500, None, t0));
        assert!(should_trigger_clarity_refresh(Some(1_200), 1_700, None, t0));
        // Inside 2 s cooldown -> suppress repeat trigger.
        assert!(!should_trigger_clarity_refresh(
            Some(500),
            2_500,
            Some(t0),
            t0 + Duration::from_millis(1_999)
        ));
        // At/after 2 s cooldown -> allow next refresh if a new trough occurs.
        assert!(should_trigger_clarity_refresh(
            Some(500),
            2_500,
            Some(t0),
            t0 + CLARITY_REFRESH_COOLDOWN
        ));
    }

    #[test]
    fn abr_low_bitrate_protects_per_frame_clarity_before_raising_fps() {
        // Stepping down at or below 1800 kbps lowers FPS right away so per-frame
        // bit budget stays high enough for sharp text.
        let mut abr = AbrController::new_with_initial_bitrate(4_000, 2_200, 30, 6);
        abr.on_stats(delay_report(550, 0));
        assert_eq!(abr.effective_bitrate_kbps(), 1_716);
        assert_eq!(
            abr.effective_fps(),
            15,
            "dropping to 1716 kbps (<= 1800) must immediately step FPS down"
        );

        // Drive to the 500 kbps / 6 fps floor, then recover under 55 ms relay queue.
        for _ in 0..12 {
            abr.on_stats(delay_report(550, 20));
        }
        assert_eq!(abr.effective_bitrate_kbps(), codec::MIN_BITRATE_KBPS);
        assert_eq!(abr.effective_fps(), 6);

        // While bitrate is <= 1500 kbps, FPS must remain at 6 fps instead of
        // jumping back to 10/15/30 fps and diluting bits per frame.
        for _ in 0..15 {
            abr.on_stats(delay_report(55, 0));
            if abr.effective_bitrate_kbps() <= 1_500 {
                assert_eq!(
                    abr.effective_fps(),
                    6,
                    "must keep 6 fps while bitrate={} kbps <= 1500",
                    abr.effective_bitrate_kbps()
                );
            }
        }
        assert_eq!(
            abr.effective_fps(),
            30,
            "FPS recovers to target once bitrate rises well above 1600 kbps"
        );

        // If the user explicitly configured a low ceiling (< 1600 kbps), FPS still
        // recovers once bitrate reaches that ceiling.
        let mut low_ceiling = AbrController::new(1_200, 30, 6);
        for _ in 0..10 {
            low_ceiling.on_stats(delay_report(550, 20));
        }
        assert_eq!(low_ceiling.effective_fps(), 6);
        for _ in 0..15 {
            low_ceiling.on_stats(delay_report(15, 0));
        }
        assert_eq!(low_ceiling.effective_bitrate_kbps(), 1_200);
        assert_eq!(low_ceiling.effective_fps(), 30);
    }
}
