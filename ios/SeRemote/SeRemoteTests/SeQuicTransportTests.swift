import Foundation
import Testing
@testable import SeRemote

/// `se-wire/1` wire contract + transport discovery. These are pure-codec and
/// model tests: no QUIC stack is required, so a regression in channel framing,
/// SPKI pinning or fallback classification fails here, not on a device.
@Suite("se-wire transport")
struct SeQuicTransportTests {

    // MARK: - Stream error mapping

    @Test func streamTimeoutMapsToTransportTimeoutAndFallsBack() {
        let mapped = SeQuicTransport.transportError(from: SeQuicStreamCore.StreamError.timeout)
        #expect(mapped as? SeQuicTransport.TransportError == .timeout("rpc"))
        #expect(HostHTTP.mayFallBackToHTTP(mapped))
        #expect(HostHTTP.isTransientTransportFailure(mapped))
        // The raw stream error is what used to leak as "StreamError error 2".
        #expect(!HostHTTP.mayFallBackToHTTP(SeQuicStreamCore.StreamError.timeout))
    }

    @Test func streamClosedAndMalformedMapToStreamClosed() {
        for raw in [SeQuicStreamCore.StreamError.closed, .malformed] {
            let mapped = SeQuicTransport.transportError(from: raw)
            #expect(mapped as? SeQuicTransport.TransportError == .streamClosed)
            #expect(HostHTTP.mayFallBackToHTTP(mapped))
        }
    }

    @Test func nonStreamErrorsPassThroughUnchanged() {
        let pin = SeQuicTransport.transportError(from: SeQuicTransport.TransportError.pinRejected)
        #expect(pin as? SeQuicTransport.TransportError == .pinRejected)
    }

    // MARK: - Desktop stream restart

    private nonisolated final class FrameSink: @unchecked Sendable {
        private let lock = NSLock()
        private var frames: [Data] = []
        func append(_ data: Data) { lock.withLock { frames.append(data) } }
        var count: Int { lock.withLock { frames.count } }
    }

    private func desktopTransport() -> SeQuicTransport {
        let origin = URL(string: "https://host.example:8443")!
        return SeQuicTransport(
            descriptor: SeWireTransportDescriptor(quicPort: 8443, spkiSha256: String(repeating: "ab", count: 32)),
            origin: origin,
            credentials: HostCredentials(accessURL: origin, bearer: "fixture")
        )
    }

    /// The host restarts keyframe sequence numbers at 0 for every desktop
    /// stream. Reopening the desktop on the same QUIC transport must accept
    /// the new stream's first IDR instead of discarding it as stale (which
    /// left the phone on "connecting" until seq caught up).
    @Test func reopenedDesktopStreamAcceptsKeyframeSequenceRestart() {
        let transport = desktopTransport()
        let sink = FrameSink()
        transport.observeDatagramFrames { sink.append($0) }

        transport.deliverKeyframe(sequence: 876, payload: Data([1]))
        #expect(sink.count == 1)
        // Without a reset, the restarted stream's IDR looks stale.
        transport.deliverKeyframe(sequence: 0, payload: Data([2]))
        #expect(sink.count == 1)

        transport.resetDesktopFrameSequencing()
        transport.deliverKeyframe(sequence: 0, payload: Data([3]))
        #expect(sink.count == 2)
    }

    @Test func reopenedDesktopStreamDropsPendingDatagramFrame() {
        let transport = desktopTransport()
        let sink = FrameSink()
        transport.observeDatagramFrames { sink.append($0) }
        // Previous stream left a half-received frame pending at seq 900.
        transport.ingestDatagram(SeWireDatagram.chunk(
            kind: .desktopFrameChunk, sequence: 900, payload: Data([9, 9, 9, 9]), payloadBudget: 2
        )[0])

        transport.resetDesktopFrameSequencing()
        for packet in SeWireDatagram.chunk(
            kind: .desktopFrameChunk, sequence: 0, payload: Data([1, 2, 3, 4]), payloadBudget: 2
        ) {
            transport.ingestDatagram(packet)
        }
        #expect(sink.count == 1)
    }

    // MARK: - Desktop keyframe retry and codec label

    @Test func lostKeyframeIsReRequestedAfterRetryInterval() {
        let interval = DesktopH264Decoder.keyframeRetryInterval
        #expect(DesktopH264Decoder.shouldRequestKeyframe(lastRequestAt: nil, now: 100))
        #expect(!DesktopH264Decoder.shouldRequestKeyframe(lastRequestAt: 100, now: 100 + interval / 2))
        // Previously a single lost IDR meant no further request until the
        // host's 10 s periodic keyframe.
        #expect(DesktopH264Decoder.shouldRequestKeyframe(lastRequestAt: 100, now: 100 + interval))
        #expect(interval >= 1 && interval < 10)
    }

    @Test func everyCodecHasItsOwnTelemetryLabel() {
        #expect(DesktopCodec.hevc.displayName == "HEVC")
        #expect(DesktopCodec.h264.displayName == "H.264")
        #expect(DesktopCodec.jpeg.displayName == "JPEG")
    }

    // MARK: - Channel headers

    @Test func channelHeaderRoundTripsEveryKind() throws {
        for kind in SeWire.ChannelKind.allCases {
            let bytes = SeWire.encodeChannelHeader(kind)
            #expect(bytes.count == SeWire.channelHeaderLength)
            let decoded = try SeWire.decodeChannelHeader(bytes)
            #expect(decoded == kind)
        }
        #expect(SeWire.encodeChannelHeader(.acp) == Data([0x53, 0x01, 0x03]))
        #expect(SeWire.encodeChannelHeader(.terminal) == Data([0x53, 0x01, 0x04]))
        #expect(SeWire.encodeChannelHeader(.desktop) == Data([0x53, 0x01, 0x05]))
    }

