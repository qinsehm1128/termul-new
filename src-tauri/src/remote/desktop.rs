//! Local consent, revocation and activity state for the remote desktop routes.
//! Remote transports may inspect consent, but only local commands may change it.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use super::desktop_disconnect_policy::DisconnectPolicy;
use super::tunnel::config::TunnelConfigStore;
use crate::screen;

pub const STATE_EVENT: &str = "remote-desktop://state";
const DEFERRED_REARM_COOLDOWN: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPermissions {
    pub screen_recording: bool,
    pub accessibility: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct DesktopOptIns {
    pub allow_remote_unlock: bool,
    pub allow_wake_on_lan: bool,
    pub disconnect_lock_allowed: bool,
    pub allow_audio: bool,
    pub allow_virtual_display: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopSettingsUpdate {
    pub view_enabled: Option<bool>,
    pub control_enabled: Option<bool>,
    pub allow_remote_unlock: Option<bool>,
    pub allow_wake_on_lan: Option<bool>,
    pub disconnect_lock_allowed: Option<bool>,
    pub allow_audio: Option<bool>,
    pub allow_virtual_display: Option<bool>,
}

impl DesktopSettingsUpdate {
    fn enables_opt_in(&self) -> bool {
        [
            self.allow_remote_unlock,
            self.allow_wake_on_lan,
            self.disconnect_lock_allowed,
            self.allow_audio,
            self.allow_virtual_display,
        ]
        .contains(&Some(true))
    }

    fn apply_opt_ins(&self, current: DesktopOptIns) -> DesktopOptIns {
        DesktopOptIns {
            allow_remote_unlock: self
                .allow_remote_unlock
                .unwrap_or(current.allow_remote_unlock),
            allow_wake_on_lan: self.allow_wake_on_lan.unwrap_or(current.allow_wake_on_lan),
            disconnect_lock_allowed: self
                .disconnect_lock_allowed
                .unwrap_or(current.disconnect_lock_allowed),
            allow_audio: self.allow_audio.unwrap_or(current.allow_audio),
            allow_virtual_display: self
                .allow_virtual_display
                .unwrap_or(current.allow_virtual_display),
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    pub supported: bool,
    pub view_enabled: bool,
    pub control_enabled: bool,
    #[serde(flatten)]
    pub opt_ins: DesktopOptIns,
    pub permissions: DesktopPermissions,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopState {
    pub revision: u64,
    pub viewers: usize,
    pub controllers: usize,
    pub display: Option<String>,
    pub control_enabled: bool,
}

struct State {
    view_enabled: bool,
    control_enabled: bool,
    desired_control_enabled: bool,
    last_deferred_rearm_attempt: Option<Instant>,
    opt_ins: DesktopOptIns,
    disconnect_lock_grant: Arc<AtomicBool>,
    audio_grant: MediaConsent,
    virtual_display_grant: MediaConsent,
    revision: u64,
    viewers: BTreeMap<u64, String>,
    controllers: BTreeSet<u64>,
}

#[derive(Clone)]
pub(crate) struct DisconnectLockProof {
    grant: Arc<AtomicBool>,
    native: bool,
}

impl DisconnectLockProof {
    pub(crate) fn is_current(&self) -> bool {
        self.grant.load(Ordering::SeqCst)
            && (!self.native || crate::host_admission::HostAdmission::global().is_open())
    }
}

/// An opt-out permanently invalidates every clone of the current grant. A
/// later opt-in creates a new generation, never revives a queued request.
#[derive(Clone)]
pub(crate) struct MediaConsent {
    current: Arc<Mutex<bool>>,
    native: bool,
}

impl MediaConsent {
    fn new(native: bool) -> Self {
        Self {
            current: Arc::new(Mutex::new(true)),
            native,
        }
    }

    fn invalidate(&mut self) {
        *self.current.lock().unwrap_or_else(|e| e.into_inner()) = false;
        *self = Self::new(self.native);
    }

    pub(crate) fn is_current(&self) -> bool {
        self.while_current(|| ()).is_some()
    }

    /// Linearize a non-blocking transport send against opt-out. Callers must
    /// not take the desktop service lock or do native work in `send`.
    pub(crate) fn while_current<T>(&self, send: impl FnOnce() -> T) -> Option<T> {
        let current = self.current.lock().unwrap_or_else(|e| e.into_inner());
        (*current && (!self.native || crate::host_admission::HostAdmission::global().is_open()))
            .then(send)
    }
}

pub struct DesktopService {
    store: Option<Arc<TunnelConfigStore>>,
    state: Mutex<State>,
    stop: broadcast::Sender<()>,
    #[cfg(desktop)]
    activity: tokio::sync::watch::Sender<bool>,
    sink: Box<dyn Fn(DesktopState) + Send + Sync>,
    native: bool,
}

static GLOBAL: OnceLock<Arc<DesktopService>> = OnceLock::new();

impl DesktopService {
    fn from_store_with_rearm<F>(
        store: Arc<TunnelConfigStore>,
        native: bool,
        sink: impl Fn(DesktopState) + Send + Sync + 'static,
        rearm: F,
    ) -> Result<Arc<Self>, String>
    where
        F: FnOnce() -> Result<(), screen::ScreenError>,
    {
        let config = store.load()?;
        let desired_control = config.desktop_view_enabled && config.desktop_control_enabled;
        let service = Self::new_with_desired(
            Some(store),
            config.desktop_view_enabled,
            false,
            desired_control,
            config.desktop_opt_ins,
            native,
            sink,
        );
        if native {
            screen::kill_switch();
        }
        if desired_control {
            match rearm() {
                Ok(()) => {
                    service
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .control_enabled = true;
                    audit("desktop_control_enable", "OK");
                }
                Err(error) => {
                    // Never silently overwrite the user's persisted desktop_control_enabled = true
                    // when startup rearm transiently fails (e.g. update restart or macOS TCC delay).
                    // Input stays disarmed until a subsequent rearm succeeds.
                    log::warn!(
                        target: "se_manager::remote::desktop",
                        "operation=desktop_control_enable_startup stable_code={} error={}; keeping persisted desktop_control_enabled=true and deferring rearm",
                        error.code(),
                        error
                    );
                    audit("desktop_control_enable", error.code());
                }
            }
        }
        Ok(service)
    }

    /// Install before starting HTTP/WS listeners; restore persisted local consent.
    pub fn initialize(
        store: Arc<TunnelConfigStore>,
        sink: impl Fn(DesktopState) + Send + Sync + 'static,
    ) -> Result<Arc<Self>, String> {
        screen::host_state::observe_power();
        let disconnect_policy_path = store.parent_dir().join("desktop-disconnect-policy.json");
        let service = Self::from_store_with_rearm(store, true, sink, screen::rearm)?;
        GLOBAL
            .set(service.clone())
            .map_err(|_| "desktop service already initialized".to_string())?;
        // Corrupt or unavailable device preferences disable the policy, not desktop service.
        if let Err(code) = DisconnectPolicy::global().configure_store(disconnect_policy_path) {
            audit("desktop_disconnect_lock_store", code);
        }
        service.emit_state();
        Self::start_replay(&service);
        Ok(service)
    }

    fn start_replay(service: &Arc<Self>) {
        let weak = Arc::downgrade(service);
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                let Some(service) = weak.upgrade() else { break };
                // Include zero snapshots to clear a renderer that missed a stop.
                service.emit_state();
            }
        });
    }

    pub fn global() -> Arc<Self> {
        GLOBAL
            .get()
            .expect("DesktopService must be initialized before remote listeners")
            .clone()
    }

    #[cfg(test)]
    fn new(
        store: Option<Arc<TunnelConfigStore>>,
        view_enabled: bool,
        control_enabled: bool,
        opt_ins: DesktopOptIns,
        native: bool,
        sink: impl Fn(DesktopState) + Send + Sync + 'static,
    ) -> Arc<Self> {
        Self::new_with_desired(
            store,
            view_enabled,
            control_enabled,
            view_enabled && control_enabled,
            opt_ins,
            native,
            sink,
        )
    }

    fn new_with_desired(
        store: Option<Arc<TunnelConfigStore>>,
        view_enabled: bool,
        control_enabled: bool,
        desired_control_enabled: bool,
        opt_ins: DesktopOptIns,
        native: bool,
        sink: impl Fn(DesktopState) + Send + Sync + 'static,
    ) -> Arc<Self> {
        let (stop, _) = broadcast::channel(16);
        Arc::new(Self {
            store,
            state: Mutex::new(State {
                view_enabled,
                control_enabled,
                desired_control_enabled,
                last_deferred_rearm_attempt: None,
                opt_ins,
                disconnect_lock_grant: Arc::new(AtomicBool::new(true)),
                audio_grant: MediaConsent::new(native),
                virtual_display_grant: MediaConsent::new(native),
                revision: 0,
                viewers: BTreeMap::new(),
                controllers: BTreeSet::new(),
            }),
            stop,
            #[cfg(desktop)]
            activity: tokio::sync::watch::channel(false).0,
            sink: Box::new(sink),
            native,
        })
    }

    #[cfg(test)]
    pub(crate) fn for_tests(view_enabled: bool, control_enabled: bool) -> Arc<Self> {
        Self::new(
            None,
            view_enabled,
            control_enabled,
            DesktopOptIns::default(),
            false,
            |_| {},
        )
    }

    fn snapshot(&self, state: &State) -> DesktopSettings {
        DesktopSettings {
            supported: screen::supported(),
            view_enabled: state.view_enabled,
            control_enabled: state.control_enabled,
            opt_ins: state.opt_ins,
            permissions: if self.native {
                permissions()
            } else {
                DesktopPermissions {
                    screen_recording: false,
                    accessibility: false,
                }
            },
        }
    }

    /// If persisted local consent enabled control but startup rearm transiently
    /// failed (e.g. macOS TCC delay), attempt to rearm now without mutating disk config.
    pub fn try_rearm_deferred_control(&self) -> bool {
        if !self.native {
            return false;
        }
        self.try_rearm_deferred_control_inner(false, screen::rearm)
    }

    fn try_rearm_deferred_control_inner<F>(&self, respect_cooldown: bool, rearm: F) -> bool
    where
        F: FnOnce() -> Result<(), screen::ScreenError>,
    {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.view_enabled || !state.desired_control_enabled || state.control_enabled {
            return state.control_enabled;
        }
        if respect_cooldown
            && state
                .last_deferred_rearm_attempt
                .is_some_and(|at| at.elapsed() < DEFERRED_REARM_COOLDOWN)
        {
            return false;
        }
        state.last_deferred_rearm_attempt = Some(Instant::now());
        match rearm() {
            Ok(()) => {
                state.control_enabled = true;
                state.last_deferred_rearm_attempt = None;
                self.emit(&mut state);
                audit("desktop_control_rearm_deferred", "OK");
                log::info!(
                    target: "se_manager::remote::desktop",
                    "operation=desktop_control_rearm_deferred stable_code=OK; restored persisted desktop_control_enabled=true"
                );
                true
            }
            Err(error) => {
                log::debug!(
                    target: "se_manager::remote::desktop",
                    "operation=desktop_control_rearm_deferred stable_code={} error={}",
                    error.code(),
                    error
                );
                false
            }
        }
    }

    pub fn settings(&self) -> DesktopSettings {
        if self.native {
            let _ = self.try_rearm_deferred_control_inner(false, screen::rearm);
        }
        self.snapshot(&self.state.lock().unwrap_or_else(|e| e.into_inner()))
    }

    pub(crate) fn is_native(&self) -> bool {
        self.native
    }

    pub fn view_enabled(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .view_enabled
    }

    pub fn control_enabled(&self) -> bool {
        if self.native {
            let _ = self.try_rearm_deferred_control_inner(true, screen::rearm);
        }
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .control_enabled
    }

    /// Local consent only; callers still need to enforce scope and feature availability.
    pub fn opt_ins(&self) -> DesktopOptIns {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).opt_ins
    }

    pub(crate) fn audio_consent(&self) -> Option<MediaConsent> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        (state.view_enabled && state.opt_ins.allow_audio && state.audio_grant.is_current())
            .then(|| state.audio_grant.clone())
    }

    pub(crate) fn virtual_display_consent(&self) -> Option<MediaConsent> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        (state.view_enabled
            && state.control_enabled
            && state.opt_ins.allow_virtual_display
            && state.virtual_display_grant.is_current())
        .then(|| state.virtual_display_grant.clone())
    }

    /// Capture on controller admission, not when the connection drops. The
    /// proof is invalidated permanently by a local opt-out, control stop or shutdown.
    pub(crate) fn disconnect_lock_proof(&self) -> Option<DisconnectLockProof> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.view_enabled || !state.control_enabled || !state.opt_ins.disconnect_lock_allowed {
            return None;
        }
        let proof = DisconnectLockProof {
            grant: state.disconnect_lock_grant.clone(),
            native: self.native,
        };
        proof.is_current().then_some(proof)
    }

    /// Called by host lifecycle before draining existing connections.
    pub(crate) fn stop_host_media() {
        if let Some(service) = GLOBAL.get() {
            {
                let mut state = service.state.lock().unwrap_or_else(|e| e.into_inner());
                service.invalidate_disconnect_locks(&mut state);
                state.audio_grant.invalidate();
                state.virtual_display_grant.invalidate();
                state.viewers.clear();
                state.controllers.clear();
                let _ = service.stop.send(());
            }
            if service.native {
                screen::host_state::set_prevent_display_sleep(false);
            }
            screen::virtual_display::registry().release_all();
        }
    }

    pub fn subscribe_stop(&self) -> broadcast::Receiver<()> {
        self.stop.subscribe()
    }

    fn persist(&self, view: bool, control: bool, opt_ins: DesktopOptIns) -> Result<(), String> {
        match &self.store {
            Some(store) => store.set_desktop_settings(view, control, opt_ins),
            None => Ok(()),
        }
    }

    fn invalidate_disconnect_locks(&self, state: &mut State) {
        state.disconnect_lock_grant.store(false, Ordering::SeqCst);
        state.disconnect_lock_grant = Arc::new(AtomicBool::new(true));
        if self.native {
            DisconnectPolicy::global().cancel_pending();
        }
    }

    fn kill(&self, state: &mut State, stop_streams: bool) {
        self.invalidate_disconnect_locks(state);
        state.virtual_display_grant.invalidate();
        state.control_enabled = false;
        state.desired_control_enabled = false;
        state.last_deferred_rearm_attempt = None;
        state.controllers.clear();
        if self.native {
            screen::kill_switch();
        }
        if stop_streams {
            state.audio_grant.invalidate();
            state.viewers.clear();
            if self.native {
                screen::host_state::set_prevent_display_sleep(false);
            }
            let _ = self.stop.send(());
        }
    }

    #[cfg(test)]
    pub(crate) fn set_settings(
        &self,
        view_enabled: bool,
        control_enabled: bool,
    ) -> Result<DesktopSettings, String> {
        self.update_settings(DesktopSettingsUpdate {
            view_enabled: Some(view_enabled),
            control_enabled: Some(control_enabled),
            ..Default::default()
        })
    }

    pub fn update_settings(
        &self,
        update: DesktopSettingsUpdate,
    ) -> Result<DesktopSettings, String> {
        const OPERATION: &str = "desktop_settings_update";
        audit(OPERATION, "BEGIN");
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let opt_ins = update.apply_opt_ins(state.opt_ins);
        let update_screen = update.view_enabled.is_some() || update.control_enabled.is_some();
        if !update_screen && opt_ins == state.opt_ins {
            audit(OPERATION, "OK");
            return Ok(self.snapshot(&state));
        }
        // Explicit local opt-outs take effect even if persistence subsequently fails.
        if state.opt_ins.allow_audio && !opt_ins.allow_audio {
            state.audio_grant.invalidate();
            state.opt_ins.allow_audio = false;
        }
        if state.opt_ins.allow_virtual_display && !opt_ins.allow_virtual_display {
            state.virtual_display_grant.invalidate();
            state.opt_ins.allow_virtual_display = false;
        }
        if state.opt_ins.disconnect_lock_allowed && !opt_ins.disconnect_lock_allowed {
            self.invalidate_disconnect_locks(&mut state);
            state.opt_ins.disconnect_lock_allowed = false;
        }
        if self.native && update.enables_opt_in() && !desktop_opt_ins_supported() {
            audit(OPERATION, "SCREEN_UNSUPPORTED");
            return Err("SCREEN_UNSUPPORTED".into());
        }
        let view_enabled = update.view_enabled.unwrap_or(state.view_enabled);
        // Input cannot remain armed with screen sharing disabled.
        let desired_control = view_enabled
            && update
                .control_enabled
                .unwrap_or(state.desired_control_enabled);
        let control_enabled = if update_screen {
            desired_control
        } else {
            state.control_enabled
        };
        if update_screen {
            state.view_enabled = view_enabled;
            if !control_enabled {
                self.kill(&mut state, !view_enabled);
            } else if !state.control_enabled && self.native {
                if let Err(error) = screen::rearm() {
                    self.emit(&mut state);
                    audit("desktop_control_enable", error.code());
                    audit(OPERATION, error.code());
                    return Err(error.to_string());
                }
            }
        }
        if let Err(error) = self.persist(view_enabled, desired_control, opt_ins) {
            // Failed writes must never leave newly-enabled input live.
            if update_screen {
                self.kill(&mut state, !view_enabled);
                self.emit(&mut state);
            }
            audit(OPERATION, "PERSIST_FAILED");
            return Err(error);
        }
        state.control_enabled = control_enabled;
        state.desired_control_enabled = desired_control;
        if control_enabled {
            state.last_deferred_rearm_attempt = None;
        }
        state.opt_ins = opt_ins;
        self.emit(&mut state);
        if update_screen {
            audit(
                if control_enabled {
                    "desktop_control_enable"
                } else {
                    "desktop_control_disable"
                },
                "OK",
            );
        }
        audit(OPERATION, "OK");
        Ok(self.snapshot(&state))
    }

    pub fn emergency_stop(&self) -> Result<(), String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        self.kill(&mut state, true);
        let result = self.persist(state.view_enabled, false, state.opt_ins);
        self.emit(&mut state);
        audit(
            "desktop_emergency_stop",
            if result.is_ok() {
                "OK"
            } else {
                "PERSIST_FAILED"
            },
        );
        result
    }

    pub fn emit_state(&self) {
        self.emit(&mut self.state.lock().unwrap_or_else(|e| e.into_inner()));
    }

    fn emit(&self, state: &mut State) {
        state.revision = state.revision.saturating_add(1);
        let active = !state.viewers.is_empty() || !state.controllers.is_empty();
        if self.native {
            screen::host_state::set_prevent_display_sleep(active);
        }
        #[cfg(desktop)]
        self.activity.send_if_modified(|current| {
            let changed = *current != active;
            *current = active;
            changed
        });
        (self.sink)(DesktopState {
            revision: state.revision,
            viewers: state.viewers.len(),
            controllers: state.controllers.len(),
            display: state.viewers.values().next().cloned(),
            control_enabled: state.control_enabled,
        });
    }

    pub fn viewer_started(&self, id: u64, display: String) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.view_enabled {
            state.viewers.insert(id, display);
            self.emit(&mut state);
        }
    }

    pub fn viewer_stopped(&self, id: u64) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.viewers.remove(&id);
        state.controllers.remove(&id);
        self.emit(&mut state);
    }

    pub fn set_viewer_display(&self, id: u64, display: String) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(current) = state.viewers.get_mut(&id) {
            *current = display;
            self.emit(&mut state);
        }
    }

    pub fn controller_stopped(&self, id: u64) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.controllers.remove(&id);
        self.emit(&mut state);
    }

    pub fn controller_active(&self, id: u64) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.control_enabled && state.viewers.contains_key(&id) {
            state.controllers.insert(id);
            self.emit(&mut state);
        }
    }
}

