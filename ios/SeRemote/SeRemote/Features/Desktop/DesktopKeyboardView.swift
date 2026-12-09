import SwiftUI
import UIKit

/// Pure gating rules preventing UIKit's `textViewDidEndEditing` from collapsing
/// the logical keyboard session while the toolbar keyboard switcher popover is open.
nonisolated enum DesktopKeyboardBridgeDismissalPolicy {
    static func shouldDismissOnEndEditing(preserveVisibilityOnEndEditing: Bool) -> Bool {
        !preserveVisibilityOnEndEditing
    }

    static func shouldHideKeyboard(
        currentMode: DesktopKeyboardMode,
        fullscreenPresented: Bool,
        switcherPresented: Bool
    ) -> Bool {
        currentMode == .phone && !fullscreenPresented && !switcherPresented
    }

    static func shouldRequestFocus(
        enabled: Bool,
        visible: Bool,
        preserveVisibilityOnEndEditing: Bool
    ) -> Bool {
        enabled && visible && !preserveVisibilityOnEndEditing
    }
}

/// A real UITextView supplies the system text/IME pipeline; only committed text
/// is sent. Its accessory remains available with software and hardware keyboards.
struct DesktopKeyboardBridge: UIViewRepresentable {
    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Binding var visible: Bool
    let enabled: Bool
    var preserveVisibilityOnEndEditing: Bool = false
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
        view.preserveVisibilityOnEndEditing = preserveVisibilityOnEndEditing
        view.applyTheme(background: UIColor(theme.barSurface), foreground: UIColor(palette.ink),
                        accent: UIColor(palette.accent), night: theme.isNight)
        if DesktopKeyboardBridgeDismissalPolicy.shouldRequestFocus(
            enabled: enabled,
            visible: visible,
            preserveVisibilityOnEndEditing: preserveVisibilityOnEndEditing
        ) {
            view.requestFocusIfNeeded()
        } else if !(enabled && visible) {
            view.cancelFocusRetry()
            view.releaseModifiers()
            view.resignFocusIfNeeded()
        } else {
            // Switcher popover is open while keyboard stays logically active:
            // pause focus retries so we do not fight popover presentation.
            view.cancelFocusRetry()
        }
    }

    static func dismantleUIView(_ view: DesktopKeyboardTextView, coordinator: ()) {
        view.cancelFocusRetry()
        view.releaseModifiers()
        view.resignFocusIfNeeded()
    }
}

final class DesktopKeyboardTextView: UITextView, UITextViewDelegate {
    var onInput: ((DesktopInputMessage) -> Void)?
    var onVisibility: ((Bool) -> Void)?
    var onSwitchToComputerKeyboard: (() -> Void)?
    var inputEnabled = false
    var wantsKeyboard = false
    var preserveVisibilityOnEndEditing = false
    private var sticky = DesktopModifiers()
    private var consumedHardwarePresses = Set<UIPress>()
    private var isResettingBuffer = false
    private var focusTask: Task<Void, Never>?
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

    init() {
        super.init(frame: .zero, textContainer: nil)
        delegate = self
        isEditable = true
        isSelectable = true
        isScrollEnabled = false
        text = DesktopKeyboardCommitBuffer.sentinel
        selectedRange = NSRange(location: 1, length: 0)
        autocorrectionType = .no
        autocapitalizationType = .none
        smartQuotesType = .no
        smartDashesType = .no
        spellCheckingType = .no
        if #available(iOS 17.0, *) {
            inlinePredictionType = .no
        }
        backgroundColor = .clear
        textColor = .clear
        tintColor = .clear
        accessibilityLabel = String(localized: "Remote keyboard input")
        inputAccessoryView = makeAccessory()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    /// Never intercept touches anywhere on screen while staying interactive
    /// (`isUserInteractionEnabled == true`, `alpha == 1`, `isHidden == false`)
    /// so UIKit always allows `becomeFirstResponder()` on iOS 26.
    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        false
    }

    override var canBecomeFirstResponder: Bool {
        inputEnabled && wantsKeyboard && window != nil && super.canBecomeFirstResponder
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil, inputEnabled, wantsKeyboard, !preserveVisibilityOnEndEditing, !isFirstResponder {
            requestFocusIfNeeded()
        }
    }

    func requestFocusIfNeeded() {
        guard inputEnabled, wantsKeyboard, !preserveVisibilityOnEndEditing else { return }
        if isFirstResponder {
            cancelFocusRetry()
            return
        }
        if window != nil, becomeFirstResponder() {
            cancelFocusRetry()
            return
        }
        // Retry briefly across menu / sheet dismissal transitions where UIKit's
        // transient popover window temporarily refuses `becomeFirstResponder()`.
        focusTask?.cancel()
        focusTask = Task { @MainActor [weak self] in
            for delayMs in [30, 90, 180, 320] {
                try? await Task.sleep(for: .milliseconds(delayMs))
                guard let self, !Task.isCancelled else { return }
                guard self.inputEnabled, self.wantsKeyboard, !self.preserveVisibilityOnEndEditing else { return }
                if self.isFirstResponder { return }
                if self.window != nil, self.becomeFirstResponder() {
                    return
                }
            }
            guard let self, !Task.isCancelled else { return }
            if self.inputEnabled, self.wantsKeyboard, !self.isFirstResponder, !self.preserveVisibilityOnEndEditing {
                self.onVisibility?(false)
            }
        }
    }

    func cancelFocusRetry() {
        focusTask?.cancel()
        focusTask = nil
    }

    func resignFocusIfNeeded() {
        guard isFirstResponder else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, !(self.inputEnabled && self.wantsKeyboard), self.isFirstResponder else { return }
            self.resignFirstResponder()
        }
    }

    func textViewDidChange(_ textView: UITextView) {
        guard !isResettingBuffer else { return }
        let result = DesktopKeyboardCommitBuffer.processTextChange(
            text: text ?? "",
            hasMarkedText: markedTextRange != nil,
            inputEnabled: inputEnabled,
            modifiers: sticky
        )
        for message in result.messages {
            onInput?(message)
        }
        if let resetText = result.resetText {
            isResettingBuffer = true
            text = resetText
            selectedRange = NSRange(location: (resetText as NSString).length, length: 0)
            isResettingBuffer = false
        }
    }

    override func deleteBackward() {
        let result = DesktopKeyboardCommitBuffer.processDeleteBackward(
            hasMarkedText: markedTextRange != nil,
            inputEnabled: inputEnabled,
            modifiers: sticky
        )
        if result.shouldCallSuper {
            super.deleteBackward()
            return
        }
        for message in result.messages {
            onInput?(message)
        }
        if result.ensureSentinel, text != DesktopKeyboardCommitBuffer.sentinel {
            isResettingBuffer = true
            text = DesktopKeyboardCommitBuffer.sentinel
            selectedRange = NSRange(location: 1, length: 0)
            isResettingBuffer = false
        }
    }

    func textViewDidEndEditing(_ textView: UITextView) {
        cancelFocusRetry()
        releaseModifiers()
        guard DesktopKeyboardBridgeDismissalPolicy.shouldDismissOnEndEditing(
            preserveVisibilityOnEndEditing: preserveVisibilityOnEndEditing
        ) else { return }
        onVisibility?(false)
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
            self.cancelFocusRetry()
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
            self?.cancelFocusRetry()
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
