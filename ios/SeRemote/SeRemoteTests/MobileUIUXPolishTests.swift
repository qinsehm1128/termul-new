import Foundation
import Testing
@testable import SeRemote

/// Item #4 — mobile UI/UX polish rules that must stay true as pure logic:
/// no duplicated status text, no false empty states, no misleading labels.
@Suite("Mobile UI/UX polish")
struct MobileUIUXPolishTests {
    // MARK: - Conversations row meta

    @Test("Conversation meta joins agent and project without repeating status text")
    func conversationRowMetaFormatsAgentAndProject() {
        #expect(ConversationsScreen.rowMeta(agent: "Claude Code", project: "termul") == "Claude Code · termul")
    }

    @Test("Conversation meta omits the agent when it is empty")
    func conversationRowMetaHandlesEmptyAgent() {
        #expect(ConversationsScreen.rowMeta(agent: "", project: "termul") == "termul")
        #expect(ConversationsScreen.rowMeta(agent: "   ", project: "termul") == "termul")
    }

    @Test("Conversation meta never contains a status word")
    func conversationRowMetaNeverDuplicatesStatus() {
        // The status ("Ready"/"Running"/…) renders in SeSessionRow.trailing;
        // the meta line must stay free of it even for well-known words.
        let meta = ConversationsScreen.rowMeta(agent: "Claude Code", project: "termul")
        #expect(!meta.contains("Ready"))
        #expect(!meta.contains("Running"))
        #expect(!meta.contains("· ·"))
    }

    // MARK: - Initial-load state

    @Test("Hub reports loading while idle/loading with no summaries yet")
    func hubIsLoadingBeforeFirstHostAnswer() {
        #expect(TerminalsHubScreen.isLoading(state: .idle, summaryCount: 0))
        #expect(TerminalsHubScreen.isLoading(state: .loading, summaryCount: 0))
    }

    @Test("Hub stops loading once the host answered, even with an empty list")
    func hubIsLoadedAfterHostAnswer() {
        #expect(!TerminalsHubScreen.isLoading(state: .empty, summaryCount: 0))
        #expect(!TerminalsHubScreen.isLoading(state: .loaded, summaryCount: 0))
        #expect(!TerminalsHubScreen.isLoading(state: .loaded, summaryCount: 2))
        #expect(!TerminalsHubScreen.isLoading(state: .failed("boom"), summaryCount: 0))
    }

    @Test("Settings is modal and cannot become a native TabView selection")
    func settingsIsOutsideTheTabSelectionDomain() {
        #expect(SidebarDestination(rawValue: "settings") == nil)
        #expect(SidebarDestination.allCases == SidebarDestination.primary)
    }
}
