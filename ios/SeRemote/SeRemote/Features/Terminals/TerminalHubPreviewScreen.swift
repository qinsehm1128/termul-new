#if DEBUG
import SwiftUI

/// DEBUG-only visual fixture for the terminal hub, so the layout can be
/// checked on a simulator without a paired host.
///
/// Launch with `-SeTerminalHubPreview` (or legacy `-SeHubPreview`); optional
/// `-SeTerminalHubTab projects|quick`, `-SeHubQuery <text>`,
/// `-SeHubStatus all|running|agent|idle`, `-SeHubGroup <group id>` and
/// `-SeHubSwitcher` (renders the in-terminal switcher with a selected shell).
struct TerminalHubPreviewScreen: View {
    @State private var query: TerminalHubIndex.Query
    private let switcher: Bool
    private let themeMode: SeThemeMode

    @Environment(\.sePalette) private var envPalette

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        func value(_ flag: String) -> String? {
            guard let i = arguments.firstIndex(of: flag), arguments.indices.contains(i + 1) else { return nil }
            return arguments[i + 1]
        }
        let tabRaw = value("-SeTerminalHubTab") ?? value("-SeHubTab")
        let segment = tabRaw.flatMap(TerminalHubIndex.Segment.init(rawValue:)) ?? .projects
        _query = State(initialValue: TerminalHubIndex.Query(
            text: value("-SeHubQuery") ?? "",
            status: value("-SeHubStatus").flatMap(TerminalHubIndex.StatusFilter.init(rawValue:)) ?? .all,
            groupID: value("-SeHubGroup"),
            segment: segment
        ))
        switcher = arguments.contains("-SeHubSwitcher")
        themeMode = value("-SeHubTheme") == "day" ? .day : .night
    }

    static var isRequested: Bool {
        let args = ProcessInfo.processInfo.arguments
        return args.contains("-SeTerminalHubPreview") || args.contains("-SeHubPreview")
    }

    var body: some View {
        let index = Self.index(query: query)
        let palette = themeMode.palette
        TerminalHubView(
            index: index,
            query: $query,
            selectedTerminalID: switcher ? "t-dev" : nil,
            actions: TerminalHubActions(
                openShell: { _ in }, openQuick: { _ in }, newTerminal: {}, newTerminalInProject: { _ in },
                renameQuick: { _ in }, closeQuick: { _ in }, deleteQuick: { _ in }, closeShell: { _ in },
                refresh: {}
            )
        ) {
            if switcher {
                Text(verbatim: hubText("Switch terminal"))
                    .font(SeNocturneType.font(17, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .padding(.top, 16)
            } else {
                HStack(alignment: .center, spacing: 12) {
                    Text(verbatim: hubText("Terminals"))
                        .font(SeNocturneType.font(26, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                    if index.totalRunning > 0 {
                        HStack(spacing: 6) {
                            Circle().fill(palette.live).frame(width: 7, height: 7)
                            Text(verbatim: "\(index.totalRunning)")
                                .font(SeNocturneType.font(12.5, weight: .semibold, mono: true))
                                .foregroundStyle(palette.live)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(palette.liveSubtle, in: Capsule(style: .continuous))
                        .overlay {
                            Capsule(style: .continuous)
                                .strokeBorder(palette.live.opacity(0.28), lineWidth: 1)
                        }
                    }
                }
                .padding(.top, 14)
            }
        }
        .seThemeMode(themeMode)
        .preferredColorScheme(themeMode.colorScheme)
    }

    static func index(query: TerminalHubIndex.Query) -> TerminalHubIndex {
        func summary(
            _ id: String,
            _ project: String?,
            _ title: String,
            _ cwd: String,
            _ branch: String? = nil,
            shell: String = "/bin/zsh"
        ) -> LiveTerminalSummary {
            LiveTerminalSummary(
                id: id, shell: shell, cwd: cwd, pid: 1, cols: 80, rows: 24,
                terminalScreenEngine: nil, conversationId: nil, projectId: project,
                title: title, gitBranch: branch, screenObservation: nil
            )
        }
        func decode<T: Decodable>(_ json: String) -> T {
            // swiftlint:disable:next force_try
            try! JSONDecoder().decode(T.self, from: Data(json.utf8))
        }
        let projects: [HostProject] = decode("""
        [{"id":"ns-req-go","name":"Ns-req-go","path":"/Users/qs/ns-req-go","liveTerminalCount":1},
         {"id":"termul","name":"Termul","path":"/Users/qs/project/me/termul","liveTerminalCount":3},
         {"id":"qin","name":"qin-code","path":"/Users/qs/project/qs/qin-code","liveTerminalCount":1},
         {"id":"portal","name":"dslpayment-portal","path":"/Users/qs/project/dsl/dslpayment-portal","liveTerminalCount":2},
         {"id":"deploy","name":"se-server-deploy","path":"/Users/qs/project/ops/se-server-deploy","liveTerminalCount":2},
         {"id":"ns","name":"ns-payment-control-client","path":"/Users/qs/project/ns/ns-payment-control-client","liveTerminalCount":0}]
        """)
        let groups: [HostProjectGroup] = decode("""
        [{"id":"g-ns","name":"ns公司开发聚合","projectIds":["ns-req-go","portal","ns"]},
         {"id":"g-qs","name":"Qs","projectIds":["termul","qin","deploy"]}]
        """)
        let syncUUID = "44502aae-bb84-4582-b5f0-b2a348c49214"
        let cleanUUID = "9b12f3c4-7d21-4e90-8a11-7e55d0c812ab"
        let scratchUUID = "c3d9810e-51ab-4f02-9287-3a1bc77d9901"
        let records: [QuickTerminalRecordWire] = decode("""
        [{"schemaVersion":2,"id":"\(syncUUID)","title":"数据库同步分析处理","target":{"kind":"workspace"},
          "cwd":"/Users/qs/.se/workspaces/2026/08/\(syncUUID)","createdAtUtc":"x","updatedAtUtc":"x","terminalIds":["t-sync"],"origin":"created"},
         {"schemaVersion":2,"id":"\(cleanUUID)","title":"数据清洗脚本","target":{"kind":"workspace"},
          "cwd":"/Users/qs/.se/workspaces/2026/08/\(cleanUUID)","createdAtUtc":"x","updatedAtUtc":"x","terminalIds":["t-clean"],"origin":"created"},
         {"schemaVersion":2,"id":"q-dmit","title":"dmit","target":{"kind":"project_root","projectId":"deploy","projectRoot":"/Users/qs/project/ops/se-server-deploy"},
          "cwd":"/Users/qs/project/ops/se-server-deploy","createdAtUtc":"x","updatedAtUtc":"x","terminalIds":["t-dmit-1","t-dmit-2"],"origin":"created"},
         {"schemaVersion":2,"id":"q-logs","title":"ns logs","target":{"kind":"project_root","projectId":"ns","projectRoot":"/Users/qs/project/ns/ns-payment-control-client"},
          "cwd":"/Users/qs/project/ns/ns-payment-control-client","createdAtUtc":"x","updatedAtUtc":"x","terminalIds":[],"origin":"created"},
         {"schemaVersion":2,"id":"\(scratchUUID)","title":"临时排查","target":{"kind":"workspace"},
          "cwd":"/Users/qs/.se/workspaces/2026/08/\(scratchUUID)","createdAtUtc":"x","updatedAtUtc":"x","terminalIds":[],"origin":"created"}]
        """)
        return TerminalHubIndex.make(
            summaries: [
                // Single-terminal project (name matches shell title -> merged cleanly with no duplicate text)
                summary("t-ns-req", "ns-req-go", "ns-req-go", "/Users/qs/ns-req-go", "main"),
                // Multi-terminal project (2 terminals + Agent badge)
                summary("t-codex", "portal", "codex", "/Users/qs/project/dsl/dslpayment-portal", "feat/login-split"),
                summary("t-portal", "portal", "pnpm dev", "/Users/qs/project/dsl/dslpayment-portal", "feat/login-split"),
                // Multi-terminal project (3 terminals in Termul)
                summary("t-dev", "termul", "pnpm tauri dev", "/Users/qs/project/me/termul", "main"),
                summary("t-claude", "termul", "claude", "/Users/qs/project/me/termul", "main"),
                summary("t-zsh", "termul", "zsh", "/Users/qs/project/me/termul/ios/SeRemote", "main"),
                // Single-terminal project with distinct command
                summary("t-cargo", "qin", "cargo test -p qin-core", "/Users/qs/project/qs/qin-code", "main"),
                // Quick-terminal-owned shells (must be excluded from Projects tab & UUID hidden)
                summary("t-sync", nil, syncUUID, "/Users/qs/.se/workspaces/2026/08/\(syncUUID)"),
                summary("t-clean", nil, "python3 clean.py", "/Users/qs/.se/workspaces/2026/08/\(cleanUUID)"),
                summary("t-dmit-1", "deploy", "ssh dmit", "/Users/qs/project/ops/se-server-deploy"),
                summary("t-dmit-2", "deploy", "htop", "/Users/qs/project/ops/se-server-deploy"),
            ],
            projects: projects,
            projectGroups: groups,
            quickRecords: records,
            agentTerminalIDs: ["t-claude", "t-codex"],
            agentSignalsByTerminal: [
                "t-claude": .needsYou,
                "t-codex": .working,
                "t-cargo": .doneUnread,
            ],
            listeningPorts: [
                HostListeningPort(
                    port: 5173,
                    pid: 4210,
                    processName: "vite",
                    cwd: "/Users/qs/project/me/termul",
                    worktreePath: "/Users/qs/project/me/termul",
                    url: "http://localhost:5173",
                    protocolName: "http"
                ),
                HostListeningPort(
                    port: 3000,
                    pid: 4312,
                    processName: "node",
                    cwd: "/Users/qs/project/dsl/dslpayment-portal",
                    worktreePath: "/Users/qs/project/dsl/dslpayment-portal",
                    url: "http://localhost:3000",
                    protocolName: "http"
                ),
            ],
            allowsCreate: true,
            query: query
        )
    }
}
#endif
