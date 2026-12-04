import SwiftUI

/// Virtual display controls (T15), hosted in the More sheet: off / fit phone /
/// fixed 1470×320, plus the explicit "move windows" opt-in. Sending goes
/// through `DesktopSocket.sendVirtualDisplay`, which refuses unless the host
/// negotiated the mode; the lease state shown is the host's
/// `virtual_display_state`, never a local guess.
struct DesktopVirtualDisplayControls: View {
    let socket: DesktopSocket
    /// Viewport in points for `fitPhone` (the host computes the pixel size).
    let viewportSize: CGSize
    /// True while control is allowed: virtual display changes are host actions.
    let enabled: Bool

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @State private var moveWindows = false

    private var modes: [DesktopCapabilities.VirtualDisplayMode] {
        var list: [DesktopCapabilities.VirtualDisplayMode] = [.off]
        let agreed = socket.capabilities?.virtualDisplayModes ?? []
        if agreed.contains(DesktopCapabilities.VirtualDisplayMode.fitPhone.rawValue) { list.append(.fitPhone) }
        if agreed.contains(DesktopCapabilities.VirtualDisplayMode.fixed1470x320.rawValue) { list.append(.fixed1470x320) }
        return list
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            DesktopMoreSectionTitle(String(localized: "虚拟显示器"))
            ForEach(modes, id: \.rawValue) { mode in
                Button {
                    guard enabled else { return }
                    socket.sendVirtualDisplay(
                        mode: mode,
                        viewportWidthPt: mode == .fitPhone ? UInt32(max(1, viewportSize.width.rounded())) : nil,
                        viewportHeightPt: mode == .fitPhone ? UInt32(max(1, viewportSize.height.rounded())) : nil,
                        moveWindows: moveWindows
                    )
                } label: {
                    HStack {
                        Text(title(for: mode))
                            .font(SeNocturneType.font(13))
                            .foregroundStyle(palette.ink)
                        Spacer()
                        if isSelected(mode) {
                            Image(systemName: "checkmark")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(palette.accent)
                                .accessibilityHidden(true)
                        }
                    }
                    .frame(minHeight: SeSpace.hitTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!enabled || (mode != .off && !isAvailable(mode)))
                .accessibilityLabel(Text(title(for: mode)))
                .accessibilityAddTraits(isSelected(mode) ? [.isSelected] : [])
                .accessibilityIdentifier("desktop.virtualDisplay.\(mode.rawValue)")
            }
            Toggle(isOn: $moveWindows) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("把窗口移到虚拟屏")
                        .font(SeNocturneType.font(13))
                    Text("只在切换时移动可移动的普通窗口；释放时还原仍在原位的窗口。")
                        .font(SeNocturneType.font(11))
                        .foregroundStyle(palette.inkTertiary)
                }
            }
            .toggleStyle(.switch)
            .disabled(!enabled)
            .accessibilityIdentifier("desktop.virtualDisplay.moveWindows")
            if let state = socket.virtualDisplayState {
                statusRow(state)
            } else if socket.capabilities?.virtualDisplayModes.isEmpty != false {
                Text("这台 Mac 未提供虚拟显示器。")
                    .font(SeNocturneType.font(11))
                    .foregroundStyle(palette.inkTertiary)
            }
        }
    }

    private func isAvailable(_ mode: DesktopCapabilities.VirtualDisplayMode) -> Bool {
        socket.capabilities?.allowsVirtualDisplay(mode) ?? false
    }

    /// Selected = the host's last reported state, not what was last tapped.
    private func isSelected(_ mode: DesktopCapabilities.VirtualDisplayMode) -> Bool {
        guard let state = socket.virtualDisplayState else { return false }
        switch mode {
        case .off: return state.status == .off
        default:
            return state.status == .active && state.width == mode.width && state.height == mode.height
        }
    }

    private func title(for mode: DesktopCapabilities.VirtualDisplayMode) -> String {
        switch mode {
        case .off: String(localized: "关闭")
        case .fitPhone: String(localized: "适配手机")
        case .fixed1470x320: String(localized: "1470 × 320")
        }
    }

    @ViewBuilder private func statusRow(_ state: DesktopCapabilities.VirtualDisplayState) -> some View {
        let text: String = {
            switch state.status {
            case .active:
                if let width = state.width, let height = state.height {
                    return String(localized: "已启用") + " \(Int(width)) × \(Int(height))"
                }
                return String(localized: "已启用")
            case .off: return String(localized: "已关闭")
            case .unavailable:
                return state.code ?? String(localized: "不可用")
            }
        }()
        Text(text)
            .font(SeNocturneType.font(11, mono: true))
            .foregroundStyle(state.status == .unavailable ? palette.warning : palette.inkTertiary)
            .accessibilityIdentifier("desktop.virtualDisplay.state")
    }
}

/// Small caps section heading reused by the More sheet.
struct DesktopMoreSectionTitle: View {
    let text: String
    @Environment(\.sePalette) private var palette

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text.uppercased())
            .font(SeNocturneType.font(10, weight: .medium, mono: true))
            .foregroundStyle(palette.inkTertiary)
            .accessibilityAddTraits(.isHeader)
    }
}
