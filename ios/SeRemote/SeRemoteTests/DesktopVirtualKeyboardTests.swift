import Foundation
import Testing
@testable import SeRemote

struct DesktopVirtualKeyboardTests {
    /// Exact key-name contract accepted by `src-tauri/src/screen/input.rs::parse_key`.
    private static let hostNamedKeys: Set<String> = [
        "Enter", "Return", "Escape", "Esc", "Tab", "Backspace", "Delete", "Space",
        "ArrowLeft", "Left", "ArrowRight", "Right", "ArrowUp", "Up", "ArrowDown", "Down",
        "Home", "End", "PageUp", "PageDown",
        "Shift", "Control", "Ctrl", "Alt", "Option", "Meta", "Command", "Cmd",
        "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
    ]

    private static func hostAccepts(keyCode: String) -> Bool {
        if hostNamedKeys.contains(keyCode) { return true }
        guard keyCode.unicodeScalars.count == 1,
              let scalar = keyCode.unicodeScalars.first else { return false }
        return !CharacterSet.controlCharacters.contains(scalar)
    }

    @Test func allVirtualKeyboardCodesMatchHostParseKeyContract() {
        let keys = DesktopVirtualKeyboardCatalog.allKeys
        #expect(!keys.isEmpty)
        for key in keys {
            switch key.action {
            case let .key(code, _, _):
                #expect(Self.hostAccepts(keyCode: code), "Unsupported host key code: \(code) for \(key.id)")
            case let .combo(code, _):
                #expect(Self.hostAccepts(keyCode: code), "Unsupported combo key code: \(code) for \(key.id)")
            case .modifier:
                break
            }
        }
    }

    @Test func stickyModifierConsumesAfterOneKeyWhileLockedPersists() {
        var state = DesktopVirtualKeyboardState()

        // Single tap -> sticky
        #expect(state.tap(.meta, at: 10.0) == .sticky)
        let copyKey = DesktopVirtualKey(label: "c", action: .key(code: "c"))
        let first = DesktopVirtualKeyboardCatalog.synthesizeInput(for: copyKey, state: &state, timestamp: 10.1)
        #expect(first == [
            .key(code: "c", down: true, modifiers: DesktopModifiers(meta: true)),
            .key(code: "c", down: false, modifiers: DesktopModifiers(meta: true)),
        ])
        // Sticky cleared automatically after one key
        #expect(state.meta == .off)

        // Double tap within 0.35s -> locked
        #expect(state.tap(.shift, at: 20.0) == .sticky)
        #expect(state.tap(.shift, at: 20.2) == .locked)

        let arrowKey = DesktopVirtualKey(label: "→", action: .key(code: "ArrowRight", repeatable: true))
        let second = DesktopVirtualKeyboardCatalog.synthesizeInput(for: arrowKey, state: &state, timestamp: 20.4)
        #expect(second == [
            .key(code: "ArrowRight", down: true, modifiers: DesktopModifiers(shift: true)),
            .key(code: "ArrowRight", down: false, modifiers: DesktopModifiers(shift: true)),
        ])
        // Locked stays active across consecutive key presses
        #expect(state.shift == .locked)

        // Single tap releases lock
        #expect(state.tap(.shift, at: 21.0) == .off)
        #expect(!state.hasAnyActive)
    }

    @Test func shiftOnSymbolSendsShiftedTextUnlessNonShiftModifierIsActive() {
        var state = DesktopVirtualKeyboardState()
        let key1 = DesktopVirtualKey(label: "1", shiftedLabel: "!", action: .key(code: "1", shiftedText: "!"))

        // Shift only -> text("!")
        _ = state.tap(.shift, at: 1.0)
        let shifted = DesktopVirtualKeyboardCatalog.synthesizeInput(for: key1, state: &state)
        #expect(shifted == [.text("!")])
        #expect(state.shift == .off)

        // Cmd + Shift + 1 -> real key combo (preserves OS shortcut)
        _ = state.tap(.meta, at: 2.0)
        _ = state.tap(.shift, at: 2.1)
        let combo = DesktopVirtualKeyboardCatalog.synthesizeInput(for: key1, state: &state)
        #expect(combo == [
            .key(code: "1", down: true, modifiers: DesktopModifiers(shift: true, meta: true)),
            .key(code: "1", down: false, modifiers: DesktopModifiers(shift: true, meta: true)),
        ])
        #expect(!state.hasAnyActive)
    }

    @Test func presetComboMergesActiveModifiersAndKeyboardModeToggles() {
        var state = DesktopVirtualKeyboardState()
        _ = state.toggleLock(.shift)
        let undo = DesktopVirtualKey(label: "⌘Z", action: .combo(code: "z", modifiers: DesktopModifiers(meta: true)))
        let redo = DesktopVirtualKeyboardCatalog.synthesizeInput(for: undo, state: &state)
        #expect(redo == [
            .key(code: "z", down: true, modifiers: DesktopModifiers(shift: true, meta: true)),
            .key(code: "z", down: false, modifiers: DesktopModifiers(shift: true, meta: true)),
        ])
        #expect(state.shift == .locked)

        state.resetAll()
        #expect(!state.hasAnyActive)
        #expect(DesktopKeyboardMode.computer.toggled == .phone)
        #expect(DesktopKeyboardMode.phone.toggled == .computer)
    }
}


