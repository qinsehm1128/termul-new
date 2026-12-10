import Foundation
import CoreGraphics
import Observation
import UIKit

nonisolated enum DesktopConnectionState: Equatable, Sendable {
    case idle, connecting, streaming, reconnecting, paused, revoked
}

/// Ordered meta acknowledgments fence frames from earlier display subscriptions.
/// In particular A→B→A must not accept the old A's in-flight sequence as the new stream.
nonisolated struct DesktopDisplayFence {
    private(set) var pending: [String] = []
    private(set) var acknowledged: String?

    mutating func request(_ display: String) { pending.append(display); acknowledged = nil }
    mutating func acknowledge(_ display: String) -> Bool {
        guard pending.first == display else { return false }
        pending.removeFirst()
        guard pending.isEmpty else { return false }
        acknowledged = display
        return true
    }
    func accepts(_ display: String) -> Bool { pending.isEmpty && acknowledged == display }
    mutating func reset() { pending.removeAll(); acknowledged = nil }
}

/// Separates the user's explicit control intent (`desiredControlActive`) from the
/// transport's live control gate (`DesktopSocket.controlActive`).
///
/// Transient interruptions (network reconnect, brief `.inactive` from Control Center
/// or system alerts, backgrounding, or switching tabs) only suspend live input delivery
/// and release held keys/buttons while preserving `desiredControlActive`. Once the
/// stream is eligible again, control resumes automatically.
///
/// Only an explicit Watch tap or an authoritative host/permission denial clears
/// `desiredControlActive` so control never re-arms unexpectedly.
nonisolated struct DesktopControlPersistencePolicy: Equatable, Sendable {
    /// Whether the user currently intends to control the remote desktop.
    private(set) var desiredControlActive = false

    nonisolated struct Context: Equatable, Sendable {
        let canEnableControl: Bool
        let controlActive: Bool
        let deviceAllowsControl: Bool
        let hostControlEnabled: Bool
        let accessibilityGranted: Bool
        let connectionState: DesktopConnectionState
        let hostBlocksFrames: Bool
        let issue: DesktopIssue?

        init(
            canEnableControl: Bool,
            controlActive: Bool,
            deviceAllowsControl: Bool = true,
            hostControlEnabled: Bool = true,
            accessibilityGranted: Bool = true,
            connectionState: DesktopConnectionState = .streaming,
            hostBlocksFrames: Bool = false,
            issue: DesktopIssue? = nil
        ) {
            self.canEnableControl = canEnableControl
            self.controlActive = controlActive
            self.deviceAllowsControl = deviceAllowsControl
            self.hostControlEnabled = hostControlEnabled
            self.accessibilityGranted = accessibilityGranted
            self.connectionState = connectionState
            self.hostBlocksFrames = hostBlocksFrames
            self.issue = issue
        }

        /// True when the host or device policy explicitly forbids control, so
        /// persisted user intent must be cleared rather than merely suspended.
        var hasHardControlRevocation: Bool {
            if !deviceAllowsControl { return true }
            if !hostControlEnabled { return true }
            if !accessibilityGranted { return true }
            if connectionState == .revoked { return true }
            if hostBlocksFrames { return true }
            if let issue, Self.revokesControlIntent(issue) { return true }
            return false
        }

        static func revokesControlIntent(_ issue: DesktopIssue) -> Bool {
            switch issue {
            case .controlDisabled, .inputPermission, .controlForbidden,
                 .disabled, .unsupported, .screenPermission, .viewForbidden:
                true
            case .displayNotFound, .captureFailed, .inputFailed,
                 .invalidRequest, .disconnected, .unknown:
                false
            }
        }
    }

    nonisolated enum Action: Equatable, Sendable {
        /// No change to transport control state needed.
        case none
        /// Activate live control on the socket (explicit user tap or auto-resume).
        case activateControl(autoResumed: Bool)
        /// Release held inputs and pause live control, preserving `desiredControlActive`.
        case suspendControl
        /// Permanently relinquish control and clear `desiredControlActive`.
        case relinquishControl
    }

    /// User explicitly tapped Control (`true`) or Watch (`false`).
    mutating func applyUserRequest(_ requested: Bool, canEnableControl: Bool) -> Action {
        if !requested {
            desiredControlActive = false
            return .relinquishControl
        }
        guard canEnableControl else { return .none }
        desiredControlActive = true
        return .activateControl(autoResumed: false)
    }

    /// Transient UI/lifecycle interruption (`.inactive`, `.background`, tab switch,
    /// view disappear outside fullscreen). Suspends live control without clearing intent.
    mutating func handleTransientInterruption(controlActive: Bool) -> Action {
        controlActive ? .suspendControl : .none
    }

    /// Authoritative revocation (explicit disconnect, device revoked, host policy denial).
    mutating func clearDesiredControl(controlActive: Bool) -> Action {
        let hadIntent = desiredControlActive
        desiredControlActive = false
        return (controlActive || hadIntent) ? .relinquishControl : .none
    }

    /// Reconciles live transport control against current eligibility and persisted intent.
    mutating func reconcile(_ context: Context) -> Action {
        if context.hasHardControlRevocation {
            let needsRelinquish = desiredControlActive || context.controlActive
            desiredControlActive = false
            return needsRelinquish ? .relinquishControl : .none
        }
        if !context.canEnableControl {
            return context.controlActive ? .suspendControl : .none
        }
        if desiredControlActive && !context.controlActive {
            return .activateControl(autoResumed: true)
        }
        return .none
    }
}

/// One desktop transport per workspace. It never owns or changes a terminal PTY.
@MainActor
@Observable
final class DesktopSocket {
    /// Pointer moves flush at 60 Hz; tests assert this stays at most 17ms.
    nonisolated static let pointerFlushMilliseconds = 16
    private(set) var state: DesktopConnectionState = .idle
    private(set) var info: DesktopInfo?
    private(set) var displays: [DesktopDisplay] = []
    private(set) var selectedDisplay: String?
    /// Latest rendered frame: zero-copy video sample buffer or JPEG composite.
    private(set) var frame: DesktopRenderedFrame?
    /// Pixel size of the displayed desktop (video or JPEG), for the viewfinder.
    private(set) var frameSize: CGSize = .zero
    /// JPEG composite only; nil while a video codec is streaming.
    private(set) var image: CGImage?
    /// When `frame` was decoded, so a capture can tell a live frame from a
    /// stream that stopped hours ago. `nil` whenever `frame` is `nil`.
    private(set) var imageUpdatedAt: Date?
    /// True when the host hides its OS cursor; the canvas then draws a visible
    /// native-style virtual pointer instead of a subtle hint.
    private(set) var cursorHidden = false
    /// Codec requested by the latest `start` / confirmed by `meta`.
    private(set) var activeCodec: DesktopCodec = .jpeg
    private(set) var issue: DesktopIssue?
    private(set) var controlEnabled = false
    private(set) var controlActive = false
    /// Persisted user control intent across transient reconnects, `.inactive`, and tab switches.
    private(set) var controlPersistence = DesktopControlPersistencePolicy()
    var desiredControlActive: Bool { controlPersistence.desiredControlActive }
    /// Quality tier applied to `start` and `reconfigure`; persisted by the view.
    private(set) var qualityPreset: DesktopQualityPreset = .balanced
    /// Transient clipboard notice, e.g. "已同步剪贴板"; cleared by the view after a beat.
    private(set) var clipboardNotice: String?
    /// Outcome of the latest gated action (`system_key`, `dictation_text`,
    /// `desktop_unlock`, ...), published for the view to surface a refusal.
    private(set) var lastActionResult: DesktopCapabilities.ActionResult?
    /// Whether the owner is currently showing this stream (RV-003). Gates frame
    /// admission, stats reports and input, never the transport itself.
    private(set) var isVisible = false
    /// Capabilities the host echoed back in `desktop_capabilities_ok`; nil until
    /// agreed, and nil again on every (re)connect. Only a non-nil set ever sees
    /// a caps-gated message; an old host stays byte-for-byte legacy.
    private(set) var capabilities: DesktopCapabilities.Model?
    /// Latest revisioned host desktop state (ready / locked / sleeping ...).
    private(set) var hostState: DesktopHostState?
    /// Latest transport path sample, only published when `pathStats` is agreed.
    private(set) var pathStats: DesktopCapabilities.PathStats?
    /// Latest reliable host cursor sample, only published when `positionReliableV1`.
    private(set) var cursorState: DesktopCapabilities.CursorState?
    /// Monotonic clock seconds the latest reliable sample was accepted, for
    /// the 500 ms stale rule the loupe applies.
    private(set) var cursorStateUpdatedAt: TimeInterval?
    /// T15: newest accepted `0x17` cursor datagram (only while `separateV1` is
    /// agreed and the carrier has datagrams). Stale epochs and out-of-order
    /// sequences are dropped before they reach this property.
    private(set) var cursorDatagram: DesktopCursorTracker.Sample?
    /// `meta.cursorEpoch`: the epoch every cursor source is keyed on.
    private(set) var cursorEpoch: UInt32 = 0
    /// T14: latest host audio state; `nil` until `audio_state` arrived.
    private(set) var audioState: DesktopCapabilities.AudioState?
    /// T14: the epoch the playback path must be keyed on (`nil` = silent).
    private(set) var audioEpoch: UInt32?
    /// T15: latest virtual display lease state.
    private(set) var virtualDisplayState: DesktopCapabilities.VirtualDisplayState?
    /// T14 audio relay: the transport queue hands `0x16` Opus packets to the
    /// playback engine through a lock-guarded box, so the handler can be set
    /// from the main actor without crossing isolation.
    @ObservationIgnored private let audioRelay = DesktopAudioPacketRelay()
    /// Fired each time a decoded frame is published to the canvas (for live FPS telemetry).
    /// Latest 500 ms receive-side stats window (lost frames, jitter, queueMs).
    private(set) var latestStats = DesktopReceiveStatsBox.Snapshot()
    var onFrameRendered: (@MainActor (DesktopCodec) -> Void)?
    var onFrameWireBytes: (@MainActor (Int) -> Void)?
    /// Fired when streaming stops/closes so telemetry resets FPS cleanly.
    var onStreamStopped: (@MainActor () -> Void)?
    /// Latest smoothed transport RTT in ms (nil when unknown), fed to the
    /// host's closed-loop ABR in every 500 ms stats report.
    @ObservationIgnored var rttProvider: (@MainActor () -> Int?)?

