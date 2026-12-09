import Foundation
import Network
import Security

/// Apple-native QUIC client for `se-wire/1`.
///
/// ONE `NWConnectionGroup` (QUIC over `NWMultiplexGroup`) carries every
/// channel: each `openChannel` / `httpRpc` call extracts a fresh bidirectional
/// QUIC stream from the group, so RPCs never queue behind terminal output and
/// vice versa. Desktop video chunks and pointer input use QUIC unreliable
/// datagrams on the same connection.
///
/// Concurrency model (the project's default isolation is `MainActor`): the
/// class is `nonisolated` and `Sendable`; every mutable field is guarded by
/// one lock (`withLock`, never raw `lock()` from async contexts), Network.framework
/// callbacks arrive on a private queue, and all public async entry points may
/// be called from any executor.
nonisolated final class SeQuicTransport: @unchecked Sendable {
    nonisolated enum State: Equatable, Sendable {
        case idle
        case connecting
        case ready
        case failed(String)
        case revoked
        case cancelled
    }

    nonisolated enum TransportError: Error, Equatable, Sendable {
        case notReady
        case badDescriptor(String)
        case timeout(String)
        case streamClosed
        case closed(code: String, message: String)
        case pinRejected
        case cancelled
    }

    struct Configuration: Sendable {
        var idleTimeoutMilliseconds: Int = 30_000
        /// QUIC `max_datagram_frame_size` this client accepts. Kept above the
        /// 1452-byte PMTU-discovery ceiling so path MTU, not this parameter,
        /// bounds the host's desktop chunks once discovery grows the MTU.
        var maxDatagramFrameSize: Int = 1_500
        var initialMaxStreamsBidirectional: Int = 128
        var initialMaxStreamsUnidirectional: Int = 32
        var initialMaxData: Int = 16_777_216
        var initialMaxStreamDataBidirectionalLocal: Int = 4_194_304
        var initialMaxStreamDataBidirectionalRemote: Int = 4_194_304
        /// Bounds the handshake race only; the owner decides on fallback.
        var connectTimeout: Duration = .seconds(5)
        var authTimeout: Duration = .seconds(8)
        var pingInterval: Duration = .seconds(10)
        var pingTimeout: Duration = .seconds(5)
        /// Require consecutive control-ping timeouts before tearing down the
        /// whole multiplexed QUIC connection so a single Wi-Fi/Tailscale jitter
        /// spike during terminal bursts does not drop every live channel.
        var maxConsecutivePingFailures: Int = 2
        /// One datagram payload = header + chunk, so the chunk budget is MTU
        /// minus the 9-byte `se-wire` datagram header.
        var datagramChunkBudget: Int { max(1, maxDatagramFrameSize - SeWire.datagramHeaderLength) }
    }

    /// Replies and notifications from the control channel.
    nonisolated enum ControlEvent: Sendable, Equatable {
        case authOk
        case authFailed(code: String, message: String)
        case revoked(message: String)
        case generationChanged
        case ping
        case pong
        case closed(code: String, message: String)
        case unknown(type: String)
        /// Phase 3B: the relay pushed the host's direct addresses so the
        /// phone can race them. Malformed entries are already dropped.
        case punchCandidates([SeWireTransportCandidate])
        /// Phase 3B: the host accepted our `client_hello` (NAT class noted).
        case clientHelloOk
    }

    nonisolated enum PathEvent: Sendable, Equatable {
        /// A better path (e.g. Wi-Fi after cellular) is available; the stack
        /// migrates on its own, this is informational.
        case betterPath
        case viable(Bool)
    }

    let descriptor: SeWireTransportDescriptor
    let origin: URL
    let credentials: HostCredentials
    let host: NWEndpoint.Host
    let configuration: Configuration
    let queue: DispatchQueue
    /// Port actually dialled. Normally `descriptor.quicPort`; a Phase 3B
    /// direct-path transport dials the candidate's own port instead.
    private let port: NWEndpoint.Port
    /// Phase 3B: the candidate kind this transport races (`lan`/`tailnet`/`p2p`)
    /// or `nil` for the base (relay) transport.
    let candidateKind: SeWireTransportCandidateKind?

    // All mutable state below is guarded by `lock`.
    private let lock = NSLock()
    private var group: NWConnectionGroup?
    private var datagramConnection: NWConnection?
    private var state: State = .idle
    private var generation = 0
    private var readyWaiters: [CheckedContinuation<Void, Error>] = []
    private var controlStream: SeQuicStreamCore?
    private var controlReaderTask: Task<Void, Never>?
    private var livenessTask: Task<Void, Never>?
    private var onDemandProbeTask: Task<Void, Never>?
    private var isOnDemandProbeInFlight = false
    private var lastOnDemandProbeAt: ContinuousClock.Instant?
    private var consecutivePingFailures = 0
    private var lastInboundAt: ContinuousClock.Instant?
    private var datagramSequence: UInt32 = 0
    private var reassembler = SeWireDatagramReassembler()
    /// Newest completed IDR keyframe sequence received on a `0x06`
    /// unidirectional stream. Older/duplicate IDRs are dropped so a stale
    /// keyframe can never overwrite the newest picture.
    private var latestKeyframeSequence: UInt32?
    private var pendingPings: [UInt64: PendingPingSlot] = [:]
    private var nextPingNonce: UInt64 = 0
    private var controlHandlers: [UUID: @Sendable (ControlEvent) -> Void] = [:]
    private var datagramHandlers: [UUID: @Sendable (Data) -> Void] = [:]
    private var pathHandlers: [UUID: @Sendable (PathEvent) -> Void] = [:]
    private var pingRTTHandler: (@Sendable (Duration) -> Void)?
    /// Phase 3B: inbound `0x14 PathAck` observer (nonce, candidateIdx, rttUs).
    private var pathAckHandlers: [UUID: @Sendable (SePathAck) -> Void] = [:]
    /// T14/T15: inbound `0x16` Opus and `0x17` cursor media datagrams (desktop
    /// lane only; the reassembler never sees them).
    private var mediaDatagramHandlers: [UUID: @Sendable (SeDesktopMediaDatagram) -> Void] = [:]

    func setPingRTTHandler(_ handler: (@Sendable (Duration) -> Void)?) {
        lock.withLock { pingRTTHandler = handler }
    }
    private var openStreams: [ObjectIdentifier: SeQuicStreamCore] = [:]

    // MARK: Init

    init(descriptor: SeWireTransportDescriptor, origin: URL, credentials: HostCredentials, configuration: Configuration = Configuration()) {
        self.descriptor = descriptor
        self.origin = origin
        self.credentials = credentials
        self.configuration = configuration
        let hostString = descriptor.quicHost?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.host = NWEndpoint.Host(hostString.flatMap { $0.isEmpty ? nil : $0 } ?? origin.host() ?? "localhost")
        self.port = NWEndpoint.Port(rawValue: descriptor.quicPort) ?? 443
        self.candidateKind = nil
        self.queue = DispatchQueue(label: "\(HostLog.subsystem).se-wire.quic")
    }

    /// Phase 3B: connect directly to an explicit candidate endpoint while
    /// reusing the SAME SPKI pin, ALPN and bearer token as the base transport.
    ///
    /// Security: the pin is never relaxed. The candidate only chooses WHERE to
    /// dial; `makeParameters` still rejects any certificate whose SPKI does not
    /// hash to the descriptor's pin, so a hostile LAN address cannot MITM the
    /// direct path even when it was injected into `candidates`.
    init(
        descriptor: SeWireTransportDescriptor,
        origin: URL,
        credentials: HostCredentials,
        configuration: Configuration = Configuration(),
        candidate: SeWireTransportCandidate
    ) {
        self.descriptor = descriptor
        self.origin = origin
        self.credentials = credentials
        self.configuration = configuration
        let endpoint = candidate.parseEndpoint
        let hostString = candidate.dns?.trimmingCharacters(in: .whitespacesAndNewlines)
        let host = hostString.flatMap { $0.isEmpty ? nil : $0 } ?? endpoint.host
        self.host = NWEndpoint.Host(host.isEmpty ? (origin.host() ?? "localhost") : host)
        self.port = NWEndpoint.Port(rawValue: endpoint.port) ?? NWEndpoint.Port(rawValue: descriptor.quicPort) ?? 443
        self.candidateKind = candidate.kind
        self.queue = DispatchQueue(label: "\(HostLog.subsystem).se-wire.quic.\(candidate.kind.rawValue)")
    }

    /// A leaked owner (closed workspace, dropped store) must never leave a
    /// live QUIC connection spinning keepalives forever. The deinit is
    /// nonisolated-safe: `teardownLocked` only touches lock-guarded state and
    /// dispatches cancellation onto a global queue.
    deinit {
        lock.withLock { teardownLocked(state: .cancelled) }
    }

    var currentState: State {
        lock.withLock { state }
    }

    var isReady: Bool { currentState == .ready }

    /// Most recent authenticated handshake or inbound frame, for liveness checks.
    var lastActivity: ContinuousClock.Instant? {
        lock.withLock { lastInboundAt }
    }

    // MARK: Observation

    @discardableResult
    func observeControl(_ handler: @escaping @Sendable (ControlEvent) -> Void) -> UUID {
        let token = UUID()
        lock.withLock { controlHandlers[token] = handler }
        return token
    }

    @discardableResult
    func observeDatagramFrames(_ handler: @escaping @Sendable (Data) -> Void) -> UUID {
        let token = UUID()
        lock.withLock { datagramHandlers[token] = handler }
        return token
    }

    /// The host restarts desktop sequence numbers at 0 for every new desktop
    /// stream (new capture loop, new datagram pump), while this transport
    /// outlives many desktop channels. Without a reset the previous stream's
    /// high-water marks make every new keyframe and datagram chunk look stale,
    /// so the phone sits on "connecting" until the new counters catch up.
    func resetDesktopFrameSequencing() {
        let previous: UInt32? = lock.withLock {
            let latest = latestKeyframeSequence
            latestKeyframeSequence = nil
            reassembler.reset()
            return latest
        }
        HostLog.session.info("se-wire desktop sequencing reset (previous keyframe seq \(previous.map(String.init) ?? "none", privacy: .public))")
    }

    @discardableResult
    func observePathChanges(_ handler: @escaping @Sendable (PathEvent) -> Void) -> UUID {
        let token = UUID()
        lock.withLock { pathHandlers[token] = handler }
        return token
    }

    /// Phase 3B: observe inbound `0x14 PathAck` datagrams (host echo of our
    /// `0x13 PathProbe`, carrying the host-measured RTT in microseconds).
    func observePathAcks(_ handler: @escaping @Sendable (SePathAck) -> Void) -> UUID {
        let token = UUID()
        lock.withLock { pathAckHandlers[token] = handler }
        return token
    }

    /// T14/T15: observe decoded `0x16` Opus and `0x17` cursor datagrams. Only
    /// well-formed packets reach the handler; a malformed one is dropped here.
    func observeMediaDatagrams(_ handler: @escaping @Sendable (SeDesktopMediaDatagram) -> Void) -> UUID {
        let token = UUID()
        lock.withLock { mediaDatagramHandlers[token] = handler }
        return token
    }

    func removeObserver(_ token: UUID) {
        lock.withLock {
            controlHandlers.removeValue(forKey: token)
            datagramHandlers.removeValue(forKey: token)
            pathHandlers.removeValue(forKey: token)
            pathAckHandlers.removeValue(forKey: token)
            mediaDatagramHandlers.removeValue(forKey: token)
        }
    }

    // MARK: Connect / teardown

    /// Open the QUIC connection, authenticate on the control stream and wait
    /// until the transport is ready for channels.
    ///
    /// The handshake is bounded by `connectTimeout` (default 3 s) so an
    /// UDP-blocked network can never stall the owner's fallback to HTTP/WS.
    func connect() async throws {
        let token = try startGroup()
        try await withTaskCancellationHandler {
            do {
                try await waitUntilReady(timeout: configuration.connectTimeout, token: token)
                try await authenticate(token: token)
                openDatagramChannelIfSupported(token: token)
            } catch {
                fail(token: token, message: describe(error), state: errorState(for: error))
                throw error
            }
        } onCancel: { [weak self] in
            self?.cancel()
        }
    }

    /// Cancel everything. Idempotent; a later `connect()` may start fresh.
    func cancel() {
        lock.withLock { teardownLocked(state: .cancelled) }
    }

    /// Terminal for this session: the device's grant was revoked.
    func revoke() {
        lock.withLock { teardownLocked(state: .revoked) }
    }

    /// Tear down the current group but keep this instance reusable. Callers
    /// must hold `lock`; continuations are resumed on a global queue after
    /// the lock is released so nothing re-enters this transport under it.
    private func teardownLocked(state newState: State) {
        generation += 1
        let oldGroup = group
        let oldDatagram = datagramConnection
        let streams = Array(openStreams.values)
        let reader = controlReaderTask
        let liveness = livenessTask
        let probe = onDemandProbeTask
        group = nil
        datagramConnection = nil
        controlStream = nil
        openStreams.removeAll()
        controlReaderTask = nil
        livenessTask = nil
        onDemandProbeTask = nil
        isOnDemandProbeInFlight = false
        lastOnDemandProbeAt = nil
        consecutivePingFailures = 0
        let waiters = readyWaiters
        readyWaiters.removeAll()
        let pings = Array(pendingPings.values)
        pendingPings.removeAll()
        reassembler.reset()
        latestKeyframeSequence = nil
        if state != .revoked { state = newState }
        DispatchQueue.global().async {
            reader?.cancel()
            liveness?.cancel()
            probe?.cancel()
            for stream in streams { stream.cancel() }
            oldDatagram?.cancel()
            oldGroup?.cancel()
            for continuation in waiters { continuation.resume(throwing: TransportError.cancelled) }
            for slot in pings { slot.resolve(.failure(TransportError.cancelled)) }
        }
    }

    private func fail(token: Int, message: String, state newState: State) {
        let outcome = lock.withLock { () -> (group: NWConnectionGroup?, datagram: NWConnection?, streams: [SeQuicStreamCore], reader: Task<Void, Never>?, liveness: Task<Void, Never>?,
                                             probe: Task<Void, Never>?, waiters: [CheckedContinuation<Void, Error>], pings: [PendingPingSlot])? in
            guard generation == token else { return nil }
            let captured = (group: group, datagram: datagramConnection, streams: Array(openStreams.values), reader: controlReaderTask, liveness: livenessTask,
                            probe: onDemandProbeTask, waiters: readyWaiters, pings: Array(pendingPings.values))
            group = nil
            datagramConnection = nil
            controlStream = nil
            openStreams.removeAll()
            controlReaderTask = nil
            livenessTask = nil
            onDemandProbeTask = nil
            isOnDemandProbeInFlight = false
            lastOnDemandProbeAt = nil
            consecutivePingFailures = 0
            readyWaiters.removeAll()
            pendingPings.removeAll()
            reassembler.reset()
            latestKeyframeSequence = nil
            state = newState
            return captured
        }
        guard let tornDown = outcome else { return }
        tornDown.reader?.cancel()
        tornDown.liveness?.cancel()
        tornDown.probe?.cancel()
        for stream in tornDown.streams { stream.cancel() }
        tornDown.datagram?.cancel()
        tornDown.group?.cancel()
        for continuation in tornDown.waiters { continuation.resume(throwing: TransportError.timeout(message)) }
        for slot in tornDown.pings { slot.resolve(.failure(TransportError.timeout(message))) }
    }

    private func startGroup() throws -> Int {
        guard descriptor.isUsable else {
            throw TransportError.badDescriptor("QUIC descriptor is missing a usable pin or port")
        }
        let parameters = Self.makeParameters(descriptor: descriptor, configuration: configuration)
        let token: Int = lock.withLock {
            teardownLocked(state: .cancelled)
            state = .connecting
            return generation
        }
        let port = self.port
        let multiplex = NWMultiplexGroup(to: NWEndpoint.hostPort(host: host, port: port))
        let newGroup = NWConnectionGroup(with: multiplex, using: parameters)
        lock.withLock { group = newGroup }
        newGroup.stateUpdateHandler = { [weak self] newState in
            self?.handleGroupState(newState, token: token)
        }
        // Streams the peer opens (server-pushed revocation / generation change).
        newGroup.newConnectionHandler = { [weak self] connection in
            self?.handleInboundStream(connection)
        }
        // RFC 9221 unreliable datagrams (desktop video chunks). Reassembled
        // frames are handed to `observeDatagramFrames` subscribers.
        newGroup.setReceiveHandler(maximumMessageSize: 1 << 20) { [weak self] _, content, _ in
            guard let self, let content, !content.isEmpty else { return }
            self.ingestDatagram(content)
        }
        newGroup.start(queue: queue)
        return token
    }

    private static func makeParameters(descriptor: SeWireTransportDescriptor, configuration: Configuration) -> NWParameters {
        let quic = NWProtocolQUIC.Options(alpn: [SeWire.alpn])
        // `isDatagram` turns a stream into the single QUIC datagram flow; keep
        // it false on the multiplex group so extracted streams are normal
        // bidirectional QUIC streams. `maxDatagramFrameSize` must only be set
        // when the host actually advertises datagrams: setting it while
        // datagrams are disabled makes the QUIC parameter negotiation fail on
        // some Network.framework versions (the black-screen reconnect loop).
        quic.direction = .bidirectional
        quic.isDatagram = false
        if descriptor.datagrams {
            quic.maxDatagramFrameSize = configuration.maxDatagramFrameSize
        }
        quic.idleTimeout = configuration.idleTimeoutMilliseconds
        quic.initialMaxStreamsBidirectional = configuration.initialMaxStreamsBidirectional
        quic.initialMaxStreamsUnidirectional = configuration.initialMaxStreamsUnidirectional
        quic.initialMaxData = configuration.initialMaxData
        quic.initialMaxStreamDataBidirectionalLocal = configuration.initialMaxStreamDataBidirectionalLocal
        quic.initialMaxStreamDataBidirectionalRemote = configuration.initialMaxStreamDataBidirectionalRemote
        // Strict SPKI pinning. The pin is captured once, normalized, and never
        // empty: a connection whose leaf certificate does not hash to it is
        // rejected outright — no system-trust fallback, no "trust anything".
        let expectedPin = descriptor.normalizedPin ?? ""
        let verifyQueue = DispatchQueue(label: "\(HostLog.subsystem).se-wire.pin")
        sec_protocol_options_set_verify_block(quic.securityProtocolOptions, { _, secTrust, complete in
            guard !expectedPin.isEmpty else {
                complete(false)
                return
            }
            let trust = sec_trust_copy_ref(secTrust).takeUnretainedValue()
            complete(SeSpkiPinning.verifyCertificateTrust(trust, expectedSpkiSha256: expectedPin))
        }, verifyQueue)
        let parameters = NWParameters(quic: quic)
        parameters.serviceClass = .interactiveVideo
        return parameters
    }

    private func handleGroupState(_ newState: NWConnectionGroup.State, token: Int) {
        switch newState {
        case .ready:
            let waiters: [CheckedContinuation<Void, Error>]? = lock.withLock {
                guard generation == token, state == .connecting else { return nil }
                state = .ready
                lastInboundAt = .now
                let waiters = readyWaiters
                readyWaiters.removeAll()
                return waiters
            }
            for continuation in waiters ?? [] { continuation.resume() }
        case .waiting(let error):
            // The stack keeps trying (e.g. no route yet); the handshake race
            // owned by `waitUntilReady` decides when to fall back.
            HostLog.session.info("se-wire QUIC waiting for path: \(String(describing: error), privacy: .public)")
        case .failed(let error):
            fail(token: token, message: "QUIC connection failed: \(String(describing: error))",
                 state: .failed("QUIC connection failed"))
        case .cancelled:
            let (waiters, wasConnecting): ([CheckedContinuation<Void, Error>], Bool) = lock.withLock {
                let waiters = readyWaiters
                readyWaiters.removeAll()
                let wasConnecting = state == .connecting
                if state != .revoked { state = .cancelled }
                return (waiters, wasConnecting)
            }
            if wasConnecting {
                for continuation in waiters { continuation.resume(throwing: TransportError.cancelled) }
            }
        case .setup:
            break
        @unknown default:
            break
        }
    }

    /// Classifies an incoming server-initiated QUIC stream strictly by its first
    /// wire byte so dispatch never depends on `NWProtocolQUIC.Metadata` being
    /// populated synchronously right after `connection.start(queue:)`:
    /// - `0x06` (`ChannelKind.desktopKeyframeUni`): `[0x06][seq: u32 BE][len: u32 BE][payload]`
    /// - `0x53` (`SeWire.magic`): 3-byte `[0x53][version][kind]` channel header
    nonisolated enum InboundStreamRoute: Equatable, Sendable {
        case desktopKeyframeUni
        case channelHeader
        case unknown
    }

    nonisolated static func classifyInboundFirstByte(_ byte: UInt8) -> InboundStreamRoute {
        if byte == SeWire.ChannelKind.desktopKeyframeUni.rawValue {
            return .desktopKeyframeUni
        }
        if byte == SeWire.magic {
            return .channelHeader
        }
        return .unknown
    }

    private func handleInboundStream(_ connection: NWConnection) {
        connection.start(queue: queue)
        let token = currentGeneration()
        Task { [weak self] in
            guard let self else {
                connection.cancel()
                return
            }
            var registeredCore: SeQuicStreamCore?
            var cancelOnExit = true
            defer {
                if let core = registeredCore {
                    self.unregister(core)
                }
                if cancelOnExit {
                    connection.cancel()
                }
            }
            do {
                guard let firstByte = try await Self.readExactBytes(
                    connection,
                    count: 1,
                    timeout: .seconds(5)
                ).first else {
                    return
                }
                switch Self.classifyInboundFirstByte(firstByte) {
                case .desktopKeyframeUni:
                    let keyframe = try await Self.readDesktopKeyframeStream(
                        connection,
                        leadingByte: firstByte,
                        timeout: .seconds(10)
                    )
                    guard self.currentGeneration() == token else { return }
                    self.deliverKeyframe(sequence: keyframe.sequence, payload: keyframe.payload)
                case .channelHeader:
                    let rest = try await Self.readExactBytes(
                        connection,
                        count: SeWire.channelHeaderLength - 1,
                        timeout: .seconds(5)
                    )
                    var header = Data([firstByte])
                    header.append(rest)
                    let kind = try SeWire.decodeChannelHeader(header)
                    guard kind == .control else { return }
                    let core = SeQuicStreamCore(kind: kind, frameLimit: SeWire.maxFrameSize, queue: self.queue)
                    self.register(core)
                    registeredCore = core
                    core.attach(connection)
                    cancelOnExit = false
                    for await frame in core.frames {
                        self.handleControlFrame(frame, from: core)
                    }
                    connection.cancel()
                case .unknown:
                    HostLog.session.debug("se-wire inbound stream rejected unknown leading byte: \(firstByte, privacy: .public)")
                }
            } catch {
                HostLog.session.debug("se-wire inbound stream ended early: \(String(describing: error), privacy: .public)")
            }
        }
    }

    /// Read `[0x06][seq: u32 BE][len: u32 BE][payload]` to completion.
    ///
    /// When `leadingByte` has already been read by first-byte stream dispatch,
    /// it seeds the 9-byte header buffer before reading the remaining 8 bytes.
    /// The 32 MiB length cap is enforced by `SeWire.decodeDesktopKeyframeHeader`
    /// before any payload buffer is reserved.
    nonisolated static func readDesktopKeyframeStream(
        _ connection: NWConnection,
        leadingByte: UInt8? = nil,
        timeout: Duration
    ) async throws -> (sequence: UInt32, payload: Data) {
        try await withThrowingTaskGroup(of: (UInt32, Data).self) { group in
            group.addTask {
                var headerBytes = leadingByte.map { Data([$0]) } ?? Data()
                while headerBytes.count < SeWire.keyframeUniHeaderLength {
                    guard let chunk = try await receiveChunk(
                        connection,
                        maximumLength: SeWire.keyframeUniHeaderLength - headerBytes.count
                    ) else {
                        throw TransportError.streamClosed
                    }
                    headerBytes.append(chunk)
                }
                let header = try SeWire.decodeDesktopKeyframeHeader(headerBytes)
                var payload = Data()
                payload.reserveCapacity(header.payloadLength)
                payload.append(headerBytes.dropFirst(SeWire.keyframeUniHeaderLength))
                while payload.count < header.payloadLength {
                    guard let chunk = try await receiveChunk(
                        connection,
                        maximumLength: header.payloadLength - payload.count
                    ) else {
                        throw SeWire.KeyframeStreamError.incomplete(
                            expected: header.payloadLength,
                            received: payload.count
                        )
                    }
                    payload.append(chunk)
                }
                return (header.sequence, payload)
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
                throw TransportError.timeout("desktop keyframe")
            }
            defer { group.cancelAll() }
            guard let first = try await group.next() else {
                throw TransportError.streamClosed
            }
            return first
        }
    }

    /// Read exactly `count` bytes from an inbound stream within `timeout`.
    private nonisolated static func readExactBytes(
        _ connection: NWConnection,
        count: Int,
        timeout: Duration
    ) async throws -> Data {
        try await withThrowingTaskGroup(of: Data.self) { group in
            group.addTask {
                var collected = Data()
                collected.reserveCapacity(count)
                while collected.count < count {
                    guard let chunk = try await receiveChunk(
                        connection,
                        maximumLength: count - collected.count
                    ) else {
                        throw TransportError.streamClosed
                    }
                    collected.append(chunk)
                }
                return collected
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
                throw TransportError.timeout("inbound stream header")
            }
            defer { group.cancelAll() }
            guard let first = try await group.next() else {
                throw TransportError.streamClosed
            }
            return first
        }
    }

    /// Await one `receive` chunk of at most `maximumLength` bytes.
    private nonisolated static func receiveChunk(
        _ connection: NWConnection,
        maximumLength: Int
    ) async throws -> Data? {
        try await withCheckedThrowingContinuation { continuation in
            connection.receive(
                minimumIncompleteLength: 1,
                maximumLength: max(1, maximumLength)
            ) { content, _, isComplete, error in
                if let error {
                    continuation.resume(throwing: error)
                } else if let content, !content.isEmpty {
                    continuation.resume(returning: content)
                } else if isComplete {
                    continuation.resume(returning: nil)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    /// Deliver a completed IDR unless a newer one already completed.
    /// Internal (not private) so tests can pin the stale-sequence gate.
    func deliverKeyframe(sequence: UInt32, payload: Data) {
        let handlers: [@Sendable (Data) -> Void] = lock.withLock {
            if let latest = latestKeyframeSequence,
               !SeWireDatagramReassembler.isNewer(sequence, than: latest) {
                return []
            }
            latestKeyframeSequence = sequence
            lastInboundAt = .now
            return Array(datagramHandlers.values)
        }
        for handler in handlers { handler(payload) }
    }

    private func register(_ core: SeQuicStreamCore) {
        lock.withLock { openStreams[ObjectIdentifier(core)] = core }
    }

    func unregister(_ core: SeQuicStreamCore) {
        lock.withLock { _ = openStreams.removeValue(forKey: ObjectIdentifier(core)) }
    }

    private func currentGeneration() -> Int {
        lock.withLock { generation }
    }

    private func waitUntilReady(timeout: Duration, token: Int) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let alreadySettled: Result<Void, Error>? = lock.withLock {
                guard generation == token else { return .failure(TransportError.cancelled) }
                switch state {
                case .ready: return .success(())
                case .failed(let message): return .failure(TransportError.timeout(message))
                case .cancelled, .revoked: return .failure(TransportError.cancelled)
                case .idle, .connecting:
                    // Exactly one of ready / failed / cancelled / timeout resumes
                    // this waiter: every one of those paths drains `readyWaiters`
                    // under the lock, so it can never be resumed twice.
                    readyWaiters.append(continuation)
                    return nil
                }
            }
            if let alreadySettled {
                continuation.resume(with: alreadySettled)
                return
            }
            Task { [weak self] in
                try? await Task.sleep(for: timeout)
                self?.timeoutReady(token: token)
            }
        }
    }

    private func timeoutReady(token: Int) {
        let stillConnecting: Bool = lock.withLock { generation == token && state == .connecting }
        guard stillConnecting else { return }
        fail(token: token, message: "QUIC handshake timed out", state: .failed("QUIC handshake timed out"))
    }

    // MARK: Authentication

    private func authenticate(token: Int) async throws {
        let core = try await openStream(kind: .control)
        let accepted: Bool = lock.withLock {
            guard generation == token else { return false }
            controlStream = core
            return true
        }
        guard accepted else {
            core.cancel()
            throw TransportError.cancelled
        }
        let auth: [String: Any] = [
            "type": "auth",
            "token": credentials.bearer ?? "",
            "client": "ios",
            "binaryTerminal": true
        ]
        try await core.sendText(String(decoding: try SeWireJSON.data(from: auth), as: UTF8.self))
        let deadline = ContinuousClock.now.advanced(by: configuration.authTimeout)
        while true {
            let remaining = max(.milliseconds(1), ContinuousClock.now.duration(to: deadline))
            guard let frame = try await core.nextFrame(timeout: remaining) else {
                throw TransportError.timeout("auth")
            }
            switch frame.type {
            case .close:
                let failure = closeError(from: frame)
                if case .closed(let code, _) = failure, code == "DEVICE_REVOKED" {
                    emit(.revoked(message: closeMessage(frame.payload)))
                    throw TransportError.pinRejected
                }
                throw failure
            case .text:
                guard let object = SeWireJSON.object(from: frame.payload) else { continue }
                let type = object["type"] as? String
                if type == "auth_ok" {
                    touchActivity()
                    startControlReader(core: core, token: token)
                    startLiveness(core: core, token: token)
                    emit(.authOk)
                    return
                }
                if let code = object["code"] as? String {
                    if code == "DEVICE_REVOKED" {
                        emit(.revoked(message: object["message"] as? String ?? code))
                        revoke()
                        throw TransportError.pinRejected
                    }
                    emit(.authFailed(code: code, message: object["message"] as? String ?? code))
                    throw TransportError.closed(code: code, message: object["message"] as? String ?? code)
                }
            case .binary, .ping, .pong:
                continue
            }
        }
    }

    /// Continuously drain frames on the authenticated control stream so
    /// server `Pong` replies, inbound `Ping` probes, and `DEVICE_REVOKED`
    /// close notices are delivered promptly.
    private func startControlReader(core: SeQuicStreamCore, token: Int) {
        let previous: Task<Void, Never>? = lock.withLock {
            let old = controlReaderTask
            controlReaderTask = nil
            return old
        }
        previous?.cancel()
        let task = Task { [weak self] in
            for await frame in core.frames {
                guard let self, !Task.isCancelled else { return }
                guard self.currentGeneration() == token else { return }
                self.handleControlFrame(frame, from: core)
            }
            guard let self, !Task.isCancelled else { return }
            if self.currentGeneration() == token {
                self.fail(token: token, message: "control stream closed", state: .failed("control stream closed"))
            }
        }
        let installed: Bool = lock.withLock {
            guard generation == token else { return false }
            controlReaderTask = task
            return true
        }
        if !installed { task.cancel() }
    }

    /// Control-stream liveness watchdog: sends periodic pings and tolerates
    /// transient single-packet Wi-Fi/Tailscale jitter, tearing the transport
    /// down only on consecutive silent failures or hard stream closure.
    private func startLiveness(core: SeQuicStreamCore, token: Int) {
        let previous: Task<Void, Never>? = lock.withLock {
            let old = livenessTask
            livenessTask = nil
            if generation == token {
                consecutivePingFailures = 0
            }
            return old
        }
        previous?.cancel()
        let interval = configuration.pingInterval
        let maxFailures = max(1, configuration.maxConsecutivePingFailures)
        let task = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard let self, !Task.isCancelled else { return }
                guard self.currentGeneration() == token else { return }
                let startedAt = ContinuousClock.now
                do {
                    try await self.ping()
                    self.resetConsecutivePingFailures(token: token)
                } catch {
                    guard !Task.isCancelled else { return }
                    if case TransportError.timeout = error {
                        // Any inbound frame on any channel after the ping started
                        // proves the QUIC connection is alive under load.
                        if self.hasInboundActivity(since: startedAt) {
                            self.resetConsecutivePingFailures(token: token)
                            continue
                        }
                        let failures = self.incrementConsecutivePingFailures(token: token)
                        if failures < maxFailures {
                            HostLog.session.info("se-wire control ping timed out (\(failures, privacy: .public)/\(maxFailures, privacy: .public)); keeping QUIC transport")
                            continue
                        }
                    }
                    HostLog.session.error("se-wire control ping failed (\(String(describing: error), privacy: .public)); tearing transport down")
                    self.fail(token: token, message: "control ping timed out", state: .failed("control ping timed out"))
                    return
                }
            }
        }
        let installed: Bool = lock.withLock {
            guard generation == token else { return false }
            livenessTask = task
            return true
        }
        if !installed { task.cancel() }
    }

    private func resetConsecutivePingFailures(token: Int) {
        lock.withLock {
            guard generation == token else { return }
            consecutivePingFailures = 0
        }
    }

    private func incrementConsecutivePingFailures(token: Int) -> Int {
        lock.withLock {
            guard generation == token else { return 0 }
            consecutivePingFailures += 1
            return consecutivePingFailures
        }
    }

    private func touchActivity() {
        lock.withLock { lastInboundAt = .now }
    }

    private func hasInboundActivity(since instant: ContinuousClock.Instant) -> Bool {
        lock.withLock {
            guard let lastInboundAt else { return false }
            return lastInboundAt >= instant
        }
    }

    // MARK: Control

    func sendControl(_ object: [String: Any]) async throws {
        let core = try controlStreamOrThrow()
        try await core.sendText(String(decoding: try SeWireJSON.data(from: object), as: UTF8.self))
    }

    /// Phase 3B: send one JSON object over the AUTHENTICATED control stream.
    /// Thin alias of `sendControl` kept for the dual-path owner so call sites
    /// read as "control JSON" (`client_hello`, `path_switch`); throws
    /// `notReady` until the control stream has authenticated.
    func sendControlJSON(_ payload: [String: Any]) async throws {
        try await sendControl(payload)
    }

    /// Phase 3B: fire-and-forget `0x13 PathProbe` datagram (11 bytes).
    /// The host echoes it as `0x14 PathAck` with its measured RTT.
    func sendPathProbe(nonce: UInt64, candidateIdx: UInt16) {
        sendDatagramPacket(SePathProbe(nonce: nonce, candidateIdx: candidateIdx).encode())
    }

    /// Phase 3B: reply to an inbound `0x13 PathProbe` with `0x14 PathAck`
    /// echoing the nonce/candidateIdx and carrying `rttUs`.
    func sendPathAck(nonce: UInt64, candidateIdx: UInt16, rttUs: UInt32) {
        sendDatagramPacket(SePathAck(nonce: nonce, candidateIdx: candidateIdx, rttUs: rttUs).encode())
    }

    /// Round-trip one ping frame; `TransportError.timeout` after `pingTimeout`.
    /// Registers the pending slot BEFORE transmitting the ping frame so a fast
    /// LAN pong arriving before the waiter task runs is never dropped.
    func ping() async throws {
        let core = try controlStreamOrThrow()
        let started = ContinuousClock.now
        let slot = PendingPingSlot()
        let nonce: UInt64 = try lock.withLock {
            guard state == .ready else { throw TransportError.notReady }
            nextPingNonce &+= 1
            let n = nextPingNonce
            pendingPings[n] = slot
            return n
        }
        do {
            try await core.sendFrame(.ping, payload: Self.pingPayload(nonce))
        } catch {
            let removed = lock.withLock { pendingPings.removeValue(forKey: nonce) }
            removed?.resolve(.failure(error))
            throw error
        }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                try await slot.wait()
            }
            group.addTask {
                try await Task.sleep(for: self.configuration.pingTimeout)
                throw TransportError.timeout("ping")
            }
            do {
                try await group.next()
                group.cancelAll()
                let elapsed = started.duration(to: .now)
                let handler = lock.withLock { pingRTTHandler }
                handler?(elapsed)
            } catch {
                group.cancelAll()
                let removed = lock.withLock { pendingPings.removeValue(forKey: nonce) }
                removed?.resolve(.failure(error))
                throw error
            }
        }
    }

    nonisolated static func pingPayload(_ nonce: UInt64) -> Data {
        withUnsafeBytes(of: nonce.bigEndian) { Data($0) }
    }

    nonisolated static func pingNonce(from payload: Data) -> UInt64? {
        guard payload.count == 8 else { return nil }
        return payload.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self) }.bigEndian
    }

    /// Minimum cooldown between on-demand liveness probes (e.g. triggered by
    /// consecutive `HostHTTP` QUIC RPC timeouts) so bursty failures coalesce
    /// into a single immediate control-stream ping.
    nonisolated static let onDemandProbeCooldown: Duration = .seconds(2)

    /// Pure gate deciding whether an on-demand liveness probe should launch.
    /// Exposed for unit tests to verify readiness, re-entrancy, and cooldown
    /// throttling without a live QUIC stack.
    nonisolated static func shouldRunOnDemandLivenessProbe(
        isReady: Bool,
        hasControlStream: Bool,
        isProbeInFlight: Bool,
        lastProbeAt: ContinuousClock.Instant?,
        now: ContinuousClock.Instant,
        cooldown: Duration = onDemandProbeCooldown
    ) -> Bool {
        guard isReady, hasControlStream, !isProbeInFlight else { return false }
        if let lastProbeAt, lastProbeAt.duration(to: now) < cooldown {
            return false
        }
        return true
    }

    /// Immediately send one control-stream ping when `state == .ready` and a
    /// control stream exists (re-entrancy guarded and throttled to at most once
    /// per `onDemandProbeCooldown`). If the ping times out with no inbound
    /// activity on the transport, tears the half-dead connection down via
    /// `fail(...)` so callers switch to HTTP and trigger reconnect quickly.
    func probeLivenessNow() {
        _ = triggerOnDemandLivenessProbe(now: .now)
    }

    @discardableResult
    func triggerOnDemandLivenessProbe(now: ContinuousClock.Instant = .now) -> Bool {
        let token: Int? = lock.withLock {
            guard Self.shouldRunOnDemandLivenessProbe(
                isReady: state == .ready,
                hasControlStream: controlStream != nil,
                isProbeInFlight: isOnDemandProbeInFlight,
                lastProbeAt: lastOnDemandProbeAt,
                now: now,
                cooldown: Self.onDemandProbeCooldown
            ) else {
                return nil
            }
            isOnDemandProbeInFlight = true
            lastOnDemandProbeAt = now
            return generation
        }
        guard let token else {
            HostLog.session.debug("se-wire on-demand liveness probe skipped (not ready, in flight, or throttled)")
            return false
        }
        HostLog.session.info("se-wire on-demand liveness probe triggered")
        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                self.lock.withLock {
                    if self.generation == token {
                        self.isOnDemandProbeInFlight = false
                        self.onDemandProbeTask = nil
                    }
                }
            }
            guard !Task.isCancelled, self.currentGeneration() == token else { return }
            let startedAt = ContinuousClock.now
            do {
                try await self.ping()
                self.resetConsecutivePingFailures(token: token)
                HostLog.session.info("se-wire on-demand liveness probe succeeded")
            } catch {
                guard !Task.isCancelled, self.currentGeneration() == token else { return }
                if case TransportError.timeout = error {
                    if self.hasInboundActivity(since: startedAt) {
                        self.resetConsecutivePingFailures(token: token)
                        HostLog.session.info("se-wire on-demand liveness ping timed out, but inbound activity proves QUIC transport is alive")
                        return
                    }
                    let maxFailures = max(1, self.configuration.maxConsecutivePingFailures)
                    let failures = self.incrementConsecutivePingFailures(token: token)
                    HostLog.session.error("se-wire on-demand control ping timed out (\(failures, privacy: .public)/\(maxFailures, privacy: .public)) with no inbound activity; tearing transport down")
                } else {
                    HostLog.session.error("se-wire on-demand control ping failed (\(String(describing: error), privacy: .public)); tearing transport down")
                }
                self.fail(token: token, message: "control ping timed out", state: .failed("control ping timed out"))
            }
        }
        let installed: Bool = lock.withLock {
            guard generation == token else { return false }
            if isOnDemandProbeInFlight {
                onDemandProbeTask = task
            }
            return true
        }
        if !installed { task.cancel() }
        return true
    }

    /// Control-stream liveness for channel owners that need a quick verdict.
    /// A ping timeout is `.unknown` (the path may be waking, not dead); a
    /// torn-down transport is `.dead`. Never blocks longer than `pingTimeout`.
    func probeLiveness() async -> TransportLiveness {
        guard isReady else { return .dead }
        do {
            try await ping()
            return .alive
        } catch let error as TransportError {
            if case .timeout = error { return .unknown }
            return .dead
        } catch {
            return .unknown
        }
    }

    private func controlStreamOrThrow() throws -> SeQuicStreamCore {
        try lock.withLock {
            guard let controlStream, state == .ready else { throw TransportError.notReady }
            return controlStream
        }
    }

    // MARK: Streams

    /// Extract a new bidirectional QUIC stream from the multiplexed group and
    /// write its 3-byte channel header. One stream per channel / RPC.
    func openStream(kind: SeWire.ChannelKind) async throws -> SeQuicStreamCore {
        let (currentGroup, token): (NWConnectionGroup, Int) = try lock.withLock {
            guard state == .ready, let group else { throw TransportError.notReady }
            return (group, generation)
        }
        let core = SeQuicStreamCore(
            kind: kind,
            frameLimit: Self.frameLimit(for: kind),
            queue: queue,
            onActivity: { [weak self] in self?.touchActivity() }
        )
        register(core)
        // `extract` opens a new bidirectional QUIC stream on the multiplex group.
        let streamOptions = NWProtocolQUIC.Options(alpn: [SeWire.alpn])
        streamOptions.direction = .bidirectional
        streamOptions.isDatagram = false
        guard let connection = currentGroup.extract(connectionTo: nil, using: streamOptions) else {
            unregister(core)
            throw TransportError.notReady
        }
        connection.stateUpdateHandler = { [weak core] newState in
            switch newState {
            case .failed, .cancelled: core?.markClosed()
            default: break
            }
        }
        connection.start(queue: queue)
        core.attach(connection)
        do {
            try await core.sendRaw(SeWire.encodeChannelHeader(kind))
        } catch {
            core.cancel()
            unregister(core)
            throw error
        }
        guard currentGeneration() == token else {
            core.cancel()
            unregister(core)
            throw TransportError.cancelled
        }
        return core
    }

    /// Long-lived channel for ACP, terminal or desktop.
    func openChannel(_ kind: SeWire.ChannelKind) async throws -> SeQuicChannelStream {
        SeQuicChannelStream(core: try await openStream(kind: kind), kind: kind, transport: self)
    }

    nonisolated static func frameLimit(for kind: SeWire.ChannelKind) -> Int {
        kind == .desktop ? SeWire.maxDesktopFrameSize : SeWire.maxFrameSize
    }

    // MARK: HTTP-over-QUIC RPC

    /// One request per bidirectional stream; no head-of-line blocking against
    /// any other channel. Mirrors `HostHTTP`: credentials and Origin headers
    /// are applied, access failures are classified from the status/body.
    func httpRpc(
        method: String,
        path: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        timeout: Duration = .seconds(20)
    ) async throws -> SeWireRpcResponse {
        do {
            return try await httpRpcExchange(method: method, path: path, headers: headers, body: body, timeout: timeout)
        } catch {
            let mapped = Self.transportError(from: error)
            if case .timeout? = mapped as? TransportError {
                HostLog.session.error("se-wire QUIC rpc \(method, privacy: .public) \(path, privacy: .public) timed out")
            }
            throw mapped
        }
    }

    /// Stream-level failures (`SeQuicStreamCore.StreamError`) must never leak
    /// to callers: they are not classified by the HTTP fallback policy and
    /// surface in the UI as a raw "StreamError error 2".
    nonisolated static func transportError(from error: Error) -> Error {
        guard let stream = error as? SeQuicStreamCore.StreamError else { return error }
        switch stream {
        case .timeout: return TransportError.timeout("rpc")
        case .closed, .malformed: return TransportError.streamClosed
        }
    }

    /// Default `content-type: application/json` for HTTP-over-QUIC requests
    /// carrying a non-empty JSON-shaped body (`{` or `[` after leading ASCII
    /// whitespace) when the caller did not already specify `Content-Type`
    /// (case-insensitively). Explicit media types, binary/non-JSON payloads,
    /// empty bodies, and non-mutation methods are left untouched.
    nonisolated static func normalizedRpcHeaders(
        method: String,
        headers: [String: String],
        body: Data?
    ) -> [String: String] {
        var normalized = headers
        let hasContentType = headers.keys.contains {
            $0.caseInsensitiveCompare("content-type") == .orderedSame
        }
        guard !hasContentType else { return normalized }
        let upperMethod = method.uppercased()
        guard upperMethod == "POST" || upperMethod == "PUT" || upperMethod == "PATCH" else {
            return normalized
        }
        guard let body, !body.isEmpty else { return normalized }
        let firstNonWhitespace = body.first { byte in
            byte != 0x20 && byte != 0x09 && byte != 0x0A && byte != 0x0C && byte != 0x0D
        }
        if firstNonWhitespace == UInt8(ascii: "{") || firstNonWhitespace == UInt8(ascii: "[") {
            normalized["content-type"] = "application/json"
        }
        return normalized
    }

    private func httpRpcExchange(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeout: Duration
    ) async throws -> SeWireRpcResponse {
        let core = try await openStream(kind: .httpRpc)
        defer {
            core.cancel()
            unregister(core)
        }
        var requestHeaders = Self.normalizedRpcHeaders(method: method, headers: headers, body: body)
        let hasAuthorization = requestHeaders.keys.contains {
            $0.caseInsensitiveCompare("authorization") == .orderedSame
        }
        if let bearer = credentials.bearer, !bearer.isEmpty, !hasAuthorization {
            requestHeaders["authorization"] = "Bearer \(bearer)"
        }
        let hasOrigin = requestHeaders.keys.contains {
            $0.caseInsensitiveCompare("origin") == .orderedSame
        }
        if !hasOrigin {
            requestHeaders["origin"] = origin.originString
        }
        let meta = SeWireHttpRequestMeta(method: method, path: path, headers: requestHeaders)
        try await core.sendRaw(SeWireRpc.encodeRequest(meta, body: body))

        guard let metaFrame = try await core.nextFrame(timeout: timeout) else {
            throw TransportError.timeout("rpc meta")
        }
        if metaFrame.type == .close { throw closeError(from: metaFrame) }
        let responseMeta = try SeWireRpc.decodeResponseMeta(from: metaFrame)
        var responseBody = Data()
        while true {
            guard let frame = try await core.nextFrame(timeout: timeout) else {
                throw TransportError.timeout("rpc body")
            }
            switch frame.type {
            case .binary, .text:
                responseBody.append(frame.payload)
            case .ping:
                try await core.sendFrame(.pong, payload: frame.payload)
            case .pong:
                continue
            case .close:
                touchActivity()
                return SeWireRpcResponse(status: responseMeta.status, headers: responseMeta.headers, body: responseBody)
            }
        }
    }

    // MARK: Datagrams

    /// Fire-and-forget pointer datagram (kind 0x11).
    func sendDatagramPointer(_ payload: Data) {
        let packet = SeWireDatagram.encode(kind: .desktopPointer, sequence: 0, chunkIndex: 0, chunkTotal: 1, payload: payload)
        sendDatagramPacket(packet)
    }

    /// Split a desktop frame into `desktopFrameChunk` datagrams and send all.
    func sendDatagramFrame(_ payload: Data) {
        let (ready, sequence, budget): (Bool, UInt32, Int) = lock.withLock {
            guard state == .ready, group != nil else { return (false, 0, 0) }
            datagramSequence &+= 1
            return (true, datagramSequence, configuration.datagramChunkBudget)
        }
        guard ready else { return }
        for packet in SeWireDatagram.chunk(kind: .desktopFrameChunk, sequence: sequence, payload: payload, payloadBudget: budget) {
            sendDatagramPacket(packet)
        }
    }

    private func openDatagramChannelIfSupported(token: Int) {
        guard descriptor.datagrams else { return }
        let currentGroup: NWConnectionGroup? = lock.withLock {
            guard generation == token, state == .ready else { return nil }
            return group
        }
        guard let currentGroup else { return }
        let dgOptions = NWProtocolQUIC.Options(alpn: [SeWire.alpn])
        dgOptions.isDatagram = true
        guard let dgConn = currentGroup.extract(connectionTo: nil, using: dgOptions) else { return }
        let installed: Bool = lock.withLock {
            guard generation == token, state == .ready else { return false }
            datagramConnection = dgConn
            return true
        }
        guard installed else {
            dgConn.cancel()
            return
        }
        dgConn.start(queue: queue)
        receiveNextDatagram(on: dgConn, token: token)
    }

    private func receiveNextDatagram(on dgConn: NWConnection, token: Int) {
        dgConn.receiveMessage { [weak self] content, _, _, error in
            guard let self else { return }
            if let content, !content.isEmpty {
                self.ingestDatagram(content)
            }
            let stillActive: Bool = self.lock.withLock {
                self.generation == token && self.datagramConnection === dgConn && self.state == .ready
            }
            if error == nil, stillActive {
                self.receiveNextDatagram(on: dgConn, token: token)
            }
        }
    }

    private func sendDatagramPacket(_ packet: Data) {
        guard let dgConn = lock.withLock({ state == .ready ? datagramConnection : nil }) else { return }
        dgConn.send(content: packet, completion: .contentProcessed { _ in })
    }

    /// Feed one received datagram through the reassembler; completed frames
    /// are delivered to `observeDatagramFrames` handlers.
    func ingestDatagram(_ data: Data) {
        if data.first == SeWire.DatagramKind.desktopFrameFec.rawValue {
            // `0x15` parity packets share the datagram kind space but not the
            // chunk header layout: decode them as FEC and hand them to the
            // reassembler so a single lost chunk is rebuilt transparently and
            // recovered frames emit through `observeDatagramFrames`.
            guard let packet = SeWireFecPacket.decode(data) else { return }
            let (event, handlers): (SeWireDatagramReassembler.Event?, [@Sendable (Data) -> Void]) = lock.withLock {
                let event = reassembler.ingestFec(packet)
                return (event, Array(datagramHandlers.values))
            }
            if case .completed(_, let payload) = event {
                for handler in handlers { handler(payload) }
            }
            return
        }
        if data.first == SeWire.DatagramKind.pathProbe.rawValue {
            // `0x13` probe: echo `0x14` at once so the peer's liveness gate
            // measures the real round trip, never a delayed control-stream hop.
            guard let probe = SePathProbe.decode(data) else { return }
            sendPathAck(nonce: probe.nonce, candidateIdx: probe.candidateIdx, rttUs: 0)
            return
        }
        if data.first == SeWire.DatagramKind.pathAck.rawValue {
            // `0x14` reply: hand to the dual-path owner, which owns the
            // nonce -> probe-time table needed to derive the RTT.
            guard let ack = SePathAck.decode(data) else { return }
            let handlers: [@Sendable (SePathAck) -> Void] = lock.withLock { Array(pathAckHandlers.values) }
            for handler in handlers { handler(ack) }
            return
        }
        // T14/T15 media datagrams share the kind byte space but have their own
        // fixed layouts (never chunked): decode and dispatch before the chunk
        // decoder can mis-parse them.
        if data.first == SeWire.DatagramKind.desktopAudio.rawValue {
            guard let packet = SeDesktopAudioPacket.decode(data) else { return }
            let handlers: [@Sendable (SeDesktopMediaDatagram) -> Void] = lock.withLock { Array(mediaDatagramHandlers.values) }
            for handler in handlers { handler(.audio(packet)) }
            return
        }
        if data.first == SeWire.DatagramKind.desktopCursor.rawValue {
            guard let packet = SeDesktopCursorPacket.decode(data) else { return }
            let handlers: [@Sendable (SeDesktopMediaDatagram) -> Void] = lock.withLock { Array(mediaDatagramHandlers.values) }
            for handler in handlers { handler(.cursor(packet)) }
            return
        }
        guard let datagram = SeWireDatagram.decode(data) else { return }
        switch datagram.kind {
        case .desktopFrameChunk:
            let (event, handlers): (SeWireDatagramReassembler.Event?, [@Sendable (Data) -> Void]) = lock.withLock {
                let event = reassembler.ingest(datagram)
                return (event, Array(datagramHandlers.values))
            }
            if case .completed(_, let payload) = event {
                for handler in handlers { handler(payload) }
            }
        case .desktopPointer:
            // Pointer input is client -> host only; ignore inbound.
            break
        case .desktopFrameFec:
            // Handled above; never reached here.
            break
        case .pathProbe, .pathAck, .desktopAudio, .desktopCursor:
            // Handled above (fixed-layout datagrams); never reached here.
            break
        }
    }

    // MARK: Path migration

    /// The QUIC connection migrates paths on its own. Owners that observe the
    /// group through this hook get informational events (e.g. to log or to
    /// re-probe liveness after a Wi-Fi <-> cellular switch).
    func notePathEvent(_ event: PathEvent) {
        let handlers: [@Sendable (PathEvent) -> Void] = lock.withLock { Array(pathHandlers.values) }
        for handler in handlers { handler(event) }
    }

    // MARK: Control frame dispatch

    private func handleControlFrame(_ frame: SeWireFrame, from core: SeQuicStreamCore) {
        touchActivity()
        switch frame.type {
        case .ping:
            core.sendFrame(.pong, payload: frame.payload) { _ in }
            emit(.ping)
        case .pong:
            if let nonce = Self.pingNonce(from: frame.payload) {
                let slot: PendingPingSlot? = lock.withLock {
                    pendingPings.removeValue(forKey: nonce)
                }
                slot?.resolve(.success(()))
            }
            emit(.pong)
        case .text:
            guard let object = SeWireJSON.object(from: frame.payload) else { return }
            switch object["type"] as? String {
            case "auth_ok": emit(.authOk)
            case "revoked", "device_revoked":
                emit(.revoked(message: object["message"] as? String ?? "DEVICE_REVOKED"))
            case "generation_changed":
                emit(.generationChanged)
            case SePunchCandidates.messageType:
                // Phase 3B: relay-pushed direct addresses for the race.
                if let punch = SePunchCandidates.from(object: object) {
                    emit(.punchCandidates(punch.candidates))
                }
            case "client_hello_ok":
                emit(.clientHelloOk)
            case let type?: emit(.unknown(type: type))
            default: emit(.unknown(type: "unknown"))
            }
        case .close:
            let code = closeCode(frame.payload) ?? "CLOSED"
            emit(.closed(code: code, message: closeMessage(frame.payload)))
        case .binary:
            break
        }
    }

    private func emit(_ event: ControlEvent) {
        let handlers: [@Sendable (ControlEvent) -> Void] = lock.withLock {
            lastInboundAt = .now
            return Array(controlHandlers.values)
        }
        for handler in handlers { handler(event) }
    }

    private func closeError(from frame: SeWireFrame) -> TransportError {
        .closed(code: closeCode(frame.payload) ?? "CLOSED", message: closeMessage(frame.payload))
    }

    private func closeCode(_ payload: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] else { return nil }
        return object["code"] as? String
    }

    private func closeMessage(_ payload: Data) -> String {
        guard let object = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] else { return "" }
        return object["message"] as? String ?? ""
    }

    private func errorState(for error: Error) -> State {
        if case TransportError.pinRejected = error { return .revoked }
        return .failed(describe(error))
    }

    private func describe(_ error: Error) -> String {
        if let transport = error as? TransportError {
            switch transport {
            case .timeout(let what): return "timed out (\(what))"
            case .closed(let code, let message): return "closed (\(code)) \(message)"
            case .pinRejected: return "certificate pin rejected"
            case .notReady: return "transport not ready"
            case .badDescriptor(let why): return "bad descriptor: \(why)"
            case .streamClosed: return "stream closed"
            case .cancelled: return "cancelled"
            }
        }
        return String(describing: error)
    }
}

