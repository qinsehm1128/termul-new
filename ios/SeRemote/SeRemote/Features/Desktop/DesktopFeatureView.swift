import SwiftUI
import UIKit

struct DesktopFeatureView: View {
    let session: WorkspaceSession
    @Environment(AppSettings.self) private var settings
    @Environment(\.remoteDeviceLink) private var deviceLink
    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var interactionMode: DesktopInteractionMode = .trackpad
    @State private var hasCustomInteractionMode = false
    @State private var didApplyDefaultInteractionMode = false
    @State private var keyboardVisible = false
    @AppStorage("se.desktop.keyboardMode") private var keyboardModeRaw = DesktopKeyboardMode.computer.rawValue
    @AppStorage(DesktopQualityPreset.storageKey) private var qualityPresetRaw = DesktopQualityPreset.balanced.rawValue
    @AppStorage("se.desktop.canvasFill") private var canvasFill = false
    @AppStorage("se.desktop.shortcutBar") private var shortcutBarEnabled = true
    @AppStorage("se.desktop.inertialScroll") private var inertialScrollEnabled = true
    @State private var helpVisible = false
    @State private var screenshotBusy = false
    @State private var screenshotError: String?
    @State private var share: DesktopScreenshotShare?
    @State private var isVisible = false
    @State private var previousIdleTimerDisabled = false
    // Fullscreen / landscape automation
    @State private var fullscreenPresented = false
    @State private var fullscreenAutomation = DesktopFullscreenAutomationState()
    @State private var fullscreenOptOut = false
    // Drag Lock
    @State private var dragLock = DesktopDragLockState()

    private var socket: DesktopSocket { session.desktopSocket }
    private var keyboardMode: DesktopKeyboardMode {
        DesktopKeyboardMode(rawValue: keyboardModeRaw) ?? .computer
    }
    private var qualityPreset: DesktopQualityPreset {
        DesktopQualityPreset.stored(qualityPresetRaw)
    }
    private var contentMode: DesktopCanvasContentMode { canvasFill ? .fill : .fit }
    private var isLandscape: Bool { verticalSizeClass == .compact }
    private var phoneKeyboardVisibleBinding: Binding<Bool> {
        Binding(
            get: { keyboardVisible && keyboardMode == .phone },
            set: { desired in
                if desired {
                    keyboardModeRaw = DesktopKeyboardMode.phone.rawValue
                    keyboardVisible = true
                } else if keyboardMode == .phone {
                    // Ignore resignFirstResponder callbacks triggered while switching to `.computer`.
                    keyboardVisible = false
                }
            }
        )
    }
    private var allowsView: Bool { deviceLink?.allows("screen.view") ?? true }
    private var allowsControl: Bool { deviceLink?.allows("screen.control") ?? true }
    private var streaming: Bool { socket.state == .streaming && scenePhase == .active }
    private var hostAllowsControl: Bool {
        socket.controlEnabled && (socket.info?.permissions.accessibility ?? false)
    }
    private var canEnableControl: Bool { allowsView && allowsControl && hostAllowsControl && streaming }
    private var acceptsInput: Bool {
        DesktopInteractionPolicy.canControl(deviceAllowed: allowsView && allowsControl,
            hostAllowed: hostAllowsControl, active: socket.controlActive, streaming: streaming)
    }

