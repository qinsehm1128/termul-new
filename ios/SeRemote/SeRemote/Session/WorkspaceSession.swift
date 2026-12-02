import Foundation
import Network
import Observation
import UIKit

enum KeyboardGuard {
    @MainActor
    static func resign() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    static func overlapHeight(from notification: Notification) -> CGFloat {
        guard let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else {
            return 0
        }
        let window = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow)
        guard let window else { return frame.height }
        let end = window.convert(frame, from: nil)
        return max(0, window.bounds.maxY - end.minY)
    }
}

enum SessionPhase: Equatable {
    case idle
    case connecting
    case connected
    case revoked
    case failed(String)
}

enum WorkspaceKind: Equatable {
    case home
    case conversation
    case project
}

@MainActor
@Observable
final class WorkspaceSession {
    let origin: URL
    let credentials: HostCredentials
    let http: HostHTTP
    let acp = AcpSocket()
    let terminalSocket = TerminalSocket()
    let desktopSocket = DesktopSocket()
    let chat = ChatStore()
    let conversations = ConversationStore()
    let projects = ProjectStore()
    let files = FileStore()
    let terminals = TerminalStore()
    let git = GitStore()
    let scheduledTasks = ScheduledTaskStore()
    let quickTerminals = QuickTerminalStore()
    let search = SearchStore()
    let liveAgents = LiveAgentSessionStore()
    let telemetry = ConnectionTelemetry()

    var workspace: WorkspaceKind = .home
    var phase: SessionPhase = .idle
    /// The handshake completed at least once in this session's life. Once
    /// true, a foreground/transport recovery keeps the mounted shell visible:
    /// the live terminal/chat canvas is never blanked behind a full-screen
    /// "Connecting…" spinner for a link that already worked.
    private(set) var hasEstablishedConnection = false
    /// True while `start()` is re-running its handshakes to recover an
    /// already-established session (transport blip, foreground return). The
    /// UI keeps `phase == .connected` presentation during this window.
    private(set) var isRecovering = false
    /// Monotonic counter incremented every time `start()` reaches `.connected`.
    /// Mounted shell surfaces observe this to re-sync hubs, open workbenches,
    /// and pending terminal resumes after an offline/reconnect round-trip.
    private(set) var connectionEpoch = 0
    /// The last open failed in a way a retry cannot fix: the saved origin no
    /// longer reaches the host, or the host refuses this device's credential.
    /// The caller offers a pairing scan instead of another retry.
    private(set) var needsRePairing = false
    /// Software keyboard is covering the terminal surface. Chrome hides while typing.
    var terminalKeyboardVisible = false
    var terminalBlurToken: UInt64 = 0
    /// The workbench surface is the visible page. Keyboard ownership reads this;
    /// PTY geometry is owned by park/resume, so a hidden surface never claims it.
    var terminalSurfaceVisible = false
    private(set) var isBackgrounded = false
    /// Whether the host serves the remote desktop. `nil` until probed: unknown
    /// hides nothing, `false` hides every desktop entry.
    private(set) var desktopSupported: Bool?
    /// Pending composer drafts keyed by terminal id. The draft survives a
    /// panel that is not mounted, replacing the one-shot notification route.
    @ObservationIgnored private var agentDrafts: [String: String] = [:]
    private var isStarting = false
    /// Watches the phone's path (Wi-Fi ↔ cellular ↔ VPN). A changed route can
    /// silently strand both WebSockets, so the session re-validates them instead
    /// of waiting for the next user request to fail.
    private var pathMonitor: NWPathMonitor?
    private var pathRefreshTask: Task<Void, Never>?
    private var lastPathWasSatisfied: Bool?
    /// Host-backed running state (live terminals + live agent processes) is
    /// polled: the host does not push a terminal-started event to the phone.
    private var runningRefreshTask: Task<Void, Never>?
    private var quicUpgradeTask: Task<Void, Never>?
    private var bootstrapRefreshTask: Task<Void, Never>?
    private var startEpoch = 0
    private let notificationSettings: AppSettings?
    /// Stable host id for notification payloads; `nil` on hosts that predate it.
    private let hostID: String?
    @ObservationIgnored nonisolated(unsafe) private var revocationObserver: NSObjectProtocol?

