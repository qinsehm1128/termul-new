import Foundation
import SwiftUI
import UIKit

/// Where a confirmed screenshot goes on this Mac (T8 / U2).
///
/// The picker lists every live terminal and every agent session; the current
/// workbench terminal is only *preselected* when it is still live. The user
/// may choose any other target; nothing is ever redirected to a different one.
nonisolated struct DesktopShotTargetChoice: Identifiable, Hashable, Sendable {
    nonisolated enum Kind: Hashable, Sendable {
        /// A raw PTY on the host. Delivery = staged path written as a bracketed
        /// paste (ESC[200~ path ESC[201~), no Return.
        case terminal(id: String)
        /// A live CLI agent (Claude Code / Codex) running under a terminal.
        /// Delivery = staged path appended to the agent draft.
        case cliAgent(terminalID: String, agentID: String, sessionID: String)
        /// An ACP conversation. Delivery = image queued in the composer; the
        /// user still presses Send.
        case acpConversation(id: String)
    }

    let kind: Kind
    let title: String
    let subtitle: String?
    /// Terminal the workbench currently shows, when this target is that one.
    let isCurrent: Bool

    var id: String {
        switch kind {
        case let .terminal(id): "terminal:\(id)"
        case let .cliAgent(terminalID, agentID, sessionID): "cli:\(terminalID):\(agentID):\(sessionID)"
        case let .acpConversation(id): "acp:\(id)"
        }
    }

    /// Stable host-side identity re-validated right before sending.
    var liveKey: String? {
        switch kind {
        case let .terminal(id): "terminal:\(id)"
        case let .cliAgent(terminalID, _, sessionID): "cli:\(terminalID):\(sessionID)"
        case .acpConversation: nil
        }
    }

    /// Which group the row renders under.
    var group: Group {
        switch kind {
        case .terminal: .terminals
        case .cliAgent, .acpConversation: .agents
        }
    }

    nonisolated enum Group: Hashable, Sendable {
        case terminals, agents

        var title: String {
            switch self {
            case .terminals: String(localized: "Terminals")
            case .agents: String(localized: "Agents")
            }
        }
    }
}

/// Pure model of the picker so the default-target rules are testable without a
/// host or SwiftUI (plan T8: "current terminal preselected only if still live;
/// if it is gone, do not auto-pick someone else").
nonisolated enum DesktopShotTargetPickerModel {
    nonisolated struct AgentRow: Hashable, Sendable {
        var terminalID: String
        var agentID: String
        var sessionID: String
        var cwd: String?
    }

    nonisolated struct ConversationRow: Hashable, Sendable {
        var id: String
        var title: String
    }

    nonisolated struct TerminalRow: Hashable, Sendable {
        var id: String
        var title: String
        var cwd: String?
        var projectLabel: String?
    }

    /// Builds the two groups in display order. Terminals keep index order (incl.
    /// quick terminals); agents list live CLI sessions first, then ACP
    /// conversations.
    static func targets(
        terminals: [TerminalRow],
        liveAgents: [AgentRow],
        conversations: [ConversationRow],
        currentTerminalID: String?
    ) -> [DesktopShotTargetChoice] {
        var terminalTargets: [DesktopShotTargetChoice] = []
        var seenTerminals = Set<String>()
        for row in terminals where seenTerminals.insert(row.id).inserted {
            terminalTargets.append(DesktopShotTargetChoice(
                kind: .terminal(id: row.id),
                title: row.title,
                subtitle: row.projectLabel ?? row.cwd,
                isCurrent: row.id == currentTerminalID
            ))
        }
        var agentTargets: [DesktopShotTargetChoice] = []
        for agent in liveAgents where seenTerminals.contains(agent.terminalID) {
            agentTargets.append(DesktopShotTargetChoice(
                kind: .cliAgent(terminalID: agent.terminalID, agentID: agent.agentID, sessionID: agent.sessionID),
                title: agent.agentID,
                subtitle: agent.cwd ?? agent.terminalID,
                isCurrent: agent.terminalID == currentTerminalID
            ))
        }
        for conversation in conversations {
            agentTargets.append(DesktopShotTargetChoice(
                kind: .acpConversation(id: conversation.id),
                title: conversation.title,
                subtitle: String(localized: "ACP conversation"),
                isCurrent: false
            ))
        }
        return terminalTargets + agentTargets
    }

    /// The row to preselect. Only the current terminal, and only while it is
    /// still a live row. A CLI agent on the current terminal counts as that
    /// terminal's row, so the user lands on the agent draft rather than the
    /// raw PTY when one is running there.
    static func defaultTarget(
        in targets: [DesktopShotTargetChoice],
        currentTerminalID: String?,
        preferAgentDraft: Bool
    ) -> DesktopShotTargetChoice? {
        guard let currentTerminalID else { return nil }
        if preferAgentDraft,
           let agent = targets.first(where: {
               if case let .cliAgent(terminalID, _, _) = $0.kind { return terminalID == currentTerminalID }
               return false
           }) {
            return agent
        }
        // The raw PTY on the current terminal, matched on the caller's id so a
        // stale `isCurrent` flag can never select a different window.
        if let terminal = targets.first(where: {
            if case let .terminal(id) = $0.kind { return id == currentTerminalID }
            return false
        }) {
            return terminal
        }
        // The current terminal is only represented by a live CLI agent row.
        return targets.first(where: {
            if case let .cliAgent(terminalID, _, _) = $0.kind { return terminalID == currentTerminalID }
            return false
        })
    }

    /// Pre-send re-validation (plan T8: host / target / instance re-checked
    /// before delivery; a vanished target is an error, never a redirect).
    static func isStillLive(_ target: DesktopShotTargetChoice, liveTargets: [DesktopShotTargetChoice]) -> Bool {
        liveTargets.contains { $0.id == target.id }
    }

    /// Bracketed paste for the staged path: the shell receives the path as one
    /// pasted token and nothing is executed (no Return). A path containing the
    /// end marker cannot be pasted safely, so it is refused.
    static func bracketedPaste(_ path: String) -> String? {
        guard !path.isEmpty, !path.contains("\u{1B}[201~"), !path.contains("\n"), !path.contains("\r") else { return nil }
        return "\u{1B}[200~" + path + "\u{1B}[201~"
    }
}

