import SwiftUI

/// One terminal surface for workspace and quick terminals.
///
/// The canvas is the only long-lived subtree; the chrome floats above it and
/// the panel is an overlay, so nothing here resizes or remounts the PTY.
/// `.files` and `.attach` leave through `onExternalAction` for the shell to
/// present; `.desktop`, `.agent` and `.more` are presented here.
struct TerminalWorkbenchScreen: View {
    @Bindable var session: WorkspaceSession
    @Bindable var model: TerminalWorkbenchModel
    var isActive = true
    var onBack: () -> Void
    var onExternalAction: (TerminalPanelAction) -> Void
    /// A tool screen asked for a full-screen file preview. The shell owns the
    /// cover, so the workbench hands the path out after the tool cover closes.
    var onOpenPreview: ((String) -> Void)? = nil
    /// True while a sidebar inspector owns the agent surface. The `.agent`
    /// action then selects the inspector's segment instead of presenting a
    /// sheet, so a terminal never runs two hook pollers.
    var hasAgentInspector = false
    var onShowAgentInspector: () -> Void = {}
    /// Opens the cross-project terminal switcher owned by the shell.
    var onOpenSwitcher: (() -> Void)? = nil
    /// Regular-width collapsible file/agent inspector toggle button.
    var showsInspectorToggle = false
    var isInspectorOpen = false
    var onToggleInspector: (() -> Void)? = nil
    /// Regular-width leading terminal rail toggle button (e.g. Duo inner portrait).
    var showsRailToggle = false
    var isRailVisible = false
    var onToggleRail: (() -> Void)? = nil
    /// When true, workbench chrome actions are hosted in SwiftUI's native
    /// `.toolbar` so iPhone Duo renders them in the trailing vertical bar.
    var usesSystemToolbar = false
    /// Live shells across projects for the persistent top strip, already
    /// projected by the shell from the shared hub index.
    var stripItems: [TerminalHubIndex.StripItem] = []
    var onSelectStripItem: (String) -> Void = { _ in }

    @Environment(AppSettings.self) private var settings
    @Environment(\.remoteDeviceLink) private var deviceLink
    @Environment(\.sePalette) private var palette
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var focusToken: UInt64 = 0
    @State private var blurToken: UInt64 = 0
    @State private var scrollToken: UInt64 = 0
    @State private var scrollCommand: TerminalScrollCommand = .bottom
    @State private var isScrolledBack = false
    @State private var textScale = TerminalTextScale.current
    @State private var keyboardHeight: CGFloat = 0
    @State private var controlModifier = TerminalControlModifier()
    @State private var shiftModifier = TerminalShiftModifier()
    /// Live IME composition text mirrored from the canvas' `setMarkedText`.
    @State private var markedText = ""
    @State private var computerKeyboardVisible = false
    @AppStorage("se.terminal.keyboardMode") private var terminalKeyboardModeRaw = DesktopKeyboardMode.phone.rawValue
    @State private var toolCover: ToolRoute?
    @State private var showsSnapshotReader = false

    private var allowsInput: Bool { deviceLink?.allows("terminal.input") ?? true }
    private var allowsAgentView: Bool { deviceLink?.allows("view") ?? true }
    private var terminalKeyboardMode: DesktopKeyboardMode {
        DesktopKeyboardMode(rawValue: terminalKeyboardModeRaw) ?? .phone
    }
    private var anyKeyboardVisible: Bool {
        TerminalKeyboard.isVisible(keyboardHeight) || computerKeyboardVisible
    }

