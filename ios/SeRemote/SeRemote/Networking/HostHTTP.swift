import Foundation

struct IpcResult<T: Decodable>: Decodable {
    let success: Bool
    let data: T?
    let error: String?
    let code: String?
}

/// Shared, mutable binding for a session's QUIC transport and active HTTP
/// origin. Every `HostHTTP` copy handed to a store holds the same box, so when
/// the session wins the 3 s QUIC connect race or switches active endpoints,
/// every store updates without being rebuilt.
nonisolated final class HostQuicBinding: @unchecked Sendable {
    nonisolated static let consecutiveTimeoutProbeThreshold = 2

    private let lock = NSLock()
    private var stored: SeQuicTransport?
    private var storedOrigin: URL
    private var consecutiveQuicTimeouts = 0

    init(origin: URL, transport: SeQuicTransport? = nil) {
        self.storedOrigin = origin
        self.stored = transport
    }

    var transport: SeQuicTransport? {
        get { lock.withLock { stored } }
        set {
            lock.withLock {
                if stored !== newValue {
                    consecutiveQuicTimeouts = 0
                }
                stored = newValue
            }
        }
    }

    var origin: URL {
        get { lock.withLock { storedOrigin } }
        set { lock.withLock { storedOrigin = newValue } }
    }

    /// Current consecutive QUIC RPC timeout count (diagnostics & tests).
    var currentConsecutiveQuicTimeouts: Int {
        lock.withLock { consecutiveQuicTimeouts }
    }

    /// Clear accumulated timeout count after any QUIC RPC response arrives.
    func recordQuicRpcSuccess() {
        lock.withLock {
            consecutiveQuicTimeouts = 0
        }
    }

    /// Increment consecutive QUIC RPC timeout count. Returns `true` (and resets
    /// the counter to `0`) once the threshold is reached.
    func recordQuicRpcTimeout(threshold: Int = consecutiveTimeoutProbeThreshold) -> Bool {
        lock.withLock {
            Self.advanceConsecutiveTimeoutCounter(&consecutiveQuicTimeouts, threshold: threshold)
        }
    }

    /// Record a QUIC RPC failure; only `SeQuicTransport.TransportError.timeout`
    /// advances the streak. Invokes `onTriggerProbe` when the threshold hits.
    @discardableResult
    func recordQuicRpcError(
        _ error: Error,
        threshold: Int = consecutiveTimeoutProbeThreshold,
        onTriggerProbe: () -> Void
    ) -> Bool {
        guard let transportError = error as? SeQuicTransport.TransportError,
              case .timeout = transportError else {
            return false
        }
        guard recordQuicRpcTimeout(threshold: threshold) else {
            return false
        }
        onTriggerProbe()
        return true
    }

    /// Pure threshold rule shared by runtime tracking and unit tests.
    nonisolated static func advanceConsecutiveTimeoutCounter(
        _ count: inout Int,
        threshold: Int = consecutiveTimeoutProbeThreshold
    ) -> Bool {
        let limit = max(1, threshold)
        count += 1
        if count >= limit {
            count = 0
            return true
        }
        return false
    }
}

struct HostHTTP: Sendable {
    /// Active HTTP origin backed by the shared binding so every store copy
    /// automatically follows active-origin switches.
    nonisolated var origin: URL { quicBinding.origin }
    let credentials: HostCredentials
    /// When set and connected, envelope/desktop requests ride one multiplexed
    /// QUIC connection. Any transport failure before the response falls back
    /// to HTTP transparently, so callers never see a protocol change.
    private let quicBinding: HostQuicBinding

    private var quic: SeQuicTransport? { quicBinding.transport }

    init(origin: URL, credentials: HostCredentials, quic: SeQuicTransport? = nil) {
        self.credentials = credentials
        self.quicBinding = HostQuicBinding(origin: origin, transport: quic)
    }

    /// Build a client that shares an existing binding (all stores see one
    /// transport and active origin).
    init(origin: URL, credentials: HostCredentials, binding: HostQuicBinding) {
        self.credentials = credentials
        binding.origin = origin
        self.quicBinding = binding
    }

