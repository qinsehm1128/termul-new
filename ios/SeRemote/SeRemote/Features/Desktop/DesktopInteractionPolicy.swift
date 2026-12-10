import Foundation
import CoreGraphics

/// Local-only viewport. The host's pixel size / Retina scale / desktop origin do
/// not enter normalized input coordinates: the selected display ID is the space.
struct DesktopLocalViewport: Equatable {
    var contentMode: DesktopCanvasContentMode = .fit
    var zoom: CGFloat = 1
    var pan: CGSize = .zero

    /// Double-tapping with two fingers toggles between these zoom levels.
    static let quickZoomToggle: CGFloat = 2.2

    func imageRect(in bounds: CGRect, imageSize: CGSize) -> CGRect {
        guard bounds.width > 0, bounds.height > 0,
              imageSize.width > 0, imageSize.height > 0 else { return .zero }
        let scale = contentMode.scale(for: bounds.size, imageSize: imageSize) * zoom
        let size = CGSize(width: imageSize.width * scale, height: imageSize.height * scale)
        return CGRect(x: bounds.midX - size.width / 2 + pan.width,
                      y: bounds.midY - size.height / 2 + pan.height,
                      width: size.width, height: size.height)
    }

    /// Reject letterbox taps instead of moving the remote pointer to an edge.
    func normalized(_ point: CGPoint, in bounds: CGRect, imageSize: CGSize) -> CGPoint? {
        let rect = imageRect(in: bounds, imageSize: imageSize)
        guard rect.width > 0, rect.height > 0,
              point.x.isFinite, point.y.isFinite,
              point.x >= rect.minX, point.x <= rect.maxX,
              point.y >= rect.minY, point.y <= rect.maxY else { return nil }
        return CGPoint(x: (point.x - rect.minX) / rect.width,
                       y: (point.y - rect.minY) / rect.height)
    }

    /// Active drags keep tracking at the nearest edge after leaving the image.
    /// This is deliberately separate from normalized(), which rejects taps.
    func clampedNormalized(_ point: CGPoint, in bounds: CGRect, imageSize: CGSize) -> CGPoint? {
        let rect = imageRect(in: bounds, imageSize: imageSize)
        guard rect.width > 0, rect.height > 0,
              point.x.isFinite, point.y.isFinite else { return nil }
        return CGPoint(x: min(1, max(0, (point.x - rect.minX) / rect.width)),
                       y: min(1, max(0, (point.y - rect.minY) / rect.height)))
    }

    /// True whenever the rendered image overflows the visible canvas bounds
    /// (from pinch zoom or fill cropping), so panning changes what is visible.
    func canPan(in bounds: CGRect, imageSize: CGSize) -> Bool {
        let rect = imageRect(in: bounds, imageSize: imageSize)
        return rect.width > bounds.width + 1 || rect.height > bounds.height + 1
    }

    mutating func constrain(in bounds: CGRect, imageSize: CGSize) {
        zoom = min(5, max(1, zoom.isFinite ? zoom : 1))
        let rect = imageRect(in: bounds, imageSize: imageSize)
        let x = max(0, (rect.width - bounds.width) / 2)
        let y = max(0, (rect.height - bounds.height) / 2)
        pan.width = min(x, max(-x, pan.width.isFinite ? pan.width : 0))
        pan.height = min(y, max(-y, pan.height.isFinite ? pan.height : 0))
    }

    /// Keeps a normalized host pointer inside the visible canvas when zoomed in
    /// by nudging `pan` only when the pointer crosses an inner margin.
    mutating func followPointer(_ normalized: CGPoint, in bounds: CGRect, imageSize: CGSize) {
        guard canPan(in: bounds, imageSize: imageSize) else { return }
        let rect = imageRect(in: bounds, imageSize: imageSize)
        let px = rect.minX + normalized.x * rect.width
        let py = rect.minY + normalized.y * rect.height
        let marginX = min(44, bounds.width * 0.14)
        let marginY = min(44, bounds.height * 0.14)
        if px < bounds.minX + marginX { pan.width += (bounds.minX + marginX) - px }
        else if px > bounds.maxX - marginX { pan.width -= px - (bounds.maxX - marginX) }
        if py < bounds.minY + marginY { pan.height += (bounds.minY + marginY) - py }
        else if py > bounds.maxY - marginY { pan.height -= py - (bounds.maxY - marginY) }
        constrain(in: bounds, imageSize: imageSize)
    }

    mutating func magnify(by factor: CGFloat, around anchor: CGPoint, in bounds: CGRect, imageSize: CGSize) {
        guard factor.isFinite, factor > 0 else { return }
        let before = imageRect(in: bounds, imageSize: imageSize)
        let oldZoom = zoom
        zoom = min(5, max(1, zoom * factor))
        let ratio = zoom / oldZoom
        pan.width = anchor.x - bounds.midX - (anchor.x - before.midX) * ratio
        pan.height = anchor.y - bounds.midY - (anchor.y - before.midY) * ratio
        constrain(in: bounds, imageSize: imageSize)
    }

    /// Two-finger double-tap: toggles between 1x and `quickZoomToggle`, anchored at the tap.
    @discardableResult
    mutating func toggleQuickZoom(around anchor: CGPoint, in bounds: CGRect, imageSize: CGSize) -> CGFloat {
        let target: CGFloat = zoom > 1.01 ? 1 : Self.quickZoomToggle
        magnify(by: target / max(0.0001, zoom), around: anchor, in: bounds, imageSize: imageSize)
        // `x * (y / x)` is not exactly `y` in floating point; land on the exact level.
        if abs(zoom - target) < 0.001 { zoom = target }
        return zoom
    }
}

