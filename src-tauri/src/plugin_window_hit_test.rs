//! Region-based click-through hit-testing for transparent floating plugin windows.
//!
//! Transparent desktop windows with `set_ignore_cursor_events(true)` stop
//! receiving DOM hover/click events on macOS. This module maintains a single
//! lightweight shared polling thread (active only while at least one floating
//! window has non-empty hit rects) that samples the cursor in logical screen
//! coordinates without requiring Accessibility or Input Monitoring permissions
//! and toggles `set_ignore_cursor_events` only when the inside/outside state
//! actually changes.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

pub const MAX_HIT_RECTS: usize = 32;
pub const POLL_INTERVAL_ACTIVE_MS: u64 = 35;
pub const POLL_INTERVAL_IDLE_MS: u64 = 120;
pub const IDLE_BACKOFF_AFTER_MS: u64 = 400;
const POINTER_MOVE_EPSILON: f64 = 0.25;

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Validates a list of logical-coordinate hit rectangles.
pub fn validate_hit_rects(rects: &[HitRect]) -> Result<(), &'static str> {
    if rects.len() > MAX_HIT_RECTS {
        return Err("Too many hit rectangles");
    }
    for rect in rects {
        if !rect.x.is_finite()
            || !rect.y.is_finite()
            || !rect.width.is_finite()
            || !rect.height.is_finite()
            || rect.width < 0.0
            || rect.height < 0.0
        {
            return Err("Invalid hit rectangle");
        }
    }
    Ok(())
}

/// Flips a macOS Cocoa bottom-left Y coordinate into top-left logical screen
/// coordinates using the primary screen height in points.
pub fn flip_cocoa_y(cocoa_y: f64, primary_screen_height: f64) -> f64 {
    primary_screen_height - cocoa_y
}

/// Converts a Cocoa bottom-left logical point into top-left logical screen
/// coordinates.
pub fn cocoa_to_top_left(cocoa_x: f64, cocoa_y: f64, primary_screen_height: f64) -> (f64, f64) {
    (cocoa_x, flip_cocoa_y(cocoa_y, primary_screen_height))
}

/// Returns true when `(local_x, local_y)` lies inside the half-open rect
/// `[x, x + width) x [y, y + height)`.
pub fn point_in_hit_rect(local_x: f64, local_y: f64, rect: &HitRect) -> bool {
    if !local_x.is_finite() || !local_y.is_finite() || rect.width <= 0.0 || rect.height <= 0.0 {
        return false;
    }
    local_x >= rect.x
        && local_x < rect.x + rect.width
        && local_y >= rect.y
        && local_y < rect.y + rect.height
}

/// Returns true when the global pointer `(pointer_x, pointer_y)` falls inside
/// any rect of a window positioned at `(win_x, win_y)` (all logical coords).
pub fn point_in_any_hit_rect(
    pointer_x: f64,
    pointer_y: f64,
    win_x: f64,
    win_y: f64,
    rects: &[HitRect],
) -> bool {
    if !pointer_x.is_finite() || !pointer_y.is_finite() || !win_x.is_finite() || !win_y.is_finite()
    {
        return false;
    }
    let local_x = pointer_x - win_x;
    let local_y = pointer_y - win_y;
    rects
        .iter()
        .any(|rect| point_in_hit_rect(local_x, local_y, rect))
}

/// Deduplicates OS `set_ignore_cursor_events` transitions. Returns
/// `Some(desired_ignored)` only when the boolean actually changes.
pub fn next_ignore_transition(last_ignored: Option<bool>, pointer_inside: bool) -> Option<bool> {
    let desired_ignored = !pointer_inside;
    if last_ignored == Some(desired_ignored) {
        None
    } else {
        Some(desired_ignored)
    }
}

/// Adaptive polling cadence: 35ms while active, backing off to 120ms once the
/// cursor has stayed stationary for at least 400ms.
pub fn compute_poll_interval_ms(idle_elapsed_ms: u64) -> u64 {
    if idle_elapsed_ms >= IDLE_BACKOFF_AFTER_MS {
        POLL_INTERVAL_IDLE_MS
    } else {
        POLL_INTERVAL_ACTIVE_MS
    }
}

fn pointer_moved(previous: Option<(f64, f64)>, current: Option<(f64, f64)>) -> bool {
    match (previous, current) {
        (Some((px, py)), Some((cx, cy))) => {
            (cx - px).abs() > POINTER_MOVE_EPSILON || (cy - py).abs() > POINTER_MOVE_EPSILON
        }
        (None, Some(_)) => true,
        _ => false,
    }
}