    @Test func channelHeaderRejectsMalformedBytes() {
        #expect(throws: SeWire.CodecError.truncated) {
            _ = try SeWire.decodeChannelHeader(Data([0x53, 0x01]))
        }
        #expect(throws: SeWire.CodecError.badMagic) {
            _ = try SeWire.decodeChannelHeader(Data([0x00, 0x01, 0x01]))
        }
        #expect(throws: SeWire.CodecError.unsupportedVersion(0x02)) {
            _ = try SeWire.decodeChannelHeader(Data([0x53, 0x02, 0x01]))
        }
        #expect(throws: SeWire.CodecError.unknownChannelKind(0x09)) {
            _ = try SeWire.decodeChannelHeader(Data([0x53, 0x01, 0x09]))
        }
    }

    // MARK: - Frames

    @Test func textAndBinaryFramesRoundTrip() throws {
        let text = try SeWire.encodeText("hello")
        let maybeText = try SeWire.decodeFrame(text)
        let decoded = try #require(maybeText)
        #expect(decoded.type == .text)
        #expect(decoded.payload == Data("hello".utf8))
        #expect(decoded.consumed == text.count)
        let decodedText = try SeWire.decodeText(SeWireFrame(type: decoded.type, payload: decoded.payload))
        #expect(decodedText == "hello")

        let binary = try SeWire.encodeFrame(.binary, payload: Data([1, 2, 3, 4]))
        let maybeBinary = try SeWire.decodeFrame(binary)
        let bin = try #require(maybeBinary)
        #expect(bin.type == .binary)
        #expect(bin.payload == Data([1, 2, 3, 4]))
    }

    @Test func partialFrameStaysBuffered() throws {
        let full = try SeWire.encodeText("abcdef")
        let partial = full.prefix(full.count - 2)
        let decoded = try SeWire.decodeFrame(Data(partial))
        #expect(decoded == nil)
    }

    @Test func oversizeFrameIsRejected() {
        let payload = Data(repeating: 0xAB, count: 9)
        #expect(throws: SeWire.CodecError.oversize(9)) {
            _ = try SeWire.encodeFrame(.text, payload: payload, limit: 8)
        }
        // A hostile length header must be refused before buffering the body.
        var header = Data([SeWire.FrameType.text.rawValue])
        header.append(contentsOf: UInt32(64).bigEndianBytes)
        #expect(throws: SeWire.CodecError.oversize(64)) {
            _ = try SeWire.decodeFrame(header, limit: 8)
        }
    }

    @Test func decoderDrainsMultipleFrames() throws {
        var decoder = SeWireFrameDecoder(limit: 1024)
        decoder.append(try SeWire.encodeText("one"))
        decoder.append(try SeWire.encodeFrame(.ping, payload: Data([0, 0, 0, 0, 0, 0, 0, 7])))
        let frames = try decoder.drain()
        #expect(frames.count == 2)
        #expect(frames[0].type == .text)
        #expect(frames[1].type == .ping)
        #expect(decoder.bufferedByteCount == 0)
    }

    // MARK: - HTTP-over-QUIC RPC framing

    @Test func httpRpcRequestAndResponseFraming() throws {
        let meta = SeWireHttpRequestMeta(
            method: "GET",
            path: "/remote/transport",
            headers: ["authorization": "Bearer t", "origin": "https://host"]
        )
        let body = Data("payload".utf8)
        let wire = try SeWireRpc.encodeRequest(meta, body: body)

        var decoder = SeWireFrameDecoder()
        decoder.append(wire)
        let frames = try decoder.drain()
        #expect(frames.count == 3)
        let requestMeta = try SeWireRpc.decodeRequestMeta(from: frames[0])
        #expect(requestMeta.method == "GET")
        #expect(requestMeta.path == "/remote/transport")
        #expect(requestMeta.headers["authorization"] == "Bearer t")
        #expect(frames[1].type == .binary)
        #expect(frames[1].payload == body)
        #expect(frames[2].type == .close)

        let responseWire = try SeWireRpc.encodeResponse(
            SeWireHttpResponseMeta(status: 200, headers: ["content-type": "application/json"]),
            body: Data("{}".utf8)
        )
        var responseDecoder = SeWireFrameDecoder()
        responseDecoder.append(responseWire)
        let responseFrames = try responseDecoder.drain()
        let responseMeta = try SeWireRpc.decodeResponseMeta(from: responseFrames[0])
        #expect(responseMeta.status == 200)
        #expect(responseMeta.headers["content-type"] == "application/json")
    }

    // MARK: - Datagrams

    @Test func datagramRoundTrips() throws {
        let packet = SeWireDatagram.encode(
            kind: .desktopPointer, sequence: 7, chunkIndex: 1, chunkTotal: 3, payload: Data([9, 8, 7])
        )
        let decoded = try #require(SeWireDatagram.decode(packet))
        #expect(decoded.kind == .desktopPointer)
        #expect(decoded.sequence == 7)
        #expect(decoded.chunkIndex == 1)
        #expect(decoded.chunkTotal == 3)
        #expect(decoded.payload == Data([9, 8, 7]))
    }

    @Test func datagramChunkingSplitsPayload() {
        let chunks = SeWireDatagram.chunk(
            kind: .desktopFrameChunk, sequence: 1, payload: Data(repeating: 0x5A, count: 10), payloadBudget: 4
        )
        #expect(chunks.count == 3)
        let decoded = chunks.compactMap(SeWireDatagram.decode)
        #expect(decoded.map(\.chunkIndex) == [0, 1, 2])
        #expect(decoded.allSatisfy { $0.chunkTotal == 3 })
    }

    @Test func reassemblerAcceptsOutOfOrderChunks() {
        var reassembler = SeWireDatagramReassembler(maxFrameBytes: 1024)
        let payload = Data("reassemble me".utf8)
        let packets = SeWireDatagram.chunk(
            kind: .desktopFrameChunk, sequence: 9, payload: payload, payloadBudget: 4
        )
        var completed: Data?
        // Feed in reverse: the reassembler keys by chunk index, so order is free.
        for packet in packets.reversed() {
            guard let datagram = SeWireDatagram.decode(packet) else { continue }
            if case .completed(let sequence, let assembled) = reassembler.ingest(datagram) {
                #expect(sequence == 9)
                completed = assembled
            }
        }
        #expect(completed == payload)
    }

    @Test func reassemblerDropsOnlyFramesBehindTheLastEmitted() {
        var reassembler = SeWireDatagramReassembler(maxFrameBytes: 1024)
        _ = reassembler.ingest(SeWireDatagram(kind: .desktopFrameChunk, sequence: 5, chunkIndex: 0, chunkTotal: 1, payload: Data([1])))
        #expect(reassembler.lastCompletedSequence == 5)
        // A chunk of an already-passed frame is stale.
        let stale = SeWireDatagram(kind: .desktopFrameChunk, sequence: 4, chunkIndex: 0, chunkTotal: 2, payload: Data([2]))
        #expect(reassembler.ingest(stale) == .droppedStale(sequence: 4))
    }

    /// Reordering networks interleave the tail of frame N with the head of
    /// frame N+1. Both frames must still complete, in order.
    @Test func reassemblerCompletesInterleavedFrames() {
        var reassembler = SeWireDatagramReassembler(maxFrameBytes: 1024)
        func chunk(_ seq: UInt32, _ index: UInt16, _ byte: UInt8) -> SeWireDatagram {
            SeWireDatagram(kind: .desktopFrameChunk, sequence: seq, chunkIndex: index, chunkTotal: 2, payload: Data([byte]))
        }
        #expect(reassembler.ingest(chunk(6, 0, 1)) == nil)
        #expect(reassembler.ingest(chunk(7, 0, 3)) == nil)
        #expect(reassembler.ingest(chunk(6, 1, 2)) == .completed(sequence: 6, payload: Data([1, 2])))
        #expect(reassembler.ingest(chunk(7, 1, 4)) == .completed(sequence: 7, payload: Data([3, 4])))
    }

    /// An incomplete frame never blocks a newer one, and is retired once a
    /// newer frame is emitted.
    @Test func reassemblerSkipsALostFrameWithoutStalling() {
        var reassembler = SeWireDatagramReassembler(maxFrameBytes: 1024, maxPendingFrames: 2)
        _ = reassembler.ingest(SeWireDatagram(kind: .desktopFrameChunk, sequence: 1, chunkIndex: 0, chunkTotal: 2, payload: Data([1])))
        let next = reassembler.ingest(SeWireDatagram(kind: .desktopFrameChunk, sequence: 2, chunkIndex: 0, chunkTotal: 1, payload: Data([9])))
        #expect(next == .completed(sequence: 2, payload: Data([9])))
        #expect(reassembler.pendingChunkCount == 0)
        let late = SeWireDatagram(kind: .desktopFrameChunk, sequence: 1, chunkIndex: 1, chunkTotal: 2, payload: Data([2]))
        #expect(reassembler.ingest(late) == .droppedStale(sequence: 1))
    }

    @Test func reassemblerRejectsOversizeFrame() {
        var reassembler = SeWireDatagramReassembler(maxFrameBytes: 4)
        _ = reassembler.ingest(SeWireDatagram(kind: .desktopFrameChunk, sequence: 1, chunkIndex: 0, chunkTotal: 2, payload: Data([1, 2, 3, 4])))
        let overflow = reassembler.ingest(
            SeWireDatagram(kind: .desktopFrameChunk, sequence: 1, chunkIndex: 1, chunkTotal: 2, payload: Data([5, 6, 7, 8]))
        )
        #expect(overflow == .oversize(sequence: 1))
    }

    @Test func sequenceComparisonHandlesWrap() {
        #expect(SeWireDatagramReassembler.isNewer(2, than: 1))
        #expect(!SeWireDatagramReassembler.isNewer(1, than: 2))
        // Wrap: 0 is newer than UInt32.max in serial-number arithmetic.
        #expect(SeWireDatagramReassembler.isNewer(0, than: UInt32.max))
    }

    // MARK: - SPKI pinning (verified OpenSSL ECDSA P-256 vector)

    /// `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -subj /CN=se-wire-pin-test`
    /// SPKI SHA-256 = 6d7f4dccbbd1cd3cc3c71a1dbd656463237d201b663f0d37a2646887e1460503
    static let pinTestCertificateBase64 = """
    MIIBazCCARCgAwIBAgIUDYmDhGe1MOtCxXiZJEfikud13SYwCgYIKoZIzj0EAwIwGzEZMBcGA1UEAwwQc2Utd2lyZS1waW4tdGVzdDAeFw0yNjExMzAwNTU3MjJaFw0zNjExMjcwNTU3MjJaMBsxGTAXBgNVBAMMEHNlLXdpcmUtcGluLXRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASURllAohEKCHM4k64shYEnArvBBkO+5swrnw2ZQ6lepQDjY4vOQ8nlwzUQJeJfndExKZDNMkIMf4r45ogKGVCMozIwMDAdBgNVHQ4EFgQUztbLdeG4k8t7NJmc4aN8ZRrxYwIwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEAtlSo++w/0tRZLDrN9rlF1zuJ6PWN7haYGN4CzH/2ThcCIQCvshoDIBYUqxlZlX6BC1OpsXGJm+yre6M7z/SLIDyuLA==
    """
    static let expectedPin = "6d7f4dccbbd1cd3cc3c71a1dbd656463237d201b663f0d37a2646887e1460503"

    private func pinTestCertificateDER() -> Data? {
        Data(base64Encoded: Self.pinTestCertificateBase64.replacingOccurrences(of: "\n", with: ""))
    }

    @Test func spkiHashMatchesOpenSSLVector() throws {
        let der = try #require(pinTestCertificateDER())
        let hash = try #require(SeSpkiPinning.spkiSha256Hex(fromCertificateDER: der))
        #expect(hash == Self.expectedPin)
    }

    @Test func matchingPinIsAccepted() throws {
        let der = try #require(pinTestCertificateDER())
        #expect(SeSpkiPinning.certificateDERMatches(der, expectedSpkiSha256: Self.expectedPin))
    }

    @Test func wrongOrEmptyPinIsRejected() throws {
        let der = try #require(pinTestCertificateDER())
        let wrong = String(repeating: "a", count: 64)
        #expect(!SeSpkiPinning.certificateDERMatches(der, expectedSpkiSha256: wrong))
        #expect(!SeSpkiPinning.certificateDERMatches(der, expectedSpkiSha256: ""))
        #expect(!SeSpkiPinning.pinsMatch(Self.expectedPin, ""))
        #expect(!SeSpkiPinning.isValidPin(""))
        #expect(!SeSpkiPinning.isValidPin(String(repeating: "A", count: 64))) // uppercase
    }

    // MARK: - Transport descriptor compatibility

    @Test func descriptorDefaultsAndUsability() throws {
        let pin = String(repeating: "b", count: 64)
        let json = #"{"quicPort":4433,"spkiSha256":"\#(pin)"}"#
        let descriptor = try JSONDecoder().decode(SeWireTransportDescriptor.self, from: Data(json.utf8))
        #expect(descriptor.quicPort == 4433)
        #expect(descriptor.alpn == SeWire.alpn)
        #expect(descriptor.mode == "direct")
        #expect(descriptor.datagrams)
        #expect(descriptor.normalizedPin == pin)
        #expect(descriptor.isUsable)

        let emptyPin = try JSONDecoder().decode(
            SeWireTransportDescriptor.self,
            from: Data(#"{"quicPort":4433,"spkiSha256":""}"#.utf8)
        )
        #expect(!emptyPin.isUsable)
    }

    // MARK: - RemoteLink / SavedLinkRecord back-compat

    private func remoteLinkJSON(includeQuic: Bool) -> Data {
        let pin = String(repeating: "c", count: 64)
        var object: [String: Any] = [
            "id": UUID().uuidString,
            "title": "Desk",
            "accessURLString": "https://desk.example.test:8443/",
            "createdAt": 700_000_000.0
        ]
        if includeQuic {
            object["quicPort"] = 4433
            object["quicHost"] = "desk.example.test"
            object["quicSpkiSha256"] = pin
            object["quicAlpn"] = SeWire.alpn
        }
        return try! JSONSerialization.data(withJSONObject: object)
    }

    @Test func remoteLinkDecodesLegacyRecordWithoutQuicFields() throws {
        let link = try JSONDecoder().decode(RemoteLink.self, from: remoteLinkJSON(includeQuic: false))
        #expect(link.quicPort == nil)
        #expect(link.quicDescriptor == nil)
    }

    @Test func remoteLinkDecodesQuicFields() throws {
        let pin = String(repeating: "c", count: 64)
        let link = try JSONDecoder().decode(RemoteLink.self, from: remoteLinkJSON(includeQuic: true))
        #expect(link.quicPort == 4433)
        #expect(link.quicDescriptor?.quicPort == 4433)
        #expect(link.quicDescriptor?.normalizedPin == pin)
    }

    private func savedLinkJSON(includeQuic: Bool) -> Data {
        let pin = String(repeating: "d", count: 64)
        var object: [String: Any] = [
            "id": UUID().uuidString,
            "title": "Desk",
            "origin": "https://desk.example.test:8443/",
            "createdAt": 700_000_000.0
        ]
        if includeQuic {
            object["quicPort"] = 4433
            object["quicHost"] = "desk.example.test"
            object["quicSpkiSha256"] = pin
            object["quicAlpn"] = SeWire.alpn
        }
        return try! JSONSerialization.data(withJSONObject: object)
    }

    @Test func savedLinkRecordDecodesLegacyRecordWithoutQuicFields() throws {
        let record = try JSONDecoder().decode(SavedLinkRecord.self, from: savedLinkJSON(includeQuic: false))
        #expect(record.quicPort == nil)
        #expect(record.quicSpkiSha256 == nil)
    }

    @Test func savedLinkRecordDecodesQuicFields() throws {
        let pin = String(repeating: "d", count: 64)
        let record = try JSONDecoder().decode(SavedLinkRecord.self, from: savedLinkJSON(includeQuic: true))
        #expect(record.quicPort == 4433)
        #expect(record.quicSpkiSha256 == pin)
    }

    // MARK: - HTTP pool reset

    @Test func resetPoolSwapsSessionAndBumpsGeneration() {
        let before = HostURLSession.generation
        let oldSession = HostURLSession.shared
        HostURLSession.resetPool(reason: "unit-test")
        #expect(HostURLSession.generation == before + 1)
        #expect(HostURLSession.shared !== oldSession)
    }

    @Test func onlyARealInterfaceChangeFlushesThePool() {
        // Baseline callback is never a change.
        #expect(!WorkspaceSession.isMeaningfulPathChange(wasSatisfied: nil, previousSignature: nil, signature: "en0"))
        // A VPN re-announcing the same path is noise.
        #expect(!WorkspaceSession.isMeaningfulPathChange(wasSatisfied: true, previousSignature: "utun4,en0|e=false|c=false", signature: "utun4,en0|e=false|c=false"))
        // Wi-Fi -> cellular, or coming back from no route, is a real change.
        #expect(WorkspaceSession.isMeaningfulPathChange(wasSatisfied: true, previousSignature: "en0", signature: "pdp_ip0"))
        #expect(WorkspaceSession.isMeaningfulPathChange(wasSatisfied: false, previousSignature: "en0", signature: "en0"))
    }

    @Test func concurrentPoolResetsAndDataRequestsNeverCrashOnInvalidatedSession() async {
        // Hammer concurrent task creation and pool invalidation on a dead local port.
        // Previously, reading `HostURLSession.shared` outside the lock allowed
        // `finishTasksAndInvalidate()` to race `data(for:)` and throw an uncaught
        // ObjC NSGenericException (SIGABRT).
        let req = URLRequest(url: URL(string: "http://127.0.0.1:1/health")!, timeoutInterval: 0.2)
        await withTaskGroup(of: Void.self) { group in
            for i in 0 ..< 24 {
                group.addTask {
                    if i.isMultiple(of: 3) {
                        HostURLSession.resetPool(reason: "stress-\(i)")
                    } else {
                        _ = try? await HostURLSession.data(for: req)
                    }
                }
            }
        }
        #expect(HostURLSession.generation > 0)
    }

    // MARK: - Fallback classification

    @Test func accessFailuresNeverFallBackToHTTP() {
        #expect(!HostHTTP.mayFallBackToHTTP(HostError.deviceRevoked))
        #expect(HostHTTP.mayFallBackToHTTP(SeQuicTransport.TransportError.timeout("x")))
        #expect(HostHTTP.mayFallBackToHTTP(SeQuicTransport.TransportError.notReady))
        #expect(!HostHTTP.mayFallBackToHTTP(SeQuicTransport.TransportError.pinRejected))
        #expect(!HostHTTP.mayFallBackToHTTP(SeQuicTransport.TransportError.closed(code: "DEVICE_REVOKED", message: "")))
    }

    // MARK: - Stream queue bounds (memory-leak fix)

    private func makeStreamCore() -> SeQuicStreamCore {
        SeQuicStreamCore(
            kind: .terminal,
            frameLimit: SeWire.maxFrameSize,
            queue: DispatchQueue(label: "test.stream-core")
        )
    }

    @Test func streamCoreStaysOpenBelowFrameCap() throws {
        let core = makeStreamCore()
        var bytes = Data()
        for _ in 0 ..< SeQuicStreamCore.maxQueuedFrames {
            bytes.append(try SeWire.encodeText("x"))
        }
        core.ingest(bytes)
        #expect(!core.isClosed, "exactly maxQueuedFrames buffered frames must not close the stream")
    }

    @Test func streamCoreClosesWhenQueuedFramesExceedCap() throws {
        let core = makeStreamCore()
        var bytes = Data()
        for _ in 0 ... SeQuicStreamCore.maxQueuedFrames {
            bytes.append(try SeWire.encodeText("x"))
        }
        core.ingest(bytes)
        #expect(core.isClosed, "a stalled consumer must close the stream instead of ballooning RAM")
    }

    @Test func streamCoreClosesWhenQueuedBytesExceedCap() throws {
        let core = makeStreamCore()
        // Two payloads just over half the byte cap each cross 16 MiB in two
        // ingest calls while staying under the per-frame wire limit.
        let half = SeQuicStreamCore.maxQueuedBytes / 2 + 1024
        var bytes = Data()
        bytes.append(try SeWire.encodeFrame(.binary, payload: Data(repeating: 1, count: half)))
        bytes.append(try SeWire.encodeFrame(.binary, payload: Data(repeating: 1, count: half)))
        core.ingest(bytes)
        #expect(core.isClosed, "byte overflow closes the stream even below the frame-count cap")
    }

    @Test func streamCoreDequeueAccountsBytesAndKeepsStreamOpen() async throws {
        let core = makeStreamCore()
        let frameBytes = try SeWire.encodeText("hello")
        // Enqueue and drain in alternating rounds: byte accounting must
        // decrement so cumulative traffic never trips the cap.
        for round in 0 ..< 40 {
            core.ingest(frameBytes)
            let frame = try await core.nextFrame(timeout: .seconds(2))
            #expect(frame != nil, "round \(round) yields the queued frame")
        }
        #expect(!core.isClosed)
    }

    // MARK: - ChatTranscriptCache eviction (disk-leak fix)

    private func transcriptSnapshot(id: String) -> CachedTranscript {
        CachedTranscript(
            schemaVersion: ChatTranscriptCache.schemaVersion,
            conversationId: id,
            sessionId: "session-\(id)",
            agentId: nil,
            cwd: "/tmp",
            watermark: 0,
            messages: [],
            tools: []
        )
    }

    private func transcriptCacheDirectory() -> URL {
        let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        return root
            .appendingPathComponent("SeRemote", isDirectory: true)
            .appendingPathComponent("chat-cache", isDirectory: true)
    }

    @Test func evictionRemovesExpiredTranscripts() throws {
        let directory = transcriptCacheDirectory()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let tag = "evict-test-\(UUID().uuidString)"
        let stale = directory.appendingPathComponent("\(tag)-stale.json")
        let fresh = directory.appendingPathComponent("\(tag)-fresh.json")
        defer {
            try? FileManager.default.removeItem(at: stale)
            try? FileManager.default.removeItem(at: fresh)
        }
        try Data("{}".utf8).write(to: stale)
        try Data("{}".utf8).write(to: fresh)
        // Backdate the stale file beyond the age horizon.
        let old = Date().addingTimeInterval(-31 * 24 * 60 * 60)
        try FileManager.default.setAttributes(
            [.modificationDate: old],
            ofItemAtPath: stale.path
        )
        ChatTranscriptCache.evictIfNeeded()
        #expect(!FileManager.default.fileExists(atPath: stale.path), "expired transcript evicted")
        #expect(FileManager.default.fileExists(atPath: fresh.path), "fresh transcript survives")
    }

    @Test func evictionCapsFileCountByRecency() throws {
        let directory = transcriptCacheDirectory()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let tag = "cap-test-\(UUID().uuidString)"
        var urls: [URL] = []
        defer { for url in urls { try? FileManager.default.removeItem(at: url) } }
        let now = Date()
        for index in 0 ..< 6 {
            let url = directory.appendingPathComponent("\(tag)-\(index).json")
            try Data("{}".utf8).write(to: url)
            try FileManager.default.setAttributes(
                [.modificationDate: now.addingTimeInterval(TimeInterval(index))],
                ofItemAtPath: url.path
            )
            urls.append(url)
        }
        ChatTranscriptCache.evictIfNeeded(maxFiles: 3, maxAge: 365 * 24 * 60 * 60)
        let surviving = urls.filter { FileManager.default.fileExists(atPath: $0.path) }
        // Other suites may share the simulator cache directory; assert the cap
        // as an upper bound rather than an exact global count.
        #expect(surviving.count <= 3, "count cap never retains more than maxFiles")
        // The two OLDEST of this test's batch must be gone: within a batch of
        // strictly increasing mtimes the count cap evicts oldest first.
        for index in 0 ..< 2 {
            #expect(
                !FileManager.default.fileExists(atPath: urls[index].path),
                "count cap evicts the oldest-modified transcripts first"
            )
        }
        _ = ChatTranscriptCache.load("nonexistent-\(tag)") // smoke: load path unaffected
        _ = transcriptSnapshot(id: tag) // smoke: snapshot type shape compiles
    }

    // MARK: - Ping slot race & liveness resilience

    @Test func pendingPingSlotResolvesImmediatelyWhenPongArrivesBeforeWait() async throws {
        let slot = PendingPingSlot()
        // Simulates a fast LAN pong arriving before the waiter task installs its continuation.
        slot.resolve(.success(()))
        // Duplicate resolves must be ignored safely without crashing.
        slot.resolve(.failure(SeQuicTransport.TransportError.timeout("late")))
        try await slot.wait()
    }

    @Test func pendingPingSlotResolvesWhenPongArrivesAfterWait() async throws {
        let slot = PendingPingSlot()
        Task {
            try? await Task.sleep(for: .milliseconds(15))
            slot.resolve(.success(()))
        }
        try await slot.wait()
    }

    @Test func pendingPingSlotPropagatesTimeoutFailure() async {
        let slot = PendingPingSlot()
        slot.resolve(.failure(SeQuicTransport.TransportError.timeout("ping")))
        var caughtTimeout = false
        do {
            try await slot.wait()
        } catch SeQuicTransport.TransportError.timeout {
            caughtTimeout = true
        } catch {
            caughtTimeout = false
        }
        #expect(caughtTimeout)
    }

    @Test func quicLivenessAndStreamBoundsMatchTerminalBurstResilienceDefaults() throws {
        let config = SeQuicTransport.Configuration()
        #expect(config.connectTimeout == .seconds(5))
        #expect(config.pingTimeout == .seconds(5))
        #expect(config.maxConsecutivePingFailures == 2)
        #expect(SeQuicStreamCore.maxQueuedFrames == 4096)
        #expect(SeQuicStreamCore.maxQueuedBytes == 16 * 1024 * 1024)

        nonisolated final class Counter: @unchecked Sendable {
            private let lock = NSLock()
            private var value = 0
            func inc() { lock.withLock { value += 1 } }
            func get() -> Int { lock.withLock { value } }
        }
        let counter = Counter()
        let core = SeQuicStreamCore(
            kind: .terminal,
            frameLimit: SeWire.maxFrameSize,
            queue: DispatchQueue(label: "test.stream-core.activity"),
            onActivity: { counter.inc() }
        )
        core.ingest(try SeWire.encodeText("hi"))
        #expect(counter.get() == 1)
    }
}