// MARK: - Phase 1 UX: quality presets, 60Hz pointer, fit/fill, drag lock, momentum

struct DesktopQualityPresetTests {
    @Test func fourPresetsMatchTheFrozenTierTable() {
        #expect(DesktopQualityPreset.allCases == [.smooth, .balanced, .hd, .original])
        let table: [(DesktopQualityPreset, Int, Int, Int, Int)] = [
            (.smooth, 15, 1200, 1280, 65),
            (.balanced, 30, 4000, 1920, 80),
            (.hd, 30, 8000, 2560, 88),
            (.original, 30, 14000, 3840, 95),
        ]
        for (preset, fps, bitrate, maxWidth, quality) in table {
            #expect(preset.fps == fps, "\(preset) fps")
            #expect(preset.bitrateKbps == bitrate, "\(preset) bitrate")
            #expect(preset.maxWidth == maxWidth, "\(preset) maxWidth")
            #expect(preset.quality == quality, "\(preset) quality")
            #expect(!preset.title.isEmpty, "\(preset) title")
        }
        // Balanced is the default so existing start requests stay byte-compatible.
        #expect(DesktopStartRequest.h264FPS == 30)
        #expect(DesktopStartRequest.h264Bitrate == 4000)
        #expect(DesktopStartRequest.defaultMaxWidth == 1920)
        #expect(DesktopStartRequest.defaultQuality == 80)
    }

    @Test func storedPresetFallsBackToBalancedForUnknownValues() {
        #expect(DesktopQualityPreset.storageKey == "se.desktop.qualityPreset")
        #expect(DesktopQualityPreset.stored("smooth") == .smooth)
        #expect(DesktopQualityPreset.stored("original") == .original)
        #expect(DesktopQualityPreset.stored("ultra") == .balanced)
        #expect(DesktopQualityPreset.stored(nil) == .balanced)
        #expect(DesktopQualityPreset.stored("") == .balanced)
    }

    @Test func reconfigureMessageCarriesThePresetWithoutDisplayOrControlFields() throws {
        for preset in DesktopQualityPreset.allCases {
            let message = preset.reconfigureMessage
            #expect(message["type"] as? String == "reconfigure")
            #expect(message["fps"] as? Int == preset.fps)
            #expect(message["maxWidth"] as? Int == preset.maxWidth)
            #expect(message["bitrate"] as? Int == preset.bitrateKbps)
            #expect(message["quality"] as? Int == preset.quality)
            // The host keeps the stream and its controller: no display/control keys.
            #expect(Set(message.keys) == ["type", "fps", "maxWidth", "bitrate", "quality"])
            #expect(JSONSerialization.isValidJSONObject(message))
        }
        let start = DesktopStartRequest.message(display: "d1", codecs: ["h264"], h264Available: true,
                                                maxWidth: DesktopQualityPreset.smooth.maxWidth,
                                                quality: DesktopQualityPreset.smooth.quality, preset: .smooth)
        #expect(start["fps"] as? Int == 15)
        #expect(start["bitrate"] as? Int == 1200)
        #expect(start["maxWidth"] as? Int == 1280)
        #expect(start["quality"] as? Int == 65)
    }

