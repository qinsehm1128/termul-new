import SwiftUI

/// The terminal workbench chrome.
///
/// The terminal fills the surface; every affordance floats above it in the same
/// `ZStack`. The overlay panel, the scrim and the pill never participate in the
/// canvas layout, so presenting the panel cannot reflow the PTY (I2).
struct TerminalWorkbenchChrome<Canvas: View>: View {
    @Bindable var model: TerminalWorkbenchModel
    var keyboardVisible = false
    var allowsInput = true
    var isScrolledBack = false
    var canvas: Canvas
    var onBack: () -> Void
    var onFocusKeyboard: () -> Void
    var onScroll: (TerminalScrollCommand) -> Void = { _ in }
    var onDismissError: (() -> Void)? = nil
    /// Re-load the current terminal from scratch (fresh watch/attach).
    var onReload: (() -> Void)? = nil
    /// Opens the 120fps local snapshot log reader sheet.
    var onOpenSnapshotReader: (() -> Void)? = nil
    var onToggleFit: () -> Void
    var onNudgeTextScale: (Int) -> Void
    var onSelectTab: (String) -> Void
    var onSpawnTerminal: () -> Void
    /// Tapping the title opens the cross-project switcher.
    var onOpenSwitcher: (() -> Void)? = nil
    /// Regular-width collapsible file/agent inspector toggle button.
    var showsInspectorToggle = false
    var isInspectorOpen = false
    var onToggleInspector: (() -> Void)? = nil
    /// When hosted inside a native `NavigationStack` with `.toolbar`, the system
    /// navigation/vertical bar owns Back, Switcher, Files/Inspector, Agent and Menu
    /// actions, so the custom top pill and its 44pt top gutter are omitted.
    var usesSystemToolbar = false
    /// Live shells across every project, for the persistent top strip. Hidden
    /// when fewer than two are listed: a single shell has nothing to switch to.
    var stripItems: [TerminalHubIndex.StripItem] = []
    var onSelectStripItem: (String) -> Void = { _ in }

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var mode
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.duoVerticalEdge) private var duoVerticalEdge
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @AppStorage("se.terminal.dockCollapsed") private var dockCollapsed = false

    /// Fixed top gutter: the first terminal row clears the floating pill.
    static var topInset: CGFloat { 44 }

    private var presentation: TerminalPanelPresentation { model.panelPresentation }

    /// On compact phones, the right-edge vertical dock owns project/terminal
    /// switching, reclaiming 36pt (~2–3 rows) at the top of the terminal.
    private var showsStrip: Bool {
        horizontalSizeClass == .regular && !keyboardVisible && stripItems.count > 1
    }

    var body: some View {
        let topClearance: CGFloat = usesSystemToolbar ? 0 : Self.topInset
        ZStack(alignment: .top) {
            VStack(spacing: 0) {
                if topClearance > 0 {
                    Color.clear
                        .frame(height: topClearance)
                        .allowsHitTesting(false)
                }
                if showsStrip {
                    strip
                        .transition(.opacity)
                }
                canvas
            }

            if model.panelExpanded {
                scrim
                panel
                    .padding(.horizontal, 12)
                    .padding(.top, 8)
                    .transition(
                        usesSystemToolbar
                            ? .opacity.combined(with: .scale(scale: 0.97, anchor: .top))
                            : .move(edge: .top).combined(with: .opacity)
                    )
                    .zIndex(2)
            } else if !usesSystemToolbar {
                topRow
                    .padding(.horizontal, 12)
                    .padding(.top, 8)
                    .transition(.opacity)
                    .zIndex(1)
            }

            if let error = model.displayError {
                errorCapsule(error)
                    .padding(.top, chromeTopInset + 8)
                    .zIndex(3)
            }
        }
        .animation(SeNocturneMotion.resolved(SeNocturneMotion.quick, reduceMotion: reduceMotion),
                   value: showsStrip)
        .overlay {
            if !keyboardVisible, !model.panelExpanded {
                GeometryReader { proxy in
                    let divisions = proxy.duoDivisionFrames
                    let bottomPad = DuoFoldCreasePolicy.bottomClearance(
                        containerHeight: proxy.size.height,
                        divisionFrames: divisions
                    )
                    let trailingPad = DuoFoldCreasePolicy.trailingClearance(
                        containerWidth: proxy.size.width,
                        divisionFrames: divisions
                    )
                    let alignment = DuoFoldCreasePolicy.clusterAlignment(
                        verticalBarEdge: duoVerticalEdge,
                        divisionFrames: divisions,
                        containerSize: proxy.size
                    )
                    verticalFloatingDock(trailingPad: trailingPad, bottomPad: bottomPad, alignment: alignment)
                }
                .transition(.opacity.combined(with: .scale(scale: 0.92)))
            }
        }
        .animation(SeNocturneMotion.resolved(SeNocturneMotion.quick, reduceMotion: reduceMotion),
                   value: dockCollapsed)
        .animation(SeNocturneMotion.resolved(SeNocturneMotion.panel, reduceMotion: reduceMotion),
                   value: model.panelExpanded)
    }

    // MARK: - Collapsed chrome

    /// Where floating chrome (the error capsule) starts: the pill gutter when
    /// the custom pill is shown, plus the strip when it is on screen.
    private var chromeTopInset: CGFloat {
        (usesSystemToolbar ? 0 : Self.topInset) + (showsStrip ? Self.stripHeight : 0)
    }

    // MARK: - Terminal strip

    /// Fixed strip height so the canvas layout is stable while chips scroll.
    static var stripHeight: CGFloat { 36 }

    /// Every live shell across projects, one tap away. Chips print the project
    /// label once per run, so the strip stays compact with many shells. The
    /// horizontal gutter follows the Duo trailing clearance so the last chip
    /// never sits under a vertical bar or fold crease.
    private var strip: some View {
        GeometryReader { proxy in
            let trailingPad = DuoFoldCreasePolicy.trailingClearance(
                containerWidth: proxy.size.width,
                divisionFrames: proxy.duoDivisionFrames,
                basePadding: NocturneToolMetrics.gutter
            )
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(Array(stripItems.enumerated()), id: \.element.id) { offset, item in
                        stripChip(item, showsProject: TerminalHubIndex.stripShowsProjectLabel(at: offset, items: stripItems))
                    }
                }
                .padding(.leading, NocturneToolMetrics.gutter)
                .padding(.trailing, trailingPad)
                .frame(height: Self.stripHeight)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .frame(height: Self.stripHeight)
        .background(palette.terminalCanvas)
        .overlay(alignment: .bottom) {
            Rectangle().fill(mode.hairline).frame(height: 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(verbatim: hubText("Switch terminal")))
    }

    private func stripChip(_ item: TerminalHubIndex.StripItem, showsProject: Bool) -> some View {
        Button {
            guard !item.isActive else { return }
            onSelectStripItem(item.id)
        } label: {
            HStack(spacing: 5) {
                if showsProject, let project = item.projectLabel {
                    Text(verbatim: project)
                        .font(SeNocturneType.font(9, weight: .semibold, mono: true))
                        .foregroundStyle(palette.inkTertiary)
                        .lineLimit(1)
                }
                if item.agentSignal != .idle {
                    AgentSignalIndicator(signal: item.agentSignal, style: .compact)
                } else if item.hasAgent {
                    Circle()
                        .fill(palette.inkTertiary.opacity(0.55))
                        .frame(width: 5, height: 5)
                }
                Text(verbatim: item.title)
                    .font(SeNocturneType.font(11, weight: .medium, mono: true))
                    .foregroundStyle(item.isActive ? palette.ink : palette.inkSecondary)
                    .lineLimit(1)
                    .frame(maxWidth: 160)
            }
            .padding(.horizontal, 9)
            .frame(height: 26)
            .background(
                item.isActive
                    ? AnyShapeStyle(palette.card)
                    : AnyShapeStyle(Color.clear),
                in: Capsule(style: .continuous)
            )
            .overlay {
                if item.isActive {
                    Capsule(style: .continuous)
                        .strokeBorder(mode.insetStroke, lineWidth: 1)
                }
            }
            .frame(minHeight: SeSpace.hitTarget)
            .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: item.title))
        .accessibilityValue(Text(verbatim: item.projectLabel ?? ""))
        .accessibilityAddTraits(item.isActive ? .isSelected : [])
    }

    private var topRow: some View {
        HStack(alignment: .center, spacing: 8) {
            titlePill
            Spacer(minLength: 8)
            if model.agentReady {
                agentChip
            }
            if showsInspectorToggle, let onToggleInspector {
                inspectorToggleButton(action: onToggleInspector)
            }
        }
    }

    private func inspectorToggleButton(action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: "sidebar.trailing")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(isInspectorOpen ? palette.canvas : palette.ink)
                .frame(width: 36, height: 32)
                .background(
                    isInspectorOpen ? AnyShapeStyle(palette.ink) : AnyShapeStyle(.ultraThinMaterial),
                    in: Capsule(style: .continuous)
                )
                .background(
                    isInspectorOpen ? Color.clear : palette.card.opacity(0.55),
                    in: Capsule(style: .continuous)
                )
                .overlay {
                    Capsule(style: .continuous)
                        .strokeBorder(isInspectorOpen ? palette.ink : mode.insetStroke, lineWidth: 1)
                }
                .contentShape(Capsule(style: .continuous))
                .frame(minWidth: SeSpace.hitTarget, minHeight: SeSpace.hitTarget)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(isInspectorOpen
            ? Text("Hide files panel")
            : Text("Show files panel"))
        .accessibilityAddTraits(isInspectorOpen ? .isSelected : [])
        .accessibilityIdentifier("terminal-inspector-toggle")
    }

    private var titlePill: some View {
        HStack(spacing: 0) {
            Button(action: onBack) {
                Image(systemName: "chevron.left")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .frame(width: 34, height: 40)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Back"))

            Rectangle()
                .fill(mode.insetStroke)
                .frame(width: 1, height: 18)
                .padding(.horizontal, 2)

            Button {
                onOpenSwitcher?()
            } label: {
                HStack(spacing: 4) {
                    Text(verbatim: presentation.title)
                        .font(SeNocturneType.font(13, weight: .medium, mono: true))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .frame(maxWidth: 190, alignment: .leading)
                    if onOpenSwitcher != nil {
                        SeIconView(icon: .chevronUpDown, size: 12, stroke: 1.6, color: palette.inkSecondary)
                    }
                }
                .padding(.leading, 8)
                .frame(height: 40)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(onOpenSwitcher == nil)
            .accessibilityLabel(Text(verbatim: presentation.title))
            .accessibilityHint(Text(verbatim: hubText("Switch terminal")))

            Text(verbatim: presentation.counter)
                .font(SeNocturneType.font(9, mono: true))
                .foregroundStyle(palette.inkSecondary)
                .padding(.horizontal, 5)
                .frame(height: 18)
                .background(mode.insetFill, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                .padding(.leading, 6)

            Button {
                model.panelExpanded.toggle()
            } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 32, height: 40)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Terminal menu"))
            .accessibilityAddTraits(model.panelExpanded ? .isSelected : [])
        }
        .frame(height: 40)
        .background(.ultraThinMaterial, in: Capsule(style: .continuous))
        .background(palette.card.opacity(0.55), in: Capsule(style: .continuous))
        .overlay {
            Capsule(style: .continuous).strokeBorder(mode.insetStroke, lineWidth: 1)
        }
        .accessibilityElement(children: .contain)
    }

    private var agentChip: some View {
        Button {
            model.present(.agent)
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(palette.live)
                    .frame(width: 6, height: 6)
                Text(verbatim: model.agentName ?? String(localized: "Agent"))
                    .font(SeNocturneType.font(11, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                if model.agentPermissionCount > 0 {
                    Text(verbatim: "\(model.agentPermissionCount)")
                        .font(SeNocturneType.font(9, weight: .semibold, mono: true))
                        .foregroundStyle(palette.onAccent)
                        .frame(minWidth: 16, minHeight: 16)
                        .background(palette.warning, in: Circle())
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 32)
            .background(.ultraThinMaterial, in: Capsule(style: .continuous))
            .background(palette.card.opacity(0.55), in: Capsule(style: .continuous))
            .overlay {
                Capsule(style: .continuous).strokeBorder(mode.insetStroke, lineWidth: 1)
            }
            .contentShape(Capsule(style: .continuous))
            .frame(minWidth: SeSpace.hitTarget, minHeight: SeSpace.hitTarget)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Agent conversation"))
        .accessibilityValue(Text(model.agentPermissionCount > 0
            ? "\(model.agentPermissionCount) pending"
            : String(localized: "Idle")))
    }

    // MARK: - Overlay panel

    private var scrim: some View {
        Color.black.opacity(mode.isNight ? 0.45 : 0.18)
            .ignoresSafeArea()
            .contentShape(Rectangle())
            .onTapGesture { model.panelExpanded = false }
            .transition(.opacity)
            .accessibilityLabel(Text("Collapse panel"))
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { model.panelExpanded = false }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: 0) {
            panelHeader
            if presentation.showsTabs {
                tabRow
            }
            ptyRow
            if let agent = presentation.agent {
                agentRow(agent)
                    .padding(.top, 8)
            }
            actionRow
                .padding(.top, 8)
        }
        .padding(12)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .background(palette.card.opacity(0.86), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(mode.insetStroke, lineWidth: 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Terminal panel"))
    }

    private var panelHeader: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(verbatim: presentation.title)
                .font(SeNocturneType.font(17, weight: .semibold))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            if let subtitle = presentation.subtitle, !subtitle.isEmpty {
                Text(verbatim: subtitle)
                    .font(SeNocturneType.font(10, mono: true))
                    .foregroundStyle(palette.inkTertiary)
                    .lineLimit(1)
            }
            Spacer(minLength: 6)
            Button {
                model.panelExpanded = false
            } label: {
                Image(systemName: "chevron.up")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 30, height: 30)
                    .background(mode.insetFill, in: Circle())
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .frame(minWidth: SeSpace.hitTarget, minHeight: SeSpace.hitTarget)
            .accessibilityLabel(Text("Collapse panel"))
        }
        .padding(.bottom, 10)
    }

    private var tabRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 0) {
                ForEach(presentation.tabs) { tab in
                    let isSelected = tab.id == presentation.activeTabID
                    Button {
                        model.panelExpanded = false
                        onSelectTab(tab.id)
                    } label: {
                        HStack(spacing: 5) {
                            Text(verbatim: "\(tab.index + 1)")
                                .font(SeNocturneType.font(9, mono: true))
                                .foregroundStyle(palette.inkTertiary.opacity(0.7))
                            Text(verbatim: tab.title)
                                .font(SeNocturneType.font(12))
                                .lineLimit(1)
                        }
                        .foregroundStyle(isSelected ? palette.ink : palette.inkTertiary)
                        .padding(.horizontal, 10)
                        .frame(height: 34)
                        .overlay(alignment: .bottom) {
                            if isSelected {
                                Capsule()
                                    .fill(palette.accent)
                                    .frame(height: 2)
                                    .padding(.horizontal, 8)
                            }
                        }
                        .frame(minHeight: SeSpace.hitTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }

                Button(action: onSpawnTerminal) {
                    HStack(spacing: 4) {
                        Image(systemName: "plus")
                            .font(.system(size: 10, weight: .semibold))
                        Text("New")
                            .font(SeNocturneType.font(11, weight: .medium))
                    }
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 10)
                    .frame(height: 30)
                    .background(mode.insetFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .frame(minHeight: SeSpace.hitTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.leading, 6)
                .accessibilityLabel(Text("New terminal"))
            }
        }
        .overlay(alignment: .bottom) { Rectangle().fill(mode.hairline).frame(height: 1) }
    }

    private var ptyRow: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(presentation.pty.isReady ? palette.live : palette.warning)
                .frame(width: 6, height: 6)
            Text(verbatim: presentation.pty.status)
                .font(SeNocturneType.font(11, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
            Text(verbatim: presentation.pty.dimensions)
                .font(SeNocturneType.font(10, mono: true))
                .foregroundStyle(palette.inkTertiary)
            Spacer(minLength: 6)
            if presentation.pty.showsFit {
                panelChip("FIT", isActive: presentation.pty.fitActive, action: onToggleFit)
                    .accessibilityLabel(Text("Fit the terminal to the phone"))
                    .accessibilityValue(Text(presentation.pty.fitActive
                        ? String(localized: "Active")
                        : String(localized: "Idle")))
            }
            Menu {
                Button { onNudgeTextScale(1) } label: {
                    Label(String(localized: "Larger Text"), systemImage: "textformat.size.larger")
                }
                Button { onNudgeTextScale(-1) } label: {
                    Label(String(localized: "Smaller Text"), systemImage: "textformat.size.smaller")
                }
                Button { onNudgeTextScale(0) } label: {
                    Label(String(localized: "Reset Text Size"), systemImage: "arrow.counterclockwise")
                }
            } label: {
                Text(verbatim: presentation.pty.textScaleLabel)
                    .font(SeNocturneType.font(10, weight: .medium, mono: true))
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 8)
                    .frame(height: 28)
                    .background(mode.insetFill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .frame(minWidth: SeSpace.hitTarget, minHeight: SeSpace.hitTarget)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(Text("Text size"))
        }
        .padding(.top, 10)
    }

    private func panelChip(_ label: String, isActive: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(verbatim: label)
                .font(SeNocturneType.font(10, weight: .medium, mono: true))
                .foregroundStyle(isActive ? palette.canvas : palette.inkSecondary)
                .padding(.horizontal, 8)
                .frame(height: 28)
                .background(isActive ? palette.ink : mode.insetFill,
                            in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .frame(minWidth: SeSpace.hitTarget, minHeight: SeSpace.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func agentRow(_ agent: TerminalPanelPresentation.AgentRow) -> some View {
        Button {
            model.present(.agent)
        } label: {
            HStack(spacing: 8) {
                Circle().fill(agent.permissionCount > 0 ? palette.warning : palette.live)
                    .frame(width: 7, height: 7)
                Text(verbatim: agent.name)
                    .font(SeNocturneType.font(12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                Text(verbatim: agent.status)
                    .font(SeNocturneType.font(10, mono: true))
                    .foregroundStyle(agent.permissionCount > 0 ? palette.warning : palette.inkTertiary)
                Spacer(minLength: 4)
                Text("Chat")
                    .font(SeNocturneType.font(11, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
            }
            .padding(.horizontal, 10)
            .frame(height: 44)
            .background(mode.insetFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Agent conversation"))
        .accessibilityValue(Text(agent.permissionCount > 0
            ? "\(agent.permissionCount) pending"
            : agent.status))
    }

    private var actionRow: some View {
        HStack(spacing: 8) {
            actionTile(title: String(localized: "Files"), icon: .folder, label: "Files") {
                model.present(.files)
            }
            actionTile(title: String(localized: "More"), icon: .more, label: "More") {
                model.present(.more)
            }
        }
    }

    private func actionTile(
        title: String,
        icon: SeIcon,
        label: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                SeIconView(icon: icon, size: 17, stroke: 1.6, color: palette.inkSecondary)
                Text(verbatim: title)
                    .font(SeNocturneType.font(11, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
            }
            .frame(maxWidth: .infinity, minHeight: 58)
            .background(mode.insetFill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(mode.insetStroke, lineWidth: 1)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label))
    }

    // MARK: - Error & Floating cluster

    private func errorCapsule(_ error: String) -> some View {
        HStack(spacing: 6) {
            Text(error)
                .font(SeNocturneType.font(10.5, weight: .medium))
                .foregroundStyle(palette.ink)
                .lineLimit(2)

            if let onReload {
                Button(action: onReload) {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 28, height: 28)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Reload terminal"))
                .accessibilityIdentifier("terminal-reload-error")
            }

            if let onDismissError {
                Button(action: onDismissError) {
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 28, height: 28)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Dismiss"))
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .padding(.vertical, 4)
        .frame(minHeight: 34)
        .background(.ultraThinMaterial, in: Capsule())
        .overlay { Capsule().strokeBorder(palette.danger.opacity(0.5), lineWidth: 1) }
    }

    /// Scheme A: right-edge vertical collapsible floating dock.
    ///
    /// Keeps high-frequency actions in the thumb zone along the trailing edge
    /// without covering the bottom command prompt, and folds into a slim
    /// magnetic edge handle on tap or right-swipe.
    @ViewBuilder
    private func verticalFloatingDock(
        trailingPad: CGFloat,
        bottomPad: CGFloat,
        alignment: Alignment
    ) -> some View {
        VStack(alignment: .trailing, spacing: 8) {
            if isScrolledBack {
                Button {
                    onScroll(.bottom)
                } label: {
                    Image(systemName: "arrow.down.to.line")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 38, height: 38)
                        .background(.ultraThinMaterial, in: Circle())
                        .background(palette.card.opacity(0.6), in: Circle())
                        .overlay { Circle().strokeBorder(mode.insetStroke, lineWidth: 1) }
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, dockCollapsed ? 8 : 0)
                .accessibilityLabel(Text("Jump to bottom"))
                .accessibilityIdentifier("terminal-jump-bottom")
            }

            if dockCollapsed {
                collapsedEdgeHandle
            } else {
                verticalDockCapsule
            }
        }
        .padding(.trailing, dockCollapsed ? max(0, trailingPad - 12) : max(8, trailingPad - 4))
        .padding(.bottom, max(12, bottomPad))
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment)
    }

    private var verticalDockCapsule: some View {
        VStack(spacing: 2) {
            if allowsInput {
                dockActionButton(
                    systemImage: "keyboard",
                    accessibilityLabel: String(localized: "Keyboard"),
                    identifier: "terminal-open-keyboard",
                    highlighted: true,
                    action: onFocusKeyboard
                )
            }

            if let onOpenSwitcher {
                dockActionButton(
                    systemImage: "square.stack",
                    accessibilityLabel: hubText("Switch terminal"),
                    identifier: "terminal-open-switcher",
                    action: onOpenSwitcher
                )
            }

            if let onReload {
                dockActionButton(
                    systemImage: "arrow.clockwise",
                    accessibilityLabel: String(localized: "Reload terminal"),
                    identifier: "terminal-reload",
                    action: onReload
                )
            }

            verticalDockDivider

            if let onOpenSnapshotReader {
                dockActionButton(
                    systemImage: "doc.text.viewfinder",
                    accessibilityLabel: String(localized: "Read local snapshot"),
                    identifier: "terminal-snapshot-reader-toggle",
                    action: onOpenSnapshotReader
                )
            }

            if allowsInput {
                dockActionButton(
                    systemImage: "plus",
                    accessibilityLabel: String(localized: "Attach"),
                    identifier: "terminal-attach",
                    action: { model.present(.attach) }
                )
            }

            dockActionButton(
                systemImage: "ellipsis",
                accessibilityLabel: String(localized: "Terminal menu"),
                identifier: "terminal-dock-more",
                action: { model.present(.more) }
            )

            verticalDockDivider

            dockActionButton(
                systemImage: "chevron.right",
                accessibilityLabel: String(localized: "Collapse quick dock"),
                identifier: "terminal-dock-collapse",
                subtle: true
            ) {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                dockCollapsed = true
            }
        }
        .padding(.vertical, 5)
        .padding(.horizontal, 3)
        .frame(width: 44)
        .background(.ultraThinMaterial, in: Capsule(style: .continuous))
        .background(palette.card.opacity(0.62), in: Capsule(style: .continuous))
        .overlay {
            Capsule(style: .continuous).strokeBorder(mode.insetStroke, lineWidth: 1)
        }
        .gesture(
            DragGesture(minimumDistance: 16)
                .onEnded { value in
                    if value.translation.width > 24, abs(value.translation.height) < 60 {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        dockCollapsed = true
                    }
                }
        )
        .transition(.move(edge: .trailing).combined(with: .opacity))
    }

    private var collapsedEdgeHandle: some View {
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: 12,
            bottomLeadingRadius: 12,
            bottomTrailingRadius: 0,
            topTrailingRadius: 0,
            style: .continuous
        )
        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            dockCollapsed = false
        } label: {
            Image(systemName: "chevron.left")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 22, height: 54)
                .background(.ultraThinMaterial, in: shape)
                .background(palette.card.opacity(0.65), in: shape)
                .overlay {
                    shape.strokeBorder(mode.insetStroke, lineWidth: 1)
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .gesture(
            DragGesture(minimumDistance: 12)
                .onEnded { value in
                    if value.translation.width < -16 {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        dockCollapsed = false
                    }
                }
        )
        .accessibilityLabel(Text("Expand quick dock"))
        .accessibilityIdentifier("terminal-dock-expand")
        .transition(.move(edge: .trailing).combined(with: .opacity))
    }

    private func dockActionButton(
        systemImage: String,
        accessibilityLabel: String,
        identifier: String,
        highlighted: Bool = false,
        subtle: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: subtle ? 12 : 15, weight: subtle ? .semibold : .medium))
                .foregroundStyle(
                    highlighted ? palette.accent : (subtle ? palette.inkSecondary : palette.ink)
                )
                .frame(width: 38, height: 38)
                .background(
                    highlighted ? palette.accentSubtle : Color.clear,
                    in: Circle()
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: accessibilityLabel))
        .accessibilityIdentifier(identifier)
    }

    private var verticalDockDivider: some View {
        Rectangle()
            .fill(mode.insetStroke)
            .frame(width: 18, height: 1)
            .padding(.vertical, 2)
    }
}