/// Phase 3B: dual `NWConnectionGroup` racing (persistent `groupRelay` +
/// concurrent `groupP2P`). Pure codec/model tests: no QUIC stack required, so
/// a regression in probe framing, backward-compatible descriptor decoding or
/// the ladder/promotion/fallback rules fails here, not on a device.
@Suite("Phase 3B dual-path")
struct SeDualPathTests {

    // MARK: - Helpers

    private func pin() -> String {
        // 64 hex chars: a well-formed (not otherwise meaningful) SPKI pin.
        String(repeating: "ab", count: 32)
    }

    private func candidate(_ kind: SeWireTransportCandidateKind, _ addr: String, dns: String? = nil) -> SeWireTransportCandidate {
        SeWireTransportCandidate(kind: kind, addr: addr, dns: dns)
    }

    private func descriptor(
        mode: String = "relay",
        candidates: [SeWireTransportCandidate]? = nil
    ) -> SeWireTransportDescriptor {
        SeWireTransportDescriptor(
            quicPort: 4433,
            quicHost: "host.example",
            spkiSha256: pin(),
            mode: mode,
            datagrams: true,
            candidates: candidates ?? []
        )
    }

    // MARK: - Datagram kinds

    @Test func datagramKindAllocatesPathProbeAndAck() {
        #expect(SeWire.DatagramKind.pathProbe.rawValue == 0x13)
        #expect(SeWire.DatagramKind.pathAck.rawValue == 0x14)
        #expect(SeWire.DatagramKind(rawValue: 0x13) == .pathProbe)
        #expect(SeWire.DatagramKind(rawValue: 0x14) == .pathAck)
    }

