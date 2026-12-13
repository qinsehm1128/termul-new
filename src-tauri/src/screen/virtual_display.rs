//! Desktop virtual display (T15): `CGVirtualDisplay` through an isolated bridge.
//!
//! The private CoreGraphics classes are resolved at runtime by
//! `virtual_display_bridge.m`; this module owns the pure geometry, the request
//! gate, and the per-host lease. One lease per host: the display belongs to
//! the viewer that created it and is released when that viewer switches it
//! off, stops, is revoked, sleeps or disconnects. Any failure leaves the
//! physical display in place and reports `unavailable` with a stable code.

use std::sync::{Mutex, OnceLock};

/// Wire modes of the frozen contract.
pub(crate) const MODE_FIT_PHONE: &str = "fitPhone";
pub(crate) const MODE_FIXED: &str = "fixed1470x320";
/// Aspect clamp for `fitPhone` (phone portrait is ~0.46, landscape ~2.17).
pub(crate) const MIN_ASPECT: f64 = 0.40;
pub(crate) const MAX_ASPECT: f64 = 2.25;
/// Long edge of the virtual panel in pixels.
pub(crate) const LONG_EDGE: u32 = 1920;
/// The fixed mode's panel size.
pub(crate) const FIXED_SIZE: (u32, u32) = (1470, 320);

/// Stable codes reported in `virtual_display_state.code`.
pub(crate) const CODE_DISABLED: &str = "VIRTUAL_DISPLAY_DISABLED";
pub(crate) const CODE_UNAVAILABLE: &str = "VIRTUAL_DISPLAY_UNAVAILABLE";
pub(crate) const CODE_BUSY: &str = "VIRTUAL_DISPLAY_BUSY";
pub(crate) const CODE_AX_DENIED: &str = "AX_PERMISSION_REQUIRED";
pub(crate) const CODE_INVALID: &str = "INVALID_REQUEST";
pub(crate) const CODE_MOVE_FAILED: &str = "WINDOW_MOVE_FAILED";

/// Result of a create attempt: the new display, or a stable failure code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CreateOutcome {
    /// Created and enumerated; windows moved when requested.
    Active {
        display_id: u32,
        width: u32,
        height: u32,
    },
    /// Created, but window movement was refused or incomplete.
    ActiveWithoutMove {
        display_id: u32,
        width: u32,
        height: u32,
        code: &'static str,
    },
    Unavailable(&'static str),
}

/// Stable codes of the ObjC bridge, mapped here so the bridge never leaks its
/// own vocabulary into the wire.
const BRIDGE_OK: i32 = 0;
const BRIDGE_UNAVAILABLE: i32 = 1;
const BRIDGE_BUSY: i32 = 3;
const BRIDGE_AX_DENIED: i32 = 4;
const BRIDGE_INVALID: i32 = 5;

/// What the lease needs from the OS. Real: `virtual_display_bridge.m`. Tests
/// drive the lifecycle with a fake so every transition is unit-testable.
pub(crate) trait Backend: Send + Sync + 'static {
    fn available(&self) -> bool;
    fn ax_trusted(&self) -> bool;
    /// Creates and enumerates without moving windows. Failure owns no resources.
    fn create(&self, width_pt: u32, height_pt: u32, hidpi: u32) -> i32;
    fn move_windows(&self, source: u32) -> i32;
    fn display_id(&self) -> u32;
    fn display_size(&self) -> Option<(u32, u32)>;
    /// True while the OS still enumerates the leased display.
    fn display_present(&self) -> bool;
    fn release(&self);
}

/// A shared backend is a backend: the registry owns it behind the mutex and
/// tests keep their own handle to script and inspect the fake.
impl<B: Backend> Backend for std::sync::Arc<B> {
    fn available(&self) -> bool {
        (**self).available()
    }
    fn ax_trusted(&self) -> bool {
        (**self).ax_trusted()
    }
    fn create(&self, width_pt: u32, height_pt: u32, hidpi: u32) -> i32 {
        (**self).create(width_pt, height_pt, hidpi)
    }
    fn move_windows(&self, source: u32) -> i32 {
        (**self).move_windows(source)
    }
    fn display_id(&self) -> u32 {
        (**self).display_id()
    }
    fn display_size(&self) -> Option<(u32, u32)> {
        (**self).display_size()
    }
    fn display_present(&self) -> bool {
        (**self).display_present()
    }
    fn release(&self) {
        (**self).release()
    }
}

