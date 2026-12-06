import Foundation
import Testing
@testable import SeRemote

@Suite("Terminal hub index")
struct TerminalHubIndexTests {
    private func summary(
        _ id: String,
        projectId: String? = nil,
        title: String? = nil,
        cwd: String? = nil,
        branch: String? = nil,
        shell: String = "/bin/zsh"
    ) -> LiveTerminalSummary {
        LiveTerminalSummary(
            id: id,
            shell: shell,
            cwd: cwd,
            pid: 1,
            cols: 80,
            rows: 24,
            terminalScreenEngine: nil,
            conversationId: nil,
            projectId: projectId,
            title: title,
            gitBranch: branch,
            screenObservation: nil
        )
    }

    private func project(_ id: String, _ name: String, path: String? = nil, archived: Bool = false) throws -> HostProject {
        let pathField = path.map { ",\"path\":\"\($0)\"" } ?? ""
        return try JSONDecoder().decode(HostProject.self, from: Data("""
        {"id":"\(id)","name":"\(name)","liveTerminalCount":0,"isArchived":\(archived)\(pathField)}
        """.utf8))
    }

    private func group(_ id: String, _ name: String, _ projectIds: [String]) throws -> HostProjectGroup {
        let ids = projectIds.map { "\"\($0)\"" }.joined(separator: ",")
        return try JSONDecoder().decode(HostProjectGroup.self, from: Data("""
        {"id":"\(id)","name":"\(name)","projectIds":[\(ids)]}
        """.utf8))
    }

    private func quick(
        _ id: String,
        title: String,
        terminals: [String] = [],
        projectId: String? = nil,
        cwd: String = "/work"
    ) throws -> QuickTerminalRecordWire {
        let target = projectId.map {
            "{\"kind\":\"project_root\",\"projectId\":\"\($0)\",\"projectRoot\":\"/work/\($0)\"}"
        } ?? "{\"kind\":\"workspace\"}"
        let ids = terminals.map { "\"\($0)\"" }.joined(separator: ",")
        return try JSONDecoder().decode(QuickTerminalRecordWire.self, from: Data("""
        {"schemaVersion":1,"id":"\(id)","title":"\(title)","target":\(target),"cwd":"\(cwd)",
         "createdAtUtc":"2026-11-10T00:00:00Z","updatedAtUtc":"2026-11-10T00:00:00Z",
         "terminalIds":[\(ids)],"origin":"created"}
        """.utf8))
    }

    private func fixture(query: TerminalHubIndex.Query = .init(), allowsCreate: Bool = true) throws -> TerminalHubIndex {
        TerminalHubIndex.make(
            summaries: [
                summary("t-dev", projectId: "termul", title: "pnpm tauri dev", cwd: "~/project/me/termul", branch: "main"),
                summary("t-claude", projectId: "termul", title: "claude", cwd: "~/project/me/termul", branch: "main"),
                summary("t-codex", projectId: "portal", title: "codex", cwd: "~/project/dsl/dslpayment-portal", branch: "feat/login-split"),
                summary("t-portal", projectId: "portal", title: "pnpm dev", cwd: "~/project/dsl/dslpayment-portal"),
                summary("t-dmit-1", projectId: "deploy", title: "ssh dmit"),
                summary("t-dmit-2", projectId: "deploy", title: "ssh dmit"),
                summary("t-home", title: "zsh", cwd: "~"),
            ],
            projects: [
                try project("termul", "termul", path: "/Users/qs/project/me/termul"),
                try project("portal", "dslpayment-portal"),
                try project("ns", "ns-payment-control-client"),
                try project("deploy", "se-server-deploy"),
                try project("old", "legacy", archived: true),
            ],
            projectGroups: [
                try group("g-se", "Se", ["termul", "deploy"]),
                try group("g-pay", "Payments", ["portal", "ns"]),
            ],
            quickRecords: [
                try quick("q-dev", title: "Se dev", terminals: ["t-dev"], projectId: "termul"),
                try quick("q-dmit", title: "dmit", terminals: ["t-dmit-1", "t-dmit-2"], projectId: "deploy"),
                try quick("q-logs", title: "ns logs", projectId: "ns"),
            ],
            agentTerminalIDs: ["t-claude", "t-codex"],
            lastTerminalID: "t-claude",
            allowsCreate: allowsCreate,
            query: query
        )
    }

