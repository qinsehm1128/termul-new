import Foundation
import Observation

/// Parsing is deliberately separate from connecting: a valid URL is not a
/// successful host handshake, and must never produce success feedback.
@MainActor
@Observable
final class ShellPairingDraft {
    var url = "" {
        didSet { errorMessage = nil }
    }
    private(set) var errorMessage: String?

    /// Manual entry (prototype 07): host, port and one-time pairing key. Built
    /// into the same access URL the QR carries, so it goes through the same
    /// `RemoteLink` / secure handshake — no trust downgrade.
    var host = ""
    var port = ""
    var pairKey = ""

    var canSubmit: Bool {
        !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// The manual form is complete when a host and a key are present; the port
    /// is optional (defaults to the host's scheme port).
    var canSubmitManual: Bool {
        !host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !pairKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func parse() -> RemoteLink? {
        do {
            let link = try RemoteLink.parse(url)
            errorMessage = nil
            return link
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }

    /// Builds the access URL from the manual fields and parses it. Pure so the
    /// assembly rule is unit-testable.
    nonisolated static func accessURL(host: String, port: String, pairKey: String) -> String? {
        let trimmedHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedKey = pairKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHost.isEmpty, !trimmedKey.isEmpty else { return nil }
        // A bare host gets https; an explicit scheme is honoured.
        var base = trimmedHost
        if !base.contains("://") { base = "https://" + base }
        guard var components = URLComponents(string: base), components.host != nil else { return nil }
        let trimmedPort = port.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedPort.isEmpty, let value = Int(trimmedPort), (1...65535).contains(value) {
            components.port = value
        }
        components.path = ""
        components.query = nil
        components.fragment = "pair=" + trimmedKey
        return components.url?.absoluteString
    }

    /// Parses the manual form. Keeps the fields on failure so the user can fix
    /// them; the error never contains the key.
    func parseManual() -> RemoteLink? {
        guard let raw = Self.accessURL(host: host, port: port, pairKey: pairKey) else {
            errorMessage = String(localized: "Enter a host and a pairing key.")
            return nil
        }
        do {
            let link = try RemoteLink.parse(raw)
            errorMessage = nil
            return link
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }
}

/// Records explicit Open actions separately from confirmed host handshakes.
/// UUID keys contain no access URL or pairing secret, and historical connection
/// success never implies current host reachability.
@MainActor
@Observable
final class ShellPairingActivity {
    static let storageKey = "se.shell.lastOpenedHosts"
    static let connectedStorageKey = "se.shell.lastConnectedHosts"
    private let defaults: UserDefaults
    private(set) var lastOpened: [String: Double]
    private(set) var lastConnected: [String: Double]

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        lastOpened = defaults.dictionary(forKey: Self.storageKey) as? [String: Double] ?? [:]
        lastConnected = defaults.dictionary(forKey: Self.connectedStorageKey) as? [String: Double] ?? [:]
    }

    func reload() {
        lastOpened = defaults.dictionary(forKey: Self.storageKey) as? [String: Double] ?? [:]
        lastConnected = defaults.dictionary(forKey: Self.connectedStorageKey) as? [String: Double] ?? [:]
    }

    func date(for link: RemoteLink) -> Date? {
        lastOpened[link.id.uuidString].map(Date.init(timeIntervalSince1970:))
    }

    func connectedDate(for link: RemoteLink) -> Date? {
        lastConnected[link.id.uuidString].map(Date.init(timeIntervalSince1970:))
    }

    func recordOpen(_ link: RemoteLink, at date: Date = .now) {
        reload()
        lastOpened[link.id.uuidString] = date.timeIntervalSince1970
        persist()
    }

    /// Call only after the workspace reports a completed host handshake.
    func recordConnection(_ link: RemoteLink, at date: Date = .now) {
        reload()
        lastConnected[link.id.uuidString] = date.timeIntervalSince1970
        persist()
    }

    func forget(_ link: RemoteLink) {
        reload()
        lastOpened.removeValue(forKey: link.id.uuidString)
        lastConnected.removeValue(forKey: link.id.uuidString)
        persist()
    }

    private func persist() {
        defaults.set(lastOpened, forKey: Self.storageKey)
        defaults.set(lastConnected, forKey: Self.connectedStorageKey)
    }
}

/// Bundle metadata, never a hard-coded release version.
enum ShellPairingAppInfo {
    static func version(in bundle: Bundle = .main) -> String {
        bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
    }

    static func build(in bundle: Bundle = .main) -> String {
        bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "—"
    }
}
