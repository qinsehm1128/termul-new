//! Latest cursor location in Quartz display-relative coordinates, and the
//! `separateV1` datagram gate (T6 / T15).
use serde::Serialize;

/// Frozen v1 shape list; the 0x17 datagram carries the index into this list.
pub(crate) const SHAPES: [&str; 8] = [
    "arrow",
    "iBeam",
    "crosshair",
    "pointingHand",
    "openHand",
    "closedHand",
    "resizeHorizontal",
    "resizeVertical",
];

pub(crate) fn shape_name(index: u8) -> &'static str {
    SHAPES.get(usize::from(index)).copied().unwrap_or("arrow")
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub(crate) struct Sample {
    pub u: f64,
    pub v: f64,
    pub visible: bool,
    pub shape: &'static str,
}

/// Quantized wire form of a sample (what the 0x17 datagram carries).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Quantized {
    pub u: u16,
    pub v: u16,
    pub visible: bool,
    pub shape: u8,
}

impl From<Sample> for Quantized {
    fn from(sample: Sample) -> Self {
        Self {
            u: (sample.u.clamp(0.0, 1.0) * f64::from(u16::MAX)).round() as u16,
            v: (sample.v.clamp(0.0, 1.0) * f64::from(u16::MAX)).round() as u16,
            visible: sample.visible,
            shape: SHAPES
                .iter()
                .position(|name| *name == sample.shape)
                .unwrap_or(0) as u8,
        }
    }
}

fn normalize(x: f64, y: f64, left: f64, top: f64, w: f64, h: f64, shape: u8) -> Option<Sample> {
    if ![x, y, left, top, w, h].into_iter().all(f64::is_finite) || w <= 0.0 || h <= 0.0 {
        return None;
    }
    let u = (x - left) / w;
    let v = (y - top) / h;
    Some(Sample {
        u: u.clamp(0.0, 1.0),
        v: v.clamp(0.0, 1.0),
        visible: (0.0..1.0).contains(&u) && (0.0..1.0).contains(&v),
        shape: shape_name(shape),
    })
}

/// The system cursor's shape on the main thread (`NSCursor.currentSystemCursor`
/// mapped to the v1 list; anything unrecognised is `arrow`). Only the shape
/// index is read — no cursor bitmap is ever transmitted.
fn system_shape() -> u8 {
    #[cfg(all(target_os = "macos", not(sck_missing)))]
    {
        extern "C" {
            fn se_desktop_cursor_shape() -> u8;
        }
        let shape = unsafe { se_desktop_cursor_shape() };
        if shape > 7 {
            0
        } else {
            shape
        }
    }
    #[cfg(not(all(target_os = "macos", not(sck_missing))))]
    {
        0
    }
}

pub(crate) fn sample(display: &str) -> Option<Sample> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::c_void;
        #[repr(C)]
        struct Point {
            x: f64,
            y: f64,
        }
        #[repr(C)]
        struct Rect {
            origin: Point,
            width: f64,
            height: f64,
        }
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGEventCreate(source: *const c_void) -> *const c_void;
            fn CGEventGetLocation(event: *const c_void) -> Point;
            fn CGDisplayBounds(display: u32) -> Rect;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            fn CFRelease(value: *const c_void);
        }
        let id = super::sck::parse_display_id(display)?;
        // The event is local-only, never posted; CoreGraphics owns the global geometry.
        unsafe {
            let event = CGEventCreate(std::ptr::null());
            if event.is_null() {
                return None;
            }
            let point = CGEventGetLocation(event);
            CFRelease(event);
            let bounds = CGDisplayBounds(id);
            normalize(
                point.x,
                point.y,
                bounds.origin.x,
                bounds.origin.y,
                bounds.width,
                bounds.height,
                system_shape(),
            )
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = display;
        None
    }
}

/// How often the reliable `cursor_state` may be sent (T6: ≤15 Hz, latest only).
pub(crate) const RELIABLE_INTERVAL_MS: u64 = 67;
/// `separateV1` datagram: at most 60 Hz, only on change, and a visibility
/// refresh at least every 250 ms so a client that missed a packet recovers.
pub(crate) const DATAGRAM_MIN_INTERVAL_MS: u64 = 16;
pub(crate) const DATAGRAM_REFRESH_MS: u64 = 250;

/// Change/refresh gate for the 0x17 cursor datagram. Pure so the cadence is
/// unit-testable: a sample is sent when it differs from the last one, or when
/// the refresh interval elapsed, and never faster than the minimum interval.
#[derive(Debug, Default)]
pub(crate) struct CursorGate {
    last: Option<(Quantized, u64)>,
    last_sent_at: Option<u64>,
}

