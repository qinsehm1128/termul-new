import CryptoKit
import Foundation
import Security

/// `se-wire/1` wire codec: a byte-for-byte mirror of the host's
/// `se-transport` crate. Every QUIC bidirectional stream opens with a 3-byte
/// channel header, then carries `[type: u8][len: u32 BE][payload]` frames.
///
/// Everything here is pure Swift and `nonisolated` so it can be unit-tested
/// without a QUIC stack and called from any executor under Swift 6 strict
/// concurrency.
nonisolated enum SeWire {
    static let alpn = "se-wire/1"
    static let magic: UInt8 = 0x53
    static let version: UInt8 = 0x01
    /// Per-frame payload cap for control, RPC, ACP and terminal channels.
    static let maxFrameSize = 16 * 1024 * 1024
    /// Per-frame payload cap for the desktop channel (keyframes).
    static let maxDesktopFrameSize = 64 * 1024 * 1024
    /// Header length for every stream: magic, version, channel kind.
    static let channelHeaderLength = 3
    /// Frame header length: type, u32 big-endian length.
    static let frameHeaderLength = 5
    /// Datagram header length: kind, u32 seq, u16 chunk index, u16 chunk total.
    static let datagramHeaderLength = 9

    nonisolated enum ChannelKind: UInt8, CaseIterable, Sendable {
        case control = 0x01
        case httpRpc = 0x02
        case acp = 0x03
        case terminal = 0x04
        case desktop = 0x05
        /// Desktop IDR keyframe on a dedicated server-initiated unidirectional
        /// stream. Its wire header is `[0x06][seq: u32 BE][len: u32 BE]` and it
        /// never carries the 3-byte multiplexed channel header.
        case desktopKeyframeUni = 0x06
    }

    nonisolated enum FrameType: UInt8, CaseIterable, Sendable {
        case text = 0x01
        case binary = 0x02
        case ping = 0x03
        case pong = 0x04
        case close = 0x05
    }

    /// Unreliable datagram payload kinds (desktop low-latency channel).
    nonisolated enum DatagramKind: UInt8, Sendable {
        /// Desktop video chunk, reassembled by `SeWireDatagramReassembler`.
        case desktopFrameChunk = 0x10
        /// High-frequency pointer input.
        case desktopPointer = 0x11
        /// Striped XOR parity packet for `desktopFrameChunk` stripes.
        case desktopFrameFec = 0x15
    }

    nonisolated enum CodecError: Error, Equatable, Sendable {
        case truncated
        case badMagic
        case unsupportedVersion(UInt8)
        case unknownChannelKind(UInt8)
        case unknownFrameType(UInt8)
        case oversize(Int)
        case malformed(String)
    }

    // MARK: - Channel header

    static func encodeChannelHeader(_ kind: ChannelKind) -> Data {
        Data([magic, version, kind.rawValue])
    }

    static func decodeChannelHeader(_ data: Data) throws -> ChannelKind {
        guard data.count >= channelHeaderLength else { throw CodecError.truncated }
        let bytes = [UInt8](data.prefix(channelHeaderLength))
        guard bytes[0] == magic else { throw CodecError.badMagic }
        guard bytes[1] == version else { throw CodecError.unsupportedVersion(bytes[1]) }
        guard let kind = ChannelKind(rawValue: bytes[2]) else { throw CodecError.unknownChannelKind(bytes[2]) }
        return kind
    }

    // MARK: - Desktop keyframe uni-stream

    /// Direct keyframe uni-stream header length: kind, u32 seq, u32 len.
    static let keyframeUniHeaderLength = 9
    /// Hard ceiling on one keyframe payload (mirrors the host's 32 MiB limit).
    static let maxDesktopKeyframeBytes = 32 * 1024 * 1024

    /// Decoded `[0x06][seq: u32 BE][len: u32 BE]` header.
    nonisolated struct DesktopKeyframeHeader: Equatable, Sendable {
        let sequence: UInt32
        let payloadLength: Int
    }

    nonisolated enum KeyframeStreamError: Error, Equatable, Sendable {
        case truncated
        case badChannelKind(UInt8)
        case oversize(Int)
        case incomplete(expected: Int, received: Int)
    }

    /// Decode the direct keyframe uni-stream header from the head of `data`.
    ///
    /// The length cap is enforced before the caller allocates the payload.
    static func decodeDesktopKeyframeHeader(_ data: Data) throws -> DesktopKeyframeHeader {
        guard data.count >= keyframeUniHeaderLength else { throw KeyframeStreamError.truncated }
        let bytes = [UInt8](data.prefix(keyframeUniHeaderLength))
        guard bytes[0] == ChannelKind.desktopKeyframeUni.rawValue else {
            throw KeyframeStreamError.badChannelKind(bytes[0])
        }
        let sequence = UInt32(bytes[1]) << 24
            | UInt32(bytes[2]) << 16
            | UInt32(bytes[3]) << 8
            | UInt32(bytes[4])
        let length = Int(
            UInt32(bytes[5]) << 24
                | UInt32(bytes[6]) << 16
                | UInt32(bytes[7]) << 8
                | UInt32(bytes[8])
        )
        guard length <= maxDesktopKeyframeBytes else {
            throw KeyframeStreamError.oversize(length)
        }
        return DesktopKeyframeHeader(sequence: sequence, payloadLength: length)
    }

    // MARK: - Frame

    /// Encode a frame with the given payload. `limit` is the channel's frame
    /// cap; the payload must already fit or the frame is refused.
    static func encodeFrame(_ type: FrameType, payload: Data, limit: Int = maxFrameSize) throws -> Data {
        guard payload.count <= limit else { throw CodecError.oversize(payload.count) }
        var out = Data(capacity: frameHeaderLength + payload.count)
        out.append(type.rawValue)
        out.append(contentsOf: UInt32(payload.count).bigEndianBytes)
        out.append(payload)
        return out
    }

    /// Decode exactly one frame from the head of `buffer`. Returns the frame
    /// and the number of bytes consumed, or `nil` when the buffer holds a
    /// partial frame (caller waits for more bytes).
    static func decodeFrame(_ buffer: Data, limit: Int = maxFrameSize) throws -> (type: FrameType, payload: Data, consumed: Int)? {
        guard buffer.count >= frameHeaderLength else { return nil }
        let header = [UInt8](buffer.prefix(frameHeaderLength))
        guard let type = FrameType(rawValue: header[0]) else { throw CodecError.unknownFrameType(header[0]) }
        let length = Int(UInt32(header[1]) << 24 | UInt32(header[2]) << 16 | UInt32(header[3]) << 8 | UInt32(header[4]))
        guard length <= limit else { throw CodecError.oversize(length) }
        let total = frameHeaderLength + length
        guard buffer.count >= total else { return nil }
        let payload = Data(buffer[buffer.startIndex + frameHeaderLength ..< buffer.startIndex + total])
        return (type, payload, total)
    }

    /// Convenience for the JSON control channel.
    static func encodeText(_ text: String, limit: Int = maxFrameSize) throws -> Data {
        try encodeFrame(.text, payload: Data(text.utf8), limit: limit)
    }

    /// Decode a text frame's payload as UTF-8; anything else is a codec fault.
    static func decodeText(_ frame: SeWireFrame) throws -> String {
        guard frame.type == .text else { throw CodecError.malformed("expected text frame") }
        guard let text = String(data: frame.payload, encoding: .utf8) else {
            throw CodecError.malformed("text frame is not UTF-8")
        }
        return text
    }
}

