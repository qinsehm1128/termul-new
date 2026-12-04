import Foundation
import CoreGraphics
import Observation
import UIKit

enum DesktopConnectionState: Equatable {
    case idle, connecting, streaming, reconnecting, paused, revoked
}

/// Ordered meta acknowledgments fence frames from earlier display subscriptions.
/// In particular A→B→A must not accept the old A's in-flight sequence as the new stream.
nonisolated struct DesktopDisplayFence {
    private(set) var pending: [String] = []
    private(set) var acknowledged: String?

    mutating func request(_ display: String) { pending.append(display); acknowledged = nil }
    mutating func acknowledge(_ display: String) -> Bool {
        guard pending.first == display else { return false }
        pending.removeFirst()
        guard pending.isEmpty else { return false }
        acknowledged = display
        return true
    }
    func accepts(_ display: String) -> Bool { pending.isEmpty && acknowledged == display }
    mutating func reset() { pending.removeAll(); acknowledged = nil }
}

/// One desktop transport per workspace. It never owns or changes a terminal PTY.
@MainActor
@Observable
final class DesktopSocket {
    /// Pointer moves flush at 60 Hz; tests assert this stays at most 17ms.
    nonisolated static let pointerFlushMilliseconds = 16
    private(set) var state: DesktopConnectionState = .idle
    private(set) var info: DesktopInfo?
    private(set) var displays: [DesktopDisplay] = []
    private(set) var selectedDisplay: String?
    /// Latest rendered frame: zero-copy video sample buffer or JPEG composite.
    private(set) var frame: DesktopRenderedFrame?
    /// Pixel size of the displayed desktop (video or JPEG), for the viewfinder.
    private(set) var frameSize: CGSize = .zero
    /// JPEG composite only; nil while a video codec is streaming.
    private(set) var image: CGImage?
    /// When `frame` was decoded, so a capture can tell a live frame from a
    /// stream that stopped hours ago. `nil` whenever `frame` is `nil`.
    private(set) var imageUpdatedAt: Date?
    /// True when the host hides its OS cursor; the canvas then draws a visible
    /// native-style virtual pointer instead of a subtle hint.
    private(set) var cursorHidden = false
    /// Codec requested by the latest `start` / confirmed by `meta`.
    private(set) var activeCodec: DesktopCodec = .jpeg
    private(set) var issue: DesktopIssue?
    private(set) var controlEnabled = false
    private(set) var controlActive = false
    /// Quality tier applied to `start` and `reconfigure`; persisted by the view.
    private(set) var qualityPreset: DesktopQualityPreset = .balanced
    /// Transient clipboard notice, e.g. "已同步剪贴板"; cleared by the view after a beat.
    private(set) var clipboardNotice: String?
    /// Fired each time a decoded frame is published to the canvas (for live FPS telemetry).
    var onFrameRendered: (@MainActor (DesktopCodec) -> Void)?
    /// Fired when streaming stops/closes so telemetry resets FPS cleanly.
    var onStreamStopped: (@MainActor () -> Void)?
    /// Latest smoothed transport RTT in ms (nil when unknown), fed to the
    /// host's closed-loop ABR in every 500 ms stats report.
    @ObservationIgnored var rttProvider: (@MainActor () -> Int?)?

    @ObservationIgnored private var http: HostHTTP?
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var urlSession: URLSession?
    @ObservationIgnored private var gate: HostWebSocketOpenGate?
    @ObservationIgnored private let frameWorker = DesktopFrameWorker()
    @ObservationIgnored private var frameTask: Task<Void, Never>?
    @ObservationIgnored private var frameConfiguration: Task<Void, Never>?
    @ObservationIgnored private var frameGeneration = 0
    @ObservationIgnored private var connectionTask: Task<Void, Never>?
    @ObservationIgnored private var sendTask: Task<Void, Never>?
    @ObservationIgnored private var heartbeatTask: Task<Void, Never>?
    @ObservationIgnored private var pointerTask: Task<Void, Never>?
    @ObservationIgnored private var statsTask: Task<Void, Never>?
    // 60 Hz pointer delivery: coalesced latest-value moves flush every 16.7ms.
    @ObservationIgnored private var pointerCoalescer = DesktopPointerCoalescer(interval: DesktopPointerCoalescer.frameInterval)
    @ObservationIgnored private var clipboardSync = DesktopClipboardSyncState()
    @ObservationIgnored private var heldKeys: [String: DesktopModifiers] = [:]
    @ObservationIgnored private var heldButtons: Set<String> = []
    @ObservationIgnored private var authenticated = false
    @ObservationIgnored private var h264Disabled = false
    @ObservationIgnored private var hevcDisabled = false
    @ObservationIgnored private var lastServerError: (code: String, capability: String?)?
    /// What the current host allows this phone to do, set only from `meta`
    /// and cleared on every (re)connect. Empty means an old host: no `recover`,
    /// no new stats fields, byte-for-byte today's wire traffic (RV-006).
    @ObservationIgnored private var streamFeatures: Set<DesktopStreamFeature> = []
    private var visible = false
    private var backgrounded = false
    private var generation = 0
    /// `se-wire/1` channel 0x05 + unreliable datagrams. When attached and
    /// connected, control/keyframe JSON and video ride QUIC; pointer moves use
    /// `0x11` datagrams. Any transport failure falls back to the WebSocket.
    @ObservationIgnored private var quic: SeQuicTransport?
    @ObservationIgnored private var quicStream: SeQuicChannelStream?
    @ObservationIgnored private var isOnQuic = false
    @ObservationIgnored private var quicReceiveTask: Task<Void, Error>?
    @ObservationIgnored private var datagramObserver: UUID?