// MARK: - Dual-path path telemetry (Phase 3B)

/// Which path the application channels are bound to right now, for the UI
/// badge. Kept beside `ConnectionTelemetry` (which only knows QUIC vs WS)
/// so the badge can show "LAN 12ms" vs "Relay 85ms" without touching that
/// type's public surface.
nonisolated enum SePathTelemetry: Equatable, Sendable {
    /// Bound to the persistent relay. `rttUs` is the latest relay ping RTT.
    case relay(rttUs: UInt32?)
    /// Bound to a confirmed direct path with its live RTT.
    case direct(kind: SeWireTransportCandidateKind, addr: String, rttUs: UInt32?)

    /// Short badge label, e.g. "Relay", "LAN", "Tailnet", "P2P".
    var label: String {
        switch self {
        case .relay: return "Relay"
        case .direct(let kind, _, _):
            switch kind {
            case .lan: return "LAN"
            case .tailnet: return "Tailnet"
            case .p2p: return "P2P"
            case .relay: return "Relay"
            }
        }
    }

    var isDirect: Bool {
        if case .direct = self { return true }
        return false
    }

    var rttUs: UInt32? {
        switch self {
        case .relay(let rtt), .direct(_, _, let rtt): return rtt
        }
    }

    /// "LAN · 12 ms" / "Relay" — the badge string the UI renders.
    var badge: String {
        if let rttUs, let ms = Int(exactly: rttUs / 1000) {
            return "\(label) · \(ms) ms"
        }
        return label
    }
}