nonisolated struct SeWireFrame: Equatable, Sendable {
    let type: SeWire.FrameType
    let payload: Data

    init(type: SeWire.FrameType, payload: Data) {
        self.type = type
        self.payload = payload
    }
}

/// `JSONSerialization` wrappers that are safe off the main actor. The
/// project's default isolation makes the existing `WireJSON` MainActor-only;
/// the QUIC transport runs on its own queue, so it needs these.
nonisolated enum SeWireJSON {
    static func data(from object: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: object, options: [])
    }

    static func object(from data: Data) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    static func encode<T: Encodable>(_ value: T) throws -> Data {
        try JSONEncoder().encode(value)
    }

    static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        try JSONDecoder().decode(type, from: data)
    }
}

extension UInt32 {
    /// Big-endian byte representation, as the wire requires.
    nonisolated var bigEndianBytes: [UInt8] {
        withUnsafeBytes(of: self.bigEndian) { Array($0) }
    }
}

extension UInt16 {
    nonisolated var bigEndianBytes: [UInt8] {
        withUnsafeBytes(of: self.bigEndian) { Array($0) }
    }
}

/// Incremental frame decoder: feed raw stream bytes, pull out whole frames.
/// Enforces the channel's frame cap so a hostile or broken peer cannot make
/// the client buffer an unbounded "frame".
nonisolated struct SeWireFrameDecoder {
    private var buffer = Data()
    let limit: Int

    init(limit: Int = SeWire.maxFrameSize) {
        self.limit = limit
    }

    var bufferedByteCount: Int { buffer.count }

    mutating func append(_ data: Data) {
        buffer.append(data)
    }

    /// Decode every complete frame currently buffered. Throws on a malformed
    /// or oversize frame header; partial trailing bytes stay buffered.
    mutating func drain() throws -> [SeWireFrame] {
        var frames: [SeWireFrame] = []
        while let (type, payload, consumed) = try SeWire.decodeFrame(buffer, limit: limit) {
            frames.append(SeWireFrame(type: type, payload: payload))
            buffer.removeFirst(consumed)
        }
        return frames
    }

    mutating func reset() { buffer.removeAll(keepingCapacity: true) }
}

