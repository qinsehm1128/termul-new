import SwiftUI
import UIKit

/// The inset trackpad (prototype 02): a recessed well that drives the host
/// pointer relatively, scrolls with two fingers, locks a drag after a long
/// press and resolves three-finger swipes to system keys. The rules live in
/// `DesktopTrackpadSequencer`; this view only translates touches and renders
/// the lock state (accent ring + "tap to drop" hint).
struct DesktopTrackpadView: View {
    let displayID: String?
    /// Enabled only while the device may send input; otherwise the surface is
    /// inert and never queues anything for later.
    let enabled: Bool
    /// True while a host system key may be sent (negotiated `systemKeys`).
    let systemKeysAvailable: Bool
    /// Current lock state owned by the feature view.
    @Binding var locked: Bool
    let onOutput: (DesktopTrackpadSequencer.Output) -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var sequencer = DesktopTrackpadSequencer()
    @State private var hint: String?

    static let height: CGFloat = 168

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: SeNocturneRadius.card, style: .continuous)
                .fill(palette.surface)
                .overlay(RoundedRectangle(cornerRadius: SeNocturneRadius.card, style: .continuous)
                    .strokeBorder(locked ? palette.accent : palette.stroke, lineWidth: locked ? 1.5 : 1))
            RoundedRectangle(cornerRadius: SeNocturneRadius.card - 4, style: .continuous)
                .fill(theme.isNight ? Color(hex: 0x171420) : palette.canvas)
                .padding(10)
            DesktopTrackpadSurface(sequencer: $sequencer, enabled: enabled, locked: $locked,
                                   onOutput: handleOutput)
                .padding(10)
            VStack {
                Spacer()
                Text(hintText)
                    .font(SeNocturneType.font(10, mono: true))
                    .foregroundStyle(locked ? palette.accent : palette.inkTertiary)
                    .padding(.bottom, 14)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .frame(height: Self.height)
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: locked)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Trackpad"))
        .accessibilityValue(Text(locked ? String(localized: "Drag locked. Tap to drop.") : String(localized: "Ready")))
        .accessibilityIdentifier("desktop.trackpad")
        .onChange(of: enabled) { _, isEnabled in
            if !isEnabled { revoke() }
        }
        .onChange(of: displayID) { _, _ in
            // A display switch releases the button before the pointer moves.
            _ = sequencer.releaseLock()
            locked = false
        }
    }

    private var hintText: String {
        if let hint { return hint }
        if locked { return String(localized: "轻点放下") }
        return String(localized: "单指移动 · 双指滚动 · 三指切 Spaces")
    }

    /// Control was revoked or the view disappeared: release what is held and
    /// forget the sequence so nothing is sent after the gate closes.
    private func revoke() {
        if !sequencer.revoke().isEmpty { onOutput(.lockReleased) }
        locked = false
        sequencer.resetSequence()
    }

    private func handleOutput(_ output: DesktopTrackpadSequencer.Output) {
        switch output {
        case .lockEngaged:
            locked = true
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            onOutput(output)
        case .lockReleased:
            locked = false
            UISelectionFeedbackGenerator().selectionChanged()
            onOutput(output)
        case .systemKey where !systemKeysAvailable:
            // Not negotiated: the gesture is consumed locally, nothing sent.
            break
        default:
            onOutput(output)
        }
    }
}

/// UIKit surface: raw touches in, sequencer events out. The long-press
/// recognizer is the same 0.5 s the on-feed canvas uses so both surfaces lock
/// at the same rhythm; it never sends anything by itself.
private struct DesktopTrackpadSurface: UIViewRepresentable {
    @Binding var sequencer: DesktopTrackpadSequencer
    let enabled: Bool
    @Binding var locked: Bool
    let onOutput: (DesktopTrackpadSequencer.Output) -> Void

