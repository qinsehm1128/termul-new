import Foundation
import Testing
@testable import SeRemote

@Suite("Connection telemetry & rate window")
struct ConnectionTelemetryTests {
    @Test("SlidingRateWindow counts frames and bytes inside the 1-second window and prunes expired samples")
    func slidingRateWindowCountsAndPrunes() {
        var window = SlidingRateWindow(window: .seconds(1))
        let t0 = ContinuousClock.now
        window.record(bytes: 512, at: t0)
        window.record(bytes: 1024, at: t0 + .milliseconds(200))
        window.record(bytes: 256, at: t0 + .milliseconds(500))

        let mid = window.snapshot(now: t0 + .milliseconds(600))
        #expect(mid.countPerSec == 3)
        #expect(mid.bytesPerSec == 1792)

        // Advance past the 1s window for the first sample only.
        let later = window.snapshot(now: t0 + .milliseconds(1100))
        #expect(later.countPerSec == 2)
        #expect(later.bytesPerSec == 1280)

        // Advance past all samples -> cleanly decays to zero.
        let idle = window.snapshot(now: t0 + .seconds(2))
        #expect(idle.countPerSec == 0)
        #expect(idle.bytesPerSec == 0)
    }

    @Test("Latency quality tiers classify good, fair, poor, and offline states")
    func latencyQualityClassification() {
        #expect(ConnectionTelemetry.classifyQuality(transport: .quic, rttMs: 25) == .good)
        #expect(ConnectionTelemetry.classifyQuality(transport: .webSocket, rttMs: 79) == .good)
        #expect(ConnectionTelemetry.classifyQuality(transport: .quic, rttMs: 80) == .fair)
        #expect(ConnectionTelemetry.classifyQuality(transport: .webSocket, rttMs: 250) == .fair)
        #expect(ConnectionTelemetry.classifyQuality(transport: .quic, rttMs: 251) == .poor)
        #expect(ConnectionTelemetry.classifyQuality(transport: .offline, rttMs: 10) == .poor)
        #expect(ConnectionTelemetry.classifyQuality(transport: .connecting, rttMs: nil) == .unknown)
    }

    @Test("Compact and desktop labels format transport, RTT, codec, and byte rates concisely")
    func telemetryFormatting() {
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .quic, rttMs: 42) == "QUIC 42ms")
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .webSocket, rttMs: nil) == "WS")
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .connecting, rttMs: nil) == "…")

        #expect(ConnectionTelemetry.formatByteRate(0) == "0 B/s")
        #expect(ConnectionTelemetry.formatByteRate(512) == "512 B/s")
        #expect(ConnectionTelemetry.formatByteRate(18_432) == "18 KB/s")
        #expect(ConnectionTelemetry.formatByteRate(1_572_864) == "1.5 MB/s")
    }

    @MainActor
    @Test("ConnectionTelemetry records RTT, connect time, reconnects, and desktop FPS")
    func telemetryModelRecording() {
        let telemetry = ConnectionTelemetry()
        telemetry.setTransport(.quic)
        telemetry.recordRTT(.milliseconds(40))
        #expect(telemetry.rttMs == 40)
        #expect(telemetry.compactLabel == "QUIC 40ms")

        telemetry.recordConnectDuration(.milliseconds(820))
        #expect(telemetry.connectDurationMs == 820)

        telemetry.recordReconnect()
        #expect(telemetry.reconnectCount == 1)

        telemetry.recordDesktopFrame(codec: .h264)
        #expect(telemetry.desktopFPS >= 1)
        #expect(telemetry.desktopCompactLabel(codec: .h264, isStreaming: true).contains("QUIC"))
        #expect(telemetry.desktopCompactLabel(codec: .h264, isStreaming: true).contains("H.264"))
        #expect(telemetry.desktopCompactLabel(codec: .h264, isStreaming: true).contains("40ms"))

        telemetry.setTransport(.offline)
        #expect(telemetry.desktopFPS == 0)
        #expect(telemetry.terminalFramesPerSec == 0)
    }

    @MainActor
    @Test("AppSettings defaults showNetworkTelemetry to true and persists changes")
    func settingsNetworkTelemetryPersistence() {
        let suiteName = "ConnectionTelemetryTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let settings = AppSettings(defaults: defaults)
        #expect(settings.showNetworkTelemetry == true)

        settings.showNetworkTelemetry = false
        let reloaded = AppSettings(defaults: defaults)
        #expect(reloaded.showNetworkTelemetry == false)
    }
}
