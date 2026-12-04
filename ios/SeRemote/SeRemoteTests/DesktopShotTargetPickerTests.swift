import CoreGraphics
import Foundation
import Testing
@testable import SeRemote

@Suite("Desktop shot target picker")
struct DesktopShotTargetPickerTests {
    private let terminals = [
        DesktopShotTargetPickerModel.TerminalRow(id: "t-a", title: "zsh", cwd: "/repo", projectLabel: "main"),
        DesktopShotTargetPickerModel.TerminalRow(id: "t-b", title: "claude", cwd: "/repo", projectLabel: "main"),
    ]
    private let agents = [
        DesktopShotTargetPickerModel.AgentRow(terminalID: "t-b", agentID: "claude", sessionID: "s-1", cwd: "/repo"),
    ]
    private let conversations = [
        DesktopShotTargetPickerModel.ConversationRow(id: "c-1", title: "Refactor paste"),
    ]

    private var targets: [DesktopShotTargetChoice] {
        DesktopShotTargetPickerModel.targets(
            terminals: terminals, liveAgents: agents, conversations: conversations, currentTerminalID: "t-b"
        )
    }

    @Test("Current terminal is preselected only while it is still live")
    func defaultPrefersLiveCurrentTerminal() {
        let pick = DesktopShotTargetPickerModel.defaultTarget(in: targets, currentTerminalID: "t-a", preferAgentDraft: false)
        #expect(pick?.kind == .terminal(id: "t-a"))
        #expect(pick?.isCurrent == true)
    }

    @Test("A live CLI agent on the current terminal is preferred over the raw PTY")
    func defaultPrefersAgentDraftOnCurrentTerminal() {
        let pick = DesktopShotTargetPickerModel.defaultTarget(in: targets, currentTerminalID: "t-b", preferAgentDraft: true)
        guard case let .cliAgent(terminalID, agentID, sessionID) = pick?.kind else {
            Issue.record("expected a CLI agent target")
            return
        }
        #expect(terminalID == "t-b")
        #expect(agentID == "claude")
        #expect(sessionID == "s-1")
    }

    @Test("Without an agent preference the raw PTY on the current terminal is chosen")
    func defaultFallsBackToTerminal() {
        let pick = DesktopShotTargetPickerModel.defaultTarget(in: targets, currentTerminalID: "t-b", preferAgentDraft: false)
        #expect(pick?.kind == .terminal(id: "t-b"))
    }

    @Test("A vanished current terminal is never auto-redirected to another target")
    func defaultNeverRedirects() {
        #expect(DesktopShotTargetPickerModel.defaultTarget(in: targets, currentTerminalID: "t-gone", preferAgentDraft: true) == nil)
        #expect(DesktopShotTargetPickerModel.defaultTarget(in: targets, currentTerminalID: nil, preferAgentDraft: true) == nil)
    }

    @Test("Groups list terminals first, then live CLI agents, then ACP conversations; duplicates collapse")
    func grouping() {
        let list = targets
        #expect(list.map(\.group) == [.terminals, .terminals, .agents, .agents])
        #expect(list.filter { $0.group == .terminals }.map(\.id) == ["terminal:t-a", "terminal:t-b"])
        #expect(list.last?.kind == .acpConversation(id: "c-1"))
        let duplicated = DesktopShotTargetPickerModel.targets(
            terminals: terminals + terminals, liveAgents: [], conversations: [], currentTerminalID: nil
        )
        #expect(duplicated.count == 2)
    }

    @Test("Pre-send re-validation rejects a target that is no longer live")
    func revalidation() {
        let chosen = targets[1]
        #expect(DesktopShotTargetPickerModel.isStillLive(chosen, liveTargets: targets))
        let shrunk = targets.filter { $0.id != chosen.id }
        #expect(!DesktopShotTargetPickerModel.isStillLive(chosen, liveTargets: shrunk))
    }

    @Test("Bracketed paste wraps the path and never appends Return")
    func bracketedPaste() {
        let paste = DesktopShotTargetPickerModel.bracketedPaste("/tmp/staged/screenshot.png")
        #expect(paste == "\u{1B}[200~/tmp/staged/screenshot.png\u{1B}[201~")
        #expect(paste?.contains("\n") == false)
        #expect(paste?.contains("\r") == false)
        #expect(DesktopShotTargetPickerModel.bracketedPaste("") == nil)
        #expect(DesktopShotTargetPickerModel.bracketedPaste("/a\u{1B}[201~b") == nil)
        #expect(DesktopShotTargetPickerModel.bracketedPaste("/a\nb") == nil)
    }

