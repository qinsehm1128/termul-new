import Foundation
import Observation
import UIKit

/// Persisted per-link record. Internal (not file-private) so
/// `SeRemoteTests` can pin its backward-compatible QUIC decoding.
struct SavedLinkRecord: Codable {
    var id: UUID
    var title: String
    var origin: String
    var createdAt: Date
    var hostId: String? = nil
    var deviceId: String? = nil
    var deviceName: String? = nil
    var scopes: [String]? = nil
    var isRevoked: Bool? = nil
    /// QUIC descriptor. All optional: records saved before se-wire/1 have none.
    var quicPort: UInt16? = nil
    var quicHost: String? = nil
    var quicSpkiSha256: String? = nil
    var quicAlpn: String? = nil
    /// Phase 3B + hybrid multi-endpoint persistence. All optional so pre-hybrid
    /// records decode unchanged.
    var quicMode: String? = nil
    var quicCandidates: [SeWireTransportCandidate]? = nil
    var endpoints: [RemoteEndpoint]? = nil
}

@MainActor
@Observable
final class ConnectionStore {
    private static let storageKey = "se.remote.savedLinks"

    /// Pre-rename key. Read-only: this list is hand-curated by the user, so a
    /// silent loss on the first launch after the rename is the worst outcome
    /// this migration can produce. `load()` copies it forward; nothing ever
    /// writes or removes it.
    private static let legacyStorageKey = "termul.remote.savedLinks"

    var savedLinks: [RemoteLink] = []
    var activeLink: RemoteLink?
    var surface: WorkspaceSurface = .chat
    var errorMessage: String?
    var isScanning = false
    var isPairing = false
    private var pairingGeneration = UUID()
    private var pairingTargetID: UUID?
    /// A connected screen asked for a fresh pairing (its saved origin or its
    /// credential can no longer open the host). Transient: the home screen
    /// consumes it by presenting the pairing sheet.
    var pairingRequested = false
    /// A terminal a deep link or notification asked for. The connected shell
    /// consumes it once its host is on screen.
    var pendingTerminalRoute: TerminalRoute?

    struct RemoteControlHostIntent: Equatable {
        let stableHostID: String?
        let sessionIdentity: String
    }

    private(set) var remoteControlHostIntent: RemoteControlHostIntent?

    init() {
        savedLinks = Self.load()
    }

