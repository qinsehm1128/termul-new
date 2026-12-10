import SwiftUI

/// Locked / sleeping / waking / permissions / unsupported host card (T9).
///
/// Facts come only from the host's revisioned `host_state` (or `info.hostState`).
/// A dropped connection is never shown as sleep: that is the shell's offline
/// page, not this one.
struct DesktopHostStateView: View {
    let state: DesktopHostState
    let session: WorkspaceSession
    let socket: DesktopSocket

    init(state: DesktopHostState, session: WorkspaceSession, socket: DesktopSocket) {
        self.state = state
        self.session = session
        self.socket = socket
    }

    var body: some View {
        DesktopHostStateCard(model: DesktopHostStatePresentation.Model(state: state), session: session, socket: socket)
    }
}

/// Pure projection of a host state into presentation facts, so the rules are
/// unit-testable without SwiftUI (plan T9: "network loss ≠ sleep").
nonisolated enum DesktopHostStatePresentation {
    nonisolated enum Kind: Equatable, Sendable {
        case locked
        case sleeping
        case waking
        case permissionsMissing(what: String)
        case unsupported
        case unknown
    }

    nonisolated struct Model: Equatable, Sendable {
        let revision: UInt64
        let kind: Kind
        /// Whether normal input and screenshots must stop (mirrors the host).
        let blocksFrames: Bool
        /// Stable host reason code, if any (e.g. `SCREEN_PERMISSION_REQUIRED`).
        let reasonCode: String?

        init(state: DesktopHostState) {
            revision = state.revision
            reasonCode = state.reasonCode
            blocksFrames = state.blocksFrames
            switch state.state {
            case .locked: kind = .locked
            case .sleeping: kind = .sleeping
            case .waking: kind = .waking
            case .permissionsMissing:
                kind = .permissionsMissing(what: Self.permissionReason(state.reasonCode))
            case .unsupported: kind = .unsupported
            case .ready, .unknown: kind = .unknown
            }
        }

        static func permissionReason(_ code: String?) -> String {
            switch code {
            case "SCREEN_PERMISSION_REQUIRED": "screen"
            case "ACCESSIBILITY_PERMISSION_REQUIRED": "accessibility"
            default: "screen"
            }
        }

        var title: String {
            switch kind {
            case .locked: String(localized: "This Mac is locked")
            case .sleeping: String(localized: "This Mac is sleeping")
            case .waking: String(localized: "Waking…")
            case .permissionsMissing: String(localized: "Remote Control needs permission on the Mac")
            case .unsupported: String(localized: "Remote Control is not supported on this Mac")
            case .unknown: String(localized: "Checking this Mac…")
            }
        }

        /// Offer a new attempt only while sleeping with a usable advertised target.
        func canOfferWake(wakeTarget: DesktopWakeTarget?) -> Bool {
            kind == .sleeping && wakeTarget?.isSendable == true
        }

        func unavailableWakeCopy(wakeTarget: DesktopWakeTarget?) -> String? {
            guard kind == .sleeping, !canOfferWake(wakeTarget: wakeTarget) else { return nil }
            return Self.wakeNoTargetCopy
        }

        /// Whether the card should offer a manual host-state refresh button (e.g.
        /// after unlocking via the Mac or Apple Watch, or granting a permission).
        var canRefreshState: Bool {
            refreshActionTitle != nil
        }

        var refreshActionTitle: String? {
            switch kind {
            case .locked: String(localized: "Refresh")
            case .permissionsMissing: String(localized: "Retry")
            case .sleeping, .waking, .unsupported, .unknown: nil
            }
        }

        func lockedBodyCopy(canSendUnlock: Bool) -> String {
            canSendUnlock
                ? String(localized: "The password is stored only in this iPhone's keychain. Unlock sends it over the encrypted direct link after you confirm with Face ID.")
                : String(localized: "This Mac is locked. Unlock this Mac on the Mac. Remote Control can only show the screen while it is locked.")
        }

        static let wakeNoTargetCopy = String(localized: "This Mac did not advertise a usable wake address. Check Wake for network access on the Mac.")
        static let wakeSameNetworkNote = String(localized: "Works only when this iPhone and the Mac are on the same local network.")
        static let wakeSendFailedCopy = String(localized: "No wake packet could be sent. Check Local Network permission and the connection to the Mac’s network.")
    }
}