/// Pure: the `fitPhone` panel in pixels for a client viewport in points.
/// Aspect is clamped to 0.40–2.25, the long edge is 1920, both edges are even.
/// A degenerate viewport falls back to a 9:16 portrait phone.
pub(crate) fn fit_phone(viewport_width_pt: u32, viewport_height_pt: u32) -> (u32, u32) {
    let (w, h) = if viewport_width_pt == 0 || viewport_height_pt == 0 {
        (9u64, 16u64)
    } else {
        (u64::from(viewport_width_pt), u64::from(viewport_height_pt))
    };
    let aspect = (w as f64 / h as f64).clamp(MIN_ASPECT, MAX_ASPECT);
    // The short edge is rounded *up* to an even pixel so the panel can never
    // end up outside [MIN_ASPECT, MAX_ASPECT]: landscape needs short >= long/2.25,
    // portrait needs short >= long*0.40, both are lower bounds on the short edge.
    let (long, short) = if aspect >= 1.0 {
        (f64::from(LONG_EDGE), f64::from(LONG_EDGE) / aspect)
    } else {
        (f64::from(LONG_EDGE) * aspect, f64::from(LONG_EDGE))
    };
    (even_down(long as u32), even_up(short as u32))
}

/// Largest even value `<= value` (never below 2).
fn even_down(value: u32) -> u32 {
    (value & !1).max(2)
}

/// Smallest even value `>= value` (never below 2).
fn even_up(value: u32) -> u32 {
    (value + 1 & !1).max(2)
}

/// Pure: whether the panel is acceptable for the window server.
pub(crate) fn valid_panel(width: u32, height: u32) -> bool {
    width >= 2
        && height >= 2
        && width <= 8192
        && height <= 8192
        && width % 2 == 0
        && height % 2 == 0
}

/// Pure: `set_virtual_display` admission before anything touches the OS.
/// Creation requires a negotiated mode, local opt-in and runtime classes.
/// `off` does not acquire anything and is authorized separately by ownership.
pub(crate) fn set_virtual_display_gate(
    negotiated_modes: &[String],
    mode: &str,
    opt_in: bool,
    classes_available: bool,
) -> Result<(), &'static str> {
    if mode == "off" {
        Ok(())
    } else if mode != MODE_FIT_PHONE && mode != MODE_FIXED {
        Err(CODE_INVALID)
    } else if !negotiated_modes.iter().any(|offered| offered == mode) {
        Err(CODE_INVALID)
    } else if !opt_in {
        Err(CODE_DISABLED)
    } else if !classes_available {
        Err(CODE_UNAVAILABLE)
    } else {
        Ok(())
    }
}

/// One host-wide lease: the viewer that owns the virtual display.
struct Lease {
    owner: u64,
    mode: String,
    display_id: u32,
    width: u32,
    height: u32,
    /// The physical display the stream showed before the switch; the stream
    /// returns to it on release.
    source_display: String,
    requires_ax: bool,
}

struct RegistryState {
    lease: Option<Lease>,
}

/// Roll back a successfully created native display until it has an owner.
struct PendingDisplay<'a, B: Backend>(Option<&'a B>);

impl<B: Backend> Drop for PendingDisplay<'_, B> {
    fn drop(&mut self) {
        if let Some(backend) = self.0 {
            backend.release();
        }
    }
}

/// Per-host lease registry. `B` is the OS backend; tests substitute a fake.
pub(crate) struct VirtualDisplayRegistry<B: Backend> {
    backend: B,
    state: Mutex<RegistryState>,
}

impl<B: Backend> VirtualDisplayRegistry<B> {
    pub(crate) fn new(backend: B) -> Self {
        Self {
            backend,
            state: Mutex::new(RegistryState { lease: None }),
        }
    }

    pub(crate) fn backend(&self) -> &B {
        &self.backend
    }

    /// True when the private classes resolve on this OS (runtime lookup).
    pub(crate) fn classes_available(&self) -> bool {
        self.backend.available()
    }

    /// Whether `owner` holds the lease (so `off` from another viewer is refused).
    pub(crate) fn owned_by(&self, owner: u64) -> bool {
        self.state
            .lock()
            .map(|state| {
                state
                    .lease
                    .as_ref()
                    .is_some_and(|lease| lease.owner == owner)
            })
            .unwrap_or(false)
    }

    /// Panel geometry for a request: `fitPhone` derives from the viewport,
    /// `fixed1470x320` is fixed. `off` yields `None`.
    pub(crate) fn geometry(
        mode: &str,
        viewport_width_pt: Option<u32>,
        viewport_height_pt: Option<u32>,
    ) -> Option<(u32, u32)> {
        match mode {
            MODE_FIT_PHONE => Some(fit_phone(
                viewport_width_pt.unwrap_or(0),
                viewport_height_pt.unwrap_or(0),
            )),
            MODE_FIXED => Some(FIXED_SIZE),
            _ => None,
        }
    }

