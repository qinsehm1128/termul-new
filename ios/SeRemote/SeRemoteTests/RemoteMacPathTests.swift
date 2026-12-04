import CoreGraphics
import Foundation
import Testing
@testable import SeRemote

@Suite("Remote Mac list presentation")
struct RemoteMacPathTests {
    private let a = RemoteLink(id: UUID(), title: "studio-m4", accessURL: URL(string: "https://192.168.1.20")!, bearer: "token-a")
    private var b: RemoteLink {
        var link = RemoteLink(id: UUID(), title: "travel-air", accessURL: URL(string: "https://travel.example")!, bearer: "token-b")
        link.hostId = "host-b"
        return link
    }

    @Test("Path badge comes from measured telemetry only; nothing measured yields an honest dash")
    func pathBadge() {
        #expect(RemoteMacsPresentation.pathBadge(telemetry: .relay(rttUs: nil), pathStats: nil) == String(localized: "Relay"))
        #expect(RemoteMacsPresentation.pathBadge(telemetry: .direct(kind: .lan, addr: "", rttUs: 12_000), pathStats: nil) == String(localized: "LAN"))
        #expect(RemoteMacsPresentation.pathBadge(telemetry: .direct(kind: .tailnet, addr: "", rttUs: nil), pathStats: nil) == String(localized: "Tailnet"))
        #expect(RemoteMacsPresentation.pathBadge(telemetry: .direct(kind: .p2p, addr: "", rttUs: nil), pathStats: nil) == String(localized: "P2P"))
        // No live telemetry: the host's path_stats sample is the fallback, else "—".
        #expect(RemoteMacsPresentation.pathBadge(telemetry: nil, pathStats: nil) == String(localized: "Path —"))
        let sample = DesktopCapabilities.PathStats(kind: .relay, observedAtMs: 1, rttUs: 148_000, sampleSource: "relayProbe")
        #expect(RemoteMacsPresentation.pathBadge(telemetry: nil, pathStats: sample) == String(localized: "Relay"))
    }

    @Test("RTT is the real measured value in ms or nil; never fabricated")
    func rtt() {
        #expect(RemoteMacsPresentation.currentRTTMs(telemetry: .direct(kind: .lan, addr: "", rttUs: 12_000), pathStats: nil) == 12)
        #expect(RemoteMacsPresentation.currentRTTMs(telemetry: .relay(rttUs: nil), pathStats: nil) == nil)
        let sample = DesktopCapabilities.PathStats(kind: .relay, observedAtMs: 1, rttUs: 148_000, sampleSource: "relayProbe")
        #expect(RemoteMacsPresentation.currentRTTMs(telemetry: nil, pathStats: sample) == 148)
        #expect(RemoteMacsPresentation.currentRTTMs(telemetry: nil, pathStats: nil) == nil)
    }

    @Test("Resolution comes from the decoded frame; no frame means no badge")
    func resolution() {
        #expect(RemoteMacsPresentation.resolutionLabel(CGSize(width: 2560, height: 1664)) == "2560×1664")
        #expect(RemoteMacsPresentation.resolutionLabel(.zero) == nil)
    }

    @Test("Only the current connected host is online; others show last-known and no live badges")
    func onlineRules() {
        let rows = RemoteMacsPresentation.present(
            saved: [a, b], active: a,
            path: .direct(kind: .lan, addr: "", rttUs: 12_000), pathStats: nil,
            frameSize: CGSize(width: 2560, height: 1664), hostState: .ready, phase: .connected,
            filter: false
        )
        #expect(rows.count == 2)
        #expect(rows[0].id == RemoteMacsPresentation.identity(of: a))
        #expect(rows[0].isCurrent)
        #expect(rows[0].isOnline)
        #expect(rows[0].rttMs == 12)
        #expect(rows[0].resolution == "2560×1664")
        #expect(rows[1].isCurrent == false)
        #expect(rows[1].isOnline == false)
        #expect(rows[1].rttMs == nil)
        #expect(rows[1].resolution == nil)
        #expect(rows[1].path == .unknown)
    }

    @Test("A failed phase means the current host is not online either")
    func offlineCurrent() {
        let rows = RemoteMacsPresentation.present(
            saved: [a], active: a, path: nil, pathStats: nil, frameSize: .zero,
            hostState: nil, phase: .failed("offline"), filter: false
        )
        #expect(rows.first?.isOnline == false)
    }

    @Test("Online filter keeps only online rows; duplicates by stable host id collapse")
    func filterAndDedupe() {
        var duplicate = a
        duplicate.title = "studio-m4 (old)"
        let rows = RemoteMacsPresentation.present(
            saved: [a, duplicate, b], active: a, path: nil, pathStats: nil, frameSize: .zero,
            hostState: nil, phase: .connected, filter: true
        )
        #expect(rows.count == 1)
        #expect(rows.first?.id == RemoteMacsPresentation.identity(of: a))
    }

    @Test("Sleeping current host is reported in hostState and never as a path fact")
    func sleepingState() {
        let rows = RemoteMacsPresentation.present(
            saved: [a], active: a, path: nil, pathStats: nil, frameSize: .zero,
            hostState: .sleeping, phase: .connected, filter: false
        )
        #expect(rows.first?.hostState == .sleeping)
        #expect(rows.first?.path == .unknown)
    }
}
