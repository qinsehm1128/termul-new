import Foundation

/// Wire codec negotiated in `start` and reported back in `meta`.
/// Unknown or absent values keep the legacy JPEG stream alive.
nonisolated enum DesktopCodec: String, Sendable, Equatable {
    case jpeg
    case h264
    case hevc

    init(wire: String?) {
        switch wire {
        case DesktopCodec.hevc.rawValue: self = .hevc
        case DesktopCodec.h264.rawValue: self = .h264
        default: self = .jpeg
        }
    }

    /// Telemetry label. Every codec must map to its own name: a binary
    /// `h264 ? "H.264" : "JPEG"` mislabeled HEVC streams as JPEG.
    var displayName: String {
        switch self {
        case .jpeg: "JPEG"
        case .h264: "H.264"
        case .hevc: "HEVC"
        }
    }
}

/// `meta.codec` and `meta.cursorHidden` are optional for old hosts; missing
/// codec means JPEG and a missing cursorHidden means the host draws its own
/// cursor into the captured frames.
nonisolated struct DesktopStreamMeta: Decodable, Sendable, Equatable {
    let codec: DesktopCodec
    let cursorHidden: Bool?
    /// Host capabilities this phone may use, already intersected with what the
    /// phone declared in `start`. Missing on old hosts: nothing new is allowed.
    let features: Set<DesktopStreamFeature>

    private enum CodingKeys: String, CodingKey { case codec, cursorHidden, features }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        codec = DesktopCodec(wire: try container.decodeIfPresent(String.self, forKey: .codec))
        cursorHidden = try container.decodeIfPresent(Bool.self, forKey: .cursorHidden)
        features = Set((try container.decodeIfPresent([String].self, forKey: .features))?
            .compactMap(DesktopStreamFeature.init(wire:)) ?? [])
    }
}

/// Optional stream behaviours negotiated through `start.features` (phone ->
/// host) and `meta.features` (host -> phone). Unknown names are ignored so a
/// newer peer cannot make this client send fields the host would reject.
nonisolated enum DesktopStreamFeature: String, Sendable, Hashable {
    /// Long-term-reference repair: `recover` requests, `ltr` tokens and
    /// `ltrAcks` instead of a full IDR after a gap.
    case ltr
    /// Delay-driven bitrate: `queueMs` / `trendMs` in every stats report.
    case delayAbr

    init?(wire: String) {
        guard let feature = DesktopStreamFeature(rawValue: wire) else { return nil }
        self = feature
    }

    /// Wire names of a `meta.features` array, dropping anything unknown.
    static func set(wire names: Any?) -> Set<DesktopStreamFeature> {
        guard let names = names as? [String] else { return [] }
        return Set(names.compactMap { DesktopStreamFeature(rawValue: $0) })
    }
}

/// Builds the frozen `start` request. Codec fields only appear when the host
/// advertises the codec *and* this device can decode it; old hosts deny
/// unknown keys. HEVC wins over H.264: it halves the bitrate at equal quality.
nonisolated enum DesktopStartRequest {
    static let h264FPS = DesktopQualityPreset.balanced.fps
    static let h264Bitrate = DesktopQualityPreset.balanced.bitrateKbps
    static let legacyFPS = 3
    static let defaultMaxWidth = DesktopQualityPreset.balanced.maxWidth
    static let defaultQuality = DesktopQualityPreset.balanced.quality
    /// Everything this build can do. Sent only once the host is known to parse
    /// `start.features` (see `DesktopSocket.startStream`): the current host
    /// rejects unknown `start` keys and would never start the stream.
    static let supportedFeatures: [DesktopStreamFeature] = [.ltr, .delayAbr]

    static func message(display: String, codecs: [String], h264Available: Bool,
                        hevcAvailable: Bool = false,
                        maxWidth: Int = defaultMaxWidth, quality: Int = defaultQuality,
                        preset: DesktopQualityPreset = .balanced,
                        declaresFeatures: Bool = false) -> [String: Any] {
        let negotiated: DesktopCodec?
        if codecs.contains(DesktopCodec.hevc.rawValue), hevcAvailable {
            negotiated = .hevc
        } else if codecs.contains(DesktopCodec.h264.rawValue), h264Available {
            negotiated = .h264
        } else {
            negotiated = nil
        }
        var message: [String: Any]
        if let negotiated {
            message = [
                "type": "start",
                "display": display,
                "fps": preset.fps,
                "maxWidth": maxWidth,
                "quality": quality,
                "codec": negotiated.rawValue,
                "bitrate": preset.bitrateKbps,
            ]
        } else {
            message = [
                "type": "start",
                "display": display,
                "fps": legacyFPS,
                "maxWidth": maxWidth,
                "quality": quality,
            ]
        }
        if declaresFeatures {
            message["features"] = supportedFeatures.map(\.rawValue)
        }
        return message
    }
}