    init(accessURL: URL, bearer: String? = nil, settings: AppSettings? = nil, hostID: String? = nil) {
        credentials = HostCredentials(accessURL: accessURL, bearer: bearer)
        origin = credentials.origin
        http = HostHTTP(origin: origin, credentials: credentials)
        notificationSettings = settings
        self.hostID = hostID
        chat.attach(socket: acp)
        chat.onHostConversationsChanged = { [weak self] in
            guard let self else { return }
            Task { await self.conversations.refresh() }
        }
        wireBackgroundNotifications()
        conversations.attach(http: http)
        projects.attach(http: http, socket: acp)
        liveAgents.attach(http: http)
        files.attach(http: http)
        git.attach(http: http)
        scheduledTasks.attach(http: http)
        quickTerminals.attach(http: http)
        search.attach(http: http)
        terminals.attach(socket: terminalSocket, origin: origin, credentials: credentials)
        desktopSocket.configure(http: http)
        terminalSocket.onRTT = { [weak self] duration in
            self?.telemetry.recordRTT(duration)
        }
        terminalSocket.onInboundSample = { [weak self] bytes in
            self?.telemetry.recordTerminalFrame(bytes: bytes)
        }
        desktopSocket.onFrameRendered = { [weak self] codec in
            self?.telemetry.recordDesktopFrame(codec: codec)
        }
        desktopSocket.onStreamStopped = { [weak self] in
            self?.telemetry.resetDesktopStream()
        }
        let originString = origin.absoluteString
        revocationObserver = NotificationCenter.default.addObserver(
            forName: .hostDeviceRevoked, object: nil, queue: .main
        ) { [weak self] notification in
            guard notification.object as? String == originString else { return }
            MainActor.assumeIsolated { self?.markDeviceRevoked() }
        }
    }

    deinit {
        if let revocationObserver { NotificationCenter.default.removeObserver(revocationObserver) }
    }

    /// Revoke transports without changing workspace selection, PTYs, mounted
    /// terminal state or the existing geometry lease.
    func markDeviceRevoked() {
        guard phase != .revoked else { return }
        phase = .revoked
        needsRePairing = false
        acp.revoke()
        terminalSocket.revoke()
        desktopSocket.revoke()
        stop()
    }

    /// Fire local notifications for host events that land while backgrounded,
    /// gated on the settings toggle. Mirrors the browser client's remote
    /// notification behavior.
    private func wireBackgroundNotifications() {
        chat.onTurnSettled = { [weak self] in
            guard let self else { return }
            notifyIfBackgrounded(
                title: conversations.active?.displayTitle ?? String(localized: "Agent"),
                body: String(localized: "The agent finished its turn.")
            )
        }
        chat.onAttentionNeeded = { [weak self] title, body in
            self?.notifyIfBackgrounded(title: title, body: body)
        }
        terminals.onTerminalExit = { [weak self] terminalId in
            guard let self else { return }
            let name = terminals.terminals.first(where: { $0.id == terminalId })?.title
                ?? String(localized: "Terminal")
            notifyIfBackgrounded(
                title: name,
                body: String(localized: "The terminal exited."),
                terminalID: terminalId
            )
        }
    }

    private func notifyIfBackgrounded(title: String, body: String, terminalID: String? = nil) {
        guard isBackgrounded, notificationSettings?.notificationsEnabled == true else { return }
        Task {
            await SeNotifications.post(title: title, body: body, hostID: hostID, terminalID: terminalID)
        }
    }

