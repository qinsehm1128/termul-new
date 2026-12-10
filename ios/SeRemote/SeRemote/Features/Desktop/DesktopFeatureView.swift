import SwiftUI
import UIKit

/// The single remote-control session (prototype 01/02). Layout, top to bottom
/// in portrait: 56 pt chrome (host, one ghost control) → feed (18 pt corner
/// radius, black field) → mono caption with real path / RTT / decoded size /
/// quality → inset trackpad → collapsible keyboard → 64 pt toolbar. From 900 pt
/// on, the feed and the trackpad sit side by side; the toolbar stays full width.
///
/// Everything rides the one `DesktopSocket` the session owns: fullscreen,
/// display switch, quality and clipboard never open a second connection.
struct DesktopFeatureView: View {
    let session: WorkspaceSession
    let isSelected: Bool
    let onBack: () -> Void
    @Environment(AppSettings.self) private var settings
    @Environment(\.remoteDeviceLink) private var deviceLink
    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var interactionMode: DesktopInteractionMode = .trackpad
    @State private var hasCustomInteractionMode = false
    @State private var didApplyDefaultInteractionMode = false
    @State private var keyboardVisible = false
    @State private var keyboardFunctionLayer = false
    @State private var trackpadExpanded = true
    @State private var deckCollapsed = false
    @AppStorage("se.desktop.keyboardMode") private var keyboardModeRaw = DesktopKeyboardMode.computer.rawValue
    @AppStorage(DesktopQualityPreset.storageKey) private var qualityPresetRaw = DesktopQualityPreset.balanced.rawValue
    @AppStorage("se.desktop.canvasFill") private var canvasFill = false
    @AppStorage("se.desktop.shortcutBar") private var shortcutBarEnabled = true
    @AppStorage("se.desktop.inertialScroll") private var inertialScrollEnabled = true
    @AppStorage("se.desktop.loupeEnabled") private var loupeEnabled = true
    @AppStorage("se.desktop.showKeyboardOnOpen") private var showKeyboardOnOpen = false
    @AppStorage("se.desktop.dictationButtonVisible") private var dictationButtonVisible = true
    @State private var helpVisible = false
    @State private var moreVisible = false
    @State private var keyboardSwitcherPresented = false
    @State private var sleepConfirmVisible = false
    @State private var dictationVisible = false
    @State private var audioEnabled = false
    @State private var screenshotBusy = false
    @State private var screenshotError: String?
    @State private var shotFlowImage: UIImage?
    @State private var share: DesktopScreenshotShare?
    @State private var isVisible = false
    @State private var previousIdleTimerDisabled = false
    @State private var didApplyKeyboardOnOpen = false
    // Fullscreen / landscape automation
    @State private var fullscreenPresented = false
    @State private var fullscreenAutomation = DesktopFullscreenAutomationState()
    @State private var fullscreenOptOut = false
    // Drag Lock & Finger Mode (held by the inset trackpad; defaults to single-finger)
    @State private var trackpadLocked = false
    @State private var trackpadFingerMode: DesktopTrackpadFingerMode = .single
    @State private var trackpadScrollAccumulator = DesktopTrackpadScrollAccumulator()
    // Loupe visibility: the setting is the default; a double-tap toggles for
    // this session without rewriting the preference.
    @State private var loupeSessionOverride: Bool?

    @State private var pointer = DesktopPointerController()
    @State private var dictation = DesktopDictationController()
    @State private var audio = DesktopAudioPlaybackEngine()

    private var socket: DesktopSocket { session.desktopSocket }
    private var keyboardMode: DesktopKeyboardMode {
        DesktopKeyboardMode(rawValue: keyboardModeRaw) ?? .computer
    }
    private var qualityPreset: DesktopQualityPreset {
        DesktopQualityPreset.stored(qualityPresetRaw)
    }
    /// Portrait always opens fitted to the full Mac width (a 16:10 display in a
    /// tall portrait stage would otherwise crop 60% of the screen if landscape
    /// Fill was previously toggled). Pinching zooms freely and pans anywhere.
    private var contentMode: DesktopCanvasContentMode { (canvasFill && isLandscape) ? .fill : .fit }
    private var isLandscape: Bool { verticalSizeClass == .compact }
    private var phoneKeyboardVisibleBinding: Binding<Bool> {
        Binding(
            get: {
                DesktopKeyboardBridgePolicy.portraitBridgeActive(
                    keyboardVisible: keyboardVisible,
                    mode: keyboardMode,
                    acceptsInput: acceptsInput,
                    fullscreenPresented: fullscreenPresented
                )
            },
            set: { desired in
                if desired {
                    requestControl(true)
                    if acceptsInput {
                        keyboardModeRaw = DesktopKeyboardMode.phone.rawValue
                        keyboardVisible = true
                    }
                } else if DesktopKeyboardBridgeDismissalPolicy.shouldHideKeyboard(
                    currentMode: keyboardMode,
                    fullscreenPresented: fullscreenPresented,
                    switcherPresented: keyboardSwitcherPresented
                ) {
                    // Ignore resignFirstResponder callbacks triggered while switching to `.computer`,
                    // handing off to fullscreen, or presenting the keyboard switcher popover.
                    keyboardVisible = false
                }
            }
        )
    }
    private var allowsView: Bool { deviceLink?.allows("screen.view") ?? true }
    private var allowsControl: Bool { deviceLink?.allows("screen.control") ?? true }
    private var streaming: Bool { socket.state == .streaming }
    private var canEnableControl: Bool { controlSwitchModel.canEnable }
    private var acceptsInput: Bool { controlSwitchModel.isOn }
    private var hostBlocksInput: Bool { socket.hostState?.blocksFrames == true }
    private var updatesFreshness: Bool {
        isSelected && isVisible && socket.isVisible && scenePhase == .active && !fullscreenPresented
    }
    private var showsShortcutBar: Bool { shortcutBarEnabled && canToggleShortcutBar }
    private var canToggleShortcutBar: Bool { acceptsInput && !hostBlocksInput && !keyboardVisible }

    // MARK: Toolbar availability (every system action is capability-gated)

    private var allowsSystemKey: (DesktopCapabilities.SystemKey) -> Bool {
        { socket.capabilities?.allowsSystemKey($0) ?? false }
    }
    private var toolbarAvailable: (DesktopSessionToolbar.Item) -> Bool {
        { item in
            switch item {
            case .sleep: allowsSystemKey(.sleep) && acceptsInput && !hostBlocksInput
            case .spotlight: allowsSystemKey(.spotlight) && acceptsInput && !hostBlocksInput
            case .allWindows: allowsSystemKey(.allWindows) && acceptsInput && !hostBlocksInput
            case .dictation:
                (socket.capabilities?.dictation ?? false) && acceptsInput && !hostBlocksInput && dictationButtonVisible
            case .systemKeys: canToggleShortcutBar
            case .keyboard: canEnableControl
            case .screenshot: canTakeScreenshot
            case .display: socket.displays.count >= 2 || socket.capabilities?.virtualDisplayModes.isEmpty == false
            case .more: true
            }
        }
    }
    private var canTakeScreenshot: Bool {
        allowsView && socket.selectedDisplay != nil && socket.state != .revoked
            && socket.info?.supported != false && socket.info?.viewEnabled != false
            && socket.info?.permissions.screenRecording != false && !hostBlocksInput
    }

