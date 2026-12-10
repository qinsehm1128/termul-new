//! Revisioned, prompt-free facts about the currently logged-in host desktop.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;

const WAKE_COOLDOWN: Duration = Duration::from_millis(1500);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum State {
    Ready,
    Locked,
    Sleeping,
    Waking,
    PermissionsMissing,
    Unsupported,
    Unknown,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    pub revision: u64,
    pub state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<&'static str>,
}

impl Snapshot {
    pub fn blocks_frames(self) -> bool {
        matches!(self.state, State::Locked | State::Sleeping | State::Waking)
    }
}

static LAST: Mutex<Snapshot> = Mutex::new(Snapshot {
    revision: 0,
    state: State::Unknown,
    reason_code: None,
});

fn update(last: &mut Snapshot, state: State, reason_code: Option<&'static str>) -> bool {
    if (last.state, last.reason_code) == (state, reason_code) {
        return false;
    }
    *last = Snapshot {
        revision: last.revision.saturating_add(1),
        state,
        reason_code,
    };
    true
}

pub(crate) fn snapshot() -> Snapshot {
    observe_power();
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let (state, reason) = current();
    if update(&mut last, state, reason) {
        log::info!(
            "operation=desktop_host_state revision={} state={state:?} stable_code={}",
            last.revision,
            reason.unwrap_or("OK")
        );
    }
    *last
}

#[cfg(target_os = "macos")]
fn current() -> (State, Option<&'static str>) {
    use crate::macos_permissions as permissions;
    if let Some(state) = power_state() {
        return (state, None);
    }
    match permissions::desktop_session_locked() {
        Some(true) => (State::Locked, None),
        None => (State::Unsupported, Some("SCREEN_UNSUPPORTED")),
        Some(false) if !permissions::desktop_capture_authorized() => (
            State::PermissionsMissing,
            Some("SCREEN_PERMISSION_REQUIRED"),
        ),
        Some(false) if !super::supported() => (State::Unsupported, Some("SCREEN_UNSUPPORTED")),
        Some(false) => (State::Ready, None),
    }
}

#[cfg(not(target_os = "macos"))]
fn current() -> (State, Option<&'static str>) {
    if super::supported() {
        (State::Ready, None)
    } else {
        (State::Unsupported, Some("SCREEN_UNSUPPORTED"))
    }
}

#[cfg(target_os = "macos")]
static POWER: Mutex<(Option<State>, Option<Instant>)> = Mutex::new((None, None));

#[cfg(target_os = "macos")]
static POWER_REVISION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[cfg(target_os = "macos")]
extern "C" fn power_changed(sleeping: bool) {
    let state = if sleeping {
        State::Sleeping
    } else {
        State::Waking
    };
    *POWER.lock().unwrap_or_else(|e| e.into_inner()) = (Some(state), Some(Instant::now()));
    POWER_REVISION.fetch_add(1, Ordering::AcqRel);
    log::info!("operation=desktop_power_notification state={state:?} stable_code=OK");
}

#[cfg(target_os = "macos")]
pub(crate) fn power_revision() -> u64 {
    observe_power();
    POWER_REVISION.load(Ordering::Acquire)
}