    func start() async {
        guard phase != .revoked, !isStarting else { return }
        startEpoch += 1
        let epoch = startEpoch
        isStarting = true
        // Recovery of a currently live `.connected` session keeps the mounted
        // shell on screen; initial open or explicit retry from `.failed` shows
        // `.connecting` until the host actually answers, while still keeping
        // `hasEstablishedConnection` so full workspace restoration runs on success.
        let recovering = hasEstablishedConnection && phase == .connected
        isRecovering = recovering
        defer {
            if startEpoch == epoch {
                isStarting = false
                if isRecovering { isRecovering = false }
            }
        }
        if !recovering {
            phase = .connecting
        } else {
            telemetry.recordReconnect()
        }
        telemetry.setTransport(.connecting)
        let connectStarted = ContinuousClock.now
        needsRePairing = false
        // Start path monitoring immediately so even if the initial handshake
        // lands on `.failed` while Wi-Fi/tunnel is still coming up, the next
        // satisfied path change automatically retries without stranding the user.
        startPathMonitor()
        HostLog.session.info("Host connect started")
        do {
            await HostNetwork.waitUntilReady(timeoutSeconds: 4)
            try Task.checkCancellation()
            guard startEpoch == epoch else { return }

            // Parallelize health probe and QUIC transport discovery so cold
            // connects save a full round-trip on high-latency Tailscale/cellular links.
            let probeStarted = ContinuousClock.now
            let descriptorOrigin = origin
            let descriptorCredentials = credentials
            async let healthProbe: Void = http.probeHealth()
            async let descriptorFetch: SeWireTransportDescriptor? = HostTransportClient().fetch(
                origin: descriptorOrigin,
                credentials: descriptorCredentials,
                timeout: 2.5
            )
            try await healthProbe
            telemetry.recordRTT(probeStarted.duration(to: .now))
            let prefetchedDescriptor = await descriptorFetch
            try Task.checkCancellation()
            guard startEpoch == epoch else { return }

            // Fast foreground QUIC race (1.2 s): wins immediately on LAN while
            // never stalling "Connecting to host…" on slower links. If QUIC is
            // still handshaking, continue in the background and bind seamlessly.
            await establishQuicIfAvailable(
                prefetchedDescriptor: prefetchedDescriptor,
                fastTimeout: .milliseconds(1200),
                epoch: epoch
            )
            guard startEpoch == epoch else { return }

            // Open ACP and Terminal channels concurrently instead of serially.
            async let agentConnect: Void = connectAgent()
            async let terminalsConnect: Void = ensureTerminalsConnected()
            try await agentConnect
            await terminalsConnect
            guard startEpoch == epoch else { return }

            conversations.errorMessage = nil
            projects.errorMessage = nil
            files.errorMessage = nil
            chat.errorMessage = nil
            terminals.errorMessage = nil

            let wasEstablished = hasEstablishedConnection
            hasEstablishedConnection = true
            phase = .connected
            telemetry.recordConnectDuration(connectStarted.duration(to: .now))
            refreshTransportTelemetry()
            startRunningRefresh()
            connectionEpoch &+= 1
            HostLog.session.info("Host connect succeeded")

            // Populate secondary catalogs and post-connect recovery asynchronously
            // so the workspace opens right away instead of blocking on the spinner.
            bootstrapRefreshTask?.cancel()
            bootstrapRefreshTask = Task { @MainActor [weak self] in
                guard let self, self.startEpoch == epoch else { return }
                async let conversationsRefresh: Void = self.conversations.refresh()
                async let projectsRefresh: Void = self.projects.refresh()
                async let liveAgentsRefresh: Void = self.liveAgents.refresh()
                async let desktopRefresh: Void = self.refreshDesktopSupport()
                _ = await (conversationsRefresh, projectsRefresh, liveAgentsRefresh, desktopRefresh)
                guard !Task.isCancelled, self.startEpoch == epoch else { return }
                if wasEstablished {
                    await self.restoreWorkspaceAfterReconnect()
                } else {
                    await self.terminals.recoverAfterReconnect()
                }
            }
        } catch is CancellationError {
            HostLog.session.info("Host connect cancelled")
        } catch {
            guard startEpoch == epoch, !Task.isCancelled else { return }
            if case HostError.deviceRevoked = error {
                markDeviceRevoked()
                return
            }
            if case HostError.forbidden = error {
                // The global capability notice explains the failed operation;
                // other scopes and the mounted workspace remain usable.
                hasEstablishedConnection = true
                phase = .connected
                refreshTransportTelemetry()
                startRunningRefresh()
                await refreshDesktopSupport()
                return
            }
            HostLog.session.error("Host connect failed after restart-safe retries")
            telemetry.setTransport(.offline)
            // The origin is the classifier's evidence: a timeout on a private
            // LAN address means the host moved, not that the Mac is slow.
            needsRePairing = PairingRecovery.needsRePairing(error, origin: origin)
            phase = .failed(error.localizedDescription)
        }
    }