// MARK: - HTTP-over-QUIC RPC

/// Request head sent on an `httpRpc` stream before the optional body.
nonisolated struct SeWireHttpRequestMeta: Codable, Equatable, Sendable {
    let method: String
    let path: String
    let headers: [String: String]

    init(method: String, path: String, headers: [String: String]) {
        self.method = method
        self.path = path
        self.headers = headers
    }
}

/// Response head sent on an `httpRpc` stream before the optional body.
nonisolated struct SeWireHttpResponseMeta: Codable, Equatable, Sendable {
    let status: Int
    let headers: [String: String]

    init(status: Int, headers: [String: String] = [:]) {
        self.status = status
        self.headers = headers
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.status = try container.decode(Int.self, forKey: .status)
        self.headers = try container.decodeIfPresent([String: String].self, forKey: .headers) ?? [:]
    }
}

nonisolated enum SeWireRpcError: Error, Equatable, Sendable {
    /// The stream closed before a response meta arrived.
    case noResponse
    case malformed(String)
    /// The peer sent a close frame with this code/message.
    case closed(code: String, message: String)
}

/// Frames an HTTP-over-QUIC exchange: one JSON meta frame (text) followed by
/// an optional binary body frame. The response mirrors the shape.
nonisolated enum SeWireRpc {
    static func encodeRequest(_ meta: SeWireHttpRequestMeta, body: Data?) throws -> Data {
        var out = try SeWire.encodeText(String(decoding: try JSONEncoder().encode(meta), as: UTF8.self))
        if let body, !body.isEmpty {
            out.append(try SeWire.encodeFrame(.binary, payload: body))
        }
        out.append(try SeWire.encodeFrame(.close, payload: Data()))
        return out
    }

    static func decodeRequestMeta(from frame: SeWireFrame) throws -> SeWireHttpRequestMeta {
        try JSONDecoder().decode(SeWireHttpRequestMeta.self, from: Data(try SeWire.decodeText(frame).utf8))
    }

    static func encodeResponse(_ meta: SeWireHttpResponseMeta, body: Data?) throws -> Data {
        var out = try SeWire.encodeText(String(decoding: try JSONEncoder().encode(meta), as: UTF8.self))
        if let body, !body.isEmpty {
            out.append(try SeWire.encodeFrame(.binary, payload: body))
        }
        out.append(try SeWire.encodeFrame(.close, payload: Data()))
        return out
    }

    static func decodeResponseMeta(from frame: SeWireFrame) throws -> SeWireHttpResponseMeta {
        try JSONDecoder().decode(SeWireHttpResponseMeta.self, from: Data(try SeWire.decodeText(frame).utf8))
    }
}

