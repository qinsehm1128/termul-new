import Foundation

/// The one list the 终端 hub, the in-terminal switcher and the iPad rail read.
///
/// Live shells, quick-terminal records, live agents, projects and host project
/// groups are merged into a single index, then narrowed by a search text, a
/// status filter and a group filter. Pure value: no host calls, no SwiftUI,
/// so every rule is unit-testable.
///
/// Quick-terminal-owned shells live exclusively in `quick` and are strictly
/// excluded from `groups` (Project sections & Ungrouped/Workspace sections) so
/// a shell can never appear duplicated in both places.
/// Unified 4-state Agent signal priority (P0-6):
/// `needsYou > working > doneUnread > idle`.
/// Strictly one signal renders per row/card so an unread dot never overlaps
/// an active working pulse or an amber approval/attention badge.
nonisolated enum AgentSignalState: Int, Comparable, Hashable, Sendable {
    case idle = 0
    case doneUnread = 1
    case working = 2
    case needsYou = 3

    static func < (lhs: Self, rhs: Self) -> Bool {
        lhs.rawValue < rhs.rawValue
    }

    var isNeedsYou: Bool { self == .needsYou }
    var isWorking: Bool { self == .working }
    var isDoneUnread: Bool { self == .doneUnread }
    var isIdle: Bool { self == .idle }

    /// Strict priority resolution: `needsYou > working > doneUnread > idle`.
    static func resolve(
        needsYou: Bool,
        working: Bool,
        doneUnread: Bool
    ) -> AgentSignalState {
        if needsYou { return .needsYou }
        if working { return .working }
        if doneUnread { return .doneUnread }
        return .idle
    }
}

