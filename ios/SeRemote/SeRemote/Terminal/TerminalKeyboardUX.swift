import CoreGraphics
import Foundation

/// Ordered layout of the phone keyboard accessory row.
///
/// High-frequency keys lead the strip so the arrow cluster and paste stay
/// reachable without horizontal scrolling on a 390 pt iPhone; `PgUp`/`PgDn`
/// trail as secondary keys. The control key and paste are rendered by the bar
/// itself rather than by `TerminalAccessoryCatalog`.
enum TerminalAccessoryLayout {
    static let shiftID = "shift"
    static let controlID = "ctrl"
    static let pasteID = "paste"

    /// Single source of truth for the accessory strip order.
    ///
    /// `Esc Tab ⇧ Ctrl ↑ ↓ ← → ⌘V` stay in the leading core so Shift+Tab,
    /// Ctrl combos, and the arrow cluster stay reachable without scrolling;
    /// `PgUp`/`PgDn` come last.
    static let orderedKeyIDs: [String] = [
        "escape", "tab", shiftID, controlID,
        "arrowUp", "arrowDown", "arrowLeft", "arrowRight",
        pasteID, "pageUp", "pageDown",
    ]

    /// Keys the strip keeps at its leading edge: visible without scrolling.
    static let coreKeyIDs: [String] = Array(orderedKeyIDs.prefix(9))

    static let arrowKeyIDs: [String] = ["arrowUp", "arrowDown", "arrowLeft", "arrowRight"]

    static func isShift(_ id: String) -> Bool { id == shiftID }

    static func isControl(_ id: String) -> Bool { id == controlID }

    static func isPaste(_ id: String) -> Bool { id == pasteID }
}

/// Live IME composition state surfaced above the accessory row.
///
/// UIKit delivers `setMarkedText(_:selectedRange:)` many times while the user
/// types pinyin, then `unmarkText()`/`insertText(_:)` when a candidate is
/// committed. This value type keeps the state transitions deterministic and
/// testable, independent of the SwiftUI view that renders them.
struct TerminalMarkedTextState: Equatable, Sendable {
    private(set) var text: String = ""

    var isComposing: Bool { !text.isEmpty }

    /// Applies the latest marked payload; empty or `nil` ends the composition.
    mutating func apply(_ newText: String?) {
        let normalized = newText ?? ""
        guard normalized != text else { return }
        text = normalized
    }

    /// The composition was committed or cancelled: hide the preview.
    mutating func finish() {
        apply(nil)
    }
}

/// When the canvas must follow the cursor after the software keyboard moves.
enum TerminalKeyboardFollowPolicy {
    /// Overlap below which a keyboard frame is floating/hardware, not one that
    /// covers the canvas. Mirrors `TerminalKeyboard.minimumVisibleHeight`.
    static let minimumVisibleHeight: CGFloat = 40

    /// True when the keyboard crossed from hidden to visible: the canvas must
    /// scroll to the cursor line so typing stays above the keyboard.
    static func shouldAutoFollow(
        previousHeight: CGFloat,
        newHeight: CGFloat,
        minimumVisibleHeight: CGFloat = 40
    ) -> Bool {
        previousHeight <= minimumVisibleHeight && newHeight > minimumVisibleHeight
    }

    /// True when the viewport height changed enough to re-pin to the bottom.
    /// A user who scrolled up into history (`isScrolledBack`) keeps their
    /// position; only a bottom-following viewport chases the new bottom.
    static func shouldPinToBottom(
        isScrolledBack: Bool,
        previousHeight: CGFloat,
        newHeight: CGFloat,
        epsilon: CGFloat = 0.5
    ) -> Bool {
        guard !isScrolledBack, newHeight > 0 else { return false }
        return abs(newHeight - previousHeight) > epsilon
    }

    /// Offset that keeps the last terminal row above the viewport bottom.
    static func pinnedBottomOffset(contentHeight: CGFloat, viewportHeight: CGFloat) -> CGFloat {
        max(0, contentHeight - viewportHeight)
    }
}
