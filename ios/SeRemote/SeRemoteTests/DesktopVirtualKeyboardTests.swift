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
            case .modifier, .capsLock, .toggleFunctionLayer, .arrowCluster:
                break
            }
        }
        // Explicitly verify all 4 arrow cluster keys match the host contract.
        #expect(DesktopVirtualKeyboardCatalog.arrowClusterKeys.map(\.action) == [
            .key(code: "ArrowLeft", shiftedText: nil, repeatable: true),
            .key(code: "ArrowUp", shiftedText: nil, repeatable: true),
            .key(code: "ArrowDown", shiftedText: nil, repeatable: true),
            .key(code: "ArrowRight", shiftedText: nil, repeatable: true),
        ])
    }

    @Test func capsLockTogglesShiftLockLocallyWithoutEmittingWireCapsLock() {
        var state = DesktopVirtualKeyboardState()
        let capsKey = DesktopVirtualKey(id: "mod.capsLock", label: "⇪", action: .capsLock)

        // First tap locks shift locally with zero wire messages (host parse_key has no CapsLock).
        let first = DesktopVirtualKeyboardCatalog.synthesizeInput(for: capsKey, state: &state)
        #expect(first.isEmpty)
        #expect(state.shift == .locked)

        // Locked shift persists across multiple letter presses.
        let keyA = DesktopVirtualKey(label: "a", shiftedLabel: "A", action: .key(code: "a"))
        let aOut = DesktopVirtualKeyboardCatalog.synthesizeInput(for: keyA, state: &state)
        #expect(aOut == [
            .key(code: "a", down: true, modifiers: DesktopModifiers(shift: true)),
            .key(code: "a", down: false, modifiers: DesktopModifiers(shift: true)),
        ])
        #expect(state.shift == .locked)

        // Second tap unlocks shift.
        let second = DesktopVirtualKeyboardCatalog.synthesizeInput(for: capsKey, state: &state)
        #expect(second.isEmpty)
        #expect(state.shift == .off)
    }

    @Test func macAnsiMainLayoutMatchesPhysicalKeyOrderAndStagger() {
        // Esc is pinned at top-left, never in bottom row.
        #expect(DesktopVirtualKeyboardCatalog.escapeKey.action == .key(code: "Escape"))
        #expect(DesktopVirtualKeyboardCatalog.escapeKey.label == "esc")

        for isWide in [false, true] {
            let rows = DesktopVirtualKeyboardCatalog.mainRows(isWide: isWide)
            #expect(rows == DesktopVirtualKeyboardCatalog.deckMainRows(isWide: isWide))
            #expect(rows.count == 5)

            // Every row must have distinct key IDs so SwiftUI ForEach never collides.
            for row in rows {
                let ids = row.map(\.id)
                #expect(Set(ids).count == ids.count, "Duplicate key IDs in row (isWide=\(isWide)): \(ids)")
            }

            // Row 1: ` 1..0 - = ⌫ (Backspace at top-right with weight 1.45)
            let row1 = rows[0]
            #expect(row1.first?.label == "`")
            #expect(row1.first?.shiftedLabel == "~")
            #expect(row1.last?.action == .key(code: "Backspace", shiftedText: nil, repeatable: true))
            #expect(row1.last?.widthWeight == 1.45)
            #expect(row1.count == 14)

            // Row 2: ⇥ Q..P [ ] (wide adds \)
            let row2 = rows[1]
            #expect(row2.first?.action == .key(code: "Tab"))
            #expect(row2.first?.widthWeight == 1.35)
            let row2Labels = row2.map(\.label)
            #expect(Array(row2Labels[1...10]) == ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"])
            #expect(row2Labels.contains("["))
            #expect(row2Labels.contains("]"))
            #expect(row2Labels.contains("\\") == isWide)

            // Row 3 (Home): ⇪ A..L ; (wide adds ') ↩ (Enter at home-right with accent)
            let row3 = rows[2]
            #expect(row3.first?.action == .capsLock)
            #expect(row3.first?.widthWeight == 1.55)
            let row3Labels = row3.map(\.label)
            #expect(Array(row3Labels[1...9]) == ["a", "s", "d", "f", "g", "h", "j", "k", "l"])
            #expect(row3Labels.contains(";"))
            #expect(row3Labels.contains("'") == isWide)
            #expect(row3.last?.action == .key(code: "Enter"))
            #expect(row3.last?.widthWeight == 1.65)
            #expect(row3.last?.isAccentKey == true)
            // Caps Lock wider than Tab ensures A sits staggered to the right of Q.
            #expect((row3.first?.widthWeight ?? 0) > (row2.first?.widthWeight ?? 0))

            // Row 4 (Shift): ⇧ Z..M , . / ⇧ (punctuation , . / always present)
            let row4 = rows[3]
            #expect(row4.first?.action == .modifier(.shift))
            #expect(row4.first?.widthWeight == 1.8)
            let row4Labels = row4.map(\.label)
            #expect(Array(row4Labels[1...7]) == ["z", "x", "c", "v", "b", "n", "m"])
            #expect(Array(row4Labels[8...10]) == [",", ".", "/"])
            #expect(row4.last?.action == .modifier(.shift))
            #expect(row4.last?.widthWeight == (isWide ? 1.4 : 1.2))

            // Row 5 (Bottom Mac row): fn ⌃ ⌥ ⌘ space ⌘ [⌥] + inverted-T arrow cluster (no Esc)
            let row5 = rows[4]
            #expect(!row5.contains(where: { $0.action == .key(code: "Escape") }))
            if isWide {
                #expect(row5.map(\.action) == [
                    .toggleFunctionLayer,
                    .modifier(.control),
                    .modifier(.alt),
                    .modifier(.meta),
                    .key(code: "Space", shiftedText: nil, repeatable: true),
                    .modifier(.meta),
                    .modifier(.alt),
                    .arrowCluster,
                ])
            } else {
                #expect(row5.map(\.action) == [
                    .toggleFunctionLayer,
                    .modifier(.control),
                    .modifier(.alt),
                    .modifier(.meta),
                    .key(code: "Space", shiftedText: nil, repeatable: true),
                    .modifier(.meta),
                    .arrowCluster,
                ])
            }
            let spaceKey = row5.first(where: { $0.id == "key.space" })
            #expect((spaceKey?.widthWeight ?? 0) >= 3.4 && (spaceKey?.widthWeight ?? 0) <= 4.0)
        }
    }

    @Test func functionLayerIncludesFKeysFullSymbolsNavAndMacBottomRow() {
        let fnRows = DesktopVirtualKeyboardCatalog.functionRows(isWide: false)
        #expect(fnRows.count == 5)
        #expect(fnRows[0].map(\.label) == ["F1", "F2", "F3", "F4", "F5", "F6"])
        #expect(fnRows[1].map(\.label) == ["F7", "F8", "F9", "F10", "F11", "F12"])
        let symbolLabels = fnRows[2].map(\.label)
        #expect(symbolLabels.contains("`"))
        #expect(symbolLabels.contains("\\"))
        #expect(symbolLabels.contains("'"))
        #expect(fnRows[2].last?.action == .key(code: "Delete", shiftedText: nil, repeatable: true))
        let navCodes = fnRows[3].compactMap { key -> String? in
            if case let .key(code, _, _) = key.action { return code }
            return nil
        }
        #expect(navCodes.contains("Home"))
        #expect(navCodes.contains("End"))
        #expect(navCodes.contains("PageUp"))
        #expect(navCodes.contains("PageDown"))
        #expect(fnRows[4].first?.action == .toggleFunctionLayer)
        #expect(fnRows[4].last?.action == .arrowCluster)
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
            (.hd, 60, 8000, 2560, 88),
            (.original, 60, 14000, 3840, 95),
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

// MARK: - Phase 2: HEVC, zero-copy frames, ABR stats, edge-switch roaming

struct DesktopHEVCPacketTests {
    private func header(type: String, key: Bool, ps: [Int], len: Int, seq: UInt64 = 1) -> [String: Any] {
        ["type": type, "display": "display-1", "seq": seq, "w": 1280, "h": 720,
         "key": key, "ps": ps, "len": len]
    }

    private func wire(_ header: [String: Any], parameterSets: [Data], sample: Data) -> Data {
        let headerData = (try? JSONSerialization.data(withJSONObject: header)) ?? Data()
        var data = Data()
        let length = UInt32(headerData.count)
        data.append(contentsOf: [
            UInt8((length >> 24) & 0xff), UInt8((length >> 16) & 0xff),
            UInt8((length >> 8) & 0xff), UInt8(length & 0xff),
        ])
        data.append(headerData)
        parameterSets.forEach { data.append($0) }
        data.append(sample)
        return data
    }

    private func avcc(_ bytes: [UInt8]) -> Data {
        var data = Data()
        let length = UInt32(bytes.count)
        data.append(contentsOf: [
            UInt8((length >> 24) & 0xff), UInt8((length >> 16) & 0xff),
            UInt8((length >> 8) & 0xff), UInt8(length & 0xff),
        ])
        data.append(contentsOf: bytes)
        return data
    }

    @Test func hevcKeyframeCarriesVpsSpsPps() throws {
        let vps = Data([0x40, 0x01, 0x0c])
        let sps = Data([0x42, 0x01, 0x01])
        let pps = Data([0x44, 0x01])
        let sample = avcc([0x26, 0x01, 0xaf])
        let data = wire(header(type: "hevc", key: true, ps: [vps.count, sps.count, pps.count], len: sample.count),
                        parameterSets: [vps, sps, pps], sample: sample)
        let packet = try DesktopH264Packet.decode(data)
        #expect(packet.codec == .hevc)
        #expect(packet.isKey)
        #expect(packet.parameterSets == [vps, sps, pps])
        #expect(packet.sample == sample)
    }

    @Test func hevcDeltaHasNoParameterSets() throws {
        let sample = avcc([0x02, 0x01, 0xd0])
        let data = wire(header(type: "hevc", key: false, ps: [], len: sample.count, seq: 9),
                        parameterSets: [], sample: sample)
        let packet = try DesktopH264Packet.decode(data)
        #expect(packet.codec == .hevc)
        #expect(!packet.isKey)
        #expect(packet.parameterSets.isEmpty)
        #expect(packet.seq == 9)
    }

    @Test func hevcRejectsMissingThirdParameterSet() {
        // A HEVC key frame with only VPS+SPS must be rejected, not decoded.
        let vps = Data([0x40, 0x01])
        let sps = Data([0x42, 0x01])
        let sample = avcc([0x26, 0x01])
        let data = wire(header(type: "hevc", key: true, ps: [vps.count, sps.count], len: sample.count),
                        parameterSets: [vps, sps], sample: sample)
        #expect(throws: DesktopProtocolError.invalidPacket) { try DesktopH264Packet.decode(data) }
    }

    @Test func h264StillRejectsThreeParameterSets() {
        let sets = [Data([0x67]), Data([0x68]), Data([0x41])]
        let sample = avcc([0x65])
        let data = wire(header(type: "h264", key: true, ps: sets.map(\.count), len: sample.count),
                        parameterSets: sets, sample: sample)
        #expect(throws: DesktopProtocolError.invalidPacket) { try DesktopH264Packet.decode(data) }
    }

    @Test func h264PacketCarriesCodecTag() throws {
        let sps = Data([0x67, 0x42])
        let pps = Data([0x68, 0xce])
        let sample = avcc([0x65, 0x88])
        let data = wire(header(type: "h264", key: true, ps: [sps.count, pps.count], len: sample.count),
                        parameterSets: [sps, pps], sample: sample)
        let packet = try DesktopH264Packet.decode(data)
        #expect(packet.codec == .h264)
        #expect(packet.parameterSets.count == 2)
    }
}

struct DesktopCodecFallbackTests {
    @Test func hevcWinsThenH264ThenJPEG() {
        let hevc = DesktopCodec(wire: "hevc")
        let h264 = DesktopCodec(wire: "h264")
        let unknown = DesktopCodec(wire: "av1")
        #expect(hevc == .hevc)
        #expect(h264 == .h264)
        #expect(unknown == .jpeg)
        #expect(DesktopCodec(wire: nil) == .jpeg)

        // Tier 1: host advertises HEVC and the device can hardware-decode it.
        let startHEVC = DesktopStartRequest.message(display: "d1", codecs: ["jpeg", "h264", "hevc"],
                                                    h264Available: true, hevcAvailable: true)
        #expect(startHEVC["codec"] as? String == "hevc")
        #expect(startHEVC["fps"] as? Int == 30)
        #expect(startHEVC["bitrate"] as? Int == 4000)

        // Tier 2: HEVC unavailable -> H.264.
        let startH264 = DesktopStartRequest.message(display: "d1", codecs: ["jpeg", "h264", "hevc"],
                                                    h264Available: true, hevcAvailable: false)
        #expect(startH264["codec"] as? String == "h264")

        // Tier 3: neither video codec -> legacy JPEG request with no codec key.
        let startJPEG = DesktopStartRequest.message(display: "d1", codecs: ["jpeg", "hevc"],
                                                    h264Available: false, hevcAvailable: false)
        #expect(startJPEG["codec"] == nil)
        #expect(startJPEG["fps"] as? Int == 3)
        #expect(Set(startJPEG.keys) == ["type", "display", "fps", "maxWidth", "quality"])

        // A host that never advertises HEVC is never asked for it.
        let noHEVC = DesktopStartRequest.message(display: "d1", codecs: ["jpeg", "h264"],
                                                 h264Available: true, hevcAvailable: true)
        #expect(noHEVC["codec"] as? String == "h264")
    }

    @Test func metaCarriesOptionalCursorHiddenFlag() throws {
        let legacy = try JSONDecoder().decode(DesktopStreamMeta.self, from: Data(#"{"codec":"h264"}"#.utf8))
        #expect(legacy.cursorHidden == nil, "old hosts omit the cursor flag")
        let hevc = try JSONDecoder().decode(
            DesktopStreamMeta.self,
            from: Data(#"{"codec":"hevc","cursorHidden":true}"#.utf8))
        #expect(hevc.codec == .hevc)
        #expect(hevc.cursorHidden == true)
    }
}

struct DesktopDisplayTopologyTests {
    private func display(_ id: String, x: Double, y: Double, w: Int, h: Int, scale: Double) -> DesktopDisplay {
        DesktopDisplay(id: id, name: id, pixelWidth: w, pixelHeight: h, scale: scale,
                       originX: x, originY: y, isPrimary: id == "primary")
    }

    @Test func sideBySideMonitorsMapProportionallyAcrossTheSharedEdge() {
        // Retina 2x MacBook (960x540 pt) with a 1x 1920x1080 external to its right.
        let topology = DesktopDisplayTopology(displays: [
            display("primary", x: 0, y: 0, w: 1920, h: 1080, scale: 2),
            display("external", x: 960, y: 0, w: 1920, h: 1080, scale: 1),
        ])
        #expect(topology.isTraversable)
        #expect(topology.rect(for: "primary") == CGRect(x: 0, y: 0, width: 960, height: 540))

        let right = topology.adjacentDisplay(from: "primary", u: 1, v: 0.5, pushingTo: .right)
        #expect(right?.id == "external")
        #expect(abs((right?.u ?? 0) - 0.02) < 1e-9, "lands just inside the target's left edge")
        // Global y = 0 + 0.5 * 540 = 270 -> 270 / 1080 = 0.25.
        #expect(abs((right?.v ?? 0) - 0.25) < 1e-9)

        let left = topology.adjacentDisplay(from: "external", u: 0, v: 0.5, pushingTo: .left)
        #expect(left?.id == "primary")
        #expect(abs((left?.u ?? 0) - 0.98) < 1e-9, "lands just inside the target's right edge")
    }

    @Test func negativeOriginMonitorIsFoundToTheLeft() {
        // A display placed to the left of the primary has a negative x origin.
        let topology = DesktopDisplayTopology(displays: [
            display("primary", x: 0, y: 0, w: 1440, h: 900, scale: 2),
            display("left", x: -1920, y: 0, w: 1920, h: 1080, scale: 1),
        ])
        let left = topology.adjacentDisplay(from: "primary", u: 0, v: 0.4, pushingTo: .left)
        #expect(left?.id == "left")
        #expect(abs((left?.u ?? 0) - 0.98) < 1e-9)
        // Global y = 0.4 * 450 = 180 -> 180 / 1080 = 0.1666...
        #expect(abs((left?.v ?? 0) - 180.0 / 1080.0) < 1e-9)
        // Nothing touches the right edge, so a right push finds no neighbour.
        #expect(topology.adjacentDisplay(from: "primary", u: 1, v: 0.4, pushingTo: .right) == nil)
    }

    @Test func verticallyStackedMonitorsLandInsideOppositeEdges() {
        let topology = DesktopDisplayTopology(displays: [
            display("primary", x: 0, y: 0, w: 1920, h: 1080, scale: 2),
            display("below", x: 0, y: 540, w: 1920, h: 1080, scale: 1),
            display("above", x: 0, y: -540, w: 1920, h: 540, scale: 1),
        ])
        let below = topology.adjacentDisplay(from: "primary", u: 0.5, v: 1, pushingTo: .bottom)
        #expect(below?.id == "below")
        #expect(abs((below?.v ?? 0) - 0.98) < 1e-9, "lands near the target's top edge")
        #expect(abs((below?.u ?? 0) - 0.25) < 1e-9)

        let above = topology.adjacentDisplay(from: "primary", u: 0.25, v: 0, pushingTo: .top)
        #expect(above?.id == "above")
        #expect(abs((above?.v ?? 0) - 0.02) < 1e-9, "lands near the target's bottom edge")
        #expect(abs((above?.u ?? 0) - 0.125) < 1e-9)
    }

    @Test func mismatchedPerpendicularCoordinatesFindNoNeighbour() {
        // Two monitors touch at x but share only part of their vertical span.
        let topology = DesktopDisplayTopology(displays: [
            display("primary", x: 0, y: 0, w: 1920, h: 1080, scale: 2),
            display("high", x: 960, y: 200, w: 1920, h: 800, scale: 1),
        ])
        #expect(topology.adjacentDisplay(from: "primary", u: 1, v: 0.1, pushingTo: .right) == nil)
        let hit = topology.adjacentDisplay(from: "primary", u: 1, v: 0.9, pushingTo: .right)
        #expect(hit?.id == "high")
    }

    @Test func singleDisplayDisablesTraversalAndDegenerateScaleIsSafe() {
        let single = DesktopDisplayTopology(displays: [display("only", x: 0, y: 0, w: 1920, h: 1080, scale: 2)])
        #expect(!single.isTraversable)
        #expect(single.adjacentDisplay(from: "only", u: 1, v: 0.5, pushingTo: .right) == nil)
        let zeroScale = DesktopDisplayTopology(displays: [display("bad", x: 0, y: 0, w: 1920, h: 1080, scale: 0)])
        #expect(zeroScale.rect(for: "bad")?.width == 1920, "zero scale is clamped to 1, never divides by zero")
    }
}

struct DesktopEdgeSwitchTrackerTests {
    @Test func dwellFiresOnceAfterOneHundredTwentyMilliseconds() {
        var tracker = DesktopEdgeSwitchTracker()
        // `#expect` expands its expression into a non-mutating closure, so a
        // mutating `push` must land in a local before being asserted.
        var fired = tracker.push(.right, at: 0)
        #expect(!fired)
        fired = tracker.push(.right, at: 0.06)
        #expect(!fired)
        fired = tracker.push(.right, at: 0.12)
        #expect(fired, "continuous 120 ms push fires")
        // The 600 ms cooldown blocks immediate re-triggers.
        fired = tracker.push(.right, at: 0.2)
        #expect(!fired)
        fired = tracker.push(.right, at: 0.5)
        #expect(!fired)
        // After the cooldown the dwell re-arms instead of firing immediately.
        fired = tracker.push(.right, at: 0.75)
        #expect(!fired)
        fired = tracker.push(.right, at: 0.87)
        #expect(fired)
    }

    @Test func pullingAwayResetsTheDwellButKeepsTheCooldown() {
        var tracker = DesktopEdgeSwitchTracker()
        var fired = tracker.push(.left, at: 0)
        #expect(!fired)
        tracker.reset()
        fired = tracker.push(.left, at: 0.5)
        #expect(!fired, "a released push must restart the dwell")
        fired = tracker.push(.left, at: 0.55)
        #expect(!fired)
        fired = tracker.push(.left, at: 0.62)
        #expect(fired)
        #expect(tracker.isCoolingDown != nil)
        tracker.resetAll()
        #expect(tracker.isCoolingDown == nil)
    }

    @Test func switchingEdgeRestartsTheDwell() {
        var tracker = DesktopEdgeSwitchTracker()
        var fired = tracker.push(.right, at: 0)
        #expect(!fired)
        fired = tracker.push(.left, at: 0.06)
        #expect(!fired, "a different edge is a fresh dwell")
        fired = tracker.push(.left, at: 0.18)
        #expect(fired, "0.12s on the new edge fires")
    }

    @Test func constantsMatchTheSharedContract() {
        #expect(DesktopEdgeSwitchTracker.dwellDuration == 0.12)
        #expect(DesktopEdgeSwitchTracker.cooldownDuration == 0.60)
    }
}

struct DesktopABRStatsTests {
    @Test func payloadMatchesTheSharedWireContract() throws {
        let snapshot = DesktopReceiveStatsBox.Snapshot(
            ackedSeq: 42, receivedFrames: 30, lostFrames: 2, jitterMs: 3.6, rttMs: 0)
        let payload = DesktopReceiveStatsBox.payload(snapshot)
        #expect(payload["type"] as? String == "stats")
        #expect(payload["ackedSeq"] as? UInt64 == 42)
        #expect(payload["receivedFrames"] as? UInt64 == 30)
        #expect(payload["lostFrames"] as? UInt64 == 2)
        #expect(payload["jitterMs"] as? Int == 4, "jitter is reported rounded to whole milliseconds")
        #expect(payload["rttMs"] as? Int == 0)
        #expect(Set(payload.keys) == ["type", "ackedSeq", "lostFrames", "receivedFrames", "jitterMs", "rttMs"])
        #expect(JSONSerialization.isValidJSONObject(payload))
    }

    @Test func sequenceGapsCountLostFramesAndWindowResets() {
        let stats = DesktopReceiveStatsBox()
        _ = stats.takeWindow(rttMs: 0)
        stats.recordArrival(seq: 10, atMs: 0)
        stats.recordArrival(seq: 12, atMs: 16) // one gap: 11 lost
        let window = stats.takeWindow(rttMs: 0)
        #expect(window.receivedFrames == 2)
        #expect(window.lostFrames == 1)
        #expect(window.ackedSeq == 12)
        // The next window starts from zero counters but keeps ackedSeq.
        let next = stats.takeWindow(rttMs: 0)
        #expect(next.receivedFrames == 0)
        #expect(next.lostFrames == 0)
        #expect(next.ackedSeq == 12)
    }
}