    func makeUIView(context: Context) -> DesktopTrackpadUIView {
        let view = DesktopTrackpadUIView()
        view.onEvent = { event in
            guard enabled else { return }
            let outputs = sequencer.handle(event)
            // Mirror the lock so the ring/hint follow the sequencer, not UIKit.
            locked = sequencer.locked
            for output in outputs { onOutput(output) }
        }
        return view
    }

    func updateUIView(_ view: DesktopTrackpadUIView, context: Context) {
        view.isUserInteractionEnabled = enabled
        view.onEvent = { event in
            guard enabled else { return }
            let outputs = sequencer.handle(event)
            locked = sequencer.locked
            for output in outputs { onOutput(output) }
        }
        if !enabled { view.cancelTouch() }
    }

    static func dismantleUIView(_ view: DesktopTrackpadUIView, coordinator: ()) { view.cancelTouch() }
}

final class DesktopTrackpadUIView: UIView {
    var onEvent: ((DesktopTrackpadSequencer.Event) -> Void)?
    private var lastLocations: [Int: CGPoint] = [:]
    private var lastCentroid: CGPoint?
    private var downAt: TimeInterval = 0
    private var moved: CGFloat = 0
    private var longPressFired = false
    private var longPressTimer: Task<Void, Never>?
    private var lockEngagedThisTouch = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isMultipleTouchEnabled = true
        isAccessibilityElement = true
        accessibilityLabel = String(localized: "Trackpad surface")
        accessibilityTraits = [.allowsDirectInteraction]
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func cancelTouch() {
        longPressTimer?.cancel()
        longPressTimer = nil
        lastLocations.removeAll()
        lastCentroid = nil
        longPressFired = false
        lockEngagedThisTouch = false
        onEvent?(.lifted)
    }

    private var touchesCount: Int { lastLocations.count }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches { lastLocations[touch.hashValue] = touch.location(in: self) }
        if lastCentroid == nil {
            lastCentroid = centroid()
            downAt = ProcessInfo.processInfo.systemUptime
            moved = 0
            longPressFired = false
            lockEngagedThisTouch = false
            armLongPress(fingers: touchesCount, location: lastCentroid ?? .zero)
        }
        // Fingers landing together (two or three at once) begin a scroll/swipe
        // sequence rather than a pointer move; the first moved event classifies.
        if touchesCount >= 2 { longPressTimer?.cancel(); longPressTimer = nil }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        let before = lastCentroid ?? .zero
        for touch in touches { lastLocations[touch.hashValue] = touch.location(in: self) }
        let now = centroid()
        let delta = CGSize(width: now.x - before.x, height: now.y - before.y)
        lastCentroid = now
        moved += hypot(delta.width, delta.height)
        // A single finger that moved before the long press fired is a plain
        // pointer move; cancel the timer so a late press cannot lock mid-drag.
        if touchesCount == 1, !longPressFired, moved > 12 { longPressTimer?.cancel(); longPressTimer = nil }
        // A second finger after the lock keeps dragging; it must not scroll.
        if lockEngagedThisTouch, touchesCount >= 2 {
            onEvent?(.moved(fingers: 1, location: now, delta: delta))
            return
        }
        onEvent?(.moved(fingers: touchesCount, location: now, delta: delta))
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches { lastLocations.removeValue(forKey: touch.hashValue) }
        if lastLocations.isEmpty {
            longPressTimer?.cancel()
            longPressTimer = nil
            let duration = ProcessInfo.processInfo.systemUptime - downAt
            let wasLocked = lockEngagedThisTouch
            let wasTap = moved < 10 && duration < 0.4 && !longPressFired
            lastCentroid = nil
            if wasTap, !wasLocked {
                onEvent?(.tapped(location: .zero))
            } else if wasLocked, moved < 10 {
                // A tap (no drag) while locked drops the item.
                onEvent?(.tapped(location: .zero))
            } else {
                onEvent?(.lifted)
            }
            lockEngagedThisTouch = false
            longPressFired = false
        } else {
            lastCentroid = centroid()
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches { lastLocations.removeValue(forKey: touch.hashValue) }
        longPressTimer?.cancel()
        longPressTimer = nil
        lastCentroid = lastLocations.isEmpty ? nil : centroid()
        onEvent?(.lifted)
        lockEngagedThisTouch = false
        longPressFired = false
    }