    func configure(http: HostHTTP) { self.http = http }

    /// Hand the desktop channel a live QUIC transport. A nil or not-ready
    /// transport keeps the WebSocket path. A runtime transport loss is handled
    /// by the QUIC receive loop (which triggers the normal reconnect), so this
    /// never force-reopens a closing socket.
    func attachQuic(_ transport: SeQuicTransport?) {
        quic = transport
        if transport == nil || transport?.isReady != true {
            if isOnQuic || quicReceiveTask != nil {
                disposeQuicChannel()
                if !visible, state != .revoked {
                    state = .idle
                }
            }
        }
    }

    /// Whether an owner has asked this socket to stream. `close()` clears it,
    /// and only for this instance: sockets never share lifecycle state.
    var isOpen: Bool { visible }

    private func publish(frame: DesktopRenderedFrame?) {
        self.frame = frame
        image = frame?.cgImage
        frameSize = frame?.size ?? .zero
        imageUpdatedAt = frame == nil ? nil : Date()
        if frame != nil {
            onFrameRendered?(activeCodec)
        } else {
            onStreamStopped?()
        }
    }

    /// One-shot bitmap of the current frame (video frames pay one CPU copy)
    /// for the viewfinder crop and share flows.
    func snapshotImage() -> CGImage? {
        frame?.snapshotCGImage()
    }

    /// Requests a fresh keyframe, e.g. after the video layer failed or the app
    /// returned from background.
    func requestKeyframe() {
        guard authenticated, selectedDisplay != nil else { return }
        enqueue(["type": "keyframe"])
    }

    deinit { frameWorker.finish() }

    private func configureFrames(display: String?, newStream: Bool = false) {
        if frameTask == nil {
            let worker = frameWorker
            frameTask = Task { [weak self] in
                await worker.run { [weak self] update in
                    guard let self, self.frameGeneration == update.generation,
                          self.selectedDisplay == update.display, self.authenticated else { return }
                    if let codec = update.fallbackFromCodec {
                        HostLog.session.error("desktop codec \(codec.rawValue, privacy: .public) failed 3 decodes; falling back one tier")
                        self.restartWithFallback(from: codec)
                    } else if let recovery = update.recovery {
                        // The decoder already rate limited this (1.5 s) and
                        // escalates an unanswered `recover` to `keyframe`.
                        if case .recover = recovery {
                            HostLog.session.info("desktop decoder lost ancestry; requesting LTR recovery")
                        } else {
                            HostLog.session.info("desktop decoder lost ancestry (gap or missing IDR); requesting keyframe")
                        }
                        self.enqueue(DesktopSocket.recoveryMessage(recovery))
                    } else if let frame = update.frame {
                        self.publish(frame: frame)
                        self.state = .streaming
                    }
                }
            }
        }
        // Advance the publication fence synchronously, before the actor hop.
        frameGeneration += 1
        let token = frameGeneration
        let previous = frameConfiguration
        let worker = frameWorker
        frameConfiguration = Task { [weak self] in
            // Preserve every A→B→A request for ordered meta acknowledgments.
            await previous?.value
            let preview = await worker.configure(generation: token, display: display, newStream: newStream)
            guard let self, self.frameGeneration == token, display != nil else { return }
            self.publish(frame: preview.map { .image($0) })
        }
    }

    func open() async {
        guard state != .revoked else { return }
        visible = true
        guard !backgrounded, connectionTask == nil else { return }
        generation += 1
        let epoch = generation
        connectionTask = Task { [weak self] in
            guard let self else { return }
            await self.run(epoch: epoch)
            if self.generation == epoch { self.connectionTask = nil }
        }
    }

