import Foundation
import Testing
@testable import SeRemote

@Suite("iPhone Duo & collapsible inspector layout")
struct DuoAndInspectorLayoutTests {
    // MARK: - Collapsible inspector default policy across iPhone Duo / iPad / iPhone

    @Test("Wide iPad landscape opens inspector by default; iPad portrait and iPhone Duo start collapsed")
    func defaultInspectorOpenPolicy() {
        // iPad Pro 11" & 13" landscape, iPad mini landscape: roomy landscape defaults open.
        #expect(ShellPresentation.defaultInspectorOpen(width: 1194, height: 834, isRegular: true))
        #expect(ShellPresentation.defaultInspectorOpen(width: 1366, height: 1024, isRegular: true))
        #expect(ShellPresentation.defaultInspectorOpen(width: 1133, height: 744, isRegular: true))

        // iPad portrait: starts collapsed so the terminal canvas keeps room.
        #expect(!ShellPresentation.defaultInspectorOpen(width: 834, height: 1194, isRegular: true))
        #expect(!ShellPresentation.defaultInspectorOpen(width: 744, height: 1133, isRegular: true))
        #expect(!ShellPresentation.defaultInspectorOpen(width: 1024, height: 1366, isRegular: true))

        // iPhone Duo inner screen (regular x regular): both orientations start collapsed
        // so the terminal is never crushed by rail + inspector.
        #expect(!ShellPresentation.defaultInspectorOpen(width: 669, height: 951, isRegular: true))
        #expect(!ShellPresentation.defaultInspectorOpen(width: 951, height: 669, isRegular: true))

        // iPhone Duo outer screen & standard iPhone (compact): never auto-open inline inspector.
        #expect(!ShellPresentation.defaultInspectorOpen(width: 466, height: 678, isRegular: false))
        #expect(!ShellPresentation.defaultInspectorOpen(width: 678, height: 466, isRegular: false))
        #expect(!ShellPresentation.defaultInspectorOpen(width: 393, height: 852, isRegular: false))
    }

    @Test("Inline inspector is available on regular widths at or above the sidebar breakpoint")
    func usesInlineInspectorPolicy() {
        // iPhone Duo inner screen (portrait & landscape) & iPad.
        #expect(ShellPresentation.usesInlineInspector(isRegular: true, width: 669))
        #expect(ShellPresentation.usesInlineInspector(isRegular: true, width: 951))
        #expect(ShellPresentation.usesInlineInspector(isRegular: true, width: 834))
        #expect(ShellPresentation.usesInlineInspector(isRegular: true, width: 1194))

        // iPhone Duo outer screen, 50/50 split narrow width, standard iPhone.
        #expect(!ShellPresentation.usesInlineInspector(isRegular: false, width: 466))
        #expect(!ShellPresentation.usesInlineInspector(isRegular: false, width: 678))
        #expect(!ShellPresentation.usesInlineInspector(isRegular: true, width: 475))
    }

    @Test("Inspector toggle state machine opens, switches segments, and collapses cleanly")
    func inspectorToggleStateMachine() {
        // Closed -> requesting files opens files.
        let openedFiles = ShellPresentation.nextInspectorState(
            isOpen: false,
            current: .files,
            requested: .files
        )
        #expect(openedFiles.isOpen == true)
        #expect(openedFiles.segment == .files)

        // Open on files -> requesting files collapses the inspector.
        let collapsedFiles = ShellPresentation.nextInspectorState(
            isOpen: true,
            current: .files,
            requested: .files
        )
        #expect(collapsedFiles.isOpen == false)
        #expect(collapsedFiles.segment == .files)

        // Open on agent -> requesting files stays open and switches to files.
        let switchedToFiles = ShellPresentation.nextInspectorState(
            isOpen: true,
            current: .agent,
            requested: .files
        )
        #expect(switchedToFiles.isOpen == true)
        #expect(switchedToFiles.segment == .files)

        // Open on files -> requesting agent stays open and switches to agent.
        let switchedToAgent = ShellPresentation.nextInspectorState(
            isOpen: true,
            current: .files,
            requested: .agent
        )
        #expect(switchedToAgent.isOpen == true)
        #expect(switchedToAgent.segment == .agent)

        // Closed -> requesting agent opens directly on agent.
        let openedAgent = ShellPresentation.nextInspectorState(
            isOpen: false,
            current: .files,
            requested: .agent
        )
        #expect(openedAgent.isOpen == true)
        #expect(openedAgent.segment == .agent)
    }