// MARK: - Dual-path state machine (Phase 3B)

/// Pure, clock-injected state machine for the dual `NWConnectionGroup` race:
/// a persistent `groupRelay` plus a concurrent `groupP2P` across
/// LAN -> Tailnet -> P2P candidates.
///
/// It owns NO sockets and NO timers; `WorkspaceSession` feeds it probe
/// outcomes and timestamps and acts on the `Action`s it returns. That keeps
/// every rule below unit-testable without a QUIC stack:
///   * Ladder: `.lan` -> `.tailnet` -> `.p2p` (skip `.p2p` at once when the
///     NAT is symmetric) -> `.relay` as the persistent fallback.
///   * Promotion: 3 confirmed `PathAck`s for the active candidate.
///   * Fast fallback: on the direct path, probe every 500 ms; 2 consecutive
///     missed acks (~1 s) fall back to the warm relay immediately.
///   * Upgrade retry: on relay, retry every 30 s, or at once on a network
///     interface change.
nonisolated struct SeDualPathStateMachine: Equatable, Sendable {
    /// Which transport the application channels are bound to right now.
    nonisolated enum ActivePath: Equatable, Sendable {
        /// Bound to the persistent relay; `directCandidateIdx` is `nil`.
        case relay
        /// Bound to a confirmed direct candidate.
        case direct(kind: SeWireTransportCandidateKind, candidateIdx: UInt16, rttUs: UInt32)

        var isDirect: Bool {
            if case .direct = self { return true }
            return false
        }

        /// Kind of the active path (`.relay` when on the relay).
        var kindForTelemetry: SeWireTransportCandidateKind {
            if case .direct(let kind, _, _) = self { return kind }
            return .relay
        }

        /// RTT of the active direct path, if known.
        var rttUs: UInt32? {
            if case .direct(_, _, let rtt) = self { return rtt }
            return nil
        }
    }

    /// What the owner should do after feeding an event.
    nonisolated enum Action: Equatable, Sendable {
        /// Nothing to do.
        case none
        /// Probe `candidateIdx` on the direct transport now.
        case probe(candidateIdx: UInt16)
        /// Enough acks: rebind application channels to the direct path.
        case promoteDirect(kind: SeWireTransportCandidateKind, candidateIdx: UInt16, rttUs: UInt32)
        /// Direct path died: rebind back to the warm relay and arm the retry.
        case fallbackToRelay(reason: SePathSwitch.Reason)
        /// Start (or restart) the 30 s upgrade retry while on relay.
        case scheduleUpgradeRetry
        /// Cancel the 30 s retry timer (we are direct now).
        case cancelUpgradeRetry
    }

    struct Tuning: Equatable, Sendable {
        /// Acknowledgements required before a direct path is promoted.
        var acksToPromote: Int = 3
        /// Consecutive missed probes on the direct path before fallback (~1 s
        /// at a 500 ms probe cadence).
        var missesToFallback: Int = 2
        /// Upgrade retry cadence while on relay.
        var upgradeRetryInterval: Duration = .seconds(30)
        /// Direct-path probe cadence.
        var probeInterval: Duration = .milliseconds(500)
    }

    /// Ladder of candidates to race, already filtered and ordered.
    private(set) var ladder: [SeWireTransportCandidate]
    let tuning: Tuning
    private(set) var activePath: ActivePath = .relay
    /// Candidate currently being probed (index into `ladder`), if any.
    private(set) var probingCandidateIdx: UInt16?
    /// Ladder position of the candidate being probed, so the next rung is known.
    private var probingLadderPosition: Int?
    private(set) var consecutiveAcks = 0
    private(set) var consecutiveMisses = 0
    private(set) var lastAckRttUs: UInt32?
    /// Time of the last upgrade attempt (on relay).
    private(set) var lastUpgradeAttemptAt: Duration?
    /// Interface generation bumped on every `networkChanged`; lets tests
    /// assert an immediate re-probe was triggered by the change.
    private(set) var networkChangeCount = 0

    /// Build the ladder from the descriptor and relay-pushed candidates.
    ///
    /// Symmetric NAT drops `.p2p` IMMEDIATELY. Duplicates (same kind + addr)
    /// are collapsed, invalid entries dropped, and the ladder is ordered
    /// LAN -> Tailnet -> P2P so the best path is always raced first.
    init(
        descriptorCandidates: [SeWireTransportCandidate],
        punchCandidates: [SeWireTransportCandidate] = [],
        nat: String = "unknown",
        tuning: Tuning = Tuning()
    ) {
        var seen = Set<String>()
        var ordered: [SeWireTransportCandidate] = []
        let symmetric = nat.lowercased() == "symmetric"
        for candidate in descriptorCandidates + punchCandidates {
            guard candidate.kind.isDirect, candidate.isUsable else { continue }
            if symmetric && candidate.kind == .p2p { continue }
            let key = "\(candidate.kind.rawValue)|\(candidate.addr)"
            guard seen.insert(key).inserted else { continue }
            ordered.append(candidate)
        }
        ordered.sort { lhs, rhs in
            if lhs.kind.ladderRank != rhs.kind.ladderRank { return lhs.kind.ladderRank < rhs.kind.ladderRank }
            return lhs.addr < rhs.addr
        }
        self.ladder = ordered
        self.tuning = tuning
    }

    /// Convenience: build straight from a descriptor.
    init(descriptor: SeWireTransportDescriptor, punchCandidates: [SeWireTransportCandidate] = [], nat: String = "unknown", tuning: Tuning = Tuning()) {
        self.init(
            descriptorCandidates: descriptor.directCandidates,
            punchCandidates: punchCandidates,
            nat: nat,
            tuning: tuning
        )
    }

    var hasDirectCandidates: Bool { !ladder.isEmpty }
    var isOnDirect: Bool { activePath.isDirect }
    var isOnRelay: Bool { !activePath.isDirect }

    /// Candidate at a ladder index (the `candidateIdx` carried on the wire).
    func candidate(at idx: UInt16) -> SeWireTransportCandidate? {
        guard let position = Int(exactly: idx), position < ladder.count else { return nil }
        return ladder[position]
    }

    /// Begin the race: probe the first rung. Returns `.none` when no direct
    /// candidate exists (relay-only host, or symmetric NAT with only P2P).
    mutating func startRacing(now: Duration = .seconds(0)) -> Action {
        guard !ladder.isEmpty else { return .none }
        return beginProbing(ladderPosition: 0, now: now)
    }

    /// A network interface changed (Wi-Fi <-> Cellular). Always retries the
    /// ladder from the top: home Wi-Fi after cellular is exactly the LAN
    /// upgrade case. Returns the probe to send now.
    mutating func networkChanged(now: Duration = .seconds(0)) -> Action {
        networkChangeCount += 1
        consecutiveAcks = 0
        consecutiveMisses = 0
        guard !ladder.isEmpty else { return .none }
        if isOnRelay {
            // The interface change is an immediate, free retry: it never
            // waits for the 30 s cadence.
            return beginProbing(ladderPosition: 0, now: now)
        }
        // On the direct path, re-probe the active candidate at once so a
        // path that silently died across the interface change is detected
        // within one probe interval rather than after the full 30 s.
        return probeActiveOrRestart(now: now)
    }

    /// The 30 s timer fired while on relay. Probes only when the interval has
    /// elapsed (or no attempt has been made yet); returns `.none` otherwise
    /// so a spurious early wake is ignored.
    mutating func upgradeRetryTimerFired(now: Duration) -> Action {
        guard isOnRelay, !ladder.isEmpty else { return .none }
        if let last = lastUpgradeAttemptAt, now - last < tuning.upgradeRetryInterval {
            return .none
        }
        return beginProbing(ladderPosition: 0, now: now)
    }

    /// A direct candidate's transport finished connecting (auth_ok). Probing
    /// of that candidate starts; the acks still decide promotion.
    mutating func directTransportReady(candidateIdx: UInt16) -> Action {
        guard let position = Int(exactly: candidateIdx), position < ladder.count else { return .none }
        consecutiveAcks = 0
        consecutiveMisses = 0
        probingCandidateIdx = candidateIdx
        probingLadderPosition = position
        return .probe(candidateIdx: candidateIdx)
    }

    /// A `PathAck` arrived for `candidateIdx` with the measured RTT.
    ///
    /// Promotion needs `acksToPromote` consecutive acks for the SAME
    /// candidate. An ack for a different candidate than the one being probed
    /// is ignored (stale reply from an abandoned rung).
    mutating func ack(candidateIdx: UInt16, rttUs: UInt32) -> Action {
        guard probingCandidateIdx == candidateIdx else { return .none }
        consecutiveMisses = 0
        consecutiveAcks += 1
        lastAckRttUs = rttUs
        guard consecutiveAcks >= tuning.acksToPromote else { return .none }
        guard let candidate = candidate(at: candidateIdx) else { return .none }
        activePath = .direct(kind: candidate.kind, candidateIdx: candidateIdx, rttUs: rttUs)
        consecutiveAcks = 0
        return .promoteDirect(kind: candidate.kind, candidateIdx: candidateIdx, rttUs: rttUs)
    }

    /// A probe interval elapsed with no ack ("miss"). On the direct path,
    /// `missesToFallback` consecutive misses fall back to relay at once.
    /// While merely probing (not yet promoted), misses advance the ladder
    /// to the next rung instead, so an unreachable LAN address never blocks
    /// Tailnet/P2P.
    mutating func probeMissed() -> Action {
        guard isOnDirect else {
            // Still racing: give up on this rung, try the next one.
            return advanceLadder()
        }
        consecutiveAcks = 0
        consecutiveMisses += 1
        guard consecutiveMisses >= tuning.missesToFallback else {
            return probingCandidateIdx.map { .probe(candidateIdx: $0) } ?? .none
        }
        // Direct path is dead: fall back NOW to the warm relay. No reconnect
        // delay, and the owner keeps every live PTY/desktop session bound.
        return fallback(reason: .pathFailed)
    }

    /// The direct transport dropped (stream closed, group failed). This is
    /// an immediate fallback, independent of the miss counter.
    mutating func directTransportFailed() -> Action {
        guard isOnDirect || probingCandidateIdx != nil else { return .none }
        return fallback(reason: .pathFailed)
    }

    /// Every direct candidate failed while on relay: stay on relay and arm
    /// the 30 s / network-change retry.
    mutating func raceExhausted() -> Action {
        probingCandidateIdx = nil
        probingLadderPosition = nil
        consecutiveAcks = 0
        consecutiveMisses = 0
        guard isOnRelay else { return .none }
        return .scheduleUpgradeRetry
    }

    // MARK: Private

    private mutating func beginProbing(ladderPosition: Int, now: Duration) -> Action {
        guard ladderPosition < ladder.count, let idx = UInt16(exactly: ladderPosition) else {
            return raceExhausted()
        }
        probingLadderPosition = ladderPosition
        probingCandidateIdx = idx
        consecutiveAcks = 0
        consecutiveMisses = 0
        lastUpgradeAttemptAt = now
        return .probe(candidateIdx: idx)
    }

    private mutating func advanceLadder() -> Action {
        guard let position = probingLadderPosition, let now = lastUpgradeAttemptAt else { return .none }
        return beginProbing(ladderPosition: position + 1, now: now)
    }

    private mutating func probeActiveOrRestart(now: Duration) -> Action {
        if case .direct(_, let idx, _) = activePath {
            probingCandidateIdx = idx
            probingLadderPosition = Int(idx)
            consecutiveMisses = 0
            return .probe(candidateIdx: idx)
        }
        return beginProbing(ladderPosition: 0, now: now)
    }

    private mutating func fallback(reason: SePathSwitch.Reason) -> Action {
        let wasDirect = isOnDirect
        activePath = .relay
        probingCandidateIdx = nil
        probingLadderPosition = nil
        consecutiveAcks = 0
        consecutiveMisses = 0
        guard wasDirect else { return .scheduleUpgradeRetry }
        return .fallbackToRelay(reason: reason)
    }
}