/// Native desktop wiring only. The headless server never calls this installer;
/// browser clients retain the existing app-local emergency action.
#[cfg(desktop)]
impl DesktopService {
    pub fn install_emergency_shortcut(self: &Arc<Self>, app: tauri::AppHandle) {
        emergency_shortcut::install(self, app);
    }
}

#[cfg(desktop)]
mod emergency_shortcut {
    use super::*;
    use tauri_plugin_global_shortcut::{
        Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
    };

    fn shortcut() -> Shortcut {
        // SUPER is Command on macOS and the Windows/Super key elsewhere.
        Shortcut::new(
            Some(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER),
            Code::Period,
        )
    }

    trait Plugin {
        fn register(&self) -> Result<(), String>;
        fn unregister(&self) -> Result<(), String>;
    }

    struct NativePlugin {
        app: tauri::AppHandle,
        service: std::sync::Weak<DesktopService>,
    }

    impl Plugin for NativePlugin {
        fn register(&self) -> Result<(), String> {
            let service = self.service.clone();
            self.app
                .global_shortcut()
                .on_shortcut(shortcut(), move |_, _, event| {
                    // Never take the service lock in the OS/main-thread callback:
                    // unregister/register also marshal their work to that thread.
                    let service = service.clone();
                    let state = event.state;
                    tauri::async_runtime::spawn_blocking(move || {
                        if let Some(service) = service.upgrade() {
                            trigger(&service, state);
                        }
                    });
                })
                .map_err(|error| error.to_string())
        }

