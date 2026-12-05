import CoreGraphics
import Testing
@testable import SeRemote

@Suite("Desktop view/control switch")
struct DesktopControlSwitchTests {
    private func model(
        device: Bool = true, host: Bool = true, accessibility: Bool = true,
        selected: Bool = true, foreground: Bool = true, visible: Bool = true,
        streaming: Bool = true, hostState: DesktopHostState? = nil, active: Bool = false
    ) -> DesktopControlSwitch.Model {
        DesktopControlSwitch.model(
            deviceAllowed: device, hostControlEnabled: host, accessibilityGranted: accessibility,
            selected: selected, foreground: foreground, visible: visible, streaming: streaming,
            hostState: hostState, active: active)
    }

    @Test func segmentsApplyTheirRequestedModeIncludingRepeatTaps() {
        var active = false
        for requested in [false, false, true, true, false, false] {
            let next = model(active: active).acceptedRequest(requested)
            #expect(next == requested)
            active = next ?? active
            #expect(model(active: active).isOn == requested)
        }
    }

    @Test func eachClosedGateDisallowsControlButAlwaysAcceptsRelease() {
        let blockers: [(DesktopControlSwitch.Model, DesktopControlSwitch.Blocker)] = [
            (model(device: false, active: true), .deviceDenied),
            (model(host: false, active: true), .hostDisabled),
            (model(accessibility: false, active: true), .accessibilityMissing),
            (model(selected: false, active: true), .notStreaming),
            (model(foreground: false, active: true), .notStreaming),
            (model(visible: false, active: true), .notStreaming),
            (model(streaming: false, active: true), .notStreaming),
        ]
        for (model, blocker) in blockers {
            #expect(model.blocker == blocker)
            #expect(!model.canEnable)
            #expect(!model.isOn)
            #expect(model.acceptedRequest(true) == nil)
            #expect(model.acceptedRequest(false) == false)
        }
    }

    @Test func hostBlockerWinsAndUnblockingDoesNotArmControl() {
        let states: [(DesktopHostState.Code, DesktopControlSwitch.Blocker)] = [
            (.locked, .hostLocked), (.sleeping, .hostSleeping), (.waking, .hostWaking),
        ]
        for (state, reason) in states {
            let blocked = model(accessibility: false, hostState: .init(revision: 1, state: state), active: true)
            #expect(blocked.blocker == reason)
            #expect(!blocked.isOn)
            #expect(blocked.acceptedRequest(true) == nil)
            let released = blocked.acceptedRequest(false)!
            let ready = model(hostState: .init(revision: 2, state: .ready), active: released)
            #expect(!ready.isOn)
            #expect(ready.acceptedRequest(true) == true)
        }
    }
}

@Suite("Desktop session metrics")
struct DesktopSessionMetricsTests {
    @Test func exactPhoneAllocationsCountTheCaptionAndPickerRowOnce() {
        // Representative shell proposals: subtract safe areas and the app tab
        // bar from screen height first, before the session's own chrome/toolbar.
        let phones: [(name: String, screen: CGSize, shellInsets: CGFloat, viewport: CGFloat, feed: CGFloat, pad: CGFloat, scroll: Bool)] = [
            ("iPhone Air", CGSize(width: 420, height: 912), 145, 647, 353, 168, false),
            ("iPhone 17", CGSize(width: 402, height: 874), 145, 609, 315, 168, false),
            ("iPhone SE", CGSize(width: 375, height: 667), 69, 478, 250, 120, true),
        ]
        #expect(DesktopSessionMetrics.trackpadLabelHeight == 44)
        #expect(DesktopSessionMetrics.portraitFixedHeight == 126)
        for phone in phones {
            let rows = DesktopSessionMetrics.allocate(
                available: phone.screen.height - phone.shellInsets - DesktopSessionMetrics.chromeHeight
                    - DesktopSessionMetrics.toolbarHeight, keyboardDocked: false)
            #expect(rows.viewportHeight == phone.viewport, "\(phone.name)")
            #expect(rows.feedSurfaceHeight == phone.feed, "\(phone.name)")
            #expect(rows.trackpadHeight == phone.pad, "\(phone.name)")
            #expect(rows.requiresScroll == phone.scroll, "\(phone.name)")
            let total = rows.feedSurfaceHeight + rows.trackpadHeight + DesktopSessionMetrics.portraitFixedHeight
            #expect(phone.scroll ? total > rows.viewportHeight : total == rows.viewportHeight)
        }
    }

    @Test func dockedAndLandscapeProposalsScrollWithoutLosingMinimumRows() {
        // Docked keyboard on iPhone Air: trackpad rows collapse, the feed takes the rest.
        let docked = DesktopSessionMetrics.allocate(available: 647 - 288, keyboardDocked: true)
        #expect(docked.viewportHeight == 359)
        #expect(docked.trackpadHeight == 0)
        #expect(docked.feedSurfaceHeight == 359 - DesktopSessionMetrics.dockedFixedHeight)
        #expect(!docked.requiresScroll)
        // Too short for even the docked feed: scroll instead of clipping.
        let cramped = DesktopSessionMetrics.allocate(available: 100, keyboardDocked: true)
        #expect(cramped.feedSurfaceHeight == DesktopSessionMetrics.minimumDockedFeedHeight)
        #expect(cramped.requiresScroll)
        #expect(DesktopSessionMetrics.allocate(available: 260, keyboardDocked: false).requiresScroll)
        #expect(DesktopSessionMetrics.allocate(available: 495.5, keyboardDocked: false).requiresScroll)
        #expect(!DesktopSessionMetrics.allocate(available: 496, keyboardDocked: false).requiresScroll)
    }

    @Test func invalidProposalsClampToZeroWithScrollableRows() {
        for height: CGFloat in [-100, 0, .infinity, -.infinity, .nan] {
            let rows = DesktopSessionMetrics.allocate(available: height, keyboardDocked: false)
            #expect(rows.viewportHeight == 0)
            #expect(rows.feedSurfaceHeight == 250)
            #expect(rows.trackpadHeight == 120)
            #expect(rows.requiresScroll)
        }
    }
}
