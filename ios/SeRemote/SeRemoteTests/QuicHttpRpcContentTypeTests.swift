import Foundation
import Testing
@testable import SeRemote

@Suite("QUIC HTTP RPC content-type & origin binding")
struct QuicHttpRpcContentTypeTests {

    @Test func jsonMutationMethodsDefaultContentTypeWhenOmitted() {
        let jsonObject = Data("{\"id\":\"qt-1\"}".utf8)
        let jsonArrayWithLeadingWhitespace = Data(" \r\n\t [1, 2, 3]".utf8)

        for method in ["POST", "PUT", "PATCH", "post", "put", "patch"] {
            let objectHeaders = SeQuicTransport.normalizedRpcHeaders(
                method: method,
                headers: [:],
                body: jsonObject
            )
            #expect(objectHeaders["content-type"] == "application/json")

            let arrayHeaders = SeQuicTransport.normalizedRpcHeaders(
                method: method,
                headers: ["x-request-id": "abc"],
                body: jsonArrayWithLeadingWhitespace
            )
            #expect(arrayHeaders["content-type"] == "application/json")
            #expect(arrayHeaders["x-request-id"] == "abc")
        }
    }

    @Test func explicitContentTypeIsNeverOverwrittenRegardlessOfCase() {
        let jsonBody = Data("{\"looks\":\"json\"}".utf8)

        let titleCase = SeQuicTransport.normalizedRpcHeaders(
            method: "POST",
            headers: ["Content-Type": "multipart/form-data; boundary=xyz"],
            body: jsonBody
        )
        #expect(titleCase["Content-Type"] == "multipart/form-data; boundary=xyz")
        #expect(titleCase["content-type"] == nil)

        let lowerCase = SeQuicTransport.normalizedRpcHeaders(
            method: "PUT",
            headers: ["content-type": "image/png"],
            body: jsonBody
        )
        #expect(lowerCase["content-type"] == "image/png")

        let octetStream = SeQuicTransport.normalizedRpcHeaders(
            method: "PATCH",
            headers: ["CONTENT-TYPE": "application/octet-stream"],
            body: jsonBody
        )
        #expect(octetStream["CONTENT-TYPE"] == "application/octet-stream")
        #expect(octetStream["content-type"] == nil)
    }

    @Test func binaryAndNonJsonBodiesStayUntouched() {
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        let pngHeaders = SeQuicTransport.normalizedRpcHeaders(
            method: "POST",
            headers: [:],
            body: pngBytes
        )
        #expect(pngHeaders["content-type"] == nil)

        let plainTextHeaders = SeQuicTransport.normalizedRpcHeaders(
            method: "POST",
            headers: [:],
            body: Data("hello world".utf8)
        )
        #expect(plainTextHeaders["content-type"] == nil)
    }

    @Test func emptyBodyAndNonMutationMethodsStayUntouched() {
        let jsonBody = Data("{\"ok\":true}".utf8)

        #expect(SeQuicTransport.normalizedRpcHeaders(method: "POST", headers: [:], body: nil)["content-type"] == nil)
        #expect(SeQuicTransport.normalizedRpcHeaders(method: "POST", headers: [:], body: Data())["content-type"] == nil)
        #expect(SeQuicTransport.normalizedRpcHeaders(method: "POST", headers: [:], body: Data("  \r\n\t ".utf8))["content-type"] == nil)
        #expect(SeQuicTransport.normalizedRpcHeaders(method: "GET", headers: [:], body: nil)["content-type"] == nil)
        #expect(SeQuicTransport.normalizedRpcHeaders(method: "GET", headers: [:], body: jsonBody)["content-type"] == nil)
        #expect(SeQuicTransport.normalizedRpcHeaders(method: "DELETE", headers: [:], body: jsonBody)["content-type"] == nil)
    }

    @Test func bindOriginUpdatesAllCopiedHostHTTPInstances() {
        let initialOrigin = URL(string: "http://192.168.1.10:52953")!
        let switchedOrigin = URL(string: "https://tunnel.example.com")!
        let credentials = HostCredentials(accessURL: initialOrigin, bearer: "tok-123")

        let primary = HostHTTP(origin: initialOrigin, credentials: credentials)
        let storeCopyA = primary
        let storeCopyB = primary

        #expect(primary.origin == initialOrigin)
        #expect(storeCopyA.origin == initialOrigin)
        #expect(storeCopyB.origin == initialOrigin)

        primary.bindOrigin(switchedOrigin)

        #expect(primary.origin == switchedOrigin)
        #expect(storeCopyA.origin == switchedOrigin)
        #expect(storeCopyB.origin == switchedOrigin)
    }

    @Test func idempotentQuicAttemptTimeoutIsSixSeconds() {
        #expect(HostHTTP.idempotentQuicAttemptTimeout == .seconds(6))
        #expect(HostQuicBinding.consecutiveTimeoutProbeThreshold == 2)
    }

    @Test func twoConsecutiveQuicTimeoutsTriggerProbeAndSuccessResetsStreak() {
        let origin = URL(string: "https://relay.example.com:8443")!
        let binding = HostQuicBinding(origin: origin)
        var probeCount = 0

        // First timeout increments streak to 1 without triggering probe.
        let firstTriggered = binding.recordQuicRpcError(
            SeQuicTransport.TransportError.timeout("rpc")
        ) {
            probeCount += 1
        }
        #expect(!firstTriggered)
        #expect(probeCount == 0)
        #expect(binding.currentConsecutiveQuicTimeouts == 1)

        // Non-timeout transport errors do not advance the timeout streak.
        let nonTimeoutTriggered = binding.recordQuicRpcError(
            SeQuicTransport.TransportError.streamClosed
        ) {
            probeCount += 1
        }
        #expect(!nonTimeoutTriggered)
        #expect(probeCount == 0)
        #expect(binding.currentConsecutiveQuicTimeouts == 1)

        // A single successful QUIC RPC resets the streak back to 0.
        binding.recordQuicRpcSuccess()
        #expect(binding.currentConsecutiveQuicTimeouts == 0)

        // Timeout #1 after reset -> streak 1, no probe.
        #expect(!binding.recordQuicRpcError(SeQuicTransport.TransportError.timeout("rpc meta")) {
            probeCount += 1
        })
        #expect(probeCount == 0)
        #expect(binding.currentConsecutiveQuicTimeouts == 1)

        // Timeout #2 consecutively -> triggers probe and resets counter to 0.
        #expect(binding.recordQuicRpcError(SeQuicTransport.TransportError.timeout("rpc body")) {
            probeCount += 1
        })
        #expect(probeCount == 1)
        #expect(binding.currentConsecutiveQuicTimeouts == 0)

        // Next timeout starts a fresh streak (does not double-fire immediately).
        #expect(!binding.recordQuicRpcError(SeQuicTransport.TransportError.timeout("rpc")) {
            probeCount += 1
        })
        #expect(probeCount == 1)
        #expect(binding.currentConsecutiveQuicTimeouts == 1)

        // Rebinding to a new QUIC transport resets any leftover timeout count.
        let freshTransport = SeQuicTransport(
            descriptor: SeWireTransportDescriptor(quicPort: 8443, spkiSha256: String(repeating: "cd", count: 32)),
            origin: origin,
            credentials: HostCredentials(accessURL: origin, bearer: "tok-123")
        )
        binding.transport = freshTransport
        #expect(binding.currentConsecutiveQuicTimeouts == 0)
    }
}
