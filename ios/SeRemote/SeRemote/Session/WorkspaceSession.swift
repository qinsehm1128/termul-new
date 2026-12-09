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
    private(set) var origin: URL
    private(set) var credentials: HostCredentials
    let http: HostHTTP
    /// All known reachable endpoints for this host (`LAN > Tailnet > Relay`),
    /// seeded from the saved `RemoteLink` and enriched from `/remote/transport`.
    private(set) var knownEndpoints: [RemoteEndpoint] = []
    /// Active route class (`LAN` / `Tailnet` / `P2P` / `Relay`) driving the
    /// top-bar pill alongside QUIC vs HTTP/WS transport state.
    private(set) var activeRouteKind: ConnectionTelemetry.RouteKind = .unknown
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
    /// Detected listening local dev-server ports on the connected host (P1-1).
    private(set) var worktreePorts: [HostListeningPort] = []
    /// Currently focused terminal id on iPhone so incoming idle transitions for
    /// that terminal do not trigger an unread-done dot.
    @ObservationIgnored var activeSignalTerminalID: String?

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
    /// Whether the host serves remote desktop. `nil` until probed; the tab
    /// remains available even on unsupported hosts.
    private(set) var desktopSupported: Bool?
    private(set) var desktopSupportProbeFailed = false
    @ObservationIgnored private var remoteControlVisible = false

    #if DEBUG
    /// DEBUG-only: lets `DesktopSessionPreviewScreen` mount the session page
    /// without probing a real host. Compiled out of release builds.
    func setPreviewDesktopSupported(_ supported: Bool) {
        desktopSupported = supported
    }
    #endif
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
    /// Interfaces of the last satisfied path. VPN tunnels re-announce the same
    /// path many times a minute; only a real interface change counts.
    private var lastPathSignature: String?
    /// Host-backed running state (live terminals + live agent processes) is
    /// polled: the host does not push a terminal-started event to the phone.
    private var runningRefreshTask: Task<Void, Never>?
    private var quicUpgradeTask: Task<Void, Never>?
    private var hybridPathRaceTask: Task<Void, Never>?
    /// Guards `recoverQuicIfDropped` against overlapping re-establish races.
    private var isRecoveringQuic = false
    /// Last QUIC descriptor this host advertised; reused when a later
    /// `/remote/transport` fetch times out.
    private var lastUsableDescriptor: SeWireTransportDescriptor?
    /// Last origin whose failure should drive `PairingRecovery.needsRePairing`
    /// when a multi-endpoint cold start exhausts every candidate.
    private var lastRaceFailedOrigin: URL?
    @ObservationIgnored private var revocationOrigins: Set<String> = []
    @ObservationIgnored private let onEndpointsLearned: (@MainActor (SeWireTransportDescriptor?, URL?) -> Void)?
    private var bootstrapRefreshTask: Task<Void, Never>?
    // MARK: Phase 3B dual-path racing
    /// Persistent relay transport (`groupRelay`). Always kept warm and
    /// authenticated while the base link is relay so it is a hot standby the
    /// application channels can rebind to in ~1 s without a reconnect.
    private var relayQuicTransport: SeQuicTransport?
    /// Concurrent direct transport (`groupP2P`) raced across LAN -> Tailnet ->
    /// P2P. `nil` while no race is in flight.
    private var directQuicTransport: SeQuicTransport?
    /// Pure state machine driving the race (ladder, promotion, fallback, retry).
    private var dualPath = SeDualPathStateMachine(descriptorCandidates: [])
    /// The descriptor the race was built from (candidates + pin).
    private var dualPathDescriptor: SeWireTransportDescriptor?
    /// Extra candidates pushed by the relay over the control stream.
    private var punchedCandidates: [SeWireTransportCandidate] = []
    /// Symmetric NAT skips the P2P rung immediately.
    private var clientNat = "unknown"
    /// Probe loop on the direct transport (500 ms cadence).
    private var directProbeTask: Task<Void, Never>?
    /// 30 s upgrade retry while on relay.
    private var upgradeRetryTask: Task<Void, Never>?
    /// Direct transport connect/handshake task, for the race in flight.
    private var directConnectTask: Task<Void, Never>?
    /// nonce -> send time for in-flight probes, to derive RTT from the ack.
    private var pathProbeSentAt: [UInt64: ContinuousClock.Instant] = [:]
    private var nextPathProbeNonce: UInt64 = 0
    /// Live path telemetry for the UI badge (relay vs direct kind + RTT).
    private(set) var activePathTelemetry: SePathTelemetry = .relay(rttUs: nil)
    /// Interface change generation; bumps on every NWPathMonitor update so an
    /// in-flight race started on the old interface is abandoned.
    private var interfaceGeneration = 0
    private var startEpoch = 0
    private let notificationSettings: AppSettings?
    /// Stable host id for notification payloads; `nil` on hosts that predate it.
    private let hostID: String?
    @ObservationIgnored nonisolated(unsafe) private var revocationObserver: NSObjectProtocol?

    init(
        accessURL: URL,
        bearer: String? = nil,
        settings: AppSettings? = nil,
        hostID: String? = nil,
        endpoints: [RemoteEndpoint] = [],
        initialDescriptor: SeWireTransportDescriptor? = nil,
        onEndpointsLearned: (@MainActor (SeWireTransportDescriptor?, URL?) -> Void)? = nil
    ) {
        let initialCredentials = HostCredentials(accessURL: accessURL, bearer: bearer)
        let initialOrigin = initialCredentials.origin
        credentials = initialCredentials
        origin = initialOrigin
        http = HostHTTP(origin: initialOrigin, credentials: initialCredentials)
        notificationSettings = settings
        self.hostID = hostID
        self.onEndpointsLearned = onEndpointsLearned
        if let initialDescriptor, initialDescriptor.isUsable {
            lastUsableDescriptor = initialDescriptor
        }
        let primaryEndpoint = RemoteEndpoint(
            kind: RemoteEndpointKind.infer(from: initialOrigin),
            originURL: initialOrigin,
            quicHost: initialDescriptor?.quicHost ?? initialOrigin.host(),
            quicPort: initialDescriptor?.quicPort
        )
        knownEndpoints = RemoteEndpoint.deduplicateAndSort(
            endpoints + (initialDescriptor?.resolvedEndpoints ?? []) + [primaryEndpoint]
        )
        revocationOrigins = Set(knownEndpoints.map { $0.originURL.absoluteString } + [initialOrigin.absoluteString])
        chat.attach(socket: acp)
        chat.onHostConversationsChanged = { [weak self] in
            guard let self else { return }
            Task { await self.conversations.refresh() }
        }
        chat.onAgentHooksState = { [weak self] payload in
            guard let self,
                  let sync = try? JSONDecoder().decode(HostHookStateSyncResponse.self, from: payload) else {
                return
            }
            self.liveAgents.applyHookSync(sync, activeTerminalID: self.activeSignalTerminalID)
        }
        chat.onPermissionApproved = { [weak self] card, optionID in
            guard let self else { return }
            let optionName = optionID.flatMap { id in card.options.first(where: { $0.id == id })?.name }
            let feedback = WorkspaceChatPresentation.acknowledgedPermissionFeedback(
                optionID: optionID,
                optionName: optionName,
                acknowledged: true
            )
            let isExplicitYes = feedback == .approval
            let candidateTerminalID = self.activeSignalTerminalID
                ?? self.terminals.activeId
                ?? self.liveAgents.needsYouHooks.first?.terminalId
            guard let terminalID = candidateTerminalID, !terminalID.isEmpty else { return }
            let sole = self.chat.permissions.isEmpty && self.liveAgents.needsYouHooks.count <= 1
            Task {
                await self.inferPermissionAnswered(
                    terminalID: terminalID,
                    isExplicitYes: isExplicitYes,
                    soleAwaitedPermission: sole
                )
            }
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
        desktopSocket.onFrameWireBytes = { [weak self] bytes in
            self?.telemetry.recordDesktopBytes(bytes)
        }
        desktopSocket.onStreamStopped = { [weak self] in
            self?.telemetry.resetDesktopStream()
        }
        desktopSocket.rttProvider = { [weak self] in
            self?.telemetry.rttMs
        }
        revocationObserver = NotificationCenter.default.addObserver(
            forName: .hostDeviceRevoked, object: nil, queue: .main
        ) { [weak self] notification in
            guard let revokedOrigin = notification.object as? String else { return }
            MainActor.assumeIsolated {
                guard let self, self.revocationOrigins.contains(revokedOrigin) else { return }
                self.markDeviceRevoked()
            }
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

            // Hybrid adaptive cold-start race (`LAN > Tailscale > Public Relay`):
            // concurrently probe every known HTTP/HTTPS endpoint AND (when we
            // already hold a pinned QUIC descriptor) every pinned QUIC target.
            // - A winning QUIC connect bypasses a dead/localhost-only HTTP probe.
            // - When 5G blocks UDP QUIC, HTTP/WS on the winning endpoint takes over.
            lastRaceFailedOrigin = nil
            let candidates = HybridEndpointRacer.orderedCandidates(
                primaryOrigin: origin,
                endpoints: knownEndpoints,
                descriptor: lastUsableDescriptor
            )
            let quicTargets = HybridEndpointRacer.orderedQuicTargets(
                primaryOrigin: origin,
                endpoints: knownEndpoints,
                descriptor: lastUsableDescriptor
            )
            let raceResult = await raceHybridEndpoints(
                candidates: candidates,
                quicTargets: quicTargets,
                descriptor: lastUsableDescriptor
            )
            try Task.checkCancellation()
            guard startEpoch == epoch else { return }

            switch raceResult {
            case .terminalAuth(let authError):
                throw authError
            case .allFailed(let raceError, let failedOrigin):
                lastRaceFailedOrigin = failedOrigin ?? origin
                throw raceError ?? HostError.network(String(localized: "The phone could not reach the host."))
            case .won(let winner):
                let routeKind = Self.routeKind(for: winner.kind, directCandidate: winner.directCandidate)
                applyWinningOrigin(winner.originURL, routeKind: routeKind)
                telemetry.recordRTT(winner.rtt)

                if winner.transport == .quic, let readyQuic = winner.quicHandle {
                    // QUIC won directly (even if HTTP `/health` is unreachable or
                    // slow on 5G / localhost-only tunnel host): bind immediately!
                    readyQuic.setPingRTTHandler { [weak self] rtt in
                        Task { @MainActor in
                            self?.telemetry.recordRTT(rtt)
                        }
                    }
                    bindReadyQuicTransport(readyQuic)
                    scheduleBackgroundDescriptorRefresh(origin: winner.originURL, epoch: epoch)
                } else {
                    // HTTP won (first cold start without cached QUIC, or 5G UDP
                    // blocked). Fetch `/remote/transport` on the winning origin,
                    // merge newly advertised endpoints, and race a fast QUIC
                    // upgrade with transparent HTTP/WS fallback.
                    let prefetchedDescriptor = await HostTransportClient().fetch(
                        origin: winner.originURL,
                        credentials: credentials,
                        timeout: 2.5
                    )
                    try Task.checkCancellation()
                    guard startEpoch == epoch else { return }
                    adoptDiscoveredDescriptor(prefetchedDescriptor, winningOrigin: winner.originURL)
                    await establishQuicIfAvailable(
                        prefetchedDescriptor: prefetchedDescriptor,
                        fastTimeout: .milliseconds(1200),
                        epoch: epoch
                    )
                    guard startEpoch == epoch else { return }
                }
            }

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

            // Populate secondary catalogs and post-connect recovery as independent
            // concurrent child tasks (no all-or-nothing barrier) so a slow catalog
            // endpoint never blocks workspace recovery or worktree port scanning.
            bootstrapRefreshTask?.cancel()
            bootstrapRefreshTask = Task { @MainActor [weak self] in
                guard let self, !Task.isCancelled, self.startEpoch == epoch else { return }
                await self.runBootstrapRefresh(epoch: epoch, wasEstablished: wasEstablished)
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
            // LAN address means the host moved, not that the Mac is slow. When
            // a multi-endpoint race failed across Relay/Tailnet, classify on
            // the fallback origin so a 5G drop never triggers a false rescan.
            needsRePairing = PairingRecovery.needsRePairing(error, origin: lastRaceFailedOrigin ?? origin)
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
        // A timed-out `/remote/transport` (lossy proxy/VPN hop) used to make the
        // phone conclude the host has no QUIC and stay on HTTP/WS. Reuse the
        // last descriptor this host advertised; a stale one only costs a
        // failed handshake, which already falls back to HTTP/WS.
        let usable: SeWireTransportDescriptor?
        if let descriptor, descriptor.isUsable {
            adoptDiscoveredDescriptor(descriptor, winningOrigin: origin)
            usable = descriptor
        } else if let cached = lastUsableDescriptor {
            HostLog.session.info("QUIC descriptor fetch failed; reusing last advertised descriptor")
            usable = cached
        } else {
            usable = nil
        }
        guard let descriptor = usable else {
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
        if let stale = http.quicTransport, stale !== transport, stale !== relayQuicTransport, stale !== directQuicTransport {
            stale.cancel()
        }
        rebindChannels(to: transport)
        // Phase 3B: the FIRST ready transport in relay mode is the persistent
        // `groupRelay`. Keep it as the hot standby and start racing direct
        // candidates alongside it; the application channels stay on the relay
        // until a direct path has proven itself.
        if transport.candidateKind == nil, transport.descriptor.isRelayMode, relayQuicTransport == nil {
            relayQuicTransport = transport
            activePathTelemetry = .relay(rttUs: nil)
            // Relay-side Phase 3B events: relay-pushed punch candidates.
            transport.observeControl { [weak self] event in
                Task { @MainActor in
                    self?.handleRelayControlEvent(event)
                }
            }
            startDualPathRace(descriptor: transport.descriptor)
        }
        refreshTransportTelemetry()
        HostLog.session.info("QUIC transport attached to http/acp/terminal/desktop")
    }

    /// Point every application channel at `transport` WITHOUT closing the
    /// previous one. `TerminalSocket.attachQuic` only swaps the pointer a
    /// future connect uses: a live PTY's QUIC stream is left untouched, so a
    /// rebind never kills or recreates a live PTY. `HostHTTP`, `AcpSocket`
    /// and `DesktopSocket` follow the same pattern.
    private func rebindChannels(to transport: SeQuicTransport) {
        http.bindQuic(transport)
        acp.attachQuic(transport)
        terminalSocket.attachQuic(transport)
        desktopSocket.attachQuic(transport)
    }

    private func refreshTransportTelemetry() {
        let isQuicActive = http.quicTransport?.isReady == true || terminalSocket.usingQuic
        if isQuicActive {
            telemetry.setTransport(.quic)
        } else if phase == .connected {
            telemetry.setTransport(.webSocket)
        } else {
            telemetry.setTransport(.offline)
        }
        // Keep both `activePathTelemetry` and `telemetry.activeRouteKind` in
        // step with the active path (`LAN` / `Tailnet` / `P2P` / `Relay`).
        let resolvedRoute: ConnectionTelemetry.RouteKind
        if let active = http.quicTransport, active === directQuicTransport, active.isReady {
            if case .direct(let kind, let idx, let rtt) = dualPath.activePath {
                let addr = dualPath.candidate(at: idx)?.addr ?? ""
                activePathTelemetry = .direct(kind: kind, addr: addr, rttUs: rtt)
                resolvedRoute = Self.routeKind(forCandidate: kind)
            } else if let candidateKind = active.candidateKind {
                resolvedRoute = Self.routeKind(forCandidate: candidateKind)
            } else {
                resolvedRoute = Self.routeKind(for: RemoteEndpointKind.infer(from: origin), directCandidate: nil)
            }
        } else if let active = http.quicTransport, active.isReady {
            if let candidateKind = active.candidateKind {
                activePathTelemetry = .direct(kind: candidateKind, addr: "", rttUs: nil)
                resolvedRoute = Self.routeKind(forCandidate: candidateKind)
            } else if active === relayQuicTransport || active.descriptor.isRelayMode {
                if case .relay(let rtt) = activePathTelemetry {
                    activePathTelemetry = .relay(rttUs: rtt)
                } else {
                    activePathTelemetry = .relay(rttUs: nil)
                }
                resolvedRoute = .relay
            } else {
                let inferred = RemoteEndpointKind.infer(from: origin)
                resolvedRoute = Self.routeKind(for: inferred, directCandidate: nil)
                if inferred == .relay {
                    activePathTelemetry = .relay(rttUs: activePathTelemetry.rttUs)
                } else {
                    let candKind: SeWireTransportCandidateKind = inferred == .lan ? .lan : .tailnet
                    activePathTelemetry = .direct(kind: candKind, addr: origin.host() ?? "", rttUs: activePathTelemetry.rttUs)
                }
            }
        } else if phase == .connected {
            let inferred = RemoteEndpointKind.infer(from: origin)
            resolvedRoute = activeRouteKind != .unknown
                ? activeRouteKind
                : Self.routeKind(for: inferred, directCandidate: nil)
            if resolvedRoute == .relay {
                activePathTelemetry = .relay(rttUs: nil)
            }
        } else {
            resolvedRoute = .unknown
        }
        activeRouteKind = resolvedRoute
        telemetry.setRoute(resolvedRoute)
    }

    // MARK: - Hybrid multi-endpoint racing helpers

    private static func routeKind(
        for kind: RemoteEndpointKind,
        directCandidate: SeWireTransportCandidate?
    ) -> ConnectionTelemetry.RouteKind {
        if let directCandidate {
            return routeKind(forCandidate: directCandidate.kind)
        }
        switch kind {
        case .lan: return .lan
        case .tailnet: return .tailnet
        case .relay: return .relay
        }
    }

    private static func routeKind(forCandidate kind: SeWireTransportCandidateKind) -> ConnectionTelemetry.RouteKind {
        switch kind {
        case .lan: return .lan
        case .tailnet: return .tailnet
        case .p2p: return .p2p
        case .relay: return .relay
        }
    }

    private var currentEndpointKind: RemoteEndpointKind {
        switch activeRouteKind {
        case .lan: return .lan
        case .tailnet, .p2p: return .tailnet
        case .relay: return .relay
        case .unknown: return RemoteEndpointKind.infer(from: origin)
        }
    }

    /// Switch the session's active origin and update every store + future
    /// socket reconnect target WITHOUT killing live PTY streams.
    private func applyWinningOrigin(_ newOrigin: URL, routeKind: ConnectionTelemetry.RouteKind) {
        let normalized = RemoteEndpoint.normalizedOrigin(newOrigin)
        activeRouteKind = routeKind
        telemetry.setRoute(routeKind)
        revocationOrigins.insert(normalized.absoluteString)
        let endpointKind: RemoteEndpointKind = switch routeKind {
        case .lan: .lan
        case .tailnet, .p2p: .tailnet
        case .relay: .relay
        case .unknown: RemoteEndpointKind.infer(from: normalized)
        }
        knownEndpoints = RemoteEndpoint.deduplicateAndSort(
            knownEndpoints + [RemoteEndpoint(kind: endpointKind, originURL: normalized)]
        )
        guard normalized != origin else { return }
        HostLog.session.info("Switching active origin to \(routeKind.displayName, privacy: .public) (\(normalized.host() ?? "", privacy: .public))")
        origin = normalized
        credentials = HostCredentials(accessURL: normalized, bearer: credentials.bearer)
        http.bindOrigin(normalized)
        terminals.attach(socket: terminalSocket, origin: normalized, credentials: credentials)
        onEndpointsLearned?(nil, normalized)
    }

    /// Merge newly discovered descriptor candidates and hybrid endpoints into
    /// session memory and notify `ConnectionStore` to persist them.
    private func adoptDiscoveredDescriptor(
        _ descriptor: SeWireTransportDescriptor?,
        winningOrigin: URL?
    ) {
        if let descriptor, descriptor.isUsable {
            // Merge direct candidates so a LAN probe never erases saved relay
            // or tailnet candidates under the same SPKI pin.
            let mergedDescriptor: SeWireTransportDescriptor
            if let existing = lastUsableDescriptor,
               existing.normalizedPin == descriptor.normalizedPin {
                let freshKinds = Set(descriptor.candidates.map(\.kind))
                let retained = existing.candidates.filter { !freshKinds.contains($0.kind) && $0.isUsable }
                let mergedEndpoints = RemoteEndpoint.merge(
                    existing: existing.resolvedEndpoints + knownEndpoints,
                    fresh: descriptor.resolvedEndpoints
                )
                mergedDescriptor = SeWireTransportDescriptor(
                    quicPort: descriptor.quicPort,
                    quicHost: descriptor.quicHost ?? existing.quicHost,
                    spkiSha256: descriptor.spkiSha256,
                    alpn: descriptor.alpn,
                    mode: descriptor.mode,
                    datagrams: descriptor.datagrams,
                    candidates: descriptor.candidates + retained,
                    endpoints: mergedEndpoints,
                    httpOrigins: mergedEndpoints.map { $0.originURL.absoluteString }
                )
            } else {
                mergedDescriptor = descriptor
            }
            lastUsableDescriptor = mergedDescriptor
            let freshEndpoints = mergedDescriptor.resolvedEndpoints
            if !freshEndpoints.isEmpty {
                knownEndpoints = RemoteEndpoint.merge(existing: knownEndpoints, fresh: freshEndpoints)
                for endpoint in knownEndpoints {
                    revocationOrigins.insert(endpoint.originURL.absoluteString)
                }
            }
            onEndpointsLearned?(mergedDescriptor, winningOrigin)
        } else if let winningOrigin {
            onEndpointsLearned?(nil, winningOrigin)
        }
    }

    /// Background descriptor refresh after a QUIC-direct cold-start win so newly
    /// added LAN/Tailnet/Relay endpoints still get persisted without delaying UI.
    private func scheduleBackgroundDescriptorRefresh(origin targetOrigin: URL, epoch: Int) {
        let currentCredentials = credentials
        Task { @MainActor [weak self] in
            let fetched = await HostTransportClient().fetch(
                origin: targetOrigin,
                credentials: currentCredentials,
                timeout: 3.0
            )
            guard let self, !Task.isCancelled, self.startEpoch == epoch else { return }
            self.adoptDiscoveredDescriptor(fetched, winningOrigin: targetOrigin)
        }
    }

    /// Run a concurrent `LAN > Tailscale > Public Relay` race across HTTP `/health`
    /// and (when `descriptor` is pinned) QUIC connect targets.
    private func raceHybridEndpoints(
        candidates: [HybridEndpointRacer.Candidate],
        quicTargets: [HybridEndpointRacer.QuicTarget],
        descriptor: SeWireTransportDescriptor?,
        tuning: HybridEndpointRacer.Tuning = .default
    ) async -> HybridEndpointRacer.RaceResult<SeQuicTransport> {
        let bearer = credentials.bearer
        let singleEndpointLegacyMode = candidates.count == 1 && quicTargets.isEmpty
        let legacyMaxAttempts = LinkOpenRetry.maxAttempts
        let quicProbeClosure: (@Sendable (HybridEndpointRacer.QuicTarget) async -> HybridEndpointRacer.ProbeOutcome<SeQuicTransport>)?
        if let pinnedDescriptor = descriptor {
            // Pre-build Sendable HostCredentials per target on MainActor so
            // `probeQuicTarget` stays completely off-main.
            let targetCredentials: [URL: HostCredentials] = Dictionary(
                quicTargets.map { ($0.originURL, HostCredentials(accessURL: $0.originURL, bearer: bearer)) },
                uniquingKeysWith: { first, _ in first }
            )
            let fallbackCredentials = credentials
            quicProbeClosure = { @Sendable target in
                let creds = targetCredentials[target.originURL] ?? fallbackCredentials
                return await Self.probeQuicTarget(
                    target: target,
                    descriptor: pinnedDescriptor,
                    credentials: creds
                )
            }
        } else {
            quicProbeClosure = nil
        }
        return await HybridEndpointRacer.race(
            candidates: candidates,
            quicTargets: quicTargets,
            tuning: tuning,
            httpProbe: { @Sendable candidate in
                await Self.probeEndpointHealth(
                    candidate: candidate,
                    bearer: bearer,
                    timeout: tuning.httpTimeout(for: candidate.kind),
                    retryBudget: singleEndpointLegacyMode ? .seconds(7) : nil,
                    maxAttempts: singleEndpointLegacyMode ? legacyMaxAttempts : 2
                )
            },
            quicProbe: quicProbeClosure,
            onDiscardQuic: { @Sendable unused in
                unused.cancel()
            }
        )
    }

    /// Probe one HTTP/HTTPS endpoint's `/health` route with its own `Origin`
    /// header so multi-endpoint hosts validate Origin cleanly.
    private nonisolated static func probeEndpointHealth(
        candidate: HybridEndpointRacer.Candidate,
        bearer: String?,
        timeout: TimeInterval,
        retryBudget: Duration?,
        maxAttempts: Int
    ) async -> HybridEndpointRacer.ProbeOutcome<SeQuicTransport> {
        let started = ContinuousClock.now
        let clock = ContinuousClock()
        let deadline = retryBudget.map { clock.now.advanced(by: $0) }
        var lastError: (any Error)?

        for attempt in 0 ..< max(1, maxAttempts) {
            if Task.isCancelled {
                return .unreachable(CancellationError())
            }
            let effectiveTimeout: TimeInterval
            if let deadline {
                let remaining = clock.now.duration(to: deadline)
                let remSec = TimeInterval(remaining.components.seconds) + TimeInterval(remaining.components.attoseconds) / 1e18
                if remSec <= 0.1, lastError != nil { break }
                effectiveTimeout = max(0.5, min(timeout, remSec))
            } else {
                effectiveTimeout = max(0.5, timeout)
            }

            var request = URLRequest(
                url: candidate.originURL.appendingPathComponent("health"),
                timeoutInterval: effectiveTimeout
            )
            request.httpMethod = "GET"
            request.assumesHTTP3Capable = false
            if let bearer, !bearer.isEmpty {
                request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
            }
            request.setValue(candidate.originURL.originString, forHTTPHeaderField: "Origin")

            do {
                let (data, response) = try await HostURLSession.data(for: request)
                guard let http = response as? HTTPURLResponse else {
                    lastError = HostError.network("Unexpected response from \(candidate.originURL.host() ?? "host")")
                    continue
                }
                if http.statusCode == 401 || http.statusCode == 403,
                   let failure = HostHTTP.responseError(statusCode: http.statusCode, data: data) {
                    let failureOrigin = candidate.originURL
                    await MainActor.run { failure.publishAccessFailure(origin: failureOrigin) }
                    if case .deviceRevoked = failure {
                        return .terminalAuth(failure)
                    }
                    if case .rePairingRequired = failure {
                        return .terminalAuth(failure)
                    }
                    return .unreachable(failure)
                }
                let text = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if (200 ..< 300).contains(http.statusCode), text == "OK" || text.hasPrefix("OK") {
                    return .reachable(rtt: started.duration(to: .now), quicHandle: nil)
                }
                lastError = HostError.network("HTTP \(http.statusCode)")
            } catch is CancellationError {
                return .unreachable(CancellationError())
            } catch {
                lastError = error
                // Retry once on transient `-1004` / connection-lost stale sockets
                // after a short settle pause; fail fast on non-transient errors.
                guard attempt + 1 < maxAttempts,
                      let urlError = error as? URLError,
                      urlError.code == .cannotConnectToHost || urlError.code == .networkConnectionLost || urlError.code == .timedOut else {
                    break
                }
                let delay: Duration
                if retryBudget != nil {
                    delay = attempt == 0 ? .milliseconds(300) : .milliseconds(700)
                } else {
                    delay = .milliseconds(250)
                }
                if let deadline, clock.now.advanced(by: delay) >= deadline { break }
                try? await Task.sleep(for: delay)
            }
        }
        return .unreachable(lastError ?? HostError.network("Endpoint unreachable"))
    }

    /// Probe one pinned QUIC target concurrently during cold-start or path-change
    /// hybrid racing. A direct-candidate pin mismatch is treated as unreachable
    /// (not terminal) so a relay-SPKI descriptor cleanly falls back to relay.
    private nonisolated static func probeQuicTarget(
        target: HybridEndpointRacer.QuicTarget,
        descriptor: SeWireTransportDescriptor,
        credentials: HostCredentials
    ) async -> HybridEndpointRacer.ProbeOutcome<SeQuicTransport> {
        let started = ContinuousClock.now
        let transport: SeQuicTransport
        if let direct = target.directCandidate {
            transport = SeQuicTransport(
                descriptor: descriptor,
                origin: target.originURL,
                credentials: credentials,
                candidate: direct
            )
        } else {
            transport = SeQuicTransport(
                descriptor: descriptor,
                origin: target.originURL,
                credentials: credentials
            )
        }
        do {
            try await transport.connect()
            if Task.isCancelled {
                transport.cancel()
                return .unreachable(CancellationError())
            }
            return .reachable(rtt: started.duration(to: .now), quicHandle: transport)
        } catch let error as SeQuicTransport.TransportError {
            transport.cancel()
            if case .closed(let code, _) = error, code == "DEVICE_REVOKED" {
                return .terminalAuth(HostError.deviceRevoked)
            }
            return .unreachable(error)
        } catch {
            transport.cancel()
            return .unreachable(error)
        }
    }

    /// Re-race all known endpoints after a `Wi-Fi <-> 5G` path change while
    /// connected:
    /// - Walking from 5G onto Wi-Fi promotes `Relay -> LAN` (or `Tailnet`)
    ///   without dropping live PTYs.
    /// - Walking from Wi-Fi onto 5G demotes `LAN -> Tailnet` or `Relay` (QUIC
    ///   or HTTP/WS fallback) seamlessly.
    private func reRaceEndpointsAfterPathChange() async {
        guard phase == .connected, !isBackgrounded else { return }
        let candidates = HybridEndpointRacer.orderedCandidates(
            primaryOrigin: origin,
            endpoints: knownEndpoints,
            descriptor: lastUsableDescriptor
        )
        let quicTargets = HybridEndpointRacer.orderedQuicTargets(
            primaryOrigin: origin,
            endpoints: knownEndpoints,
            descriptor: lastUsableDescriptor
        )
        guard candidates.count > 1 || quicTargets.count > 1 else { return }
        let previousOrigin = origin
        let previousKind = currentEndpointKind
        let previousWasQuic = http.isQuicReady

        let result = await raceHybridEndpoints(
            candidates: candidates,
            quicTargets: quicTargets,
            descriptor: lastUsableDescriptor
        )
        guard !Task.isCancelled, phase == .connected, !isBackgrounded else { return }
        switch result {
        case .terminalAuth(let error):
            if case HostError.deviceRevoked = error {
                markDeviceRevoked()
            }
        case .allFailed:
            break
        case .won(let winner):
            let routeKind = Self.routeKind(for: winner.kind, directCandidate: winner.directCandidate)
            let isPromotion = HybridEndpointRacer.shouldPromote(
                current: previousKind,
                currentIsQuic: previousWasQuic,
                to: winner.kind,
                candidateIsQuic: winner.transport == .quic
            )
            let currentOriginStillMatches = winner.originURL == previousOrigin
            if isPromotion || !currentOriginStillMatches {
                HostLog.session.info("Path-change hybrid race selected \(routeKind.displayName, privacy: .public) via \(winner.transport.rawValue, privacy: .public)")
                applyWinningOrigin(winner.originURL, routeKind: routeKind)
                telemetry.recordRTT(winner.rtt)
                if winner.transport == .quic, let readyQuic = winner.quicHandle {
                    readyQuic.setPingRTTHandler { [weak self] rtt in
                        Task { @MainActor in
                            self?.telemetry.recordRTT(rtt)
                        }
                    }
                    bindReadyQuicTransport(readyQuic)
                } else {
                    // HTTP/WS won on a different endpoint (e.g. walked onto 5G
                    // where UDP 8443 is blocked): drop stale dead QUIC and
                    // refresh sockets onto the new origin if needed.
                    if let staleQuic = http.quicTransport, !staleQuic.isReady {
                        staleQuic.cancel()
                        http.bindQuic(nil)
                        acp.attachQuic(nil)
                        terminalSocket.attachQuic(nil)
                        desktopSocket.attachQuic(nil)
                    }
                    await establishQuicIfAvailable(fastTimeout: .milliseconds(900), epoch: startEpoch)
                }
                if winner.originURL != previousOrigin {
                    // Rebind ACP if it was pointed at the old origin; live PTYs
                    // only move on next reconnect or if their socket died.
                    try? await connectAgent()
                    if !terminalSocket.isConnected {
                        await rebuildTerminalTransport()
                    }
                }
                refreshTransportTelemetry()
            } else if let unused = winner.quicHandle {
                unused.cancel()
            }
        }
    }

    // MARK: - Phase 3B dual-path racing

    /// Build the ladder and start racing direct candidates alongside the
    /// persistent relay. The relay transport is NEVER touched here: it stays
    /// bound and authenticated as the hot standby until a direct path has
    /// earned promotion, and it is what we fall back to within ~1 s.
    private func startDualPathRace(descriptor: SeWireTransportDescriptor) {
        guard phase != .revoked else { return }
        dualPathDescriptor = descriptor
        dualPath = SeDualPathStateMachine(
            descriptorCandidates: descriptor.directCandidates,
            punchCandidates: punchedCandidates,
            nat: clientNat
        )
        guard dualPath.hasDirectCandidates else {
            HostLog.session.info("No direct candidates to race; staying on relay (30 s retry armed)")
            armUpgradeRetry()
            return
        }
        // Announce our NAT class so the host/relay can decide on P2P.
        let hello = SeClientHello(nat: clientNat)
        Task { @MainActor [weak self] in
            guard let self, let relay = self.relayQuicTransport else { return }
            try? await relay.sendControlJSON(hello.toJSON())
        }
        let action = dualPath.startRacing(now: .seconds(0))
        applyDualPathAction(action)
    }

    /// Act on a state-machine `Action`. Every branch preserves the invariant:
    /// the relay transport is never cancelled while it is the active path.
    private func applyDualPathAction(_ action: SeDualPathStateMachine.Action) {
        switch action {
        case .none:
            break
        case .probe(let candidateIdx):
            connectDirectCandidate(candidateIdx)
        case .promoteDirect(let kind, let candidateIdx, let rttUs):
            promoteDirectPath(kind: kind, candidateIdx: candidateIdx, rttUs: rttUs)
        case .fallbackToRelay(let reason):
            fallbackToRelay(reason: reason)
        case .scheduleUpgradeRetry:
            armUpgradeRetry()
        case .cancelUpgradeRetry:
            upgradeRetryTask?.cancel()
            upgradeRetryTask = nil
        }
    }

    /// Connect a lightweight `groupP2P` transport to one candidate, reusing
    /// the relay transport's exact SPKI pin, ALPN and bearer token. Probing
    /// (and promotion) only begins once that transport is authenticated.
    private func connectDirectCandidate(_ candidateIdx: UInt16) {
        guard let descriptor = dualPathDescriptor,
              let candidate = dualPath.candidate(at: candidateIdx) else {
            applyDualPathAction(dualPath.raceExhausted())
            return
        }
        // Abandon any previous rung's transport; it is never the relay.
        directConnectTask?.cancel()
        directProbeTask?.cancel()
        directProbeTask = nil
        if let old = directQuicTransport {
            old.cancel()
            directQuicTransport = nil
        }
        let transport = SeQuicTransport(
            descriptor: descriptor,
            origin: origin,
            credentials: credentials,
            candidate: candidate
        )
        directQuicTransport = transport
        let generation = interfaceGeneration
        HostLog.session.info("Racing direct \(candidate.kind.rawValue, privacy: .public) candidate \(candidate.addr, privacy: .public)")
        transport.observeControl { [weak self] event in
            Task { @MainActor in
                self?.handleDirectControlEvent(event, candidateIdx: candidateIdx)
            }
        }
        _ = transport.observePathAcks { [weak self] ack in
            Task { @MainActor in
                self?.handlePathAck(ack)
            }
        }
        directConnectTask = Task { @MainActor [weak self] in
            do {
                try await transport.connect()
            } catch {
                guard let self, !Task.isCancelled else { return }
                // This rung is unreachable (LAN while away from home, etc.).
                // Move to the next rung; relay keeps serving traffic.
                HostLog.session.info("Direct candidate \(candidate.kind.rawValue, privacy: .public) unreachable: \(String(describing: error), privacy: .public)")
                self.discardDirectTransport(transport)
                self.applyDualPathAction(self.dualPath.probeMissed())
                return
            }
            guard let self, !Task.isCancelled, generation == self.interfaceGeneration else {
                transport.cancel()
                return
            }
            self.applyDualPathAction(self.dualPath.directTransportReady(candidateIdx: candidateIdx))
            self.startDirectProbeLoop(candidateIdx: candidateIdx)
        }
    }

    /// 500 ms probe cadence on the direct transport. Each tick sends a
    /// `0x13 PathProbe`; an ack is expected before the next tick, otherwise
    /// the tick counts as a miss. Two misses (~1 s) fall back to relay.
    private func startDirectProbeLoop(candidateIdx: UInt16) {
        directProbeTask?.cancel()
        let interval = dualPath.tuning.probeInterval
        directProbeTask = Task { @MainActor [weak self] in
            var ticksWithNoAck = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard let self, !Task.isCancelled else { return }
                guard let transport = self.directQuicTransport, transport.isReady else {
                    // Transport gone: the connect task / failure handler owns
                    // the next step.
                    return
                }
                if ticksWithNoAck >= 1 {
                    // A full interval passed with no ack for the last probe.
                    HostLog.session.info("Direct path probe missed (\(self.dualPath.consecutiveMisses + 1, privacy: .public))")
                    self.applyDualPathAction(self.dualPath.probeMissed())
                    if self.dualPath.isOnRelay { return }
                    ticksWithNoAck = 0
                }
                let nonce = self.nextPathProbe()
                self.pathProbeSentAt[nonce] = .now
                transport.sendPathProbe(nonce: nonce, candidateIdx: candidateIdx)
                ticksWithNoAck += 1
                // Bound the nonce table so a long-lived direct path never grows it.
                if self.pathProbeSentAt.count > 64 {
                    self.pathProbeSentAt.removeAll()
                }
            }
        }
    }

    private func nextPathProbe() -> UInt64 {
        nextPathProbeNonce &+= 1
        return nextPathProbeNonce
    }

    /// `0x14 PathAck` on the direct transport: derive the real RTT from the
    /// nonce's send time (the host echo carries 0) and feed the state machine.
    private func handlePathAck(_ ack: SePathAck) {
        guard let sent = pathProbeSentAt.removeValue(forKey: ack.nonce) else { return }
        let rtt = sent.duration(to: .now)
        let rttUs = UInt32(min(Double(rtt.components.attoseconds) / 1_000_000_000_000, Double(UInt32.max)))
        // A live ack proves the direct transport is healthy; record it.
        if case .direct(_, _, _) = dualPath.activePath {
            activePathTelemetry = .direct(kind: dualPath.activePath.kindForTelemetry, addr: "", rttUs: rttUs)
        }
        applyDualPathAction(dualPath.ack(candidateIdx: ack.candidateIdx, rttUs: rttUs))
    }

    /// Control events on the DIRECT transport (auth_ok / close) only drive
    /// the race; the relay transport's events are handled by `bindReadyQuicTransport`.
    private func handleDirectControlEvent(_ event: SeQuicTransport.ControlEvent, candidateIdx: UInt16) {
        switch event {
        case .closed, .authFailed, .revoked:
            // The direct path died. Fall back at once; the relay is still bound.
            applyDualPathAction(dualPath.directTransportFailed())
        case .punchCandidates(let extra):
            punchedCandidates = extra
        default:
            break
        }
    }

    /// Relay-side control events: relay-pushed candidates join the ladder and
    /// `client_hello_ok` is informational.
    private func handleRelayControlEvent(_ event: SeQuicTransport.ControlEvent) {
        switch event {
        case .punchCandidates(let extra):
            guard !extra.isEmpty else { return }
            punchedCandidates = extra
            // Only re-race if we are still on relay and the new candidates
            // add a rung we did not have.
            let merged = SeDualPathStateMachine(
                descriptorCandidates: dualPathDescriptor?.directCandidates ?? [],
                punchCandidates: extra,
                nat: clientNat
            )
            guard merged.ladder.count > dualPath.ladder.count, dualPath.isOnRelay else { return }
            dualPath = merged
            applyDualPathAction(dualPath.startRacing(now: .seconds(0)))
        default:
            break
        }
    }

    /// Promotion: 3 acks confirmed a direct path. Rebind every application
    /// channel to the direct transport (live PTYs untouched), tell the host
    /// with `path_switch`, and keep the relay as the hot standby.
    private func promoteDirectPath(kind: SeWireTransportCandidateKind, candidateIdx: UInt16, rttUs: UInt32) {
        guard let transport = directQuicTransport, transport.isReady, dualPathDescriptor != nil else {
            applyDualPathAction(dualPath.directTransportFailed())
            return
        }
        let addr = dualPath.candidate(at: candidateIdx)?.addr ?? ""
        rebindChannels(to: transport)
        activePathTelemetry = .direct(kind: kind, addr: addr, rttUs: rttUs)
        upgradeRetryTask?.cancel()
        upgradeRetryTask = nil
        let message = SePathSwitch(path: kind, addr: addr, rttUs: rttUs, reason: .lowerRTT)
        Task { @MainActor [weak self] in
            guard let self else { return }
            // Tell BOTH sides: the host must follow the move on the path we
            // now send on; the relay only needs to know we left (it keeps the
            // session warm for the fallback).
            try? await transport.sendControlJSON(message.toJSON())
            if let relay = self.relayQuicTransport { try? await relay.sendControlJSON(message.toJSON()) }
        }
        refreshTransportTelemetry()
        HostLog.session.info("Promoted to direct \(kind.rawValue, privacy: .public) path (\(rttUs, privacy: .public) µs); relay kept warm")
    }

    /// ~1 s fallback: the direct path missed 2 probes or dropped. Rebind to
    /// the hot-standby relay at once (no reconnect, no PTY drop), cancel the
    /// dead direct transport, and arm the 30 s / network-change re-probe.
    private func fallbackToRelay(reason: SePathSwitch.Reason) {
        directProbeTask?.cancel()
        directProbeTask = nil
        pathProbeSentAt.removeAll()
        guard let relay = relayQuicTransport else { return }
        // Relay must be ready; it is kept warm, so this is normally instant.
        if relay.isReady {
            rebindChannels(to: relay)
        }
        let deadAddr = directQuicTransport?.candidateKind.map { _ in "" } ?? ""
        let message = SePathSwitch(path: .relay, addr: deadAddr, rttUs: 0, reason: reason)
        if let dead = directQuicTransport {
            dead.cancel()
            directQuicTransport = nil
        }
        activePathTelemetry = .relay(rttUs: nil)
        Task { @MainActor [weak self] in
            guard let self else { return }
            try? await relay.sendControlJSON(message.toJSON())
            self.refreshTransportTelemetry()
        }
        armUpgradeRetry()
        HostLog.session.info("Direct path failed (\(reason.rawValue, privacy: .public)); rebound to hot-standby relay")
    }

    /// 30 s upgrade retry while on relay. Cancelled on promotion and on
    /// `stop()`; a network interface change fires an immediate extra probe.
    private func armUpgradeRetry() {
        upgradeRetryTask?.cancel()
        guard dualPath.hasDirectCandidates else { return }
        let interval = dualPath.tuning.upgradeRetryInterval
        upgradeRetryTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard let self, !Task.isCancelled, self.phase == .connected else { return }
                guard self.dualPath.isOnRelay else { return }
                HostLog.session.info("Dual-path upgrade retry")
                self.applyDualPathAction(self.dualPath.upgradeRetryTimerFired(now: .seconds(0)))
                if self.dualPath.isOnRelay == false { return }
            }
        }
    }

    /// Immediate L1 LAN probe when the interface changes back to Wi-Fi.
    private func dualPathNetworkChanged() {
        guard dualPath.hasDirectCandidates, phase == .connected else { return }
        interfaceGeneration += 1
        applyDualPathAction(dualPath.networkChanged(now: .seconds(0)))
    }

    private func discardDirectTransport(_ transport: SeQuicTransport) {
        if directQuicTransport === transport {
            directQuicTransport = nil
        }
        transport.cancel()
    }

    /// Tear down every Phase 3B task and transport (session stop / revoke).
    private func stopDualPath() {
        directConnectTask?.cancel()
        directConnectTask = nil
        directProbeTask?.cancel()
        directProbeTask = nil
        upgradeRetryTask?.cancel()
        upgradeRetryTask = nil
        pathProbeSentAt.removeAll()
        directQuicTransport?.cancel()
        directQuicTransport = nil
        // The relay transport is cancelled by the owner's full teardown
        // (`http.quicTransport?.cancel()`); only drop our reference here.
        relayQuicTransport = nil
        dualPath = SeDualPathStateMachine(descriptorCandidates: [])
        dualPathDescriptor = nil
        punchedCandidates = []
        activePathTelemetry = .relay(rttUs: nil)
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
        hybridPathRaceTask?.cancel()
        hybridPathRaceTask = nil
        bootstrapRefreshTask?.cancel()
        bootstrapRefreshTask = nil
        acp.stop()
        terminalSocket.stop()
        // Desktop owns its own transport recovery. Retrying the workspace
        // must not tear down an otherwise usable desktop channel.
        telemetry.setTransport(.offline)
    }

    /// Run post-connect bootstrap refreshes and workspace recovery as independent
    /// concurrent child tasks inside a structured `TaskGroup` so cancelling
    /// `bootstrapRefreshTask` cancels all child work, while no slow endpoint
    /// stalls workspace recovery or worktree port scanning.
    private func runBootstrapRefresh(epoch: Int, wasEstablished: Bool) async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask { [weak self] in
                await self?.bootstrapRestoreWorkspace(epoch: epoch, wasEstablished: wasEstablished)
            }
            group.addTask { [weak self] in
                await self?.bootstrapRefreshProjectsAndPorts(epoch: epoch)
            }
            group.addTask { [weak self] in
                await self?.bootstrapRefreshConversations(epoch: epoch)
            }
            group.addTask { [weak self] in
                await self?.bootstrapRefreshLiveAgents(epoch: epoch)
            }
            group.addTask { [weak self] in
                await self?.bootstrapRefreshHookStates(epoch: epoch)
            }
            group.addTask { [weak self] in
                await self?.bootstrapRefreshDesktopSupport(epoch: epoch)
            }
        }
    }

    private func bootstrapRestoreWorkspace(epoch: Int, wasEstablished: Bool) async {
        guard !Task.isCancelled, startEpoch == epoch else { return }
        if wasEstablished {
            await restoreWorkspaceAfterReconnect(epoch: epoch)
        } else {
            await terminals.recoverAfterReconnect()
        }
    }

    private func bootstrapRefreshProjectsAndPorts(epoch: Int) async {
        guard !Task.isCancelled, startEpoch == epoch else { return }
        await projects.refresh()
        guard !Task.isCancelled, startEpoch == epoch else { return }
        await refreshWorktreePorts()
    }

    private func bootstrapRefreshConversations(epoch: Int) async {
        guard !Task.isCancelled, startEpoch == epoch else { return }
        await conversations.refresh()
    }

    private func bootstrapRefreshLiveAgents(epoch: Int) async {
        guard !Task.isCancelled, startEpoch == epoch else { return }
        await liveAgents.refresh()
    }

    private func bootstrapRefreshHookStates(epoch: Int) async {
        guard !Task.isCancelled, startEpoch == epoch else { return }
        await liveAgents.refreshHookStates(activeTerminalID: activeSignalTerminalID)
    }

    private func bootstrapRefreshDesktopSupport(epoch: Int) async {
        guard !Task.isCancelled, startEpoch == epoch else { return }
        await refreshDesktopSupport()
    }

    /// Re-bind the active ACP conversation and refresh scoped terminals on a
    /// freshly reconnected transport pair so streaming, permissions, and PTY
    /// watches resume seamlessly.
    private func restoreWorkspaceAfterReconnect(epoch: Int) async {
        guard !Task.isCancelled, startEpoch == epoch else { return }
        await terminals.recoverAfterReconnect()
        guard !Task.isCancelled, startEpoch == epoch else { return }
        switch workspace {
        case .conversation:
            if let active = conversations.active {
                let refreshed = conversations.conversations.first(where: { $0.id == active.id }) ?? active
                conversations.select(refreshed)
                let binding = await conversations.binding(for: refreshed)
                guard !Task.isCancelled, startEpoch == epoch else { return }
                await chat.bindConversation(refreshed, binding: binding)
            }
            guard !Task.isCancelled, startEpoch == epoch else { return }
            await refreshActiveTerminals()
        case .project:
            if let active = projects.active,
               let refreshed = projects.projects.first(where: { $0.id == active.id }) {
                await projects.select(refreshed)
            }
            guard !Task.isCancelled, startEpoch == epoch else { return }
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
        lastPathSignature = nil
        runningRefreshTask?.cancel()
        runningRefreshTask = nil
        quicUpgradeTask?.cancel()
        quicUpgradeTask = nil
        hybridPathRaceTask?.cancel()
        hybridPathRaceTask = nil
        bootstrapRefreshTask?.cancel()
        bootstrapRefreshTask = nil
        acp.stop()
        terminalSocket.stop()
        disconnectRemoteControl()
        telemetry.setTransport(.offline)
        telemetry.setRoute(.unknown)
        activeRouteKind = .unknown
        stopDualPath()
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
                await self.recoverQuicIfDropped(reason: "periodic")
                await self.refreshRunningState()
            }
        }
    }

    /// A QUIC transport that failed mid-session (ping timeouts on a lossy
    /// relay hop, path change) used to leave every channel on HTTP/WS until
    /// the whole session restarted. Re-run the QUIC race in the background;
    /// live PTY streams are never touched, only future opens use the new
    /// transport.
    private func recoverQuicIfDropped(reason: String) async {
        guard phase == .connected, !isBackgrounded, !isRecoveringQuic else { return }
        if let active = http.quicTransport, active.isReady { return }
        isRecoveringQuic = true
        defer { isRecoveringQuic = false }
        HostLog.session.info("QUIC transport not ready after \(reason, privacy: .public); re-establishing")
        if let relay = relayQuicTransport, !relay.isReady {
            // The dead relay can no longer be the hot standby; drop it so the
            // fresh transport becomes the relay and the race restarts.
            stopDualPath()
        }
        if let stale = http.quicTransport, !stale.isReady {
            stale.cancel()
            http.bindQuic(nil)
        }
        await establishQuicIfAvailable(fastTimeout: .milliseconds(1200), epoch: startEpoch)
        if http.quicTransport?.isReady == true {
            HostLog.session.info("QUIC transport re-established after \(reason, privacy: .public)")
        } else {
            HostLog.session.info("QUIC re-establish pending or unavailable after \(reason, privacy: .public)")
        }
        refreshTransportTelemetry()
    }

    private func refreshRunningState() async {
        await projects.refresh()
        await liveAgents.refresh()
        await liveAgents.refreshHookStates(activeTerminalID: activeSignalTerminalID)
        await refreshWorktreePorts()
    }

    /// Only the presented session page calls with `true`. A healthy desktop's
    /// `open()` is idempotent; hiding closes frame admission, not the channel.
    func setRemoteControlVisible(_ visible: Bool) async {
        guard !Task.isCancelled else { return }
        remoteControlVisible = visible && phase == .connected && !isBackgrounded
        desktopSocket.setVisible(remoteControlVisible)
        if remoteControlVisible { await desktopSocket.open() }
    }

    /// An explicit Retry in the desktop UI restarts only its channel.
    func retryRemoteControl() async {
        guard remoteControlVisible, phase == .connected, !isBackgrounded else { return }
        desktopSocket.close()
        await setRemoteControlVisible(true)
    }

    func disconnectRemoteControl() {
        remoteControlVisible = false
        desktopSocket.close()
    }

    /// Re-probe on connect and on foreground so a host upgrade or downgrade is
    /// picked up without reopening the workspace. Failure keeps the last answer.
    func refreshDesktopSupport() async {
        guard phase == .connected else { return }
        let epoch = startEpoch
        desktopSupportProbeFailed = false
        let info = try? await http.desktopInfo()
        guard !Task.isCancelled, epoch == startEpoch, phase == .connected else { return }
        if let info {
            desktopSupported = info.supported
        } else if desktopSupported == nil {
            desktopSupportProbeFailed = true
            HostLog.session.error("Remote Control support probe failed")
        }
    }

    func handleScene(isBackground: Bool) {
        isBackgrounded = isBackground
        guard phase != .revoked else { return }
        // Only the presented desktop page may resume streaming on return.
        if isBackground { remoteControlVisible = false }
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
            let signature = Self.pathSignature(path)
            Task { @MainActor in
                self?.handlePathUpdate(satisfied: satisfied, signature: signature)
            }
        }
        monitor.start(queue: DispatchQueue(label: "\(HostLog.subsystem).session.path"))
        pathMonitor = monitor
    }

    /// Stable identity of a path: the ordered interface names and types plus
    /// the cost flags. Excludes transient attributes a VPN keeps re-reporting.
    nonisolated static func pathSignature(_ path: NWPath) -> String {
        let interfaces = path.availableInterfaces
            .map { "\($0.name):\(String(describing: $0.type))" }
            .joined(separator: ",")
        return "\(interfaces)|e=\(path.isExpensive)|c=\(path.isConstrained)"
    }

    /// Whether a satisfied path update is a real change worth flushing
    /// connections for. Exposed for tests.
    nonisolated static func isMeaningfulPathChange(
        wasSatisfied: Bool?,
        previousSignature: String?,
        signature: String
    ) -> Bool {
        guard let wasSatisfied else { return false }
        if !wasSatisfied { return true }
        return previousSignature != signature
    }

    private func handlePathUpdate(satisfied: Bool, signature: String) {
        let wasSatisfied = lastPathWasSatisfied
        let previousSignature = lastPathSignature
        lastPathWasSatisfied = satisfied
        guard satisfied else {
            HostLog.session.info("Network path unavailable")
            return
        }
        lastPathSignature = signature
        // The initial callback is the baseline; repeats of the same path are
        // VPN noise, not a change.
        guard Self.isMeaningfulPathChange(
            wasSatisfied: wasSatisfied,
            previousSignature: previousSignature,
            signature: signature
        ) else { return }
        // Stale HTTP/1.1 Keep-Alive sockets outlive a path change and hang the
        // next request for the full timeout. Flush the pool before we retry.
        HostURLSession.resetPool(reason: "path_change")
        HostLog.session.info("Network path changed")
        // Phase 3B: an interface change (e.g. cellular -> home Wi-Fi) is an
        // immediate, free upgrade attempt; never wait for the 30 s cadence.
        dualPathNetworkChanged()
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
                await recoverQuicIfDropped(reason: reason)
                if reason == "path-change" {
                    await reRaceEndpointsAfterPathChange()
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
    ///
    /// Appends (newline-joined) instead of overwriting, so a path staged from
    /// the screenshot picker joins one already queued from the files panel
    /// instead of silently replacing it (RV-008).
    func offerAgentDraft(_ text: String, terminalID: String) {
        let incoming = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !incoming.isEmpty else { return }
        agentDrafts[terminalID] = Self.appendDraft(agentDrafts[terminalID], incoming)
    }

    /// Pure append rule shared with the panel consumer and its tests.
    nonisolated static func appendDraft(_ existing: String?, _ incoming: String) -> String {
        guard let existing, !existing.isEmpty else { return incoming }
        return existing + "\n" + incoming
    }

    func takeAgentDraft(terminalID: String) -> String? {
        agentDrafts.removeValue(forKey: terminalID)
    }

    // MARK: - ACP conversation image drafts (T8 / RV-007)

    /// Pending composer images keyed by conversation id. Nothing here is ever
    /// sent automatically: the user still presses Send in `ChatView`.
    @ObservationIgnored private var conversationImageDrafts: [String: ChatImageAttachment] = [:]
    /// Tracked counter bumped on every queue and take, so a composer that is
    /// already mounted refreshes when a draft is queued for it (the dictionary
    /// itself is ignored by Observation).
    private(set) var conversationImageDraftRevision = 0

    /// Queue one screenshot for a conversation's composer. Replaces any image
    /// already staged for that conversation (one image per draft), never
    /// dispatches it.
    func offerConversationImageDraft(_ image: ChatImageAttachment, conversationID: String) {
        guard !conversationID.isEmpty, !image.data.isEmpty else { return }
        conversationImageDrafts[conversationID] = image
        conversationImageDraftRevision &+= 1
    }

    /// Take the queued image when the conversation's composer is mounted.
    func takeConversationImageDraft(conversationID: String) -> ChatImageAttachment? {
        guard let image = conversationImageDrafts.removeValue(forKey: conversationID) else { return nil }
        conversationImageDraftRevision &+= 1
        return image
    }

    /// True when the conversation has a queued image the composer should show.
    func hasConversationImageDraft(conversationID: String) -> Bool {
        conversationImageDrafts[conversationID] != nil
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

    // MARK: - Wave 3C: Agent Signal, Worktree Ports & Global Memory Search

    func markTerminalRead(_ terminalID: String) {
        activeSignalTerminalID = terminalID
        liveAgents.markTerminalRead(terminalID)
    }

    /// Notify the connected host that a permission prompt for `terminalID` was
    /// answered from iOS (`POST /api/agent-hooks/infer-permission-answered`) so
    /// the waiting state clears immediately on both Mac and iPhone.
    func inferPermissionAnswered(
        terminalID: String,
        sessionID: String? = nil,
        isExplicitYes: Bool = true,
        soleAwaitedPermission: Bool = true
    ) async {
        let trimmed = terminalID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let response = await http.inferPermissionAnswered(
            terminalID: trimmed,
            instanceID: liveAgents.hookInstanceID,
            sessionID: sessionID ?? liveAgents.hookStatesByTerminal[trimmed]?.agentSessionId,
            isExplicitYes: isExplicitYes,
            soleAwaitedPermission: soleAwaitedPermission
        )
        if let response, response.transitioned {
            liveAgents.applyOptimisticPermissionAnswered(
                terminalID: trimmed,
                updatedState: response.state
            )
        }
    }

    /// Scan listening ports for explicit worktree paths (`POST /worktree/ports/scan`).
    @discardableResult
    func scanWorktreePorts(worktreePaths: [String]) async -> [HostListeningPort] {
        let ports = await http.scanWorktreePorts(worktreePaths: worktreePaths)
        worktreePorts = ports
        return ports
    }

    /// Refresh listening ports across known project roots, quick terminals, and
    /// any extra terminal cwds currently listed in the hub.
    func refreshWorktreePorts(extraPaths: [String] = []) async {
        guard phase == .connected else { return }
        let epoch = startEpoch
        let paths = projects.projects.compactMap(\.path)
            + quickTerminals.records.map(\.cwd)
            + extraPaths
        let ports = await http.scanWorktreePorts(worktreePaths: paths)
        guard !Task.isCancelled, epoch == startEpoch, phase == .connected else { return }
        worktreePorts = ports
    }

    /// Build a mobile-reachable preview URL for a detected host port, preferring
    /// a known direct LAN/Tailnet host when the session is riding a public relay.
    func previewURL(for port: HostListeningPort) -> URL? {
        let activeHost = origin.host() ?? ""
        let targetOrigin: URL
        if RemoteLink.isPrivateNetworkHost(activeHost) || RemoteLink.isTailnetHost(activeHost) {
            targetOrigin = origin
        } else if let direct = knownEndpoints.first(where: { $0.kind == .lan || $0.kind == .tailnet }) {
            targetOrigin = direct.originURL
        } else {
            targetOrigin = origin
        }
        return HostHTTP.previewURL(for: port, origin: targetOrigin)
    }

    /// Search indexed conversation memory across authorized project roots
    /// (`POST /api/memory/search`, P2-4).
    func searchGlobalMemory(
        query: String,
        projectRoot: String? = nil,
        limit: Int? = nil,
        agents: [String] = [],
        includeUnscoped: Bool = false,
        includeStale: Bool = false
    ) async -> HostGlobalMemorySearchResponse {
        await http.searchGlobalMemory(
            query: query,
            projectRoot: projectRoot,
            limit: limit,
            agents: agents,
            includeUnscoped: includeUnscoped,
            includeStale: includeStale
        )
    }
}