/// Result of one `httpRpc` exchange.
nonisolated struct SeWireRpcResponse: Sendable {
    let status: Int
    let headers: [String: String]
    let body: Data
}

extension URL {
    /// `scheme://host[:port]` without path, query or fragment. Nonisolated
    /// mirror of `HostCredentials.originString` for the QUIC RPC headers.
    nonisolated var originString: String {
        guard let scheme = scheme?.lowercased(), let host = host() else { return absoluteString }
        if let port { return "\(scheme)://\(host):\(port)" }
        return "\(scheme)://\(host)"
    }
}

// MARK: - Stream core

/// One QUIC bidirectional stream: a serial reader feeding waiters / a frame
/// queue, and a serialized writer that preserves frame order.
nonisolated final class SeQuicStreamCore: @unchecked Sendable {
    nonisolated enum StreamError: Error, Sendable {
        case closed
        case malformed
        case timeout
    }

    let kind: SeWire.ChannelKind
    let frameLimit: Int
    let queue: DispatchQueue
    private let onActivity: (@Sendable () -> Void)?
    /// Bounds on the unread inbound frame queue. A consumer that stalls (e.g.
    /// a deadlocked chat store) must never balloon RAM: crossing either cap
    /// closes the stream so the channel cleanly reconnects and replays.
    /// 4096 frames accommodates 4ms PTY output bursts (~250 frames/s) across
    /// transient MainActor stalls while `maxQueuedBytes` caps total RAM at 16 MiB.
    static let maxQueuedFrames = 4096
    static let maxQueuedBytes = 16 * 1024 * 1024
    private let lock = NSLock()
    private var connection: NWConnection?
    private var decoder: SeWireFrameDecoder
    private var waiters: [StreamWaiter] = []
    private var sendWaiters: [SendWaiter] = []
    private var queued: [SeWireFrame] = []
    /// Byte total of `queued` payloads; kept alongside the array so the cap
    /// check is O(1) instead of a linear scan per frame.
    private var queuedBytes = 0
    private var closed = false
    private var failure: Error?
    private var writeTail: Task<Void, Never>?

    init(
        kind: SeWire.ChannelKind,
        frameLimit: Int,
        queue: DispatchQueue,
        onActivity: (@Sendable () -> Void)? = nil
    ) {
        self.kind = kind
        self.frameLimit = frameLimit
        self.queue = queue
        self.onActivity = onActivity
        self.decoder = SeWireFrameDecoder(limit: frameLimit)
    }

    var isClosed: Bool { lock.withLock { closed } }

    func attach(_ connection: NWConnection) {
        lock.withLock { self.connection = connection }
        receiveNext()
    }

    func cancel() {
        let (old, pending, pendingSends): (NWConnection?, [StreamWaiter], [SendWaiter]) = lock.withLock {
            closed = true
            let old = connection
            connection = nil
            let pending = waiters
            waiters.removeAll()
            let pendingSends = sendWaiters
            sendWaiters.removeAll()
            queued.removeAll()
            queuedBytes = 0
            writeTail?.cancel()
            writeTail = nil
            return (old, pending, pendingSends)
        }
        old?.cancel()
        for waiter in pending { waiter.resume(throwing: StreamError.closed) }
        for waiter in pendingSends { waiter.resume(throwing: StreamError.closed) }
    }

    func markClosed() {
        let (old, pending, pendingSends): (NWConnection?, [StreamWaiter], [SendWaiter]) = lock.withLock {
            guard !closed else { return (nil, [], []) }
            closed = true
            let old = connection
            connection = nil
            let pending = waiters
            waiters.removeAll()
            let pendingSends = sendWaiters
            sendWaiters.removeAll()
            return (old, pending, pendingSends)
        }
        old?.cancel()
        for waiter in pending { waiter.resume(throwing: StreamError.closed) }
        for waiter in pendingSends { waiter.resume(throwing: StreamError.closed) }
    }

    // MARK: Write

    func sendText(_ text: String) async throws {
        try await sendFrame(.text, payload: Data(text.utf8))
    }

    func sendFrame(_ type: SeWire.FrameType, payload: Data) async throws {
        try await sendRaw(SeWire.encodeFrame(type, payload: payload, limit: frameLimit))
    }

    func sendFrame(_ type: SeWire.FrameType, payload: Data, completion: @escaping @Sendable (Error?) -> Void) {
        do {
            enqueueSend(try SeWire.encodeFrame(type, payload: payload, limit: frameLimit), completion: completion)
        } catch {
            completion(error)
        }
    }

    func sendRaw(_ data: Data) async throws {
        let waiter = SendWaiter()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            waiter.install(continuation)
            let isClosed: Bool = lock.withLock {
                if closed { return true }
                sendWaiters.append(waiter)
                return false
            }
            if isClosed {
                waiter.resume(throwing: StreamError.closed)
                return
            }
            enqueueSend(data) { [weak self] error in
                self?.lock.withLock { self?.sendWaiters.removeAll { $0 === waiter } }
                if let error { waiter.resume(throwing: error) }
                else { waiter.resume() }
            }
        }
    }

    private func enqueueSend(_ data: Data, completion: @escaping @Sendable (Error?) -> Void) {
        let pending: (NWConnection, Task<Void, Never>?)? = lock.withLock {
            guard let connection, !closed else { return nil }
            return (connection, writeTail)
        }
        guard let pending else {
            completion(StreamError.closed)
            return
        }
        let target = pending.0
        let previous = pending.1
        let task = Task { [weak self] in
            await previous?.value
            guard let self else {
                completion(StreamError.closed)
                return
            }
            let stillOpen: Bool = self.lock.withLock { !self.closed && self.connection === target }
            guard stillOpen else {
                completion(StreamError.closed)
                return
            }
            target.send(content: data, completion: .contentProcessed { error in
                completion(error == nil ? nil : StreamError.closed)
            })
        }
        let installed: Bool = lock.withLock {
            guard !closed else { return false }
            writeTail = task
            return true
        }
        if !installed { task.cancel() }
    }

    // MARK: Read

    /// Next frame, or throws `StreamError.timeout` when `timeout` elapses with
    /// nothing arriving (the stream stays usable) and `StreamError.closed`
    /// when the peer ended the stream. A timed-out waiter is retracted so a
    /// late frame can never resume an abandoned continuation.
    func nextFrame(timeout: Duration) async throws -> SeWireFrame? {
        let waiter = StreamWaiter()
        return try await withThrowingTaskGroup(of: SeWireFrame?.self) { group in
            group.addTask { [self] in
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<SeWireFrame, Error>) in
                    waiter.install(continuation)
                    let settled: Result<SeWireFrame, Error>? = lock.withLock {
                        if let frame = queued.first {
                            queued.removeFirst()
                            queuedBytes -= frame.payload.count
                            return .success(frame)
                        }
                        if closed {
                            return .failure(failure ?? StreamError.closed)
                        }
                        waiters.append(waiter)
                        return nil
                    }
                    if let settled { waiter.resume(with: settled) }
                }
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
                throw StreamError.timeout
            }
            // Only the read task can complete normally (with a frame); the
            // timeout task always throws. So a normal `next()` is the frame.
            do {
                let next = try await group.next()
                group.cancelAll()
                return next ?? nil
            } catch {
                group.cancelAll()
                lock.withLock { waiters.removeAll { $0 === waiter } }
                waiter.abandon()
                throw error
            }
        }
    }

    /// Async sequence of frames until the stream closes. Bounded: when the
    /// consumer falls behind, only the newest frames are retained (the
    /// transport-level queue cap above is the hard backstop).
    var frames: AsyncStream<SeWireFrame> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1024)) { continuation in
            let task = Task { [weak self] in
                while let self, !Task.isCancelled {
                    do {
                        guard let frame = try await self.nextFrame(timeout: .seconds(3600)) else {
                            continuation.finish()
                            return
                        }
                        if case .enqueued = continuation.yield(frame) { continue }
                        continuation.finish()
                        return
                    } catch {
                        continuation.finish()
                        return
                    }
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Read a stream's leading 3-byte channel header (server-opened streams).
    nonisolated static func readChannelHeader(_ connection: NWConnection, timeout: Duration) async throws -> SeWire.ChannelKind {
        try await withThrowingTaskGroup(of: SeWire.ChannelKind.self) { group in
            group.addTask {
                try await withCheckedThrowingContinuation { continuation in
                    connection.receive(minimumIncompleteLength: SeWire.channelHeaderLength, maximumLength: SeWire.channelHeaderLength) { content, _, _, error in
                        if let error { continuation.resume(throwing: error); return }
                        guard let content else { continuation.resume(throwing: StreamError.closed); return }
                        do { continuation.resume(returning: try SeWire.decodeChannelHeader(content)) }
                        catch { continuation.resume(throwing: error) }
                    }
                }
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
                throw StreamError.timeout
            }
            guard let first = try await group.next() else { throw StreamError.timeout }
            group.cancelAll()
            return first
        }
    }

    private func receiveNext() {
        queue.async { [weak self] in
            guard let self else { return }
            let connection: NWConnection? = self.lock.withLock {
                guard !self.closed else { return nil }
                return self.connection
            }
            guard let connection else { return }
            connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] content, _, isComplete, error in
                guard let self else { return }
                if let content, !content.isEmpty {
                    self.ingest(content)
                }
                if error != nil {
                    self.lock.withLock { self.failure = StreamError.closed }
                    self.markClosed()
                    return
                }
                if isComplete {
                    self.markClosed()
                    return
                }
                self.receiveNext()
            }
        }
    }

    /// Decode inbound bytes into frames and hand them to waiters or the
    /// bounded queue. Internal (not private) so unit tests can drive the
    /// queue-overflow path without a live network connection.
    func ingest(_ data: Data) {
        let (frames, malformed): ([SeWireFrame], Bool) = lock.withLock {
            decoder.append(data)
            do {
                return (try decoder.drain(), false)
            } catch {
                return ([], true)
            }
        }
        if malformed {
            lock.withLock { failure = StreamError.malformed }
            markClosed()
            return
        }
        if !frames.isEmpty {
            onActivity?()
        }
        var overflowed = false
        for frame in frames {
            let waiter: StreamWaiter? = lock.withLock {
                guard !closed else { return nil }
                if let waiter = waiters.first {
                    waiters.removeFirst()
                    return waiter
                }
                queued.append(frame)
                queuedBytes += frame.payload.count
                if queued.count > Self.maxQueuedFrames || queuedBytes > Self.maxQueuedBytes {
                    overflowed = true
                }
                return nil
            }
            waiter?.resume(returning: frame)
        }
        if overflowed {
            // A stalled consumer must never balloon RAM: close the stream so
            // the owning channel reconnects and replays instead of queueing
            // unboundedly.
            HostLog.session.error("se-wire stream queue overflow; closing stream")
            lock.withLock { failure = StreamError.closed }
            markClosed()
        }
    }
}

