import SwiftUI

/// Minimalist live telemetry pill (`● QUIC 38ms`) for the shell and terminal
/// toolbars. Tap to inspect transport, RTT, terminal rate, desktop FPS, and
/// reconnect counts without cluttering the workspace.
struct ConnectionTelemetryBadge: View {
    let telemetry: ConnectionTelemetry
    @Environment(\.sePalette) private var palette
    @State private var showDetails = false

    var body: some View {
        Button {
            showDetails.toggle()
        } label: {
            HStack(spacing: 5) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 6, height: 6)
                Text(verbatim: telemetry.compactLabel)
                    .font(SeNocturneType.font(10.5, weight: .medium, mono: true))
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .background(palette.cardAlt.opacity(0.85), in: Capsule())
            .overlay {
                Capsule().stroke(palette.stroke, lineWidth: 0.75)
            }
            // Never let the toolbar compress the pill into `• QUIC…`: hold the
            // compact label's intrinsic width and win the layout-priority fight.
            .fixedSize(horizontal: true, vertical: false)
            .layoutPriority(1)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(String(localized: "Connection telemetry"))
        .accessibilityValue(telemetry.compactLabel)
        .popover(isPresented: $showDetails, arrowEdge: .top) {
            detailCard
                .presentationCompactAdaptation(.popover)
        }
    }

    private var dotColor: Color {
        switch telemetry.quality {
        case .good: palette.live
        case .fair: palette.warning
        case .poor: palette.danger
        case .unknown: palette.inkTertiary
        }
    }

    private var detailCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            if telemetry.activeRouteKind != .unknown {
                metricRow(String(localized: "Channel"), value: telemetry.activeRouteKind.displayName)
            }
            metricRow(String(localized: "Transport"), value: telemetry.transportProtocolLabel)
            metricRow(
                String(localized: "Latency"),
                value: telemetry.rttMs.map { "\($0) ms" } ?? "—"
            )
            metricRow(
                String(localized: "Terminal"),
                value: "\(telemetry.terminalFramesPerSec) fps · \(ConnectionTelemetry.formatByteRate(telemetry.terminalBytesPerSec))"
            )
            if telemetry.desktopFPS > 0 || telemetry.desktopBytesPerSec > 0 || telemetry.desktopCodec != nil {
                let codec = (telemetry.desktopCodec ?? .jpeg).displayName
                let rate = telemetry.desktopBitrateKbps > 0 ? " · \(telemetry.desktopBitrateKbps) kbps" : ""
                metricRow(String(localized: "Desktop"), value: "\(codec) · \(telemetry.desktopFPS) fps\(rate)")
            }
            if let connectMs = telemetry.connectDurationMs {
                metricRow(String(localized: "Connect"), value: "\(connectMs) ms")
            }
            metricRow(String(localized: "Reconnects"), value: "\(telemetry.reconnectCount)")
        }
        .padding(14)
        .frame(minWidth: 210)
        .background(palette.card)
    }

    private func metricRow(_ label: String, value: String) -> some View {
        HStack(spacing: 12) {
            Text(label)
                .font(SeNocturneType.font(11))
                .foregroundStyle(palette.inkSecondary)
            Spacer(minLength: 8)
            Text(verbatim: value)
                .font(SeNocturneType.font(11, weight: .medium, mono: true))
                .monospacedDigit()
                .foregroundStyle(palette.ink)
        }
    }
}

/// Compact inline HUD badge for the remote desktop status bar (`● QUIC · H.264 29fps · 38ms`).
struct DesktopTelemetryBadge: View {
    let telemetry: ConnectionTelemetry
    let codec: DesktopCodec
    let isStreaming: Bool
    @Environment(\.sePalette) private var palette

    var body: some View {
        let label = telemetry.desktopCompactLabel(codec: codec, isStreaming: isStreaming)
        if !label.isEmpty {
            HStack(spacing: 5) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 6, height: 6)
                Text(verbatim: label)
                    .font(SeNocturneType.font(10.5, weight: .medium, mono: true))
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(palette.cardAlt.opacity(0.85), in: Capsule())
            .accessibilityLabel(String(localized: "Desktop stream telemetry"))
            .accessibilityValue(label)
        }
    }

    private var dotColor: Color {
        switch telemetry.quality {
        case .good: palette.live
        case .fair: palette.warning
        case .poor: palette.danger
        case .unknown: palette.inkTertiary
        }
    }
}
