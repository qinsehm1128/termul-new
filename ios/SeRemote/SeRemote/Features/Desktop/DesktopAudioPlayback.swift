import AVFoundation
import Foundation

/// Pure, nonisolated jitter buffer for the T14 Opus stream. The playback
/// engine feeds accepted `0x16` packets in arrival order and asks for the
/// next packet to decode; nothing here touches AVAudioEngine so the policy is
/// unit-testable without an audio session.
///
/// Policy (frozen contract):
/// - Playback starts once `targetStartMs` of audio is buffered (60 ms) and
///   never waits for more than `maxStartMs` (120 ms).
/// - Packets are keyed on `seq` (per epoch). A reordering gap of up to
///   `reorderWindow` packets is held briefly for the missing one; a packet
///   whose `seq` is at or behind the last played one is dropped as late.
/// - A gap that never fills is skipped: the caller plays `silenceFor` ms of
///   short silence in its place (PLC) instead of stalling.
/// - A new epoch clears everything: the old stream's audio is never played.
nonisolated struct DesktopAudioJitterBuffer: Equatable, Sendable {
    nonisolated struct Packet: Equatable, Sendable {
        let seq: UInt32
        let sampleTime: UInt64
        let discontinuity: Bool
        let opus: Data
        /// Monotonic arrival time (ms) on the receiver clock.
        let arrivedAtMs: Double
    }

    nonisolated enum Pull: Equatable, Sendable {
        /// Decode and schedule this packet.
        case packet(Packet)
        /// Play this many milliseconds of silence (gap skip / loss concealment).
        case silence(milliseconds: Int)
        /// Nothing playable yet; the engine keeps waiting.
        case waiting
        /// The buffer is idle (no epoch, or cleared).
        case idle
    }

    /// 20 ms Opus frames at 48 kHz = 960 samples.
    static let frameSamples: Int = 960
    static let sampleRate: Double = 48_000
    static let frameMilliseconds: Double = 20

    static let defaultTargetStartMs: Double = 60
    static let defaultMaxStartMs: Double = 120
    static let defaultReorderWindow: UInt32 = 3

    let targetStartMs: Double
    let maxStartMs: Double
    let reorderWindow: UInt32

    private(set) var epoch: UInt32?
    /// Last sequence handed out to the decoder.
    private(set) var lastPlayedSeq: UInt32?
    /// Arrival time of the first buffered packet of the current epoch.
    private(set) var firstArrivalMs: Double?
    /// Ordered by `seq` (serial comparison against `lastPlayedSeq`).
    private var pending: [Packet] = []
    private(set) var droppedLate = 0
    private(set) var skippedGaps = 0
    private(set) var clearedEpochs = 0

    init(targetStartMs: Double = defaultTargetStartMs,
         maxStartMs: Double = defaultMaxStartMs,
         reorderWindow: UInt32 = defaultReorderWindow) {
        self.targetStartMs = max(0, targetStartMs)
        self.maxStartMs = max(self.targetStartMs, maxStartMs)
        self.reorderWindow = reorderWindow
    }

    var bufferedMilliseconds: Double {
        Double(pending.count) * Self.frameMilliseconds
    }

    var isPlaying: Bool { lastPlayedSeq != nil }

    /// True once the start policy is satisfied for `nowMs`.
    func shouldStart(nowMs: Double) -> Bool {
        guard epoch != nil, let first = firstArrivalMs, !pending.isEmpty else { return false }
        if bufferedMilliseconds >= targetStartMs { return true }
        // Never starve: once maxStartMs elapsed with anything buffered, go.
        return nowMs - first >= maxStartMs
    }

    /// Ingest one datagram. Returns false when the packet was dropped (stale
    /// epoch, late/reordered behind the play head, or malformed).
    @discardableResult
    mutating func push(_ packet: SeDesktopAudioPacket, nowMs: Double) -> Bool {
        if let epoch, packet.epoch != epoch {
            // The host restarted the audio stream: drop the old queue first.
            clear()
            clearedEpochs += 1
        }
        if epoch == nil {
            epoch = packet.epoch
            firstArrivalMs = nowMs
        }
        // Serial ordering with u32 wraparound tolerance.
        if let last = lastPlayedSeq, !Self.isNewer(packet.seq, than: last) {
            droppedLate += 1
            return false
        }
        if pending.contains(where: { $0.seq == packet.seq }) { return false }
        pending.append(Packet(seq: packet.seq, sampleTime: packet.sampleTime,
                              discontinuity: packet.discontinuity, opus: packet.opus,
                              arrivedAtMs: nowMs))
        pending.sort { Self.isNewer($1.seq, than: $0.seq) }
        return true
    }

    /// Next thing to play. The caller must only call this once `shouldStart`
    /// is true; before that it returns `.waiting`.
    mutating func pull(nowMs: Double) -> Pull {
        guard epoch != nil else { return .idle }
        guard shouldStart(nowMs: nowMs) else { return .waiting }
        guard let next = pending.first else {
            // Nothing buffered: the stream is starving. Report a one-frame
            // silence so the engine can keep its timeline; the epoch stays.
            return .silence(milliseconds: Int(Self.frameMilliseconds))
        }
        if let last = lastPlayedSeq {
            let gap = next.seq &- (last &+ 1)
            if gap > 0, gap <= reorderWindow, pending.count == 1, nowMs - next.arrivedAtMs < Self.frameMilliseconds {
                // Hold briefly for the missing packet (reordering).
                return .waiting
            }
            if gap > 0 {
                // Give up on the missing packet(s): skip with silence (PLC).
                skippedGaps += 1
                lastPlayedSeq = last &+ 1
                return .silence(milliseconds: Int(Self.frameMilliseconds))
            }
        }
        pending.removeFirst()
        lastPlayedSeq = next.seq
        return .packet(next)
    }

    /// Drop everything (hide, lock/sleep, background, disconnect, revoke).
    mutating func clear() {
        epoch = nil
        lastPlayedSeq = nil
        firstArrivalMs = nil
        pending.removeAll(keepingCapacity: true)
    }

    static func isNewer(_ candidate: UInt32, than current: UInt32) -> Bool {
        candidate != current && candidate &- current != 0 && (candidate &- current) < UInt32.max / 2
    }
}