    var body: some View {
        VStack(spacing: 0) {
            TerminalWorkbenchChrome(
                model: model,
                keyboardVisible: anyKeyboardVisible,
                allowsInput: allowsInput,
                isScrolledBack: isScrolledBack,
                canvas: canvas,
                onBack: {
                    computerKeyboardVisible = false
                    onBack()
                    Task { await model.back() }
                },
                onFocusKeyboard: {
                    guard allowsInput else { return }
                    if computerKeyboardVisible {
                        withAnimation(.easeOut(duration: 0.18)) {
                            computerKeyboardVisible = false
                        }
                    } else if terminalKeyboardMode == .computer {
                        blurToken &+= 1
                        withAnimation(.easeOut(duration: 0.18)) {
                            computerKeyboardVisible = true
                        }
                        triggerScroll(.bottom)
                    } else {
                        focusToken &+= 1
                    }
                },
                onScroll: triggerScroll,
                onDismissError: { model.clearError() },
                onReload: reloadActiveTerminal,
                onOpenSnapshotReader: model.canvasHost?.canvasTerminalID != nil ? { showsSnapshotReader = true } : nil,
                onToggleFit: toggleFit,
                onNudgeTextScale: nudgeTextScale,
                onSelectTab: { id in
                    let keepSystemKeyboard = TerminalKeyboard.isVisible(keyboardHeight)
                    Task {
                        await model.select(id)
                        if keepSystemKeyboard, allowsInput {
                            focusToken &+= 1
                        }
                    }
                },
                onSpawnTerminal: { Task { await spawnTerminal() } },
                onOpenSwitcher: onOpenSwitcher,
                showsInspectorToggle: showsInspectorToggle,
                isInspectorOpen: isInspectorOpen,
                onToggleInspector: onToggleInspector,
                usesSystemToolbar: usesSystemToolbar,
                stripItems: stripItems,
                onSelectStripItem: onSelectStripItem
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if computerKeyboardVisible && allowsInput && model.canvasHost != nil {
                DesktopVirtualKeyboardView(
                    enabled: allowsInput && model.canvasHost != nil,
                    onInput: handleVirtualKeyboardInput,
                    onSwitchToPhoneKeyboard: {
                        terminalKeyboardModeRaw = DesktopKeyboardMode.phone.rawValue
                        withAnimation(.easeOut(duration: 0.18)) {
                            computerKeyboardVisible = false
                        }
                        DispatchQueue.main.async {
                            if allowsInput { focusToken &+= 1 }
                        }
                    },
                    onHide: {
                        withAnimation(.easeOut(duration: 0.18)) {
                            computerKeyboardVisible = false
                        }
                    }
                )
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.terminalCanvas)
        .toolbar {
            if usesSystemToolbar {
                workbenchToolbar
            }
        }
        .duoCompressionBehavior(.prefersToolbarItems)
        .navigationBarTitleDisplayMode(.inline)
        .terminalKeyboardHeight($keyboardHeight)
        .onChange(of: keyboardHeight) { oldHeight, newHeight in
            model.noteKeyboardHeight(isActive ? newHeight : 0)
            // The keyboard rising leaves the cursor line below the keys; pull
            // the canvas to the bottom now, then again after the SwiftUI
            // keyboard animation and the PTY refit settle, so the prompt row
            // always ends up above the keyboard.
            if TerminalKeyboardFollowPolicy.shouldAutoFollow(previousHeight: oldHeight, newHeight: newHeight) {
                triggerScroll(.bottom)
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(120))
                    triggerScroll(.bottom)
                }
            }
        }
        .onAppear(perform: syncCapabilities)
        .onDisappear {
            model.noteKeyboardHeight(0)
        }
        .onChange(of: allowsInput) { _, _ in syncCapabilities() }
        .onChange(of: allowsAgentView) { _, _ in syncCapabilities() }
        .onChange(of: hasAgentInspector) { _, _ in syncCapabilities() }
        .onChange(of: isActive) { _, active in
            if !active {
                model.panelExpanded = false
                model.dismissSheet()
                model.noteKeyboardHeight(0)
                blurToken &+= 1
            } else {
                model.noteKeyboardHeight(keyboardHeight)
            }
            model.setActive(active)
        }
        .sheet(item: sheetRoute) { route in
            sheet(for: route.action)
        }
        .sheet(isPresented: $showsSnapshotReader) {
            if let terminalId = model.canvasHost?.canvasTerminalID {
                TerminalSnapshotReaderSheet(
                    session: session,
                    terminalId: terminalId,
                    title: model.panelPresentation.title
                )
            }
        }
        .fullScreenCover(item: $toolCover) { route in
            toolScreen(route)
                .background(palette.canvas.ignoresSafeArea())
        }
        .onReceive(ShortcutCenter.shortcuts) { shortcut in
            guard isActive else { return }
            switch shortcut {
            case .textScaleUp: nudgeTextScale(1)
            case .textScaleDown: nudgeTextScale(-1)
            case .textScaleReset: applyTextScale(TerminalTextScale.defaultValue)
            case .focusTerminal:
                if allowsInput { focusToken &+= 1 }
            default:
                break
            }
        }
    }

    // MARK: - Native System Toolbar (iPhone Duo vertical bar & Liquid Glass)