/// One pending read. `resume` fires exactly once; `abandon` (on timeout)
/// disarms it so a late frame is queued for the next reader instead of
/// resuming a continuation that was already abandoned.
nonisolated final class StreamWaiter: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<SeWireFrame, Error>?

    func install(_ continuation: CheckedContinuation<SeWireFrame, Error>) {
        lock.withLock { self.continuation = continuation }
    }

    func resume(with result: Result<SeWireFrame, Error>) {
        let continuation: CheckedContinuation<SeWireFrame, Error>? = lock.withLock {
            let value = self.continuation
            self.continuation = nil
            return value
        }
        continuation?.resume(with: result)
    }

    func resume(returning frame: SeWireFrame) {
        resume(with: .success(frame))
    }

    func resume(throwing error: Error) {
        resume(with: .failure(error))
    }

    func abandon() {
        resume(throwing: SeQuicStreamCore.StreamError.timeout)
    }
}

/// One-shot send continuation gate so `cancel()` / `markClosed()` always resumes
/// every pending `sendRaw` caller and never deadlocks structured concurrency.
private nonisolated final class SendWaiter: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?
    private var settled: Result<Void, Error>?

    func install(_ continuation: CheckedContinuation<Void, Error>) {
        let early: Result<Void, Error>? = lock.withLock {
            if let settled { return settled }
            self.continuation = continuation
            return nil
        }
        if let early { continuation.resume(with: early) }
    }

    func resume() {
        resume(with: .success(()))
    }

    func resume(throwing error: Error) {
        resume(with: .failure(error))
    }

    private func resume(with result: Result<Void, Error>) {
        let continuation: CheckedContinuation<Void, Error>? = lock.withLock {
            guard settled == nil else { return nil }
            settled = result
            let value = self.continuation
            self.continuation = nil
            return value
        }
        continuation?.resume(with: result)
    }
}

