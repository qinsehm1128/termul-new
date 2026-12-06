import Foundation
import Testing
@testable import SeRemote

@Suite("Hybrid LAN + Tailscale + Relay adaptive connection")
struct HybridConnectionTests {
    private static let samplePin = String(repeating: "ab", count: 32)
    private static let lanURL = URL(string: "http://192.168.1.10:59048")!
    private static let tailnetURL = URL(string: "http://100.64.0.9:59048")!
    private static let relayURL = URL(string: "http://45.119.99.93:8443")!

    private static var sampleEndpoints: [RemoteEndpoint] {
        [
            RemoteEndpoint(kind: .relay, originURL: relayURL, quicHost: "45.119.99.93", quicPort: 8443),
            RemoteEndpoint(kind: .tailnet, originURL: tailnetURL, quicHost: "100.64.0.9", quicPort: 59048, dns: "mac.ts.net"),
            RemoteEndpoint(kind: .lan, originURL: lanURL, quicHost: "192.168.1.10", quicPort: 59048)
        ]
    }

    private static var sampleDescriptor: SeWireTransportDescriptor {
        SeWireTransportDescriptor(
            quicPort: 8443,
            quicHost: "45.119.99.93",
            spkiSha256: samplePin,
            alpn: SeWire.alpn,
            mode: "relay",
            datagrams: true,
            candidates: [
                SeWireTransportCandidate(kind: .tailnet, addr: "100.64.0.9:59048", dns: "mac.ts.net"),
                SeWireTransportCandidate(kind: .lan, addr: "192.168.1.10:59048")
            ],
            endpoints: sampleEndpoints,
            httpOrigins: [lanURL.absoluteString, tailnetURL.absoluteString, relayURL.absoluteString]
        )
    }

    private struct FakeError: Error, Sendable {
        let label: String
    }

    // MARK: - Priority ordering

    @Test("Ordered candidates enforce LAN > Tailnet > Relay priority and deduplicate")
    func orderedCandidatesPriority() {
        let ordered = HybridEndpointRacer.orderedCandidates(
            primaryOrigin: Self.relayURL,
            endpoints: Self.sampleEndpoints,
            descriptor: Self.sampleDescriptor
        )
        #expect(ordered.map(\.kind) == [.lan, .tailnet, .relay])
        #expect(ordered[0].originURL == Self.lanURL)
        #expect(ordered[1].originURL == Self.tailnetURL)
        #expect(ordered[2].originURL == Self.relayURL)
    }

    @Test("LAN beats an earlier Relay response within the LAN grace window")
    func lanBeatsEarlyRelayWithinGrace() async {
        let candidates = HybridEndpointRacer.orderedCandidates(
            primaryOrigin: Self.relayURL,
            endpoints: Self.sampleEndpoints
        )
        var tuning = HybridEndpointRacer.Tuning()
        tuning.lanGrace = .milliseconds(150)
        tuning.tailnetGrace = .milliseconds(150)

        let result: HybridEndpointRacer.RaceResult<String> = await HybridEndpointRacer.race(
            candidates: candidates,
            tuning: tuning,
            httpProbe: { candidate in
                switch candidate.kind {
                case .relay:
                    return .reachable(rtt: .milliseconds(80))
                case .tailnet:
                    try? await Task.sleep(for: .milliseconds(25))
                    return .reachable(rtt: .milliseconds(28))
                case .lan:
                    try? await Task.sleep(for: .milliseconds(45))
                    return .reachable(rtt: .milliseconds(4))
                }
            }
        )
        guard case .won(let winner) = result else {
            Issue.record("Expected LAN winner, got \(result)")
            return
        }
        #expect(winner.kind == .lan)
        #expect(winner.originURL == Self.lanURL)
        #expect(winner.transport == .http)
    }

    // MARK: - 5G fallback when LAN origin fails

