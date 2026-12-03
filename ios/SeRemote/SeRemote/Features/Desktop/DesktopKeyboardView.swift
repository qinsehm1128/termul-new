import SwiftUI
import UIKit

/// A real UITextView supplies the system text/IME pipeline; only committed text
/// is sent. Its accessory remains available with software and hardware keyboards.
struct DesktopKeyboardBridge: UIViewRepresentable {
    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Binding var visible: Bool
    let enabled: Bool
    let onInput: (DesktopInputMessage) -> Void
    var onSwitchToComputerKeyboard: (() -> Void)?

    func makeUIView(context: Context) -> DesktopKeyboardTextView {
        let view = DesktopKeyboardTextView()
        view.onVisibility = { value in
            DispatchQueue.main.async {
                if visible != value { visible = value }
            }
        }
        view.onSwitchToComputerKeyboard = onSwitchToComputerKeyboard
        return view
    }

    func updateUIView(_ view: DesktopKeyboardTextView, context: Context) {
        view.onInput = onInput
        view.onVisibility = { value in
            DispatchQueue.main.async {
                if visible != value { visible = value }
            }
        }
        view.onSwitchToComputerKeyboard = onSwitchToComputerKeyboard
        view.inputEnabled = enabled
        view.wantsKeyboard = visible
        view.applyTheme(background: UIColor(theme.barSurface), foreground: UIColor(palette.ink),
                        accent: UIColor(palette.accent), night: theme.isNight)
        if enabled && visible {
            if !view.isFirstResponder {
                DispatchQueue.main.async { [weak view] in
                    guard let view, view.inputEnabled, view.wantsKeyboard, view.window != nil else { return }
                    view.becomeFirstResponder()
                }
            }
        } else {
            view.releaseModifiers()
            if view.isFirstResponder {
                DispatchQueue.main.async { [weak view] in
                    guard let view, !(view.inputEnabled && view.wantsKeyboard), view.isFirstResponder else { return }
                    view.resignFirstResponder()
                }
            }
        }
    }

    static func dismantleUIView(_ view: DesktopKeyboardTextView, coordinator: ()) {
        view.releaseModifiers()
        if view.isFirstResponder {
            DispatchQueue.main.async { [weak view] in
                view?.resignFirstResponder()
            }
        }
    }
}

final class DesktopKeyboardTextView: UITextView, UITextViewDelegate {
    var onInput: ((DesktopInputMessage) -> Void)?
    var onVisibility: ((Bool) -> Void)?
    var onSwitchToComputerKeyboard: (() -> Void)?
    var inputEnabled = false
    var wantsKeyboard = false
    private var sticky = DesktopModifiers()
    private var consumedHardwarePresses = Set<UIPress>()
    private var imeTabButton: UIButton?
    private var imeUnderline: UIView?
    private var computerTabButton: UIButton?
    private var closeButton: UIButton?
    private var topDivider: UIView?

    func applyTheme(background: UIColor, foreground: UIColor, accent: UIColor, night: Bool) {
        inputAccessoryView?.backgroundColor = background
        overrideUserInterfaceStyle = night ? .dark : .light
        keyboardAppearance = night ? .dark : .light
        imeTabButton?.setTitleColor(accent, for: .normal)
        imeUnderline?.backgroundColor = accent
        computerTabButton?.setTitleColor(foreground, for: .normal)
        closeButton?.tintColor = foreground.withAlphaComponent(0.85)
        topDivider?.backgroundColor = foreground.withAlphaComponent(0.14)
    }
    private let sentinel = "\u{200B}"