    // MARK: - PathProbe / PathAck binary codec

    @Test func pathProbeEncodesExactlyElevenBytes() {
        let probe = SePathProbe(nonce: 0x0102030405060708, candidateIdx: 0x0002)
        let bytes = probe.encode()
        #expect(bytes.count == 11)
        #expect(bytes.count == SePathProbe.encodedLength)
        let expected: [UInt8] = [0x13, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x00, 0x02]
        #expect([UInt8](bytes) == expected)
    }

    @Test func pathProbeRoundTrips() throws {
        let probe = SePathProbe(nonce: 0xDEADBEEFCAFEBABE, candidateIdx: 7)
        let decoded = try #require(SePathProbe.decode(probe.encode()))
        #expect(decoded == probe)
        #expect(decoded.nonce == 0xDEADBEEFCAFEBABE)
        #expect(decoded.candidateIdx == 7)
    }

    @Test func pathProbeRejectsMalformedInput() {
        // Truncated.
        #expect(SePathProbe.decode(Data([0x13, 0x00, 0x00])) == nil)
        // Trailing byte: exact length is enforced.
        var trailing = SePathProbe(nonce: 1, candidateIdx: 1).encode()
        trailing.append(0x00)
        #expect(SePathProbe.decode(trailing) == nil)
        // Wrong kind.
        var wrongKind = SePathProbe(nonce: 1, candidateIdx: 1).encode()
        wrongKind[0] = 0x14
        #expect(SePathProbe.decode(wrongKind) == nil)
        // Empty.
        #expect(SePathProbe.decode(Data()) == nil)
    }

