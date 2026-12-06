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
        /// Dual-path liveness probe (`SePathProbe`, 11 bytes). A host echoes
        /// it back as `pathAck` with its measured RTT. Byte-compatible with the
        /// Phase 3A Rust `se-transport` encoder.
        case pathProbe = 0x13
        /// Reply to `pathProbe` (`SePathAck`, 15 bytes).
        case pathAck = 0x14
        /// T14: one unchunked Opus packet (18-byte header, ≤500 B payload).
        case desktopAudio = 0x16
        /// T15: fixed 15-byte quantized cursor sample (independent cursor stream).
        case desktopCursor = 0x17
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

extension UInt64 {
    /// Big-endian byte representation, as the wire requires.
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

// MARK: - Hybrid multi-endpoint advertisement

/// Reachable endpoint class ordered by hybrid preference: `LAN > Tailnet > Relay`.
nonisolated enum RemoteEndpointKind: String, Codable, Equatable, Hashable, Sendable {
    case lan
    case tailnet
    case relay

    /// Lower wins during hybrid racing (`LAN` = 0, `Tailnet` = 1, `Relay` = 2).
    var priorityRank: Int {
        switch self {
        case .lan: return 0
        case .tailnet: return 1
        case .relay: return 2
        }
    }

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        guard let kind = RemoteEndpointKind(rawValue: raw.lowercased()) else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "unknown endpoint kind \(raw)")
            )
        }
        self = kind
    }

    /// Infer endpoint class from a URL's host when synthesizing from legacy
    /// single-origin links or bare `httpOrigins` lists.
    static func infer(from url: URL) -> RemoteEndpointKind {
        infer(host: url.host() ?? "")
    }

    static func infer(host rawHost: String) -> RemoteEndpointKind {
        let host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if host.isEmpty { return .relay }
        if isTailnetHostNameOrIP(host) { return .tailnet }
        if isPrivateLanHostNameOrIP(host) { return .lan }
        return .relay
    }

    private static func isTailnetHostNameOrIP(_ host: String) -> Bool {
        if host.hasSuffix(".ts.net") { return true }
        let parts = host.split(separator: ".").compactMap { UInt8($0) }
        return parts.count == 4 && parts[0] == 100 && (64 ... 127).contains(parts[1])
    }

    private static func isPrivateLanHostNameOrIP(_ host: String) -> Bool {
        if host == "localhost" || host.hasSuffix(".local") || host == "::1" || host.hasPrefix("fe80:") {
            return true
        }
        let parts = host.split(separator: ".").compactMap { UInt8($0) }
        guard parts.count == 4 else { return false }
        switch parts[0] {
        case 10, 127: return true
        case 169: return parts[1] == 254
        case 172: return (16 ... 31).contains(parts[1])
        case 192: return parts[1] == 168
        default: return false
        }
    }
}