    @ToolbarContentBuilder
    private var workbenchToolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button {
                onBack()
                Task { await model.back() }
            } label: {
                Image(systemName: "chevron.left")
            }
            .accessibilityLabel(Text("Back"))
        }
        .duoVisibilityPriority(.high)

        if showsRailToggle, let onToggleRail {
            ToolbarItem(placement: .topBarLeading) {
                Button(action: onToggleRail) {
                    Image(systemName: "sidebar.leading")
                        .foregroundStyle(isRailVisible ? palette.accent : palette.inkSecondary)
                }
                .accessibilityLabel(isRailVisible ? Text("Hide sidebar") : Text("Show sidebar"))
                .accessibilityAddTraits(isRailVisible ? .isSelected : [])
            }
            .duoVisibilityPriority(.standard)
        }

        ToolbarItem(placement: .principal) {
            Button {
                onOpenSwitcher?()
            } label: {
                HStack(spacing: 5) {
                    Text(verbatim: model.panelPresentation.title)
                        .font(SeNocturneType.font(12.5, weight: .medium, mono: true))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    // The title is the switcher: without a chevron it reads as
                    // a label, and the custom pill's hint never renders here.
                    if onOpenSwitcher != nil {
                        SeIconView(icon: .chevronUpDown, size: 11, stroke: 1.6, color: palette.inkSecondary)
                    }
                    Text(verbatim: model.panelPresentation.counter)
                        .font(SeNocturneType.font(9, mono: true))
                        .foregroundStyle(palette.inkSecondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(palette.cardAlt, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
            }
            .buttonStyle(.plain)
            .disabled(onOpenSwitcher == nil)
            .accessibilityLabel(Text(verbatim: model.panelPresentation.title))
            .accessibilityHint(Text(verbatim: hubText("Switch terminal")))
        }
        .duoAxisBehavior(.horizontalOnly)

        if let onOpenSwitcher {
            ToolbarItem(placement: DuoToolbarPlacement.pinnedTrailing) {
                Button(action: onOpenSwitcher) {
                    Image(systemName: "rectangle.stack")
                }
                .accessibilityLabel(Text(verbatim: hubText("Switch terminal")))
            }
            .duoVisibilityPriority(.high)
            .duoAxisBehavior(.verticalPreferred)
        }

        if settings.showNetworkTelemetry {
            ToolbarItem(placement: .topBarTrailing) {
                ConnectionTelemetryBadge(telemetry: session.telemetry)
            }
            .duoVisibilityPriority(.high)
        }

        if horizontalSizeClass == .regular, model.canvasHost?.canvasTerminalID != nil {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showsSnapshotReader = true
                } label: {
                    Image(systemName: "doc.text.viewfinder")
                }
                .accessibilityLabel(Text("Read local snapshot"))
                .accessibilityIdentifier("terminal-snapshot-reader-toggle")
            }
            .duoVisibilityPriority(.low)
        }

        if showsInspectorToggle, let onToggleInspector {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: onToggleInspector) {
                    Image(systemName: "sidebar.trailing")
                        .foregroundStyle(isInspectorOpen ? palette.accent : palette.inkSecondary)
                }
                .accessibilityLabel(isInspectorOpen ? Text("Hide files panel") : Text("Show files panel"))
                .accessibilityAddTraits(isInspectorOpen ? .isSelected : [])
                .accessibilityIdentifier("terminal-inspector-toggle")
            }
            .duoVisibilityPriority(.high)
        } else if horizontalSizeClass == .regular {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    model.present(.files)
                } label: {
                    Image(systemName: "folder")
                }
                .accessibilityLabel(Text("Files"))
            }
            .duoVisibilityPriority(.standard)
        }

        if model.agentReady {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    model.present(.agent)
                } label: {
                    Image(
                        systemName: model.agentPermissionCount > 0
                            ? "bubble.left.and.exclamationmark.bubble.right"
                            : "bubble.left.and.bubble.right"
                    )
                    .foregroundStyle(model.agentPermissionCount > 0 ? palette.warning : palette.accent)
                }
                .accessibilityLabel(Text("Agent conversation"))
                .accessibilityValue(Text(model.agentPermissionCount > 0
                    ? "\(model.agentPermissionCount) pending"
                    : String(localized: "Idle")))
            }
            .duoVisibilityPriority(.high)
        }

        if horizontalSizeClass == .regular {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: reloadActiveTerminal) {
                    Image(systemName: "arrow.clockwise")
                }
                .accessibilityLabel(Text("Reload terminal"))
                .accessibilityIdentifier("terminal-reload")
            }
            .duoVisibilityPriority(.low)
        }

        ToolbarItem(placement: .topBarTrailing) {
            Button {
                model.panelExpanded.toggle()
            } label: {
                Image(systemName: "ellipsis.circle")
                    .foregroundStyle(model.panelExpanded ? palette.accent : palette.inkSecondary)
            }
            .accessibilityLabel(Text("Terminal menu"))
            .accessibilityAddTraits(model.panelExpanded ? .isSelected : [])
        }
        .duoVisibilityPriority(.standard)
    }

    // MARK: - Canvas

    @ViewBuilder
    private var canvas: some View {
        if let host = model.canvasHost, let id = host.canvasTerminalID {
            TerminalScreen(
                terminalId: id,
                hostCols: host.canvasCols,
                lockToHostCols: host.canvasLocksToHostCols,
                replayGrid: host.canvasReplayGrid,
                textScale: textScale,
                onSend: { text in
                    guard allowsInput else { return }
                    let shifted = shiftModifier.apply(to: text)
                    host.sendCanvasInput(controlModifier.apply(to: shifted))
                },
                onResize: { cols, rows in
                    host.canvasResized(cols: cols, rows: rows)
                },
                onReady: { owner, feed in
                    host.installCanvasFeed(feed, owner: owner)
                },
                onTeardown: { owner in
                    host.uninstallCanvasFeed(owner: owner)
                },
                onTextScaleChange: { scale, settled in
                    textScale = scale
                    if settled { TerminalTextScale.current = scale }
                },
                focusToken: focusToken,
                blurToken: blurToken,
                scrollToken: scrollToken,
                scrollCommand: scrollCommand,
                onScrolledBackChange: { scrolledBack in
                    isScrolledBack = scrolledBack
                },
                currentRTTMs: session.telemetry.rttMs,
                onDiscardPendingScrollInput: {
                    session.terminals.discardPendingWrites(for: id)
                },
                inputAccessory: allowsInput ? AnyView(accessoryBar) : nil,
                inputAccessoryHeight: TerminalKeyboardAccessoryBar.preferredHeight(markedText: markedText),
                onMarkedTextChanged: { markedText = $0 }
            )
            .id(id)
            .onChange(of: id) { _, _ in
                isScrolledBack = false
                markedText = ""
            }
            .transaction { $0.animation = nil }
        } else {
            emptyState
        }
    }

    private var accessoryBar: some View {
        TerminalKeyboardAccessoryBar(
            controlModifier: $controlModifier,
            shiftModifier: $shiftModifier,
            isEnabled: model.canvasHost != nil,
            markedText: markedText,
            isScrolledBack: isScrolledBack,
            onSend: { text in
                guard allowsInput, let host = model.canvasHost else { return }
                host.sendCanvasInput(text)
            },
            onPageScroll: { up in
                triggerScroll(up ? .pageUp : .pageDown)
            },
            onJumpToBottom: {
                triggerScroll(.bottom)
            },
            onSwitchToComputerKeyboard: {
                terminalKeyboardModeRaw = DesktopKeyboardMode.computer.rawValue
                blurToken &+= 1
                session.dismissTerminalKeyboard()
                withAnimation(.easeOut(duration: 0.18)) {
                    computerKeyboardVisible = true
                }
                triggerScroll(.bottom)
            },
            onAttach: {
                blurToken &+= 1
                model.present(.attach)
            },
            onHide: {
                blurToken &+= 1
                session.dismissTerminalKeyboard()
            }
        )
    }

    private func handleVirtualKeyboardInput(_ message: DesktopInputMessage) {
        guard allowsInput, let host = model.canvasHost else { return }
        switch TerminalVirtualKeyboardAdapter.action(for: message) {
        case .send(let seq):
            host.sendCanvasInput(seq)
        case .pasteClipboard:
            if let pasted = UIPasteboard.general.string, !pasted.isEmpty {
                host.sendCanvasInput(pasted)
            }
        case .none:
            break
        }
    }

    private func triggerScroll(_ command: TerminalScrollCommand) {
        scrollCommand = command
        scrollToken &+= 1
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            if model.showsAttaching {
                ProgressView()
                Text("Attaching to the host shell…")
                    .font(SeNocturneType.font(10, mono: true))
                    .foregroundStyle(palette.inkSecondary)
            } else {
                SeIconView(icon: .terminal, size: 22, stroke: 1.6, color: palette.inkTertiary)
                Text("No live terminal")
                    .font(SeNocturneType.headline)
                    .foregroundStyle(palette.ink)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.terminalCanvas)
    }

    // MARK: - Sheets

    private struct SheetRoute: Identifiable {
        let action: TerminalPanelAction
        var id: TerminalPanelAction { action }
    }

    private var sheetRoute: Binding<SheetRoute?> {
        Binding(
            get: { model.sheetAction.map(SheetRoute.init) },
            set: { route in
                if route == nil { model.dismissSheet() }
            }
        )
    }

    @ViewBuilder
    private func sheet(for action: TerminalPanelAction) -> some View {
        switch action {
        case .desktop:
            if let terminalID = model.activeID {
                DesktopQuickSheet(
                    hostName: model.agentName ?? String(localized: "Desktop"),
                    sender: desktopSender,
                    target: DesktopShotTargetResolver.terminalWorkbench(
                        terminalID: terminalID,
                        conversationShowing: model.agentReady,
                        conversationReady: model.agentReady
                    )
                )
            }
        case .agent:
            if let terminalID = model.activeID {
                AgentChatPanel(
                    session: session,
                    terminalID: terminalID,
                    hookStore: model.hookStore
                )
                .presentationDetents([.large])
                .presentationDragIndicator(.hidden)
                .presentationCornerRadius(SeNocturneRadius.sheet)
            }
        case .more:
            TerminalMoreSheet(
                presentation: model.panelPresentation,
                agentReady: model.agentReady,
                onNewTerminal: {
                    model.dismissSheet()
                    Task { await spawnTerminal() }
                },
                onScreenText: { openTool(.screenText) },
                onChanges: { openTool(.git) },
                onSearch: { openTool(.search) },
                onScheduledTasks: { openTool(.scheduledTasks) },
                onAgent: { model.present(.agent) },
                onReload: reloadActiveTerminal,
                onClose: {
                    Task {
                        let result = await model.closeActiveTerminal()
                        // A failed kill leaves the surface mounted so its error
                        // banner is visible; every other outcome leaves the
                        // workbench.
                        if result == .disconnectedView, model.request != nil { return }
                        onBack()
                    }
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.hidden)
            .presentationCornerRadius(SeNocturneRadius.sheet)
        case .files, .attach:
            EmptyView()
        }
    }

    private var desktopSender: DesktopShotSender {
        DesktopShotSender(
            http: session.http,
            chat: nil,
            terminals: nil,
            conversation: nil,
            writeTerminal: { text in
                model.canvasHost?.sendCanvasInput(text)
                model.dismissSheet()
            },
            draftAgentChat: { terminalID, text in
                session.offerAgentDraft(text, terminalID: terminalID)
                model.dismissSheet()
            }
        )
    }

    // MARK: - Tools

    private enum ToolRoute: String, Identifiable {
        case git
        case screenText
        case search
        case scheduledTasks

        var id: String { rawValue }
    }

    private func openTool(_ route: ToolRoute) {
        model.dismissSheet()
        // Let the sheet finish dismissing before the cover presents; stacking
        // both in one run loop drops the cover on iOS.
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(180))
            toolCover = route
        }
    }

    @ViewBuilder
    private func toolScreen(_ route: ToolRoute) -> some View {
        ZStack(alignment: .topTrailing) {
            switch route {
            case .git:
                GitFeatureView(session: session)
            case .screenText:
                ScreenFeatureView(session: session)
            case .search:
                SearchFeatureView(session: session, onOpenFile: {
                    let path = session.files.currentPreviewPath
                    toolCover = nil
                    if let path { onOpenPreview?(path) }
                })
            case .scheduledTasks:
                ScheduledTasksFeatureView(session: session)
            }

            Button {
                toolCover = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .frame(width: 32, height: 32)
                    .background(.ultraThinMaterial, in: Circle())
                    .overlay { Circle().strokeBorder(palette.stroke, lineWidth: 1) }
                    .frame(minWidth: SeSpace.hitTarget, minHeight: SeSpace.hitTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.trailing, 8)
            .padding(.top, 8)
            .accessibilityLabel(Text("Close"))
        }
        .background(palette.canvas.ignoresSafeArea())
    }

    // MARK: - Actions

    private func syncCapabilities() {
        model.allowsAgentView = allowsAgentView
        model.allowsAgentInput = allowsInput
        model.onExternalAction = onExternalAction
        model.onSelectInspectorAgent = hasAgentInspector ? onShowAgentInspector : nil
    }

    private func toggleFit() {
        guard !model.isStandalone else { return }
        let next: TerminalDisplayMode = session.terminals.displayMode == .phone ? .desktop : .phone
        Task { await session.terminals.setDisplayMode(next) }
    }

    private func spawnTerminal() async {
        await session.spawnTerminal()
        guard let terminalID = session.terminals.activeId else { return }
        let terminal = session.terminals.terminals.first(where: { $0.id == terminalID })
        await model.open(
            TerminalOpenRequest(
                attach: .workspace(terminalID: terminalID),
                title: terminal?.title ?? String(localized: "Terminal"),
                cwd: terminal?.cwd,
                projectID: terminal?.projectId ?? session.currentTerminalProjectID,
                projectName: session.currentTerminalProjectName
            )
        )
        focusToken &+= 1
    }

    /// Re-load the visible terminal: the model re-watches/re-attaches it and
    /// the focus token makes the canvas take input again after the remount.
    private func reloadActiveTerminal() {
        Task {
            await model.reloadActiveTerminal()
            if allowsInput { focusToken &+= 1 }
        }
    }

    private func nudgeTextScale(_ direction: Int) {
        if direction == 0 {
            applyTextScale(TerminalTextScale.defaultValue)
        } else {
            applyTextScale(TerminalTextScale.nudge(textScale, by: direction))
        }
    }

    private func applyTextScale(_ scale: CGFloat) {
        textScale = scale
        TerminalTextScale.current = scale
    }
}