private struct DesktopHostStateCard: View {
    let model: DesktopHostStatePresentation.Model
    let session: WorkspaceSession
    let socket: DesktopSocket

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.remoteDeviceLink) private var deviceLink
    @State private var showsUnlock = false
    @State private var unlockError: String?
    @State private var wakeState: WakeState = .idle
    @State private var wakeTask: Task<Void, Never>?

    private enum WakeState: Equatable {
        case idle, sending, observing, failed(String)
    }

    private var wakeTarget: DesktopWakeTarget? { socket.info?.wakeTarget }

    var body: some View {
        VStack(spacing: 0) {
            statusRibbon
            Spacer(minLength: 0)
            card
            Spacer(minLength: 0)
            footer
        }
        .background(palette.canvas.ignoresSafeArea())
        .foregroundStyle(palette.ink)
        .onDisappear(perform: cancelWake)
        .onChange(of: socket.isVisible) { _, visible in
            if !visible { cancelWake() }
        }
        .sheet(isPresented: $showsUnlock) {
            DesktopUnlockSheet(
                hostID: deviceLink?.stableHostID,
                lockRevision: model.revision,
                send: { password, revision in socket.sendUnlock(password: password, lockRevision: revision) }
            ) { result in
                switch result {
                case .success:
                    unlockError = nil
                    showsUnlock = false
                case let .failure(failure):
                    unlockError = failure.message
                }
            }
        }
    }

    private var statusRibbon: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(model.kind == .waking || model.kind == .sleeping ? palette.warning : palette.inkTertiary)
                .frame(width: 6, height: 6)
            Text(ribbonText)
                .font(SeNocturneType.font(10, mono: true))
                .foregroundStyle(palette.inkTertiary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 12)
    }

    private var ribbonText: String {
        switch model.kind {
        case .locked: String(localized: "Locked · screen only")
        case .sleeping: String(localized: "Sleeping · no frames")
        case .waking: String(localized: "Waking")
        case .permissionsMissing: String(localized: "Permission required")
        case .unsupported: String(localized: "Unsupported")
        case .unknown: String(localized: "Checking")
        }
    }

    private var card: some View {
        VStack(spacing: 12) {
            Image(systemName: iconName)
                .font(.system(size: 24, weight: .regular))
                .foregroundStyle(palette.ink)
                .frame(width: 56, height: 56)
                .background(palette.cardAlt, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .accessibilityHidden(true)
            Text(model.title)
                .font(SeNocturneType.font(21, weight: .semibold))
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.center)
            Text(bodyCopy)
                .font(SeNocturneType.font(12))
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            actions
            if let unlockError {
                SeErrorBanner(message: unlockError)
            }
        }
        .padding(SeSpace.xl)
        .frame(maxWidth: 440)
        .frame(maxWidth: .infinity)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .strokeBorder(theme.hairline, lineWidth: 1)
        }
        .padding(.horizontal, 16)
    }

    private var iconName: String {
        switch model.kind {
        case .locked: "lock.fill"
        case .sleeping: "moon.zzz.fill"
        case .waking: "sun.max.fill"
        case .permissionsMissing: "hand.raised.fill"
        case .unsupported: "desktopcomputer"
        case .unknown: "questionmark.circle"
        }
    }

    private var bodyCopy: String {
        switch model.kind {
        case .locked:
            model.lockedBodyCopy(canSendUnlock: socket.canSendUnlock)
        case .sleeping:
            String(localized: "The Mac is asleep. Your agent session is kept; the screen is no longer streamed.")
        case .waking:
            String(localized: "The Mac is waking up. Waiting for the screen to reconnect.")
        case let .permissionsMissing(what):
            String(localized: "Enable \(what) permission for the host app in System Settings → Privacy & Security on the Mac, then retry.")
        case .unsupported:
            String(localized: "This host cannot share its screen. Terminals and agents keep working.")
        case .unknown:
            String(localized: "The host has not reported its screen state yet.")
        }
    }

    @ViewBuilder
    private var actions: some View {
        switch model.kind {
        case .locked:
            if socket.canSendUnlock {
                SeSolidButton(title: String(localized: "Face ID unlock"), icon: .lock) { showsUnlock = true }
                if let title = model.refreshActionTitle {
                    SeOutlineButton(title: title, icon: .refresh) {
                        Task { await session.refreshDesktopSupport() }
                    }
                }
            } else if let title = model.refreshActionTitle {
                SeSolidButton(title: title, icon: .refresh) {
                    Task { await session.refreshDesktopSupport() }
                }
            }
        case .sleeping:
            if model.canOfferWake(wakeTarget: wakeTarget) {
                SeSolidButton(title: wakeButtonTitle, icon: .bolt) { wake() }
                    .disabled(wakeState == .sending || wakeState == .observing)
                Text(DesktopHostStatePresentation.Model.wakeSameNetworkNote)
                    .font(SeNocturneType.font(10))
                    .foregroundStyle(palette.inkTertiary)
                    .multilineTextAlignment(.center)
                if case let .failed(message) = wakeState {
                    SeErrorBanner(message: message)
                }
            } else if let copy = model.unavailableWakeCopy(wakeTarget: wakeTarget) {
                Text(copy)
                    .font(SeNocturneType.font(10))
                    .foregroundStyle(palette.inkTertiary)
                    .multilineTextAlignment(.center)
            }
        case .permissionsMissing:
            if let title = model.refreshActionTitle {
                SeSolidButton(title: title, icon: .refresh) {
                    Task { await session.refreshDesktopSupport() }
                }
            }
        case .waking, .unsupported, .unknown:
            EmptyView()
        }
    }

    private var wakeButtonTitle: String {
        switch wakeState {
        case .sending: String(localized: "Sending wake…")
        case .observing: String(localized: "Waiting for the Mac…")
        default: String(localized: "Wake Mac")
        }
    }

    private var footer: some View {
        HStack(spacing: 8) {
            Label(String(localized: "Trackpad paused"), systemImage: "hand.pause.fill")
            Label(String(localized: "Keyboard paused"), systemImage: "keyboard")
            Label(model.blocksFrames ? String(localized: "No frames") : String(localized: "Screenshots available"), systemImage: "camera.viewfinder")
        }
        .font(SeNocturneType.font(9.5, mono: true))
        .foregroundStyle(palette.inkTertiary)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 12)
        .background(theme.barSurface)
    }

    private var wakeObservation: DesktopWakeOnLAN.Observation {
        .init(workspaceEpoch: session.connectionEpoch, workspaceConnected: session.phase == .connected,
              hostState: socket.hostState)
    }

    private func wake() {
        guard wakeTask == nil, let target = wakeTarget, model.canOfferWake(wakeTarget: target) else { return }
        let baseline = wakeObservation
        wakeState = .sending
        wakeTask = Task { @MainActor in
            do {
                try await DesktopWakeOnLANSender.send(target: target)
                try Task.checkCancellation()
                wakeState = .observing
                try await DesktopWakeOnLANSender.observeWake(since: baseline) { wakeObservation }
                try Task.checkCancellation()
                wakeState = .idle
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                let failure = error as? DesktopWakeOnLAN.Failure ?? .sendFailed
                wakeState = .failed(Self.wakeFailureCopy(failure))
                HostLog.session.info("operation=desktop_wake code=\(failure.code, privacy: .public)")
            }
            wakeTask = nil
        }
    }

    private func cancelWake() {
        wakeTask?.cancel()
        wakeTask = nil
        wakeState = .idle
    }

    private static func wakeFailureCopy(_ failure: DesktopWakeOnLAN.Failure) -> String {
        let reason: String = switch failure {
        case .notSameNetwork:
            String(localized: "Wake requires a local Wi‑Fi or Ethernet connection on the Mac’s IPv4 subnet.")
        case .noTarget:
            DesktopHostStatePresentation.Model.wakeNoTargetCopy
        case .sendFailed:
            DesktopHostStatePresentation.Model.wakeSendFailedCopy
        case .noReconnect:
            String(localized: "The Mac did not reconnect within 30 seconds. Check that it has power and supports wake over its network adapter.")
        }
        return "\(failure.code) · \(reason)"
    }
}