    /// Compatibility helper; callers that might replace an active display should
    /// use `acquire_with_fallback` to recover its physical return target.
    #[allow(dead_code)]
    pub(crate) fn acquire(
        &self,
        owner: u64,
        mode: &str,
        viewport_width_pt: Option<u32>,
        viewport_height_pt: Option<u32>,
        move_windows: bool,
        source_display: &str,
        hidpi: u32,
    ) -> CreateOutcome {
        self.acquire_with_fallback(
            owner,
            mode,
            viewport_width_pt,
            viewport_height_pt,
            move_windows,
            source_display,
            hidpi,
            || Ok(()),
        )
        .0
    }

    /// Creates or replaces the owner's lease. Preflight failures leave an old
    /// lease untouched; a failed actual replacement returns its original physical
    /// target. The admission callback runs under the mutex before native effects
    /// and again after potentially slow native creation, before any AX move.
    /// It must not reenter the registry.
    pub(crate) fn acquire_with_fallback(
        &self,
        owner: u64,
        mode: &str,
        viewport_width_pt: Option<u32>,
        viewport_height_pt: Option<u32>,
        move_windows: bool,
        source_display: &str,
        hidpi: u32,
        mut admit: impl FnMut() -> Result<(), &'static str>,
    ) -> (CreateOutcome, Option<String>) {
        let unavailable = |code| (CreateOutcome::Unavailable(code), None);
        let Some((width, height)) = Self::geometry(mode, viewport_width_pt, viewport_height_pt)
        else {
            return unavailable(CODE_INVALID);
        };
        if !valid_panel(width, height) {
            return unavailable(CODE_INVALID);
        }
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state
            .lease
            .as_ref()
            .is_some_and(|lease| lease.owner != owner)
        {
            return unavailable(CODE_BUSY);
        }
        if !self.backend.available() {
            return unavailable(CODE_UNAVAILABLE);
        }
        if move_windows && !self.backend.ax_trusted() {
            return unavailable(CODE_AX_DENIED);
        }
        if let Err(code) = admit() {
            return unavailable(code);
        }

        // Keep the original return target across replacements, even when the
        // caller's current stream display is the soon-to-be-destroyed virtual ID.
        let back = state.lease.take().map(|lease| {
            self.backend.release();
            lease.source_display
        });
        if back.is_some() {
            // Restoring windows can take time; do not create after revocation.
            if let Err(code) = admit() {
                return (CreateOutcome::Unavailable(code), back);
            }
        }
        let physical = back.as_deref().unwrap_or(source_display);
        let source_id = super::sck::parse_display_id(physical).unwrap_or(0);
        // The wire geometry is in backing pixels; the OS mode expects points.
        let scale = hidpi.clamp(1, 2);
        let rc = self.backend.create(width / scale, height / scale, scale);
        if rc != BRIDGE_OK {
            let code = match rc {
                BRIDGE_BUSY => CODE_BUSY,
                BRIDGE_INVALID => CODE_INVALID,
                _ => CODE_UNAVAILABLE,
            };
            return (CreateOutcome::Unavailable(code), back);
        }
        let mut pending = PendingDisplay(Some(&self.backend));
        let display_id = self.backend.display_id();
        let Some((width, height)) = self.backend.display_size().filter(|_| display_id != 0) else {
            return (CreateOutcome::Unavailable(CODE_UNAVAILABLE), back);
        };
        if let Err(code) = admit() {
            return (CreateOutcome::Unavailable(code), back);
        }
        let rc = if move_windows {
            self.backend.move_windows(source_id)
        } else {
            BRIDGE_OK
        };
        state.lease = Some(Lease {
            owner,
            mode: mode.to_owned(),
            display_id,
            width,
            height,
            source_display: physical.to_owned(),
            requires_ax: move_windows && rc != BRIDGE_AX_DENIED,
        });
        pending.0 = None;
        let outcome = match rc {
            BRIDGE_OK => CreateOutcome::Active {
                display_id,
                width,
                height,
            },
            BRIDGE_AX_DENIED => CreateOutcome::ActiveWithoutMove {
                display_id,
                width,
                height,
                code: CODE_AX_DENIED,
            },
            _ => CreateOutcome::ActiveWithoutMove {
                display_id,
                width,
                height,
                code: CODE_MOVE_FAILED,
            },
        };
        (outcome, None)
    }

