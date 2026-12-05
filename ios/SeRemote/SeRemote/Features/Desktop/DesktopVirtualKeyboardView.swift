import SwiftUI
import UIKit

/// Input keyboard mode for mobile Remote Desktop (UU Remote-style quick switch
/// between native Phone/IME keyboard and simulated Computer/Mac virtual keyboard).
nonisolated enum DesktopKeyboardMode: String, CaseIterable, Identifiable, Sendable {
    case phone
    case computer

    var id: String { rawValue }

    var toggled: DesktopKeyboardMode {
        self == .computer ? .phone : .computer
    }

    var shortTitle: String {
        switch self {
        case .phone: String(localized: "手机键盘")
        case .computer: String(localized: "电脑键盘")
        }
    }

    var iconName: String {
        switch self {
        case .phone: "keyboard"
        case .computer: "laptopcomputer"
        }
    }
}

nonisolated enum DesktopModifierKind: String, CaseIterable, Hashable, Sendable {
    case shift
    case control
    case alt
    case meta
}

/// Three-state modifier toggle:
/// - `.off`: inactive
/// - `.sticky`: applies to the next single key press, then automatically clears
/// - `.locked`: stays active across multiple key presses until tapped again
nonisolated enum DesktopModifierToggleState: Equatable, Sendable {
    case off
    case sticky
    case locked

    var isActive: Bool { self != .off }
}

/// Pure, unit-testable modifier state machine for the simulated computer keyboard.
nonisolated struct DesktopVirtualKeyboardState: Equatable, Sendable {
    static let doubleTapLockWindow: TimeInterval = 0.35

    var shift: DesktopModifierToggleState = .off
    var control: DesktopModifierToggleState = .off
    var alt: DesktopModifierToggleState = .off
    var meta: DesktopModifierToggleState = .off
    private var lastTapAt: [DesktopModifierKind: TimeInterval] = [:]

    var activeModifiers: DesktopModifiers {
        DesktopModifiers(
            shift: shift.isActive,
            control: control.isActive,
            alt: alt.isActive,
            meta: meta.isActive
        )
    }

    var hasAnyActive: Bool {
        shift.isActive || control.isActive || alt.isActive || meta.isActive
    }

    var hasNonShiftActive: Bool {
        control.isActive || alt.isActive || meta.isActive
    }

    func state(for kind: DesktopModifierKind) -> DesktopModifierToggleState {
        switch kind {
        case .shift: shift
        case .control: control
        case .alt: alt
        case .meta: meta
        }
    }

    mutating func set(_ kind: DesktopModifierKind, to newState: DesktopModifierToggleState) {
        switch kind {
        case .shift: shift = newState
        case .control: control = newState
        case .alt: alt = newState
        case .meta: meta = newState
        }
    }

    /// Single tap cycles `off -> sticky -> off` and `locked -> off`.
    /// Tapping again within `doubleTapLockWindow` while sticky promotes to `.locked`.
    @discardableResult
    mutating func tap(_ kind: DesktopModifierKind, at timestamp: TimeInterval) -> DesktopModifierToggleState {
        let current = state(for: kind)
        let previousTap = lastTapAt[kind]
        lastTapAt[kind] = timestamp

        let next: DesktopModifierToggleState
        switch current {
        case .off:
            next = .sticky
        case .sticky:
            if let previousTap, timestamp - previousTap <= Self.doubleTapLockWindow {
                next = .locked
            } else {
                next = .off
            }
        case .locked:
            next = .off
        }
        set(kind, to: next)
        return next
    }

    /// Long-press directly toggles `.locked` on/off for multi-key combos.
    @discardableResult
    mutating func toggleLock(_ kind: DesktopModifierKind) -> DesktopModifierToggleState {
        let next: DesktopModifierToggleState = state(for: kind) == .locked ? .off : .locked
        set(kind, to: next)
        lastTapAt[kind] = nil
        return next
    }

    mutating func consumeSticky() {
        if shift == .sticky { shift = .off }
        if control == .sticky { control = .off }
        if alt == .sticky { alt = .off }
        if meta == .sticky { meta = .off }
    }

    mutating func resetAll() {
        shift = .off
        control = .off
        alt = .off
        meta = .off
        lastTapAt.removeAll()
    }
}