#[derive(Debug, Clone)]
struct TrackedWindow {
    rects: Vec<HitRect>,
    last_ignored: Option<bool>,
    generation: u64,
}

#[derive(Default)]
struct HitTestInner {
    windows: HashMap<String, TrackedWindow>,
    worker_running: bool,
    next_generation: u64,
}

#[derive(Clone, Default)]
pub struct PluginHitTestState {
    inner: Arc<Mutex<HitTestInner>>,
}

impl PluginHitTestState {
    /// Registers or clears hit rects for `label`, spawning the shared polling
    /// thread on demand when transitioning from 0 to >=1 active windows.
    /// Returns the number of active rects stored for `label`.
    pub fn set_rects(&self, app: &tauri::AppHandle, label: &str, rects: Vec<HitRect>) -> usize {
        let (count, should_spawn) = self.update_rects_locked(label, rects);
        if should_spawn {
            let app_handle = app.clone();
            let state = self.clone();
            if let Err(error) = std::thread::Builder::new()
                .name("plugin-window-hit-test".to_string())
                .spawn(move || poll_loop(app_handle, state))
            {
                log::warn!(
                    target: "se_manager::core",
                    "operation=plugin_window_hit_test_spawn result=FAILED error={error}"
                );
                let mut inner = self
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                inner.worker_running = false;
            }
        }
        count
    }

    fn update_rects_locked(&self, label: &str, rects: Vec<HitRect>) -> (usize, bool) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if rects.is_empty() {
            inner.windows.remove(label);
            return (0, false);
        }
        let count = rects.len();
        inner.next_generation = inner.next_generation.wrapping_add(1);
        let generation = inner.next_generation;
        inner.windows.insert(
            label.to_string(),
            TrackedWindow {
                rects,
                last_ignored: None,
                generation,
            },
        );
        let should_spawn = if !inner.worker_running {
            inner.worker_running = true;
            true
        } else {
            false
        };
        (count, should_spawn)
    }

    /// Stops region hit-testing for a single floating window.
    pub fn clear_window(&self, label: &str) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.windows.remove(label);
    }

    /// Stops region hit-testing for all floating windows.
    pub fn clear_all(&self) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.windows.clear();
    }

    /// Returns the number of tracked windows (primarily for diagnostics/tests).
    pub fn tracked_window_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .windows
            .len()
    }

    /// Returns the stored rects for `label`, if any.
    pub fn rects_for(&self, label: &str) -> Option<Vec<HitRect>> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .windows
            .get(label)
            .map(|entry| entry.rects.clone())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use objc2::encode::{Encode, Encoding, RefEncode};
    use objc2::msg_send;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject};

    #[repr(C)]
    #[derive(Debug, Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Debug, Clone, Copy)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Debug, Clone, Copy)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    unsafe impl Encode for CGPoint {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }
    unsafe impl RefEncode for CGPoint {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
    }
    unsafe impl Encode for CGSize {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }
    unsafe impl RefEncode for CGSize {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
    }
    unsafe impl Encode for CGRect {
        const ENCODING: Encoding =
            Encoding::Struct("CGRect", &[CGPoint::ENCODING, CGSize::ENCODING]);
    }
    unsafe impl RefEncode for CGRect {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
    }

    /// Queries the global cursor location via Cocoa `NSEvent::mouseLocation()`
    /// and flips Cocoa bottom-left Y using `NSScreen.screens[0].frame.size.height`.
    /// Requires zero Accessibility or Input Monitoring permissions.
    pub fn query_global_cursor_logical(fallback_primary_height: Option<f64>) -> Option<(f64, f64)> {
        autoreleasepool(|_| unsafe {
            let ns_event = AnyClass::get(c"NSEvent")?;
            let location: CGPoint = msg_send![ns_event, mouseLocation];
            if !location.x.is_finite() || !location.y.is_finite() {
                return None;
            }
            let primary_h = primary_screen_height().or(fallback_primary_height)?;
            if !primary_h.is_finite() || primary_h <= 0.0 {
                return None;
            }
            Some(super::cocoa_to_top_left(location.x, location.y, primary_h))
        })
    }

    unsafe fn primary_screen_height() -> Option<f64> {
        let ns_screen = AnyClass::get(c"NSScreen")?;
        let screens: *mut AnyObject = msg_send![ns_screen, screens];
        if screens.is_null() {
            return None;
        }
        let count: usize = msg_send![screens, count];
        if count == 0 {
            return None;
        }
        let primary: *mut AnyObject = msg_send![screens, objectAtIndex: 0usize];
        if primary.is_null() {
            return None;
        }
        let frame: CGRect = msg_send![primary, frame];
        if frame.size.height.is_finite() && frame.size.height > 0.0 {
            Some(frame.size.height)
        } else {
            None
        }
    }
}