    /// Owner cleanup is legal after consent, permissions or the negotiated mode
    /// disappear. Another viewer may never release a live lease via `off`.
    pub(crate) fn off(&self, owner: u64) -> Result<Option<String>, &'static str> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state
            .lease
            .as_ref()
            .is_some_and(|lease| lease.owner != owner)
        {
            return Err(CODE_BUSY);
        }
        Ok(self.release_locked(&mut state))
    }

    pub(crate) fn release(&self, owner: u64) -> Option<String> {
        self.off(owner).ok().flatten()
    }

    /// Polls and tears down under the same lock: a stale display-loss check or
    /// a different owner must not cause a later generation to be released.
    pub(crate) fn release_if_lost(&self, owner: u64) -> Option<String> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let lease = state.lease.as_ref().filter(|lease| lease.owner == owner)?;
        if !self.backend.display_present() || (lease.requires_ax && !self.backend.ax_trusted()) {
            self.release_locked(&mut state)
        } else {
            None
        }
    }

    fn release_locked(&self, state: &mut RegistryState) -> Option<String> {
        let lease = state.lease.take()?;
        self.backend.release();
        Some(lease.source_display)
    }

    /// Releases any lease regardless of owner (shutdown).
    pub(crate) fn release_all(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.release_locked(&mut state);
    }

    /// Current lease snapshot for `virtual_display_state`.
    pub(crate) fn current(&self, owner: u64) -> Option<(String, u32, u32, u32)> {
        self.state.lock().ok().and_then(|state| {
            state
                .lease
                .as_ref()
                .filter(|lease| lease.owner == owner)
                .map(|lease| {
                    (
                        lease.mode.clone(),
                        lease.display_id,
                        lease.width,
                        lease.height,
                    )
                })
        })
    }
}

#[cfg(all(target_os = "macos", not(virtual_display_bridge_missing)))]
pub(crate) mod native {
    use super::Backend;

    extern "C" {
        fn se_vd_available() -> bool;
        fn se_vd_create(width_pt: u32, height_pt: u32, hidpi: u32) -> i32;
        fn se_vd_release();
        fn se_vd_display_id() -> u32;
        fn se_vd_display_present() -> bool;
        fn se_vd_ax_trusted() -> bool;
        fn se_vd_display_size(width: *mut u32, height: *mut u32) -> bool;
        fn se_vd_move_windows(source: u32) -> i32;
    }

    /// Real backend: the isolated ObjC bridge (runtime class lookup).
    pub(crate) struct NativeBackend;

    impl Backend for NativeBackend {
        fn available(&self) -> bool {
            static AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
            *AVAILABLE.get_or_init(|| unsafe { se_vd_available() })
        }

        fn ax_trusted(&self) -> bool {
            unsafe { se_vd_ax_trusted() }
        }

        fn create(&self, width_pt: u32, height_pt: u32, hidpi: u32) -> i32 {
            unsafe { se_vd_create(width_pt, height_pt, hidpi) }
        }

        fn move_windows(&self, source: u32) -> i32 {
            unsafe { se_vd_move_windows(source) }
        }

        fn display_id(&self) -> u32 {
            unsafe { se_vd_display_id() }
        }

        fn display_size(&self) -> Option<(u32, u32)> {
            let (mut width, mut height) = (0, 0);
            unsafe { se_vd_display_size(&mut width, &mut height) }.then_some((width, height))
        }

        fn display_present(&self) -> bool {
            unsafe { se_vd_display_present() }
        }

        fn release(&self) {
            unsafe { se_vd_release() };
        }
    }

    pub(crate) fn backend() -> NativeBackend {
        NativeBackend
    }
}

#[cfg(not(all(target_os = "macos", not(virtual_display_bridge_missing))))]
pub(crate) mod native {
    use super::Backend;

    /// No bridge compiled: every request reports `VIRTUAL_DISPLAY_UNAVAILABLE`.
    pub(crate) struct NativeBackend;

    impl Backend for NativeBackend {
        fn available(&self) -> bool {
            false
        }
        fn ax_trusted(&self) -> bool {
            false
        }
        fn create(&self, _width_pt: u32, _height_pt: u32, _hidpi: u32) -> i32 {
            super::BRIDGE_UNAVAILABLE
        }
        fn move_windows(&self, _source: u32) -> i32 {
            super::BRIDGE_UNAVAILABLE
        }
        fn display_id(&self) -> u32 {
            0
        }
        fn display_size(&self) -> Option<(u32, u32)> {
            None
        }
        fn display_present(&self) -> bool {
            false
        }
        fn release(&self) {}
    }

