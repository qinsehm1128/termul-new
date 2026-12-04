import Foundation
import Testing
@testable import SeRemote

/// Resolve a catalog key the same way the app does, so label assertions stay
/// locale-independent.
private func L(_ key: String) -> String {
    String(localized: String.LocalizationValue(stringLiteral: key))
}

@Suite("IA shell navigation")
struct IAShellNavigationTests {
    @Test func primarySectionsShareOneOrderAcrossTabsRailAndDrawer() {
        #expect(SidebarDestination.primary == [.terminals, .conversations, .remoteControl, .plugins, .tools])
        #expect(SidebarDestination.primary.map(\.title) == [L("Terminals"), L("Conversations"), L("Remote Control"), L("Plugins"), L("Tools")])
        #expect(SidebarDestination.primary.map(\.icon.rawValue) == ["terminal", "chat", "desktop", "plugins", "folder"])
        #expect(SidebarDestination.remoteControl.systemImage == "desktopcomputer")
        #expect(SidebarDestination.plugins.systemImage == "puzzlepiece.extension.fill")
    }

    @Test func toolHubKeepsThePrototypeFourTiles() {
        let hub = ToolDestination.hubCases
        // 更改 / 定时任务 / 搜索 / 文字快照 / 插件, in that order.
        #expect(hub.map(\.rawValue) == ["git", "scheduledTasks", "search", "screenText", "plugins"])
        #expect(hub.count == 5)
        // The grid is the whole destination list now.
        #expect(hub == ToolDestination.allCases)
        #expect(hub.map(\.title).allSatisfy { !$0.isEmpty })
        // Quick terminals live in Terminals and the desktop lives in Remote Control.
        #expect(!hub.map(\.rawValue).contains("quickTerminals"))
        #expect(!hub.map(\.rawValue).contains("desktop"))
    }

    @Test func toolHubUsesNocturneGlyphs() {
        #expect(ToolDestination.hubCases.map(\.icon) == [.git, .clock, .search, .textview, .plugins])
    }

    @Test func toolsExposeTextSnapshotNotRemoteControl() {
        #expect(ToolDestination.screenText.title == L("Text snapshot"))
        #expect(!ToolDestination.hubCases.map(\.rawValue).contains("remoteControl"))
    }

    @Test func remoteTabKeepsMountedWorkbenchAndOwnsOfflinePresentation() {
        var state = ShellNavigationState()
        let request = TerminalOpenRequest(attach: .workspace(terminalID: "live"), title: "zsh", cwd: "/repo")
        state.open(request)
        state.select(.remoteControl)
        #expect(state.workbench && !state.workbenchVisible)
        #expect(state.openRequest == request)
        #expect(state.showsConnectedShell(established: true, phase: .failed("offline"), recovering: false))
        #expect(state.showsConnectedShell(established: true, phase: .connecting, recovering: false))
        #expect(!state.showsConnectedShell(established: false, phase: .connecting, recovering: false))
        #expect(!state.showsConnectedShell(established: true, phase: .revoked, recovering: false))
        state.select(.terminals)
        #expect(state.workbenchVisible && state.openRequest == request)
        #expect(!state.showsConnectedShell(established: true, phase: .failed("offline"), recovering: false))
        #expect(state.showsConnectedShell(established: true, phase: .connecting, recovering: true))
    }