    /// The same HTTP client bound to a QUIC transport. Mutates the shared
    /// binding, so every copy of this client switches too.
    func withQuic(_ transport: SeQuicTransport?) -> HostHTTP {
        quicBinding.transport = transport
        return self
    }

    /// Bind the shared transport for every copy of this client. The session
    /// calls this once after the QUIC race; all stores see it at once.
    nonisolated func bindQuic(_ transport: SeQuicTransport?) {
        quicBinding.transport = transport
    }

    /// Switch the active HTTP origin for every copy of this client. All stores
    /// holding a copy of `HostHTTP` see the new endpoint immediately.
    nonisolated func bindOrigin(_ newOrigin: URL) {
        quicBinding.origin = newOrigin
    }

    /// The live QUIC transport, if any (for channel owners to attach to).
    var quicTransport: SeQuicTransport? { quicBinding.transport }

    /// Whether the QUIC path is currently usable.
    var isQuicReady: Bool { quicBinding.transport?.isReady == true }

    func get<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> T {
        let result: IpcResult<T> = try await getEnvelope(path, query: query)
        return try unwrap(result)
    }

    /// Idempotent GET budget over HTTP. A dead Keep-Alive socket used to sit
    /// here for the full 20 s request timeout; 8 s plus one pool-flushing retry
    /// turns a 20 s zombie hang into a fresh connection within the same window.
    nonisolated static let idempotentAttemptTimeout: TimeInterval = 8

    /// Idempotent GET budget over QUIC RPC. Keeps a half-dead QUIC relay from
    /// stalling every page fetch for 20 s before falling back to HTTP.
    nonisolated static let idempotentQuicAttemptTimeout: Duration = .seconds(6)

    func getEnvelope<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> IpcResult<T> {
        var components = URLComponents(url: url(for: path), resolvingAgainstBaseURL: false)
        if !query.isEmpty {
            components?.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
        }
        guard let url = components?.url else {
            throw HostError.unexpected("Invalid URL for \(path)")
        }
        var request = URLRequest(url: url, timeoutInterval: Self.idempotentAttemptTimeout)
        request.httpMethod = "GET"
        request.assumesHTTP3Capable = false
        credentials.apply(to: &request)
        return try await decodeIdempotent(request, path: requestPath(path, query: query))
    }

    /// Decode with the QUIC-first / HTTP-fallback / one-retry policy shared by
    /// every idempotent read. A QUIC answer that is an access failure
    /// (`deviceRevoked` / `forbidden` / `rePairingRequired`) is rethrown, never
    /// swallowed into an HTTP retry: the token is bad either way.
    private func decodeIdempotent<T: Decodable>(_ request: URLRequest, path: String) async throws -> IpcResult<T> {
        if let quic, quic.isReady {
            do {
                let data = try await quicRpcData(
                    method: "GET",
                    path: path,
                    timeout: Self.idempotentQuicAttemptTimeout
                )
                return try decodeEnvelope(data, status: 200)
            } catch {
                guard Self.mayFallBackToHTTP(error) else { throw error }
                HostLog.session.info("QUIC idempotent GET \(path, privacy: .public) unavailable; using HTTP")
            }
        }
        do {
            return try await decode(request)
        } catch {
            guard Self.isTransientTransportFailure(error) else { throw error }
            HostURLSession.resetPool(reason: "idempotent GET \(Self.transientCode(error))")
            return try await decode(request)
        }
    }

    /// Only a transport-level failure may fall back to plain HTTP. A
    /// `HostError` access denial (and a QUIC pin/close rejection) is always
    /// rethrown so a revocation is never hidden behind a silent downgrade.
    nonisolated static func mayFallBackToHTTP(_ error: Error) -> Bool {
        if error is URLError { return true }
        if let transport = error as? SeQuicTransport.TransportError {
            switch transport {
            case .notReady, .timeout, .streamClosed, .cancelled, .badDescriptor:
                return true
            case .pinRejected, .closed:
                return false
            }
        }
        return false
    }