    @Test("Project groups follow host order and strictly exclude quick-owned shells")
    func groupsInHostOrderExcludeQuickShells() throws {
        let index = try fixture()
        #expect(index.showsGroupHeaders)
        #expect(index.groups.map(\.name) == ["Se", "Payments", TerminalHubIndex.ungroupedName])
        // deploy only has quick-owned shells (t-dmit-1, t-dmit-2), so it stays out of Projects.
        #expect(index.groups[0].projects.map(\.name) == ["termul"])
        #expect(index.groups[0].projects.first?.shells.map(\.id) == ["t-claude"])
        #expect(index.groups[1].projects.map(\.name) == ["dslpayment-portal"])
        #expect(index.groups[2].projects.map(\.id) == [TerminalHubIndex.workspaceSectionID])

        // Zero overlap between projectShells and quick shells.
        let projectIDs = Set(index.projectShells.map(\.id))
        let quickIDs = Set(index.quick.flatMap(\.shells).map(\.id))
        #expect(projectIDs.isDisjoint(with: quickIDs))
        #expect(projectIDs == ["t-claude", "t-codex", "t-portal", "t-home"])
        #expect(quickIDs == ["t-dev", "t-dmit-1", "t-dmit-2"])
        // Combined shells property still returns every live shell without duplicates.
        #expect(index.shells.count == 7)
    }

    @Test("Workspace quick terminal excludes matching cwd and UUID shells even without terminalIds")
    func workspaceQuickDeduplicatesByCwdAndHidesUUID() throws {
        let uuid = "44502aae-bb84-4582-b5f0-b2a348c49214"
        let wsDir = "/Users/qs/.se/workspaces/2026/08/\(uuid)"
        let index = TerminalHubIndex.make(
            summaries: [
                summary("t-sync", projectId: nil, title: uuid, cwd: wsDir, shell: "/bin/zsh"),
                summary("t-proj", projectId: "ns-req", title: "ns-req-go", cwd: "/Users/qs/ns-req-go", branch: "main"),
            ],
            projects: [try project("ns-req", "Ns-req-go", path: "/Users/qs/ns-req-go")],
            projectGroups: [try group("g-ns", "ns公司开发聚合", ["ns-req"])],
            quickRecords: [
                // Empty terminalIds simulates host race; workspace cwd still binds ownership.
                try quick(uuid, title: "数据库同步分析处理", terminals: [], projectId: nil, cwd: wsDir),
            ],
            allowsCreate: true
        )

        #expect(index.groups.map(\.name) == ["ns公司开发聚合"])
        #expect(index.projectShells.map(\.id) == ["t-proj"])
        #expect(index.quick.count == 1)

        let sync = try #require(index.quick.first)
        #expect(sync.title == "数据库同步分析处理")
        #expect(sync.liveCount == 1)
        #expect(sync.shells.map(\.id) == ["t-sync"])
        #expect(sync.shells.first?.title == "zsh")
        #expect(!sync.subtitle.contains(uuid))
        #expect(TerminalHubIndex.displayPath(wsDir) == nil)
    }

    @Test("Shell whose projectId matches a quick record id is claimed by that quick terminal")
    func quickRecordIdMatchedAsProjectId() throws {
        let uuid = "9b12f3c4-7d21-4e90-8a11-7e55d0c812ab"
        let index = TerminalHubIndex.make(
            summaries: [
                summary("t-1", projectId: uuid, title: "python3 sync.py", cwd: "/tmp/other"),
            ],
            projects: [],
            projectGroups: [],
            quickRecords: [
                try quick(uuid, title: "数据清洗脚本", terminals: [], projectId: nil, cwd: "/Users/qs/.se/workspaces/\(uuid)"),
            ]
        )
        #expect(index.groups.isEmpty)
        #expect(index.quick.first?.shells.map(\.id) == ["t-1"])
        #expect(index.quick.first?.subtitle.contains("python3 sync.py") == true)
    }

    @Test("Every owned shell is selectable under its quick terminal")
    func quickListsEachShell() throws {
        let index = try fixture()
        let dmit = try #require(index.quick.first(where: { $0.id == "q-dmit" }))
        #expect(dmit.shells.map(\.id) == ["t-dmit-1", "t-dmit-2"])
        #expect(dmit.liveCount == 2)
        #expect(dmit.projectName == "se-server-deploy")
        let logs = try #require(index.quick.first(where: { $0.id == "q-logs" }))
        #expect(!logs.isRunning)
        #expect(logs.canOpen)
    }

