import SwiftUI

/// Watch always releases; only the Control action is gated.
struct DesktopControlSwitchView: View {
    let model: DesktopControlSwitch.Model
    let onRequest: (Bool) -> Void
    let onRetry: () -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var reasonVisible = false

    var body: some View {
        HStack(spacing: 4) {
            HStack(spacing: 2) {
                segment(title: String(localized: "观看"), selected: !model.isOn) {
                    onRequest(false)
                }
                .accessibilityIdentifier("desktop.control.view")
                segment(title: String(localized: "控制"), selected: model.isOn, enabled: model.canEnable) {
                    onRequest(true)
                }
                .accessibilityIdentifier("desktop.control.control")
            }
            .padding(.horizontal, 3)
            .background { Capsule().fill(theme.insetFill).padding(.vertical, 4) }
            .overlay {
                Capsule().strokeBorder(palette.stroke, lineWidth: 1)
                    .padding(.vertical, 4)
                    .allowsHitTesting(false)
            }
            if let blocker = model.blocker {
                reasonButton(blocker)
            }
        }
        .fixedSize(horizontal: true, vertical: false)
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: model)
        .onChange(of: model) { previous, next in
            if previous.isOn, let blocker = next.blocker {
                AccessibilityNotification.Announcement(DesktopControlSwitch.reason(blocker)).post()
            }
        }
    }

    private func segment(title: String, selected: Bool, enabled: Bool = true, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(SeNocturneType.font(11, weight: .semibold))
                .lineLimit(1)
                .foregroundStyle(selected ? palette.onAccent : enabled ? palette.inkSecondary : palette.inkTertiary)
                .padding(.horizontal, 8)
                .frame(minWidth: 44, minHeight: 28)
                .background(selected ? palette.accent : Color.clear, in: Capsule())
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(SePressable(scale: 0.96))
        .disabled(!enabled)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func reasonButton(_ blocker: DesktopControlSwitch.Blocker) -> some View {
        let reason = DesktopControlSwitch.reason(blocker)
        return Button { reasonVisible.toggle() } label: {
            Image(systemName: "info.circle")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(palette.inkTertiary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(SePressable(scale: 0.94))
        .accessibilityLabel(String(localized: "无法控制的原因"))
        .accessibilityValue(Text(reason))
        .accessibilityIdentifier("desktop.control.reason")
        .popover(isPresented: $reasonVisible, arrowEdge: .bottom) {
            VStack(spacing: 4) {
                Text(reason)
                    .font(SeNocturneType.font(12))
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.center)
                if blocker == .accessibilityMissing {
                    Button {
                        reasonVisible = false
                        onRetry()
                    } label: {
                        Text("Retry")
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel(Text("Reconnect remote desktop"))
                    .accessibilityIdentifier("desktop.control.retry")
                }
            }
            .frame(maxWidth: 260)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(theme.sheetSurface)
            .presentationCompactAdaptation(.popover)
        }
    }
}