    func connect(to raw: String) {
        do {
            let scanned = try RemoteLink.parse(raw)
            // Explicit scans may rotate credentials. Leave the old workspace
            // intentionally (detach only, never kill its host PTYs) before opening
            // the new grant; ordinary permission/revocation updates stay mounted.
            if let current = activeLink {
                if current.refersToSameHost(as: scanned) { pairingTargetID = current.id }
                disconnect()
            }
            Task {
                do { _ = try await connectScanned(scanned) }
                catch { errorMessage = error.localizedDescription }
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// The code is consumed before any record or session sees it.
    @discardableResult
    func connectScanned(_ link: RemoteLink, surface: WorkspaceSurface = .chat) async throws -> RemoteLink {
        guard !isPairing else { throw PairingExchangeError.failed }
        isPairing = true
        let generation = UUID()
        pairingGeneration = generation
        defer { if pairingGeneration == generation { isPairing = false } }
        var name = UIDevice.current.name
        while name.utf8.count > 128 { name.removeLast() }
        if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { name = "iOS" }
        let targetID = pairingTargetID
        var ready = try await PairingClient().exchange(link: link, name: name)
        try Task.checkCancellation()
        guard pairingGeneration == generation else { throw CancellationError() }
        if let target = savedLinks.first(where: { $0.id == targetID }),
           target.stableHostID == nil || ready.stableHostID == nil || target.stableHostID == ready.stableHostID {
            ready = target.adoptingRescan(ready)
        }
        pairingTargetID = nil
        return connect(link: ready, surface: surface)
    }

    func cancelPairing() {
        pairingGeneration = UUID()
        pairingTargetID = nil
        isPairing = false
    }

    /// Erase disk credentials but keep the mounted session until the user rescans.
    func revoke(origin: String) {
        for index in savedLinks.indices where savedLinks[index].originURL.absoluteString == origin {
            var link = savedLinks[index]
            link.bearer = nil
            link.accessURL = link.originURL
            link.pairCode = nil
            link.isRevoked = true
            savedLinks[index] = link
            KeychainStore.deleteBearer(account: link.id.uuidString)
        }
        persist()
    }

    /// Returns the saved record the session dials. A rescan of a host that moved
    /// to a new origin folds into the existing record, so this is not always the
    /// link that was passed in.
    @discardableResult
    func connect(link: RemoteLink, surface: WorkspaceSurface = .chat) -> RemoteLink {
        remoteControlHostIntent = nil
        let stored = remember(link)
        guard !stored.isRevoked else {
            requestRePairing(hostID: stored.id)
            return stored
        }
        errorMessage = nil
        self.surface = surface
        activeLink = stored
        if stored.stableHostID == nil {
            Task { [weak self] in
                guard let hostID = await HostIdentityClient().fetch(origin: stored.originURL) else { return }
                self?.rememberHostIdentity(hostID, for: stored)
            }
        }
        return stored
    }

    /// Enrich old saved records without replacing a mounted workspace or letting
    /// a late response attach identity to a record that has since moved.
    private func rememberHostIdentity(_ hostID: String, for opened: RemoteLink) {
        guard let index = savedLinks.firstIndex(where: {
            $0.id == opened.id && $0.originURL == opened.originURL && !$0.isRevoked
        }), savedLinks[index].stableHostID == nil else { return }
        savedLinks[index].hostId = hostID
        if activeLink?.id == opened.id, activeLink?.originURL == opened.originURL {
            activeLink = savedLinks[index]
        }
        persist()
    }

    /// Persist freshly discovered transport descriptors / endpoints learned by
    /// a live session without mutating `sessionIdentity` (so the mounted
    /// workspace is never torn down or remounted).
    func rememberLearnedTransport(
        for linkID: UUID,
        descriptor: SeWireTransportDescriptor?,
        winningOrigin: URL?
    ) {
        guard let index = savedLinks.firstIndex(where: { $0.id == linkID && !$0.isRevoked }) else { return }
        var updated = savedLinks[index]
        if let descriptor {
            updated.adoptQuicDescriptor(descriptor)
        }
        if let winningOrigin {
            updated.rememberEndpoint(RemoteEndpoint(
                kind: RemoteEndpointKind.infer(from: winningOrigin),
                originURL: winningOrigin
            ))
        }
        guard updated != savedLinks[index] else { return }
        savedLinks[index] = updated
        if activeLink?.id == linkID, activeLink?.sessionIdentity == updated.sessionIdentity {
            activeLink = updated
        }
        persist()
    }

    /// Used only by the Remote Control device list. An ordinary host open,
    /// pairing flow or notification does not carry this selection forward.
    func connectForRemoteControl(to saved: RemoteLink) {
        let target = activeLink?.sessionIdentity == saved.sessionIdentity ? activeLink : connect(link: saved)
        guard let target, !target.isRevoked else { return }
        remoteControlHostIntent = RemoteControlHostIntent(
            stableHostID: target.stableHostID,
            sessionIdentity: target.sessionIdentity
        )
    }

    func takeRemoteControlHostIntent(for link: RemoteLink) -> Bool {
        guard let intent = remoteControlHostIntent,
              let active = activeLink, active.sessionIdentity == link.sessionIdentity,
              intent.sessionIdentity == link.sessionIdentity,
              intent.stableHostID == nil || intent.stableHostID == active.stableHostID else { return false }
        remoteControlHostIntent = nil
        return true
    }

    func disconnect() {
        remoteControlHostIntent = nil
        activeLink = nil
        surface = .chat
    }

    /// Leave a host that cannot be opened and hand the user the pairing sheet.
    ///
    /// Used instead of a bare retry when the saved origin no longer reaches the
    /// host or the host refuses this device's credential: only a fresh scan can
    /// supply the other origin or the new credential.
    func requestRePairing(hostID: UUID? = nil) {
        pairingTargetID = hostID ?? activeLink?.id
        disconnect()
        errorMessage = nil
        pairingRequested = true
        HostLog.session.info("Requested a fresh pairing")
    }

    func forget(_ link: RemoteLink) {
        savedLinks.removeAll { $0.id == link.id }
        KeychainStore.deleteBearer(account: link.id.uuidString)
        if activeLink?.id == link.id {
            disconnect()
        }
        persist()
        HostLog.session.info("Forgot a saved desk")
    }

    func rename(_ link: RemoteLink, title: String) {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard let index = savedLinks.firstIndex(where: { $0.id == link.id }) else { return }
        savedLinks[index].title = trimmed
        if activeLink?.id == link.id {
            activeLink?.title = trimmed
        }
        persist()
        HostLog.session.info("Renamed a saved desk")
    }

    func openIncomingURL(_ url: URL) {
        switch HostDeepLink.parse(url) {
        case .pairing(let pairingURL):
            HostLog.session.info("Opening pairing link")
            connect(to: pairingURL.absoluteString)
        case .terminal(let route):
            openTerminalDestination(route)
        case .unknown:
            HostLog.session.error("Ignored an unrecognized deep link")
        }
    }

    /// Open the saved host that owns a terminal destination, then leave the
    /// route for the connected shell. An unknown host keeps the route pending
    /// and returns to the host list instead of dialing an arbitrary address.
    func openTerminalDestination(_ route: TerminalRoute) {
        remoteControlHostIntent = nil
        pendingTerminalRoute = route
        if let active = activeLink, Self.matches(route, link: active) { return }
        if let saved = savedLinks.first(where: { Self.matches(route, link: $0) }) {
            _ = connect(link: saved)
            return
        }
        if activeLink != nil { disconnect() }
    }

    /// Notification taps: a terminal exit carries a terminal id; an agent event
    /// carries only the host and leaves the shell where it is.
    func openNotificationDestination(hostID: String?, terminalID: String?) {
        if let terminalID, !terminalID.isEmpty {
            openTerminalDestination(TerminalRoute(hostID: hostID, terminalID: terminalID))
            return
        }
        guard activeLink == nil, let hostID else { return }
        if let saved = savedLinks.first(where: {
            $0.stableHostID == hostID || $0.id.uuidString.caseInsensitiveCompare(hostID) == .orderedSame
        }) {
            _ = connect(link: saved)
        }
    }

    /// Take the pending route when it belongs to the mounted host. A route for
    /// another host is dropped rather than applied to the wrong session.
    func takePendingTerminalRoute() -> TerminalRoute? {
        guard let route = pendingTerminalRoute else { return nil }
        pendingTerminalRoute = nil
        guard let active = activeLink else { return route }
        return Self.matches(route, link: active) ? route : nil
    }

    private static func matches(_ route: TerminalRoute, link: RemoteLink) -> Bool {
        guard let hostID = route.hostID, !hostID.isEmpty else { return true }
        if hostID == link.stableHostID { return true }
        return hostID.caseInsensitiveCompare(link.id.uuidString) == .orderedSame
    }

    func dismissError() {
        errorMessage = nil
    }

    @discardableResult
    private func remember(_ link: RemoteLink) -> RemoteLink {
        let folded = Self.fold(rescan: link, into: savedLinks)
        savedLinks = folded.saved
        // A mounted session must dial the address that was just scanned: the
        // active link follows the record this scan was folded into, so the dead
        // origin cannot survive a rescan.
        if activeLink.map({ $0.id == link.id || $0.refersToSameHost(as: link) }) == true {
            activeLink = folded.stored
        }
        persist()
        return folded.stored
    }

    /// Fold a freshly scanned link into the saved list.
    ///
    /// A rescan of a host whose address moved (`192.168.100.71` → `192.168.6.105`)
    /// arrives as a different origin carrying the same credential. Inserting it
    /// beside the old row would keep the dead origin in the list and split the
    /// host's activity history across two records, so the scan updates the record
    /// it belongs to and every stale duplicate is dropped.
    ///
    /// Pure so the dedupe rules are testable without UserDefaults or the keychain.
    static func fold(
        rescan link: RemoteLink,
        into saved: [RemoteLink]
    ) -> (stored: RemoteLink, saved: [RemoteLink]) {
        // Identity beats a stale or recycled address and any legacy fallback.
        let identified = link.stableHostID.flatMap { hostID in
            saved.first { $0.stableHostID == hostID }
        }
        let fallback = saved.first { $0.refersToSameHost(as: link) }
        let stored = (identified ?? fallback)?.adoptingRescan(link) ?? link
        let remaining = saved.filter { candidate in
            if let mine = candidate.stableHostID, let theirs = stored.stableHostID, mine != theirs { return true }
            return candidate.id != stored.id
                && !candidate.refersToSameHost(as: stored)
                && candidate.accessURL.absoluteString != stored.accessURL.absoluteString
        }
        return (stored, [stored] + remaining)
    }

    private func persist() {
        let records = savedLinks.map { link in
            if !link.isRevoked, let token = link.pairingToken, !token.isEmpty {
                KeychainStore.saveBearer(token, account: link.id.uuidString)
            } else {
                KeychainStore.deleteBearer(account: link.id.uuidString)
            }
            return SavedLinkRecord(
                id: link.id,
                title: link.title,
                origin: link.savedOrigin,
                createdAt: link.createdAt,
                hostId: link.stableHostID, deviceId: link.deviceId, deviceName: link.deviceName,
                scopes: link.scopes, isRevoked: link.isRevoked,
                quicPort: link.quicPort, quicHost: link.quicHost,
                quicSpkiSha256: link.quicSpkiSha256, quicAlpn: link.quicAlpn,
                quicMode: link.quicMode, quicCandidates: link.quicCandidates,
                endpoints: link.endpoints
            )
        }
        guard let data = try? JSONEncoder().encode(records) else { return }
        UserDefaults.standard.set(data, forKey: Self.storageKey)
    }

    private static func load() -> [RemoteLink] {
        let current = UserDefaults.standard.data(forKey: storageKey)
        guard let data = current ?? UserDefaults.standard.data(forKey: legacyStorageKey) else { return [] }
        if let records = try? JSONDecoder().decode([SavedLinkRecord].self, from: data) {
            if current == nil {
                // Byte-for-byte copy forward. The pre-rename key keeps its copy.
                UserDefaults.standard.set(data, forKey: storageKey)
            }
            return records.compactMap { record in
                guard let origin = URL(string: record.origin) else { return nil }
                let bearer = KeychainStore.loadBearer(account: record.id.uuidString)
                var link = RemoteLink(
                    id: record.id, title: record.title, accessURL: origin,
                    bearer: bearer, createdAt: record.createdAt
                )
                link.hostId = record.hostId
                link.deviceId = record.deviceId
                link.deviceName = record.deviceName
                link.scopes = record.scopes
                link.isRevoked = record.isRevoked == true || bearer?.isEmpty != false
                link.quicPort = record.quicPort
                link.quicHost = record.quicHost
                link.quicSpkiSha256 = record.quicSpkiSha256
                link.quicAlpn = record.quicAlpn
                link.quicMode = record.quicMode
                link.quicCandidates = record.quicCandidates
                link.endpoints = record.endpoints
                return link
            }
        }
        guard let legacy = try? JSONDecoder().decode([RemoteLink].self, from: data) else { return [] }
        for link in legacy {
            if let token = link.pairingToken, !token.isEmpty {
                KeychainStore.saveBearer(token, account: link.id.uuidString)
            }
        }
        let migrated = ConnectionStorePlaceholder.records(from: legacy)
        if let encoded = try? JSONEncoder().encode(migrated) {
            UserDefaults.standard.set(encoded, forKey: storageKey)
        }
        return legacy
    }
}

/// Tiny helper so `load()` can build metadata records without a live store.
private enum ConnectionStorePlaceholder {
    static func records(from links: [RemoteLink]) -> [SavedLinkRecord] {
        links.map {
            SavedLinkRecord(
                id: $0.id,
                title: $0.title,
                origin: $0.savedOrigin,
                createdAt: $0.createdAt,
                hostId: $0.stableHostID, deviceId: $0.deviceId, deviceName: $0.deviceName,
                scopes: $0.scopes, isRevoked: $0.isRevoked,
                quicPort: $0.quicPort, quicHost: $0.quicHost,
                quicSpkiSha256: $0.quicSpkiSha256, quicAlpn: $0.quicAlpn,
                quicMode: $0.quicMode, quicCandidates: $0.quicCandidates,
                endpoints: $0.endpoints
            )
        }
    }
}
