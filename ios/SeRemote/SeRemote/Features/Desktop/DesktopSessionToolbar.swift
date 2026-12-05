import SwiftUI

/// Mono caption under the feed: `LAN · 12 ms · 1470×956 · 均衡`. Every field
/// comes from a real sample; unknown values render as `—`, never a guess.
nonisolated enum DesktopSessionCaption {
    nonisolated struct Parts: Equatable, Sendable {
        var path: String?
        var rttMs: Int?
        var width: Int?
        var height: Int?
        var quality: String?
    }

    static let unknown = "—"
    static let separator = " · "

    /// Path label from a negotiated `path_stats` sample. The host sends a LAN /
    /// Tailnet / P2P / Relay observation at most 1 Hz; stale (>10 s) or missing
    /// samples are unknown, so the badge never claims a path on a guess.
    static func pathLabel(for sample: DesktopCapabilities.PathStats?, nowMs: UInt64?) -> String? {
        guard let sample else { return nil }
        if let observedAtMs = sample.observedAtMs, let nowMs, nowMs >= observedAtMs,
           nowMs - observedAtMs > 10_000 { return nil }
        return sample.kind.label
    }

    /// RTT: a path sample's measured value first (the actual carrier sample),
    /// then the smoothed transport RTT the socket reports to the host ABR.
    static func rttMs(pathSample: DesktopCapabilities.PathStats?, transportRttMs: Int?) -> Int? {
        if let value = pathSample?.rttMs, value > 0 { return value }
        if let value = transportRttMs, value > 0 { return value }
        return nil
    }

    static func text(_ parts: Parts) -> String {
        var fields: [String] = []
        fields.append(parts.path ?? unknown)
        fields.append(parts.rttMs.map { "\($0) ms" } ?? unknown)
        if let width = parts.width, let height = parts.height {
            fields.append("\(width)×\(height)")
        } else {
            fields.append(unknown)
        }
        fields.append(parts.quality ?? unknown)
        return fields.joined(separator: separator)
    }
}

/// One 64 pt bottom toolbar entry: 22 pt icon over a 9 pt caption, ≥44 pt hit,
/// hairline top border on the bar. Exactly one item is ever the solid accent
/// (Screenshot) — every other item is ink-on-surface.
struct DesktopSessionToolbarView: View {
    let layout: DesktopSessionToolbar.Layout
    let available: (DesktopSessionToolbar.Item) -> Bool
    let isOn: (DesktopSessionToolbar.Item) -> Bool
    let onTap: (DesktopSessionToolbar.Item) -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let height = DesktopSessionMetrics.toolbarHeight

    var body: some View {
        HStack(spacing: DesktopSessionToolbar.itemGap) {
            ForEach(layout.visible) { item in
                DesktopSessionToolbarItem(
                    item: item,
                    enabled: available(item),
                    isOn: isOn(item),
                    isAccent: item == .screenshot,
                    action: { onTap(item) }
                )
            }
        }
        .padding(.horizontal, DesktopSessionToolbar.horizontalPadding)
        .frame(height: Self.height)
        .frame(maxWidth: .infinity)
        .background(theme.barSurface)
        .overlay(alignment: .top) {
            Rectangle().fill(theme.hairline).frame(height: 0.5)
        }
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: layout)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Session toolbar"))
        .accessibilityIdentifier("desktop.sessionToolbar")
    }
}

private struct DesktopSessionToolbarItem: View {
    let item: DesktopSessionToolbar.Item
    let enabled: Bool
    let isOn: Bool
    let isAccent: Bool
    let action: () -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme

    private var title: String {
        switch item {
        case .sleep: String(localized: "Sleep")
        case .spotlight: String(localized: "Spotlight")
        case .allWindows: String(localized: "所有窗口")
        case .systemKeys: String(localized: "系统键")
        case .screenshot: String(localized: "截图")
        case .dictation: String(localized: "听写")
        case .keyboard: String(localized: "键盘")
        case .display: String(localized: "显示器")
        case .more: String(localized: "更多")
        }
    }

    var body: some View {
        Button(action: action) {
            VStack(spacing: 3) {
                Image(systemName: item.systemImage)
                    .font(.system(size: 20, weight: .medium))
                    .frame(height: 22)
                Text(title)
                    .font(SeNocturneType.font(9, weight: .medium))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .foregroundStyle(foreground)
            .frame(maxWidth: .infinity, minHeight: 44)
            .padding(.vertical, 4)
            .background(background, in: RoundedRectangle(cornerRadius: SeNocturneRadius.control, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(SePressable(scale: 0.94))
        .disabled(!enabled)
        .accessibilityLabel(Text(title))
        .accessibilityAddTraits(isOn ? [.isButton, .isSelected] : [.isButton])
        .accessibilityIdentifier("desktop.toolbar.\(item.rawValue)")
    }

    private var foreground: Color {
        if !enabled { return palette.inkTertiary }
        if isAccent { return palette.onAccent }
        return isOn ? palette.ink : palette.inkSecondary
    }

    private var background: Color {
        if isAccent && enabled { return palette.accent }
        if isOn { return theme.isNight ? palette.cardAlt : palette.accentSubtle }
        return .clear
    }
}
