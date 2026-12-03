import Foundation

/// Translates `DesktopInputMessage` events from `DesktopVirtualKeyboardView`
/// into terminal PTY byte sequences (VT100 / xterm), so the exact same
/// UU-Remote-style `[ 输入法 | 电脑键盘 | ✕ ]` keyboard works natively in
/// Terminal tabs as well as Remote Desktop.
nonisolated enum TerminalVirtualKeyboardAdapter {
    enum Action: Equatable, Sendable {
        case send(String)
        case pasteClipboard
        case none
    }

    static func action(for message: DesktopInputMessage) -> Action {
        switch message {
        case .text(let value):
            return value.isEmpty ? .none : .send(value)
        case .key(let code, let down, let modifiers):
            guard down else { return .none }
            if modifiers.meta, !modifiers.control, !modifiers.alt, code.lowercased() == "v" {
                return .pasteClipboard
            }
            guard let seq = sequence(code: code, modifiers: modifiers) else { return .none }
            return .send(seq)
        default:
            return .none
        }
    }

    static func sequence(code: String, modifiers: DesktopModifiers) -> String? {
        switch code {
        case "Escape":
            return "\u{1b}"
        case "Tab":
            return modifiers.shift ? "\u{1b}[Z" : "\t"
        case "Enter":
            return "\r"
        case "Backspace":
            return modifiers.alt ? "\u{1b}\u{7f}" : "\u{7f}"
        case "Delete":
            return "\u{1b}[3~"
        case "Space":
            if modifiers.control { return "\u{00}" }
            return modifiers.alt ? "\u{1b} " : " "
        case "ArrowUp":
            return cursorSequence("A", modifiers: modifiers)
        case "ArrowDown":
            return cursorSequence("B", modifiers: modifiers)
        case "ArrowRight":
            return cursorSequence("C", modifiers: modifiers)
        case "ArrowLeft":
            return cursorSequence("D", modifiers: modifiers)
        case "Home":
            return "\u{1b}[H"
        case "End":
            return "\u{1b}[F"
        case "PageUp":
            return "\u{1b}[5~"
        case "PageDown":
            return "\u{1b}[6~"
        case "F1": return "\u{1b}OP"
        case "F2": return "\u{1b}OQ"
        case "F3": return "\u{1b}OR"
        case "F4": return "\u{1b}OS"
        case "F5": return "\u{1b}[15~"
        case "F6": return "\u{1b}[17~"
        case "F7": return "\u{1b}[18~"
        case "F8": return "\u{1b}[19~"
        case "F9": return "\u{1b}[20~"
        case "F10": return "\u{1b}[21~"
        case "F11": return "\u{1b}[23~"
        case "F12": return "\u{1b}[24~"
        default:
            break
        }

        guard code.count == 1, let scalar = code.unicodeScalars.first else { return nil }
        if modifiers.control, let ctrl = controlSequence(for: scalar) {
            return modifiers.alt ? "\u{1b}\(ctrl)" : ctrl
        }
        let output = modifiers.shift ? code.uppercased() : code
        if modifiers.alt {
            return "\u{1b}\(output)"
        }
        return output
    }

    private static func cursorSequence(_ final: String, modifiers: DesktopModifiers) -> String {
        var mod = 1
        if modifiers.shift { mod += 1 }
        if modifiers.alt { mod += 2 }
        if modifiers.control { mod += 4 }
        return mod == 1 ? "\u{1b}[\(final)" : "\u{1b}[1;\(mod)\(final)"
    }

    private static func controlSequence(for scalar: UnicodeScalar) -> String? {
        let ascii = scalar.value
        if ascii >= 0x61 && ascii <= 0x7A { // a..z
            return UnicodeScalar(ascii - 0x60).map { String($0) }
        }
        if ascii >= 0x41 && ascii <= 0x5A { // A..Z
            return UnicodeScalar(ascii - 0x40).map { String($0) }
        }
        switch scalar {
        case "[": return "\u{1b}"
        case "\\": return "\u{1c}"
        case "]": return "\u{1d}"
        case "^": return "\u{1e}"
        case "_": return "\u{1f}"
        default: return nil
        }
    }
}