    func close() {
        visible = false
        disconnect()
        if state != .revoked { state = .idle }
    }

    func revoke() {
        visible = false
        disconnect()
        state = .revoked
        publish(frame: nil)
        displays = []
    }

    func handleLifecycle(isBackground: Bool) {
        backgrounded = isBackground
        if isBackground {
            disconnect()
            if state != .revoked { state = .paused }
        } else if visible, state != .revoked {
            Task { await open() }
        }
    }

    /// Switching monitors keeps an active control session: the host carries the
    /// controller across `switch_display`, so the device must not drop it.
    func selectDisplay(_ display: String) {
        guard displays.contains(where: { $0.id == display }), display != selectedDisplay else { return }
        // A held pointer or key belongs to the previous display; release the
        // press but keep `controlActive` so the user can keep driving the host.
        releaseHeldInput()
        selectedDisplay = display
        publish(frame: nil)
        // Tokens belong to the previous display's reference; drop them before
        // the host can refresh against one (RV-010). configureFrames also resets
        // the estimator for the new stream's host `ts` on the actor.
        frameWorker.clearLTRAcks()
        configureFrames(display: display)
        issue = nil
        if authenticated {
            state = .connecting
            enqueue(["type": "switch_display", "display": display])
            enqueue(["type": "keyframe"])
        }
    }

    /// Applies a quality tier without tearing down the stream or dropping control.
    /// A not-yet-authenticated socket only remembers the preset for the next `start`.
    func reconfigure(preset: DesktopQualityPreset) {
        qualityPreset = preset
        guard authenticated, state != .revoked, selectedDisplay != nil else { return }
        HostLog.session.info("desktop reconfigure preset=\(preset.rawValue, privacy: .public) quic=\(self.isOnQuic, privacy: .public)")
        // The new encoder settings produce a fresh IDR; tokens from the old
        // session must not be acknowledged against it (RV-010).
        frameWorker.clearLTRAcks()
        enqueue(preset.reconfigureMessage)
        enqueue(["type": "keyframe"])
    }

    func clearClipboardNotice() { clipboardNotice = nil }

    /// Phone -> host: writes the text into the host clipboard.
    func sendClipboard(_ text: String) {
        guard controlActive, controlEnabled, state == .streaming else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        clipboardSync.didPush(trimmed)
        enqueue(DesktopClipboardRequest.set(trimmed))
        clipboardNotice = String(localized: "已发送剪贴板")
    }

    /// Host -> phone: asks the host to reply with `clipboard_sync`.
    func requestClipboard() {
        guard controlActive, controlEnabled, state == .streaming else { return }
        enqueue(DesktopClipboardRequest.get)
    }

    /// Host `clipboard_sync` payload. Deduplicated against the last synced or
    /// pushed text; returns true when the pasteboard should change.
    func applyHostClipboard(_ text: String) -> Bool {
        guard clipboardSync.acceptHostText(text) else { return false }
        UIPasteboard.general.string = text
        clipboardNotice = String(localized: "已同步剪贴板")
        return true
    }

    func setControlActive(_ enabled: Bool) {
        guard enabled != controlActive else { return }
        if !enabled {
            pointerCoalescer.reset()
            pointerTask?.cancel()
            pointerTask = nil
            releaseHeldInput()
        }
        controlActive = enabled && controlEnabled && state == .streaming
    }

    /// Sends `left up` / key up for everything this socket holds, used when
    /// control ends or the display changes under an active controller.
    private func releaseHeldInput() {
        for button in heldButtons { enqueue(DesktopInputMessage.button(button: button, down: false).json) }
        for (code, modifiers) in heldKeys {
            enqueue(DesktopInputMessage.key(code: code, down: false, modifiers: modifiers).json)
        }
        heldButtons.removeAll()
        heldKeys.removeAll()
    }

