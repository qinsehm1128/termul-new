import SwiftUI

/// Remote Control settings (T10 / prototype 08), reachable from Settings.
///
/// Every control is bound to real behaviour: display/control/toolbar toggles
/// drive the same keys the session view reads; security binds the per-host
/// Face ID unlock password and the negotiated disconnect policy; audio
/// and virtual display are shown from the negotiated capabilities, never
/// promised; diagnostics export redacted, bounded text only.
@MainActor
struct RemoteControlSettingsScreen: View {
    @Bindable var preferences: RemoteControlPreferences
    /// The live session, when a host is connected. `nil` keeps host-bound
    /// sections honest ("not connected") instead of guessing.
    var session: WorkspaceSession? = nil
    let onBack: () -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.remoteDeviceLink) private var deviceLink
    @State private var shareURL: URL?
    @State private var passwordEntry: String = ""
    @State private var showsPasswordEntry = false
    @State private var securityNotice: String?
    /// Local mirror of the last policy we sent for this host (the socket owns
    /// the wire; this only reflects what the user chose on this iPhone).
    @AppStorage("se.desktop.disconnectLock") private var disconnectLockEnabled = false

    private var capabilities: DesktopCapabilities.Model? { session?.desktopSocket.capabilities }
    private var hostID: String? { deviceLink?.stableHostID }
    private var missingHostIdentityCopy: String {
        String(localized: "Pair this Mac again to save an unlock password.")
    }
    private var hasSavedPassword: Bool { DesktopUnlockKeychain.hasPassword(hostID: hostID) }

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: SeSpace.section) {
                displayGroup
                controlGroup
                toolbarGroup
                securityGroup
                availabilityGroup
                diagnosticsGroup
                Text(String(localized: "Termul does not store your Mac password anywhere but this iPhone's keychain, and never sends desktop frames for training."))
                    .font(SeNocturneType.font(10))
                    .foregroundStyle(palette.inkTertiary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, SeSpace.screenInset)
            }
            .padding(.vertical, SeSpace.md)
        }
        .background(SeVelvetBackdrop())
        .foregroundStyle(palette.ink)
        .tint(palette.accent)
        .navigationTitle(String(localized: "Remote Control"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                SeIconButton(icon: .back, accessibilityLabel: String(localized: "Back"), size: 34, action: onBack)
            }
        }
        .sheet(item: Binding(get: { shareURL.map(DiagnosticsShareItem.init) }, set: { _ in shareURL = nil })) { item in
            DiagnosticsShareSheet(url: item.url)
        }
        .alert(String(localized: "Add Mac unlock password"), isPresented: $showsPasswordEntry) {
            SecureField(String(localized: "Mac login password"), text: $passwordEntry)
            Button(String(localized: "Save to this iPhone")) { savePassword() }
                .disabled(passwordEntry.isEmpty)
            Button("Cancel", role: .cancel) { passwordEntry = "" }
        } message: {
            Text(String(localized: "Stored only in this iPhone's keychain behind Face ID. Never uploaded to Termul; deleted when you unpair or forget it."))
        }
    }

    // MARK: Display

    private var displayGroup: some View {
        group(String(localized: "Display")) {
            SeRowItem(title: String(localized: "Canvas")) {
                picker(
                    RemoteControlPreferences.CanvasFill.allCases.map { SeSegment($0.rawValue, $0.title) },
                    selection: preferences.canvasFill.rawValue
                ) { raw in
                    if let value = RemoteControlPreferences.CanvasFill(rawValue: raw) { preferences.canvasFill = value }
                }
            }
            SeRowItem(title: String(localized: "Quality")) {
                picker(
                    DesktopQualityPreset.allCases.map { SeSegment($0.rawValue, $0.title) },
                    selection: preferences.quality.rawValue
                ) { raw in
                    preferences.quality = DesktopQualityPreset.stored(raw)
                }
            }
        }
    }

    // MARK: Control

    private var controlGroup: some View {
        group(String(localized: "Control")) {
            SeRowItem(title: String(localized: "Keyboard")) {
                picker(
                    RemoteControlPreferences.KeyboardMode.allCases.map { SeSegment($0.rawValue, $0.title) },
                    selection: preferences.keyboardMode.rawValue
                ) { raw in
                    if let value = RemoteControlPreferences.KeyboardMode(rawValue: raw) { preferences.keyboardMode = value }
                }
            }
            SeRowItem(title: String(localized: "Inertial scroll"), detail: String(localized: "Keeps gliding after your fingers lift")) {
                SeToggle(isOn: $preferences.inertialScroll, label: String(localized: "Inertial scroll"))
            }
            SeRowItem(title: String(localized: "Pointer loupe"), detail: String(localized: "Magnifies around the real pointer")) {
                SeToggle(isOn: $preferences.loupeEnabled, label: String(localized: "Pointer loupe"))
            }
            SeRowItem(title: String(localized: "Show keyboard on open")) {
                SeToggle(isOn: $preferences.showKeyboardOnOpen, label: String(localized: "Show keyboard on open"))
            }
            SeRowItem(title: String(localized: "Shortcut bar")) {
                SeToggle(isOn: $preferences.shortcutBar, label: String(localized: "Shortcut bar"))
            }
        }
    }

    // MARK: Toolbar

    private var toolbarGroup: some View {
        group(String(localized: "Toolbar")) {
            SeRowItem(
                icon: .viewfinder,
                title: String(localized: "Screenshot"),
                detail: String(localized: "Always available")
            ) { EmptyView() }
            SeRowItem(title: String(localized: "Dictation button"), detail: String(localized: "On-device speech into the current terminal")) {
                SeToggle(isOn: $preferences.dictationButtonVisible, label: String(localized: "Dictation button"))
            }
        }
    }

    // MARK: Security

    private var securityGroup: some View {
        group(String(localized: "Security")) {
            SeRowItem(
                icon: .lock,
                title: String(localized: "Face ID Mac unlock"),
                detail: hostID == nil ? missingHostIdentityCopy : hasSavedPassword
                    ? String(localized: "A password is saved for this Mac on this iPhone")
                    : String(localized: "No password saved for this Mac")
            ) {
                if hasSavedPassword {
                    SeOutlineButton(title: String(localized: "Forget"), square: true, action: forgetPassword)
                        .accessibilityLabel(Text("Forget the Mac unlock password"))
                } else if hostID != nil {
                    SeOutlineButton(title: String(localized: "Add"), action: { passwordEntry = ""; showsPasswordEntry = true })
                }
            }
            disconnectPolicyRow
            if let securityNotice {
                Text(securityNotice)
                    .font(SeNocturneType.font(10))
                    .foregroundStyle(palette.warning)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
            }
        }
    }

    @ViewBuilder
    private var disconnectPolicyRow: some View {
        let negotiated = capabilities?.disconnectLock == true
        SeRowItem(
            title: String(localized: "Lock Mac on disconnect"),
            detail: negotiated
                ? String(localized: "Locks the screen only; processes and agents keep running")
                : (session == nil
                   ? String(localized: "Connect to a Mac to configure")
                   : String(localized: "This Mac does not support disconnect lock"))
        ) {
            SeToggle(isOn: Binding(get: { disconnectLockEnabled }, set: { setDisconnectLock($0) }), label: String(localized: "Lock Mac on disconnect"))
                .disabled(!negotiated)
        }
    }

    // MARK: Availability (audio / virtual display)

    private var availabilityGroup: some View {
        group(String(localized: "Availability")) {
            SeRowItem(
                icon: .bolt,
                title: String(localized: "System audio"),
                detail: availabilityDetail(capabilities?.audioCodecs.isEmpty == false)
            ) { EmptyView() }
            SeRowItem(
                icon: .display,
                title: String(localized: "Virtual display"),
                detail: capabilities?.virtualDisplayModes.isEmpty == false
                    ? capabilities!.virtualDisplayModes.joined(separator: ", ")
                    : availabilityDetail(false)
            ) { EmptyView() }
            SeRowItem(
                icon: .lock,
                title: String(localized: "Remote unlock"),
                detail: session?.desktopSocket.canSendUnlock == true
                    ? String(localized: "Available on this Mac")
                    : String(localized: "This Mac does not accept remote unlock (UNLOCK_NOT_AVAILABLE). Unlock it on the Mac.")
            ) { EmptyView() }
            SeRowItem(
                icon: .bolt,
                title: String(localized: "Wake on LAN"),
                detail: session?.desktopSocket.info?.wakeTarget?.isSendable == true
                    ? String(localized: "Same local network only")
                    : String(localized: "Off on this Mac, or not advertised")
            ) { EmptyView() }
        }
    }

    private func availabilityDetail(_ available: Bool) -> String {
        session == nil
            ? String(localized: "Connect to a Mac to check")
            : (available ? String(localized: "Available on this Mac") : String(localized: "Not available on this Mac"))
    }

    // MARK: Diagnostics

    private var diagnosticsGroup: some View {
        group(String(localized: "Diagnostics")) {
            VStack(alignment: .leading, spacing: 6) {
                Text(diagnosticsSnapshotText)
                    .font(SeNocturneType.font(10, mono: true))
                    .foregroundStyle(palette.inkSecondary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 8) {
                    SeOutlineButton(title: String(localized: "Copy"), icon: .copy) { copyDiagnostics() }
                    SeOutlineButton(title: String(localized: "Share"), icon: .up) { shareDiagnostics() }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
        }
    }

    private var diagnosticsSnapshotText: String {
        guard let session else {
            return RemoteControlDiagnostics.text(.init(
                transport: "—", phase: "disconnected", path: "—", rttMs: nil,
                desktopFPS: nil, desktopCodec: nil, reconnects: 0, hostState: nil, capabilities: []
            ))
        }
        let socket = session.desktopSocket
        return RemoteControlDiagnostics.text(.init(
            transport: session.telemetry.transport.rawValue,
            phase: Self.phaseName(session.phase),
            path: RemoteMacsPresentation.pathBadge(telemetry: session.activePathTelemetry, pathStats: socket.pathStats),
            rttMs: RemoteMacsPresentation.currentRTTMs(telemetry: session.activePathTelemetry, pathStats: socket.pathStats),
            desktopFPS: session.telemetry.desktopFPS,
            desktopCodec: session.telemetry.desktopCodec?.displayName,
            reconnects: session.telemetry.reconnectCount,
            hostState: RemoteControlDiagnostics.hostStateName(socket.hostState),
            capabilities: RemoteControlDiagnostics.negotiatedCapabilities(socket.capabilities)
        ))
    }

    private static func phaseName(_ phase: SessionPhase) -> String {
        switch phase {
        case .idle: "idle"
        case .connecting: "connecting"
        case .connected: "connected"
        case .revoked: "revoked"
        case .failed: "failed"
        }
    }

    private func copyDiagnostics() {
        UIPasteboard.general.string = diagnosticsSnapshotText
    }

    private func shareDiagnostics() {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("termul-diagnostics.txt")
        do {
            try diagnosticsSnapshotText.data(using: .utf8)?.write(to: url, options: [.atomic, .completeFileProtection])
            shareURL = url
        } catch {
            securityNotice = String(localized: "Diagnostics could not be written.")
        }
    }

    // MARK: Security actions

    private func savePassword() {
        switch DesktopUnlockKeychain.save(passwordEntry, hostID: hostID) {
        case .saved:
            securityNotice = nil
        case .unidentifiedHost:
            securityNotice = missingHostIdentityCopy
        case .biometryUnavailable:
            securityNotice = String(localized: "Face ID is not set up on this iPhone; nothing was saved.")
        case .keychain:
            securityNotice = String(localized: "The keychain refused the item; nothing was saved.")
        }
        passwordEntry = ""
    }

    private func forgetPassword() {
        DesktopUnlockKeychain.delete(hostID: hostID)
        securityNotice = nil
    }

    private func setDisconnectLock(_ lock: Bool) {
        guard let session else { return }
        let sent = session.desktopSocket.sendDisconnectPolicy(lock ? .lock : .keep)
        if sent {
            disconnectLockEnabled = lock
            securityNotice = nil
        } else {
            securityNotice = String(localized: "This Mac did not accept the disconnect policy.")
        }
    }

    // MARK: Building blocks

    private func group<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: SeSpace.xs) {
            Text(title.uppercased())
                .font(SeNocturneType.font(10, mono: true))
                .tracking(0.8)
                .foregroundStyle(palette.inkTertiary)
                .padding(.leading, 4)
            SeGroupCard { content() }
        }
        .padding(.horizontal, SeSpace.screenInset)
    }

    private func picker(_ segments: [SeSegment], selection: String, onPick: @escaping (String) -> Void) -> some View {
        Menu {
            ForEach(segments) { segment in
                Button(segment.title) { onPick(segment.id) }
            }
        } label: {
            Text(segments.first { $0.id == selection }?.title ?? selection)
                .font(SeNocturneType.font(10, mono: true))
                .foregroundStyle(palette.inkSecondary)
                .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(Text(segments.first { $0.id == selection }?.title ?? selection))
    }
}

private struct DiagnosticsShareItem: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

private struct DiagnosticsShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