    @Test("When paired LAN origin fails on 5G, racer falls back to Tailnet or Relay")
    func lanFailureOn5GFallsBackToTailnetThenRelay() async {
        let candidates = HybridEndpointRacer.orderedCandidates(
            primaryOrigin: Self.lanURL,
            endpoints: Self.sampleEndpoints
        )
        var tuning = HybridEndpointRacer.Tuning()
        tuning.lanGrace = .milliseconds(60)
        tuning.tailnetGrace = .milliseconds(60)

        // Scenario 1: LAN unreachable on 5G, Tailscale active -> Tailnet wins over Relay.
        let tailnetWin: HybridEndpointRacer.RaceResult<String> = await HybridEndpointRacer.race(
            candidates: candidates,
            tuning: tuning,
            httpProbe: { candidate in
                switch candidate.kind {
                case .lan:
                    return .unreachable(FakeError(label: "lan_unreachable"))
                case .tailnet:
                    try? await Task.sleep(for: .milliseconds(20))
                    return .reachable(rtt: .milliseconds(26))
                case .relay:
                    return .reachable(rtt: .milliseconds(90))
                }
            }
        )
        guard case .won(let w1) = tailnetWin else {
            Issue.record("Expected Tailnet win, got \(tailnetWin)")
            return
        }
        #expect(w1.kind == .tailnet)
        #expect(w1.originURL == Self.tailnetURL)

        // Scenario 2: LAN and Tailnet unreachable on 5G -> Relay wins cleanly.
        let relayWin: HybridEndpointRacer.RaceResult<String> = await HybridEndpointRacer.race(
            candidates: candidates,
            tuning: tuning,
            httpProbe: { candidate in
                switch candidate.kind {
                case .lan:
                    return .unreachable(FakeError(label: "lan_unreachable"))
                case .tailnet:
                    return .unreachable(FakeError(label: "tailnet_down"))
                case .relay:
                    try? await Task.sleep(for: .milliseconds(15))
                    return .reachable(rtt: .milliseconds(86))
                }
            }
        )
        guard case .won(let w2) = relayWin else {
            Issue.record("Expected Relay win, got \(relayWin)")
            return
        }
        #expect(w2.kind == .relay)
        #expect(w2.originURL == Self.relayURL)
    }

    // MARK: - QUIC-direct bypasses dead HTTP probe

    @Test("Pinned QUIC connect succeeds directly even when all HTTP health probes fail")
    func quicDirectBypassesDeadHTTPProbe() async {
        let candidates = HybridEndpointRacer.orderedCandidates(
            primaryOrigin: Self.relayURL,
            endpoints: Self.sampleEndpoints,
            descriptor: Self.sampleDescriptor
        )
        let quicTargets = HybridEndpointRacer.orderedQuicTargets(
            primaryOrigin: Self.relayURL,
            endpoints: Self.sampleEndpoints,
            descriptor: Self.sampleDescriptor
        )
        var tuning = HybridEndpointRacer.Tuning()
        tuning.lanGrace = .milliseconds(50)
        tuning.tailnetGrace = .milliseconds(50)
        tuning.sameTierQuicGrace = .milliseconds(50)

        let result: HybridEndpointRacer.RaceResult<String> = await HybridEndpointRacer.race(
            candidates: candidates,
            quicTargets: quicTargets,
            tuning: tuning,
            httpProbe: { _ in
                .unreachable(FakeError(label: "http_blocked_or_localhost_only"))
            },
            quicProbe: { target in
                if target.kind == .tailnet {
                    return .reachable(rtt: .milliseconds(22), quicHandle: "quic-tailnet")
                }
                return .unreachable(FakeError(label: "quic_unreachable"))
            }
        )
        guard case .won(let winner) = result else {
            Issue.record("Expected QUIC direct win, got \(result)")
            return
        }
        #expect(winner.kind == .tailnet)
        #expect(winner.transport == .quic)
        #expect(winner.quicHandle == "quic-tailnet")
    }

    // MARK: - 5G UDP-blocked fallback to HTTP/WS relay

    @Test("When 5G blocks UDP QUIC, racer automatically falls back to HTTP/WS relay")
    func udpBlockedOn5GFallsBackToRelayHTTPWS() async {
        let candidates = HybridEndpointRacer.orderedCandidates(
            primaryOrigin: Self.relayURL,
            endpoints: Self.sampleEndpoints,
            descriptor: Self.sampleDescriptor
        )
        let quicTargets = HybridEndpointRacer.orderedQuicTargets(
            primaryOrigin: Self.relayURL,
            endpoints: Self.sampleEndpoints,
            descriptor: Self.sampleDescriptor
        )
        var tuning = HybridEndpointRacer.Tuning()
        tuning.lanGrace = .milliseconds(40)
        tuning.tailnetGrace = .milliseconds(40)
        tuning.sameTierQuicGrace = .milliseconds(40)

        let result: HybridEndpointRacer.RaceResult<String> = await HybridEndpointRacer.race(
            candidates: candidates,
            quicTargets: quicTargets,
            tuning: tuning,
            httpProbe: { candidate in
                if candidate.kind == .relay {
                    return .reachable(rtt: .milliseconds(120))
                }
                return .unreachable(FakeError(label: "not_on_wifi_or_tailnet"))
            },
            quicProbe: { _ in
                .unreachable(FakeError(label: "udp_8443_blocked_on_5g"))
            }
        )
        guard case .won(let winner) = result else {
            Issue.record("Expected Relay HTTP/WS fallback win, got \(result)")
            return
        }
        #expect(winner.kind == .relay)
        #expect(winner.transport == .http)
        #expect(winner.originURL == Self.relayURL)
        #expect(winner.quicHandle == nil)
    }

    // MARK: - 5G <-> Wi-Fi promotion policy

