import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation

/// One rendered desktop frame crossing worker -> socket -> canvas. Video
/// frames carry the decoded pixel buffer inside a `CMSampleBuffer` so the
/// canvas can enqueue it straight into AVSampleBufferDisplayLayer with zero
/// CPU memcpy; JPEG tiles still composite into a plain `CGImage`.
nonisolated enum DesktopRenderedFrame: @unchecked Sendable {
    case sampleBuffer(CMSampleBuffer, size: CGSize)
    case image(CGImage)

    var size: CGSize {
        switch self {
        case .sampleBuffer(_, let size): return size
        case .image(let image): return CGSize(width: image.width, height: image.height)
        }
    }

    /// The composited bitmap for JPEG frames; nil while video is streaming.
    var cgImage: CGImage? {
        if case .image(let image) = self { return image }
        return nil
    }

    var isVideo: Bool {
        if case .sampleBuffer = self { return true }
        return false
    }

    /// One-shot CPU copy for screenshots/crops. Never on the live render path.
    func snapshotCGImage() -> CGImage? {
        switch self {
        case .image(let image): return image
        case .sampleBuffer(let buffer, _):
            guard let pixelBuffer = CMSampleBufferGetImageBuffer(buffer) else { return nil }
            return DesktopH264Decoder.cgImage(from: pixelBuffer)
        }
    }
}

/// Per-window receive statistics feeding the 500 ms closed-loop ABR report.
/// Lives behind a lock so the socket's timer can read and reset it without
/// hopping onto the worker actor for every packet.
nonisolated final class DesktopReceiveStatsBox: @unchecked Sendable {
    struct Snapshot: Equatable, Sendable {
        var ackedSeq: UInt64 = 0
        var receivedFrames: UInt64 = 0
        var lostFrames: UInt64 = 0
        /// RFC3550-style interarrival jitter estimate in milliseconds.
        var jitterMs: Double = 0
        var rttMs: Int = 0
        /// Delay-driven ABR inputs (RV-005); nil until the first `ts` sample.
        var queueMs: Int?
        var trendMs: Int?
        /// LTR tokens decoded since the last report, pending acknowledgement.
        var ltrAcks: [UInt64] = []
    }

    private let lock = NSLock()
    private var ackedSeq: UInt64 = 0
    private var received: UInt64 = 0
    private var lost: UInt64 = 0
    private var jitterMs: Double = 0
    private var lastSeq: UInt64?
    private var lastArrivalMs: Double?

    /// Pure accounting for one arrived video/JPEG frame; called on the worker.
    func recordArrival(seq: UInt64, atMs now: Double) {
        lock.lock()
        defer { lock.unlock() }
        if let previous = lastSeq, seq > previous + 1, previous != UInt64.max {
            lost += seq - previous - 1
        }
        if seq != 0 || lastSeq == nil { lastSeq = seq }
        if seq > ackedSeq || ackedSeq == 0 { ackedSeq = seq }
        received += 1
        if let before = lastArrivalMs {
            let interval = now - before
            if let previousInterval = pendingInterval {
                let deviation = abs(interval - previousInterval)
                jitterMs += (deviation - jitterMs) / 16
            }
            pendingInterval = interval
        }
        lastArrivalMs = now
    }

    /// Marks a frame fully processed (decoded or composited); ackedSeq follows it.
    func recordCompletion(seq: UInt64) {
        lock.lock()
        defer { lock.unlock() }
        if seq > ackedSeq || ackedSeq == 0 { ackedSeq = seq }
    }

    private var pendingInterval: Double?
    /// Tokens of decoded LTR frames not yet reported to the host.
    private var pendingLTRAcks: [UInt64] = []

    /// A decoded frame carrying an `ltr` token: remember it for the next stats
    /// report so the host knows this phone holds that reference.
    func recordLTRAck(_ token: UInt64) {
        lock.lock()
        defer { lock.unlock() }
        if !pendingLTRAcks.contains(token) { pendingLTRAcks.append(token) }
    }

    /// Drops tokens the host can no longer use (stream restart, display switch,
    /// reconfigure): the host must not refresh against a reference this phone
    /// has already discarded (RV-010).
    func clearLTRAcks() {
        lock.lock()
        defer { lock.unlock() }
        pendingLTRAcks.removeAll()
    }

    /// Returns the window counters and zeroes received/lost for the next window.
    func takeWindow(rttMs: Int) -> Snapshot {
        lock.lock()
        defer { lock.unlock() }
        let snapshot = Snapshot(ackedSeq: ackedSeq, receivedFrames: received,
                                lostFrames: lost, jitterMs: jitterMs, rttMs: rttMs,
                                ltrAcks: pendingLTRAcks)
        received = 0
        lost = 0
        pendingLTRAcks.removeAll()
        return snapshot
    }

    /// Wire JSON for the `{"type":"stats",...}` ABR report. The new fields
    /// only appear for a host that advertised them in `meta.features`;
    /// everything else stays byte-for-byte the legacy report (old hosts reject
    /// unknown keys).
    static func payload(_ snapshot: Snapshot, features: Set<DesktopStreamFeature> = []) -> [String: Any] {
        var payload: [String: Any] = [
            "type": "stats",
            "ackedSeq": snapshot.ackedSeq,
            "lostFrames": snapshot.lostFrames,
            "receivedFrames": snapshot.receivedFrames,
            "jitterMs": Int(snapshot.jitterMs.rounded()),
            "rttMs": snapshot.rttMs,
        ]
        if features.contains(.ltr), !snapshot.ltrAcks.isEmpty {
            payload["ltrAcks"] = snapshot.ltrAcks
        }
        if features.contains(.delayAbr), let queueMs = snapshot.queueMs, let trendMs = snapshot.trendMs {
            payload["queueMs"] = queueMs
            payload["trendMs"] = trendMs
        }
        return payload
    }
}

