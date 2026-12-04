import Foundation
import Observation

/// Remote Control preferences (T10 / prototype 08).
///
/// One preference source drives the real UI: the same `UserDefaults` keys the
/// desktop session already reads (`se.desktop.*` and `DesktopQualityPreset.storageKey`)
/// plus the three new keys. `@AppStorage` in the session view and this
/// observable stay in step because both read `UserDefaults.standard`.
@MainActor
@Observable
final class RemoteControlPreferences {
    nonisolated enum KeyboardMode: String, CaseIterable, Identifiable {
        case computer, phone
        var id: String { rawValue }
        var title: String {
            switch self {
            case .computer: String(localized: "Computer keyboard")
            case .phone: String(localized: "Phone keyboard")
            }
        }
    }

    nonisolated enum CanvasFill: String, CaseIterable, Identifiable {
        case fit, fill
        var id: String { rawValue }
        var title: String {
            switch self {
            case .fit: String(localized: "Fit")
            case .fill: String(localized: "Fill")
            }
        }
    }

    static let keyboardModeKey = "se.desktop.keyboardMode"
    static let canvasFillKey = "se.desktop.canvasFill"
    static let shortcutBarKey = "se.desktop.shortcutBar"
    static let inertialScrollKey = "se.desktop.inertialScroll"
    static let qualityKey = DesktopQualityPreset.storageKey
    static let loupeEnabledKey = "se.desktop.loupeEnabled"
    static let showKeyboardOnOpenKey = "se.desktop.showKeyboardOnOpen"
    static let dictationButtonVisibleKey = "se.desktop.dictationButtonVisible"

    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        keyboardMode = KeyboardMode(rawValue: defaults.string(forKey: Self.keyboardModeKey) ?? "") ?? .computer
        canvasFill = defaults.bool(forKey: Self.canvasFillKey) ? .fill : .fit
        shortcutBar = defaults.object(forKey: Self.shortcutBarKey) as? Bool ?? true
        inertialScroll = defaults.object(forKey: Self.inertialScrollKey) as? Bool ?? true
        quality = DesktopQualityPreset.stored(defaults.string(forKey: Self.qualityKey) ?? "")
        // New keys: loupe on, keyboard-on-open off, dictation button on.
        loupeEnabled = defaults.object(forKey: Self.loupeEnabledKey) as? Bool ?? true
        showKeyboardOnOpen = defaults.bool(forKey: Self.showKeyboardOnOpenKey)
        dictationButtonVisible = defaults.object(forKey: Self.dictationButtonVisibleKey) as? Bool ?? true
    }

    var keyboardMode: KeyboardMode {
        didSet { defaults.set(keyboardMode.rawValue, forKey: Self.keyboardModeKey) }
    }
    var canvasFill: CanvasFill {
        didSet { defaults.set(canvasFill == .fill, forKey: Self.canvasFillKey) }
    }
    var shortcutBar: Bool {
        didSet { defaults.set(shortcutBar, forKey: Self.shortcutBarKey) }
    }
    var inertialScroll: Bool {
        didSet { defaults.set(inertialScroll, forKey: Self.inertialScrollKey) }
    }
    var quality: DesktopQualityPreset {
        didSet { defaults.set(quality.rawValue, forKey: Self.qualityKey) }
    }
    var loupeEnabled: Bool {
        didSet { defaults.set(loupeEnabled, forKey: Self.loupeEnabledKey) }
    }
    var showKeyboardOnOpen: Bool {
        didSet { defaults.set(showKeyboardOnOpen, forKey: Self.showKeyboardOnOpenKey) }
    }
    var dictationButtonVisible: Bool {
        didSet { defaults.set(dictationButtonVisible, forKey: Self.dictationButtonVisibleKey) }
    }
}

/// Redacted, bounded diagnostics text (RV-012). Built only from
/// `ConnectionTelemetry`, `session.activePathTelemetry`, the negotiated path
/// sample and the session phase. No raw logs, no addresses, no tokens.
nonisolated enum RemoteControlDiagnostics {
    nonisolated struct Snapshot: Sendable {
        var transport: String
        var phase: String
        var path: String
        var rttMs: Int?
        var desktopFPS: Int?
        var desktopCodec: String?
        var reconnects: Int
        var hostState: String?
        var capabilities: [String]
    }

    static let maxLines = 24

    static func text(_ snapshot: Snapshot) -> String {
        var lines: [String] = []
        lines.append("phase     \(snapshot.phase)")
        lines.append("transport \(snapshot.transport)")
        lines.append("path      \(snapshot.path)")
        lines.append("rtt       \(snapshot.rttMs.map { "\($0) ms" } ?? "—")")
        if let fps = snapshot.desktopFPS, fps > 0 {
            lines.append("desktop   \(snapshot.desktopCodec ?? "jpeg") · \(fps) fps")
        } else {
            lines.append("desktop   —")
        }
        lines.append("reconnects \(snapshot.reconnects)")
        if let hostState = snapshot.hostState {
            lines.append("host      \(hostState)")
        }
        lines.append("caps      \(snapshot.capabilities.isEmpty ? "—" : snapshot.capabilities.joined(separator: " "))")
        return lines.prefix(maxLines).joined(separator: "\n")
    }

    static func hostStateName(_ state: DesktopHostState?) -> String? {
        guard let state else { return nil }
        switch state.state {
        case .ready: return "ready"
        case .locked: return "locked"
        case .sleeping: return "sleeping"
        case .waking: return "waking"
        case .permissionsMissing: return "permissions_missing"
        case .unsupported: return "unsupported"
        case .unknown: return "unknown"
        }
    }

    static func negotiatedCapabilities(_ caps: DesktopCapabilities.Model?) -> [String] {
        guard let caps else { return [] }
        var names: [String] = []
        if caps.hostState { names.append("hostState") }
        if caps.dictation { names.append("dictation") }
        if caps.unlock { names.append("unlock") }
        if caps.wakeOnLAN { names.append("wakeOnLAN") }
        if caps.clipboardImage { names.append("clipboardImage") }
        if caps.disconnectLock { names.append("disconnectLock") }
        if caps.pathStats { names.append("pathStats") }
        if caps.visibilityPause { names.append("visibilityPause") }
        if caps.reliableCursor { names.append("cursor") }
        if !caps.systemKeys.isEmpty { names.append("systemKeys") }
        if !caps.audioCodecs.isEmpty { names.append("audio") }
        if !caps.virtualDisplayModes.isEmpty { names.append("virtualDisplay") }
        return names
    }
}