    @MainActor @Test func remoteDesktopOpensOnlyForSessionAndRetainsItsTransportAcrossPauses() async throws {
        let url = try #require(URL(string: "http://127.0.0.1:1"))
        let session = WorkspaceSession(accessURL: url, bearer: "fixture")
        let socket = session.desktopSocket
        defer { session.stop() }
        session.phase = .connected
        var navigation = ShellNavigationState()
        let unopened = socket.transportGeneration

        func syncVisibility(obscured: Bool = false) async {
            await session.setRemoteControlVisible(navigation.remoteSessionVisible(
                allowed: true, supported: true, phase: session.phase,
                obscured: obscured || session.isBackgrounded
            ))
        }

        navigation.select(.remoteControl)
        await syncVisibility()
        #expect(!socket.isOpen && !socket.isVisible)
        #expect(socket.transportGeneration == unopened)

        navigation.remoteShowsSession = true
        await syncVisibility()
        let opened = socket.transportGeneration
        #expect(opened == unopened + 1)
        #expect(socket.isOpen && socket.isVisible)

        // Terminal and text snapshots live in other primary destinations.
        for destination: SidebarDestination in [.terminals, .tools] {
            navigation.select(destination)
            await syncVisibility()
            #expect(socket.isOpen && !socket.isVisible)
            #expect(socket.transportGeneration == opened)
            navigation.select(.remoteControl)
            await syncVisibility()
            #expect(socket.isOpen && socket.isVisible)
            #expect(socket.transportGeneration == opened)
        }

        // Covering the page with Settings pauses, rather than closing, too.
        await syncVisibility(obscured: true)
        #expect(socket.isOpen && !socket.isVisible)
        await syncVisibility()
        #expect(socket.isOpen && socket.isVisible)
        #expect(socket.transportGeneration == opened)

        navigation.remoteShowsSession = false
        await syncVisibility()
        #expect(socket.isOpen && !socket.isVisible)
        session.handleScene(isBackground: true)
        session.handleScene(isBackground: false)
        await syncVisibility()
        #expect(socket.isOpen && !socket.isVisible)
        #expect(socket.transportGeneration == opened)

        navigation.remoteShowsSession = true
        await syncVisibility()
        #expect(socket.isOpen && socket.isVisible)
        #expect(socket.transportGeneration == opened)

        session.disconnectRemoteControl()
        let closed = socket.transportGeneration
        #expect(!socket.isOpen && !socket.isVisible)
        #expect(closed > opened)
        navigation.remoteShowsSession = false
        await syncVisibility()
        #expect(socket.transportGeneration == closed)
    }

    @Test func remoteSessionVisibilityRequiresAReadyAuthorizedUnobscuredPage() {
        var navigation = ShellNavigationState(destination: .remoteControl)
        navigation.remoteShowsSession = true
        #expect(navigation.remoteSessionVisible(allowed: true, supported: true, phase: .connected, obscured: false))
        #expect(!navigation.remoteSessionVisible(allowed: false, supported: true, phase: .connected, obscured: false))
        #expect(!navigation.remoteSessionVisible(allowed: true, supported: false, phase: .connected, obscured: false))
        #expect(!navigation.remoteSessionVisible(allowed: true, supported: nil, phase: .connected, obscured: false))
        #expect(!navigation.remoteSessionVisible(allowed: true, supported: true, phase: .connecting, obscured: false))
        #expect(!navigation.remoteSessionVisible(allowed: true, supported: true, phase: .revoked, obscured: false))
        #expect(!navigation.remoteSessionVisible(allowed: true, supported: true, phase: .connected, obscured: true))
    }

    @Test func hiddenTerminalResumeDoesNotReplaceRemoteHostIntentSelection() {
        var state = ShellNavigationState(destination: .remoteControl)
        let request = TerminalOpenRequest(attach: .workspace(terminalID: "last"), title: "zsh", cwd: "/repo")
        state.open(request, selectingDestination: false)
        #expect(state.destination == .remoteControl && !state.workbenchVisible)
        state.select(.terminals)
        #expect(state.workbenchVisible && state.openRequest == request)
    }

    @MainActor @Test func remoteHostIntentCannotBeConsumedByAnotherWorkspace() throws {
        let activeURL = try #require(URL(string: "https://first.example.test"))
        let otherURL = try #require(URL(string: "https://second.example.test"))
        var active = RemoteLink(accessURL: activeURL)
        active.hostId = "first-host"
        var other = RemoteLink(accessURL: otherURL)
        other.hostId = "second-host"
        let store = ConnectionStore()
        store.activeLink = active

        store.connectForRemoteControl(to: active)
        #expect(store.activeLink == active)
        #expect(!store.takeRemoteControlHostIntent(for: other))
        #expect(store.takeRemoteControlHostIntent(for: active))
        #expect(!store.takeRemoteControlHostIntent(for: active))

        store.connectForRemoteControl(to: active)
        store.openTerminalDestination(TerminalRoute(hostID: active.stableHostID, terminalID: "live"))
        #expect(!store.takeRemoteControlHostIntent(for: active))
        #expect(store.takePendingTerminalRoute()?.terminalID == "live")
    }

