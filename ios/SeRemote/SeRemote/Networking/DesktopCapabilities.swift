import Foundation

/// Frozen wire contract v1 for the `desktop_capabilities` handshake and the
/// messages it gates (src-tauri/src/web/desktop_caps.rs + remote_desktop.rs).
///
/// Rules mirrored here so the socket never has to guess:
/// - Nothing caps-gated is offered or sent to a host whose `info` lacks
///   `desktopCapsVersion >= 1` (byte-for-byte legacy traffic for old hosts).
/// - The handshake runs once per authenticated connection, before `start`, and
///   must be answered with a `desktop_capabilities_ok` carrying the same
///   `requestId`. A rejection is a normal `error` frame with
///   `INVALID_REQUEST`; no answer within `negotiationTimeout` => legacy mode.
/// - Only capabilities the host echoed back in `ok` are ever used. The host
///   intersects them itself (and always drops `unlock`), so the echoed set is
///   the single source of truth on the client.
nonisolated enum DesktopCapabilities {
    /// Mirrors the host's `Capabilities` struct field for field (camelCase on
    /// the wire). Lists name the concrete options; booleans gate whole features.
    nonisolated struct Model: Equatable, Sendable {
        var cursorModes: [String] = []
        var systemKeys: [String] = []
        var audioCodecs: [String] = []
        var virtualDisplayModes: [String] = []
        var hostState = false
        var dictation = false
        var unlock = false
        var wakeOnLAN = false
        var clipboardImage = false
        var disconnectLock = false
        var pathStats = false
        var visibilityPause = false

        /// What this client offers. `unlock` is never offered: the host refuses
        /// it and the frozen contract advertises it as false. Cursor, system
        /// key, audio and virtual-display lists name the values this client
        /// can actually consume; the host intersects them with its own.
        static let offered = Model(
            cursorModes: ["positionReliableV1", "separateV1"],
            systemKeys: SystemKey.allCases.map(\.rawValue),
            audioCodecs: ["opus"],
            virtualDisplayModes: VirtualDisplayMode.allCases.map(\.rawValue),
            hostState: true, dictation: true, wakeOnLAN: true, clipboardImage: true,
            disconnectLock: true, pathStats: true, visibilityPause: true)

        /// Datagram-only capabilities (`separateV1` cursor, Opus audio) are
        /// stripped on a carrier without datagrams; the host does the same on
        /// its side, so a WebSocket stream never sees a media datagram.
        static func offering(datagramsAvailable: Bool) -> Model {
            var model = Model.offered
            if !datagramsAvailable {
                model.cursorModes = ["positionReliableV1"]
                model.audioCodecs = []
            }
            return model
        }

        /// `positionReliableV1`: the host samples its cursor at 15 Hz and
        /// sends `cursor_state` frames alongside the video (desktop_caps.rs).
        var reliableCursor: Bool { cursorModes.contains("positionReliableV1") }

        /// `separateV1`: the host pushes `0x17` cursor datagrams (≤60 Hz) and
        /// captures video without the cursor; this client draws its own overlay.
        var separateCursor: Bool { cursorModes.contains("separateV1") }

        /// Opus audio over `0x16` datagrams (T14).
        var audio: Bool { audioCodecs.contains("opus") }

        /// Whether a virtual display mode may be requested (T15).
        func allowsVirtualDisplay(_ mode: VirtualDisplayMode) -> Bool {
            mode == .off || virtualDisplayModes.contains(mode.rawValue)
        }

        /// Whether a system key may be sent: the exact wire name must be in the
        /// negotiated list (the host checks the same way, remote_desktop.rs).
        func allowsSystemKey(_ key: SystemKey) -> Bool { systemKeys.contains(key.rawValue) }
    }

    /// Frozen contract version this client speaks.
    nonisolated static let version = 1
    /// The host must answer the handshake within this window.
    nonisolated static let negotiationTimeout: Duration = .seconds(1)

    // MARK: Wire keys

    nonisolated enum Key {
        static let type = "type"
        static let requestId = "requestId"
        static let version = "version"
        static let capabilities = "capabilities"
        static let cursorModes = "cursorModes"
        static let systemKeys = "systemKeys"
        static let audioCodecs = "audioCodecs"
        static let virtualDisplayModes = "virtualDisplayModes"
        static let hostState = "hostState"
        static let dictation = "dictation"
        static let unlock = "unlock"
        static let wakeOnLAN = "wakeOnLAN"
        static let clipboardImage = "clipboardImage"
        static let disconnectLock = "disconnectLock"
        static let pathStats = "pathStats"
        static let visibilityPause = "visibilityPause"
    }

    /// Capabilities object in the host's exact camelCase shape. Only these
    /// keys are emitted (the host's `deny_unknown_fields` rejects anything else).
    nonisolated static func capabilitiesObject(_ model: Model) -> [String: Any] {
        [
            Key.cursorModes: model.cursorModes,
            Key.systemKeys: model.systemKeys,
            Key.audioCodecs: model.audioCodecs,
            Key.virtualDisplayModes: model.virtualDisplayModes,
            Key.hostState: model.hostState,
            Key.dictation: model.dictation,
            Key.unlock: model.unlock,
            Key.wakeOnLAN: model.wakeOnLAN,
            Key.clipboardImage: model.clipboardImage,
            Key.disconnectLock: model.disconnectLock,
            Key.pathStats: model.pathStats,
            Key.visibilityPause: model.visibilityPause,
        ]
    }

    // MARK: Client -> host

    /// `{"type":"desktop_capabilities","requestId":..,"version":1,"capabilities":{..}}`.
    /// `requestId` must be a UUID string: the host validates it with
    /// `Uuid::parse_str` and rejects anything else as `INVALID_REQUEST`.
    nonisolated static func handshakeMessage(requestId: String, offering: Model) -> [String: Any] {
        [
            Key.type: "desktop_capabilities",
            Key.requestId: requestId,
            Key.version: version,
            Key.capabilities: capabilitiesObject(offering),
        ]
    }

    /// Requires `visibilityPause`. `visible:false` makes the host stop sending
    /// frames; `true` forces a keyframe and resumes (stream.rs `set_paused`).
    nonisolated static func visibilityMessage(visible: Bool) -> [String: Any] {
        [Key.type: "set_visibility", "visible": visible]
    }

    /// Requires `unlock`, which the frozen host never echoes back (its
    /// intersection hard-codes `unlock: false`, desktop_caps.rs). The socket
    /// refuses to send it unless the host actually agreed, so a secret can
    /// never leave this device towards a host that did not opt in. The host
    /// discards the secret (`deserialize_with = discard_password`) and only
    /// uses `requestId` + `lockRevision` to answer a `desktop_action_result`.
    nonisolated static func unlockMessage(password: String, lockRevision: UInt64,
                                            requestId: String = UUID().uuidString) -> [String: Any] {
        [Key.type: "desktop_unlock", Key.requestId: requestId, "lockRevision": lockRevision,
         "password": password]
    }

    /// The host's `SystemKey` snake_case enum (macos_actions.rs): exactly these
    /// five. `requestId` is the per-action correlation id the host echoes back.
    nonisolated enum SystemKey: String, CaseIterable, Sendable {
        case spotlight, allWindows = "all_windows"
        case spaceLeft = "space_left", spaceRight = "space_right"
        case sleep
    }

    /// Requires `systemKeys` to contain the key's wire name.
    nonisolated static func systemKeyMessage(_ key: SystemKey, requestId: String = UUID().uuidString) -> [String: Any] {
        [Key.type: "system_key", "key": key.rawValue, Key.requestId: requestId]
    }

    /// Requires `dictation`. Mirrors the host's `valid_dictation`: non-empty,
    /// at most 2048 UTF-8 bytes and no control characters. The client refuses
    /// to build anything the host would reject with `INVALID_REQUEST`.
    nonisolated static let dictationMaxBytes = 2048

    nonisolated static func dictationMessage(text: String, requestId: String = UUID().uuidString) -> [String: Any]? {
        guard isSendableDictation(text) else { return nil }
        return [Key.type: "dictation_text", "text": text, Key.requestId: requestId]
    }

    nonisolated static func isSendableDictation(_ text: String) -> Bool {
        !text.isEmpty && text.utf8.count <= dictationMaxBytes
            && !text.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
    }

    /// Requires `clipboardImage`. `pngBase64` is the only image field the host
    /// accepts; the host decodes it as PNG or answers `INVALID_PNG`.
    nonisolated static func copyImageMessage(pngData: Data, requestId: String = UUID().uuidString) -> [String: Any] {
        [Key.type: "copy_image_to_clipboard", Key.requestId: requestId,
         "pngBase64": pngData.base64EncodedString()]
    }

    /// Requires `wakeOnLAN`. `magic` is the 102-byte Wake-on-LAN payload.
    nonisolated static func wakeMessage(macAddress: String) -> [String: Any]? {
        guard let magic = wakeMagicPacket(macAddress: macAddress) else { return nil }
        return [Key.type: "wake", "magic": magic.base64EncodedString()]
    }

    /// 6 bytes of address followed by 16 repetitions, or nil for a malformed MAC.
    nonisolated static func wakeMagicPacket(macAddress: String) -> Data? {
        let hex = macAddress.utf8.filter { $0 != UInt8(ascii: ":") && $0 != UInt8(ascii: "-") }
        guard hex.count == 12 else { return nil }
        var octets: [UInt8] = []
        octets.reserveCapacity(6)
        var index = hex.startIndex
        for _ in 0..<6 {
            let next = hex.index(index, offsetBy: 2)
            guard let high = hexNibble(hex[index]), let low = hexNibble(hex[hex.index(after: index)]) else { return nil }
            octets.append(high << 4 | low)
            index = next
        }
        var magic = Data()
        for _ in 0..<17 { magic.append(contentsOf: octets) }
        return magic
    }

    private nonisolated static func hexNibble(_ byte: UInt8) -> UInt8? {
        switch byte {
        case UInt8(ascii: "0")...UInt8(ascii: "9"): byte - UInt8(ascii: "0")
        case UInt8(ascii: "a")...UInt8(ascii: "f"): byte - UInt8(ascii: "a") + 10
        case UInt8(ascii: "A")...UInt8(ascii: "F"): byte - UInt8(ascii: "A") + 10
        default: nil
        }
    }

    /// Requires `disconnectLock`. The wire key is `mode` (`none|lock`); the host
    /// validates the value itself and answers `desktop_action_result` per
    /// `requestId`. `.keep` is the legacy spelling of `none` used by the
    /// settings screen and maps to the same wire value.
    nonisolated enum DisconnectPolicy: String, Sendable { case none, lock, keep, sleep }
    nonisolated static func disconnectPolicyMessage(_ policy: DisconnectPolicy, requestId: String = UUID().uuidString) -> [String: Any] {
        let mode = (policy == .lock) ? "lock" : "none"
        return [Key.type: "set_disconnect_policy", Key.requestId: requestId, "mode": mode]
    }

    /// Requires `audioCodecs` (T14). `set_audio` is a toggle: the host answers
    /// `audio_state` with the resulting `enabled`/`epoch`.
    nonisolated static func setAudioMessage(enabled: Bool, requestId: String = UUID().uuidString) -> [String: Any] {
        [Key.type: "set_audio", Key.requestId: requestId, "enabled": enabled]
    }

    /// `set_virtual_display` (T15). `mode` is the wire name; `off` always valid.
    nonisolated enum VirtualDisplayMode: String, CaseIterable, Sendable {
        case off
        case fitPhone = "fitPhone"
        case fixed1470x320 = "fixed1470x320"

        var width: UInt32? {
            switch self {
            case .fixed1470x320: 1470
            default: nil
            }
        }

        var height: UInt32? {
            switch self {
            case .fixed1470x320: 320
            default: nil
            }
        }
    }

    nonisolated static func setVirtualDisplayMessage(
        mode: VirtualDisplayMode,
        viewportWidthPt: UInt32? = nil,
        viewportHeightPt: UInt32? = nil,
        moveWindows: Bool,
        requestId: String = UUID().uuidString
    ) -> [String: Any] {
        var message: [String: Any] = [
            Key.type: "set_virtual_display",
            Key.requestId: requestId,
            "mode": mode.rawValue,
            "moveWindows": moveWindows,
        ]
        if mode == .fitPhone, let viewportWidthPt, viewportWidthPt > 0 { message["viewportWidthPt"] = viewportWidthPt }
        if mode == .fitPhone, let viewportHeightPt, viewportHeightPt > 0 { message["viewportHeightPt"] = viewportHeightPt }
        return message
    }

    // MARK: Host -> client

    private nonisolated static func strings(_ object: [String: Any], _ key: String) -> [String] {
        (object[key] as? [Any])?.compactMap { $0 as? String } ?? []
    }

    private nonisolated static func flag(_ object: [String: Any], _ key: String) -> Bool {
        object[key] as? Bool ?? false
    }

    /// Parses a capabilities object in either direction (offered or echoed).
    /// Unknown keys are ignored so a newer host never breaks the client.
    nonisolated static func model(from caps: [String: Any]) -> Model {
        var model = Model()
        model.cursorModes = strings(caps, Key.cursorModes)
        model.systemKeys = strings(caps, Key.systemKeys)
        model.audioCodecs = strings(caps, Key.audioCodecs)
        model.virtualDisplayModes = strings(caps, Key.virtualDisplayModes)
        model.hostState = flag(caps, Key.hostState)
        model.dictation = flag(caps, Key.dictation)
        model.unlock = flag(caps, Key.unlock)
        model.wakeOnLAN = flag(caps, Key.wakeOnLAN)
        model.clipboardImage = flag(caps, Key.clipboardImage)
        model.disconnectLock = flag(caps, Key.disconnectLock)
        model.pathStats = flag(caps, Key.pathStats)
        model.visibilityPause = flag(caps, Key.visibilityPause)
        return model
    }

    /// `desktop_capabilities_ok`: the host's intersection with what this phone
    /// offered. The host also echoes `version`; a different version is treated
    /// as no agreement so no gated message is ever sent on a guess.
    nonisolated static func negotiated(from object: [String: Any]) -> Model? {
        guard object[Key.type] as? String == "desktop_capabilities_ok",
              let caps = object[Key.capabilities] as? [String: Any],
              (object[Key.version] as? NSNumber)?.intValue == version else { return nil }
        return model(from: caps)
    }

    /// `desktop_action_result`: one outcome per `requestId`. `action` names
    /// what was attempted (e.g. `"system_key"`), `code` is a stable host code.
    nonisolated struct ActionResult: Equatable, Sendable {
        let requestId: String
        let action: String?
        let ok: Bool
        let code: String?
    }

    nonisolated struct ClipboardRequest: Sendable {
        let id: String
        private(set) var result: ActionResult?

        mutating func receive(_ reply: ActionResult) {
            guard result == nil, reply.requestId == id, reply.action == "copy_image_to_clipboard" else { return }
            result = reply
        }
    }

    nonisolated static func actionResult(from object: [String: Any]) -> ActionResult? {
        guard object[Key.type] as? String == "desktop_action_result",
              let requestId = object[Key.requestId] as? String else { return nil }
        return ActionResult(requestId: requestId,
                            action: object["action"] as? String,
                            ok: object["ok"] as? Bool ?? false,
                            code: object["code"] as? String)
    }

    /// `host_state` event body. `info.hostState` decodes through the same
    /// struct via JSONDecoder; this handles the control-frame dictionary.
    nonisolated static func hostState(from object: [String: Any]) -> DesktopHostState? {
        guard object[Key.type] as? String == "host_state" else { return nil }
        let revision = (object["revision"] as? NSNumber)?.uint64Value ?? 0
        let code = (object["state"] as? String).flatMap(DesktopHostState.Code.init(rawValue:)) ?? .unknown
        return DesktopHostState(revision: revision, state: code,
                                 reasonCode: object["reasonCode"] as? String)
    }

    /// `path_stats` sample (camelCase like the host's serde). Every field is
    /// optional: the host emits `{"kind":"unknown"}` when no carrier exists.
    nonisolated struct PathStats: Equatable, Sendable {
        nonisolated enum Kind: String, Sendable {
            case lan, tailnet, p2p, relay, unknown

            var label: String? {
                switch self {
                case .lan: String(localized: "LAN")
                case .tailnet: String(localized: "Tailnet")
                case .p2p: String(localized: "P2P")
                case .relay: String(localized: "Relay")
                case .unknown: nil
                }
            }
        }
        let kind: Kind
        let observedAtMs: UInt64?
        let rttUs: Int?
        let sampleSource: String?

        var rttMs: Int? { rttUs.map { $0 / 1000 } }
    }

    nonisolated static func pathStats(from object: [String: Any]) -> PathStats? {
        guard object[Key.type] as? String == "path_stats" else { return nil }
        return PathStats(kind: (object["kind"] as? String).flatMap(PathStats.Kind.init(rawValue:)) ?? .unknown,
                         observedAtMs: (object["observedAtMs"] as? NSNumber)?.uint64Value,
                         rttUs: (object["rttUs"] as? NSNumber)?.intValue,
                         sampleSource: object["sampleSource"] as? String)
    }

    /// `cursor_state` (requires `positionReliableV1`): normalized `u`/`v` in
    /// 0...1, host visibility, a shape string, and `epoch`/`seq` for staleness.
    nonisolated struct CursorState: Equatable, Sendable {
        let epoch: UInt64
        let seq: UInt64
        let u: Double
        let v: Double
        let visible: Bool
        let shape: String
    }

    nonisolated static func cursorState(from object: [String: Any]) -> CursorState? {
        guard object[Key.type] as? String == "cursor_state",
              let u = object["u"] as? NSNumber, let v = object["v"] as? NSNumber else { return nil }
        return CursorState(epoch: (object["epoch"] as? NSNumber)?.uint64Value ?? 0,
                           seq: (object["seq"] as? NSNumber)?.uint64Value ?? 0,
                           u: u.doubleValue, v: v.doubleValue,
                           visible: object["visible"] as? Bool ?? true,
                           shape: object["shape"] as? String ?? "default")
    }

    /// `audio_state` (T14): the host's answer to `set_audio` and every later
    /// epoch change. `code` is a stable refusal code when `enabled` is false.
    nonisolated struct AudioState: Equatable, Sendable {
        let enabled: Bool
        let epoch: UInt32
        let codec: String
        let sampleRate: Int
        let channels: Int
        let frameSamples: Int
        let code: String?
        let requestId: String?

        /// This client decodes exactly the frozen Opus profile.
        var isDecodable: Bool {
            enabled && codec == "opus" && sampleRate == 48_000 && channels == 2 && frameSamples == 960
        }
    }

    nonisolated static func audioState(from object: [String: Any]) -> AudioState? {
        guard object[Key.type] as? String == "audio_state",
              let enabled = object["enabled"] as? Bool else { return nil }
        return AudioState(
            enabled: enabled,
            epoch: (object["epoch"] as? NSNumber)?.uint32Value ?? 0,
            codec: object["codec"] as? String ?? "opus",
            sampleRate: (object["sampleRate"] as? NSNumber)?.intValue ?? 0,
            channels: (object["channels"] as? NSNumber)?.intValue ?? 0,
            frameSamples: (object["frameSamples"] as? NSNumber)?.intValue ?? 0,
            code: object["code"] as? String,
            requestId: object[Key.requestId] as? String
        )
    }

    /// `virtual_display_state` (T15): `active` carries the lease geometry.
    nonisolated struct VirtualDisplayState: Equatable, Sendable {
        nonisolated enum Status: String, Sendable { case active, off, unavailable }
        let status: Status
        let displayId: String?
        let width: UInt32?
        let height: UInt32?
        let code: String?
        let requestId: String?

        init(status: Status, displayId: String? = nil, width: UInt32? = nil, height: UInt32? = nil,
             code: String? = nil, requestId: String? = nil) {
            self.status = status
            self.displayId = displayId
            self.width = width
            self.height = height
            self.code = code
            self.requestId = requestId
        }
    }

    nonisolated static func virtualDisplayState(from object: [String: Any]) -> VirtualDisplayState? {
        guard object[Key.type] as? String == "virtual_display_state",
              let raw = object["status"] as? String,
              let status = VirtualDisplayState.Status(rawValue: raw) else { return nil }
        return VirtualDisplayState(
            status: status,
            displayId: object["displayId"] as? String,
            width: (object["width"] as? NSNumber)?.uint32Value,
            height: (object["height"] as? NSNumber)?.uint32Value,
            code: object["code"] as? String,
            requestId: object[Key.requestId] as? String
        )
    }

    // MARK: Negotiation state machine (pure, unit-tested)

    /// One handshake per authenticated connection.
    nonisolated struct Negotiation: Equatable, Sendable {
        nonisolated enum Phase: Equatable, Sendable {
            /// Host has no `desktopCapsVersion`: nothing is ever sent.
            case unsupported
            /// Waiting for the matching `ok` or the timeout.
            case pending(requestId: String)
            case agreed(Model)
            /// Answered, but with an error / mismatched id / timeout => legacy.
            case refused(code: String?)
        }

        private(set) var phase: Phase = .unsupported

        var isPending: Bool {
            if case .pending = phase { return true }
            return false
        }

        /// The agreed capability set, or nil until a matching `ok` arrived.
        var agreed: Model? {
            if case .agreed(let model) = phase { return model }
            return nil
        }

        /// Starts a handshake only for a host that advertises the contract.
        /// Returns the message to send, or nil when the host is legacy.
        mutating func begin(info: DesktopInfo, offering: Model, requestId: String = UUID().uuidString) -> [String: Any]? {
            guard info.negotiatesCapabilities else {
                phase = .unsupported
                return nil
            }
            phase = .pending(requestId: requestId)
            return DesktopCapabilities.handshakeMessage(requestId: requestId, offering: offering)
        }

        /// Feeds one control frame. Returns the newly agreed model on the
        /// matching `ok`, nil for anything else (other types are not consumed).
        @discardableResult
        mutating func receive(_ object: [String: Any]) -> Model? {
            guard case .pending(let expected) = phase else {
                // A late or duplicate `ok` after a decision is ignored.
                return nil
            }
            // A rejection arrives as a normal error frame while pending.
            if object[Key.type] as? String == "error", let code = object["code"] as? String {
                phase = .refused(code: code)
                return nil
            }
            guard object[Key.type] as? String == "desktop_capabilities_ok" else { return nil }
            guard object[Key.requestId] as? String == expected else {
                phase = .refused(code: "REQUEST_ID_MISMATCH")
                return nil
            }
            guard let model = DesktopCapabilities.negotiated(from: object) else {
                phase = .refused(code: "INVALID_CAPABILITIES")
                return nil
            }
            phase = .agreed(model)
            return model
        }

        /// No answer within the window: legacy mode, no new messages ever.
        mutating func timeout() {
            guard isPending else { return }
            phase = .refused(code: "TIMEOUT")
        }
    }
}
