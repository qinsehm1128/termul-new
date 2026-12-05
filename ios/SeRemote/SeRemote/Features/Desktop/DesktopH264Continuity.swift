import Foundation

/// Continuity decision for one video packet, extracted from the decoder so it
/// can be unit-tested without a VideoToolbox session (RV-009).
///
/// The decoder's session must exist for anything but a keyframe: after
/// `reset()` there is no DPB to reference, so a recovery frame cannot help.
nonisolated enum DesktopH264Continuity {
    nonisolated enum Step: Equatable {
        /// Decode normally (keyframe, in-order delta, or an accepted recovery).
        case decode
        /// The stream broke and the host advertised LTR: ask for a refresh
        /// frame instead of a full IDR. `fromSeq` is the first missing frame.
        case recover(fromSeq: UInt64)
        /// No LTR available (old host, or a previous recovery failed): ask
        /// for a full keyframe, rate limited by the decoder.
        case keyframe
        /// A late or repeated recovery frame: ignore it without touching the
        /// decoder's sequence (RV-102).
        case drop
    }

    /// - Parameters:
    ///   - hasSession: a live `VTDecompressionSession` exists (a keyframe was
    ///     decoded since the last reset).
    ///   - lastSequence: sequence of the last decoded frame.
    ///   - recoveryAllowed: the host's `meta.features` contains `ltr`.
    ///   - recoveryFailed: the previous recovery frame failed to decode, so
    ///     this gap must escalate to a keyframe (RV-003).
    nonisolated static func decide(isKey: Bool, recovery: Bool, seq: UInt64,
                                   hasSession: Bool, lastSequence: UInt64?,
                                   recoveryAllowed: Bool, recoveryFailed: Bool) -> Step {
        if isKey { return .decode }
        // RV-002: the refresh frame re-anchors the stream by itself, so it is
        // accepted across a gap even while waiting for a keyframe. Without a
        // session there is no DPB to reference, so it cannot help yet.
        if recovery, hasSession {
            if let lastSequence, lastSequence != UInt64.max, seq <= lastSequence { return .drop }
            return .decode
        }
        let inOrder = hasSession
            && lastSequence.map { $0 != UInt64.max && seq == $0 + 1 } == true
        if inOrder { return .decode }
        // RV-003: a refresh that failed to decode means this phone never had
        // the long-term reference. Ask for an IDR instead of a second refresh
        // against the same missing reference.
        // RV-101: without a session there is no DPB to refresh, so only an
        // IDR can repair the stream.
        guard hasSession, recoveryAllowed, !recoveryFailed,
              let lastSequence, lastSequence != UInt64.max, seq > lastSequence + 1 else {
            return .keyframe
        }
        return .recover(fromSeq: lastSequence + 1)
    }
}

/// Rate limit shared by `recover` and `keyframe` while the stream is broken.
/// One request per interval; a `recover` that is not answered within the same
/// interval escalates to `keyframe` on the next call.
nonisolated struct DesktopRecoveryBackoff {
    nonisolated static let interval: TimeInterval = DesktopH264Decoder.keyframeRetryInterval

    nonisolated enum Request: Equatable {
        case recover(fromSeq: UInt64)
        case keyframe
    }

    private(set) var lastRequestAt: TimeInterval?
    private(set) var pendingRecovery: (fromSeq: UInt64, at: TimeInterval)?

    /// Returns the request to send now, or nil when still inside the interval.
    mutating func request(_ step: DesktopH264Continuity.Step, now: TimeInterval) -> Request? {
        if let lastRequestAt, now - lastRequestAt < Self.interval {
            // Still waiting on the previous request: nothing new to send.
            return nil
        }
        switch step {
        case .recover(let fromSeq):
            lastRequestAt = now
            pendingRecovery = (fromSeq, now)
            return .recover(fromSeq: fromSeq)
        case .keyframe:
            lastRequestAt = now
            pendingRecovery = nil
            return .keyframe
        case .decode, .drop:
            return nil
        }
    }

    /// Whether an earlier `recover` went unanswered long enough that the next
    /// gap must escalate to a keyframe.
    func recoveryExpired(now: TimeInterval) -> Bool {
        guard let pendingRecovery else { return false }
        return now - pendingRecovery.at >= Self.interval
    }

    /// A recovery frame decoded: the stream is whole again.
    mutating func clear() {
        lastRequestAt = nil
        pendingRecovery = nil
    }
}