    /// Run one HTTP-over-QUIC exchange and classify its access failures the
    /// same way the HTTP path does.
    private func quicRpcData(
        method: String,
        path: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        timeout: Duration = .seconds(20)
    ) async throws -> Data {
        guard let quic else { throw HostError.unexpected("QUIC transport is not attached") }
        let response: SeWireRpcResponse
        do {
            response = try await quic.httpRpc(method: method, path: path, headers: headers, body: body, timeout: timeout)
            quicBinding.recordQuicRpcSuccess()
        } catch {
            quicBinding.recordQuicRpcError(error) {
                HostLog.session.info("HostHTTP hit \(HostQuicBinding.consecutiveTimeoutProbeThreshold, privacy: .public) consecutive QUIC RPC timeouts; triggering immediate liveness probe")
                quic.probeLivenessNow()
            }
            throw error
        }
        if let failure = Self.responseError(statusCode: response.status, data: response.body) {
            failure.publishAccessFailure(origin: origin)
            throw failure
        }
        return response.body
    }

    /// Classify a QUIC transport error as transient so the caller can fall
    /// back to HTTP rather than surfacing a transport-level failure.
    nonisolated static func isTransientTransportFailure(_ error: Error) -> Bool {
        if let urlError = error as? URLError {
            switch urlError.code {
            case .timedOut, .networkConnectionLost, .cannotConnectToHost, .notConnectedToInternet:
                return true
            default:
                return false
            }
        }
        if let transport = error as? SeQuicTransport.TransportError {
            switch transport {
            case .notReady, .timeout, .streamClosed, .cancelled: return true
            case .badDescriptor, .pinRejected, .closed: return false
            }
        }
        if let hostError = error as? HostError {
            if case .network = hostError { return true }
        }
        return false
    }

    nonisolated static func transientCode(_ error: Error) -> String {
        if let urlError = error as? URLError { return "\(urlError.errorCode)" }
        return "transport"
    }

    private func requestPath(_ path: String, query: [String: String]) -> String {
        let normalized = path.hasPrefix("/") ? path : "/\(path)"
        guard !query.isEmpty else { return normalized }
        var components = URLComponents()
        components.path = normalized
        components.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
        guard let encoded = components.url else { return normalized }
        return encoded.path + (encoded.query.map { "?\($0)" } ?? "")
    }

    private func decodeEnvelope<T: Decodable>(_ data: Data, status: Int) throws -> IpcResult<T> {
        if let failure = Self.responseError(statusCode: status, data: data) {
            failure.publishAccessFailure(origin: origin)
            throw failure
        }
        do {
            return try JSONDecoder().decode(IpcResult<T>.self, from: data)
        } catch let error as DecodingError {
            throw HostError.unexpected(error.localizedDescription)
        }
    }

    /// Desktop endpoints return raw JSON/image bytes, not an IPC envelope.
    func desktopInfo() async throws -> DesktopInfo {
        let data = try await desktopData(
            path: "/remote/desktop/info",
            quicTimeout: Self.idempotentQuicAttemptTimeout
        )
        return try JSONDecoder().decode(DesktopInfo.self, from: data)
    }

    func desktopScreenshot(display: String, format: String = "png", quality: Int = 80) async throws -> Data {
        try await desktopData(path: "/remote/desktop/screenshot", query: [
            "display": display, "format": format, "quality": String(quality)
        ])
    }

    private func desktopData(
        path: String,
        query: [String: String] = [:],
        quicTimeout: Duration = .seconds(20)
    ) async throws -> Data {
        let fullPath = requestPath(path, query: query)
        // QUIC first when it is up; an access failure is rethrown, only a
        // transport hiccup falls through to HTTP.
        if let quic, quic.isReady {
            do {
                return try await quicRpcData(method: "GET", path: fullPath, timeout: quicTimeout)
            } catch {
                guard Self.mayFallBackToHTTP(error) else { throw error }
                HostLog.session.info("QUIC desktop GET \(path, privacy: .public) unavailable; using HTTP")
            }
        }
        guard let url = Self.desktopURL(origin: origin, path: path, query: query) else {
            throw HostError.unexpected("Invalid desktop URL")
        }
        var request = URLRequest(url: url, timeoutInterval: Self.idempotentAttemptTimeout)
        request.httpMethod = "GET"
        request.assumesHTTP3Capable = false
        request.cachePolicy = .reloadIgnoringLocalCacheData
        credentials.apply(to: &request)
        do {
            return try await desktopOnce(request)
        } catch {
            guard Self.isTransientTransportFailure(error) else { throw error }
            HostURLSession.resetPool(reason: "desktop GET \(Self.transientCode(error))")
            return try await desktopOnce(request)
        }
    }