/// One reachable endpoint for a paired host (HTTP/WS origin + optional QUIC target).
///
/// Wire: `{"kind":"lan"|"tailnet"|"relay","originUrl":"http://...","quicHost":"...","quicPort":8443,"dns":"..."}`
nonisolated struct RemoteEndpoint: Codable, Equatable, Hashable, Sendable {
    let kind: RemoteEndpointKind
    let originURL: URL
    let quicHost: String?
    let quicPort: UInt16?
    let dns: String?

    init(
        kind: RemoteEndpointKind,
        originURL: URL,
        quicHost: String? = nil,
        quicPort: UInt16? = nil,
        dns: String? = nil
    ) {
        self.kind = kind
        self.originURL = Self.normalizedOrigin(originURL)
        self.quicHost = quicHost?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.quicPort = quicPort.flatMap { $0 > 0 ? $0 : nil }
        self.dns = dns?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    }

    enum CodingKeys: String, CodingKey {
        case kind, originUrl, originURL, quicHost, quicPort, dns
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawOrigin = try container.decodeIfPresent(String.self, forKey: .originUrl)
            ?? container.decodeIfPresent(String.self, forKey: .originURL)
        guard let rawOrigin, let parsed = URL(string: rawOrigin.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = parsed.scheme?.lowercased(), scheme == "http" || scheme == "https",
              parsed.host()?.isEmpty == false else {
            throw DecodingError.dataCorruptedError(
                forKey: .originUrl, in: container, debugDescription: "invalid endpoint originUrl"
            )
        }
        let decodedKind = try container.decodeIfPresent(RemoteEndpointKind.self, forKey: .kind)
        kind = decodedKind ?? RemoteEndpointKind.infer(from: parsed)
        originURL = Self.normalizedOrigin(parsed)
        quicHost = (try container.decodeIfPresent(String.self, forKey: .quicHost))?
            .trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let rawPort = try container.decodeIfPresent(UInt16.self, forKey: .quicPort)
        quicPort = rawPort.flatMap { $0 > 0 ? $0 : nil }
        dns = (try container.decodeIfPresent(String.self, forKey: .dns))?
            .trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(kind.rawValue, forKey: .kind)
        try container.encode(originURL.absoluteString, forKey: .originUrl)
        try container.encodeIfPresent(quicHost, forKey: .quicHost)
        try container.encodeIfPresent(quicPort, forKey: .quicPort)
        try container.encodeIfPresent(dns, forKey: .dns)
    }

    /// Normalize a URL down to `scheme://host[:port]` with no trailing slash or fragment.
    static func normalizedOrigin(_ url: URL) -> URL {
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false) ?? URLComponents()
        components.path = ""
        components.query = nil
        components.fragment = nil
        return components.url ?? url
    }

    var normalizedKey: String {
        originURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
    }

    /// Merge newly discovered endpoints into an existing saved list.
    ///
    /// - Kinds advertised in `fresh` refresh stale entries of those same kinds
    ///   (e.g. a Mac that got a new LAN DHCP IP replaces its old `.lan` entry).
    /// - Kinds NOT present in `fresh` are retained from `existing` so a LAN
    ///   probe never erases a saved Relay or Tailnet endpoint (and vice versa).
    /// - Output is deduplicated and sorted strictly `LAN > Tailnet > Relay`.
    static func merge(existing: [RemoteEndpoint], fresh: [RemoteEndpoint]) -> [RemoteEndpoint] {
        let freshKinds = Set(fresh.map(\.kind))
        let retained = existing.filter { !freshKinds.contains($0.kind) }
        return deduplicateAndSort(fresh + retained)
    }

    static func deduplicateAndSort(_ endpoints: [RemoteEndpoint]) -> [RemoteEndpoint] {
        var byKey: [String: RemoteEndpoint] = [:]
        for endpoint in endpoints {
            let key = endpoint.normalizedKey
            if let existing = byKey[key] {
                // Prefer the richer entry (carrying QUIC host/port or DNS).
                let merged = RemoteEndpoint(
                    kind: existing.kind.priorityRank <= endpoint.kind.priorityRank ? existing.kind : endpoint.kind,
                    originURL: existing.originURL,
                    quicHost: existing.quicHost ?? endpoint.quicHost,
                    quicPort: existing.quicPort ?? endpoint.quicPort,
                    dns: existing.dns ?? endpoint.dns
                )
                byKey[key] = merged
            } else {
                byKey[key] = endpoint
            }
        }
        return byKey.values.sorted { lhs, rhs in
            if lhs.kind.priorityRank != rhs.kind.priorityRank {
                return lhs.kind.priorityRank < rhs.kind.priorityRank
            }
            return lhs.normalizedKey < rhs.normalizedKey
        }
    }
}

private extension String {
    nonisolated var nilIfEmpty: String? { isEmpty ? nil : self }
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
    /// Phase 3B dual-path racing: direct candidates (LAN, Tailnet, P2P) the
    /// phone may try in parallel with the relay. Absent on older hosts, where
    /// it decodes as `[]` and the link stays relay-only.
    let candidates: [SeWireTransportCandidate]
    /// Hybrid multi-endpoint advertisement (`LAN > Tailnet > Relay`) so the
    /// client can race HTTP/WS and QUIC across every reachable network class.
    /// Absent on older hosts, where it decodes as `[]`.
    let endpoints: [RemoteEndpoint]
    /// Optional flat list of reachable HTTP/HTTPS origin strings advertised
    /// alongside `endpoints` for lightweight clients.
    let httpOrigins: [String]

    init(
        quicPort: UInt16,
        quicHost: String? = nil,
        spkiSha256: String,
        alpn: String = SeWire.alpn,
        mode: String = "direct",
        datagrams: Bool = true,
        candidates: [SeWireTransportCandidate] = [],
        endpoints: [RemoteEndpoint] = [],
        httpOrigins: [String] = []
    ) {
        self.quicPort = quicPort
        self.quicHost = quicHost
        self.spkiSha256 = spkiSha256
        self.alpn = alpn
        self.mode = mode
        self.datagrams = datagrams
        self.candidates = candidates
        self.endpoints = endpoints
        self.httpOrigins = httpOrigins
    }