nonisolated struct DesktopVirtualKey: Identifiable, Equatable, Sendable {
    nonisolated enum Action: Equatable, Sendable {
        case key(code: String, shiftedText: String? = nil, repeatable: Bool = false)
        case modifier(DesktopModifierKind)
        case combo(code: String, modifiers: DesktopModifiers)
    }

    let id: String
    let label: String
    let shiftedLabel: String?
    let systemImage: String?
    let accessibilityLabel: String
    let widthWeight: CGFloat
    let isAccentKey: Bool
    let action: Action

    init(
        id: String? = nil,
        label: String,
        shiftedLabel: String? = nil,
        systemImage: String? = nil,
        accessibilityLabel: String? = nil,
        widthWeight: CGFloat = 1.0,
        isAccentKey: Bool = false,
        action: Action
    ) {
        self.id = id ?? "\(label)-\(String(describing: action))"
        self.label = label
        self.shiftedLabel = shiftedLabel
        self.systemImage = systemImage
        self.accessibilityLabel = accessibilityLabel ?? label
        self.widthWeight = widthWeight
        self.isAccentKey = isAccentKey
        self.action = action
    }

    func displayLabel(shifted: Bool) -> String {
        if shifted, let shiftedLabel { return shiftedLabel }
        return label
    }

    var isRepeatable: Bool {
        if case let .key(_, _, repeatable) = action { return repeatable }
        return false
    }
}