    nonisolated static func desktopURL(origin: URL, path: String, query: [String: String]) -> URL? {
        var components = URLComponents(url: origin.appendingPathComponent(String(path.dropFirst())), resolvingAgainstBaseURL: false)
        components?.queryItems = query.isEmpty ? nil : query.map { URLQueryItem(name: $0.key, value: $0.value) }
        return components?.url
    }

    private func desktopOnce(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await HostURLSession.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw HostError.network(String(localized: "The tunnel returned an unexpected response."))
        }
        if !(200 ..< 300).contains(http.statusCode) {
            let failure = Self.desktopResponseError(statusCode: http.statusCode, data: data)
            failure.publishAccessFailure(origin: origin)
            throw failure
        }
        return data
    }

    static func desktopResponseError(statusCode: Int, data: Data) -> HostError {
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let code = object?["code"] as? String ?? "CAPTURE_FAILED"
        let desktopCodes: Set<String> = [
            "DESKTOP_DISABLED", "CONTROL_DISABLED", "DESKTOP_STOPPED", "SCREEN_UNSUPPORTED", "SCREEN_PERMISSION_REQUIRED",
            "DISPLAY_NOT_FOUND", "INPUT_PERMISSION_REQUIRED", "CAPTURE_FAILED", "INPUT_FAILED", "INVALID_REQUEST"
        ]
        if desktopCodes.contains(code), object?["code"] != nil {
            return .ipc(object?["error"] as? String ?? code, code)
        }
        if statusCode == 401 || statusCode == 403,
           let accessError = responseError(statusCode: statusCode, data: data) { return accessError }
        return .ipc(object?["error"] as? String ?? code, code)
    }

    func post<T: Decodable>(_ path: String, body: [String: Any]) async throws -> T {
        let result: IpcResult<T> = try await sendJSON(path, method: "POST", body: body)
        return try unwrap(result)
    }

    /// The health probe gates the whole workspace, so an origin that no longer
    /// answers must reach the one-tap rescan state within seconds instead of
    /// hanging on a dead address. Transient transport failures are retried a
    /// few times with a short backoff (`LinkOpenRetry`): a single stale-path
    /// failure (`-1004`) after resume must not flip the session to offline.
    private static let probeAttemptLimit = LinkOpenRetry.maxAttempts
    private static let probeAttemptTimeout: TimeInterval = 5
    private static let probeBudget: Duration = .seconds(7)

    func probeHealth() async throws {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: Self.probeBudget)
        do {
            try await LinkOpenRetry.run(budget: Self.probeBudget) { [self] _ in
                let remaining = clock.now.duration(to: deadline)
                try await probeHealthOnce(timeout: min(Self.probeAttemptTimeout, Self.seconds(remaining)))
            }
        } catch {
            let attempts = Self.probeAttemptLimit
            HostLog.session.error("Host health probe failed after \(attempts) attempt(s)")
            throw error
        }
    }

    private static func seconds(_ duration: Duration) -> TimeInterval {
        let parts = duration.components
        return TimeInterval(parts.seconds) + TimeInterval(parts.attoseconds) / 1e18
    }

    private func probeHealthOnce(timeout: TimeInterval) async throws {
        // A sub-second floor keeps a nearly exhausted budget from turning the
        // request into an instant timeout that never leaves the device.
        var request = URLRequest(url: origin.appendingPathComponent("health"), timeoutInterval: max(0.5, timeout))
        request.httpMethod = "GET"
        request.assumesHTTP3Capable = false
        credentials.apply(to: &request)
        let (data, response) = try await HostURLSession.data(for: request)
        let text = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let http = response as? HTTPURLResponse,
           let failure = Self.responseError(statusCode: http.statusCode, data: data),
           http.statusCode == 401 || http.statusCode == 403 {
            failure.publishAccessFailure(origin: origin)
            throw failure
        }
        guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode), text == "OK" || text.hasPrefix("OK") else {
            let host = origin.host() ?? ""
            // A tailnet address has no "same Wi-Fi" to be on: the path is the
            // Tailscale/Headscale tunnel, so name that instead of the LAN.
            if RemoteLink.isTailnetHost(host) {
                throw HostError.network(String(localized: "The phone could not reach the Mac over Tailscale. Confirm Tailscale is connected on both devices and remote access is on."))
            }
            if RemoteLink.isPrivateNetworkHost(host) {
                throw HostError.network(String(localized: "The phone could not reach the Mac on this Wi-Fi. Confirm remote access is on and both devices are on the same network."))
            }
            throw HostError.network(String(localized: "The phone could not reach the host tunnel. Confirm remote access is still on, then retry."))
        }
    }

    private func sendJSON<T: Decodable>(_ path: String, method: String, body: [String: Any]) async throws -> IpcResult<T> {
        let payload = try WireJSON.data(from: body)
        // QUIC first when ready. A POST is not idempotent, so a failure here
        // falls back to HTTP only when the request provably never left (the
        // transport was not ready or dropped before the stream opened).
        if let quic, quic.isReady {
            do {
                let data = try await quicRpcData(
                    method: method,
                    path: path,
                    headers: ["content-type": "application/json"],
                    body: payload
                )
                return try decodeEnvelope(data, status: 200)
            } catch let error as SeQuicTransport.TransportError {
                guard error == .notReady || error == .cancelled else {
                    throw HostError.network("QUIC \(method) \(path) failed")
                }
            } catch let error as HostError {
                throw error
            } catch {
                throw HostError.network(Self.describe(error))
            }
        }
        var request = URLRequest(url: url(for: path), timeoutInterval: 20)
        request.httpMethod = method
        request.assumesHTTP3Capable = false
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        credentials.apply(to: &request)
        request.httpBody = payload
        return try await decode(request)
    }

    private func url(for path: String) -> URL {
        var base = origin.absoluteString
        while base.hasSuffix("/") {
            base.removeLast()
        }
        let suffix = path.hasPrefix("/") ? path : "/\(path)"
        return URL(string: base + suffix) ?? origin.appending(path: path)
    }

    /// Parse access errors before decoding a success payload. In particular, a
    /// scope denial is not a rejected pairing credential.
    nonisolated static func responseError(statusCode: Int, data: Data) -> HostError? {
        guard !(200 ..< 300).contains(statusCode) else { return nil }
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        if statusCode == 401, body?["code"] as? String == "DEVICE_REVOKED" {
            return .deviceRevoked
        }
        if statusCode == 403, body?["code"] as? String == "FORBIDDEN" {
            return .forbidden(body?["capability"] as? String ?? "unknown")
        }
        if statusCode == 401 || statusCode == 403 {
            return .rePairingRequired(String(localized: "The access token was rejected. Scan the desktop QR again."))
        }
        return .network("HTTP \(statusCode)")
    }

    private func decode<T: Decodable>(_ request: URLRequest) async throws -> IpcResult<T> {
        do {
            let (data, response) = try await HostURLSession.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw HostError.network(String(localized: "The tunnel returned an unexpected response."))
            }
            if let failure = Self.responseError(statusCode: http.statusCode, data: data) {
                failure.publishAccessFailure(origin: origin)
                throw failure
            }
            return try JSONDecoder().decode(IpcResult<T>.self, from: data)
        } catch let error as HostError {
            throw error
        } catch let error as DecodingError {
            throw HostError.unexpected(error.localizedDescription)
        } catch {
            throw HostError.network(Self.describe(error))
        }
    }

    private func unwrap<T: Decodable>(_ result: IpcResult<T>) throws -> T {
        if result.success, let data = result.data {
            return data
        }
        throw HostError.ipc(result.error ?? String(localized: "The host rejected the request."), result.code ?? "NETWORK_ERROR")
    }

    private static func describe(_ error: Error) -> String {
        if let urlError = error as? URLError {
            switch urlError.code {
            case .notConnectedToInternet:
                return String(localized: "This iPhone is offline.")
            case .timedOut:
                return String(localized: "The tunnel timed out. Check that remote access is still on.")
            case .cannotFindHost, .dnsLookupFailed:
                return String(localized: "The phone could not resolve the tunnel hostname. If the Mac uses a VPN, the iPhone needs a working path to Cloudflare too.")
            case .cannotConnectToHost, .networkConnectionLost:
                return String(localized: "The phone could not reach the host tunnel. Confirm remote access is still on, then retry.")
            case .secureConnectionFailed, .serverCertificateUntrusted:
                return String(localized: "The HTTPS tunnel failed its certificate check.")
            default:
                break
            }
        }
        return error.localizedDescription
    }
}

