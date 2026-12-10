import SwiftUI
import UIKit

/// The inset trackpad (prototype 02): a recessed well that drives the host
/// pointer relatively, scrolls with two fingers, locks a drag after a long
/// press, maps single-finger touches via the bottom finger-mode shortcut bar
/// (`单指 / 双指 / 三指 / 多指`, default `单指`) and resolves three-finger swipes
/// to system keys. The rules live in `DesktopTrackpadSequencer`; this view only
/// translates touches and renders the active mode and lock state.
struct DesktopTrackpadView: View {
    let displayID: String?
    /// Enabled only while the device may send input; otherwise the surface is
    /// inert and never queues anything for later.
    let enabled: Bool
    let canEnableControl: Bool
    /// True while a host system key may be sent (negotiated `systemKeys`).
    let systemKeysAvailable: Bool
    /// Current lock state owned by the feature view.
    @Binding var locked: Bool
    /// Active single-finger gesture mode owned by the feature view (default `.single`).
    @Binding var fingerMode: DesktopTrackpadFingerMode
    /// Height of the recessed well. The prototype's 168 pt is the default; a
    /// short phone shrinks it so the session fits one screen.
    var height: CGFloat = DesktopTrackpadView.defaultHeight
    let onOutput: (DesktopTrackpadSequencer.Output) -> Void
    let onRelease: (DesktopInputMessage) -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dragging = false
    @State private var surfaceBridge = DesktopTrackpadSurfaceBridge()

    /// Prototype 02's trackpad height.
    static let defaultHeight = DesktopSessionMetrics.defaultTrackpadHeight