    @Test("Actions are offered only when the target kind and negotiation allow them")
    func actions() {
        let terminal = DesktopShotTargetChoice(kind: .terminal(id: "t"), title: "", subtitle: nil, isCurrent: false)
        let agent = DesktopShotTargetChoice(kind: .cliAgent(terminalID: "t", agentID: "a", sessionID: "s"), title: "", subtitle: nil, isCurrent: false)
        let conversation = DesktopShotTargetChoice(kind: .acpConversation(id: "c"), title: "", subtitle: nil, isCurrent: false)

        let terminalActions = DesktopShotActions.forTarget(terminal, clipboardImageNegotiated: true, terminalInputAllowed: true, agentRunAllowed: true)
        #expect(terminalActions.canInsertToTerminal)
        #expect(!terminalActions.canAddAgentDraft)
        #expect(terminalActions.canCopyToClipboard)
        #expect(terminalActions.canShare)

        let agentActions = DesktopShotActions.forTarget(agent, clipboardImageNegotiated: false, terminalInputAllowed: true, agentRunAllowed: true)
        #expect(agentActions.canInsertToTerminal)
        #expect(agentActions.canAddAgentDraft)
        #expect(!agentActions.canCopyToClipboard)

        let conversationActions = DesktopShotActions.forTarget(conversation, clipboardImageNegotiated: false, terminalInputAllowed: true, agentRunAllowed: false)
        #expect(!conversationActions.canInsertToTerminal)
        #expect(!conversationActions.canAddAgentDraft)
        #expect(!conversationActions.canCopyToClipboard)
    }

    @Test("Agent drafts append instead of overwriting (RV-008)")
    func draftAppend() {
        #expect(WorkspaceSession.appendDraft(nil, "first") == "first")
        #expect(WorkspaceSession.appendDraft("", "first") == "first")
        #expect(WorkspaceSession.appendDraft("first", "second") == "first\nsecond")
        #expect(WorkspaceSession.appendDraft("a\nb", "c") == "a\nb\nc")
    }

    @MainActor
    @Test("A queued conversation image is taken exactly once and bumps the tracked revision (RV-007)")
    func conversationImageDraftQueue() {
        let session = WorkspaceSession(accessURL: URL(string: "https://host.example")!)
        let image = ChatImageAttachment(ShotAttachment(data: Data([1, 2, 3]), mimeType: "image/png", pixelSize: CGSize(width: 4, height: 4)))
        let before = session.conversationImageDraftRevision
        #expect(session.takeConversationImageDraft(conversationID: "c-1") == nil)
        session.offerConversationImageDraft(image, conversationID: "c-1")
        let afterOffer = session.conversationImageDraftRevision
        #expect(afterOffer != before)
        #expect(session.hasConversationImageDraft(conversationID: "c-1"))
        let taken = session.takeConversationImageDraft(conversationID: "c-1")
        #expect(taken == image)
        #expect(session.conversationImageDraftRevision != afterOffer)
        #expect(!session.hasConversationImageDraft(conversationID: "c-1"))
        // Second take yields nothing: the draft is consumed, not duplicated.
        #expect(session.takeConversationImageDraft(conversationID: "c-1") == nil)
        // An empty payload or id is never queued.
        session.offerConversationImageDraft(ChatImageAttachment(ShotAttachment(data: Data(), mimeType: "image/png", pixelSize: .zero)), conversationID: "c-2")
        session.offerConversationImageDraft(image, conversationID: "")
        #expect(!session.hasConversationImageDraft(conversationID: "c-2"))
    }

    @Test("PNG encoding honours the frozen limits and reports a downscale")
    func pngLimits() throws {
        let small = try #require(DesktopShotGeometryTests.makeImage(width: 320, height: 200))
        let output = try #require(DesktopShotPNGEncoder.encode(small))
        #expect(output.data.count <= DesktopShotPNGEncoder.maxBytes)
        #expect(output.pixelSize == CGSize(width: 320, height: 200))
        #expect(output.wasDownscaled == false)
        #expect(output.data.starts(with: [0x89, 0x50, 0x4E, 0x47]))

        let huge = try #require(DesktopShotGeometryTests.makeImage(width: 6000, height: 4000))
        let scaled = try #require(DesktopShotPNGEncoder.encode(huge))
        let pixels = Double(scaled.pixelSize.width) * Double(scaled.pixelSize.height)
        #expect(pixels <= Double(DesktopShotPNGEncoder.maxPixels) + 1)
        #expect(scaled.wasDownscaled == true)
        #expect(scaled.data.count <= DesktopShotPNGEncoder.maxBytes)
    }

    @Test("Encoding a zero-sized image fails instead of producing a broken PNG")
    func pngEmpty() {
        // CoreGraphics refuses to build a zero-sized image, so there is nothing to encode.
        let context = CGContext(data: nil, width: 0, height: 0, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        let image = context?.makeImage()
        #expect(image.flatMap { DesktopShotPNGEncoder.encode($0) } == nil)
    }
}