    private var sessionLayout: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let wideSideBySide = size.width >= 900 && !isLandscape
            VStack(spacing: 0) {
                DesktopSessionChromeView(
                    session: session,
                    hostTitle: hostTitle,
                    qualityPreset: qualityPreset,
                    controlSwitchModel: controlSwitchModel,
                    updatesFreshness: updatesFreshness,
                    onBack: onBack,
                    onRequestControl: requestControl,
                    onRetry: retryRemoteControl
                )
                if wideSideBySide {
                    HStack(spacing: 0) {
                        DesktopCanvasStageView(
                            session: session,
                            allowsView: allowsView,
                            acceptsInput: acceptsInput,
                            interactionMode: interactionMode,
                            contentMode: contentMode,
                            dragLocked: trackpadLocked,
                            inertialScrollEnabled: inertialScrollEnabled,
                            loupeEnabled: loupeSessionOverride ?? loupeEnabled,
                            screenshotError: screenshotError,
                            updatesFreshness: updatesFreshness,
                            pointer: pointer,
                            onInput: send,
                            onKeyboard: toggleKeyboard,
                            onLoupeToggle: { loupeSessionOverride = !(loupeSessionOverride ?? loupeEnabled) },
                            onAutoSwitchDisplay: autoSwitchDisplay,
                            onRetry: retryRemoteControl
                        )
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        inputDeck(totalHeight: size.height, sideBySide: true)
                            .frame(width: max(340, size.width * 0.38))
                    }
                } else {
                    DesktopCanvasStageView(
                        session: session,
                        allowsView: allowsView,
                        acceptsInput: acceptsInput,
                        interactionMode: interactionMode,
                        contentMode: contentMode,
                        dragLocked: trackpadLocked,
                        inertialScrollEnabled: inertialScrollEnabled,
                        loupeEnabled: loupeSessionOverride ?? loupeEnabled,
                        screenshotError: screenshotError,
                        updatesFreshness: updatesFreshness,
                        pointer: pointer,
                        onInput: send,
                        onKeyboard: toggleKeyboard,
                        onLoupeToggle: { loupeSessionOverride = !(loupeSessionOverride ?? loupeEnabled) },
                        onAutoSwitchDisplay: autoSwitchDisplay,
                        onRetry: retryRemoteControl
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    inputDeck(totalHeight: size.height, sideBySide: false)
                }
            }
            .frame(width: DesktopSessionMetrics.viewportHeight(size.width),
                   height: DesktopSessionMetrics.viewportHeight(size.height))
            .clipped()
        }
        .foregroundStyle(palette.ink)
        .tint(palette.accent)
        .background(Color.black.ignoresSafeArea())
        .background(alignment: .bottomLeading) {
            // Native iOS system IME bridge in portrait/side-by-side mode. Lives
            // inside the active window hierarchy with a non-zero frame and
            // `point(inside:) == false` so `becomeFirstResponder()` always
            // succeeds on iOS 26 without intercepting any touches.
            DesktopKeyboardBridge(
                visible: phoneKeyboardVisibleBinding,
                enabled: acceptsInput && !fullscreenPresented,
                preserveVisibilityOnEndEditing: keyboardSwitcherPresented,
                onInput: send,
                onSwitchToComputerKeyboard: { switchKeyboardMode(to: .computer) }
            )
            .frame(width: 32, height: 32)
            .accessibilityHidden(!phoneKeyboardVisibleBinding.wrappedValue)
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
            reconcileControl(reason: "view_appear")
            if showKeyboardOnOpen, !didApplyKeyboardOnOpen {
                didApplyKeyboardOnOpen = true
                keyboardVisible = true
            }
        }
        .onChange(of: horizontalSizeClass) { _, newClass in
            guard !hasCustomInteractionMode else { return }
            interactionMode = ShellPresentation.defaultDesktopInteractionMode(
                isRegular: newClass == .regular
            )
        }
        .onDisappear {
            isVisible = false
            keyboardSwitcherPresented = false
            keyboardVisible = false
            updateIdleTimer()
            if share == nil { cleanupScreenshot() }
            // Presenting the fullscreen cover also makes its presenter
            // disappear. Socket visibility belongs to the selected shell tab.
            // A transient disappear suspends live input without erasing user intent.
            if !fullscreenPresented {
                suspendControlForTransientInterruption(reason: "view_disappear")
            }
        }
        .onChange(of: isSelected) { _, selected in
            if !selected {
                keyboardSwitcherPresented = false
                fullscreenPresented = false
                suspendControlForTransientInterruption(reason: "tab_deselected")
            } else {
                reconcileControl(reason: "tab_selected")
            }
            updateIdleTimer()
        }
    }

    private var sessionLifecycle: some View {
        sessionLayout
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                suspendControlForTransientInterruption(
                    reason: phase == .background ? "scene_background" : "scene_inactive"
                )
            } else {
                reconcileControl(reason: "scene_active")
            }
            updateIdleTimer()
        }
        .onChange(of: acceptsInput) { _, enabled in
            if !enabled {
                keyboardSwitcherPresented = false
                keyboardVisible = false
                trackpadLocked = false
                trackpadScrollAccumulator.reset()
            }
        }
        .onChange(of: canEnableControl) { _, allowed in
            reconcileControl(reason: allowed ? "eligibility_restored" : "eligibility_lost")
        }
        .onChange(of: socket.controlEnabled) { _, enabled in
            if !enabled { reconcileControl(reason: "host_control_disabled") }
        }
        .onChange(of: socket.state) { _, state in
            if state == .revoked || state == .streaming {
                reconcileControl(reason: state == .revoked ? "socket_revoked" : "stream_ready")
            }
        }
        .onChange(of: hostBlocksInput) { _, blocked in
            if blocked { reconcileControl(reason: "host_blocks_frames") }
        }
        .onChange(of: socket.issue) { _, issue in
            if issue != nil { reconcileControl(reason: "socket_issue") }
        }
        .onChange(of: allowsControl) { _, allowed in
            if !allowed { reconcileControl(reason: "device_control_denied") }
        }
    }

    private var sessionMedia: some View {
        sessionLifecycle
        .onAppear {
            // T14: Opus packets arrive on the transport queue; the engine owns
            // its own actor. The handler is detached on disappear.
            let engine = audio
            socket.setAudioPacketHandler { packet in
                engine.ingest(packet, nowMs: DesktopSocket.nowMs())
            }
        }
        .onDisappear { socket.setAudioPacketHandler(nil) }
        .onChange(of: socket.audioEpoch) { _, epoch in
            Task { await audio.setEpoch(epoch) }
        }
        .onChange(of: socket.isVisible) { _, visible in
            // Hidden, backgrounded or revoked: silence. Resume re-arms only if
            // the host still has audio enabled for this stream.
            Task { await audio.setEpoch(visible && scenePhase == .active ? socket.audioEpoch : nil) }
        }
        .onChange(of: scenePhase) { _, phase in
            Task { await audio.setEpoch(phase == .active ? socket.audioEpoch : nil) }
        }
        .onChange(of: hostBlocksInput) { _, blocked in
            if blocked {
                trackpadLocked = false
                Task { await audio.setEpoch(nil) }
            }
        }
    }

    private var sessionAutomation: some View {
        sessionMedia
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
        .onChange(of: socket.lastActionResult) { _, result in
            guard let result, !result.ok else { return }
            if result.action == "set_audio", audioEnabled {
                // Host refused or stopped audio: mirror its state locally.
                audioEnabled = false
            }
        }
    }

    var body: some View {
        sessionAutomation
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
                controlModel: { controlSwitchModel },
                onRequestControl: requestControl,
                onRetry: retryRemoteControl,
                onKeyboard: toggleKeyboard,
                onSend: send,
                onExit: { exitFullscreen() }
            )
        }
        .sheet(isPresented: $helpVisible) { helpSheet }
        .sheet(isPresented: $moreVisible) { moreSheet }
        .sheet(isPresented: $dictationVisible) { dictationSheet }
        .sheet(item: $share, onDismiss: cleanupScreenshot) { item in
            DesktopShareSheet(url: item.url)
        }
        .sheet(isPresented: Binding(get: { shotFlowImage != nil }, set: { if !$0 { shotFlowImage = nil } })) {
            if let image = shotFlowImage {
                DesktopShotFlow(session: session, socket: socket, image: image) {
                    shotFlowImage = nil
                }
                .environment(settings)
            }
        }
        .alert(String(localized: "让这台 Mac 进入睡眠？"), isPresented: $sleepConfirmVisible) {
            Button(String(localized: "睡眠"), role: .destructive) {
                _ = socket.sendSystemKey(.sleep)
            }
            Button(String(localized: "取消"), role: .cancel) {}
        } message: {
            Text(String(localized: "睡眠后此连接会暂停，直到 Mac 被唤醒。"))
        }
    }

    // MARK: - Chrome (56 pt: back / product + host / 观看-控制 switch)

    private var hostTitle: String { deviceLink?.title ?? String(localized: "Remote Desktop") }

    private var controlSwitchModel: DesktopControlSwitch.Model {
        DesktopControlSwitch.model(
            deviceAllowed: allowsView && allowsControl,
            hostControlEnabled: socket.controlEnabled,
            accessibilityGranted: socket.info?.permissions.accessibility ?? false,
            selected: isSelected,
            foreground: scenePhase == .active,
            visible: socket.isVisible,
            streaming: streaming,
            hostState: socket.hostState,
            active: socket.controlActive
        )
    }

    // MARK: - Zone 2: Unified Nimvo-style Input Deck

    private func inputDeck(totalHeight: CGFloat, sideBySide: Bool) -> some View {
        let showTrackpad = !deckCollapsed && trackpadExpanded
        let showKeyboard = !deckCollapsed && keyboardDocked
        let trackpadHeight: CGFloat = {
            if showKeyboard { return 118 }
            if sideBySide { return 200 }
            return min(192, max(124, totalHeight * 0.23))
        }()
        let deckShape = UnevenRoundedRectangle(
            topLeadingRadius: sideBySide ? 0 : 22,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: 0,
            topTrailingRadius: sideBySide ? 0 : 22,
            style: .continuous
        )
        let deckFill = theme.isNight ? Color(hex: 0x171422) : palette.surface

        return VStack(spacing: 0) {
            if !sideBySide {
                HStack(spacing: 0) {
                    Spacer(minLength: 0)
                    Button {
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                            deckCollapsed.toggle()
                        }
                    } label: {
                        Capsule()
                            .fill(palette.inkTertiary.opacity(0.38))
                            .frame(width: 36, height: 4)
                            .frame(width: 120, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(deckCollapsed ? String(localized: "Expand input deck") : String(localized: "Collapse input deck")))
                    .accessibilityIdentifier("desktop.deckGrabber")
                    Spacer(minLength: 0)
                }
                .padding(.top, 2)
                .padding(.bottom, 4)
            }

            deckToolbar

            // Always mounted inside the deck so toggling keyboard or collapsing
            // the drawer never destroys a held drag lock (RV-008).
            let displayID = socket.selectedDisplay
            DesktopTrackpadView(
                displayID: displayID,
                enabled: acceptsInput && !hostBlocksInput,
                canEnableControl: canEnableControl,
                systemKeysAvailable: socket.capabilities?.systemKeys.isEmpty == false,
                locked: $trackpadLocked,
                fingerMode: $trackpadFingerMode,
                height: showTrackpad ? trackpadHeight : DesktopSessionMetrics.minimumTrackpadHeight,
                onOutput: handleTrackpadOutput,
                onRelease: { message in
                    guard displayID != nil, displayID == socket.selectedDisplay else { return }
                    socket.send(message)
                }
            )
            .padding(.horizontal, 10)
            .padding(.bottom, showKeyboard ? 8 : 6)
            .frame(height: showTrackpad ? (trackpadHeight + (showKeyboard ? 8 : 6)) : 0, alignment: .top)
            .clipped()
            .opacity(showTrackpad ? 1 : 0)
            .allowsHitTesting(showTrackpad)
            .accessibilityHidden(!showTrackpad)

            if showKeyboard {
                DesktopVirtualKeyboardView(
                    enabled: acceptsInput,
                    embeddedInDeck: true,
                    externalFunctionLayer: $keyboardFunctionLayer,
                    onInput: send,
                    onSwitchToPhoneKeyboard: { switchKeyboardMode(to: .phone) },
                    onHide: {
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
                            keyboardVisible = false
                            trackpadExpanded = true
                        }
                    }
                )
                .padding(.top, 2)
                .padding(.bottom, 4)
            }

            if sideBySide {
                Spacer(minLength: 0)
            }
        }
        .background(
            deckShape
                .fill(deckFill)
                .ignoresSafeArea(.container, edges: .bottom)
        )
        .overlay(alignment: .top) {
            deckShape
                .strokeBorder(palette.stroke.opacity(0.9), lineWidth: 0.8)
                .ignoresSafeArea(.container, edges: .bottom)
                .allowsHitTesting(false)
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: showTrackpad)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: showKeyboard)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("desktop.inputDeck")
    }

    private var deckToolbar: some View {
        let showDictation = (socket.capabilities?.dictation ?? false) && dictationButtonVisible
        return HStack(spacing: 4) {
            HStack(spacing: 8) {
                deckKeyboardControl
                deckIconButton(
                    systemImage: "globe",
                    label: String(localized: "输入法"),
                    active: keyboardVisible && keyboardMode == .phone && acceptsInput,
                    disabled: !canEnableControl && !acceptsInput,
                    id: "desktop.deck.globe"
                ) {
                    keyboardSwitcherPresented = false
                    if keyboardVisible && keyboardMode == .phone && acceptsInput {
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
                            keyboardVisible = false
                        }
                    } else {
                        switchKeyboardMode(to: .phone)
                    }
                }
            }
            Button {
                Task { await takeScreenshot() }
            } label: {
                Image(systemName: "viewfinder")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(canTakeScreenshot ? palette.onAccent : palette.inkTertiary)
                    .frame(width: 44, height: 34)
                    .background(
                        canTakeScreenshot ? palette.accent : theme.insetFill,
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(SePressable(scale: 0.94))
            .disabled(!canTakeScreenshot)
            .accessibilityLabel(String(localized: "截图"))
            .accessibilityIdentifier("desktop.toolbar.screenshot")

            Spacer(minLength: 4)

            Rectangle()
                .fill(palette.stroke)
                .frame(width: 1, height: 20)
                .padding(.horizontal, 2)

            deckSystemMenu

            if showDictation {
                deckIconButton(
                    systemImage: "mic",
                    label: String(localized: "听写"),
                    active: dictationVisible,
                    disabled: !acceptsInput || hostBlocksInput,
                    id: "desktop.toolbar.dictation"
                ) {
                    dictationVisible = true
                }
            }

            deckIconButton(
                systemImage: "rectangle.and.hand.point.up.left",
                label: String(localized: "触控板"),
                active: !deckCollapsed && trackpadExpanded,
                disabled: false,
                id: "desktop.deck.trackpadToggle"
            ) {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                    if deckCollapsed {
                        deckCollapsed = false
                        trackpadExpanded = true
                    } else {
                        trackpadExpanded.toggle()
                    }
                }
            }

            deckIconButton(
                systemImage: "ellipsis",
                label: String(localized: "更多"),
                active: false,
                disabled: false,
                id: "desktop.toolbar.more"
            ) {
                moreVisible = true
            }
        }
        .padding(.horizontal, 10)
        .frame(height: 48)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("desktop.toolbar")
    }

    private var deckKeyboardControl: some View {
        let keyboardActive = keyboardVisible && acceptsInput
        let title: String = {
            if keyboardActive, keyboardMode == .phone { return "IME" }
            return keyboardDocked ? (keyboardFunctionLayer ? "Fn" : "ABC") : "ABC"
        }()
        // Always keep a single stable Button identity (never swap Menu/Button
        // across keyboardActive transitions) and present a controlled popover so
        // system IME focus transitions cannot cancel or destroy the trigger.
        return Button {
            if keyboardActive {
                keyboardSwitcherPresented.toggle()
            } else {
                toggleKeyboard()
            }
        } label: {
            HStack(spacing: 4) {
                Text(title)
                    .font(SeNocturneType.font(13, weight: keyboardActive ? .semibold : .medium, mono: true))
                Image(systemName: "chevron.down")
                    .font(.system(size: 9.5, weight: keyboardActive ? .semibold : .medium))
                    .rotationEffect(.degrees(keyboardSwitcherPresented ? 180 : 0))
            }
            .foregroundStyle(
                keyboardActive
                    ? palette.accent
                    : (canEnableControl ? palette.ink : palette.inkTertiary)
            )
            .padding(.horizontal, 11)
            .frame(minWidth: 56, minHeight: 36, maxHeight: 36)
            .background(
                keyboardActive ? palette.accentSubtle : theme.insetFill.opacity(0.65),
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
            .frame(minWidth: 56, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(SePressable(scale: 0.94))
        .disabled(!keyboardActive && !canEnableControl)
        .accessibilityLabel(String(localized: "键盘"))
        .accessibilityIdentifier("desktop.toolbar.keyboard")
        .popover(isPresented: $keyboardSwitcherPresented, arrowEdge: .bottom) {
            keyboardSwitcherPopover
                .presentationCompactAdaptation(.popover)
        }
    }

    private var keyboardSwitcherPopover: some View {
        VStack(alignment: .leading, spacing: 2) {
            keyboardSwitcherRow(
                title: String(localized: "电脑键盘"),
                systemImage: (keyboardMode == .computer && !keyboardFunctionLayer) ? "checkmark" : "keyboard",
                selected: keyboardMode == .computer && !keyboardFunctionLayer,
                id: "computer"
            ) {
                keyboardSwitcherPresented = false
                keyboardFunctionLayer = false
                switchKeyboardMode(to: .computer)
            }
            keyboardSwitcherRow(
                title: String(localized: "Fn 功能与方向键"),
                systemImage: (keyboardMode == .computer && keyboardFunctionLayer) ? "checkmark" : "fn",
                selected: keyboardMode == .computer && keyboardFunctionLayer,
                id: "fn"
            ) {
                keyboardSwitcherPresented = false
                keyboardFunctionLayer = true
                switchKeyboardMode(to: .computer)
            }
            keyboardSwitcherRow(
                title: String(localized: "输入法"),
                systemImage: keyboardMode == .phone ? "checkmark" : "character.textbox",
                selected: keyboardMode == .phone,
                id: "phone"
            ) {
                keyboardSwitcherPresented = false
                switchKeyboardMode(to: .phone)
            }
            keyboardSwitcherRow(
                title: String(localized: "Switch Mac input source"),
                systemImage: "globe",
                selected: false,
                id: "inputSource"
            ) {
                keyboardSwitcherPresented = false
                var state = DesktopVirtualKeyboardState()
                for message in DesktopVirtualKeyboardCatalog.synthesizeInput(
                    for: DesktopVirtualKeyboardCatalog.inputSourceSwitch,
                    state: &state
                ) {
                    send(message)
                }
            }
            Divider()
                .overlay(theme.hairline)
                .padding(.vertical, 2)
            keyboardSwitcherRow(
                title: String(localized: "收起键盘"),
                systemImage: "keyboard.chevron.compact.down",
                selected: false,
                id: "hide"
            ) {
                keyboardSwitcherPresented = false
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
                    keyboardVisible = false
                    trackpadExpanded = true
                }
            }
        }
        .padding(.vertical, 6)
        .frame(minWidth: 230)
        .background(palette.card)
        .accessibilityIdentifier("desktop.keyboardSwitcherPopover")
    }

    private func keyboardSwitcherRow(
        title: String,
        systemImage: String,
        selected: Bool,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: systemImage)
                    .font(.system(size: 14, weight: selected ? .semibold : .medium))
                    .foregroundStyle(selected ? palette.accent : palette.inkSecondary)
                    .frame(width: 22)
                Text(title)
                    .font(SeNocturneType.font(14, weight: selected ? .semibold : .regular))
                    .foregroundStyle(selected ? palette.accent : palette.ink)
                Spacer(minLength: 8)
            }
            .padding(.horizontal, 14)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("desktop.keyboardSwitcher.\(id)")
    }

    private var deckSystemMenu: some View {
        let controlReady = acceptsInput && !hostBlocksInput
        return Menu {
            if allowsSystemKey(.spotlight) {
                Button { _ = socket.sendSystemKey(.spotlight) } label: {
                    Label(String(localized: "Spotlight"), systemImage: "magnifyingglass")
                }
                .disabled(!controlReady)
            }
            if allowsSystemKey(.allWindows) {
                Button { _ = socket.sendSystemKey(.allWindows) } label: {
                    Label(String(localized: "所有窗口"), systemImage: "square.grid.2x2")
                }
                .disabled(!controlReady)
            }
            if allowsSystemKey(.spaceLeft) {
                Button { _ = socket.sendSystemKey(.spaceLeft) } label: {
                    Label(String(localized: "左侧桌面空间"), systemImage: "arrow.left.square")
                }
                .disabled(!controlReady)
            }
            if allowsSystemKey(.spaceRight) {
                Button { _ = socket.sendSystemKey(.spaceRight) } label: {
                    Label(String(localized: "右侧桌面空间"), systemImage: "arrow.right.square")
                }
                .disabled(!controlReady)
            }
            Divider()
            ForEach(DesktopVirtualKeyboardCatalog.quickShortcuts.prefix(7)) { shortcut in
                Button {
                    var state = DesktopVirtualKeyboardState()
                    for message in DesktopVirtualKeyboardCatalog.synthesizeInput(
                        for: shortcut,
                        state: &state
                    ) {
                        send(message)
                    }
                } label: {
                    Text(shortcut.label)
                }
                .disabled(!controlReady)
            }
            if allowsSystemKey(.sleep) {
                Divider()
                Button(role: .destructive) {
                    sleepConfirmVisible = true
                } label: {
                    Label(String(localized: "睡眠"), systemImage: "moon.zzz")
                }
                .disabled(!controlReady)
            }
        } label: {
            Image(systemName: "command")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(controlReady ? palette.ink : palette.inkTertiary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .disabled(!controlReady)
        .accessibilityLabel(String(localized: "系统键"))
        .accessibilityIdentifier("desktop.toolbar.systemKeys")
    }

    private func deckIconButton(
        systemImage: String,
        label: String,
        active: Bool,
        disabled: Bool,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 17, weight: active ? .semibold : .medium))
                .foregroundStyle(
                    disabled ? palette.inkTertiary.opacity(0.5)
                        : (active ? palette.accent : palette.ink)
                )
                .frame(width: 38, height: 34)
                .background(
                    active ? palette.accentSubtle : Color.clear,
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(SePressable(scale: 0.94))
        .disabled(disabled)
        .accessibilityLabel(label)
        .accessibilityAddTraits(active ? [.isButton, .isSelected] : [.isButton])
        .accessibilityIdentifier(id)
    }

    // MARK: - Display menu

    private var displayMenu: some View {
        Menu {
            ForEach(socket.displays, id: \.id) { display in
                Button {
                    // Keeps the active control session: the host carries the controller.
                    trackpadLocked = false
                    trackpadScrollAccumulator.reset()
                    socket.selectDisplay(display.id)
                } label: {
                    if display.id == socket.selectedDisplay {
                        Label(display.name, systemImage: "checkmark")
                    } else { Text(display.name) }
                }
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "display.2")
                    .font(.system(size: 14, weight: .medium))
                Text(selectedDisplayName)
                    .font(SeNocturneType.font(13, mono: true))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 8)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(palette.inkTertiary)
            }
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(theme.insetFill, in: RoundedRectangle(cornerRadius: SeNocturneRadius.control, style: .continuous))
            .contentShape(Rectangle())
        }
        .accessibilityLabel(Text("Select display"))
        .accessibilityValue(selectedDisplayName)
        .accessibilityIdentifier("desktop.displayPicker")
    }

    private func retryRemoteControl() {
        Task { await session.retryRemoteControl() }
    }

    private var keyboardDocked: Bool { keyboardVisible && keyboardMode == .computer && acceptsInput }

    // MARK: - Toolbar

    private func toolbarLayout(width: CGFloat) -> DesktopSessionToolbar.Layout {
        DesktopSessionToolbar.layout(width: width, available: toolbarAvailable)
    }

    private func handleToolbar(_ item: DesktopSessionToolbar.Item) {
        switch item {
        case .sleep:
            // Destructive: ask first, the host refuses without consent anyway.
            sleepConfirmVisible = true
        case .spotlight:
            _ = socket.sendSystemKey(.spotlight)
        case .allWindows:
            _ = socket.sendSystemKey(.allWindows)
        case .systemKeys:
            // Toggles the shortcut bar; a second tap hides it.
            shortcutBarEnabled.toggle()
        case .screenshot:
            Task { await takeScreenshot() }
        case .dictation:
            dictationVisible = true
        case .keyboard:
            toggleKeyboard()
        case .display:
            moreVisible = true
        case .more:
            moreVisible = true
        }
    }

    private func toggleKeyboard() {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
            if keyboardVisible && acceptsInput {
                keyboardVisible = false
                trackpadExpanded = true
            } else {
                requestControl(true)
                if acceptsInput {
                    deckCollapsed = false
                    keyboardModeRaw = DesktopKeyboardMode.computer.rawValue
                    keyboardVisible = true
                    if horizontalSizeClass == .compact {
                        trackpadExpanded = false
                    }
                }
            }
        }
    }

    private func switchKeyboardMode(to mode: DesktopKeyboardMode) {
        guard let next = DesktopKeyboardBridgePolicy.switchMode(to: mode, armControl: {
            requestControl(true)
            return acceptsInput
        }) else { return }
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
            keyboardModeRaw = next.mode.rawValue
            if next.mode == .computer {
                deckCollapsed = false
                if horizontalSizeClass == .compact {
                    trackpadExpanded = false
                }
            }
            keyboardVisible = next.keyboardVisible
        }
    }

    // MARK: - More sheet

    private var moreSheet: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    DesktopMoreSectionTitle(String(localized: "更多"))
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(DesktopSessionToolbar.moreItems(for: toolbarLayout(width: 10_000),
                                                                 available: toolbarAvailable)) { item in
                            moreRow(item)
                        }
                    }
                    Divider().overlay(theme.hairline)
                    DesktopMoreSectionTitle(String(localized: "显示"))
                    if socket.displays.count >= 2 {
                        displayMenu
                    }
                    qualityMenuRows
                    Picker(String(localized: "画面"), selection: $canvasFill) {
                        ForEach(DesktopCanvasContentMode.allCases) { mode in
                            Text(mode.title).tag(mode == .fill)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityLabel(Text("Fit or fill"))
                    DesktopVirtualDisplayControls(
                        socket: socket,
                        viewportSize: UIScreen.main.bounds.size,
                        enabled: acceptsInput && !hostBlocksInput
                    )
                    Divider().overlay(theme.hairline)
                    DesktopMoreSectionTitle(String(localized: "声音"))
                    Toggle(isOn: Binding(
                        get: { audioEnabled || (socket.audioState?.enabled ?? false) },
                        set: { desired in
                            audioEnabled = desired
                            if !desired { Task { await audio.setEpoch(nil) } }
                            _ = socket.sendAudio(enabled: desired)
                        }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("播放 Mac 的系统声音")
                                .font(SeNocturneType.font(13))
                            Text(socket.capabilities?.audio == true
                                 ? String(localized: "只在当前连接为数据报链路时可用。")
                                 : String(localized: "此连接不支持音频。"))
                                .font(SeNocturneType.font(11))
                                .foregroundStyle(palette.inkTertiary)
                        }
                    }
                    .toggleStyle(.switch)
                    .disabled(socket.capabilities?.audio != true)
                    .accessibilityIdentifier("desktop.audioToggle")
                    Divider().overlay(theme.hairline)
                    DesktopMoreSectionTitle(String(localized: "剪贴板"))
                    moreAction(String(localized: "同步剪贴板到电脑"), systemImage: "arrow.up.doc.on.clipboard",
                               id: "pushClipboard") {
                        socket.sendClipboard(UIPasteboard.general.string ?? "")
                    }
                    .disabled(!canEnableControl && !socket.controlActive)
                    moreAction(String(localized: "拉取电脑剪贴板"), systemImage: "arrow.down.doc.on.clipboard",
                               id: "pullClipboard") {
                        socket.requestClipboard()
                    }
                    .disabled(!canEnableControl && !socket.controlActive)
                    Divider().overlay(theme.hairline)
                    DesktopMoreSectionTitle(String(localized: "控制"))
                    Toggle(isOn: $shortcutBarEnabled) {
                        Text("快捷键浮条").font(SeNocturneType.font(13))
                    }
                    .toggleStyle(.switch)
                    Toggle(isOn: $inertialScrollEnabled) {
                        Text("惯性滚动").font(SeNocturneType.font(13))
                    }
                    .toggleStyle(.switch)
                    Toggle(isOn: Binding(
                        get: { loupeSessionOverride ?? loupeEnabled },
                        set: { loupeSessionOverride = $0; loupeEnabled = $0 }
                    )) {
                        Text("指针放大镜").font(SeNocturneType.font(13))
                    }
                    .toggleStyle(.switch)
                    .accessibilityIdentifier("desktop.loupeToggle")
                    Picker(String(localized: "交互方式"), selection: $interactionMode) {
                        ForEach(DesktopInteractionMode.allCases) { mode in Text(mode.title).tag(mode) }
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: interactionMode) { _, _ in keyboardVisible = false }
                    Divider().overlay(theme.hairline)
                    DesktopMoreSectionTitle(String(localized: "会话"))
                    moreAction(String(localized: "手势帮助"), systemImage: "questionmark.circle", id: "help") {
                        helpVisible = true
                    }
                    moreAction(String(localized: "断开"), systemImage: "xmark.circle", id: "disconnect", role: .destructive) {
                        session.disconnectRemoteControl()
                        onBack()
                    }
                }
                .padding(20)
                .padding(.bottom, 24)
            }
            .background(theme.sheetSurface)
            .navigationTitle(Text("更多"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { moreVisible = false } label: {
                        Text("完成").frame(minWidth: 44, minHeight: 44)
                    }
                    .accessibilityIdentifier("desktop.more.done")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private var qualityMenuRows: some View {
        Picker(String(localized: "画质"), selection: $qualityPresetRaw) {
            ForEach(DesktopQualityPreset.allCases) { preset in
                Label(preset.title, systemImage: preset.systemImage).tag(preset.rawValue)
            }
        }
        .accessibilityLabel(Text("Quality"))
        .accessibilityIdentifier("desktop.qualityPicker")
    }

    @ViewBuilder private func moreRow(_ item: DesktopSessionToolbar.Item) -> some View {
        let enabled = toolbarAvailable(item)
        Button {
            moreVisible = false
            // Present on the next runloop so the sheet dismissal is not fighting
            // the fullscreen cover / alert it may trigger.
            Task { @MainActor in
                handleToolbar(item)
            }
        } label: {
            HStack {
                Image(systemName: item.systemImage)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(enabled ? palette.ink : palette.inkTertiary)
                    .frame(width: 24)
                Text(moreTitle(item))
                    .font(SeNocturneType.font(13))
                    .foregroundStyle(enabled ? palette.ink : palette.inkTertiary)
                Spacer()
                if item == .screenshot {
                    Circle().fill(palette.accent).frame(width: 6, height: 6)
                }
            }
            .frame(minHeight: SeSpace.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityIdentifier("desktop.more.\(item.rawValue)")
    }

    private func moreTitle(_ item: DesktopSessionToolbar.Item) -> String {
        switch item {
        case .sleep: String(localized: "睡眠")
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

    private func moreAction(_ title: String, systemImage: String, id: String,
                            role: ButtonRole? = nil, action: @escaping () -> Void) -> some View {
        Button(role: role, action: { moreVisible = false; Task { @MainActor in action() } }) {
            HStack {
                Image(systemName: systemImage)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .frame(width: 24)
                Text(title).font(SeNocturneType.font(13))
                Spacer()
            }
            .frame(minHeight: SeSpace.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("desktop.more.\(id)")
    }

    // MARK: - Dictation sheet

    private var dictationSheet: some View {
        NavigationStack {
            VStack(spacing: 18) {
                switch dictation.phase {
                case .idle, .requestingPermission, .listening:
                    DesktopDictationListeningView(controller: dictation, enabled: acceptsInput && !hostBlocksInput)
                case .reviewing:
                    ScrollView {
                        Text(dictation.transcript)
                            .font(SeNocturneType.font(15))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(14)
                            .background(theme.insetFill, in: RoundedRectangle(cornerRadius: SeNocturneRadius.control))
                    }
                    Button {
                        Task { await dictation.start() }
                    } label: {
                        Label("重新听写", systemImage: "arrow.counterclockwise")
                            .frame(minHeight: SeSpace.hitTarget)
                    }
                    .buttonStyle(.bordered)
                    Button {
                        _ = dictation.send { socket.sendDictation($0) }
                        dictationVisible = false
                    } label: {
                        Text("发送到 Mac")
                            .font(SeNocturneType.font(15, weight: .semibold))
                            .frame(maxWidth: .infinity, minHeight: 48)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!acceptsInput || hostBlocksInput)
                    .accessibilityIdentifier("desktop.dictation.send")
                case let .denied(microphone, speech):
                    ContentUnavailableView {
                        Label("无法使用听写", systemImage: "mic.slash")
                    } description: {
                        Text(!microphone
                             ? String(localized: "需要在系统设置中允许麦克风。")
                             : String(localized: "需要在系统设置中允许语音识别。"))
                    }
                case let .unavailable(message):
                    ContentUnavailableView {
                        Label("无法使用听写", systemImage: "waveform.slash")
                    } description: {
                        Text(message)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(20)
            .background(theme.sheetSurface)
            .navigationTitle(Text("听写"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        dictation.cancel()
                        dictationVisible = false
                    }
                    .frame(minWidth: 44, minHeight: 44)
                    .accessibilityIdentifier("desktop.dictation.cancel")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task {
            if dictation.phase == .idle { await dictation.start() }
        }
        .onDisappear { dictation.cancel() }
    }

    private var selectedDisplayName: String {
        socket.displays.first { $0.id == socket.selectedDisplay }?.name ?? String(localized: "Select display")
    }

    private var helpSheet: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    Text("Desktop gestures").font(SeNocturneType.font(24, weight: .semibold)).accessibilityAddTraits(.isHeader)
                    Text("Trackpad: drag anywhere to move the cursor. Direct touch: tap the target on screen.")
                    Text("Tap: left click. Double tap: double click. Two-finger tap or long press: right click.")
                    Text("Long press on the trackpad locks a drag (one haptic); a second finger then drags, lifting keeps the lock, a tap drops it.")
                    Text("Two fingers on the trackpad scroll. Three fingers left/right switch Spaces, three fingers up opens Mission Control.")
                    Text("Tap ⌘ ⌥ ⌃ ⇧ on the strip to latch them for the next key; tap again to unlatch. Esc / Tab / arrows are sent as paired presses, so no key or modifier is ever left held on the Mac.")
                    Text("Two-finger double tap on the feed: toggle 1x / 2.2x zoom. Pinch to zoom locally. Double tap on the feed toggles the pointer loupe.")
                    Text("Control must be allowed on the host and for this device. The toolbar only starts or stops this session’s control; it never changes host permissions.")
                    Text("Screenshots open a target picker: send to a terminal window, an agent session, the Mac clipboard or the system share sheet. Nothing is sent until you choose.")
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

    private func exitFullscreen() {
        fullscreenPresented = false
        // Explicit exit in this landscape orientation parks auto-fullscreen.
        fullscreenOptOut = isLandscape
        _ = fullscreenAutomation.evaluate(isLandscape: isLandscape, isFullscreen: false, userExitedFullscreen: fullscreenOptOut)
        trackpadLocked = false
    }

    private func evaluateFullscreenAutomation(isLandscape landscape: Bool) {
        guard isVisible, isSelected, allowsView, socket.state != .revoked else { return }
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
        trackpadLocked = false
        trackpadScrollAccumulator.reset()
        pointer.set(landing, for: display)
        socket.selectDisplay(display)
    }

    private func send(_ message: DesktopInputMessage) {
        guard acceptsInput else { return }
        socket.send(message)
    }

    private func handleTrackpadOutput(_ output: DesktopTrackpadSequencer.Output) {
        guard acceptsInput, let display = socket.selectedDisplay else { return }
        switch output {
        case .lockEngaged, .dragBegan:
            trackpadScrollAccumulator.reset()
            let point = pointer.pointer(for: display)
            send(.pointer(display: display, u: Double(point.x), v: Double(point.y)))
            send(.button(button: DesktopMouseButton.left.wire, down: true))
        case .lockReleased, .dragEnded:
            trackpadScrollAccumulator.reset()
            send(.button(button: DesktopMouseButton.left.wire, down: false))
        case .pointerDelta(let delta):
            let point = pointer.move(delta: delta, for: display)
            send(.pointer(display: display, u: Double(point.x), v: Double(point.y)))
        case .scroll(let delta):
            if let step = trackpadScrollAccumulator.ingest(delta) {
                send(.scroll(display: display, dx: Double(step.width), dy: Double(step.height)))
            }
        case .systemKey(let key):
            trackpadScrollAccumulator.reset()
            _ = socket.sendSystemKey(key)
        case .click:
            trackpadScrollAccumulator.reset()
            let point = pointer.pointer(for: display)
            send(.pointer(display: display, u: Double(point.x), v: Double(point.y)))
            send(.click(display: display, button: DesktopMouseButton.left.wire, count: 1))
        case .rightClick:
            trackpadScrollAccumulator.reset()
            let point = pointer.pointer(for: display)
            send(.pointer(display: display, u: Double(point.x), v: Double(point.y)))
            send(.click(display: display, button: DesktopMouseButton.right.wire, count: 1))
        }
    }

    private func requestControl(_ requested: Bool) {
        guard let accepted = controlSwitchModel.acceptedRequest(requested) else { return }
        if accepted {
            _ = socket.applyUserControlRequest(true, canEnableControl: canEnableControl)
        } else {
            relinquishControl()
        }
    }

    private func relinquishControl() {
        keyboardSwitcherPresented = false
        keyboardVisible = false
        trackpadLocked = false
        trackpadScrollAccumulator.reset()
        _ = socket.applyUserControlRequest(false, canEnableControl: canEnableControl)
    }

    private func suspendControlForTransientInterruption(reason: String) {
        keyboardSwitcherPresented = false
        trackpadLocked = false
        trackpadScrollAccumulator.reset()
        _ = socket.suspendControlForTransientInterruption(reason: reason)
    }

    private func controlPersistenceContext() -> DesktopControlPersistencePolicy.Context {
        DesktopControlPersistencePolicy.Context(
            canEnableControl: canEnableControl,
            controlActive: socket.controlActive,
            deviceAllowsControl: allowsView && allowsControl,
            hostControlEnabled: socket.controlEnabled,
            accessibilityGranted: socket.info?.permissions.accessibility ?? false,
            connectionState: socket.state,
            hostBlocksFrames: hostBlocksInput,
            issue: socket.issue
        )
    }

    private func reconcileControl(reason: String) {
        let action = socket.reconcileControlPersistence(controlPersistenceContext(), reason: reason)
        switch action {
        case .relinquishControl:
            keyboardSwitcherPresented = false
            keyboardVisible = false
            trackpadLocked = false
            trackpadScrollAccumulator.reset()
        case .suspendControl:
            keyboardSwitcherPresented = false
            trackpadLocked = false
            trackpadScrollAccumulator.reset()
        case .activateControl, .none:
            break
        }
    }

    private func updateIdleTimer() {
        let keepAwake = isSelected && (isVisible || fullscreenPresented) && scenePhase == .active
        UIApplication.shared.isIdleTimerDisabled = keepAwake ? true : previousIdleTimerDisabled
    }

    // MARK: - Screenshot → C3's target picker

    @MainActor private func takeScreenshot() async {
        guard canTakeScreenshot, let display = socket.selectedDisplay, !screenshotBusy else { return }
        screenshotBusy = true
        screenshotError = nil
        defer { screenshotBusy = false }
        do {
            let data = try await session.http.desktopScreenshot(display: display, format: "png", quality: 80)
            guard isVisible, allowsView, scenePhase == .active, socket.state != .revoked else { return }
            guard let image = UIImage(data: data) else {
                screenshotError = String(localized: "Could not share the screenshot. Check host screen recording permission and connection, then try again.")
                return
            }
            // Freeze the latest frame and hand it to C3's flow; the picker owns
            // every target decision (terminal / agent / clipboard / share).
            shotFlowImage = image
        } catch {
            screenshotError = String(localized: "Could not share the screenshot. Check host screen recording permission and connection, then try again.")
        }
    }

    private func cleanupScreenshot() {
        if let share { try? FileManager.default.removeItem(at: share.url) }
        share = nil
    }
}

// MARK: - Isolated high-frequency subviews (prevent 25–60Hz frame/telemetry rebuilds of inputDeck)

/// Top status chrome observing live telemetry (`desktopFPS`, `desktopBitrateKbps`,
/// `rttMs`, `pathStats`, `latestStats`, `frameSize`) and its own 250ms freshness clock.
private struct DesktopSessionChromeView: View {
    let session: WorkspaceSession
    let hostTitle: String
    let qualityPreset: DesktopQualityPreset
    let controlSwitchModel: DesktopControlSwitch.Model
    let updatesFreshness: Bool
    let onBack: () -> Void
    let onRequestControl: (Bool) -> Void
    let onRetry: () -> Void

    @Environment(\.sePalette) private var palette
    @State private var statsPopoverVisible = false
    @State private var freshnessWallTimeMs = UInt64(Date().timeIntervalSince1970 * 1000)

    private var socket: DesktopSocket { session.desktopSocket }
    private var streaming: Bool { socket.state == .streaming }

    var body: some View {
        let pathLabel = DesktopSessionCaption.pathLabel(for: socket.pathStats, nowMs: freshnessWallTimeMs)
        let rttMs = DesktopSessionCaption.rttMs(pathSample: socket.pathStats, transportRttMs: session.telemetry.rttMs)
        let fps = session.telemetry.desktopFPS
        let kbps = session.telemetry.desktopBitrateKbps
        let summaryParts: [String] = {
            var items: [String] = []
            if let pathLabel { items.append(pathLabel) }
            if streaming { items.append("\(fps)fps") }
            if let rttMs { items.append("\(rttMs)ms") }
            if streaming && kbps > 0 { items.append("\(kbps)k") }
            if items.isEmpty { items.append(qualityPreset.title) }
            return items
        }()
        HStack(spacing: 6) {
            Button(action: onBack) {
                Image(systemName: "chevron.backward")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(SePressable(scale: 0.94))
            .accessibilityLabel(String(localized: "My Macs"))
            .accessibilityIdentifier("desktop.backToMacs")
            .frame(width: 44)
            Button {
                statsPopoverVisible.toggle()
            } label: {
                VStack(spacing: 1) {
                    Text(hostTitle)
                        .font(SeNocturneType.font(14, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .accessibilityAddTraits(.isHeader)
                    HStack(spacing: 4) {
                        Circle()
                            .fill(streaming ? palette.live : palette.inkTertiary)
                            .frame(width: 5, height: 5)
                            .accessibilityHidden(true)
                        Text(summaryParts.joined(separator: " · "))
                            .font(SeNocturneType.font(10, mono: true))
                            .monospacedDigit()
                            .foregroundStyle(palette.inkTertiary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .accessibilityIdentifier("desktop.caption")
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(String(localized: "Desktop stream telemetry"))
            .accessibilityIdentifier("desktop.statsButton")
            .popover(isPresented: $statsPopoverVisible, arrowEdge: .top) {
                desktopStatsPopover(pathLabel: pathLabel, rttMs: rttMs)
                    .presentationCompactAdaptation(.popover)
            }
            DesktopControlSwitchView(model: controlSwitchModel, onRequest: onRequestControl, onRetry: onRetry)
        }
        .padding(.horizontal, 6)
        .frame(height: 48)
        .background(Color.black)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("desktop.chrome")
        .task(id: updatesFreshness) {
            guard updatesFreshness else { return }
            while !Task.isCancelled {
                freshnessWallTimeMs = UInt64(Date().timeIntervalSince1970 * 1000)
                do { try await Task.sleep(for: .milliseconds(250)) }
                catch { return }
            }
        }
    }

    private func desktopStatsPopover(pathLabel: String?, rttMs: Int?) -> some View {
        let stats = socket.latestStats
        let codecName = socket.activeCodec.displayName
        let resolution = socket.frameSize.width > 0 && socket.frameSize.height > 0
            ? "\(Int(socket.frameSize.width))×\(Int(socket.frameSize.height))"
            : "—"
        let bitrateText = session.telemetry.desktopBitrateKbps > 0
            ? "\(session.telemetry.desktopBitrateKbps) kbps (\(ConnectionTelemetry.formatByteRate(session.telemetry.desktopBytesPerSec)))"
            : "0 kbps"
        return VStack(alignment: .leading, spacing: 8) {
            desktopStatRow(String(localized: "链路"), "\(pathLabel ?? "—") · \(session.telemetry.transport.rawValue)")
            desktopStatRow(String(localized: "编码"), "\(codecName) · \(resolution)")
            desktopStatRow(String(localized: "帧率"), "\(session.telemetry.desktopFPS) fps")
            desktopStatRow(String(localized: "码率"), bitrateText)
            desktopStatRow(String(localized: "延迟"), rttMs.map { "\($0) ms · 抖动 \(Int(stats.jitterMs.rounded())) ms" } ?? "—")
            if let queueMs = stats.queueMs {
                desktopStatRow(String(localized: "队列延迟"), "\(queueMs) ms")
            }
            desktopStatRow(String(localized: "丢帧"), "\(stats.lostFrames)")
            desktopStatRow(String(localized: "画质"), qualityPreset.title)
        }
        .padding(14)
        .frame(minWidth: 230)
        .background(palette.card)
        .accessibilityIdentifier("desktop.statsPopover")
    }

    private func desktopStatRow(_ label: String, _ value: String) -> some View {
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

/// High-frequency video/cursor stage isolated from `DesktopFeatureView` so 25–60Hz
/// decoded frames, cursor datagrams, and cursor freshness ticks never invalidate `inputDeck`.
private struct DesktopCanvasStageView: View {
    let session: WorkspaceSession
    let allowsView: Bool
    let acceptsInput: Bool
    let interactionMode: DesktopInteractionMode
    let contentMode: DesktopCanvasContentMode
    let dragLocked: Bool
    let inertialScrollEnabled: Bool
    let loupeEnabled: Bool
    let screenshotError: String?
    let updatesFreshness: Bool
    let pointer: DesktopPointerController
    let onInput: (DesktopInputMessage) -> Void
    let onKeyboard: () -> Void
    let onLoupeToggle: () -> Void
    let onAutoSwitchDisplay: (String, CGPoint) -> Void
    let onRetry: () -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var canvasZoom: CGFloat = 1
    @State private var requestedZoom: CGFloat? = nil
    @State private var cursorFreshnessUptime = ProcessInfo.processInfo.systemUptime

    private var socket: DesktopSocket { session.desktopSocket }

    var body: some View {
        let sample = cursorSample
        ZStack {
            Color.black
            DesktopFeedSurface(
                frame: socket.frame,
                displayID: socket.selectedDisplay,
                cursorHidden: socket.cursorHidden,
                separateCursor: socket.capabilities?.separateCursor == true,
                cursorSample: sample,
                cursorSampledAt: sample?.acceptedAt,
                loupeEnabled: loupeEnabled,
                displays: socket.displays,
                mode: interactionMode,
                acceptsInput: acceptsInput,
                contentMode: contentMode,
                dragLocked: dragLocked,
                inertialScrolling: inertialScrollEnabled,
                zoom: requestedZoom,
                pointer: pointer,
                onInput: onInput,
                onKeyboard: onKeyboard,
                onLoupeToggle: onLoupeToggle,
                onZoomChanged: { zoom in
                    canvasZoom = zoom
                    requestedZoom = nil
                },
                onAutoSwitchDisplay: onAutoSwitchDisplay,
                onNeedsKeyframe: { if socket.isVisible { socket.requestKeyframe() } }
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .clipped()
        .overlay {
            if socket.frame == nil { emptyState }
            if socket.state == .reconnecting { reconnectingBadge }
            if let state = socket.hostState, state.blocksFrames {
                DesktopHostStateView(state: state, session: session, socket: socket)
            }
        }
        .overlay(alignment: .topTrailing) {
            if canvasZoom > 1.05 {
                Button {
                    requestedZoom = 1
                    canvasZoom = 1
                } label: {
                    HStack(spacing: 4) {
                        Text(String(format: "%.1f×", canvasZoom))
                            .font(SeNocturneType.font(11, weight: .semibold, mono: true))
                        Image(systemName: "arrow.counterclockwise")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(theme.sheetSurface.opacity(0.9), in: Capsule())
                    .overlay(Capsule().strokeBorder(palette.stroke, lineWidth: 1))
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, 8)
                .accessibilityLabel(String(localized: "重置画面缩放"))
                .accessibilityIdentifier("desktop.canvas.resetZoom")
                .transition(.opacity)
            }
        }
        .overlay(alignment: .bottom) {
            VStack(spacing: 6) {
                if let notice = socket.clipboardNotice {
                    Label(notice, systemImage: "doc.on.doc")
                        .font(SeNocturneType.font(11, mono: true))
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(theme.sheetSurface.opacity(0.94), in: Capsule())
                        .overlay(Capsule().strokeBorder(theme.insetStroke, lineWidth: 1))
                        .transition(.opacity)
                        .allowsHitTesting(false)
                }
                if let message = guidanceMessage {
                    guidance(text: message)
                        .padding(.horizontal, 12)
                }
            }
            .padding(.bottom, 8)
        }
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: socket.clipboardNotice)
        .task(id: updatesFreshness) {
            guard updatesFreshness else { return }
            while !Task.isCancelled {
                cursorFreshnessUptime = ProcessInfo.processInfo.systemUptime
                do { try await Task.sleep(for: .milliseconds(250)) }
                catch { return }
            }
        }
    }

    private var cursorSample: DesktopCursorTracker.Sample? {
        if let datagram = socket.cursorDatagram {
            return cursorFreshnessUptime - datagram.acceptedAt <= DesktopCursorTracker.staleAfter ? datagram : nil
        }
        guard let reliable = socket.cursorState, reliable.visible,
              let acceptedAt = socket.cursorStateUpdatedAt,
              cursorFreshnessUptime - acceptedAt <= DesktopCursorTracker.staleAfter else { return nil }
        return DesktopCursorTracker.Sample(
            epoch: UInt32(truncatingIfNeeded: reliable.epoch), seq: UInt32(truncatingIfNeeded: reliable.seq),
            u: reliable.u, v: reliable.v, visible: reliable.visible,
            shape: DesktopCursorShapeName.shape(fromWire: reliable.shape),
            acceptedAt: acceptedAt
        )
    }

    private var reconnectingBadge: some View {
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

    private var guidanceMessage: String? {
        if !allowsView { return String(localized: "Ask the host owner to grant this device screen viewing permission.") }
        if socket.state == .revoked { return String(localized: "Access was revoked. Pair this device again from the host.") }
        if let screenshotError { return screenshotError }
        if let issue = socket.issue { return issue.message }
        if let info = socket.info {
            if !info.supported { return String(localized: "This host does not support remote desktop.") }
            if !info.viewEnabled { return String(localized: "Enable remote desktop viewing in the host’s settings.") }
            if !info.permissions.screenRecording { return String(localized: "On the Mac, allow Screen Recording in System Settings → Privacy & Security, then retry.") }
        }
        return nil
    }

    private func guidance(text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "info.circle").accessibilityHidden(true)
            Text(text).font(SeNocturneType.font(12)).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if allowsView && socket.state != .connecting && socket.state != .revoked &&
                (socket.state != .streaming || socket.info?.permissions.accessibility == false) {
                Button("Retry", action: onRetry)
                    .frame(minWidth: 44, minHeight: 44)
                    .accessibilityLabel(Text("Reconnect remote desktop"))
            }
        }
        .foregroundStyle(palette.inkSecondary)
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(theme.insetFill, in: RoundedRectangle(cornerRadius: SeNocturneRadius.control))
        .accessibilityIdentifier("desktop.guidance")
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
    let controlModel: () -> DesktopControlSwitch.Model
    let onRequestControl: (Bool) -> Void
    let onRetry: () -> Void
    let onKeyboard: () -> Void
    let onSend: (DesktopInputMessage) -> Void
    let onExit: () -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var ballCenter: CGPoint?
    @State private var stripExpanded = false
    @State private var showShortcuts = true
    @State private var ballDragStart: CGPoint?

    private var socket: DesktopSocket { session.desktopSocket }
    private var acceptsInput: Bool { controlModel().isOn }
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
                    dragLocked: false,
                    inertialScrolling: inertialScrollEnabled,
                    onInput: onSend,
                    onKeyboard: onKeyboard,
                    onAutoSwitchDisplay: { display, _ in socket.selectDisplay(display) },
                    onNeedsKeyframe: { if socket.isVisible { socket.requestKeyframe() } }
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
                DesktopControlSwitchView(model: controlModel(), onRequest: onRequestControl, onRetry: onRetry)
                if socket.displays.count >= 2 {
                    displaySwitcher
                }
                Spacer(minLength: 0)
                if let notice = socket.clipboardNotice {
                    Label(notice, systemImage: "doc.on.doc")
                        .font(SeNocturneType.font(11, mono: true))
                        .lineLimit(1)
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
                    get: {
                        DesktopKeyboardBridgePolicy.fullscreenBridgeActive(
                            keyboardVisible: keyboardVisible,
                            mode: keyboardMode,
                            acceptsInput: acceptsInput
                        )
                    },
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
                onSwitchToComputerKeyboard: {
                    keyboardModeRaw = DesktopKeyboardMode.computer.rawValue
                    keyboardVisible = true
                }
            )
            .frame(width: 32, height: 32)
            .accessibilityHidden(!(keyboardVisible && keyboardMode == .phone))
        }

        if keyboardVisible && keyboardMode == .computer && acceptsInput {
            VStack {
                Spacer()
                DesktopVirtualKeyboardView(
                    enabled: acceptsInput,
                    onInput: onSend,
                    onSwitchToPhoneKeyboard: {
                        keyboardModeRaw = DesktopKeyboardMode.phone.rawValue
                        keyboardVisible = true
                    },
                    onHide: { keyboardVisible = false }
                )
            }
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }

    private var displaySwitcher: some View {
        Menu {
            ForEach(socket.displays, id: \.id) { display in
                Button(display.name) { socket.selectDisplay(display.id) }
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
                onKeyboard()
            }
            .disabled(!controlModel().canEnable)
            stripButton(icon: "computermouse", label: interactionMode.title, active: false, id: "mode") {
                interactionMode = interactionMode == .trackpad ? .direct : .trackpad
            }
            if socket.displays.count >= 2 {
                Menu {
                    ForEach(socket.displays, id: \.id) { display in
                        Button(display.name) { socket.selectDisplay(display.id) }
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