    @ObservationIgnored private var http: HostHTTP?
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var urlSession: URLSession?
    @ObservationIgnored private var gate: HostWebSocketOpenGate?
    @ObservationIgnored private let frameWorker = DesktopFrameWorker()
    @ObservationIgnored private var frameTask: Task<Void, Never>?
    @ObservationIgnored private var frameConfiguration: Task<Void, Never>?
    @ObservationIgnored private var frameGeneration = 0
    @ObservationIgnored private var connectionTask: Task<Void, Never>?
    @ObservationIgnored private var sendTask: Task<Void, Never>?
    @ObservationIgnored private var heartbeatTask: Task<Void, Never>?
    @ObservationIgnored private var pointerTask: Task<Void, Never>?
    @ObservationIgnored private var statsTask: Task<Void, Never>?
    // 60 Hz pointer delivery: coalesced latest-value moves flush every 16.7ms.
    @ObservationIgnored private var pointerCoalescer = DesktopPointerCoalescer(interval: DesktopPointerCoalescer.frameInterval)
    @ObservationIgnored private var clipboardSync = DesktopClipboardSyncState()
    @ObservationIgnored private var heldKeys: [String: DesktopModifiers] = [:]
    @ObservationIgnored private var heldButtons: Set<String> = []
    @ObservationIgnored private var authenticated = false
    @ObservationIgnored private var h264Disabled = false
    @ObservationIgnored private var hevcDisabled = false
    @ObservationIgnored private var lastServerError: (code: String, capability: String?)?
    /// What the current host allows this phone to do, set only from `meta`
    /// and cleared on every (re)connect. Empty means an old host: no `recover`,
    /// no new stats fields, byte-for-byte today's wire traffic (RV-006).
    @ObservationIgnored private var streamFeatures: Set<DesktopStreamFeature> = []
    /// One capability handshake per authenticated connection (RV-004 contract).
    @ObservationIgnored private var negotiation = DesktopCapabilities.Negotiation()
    @ObservationIgnored private var negotiationTask: Task<Void, Never>?
    @ObservationIgnored private var clipboardRequest: DesktopCapabilities.ClipboardRequest?
    private var visible = false
    private var backgrounded = false
    private var generation = 0
    /// `se-wire/1` channel 0x05 + unreliable datagrams. When attached and
    /// connected, control/keyframe JSON and video ride QUIC; pointer moves use
    /// `0x11` datagrams. Any transport failure falls back to the WebSocket.
    @ObservationIgnored private var quic: SeQuicTransport?
    @ObservationIgnored private var quicStream: SeQuicChannelStream?
    @ObservationIgnored private var isOnQuic = false
    private var pairedUnlockPin: String?
    private var directChannelPin: String?
    @ObservationIgnored private var quicReceiveTask: Task<Void, Error>?
    @ObservationIgnored private var datagramObserver: UUID?
    @ObservationIgnored private var mediaObserver: UUID?
    @ObservationIgnored private let cursorTracker = DesktopCursorTracker()
    /// `meta.cursorEpoch` mirrored for the nonisolated transport queue.
    @ObservationIgnored private let cursorEpochBox = DesktopAtomicBox<UInt32>(0)

    func configure(http: HostHTTP) { self.http = http }

    /// Hand the desktop channel a live QUIC transport. A nil or not-ready
    /// transport keeps the WebSocket path. A runtime transport loss is handled
    /// by the QUIC receive loop (which triggers the normal reconnect), so this
    /// never force-reopens a closing socket.
    func attachQuic(_ transport: SeQuicTransport?) {
        quic = transport
        if transport == nil || transport?.isReady != true {
            if isOnQuic || quicReceiveTask != nil {
                disposeQuicChannel()
                if !visible, state != .revoked {
                    state = .idle
                }
            }
        }
    }

    /// Whether an owner has asked this socket to stream. `close()` clears it,
    /// and only for this instance: sockets never share lifecycle state.
    var isOpen: Bool { visible }

    /// The current session fence, unchanged by hide/resume on a healthy channel.
    var transportGeneration: Int { generation }

    #if DEBUG
    // MARK: - DEBUG session preview fixture (`DesktopSessionPreviewScreen`)
    //
    // Deterministic, host-free state for screenshotting the real session
    // layout. Compiled out of release builds; never used by production code.
    func setPreviewFrame(_ preview: DesktopRenderedFrame?) {
        activeCodec = .jpeg
        publish(frame: preview)
    }

    func setPreviewState(_ preview: DesktopConnectionState) {
        state = preview
    }

    func setPreviewDisplays(_ preview: [DesktopDisplay]) {
        displays = preview
        selectedDisplay = preview.first?.id
    }

    func setPreviewInfo(_ preview: DesktopInfo?) {
        info = preview
        controlEnabled = preview?.controlEnabled ?? false
    }

    func setPreviewCapabilities(_ preview: DesktopCapabilities.Model?) {
        capabilities = preview
    }

    func setPreviewVisible(_ shown: Bool) {
        isVisible = shown
    }
    #endif

    func setPairedUnlockPin(_ pin: String?) {
        pairedUnlockPin = pin
    }

    private func publish(frame: DesktopRenderedFrame?) {
        self.frame = frame
        image = frame?.cgImage
        frameSize = frame?.size ?? .zero
        imageUpdatedAt = frame == nil ? nil : Date()
        if frame != nil {
            onFrameRendered?(activeCodec)
        } else {
            onStreamStopped?()
        }
    }

    /// One-shot bitmap of the current frame (video frames pay one CPU copy)
    /// for the viewfinder crop and share flows.
    func snapshotImage() -> CGImage? {
        frame?.snapshotCGImage()
    }

    /// Requests a fresh keyframe, e.g. after the video layer failed or the app
    /// returned from background.
    func requestKeyframe() {
        guard authenticated, selectedDisplay != nil else { return }
        enqueue(["type": "keyframe"])
    }

    deinit { frameWorker.finish() }

