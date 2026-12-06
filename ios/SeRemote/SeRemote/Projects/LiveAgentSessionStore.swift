import Foundation
import Observation

/// One agent process the host proved is running under a live terminal.
///
/// The host derives this from its process table (`GET /cli-sessions/live`), so
/// a row here is evidence of a live process, never a session file on disk.
struct HostLiveAgentSession: Identifiable, Hashable, Decodable, Sendable {
    var terminalId: String
    var projectId: String?
    var rootPid: Int
    var agentId: String
    var sessionId: String
    var selfDev: Bool?
    var codexHome: String?
    var cwd: String?

    var id: String { "\(terminalId):\(agentId):\(sessionId)" }

    /// Project attribution when the host reported one. The `Live` destination
    /// opens that project's running terminals.
    var destinationProjectId: String? {
        guard let projectId, !projectId.isEmpty else { return nil }
        return projectId
    }
}

struct HostLiveAgentSessionList: Decodable, Sendable {
    var sessions: [HostLiveAgentSession]
    var scannedAt: String?

    enum CodingKeys: String, CodingKey {
        case sessions, scannedAt
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        sessions = try fields.decodeIfPresent([HostLiveAgentSession].self, forKey: .sessions) ?? []
        scannedAt = try fields.decodeIfPresent(String.self, forKey: .scannedAt)
    }
}

/// Keeps the host's live agent detection in step with the phone.
///
/// A failed refresh clears the snapshot: "running" is a claim about now, and a
/// stale snapshot must not keep a stopped agent on screen.
@MainActor
@Observable
final class LiveAgentSessionStore {
    var sessions: [HostLiveAgentSession] = []
    var errorMessage: String?

    /// Host-reported hook states keyed by `terminal_id`, kept in sync via
    /// `GET /agent-hooks/state` and live `"agent-hooks-state"` WS pushes.
    private(set) var hookStatesByTerminal: [String: HostHookState] = [:]
    private(set) var hookInstanceID: String?
    private(set) var hookRevision: UInt64?
    /// Terminals that recently finished a turn (`busy`/`needs_approval` -> `idle`/`ready`)
    /// while not focused on iPhone. Cleared on view or when the agent starts working again.
    private(set) var unreadDoneTerminalIDs: Set<String> = []

    private var http: HostHTTP?

    func attach(http: HostHTTP) {
        self.http = http
        hookStatesByTerminal = [:]
        hookInstanceID = nil
        hookRevision = nil
        unreadDoneTerminalIDs = []
    }

    func refresh() async {
        guard let http else { return }
        do {
            let payload: HostLiveAgentSessionList = try await http.get("cli-sessions/live")
            sessions = payload.sessions
            errorMessage = nil
        } catch {
            sessions = []
            errorMessage = error.localizedDescription
            HostLog.session.error("Live agent session refresh failed")
        }
    }

    /// Sync agent hook states from `GET /agent-hooks/state`. Gracefully no-ops
    /// on older hosts that predate the hook-sync endpoint.
    func refreshHookStates(activeTerminalID: String? = nil) async {
        guard let http else { return }
        guard let sync = await http.syncAgentHookStates(
            instanceID: hookInstanceID,
            sinceRevision: hookRevision
        ) else {
            return
        }
        applyHookSync(sync, activeTerminalID: activeTerminalID)
    }

