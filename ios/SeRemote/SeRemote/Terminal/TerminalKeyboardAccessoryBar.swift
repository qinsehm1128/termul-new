import SwiftUI
import UIKit

/// The terminal keyboard's accessory row.
///
/// This row lives at the bottom of the system keyboard (`inputAccessoryView`),
/// not in the terminal layout, so typing never steals rows from the PTY. There
/// is deliberately no text field: the canvas is the only input route.
///
/// A compact IME composition preview expands above the keys while pinyin or
/// another composition is marked, so the user sees every character before it
/// commits. `+` sits at the leading edge, the high-frequency keys (including
/// the four arrows, kept together) follow, and a compact jump-to-bottom button
/// appears when the user scrolled up while the keyboard is up. `Hide` is pinned
/// at the trailing edge so the way out never scrolls.
struct TerminalKeyboardAccessoryBar: View {
    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var mode

    @Binding var controlModifier: TerminalControlModifier
    @Binding var shiftModifier: TerminalShiftModifier
    var isEnabled = true
    /// Live IME composition string (pinyin/candidates). Empty when idle.
    var markedText: String = ""
    /// True while the user has scrolled up into history.
    var isScrolledBack: Bool = false
    var onSend: (String) -> Void
    var onPageScroll: ((Bool) -> Void)? = nil
    var onJumpToBottom: (() -> Void)? = nil
    var onSwitchToComputerKeyboard: (() -> Void)? = nil
    var onAttach: () -> Void
    var onHide: () -> Void

    @State private var controlPressStarted: Date?
    @State private var controlPressFinished = false
    @State private var shiftPressStarted: Date?
    @State private var shiftPressFinished = false

    private static let controlTapDuration: TimeInterval = 0.35

    /// Base key-row height; the IME preview adds a compact row on top.
    static let baseHeight: CGFloat = 50
    static let markedTextHeight: CGFloat = 28

    /// Height the keyboard accessory needs for the current composition.
    static func preferredHeight(markedText: String) -> CGFloat {
        baseHeight + (markedText.isEmpty ? 0 : markedTextHeight)
    }