    private func configureFrames(display: String?, newStream: Bool = false) {
        if frameTask == nil {
            let worker = frameWorker
            frameTask = Task { [weak self] in
                await worker.run { [weak self] update in
                    guard let self, self.frameGeneration == update.generation,
                          self.selectedDisplay == update.display, self.authenticated else { return }
                    if let codec = update.fallbackFromCodec {
                        HostLog.session.error("desktop codec \(codec.rawValue, privacy: .public) failed 3 decodes; falling back one tier")
                        self.restartWithFallback(from: codec)
                    } else if let recovery = update.recovery {
                        // The decoder already rate limited this (1.5 s) and
                        // escalates an unanswered `recover` to `keyframe`.
                        if case .recover = recovery {
                            HostLog.session.info("desktop decoder lost ancestry; requesting LTR recovery")
                        } else {
                            HostLog.session.info("desktop decoder lost ancestry (gap or missing IDR); requesting keyframe")
                        }
                        self.enqueue(DesktopSocket.recoveryMessage(recovery))
                    } else if let frame = update.frame {
                        self.publish(frame: frame)
                        self.state = .streaming
                    }
                }
            }
        }
        // Advance the publication fence synchronously, before the actor hop.
        frameGeneration += 1
        let token = frameGeneration
        let previous = frameConfiguration
        let worker = frameWorker
        frameConfiguration = Task { [weak self] in
            // Preserve every A→B→A request for ordered meta acknowledgments.
            await previous?.value
            let preview = await worker.configure(generation: token, display: display, newStream: newStream)
            guard let self, self.frameGeneration == token, display != nil else { return }
            self.publish(frame: preview.map { .image($0) })
        }
    }

    func open() async {
        guard state != .revoked, !backgrounded else { return }
        visible = true
        // A freshly opened stream renders; an owner that hides it later calls
        // setVisible(false), which leaves this flag untouched.
        if !isVisible { setVisible(true) }
        guard connectionTask == nil else { return }
        generation += 1
        let epoch = generation
        connectionTask = Task { [weak self] in
            guard let self else { return }
            await self.run(epoch: epoch)
            if self.generation == epoch { self.connectionTask = nil }
        }
    }

    func close() {
        clearControlIntent(reason: "socket_closed")
        visible = false
        setVisible(false)
        disconnect()
        if state != .revoked { state = .idle }
    }

    /// Pause or resume rendering for an owner that keeps the stream mounted
    /// (RV-003). Never opens, closes or reconnects the transport and never bumps
    /// the generation: the WebSocket/QUIC channel and the handshake survive a
    /// tab switch, so the handshake count does not increase (T1 acceptance).
    ///
    /// Hidden: held input is released and control disabled *first* (so no key or
    /// button leaks after the surface is gone), then the worker admits no frame
    /// (no decode) and the ABR stats loop stops reporting. The host is asked to
    /// stop sending frames via `set_visibility` only when it agreed to
    /// `visibilityPause`; an old host simply keeps streaming into a closed gate.
    ///
    /// Resume: `set_visibility true` when negotiated (the host forces a keyframe
    /// itself) **and** a keyframe request in every case, because both the old and
    /// the new path drop H.264 frames while hidden and the decoder may have
    /// drifted past a reference the host will not resend on its own.
    ///
    /// A hide that races connect/auth: the flag is read again after the handshake
    /// completes (`completeNegotiation`) and after `startStream`, so a negotiated
    /// host still receives `visible:false`; the socket never stays pending.
    func setVisible(_ shown: Bool) {
        guard shown != isVisible else { return }
        if !shown {
            // Input belongs to a surface the user can no longer see: suspend live
            // control and release held keys/buttons without erasing user intent.
            suspendControl()
            cursorState = nil
            cursorStateUpdatedAt = nil
            cursorDatagram = nil
            audioEpoch = nil
        }
        isVisible = shown
        frameWorker.setVisible(shown)
        // A resume only needs its own keyframe when a stream is already live;
        // on a fresh open, startStream requests the first one.
        if shown, authenticated { resumedSinceStreamStart = true }
        guard authenticated, state != .revoked else { return }
        applyVisibilityToHost()
    }

    /// Pushes the current visibility intent to a live, authenticated host.
    /// Idempotent per change; safe to call again once negotiation or auth lands.
    private func applyVisibilityToHost() {
        guard authenticated, state != .revoked, selectedDisplay != nil else { return }
        if capabilities?.visibilityPause == true {
            enqueue(DesktopCapabilities.visibilityMessage(visible: isVisible))
        }
        // Only a resume after a real hide needs the extra keyframe: startup's
        // first one is already in `startStream`, and the host's own resume
        // keyframe may race the frames the client dropped while hidden.
        if isVisible, resumedSinceStreamStart {
            enqueue(["type": "keyframe"])
            resumedSinceStreamStart = false
        }
    }

    /// Set when `setVisible(true)` re-opens the gate while a stream is live, so
    /// the next `applyVisibilityToHost` asks for a clean reference exactly once.
    @ObservationIgnored private var resumedSinceStreamStart = false

    func revoke() {
        clearControlIntent(reason: "socket_revoked")
        visible = false
        setVisible(false)
        disconnect()
        state = .revoked
        publish(frame: nil)
        displays = []
    }

    func handleLifecycle(isBackground: Bool) {
        backgrounded = isBackground
        guard isBackground else { return }
        // The workspace owns foreground visibility. Keeping this channel also
        // avoids a new handshake if the app returns to the Mac list.
        setVisible(false)
        if connectionTask == nil, state != .revoked { state = .paused }
    }

    /// Switching monitors keeps an active control session: the host carries the
    /// controller across `switch_display`, so the device must not drop it.
    func selectDisplay(_ display: String) {
        guard displays.contains(where: { $0.id == display }), display != selectedDisplay else { return }
        // A held pointer or key belongs to the previous display; release the
        // press but keep `controlActive` so the user can keep driving the host.
        releaseHeldInput()
        selectedDisplay = display
        publish(frame: nil)
        // Tokens belong to the previous display's reference; drop them before
        // the host can refresh against one (RV-010). configureFrames also resets
        // the estimator for the new stream's host `ts` on the actor.
        frameWorker.clearLTRAcks()
        configureFrames(display: display)
        issue = nil
        if authenticated {
            state = .connecting
            enqueue(["type": "switch_display", "display": display])
            enqueue(["type": "keyframe"])
        }
    }

    /// Applies a quality tier without tearing down the stream or dropping control.
    /// A not-yet-authenticated socket only remembers the preset for the next `start`.
    func reconfigure(preset: DesktopQualityPreset) {
        qualityPreset = preset
        guard authenticated, state != .revoked, selectedDisplay != nil else { return }
        HostLog.session.info("desktop reconfigure preset=\(preset.rawValue, privacy: .public) quic=\(self.isOnQuic, privacy: .public)")
        // The new encoder settings produce a fresh IDR; tokens from the old
        // session must not be acknowledged against it (RV-010).
        frameWorker.clearLTRAcks()
        enqueue(preset.reconfigureMessage)
        enqueue(["type": "keyframe"])
    }

    func clearClipboardNotice() { clipboardNotice = nil }

    /// Phone -> host: writes the text into the host clipboard.
    func sendClipboard(_ text: String) {
        guard controlActive, controlEnabled, state == .streaming else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        clipboardSync.didPush(trimmed)
        enqueue(DesktopClipboardRequest.set(trimmed))
        clipboardNotice = String(localized: "已发送剪贴板")
    }

    /// Host -> phone: asks the host to reply with `clipboard_sync`.
    func requestClipboard() {
        guard controlActive, controlEnabled, state == .streaming else { return }
        enqueue(DesktopClipboardRequest.get)
    }

    /// Host `clipboard_sync` payload. Deduplicated against the last synced or
    /// pushed text; returns true when the pasteboard should change.
    func applyHostClipboard(_ text: String) -> Bool {
        guard clipboardSync.acceptHostText(text) else { return false }
        UIPasteboard.general.string = text
        clipboardNotice = String(localized: "已同步剪贴板")
        return true
    }

    /// Releases held keys/buttons and pauses live input delivery without
    /// modifying persisted user control intent (`desiredControlActive`).
    func suspendControl() {
        pointerCoalescer.reset()
        pointerTask?.cancel()
        pointerTask = nil
        releaseHeldInput()
        if controlActive {
            controlActive = false
        }
    }

    /// Suspends live control for a transient interruption (reconnect, `.inactive`,
    /// `.background`, tab switch) while preserving `desiredControlActive`.
    @discardableResult
    func suspendControlForTransientInterruption(reason: String = "transient") -> DesktopControlPersistencePolicy.Action {
        let action = controlPersistence.handleTransientInterruption(controlActive: controlActive)
        applyControlPersistenceAction(action, reason: reason)
        return action
    }