    @Test("Promotion rules upgrade Relay -> Tailnet -> LAN and HTTP/WS -> QUIC")
    func promotionRulesForNetworkSwitching() {
        #expect(HybridEndpointRacer.shouldPromote(current: .relay, currentIsQuic: true, to: .lan, candidateIsQuic: false))
        #expect(HybridEndpointRacer.shouldPromote(current: .relay, currentIsQuic: true, to: .tailnet, candidateIsQuic: true))
        #expect(HybridEndpointRacer.shouldPromote(current: .tailnet, currentIsQuic: true, to: .lan, candidateIsQuic: true))
        #expect(HybridEndpointRacer.shouldPromote(current: .relay, currentIsQuic: false, to: .relay, candidateIsQuic: true))
        #expect(!HybridEndpointRacer.shouldPromote(current: .lan, currentIsQuic: true, to: .relay, candidateIsQuic: true))
        #expect(!HybridEndpointRacer.shouldPromote(current: .lan, currentIsQuic: true, to: .lan, candidateIsQuic: false))
    }

    // MARK: - Backward-compatible RemoteLink & SavedLinkRecord decoding + merge

    @Test("RemoteLink and SavedLinkRecord decode legacy JSON without endpoints and retain merged endpoints")
    func remoteLinkBackwardCompatAndMerge() throws {
        // Legacy RemoteLink JSON predating `endpoints`, `quicMode`, `quicCandidates`.
        let legacyLinkJSON = """
        {
          "id": "11111111-1111-1111-1111-111111111111",
          "title": "Mac Studio",
          "accessURL": "http://192.168.1.10:59048",
          "accessURLString": "http://192.168.1.10:59048",
          "bearer": "tok-123",
          "createdAt": 0,
          "isRevoked": false
        }
        """
        var link = try JSONDecoder().decode(RemoteLink.self, from: Data(legacyLinkJSON.utf8))
        #expect(link.endpoints == nil)
        #expect(link.hybridEndpoints.count == 1)
        #expect(link.hybridEndpoints[0].kind == .lan)
        #expect(link.hybridEndpoints[0].originURL == Self.lanURL)

        // Adopting a relay descriptor merges Relay + Tailnet + LAN without erasing LAN.
        link.adoptQuicDescriptor(Self.sampleDescriptor)
        #expect(link.hybridEndpoints.map(\.kind) == [.lan, .tailnet, .relay])

        // Later probe over LAN-only descriptor MUST NOT drop saved Relay or Tailnet endpoints!
        let lanOnlyDescriptor = SeWireTransportDescriptor(
            quicPort: 59048,
            quicHost: "192.168.1.22",
            spkiSha256: Self.samplePin,
            alpn: SeWire.alpn,
            mode: "direct",
            datagrams: true,
            candidates: [SeWireTransportCandidate(kind: .lan, addr: "192.168.1.22:59048")],
            endpoints: [RemoteEndpoint(kind: .lan, originURL: URL(string: "http://192.168.1.22:59048")!, quicHost: "192.168.1.22", quicPort: 59048)]
        )
        link.adoptQuicDescriptor(lanOnlyDescriptor)
        #expect(link.hybridEndpoints.map(\.kind) == [.lan, .tailnet, .relay])
        #expect(link.hybridEndpoints[0].originURL == URL(string: "http://192.168.1.22:59048")!)
        #expect(link.hybridEndpoints[1].originURL == Self.tailnetURL)
        #expect(link.hybridEndpoints[2].originURL == Self.relayURL)

        // Legacy SavedLinkRecord JSON without new hybrid fields still decodes.
        let legacyRecordJSON = """
        {
          "id": "22222222-2222-2222-2222-222222222222",
          "title": "Legacy Mac",
          "origin": "http://100.64.0.9:59048",
          "createdAt": 0
        }
        """
        let record = try JSONDecoder().decode(SavedLinkRecord.self, from: Data(legacyRecordJSON.utf8))
        #expect(record.endpoints == nil)
        #expect(record.quicMode == nil)
        #expect(record.quicCandidates == nil)
    }

    // MARK: - Top-bar telemetry badge labels

    @Test("Top-bar telemetry badge formats LAN, Tailnet, Relay, Relay·WS, and legacy QUIC labels")
    func topBarRouteBadgeLabels() {
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .quic, rttMs: 4, route: .lan) == "LAN 4ms")
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .quic, rttMs: 28, route: .tailnet) == "Tailnet 28ms")
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .quic, rttMs: 86, route: .relay) == "Relay 86ms")
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .webSocket, rttMs: 120, route: .relay) == "Relay·WS 120ms")
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .webSocket, rttMs: 9, route: .lan) == "LAN·WS 9ms")
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .webSocket, rttMs: 34, route: .tailnet) == "Tailnet·WS 34ms")
        // Legacy fallback when route is `.unknown`
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .quic, rttMs: 42) == "QUIC 42ms")
        #expect(ConnectionTelemetry.formatCompactLabel(transport: .webSocket, rttMs: nil) == "WS")
    }
}
