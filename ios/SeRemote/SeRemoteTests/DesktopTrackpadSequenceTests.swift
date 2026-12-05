import CoreGraphics
import Foundation
import Testing
@testable import SeRemote

/// T5/T7 trackpad sequencing: drag-lock, second-finger drag, lift-and-continue,
/// tap-to-drop, two-finger scroll and three-finger system swipes.
@Suite("Desktop trackpad sequencing")
struct DesktopTrackpadSequenceTests {
    private let center = CGPoint(x: 100, y: 100)

    private func move(_ sequencer: inout DesktopTrackpadSequencer, fingers: Int,
                      from: CGPoint, by delta: CGSize) -> [DesktopTrackpadSequencer.Output] {
        sequencer.handle(.moved(fingers: fingers, location: CGPoint(x: from.x + delta.width, y: from.y + delta.height), delta: delta))
    }

    // MARK: Drag lock

    @Test func longPressLocksExactlyOnce() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.handle(.longPressCompleted(fingers: 1, location: center)) == [.lockEngaged])
        #expect(sequencer.locked)
        // A second long-press event in the same sequence never re-engages.
        #expect(sequencer.handle(.longPressCompleted(fingers: 1, location: center)).isEmpty)
        #expect(sequencer.locked)
    }

    @Test func lockedMovementIsADragAndLiftingKeepsTheLock() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.longPressCompleted(fingers: 1, location: center))
        let drag = move(&sequencer, fingers: 1, from: center, by: CGSize(width: 20, height: -10))
        #expect(drag == [.pointerDelta(CGSize(width: 20, height: -10))])
        #expect(sequencer.isDragging)
        // Lift and continue: the button stays held.
        #expect(sequencer.handle(.lifted).isEmpty)
        #expect(sequencer.locked)
        // The next finger continues the drag without a new left down.
        let next = sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 130, y: 80), delta: CGSize(width: 10, height: 0)))
        #expect(next == [.pointerDelta(CGSize(width: 10, height: 0))])
    }

    @Test func secondFingerAfterLongPressDragsInsteadOfScrolling() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.longPressCompleted(fingers: 1, location: center))
        // The lock sequence is 1-finger; adding a second finger must keep
        // dragging (pointerDelta), never emit a scroll.
        _ = move(&sequencer, fingers: 1, from: center, by: CGSize(width: 5, height: 5))
        let second = sequencer.handle(.moved(fingers: 2, location: CGPoint(x: 120, y: 110), delta: CGSize(width: 15, height: 5)))
        #expect(second == [.pointerDelta(CGSize(width: 15, height: 5))])
        #expect(!second.contains { if case .scroll = $0 { return true }; return false })
    }

    @Test func tapWhileLockedDropsAndReleasesExactlyOnce() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.longPressCompleted(fingers: 1, location: center))
        #expect(sequencer.handle(.tapped(location: center)) == [.lockReleased])
        #expect(!sequencer.locked)
        // A second tap is a plain click, not another release.
        #expect(sequencer.handle(.tapped(location: center)) == [.click])
    }

    @Test func lockProducesExactlyOneLeftDownAndOneLeftUp() {
        var sequencer = DesktopTrackpadSequencer()
        var wire: [DesktopInputMessage] = []
        for output in sequencer.handle(.longPressCompleted(fingers: 1, location: center)) where output == .lockEngaged {
            wire.append(.button(button: DesktopMouseButton.left.wire, down: true))
        }
        _ = move(&sequencer, fingers: 1, from: center, by: CGSize(width: 30, height: 0))
        for output in sequencer.handle(.tapped(location: center)) where output == .lockReleased {
            wire.append(.button(button: DesktopMouseButton.left.wire, down: false))
        }
        #expect(wire == [.button(button: "left", down: true), .button(button: "left", down: false)])
    }

    @Test func revokeReleasesAHeldLockAndForgetsTheSequence() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.longPressCompleted(fingers: 1, location: center))
        let release = sequencer.revoke()
        #expect(release == [.button(button: "left", down: false)])
        #expect(!sequencer.locked)
        #expect(sequencer.fingers == 0)
        // Nothing further is produced after revocation except a fresh sequence.
        #expect(sequencer.handle(.lifted).isEmpty)
        #expect(!sequencer.locked)
    }

    @Test func teardownReleasesExactlyOnceWithOrWithoutFingersDown() {
        for liftBeforeTeardown in [false, true] {
            var sequencer = DesktopTrackpadSequencer()
            #expect(sequencer.handle(.longPressCompleted(fingers: 1, location: center)) == [.lockEngaged])
            if liftBeforeTeardown {
                #expect(sequencer.handle(.lifted).isEmpty)
            }
            #expect(sequencer.locked)
            #expect(sequencer.revoke() == [.button(button: "left", down: false)])
            #expect(sequencer.revoke().isEmpty)
            #expect(!sequencer.locked)
            #expect(sequencer.fingers == 0)
        }
    }

    @Test func revokeWithoutALockSendsNothing() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.revoke().isEmpty)
    }

    // MARK: Two-finger scroll

    @Test func twoFingersLandingTogetherScrollAndNeverPress() {
        var sequencer = DesktopTrackpadSequencer()
        let outputs = sequencer.handle(.moved(fingers: 2, location: center, delta: CGSize(width: 10, height: 4)))
        #expect(outputs == [.scroll(CGSize(width: -10, height: -4))])
        #expect(!outputs.contains { if case .pointerDelta = $0 { return true }; return false })
        #expect(!sequencer.locked)
        // A long press with two fingers down must not arm the lock.
        #expect(sequencer.handle(.longPressCompleted(fingers: 2, location: center)).isEmpty)
        #expect(!sequencer.locked)
    }

    @Test func scrollContinuesAcrossMovesUntilLift() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.moved(fingers: 2, location: center, delta: CGSize(width: 3, height: 0)))
        let second = sequencer.handle(.moved(fingers: 2, location: CGPoint(x: 104, y: 100), delta: CGSize(width: 1, height: 7)))
        #expect(second == [.scroll(CGSize(width: -1, height: -7))])
        #expect(sequencer.handle(.lifted).isEmpty)
        #expect(sequencer.fingers == 0)
    }

    // MARK: Three-finger swipes

    @Test func threeFingerSwipeLeftRightAndUpResolveToSystemKeysOnce() {
        var right = DesktopTrackpadSequencer()
        _ = right.handle(.moved(fingers: 3, location: center, delta: .zero))
        #expect(right.handle(.moved(fingers: 3, location: CGPoint(x: 150, y: 104), delta: CGSize(width: 50, height: 4))) == [.systemKey(.spaceRight)])
        // Once per gesture: further movement never fires again.
        #expect(right.handle(.moved(fingers: 3, location: CGPoint(x: 200, y: 108), delta: CGSize(width: 50, height: 4))).isEmpty)

        var left = DesktopTrackpadSequencer()
        _ = left.handle(.moved(fingers: 3, location: center, delta: .zero))
        #expect(left.handle(.moved(fingers: 3, location: CGPoint(x: 50, y: 98), delta: CGSize(width: -50, height: -2))) == [.systemKey(.spaceLeft)])

        var up = DesktopTrackpadSequencer()
        _ = up.handle(.moved(fingers: 3, location: center, delta: .zero))
        #expect(up.handle(.moved(fingers: 3, location: CGPoint(x: 102, y: 50), delta: CGSize(width: 2, height: -50))) == [.systemKey(.allWindows)])
    }

    @Test func threeFingerSwipeNeedsTheThresholdAndDominantAxis() {
        var short = DesktopTrackpadSequencer()
        _ = short.handle(.moved(fingers: 3, location: center, delta: .zero))
        // Below 24 pt: nothing.
        #expect(short.handle(.moved(fingers: 3, location: CGPoint(x: 120, y: 100), delta: CGSize(width: 20, height: 0))).isEmpty)

        var diagonal = DesktopTrackpadSequencer()
        _ = diagonal.handle(.moved(fingers: 3, location: center, delta: .zero))
        // Diagonal (30×30) is ambiguous: no action.
        #expect(diagonal.handle(.moved(fingers: 3, location: CGPoint(x: 130, y: 130), delta: CGSize(width: 30, height: 30))).isEmpty)

        var down = DesktopTrackpadSequencer()
        _ = down.handle(.moved(fingers: 3, location: center, delta: .zero))
        // Down is not a system action.
        #expect(down.handle(.moved(fingers: 3, location: CGPoint(x: 100, y: 150), delta: CGSize(width: 0, height: 50))).isEmpty)
    }

    @Test func threeFingerSwipeNeverContinuesIntoScroll() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.moved(fingers: 3, location: center, delta: .zero))
        let outputs = sequencer.handle(.moved(fingers: 3, location: CGPoint(x: 150, y: 100), delta: CGSize(width: 50, height: 0)))
        #expect(outputs == [.systemKey(.spaceRight)])
        // After the swipe, lifting one finger to two must not start scrolling
        // for the remainder of this gesture.
        #expect(sequencer.handle(.moved(fingers: 3, location: CGPoint(x: 180, y: 100), delta: CGSize(width: 30, height: 0))).isEmpty)
    }

    // MARK: Plain pointer moves

    @Test func plainSingleFingerMovesThePointerAndTapClicks() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.handle(.moved(fingers: 1, location: center, delta: CGSize(width: 8, height: -3))) == [.pointerDelta(CGSize(width: 8, height: -3))])
        #expect(sequencer.handle(.tapped(location: center)) == [.click])
        #expect(sequencer.handle(.lifted).isEmpty)
        #expect(!sequencer.locked)
    }

    @Test func nonFiniteDeltasAreIgnored() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.handle(.moved(fingers: 1, location: center, delta: CGSize(width: CGFloat.nan, height: 1))).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 2, location: center, delta: CGSize(width: 1, height: CGFloat.infinity))).isEmpty)
    }
}