/// What the picker can do for the chosen target, derived from the negotiated
/// capabilities and the target kind. Mirrors nothing from the host that was
/// not actually agreed.
nonisolated struct DesktopShotActions: Equatable, Sendable {
    let canInsertToTerminal: Bool
    let canAddAgentDraft: Bool
    let canCopyToClipboard: Bool
    let canShare: Bool

    static func forTarget(
        _ target: DesktopShotTargetChoice,
        clipboardImageNegotiated: Bool,
        terminalInputAllowed: Bool,
        agentRunAllowed: Bool
    ) -> DesktopShotActions {
        switch target.kind {
        case .terminal:
            return DesktopShotActions(
                canInsertToTerminal: terminalInputAllowed,
                canAddAgentDraft: false,
                canCopyToClipboard: clipboardImageNegotiated,
                canShare: true
            )
        case .cliAgent:
            return DesktopShotActions(
                canInsertToTerminal: terminalInputAllowed,
                canAddAgentDraft: terminalInputAllowed,
                canCopyToClipboard: clipboardImageNegotiated,
                canShare: true
            )
        case .acpConversation:
            return DesktopShotActions(
                canInsertToTerminal: false,
                canAddAgentDraft: agentRunAllowed,
                canCopyToClipboard: clipboardImageNegotiated,
                canShare: true
            )
        }
    }
}

/// One delivery attempt's outcome. Stable, honest, and never a redirect.
nonisolated enum DesktopShotDelivery: Equatable, Sendable {
    case insertedToTerminal(terminalID: String)
    case agentDraftQueued(terminalID: String)
    case conversationDraftQueued(conversationID: String)
    case copiedToMacClipboard(code: String?)
    case shared
    case failed(code: String, message: String)

    var isDelivered: Bool {
        switch self {
        case .failed: false
        default: true
        }
    }
}