    enum CodingKeys: String, CodingKey {
        case quicPort, quicHost, spkiSha256, alpn, mode, datagrams, candidates, endpoints, httpOrigins
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        quicPort = try container.decode(UInt16.self, forKey: .quicPort)
        quicHost = try container.decodeIfPresent(String.self, forKey: .quicHost)
        spkiSha256 = try container.decode(String.self, forKey: .spkiSha256)
        alpn = try container.decodeIfPresent(String.self, forKey: .alpn) ?? SeWire.alpn
        mode = try container.decodeIfPresent(String.self, forKey: .mode) ?? "direct"
        datagrams = try container.decodeIfPresent(Bool.self, forKey: .datagrams) ?? true
        // Backward compatible: a host that predates Phase 3B omits `candidates`.
        // A malformed entry never poisons the whole descriptor: unusable
        // candidates are dropped rather than failing the decode.
        candidates = (try? container.decodeIfPresent([SeWireTransportCandidate].self, forKey: .candidates)) ?? []
        endpoints = (try? container.decodeIfPresent([RemoteEndpoint].self, forKey: .endpoints)) ?? []
        httpOrigins = (try? container.decodeIfPresent([String].self, forKey: .httpOrigins)) ?? []
    }

    /// Combined, deduplicated endpoints from both `endpoints` and `httpOrigins`,
    /// ordered `LAN > Tailnet > Relay`.
    var resolvedEndpoints: [RemoteEndpoint] {
        var collected = endpoints
        for raw in httpOrigins {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let url = URL(string: trimmed),
                  let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
                  url.host()?.isEmpty == false else { continue }
            let kind = RemoteEndpointKind.infer(from: url)
            collected.append(RemoteEndpoint(
                kind: kind,
                originURL: url,
                quicHost: kind == .relay ? quicHost : url.host(),
                quicPort: kind == .relay ? quicPort : nil
            ))
        }
        return RemoteEndpoint.deduplicateAndSort(collected)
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

    /// True when the base link must be established through the relay and any
    /// direct candidate is only an upgrade target raced alongside it.
    var isRelayMode: Bool { mode.lowercased() == "relay" }

    /// Direct (non-relay) candidates in ladder order LAN -> Tailnet -> P2P.
    /// Invalid entries are dropped; `relay` entries never appear here.
    var directCandidates: [SeWireTransportCandidate] {
        candidates.filter { $0.kind.isDirect && $0.isUsable }
            .sorted { $0.kind.ladderRank < $1.kind.ladderRank }
    }

    /// The relay entry, when the host advertises one. The persistent
    /// `groupRelay` transport binds to it.
    var relayCandidate: SeWireTransportCandidate? {
        candidates.first { $0.kind == .relay && $0.isUsable }
    }
}

/// One reachable address a host advertises for dual-path racing.
///
/// Wire: `{"kind":"lan"|"tailnet"|"p2p"|"relay","addr":"ip:port","dns":"..."}`
nonisolated struct SeWireTransportCandidate: Codable, Equatable, Hashable, Sendable {
    let kind: SeWireTransportCandidateKind
    /// `host:port`. The port is the QUIC port for that path.
    let addr: String
    /// Optional DNS name to verify/SNI against instead of the literal IP.
    let dns: String?

    init(kind: SeWireTransportCandidateKind, addr: String, dns: String? = nil) {
        self.kind = kind
        self.addr = addr
        self.dns = dns
    }

    enum CodingKeys: String, CodingKey {
        case kind, addr, dns
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawKind = try container.decode(String.self, forKey: .kind)
        guard let kind = SeWireTransportCandidateKind(rawValue: rawKind.lowercased()) else {
            throw DecodingError.dataCorruptedError(forKey: .kind, in: container, debugDescription: "unknown candidate kind \(rawKind)")
        }
        self.kind = kind
        addr = try container.decode(String.self, forKey: .addr)
        dns = try container.decodeIfPresent(String.self, forKey: .dns)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(kind.rawValue, forKey: .kind)
        try container.encode(addr, forKey: .addr)
        try container.encodeIfPresent(dns, forKey: .dns)
    }

    var isUsable: Bool { !parseEndpoint.host.isEmpty && parseEndpoint.port > 0 }

    /// Split `addr` into host and port. Tolerates bracketed IPv6 literals.
    var parseEndpoint: (host: String, port: UInt16) {
        let trimmed = addr.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return ("", 0) }
        if trimmed.hasPrefix("["), let close = trimmed.firstIndex(of: "]") {
            let host = String(trimmed[trimmed.index(after: trimmed.startIndex) ..< close])
            let rest = trimmed[trimmed.index(after: close)...]
            let port = UInt16(rest.drop(while: { $0 == ":" || $0 == " " }))
            return (host, port ?? 0)
        }
        guard let colon = trimmed.lastIndex(of: ":") else { return ("", 0) }
        let host = String(trimmed[..<colon])
        let port = UInt16(trimmed[trimmed.index(after: colon)...])
        return (host, port ?? 0)
    }
}