    @Test func clipboardWirePayloadsMatchTheSharedContract() throws {
        let set = DesktopClipboardRequest.set("你好")
        #expect(set["type"] as? String == "clipboard_set")
        #expect(set["text"] as? String == "你好")
        #expect(DesktopClipboardRequest.get["type"] as? String == "clipboard_get")
        #expect(JSONSerialization.isValidJSONObject(set))
        #expect(JSONSerialization.isValidJSONObject(DesktopClipboardRequest.get))
    }

    @Test func clipboardSyncStateDeduplicatesEchoesAndEmptyText() {
        var state = DesktopClipboardSyncState()
        let empty = state.acceptHostText("")
        #expect(!empty)
        let first = state.acceptHostText("first")
        #expect(first)
        let duplicate = state.acceptHostText("first")
        #expect(!duplicate, "identical host text is not re-applied")
        state.didPush("typed")
        let echo = state.acceptHostText("typed")
        #expect(!echo, "an echo of what we pushed is not a host copy")
        let second = state.acceptHostText("second")
        #expect(second)
        state.forgetLocalCopy()
        let again = state.acceptHostText("second")
        #expect(again, "a local copy should not block the next host sync")
        state.reset()
        #expect(state.lastSyncedText == nil && state.lastPushedText == nil)
    }
}

struct DesktopPointerAndGestureTests {
    @Test func pointerCoalescerFlushesAtSixtyHertz() {
        #expect(DesktopPointerCoalescer.frameInterval <= 0.017, "60 Hz means <= 16.7ms")
        #expect(DesktopSocket.pointerFlushMilliseconds <= 17, "the socket scheduler flushes every 16ms")
        #expect(abs(DesktopPointerCoalescer.frameInterval - 1.0 / 60) < 1e-9)
        // The timestamped API keeps the legacy 30Hz default; the socket opts into 60Hz.
        #expect(DesktopPointerCoalescer().interval == DesktopPointerCoalescer.defaultInterval)

        var coalescer = DesktopPointerCoalescer(interval: DesktopPointerCoalescer.frameInterval)
        let first = DesktopInputMessage.pointer(display: "A", u: 0, v: 0)
        let second = DesktopInputMessage.pointer(display: "A", u: 0.5, v: 0.5)
        let immediate = coalescer.offer(first, at: 0)
        #expect(immediate == first)
        // 15ms later is still inside a 60Hz window; 16.7ms is the next frame.
        let tooEarly = coalescer.offer(second, at: 0.015)
        #expect(tooEarly == nil)
        let nextFrame = coalescer.flush(at: 0.017)
        #expect(nextFrame == second)
        let held = coalescer.offer(first, at: 0.030)
        #expect(held == nil)
        let stillHeld = coalescer.flush(at: 0.0335)
        #expect(stillHeld == nil)
        let released = coalescer.flush(at: 0.034)
        #expect(released == first)
        // Invalid intervals fall back to the default rather than dividing by zero.
        #expect(DesktopPointerCoalescer(interval: 0).interval == DesktopPointerCoalescer.defaultInterval)
        #expect(DesktopPointerCoalescer(interval: CGFloat.nan).interval == DesktopPointerCoalescer.defaultInterval)
    }

    @Test func middleMouseButtonUsesLowercaseWireToken() {
        #expect(DesktopMouseButton.middle.wire == "middle")
        #expect(DesktopMouseButton.left.wire == "left")
        #expect(DesktopMouseButton.right.wire == "right")
        let click = DesktopInputMessage.click(display: "A", button: DesktopMouseButton.middle.wire, count: 1)
        #expect(click.json["button"] as? String == "middle")
        let button = DesktopInputMessage.button(button: DesktopMouseButton.middle.wire, down: true)
        #expect(button.json["button"] as? String == "middle")
        #expect(button.json["down"] as? Bool == true)
    }

