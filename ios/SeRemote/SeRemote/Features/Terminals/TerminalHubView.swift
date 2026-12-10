import SwiftUI

/// Callbacks the hub list forwards. The screen that owns host access decides
/// what each one does; the list itself never talks to the host.
struct TerminalHubActions {
    var openShell: (TerminalHubIndex.Shell) -> Void
    var openQuick: (TerminalHubIndex.Quick) -> Void
    var newTerminal: () -> Void
    var newTerminalInProject: (String) -> Void
    var renameQuick: (String) -> Void
    var closeQuick: (String) -> Void
    var deleteQuick: (String) -> Void
    var closeShell: (TerminalHubIndex.Shell) -> Void
    var openPort: (HostListeningPort) -> Void = { _ in }
    var refresh: () async -> Void
}

/// Terminal hub list: top `Projects | Quick terminals` segment + slim filter
/// strip, high-contrast layered Nocturne cards (single-terminal projects merged
/// into one card, multi-terminal projects grouped inside one card boundary),
/// and a single slim bottom bar for search + primary `+`.
struct TerminalHubView<Header: View>: View {
    let index: TerminalHubIndex
    @Binding var query: TerminalHubIndex.Query
    var selectedTerminalID: String?
    var isLoading = false
    var notice: String?
    var errorMessage: String?
    var onDismissNotice: (() -> Void)?
    var onDismissError: (() -> Void)?
    let actions: TerminalHubActions
    @ViewBuilder var header: Header

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var mode
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private struct PresentedPorts: Identifiable {
        let id = UUID()
        let title: String
        let ports: [HostListeningPort]
    }

    @State private var expandedQuick: Set<String> = []
    @State private var collapsedGroups: Set<String> = []
    @State private var presentedPorts: PresentedPorts?
    @FocusState private var searchFocused: Bool

    private static var gutter: CGFloat { 16 }