    var body: some View {
        VStack(spacing: 0) {
            statusBar
            controls
            canvas
                .overlay(alignment: .topLeading) {
                    DesktopKeyboardBridge(
                        visible: phoneKeyboardVisibleBinding,
                        enabled: acceptsInput,
                        onInput: send,
                        onSwitchToComputerKeyboard: { switchKeyboardMode(to: .computer) }
                    )
                    .frame(width: 1, height: 1)
                    .opacity(0.01)
                    .accessibilityHidden(!(keyboardVisible && keyboardMode == .phone))
                }
                .overlay(alignment: .bottom) {
                    if acceptsInput, shortcutBarEnabled, !keyboardVisible {
                        DesktopShortcutBar(onInput: send)
                            .padding(.bottom, 6)
                    }
                }
            if keyboardVisible && keyboardMode == .computer && acceptsInput {
                DesktopVirtualKeyboardView(
                    enabled: acceptsInput,
                    onInput: send,
                    onSwitchToPhoneKeyboard: { switchKeyboardMode(to: .phone) },
                    onHide: { keyboardVisible = false }
                )
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            guidance
        }
        .foregroundStyle(palette.ink)
        .tint(palette.accent)
        .background(theme.sheetSurface)
        .navigationTitle(Text("Desktop"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .toolbarBackground(theme.barSurface, for: .navigationBar)
        .task {
            guard allowsView else { return }
            await socket.open()
        }
        .onAppear {
            if !didApplyDefaultInteractionMode {
                interactionMode = ShellPresentation.defaultDesktopInteractionMode(
                    isRegular: horizontalSizeClass == .regular
                )
                didApplyDefaultInteractionMode = true
            }
            previousIdleTimerDisabled = UIApplication.shared.isIdleTimerDisabled
            isVisible = true
            updateIdleTimer()
        }
        .onChange(of: horizontalSizeClass) { _, newClass in
            guard !hasCustomInteractionMode else { return }
            interactionMode = ShellPresentation.defaultDesktopInteractionMode(
                isRegular: newClass == .regular
            )
        }
        .onDisappear {
            isVisible = false
            keyboardVisible = false
            updateIdleTimer()
            if share == nil { cleanupScreenshot() }
            // Presenting the fullscreen cover also fires the presenter's
            // `onDisappear`. Tear down only if this view really left the
            // hierarchy (tab switch / navigation) and did not come back.
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(150))
                guard !isVisible else { return }
                releaseDragLock()
                socket.setControlActive(false)
                socket.close()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { relinquishControl() }
            updateIdleTimer()
        }
        .onChange(of: acceptsInput) { _, enabled in
            if !enabled {
                keyboardVisible = false
                releaseDragLock()
            }
        }
        .onChange(of: canEnableControl) { _, allowed in
            if !allowed { relinquishControl() }
        }
        .onChange(of: allowsView) { _, allowed in
            if !allowed { relinquishControl(); socket.close() }
            else { Task { await socket.open() } }
        }
        .onChange(of: isLandscape) { _, landscape in
            evaluateFullscreenAutomation(isLandscape: landscape)
        }
        .onChange(of: isVisible) { _, visible in
            if visible { evaluateFullscreenAutomation(isLandscape: isLandscape) }
        }
        .onChange(of: qualityPresetRaw) { _, raw in
            socket.reconfigure(preset: DesktopQualityPreset.stored(raw))
        }
        .onChange(of: socket.clipboardNotice) { _, notice in
            guard notice != nil else { return }
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(1.6))
                socket.clearClipboardNotice()
            }
        }
        .fullScreenCover(isPresented: $fullscreenPresented) {
            DesktopFullscreenOverlay(
                session: session,
                interactionMode: $interactionMode,
                keyboardVisible: $keyboardVisible,
                keyboardModeRaw: $keyboardModeRaw,
                qualityPresetRaw: $qualityPresetRaw,
                canvasFill: $canvasFill,
                shortcutBarEnabled: $shortcutBarEnabled,
                inertialScrollEnabled: $inertialScrollEnabled,
                dragLock: $dragLock,
                allowsView: allowsView,
                allowsControl: allowsControl,
                acceptsInput: acceptsInput,
                canEnableControl: canEnableControl,
                onSend: send,
                onExit: { exitFullscreen() }
            )
        }
        .sheet(isPresented: $helpVisible) { helpSheet }
        .sheet(item: $share, onDismiss: cleanupScreenshot) { item in
            DesktopShareSheet(url: item.url)
        }
    }

    // MARK: - Canvas

    private var canvas: some View {
        ZStack {
            Rectangle().fill(theme.isNight ? Color.black : theme.insetFill)
            DesktopCanvasView(
                frame: socket.frame,
                displayID: socket.selectedDisplay,
                cursorHidden: socket.cursorHidden,
                displays: socket.displays,
                mode: interactionMode,
                acceptsInput: acceptsInput,
                contentMode: contentMode,
                dragLocked: dragLock.isLocked,
                inertialScrolling: inertialScrollEnabled,
                onInput: send,
                onKeyboard: { keyboardVisible.toggle() },
                onAutoSwitchDisplay: autoSwitchDisplay,
                onNeedsKeyframe: { socket.requestKeyframe() }
            )
            if socket.frame == nil { emptyState }
            if socket.frame != nil && socket.state == .reconnecting {
                VStack {
                    Label("Reconnecting… Last frame", systemImage: "arrow.clockwise")
                        .font(SeNocturneType.font(12))
                        .padding(10)
                        .background(theme.sheetSurface.opacity(0.95), in: Capsule())
                        .padding(12)
                    Spacer()
                }
                .allowsHitTesting(false)
            }
            if let notice = socket.clipboardNotice {
                clipboardPill(notice)
                    .allowsHitTesting(false)
            }
        }
        .clipped()
        .overlay(alignment: .bottomLeading) {
            if socket.frame != nil && !acceptsInput {
                Text("View only")
                    .font(SeNocturneType.font(11, mono: true))
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(theme.sheetSurface.opacity(0.92), in: Capsule())
                    .padding(10)
                    .allowsHitTesting(false)
            }
        }
    }

    private func clipboardPill(_ text: String) -> some View {
        VStack {
            Spacer()
            Label(text, systemImage: "doc.on.doc")
                .font(SeNocturneType.font(11, mono: true))
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(theme.sheetSurface.opacity(0.94), in: Capsule())
                .overlay(Capsule().strokeBorder(theme.insetStroke, lineWidth: 1))
                .padding(.bottom, shortcutBarEnabled && acceptsInput && !keyboardVisible ? 58 : 12)
                .transition(.opacity)
        }
    }

    // MARK: - Portrait bars

    private var statusBar: some View {
        HStack(spacing: 8) {
            Circle().fill(streaming ? palette.ink : palette.inkTertiary).frame(width: 6, height: 6)
                .accessibilityHidden(true)
            Text(statusTitle).font(SeNocturneType.font(11, mono: true))
                .accessibilityIdentifier("desktop.connectionStatus")
            if settings.showNetworkTelemetry {
                DesktopTelemetryBadge(
                    telemetry: session.telemetry,
                    codec: socket.activeCodec,
                    isStreaming: socket.state == .streaming
                )
            }
            Spacer(minLength: 8)
            if socket.displays.count >= 2 {
                displayMenu
            }
            iconButton("questionmark.circle", label: String(localized: "Desktop gesture help")) { helpVisible = true }
            iconButton("arrow.up.left.and.arrow.down.right", label: String(localized: "Fullscreen")) {
                presentFullscreen()
            }
            .accessibilityIdentifier("desktop.fullscreen")
        }
        .padding(.horizontal, 14)
        .background(theme.barSurface)
        .accessibilityElement(children: .contain)
    }