nonisolated enum SeWireTransportCandidateKind: String, Codable, Equatable, Sendable {
    case lan
    case tailnet
    case p2p
    case relay

    /// Ladder order: lower wins. `.relay` is last resort and never a direct win.
    var ladderRank: Int {
        switch self {
        case .lan: return 0
        case .tailnet: return 1
        case .p2p: return 2
        case .relay: return 3
        }
    }

    var isDirect: Bool { self != .relay }

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        guard let kind = SeWireTransportCandidateKind(rawValue: raw.lowercased()) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown candidate kind \(raw)"))
        }
        self = kind
    }
}

// MARK: - Dual-path probe datagrams

/// `0x13` liveness probe: `[0x13][nonce: u64 BE][candidateIdx: u16 BE]` (11 bytes).
nonisolated struct SePathProbe: Equatable, Sendable {
    static let encodedLength = 11

    let nonce: UInt64
    let candidateIdx: UInt16

    init(nonce: UInt64, candidateIdx: UInt16) {
        self.nonce = nonce
        self.candidateIdx = candidateIdx
    }

    func encode() -> Data {
        var out = Data(capacity: Self.encodedLength)
        out.append(SeWire.DatagramKind.pathProbe.rawValue)
        out.append(contentsOf: nonce.bigEndianBytes)
        out.append(contentsOf: candidateIdx.bigEndianBytes)
        return out
    }

    /// Strict: exactly 11 bytes, kind `0x13`. Anything else is rejected.
    static func decode(_ data: Data) -> SePathProbe? {
        guard data.count == encodedLength, data.first == SeWire.DatagramKind.pathProbe.rawValue else { return nil }
        let bytes = [UInt8](data)
        var nonce: UInt64 = 0
        for i in 1 ..< 9 { nonce = nonce << 8 | UInt64(bytes[i]) }
        let idx = UInt16(bytes[9]) << 8 | UInt16(bytes[10])
        return SePathProbe(nonce: nonce, candidateIdx: idx)
    }
}

/// `0x14` probe reply: `[0x14][nonce: u64 BE][candidateIdx: u16 BE][rttUs: u32 BE]` (15 bytes).
nonisolated struct SePathAck: Equatable, Sendable {
    static let encodedLength = 15

    let nonce: UInt64
    let candidateIdx: UInt16
    let rttUs: UInt32

    init(nonce: UInt64, candidateIdx: UInt16, rttUs: UInt32) {
        self.nonce = nonce
        self.candidateIdx = candidateIdx
        self.rttUs = rttUs
    }

    func encode() -> Data {
        var out = Data(capacity: Self.encodedLength)
        out.append(SeWire.DatagramKind.pathAck.rawValue)
        out.append(contentsOf: nonce.bigEndianBytes)
        out.append(contentsOf: candidateIdx.bigEndianBytes)
        out.append(contentsOf: rttUs.bigEndianBytes)
        return out
    }

    /// Strict: exactly 15 bytes, kind `0x14`. Anything else is rejected.
    static func decode(_ data: Data) -> SePathAck? {
        guard data.count == encodedLength, data.first == SeWire.DatagramKind.pathAck.rawValue else { return nil }
        let bytes = [UInt8](data)
        var nonce: UInt64 = 0
        for i in 1 ..< 9 { nonce = nonce << 8 | UInt64(bytes[i]) }
        let idx = UInt16(bytes[9]) << 8 | UInt16(bytes[10])
        let rtt = UInt32(bytes[11]) << 24 | UInt32(bytes[12]) << 16 | UInt32(bytes[13]) << 8 | UInt32(bytes[14])
        return SePathAck(nonce: nonce, candidateIdx: idx, rttUs: rtt)
    }

    var rtt: Duration { .microseconds(Int64(rttUs)) }
}

