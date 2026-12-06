import Foundation

/// Pure, concurrent multi-endpoint racer for `LAN > Tailscale > Public Relay`
/// hybrid adaptive connectivity.
///
/// Cold starts and `Wi-Fi <-> 5G` network switches race every known HTTP/WS
/// origin AND (when a pinned `SeWireTransportDescriptor` is available) every
/// pinned QUIC target concurrently. Priority rules:
///   1. `LAN > Tailnet > Relay` (with short grace windows so a slightly slower
///      LAN/Tailnet probe still beats an early Relay answer).
///   2. Within the same tier, `QUIC > HTTP/WS`.
///   3. If HTTP fails (e.g. carrier blocks plaintext TCP 8443 or host HTTP is
///      bound to localhost only) while QUIC succeeds, QUIC wins directly without
///      requiring HTTP `/health`.
///   4. If QUIC fails (e.g. 5G blocks UDP 8443) while HTTP succeeds, HTTP/WS
///      wins cleanly without failing the session.
nonisolated enum HybridEndpointRacer {
    nonisolated enum ProbeTransport: String, Equatable, Sendable {
        case quic
        case http

        /// Within the same tier, QUIC (0) beats HTTP/WS (1).
        var priorityRank: Int {
            switch self {
            case .quic: return 0
            case .http: return 1
            }
        }
    }

    /// One HTTP/HTTPS origin candidate participating in the race.
    nonisolated struct Candidate: Equatable, Hashable, Sendable {
        let kind: RemoteEndpointKind
        let originURL: URL
        let quicHost: String?
        let quicPort: UInt16?
        let dns: String?

        init(
            kind: RemoteEndpointKind,
            originURL: URL,
            quicHost: String? = nil,
            quicPort: UInt16? = nil,
            dns: String? = nil
        ) {
            self.kind = kind
            self.originURL = RemoteEndpoint.normalizedOrigin(originURL)
            self.quicHost = quicHost
            self.quicPort = quicPort
            self.dns = dns
        }
    }

    /// One pinned QUIC target participating in the race.
    nonisolated struct QuicTarget: Equatable, Hashable, Sendable {
        let kind: RemoteEndpointKind
        /// Associated HTTP origin to bind if this QUIC target wins (used for
        /// future fallbacks and URL derivation).
        let originURL: URL
        /// Non-nil for a direct candidate (`lan`/`tailnet`/`p2p`); nil for the
        /// base descriptor endpoint (e.g. relay or single-endpoint direct).
        let directCandidate: SeWireTransportCandidate?
        let isRelayBase: Bool
    }

    nonisolated struct Tuning: Equatable, Sendable {
        /// Grace given to in-flight LAN probes after a Tailnet/Relay probe wins.
        var lanGrace: Duration = .milliseconds(250)
        /// Grace given to in-flight Tailnet probes after a Relay probe wins.
        var tailnetGrace: Duration = .milliseconds(350)
        /// Grace given to an in-flight QUIC probe at the SAME tier after HTTP wins.
        var sameTierQuicGrace: Duration = .milliseconds(250)
        /// Per-tier HTTP `/health` probe timeouts (LAN fails fast on 5G; Relay
        /// gets extra headroom for 5G NAT64 / international RTT).
        var lanHTTPTimeout: TimeInterval = 2.5
        var tailnetHTTPTimeout: TimeInterval = 4.0
        var relayHTTPTimeout: TimeInterval = 6.0

        static let `default` = Tuning()

        func httpTimeout(for kind: RemoteEndpointKind) -> TimeInterval {
            switch kind {
            case .lan: return lanHTTPTimeout
            case .tailnet: return tailnetHTTPTimeout
            case .relay: return relayHTTPTimeout
            }
        }
    }

    /// Outcome of a single probe closure.
    nonisolated enum ProbeOutcome<QuicHandle: Sendable>: Sendable {
        case reachable(rtt: Duration, quicHandle: QuicHandle? = nil)
        /// Device revoked or credential rejected — abort the race immediately.
        case terminalAuth(any Error)
        case unreachable(any Error)
    }

    /// A winning probe chosen by the priority policy.
    nonisolated struct Winner<QuicHandle: Sendable>: Sendable {
        let kind: RemoteEndpointKind
        let originURL: URL
        let transport: ProbeTransport
        let rtt: Duration
        let directCandidate: SeWireTransportCandidate?
        let isRelayBase: Bool
        let quicHandle: QuicHandle?
    }

    /// Final outcome of a multi-endpoint race.
    nonisolated enum RaceResult<QuicHandle: Sendable>: Sendable {
        case won(Winner<QuicHandle>)
        case terminalAuth(any Error)
        case allFailed(error: (any Error)?, failedOrigin: URL?)
    }

    // MARK: - Candidate construction

    /// Build the deduplicated, priority-ordered HTTP/HTTPS candidate list
    /// (`LAN > Tailnet > Relay`) from a saved link's primary origin, saved
    /// endpoints, and optional transport descriptor.
    static func orderedCandidates(
        primaryOrigin: URL,
        endpoints: [RemoteEndpoint] = [],
        descriptor: SeWireTransportDescriptor? = nil
    ) -> [Candidate] {
        var raw = endpoints
        if let descriptor {
            raw.append(contentsOf: descriptor.resolvedEndpoints)
        }
        let primaryKind = RemoteEndpointKind.infer(from: primaryOrigin)
        raw.append(RemoteEndpoint(
            kind: primaryKind,
            originURL: primaryOrigin,
            quicHost: descriptor?.quicHost ?? primaryOrigin.host(),
            quicPort: descriptor?.quicPort
        ))
        let deduped = RemoteEndpoint.deduplicateAndSort(raw)
        return deduped.map {
            Candidate(
                kind: $0.kind,
                originURL: $0.originURL,
                quicHost: $0.quicHost,
                quicPort: $0.quicPort,
                dns: $0.dns
            )
        }
    }

    /// Build the deduplicated, priority-ordered QUIC probe targets when a
    /// pinned `SeWireTransportDescriptor` is available.
    static func orderedQuicTargets(
        primaryOrigin: URL,
        endpoints: [RemoteEndpoint] = [],
        descriptor: SeWireTransportDescriptor?
    ) -> [QuicTarget] {
        guard let descriptor, descriptor.isUsable else { return [] }
        let ordered = orderedCandidates(primaryOrigin: primaryOrigin, endpoints: endpoints, descriptor: descriptor)
        let originByKind: [RemoteEndpointKind: URL] = Dictionary(
            ordered.map { ($0.kind, $0.originURL) },
            uniquingKeysWith: { first, _ in first }
        )

        var targets: [QuicTarget] = []
        var seenDirect = Set<String>()

        // Direct candidates (LAN -> Tailnet -> P2P).
        for direct in descriptor.directCandidates {
            let key = "\(direct.kind.rawValue)|\(direct.addr)"
            guard seenDirect.insert(key).inserted else { continue }
            let mappedKind: RemoteEndpointKind
            switch direct.kind {
            case .lan: mappedKind = .lan
            case .tailnet: mappedKind = .tailnet
            case .p2p: mappedKind = .tailnet
            case .relay: mappedKind = .relay
            }
            let origin = originByKind[mappedKind] ?? primaryOrigin
            targets.append(QuicTarget(
                kind: mappedKind,
                originURL: origin,
                directCandidate: direct,
                isRelayBase: false
            ))
        }

        // Base descriptor target (relay when `isRelayMode`, otherwise inferred from host/origin).
        let baseKind: RemoteEndpointKind
        if descriptor.isRelayMode {
            baseKind = .relay
        } else if let qHost = descriptor.quicHost, !qHost.isEmpty {
            baseKind = RemoteEndpointKind.infer(host: qHost)
        } else {
            baseKind = RemoteEndpointKind.infer(from: primaryOrigin)
        }
        let baseOrigin = originByKind[baseKind] ?? primaryOrigin
        targets.append(QuicTarget(
            kind: baseKind,
            originURL: baseOrigin,
            directCandidate: nil,
            isRelayBase: descriptor.isRelayMode
        ))

        return targets.sorted { lhs, rhs in
            if lhs.kind.priorityRank != rhs.kind.priorityRank {
                return lhs.kind.priorityRank < rhs.kind.priorityRank
            }
            if lhs.isRelayBase != rhs.isRelayBase {
                return !lhs.isRelayBase
            }
            return (lhs.directCandidate?.addr ?? "") < (rhs.directCandidate?.addr ?? "")
        }
    }

    // MARK: - Pure priority & promotion policy

    /// Returns `true` when `lhs` strictly outranks `rhs` under the hybrid policy:
    /// `LAN > Tailnet > Relay`, then `QUIC > HTTP`, then lower RTT.
    static func outranks<T>(_ lhs: Winner<T>, _ rhs: Winner<T>) -> Bool {
        if lhs.kind.priorityRank != rhs.kind.priorityRank {
            return lhs.kind.priorityRank < rhs.kind.priorityRank
        }
        if lhs.transport.priorityRank != rhs.transport.priorityRank {
            return lhs.transport.priorityRank < rhs.transport.priorityRank
        }
        return lhs.rtt < rhs.rtt
    }

    /// Pure deterministic winner selection from a batch of completed probe results.
    static func selectBestWinner<T>(from winners: [Winner<T>]) -> Winner<T>? {
        winners.reduce(nil as Winner<T>?) { current, next in
            guard let current else { return next }
            return outranks(next, current) ? next : current
        }
    }

    /// Whether a live session on `(current, currentIsQuic)` should promote to
    /// `(candidate, candidateIsQuic)` after a network switch or background re-race.
    static func shouldPromote(
        current: RemoteEndpointKind,
        currentIsQuic: Bool,
        to candidate: RemoteEndpointKind,
        candidateIsQuic: Bool
    ) -> Bool {
        if candidate.priorityRank != current.priorityRank {
            return candidate.priorityRank < current.priorityRank
        }
        return candidateIsQuic && !currentIsQuic
    }

    // MARK: - Concurrent race engine

    private enum TaskEvent<QuicHandle: Sendable>: Sendable {
        case httpResult(Candidate, ProbeOutcome<QuicHandle>)
        case quicResult(QuicTarget, ProbeOutcome<QuicHandle>)
        case graceExpired(Int)
    }

    /// Concurrently race all HTTP candidates and (optional) pinned QUIC targets.
    ///
    /// Guarantees:
    /// - Never abandons a winning QUIC handle without invoking `onDiscardQuic`
    ///   when a better winner supersedes it or a terminal auth error aborts.
    /// - Short-circuits immediately once no strictly higher-priority probe can
    ///   beat the current winner (or once the bounded grace window expires).
    static func race<QuicHandle: Sendable>(
        candidates: [Candidate],
        quicTargets: [QuicTarget] = [],
        tuning: Tuning = .default,
        httpProbe: @Sendable @escaping (Candidate) async -> ProbeOutcome<QuicHandle>,
        quicProbe: (@Sendable (QuicTarget) async -> ProbeOutcome<QuicHandle>)? = nil,
        onDiscardQuic: (@Sendable (QuicHandle) -> Void)? = nil
    ) async -> RaceResult<QuicHandle> {
        let effectiveQuicTargets = quicProbe == nil ? [] : quicTargets
        guard !candidates.isEmpty || !effectiveQuicTargets.isEmpty else {
            return .allFailed(error: nil, failedOrigin: nil)
        }

        return await withTaskGroup(of: TaskEvent<QuicHandle>.self) { group in
            var inFlightByRank: [Int: Int] = [:]
            var inFlightQuicByRank: [Int: Int] = [:]

            for candidate in candidates {
                let rank = candidate.kind.priorityRank
                inFlightByRank[rank, default: 0] += 1
                group.addTask {
                    let outcome = await httpProbe(candidate)
                    return .httpResult(candidate, outcome)
                }
            }
            if let quicProbe {
                for target in effectiveQuicTargets {
                    let rank = target.kind.priorityRank
                    inFlightByRank[rank, default: 0] += 1
                    inFlightQuicByRank[rank, default: 0] += 1
                    group.addTask {
                        let outcome = await quicProbe(target)
                        return .quicResult(target, outcome)
                    }
                }
            }

            var bestWinner: Winner<QuicHandle>?
            var failures: [(rank: Int, origin: URL, error: any Error)] = []
            var graceGeneration = 0
            var armedGraceForRankAndTransport: (Int, ProbeTransport)?

            func hasStrictlyBetterInFlight(than winner: Winner<QuicHandle>) -> Bool {
                let wRank = winner.kind.priorityRank
                for rank in 0 ..< wRank {
                    if (inFlightByRank[rank] ?? 0) > 0 { return true }
                }
                if winner.transport == .http, (inFlightQuicByRank[wRank] ?? 0) > 0 {
                    return true
                }
                return false
            }

            func graceDuration(for winner: Winner<QuicHandle>) -> Duration {
                let wRank = winner.kind.priorityRank
                if (inFlightByRank[RemoteEndpointKind.lan.priorityRank] ?? 0) > 0, wRank > 0 {
                    return tuning.lanGrace
                }
                if (inFlightByRank[RemoteEndpointKind.tailnet.priorityRank] ?? 0) > 0, wRank > 1 {
                    return tuning.tailnetGrace
                }
                return tuning.sameTierQuicGrace
            }

            func armGraceIfNeeded(for winner: Winner<QuicHandle>) {
                let key = (winner.kind.priorityRank, winner.transport)
                if let armed = armedGraceForRankAndTransport, armed.0 == key.0, armed.1 == key.1 {
                    return
                }
                armedGraceForRankAndTransport = key
                graceGeneration += 1
                let gen = graceGeneration
                let delay = graceDuration(for: winner)
                group.addTask {
                    try? await Task.sleep(for: delay)
                    return .graceExpired(gen)
                }
            }

            while let event = await group.next() {
                switch event {
                case .graceExpired(let gen):
                    if gen == graceGeneration, let winner = bestWinner {
                        group.cancelAll()
                        return .won(winner)
                    }

                case .httpResult(let candidate, let outcome):
                    let rank = candidate.kind.priorityRank
                    inFlightByRank[rank] = max(0, (inFlightByRank[rank] ?? 1) - 1)
                    switch outcome {
                    case .terminalAuth(let error):
                        if let prev = bestWinner?.quicHandle { onDiscardQuic?(prev) }
                        group.cancelAll()
                        return .terminalAuth(error)
                    case .unreachable(let error):
                        failures.append((rank: rank, origin: candidate.originURL, error: error))
                    case .reachable(let rtt, let handle):
                        let next = Winner<QuicHandle>(
                            kind: candidate.kind,
                            originURL: candidate.originURL,
                            transport: .http,
                            rtt: rtt,
                            directCandidate: nil,
                            isRelayBase: false,
                            quicHandle: handle
                        )
                        if let current = bestWinner {
                            if outranks(next, current) {
                                if let old = current.quicHandle { onDiscardQuic?(old) }
                                bestWinner = next
                            } else if let unused = handle {
                                onDiscardQuic?(unused)
                            }
                        } else {
                            bestWinner = next
                        }
                    }

                case .quicResult(let target, let outcome):
                    let rank = target.kind.priorityRank
                    inFlightByRank[rank] = max(0, (inFlightByRank[rank] ?? 1) - 1)
                    inFlightQuicByRank[rank] = max(0, (inFlightQuicByRank[rank] ?? 1) - 1)
                    switch outcome {
                    case .terminalAuth(let error):
                        if let prev = bestWinner?.quicHandle { onDiscardQuic?(prev) }
                        group.cancelAll()
                        return .terminalAuth(error)
                    case .unreachable(let error):
                        failures.append((rank: rank, origin: target.originURL, error: error))
                    case .reachable(let rtt, let handle):
                        let next = Winner<QuicHandle>(
                            kind: target.kind,
                            originURL: target.originURL,
                            transport: .quic,
                            rtt: rtt,
                            directCandidate: target.directCandidate,
                            isRelayBase: target.isRelayBase,
                            quicHandle: handle
                        )
                        if let current = bestWinner {
                            if outranks(next, current) {
                                if let old = current.quicHandle { onDiscardQuic?(old) }
                                bestWinner = next
                            } else if let unused = handle {
                                onDiscardQuic?(unused)
                            }
                        } else {
                            bestWinner = next
                        }
                    }
                }

                if let winner = bestWinner {
                    if !hasStrictlyBetterInFlight(than: winner) {
                        group.cancelAll()
                        return .won(winner)
                    }
                    armGraceIfNeeded(for: winner)
                }

                let remainingProbes = inFlightByRank.values.reduce(0, +)
                if remainingProbes == 0 {
                    group.cancelAll()
                    if let winner = bestWinner {
                        return .won(winner)
                    }
                    break
                }
            }

            if let winner = bestWinner {
                return .won(winner)
            }
            // Prefer reporting the fallback/highest-rank failure (Relay > Tailnet > LAN)
            // so a LAN timeout on 5G never shadows the actual Relay/Tailnet error.
            let chosen = failures.max { lhs, rhs in lhs.rank < rhs.rank }
            return .allFailed(error: chosen?.error, failedOrigin: chosen?.origin)
        }
    }
}