// MARK: - Playback engine

/// T14 playback: `0x16` Opus packets → `AVAudioConverter` (Opus 48 kHz stereo,
/// 960-frame) → PCM float → `AVAudioEngine`/`AVAudioPlayerNode`. The session
/// is `.playback`. A renderer loop pulls from `DesktopAudioJitterBuffer`
/// (start 60 ms, cap 120 ms), decodes one packet per pull and schedules it; a
/// gap or loss becomes a short silence buffer so the timeline never stalls.
///
/// Cleared on epoch change, hide, lock/sleep, background, disconnect and
/// revoke — every one of those calls `stop()`, which drops the queue and
/// silences the node. Control never waits on audio: the engine runs on its own
/// actor and the socket only hands packets over.
actor DesktopAudioPlaybackEngine {
    nonisolated enum State: Equatable, Sendable {
        case idle
        case running
        case failed(code: String)
    }

    static let sampleRate: Double = DesktopAudioJitterBuffer.sampleRate
    static let frameSamples: AVAudioFrameCount = AVAudioFrameCount(DesktopAudioJitterBuffer.frameSamples)
    static let channels: UInt32 = 2

    private var buffer = DesktopAudioJitterBuffer()
    private let queue = DispatchQueue(label: "se.desktop.audio", qos: .userInteractive)
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private var converter: AVAudioConverter?
    private var opusFormat: AVAudioFormat?
    private var pcmFormat: AVAudioFormat?
    private var epoch: UInt32?
    private(set) var state: State = .idle
    private var pullTimer: DispatchSourceTimer?
    private let frameIntervalNs: UInt64 = 20_000_000

    init() {
        // Formats are created once; the converter is rebuilt per epoch so a
        // host restart never decodes against a stale packet history.
        var opusDesc = AudioStreamBasicDescription(
            mSampleRate: Self.sampleRate, mFormatID: kAudioFormatOpus, mFormatFlags: 0,
            mBytesPerPacket: 0, mFramesPerPacket: UInt32(Self.frameSamples), mBytesPerFrame: 0,
            mChannelsPerFrame: Self.channels, mBitsPerChannel: 0, mReserved: 0)
        opusFormat = AVAudioFormat(streamDescription: &opusDesc)
        pcmFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.sampleRate,
                                  channels: Self.channels, interleaved: false)
    }

    func setEpoch(_ newEpoch: UInt32?) async {
        if newEpoch != epoch {
            epoch = newEpoch
            var jitter = buffer
            jitter.clear()
            buffer = jitter
            resetConverter()
        }
        guard let newEpoch else {
            await stop()
            return
        }
        await startIfNeeded()
    }

    /// Feeds one datagram from the transport queue. Epoch filtering happens on
    /// the socket (only packets for the current epoch arrive here).
    nonisolated func ingest(_ packet: SeDesktopAudioPacket, nowMs: Double) {
        Task { await self.push(packet, nowMs: nowMs) }
    }

    private func push(_ packet: SeDesktopAudioPacket, nowMs: Double) {
        var jitter = buffer
        jitter.push(packet, nowMs: nowMs)
        buffer = jitter
    }

    func stop() async {
        var jitter = buffer
        jitter.clear()
        buffer = jitter
        await stopEngine()
    }

    // MARK: Engine

    private func startIfNeeded() async {
        guard epoch != nil, engine == nil else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)
            let engine = AVAudioEngine()
            let player = AVAudioPlayerNode()
            guard let pcmFormat else { throw DesktopAudioPlaybackError.formatUnavailable }
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: pcmFormat)
            engine.prepare()
            try engine.start()
            player.play()
            self.engine = engine
            self.player = player
            state = .running
            startPullLoop()
        } catch {
            state = .failed(code: "AUDIO_SESSION_DENIED")
        }
    }

    private func stopEngine() async {
        pullTimer?.cancel()
        pullTimer = nil
        player?.stop()
        player = nil
        engine?.stop()
        engine = nil
        state = .idle
    }

    /// One pull per 20 ms frame. Decoding happens on the engine's queue so the
    /// actor is never blocked by AVAudioConverter.
    private func startPullLoop() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(20))
        timer.setEventHandler { [weak self] in
            Task { await self?.pullOnce() }
        }
        timer.resume()
        pullTimer = timer
    }

    private func pullOnce() async {
        guard let player, engine != nil else { return }
        let nowMs = DesktopSocket.nowMs()
        switch buffer.pull(nowMs: nowMs) {
        case .packet(let packet):
            if let pcm = decode(packet) {
                player.scheduleBuffer(pcm, at: nil, options: []) {
                    // Played; nothing to ack on the wire (datagrams are unacked).
                }
                if !player.isPlaying { player.play() }
            } else {
                scheduleSilence(player)
            }
        case .silence(let milliseconds):
            scheduleSilence(player, milliseconds: milliseconds)
        case .waiting, .idle:
            break
        }
    }

    private func scheduleSilence(_ player: AVAudioPlayerNode, milliseconds: Int = Int(DesktopAudioJitterBuffer.frameMilliseconds)) {
        guard let pcmFormat else { return }
        let frames = AVAudioFrameCount((Double(milliseconds) / 1000 * Self.sampleRate).rounded())
        guard frames > 0, let silence = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frames) else { return }
        silence.frameLength = frames
        // AVAudioPCMBuffer zero-initialises its buffers; explicit clear for clarity.
        if let data = silence.floatChannelData {
            for channel in 0..<Int(Self.channels) {
                for i in 0..<Int(frames) { data[channel][i] = 0 }
            }
        }
        player.scheduleBuffer(silence, at: nil, options: [])
        if !player.isPlaying { player.play() }
    }

    private func resetConverter() {
        converter = nil
    }

    private func decode(_ packet: DesktopAudioJitterBuffer.Packet) -> AVAudioPCMBuffer? {
        guard let opusFormat, let pcmFormat else { return nil }
        if converter == nil {
            guard let made = AVAudioConverter(from: opusFormat, to: pcmFormat) else { return nil }
            converter = made
        }
        guard let converter else { return nil }
        let compressed = AVAudioCompressedBuffer(format: opusFormat, packetCapacity: 1,
                                                maximumPacketSize: max(1, packet.opus.count))
        packet.opus.withUnsafeBytes { raw in
            if let base = raw.baseAddress {
                compressed.data.copyMemory(from: base, byteCount: packet.opus.count)
            }
        }
        compressed.byteLength = UInt32(packet.opus.count)
        compressed.packetCount = 1
        compressed.packetDescriptions?.pointee = AudioStreamPacketDescription(
            mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: UInt32(packet.opus.count))
        guard let out = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: Self.frameSamples) else { return nil }
        var given = false
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, outStatus in
            if given { outStatus.pointee = .noDataNow; return nil }
            given = true
            outStatus.pointee = .haveData
            return compressed
        }
        if status == .error { return nil }
        return out.frameLength > 0 ? out : nil
    }
}

nonisolated enum DesktopAudioPlaybackError: Error, Equatable {
    case formatUnavailable
}

/// Lock-guarded sink for `0x16` packets: the main actor installs the handler,
/// the transport queue invokes it. Setting `nil` detaches (hide, revoke).
nonisolated final class DesktopAudioPacketRelay: @unchecked Sendable {
    private let lock = NSLock()
    private var handler: (@Sendable (SeDesktopAudioPacket) -> Void)?

    func set(_ newHandler: (@Sendable (SeDesktopAudioPacket) -> Void)?) {
        lock.withLock { handler = newHandler }
    }

    func send(_ packet: SeDesktopAudioPacket) {
        let current = lock.withLock { handler }
        current?(packet)
    }
}