    /// Applies an explicit user Control / Watch switch request.
    @discardableResult
    func applyUserControlRequest(_ requested: Bool, canEnableControl: Bool) -> DesktopControlPersistencePolicy.Action {
        let action = controlPersistence.applyUserRequest(requested, canEnableControl: canEnableControl)
        applyControlPersistenceAction(action, reason: requested ? "user_enable" : "user_watch")
        return action
    }

    /// Reconciles persisted user control intent with current eligibility and host state.
    @discardableResult
    func reconcileControlPersistence(
        _ context: DesktopControlPersistencePolicy.Context,
        reason: String
    ) -> DesktopControlPersistencePolicy.Action {
        let action = controlPersistence.reconcile(context)
        applyControlPersistenceAction(action, reason: reason)
        return action
    }

    /// Clears persisted user control intent and releases any live control.
    func clearControlIntent(reason: String = "hard_revoke") {
        let action = controlPersistence.clearDesiredControl(controlActive: controlActive)
        applyControlPersistenceAction(action, reason: reason)
    }

    private func applyControlPersistenceAction(
        _ action: DesktopControlPersistencePolicy.Action,
        reason: String
    ) {
        switch action {
        case .none:
            break
        case .activateControl(let autoResumed):
            setControlActive(true)
            if autoResumed, controlActive {
                HostLog.session.info("desktop control auto-resumed reason=\(reason, privacy: .public)")
            }
        case .suspendControl:
            suspendControl()
            HostLog.session.info("desktop control suspended (intent preserved) reason=\(reason, privacy: .public)")
        case .relinquishControl:
            suspendControl()
            HostLog.session.info("desktop control relinquished reason=\(reason, privacy: .public)")
        }
    }

    func setControlActive(_ enabled: Bool) {
        guard enabled != controlActive else { return }
        if !enabled {
            suspendControl()
            return
        }
        controlActive = controlEnabled && state == .streaming
    }

    // MARK: Capability-gated actions (frozen v1 contract)
    //
    // Every method below sends nothing unless the host echoed the matching
    // capability in `desktop_capabilities_ok`. An old host (no `desktopCapsVersion`)
    // or a refused/timeouted handshake leaves `capabilities` nil, so the wire
    // stays byte-for-byte what it was before this contract existed.

    /// Whether a gated action may be sent right now: authenticated, live, and
    /// the host agreed to the capability.
    private func admits(_ agreed: Bool) -> Bool {
        authenticated && state != .revoked && agreed
    }

    /// Sends a system key (Spotlight, All Windows, spaces, sleep). Requires
    /// `systemKeys` to list that exact key; the host checks the same set.
    @discardableResult
    func sendSystemKey(_ key: DesktopCapabilities.SystemKey) -> Bool {
        guard let capabilities, admits(capabilities.allowsSystemKey(key)) else { return false }
        enqueue(DesktopCapabilities.systemKeyMessage(key))
        return true
    }

    /// Types dictated text into the host's focused field. Refused locally when
    /// the text fails the host's own validity rule (empty / >2048 B / control).
    @discardableResult
    func sendDictation(_ text: String) -> Bool {
        guard let capabilities, admits(capabilities.dictation),
              let message = DesktopCapabilities.dictationMessage(text: text) else { return false }
        enqueue(message)
        return true
    }

    /// Copies a PNG screenshot into the host clipboard. Requires `clipboardImage`.
    @discardableResult
    func sendCopyImage(pngData: Data, requestId: String) -> Bool {
        guard let capabilities, admits(capabilities.clipboardImage), !pngData.isEmpty,
              clipboardRequest == nil else { return false }
        clipboardRequest = .init(id: requestId)
        enqueue(DesktopCapabilities.copyImageMessage(pngData: pngData, requestId: requestId))
        return true
    }

    func clipboardCopy(requestId: String) -> DesktopCapabilities.ClipboardRequest? {
        guard clipboardRequest?.id == requestId else { return nil }
        return clipboardRequest
    }

    func finishClipboardCopy(requestId: String) {
        if clipboardRequest?.id == requestId { clipboardRequest = nil }
    }

    /// Sends a Wake-on-LAN magic packet through the host. Requires `wakeOnLAN`
    /// and a well-formed MAC address (from `info.wakeTarget` or user input).
    @discardableResult
    func sendWake(macAddress: String) -> Bool {
        guard let capabilities, admits(capabilities.wakeOnLAN),
              let message = DesktopCapabilities.wakeMessage(macAddress: macAddress) else { return false }
        enqueue(message)
        return true
    }

    /// Sets what the host does with the desktop when this device disconnects.
    /// Requires `disconnectLock`; the host validates the mode itself.
    @discardableResult
    func sendDisconnectPolicy(_ policy: DesktopCapabilities.DisconnectPolicy) -> Bool {
        guard let capabilities, admits(capabilities.disconnectLock) else { return false }
        enqueue(DesktopCapabilities.disconnectPolicyMessage(policy))
        return true
    }

    /// Unlock credentials never fall back to WS or a relay. Check the actual
    /// desktop channel, not the preferred path or the host's capability alone.
    var canSendUnlock: Bool {
        pairedUnlockPin != nil && directChannelPin == pairedUnlockPin && admits(capabilities?.unlock == true)
    }

    nonisolated static func isPinnedDirectCarrier(
        descriptor: SeWireTransportDescriptor, candidate: SeWireTransportCandidateKind?
    ) -> Bool {
        descriptor.normalizedPin != nil && (candidate?.isDirect ?? (descriptor.mode.lowercased() == "direct"))
    }

    @discardableResult
    func sendUnlock(password: String, lockRevision: UInt64) -> Bool {
        guard isVisible, canSendUnlock, let stream = quicStream else { return false }
        enqueue(DesktopCapabilities.unlockMessage(password: password, lockRevision: lockRevision), onlyOn: stream)
        return true
    }

    /// T14: installs the Opus packet sink. Called by the session view; the
    /// handler runs on the transport queue and must hop to its own executor.
    func setAudioPacketHandler(_ handler: (@Sendable (SeDesktopAudioPacket) -> Void)?) {
        audioRelay.set(handler)
    }

    /// T14: toggles host system audio. Requires the negotiated `audioCodecs`
    /// list to contain `opus` and a datagram carrier; the host answers with
    /// `audio_state`. Nothing is sent on a WebSocket-only link.
    @discardableResult
    func sendAudio(enabled: Bool) -> Bool {
        guard let capabilities, isOnQuic, admits(capabilities.audio) else { return false }
        enqueue(DesktopCapabilities.setAudioMessage(enabled: enabled))
        return true
    }

    /// T15: requests a virtual display lease (or releases it with `off`).
    /// `off` is always sendable once any virtual display mode was agreed so a
    /// lease can always be released; other modes must be in the list.
    @discardableResult
    func sendVirtualDisplay(
        mode: DesktopCapabilities.VirtualDisplayMode,
        viewportWidthPt: UInt32? = nil,
        viewportHeightPt: UInt32? = nil,
        moveWindows: Bool = false
    ) -> Bool {
        guard let capabilities, admits(!capabilities.virtualDisplayModes.isEmpty),
              capabilities.allowsVirtualDisplay(mode) else { return false }
        enqueue(DesktopCapabilities.setVirtualDisplayMessage(
            mode: mode, viewportWidthPt: viewportWidthPt, viewportHeightPt: viewportHeightPt,
            moveWindows: moveWindows))
        return true
    }

    /// Sends `left up` / key up for everything this socket holds, used when
    /// control ends or the display changes under an active controller.
    private func releaseHeldInput() {
        for button in heldButtons { enqueue(DesktopInputMessage.button(button: button, down: false).json) }
        for (code, modifiers) in heldKeys {
            enqueue(DesktopInputMessage.key(code: code, down: false, modifiers: modifiers).json)
        }
        heldButtons.removeAll()
        heldKeys.removeAll()
    }

