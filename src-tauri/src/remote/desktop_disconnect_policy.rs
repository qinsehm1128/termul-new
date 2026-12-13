//! Device-scoped requests for a delayed lock of the active macOS console.
//!
//! The WS owner admits controllers and checks the host opt-in and device
//! authority. Revocation, stop and sleep hooks must cancel the pending action.
//! Hardware idle alone says nothing about someone watching the Mac. Policy
//! only arms with all online displays reported asleep and cancels if a poll
//! or the final pre-post check cannot confirm that they are still asleep.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::acp::atomic_file;

const GRACE: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_secs(1);
const STORE_UNAVAILABLE: &str = "DISCONNECT_POLICY_STORE_UNAVAILABLE";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DisconnectPolicyMode {
    #[default]
    None,
    Lock,
}

#[derive(Default)]
pub struct DisconnectPolicy {
    state: Arc<Mutex<State>>,
}

#[derive(Default)]
struct State {
    path: Option<PathBuf>,
    modes: BTreeMap<String, DisconnectPolicyMode>,
    controllers: BTreeMap<u64, String>,
    pending: Option<Arc<Pending>>,
}

struct Pending {
    session_id: u64,
    device_id: String,
    cancel: CancellationToken,
}

impl State {
    fn cancel(&mut self, code: &'static str) {
        if let Some(pending) = self.pending.take() {
            pending.cancel.cancel();
            audit(code);
        }
    }

    fn disconnect(&mut self, session_id: u64) -> Option<Arc<Pending>> {
        let device_id = self.controllers.remove(&session_id)?;
        if !self.controllers.is_empty()
            || self.modes.get(&device_id) != Some(&DisconnectPolicyMode::Lock)
        {
            return None;
        }
        let pending = Arc::new(Pending {
            session_id,
            device_id,
            cancel: CancellationToken::new(),
        });
        self.pending = Some(pending.clone());
        Some(pending)
    }
}

fn audit(code: &'static str) {
    log::info!("op=desktop_disconnect_lock code={code}");
}