// MARK: - More sheet

/// 新建终端 / 屏幕文本 / 更改 / 搜索 / 定时任务 / 对话, then a reload and a
/// destructive close. The close row states its consequence: a project shell now
/// really ends on the host, while a quick terminal keeps its shortcut.
private struct TerminalMoreSheet: View {
    let presentation: TerminalPanelPresentation
    let agentReady: Bool
    var onNewTerminal: () -> Void
    var onScreenText: () -> Void
    var onChanges: () -> Void
    var onSearch: () -> Void
    var onScheduledTasks: () -> Void
    var onAgent: () -> Void
    var onReload: () -> Void
    var onClose: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var mode
    @State private var confirmClose = false

    var body: some View {
        VStack(spacing: 12) {
            SeSheetHeader(
                title: presentation.title,
                subtitle: presentation.subtitle,
                onClose: { dismiss() }
            )

            SeGroupCard {
                SeRowItem(icon: .plus, title: String(localized: "New Terminal"), action: onNewTerminal) {
                    EmptyView()
                }
                SeRowItem(icon: .textview, title: String(localized: "Screen Text"), action: onScreenText) {
                    EmptyView()
                }
                SeRowItem(icon: .git, title: String(localized: "Changes"), action: onChanges) {
                    EmptyView()
                }
                SeRowItem(icon: .search, title: String(localized: "Search"), action: onSearch) {
                    EmptyView()
                }
                SeRowItem(icon: .clock, title: String(localized: "Scheduled Tasks"), action: onScheduledTasks) {
                    EmptyView()
                }
                SeRowItem(
                    icon: .chat,
                    title: String(localized: "Conversation"),
                    action: agentReady ? { dismiss(); onAgent() } : nil
                ) {
                    if !agentReady {
                        SeInfoTip(text: String(localized: "Start a supported agent in this terminal."))
                    }
                }
            }

            SeGroupCard {
                SeRowItem(
                    icon: .refresh,
                    title: String(localized: "Reload Terminal"),
                    action: {
                        dismiss()
                        onReload()
                    }
                ) {
                    EmptyView()
                }
                SeRowItem(
                    icon: .close,
                    title: presentation.close.actionTitle,
                    destructive: true,
                    action: { confirmClose = true }
                ) {
                    EmptyView()
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(mode.sheetSurface)
        .confirmationDialog(
            presentation.close.confirmTitle,
            isPresented: $confirmClose,
            titleVisibility: .visible
        ) {
            Button(presentation.close.actionTitle, role: presentation.close.isDestructive ? .destructive : nil) {
                dismiss()
                onClose()
            }
            Button(String(localized: "Cancel"), role: .cancel) {}
        } message: {
            Text(presentation.close.consequence)
        }
    }
}
