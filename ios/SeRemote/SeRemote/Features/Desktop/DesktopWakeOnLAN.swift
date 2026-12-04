import Darwin
import Foundation
import Network

/// Pure Wake-on-LAN primitives: the magic packet and the same-subnet gate.
nonisolated enum DesktopWakeOnLAN {
    /// 6 × 0xFF followed by 16 repetitions of the MAC (102 bytes).
    static func magicPacket(macAddress: String) -> Data? {
        guard let octets = macOctets(macAddress) else { return nil }
        var packet = Data(repeating: 0xFF, count: 6)
        for _ in 0..<16 { packet.append(contentsOf: octets) }
        return packet
    }

    /// Accepts `aa:bb:cc:dd:ee:ff`, `AA-BB-CC-DD-EE-FF` or bare hex.
    static func macOctets(_ macAddress: String) -> [UInt8]? {
        let cleaned = macAddress.utf8.filter { $0 != UInt8(ascii: ":") && $0 != UInt8(ascii: "-") }
        guard cleaned.count == 12 else { return nil }
        var octets: [UInt8] = []
        octets.reserveCapacity(6)
        var index = cleaned.startIndex
        for _ in 0..<6 {
            let next = cleaned.index(index, offsetBy: 2)
            guard let high = nibble(cleaned[index]), let low = nibble(cleaned[cleaned.index(after: index)]) else { return nil }
            octets.append(high << 4 | low)
            index = next
        }
        return octets
    }

    private static func nibble(_ byte: UInt8) -> UInt8? {
        switch byte {
        case UInt8(ascii: "0")...UInt8(ascii: "9"): byte - UInt8(ascii: "0")
        case UInt8(ascii: "a")...UInt8(ascii: "f"): byte - UInt8(ascii: "a") + 10
        case UInt8(ascii: "A")...UInt8(ascii: "F"): byte - UInt8(ascii: "A") + 10
        default: nil
        }
    }

    /// Parses dotted-quad IPv4 into a `UInt32` (host order).
    static func ipv4(_ string: String) -> UInt32? {
        let parts = string.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var value: UInt32 = 0
        for part in parts {
            guard let octet = UInt8(part) else { return nil }
            value = value << 8 | UInt32(octet)
        }
        return value
    }

    /// Matches the host's 1...30 prefix policy. Reject addresses that could
    /// send to a network/broadcast address, loopback or multicast instead of a Mac.
    static func hostIPv4(_ string: String, prefixLength: Int) -> UInt32? {
        guard (1...30).contains(prefixLength), let address = ipv4(string),
              (1..<224).contains(address >> 24), address >> 24 != 127 else { return nil }
        let hostMask = UInt32.max >> prefixLength
        let host = address & hostMask
        return host != 0 && host != hostMask ? address : nil
    }

    static func permitsPath(status: NWPath.Status, supportsIPv4: Bool, usedTypes: [NWInterface.InterfaceType]) -> Bool {
        status == .satisfied && supportsIPv4 && !usedTypes.isEmpty
            && usedTypes.allSatisfy { $0 == .wifi || $0 == .wiredEthernet }
    }

    struct LocalAddress: Equatable {
        let interfaceIndex: UInt32
        let address: UInt32
        let netmask: UInt32

        func reaches(_ target: UInt32, prefixLength: Int) -> Bool {
            guard interfaceIndex != 0, target != address, (1...30).contains(prefixLength) else { return false }
            let localPrefix = (~netmask).leadingZeroBitCount
            guard (1...30).contains(localPrefix), netmask == UInt32.max << (32 - localPrefix) else { return false }
            let targetMask = UInt32.max << (32 - prefixLength)
            let localHostBits = target & ~netmask
            return localHostBits != 0 && localHostBits != ~netmask
                && (target & netmask) == (address & netmask)
                && (target & targetMask) == (address & targetMask)
        }
    }

    struct Observation {
        let workspaceEpoch: Int
        let workspaceConnected: Bool
        let hostState: DesktopHostState?

        func confirmsWake(since baseline: Self) -> Bool {
            switch hostState?.state {
            case .sleeping, .waking: return false
            case .ready, .locked, .permissionsMissing:
                if let before = baseline.hostState, let now = hostState,
                   before.state == .sleeping || before.state == .waking,
                   now.revision > before.revision { return true }
            default: break
            }
            // Recovery can advance the workspace epoch with no offline transition.
            // An already-connected baseline needs authoritative host power state.
            return !baseline.workspaceConnected && workspaceConnected && workspaceEpoch > baseline.workspaceEpoch
        }
    }

    /// Stable outcome codes shared by the card and diagnostics. They mirror the
    /// host's action-result vocabulary so a refusal is never ambiguous.
    nonisolated static let codeNotAvailable = "WAKE_NOT_AVAILABLE"
    /// Distinct from a refusal: packets left, but the Mac never re-appeared.
    nonisolated static let codeNoReconnect = "WAKE_TIMEOUT"

    enum Failure: Error, Equatable, Sendable {
        case notSameNetwork, noTarget, sendFailed, noReconnect

        /// Every failure before a packet leaves is `WAKE_NOT_AVAILABLE`; only a
        /// real send that goes unconfirmed is reported as a timeout.
        var code: String {
            switch self {
            case .notSameNetwork, .noTarget, .sendFailed: DesktopWakeOnLAN.codeNotAvailable
            case .noReconnect: DesktopWakeOnLAN.codeNoReconnect
            }
        }
    }
}

