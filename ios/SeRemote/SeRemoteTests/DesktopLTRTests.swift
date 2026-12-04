import Foundation
import Testing
@testable import SeRemote

/// Pure-logic coverage for LTR repair and the delay estimator (RV-009): the
/// continuity decision and the estimator are plain types, so none of these
/// need a live VideoToolbox session.
@Suite("Desktop LTR continuity and delay estimator")
struct DesktopLTRTests {
    private func step(isKey: Bool = false, recovery: Bool = false, seq: UInt64,
                      hasSession: Bool = true, lastSequence: UInt64?,
                      recoveryAllowed: Bool = true, recoveryFailed: Bool = false) -> DesktopH264Continuity.Step {
        DesktopH264Continuity.decide(isKey: isKey, recovery: recovery, seq: seq,
                                     hasSession: hasSession, lastSequence: lastSequence,
                                     recoveryAllowed: recoveryAllowed, recoveryFailed: recoveryFailed)
    }

    // MARK: Continuity decision

    @Test func inOrderDeltaAndKeyframeDecode() {
        #expect(step(isKey: true, seq: 5, hasSession: false, lastSequence: nil) == .decode)
        #expect(step(seq: 11, lastSequence: 10) == .decode)
    }

    /// RV-002: the recovery frame arrives *after* the gap was reported, so the
    /// decoder is already waiting for a keyframe by then. It must still be
    /// accepted, across the gap, whenever a session exists.
    @Test func recoveryFrameIsAcceptedAcrossAGapWhileWaitingForAKeyframe() {
        #expect(step(recovery: true, seq: 20, lastSequence: 12) == .decode)
        // No session (reset by a display switch): nothing to reference yet.
        #expect(step(recovery: true, seq: 20, hasSession: false, lastSequence: nil) == .keyframe)
    }

    @Test func gapWithoutLTRAsksForAKeyframe() {
        #expect(step(seq: 20, lastSequence: 12, recoveryAllowed: false) == .keyframe)
        // Before the first keyframe there is no "previous" to recover from.
        #expect(step(seq: 3, hasSession: false, lastSequence: nil) == .keyframe)
    }

    @Test func gapWithLTRAsksToRecoverFromTheFirstMissingFrame() {
        #expect(step(seq: 20, lastSequence: 12) == .recover(fromSeq: 13))
    }

    /// RV-003: once a recovery frame failed to decode, this phone never held
    /// the long-term reference; the next gap must escalate to a keyframe.
    @Test func failedRecoveryEscalatesTheNextGapToAKeyframe() {
        #expect(step(seq: 30, lastSequence: 12, recoveryFailed: true) == .keyframe)
    }

    @Test func noSessionNeverAsksForRecovery() {
        // RV-101: after a decode failure dropped the session only an IDR helps.
        #expect(step(seq: 14, hasSession: false, lastSequence: 12) == .keyframe)
    }

    @Test func staleOrRepeatedRecoveryFrameIsDropped() {
        // RV-102: a late refresh must not rewind the decoded sequence.
        #expect(step(recovery: true, seq: 20, lastSequence: 25) == .drop)
        #expect(step(recovery: true, seq: 25, lastSequence: 25) == .drop)
        #expect(step(recovery: true, seq: 26, lastSequence: 25) == .decode)
    }

    @Test func staleOrRepeatedFramesStillAskForRepairNotRecoveryBackwards() {
        // A late retransmission must not request a recovery *before* the
        // frames this phone already decoded.
        #expect(step(seq: 10, lastSequence: 12) == .keyframe)
        #expect(step(seq: 12, lastSequence: 12) == .keyframe)
    }

    // MARK: Request rate limit and escalation