    @Test func dragLockSendsOnePressAndOneRelease() {
        var lock = DesktopDragLockState()
        #expect(!lock.isLocked)
        let press = lock.setLocked(true)
        #expect(press == [.button(button: "left", down: true)])
        #expect(lock.isLocked)
        // Re-asserting the same state never double-sends.
        let repeated = lock.setLocked(true)
        #expect(repeated.isEmpty)
        let release = lock.setLocked(false)
        #expect(release == [.button(button: "left", down: false)])
        #expect(!lock.isLocked)
        let repeatedRelease = lock.setLocked(false)
        #expect(repeatedRelease.isEmpty)
        let toggledOn = lock.toggle()
        #expect(toggledOn == [.button(button: "left", down: true)])
        let toggledOff = lock.toggle()
        #expect(toggledOff == [.button(button: "left", down: false)])
        #expect(!lock.isLocked)
    }

    @Test func dragLockHandoffReleasesTheHeldButtonExactlyOnce() {
        var lock = DesktopDragLockState()
        _ = lock.setLocked(true)
        let handoff = lock.releaseForHandoff()
        #expect(handoff == [.button(button: "left", down: false)])
        #expect(!lock.isLocked)
        let second = lock.releaseForHandoff()
        #expect(second.isEmpty)
    }

    @Test func gestureMapperNeverDoublePressesWhileDragLocked() {
        let viewport = DesktopViewport(pixelSize: CGSize(width: 1920, height: 1080), viewportSize: CGSize(width: 400, height: 225))
        var locked = DesktopGestureMapper(display: "A", mode: .direct, dragLocked: true)
        let tap = locked.messages(for: .tap(location: CGPoint(x: 200, y: 100), count: 1, fingers: 1), in: viewport)
        #expect(tap == [.pointer(display: "A", u: 0.5, v: 100.0 / 225.0)])
        let drag = locked.messages(for: .dragBegan(location: CGPoint(x: 200, y: 100)), in: viewport)
        #expect(drag.allSatisfy { if case .button = $0 { return false } else { return true } })
        _ = locked.messages(for: .dragEnded, in: viewport)
        #expect(locked.dragging == false)

        var unlocked = DesktopGestureMapper(display: "A", mode: .direct)
        let began = unlocked.messages(for: .dragBegan(location: CGPoint(x: 200, y: 100)), in: viewport)
        #expect(began.last == .button(button: "left", down: true))
        let ended = unlocked.messages(for: .dragEnded, in: viewport)
        #expect(ended == [.button(button: "left", down: false)])
    }

    @Test func scrollMomentumDecaysAndStopsBelowThreshold() {
        var momentum = DesktopScrollMomentum()
        #expect(!momentum.isMoving)
        let idle = momentum.step(dt: 1.0 / 60)
        #expect(idle == .zero)
        momentum.start(velocity: CGSize(width: 0, height: -1200))
        #expect(momentum.isMoving)
        var travelled: CGFloat = 0
        var steps = 0
        while momentum.isMoving, steps < 600 {
            travelled += momentum.step(dt: 1.0 / 60).height
            steps += 1
        }
        #expect(steps > 30, "a 1200pt/s fling should glide for at least half a second")
        #expect(steps < 600, "momentum must come to rest")
        #expect(travelled < 0, "velocity is sign-flipped by the caller; model keeps direction")
        // A stalled frame is clamped so it cannot produce a giant jump.
        momentum.start(velocity: CGSize(width: 0, height: -1000))
        let clamped = momentum.step(dt: 10)
        #expect(abs(clamped.height) <= 1000 * DesktopScrollMomentum.maxFrameInterval + 0.001)
        momentum.cancel()
        #expect(!momentum.isMoving)
        let afterCancel = momentum.step(dt: 1.0 / 60)
        #expect(afterCancel == .zero)
        // Invalid decay falls back to the default rather than exploding.
        let nanDecay = DesktopScrollMomentum(decay: CGFloat.nan).decay
        #expect(nanDecay == DesktopScrollMomentum.defaultDecay)
        let hugeDecay = DesktopScrollMomentum(decay: 2).decay
        #expect(hugeDecay == 0.999)
    }
}

struct DesktopCanvasContentModeTests {
    private let bounds = CGSize(width: 844, height: 390) // landscape phone
    private let wide = CGSize(width: 1920, height: 1080)
    private let tall = CGSize(width: 1080, height: 1920)