// MARK: - Wave 3C: Agent Hooks, Worktree Ports & Global Memory Search

/// Host-reported hook identity snapshot (`HookIdentityDto`, snake_case wire).
nonisolated struct HostHookIdentity: Equatable, Hashable, Decodable, Sendable {
    let adapterId: String
    let agentSessionId: String
    let transcriptPath: String?
    let cwd: String?
    let source: String?

    enum CodingKeys: String, CodingKey {
        case adapterId = "adapter_id"
        case agentSessionId = "agent_session_id"
        case transcriptPath = "transcript_path"
        case cwd
        case source
    }
}

/// Host-reported per-terminal hook state (`HookStateDto`, snake_case wire).
nonisolated struct HostHookState: Equatable, Hashable, Decodable, Sendable {
    let instanceId: String
    let terminalId: String
    let generation: UInt64
    let adapterInstallId: String?
    let agentSessionId: String
    let projectId: String
    /// `"busy" | "idle" | "needs_approval" | "blocked" | "error" | "ended"`
    let state: String
    let ready: Bool?
    let identity: HostHookIdentity?
    let restoreState: String?
    let revision: UInt64

    enum CodingKeys: String, CodingKey {
        case instanceId = "instance_id"
        case terminalId = "terminal_id"
        case generation
        case adapterInstallId = "adapter_install_id"
        case agentSessionId = "agent_session_id"
        case projectId = "project_id"
        case state
        case ready
        case identity
        case restoreState = "restore_state"
        case revision
    }

    var isNeedsYouState: Bool {
        switch state.lowercased() {
        case "needs_approval", "blocked", "error", "waiting_permission", "permission_request":
            true
        default:
            false
        }
    }

    var isWorkingState: Bool {
        switch state.lowercased() {
        case "busy", "running", "compacting":
            true
        default:
            false
        }
    }
}

