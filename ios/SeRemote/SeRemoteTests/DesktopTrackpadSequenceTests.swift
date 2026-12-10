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

    // MARK: Two-finger right click & staggered multi-finger landing

    @Test func twoFingerTapEmitsRightClick() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.handle(.began(fingers: 1, location: CGPoint(x: 80, y: 100), at: 1.00)).isEmpty)
        #expect(sequencer.handle(.began(fingers: 2, location: CGPoint(x: 110, y: 100), at: 1.015)).isEmpty)
        #expect(sequencer.handle(.rightTapped(location: .zero)) == [.rightClick])
        #expect(!sequencer.locked)
        #expect(!sequencer.scrolling)
        #expect(sequencer.fingers == 0)
    }

    @Test func staggeredTwoFingerLandingTransitionsSmoothlyToScrollWithoutPointerJump() {
        var sequencer = DesktopTrackpadSequencer()
        // Finger 1 lands first and jitters 2 pt.
        #expect(sequencer.handle(.began(fingers: 1, location: CGPoint(x: 80, y: 100), at: 1.00)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 82, y: 100), delta: CGSize(width: 2, height: 0))) == [.pointerDelta(CGSize(width: 2, height: 0))])
        // Finger 2 lands 15 ms later; centroid re-anchors on began without emitting movement.
        #expect(sequencer.handle(.began(fingers: 2, location: CGPoint(x: 111, y: 100), at: 1.015)).isEmpty)
        #expect(sequencer.scrolling)
        // Smooth two-finger scroll delta.
        #expect(sequencer.handle(.moved(fingers: 2, location: CGPoint(x: 111, y: 108), delta: CGSize(width: 0, height: 8))) == [.scroll(CGSize(width: 0, height: -8))])
        // One finger lifts slightly early: trailing 1-finger move must not jerk the cursor.
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 84, y: 110), delta: CGSize(width: 2, height: 2))).isEmpty)
        #expect(sequencer.handle(.lifted).isEmpty)
        #expect(!sequencer.scrolling)
    }

    @Test func staggeredThreeFingerLandingTriggersSwipeAndNeverLeaksIntoScroll() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.handle(.began(fingers: 1, location: CGPoint(x: 80, y: 100), at: 1.00)).isEmpty)
        _ = sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 81, y: 100), delta: CGSize(width: 1, height: 0)))
        #expect(sequencer.handle(.began(fingers: 2, location: CGPoint(x: 105, y: 100), at: 1.012)).isEmpty)
        #expect(sequencer.handle(.began(fingers: 3, location: CGPoint(x: 120, y: 100), at: 1.024)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 3, location: CGPoint(x: 155, y: 102), delta: CGSize(width: 35, height: 2))) == [.systemKey(.spaceRight)])
        // Dropping from 3 -> 2 -> 1 fingers before lift must never emit scroll or pointerDelta.
        #expect(sequencer.handle(.moved(fingers: 2, location: CGPoint(x: 170, y: 104), delta: CGSize(width: 15, height: 2))).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 180, y: 105), delta: CGSize(width: 10, height: 1))).isEmpty)
        #expect(sequencer.handle(.lifted).isEmpty)
    }

    // MARK: Double-tap-and-hold drag

    @Test func doubleTapAndHoldDragEmitsBalancedLeftDownMovesAndLeftUp() {
        var sequencer = DesktopTrackpadSequencer()
        var wire: [DesktopInputMessage] = []
        func record(_ outputs: [DesktopTrackpadSequencer.Output]) {
            for output in outputs {
                switch output {
                case .dragBegan, .lockEngaged:
                    wire.append(.button(button: DesktopMouseButton.left.wire, down: true))
                case .dragEnded, .lockReleased:
                    wire.append(.button(button: DesktopMouseButton.left.wire, down: false))
                default:
                    break
                }
            }
        }

        // Tap 1 lifts at t = 1.08.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 1.00)).isEmpty)
        let tap1 = sequencer.handle(.tappedAt(location: center, at: 1.08))
        #expect(tap1 == [.click])

        // Touch 2 lands 140 ms later (within 280 ms window) and moves across threshold.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 1.22)).isEmpty)
        #expect(sequencer.doubleTapDragPending)
        let startDrag = sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 112, y: 100), delta: CGSize(width: 12, height: 0)))
        #expect(startDrag == [.dragBegan, .pointerDelta(CGSize(width: 12, height: 0))])
        #expect(sequencer.activeDrag)
        #expect(sequencer.isButtonHeld)
        record(startDrag)

        // Continuous relative moves (including if a second finger touches down).
        let midDrag = sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 130, y: 110), delta: CGSize(width: 18, height: 10)))
        #expect(midDrag == [.pointerDelta(CGSize(width: 18, height: 10))])
        let secondFingerDrag = sequencer.handle(.moved(fingers: 2, location: CGPoint(x: 140, y: 115), delta: CGSize(width: 10, height: 5)))
        #expect(secondFingerDrag == [.pointerDelta(CGSize(width: 10, height: 5))])

        // Lift releases left button cleanly.
        let endDrag = sequencer.handle(.lifted)
        #expect(endDrag == [.dragEnded])
        #expect(!sequencer.activeDrag)
        #expect(!sequencer.isButtonHeld)
        record(endDrag)

        #expect(wire == [.button(button: "left", down: true), .button(button: "left", down: false)])
    }

    @Test func doubleTapHoldConfirmationEngagesDragBeforeMovement() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.00))
        #expect(sequencer.handle(.tappedAt(location: center, at: 1.06)) == [.click])
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.20))
        #expect(sequencer.handle(.doubleTapHoldConfirmed) == [.dragBegan])
        #expect(sequencer.activeDrag)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 106, y: 100), delta: CGSize(width: 6, height: 0))) == [.pointerDelta(CGSize(width: 6, height: 0))])
        #expect(sequencer.handle(.lifted) == [.dragEnded])
        #expect(!sequencer.isButtonHeld)
    }

    @Test func doubleTapQuickLiftWithoutDragRemainsDoubleClick() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.00))
        #expect(sequencer.handle(.tappedAt(location: center, at: 1.06)) == [.click])
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.18))
        // Thumb roll jitter (< 6 pt) during fast double-click must not engage drag.
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 104.5, y: 100), delta: CGSize(width: 4.5, height: 0))).isEmpty)
        #expect(!sequencer.activeDrag)
        #expect(sequencer.handle(.tappedAt(location: center, at: 1.23)) == [.click])
        #expect(!sequencer.isButtonHeld)
    }

    @Test func tapFollowedByTouchElsewhereMovesPointerInsteadOfDragging() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.00))
        #expect(sequencer.handle(.tappedAt(location: center, at: 1.05)) == [.click])
        // Landing 80 pt away within the time window (> 36 pt radius) must NOT arm double-tap drag.
        let elsewhere = CGPoint(x: 180, y: 100)
        _ = sequencer.handle(.began(fingers: 1, location: elsewhere, at: 1.15))
        #expect(!sequencer.doubleTapDragPending)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 192, y: 100), delta: CGSize(width: 12, height: 0))) == [.pointerDelta(CGSize(width: 12, height: 0))])
        #expect(!sequencer.activeDrag)
    }

    @Test func completingDoubleClickClearsWindowSoImmediateMoveNeverDrags() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.00))
        #expect(sequencer.handle(.tappedAt(location: center, at: 1.05)) == [.click])
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.15))
        #expect(sequencer.handle(.tappedAt(location: center, at: 1.20)) == [.click])
        // A 3rd touch immediately after a double-click must move the pointer, not drag.
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.30))
        #expect(!sequencer.doubleTapDragPending)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 112, y: 100), delta: CGSize(width: 12, height: 0))) == [.pointerDelta(CGSize(width: 12, height: 0))])
        #expect(!sequencer.activeDrag)
    }

    @Test func secondTouchOutsideDoubleTapWindowMovesPointerNormally() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.00))
        #expect(sequencer.handle(.tappedAt(location: center, at: 1.06)) == [.click])
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.50))
        #expect(!sequencer.doubleTapDragPending)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 115, y: 100), delta: CGSize(width: 15, height: 0))) == [.pointerDelta(CGSize(width: 15, height: 0))])
        #expect(!sequencer.activeDrag)
    }

    @Test func revokeMidDoubleTapDragReleasesLeftButtonExactlyOnce() {
        var sequencer = DesktopTrackpadSequencer()
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.00))
        _ = sequencer.handle(.tappedAt(location: center, at: 1.05))
        _ = sequencer.handle(.began(fingers: 1, location: center, at: 1.15))
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 110, y: 100), delta: CGSize(width: 10, height: 0))) == [.dragBegan, .pointerDelta(CGSize(width: 10, height: 0))])
        #expect(sequencer.revoke() == [.button(button: "left", down: false)])
        #expect(sequencer.revoke().isEmpty)
        #expect(!sequencer.activeDrag)
        #expect(!sequencer.isButtonHeld)
    }

    // MARK: Drag-lock pill & scroll accumulator

    @Test func dragLockPillToggleBalancesLeftDownAndLeftUp() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.handle(.setDragLocked(true)) == [.lockEngaged])
        #expect(sequencer.handle(.setDragLocked(true)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 120, y: 100), delta: CGSize(width: 20, height: 0))) == [.pointerDelta(CGSize(width: 20, height: 0))])
        #expect(sequencer.handle(.lifted).isEmpty)
        #expect(sequencer.locked)
        #expect(sequencer.handle(.setDragLocked(false)) == [.lockReleased])
        #expect(sequencer.handle(.setDragLocked(false)).isEmpty)
        #expect(!sequencer.isButtonHeld)
    }

    @Test func scrollAccumulatorPreservesSubIntegerMotion() {
        var acc = DesktopTrackpadScrollAccumulator()
        #expect(acc.ingest(CGSize(width: 0, height: -0.4)) == nil)
        #expect(acc.ingest(CGSize(width: 0, height: -0.4)) == nil)
        #expect(acc.ingest(CGSize(width: 0, height: -0.4)) == CGSize(width: 0, height: -1))
        #expect(acc.ingest(CGSize(width: 2.0, height: -0.8)) == CGSize(width: 2, height: -1))
        #expect(acc.ingest(CGSize(width: CGFloat.nan, height: 1)) == nil)
        acc.reset()
        #expect(acc.ingest(CGSize(width: 0, height: -0.4)) == nil)
    }

    // MARK: Finger-mode shortcut bar (single / twoFinger / threeFinger / multiFinger)

    @Test func defaultFingerModeIsSingleAndCasesMatchTitles() {
        let sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.fingerMode == .single)
        #expect(DesktopTrackpadFingerMode.allCases == [.single, .twoFinger, .threeFinger, .multiFinger])
        #expect(DesktopTrackpadFingerMode.single.title == "单指")
        #expect(DesktopTrackpadFingerMode.twoFinger.title == "双指")
        #expect(DesktopTrackpadFingerMode.threeFinger.title == "三指")
        #expect(DesktopTrackpadFingerMode.multiFinger.title == "多指")
    }

    @Test func twoFingerModeMapsSingleFingerSlideToScrollAndTapToRightClick() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.handle(.setFingerMode(.twoFinger)).isEmpty)
        #expect(sequencer.fingerMode == .twoFinger)

        // Single-finger slide emits continuous sign-flipped scroll deltas.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 1.00)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 100, y: 112), delta: CGSize(width: 0, height: 12))) == [.scroll(CGSize(width: 0, height: -12))])
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 106, y: 120), delta: CGSize(width: 6, height: 8))) == [.scroll(CGSize(width: -6, height: -8))])
        #expect(sequencer.handle(.lifted).isEmpty)

        // Single-finger tap emits rightClick.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 1.40)).isEmpty)
        #expect(sequencer.handle(.tappedAt(location: center, at: 1.46)) == [.rightClick])

        // Long press never arms drag lock in two-finger mode.
        #expect(sequencer.handle(.longPressCompleted(fingers: 1, location: center)).isEmpty)
        #expect(!sequencer.locked)
        #expect(!sequencer.isButtonHeld)
    }

    @Test func threeFingerModeMapsSingleFingerSlideToDragAndTapToClick() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.handle(.setFingerMode(.threeFinger)).isEmpty)
        #expect(sequencer.fingerMode == .threeFinger)

        // Below 4pt debounce jitter: does not start dragging yet.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 1.00)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 102, y: 100), delta: CGSize(width: 2, height: 0))).isEmpty)
        #expect(!sequencer.activeDrag)

        // Crossing 4pt debounce engages dragBegan + carries accumulated delta.
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 106, y: 100), delta: CGSize(width: 4, height: 0))) == [.dragBegan, .pointerDelta(CGSize(width: 6, height: 0))])
        #expect(sequencer.activeDrag)
        #expect(sequencer.isButtonHeld)
        #expect(sequencer.isDragging)

        // Subsequent moves stream pointerDelta while left button stays held.
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 124, y: 112), delta: CGSize(width: 18, height: 12))) == [.pointerDelta(CGSize(width: 18, height: 12))])

        // Lift ends the drag cleanly.
        #expect(sequencer.handle(.lifted) == [.dragEnded])
        #expect(!sequencer.activeDrag)
        #expect(!sequencer.isButtonHeld)

        // Tap without dragging emits a plain left click.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 1.50)).isEmpty)
        #expect(sequencer.handle(.tappedAt(location: center, at: 1.55)) == [.click])

        // Long press never arms drag lock in three-finger mode.
        #expect(sequencer.handle(.longPressCompleted(fingers: 1, location: center)).isEmpty)
        #expect(!sequencer.locked)
    }

    @Test func multiFingerModeMapsSingleFingerSwipesAndTapToSystemKeys() {
        var sequencer = DesktopTrackpadSequencer()
        #expect(sequencer.handle(.setFingerMode(.multiFinger)).isEmpty)
        #expect(sequencer.fingerMode == .multiFinger)

        // Swipe left -> spaceLeft (fires once per gesture).
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 1.00)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 60, y: 102), delta: CGSize(width: -40, height: 2))) == [.systemKey(.spaceLeft)])
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 20, y: 102), delta: CGSize(width: -40, height: 0))).isEmpty)
        #expect(sequencer.handle(.lifted).isEmpty)

        // Swipe right -> spaceRight.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 2.00)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 145, y: 98), delta: CGSize(width: 45, height: -2))) == [.systemKey(.spaceRight)])
        #expect(sequencer.handle(.lifted).isEmpty)

        // Swipe up -> allWindows (Mission Control).
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 3.00)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 102, y: 55), delta: CGSize(width: 2, height: -45))) == [.systemKey(.allWindows)])
        #expect(sequencer.handle(.lifted).isEmpty)

        // Swipe down -> spotlight.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 4.00)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 98, y: 148), delta: CGSize(width: -2, height: 48))) == [.systemKey(.spotlight)])
        #expect(sequencer.handle(.lifted).isEmpty)

        // Below threshold or ambiguous diagonal emits nothing.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 5.00)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 118, y: 100), delta: CGSize(width: 18, height: 0))).isEmpty)
        #expect(sequencer.handle(.lifted).isEmpty)
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 5.50)).isEmpty)
        #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 132, y: 132), delta: CGSize(width: 32, height: 32))).isEmpty)
        #expect(sequencer.handle(.lifted).isEmpty)

        // Single-finger tap -> allWindows.
        #expect(sequencer.handle(.began(fingers: 1, location: center, at: 6.00)).isEmpty)
        #expect(sequencer.handle(.tappedAt(location: center, at: 6.05)) == [.systemKey(.allWindows)])

        // Long press never arms drag lock in multi-finger mode.
        #expect(sequencer.handle(.longPressCompleted(fingers: 1, location: center)).isEmpty)
        #expect(!sequencer.locked)
    }

    @Test func switchingAwayFromSingleModeWhileLockedOrDraggingSafelyReleasesLeftButton() {
        for targetMode in [DesktopTrackpadFingerMode.twoFinger, .threeFinger, .multiFinger] {
            var sequencer = DesktopTrackpadSequencer()
            #expect(sequencer.handle(.setDragLocked(true)) == [.lockEngaged])
            #expect(sequencer.locked)
            #expect(sequencer.handle(.setFingerMode(targetMode)) == [.lockReleased])
            #expect(!sequencer.locked)
            #expect(!sequencer.isButtonHeld)
            #expect(sequencer.fingerMode == targetMode)
        }

        // Re-selecting `.single` while already locked in `.single` preserves the lock.
        var staySingle = DesktopTrackpadSequencer()
        #expect(staySingle.handle(.setDragLocked(true)) == [.lockEngaged])
        #expect(staySingle.handle(.setFingerMode(.single)).isEmpty)
        #expect(staySingle.locked)

        // Switching mode mid-activeDrag (e.g., from threeFinger drag) releases via dragEnded.
        var midDrag = DesktopTrackpadSequencer()
        #expect(midDrag.handle(.setFingerMode(.threeFinger)).isEmpty)
        #expect(midDrag.handle(.began(fingers: 1, location: center, at: 1.0)).isEmpty)
        #expect(midDrag.handle(.moved(fingers: 1, location: CGPoint(x: 112, y: 100), delta: CGSize(width: 12, height: 0))) == [.dragBegan, .pointerDelta(CGSize(width: 12, height: 0))])
        #expect(midDrag.activeDrag)
        #expect(midDrag.handle(.setFingerMode(.twoFinger)) == [.dragEnded])
        #expect(!midDrag.activeDrag)
        #expect(!midDrag.isButtonHeld)
        #expect(midDrag.fingerMode == .twoFinger)
    }

    @Test func enablingDragLockFromNonSingleModeSwitchesBackToSingleAndEngagesLock() {
        for startMode in [DesktopTrackpadFingerMode.twoFinger, .threeFinger, .multiFinger] {
            var sequencer = DesktopTrackpadSequencer()
            #expect(sequencer.handle(.setFingerMode(startMode)).isEmpty)
            #expect(sequencer.fingerMode == startMode)

            #expect(sequencer.handle(.setDragLocked(true)) == [.lockEngaged])
            #expect(sequencer.fingerMode == .single)
            #expect(sequencer.locked)
            #expect(sequencer.isButtonHeld)

            // Dragging moves pointer and tapping releases lock.
            #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 120, y: 100), delta: CGSize(width: 20, height: 0))) == [.pointerDelta(CGSize(width: 20, height: 0))])
            #expect(sequencer.handle(.tapped(location: center)) == [.lockReleased])
            #expect(!sequencer.locked)
            #expect(sequencer.fingerMode == .single)
        }
    }

    @Test func physicalMultiFingerGesturesKeepWorkingInEveryFingerMode() {
        for mode in DesktopTrackpadFingerMode.allCases {
            var sequencer = DesktopTrackpadSequencer()
            _ = sequencer.handle(.setFingerMode(mode))

            // Physical two-finger scroll.
            #expect(sequencer.handle(.began(fingers: 2, location: center, at: 1.0)).isEmpty)
            #expect(sequencer.handle(.moved(fingers: 2, location: CGPoint(x: 100, y: 110), delta: CGSize(width: 0, height: 10))) == [.scroll(CGSize(width: 0, height: -10))])
            #expect(sequencer.handle(.moved(fingers: 1, location: CGPoint(x: 102, y: 112), delta: CGSize(width: 2, height: 2))).isEmpty)
            #expect(sequencer.handle(.lifted).isEmpty)

            // Physical two-finger right tap.
            #expect(sequencer.handle(.began(fingers: 2, location: center, at: 2.0)).isEmpty)
            #expect(sequencer.handle(.rightTapped(location: center)) == [.rightClick])

            // Physical three-finger swipe.
            #expect(sequencer.handle(.began(fingers: 3, location: center, at: 3.0)).isEmpty)
            #expect(sequencer.handle(.moved(fingers: 3, location: CGPoint(x: 140, y: 100), delta: CGSize(width: 40, height: 0))) == [.systemKey(.spaceRight)])
            #expect(sequencer.handle(.moved(fingers: 2, location: CGPoint(x: 160, y: 100), delta: CGSize(width: 20, height: 0))).isEmpty)
            #expect(sequencer.handle(.lifted).isEmpty)
        }
    }
}