    @Test func fitLetterboxesAndFillCovers() {
        let fit = DesktopCanvasContentMode.fit.scale(for: bounds, imageSize: wide)
        let fill = DesktopCanvasContentMode.fill.scale(for: bounds, imageSize: wide)
        #expect(abs(fit - 390.0 / 1080.0) < 1e-9)
        #expect(abs(fill - 844.0 / 1920.0) < 1e-9)
        #expect(fill > fit)
        let fitRect = CGRect(x: 0, y: 0, width: wide.width * fit, height: wide.height * fit)
        #expect(fitRect.width <= bounds.width + 0.001 && fitRect.height <= bounds.height + 0.001)
        let fillRect = CGRect(x: 0, y: 0, width: wide.width * fill, height: wide.height * fill)
        #expect(fillRect.width >= bounds.width - 0.001 && fillRect.height >= bounds.height - 0.001)
    }

    @Test func fillCropsOnlyTheOverflowingAxis() {
        let visible = DesktopCanvasContentMode.fill.visibleFraction(for: bounds, imageSize: wide)
        #expect(visible.width == 1)
        // 844x390 is wider than 16:9, so fill crops the vertical axis only.
        #expect(visible.height < 1 && visible.height > 0.4)
        #expect(abs(visible.height - 390.0 / (1080.0 * (844.0 / 1920.0))) < 1e-9)
        let fit = DesktopCanvasContentMode.fit.visibleFraction(for: bounds, imageSize: wide)
        #expect(abs(fit.width - 1) < 1e-9 && abs(fit.height - 1) < 1e-9)
        // Portrait phone (0.462:1) is narrower than the tall image (0.5625:1):
        // fill scales by height and crops width.
        let portraitFill = DesktopCanvasContentMode.fill.visibleFraction(for: CGSize(width: 390, height: 844), imageSize: tall)
        #expect(abs(portraitFill.height - 1) < 1e-9)
        #expect(portraitFill.width < 1 && portraitFill.width > 0.8)
        // Rotating to landscape flips the cropped axis.
        let landscapeFill = DesktopCanvasContentMode.fill.visibleFraction(for: CGSize(width: 844, height: 390), imageSize: tall)
        #expect(abs(landscapeFill.width - 1) < 1e-9)
        #expect(landscapeFill.height < 1)
    }

    @Test func degenerateGeometryNeverDividesByZero() {
        #expect(DesktopCanvasContentMode.fill.scale(for: .zero, imageSize: wide) == 1)
        #expect(DesktopCanvasContentMode.fit.scale(for: bounds, imageSize: .zero) == 1)
        #expect(DesktopCanvasContentMode.fill.visibleFraction(for: .zero, imageSize: wide) == .zero)
    }

    @Test func viewportFillKeepsEveryTapInsideTheImageAndMapsToNormalizedEdges() {
        var fill = DesktopLocalViewport(contentMode: .fill)
        let frame = CGRect(origin: .zero, size: bounds)
        let rect = fill.imageRect(in: frame, imageSize: wide)
        // Landscape phone (2.16:1) is wider than the 16:9 image: fill matches
        // width exactly and overflows vertically.
        #expect(abs(rect.width - bounds.width) < 1e-6, "fill matches the wide axis exactly")
        #expect(rect.minY < 0 && rect.maxY > bounds.height, "fill overflows vertically")
        let center = fill.normalized(CGPoint(x: bounds.width / 2, y: bounds.height / 2), in: frame, imageSize: wide)
        #expect(center == CGPoint(x: 0.5, y: 0.5))
        // The cropped top row is not tappable, so a tap at y=0 maps past the visible crop edge.
        let top = fill.normalized(CGPoint(x: bounds.width / 2, y: 0), in: frame, imageSize: wide)
        #expect(top != nil)
        #expect((top?.y ?? 0) > 0.05)
        #expect((top?.x ?? 0) == 0.5)
        let fit = DesktopLocalViewport(contentMode: .fit)
        let letterbox = fit.normalized(CGPoint(x: 0, y: bounds.height / 2), in: frame, imageSize: wide)
        #expect(letterbox == nil, "fit keeps letterbox taps rejected")
        // Pan is clamped to the overflow so the image can never slide off screen.
        fill.pan = CGSize(width: 10_000, height: 10_000)
        fill.constrain(in: frame, imageSize: wide)
        #expect(abs(fill.pan.width) < 0.001)
        #expect(abs(fill.pan.height - (rect.height - bounds.height) / 2) < 0.001)
    }