    var body: some View {
        VStack(spacing: 0) {
            if !markedText.isEmpty {
                markedTextPreview
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
            keyRow
        }
        .frame(height: Self.preferredHeight(markedText: markedText))
        .background(palette.card)
        .overlay(alignment: .top) {
            Rectangle().fill(mode.hairline).frame(height: 1)
        }
        .opacity(isEnabled ? 1 : 0.4)
        .allowsHitTesting(isEnabled)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Terminal keys"))
        .animation(.easeOut(duration: 0.12), value: markedText.isEmpty)
    }

    // MARK: - IME composition preview

    /// The row UIKit never draws: while `setMarkedText` feeds pinyin we show it
    /// here, in a monospaced accent strip, then it disappears on commit.
    private var markedTextPreview: some View {
        HStack(spacing: 6) {
            Text(verbatim: markedText)
                .font(.system(size: 12, weight: .medium, design: .monospaced))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .truncationMode(.head)
                .accessibilityIdentifier("terminal-ime-composition")
            Spacer(minLength: 0)
            Text(verbatim: "IME")
                .font(.system(size: 9, weight: .medium, design: .monospaced))
                .foregroundStyle(palette.inkSecondary)
        }
        .padding(.horizontal, 10)
        .frame(height: Self.markedTextHeight)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.accentSubtle)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text("Composing"))
        .accessibilityValue(Text(markedText))
    }

    // MARK: - Keys

    private var keyRow: some View {
        HStack(spacing: 3) {
            TerminalKeyButton(
                label: "+",
                accessibilityLabel: String(localized: "Attach")
            ) {
                onAttach()
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 3) {
                    ForEach(TerminalAccessoryLayout.orderedKeyIDs, id: \.self) { id in
                        accessoryKey(id)
                    }
                }
                .padding(.vertical, 2)
            }

            if isScrolledBack, let onJumpToBottom {
                TerminalKeyButton(
                    systemImage: "arrow.down.to.line",
                    accessibilityLabel: String(localized: "Jump to bottom"),
                    accessibilityIdentifier: "terminal-jump-bottom-accessory",
                    action: onJumpToBottom
                )
            }

            if let onSwitchToComputerKeyboard {
                TerminalKeyButton(
                    systemImage: "laptopcomputer",
                    accessibilityLabel: String(localized: "Switch to computer keyboard"),
                    accessibilityIdentifier: "terminal-switch-computer-keyboard",
                    action: onSwitchToComputerKeyboard
                )
            }

            TerminalKeyButton(
                systemImage: "chevron.down",
                accessibilityLabel: String(localized: "Hide keyboard")
            ) {
                onHide()
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 5)
        .frame(height: Self.baseHeight)
    }

    /// One entry of `TerminalAccessoryLayout.orderedKeyIDs`. Control and paste
    /// are synthesized here; every other id is a catalog key.
    @ViewBuilder
    private func accessoryKey(_ id: String) -> some View {
        if TerminalAccessoryLayout.isShift(id) {
            shiftKey
        } else if TerminalAccessoryLayout.isControl(id) {
            controlKey
        } else if TerminalAccessoryLayout.isPaste(id) {
            TerminalKeyButton(
                label: "⌘V",
                accessibilityLabel: String(localized: "Paste")
            ) {
                guard let text = UIPasteboard.general.string, !text.isEmpty else { return }
                send(text)
            }
        } else if let key = TerminalAccessoryCatalog.keys.first(where: { $0.id == id }) {
            let isPageKey = key.id == "pageUp" || key.id == "pageDown"
            TerminalKeyButton(
                label: key.label,
                repeatable: key.repeatable,
                accessibilityLabel: key.accessibilityLabel,
                action: {
                    if isPageKey {
                        triggerPageScroll(up: key.id == "pageUp", fallbackBytes: key.bytes)
                    } else {
                        send(key.bytes)
                    }
                },
                repeatAction: {
                    if isPageKey {
                        triggerPageScroll(up: key.id == "pageUp", fallbackBytes: key.bytes)
                    } else {
                        send(key.bytes)
                    }
                }
            )
        }
    }

    private var shiftKey: some View {
        let label: String
        if shiftModifier.isHeld {
            label = "⇧ · Held"
        } else if shiftModifier.isLatched {
            label = "⇧ · On"
        } else {
            label = "⇧"
        }
        return TerminalKeyButton(
            label: label,
            isActive: shiftModifier.isActive,
            accessibilityLabel: String(localized: "Shift key"),
            accessibilityValue: shiftModifier.isHeld
                ? String(localized: "Held")
                : shiftModifier.isLatched ? String(localized: "Latched") : String(localized: "Off"),
            accessibilityHint: String(localized: "Tap to latch Shift for the next key (e.g. Shift+Tab), or hold while tapping."),
            accessibilityIdentifier: "terminal-accessory-shift-key",
            action: {
                let duration = shiftPressStarted.map { Date().timeIntervalSince($0) } ?? 0
                shiftPressFinished = true
                shiftModifier.endPress(isTap: duration < Self.controlTapDuration)
            },
            onPressChanged: { pressed in
                if pressed {
                    shiftPressFinished = false
                    shiftPressStarted = Date()
                    shiftModifier.beginPress()
                } else if !shiftPressFinished {
                    shiftModifier.releaseHold()
                }
            }
        )
    }

    private var controlKey: some View {
        let label: String
        if controlModifier.isHeld {
            label = String(localized: "Ctrl · Held")
        } else if controlModifier.isLatched {
            label = String(localized: "Ctrl · Latched")
        } else {
            label = String(localized: "Ctrl")
        }
        return TerminalKeyButton(
            label: label,
            isActive: controlModifier.isActive,
            accessibilityLabel: String(localized: "Control key"),
            accessibilityValue: controlModifier.isHeld
                ? String(localized: "Held")
                : controlModifier.isLatched ? String(localized: "Latched") : String(localized: "Off"),
            accessibilityHint: String(localized: "Tap to latch the next key, or hold while typing a key."),
            accessibilityIdentifier: "terminal-accessory-control-key",
            action: {
                let duration = controlPressStarted.map { Date().timeIntervalSince($0) } ?? 0
                controlPressFinished = true
                controlModifier.endPress(isTap: duration < Self.controlTapDuration)
            },
            onPressChanged: { pressed in
                if pressed {
                    controlPressFinished = false
                    controlPressStarted = Date()
                    controlModifier.beginPress()
                } else if !controlPressFinished {
                    controlModifier.releaseHold()
                }
            }
        )
    }

    private func send(_ bytes: String) {
        guard isEnabled else { return }
        let shifted = shiftModifier.apply(to: bytes)
        onSend(controlModifier.apply(to: shifted))
    }

    private func triggerPageScroll(up: Bool, fallbackBytes: String) {
        guard isEnabled else { return }
        if let onPageScroll {
            onPageScroll(up)
        } else {
            send(fallbackBytes)
        }
    }
}

// MARK: - Key button

