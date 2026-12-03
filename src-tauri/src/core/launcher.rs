//! Core process discovery, spawning, and the minimal role server.
//!
//! The GUI owns only the client-side launch/reuse operation. Core processes do
//! not receive a kill-on-drop relationship from the GUI. The actual Terminal
//! and ACP service handlers are layered on top of this role server later.

use super::ipc::{
    component_build_id, prepare_runtime_dir, read_json_frame, write_json_frame, CoreEndpoint,
    CoreError, CoreHello, CoreHelloAck, CoreRequest, CoreRole, CURRENT_PROTOCOL_VERSION,
};
use super::transport::{connect_core, CoreStream};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

#[derive(Debug)]
pub struct CoreProcess {
    pub role: CoreRole,
    pub endpoint: CoreEndpoint,
    pub pid: u32,
    pub reused: bool,
    pub remote_build_id: Option<String>,
    pub remote_capabilities: Vec<String>,
    pub active_resources: u32,
    pub reconciliation_deferred: bool,
    child: Option<Child>,
}

impl CoreProcess {
    pub fn is_owned_child(&self) -> bool {
        self.child.is_some()
    }
}

#[derive(Debug, Clone)]
pub struct CoreLaunchConfig {
    pub profile_root: PathBuf,
    pub executable: PathBuf,
    pub ready_timeout: Duration,
}

impl CoreLaunchConfig {
    pub fn for_current_executable(profile_root: impl Into<PathBuf>) -> Result<Self, CoreError> {
        let executable = std::env::current_exe()
            .map_err(|error| CoreError::Io(format!("resolve current executable: {error}")))?;
        Ok(Self {
            profile_root: profile_root.into(),
            executable,
            ready_timeout: Duration::from_secs(5),
        })
    }
}

/// File name of the standalone Terminal Core executable bundled beside the app.
const TERMINAL_CORE_EXECUTABLE: &str = if cfg!(windows) {
    "se-terminal-core.exe"
} else {
    "se-terminal-core"
};

/// What to run for `role`: the bundled `se-terminal-core` beside the app
/// executable when it is there, else the app executable itself, which still
/// serves `--terminal-core`, `--acp-core`, and `--plugin-core`. Plugin Core
/// intentionally uses the main binary until a dedicated executable is approved.
fn core_executable(app_executable: &Path, role: CoreRole) -> PathBuf {
    if role == CoreRole::TerminalCore {
        let standalone = app_executable.with_file_name(TERMINAL_CORE_EXECUTABLE);
        if standalone.is_file() {
            return standalone;
        }
    }
    app_executable.to_path_buf()
}

/// Where spawned Cores write their logs: the GUI's log directory plus the
/// brand-derived file prefix, resolved once on the GUI's setup thread.
static CORE_LOG_TARGET: OnceLock<(PathBuf, String)> = OnceLock::new();

/// Record the log location for Cores spawned by this process. Unset (a test
/// or a caller without a log dir) keeps the Core's stderr discarded.
pub fn configure_core_logging(log_dir: PathBuf, file_prefix: &str) {
    let _ = CORE_LOG_TARGET.set((log_dir, file_prefix.to_string()));
}

fn core_log_file(role: CoreRole) -> Option<PathBuf> {
    CORE_LOG_TARGET
        .get()
        .map(|(dir, prefix)| dir.join(format!("{prefix}-{}.log", role.endpoint_name())))
}

/// Start a Core in its own session, so it is no longer in the GUI's process
/// group.
///
/// Cores are meant to outlive the GUI that spawned them and be adopted by the
/// next one. Sharing the GUI's process group meant anything signalling that
/// group took the Terminal and ACP Cores down with the GUI — every terminal
/// and agent with them — while the GUI's own restart path looked fine.
#[cfg(unix)]
fn detach_from_gui_session(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    // SAFETY: the closure runs in the forked child before exec and only calls
    // `setsid`, which is async-signal-safe and touches no parent memory.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

#[cfg(not(unix))]
fn detach_from_gui_session(_command: &mut Command) {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DeclaredCoreAction {
    Preserve,
    Restart,
    DeferIfActive,
    Unsupported,
}

#[derive(Debug, Clone)]
struct CoreUpdateDirective {
    action: DeclaredCoreAction,
    expected_build_id: Option<String>,
    unsupported: bool,
}

fn update_directives() -> &'static Mutex<HashMap<CoreRole, CoreUpdateDirective>> {
    static DIRECTIVES: OnceLock<Mutex<HashMap<CoreRole, CoreUpdateDirective>>> = OnceLock::new();
    DIRECTIVES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn parse_declared_core_action(action: Option<&str>) -> DeclaredCoreAction {
    match action {
        Some("preserve") => DeclaredCoreAction::Preserve,
        Some("restart") => DeclaredCoreAction::Restart,
        Some("defer-if-active") => DeclaredCoreAction::DeferIfActive,
        _ => DeclaredCoreAction::Unsupported,
    }
}

fn unsupported_directive(role: CoreRole, legacy_metadata: bool) -> CoreUpdateDirective {
    CoreUpdateDirective {
        action: DeclaredCoreAction::Unsupported,
        expected_build_id: legacy_metadata.then(|| component_build_id(role)),
        unsupported: true,
    }
}

/// Installs the validated component policy for the current process. The
/// renderer remains the durable authority; this in-memory projection lets the
/// launcher apply the same policy during startup and supervisor retries.
///
/// `None` clears every directive. A missing plan must not become
/// `UNSUPPORTED_COMPONENT`. A present policy that cannot name a supported
/// action, or a declared policy with no build id, fails closed instead.
pub fn configure_update_policy(policy: Option<&serde_json::Value>) {
    let mut directives = update_directives()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    directives.clear();
    let Some(policy) = policy else {
        return;
    };
    let Some(components) = policy.get("components") else {
        for role in [
            CoreRole::AcpCore,
            CoreRole::TerminalCore,
            CoreRole::PluginCore,
        ] {
            directives.insert(role, unsupported_directive(role, false));
        }
        return;
    };
    let legacy_metadata = policy
        .get("metadataState")
        .and_then(serde_json::Value::as_str)
        == Some("legacy");
    for (component, role) in [
        ("acpCore", CoreRole::AcpCore),
        ("terminalCore", CoreRole::TerminalCore),
        ("pluginCore", CoreRole::PluginCore),
    ] {
        // Public updater metadata keeps the original component keys and puts
        // Plugin Core beside `components`; persisted internal plans use the
        // fifth component key. Contradictory copies must fail closed.
        let internal_entry = components.get(component);
        let extension_entry = (role == CoreRole::PluginCore)
            .then(|| policy.get("pluginCore"))
            .flatten();
        if matches!((internal_entry, extension_entry), (Some(a), Some(b)) if a != b) {
            directives.insert(role, unsupported_directive(role, false));
            continue;
        }
        let allow_legacy_identity = legacy_metadata && role != CoreRole::PluginCore;
        let Some(entry) = internal_entry.or(extension_entry) else {
            directives.insert(role, unsupported_directive(role, allow_legacy_identity));
            continue;
        };
        let action =
            parse_declared_core_action(entry.get("action").and_then(serde_json::Value::as_str));
        let declared_build_id = entry
            .get("buildId")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .filter(|value| role != CoreRole::PluginCore || !value.starts_with("legacy:"))
            .map(str::to_owned);
        let expected_build_id = if allow_legacy_identity {
            Some(component_build_id(role))
        } else {
            declared_build_id
        };
        let unsupported = action == DeclaredCoreAction::Unsupported || expected_build_id.is_none();
        directives.insert(
            role,
            CoreUpdateDirective {
                action,
                expected_build_id,
                unsupported,
            },
        );
    }
}

pub fn update_reconciliation_pending(role: CoreRole) -> bool {
    configured_update_directive(role).is_some()
}

pub fn clear_update_directive(role: CoreRole) {
    update_directives()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&role);
}

fn configured_update_directive(role: CoreRole) -> Option<CoreUpdateDirective> {
    update_directives()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&role)
        .cloned()
}

fn role_locks() -> &'static Mutex<HashMap<CoreRole, Arc<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<CoreRole, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn role_lock(role: CoreRole) -> Arc<tokio::sync::Mutex<()>> {
    let mut locks = role_locks()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    locks
        .entry(role)
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// Consecutive failed supervisor probes required before declaring a core dead
/// and asking `ensure_core` to respawn. A single flap must not double-spawn.
pub(crate) const CORE_DEATH_PROBE_MISSES: u32 = 3;

/// Pure consecutive-miss gate used by the desktop supervisor.
pub(crate) fn should_declare_core_death(consecutive_misses: u32) -> bool {
    consecutive_misses >= CORE_DEATH_PROBE_MISSES
}