impl DisconnectPolicy {
    pub fn global() -> &'static Self {
        static POLICY: OnceLock<DisconnectPolicy> = OnceLock::new();
        POLICY.get_or_init(Self::default)
    }

    /// Load beside the device registry. Missing preferences mean `none`.
    /// Do not reuse a pending action or a previous host's policy on reload.
    pub fn configure_store(&self, path: PathBuf) -> Result<(), &'static str> {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if state.path.as_ref() == Some(&path) {
            return Ok(());
        }
        state.cancel("STORE_CHANGED");
        state.controllers.clear();
        state.modes.clear();
        state.path = None;
        state.modes = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| STORE_UNAVAILABLE),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(_) => Err(STORE_UNAVAILABLE),
        }
        .inspect_err(|code| audit(code))?;
        state.path = Some(path);
        Ok(())
    }

    /// Caller checks `screen.control` and local consent before changing a mode.
    pub fn set_mode(
        &self,
        device_id: &str,
        mode: DisconnectPolicyMode,
    ) -> Result<(), &'static str> {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        let Some(path) = state.path.clone() else {
            audit(STORE_UNAVAILABLE);
            return Err(STORE_UNAVAILABLE);
        };
        let mut modes = state.modes.clone();
        match mode {
            DisconnectPolicyMode::None => {
                modes.remove(device_id);
            }
            DisconnectPolicyMode::Lock => {
                modes.insert(device_id.to_owned(), mode);
            }
        }
        if mode == DisconnectPolicyMode::None
            && state
                .pending
                .as_ref()
                .is_some_and(|p| p.device_id == device_id)
        {
            state.cancel("POLICY_DISABLED");
        }
        if modes != state.modes {
            if persist(&path, &modes).is_err() {
                // Disable in memory even if the disk update cannot be made.
                if mode == DisconnectPolicyMode::None {
                    state.modes = modes;
                }
                audit(STORE_UNAVAILABLE);
                return Err(STORE_UNAVAILABLE);
            }
            state.modes = modes;
        }
        audit("POLICY_SAVED");
        Ok(())
    }

    /// Register all authorized controllers, not only those negotiating locks.
    pub fn controller_connected(&self, session_id: u64, device_id: &str) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        state.cancel("CONTROLLER_CONNECTED");
        state.controllers.insert(session_id, device_id.to_owned());
    }

    /// Drop a controller without arming the lock (e.g. permission loss).
    pub fn controller_removed(&self, session_id: u64) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        state.controllers.remove(&session_id);
        if state
            .pending
            .as_ref()
            .is_some_and(|p| p.session_id == session_id)
        {
            state.cancel("CONTROLLER_REMOVED");
        }
    }

    /// Reconnect/admission, host opt-out, stop and power transitions invalidate
    /// the current countdown. Live sessions are still tracked to exclude them.
    pub fn cancel_pending(&self) {
        self.state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .cancel("HOST_CANCELLED");
    }

    pub fn revoke_device(&self, device_id: &str) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        state.controllers.retain(|_, id| id != device_id);
        if state
            .pending
            .as_ref()
            .is_some_and(|p| p.device_id == device_id)
        {
            state.cancel("DEVICE_REVOKED");
        }
        if state.modes.remove(device_id).is_some()
            && state
                .path
                .as_ref()
                .is_some_and(|path| persist(path, &state.modes).is_err())
        {
            // The registry must still revoke the identity; never restore the
            // in-memory mode or revive the cancelled countdown on a write error.
            audit(STORE_UNAVAILABLE);
        }
    }

    /// Rearm nothing on failure. `recheck` must verify the captured device
    /// authority/generation, host consent and stop policy without side effects.
    /// It runs outside the coordinator mutex to avoid lock-order inversions.
    pub fn controller_disconnected(
        &self,
        session_id: u64,
        recheck: impl Fn() -> bool + Send + 'static,
    ) {
        let pending = self
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .disconnect(session_id);
        let Some(pending) = pending else { return };
        let result = if !recheck() {
            Err("AUTHORIZATION_LOST")
        } else {
            native::baseline()
                .ok_or("LOCK_NOT_AVAILABLE")
                .and_then(|baseline| {
                    native::displays_asleep()
                        .then_some(baseline)
                        .ok_or("LOCAL_ACTIVITY_OR_UNAVAILABLE")
                })
        };
        let (Ok(baseline), Ok(runtime)) = (result, tokio::runtime::Handle::try_current()) else {
            finish(
                &self.state,
                &pending,
                result.err().unwrap_or("LOCK_NOT_AVAILABLE"),
            );
            return;
        };
        let deadline = Instant::now() + GRACE;
        let state = self.state.clone();
        audit("SCHEDULED");
        runtime.spawn(async move {
            let code = run_pending(
                &state,
                &pending,
                deadline,
                recheck,
                || native::quiet(baseline),
                || native::post(baseline),
            )
            .await;
            if code == "LOCK_REQUESTED" {
                // CGEventPost has no return status. Never report success from
                // merely posting the shortcut, only from actual session state.
                for _ in 0..20 {
                    if native::is_locked() {
                        audit("OK");
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                audit("LOCK_NOT_CONFIRMED");
            } else {
                finish(&state, &pending, code);
            }
        });
    }
}

fn persist(path: &Path, modes: &BTreeMap<String, DisconnectPolicyMode>) -> io::Result<()> {
    atomic_file::replace(path, &serde_json::to_vec(modes)?)
}

fn finish(state: &Mutex<State>, pending: &Arc<Pending>, code: &'static str) {
    let mut state = state.lock().unwrap_or_else(|error| error.into_inner());
    if state
        .pending
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, pending))
    {
        state.cancel(code);
    }
}