/// One accessory key: a real `Button` with a capsule `ButtonStyle`.
///
/// The visual capsule is ~30 pt tall inside a 44 pt hit frame, so the target
/// survives the compact capsule while meeting the platform hit height. The
/// width is held at 30 pt so all four arrows plus paste fit the leading edge of
/// a 390 pt iPhone without scrolling. Repeatable keys start repeating after a
/// short hold; the tap action still sends exactly once when the button is
/// released before the repeat starts.
struct TerminalKeyButton: View {
    var label: String = ""
    /// Icon-only keys (jump to bottom, hide) render a symbol instead of text.
    var systemImage: String? = nil
    var isActive = false
    var repeatable = false
    var accessibilityLabel: String
    var accessibilityValue: String?
    var accessibilityHint: String?
    var accessibilityIdentifier: String?
    var action: () -> Void
    var repeatAction: (() -> Void)?
    var onPressChanged: ((Bool) -> Void)?

    @State private var repeatTask: Task<Void, Never>?
    @State private var didRepeat = false

    var body: some View {
        Button {
            // A hold that already repeated must not send an extra key on
            // release; a plain tap sends exactly once here.
            if !didRepeat { action() }
            didRepeat = false
        } label: {
            labelContent
        }
        .buttonStyle(TerminalKeyButtonStyle(
            isActive: isActive,
            onPressChanged: { pressed in
                if pressed {
                    didRepeat = false
                    if repeatable { startRepeat() }
                } else {
                    stopRepeat()
                }
                onPressChanged?(pressed)
            }
        ))
        .accessibilityLabel(Text(accessibilityLabel))
        .accessibilityValue(Text(accessibilityValue ?? ""))
        .accessibilityHint(Text(accessibilityHint ?? ""))
        .terminalAccessibilityIdentifier(accessibilityIdentifier)
        .accessibilityAddTraits(isActive ? .isSelected : [])
        // A press that never reports its release (the keyboard row is removed
        // mid-hold) must not leave a 70 ms repeat loop running forever.
        .onDisappear { stopRepeat() }
    }

    @ViewBuilder
    private var labelContent: some View {
        if let systemImage {
            Image(systemName: systemImage)
                .font(.system(size: 12, weight: .semibold))
                .lineLimit(1)
        } else {
            Text(label)
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .lineLimit(1)
        }
    }

    private func startRepeat() {
        guard repeatable, let repeatAction else { return }
        stopRepeat()
        repeatTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(380))
            while !Task.isCancelled {
                repeatAction()
                didRepeat = true
                try? await Task.sleep(for: .milliseconds(70))
            }
        }
    }

    private func stopRepeat() {
        repeatTask?.cancel()
        repeatTask = nil
    }
}

/// Capsule styling for accessory keys. The visual capsule stays ~30 pt tall
/// inside the 44 pt hit frame, so the row looks like the prototype while the
/// touch target meets the platform minimum. Reduce Motion removes the scale
/// press feedback but keeps the color change.
struct TerminalKeyButtonStyle: ButtonStyle {
    var isActive = false
    var horizontalPadding: CGFloat = 5
    var onPressChanged: ((Bool) -> Void)?

    func makeBody(configuration: Configuration) -> some View {
        TerminalKeySurface(
            configuration: configuration,
            isActive: isActive,
            horizontalPadding: horizontalPadding,
            onPressChanged: onPressChanged
        )
    }
}

private struct TerminalKeySurface: View {
    let configuration: ButtonStyleConfiguration
    let isActive: Bool
    let horizontalPadding: CGFloat
    let onPressChanged: ((Bool) -> Void)?

    @Environment(\.sePalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var isHighlighted: Bool { isActive || configuration.isPressed }

    var body: some View {
        configuration.label
            .foregroundStyle(isHighlighted ? palette.canvas : palette.inkSecondary)
            .padding(.horizontal, horizontalPadding)
            .frame(minWidth: 30, minHeight: 30)
            .background(
                isHighlighted ? palette.ink : palette.card,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(isActive ? palette.accent : palette.stroke, lineWidth: 1)
            }
            .frame(minWidth: 30, minHeight: SeSpace.hitTarget)
            .contentShape(Rectangle())
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.96 : 1)
            .animation(
                reduceMotion ? nil : .easeOut(duration: 0.12),
                value: configuration.isPressed
            )
            .onChange(of: configuration.isPressed) { _, pressed in
                onPressChanged?(pressed)
            }
    }
}

private extension View {
    @ViewBuilder
    func terminalAccessibilityIdentifier(_ identifier: String?) -> some View {
        if let identifier {
            accessibilityIdentifier(identifier)
        } else {
            self
        }
    }
}