// MARK: - Transport descriptor

/// What a host advertises on `/info`, `/pair` and `/remote/transport`.
nonisolated struct SeWireTransportDescriptor: Codable, Equatable, Sendable {
    let quicPort: UInt16
    let quicHost: String?
    let spkiSha256: String
    let alpn: String
    let mode: String
    let datagrams: Bool

    init(
        quicPort: UInt16,
        quicHost: String? = nil,
        spkiSha256: String,
        alpn: String = SeWire.alpn,
        mode: String = "direct",
        datagrams: Bool = true
    ) {
        self.quicPort = quicPort
        self.quicHost = quicHost
        self.spkiSha256 = spkiSha256
        self.alpn = alpn
        self.mode = mode
        self.datagrams = datagrams
    }

    enum CodingKeys: String, CodingKey {
        case quicPort, quicHost, spkiSha256, alpn, mode, datagrams
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        quicPort = try container.decode(UInt16.self, forKey: .quicPort)
        quicHost = try container.decodeIfPresent(String.self, forKey: .quicHost)
        spkiSha256 = try container.decode(String.self, forKey: .spkiSha256)
        alpn = try container.decodeIfPresent(String.self, forKey: .alpn) ?? SeWire.alpn
        mode = try container.decodeIfPresent(String.self, forKey: .mode) ?? "direct"
        datagrams = try container.decodeIfPresent(Bool.self, forKey: .datagrams) ?? true
    }

    /// Lowercased, whitespace-free pin. Empty or malformed pins are never usable.
    var normalizedPin: String? {
        let value = spkiSha256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SeSpkiPinning.isValidPin(value) else { return nil }
        return value
    }

    /// Usable only with a well-formed pin and the ALPN this build speaks.
    var isUsable: Bool {
        alpn == SeWire.alpn && normalizedPin != nil && quicPort > 0
    }
}

// MARK: - Unreliable datagrams

/// `[kind: u8][seq: u32 BE][chunk_index: u16 BE][chunk_total: u16 BE][payload]`
nonisolated struct SeWireDatagram: Equatable, Sendable {
    let kind: SeWire.DatagramKind
    let sequence: UInt32
    let chunkIndex: UInt16
    let chunkTotal: UInt16
    let payload: Data

    init(kind: SeWire.DatagramKind, sequence: UInt32, chunkIndex: UInt16, chunkTotal: UInt16, payload: Data) {
        self.kind = kind
        self.sequence = sequence
        self.chunkIndex = chunkIndex
        self.chunkTotal = chunkTotal
        self.payload = payload
    }

    static func encode(kind: SeWire.DatagramKind, sequence: UInt32, chunkIndex: UInt16, chunkTotal: UInt16, payload: Data) -> Data {
        var out = Data(capacity: SeWire.datagramHeaderLength + payload.count)
        out.append(kind.rawValue)
        out.append(contentsOf: sequence.bigEndianBytes)
        out.append(contentsOf: chunkIndex.bigEndianBytes)
        out.append(contentsOf: chunkTotal.bigEndianBytes)
        out.append(payload)
        return out
    }

    static func decode(_ data: Data) -> SeWireDatagram? {
        guard data.count >= SeWire.datagramHeaderLength else { return nil }
        let bytes = [UInt8](data.prefix(SeWire.datagramHeaderLength))
        guard let kind = SeWire.DatagramKind(rawValue: bytes[0]) else { return nil }
        let sequence = UInt32(bytes[1]) << 24 | UInt32(bytes[2]) << 16 | UInt32(bytes[3]) << 8 | UInt32(bytes[4])
        let chunkIndex = UInt16(bytes[5]) << 8 | UInt16(bytes[6])
        let chunkTotal = UInt16(bytes[7]) << 8 | UInt16(bytes[8])
        let payload = Data(data[(data.startIndex + SeWire.datagramHeaderLength)...])
        return SeWireDatagram(kind: kind, sequence: sequence, chunkIndex: chunkIndex, chunkTotal: chunkTotal, payload: payload)
    }

    /// Split one payload into datagram-sized chunks the wire header fits in.
    static func chunk(
        kind: SeWire.DatagramKind,
        sequence: UInt32,
        payload: Data,
        payloadBudget: Int
    ) -> [Data] {
        let budget = max(1, payloadBudget)
        let count = max(1, Int((payload.count + budget - 1) / budget))
        guard count <= Int(UInt16.max), let total = UInt16(exactly: count) else { return [] }
        var out: [Data] = []
        out.reserveCapacity(count)
        var offset = payload.startIndex
        for index in 0 ..< count {
            let end = min(payload.endIndex, offset + budget)
            guard let chunkIndex = UInt16(exactly: index) else { return [] }
            out.append(encode(
                kind: kind, sequence: sequence, chunkIndex: chunkIndex, chunkTotal: total,
                payload: Data(payload[offset ..< end])
            ))
            offset = end
        }
        return out
    }
}

