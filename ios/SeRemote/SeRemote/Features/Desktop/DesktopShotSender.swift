import Foundation

/// Where a captured region is delivered.
nonisolated enum DesktopShotTarget: Equatable, Sendable {
    /// ACP conversation chat; the image becomes an inline content block.
    case chat(conversationID: String?)
    /// A raw PTY; the staged path is typed into the terminal.
    case terminal(id: String)
    /// A terminal-agent chat; the staged path lands in the composer draft.
    case agentChat(id: String)

    var isChat: Bool {
        if case .chat = self { return true }
        return false
    }
}

/// Pure target rules shared with the attachment picker.
nonisolated enum DesktopShotTargetResolver {
    /// Prefer the agent draft only if its composer is visible and ready.
    static func terminalWorkbench(
        terminalID: String,
        conversationShowing: Bool,
        conversationReady: Bool
    ) -> DesktopShotTarget {
        conversationShowing && conversationReady
            ? .agentChat(id: terminalID)
            : .terminal(id: terminalID)
    }

    static func resolve(
        activeTerminalID: String?,
        activeConversationID: String?,
        agentChatTerminalID: String?,
        terminalTabActive: Bool = false
    ) -> DesktopShotTarget? {
        if let agentChatTerminalID {
            return .agentChat(id: agentChatTerminalID)
        }
        // The visible workbench decides: on the terminal tab the shot goes to
        // the PTY even when the session also has a conversation.
        if terminalTabActive, let activeTerminalID {
            return .terminal(id: activeTerminalID)
        }
        if let activeConversationID {
            return .chat(conversationID: activeConversationID)
        }
        if let activeTerminalID {
            return .terminal(id: activeTerminalID)
        }
        return nil
    }
}

nonisolated enum DesktopShotSendError: Error, Equatable {
    case chat(ChatSendFailure)
    case noTerminal

    /// Localized sentence for the notice pill. Host text never reaches the UI.
    var message: String {
        switch self {
        case let .chat(failure): failure.message
        case .noTerminal: String(localized: "The screenshot could not be sent.")
        }
    }
}

/// Delivers captures through the routes each session type already supports.
@MainActor
struct DesktopShotSender {
    let http: HostHTTP
    var chat: ChatStore? = nil
    var terminals: TerminalStore? = nil
    var conversation: HostConversation? = nil
    /// Writes straight to the PTY the caller already shows (workbench store or
    /// a quick console's own viewer). Preferred over `terminals` when set.
    var writeTerminal: ((String) async -> Void)? = nil
    /// Injected by the workbench to place the staged path into the agent-chat
    /// composer draft instead of the PTY.
    var draftAgentChat: ((String, String) -> Void)?

    func send(_ shot: ShotAttachment, to target: DesktopShotTarget) async throws {
        switch target {
        case .chat:
            guard let chat else { throw DesktopShotSendError.chat(.notConnected) }
            if let failure = await chat.sendImage(
                shot,
                caption: String(localized: "Screenshot from desktop"),
                in: conversation
            ) {
                throw DesktopShotSendError.chat(failure)
            }
        case let .terminal(id):
            if let writeTerminal {
                let staged = try await http.stageAttachment(shot)
                await writeTerminal(DesktopShellPath.stagedArgument(staged.path))
                return
            }
            guard let terminals else { throw DesktopShotSendError.noTerminal }
            let staged = try await http.stageAttachment(shot)
            await terminals.open(id)
            await terminals.write(DesktopShellPath.stagedArgument(staged.path))
        case let .agentChat(id):
            let staged = try await http.stageAttachment(shot)
            draftAgentChat?(id, DesktopShellPath.stagedArgument(staged.path))
        }
    }

    /// Stages an arbitrary file (any type, up to 25 MiB) and types its host
    /// path into the PTY or the agent draft. The generic sibling of `send`.
    func sendFile(_ upload: StagedFileUpload, to target: DesktopShotTarget) async throws {
        let staged = try await http.stageAttachment(
            data: upload.data,
            mimeType: upload.mimeType,
            fileName: upload.fileName
        )
        let argument = DesktopShellPath.stagedArgument(staged.path)
        switch target {
        case .chat:
            // Attach sheets target a terminal or the agent, never a conversation.
            throw DesktopShotSendError.noTerminal
        case let .terminal(id):
            if let writeTerminal {
                await writeTerminal(argument)
                return
            }
            guard let terminals else { throw DesktopShotSendError.noTerminal }
            await terminals.open(id)
            await terminals.write(argument)
        case let .agentChat(id):
            draftAgentChat?(id, argument)
        }
    }
}