nonisolated struct TerminalHubIndex: Equatable, Sendable {
    enum Segment: String, CaseIterable, Identifiable, Sendable {
        case projects
        case quick

        var id: String { rawValue }

        var title: String {
            switch self {
            case .projects: hubText("Projects")
            case .quick: hubText("Quick terminals")
            }
        }
    }

    enum StatusFilter: String, CaseIterable, Identifiable, Sendable {
        case all
        case needsYou
        case running
        case agent
        case idle

        var id: String { rawValue }

        var title: String {
            switch self {
            case .all: hubText("All")
            case .needsYou: "Needs You"
            case .running: hubText("Running")
            case .agent: hubText("Agent")
            case .idle: hubText("Not started")
            }
        }
    }

    struct Query: Equatable, Sendable {
        var text = ""
        var status: StatusFilter = .all
        /// `nil` shows every group.
        var groupID: String?
        var segment: Segment = .projects

        var trimmedText: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
        var isFiltering: Bool { !trimmedText.isEmpty || status != .all || groupID != nil }
    }

    struct Shell: Identifiable, Equatable, Sendable {
        let id: String
        let title: String
        let cwd: String?
        let branch: String?
        let projectID: String?
        let projectName: String?
        let groupID: String
        let groupName: String
        let hasAgent: Bool
        /// Strict 4-state agent signal (`needsYou > working > doneUnread > idle`).
        let agentSignal: AgentSignalState
        /// Listening local dev-server ports matched to this shell's cwd/worktree.
        let listeningPorts: [HostListeningPort]
        /// The quick terminal that owns this shell, when one does.
        let quickID: String?
        let quickTitle: String?
        let isLast: Bool

        init(
            id: String,
            title: String,
            cwd: String?,
            branch: String?,
            projectID: String?,
            projectName: String?,
            groupID: String,
            groupName: String,
            hasAgent: Bool,
            agentSignal: AgentSignalState = .idle,
            listeningPorts: [HostListeningPort] = [],
            quickID: String?,
            quickTitle: String?,
            isLast: Bool
        ) {
            self.id = id
            self.title = title
            self.cwd = cwd
            self.branch = branch
            self.projectID = projectID
            self.projectName = projectName
            self.groupID = groupID
            self.groupName = groupName
            self.hasAgent = hasAgent
            self.agentSignal = agentSignal
            self.listeningPorts = listeningPorts
            self.quickID = quickID
            self.quickTitle = quickTitle
            self.isLast = isLast
        }

        var isPinned: Bool { quickID != nil }
    }

    struct Quick: Identifiable, Equatable, Sendable {
        let id: String
        let title: String
        let cwd: String
        let projectID: String?
        let projectName: String?
        let target: QuickTerminalTargetWire
        let groupID: String
        /// Live shells the record owns, filtered to the current query.
        let shells: [Shell]
        /// Live shells the record owns before filtering.
        let liveCount: Int
        let canOpen: Bool
        /// Listening local dev-server ports matched to this quick terminal's cwd/shells.
        let listeningPorts: [HostListeningPort]

        var isRunning: Bool { liveCount > 0 }
        var highestSignal: AgentSignalState { shells.map(\.agentSignal).max() ?? .idle }
        /// Highest-priority running shell to open or pin first for this quick terminal.
        var primaryRunningShell: Shell? { shells.first }

        /// Clean human-readable subtitle for a quick terminal card; never
        /// exposes 36-char UUID workspace directory names.
        var subtitle: String {
            let cleanPath = TerminalHubIndex.displayPath(cwd)
            let context: String = {
                if let projectName, !projectName.isEmpty {
                    return projectName
                }
                if let cleanPath, !cleanPath.isEmpty {
                    return cleanPath
                }
                return QuickTerminalPresentation.targetLabel(target)
            }()

            if liveCount == 1, let shell = shells.first {
                let command = shell.title.trimmingCharacters(in: .whitespacesAndNewlines)
                if !command.isEmpty, command.lowercased() != title.lowercased() {
                    if context.lowercased() != command.lowercased() {
                        return "\(command) · \(context)"
                    }
                    return command
                }
            }
            return context
        }
    }

    struct ProjectSection: Identifiable, Equatable, Sendable {
        let id: String
        let name: String
        let projectID: String?
        let shells: [Shell]
        let listeningPorts: [HostListeningPort]

        var highestSignal: AgentSignalState { shells.map(\.agentSignal).max() ?? .idle }
    }

    struct GroupSection: Identifiable, Equatable, Sendable {
        let id: String
        let name: String
        let projects: [ProjectSection]

        var count: Int { projects.reduce(0) { $0 + $1.shells.count } }
    }

    struct GroupOption: Identifiable, Equatable, Sendable {
        let id: String
        let name: String
        let runningCount: Int
    }

    struct ProjectHit: Identifiable, Equatable, Sendable {
        let id: String
        let name: String
        let path: String?
        let groupName: String?
        let runningCount: Int
    }

    static let ungroupedID = "__hub_ungrouped__"
    static let workspaceSectionID = "__hub_workspace__"

    static var ungroupedName: String { hubText("Ungrouped") }
    static var workspaceName: String { hubText("Workspace") }

    /// One chip of the workbench's top strip: every live shell across every
    /// project, in index order, with the project as its compact label.
    nonisolated struct StripItem: Identifiable, Equatable, Sendable {
        let id: String
        let title: String
        /// Compact project label; `nil` for a workspace (project-less) shell.
        let projectLabel: String?
        let hasAgent: Bool
        let agentSignal: AgentSignalState
        let isActive: Bool

        init(
            id: String,
            title: String,
            projectLabel: String?,
            hasAgent: Bool,
            agentSignal: AgentSignalState = .idle,
            isActive: Bool
        ) {
            self.id = id
            self.title = title
            self.projectLabel = projectLabel
            self.hasAgent = hasAgent
            self.agentSignal = agentSignal
            self.isActive = isActive
        }
    }

    var query = Query()
    var quick: [Quick] = []
    var groups: [GroupSection] = []
    var projectHits: [ProjectHit] = []
    var counts: [StatusFilter: Int] = [:]
    var projectCounts: [StatusFilter: Int] = [:]
    var quickCounts: [StatusFilter: Int] = [:]
    var projectRunningCount = 0
    var quickRunningCount = 0
    var quickTotalCount = 0
    var groupOptions: [GroupOption] = []
    /// Group headers only help when the host actually defines groups.
    var showsGroupHeaders = false
    var canCreate = false

    /// Project and non-quick shells in display order (mirrors `groups`).
    var projectShells: [Shell] { groups.flatMap { $0.projects.flatMap(\.shells) } }

    /// Every listed live shell across projects and quick terminals, in display
    /// order without duplicates (used by the workbench strip and shell opener).
    var shells: [Shell] {
        var seen = Set<String>()
        return (projectShells + quick.flatMap(\.shells)).filter { seen.insert($0.id).inserted }
    }

    var isProjectsEmpty: Bool { groups.isEmpty && projectHits.isEmpty }
    var isQuickEmpty: Bool { quick.isEmpty }
    var isEmpty: Bool { quick.isEmpty && groups.isEmpty && projectHits.isEmpty }
    var totalRunning: Int { counts[.running] ?? 0 }
    var totalNeedsYou: Int { counts[.needsYou] ?? 0 }

    func isEmpty(in segment: Segment) -> Bool {
        switch segment {
        case .projects: isProjectsEmpty
        case .quick: isQuickEmpty
        }
    }

    func count(_ filter: StatusFilter) -> Int { counts[filter] ?? 0 }

    func count(_ filter: StatusFilter, in segment: Segment) -> Int {
        switch segment {
        case .projects: projectCounts[filter] ?? 0
        case .quick: quickCounts[filter] ?? 0
        }
    }

    func runningCount(for segment: Segment) -> Int {
        switch segment {
        case .projects: projectRunningCount
        case .quick: quickRunningCount
        }
    }

    // MARK: - Strip

    /// The workbench strip for this index: the live shells in display order,
    /// the given terminal highlighted. Built from an unfiltered index so the
    /// strip never inherits the hub's or the switcher's search text.
    func strip(activeTerminalID: String?) -> [StripItem] {
        Self.strip(from: self, activeTerminalID: activeTerminalID)
    }

    static func strip(from index: TerminalHubIndex, activeTerminalID: String?) -> [StripItem] {
        index.shells.map { shell in
            StripItem(
                id: shell.id,
                title: stripTitle(shell),
                projectLabel: stripProjectLabel(shell),
                hasAgent: shell.hasAgent,
                agentSignal: shell.agentSignal,
                isActive: shell.id == activeTerminalID
            )
        }
    }

    /// The chip shows the shell's own title; a title that is just a cwd or UUID
    /// falls back to a clean directory name or quick title.
    nonisolated static func stripTitle(_ shell: Shell) -> String {
        let title = shell.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !title.isEmpty,
           !QuickTerminalPresentation.isUUID(title),
           !QuickTerminalPresentation.containsUUIDSegment(title) {
            return title
        }
        if let cwd = shell.cwd,
           let name = cwd.split(separator: "/").last,
           !name.isEmpty,
           !QuickTerminalPresentation.isUUID(String(name)) {
            return String(name)
        }
        if let quickTitle = shell.quickTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
           !quickTitle.isEmpty {
            return quickTitle
        }
        return hubText("Terminal")
    }

    /// Shells of one project share a label, so the strip prints it once per
    /// run instead of on every chip (see `stripShowsProjectLabel`).
    nonisolated static func stripProjectLabel(_ shell: Shell) -> String? {
        if let project = shell.projectName?.trimmingCharacters(in: .whitespacesAndNewlines).nilWhenBlank {
            return project
        }
        return shell.quickTitle?.trimmingCharacters(in: .whitespacesAndNewlines).nilWhenBlank
    }

    /// Pure layout rule for the strip: a chip prints its project label only
    /// when it starts a new project run, so a project with five shells shows
    /// its name once and five compact chips.
    nonisolated static func stripShowsProjectLabel(
        at index: Int,
        items: [StripItem]
    ) -> Bool {
        guard items.indices.contains(index) else { return false }
        let label = items[index].projectLabel
        if label == nil { return false }
        guard index > 0 else { return true }
        return items[index - 1].projectLabel != label
    }

    // MARK: - Build

    static func make(
        summaries: [LiveTerminalSummary],
        projects: [HostProject],
        projectGroups: [HostProjectGroup],
        quickRecords: [QuickTerminalRecordWire],
        agentTerminalIDs: Set<String> = [],
        agentSignalsByTerminal: [String: AgentSignalState] = [:],
        listeningPorts: [HostListeningPort] = [],
        lastTerminalID: String? = nil,
        allowsCreate: Bool = false,
        query: Query = Query()
    ) -> TerminalHubIndex {
        let catalog = Catalog(projects: projects, groups: projectGroups)

        // 1. Explicit quick ownership from record.terminalIds / record.terminalId.
        var ownerByShell: [String: QuickTerminalRecordWire] = [:]
        var ownedShellIDsByRecord: [String: [String]] = [:]
        for record in quickRecords {
            for id in QuickTerminalPresentation.liveTerminalIds(record) {
                if ownerByShell[id] == nil {
                    ownerByShell[id] = record
                }
                if ownerByShell[id]?.id == record.id {
                    ownedShellIDsByRecord[record.id, default: []].append(id)
                }
            }
        }

        // 2. Fallback ownership match: catch shells whose projectId matches a
        // quick record id or whose cwd sits inside a workspace quick terminal's
        // directory (even when host quick-record terminalIds lags behind).
        let normalizedQuickCwds: [(record: QuickTerminalRecordWire, cwd: String)] = quickRecords.compactMap { record in
            guard record.target == .workspace, let cwd = normalizedPath(record.cwd) else { return nil }
            return (record, cwd)
        }
        let recordsByID = Dictionary(quickRecords.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })

        for summary in summaries where ownerByShell[summary.id] == nil {
            let projectID = summary.projectId?.trimmingCharacters(in: .whitespacesAndNewlines).nilWhenBlank
            let summaryCwd = normalizedPath(summary.cwd)
            var matched: QuickTerminalRecordWire?

            if let projectID, let byID = recordsByID[projectID] {
                matched = byID
            } else if let summaryCwd {
                if let wsMatch = normalizedQuickCwds.first(where: { path(summaryCwd, isInside: $0.cwd) }) {
                    matched = wsMatch.record
                } else if projectID == nil,
                          let tail = TerminalsHubPresentation.cwdTail(summaryCwd),
                          let byTail = recordsByID[tail] {
                    matched = byTail
                }
            }

            if let matched {
                ownerByShell[summary.id] = matched
                ownedShellIDsByRecord[matched.id, default: []].append(summary.id)
            }
        }

        let allShells: [Shell] = summaries.map { summary in
            let projectID = summary.projectId?.trimmingCharacters(in: .whitespacesAndNewlines).nilWhenBlank
            let group = catalog.group(for: projectID)
            let owner = ownerByShell[summary.id]
            let explicitSignal = agentSignalsByTerminal[summary.id]
            let isLiveAgent = agentTerminalIDs.contains(summary.id)
            let signal = explicitSignal ?? (isLiveAgent ? .working : .idle)
            let hasAgent = isLiveAgent || signal != .idle
            let shellCwd = summary.cwd?.nilWhenBlank
            let matchedPorts = matchPorts(listeningPorts, paths: [shellCwd])
            return Shell(
                id: summary.id,
                title: TerminalsHubPresentation.title(
                    hostTitle: summary.title,
                    cwd: summary.cwd,
                    shell: summary.shell
                ),
                cwd: shellCwd,
                branch: summary.gitBranch?.trimmingCharacters(in: .whitespacesAndNewlines).nilWhenBlank,
                projectID: projectID,
                projectName: projectID.map { catalog.projectName($0) },
                groupID: group.id,
                groupName: group.name,
                hasAgent: hasAgent,
                agentSignal: signal,
                listeningPorts: matchedPorts,
                quickID: owner?.id,
                quickTitle: owner.map(QuickTerminalPresentation.title),
                isLast: summary.id == lastTerminalID
            )
        }
        let shellsByID = Dictionary(allShells.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })

        let needle = query.trimmedText.lowercased()
        let inGroup: (String) -> Bool = { groupID in
            query.groupID == nil || query.groupID == groupID
        }

        // Text + group narrowing; counts are computed here, before status.
        let visibleShells = allShells.filter { inGroup($0.groupID) && matches($0, needle) }
        // Project sections strictly exclude every quick-terminal-owned shell.
        let visibleProjectShells = visibleShells.filter { !$0.isPinned }

        struct QuickCandidate {
            let record: QuickTerminalRecordWire
            let projectID: String?
            let projectName: String?
            let groupID: String
            let liveShells: [Shell]
            let titleMatches: Bool
        }
        let quickCandidates: [QuickCandidate] = quickRecords.compactMap { record in
            let projectID = quickProjectID(record.target)
            let projectName = projectID.map { catalog.projectName($0) }
            let group = catalog.group(for: projectID)
            guard inGroup(group.id) else { return nil }

            var seenLive = Set<String>()
            let live = (ownedShellIDsByRecord[record.id] ?? [])
                .filter { seenLive.insert($0).inserted }
                .compactMap { shellsByID[$0] }

            let titleMatches = needle.isEmpty || [
                QuickTerminalPresentation.title(record),
                displayPath(record.cwd) ?? "",
                projectName ?? "",
                group.name,
            ].contains { $0.lowercased().contains(needle) }
            let anyShellMatches = live.contains { matches($0, needle) }
            guard titleMatches || anyShellMatches else { return nil }
            return QuickCandidate(
                record: record,
                projectID: projectID,
                projectName: projectName,
                groupID: group.id,
                liveShells: live,
                titleMatches: titleMatches
            )
        }

        var counts: [StatusFilter: Int] = [:]
        counts[.running] = visibleShells.count
        counts[.needsYou] = visibleShells.filter { $0.agentSignal == .needsYou }.count
        counts[.agent] = visibleShells.filter(\.hasAgent).count
        counts[.idle] = quickCandidates.filter { $0.liveShells.isEmpty }.count
        counts[.all] = (counts[.running] ?? 0) + (counts[.idle] ?? 0)

        let projectCounts: [StatusFilter: Int] = [
            .all: visibleProjectShells.count,
            .needsYou: visibleProjectShells.filter { $0.agentSignal == .needsYou }.count,
            .running: visibleProjectShells.count,
            .agent: visibleProjectShells.filter(\.hasAgent).count,
            .idle: 0,
        ]

        let quickCounts: [StatusFilter: Int] = [
            .all: quickCandidates.count,
            .needsYou: quickCandidates.filter { $0.liveShells.contains { $0.agentSignal == .needsYou } }.count,
            .running: quickCandidates.filter { !$0.liveShells.isEmpty }.count,
            .agent: quickCandidates.filter { $0.liveShells.contains(where: \.hasAgent) }.count,
            .idle: quickCandidates.filter { $0.liveShells.isEmpty }.count,
        ]

        let projectRunningCount = visibleProjectShells.count
        let quickRunningCount = quickCandidates.reduce(0) { $0 + $1.liveShells.count }

        // Status narrowing.
        let shellPasses: (Shell) -> Bool = { shell in
            switch query.status {
            case .all, .running: true
            case .needsYou: shell.agentSignal == .needsYou
            case .agent: shell.hasAgent
            case .idle: false
            }
        }

        let unsortedQuick: [Quick] = quickCandidates.compactMap { candidate in
            let textShells = candidate.titleMatches
                ? candidate.liveShells
                : candidate.liveShells.filter { matches($0, needle) }
            let shown: [Shell]
            switch query.status {
            case .all:
                shown = textShells
            case .running, .agent, .needsYou:
                shown = textShells.filter(shellPasses)
                if shown.isEmpty { return nil }
            case .idle:
                guard candidate.liveShells.isEmpty else { return nil }
                shown = []
            }
            // Pin the most active / recently active running shell to the top
            // while keeping host order as the stable tie-breaker.
            let prioritizedShells = shown.enumerated().sorted { lhs, rhs in
                if lhs.element.agentSignal != rhs.element.agentSignal {
                    return lhs.element.agentSignal > rhs.element.agentSignal
                }
                if lhs.element.isLast != rhs.element.isLast {
                    return lhs.element.isLast && !rhs.element.isLast
                }
                return lhs.offset < rhs.offset
            }.map(\.element)
            let quickPaths: [String?] = [candidate.record.cwd] + candidate.liveShells.map(\.cwd)
            return Quick(
                id: candidate.record.id,
                title: QuickTerminalPresentation.title(candidate.record),
                cwd: candidate.record.cwd,
                projectID: candidate.projectID,
                projectName: candidate.projectName,
                target: candidate.record.target,
                groupID: candidate.groupID,
                shells: prioritizedShells,
                liveCount: candidate.liveShells.count,
                canOpen: !candidate.liveShells.isEmpty || allowsCreate,
                listeningPorts: matchPorts(listeningPorts, paths: quickPaths)
            )
        }
        // Running quick terminals always lead; within running ones, active
        // agent signals and the last-opened shell come first, then host order.
        let quick: [Quick] = unsortedQuick.enumerated().sorted { lhs, rhs in
            if lhs.element.isRunning != rhs.element.isRunning {
                return lhs.element.isRunning && !rhs.element.isRunning
            }
            if lhs.element.highestSignal != rhs.element.highestSignal {
                return lhs.element.highestSignal > rhs.element.highestSignal
            }
            let lhsLast = lhs.element.shells.contains(where: \.isLast)
            let rhsLast = rhs.element.shells.contains(where: \.isLast)
            if lhsLast != rhsLast {
                return lhsLast && !rhsLast
            }
            return lhs.offset < rhs.offset
        }.map(\.element)

        let listed = visibleProjectShells.filter(shellPasses)
        let groups = catalog.sections(for: listed, listeningPorts: listeningPorts)

        var projectHits: [ProjectHit] = []
        if !needle.isEmpty {
            projectHits = projects.compactMap { project in
                guard !project.isArchived else { return nil }
                let group = catalog.group(for: project.id)
                guard inGroup(group.id) else { return nil }
                let haystack = [project.name, project.path ?? "", catalog.hasHostGroups ? group.name : ""]
                guard haystack.contains(where: { $0.lowercased().contains(needle) }) else { return nil }
                let running = allShells.filter { !$0.isPinned && $0.projectID == project.id }.count
                return ProjectHit(
                    id: project.id,
                    name: catalog.projectName(project.id),
                    path: project.path,
                    groupName: catalog.hasHostGroups ? group.name : nil,
                    runningCount: running
                )
            }
        }

        let groupOptions: [GroupOption] = catalog.orderedGroups.compactMap { group in
            let running = allShells.filter { !$0.isPinned && $0.groupID == group.id }.count
            if group.id == ungroupedID && running == 0 && !catalog.hasUngroupedProjects {
                return nil
            }
            return GroupOption(id: group.id, name: group.name, runningCount: running)
        }

        return TerminalHubIndex(
            query: query,
            quick: quick,
            groups: groups,
            projectHits: projectHits,
            counts: counts,
            projectCounts: projectCounts,
            quickCounts: quickCounts,
            projectRunningCount: projectRunningCount,
            quickRunningCount: quickRunningCount,
            quickTotalCount: quickCandidates.count,
            groupOptions: catalog.hasHostGroups ? groupOptions : [],
            showsGroupHeaders: catalog.hasHostGroups,
            canCreate: allowsCreate
        )
    }

    /// The project a quick terminal targets; workspace targets have none.
    static func quickProjectID(_ target: QuickTerminalTargetWire) -> String? {
        switch target {
        case .projectRoot(let projectId, _), .worktree(let projectId, _, _):
            projectId.trimmingCharacters(in: .whitespacesAndNewlines).nilWhenBlank
        case .workspace, .unknown:
            nil
        }
    }

    /// A host path with the home directory folded to `~` and 36-char UUID
    /// workspace paths hidden.
    static func displayPath(_ path: String?) -> String? {
        QuickTerminalPresentation.displayPath(path)
    }

    private static func normalizedPath(_ path: String?) -> String? {
        guard var value = path?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
            return nil
        }
        while value.count > 1 && value.hasSuffix("/") {
            value.removeLast()
        }
        return value
    }

    private static func path(_ path: String, isInside root: String) -> Bool {
        guard root != "/", root != "~" else { return false }
        return path == root || path.hasPrefix(root + "/")
    }

    /// Reject root, home, and shallow system directories (depth <= 2, e.g.
    /// `/`, `~`, `/Users`, `/Users/<name>`, `/home/<name>`, `/tmp`, `/var`,
    /// `/private/tmp`) so home-directory shells cannot claim ports across the
    /// whole machine and global daemons cannot pollute every project card.
    nonisolated static func isSpecificWorkspacePath(_ normalizedPath: String) -> Bool {
        if normalizedPath == "/" || normalizedPath == "~" { return false }
        let components = normalizedPath.split(separator: "/", omittingEmptySubsequences: true)
        return components.count > 2
    }

    /// Match detected listening ports against one or more candidate worktree/cwd
    /// paths, deduplicated by port number and sorted ascending.
    ///
    /// Strictly one-way ownership: the listening process's `worktreePath` or
    /// `cwd` must equal or sit inside one of the specific workspace `paths`
    /// (depth > 2). Reverse matching (`root` inside `candidate`) is disallowed.
    nonisolated static func matchPorts(
        _ ports: [HostListeningPort],
        paths: [String?]
    ) -> [HostListeningPort] {
        guard !ports.isEmpty else { return [] }
        let normalizedRoots = paths.compactMap(normalizedPath).filter(isSpecificWorkspacePath)
        guard !normalizedRoots.isEmpty else { return [] }

        var byPort: [Int: HostListeningPort] = [:]
        for port in ports {
            let candidates = [normalizedPath(port.worktreePath), normalizedPath(port.cwd)]
                .compactMap { $0 }
                .filter(isSpecificWorkspacePath)
            guard !candidates.isEmpty else { continue }
            let matchesAny = normalizedRoots.contains { root in
                candidates.contains { candidate in
                    path(candidate, isInside: root)
                }
            }
            if matchesAny, byPort[port.port] == nil {
                byPort[port.port] = port
            }
        }
        return byPort.values.sorted { $0.port < $1.port }
    }

    private static func matches(_ shell: Shell, _ needle: String) -> Bool {
        guard !needle.isEmpty else { return true }
        return [
            shell.title,
            displayPath(shell.cwd) ?? "",
            shell.branch ?? "",
            shell.projectName ?? "",
            shell.groupName,
            shell.quickTitle ?? "",
        ].contains { $0.lowercased().contains(needle) }
    }

    // MARK: - Request

    /// Request that opens one listed shell.
    ///
    /// A shell a quick terminal owns is still a project/workspace PTY on the
    /// host, so it attaches like any other listed terminal.
    static func request(for shell: Shell) -> TerminalOpenRequest {
        TerminalOpenRequest(
            attach: .workspace(terminalID: shell.id),
            title: shell.title,
            cwd: shell.cwd,
            projectID: shell.projectID,
            projectName: shell.projectName
        )
    }
}