    func send(_ message: DesktopInputMessage) {
        guard controlActive, controlEnabled, state == .streaming else { return }
        switch message {
        case .pointer:
            pointerCoalescer.offer(message)
            guard pointerTask == nil else { return }
            // 60 Hz pointer flush on the ordered control stream: coalesced
            // latest-value moves keep clicks and drags strictly after their pointer.
            pointerTask = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(16))
                guard !Task.isCancelled, let self else { return }
                self.flushPointer()
                self.pointerTask = nil
            }
        case .button(let button, let down):
            flushPointer()
            if down { heldButtons.insert(button) } else { heldButtons.remove(button) }
            enqueue(message.json)
        case .key(let code, let down, let modifiers):
            flushPointer()
            if down { heldKeys[code] = modifiers } else { heldKeys.removeValue(forKey: code) }
            enqueue(message.json)
        default:
            // The click/drag must never overtake its final pointer position.
            flushPointer()
            enqueue(message.json)
        }
    }

    private func flushPointer() {
        guard let pointer = pointerCoalescer.take() else { return }
        // Keep pointer moves on the ordered text control stream so clicks/drags
        // never overtake the preceding pointer position and older hosts whose
        // QUIC bridge forwarded 0x11 datagrams as binary WS frames accept them.
        enqueue(pointer.json)
    }

    private func disconnect() {
        generation += 1
        connectionTask?.cancel()
        connectionTask = nil
        invalidateTransport()
    }

    private func invalidateTransport() {
        // Release any held input state and pause live transport control without
        // clearing `desiredControlActive`, so a transient reconnect can auto-resume.
        suspendControl()
        authenticated = false
        streamFeatures = []
        // Every caps-gated fact belongs to the connection that produced it.
        negotiation = DesktopCapabilities.Negotiation()
        negotiationTask?.cancel()
        negotiationTask = nil
        resumedSinceStreamStart = false
        capabilities = nil
        hostState = nil
        pathStats = nil
        cursorState = nil
        lastActionResult = nil
        clipboardRequest = nil
        frameWorker.setRecoveryAllowed(false)
        configureFrames(display: nil, newStream: true)
        clipboardSync.reset()
        clipboardNotice = nil
        sendTask?.cancel()
        sendTask = nil
        heartbeatTask?.cancel()
        heartbeatTask = nil
        statsTask?.cancel()
        statsTask = nil
        quicReceiveTask?.cancel()
        quicReceiveTask = nil
        quicStream?.close()
        quicStream = nil
        isOnQuic = false
        directChannelPin = nil
        if let datagramObserver {
            quic?.removeObserver(datagramObserver)
            self.datagramObserver = nil
        }
        if let mediaObserver {
            quic?.removeObserver(mediaObserver)
            self.mediaObserver = nil
        }
        audioRelay.set(nil)
        cursorTracker.reset()
        cursorDatagram = nil
        cursorStateUpdatedAt = nil
        cursorEpoch = 0
        audioState = nil
        audioEpoch = nil
        virtualDisplayState = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        gate = nil
        urlSession?.invalidateAndCancel()
        urlSession = nil
    }

    private func run(epoch: Int) async {
        var attempt = 0
        while visible, isVisible, !backgrounded, generation == epoch, !Task.isCancelled {
            state = attempt == 0 && frame == nil ? .connecting : .reconnecting
            do {
                try await connect(epoch: epoch)
                guard generation == epoch else { return }
                if isOnQuic {
                    guard let receiveLoop = quicReceiveTask else { return }
                    try await receiveLoop.value
                    return
                }
                guard let socket else { return }
                while !Task.isCancelled, generation == epoch {
                    let message = try await socket.receive()
                    guard generation == epoch else { return }
                    try await receive(message, epoch: epoch)
                }
                return
            } catch {
                guard generation == epoch, !Task.isCancelled else { return }
                if socket?.closeCode == .policyViolation {
                    gate?.handleClose(.policyViolation)
                    publishRevocation()
                    return
                }
                if case HostError.deviceRevoked = error { publishRevocation(); return }
                if (socket?.closeCode == .normalClosure || socket?.closeCode == .goingAway),
                   let lastServerError {
                    let desktopIssue = DesktopIssue(code: lastServerError.code, capability: lastServerError.capability)
                    issue = desktopIssue
                    if DesktopControlPersistencePolicy.Context.revokesControlIntent(desktopIssue) {
                        clearControlIntent(reason: "server_close_\(lastServerError.code)")
                    }
                    invalidateTransport()
                    state = .idle
                    return
                }
                if case HostError.rePairingRequired = error {
                    clearControlIntent(reason: "repairing_required")
                    issue = DesktopIssue(code: "UNAUTHORIZED")
                    invalidateTransport()
                    state = .idle
                    return
                }
                if case HostError.forbidden(let capability) = error {
                    let desktopIssue = DesktopIssue(code: "FORBIDDEN", capability: capability)
                    issue = desktopIssue
                    if DesktopControlPersistencePolicy.Context.revokesControlIntent(desktopIssue) {
                        clearControlIntent(reason: "forbidden_\(capability)")
                    }
                    invalidateTransport()
                    state = .idle
                    return
                }
                if case HostError.ipc(_, let code) = error {
                    let desktopIssue = DesktopIssue(code: code)
                    issue = desktopIssue
                    if DesktopControlPersistencePolicy.Context.revokesControlIntent(desktopIssue) {
                        clearControlIntent(reason: "ipc_\(code)")
                    }
                    invalidateTransport()
                    state = .idle
                    return
                }
                invalidateTransport()
                state = .reconnecting
                guard isVisible, !backgrounded else { return }
                attempt += 1
                try? await Task.sleep(for: .seconds(min(8, 1 << min(attempt - 1, 3))))
            }
        }
    }

    private func connect(epoch: Int) async throws {
        lastServerError = nil
        streamFeatures = []
        guard let http else { throw HostError.unexpected("Desktop transport is not configured") }
        let metadata = try await http.desktopInfo()
        guard generation == epoch, !Task.isCancelled, isVisible, !backgrounded else { throw CancellationError() }
        // A JPEG fallback is sticky for this socket's lifetime: reconnect must
        // not re-request h264 just because the old cached info still lists it.
        // Only a fresh info that newly advertises h264 clears the flag.
        let advertisedBefore = info?.supportedCodecs.contains(DesktopCodec.h264.rawValue) ?? false
        let advertisesNow = metadata.supportedCodecs.contains(DesktopCodec.h264.rawValue)
        let hevcBefore = info?.supportedCodecs.contains(DesktopCodec.hevc.rawValue) ?? false
        let hevcNow = metadata.supportedCodecs.contains(DesktopCodec.hevc.rawValue)
        info = metadata
        if h264Disabled && advertisesNow && !advertisedBefore {
            h264Disabled = false
        }
        if hevcDisabled && hevcNow && !hevcBefore {
            hevcDisabled = false
        }
        displays = metadata.displays
        controlEnabled = metadata.controlEnabled
        if !metadata.supported { throw HostError.ipc("", "SCREEN_UNSUPPORTED") }
        if !metadata.viewEnabled { throw HostError.ipc("", "DESKTOP_DISABLED") }
        if !metadata.permissions.screenRecording { throw HostError.ipc("", "SCREEN_PERMISSION_REQUIRED") }
        if !displays.contains(where: { $0.id == selectedDisplay }) {
            selectedDisplay = displays.first(where: \.isPrimary)?.id ?? displays.first?.id
        }
        guard let display = selectedDisplay else { throw HostError.ipc("", "DISPLAY_NOT_FOUND") }
        // The info already carries the host's state as of this probe.
        hostState = metadata.hostState
        if !metadata.controlEnabled || !metadata.permissions.accessibility || metadata.hostState?.blocksFrames == true {
            clearControlIntent(reason: "host_info_disallowed")
        }
        // QUIC first on channel 0x05. An access denial from the server is
        // rethrown; only a transport-level failure falls back to the socket.
        if let quic, quic.isReady {
            do {
                try await connectOverQuic(quic, http: http, display: display, epoch: epoch)
                return
            } catch let error as HostError {
                disposeQuicChannel()
                throw error
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                HostLog.session.info("Desktop QUIC stream unavailable (\(error.localizedDescription, privacy: .public)); falling back to WebSocket")
                disposeQuicChannel()
            }
        }
        var components = URLComponents(url: http.origin, resolvingAgainstBaseURL: false)
        components?.scheme = http.origin.scheme == "https" ? "wss" : "ws"
        components?.path = "/remote/desktop/stream"
        components?.query = nil
        components?.fragment = nil
        guard let url = components?.url else { throw HostError.unexpected("Invalid desktop WebSocket URL") }
        var request = URLRequest(url: url, timeoutInterval: HostTunnelSession.handshakeSeconds)
        request.assumesHTTP3Capable = false
        request.setValue(http.credentials.originString, forHTTPHeaderField: "Origin")
        let gate = HostWebSocketOpenGate { [weak self] in
            Task { @MainActor in
                guard let self, self.generation == epoch else { return }
                self.publishRevocation()
            }
        }
        let session = HostTunnelSession.make(delegate: gate)
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 64 * 1024 * 1024
        self.gate = gate
        self.urlSession = session
        self.socket = socket
        socket.resume()
        try await gate.waitForOpen()
        guard generation == epoch else { throw CancellationError() }
        let id = UUID().uuidString
        try await write(["id": id, "type": "authenticate", "payload": ["token": http.credentials.bearer ?? ""]], to: socket)
        let response = try await Self.authenticationResponse(from: socket)
        guard generation == epoch else { throw CancellationError() }
        guard case .string(let text) = response,
              let data = text.data(using: .utf8),
              let object = try? WireJSON.object(from: data) else {
            throw HostError.network(String(localized: "Desktop connection interrupted."))
        }
        if let code = object["code"] as? String {
            try throwFailure(code: code, capability: object["capability"] as? String)
        }
        guard object["id"] as? String == id, object["success"] as? Bool == true else {
            throw HostError.network(String(localized: "Desktop connection interrupted."))
        }
        let activeDisplay = selectedDisplay ?? display
        configureFrames(display: activeDisplay, newStream: true)
        await frameConfiguration?.value
        guard generation == epoch else { throw CancellationError() }
        authenticated = true
        // Opt in to the v1 capability contract (if the host advertises it)
        // right after authentication and before the first `start`. The answer
        // is consumed on the receive loop; nothing here waits on it, so the
        // WebSocket path never blocks before its receive loop is running.
        beginNegotiation(epoch: epoch)
        guard generation == epoch else { throw CancellationError() }
        // Startup joins the same ordered queue as subsequent display switches and inputs.
        // h264Disabled stays sticky across reconnects (see connect()).
        startStream(display: activeDisplay)
        // A hide that raced connect/auth lands here: re-apply the intent so a
        // negotiated host is told visible:false and never left streaming into a
        // closed gate. A still-pending handshake is completed by completeNegotiation.
        applyVisibilityToHost()
        startHeartbeat(socket: socket, epoch: epoch)
        startStats(epoch: epoch)
        issue = nil
    }

    /// Open one `se-wire/1` desktop stream (channel 0x05), authenticate, and
    /// stream control/keyframe JSON plus binary frames over it. Desktop video
    /// chunks and pointer moves additionally use QUIC datagrams.
    private func connectOverQuic(_ transport: SeQuicTransport, http: HostHTTP, display: String, epoch: Int) async throws {
        let stream = try await transport.openChannel(.desktop)
        guard generation == epoch else { throw CancellationError() }
        quicStream = stream
        isOnQuic = true
        directChannelPin = Self.isPinnedDirectCarrier(descriptor: transport.descriptor, candidate: transport.candidateKind)
            ? transport.descriptor.normalizedPin : nil
        // New host desktop stream => sequence numbers restart at 0.
        transport.resetDesktopFrameSequencing()
        subscribeDatagrams(transport)
        let id = UUID().uuidString
        let auth: [String: Any] = [
            "id": id,
            "type": "authenticate",
            "payload": ["token": http.credentials.bearer ?? ""]
        ]
        try await stream.sendText(jsonText(auth))
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while true {
            let remaining = ContinuousClock.now.duration(to: deadline)
            guard remaining > .zero else {
                throw HostError.network(String(localized: "Desktop connection interrupted."))
            }
            guard let frame = try await stream.receiveFrame(timeout: remaining) else { continue }
            guard frame.type == .text, let object = SeWireJSON.object(from: frame.payload) else { continue }
            if let code = object["code"] as? String {
                try throwFailure(code: code, capability: object["capability"] as? String)
            }
            if object["id"] as? String == id, object["success"] as? Bool == true { break }
        }
        guard generation == epoch else { throw CancellationError() }
        configureFrames(display: display, newStream: true)
        await frameConfiguration?.value
        guard generation == epoch else { throw CancellationError() }
        authenticated = true
        beginNegotiation(epoch: epoch)
        startStream(display: display)
        applyVisibilityToHost()
        startStats(epoch: epoch)
        quicReceiveTask = Task { [weak self] in
            guard let self else { return }
            try await self.quicReceiveLoop(stream: stream, epoch: epoch)
        }
        issue = nil
    }

    /// Sends the one-shot `desktop_capabilities` handshake (RV-004 contract) and
    /// arms its timeout; the answer is parsed on the control stream
    /// (`handleControlJSON`) and completes the negotiation there. A legacy host
    /// (`info` without `desktopCapsVersion`) sends nothing. A host that does not
    /// answer within `negotiationTimeout`, answers with an error or echoes a
    /// foreign `requestId` leaves `capabilities` nil for this connection: the
    /// stream proceeds exactly as before and no gated message is ever sent.
    /// The host re-emits `meta` with the agreed features when a stream already
    /// exists, so `start` may precede the answer.
    private func beginNegotiation(epoch: Int) {
        negotiationTask?.cancel()
        negotiationTask = nil
        guard let info, let message = negotiation.begin(info: info, offering: .offering(datagramsAvailable: isOnQuic)) else {
            return
        }
        enqueue(message)
        let timeout = DesktopCapabilities.negotiationTimeout
        negotiationTask = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard let self, !Task.isCancelled, self.generation == epoch else { return }
            self.negotiationTask = nil
            self.negotiation.timeout()
            if case .refused(let code) = self.negotiation.phase {
                HostLog.session.info("desktop capabilities not agreed stable_code=\(code ?? "NONE", privacy: .public)")
            }
        }
    }

    /// Called from the receive path when the matching `ok` arrived: publishes
    /// the agreed set, cancels the timeout and, for an owner that is hidden
    /// right now, tells the host to stop sending frames from the first moment
    /// the capability is known to exist.
    private func completeNegotiation(_ agreed: DesktopCapabilities.Model) {
        negotiationTask?.cancel()
        negotiationTask = nil
        capabilities = agreed
        HostLog.session.info("desktop capabilities agreed cursor=\(agreed.reliableCursor) hostState=\(agreed.hostState) visibilityPause=\(agreed.visibilityPause) dictation=\(agreed.dictation)")
        // The hide may have landed before the answer: now that the capability is
        // known, tell the host. (A visible owner needs nothing here: startStream
        // already requested the first keyframe.)
        if !isVisible, agreed.visibilityPause {
            enqueue(DesktopCapabilities.visibilityMessage(visible: false))
        }
    }

    private func quicReceiveLoop(stream: SeQuicChannelStream, epoch: Int) async throws {
        while !Task.isCancelled, generation == epoch, self.quicStream === stream {
            let frame: SeWireFrame
            do {
                guard let next = try await stream.receiveFrame(timeout: .seconds(3600)) else { continue }
                frame = next
            } catch {
                throw HostError.network(String(localized: "Desktop connection interrupted."))
            }
            guard self.quicStream === stream, generation == epoch else { return }
            switch frame.type {
            case .binary:
                if frame.payload.count > 0 {
                    onFrameWireBytes?(frame.payload.count)
                }
                // Sample at transport receive (RV-005): the worker's coalescing
                // queue may drop this frame before it is ever decoded.
                frameWorker.recordArrival(frame.payload, atMs: Self.nowMs())
                frameWorker.submit(frame.payload, generation: frameGeneration)
            case .text:
                try await handleControlJSON(frame.payload, epoch: epoch)
            case .ping:
                do { try await stream.sendFrame(.pong, payload: frame.payload) }
                catch { throw HostError.network(String(localized: "Desktop connection interrupted.")) }
            case .pong:
                continue
            case .close:
                let object = SeWireJSON.object(from: frame.payload)
                let code = object?["code"] as? String ?? "CLOSED"
                if code == "DEVICE_REVOKED" {
                    publishRevocation()
                    return
                }
                throw HostError.ipc(object?["message"] as? String ?? "", code)
            }
        }
    }

    /// Reassembled datagram frames (kind 0x10) go through the same decode
    /// pipeline as streamed binary frames. T14/T15 media datagrams ride the
    /// same carrier through a separate observer so the reassembler never sees
    /// them; the cursor is sequenced here and published on the main actor.
    private func subscribeDatagrams(_ transport: SeQuicTransport) {
        if let datagramObserver {
            transport.removeObserver(datagramObserver)
        }
        datagramObserver = transport.observeDatagramFrames { [weak self] data in
            // Timestamp here, not on MainActor: a hop can queue behind a frame.
            self?.frameWorker.recordArrival(data, atMs: Self.nowMs())
            Task { @MainActor in
                guard let self, self.isOnQuic, self.authenticated else { return }
                if data.count > 0 { self.onFrameWireBytes?(data.count) }
                self.frameWorker.submit(data, generation: self.frameGeneration)
            }
        }
        if let mediaObserver {
            transport.removeObserver(mediaObserver)
        }
        mediaObserver = transport.observeMediaDatagrams { [weak self] media in
            guard let self else { return }
            switch media {
            case .cursor(let packet):
                // Sequencing happens on the transport queue: only the first
                // sample of a new epoch or a newer seq survives the hop.
                guard let sample = self.cursorTracker.accept(packet, expectedEpoch: self.cursorEpochValue()) else { return }
                Task { @MainActor [weak self] in
                    guard let self, self.capabilities?.separateCursor == true, self.isVisible else { return }
                    self.cursorDatagram = sample
                }
            case .audio(let packet):
                self.audioRelay.send(packet)
            }
        }
    }

    /// Lock-free read of the epoch for the transport-queue cursor filter.
    nonisolated private func cursorEpochValue() -> UInt32 {
        cursorEpochBox.load()
    }

    /// Drop the QUIC channel but leave the socket path (and lifecycle) intact.
    private func disposeQuicChannel() {
        quicReceiveTask?.cancel()
        quicReceiveTask = nil
        quicStream?.close()
        quicStream = nil
        isOnQuic = false
        directChannelPin = nil
        if let datagramObserver {
            quic?.removeObserver(datagramObserver)
            self.datagramObserver = nil
        }
        if let mediaObserver {
            quic?.removeObserver(mediaObserver)
            self.mediaObserver = nil
        }
        audioRelay.set(nil)
        cursorTracker.reset()
        cursorDatagram = nil
        cursorStateUpdatedAt = nil
        cursorEpoch = 0
        audioState = nil
        audioEpoch = nil
        virtualDisplayState = nil
    }

    private func jsonText(_ object: [String: Any]) throws -> String {
        let data = try WireJSON.data(from: object)
        guard let text = String(data: data, encoding: .utf8) else {
            throw HostError.network(String(localized: "Desktop connection interrupted."))
        }
        return text
    }

    /// Sends `start` plus the first keyframe request. Codec fields only appear
    /// when the host advertises the codec and this device supports its hardware
    /// decoder; otherwise the payload stays byte-for-byte the legacy JPEG request.
    /// `features` is declared only after a `meta` proved the host parses it: the
    /// host before v0.15.98 rejects unknown `start` keys and never starts a stream
    /// that carries them, so the very first `start` must stay legacy-shaped.
    private func startStream(display: String) {
        let codecs = info?.supportedCodecs ?? ["jpeg"]
        let hevc = !hevcDisabled && !h264Disabled
            && codecs.contains(DesktopCodec.hevc.rawValue)
            && DesktopH264Decoder.isHardwareDecodeSupported(for: .hevc)
        let h264 = !h264Disabled
            && codecs.contains(DesktopCodec.h264.rawValue)
            && DesktopH264Decoder.isHardwareDecodeSupported(for: .h264)
        activeCodec = hevc ? .hevc : (h264 ? .h264 : .jpeg)
        // Declare features only to a host that understands the field: one
        // whose info advertises `streamFeatures` (so the first stream already
        // negotiates) or whose meta echoed features. Older hosts reject unknown
        // `start` keys, so they keep the frozen request.
        let declaresFeatures = !streamFeatures.isEmpty || !(info?.streamFeatures ?? []).isEmpty
        enqueue(DesktopStartRequest.message(display: display, codecs: codecs,
                                            h264Available: h264, hevcAvailable: hevc,
                                            maxWidth: qualityPreset.maxWidth, quality: qualityPreset.quality,
                                            preset: qualityPreset, declaresFeatures: declaresFeatures))
        enqueue(["type": "keyframe"])
    }

    /// A codec exhausted its three decode strikes: disable that tier and
    /// restart the stream so `startStream` renegotiates one codec lower
    /// (hevc -> h264 -> jpeg) without surfacing an error.
    private func restartWithFallback(from codec: DesktopCodec) {
        guard authenticated, state != .revoked, let display = selectedDisplay else { return }
        switch codec {
        case .hevc:
            hevcDisabled = true
        case .h264:
            h264Disabled = true
            hevcDisabled = true
        case .jpeg:
            return
        }
        // Same connection, new encoder session: sequence and host `ts` restart
        // and the old long-term references are gone (RV-005, RV-010).
        frameWorker.clearLTRAcks()
        startStream(display: display)
    }

    /// Monotonic milliseconds, the clock every transport receive site stamps
    /// arrivals with. Same base as the worker's jitter accounting.
    nonisolated static func nowMs() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }

    /// Wire form of a decoder repair request. `recover` is only ever produced
    /// when `meta.features` contained `ltr`.
    nonisolated static func recoveryMessage(_ request: DesktopRecoveryBackoff.Request) -> [String: Any] {
        switch request {
        case .recover(let fromSeq): return ["type": "recover", "fromSeq": fromSeq]
        case .keyframe: return ["type": "keyframe"]
        }
    }

    /// 500 ms closed-loop ABR report: ackedSeq, lost/received counts and jitter
    /// over the control channel. `ltrAcks` and the delay fields only go to a
    /// host that advertised them in `meta.features`; older hosts answer
    /// INVALID_REQUEST, which the error handler tolerates without touching
    /// the stream.
    private func startStats(epoch: Int) {
        statsTask?.cancel()
        statsTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard let self, self.generation == epoch, self.authenticated,
                      self.selectedDisplay != nil, self.state != .revoked else { return }
                // A hidden tab has nothing to report and must not drive the
                // host's ABR while it is not watching (RV-004).
                guard self.isVisible else { continue }
                // Real transport RTT (smoothed control ping). Reporting 0 made
                // the host ABR treat every loss-free window as "clean" and keep
                // raising bitrate while hundreds of ms of queueing built up.
                let snapshot = self.frameWorker.takeStatsWindow(rttMs: max(0, self.rttProvider?() ?? 0))
                self.latestStats = snapshot
                self.enqueue(DesktopReceiveStatsBox.payload(snapshot, features: self.streamFeatures))
            }
        }
    }

    private func startHeartbeat(socket: URLSessionWebSocketTask, epoch: Int) {
        heartbeatTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(20))
                    guard let self, self.generation == epoch else { return }
                    try await withThrowingTaskGroup(of: Void.self) { group in
                        group.addTask {
                            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                                socket.sendPing { error in
                                    if let error { continuation.resume(throwing: error) }
                                    else { continuation.resume() }
                                }
                            }
                        }
                        group.addTask {
                            try await Task.sleep(for: .seconds(10))
                            socket.cancel(with: .goingAway, reason: nil)
                            throw URLError(.timedOut)
                        }
                        defer { group.cancelAll() }
                        try await group.next()
                    }
                } catch {
                    if !Task.isCancelled { socket.cancel(with: .goingAway, reason: nil) }
                    return
                }
            }
        }
    }

    private static func authenticationResponse(from socket: URLSessionWebSocketTask) async throws -> URLSessionWebSocketTask.Message {
        try await withThrowingTaskGroup(of: URLSessionWebSocketTask.Message.self) { group in
            group.addTask { try await socket.receive() }
            group.addTask {
                try await Task.sleep(for: .seconds(10))
                socket.cancel(with: .goingAway, reason: nil)
                throw HostError.network(String(localized: "Desktop connection interrupted."))
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
    }

    private func receive(_ message: URLSessionWebSocketTask.Message, epoch: Int) async throws {
        // Timestamp at the receive site, before the configuration await below
        // can park this frame behind a display switch (RV-005).
        let arrivalMs = Self.nowMs()
        await frameConfiguration?.value
        guard generation == epoch, authenticated else { return }
        switch message {
        case .data(let data):
            if data.count > 0 { onFrameWireBytes?(data.count) }
            // Feed after the fence: a meta that just reset the estimator must
            // not receive a sample from a frame of the previous stream.
            frameWorker.recordArrival(data, atMs: arrivalMs)
            frameWorker.submit(data, generation: frameGeneration)
        case .string(let text):
            guard let data = text.data(using: .utf8) else { return }
            try await handleControlJSON(data, epoch: epoch)
        @unknown default: break
        }
    }

    /// Control frames shared by the WebSocket and QUIC paths: `meta`,
    /// `control_state` and `error` are identical JSON either way.
    private func handleControlJSON(_ data: Data, epoch: Int) async throws {
        guard let object = try? WireJSON.object(from: data) else { return }
        // Capability answers belong to the handshake, not to the stream: consume
        // them first so an `INVALID_REQUEST` for the optional handshake never
        // surfaces as a stream error, and a stray `ok` after a decision is inert.
        // Session-ending errors (revocation, access failures) still fall through
        // to the shared error handling below.
        let type = object["type"] as? String
        if negotiation.isPending, type == "desktop_capabilities_ok" || (type == "error" && !Self.isSessionEndingError(object)) {
            if let agreed = negotiation.receive(object) {
                completeNegotiation(agreed)
                return
            }
            if type == "desktop_capabilities_ok" { return }
            // An error while pending is the host's refusal of the handshake only.
            HostLog.session.info("desktop capabilities refused stable_code=\(object["code"] as? String ?? "UNKNOWN", privacy: .public)")
            return
        }
        switch type {
        case "desktop_capabilities_ok":
            return
        case "desktop_action_result":
            if let result = DesktopCapabilities.actionResult(from: object) {
                clipboardRequest?.receive(result)
                lastActionResult = result
                if !result.ok {
                    HostLog.session.info("desktop action \(result.action ?? "?", privacy: .public) refused stable_code=\(result.code ?? "UNKNOWN", privacy: .public)")
                }
            }
        case "host_state":
            // Only a host that agreed to `host_state` sends these; the state is
            // revisioned so an out-of-order event can never move it backwards.
            guard capabilities?.hostState == true,
                  let next = DesktopCapabilities.hostState(from: object) else { return }
            if let current = hostState, current.revision > next.revision { return }
            hostState = next
            if next.blocksFrames {
                // The desktop is locked/asleep: no input can be applied and no
                // frame will arrive. Clear persisted intent and release what this device holds.
                clearControlIntent(reason: "host_blocks_frames")
                releaseHeldInput()
            }
        case "path_stats":
            guard capabilities?.pathStats == true,
                  let sample = DesktopCapabilities.pathStats(from: object) else { return }
            pathStats = sample
        case "cursor_state":
            guard capabilities?.reliableCursor == true,
                  let sample = DesktopCapabilities.cursorState(from: object) else { return }
            // Per epoch, only newer sequences may move the pointer.
            if let current = cursorState, current.epoch == sample.epoch, current.seq >= sample.seq { return }
            cursorState = sample
            cursorStateUpdatedAt = Self.nowMs() / 1000
        case "audio_state":
            // Only a host that agreed to Opus audio sends this. `enabled == false`
            // (with a stable `code` on refusal) silences playback and clears the
            // queue through the epoch the playback path keys on.
            guard capabilities?.audio == true,
                  let next = DesktopCapabilities.audioState(from: object) else { return }
            audioState = next
            audioEpoch = next.isDecodable ? next.epoch : nil
        case "virtual_display_state":
            guard capabilities?.virtualDisplayModes.isEmpty == false,
                  let next = DesktopCapabilities.virtualDisplayState(from: object) else { return }
            virtualDisplayState = next
        case "meta":
            if let list = object["displays"], let bytes = try? JSONSerialization.data(withJSONObject: list),
               let parsed = try? JSONDecoder().decode([DesktopDisplay].self, from: bytes) { displays = parsed }
            // Old hosts omit codec; their stream is always JPEG.
            let metaCodec = DesktopCodec(wire: object["codec"] as? String)
            cursorHidden = object["cursorHidden"] as? Bool ?? false
            // Every cursor source is keyed on the epoch the host binds to this
            // stream; a new display/stream restarts it, so stale samples drop.
            if let epoch = (object["cursorEpoch"] as? NSNumber)?.uint32Value {
                cursorEpoch = epoch
                cursorEpochBox.store(epoch)
                cursorTracker.reset()
                cursorDatagram = nil
            }
            if metaCodec != activeCodec {
                activeCodec = metaCodec
                // The host fell back to JPEG: stop probing both video codecs.
                if metaCodec == .jpeg {
                    h264Disabled = true
                    hevcDisabled = true
                }
            }
            // The only place features are learned: the host's intersection with
            // what this phone declared. A reconnect starts from none. Set them
            // before the acknowledge hop so the new stream's first packets
            // already see them (RV-105).
            let features = DesktopStreamFeature.set(wire: object["features"])
            streamFeatures = features
            frameWorker.setRecoveryAllowed(features.contains(.ltr))
            if let display = object["display"] as? String {
                await frameWorker.acknowledge(display, generation: frameGeneration)
            }
            if features.contains(.ltr) {
                HostLog.session.info("desktop host features=\(features.map(\.rawValue).sorted().joined(separator: ","), privacy: .public)")
            }
        case "control_state":
            controlEnabled = object["enabled"] as? Bool ?? false
            if !controlEnabled { clearControlIntent(reason: "host_control_disabled") }
        case "clipboard_sync":
            // Host -> phone text. The pasteboard write is deduplicated so an
            // echo of what this device just pushed never overwrites a newer copy.
            if controlActive, let text = object["text"] as? String {
                _ = applyHostClipboard(text)
            }
        case "error":
            let code = object["code"] as? String ?? "CAPTURE_FAILED"
            let capability = object["capability"] as? String
            if code == "DEVICE_REVOKED" {
                lastServerError = (code, capability)
                publishRevocation(); return
            }
            if let failure = HostError.accessFailure(code: code, capability: capability), let http {
                failure.publishAccessFailure(origin: http.origin)
            }
            // Older hosts reject `reconfigure` / `clipboard_*` as INVALID_REQUEST.
            // That only means the optional feature is unavailable; the stream
            // and control session must survive it.
            if code == "INVALID_REQUEST", capability != "screen.control" { return }
            // Recorded only for errors that end the session, so a tolerated
            // INVALID_REQUEST cannot later surface as the close reason (RV-007).
            lastServerError = (code, capability)
            let desktopIssue = DesktopIssue(code: code, capability: capability)
            issue = desktopIssue
            if code == "CONTROL_DISABLED" {
                controlEnabled = false
            }
            if DesktopControlPersistencePolicy.Context.revokesControlIntent(desktopIssue) || capability == "screen.control" {
                clearControlIntent(reason: "server_error_\(code)")
            } else {
                suspendControl()
            }
            if !["CONTROL_DISABLED", "INPUT_PERMISSION_REQUIRED"].contains(code), capability != "screen.control" {
                state = .idle
            }
        default: break
        }
    }

    private func throwFailure(code: String, capability: String?) throws {
        if let failure = HostError.accessFailure(code: code, capability: capability) {
            if let http { failure.publishAccessFailure(origin: http.origin) }
            throw failure
        }
        throw HostError.ipc("", code)
    }

    /// Error codes that end the session regardless of what was in flight. A
    /// pending capability handshake must never swallow one of these.
    nonisolated static func isSessionEndingError(_ object: [String: Any]) -> Bool {
        guard let code = object["code"] as? String else { return false }
        return code == "DEVICE_REVOKED" || HostError.accessFailure(code: code, capability: object["capability"] as? String) != nil
            || code == "UNAUTHORIZED"
    }

    private func publishRevocation() {
        let origin = http?.origin
        revoke()
        if let origin { HostError.deviceRevoked.publishAccessFailure(origin: origin) }
    }

    private func enqueue(_ object: [String: Any], onlyOn requiredStream: SeQuicChannelStream? = nil) {
        guard authenticated else { return }
        // Serialize writes so pointer -> button and modifier down -> key -> up retain their order.
        guard let data = try? WireJSON.data(from: object), let text = String(data: data, encoding: .utf8) else { return }
        let previous = sendTask
        let epoch = generation
        sendTask = Task { [weak self] in
            await previous?.value
            guard !Task.isCancelled, let self, self.generation == epoch else { return }
            if let requiredStream {
                guard self.isVisible, self.canSendUnlock, self.quicStream === requiredStream else { return }
            }
            if self.isOnQuic {
                guard let stream = self.quicStream else { return }
                do { try await stream.sendText(text) }
                catch { self.disposeQuicChannel() }
                return
            }
            guard let socket = self.socket else { return }
            do { try await socket.send(.string(text)) }
            catch { socket.cancel(with: .goingAway, reason: nil) }
        }
    }

    private func write(_ object: [String: Any], to socket: URLSessionWebSocketTask) async throws {
        let data = try WireJSON.data(from: object)
        guard let text = String(data: data, encoding: .utf8) else { return }
        try await socket.send(.string(text))
    }
}