    private var displayMenu: some View {
        Menu {
            ForEach(socket.displays, id: \.id) { display in
                Button {
                    // Keeps the active control session: the host carries the controller.
                    releaseDragLock()
                    socket.selectDisplay(display.id)
                } label: {
                    if display.id == socket.selectedDisplay {
                        Label(display.name, systemImage: "checkmark")
                    } else { Text(display.name) }
                }
            }
        } label: {
            Label(selectedDisplayName, systemImage: "display.2")
                .font(SeNocturneType.font(12))
                .lineLimit(1)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(Text("Select display"))
        .accessibilityValue(selectedDisplayName)
        .accessibilityIdentifier("desktop.displayPicker")
    }

    private var controls: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                controlToggle
                Spacer(minLength: 0)
                qualityMenu
                modePicker
                clipboardMenu
                keyboardButton
                screenshotButton
            }
            VStack(spacing: 4) {
                HStack { controlToggle; Spacer(); modePicker; qualityMenu }
                HStack { Spacer(); clipboardMenu; keyboardButton; screenshotButton }
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(theme.barSurface)
    }

    private var controlToggle: some View {
        Toggle(isOn: Binding(get: { socket.controlActive }, set: { desired in
            keyboardVisible = false
            if !desired { releaseDragLock() }
            socket.setControlActive(desired && canEnableControl)
        })) {
            Text("Control").font(SeNocturneType.font(13))
        }
        .toggleStyle(.switch)
        .fixedSize()
        .frame(minHeight: 44)
        .disabled(!canEnableControl && !socket.controlActive)
        .accessibilityLabel(Text("Control remote desktop"))
        .accessibilityHint(Text("Requires host permission and this device’s screen control permission."))
        .help(guidanceMessage ?? String(localized: "Requires host permission and this device’s screen control permission."))
        .accessibilityIdentifier("desktop.controlToggle")
    }

    private var qualityMenu: some View {
        Menu {
            Picker("Quality", selection: $qualityPresetRaw) {
                ForEach(DesktopQualityPreset.allCases) { preset in
                    Label(preset.title, systemImage: preset.systemImage).tag(preset.rawValue)
                }
            }
        } label: {
            Label(qualityPreset.title, systemImage: qualityPreset.systemImage)
                .font(SeNocturneType.font(12))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(Text("Quality"))
        .accessibilityValue(Text(qualityPreset.accessibilityLabel))
        .accessibilityIdentifier("desktop.qualityPicker")
    }

    private var clipboardMenu: some View {
        Menu {
            Button {
                socket.sendClipboard(UIPasteboard.general.string ?? "")
            } label: {
                Label("同步剪贴板", systemImage: "arrow.up.doc.on.clipboard")
            }
            Button {
                socket.requestClipboard()
            } label: {
                Label("拉取电脑剪贴板", systemImage: "arrow.down.doc.on.clipboard")
            }
            Button {
                canvasFill.toggle()
            } label: {
                Label(contentMode == .fit ? "铺满" : "适配", systemImage: contentMode == .fit ? "arrow.expand" : "arrow.contract")
            }
            Toggle(isOn: $shortcutBarEnabled) {
                Label("快捷键浮条", systemImage: "command.square")
            }
            Toggle(isOn: $inertialScrollEnabled) {
                Label("惯性滚动", systemImage: "wand.and.stars")
            }
        } label: {
            Image(systemName: "doc.on.doc")
                .font(.system(size: 15, weight: .medium))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .disabled(!canEnableControl && !socket.controlActive)
        .accessibilityLabel(Text("Clipboard and display options"))
        .accessibilityIdentifier("desktop.clipboardMenu")
    }

    private var modePicker: some View {
        let selection = Binding<DesktopInteractionMode>(
            get: { interactionMode },
            set: { newValue in
                hasCustomInteractionMode = true
                interactionMode = newValue
            }
        )
        return Menu {
            Picker("Interaction mode", selection: selection) {
                ForEach(DesktopInteractionMode.allCases) { mode in Text(mode.title).tag(mode) }
            }
        } label: {
            Label(interactionMode.title, systemImage: interactionMode == .trackpad ? "hand.draw" : "hand.tap")
                .font(SeNocturneType.font(12))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(Text("Interaction mode"))
        .accessibilityValue(interactionMode.title)
        .accessibilityIdentifier("desktop.modePicker")
        .onChange(of: interactionMode) { _, _ in keyboardVisible = false }
    }

    private var keyboardButton: some View {
        iconButton(keyboardVisible ? "keyboard.chevron.compact.down" : keyboardMode.iconName,
                   label: keyboardVisible ? String(localized: "Hide keyboard") : keyboardMode.shortTitle) {
            withAnimation(.easeOut(duration: 0.18)) {
                if !keyboardVisible, canEnableControl, !socket.controlActive {
                    socket.setControlActive(true)
                }
                if acceptsInput || (canEnableControl && socket.controlActive) {
                    keyboardVisible.toggle()
                }
            }
        }
        .disabled(!canEnableControl && !keyboardVisible)
        .contextMenu {
            Button {
                switchKeyboardMode(to: .computer)
            } label: {
                Label(DesktopKeyboardMode.computer.shortTitle, systemImage: DesktopKeyboardMode.computer.iconName)
            }
            Button {
                switchKeyboardMode(to: .phone)
            } label: {
                Label(DesktopKeyboardMode.phone.shortTitle, systemImage: DesktopKeyboardMode.phone.iconName)
            }
        }
        .accessibilityIdentifier("desktop.keyboard")
    }

    private func switchKeyboardMode(to mode: DesktopKeyboardMode) {
        withAnimation(.easeOut(duration: 0.18)) {
            keyboardModeRaw = mode.rawValue
            if canEnableControl, !socket.controlActive {
                socket.setControlActive(true)
            }
            if canEnableControl { keyboardVisible = true }
        }
    }

    private var screenshotButton: some View {
        iconButton(screenshotBusy ? "hourglass" : "square.and.arrow.up", label: String(localized: "Share desktop screenshot")) {
            Task { await takeScreenshot() }
        }
        .disabled(screenshotBusy || !allowsView || socket.selectedDisplay == nil || socket.state == .revoked || socket.info?.supported == false || socket.info?.viewEnabled == false || socket.info?.permissions.screenRecording == false)
        .accessibilityIdentifier("desktop.screenshot")
    }

    private func iconButton(_ icon: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 17, weight: .medium))
                .frame(width: 44, height: 44)
                .background(theme.insetFill, in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(theme.insetStroke, lineWidth: 1))
                .contentShape(Rectangle())
        }
        .buttonStyle(SePressable())
        .accessibilityLabel(label)
    }