async fn run_pending(
    state: &Mutex<State>,
    pending: &Arc<Pending>,
    deadline: Instant,
    recheck: impl Fn() -> bool,
    quiet: impl Fn() -> bool,
    post: impl FnOnce() -> bool,
) -> &'static str {
    loop {
        let next = (Instant::now() + POLL).min(deadline);
        tokio::select! {
            biased;
            _ = pending.cancel.cancelled() => return "CANCELLED",
            _ = tokio::time::sleep_until(next) => {},
        }
        if !quiet() {
            return "LOCAL_ACTIVITY_OR_UNAVAILABLE";
        }
        if !recheck() {
            return "AUTHORIZATION_LOST";
        }
        if next == deadline {
            break;
        }
    }

    let mut state = state.lock().unwrap_or_else(|error| error.into_inner());
    if !state.controllers.is_empty()
        || !state
            .pending
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, pending))
    {
        return "CANCELLED";
    }
    // Linearize the OS request with controller registration and cancellation.
    // The native function rechecks no activity and permission after allocating
    // both events, directly before posting.
    state.pending.take();
    if post() {
        "LOCK_REQUESTED"
    } else {
        audit("LOCK_NOT_AVAILABLE");
        "LOCK_NOT_AVAILABLE"
    }
}

/// Prompt-free native capability check. Does not post the shortcut.
#[must_use]
pub fn available() -> bool {
    native::baseline().is_some()
}

#[cfg(not(target_os = "macos"))]
mod native {
    #[derive(Clone, Copy)]
    pub(super) struct Baseline;

    pub(super) fn baseline() -> Option<Baseline> {
        None
    }
    pub(super) fn displays_asleep() -> bool {
        false
    }
    pub(super) fn quiet(_: Baseline) -> bool {
        false
    }
    pub(super) fn post(_: Baseline) -> bool {
        false
    }
    pub(super) fn is_locked() -> bool {
        false
    }
}

#[cfg(target_os = "macos")]
mod native {
    use std::ffi::c_void;
    use std::time::Duration;

    use crate::macos_permissions::{
        desktop_input_authorized, desktop_session_active, desktop_session_locked,
    };
    use crate::screen::host_state::power_revision;