    @Test func recoveryRequestsAreRateLimitedAndEscalateWhenUnanswered() {
        var backoff = DesktopRecoveryBackoff()
        #expect(backoff.request(.recover(fromSeq: 13), now: 100) == .recover(fromSeq: 13))
        // Inside the 1.5 s interval nothing is sent, even for a new gap.
        #expect(backoff.request(.recover(fromSeq: 40), now: 101) == nil)
        // Still unanswered after the interval: the next gap escalates.
        #expect(backoff.recoveryExpired(now: 101.6))
        #expect(backoff.request(.keyframe, now: 101.6) == .keyframe)
        // A keyframe request clears the pending recovery.
        #expect(!backoff.recoveryExpired(now: 103))
    }

    @Test func answeredRecoveryStopsEscalation() {
        var backoff = DesktopRecoveryBackoff()
        _ = backoff.request(.recover(fromSeq: 13), now: 100)
        backoff.clear()
        #expect(!backoff.recoveryExpired(now: 1_000))
        // And the rate limit is released for the next, unrelated break.
        #expect(backoff.request(.recover(fromSeq: 50), now: 1_000) == .recover(fromSeq: 50))
    }

    @Test func keyframeRequestsShareTheSameRateLimit() {
        var backoff = DesktopRecoveryBackoff()
        #expect(backoff.request(.keyframe, now: 10) == .keyframe)
        #expect(backoff.request(.keyframe, now: 11) == nil)
        #expect(backoff.request(.keyframe, now: 11.5) == .keyframe)
    }

    @Test func recoveryMessageWireShape() throws {
        let recover = try JSONSerialization.data(withJSONObject: DesktopSocket.recoveryMessage(.recover(fromSeq: 13)), options: [.sortedKeys])
        #expect(String(data: recover, encoding: .utf8) == #"{"fromSeq":13,"type":"recover"}"#)
        #expect(DesktopSocket.recoveryMessage(.keyframe)["type"] as? String == "keyframe")
        #expect(DesktopSocket.recoveryMessage(.keyframe).count == 1)
    }

    // MARK: Delay estimator

    /// A constant clock offset cancels against the 10 s minimum: no queueing.
    /// Host and phone clocks disagree by a fixed 8 s; the frames themselves
    /// arrive exactly as fast as they were published.
    @Test func constantOffsetYieldsZeroQueueAndTrend() {
        var estimator = DesktopDelayEstimator()
        for frame in 0..<40 {
            let arrival = Double(frame) * 33.3
            estimator.feed(owdMs: 8_000 + 120, arrivalMs: arrival)
        }
        #expect(estimator.queueMs == 0)
        #expect(estimator.trendMs == 0)
    }

    /// Frames arriving slower than they were published: queueing grows.
    @Test func growingQueueProducesPositiveQueueAndTrend() {
        var estimator = DesktopDelayEstimator()
        // Warm up a flat baseline so the minimum is established.
        for frame in 0..<20 {
            let arrival = Double(frame) * 16
            estimator.feed(owdMs: 50, arrivalMs: arrival)
        }
        let base = 20.0 * 16
        for frame in 0..<20 {
            // Each frame is 16 ms more delayed than the last.
            estimator.feed(owdMs: 50 + Double(frame) * 16, arrivalMs: base + Double(frame) * 16)
        }
        #expect(estimator.queueMs > 50)
        #expect(estimator.trendMs > 0)
    }

    /// Host `ts` restarts at 0 for every stream: the first sample lands far
    /// below the running minimum, which must reset rather than poison it.
    @Test func clockRestartResetsInsteadOfPoisoningTheMinimum() {
        var estimator = DesktopDelayEstimator()
        for frame in 0..<20 { estimator.feed(owdMs: 1_000, arrivalMs: Double(frame) * 16) }
        #expect(estimator.queueMs == 0)
        // New stream: owd drops by far more than the 50 ms tolerance.
        estimator.feed(owdMs: 20, arrivalMs: 1_000)
        #expect(estimator.queueMs == 0)
        #expect(estimator.samples.count == 1)
        // And the next stream's real queueing shows up within a few samples
        // (the EWMA needs more than one frame to reach the true delay).
        for frame in 1...8 { estimator.feed(owdMs: 170, arrivalMs: 1_000 + Double(frame) * 16) }
        #expect(estimator.queueMs >= 100)
    }