    pub(crate) fn backend() -> NativeBackend {
        NativeBackend
    }
}

type SharedRegistry = VirtualDisplayRegistry<native::NativeBackend>;

/// Process-wide registry: one virtual display per host.
pub(crate) fn registry() -> &'static SharedRegistry {
    static REGISTRY: OnceLock<SharedRegistry> = OnceLock::new();
    REGISTRY.get_or_init(|| VirtualDisplayRegistry::new(native::backend()))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    #[test]
    fn fit_phone_clamps_aspect_long_edge_and_parity() {
        // Portrait phone 393×852 pt (aspect 0.46): long edge 1920, short ≈ 886.
        let (w, h) = fit_phone(393, 852);
        assert_eq!(h, 1920);
        assert!((880..=890).contains(&w), "short edge {w}");
        assert_eq!(w % 2, 0);
        // Landscape 852×393 (aspect 2.17): width is the long edge.
        let (w, h) = fit_phone(852, 393);
        assert_eq!(w, 1920);
        assert!((880..=890).contains(&h));
        // Extreme portrait is clamped to 0.40, never narrower.
        let (w, h) = fit_phone(100, 10_000);
        assert_eq!(h, 1920);
        let aspect = w as f64 / h as f64;
        assert!(aspect >= 0.40 - 1e-3 && aspect <= MAX_ASPECT);
        // Extreme landscape is clamped to 2.25.
        let (w, h) = fit_phone(10_000, 100);
        assert_eq!(w, 1920);
        let aspect = w as f64 / h as f64;
        assert!(aspect <= 2.25 + 1e-3 && aspect >= MIN_ASPECT);
        // Degenerate viewport falls back to a 9:16 portrait panel.
        let (w, h) = fit_phone(0, 0);
        assert_eq!(h, 1920);
        assert!((1080..=1082).contains(&w));
        // Every panel is even and within bounds.
        for (vw, vh) in [
            (393u32, 852u32),
            (320, 568),
            (1024, 1366),
            (1, 1),
            (768, 1024),
        ] {
            let (w, h) = fit_phone(vw, vh);
            assert!(valid_panel(w, h), "{vw}x{vh} → {w}x{h}");
        }
        assert!(!valid_panel(0, 1920));
        assert!(!valid_panel(1921, 1080));
    }

    #[test]
    fn set_virtual_display_gate_refuses_in_stable_order() {
        let modes = vec![MODE_FIT_PHONE.to_string(), MODE_FIXED.to_string()];
        // Unknown mode is a client error regardless of anything else.
        assert_eq!(
            set_virtual_display_gate(&modes, "4k", true, true),
            Err(CODE_INVALID)
        );
        // Not negotiated (no datagram carrier / client did not offer it).
        assert_eq!(
            set_virtual_display_gate(&[], MODE_FIT_PHONE, true, true),
            Err(CODE_INVALID)
        );
        // Negotiated but the local opt-in is off.
        assert_eq!(
            set_virtual_display_gate(&modes, MODE_FIT_PHONE, false, true),
            Err(CODE_DISABLED)
        );
        // Opt-in on but the private classes do not resolve on this OS.
        assert_eq!(
            set_virtual_display_gate(&modes, MODE_FIXED, true, false),
            Err(CODE_UNAVAILABLE)
        );
        assert_eq!(
            set_virtual_display_gate(&modes, MODE_FIT_PHONE, true, true),
            Ok(())
        );
        // Frozen intersection contains no `off`, even after opt-out.
        assert_eq!(set_virtual_display_gate(&[], "off", false, false), Ok(()));
        assert_eq!(set_virtual_display_gate(&modes, "off", true, false), Ok(()));
    }

    /// Scripted fake: records calls and lets a test decide what the OS does.
    /// Interior mutability behind mutexes so the same backend is shared by the
    /// registry (which requires `Send + Sync`) and the test.
    #[derive(Default)]
    struct Fake {
        calls: Mutex<Vec<String>>,
        available: AtomicBool,
        ax: AtomicBool,
        create_results: Mutex<std::collections::VecDeque<i32>>,
        move_result: Mutex<i32>,
        present: AtomicBool,
    }

    impl Fake {
        fn log(&self, call: &str) {
            self.calls.lock().unwrap().push(call.to_owned());
        }
        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
        fn set_present(&self, present: bool) {
            self.present.store(present, Ordering::SeqCst);
        }
        fn present(&self) -> bool {
            self.present.load(Ordering::SeqCst)
        }
    }

    impl Backend for Fake {
        fn available(&self) -> bool {
            self.available.load(Ordering::SeqCst)
        }
        fn ax_trusted(&self) -> bool {
            self.ax.load(Ordering::SeqCst)
        }
        fn create(&self, w: u32, h: u32, hidpi: u32) -> i32 {
            self.log(&format!("create {w}x{h}@{hidpi}"));
            let rc = self
                .create_results
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(BRIDGE_OK);
            self.set_present(rc == BRIDGE_OK);
            rc
        }
        fn move_windows(&self, source: u32) -> i32 {
            self.log(&format!("move {source}"));
            *self.move_result.lock().unwrap()
        }
        fn display_id(&self) -> u32 {
            if self.present() {
                0x1234
            } else {
                0
            }
        }
        fn display_size(&self) -> Option<(u32, u32)> {
            self.present().then_some((1470, 320))
        }
        fn display_present(&self) -> bool {
            self.present()
        }
        fn release(&self) {
            self.log("release");
            self.set_present(false);
        }
    }

    fn fake_with(create_results: Vec<i32>, available: bool, ax: bool) -> Arc<Fake> {
        Arc::new(Fake {
            create_results: Mutex::new(create_results.into()),
            available: AtomicBool::new(available),
            ax: AtomicBool::new(ax),
            ..Default::default()
        })
    }

    #[test]
    fn lease_lifecycle_with_fake_backend() {
        let fake = fake_with(Vec::new(), true, true);
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        assert!(registry.classes_available());
        // No lease yet.
        assert!(!registry.owned_by(7));
        assert_eq!(registry.release(7), None);
        // Owner 7 acquires fitPhone for a 393×852 viewport.
        let outcome =
            registry.acquire(7, MODE_FIT_PHONE, Some(393), Some(852), false, "macos:3", 2);
        assert_eq!(
            outcome,
            CreateOutcome::Active {
                display_id: 0x1234,
                width: 1470,
                height: 320
            }
        );
        assert!(registry.owned_by(7));
        assert_eq!(
            registry.current(7),
            Some((MODE_FIT_PHONE.to_string(), 0x1234, 1470, 320))
        );
        // Another viewer is refused with the busy code; nothing is created.
        let before = fake.calls().len();
        assert_eq!(
            registry.acquire(8, MODE_FIT_PHONE, None, None, false, "macos:3", 1),
            CreateOutcome::Unavailable(CODE_BUSY)
        );
        assert_eq!(fake.calls().len(), before);
        assert_eq!(
            registry.off(8),
            Err(CODE_BUSY),
            "a non-owner cannot turn it off"
        );
        assert_eq!(registry.release(8), None, "a non-owner cannot release");
        assert!(registry.owned_by(7));
        // The owner switches mode: old lease released first, new display created.
        let outcome = registry.acquire(7, MODE_FIXED, None, None, true, "macos:4660", 1);
        assert_eq!(
            outcome,
            CreateOutcome::Active {
                display_id: 0x1234,
                width: 1470,
                height: 320
            }
        );
        let calls = fake.calls();
        assert_eq!(calls[1], "release");
        assert_eq!(calls[2], "create 1470x320@1");
        assert_eq!(
            calls[3], "move 3",
            "replacement moves from the physical source"
        );
        // Release returns the source display so the stream can switch back.
        assert_eq!(registry.off(7), Ok(Some("macos:3".to_string())));
        assert!(!registry.owned_by(7));
        assert_eq!(registry.release(7), None, "release is idempotent");
    }

    #[test]
    fn lease_failure_codes_keep_the_physical_display() {
        // Classes missing → unavailable, nothing created.
        let fake = fake_with(Vec::new(), false, true);
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        assert_eq!(
            registry.acquire(1, MODE_FIXED, None, None, false, "macos:1", 1),
            CreateOutcome::Unavailable(CODE_UNAVAILABLE)
        );
        assert!(fake.calls().is_empty());
        // Bridge refuses (create failed) → unavailable, no lease.
        let fake = fake_with(vec![2], true, true);
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        assert_eq!(
            registry.acquire(1, MODE_FIXED, None, None, false, "macos:1", 1),
            CreateOutcome::Unavailable(CODE_UNAVAILABLE)
        );
        assert!(!registry.owned_by(1));
        // moveWindows without AX trust → refused before the display is created.
        let fake = fake_with(Vec::new(), true, false);
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        assert_eq!(
            registry.acquire(1, MODE_FIXED, None, None, true, "macos:1", 1),
            CreateOutcome::Unavailable(CODE_AX_DENIED)
        );
        assert!(fake.calls().is_empty());
        // Display created but window move refused → lease kept, code reported.
        let fake = fake_with(Vec::new(), true, true);
        *fake.move_result.lock().unwrap() = BRIDGE_AX_DENIED;
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        assert_eq!(
            registry.acquire(1, MODE_FIXED, None, None, true, "macos:1", 1),
            CreateOutcome::ActiveWithoutMove {
                display_id: 0x1234,
                width: 1470,
                height: 320,
                code: CODE_AX_DENIED
            }
        );
        assert!(registry.owned_by(1));
        // A lease whose display vanished (sleep) is reported lost.
        fake.set_present(false);
        assert_eq!(
            registry.release_if_lost(2),
            None,
            "another owner cannot clear loss"
        );
        assert_eq!(registry.release_if_lost(1).as_deref(), Some("macos:1"));
        registry.release_all();
        assert!(!registry.owned_by(1));
    }

    #[test]
    fn replacement_preflight_preserves_old_lease_and_create_failure_returns_physical() {
        let fake = fake_with(vec![BRIDGE_OK, 2], true, true);
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        registry.acquire(1, MODE_FIXED, None, None, false, "macos:3", 1);
        fake.ax.store(false, Ordering::SeqCst);
        assert_eq!(
            registry.acquire_with_fallback(
                1,
                MODE_FIT_PHONE,
                None,
                None,
                true,
                "macos:4660",
                1,
                || Ok(())
            ),
            (CreateOutcome::Unavailable(CODE_AX_DENIED), None)
        );
        fake.available.store(false, Ordering::SeqCst);
        assert_eq!(
            registry.acquire_with_fallback(
                1,
                MODE_FIXED,
                None,
                None,
                false,
                "macos:4660",
                1,
                || Ok(())
            ),
            (CreateOutcome::Unavailable(CODE_UNAVAILABLE), None)
        );
        assert_eq!(fake.calls(), ["create 1470x320@1"]);
        assert!(registry.owned_by(1));
        fake.available.store(true, Ordering::SeqCst);
        let (outcome, back) = registry.acquire_with_fallback(
            1,
            MODE_FIXED,
            None,
            None,
            false,
            "macos:4660",
            1,
            || Ok(()),
        );
        assert_eq!(outcome, CreateOutcome::Unavailable(CODE_UNAVAILABLE));
        assert_eq!(back.as_deref(), Some("macos:3"));
        assert_eq!(registry.off(1), Ok(None));
        assert_eq!(
            fake.calls(),
            ["create 1470x320@1", "release", "create 1470x320@1"]
        );
    }

    #[test]
    fn admission_checks_before_native_effects_and_again_before_ax() {
        let fake = fake_with(Vec::new(), true, true);
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        let attempt = |admit: &mut dyn FnMut() -> Result<(), &'static str>| {
            registry.acquire_with_fallback(1, MODE_FIXED, None, None, true, "macos:3", 2, admit)
        };
        assert_eq!(
            attempt(&mut || Err(CODE_DISABLED)),
            (CreateOutcome::Unavailable(CODE_DISABLED), None)
        );
        assert!(fake.calls().is_empty());
        let mut count = 0;
        assert_eq!(
            attempt(&mut || {
                count += 1;
                if count == 1 {
                    Ok(())
                } else {
                    Err(CODE_DISABLED)
                }
            }),
            (CreateOutcome::Unavailable(CODE_DISABLED), None)
        );
        assert_eq!(count, 2);
        assert_eq!(
            fake.calls(),
            ["create 735x160@2", "release"],
            "late denial cannot move windows"
        );
        assert!(!registry.owned_by(1));
    }

    #[test]
    fn revocation_after_old_lease_released_prevents_replacement() {
        let fake = fake_with(Vec::new(), true, true);
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        registry.acquire(1, MODE_FIXED, None, None, false, "macos:3", 1);
        let (outcome, back) = registry.acquire_with_fallback(
            1,
            MODE_FIXED,
            None,
            None,
            true,
            "macos:4660",
            1,
            || {
                if fake.present() {
                    Ok(())
                } else {
                    Err(CODE_DISABLED)
                }
            },
        );
        assert_eq!(outcome, CreateOutcome::Unavailable(CODE_DISABLED));
        assert_eq!(back.as_deref(), Some("macos:3"));
        assert_eq!(fake.calls(), ["create 1470x320@1", "release"]);
    }

    #[test]
    fn ax_revocation_releases_only_a_lease_that_attempted_migration() {
        let fake = fake_with(Vec::new(), true, true);
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        registry.acquire(1, MODE_FIXED, None, None, true, "macos:3", 1);
        fake.ax.store(false, Ordering::SeqCst);
        assert_eq!(registry.release_if_lost(1).as_deref(), Some("macos:3"));
        assert!(!fake.present());
        registry.acquire(2, MODE_FIXED, None, None, false, "macos:3", 1);
        assert_eq!(registry.release_if_lost(2), None);
        registry.release_all();
        registry.release_all();
        assert_eq!(
            fake.calls(),
            [
                "create 1470x320@1",
                "move 3",
                "release",
                "create 1470x320@1",
                "release"
            ]
        );
    }

    #[test]
    fn concurrent_owner_cleanup_cannot_steal_a_candidate() {
        use std::sync::Barrier;
        let fake = fake_with(Vec::new(), true, true);
        let registry = VirtualDisplayRegistry::new(Arc::clone(&fake));
        let ready = Barrier::new(2);
        std::thread::scope(|threads| {
            let acquire = threads.spawn(|| {
                let mut count = 0;
                registry.acquire_with_fallback(
                    1,
                    MODE_FIXED,
                    None,
                    None,
                    false,
                    "macos:3",
                    1,
                    || {
                        count += 1;
                        if count == 2 {
                            // The candidate exists, but has not been published.
                            ready.wait();
                        }
                        Ok(())
                    },
                )
            });
            ready.wait();
            assert_eq!(registry.off(2), Err(CODE_BUSY));
            assert_eq!(registry.release(1).as_deref(), Some("macos:3"));
            assert!(matches!(
                acquire.join().unwrap().0,
                CreateOutcome::Active { .. }
            ));
        });
        assert_eq!(fake.calls(), ["create 1470x320@1", "release"]);
    }

    #[cfg(all(target_os = "macos", not(virtual_display_bridge_missing)))]
    #[test]
    fn native_no_move_smoke() {
        use std::ffi::c_void;
        use std::time::{Duration, Instant};
        extern "C" {
            fn CGDisplayIsActive(id: u32) -> u32;
            fn CGMainDisplayID() -> u32;
            fn se_vd_pm_assertion_id() -> u32;
            fn IOPMAssertionCopyProperties(id: u32) -> *const c_void;
            fn CFRelease(value: *const c_void);
        }
        fn assertion_exists(id: u32) -> bool {
            let properties = unsafe { IOPMAssertionCopyProperties(id) };
            if properties.is_null() {
                return false;
            }
            unsafe { CFRelease(properties) };
            true
        }
        let backend = native::backend();
        assert!(backend.available(), "{CODE_UNAVAILABLE}");
        if !crate::macos_permissions::desktop_capture_authorized() {
            eprintln!("SKIP_SCREEN_PERMISSION_REQUIRED");
            return;
        }
        if crate::macos_permissions::desktop_session_locked() != Some(false) {
            eprintln!("SKIP_NO_READY_GUI_CONSOLE");
            return;
        }
        let main_before = unsafe { CGMainDisplayID() };
        if main_before == 0 || unsafe { CGDisplayIsActive(main_before) } == 0 {
            eprintln!("SKIP_NO_ACTIVE_GUI_DISPLAY");
            return;
        }
        let rc = backend.create(FIXED_SIZE.0 / 2, FIXED_SIZE.1 / 2, 2);
        assert_eq!(rc, BRIDGE_OK, "{CODE_UNAVAILABLE}");
        let guard = PendingDisplay(Some(&backend));
        let id = backend.display_id();
        assert_ne!(id, main_before);
        assert!(backend.display_present());
        assert_eq!(backend.display_size(), Some(FIXED_SIZE));
        let assertion_id = unsafe { se_vd_pm_assertion_id() };
        assert_ne!(assertion_id, 0);
        assert!(
            assertion_exists(assertion_id),
            "lease assertion not held in IOKit"
        );
        std::thread::sleep(Duration::from_secs(1));
        drop(guard);
        let deadline = Instant::now() + Duration::from_secs(1);
        while (unsafe { CGDisplayIsActive(id) } != 0 || assertion_exists(assertion_id))
            && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(unsafe { CGDisplayIsActive(id) }, 0);
        assert_eq!(unsafe { CGMainDisplayID() }, main_before);
        assert!(
            !assertion_exists(assertion_id),
            "lease assertion still held in IOKit"
        );
    }
}