    @Test("Status counts cover global and per-segment running, agent and not started")
    func counts() throws {
        let index = try fixture()
        #expect(index.count(.running) == 7)
        #expect(index.count(.agent) == 2)
        #expect(index.count(.idle) == 1)
        #expect(index.count(.all) == 8)

        #expect(index.projectRunningCount == 4)
        #expect(index.quickRunningCount == 3)
        #expect(index.projectRunningCount + index.quickRunningCount == index.totalRunning)

        #expect(index.count(.all, in: .projects) == 4)
        #expect(index.count(.agent, in: .projects) == 2)
        #expect(index.count(.all, in: .quick) == 3)
        #expect(index.count(.running, in: .quick) == 2)
        #expect(index.count(.idle, in: .quick) == 1)
    }

    @Test("Agent filter keeps only shells with a live agent")
    func agentFilter() throws {
        let index = try fixture(query: .init(status: .agent))
        #expect(index.projectShells.map(\.id) == ["t-claude", "t-codex"])
        #expect(index.shells.map(\.id) == ["t-claude", "t-codex"])
        #expect(index.quick.isEmpty)
    }

    @Test("Not-started filter lists only quick terminals without a shell")
    func idleFilter() throws {
        let index = try fixture(query: .init(status: .idle))
        #expect(index.projectShells.isEmpty)
        #expect(index.shells.isEmpty)
        #expect(index.quick.map(\.id) == ["q-logs"])
    }

    @Test("Group filter narrows shells, quick terminals and counts")
    func groupFilter() throws {
        let index = try fixture(query: .init(groupID: "g-pay"))
        #expect(index.projectShells.map(\.id) == ["t-codex", "t-portal"])
        #expect(index.quick.map(\.id) == ["q-logs"])
        #expect(index.count(.running) == 2)
        #expect(index.count(.agent) == 1)
        #expect(index.groupOptions.map(\.name) == ["Se", "Payments", TerminalHubIndex.ungroupedName])
        // Group running counts reflect non-quick project shells in each group.
        #expect(index.groupOptions.map(\.runningCount) == [1, 2, 1])
    }

    @Test("Search matches project, title, cwd, branch and group names")
    func search() throws {
        let pay = try fixture(query: .init(text: "PAY"))
        #expect(pay.projectShells.map(\.id) == ["t-codex", "t-portal"])
        #expect(pay.projectHits.map(\.name) == ["dslpayment-portal", "ns-payment-control-client"])
        #expect(pay.projectHits.first?.runningCount == 2)
        #expect(pay.quick.map(\.id) == ["q-logs"])

        let branch = try fixture(query: .init(text: "login-split"))
        #expect(branch.projectShells.map(\.id) == ["t-codex"])

        let group = try fixture(query: .init(text: "se"))
        #expect(group.projectHits.contains { $0.name == "termul" && $0.groupName == "Se" })
    }

    @Test("Searching a shell title shows only that shell under its quick terminal")
    func searchInsideQuick() throws {
        let index = try fixture(query: .init(text: "tauri"))
        let dev = try #require(index.quick.first)
        #expect(dev.id == "q-dev")
        #expect(dev.shells.map(\.id) == ["t-dev"])
        #expect(index.projectShells.isEmpty)
    }

    @Test("Archived projects never appear as search hits")
    func archivedHidden() throws {
        let index = try fixture(query: .init(text: "legacy"))
        #expect(index.projectHits.isEmpty)
    }

    @Test("Without host groups there are no group headers or group filter")
    func noHostGroups() throws {
        let index = TerminalHubIndex.make(
            summaries: [summary("t1", projectId: "a")],
            projects: [try project("a", "Termul")],
            projectGroups: [],
            quickRecords: []
        )
        #expect(!index.showsGroupHeaders)
        #expect(index.groupOptions.isEmpty)
        #expect(index.groups.first?.projects.first?.name == "Termul")
    }

    @Test("A shell in a project the catalog does not know keeps its id")
    func unknownProject() {
        let index = TerminalHubIndex.make(
            summaries: [summary("t1", projectId: "ghost")],
            projects: [],
            projectGroups: [],
            quickRecords: []
        )
        #expect(index.groups.first?.projects.first?.name == "ghost")
    }

    @Test("Quick terminals without a shell cannot open when creating is denied")
    func quickDenied() throws {
        let index = try fixture(allowsCreate: false)
        #expect(index.quick.first(where: { $0.id == "q-logs" })?.canOpen == false)
        #expect(index.quick.first(where: { $0.id == "q-dev" })?.canOpen == true)
    }