/// Encodes a full frame or a viewfinder crop as PNG within the frozen limits
/// (≤ 8 MiB, ≤ 16 MP). Oversized captures are downscaled and the delivered
/// pixel size is reported so the UI can show it honestly.
nonisolated enum DesktopShotPNGEncoder {
    static let maxBytes = 8 * 1024 * 1024
    static let maxPixels = 16_000_000

    nonisolated struct Output: Equatable, Sendable {
        var data: Data
        var pixelSize: CGSize
        /// True when the source had to be downscaled to satisfy the limits.
        var wasDownscaled: Bool
    }

    static func encode(_ image: CGImage) -> Output? {
        guard image.width > 0, image.height > 0 else { return nil }
        var pixels = Double(image.width) * Double(image.height)
        var scale = 1.0
        if pixels > Double(maxPixels) {
            scale = (Double(maxPixels) / pixels).squareRoot()
            pixels = Double(maxPixels)
        }
        for attempt in 0..<8 {
            let size = CGSize(
                width: max(1, (Double(image.width) * scale).rounded()),
                height: max(1, (Double(image.height) * scale).rounded())
            )
            guard let candidate = attempt == 0 ? image : DesktopShotEncoder.resize(image, to: size) else { return nil }
            guard let data = UIImage(cgImage: candidate).pngData() else { return nil }
            if data.count <= maxBytes {
                return Output(
                    data: data,
                    pixelSize: CGSize(width: candidate.width, height: candidate.height),
                    wasDownscaled: candidate.width != image.width || candidate.height != image.height
                )
            }
            // Still too large as PNG: shrink by ~10% per attempt.
            scale *= 0.9
        }
        return nil
    }
}

// MARK: - Delivery (main actor, real stores)

/// Delivers a confirmed PNG to the chosen target through the routes each
/// session type already supports. Every send re-validates the host session and
/// the target first; a vanished target is reported, never redirected.
@MainActor
struct DesktopShotDeliveryEngine {
    let session: WorkspaceSession
    let socket: DesktopSocket

    /// Re-reads the live rows so a terminal or agent that exited between the
    /// pick and the tap cannot receive the image.
    func liveTargets(currentTerminalID: String?) -> [DesktopShotTargetChoice] {
        DesktopShotTargetPickerModel.targets(
            terminals: Self.terminalRows(session: session),
            liveAgents: Self.agentRows(session: session),
            conversations: Self.conversationRows(session: session),
            currentTerminalID: currentTerminalID
        )
    }

    func deliver(_ png: DesktopShotPNGEncoder.Output, to target: DesktopShotTargetChoice, currentTerminalID: String?) async -> DesktopShotDelivery {
        guard session.phase == .connected else {
            return .failed(code: "HOST_OFFLINE", message: String(localized: "The Mac is offline. The screenshot is kept here."))
        }
        let live = liveTargets(currentTerminalID: currentTerminalID)
        guard DesktopShotTargetPickerModel.isStillLive(target, liveTargets: live) else {
            return .failed(code: "TARGET_GONE", message: String(localized: "That window is no longer open. Choose another one."))
        }
        switch target.kind {
        case let .terminal(id):
            return await insertToTerminal(png, terminalID: id)
        case let .cliAgent(terminalID, _, _):
            return await appendAgentDraft(png, terminalID: terminalID)
        case let .acpConversation(id):
            return await queueConversationDraft(png, conversationID: id)
        }
    }

    /// Stage the PNG on the host and write the staged path to the CHOSEN
    /// terminal only, as a bracketed paste with no Return. The workbench's
    /// active terminal is never switched.
    private func insertToTerminal(_ png: DesktopShotPNGEncoder.Output, terminalID: String) async -> DesktopShotDelivery {
        do {
            let staged = try await session.http.stageAttachment(data: png.data, mimeType: "image/png", fileName: "screenshot.png")
            guard let paste = DesktopShotTargetPickerModel.bracketedPaste(staged.path) else {
                return .failed(code: "INVALID_PATH", message: String(localized: "The staged path could not be pasted safely."))
            }
            try await session.terminalSocket.write(terminalId: terminalID, data: paste)
            return .insertedToTerminal(terminalID: terminalID)
        } catch {
            HostLog.session.error("Screenshot terminal insert failed")
            return .failed(code: "TERMINAL_WRITE_FAILED", message: error.localizedDescription)
        }
    }

    /// Stage the PNG and APPEND its path to the live CLI agent's composer draft
    /// (RV-008). Nothing is sent to the agent until the user presses Send.
    private func appendAgentDraft(_ png: DesktopShotPNGEncoder.Output, terminalID: String) async -> DesktopShotDelivery {
        do {
            let staged = try await session.http.stageAttachment(data: png.data, mimeType: "image/png", fileName: "screenshot.png")
            session.offerAgentDraft(DesktopShellPath.stagedArgument(staged.path), terminalID: terminalID)
            return .agentDraftQueued(terminalID: terminalID)
        } catch {
            HostLog.session.error("Screenshot agent draft failed")
            return .failed(code: "STAGE_FAILED", message: error.localizedDescription)
        }
    }