/// Fit (letterbox) vs Fill (crop to fill, 裁剪铺满) for the desktop canvas.
nonisolated enum DesktopCanvasContentMode: String, CaseIterable, Identifiable, Sendable {
    case fit
    case fill

    var id: String { rawValue }

    var title: String {
        switch self {
        case .fit: String(localized: "适配")
        case .fill: String(localized: "铺满")
        }
    }

    var accessibilityLabel: String {
        switch self {
        case .fit: String(localized: "适应屏幕，保持完整画面")
        case .fill: String(localized: "铺满屏幕，裁剪边缘")
        }
    }

    /// Scale factor applied to the image so it fits inside or covers the bounds.
    func scale(for bounds: CGSize, imageSize: CGSize) -> CGFloat {
        guard bounds.width > 0, bounds.height > 0,
              imageSize.width > 0, imageSize.height > 0 else { return 1 }
        let horizontal = bounds.width / imageSize.width
        let vertical = bounds.height / imageSize.height
        switch self {
        case .fit: return min(horizontal, vertical)
        case .fill: return max(horizontal, vertical)
        }
    }

    /// The fraction of the image that remains visible (0...1). Fill crops the
    /// overflowing axis; Fit always shows everything.
    func visibleFraction(for bounds: CGSize, imageSize: CGSize) -> CGSize {
        guard bounds.width > 0, bounds.height > 0,
              imageSize.width > 0, imageSize.height > 0 else { return .zero }
        let factor = scale(for: bounds, imageSize: imageSize)
        return CGSize(width: min(1, bounds.width / (imageSize.width * factor)),
                      height: min(1, bounds.height / (imageSize.height * factor)))
    }

    var toggled: DesktopCanvasContentMode { self == .fit ? .fill : .fit }
}

nonisolated enum DesktopKeyboardPolicy {
    static let hardwareShortcutInputs = "abcdefghijklmnopqrstuvwxyz0123456789-=[]\\;'`,./!@#$%^&*()_+{}|:\"<>?~ "

    static func committedKeyCode(_ text: String, hasModifiers: Bool) -> String? {
        // Enter/Tab are actions, including with no sticky modifier. Ordinary
        // text and multi-scalar/multi-character IME commits stay on the text path.
        if text == "\n" || text == "\r" { return "Enter" }
        if text == "\t" { return "Tab" }
        return hasModifiers ? hostKeyCode(text) : nil
    }

    static func hardwareKeyCode(_ usage: Int) -> String? {
        // USB HID Keyboard/Keypad usages. The wire contract accepts F1-F12 only.
        if (58...69).contains(usage) { return "F\(usage - 57)" }
        switch usage {
        case 74: return "Home"
        case 75: return "PageUp"
        case 76: return "Delete" // Forward Delete, not Backspace.
        case 77: return "End"
        case 78: return "PageDown"
        default: return nil
        }
    }

    static func consumesHardwareUsage(_ usage: Int) -> Bool {
        // F13-F24 have no valid wire code. Swallow them rather than inserting
        // UIKit's private-use function-key characters into the remote text path.
        hardwareKeyCode(usage) != nil || (104...115).contains(usage)
    }

    static func hostKeyCode(_ input: String) -> String? {
        if let special = [" ": "Space", "\n": "Enter", "\r": "Enter", "\t": "Tab"][input] {
            return special
        }
        // Host parse_key accepts a single Unicode scalar, not DOM KeyA / Digit1.
        guard input.unicodeScalars.count == 1,
              let scalar = input.unicodeScalars.first,
              !CharacterSet.controlCharacters.contains(scalar) else { return nil }
        let lowered = input.lowercased()
        return lowered.unicodeScalars.count == 1 ? lowered : input
    }
}

/// Pure buffer logic for `DesktopKeyboardTextView` (native iOS system IME /
/// Chinese Pinyin composition). Keeps a zero-width sentinel so Backspace always
/// fires even when the field is logically empty, never emits text while
/// `markedTextRange` is active, and routes committed Enter/Tab or modified keys
/// through `DesktopKeyboardPolicy`.
nonisolated enum DesktopKeyboardCommitBuffer {
    static let sentinel = "\u{200B}"

    nonisolated struct ChangeResult: Equatable, Sendable {
        let messages: [DesktopInputMessage]
        let resetText: String?
    }

    nonisolated struct DeleteResult: Equatable, Sendable {
        let shouldCallSuper: Bool
        let messages: [DesktopInputMessage]
        let ensureSentinel: Bool
    }

    static func processTextChange(
        text: String,
        hasMarkedText: Bool,
        inputEnabled: Bool,
        modifiers: DesktopModifiers
    ) -> ChangeResult {
        guard !hasMarkedText else {
            return ChangeResult(messages: [], resetText: nil)
        }
        let committed = text.replacingOccurrences(of: sentinel, with: "")
        if committed.isEmpty {
            return ChangeResult(messages: [], resetText: text == sentinel ? nil : sentinel)
        }
        guard inputEnabled else {
            return ChangeResult(messages: [], resetText: sentinel)
        }
        let hasModifiers = modifiers.shift || modifiers.control || modifiers.alt || modifiers.meta
        if let code = DesktopKeyboardPolicy.committedKeyCode(committed, hasModifiers: hasModifiers) {
            return ChangeResult(
                messages: [
                    .key(code: code, down: true, modifiers: modifiers),
                    .key(code: code, down: false, modifiers: modifiers),
                ],
                resetText: sentinel
            )
        }
        return ChangeResult(messages: [.text(committed)], resetText: sentinel)
    }

    static func processDeleteBackward(
        hasMarkedText: Bool,
        inputEnabled: Bool,
        modifiers: DesktopModifiers
    ) -> DeleteResult {
        if hasMarkedText {
            return DeleteResult(shouldCallSuper: true, messages: [], ensureSentinel: false)
        }
        guard inputEnabled else {
            return DeleteResult(shouldCallSuper: false, messages: [], ensureSentinel: true)
        }
        return DeleteResult(
            shouldCallSuper: false,
            messages: [
                .key(code: "Backspace", down: true, modifiers: modifiers),
                .key(code: "Backspace", down: false, modifiers: modifiers),
            ],
            ensureSentinel: true
        )
    }
}

/// Pure gating rules for the native iOS system IME bridge so portrait and
/// fullscreen bridges never fight for first responder, and switching to `.phone`
/// always arms control before marking the keyboard visible.
nonisolated enum DesktopKeyboardBridgePolicy {
    static func portraitBridgeActive(
        keyboardVisible: Bool,
        mode: DesktopKeyboardMode,
        acceptsInput: Bool,
        fullscreenPresented: Bool
    ) -> Bool {
        keyboardVisible && mode == .phone && acceptsInput && !fullscreenPresented
    }

    static func fullscreenBridgeActive(
        keyboardVisible: Bool,
        mode: DesktopKeyboardMode,
        acceptsInput: Bool
    ) -> Bool {
        keyboardVisible && mode == .phone && acceptsInput
    }

    /// Arms control via `armControl` first; only activates the requested
    /// keyboard mode when control is actually accepted so `.onChange(of: acceptsInput)`
    /// cannot immediately reset `keyboardVisible` back to `false`.
    static func switchMode(
        to mode: DesktopKeyboardMode,
        armControl: () -> Bool
    ) -> (mode: DesktopKeyboardMode, keyboardVisible: Bool)? {
        guard armControl() else { return nil }
        return (mode, true)
    }
}