    private func connectAgent() async throws {
        var lastError: Error?
        for attempt in 0 ..< 3 {
            do {
                try await acp.connect(origin: origin, credentials: credentials)
                return
            } catch {
                if case HostError.deviceRevoked = error { throw error }
                if case HostError.forbidden = error { throw error }
                guard phase != .revoked else { throw HostError.deviceRevoked }
                lastError = error
                acp.stop()
                if attempt < 2 {
                    try await Task.sleep(for: .milliseconds(600 * (1 << attempt)))
                }
            }
        }
        throw lastError ?? HostError.network(String(localized: "The phone could not open the host WebSocket."))
    }

    /// Discover the host's `se-wire/1` descriptor and race a short foreground
    /// QUIC connect. If QUIC finishes within `fastTimeout` it binds immediately;
    /// otherwise the caller proceeds over HTTP/WS while the in-flight QUIC
    /// handshake continues in the background up to its full 5 s deadline and
    /// upgrades seamlessly if it succeeds.
    private func establishQuicIfAvailable(
        prefetchedDescriptor: SeWireTransportDescriptor? = nil,
        fastTimeout: Duration = .milliseconds(1200),
        epoch: Int
    ) async {
        if let existing = http.quicTransport, existing.isReady {
            refreshTransportTelemetry()
            return
        }
        quicUpgradeTask?.cancel()
        quicUpgradeTask = nil
        let descriptor: SeWireTransportDescriptor?
        if let prefetchedDescriptor {
            descriptor = prefetchedDescriptor
        } else {
            descriptor = await HostTransportClient().fetch(origin: origin, credentials: credentials, timeout: 2.5)
        }
        guard let descriptor, descriptor.isUsable else {
            HostLog.session.info("Host advertises no usable QUIC transport; using HTTP/WS")
            return
        }
        let transport = SeQuicTransport(descriptor: descriptor, origin: origin, credentials: credentials)
        transport.setPingRTTHandler { [weak self] rtt in
            Task { @MainActor in
                self?.telemetry.recordRTT(rtt)
            }
        }
        let connectHandle = Task<Bool, Never> {
            do {
                try await transport.connect()
                return true
            } catch {
                HostLog.session.error("QUIC connect failed before fallback: \(String(describing: error), privacy: .public)")
                return false
            }
        }
        let fastOutcome: Bool? = await withTaskGroup(of: Bool?.self) { group in
            group.addTask { await connectHandle.value }
            group.addTask {
                try? await Task.sleep(for: fastTimeout)
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
        if let connected = fastOutcome {
            if connected, phase != .revoked, startEpoch == epoch {
                bindReadyQuicTransport(transport)
            } else {
                transport.cancel()
            }
            return
        }
        // Still handshaking at `fastTimeout`: let the caller enter the workspace
        // on HTTP/WS now and complete QUIC upgrade quietly in the background.
        HostLog.session.info("QUIC handshake still in flight after fast window; continuing on HTTP/WS while upgrading in background")
        quicUpgradeTask = Task { @MainActor [weak self] in
            let settled = await withTaskGroup(of: Bool.self) { group in
                group.addTask { await connectHandle.value }
                group.addTask {
                    try? await Task.sleep(for: .seconds(4))
                    return false
                }
                let winner = await group.next() ?? false
                group.cancelAll()
                return winner
            }
            guard let self, settled, !Task.isCancelled, self.phase != .revoked, self.startEpoch == epoch else {
                connectHandle.cancel()
                transport.cancel()
                return
            }
            self.bindReadyQuicTransport(transport)
        }
    }

    private func bindReadyQuicTransport(_ transport: SeQuicTransport) {
        if let stale = http.quicTransport, stale !== transport {
            stale.cancel()
        }
        http.bindQuic(transport)
        acp.attachQuic(transport)
        terminalSocket.attachQuic(transport)
        desktopSocket.attachQuic(transport)
        refreshTransportTelemetry()
        HostLog.session.info("QUIC transport attached to http/acp/terminal/desktop")
    }

    private func refreshTransportTelemetry() {
        if http.quicTransport?.isReady == true || terminalSocket.usingQuic {
            telemetry.setTransport(.quic)
        } else if phase == .connected {
            telemetry.setTransport(.webSocket)
        } else {
            telemetry.setTransport(.offline)
        }
    }

    /// Terminals connect through the (possibly QUIC-backed) terminal channel.
    private func ensureTerminalsConnected() async {
        do {
            try await terminals.ensureConnected()
        } catch {
            terminals.errorMessage = error.localizedDescription
        }
    }

    func retry() async {
        // Preserve `hasEstablishedConnection` and `pathMonitor` across retry so
        // the mounted shell tree (open terminal, conversation, tab state)
        // recovers in place instead of resetting to a cold session.
        tearDownTransports(showConnectingIfFailed: true)
        await start()
    }

    private func tearDownTransports(showConnectingIfFailed: Bool) {
        startEpoch += 1
        isStarting = false
        isRecovering = false
        if showConnectingIfFailed, case .failed = phase {
            phase = .connecting
        }
        pathRefreshTask?.cancel()
        pathRefreshTask = nil
        runningRefreshTask?.cancel()
        runningRefreshTask = nil
        quicUpgradeTask?.cancel()
        quicUpgradeTask = nil
        bootstrapRefreshTask?.cancel()
        bootstrapRefreshTask = nil
        acp.stop()
        terminalSocket.stop()
        desktopSocket.close()
        telemetry.setTransport(.offline)
    }

    /// Re-bind the active ACP conversation and refresh scoped terminals on a
    /// freshly reconnected transport pair so streaming, permissions, and PTY
    /// watches resume seamlessly.
    private func restoreWorkspaceAfterReconnect() async {
        await terminals.recoverAfterReconnect()
        switch workspace {
        case .conversation:
            if let active = conversations.active {
                let refreshed = conversations.conversations.first(where: { $0.id == active.id }) ?? active
                conversations.select(refreshed)
                let binding = await conversations.binding(for: refreshed)
                await chat.bindConversation(refreshed, binding: binding)
            }
            await refreshActiveTerminals()
        case .project:
            if let active = projects.active,
               let refreshed = projects.projects.first(where: { $0.id == active.id }) {
                await projects.select(refreshed)
            }
            await refreshActiveTerminals()
        case .home:
            break
        }
    }

    func stop() {
        startEpoch += 1
        isStarting = false
        // Teardown is the one place the recovery promise ends: an explicit
        // disconnect (or the session being replaced) must not keep a stale
        // shell mounted behind a claimed "connected" phase.
        hasEstablishedConnection = false
        isRecovering = false
        pathRefreshTask?.cancel()
        pathRefreshTask = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        lastPathWasSatisfied = nil
        runningRefreshTask?.cancel()
        runningRefreshTask = nil
        quicUpgradeTask?.cancel()
        quicUpgradeTask = nil
        bootstrapRefreshTask?.cancel()
        bootstrapRefreshTask = nil
        acp.stop()
        terminalSocket.stop()
        desktopSocket.close()
        telemetry.setTransport(.offline)
        // Full teardown: release the shared transport and every channel.
        // (`retry()` keeps it bound so the reconnect can reuse a live QUIC.)
        http.quicTransport?.cancel()
        http.bindQuic(nil)
        acp.attachQuic(nil)
        terminalSocket.attachQuic(nil)
        desktopSocket.attachQuic(nil)
    }

    /// Poll the same 15 s cadence as the desktop agent tracker. The first tick
    /// is skipped because `start()` already refreshed both stores.
    private func startRunningRefresh() {
        runningRefreshTask?.cancel()
        runningRefreshTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard let self, !Task.isCancelled else { return }
                guard self.phase == .connected, !self.isBackgrounded else { continue }
                await self.refreshRunningState()
            }
        }
    }