// MARK: - Desktop media datagrams (T14 audio, T15 cursor)

/// Decoded `0x16`/`0x17` media datagram handed to `observeMediaDatagrams`.
nonisolated enum SeDesktopMediaDatagram: Equatable, Sendable {
    case audio(SeDesktopAudioPacket)
    case cursor(SeDesktopCursorPacket)
}

/// `0x16` Opus packet, never chunked:
/// `[0x16][epoch: u32 BE][seq: u32 BE][sampleTime: u64 BE][flags: u8][opus]`.
/// Byte-compatible with the host's `se_transport::encode_desktop_audio`.
nonisolated struct SeDesktopAudioPacket: Equatable, Sendable {
    static let encodedLength = 18
    /// Mirrors `se_transport::MAX_DESKTOP_OPUS_BYTES`.
    static let maxOpusBytes = 500

    let epoch: UInt32
    let seq: UInt32
    /// Host sample clock in frames (48 kHz); monotonically increasing per epoch.
    let sampleTime: UInt64
    /// Bit 0 = discontinuity (encoder was reset; the decoder should reset PLC).
    let discontinuity: Bool
    let opus: Data

    var flags: UInt8 { discontinuity ? 1 : 0 }

    init(epoch: UInt32, seq: UInt32, sampleTime: UInt64, discontinuity: Bool, opus: Data) {
        self.epoch = epoch
        self.seq = seq
        self.sampleTime = sampleTime
        self.discontinuity = discontinuity
        self.opus = opus
    }

    func encode() -> Data {
        var out = Data(capacity: Self.encodedLength + opus.count)
        out.append(SeWire.DatagramKind.desktopAudio.rawValue)
        out.append(contentsOf: epoch.bigEndianBytes)
        out.append(contentsOf: seq.bigEndianBytes)
        out.append(contentsOf: sampleTime.bigEndianBytes)
        out.append(flags)
        out.append(opus)
        return out
    }

    /// Strict: kind `0x16`, at least the 18-byte header, `flags <= 1`,
    /// 1...500 payload bytes. Anything else is rejected, never partially parsed.
    static func decode(_ data: Data) -> SeDesktopAudioPacket? {
        guard data.count > encodedLength, data.first == SeWire.DatagramKind.desktopAudio.rawValue else { return nil }
        let bytes = [UInt8](data.prefix(encodedLength))
        let flags = bytes[17]
        guard flags <= 1 else { return nil }
        let opus = Data(data[(data.startIndex + encodedLength)...])
        guard !opus.isEmpty, opus.count <= maxOpusBytes else { return nil }
        return SeDesktopAudioPacket(
            epoch: UInt32(bytes[1]) << 24 | UInt32(bytes[2]) << 16 | UInt32(bytes[3]) << 8 | UInt32(bytes[4]),
            seq: UInt32(bytes[5]) << 24 | UInt32(bytes[6]) << 16 | UInt32(bytes[7]) << 8 | UInt32(bytes[8]),
            sampleTime: UInt64(bytes[9]) << 56 | UInt64(bytes[10]) << 48 | UInt64(bytes[11]) << 40
                | UInt64(bytes[12]) << 32 | UInt64(bytes[13]) << 24 | UInt64(bytes[14]) << 16
                | UInt64(bytes[15]) << 8 | UInt64(bytes[16]),
            discontinuity: flags & 0x01 != 0,
            opus: opus
        )
    }
}