/// Accumulates sub-integer trackpad scroll deltas so slow 120 Hz two-finger
/// gestures emit smooth integer host steps without dropping fractional motion.
nonisolated struct DesktopTrackpadScrollAccumulator: Equatable, Sendable {
    private var remainderX: CGFloat = 0
    private var remainderY: CGFloat = 0

    mutating func ingest(_ delta: CGSize) -> CGSize? {
        guard delta.width.isFinite, delta.height.isFinite else { return nil }
        remainderX += delta.width
        remainderY += delta.height
        let stepX = remainderX.rounded(.towardZero)
        let stepY = remainderY.rounded(.towardZero)
        remainderX -= stepX
        remainderY -= stepY
        guard stepX != 0 || stepY != 0 else { return nil }
        return CGSize(width: stepX, height: stepY)
    }

    mutating func reset() {
        remainderX = 0
        remainderY = 0
    }
}

enum DesktopInteractionMode: String, CaseIterable, Identifiable {
    case trackpad, direct
    var id: String { rawValue }
    var title: String {
        switch self {
        case .trackpad: String(localized: "Trackpad")
        case .direct: String(localized: "Direct touch")
        }
    }
}

/// Shared gate for touch, accessibility, soft keyboard and hardware keyboard.
enum DesktopInteractionPolicy {
    static func canControl(deviceAllowed: Bool, hostAllowed: Bool, active: Bool, streaming: Bool) -> Bool {
        deviceAllowed && hostAllowed && active && streaming
    }

    static func relativePointer(_ pointer: CGPoint, delta: CGSize, renderedSize: CGSize) -> CGPoint {
        guard renderedSize.width > 0, renderedSize.height > 0 else { return pointer }
        return CGPoint(x: min(1, max(0, pointer.x + delta.width / renderedSize.width)),
                       y: min(1, max(0, pointer.y + delta.height / renderedSize.height)))
    }
}

// MARK: - Session toolbar (T4)

/// The 64 pt bottom toolbar's content model: fixed order, pure fold rules.
nonisolated enum DesktopSessionToolbar {
    nonisolated enum Item: String, CaseIterable, Identifiable, Sendable {
        case sleep
        case spotlight
        case allWindows
        case systemKeys
        case screenshot
        case dictation
        case keyboard
        case display
        case more

        var id: String { rawValue }

        /// Left-to-right order from the prototype; `allCases` is this order.
        static let order: [Item] = [.sleep, .spotlight, .allWindows, .systemKeys, .screenshot,
                                    .dictation, .keyboard, .display, .more]

        /// Fold priority when space is short: the first entry folds first.
        /// Screenshot and More are never folded; Keyboard and System keys stay
        /// as long as anything does.
        static let foldOrder: [Item] = [.display, .dictation, .spotlight, .allWindows, .sleep]

        var systemImage: String {
            switch self {
            case .sleep: "moon.zzz"
            case .spotlight: "magnifyingglass"
            case .allWindows: "rectangle.grid.2x2"
            case .systemKeys: "command.square"
            case .screenshot: "camera.viewfinder"
            case .dictation: "waveform"
            case .keyboard: "keyboard"
            case .display: "display.2"
            case .more: "ellipsis"
            }
        }

        /// Whether the host must have negotiated a capability for this item.
        var requiresNegotiation: Bool {
            switch self {
            case .sleep, .spotlight, .allWindows, .dictation: true
            default: false
            }
        }
    }

    /// Minimum width one toolbar item needs (20 pt icon over a 9 pt caption,
    /// ≥44 pt hit target). The prototype's `.tool` is `min-width:54px` with
    /// `flex:1`, so 48 pt is the floor that still keeps every caption legible.
    static let itemWidth: CGFloat = 48
    static let horizontalPadding: CGFloat = 12
    static let itemGap: CGFloat = 2
    static let minimumItems: Int = 3

    /// How many items fit inline at `width`.
    static func capacity(width: CGFloat) -> Int {
        let usable = max(0, width - horizontalPadding * 2)
        return max(minimumItems, Int(usable / (itemWidth + itemGap)))
    }

    /// Which items to show inline for a toolbar `width` wide and the given
    /// availability. Folded items live in More. `available` filters actions the
    /// host did not negotiate (those go to More as disabled rows, never inline).
    nonisolated struct Layout: Equatable, Sendable {
        let visible: [Item]
        let folded: [Item]
    }

    static func layout(width: CGFloat, available: (Item) -> Bool = { _ in true }) -> Layout {
        let capacity = Self.capacity(width: width)
        var inline = Item.order.filter { available($0) || !$0.requiresNegotiation }
        // Screenshot and More are pinned; everything else folds by priority.
        let pinned: Set<Item> = [.screenshot, .more]
        var folded: [Item] = []
        for candidate in Item.foldOrder {
            guard inline.count > capacity, inline.contains(candidate), !pinned.contains(candidate) else { continue }
            inline.removeAll { $0 == candidate }
            folded.append(candidate)
        }
        // Last resort: keyboard/system keys fold too rather than overflow.
        for candidate in [Item.keyboard, .systemKeys] {
            guard inline.count > capacity else { break }
            inline.removeAll { $0 == candidate }
            folded.append(candidate)
        }
        return Layout(visible: inline, folded: folded)
    }

    /// Everything that is not inline ends up in the More sheet (folded plus
    /// unavailable), in toolbar order so the sheet mirrors the bar.
    static func moreItems(for layout: Layout, available: (Item) -> Bool) -> [Item] {
        var items = Item.order.filter { !layout.visible.contains($0) }
        items.removeAll { $0 == .more }
        // Items filtered out because the host did not negotiate are still
        // listed (disabled) so the user can see why they are unavailable.
        for item in Item.order where !items.contains(item) && item != .more && !available(item) {
            items.append(item)
        }
        return items.sorted { lhs, rhs in
            let l = Item.order.firstIndex(of: lhs) ?? 0
            let r = Item.order.firstIndex(of: rhs) ?? 0
            return l < r
        }
    }
}