#[cfg(target_os = "macos")]
fn power_state() -> Option<State> {
    let (state, since) = *POWER.lock().unwrap_or_else(|e| e.into_inner());
    // Keep waking distinct long enough for an already connected viewer to observe it.
    if state == Some(State::Waking) && since.is_some_and(|t| t.elapsed().as_secs() >= 2) {
        None
    } else {
        state
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn power_transition() -> bool {
    power_state().is_some()
}

pub(crate) fn observe_power() {
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn se_desktop_observe_power(callback: extern "C" fn(bool));
        }
        static OBSERVER: OnceLock<()> = OnceLock::new();
        OBSERVER.get_or_init(|| {
            // SAFETY: `se_desktop_observe_power` is compiled into libmacos_host_state.a
            // and installs a process-lifetime NSWorkspace observer with a valid `extern "C"` fn.
            unsafe { se_desktop_observe_power(power_changed) }
        });
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    fn se_desktop_is_screensaver_or_display_asleep() -> bool;
    fn se_desktop_wake_display(dismiss_screensaver: bool) -> bool;
    fn se_desktop_set_prevent_display_sleep(active: bool);
}

struct WakeThrottle {
    last_wake: Option<Instant>,
}

impl WakeThrottle {
    const fn new() -> Self {
        Self { last_wake: None }
    }

    fn allow(&mut self, now: Instant, cooldown: Duration) -> bool {
        if self
            .last_wake
            .is_some_and(|prev| now.saturating_duration_since(prev) < cooldown)
        {
            return false;
        }
        self.last_wake = Some(now);
        true
    }
}

static WAKE_THROTTLE: Mutex<WakeThrottle> = Mutex::new(WakeThrottle::new());
static PREVENT_DISPLAY_SLEEP: AtomicBool = AtomicBool::new(false);

fn should_dismiss_screensaver(locked: Option<bool>) -> bool {
    // Fail-closed: only dismiss the screensaver when we positively know the
    // active console session is unlocked (`Some(false)`).
    locked == Some(false)
}

fn session_locked_state() -> Option<bool> {
    #[cfg(target_os = "macos")]
    {
        crate::macos_permissions::desktop_session_locked()
    }
    #[cfg(not(target_os = "macos"))]
    {
        Some(false)
    }
}

fn native_wake_display(dismiss_screensaver: bool) -> bool {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: `se_desktop_wake_display` is linked from libmacos_host_state.a,
        // wraps all ObjC calls in `@autoreleasepool`, and takes only a plain bool.
        unsafe { se_desktop_wake_display(dismiss_screensaver) }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = dismiss_screensaver;
        false
    }
}

fn native_set_prevent_display_sleep(active: bool) {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: `se_desktop_set_prevent_display_sleep` is linked from
        // libmacos_host_state.a, synchronizes its static IOPMAssertionID with
        // `os_unfair_lock`, and takes only a plain bool.
        unsafe { se_desktop_set_prevent_display_sleep(active) }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = active;
    }
}