// MARK: - Channel stream (public)

/// A long-lived multiplexed channel handed to ACP / terminal / desktop.
nonisolated final class SeQuicChannelStream: @unchecked Sendable {
    let core: SeQuicStreamCore
    let kind: SeWire.ChannelKind
    private let transport: SeQuicTransport?

    init(core: SeQuicStreamCore, kind: SeWire.ChannelKind, transport: SeQuicTransport?) {
        self.core = core
        self.kind = kind
        self.transport = transport
    }

    var isClosed: Bool { core.isClosed }

    func sendText(_ text: String) async throws {
        try await core.sendText(text)
    }

    func sendBinary(_ data: Data) async throws {
        try await core.sendFrame(.binary, payload: data)
    }

    func sendRaw(_ data: Data) async throws {
        try await core.sendRaw(data)
    }

    func sendFrame(_ type: SeWire.FrameType, payload: Data) async throws {
        try await core.sendFrame(type, payload: payload)
    }

    /// Next frame. `nil` is never returned for an open stream: a quiet stream
    /// throws `timeout`, a closed one throws `closed`.
    func receiveFrame(timeout: Duration = .seconds(3600)) async throws -> SeWireFrame? {
        try await core.nextFrame(timeout: timeout)
    }

    var frames: AsyncStream<SeWireFrame> {
        core.frames
    }

    /// Send a close frame then tear the stream down.
    func close() {
        core.sendFrame(.close, payload: Data()) { _ in }
        core.cancel()
        transport?.unregister(core)
    }
}

/// Single-shot ping waiter that tolerates a pong arriving BEFORE `wait()`
/// installs its continuation (common on direct LAN / Tailscale when `sendFrame`
/// yields across queues). Guaranteed to resume at most once.
nonisolated final class PendingPingSlot: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<Void, Error>?
    private var continuation: CheckedContinuation<Void, Error>?

    func resolve(_ outcome: Result<Void, Error>) {
        let waiter: CheckedContinuation<Void, Error>? = lock.withLock {
            guard result == nil else { return nil }
            result = outcome
            let pending = continuation
            continuation = nil
            return pending
        }
        waiter?.resume(with: outcome)
    }

    func wait() async throws {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                let immediate: Result<Void, Error>? = lock.withLock {
                    if let existing = result {
                        return existing
                    }
                    self.continuation = continuation
                    return nil
                }
                if let immediate {
                    continuation.resume(with: immediate)
                }
            }
        } onCancel: {
            self.resolve(.failure(CancellationError()))
        }
    }
}