/// Local modifier latch for the shortcut bar (⌘ ⌥ ⌃ ⇧): a single tap latches,
/// a second tap on the same key unlatches. A latched modifier is applied to the
/// next key event and **stays latched** (the bar shows it selected) until the
/// user taps it again; the host never receives a bare modifier down, so no
/// modifier can remain stuck on the host if the app is killed.
nonisolated struct DesktopModifierLatch: Equatable, Sendable {
    private(set) var shift = false
    private(set) var control = false
    private(set) var alt = false
    private(set) var meta = false

    var modifiers: DesktopModifiers {
        DesktopModifiers(shift: shift, control: control, alt: alt, meta: meta)
    }

    var isEmpty: Bool { !shift && !control && !alt && !meta }

    /// Toggle one modifier. Returns the new state.
    @discardableResult
    mutating func toggle(_ kind: DesktopModifierKind) -> Bool {
        let next: Bool
        switch kind {
        case .shift: next = !shift; shift = next
        case .control: next = !control; control = next
        case .alt: next = !alt; alt = next
        case .meta: next = !meta; meta = next
        }
        return next
    }

    func isActive(_ kind: DesktopModifierKind) -> Bool {
        switch kind {
        case .shift: shift
        case .control: control
        case .alt: alt
        case .meta: meta
        }
    }

    mutating func clear() { shift = false; control = false; alt = false; meta = false }
}

/// Paired key synthesis for Esc / Tab / arrows: every key is sent as a
/// down/up pair carrying the latched modifiers, so a key can never be left
/// held on the host. Enter is deliberately not in this set (dictation and
/// text never send Return).
nonisolated enum DesktopPairedKey {
    nonisolated enum Key: String, CaseIterable, Sendable {
        case escape = "Escape"
        case tab = "Tab"
        case left = "ArrowLeft"
        case right = "ArrowRight"
        case up = "ArrowUp"
        case down = "ArrowDown"

        var label: String {
            switch self {
            case .escape: "Esc"
            case .tab: "Tab"
            case .left: "←"
            case .right: "→"
            case .up: "↑"
            case .down: "↓"
            }
        }

        var accessibilityLabel: String {
            switch self {
            case .escape: "Escape"
            case .tab: "Tab"
            case .left: "Left Arrow"
            case .right: "Right Arrow"
            case .up: "Up Arrow"
            case .down: "Down Arrow"
            }
        }
    }

    static func messages(for key: Key, modifiers: DesktopModifiers) -> [DesktopInputMessage] {
        [
            .key(code: key.rawValue, down: true, modifiers: modifiers),
            .key(code: key.rawValue, down: false, modifiers: modifiers),
        ]
    }
}

/// Landscape auto-fullscreen policy. The user's explicit "Exit Fullscreen" in
/// the current orientation parks the automation until they leave landscape.
nonisolated struct DesktopFullscreenAutomationState: Equatable, Sendable {
    private(set) var optedOutForLandscape = false

    /// Returns true when fullscreen should be entered.
    mutating func evaluate(isLandscape: Bool, isFullscreen: Bool, userExitedFullscreen: Bool) -> Bool {
        if !isLandscape {
            // Rotating back to portrait clears the opt-out for the next landscape visit.
            optedOutForLandscape = false
            return false
        }
        if isFullscreen { return false }
        if userExitedFullscreen {
            optedOutForLandscape = true
            return false
        }
        return !optedOutForLandscape
    }
}

/// Which monitor edge the pointer is being pushed against.
nonisolated enum DesktopEdge: String, Sendable, Equatable, CaseIterable {
    case left, right, top, bottom
}

/// Multi-monitor adjacency in global macOS point space. Each display is
/// `CGRect(x: originX, y: originY, width: pixelWidth / scale, height: pixelHeight / scale)`,
/// matching the host's NSScreen frame units (points, not pixels). Pure value
/// logic so the landing math is unit-testable without UIKit.
nonisolated struct DesktopDisplayTopology: Equatable, Sendable {
    private struct Entry: Equatable, Sendable {
        let id: String
        let rect: CGRect
    }

    private let entries: [Entry]

    /// Landing inset from the target display's opposite edge (2% of its size).
    static let landingInset: CGFloat = 0.02
    /// The perpendicular coordinate must overlap the touching boundary within
    /// this many points to count as adjacent.
    static let overlapTolerance: CGFloat = 8

    init(displays: [DesktopDisplay]) {
        entries = displays.map { display in
            let scale = display.scale > 0 ? display.scale : 1
            let width = Double(display.pixelWidth) / scale
            let height = Double(display.pixelHeight) / scale
            return Entry(id: display.id,
                         rect: CGRect(x: display.originX, y: display.originY,
                                      width: width, height: height))
        }
    }

    /// Only two or more displays make edge traversal meaningful.
    var isTraversable: Bool { entries.count >= 2 }

    func rect(for id: String) -> CGRect? {
        entries.first { $0.id == id }?.rect
    }

    /// Global point for a normalized pointer inside one display.
    func globalPoint(displayID: String, u: CGFloat, v: CGFloat) -> CGPoint? {
        guard let rect = rect(for: displayID), rect.width > 0, rect.height > 0 else { return nil }
        return CGPoint(x: rect.minX + u * rect.width, y: rect.minY + v * rect.height)
    }

    /// Finds the display adjacent in `edge` direction and maps the landing
    /// coordinate to a normalized (u, v) tucked just inside its opposite edge.
    /// Returns nil when nothing touches that boundary at the cursor's
    /// perpendicular coordinate.
    func adjacentDisplay(from displayID: String, u: CGFloat, v: CGFloat,
                         pushingTo edge: DesktopEdge) -> (id: String, u: CGFloat, v: CGFloat)? {
        guard let source = rect(for: displayID), source.width > 0, source.height > 0 else { return nil }
        let globalX = source.minX + u * source.width
        let globalY = source.minY + v * source.height
        let tolerance = Self.overlapTolerance
        let inset = Self.landingInset
        var best: (id: String, u: CGFloat, v: CGFloat, distance: CGFloat)?

        for entry in entries where entry.id != displayID {
            let target = entry.rect
            guard target.width > 0, target.height > 0 else { continue }
            let adjacent: Bool
            let perpendicularOverlap: Bool
            switch edge {
            case .left:
                // Target's right edge must touch the source's left edge.
                adjacent = abs(target.maxX - source.minX) <= tolerance
                perpendicularOverlap = globalY >= target.minY - tolerance && globalY <= target.maxY + tolerance
            case .right:
                adjacent = abs(target.minX - source.maxX) <= tolerance
                perpendicularOverlap = globalY >= target.minY - tolerance && globalY <= target.maxY + tolerance
            case .top:
                // Point space: "top" is the smaller y edge.
                adjacent = abs(target.maxY - source.minY) <= tolerance
                perpendicularOverlap = globalX >= target.minX - tolerance && globalX <= target.maxX + tolerance
            case .bottom:
                adjacent = abs(target.minY - source.maxY) <= tolerance
                perpendicularOverlap = globalX >= target.minX - tolerance && globalX <= target.maxX + tolerance
            }
            guard adjacent, perpendicularOverlap else { continue }

            let targetU: CGFloat
            let targetV: CGFloat
            switch edge {
            case .left:
                targetU = 1 - inset
                // Keep the vertical position proportional across the shared boundary.
                targetV = clamp01((globalY - target.minY) / target.height)
            case .right:
                targetU = inset
                targetV = clamp01((globalY - target.minY) / target.height)
            case .top:
                targetU = clamp01((globalX - target.minX) / target.width)
                targetV = inset
            case .bottom:
                targetU = clamp01((globalX - target.minX) / target.width)
                targetV = 1 - inset
            }
            // Distance from the cursor to the landing point, so the closest
            // adjacent display wins when monitors stack ambiguously.
            let landing = CGPoint(x: target.minX + targetU * target.width,
                                  y: target.minY + targetV * target.height)
            let distance = hypot(landing.x - globalX, landing.y - globalY)
            if best == nil || distance < (best?.distance ?? .greatestFiniteMagnitude) {
                best = (entry.id, targetU, targetV, distance)
            }
        }
        guard let best else { return nil }
        return (best.id, best.u, best.v)
    }

    private func clamp01(_ value: CGFloat) -> CGFloat {
        min(1, max(0, value.isFinite ? value : 0))
    }
}