    @Test("Inspector width budget stays within SeLayout bounds and protects terminal canvas room")
    func inspectorWidthBudget() {
        #expect(ShellPresentation.inspectorMinWidth == SeLayout.sidebarWidth.lowerBound)
        #expect(ShellPresentation.inspectorIdealWidth == SeLayout.sidebarWidth.upperBound)
        #expect(ShellPresentation.inspectorAutoOpenMinimumWidth == Double(SeLayout.inspectorMinimumWidth))

        let wide = ShellPresentation.inspectorColumnWidth(availableWidth: 1194, railWidth: 250)
        #expect(wide == ShellPresentation.inspectorIdealWidth)

        let tight = ShellPresentation.inspectorColumnWidth(availableWidth: 744, railWidth: 76)
        #expect(tight >= ShellPresentation.inspectorMinWidth)
        #expect(tight <= ShellPresentation.inspectorIdealWidth)
    }

    // MARK: - iPhone Duo HIG layout rules

    @Test("Tool card grids always use even column counts to avoid straddling the fold crease")
    func evenGridColumns() {
        for (width, regular) in [
            (393.0, false),
            (466.0, false),
            (678.0, false),
            (669.0, true),
            (951.0, true),
            (1024.0, true),
            (1194.0, true),
            (1366.0, true),
        ] {
            let count = ShellPresentation.evenGridColumnCount(width: width, isRegular: regular)
            #expect(count > 0 && count.isMultiple(of: 2), "width=\(width) regular=\(regular) -> \(count)")
        }
        #expect(ShellPresentation.evenGridColumnCount(width: 669, isRegular: true) == 2)
        #expect(ShellPresentation.evenGridColumnCount(width: 951, isRegular: true) == 2)
        #expect(ShellPresentation.evenGridColumnCount(width: 1194, isRegular: true) == 4)
    }

    @Test("Desktop interaction default follows horizontal size class instead of device idiom")
    func desktopInteractionFollowsSizeClass() {
        #expect(ShellPresentation.defaultDesktopInteractionMode(isRegular: true) == .direct)
        #expect(ShellPresentation.defaultDesktopInteractionMode(isRegular: false) == .trackpad)
    }