nonisolated struct HostHookStateTombstone: Equatable, Hashable, Decodable, Sendable {
    let instanceId: String
    let terminalId: String
    let revision: UInt64

    enum CodingKeys: String, CodingKey {
        case instanceId = "instance_id"
        case terminalId = "terminal_id"
        case revision
    }
}

/// Snapshot or incremental delta from `GET /agent-hooks/state` or `"agent-hooks-state"` WS events.
nonisolated struct HostHookStateSyncResponse: Equatable, Decodable, Sendable {
    let kind: String
    let instanceId: String
    let currentRevision: UInt64
    let states: [HostHookState]
    let tombstones: [HostHookStateTombstone]

    enum CodingKeys: String, CodingKey {
        case kind
        case instanceId = "instance_id"
        case currentRevision = "current_revision"
        case states
        case tombstones
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "snapshot"
        instanceId = try c.decodeIfPresent(String.self, forKey: .instanceId) ?? ""
        currentRevision = try c.decodeIfPresent(UInt64.self, forKey: .currentRevision) ?? 0
        states = try c.decodeIfPresent([HostHookState].self, forKey: .states) ?? []
        tombstones = try c.decodeIfPresent([HostHookStateTombstone].self, forKey: .tombstones) ?? []
    }
}

/// Result from `POST /api/agent-hooks/infer-permission-answered`.
nonisolated struct HostInferPermissionAnsweredResponse: Equatable, Decodable, Sendable {
    let transitioned: Bool
    let state: HostHookState?
}

