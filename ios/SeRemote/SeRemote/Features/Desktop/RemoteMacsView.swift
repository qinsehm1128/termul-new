import Foundation
import SwiftUI

/// The remote tab's "My Macs" landing (T11 / prototype 06).
///
/// Every badge is derived from measured telemetry: the current host's path comes
/// from `session.activePathTelemetry` (bound QUIC transport) or the host's
/// `path_stats` sample; RTT is the real measured value or "—"; resolution comes
/// from the decoded frame. Other Macs show last-known or "—" and are never
/// claimed as online before a handshake succeeds.
struct RemoteMacsView: View {
    @Bindable var store: ConnectionStore
    let session: WorkspaceSession?
    let currentLink: RemoteLink?
    let onPairNewMac: () -> Void
    let onOpenSettings: () -> Void
    let onDisconnectCurrent: () -> Void
    /// Opens the current host's desktop session in place (the list stays the
    /// tab root; the socket is opened lazily by the session view).
    var onOpenCurrent: () -> Void = {}

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @State private var filter: Filter = .all

    private enum Filter: String, CaseIterable, Identifiable {
        case all, online
        var id: String { rawValue }
        var title: String {
            switch self {
            case .all: String(localized: "All")
            case .online: String(localized: "Online")
            }
        }
    }