    @Test("An empty host is an empty index")
    func empty() {
        let index = TerminalHubIndex.make(summaries: [], projects: [], projectGroups: [], quickRecords: [])
        #expect(index.isEmpty)
        #expect(index.isProjectsEmpty)
        #expect(index.isQuickEmpty)
        #expect(index.count(.all) == 0)
    }

    @Test("A listed shell opens its workspace terminal")
    func request() throws {
        let index = try fixture()
        let shell = try #require(index.shells.first(where: { $0.id == "t-codex" }))
        let request = TerminalHubIndex.request(for: shell)
        #expect(request.attach == .workspace(terminalID: "t-codex"))
        #expect(request.projectName == "dslpayment-portal")
        #expect(shell.groupName == "Payments")
    }

    // MARK: - Workbench strip

    @Test("The strip lists every live shell across projects and quick terminals without duplicates")
    func stripListsEveryShell() throws {
        let index = try fixture()
        let strip = index.strip(activeTerminalID: "t-claude")

        #expect(strip.map(\.id) == ["t-claude", "t-codex", "t-portal", "t-home", "t-dev", "t-dmit-1", "t-dmit-2"])
        #expect(strip.map(\.title) == ["claude", "codex", "pnpm dev", "zsh", "pnpm tauri dev", "ssh dmit", "ssh dmit"])
        #expect(strip.map(\.projectLabel) == [
            "termul", "dslpayment-portal", "dslpayment-portal", nil, "termul", "se-server-deploy", "se-server-deploy",
        ])
        #expect(strip.map(\.isActive) == [true, false, false, false, false, false, false])
    }

    @Test("The strip is built from the index it is given; the shell passes an unfiltered one")
    func stripFollowsItsIndex() throws {
        let filtered = try fixture(query: .init(text: "codex", status: .agent))
        #expect(filtered.shells.map(\.id) == ["t-codex"])
        #expect(filtered.strip(activeTerminalID: "t-dev").map(\.id) == ["t-codex"])

        let unfiltered = try fixture()
        #expect(unfiltered.strip(activeTerminalID: "t-dev").filter(\.isActive).map(\.id) == ["t-dev"])
    }

    @Test("A project label prints once per run of shells in that project")
    func stripProjectLabelPerRun() throws {
        let strip = try fixture().strip(activeTerminalID: nil)
        let shows = strip.indices.map { TerminalHubIndex.stripShowsProjectLabel(at: $0, items: strip) }

        #expect(shows == [true, true, false, false, true, true, false])
        #expect(TerminalHubIndex.stripShowsProjectLabel(at: strip.count, items: strip) == false)
    }

    @Test("A shell with no title or UUID title falls back cleanly")
    func stripTitleFallsBackToCwdOrQuickTitle() {
        let shell = TerminalHubIndex.Shell(
            id: "t1", title: "  ", cwd: "~/project/dsl/dslpayment-portal", branch: nil,
            projectID: "portal", projectName: "dslpayment-portal", groupID: "g", groupName: "Payments",
            hasAgent: false, quickID: nil, quickTitle: nil, isLast: false
        )
        #expect(TerminalHubIndex.stripTitle(shell) == "dslpayment-portal")
        #expect(TerminalHubIndex.stripTitle(shell.copyTitle("zsh")) == "zsh")

        let uuidShell = TerminalHubIndex.Shell(
            id: "t2",
            title: "44502aae-bb84-4582-b5f0-b2a348c49214",
            cwd: "/Users/qs/.se/workspaces/2026/08/44502aae-bb84-4582-b5f0-b2a348c49214",
            branch: nil,
            projectID: nil,
            projectName: nil,
            groupID: TerminalHubIndex.ungroupedID,
            groupName: TerminalHubIndex.ungroupedName,
            hasAgent: false,
            quickID: "44502aae-bb84-4582-b5f0-b2a348c49214",
            quickTitle: "数据库同步分析处理",
            isLast: false
        )
        #expect(TerminalHubIndex.stripTitle(uuidShell) == "数据库同步分析处理")
        #expect(TerminalHubIndex.stripProjectLabel(uuidShell) == "数据库同步分析处理")
    }

    @Test("A blank project name yields no strip label")
    func stripBlankProjectLabel() {
        let shell = TerminalHubIndex.Shell(
            id: "t1", title: "zsh", cwd: nil, branch: nil,
            projectID: "p", projectName: "   ", groupID: "g", groupName: "G",
            hasAgent: false, quickID: nil, quickTitle: nil, isLast: false
        )
        #expect(TerminalHubIndex.stripProjectLabel(shell) == nil)
    }
}