    func send(_ message: DesktopInputMessage) {
        guard controlActive, controlEnabled, state == .streaming else { return }
        switch message {
        case .pointer:
            pointerCoalescer.offer(message)
            guard pointerTask == nil else { return }
            // 60 Hz pointer flush on the ordered control stream: coalesced
            // latest-value moves keep clicks and drags strictly after their pointer.
            pointerTask = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(16))
                guard !Task.isCancelled, let self else { return }
                self.flushPointer()
                self.pointerTask = nil
            }
        case .button(let button, let down):
            flushPointer()
            if down { heldButtons.insert(button) } else { heldButtons.remove(button) }
            enqueue(message.json)
        case .key(let code, let down, let modifiers):
            flushPointer()
            if down { heldKeys[code] = modifiers } else { heldKeys.removeValue(forKey: code) }
            enqueue(message.json)
        default:
            // The click/drag must never overtake its final pointer position.
            flushPointer()
            enqueue(message.json)
        }
    }

    private func flushPointer() {
        guard let pointer = pointerCoalescer.take() else { return }
        // Keep pointer moves on the ordered text control stream so clicks/drags
        // never overtake the preceding pointer position and older hosts whose
        // QUIC bridge forwarded 0x11 datagrams as binary WS frames accept them.
        enqueue(pointer.json)
    }

    private func disconnect() {
        generation += 1
        connectionTask?.cancel()
        connectionTask = nil
        invalidateTransport()
    }

    private func invalidateTransport() {
        authenticated = false
        streamFeatures = []
        frameWorker.setRecoveryAllowed(false)
        configureFrames(display: nil, newStream: true)
        controlActive = false
        pointerCoalescer.reset()
        clipboardSync.reset()
        clipboardNotice = nil
        heldKeys.removeAll()
        heldButtons.removeAll()
        pointerTask?.cancel()
        pointerTask = nil
        sendTask?.cancel()
        sendTask = nil
        heartbeatTask?.cancel()
        heartbeatTask = nil
        statsTask?.cancel()
        statsTask = nil
        quicReceiveTask?.cancel()
        quicReceiveTask = nil
        quicStream?.close()
        quicStream = nil
        isOnQuic = false
        if let datagramObserver {
            quic?.removeObserver(datagramObserver)
            self.datagramObserver = nil
        }
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        gate = nil
        urlSession?.invalidateAndCancel()
        urlSession = nil
    }

    private func run(epoch: Int) async {
        var attempt = 0
        while visible, !backgrounded, generation == epoch, !Task.isCancelled {
            state = attempt == 0 && frame == nil ? .connecting : .reconnecting
            do {
                try await connect(epoch: epoch)
                guard generation == epoch else { return }
                if isOnQuic {
                    guard let receiveLoop = quicReceiveTask else { return }
                    try await receiveLoop.value
                    return
                }
                guard let socket else { return }
                while !Task.isCancelled, generation == epoch {
                    let message = try await socket.receive()
                    guard generation == epoch else { return }
                    try await receive(message, epoch: epoch)
                }
                return
            } catch {
                guard generation == epoch, !Task.isCancelled else { return }
                if socket?.closeCode == .policyViolation {
                    gate?.handleClose(.policyViolation)
                    publishRevocation()
                    return
                }
                if case HostError.deviceRevoked = error { publishRevocation(); return }
                if (socket?.closeCode == .normalClosure || socket?.closeCode == .goingAway),
                   let lastServerError {
                    issue = DesktopIssue(code: lastServerError.code, capability: lastServerError.capability)
                    invalidateTransport()
                    state = .idle
                    return
                }
                if case HostError.rePairingRequired = error {
                    issue = DesktopIssue(code: "UNAUTHORIZED")
                    invalidateTransport()
                    state = .idle
                    return
                }
                if case HostError.forbidden(let capability) = error {
                    issue = DesktopIssue(code: "FORBIDDEN", capability: capability)
                    invalidateTransport()
                    state = .idle
                    return
                }
                if case HostError.ipc(_, let code) = error {
                    issue = DesktopIssue(code: code)
                    invalidateTransport()
                    state = .idle
                    return
                }
                invalidateTransport()
                state = .reconnecting
                attempt += 1
                try? await Task.sleep(for: .seconds(min(8, 1 << min(attempt - 1, 3))))
            }
        }
    }

    private func connect(epoch: Int) async throws {
        lastServerError = nil
        streamFeatures = []
        guard let http else { throw HostError.unexpected("Desktop transport is not configured") }
        let metadata = try await http.desktopInfo()
        guard generation == epoch, !Task.isCancelled else { throw CancellationError() }
        // A JPEG fallback is sticky for this socket's lifetime: reconnect must
        // not re-request h264 just because the old cached info still lists it.
        // Only a fresh info that newly advertises h264 clears the flag.
        let advertisedBefore = info?.supportedCodecs.contains(DesktopCodec.h264.rawValue) ?? false
        let advertisesNow = metadata.supportedCodecs.contains(DesktopCodec.h264.rawValue)
        let hevcBefore = info?.supportedCodecs.contains(DesktopCodec.hevc.rawValue) ?? false
        let hevcNow = metadata.supportedCodecs.contains(DesktopCodec.hevc.rawValue)
        info = metadata
        if h264Disabled && advertisesNow && !advertisedBefore {
            h264Disabled = false
        }
        if hevcDisabled && hevcNow && !hevcBefore {
            hevcDisabled = false
        }
        displays = metadata.displays
        controlEnabled = metadata.controlEnabled
        if !metadata.supported { throw HostError.ipc("", "SCREEN_UNSUPPORTED") }
        if !metadata.viewEnabled { throw HostError.ipc("", "DESKTOP_DISABLED") }
        if !metadata.permissions.screenRecording { throw HostError.ipc("", "SCREEN_PERMISSION_REQUIRED") }
        if !displays.contains(where: { $0.id == selectedDisplay }) {
            selectedDisplay = displays.first(where: \.isPrimary)?.id ?? displays.first?.id
        }
        guard let display = selectedDisplay else { throw HostError.ipc("", "DISPLAY_NOT_FOUND") }
        // QUIC first on channel 0x05. An access denial from the server is
        // rethrown; only a transport-level failure falls back to the socket.
        if let quic, quic.isReady {
            do {
                try await connectOverQuic(quic, http: http, display: display, epoch: epoch)
                return
            } catch let error as HostError {
                disposeQuicChannel()
                throw error
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                HostLog.session.info("Desktop QUIC stream unavailable (\(error.localizedDescription, privacy: .public)); falling back to WebSocket")
                disposeQuicChannel()
            }
        }
        var components = URLComponents(url: http.origin, resolvingAgainstBaseURL: false)
        components?.scheme = http.origin.scheme == "https" ? "wss" : "ws"
        components?.path = "/remote/desktop/stream"
        components?.query = nil
        components?.fragment = nil
        guard let url = components?.url else { throw HostError.unexpected("Invalid desktop WebSocket URL") }
        var request = URLRequest(url: url, timeoutInterval: HostTunnelSession.handshakeSeconds)
        request.assumesHTTP3Capable = false
        request.setValue(http.credentials.originString, forHTTPHeaderField: "Origin")
        let gate = HostWebSocketOpenGate { [weak self] in
            Task { @MainActor in
                guard let self, self.generation == epoch else { return }
                self.publishRevocation()
            }
        }
        let session = HostTunnelSession.make(delegate: gate)
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 64 * 1024 * 1024
        self.gate = gate
        self.urlSession = session
        self.socket = socket
        socket.resume()
        try await gate.waitForOpen()
        guard generation == epoch else { throw CancellationError() }
        let id = UUID().uuidString
        try await write(["id": id, "type": "authenticate", "payload": ["token": http.credentials.bearer ?? ""]], to: socket)
        let response = try await Self.authenticationResponse(from: socket)
        guard generation == epoch else { throw CancellationError() }
        guard case .string(let text) = response,
              let data = text.data(using: .utf8),
              let object = try? WireJSON.object(from: data) else {
            throw HostError.network(String(localized: "Desktop connection interrupted."))
        }
        if let code = object["code"] as? String {
            try throwFailure(code: code, capability: object["capability"] as? String)
        }
        guard object["id"] as? String == id, object["success"] as? Bool == true else {
            throw HostError.network(String(localized: "Desktop connection interrupted."))
        }
        let activeDisplay = selectedDisplay ?? display
        configureFrames(display: activeDisplay, newStream: true)
        await frameConfiguration?.value
        guard generation == epoch else { throw CancellationError() }
        authenticated = true
        // Startup joins the same ordered queue as subsequent display switches and inputs.
        // h264Disabled stays sticky across reconnects (see connect()).
        startStream(display: activeDisplay)
        startHeartbeat(socket: socket, epoch: epoch)
        startStats(epoch: epoch)
        issue = nil
    }

    /// Open one `se-wire/1` desktop stream (channel 0x05), authenticate, and
    /// stream control/keyframe JSON plus binary frames over it. Desktop video
    /// chunks and pointer moves additionally use QUIC datagrams.
    private func connectOverQuic(_ transport: SeQuicTransport, http: HostHTTP, display: String, epoch: Int) async throws {
        let stream = try await transport.openChannel(.desktop)
        guard generation == epoch else { throw CancellationError() }
        quicStream = stream
        isOnQuic = true
        // New host desktop stream => sequence numbers restart at 0.
        transport.resetDesktopFrameSequencing()
        subscribeDatagrams(transport)
        let id = UUID().uuidString
        let auth: [String: Any] = [
            "id": id,
            "type": "authenticate",
            "payload": ["token": http.credentials.bearer ?? ""]
        ]
        try await stream.sendText(jsonText(auth))
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while true {
            let remaining = ContinuousClock.now.duration(to: deadline)
            guard remaining > .zero else {
                throw HostError.network(String(localized: "Desktop connection interrupted."))
            }
            guard let frame = try await stream.receiveFrame(timeout: remaining) else { continue }
            guard frame.type == .text, let object = SeWireJSON.object(from: frame.payload) else { continue }
            if let code = object["code"] as? String {
                try throwFailure(code: code, capability: object["capability"] as? String)
            }
            if object["id"] as? String == id, object["success"] as? Bool == true { break }
        }
        guard generation == epoch else { throw CancellationError() }
        configureFrames(display: display, newStream: true)
        await frameConfiguration?.value
        guard generation == epoch else { throw CancellationError() }
        authenticated = true
        startStream(display: display)
        startStats(epoch: epoch)
        quicReceiveTask = Task { [weak self] in
            guard let self else { return }
            try await self.quicReceiveLoop(stream: stream, epoch: epoch)
        }
        issue = nil
    }

    private func quicReceiveLoop(stream: SeQuicChannelStream, epoch: Int) async throws {
        while !Task.isCancelled, generation == epoch, self.quicStream === stream {
            let frame: SeWireFrame
            do {
                guard let next = try await stream.receiveFrame(timeout: .seconds(3600)) else { continue }
                frame = next
            } catch {
                throw HostError.network(String(localized: "Desktop connection interrupted."))
            }
            guard self.quicStream === stream, generation == epoch else { return }
            switch frame.type {
            case .binary:
                // Sample at transport receive (RV-005): the worker's coalescing
                // queue may drop this frame before it is ever decoded.
                frameWorker.recordArrival(frame.payload, atMs: Self.nowMs())
                frameWorker.submit(frame.payload, generation: frameGeneration)
            case .text:
                try await handleControlJSON(frame.payload, epoch: epoch)
            case .ping:
                do { try await stream.sendFrame(.pong, payload: frame.payload) }
                catch { throw HostError.network(String(localized: "Desktop connection interrupted.")) }
            case .pong:
                continue
            case .close:
                let object = SeWireJSON.object(from: frame.payload)
                let code = object?["code"] as? String ?? "CLOSED"
                if code == "DEVICE_REVOKED" {
                    publishRevocation()
                    return
                }
                throw HostError.ipc(object?["message"] as? String ?? "", code)
            }
        }
    }

    /// Reassembled datagram frames (kind 0x10) go through the same decode
    /// pipeline as streamed binary frames.
    private func subscribeDatagrams(_ transport: SeQuicTransport) {
        if let datagramObserver {
            transport.removeObserver(datagramObserver)
        }
        datagramObserver = transport.observeDatagramFrames { [weak self] data in
            // Timestamp here, not on MainActor: a hop can queue behind a frame.
            self?.frameWorker.recordArrival(data, atMs: Self.nowMs())
            Task { @MainActor in
                guard let self, self.isOnQuic, self.authenticated else { return }
                self.frameWorker.submit(data, generation: self.frameGeneration)
            }
        }
    }

    /// Drop the QUIC channel but leave the socket path (and lifecycle) intact.
    private func disposeQuicChannel() {
        quicReceiveTask?.cancel()
        quicReceiveTask = nil
        quicStream?.close()
        quicStream = nil
        isOnQuic = false
        if let datagramObserver {
            quic?.removeObserver(datagramObserver)
            self.datagramObserver = nil
        }
    }

    private func jsonText(_ object: [String: Any]) throws -> String {
        let data = try WireJSON.data(from: object)
        guard let text = String(data: data, encoding: .utf8) else {
            throw HostError.network(String(localized: "Desktop connection interrupted."))
        }
        return text
    }

    /// Sends `start` plus the first keyframe request. Codec fields only appear
    /// when the host advertises the codec and this device supports its hardware
    /// decoder; otherwise the payload stays byte-for-byte the legacy JPEG request.
    /// `features` is declared only after a `meta` proved the host parses it: the
    /// host before v0.15.98 rejects unknown `start` keys and never starts a stream
    /// that carries them, so the very first `start` must stay legacy-shaped.
    private func startStream(display: String) {
        let codecs = info?.supportedCodecs ?? ["jpeg"]
        let hevc = !hevcDisabled && !h264Disabled
            && codecs.contains(DesktopCodec.hevc.rawValue)
            && DesktopH264Decoder.isHardwareDecodeSupported(for: .hevc)
        let h264 = !h264Disabled
            && codecs.contains(DesktopCodec.h264.rawValue)
            && DesktopH264Decoder.isHardwareDecodeSupported(for: .h264)
        activeCodec = hevc ? .hevc : (h264 ? .h264 : .jpeg)
        // Declare features only to a host that understands the field: one
        // whose info advertises `streamFeatures` (so the first stream already
        // negotiates) or whose meta echoed features. Older hosts reject unknown
        // `start` keys, so they keep the frozen request.
        let declaresFeatures = !streamFeatures.isEmpty || !(info?.streamFeatures ?? []).isEmpty
        enqueue(DesktopStartRequest.message(display: display, codecs: codecs,
                                            h264Available: h264, hevcAvailable: hevc,
                                            maxWidth: qualityPreset.maxWidth, quality: qualityPreset.quality,
                                            preset: qualityPreset, declaresFeatures: declaresFeatures))
        enqueue(["type": "keyframe"])
    }

    /// A codec exhausted its three decode strikes: disable that tier and
    /// restart the stream so `startStream` renegotiates one codec lower
    /// (hevc -> h264 -> jpeg) without surfacing an error.
    private func restartWithFallback(from codec: DesktopCodec) {
        guard authenticated, state != .revoked, let display = selectedDisplay else { return }
        switch codec {
        case .hevc:
            hevcDisabled = true
        case .h264:
            h264Disabled = true
            hevcDisabled = true
        case .jpeg:
            return
        }
        // Same connection, new encoder session: sequence and host `ts` restart
        // and the old long-term references are gone (RV-005, RV-010).
        frameWorker.clearLTRAcks()
        startStream(display: display)
    }

    /// Monotonic milliseconds, the clock every transport receive site stamps
    /// arrivals with. Same base as the worker's jitter accounting.
    nonisolated static func nowMs() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }

    /// Wire form of a decoder repair request. `recover` is only ever produced
    /// when `meta.features` contained `ltr`.
    nonisolated static func recoveryMessage(_ request: DesktopRecoveryBackoff.Request) -> [String: Any] {
        switch request {
        case .recover(let fromSeq): return ["type": "recover", "fromSeq": fromSeq]
        case .keyframe: return ["type": "keyframe"]
        }
    }

    /// 500 ms closed-loop ABR report: ackedSeq, lost/received counts and jitter
    /// over the control channel. `ltrAcks` and the delay fields only go to a
    /// host that advertised them in `meta.features`; older hosts answer
    /// INVALID_REQUEST, which the error handler tolerates without touching
    /// the stream.
    private func startStats(epoch: Int) {
        statsTask?.cancel()
        statsTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard let self, self.generation == epoch, self.authenticated,
                      self.selectedDisplay != nil, self.state != .revoked else { return }
                // Real transport RTT (smoothed control ping). Reporting 0 made
                // the host ABR treat every loss-free window as "clean" and keep
                // raising bitrate while hundreds of ms of queueing built up.
                let snapshot = self.frameWorker.takeStatsWindow(rttMs: max(0, self.rttProvider?() ?? 0))
                self.enqueue(DesktopReceiveStatsBox.payload(snapshot, features: self.streamFeatures))
            }
        }
    }

    private func startHeartbeat(socket: URLSessionWebSocketTask, epoch: Int) {
        heartbeatTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(20))
                    guard let self, self.generation == epoch else { return }
                    try await withThrowingTaskGroup(of: Void.self) { group in
                        group.addTask {
                            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                                socket.sendPing { error in
                                    if let error { continuation.resume(throwing: error) }
                                    else { continuation.resume() }
                                }
                            }
                        }
                        group.addTask {
                            try await Task.sleep(for: .seconds(10))
                            socket.cancel(with: .goingAway, reason: nil)
                            throw URLError(.timedOut)
                        }
                        defer { group.cancelAll() }
                        try await group.next()
                    }
                } catch {
                    if !Task.isCancelled { socket.cancel(with: .goingAway, reason: nil) }
                    return
                }
            }
        }
    }

    private static func authenticationResponse(from socket: URLSessionWebSocketTask) async throws -> URLSessionWebSocketTask.Message {
        try await withThrowingTaskGroup(of: URLSessionWebSocketTask.Message.self) { group in
            group.addTask { try await socket.receive() }
            group.addTask {
                try await Task.sleep(for: .seconds(10))
                socket.cancel(with: .goingAway, reason: nil)
                throw HostError.network(String(localized: "Desktop connection interrupted."))
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
    }

    private func receive(_ message: URLSessionWebSocketTask.Message, epoch: Int) async throws {
        // Timestamp at the receive site, before the configuration await below
        // can park this frame behind a display switch (RV-005).
        let arrivalMs = Self.nowMs()
        await frameConfiguration?.value
        guard generation == epoch, authenticated else { return }
        switch message {
        case .data(let data):
            // Feed after the fence: a meta that just reset the estimator must
            // not receive a sample from a frame of the previous stream.
            frameWorker.recordArrival(data, atMs: arrivalMs)
            frameWorker.submit(data, generation: frameGeneration)
        case .string(let text):
            guard let data = text.data(using: .utf8) else { return }
            try await handleControlJSON(data, epoch: epoch)
        @unknown default: break
        }
    }

    /// Control frames shared by the WebSocket and QUIC paths: `meta`,
    /// `control_state` and `error` are identical JSON either way.
    private func handleControlJSON(_ data: Data, epoch: Int) async throws {
        guard let object = try? WireJSON.object(from: data) else { return }
        switch object["type"] as? String {
        case "meta":
            if let list = object["displays"], let bytes = try? JSONSerialization.data(withJSONObject: list),
               let parsed = try? JSONDecoder().decode([DesktopDisplay].self, from: bytes) { displays = parsed }
            // Old hosts omit codec; their stream is always JPEG.
            let metaCodec = DesktopCodec(wire: object["codec"] as? String)
            cursorHidden = object["cursorHidden"] as? Bool ?? false
            if metaCodec != activeCodec {
                activeCodec = metaCodec
                // The host fell back to JPEG: stop probing both video codecs.
                if metaCodec == .jpeg {
                    h264Disabled = true
                    hevcDisabled = true
                }
            }
            // The only place features are learned: the host's intersection with
            // what this phone declared. A reconnect starts from none. Set them
            // before the acknowledge hop so the new stream's first packets
            // already see them (RV-105).
            let features = DesktopStreamFeature.set(wire: object["features"])
            streamFeatures = features
            frameWorker.setRecoveryAllowed(features.contains(.ltr))
            if let display = object["display"] as? String {
                await frameWorker.acknowledge(display, generation: frameGeneration)
            }
            if features.contains(.ltr) {
                HostLog.session.info("desktop host features=\(features.map(\.rawValue).sorted().joined(separator: ","), privacy: .public)")
            }
        case "control_state":
            controlEnabled = object["enabled"] as? Bool ?? false
            if !controlEnabled { setControlActive(false) }
        case "clipboard_sync":
            // Host -> phone text. The pasteboard write is deduplicated so an
            // echo of what this device just pushed never overwrites a newer copy.
            if controlActive, let text = object["text"] as? String {
                _ = applyHostClipboard(text)
            }
        case "error":
            let code = object["code"] as? String ?? "CAPTURE_FAILED"
            let capability = object["capability"] as? String
            if code == "DEVICE_REVOKED" {
                lastServerError = (code, capability)
                publishRevocation(); return
            }
            if let failure = HostError.accessFailure(code: code, capability: capability), let http {
                failure.publishAccessFailure(origin: http.origin)
            }
            // Older hosts reject `reconfigure` / `clipboard_*` as INVALID_REQUEST.
            // That only means the optional feature is unavailable; the stream
            // and control session must survive it.
            if code == "INVALID_REQUEST", capability != "screen.control" { return }
            // Recorded only for errors that end the session, so a tolerated
            // INVALID_REQUEST cannot later surface as the close reason (RV-007).
            lastServerError = (code, capability)
            issue = DesktopIssue(code: code, capability: capability)
            setControlActive(false)
            if !["CONTROL_DISABLED", "INPUT_PERMISSION_REQUIRED"].contains(code), capability != "screen.control" {
                state = .idle
            }
        default: break
        }
    }

    private func throwFailure(code: String, capability: String?) throws {
        if let failure = HostError.accessFailure(code: code, capability: capability) {
            if let http { failure.publishAccessFailure(origin: http.origin) }
            throw failure
        }
        throw HostError.ipc("", code)
    }

    private func publishRevocation() {
        let origin = http?.origin
        revoke()
        if let origin { HostError.deviceRevoked.publishAccessFailure(origin: origin) }
    }

    private func enqueue(_ object: [String: Any]) {
        guard authenticated else { return }
        // Serialize writes so pointer -> button and modifier down -> key -> up retain their order.
        guard let data = try? WireJSON.data(from: object), let text = String(data: data, encoding: .utf8) else { return }
        let previous = sendTask
        let epoch = generation
        sendTask = Task { [weak self] in
            await previous?.value
            guard !Task.isCancelled, let self, self.generation == epoch else { return }
            if self.isOnQuic {
                guard let stream = self.quicStream else { return }
                do { try await stream.sendText(text) }
                catch { self.disposeQuicChannel() }
                return
            }
            guard let socket = self.socket else { return }
            do { try await socket.send(.string(text)) }
            catch { socket.cancel(with: .goingAway, reason: nil) }
        }
    }

    private func write(_ object: [String: Any], to socket: URLSessionWebSocketTask) async throws {
        let data = try WireJSON.data(from: object)
        guard let text = String(data: data, encoding: .utf8) else { return }
        try await socket.send(.string(text))
    }
}