/// One listening TCP port reported by `POST /worktree/ports/scan` (P1-1).
nonisolated struct HostListeningPort: Identifiable, Hashable, Codable, Sendable {
    let port: Int
    let pid: Int
    let processName: String
    let cwd: String?
    let worktreePath: String?
    let url: String
    let protocolName: String

    var id: String { "\(port):\(pid)" }

    var badgeLabel: String { ":\(port)" }

    enum CodingKeys: String, CodingKey {
        case port
        case pid
        case processName
        case cwd
        case worktreePath
        case url
        case protocolName = "protocol"
    }
}

/// Source pointer attached to global memory search hits (`MemorySourcePointer`).
nonisolated struct HostMemorySourcePointer: Equatable, Hashable, Codable, Sendable {
    let filePath: String
    let device: UInt64
    let inode: UInt64
    let sizeBytes: UInt64
    let modifiedUnixMs: Int64
    let contentHash: String
    let byteOffset: UInt64
    let byteLen: UInt64
}

/// Compaction summary returned alongside memory hits (`MemoryCompactionRecord`).
nonisolated struct HostMemoryCompactionRecord: Identifiable, Equatable, Hashable, Codable, Sendable {
    let schemaVersion: Int
    let sessionKey: String
    let rootSessionKey: String
    let ordinal: Int
    let summary: String
    let tokensBefore: Int?
    let firstKeptEntryId: String?
    let timestampUtc: String?
    let timestampMs: Int64?
    let source: HostMemorySourcePointer?

    var id: String { "\(sessionKey)#\(ordinal)" }
}

/// One hit from `POST /api/memory/search` (`GlobalMemorySearchHit`, P2-4).
nonisolated struct HostGlobalMemorySearchHit: Identifiable, Equatable, Hashable, Codable, Sendable {
    let projectRoot: String
    let projectKey: String
    let messageKey: String
    let sessionKey: String
    let rootSessionKey: String
    let vendor: String
    let lineageDepth: Int?
    let ordinal: Int
    let role: String
    let timestampUtc: String?
    let timestampMs: Int64?
    let timestampConfidence: String?
    let toolName: String?
    let toolCallId: String?
    let text: String
    let sessionTitle: String?
    let sessionFirstMessageAtUtc: String?
    let sessionScope: String?
    let source: HostMemorySourcePointer?
    let sourceFresh: Bool

    var id: String { "\(projectKey):\(messageKey)" }
}

/// Response from `POST /api/memory/search` (`GlobalMemorySearchResponse`, P2-4).
nonisolated struct HostGlobalMemorySearchResponse: Equatable, Codable, Sendable {
    let query: String
    let projectsSearched: Int
    let compactions: [HostMemoryCompactionRecord]
    let hits: [HostGlobalMemorySearchHit]
    let staleHitsOmitted: Int

    nonisolated static func empty(query: String) -> HostGlobalMemorySearchResponse {
        HostGlobalMemorySearchResponse(
            query: query,
            projectsSearched: 0,
            compactions: [],
            hits: [],
            staleHitsOmitted: 0
        )
    }
}

extension HostHTTP {
    /// Fetch per-terminal agent hook states (`GET /agent-hooks/state`).
    /// Gracefully returns `nil` on older hosts that predate hook sync.
    func syncAgentHookStates(
        instanceID: String? = nil,
        sinceRevision: UInt64? = nil
    ) async -> HostHookStateSyncResponse? {
        var query: [String: String] = [:]
        if let instanceID, !instanceID.isEmpty {
            query["instance_id"] = instanceID
        }
        if let sinceRevision {
            query["since_revision"] = String(sinceRevision)
        }
        do {
            return try await get("/agent-hooks/state", query: query)
        } catch {
            return nil
        }
    }