/// Never unlink a socket while a tracked owned child is still alive.
pub(crate) fn may_unlink_owned_socket(owned_child_alive: bool) -> bool {
    !owned_child_alive
}

/// Observed occupancy of a Core endpoint. Connect success means a live peer
/// even when Hello is rejected and the socket is then closed: that peer does
/// not enter the request loop, so shutdown must not be assumed.
#[derive(Debug)]
pub(crate) enum EndpointPresence {
    Absent,
    LiveCompatible(CoreHelloAck),
    LiveIncompatible(CoreError),
    /// Occupancy is uncertain: do not replace/unlink a nonresponsive peer.
    Unreachable(CoreError),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoreIdentityState {
    Current,
    Legacy,
    Stale,
}

pub fn classify_core_identity(ack: &CoreHelloAck, role: CoreRole) -> CoreIdentityState {
    match ack.component_build_id.as_deref() {
        None => CoreIdentityState::Legacy,
        Some(build_id) if build_id == component_build_id(role) => CoreIdentityState::Current,
        Some(_) => CoreIdentityState::Stale,
    }
}

pub fn core_replacement_is_safe(active_resources: u32) -> bool {
    active_resources == 0
}

fn core_identity_matches_expected(ack: &CoreHelloAck, expected_build_id: Option<&str>) -> bool {
    expected_build_id.is_some_and(|expected| ack.component_build_id.as_deref() == Some(expected))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LiveCoreReconcileDecision {
    Adopt,
    Replace,
    Defer,
    FailClosed,
}

/// Identity-aware decision for a live, compatible Core.
///
/// No declared action (no plan) adopts. A matching build id always adopts,
/// including a Core with active PTYs or agent sessions. A mismatched Core whose
/// action is `defer-if-active` waits while it still has active resources
/// (Terminal Core: running PTYs; ACP Core: live agents), so an update never
/// ends that work. `preserve` still compares identity: a match adopts and a
/// mismatch replaces. `restart` replaces on mismatch. Unsupported actions fail
/// closed.
pub(crate) fn decide_live_core_reconciliation(
    action: Option<DeclaredCoreAction>,
    identity_matches: bool,
    active_resources: u32,
) -> LiveCoreReconcileDecision {
    let Some(action) = action else {
        return LiveCoreReconcileDecision::Adopt;
    };
    if action == DeclaredCoreAction::Unsupported {
        return LiveCoreReconcileDecision::FailClosed;
    }
    if identity_matches {
        return LiveCoreReconcileDecision::Adopt;
    }
    if action == DeclaredCoreAction::DeferIfActive && !core_replacement_is_safe(active_resources) {
        return LiveCoreReconcileDecision::Defer;
    }
    LiveCoreReconcileDecision::Replace
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RequiredCoreIdentityAssessment {
    Satisfied,
    PendingReplacement,
    Deferred,
    FailedClosed,
}

/// Whether one required Core identity may contribute to clearing the plan.
///
/// Activity blocks completion only while that Core is still the one being
/// replaced (`defer-if-active` + mismatched identity + active PTYs or agents).
/// A matching Core is satisfied even when it is busy.
pub(crate) fn assess_required_core_identity(
    action: &str,
    identity_matches: bool,
    active_resources: u32,
) -> RequiredCoreIdentityAssessment {
    match decide_live_core_reconciliation(
        Some(parse_declared_core_action(Some(action))),
        identity_matches,
        active_resources,
    ) {
        LiveCoreReconcileDecision::Adopt => RequiredCoreIdentityAssessment::Satisfied,
        LiveCoreReconcileDecision::Defer => RequiredCoreIdentityAssessment::Deferred,
        LiveCoreReconcileDecision::Replace => RequiredCoreIdentityAssessment::PendingReplacement,
        LiveCoreReconcileDecision::FailClosed => RequiredCoreIdentityAssessment::FailedClosed,
    }
}

/// The shared plan is cleared only when every required Core identity is
/// satisfied. One deferred, pending, or failed Core must not complete the other.
pub(crate) fn required_core_identities_allow_finalization(
    assessments: &[RequiredCoreIdentityAssessment],
) -> bool {
    !assessments.is_empty()
        && assessments
            .iter()
            .all(|assessment| matches!(assessment, RequiredCoreIdentityAssessment::Satisfied))
}

pub(crate) fn reconciliation_failure_code(error: &CoreError) -> &'static str {
    match error {
        CoreError::InvalidRequest(detail) if detail.contains("UNSUPPORTED_COMPONENT") => {
            "UNSUPPORTED_COMPONENT"
        }
        CoreError::Io(detail) if detail.contains("still live") => "SHUTDOWN_FAILED",
        CoreError::Io(detail) if detail.contains("did not become ready") => "READY_TIMEOUT",
        CoreError::Io(detail) if detail.contains("spawn") => "SPAWN_FAILED",
        CoreError::UnsupportedPlatform => "UNSUPPORTED_COMPONENT",
        _ => "RECONCILE_FAILED",
    }
}

impl EndpointPresence {
    pub(crate) fn from_connect_and_handshake(
        connect: Result<(), CoreError>,
        handshake: Option<Result<CoreHelloAck, CoreError>>,
    ) -> Self {
        match connect {
            Err(error) if error.is_connect_absence() => Self::Absent,
            Err(error) => Self::LiveIncompatible(error),
            Ok(()) => match handshake {
                Some(Ok(ack)) => Self::LiveCompatible(ack),
                Some(Err(error)) => Self::LiveIncompatible(error),
                None => Self::LiveIncompatible(CoreError::Io(
                    "connected core closed before handshake".into(),
                )),
            },
        }
    }

    pub(crate) fn is_live(&self) -> bool {
        !matches!(self, Self::Absent)
    }

    pub(crate) fn allows_in_process_fallback(&self) -> bool {
        !self.is_live()
    }

    pub(crate) fn allows_unlink_and_spawn(&self) -> bool {
        !self.is_live()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IncompatibleReplaceOutcome {
    Cleared,
    StillLive,
}

impl IncompatibleReplaceOutcome {
    pub(crate) fn allows_unlink_and_spawn(self) -> bool {
        matches!(self, Self::Cleared)
    }
}

struct OwnedCore {
    pid: u32,
    child: Child,
}

fn owned_cores() -> &'static Mutex<HashMap<CoreRole, OwnedCore>> {
    static OWNED: OnceLock<Mutex<HashMap<CoreRole, OwnedCore>>> = OnceLock::new();
    OWNED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn insert_owned_core(role: CoreRole, child: Child) {
    let pid = child.id();
    let mut cores = owned_cores()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cores.insert(role, OwnedCore { pid, child });
}

/// Release GUI ownership of spawned Cores without stopping them. Dropping a
/// `std::process::Child` does not terminate the process; its endpoint and profile
/// lock remain available for the next GUI to adopt. This is synchronous so the
/// exit callback can detach even when its async runtime is shutting down.
pub(crate) fn detach_owned_cores() {
    owned_cores()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clear();
}

fn take_owned_core(role: CoreRole) -> Option<OwnedCore> {
    owned_cores()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&role)
}

/// A deadline may cancel termination while its child is temporarily removed.
/// Restore ownership on drop unless the child has been reaped.
struct TerminatingCore {
    role: CoreRole,
    owned: Option<OwnedCore>,
}

impl Drop for TerminatingCore {
    fn drop(&mut self) {
        if let Some(owned) = self.owned.take() {
            owned_cores()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(self.role, owned);
        }
    }
}

#[cfg(test)]
pub(crate) fn owned_child_pid(role: CoreRole) -> Option<u32> {
    owned_cores()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&role)
        .map(|owned| owned.pid)
}

#[cfg(unix)]
fn send_sigterm(pid: u32) {
    unsafe {
        libc::kill(pid as i32, libc::SIGTERM);
    }
}

async fn wait_for_owned_exit(
    child: &mut Child,
    _endpoint: &CoreEndpoint,
    timeout: Duration,
) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if child.try_wait().ok().flatten().is_some() {
            return true;
        }
        // Child exit is authoritative. A connect here can itself stall (for
        // example a full socket backlog), defeating this cleanup deadline.
        if tokio::time::Instant::now() >= deadline {
            return child.try_wait().ok().flatten().is_some();
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// SIGTERM (Unix) / TerminateProcess (Windows) a previously spawned child for
/// `role` and wait until it is reaped (and the endpoint stops accepting).
/// Returns whether the child is gone so the caller may unlink. The child is
/// put back in the registry if it is still alive — never unlink while we still
/// own a live process. Windows uses the same `try_wait` poll as Unix; it must
/// not block the async worker on `Child::wait`.
pub(crate) async fn terminate_owned_core(role: CoreRole, endpoint: &CoreEndpoint) -> bool {
    let Some(owned) = take_owned_core(role) else {
        return true;
    };
    let mut guard = TerminatingCore {
        role,
        owned: Some(owned),
    };
    let owned = guard
        .owned
        .as_mut()
        .expect("owned child retained until reap");
    #[cfg(unix)]
    send_sigterm(owned.pid);
    #[cfg(not(unix))]
    let _ = owned.child.kill();

    let exited = wait_for_owned_exit(&mut owned.child, endpoint, Duration::from_secs(3)).await;
    if exited {
        guard.owned.take();
    }
    exited
}

/// One budget covers connect, Hello write and HelloAck read for every role.
/// A timeout is unreachable, not evidence that it is safe to unlink a socket.
const CORE_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

fn probe_timeout_error() -> CoreError {
    CoreError::Io("core endpoint handshake timed out".into())
}

async fn probe_presence_with_pid(
    endpoint: &CoreEndpoint,
    expected_role: CoreRole,
    timeout: Duration,
) -> (EndpointPresence, Option<u32>) {
    tokio::time::timeout(timeout, async {
        match connect_core(endpoint).await {
            Ok(mut stream) => {
                let pid = peer_pid(&stream);
                (handshake_presence(&mut stream, expected_role).await, pid)
            }
            Err(error) => (
                EndpointPresence::from_connect_and_handshake(Err(error), None),
                None,
            ),
        }
    })
    .await
    .unwrap_or_else(|_| (EndpointPresence::Unreachable(probe_timeout_error()), None))
}

pub(crate) async fn probe_endpoint_presence(
    endpoint: &CoreEndpoint,
    expected_role: CoreRole,
) -> EndpointPresence {
    probe_presence_with_pid(endpoint, expected_role, CORE_PROBE_TIMEOUT)
        .await
        .0
}

async fn handshake_presence(stream: &mut CoreStream, expected_role: CoreRole) -> EndpointPresence {
    let hello = CoreHello {
        // Hello.role names the target server, not the caller. The GUI identifies
        // itself with `client_name` and asks for `expected_role`.
        role: expected_role,
        protocol_versions: vec![CURRENT_PROTOCOL_VERSION],
        client_name: "termul-gui-launcher".to_string(),
    };
    if let Err(error) = write_json_frame(stream, &hello).await {
        return EndpointPresence::from_connect_and_handshake(Ok(()), Some(Err(error)));
    }
    match read_json_frame::<_, CoreHelloAck>(stream).await {
        Ok(ack)
            if ack.role == expected_role && ack.protocol_version == CURRENT_PROTOCOL_VERSION =>
        {
            EndpointPresence::LiveCompatible(ack)
        }
        Ok(_) => EndpointPresence::from_connect_and_handshake(
            Ok(()),
            Some(Err(CoreError::InvalidHandshake(
                "core returned an incompatible handshake".to_string(),
            ))),
        ),
        Err(error) => EndpointPresence::from_connect_and_handshake(Ok(()), Some(Err(error))),
    }
}

pub(crate) async fn probe_endpoint(
    endpoint: &CoreEndpoint,
    expected_role: CoreRole,
) -> Result<CoreHelloAck, CoreError> {
    match probe_endpoint_presence(endpoint, expected_role).await {
        EndpointPresence::LiveCompatible(ack) => Ok(ack),
        EndpointPresence::Absent => Err(CoreError::Io("core endpoint is not listening".into())),
        EndpointPresence::LiveIncompatible(error) | EndpointPresence::Unreachable(error) => {
            Err(error)
        }
    }
}

/// Like [`probe_endpoint`], and also reports the pid of the process behind
/// the endpoint. It is read from the socket's peer credentials, so a Core this
/// GUI adopted rather than spawned still has one. `None` where the platform
/// cannot tell.
pub(crate) async fn probe_endpoint_with_pid(
    endpoint: &CoreEndpoint,
    expected_role: CoreRole,
) -> Result<(CoreHelloAck, Option<u32>), CoreError> {
    probe_endpoint_with_pid_timeout(endpoint, expected_role, CORE_PROBE_TIMEOUT).await
}

async fn probe_endpoint_with_pid_timeout(
    endpoint: &CoreEndpoint,
    expected_role: CoreRole,
    timeout: Duration,
) -> Result<(CoreHelloAck, Option<u32>), CoreError> {
    let (presence, pid) = probe_presence_with_pid(endpoint, expected_role, timeout).await;
    match presence {
        EndpointPresence::LiveCompatible(ack) => Ok((ack, pid)),
        EndpointPresence::Absent => Err(CoreError::Io("core endpoint is not listening".into())),
        EndpointPresence::LiveIncompatible(error) | EndpointPresence::Unreachable(error) => {
            Err(error)
        }
    }
}

fn peer_pid(stream: &CoreStream) -> Option<u32> {
    match stream {
        #[cfg(unix)]
        CoreStream::Unix(stream) => stream
            .peer_cred()
            .ok()?
            .pid()
            .and_then(|pid| u32::try_from(pid).ok()),
        #[cfg(windows)]
        CoreStream::Pipe(_) => None,
    }
}

/// Shut a running Core down on the user's request and wait until its endpoint
/// is gone. Holds the role lock throughout so a concurrent `ensure_core`
/// cannot adopt the dying Core; the caller starts the replacement afterwards.
pub(crate) async fn stop_core(endpoint: &CoreEndpoint, role: CoreRole) -> bool {
    let lock = role_lock(role).await;
    let _guard = lock.lock().await;
    let shutdown_sent = try_shutdown_core(endpoint, role).await;
    let deadline = tokio::time::Instant::now() + CORE_REPLACE_EXIT_DEADLINE;
    loop {
        if probe_endpoint_presence(endpoint, role)
            .await
            .allows_unlink_and_spawn()
        {
            log::info!(
                target: "se_manager::core",
                "operation=core_stop role={} stable_code=STOPPED shutdown_sent={shutdown_sent}",
                role.endpoint_name()
            );
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            log::error!(
                target: "se_manager::core",
                "operation=core_stop role={} stable_code=STILL_LIVE shutdown_sent={shutdown_sent}",
                role.endpoint_name()
            );
            return false;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// How long a replaced Core gets to exit after `shutdown`. Both Cores clean
/// up first under a five-second budget (Terminal Core reaps its PTYs within
/// `TERMINAL_CLEANUP_DEADLINE`, ACP Core flushes its catalog within the same),
/// and a forced update replaces them while they still run terminals and
/// agents. Giving up sooner reports a dying Core as "still live" and the GUI
/// then refuses both the spawn and the in-process fallback.
pub(crate) const CORE_REPLACE_EXIT_DEADLINE: Duration = Duration::from_secs(8);

async fn replace_incompatible_core(
    endpoint: &CoreEndpoint,
    role: CoreRole,
) -> IncompatibleReplaceOutcome {
    let shutdown_sent = try_shutdown_core(endpoint, role).await;
    // Always wait for the endpoint to go absent. A rejected pre-hello peer is
    // not in the request loop, so a shutdown frame must not be treated as
    // processed just because connect succeeded.
    let deadline = tokio::time::Instant::now() + CORE_REPLACE_EXIT_DEADLINE;
    loop {
        let presence = probe_endpoint_presence(endpoint, role).await;
        if presence.allows_unlink_and_spawn() {
            log::info!(
                target: "se_manager::core",
                "operation=core_replace role={} stable_code=INCOMPATIBLE_REPLACED shutdown_sent={shutdown_sent}",
                role.endpoint_name()
            );
            return IncompatibleReplaceOutcome::Cleared;
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    log::error!(
        target: "se_manager::core",
        "operation=core_replace role={} stable_code=ZOMBIE_ORPHANED detail=shutdown_not_acknowledged shutdown_sent={shutdown_sent}",
        role.endpoint_name()
    );
    IncompatibleReplaceOutcome::StillLive
}

async fn try_shutdown_core(endpoint: &CoreEndpoint, role: CoreRole) -> bool {
    // Bound the whole pre-shutdown exchange, including connect and writes.
    // Keep the separate eight-second response budget for graceful Core cleanup.
    let exchange = tokio::time::timeout(CORE_PROBE_TIMEOUT, async {
        let Ok(mut stream) = connect_core(endpoint).await else {
            return Ok(None); // nothing listening; socket file is stale
        };
        let hello = CoreHello {
            role,
            protocol_versions: vec![CURRENT_PROTOCOL_VERSION],
            client_name: "termul-gui-replacer".to_string(),
        };
        write_json_frame(&mut stream, &hello).await?;
        // Only a peer that wrote HelloAck has entered the request loop.
        let _: CoreHelloAck = read_json_frame(&mut stream).await?;
        let request = CoreRequest {
            id: 1,
            method: "shutdown".to_string(),
            params: serde_json::Value::Null,
        };
        write_json_frame(&mut stream, &request).await?;
        Ok::<_, CoreError>(Some((stream, request)))
    })
    .await;
    let (mut stream, request) = match exchange {
        Ok(Ok(Some(exchange))) => exchange,
        Ok(Ok(None)) => return true,
        Ok(Err(_)) | Err(_) => return false,
    };
    // Stay connected until the Core answers. Both Cores write the reply before
    // they stop, and give up without stopping when that write fails — which it
    // does if this socket is already closed. The Terminal Core has killed its
    // PTYs by then, so hanging up early leaves a live Core with no terminals.
    let _ = tokio::time::timeout(CORE_REPLACE_EXIT_DEADLINE, async {
        while let Ok(reply) = super::ipc::read_json_frame::<_, serde_json::Value>(&mut stream).await
        {
            if reply.get("id").and_then(serde_json::Value::as_u64) == Some(request.id) {
                break;
            }
        }
    })
    .await;
    true
}

pub async fn ensure_core(
    role: CoreRole,
    config: &CoreLaunchConfig,
) -> Result<CoreProcess, CoreError> {
    let endpoint = CoreEndpoint::for_profile(&config.profile_root, role);
    let lock = role_lock(role).await;
    let _guard = lock.lock().await;

    // Unsupported components fail closed before probe, shutdown, unlink, or spawn.
    if configured_update_directive(role).is_some_and(|directive| directive.unsupported) {
        log::error!(
            target: "se_manager::core",
            "operation=core_reconcile role={} stable_code=UNSUPPORTED_COMPONENT",
            role.endpoint_name()
        );
        return Err(CoreError::InvalidRequest(
            "UNSUPPORTED_COMPONENT".to_string(),
        ));
    }

    match probe_endpoint_presence(&endpoint, role).await {
        EndpointPresence::LiveCompatible(ack) => {
            let directive = configured_update_directive(role);
            let identity_matches = match directive.as_ref() {
                Some(directive) => {
                    core_identity_matches_expected(&ack, directive.expected_build_id.as_deref())
                }
                None => true,
            };
            let decision = decide_live_core_reconciliation(
                directive.as_ref().map(|directive| directive.action),
                identity_matches,
                ack.active_resources,
            );
            match decision {
                LiveCoreReconcileDecision::FailClosed => {
                    log::error!(
                        target: "se_manager::core",
                        "operation=core_reconcile role={} stable_code=UNSUPPORTED_COMPONENT",
                        role.endpoint_name()
                    );
                    return Err(CoreError::InvalidRequest(
                        "UNSUPPORTED_COMPONENT".to_string(),
                    ));
                }
                LiveCoreReconcileDecision::Defer => {
                    log::warn!(
                        target: "se_manager::core",
                        "operation=core_reconcile role={} stable_code=REPLACEMENT_DEFERRED active_resources={}",
                        role.endpoint_name(),
                        ack.active_resources
                    );
                    return Ok(CoreProcess {
                        role,
                        endpoint,
                        pid: 0,
                        reused: true,
                        remote_build_id: ack.component_build_id,
                        remote_capabilities: ack.capabilities,
                        active_resources: ack.active_resources,
                        reconciliation_deferred: true,
                        child: None,
                    });
                }
                LiveCoreReconcileDecision::Adopt => {
                    log::info!(
                        target: "se_manager::core",
                        "operation=core_adopt role={} stable_code=ADOPTED",
                        role.endpoint_name()
                    );
                    return Ok(CoreProcess {
                        role,
                        endpoint,
                        pid: 0,
                        reused: true,
                        remote_build_id: ack.component_build_id,
                        remote_capabilities: ack.capabilities,
                        active_resources: ack.active_resources,
                        reconciliation_deferred: false,
                        child: None,
                    });
                }
                LiveCoreReconcileDecision::Replace => {
                    if !replace_incompatible_core(&endpoint, role)
                        .await
                        .allows_unlink_and_spawn()
                    {
                        return Err(CoreError::Io(format!(
                            "stale {} is still live; refusing to unlink and spawn a second core",
                            role.endpoint_name()
                        )));
                    }
                }
            }
        }
        EndpointPresence::Unreachable(error) => return Err(error),
        EndpointPresence::LiveIncompatible(_) => {
            log::error!(
                target: "se_manager::core",
                "operation=core_probe role={} stable_code=INCOMPATIBLE",
                role.endpoint_name()
            );
            // An incompatible Core (e.g. after an app update bumped the
            // protocol) must not keep squatting the endpoint while the GUI
            // silently falls back in-process. Ask it to shut down only if it
            // acked Hello, wait until the endpoint is absent, then replace.
            // A rejected pre-hello peer is still live: never unlink+spawn.
            if !replace_incompatible_core(&endpoint, role)
                .await
                .allows_unlink_and_spawn()
            {
                return Err(CoreError::Io(format!(
                    "incompatible {} is still live; refusing to unlink and spawn a second core",
                    role.endpoint_name()
                )));
            }
        }
        EndpointPresence::Absent => {
            #[cfg(not(any(unix, windows)))]
            return Err(CoreError::UnsupportedPlatform);
        }
    }

    prepare_runtime_dir(&endpoint)?;
    let owned_child_alive = !terminate_owned_core(role, &endpoint).await;
    if !may_unlink_owned_socket(owned_child_alive) {
        return Err(CoreError::Io(format!(
            "owned {} is still alive; refusing to unlink its socket",
            role.endpoint_name()
        )));
    }
    #[cfg(unix)]
    if endpoint.as_path().is_some() {
        let _ = super::ipc::remove_stale_socket(&endpoint);
    }

    let role_arg = match role {
        CoreRole::TerminalCore => "--terminal-core",
        CoreRole::AcpCore => "--acp-core",
        CoreRole::PluginCore => "--plugin-core",
        CoreRole::Gui => {
            return Err(CoreError::InvalidRequest(
                "GUI is not a launchable core role".to_string(),
            ))
        }
    };

    let executable = core_executable(&config.executable, role);
    log::info!(
        target: "se_manager::core",
        "operation=core_spawn role={} executable={}",
        role.endpoint_name(),
        executable.display()
    );
    let log_file = core_log_file(role);
    #[cfg(target_os = "macos")]
    let hosted = launch_in_host_app(role, role_arg, &executable, config, log_file.as_deref());
    #[cfg(not(target_os = "macos"))]
    let hosted = false;
    let spawned_pid = if hosted {
        None
    } else {
        Some(spawn_core_child(
            role,
            role_arg,
            &executable,
            config,
            log_file,
        )?)
    };

    let deadline = tokio::time::Instant::now() + config.ready_timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if !remaining.is_zero() {
            if let Ok((ack, peer_pid)) =
                probe_endpoint_with_pid_timeout(&endpoint, role, remaining.min(CORE_PROBE_TIMEOUT))
                    .await
            {
                let pid = spawned_pid.or(peer_pid).unwrap_or(0);
                log::info!(
                    target: "se_manager::core",
                    "operation=core_ready role={} stable_code=READY pid={pid}",
                    role.endpoint_name()
                );
                return Ok(CoreProcess {
                    role,
                    endpoint,
                    pid,
                    reused: false,
                    remote_build_id: ack.component_build_id,
                    remote_capabilities: ack.capabilities,
                    active_resources: ack.active_resources,
                    reconciliation_deferred: false,
                    child: None,
                });
            }
        }
        if tokio::time::Instant::now() >= deadline {
            log::error!(
                target: "se_manager::core",
                "operation=core_ready role={} stable_code=READY_TIMEOUT",
                role.endpoint_name()
            );
            let _ = terminate_owned_core(role, &endpoint).await;
            return Err(CoreError::Io(format!(
                "{} did not become ready within {:?}",
                role.endpoint_name(),
                config.ready_timeout
            )));
        }
        tokio::time::sleep_until(
            deadline.min(tokio::time::Instant::now() + Duration::from_millis(25)),
        )
        .await;
    }
}

/// Launch the Core in its own app (see `app_host`), so quitting the GUI and
/// stopping it in the background leaves the Core running.
#[cfg(target_os = "macos")]
fn launch_in_host_app(
    role: CoreRole,
    role_arg: &str,
    executable: &Path,
    config: &CoreLaunchConfig,
    log_file: Option<&Path>,
) -> bool {
    let process = match role {
        CoreRole::TerminalCore => super::app_host::TERMINAL_CORE,
        CoreRole::AcpCore => super::app_host::ACP_CORE,
        CoreRole::PluginCore => super::app_host::PLUGIN_CORE,
        CoreRole::Gui => return false,
    };
    let mut env: Vec<(&str, &Path)> = vec![("TERMUL_CORE_PROFILE_ROOT", &config.profile_root)];
    // Open the log once here: it creates the directory and rotates an
    // oversized file, as the child spawn does. `open --stderr` appends.
    let log_file = log_file.filter(|path| crate::logging::open_core_log_file(path).is_ok());
    if let Some(log_file) = log_file {
        env.push((crate::logging::CORE_LOG_FILE_ENV, log_file));
    }
    super::app_host::launch(
        process,
        executable,
        &[std::ffi::OsStr::new(role_arg)],
        &env,
        log_file,
        &config.profile_root,
    )
}

/// Spawn the Core as a child of the GUI in a session of its own. This is the
/// only way off macOS, and the fallback there when the GUI does not run from
/// an app bundle or LaunchServices refused the host app.
fn spawn_core_child(
    role: CoreRole,
    role_arg: &str,
    executable: &Path,
    config: &CoreLaunchConfig,
    log_file: Option<PathBuf>,
) -> Result<u32, CoreError> {
    let mut command = Command::new(executable);
    command
        .arg(role_arg)
        .env("TERMUL_CORE_PROFILE_ROOT", &config.profile_root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    detach_from_gui_session(&mut command);
    if let Some(log_file) = log_file {
        match crate::logging::open_core_log_file(&log_file) {
            Ok(file) => {
                command
                    .env(crate::logging::CORE_LOG_FILE_ENV, &log_file)
                    .stderr(Stdio::from(file));
            }
            Err(error) => log::warn!(
                target: "se_manager::core",
                "operation=core_log_open role={} stable_code=CORE_LOG_UNAVAILABLE error={error}",
                role.endpoint_name()
            ),
        }
    }
    let child = command.spawn().map_err(|error| {
        log::error!(
            target: "se_manager::core",
            "operation=core_spawn role={} stable_code=SPAWN_FAILED",
            role.endpoint_name()
        );
        CoreError::Io(format!("spawn {}: {error}", role.endpoint_name()))
    })?;
    let pid = child.id();
    insert_owned_core(role, child);
    Ok(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_uses_current_executable() {
        let config = CoreLaunchConfig::for_current_executable("/tmp/termul-profile").unwrap();
        assert!(config.executable.is_absolute());
        assert_eq!(config.profile_root, Path::new("/tmp/termul-profile"));
    }

    #[test]
    fn terminal_core_runs_the_standalone_executable_when_it_is_bundled() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("se-manager");
        std::fs::write(&app, b"").unwrap();

        assert_eq!(core_executable(&app, CoreRole::TerminalCore), app);

        let standalone = dir.path().join(TERMINAL_CORE_EXECUTABLE);
        std::fs::write(&standalone, b"").unwrap();
        assert_eq!(core_executable(&app, CoreRole::TerminalCore), standalone);
        assert_eq!(core_executable(&app, CoreRole::AcpCore), app);
        assert_eq!(core_executable(&app, CoreRole::PluginCore), app);
    }

    #[test]
    fn rejects_gui_as_a_core_role() {
        assert_eq!(CoreRole::Gui.endpoint_name(), "gui");
    }

    #[test]
    fn adoption_readiness_and_fallback_logs_have_distinct_stable_codes() {
        let source = include_str!("launcher.rs");
        assert!(source.contains("operation=core_adopt role={} stable_code=ADOPTED"));
        assert!(source.contains("operation=core_ready role={} stable_code=READY pid={pid}"));
        assert!(source.contains("stable_code=INCOMPATIBLE_REPLACED"));
        assert!(source.contains("stable_code=ZOMBIE_ORPHANED"));
    }

    #[test]
    fn consecutive_miss_gate_requires_three_failures() {
        assert!(!should_declare_core_death(0));
        assert!(!should_declare_core_death(1));
        assert!(!should_declare_core_death(2));
        assert!(should_declare_core_death(3));
        assert!(should_declare_core_death(4));
    }

    #[test]
    fn never_unlinks_socket_while_owned_child_is_alive() {
        assert!(!may_unlink_owned_socket(true));
        assert!(may_unlink_owned_socket(false));
    }

    #[test]
    fn core_identity_classifies_legacy_and_current_acknowledgements() {
        let legacy = compatible_ack();
        assert_eq!(
            classify_core_identity(&legacy, CoreRole::AcpCore),
            CoreIdentityState::Legacy
        );

        let mut current = legacy;
        current.component_build_id = Some(component_build_id(CoreRole::AcpCore));
        assert_eq!(
            classify_core_identity(&current, CoreRole::AcpCore),
            CoreIdentityState::Current
        );

        current.component_build_id = Some("stale-build".to_string());
        assert_eq!(
            classify_core_identity(&current, CoreRole::AcpCore),
            CoreIdentityState::Stale
        );
    }

    #[test]
    fn replacement_waits_out_the_cores_own_cleanup_budget() {
        // A forced update shuts a busy Terminal Core down; it may spend the
        // whole PTY cleanup deadline before its endpoint goes away.
        assert!(
            CORE_REPLACE_EXIT_DEADLINE
                >= se_pty::manager::TERMINAL_CLEANUP_DEADLINE + Duration::from_secs(2)
        );
    }

    #[test]
    fn core_replacement_is_safe_only_when_no_resources_are_active() {
        assert!(core_replacement_is_safe(0));
        assert!(!core_replacement_is_safe(1));
    }

    fn lock_update_policy() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    struct ClearUpdatePolicy;

    impl Drop for ClearUpdatePolicy {
        fn drop(&mut self) {
            configure_update_policy(None);
        }
    }

    #[test]
    fn plugin_core_policy_accepts_public_extension_and_internal_component() {
        let _lock = lock_update_policy();
        let _clear = ClearUpdatePolicy;
        let entry = serde_json::json!({ "action": "defer-if-active", "buildId": "plugin-next" });
        for policy in [
            serde_json::json!({ "metadataState": "declared", "components": {}, "pluginCore": entry.clone() }),
            serde_json::json!({ "metadataState": "declared", "components": { "pluginCore": entry } }),
        ] {
            configure_update_policy(Some(&policy));
            let directive = configured_update_directive(CoreRole::PluginCore).unwrap();
            assert_eq!(directive.action, DeclaredCoreAction::DeferIfActive);
            assert_eq!(directive.expected_build_id.as_deref(), Some("plugin-next"));
            assert!(!directive.unsupported);
            assert!(update_reconciliation_pending(CoreRole::PluginCore));
        }
    }

    #[test]
    fn plugin_core_policy_never_infers_a_legacy_identity() {
        let _lock = lock_update_policy();
        let _clear = ClearUpdatePolicy;
        for policy in [
            serde_json::json!({ "metadataState": "legacy", "components": {} }),
            serde_json::json!({ "metadataState": "legacy", "components": {
                "pluginCore": { "action": "restart" }
            } }),
            serde_json::json!({ "metadataState": "legacy", "components": {},
                "pluginCore": { "action": "restart", "buildId": "legacy:plugin-core:test" }
            }),
            serde_json::json!({ "components": {
                "pluginCore": { "action": "restart", "buildId": "internal" }
            }, "pluginCore": { "action": "restart", "buildId": "extension" } }),
        ] {
            configure_update_policy(Some(&policy));
            let directive = configured_update_directive(CoreRole::PluginCore).unwrap();
            assert!(directive.unsupported);
            assert_eq!(directive.expected_build_id, None);
        }
        let policy = serde_json::json!({ "metadataState": "legacy", "components": {},
            "pluginCore": { "action": "restart", "buildId": "plugin-explicit" }
        });
        configure_update_policy(Some(&policy));
        let directive = configured_update_directive(CoreRole::PluginCore).unwrap();
        assert_eq!(
            directive.expected_build_id.as_deref(),
            Some("plugin-explicit")
        );
        assert!(!directive.unsupported);
    }

    #[test]
    fn plugin_core_policy_defers_while_resources_are_active() {
        let _lock = lock_update_policy();
        let _clear = ClearUpdatePolicy;
        let mut ack = compatible_ack();
        ack.role = CoreRole::PluginCore;
        ack.component_build_id = Some("plugin-current".to_string());
        ack.active_resources = 1;
        let policy = serde_json::json!({ "components": {
            "pluginCore": { "action": "defer-if-active", "buildId": "plugin-next" }
        } });
        configure_update_policy(Some(&policy));
        let directive = configured_update_directive(CoreRole::PluginCore).unwrap();
        assert_eq!(
            decide_live_core_reconciliation(
                Some(directive.action),
                core_identity_matches_expected(&ack, directive.expected_build_id.as_deref()),
                ack.active_resources,
            ),
            LiveCoreReconcileDecision::Defer
        );
        ack.active_resources = 0;
        assert_eq!(
            decide_live_core_reconciliation(
                Some(directive.action),
                core_identity_matches_expected(&ack, directive.expected_build_id.as_deref()),
                ack.active_resources,
            ),
            LiveCoreReconcileDecision::Replace
        );
        ack.component_build_id = Some("plugin-next".to_string());
        assert_eq!(
            decide_live_core_reconciliation(
                Some(directive.action),
                core_identity_matches_expected(&ack, directive.expected_build_id.as_deref()),
                ack.active_resources,
            ),
            LiveCoreReconcileDecision::Adopt
        );
    }

    #[test]
    fn update_policy_only_enforces_components_that_need_reconciliation() {
        let _lock = lock_update_policy();
        let _clear = ClearUpdatePolicy;
        let policy = serde_json::json!({
            "metadataState": "declared",
            "components": {
                "renderer": { "action": "preserve", "buildId": "renderer" },
                "guiNative": { "action": "preserve", "buildId": "gui" },
                "acpCore": { "action": "restart", "buildId": "acp-next" },
                "terminalCore": { "action": "defer-if-active", "buildId": "terminal-next" }
            }
        });
        configure_update_policy(Some(&policy));
        assert!(update_reconciliation_pending(CoreRole::AcpCore));
        assert!(update_reconciliation_pending(CoreRole::TerminalCore));
        assert!(!update_reconciliation_pending(CoreRole::Gui));
        let terminal = configured_update_directive(CoreRole::TerminalCore).unwrap();
        assert_eq!(terminal.action, DeclaredCoreAction::DeferIfActive);
        assert_eq!(terminal.expected_build_id.as_deref(), Some("terminal-next"));
        assert!(!terminal.unsupported);
    }

    #[test]
    fn none_policy_clears_directives_without_unsupported_component() {
        let _lock = lock_update_policy();
        let _clear = ClearUpdatePolicy;
        configure_update_policy(Some(&serde_json::json!({
            "metadataState": "declared",
            "components": {
                "acpCore": { "action": "restart", "buildId": "acp-next" },
                "terminalCore": { "action": "restart", "buildId": "terminal-next" }
            }
        })));
        assert!(update_reconciliation_pending(CoreRole::AcpCore));
        configure_update_policy(None);
        assert!(configured_update_directive(CoreRole::AcpCore).is_none());
        assert!(configured_update_directive(CoreRole::TerminalCore).is_none());
        assert!(!update_reconciliation_pending(CoreRole::AcpCore));
        assert!(!update_reconciliation_pending(CoreRole::TerminalCore));
        assert_eq!(
            decide_live_core_reconciliation(None, false, 4),
            LiveCoreReconcileDecision::Adopt
        );
    }

    #[test]
    fn present_policy_without_components_fails_closed() {
        let _lock = lock_update_policy();
        let _clear = ClearUpdatePolicy;
        configure_update_policy(Some(&serde_json::json!({
            "metadataState": "declared"
        })));
        let directive = configured_update_directive(CoreRole::AcpCore).unwrap();
        assert!(directive.unsupported);
        assert_eq!(directive.action, DeclaredCoreAction::Unsupported);
        assert!(
            configured_update_directive(CoreRole::TerminalCore)
                .unwrap()
                .unsupported
        );
    }

    #[test]
    fn core_preserve_still_compares_identity() {
        let _lock = lock_update_policy();
        let _clear = ClearUpdatePolicy;
        configure_update_policy(Some(&serde_json::json!({
            "metadataState": "declared",
            "components": {
                "acpCore": { "action": "preserve", "buildId": "acp-same" },
                "terminalCore": { "action": "preserve", "buildId": "terminal-same" }
            }
        })));
        let acp = configured_update_directive(CoreRole::AcpCore).unwrap();
        assert_eq!(acp.action, DeclaredCoreAction::Preserve);
        assert_eq!(acp.expected_build_id.as_deref(), Some("acp-same"));
        assert!(!acp.unsupported);
        assert!(update_reconciliation_pending(CoreRole::AcpCore));
        assert!(update_reconciliation_pending(CoreRole::TerminalCore));
        assert_eq!(
            decide_live_core_reconciliation(Some(acp.action), true, 2),
            LiveCoreReconcileDecision::Adopt
        );
        assert_eq!(
            decide_live_core_reconciliation(Some(DeclaredCoreAction::Preserve), false, 5),
            LiveCoreReconcileDecision::Replace
        );
    }

    #[test]
    fn declared_policy_reconciliation_matrix() {
        let cases = [
            (
                CoreRole::AcpCore,
                Some(DeclaredCoreAction::Restart),
                false,
                1,
                LiveCoreReconcileDecision::Replace,
            ),
            (
                CoreRole::AcpCore,
                Some(DeclaredCoreAction::Restart),
                true,
                1,
                LiveCoreReconcileDecision::Adopt,
            ),
            // An ACP Core with live agents waits instead of ending their sessions.
            (
                CoreRole::AcpCore,
                Some(DeclaredCoreAction::DeferIfActive),
                false,
                3,
                LiveCoreReconcileDecision::Defer,
            ),
            (
                CoreRole::TerminalCore,
                Some(DeclaredCoreAction::Restart),
                false,
                4,
                LiveCoreReconcileDecision::Replace,
            ),
            (
                CoreRole::TerminalCore,
                Some(DeclaredCoreAction::DeferIfActive),
                true,
                4,
                LiveCoreReconcileDecision::Adopt,
            ),
            (
                CoreRole::TerminalCore,
                Some(DeclaredCoreAction::DeferIfActive),
                false,
                4,
                LiveCoreReconcileDecision::Defer,
            ),
            (
                CoreRole::TerminalCore,
                Some(DeclaredCoreAction::DeferIfActive),
                false,
                0,
                LiveCoreReconcileDecision::Replace,
            ),
            (
                CoreRole::TerminalCore,
                Some(DeclaredCoreAction::Preserve),
                true,
                2,
                LiveCoreReconcileDecision::Adopt,
            ),
            (
                CoreRole::AcpCore,
                Some(DeclaredCoreAction::Unsupported),
                true,
                0,
                LiveCoreReconcileDecision::FailClosed,
            ),
            (
                CoreRole::TerminalCore,
                None,
                false,
                9,
                LiveCoreReconcileDecision::Adopt,
            ),
            (
                CoreRole::AcpCore,
                Some(DeclaredCoreAction::DeferIfActive),
                false,
                0,
                LiveCoreReconcileDecision::Replace,
            ),
            (
                CoreRole::AcpCore,
                Some(DeclaredCoreAction::DeferIfActive),
                true,
                2,
                LiveCoreReconcileDecision::Adopt,
            ),
        ];
        for (role, action, identity_matches, active_resources, expected) in cases {
            assert_eq!(
                decide_live_core_reconciliation(
                    action,
                    identity_matches,
                    active_resources
                ),
                expected,
                "role={role:?} action={action:?} match={identity_matches} active={active_resources}"
            );
        }
    }

    #[test]
    fn finalization_requires_every_core_identity_and_not_terminal_idle_after_adopt() {
        let satisfied = assess_required_core_identity("defer-if-active", true, 3);
        assert_eq!(satisfied, RequiredCoreIdentityAssessment::Satisfied);
        assert_eq!(
            assess_required_core_identity("preserve", true, 6),
            RequiredCoreIdentityAssessment::Satisfied
        );
        assert_eq!(
            assess_required_core_identity("restart", true, 0),
            RequiredCoreIdentityAssessment::Satisfied
        );
        let deferred = assess_required_core_identity("defer-if-active", false, 2);
        assert_eq!(deferred, RequiredCoreIdentityAssessment::Deferred);
        let pending = assess_required_core_identity("defer-if-active", false, 0);
        assert_eq!(pending, RequiredCoreIdentityAssessment::PendingReplacement);
        assert_eq!(
            assess_required_core_identity("restart", false, 0),
            RequiredCoreIdentityAssessment::PendingReplacement
        );
        assert_eq!(
            assess_required_core_identity("preserve", false, 1),
            RequiredCoreIdentityAssessment::PendingReplacement
        );
        assert_eq!(
            assess_required_core_identity("defer-if-active", false, 1),
            RequiredCoreIdentityAssessment::Deferred
        );
        let failed = assess_required_core_identity("unsupported", true, 0);
        assert_eq!(failed, RequiredCoreIdentityAssessment::FailedClosed);

        assert!(required_core_identities_allow_finalization(&[
            satisfied, satisfied
        ]));
        assert!(!required_core_identities_allow_finalization(&[
            satisfied, deferred
        ]));
        assert!(!required_core_identities_allow_finalization(&[
            satisfied, pending
        ]));
        assert!(!required_core_identities_allow_finalization(&[
            failed, satisfied
        ]));
        assert!(!required_core_identities_allow_finalization(&[]));
    }

    #[test]
    fn reconciliation_failure_codes_stay_retryable_and_specific() {
        assert_eq!(
            reconciliation_failure_code(&CoreError::InvalidRequest("UNSUPPORTED_COMPONENT".into())),
            "UNSUPPORTED_COMPONENT"
        );
        assert_eq!(
            reconciliation_failure_code(&CoreError::Io(
                "stale terminal-core is still live; refusing to unlink and spawn a second core"
                    .into()
            )),
            "SHUTDOWN_FAILED"
        );
        assert_eq!(
            reconciliation_failure_code(&CoreError::Io("spawn terminal-core: denied".into())),
            "SPAWN_FAILED"
        );
        assert_eq!(
            reconciliation_failure_code(&CoreError::Io(
                "terminal-core did not become ready within 5s".into()
            )),
            "READY_TIMEOUT"
        );
        assert_eq!(
            reconciliation_failure_code(&CoreError::Io("core IPC unavailable".into())),
            "RECONCILE_FAILED"
        );
    }

    #[test]
    fn unsupported_policy_fails_closed_before_unlink_or_spawn() {
        let source = include_str!("launcher.rs");
        let start = source
            .find("pub async fn ensure_core(")
            .expect("ensure_core");
        // ensure_core is the last item before the test module.
        let end = source[start..]
            .find("\n#[cfg(test)]\nmod tests")
            .map(|offset| start + offset)
            .expect("ensure_core boundary");
        let body = &source[start..end];
        let unsupported = body
            .find("UNSUPPORTED_COMPONENT")
            .expect("unsupported fail-closed");
        let unlink = body
            .find("remove_stale_socket")
            .expect("stale socket unlink");
        assert!(
            unsupported < unlink,
            "unsupported reconciliation must return before unlink and spawn"
        );
        let policy_start = source
            .find("pub fn configure_update_policy")
            .expect("configure_update_policy");
        let policy_end = source[policy_start..]
            .find("pub fn update_reconciliation_pending")
            .map(|offset| policy_start + offset)
            .expect("policy boundary");
        let policy = &source[policy_start..policy_end];
        let none_branch = policy
            .find("let Some(policy) = policy else")
            .expect("none branch");
        let none_return = policy[none_branch..]
            .find("return;")
            .map(|offset| none_branch + offset)
            .expect("none return");
        assert!(
            !policy[none_branch..none_return].contains("unsupported: true"),
            "configure_update_policy(None) must clear directives without UNSUPPORTED_COMPONENT"
        );
    }

    fn compatible_ack() -> CoreHelloAck {
        CoreHelloAck {
            role: CoreRole::AcpCore,
            protocol_version: CURRENT_PROTOCOL_VERSION,
            component_build_id: None,
            capabilities: Vec::new(),
            active_resources: 0,
        }
    }

    #[test]
    fn connect_failure_is_absent_and_allows_fallback_and_spawn() {
        let presence = EndpointPresence::from_connect_and_handshake(
            Err(CoreError::Io("connection refused".into())),
            None,
        );
        assert!(!presence.is_live());
        assert!(presence.allows_in_process_fallback());
        assert!(presence.allows_unlink_and_spawn());
    }

    #[test]
    fn pre_hello_close_is_live_and_blocks_fallback_and_spawn() {
        let presence = EndpointPresence::from_connect_and_handshake(
            Ok(()),
            Some(Err(CoreError::Io("unexpected eof".into()))),
        );
        assert!(presence.is_live());
        assert!(!presence.allows_in_process_fallback());
        assert!(!presence.allows_unlink_and_spawn());
    }

    #[test]
    fn incompatible_ack_is_live_and_blocks_fallback_and_spawn() {
        let presence = EndpointPresence::from_connect_and_handshake(
            Ok(()),
            Some(Err(CoreError::InvalidHandshake(
                "core returned an incompatible handshake".into(),
            ))),
        );
        assert!(presence.is_live());
        assert!(!presence.allows_in_process_fallback());
        assert!(!presence.allows_unlink_and_spawn());
        assert!(!IncompatibleReplaceOutcome::StillLive.allows_unlink_and_spawn());
        assert!(IncompatibleReplaceOutcome::Cleared.allows_unlink_and_spawn());
    }

    #[test]
    fn compatible_ack_is_live_and_must_be_adopted_not_fallback() {
        let presence =
            EndpointPresence::from_connect_and_handshake(Ok(()), Some(Ok(compatible_ack())));
        assert!(presence.is_live());
        assert!(!presence.allows_in_process_fallback());
        match presence {
            EndpointPresence::LiveCompatible(ack) => {
                assert_eq!(ack.role, CoreRole::AcpCore);
                assert_eq!(ack.protocol_version, CURRENT_PROTOCOL_VERSION);
            }
            other => panic!("expected live compatible, got {other:?}"),
        }
    }

    #[test]
    fn incompatible_still_live_returns_before_unlink() {
        let source = include_str!("launcher.rs");
        let refuse = source
            .find("incompatible {} is still live; refusing to unlink and spawn a second core")
            .expect("still-live replace must fail closed");
        let unlink = source
            .find("remove_stale_socket")
            .expect("unix stale-socket unlink");
        assert!(
            refuse < unlink,
            "StillLive must return before remove_stale_socket + spawn"
        );
        let blocking_wait = concat!("owned.child", ".wait()");
        assert!(
            !source.contains(blocking_wait),
            "Windows/non-unix owned exit must poll try_wait, not block on Child::wait"
        );
        assert!(source.contains("wait_for_owned_exit"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn wait_for_owned_exit_reaps_a_short_lived_child_without_blocking_wait() {
        let mut child = Command::new("sleep")
            .arg("0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep 0");
        let profile = tempfile::tempdir().unwrap();
        let endpoint = CoreEndpoint::for_profile(profile.path(), CoreRole::Gui);
        assert!(wait_for_owned_exit(&mut child, &endpoint, Duration::from_secs(2)).await);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminate_owned_core_reaps_the_registry_entry() {
        let child = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = child.id();
        insert_owned_core(CoreRole::Gui, child);
        assert_eq!(owned_child_pid(CoreRole::Gui), Some(pid));

        let profile = tempfile::tempdir().unwrap();
        let endpoint = CoreEndpoint::for_profile(profile.path(), CoreRole::Gui);
        assert!(terminate_owned_core(CoreRole::Gui, &endpoint).await);
        assert_eq!(owned_child_pid(CoreRole::Gui), None);

        let still_alive = unsafe { libc::kill(pid as i32, 0) == 0 };
        assert!(!still_alive, "owned child pid {pid} should be gone");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_with_pid_reports_the_process_behind_the_endpoint() {
        let profile = tempfile::tempdir().unwrap();
        let endpoint = CoreEndpoint::for_profile(profile.path(), CoreRole::TerminalCore);
        prepare_runtime_dir(&endpoint).unwrap();
        let mut listener = super::super::transport::listen_core(&endpoint, CoreRole::TerminalCore)
            .await
            .unwrap();
        let server = tokio::spawn(async move {
            let mut stream = listener.accept().await.unwrap();
            let _: CoreHello = read_json_frame(&mut stream).await.unwrap();
            let ack = CoreHelloAck {
                role: CoreRole::TerminalCore,
                ..compatible_ack()
            };
            write_json_frame(&mut stream, &ack).await.unwrap();
        });

        let (ack, pid) = probe_endpoint_with_pid(&endpoint, CoreRole::TerminalCore)
            .await
            .unwrap();
        server.await.unwrap();

        assert_eq!(ack.role, CoreRole::TerminalCore);
        assert_eq!(pid, Some(std::process::id()));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stop_core_ends_a_live_terminal_core() {
        use super::super::terminal::run_terminal_core_on_endpoint;

        let profile = tempfile::tempdir().unwrap();
        let endpoint = CoreEndpoint::for_profile(profile.path(), CoreRole::TerminalCore);
        let server_endpoint = endpoint.clone();
        let program = crate::terminal_program();
        let server =
            tokio::spawn(
                async move { run_terminal_core_on_endpoint(server_endpoint, program).await },
            );
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let (_, pid) = loop {
            if let Ok(found) = probe_endpoint_with_pid(&endpoint, CoreRole::TerminalCore).await {
                break found;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "Terminal Core did not start listening"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        assert_eq!(pid, Some(std::process::id()));

        assert!(stop_core(&endpoint, CoreRole::TerminalCore).await);

        assert!(probe_endpoint(&endpoint, CoreRole::TerminalCore)
            .await
            .is_err());
        let _ = tokio::time::timeout(Duration::from_secs(5), server).await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stop_core_ends_a_live_acp_core() {
        let profile = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let endpoint = CoreEndpoint::for_profile(profile.path(), CoreRole::AcpCore);
        let state_root = profile.path().to_path_buf();
        let workspace_root = workspace.path().to_path_buf();
        let server = tokio::spawn(async move {
            super::super::acp::run_acp_core_with_roots(state_root, workspace_root).await
        });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while probe_endpoint(&endpoint, CoreRole::AcpCore).await.is_err() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "ACP Core did not start listening"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        assert!(stop_core(&endpoint, CoreRole::AcpCore).await);

        assert!(probe_endpoint(&endpoint, CoreRole::AcpCore).await.is_err());
        let _ = tokio::time::timeout(Duration::from_secs(5), server).await;
    }

    /// A Core shares nothing with the GUI's process group or session, so a
    /// signal aimed at the GUI's group cannot reach it. The fake Core reports
    /// its own ids and exits; the launch then times out, which is fine here.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_spawned_core_leads_its_own_session() {
        let profile = tempfile::tempdir().unwrap();
        let bin = tempfile::tempdir().unwrap();
        let report = bin.path().join("ids.txt");
        let fake_core = bin.path().join("fake-core");
        std::fs::write(
            &fake_core,
            format!(
                "#!/usr/bin/env python3\nimport os\nopen({:?}, 'w').write('%d %d %d' % (os.getpid(), os.getsid(0), os.getpgrp()))\n",
                report.display().to_string()
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_core, std::fs::Permissions::from_mode(0o755)).unwrap();
        let config = CoreLaunchConfig {
            profile_root: profile.path().to_path_buf(),
            executable: fake_core,
            ready_timeout: Duration::from_secs(3),
        };

        let _ = ensure_core(CoreRole::AcpCore, &config).await;
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !report.exists() && std::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if let Some(mut owned) = take_owned_core(CoreRole::AcpCore) {
            let _ = owned.child.kill();
            let _ = wait_for_owned_exit(
                &mut owned.child,
                &CoreEndpoint::for_profile(profile.path(), CoreRole::AcpCore),
                Duration::from_secs(3),
            )
            .await;
        }

        let ids: Vec<i64> = std::fs::read_to_string(&report)
            .expect("fake core ran")
            .split_whitespace()
            .map(|id| id.parse().unwrap())
            .collect();
        let (pid, sid, pgid) = (ids[0], ids[1], ids[2]);
        assert_eq!(sid, pid, "the Core leads a session of its own");
        assert_eq!(pgid, pid, "and a process group of its own");
        assert_ne!(pgid, i64::from(unsafe { libc::getpgrp() }));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelled_owned_termination_restores_child_tracking() {
        let lock = role_lock(CoreRole::PluginCore).await;
        let _guard = lock.lock().await;
        let profile = tempfile::tempdir().unwrap();
        let endpoint = CoreEndpoint::for_profile(profile.path(), CoreRole::PluginCore);
        let child = Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        insert_owned_core(CoreRole::PluginCore, child);
        {
            let termination = terminate_owned_core(CoreRole::PluginCore, &endpoint);
            tokio::pin!(termination);
            // Poll exactly once through the remove/signal/first sleep boundary,
            // then cancel. A synchronous reap also satisfies the safety contract.
            let pending = std::future::poll_fn(|cx| {
                std::task::Poll::Ready(
                    std::future::Future::poll(termination.as_mut(), cx).is_pending(),
                )
            })
            .await;
            if !pending {
                assert!(owned_child_pid(CoreRole::PluginCore).is_none());
                return;
            }
        }
        assert_eq!(owned_child_pid(CoreRole::PluginCore), Some(pid));
        assert!(terminate_owned_core(CoreRole::PluginCore, &endpoint).await);
        assert!(owned_child_pid(CoreRole::PluginCore).is_none());
    }

    /// Read Hello on a real socket but keep the stream open without an ack.
    #[cfg(unix)]
    fn silent_endpoint(
        profile: &std::path::Path,
        role: CoreRole,
    ) -> (
        CoreEndpoint,
        tokio::task::JoinHandle<()>,
        tokio::sync::oneshot::Receiver<CoreRole>,
    ) {
        let endpoint = CoreEndpoint::for_profile(profile, role);
        let socket = endpoint.as_path().unwrap();
        std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
        let listener = tokio::net::UnixListener::bind(socket).unwrap();
        let (hello_tx, hello_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let hello: CoreHello = read_json_frame(&mut stream).await.unwrap();
            let _ = hello_tx.send(hello.role);
            std::future::pending::<()>().await;
            drop(stream);
        });
        (endpoint, server, hello_rx)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stalled_hello_ack_is_bounded_for_every_core_role() {
        for role in [
            CoreRole::TerminalCore,
            CoreRole::AcpCore,
            CoreRole::PluginCore,
        ] {
            let profile = tempfile::Builder::new()
                .prefix("probe-")
                .tempdir_in("/tmp")
                .unwrap();
            let (endpoint, server, hello_rx) = silent_endpoint(profile.path(), role);
            let cap = Duration::from_millis(50);
            let started = tokio::time::Instant::now();
            let result = tokio::time::timeout(
                Duration::from_secs(1),
                probe_endpoint_with_pid_timeout(&endpoint, role, cap),
            )
            .await;
            server.abort();
            let error = result.expect("probe exceeded watchdog").unwrap_err();
            assert!(matches!(
                error,
                CoreError::Io(message) if message.contains("handshake timed out")
            ));
            assert!(started.elapsed() >= cap);
            assert_eq!(hello_rx.await.unwrap(), role, "peer must have read Hello");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stalled_presence_probe_preserves_live_socket() {
        let profile = tempfile::Builder::new()
            .prefix("presence-")
            .tempdir_in("/tmp")
            .unwrap();
        let role = CoreRole::PluginCore;
        let (endpoint, server, hello_rx) = silent_endpoint(profile.path(), role);
        let presence = tokio::time::timeout(
            CORE_PROBE_TIMEOUT + Duration::from_secs(1),
            probe_endpoint_presence(&endpoint, role),
        )
        .await;
        server.abort();
        let presence = presence.expect("presence probe exceeded watchdog");
        assert!(!presence.allows_unlink_and_spawn());
        assert!(!presence.allows_in_process_fallback());
        assert!(matches!(
            presence,
            EndpointPresence::Unreachable(CoreError::Io(message))
                if message.contains("handshake timed out")
        ));
        assert_eq!(hello_rx.await.unwrap(), role);
        assert!(endpoint.as_path().unwrap().exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stalled_shutdown_hello_ack_is_bounded() {
        let profile = tempfile::Builder::new()
            .prefix("shutdown-")
            .tempdir_in("/tmp")
            .unwrap();
        let role = CoreRole::PluginCore;
        let (endpoint, server, hello_rx) = silent_endpoint(profile.path(), role);
        let result = tokio::time::timeout(
            CORE_PROBE_TIMEOUT + Duration::from_secs(1),
            try_shutdown_core(&endpoint, role),
        )
        .await;
        server.abort();
        assert!(!result.expect("shutdown handshake exceeded watchdog"));
        assert_eq!(hello_rx.await.unwrap(), role);
    }

    #[tokio::test]
    async fn probe_with_pid_fails_when_nothing_listens() {
        let profile = tempfile::tempdir().unwrap();
        let endpoint = CoreEndpoint::for_profile(profile.path(), CoreRole::AcpCore);
        assert!(probe_endpoint_with_pid(&endpoint, CoreRole::AcpCore)
            .await
            .is_err());
    }

    #[test]
    fn clear_update_directive_clears_only_target_role() {
        let _lock = lock_update_policy();
        let _clear = ClearUpdatePolicy;
        configure_update_policy(Some(&serde_json::json!({
            "metadataState": "declared",
            "components": {
                "acpCore": { "action": "defer-if-active", "buildId": "acp-next" },
                "terminalCore": { "action": "defer-if-active", "buildId": "term-next" },
                "pluginCore": { "action": "defer-if-active", "buildId": "plugin-next" }
            }
        })));
        assert!(update_reconciliation_pending(CoreRole::AcpCore));
        assert!(update_reconciliation_pending(CoreRole::TerminalCore));
        assert!(update_reconciliation_pending(CoreRole::PluginCore));

        clear_update_directive(CoreRole::PluginCore);
        clear_update_directive(CoreRole::AcpCore);
        assert!(!update_reconciliation_pending(CoreRole::PluginCore));
        assert!(!update_reconciliation_pending(CoreRole::AcpCore));
        assert!(update_reconciliation_pending(CoreRole::TerminalCore));
    }
}