    var body: some View {
        List {
            header
                .hubRow()

            segmentBar
                .hubRow(top: 10)

            filterStrip
                .hubRow(top: 8)

            if let notice {
                NocturneNotice(message: notice, isError: false, onDismiss: onDismissNotice)
                    .hubRow(top: 10)
            }
            if let errorMessage {
                NocturneNotice(message: errorMessage, isError: true, onDismiss: onDismissError)
                    .hubRow(top: 10)
            }

            if index.isEmpty(in: query.segment) {
                emptyState.hubRow(top: 24)
            } else {
                switch query.segment {
                case .projects:
                    projectsContent
                case .quick:
                    quickContent
                }
            }

            Color.clear.frame(height: 16).hubRow()
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .environment(\.defaultMinListRowHeight, 0)
        .refreshable { await actions.refresh() }
        .background(SeVelvetBackdrop())
        .safeAreaInset(edge: .bottom, spacing: 0) { controls }
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: expandedQuick)
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: collapsedGroups)
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: query.segment)
        .sheet(item: $presentedPorts) { sheet in
            listeningPortsSheet(sheet)
        }
    }

    // MARK: - Top Segment & Slim Filter Strip

    private var segmentBar: some View {
        let selection = Binding<String>(
            get: { query.segment.id },
            set: { raw in
                guard let next = TerminalHubIndex.Segment(rawValue: raw), next != query.segment else { return }
                query.segment = next
                if next == .projects, query.status == .idle {
                    query.status = .all
                }
            }
        )
        let segments: [SeSegment] = [
            SeSegment(
                TerminalHubIndex.Segment.projects.id,
                TerminalHubIndex.Segment.projects.title,
                count: index.projectRunningCount
            ),
            SeSegment(
                TerminalHubIndex.Segment.quick.id,
                TerminalHubIndex.Segment.quick.title,
                count: index.quickRunningCount
            ),
        ]
        return SeSegmented(
            segments: segments,
            selection: selection,
            wide: true,
            identifier: "terminalHub.segment"
        )
    }

    private var activeFilters: [TerminalHubIndex.StatusFilter] {
        let needsCount = index.count(.needsYou, in: query.segment)
        let showNeedsYou = needsCount > 0 || query.status == .needsYou
        switch query.segment {
        case .projects:
            return showNeedsYou ? [.all, .needsYou, .agent] : [.all, .agent]
        case .quick:
            var filters: [TerminalHubIndex.StatusFilter] = [.all]
            if showNeedsYou {
                filters.append(.needsYou)
            }
            filters.append(contentsOf: [.running, .idle])
            if index.count(.agent, in: .quick) > 0 || query.status == .agent {
                filters.append(.agent)
            }
            return filters
        }
    }

    private var filterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(activeFilters) { filter in
                    statusChip(filter)
                }
                if query.segment == .projects, !index.groupOptions.isEmpty {
                    groupMenu
                }
            }
            .padding(.vertical, 2)
        }
        .scrollClipDisabled()
    }

    // MARK: - Projects Tab Content

    @ViewBuilder
    private var projectsContent: some View {
        if !index.projectHits.isEmpty {
            sectionLabel(hubText("Projects"), count: index.projectHits.count)
            ForEach(index.projectHits) { hit in
                projectHitCard(hit).hubRow(top: 8)
            }
        }
        ForEach(index.groups) { group in
            if index.showsGroupHeaders {
                groupHeader(group).hubRow(top: 14)
            }
            if !collapsedGroups.contains(group.id) {
                ForEach(group.projects) { project in
                    if project.shells.count == 1, let shell = project.shells.first {
                        singleTerminalProjectCard(project, shell: shell)
                            .hubRow(top: 8)
                    } else {
                        multiTerminalProjectCard(project)
                            .hubRow(top: 8)
                    }
                }
            }
        }
    }

    // MARK: - Quick Terminals Tab Content

    @ViewBuilder
    private var quickContent: some View {
        ForEach(index.quick) { quick in
            quickCard(quick)
                .hubRow(top: 10)
        }
    }

    // MARK: - Section Headers

    private func sectionLabel(_ title: String, count: Int) -> some View {
        HStack(spacing: 6) {
            Text(verbatim: title)
                .font(SeNocturneType.font(12, weight: .semibold))
                .foregroundStyle(palette.inkSecondary)
            Text(verbatim: "\(count)")
                .font(SeNocturneType.font(11, mono: true))
                .foregroundStyle(palette.inkTertiary)
            Spacer(minLength: 0)
        }
        .padding(.top, 12)
        .padding(.bottom, 2)
        .accessibilityAddTraits(.isHeader)
        .hubRow()
    }

    private func groupHeader(_ group: TerminalHubIndex.GroupSection) -> some View {
        let collapsed = collapsedGroups.contains(group.id)
        return Button {
            if collapsed { collapsedGroups.remove(group.id) } else { collapsedGroups.insert(group.id) }
        } label: {
            HStack(spacing: 6) {
                Text(verbatim: group.name)
                    .font(SeNocturneType.font(12, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                Text(verbatim: "\(group.count)")
                    .font(SeNocturneType.font(11, mono: true))
                    .foregroundStyle(palette.inkTertiary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(mode.insetFill, in: Capsule(style: .continuous))
                Spacer(minLength: 0)
                SeIconView(icon: .chevronDown, size: 11, stroke: 1.6, color: palette.inkTertiary)
                    .rotationEffect(.degrees(collapsed ? -90 : 0))
            }
            .padding(.horizontal, 4)
            .frame(minHeight: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(SePressable())
        .accessibilityLabel(Text(verbatim: group.name))
        .accessibilityValue(Text(collapsed ? hubText("Collapsed") : hubText("Expanded")))
        .accessibilityAddTraits(.isHeader)
    }

    // MARK: - Single-Terminal Merged Project Card

    private func singleTerminalProjectCard(
        _ project: TerminalHubIndex.ProjectSection,
        shell: TerminalHubIndex.Shell
    ) -> some View {
        let selected = shell.id == selectedTerminalID
        let command = distinctCommand(for: shell, projectName: project.name)
        let path = TerminalHubIndex.displayPath(shell.cwd)
        let ports = project.listeningPorts.isEmpty ? shell.listeningPorts : project.listeningPorts

        return HStack(alignment: .center, spacing: 8) {
            Button {
                actions.openShell(shell)
            } label: {
                HStack(alignment: .center, spacing: 12) {
                    AgentSignalIndicator(signal: shell.agentSignal, style: .orb)

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(verbatim: project.name)
                                .font(SeNocturneType.font(15.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                                .layoutPriority(2)
                            if let branch = shell.branch {
                                branchBadge(branch)
                                    .layoutPriority(0)
                            }
                            signalBadge(for: shell)
                                .fixedSize()
                        }

                        if command != nil || path != nil {
                            HStack(spacing: 5) {
                                if let command {
                                    Text(verbatim: command)
                                        .font(SeNocturneType.font(12.5, weight: .medium))
                                        .foregroundStyle(palette.inkSecondary)
                                        .lineLimit(1)
                                        .layoutPriority(1)
                                }
                                if command != nil && path != nil {
                                    Text(verbatim: "·")
                                        .font(SeNocturneType.font(11.5))
                                        .foregroundStyle(palette.inkTertiary)
                                        .fixedSize()
                                }
                                if let path {
                                    Text(verbatim: path)
                                        .font(SeNocturneType.font(11.5, mono: true))
                                        .foregroundStyle(palette.inkTertiary)
                                        .lineLimit(1)
                                        .truncationMode(.head)
                                        .layoutPriority(0)
                                }
                            }
                        }
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(SePressable())
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(selected ? .isSelected : [])

            if !ports.isEmpty {
                compactPortBadge(ports, title: project.name)
            }

            if index.canCreate, let projectID = project.projectID {
                cardPlusButton(projectName: project.name) {
                    actions.newTerminalInProject(projectID)
                }
            } else {
                SeIconView(icon: .chevron, size: 11, stroke: 1.6, color: palette.inkTertiary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(minHeight: 62)
        .hubCardSurface(selected: selected, palette: palette, mode: mode)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                actions.closeShell(shell)
            } label: {
                Text(verbatim: hubText("Close"))
            }
        }
        .contextMenu {
            Button(role: .destructive) {
                actions.closeShell(shell)
            } label: {
                Text(verbatim: hubText("Close shell"))
            }
        }
    }

    // MARK: - Multi-Terminal Grouped Project Card

    private func multiTerminalProjectCard(_ project: TerminalHubIndex.ProjectSection) -> some View {
        let hasSelected = project.shells.contains { $0.id == selectedTerminalID }
        let sharedBranch = uniformBranch(in: project.shells)

        return VStack(spacing: 0) {
            HStack(alignment: .center, spacing: 8) {
                SeIconView(icon: .folder, size: 14, stroke: 1.6, color: palette.accent)
                Text(verbatim: project.name)
                    .font(SeNocturneType.font(15, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .layoutPriority(2)
                Text(verbatim: "\(project.shells.count)")
                    .font(SeNocturneType.font(11, weight: .semibold, mono: true))
                    .foregroundStyle(palette.live)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(palette.liveSubtle, in: Capsule(style: .continuous))
                    .fixedSize()
                if let sharedBranch {
                    branchBadge(sharedBranch)
                        .layoutPriority(0)
                }
                Spacer(minLength: 4)
                if !project.listeningPorts.isEmpty {
                    compactPortBadge(project.listeningPorts, title: project.name)
                }
                if index.canCreate, let projectID = project.projectID {
                    cardPlusButton(projectName: project.name) {
                        actions.newTerminalInProject(projectID)
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 11)
            .padding(.bottom, 9)

            ForEach(project.shells) { shell in
                Rectangle()
                    .fill(mode.hairline)
                    .frame(height: 1)
                    .padding(.horizontal, 14)
                nestedShellRow(
                    shell,
                    showBranch: sharedBranch == nil,
                    inQuick: false
                )
            }
        }
        .hubCardSurface(selected: hasSelected, palette: palette, mode: mode)
    }

    private func nestedShellRow(
        _ shell: TerminalHubIndex.Shell,
        showBranch: Bool,
        inQuick: Bool
    ) -> some View {
        let selected = shell.id == selectedTerminalID
        let meta = shellMeta(shell, inQuick: inQuick)

        return Button {
            actions.openShell(shell)
        } label: {
            HStack(alignment: .center, spacing: 10) {
                AgentSignalIndicator(signal: shell.agentSignal, style: .compact)

                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: shell.title)
                        .font(SeNocturneType.font(14, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    if let meta {
                        Text(verbatim: meta)
                            .font(SeNocturneType.font(11.5, mono: true))
                            .foregroundStyle(palette.inkTertiary)
                            .lineLimit(1)
                            .truncationMode(.head)
                    }
                }
                Spacer(minLength: 6)

                if showBranch, let branch = shell.branch {
                    branchBadge(branch)
                }
                signalBadge(for: shell)
                SeIconView(icon: .chevron, size: 10, stroke: 1.6, color: palette.inkTertiary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(minHeight: 46)
            .background(selected ? palette.accentSubtle : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(SePressable())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .contextMenu {
            Button(role: .destructive) {
                actions.closeShell(shell)
            } label: {
                Text(verbatim: hubText("Close shell"))
            }
        }
    }

    // MARK: - Quick Terminal Card

    private func quickCard(_ quick: TerminalHubIndex.Quick) -> some View {
        let hasSelected = quick.shells.contains { $0.id == selectedTerminalID }
        let expanded = isExpanded(quick)

        let triggerQuickAction: () -> Void = {
            if quick.shells.count > 1 {
                toggle(quick)
            } else if let shell = quick.primaryRunningShell {
                actions.openShell(shell)
            } else {
                actions.openQuick(quick)
            }
        }

        return VStack(spacing: 0) {
            HStack(alignment: .center, spacing: 8) {
                Button(action: triggerQuickAction) {
                    HStack(alignment: .center, spacing: 12) {
                        SeIconView(
                            icon: .bolt,
                            size: 15,
                            stroke: 1.7,
                            color: quick.isRunning ? palette.live : palette.inkTertiary
                        )
                        .frame(width: 34, height: 34)
                        .background(
                            quick.isRunning ? palette.liveSubtle : mode.insetFill,
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                        .overlay {
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(
                                    quick.isRunning ? palette.live.opacity(0.32) : mode.insetStroke,
                                    lineWidth: 1
                                )
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: quick.title)
                                .font(SeNocturneType.font(15.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)

                            HStack(spacing: 6) {
                                if quick.isRunning {
                                    AgentSignalIndicator(signal: quick.highestSignal, style: .compact)
                                }
                                Text(verbatim: quick.subtitle)
                                    .font(SeNocturneType.font(12, mono: true))
                                    .foregroundStyle(quick.isRunning ? palette.inkSecondary : palette.inkTertiary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }

                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(SePressable())
                .disabled(!quick.canOpen && quick.liveCount == 0)
                .accessibilityElement(children: .combine)
                .accessibilityHint(Text(quick.shells.count > 1 ? hubText("Shows its shells") : hubText("Opens the terminal")))

                if !quick.listeningPorts.isEmpty {
                    compactPortBadge(quick.listeningPorts, title: quick.title)
                }

                Button(action: triggerQuickAction) {
                    quickTrailing(quick, expanded: expanded)
                        .contentShape(Rectangle())
                }
                .buttonStyle(SePressable())
                .disabled(!quick.canOpen && quick.liveCount == 0)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(minHeight: 62)

            if expanded {
                ForEach(quick.shells) { shell in
                    Rectangle()
                        .fill(mode.hairline)
                        .frame(height: 1)
                        .padding(.horizontal, 14)
                    nestedShellRow(shell, showBranch: true, inQuick: true)
                }
            }
        }
        .hubCardSurface(selected: hasSelected, palette: palette, mode: mode)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                actions.deleteQuick(quick.id)
            } label: {
                Text(verbatim: hubText("Delete"))
            }
            if quick.isRunning {
                Button {
                    actions.closeQuick(quick.id)
                } label: {
                    Text(verbatim: hubText("Close"))
                }
                .tint(palette.warning)
            }
            Button {
                actions.renameQuick(quick.id)
            } label: {
                Text(verbatim: hubText("Rename"))
            }
            .tint(palette.accent)
        }
        .contextMenu {
            Button { actions.renameQuick(quick.id) } label: { Text(verbatim: hubText("Rename")) }
            if quick.isRunning {
                Button(role: .destructive) { actions.closeQuick(quick.id) } label: { Text(verbatim: hubText("Close shells")) }
            }
            Button(role: .destructive) { actions.deleteQuick(quick.id) } label: { Text(verbatim: hubText("Delete")) }
        }
    }

    @ViewBuilder
    private func quickTrailing(_ quick: TerminalHubIndex.Quick, expanded: Bool) -> some View {
        if quick.liveCount == 0 {
            Text(verbatim: hubText("Start"))
                .font(SeNocturneType.font(12.5, weight: .semibold))
                .foregroundStyle(quick.canOpen ? palette.accent : palette.inkTertiary)
                .padding(.horizontal, 11)
                .padding(.vertical, 5)
                .background(
                    quick.canOpen ? palette.accentSubtle : mode.insetFill,
                    in: Capsule(style: .continuous)
                )
                .overlay {
                    Capsule(style: .continuous)
                        .strokeBorder(
                            quick.canOpen ? palette.accent.opacity(0.35) : mode.insetStroke,
                            lineWidth: 1
                        )
                }
        } else if quick.shells.count > 1 {
            HStack(spacing: 6) {
                Text(verbatim: "\(quick.shells.count)")
                    .font(SeNocturneType.font(11.5, weight: .semibold, mono: true))
                    .foregroundStyle(palette.live)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(palette.liveSubtle, in: Capsule(style: .continuous))
                SeIconView(icon: .chevronDown, size: 11, stroke: 1.6, color: palette.inkTertiary)
                    .rotationEffect(.degrees(expanded ? 0 : -90))
            }
        } else {
            HStack(spacing: 6) {
                if let branch = quick.primaryRunningShell?.branch {
                    branchBadge(branch)
                }
                SeIconView(icon: .chevron, size: 11, stroke: 1.6, color: palette.inkTertiary)
            }
        }
    }

    // MARK: - Search Project Hit Card

    private func projectHitCard(_ hit: TerminalHubIndex.ProjectHit) -> some View {
        HStack(spacing: 12) {
            SeIconView(icon: .folder, size: 15, stroke: 1.6, color: palette.accent)
                .frame(width: 32, height: 32)
                .background(palette.accentSubtle, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                HighlightedText(text: hit.name, needle: query.trimmedText, palette: palette)
                    .font(SeNocturneType.font(15, weight: .semibold))
                    .lineLimit(1)
                let meta = [hit.groupName, TerminalHubIndex.displayPath(hit.path)]
                    .compactMap { $0 }
                    .joined(separator: " · ")
                if !meta.isEmpty {
                    Text(verbatim: meta)
                        .font(SeNocturneType.font(11.5, mono: true))
                        .foregroundStyle(palette.inkTertiary)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
            }
            Spacer(minLength: 6)
            if hit.runningCount > 0 {
                Button {
                    query.text = hit.name
                } label: {
                    Text(verbatim: hubText("\(hit.runningCount) running"))
                        .font(SeNocturneType.font(11.5, mono: true))
                        .foregroundStyle(palette.live)
                }
                .buttonStyle(SePressable())
            }
            if index.canCreate {
                Button {
                    actions.newTerminalInProject(hit.id)
                } label: {
                    Text(verbatim: hubText("New"))
                        .font(SeNocturneType.font(12.5, weight: .semibold))
                        .foregroundStyle(palette.onAccent)
                        .padding(.horizontal, 12)
                        .frame(height: 30)
                        .background(palette.accent, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .contentShape(Rectangle())
                }
                .buttonStyle(SePressable())
                .accessibilityLabel(Text(hubText("New terminal in \(hit.name)")))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .frame(minHeight: 58)
        .hubCardSurface(selected: false, palette: palette, mode: mode)
    }

    // MARK: - Small Reusable Card Subviews

    @ViewBuilder
    private func signalBadge(for shell: TerminalHubIndex.Shell) -> some View {
        switch shell.agentSignal {
        case .needsYou:
            HStack(spacing: 3) {
                Text(verbatim: "!")
                    .font(SeNocturneType.font(10, weight: .bold, mono: true))
                Text(verbatim: "Needs You")
                    .font(SeNocturneType.font(10.5, weight: .semibold))
            }
            .foregroundStyle(palette.warning)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(palette.warningSubtle, in: Capsule(style: .continuous))
            .overlay {
                Capsule(style: .continuous)
                    .strokeBorder(palette.warning.opacity(0.4), lineWidth: 1)
            }
        case .working:
            let tint = AgentSignalIndicator.workingColor(for: mode, palette: palette)
            Text(verbatim: hubText("Agent"))
                .font(SeNocturneType.font(10.5, weight: .semibold))
                .foregroundStyle(tint)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(tint.opacity(mode.isNight ? 0.16 : 0.12), in: Capsule(style: .continuous))
        case .doneUnread:
            EmptyView()
        case .idle:
            if shell.hasAgent {
                Text(verbatim: hubText("Agent"))
                    .font(SeNocturneType.font(10.5, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(mode.insetFill, in: Capsule(style: .continuous))
            }
        }
    }

    @ViewBuilder
    private func compactPortBadge(_ ports: [HostListeningPort], title: String) -> some View {
        if let first = ports.first {
            let isSingle = ports.count == 1
            let label = isSingle ? first.badgeLabel : "\(first.badgeLabel) +\(ports.count - 1)"
            Button {
                if isSingle {
                    actions.openPort(first)
                } else {
                    presentedPorts = PresentedPorts(title: title, ports: ports)
                }
            } label: {
                HStack(spacing: 4) {
                    Circle()
                        .fill(palette.live)
                        .frame(width: 5, height: 5)
                    Text(verbatim: label)
                        .font(SeNocturneType.font(11, weight: .semibold, mono: true))
                        .foregroundStyle(palette.live)
                    if isSingle {
                        SeIconView(icon: .open, size: 9, stroke: 1.6, color: palette.live.opacity(0.85))
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(palette.liveSubtle, in: Capsule(style: .continuous))
                .overlay {
                    Capsule(style: .continuous)
                        .strokeBorder(palette.live.opacity(0.32), lineWidth: 1)
                }
                .contentShape(Capsule(style: .continuous))
                .fixedSize()
            }
            .buttonStyle(SePressable())
            .accessibilityLabel(
                Text(
                    verbatim: isSingle
                        ? "Open \(first.processName) on port \(first.port)"
                        : "Show \(ports.count) listening ports"
                )
            )
        }
    }

    private func listeningPortsSheet(_ sheet: PresentedPorts) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(verbatim: sheet.title)
                    .font(SeNocturneType.font(17, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text(verbatim: "\(sheet.ports.count)")
                    .font(SeNocturneType.font(11.5, weight: .semibold, mono: true))
                    .foregroundStyle(palette.live)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(palette.liveSubtle, in: Capsule(style: .continuous))
                Spacer(minLength: 0)
                Button {
                    presentedPorts = nil
                } label: {
                    SeIconView(icon: .close, size: 13, stroke: 1.7, color: palette.inkSecondary)
                        .frame(width: 36, height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(SePressable())
                .accessibilityLabel(Text(hubText("Close")))
            }
            .padding(.horizontal, 18)
            .padding(.top, 16)
            .padding(.bottom, 10)

            Rectangle()
                .fill(mode.hairline)
                .frame(height: 1)

            ScrollView {
                VStack(spacing: 8) {
                    ForEach(sheet.ports) { port in
                        Button {
                            presentedPorts = nil
                            actions.openPort(port)
                        } label: {
                            HStack(spacing: 12) {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(palette.live)
                                        .frame(width: 6, height: 6)
                                    Text(verbatim: port.badgeLabel)
                                        .font(SeNocturneType.font(13, weight: .semibold, mono: true))
                                        .foregroundStyle(palette.live)
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(palette.liveSubtle, in: Capsule(style: .continuous))

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: port.processName)
                                        .font(SeNocturneType.font(14.5, weight: .semibold))
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    let subtitle = [
                                        port.protocolName.uppercased(),
                                        TerminalHubIndex.displayPath(port.cwd),
                                    ]
                                    .compactMap { $0 }
                                    .joined(separator: " · ")
                                    if !subtitle.isEmpty {
                                        Text(verbatim: subtitle)
                                            .font(SeNocturneType.font(11.5, mono: true))
                                            .foregroundStyle(palette.inkTertiary)
                                            .lineLimit(1)
                                            .truncationMode(.head)
                                    }
                                }

                                Spacer(minLength: 8)
                                SeIconView(icon: .open, size: 13, stroke: 1.6, color: palette.accent)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .hubCardSurface(selected: false, palette: palette, mode: mode)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(SePressable())
                        .accessibilityLabel(Text(verbatim: "Open \(port.processName) on port \(port.port)"))
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
        }
        .background(mode.sheetSurface.ignoresSafeArea())
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func branchBadge(_ branch: String) -> some View {
        HStack(spacing: 3) {
            SeIconView(icon: .branch, size: 10, stroke: 1.6, color: palette.inkSecondary)
            Text(verbatim: branch)
                .font(SeNocturneType.font(11, mono: true))
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(1)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(palette.cardAlt, in: Capsule(style: .continuous))
        .overlay {
            Capsule(style: .continuous)
                .strokeBorder(mode.hairline, lineWidth: 1)
        }
    }

    private func cardPlusButton(projectName: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            SeIconView(icon: .plus, size: 13, stroke: 1.7, color: palette.inkSecondary)
                .frame(width: 30, height: 30)
                .background(mode.insetFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(mode.insetStroke, lineWidth: 1)
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(SePressable())
        .accessibilityLabel(Text(hubText("New terminal in \(projectName)")))
    }

    // MARK: - Empty

    @ViewBuilder
    private var emptyState: some View {
        let otherSegment: TerminalHubIndex.Segment = query.segment == .projects ? .quick : .projects
        let otherHasResults = !query.trimmedText.isEmpty && !index.isEmpty(in: otherSegment)

        VStack(spacing: 12) {
            if isLoading {
                ProgressView().controlSize(.small)
                Text(verbatim: hubText("Loading terminals…"))
                    .font(SeNocturneType.font(15))
                    .foregroundStyle(palette.inkSecondary)
            } else if query.isFiltering {
                SeIconView(icon: .search, size: 20, stroke: 1.6, color: palette.inkTertiary)
                Text(verbatim: hubText("No matching terminals"))
                    .font(SeNocturneType.font(15, weight: .medium))
                    .foregroundStyle(palette.ink)
                HStack(spacing: 10) {
                    if otherHasResults {
                        Button {
                            query.segment = otherSegment
                            if otherSegment == .projects, query.status == .idle {
                                query.status = .all
                            }
                        } label: {
                            Text(verbatim: otherSegment.title)
                                .font(SeNocturneType.font(13, weight: .semibold))
                                .foregroundStyle(palette.onAccent)
                                .padding(.horizontal, 14)
                                .frame(height: 34)
                                .background(palette.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(SePressable())
                    }
                    Button {
                        let currentSegment = query.segment
                        query = .init(segment: currentSegment)
                    } label: {
                        Text(verbatim: hubText("Clear filters"))
                            .font(SeNocturneType.font(13, weight: .semibold))
                            .foregroundStyle(palette.accent)
                            .padding(.horizontal, 14)
                            .frame(height: 34)
                            .overlay {
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(palette.accent.opacity(0.5), lineWidth: 1)
                            }
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(SePressable())
                }
            } else {
                SeIconView(
                    icon: query.segment == .quick ? .bolt : .terminal,
                    size: 20,
                    stroke: 1.6,
                    color: palette.inkTertiary
                )
                Text(verbatim: query.segment == .quick ? hubText("No quick terminals") : hubText("No running terminals"))
                    .font(SeNocturneType.font(15, weight: .medium))
                    .foregroundStyle(palette.ink)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 36)
        .accessibilityElement(children: .combine)
    }

    // MARK: - Compact Bottom Search Bar

    private var controls: some View {
        HStack(spacing: 8) {
            searchField
            Button(action: actions.newTerminal) {
                SeIconView(icon: .plus, size: 17, stroke: 1.9, color: palette.onAccent)
                    .frame(width: 40, height: 40)
                    .background(palette.accent, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .contentShape(Rectangle())
            }
            .buttonStyle(SePressable())
            .disabled(!index.canCreate)
            .opacity(index.canCreate ? 1 : 0.4)
            .accessibilityLabel(Text(hubText("New terminal")))
        }
        .padding(.horizontal, Self.gutter)
        .padding(.vertical, 6)
        .background(mode.barSurface.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) {
            Rectangle().fill(mode.hairline).frame(height: 1)
        }
    }

    private func statusChip(_ filter: TerminalHubIndex.StatusFilter) -> some View {
        let on = query.status == filter
        let value = index.count(filter, in: query.segment)
        let isNeedsYou = filter == .needsYou
        let fg: Color = isNeedsYou
            ? palette.warning
            : (on ? palette.accent : palette.inkSecondary)
        let bg: Color = isNeedsYou
            ? palette.warningSubtle.opacity(on ? 1.0 : 0.72)
            : (on ? palette.accentSubtle : mode.insetFill)
        let border: Color = isNeedsYou
            ? palette.warning.opacity(on ? 0.65 : 0.35)
            : (on ? palette.accent.opacity(0.45) : mode.insetStroke)

        return Button {
            query.status = on && filter != .all ? .all : filter
        } label: {
            HStack(spacing: 5) {
                if isNeedsYou {
                    Text(verbatim: "!")
                        .font(SeNocturneType.font(10, weight: .bold, mono: true))
                        .foregroundStyle(palette.warning)
                        .frame(width: 14, height: 14)
                        .background(palette.warning.opacity(0.22), in: Circle())
                }
                Text(verbatim: filter.title)
                    .font(SeNocturneType.font(12, weight: (on || isNeedsYou) ? .semibold : .regular))
                Text(verbatim: "\(value)")
                    .font(SeNocturneType.font(11, mono: true))
                    .opacity(isNeedsYou ? 0.9 : 0.72)
            }
            .foregroundStyle(fg)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(bg, in: Capsule(style: .continuous))
            .overlay {
                Capsule(style: .continuous)
                    .strokeBorder(border, lineWidth: 1)
            }
            .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(SePressable())
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private var groupMenu: some View {
        let selected = index.groupOptions.first(where: { $0.id == query.groupID })
        return Menu {
            Button {
                query.groupID = nil
            } label: {
                if selected == nil {
                    Label(hubText("All groups"), systemImage: "checkmark")
                } else {
                    Text(verbatim: hubText("All groups"))
                }
            }
            ForEach(index.groupOptions) { option in
                Button {
                    query.groupID = option.id
                } label: {
                    let title = "\(option.name)  \(option.runningCount)"
                    if option.id == query.groupID {
                        Label(title, systemImage: "checkmark")
                    } else {
                        Text(verbatim: title)
                    }
                }
            }
        } label: {
            HStack(spacing: 5) {
                Text(verbatim: selected?.name ?? hubText("Groups"))
                    .font(SeNocturneType.font(12, weight: selected == nil ? .regular : .semibold))
                    .lineLimit(1)
                SeIconView(
                    icon: .chevronUpDown,
                    size: 11,
                    stroke: 1.6,
                    color: selected == nil ? palette.inkTertiary : palette.accent
                )
            }
            .foregroundStyle(selected == nil ? palette.inkSecondary : palette.accent)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(selected == nil ? mode.insetFill : palette.accentSubtle, in: Capsule(style: .continuous))
            .overlay {
                Capsule(style: .continuous)
                    .strokeBorder(selected == nil ? mode.insetStroke : palette.accent.opacity(0.45), lineWidth: 1)
            }
            .contentShape(Capsule(style: .continuous))
        }
        .accessibilityLabel(Text(hubText("Group filter")))
        .accessibilityValue(Text(verbatim: selected?.name ?? hubText("All groups")))
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            SeIconView(icon: .search, size: 15, stroke: 1.6, color: palette.inkSecondary)
            TextField(
                "",
                text: $query.text,
                prompt: Text(verbatim: hubText("Search projects, terminals, branches"))
                    .foregroundStyle(palette.inkSecondary.opacity(0.7))
            )
            .font(SeNocturneType.font(14))
            .foregroundStyle(palette.ink)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.search)
            .focused($searchFocused)
            if !query.text.isEmpty {
                Button {
                    query.text = ""
                } label: {
                    SeIconView(icon: .close, size: 12, stroke: 1.7, color: palette.inkSecondary)
                        .frame(width: 28, height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(SePressable())
                .accessibilityLabel(Text(hubText("Clear search")))
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, query.text.isEmpty ? 12 : 4)
        .frame(height: 40)
        .background(palette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(searchFocused ? palette.accent.opacity(0.6) : mode.insetStroke, lineWidth: 1)
        }
    }

    // MARK: - Formatting & Expansion Helpers

    private func distinctCommand(for shell: TerminalHubIndex.Shell, projectName: String) -> String? {
        let title = shell.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return nil }
        if title.lowercased() == projectName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            return nil
        }
        return title
    }

    private func uniformBranch(in shells: [TerminalHubIndex.Shell]) -> String? {
        let branches = Set(shells.compactMap(\.branch))
        guard branches.count == 1, shells.allSatisfy({ $0.branch != nil }) else { return nil }
        return branches.first
    }

    private func shellMeta(_ shell: TerminalHubIndex.Shell, inQuick: Bool) -> String? {
        let path = TerminalHubIndex.displayPath(shell.cwd)
        if inQuick, let project = shell.projectName {
            return [project, path].compactMap { $0 }.joined(separator: " · ")
        }
        return path
    }

    private func isExpanded(_ quick: TerminalHubIndex.Quick) -> Bool {
        guard quick.shells.count > 1 || (quick.shells.count == 1 && query.isFiltering) else { return false }
        return query.isFiltering || expandedQuick.contains(quick.id)
    }

    private func toggle(_ quick: TerminalHubIndex.Quick) {
        if expandedQuick.contains(quick.id) {
            expandedQuick.remove(quick.id)
        } else {
            expandedQuick.insert(quick.id)
        }
    }
}

/// Unified 4-state Agent signal indicator (P0-6):
/// - `needsYou`: amber exclamation/question badge with subtle pulse
/// - `working`: active cyan/accent pulse
/// - `doneUnread`: single calm emerald dot (never overlaps active)
/// - `idle`: quiet muted dot
struct AgentSignalIndicator: View {
    enum Style {
        case orb
        case compact
    }

    let signal: AgentSignalState
    var style: Style = .orb

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var mode
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulsing = false

    static func workingColor(for mode: SeThemeMode, palette: SePalette) -> Color {
        mode.isNight ? Color(hex: 0x9CCFD8) : Color(hex: 0x2E7D9B)
    }

    var body: some View {
        Group {
            switch signal {
            case .needsYou:
                needsYouView
            case .working:
                workingView
            case .doneUnread:
                doneUnreadView
            case .idle:
                idleView
            }
        }
        .onAppear { startPulseIfNeeded() }
        .onChange(of: signal) { _, _ in startPulseIfNeeded() }
        .accessibilityLabel(Text(verbatim: accessibilityText))
    }

    private var accessibilityText: String {
        switch signal {
        case .needsYou: "Needs You"
        case .working: "Working"
        case .doneUnread: "Done"
        case .idle: "Idle"
        }
    }

    private func startPulseIfNeeded() {
        guard !reduceMotion, signal == .needsYou || signal == .working else {
            pulsing = false
            return
        }
        pulsing = false
        withAnimation(.easeInOut(duration: 1.3).repeatForever(autoreverses: true)) {
            pulsing = true
        }
    }

    private var needsYouView: some View {
        let outer: CGFloat = style == .orb ? 20 : 14
        let fontSize: CGFloat = style == .orb ? 11.5 : 9
        return ZStack {
            Circle()
                .fill(palette.warning.opacity(pulsing ? 0.34 : 0.16))
                .frame(width: outer, height: outer)
                .scaleEffect(pulsing ? 1.12 : 0.96)
            Circle()
                .strokeBorder(palette.warning.opacity(0.65), lineWidth: 1)
                .frame(width: outer, height: outer)
            Text(verbatim: "!")
                .font(SeNocturneType.font(fontSize, weight: .bold, mono: true))
                .foregroundStyle(palette.warning)
        }
    }

    private var workingView: some View {
        let tint = Self.workingColor(for: mode, palette: palette)
        let outer: CGFloat = style == .orb ? 20 : 12
        let core: CGFloat = style == .orb ? 8 : 6
        return ZStack {
            Circle()
                .fill(tint.opacity(pulsing ? 0.28 : 0.12))
                .frame(width: outer, height: outer)
                .scaleEffect(pulsing ? 1.14 : 0.92)
            Circle()
                .fill(tint)
                .frame(width: core, height: core)
        }
    }

    private var doneUnreadView: some View {
        let outer: CGFloat = style == .orb ? 20 : 12
        let core: CGFloat = style == .orb ? 8 : 6.5
        return ZStack {
            Circle()
                .fill(palette.live)
                .frame(width: core, height: core)
                .overlay {
                    Circle()
                        .strokeBorder(palette.live.opacity(0.35), lineWidth: 1.5)
                        .frame(width: core + 3, height: core + 3)
                }
        }
        .frame(width: outer, height: outer)
    }

    private var idleView: some View {
        let outer: CGFloat = style == .orb ? 20 : 12
        let core: CGFloat = style == .orb ? 7 : 5.5
        return ZStack {
            if style == .orb {
                Circle()
                    .fill(mode.insetFill)
                    .frame(width: outer, height: outer)
            }
            Circle()
                .fill(palette.inkTertiary.opacity(0.5))
                .frame(width: core, height: core)
        }
        .frame(width: outer, height: outer)
    }
}

/// Bolds/highlights the part of a name that matches the search text.
private struct HighlightedText: View {
    let text: String
    let needle: String
    let palette: SePalette

    var body: some View {
        Text(attributed)
    }

    private var attributed: AttributedString {
        var value = AttributedString(text)
        value.foregroundColor = palette.ink
        guard !needle.isEmpty,
              let range = text.range(of: needle, options: .caseInsensitive),
              let lower = AttributedString.Index(range.lowerBound, within: value),
              let upper = AttributedString.Index(range.upperBound, within: value) else {
            return value
        }
        value[lower..<upper].foregroundColor = palette.accent
        return value
    }
}

private extension View {
    /// Layered Nocturne card container with high contrast on Velvet Plum and Day modes.
    func hubCardSurface(selected: Bool, palette: SePalette, mode: SeThemeMode) -> some View {
        self
            .background(
                selected ? palette.accentSubtle : palette.card,
                in: RoundedRectangle(cornerRadius: 16, style: .continuous)
            )
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(
                        selected ? palette.accent.opacity(0.55) : mode.insetStroke,
                        lineWidth: 1
                    )
            }
            .shadow(
                color: mode.isNight ? Color.black.opacity(0.22) : Color(hex: 0x251E38).opacity(0.06),
                radius: mode.isNight ? 8 : 6,
                x: 0,
                y: mode.isNight ? 3 : 2
            )
    }

    /// A list row without List chrome: no separator, no background, the
    /// hub's own gutter.
    func hubRow(top: CGFloat = 0) -> some View {
        self
            .listRowInsets(EdgeInsets(top: top, leading: 16, bottom: 0, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }
}