/// Reassembles `desktopFrameChunk` datagrams into whole frames.
///
/// Chunks are unreliable: a newer `seq` arriving means the older frame is
/// stale and is dropped at once, never blocking the consumer. Memory stays
/// bounded by `maxPendingFrames` and `maxFrameBytes`.
nonisolated struct SeWireDatagramReassembler {
    nonisolated enum Event: Equatable, Sendable {
        case completed(sequence: UInt32, payload: Data)
        case droppedStale(sequence: UInt32)
        case oversize(sequence: UInt32)
    }

    /// Cap on one reassembled frame: the desktop frame budget.
    let maxFrameBytes: Int
    private(set) var pendingSequence: UInt32?
    private(set) var pendingTotal: UInt16 = 0
    private var chunks: [UInt16: Data] = [:]
    private var pendingBytes = 0
    private(set) var droppedStaleCount = 0
    private(set) var completedCount = 0
    /// Waiting `0x15` parity packets for the pending frame, keyed by stripe start.
    private var fecPackets: [UInt16: SeWireFecPacket] = [:]

    init(maxFrameBytes: Int = SeWire.maxDesktopFrameSize) {
        self.maxFrameBytes = maxFrameBytes
    }

    var pendingChunkCount: Int { chunks.count }

    /// Feed one datagram. Returns the completion event when a frame finished.
    mutating func ingest(_ datagram: SeWireDatagram) -> Event? {
        guard datagram.kind == .desktopFrameChunk, datagram.chunkTotal > 0,
              datagram.chunkIndex < datagram.chunkTotal else { return nil }
        // A newer sequence retires whatever was pending: stale frames are
        // dropped immediately so a lost chunk never stalls the stream.
        if let pending = pendingSequence, datagram.sequence != pending {
            if !Self.isNewer(datagram.sequence, than: pending) {
                droppedStaleCount += 1
                return .droppedStale(sequence: datagram.sequence)
            }
            dropPending()
        }
        if pendingSequence == nil {
            pendingSequence = datagram.sequence
            pendingTotal = datagram.chunkTotal
            pendingBytes = 0
            chunks.removeAll(keepingCapacity: true)
            fecPackets.removeAll(keepingCapacity: true)
        }
        guard datagram.sequence == pendingSequence else { return nil }
        if chunks[datagram.chunkIndex] == nil {
            pendingBytes += datagram.payload.count
            if pendingBytes > maxFrameBytes {
                dropPending()
                return .oversize(sequence: datagram.sequence)
            }
        }
        chunks[datagram.chunkIndex] = datagram.payload
        // A waiting parity packet may now have exactly one chunk missing.
        return recoverPending()
    }

    /// Feed one `0x15` FEC parity packet.
    ///
    /// Parity may arrive before any data chunk: the packet then arms the
    /// pending sequence from its header so later chunks of that frame join it.
    /// Returns the completion event when the parity packet supplies the last
    /// missing chunk of the pending frame.
    mutating func ingestFec(_ packet: SeWireFecPacket) -> Event? {
        if let pending = pendingSequence, packet.sequence != pending {
            if !Self.isNewer(packet.sequence, than: pending) {
                droppedStaleCount += 1
                return .droppedStale(sequence: packet.sequence)
            }
            dropPending()
        }
        if pendingSequence == nil {
            pendingSequence = packet.sequence
            pendingTotal = packet.chunkTotal
            pendingBytes = 0
            chunks.removeAll(keepingCapacity: true)
            fecPackets.removeAll(keepingCapacity: true)
        }
        guard packet.sequence == pendingSequence,
              Int(packet.groupStart) + Int(packet.groupCount) <= Int(pendingTotal) else { return nil }
        // Duplicate parity is idempotent: keep the first copy.
        if fecPackets[packet.groupStart] == nil {
            fecPackets[packet.groupStart] = packet
        }
        return recoverPending()
    }

    /// Reconstruct missing chunks from any stripe that has exactly one hole
    /// plus its parity packet, then assemble the frame when it is complete.
    private mutating func recoverPending() -> Event? {
        guard pendingSequence != nil else { return nil }
        // Iterate a copy: recovering mutates `chunks`, `pendingBytes`, or drops
        // the whole pending frame (which clears `fecPackets`).
        let stripes = fecPackets
        for (groupStart, packet) in stripes {
            let start = Int(groupStart)
            let count = Int(packet.groupCount)
            guard start + count <= Int(pendingTotal) else { continue }
            // `chunks` is keyed by `UInt16`, so build the stripe view with the
            // same index type instead of counting in `Int`.
            var missing: [UInt16] = []
            var present: [Data] = []
            for offset in 0 ..< count {
                guard let index = UInt16(exactly: start + offset) else { break }
                if let chunk = chunks[index] {
                    present.append(chunk)
                } else {
                    missing.append(index)
                }
            }
            // No hole needs nothing; two or more can never be rebuilt by one XOR stripe.
            guard missing.count == 1 else { continue }
            let hole = missing[0]
            guard let payload = SeWireFecPacket.recoverChunk(parity: packet.xor, present: present) else { continue }
            chunks[hole] = payload
            pendingBytes += payload.count
            if pendingBytes > maxFrameBytes {
                dropPending()
                return .oversize(sequence: packet.sequence)
            }
        }
        guard let sequence = pendingSequence, chunks.count == Int(pendingTotal) else { return nil }
        var assembled = Data(capacity: pendingBytes)
        for index in 0 ..< pendingTotal {
            guard let chunk = chunks[index] else { return nil }
            assembled.append(chunk)
        }
        completedCount += 1
        dropPending()
        return .completed(sequence: sequence, payload: assembled)
    }

    mutating func reset() {
        dropPending()
    }

    private mutating func dropPending() {
        pendingSequence = nil
        pendingTotal = 0
        pendingBytes = 0
        chunks.removeAll(keepingCapacity: true)
        fecPackets.removeAll(keepingCapacity: true)
    }

    /// QUIC sequence numbers wrap; compare with the standard serial-number
    /// arithmetic so a wrap from `UInt32.max` to 0 is still "newer".
    nonisolated static func isNewer(_ candidate: UInt32, than current: UInt32) -> Bool {
        candidate != current && candidate &- current != 0 && (candidate &- current) < UInt32.max / 2
    }
}

