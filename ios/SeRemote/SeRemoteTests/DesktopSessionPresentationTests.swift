import CoreGraphics
import Foundation
import Testing
@testable import SeRemote

/// T4 session toolbar: fixed order, pure fold rules, every action reachable.
@Suite("Desktop session toolbar")
struct DesktopSessionPresentationTests {
    private func available(_ item: DesktopSessionToolbar.Item) -> Bool { item != .dictation }

    @Test func orderMatchesPrototype() {
        #expect(DesktopSessionToolbar.Item.order == [
            .sleep, .spotlight, .allWindows, .systemKeys, .screenshot,
            .dictation, .keyboard, .display, .more,
        ])
        #expect(DesktopSessionToolbar.Item.allCases == DesktopSessionToolbar.Item.order)
    }

    @Test func wideToolbarShowsEverythingInline() {
        let layout = DesktopSessionToolbar.layout(width: 2_000, available: { _ in true })
        #expect(layout.folded.isEmpty)
        #expect(layout.visible == DesktopSessionToolbar.Item.order)
    }

    @Test func narrowPhoneFoldsDisplayThenDictationAndKeepsTheRestInline() {
        // 390 pt wide: 12 pt padding each side, 48 pt per item + 2 pt gap → capacity 7.
        #expect(DesktopSessionToolbar.capacity(width: 390) == 7)
        let layout = DesktopSessionToolbar.layout(width: 390, available: { _ in true })
        #expect(layout.folded == [.display, .dictation])
        #expect(layout.visible == [.sleep, .spotlight, .allWindows, .systemKeys, .screenshot, .keyboard, .more])
        // Screenshot and More are never folded.
        #expect(layout.visible.contains(.screenshot))
        #expect(layout.visible.contains(.more))
        #expect(!layout.folded.contains(.screenshot))
        #expect(!layout.folded.contains(.more))
    }

    @Test func tightWidthFoldsInPriorityOrderUntilItFits() {
        // 200 pt: capacity 3. Fold all five by priority, then keyboard (last
        // resort) so system keys, screenshot and more remain reachable inline.
        #expect(DesktopSessionToolbar.capacity(width: 200) == 3)
        let layout = DesktopSessionToolbar.layout(width: 200, available: { _ in true })
        #expect(layout.folded == [.display, .dictation, .spotlight, .allWindows, .sleep, .keyboard])
        #expect(layout.visible == [.systemKeys, .screenshot, .more])
        #expect(layout.visible.count <= DesktopSessionToolbar.capacity(width: 200))
        // Everything not inline is still reachable in More.
        let more = DesktopSessionToolbar.moreItems(for: layout, available: { _ in true })
        #expect(Set(more).isSuperset(of: Set(layout.folded)))
        #expect(!more.contains(.more))
    }

    @Test func neverFoldsBelowTheMinimumEvenOnAbsurdWidths() {
        for width in [CGFloat(0), 10, 100] {
            let layout = DesktopSessionToolbar.layout(width: width, available: { _ in true })
            #expect(!layout.visible.isEmpty, "width \(width)")
            #expect(layout.visible.contains(.screenshot), "width \(width)")
            #expect(layout.visible.contains(.more), "width \(width)")
        }
    }

    @Test func foldOrderIsDisplayThenDictationThenSpotlightThenAllWindowsThenSleep() {
        #expect(DesktopSessionToolbar.Item.foldOrder == [.display, .dictation, .spotlight, .allWindows, .sleep])
    }

    @Test func keyboardOnlyFoldsWhenNothingElseRemains() {
        // 320 pt: capacity 5 → display, dictation, spotlight, allWindows fold.
        let layout = DesktopSessionToolbar.layout(width: 320, available: { _ in true })
        #expect(layout.folded == [.display, .dictation, .spotlight, .allWindows])
        #expect(!layout.folded.contains(.keyboard))
        #expect(layout.visible == [.sleep, .systemKeys, .screenshot, .keyboard, .more])
    }

    @Test func screenshotIsTheOnlyAccentAndStaysVisibleAtEveryWidth() {
        for width in [CGFloat(120), 200, 320, 390, 700, 1_200] {
            let layout = DesktopSessionToolbar.layout(width: width, available: { _ in true })
            #expect(layout.visible.contains(.screenshot), "width \(width)")
            #expect(!layout.folded.contains(.screenshot), "width \(width)")
        }
    }

    @Test func un_negotiatedActionsLeaveTheBarButStayListedDisabled() {
        let layout = DesktopSessionToolbar.layout(width: 390, available: available)
        #expect(!layout.visible.contains(.dictation))
        let more = DesktopSessionToolbar.moreItems(for: layout, available: available)
        #expect(more.contains(.dictation))
    }

    @Test func moreSheetMirrorsToolbarOrder() {
        let layout = DesktopSessionToolbar.layout(width: 390, available: available)
        let more = DesktopSessionToolbar.moreItems(for: layout, available: available)
        let ranks = more.map { DesktopSessionToolbar.Item.order.firstIndex(of: $0)! }
        #expect(ranks == ranks.sorted())
    }

    @Test func captionNeverFabricatesNumbers() {
        #expect(DesktopSessionCaption.text(.init()) == "— · — · — · —")
        let text = DesktopSessionCaption.text(.init(path: "LAN", rttMs: 12, width: 1470, height: 956, quality: "均衡"))
        #expect(text == "LAN · 12 ms · 1470×956 · 均衡")
    }

    @Test func captionUsesTheMeasuredPathAndFallsBackToTransportRtt() {
        let sample = DesktopCapabilities.PathStats(kind: .lan, observedAtMs: 1_000, rttUs: 8_000, sampleSource: "quic")
        #expect(DesktopSessionCaption.pathLabel(for: sample, nowMs: 5_000) == String(localized: "LAN"))
        #expect(DesktopSessionCaption.rttMs(pathSample: sample, transportRttMs: 40) == 8)
        #expect(DesktopSessionCaption.rttMs(pathSample: nil, transportRttMs: 40) == 40)
        #expect(DesktopSessionCaption.rttMs(pathSample: nil, transportRttMs: nil) == nil)
    }

    @Test func captionDropsAStalePathSample() {
        let sample = DesktopCapabilities.PathStats(kind: .relay, observedAtMs: 1_000, rttUs: nil, sampleSource: nil)
        #expect(DesktopSessionCaption.pathLabel(for: sample, nowMs: 5_000) == String(localized: "Relay"))
        #expect(DesktopSessionCaption.pathLabel(for: sample, nowMs: 20_000) == nil)
        #expect(DesktopSessionCaption.pathLabel(for: nil, nowMs: 20_000) == nil)
    }

    @Test func captionMapsOnlyTheHostsPathKinds() throws {
        for (wire, label): (String, String?) in [
            ("lan", String(localized: "LAN")), ("tailnet", String(localized: "Tailnet")),
            ("p2p", String(localized: "P2P")), ("relay", String(localized: "Relay")),
            ("unknown", nil), ("direct", nil), ("quic", nil),
        ] {
            let sample = try #require(DesktopCapabilities.pathStats(from: ["type": "path_stats", "kind": wire, "path": "untrusted text"]))
            #expect(DesktopSessionCaption.pathLabel(for: sample, nowMs: nil) == label)
        }
    }

    @Test func modifierLatchTogglesPerKeyAndNeverEmitsABareModifier() {
        var latch = DesktopModifierLatch()
        #expect(latch.isEmpty)
        let metaOn = latch.toggle(.meta)
        #expect(metaOn)
        #expect(latch.isActive(.meta))
        #expect(latch.modifiers == DesktopModifiers(shift: false, control: false, alt: false, meta: true))
        let metaOff = latch.toggle(.meta)
        #expect(!metaOff)
        #expect(latch.isEmpty)
        latch.toggle(.shift)
        latch.toggle(.alt)
        latch.clear()
        #expect(latch.isEmpty)
    }

    @Test func pairedKeysAreAlwaysDownUpWithLatchedModifiersAndNeverReturn() {
        let modifiers = DesktopModifiers(shift: true, control: false, alt: false, meta: true)
        for key in DesktopPairedKey.Key.allCases {
            let messages = DesktopPairedKey.messages(for: key, modifiers: modifiers)
            #expect(messages.count == 2)
            guard case let .key(code, down, mods) = messages[0], case let .key(codeUp, downUp, modsUp) = messages[1] else {
                Issue.record("expected key events for \(key)")
                continue
            }
            #expect(code == key.rawValue)
            #expect(down)
            #expect(codeUp == code)
            #expect(!downUp)
            #expect(mods == modifiers)
            #expect(modsUp == modifiers)
        }
        #expect(!DesktopPairedKey.Key.allCases.map(\.rawValue).contains("Enter"))
    }
}
