import Foundation
import Testing
@testable import SeRemote

/// T15: the 15-byte `0x17` cursor datagram, epoch/seq sequencing and the shape
/// order, against the host's `se_transport::encode_desktop_cursor`.
@Suite("Desktop cursor datagram")
struct DesktopCursorDatagramTests {
    /// Golden bytes produced by the Rust encoder for
    /// epoch=7 seq=9 u=0.5 v=0.25 visible=true shape=pointingHand(3).
    private static let golden: [UInt8] = [
        0x17,
        0x00, 0x00, 0x00, 0x07,
        0x00, 0x00, 0x00, 0x09,
        0x7F, 0xFF, // u = 0.5 -> 32767
        0x3F, 0xFF, // v = 0.25 -> 16383
        0x01,
        0x03,
    ]

    @Test func decodesTheGoldenPacket() {
        let packet = SeDesktopCursorPacket.decode(Data(Self.golden))
        #expect(packet != nil)
        #expect(packet?.epoch == 7)
        #expect(packet?.seq == 9)
        #expect(abs((packet?.u ?? 0) - 0.5) < 0.0001)
        #expect(abs((packet?.v ?? 0) - 0.25) < 0.0001)
        #expect(packet?.visible == true)
        #expect(packet?.shape == .pointingHand)
    }

    @Test func encodeIsByteCompatibleWithTheHost() {
        let packet = SeDesktopCursorPacket(epoch: 7, seq: 9, u: 32767.0 / 65_535.0, v: 16383.0 / 65_535.0,
                                           visible: true, shape: .pointingHand)
        #expect(Array(packet.encode()) == Self.golden)
    }

    @Test func rejectsMalformedPackets() {
        // Wrong kind.
        var wrongKind = Self.golden; wrongKind[0] = 0x16
        #expect(SeDesktopCursorPacket.decode(Data(wrongKind)) == nil)
        // Wrong length (too short / too long).
        #expect(SeDesktopCursorPacket.decode(Data(Self.golden.dropLast())) == nil)
        #expect(SeDesktopCursorPacket.decode(Data(Self.golden) + Data([0])) == nil)
        // visible > 1.
        var badVisible = Self.golden; badVisible[13] = 2
        #expect(SeDesktopCursorPacket.decode(Data(badVisible)) == nil)
        // shape > 7.
        var badShape = Self.golden; badShape[14] = 8
        #expect(SeDesktopCursorPacket.decode(Data(badShape)) == nil)
    }

    @Test func shapeOrderMatchesTheFrozenContract() {
        #expect(SeDesktopCursorPacket.Shape.allCases.map(\.rawValue) == Array(0...7))
        #expect(SeDesktopCursorPacket.Shape(rawValue: 0) == .arrow)
        #expect(SeDesktopCursorPacket.Shape(rawValue: 1) == .iBeam)
        #expect(SeDesktopCursorPacket.Shape(rawValue: 2) == .crosshair)
        #expect(SeDesktopCursorPacket.Shape(rawValue: 3) == .pointingHand)
        #expect(SeDesktopCursorPacket.Shape(rawValue: 4) == .openHand)
        #expect(SeDesktopCursorPacket.Shape(rawValue: 5) == .closedHand)
        #expect(SeDesktopCursorPacket.Shape(rawValue: 6) == .resizeHorizontal)
        #expect(SeDesktopCursorPacket.Shape(rawValue: 7) == .resizeVertical)
        #expect(SeDesktopCursorPacket.Shape(rawValue: 8) == nil)
    }