/// `0x17` fixed 15-byte cursor sample:
/// `[0x17][epoch: u32 BE][seq: u32 BE][u: u16 BE][v: u16 BE][visible: u8][shape: u8]`.
/// `u`/`v` are normalized 0...1 quantized to 0...65535. Byte-compatible with
/// the host's `se_transport::encode_desktop_cursor`.
nonisolated struct SeDesktopCursorPacket: Equatable, Sendable {
    static let encodedLength = 15
    static let shapeCount = 8

    /// Host shape order: arrow, iBeam, crosshair, pointingHand, openHand,
    /// closedHand, resizeHorizontal, resizeVertical.
    nonisolated enum Shape: UInt8, CaseIterable, Sendable {
        case arrow = 0
        case iBeam = 1
        case crosshair = 2
        case pointingHand = 3
        case openHand = 4
        case closedHand = 5
        case resizeHorizontal = 6
        case resizeVertical = 7
    }

    let epoch: UInt32
    let seq: UInt32
    /// Normalized pointer position in 0...1.
    let u: Double
    let v: Double
    let visible: Bool
    let shape: Shape

    init(epoch: UInt32, seq: UInt32, u: Double, v: Double, visible: Bool, shape: Shape) {
        self.epoch = epoch
        self.seq = seq
        self.u = min(1, max(0, u.isFinite ? u : 0))
        self.v = min(1, max(0, v.isFinite ? v : 0))
        self.visible = visible
        self.shape = shape
    }

    func encode() -> Data {
        var out = Data(capacity: Self.encodedLength)
        out.append(SeWire.DatagramKind.desktopCursor.rawValue)
        out.append(contentsOf: epoch.bigEndianBytes)
        out.append(contentsOf: seq.bigEndianBytes)
        out.append(contentsOf: UInt16((u * 65_535).rounded()).bigEndianBytes)
        out.append(contentsOf: UInt16((v * 65_535).rounded()).bigEndianBytes)
        out.append(visible ? 1 : 0)
        out.append(shape.rawValue)
        return out
    }

    /// Strict: exactly 15 bytes, kind `0x17`, `visible <= 1`, `shape <= 7`.
    static func decode(_ data: Data) -> SeDesktopCursorPacket? {
        guard data.count == encodedLength, data.first == SeWire.DatagramKind.desktopCursor.rawValue else { return nil }
        let bytes = [UInt8](data)
        guard bytes[13] <= 1, let shape = Shape(rawValue: bytes[14]) else { return nil }
        return SeDesktopCursorPacket(
            epoch: UInt32(bytes[1]) << 24 | UInt32(bytes[2]) << 16 | UInt32(bytes[3]) << 8 | UInt32(bytes[4]),
            seq: UInt32(bytes[5]) << 24 | UInt32(bytes[6]) << 16 | UInt32(bytes[7]) << 8 | UInt32(bytes[8]),
            u: Double(UInt16(bytes[9]) << 8 | UInt16(bytes[10])) / 65_535,
            v: Double(UInt16(bytes[11]) << 8 | UInt16(bytes[12])) / 65_535,
            visible: bytes[13] != 0,
            shape: shape
        )
    }
}

// MARK: - Dual-path control JSON

/// `{"type":"punch_candidates","candidates":[...]}` — relay pushes the
/// host's direct addresses so the phone can race them against the relay.
nonisolated struct SePunchCandidates: Equatable, Sendable {
    let candidates: [SeWireTransportCandidate]

    init(candidates: [SeWireTransportCandidate]) {
        self.candidates = candidates
    }

    static let messageType = "punch_candidates"

    /// Decode from a control-stream JSON object. Returns nil unless the
    /// `type` matches; malformed entries are dropped, never fatal.
    static func from(object: [String: Any]) -> SePunchCandidates? {
        guard object["type"] as? String == messageType else { return nil }
        return SePunchCandidates(candidates: Self.decodeCandidates(object["candidates"]))
    }

    static func decodeCandidates(_ raw: Any?) -> [SeWireTransportCandidate] {
        guard let array = raw as? [[String: Any]] else { return [] }
        return array.compactMap { entry in
            guard let kindRaw = entry["kind"] as? String,
                  let kind = SeWireTransportCandidateKind(rawValue: kindRaw.lowercased()),
                  let addr = entry["addr"] as? String else { return nil }
            let dns = entry["dns"] as? String
            let candidate = SeWireTransportCandidate(kind: kind, addr: addr, dns: dns)
            return candidate.isUsable ? candidate : nil
        }
    }

    func toJSON() -> [String: Any] {
        ["type": Self.messageType, "candidates": candidates.map { $0.toJSON() }]
    }
}