    /// Regression needs two distinct arrival times (RV-005 E). A burst where
    /// the whole 20-sample window shares one arrival timestamp has no slope,
    /// so the previous trend is held rather than recomputed as garbage.
    @Test func identicalArrivalTimesHoldThePreviousTrend() {
        var estimator = DesktopDelayEstimator()
        // Twenty frames, all delivered in one burst at the same instant.
        for frame in 0..<20 {
            estimator.feed(owdMs: 50 + Double(frame), arrivalMs: 100)
        }
        #expect(estimator.trendMs == 0)
        #expect(estimator.samples.count == 20)
    }

    @Test func trendFollowsDelayOnceArrivalsSpreadOutAgain() {
        var estimator = DesktopDelayEstimator()
        for frame in 0..<20 {
            estimator.feed(owdMs: 50 + Double(frame), arrivalMs: 100 + Double(frame) * 16)
        }
        #expect(estimator.trendMs > 0)
        #expect(estimator.queueMs > 0)
    }

    /// The baseline is the minimum over the last 10 s, not a running minimum:
    /// after a queue drains the baseline must rise again, or queueing that
    /// builds up later stays invisible.
    @Test func baselineRisesAgainAfterTheWindowForgetsTheOldMinimum() {
        var estimator = DesktopDelayEstimator()
        // A very low sample 20 s ago must no longer pin the baseline down.
        estimator.feed(owdMs: 0, arrivalMs: 0)
        for frame in 0..<20 {
            estimator.feed(owdMs: 1_000, arrivalMs: 20_000 + Double(frame) * 16)
        }
        // The window now holds only ~1000 ms samples: no queue, not 1000 ms.
        #expect(estimator.queueMs == 0)
        #expect(estimator.samples.first?.owdMs == 1_000)
    }

    @Test func resetClearsEveryWindow() {
        var estimator = DesktopDelayEstimator()
        estimator.feed(owdMs: 900, arrivalMs: 10)
        estimator.reset()
        #expect(estimator.samples.isEmpty)
        #expect(estimator.queueMs == 0)
        #expect(estimator.trendMs == 0)
    }

    /// JPEG frames and old hosts carry no `ts`: the estimator ignores them.
    @Test func boxIgnoresFramesWithoutTimestamp() {
        let box = DesktopDelayEstimatorBox()
        box.record(ts: nil, arrivalMs: 10)
        #expect(box.snapshot() == nil)
        box.record(ts: 5, arrivalMs: 1_000)
        #expect(box.snapshot() != nil)
        box.reset()
        #expect(box.snapshot() == nil)
    }

    // MARK: Stats payload gating (RV-006)

    private var snapshot: DesktopReceiveStatsBox.Snapshot {
        var snapshot = DesktopReceiveStatsBox.Snapshot()
        snapshot.ackedSeq = 9
        snapshot.receivedFrames = 4
        snapshot.lostFrames = 1
        snapshot.jitterMs = 2.4
        snapshot.rttMs = 40
        snapshot.queueMs = 33
        snapshot.trendMs = -2
        snapshot.ltrAcks = [7, 8]
        return snapshot
    }

    /// Old host (no `meta.features`): byte-for-byte today's report.
    @Test func payloadWithoutFeaturesCarriesNoNewFields() {
        let payload = DesktopReceiveStatsBox.payload(snapshot)
        #expect(Set(payload.keys) == ["type", "ackedSeq", "lostFrames", "receivedFrames", "jitterMs", "rttMs"])
        #expect(payload["ackedSeq"] as? UInt64 == 9)
        #expect(payload["lostFrames"] as? UInt64 == 1)
        #expect(payload["receivedFrames"] as? UInt64 == 4)
        #expect(payload["jitterMs"] as? Int == 2)
        #expect(payload["rttMs"] as? Int == 40)
    }