    private func refreshRunningState() async {
        await projects.refresh()
        await liveAgents.refresh()
    }

    /// Re-probe on connect and on foreground so a host upgrade or downgrade is
    /// picked up without reopening the workspace. Failure keeps the last answer.
    func refreshDesktopSupport() async {
        guard phase == .connected else { return }
        guard let info = try? await http.desktopInfo() else { return }
        desktopSupported = info.supported
    }

    func handleScene(isBackground: Bool) {
        isBackgrounded = isBackground
        guard phase != .revoked else { return }
        acp.handleLifecycle(isBackground: isBackground)
        desktopSocket.handleLifecycle(isBackground: isBackground)
        if !isBackground {
            // Everything the foreground return needs happens AFTER the
            // transports are proven alive (or rebuilt): scheduling a refit or
            // a catalog refresh at t=0 races the still-suspended socket and
            // pushes set_display_mode/list at a connection that has not
            // re-watched yet — the raw "Unauthorized" answer. The settle
            // delay lets iOS finish resuming the sockets first.
            scheduleTransportRefresh(reason: "foreground", settleMilliseconds: 150)
        }
    }

    // MARK: - Transport freshness

    /// One monitor per live session. The first callback describes the current
    /// path, so it only records the baseline; later callbacks are real changes
    /// (Wi-Fi ↔ cellular, VPN up/down) that can strand both WebSockets.
    private func startPathMonitor() {
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor in
                self?.handlePathUpdate(satisfied: satisfied)
            }
        }
        monitor.start(queue: DispatchQueue(label: "\(HostLog.subsystem).session.path"))
        pathMonitor = monitor
    }

    private func handlePathUpdate(satisfied: Bool) {
        let wasSatisfied = lastPathWasSatisfied
        lastPathWasSatisfied = satisfied
        guard satisfied else {
            HostLog.session.info("Network path unavailable")
            return
        }
        // The initial callback is the baseline, not a change.
        guard wasSatisfied != nil else { return }
        // Stale HTTP/1.1 Keep-Alive sockets outlive a path change and hang the
        // next request for the full timeout. Flush the pool before we retry.
        HostURLSession.resetPool(reason: "path_change")
        HostLog.session.info("Network path changed")
        scheduleTransportRefresh(reason: "path-change")
    }

    /// Coalesce foreground and path notifications into one revalidation after
    /// the route has settled. The foreground path uses a shorter settle: the
    /// sockets were merely suspended, not lost.
    private func scheduleTransportRefresh(reason: String, settleMilliseconds: Int = 350) {
        guard !isBackgrounded else { return }
        switch phase {
        case .connected, .failed:
            break
        case .idle, .connecting, .revoked:
            return
        }
        pathRefreshTask?.cancel()
        pathRefreshTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(settleMilliseconds))
            guard let self, !Task.isCancelled else { return }
            await self.revalidateTransports(reason: reason)
        }
    }

    /// Rebuild transports that outlived the previous network path, and retry a
    /// link that is already offline. `phase` only becomes `.failed` inside
    /// `start()`, after its retry budget is spent.
    private func revalidateTransports(reason: String) async {
        guard phase != .revoked, !isBackgrounded else { return }
        switch phase {
        case .failed:
            HostLog.session.info("Retrying host link after \(reason, privacy: .public)")
            await start()
            if phase == .connected {
                await convergeAfterTransportRecovery()
            }
        case .connected:
            let acpLiveness = await acp.probeLiveness()
            let terminalRecentlyActive = terminalSocket.isRecentlyActive(within: .seconds(15))
            let terminalLiveness: TransportLiveness = terminalRecentlyActive
                ? .alive
                : await terminalSocket.probeLiveness()
            guard acpLiveness.isDead else {
                if acpLiveness == .unknown {
                    HostLog.session.info("ACP liveness inconclusive after \(reason, privacy: .public)")
                }
                // Only rebuild on `.unknown` when the socket has been idle (no
                // recent inbound traffic); a socket that just authenticated or
                // received bytes is healthy even if a tunnel buffered a Ping.
                let terminalNeedsRebuild = !terminalRecentlyActive && (
                    terminalLiveness.isDead
                    || (terminalLiveness == .unknown && !terminalSocket.isRecentlyActive(within: .seconds(15)))
                )
                if terminalNeedsRebuild {
                    HostLog.session.info("Terminal transport \(String(describing: terminalLiveness), privacy: .public) after \(reason, privacy: .public); rebuilding terminal socket")
                    await rebuildTerminalTransport()
                }
                await convergeAfterTransportRecovery()
                return
            }
            HostLog.session.info("Stale host transport after \(reason, privacy: .public); reconnecting link")
            await start()
            if phase == .connected {
                await convergeAfterTransportRecovery()
            }
        case .idle, .connecting:
            // The in-flight start owns the retry budget.
            break
        case .revoked:
            break
        }
    }

    /// Post-recovery convergence: cached grid can match while the host PTY
    /// changed in the background, and running state may have moved while
    /// polling was parked. Runs only after the transports are verified alive
    /// or freshly rebuilt, never speculatively at foreground t=0.
    private func convergeAfterTransportRecovery() async {
        guard phase == .connected else { return }
        terminals.scheduleRefit(force: true)
        await refreshRunningState()
        await refreshDesktopSupport()
    }

    /// Rebuild the terminal WebSocket before a user-visible request if the
    /// socket outlived its network path. A ping is only sent while the socket
    /// still claims to be connected; a known-down socket reconnects at once.
    /// This keeps one stale-path failure from surfacing as a failed open.
    func ensureTerminalTransport() async {
        guard phase == .connected else { return }
        if !terminalSocket.isConnected {
            await rebuildTerminalTransport()
            return
        }
        // A socket that just authenticated or received frames within 10 s is
        // proven live: skip the Ping round-trip so bootstrap/open never stalls
        // or tears down a freshly connected socket over a proxy/tunnel.
        if terminalSocket.isRecentlyActive(within: .seconds(10)) {
            return
        }
        let liveness = await terminalSocket.probeLiveness()
        if liveness.isDead || (liveness == .unknown && !terminalSocket.isRecentlyActive(within: .seconds(25))) {
            await rebuildTerminalTransport()
        }
    }

    private func rebuildTerminalTransport() async {
        // A handshake already in flight IS the rebuild. Stopping it failed the
        // write or open awaiting it with "Disconnected from the host." and left
        // the terminal offline until the next user action.
        if terminalSocket.isConnecting {
            HostLog.session.info("Terminal transport already reconnecting; joining handshake")
        } else {
            HostLog.session.info("Terminal transport stale; reconnecting")
            terminalSocket.stop()
        }
        do {
            try await terminals.ensureConnected()
            // The rebuilt socket is a new connection with an empty
            // server-side authorization map: re-watch the workbench PTY and
            // re-attach standalone viewers so the next user action is not
            // answered with UNAUTHORIZED ("Un…").
            await terminals.recoverAfterReconnect()
        } catch {
            HostLog.session.error("Terminal transport reconnect failed")
            terminals.errorMessage = error.localizedDescription
        }
    }

    /// Same freshness check for the agent socket. A failed reconnect leaves the
    /// last chat state alone instead of claiming the whole link is down.
    func ensureAgentTransport() async {
        guard phase == .connected else { return }
        guard await acp.probeLiveness().isDead else { return }
        HostLog.session.info("Agent transport stale; reconnecting")
        do {
            try await connectAgent()
        } catch {
            HostLog.session.error("Agent transport reconnect failed")
        }
    }

    func selectConversation(_ conversation: HostConversation) async {
        projects.clearSelection()
        workspace = .conversation
        await ensureAgentTransport()
        _ = await conversations.open(conversation)
        let opened = conversations.active ?? conversation
        let binding = await conversations.binding(for: opened)
        await chat.bindConversation(opened, binding: binding)
        await refreshActiveTerminals()
        await files.openRoot(opened.workspaceCwd)
    }

    func selectProject(_ project: HostProject) async {
        conversations.clearSelection()
        workspace = .project
        await ensureAgentTransport()
        await projects.select(project)
        await refreshActiveTerminals()
        if let path = project.path {
            await files.openRoot(path)
        }
    }

    func leaveWorkspace() {
        dismissTerminalKeyboard()
        terminals.geometryActive = false
        let terminalId = terminals.activeId
        Task { await terminals.releaseDisplayMode(for: terminalId) }
        terminals.displayMode = .phone
        workspace = .home
        conversations.clearSelection()
        projects.clearSelection()
        terminals.terminals = []
        terminals.activeId = nil
        chat.leave()
    }

    /// Watch an existing host shell. Presentation belongs to the shell, so this
    /// only moves the store's watch; it never ends or respawns the PTY.
    func revealTerminal(_ terminalId: String) async {
        await terminals.open(terminalId)
    }

    func dismissTerminalKeyboard() {
        let wasVisible = terminalKeyboardVisible
        terminalBlurToken &+= 1
        noteTerminalKeyboard(height: 0)
        KeyboardGuard.resign()
        if wasVisible {
            HostLog.session.info("Terminal keyboard dismissed")
        }
    }

    func noteTerminalKeyboard(height: CGFloat) {
        // A keyboard over the chat composer is not the terminal's keyboard:
        // the composer's claim decides whose keyboard this is.
        let coversTerminal = !chat.composerActive && terminalSurfaceVisible
        let visible = coversTerminal && height > 40
        terminalKeyboardVisible = visible
    }

    /// Host folder the open workspace is rooted at: the conversation's
    /// workspace cwd, or the project path. Git, search and Tools scope to it.
    var workspaceRoot: String? {
        switch workspace {
        case .conversation:
            conversations.active?.workspaceCwd
        case .project:
            projects.active?.path
        case .home:
            nil
        }
    }

    // MARK: - Terminal workbench surface (additive)

    /// Release the live viewport lease without ending the PTY or dropping the
    /// mounted canvas. Order is load-bearing: dismiss the keyboard, stop
    /// recording fitted grids, hand the host its desktop size, then reset the
    /// local mode. The visible page is untouched — the shell owns presentation.
    func parkTerminalSurface() async {
        dismissTerminalKeyboard()
        terminals.geometryActive = false
        let terminalId = terminals.activeId
        await terminals.releaseDisplayMode(for: terminalId)
        terminals.displayMode = .phone
    }

    /// Re-assert the phone viewport for the terminal that is already watched.
    /// A forced refit converges even when the grid is unchanged (reconnect,
    /// panel return, host-side resize while parked).
    func resumeTerminalSurface() async {
        guard terminals.activeId != nil else { return }
        terminals.displayMode = .phone
        terminals.geometryActive = true
        terminals.scheduleRefit(force: true)
    }

    /// Project the current terminal belongs to. Quick terminals are standalone
    /// and never have one; the catalog binding travels with the live row.
    var currentTerminalProjectID: String? {
        switch workspace {
        case .conversation:
            conversations.active?.projectId
        case .project:
            projects.active?.id
        case .home:
            nil
        }
    }

    var currentTerminalProjectName: String? {
        switch workspace {
        case .conversation:
            guard let id = conversations.active?.projectId else { return nil }
            return projects.projects.first(where: { $0.id == id })?.name
        case .project:
            return projects.active?.name
        case .home:
            return nil
        }
    }

    /// Directory the active terminal is in, falling back to the workspace root
    /// before the first catalog reply carries a cwd.
    var currentTerminalCwd: String? {
        let terminal = terminals.terminals.first(where: { $0.id == terminals.activeId })
        return terminal?.cwd ?? workspaceRoot
    }

    /// Root for Git, search, scheduled tasks and the file panel: the terminal's
    /// own cwd wins, because that is where the user is actually working.
    var activeToolRoot: String? {
        currentTerminalCwd ?? workspaceRoot
    }

    /// Deliver a staged path to the agent composer. The draft stays queued
    /// until a panel takes it, so a closed panel cannot lose the text.
    func offerAgentDraft(_ text: String, terminalID: String) {
        guard !text.isEmpty else { return }
        agentDrafts[terminalID] = text
    }

    func takeAgentDraft(terminalID: String) -> String? {
        agentDrafts.removeValue(forKey: terminalID)
    }

    /// Spawn a conversation/project-scoped PTY on the host and reveal it.
    func spawnTerminal() async {
        switch workspace {
        case .conversation:
            guard let conversation = conversations.active else { return }
            await terminals.spawn(conversationId: conversation.id, projectId: conversation.projectId)
        case .project:
            guard let project = projects.active else { return }
            await terminals.spawn(conversationId: nil, projectId: project.id)
        case .home:
            return
        }
        if let id = terminals.activeId {
            await revealTerminal(id)
        }
    }

    func refreshActiveTerminals() async {
        switch workspace {
        case .conversation:
            guard let conversation = conversations.active else {
                terminals.terminals = []
                terminals.activeId = nil
                return
            }
            await terminals.refresh(conversationId: conversation.id, projectId: nil)
        case .project:
            guard let project = projects.active else {
                terminals.terminals = []
                terminals.activeId = nil
                return
            }
            await terminals.refresh(conversationId: nil, projectId: project.id)
        case .home:
            terminals.terminals = []
            terminals.activeId = nil
        }
    }
}
