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

    mutating func constrain(in bounds: CGRect, imageSize: CGSize) {
        zoom = min(5, max(1, zoom.isFinite ? zoom : 1))
        let rect = imageRect(in: bounds, imageSize: imageSize)
        let x = max(0, (rect.width - bounds.width) / 2)
        let y = max(0, (rect.height - bounds.height) / 2)
        pan.width = min(x, max(-x, pan.width.isFinite ? pan.width : 0))
        pan.height = min(y, max(-y, pan.height.isFinite ? pan.height : 0))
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

enum DesktopKeyboardPolicy {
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