    init() {
        super.init(frame: .zero, textContainer: nil)
        delegate = self
        text = sentinel
        selectedRange = NSRange(location: 1, length: 0)
        autocorrectionType = .no
        autocapitalizationType = .none
        smartQuotesType = .no
        smartDashesType = .no
        spellCheckingType = .no
        backgroundColor = .clear
        textColor = .clear
        tintColor = .clear
        accessibilityLabel = String(localized: "Remote keyboard input")
        inputAccessoryView = makeAccessory()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func textViewDidChange(_ textView: UITextView) {
        guard markedTextRange == nil else { return } // preserve CJK composition
        let committed = text.replacingOccurrences(of: sentinel, with: "")
        if inputEnabled, !committed.isEmpty { sendCommitted(committed) }
        text = sentinel
        selectedRange = NSRange(location: 1, length: 0)
    }

    override func deleteBackward() {
        if markedTextRange != nil { super.deleteBackward(); return }
        sendKey("Backspace")
    }

    func textViewDidEndEditing(_ textView: UITextView) {
        releaseModifiers()
        onVisibility?(false)
    }

    private func sendCommitted(_ text: String) {
        guard inputEnabled else { return }
        let hasModifiers = sticky.shift || sticky.control || sticky.meta || sticky.alt
        if let code = DesktopKeyboardPolicy.committedKeyCode(text, hasModifiers: hasModifiers) {
            sendKey(code)
        } else {
            onInput?(.text(text))
        }
    }

    private func sendKey(_ code: String, modifiers: DesktopModifiers? = nil) {
        guard inputEnabled else { return }
        let mods = modifiers ?? sticky
        onInput?(.key(code: code, down: true, modifiers: mods))
        onInput?(.key(code: code, down: false, modifiers: mods))
    }

    func releaseModifiers() {
        sticky = DesktopModifiers()
    }

    /// Clean UU Remote-style 44pt mode bar directly above the system IME:
    /// `[ 输入法 ]     [ 电脑键盘 ]     [ ✕ ]`
    private func makeAccessory() -> UIView {
        let container = UIInputView(frame: CGRect(x: 0, y: 0, width: 320, height: 44), inputViewStyle: .keyboard)
        container.autoresizingMask = [.flexibleWidth]

        let divider = UIView()
        divider.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(divider)
        topDivider = divider

        let imeStack = UIStackView()
        imeStack.axis = .vertical
        imeStack.alignment = .center
        imeStack.spacing = 4
        imeStack.translatesAutoresizingMaskIntoConstraints = false

        let imeBtn = UIButton(type: .system)
        imeBtn.setTitle(String(localized: "输入法"), for: .normal)
        imeBtn.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
        imeBtn.isUserInteractionEnabled = false
        imeBtn.accessibilityTraits = [.header, .selected]
        imeTabButton = imeBtn

        let underline = UIView()
        underline.layer.cornerRadius = 1.25
        underline.translatesAutoresizingMaskIntoConstraints = false
        imeUnderline = underline

        imeStack.addArrangedSubview(imeBtn)
        imeStack.addArrangedSubview(underline)

        let pcBtn = UIButton(type: .system)
        pcBtn.setTitle(String(localized: "电脑键盘"), for: .normal)
        pcBtn.titleLabel?.font = .systemFont(ofSize: 15, weight: .medium)
        pcBtn.translatesAutoresizingMaskIntoConstraints = false
        pcBtn.accessibilityLabel = String(localized: "Switch to computer keyboard")
        pcBtn.accessibilityIdentifier = "desktop.phoneKeyboard.switchToComputer"
        pcBtn.addAction(UIAction { [weak self] _ in
            guard let self, self.inputEnabled else { return }
            self.releaseModifiers()
            UISelectionFeedbackGenerator().selectionChanged()
            self.onSwitchToComputerKeyboard?()
        }, for: .touchUpInside)
        computerTabButton = pcBtn

        let closeBtn = UIButton(type: .system)
        let symbolConfig = UIImage.SymbolConfiguration(pointSize: 19, weight: .medium)
        closeBtn.setImage(UIImage(systemName: "xmark.circle.fill", withConfiguration: symbolConfig), for: .normal)
        closeBtn.translatesAutoresizingMaskIntoConstraints = false
        closeBtn.accessibilityLabel = String(localized: "Hide keyboard")
        closeBtn.accessibilityIdentifier = "desktop.phoneKeyboard.hide"
        closeBtn.addAction(UIAction { [weak self] _ in
            self?.resignFirstResponder()
        }, for: .touchUpInside)
        closeButton = closeBtn

        let tabs = UIStackView(arrangedSubviews: [imeStack, pcBtn])
        tabs.axis = .horizontal
        tabs.alignment = .center
        tabs.distribution = .fillEqually
        tabs.spacing = 12
        tabs.translatesAutoresizingMaskIntoConstraints = false

        container.addSubview(tabs)
        container.addSubview(closeBtn)

        NSLayoutConstraint.activate([
            divider.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            divider.topAnchor.constraint(equalTo: container.topAnchor),
            divider.heightAnchor.constraint(equalToConstant: 0.5),

            underline.widthAnchor.constraint(equalToConstant: 44),
            underline.heightAnchor.constraint(equalToConstant: 2.5),

            closeBtn.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -8),
            closeBtn.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            closeBtn.widthAnchor.constraint(equalToConstant: 40),
            closeBtn.heightAnchor.constraint(equalToConstant: 40),

            tabs.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 48),
            tabs.trailingAnchor.constraint(equalTo: closeBtn.leadingAnchor, constant: -4),
            tabs.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            tabs.heightAnchor.constraint(equalToConstant: 40)
        ])
        return container
    }

    override var keyCommands: [UIKeyCommand]? {
        guard inputEnabled else { return [] }
        var commands: [UIKeyCommand] = []
        let special = [UIKeyCommand.inputEscape, UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow,
                       UIKeyCommand.inputLeftArrow, UIKeyCommand.inputRightArrow, "\t", "\r"]
        // Capture all modifier combinations so iPadOS does not steal remote
        // shortcuts such as Command-Tab / Command-arrow before our responder.
        for bits in 0..<16 {
            let flags = Self.flags(bits)
            for input in special {
                let command = UIKeyCommand(input: input, modifierFlags: flags, action: #selector(hardwareCommand(_:)))
                command.wantsPriorityOverSystemBehavior = true
                commands.append(command)
            }
            if bits != 0 {
                for input in DesktopKeyboardPolicy.hardwareShortcutInputs {
                    let command = UIKeyCommand(input: String(input), modifierFlags: flags, action: #selector(hardwareCommand(_:)))
                    command.wantsPriorityOverSystemBehavior = true
                    commands.append(command)
                }
            }
        }
        return commands
    }

    private static func flags(_ bits: Int) -> UIKeyModifierFlags {
        var flags: UIKeyModifierFlags = []
        if bits & 1 != 0 { flags.insert(.shift) }
        if bits & 2 != 0 { flags.insert(.control) }
        if bits & 4 != 0 { flags.insert(.alternate) }
        if bits & 8 != 0 { flags.insert(.command) }
        return flags
    }

    @objc private func hardwareCommand(_ command: UIKeyCommand) {
        guard let input = command.input else { return }
        let codes = [UIKeyCommand.inputEscape: "Escape", UIKeyCommand.inputUpArrow: "ArrowUp",
                     UIKeyCommand.inputDownArrow: "ArrowDown", UIKeyCommand.inputLeftArrow: "ArrowLeft",
                     UIKeyCommand.inputRightArrow: "ArrowRight", "\t": "Tab", "\r": "Enter"]
        guard let code = codes[input] ?? DesktopKeyboardPolicy.hostKeyCode(input) else { return }
        var mods = sticky
        mods.shift = mods.shift || command.modifierFlags.contains(.shift)
        mods.control = mods.control || command.modifierFlags.contains(.control)
        mods.alt = mods.alt || command.modifierFlags.contains(.alternate)
        mods.meta = mods.meta || command.modifierFlags.contains(.command)
        sendKey(code, modifiers: mods)
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let remaining = presses.filter { press in
            guard let key = press.key,
                  DesktopKeyboardPolicy.consumesHardwareUsage(key.keyCode.rawValue) else { return true }
            consumedHardwarePresses.insert(press)
            guard inputEnabled,
                  let code = DesktopKeyboardPolicy.hardwareKeyCode(key.keyCode.rawValue) else { return false }
            var mods = sticky
            mods.shift = mods.shift || key.modifierFlags.contains(.shift)
            mods.control = mods.control || key.modifierFlags.contains(.control)
            mods.alt = mods.alt || key.modifierFlags.contains(.alternate)
            mods.meta = mods.meta || key.modifierFlags.contains(.command)
            sendKey(code, modifiers: mods)
            return false
        }
        if !remaining.isEmpty { super.pressesBegan(Set(remaining), with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        // sendKey already emitted a balanced remote down/up pair at press begin.
        // Consume the matching UIKit release even if control was disabled since.
        let remaining = presses.filter { consumedHardwarePresses.remove($0) == nil }
        if !remaining.isEmpty { super.pressesEnded(Set(remaining), with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let remaining = presses.filter { consumedHardwarePresses.remove($0) == nil }
        if !remaining.isEmpty { super.pressesCancelled(Set(remaining), with: event) }
    }

}
