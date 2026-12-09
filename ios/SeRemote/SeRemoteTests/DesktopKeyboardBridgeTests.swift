import Foundation
import Testing
@testable import SeRemote

/// Native iOS system IME bridge gating and Chinese Pinyin composition buffer tests.
@Suite("Desktop keyboard bridge & IME")
struct DesktopKeyboardBridgeTests {
    private let sentinel = DesktopKeyboardCommitBuffer.sentinel
    private let none = DesktopModifiers()

    @Test func switchKeyboardModeArmsControlBeforeOpeningPhoneKeyboard() {
        var armed = false
        let accepted = DesktopKeyboardBridgePolicy.switchMode(to: .phone) {
            armed = true
            return true
        }
        #expect(armed)
        #expect(accepted?.mode == .phone)
        #expect(accepted?.keyboardVisible == true)

        var deniedArmed = false
        let rejected = DesktopKeyboardBridgePolicy.switchMode(to: .phone) {
            deniedArmed = true
            return false
        }
        #expect(deniedArmed)
        #expect(rejected == nil)
    }

    @Test func portraitAndFullscreenBridgesNeverCompeteForFirstResponder() {
        // Portrait active when phone mode + visible + input accepted + not fullscreen.
        #expect(DesktopKeyboardBridgePolicy.portraitBridgeActive(
            keyboardVisible: true, mode: .phone, acceptsInput: true, fullscreenPresented: false
        ))
        // Fullscreen disables portrait bridge while enabling fullscreen bridge.
        #expect(!DesktopKeyboardBridgePolicy.portraitBridgeActive(
            keyboardVisible: true, mode: .phone, acceptsInput: true, fullscreenPresented: true
        ))
        #expect(DesktopKeyboardBridgePolicy.fullscreenBridgeActive(
            keyboardVisible: true, mode: .phone, acceptsInput: true
        ))
        // Control disabled or computer mode keeps both bridges inactive.
        #expect(!DesktopKeyboardBridgePolicy.portraitBridgeActive(
            keyboardVisible: true, mode: .phone, acceptsInput: false, fullscreenPresented: false
        ))
        #expect(!DesktopKeyboardBridgePolicy.portraitBridgeActive(
            keyboardVisible: true, mode: .computer, acceptsInput: true, fullscreenPresented: false
        ))
    }

    @Test func chinesePinyinMarkedTextIsPreservedAndCommittedOnce() {
        // Composing Pinyin ("ni hao"): markedTextRange != nil must emit nothing and not reset text.
        let composing = DesktopKeyboardCommitBuffer.processTextChange(
            text: "\(sentinel)ni hao",
            hasMarkedText: true,
            inputEnabled: true,
            modifiers: none
        )
        #expect(composing.messages.isEmpty)
        #expect(composing.resetText == nil)

        // User picks Chinese candidate "你好": markedTextRange clears and text commits once.
        let committed = DesktopKeyboardCommitBuffer.processTextChange(
            text: "\(sentinel)你好",
            hasMarkedText: false,
            inputEnabled: true,
            modifiers: none
        )
        #expect(committed.messages == [.text("你好")])
        #expect(committed.resetText == sentinel)

        // Post-reset sentinel-only callback must not duplicate sends.
        let idle = DesktopKeyboardCommitBuffer.processTextChange(
            text: sentinel,
            hasMarkedText: false,
            inputEnabled: true,
            modifiers: none
        )
        #expect(idle.messages.isEmpty)
        #expect(idle.resetText == nil)
    }

    @Test func plainTextEnterTabAndDisabledInputAreHandledCleanly() {
        let plain = DesktopKeyboardCommitBuffer.processTextChange(
            text: "\(sentinel)hello",
            hasMarkedText: false,
            inputEnabled: true,
            modifiers: none
        )
        #expect(plain.messages == [.text("hello")])
        #expect(plain.resetText == sentinel)

        let enter = DesktopKeyboardCommitBuffer.processTextChange(
            text: "\(sentinel)\n",
            hasMarkedText: false,
            inputEnabled: true,
            modifiers: none
        )
        #expect(enter.messages == [
            .key(code: "Enter", down: true, modifiers: none),
            .key(code: "Enter", down: false, modifiers: none),
        ])
        #expect(enter.resetText == sentinel)

        let disabled = DesktopKeyboardCommitBuffer.processTextChange(
            text: "\(sentinel)你好",
            hasMarkedText: false,
            inputEnabled: false,
            modifiers: none
        )
        #expect(disabled.messages.isEmpty)
        #expect(disabled.resetText == sentinel)
    }

    @Test func backspaceDeletesMarkedCompositionLocallyAndSendsHostBackspaceWhenIdle() {
        let composing = DesktopKeyboardCommitBuffer.processDeleteBackward(
            hasMarkedText: true,
            inputEnabled: true,
            modifiers: none
        )
        #expect(composing.shouldCallSuper)
        #expect(composing.messages.isEmpty)
        #expect(!composing.ensureSentinel)

        let idle = DesktopKeyboardCommitBuffer.processDeleteBackward(
            hasMarkedText: false,
            inputEnabled: true,
            modifiers: none
        )
        #expect(!idle.shouldCallSuper)
        #expect(idle.messages == [
            .key(code: "Backspace", down: true, modifiers: none),
            .key(code: "Backspace", down: false, modifiers: none),
        ])
        #expect(idle.ensureSentinel)

        let disabled = DesktopKeyboardCommitBuffer.processDeleteBackward(
            hasMarkedText: false,
            inputEnabled: false,
            modifiers: none
        )
        #expect(!disabled.shouldCallSuper)
        #expect(disabled.messages.isEmpty)
    }

    @Test func switcherPopoverSuppressesEndEditingDismissalAndRefocusesOnClose() {
        // While the keyboard switcher popover is open, UIKit's textViewDidEndEditing
        // must NOT clear logical keyboard visibility or fight the popover for focus.
        #expect(!DesktopKeyboardBridgeDismissalPolicy.shouldDismissOnEndEditing(preserveVisibilityOnEndEditing: true))
        #expect(!DesktopKeyboardBridgeDismissalPolicy.shouldHideKeyboard(
            currentMode: .phone, fullscreenPresented: false, switcherPresented: true
        ))
        #expect(!DesktopKeyboardBridgeDismissalPolicy.shouldRequestFocus(
            enabled: true, visible: true, preserveVisibilityOnEndEditing: true
        ))

        // Once the switcher popover dismisses while remaining in `.phone` mode,
        // normal dismissal handling resumes and focus is requested again automatically.
        #expect(DesktopKeyboardBridgeDismissalPolicy.shouldDismissOnEndEditing(preserveVisibilityOnEndEditing: false))
        #expect(DesktopKeyboardBridgeDismissalPolicy.shouldHideKeyboard(
            currentMode: .phone, fullscreenPresented: false, switcherPresented: false
        ))
        #expect(DesktopKeyboardBridgeDismissalPolicy.shouldRequestFocus(
            enabled: true, visible: true, preserveVisibilityOnEndEditing: false
        ))

        // Switching to `.computer` or handing off to fullscreen still ignores phone resign callbacks.
        #expect(!DesktopKeyboardBridgeDismissalPolicy.shouldHideKeyboard(
            currentMode: .computer, fullscreenPresented: false, switcherPresented: false
        ))
        #expect(!DesktopKeyboardBridgeDismissalPolicy.shouldHideKeyboard(
            currentMode: .phone, fullscreenPresented: true, switcherPresented: false
        ))
    }
}
