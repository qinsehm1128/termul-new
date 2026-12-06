import Foundation
import Observation

/// Pure 1-second sliding window rate tracker for terminal frames/bytes and
/// desktop rendered FPS. Uses monotonic `ContinuousClock.Instant` so wall-clock
/// jumps never skew FPS or throughput numbers.
nonisolated struct SlidingRateWindow: Sendable {
    struct Sample: Sendable {
        let at: ContinuousClock.Instant
        let bytes: Int
    }

    private(set) var samples: [Sample] = []
    private(set) var totalBytes: Int = 0
    let window: Duration

    init(window: Duration = .seconds(1)) {
        self.window = window
    }

    mutating func record(bytes: Int, at now: ContinuousClock.Instant) {
        samples.append(Sample(at: now, bytes: max(0, bytes)))
        totalBytes += max(0, bytes)
        prune(now: now)
    }

    mutating func prune(now: ContinuousClock.Instant) {
        var dropCount = 0
        for sample in samples {
            if sample.at.duration(to: now) > window {
                totalBytes -= sample.bytes
                dropCount += 1
            } else {
                break
            }
        }
        if dropCount > 0 {
            samples.removeFirst(dropCount)
            if totalBytes < 0 { totalBytes = 0 }
        }
    }

    mutating func snapshot(now: ContinuousClock.Instant) -> (countPerSec: Int, bytesPerSec: Int) {
        prune(now: now)
        let seconds = max(0.2, Double(window.components.seconds) + Double(window.components.attoseconds) / 1e18)
        let countRate = Int((Double(samples.count) / seconds).rounded())
        let byteRate = Int((Double(totalBytes) / seconds).rounded())
        return (countRate, byteRate)
    }

    mutating func reset() {
        samples.removeAll(keepingCapacity: true)
        totalBytes = 0
    }
}

/// Live, zero-extra-traffic network telemetry for the connected host session.
/// Combines QUIC/WebSocket transport mode, measured RTT from real traffic and
/// keepalive pings, terminal output throughput, and remote desktop rendered FPS.
@MainActor
@Observable
final class ConnectionTelemetry {
    nonisolated enum TransportKind: String, Sendable, Equatable {
        case quic = "QUIC"
        case webSocket = "WS"
        case connecting = "…"
        case offline = "Offline"
    }

    nonisolated enum LatencyQuality: Sendable, Equatable {
        case good
        case fair
        case poor
        case unknown
    }

    /// Active network route class for the top-bar badge (`LAN`, `Tailnet`,
    /// `P2P`, `Relay`). `.unknown` preserves legacy `QUIC`/`WS`-only labels.
    nonisolated enum RouteKind: String, Sendable, Equatable {
        case lan = "LAN"
        case tailnet = "Tailnet"
        case p2p = "P2P"
        case relay = "Relay"
        case unknown = ""

        var displayName: String {
            switch self {
            case .lan: return "LAN"
            case .tailnet: return "Tailnet"
            case .p2p: return "P2P"
            case .relay: return "Relay"
            case .unknown: return "Direct"
            }
        }
    }

    private(set) var transport: TransportKind = .offline
    private(set) var activeRouteKind: RouteKind = .unknown
    private(set) var rttMs: Int?
    private(set) var connectDurationMs: Int?
    private(set) var reconnectCount: Int = 0
    private(set) var terminalFramesPerSec: Int = 0
    private(set) var terminalBytesPerSec: Int = 0
    private(set) var desktopFPS: Int = 0
    private(set) var desktopBytesPerSec: Int = 0
    private(set) var desktopCodec: DesktopCodec?

    var desktopBitrateKbps: Int {
        (desktopBytesPerSec * 8) / 1000
    }