    @Test("Orientation change preserves explicit user collapse and auto-folds forced opens on narrow postures")
    func inspectorOrientationChangePolicy() {
        // Explicit user collapse stays collapsed even when rotating to wide landscape.
        #expect(
            ShellPresentation.inspectorOverrideAfterOrientationChange(
                currentOverride: false,
                newDefaultOpen: true
            ) == false
        )
        #expect(
            ShellPresentation.inspectorOverrideAfterOrientationChange(
                currentOverride: false,
                newDefaultOpen: false
            ) == false
        )
        // Explicit user open clears when rotating into a narrower posture so the canvas isn't crushed.
        #expect(
            ShellPresentation.inspectorOverrideAfterOrientationChange(
                currentOverride: true,
                newDefaultOpen: false
            ) == nil
        )
        // Explicit user open stays open on roomy landscape.
        #expect(
            ShellPresentation.inspectorOverrideAfterOrientationChange(
                currentOverride: true,
                newDefaultOpen: true
            ) == true
        )
        // No override keeps following default.
        #expect(
            ShellPresentation.inspectorOverrideAfterOrientationChange(
                currentOverride: nil,
                newDefaultOpen: true
            ) == nil
        )
    }

    @Test("Hub drawer button remains reachable on iPhone and all iPhone Duo postures while deferring to native sidebar on wide iPad")
    func hubDrawerToolbarButtonPolicy() {
        // Compact iPhone & iPhone Duo outer screen
        #expect(ShellPresentation.showsDrawerToolbarButton(usesSidebar: false, verticalBarEdge: nil, width: 393))
        #expect(ShellPresentation.showsDrawerToolbarButton(usesSidebar: false, verticalBarEdge: .trailing, width: 466))
        #expect(ShellPresentation.showsDrawerToolbarButton(usesSidebar: false, verticalBarEdge: .trailing, width: 678))

        // iPhone Duo inner portrait (669) & inner landscape (951) — TabView uses .tabBar without native sidebar toggle
        #expect(ShellPresentation.showsDrawerToolbarButton(usesSidebar: true, verticalBarEdge: nil, width: 669))
        #expect(ShellPresentation.showsDrawerToolbarButton(usesSidebar: true, verticalBarEdge: .trailing, width: 951))

        // Wide iPad landscape (1194, horizontal bar) — uses native iPadOS .sidebarAdaptable toggle
        #expect(!ShellPresentation.showsDrawerToolbarButton(usesSidebar: true, verticalBarEdge: nil, width: 1194))
    }

    @Test("Workbench leading rail defaults hidden on iPhone Duo inner portrait and visible on iPad / Duo inner landscape")
    func workbenchRailDefaultVisibility() {
        // iPad portrait & landscape + iPhone Duo inner landscape (951pt) show rail by default.
        #expect(ShellPresentation.defaultWorkbenchRailVisible(width: 744, isRegular: true))
        #expect(ShellPresentation.defaultWorkbenchRailVisible(width: 834, isRegular: true))
        #expect(ShellPresentation.defaultWorkbenchRailVisible(width: 951, isRegular: true))
        #expect(ShellPresentation.defaultWorkbenchRailVisible(width: 1194, isRegular: true))

        // iPhone Duo inner portrait (669pt) starts full-width so the terminal keeps all 669pt.
        #expect(!ShellPresentation.defaultWorkbenchRailVisible(width: 669, isRegular: true))

        // Compact screens never show the workbench rail.
        #expect(!ShellPresentation.defaultWorkbenchRailVisible(width: 466, isRegular: false))
        #expect(!ShellPresentation.defaultWorkbenchRailVisible(width: 393, isRegular: false))
    }

    @Test("Velvet Plum & Velvet Dawn palettes expose 16-color ANSI tables aligned with desktop")
    func velvetPlumAnsiPalettes() {
        let night = SePalette.terminalAnsiHexes(for: .night)
        let day = SePalette.terminalAnsiHexes(for: .day)
        #expect(night.count == 16)
        #expect(day.count == 16)
        // Velvet Plum ANSI anchors: rose red, pine jade green, gold yellow, iris magenta, foam cyan.
        #expect(night[1] == 0xEB6F92)
        #expect(night[2] == 0x8BC9B8)
        #expect(night[3] == 0xF6C177)
        #expect(night[5] == 0xC4A7E7)
        #expect(night[6] == 0x9CCFD8)
        // Velvet Dawn ANSI anchors.
        #expect(day[1] == 0xB84266)
        #expect(day[2] == 0x2D8377)
        #expect(day[5] == 0x7D54B5)
    }

    @Test("Fold crease policy lifts floating controls clear of active tabletop or book creases")
    func foldCreaseAvoidancePolicy() {
        // Flat unfolded (no active division regions) -> standard 14pt gutter.
        #expect(DuoFoldCreasePolicy.bottomClearance(containerHeight: 669, divisionFrames: []) == 14)
        #expect(DuoFoldCreasePolicy.trailingClearance(containerWidth: 951, divisionFrames: []) == 14)

        // Active horizontal crease near bottom -> lifts bottom clearance above crease.
        let lowHorizontalCrease = CGRect(x: 0, y: 600, width: 669, height: 18)
        let liftedBottom = DuoFoldCreasePolicy.bottomClearance(
            containerHeight: 669,
            divisionFrames: [lowHorizontalCrease]
        )
        #expect(liftedBottom >= 79)

        // Centered horizontal crease (far from bottom) -> keeps standard 14pt gutter.
        let midHorizontalCrease = CGRect(x: 0, y: 325, width: 951, height: 18)
        #expect(
            DuoFoldCreasePolicy.bottomClearance(
                containerHeight: 669,
                divisionFrames: [midHorizontalCrease]
            ) == 14
        )

        // Split View vertical bar edge (leading vs trailing) resolves cluster alignment cleanly.
        #expect(
            DuoFoldCreasePolicy.clusterAlignment(
                verticalBarEdge: .leading,
                divisionFrames: [],
                containerSize: CGSize(width: 475, height: 669)
            ) == .bottomTrailing
        )
    }

    @Test("Every navigation destination exposes a non-empty SF Symbol for native TabView and Duo vertical bar")
    func destinationSystemImages() {
        for destination in SidebarDestination.allCases {
            #expect(!destination.systemImage.isEmpty, "\(destination.rawValue)")
        }
        #expect(Set(SidebarDestination.allCases.map(\.systemImage)).count == SidebarDestination.allCases.count)
        #expect(SidebarDestination.tools.systemImage != "folder")
        #expect(SidebarDestination.remoteControl.systemImage == "desktopcomputer")
    }

    @Test("Keyboard-immune shell size prevents software keyboard from flipping portrait rail collapse")
    func keyboardImmuneShellSizePreventsSidebarReopen() {
        // iPad mini portrait (744x1133) with software keyboard shrinking viewport to 744x710.
        let iPadFull = CGSize(width: 744, height: 1133)
        let iPadKeyboardShrunk = CGSize(width: 744, height: 710)
        let resolvedPad = ShellPresentation.effectiveShellSize(
            viewport: iPadKeyboardShrunk,
            keyboardImmune: iPadFull
        )
        #expect(resolvedPad == iPadFull)
        #expect(ShellPresentation.defaultRailCollapsed(width: resolvedPad.width, height: resolvedPad.height))

        // iPhone Duo inner portrait (669x951) with keyboard shrinking viewport to 669x610.
        let duoFull = CGSize(width: 669, height: 951)
        let duoKeyboardShrunk = CGSize(width: 669, height: 610)
        let resolvedDuo = ShellPresentation.effectiveShellSize(
            viewport: duoKeyboardShrunk,
            keyboardImmune: duoFull
        )
        #expect(resolvedDuo == duoFull)
        #expect(ShellPresentation.defaultRailCollapsed(width: resolvedDuo.width, height: resolvedDuo.height))

        // First layout pass before background geometry reports falls back to viewport.
        #expect(
            ShellPresentation.effectiveShellSize(viewport: iPadFull, keyboardImmune: .zero) == iPadFull
        )
    }

    @Test("Orientation change preserves explicit user rail collapse and rail hide")
    func railOrientationChangePreservesUserCollapseAndHide() {
        // Explicitly hidden rail stays hidden even when rotating into roomy landscape.
        #expect(
            ShellPresentation.railVisibilityAfterOrientationChange(
                currentOverride: false,
                newDefaultVisible: true
            ) == false
        )
        // Explicitly shown rail clears when rotating into narrow Duo portrait that defaults hidden.
        #expect(
            ShellPresentation.railVisibilityAfterOrientationChange(
                currentOverride: true,
                newDefaultVisible: false
            ) == nil
        )
        // Explicitly collapsed rail stays collapsed even when rotating to landscape.
        #expect(
            ShellPresentation.railCollapsedAfterOrientationChange(
                currentOverride: true,
                newDefaultCollapsed: false
            ) == true
        )
        // Explicitly expanded rail clears when rotating into portrait that defaults collapsed.
        #expect(
            ShellPresentation.railCollapsedAfterOrientationChange(
                currentOverride: false,
                newDefaultCollapsed: true
            ) == nil
        )
    }

    @Test("Hub drawer button opens drawer sheet when workbench is hidden and reveals rail inside workbench")
    func hubDrawerActionPolicy() {
        #expect(ShellPresentation.hubDrawerAction(workbenchVisible: false, usesSidebar: true) == .presentDrawerSheet)
        #expect(ShellPresentation.hubDrawerAction(workbenchVisible: false, usesSidebar: false) == .presentDrawerSheet)
        #expect(ShellPresentation.hubDrawerAction(workbenchVisible: true, usesSidebar: true) == .revealWorkbenchRail)
        #expect(ShellPresentation.hubDrawerAction(workbenchVisible: true, usesSidebar: false) == .presentDrawerSheet)
    }

    @Test("Chat quick prompts preserve non-empty typed drafts instead of overwriting them")
    func chatQuickPromptPreservesDraft() {
        #expect(ChatView.applyQuickPrompt("Run tests", to: "") == "Run tests")
        #expect(ChatView.applyQuickPrompt("Run tests", to: "   \n") == "Run tests")
        #expect(
            ChatView.applyQuickPrompt("Run tests", to: "Fix the sidebar bug")
                == "Fix the sidebar bug\nRun tests"
        )
    }
}