/// `{"type":"client_hello","nat":"..."}` — announces the phone's NAT class
/// so the host/relay can decide whether P2P is worth attempting.
nonisolated struct SeClientHello: Equatable, Sendable {
    static let messageType = "client_hello"

    /// `"symmetric"` makes the ladder skip P2P outright.
    let nat: String

    init(nat: String = "unknown") {
        self.nat = nat
    }

    static func from(object: [String: Any]) -> SeClientHello? {
        guard object["type"] as? String == messageType else { return nil }
        return SeClientHello(nat: object["nat"] as? String ?? "unknown")
    }

    func toJSON() -> [String: Any] {
        ["type": Self.messageType, "nat": nat]
    }

    var isSymmetricNat: Bool { nat.lowercased() == "symmetric" }
}

/// `{"type":"path_switch","path":"lan","addr":"...","rttUs":123,"reason":"lower_rtt"}`
/// — tells the host which path the phone now sends on, so the host can
/// follow the move and keep every live PTY/desktop stream bound to it.
nonisolated struct SePathSwitch: Equatable, Sendable {
    static let messageType = "path_switch"

    enum Reason: String, Equatable, Sendable {
        case lowerRTT = "lower_rtt"
        case pathFailed = "path_failed"
        case networkChanged = "network_changed"
    }

    let path: SeWireTransportCandidateKind
    let addr: String
    let rttUs: UInt32
    let reason: Reason

    init(path: SeWireTransportCandidateKind, addr: String, rttUs: UInt32, reason: Reason) {
        self.path = path
        self.addr = addr
        self.rttUs = rttUs
        self.reason = reason
    }

    static func from(object: [String: Any]) -> SePathSwitch? {
        guard object["type"] as? String == messageType,
              let pathRaw = object["path"] as? String,
              let path = SeWireTransportCandidateKind(rawValue: pathRaw.lowercased()),
              let addr = object["addr"] as? String,
              let reasonRaw = object["reason"] as? String,
              let reason = Reason(rawValue: reasonRaw) else { return nil }
        let rtt = UInt32(exactly: (object["rttUs"] as? NSNumber)?.int64Value ?? 0) ?? 0
        return SePathSwitch(path: path, addr: addr, rttUs: rtt, reason: reason)
    }

    func toJSON() -> [String: Any] {
        ["type": Self.messageType, "path": path.rawValue, "addr": addr, "rttUs": Int(rttUs), "reason": reason.rawValue]
    }
}