// MARK: - Striped XOR FEC

/// `[kind=0x15][seq: u32 BE][group_start: u16 BE][group_count: u16 BE][chunk_total: u16 BE][xor...]`
///
/// Striped XOR parity for desktop frame chunks. `xor` is the byte-wise XOR over
/// every chunk of the stripe `groupStart ..< groupStart + groupCount`, each
/// encoded as `[chunk_len: u16 BE][chunk_payload]` and zero-padded to the
/// widest encoding in the stripe. Because the length prefix is inside the XOR,
/// recovering one lost chunk also recovers its exact original length.
/// Byte-compatible with the Rust `0x15` encoder in `se-transport`.
nonisolated struct SeWireFecPacket: Equatable, Sendable {
    static let headerLength = 11

    let sequence: UInt32
    let groupStart: UInt16
    let groupCount: UInt16
    let chunkTotal: UInt16
    let xor: Data

    static func decode(_ data: Data) -> SeWireFecPacket? {
        guard data.count >= headerLength else { return nil }
        let bytes = [UInt8](data.prefix(headerLength))
        guard bytes[0] == SeWire.DatagramKind.desktopFrameFec.rawValue else { return nil }
        let sequence = UInt32(bytes[1]) << 24 | UInt32(bytes[2]) << 16 | UInt32(bytes[3]) << 8 | UInt32(bytes[4])
        let groupStart = UInt16(bytes[5]) << 8 | UInt16(bytes[6])
        let groupCount = UInt16(bytes[7]) << 8 | UInt16(bytes[8])
        let chunkTotal = UInt16(bytes[9]) << 8 | UInt16(bytes[10])
        // A stripe must be non-empty and fit inside its frame.
        guard groupCount > 0, chunkTotal > 0,
              UInt32(groupStart) + UInt32(groupCount) <= UInt32(chunkTotal) else { return nil }
        let xor = Data(data[(data.startIndex + headerLength)...])
        return SeWireFecPacket(
            sequence: sequence, groupStart: groupStart, groupCount: groupCount,
            chunkTotal: chunkTotal, xor: xor
        )
    }

    /// Reconstruct the single chunk missing from a stripe.
    ///
    /// Returns `nil` when the stripe is inconsistent or the recovered chunk
    /// fails validation (embedded length out of range, or non-zero padding),
    /// so corrupt or multi-loss parity can never yield a corrupt chunk.
    static func recoverChunk(parity: Data, present: [Data]) -> Data? {
        let width = parity.count
        guard width >= 2 else { return nil }
        var accumulator = [UInt8](parity)
        for chunk in present {
            guard let length = UInt16(exactly: chunk.count), chunk.count + 2 <= width else { return nil }
            accumulator[0] ^= UInt8(length >> 8)
            accumulator[1] ^= UInt8(length & 0xFF)
            for (offset, byte) in chunk.enumerated() {
                accumulator[2 + offset] ^= byte
            }
        }
        let chunkLength = Int(UInt16(accumulator[0]) << 8 | UInt16(accumulator[1]))
        guard chunkLength + 2 <= width else { return nil }
        guard accumulator[(chunkLength + 2)...].allSatisfy({ $0 == 0 }) else { return nil }
        return Data(accumulator[2 ..< (chunkLength + 2)])
    }
}