        fn unregister(&self) -> Result<(), String> {
            self.app
                .global_shortcut()
                .unregister(shortcut())
                .map_err(|error| error.to_string())
        }
    }

    #[derive(Default)]
    struct Registration {
        registered: bool,
    }

    impl Registration {
        fn reconcile(&mut self, plugin: &impl Plugin, active: bool) {
            if active == self.registered {
                return;
            }
            let operation = if active {
                "desktop_emergency_shortcut_register"
            } else {
                "desktop_emergency_shortcut_unregister"
            };
            let result = if active {
                plugin.register()
            } else {
                plugin.unregister()
            };
            match result {
                Ok(()) => {
                    self.registered = active;
                    audit(operation, "OK");
                }
                Err(error) => {
                    // Retain the actual registration state and retry on the next
                    // tick. The banner/app-local shortcut remain usable.
                    log::warn!(target: "se_manager::remote::desktop",
                        "operation={operation} shortcut=Ctrl+Alt+Super+Period stable_code=SHORTCUT_FAILED error={error}; app-local emergency stop remains available");
                }
            }
        }
    }

    fn trigger(service: &DesktopService, state: ShortcutState) {
        if state != ShortcutState::Pressed || !*service.activity.borrow() {
            return;
        }
        audit("desktop_emergency_shortcut_trigger", "OK");
        // Same kill-switch/release/stream-close/persistence path as the banner.
        if let Err(error) = service.emergency_stop() {
            log::warn!(target: "se_manager::remote::desktop",
                "operation=desktop_emergency_shortcut_trigger stable_code=PERSIST_FAILED error={error}");
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::cell::Cell;

        #[derive(Default)]
        struct MockPlugin {
            registers: Cell<usize>,
            unregisters: Cell<usize>,
            fail_register: Cell<bool>,
            fail_unregister: Cell<bool>,
        }

        impl Plugin for MockPlugin {
            fn register(&self) -> Result<(), String> {
                self.registers.set(self.registers.get() + 1);
                if self.fail_register.get() {
                    Err("occupied".into())
                } else {
                    Ok(())
                }
            }
            fn unregister(&self) -> Result<(), String> {
                self.unregisters.set(self.unregisters.get() + 1);
                if self.fail_unregister.get() {
                    Err("OS error".into())
                } else {
                    Ok(())
                }
            }
        }

        fn sync(registration: &mut Registration, plugin: &MockPlugin, service: &DesktopService) {
            registration.reconcile(plugin, *service.activity.borrow());
        }

        #[test]
        fn registers_only_during_activity_until_last_viewer_and_controller_leave() {
            let service = DesktopService::for_tests(true, true);
            let plugin = MockPlugin::default();
            let mut registration = Registration::default();
            sync(&mut registration, &plugin, &service);
            assert_eq!(
                plugin.registers.get(),
                0,
                "enabled settings are not activity"
            );
            service.viewer_started(1, "primary".into());
            sync(&mut registration, &plugin, &service);
            service.viewer_started(2, "primary".into());
            service.controller_active(2);
            sync(&mut registration, &plugin, &service);
            assert_eq!(plugin.registers.get(), 1);
            service.viewer_stopped(1);
            sync(&mut registration, &plugin, &service);
            assert_eq!(plugin.unregisters.get(), 0);
            service.viewer_stopped(2);
            sync(&mut registration, &plugin, &service);
            sync(&mut registration, &plugin, &service);
            assert_eq!(plugin.unregisters.get(), 1);
            assert!(!registration.registered);
            service.viewer_started(3, "primary".into());
            sync(&mut registration, &plugin, &service);
            assert_eq!(plugin.registers.get(), 2, "new activity re-registers");
            service.emergency_stop().unwrap();
            sync(&mut registration, &plugin, &service);
            assert_eq!(plugin.unregisters.get(), 2, "emergency stop unregisters");
        }

        #[test]
        fn stopping_control_does_not_unregister_while_viewing() {
            let service = DesktopService::for_tests(true, true);
            let plugin = MockPlugin::default();
            let mut registration = Registration::default();
            service.viewer_started(1, "primary".into());
            service.controller_active(1);
            sync(&mut registration, &plugin, &service);
            service.controller_stopped(1);
            sync(&mut registration, &plugin, &service);
            assert!(registration.registered, "viewer still needs emergency stop");
            assert!(service.state.lock().unwrap().controllers.is_empty());
            service.set_settings(true, false).unwrap();
            sync(&mut registration, &plugin, &service);
            assert!(registration.registered);
            service.set_settings(false, false).unwrap();
            sync(&mut registration, &plugin, &service);
            assert!(!registration.registered);
            assert_eq!(plugin.unregisters.get(), 1);
        }

        #[test]
        fn failed_register_and_unregister_preserve_actual_state_and_retry() {
            let plugin = MockPlugin::default();
            let mut registration = Registration::default();
            plugin.fail_register.set(true);
            registration.reconcile(&plugin, true);
            assert!(!registration.registered);
            registration.reconcile(&plugin, false);
            assert_eq!(plugin.unregisters.get(), 0);
            plugin.fail_register.set(false);
            registration.reconcile(&plugin, true);
            assert!(registration.registered);
            plugin.fail_unregister.set(true);
            registration.reconcile(&plugin, false);
            assert!(registration.registered);
            plugin.fail_unregister.set(false);
            registration.reconcile(&plugin, false);
            assert!(!registration.registered);
            assert_eq!(plugin.registers.get(), 2);
            assert_eq!(plugin.unregisters.get(), 2);
        }

        #[test]
        fn press_uses_shared_stop_and_unregisters_release_or_idle_does_nothing() {
            let service = DesktopService::for_tests(true, true);
            let plugin = MockPlugin::default();
            let mut registration = Registration::default();
            let mut stop = service.subscribe_stop();
            trigger(&service, ShortcutState::Pressed);
            assert!(
                service.control_enabled(),
                "idle callback must not change settings"
            );
            service.viewer_started(1, "primary".into());
            service.controller_active(1);
            sync(&mut registration, &plugin, &service);
            trigger(&service, ShortcutState::Released);
            assert!(service.control_enabled());
            assert!(stop.try_recv().is_err());
            trigger(&service, ShortcutState::Pressed);
            assert!(!service.control_enabled());
            assert!(service.view_enabled());
            assert!(stop.try_recv().is_ok(), "emergency path closes streams");
            assert!(service.state.lock().unwrap().viewers.is_empty());
            assert!(service.state.lock().unwrap().controllers.is_empty());
            sync(&mut registration, &plugin, &service);
            assert_eq!(plugin.unregisters.get(), 1);
            trigger(&service, ShortcutState::Pressed);
            assert!(
                stop.try_recv().is_err(),
                "stale callback is ignored after activity ends"
            );
        }

        #[test]
        fn shortcut_is_exact_control_alt_super_period() {
            let expected: Shortcut = "Ctrl+Alt+Super+Period".parse().unwrap();
            assert_eq!(shortcut().id(), expected.id());
        }
    }

    pub(super) fn install(service: &Arc<DesktopService>, app: tauri::AppHandle) {
        let mut activity = service.activity.subscribe();
        let plugin = NativePlugin {
            app,
            service: Arc::downgrade(service),
        };
        tauri::async_runtime::spawn(async move {
            let mut registration = Registration::default();
            let mut plugin = plugin;
            loop {
                let active = *activity.borrow_and_update();
                // The Tauri plugin waits for its main-thread registration job.
                // Run it outside both the async executor and the service lock.
                match tauri::async_runtime::spawn_blocking(move || {
                    registration.reconcile(&plugin, active);
                    (registration, plugin)
                })
                .await
                {
                    Ok(next) => (registration, plugin) = next,
                    Err(error) => {
                        log::warn!(target: "se_manager::remote::desktop",
                            "operation=desktop_emergency_shortcut_worker stable_code=WORKER_FAILED error={error}");
                        break;
                    }
                }
                if registration.registered == active {
                    if activity.changed().await.is_err() {
                        break;
                    }
                } else {
                    tokio::select! {
                        changed = activity.changed() => {
                            if changed.is_err() { break; }
                        }
                        // Retry transient OS registration/unregistration failures.
                        _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
                    }
                }
            }
        });
    }
}

fn desktop_opt_ins_supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        // An active console can opt into a virtual display even without a physical display.
        crate::macos_permissions::desktop_session_active()
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

fn audit(operation: &str, code: &str) {
    log::info!(target: "se_manager::remote::desktop", "operation={operation} device_id=local display=none stable_code={code}");
}

fn permissions() -> DesktopPermissions {
    #[cfg(target_os = "macos")]
    {
        #[link(name = "ApplicationServices", kind = "framework")]
        extern "C" {
            fn AXIsProcessTrusted() -> u8;
            fn CGPreflightScreenCaptureAccess() -> u8;
        }
        // Passive TCC queries only; opening settings must not prompt.
        unsafe {
            DesktopPermissions {
                screen_recording: CGPreflightScreenCaptureAccess() != 0,
                accessibility: AXIsProcessTrusted() != 0,
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        DesktopPermissions {
            screen_recording: screen::supported(),
            accessibility: screen::supported(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn observed() -> (Arc<DesktopService>, Arc<Mutex<Vec<DesktopState>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let output = events.clone();
        let service = DesktopService::new(
            None,
            true,
            false,
            DesktopOptIns::default(),
            false,
            move |state| output.lock().unwrap().push(state),
        );
        (service, events)
    }

    #[tokio::test]
    async fn periodic_replay_restores_current_state_without_new_activity() {
        let (service, events) = observed();
        service.viewer_started(7, "Display 1".into());
        let mut expected = events.lock().unwrap().last().unwrap().clone();
        events.lock().unwrap().clear();
        DesktopService::start_replay(&service);
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if !events.lock().unwrap().is_empty() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        expected.revision += 1;
        assert_eq!(events.lock().unwrap().last(), Some(&expected));
        service.viewer_stopped(7);
        events.lock().unwrap().clear();
        service.emit_state();
        assert_eq!(events.lock().unwrap().last().unwrap().viewers, 0);
    }

    #[test]
    fn settings_serialize_camel_case_with_boolean_permissions() {
        let service = DesktopService::for_tests(true, false);
        let value = serde_json::to_value(service.settings()).unwrap();
        assert_eq!(value["viewEnabled"], true);
        assert_eq!(value["controlEnabled"], false);
        assert!(value["supported"].is_boolean());
        assert!(value["permissions"]["screenRecording"].is_boolean());
        assert!(value["permissions"]["accessibility"].is_boolean());
        for key in [
            "allowRemoteUnlock",
            "allowWakeOnLan",
            "disconnectLockAllowed",
            "allowAudio",
            "allowVirtualDisplay",
        ] {
            assert_eq!(value[key], false, "{key} must default to false");
        }
    }

    #[test]
    fn desktop_settings_update_is_strict_and_incremental() {
        let service = DesktopService::for_tests(true, true);
        let patch = serde_json::from_str(
            r#"{
            "allowRemoteUnlock":true,"allowWakeOnLan":true,"disconnectLockAllowed":true,
            "allowAudio":true,"allowVirtualDisplay":true
        }"#,
        )
        .unwrap();
        service.update_settings(patch).unwrap();
        let patch = serde_json::from_str(r#"{"allowAudio":false}"#).unwrap();
        let value = serde_json::to_value(service.update_settings(patch).unwrap()).unwrap();
        assert_eq!(value["allowAudio"], false);
        assert_eq!(value["allowRemoteUnlock"], true);
        assert_eq!(value["allowWakeOnLan"], true);
        assert_eq!(value["disconnectLockAllowed"], true);
        assert_eq!(value["allowVirtualDisplay"], true);
        assert_eq!(value["viewEnabled"], true);
        assert_eq!(value["controlEnabled"], true);
        for malformed in [
            r#"{"allowAudio":"true"}"#,
            r#"{"allowAudiio":true}"#,
            r#"{"allowAudio":true,"allowAudio":false}"#,
        ] {
            assert!(serde_json::from_str::<DesktopSettingsUpdate>(malformed).is_err());
        }
    }

    #[test]
    fn desktop_settings_commands_reject_non_operator_webviews() {
        assert_eq!(require_settings_operator("main"), Ok(()));
        for label in ["plugin-floating", "browser-tab-fixture"] {
            assert_eq!(require_settings_operator(label), Err("FORBIDDEN".into()));
        }
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn desktop_settings_opt_in_rejects_unsupported_hosts() {
        let service =
            DesktopService::new(None, true, false, DesktopOptIns::default(), true, |_| {});
        let patch = serde_json::from_str(r#"{"allowVirtualDisplay":true}"#).unwrap();
        assert_eq!(
            service.update_settings(patch),
            Err("SCREEN_UNSUPPORTED".into())
        );
        assert_eq!(service.opt_ins(), DesktopOptIns::default());
    }

    #[test]
    fn disconnect_lock_proof_does_not_revive_after_opt_out_or_control_stop() {
        let service = DesktopService::for_tests(true, true);
        let update_policy = |allowed| {
            service
                .update_settings(DesktopSettingsUpdate {
                    disconnect_lock_allowed: Some(allowed),
                    ..Default::default()
                })
                .unwrap();
        };
        assert!(service.disconnect_lock_proof().is_none());
        update_policy(true);
        let old = service.disconnect_lock_proof().unwrap();
        assert!(old.is_current());
        update_policy(false);
        assert!(service.disconnect_lock_proof().is_none());
        update_policy(true);
        assert!(!old.is_current());
        let old = service.disconnect_lock_proof().unwrap();
        assert!(old.is_current());
        service.set_settings(true, false).unwrap();
        assert!(service.disconnect_lock_proof().is_none());
        service.set_settings(true, true).unwrap();
        assert!(!old.is_current());
        let old = service.disconnect_lock_proof().unwrap();
        service.emergency_stop().unwrap();
        assert!(!old.is_current());
        assert!(service.disconnect_lock_proof().is_none());
    }

    #[test]
    fn emergency_stop_notifies_all_subscribers_and_resets_activity() {
        let (service, events) = observed();
        let mut first = service.subscribe_stop();
        let mut second = service.subscribe_stop();
        service.set_settings(true, true).unwrap();
        service.viewer_started(1, "Display 1".into());
        service.controller_active(1);
        service.emergency_stop().unwrap();
        assert_eq!(first.try_recv(), Ok(()));
        assert_eq!(second.try_recv(), Ok(()));
        assert!(service.view_enabled());
        assert!(!service.control_enabled());
        let state = events.lock().unwrap().last().unwrap().clone();
        assert_eq!(
            state,
            DesktopState {
                revision: 4,
                viewers: 0,
                controllers: 0,
                display: None,
                control_enabled: false
            }
        );
    }

    #[test]
    fn disable_view_stops_streams_and_control() {
        let service = DesktopService::for_tests(true, true);
        let mut stop = service.subscribe_stop();
        let settings = service.set_settings(false, true).unwrap();
        assert!(!settings.view_enabled);
        assert!(!settings.control_enabled);
        assert_eq!(stop.try_recv(), Ok(()));
    }

    #[test]
    fn disable_control_preserves_viewers_and_reenable_works() {
        let (service, events) = observed();
        service.set_settings(true, true).unwrap();
        service.viewer_started(1, "Display".into());
        service.controller_active(1);
        service.set_settings(true, false).unwrap();
        assert_eq!(events.lock().unwrap().last().unwrap().viewers, 1);
        assert_eq!(events.lock().unwrap().last().unwrap().controllers, 0);
        service.controller_active(1);
        assert_eq!(events.lock().unwrap().last().unwrap().controllers, 0);
        service.set_settings(true, true).unwrap();
        service.controller_active(1);
        assert_eq!(events.lock().unwrap().last().unwrap().controllers, 1);
    }

    #[test]
    fn viewer_lifecycle_is_idempotent_and_tracks_display() {
        let (service, events) = observed();
        service.set_settings(true, true).unwrap();
        service.viewer_started(5, "First".into());
        service.viewer_started(5, "Replacement".into());
        service.set_viewer_display(5, "Second".into());
        service.controller_active(5);
        service.controller_active(5);
        let state = events.lock().unwrap().last().unwrap().clone();
        assert_eq!((state.viewers, state.controllers), (1, 1));
        assert_eq!(state.display.as_deref(), Some("Second"));
        service.viewer_stopped(5);
        service.viewer_stopped(5);
        let state = events.lock().unwrap().last().unwrap().clone();
        assert_eq!(
            (state.viewers, state.controllers, state.display),
            (0, 0, None)
        );
    }

    #[test]
    fn stopped_view_does_not_admit_viewer_or_controller() {
        let (service, events) = observed();
        service.set_settings(false, false).unwrap();
        service.viewer_started(5, "Display".into());
        service.controller_active(5);
        assert_eq!(events.lock().unwrap().last().unwrap().viewers, 0);
        assert_eq!(events.lock().unwrap().last().unwrap().controllers, 0);
    }

    #[test]
    fn service_updates_and_emergency_stop_persist_in_existing_store() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(TunnelConfigStore::new(dir.path().to_path_buf()));
        let service = DesktopService::new(
            Some(store.clone()),
            true,
            false,
            DesktopOptIns::default(),
            false,
            |_| {},
        );
        service.set_settings(true, true).unwrap();
        assert!(store.load().unwrap().desktop_control_enabled);
        service.emergency_stop().unwrap();
        let config = store.load().unwrap();
        assert!(config.desktop_view_enabled);
        assert!(!config.desktop_control_enabled);
        service.set_settings(false, false).unwrap();
        assert!(!store.load().unwrap().desktop_view_enabled);
    }

    #[test]
    fn desktop_settings_reopen_preserves_opt_ins_without_exposing_pairing_token() {
        const SENTINEL: &str = "DO_NOT_EXPOSE_PAIRING_TOKEN";
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(TunnelConfigStore::new(dir.path().to_path_buf()));
        store.set_pairing_token(Some(SENTINEL)).unwrap();
        let service = DesktopService::new(
            Some(store.clone()),
            true,
            false,
            DesktopOptIns::default(),
            false,
            |_| {},
        );
        let patch = serde_json::from_str(r#"{"allowWakeOnLan":true,"allowAudio":true}"#).unwrap();
        let response = service.update_settings(patch).unwrap();
        assert!(!serde_json::to_string(&response).unwrap().contains(SENTINEL));

        let legacy = serde_json::from_str(r#"{"viewEnabled":true,"controlEnabled":true}"#).unwrap();
        service.update_settings(legacy).unwrap();
        service.emergency_stop().unwrap();
        let reopened = TunnelConfigStore::new(dir.path().to_path_buf());
        let config = reopened.load().unwrap();
        let service = DesktopService::new(
            None,
            config.desktop_view_enabled,
            config.desktop_control_enabled,
            config.desktop_opt_ins,
            false,
            |_| {},
        );
        assert!(!service.control_enabled());
        assert_eq!(service.opt_ins(), response.opt_ins);
        assert!(service.opt_ins().allow_wake_on_lan);
        assert!(service.opt_ins().allow_audio);
        assert!(!service.opt_ins().allow_virtual_display);
        assert!(!serde_json::to_string(&service.settings())
            .unwrap()
            .contains(SENTINEL));
        assert_eq!(reopened.pairing_token().unwrap().as_deref(), Some(SENTINEL));
    }

    #[test]
    fn failed_save_still_revokes_live_audio_and_virtual_display_grants() {
        let dir = tempfile::tempdir().unwrap();
        let blocked = dir.path().join("not-a-directory");
        std::fs::write(&blocked, "blocked").unwrap();
        let service = DesktopService::new(
            Some(Arc::new(TunnelConfigStore::new(blocked))),
            true,
            true,
            DesktopOptIns {
                allow_audio: true,
                allow_virtual_display: true,
                ..Default::default()
            },
            false,
            |_| {},
        );
        let audio = service.audio_consent().unwrap();
        let display = service.virtual_display_consent().unwrap();
        assert!(service
            .update_settings(DesktopSettingsUpdate {
                allow_audio: Some(false),
                allow_virtual_display: Some(false),
                ..Default::default()
            })
            .is_err());
        assert!(!audio.is_current() && !display.is_current());
        assert!(service.audio_consent().is_none() && service.virtual_display_consent().is_none());
    }

    #[test]
    fn persistence_failure_still_revokes_and_broadcasts_stop() {
        let dir = tempfile::tempdir().unwrap();
        let blocked = dir.path().join("not-a-directory");
        std::fs::write(&blocked, "blocked").unwrap();
        let store = Arc::new(TunnelConfigStore::new(blocked));
        let service = DesktopService::new(
            Some(store),
            true,
            true,
            DesktopOptIns::default(),
            false,
            |_| {},
        );
        let mut stop = service.subscribe_stop();
        let patch = serde_json::from_str(r#"{"allowAudio":true}"#).unwrap();
        assert!(service.update_settings(patch).is_err());
        assert!(!service.opt_ins().allow_audio);
        assert!(service.control_enabled());
        assert_eq!(stop.try_recv(), Err(broadcast::error::TryRecvError::Empty));
        assert!(service.emergency_stop().is_err());
        assert!(!service.control_enabled());
        assert_eq!(stop.try_recv(), Ok(()));
        assert!(service.set_settings(true, true).is_err());
        assert!(!service.control_enabled());
    }

    #[test]
    fn startup_rearm_failure_preserves_persisted_control_and_auto_rearms_when_ready() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(TunnelConfigStore::new(dir.path().to_path_buf()));
        store
            .set_desktop_settings(true, true, DesktopOptIns::default())
            .unwrap();

        let events = Arc::new(Mutex::new(Vec::new()));
        let output = events.clone();
        let service = DesktopService::from_store_with_rearm(
            store.clone(),
            false,
            move |state| output.lock().unwrap().push(state),
            || Err(screen::ScreenError::InputPermissionRequired),
        )
        .unwrap();

        // Startup failure must NOT overwrite persisted desktop_control_enabled = true.
        assert!(
            store.load().unwrap().desktop_control_enabled,
            "transient startup rearm failure must not persist desktop_control_enabled=false"
        );
        // Input remains disarmed until rearm actually succeeds.
        assert!(!service.control_enabled());

        // Toggling an unrelated opt-in must also keep persisted desktop_control_enabled = true.
        service
            .update_settings(DesktopSettingsUpdate {
                allow_audio: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert!(store.load().unwrap().desktop_control_enabled);
        assert!(!service.control_enabled());

        // While permission is still missing, deferred rearm keeps control off.
        assert!(!service.try_rearm_deferred_control_inner(false, || {
            Err(screen::ScreenError::InputPermissionRequired)
        }));
        assert!(!service.control_enabled());

        // Once Accessibility permission is ready, deferred rearm restores control and emits state.
        assert!(service.try_rearm_deferred_control_inner(false, || Ok(())));
        assert!(service.control_enabled());
        assert!(store.load().unwrap().desktop_control_enabled);
        assert_eq!(
            events
                .lock()
                .unwrap()
                .last()
                .map(|state| state.control_enabled),
            Some(true)
        );
    }

    #[test]
    fn explicit_emergency_stop_or_disable_prevents_deferred_rearm() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(TunnelConfigStore::new(dir.path().to_path_buf()));
        store
            .set_desktop_settings(true, true, DesktopOptIns::default())
            .unwrap();

        let service = DesktopService::from_store_with_rearm(
            store.clone(),
            false,
            |_| {},
            || Err(screen::ScreenError::InputPermissionRequired),
        )
        .unwrap();
        assert!(store.load().unwrap().desktop_control_enabled);

        // Explicit emergency stop permanently revokes intent and persists false.
        service.emergency_stop().unwrap();
        assert!(!store.load().unwrap().desktop_control_enabled);
        assert!(!service.try_rearm_deferred_control_inner(false, || Ok(())));
        assert!(!service.control_enabled());
    }

    #[test]
    fn active_session_tracks_viewers_and_clears_on_stop_or_emergency_stop() {
        let (service, events) = observed();
        assert!(!service.is_native());
        service.viewer_started(1, "Display 1".into());
        assert_eq!(events.lock().unwrap().last().unwrap().viewers, 1);
        service.viewer_started(2, "Display 1".into());
        assert_eq!(events.lock().unwrap().last().unwrap().viewers, 2);
        service.viewer_stopped(1);
        assert_eq!(events.lock().unwrap().last().unwrap().viewers, 1);
        service.viewer_stopped(2);
        assert_eq!(events.lock().unwrap().last().unwrap().viewers, 0);

        service.viewer_started(3, "Display 1".into());
        assert_eq!(events.lock().unwrap().last().unwrap().viewers, 1);
        service.emergency_stop().unwrap();
        assert_eq!(events.lock().unwrap().last().unwrap().viewers, 0);
        assert_eq!(events.lock().unwrap().last().unwrap().controllers, 0);
    }
}

fn require_settings_operator(webview_label: &str) -> Result<(), String> {
    if webview_label == "main" {
        return Ok(());
    }
    audit("desktop_settings_operator", "FORBIDDEN");
    Err("FORBIDDEN".into())
}

#[tauri::command]
pub fn get_remote_desktop_settings(webview: tauri::Webview) -> Result<DesktopSettings, String> {
    require_settings_operator(webview.label())?;
    Ok(DesktopService::global().settings())
}

#[tauri::command]
pub fn set_remote_desktop_settings(
    webview: tauri::Webview,
    view_enabled: Option<bool>,
    control_enabled: Option<bool>,
    allow_remote_unlock: Option<bool>,
    allow_wake_on_lan: Option<bool>,
    disconnect_lock_allowed: Option<bool>,
    allow_audio: Option<bool>,
    allow_virtual_display: Option<bool>,
) -> Result<DesktopSettings, String> {
    require_settings_operator(webview.label())?;
    DesktopService::global().update_settings(DesktopSettingsUpdate {
        view_enabled,
        control_enabled,
        allow_remote_unlock,
        allow_wake_on_lan,
        disconnect_lock_allowed,
        allow_audio,
        allow_virtual_display,
    })
}

#[tauri::command]
pub fn remote_desktop_emergency_stop() -> Result<(), String> {
    DesktopService::global().emergency_stop()
}