    const HID_SYSTEM_STATE: i32 = 1;
    const ANY_INPUT_EVENT: u32 = u32::MAX;
    const PRIVATE_STATE: i32 = -1;
    const HID_EVENT_TAP: u32 = 0;
    const ANSI_Q: u16 = 0x0c;
    const CONTROL_COMMAND: u64 = (1 << 18) | (1 << 20);

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightPostEventAccess() -> bool;
        fn CGGetOnlineDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
        fn CGDisplayIsOnline(display: u32) -> i32;
        fn CGDisplayIsAsleep(display: u32) -> i32;
        fn CGEventSourceSecondsSinceLastEventType(state: i32, kind: u32) -> f64;
        fn CGEventSourceCreate(state: i32) -> *const c_void;
        fn CGEventCreateKeyboardEvent(source: *const c_void, key: u16, down: bool)
            -> *const c_void;
        fn CGEventSetFlags(event: *const c_void, flags: u64);
        fn CGEventPost(tap: u32, event: *const c_void);
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(value: *const c_void);
    }

    extern "C" {
        fn clock_gettime_nsec_np(clock: libc::clockid_t) -> u64;
    }

    #[derive(Clone, Copy)]
    pub(super) struct Baseline {
        uptime: Duration,
        since_boot: Duration,
        power_revision: u64,
    }

    impl Baseline {
        fn now() -> Self {
            let power_revision = power_revision();
            // SAFETY: Darwin clocks have no pointer arguments. Unlike UPTIME,
            // MONOTONIC_RAW keeps counting while the machine is asleep.
            unsafe {
                Self {
                    since_boot: Duration::from_nanos(clock_gettime_nsec_np(
                        libc::CLOCK_MONOTONIC_RAW,
                    )),
                    uptime: Duration::from_nanos(clock_gettime_nsec_np(libc::CLOCK_UPTIME_RAW)),
                    power_revision,
                }
            }
        }
    }

    struct OwnedCf(*const c_void);

    impl OwnedCf {
        fn new(value: *const c_void) -> Option<Self> {
            (!value.is_null()).then(|| Self(value))
        }
    }

    impl Drop for OwnedCf {
        fn drop(&mut self) {
            // SAFETY: only Create-rule non-null references are wrapped.
            unsafe { CFRelease(self.0) };
        }
    }

    fn shortcut() -> Option<(OwnedCf, OwnedCf)> {
        // Apple documents Control-Command-Q as Lock Screen, not Sleep:
        // https://support.apple.com/en-us/102650#sleep
        // SAFETY: CoreGraphics creates owned references. The events retain
        // their source; allocation does not send an event or prompt for TCC.
        unsafe {
            let source = OwnedCf::new(CGEventSourceCreate(PRIVATE_STATE))?;
            let down = OwnedCf::new(CGEventCreateKeyboardEvent(source.0, ANSI_Q, true))?;
            let up = OwnedCf::new(CGEventCreateKeyboardEvent(source.0, ANSI_Q, false))?;
            CGEventSetFlags(down.0, CONTROL_COMMAND);
            CGEventSetFlags(up.0, CONTROL_COMMAND);
            Some((down, up))
        }
    }

    fn can_post() -> bool {
        // SAFETY: prompt-free public TCC check, no ownership changes.
        desktop_session_active()
            && desktop_input_authorized()
            && unsafe { CGPreflightPostEventAccess() }
    }

    fn hid_idle(now: Baseline) -> Option<Duration> {
        // SAFETY: this read-only API queries Quartz's hardware input table,
        // not the combined state of synthetic event sources in the session.
        let secs =
            unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT_EVENT) };
        let idle = Duration::try_from_secs_f64(secs).ok()?;
        // Defend against a broken/unavailable Quartz idle source.
        (idle <= now.since_boot + Duration::from_secs(1)).then_some(idle)
    }

    pub(super) fn baseline() -> Option<Baseline> {
        let clock = Baseline::now();
        if clock.uptime.is_zero() || clock.since_boot.is_zero() || !can_post() {
            return None;
        }
        hid_idle(clock)?;
        shortcut()?;
        Some(clock)
    }

    fn all_displays_asleep(displays: &[u32], count: u32, asleep: impl Fn(u32) -> bool) -> bool {
        let count = count as usize;
        // Quartz caps its output at the buffer size, so a full buffer might
        // omit another display. Zero/invalid IDs are not evidence either.
        (1..displays.len()).contains(&count)
            && displays[..count].iter().all(|&id| id != 0 && asleep(id))
    }

    pub(super) fn displays_asleep() -> bool {
        // Use *online*, not *active*: an asleep screen is not active, and
        // mirrored online displays still matter. No list, an incomplete list,
        // or an uncertain state all fail closed.
        let mut displays = [0; 33];
        let mut count = 0;
        // SAFETY: Quartz writes at most the stated number of display IDs plus
        // the count, and the per-display calls only query by ID.
        unsafe {
            CGGetOnlineDisplayList(displays.len() as u32, displays.as_mut_ptr(), &mut count) == 0
                && all_displays_asleep(&displays, count, |id| {
                    CGDisplayIsAsleep(id) != 0 && CGDisplayIsOnline(id) != 0
                })
        }
    }

    pub(super) fn quiet(baseline: Baseline) -> bool {
        if !desktop_session_active() || !displays_asleep() {
            return false;
        }
        let now = Baseline::now();
        let Some(awake) = now.uptime.checked_sub(baseline.uptime) else {
            return false;
        };
        let Some(elapsed) = now.since_boot.checked_sub(baseline.since_boot) else {
            return false;
        };
        // The workspace power notification is the primary signal; clock drift
        // between monotonic and uptime catches a suspend during the countdown
        // even if the process only runs again after waking.
        now.power_revision == baseline.power_revision
            && elapsed.saturating_sub(awake) < Duration::from_millis(100)
            && hid_idle(now).is_some_and(|idle| idle > awake + Duration::from_millis(10))
    }

    pub(super) fn post(baseline: Baseline) -> bool {
        let Some((down, up)) = shortcut() else {
            return false;
        };
        if !can_post() || !quiet(baseline) {
            return false;
        }
        // SAFETY: events remain owned for both calls. This is the standard
        // logged-in user shortcut and cannot bypass OS accessibility gating.
        unsafe {
            CGEventPost(HID_EVENT_TAP, down.0);
            CGEventPost(HID_EVENT_TAP, up.0);
        }
        true
    }

    pub(super) fn is_locked() -> bool {
        desktop_session_locked() == Some(true)
    }

    #[test]
    fn only_a_complete_nonempty_list_of_asleep_displays_is_quiet() {
        assert!(all_displays_asleep(&[17, 42, 0], 2, |_| true));
        assert!(!all_displays_asleep(&[17, 42, 0], 2, |id| id == 17));
        assert!(!all_displays_asleep(&[17, 0, 0], 2, |_| true));
        assert!(!all_displays_asleep(&[0; 3], 0, |_| true));
        assert!(!all_displays_asleep(&[17, 42, 56], 3, |_| true));
    }

    #[test]
    #[ignore = "requires a local macOS GUI session; preflights only, does not post events"]
    fn native_preflight_without_locking() {
        let before = desktop_session_locked();
        assert!(
            shortcut().is_some(),
            "cannot allocate the native Lock Screen shortcut"
        );
        assert!(
            hid_idle(Baseline::now()).is_some(),
            "Quartz HID idle signal unavailable"
        );
        eprintln!("LOCK_PREFLIGHT_ACTIVE_CONSOLE={}", before == Some(false));
        eprintln!("LOCK_PREFLIGHT_ACCESS_GRANTED={}", can_post());
        eprintln!("LOCK_PREFLIGHT_AVAILABLE={}", super::available());
        assert_eq!(desktop_session_locked(), before);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn opted_in() -> DisconnectPolicy {
        let policy = DisconnectPolicy::default();
        policy
            .state
            .lock()
            .unwrap()
            .modes
            .insert("phone".into(), DisconnectPolicyMode::Lock);
        policy
    }

    fn disconnect(policy: &DisconnectPolicy, session_id: u64) -> Option<Arc<Pending>> {
        policy.state.lock().unwrap().disconnect(session_id)
    }

    #[test]
    fn only_last_controller_with_its_own_lock_mode_can_arm() {
        let policy = opted_in();
        assert!(disconnect(&policy, 99).is_none());
        policy.controller_connected(1, "phone");
        policy.controller_connected(2, "other-phone");
        assert!(disconnect(&policy, 1).is_none());
        assert!(disconnect(&policy, 2).is_none());
        policy.controller_connected(3, "other-phone");
        policy.controller_connected(4, "phone");
        assert!(disconnect(&policy, 3).is_none());
        assert_eq!(disconnect(&policy, 4).unwrap().device_id, "phone");
        assert!(disconnect(&policy, 4).is_none());
    }

    #[test]
    fn requested_mode_is_serialized_and_persists_per_device() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("disconnect-policy.json");
        let policy = DisconnectPolicy::default();
        policy.configure_store(path.clone()).unwrap();
        policy
            .set_mode("phone", DisconnectPolicyMode::Lock)
            .unwrap();
        policy
            .set_mode("tablet", DisconnectPolicyMode::Lock)
            .unwrap();
        policy.revoke_device("tablet");

        let reopened = DisconnectPolicy::default();
        reopened.configure_store(path.clone()).unwrap();
        reopened.controller_connected(1, "tablet");
        assert!(disconnect(&reopened, 1).is_none());
        reopened.controller_connected(2, "phone");
        let pending = disconnect(&reopened, 2).unwrap();
        reopened
            .set_mode("phone", DisconnectPolicyMode::None)
            .unwrap();
        assert!(pending.cancel.is_cancelled());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "{}");
        assert_eq!(
            serde_json::to_string(&DisconnectPolicyMode::None).unwrap(),
            r#""none""#
        );
        assert_eq!(
            serde_json::from_str::<DisconnectPolicyMode>(r#""lock""#).unwrap(),
            DisconnectPolicyMode::Lock
        );
        assert!(serde_json::from_str::<DisconnectPolicyMode>(r#""sleep""#).is_err());
    }

    #[test]
    fn malformed_store_does_not_reuse_previous_policy() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("disconnect-policy.json");
        std::fs::write(&path, "invalid").unwrap();
        let policy = opted_in();
        assert_eq!(policy.configure_store(path), Err(STORE_UNAVAILABLE));
        policy.controller_connected(1, "phone");
        assert!(disconnect(&policy, 1).is_none());
    }

    fn schedule(
        policy: &DisconnectPolicy,
        authorized: impl Fn() -> bool + Send + 'static,
        quiet: impl Fn() -> bool + Send + 'static,
        post: impl FnOnce() -> bool + Send + 'static,
    ) -> tokio::task::JoinHandle<&'static str> {
        policy.controller_connected(1, "phone");
        let pending = disconnect(policy, 1).unwrap();
        let deadline = Instant::now() + GRACE;
        let state = policy.state.clone();
        tokio::spawn(async move {
            run_pending(&state, &pending, deadline, authorized, quiet, post).await
        })
    }

    #[tokio::test(start_paused = true)]
    async fn waits_sixty_seconds_before_locking() {
        let policy = opted_in();
        let start = Instant::now();
        let handle = schedule(
            &policy,
            || true,
            || true,
            move || {
                assert_eq!(start.elapsed(), Duration::from_secs(60));
                true
            },
        );
        tokio::time::advance(Duration::from_secs(59)).await;
        assert!(!handle.is_finished());
        assert_eq!(handle.await.unwrap(), "LOCK_REQUESTED");
    }

    #[tokio::test(start_paused = true)]
    async fn reconnect_revocation_sleep_and_non_arming_teardown_cancel() {
        for case in 0..4 {
            let policy = opted_in();
            let handle = schedule(&policy, || true, || true, || panic!("must not post"));
            tokio::time::advance(Duration::from_secs(15)).await;
            match case {
                0 => policy.controller_connected(2, "other-phone"),
                1 => policy.revoke_device("phone"),
                2 => policy.cancel_pending(),
                _ => policy.controller_removed(1),
            }
            assert_eq!(handle.await.unwrap(), "CANCELLED");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn local_activity_or_unavailable_idle_cancels() {
        let policy = opted_in();
        let quiet = Arc::new(AtomicBool::new(true));
        let handle = schedule(
            &policy,
            || true,
            {
                let quiet = quiet.clone();
                move || quiet.load(Ordering::Relaxed)
            },
            || panic!("must not post"),
        );
        tokio::time::advance(Duration::from_secs(15)).await;
        quiet.store(false, Ordering::Relaxed);
        assert_eq!(handle.await.unwrap(), "LOCAL_ACTIVITY_OR_UNAVAILABLE");
    }

    #[tokio::test(start_paused = true)]
    async fn display_on_or_unknown_cancels_even_without_hardware_activity() {
        let policy = opted_in();
        let displays_asleep = Arc::new(AtomicBool::new(true));
        let handle = schedule(
            &policy,
            || true,
            {
                let displays_asleep = Arc::clone(&displays_asleep);
                move || displays_asleep.load(Ordering::Relaxed)
            },
            || panic!("must not post while display sleep is unconfirmed"),
        );
        tokio::time::advance(Duration::from_secs(15)).await;
        displays_asleep.store(false, Ordering::Relaxed);
        assert_eq!(handle.await.unwrap(), "LOCAL_ACTIVITY_OR_UNAVAILABLE");
    }

    #[tokio::test(start_paused = true)]
    async fn rechecks_live_authorization_at_final_gate() {
        let policy = opted_in();
        let start = Instant::now();
        let handle = schedule(
            &policy,
            move || start.elapsed() < GRACE,
            || true,
            || panic!("must not post"),
        );
        assert_eq!(handle.await.unwrap(), "AUTHORIZATION_LOST");
    }
}