    @Test func pathAckEncodesExactlyFifteenBytes() {
        let ack = SePathAck(nonce: 0x0102030405060708, candidateIdx: 0x0002, rttUs: 0x0000ABCD)
        let bytes = ack.encode()
        #expect(bytes.count == 15)
        #expect(bytes.count == SePathAck.encodedLength)
        let expected: [UInt8] = [0x14, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x00, 0x02, 0x00, 0x00, 0xAB, 0xCD]
        #expect([UInt8](bytes) == expected)
    }

    @Test func pathAckRoundTrips() throws {
        let ack = SePathAck(nonce: 0xDEADBEEFCAFEBABE, candidateIdx: 9, rttUs: 12_345)
        let decoded = try #require(SePathAck.decode(ack.encode()))
        #expect(decoded == ack)
        #expect(decoded.rtt == .microseconds(12_345))
    }

    @Test func pathAckRejectsMalformedInput() {
        #expect(SePathAck.decode(Data([0x14, 0x00])) == nil)
        var trailing = SePathAck(nonce: 1, candidateIdx: 1, rttUs: 1).encode()
        trailing.append(0x00)
        #expect(SePathAck.decode(trailing) == nil)
        var wrongKind = SePathAck(nonce: 1, candidateIdx: 1, rttUs: 1).encode()
        wrongKind[0] = 0x13
        #expect(SePathAck.decode(wrongKind) == nil)
    }