extension SeWireTransportCandidate {
    nonisolated func toJSON() -> [String: Any] {
        var out: [String: Any] = ["kind": kind.rawValue, "addr": addr]
        if let dns { out["dns"] = dns }
        return out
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
/// Chunks are unreliable and may arrive reordered across frames: some phone
/// networks interleave the tail of frame N with the head of frame N+1. Up to
/// `maxPendingFrames` frames are therefore assembled side by side, and a frame
/// is emitted the moment it completes. Only a frame at or behind the last one
/// emitted is stale. Nothing is ever held after completion, so a lost chunk
/// can never stall the stream. Memory stays bounded by `maxPendingFrames` and
/// `maxFrameBytes`.
nonisolated struct SeWireDatagramReassembler {
    nonisolated enum Event: Equatable, Sendable {
        case completed(sequence: UInt32, payload: Data)
        case droppedStale(sequence: UInt32)
        case oversize(sequence: UInt32)
    }

    private struct Partial {
        var total: UInt16
        var chunks: [UInt16: Data] = [:]
        var bytes = 0
        /// Waiting `0x15` parity packets, keyed by stripe start.
        var fec: [UInt16: SeWireFecPacket] = [:]
    }

    /// Cap on one reassembled frame: the desktop frame budget.
    let maxFrameBytes: Int
    /// Frames assembled concurrently before the oldest incomplete one is given up.
    let maxPendingFrames: Int
    private var partials: [UInt32: Partial] = [:]
    /// Newest frame already emitted; anything not newer is stale.
    private(set) var lastCompletedSequence: UInt32?
    private(set) var droppedStaleCount = 0
    private(set) var completedCount = 0

    init(maxFrameBytes: Int = SeWire.maxDesktopFrameSize, maxPendingFrames: Int = 8) {
        self.maxFrameBytes = maxFrameBytes
        self.maxPendingFrames = max(1, maxPendingFrames)
    }

    /// Newest frame currently being assembled.
    var pendingSequence: UInt32? {
        partials.keys.max { Self.isNewer($1, than: $0) }
    }

    var pendingChunkCount: Int { partials.values.reduce(0) { $0 + $1.chunks.count } }

    /// Feed one datagram. Returns the completion event when a frame finished.
    mutating func ingest(_ datagram: SeWireDatagram) -> Event? {
        guard datagram.kind == .desktopFrameChunk, datagram.chunkTotal > 0,
              datagram.chunkIndex < datagram.chunkTotal else { return nil }
        let sequence = datagram.sequence
        if isStale(sequence) {
            droppedStaleCount += 1
            return .droppedStale(sequence: sequence)
        }
        guard var partial = partial(for: sequence, total: datagram.chunkTotal) else { return nil }
        if partial.chunks[datagram.chunkIndex] == nil {
            partial.bytes += datagram.payload.count
            if partial.bytes > maxFrameBytes {
                partials.removeValue(forKey: sequence)
                return .oversize(sequence: sequence)
            }
        }
        partial.chunks[datagram.chunkIndex] = datagram.payload
        partials[sequence] = partial
        // A waiting parity packet may now have exactly one chunk missing.
        return recover(sequence)
    }

    /// Feed one `0x15` FEC parity packet. Parity may arrive before any data
    /// chunk of its frame: it then opens that frame from its own header.
    mutating func ingestFec(_ packet: SeWireFecPacket) -> Event? {
        let sequence = packet.sequence
        if isStale(sequence) {
            droppedStaleCount += 1
            return .droppedStale(sequence: sequence)
        }
        guard Int(packet.groupStart) + Int(packet.groupCount) <= Int(packet.chunkTotal),
              var partial = partial(for: sequence, total: packet.chunkTotal) else { return nil }
        // Duplicate parity is idempotent: keep the first copy.
        if partial.fec[packet.groupStart] == nil {
            partial.fec[packet.groupStart] = packet
        }
        partials[sequence] = partial
        return recover(sequence)
    }

    mutating func reset() {
        partials.removeAll(keepingCapacity: true)
        lastCompletedSequence = nil
    }

    private func isStale(_ sequence: UInt32) -> Bool {
        guard let last = lastCompletedSequence else { return false }
        return !Self.isNewer(sequence, than: last)
    }

    /// The frame being assembled for `sequence`, opening it (and evicting the
    /// oldest incomplete frame past the cap) when needed. `nil` when a chunk
    /// disagrees with the frame's chunk count.
    private mutating func partial(for sequence: UInt32, total: UInt16) -> Partial? {
        if let existing = partials[sequence] {
            return existing.total == total ? existing : nil
        }
        while partials.count >= maxPendingFrames,
              let oldest = partials.keys.min(by: { Self.isNewer($1, than: $0) }) {
            partials.removeValue(forKey: oldest)
        }
        return Partial(total: total)
    }

    /// Reconstruct missing chunks from any stripe that has exactly one hole
    /// plus its parity packet, then emit the frame when it is complete.
    private mutating func recover(_ sequence: UInt32) -> Event? {
        guard var partial = partials[sequence] else { return nil }
        for (groupStart, packet) in partial.fec {
            let start = Int(groupStart)
            let count = Int(packet.groupCount)
            guard start + count <= Int(partial.total) else { continue }
            var missing: [UInt16] = []
            var present: [Data] = []
            for offset in 0 ..< count {
                guard let index = UInt16(exactly: start + offset) else { break }
                if let chunk = partial.chunks[index] {
                    present.append(chunk)
                } else {
                    missing.append(index)
                }
            }
            // No hole needs nothing; two or more can never be rebuilt by one XOR stripe.
            guard missing.count == 1,
                  let payload = SeWireFecPacket.recoverChunk(parity: packet.xor, present: present) else { continue }
            partial.chunks[missing[0]] = payload
            partial.bytes += payload.count
            if partial.bytes > maxFrameBytes {
                partials.removeValue(forKey: sequence)
                return .oversize(sequence: sequence)
            }
        }
        partials[sequence] = partial
        guard partial.chunks.count == Int(partial.total) else { return nil }
        var assembled = Data(capacity: partial.bytes)
        for index in 0 ..< partial.total {
            guard let chunk = partial.chunks[index] else { return nil }
            assembled.append(chunk)
        }
        completedCount += 1
        lastCompletedSequence = sequence
        // This frame and everything older can no longer be emitted.
        partials = partials.filter { Self.isNewer($0.key, than: sequence) }
        return .completed(sequence: sequence, payload: assembled)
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
