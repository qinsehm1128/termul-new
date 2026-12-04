import Foundation
import Network
import Testing
@testable import SeRemote

@Suite("Desktop Wake-on-LAN")
struct DesktopWakeOnLANTests {
    @Test("Magic packet is 6×0xFF then 16 repetitions of the MAC (102 bytes)")
    func magicPacketBytes() throws {
        let packet = try #require(DesktopWakeOnLAN.magicPacket(macAddress: "aa:bb:cc:dd:ee:ff"))
        #expect(packet.count == 102)
        #expect(Array(packet.prefix(6)) == [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF])
        let body = Array(packet.dropFirst(6))
        let mac: [UInt8] = [0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]
        for index in 0..<16 {
            #expect(Array(body[(index * 6)..<((index + 1) * 6)]) == mac)
        }
    }

    @Test("MAC parsing accepts colon, dash and bare hex; rejects malformed input")
    func macParsing() {
        #expect(DesktopWakeOnLAN.macOctets("aa:bb:cc:dd:ee:ff") == [0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF])
        #expect(DesktopWakeOnLAN.macOctets("AA-BB-CC-DD-EE-FF") == [0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF])
        #expect(DesktopWakeOnLAN.macOctets("aabbccddeeff") == [0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF])
        #expect(DesktopWakeOnLAN.magicPacket(macAddress: "aa:bb:cc:dd:ee") == nil)
        #expect(DesktopWakeOnLAN.magicPacket(macAddress: "aa:bb:cc:dd:ee:gg") == nil)
        #expect(DesktopWakeOnLAN.magicPacket(macAddress: "") == nil)
    }

    @Test("IPv4 and prefix describe a usable unicast host, not a subnet or broadcast")
    func ipv4() {
        #expect(DesktopWakeOnLAN.hostIPv4("192.168.1.20", prefixLength: 24) == 0xC0A80114)
        #expect(DesktopWakeOnLAN.hostIPv4("256.1.1.1", prefixLength: 24) == nil)
        #expect(DesktopWakeOnLAN.hostIPv4("1.2.3", prefixLength: 24) == nil)
        #expect(DesktopWakeOnLAN.hostIPv4("192.168.1.20", prefixLength: 0) == nil)
        #expect(DesktopWakeOnLAN.hostIPv4("192.168.1.20", prefixLength: 32) == nil)
        #expect(DesktopWakeOnLAN.hostIPv4("192.168.1.0", prefixLength: 24) == nil)
        #expect(DesktopWakeOnLAN.hostIPv4("192.168.1.255", prefixLength: 24) == nil)
        #expect(DesktopWakeOnLAN.hostIPv4("127.0.0.1", prefixLength: 24) == nil)
        #expect(DesktopWakeOnLAN.hostIPv4("224.0.0.1", prefixLength: 24) == nil)
    }

    @Test("Only satisfied IPv4 paths in use on Wi-Fi/Ethernet pass, never cellular or tunnel paths")
    func pathGate() {
        #expect(DesktopWakeOnLAN.permitsPath(status: .satisfied, supportsIPv4: true, usedTypes: [.wifi]))
        #expect(DesktopWakeOnLAN.permitsPath(status: .satisfied, supportsIPv4: true, usedTypes: [.wiredEthernet]))
        #expect(!DesktopWakeOnLAN.permitsPath(status: .unsatisfied, supportsIPv4: true, usedTypes: [.wifi]))
        #expect(!DesktopWakeOnLAN.permitsPath(status: .requiresConnection, supportsIPv4: true, usedTypes: [.wifi]))
        #expect(!DesktopWakeOnLAN.permitsPath(status: .satisfied, supportsIPv4: false, usedTypes: [.wifi]))
        #expect(!DesktopWakeOnLAN.permitsPath(status: .satisfied, supportsIPv4: true, usedTypes: []))
        #expect(!DesktopWakeOnLAN.permitsPath(status: .satisfied, supportsIPv4: true, usedTypes: [.cellular]))
        #expect(!DesktopWakeOnLAN.permitsPath(status: .satisfied, supportsIPv4: true, usedTypes: [.other, .wifi]))
        #expect(!DesktopWakeOnLAN.permitsPath(status: .satisfied, supportsIPv4: true, usedTypes: [.loopback]))
    }

    @Test("The destination must be on-link under both masks, on a real bindable interface")
    func sameSubnet() {
        let phone = DesktopWakeOnLAN.LocalAddress(interfaceIndex: 4, address: 0xC0A80123, netmask: 0xFFFFFF00)
        #expect(phone.reaches(0xC0A80114, prefixLength: 24))
        #expect(!phone.reaches(0xC0A80214, prefixLength: 16)) // Router would be required despite host's broader mask.
        #expect(!phone.reaches(0xC0A80114, prefixLength: 28)) // Host's network is narrower.
        #expect(!phone.reaches(0xC0A801FF, prefixLength: 16)) // Broadcast as seen by phone.
        #expect(!phone.reaches(phone.address, prefixLength: 24))
        let missingIndex = DesktopWakeOnLAN.LocalAddress(interfaceIndex: 0, address: phone.address, netmask: phone.netmask)
        #expect(!missingIndex.reaches(0xC0A80114, prefixLength: 24))
    }