    @Test func pathProbeAndAckByteCompatibleWithRustLayout() {
        // Cross-check against the Phase 3A Rust encoder layout by re-reading
        // each field with an independent big-endian reader.
        let probe = SePathProbe(nonce: 0x0000000000000042, candidateIdx: 0x0100).encode()
        let pb = [UInt8](probe)
        #expect(pb[0] == 0x13)
        #expect(Array(pb[1 ... 8]) == UInt64(0x42).bigEndianBytes)
        #expect(Array(pb[9 ... 10]) == UInt16(0x0100).bigEndianBytes)

        let ack = SePathAck(nonce: 0x0000000000000042, candidateIdx: 0x0100, rttUs: 0x0001_0000).encode()
        let ab = [UInt8](ack)
        #expect(ab[0] == 0x14)
        #expect(Array(ab[11 ... 14]) == UInt32(0x0001_0000).bigEndianBytes)
    }

    // MARK: - Backward-compatible descriptor decoding

    @Test func descriptorDecodesWithoutCandidatesOnOlderHosts() throws {
        let json = """
        {"quicPort":4433,"quicHost":"h","spkiSha256":"\(pin())","mode":"direct"}
        """
        let descriptor = try JSONDecoder().decode(SeWireTransportDescriptor.self, from: Data(json.utf8))
        #expect(descriptor.candidates.isEmpty, "absent candidates default to []")
        #expect(descriptor.mode == "direct")
        #expect(descriptor.directCandidates.isEmpty)
        #expect(descriptor.relayCandidate == nil)
    }

    @Test func descriptorDecodesWithCandidates() throws {
        let json = """
        {"quicPort":4433,"spkiSha256":"\(pin())","mode":"relay","candidates":[
          {"kind":"p2p","addr":"203.0.113.5:4433"},
          {"kind":"lan","addr":"192.168.1.20:4433","dns":"host.local"},
          {"kind":"tailnet","addr":"100.64.0.9:4433"},
          {"kind":"relay","addr":"relay.example:4433"}
        ]}
        """
        let descriptor = try JSONDecoder().decode(SeWireTransportDescriptor.self, from: Data(json.utf8))
        #expect(descriptor.isUsable)
        #expect(descriptor.isRelayMode)
        #expect(descriptor.candidates.count == 4)
        // Ladder order: LAN -> Tailnet -> P2P; relay excluded.
        #expect(descriptor.directCandidates.map(\.kind) == [.lan, .tailnet, .p2p])
        #expect(descriptor.relayCandidate?.addr == "relay.example:4433")
        // Round-trips through Codable.
        let reencoded = try JSONEncoder().encode(descriptor)
        let again = try JSONDecoder().decode(SeWireTransportDescriptor.self, from: reencoded)
        #expect(again == descriptor)
    }

    @Test func descriptorMalformedCandidatesDegradeToEmptyInsteadOfFailing() throws {
        let json = """
        {"quicPort":4433,"spkiSha256":"\(pin())","candidates":[{"kind":"bogus","addr":"1.2.3.4:1"}]}
        """
        let descriptor = try JSONDecoder().decode(SeWireTransportDescriptor.self, from: Data(json.utf8))
        #expect(descriptor.isUsable, "a bad candidate never poisons the descriptor")
        #expect(descriptor.candidates.isEmpty)
    }

    @Test func candidateParseEndpointHandlesIPv4AndBracketedIPv6() {
        #expect(candidate(.lan, "192.168.1.20:4433").parseEndpoint.host == "192.168.1.20")
        #expect(candidate(.lan, "192.168.1.20:4433").parseEndpoint.port == 4433)
        #expect(candidate(.lan, "[fe80::1]:4433").parseEndpoint.host == "fe80::1")
        #expect(candidate(.lan, "[fe80::1]:4433").parseEndpoint.port == 4433)
        // No port -> unusable, never a crash.
        #expect(candidate(.lan, "192.168.1.20").isUsable == false)
        #expect(candidate(.lan, "").isUsable == false)
    }

    // MARK: - Control JSON

    @Test func punchCandidatesDecodesAndDropsInvalidEntries() throws {
        let object: [String: Any] = [
            "type": "punch_candidates",
            "candidates": [
                ["kind": "lan", "addr": "192.168.1.20:4433"],
                ["kind": "tailnet", "addr": "100.64.0.9:4433", "dns": "ts.example"],
                ["kind": "bogus", "addr": "1.2.3.4:1"],
                ["kind": "lan", "addr": "no-port"],
            ]
        ]
        let punch = try #require(SePunchCandidates.from(object: object))
        #expect(punch.candidates.map(\.kind) == [.lan, .tailnet])
        #expect(punch.candidates.last?.dns == "ts.example")
        // Round-trips.
        let again = try #require(SePunchCandidates.from(object: punch.toJSON()))
        #expect(again == punch)
        // Wrong type is ignored.
        #expect(SePunchCandidates.from(object: ["type": "other"]) == nil)
    }

    @Test func clientHelloEncodesNatClass() {
        let hello = SeClientHello(nat: "symmetric")
        #expect(hello.isSymmetricNat)
        #expect(SeClientHello.from(object: hello.toJSON()) == hello)
        #expect(SeClientHello(nat: "unknown").isSymmetricNat == false)
    }

    @Test func pathSwitchEncodesAndDecodes() throws {
        let message = SePathSwitch(path: .lan, addr: "192.168.1.20:4433", rttUs: 1200, reason: .lowerRTT)
        let json = message.toJSON()
        #expect(json["type"] as? String == "path_switch")
        #expect(json["path"] as? String == "lan")
        #expect(json["reason"] as? String == "lower_rtt")
        #expect(json["rttUs"] as? Int == 1200)
        let decoded = try #require(SePathSwitch.from(object: json))
        #expect(decoded == message)
        // Missing reason -> rejected.
        #expect(SePathSwitch.from(object: ["type": "path_switch", "path": "lan", "addr": "x:1", "rttUs": 1]) == nil)
    }