/// Complete key layouts & wire-message synthesis for the simulated PC/Mac keyboard.
/// Every emitted key code matches `src-tauri/src/screen/input.rs::parse_key`.
nonisolated enum DesktopVirtualKeyboardCatalog {
    static let quickShortcuts: [DesktopVirtualKey] = [
        DesktopVirtualKey(id: "quick.esc", label: "Esc", accessibilityLabel: "Escape", action: .key(code: "Escape")),
        DesktopVirtualKey(id: "quick.tab", label: "Tab", accessibilityLabel: "Tab", action: .key(code: "Tab")),
        DesktopVirtualKey(id: "quick.shiftTab", label: "⇧Tab", accessibilityLabel: "Shift Tab", action: .combo(code: "Tab", modifiers: DesktopModifiers(shift: true))),
        DesktopVirtualKey(id: "quick.copy", label: "⌘C", accessibilityLabel: "Command C", action: .combo(code: "c", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "quick.paste", label: "⌘V", accessibilityLabel: "Command V", action: .combo(code: "v", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "quick.undo", label: "⌘Z", accessibilityLabel: "Command Z", action: .combo(code: "z", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "quick.selectAll", label: "⌘A", accessibilityLabel: "Command A", action: .combo(code: "a", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "quick.ctrlC", label: "⌃C", accessibilityLabel: "Control C", action: .combo(code: "c", modifiers: DesktopModifiers(control: true))),
        DesktopVirtualKey(id: "quick.spotlight", label: "⌘Space", accessibilityLabel: "Command Space", action: .combo(code: "Space", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "quick.cmdTab", label: "⌘Tab", accessibilityLabel: "Command Tab", action: .combo(code: "Tab", modifiers: DesktopModifiers(meta: true))),
    ]

    /// 中/英: macOS's "Select the previous input source" shortcut (⌃Space).
    static let inputSourceSwitch = DesktopVirtualKey(
        id: "quick.inputSource",
        label: "中/英",
        accessibilityLabel: "切换输入法",
        action: .combo(code: "Space", modifiers: DesktopModifiers(control: true))
    )

    /// Single-row floating shortcut bar: the frozen combo set plus the IME switch.
    static var shortcutBarKeys: [DesktopVirtualKey] { quickShortcuts + [inputSourceSwitch] }

    static func mainRows(isWide: Bool) -> [[DesktopVirtualKey]] {
        let numberRow: [DesktopVirtualKey] = [
            charKey("1", shifted: "!"), charKey("2", shifted: "@"), charKey("3", shifted: "#"),
            charKey("4", shifted: "$"), charKey("5", shifted: "%"), charKey("6", shifted: "^"),
            charKey("7", shifted: "&"), charKey("8", shifted: "*"), charKey("9", shifted: "("),
            charKey("0", shifted: ")"), charKey("-", shifted: "_"), charKey("=", shifted: "+"),
        ]

        var qwertyRow = ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"].map { letterKey($0) }
        if isWide {
            qwertyRow.append(contentsOf: [
                charKey("[", shifted: "{"),
                charKey("]", shifted: "}"),
                charKey("\\", shifted: "|"),
            ])
        }

        var homeRow = ["a", "s", "d", "f", "g", "h", "j", "k", "l"].map { letterKey($0) }
        homeRow.append(charKey(";", shifted: ":"))
        if isWide {
            homeRow.append(charKey("'", shifted: "\""))
        }

        let bottomAlphaRow: [DesktopVirtualKey] = [
            DesktopVirtualKey(
                id: "mod.shift",
                label: "⇧",
                systemImage: "shift",
                accessibilityLabel: "Shift",
                widthWeight: 1.35,
                action: .modifier(.shift)
            ),
            letterKey("z"), letterKey("x"), letterKey("c"), letterKey("v"),
            letterKey("b"), letterKey("n"), letterKey("m"),
            charKey(",", shifted: "<"), charKey(".", shifted: ">"),
            DesktopVirtualKey(
                id: "key.backspace",
                label: "⌫",
                systemImage: "delete.left",
                accessibilityLabel: "Backspace",
                widthWeight: 1.35,
                action: .key(code: "Backspace", repeatable: true)
            ),
        ]

        return [numberRow, qwertyRow, homeRow, bottomAlphaRow, bottomControlRow()]
    }

    static func functionRows() -> [[DesktopVirtualKey]] {
        let fRow1 = (1...6).map { n in
            DesktopVirtualKey(id: "fn.F\(n)", label: "F\(n)", action: .key(code: "F\(n)"))
        }
        let fRow2 = (7...12).map { n in
            DesktopVirtualKey(id: "fn.F\(n)", label: "F\(n)", action: .key(code: "F\(n)"))
        }
        let symbolRow: [DesktopVirtualKey] = [
            charKey("-", shifted: "_"),
            charKey("=", shifted: "+"),
            charKey("[", shifted: "{"),
            charKey("]", shifted: "}"),
            charKey("\\", shifted: "|"),
            charKey("'", shifted: "\""),
            charKey(",", shifted: "<"),
            charKey(".", shifted: ">"),
            charKey("/", shifted: "?"),
            DesktopVirtualKey(
                id: "fn.delete",
                label: "Del",
                systemImage: "delete.right",
                accessibilityLabel: "Forward Delete",
                widthWeight: 1.25,
                action: .key(code: "Delete", repeatable: true)
            ),
        ]
        let navRow: [DesktopVirtualKey] = [
            DesktopVirtualKey(
                id: "fn.shift",
                label: "⇧",
                systemImage: "shift",
                accessibilityLabel: "Shift",
                widthWeight: 1.15,
                action: .modifier(.shift)
            ),
            DesktopVirtualKey(id: "fn.home", label: "Home", action: .key(code: "Home")),
            DesktopVirtualKey(id: "fn.end", label: "End", action: .key(code: "End")),
            DesktopVirtualKey(id: "fn.pgup", label: "PgUp", action: .key(code: "PageUp")),
            DesktopVirtualKey(id: "fn.pgdn", label: "PgDn", action: .key(code: "PageDown")),
            DesktopVirtualKey(id: "fn.cut", label: "⌘X", accessibilityLabel: "Command X", action: .combo(code: "x", modifiers: DesktopModifiers(meta: true))),
            DesktopVirtualKey(id: "fn.save", label: "⌘S", accessibilityLabel: "Command S", action: .combo(code: "s", modifiers: DesktopModifiers(meta: true))),
            DesktopVirtualKey(id: "fn.close", label: "⌘W", accessibilityLabel: "Command W", action: .combo(code: "w", modifiers: DesktopModifiers(meta: true))),
            DesktopVirtualKey(
                id: "fn.backspace",
                label: "⌫",
                systemImage: "delete.left",
                accessibilityLabel: "Backspace",
                action: .key(code: "Backspace", repeatable: true)
            ),
        ]
        return [fRow1, fRow2, symbolRow, navRow, bottomControlRow()]
    }

    static func bottomControlRow() -> [DesktopVirtualKey] {
        [
            DesktopVirtualKey(id: "mod.ctrl", label: "Ctrl", accessibilityLabel: "Control", widthWeight: 1.15, action: .modifier(.control)),
            DesktopVirtualKey(id: "mod.alt", label: "Opt", accessibilityLabel: "Option Alt", widthWeight: 1.05, action: .modifier(.alt)),
            DesktopVirtualKey(id: "mod.meta", label: "⌘", accessibilityLabel: "Command Meta", widthWeight: 1.05, action: .modifier(.meta)),
            DesktopVirtualKey(id: "key.space", label: "Space", accessibilityLabel: "Space", widthWeight: 2.3, action: .key(code: "Space", repeatable: true)),
            DesktopVirtualKey(id: "key.left", label: "←", accessibilityLabel: "Left Arrow", widthWeight: 0.9, action: .key(code: "ArrowLeft", repeatable: true)),
            DesktopVirtualKey(id: "key.up", label: "↑", accessibilityLabel: "Up Arrow", widthWeight: 0.9, action: .key(code: "ArrowUp", repeatable: true)),
            DesktopVirtualKey(id: "key.down", label: "↓", accessibilityLabel: "Down Arrow", widthWeight: 0.9, action: .key(code: "ArrowDown", repeatable: true)),
            DesktopVirtualKey(id: "key.right", label: "→", accessibilityLabel: "Right Arrow", widthWeight: 0.9, action: .key(code: "ArrowRight", repeatable: true)),
            DesktopVirtualKey(
                id: "key.enter",
                label: "↵",
                systemImage: "return",
                accessibilityLabel: "Enter",
                widthWeight: 1.3,
                isAccentKey: true,
                action: .key(code: "Enter")
            ),
        ]
    }

    /// Compact physical MacBook layout for the unified bottom Input Deck:
    /// dual-legend number row starting with backtick, inline Tab, wide Shift &
    /// Backspace, and a roomy 6-key Mac modifier/space/return bottom row.
    static func deckMainRows(isWide: Bool) -> [[DesktopVirtualKey]] {
        var numberRow: [DesktopVirtualKey] = [
            charKey("`", shifted: "~"),
            charKey("1", shifted: "!"), charKey("2", shifted: "@"), charKey("3", shifted: "#"),
            charKey("4", shifted: "$"), charKey("5", shifted: "%"), charKey("6", shifted: "^"),
            charKey("7", shifted: "&"), charKey("8", shifted: "*"), charKey("9", shifted: "("),
            charKey("0", shifted: ")"),
        ]
        if isWide {
            numberRow.append(contentsOf: [charKey("-", shifted: "_"), charKey("=", shifted: "+")])
        }

        var qwertyRow: [DesktopVirtualKey] = [
            DesktopVirtualKey(
                id: "deck.tab",
                label: "⇥",
                systemImage: "arrow.right.to.line",
                accessibilityLabel: "Tab",
                widthWeight: 1.1,
                action: .key(code: "Tab")
            )
        ] + ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"].map { letterKey($0) }
        if isWide {
            qwertyRow.append(contentsOf: [charKey("[", shifted: "{"), charKey("]", shifted: "}"), charKey("\\", shifted: "|")])
        }

        var homeRow = ["a", "s", "d", "f", "g", "h", "j", "k", "l"].map { letterKey($0) }
        homeRow.append(charKey(";", shifted: ":"))
        if isWide {
            homeRow.append(charKey("'", shifted: "\""))
        }

        var bottomAlphaRow: [DesktopVirtualKey] = [
            DesktopVirtualKey(
                id: "deck.shift",
                label: "⇧",
                systemImage: "shift",
                accessibilityLabel: "Shift",
                widthWeight: 1.45,
                action: .modifier(.shift)
            ),
            letterKey("z"), letterKey("x"), letterKey("c"), letterKey("v"),
            letterKey("b"), letterKey("n"), letterKey("m"),
        ]
        if isWide {
            bottomAlphaRow.append(contentsOf: [charKey(",", shifted: "<"), charKey(".", shifted: ">")])
        }
        bottomAlphaRow.append(
            DesktopVirtualKey(
                id: "deck.backspace",
                label: "⌫",
                systemImage: "delete.left",
                accessibilityLabel: "Backspace",
                widthWeight: 1.45,
                action: .key(code: "Backspace", repeatable: true)
            )
        )

        return [numberRow, qwertyRow, homeRow, bottomAlphaRow, deckBottomControlRow()]
    }

    static func deckBottomControlRow() -> [DesktopVirtualKey] {
        [
            DesktopVirtualKey(id: "deck.esc", label: "esc", accessibilityLabel: "Escape", widthWeight: 1.15, action: .key(code: "Escape")),
            DesktopVirtualKey(id: "deck.ctrl", label: "⌃", accessibilityLabel: "Control", widthWeight: 1.0, action: .modifier(.control)),
            DesktopVirtualKey(id: "deck.alt", label: "⌥", accessibilityLabel: "Option Alt", widthWeight: 1.0, action: .modifier(.alt)),
            DesktopVirtualKey(id: "deck.meta", label: "⌘", accessibilityLabel: "Command Meta", widthWeight: 1.0, action: .modifier(.meta)),
            DesktopVirtualKey(id: "deck.space", label: "space", accessibilityLabel: "Space", widthWeight: 2.85, action: .key(code: "Space", repeatable: true)),
            DesktopVirtualKey(
                id: "deck.return",
                label: "return",
                accessibilityLabel: "Enter",
                widthWeight: 1.6,
                isAccentKey: true,
                action: .key(code: "Enter")
            ),
        ]
    }

    /// All distinct keys across quick shortcuts, main rows (wide), deck rows (wide), and Fn rows for contract tests.
    static var allKeys: [DesktopVirtualKey] {
        shortcutBarKeys + mainRows(isWide: true).flatMap { $0 } + deckMainRows(isWide: true).flatMap { $0 } + functionRows().flatMap { $0 }
    }

    /// Synthesizes balanced wire events for a key tap and consumes one-shot sticky modifiers.
    static func synthesizeInput(
        for key: DesktopVirtualKey,
        state: inout DesktopVirtualKeyboardState,
        timestamp: TimeInterval = 0
    ) -> [DesktopInputMessage] {
        switch key.action {
        case let .modifier(kind):
            _ = state.tap(kind, at: timestamp)
            return []

        case let .combo(code, preset):
            let current = state.activeModifiers
            let merged = DesktopModifiers(
                shift: current.shift || preset.shift,
                control: current.control || preset.control,
                alt: current.alt || preset.alt,
                meta: current.meta || preset.meta
            )
            state.consumeSticky()
            return [
                .key(code: code, down: true, modifiers: merged),
                .key(code: code, down: false, modifiers: merged),
            ]

        case let .key(code, shiftedText, _):
            let current = state.activeModifiers
            // When only Shift is active on a symbol key (e.g. Shift+1 -> "!"),
            // send committed text so punctuation is independent of host layout;
            // when Ctrl/Opt/Cmd is also held, preserve the real keycode shortcut.
            if current.shift, !state.hasNonShiftActive, let shiftedText {
                state.consumeSticky()
                return [.text(shiftedText)]
            }
            state.consumeSticky()
            return [
                .key(code: code, down: true, modifiers: current),
                .key(code: code, down: false, modifiers: current),
            ]
        }
    }

    private static func letterKey(_ lower: String) -> DesktopVirtualKey {
        DesktopVirtualKey(
            id: "key.\(lower)",
            label: lower,
            shiftedLabel: lower.uppercased(),
            accessibilityLabel: lower.uppercased(),
            action: .key(code: lower)
        )
    }

    private static func charKey(_ primary: String, shifted: String) -> DesktopVirtualKey {
        DesktopVirtualKey(
            id: "key.\(primary)",
            label: primary,
            shiftedLabel: shifted,
            accessibilityLabel: primary,
            action: .key(code: primary, shiftedText: shifted)
        )
    }
}

/// Docked simulated Computer/Mac virtual keyboard with one-tap switch to Phone IME.
struct DesktopVirtualKeyboardView: View {
    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    let enabled: Bool
    var embeddedInDeck: Bool = false
    var externalFunctionLayer: Binding<Bool>? = nil
    let onInput: (DesktopInputMessage) -> Void
    let onSwitchToPhoneKeyboard: () -> Void
    let onHide: () -> Void

    @State private var keyboardState = DesktopVirtualKeyboardState()
    @State private var localFunctionLayer = false

    private var showFunctionLayer: Bool {
        externalFunctionLayer?.wrappedValue ?? localFunctionLayer
    }

    private func toggleFunctionLayer() {
        if let binding = externalFunctionLayer {
            binding.wrappedValue.toggle()
        } else {
            localFunctionLayer.toggle()
        }
    }

    private var isCompactHeight: Bool { verticalSizeClass == .compact }
    private var isWide: Bool { horizontalSizeClass == .regular || isCompactHeight }
    private var keyHeight: CGFloat {
        if isCompactHeight { return 32 }
        return embeddedInDeck ? 42 : 39
    }
    private var rowSpacing: CGFloat { isCompactHeight ? 4 : (embeddedInDeck ? 6 : 5) }

    var body: some View {
        VStack(spacing: rowSpacing) {
            if !embeddedInDeck {
                uuModeHeaderBar
                quickComboStrip
            }
            VStack(spacing: rowSpacing) {
                let rows = showFunctionLayer
                    ? DesktopVirtualKeyboardCatalog.functionRows()
                    : (embeddedInDeck
                        ? DesktopVirtualKeyboardCatalog.deckMainRows(isWide: isWide)
                        : DesktopVirtualKeyboardCatalog.mainRows(isWide: isWide))
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    keyRow(row)
                }
            }
            .padding(.horizontal, embeddedInDeck ? 6 : 4)
            .padding(.bottom, embeddedInDeck ? 4 : 6)
        }
        .background(embeddedInDeck ? Color.clear : theme.barSurface)
        .overlay(alignment: .top) {
            if !embeddedInDeck {
                Rectangle()
                    .fill(palette.inkSecondary.opacity(0.18))
                    .frame(height: 0.5)
            }
        }
        .opacity(enabled ? 1 : 0.45)
        .allowsHitTesting(enabled)
        .disabled(!enabled)
        .onChange(of: enabled) { _, isEnabled in
            if !isEnabled { keyboardState.resetAll() }
        }
        .onDisappear {
            keyboardState.resetAll()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("desktop.virtualKeyboard")
    }

    /// UU Remote-style mode switch header shared visually with the system IME bar:
    /// `[ 输入法 ]     [ 电脑键盘 ]     [ ✕ ]`
    private var uuModeHeaderBar: some View {
        HStack(spacing: 0) {
            Spacer(minLength: 16)

            Button {
                keyboardState.resetAll()
                triggerSelectionHaptic()
                onSwitchToPhoneKeyboard()
            } label: {
                VStack(spacing: 4) {
                    Text("输入法")
                        .font(SeNocturneType.font(15, weight: .medium))
                        .foregroundStyle(palette.inkSecondary)
                    Capsule()
                        .fill(Color.clear)
                        .frame(width: 44, height: 2.5)
                }
                .frame(minWidth: 72, minHeight: 40)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Switch to phone keyboard"))
            .accessibilityIdentifier("desktop.virtualKeyboard.switchToPhone")

            Spacer(minLength: 16)

            VStack(spacing: 4) {
                Text("电脑键盘")
                    .font(SeNocturneType.font(15, weight: .semibold))
                    .foregroundStyle(palette.accent)
                Capsule()
                    .fill(palette.accent)
                    .frame(width: 56, height: 2.5)
            }
            .frame(minWidth: 80, minHeight: 40)
            .accessibilityAddTraits([.isHeader, .isSelected])

            Spacer(minLength: 8)

            Button {
                keyboardState.resetAll()
                onHide()
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(palette.ink.opacity(0.85))
                    .frame(width: 40, height: 40)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Hide keyboard"))
            .accessibilityIdentifier("desktop.virtualKeyboard.hide")
        }
        .padding(.horizontal, 6)
        .frame(height: 44)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.inkSecondary.opacity(0.14))
                .frame(height: 0.5)
        }
    }

    private var quickComboStrip: some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 5) {
                    ForEach(DesktopVirtualKeyboardCatalog.quickShortcuts) { shortcut in
                        Button {
                            fireKey(shortcut)
                        } label: {
                            Text(shortcut.label)
                                .font(SeNocturneType.font(11.5, weight: .medium, mono: true))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 9)
                                .frame(height: 28)
                                .background(keySurfaceColor, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .strokeBorder(keyBorderColor, lineWidth: 0.5)
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(shortcut.accessibilityLabel))
                    }
                }
                .padding(.vertical, 1)
            }

            Button {
                triggerSelectionHaptic()
                toggleFunctionLayer()
            } label: {
                Text(showFunctionLayer ? "ABC" : "Fn")
                    .font(SeNocturneType.font(12, weight: .semibold, mono: true))
                    .foregroundStyle(showFunctionLayer ? Color.white : palette.ink)
                    .padding(.horizontal, 9)
                    .frame(height: 28)
                    .background(
                        showFunctionLayer ? palette.accent : keySurfaceColor,
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(showFunctionLayer ? Color.clear : keyBorderColor, lineWidth: 0.5)
                    )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(showFunctionLayer ? "Main keyboard" : "Function keys"))
            .accessibilityIdentifier("desktop.virtualKeyboard.fnToggle")
        }
        .padding(.horizontal, 6)
    }

    private func keyRow(_ keys: [DesktopVirtualKey]) -> some View {
        let totalWeight = max(1, keys.reduce(CGFloat(0)) { $0 + $1.widthWeight })
        return GeometryReader { geo in
            let spacing: CGFloat = 3.5
            let usableWidth = max(0, geo.size.width - spacing * CGFloat(max(0, keys.count - 1)))
            HStack(spacing: spacing) {
                ForEach(keys) { key in
                    let width = usableWidth * (key.widthWeight / totalWeight)
                    keyCell(key)
                        .frame(width: width, height: keyHeight)
                }
            }
        }
        .frame(height: keyHeight)
    }

    @ViewBuilder
    private func keyCell(_ key: DesktopVirtualKey) -> some View {
        if case let .modifier(kind) = key.action {
            let modState = keyboardState.state(for: kind)
            DesktopModifierKeyCap(
                key: key,
                toggleState: modState,
                surface: modifierSurfaceColor(for: modState),
                foreground: modifierForegroundColor(for: modState),
                border: modifierBorderColor(for: modState),
                accent: palette.accent,
                onTap: {
                    let next = keyboardState.tap(kind, at: ProcessInfo.processInfo.systemUptime)
                    if next == .locked { triggerMediumHaptic() } else { triggerSelectionHaptic() }
                },
                onLongPress: {
                    let next = keyboardState.toggleLock(kind)
                    if next == .locked { triggerMediumHaptic() } else { triggerSelectionHaptic() }
                }
            )
        } else {
            DesktopRepeatableKeyCap(
                key: key,
                shifted: keyboardState.shift.isActive,
                surface: key.isAccentKey ? palette.accent : keySurfaceColor,
                foreground: key.isAccentKey ? Color.white : palette.ink,
                secondaryForeground: palette.inkSecondary,
                border: key.isAccentKey ? Color.clear : keyBorderColor,
                onFire: { fireKey(key) }
            )
        }
    }

    private func fireKey(_ key: DesktopVirtualKey) {
        guard enabled else { return }
        let messages = DesktopVirtualKeyboardCatalog.synthesizeInput(
            for: key,
            state: &keyboardState,
            timestamp: ProcessInfo.processInfo.systemUptime
        )
        guard !messages.isEmpty else { return }
        triggerLightHaptic()
        for message in messages {
            onInput(message)
        }
    }

    private var keySurfaceColor: Color {
        theme.isNight ? Color.white.opacity(0.11) : Color.white
    }

    private var keyBorderColor: Color {
        theme.isNight ? Color.white.opacity(0.12) : Color.black.opacity(0.12)
    }

    private func modifierSurfaceColor(for state: DesktopModifierToggleState) -> Color {
        switch state {
        case .off: theme.isNight ? Color.white.opacity(0.06) : Color.black.opacity(0.06)
        case .sticky: palette.accentSubtle
        case .locked: palette.accent
        }
    }

    private func modifierForegroundColor(for state: DesktopModifierToggleState) -> Color {
        switch state {
        case .off: palette.ink
        case .sticky: palette.accent
        case .locked: Color.white
        }
    }

    private func modifierBorderColor(for state: DesktopModifierToggleState) -> Color {
        switch state {
        case .off: keyBorderColor
        case .sticky: palette.accent.opacity(0.75)
        case .locked: palette.accent
        }
    }

    private func triggerLightHaptic() {
        let generator = UIImpactFeedbackGenerator(style: .light)
        generator.impactOccurred(intensity: 0.65)
    }

    private func triggerMediumHaptic() {
        let generator = UIImpactFeedbackGenerator(style: .medium)
        generator.impactOccurred(intensity: 0.85)
    }

    private func triggerSelectionHaptic() {
        UISelectionFeedbackGenerator().selectionChanged()
    }
}

private struct DesktopModifierKeyCap: View {
    let key: DesktopVirtualKey
    let toggleState: DesktopModifierToggleState
    let surface: Color
    let foreground: Color
    let border: Color
    let accent: Color
    let onTap: () -> Void
    let onLongPress: () -> Void

    var body: some View {
        ZStack(alignment: .topTrailing) {
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .strokeBorder(border, lineWidth: toggleState == .off ? 0.5 : 1)
                )

            Group {
                if let systemImage = key.systemImage {
                    Image(systemName: toggleState == .locked ? "\(systemImage).fill" : systemImage)
                        .font(.system(size: 13, weight: .semibold))
                } else {
                    Text(key.label)
                        .font(SeNocturneType.font(11.5, weight: .semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
            }
            .foregroundStyle(foreground)
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if toggleState != .off {
                Circle()
                    .fill(toggleState == .locked ? Color.white : accent)
                    .frame(width: 4.5, height: 4.5)
                    .padding(3.5)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture(perform: onTap)
        .onLongPressGesture(minimumDuration: 0.35, perform: onLongPress)
        .accessibilityLabel(Text(key.accessibilityLabel))
        .accessibilityValue(Text(toggleState == .locked ? "Locked" : (toggleState == .sticky ? "On" : "Off")))
        .accessibilityAddTraits(.isButton)
    }
}

private struct DesktopRepeatableKeyCap: View {
    let key: DesktopVirtualKey
    let shifted: Bool
    let surface: Color
    let foreground: Color
    let secondaryForeground: Color
    let border: Color
    let onFire: () -> Void

    @State private var isPressed = false
    @State private var repeatTask: Task<Void, Never>?

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(isPressed ? surface.opacity(0.65) : surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .strokeBorder(border, lineWidth: 0.5)
                )

            if let systemImage = key.systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(foreground)
            } else if let shiftedLabel = key.shiftedLabel, key.label.count == 1, !key.label.first!.isLetter {
                VStack(spacing: 0) {
                    Text(shifted ? key.label : shiftedLabel)
                        .font(SeNocturneType.font(8.5, mono: true))
                        .foregroundStyle(secondaryForeground.opacity(0.8))
                        .lineLimit(1)
                    Text(key.displayLabel(shifted: shifted))
                        .font(SeNocturneType.font(13, weight: .medium, mono: true))
                        .foregroundStyle(foreground)
                        .lineLimit(1)
                }
            } else {
                Text(key.displayLabel(shifted: shifted))
                    .font(SeNocturneType.font(key.label.count > 2 ? 10.5 : 14, weight: .medium, mono: key.label.count <= 2))
                    .foregroundStyle(foreground)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .padding(.horizontal, 2)
            }
        }
        .scaleEffect(isPressed ? 0.94 : 1.0)
        .animation(.easeOut(duration: 0.08), value: isPressed)
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 0)
                .onChanged { _ in
                    guard !isPressed else { return }
                    isPressed = true
                    onFire()
                    if key.isRepeatable {
                        repeatTask?.cancel()
                        repeatTask = Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(380))
                            while !Task.isCancelled {
                                onFire()
                                try? await Task.sleep(for: .milliseconds(65))
                            }
                        }
                    }
                }
                .onEnded { _ in
                    isPressed = false
                    repeatTask?.cancel()
                    repeatTask = nil
                }
        )
        .onDisappear {
            isPressed = false
            repeatTask?.cancel()
            repeatTask = nil
        }
        .accessibilityLabel(Text(key.accessibilityLabel))
        .accessibilityAddTraits(.isButton)
    }
}