    /// Queue the image in the ACP conversation's composer (RV-007). Nothing
    /// auto-sends; the user still presses Send.
    private func queueConversationDraft(_ png: DesktopShotPNGEncoder.Output, conversationID: String) async -> DesktopShotDelivery {
        let shot = ShotAttachment(data: png.data, mimeType: "image/png", pixelSize: png.pixelSize)
        session.offerConversationImageDraft(ChatImageAttachment(shot), conversationID: conversationID)
        return .conversationDraftQueued(conversationID: conversationID)
    }

    /// Copy the PNG into the Mac clipboard. Only when `clipboardImage` was
    /// negotiated; the host's answer (`clipboardOnly`) is reported as-is.
    func copyToMacClipboard(_ png: DesktopShotPNGEncoder.Output) async -> DesktopShotDelivery {
        guard session.phase == .connected else {
            return .failed(code: "HOST_OFFLINE", message: String(localized: "The Mac is offline. The screenshot is kept here."))
        }
        guard socket.capabilities?.clipboardImage == true else {
            return .failed(code: "CLIPBOARD_NOT_NEGOTIATED", message: String(localized: "This Mac does not accept clipboard images."))
        }
        let requestId = UUID().uuidString
        guard socket.sendCopyImage(pngData: png.data, requestId: requestId) else {
            return .failed(code: "CLIPBOARD_REFUSED", message: String(localized: "The Mac refused the clipboard image."))
        }
        defer { socket.finishClipboardCopy(requestId: requestId) }
        let deadline = ContinuousClock.now.advanced(by: .seconds(8))
        while !Task.isCancelled, ContinuousClock.now < deadline {
            guard session.phase == .connected, let request = socket.clipboardCopy(requestId: requestId) else {
                return .failed(code: "CLIPBOARD_INTERRUPTED", message: String(localized: "Desktop connection interrupted."))
            }
            if let result = request.result {
                if result.ok { return .copiedToMacClipboard(code: result.code) }
                return .failed(code: result.code ?? "CLIPBOARD_FAILED", message: String(localized: "The Mac could not copy the image."))
            }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return .failed(code: "CLIPBOARD_TIMEOUT", message: String(localized: "The Mac did not answer the clipboard request."))
    }

    // MARK: Row builders

    static func terminalRows(session: WorkspaceSession) -> [DesktopShotTargetPickerModel.TerminalRow] {
        var rows: [DesktopShotTargetPickerModel.TerminalRow] = []
        var seen = Set<String>()
        // Workspace-scoped live terminals (the workbench list).
        for terminal in session.terminals.terminals where seen.insert(terminal.id).inserted {
            rows.append(.init(id: terminal.id, title: terminal.title, cwd: terminal.cwd, projectLabel: terminal.gitBranch))
        }
        // Quick terminals are standalone PTYs and are listed too, keyed by
        // the live PTY id they own (the record id is not a terminal id).
        for record in session.quickTerminals.records {
            let liveIDs = ([record.terminalId].compactMap { $0 } + record.terminalIds).filter { !$0.isEmpty }
            for (index, id) in liveIDs.enumerated() where seen.insert(id).inserted {
                let base = record.title ?? record.cwd
                let title = liveIDs.count > 1 ? "\(base) · \(index + 1)" : base
                rows.append(.init(id: id, title: title, cwd: record.cwd, projectLabel: String(localized: "Quick terminal")))
            }
        }
        return rows
    }

    static func agentRows(session: WorkspaceSession) -> [DesktopShotTargetPickerModel.AgentRow] {
        session.liveAgents.sessions.map {
            .init(terminalID: $0.terminalId, agentID: $0.agentId, sessionID: $0.sessionId, cwd: $0.cwd)
        }
    }

    static func conversationRows(session: WorkspaceSession) -> [DesktopShotTargetPickerModel.ConversationRow] {
        session.conversations.conversations.map { .init(id: $0.id, title: $0.displayTitle) }
    }
}

// MARK: - Picker view (prototype 03)

/// "框选发给 agent" target chooser. Full frame and viewfinder crop land in the
/// same picker; the current terminal is preselected only while it is live.
struct DesktopShotTargetPicker: View {
    let session: WorkspaceSession
    let socket: DesktopSocket
    let png: DesktopShotPNGEncoder.Output
    let currentTerminalID: String?
    let onDone: (DesktopShotDelivery) -> Void
    let onReselect: () -> Void

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @Environment(\.remoteDeviceLink) private var deviceLink
    @State private var selection: String?
    @State private var busy = false
    @State private var failure: DesktopShotDelivery?
    @State private var shareURL: URL?