    /// Apply a snapshot or incremental delta from HTTP sync or WS push.
    func applyHookSync(_ sync: HostHookStateSyncResponse, activeTerminalID: String? = nil) {
        let isSnapshot = sync.kind == "snapshot" || hookInstanceID != sync.instanceId
        let previousStates = hookStatesByTerminal
        var nextStates = isSnapshot ? [:] : previousStates

        if !isSnapshot {
            for tombstone in sync.tombstones {
                nextStates.removeValue(forKey: tombstone.terminalId)
                unreadDoneTerminalIDs.remove(tombstone.terminalId)
            }
        }

        for state in sync.states {
            let terminalID = state.terminalId
            let previous = previousStates[terminalID]
            let wasActive = previous?.isWorkingState == true || previous?.isNeedsYouState == true
            nextStates[terminalID] = state

            if state.isNeedsYouState || state.isWorkingState {
                unreadDoneTerminalIDs.remove(terminalID)
            } else if state.state.lowercased() == "ended" {
                unreadDoneTerminalIDs.remove(terminalID)
            } else if state.state.lowercased() == "idle" {
                let becameDone = wasActive && (state.ready != false)
                if becameDone, terminalID != activeTerminalID {
                    unreadDoneTerminalIDs.insert(terminalID)
                }
            }
        }

        if isSnapshot {
            let liveKeys = Set(nextStates.keys)
            unreadDoneTerminalIDs = unreadDoneTerminalIDs.intersection(liveKeys)
        }

        hookStatesByTerminal = nextStates
        if !sync.instanceId.isEmpty {
            hookInstanceID = sync.instanceId
        }
        hookRevision = sync.currentRevision
    }

    /// Mark a terminal as read when the user opens or focuses it.
    func markTerminalRead(_ terminalID: String) {
        unreadDoneTerminalIDs.remove(terminalID)
    }

    /// Clear waiting state immediately on iPhone after approving a permission
    /// (`POST /api/agent-hooks/infer-permission-answered`).
    func applyOptimisticPermissionAnswered(terminalID: String, updatedState: HostHookState?) {
        if let updatedState {
            hookStatesByTerminal[terminalID] = updatedState
            unreadDoneTerminalIDs.remove(terminalID)
            return
        }
        if let current = hookStatesByTerminal[terminalID], current.isNeedsYouState {
            hookStatesByTerminal[terminalID] = HostHookState(
                instanceId: current.instanceId,
                terminalId: current.terminalId,
                generation: current.generation,
                adapterInstallId: current.adapterInstallId,
                agentSessionId: current.agentSessionId,
                projectId: current.projectId,
                state: "busy",
                ready: false,
                identity: current.identity,
                restoreState: current.restoreState,
                revision: current.revision
            )
            unreadDoneTerminalIDs.remove(terminalID)
        }
    }

    /// Hook states currently waiting for approval, blocked, or errored.
    var needsYouHooks: [HostHookState] {
        hookStatesByTerminal.values
            .filter(\.isNeedsYouState)
            .sorted { $0.revision > $1.revision }
    }

    /// Strict 4-state signal map (`needsYou > working > doneUnread > idle`)
    /// keyed by `terminalId` for the Terminal Hub, Switcher, and Workbench Strip.
    func signalsByTerminal(
        pendingAttentionTerminalIDs: Set<String> = []
    ) -> [String: AgentSignalState] {
        let liveIDs = Set(sessions.map(\.terminalId))
        let allIDs = liveIDs
            .union(hookStatesByTerminal.keys)
            .union(unreadDoneTerminalIDs)
            .union(pendingAttentionTerminalIDs)

        var result: [String: AgentSignalState] = [:]
        for terminalID in allIDs {
            let hook = hookStatesByTerminal[terminalID]
            let isLive = liveIDs.contains(terminalID)
            let needsYou = pendingAttentionTerminalIDs.contains(terminalID) || (hook?.isNeedsYouState == true)
            let working = (hook?.isWorkingState == true) || (hook == nil && isLive)
            let doneUnread = unreadDoneTerminalIDs.contains(terminalID)
            result[terminalID] = AgentSignalState.resolve(
                needsYou: needsYou,
                working: working,
                doneUnread: doneUnread
            )
        }
        return result
    }

    /// Agent sessions per project id, for the Workspace project rows.
    var countsByProject: [String: Int] {
        var counts: [String: Int] = [:]
        for session in sessions {
            guard let projectId = session.destinationProjectId else { continue }
            counts[projectId, default: 0] += 1
        }
        return counts
    }
}
