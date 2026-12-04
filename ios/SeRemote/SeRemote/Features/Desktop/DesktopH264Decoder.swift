import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

/// Consecutive decode failures since the last good IDR. Most deltas of an
/// incompatible stream (a 1080p SPS on a 720p device) still decode, so a delta
/// success must not hide the incompatibility: only a successful keyframe
/// resets the streak, and three failures since the last IDR force JPEG.
nonisolated struct H264FailureTracker {
    static let maxConsecutiveFailures = 3
    private(set) var consecutiveFailures = 0

    mutating func reset() { consecutiveFailures = 0 }

    mutating func recordSuccess(isKey: Bool) {
        if isKey { consecutiveFailures = 0 }
    }

    /// Returns true when this failure completes the 3-strike fallback.
    mutating func recordFailure() -> Bool {
        consecutiveFailures += 1
        return consecutiveFailures >= Self.maxConsecutiveFailures
    }
}

/// Decodes one video stream (H.264 or HEVC). Owned exclusively by
/// DesktopFrameWorker, so no locking is needed around its session; only the
/// VideoToolbox output box crosses into the decoder's callback queue.
/// Successful decodes are published as zero-copy `CMSampleBuffer`s so the
/// canvas can hand the pixel buffer straight to AVSampleBufferDisplayLayer.
nonisolated final class DesktopH264Decoder {
    /// The codec this instance was created for; sessions are never shared
    /// across codecs because the parameter-set layout differs.
    let codec: DesktopCodec

    init(codec: DesktopCodec, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.codec = codec
        self.now = now
    }

    nonisolated struct Outcome {
        /// Zero-copy decoded frame; nil while waiting for a keyframe or while
        /// the failure streak is still recovering.
        let frame: DesktopRenderedFrame?
        /// Rate-limited request for the host while the stream is broken.
        let recovery: DesktopRecoveryBackoff.Request?
        /// Three-strike fallback reached: drop down one codec tier.
        let fallbackToLowerCodec: Bool
        /// A keyframe replaced the VT session: every LTR decoded before it is
        /// gone, so pending acknowledgements must be dropped (RV-104).
        var sessionRebuilt: Bool = false

        var requestKeyframe: Bool { recovery == .keyframe }
    }

    private enum DecodeError: Error {
        case unsupported
        case formatDescription
        case session
        case sampleBuffer
        case decode
        case conversion
    }

    private final class OutputBox: @unchecked Sendable {
        private let lock = NSLock()
        private var status: OSStatus = -1
        private var buffer: CVImageBuffer?

        func store(status: OSStatus, buffer: CVImageBuffer?) {
            lock.lock()
            defer { lock.unlock() }
            self.status = status
            self.buffer = buffer
        }

        func take() -> (OSStatus, CVImageBuffer?) {
            lock.lock()
            defer { lock.unlock() }
            return (status, buffer)
        }
    }

    static var isHardwareDecodeSupported: Bool {
        isHardwareDecodeSupported(for: .h264)
    }

    static func isHardwareDecodeSupported(for codec: DesktopCodec) -> Bool {
        VTIsHardwareDecodeSupported(codec == .hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264)
    }

    private var session: VTDecompressionSession?
    private var formatDescription: CMVideoFormatDescription?
    private var parameterSets: [Data] = []
    private var lastSequence: UInt64?
    private var failures = H264FailureTracker()
    private var forceFallback = false
    /// The previous recovery frame failed to decode: this phone never held
    /// the long-term reference, so the next gap escalates to a keyframe.
    private var recoveryFailed = false
    /// Set when the caller wants LTR-based repair; the host's `meta.features`
    /// decides, so an old host keeps today's keyframe-only behaviour.
    var recoveryAllowed = false
    private var backoff = DesktopRecoveryBackoff()
    private let now: () -> TimeInterval

    /// A lost IDR (dropped relay datagram, aborted uni-stream, host coalescing
    /// the request) must not freeze the canvas until the host's 10 s periodic
    /// keyframe: re-ask while still waiting, at most once per interval. The
    /// host aborts an in-flight keyframe uni-stream when a newer IDR starts, so
    /// the interval must exceed a large IDR's delivery time over the relay.
    nonisolated static let keyframeRetryInterval: TimeInterval = 1.5

    nonisolated static func shouldRequestKeyframe(lastRequestAt: TimeInterval?, now: TimeInterval) -> Bool {
        guard let lastRequestAt else { return true }
        return now - lastRequestAt >= keyframeRetryInterval
    }

    /// New connection, display switch or explicit restart: try H.264 again.
    func reset() {
        invalidateSession()
        parameterSets = []
        lastSequence = nil
        failures.reset()
        forceFallback = false
        recoveryFailed = false
        backoff.clear()
    }

    /// Host or this client gave up on H.264: free the session and ignore further
    /// H.264 packets until the next reset.
    func disable() {
        invalidateSession()
        parameterSets = []
        lastSequence = nil
        failures.reset()
        forceFallback = true
        recoveryFailed = false
        backoff.clear()
    }

    func decode(_ packet: DesktopH264Packet) -> Outcome {
        if forceFallback {
            return Outcome(frame: nil, recovery: nil, fallbackToLowerCodec: true)
        }
        // A packet for the other codec never matches this decoder's session.
        guard packet.codec == codec else {
            return Outcome(frame: nil, recovery: nil, fallbackToLowerCodec: false)
        }
        if backoff.recoveryExpired(now: now()) { recoveryFailed = true }

        let step = DesktopH264Continuity.decide(
            isKey: packet.isKey, recovery: packet.recovery, seq: packet.seq,
            hasSession: session != nil, lastSequence: lastSequence,
            recoveryAllowed: recoveryAllowed, recoveryFailed: recoveryFailed)
        switch step {
        case .keyframe:
            return Outcome(frame: nil, recovery: claim(.keyframe), fallbackToLowerCodec: false)
        case .recover(let fromSeq):
            return Outcome(frame: nil, recovery: claim(.recover(fromSeq: fromSeq)), fallbackToLowerCodec: false)
        case .drop:
            return Outcome(frame: nil, recovery: nil, fallbackToLowerCodec: false)
        case .decode:
            break
        }
        let previousSession = session
        if packet.isKey {
            guard rebuildIfNeeded(packet.parameterSets) else { return failure(isRecovery: false) }
        }
        let sessionRebuilt = session !== previousSession
        guard let session, let formatDescription else { return failure(isRecovery: packet.recovery) }
        do {
            let sampleBuffer = try decodeSample(
                packet.sample, session: session, formatDescription: formatDescription,
                presentationTime: CMTime(value: Int64(bitPattern: packet.seq), timescale: 30))
            lastSequence = packet.seq
            // Only a decodable IDR proves the stream matches this decoder;
            // a delta that happens to decode must not clear the streak. A
            // decoded recovery frame proves the LTR reference is held here.
            failures.recordSuccess(isKey: packet.isKey || packet.recovery)
            // An IDR re-anchors the DPB just like a decoded refresh, so the
            // next gap may try LTR repair again (RV-103).
            if packet.isKey || packet.recovery { recoveryFailed = false }
            backoff.clear()
            let size = CGSize(width: packet.width, height: packet.height)
            return Outcome(frame: .sampleBuffer(sampleBuffer, size: size),
                           recovery: nil, fallbackToLowerCodec: false,
                           sessionRebuilt: sessionRebuilt)
        } catch {
            return failure(isRecovery: packet.recovery)
        }
    }

    /// Rate-limits repair requests so a broken stream asks the host at most
    /// once per `keyframeRetryInterval` (RV-003: an unanswered `recover`
    /// escalates to `keyframe` on the next gap).
    private func claim(_ request: DesktopRecoveryBackoff.Request) -> DesktopRecoveryBackoff.Request? {
        switch request {
        case .keyframe: return backoff.request(.keyframe, now: now())
        case .recover(let fromSeq): return backoff.request(.recover(fromSeq: fromSeq), now: now())
        }
    }

    private func failure(isRecovery: Bool) -> Outcome {
        invalidateSession()
        if isRecovery {
            // RV-003: the refresh referenced an LTR this phone no longer has.
            // That is not a codec incompatibility; never spend a strike on it,
            // and escalate the next request to a full keyframe.
            recoveryFailed = true
            return Outcome(frame: nil, recovery: claim(.keyframe), fallbackToLowerCodec: false)
        }
        if failures.recordFailure() {
            forceFallback = true
            return Outcome(frame: nil, recovery: nil, fallbackToLowerCodec: true)
        }
        return Outcome(frame: nil, recovery: claim(.keyframe), fallbackToLowerCodec: false)
    }

    private func rebuildIfNeeded(_ sets: [Data]) -> Bool {
        guard sets.count == (codec == .hevc ? 3 : 2) else { return false }
        if session != nil, sets == parameterSets { return true }
        invalidateSession()
        do {
            try makeSession(sets)
            parameterSets = sets
            return true
        } catch {
            parameterSets = []
            return false
        }
    }

    /// Nests one `withUnsafeBytes` per parameter set so every base pointer is
    /// provably alive while `body` runs (escaping the closure scope is invalid).
    private static func withParameterSetPointers<T>(_ sets: [Data],
                                                    _ body: (inout [UnsafePointer<UInt8>], inout [Int]) -> T) -> T {
        var pointers: [UnsafePointer<UInt8>?] = Array(repeating: nil, count: sets.count)
        func nest(_ index: Int) -> T {
            if index == sets.count {
                var resolved = pointers.compactMap { $0 }
                var sizes = sets.map(\.count)
                return body(&resolved, &sizes)
            }
            return sets[index].withUnsafeBytes { raw in
                pointers[index] = raw.bindMemory(to: UInt8.self).baseAddress
                return nest(index + 1)
            }
        }
        return nest(0)
    }

    private func makeSession(_ sets: [Data]) throws {
        var format: CMVideoFormatDescription?
        let formatStatus: OSStatus = Self.withParameterSetPointers(sets) { pointers, sizes in
            if codec == .hevc {
                return CMVideoFormatDescriptionCreateFromHEVCParameterSets(
                    allocator: kCFAllocatorDefault, parameterSetCount: 3,
                    parameterSetPointers: &pointers, parameterSetSizes: &sizes,
                    nalUnitHeaderLength: 4, extensions: nil, formatDescriptionOut: &format)
            }
            return CMVideoFormatDescriptionCreateFromH264ParameterSets(
                allocator: kCFAllocatorDefault, parameterSetCount: 2,
                parameterSetPointers: &pointers, parameterSetSizes: &sizes,
                nalUnitHeaderLength: 4, formatDescriptionOut: &format)
        }
        guard formatStatus == noErr, let format else { throw DecodeError.formatDescription }

        let attributes: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
            kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
        ]
        var created: VTDecompressionSession?
        let sessionStatus = VTDecompressionSessionCreate(
            allocator: kCFAllocatorDefault, formatDescription: format,
            decoderSpecification: nil,
            imageBufferAttributes: attributes as CFDictionary,
            outputCallback: nil, decompressionSessionOut: &created)
        guard sessionStatus == noErr, let created else { throw DecodeError.session }
        session = created
        formatDescription = format
    }

    /// Decodes one length-prefixed sample and returns a ready-to-display
    /// `CMSampleBuffer` wrapping the decoded `CVPixelBuffer`. Nothing is ever
    /// memcpy'd onto the CPU: the pixel buffer stays GPU/IOSurface-backed all
    /// the way into AVSampleBufferDisplayLayer.
    private func decodeSample(_ sample: Data, session: VTDecompressionSession,
                              formatDescription: CMVideoFormatDescription,
                              presentationTime: CMTime) throws -> CMSampleBuffer {
        var blockBuffer: CMBlockBuffer?
        let blockStatus = sample.withUnsafeBytes { raw -> OSStatus in
            var block: CMBlockBuffer?
            let createStatus = CMBlockBufferCreateWithMemoryBlock(
                allocator: kCFAllocatorDefault, memoryBlock: nil,
                blockLength: sample.count, blockAllocator: kCFAllocatorDefault,
                customBlockSource: nil, offsetToData: 0, dataLength: sample.count,
                flags: 0, blockBufferOut: &block)
            guard createStatus == noErr, let block, let base = raw.baseAddress else {
                return createStatus == noErr ? OSStatus(-1) : createStatus
            }
            let copyStatus = CMBlockBufferReplaceDataBytes(
                with: base, blockBuffer: block,
                offsetIntoDestination: 0, dataLength: sample.count)
            blockBuffer = block
            return copyStatus
        }
        guard blockStatus == noErr, let blockBuffer else { throw DecodeError.sampleBuffer }

        var sampleBuffer: CMSampleBuffer?
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: presentationTime,
                                        decodeTimeStamp: .invalid)
        var sampleSize = sample.count
        let sampleStatus = CMSampleBufferCreateReady(
            allocator: kCFAllocatorDefault, dataBuffer: blockBuffer,
            formatDescription: formatDescription, sampleCount: 1,
            sampleTimingEntryCount: 1, sampleTimingArray: &timing,
            sampleSizeEntryCount: 1, sampleSizeArray: &sampleSize,
            sampleBufferOut: &sampleBuffer)
        guard sampleStatus == noErr, let sampleBuffer else { throw DecodeError.sampleBuffer }

        let box = OutputBox()
        var infoFlags = VTDecodeInfoFlags()
        let decodeStatus = VTDecompressionSessionDecodeFrame(
            session, sampleBuffer: sampleBuffer, flags: [], infoFlagsOut: &infoFlags
        ) { status, _, imageBuffer, _, _, _ in
            // The handler's positional extras differ across SDKs; the frame's
            // PTS is already known from the packet, so reuse it.
            box.store(status: status, buffer: imageBuffer)
        }
        guard decodeStatus == noErr else { throw DecodeError.decode }
        let (status, buffer) = box.take()
        guard status == noErr, let buffer else { throw DecodeError.decode }
        return try Self.makeDisplayableSampleBuffer(from: buffer, presentationTime: presentationTime)
    }

    /// Wraps the decoded pixel buffer in a fresh sample buffer marked
    /// `DisplayImmediately`, so AVSampleBufferDisplayLayer never waits on a
    /// timebase that only starts after the first frame.
    private static func makeDisplayableSampleBuffer(from pixelBuffer: CVPixelBuffer,
                                                    presentationTime: CMTime) throws -> CMSampleBuffer {
        var format: CMVideoFormatDescription?
        let formatStatus = CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: kCFAllocatorDefault, imageBuffer: pixelBuffer, formatDescriptionOut: &format)
        guard formatStatus == noErr, let format else { throw DecodeError.conversion }

        var timing = CMSampleTimingInfo(duration: .invalid,
                                        presentationTimeStamp: presentationTime,
                                        decodeTimeStamp: .invalid)
        var output: CMSampleBuffer?
        let createStatus = CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault, imageBuffer: pixelBuffer,
            formatDescription: format, sampleTiming: &timing, sampleBufferOut: &output)
        guard createStatus == noErr, let output else { throw DecodeError.conversion }

        if let attachments = CMSampleBufferGetSampleAttachmentsArray(output, createIfNecessary: true) as? [Any],
           let first = attachments.first {
            let dictionary = unsafeBitCast(first as AnyObject, to: NSMutableDictionary.self)
            dictionary[kCMSampleAttachmentKey_DisplayImmediately as NSString] = true
        }
        return output
    }

    /// One-shot snapshot path for viewfinder crops and sharing. This CPU copy
    /// runs only when the user explicitly captures a frame; the live stream
    /// never pays for it.
    static func cgImage(from pixelBuffer: CVPixelBuffer) -> CGImage? {
        guard CVPixelBufferGetPixelFormatType(pixelBuffer) == kCVPixelFormatType_32BGRA else {
            return nil
        }
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { return nil }

        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let sourceStride = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let destinationStride = width * 4
        guard width > 0, height > 0, sourceStride >= destinationStride,
              let context = CGContext(
                data: nil, width: width, height: height,
                bitsPerComponent: 8, bytesPerRow: destinationStride,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue
                    | CGBitmapInfo.byteOrder32Little.rawValue),
              let destination = context.data else {
            return nil
        }
        if sourceStride == destinationStride {
            memcpy(destination, base, destinationStride * height)
        } else {
            for row in 0..<height {
                memcpy(destination.advanced(by: row * destinationStride),
                       base.advanced(by: row * sourceStride), destinationStride)
            }
        }
        return context.makeImage()
    }

    private func invalidateSession() {
        if let session { VTDecompressionSessionInvalidate(session) }
        session = nil
        formatDescription = nil
    }
}
