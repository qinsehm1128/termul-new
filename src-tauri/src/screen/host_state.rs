//! Revisioned, prompt-free facts about the currently logged-in host desktop.
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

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
    if (last.state, last.reason_code) == (state, reason_code) { return false; }
    *last = Snapshot { revision: last.revision.saturating_add(1), state, reason_code };
    true
}

pub(crate) fn snapshot() -> Snapshot {
    observe_power();
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let (state, reason) = current();
    if update(&mut last, state, reason) {
        log::info!("operation=desktop_host_state revision={} state={state:?} stable_code={}",
            last.revision, reason.unwrap_or("OK"));
    }
    *last
}

#[cfg(target_os = "macos")]
fn current() -> (State, Option<&'static str>) {
    use crate::macos_permissions as permissions;
    if let Some(state) = power_state() { return (state, None); }
    match permissions::desktop_session_locked() {
        Some(true) => (State::Locked, None),
        None => (State::Unsupported, Some("SCREEN_UNSUPPORTED")),
        Some(false) if !permissions::desktop_capture_authorized() =>
            (State::PermissionsMissing, Some("SCREEN_PERMISSION_REQUIRED")),
        Some(false) if !super::supported() => (State::Unsupported, Some("SCREEN_UNSUPPORTED")),
        Some(false) => (State::Ready, None),
    }
}

#[cfg(not(target_os = "macos"))]
fn current() -> (State, Option<&'static str>) {
    if super::supported() { (State::Ready, None) }
    else { (State::Unsupported, Some("SCREEN_UNSUPPORTED")) }
}

#[cfg(target_os = "macos")]
static POWER: Mutex<(Option<State>, Option<std::time::Instant>)> = Mutex::new((None, None));

#[cfg(target_os = "macos")]
static POWER_REVISION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[cfg(target_os = "macos")]
extern "C" fn power_changed(sleeping: bool) {
    let state = if sleeping { State::Sleeping } else { State::Waking };
    *POWER.lock().unwrap_or_else(|e| e.into_inner()) = (Some(state), Some(std::time::Instant::now()));
    POWER_REVISION.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    log::info!("operation=desktop_power_notification state={state:?} stable_code=OK");
}

#[cfg(target_os = "macos")]
pub(crate) fn power_revision() -> u64 {
    observe_power();
    POWER_REVISION.load(std::sync::atomic::Ordering::Acquire)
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
        extern "C" { fn se_desktop_observe_power(callback: extern "C" fn(bool)); }
        static OBSERVER: OnceLock<()> = OnceLock::new();
        OBSERVER.get_or_init(|| unsafe { se_desktop_observe_power(power_changed) });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revisions_change_only_on_observed_transitions() {
        let mut last = Snapshot { revision: 0, state: State::Unknown, reason_code: None };
        for state in [State::Ready, State::Locked, State::Sleeping, State::Waking, State::Ready] {
            assert!(update(&mut last, state, None));
            assert!(!update(&mut last, state, None));
        }
        assert_eq!(serde_json::to_string(&last).unwrap(), r#"{"revision":5,"state":"ready"}"#);
    }
}