    /// Notify the host that a permission prompt was answered from iOS
    /// (`POST /api/agent-hooks/infer-permission-answered`) so the waiting state
    /// clears immediately on both Mac and iPhone. Gracefully degrades to `nil`
    /// on older hosts that return 404 or do not support the endpoint.
    @discardableResult
    func inferPermissionAnswered(
        terminalID: String,
        instanceID: String? = nil,
        sessionID: String? = nil,
        baselineTimestamp: UInt64? = nil,
        isExplicitYes: Bool = true,
        soleAwaitedPermission: Bool = true,
        isMcpElicitation: Bool = false
    ) async -> HostInferPermissionAnsweredResponse? {
        let trimmed = terminalID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        var body: [String: Any] = [
            "terminal_id": trimmed,
            "is_explicit_yes": isExplicitYes,
            "sole_awaited_permission": soleAwaitedPermission,
            "is_mcp_elicitation": isMcpElicitation,
        ]
        if let instanceID, !instanceID.isEmpty {
            body["instance_id"] = instanceID
        }
        if let sessionID, !sessionID.isEmpty {
            body["session_id"] = sessionID
        }
        if let baselineTimestamp {
            body["baseline_timestamp"] = baselineTimestamp
        }
        do {
            return try await post("/api/agent-hooks/infer-permission-answered", body: body)
        } catch {
            return nil
        }
    }

    /// Scan listening local dev-server ports associated with the given worktree
    /// paths (`POST /worktree/ports/scan`). Gracefully returns `[]` if an older
    /// host returns 404 or cannot scan ports.
    func scanWorktreePorts(worktreePaths: [String]) async -> [HostListeningPort] {
        var seen = Set<String>()
        let cleaned = worktreePaths
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
        guard !cleaned.isEmpty else { return [] }
        do {
            return try await post("/worktree/ports/scan", body: ["worktreePaths": cleaned])
        } catch {
            return []
        }
    }

    /// Rewrite a host-local `http://localhost:<port>` listening URL into a
    /// mobile-reachable URL using the connected host's LAN/Tailnet/origin host.
    nonisolated static func previewURL(for port: HostListeningPort, origin: URL) -> URL? {
        if let existing = URL(string: port.url),
           let existingHost = existing.host()?.lowercased(),
           !["localhost", "127.0.0.1", "::1", "0.0.0.0"].contains(existingHost) {
            return existing
        }
        guard let host = origin.host(), !host.isEmpty else {
            return URL(string: port.url)
        }
        var components = URLComponents()
        let proto = port.protocolName.lowercased()
        components.scheme = (proto == "https") ? "https" : "http"
        components.host = host
        components.port = port.port
        components.path = "/"
        return components.url
    }

    /// Search across indexed agent conversation memory on the connected host
    /// (`POST /api/memory/search`, P2-4). When `projectRoot` is `nil`, searches
    /// across all authorized registered project roots. Gracefully degrades to an
    /// empty response on older hosts that predate the endpoint.
    func searchGlobalMemory(
        query: String,
        projectRoot: String? = nil,
        limit: Int? = nil,
        agents: [String] = [],
        includeUnscoped: Bool = false,
        includeStale: Bool = false
    ) async -> HostGlobalMemorySearchResponse {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .empty(query: "") }
        var body: [String: Any] = [
            "query": trimmed,
            "includeUnscoped": includeUnscoped,
            "includeStale": includeStale,
        ]
        if let projectRoot = projectRoot?.trimmingCharacters(in: .whitespacesAndNewlines),
           !projectRoot.isEmpty {
            body["projectRoot"] = projectRoot
        }
        if let limit, limit > 0 {
            body["limit"] = limit
        }
        if !agents.isEmpty {
            body["agents"] = agents
        }
        do {
            return try await post("/api/memory/search", body: body)
        } catch {
            return .empty(query: trimmed)
        }
    }
}