    @ViewBuilder private var guidance: some View {
        if let message = guidanceMessage {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "info.circle").accessibilityHidden(true)
                Text(message).font(SeNocturneType.font(12)).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if allowsView && socket.state != .connecting && socket.state != .revoked &&
                    (socket.state != .streaming || socket.info?.permissions.accessibility == false) {
                    Button("Retry") { Task { socket.close(); await socket.open() } }
                        .frame(minWidth: 44, minHeight: 44)
                        .accessibilityLabel(Text("Reconnect remote desktop"))
                }
            }
            .foregroundStyle(palette.inkSecondary)
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(theme.insetFill)
            .accessibilityIdentifier("desktop.guidance")
        }
    }

    private var emptyState: some View {
        VStack(spacing: 12) {
            if socket.state == .connecting || socket.state == .reconnecting { ProgressView() }
            else { Image(systemName: "display").font(.system(size: 34)).accessibilityHidden(true) }
            Text(statusTitle).font(SeNocturneType.font(18, weight: .semibold))
            Text("Your desktop appears here when the host starts sharing.")
                .font(SeNocturneType.font(13))
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
        }
        .padding(28)
        .allowsHitTesting(false)
    }

    private var statusTitle: String {
        guard allowsView else { return String(localized: "Screen viewing not permitted") }
        switch socket.state {
        case .idle:
            if let issue = socket.issue {
                switch issue {
                case .screenPermission: return String(localized: "Screen Recording required")
                case .inputPermission: return String(localized: "Accessibility required")
                case .disabled: return String(localized: "Remote desktop disabled")
                case .unsupported: return String(localized: "Remote desktop unsupported")
                case .viewForbidden: return String(localized: "Screen viewing not permitted")
                default: return String(localized: "Desktop disconnected")
                }
            }
            return String(localized: "Desktop disconnected")
        case .connecting: return String(localized: "Connecting to desktop…")
        case .streaming: return acceptsInput ? String(localized: "Controlling") : String(localized: "Viewing desktop")
        case .reconnecting: return String(localized: "Reconnecting… Last frame")
        case .paused: return String(localized: "Desktop paused")
        case .revoked: return String(localized: "Desktop access revoked")
        }
    }

    private var selectedDisplayName: String {
        socket.displays.first { $0.id == socket.selectedDisplay }?.name ?? String(localized: "Select display")
    }

    private var guidanceMessage: String? {
        if !allowsView { return String(localized: "Ask the host owner to grant this device screen viewing permission.") }
        if socket.state == .revoked { return String(localized: "Access was revoked. Pair this device again from the host.") }
        if let screenshotError { return screenshotError }
        if let issue = socket.issue { return issue.message }
        if let info = socket.info {
            if !info.supported { return String(localized: "This host does not support remote desktop.") }
            if !info.viewEnabled { return String(localized: "Enable remote desktop viewing in the host’s settings.") }
            if !info.permissions.screenRecording { return String(localized: "On the Mac, allow Screen Recording in System Settings → Privacy & Security, then retry.") }
            if !allowsControl { return String(localized: "View only: ask the host owner to grant this device screen control permission.") }
            if !socket.controlEnabled { return String(localized: "View only: enable remote mouse and keyboard control on the host.") }
            if !info.permissions.accessibility { return String(localized: "View only: on the Mac, allow Accessibility in System Settings → Privacy & Security.") }
        }
        return nil
    }

    private var helpSheet: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    Text("Desktop gestures").font(SeNocturneType.font(24, weight: .semibold)).accessibilityAddTraits(.isHeader)
                    Text("Trackpad: drag anywhere to move the cursor. Direct touch: tap the target on screen.")
                    Text("Tap: left click. Double tap: double click. Two-finger tap or long press: right click.")
                    Text("Tap, then hold and drag: drag with the left mouse button. Two-finger swipe: scroll. Three-finger tap: keyboard.")
                    Text("Two-finger double tap: toggle 1x / 2.2x zoom. Pinch to zoom locally. In view-only mode, drag to pan the enlarged desktop. Each display remembers its zoom and position.")
                    Text("Drag Lock keeps the left button held so one finger can move windows or select text; tap it again to release.")
                    Text("Control must be allowed on the host and for this device. The toggle only starts or stops this session’s control; it never changes host permissions.")
                    Text("Screenshots open the system share sheet. Save to Files or share from there; no photo library access is requested.")
                }
                .font(SeNocturneType.font(15))
                .foregroundStyle(palette.ink)
                .padding(24)
            }
            .background(theme.sheetSurface)
            .navigationTitle(Text("Desktop gesture help"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { helpVisible = false }.frame(minWidth: 44, minHeight: 44)
                }
            }
        }
    }

    // MARK: - Fullscreen

    private func presentFullscreen() {
        fullscreenOptOut = false
        fullscreenPresented = true
    }

    private func exitFullscreen() {
        fullscreenPresented = false
        // Explicit exit in this landscape orientation parks auto-fullscreen.
        fullscreenOptOut = isLandscape
        _ = fullscreenAutomation.evaluate(isLandscape: isLandscape, isFullscreen: false, userExitedFullscreen: fullscreenOptOut)
        releaseDragLock()
    }

    private func evaluateFullscreenAutomation(isLandscape landscape: Bool) {
        guard isVisible, allowsView, socket.state != .revoked else { return }
        if fullscreenAutomation.evaluate(isLandscape: landscape, isFullscreen: fullscreenPresented,
                                         userExitedFullscreen: fullscreenOptOut) {
            fullscreenPresented = true
        }
        if !landscape { fullscreenOptOut = false }
    }

    // MARK: - Input

    /// 120 ms monitor-edge push: switch displays without dropping control.
    private func autoSwitchDisplay(_ display: String, _ landing: CGPoint) {
        guard display != socket.selectedDisplay else { return }
        releaseDragLock()
        socket.selectDisplay(display)
    }

    private func send(_ message: DesktopInputMessage) {
        guard acceptsInput else { return }
        socket.send(message)
    }

    private func toggleDragLock() {
        guard acceptsInput else { return }
        for message in dragLock.toggle() { socket.send(message) }
        UIImpactFeedbackGenerator(style: dragLock.isLocked ? .medium : .light).impactOccurred()
    }

    private func releaseDragLock() {
        for message in dragLock.releaseForHandoff() { socket.send(message) }
    }

    private func relinquishControl() {
        keyboardVisible = false
        releaseDragLock()
        socket.setControlActive(false)
    }

    private func updateIdleTimer() {
        let keepAwake = (isVisible || fullscreenPresented) && scenePhase == .active
        UIApplication.shared.isIdleTimerDisabled = keepAwake ? true : previousIdleTimerDisabled
    }

    @State private var screenshotURL: URL?
    @MainActor private func takeScreenshot() async {
        guard allowsView, let display = socket.selectedDisplay, !screenshotBusy else { return }
        screenshotBusy = true
        screenshotError = nil
        defer { screenshotBusy = false }
        do {
            let data = try await session.http.desktopScreenshot(display: display, format: "png", quality: 80)
            guard isVisible, allowsView, scenePhase == .active, socket.state != .revoked else { return }
            cleanupScreenshot()
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("desktop-\(UUID().uuidString).png")
            try data.write(to: url, options: [.atomic, .completeFileProtection])
            screenshotURL = url
            share = DesktopScreenshotShare(url: url)
        } catch {
            screenshotError = String(localized: "Could not share the screenshot. Check host screen recording permission and connection, then try again.")
        }
    }

    private func cleanupScreenshot() {
        if let screenshotURL { try? FileManager.default.removeItem(at: screenshotURL) }
        screenshotURL = nil
    }
}