    /// What one Mac's card shows. Pure projection so the rules are testable.
    nonisolated struct MacPresentation: Equatable, Identifiable, Sendable {
        let id: String
        let title: String
        let host: String
        let isCurrent: Bool
        /// True only when this host's session has completed a handshake.
        let isOnline: Bool
        /// Path badge from real telemetry; `unknown` when unproven.
        let path: DesktopCapabilities.PathStats.Kind
        /// Measured RTT in ms, or nil ("—") when not measured.
        let rttMs: Int?
        /// Decoded frame resolution of the current stream, if any.
        let resolution: String?
        /// Host desktop state when it is the current host.
        let hostState: DesktopHostState.Code?
    }

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: SeSpace.sm) {
                pairNewMacRow
                filters
                ForEach(macs) { mac in
                    macCard(mac)
                }
                if macs.isEmpty {
                    emptyState
                }
            }
            .padding(.horizontal, SeSpace.md)
            .padding(.vertical, SeSpace.md)
        }
        .background(palette.canvas.ignoresSafeArea())
        .foregroundStyle(palette.ink)
        .tint(palette.accent)
    }

    // MARK: Projection

    private var macs: [MacPresentation] {
        let all = RemoteMacsPresentation.present(
            saved: store.savedLinks,
            active: store.activeLink,
            path: session?.activePathTelemetry,
            pathStats: session?.desktopSocket.pathStats,
            frameSize: session?.desktopSocket.frameSize ?? .zero,
            hostState: session?.desktopSocket.hostState?.state,
            phase: session?.phase ?? .idle,
            filter: filter == .online
        )
        return all
    }

    // MARK: Rows

    private var pairNewMacRow: some View {
        Button(action: onPairNewMac) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(String(localized: "Pair new Mac"))
                        .font(SeNocturneType.font(13, weight: .medium))
                        .foregroundStyle(palette.ink)
                    Text(String(localized: "Authorize, scan, then reconnect automatically"))
                        .font(SeNocturneType.font(9, mono: true))
                        .foregroundStyle(palette.inkTertiary)
                }
                Spacer(minLength: 8)
                Image(systemName: "qrcode.viewfinder")
                    .font(.system(size: 14))
                    .foregroundStyle(palette.accent)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 48)
            .background(theme.insetFill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(theme.hairline, lineWidth: 1)
            }
        }
        .buttonStyle(SePressable())
        .accessibilityIdentifier("remote.pair-new-mac")
    }

    private var filters: some View {
        HStack(spacing: 6) {
            ForEach(Filter.allCases) { item in
                Button {
                    filter = item
                } label: {
                    Text(item.title)
                        .font(SeNocturneType.font(10, mono: true))
                        .foregroundStyle(filter == item ? palette.ink : palette.inkSecondary)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 36)
                        .background(
                            filter == item ? palette.cardAlt : theme.insetFill,
                            in: Capsule(style: .continuous)
                        )
                        .overlay {
                            Capsule(style: .continuous).strokeBorder(theme.hairline, lineWidth: 1)
                        }
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(filter == item ? .isSelected : [])
            }
        }
    }

    private func macCard(_ mac: MacPresentation) -> some View {
        VStack(alignment: .leading, spacing: SeSpace.sm) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(mac.title)
                        .font(SeNocturneType.font(16, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        Circle()
                            .fill(mac.isOnline ? palette.live : palette.inkTertiary)
                            .frame(width: 6, height: 6)
                        Text(statusLine(mac))
                            .font(SeNocturneType.font(11))
                            .foregroundStyle(palette.inkTertiary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
                connectButton(mac)
            }
            badges(mac)
        }
        .padding(14)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(theme.hairline, lineWidth: 1)
        }
        .accessibilityElement(children: .contain)
    }

    private func statusLine(_ mac: MacPresentation) -> String {
        if mac.isCurrent, let state = mac.hostState, state != .ready {
            switch state {
            case .sleeping: return String(localized: "Sleeping")
            case .locked: return String(localized: "Locked")
            case .waking: return String(localized: "Waking")
            case .permissionsMissing: return String(localized: "Permission required")
            case .unsupported: return String(localized: "Unsupported")
            case .ready, .unknown: break
            }
        }
        if mac.isOnline { return String(localized: "Online") }
        return String(localized: "Not connected")
    }

    @ViewBuilder
    private func connectButton(_ mac: MacPresentation) -> some View {
        if mac.isCurrent {
            Button(action: onOpenCurrent) {
                Text(String(localized: "Open session"))
                    .font(SeNocturneType.font(12.5, weight: .semibold))
                    .foregroundStyle(palette.onAccent)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                    .background(palette.accent, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(SePressable())
            .accessibilityLabel(Text(String(localized: "Open the session for \(mac.title)")))
        } else if let link = store.savedLinks.first(where: { RemoteMacsPresentation.identity(of: $0) == mac.id }) {
            Button {
                store.connectForRemoteControl(to: link)
            } label: {
                Text(String(localized: "Connect"))
                    .font(SeNocturneType.font(12.5, weight: .semibold))
                    .foregroundStyle(palette.onAccent)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 44)
                    .background(palette.accent, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(SePressable())
            .disabled(link.isRevoked)
            .opacity(link.isRevoked ? 0.5 : 1)
            .accessibilityLabel(Text(String(localized: "Connect to \(mac.title)")))
        }
    }

    private func badges(_ mac: MacPresentation) -> some View {
        HStack(spacing: 6) {
            badge(pathBadge(for: mac))
            badge(mac.rttMs.map { "\($0) ms" } ?? String(localized: "RTT —"))
            if let resolution = mac.resolution { badge(resolution) }
            if mac.isCurrent, session?.desktopSocket.state == .streaming {
                Button(action: onDisconnectCurrent) {
                    Text(String(localized: "Disconnect"))
                        .font(SeNocturneType.font(9, mono: true))
                        .foregroundStyle(palette.danger)
                        .frame(minHeight: SeSpace.hitTarget)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(String(localized: "Disconnect from this Mac")))
            }
        }
    }

    /// Path badge keeps LAN / Tailnet / P2P / Relay from the live candidate
    /// kind; other Macs honestly show `—` (no measured sample).
    private func pathBadge(for mac: MacPresentation) -> String {
        guard mac.isCurrent else { return String(localized: "Path —") }
        return RemoteMacsPresentation.pathBadge(
            telemetry: session?.activePathTelemetry,
            pathStats: session?.desktopSocket.pathStats
        )
    }

    private func badge(_ text: String) -> some View {
        Text(text)
            .font(SeNocturneType.font(9, mono: true))
            .foregroundStyle(palette.inkSecondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(theme.insetFill, in: Capsule(style: .continuous))
            .overlay {
                Capsule(style: .continuous).strokeBorder(theme.hairline, lineWidth: 1)
            }
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            Image(systemName: "desktopcomputer")
                .font(.system(size: 28))
                .foregroundStyle(palette.inkTertiary)
            Text(String(localized: "No Macs yet"))
                .font(SeNocturneType.font(16, weight: .semibold))
                .foregroundStyle(palette.ink)
            Text(String(localized: "Open Termul on the Mac, allow Remote Control, then scan the pairing code with this iPhone. It reconnects automatically on the same network."))
                .font(SeNocturneType.font(11))
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
            SeSolidButton(title: String(localized: "Scan to pair"), icon: .scan, action: onPairNewMac)
                .frame(maxWidth: 240)
        }
        .padding(SeSpace.xl)
        .frame(maxWidth: .infinity)
        .padding(.top, SeSpace.xxl)
    }
}

/// Pure projection for the Mac list: identity, online status, path badge, RTT
/// and resolution. Every rule is unit-testable without SwiftUI or a live host.
enum RemoteMacsPresentation {
    static func identity(of link: RemoteLink) -> String {
        link.stableHostID ?? link.id.uuidString
    }

    /// Badge text for a path kind. `unknown` is honest: it is shown when no
    /// measured sample proves the carrier.
    static func pathLabel(_ kind: DesktopCapabilities.PathStats.Kind) -> String {
        kind.label ?? String(localized: "Path —")
    }

    /// Maps the bound QUIC telemetry to a badge kind. `SePathTelemetry.direct`
    /// carries the candidate kind (LAN / Tailnet / P2P), so it is preserved.
    static func kind(from telemetry: SePathTelemetry?) -> DesktopCapabilities.PathStats.Kind {
        guard let telemetry else { return .unknown }
        switch telemetry {
        case .relay: return .relay
        case let .direct(candidate, _, _):
            return DesktopCapabilities.PathStats.Kind(rawValue: candidate.rawValue) ?? .unknown
        }
    }

    /// The current host's path: live dual-path telemetry first, then the host's
    /// `path_stats` sample. Never inferred from the publishing mode or address.
    static func currentPathKind(
        telemetry: SePathTelemetry?,
        pathStats: DesktopCapabilities.PathStats?
    ) -> DesktopCapabilities.PathStats.Kind {
        if let telemetry {
            let kind = kind(from: telemetry)
            if kind != .unknown { return kind }
        }
        return pathStats?.kind ?? .unknown
    }

    /// Measured RTT (ms) for the current host only, from real samples.
    static func currentRTTMs(
        telemetry: SePathTelemetry?,
        pathStats: DesktopCapabilities.PathStats?
    ) -> Int? {
        if let us = telemetry?.rttUs { return Int(us / 1000) }
        return pathStats?.rttMs
    }

    /// Path label that keeps the LAN / Tailnet / P2P distinction the user sees
    /// in the prototype, taken from the bound candidate kind.
    static func pathBadge(
        telemetry: SePathTelemetry?,
        pathStats: DesktopCapabilities.PathStats?
    ) -> String {
        pathLabel(currentPathKind(telemetry: telemetry, pathStats: pathStats))
    }

    static func resolutionLabel(_ frameSize: CGSize) -> String? {
        guard frameSize.width >= 1, frameSize.height >= 1 else { return nil }
        return "\(Int(frameSize.width))×\(Int(frameSize.height))"
    }

    /// Builds the list. Saved links that are revoked are kept but never online.
    static func present(
        saved: [RemoteLink],
        active: RemoteLink?,
        path: SePathTelemetry?,
        pathStats: DesktopCapabilities.PathStats?,
        frameSize: CGSize,
        hostState: DesktopHostState.Code?,
        phase: SessionPhase,
        filter onlineOnly: Bool
    ) -> [RemoteMacsView.MacPresentation] {
        var rows: [RemoteMacsView.MacPresentation] = []
        var seen = Set<String>()
        func row(for link: RemoteLink) -> RemoteMacsView.MacPresentation? {
            let id = identity(of: link)
            guard seen.insert(id).inserted else { return nil }
            let isCurrent = active.map { identity(of: $0) == id } ?? false
            let isOnline = isCurrent && phase == .connected && !link.isRevoked
            let pathKind = isCurrent
                ? currentPathKind(telemetry: path, pathStats: pathStats)
                : .unknown
            let rtt = isCurrent ? currentRTTMs(telemetry: path, pathStats: pathStats) : nil
            let resolution = isCurrent ? resolutionLabel(frameSize) : nil
            return RemoteMacsView.MacPresentation(
                id: id,
                title: link.title,
                host: link.originHost,
                isCurrent: isCurrent,
                isOnline: isOnline,
                path: pathKind,
                rttMs: rtt,
                resolution: resolution,
                hostState: isCurrent ? hostState : nil
            )
        }
        // Current host first, then the rest in saved order.
        if let active, let first = row(for: active) { rows.append(first) }
        for link in saved {
            if let next = row(for: link) { rows.append(next) }
        }
        return onlineOnly ? rows.filter(\.isOnline) : rows
    }
}