// MARK: - SPKI pinning

/// Strict SPKI SHA-256 pinning helpers.
nonisolated enum SeSpkiPinning {
    /// 64 lowercase hex characters.
    nonisolated static func isValidPin(_ pin: String) -> Bool {
        pin.count == 64 && pin.allSatisfy { $0.isHexDigit && !$0.isUppercase }
    }

    /// Constant-time comparison of two hex pins. Empty pins never match.
    nonisolated static func pinsMatch(_ a: String, _ b: String) -> Bool {
        guard isValidPin(a), isValidPin(b) else { return false }
        guard a.utf8.count == b.utf8.count else { return false }
        var diff: UInt8 = 0
        for (x, y) in zip(a.utf8, b.utf8) { diff |= x ^ y }
        return diff == 0
    }

    /// Extract the exact DER bytes of `TBSCertificate.subjectPublicKeyInfo`.
    ///
    /// Walks the X.509 structure one TLV at a time with a minimal DER reader,
    /// mirroring the host's DER walker byte-for-byte: no re-encoding, the
    /// hash is taken over the TLV *including* its tag and length octets.
    nonisolated static func subjectPublicKeyInfoDER(fromCertificateDER der: Data) -> Data? {
        // Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signatureValue }
        guard let certificate = DERNode.parse(der), certificate.tag == 0x30 else { return nil }
        let top = certificate.children
        guard top.count == 3, let tbs = top.first, tbs.tag == 0x30 else { return nil }
        // TBSCertificate ::= SEQUENCE { version[0]?, serialNumber, signature,
        //   issuer, validity, subject, subjectPublicKeyInfo, ... }
        let fields = tbs.children
        guard fields.count >= 7 else { return nil }
        var index = 0
        if fields[index].tag == 0xA0 { index += 1 } // explicit version
        // serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo
        let spkiIndex = index + 5
        guard fields.count > spkiIndex else { return nil }
        let spki = fields[spkiIndex]
        guard spki.tag == 0x30 else { return nil }
        return spki.encoded
    }

    /// SHA-256 over the SPKI's exact DER bytes, as 64-char lowercase hex.
    nonisolated static func spkiSha256Hex(fromCertificateDER der: Data) -> String? {
        guard let spki = subjectPublicKeyInfoDER(fromCertificateDER: der) else { return nil }
        return SHA256.hash(data: spki).map { String(format: "%02x", $0) }.joined()
    }

    /// Verify a `SecTrust` against a pin: the leaf certificate's SPKI hash
    /// must equal `expectedSpkiSha256`. Rejects empty or mismatched pins.
    nonisolated static func verifyCertificateTrust(_ trust: SecTrust, expectedSpkiSha256: String) -> Bool {
        let expected = expectedSpkiSha256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard isValidPin(expected) else { return false }
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first else {
            return false
        }
        let der = SecCertificateCopyData(leaf) as Data
        guard let actual = spkiSha256Hex(fromCertificateDER: der) else { return false }
        return pinsMatch(expected, actual)
    }

    /// Convenience for a bare DER certificate (used by tests and tooling).
    nonisolated static func certificateDERMatches(_ der: Data, expectedSpkiSha256: String) -> Bool {
        guard let actual = spkiSha256Hex(fromCertificateDER: der) else { return false }
        return pinsMatch(expectedSpkiSha256, actual)
    }
}