// MARK: - Fullscreen immersive cover

/// Landscape-friendly immersive cover: full-bleed canvas, magnetic edge ball
/// that expands into a compact control strip, and an optional shortcut bar.
private struct DesktopFullscreenOverlay: View {
    let session: WorkspaceSession
    @Binding var interactionMode: DesktopInteractionMode
    @Binding var keyboardVisible: Bool
    @Binding var keyboardModeRaw: String
    @Binding var qualityPresetRaw: String
    @Binding var canvasFill: Bool
    @Binding var shortcutBarEnabled: Bool
    @Binding var inertialScrollEnabled: Bool
    @Binding var dragLock: DesktopDragLockState
    let allowsView: Bool
    let allowsControl: Bool
    let acceptsInput: Bool
    let canEnableControl: Bool
    let onSend: (DesktopInputMessage) -> Void
    let onExit: () -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var ballCenter: CGPoint?
    @State private var stripExpanded = false
    @State private var showShortcuts = true
    @State private var ballDragStart: CGPoint?

    private var socket: DesktopSocket { session.desktopSocket }
    private var keyboardMode: DesktopKeyboardMode { DesktopKeyboardMode(rawValue: keyboardModeRaw) ?? .computer }
    private var contentMode: DesktopCanvasContentMode { canvasFill ? .fill : .fit }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            ZStack {
                Color.black.ignoresSafeArea()
                DesktopCanvasView(
                    frame: socket.frame,
                    displayID: socket.selectedDisplay,
                    cursorHidden: socket.cursorHidden,
                    displays: socket.displays,
                    mode: interactionMode,
                    acceptsInput: acceptsInput,
                    contentMode: contentMode,
                    dragLocked: dragLock.isLocked,
                    inertialScrolling: inertialScrollEnabled,
                    onInput: onSend,
                    onKeyboard: { keyboardVisible.toggle() },
                    onAutoSwitchDisplay: { display, _ in
                        for message in dragLock.releaseForHandoff() { onSend(message) }
                        socket.selectDisplay(display)
                    },
                    onNeedsKeyframe: { socket.requestKeyframe() }
                )
                .ignoresSafeArea()
                if socket.frame == nil {
                    ProgressView().tint(.white).allowsHitTesting(false)
                }
                overlayChrome(in: size)
            }
        }
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .ignoresSafeArea()
    }

    @ViewBuilder private func overlayChrome(in size: CGSize) -> some View {
        // Top-leading compact status pill; never blocks the canvas center.
        VStack {
            HStack(spacing: 8) {
                statusDot
                if socket.displays.count >= 2 {
                    displaySwitcher
                }
                Spacer(minLength: 0)
                if let notice = socket.clipboardNotice {
                    Label(notice, systemImage: "doc.on.doc")
                        .font(SeNocturneType.font(11, mono: true))
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(.black.opacity(0.55), in: Capsule())
                        .foregroundStyle(.white)
                }
                // Always reachable: the strip's exit button can be clipped
                // when the strip is wider than the screen.
                Button(action: onExit) {
                    Image(systemName: "arrow.down.right.and.arrow.up.left")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 34, height: 34)
                        .background(.black.opacity(0.45), in: Circle())
                        .overlay(Circle().strokeBorder(.white.opacity(0.2), lineWidth: 1))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(SePressable(scale: 0.94))
                .accessibilityLabel(Text("退出全屏"))
                .accessibilityIdentifier("desktop.fullscreen.exitTop")
            }
            .padding(.horizontal, 12).padding(.top, 8)
            Spacer()
        }

        // Bottom shortcut bar (single row, horizontal scroll, translucent).
        if acceptsInput, shortcutBarEnabled, showShortcuts, !keyboardVisible {
            VStack {
                Spacer()
                DesktopShortcutBar(onInput: onSend, dark: true)
                    .padding(.horizontal, 44)
                    .padding(.bottom, 8)
            }
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }

        // Floating magnetic ball / control strip.
        floatingControl(in: size)

        // Phone IME keyboard bridge.
        VStack {
            Spacer()
            DesktopKeyboardBridge(
                visible: Binding(
                    get: { keyboardVisible && keyboardMode == .phone },
                    set: { desired in
                        if desired {
                            keyboardModeRaw = DesktopKeyboardMode.phone.rawValue
                            keyboardVisible = true
                        } else if keyboardMode == .phone {
                            keyboardVisible = false
                        }
                    }
                ),
                enabled: acceptsInput,
                onInput: onSend,
                onSwitchToComputerKeyboard: { keyboardModeRaw = DesktopKeyboardMode.computer.rawValue }
            )
            .frame(width: 1, height: 1)
            .opacity(0.01)
            .accessibilityHidden(!(keyboardVisible && keyboardMode == .phone))
        }

        if keyboardVisible && keyboardMode == .computer && acceptsInput {
            VStack {
                Spacer()
                DesktopVirtualKeyboardView(
                    enabled: acceptsInput,
                    onInput: onSend,
                    onSwitchToPhoneKeyboard: { keyboardModeRaw = DesktopKeyboardMode.phone.rawValue },
                    onHide: { keyboardVisible = false }
                )
            }
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }

    private var statusDot: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(socket.state == .streaming ? palette.live : palette.warning)
                .frame(width: 7, height: 7)
            Text(socket.state == .streaming ? (acceptsInput ? "控制中" : "观看中") : "连接中")
                .font(SeNocturneType.font(10.5, mono: true))
                .foregroundStyle(.white)
        }
        .padding(.horizontal, 9).padding(.vertical, 6)
        .background(.black.opacity(0.45), in: Capsule())
        .accessibilityElement(children: .combine)
    }

    private var displaySwitcher: some View {
        Menu {
            ForEach(socket.displays, id: \.id) { display in
                Button {
                    for message in dragLock.releaseForHandoff() { onSend(message) }
                    socket.selectDisplay(display.id)
                } label: {
                    if display.id == socket.selectedDisplay {
                        Label(display.name, systemImage: "checkmark")
                    } else { Text(display.name) }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "display.2")
                Text(displayShortName)
            }
            .font(SeNocturneType.font(10.5, mono: true))
            .foregroundStyle(.white)
            .padding(.horizontal, 9).padding(.vertical, 6)
            .background(.black.opacity(0.45), in: Capsule())
        }
        .accessibilityLabel(Text("Switch display"))
        .accessibilityIdentifier("desktop.fullscreen.displaySwitcher")
    }

    private var displayShortName: String {
        guard let index = socket.displays.firstIndex(where: { $0.id == socket.selectedDisplay }) else { return "屏" }
        return "屏 \(index + 1)"
    }

    @ViewBuilder private func floatingControl(in size: CGSize) -> some View {
        let initial = ballCenter ?? DesktopFloatingBallLayout.snappedCenter(for: CGPoint(x: size.width - 60, y: size.height / 2), in: size)
        // While dragging the ball follows the finger; the magnetic edge snap
        // only applies once the touch ends.
        let center = ballDragStart == nil
            ? DesktopFloatingBallLayout.snappedCenter(for: initial, in: size, inset: stripExpanded ? DesktopFloatingBallLayout.expandedEdgeInset : DesktopFloatingBallLayout.edgeInset)
            : clampedBallCenter(initial, in: size)
        let trailing = DesktopFloatingBallLayout.isTrailing(center, in: size)
        ZStack {
            if stripExpanded {
                stripBody(trailing: trailing)
                    .transition(reduceMotion ? .opacity : .scale(scale: 0.9, anchor: trailing ? .trailing : .leading).combined(with: .opacity))
            } else {
                compactBall
                    .transition(reduceMotion ? .opacity : .scale(scale: 0.8).combined(with: .opacity))
            }
        }
        .frame(width: stripExpanded ? min(size.width - 24, 440) : DesktopFloatingBallLayout.diameter,
               height: DesktopFloatingBallLayout.diameter)
        .position(center)
        .gesture(ballDrag(in: size))
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: stripExpanded)
        .animation(reduceMotion ? nil : .spring(duration: 0.3), value: ballDragStart == nil ? ballCenter : nil)
    }

    private var compactBall: some View {
        Button {
            stripExpanded = true
        } label: {
            Image(systemName: "slider.horizontal.3")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: DesktopFloatingBallLayout.diameter, height: DesktopFloatingBallLayout.diameter)
                .background(.black.opacity(0.42), in: Circle())
                .overlay(Circle().strokeBorder(.white.opacity(0.22), lineWidth: 1))
                .contentShape(Circle())
        }
        .buttonStyle(SePressable(scale: 0.94))
        .opacity(0.72)
        .accessibilityLabel(Text("Remote control menu"))
        .accessibilityIdentifier("desktop.fullscreen.ball")
    }

    private func stripBody(trailing: Bool) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            stripButtons(trailing: trailing)
        }
        .defaultScrollAnchor(trailing ? .trailing : .leading)
        .frame(height: DesktopFloatingBallLayout.diameter)
        .background(.black.opacity(0.55), in: Capsule())
        .overlay(Capsule().strokeBorder(.white.opacity(0.18), lineWidth: 1))
        .clipShape(Capsule())
    }

    private func stripButtons(trailing: Bool) -> some View {
        HStack(spacing: 2) {
            stripButton(icon: "xmark", label: "退出全屏", active: false, id: "exit") {
                onExit()
            }
            stripButton(icon: keyboardVisible ? "keyboard.chevron.compact.down" : keyboardMode.iconName,
                        label: keyboardVisible ? String(localized: "收起键盘") : keyboardMode.shortTitle,
                        active: keyboardVisible, id: "keyboard") {
                toggleKeyboard()
            }
            stripButton(icon: "computermouse", label: interactionMode.title, active: false, id: "mode") {
                interactionMode = interactionMode == .trackpad ? .direct : .trackpad
            }
            stripButton(icon: dragLock.isLocked ? "lock.fill" : "lock.open",
                        label: "拖拽锁", active: dragLock.isLocked, id: "dragLock") {
                for message in dragLock.toggle() { onSend(message) }
                UIImpactFeedbackGenerator(style: dragLock.isLocked ? .medium : .light).impactOccurred()
            }
            if socket.displays.count >= 2 {
                Menu {
                    ForEach(socket.displays, id: \.id) { display in
                        Button(display.name) {
                            // Keeps the active control session: the host carries the controller.
                            for message in dragLock.releaseForHandoff() { onSend(message) }
                            socket.selectDisplay(display.id)
                        }
                    }
                } label: {
                    stripLabel(icon: "display.2", label: displayShortName, active: false)
                }
                .accessibilityLabel(Text("Switch display"))
                .accessibilityIdentifier("desktop.fullscreen.displaySwitcher")
            }
            Menu {
                Picker("Quality", selection: $qualityPresetRaw) {
                    ForEach(DesktopQualityPreset.allCases) { preset in
                        Label(preset.title, systemImage: preset.systemImage).tag(preset.rawValue)
                    }
                }
            } label: {
                stripLabel(icon: DesktopQualityPreset.stored(qualityPresetRaw).systemImage,
                           label: DesktopQualityPreset.stored(qualityPresetRaw).title, active: false)
            }
            .accessibilityLabel(Text("Quality"))
            stripButton(icon: canvasFill ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
                        label: canvasFill ? "铺满" : "适配", active: canvasFill, id: "fitFill") {
                canvasFill.toggle()
            }
            stripButton(icon: "command.square", label: "快捷键", active: shortcutBarEnabled && showShortcuts, id: "shortcuts") {
                if shortcutBarEnabled {
                    showShortcuts.toggle()
                } else {
                    shortcutBarEnabled = true
                    showShortcuts = true
                }
            }
            Menu {
                Button { socket.sendClipboard(UIPasteboard.general.string ?? "") } label: { Label("同步剪贴板到电脑", systemImage: "arrow.up.doc.on.clipboard") }
                Button { socket.requestClipboard() } label: { Label("拉取电脑剪贴板", systemImage: "arrow.down.doc.on.clipboard") }
            } label: {
                stripLabel(icon: "doc.on.doc", label: "剪贴板", active: false)
            }
            .accessibilityLabel(Text("Clipboard sync"))
            .accessibilityIdentifier("desktop.fullscreen.clipboard")
        }
        .padding(.horizontal, 4)
        .frame(height: DesktopFloatingBallLayout.diameter)
    }

    private func stripButton(icon: String, label: String, active: Bool, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { stripLabel(icon: icon, label: label, active: active) }
            .buttonStyle(SePressable(scale: 0.94))
            .accessibilityLabel(Text(label))
            .accessibilityAddTraits(active ? [.isButton, .isSelected] : [.isButton])
            .accessibilityIdentifier("desktop.fullscreen.\(id)")
    }

    private func stripLabel(icon: String, label: String, active: Bool) -> some View {
        VStack(spacing: 2) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .semibold))
            Text(label)
                .font(SeNocturneType.font(9, weight: .medium))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
        .foregroundStyle(active ? palette.accent : .white)
        .frame(minWidth: 44, minHeight: 40)
        .padding(.horizontal, 2)
        .contentShape(Rectangle())
    }

    private func toggleKeyboard() {
        if !keyboardVisible, canEnableControl, !socket.controlActive {
            socket.setControlActive(true)
        }
        if acceptsInput || (canEnableControl && socket.controlActive) {
            keyboardVisible.toggle()
        }
    }

    /// Keeps the ball fully on screen while the finger is down without snapping.
    private func clampedBallCenter(_ center: CGPoint, in size: CGSize) -> CGPoint {
        let radius = DesktopFloatingBallLayout.diameter / 2
        let inset = DesktopFloatingBallLayout.edgeInset
        let x = min(max(center.x, radius + inset), max(radius + inset, size.width - radius - inset))
        let y = min(max(center.y, radius + inset), max(radius + inset, size.height - radius - inset))
        return CGPoint(x: x, y: y)
    }

    private func ballDrag(in size: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 3)
            .onChanged { value in
                if ballDragStart == nil {
                    ballDragStart = ballCenter ?? DesktopFloatingBallLayout.snappedCenter(
                        for: CGPoint(x: size.width - 60, y: size.height / 2), in: size)
                }
                guard let start = ballDragStart else { return }
                // Free movement while dragging; magnetic snap only on release.
                ballCenter = CGPoint(x: start.x + value.translation.width, y: start.y + value.translation.height)
            }
            .onEnded { _ in
                ballDragStart = nil
                guard let proposed = ballCenter else { return }
                ballCenter = DesktopFloatingBallLayout.snappedCenter(for: proposed, in: size)
            }
    }
}