/// Queueing-delay estimator fed at transport receive (RV-005), never through
/// the frame worker's coalescing queue. The host's clock offset is unknown
/// but constant within a stream, so `owd = arrival - ts` minus the minimum
/// over the last 10 s cancels it. Both clocks tick true seconds.
nonisolated struct DesktopDelayEstimator: Sendable {
    nonisolated static let ewmaWeight = 0.3
    nonisolated static let minWindowMs: Double = 10_000
    nonisolated static let regressionWindow = 20
    /// WebRTC trendline: slope over the window, times gain, in ms per window.
    nonisolated static let trendGain = 4.0
    /// If no frame has arrived for this long, the stream is idle and the queue
    /// has drained: report 0 ms rather than freezing ABR on a stale spike.
    nonisolated static let idleDecayMs: Double = 1_500
    /// An `owd` this far below the running minimum means the host clock
    /// restarted (new stream without a reset): start over instead of letting
    /// a poisoned minimum hide queueing for 10 s.
    nonisolated static let clockRestartMs: Double = 50

    nonisolated struct Sample: Sendable {
        let arrivalMs: Double
        /// Raw one-way delay; the 10 s minimum is taken over these.
        let owdMs: Double
        /// EWMA-smoothed one-way delay at this arrival; the regression's y.
        let smoothedOwdMs: Double
    }

    private(set) var samples: [Sample] = []
    private var smoothedQueueMs: Double = 0
    private(set) var lastTrendMs: Double = 0

    /// EWMA(0.3) of `owd - min(owd over the last 10 s)`, >= 0.
    var queueMs: Int { Int(max(0, smoothedQueueMs).rounded()) }
    /// Linear-regression slope of smoothed `owd` against arrival time over
    /// the last 20 samples, times 20 x 4. Needs two distinct arrival times;
    /// holds the previous value otherwise.
    var trendMs: Int { Int(lastTrendMs.rounded()) }

    mutating func reset() {
        samples = []
        smoothedQueueMs = 0
        lastTrendMs = 0
    }

    /// Feeds one video frame carrying a host `ts`. JPEG frames have none and
    /// never reach this method.
    mutating func feed(owdMs: Double, arrivalMs: Double) {
        if let minimum = samples.map(\.owdMs).min(), owdMs < minimum - Self.clockRestartMs {
            reset()
        }
        while let first = samples.first, arrivalMs - first.arrivalMs > Self.minWindowMs {
            samples.removeFirst()
        }
        // Baseline over the window, not a running minimum: it must be able to
        // rise again after a queue drains, or queueing afterwards is hidden.
        let minimum = samples.map(\.owdMs).min() ?? owdMs
        let queue = owdMs - min(minimum, owdMs)
        smoothedQueueMs = samples.isEmpty
            ? queue
            : smoothedQueueMs + Self.ewmaWeight * (queue - smoothedQueueMs)
        samples.append(Sample(arrivalMs: arrivalMs, owdMs: owdMs,
                              smoothedOwdMs: min(minimum, owdMs) + smoothedQueueMs))
        updateTrend()
    }

    private mutating func updateTrend() {
        let window = samples.suffix(Self.regressionWindow)
        guard window.count >= 2,
              let first = window.first, let last = window.last,
              last.arrivalMs - first.arrivalMs > 0 else { return }
        let count = Double(window.count)
        let meanX = window.reduce(0) { $0 + $1.arrivalMs } / count
        let meanY = window.reduce(0) { $0 + $1.smoothedOwdMs } / count
        var numerator = 0.0
        var denominator = 0.0
        for sample in window {
            let dx = sample.arrivalMs - meanX
            numerator += dx * (sample.smoothedOwdMs - meanY)
            denominator += dx * dx
        }
        guard denominator > 0 else { return }
        let slope = numerator / denominator
        lastTrendMs = slope * Double(Self.regressionWindow) * Self.trendGain
    }
}

/// Locked home for the estimator. The three transport receive sites run off
/// the main actor; the socket's 500 ms stats timer reads it from the main
/// actor, so neither may hop onto the other.
nonisolated final class DesktopDelayEstimatorBox: @unchecked Sendable {
    private let lock = NSLock()
    private var estimator = DesktopDelayEstimator()

    /// Samples one frame's arrival. Does nothing for frames without `ts`.
    func record(ts: UInt64?, arrivalMs: Double) {
        guard let ts else { return }
        lock.lock()
        defer { lock.unlock() }
        estimator.feed(owdMs: arrivalMs - Double(ts), arrivalMs: arrivalMs)
    }

    func reset() {
        lock.lock()
        defer { lock.unlock() }
        estimator.reset()
    }

    /// Current `queueMs` / `trendMs`, or nil before the first sample.
    func snapshot() -> (queueMs: Int, trendMs: Int)? {
        lock.lock()
        defer { lock.unlock() }
        guard !estimator.samples.isEmpty else { return nil }
        return (estimator.queueMs, estimator.trendMs)
    }

    /// Current `queueMs` / `trendMs` evaluated at `nowMs`. When no frame has
    /// arrived for `idleDecayMs`, the pipe has drained during idle, so return
    /// `(0, 0)` instead of holding a stale spike that pins ABR at 500 kbps.
    func snapshot(nowMs: Double) -> (queueMs: Int, trendMs: Int)? {
        lock.lock()
        defer { lock.unlock() }
        guard let newest = estimator.samples.last else { return nil }
        if nowMs > newest.arrivalMs && nowMs - newest.arrivalMs > DesktopDelayEstimator.idleDecayMs {
            return (0, 0)
        }
        return (estimator.queueMs, estimator.trendMs)
    }
}