impl CursorGate {
    /// `now_ms` is a monotonic clock. Returns the quantized sample to send.
    pub(crate) fn admit(&mut self, sample: Sample, now_ms: u64) -> Option<Quantized> {
        let quantized = Quantized::from(sample);
        if let Some(sent_at) = self.last_sent_at {
            if now_ms.saturating_sub(sent_at) < DATAGRAM_MIN_INTERVAL_MS {
                return None;
            }
        }
        let changed = self.last.is_none_or(|(previous, _)| previous != quantized);
        let refresh_due = self
            .last
            .is_some_and(|(_, at)| now_ms.saturating_sub(at) >= DATAGRAM_REFRESH_MS);
        if !changed && !refresh_due {
            return None;
        }
        self.last = Some((quantized, now_ms));
        self.last_sent_at = Some(now_ms);
        Some(quantized)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quartz_points_include_negative_origins_and_exclude_display_seams() {
        let inside = normalize(-450., 300., -600., 0., 600., 1200., 0).unwrap();
        assert_eq!((inside.u, inside.v, inside.visible), (0.25, 0.25, true));
        let outside = normalize(0., 300., -600., 0., 600., 1200., 0).unwrap();
        assert_eq!((outside.u, outside.v, outside.visible), (1.0, 0.25, false));
        assert!(normalize(0., 0., 0., 0., 0., 1., 0).is_none());
    }

    #[test]
    fn shapes_round_trip_between_names_and_wire_indices() {
        for (index, name) in SHAPES.iter().enumerate() {
            assert_eq!(shape_name(index as u8), *name);
        }
        // Anything outside the list is an arrow, never an arbitrary index.
        assert_eq!(shape_name(8), "arrow");
        assert_eq!(shape_name(255), "arrow");
        let sample = Sample {
            u: 0.5,
            v: 0.25,
            visible: true,
            shape: "iBeam",
        };
        let wire = Quantized::from(sample);
        assert_eq!(
            (wire.u, wire.v, wire.visible, wire.shape),
            (32768, 16384, true, 1)
        );
        // Coordinates outside the display clamp to the wire range.
        let clamped = Quantized::from(Sample {
            u: 1.7,
            v: -0.2,
            visible: false,
            shape: "arrow",
        });
        assert_eq!((clamped.u, clamped.v), (u16::MAX, 0));
    }

    /// RV-010: the 15-byte datagram carries exactly the quantized sample.
    #[test]
    fn cursor_datagram_encodes_quantized_sample_in_fifteen_bytes() {
        let wire = Quantized::from(Sample {
            u: 0.5,
            v: 0.25,
            visible: true,
            shape: "pointingHand",
        });
        let bytes = se_transport::encode_desktop_cursor(se_transport::DesktopCursor {
            epoch: 4,
            seq: 9,
            u: wire.u,
            v: wire.v,
            visible: wire.visible,
            shape: wire.shape,
        })
        .unwrap();
        assert_eq!(bytes.len(), se_transport::DESKTOP_CURSOR_LEN);
        let decoded = se_transport::decode_desktop_cursor(&bytes).unwrap();
        assert_eq!((decoded.u, decoded.v, decoded.shape), (32768, 16384, 3));
    }

    #[test]
    fn cursor_datagram_gate_is_change_driven_rate_limited_and_refreshed() {
        let mut gate = CursorGate::default();
        let moved = |u: f64| Sample {
            u,
            v: 0.5,
            visible: true,
            shape: "arrow",
        };
        // First sample always goes out.
        assert_eq!(gate.admit(moved(0.1), 0).map(|q| q.u), Some(6554));
        // Unchanged and inside the refresh window: nothing.
        assert!(gate.admit(moved(0.1), 100).is_none());
        // Changed but too soon (15 ms later, minimum is 16 ms): suppressed.
        assert!(gate.admit(moved(0.2), 15).is_none());
        // Changed after the minimum interval: sent.
        assert_eq!(gate.admit(moved(0.2), 16).map(|q| q.u), Some(13107));
        // Unchanged for 250 ms: refreshed even though nothing moved.
        assert!(gate.admit(moved(0.2), 200).is_none());
        assert_eq!(gate.admit(moved(0.2), 266).map(|q| q.u), Some(13107));
        // Visibility changes count as changes.
        let hidden = Sample {
            u: 0.2,
            v: 0.5,
            visible: false,
            shape: "arrow",
        };
        assert_eq!(gate.admit(hidden, 282).map(|q| q.visible), Some(false));
        // Never faster than 60 Hz even with constant motion.
        let mut fast = CursorGate::default();
        assert!(fast.admit(moved(0.0), 1000).is_some());
        for (i, dt) in [1u64, 2, 3, 5, 8, 10, 15].into_iter().enumerate() {
            let now = 1000 + dt;
            assert!(
                fast.admit(moved(0.3 + i as f64 * 0.01), now).is_none(),
                "sent at +{dt} ms"
            );
        }
        assert!(fast.admit(moved(0.9), 1016).is_some());
    }

    /// The real macOS shape probe returns a valid v1 index for whatever the
    /// user currently hovers (unknown shapes collapse to arrow).
    #[cfg(all(target_os = "macos", not(sck_missing)))]
    #[test]
    fn system_cursor_shape_probe_returns_a_v1_index() {
        let shape = system_shape();
        assert!(shape <= 7);
        assert!(SHAPES.contains(&shape_name(shape)));
    }
}
