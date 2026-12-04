import Foundation

/// Frozen P1 video packet: big-endian header length, JSON header, then the
/// parameter sets (key frames only) and one length-prefixed sample. H.264
/// carries 2 sets (SPS, PPS), HEVC carries 3 (VPS, SPS, PPS). Every length is
/// validated with subtraction before any payload slice is allocated.
nonisolated struct DesktopH264Packet: Sendable {
    /// Matches the host cap (`h264.rs` rejects SPS/PPS above 1024 bytes), so a
    /// packet cannot make this client allocate 1 MiB per parameter set.
    static let maxParameterSetBytes = 1024

    let display: String
    let seq: UInt64
    let width: Int
    let height: Int
    let isKey: Bool
    /// Wire codec of this packet (`.h264` or `.hevc`).
    let codec: DesktopCodec
    /// Parameter sets for key frames (H.264: SPS+PPS; HEVC: VPS+SPS+PPS);
    /// empty for delta frames.
    let parameterSets: [Data]
    /// Length-prefixed sample: repeated 4-byte big-endian NAL length followed
    /// by the NAL. (AVCC layout for H.264, the same 4-byte-prefix layout HEVC
    /// decoders consume with `nalUnitHeaderLength: 4`.)
    let sample: Data
    /// Long-term-reference acknowledgement token carried by a frame that
    /// requires one; absent on old hosts and on frames that need no ack.
    let ltr: UInt64?
    /// True for an LTR refresh frame (a non-IDR that re-anchors the stream).
    let recovery: Bool
    /// Host publish time in ms since this stream started; absent on old hosts.
    let ts: UInt64?

    private nonisolated struct Header: Decodable {
        let type: String
        let display: String
        let seq: UInt64
        let w: Int
        let h: Int
        let key: Bool
        let ps: [Int]
        let len: Int
        let ltr: UInt64?
        let recovery: Bool?
        let ts: UInt64?
    }

    static func decode(_ data: Data) throws -> DesktopH264Packet {
        guard data.count >= 4, data.count <= DesktopPacket.maxPacketBytes else {
            throw DesktopProtocolError.invalidPacket
        }
        let prefix = [UInt8](data.prefix(4))
        let headerLength = prefix.reduce(0) { ($0 << 8) | Int($1) }
        guard headerLength > 0, headerLength <= DesktopPacket.maxHeaderBytes,
              headerLength <= data.count - 4 else {
            throw DesktopProtocolError.invalidPacket
        }
        let headerData = Data(data.dropFirst(4).prefix(headerLength))
        let header: Header
        do { header = try JSONDecoder().decode(Header.self, from: headerData) }
        catch { throw DesktopProtocolError.invalidPacket }

        let codec: DesktopCodec
        switch header.type {
        case DesktopCodec.h264.rawValue: codec = .h264
        case DesktopCodec.hevc.rawValue: codec = .hevc
        default: throw DesktopProtocolError.invalidPacket
        }
        guard !header.display.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              header.display.utf8.count <= 256,
              header.w > 0, header.h > 0,
              header.w <= DesktopPacket.maxDimension, header.h <= DesktopPacket.maxDimension,
              header.w * header.h <= DesktopPacket.maxPixels,
              header.w % 2 == 0, header.h % 2 == 0 else {
            throw DesktopProtocolError.invalidPacket
        }
        if header.key {
            // H.264 key frames carry SPS+PPS; HEVC key frames carry VPS+SPS+PPS.
            guard header.ps.count == (codec == .hevc ? 3 : 2) else {
                throw DesktopProtocolError.invalidPacket
            }
        } else {
            guard header.ps.isEmpty else { throw DesktopProtocolError.invalidPacket }
        }
        guard header.len > 0 else { throw DesktopProtocolError.invalidPacket }

        let payload = data[(data.startIndex + 4 + headerLength)...]
        let base = payload.startIndex
        var offset = 0
        for length in header.ps {
            guard length > 0, length <= maxParameterSetBytes,
                  length <= payload.count - offset else {
                throw DesktopProtocolError.invalidPacket
            }
            offset += length
        }
        guard header.len <= payload.count - offset,
              offset + header.len == payload.count else {
            throw DesktopProtocolError.invalidPacket
        }

        var parameterSets: [Data] = []
        parameterSets.reserveCapacity(header.ps.count)
        offset = 0
        for length in header.ps {
            parameterSets.append(payload.subdata(in: (base + offset)..<(base + offset + length)))
            offset += length
        }
        let sample = payload.subdata(in: (base + offset)..<(base + offset + header.len))
        try validateAVCC(sample)
        return DesktopH264Packet(display: header.display, seq: header.seq,
                                 width: header.w, height: header.h,
                                 isKey: header.key, codec: codec, parameterSets: parameterSets,
                                 sample: sample, ltr: header.ltr, recovery: header.recovery ?? false,
                                 ts: header.ts)
    }

    /// Host publish timestamp (`ts`) of a video packet, read from its JSON
    /// header alone. Used at transport receive to sample queueing delay before
    /// the frame worker's coalescing queue can drop the frame; JPEG packets and
    /// old hosts carry no `ts` and return nil. Never validates or copies the
    /// sample payload.
    static func publishTimestamp(of data: Data) -> UInt64? {
        guard data.count >= 4, data.count <= DesktopPacket.maxPacketBytes else { return nil }
        let headerLength = [UInt8](data.prefix(4)).reduce(0) { ($0 << 8) | Int($1) }
        guard headerLength > 0, headerLength <= DesktopPacket.maxHeaderBytes,
              headerLength <= data.count - 4 else { return nil }
        let headerData = Data(data.dropFirst(4).prefix(headerLength))
        guard let header = try? JSONDecoder().decode(Header.self, from: headerData) else { return nil }
        return header.ts
    }

    /// VideoToolbox consumes AVCC input: each NAL must be fully inside `len`.
    private static func validateAVCC(_ sample: Data) throws {
        let base = sample.startIndex
        var offset = 0
        while offset < sample.count {
            guard sample.count - offset >= 4 else { throw DesktopProtocolError.invalidPacket }
            let length = (Int(sample[base + offset]) << 24)
                | (Int(sample[base + offset + 1]) << 16)
                | (Int(sample[base + offset + 2]) << 8)
                | Int(sample[base + offset + 3])
            guard length > 0, length <= sample.count - offset - 4 else {
                throw DesktopProtocolError.invalidPacket
            }
            offset += 4 + length
        }
        guard offset == sample.count else { throw DesktopProtocolError.invalidPacket }
    }
}