// MARK: - Quick shortcut bar

/// Single-row translucent floating bar with the host combos (incl. 中/英).
/// `dark` suits the fullscreen cover over black; the portrait canvas uses the
/// palette surfaces.
struct DesktopShortcutBar: View {
    let onInput: (DesktopInputMessage) -> Void
    var dark = false

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @State private var state = DesktopVirtualKeyboardState()

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(DesktopVirtualKeyboardCatalog.shortcutBarKeys) { shortcut in
                    Button { fire(shortcut) } label: {
                        Text(shortcut.label)
                            .font(SeNocturneType.font(11.5, weight: .medium, mono: true))
                            .foregroundStyle(dark ? Color.white : palette.ink)
                            .padding(.horizontal, 9)
                            .frame(height: 30)
                            .background(surface, in: Capsule())
                            .overlay(Capsule().strokeBorder(border, lineWidth: 0.75))
                    }
                    .buttonStyle(SePressable(scale: 0.94))
                    .accessibilityLabel(Text(shortcut.accessibilityLabel))
                }
            }
            .padding(.horizontal, 4)
            .padding(.vertical, 2)
        }
        .frame(height: 34)
        .background(.clear)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("desktop.shortcutBar")
        .onDisappear { state.resetAll() }
    }

    private var surface: Color {
        dark ? Color.black.opacity(0.5) : theme.barSurface.opacity(0.94)
    }

    private var border: Color {
        dark ? Color.white.opacity(0.2) : theme.insetStroke
    }

    private func fire(_ key: DesktopVirtualKey) {
        let messages = DesktopVirtualKeyboardCatalog.synthesizeInput(
            for: key, state: &state, timestamp: ProcessInfo.processInfo.systemUptime)
        guard !messages.isEmpty else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred(intensity: 0.6)
        for message in messages { onInput(message) }
    }
}

private struct DesktopScreenshotShare: Identifiable {
    let id = UUID()
    let url: URL
}

private struct DesktopShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        // Saving to Photos is deliberately not offered: this feature is share-
        // sheet-only and must not depend on a photo-library usage description.
        controller.excludedActivityTypes = [.saveToCameraRoll, .assignToContact]
        return controller
    }
    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