// MARK: - Catalog

/// Project and group lookup in host order.
nonisolated private struct Catalog {
    struct GroupRef {
        let id: String
        let name: String
        let projectIDs: [String]
    }

    let projects: [HostProject]
    let orderedGroups: [GroupRef]
    let hasHostGroups: Bool
    let hasUngroupedProjects: Bool
    private let groupByProject: [String: GroupRef]
    private let names: [String: String]
    private let ungrouped: GroupRef

    init(projects: [HostProject], groups: [HostProjectGroup]) {
        self.projects = projects
        var names: [String: String] = [:]
        for project in projects where names[project.id] == nil {
            let name = project.name.trimmingCharacters(in: .whitespacesAndNewlines)
            names[project.id] = name.isEmpty ? project.id : name
        }
        self.names = names

        var byProject: [String: GroupRef] = [:]
        var refs: [GroupRef] = []
        for group in groups {
            let name = group.name.trimmingCharacters(in: .whitespacesAndNewlines)
            let ref = GroupRef(id: group.id, name: name.isEmpty ? group.id : name, projectIDs: group.projectIds)
            refs.append(ref)
            // A project listed in two groups belongs to the first one.
            for id in group.projectIds where byProject[id] == nil {
                byProject[id] = ref
            }
        }
        let ungroupedProjectIDs = projects.map(\.id).filter { byProject[$0] == nil }
        let ungrouped = GroupRef(
            id: TerminalHubIndex.ungroupedID,
            name: TerminalHubIndex.ungroupedName,
            projectIDs: ungroupedProjectIDs
        )
        self.ungrouped = ungrouped
        self.groupByProject = byProject
        self.hasHostGroups = !groups.isEmpty
        self.hasUngroupedProjects = !ungroupedProjectIDs.isEmpty
        self.orderedGroups = refs + [ungrouped]
    }

    func group(for projectID: String?) -> GroupRef {
        guard let projectID, let group = groupByProject[projectID] else { return ungrouped }
        return group
    }

    func projectName(_ id: String) -> String {
        names[id] ?? id
    }

    /// Group → project → shells, in host order. Unknown project ids follow
    /// the catalog; shells with no project close the ungrouped bucket.
    func sections(
        for shells: [TerminalHubIndex.Shell],
        listeningPorts: [HostListeningPort] = []
    ) -> [TerminalHubIndex.GroupSection] {
        let projectPaths = Dictionary(projects.map { ($0.id, $0.path) }, uniquingKeysWith: { first, _ in first })
        var byProject: [String: [TerminalHubIndex.Shell]] = [:]
        var workspace: [TerminalHubIndex.Shell] = []
        for shell in shells {
            if let projectID = shell.projectID {
                byProject[projectID, default: []].append(shell)
            } else {
                workspace.append(shell)
            }
        }

        let catalogOrder = projects.map(\.id)
        var sections: [TerminalHubIndex.GroupSection] = []
        var placed = Set<String>()
        for group in orderedGroups {
            var order = group.projectIDs
            if group.id == TerminalHubIndex.ungroupedID {
                // Projects the catalog does not know still have shells.
                let unknown = byProject.keys.filter { names[$0] == nil }.sorted()
                order = catalogOrder.filter { groupByProject[$0] == nil } + unknown
            }
            var projectSections: [TerminalHubIndex.ProjectSection] = []
            for projectID in order where !placed.contains(projectID) {
                guard self.group(for: projectID).id == group.id,
                      let list = byProject[projectID], !list.isEmpty else { continue }
                placed.insert(projectID)
                let candidatePaths: [String?] = [projectPaths[projectID] ?? nil] + list.map(\.cwd)
                projectSections.append(.init(
                    id: projectID,
                    name: projectName(projectID),
                    projectID: projectID,
                    shells: list,
                    listeningPorts: TerminalHubIndex.matchPorts(listeningPorts, paths: candidatePaths)
                ))
            }
            if group.id == TerminalHubIndex.ungroupedID, !workspace.isEmpty {
                projectSections.append(.init(
                    id: TerminalHubIndex.workspaceSectionID,
                    name: TerminalHubIndex.workspaceName,
                    projectID: nil,
                    shells: workspace,
                    listeningPorts: TerminalHubIndex.matchPorts(listeningPorts, paths: workspace.map(\.cwd))
                ))
            }
            if !projectSections.isEmpty {
                sections.append(.init(id: group.id, name: group.name, projects: projectSections))
            }
        }
        return sections
    }
}

/// Copy for the terminal hub lives in its own string table, so this surface
/// ships its translations without touching the shared catalog.
nonisolated func hubText(_ key: String.LocalizationValue) -> String {
    String(localized: key, table: "TerminalHub")
}

private extension String {
    nonisolated var nilWhenBlank: String? {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