    @Test func quickZoomTogglesBetweenOneAndTwoPointTwo() {
        var viewport = DesktopLocalViewport()
        let frame = CGRect(origin: .zero, size: bounds)
        let zoomedIn = viewport.toggleQuickZoom(around: CGPoint(x: 100, y: 100), in: frame, imageSize: wide)
        #expect(zoomedIn == DesktopLocalViewport.quickZoomToggle)
        #expect(viewport.zoom == 2.2)
        let zoomedOut = viewport.toggleQuickZoom(around: CGPoint(x: 100, y: 100), in: frame, imageSize: wide)
        #expect(zoomedOut == 1)
        #expect(viewport.zoom == 1)
        #expect(viewport.pan == .zero)
    }

    @Test func contentModeToggleAndTitlesArePaired() {
        #expect(DesktopCanvasContentMode.fit.toggled == .fill)
        #expect(DesktopCanvasContentMode.fill.toggled == .fit)
        #expect(!DesktopCanvasContentMode.fit.title.isEmpty)
        #expect(!DesktopCanvasContentMode.fill.title.isEmpty)
        #expect(DesktopCanvasContentMode.fit.title != DesktopCanvasContentMode.fill.title)
    }
}

struct DesktopFullscreenPolicyTests {
    @Test func landscapeAutoFullscreenRespectsExplicitExit() {
        var state = DesktopFullscreenAutomationState()
        let portrait = state.evaluate(isLandscape: false, isFullscreen: false, userExitedFullscreen: false)
        #expect(!portrait)
        let landscape = state.evaluate(isLandscape: true, isFullscreen: false, userExitedFullscreen: false)
        #expect(landscape)
        let already = state.evaluate(isLandscape: true, isFullscreen: true, userExitedFullscreen: false)
        #expect(!already, "already fullscreen")
        // User exits fullscreen while still in landscape: must not fight them.
        let exited = state.evaluate(isLandscape: true, isFullscreen: false, userExitedFullscreen: true)
        #expect(!exited)
        #expect(state.optedOutForLandscape)
        let parked = state.evaluate(isLandscape: true, isFullscreen: false, userExitedFullscreen: false)
        #expect(!parked)
        // Rotating back to portrait clears the opt-out for the next landscape visit.
        let backToPortrait = state.evaluate(isLandscape: false, isFullscreen: false, userExitedFullscreen: false)
        #expect(!backToPortrait)
        #expect(!state.optedOutForLandscape)
        let again = state.evaluate(isLandscape: true, isFullscreen: false, userExitedFullscreen: false)
        #expect(again)
    }

    @Test func floatingBallSnapsToTheNearestEdgeAndStaysOnScreen() {
        let size = CGSize(width: 844, height: 390)
        let radius = DesktopFloatingBallLayout.diameter / 2
        let left = DesktopFloatingBallLayout.snappedCenter(for: CGPoint(x: 40, y: 100), in: size)
        #expect(left.x == DesktopFloatingBallLayout.edgeInset + radius)
        let right = DesktopFloatingBallLayout.snappedCenter(for: CGPoint(x: 700, y: 100), in: size)
        #expect(right.x == size.width - DesktopFloatingBallLayout.edgeInset - radius)
        #expect(DesktopFloatingBallLayout.isTrailing(right, in: size))
        #expect(!DesktopFloatingBallLayout.isTrailing(left, in: size))
        let clampedTop = DesktopFloatingBallLayout.snappedCenter(for: CGPoint(x: 700, y: -500), in: size)
        #expect(clampedTop.y == radius + DesktopFloatingBallLayout.edgeInset)
        let clampedBottom = DesktopFloatingBallLayout.snappedCenter(for: CGPoint(x: 700, y: 5000), in: size)
        #expect(clampedBottom.y == size.height - radius - DesktopFloatingBallLayout.edgeInset)
        let nan = DesktopFloatingBallLayout.snappedCenter(for: CGPoint(x: CGFloat.nan, y: CGFloat.nan), in: size)
        #expect(nan.x == right.x)
        #expect(nan.y == size.height / 2)
        let degenerate = CGPoint(x: 1, y: 2)
        let untouched = DesktopFloatingBallLayout.snappedCenter(for: degenerate, in: .zero)
        #expect(untouched == degenerate)
    }
}