    @Test func payloadGatesEachFieldOnItsOwnFeature() {
        let ltrOnly = DesktopReceiveStatsBox.payload(snapshot, features: [.ltr])
        #expect((ltrOnly["ltrAcks"] as? [UInt64]) == [7, 8])
        #expect(ltrOnly["queueMs"] == nil && ltrOnly["trendMs"] == nil)

        let delayOnly = DesktopReceiveStatsBox.payload(snapshot, features: [.delayAbr])
        #expect(delayOnly["ltrAcks"] == nil)
        #expect(delayOnly["queueMs"] as? Int == 33)
        #expect(delayOnly["trendMs"] as? Int == -2)

        let both = DesktopReceiveStatsBox.payload(snapshot, features: [.ltr, .delayAbr])
        #expect(both["ltrAcks"] != nil && both["queueMs"] != nil && both["trendMs"] != nil)
    }

    @Test func payloadOmitsEmptyAcksAndUndelayedEstimates() {
        var bare = DesktopReceiveStatsBox.Snapshot()
        bare.ltrAcks = []
        let payload = DesktopReceiveStatsBox.payload(bare, features: [.ltr, .delayAbr])
        #expect(payload["ltrAcks"] == nil)
        #expect(payload["queueMs"] == nil && payload["trendMs"] == nil)
    }

    /// Tokens are handed out once per window and then forgotten.
    @Test func statsBoxHandsPendingTokensToExactlyOneWindow() {
        let box = DesktopReceiveStatsBox()
        box.recordLTRAck(7)
        box.recordLTRAck(7)
        box.recordLTRAck(8)
        #expect(box.takeWindow(rttMs: 0).ltrAcks == [7, 8])
        #expect(box.takeWindow(rttMs: 0).ltrAcks.isEmpty)

        box.recordLTRAck(9)
        box.clearLTRAcks()
        #expect(box.takeWindow(rttMs: 0).ltrAcks.isEmpty)
    }

    // MARK: Wire parsing

    @Test func metaFeaturesParseAndDropUnknownNames() throws {
        #expect(DesktopStreamFeature.set(wire: nil) == [])
        #expect(DesktopStreamFeature.set(wire: "ltr") == [])
        #expect(DesktopStreamFeature.set(wire: ["ltr", "frobnicate"]) == [.ltr])
        #expect(DesktopStreamFeature.set(wire: ["ltr", "delayAbr"]) == [.ltr, .delayAbr])
        let meta = try JSONDecoder().decode(DesktopStreamMeta.self, from: Data(#"{"codec":"h264","features":["delayAbr"]}"#.utf8))
        #expect(meta.features == [.delayAbr])
        let old = try JSONDecoder().decode(DesktopStreamMeta.self, from: Data(#"{"codec":"jpeg"}"#.utf8))
        #expect(old.features.isEmpty)
    }

    @Test func startDeclaresFeaturesOnlyWhenAsked() throws {
        let legacy = DesktopStartRequest.message(display: "d1", codecs: ["jpeg", "h264"], h264Available: true)
        #expect(legacy["features"] == nil)
        #expect(Set(legacy.keys) == ["type", "display", "fps", "maxWidth", "quality", "codec", "bitrate"])
        let modern = DesktopStartRequest.message(display: "d1", codecs: ["jpeg", "h264"], h264Available: true,
                                                 declaresFeatures: true)
        #expect((modern["features"] as? [String])?.sorted() == ["delayAbr", "ltr"])
        // A JPEG-only start may declare too: LTR is not codec-gated on the wire.
        let jpeg = DesktopStartRequest.message(display: "d1", codecs: ["jpeg"], h264Available: false,
                                               declaresFeatures: true)
        #expect(jpeg["codec"] == nil && jpeg["features"] != nil)
        // Both shapes must stay valid JSON (the socket serialises them as-is).
        for message in [legacy, modern, jpeg] {
            #expect(JSONSerialization.isValidJSONObject(message))
        }
    }
}