    @Test func conversationListIsACPOnly() {
        let entries = LivePresentation.conversations(
            [makeConversation(id: "a", created: "2026-11-09T05:00:00.000Z")],
            activeConversationID: nil,
            agent: nil,
            isRunning: false,
            needsAttention: false
        )
        #expect(entries.count == 1)
        #expect(entries[0].id == "a")
        // No project or terminal row id can appear: the projection only accepts
        // HostConversation values.
        #expect(!entries[0].id.hasPrefix("project:"))
        #expect(!entries[0].id.hasPrefix("agent:"))
    }

    @Test func activeOrStreamingComesFirstThenRecent() {
        let conversations = [
            makeConversation(id: "recent", created: "2026-11-09T05:30:00.000Z"),
            makeConversation(id: "older", created: "2026-11-08T05:00:00.000Z"),
            makeConversation(id: "active", created: "2026-11-07T05:00:00.000Z"),
        ]
        let entries = LivePresentation.conversations(
            conversations,
            activeConversationID: "active",
            agent: "claude-code",
            isRunning: true,
            needsAttention: false
        )
        #expect(entries.map(\.id) == ["active", "recent", "older"])
        #expect(entries[0].status == .running)
        #expect(entries[0].isActiveOrStreaming)
        #expect(entries[0].agent == "Claude Code")
    }

    @Test func needsAttentionBeatsRecentOrdering() {
        let conversations = [
            makeConversation(id: "recent", created: "2026-11-09T05:30:00.000Z"),
            makeConversation(id: "waiting", created: "2026-11-01T05:00:00.000Z"),
        ]
        let entries = LivePresentation.conversations(
            conversations,
            activeConversationID: "waiting",
            agent: "qin-code",
            isRunning: false,
            needsAttention: true
        )
        #expect(entries.map(\.id) == ["waiting", "recent"])
        #expect(entries[0].status == .needsYou)
        #expect(entries[0].needsAttention)
        #expect(entries[0].statusText == L("Waiting for you"))
    }

    @Test func deletedConversationsAreHidden() {
        var deleted = makeConversation(id: "gone", created: "2026-11-09T05:00:00.000Z")
        deleted.lifecycleState = "deleted"
        let entries = LivePresentation.conversations(
            [deleted, makeConversation(id: "keep", created: nil)],
            activeConversationID: nil,
            agent: nil,
            isRunning: false,
            needsAttention: false
        )
        #expect(entries.map(\.id) == ["keep"])
    }

    @Test func undatedConversationsKeepHostOrderAfterDatedOnes() {
        let conversations = [
            makeConversation(id: "undated-1", created: nil),
            makeConversation(id: "dated", created: "2026-11-09T05:00:00.000Z"),
            makeConversation(id: "undated-2", created: nil),
        ]
        let entries = LivePresentation.conversations(
            conversations,
            activeConversationID: nil,
            agent: nil,
            isRunning: false,
            needsAttention: false
        )
        #expect(entries.map(\.id) == ["dated", "undated-1", "undated-2"])
    }

    private func makeConversation(id: String, created: String?) -> HostConversation {
        HostConversation(
            conversationId: id,
            title: "Session \(id)",
            workspaceCwd: "/work/\(id)",
            createdAtUtc: created,
            lifecycleState: "ready",
            lastSeq: 1,
            projectAttachment: ConversationProjectAttachment(projectId: "p-\(id)", projectPathSnapshot: nil),
            executionTarget: nil
        )
    }
}
