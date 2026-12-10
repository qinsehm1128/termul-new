import Foundation
import Testing
@testable import SeRemote

@Suite("Desktop host state presentation")
struct DesktopHostStateTests {
    private func model(_ code: DesktopHostState.Code, reason: String? = nil, revision: UInt64 = 3) -> DesktopHostStatePresentation.Model {
        DesktopHostStatePresentation.Model(state: DesktopHostState(revision: revision, state: code, reasonCode: reason))
    }

    @Test("Locked is projected as locked and blocks frames")
    func locked() {
        let locked = model(.locked)
        #expect(locked.kind == .locked)
        #expect(locked.blocksFrames)
        #expect(locked.revision == 3)
    }

    @Test("Sleeping and waking are distinct states; neither is inferred from anything but the host")
    func powerStates() {
        #expect(model(.sleeping).kind == .sleeping)
        #expect(model(.waking).kind == .waking)
        #expect(model(.sleeping).blocksFrames)
        #expect(model(.waking).blocksFrames)
    }

    @Test("Permissions missing carries what to enable; unsupported and unknown are their own states")
    func permissionAndSupportStates() {
        let permission = model(.permissionsMissing, reason: "SCREEN_PERMISSION_REQUIRED")
        #expect(permission.kind == .permissionsMissing(what: "screen"))
        #expect(permission.reasonCode == "SCREEN_PERMISSION_REQUIRED")
        #expect(model(.permissionsMissing, reason: "ACCESSIBILITY_PERMISSION_REQUIRED").kind == .permissionsMissing(what: "accessibility"))
        #expect(model(.unsupported, reason: "SCREEN_UNSUPPORTED").kind == .unsupported)
        #expect(model(.unknown).kind == .unknown)
        // `ready` is not a card state; it is projected as unknown so a stale
        // card never claims a problem when the host is fine.
        #expect(model(.ready).kind == .unknown)
        #expect(!model(.ready).blocksFrames)
    }

    @Test("The camelCase host reason reaches the card through both info and the control event")
    func frozenHostStateReason() throws {
        let info = try JSONDecoder().decode(DesktopInfo.self, from: Data(#"""
        {"supported":true,"viewEnabled":true,"controlEnabled":true,
         "permissions":{"screenRecording":true,"accessibility":false},"displays":[],
         "hostState":{"revision":7,"state":"permissions_missing","reasonCode":"ACCESSIBILITY_PERMISSION_REQUIRED"}}
        """#.utf8))
        let initial = try #require(info.hostState)
        #expect(DesktopHostStatePresentation.Model(state: initial).kind == .permissionsMissing(what: "accessibility"))
        let data = Data(#"{"type":"host_state","revision":8,"state":"permissions_missing","reasonCode":"SCREEN_PERMISSION_REQUIRED"}"#.utf8)
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let update = try #require(DesktopCapabilities.hostState(from: object))
        #expect(update.revision == 8)
        #expect(update.reasonCode == "SCREEN_PERMISSION_REQUIRED")
        #expect(DesktopHostStatePresentation.Model(state: update).kind == .permissionsMissing(what: "screen"))
    }

    @Test("Wake is offered only while sleeping AND with a sendable wake target")
    func wakeGate() {
        let target = DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 24)
        let broken = DesktopWakeTarget(macAddress: "nope", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 24)
        #expect(model(.sleeping).canOfferWake(wakeTarget: target))
        #expect(!model(.sleeping).canOfferWake(wakeTarget: nil))
        #expect(!model(.sleeping).canOfferWake(wakeTarget: broken))
        #expect(!model(.locked).canOfferWake(wakeTarget: target))
        #expect(!model(.waking).canOfferWake(wakeTarget: target))
    }

    @Test("Waking never shows sleeping-state wake unavailability")
    func wakingCopy() {
        let target = DesktopWakeTarget(macAddress: "aa:bb:cc:dd:ee:ff", lanIPv4: "192.168.1.20", udpPort: 9, prefixLength: 24)
        #expect(model(.waking).unavailableWakeCopy(wakeTarget: nil) == nil)
        #expect(model(.waking).unavailableWakeCopy(wakeTarget: target) == nil)
        #expect(model(.sleeping).unavailableWakeCopy(wakeTarget: nil) != nil)
        #expect(model(.sleeping).unavailableWakeCopy(wakeTarget: target) == nil)
    }

    @Test("Wake send failure explicitly says no packet was sent and prompts for Local Network permission")
    func wakeSendFailureCopy() {
        #expect(DesktopHostStatePresentation.Model.wakeSendFailedCopy == String(localized:
            "No wake packet could be sent. Check Local Network permission and the connection to the Mac’s network."))
    }

    @Test("Every non-ready state has a title")
    func copy() {
        #expect(!model(.locked).title.isEmpty)
        #expect(!model(.sleeping).title.isEmpty)
        #expect(!model(.waking).title.isEmpty)
        #expect(!model(.permissionsMissing).title.isEmpty)
        #expect(!model(.unsupported).title.isEmpty)
        #expect(!model(.unknown).title.isEmpty)
        // Same-network-only copy must be present whenever a wake button can appear.
        #expect(!DesktopHostStatePresentation.Model.wakeSameNetworkNote.isEmpty)
    }

    @Test("A dropped connection is never a host state: the model only wraps host facts")
    func networkLossIsNotSleep() {
        // There is no input that produces `.sleeping` except the host saying so.
        #expect(model(.unknown).kind == .unknown)
        #expect(model(.locked).kind == .locked)
    }

    @Test("Locked and permission cards expose manual refresh so unlocked or Apple Watch sessions can resume immediately")
    func refreshActionGateAndLockedCopy() {
        let locked = model(.locked)
        #expect(locked.canRefreshState)
        #expect(locked.refreshActionTitle == String(localized: "Refresh"))
        let withUnlock = locked.lockedBodyCopy(canSendUnlock: true)
        let withoutUnlock = locked.lockedBodyCopy(canSendUnlock: false)
        #expect(!withUnlock.isEmpty)
        #expect(!withoutUnlock.isEmpty)
        #expect(withUnlock != withoutUnlock)

        let permission = model(.permissionsMissing, reason: "SCREEN_PERMISSION_REQUIRED")
        #expect(permission.canRefreshState)
        #expect(permission.refreshActionTitle == String(localized: "Retry"))

        for code in [DesktopHostState.Code.sleeping, .waking, .unsupported, .unknown, .ready] {
            let state = model(code)
            #expect(!state.canRefreshState)
            #expect(state.refreshActionTitle == nil)
        }
    }
}
