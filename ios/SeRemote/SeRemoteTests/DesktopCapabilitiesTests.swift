import CoreGraphics
import Foundation
import ImageIO
import Testing

@testable import SeRemote

/// Frozen v1 capability contract (RV-003 / RV-004): wire shapes mirror
/// src-tauri/src/web/desktop_caps.rs + remote_desktop.rs, the negotiation is a
/// pure state machine, and nothing caps-gated is ever sent to an old host.
struct DesktopCapabilitiesTests {
    /// A minimal `info` for negotiation; `capsVersion` nil models an old host.
    private func info(capsVersion: Int?) -> DesktopInfo {
        var object: [String: Any] = [
            "supported": true, "viewEnabled": true, "controlEnabled": true,
            "permissions": ["screenRecording": true, "accessibility": true],
            "displays": [],
        ]
        if let capsVersion { object["desktopCapsVersion"] = capsVersion }
        // Fixture literals only; a decode failure is a test bug, not a case.
        return try! JSONDecoder().decode(DesktopInfo.self, from: WireJSON.data(from: object))
    }

    private func object(_ json: String) -> [String: Any] {
        // Fixture literals only; a parse failure is a test bug, not a case.
        try! WireJSON.object(from: Data(json.utf8))
    }

    /// `[String: Any]` is not Equatable; compare through NSDictionary.
    private func eq(_ lhs: [String: Any], _ rhs: [String: Any]) -> Bool {
        (lhs as NSDictionary) == (rhs as NSDictionary)
    }

    // MARK: Info

