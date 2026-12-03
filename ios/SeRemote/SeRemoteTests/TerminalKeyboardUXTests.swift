import CoreGraphics
import Foundation
import Testing
@testable import SeRemote

@Suite("Terminal keyboard UX")
struct TerminalKeyboardUXTests {
    @Test("Accessory strip leads with Esc, Tab, Ctrl and keeps the four arrows together")
    func accessoryOrder() {
        let ids = TerminalAccessoryLayout.orderedKeyIDs
        #expect(ids.prefix(3).elementsEqual(["escape", "tab", TerminalAccessoryLayout.controlID]))
        #expect(ids[3 ..< 7].elementsEqual(TerminalAccessoryLayout.arrowKeyIDs),
                "arrow cluster must stay consecutive, got \(ids[3 ..< 7])")
        #expect(ids[7] == TerminalAccessoryLayout.pasteID)
        #expect(ids.suffix(2).elementsEqual(["pageUp", "pageDown"]))
        #expect(Set(ids).count == ids.count, "no duplicate keys")

        for arrow in TerminalAccessoryLayout.arrowKeyIDs {
            #expect(TerminalAccessoryCatalog.keys.contains { $0.id == arrow })
            #expect(ids.contains(arrow))
        }
    }

    @Test("Core leading edge contains the four arrows and paste without scrolling")
    func corePrefix() {
        let core = TerminalAccessoryLayout.coreKeyIDs
        #expect(core.count == 8)
        #expect(Set(TerminalAccessoryLayout.arrowKeyIDs).isSubset(of: Set(core)))
        #expect(core.contains(TerminalAccessoryLayout.pasteID))
        #expect(core.contains(TerminalAccessoryLayout.controlID))
    }

    @Test("Marked text state follows composition then clears on commit")
    func markedTextTransitions() {
        var state = TerminalMarkedTextState()
        #expect(!state.isComposing)

        state.apply("ni")
        #expect(state.text == "ni")
        #expect(state.isComposing)

        state.apply("nihao")
        #expect(state.text == "nihao")
        #expect(state.isComposing)

        // A candidate is committed: UIKit clears the marked range.
        state.apply(nil)
        #expect(state.text.isEmpty)
        #expect(!state.isComposing)

        state.apply("")
        #expect(!state.isComposing)

        state.apply("hao")
        state.finish()
        #expect(state.text.isEmpty)
        #expect(!state.isComposing)
    }

    @Test("Keyboard rising auto-follows the cursor line once")
    func keyboardRiseAutoFollow() {
        #expect(TerminalKeyboardFollowPolicy.shouldAutoFollow(previousHeight: 0, newHeight: 336))
        #expect(TerminalKeyboardFollowPolicy.shouldAutoFollow(previousHeight: 0, newHeight: 41))
        #expect(!TerminalKeyboardFollowPolicy.shouldAutoFollow(previousHeight: 336, newHeight: 380))
        #expect(!TerminalKeyboardFollowPolicy.shouldAutoFollow(previousHeight: 0, newHeight: 20))
    }

    @Test("Height shrink pins to bottom only when the user is at the bottom")
    func bottomPinning() {
        #expect(TerminalKeyboardFollowPolicy.shouldPinToBottom(
            isScrolledBack: false, previousHeight: 400, newHeight: 300
        ))
        #expect(!TerminalKeyboardFollowPolicy.shouldPinToBottom(
            isScrolledBack: true, previousHeight: 400, newHeight: 300
        ))
        #expect(!TerminalKeyboardFollowPolicy.shouldPinToBottom(
            isScrolledBack: false, previousHeight: 300, newHeight: 300
        ))
        #expect(TerminalKeyboardFollowPolicy.pinnedBottomOffset(contentHeight: 1200, viewportHeight: 300) == 900)
        #expect(TerminalKeyboardFollowPolicy.pinnedBottomOffset(contentHeight: 200, viewportHeight: 300) == 0)
    }

    @Test("Virtual computer keyboard adapter translates keys to VT100/ANSI sequences")
    func virtualKeyboardAdapterSequences() {
        #expect(TerminalVirtualKeyboardAdapter.action(for: .text("!")) == .send("!"))
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "Escape", down: true, modifiers: .init())) == .send("\u{1b}"))
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "Escape", down: false, modifiers: .init())) == .none)
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "Enter", down: true, modifiers: .init())) == .send("\r"))
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "Backspace", down: true, modifiers: .init())) == .send("\u{7f}"))
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "Delete", down: true, modifiers: .init())) == .send("\u{1b}[3~"))
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "Tab", down: true, modifiers: .init(shift: true))) == .send("\u{1b}[Z"))
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "ArrowUp", down: true, modifiers: .init())) == .send("\u{1b}[A"))
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "c", down: true, modifiers: .init(control: true))) == .send("\u{03}"))
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "v", down: true, modifiers: .init(meta: true))) == .pasteClipboard)
        #expect(TerminalVirtualKeyboardAdapter.action(for: .key(code: "F5", down: true, modifiers: .init())) == .send("\u{1b}[15~"))
    }
}