    @ObservationIgnored private var terminalWindow = SlidingRateWindow()
    @ObservationIgnored private var desktopWindow = SlidingRateWindow()
    @ObservationIgnored private var desktopByteWindow = SlidingRateWindow()
    @ObservationIgnored private var lastTerminalPublish: ContinuousClock.Instant?
    @ObservationIgnored private var lastDesktopPublish: ContinuousClock.Instant?
    @ObservationIgnored private var decayTask: Task<Void, Never>?

    var quality: LatencyQuality {
        Self.classifyQuality(transport: transport, rttMs: rttMs)
    }

    nonisolated static func classifyQuality(transport: TransportKind, rttMs: Int?) -> LatencyQuality {
        switch transport {
        case .offline:
            return .poor
        case .connecting:
            return .unknown
        case .quic, .webSocket:
            guard let rttMs else { return .unknown }
            if rttMs < 80 { return .good }
            if rttMs <= 250 { return .fair }
            return .poor
        }
    }

    /// Minimalist pill text for top bar & terminal toolbar, e.g. `LAN 4ms`,
    /// `Tailnet 28ms`, `Relay 86ms`, `Relay·WS 120ms`, or `QUIC 38ms` when the
    /// route class is not yet known.
    var compactLabel: String {
        Self.formatCompactLabel(transport: transport, rttMs: rttMs, route: activeRouteKind)
    }

    /// Human-readable protocol name for the telemetry detail popover.
    var transportProtocolLabel: String {
        switch transport {
        case .quic: return "QUIC"
        case .webSocket: return "HTTP/WS"
        case .connecting: return String(localized: "Connecting")
        case .offline: return String(localized: "Offline")
        }
    }

    nonisolated static func formatCompactLabel(
        transport: TransportKind,
        rttMs: Int?,
        route: RouteKind = .unknown
    ) -> String {
        switch transport {
        case .offline:
            return String(localized: "Offline")
        case .connecting:
            return "…"
        case .quic:
            let prefix = route == .unknown ? transport.rawValue : route.rawValue
            if let rttMs {
                return "\(prefix) \(rttMs)ms"
            }
            return prefix
        case .webSocket:
            let prefix = route == .unknown ? transport.rawValue : "\(route.rawValue)·WS"
            if let rttMs {
                return "\(prefix) \(rttMs)ms"
            }
            return prefix
        }
    }

    /// Compact HUD line for remote desktop streaming, e.g. `LAN · QUIC · H.264 29fps · 4ms`.
    func desktopCompactLabel(codec: DesktopCodec, isStreaming: Bool) -> String {
        var parts: [String] = []
        if activeRouteKind != .unknown, transport == .quic || transport == .webSocket {
            parts.append(activeRouteKind.rawValue)
        }
        if transport == .quic || transport == .webSocket {
            parts.append(transport.rawValue)
        }
        if isStreaming {
            let codecName = codec.displayName
            parts.append("\(codecName) \(desktopFPS)fps")
        }
        if let rttMs {
            parts.append("\(rttMs)ms")
        }
        return parts.joined(separator: " · ")
    }

    nonisolated static func formatByteRate(_ bytesPerSec: Int) -> String {
        guard bytesPerSec > 0 else { return "0 B/s" }
        if bytesPerSec < 1024 {
            return "\(bytesPerSec) B/s"
        }
        if bytesPerSec < 1024 * 1024 {
            return "\(Int((Double(bytesPerSec) / 1024.0).rounded())) KB/s"
        }
        return String(format: "%.1f MB/s", Double(bytesPerSec) / (1024.0 * 1024.0))
    }

    nonisolated static func milliseconds(from duration: Duration) -> Int {
        let secs = Double(duration.components.seconds)
        let frac = Double(duration.components.attoseconds) / 1e18
        return max(1, Int(((secs + frac) * 1000.0).rounded()))
    }

    func setTransport(_ next: TransportKind) {
        if transport != next {
            transport = next
        }
        if next == .offline {
            resetRates()
        }
    }

    func setRoute(_ next: RouteKind) {
        if activeRouteKind != next {
            activeRouteKind = next
        }
    }

