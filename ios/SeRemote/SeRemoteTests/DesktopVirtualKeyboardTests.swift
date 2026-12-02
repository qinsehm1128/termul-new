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