/// Continuous push against a monitor edge for `dwellDuration` triggers one
/// switch; `cooldownDuration` after a switch prevents ping-pong between
/// touching displays.
nonisolated struct DesktopEdgeSwitchTracker: Equatable, Sendable {
    static let dwellDuration: TimeInterval = 0.12
    static let cooldownDuration: TimeInterval = 0.60

    private var edge: DesktopEdge?
    private var pushStart: TimeInterval?
    private var lastSwitch: TimeInterval?

    /// Advances the tracker with a continuous push against `edge`.
    /// Returns true exactly once per completed dwell.
    mutating func push(_ edge: DesktopEdge, at now: TimeInterval) -> Bool {
        if let lastSwitch, now - lastSwitch < Self.cooldownDuration {
            // Cooling down: ignore pushes but let the dwell re-arm afterwards.
            self.edge = edge
            pushStart = nil
            return false
        }
        if self.edge != edge || pushStart == nil {
            self.edge = edge
            pushStart = now
            return false
        }
        guard let start = pushStart, now - start >= Self.dwellDuration else { return false }
        pushStart = nil
        lastSwitch = now
        return true
    }

    /// Pulling the pointer away from the boundary cancels the dwell. The
    /// cooldown survives so a just-completed switch is never undone.
    mutating func reset() {
        edge = nil
        pushStart = nil
    }

    mutating func resetAll() {
        edge = nil
        pushStart = nil
        lastSwitch = nil
    }

    var isCoolingDown: TimeInterval? {
        guard let lastSwitch else { return nil }
        return lastSwitch + Self.cooldownDuration
    }
}

/// Magnetic floating ball: snaps to the nearest horizontal edge when released
/// and stays inside the vertical safe band. Pure math for unit testing.
nonisolated enum DesktopFloatingBallLayout {
    static let diameter: CGFloat = 44
    static let edgeInset: CGFloat = 6
    static let expandedEdgeInset: CGFloat = 10

    /// Snaps the center to the left or right edge and clamps it vertically.
    static func snappedCenter(for proposed: CGPoint, in size: CGSize, inset: CGFloat = edgeInset) -> CGPoint {
        guard size.width > 0, size.height > 0 else { return proposed }
        let radius = diameter / 2
        let leftX = inset + radius
        let rightX = max(leftX, size.width - inset - radius)
        let x = proposed.x.isFinite ? (proposed.x - leftX < rightX - proposed.x ? leftX : rightX) : rightX
        let minY = radius + inset
        let maxY = max(minY, size.height - radius - inset)
        let y = proposed.y.isFinite ? min(maxY, max(minY, proposed.y)) : size.height / 2
        return CGPoint(x: x, y: y)
    }

    /// Which edge a snapped center sits on; ties resolve to trailing.
    static func isTrailing(_ center: CGPoint, in size: CGSize) -> Bool {
        guard size.width > 0 else { return true }
        return center.x >= size.width / 2
    }
}

// MARK: - Trackpad gesture sequencing (T5 / T7)

/// Quick-switch finger mode for the inset trackpad bottom bar.
/// Defaults to `.single` (standard pointer / tap / drag-lock behavior);
/// selecting `.twoFinger`, `.threeFinger`, or `.multiFinger` remaps
/// single-finger touches to the corresponding macOS multi-finger gestures
/// while keeping native physical multi-finger gestures active.
nonisolated enum DesktopTrackpadFingerMode: String, CaseIterable, Identifiable, Equatable, Sendable {
    case single
    case twoFinger
    case threeFinger
    case multiFinger

    var id: String { rawValue }

    var title: String {
        switch self {
        case .single: String(localized: "单指")
        case .twoFinger: String(localized: "双指")
        case .threeFinger: String(localized: "三指")
        case .multiFinger: String(localized: "多指")
        }
    }

    var accessibilityLabel: String {
        switch self {
        case .single: String(localized: "单指模式")
        case .twoFinger: String(localized: "双指滚动与右键模式")
        case .threeFinger: String(localized: "三指拖移模式")
        case .multiFinger: String(localized: "多指系统手势模式")
        }
    }
}