pub(crate) fn is_screensaver_or_display_asleep() -> bool {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: `se_desktop_is_screensaver_or_display_asleep` is linked from
        // libmacos_host_state.a, wraps ObjC calls in `@autoreleasepool`, and has no pointers.
        unsafe { se_desktop_is_screensaver_or_display_asleep() }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

fn wake_display_if_needed_with<P, L, W>(
    throttle: &Mutex<WakeThrottle>,
    now: Instant,
    reason: &'static str,
    is_asleep_or_screensaver: P,
    locked_state: L,
    wake: W,
) -> bool
where
    P: FnOnce() -> bool,
    L: FnOnce() -> Option<bool>,
    W: FnOnce(bool) -> bool,
{
    if !is_asleep_or_screensaver() {
        return false;
    }
    {
        let mut guard = throttle.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.allow(now, WAKE_COOLDOWN) {
            return false;
        }
    }
    let locked_opt = locked_state();
    let dismiss = should_dismiss_screensaver(locked_opt);
    let locked = !dismiss;
    let woke = wake(dismiss);
    if woke {
        log::info!("operation=desktop_wake_display reason={reason} locked={locked} stable_code=OK");
    }
    woke
}

fn wake_display_now_with<L, W>(reason: &'static str, locked_state: L, wake: W) -> bool
where
    L: FnOnce() -> Option<bool>,
    W: FnOnce(bool) -> bool,
{
    let locked_opt = locked_state();
    let dismiss = should_dismiss_screensaver(locked_opt);
    let locked = !dismiss;
    let woke = wake(dismiss);
    if woke {
        log::info!("operation=desktop_wake_display reason={reason} locked={locked} stable_code=OK");
    }
    woke
}

fn set_prevent_display_sleep_with(
    flag: &AtomicBool,
    active: bool,
    apply: impl FnOnce(bool),
) -> bool {
    if flag.swap(active, Ordering::AcqRel) == active {
        return false;
    }
    apply(active);
    log::info!("operation=desktop_prevent_display_sleep active={active} stable_code=OK");
    true
}

/// Wakes a sleeping display or dismisses an unlocked screensaver with a 1500ms cooldown.
pub(crate) fn wake_display_if_needed(reason: &'static str) -> bool {
    wake_display_if_needed_with(
        &WAKE_THROTTLE,
        Instant::now(),
        reason,
        is_screensaver_or_display_asleep,
        session_locked_state,
        native_wake_display,
    )
}

/// Unconditionally declares user activity to light up the display.
/// Dismisses the screensaver only when the session is confirmed unlocked.
pub(crate) fn wake_display_now(reason: &'static str) -> bool {
    wake_display_now_with(reason, session_locked_state, native_wake_display)
}

/// Holds or releases `kIOPMAssertionTypePreventUserIdleDisplaySleep` on state transitions.
pub(crate) fn set_prevent_display_sleep(active: bool) {
    set_prevent_display_sleep_with(
        &PREVENT_DISPLAY_SLEEP,
        active,
        native_set_prevent_display_sleep,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revisions_change_only_on_observed_transitions() {
        let mut last = Snapshot {
            revision: 0,
            state: State::Unknown,
            reason_code: None,
        };
        for state in [
            State::Ready,
            State::Locked,
            State::Sleeping,
            State::Waking,
            State::Ready,
        ] {
            assert!(update(&mut last, state, None));
            assert!(!update(&mut last, state, None));
        }
        assert_eq!(
            serde_json::to_string(&last).unwrap(),
            r#"{"revision":5,"state":"ready"}"#
        );
    }

    #[test]
    fn dismiss_screensaver_requires_confirmed_unlocked_session() {
        assert!(should_dismiss_screensaver(Some(false)));
        assert!(!should_dismiss_screensaver(Some(true)));
        assert!(!should_dismiss_screensaver(None));
    }

    #[test]
    fn wake_display_if_needed_respects_cooldown_and_skips_when_awake() {
        let throttle = Mutex::new(WakeThrottle::new());
        let t0 = Instant::now();
        let mut calls = Vec::new();

        // Awake screen does not trigger wake and does not consume the cooldown.
        assert!(!wake_display_if_needed_with(
            &throttle,
            t0,
            "remote_input",
            || false,
            || Some(false),
            |dismiss| {
                calls.push(dismiss);
                true
            }
        ));
        assert!(calls.is_empty());

        // First sleeping/screensaver observation wakes and dismisses when unlocked.
        assert!(wake_display_if_needed_with(
            &throttle,
            t0 + Duration::from_millis(100),
            "remote_input",
            || true,
            || Some(false),
            |dismiss| {
                calls.push(dismiss);
                true
            }
        ));
        assert_eq!(calls, vec![true]);

        // Within 1500ms cooldown, repeated calls are suppressed.
        assert!(!wake_display_if_needed_with(
            &throttle,
            t0 + Duration::from_millis(1599),
            "remote_input",
            || true,
            || Some(false),
            |dismiss| {
                calls.push(dismiss);
                true
            }
        ));
        assert_eq!(calls.len(), 1);

        // Once cooldown elapses, locked session wakes display without dismissing screensaver.
        assert!(wake_display_if_needed_with(
            &throttle,
            t0 + Duration::from_millis(1600),
            "stream_start",
            || true,
            || Some(true),
            |dismiss| {
                calls.push(dismiss);
                true
            }
        ));
        assert_eq!(calls, vec![true, false]);
    }

    #[test]
    fn wake_display_now_passes_dismiss_flag_by_lock_state() {
        let mut seen = Vec::new();
        assert!(wake_display_now_with(
            "unlock_attempt",
            || Some(true),
            |dismiss| {
                seen.push(dismiss);
                true
            }
        ));
        assert!(wake_display_now_with(
            "stream_start",
            || Some(false),
            |dismiss| {
                seen.push(dismiss);
                true
            }
        ));
        assert!(wake_display_now_with(
            "unknown_lock",
            || None,
            |dismiss| {
                seen.push(dismiss);
                true
            }
        ));
        assert_eq!(seen, vec![false, true, false]);
    }

    #[test]
    fn prevent_display_sleep_only_invokes_native_hook_on_transitions() {
        let flag = AtomicBool::new(false);
        let mut applied = Vec::new();

        assert!(!set_prevent_display_sleep_with(&flag, false, |v| applied.push(v)));
        assert!(set_prevent_display_sleep_with(&flag, true, |v| applied.push(v)));
        assert!(!set_prevent_display_sleep_with(&flag, true, |v| applied.push(v)));
        assert!(set_prevent_display_sleep_with(&flag, false, |v| applied.push(v)));
        assert!(!set_prevent_display_sleep_with(&flag, false, |v| applied.push(v)));

        assert_eq!(applied, vec![true, false]);
    }
}