private extension TerminalHubIndex.Shell {
    func copyTitle(_ title: String) -> TerminalHubIndex.Shell {
        TerminalHubIndex.Shell(
            id: id, title: title, cwd: cwd, branch: branch, projectID: projectID,
            projectName: projectName, groupID: groupID, groupName: groupName,
            hasAgent: hasAgent, quickID: quickID, quickTitle: quickTitle, isLast: isLast
        )
    }
}

@Suite("New terminal catalog")
struct NewTerminalCatalogTests {
    private func project(_ id: String, _ name: String, path: String? = nil, archived: Bool = false) throws -> HostProject {
        let pathField = path.map { ",\"path\":\"\($0)\"" } ?? ""
        return try JSONDecoder().decode(HostProject.self, from: Data("""
        {"id":"\(id)","name":"\(name)","liveTerminalCount":0,"isArchived":\(archived)\(pathField)}
        """.utf8))
    }

    private func group(_ id: String, _ name: String, _ projectIds: [String]) throws -> HostProjectGroup {
        let ids = projectIds.map { "\"\($0)\"" }.joined(separator: ",")
        return try JSONDecoder().decode(HostProjectGroup.self, from: Data("""
        {"id":"\(id)","name":"\(name)","projectIds":[\(ids)]}
        """.utf8))
    }

    private func projects() throws -> [HostProject] {
        [
            try project("termul", "termul", path: "/Users/qs/project/me/termul"),
            try project("portal", "dslpayment-portal", path: "/work/dsl/portal"),
            try project("ns", "ns-payment-control-client"),
            try project("misc", "scratch"),
            try project("old", "legacy", archived: true),
        ]
    }

    @Test("Recent projects lead, then host groups, then ungrouped")
    func groupedSections() throws {
        let sections = NewTerminalCatalog.sections(
            projects: try projects(),
            groups: [try group("g-pay", "Payments", ["portal", "ns"]), try group("g-se", "Se", ["termul"])],
            recentProjectIDs: ["ns", "old", "gone"],
            runningByProject: ["portal": 2]
        )
        #expect(sections.map(\.kind) == [.recent, .group, .group, .group])
        #expect(sections[0].items.map(\.id) == ["ns"])
        #expect(sections[1].title == "Payments")
        #expect(sections[1].items.map(\.id) == ["portal", "ns"])
        #expect(sections[1].items.first?.runningCount == 2)
        #expect(sections[2].items.map(\.id) == ["termul"])
        #expect(sections[3].items.map(\.id) == ["misc"])
    }

    @Test("Without host groups the projects are one flat section")
    func flat() throws {
        let sections = NewTerminalCatalog.sections(projects: try projects(), groups: [], recentProjectIDs: [])
        #expect(sections.map(\.kind) == [.all])
        #expect(sections[0].items.count == 4)
    }

    @Test("Search flattens and ranks name hits before path or group hits")
    func search() throws {
        let sections = NewTerminalCatalog.sections(
            projects: try projects(),
            groups: [try group("g-pay", "Payments", ["portal", "ns"])],
            recentProjectIDs: ["termul"],
            query: "pay"
        )
        #expect(sections.map(\.kind) == [.results])
        #expect(sections[0].items.map(\.id) == ["portal", "ns"])
        #expect(sections[0].items.first?.groupName == "Payments")

        let path = NewTerminalCatalog.sections(projects: try projects(), groups: [], recentProjectIDs: [], query: "/me/")
        #expect(path.first?.items.map(\.id) == ["termul"])

        let none = NewTerminalCatalog.sections(projects: try projects(), groups: [], recentProjectIDs: [], query: "zzz")
        #expect(none.isEmpty)
    }

    @Test("Recent projects move to the front without duplicates")
    func recentOrder() {
        let ids = TerminalRecentProjects.updated(["a", "b", "c"], with: "b")
        #expect(ids == ["b", "a", "c"])
        #expect(TerminalRecentProjects.updated(ids, with: "  ") == ids)
        let many = (0..<20).reduce([String]()) { TerminalRecentProjects.updated($0, with: "p\($1)") }
        #expect(many.count == TerminalRecentProjects.limit)
        #expect(many.first == "p19")
    }
}
