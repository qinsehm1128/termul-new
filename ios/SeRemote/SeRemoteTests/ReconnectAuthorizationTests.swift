import Foundation
import Testing
@testable import SeRemote

/// Bug #1 regression suite: backgrounding the app triggered spurious
/// full-screen reconnects, and after an auto-reconnect every surface showed
/// the raw untranslated `"Unauthorized"` ("Un…") string.
///
/// Three independent defects compose here:
/// 1. Transient `.inactive` scene phases were treated as lifecycle events.
/// 2. A reconnected `TerminalSocket` is a fresh server-side connection whose
///    authorization map is empty until `watch`/`attach` re-runs, so
///    `set_display_mode`/`write` answered `("UNAUTHORIZED", "Unauthorized")`.
/// 3. That raw ipc string reached the UI untranslated.
@Suite("Reconnect authorization and scene lifecycle")
struct ReconnectAuthorizationTests {
    // MARK: - Scene lifecycle classification

    @Test("A transient inactive phase is not a lifecycle event")
    func inactiveIsNeverALifecycleEvent() {
        #expect(ShellConnectionLifecycle.sceneAction(
            isActive: false, isBackground: false, wasBackgrounded: false
        ) == .none)
        // Returning to active after mere chrome (Control Center, banners,
        // app-switcher peek) is equally inert.
        #expect(ShellConnectionLifecycle.sceneAction(
            isActive: true, isBackground: false, wasBackgrounded: false
        ) == .none)
    }

    @Test("Only a real background stay enters background")
    func backgroundEntersOnce() {
        #expect(ShellConnectionLifecycle.sceneAction(
            isActive: false, isBackground: true, wasBackgrounded: false
        ) == .enterBackground)
        // Repeated background samples while already backgrounded are not new.
        #expect(ShellConnectionLifecycle.sceneAction(
            isActive: false, isBackground: true, wasBackgrounded: true
        ) == .none)
    }

    @Test("Active after a background stay is the foreground return")
    func activeAfterBackgroundReturnsToForeground() {
        #expect(ShellConnectionLifecycle.sceneAction(
            isActive: true, isBackground: false, wasBackgrounded: true
        ) == .enterForeground)
    }

    @Test("Active after a transient inactive stays inert")
    func activeAfterInactiveIsStillNone() {
        #expect(ShellConnectionLifecycle.sceneAction(
            isActive: true, isBackground: false, wasBackgrounded: false
        ) == .none)
    }

    // MARK: - Output frame sequence cursor

    @Test("A live data frame carries its host seq")
    func liveFrameExposesSeq() {
        let frame = TerminalSocket.outputFrame(from: [
            "type": "data",
            "terminalId": "terminal-1",
            "seq": 41,
            "data": [65, 66, 10]
        ])
        #expect(frame?.terminalId == "terminal-1")
        #expect(frame?.data == Data([65, 66, 10]))
        #expect(frame?.gap == false)
        #expect(frame?.latestSeq == 41)
    }

    @Test("A replay frame exposes latestSeq")
    func replayFrameExposesLatestSeq() {
        let frame = TerminalSocket.outputFrame(from: [
            "type": "replay",
            "terminalId": "terminal-2",
            "gap": false,
            "latestSeq": 12,
            "chunks": [
                ["seq": 11, "data": [104, 105]],
                ["seq": 12, "data": [10]]
            ]
        ])
        #expect(frame?.latestSeq == 12)
        #expect(frame?.data == Data([104, 105, 10]))
        #expect(frame?.gap == false)
    }

    @Test("A replay frame without latestSeq falls back to the last chunk seq")
    func replayFrameFallsBackToLastChunkSeq() {
        let frame = TerminalSocket.outputFrame(from: [
            "type": "replay",
            "terminalId": "terminal-3",
            "gap": true,
            "chunks": [
                ["seq": 7, "data": [120]],
                ["seq": 9, "data": [121]]
            ]
        ])
        #expect(frame?.latestSeq == 9)
        #expect(frame?.gap == true)
    }

    @Test("Non-output frames and seq-less frames map to nil")
    func nonOutputFramesMapToNil() {
        #expect(TerminalSocket.outputFrame(from: ["type": "event"]) == nil)
        #expect(TerminalSocket.outputFrame(from: ["type": "data"]) == nil)
        #expect(TerminalSocket.outputFrame(from: ["type": "replay", "chunks": []]) == nil)
        // A frame without a cursor still maps (older hosts), just seq-less.
        let legacy = TerminalSocket.outputFrame(from: [
            "type": "data",
            "terminalId": "terminal-4",
            "data": [10]
        ])
        #expect(legacy != nil)
        #expect(legacy?.latestSeq == nil)
    }

    @Test("The legacy tuple mapping stays byte-identical")
    func legacyTupleMappingUnchanged() {
        let output = TerminalSocket.output(from: [
            "type": "data",
            "terminalId": "terminal-5",
            "seq": 99,
            "data": [111, 107]
        ])
        #expect(output?.terminalId == "terminal-5")
        #expect(output?.data == Data([111, 107]))
        #expect(output?.gap == false)
        // The tuple API has no cursor position to fill.
        #expect(Mirror(reflecting: output!).children.count == 3)
    }

    // MARK: - UNAUTHORIZED localization

    @Test("UNAUTHORIZED never surfaces the raw Unauthorized literal")
    func unauthorizedCodeIsLocalized() {
        let byCode = HostError.ipc("Unauthorized", "UNAUTHORIZED")
        #expect(byCode.localizedDescription != "Unauthorized")
        #expect(!byCode.localizedDescription.isEmpty)

        let byMessage = HostError.ipc("Unauthorized", "NETWORK_ERROR")
        #expect(byMessage.localizedDescription != "Unauthorized")

        let lowercase = HostError.ipc("Unauthorized", "unauthorized")
        #expect(lowercase.localizedDescription != "Unauthorized")
    }

    @Test("Other ipc errors keep their host message")
    func otherIpcErrorsPassThrough() {
        let error = HostError.ipc("Terminal Core owns this shell", "VALIDATION_ERROR")
        #expect(error.localizedDescription == "Terminal Core owns this shell")
    }

    // MARK: - TerminalStore cursor tracking

    @Test("Output frames advance the catalog cursor to the host seq")
    @MainActor
    func storeTracksHostCursor() {
        let store = TerminalStore()
        store.terminals = [LiveTerminal(
            id: "T1", claim: nil, lastSeq: 0, cols: 80, rows: 24,
            title: "zsh", cwd: nil, gitBranch: nil, owned: false
        )]

        // A frame authored at host seq 7 sets the cursor to 7, not to 1.
        store.deliverOutput(terminalId: "T1", data: Data("ls\n".utf8), latestSeq: 7)
        #expect(store.terminals.first?.lastSeq == 7)

        // The cursor never regresses to an older frame's seq.
        store.deliverOutput(terminalId: "T1", data: Data("ok".utf8), latestSeq: 4)
        #expect(store.terminals.first?.lastSeq == 7)

        // It advances with the host.
        store.deliverOutput(terminalId: "T1", data: Data("\n".utf8), latestSeq: 12)
        #expect(store.terminals.first?.lastSeq == 12)

        // Hosts without a seq on the frame keep the monotonic +1 fallback.
        store.deliverOutput(terminalId: "T1", data: Data("!".utf8))
        #expect(store.terminals.first?.lastSeq == 13)
    }

    @Test("The resume cursor survives a catalog refresh that drops the row")
    @MainActor
    func resumeCursorSurvivesCatalogRefresh() {
        let store = TerminalStore()
        store.terminals = [LiveTerminal(
            id: "T1", claim: nil, lastSeq: 0, cols: 80, rows: 24,
            title: "zsh", cwd: nil, gitBranch: nil, owned: false
        )]
        store.deliverOutput(terminalId: "T1", data: Data("build".utf8), latestSeq: 55)
        #expect(store.lastWatchedSeq(for: "T1") == 55)

        // A mid-reconnect catalog refresh (or an eviction) must not lose the
        // cursor the re-watch needs: the side channel outlives the rows.
        store.terminals = []
        #expect(store.lastWatchedSeq(for: "T1") == 55)

        // Unknown terminals resume from zero.
        #expect(store.lastWatchedSeq(for: "unknown") == 0)
    }

    @Test("The socket frame hook delivers each frame exactly once")
    @MainActor
    func socketFrameHookDeliversOnce() async {
        let socket = TerminalSocket()
        let store = TerminalStore()
        store.attach(
            socket: socket,
            origin: URL(string: "http://192.168.6.105:53231")!,
            credentials: HostCredentials(accessURL: URL(string: "http://192.168.6.105:53231")!, bearer: "tok")
        )
        store.terminals = [LiveTerminal(
            id: "T1", claim: nil, lastSeq: 0, cols: 80, rows: 24,
            title: "zsh", cwd: nil, gitBranch: nil, owned: false
        )]
        store.activeId = "T1"

        var deliveries: [Data] = []
        store.installFeed(for: "T1") { data, _ in
            deliveries.append(data)
        }

        guard let frame = TerminalSocket.outputFrame(from: [
            "type": "data", "terminalId": "T1", "seq": 21, "data": [104, 105]
        ]) else {
            Issue.record("frame should map")
            return
        }
        socket.onOutputFrame?(frame)
        // The store coalesces output through a 16 ms MainActor window; under
        // full-suite parallel execution MainActor hops can queue >80 ms.
        for _ in 0 ..< 40 where deliveries.isEmpty {
            try? await Task.sleep(for: .milliseconds(25))
        }
        // Give any accidental duplicate delivery a beat to land as well.
        try? await Task.sleep(for: .milliseconds(30))

        #expect(deliveries.count == 1, "one frame must be delivered exactly once")
        #expect(deliveries.first == Data([104, 105]))
        #expect(store.terminals.first?.lastSeq == 21)
    }

    @Test("A reconnect hook with no live socket is a clean no-op")
    @MainActor
    func recoveryWithoutLiveSocketIsSafe() async {
        let socket = TerminalSocket()
        let store = TerminalStore()
        store.attach(
            socket: socket,
            origin: URL(string: "http://192.168.6.105:53231")!,
            credentials: HostCredentials(accessURL: URL(string: "http://192.168.6.105:53231")!, bearer: "tok")
        )
        store.errorMessage = "previous failure"

        // No connection, no watch, no viewer: recovery must neither crash nor
        // invent requests on a dead socket.
        await store.recoverAfterReconnect()
        #expect(store.errorMessage == "previous failure")
    }

    @Test("Recoverable write classifier retries stale transport and UNAUTHORIZED but never revoked or forbidden")
    func recoverableWriteClassifier() {
        #expect(TerminalStore.isRecoverableWriteFailure(HostError.network("timed out")) == true)
        #expect(TerminalStore.isRecoverableWriteFailure(HostError.ipc("Unauthorized", "UNAUTHORIZED")) == true)
        #expect(TerminalStore.isRecoverableWriteFailure(HostError.ipc("gone", "TERMINAL_NOT_FOUND")) == false)
        #expect(TerminalStore.isRecoverableWriteFailure(HostError.deviceRevoked) == false)
        #expect(TerminalStore.isRecoverableWriteFailure(HostError.forbidden("terminal.input")) == false)
    }

    @Test("Transient hub failures preserve TerminalLastSeen so reconnect can still resume the last terminal")
    func lastSeenClearedOnlyOnAuthoritativeHostAnswer() {
        #expect(ConnectedShellScreen.canClearMissingLastSeen(hubState: .idle) == false)
        #expect(ConnectedShellScreen.canClearMissingLastSeen(hubState: .loading) == false)
        #expect(ConnectedShellScreen.canClearMissingLastSeen(hubState: .failed("Disconnected from the host.")) == false)
        #expect(ConnectedShellScreen.canClearMissingLastSeen(hubState: .loaded) == true)
        #expect(ConnectedShellScreen.canClearMissingLastSeen(hubState: .empty) == true)

        #expect(ConnectedShellScreen.canClearMissingQuickLastSeen(quickState: .failed("net")) == false)
        #expect(ConnectedShellScreen.canClearMissingQuickLastSeen(quickState: .loading) == false)
        #expect(ConnectedShellScreen.canClearMissingQuickLastSeen(quickState: .loaded) == true)
        #expect(ConnectedShellScreen.canClearMissingQuickLastSeen(quickState: .empty) == true)
    }

    @Test("Disconnected socket reports not recently active")
    @MainActor
    func disconnectedSocketIsNotRecentlyActive() {
        let socket = TerminalSocket()
        #expect(socket.isRecentlyActive() == false)
        #expect(socket.isConnecting == false)
    }

    // MARK: - Mid-session drops

    @Test("A late reply never resets a socket that is still receiving frames")
    func timeoutKeepsABusySocket() {
        let timeout = Duration.seconds(10)
        // 10 s without a reply, but a frame arrived 2 s ago: keep waiting
        // until 10 s of silence would have passed.
        #expect(TerminalSocket.timeoutVerdict(
            waited: .seconds(10), silentFor: .seconds(2), timeout: timeout
        ) == .keepWaiting(.seconds(8)))
        // Still busy at the cap: fail the request, keep the socket.
        #expect(TerminalSocket.timeoutVerdict(
            waited: .seconds(40), silentFor: .seconds(1), timeout: timeout
        ) == .failKeepingSocket)
        // The remaining wait never overshoots the cap.
        #expect(TerminalSocket.timeoutVerdict(
            waited: .seconds(37), silentFor: .seconds(1), timeout: timeout
        ) == .keepWaiting(.seconds(3)))
    }

    @Test("Only a full timeout of inbound silence resets the socket")
    func timeoutResetsASilentSocket() {
        let timeout = Duration.seconds(10)
        #expect(TerminalSocket.timeoutVerdict(
            waited: .seconds(10), silentFor: .seconds(10), timeout: timeout
        ) == .failAndResetSocket)
        #expect(TerminalSocket.timeoutVerdict(
            waited: .seconds(25), silentFor: .seconds(12), timeout: timeout
        ) == .failAndResetSocket)
    }

    @Test("An unacknowledged write is never resent")
    func unconfirmedWriteIsNotRecoverable() {
        #expect(TerminalStore.isRecoverableWriteFailure(TerminalWriteUnconfirmed()) == false)
    }

    @Test("The socket message limit covers the host's largest frame")
    func messageLimitCoversHostFrames() {
        // Host outbound budget is 8 MiB per frame (web/sink.rs).
        #expect(HostTunnelSession.maximumMessageBytes >= 8 * 1024 * 1024)
    }

    @Test("Input that never left the device stays resendable")
    @MainActor
    func writeWithoutASocketIsResendable() async {
        let socket = TerminalSocket()
        do {
            try await socket.write(terminalId: "terminal-1", data: "x")
            Issue.record("write without a socket must throw")
        } catch {
            #expect(error is TerminalWriteUnconfirmed == false)
            #expect(TerminalStore.isRecoverableWriteFailure(error) == true)
        }
    }

    // MARK: - Transport retry classification & single reconnect retry

    @Test("Retryable transport classifier accepts only transient transport errors and rejects auth/IPC errors")
    func retryableTransportClassifier() {
        #expect(TerminalSocket.isRetryableTransportError(HostError.network("The terminal host did not respond. Try again.")) == true)
        #expect(TerminalSocket.isRetryableTransportError(HostError.network("Disconnected from the host.")) == true)
        #expect(TerminalSocket.isRetryableTransportError(TerminalFrameNotSent(message: "closed")) == true)
        #expect(TerminalSocket.isRetryableTransportError(SeQuicTransport.TransportError.notReady) == true)
        #expect(TerminalSocket.isRetryableTransportError(SeQuicTransport.TransportError.streamClosed) == true)
        #expect(TerminalSocket.isRetryableTransportError(SeQuicTransport.TransportError.timeout("ping")) == true)
        #expect(TerminalSocket.isRetryableTransportError(URLError(.networkConnectionLost)) == true)
        #expect(TerminalSocket.isRetryableTransportError(URLError(.timedOut)) == true)

        // Terminal auth / permission / IPC / cancellation errors must NEVER retry.
        #expect(TerminalSocket.isRetryableTransportError(HostError.deviceRevoked) == false)
        #expect(TerminalSocket.isRetryableTransportError(HostError.forbidden("terminal.read")) == false)
        #expect(TerminalSocket.isRetryableTransportError(HostError.rePairingRequired("rotated")) == false)
        #expect(TerminalSocket.isRetryableTransportError(HostError.ipc("Unauthorized", "UNAUTHORIZED")) == false)
        #expect(TerminalSocket.isRetryableTransportError(HostError.ipc("Missing", "TERMINAL_NOT_FOUND")) == false)
        #expect(TerminalSocket.isRetryableTransportError(HostError.ipc("Invalid", "VALIDATION_ERROR")) == false)
        #expect(TerminalSocket.isRetryableTransportError(HostError.unexpected("bad url")) == false)
        #expect(TerminalSocket.isRetryableTransportError(TerminalWriteUnconfirmed()) == false)
        #expect(TerminalSocket.isRetryableTransportError(CancellationError()) == false)
        #expect(TerminalSocket.isRetryableTransportError(SeQuicTransport.TransportError.pinRejected) == false)
        #expect(TerminalSocket.isRetryableTransportError(SeQuicTransport.TransportError.cancelled) == false)
        #expect(TerminalSocket.isRetryableTransportError(URLError(.cancelled)) == false)
    }

    @Test("Transient transport failure triggers one reconnect and succeeds on retry")
    func retryOnceRecoversAfterSingleTransportDrop() async throws {
        var attempts = 0
        var retries = 0

        let value = try await TerminalSocket.retryOnceOnTransportFailure(
            operation: {
                attempts += 1
                if attempts == 1 {
                    throw HostError.network("The terminal host did not respond. Try again.")
                }
                return "recovered"
            },
            onRetry: { _ in
                retries += 1
            }
        )

        #expect(value == "recovered")
        #expect(attempts == 2)
        #expect(retries == 1)
    }

    @Test("Repeated transport failure stops after one retry and surfaces the second error")
    func retryOnceStopsAfterSecondFailure() async {
        var attempts = 0
        var retries = 0

        do {
            _ = try await TerminalSocket.retryOnceOnTransportFailure(
                operation: { () async throws -> String in
                    attempts += 1
                    throw HostError.network("attempt-\(attempts)")
                },
                onRetry: { _ in
                    retries += 1
                }
            )
            Issue.record("expected second failure to throw")
        } catch let error as HostError {
            if case .network(let message) = error {
                #expect(message == "attempt-2")
            } else {
                Issue.record("expected HostError.network")
            }
        } catch {
            Issue.record("unexpected error type: \(error)")
        }

        #expect(attempts == 2)
        #expect(retries == 1)
    }

    @Test("Revoked, forbidden, re-pairing, and IPC errors never trigger a transport retry")
    func nonRetryableErrorsFailImmediatelyWithoutRetry() async {
        let nonRetryable: [Error] = [
            HostError.deviceRevoked,
            HostError.forbidden("terminal.read"),
            HostError.rePairingRequired("rotated"),
            HostError.ipc("Unauthorized", "UNAUTHORIZED"),
            HostError.ipc("Missing", "TERMINAL_NOT_FOUND"),
        ]

        for sample in nonRetryable {
            var attempts = 0
            var retries = 0
            do {
                _ = try await TerminalSocket.retryOnceOnTransportFailure(
                    operation: { () async throws -> Int in
                        attempts += 1
                        throw sample
                    },
                    onRetry: { _ in
                        retries += 1
                    }
                )
                Issue.record("expected error to propagate")
            } catch {
                // Expected.
            }
            #expect(attempts == 1)
            #expect(retries == 0)
        }
    }
}