    private var targets: [DesktopShotTargetChoice] {
        DesktopShotTargetPickerModel.targets(
            terminals: DesktopShotDeliveryEngine.terminalRows(session: session),
            liveAgents: DesktopShotDeliveryEngine.agentRows(session: session),
            conversations: DesktopShotDeliveryEngine.conversationRows(session: session),
            currentTerminalID: currentTerminalID
        )
    }

    private var selected: DesktopShotTargetChoice? { targets.first { $0.id == selection } }

    private var actions: DesktopShotActions {
        guard let selected else { return DesktopShotActions(canInsertToTerminal: false, canAddAgentDraft: false, canCopyToClipboard: false, canShare: false) }
        return DesktopShotActions.forTarget(
            selected,
            clipboardImageNegotiated: socket.capabilities?.clipboardImage == true,
            terminalInputAllowed: deviceLink?.allows("terminal.input") ?? true,
            agentRunAllowed: deviceLink?.allows("agent.run") ?? true
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            List {
                ForEach([DesktopShotTargetChoice.Group.terminals, .agents], id: \.self) { group in
                    let rows = targets.filter { $0.group == group }
                    if !rows.isEmpty {
                        Section(group.title) {
                            ForEach(rows) { target in
                                row(target)
                            }
                        }
                    }
                }
                if targets.isEmpty {
                    Text("No terminal or agent is open on this Mac.")
                        .font(SeNocturneType.font(12))
                        .foregroundStyle(palette.inkSecondary)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(theme.sheetSurface)
            actionBar
        }
        .background(theme.sheetSurface)
        .foregroundStyle(palette.ink)
        .onAppear {
            if selection == nil {
                selection = DesktopShotTargetPickerModel.defaultTarget(
                    in: targets, currentTerminalID: currentTerminalID, preferAgentDraft: true
                )?.id
            }
        }
        .sheet(item: Binding(get: { shareURL.map(DesktopShareItem.init) }, set: { _ in shareURL = nil })) { item in
            DesktopShotShareSheet(url: item.url)
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            SeIconButton(icon: .back, accessibilityLabel: String(localized: "Reselect"), size: 34) { onReselect() }
            VStack(alignment: .leading, spacing: 2) {
                Text(String(localized: "Send screenshot"))
                    .font(SeNocturneType.font(17, weight: .semibold))
                    .foregroundStyle(palette.ink)
                Text(deliverySizeLabel)
                    .font(SeNocturneType.font(9, mono: true))
                    .foregroundStyle(palette.inkTertiary)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private var deliverySizeLabel: String {
        let size = "\(Int(png.pixelSize.width))×\(Int(png.pixelSize.height))"
        let bytes = ByteCountFormatter.string(fromByteCount: Int64(png.data.count), countStyle: .file)
        return png.wasDownscaled
            ? String(localized: "\(size) · PNG · \(bytes) · downscaled")
            : String(localized: "\(size) · PNG · \(bytes)")
    }

    private func row(_ target: DesktopShotTargetChoice) -> some View {
        Button {
            selection = target.id
        } label: {
            HStack(spacing: 10) {
                Image(systemName: target.kind.isAgent ? "bubble.left.and.bubble.right" : "terminal")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 22)
                VStack(alignment: .leading, spacing: 3) {
                    Text(target.title)
                        .font(SeNocturneType.font(12.5, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    if let subtitle = target.subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(SeNocturneType.font(9, mono: true))
                            .foregroundStyle(palette.inkTertiary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
                if target.isCurrent {
                    Text(String(localized: "Current"))
                        .font(SeNocturneType.font(9, mono: true))
                        .foregroundStyle(palette.live)
                }
                Image(systemName: selection == target.id ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 16))
                    .foregroundStyle(selection == target.id ? palette.accent : palette.inkTertiary)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(target.title))
        .accessibilityAddTraits(selection == target.id ? .isSelected : [])
    }

    private var actionBar: some View {
        VStack(spacing: 8) {
            if let failure, case let .failed(code, message) = failure {
                SeErrorBanner(message: message.isEmpty ? code : "\(message) (\(code))")
            }
            if selected == nil {
                Text("Choose a window.")
                    .font(SeNocturneType.font(11))
                    .foregroundStyle(palette.inkSecondary)
            }
            ForEach(primaryDeliveries, id: \.self) { delivery in
                SeSolidButton(title: delivery.title, icon: delivery.icon) {
                    run { engine, png in await engine.deliver(png, to: self.selected!, currentTerminalID: self.currentTerminalID) }
                }
            }
            if let secondary = secondaryDelivery {
                SeOutlineButton(title: secondary.title, icon: secondary.icon) { run(secondary.op) }
            }
            if actions.canCopyToClipboard {
                SeOutlineButton(title: String(localized: "Copy to Mac clipboard"), icon: .copy) {
                    run { engine, png in await engine.copyToMacClipboard(png) }
                }
            }
            if actions.canShare {
                SeOutlineButton(title: String(localized: "Share"), icon: .up) { share() }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(theme.barSurface)
        .disabled(busy || selected == nil)
    }

    /// The one primary action for the selected target, labelled honestly.
    private var primaryDeliveries: [DesktopShotPrimaryDelivery] {
        guard let selected else { return [] }
        switch selected.kind {
        case .terminal where actions.canInsertToTerminal:
            return [DesktopShotPrimaryDelivery(title: String(localized: "Insert path into terminal"), icon: .terminal)]
        case .cliAgent where actions.canAddAgentDraft:
            return [DesktopShotPrimaryDelivery(title: String(localized: "Add to agent draft"), icon: .chat)]
        case .acpConversation where actions.canAddAgentDraft:
            return [DesktopShotPrimaryDelivery(title: String(localized: "Add to conversation draft"), icon: .image)]
        default:
            return []
        }
    }

    /// A CLI agent also owns a raw PTY, so "insert path" is offered as a
    /// secondary (older-host) route. It targets the SAME terminal only.
    private var secondaryDelivery: (title: String, icon: SeIcon, op: @MainActor (DesktopShotDeliveryEngine, DesktopShotPNGEncoder.Output) async -> DesktopShotDelivery)? {
        guard let selected, actions.canInsertToTerminal, case let .cliAgent(terminalID, _, _) = selected.kind else { return nil }
        let terminalTarget = DesktopShotTargetChoice(kind: .terminal(id: terminalID), title: "", subtitle: nil, isCurrent: false)
        return (
            String(localized: "Insert path into terminal"), .terminal,
            { engine, png in await engine.deliver(png, to: terminalTarget, currentTerminalID: nil) }
        )
    }

    private struct DesktopShotPrimaryDelivery: Hashable {
        let title: String
        let icon: SeIcon
    }

    private func run(_ op: @escaping @MainActor (DesktopShotDeliveryEngine, DesktopShotPNGEncoder.Output) async -> DesktopShotDelivery) {
        guard let selected, !busy else { return }
        busy = true
        failure = nil
        let engine = DesktopShotDeliveryEngine(session: session, socket: socket)
        let png = png
        Task { @MainActor in
            let result = await op(engine, png)
            busy = false
            switch result {
            case .shared:
                break
            case .failed:
                // Keep the preview and let the user re-pick.
                failure = result
            default:
                onDone(result)
            }
        }
    }

    private func share() {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("screenshot-\(UUID().uuidString).png")
        do {
            try png.data.write(to: url, options: [.atomic, .completeFileProtection])
            shareURL = url
        } catch {
            failure = .failed(code: "SHARE_FAILED", message: error.localizedDescription)
        }
    }
}

private struct DesktopShareItem: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

/// System share sheet for the local PNG: zero host writes.
private struct DesktopShotShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

extension DesktopShotTargetChoice.Kind {
    var isAgent: Bool {
        switch self {
        case .terminal: false
        case .cliAgent, .acpConversation: true
        }
    }
}