    @Test("A missing on-link interface sends nothing; an eligible send receives that exact interface and source")
    func sendGate() async throws {
        let target = DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 24)
        await #expect(throws: DesktopWakeOnLAN.Failure.notSameNetwork) {
            try await DesktopWakeOnLANSender.send(target: target, resolveLocal: { _, _ in nil }, transmit: { _, _, _, _ in
                Issue.record("UDP must not run when no interface passed the gate")
                return true
            })
        }
        let expected = DesktopWakeOnLAN.LocalAddress(interfaceIndex: 4, address: 0xC0A80123, netmask: 0xFFFFFF00)
        try await DesktopWakeOnLANSender.send(target: target, resolveLocal: { ip, prefix in
            #expect(expected.reaches(ip, prefixLength: prefix))
            return expected
        }, transmit: { packet, destination, port, local in
            #expect(packet.count == 102)
            #expect(destination == 0xC0A80114)
            #expect(port == 9)
            #expect(local == expected)
            return true
        })
    }

    @Test("A denied local unicast send fails instead of starting wake observation")
    func deniedSend() async {
        let target = DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 24)
        let local = DesktopWakeOnLAN.LocalAddress(interfaceIndex: 4, address: 0xC0A80123, netmask: 0xFFFFFF00)
        await #expect(throws: DesktopWakeOnLAN.Failure.sendFailed) {
            try await DesktopWakeOnLANSender.send(target: target, resolveLocal: { _, _ in local },
                                                  transmit: { _, _, _, _ in false })
        }
    }

    @Test("The host's camelCase wake target is usable through DesktopInfo")
    func frozenWakeTarget() throws {
        let info = try JSONDecoder().decode(DesktopInfo.self, from: Data(#"""
        {"supported":true,"viewEnabled":true,"controlEnabled":false,
         "permissions":{"screenRecording":true,"accessibility":false},"displays":[],
         "wakeTarget":{"macAddress":"aa:bb:cc:dd:ee:ff","lanIPv4":"192.168.1.20","prefixLength":24,"udpPort":9}}
        """#.utf8))
        let target = try #require(info.wakeTarget)
        #expect(target == DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 24))
        #expect(target.isSendable)
    }

    @Test("A wake target is sendable only with a valid MAC, LAN IPv4, prefix and UDP port")
    func sendableTarget() {
        #expect(DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 24).isSendable)
        #expect(!DesktopWakeTarget(macAddress: nil, lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 24).isSendable)
        #expect(!DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: nil, udpPort: 9, prefixLength: 24).isSendable)
        #expect(!DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: nil).isSendable)
        #expect(!DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 40).isSendable)
        for port in [-1, 0, 65_536] {
            #expect(!DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: port, prefixLength: 24).isSendable)
        }
    }

    @Test("An already-connected wake baseline needs a newer awake host revision; only offline can confirm by reconnecting")
    func observationTransition() {
        func sample(epoch: Int = 4, connected: Bool = true,
                    state: DesktopHostState.Code? = nil, revision: UInt64 = 8) -> DesktopWakeOnLAN.Observation {
            .init(workspaceEpoch: epoch, workspaceConnected: connected,
                  hostState: state.map { DesktopHostState(revision: revision, state: $0) })
        }
        let baseline = sample(state: .sleeping)
        #expect(!sample().confirmsWake(since: baseline))
        #expect(!sample(state: .ready, revision: 8).confirmsWake(since: baseline))
        #expect(!sample(epoch: 5, state: .waking, revision: 9).confirmsWake(since: baseline))
        #expect(!sample(epoch: 5, connected: false).confirmsWake(since: baseline))
        #expect(!sample(epoch: 5).confirmsWake(since: baseline))
        #expect(!sample(epoch: 5, state: .ready, revision: 8).confirmsWake(since: baseline))
        #expect(sample(state: .locked, revision: 9).confirmsWake(since: baseline))
        let offline = sample(connected: false, state: .sleeping)
        #expect(!sample().confirmsWake(since: offline))
        #expect(!sample(epoch: 5, state: .waking, revision: 9).confirmsWake(since: offline))
        #expect(sample(epoch: 5).confirmsWake(since: offline))
    }

    @Test("Observation times out without a transition and stops an in-flight observation on cancellation")
    @MainActor func observationLifetime() async {
        let baseline = DesktopWakeOnLAN.Observation(workspaceEpoch: 4, workspaceConnected: true, hostState: nil)
        await #expect(throws: DesktopWakeOnLAN.Failure.noReconnect) {
            try await DesktopWakeOnLANSender.observeWake(since: baseline, window: .zero) { baseline }
        }
        let (started, firstSample) = AsyncStream<Void>.makeStream()
        var sampleCount = 0
        let task = Task { @MainActor in
            try await DesktopWakeOnLANSender.observeWake(since: baseline) {
                sampleCount += 1
                firstSample.yield()
                return baseline
            }
        }
        var iterator = started.makeAsyncIterator()
        await iterator.next()
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(sampleCount == 1)
    }

    @Test("Every pre-send wake refusal is WAKE_NOT_AVAILABLE; only an unconfirmed real send is a timeout")
    func failureCodes() {
        #expect(DesktopWakeOnLAN.Failure.notSameNetwork.code == "WAKE_NOT_AVAILABLE")
        #expect(DesktopWakeOnLAN.Failure.noTarget.code == "WAKE_NOT_AVAILABLE")
        #expect(DesktopWakeOnLAN.Failure.sendFailed.code == "WAKE_NOT_AVAILABLE")
        #expect(DesktopWakeOnLAN.Failure.noReconnect.code == "WAKE_TIMEOUT")
        #expect(DesktopWakeOnLAN.Failure.noReconnect.code != DesktopWakeOnLAN.Failure.sendFailed.code)
    }

    @Test("Per-tap packet cap and observation window are the frozen values")
    func frozenLimits() {
        #expect(DesktopWakeOnLANSender.packetLimit == 3)
        #expect(DesktopWakeOnLANSender.observationWindow == .seconds(30))
    }
}
