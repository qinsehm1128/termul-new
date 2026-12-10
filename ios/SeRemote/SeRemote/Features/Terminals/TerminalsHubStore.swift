import Foundation
import Observation

/// Loads the live host terminals for the 终端 hub.
///
/// One unfiltered `list` over the session's existing `TerminalSocket` is the
/// primary source. Old hosts answer VALIDATION_ERROR for that request; the
/// store then lists once per project reporting live terminals. Nothing here
/// invents a terminal: an empty host response is an empty hub.
@MainActor
@Observable
final class TerminalsHubStore {
    enum State: Equatable {
        case idle
        case loading
        case loaded
        case empty
        case failed(String)
    }

    private(set) var summaries: [LiveTerminalSummary] = []
    private(set) var state: State = .idle
    /// True only when the host rejected the unfiltered list and the store
    /// listed project by project instead.
    private(set) var usedProjectFallback = false

    var errorMessage: String? {
        if case let .failed(message) = state { return message }
        return nil
    }

    /// The host-reported row for one terminal. Used to resolve a deep link or
    /// the last-open terminal; `nil` means the host no longer reports it.
    func summary(for terminalID: String) -> LiveTerminalSummary? {
        summaries.first(where: { $0.id == terminalID })
    }

    @ObservationIgnored private var socket: TerminalSocket?
    @ObservationIgnored private var ensureConnection: (@MainActor () async throws -> Void)?
    @ObservationIgnored private var requestID = UUID()

    func attach(
        socket: TerminalSocket,
        ensureConnection: @escaping @MainActor () async throws -> Void
    ) {
        self.socket = socket
        self.ensureConnection = ensureConnection
        requestID = UUID()
        summaries = []
        state = .idle
        usedProjectFallback = false
    }

    /// Synchronously flips an empty hub to `.loading` so a surface presented
    /// in this same turn (the switcher sheet) shows its spinner on its first
    /// frame instead of a one-frame "nothing here" flash before the async
    /// `refresh` gets to run. A hub that already lists shells keeps them: the
    /// refresh swaps in the new rows when they arrive.
    func prepareForRefresh() {
        guard summaries.isEmpty, state != .loading else { return }
        state = .loading
    }

    func refresh(projects: [HostProject]) async {
        guard let socket else { return }
        let currentRequest = UUID()
        requestID = currentRequest
        if summaries.isEmpty {
            state = .loading
        }
        do {
            var attemptGeneration = socket.connectionGeneration
            let (listed, fallback) = try await TerminalSocket.retryOnceOnTransportFailure(
                operation: { [self] in
                    attemptGeneration = socket.connectionGeneration
                    try await self.ensureConnection?()
                    attemptGeneration = socket.connectionGeneration
                    return try await self.fetchListOnce(socket: socket, projects: projects)
                },
                onRetry: { error in
                    HostLog.session.info("Terminal hub list hit transient transport error (\(error.localizedDescription, privacy: .public)); rebuilding connection and retrying once")
                    socket.resetForRetryIfGenerationMatches(attemptGeneration)
                }
            )
            // A newer refresh (15 s tick, foreground, pull) owns the state.
            guard currentRequest == requestID else { return }
            summaries = listed
            usedProjectFallback = fallback
            state = summaries.isEmpty ? .empty : .loaded
        } catch is CancellationError {
            return
        } catch {
            guard currentRequest == requestID else { return }
            // A transient socket blip must not wipe a list the user is already
            // looking at: keep the last good rows and surface the failure as
            // state only when there is nothing to keep.
            if summaries.isEmpty {
                state = .failed(error.localizedDescription)
            }
            HostLog.session.error("Terminal hub list failed")
        }
    }

    private func fetchListOnce(
        socket: TerminalSocket,
        projects: [HostProject]
    ) async throws -> ([LiveTerminalSummary], Bool) {
        do {
            let listed = try await socket.list(conversationId: nil, projectId: nil)
            return (listed, false)
        } catch {
            guard TerminalsHubPresentation.shouldFallBackToListPerProject(error) else {
                throw error
            }
            var pages: [[LiveTerminalSummary]] = []
            for projectId in TerminalsHubPresentation.fallbackProjectIds(projects) {
                pages.append(try await socket.list(conversationId: nil, projectId: projectId))
            }
            return (TerminalsHubPresentation.merged(pages), true)
        }
    }
}