    var body: some View {
        let highlighted = locked || dragging
        ZStack {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(theme.isNight ? Color(hex: 0x110E19) : palette.canvas)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(highlighted ? palette.accent : palette.stroke.opacity(0.85),
                                      lineWidth: highlighted ? 1.5 : 1)
                )
            DesktopTrackpadSurface(displayID: displayID, enabled: enabled, locked: locked,
                                   fingerMode: fingerMode,
                                   bridge: surfaceBridge,
                                   onOutput: handleOutput, onRelease: onRelease)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .accessibilityHidden(!enabled)
            if !enabled {
                Image(systemName: "lock")
                    .font(.system(size: 20, weight: .regular))
                    .foregroundStyle(palette.inkTertiary.opacity(0.65))
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            } else {
                VStack {
                    Spacer(minLength: 0)
                    HStack(spacing: 6) {
                        fingerModePicker
                        Spacer(minLength: 6)
                        dragLockPill
                    }
                    .padding(.horizontal, 8)
                    .padding(.bottom, 8)
                }
            }
        }
        .frame(height: height)
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: locked)
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: dragging)
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: fingerMode)
        .accessibilityElement(children: enabled ? .contain : .ignore)
        .accessibilityLabel(Text("Trackpad"))
        .accessibilityValue(Text(statusText))
        .accessibilityHint(Text(!enabled && canEnableControl ? String(localized: "Switch to Control to use the trackpad.") : ""))
        .accessibilityIdentifier("desktop.trackpad")
        .allowsHitTesting(enabled)
        .onChange(of: enabled) { _, isEnabled in
            if !isEnabled {
                locked = false
                dragging = false
            }
        }
        .onChange(of: displayID) { _, _ in
            locked = false
            dragging = false
        }
        .onDisappear {
            locked = false
            dragging = false
        }
    }

    private var fingerModePicker: some View {
        HStack(spacing: 2) {
            ForEach(DesktopTrackpadFingerMode.allCases) { mode in
                let selected = fingerMode == mode
                Button {
                    selectFingerMode(mode)
                } label: {
                    Text(mode.title)
                        .font(SeNocturneType.font(10.5, weight: selected ? .semibold : .medium, mono: true))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .foregroundStyle(selected ? palette.accent : palette.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(
                            selected ? palette.accentSubtle.opacity(0.95) : Color.clear,
                            in: Capsule()
                        )
                        .overlay(
                            Capsule()
                                .strokeBorder(selected ? palette.accent.opacity(0.6) : Color.clear,
                                              lineWidth: 0.8)
                        )
                        .contentShape(Capsule())
                }
                .buttonStyle(SePressable(scale: 0.94))
                .accessibilityLabel(Text(mode.accessibilityLabel))
                .accessibilityAddTraits(selected ? [.isButton, .isSelected] : [.isButton])
                .accessibilityIdentifier("desktop.trackpad.mode.\(mode.rawValue)")
            }
        }
        .padding(2)
        .background(theme.insetFill.opacity(0.85), in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(palette.stroke.opacity(0.8), lineWidth: 0.8)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("desktop.trackpad.modePicker")
    }

    private func selectFingerMode(_ mode: DesktopTrackpadFingerMode) {
        UISelectionFeedbackGenerator().selectionChanged()
        fingerMode = mode
        surfaceBridge.send?(.setFingerMode(mode))
    }

    private var dragLockPill: some View {
        Button {
            let desired = !locked
            if desired && fingerMode != .single {
                fingerMode = .single
            }
            surfaceBridge.send?(.setDragLocked(desired))
        } label: {
            HStack(spacing: 4) {
                Image(systemName: locked ? "lock.fill" : "hand.draw")
                    .font(.system(size: 10, weight: .semibold))
                Text(locked ? String(localized: "轻点放下") : String(localized: "拖拽锁"))
                    .font(SeNocturneType.font(10.5, weight: .medium, mono: true))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundStyle(locked ? palette.accent : palette.inkSecondary)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                locked ? palette.accentSubtle.opacity(0.92) : theme.insetFill.opacity(0.85),
                in: Capsule()
            )
            .overlay(
                Capsule()
                    .strokeBorder(locked ? palette.accent.opacity(0.6) : palette.stroke.opacity(0.8),
                                  lineWidth: 0.8)
            )
            .contentShape(Capsule())
        }
        .buttonStyle(SePressable(scale: 0.94))
        .accessibilityLabel(Text(String(localized: "Toggle drag lock")))
        .accessibilityAddTraits(locked ? [.isButton, .isSelected] : [.isButton])
        .accessibilityIdentifier("desktop.trackpad.dragLock")
    }

    private var statusText: String {
        if !enabled { return String(localized: "Trackpad paused") }
        if locked { return String(localized: "Drag locked. Tap to drop.") }
        return fingerMode == .single ? String(localized: "Ready") : fingerMode.accessibilityLabel
    }

    private func handleOutput(_ output: DesktopTrackpadSequencer.Output) {
        switch output {
        case .lockEngaged:
            if fingerMode != .single { fingerMode = .single }
            locked = true
            dragging = false
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            onOutput(output)
        case .lockReleased:
            locked = false
            dragging = false
            UISelectionFeedbackGenerator().selectionChanged()
            onOutput(output)
        case .dragBegan:
            dragging = true
            UIImpactFeedbackGenerator(style: .light).impactOccurred(intensity: 0.7)
            onOutput(output)
        case .dragEnded:
            dragging = false
            onOutput(output)
        case .systemKey where !systemKeysAvailable:
            // Not negotiated: the gesture is consumed locally, nothing sent.
            break
        case .systemKey:
            UIImpactFeedbackGenerator(style: .light).impactOccurred(intensity: 0.65)
            onOutput(output)
        default:
            onOutput(output)
        }
    }
}

@MainActor
private final class DesktopTrackpadSurfaceBridge {
    var send: ((DesktopTrackpadSequencer.Event) -> Void)?
}

/// UIKit surface: raw touches in, sequencer events out. The coordinator owns
/// the sequence so it can release a held button even at `dismantleUIView`.
private struct DesktopTrackpadSurface: UIViewRepresentable {
    let displayID: String?
    let enabled: Bool
    let locked: Bool
    let fingerMode: DesktopTrackpadFingerMode
    let bridge: DesktopTrackpadSurfaceBridge
    let onOutput: (DesktopTrackpadSequencer.Output) -> Void
    let onRelease: (DesktopInputMessage) -> Void

    @MainActor final class Coordinator {
        var surface: DesktopTrackpadSurface
        private var sequencer = DesktopTrackpadSequencer()

        init(surface: DesktopTrackpadSurface) {
            self.surface = surface
            _ = sequencer.handle(.setFingerMode(surface.fingerMode))
        }

        var isLocked: Bool { sequencer.locked }
        var isActiveDrag: Bool { sequencer.activeDrag }
        var isDoubleTapDragPending: Bool { sequencer.doubleTapDragPending }
        var fingerMode: DesktopTrackpadFingerMode { sequencer.fingerMode }

        func handle(_ event: DesktopTrackpadSequencer.Event) {
            guard surface.enabled else { return }
            for output in sequencer.handle(event) { surface.onOutput(output) }
        }

        func syncFingerMode(_ mode: DesktopTrackpadFingerMode) {
            guard sequencer.fingerMode != mode else { return }
            let outputs = sequencer.handle(.setFingerMode(mode))
            if surface.enabled {
                for output in outputs { surface.onOutput(output) }
            } else {
                for output in outputs {
                    if case .lockReleased = output {
                        surface.onRelease(.button(button: DesktopMouseButton.left.wire, down: false))
                    } else if case .dragEnded = output {
                        surface.onRelease(.button(button: DesktopMouseButton.left.wire, down: false))
                    }
                }
            }
        }

        func release() {
            for message in sequencer.revoke() { surface.onRelease(message) }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(surface: self) }

    func makeUIView(context: Context) -> DesktopTrackpadUIView {
        let view = DesktopTrackpadUIView()
        let coordinator = context.coordinator
        view.isUserInteractionEnabled = enabled
        view.onEvent = { [weak coordinator] event in coordinator?.handle(event) }
        view.isLocked = { [weak coordinator] in coordinator?.isLocked ?? false }
        view.isActiveDrag = { [weak coordinator] in coordinator?.isActiveDrag ?? false }
        view.isDoubleTapDragPending = { [weak coordinator] in coordinator?.isDoubleTapDragPending ?? false }
        view.fingerMode = { [weak coordinator] in coordinator?.fingerMode ?? .single }
        bridge.send = { [weak coordinator] event in coordinator?.handle(event) }
        return view
    }

    func updateUIView(_ view: DesktopTrackpadUIView, context: Context) {
        let coordinator = context.coordinator
        bridge.send = { [weak coordinator] event in coordinator?.handle(event) }
        if coordinator.surface.enabled && (!enabled || coordinator.surface.displayID != displayID) {
            // Release using the old display context, before replacing it.
            coordinator.release()
            view.cancelTouch()
        } else if enabled && !locked && coordinator.isLocked {
            // Parent forcibly cleared drag lock (e.g. host blocked input / display transition).
            coordinator.release()
        }
        coordinator.surface = self
        if coordinator.fingerMode != fingerMode {
            coordinator.syncFingerMode(fingerMode)
            if fingerMode != .single {
                view.cancelHoldTimers()
            }
        }
        view.isUserInteractionEnabled = enabled
    }

    static func dismantleUIView(_ view: DesktopTrackpadUIView, coordinator: Coordinator) {
        coordinator.release()
        view.onEvent = nil
        view.isLocked = nil
        view.isActiveDrag = nil
        view.isDoubleTapDragPending = nil
        view.fingerMode = nil
        view.cancelTouch()
    }
}

final class DesktopTrackpadUIView: UIView {
    var onEvent: ((DesktopTrackpadSequencer.Event) -> Void)?
    var isLocked: (() -> Bool)?
    var isActiveDrag: (() -> Bool)?
    var isDoubleTapDragPending: (() -> Bool)?
    var fingerMode: (() -> DesktopTrackpadFingerMode)?

    private var lastLocations: [Int: CGPoint] = [:]
    private var lastCentroid: CGPoint?
    private var downLocation: CGPoint?
    private var downAt: TimeInterval = 0
    private var moved: CGFloat = 0
    private var maxDisplacement: CGFloat = 0
    private var peakFingers = 0
    private var longPressFired = false
    private var longPressTimer: Task<Void, Never>?
    private var doubleTapHoldTimer: Task<Void, Never>?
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

    func cancelHoldTimers() {
        cancelTimers()
    }

    func cancelTouch() {
        cancelTimers()
        lastLocations.removeAll()
        lastCentroid = nil
        downLocation = nil
        moved = 0
        maxDisplacement = 0
        peakFingers = 0
        longPressFired = false
        lockEngagedThisTouch = false
        onEvent?(.lifted)
    }

    private var touchesCount: Int { lastLocations.count }

    private func cancelTimers() {
        longPressTimer?.cancel()
        longPressTimer = nil
        doubleTapHoldTimer?.cancel()
        doubleTapHoldTimer = nil
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        let wasEmpty = lastLocations.isEmpty
        let previousCount = lastLocations.count
        for touch in touches { lastLocations[touch.hashValue] = touch.location(in: self) }
        let now = ProcessInfo.processInfo.systemUptime
        let current = centroid()
        if wasEmpty {
            lastCentroid = current
            downLocation = current
            downAt = now
            moved = 0
            maxDisplacement = 0
            peakFingers = touchesCount
            longPressFired = false
            lockEngagedThisTouch = false
            onEvent?(.began(fingers: touchesCount, location: current, at: now))
            if touchesCount == 1, (fingerMode?() ?? .single) == .single {
                if isDoubleTapDragPending?() == true {
                    armDoubleTapHold()
                } else if isLocked?() != true {
                    armLongPress(fingers: 1, location: current)
                }
            }
        } else if touchesCount != previousCount {
            // Re-anchor centroid immediately when finger 2 or 3 arrives so the
            // next touchesMoved never injects a bogus jump delta.
            lastCentroid = current
            downLocation = current
            maxDisplacement = 0
            peakFingers = max(peakFingers, touchesCount)
            onEvent?(.began(fingers: touchesCount, location: current, at: now))
        }
        // Multiple fingers cancel single-finger hold timers immediately.
        if touchesCount >= 2 { cancelTimers() }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        let before = lastCentroid ?? centroid()
        for touch in touches { lastLocations[touch.hashValue] = touch.location(in: self) }
        let now = centroid()
        let delta = CGSize(width: now.x - before.x, height: now.y - before.y)
        lastCentroid = now
        moved += hypot(delta.width, delta.height)
        if let origin = downLocation {
            maxDisplacement = max(maxDisplacement, hypot(now.x - origin.x, now.y - origin.y))
        } else {
            maxDisplacement = moved
        }
        // A single finger that moved before the long press fired is a plain
        // pointer move; cancel the timer so a late press cannot lock mid-drag.
        if touchesCount == 1, !longPressFired, maxDisplacement > 12 {
            longPressTimer?.cancel()
            longPressTimer = nil
        }
        if maxDisplacement >= DesktopTrackpadSequencer.doubleTapDragMoveThreshold {
            doubleTapHoldTimer?.cancel()
            doubleTapHoldTimer = nil
        }
        // Any finger added while a drag or drag-lock is active continues dragging
        // rather than scrolling.
        if lockEngagedThisTouch || isLocked?() == true || isActiveDrag?() == true {
            onEvent?(.moved(fingers: 1, location: now, delta: delta))
            return
        }
        onEvent?(.moved(fingers: touchesCount, location: now, delta: delta))
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches { lastLocations.removeValue(forKey: touch.hashValue) }
        if lastLocations.isEmpty {
            cancelTimers()
            let now = ProcessInfo.processInfo.systemUptime
            let duration = now - downAt
            let wasLockEngagedThisTouch = lockEngagedThisTouch
            let wasLongPress = longPressFired
            let wasActiveDrag = isActiveDrag?() == true
            let maxFingers = peakFingers
            let tapOrigin = downLocation ?? lastCentroid ?? .zero
            let maxExcursion = maxDisplacement
            lastCentroid = nil
            downLocation = nil
            moved = 0
            maxDisplacement = 0
            peakFingers = 0
            lockEngagedThisTouch = false
            longPressFired = false

            if wasLockEngagedThisTouch || wasLongPress || wasActiveDrag {
                // Lifting after engaging long-press lock keeps the lock active
                // ("lift and continue"); lifting after double-tap or three-finger
                // drag emits leftUp.
                onEvent?(.lifted)
            } else if maxFingers == 2, maxExcursion < 18, duration < 0.45 {
                // Crisp two-finger tap -> right click.
                onEvent?(.rightTapped(location: tapOrigin))
            } else if maxFingers == 1, maxExcursion < 12, duration < 0.45 {
                // Single tap -> click (or drops an already-engaged drag lock, or
                // dispatches the active finger mode's tap action).
                // Uses radial excursion from touch-down rather than cumulative
                // 120 Hz path length so stationary thumb jitter never eats taps.
                onEvent?(.tappedAt(location: tapOrigin, at: now))
            } else {
                onEvent?(.lifted)
            }
        } else {
            lastCentroid = centroid()
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches { lastLocations.removeValue(forKey: touch.hashValue) }
        cancelTimers()
        if lastLocations.isEmpty {
            lastCentroid = nil
            downLocation = nil
            moved = 0
            maxDisplacement = 0
            peakFingers = 0
            lockEngagedThisTouch = false
            longPressFired = false
            onEvent?(.lifted)
        } else {
            lastCentroid = centroid()
        }
    }

    private func armLongPress(fingers: Int, location: CGPoint) {
        longPressTimer?.cancel()
        guard fingers == 1, (fingerMode?() ?? .single) == .single else { return }
        longPressTimer = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(DesktopTrackpadSequencer.longPressDuration))
            guard let self, !Task.isCancelled,
                  (self.fingerMode?() ?? .single) == .single,
                  self.touchesCount == 1, self.maxDisplacement < 12 else { return }
            self.longPressFired = true
            self.lockEngagedThisTouch = true
            self.onEvent?(.longPressCompleted(fingers: 1, location: self.lastCentroid ?? location))
        }
    }

    private func armDoubleTapHold() {
        doubleTapHoldTimer?.cancel()
        doubleTapHoldTimer = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(DesktopTrackpadSequencer.doubleTapHoldDuration))
            guard let self, !Task.isCancelled, self.touchesCount == 1 else { return }
            self.onEvent?(.doubleTapHoldConfirmed)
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
        // 4 modifiers + 6 paired keys cannot fit a 390 pt phone in one non-
        // scrolling row (10 × 36 pt + gaps + divider ≈ 440 pt). Inside the
        // session's vertical ScrollView an overflowing HStack inflates the whole
        // VStack, which pushed the feed, caption and toolbar off the right edge.
        // The paired keys therefore live in their own horizontal scroller, which
        // proposes its container width instead of its content width.
        HStack(spacing: 6) {
            ForEach(modifiers, id: \.0) { kind, glyph, label in
                cap(glyph, label: label, active: latch.isActive(kind)) {
                    latch.toggle(kind)
                    UISelectionFeedbackGenerator().selectionChanged()
                }
                .accessibilityIdentifier("desktop.modifier.\(kind.rawValue)")
            }
            Rectangle().fill(theme.hairline).frame(width: 1, height: 22)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(DesktopPairedKey.Key.allCases, id: \.self) { key in
                        cap(key.label, label: key.accessibilityLabel, active: false) {
                            let messages = DesktopPairedKey.messages(for: key, modifiers: latch.modifiers)
                            UIImpactFeedbackGenerator(style: .light).impactOccurred(intensity: 0.6)
                            for message in messages { onInput(message) }
                        }
                        .accessibilityIdentifier("desktop.pairedKey.\(key.rawValue)")
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: 34)
            .accessibilityLabel(Text("Paired keys"))
        }
        .frame(maxWidth: .infinity)
        .frame(height: DesktopSessionMetrics.modifierBarHeight)
        .opacity(enabled ? 1 : 0.45)
        .disabled(!enabled)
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
                .frame(minWidth: 34, minHeight: 34)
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
