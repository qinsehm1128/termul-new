import Foundation
import Testing
@testable import SeRemote

/// T14 jitter buffer: 60 ms start, 120 ms cap, late drop, reorder hold, gap
/// skip as short silence, epoch clear. Pure logic, no audio session.
@Suite("Desktop audio jitter buffer")
struct DesktopAudioJitterTests {
    private func packet(epoch: UInt32 = 1, seq: UInt32, sampleTime: UInt64? = nil, discontinuity: Bool = false) -> SeDesktopAudioPacket {
        SeDesktopAudioPacket(epoch: epoch, seq: seq, sampleTime: sampleTime ?? UInt64(seq) * 960,
                             discontinuity: discontinuity, opus: Data([UInt8(seq & 0xFF), 1, 2, 3]))
    }

    @Test func defaultsMatchTheFrozenContract() {
        #expect(DesktopAudioJitterBuffer.defaultTargetStartMs == 60)
        #expect(DesktopAudioJitterBuffer.defaultMaxStartMs == 120)
        #expect(DesktopAudioJitterBuffer.frameSamples == 960)
        #expect(DesktopAudioJitterBuffer.sampleRate == 48_000)
        #expect(DesktopAudioJitterBuffer.frameMilliseconds == 20)
    }

    @Test func playbackWaitsForSixtyMillisecondsThenStarts() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed1 = buffer.push(packet(seq: 0), nowMs: 1_000)
        #expect(pushed1)
        let pushed2 = buffer.push(packet(seq: 1), nowMs: 1_005)
        #expect(pushed2)
        #expect(!buffer.shouldStart(nowMs: 1_010))   // 40 ms buffered
        let pushed3 = buffer.push(packet(seq: 2), nowMs: 1_015)
        #expect(pushed3)
        #expect(buffer.shouldStart(nowMs: 1_020))    // 60 ms buffered
        #expect(buffer.pull(nowMs: 1_020) == .packet(.init(seq: 0, sampleTime: 0, discontinuity: false,
                                                          opus: Data([0, 1, 2, 3]), arrivedAtMs: 1_000)))
        #expect(buffer.pull(nowMs: 1_021) == .packet(.init(seq: 1, sampleTime: 960, discontinuity: false,
                                                          opus: Data([1, 1, 2, 3]), arrivedAtMs: 1_005)))
    }

    @Test func neverStarvesPastOneHundredTwentyMilliseconds() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed4 = buffer.push(packet(seq: 0), nowMs: 0)
        #expect(pushed4)
        // Only 20 ms buffered, but 120 ms elapsed with something buffered: go.
        #expect(!buffer.shouldStart(nowMs: 119))
        #expect(buffer.shouldStart(nowMs: 120))
    }

    @Test func startPolicyNeverBeginsOnAnEmptyBuffer() {
        var buffer = DesktopAudioJitterBuffer()
        #expect(!buffer.shouldStart(nowMs: 1_000))
        #expect(buffer.pull(nowMs: 1_000) == .idle)
    }

    @Test func latePacketsBehindThePlayHeadAreDropped() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed5 = buffer.push(packet(seq: 0), nowMs: 0)
        #expect(pushed5)
        let pushed6 = buffer.push(packet(seq: 1), nowMs: 5)
        #expect(pushed6)
        _ = buffer.pull(nowMs: 100)
        _ = buffer.pull(nowMs: 101)
        // A retransmit or reordered duplicate of seq 1 arrives late.
        let pushed7 = buffer.push(packet(seq: 1), nowMs: 102)
        #expect(!pushed7)
        let pushed8 = buffer.push(packet(seq: 0), nowMs: 103)
        #expect(!pushed8)
        #expect(buffer.droppedLate == 2)
    }

    @Test func duplicatesAreDroppedSilently() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed9 = buffer.push(packet(seq: 0), nowMs: 0)
        #expect(pushed9)
        let pushed10 = buffer.push(packet(seq: 0), nowMs: 1)
        #expect(!pushed10)
        #expect(buffer.bufferedMilliseconds == 20)
    }

    @Test func reorderedPacketIsSortedBySequence() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed11 = buffer.push(packet(seq: 2), nowMs: 0)
        #expect(pushed11)
        let pushed12 = buffer.push(packet(seq: 0), nowMs: 2)
        #expect(pushed12)
        let pushed13 = buffer.push(packet(seq: 1), nowMs: 4)
        #expect(pushed13)
        #expect(buffer.shouldStart(nowMs: 200)) // cap elapsed; three packets
        guard case .packet(let first) = buffer.pull(nowMs: 200) else { Issue.record("expected packet"); return }
        #expect(first.seq == 0)
        guard case .packet(let second) = buffer.pull(nowMs: 201) else { Issue.record("expected packet"); return }
        #expect(second.seq == 1)
        guard case .packet(let third) = buffer.pull(nowMs: 202) else { Issue.record("expected packet"); return }
        #expect(third.seq == 2)
    }

    @Test func missingPacketIsSkippedWithShortSilenceInsteadOfStalling() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed14 = buffer.push(packet(seq: 0), nowMs: 0)
        #expect(pushed14)
        // seq 1 is lost; seq 2 arrives much later (beyond the reorder hold).
        let pushed15 = buffer.push(packet(seq: 2), nowMs: 500)
        #expect(pushed15)
        #expect(buffer.shouldStart(nowMs: 600))
        _ = buffer.pull(nowMs: 600)   // seq 0
        let result = buffer.pull(nowMs: 620)
        guard case .silence(let ms) = result else { Issue.record("expected silence, got \(result)"); return }
        #expect(ms == 20)
        #expect(buffer.skippedGaps == 1)
        // The next pull resumes with seq 2.
        guard case .packet(let resumed) = buffer.pull(nowMs: 640) else { Issue.record("expected packet"); return }
        #expect(resumed.seq == 2)
    }

    @Test func starvingBufferReportsAShortSilenceAndKeepsTheEpoch() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed16 = buffer.push(packet(seq: 0), nowMs: 0)
        #expect(pushed16)
        _ = buffer.pull(nowMs: 200)
        let result = buffer.pull(nowMs: 220)
        guard case .silence(let ms) = result else { Issue.record("expected silence, got \(result)"); return }
        #expect(ms == 20)
        #expect(buffer.epoch == 1)
    }

    @Test func newEpochClearsTheOldQueueAndRestarts() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed17 = buffer.push(packet(epoch: 1, seq: 0), nowMs: 0)
        #expect(pushed17)
        let pushed18 = buffer.push(packet(epoch: 1, seq: 1), nowMs: 5)
        #expect(pushed18)
        _ = buffer.pull(nowMs: 200)
        // Host restarts audio at a new epoch: the old stream is never played.
        let pushed19 = buffer.push(packet(epoch: 2, seq: 0), nowMs: 210)
        #expect(pushed19)
        #expect(buffer.epoch == 2)
        #expect(buffer.bufferedMilliseconds == 20)
        #expect(buffer.clearedEpochs == 1)
        #expect(buffer.lastPlayedSeq == nil)
        #expect(!buffer.isPlaying)
    }

    @Test func clearDropsEverything() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed20 = buffer.push(packet(seq: 0), nowMs: 0)
        #expect(pushed20)
        buffer.clear()
        #expect(buffer.epoch == nil)
        #expect(buffer.bufferedMilliseconds == 0)
        #expect(buffer.pull(nowMs: 0) == .idle)
    }

    @Test func discontinuityFlagIsCarriedToTheDecoder() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed21 = buffer.push(packet(seq: 0, discontinuity: true), nowMs: 0)
        #expect(pushed21)
        guard case .packet(let first) = buffer.pull(nowMs: 200) else { Issue.record("expected packet"); return }
        #expect(first.discontinuity)
    }

    @Test func sequenceArithmeticToleratesWraparound() {
        var buffer = DesktopAudioJitterBuffer()
        let pushed22 = buffer.push(packet(seq: UInt32.max), nowMs: 0)
        #expect(pushed22)
        // seq 0 is newer than UInt32.max (wraparound) and must be accepted.
        let pushed23 = buffer.push(packet(seq: 0), nowMs: 5)
        #expect(pushed23)
        #expect(buffer.bufferedMilliseconds == 40)
    }

    @Test func audioDatagramRoundTripsAgainstTheHostLayout() {
        let encoded = SeDesktopAudioPacket(epoch: 7, seq: 9, sampleTime: 0x0102_0304_0506_0708, discontinuity: true, opus: Data([1, 2, 3]))
        #expect(encoded.encode().count == 18 + 3)
        #expect(encoded.encode()[0] == 0x16)
        #expect(encoded.encode()[17] == 1)
        let decoded = SeDesktopAudioPacket.decode(encoded.encode())
        #expect(decoded == encoded)
        // Truncated, wrong kind, flags > 1, empty and oversize are all rejected.
        #expect(SeDesktopAudioPacket.decode(encoded.encode().dropLast(3)) == nil)
        var wrongKind = Array(encoded.encode()); wrongKind[0] = 0x17
        #expect(SeDesktopAudioPacket.decode(Data(wrongKind)) == nil)
        var badFlags = Array(encoded.encode()); badFlags[17] = 2
        #expect(SeDesktopAudioPacket.decode(Data(badFlags)) == nil)
        #expect(SeDesktopAudioPacket.decode(Data([0x16] + [UInt8](repeating: 0, count: 17))) == nil)
        let oversize = Data([0x16] + [UInt8](repeating: 0, count: 17) + [UInt8](repeating: 1, count: 501))
        #expect(SeDesktopAudioPacket.decode(oversize) == nil)
    }
}