    func recordRTT(_ duration: Duration) {
        let measured = Self.milliseconds(from: duration)
        // Mild smoothing (70% latest + 30% previous) prevents jitter flicker while
        // still surfacing latency spikes immediately.
        if let prev = rttMs {
            rttMs = max(1, Int((Double(measured) * 0.7 + Double(prev) * 0.3).rounded()))
        } else {
            rttMs = measured
        }
    }

    func recordConnectDuration(_ duration: Duration) {
        connectDurationMs = Self.milliseconds(from: duration)
    }

    func recordReconnect() {
        reconnectCount += 1
    }

    func recordTerminalFrame(bytes: Int) {
        let now = ContinuousClock.now
        terminalWindow.record(bytes: bytes, at: now)
        if lastTerminalPublish.map({ $0.duration(to: now) >= .milliseconds(450) }) ?? true {
            let snap = terminalWindow.snapshot(now: now)
            terminalFramesPerSec = snap.countPerSec
            terminalBytesPerSec = snap.bytesPerSec
            lastTerminalPublish = now
            scheduleRateDecay()
        }
    }

    func recordDesktopFrame(codec: DesktopCodec) {
        let now = ContinuousClock.now
        desktopCodec = codec
        desktopWindow.record(bytes: 0, at: now)
        if lastDesktopPublish.map({ $0.duration(to: now) >= .milliseconds(450) }) ?? true {
            let snap = desktopWindow.snapshot(now: now)
            let byteSnap = desktopByteWindow.snapshot(now: now)
            desktopFPS = snap.countPerSec
            desktopBytesPerSec = byteSnap.bytesPerSec
            lastDesktopPublish = now
            scheduleRateDecay()
        }
    }

    func recordDesktopBytes(_ bytes: Int) {
        guard bytes > 0 else { return }
        let now = ContinuousClock.now
        desktopByteWindow.record(bytes: bytes, at: now)
        if lastDesktopPublish.map({ $0.duration(to: now) >= .milliseconds(450) }) ?? true {
            let snap = desktopWindow.snapshot(now: now)
            let byteSnap = desktopByteWindow.snapshot(now: now)
            desktopFPS = snap.countPerSec
            desktopBytesPerSec = byteSnap.bytesPerSec
            lastDesktopPublish = now
            scheduleRateDecay()
        }
    }

    func resetDesktopStream() {
        desktopWindow.reset()
        desktopByteWindow.reset()
        desktopFPS = 0
        desktopBytesPerSec = 0
        lastDesktopPublish = nil
    }

    func resetRates() {
        terminalWindow.reset()
        desktopWindow.reset()
        desktopByteWindow.reset()
        terminalFramesPerSec = 0
        terminalBytesPerSec = 0
        desktopFPS = 0
        desktopBytesPerSec = 0
        lastTerminalPublish = nil
        lastDesktopPublish = nil
        decayTask?.cancel()
        decayTask = nil
    }

    /// Decay displayed throughput / FPS back to 0 once traffic stops, without
    /// running any timer while the connection is idle.
    private func scheduleRateDecay() {
        decayTask?.cancel()
        decayTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(1200))
            guard let self, !Task.isCancelled else { return }
            let now = ContinuousClock.now
            let termSnap = self.terminalWindow.snapshot(now: now)
            self.terminalFramesPerSec = termSnap.countPerSec
            self.terminalBytesPerSec = termSnap.bytesPerSec
            let deskSnap = self.desktopWindow.snapshot(now: now)
            let deskByteSnap = self.desktopByteWindow.snapshot(now: now)
            self.desktopFPS = deskSnap.countPerSec
            self.desktopBytesPerSec = deskByteSnap.bytesPerSec
            if termSnap.countPerSec > 0 || deskSnap.countPerSec > 0 || deskByteSnap.bytesPerSec > 0 {
                self.scheduleRateDecay()
            } else {
                self.decayTask = nil
            }
        }
    }
}