#[cfg(target_os = "macos")]
fn fallback_primary_monitor_height(app: &tauri::AppHandle) -> Option<f64> {
    let primary = app.primary_monitor().ok()??;
    let scale = primary.scale_factor();
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    Some(primary.size().height as f64 / scale)
}

/// Queries the global cursor location in logical top-left screen coordinates
/// without requiring macOS Accessibility or Input Monitoring permissions.
/// - macOS: uses Cocoa `NSEvent::mouseLocation()` flipped against primary screen height.
/// - Windows/Linux: uses Tauri's `app.cursor_position()` scaled by the target monitor's scale factor.
pub(crate) fn query_global_cursor_logical(
    app: &tauri::AppHandle,
    fallback_window: Option<&tauri::WebviewWindow>,
) -> Option<(f64, f64)> {
    #[cfg(target_os = "macos")]
    {
        let _ = fallback_window;
        macos::query_global_cursor_logical(fallback_primary_monitor_height(app))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let scale = fallback_window
            .and_then(|w| w.scale_factor().ok())
            .or_else(|| {
                app.primary_monitor()
                    .ok()
                    .flatten()
                    .map(|m| m.scale_factor())
            })
            .filter(|s| s.is_finite() && *s > 0.0)
            .unwrap_or(1.0);
        let pos = app
            .cursor_position()
            .ok()
            .or_else(|| fallback_window.and_then(|w| w.cursor_position().ok()))?;
        if !pos.x.is_finite() || !pos.y.is_finite() {
            return None;
        }
        Some((pos.x / scale, pos.y / scale))
    }
}

fn logical_window_origin(window: &tauri::WebviewWindow) -> Option<(f64, f64)> {
    let scale = window
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let pos = window.outer_position().ok()?;
    Some((pos.x as f64 / scale, pos.y as f64 / scale))
}

#[cfg(not(target_os = "macos"))]
fn fallback_window_cursor_logical(window: &tauri::WebviewWindow) -> Option<(f64, f64)> {
    let scale = window
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let pos = window.cursor_position().ok()?;
    Some((pos.x / scale, pos.y / scale))
}