    private func armLongPress(fingers: Int, location: CGPoint) {
        longPressTimer?.cancel()
        guard fingers == 1 else { return }
        longPressTimer = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(DesktopTrackpadSequencer.longPressDuration))
            guard let self, !Task.isCancelled, self.touchesCount == 1, self.moved < 12 else { return }
            self.longPressFired = true
            self.lockEngagedThisTouch = true
            self.onEvent?(.longPressCompleted(fingers: 1, location: location))
        }
    }

    private func centroid() -> CGPoint {
        guard !lastLocations.isEmpty else { return .zero }
        let sum = lastLocations.values.reduce(CGPoint.zero) { CGPoint(x: $0.x + $1.x, y: $0.y + $1.y) }
        return CGPoint(x: sum.x / CGFloat(lastLocations.count), y: sum.y / CGFloat(lastLocations.count))
    }
}

/// Prototype 02's bottom strip: `⌘ ⌥ ⌃ ⇧` as single-tap latches plus Esc / Tab /
/// arrows as paired key presses. A latched modifier never leaves the device as
/// a held key; it only rides the next paired key, so the host can never end up
/// with a stuck modifier.
struct DesktopModifierBar: View {
    let enabled: Bool
    let onInput: (DesktopInputMessage) -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @State private var latch = DesktopModifierLatch()

    private let modifiers: [(DesktopModifierKind, String, String)] = [
        (.meta, "⌘", "Command"), (.alt, "⌥", "Option"), (.control, "⌃", "Control"), (.shift, "⇧", "Shift"),
    ]

    var body: some View {
        HStack(spacing: 6) {
            ForEach(modifiers, id: \.0) { kind, glyph, label in
                cap(glyph, label: label, active: latch.isActive(kind)) {
                    latch.toggle(kind)
                    UISelectionFeedbackGenerator().selectionChanged()
                }
                .accessibilityIdentifier("desktop.modifier.\(kind.rawValue)")
            }
            Rectangle().fill(theme.hairline).frame(width: 1, height: 22).padding(.horizontal, 2)
            ForEach(DesktopPairedKey.Key.allCases, id: \.self) { key in
                cap(key.label, label: key.accessibilityLabel, active: false) {
                    let messages = DesktopPairedKey.messages(for: key, modifiers: latch.modifiers)
                    UIImpactFeedbackGenerator(style: .light).impactOccurred(intensity: 0.6)
                    for message in messages { onInput(message) }
                }
                .accessibilityIdentifier("desktop.pairedKey.\(key.rawValue)")
            }
        }
        .opacity(enabled ? 1 : 0.45)
        .allowsHitTesting(enabled)
        .onChange(of: enabled) { _, isEnabled in if !isEnabled { latch.clear() } }
        .onDisappear { latch.clear() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("desktop.modifierBar")
    }

    private func cap(_ glyph: String, label: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(glyph)
                .font(SeNocturneType.font(12, weight: .medium, mono: true))
                .foregroundStyle(active ? palette.ink : palette.inkSecondary)
                .frame(minWidth: 36, minHeight: 34)
                .background(active ? (theme.isNight ? palette.cardAlt : palette.accentSubtle) : theme.insetFill,
                            in: RoundedRectangle(cornerRadius: SeRadius.tool, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: SeRadius.tool, style: .continuous)
                    .strokeBorder(active ? palette.strokeStrong : palette.stroke, lineWidth: 1))
                .contentShape(Rectangle())
        }
        .buttonStyle(SePressable(scale: 0.94))
        .accessibilityLabel(Text(label))
        .accessibilityAddTraits(active ? [.isButton, .isSelected] : [.isButton])
    }
}
