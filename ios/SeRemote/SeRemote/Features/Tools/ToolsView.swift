import SwiftUI

/// Shared route content used by the hub stack and the command palette.
///
/// Plugins is deliberately not rendered here: it is a first-class tab with one
/// persistent `WKWebView`, and every entry point selects that tab instead of
/// mounting a second live page.
struct WorkspaceToolDestinationView: View {
    let session: WorkspaceSession
    let destination: ToolDestination
    var onOpenFile: () -> Void = {}

    @ViewBuilder
    var body: some View {
        Group {
            switch destination {
            case .git: GitFeatureView(session: session)
            case .scheduledTasks: ScheduledTasksFeatureView(session: session)
            case .search: SearchFeatureView(session: session, onOpenFile: onOpenFile)
            case .screenText: ScreenFeatureView(session: session)
            case .plugins:
                NocturneEmptyState(
                    systemImage: "puzzlepiece.extension",
                    title: String(localized: "Plugins"),
                    icon: .plugins
                )
                .padding(NocturneToolMetrics.gutter)
            }
        }
        .toolbar(.visible, for: .navigationBar)
    }
}

enum ToolDestination: String, CaseIterable, Identifiable, Hashable {
    case git, scheduledTasks, search, screenText, plugins
    var id: String { rawValue }

    /// 工具 lists the prototype's four terminal-scoped tiles followed by the
    /// host-scoped 插件 entry:
    /// 更改 / 定时任务 / 搜索 / 屏幕 / 插件.
    ///
    /// Quick terminals live in 终端 and the desktop is reached from the 屏幕
    /// page and the terminal panel, so neither is a tool destination any more.
    /// Plugins is the one entry that does not follow a terminal: it runs the
    /// desktop's plugin host in the remote-access web app.
    static var hubCases: [ToolDestination] { allCases }

    var title: String {
        switch self {
        case .git: String(localized: "Git")
        case .scheduledTasks: String(localized: "Scheduled tasks")
        case .search: String(localized: "Search")
        case .screenText: String(localized: "Host screen text")
        case .plugins: String(localized: "Plugins")
        }
    }
    var icon: SeIcon {
        switch self {
        case .git: .git
        case .scheduledTasks: .clock
        case .search: .search
        case .screenText: .textview
        case .plugins: .plugins
        }
    }
    var detail: String {
        switch self {
        case .git: String(localized: "Read-only changes, diffs and history.")
        case .scheduledTasks: String(localized: "Schedules and run history.")
        case .search: String(localized: "Find text in this workspace.")
        case .screenText: String(localized: "Read a terminal text snapshot.")
        case .plugins: String(localized: "Desktop plugins")
        }
    }
}