/// A tap and its observation share the card's cancellable task. Sleeping Macs
/// without a usable on-link unicast route will not wake on this client.
nonisolated enum DesktopWakeOnLANSender {
    static let packetLimit = 3
    static let observationWindow: Duration = .seconds(30)

    static func send(
        target: DesktopWakeTarget,
        resolveLocal: (UInt32, Int) async -> DesktopWakeOnLAN.LocalAddress? = resolveLocalAddress,
        transmit: (Data, UInt32, UInt16, DesktopWakeOnLAN.LocalAddress) throws -> Bool = sendUnicast
    ) async throws {
        guard target.isSendable, let ip = target.lanIPv4, let prefix = target.prefixLength,
              let destination = DesktopWakeOnLAN.hostIPv4(ip, prefixLength: prefix),
              let port = UInt16(exactly: target.udpPort ?? 9),
              let mac = target.macAddress, let packet = DesktopWakeOnLAN.magicPacket(macAddress: mac) else {
            throw DesktopWakeOnLAN.Failure.noTarget
        }
        let local = await resolveLocal(destination, prefix)
        try Task.checkCancellation()
        guard let local else { throw DesktopWakeOnLAN.Failure.notSameNetwork }
        guard try transmit(packet, destination, port, local) else {
            throw DesktopWakeOnLAN.Failure.sendFailed
        }
    }

    @MainActor
    static func observeWake(
        since baseline: DesktopWakeOnLAN.Observation,
        window: Duration = observationWindow,
        sample: () -> DesktopWakeOnLAN.Observation
    ) async throws {
        let deadline = ContinuousClock.now.advanced(by: window)
        repeat {
            try Task.checkCancellation()
            if sample().confirmsWake(since: baseline) { return }
            try await Task.sleep(until: min(.now.advanced(by: .milliseconds(500)), deadline), clock: .continuous)
        } while ContinuousClock.now < deadline
        throw DesktopWakeOnLAN.Failure.noReconnect
    }

    private static func currentPath() async -> NWPath? {
        let monitor = NWPathMonitor()
        let queue = DispatchQueue(label: "\(HostLog.subsystem).wake")
        let (paths, updates) = AsyncStream<NWPath>.makeStream(bufferingPolicy: .bufferingNewest(1))
        monitor.pathUpdateHandler = { path in updates.yield(path) }
        monitor.start(queue: queue)
        defer { monitor.cancel(); updates.finish() }
        queue.asyncAfter(deadline: .now() + 2) { updates.finish() }
        var iterator = paths.makeAsyncIterator()
        return await iterator.next()
    }

    private static func resolveLocalAddress(_ destination: UInt32, _ prefixLength: Int) async -> DesktopWakeOnLAN.LocalAddress? {
        guard let path = await currentPath(), !Task.isCancelled else { return nil }
        let types: [NWInterface.InterfaceType] = [.wifi, .wiredEthernet, .cellular, .loopback, .other]
        guard DesktopWakeOnLAN.permitsPath(status: path.status, supportsIPv4: path.supportsIPv4,
                                          usedTypes: types.filter { path.usesInterfaceType($0) }) else { return nil }
        let interfaces = path.availableInterfaces.filter {
            ($0.type == .wifi || $0.type == .wiredEthernet) && path.usesInterfaceType($0.type)
        }
        var first: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&first) == 0, let first else { return nil }
        defer { freeifaddrs(first) }
        let required = UInt32(IFF_UP | IFF_RUNNING | IFF_BROADCAST)
        let excluded = UInt32(IFF_LOOPBACK | IFF_POINTOPOINT)
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let current = cursor {
            let record = current.pointee
            cursor = record.ifa_next
            guard record.ifa_flags & required == required, record.ifa_flags & excluded == 0,
                  let address = record.ifa_addr, address.pointee.sa_family == UInt8(AF_INET),
                  let mask = record.ifa_netmask, mask.pointee.sa_family == UInt8(AF_INET),
                  let interface = interfaces.first(where: { $0.name == String(cString: record.ifa_name) }) else { continue }
            let local = DesktopWakeOnLAN.LocalAddress(interfaceIndex: if_nametoindex(interface.name),
                                                      address: ipv4Value(address), netmask: ipv4Value(mask))
            if local.reaches(destination, prefixLength: prefixLength) { return local }
        }
        return nil
    }

    private static func ipv4Value(_ address: UnsafePointer<sockaddr>) -> UInt32 {
        address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
    }

    private static func sendUnicast(_ packet: Data, destination: UInt32, port: UInt16,
                                    local: DesktopWakeOnLAN.LocalAddress) throws -> Bool {
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        // TN3179 requires the multicast entitlement for UDP broadcast on iOS,
        // including directed broadcast. This build only supports unicast. Pin
        // its interface and source IP, and forbid routing through a gateway.
        var index = local.interfaceIndex
        var on: CInt = 1
        guard setsockopt(fd, IPPROTO_IP, IP_BOUND_IF, &index, socklen_t(MemoryLayout.size(ofValue: index))) == 0,
              setsockopt(fd, SOL_SOCKET, SO_DONTROUTE, &on, socklen_t(MemoryLayout.size(ofValue: on))) == 0 else { return false }
        let length = socklen_t(MemoryLayout<sockaddr_in>.size)
        var source = sockaddr_in(sin_len: UInt8(length), sin_family: UInt8(AF_INET), sin_port: 0,
                                 sin_addr: in_addr(s_addr: local.address.bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
        let bound = withUnsafePointer(to: &source) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, length) }
        }
        guard bound == 0 else { return false }
        var peer = source
        peer.sin_port = port.bigEndian
        peer.sin_addr.s_addr = destination.bigEndian
        var sent = false
        for _ in 0..<packetLimit {
            try Task.checkCancellation()
            let bytes = withUnsafePointer(to: &peer) { pointer in
                pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { address in
                    packet.withUnsafeBytes { sendto(fd, $0.baseAddress, $0.count, MSG_DONTWAIT, address, length) }
                }
            }
            guard bytes == packet.count else { break }
            sent = true
        }
        return sent
    }
}