    @Test func infoDecodesCapsVersionHostStateAndWakeTarget() throws {
        let data = Data(#"""
        {"supported":true,"viewEnabled":true,"controlEnabled":true,
         "permissions":{"screenRecording":true,"accessibility":true},"displays":[],
         "desktopCapsVersion":1,
         "hostState":{"revision":7,"state":"locked"},
         "wakeTarget":{"macAddress":"aa:bb:cc:dd:ee:ff","lanIPv4":"192.168.1.20","udpPort":9,"prefixLength":24}}
        """#.utf8)
        let info = try JSONDecoder().decode(DesktopInfo.self, from: data)
        #expect(info.negotiatesCapabilities)
        #expect(info.hostState == DesktopHostState(revision: 7, state: .locked))
        #expect(info.hostState?.blocksFrames == true)
        #expect(info.wakeTarget == DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 24))
        #expect(info.wakeTarget?.isSendable == true)
    }

    /// An old host's info must keep decoding byte-for-byte: the new keys are
    /// optional and absent means "no capability contract".
    @Test func oldHostInfoDecodesWithoutCapsAndNeverNegotiates() throws {
        let info = self.info(capsVersion: nil)
        #expect(!info.negotiatesCapabilities)
        #expect(info.hostState == nil)
        #expect(info.wakeTarget == nil)
        var negotiation = DesktopCapabilities.Negotiation()
        #expect(negotiation.begin(info: info, offering: .offered) == nil)
        #expect(negotiation.phase == .unsupported)
    }

    @Test func hostStateDecodesUnknownStateAndReasonCode() throws {
        let data = Data(#"{"revision":3,"state":"hyperdrive","reasonCode":"SCREEN_UNSUPPORTED"}"#.utf8)
        let state = try JSONDecoder().decode(DesktopHostState.self, from: data)
        #expect(state.state == .unknown)
        #expect(state.reasonCode == "SCREEN_UNSUPPORTED")
        #expect(!state.blocksFrames)
        for (name, code): (String, DesktopHostState.Code) in [("ready", .ready), ("sleeping", .sleeping), ("waking", .waking),
                                                            ("permissions_missing", .permissionsMissing)] {
            let decoded = try JSONDecoder().decode(DesktopHostState.self,
                from: Data(#"{"revision":1,"state":"\#(name)"}"#.utf8))
            #expect(decoded.state == code)
        }
    }

    // MARK: Wire shapes (deny_unknown_fields on the host)

    @Test func handshakeCarriesExactlyTheHostsCamelCaseKeys() throws {
        let message = DesktopCapabilities.handshakeMessage(requestId: "6f1c9f2e-3f5a-4a4b-9c1d-2f0f5a6b7c8d",
                                                           offering: .offered)
        #expect(message["type"] as? String == "desktop_capabilities")
        #expect(message["version"] as? Int == 1)
        #expect(message["requestId"] as? String == "6f1c9f2e-3f5a-4a4b-9c1d-2f0f5a6b7c8d")
        let caps = try #require(message["capabilities"] as? [String: Any])
        #expect(Set(caps.keys) == ["cursorModes", "systemKeys", "audioCodecs", "virtualDisplayModes",
                                   "hostState", "dictation", "unlock", "wakeOnLAN", "clipboardImage",
                                   "disconnectLock", "pathStats", "visibilityPause"])
        #expect(caps["cursorModes"] as? [String] == ["positionReliableV1", "separateV1"])
        #expect((caps["systemKeys"] as? [String])?.sorted() == ["all_windows", "sleep", "space_left", "space_right", "spotlight"])
        #expect(caps["unlock"] as? Bool == false)
        #expect(caps["visibilityPause"] as? Bool == true)
        // The socket serialises the dictionary as-is: it must be valid JSON.
        #expect(JSONSerialization.isValidJSONObject(message as NSDictionary))
    }

    @Test func offeringDropsOnlyDatagramMediaOnWebSocket() {
        let withDatagrams = DesktopCapabilities.Model.offering(datagramsAvailable: true)
        let without = DesktopCapabilities.Model.offering(datagramsAvailable: false)
        #expect(withDatagrams.reliableCursor && withDatagrams.separateCursor && withDatagrams.audio)
        #expect(without.reliableCursor && !without.separateCursor && !without.audio)
        var expected = withDatagrams
        expected.cursorModes = ["positionReliableV1"]
        expected.audioCodecs = []
        #expect(without == expected)
    }

    @Test func gatedMessageShapesMatchHostVariants() throws {
        #expect(eq(DesktopCapabilities.visibilityMessage(visible: false), ["type": "set_visibility", "visible": false]))

        let key = DesktopCapabilities.systemKeyMessage(.allWindows, requestId: "r1")
        #expect(eq(key, ["type": "system_key", "key": "all_windows", "requestId": "r1"]))
        #expect(DesktopCapabilities.SystemKey.allCases.map(\.rawValue).sorted()
                == ["all_windows", "sleep", "space_left", "space_right", "spotlight"])

        let unlock = DesktopCapabilities.unlockMessage(password: "s3cret", lockRevision: 4, requestId: "r2")
        #expect(unlock["type"] as? String == "desktop_unlock")
        #expect(unlock["requestId"] as? String == "r2")
        #expect(unlock["lockRevision"] as? UInt64 == 4)
        #expect(unlock["password"] as? String == "s3cret")

        let png = Data([0x89, 0x50, 0x4e, 0x47])
        let copy = DesktopCapabilities.copyImageMessage(pngData: png, requestId: "r3")
        #expect(copy["type"] as? String == "copy_image_to_clipboard")
        #expect(copy["requestId"] as? String == "r3")
        #expect(copy["pngBase64"] as? String == png.base64EncodedString())
        #expect(copy["format"] == nil)

        let policy = DesktopCapabilities.disconnectPolicyMessage(.lock, requestId: "r4")
        #expect(eq(policy, ["type": "set_disconnect_policy", "requestId": "r4", "mode": "lock"]))
    }

    /// Mirrors the host's `valid_dictation`: non-empty, <= 2048 UTF-8 bytes,
    /// no control characters. Anything else is refused before it reaches the wire.
    @Test func dictationRefusesWhatTheHostWouldReject() throws {
        #expect(DesktopCapabilities.isSendableDictation("hello"))
        #expect(DesktopCapabilities.isSendableDictation(String(repeating: "中", count: 682))) // 2046 bytes
        #expect(!DesktopCapabilities.isSendableDictation(""))
        #expect(!DesktopCapabilities.isSendableDictation(String(repeating: "中", count: 683))) // 2049 bytes
        #expect(!DesktopCapabilities.isSendableDictation("line\u{0A}break"))
        #expect(DesktopCapabilities.dictationMessage(text: "ok", requestId: "r")?["requestId"] as? String == "r")
        #expect(DesktopCapabilities.dictationMessage(text: "") == nil)
    }

    @Test func wakeMagicPacketIsSixOctetsRepeatedSeventeenTimes() throws {
        let magic = try #require(DesktopCapabilities.wakeMagicPacket(macAddress: "AA:bb:cc:dd:ee:ff"))
        #expect(magic.count == 102)
        #expect(Array(magic.prefix(6)) == [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff])
        #expect(Array(magic.suffix(6)) == [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff])
        #expect(DesktopCapabilities.wakeMagicPacket(macAddress: "aa-bb-cc-dd-ee-01")?.count == 102)
        #expect(DesktopCapabilities.wakeMagicPacket(macAddress: "aa:bb:cc:dd:ee") == nil)
        #expect(DesktopCapabilities.wakeMagicPacket(macAddress: "zz:bb:cc:dd:ee:ff") == nil)
        #expect(DesktopCapabilities.wakeMessage(macAddress: "bad") == nil)
    }

    // MARK: Host -> client

    @Test func negotiatedParsesTheEchoedIntersectionAndRequiresVersion() throws {
        let ok = object(#"""
        {"type":"desktop_capabilities_ok","requestId":"abc","version":1,
         "capabilities":{"cursorModes":["positionReliableV1"],"systemKeys":["sleep"],
                         "audioCodecs":[],"virtualDisplayModes":[],"hostState":true,
                         "dictation":false,"unlock":false,"wakeOnLAN":true,"clipboardImage":true,
                         "disconnectLock":false,"pathStats":true,"visibilityPause":true}}
        """#)
        let model = try #require(DesktopCapabilities.negotiated(from: ok))
        #expect(model.reliableCursor)
        #expect(model.systemKeys == ["sleep"])
        #expect(model.allowsSystemKey(.sleep))
        #expect(!model.allowsSystemKey(.spotlight))
        #expect(model.hostState && model.pathStats && model.visibilityPause && model.wakeOnLAN && model.clipboardImage)
        #expect(!model.dictation && !model.disconnectLock)
        // The host always drops unlock; the client must never see it as true.
        #expect(!model.unlock)

        var foreign = ok
        foreign["version"] = 2
        #expect(DesktopCapabilities.negotiated(from: foreign) == nil)
    }

    @Test func eventParsersTolerateMissingAndUnknownFields() throws {
        let host = try #require(DesktopCapabilities.hostState(from: object(
            #"{"type":"host_state","revision":9,"state":"permissions_missing","reasonCode":"INPUT_PERMISSION_REQUIRED"}"#)))
        #expect(host == DesktopHostState(revision: 9, state: .permissionsMissing, reasonCode: "INPUT_PERMISSION_REQUIRED"))
        #expect(DesktopCapabilities.hostState(from: object(#"{"type":"host_state","state":"warp"}"#))?.state == .unknown)

        let stats = try #require(DesktopCapabilities.pathStats(from: object(
            #"{"type":"path_stats","kind":"lan","observedAtMs":1700000000000,"rttUs":42000,"sampleSource":"quic"}"#)))
        #expect(stats.kind == .lan && stats.rttMs == 42 && stats.sampleSource == "quic")
        // The host emits this when no carrier exists yet.
        let unknown = try #require(DesktopCapabilities.pathStats(from: object(#"{"type":"path_stats","kind":"unknown","observedAtMs":5}"#)))
        #expect(unknown.kind == .unknown && unknown.rttMs == nil)

        let cursor = try #require(DesktopCapabilities.cursorState(from: object(
            #"{"type":"cursor_state","epoch":2,"seq":7,"u":0.25,"v":0.75,"visible":false,"shape":"text"}"#)))
        #expect(cursor.epoch == 2 && cursor.seq == 7 && !cursor.visible && cursor.shape == "text")
        #expect(DesktopCapabilities.cursorState(from: object(#"{"type":"cursor_state","u":1}"#)) == nil)

        let result = try #require(DesktopCapabilities.actionResult(from: object(
            #"{"type":"desktop_action_result","requestId":"r9","action":"system_key","ok":false,"code":"INVALID_REQUEST"}"#)))
        #expect(result == DesktopCapabilities.ActionResult(requestId: "r9", action: "system_key", ok: false, code: "INVALID_REQUEST"))
        #expect(DesktopCapabilities.actionResult(from: object(#"{"type":"desktop_action_result"}"#)) == nil)
    }

    @Test func clipboardMatchesTheWireRequestAndRetainsOnlyItsReply() throws {
        var pending = DesktopCapabilities.ClipboardRequest(id: "current-copy")
        let message = DesktopCapabilities.copyImageMessage(pngData: Data([0x89]), requestId: pending.id)
        #expect(message["requestId"] as? String == pending.id)

        let stale = try #require(DesktopCapabilities.actionResult(from: object(
            #"{"type":"desktop_action_result","requestId":"previous-copy","action":"copy_image_to_clipboard","ok":true,"code":"clipboardOnly"}"#)))
        pending.receive(stale)
        pending.receive(.init(requestId: pending.id, action: "system_key", ok: true, code: nil))
        #expect(pending.result == nil)

        let current = try #require(DesktopCapabilities.actionResult(from: object(
            #"{"type":"desktop_action_result","requestId":"current-copy","action":"copy_image_to_clipboard","ok":false,"code":"CLIPBOARD_FAILED"}"#)))
        pending.receive(current)
        pending.receive(stale)
        #expect(pending.result == current)
    }

    @Test func unlockCarrierRequiresAValidPinAndAnActualDirectEndpoint() {
        let pin = String(repeating: "a", count: 64)
        let direct = SeWireTransportDescriptor(quicPort: 443, spkiSha256: pin)
        let relay = SeWireTransportDescriptor(quicPort: 443, spkiSha256: pin, mode: "relay")
        let unpinned = SeWireTransportDescriptor(quicPort: 443, spkiSha256: "")
        #expect(DesktopSocket.isPinnedDirectCarrier(descriptor: direct, candidate: nil))
        #expect(!DesktopSocket.isPinnedDirectCarrier(descriptor: relay, candidate: nil))
        #expect(!DesktopSocket.isPinnedDirectCarrier(descriptor: direct, candidate: .relay))
        #expect(DesktopSocket.isPinnedDirectCarrier(descriptor: relay, candidate: .lan))
        #expect(!DesktopSocket.isPinnedDirectCarrier(descriptor: unpinned, candidate: .lan))
    }

    @Test func unlockKeychainDoesNotUseASharedAccountForMissingHostIdentity() async {
        #expect(DesktopUnlockKeychain.account(hostID: nil) == nil)
        #expect(DesktopUnlockKeychain.account(hostID: "") == nil)
        #expect(DesktopUnlockKeychain.account(hostID: "mac-a") == "host:mac-a")
        #expect(DesktopUnlockKeychain.account(hostID: "mac-a") != DesktopUnlockKeychain.account(hostID: "mac-b"))
        #expect(!DesktopUnlockKeychain.hasPassword(hostID: nil))
        #expect(DesktopUnlockKeychain.save("unused", hostID: nil) == .unidentifiedHost)
        guard case .missing = await DesktopUnlockKeychain.read(hostID: nil) else {
            Issue.record("An unknown host must never read a keychain item")
            return
        }
    }

    // MARK: Negotiation state machine

    @Test func negotiationAgreesOnMatchingOkOnly() throws {
        var negotiation = DesktopCapabilities.Negotiation()
        let message = negotiation.begin(info: info(capsVersion: 1), offering: .offered)
        let requestId = try #require(message?["requestId"] as? String)
        #expect(negotiation.isPending)
        #expect(negotiation.agreed == nil)

        // Another control frame while pending is not consumed and changes nothing.
        #expect(negotiation.receive(object(#"{"type":"meta","codec":"jpeg"}"#)) == nil)
        #expect(negotiation.isPending)

        let model = negotiation.receive(object(#"""
            {"type":"desktop_capabilities_ok","requestId":"\#(requestId)","version":1,
             "capabilities":{"visibilityPause":true,"hostState":true}}
            """#))
        #expect(model?.visibilityPause == true)
        #expect(negotiation.agreed == model)
        // A duplicate ok after the decision is inert.
        #expect(negotiation.receive(object(#"{"type":"desktop_capabilities_ok","requestId":"\#(requestId)","version":1,"capabilities":{}}"#)) == nil)
        #expect(negotiation.agreed == model)
    }

    @Test func negotiationRefusesForeignRequestIdErrorAndTimeout() throws {
        var mismatch = DesktopCapabilities.Negotiation()
        _ = mismatch.begin(info: info(capsVersion: 1), offering: .offered, requestId: "expected")
        #expect(mismatch.receive(object(#"{"type":"desktop_capabilities_ok","requestId":"other","version":1,"capabilities":{}}"#)) == nil)
        #expect(mismatch.phase == .refused(code: "REQUEST_ID_MISMATCH"))
        // Nothing is agreed afterwards, even by a later valid-looking ok.
        #expect(mismatch.receive(object(#"{"type":"desktop_capabilities_ok","requestId":"expected","version":1,"capabilities":{}}"#)) == nil)
        #expect(mismatch.agreed == nil)

        var rejected = DesktopCapabilities.Negotiation()
        _ = rejected.begin(info: info(capsVersion: 1), offering: .offered)
        // The host refuses with a normal error frame, never an `ok:false`.
        #expect(rejected.receive(object(#"{"type":"error","code":"INVALID_REQUEST"}"#)) == nil)
        #expect(rejected.phase == .refused(code: "INVALID_REQUEST"))
        rejected.timeout()
        #expect(rejected.phase == .refused(code: "INVALID_REQUEST"))

        var slow = DesktopCapabilities.Negotiation()
        _ = slow.begin(info: info(capsVersion: 1), offering: .offered)
        slow.timeout()
        #expect(slow.phase == .refused(code: "TIMEOUT"))
        #expect(slow.agreed == nil)
    }

    @Test func negotiationCannotBeginTwice() throws {
        var negotiation = DesktopCapabilities.Negotiation()
        _ = negotiation.begin(info: info(capsVersion: 1), offering: .offered, requestId: "first")
        _ = negotiation.begin(info: info(capsVersion: 1), offering: .offered, requestId: "second")
        // Only the id actually on the wire completes the handshake.
        #expect(negotiation.receive(object(#"{"type":"desktop_capabilities_ok","requestId":"first","version":1,"capabilities":{}}"#)) != nil)
    }

    /// Round trip: what the client offers parses back as the same model, so the
    /// intersection the host echoes can be compared with what was offered.
    @Test func capabilitiesObjectRoundTripsThroughTheParser() {
        let offered = DesktopCapabilities.Model.offering(datagramsAvailable: true)
        let parsed = DesktopCapabilities.model(from: DesktopCapabilities.capabilitiesObject(offered))
        #expect(parsed == offered)
    }
}

/// Worker-side admission (RV-004): a hidden stream decodes nothing, and the
/// generation/transport stays intact so resuming needs no reconfigure.
struct DesktopFrameWorkerVisibilityTests {
    private let width = 128
    private let height = 128

    /// One solid JPEG keyframe in the engine wire format (length + JSON + JPEG).
    private func keyframe() throws -> Data {
        let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                             bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                             bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(red: 0, green: 1, blue: 0, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let image = try #require(context.makeImage())
        let data = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 1] as CFDictionary)
        #expect(CGImageDestinationFinalize(destination))
        let payload = data as Data
        let header: [String: Any] = ["type": "key", "display": "display-1", "seq": 1, "w": width, "h": height,
                                     "tiles": [["x": 0, "y": 0, "w": width, "h": height, "len": payload.count]]]
        let json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
        let length = UInt32(json.count)
        return Data([UInt8((length >> 24) & 255), UInt8((length >> 16) & 255),
                     UInt8((length >> 8) & 255), UInt8(length & 255)]) + json + payload
    }

    @Test func hiddenWorkerRejectsSubmissionsWithoutTouchingGeneration() async throws {
        let worker = DesktopFrameWorker()
        #expect(worker.isVisible)
        _ = await worker.configure(generation: 1, display: "display-1", newStream: true)
        await worker.acknowledge("display-1", generation: 1)

        worker.setVisible(false)
        #expect(!worker.isVisible)
        #expect(!worker.submit(try keyframe(), generation: 1))

        worker.setVisible(true)
        #expect(worker.submit(try keyframe(), generation: 1))
        worker.finish()
    }

    /// A frame buffered before the hide must not be decoded afterwards: the
    /// gate is re-read on the actor for every dequeued job.
    @Test func bufferedFrameIsSkippedWhenHiddenBeforeDecode() async throws {
        let worker = DesktopFrameWorker()
        _ = await worker.configure(generation: 1, display: "display-1", newStream: true)
        await worker.acknowledge("display-1", generation: 1)
        #expect(worker.submit(try keyframe(), generation: 1))
        worker.setVisible(false)
        var published = 0
        await worker.run { _ in
            published += 1
            worker.finish()
        }
        #expect(published == 0)
    }
}