    // MARK: - SeDualPathStateMachine: ladder ordering

    @Test func ladderOrdersLanOverTailnetOverP2PAndExcludesRelay() {
        let machine = SeDualPathStateMachine(descriptorCandidates: [
            candidate(.p2p, "203.0.113.5:4433"),
            candidate(.tailnet, "100.64.0.9:4433"),
            candidate(.relay, "relay.example:4433"),
            candidate(.lan, "192.168.1.20:4433"),
        ])
        #expect(machine.ladder.map(\.kind) == [.lan, .tailnet, .p2p])
        #expect(machine.hasDirectCandidates)
        #expect(machine.isOnRelay)
    }

    @Test func ladderSkipsP2PImmediatelyOnSymmetricNat() {
        let machine = SeDualPathStateMachine(
            descriptorCandidates: [
                candidate(.lan, "192.168.1.20:4433"),
                candidate(.p2p, "203.0.113.5:4433"),
                candidate(.tailnet, "100.64.0.9:4433"),
            ],
            nat: "symmetric"
        )
        #expect(machine.ladder.map(\.kind) == [.lan, .tailnet], "P2P dropped at once")
        // With ONLY P2P, there is nothing to race: stay on relay.
        var onlyP2P = SeDualPathStateMachine(descriptorCandidates: [candidate(.p2p, "203.0.113.5:4433")], nat: "symmetric")
        #expect(onlyP2P.ladder.isEmpty)
        #expect(onlyP2P.startRacing() == .none)
    }

    @Test func ladderDeduplicatesAndRejectsUnusableCandidates() {
        let machine = SeDualPathStateMachine(
            descriptorCandidates: [candidate(.lan, "192.168.1.20:4433")],
            punchCandidates: [
                candidate(.lan, "192.168.1.20:4433"),   // duplicate
                candidate(.tailnet, "no-port"),          // unusable
                candidate(.tailnet, "100.64.0.9:4433"),  // new rung
            ]
        )
        #expect(machine.ladder.map(\.addr) == ["192.168.1.20:4433", "100.64.0.9:4433"])
    }

    // MARK: - SeDualPathStateMachine: promotion

