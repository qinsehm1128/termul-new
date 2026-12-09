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
        /// Local Caps Lock: toggles `.shift` lock inside `DesktopVirtualKeyboardState`
        /// so older/newer hosts work without requiring a `"CapsLock"` wire keycode.
        case capsLock
        /// Local Fn layer toggle (bottom-left physical `fn` key).
        case toggleFunctionLayer
        /// Compact MacBook inverted-T arrow cluster (`←`, stacked `↑`/`↓`, `→`).
        case arrowCluster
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

/// Complete Mac US ANSI key layouts & wire-message synthesis for the simulated
/// computer keyboard. Every emitted key code matches `src-tauri/src/screen/input.rs::parse_key`.
nonisolated enum DesktopVirtualKeyboardCatalog {
    /// Pinned top-left Escape key matching physical MacBook / Magic Keyboard placement.
    static let escapeKey = DesktopVirtualKey(
        id: "top.esc",
        label: "esc",
        accessibilityLabel: "Escape",
        action: .key(code: "Escape")
    )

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

    /// Scrollable Mac combos between the pinned top-left `esc` and pinned top-right `Fn` button.
    static let topStripShortcuts: [DesktopVirtualKey] = [
        DesktopVirtualKey(id: "strip.shiftTab", label: "⇧Tab", accessibilityLabel: "Shift Tab", action: .combo(code: "Tab", modifiers: DesktopModifiers(shift: true))),
        DesktopVirtualKey(id: "strip.copy", label: "⌘C", accessibilityLabel: "Command C", action: .combo(code: "c", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "strip.paste", label: "⌘V", accessibilityLabel: "Command V", action: .combo(code: "v", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "strip.undo", label: "⌘Z", accessibilityLabel: "Command Z", action: .combo(code: "z", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "strip.selectAll", label: "⌘A", accessibilityLabel: "Command A", action: .combo(code: "a", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "strip.ctrlC", label: "⌃C", accessibilityLabel: "Control C", action: .combo(code: "c", modifiers: DesktopModifiers(control: true))),
        DesktopVirtualKey(id: "strip.spotlight", label: "⌘Space", accessibilityLabel: "Command Space", action: .combo(code: "Space", modifiers: DesktopModifiers(meta: true))),
        DesktopVirtualKey(id: "strip.cmdTab", label: "⌘Tab", accessibilityLabel: "Command Tab", action: .combo(code: "Tab", modifiers: DesktopModifiers(meta: true))),
        inputSourceSwitch,
    ]

    /// Wire keys inside the inverted-T arrow cluster (`DesktopArrowClusterCell`).
    static let arrowLeftKey = DesktopVirtualKey(
        id: "key.arrowLeft",
        label: "←",
        accessibilityLabel: "Left Arrow",
        action: .key(code: "ArrowLeft", repeatable: true)
    )
    static let arrowUpKey = DesktopVirtualKey(
        id: "key.arrowUp",
        label: "↑",
        accessibilityLabel: "Up Arrow",
        action: .key(code: "ArrowUp", repeatable: true)
    )
    static let arrowDownKey = DesktopVirtualKey(
        id: "key.arrowDown",
        label: "↓",
        accessibilityLabel: "Down Arrow",
        action: .key(code: "ArrowDown", repeatable: true)
    )
    static let arrowRightKey = DesktopVirtualKey(
        id: "key.arrowRight",
        label: "→",
        accessibilityLabel: "Right Arrow",
        action: .key(code: "ArrowRight", repeatable: true)
    )
    static let arrowClusterKeys: [DesktopVirtualKey] = [
        arrowLeftKey, arrowUpKey, arrowDownKey, arrowRightKey,
    ]

    /// Unified physical Mac US ANSI main keyboard layout (rows 1–5):
    /// - Row 1: `` ` ~ `` `1`–`0` `-` `=` `⌫`
    /// - Row 2: `⇥` `Q`–`P` `[` `]` (wide adds `\`)
    /// - Row 3: `⇪` `A`–`L` `;` (wide adds `'`) `↩`
    /// - Row 4: `⇧` `Z`–`M` `,` `.` `/` `⇧`
    /// - Row 5: `fn` `⌃` `⌥` `⌘` `space` `⌘` (wide adds `⌥`) + inverted-T arrows
    static func mainRows(isWide: Bool) -> [[DesktopVirtualKey]] {
        let numberRow: [DesktopVirtualKey] = [
            charKey("`", shifted: "~"),
            charKey("1", shifted: "!"), charKey("2", shifted: "@"), charKey("3", shifted: "#"),
            charKey("4", shifted: "$"), charKey("5", shifted: "%"), charKey("6", shifted: "^"),
            charKey("7", shifted: "&"), charKey("8", shifted: "*"), charKey("9", shifted: "("),
            charKey("0", shifted: ")"), charKey("-", shifted: "_"), charKey("=", shifted: "+"),
            DesktopVirtualKey(
                id: "key.backspace",
                label: "⌫",
                systemImage: "delete.left",
                accessibilityLabel: "Backspace",
                widthWeight: 1.45,
                action: .key(code: "Backspace", repeatable: true)
            ),
        ]

        var qwertyRow: [DesktopVirtualKey] = [
            DesktopVirtualKey(
                id: "key.tab",
                label: "⇥",
                systemImage: "arrow.right.to.line",
                accessibilityLabel: "Tab",
                widthWeight: 1.35,
                action: .key(code: "Tab")
            )
        ] + ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"].map { letterKey($0) }
        qwertyRow.append(contentsOf: [
            charKey("[", shifted: "{"),
            charKey("]", shifted: "}"),
        ])
        if isWide {
            qwertyRow.append(charKey("\\", shifted: "|"))
        }

        var homeRow: [DesktopVirtualKey] = [
            DesktopVirtualKey(
                id: "mod.capsLock",
                label: "⇪",
                systemImage: "capslock",
                accessibilityLabel: "Caps Lock",
                widthWeight: 1.55,
                action: .capsLock
            )
        ] + ["a", "s", "d", "f", "g", "h", "j", "k", "l"].map { letterKey($0) }
        homeRow.append(charKey(";", shifted: ":"))
        if isWide {
            homeRow.append(charKey("'", shifted: "\""))
        }
        homeRow.append(
            DesktopVirtualKey(
                id: "key.enter",
                label: "↩",
                systemImage: "return",
                accessibilityLabel: "Enter",
                widthWeight: 1.65,
                isAccentKey: true,
                action: .key(code: "Enter")
            )
        )

        let shiftRow: [DesktopVirtualKey] = [
            DesktopVirtualKey(
                id: "mod.shift.left",
                label: "⇧",
                systemImage: "shift",
                accessibilityLabel: "Left Shift",
                widthWeight: 1.8,
                action: .modifier(.shift)
            ),
            letterKey("z"), letterKey("x"), letterKey("c"), letterKey("v"),
            letterKey("b"), letterKey("n"), letterKey("m"),
            charKey(",", shifted: "<"),
            charKey(".", shifted: ">"),
            charKey("/", shifted: "?"),
            DesktopVirtualKey(
                id: "mod.shift.right",
                label: "⇧",
                systemImage: "shift",
                accessibilityLabel: "Right Shift",
                widthWeight: isWide ? 1.4 : 1.2,
                action: .modifier(.shift)
            ),
        ]

        return [numberRow, qwertyRow, homeRow, shiftRow, bottomControlRow(isWide: isWide)]
    }

    /// Unified deck main rows share the exact same Mac US ANSI geometry as `mainRows`.
    static func deckMainRows(isWide: Bool) -> [[DesktopVirtualKey]] {
        mainRows(isWide: isWide)
    }

    static func functionRows(isWide: Bool = false) -> [[DesktopVirtualKey]] {
        let fRow1 = (1...6).map { n in
            DesktopVirtualKey(id: "fn.F\(n)", label: "F\(n)", action: .key(code: "F\(n)"))
        }
        let fRow2 = (7...12).map { n in
            DesktopVirtualKey(id: "fn.F\(n)", label: "F\(n)", action: .key(code: "F\(n)"))
        }
        let symbolRow: [DesktopVirtualKey] = [
            charKey("`", shifted: "~"),
            charKey("-", shifted: "_"),
            charKey("=", shifted: "+"),
            charKey("[", shifted: "{"),
            charKey("]", shifted: "}"),
            charKey("\\", shifted: "|"),
            charKey(";", shifted: ":"),
            charKey("'", shifted: "\""),
            charKey(",", shifted: "<"),
            charKey(".", shifted: ">"),
            charKey("/", shifted: "?"),
            DesktopVirtualKey(
                id: "fn.delete",
                label: "⌦",
                systemImage: "delete.right",
                accessibilityLabel: "Forward Delete",
                widthWeight: 1.35,
                action: .key(code: "Delete", repeatable: true)
            ),
        ]
        let navRow: [DesktopVirtualKey] = [
            DesktopVirtualKey(
                id: "fn.shift",
                label: "⇧",
                systemImage: "shift",
                accessibilityLabel: "Shift",
                widthWeight: 1.2,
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
                widthWeight: 1.2,
                action: .key(code: "Backspace", repeatable: true)
            ),
        ]
        return [fRow1, fRow2, symbolRow, navRow, bottomControlRow(isWide: isWide)]
    }

    /// Authentic MacBook physical bottom row:
    /// `fn`, `⌃`, `⌥`, `⌘`, `space`, `⌘`, (wide adds `⌥`), and compact inverted-T arrows.
    static func bottomControlRow(isWide: Bool = false) -> [DesktopVirtualKey] {
        var row: [DesktopVirtualKey] = [
            DesktopVirtualKey(id: "mod.fn", label: "fn", accessibilityLabel: "Fn", widthWeight: 1.0, action: .toggleFunctionLayer),
            DesktopVirtualKey(id: "mod.ctrl", label: "⌃", accessibilityLabel: "Control", widthWeight: 1.0, action: .modifier(.control)),
            DesktopVirtualKey(id: "mod.alt.left", label: "⌥", accessibilityLabel: "Left Option", widthWeight: 1.0, action: .modifier(.alt)),
            DesktopVirtualKey(id: "mod.meta.left", label: "⌘", accessibilityLabel: "Left Command", widthWeight: 1.15, action: .modifier(.meta)),
            DesktopVirtualKey(id: "key.space", label: "space", accessibilityLabel: "Space", widthWeight: isWide ? 4.0 : 3.6, action: .key(code: "Space", repeatable: true)),
            DesktopVirtualKey(id: "mod.meta.right", label: "⌘", accessibilityLabel: "Right Command", widthWeight: 1.15, action: .modifier(.meta)),
        ]
        if isWide {
            row.append(
                DesktopVirtualKey(id: "mod.alt.right", label: "⌥", accessibilityLabel: "Right Option", widthWeight: 1.0, action: .modifier(.alt))
            )
        }
        row.append(
            DesktopVirtualKey(
                id: "key.arrowCluster",
                label: "←↑↓→",
                accessibilityLabel: "Arrow Keys",
                widthWeight: isWide ? 3.2 : 2.9,
                action: .arrowCluster
            )
        )
        return row
    }

    static func deckBottomControlRow(isWide: Bool = false) -> [DesktopVirtualKey] {
        bottomControlRow(isWide: isWide)
    }

    /// All distinct keys across top strip, shortcuts, main rows, Fn rows, and inverted-T arrows for contract tests.
    static var allKeys: [DesktopVirtualKey] {
        [escapeKey]
            + shortcutBarKeys
            + topStripShortcuts
            + mainRows(isWide: true).flatMap { $0 }
            + mainRows(isWide: false).flatMap { $0 }
            + functionRows(isWide: true).flatMap { $0 }
            + arrowClusterKeys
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

        case .capsLock:
            _ = state.toggleLock(.shift)
            return []

        case .toggleFunctionLayer, .arrowCluster:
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

/// Docked simulated Computer/Mac virtual keyboard with real Mac US ANSI layout
/// and one-tap switch to Phone IME.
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
        if isCompactHeight { return 30 }
        return embeddedInDeck ? 39 : 38
    }
    private var rowSpacing: CGFloat { isCompactHeight ? 3.5 : 5 }

    var body: some View {
        VStack(spacing: rowSpacing) {
            if !embeddedInDeck {
                uuModeHeaderBar
            }
            topFunctionStrip
            VStack(spacing: rowSpacing) {
                let rows = showFunctionLayer
                    ? DesktopVirtualKeyboardCatalog.functionRows(isWide: isWide)
                    : DesktopVirtualKeyboardCatalog.mainRows(isWide: isWide)
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    keyRow(row)
                }
            }
            .padding(.horizontal, embeddedInDeck ? 4 : 4)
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

    /// Always-visible top function & shortcut strip:
    /// pinned top-left `esc` | scrollable Mac combos | pinned top-right `Fn`/`ABC`.
    private var topFunctionStrip: some View {
        HStack(spacing: 5) {
            Button {
                fireKey(DesktopVirtualKeyboardCatalog.escapeKey)
            } label: {
                Text(DesktopVirtualKeyboardCatalog.escapeKey.label)
                    .font(SeNocturneType.font(11.5, weight: .semibold, mono: true))
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 10)
                    .frame(minWidth: 40, minHeight: 28, maxHeight: 28)
                    .background(modifierSurfaceColor(for: .off), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(keyBorderColor, lineWidth: 0.5)
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(DesktopVirtualKeyboardCatalog.escapeKey.accessibilityLabel))
            .accessibilityIdentifier("desktop.virtualKeyboard.esc")

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 5) {
                    ForEach(DesktopVirtualKeyboardCatalog.topStripShortcuts) { shortcut in
                        Button {
                            fireKey(shortcut)
                        } label: {
                            Text(shortcut.label)
                                .font(SeNocturneType.font(11.5, weight: .medium, mono: true))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 8.5)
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
                    .frame(minWidth: 38, minHeight: 28, maxHeight: 28)
                    .background(
                        showFunctionLayer ? palette.accent : modifierSurfaceColor(for: .off),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(showFunctionLayer ? Color.clear : keyBorderColor, lineWidth: 0.5)
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(showFunctionLayer ? "Main keyboard" : "Function keys"))
            .accessibilityIdentifier("desktop.virtualKeyboard.fnToggle")
        }
        .padding(.horizontal, 4)
    }

    private func keyRow(_ keys: [DesktopVirtualKey]) -> some View {
        let totalWeight = max(1, keys.reduce(CGFloat(0)) { $0 + $1.widthWeight })
        return GeometryReader { geo in
            let spacing: CGFloat = keys.count >= 13 ? 2.5 : 3.5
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
        switch key.action {
        case let .modifier(kind):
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

        case .capsLock:
            let capState: DesktopModifierToggleState = keyboardState.shift == .locked ? .locked : .off
            DesktopModifierKeyCap(
                key: key,
                toggleState: capState,
                surface: modifierSurfaceColor(for: capState),
                foreground: modifierForegroundColor(for: capState),
                border: modifierBorderColor(for: capState),
                accent: palette.accent,
                onTap: {
                    let next = keyboardState.toggleLock(.shift)
                    if next == .locked { triggerMediumHaptic() } else { triggerSelectionHaptic() }
                },
                onLongPress: {
                    let next = keyboardState.toggleLock(.shift)
                    if next == .locked { triggerMediumHaptic() } else { triggerSelectionHaptic() }
                }
            )

        case .toggleFunctionLayer:
            let activeState: DesktopModifierToggleState = showFunctionLayer ? .locked : .off
            DesktopModifierKeyCap(
                key: key,
                toggleState: activeState,
                surface: modifierSurfaceColor(for: activeState),
                foreground: modifierForegroundColor(for: activeState),
                border: modifierBorderColor(for: activeState),
                accent: palette.accent,
                onTap: {
                    triggerSelectionHaptic()
                    toggleFunctionLayer()
                },
                onLongPress: {
                    triggerSelectionHaptic()
                    toggleFunctionLayer()
                }
            )

        case .arrowCluster:
            DesktopArrowClusterCell(
                surface: modifierSurfaceColor(for: .off),
                foreground: palette.ink,
                border: keyBorderColor,
                onFire: { arrowKey in fireKey(arrowKey) }
            )

        case .key, .combo:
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

/// Compact MacBook inverted-T arrow cluster:
/// Left `←` and right `→` sit visually aligned with `↓` at the bottom half
/// (forming the authentic inverted-T silhouette) while their hit targets cover
/// the full column height for effortless touch accuracy.
private struct DesktopArrowClusterCell: View {
    let surface: Color
    let foreground: Color
    let border: Color
    let onFire: (DesktopVirtualKey) -> Void

    var body: some View {
        GeometryReader { geo in
            let colSpacing: CGFloat = 2.5
            let verticalGap: CGFloat = 2
            let halfHeight = max(12, (geo.size.height - verticalGap) / 2)
            let colWidth = max(12, (geo.size.width - colSpacing * 2) / 3)

            HStack(spacing: colSpacing) {
                DesktopArrowCap(
                    key: DesktopVirtualKeyboardCatalog.arrowLeftKey,
                    visualHeight: halfHeight,
                    surface: surface,
                    foreground: foreground,
                    border: border,
                    accessibilityID: "desktop.virtualKeyboard.arrowLeft",
                    onFire: { onFire(DesktopVirtualKeyboardCatalog.arrowLeftKey) }
                )
                .frame(width: colWidth, height: geo.size.height)

                VStack(spacing: verticalGap) {
                    DesktopArrowCap(
                        key: DesktopVirtualKeyboardCatalog.arrowUpKey,
                        visualHeight: halfHeight,
                        surface: surface,
                        foreground: foreground,
                        border: border,
                        accessibilityID: "desktop.virtualKeyboard.arrowUp",
                        onFire: { onFire(DesktopVirtualKeyboardCatalog.arrowUpKey) }
                    )
                    .frame(width: colWidth, height: halfHeight)

                    DesktopArrowCap(
                        key: DesktopVirtualKeyboardCatalog.arrowDownKey,
                        visualHeight: halfHeight,
                        surface: surface,
                        foreground: foreground,
                        border: border,
                        accessibilityID: "desktop.virtualKeyboard.arrowDown",
                        onFire: { onFire(DesktopVirtualKeyboardCatalog.arrowDownKey) }
                    )
                    .frame(width: colWidth, height: halfHeight)
                }
                .frame(width: colWidth, height: geo.size.height)

                DesktopArrowCap(
                    key: DesktopVirtualKeyboardCatalog.arrowRightKey,
                    visualHeight: halfHeight,
                    surface: surface,
                    foreground: foreground,
                    border: border,
                    accessibilityID: "desktop.virtualKeyboard.arrowRight",
                    onFire: { onFire(DesktopVirtualKeyboardCatalog.arrowRightKey) }
                )
                .frame(width: colWidth, height: geo.size.height)
            }
        }
    }
}

private struct DesktopArrowCap: View {
    let key: DesktopVirtualKey
    let visualHeight: CGFloat
    let surface: Color
    let foreground: Color
    let border: Color
    let accessibilityID: String
    let onFire: () -> Void

    @State private var isPressed = false
    @State private var repeatTask: Task<Void, Never>?

    var body: some View {
        ZStack(alignment: .bottom) {
            Color.clear
            ZStack {
                RoundedRectangle(cornerRadius: 4.5, style: .continuous)
                    .fill(isPressed ? surface.opacity(0.6) : surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 4.5, style: .continuous)
                            .strokeBorder(border, lineWidth: 0.5)
                    )
                Text(key.label)
                    .font(SeNocturneType.font(10.5, weight: .semibold, mono: true))
                    .foregroundStyle(foreground)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .frame(height: visualHeight)
            .scaleEffect(isPressed ? 0.92 : 1.0)
            .animation(.easeOut(duration: 0.08), value: isPressed)
        }
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 0)
                .onChanged { _ in
                    guard !isPressed else { return }
                    isPressed = true
                    onFire()
                    repeatTask?.cancel()
                    repeatTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(380))
                        while !Task.isCancelled {
                            onFire()
                            try? await Task.sleep(for: .milliseconds(65))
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
        .accessibilityIdentifier(accessibilityID)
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
                        .font(.system(size: 12.5, weight: .semibold))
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
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(foreground)
            } else if let shiftedLabel = key.shiftedLabel, key.label.count == 1, !key.label.first!.isLetter {
                VStack(spacing: 0) {
                    Text(shifted ? key.label : shiftedLabel)
                        .font(SeNocturneType.font(8, mono: true))
                        .foregroundStyle(secondaryForeground.opacity(0.8))
                        .lineLimit(1)
                        .minimumScaleFactor(0.65)
                    Text(key.displayLabel(shifted: shifted))
                        .font(SeNocturneType.font(12.5, weight: .medium, mono: true))
                        .foregroundStyle(foreground)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                }
                .padding(.horizontal, 1)
            } else {
                Text(key.displayLabel(shifted: shifted))
                    .font(SeNocturneType.font(key.label.count > 2 ? 10.5 : 13.5, weight: .medium, mono: key.label.count <= 2))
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