fn poll_loop(app: tauri::AppHandle, state: PluginHitTestState) {
    let mut last_pointer: Option<(f64, f64)> = None;
    let mut unchanged_since = Instant::now();

    loop {
        let snapshot: Vec<(String, Vec<HitRect>, Option<bool>, u64)> = {
            let mut inner = state
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if inner.windows.is_empty() {
                inner.worker_running = false;
                return;
            }
            inner
                .windows
                .iter()
                .map(|(label, entry)| {
                    (
                        label.clone(),
                        entry.rects.clone(),
                        entry.last_ignored,
                        entry.generation,
                    )
                })
                .collect()
        };

        #[cfg(target_os = "macos")]
        let global_pointer =
            macos::query_global_cursor_logical(fallback_primary_monitor_height(&app));
        #[cfg(not(target_os = "macos"))]
        let mut global_pointer: Option<(f64, f64)> = None;

        let mut pruned: Vec<String> = Vec::new();
        let mut updates: Vec<(String, u64, bool)> = Vec::new();

        for (label, rects, last_ignored, generation) in snapshot {
            let Some(window) = app.get_webview_window(&label) else {
                pruned.push(label);
                continue;
            };

            #[cfg(target_os = "macos")]
            let pointer = global_pointer;
            #[cfg(not(target_os = "macos"))]
            let pointer = {
                let p = fallback_window_cursor_logical(&window);
                if global_pointer.is_none() {
                    global_pointer = p;
                }
                p
            };

            let Some((px, py)) = pointer else {
                continue;
            };
            let Some((win_x, win_y)) = logical_window_origin(&window) else {
                continue;
            };

            let inside = point_in_any_hit_rect(px, py, win_x, win_y, &rects);
            if let Some(desired_ignored) = next_ignore_transition(last_ignored, inside) {
                if let Err(error) = window.set_ignore_cursor_events(desired_ignored) {
                    log::debug!(
                        target: "se_manager::core",
                        "operation=plugin_window_hit_test_toggle label={label} ignored={desired_ignored} error={error}"
                    );
                } else {
                    updates.push((label, generation, desired_ignored));
                }
            }
        }

        {
            let mut inner = state
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for label in pruned {
                inner.windows.remove(&label);
            }
            for (label, generation, ignored) in updates {
                if let Some(entry) = inner.windows.get_mut(&label) {
                    if entry.generation == generation {
                        entry.last_ignored = Some(ignored);
                    }
                }
            }
            if inner.windows.is_empty() {
                inner.worker_running = false;
                return;
            }
        }

        if pointer_moved(last_pointer, global_pointer) {
            last_pointer = global_pointer;
            unchanged_since = Instant::now();
        }
        let idle_ms = unchanged_since.elapsed().as_millis().min(u64::MAX as u128) as u64;
        let sleep_ms = compute_poll_interval_ms(idle_ms);
        std::thread::sleep(Duration::from_millis(sleep_ms));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cocoa_y_flip_converts_bottom_left_to_top_left_coordinates() {
        // Primary screen 900pt tall:
        // Cocoa y=900 (top edge) -> top-left y=0
        assert_eq!(flip_cocoa_y(900.0, 900.0), 0.0);
        // Cocoa y=0 (bottom edge) -> top-left y=900
        assert_eq!(flip_cocoa_y(0.0, 900.0), 900.0);
        // Cocoa y=250 -> top-left y=650
        assert_eq!(cocoa_to_top_left(420.0, 250.0, 900.0), (420.0, 650.0));
        // Secondary display positioned above primary can yield cocoa_y > primary_h (negative top-left Y)
        assert_eq!(cocoa_to_top_left(100.0, 1050.0, 900.0), (100.0, -150.0));
        // Secondary display positioned below primary can yield negative cocoa_y
        assert_eq!(cocoa_to_top_left(100.0, -120.0, 900.0), (100.0, 1020.0));
    }

    #[test]
    fn single_rect_containment_uses_half_open_bounds_and_rejects_empty_rects() {
        let rect = HitRect {
            x: 10.0,
            y: 20.0,
            width: 80.0,
            height: 60.0,
        };
        // Inclusive lower edges
        assert!(point_in_hit_rect(10.0, 20.0, &rect));
        assert!(point_in_hit_rect(50.0, 50.0, &rect));
        assert!(point_in_hit_rect(89.99, 79.99, &rect));
        // Exclusive upper edges and outside
        assert!(!point_in_hit_rect(90.0, 50.0, &rect));
        assert!(!point_in_hit_rect(50.0, 80.0, &rect));
        assert!(!point_in_hit_rect(9.99, 50.0, &rect));
        assert!(!point_in_hit_rect(50.0, 19.99, &rect));
        // Non-finite inputs
        assert!(!point_in_hit_rect(f64::NAN, 50.0, &rect));
        assert!(!point_in_hit_rect(50.0, f64::INFINITY, &rect));

        // Zero-width or zero-height rects never match
        let zero_w = HitRect {
            x: 10.0,
            y: 20.0,
            width: 0.0,
            height: 60.0,
        };
        let zero_h = HitRect {
            x: 10.0,
            y: 20.0,
            width: 80.0,
            height: 0.0,
        };
        assert!(!point_in_hit_rect(10.0, 20.0, &zero_w));
        assert!(!point_in_hit_rect(10.0, 20.0, &zero_h));
    }

    #[test]
    fn multi_rect_union_checks_relative_to_window_origin() {
        let rects = [
            HitRect {
                x: 8.0,
                y: 8.0,
                width: 80.0,
                height: 80.0,
            },
            HitRect {
                x: 110.0,
                y: 20.0,
                width: 40.0,
                height: 30.0,
            },
        ];
        // Window sits at (1000, 500)
        // Inside first rect: global (1020, 520) -> local (20, 20)
        assert!(point_in_any_hit_rect(1020.0, 520.0, 1000.0, 500.0, &rects));
        // Inside second rect: global (1120, 535) -> local (120, 35)
        assert!(point_in_any_hit_rect(1120.0, 535.0, 1000.0, 500.0, &rects));
        // In the transparent gap between rects: global (1095, 530) -> local (95, 30)
        assert!(!point_in_any_hit_rect(1095.0, 530.0, 1000.0, 500.0, &rects));
        // Outside window completely
        assert!(!point_in_any_hit_rect(999.0, 520.0, 1000.0, 500.0, &rects));
        // Empty rect slice never hits
        assert!(!point_in_any_hit_rect(1020.0, 520.0, 1000.0, 500.0, &[]));
    }

    #[test]
    fn state_change_deduplication_only_emits_transitions() {
        // Initial evaluation always emits
        assert_eq!(next_ignore_transition(None, true), Some(false));
        assert_eq!(next_ignore_transition(None, false), Some(true));

        // Same state is suppressed (no redundant OS call)
        assert_eq!(next_ignore_transition(Some(false), true), None);
        assert_eq!(next_ignore_transition(Some(true), false), None);

        // Opposite state emits transition
        assert_eq!(next_ignore_transition(Some(false), false), Some(true));
        assert_eq!(next_ignore_transition(Some(true), true), Some(false));
    }

    #[test]
    fn empty_rect_update_clears_window_and_does_not_request_spawn() {
        let state = PluginHitTestState::default();
        let rect = HitRect {
            x: 0.0,
            y: 0.0,
            width: 96.0,
            height: 96.0,
        };

        // First non-empty registration marks worker_running and requests spawn
        let (count, should_spawn) = state.update_rects_locked("plugin-floating", vec![rect]);
        assert_eq!(count, 1);
        assert!(should_spawn);
        assert_eq!(state.tracked_window_count(), 1);
        assert_eq!(state.rects_for("plugin-floating"), Some(vec![rect]));

        // Second window reuses existing running worker
        let (count2, should_spawn2) =
            state.update_rects_locked("plugin-floating--abcd1234--bubble", vec![rect]);
        assert_eq!(count2, 1);
        assert!(!should_spawn2);
        assert_eq!(state.tracked_window_count(), 2);

        // Empty rects clears only that window
        let (count_empty, spawn_empty) = state.update_rects_locked("plugin-floating", vec![]);
        assert_eq!(count_empty, 0);
        assert!(!spawn_empty);
        assert_eq!(state.tracked_window_count(), 1);
        assert_eq!(state.rects_for("plugin-floating"), None);

        // clear_all removes remaining windows
        state.clear_all();
        assert_eq!(state.tracked_window_count(), 0);
    }

    #[test]
    fn validation_rejects_excess_negative_or_non_finite_rects() {
        let valid = vec![
            HitRect {
                x: 0.0,
                y: 0.0,
                width: 96.0,
                height: 96.0,
            };
            MAX_HIT_RECTS
        ];
        assert!(validate_hit_rects(&valid).is_ok());
        assert!(validate_hit_rects(&[]).is_ok());

        let too_many = vec![
            HitRect {
                x: 0.0,
                y: 0.0,
                width: 10.0,
                height: 10.0,
            };
            MAX_HIT_RECTS + 1
        ];
        assert!(validate_hit_rects(&too_many).is_err());

        for bad in [
            HitRect {
                x: 0.0,
                y: 0.0,
                width: -1.0,
                height: 10.0,
            },
            HitRect {
                x: 0.0,
                y: 0.0,
                width: 10.0,
                height: -0.1,
            },
            HitRect {
                x: f64::NAN,
                y: 0.0,
                width: 10.0,
                height: 10.0,
            },
            HitRect {
                x: 0.0,
                y: f64::INFINITY,
                width: 10.0,
                height: 10.0,
            },
        ] {
            assert!(validate_hit_rects(&[bad]).is_err());
        }
    }

    #[test]
    fn adaptive_poll_interval_backs_off_after_idle_threshold() {
        assert_eq!(compute_poll_interval_ms(0), POLL_INTERVAL_ACTIVE_MS);
        assert_eq!(compute_poll_interval_ms(399), POLL_INTERVAL_ACTIVE_MS);
        assert_eq!(compute_poll_interval_ms(400), POLL_INTERVAL_IDLE_MS);
        assert_eq!(compute_poll_interval_ms(5_000), POLL_INTERVAL_IDLE_MS);

        assert!(pointer_moved(None, Some((10.0, 20.0))));
        assert!(!pointer_moved(Some((10.0, 20.0)), Some((10.1, 20.1))));
        assert!(pointer_moved(Some((10.0, 20.0)), Some((11.0, 20.0))));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_cocoa_cursor_query_runs_without_panic_or_encoding_mismatch() {
        // Exercises objc2 NSEvent::mouseLocation() and NSScreen.screens[0].frame
        // under debug_assertions so any ObjC type encoding mismatch fails fast.
        let pos = macos::query_global_cursor_logical(Some(900.0));
        if let Some((x, y)) = pos {
            assert!(x.is_finite() && y.is_finite());
        }
    }
}