/// Four user-facing quality tiers. The host clamps each field per codec, so the
/// JPEG path stays valid even when a preset targets H.264 bitrates.
nonisolated enum DesktopQualityPreset: String, CaseIterable, Identifiable, Sendable {
    case smooth
    case balanced
    case hd
    case original

    var id: String { rawValue }

    /// Persisted via `@AppStorage("se.desktop.qualityPreset")`; unknown values fall back to `.balanced`.
    static let storageKey = "se.desktop.qualityPreset"

    static func stored(_ raw: String?) -> DesktopQualityPreset {
        raw.flatMap(DesktopQualityPreset.init(rawValue:)) ?? .balanced
    }

    var fps: Int {
        switch self {
        case .smooth: 15
        case .balanced: 30
        case .hd, .original: 60
        }
    }

    var maxWidth: Int {
        switch self {
        case .smooth: 1280
        case .balanced: 1920
        case .hd: 2560
        case .original: 3840
        }
    }

    var bitrateKbps: Int {
        switch self {
        case .smooth: 1200
        case .balanced: 4000
        case .hd: 8000
        case .original: 14000
        }
    }

    var quality: Int {
        switch self {
        case .smooth: 65
        case .balanced: 80
        case .hd: 88
        case .original: 95
        }
    }

    /// Short localized label for the compact picker (流畅 / 均衡 / 高清 / 原画).
    var title: String {
        switch self {
        case .smooth: String(localized: "流畅")
        case .balanced: String(localized: "均衡")
        case .hd: String(localized: "高清")
        case .original: String(localized: "原画")
        }
    }

    /// Accessible description naming the resolution and frame rate tier.
    var accessibilityLabel: String {
        switch self {
        case .smooth: String(localized: "流畅：1280 宽，15 帧")
        case .balanced: String(localized: "均衡：1920 宽，30 帧")
        case .hd: String(localized: "高清：2560 宽，60 帧")
        case .original: String(localized: "原画：3840 宽，60 帧")
        }
    }

    var systemImage: String {
        switch self {
        case .smooth: "speedometer"
        case .balanced: "dial.medium"
        case .hd: "4k.tv"
        case .original: "sparkles.tv"
        }
    }

    /// `reconfigure` keeps the stream and control alive; the host applies the
    /// new encoder settings and emits a fresh keyframe on its own.
    var reconfigureMessage: [String: Any] {
        ["type": "reconfigure", "fps": fps, "maxWidth": maxWidth, "bitrate": bitrateKbps, "quality": quality]
    }
}

/// Bidirectional text clipboard wire payloads shared by the socket and tests.
nonisolated enum DesktopClipboardRequest {
    static func set(_ text: String) -> [String: Any] { ["type": "clipboard_set", "text": text] }
    static var get: [String: Any] { ["type": "clipboard_get"] }
}

/// Tracks the last text written to the pasteboard so a host `clipboard_sync`
/// echoing what this device just sent never bounces back as a "synced" notice.
nonisolated struct DesktopClipboardSyncState: Equatable, Sendable {
    private(set) var lastSyncedText: String?
    private(set) var lastPushedText: String?

    /// Returns true when the host text is new and should land on the pasteboard.
    mutating func acceptHostText(_ text: String) -> Bool {
        guard !text.isEmpty, text != lastSyncedText, text != lastPushedText else { return false }
        lastSyncedText = text
        return true
    }

    mutating func didPush(_ text: String) {
        guard !text.isEmpty else { return }
        lastPushedText = text
    }

    /// A local copy changes the phone clipboard; forget it so the next host
    /// sync of that same text is still applied after a round trip.
    mutating func forgetLocalCopy() { lastSyncedText = nil }

    mutating func reset() {
        lastSyncedText = nil
        lastPushedText = nil
    }
}
