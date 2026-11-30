import Foundation
import Testing
@testable import SeRemote

/// `se-wire/1` wire contract + transport discovery. These are pure-codec and
/// model tests: no QUIC stack is required, so a regression in channel framing,
/// SPKI pinning or fallback classification fails here, not on a device.
@Suite("se-wire transport")
struct SeQuicTransportTests {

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

    @Test func reassemblerDropsOlderSequenceAndCompletesNewest() {
        var reassembler = SeWireDatagramReassembler(maxFrameBytes: 1024)
        let older = SeWireDatagram(kind: .desktopFrameChunk, sequence: 5, chunkIndex: 0, chunkTotal: 2, payload: Data([1]))
        #expect(reassembler.ingest(older) == nil)
        // Older sequence arriving late is dropped immediately.
        let stale = SeWireDatagram(kind: .desktopFrameChunk, sequence: 4, chunkIndex: 0, chunkTotal: 2, payload: Data([2]))
        #expect(reassembler.ingest(stale) == .droppedStale(sequence: 4))

        var newer = SeWireDatagramReassembler(maxFrameBytes: 1024)
        _ = newer.ingest(SeWireDatagram(kind: .desktopFrameChunk, sequence: 5, chunkIndex: 0, chunkTotal: 2, payload: Data([1])))
        // A newer sequence retires the stale pending frame.
        _ = newer.ingest(SeWireDatagram(kind: .desktopFrameChunk, sequence: 6, chunkIndex: 0, chunkTotal: 2, payload: Data([7])))
        let finish = newer.ingest(
            SeWireDatagram(kind: .desktopFrameChunk, sequence: 6, chunkIndex: 1, chunkTotal: 2, payload: Data([8]))
        )
        #expect(finish == .completed(sequence: 6, payload: Data([7, 8])))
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

    // MARK: - Fallback classification

    @Test func accessFailuresNeverFallBackToHTTP() {
        #expect(!HostHTTP.mayFallBackToHTTP(HostError.deviceRevoked))
        #expect(HostHTTP.mayFallBackToHTTP(SeQuicTransport.TransportError.timeout("x")))
        #expect(HostHTTP.mayFallBackToHTTP(SeQuicTransport.TransportError.notReady))
        #expect(!HostHTTP.mayFallBackToHTTP(SeQuicTransport.TransportError.pinRejected))
        #expect(!HostHTTP.mayFallBackToHTTP(SeQuicTransport.TransportError.closed(code: "DEVICE_REVOKED", message: "")))
    }
}