/// Deterministic state machine behind the inset trackpad. The canvas feeds it
/// raw touch events; it decides what the host receives so the gesture rules
/// are unit-testable without UIKit:
///
/// - **Single-finger mode (`.single`, default)**: pointer movement, tap click,
///   double-tap-and-hold drag, long-press / pill drag lock, plus physical
///   two-finger scroll/right-click and three-finger system swipes.
/// - **Two-finger mode (`.twoFinger`)**: single-finger drag scrolls and single
///   tap right-clicks; long press never arms drag lock.
/// - **Three-finger mode (`.threeFinger`)**: single-finger drag immediately
///   engages macOS-style three-finger drag (`dragBegan` / `pointerDelta` /
///   `dragEnded` on lift); tap clicks.
/// - **Multi-finger mode (`.multiFinger`)**: single-finger swipe maps to
///   Spaces left/right, Mission Control (up), and Spotlight (down); tap opens
///   Mission Control.
/// - **Drag lock**: a long press that completes (or the Drag Lock pill) arms a
///   lock exactly once (one haptic, accent ring, "tap to drop"). Enabling drag
///   lock from another mode switches back to `.single`; switching away from
///   `.single` while held always releases the left button cleanly first.
nonisolated struct DesktopTrackpadSequencer: Equatable, Sendable {
    nonisolated enum Event: Equatable, Sendable {
        /// One or more fingers touched down (or an additional finger joined an
        /// active touch sequence).
        case began(fingers: Int, location: CGPoint, at: TimeInterval)
        /// Fingers moved. `delta` is the translation since the last event of
        /// the active finger set; `location` is the centroid position.
        case moved(fingers: Int, location: CGPoint, delta: CGSize)
        /// A long press completed while `fingers` were down.
        case longPressCompleted(fingers: Int, location: CGPoint)
        /// The second touch after a recent tap was held long enough without
        /// moving to engage double-tap-and-hold drag.
        case doubleTapHoldConfirmed
        /// All fingers lifted (or touch sequence cancelled).
        case lifted
        /// A single-finger tap (no drag, no long press).
        case tapped(location: CGPoint)
        /// A single-finger tap with monotonic timestamp (arms double-tap-and-hold drag).
        case tappedAt(location: CGPoint, at: TimeInterval)
        /// A crisp two-finger tap (right click).
        case rightTapped(location: CGPoint)
        /// Explicit Drag-Lock pill toggle.
        case setDragLocked(Bool)
        /// Explicit trackpad finger-mode shortcut bar selection.
        case setFingerMode(DesktopTrackpadFingerMode)
    }

    nonisolated enum Output: Equatable, Sendable {
        /// Lock engaged: the caller sends `left down` once, fires one haptic
        /// and shows the ring/hint.
        case lockEngaged
        /// Lock released by a tap or toggle: the caller sends `left up`.
        case lockReleased
        /// Double-tap-and-hold or three-finger drag engaged: the caller sends `left down` once.
        case dragBegan
        /// Double-tap-and-hold or three-finger drag ended on lift/cancel: the caller sends `left up`.
        case dragEnded
        /// Relative pointer movement in **points of the rendered image**.
        case pointerDelta(CGSize)
        /// Two-finger scroll in trackpad points (already sign-flipped).
        case scroll(CGSize)
        /// Three-finger or multi-finger swipe resolved to a system action.
        case systemKey(DesktopCapabilities.SystemKey)
        /// A single tap with no lock and no drag.
        case click
        /// Two fingers landed together and tapped (right click), or single tap in `.twoFinger` mode.
        case rightClick
    }

    /// The long-press duration the canvas configures; the sequencer only
    /// reacts to the completion event so the timing stays in one place.
    static let longPressDuration: TimeInterval = 0.5
    /// Max gap between tap-up and second touch-down to arm double-tap-and-hold drag.
    static let doubleTapDragWindow: TimeInterval = 0.25
    /// Max spatial distance in points between tap 1 and touch 2 to arm
    /// double-tap-and-hold drag; tapping then landing elsewhere moves the pointer.
    static let doubleTapDragMaxRadius: CGFloat = 36
    /// Brief hold duration on the second touch to confirm double-tap-and-hold drag
    /// even before the finger starts moving (long enough that a thumb double-click
    /// does not accidentally trigger a drag).
    static let doubleTapHoldDuration: TimeInterval = 0.18
    /// Minimum movement in points to promote a pending double-tap touch into an
    /// active drag (filters 1-5 pt thumb roll jitter during a crisp double-click).
    static let doubleTapDragMoveThreshold: CGFloat = 6
    /// Small debounce threshold in points before single-finger motion in
    /// `.threeFinger` mode starts a macOS three-finger drag (so taps stay clicks).
    static let threeFingerDragMoveThreshold: CGFloat = 4
    /// Three-finger / multi-finger swipe threshold in points and dominant-axis ratio.
    static let swipeThreshold: CGFloat = 24
    static let swipeDominance: CGFloat = 1.5

    /// Active single-finger gesture mapping mode (defaults to `.single`).
    private(set) var fingerMode: DesktopTrackpadFingerMode = .single
    private(set) var locked = false
    /// True while a double-tap-and-hold or `.threeFinger` drag is holding the left button.
    private(set) var activeDrag = false
    /// True after a second single-finger touch landed within `doubleTapDragWindow`
    /// of a prior tap and has not yet crossed the drag threshold or lifted.
    private(set) var doubleTapDragPending = false
    /// True once the long press fired during the current touch sequence.
    private(set) var longPressArmed = false
    /// Number of fingers currently down.
    private(set) var fingers = 0
    /// Whether the current sequence has entered physical two-finger scroll.
    private(set) var scrolling = false
    private var threeFingerActive = false
    private var threeFingerStart: CGPoint?
    private var threeFingerFired = false
    private var singleSwipeStart: CGPoint?
    private var singleSwipeFired = false
    private var moved: CGFloat = 0
    private var tapStart: CGPoint?
    private var lastSingleTapAt: TimeInterval?
    private var lastSingleTapLocation: CGPoint?
    private var pendingDragDelta: CGSize = .zero

    /// True whenever the remote left mouse button is currently held down.
    var isButtonHeld: Bool { locked || activeDrag }

    /// Whether a drag (pointer movement with the button held) is active.
    var isDragging: Bool { activeDrag || (locked && fingers > 0) }

    /// Called when control is revoked, the view disappears or the display
    /// changes: nothing may remain held. Returns the messages the caller must
    /// still send (the `left up`) in order; after this the sequencer is idle.
    mutating func revoke() -> [DesktopInputMessage] {
        let release = releaseLock()
        lastSingleTapAt = nil
        lastSingleTapLocation = nil
        resetSequence()
        return release
    }

    /// Release any held left button (drag lock or active drag).
    mutating func releaseLock() -> [DesktopInputMessage] {
        guard locked || activeDrag else { return [] }
        locked = false
        activeDrag = false
        return [.button(button: DesktopMouseButton.left.wire, down: false)]
    }

    mutating func resetSequence() {
        longPressArmed = false
        doubleTapDragPending = false
        pendingDragDelta = .zero
        fingers = 0
        scrolling = false
        threeFingerActive = false
        threeFingerStart = nil
        threeFingerFired = false
        singleSwipeStart = nil
        singleSwipeFired = false
        moved = 0
        tapStart = nil
    }

    /// Feed one event. The returned outputs are in the order they must reach
    /// the host; an empty array means the event was consumed locally.
    mutating func handle(_ event: Event) -> [Output] {
        switch event {
        case let .began(count, location, at):
            return beganEvent(fingers: count, location: location, at: at)
        case let .moved(count, location, delta):
            return movedEvent(fingers: count, location: location, delta: delta)
        case let .longPressCompleted(count, location):
            // Only a single-finger press in `.single` mode arms the lock;
            // multi-finger modes, physical multi-touch, or an active drag
            // must never arm a lock.
            guard fingerMode == .single, count == 1, !scrolling, !threeFingerActive, !activeDrag else { return [] }
            if locked {
                // Pressing again while locked does not re-engage; keep dragging.
                return []
            }
            doubleTapDragPending = false
            pendingDragDelta = .zero
            lastSingleTapAt = nil
            lastSingleTapLocation = nil
            longPressArmed = true
            fingers = max(fingers, 1)
            tapStart = location
            locked = true
            return [.lockEngaged]
        case .doubleTapHoldConfirmed:
            guard fingerMode == .single, doubleTapDragPending, !isButtonHeld, !scrolling, !threeFingerActive else { return [] }
            doubleTapDragPending = false
            activeDrag = true
            let carry = pendingDragDelta
            pendingDragDelta = .zero
            if carry != .zero {
                return [.dragBegan, .pointerDelta(carry)]
            }
            return [.dragBegan]
        case let .setFingerMode(mode):
            guard mode != fingerMode else { return [] }
            fingerMode = mode
            lastSingleTapAt = nil
            lastSingleTapLocation = nil
            if locked && mode != .single {
                locked = false
                resetSequence()
                return [.lockReleased]
            }
            if activeDrag {
                activeDrag = false
                resetSequence()
                return [.dragEnded]
            }
            resetSequence()
            return []
        case let .setDragLocked(desired):
            if desired {
                if fingerMode != .single {
                    fingerMode = .single
                }
                if locked { return [] }
                if activeDrag {
                    // Promote active drag to locked without double-sending left down.
                    activeDrag = false
                    locked = true
                    return []
                }
                doubleTapDragPending = false
                pendingDragDelta = .zero
                lastSingleTapAt = nil
                lastSingleTapLocation = nil
                singleSwipeStart = nil
                singleSwipeFired = false
                locked = true
                return [.lockEngaged]
            } else {
                if locked {
                    locked = false
                    return [.lockReleased]
                }
                if activeDrag {
                    activeDrag = false
                    return [.dragEnded]
                }
                return []
            }
        case .lifted:
            let wasActiveDrag = activeDrag
            activeDrag = false
            resetSequence()
            if wasActiveDrag {
                return [.dragEnded]
            }
            return []
        case let .tapped(location):
            return handleTap(location: location, at: nil)
        case let .tappedAt(location, at):
            return handleTap(location: location, at: at)
        case .rightTapped:
            lastSingleTapAt = nil
            lastSingleTapLocation = nil
            if locked {
                locked = false
                resetSequence()
                return [.lockReleased]
            }
            if activeDrag {
                activeDrag = false
                resetSequence()
                return [.dragEnded]
            }
            resetSequence()
            return [.rightClick]
        }
    }

    private mutating func beganEvent(fingers count: Int, location: CGPoint, at: TimeInterval) -> [Output] {
        let wasIdle = self.fingers == 0
        self.fingers = count
        if wasIdle {
            tapStart = location
            moved = 0
            pendingDragDelta = .zero
            scrolling = !isButtonHeld && count == 2
            threeFingerActive = !isButtonHeld && count >= 3
            threeFingerStart = threeFingerActive ? location : nil
            threeFingerFired = false
            singleSwipeStart = (!isButtonHeld && count == 1 && fingerMode == .multiFinger) ? location : nil
            singleSwipeFired = false
            if fingerMode == .single, count == 1, !isButtonHeld,
               let lastTap = lastSingleTapAt,
               at >= lastTap,
               at - lastTap <= Self.doubleTapDragWindow,
               (lastSingleTapLocation.map { hypot(location.x - $0.x, location.y - $0.y) <= Self.doubleTapDragMaxRadius } ?? true) {
                doubleTapDragPending = true
                lastSingleTapAt = nil
                lastSingleTapLocation = nil
            } else {
                doubleTapDragPending = false
                if count != 1 || fingerMode != .single {
                    lastSingleTapAt = nil
                    lastSingleTapLocation = nil
                }
            }
        } else if !isButtonHeld {
            if count >= 2 {
                doubleTapDragPending = false
                pendingDragDelta = .zero
                lastSingleTapAt = nil
                lastSingleTapLocation = nil
                singleSwipeStart = nil
                singleSwipeFired = false
            }
            if count >= 3 {
                threeFingerActive = true
                scrolling = false
                if threeFingerStart == nil {
                    threeFingerStart = location
                }
            } else if count == 2, !threeFingerActive {
                scrolling = true
            }
        }
        return []
    }

    private mutating func handleTap(location: CGPoint, at: TimeInterval?) -> [Output] {
        if locked {
            locked = false
            lastSingleTapAt = nil
            lastSingleTapLocation = nil
            resetSequence()
            return [.lockReleased]
        }
        if activeDrag {
            activeDrag = false
            lastSingleTapAt = nil
            lastSingleTapLocation = nil
            resetSequence()
            return [.dragEnded]
        }
        switch fingerMode {
        case .single:
            let completedDoubleTap = doubleTapDragPending
            resetSequence()
            if completedDoubleTap {
                // Finishing the second tap of a double-click must not re-arm
                // double-tap-drag for an immediate cursor move afterwards.
                lastSingleTapAt = nil
                lastSingleTapLocation = nil
            } else {
                lastSingleTapAt = at
                lastSingleTapLocation = at == nil ? nil : location
            }
            return [.click]
        case .twoFinger:
            lastSingleTapAt = nil
            lastSingleTapLocation = nil
            resetSequence()
            return [.rightClick]
        case .threeFinger:
            lastSingleTapAt = nil
            lastSingleTapLocation = nil
            resetSequence()
            return [.click]
        case .multiFinger:
            let alreadyFired = singleSwipeFired
            lastSingleTapAt = nil
            lastSingleTapLocation = nil
            resetSequence()
            return alreadyFired ? [] : [.systemKey(.allWindows)]
        }
    }

    private mutating func movedEvent(fingers count: Int, location: CGPoint, delta: CGSize) -> [Output] {
        guard delta.width.isFinite, delta.height.isFinite else { return [] }
        let first = self.fingers == 0
        self.fingers = count
        if first {
            tapStart = location
            moved = 0
            pendingDragDelta = .zero
            scrolling = !isButtonHeld && count == 2
            threeFingerActive = !isButtonHeld && count >= 3
            threeFingerStart = threeFingerActive
                ? CGPoint(x: location.x - delta.width, y: location.y - delta.height)
                : nil
            threeFingerFired = false
            singleSwipeStart = (!isButtonHeld && count == 1 && fingerMode == .multiFinger)
                ? CGPoint(x: location.x - delta.width, y: location.y - delta.height)
                : nil
            singleSwipeFired = false
        }
        moved += hypot(delta.width, delta.height)

        // Drag Lock or active drag wins: once the left button is held, every
        // finger drags. A second finger landing after the lock or drag began
        // must never turn into a scroll.
        if isButtonHeld {
            return [.pointerDelta(delta)]
        }

        // Physical three-finger swipe: works in every finger mode, supports
        // staggered arrival (1 -> 2 -> 3 fingers) and swallows trailing touches
        // until lift so it never becomes scroll.
        if count >= 3 {
            doubleTapDragPending = false
            pendingDragDelta = .zero
            singleSwipeStart = nil
            singleSwipeFired = false
            scrolling = false
            threeFingerActive = true
            if threeFingerStart == nil {
                threeFingerStart = CGPoint(x: location.x - delta.width, y: location.y - delta.height)
            }
            guard let start = threeFingerStart, !threeFingerFired else { return [] }
            let dx = location.x - start.x
            let dy = location.y - start.y
            let ax = abs(dx), ay = abs(dy)
            guard max(ax, ay) >= Self.swipeThreshold else { return [] }
            // Dominant axis must be 1.5× the other; a diagonal is ambiguous.
            guard max(ax, ay) >= Self.swipeDominance * max(1, min(ax, ay)) else { return [] }
            threeFingerFired = true
            if ax >= ay {
                // Swipe right → move right through Spaces (⌃→), left → ⌃←.
                return [.systemKey(dx >= 0 ? .spaceRight : .spaceLeft)]
            }
            // Swipe up → Mission Control (⌃↑). Down is not a system action.
            return dy <= 0 ? [.systemKey(.allWindows)] : []
        }
        if threeFingerActive {
            return []
        }

        // Physical two-finger scroll: works in every finger mode, smoothly
        // transitions even when finger 2 arrives 15-40 ms after finger 1, and
        // suppresses trailing 1-finger lift jitter.
        if count == 2 {
            doubleTapDragPending = false
            pendingDragDelta = .zero
            singleSwipeStart = nil
            singleSwipeFired = false
            scrolling = true
            return [.scroll(CGSize(width: -delta.width, height: -delta.height))]
        }
        if scrolling {
            return []
        }

        // Single-finger motion dispatched according to the selected finger mode.
        switch fingerMode {
        case .single:
            // Pending double-tap-and-hold drag: engage once motion clears tap jitter.
            if doubleTapDragPending {
                pendingDragDelta.width += delta.width
                pendingDragDelta.height += delta.height
                if hypot(pendingDragDelta.width, pendingDragDelta.height) >= Self.doubleTapDragMoveThreshold {
                    doubleTapDragPending = false
                    activeDrag = true
                    let carry = pendingDragDelta
                    pendingDragDelta = .zero
                    return [.dragBegan, .pointerDelta(carry)]
                }
                return []
            }
            if longPressArmed {
                return []
            }
            return [.pointerDelta(delta)]

        case .twoFinger:
            return [.scroll(CGSize(width: -delta.width, height: -delta.height))]

        case .threeFinger:
            pendingDragDelta.width += delta.width
            pendingDragDelta.height += delta.height
            if hypot(pendingDragDelta.width, pendingDragDelta.height) >= Self.threeFingerDragMoveThreshold {
                activeDrag = true
                let carry = pendingDragDelta
                pendingDragDelta = .zero
                return [.dragBegan, .pointerDelta(carry)]
            }
            return []

        case .multiFinger:
            if singleSwipeStart == nil {
                singleSwipeStart = CGPoint(x: location.x - delta.width, y: location.y - delta.height)
            }
            guard let start = singleSwipeStart, !singleSwipeFired else { return [] }
            let dx = location.x - start.x
            let dy = location.y - start.y
            let ax = abs(dx), ay = abs(dy)
            guard max(ax, ay) >= Self.swipeThreshold else { return [] }
            guard max(ax, ay) >= Self.swipeDominance * max(1, min(ax, ay)) else { return [] }
            singleSwipeFired = true
            if ax >= ay {
                return [.systemKey(dx >= 0 ? .spaceRight : .spaceLeft)]
            }
            return [.systemKey(dy <= 0 ? .allWindows : .spotlight)]
        }
    }
}