/// Minimal ASN.1 DER TLV reader. Supports definite lengths (the only form
/// X.509 uses). A node keeps a slice of its source so `encoded` returns the
/// exact DER bytes (tag + length + content), which is what the host hashes.
nonisolated struct DERNode: Equatable, Sendable {
    let tag: UInt8
    private let source: Data
    /// Offset of the tag byte in `source`.
    let start: Int
    /// Offset one past the last content byte.
    let end: Int
    /// Offset of the first content byte.
    let contentStart: Int

    /// Parse one TLV at `offset` in `data`. Returns nil on malformed input.
    nonisolated static func parse(_ data: Data, at offset: Int = 0) -> DERNode? {
        let bytes = [UInt8](data)
        guard offset >= 0, offset + 2 <= bytes.count else { return nil }
        let tag = bytes[offset]
        // Only single-byte tags are needed for X.509's universal/constructed tags.
        guard tag & 0x1F != 0x1F else { return nil }
        let firstLength = Int(bytes[offset + 1])
        var length = 0
        var contentStart = offset + 2
        if firstLength & 0x80 == 0 {
            length = firstLength
        } else {
            let count = firstLength & 0x7F
            guard count > 0, count <= 4, offset + 2 + count <= bytes.count else { return nil }
            for i in 0 ..< count {
                length = length << 8 | Int(bytes[offset + 2 + i])
            }
            // Minimality: a long form must not encode what the short form could,
            // and a leading zero length octet is never minimal.
            guard length >= 0x80, bytes[offset + 2] != 0 else { return nil }
            contentStart = offset + 2 + count
        }
        guard contentStart + length <= bytes.count else { return nil }
        return DERNode(tag: tag, source: data, start: offset, end: contentStart + length, contentStart: contentStart)
    }

    /// Exact encoded DER bytes: tag, length octets and content.
    nonisolated var encoded: Data {
        source.subdata(in: start ..< end)
    }

    /// Child TLVs in order. Returns an empty array if any child is malformed.
    nonisolated var children: [DERNode] {
        var out: [DERNode] = []
        var cursor = contentStart
        while cursor < end {
            guard let child = DERNode.parse(source, at: cursor), child.end <= end else { return [] }
            out.append(child)
            cursor = child.end
        }
        return out
    }
}