/// One serial compositor and one pending *raw* packet, not an unbounded Task per
/// frame. Replacing a delta may break ancestry: the compositor then requests a
/// keyframe instead of ever drawing an incomplete desktop. A keyframe replaces
/// any pending work and establishes a new sequence baseline.
actor DesktopFrameWorker {
    nonisolated struct Job: Sendable {
        let data: Data
        let generation: Int
    }

    nonisolated struct Update: Sendable {
        let generation: Int
        let display: String
        let sequence: UInt64?
        let frame: DesktopRenderedFrame?
        let needsKeyframe: Bool
        /// Codec that exhausted its three-strike budget; the socket drops down
        /// one tier (hevc -> h264 -> jpeg) and restarts the stream.
        let fallbackFromCodec: DesktopCodec?
        /// LTR repair request while the stream is broken (already rate limited).
        let recovery: DesktopRecoveryBackoff.Request?
        /// `ltr` token of the decoded frame, to be acknowledged in `stats`.
        let ltrToken: UInt64?

        init(generation: Int, display: String, sequence: UInt64?, frame: DesktopRenderedFrame?,
             needsKeyframe: Bool, fallbackFromCodec: DesktopCodec? = nil,
             recovery: DesktopRecoveryBackoff.Request? = nil, ltrToken: UInt64? = nil) {
            self.generation = generation
            self.display = display
            self.sequence = sequence
            self.frame = frame
            self.needsKeyframe = needsKeyframe
            self.fallbackFromCodec = fallbackFromCodec
            self.recovery = recovery
            self.ltrToken = ltrToken
        }
    }

    // Only admission metadata crosses executors. The actor is its sole writer;
    // synchronous raw enqueue checks it *before* an awaited meta can open the
    // fence. Otherwise a pre-meta packet could be buffered and decoded too late.
    private nonisolated final class Admission: @unchecked Sendable {
        private let lock = NSLock()
        private var generation = 0
        private var ready = false
        private var visible = true

        func set(generation: Int, ready: Bool) {
            lock.lock()
            defer { lock.unlock() }
            self.generation = generation
            self.ready = ready
        }

        /// RV-004: a hidden tab admits nothing, so no packet is decoded, JPEG
        /// composited or published while the owner is not showing this stream.
        /// Generation and readiness are untouched: the transport and the host's
        /// sequence numbers keep running behind the gate.
        func setVisible(_ visible: Bool) {
            lock.lock()
            defer { lock.unlock() }
            self.visible = visible
        }

        var isVisible: Bool {
            lock.lock()
            defer { lock.unlock() }
            return visible
        }

        func accepts(_ generation: Int) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return ready && visible && self.generation == generation
        }
    }

    private nonisolated let admission = Admission()
    private let packets: AsyncStream<Job>
    private nonisolated let continuation: AsyncStream<Job>.Continuation
    private let compositor: DesktopFrameCompositor
    private var decoders: [DesktopCodec: DesktopH264Decoder] = [:]
    /// Whether the host advertised `ltr`; latched here so a decoder created
    /// after the meta still gets it. Written off-actor, so locked.
    private nonisolated let recoveryFlag = Flag()
    private nonisolated final class Flag: @unchecked Sendable {
        private let lock = NSLock()
        private var value = false
        func set(_ value: Bool) { lock.withLock { self.value = value } }
        func get() -> Bool { lock.withLock { value } }
    }
    private nonisolated let stats = DesktopReceiveStatsBox()
    /// Queueing-delay estimator fed at transport receive (RV-005), never from
    /// this actor: `bufferingNewest(1)` would drop the slowest frames first and
    /// bias the estimate low exactly when the controller should react.
    nonisolated let delayEstimator = DesktopDelayEstimatorBox()
    private var generation = 0
    private var selectedDisplay: String?
    private var displayFence = DesktopDisplayFence()
    private var forceJPEG = false
    /// Codecs that already fell back during this stream; their late packets are
    /// dropped silently instead of re-publishing the fallback every frame.
    private var fallbackSent: Set<DesktopCodec> = []
    private var running = false

    init(imageByteBudget: Int = 96 * 1024 * 1024) {
        (packets, continuation) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        compositor = DesktopFrameCompositor(imageByteBudget: imageByteBudget)
    }

    private func decoder(for codec: DesktopCodec) -> DesktopH264Decoder {
        if let existing = decoders[codec] { return existing }
        let created = DesktopH264Decoder(codec: codec)
        created.recoveryAllowed = recoveryFlag.get()
        decoders[codec] = created
        return created
    }

    /// Receive-stats access for the socket's 500 ms ABR timer.
    nonisolated func takeStatsWindow(rttMs: Int, nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000) -> DesktopReceiveStatsBox.Snapshot {
        var snapshot = stats.takeWindow(rttMs: rttMs)
        if let delay = delayEstimator.snapshot(nowMs: nowMs) {
            snapshot.queueMs = delay.queueMs
            snapshot.trendMs = delay.trendMs
        }
        return snapshot
    }

    /// Transport receive sites feed the delay estimator here, off the worker's
    /// queue. Frames without a host `ts` (JPEG, old hosts) are ignored.
    nonisolated func recordArrival(_ data: Data, atMs now: Double) {
        delayEstimator.record(ts: DesktopH264Packet.publishTimestamp(of: data), arrivalMs: now)
    }

    /// Drops LTR tokens the host can no longer use (RV-010).
    nonisolated func clearLTRAcks() { stats.clearLTRAcks() }

    /// Whether the host advertised `ltr`, so a broken stream may ask for a
    /// refresh frame instead of a full IDR. Nonisolated: the socket calls it
    /// synchronously from MainActor; the decoders read it on this actor's next
    /// packet (one per packet, under the lock).
    nonisolated func setRecoveryAllowed(_ allowed: Bool) { recoveryFlag.set(allowed) }

    /// Nonisolated, bounded enqueue only. Decoding, JPEG work and CG snapshots
    /// happen exclusively inside run(), on this actor's executor. A hidden
    /// owner (RV-004) admits nothing: the packet is dropped here, before any
    /// decode, and the host is separately asked to pause via `set_visibility`.
    @discardableResult
    nonisolated func submit(_ data: Data, generation: Int) -> Bool {
        guard admission.accepts(generation) else { return false }
        if case .dropped = continuation.yield(Job(data: data, generation: generation)) { return true }
        return false
    }

    /// Gate frame admission and publication on whether the owner is showing
    /// this stream (RV-003 / RV-004). Never touches the generation, the decoders
    /// or the transport: `setVisible(true)` resumes on the next host frame, and
    /// the host forces a keyframe on its own resume (stream.rs set_paused).
    nonisolated func setVisible(_ visible: Bool) { admission.setVisible(visible) }

    /// Whether the worker currently admits and publishes frames.
    nonisolated var isVisible: Bool { admission.isVisible }

    nonisolated func finish() { continuation.finish() }

    /// Tokens also change on display selection and transport invalidation, so a
    /// queued old packet cannot seed a new stream even when sequence numbers reset.
    func configure(generation: Int, display: String?, newStream: Bool) -> CGImage? {
        guard generation >= self.generation else { return nil }
        let previousDisplay = selectedDisplay
        self.generation = generation
        admission.set(generation: generation, ready: false)
        selectedDisplay = display
        if newStream {
            forceJPEG = false
            fallbackSent = []
            for decoder in decoders.values { decoder.reset() }
        } else if display != previousDisplay {
            for decoder in decoders.values { decoder.reset() }
        }
        if newStream || display != previousDisplay {
            // Host `ts` restarts per stream and the long-term references belong
            // to the previous one.
            delayEstimator.reset()
            stats.clearLTRAcks()
        }
        if newStream || display == nil {
            displayFence.reset()
            compositor.beginStream()
        }
        if let display {
            compositor.selectDisplay(display)
            displayFence.request(display)
            return compositor.image(for: display)
        }
        return nil
    }

    func acknowledge(_ display: String, generation: Int) {
        guard generation == self.generation, displayFence.acknowledge(display) else { return }
        // Cached previews remain useful until this stream's first keyframe.
        // Reset sequence ancestry, but do not synchronously decode on MainActor.
        compositor.beginStream()
        // A new meta can also restart sequence numbers; wait for the new key.
        for decoder in decoders.values { decoder.reset() }
        // Every meta restarts the host's `ts` and its LTR tokens (RV-005, RV-010).
        delayEstimator.reset()
        stats.clearLTRAcks()
        admission.set(generation: generation, ready: true)
    }

    func run(publish: @escaping @MainActor @Sendable (Update) -> Void) async {
        guard !running else { return }
        running = true
        defer { running = false }
        for await job in packets {
            guard !Task.isCancelled else { return }
            // Visibility may have flipped while this job was queued: the gate is
            // re-read on the actor so a frame buffered before hide is not decoded.
            guard admission.isVisible else { continue }
            guard job.generation == generation, let display = selectedDisplay else { continue }
            let nowMs = ProcessInfo.processInfo.systemUptime * 1000
            let update: Update
            if let packet = try? DesktopPacket.decode(job.data) {
                stats.recordArrival(seq: packet.seq, atMs: nowMs)
                update = applyJPEG(packet, display: display)
            } else if let packet = try? DesktopH264Packet.decode(job.data) {
                stats.recordArrival(seq: packet.seq, atMs: nowMs)
                update = applyVideo(packet, display: display)
            } else {
                update = Update(generation: generation, display: display, sequence: nil,
                                frame: nil, needsKeyframe: true)
            }
            // This is the only executor hop for a frame. The receiver must also
            // compare the token: selection may change while this hop is queued.
            if let token = update.ltrToken { stats.recordLTRAck(token) }
            await publish(update)
        }
    }

    private func applyJPEG(_ packet: DesktopPacket, display: String) -> Update {
        guard packet.display == display, displayFence.accepts(packet.display) else {
            return updateWithoutFrame(display: display)
        }
        do {
            guard try compositor.apply(packet) else {
                return updateWithoutFrame(display: display)
            }
            stats.recordCompletion(seq: packet.seq)
            let image = compositor.image(for: display)
            return Update(generation: generation, display: display, sequence: packet.seq,
                          frame: image.map { .image($0) }, needsKeyframe: false)
        } catch {
            return Update(generation: generation, display: display, sequence: nil,
                          frame: nil, needsKeyframe: true)
        }
    }

    private func applyVideo(_ packet: DesktopH264Packet, display: String) -> Update {
        // A codec that already fell back drops its late packets silently; the
        // restart is in flight and every further fallback report would restart again.
        guard packet.display == display, displayFence.accepts(packet.display) else {
            return updateWithoutFrame(display: display)
        }
        guard !fallbackSent.contains(packet.codec) else {
            return updateWithoutFrame(display: display)
        }
        if packet.codec == .h264, forceJPEG {
            return updateWithoutFrame(display: display)
        }
        let activeDecoder = decoder(for: packet.codec)
        activeDecoder.recoveryAllowed = recoveryFlag.get()
        let outcome = activeDecoder.decode(packet)
        if let frame = outcome.frame {
            if outcome.sessionRebuilt { stats.clearLTRAcks() }
            stats.recordCompletion(seq: packet.seq)
            return Update(generation: generation, display: display, sequence: packet.seq,
                          frame: frame, needsKeyframe: false, ltrToken: packet.ltr)
        }
        if outcome.fallbackToLowerCodec {
            // Silent negotiation fallback: keep the last canvas visible, reset
            // ancestry (the next stream restarts seq) and ask the socket to
            // renegotiate one codec tier lower.
            activeDecoder.disable()
            fallbackSent.insert(packet.codec)
            if packet.codec == .h264 {
                forceJPEG = true
            }
            compositor.beginStream()
            let preview = compositor.image(for: display)
            return Update(generation: generation, display: display, sequence: nil,
                          frame: preview.map { .image($0) }, needsKeyframe: false,
                          fallbackFromCodec: packet.codec)
        }
        return Update(generation: generation, display: display, sequence: nil,
                      frame: nil, needsKeyframe: outcome.requestKeyframe,
                      recovery: outcome.recovery)
    }

    /// Fenced, stale or repeated frame: nothing to publish to the canvas.
    private func updateWithoutFrame(display: String) -> Update {
        Update(generation: generation, display: display, sequence: nil,
               frame: nil, needsKeyframe: false)
    }
}