    @Test func trackerDropsStaleEpochsAndOutOfOrderSequences() {
        let tracker = DesktopCursorTracker()
        let first = tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: 10, u: 0.1, v: 0.2, visible: true, shape: .arrow),
                                   expectedEpoch: 1, now: 1)
        #expect(first?.seq == 10)
        // Out-of-order (older seq) is dropped.
        #expect(tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: 9, u: 0.5, v: 0.5, visible: true, shape: .arrow),
                               expectedEpoch: 1, now: 2) == nil)
        // Duplicate is dropped.
        #expect(tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: 10, u: 0.5, v: 0.5, visible: true, shape: .arrow),
                               expectedEpoch: 1, now: 3) == nil)
        // A foreign epoch is dropped.
        #expect(tracker.accept(SeDesktopCursorPacket(epoch: 2, seq: 1, u: 0.5, v: 0.5, visible: true, shape: .arrow),
                               expectedEpoch: 1, now: 4) == nil)
        // Newer seq in the right epoch is accepted.
        #expect(tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: 11, u: 0.3, v: 0.4, visible: true, shape: .iBeam),
                               expectedEpoch: 1, now: 5)?.seq == 11)
        #expect(tracker.currentSeq == 11)
        #expect(tracker.currentEpoch == 1)
    }

    @Test func trackerFollowsTheMetaEpochWhenItChanges() {
        let tracker = DesktopCursorTracker()
        _ = tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: 100, u: 0, v: 0, visible: true, shape: .arrow), expectedEpoch: 1, now: 0)
        // The host restarts the stream: meta publishes epoch 2 and the tracker
        // accepts the restarted sequence numbers from 0.
        let next = tracker.accept(SeDesktopCursorPacket(epoch: 2, seq: 0, u: 0, v: 0, visible: true, shape: .arrow), expectedEpoch: 2, now: 1)
        #expect(next?.epoch == 2)
        #expect(next?.seq == 0)
        // The old epoch's samples no longer move the cursor.
        #expect(tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: 200, u: 0, v: 0, visible: true, shape: .arrow), expectedEpoch: 2, now: 2) == nil)
    }

    @Test func trackerResetForgetsTheEpoch() {
        let tracker = DesktopCursorTracker()
        _ = tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: 100, u: 0, v: 0, visible: true, shape: .arrow), expectedEpoch: nil, now: 0)
        tracker.reset()
        #expect(tracker.currentEpoch == nil)
        #expect(tracker.currentSeq == nil)
        // Any epoch is accepted again after a reset.
        #expect(tracker.accept(SeDesktopCursorPacket(epoch: 9, seq: 0, u: 0, v: 0, visible: true, shape: .arrow), expectedEpoch: nil, now: 1) != nil)
    }

    @Test func sequenceArithmeticToleratesWraparound() {
        let tracker = DesktopCursorTracker()
        _ = tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: UInt32.max, u: 0, v: 0, visible: true, shape: .arrow), expectedEpoch: 1, now: 0)
        #expect(tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: 0, u: 0, v: 0, visible: true, shape: .arrow), expectedEpoch: 1, now: 1) != nil)
    }

    @Test func staleSampleHidesTheOverlay() {
        let tracker = DesktopCursorTracker()
        let sample = tracker.accept(SeDesktopCursorPacket(epoch: 1, seq: 1, u: 0.5, v: 0.5, visible: true, shape: .arrow), expectedEpoch: 1, now: 10)!
        #expect(!DesktopCursorTracker.isStale(sample, now: 10.1))
        #expect(!DesktopCursorTracker.isStale(sample, now: 10.5))
        #expect(DesktopCursorTracker.isStale(sample, now: 10.51))
        #expect(DesktopCursorTracker.isStale(sample, now: 9))
    }

    @Test func reliableShapeNamesMapToTheSameShapes() {
        #expect(DesktopCursorShapeName.shape(fromWire: "arrow") == .arrow)
        #expect(DesktopCursorShapeName.shape(fromWire: "iBeam") == .iBeam)
        #expect(DesktopCursorShapeName.shape(fromWire: "resizeVertical") == .resizeVertical)
        #expect(DesktopCursorShapeName.shape(fromWire: "somethingNew") == .arrow)
    }

    @Test func transportRoutesMediaDatagramsBeforeTheChunkDecoder() {
        let origin = URL(string: "https://host.example:8443")!
        let transport = SeQuicTransport(
            descriptor: SeWireTransportDescriptor(quicPort: 8443, spkiSha256: String(repeating: "ab", count: 32)),
            origin: origin,
            credentials: HostCredentials(accessURL: origin, bearer: "fixture")
        )
        let sink = MediaSink()
        transport.observeMediaDatagrams { sink.append($0) }
        transport.ingestDatagram(Data(Self.golden))
        #expect(sink.count == 1)
        if case .cursor(let packet)? = sink.last {
            #expect(packet.seq == 9)
        } else {
            Issue.record("expected a cursor datagram")
        }
        // Audio takes the same path.
        transport.ingestDatagram(SeDesktopAudioPacket(epoch: 1, seq: 1, sampleTime: 960, discontinuity: false, opus: Data([1, 2, 3, 4])).encode())
        #expect(sink.count == 2)
        // A malformed media datagram is dropped, never dispatched.
        transport.ingestDatagram(Data([0x17, 0, 0]))
        #expect(sink.count == 2)
        // A video chunk is not a media datagram.
        transport.ingestDatagram(SeWireDatagram.chunk(kind: .desktopFrameChunk, sequence: 1, payload: Data([1, 2, 3, 4]), payloadBudget: 2)[0])
        #expect(sink.count == 2)
    }

    nonisolated private final class MediaSink: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [SeDesktopMediaDatagram] = []
        func append(_ item: SeDesktopMediaDatagram) { lock.withLock { items.append(item) } }
        var count: Int { lock.withLock { items.count } }
        var last: SeDesktopMediaDatagram? { lock.withLock { items.last } }
    }

    @Test func capabilitiesParseAudioAndVirtualDisplayState() {
        let audio = DesktopCapabilities.audioState(from: [
            "type": "audio_state", "enabled": true, "epoch": 3, "codec": "opus",
            "sampleRate": 48_000, "channels": 2, "frameSamples": 960, "requestId": "r1",
        ])
        #expect(audio?.enabled == true)
        #expect(audio?.epoch == 3)
        #expect(audio?.isDecodable == true)
        let refused = DesktopCapabilities.audioState(from: [
            "type": "audio_state", "enabled": false, "epoch": 0, "codec": "opus",
            "sampleRate": 48_000, "channels": 2, "frameSamples": 960, "code": "SYSTEM_ACTION_DENIED",
        ])
        #expect(refused?.isDecodable == false)
        #expect(refused?.code == "SYSTEM_ACTION_DENIED")
        #expect(DesktopCapabilities.audioState(from: ["type": "audio_state"]) == nil)

        let lease = DesktopCapabilities.virtualDisplayState(from: [
            "type": "virtual_display_state", "status": "active", "displayId": "42", "width": 1470, "height": 320,
        ])
        #expect(lease?.status == .active)
        #expect(lease?.width == 1470)
        #expect(lease?.height == 320)
        #expect(DesktopCapabilities.virtualDisplayState(from: ["type": "virtual_display_state", "status": "bogus"]) == nil)
    }

    @Test func typedMessagesMatchTheFrozenContract() {
        let audio = DesktopCapabilities.setAudioMessage(enabled: true, requestId: "r")
        #expect(audio["type"] as? String == "set_audio")
        #expect(audio["enabled"] as? Bool == true)
        #expect(audio["requestId"] as? String == "r")
        let display = DesktopCapabilities.setVirtualDisplayMessage(mode: .fitPhone, viewportWidthPt: 390, viewportHeightPt: 844, moveWindows: true, requestId: "d")
        #expect(display["type"] as? String == "set_virtual_display")
        #expect(display["mode"] as? String == "fitPhone")
        #expect(display["moveWindows"] as? Bool == true)
        #expect(display["viewportWidthPt"] as? Int == 390)
        #expect(display["viewportHeightPt"] as? Int == 844)
        // Off carries no viewport.
        let off = DesktopCapabilities.setVirtualDisplayMessage(mode: .off, moveWindows: false)
        #expect(off["mode"] as? String == "off")
        #expect(off["viewportWidthPt"] == nil)
    }

    @Test func offeredModelStripsDatagramOnlyCapabilitiesOnWebSocket() {
        let onQuic = DesktopCapabilities.Model.offering(datagramsAvailable: true)
        #expect(onQuic.cursorModes.contains("separateV1"))
        #expect(onQuic.audio)
        #expect(onQuic.virtualDisplayModes.contains("fitPhone"))
        let onWebSocket = DesktopCapabilities.Model.offering(datagramsAvailable: false)
        #expect(!onWebSocket.separateCursor)
        #expect(onWebSocket.reliableCursor)
        #expect(!onWebSocket.audio)
    }
}