    @Test func startRacingProbesTheFirstRungLan() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [
            candidate(.lan, "192.168.1.20:4433"),
            candidate(.tailnet, "100.64.0.9:4433"),
        ])
        #expect(machine.startRacing() == .probe(candidateIdx: 0))
        #expect(machine.candidate(at: 0)?.kind == .lan, "LAN is rung 0")
    }

    @Test func threeAcksPromoteTheDirectPath() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [candidate(.lan, "192.168.1.20:4433")])
        #expect(machine.startRacing() == .probe(candidateIdx: 0))
        // Ack 1 and 2: still racing, nothing to do.
        #expect(machine.ack(candidateIdx: 0, rttUs: 1000) == .none)
        #expect(machine.ack(candidateIdx: 0, rttUs: 1000) == .none)
        #expect(machine.isOnRelay)
        // Ack 3 promotes.
        let action = machine.ack(candidateIdx: 0, rttUs: 900)
        #expect(action == .promoteDirect(kind: .lan, candidateIdx: 0, rttUs: 900))
        #expect(machine.isOnDirect)
        #expect(machine.activePath == .direct(kind: .lan, candidateIdx: 0, rttUs: 900))
    }

    @Test func ackForADifferentCandidateIsIgnored() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [
            candidate(.lan, "192.168.1.20:4433"),
            candidate(.tailnet, "100.64.0.9:4433"),
        ])
        _ = machine.startRacing() // probing idx 0 (LAN)
        // A stale reply from a rung we never probed must not count.
        #expect(machine.ack(candidateIdx: 1, rttUs: 10) == .none)
        #expect(machine.consecutiveAcks == 0)
        #expect(machine.isOnRelay)
    }

    @Test func missesWhileRacingAdvanceTheLadderInsteadOfFallingBack() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [
            candidate(.lan, "192.168.1.20:4433"),
            candidate(.tailnet, "100.64.0.9:4433"),
            candidate(.p2p, "203.0.113.5:4433"),
        ])
        #expect(machine.startRacing() == .probe(candidateIdx: 0))
        // LAN unreachable: next rung, relay untouched.
        #expect(machine.probeMissed() == .probe(candidateIdx: 1))
        #expect(machine.probeMissed() == .probe(candidateIdx: 2))
        #expect(machine.isOnRelay)
        // All rungs exhausted: stay on relay, arm the 30 s retry.
        #expect(machine.probeMissed() == .scheduleUpgradeRetry)
        #expect(machine.isOnRelay)
        #expect(machine.probingCandidateIdx == nil)
    }

    // MARK: - SeDualPathStateMachine: fast fallback (~1 s)

    @Test func twoConsecutiveMissesFallBackToRelayImmediately() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [candidate(.lan, "192.168.1.20:4433")])
        _ = machine.startRacing()
        _ = machine.directTransportReady(candidateIdx: 0)
        _ = machine.ack(candidateIdx: 0, rttUs: 1000)
        _ = machine.ack(candidateIdx: 0, rttUs: 1000)
        #expect(machine.ack(candidateIdx: 0, rttUs: 1000).isPromotion)
        #expect(machine.isOnDirect)
        // Miss 1 (~500 ms): keep probing, still direct.
        let first = machine.probeMissed()
        #expect(first == .probe(candidateIdx: 0))
        #expect(machine.isOnDirect, "one missed probe is tolerated")
        // Miss 2 (~1 s): fall back NOW.
        #expect(machine.probeMissed() == .fallbackToRelay(reason: .pathFailed))
        #expect(machine.isOnRelay)
        #expect(machine.activePath == .relay)
    }

    @Test func anAckResetsTheMissCounter() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [candidate(.lan, "192.168.1.20:4433")])
        _ = machine.startRacing()
        _ = machine.directTransportReady(candidateIdx: 0)
        for _ in 0 ..< 3 { _ = machine.ack(candidateIdx: 0, rttUs: 500) }
        #expect(machine.isOnDirect)
        _ = machine.probeMissed()
        #expect(machine.consecutiveMisses == 1)
        // A late ack arrives: the path is alive again, counter resets.
        #expect(machine.ack(candidateIdx: 0, rttUs: 500) == .none)
        #expect(machine.consecutiveMisses == 0)
        // So the NEXT miss alone does not fall back.
        #expect(machine.probeMissed() == .probe(candidateIdx: 0))
        #expect(machine.isOnDirect)
    }

    @Test func directTransportFailureFallsBackWithoutWaitingForMisses() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [candidate(.lan, "192.168.1.20:4433")])
        _ = machine.startRacing()
        _ = machine.directTransportReady(candidateIdx: 0)
        for _ in 0 ..< 3 { _ = machine.ack(candidateIdx: 0, rttUs: 500) }
        #expect(machine.isOnDirect)
        #expect(machine.directTransportFailed() == .fallbackToRelay(reason: .pathFailed))
        #expect(machine.isOnRelay)
    }

    // MARK: - SeDualPathStateMachine: upgrade retry (30 s / network change)

    @Test func upgradeRetryFiresOnlyAfterThirtySeconds() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [candidate(.lan, "192.168.1.20:4433")])
        let start: Duration = .seconds(100)
        _ = machine.startRacing(now: start)
        // Exhaust the ladder -> on relay with the retry armed.
        _ = machine.probeMissed()
        #expect(machine.isOnRelay)
        // Too early: ignored.
        #expect(machine.upgradeRetryTimerFired(now: start + .seconds(10)) == .none)
        #expect(machine.upgradeRetryTimerFired(now: start + .seconds(29)) == .none)
        // At 30 s: re-probe from the top.
        #expect(machine.upgradeRetryTimerFired(now: start + .seconds(30)) == .probe(candidateIdx: 0))
    }

    @Test func networkChangeRetriesTheLanRungImmediatelyOnRelay() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [
            candidate(.lan, "192.168.1.20:4433"),
            candidate(.tailnet, "100.64.0.9:4433"),
        ])
        _ = machine.startRacing(now: .seconds(0))
        // Race lost, on relay.
        _ = machine.probeMissed()
        _ = machine.probeMissed()
        #expect(machine.isOnRelay)
        // Interface change (cellular -> home Wi-Fi): immediate L1 LAN probe,
        // never waiting for the 30 s cadence.
        #expect(machine.networkChanged(now: .seconds(1)) == .probe(candidateIdx: 0))
        #expect(machine.candidate(at: 0)?.kind == .lan)
        #expect(machine.networkChangeCount == 1)
    }

    @Test func networkChangeOnDirectPathReprobesActiveCandidate() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [
            candidate(.lan, "192.168.1.20:4433"),
            candidate(.tailnet, "100.64.0.9:4433"),
        ])
        _ = machine.startRacing()
        _ = machine.directTransportReady(candidateIdx: 1)
        for _ in 0 ..< 3 { _ = machine.ack(candidateIdx: 1, rttUs: 800) }
        #expect(machine.isOnDirect)
        // A change while direct re-probes the ACTIVE candidate (idx 1) so a
        // path that silently died is caught within one probe interval.
        #expect(machine.networkChanged() == .probe(candidateIdx: 1))
        #expect(machine.isOnDirect)
    }

    @Test func upgradeRetryIsIgnoredWhileOnDirect() {
        var machine = SeDualPathStateMachine(descriptorCandidates: [candidate(.lan, "192.168.1.20:4433")])
        _ = machine.startRacing(now: .seconds(0))
        _ = machine.directTransportReady(candidateIdx: 0)
        for _ in 0 ..< 3 { _ = machine.ack(candidateIdx: 0, rttUs: 800) }
        #expect(machine.isOnDirect)
        #expect(machine.upgradeRetryTimerFired(now: .seconds(100)) == .none)
    }

    // MARK: - SePathTelemetry badge

    @Test func pathTelemetryBadgeReflectsLivePathAndRtt() {
        #expect(SePathTelemetry.relay(rttUs: nil).label == "Relay")
        #expect(SePathTelemetry.relay(rttUs: nil).badge == "Relay")
        let lan = SePathTelemetry.direct(kind: .lan, addr: "192.168.1.20:4433", rttUs: 12_000)
        #expect(lan.isDirect)
        #expect(lan.badge == "LAN · 12 ms")
        #expect(SePathTelemetry.direct(kind: .tailnet, addr: "", rttUs: nil).label == "Tailnet")
        #expect(SePathTelemetry.direct(kind: .p2p, addr: "", rttUs: 2_500_000).badge == "P2P · 2500 ms")
    }

    @Test func inboundStreamFirstByteRoutesKeyframeUniWithoutMetadataRace() {
        #expect(SeQuicTransport.classifyInboundFirstByte(SeWire.ChannelKind.desktopKeyframeUni.rawValue) == .desktopKeyframeUni)
        #expect(SeQuicTransport.classifyInboundFirstByte(SeWire.magic) == .channelHeader)
        #expect(SeQuicTransport.classifyInboundFirstByte(0x00) == .unknown)
        #expect(SeQuicTransport.classifyInboundFirstByte(0xFF) == .unknown)
    }

    // MARK: - On-demand liveness probe throttling & contract

    @Test func onDemandLivenessProbeEnforcesReadinessReentrancyAndTwoSecondCooldown() {
        #expect(SeQuicTransport.onDemandProbeCooldown == .seconds(2))

        let t0 = ContinuousClock.now
        // First probe allowed only when ready, control stream exists, and not in flight.
        #expect(SeQuicTransport.shouldRunOnDemandLivenessProbe(
            isReady: true,
            hasControlStream: true,
            isProbeInFlight: false,
            lastProbeAt: nil,
            now: t0
        ))
        #expect(!SeQuicTransport.shouldRunOnDemandLivenessProbe(
            isReady: false,
            hasControlStream: true,
            isProbeInFlight: false,
            lastProbeAt: nil,
            now: t0
        ))
        #expect(!SeQuicTransport.shouldRunOnDemandLivenessProbe(
            isReady: true,
            hasControlStream: false,
            isProbeInFlight: false,
            lastProbeAt: nil,
            now: t0
        ))
        #expect(!SeQuicTransport.shouldRunOnDemandLivenessProbe(
            isReady: true,
            hasControlStream: true,
            isProbeInFlight: true,
            lastProbeAt: nil,
            now: t0.advanced(by: .seconds(10))
        ))

        // Inside 2 s cooldown window -> throttled.
        #expect(!SeQuicTransport.shouldRunOnDemandLivenessProbe(
            isReady: true,
            hasControlStream: true,
            isProbeInFlight: false,
            lastProbeAt: t0,
            now: t0
        ))
        #expect(!SeQuicTransport.shouldRunOnDemandLivenessProbe(
            isReady: true,
            hasControlStream: true,
            isProbeInFlight: false,
            lastProbeAt: t0,
            now: t0.advanced(by: .milliseconds(1999))
        ))

        // At/after 2 s cooldown -> allowed again.
        #expect(SeQuicTransport.shouldRunOnDemandLivenessProbe(
            isReady: true,
            hasControlStream: true,
            isProbeInFlight: false,
            lastProbeAt: t0,
            now: t0.advanced(by: .seconds(2))
        ))
        #expect(SeQuicTransport.shouldRunOnDemandLivenessProbe(
            isReady: true,
            hasControlStream: true,
            isProbeInFlight: false,
            lastProbeAt: t0,
            now: t0.advanced(by: .seconds(5))
        ))
    }

    @Test func probeLivenessNowSkipsSafelyWhenTransportNotReady() {
        let origin = URL(string: "https://host.example:8443")!
        let transport = SeQuicTransport(
            descriptor: SeWireTransportDescriptor(quicPort: 8443, spkiSha256: String(repeating: "ab", count: 32)),
            origin: origin,
            credentials: HostCredentials(accessURL: origin, bearer: "fixture")
        )
        #expect(!transport.isReady)
        transport.probeLivenessNow()
        #expect(!transport.triggerOnDemandLivenessProbe())
    }
}

private extension SeDualPathStateMachine.Action {
    var isPromotion: Bool {
        if case .promoteDirect = self { return true }
        return false
    }
}
