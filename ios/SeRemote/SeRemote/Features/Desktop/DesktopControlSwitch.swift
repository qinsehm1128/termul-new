import Foundation

/// The explicit Watch / Control switch and the gate shared by all input entry points.
nonisolated enum DesktopControlSwitch {
    nonisolated enum Blocker: Equatable, Sendable {
        case deviceDenied
        case hostDisabled
        case accessibilityMissing
        case hostLocked
        case hostSleeping
        case hostWaking
        case notStreaming
    }

    nonisolated struct Model: Equatable, Sendable {
        let isOn: Bool
        let blocker: Blocker?

        var canEnable: Bool { blocker == nil }

        /// Release is unconditional, even if Watch already appears selected.
        /// The socket makes repeated requests for the same state a no-op.
        func acceptedRequest(_ requested: Bool) -> Bool? {
            if requested && !canEnable { return nil }
            return requested
        }
    }

    static func model(
        deviceAllowed: Bool,
        hostControlEnabled: Bool,
        accessibilityGranted: Bool,
        selected: Bool,
        foreground: Bool,
        visible: Bool,
        streaming: Bool,
        hostState: DesktopHostState?,
        active: Bool
    ) -> Model {
        let blocker: Blocker?
        if let hostState, hostState.blocksFrames {
            switch hostState.state {
            case .locked: blocker = .hostLocked
            case .sleeping: blocker = .hostSleeping
            case .waking: blocker = .hostWaking
            default: blocker = .notStreaming
            }
        } else if !deviceAllowed {
            blocker = .deviceDenied
        } else if !hostControlEnabled {
            blocker = .hostDisabled
        } else if !accessibilityGranted {
            blocker = .accessibilityMissing
        } else if !selected || !foreground || !visible || !streaming {
            blocker = .notStreaming
        } else {
            blocker = nil
        }
        return Model(isOn: active && blocker == nil, blocker: blocker)
    }

    static func reason(_ blocker: Blocker) -> String {
        switch blocker {
        case .deviceDenied:
            String(localized: "此设备没有屏幕控制权限")
        case .hostDisabled:
            String(localized: "Mac 端未开启鼠标键盘控制")
        case .accessibilityMissing:
            String(localized: "On the Mac, allow Accessibility in System Settings → Privacy & Security, then retry.")
        case .hostLocked:
            String(localized: "This Mac is locked")
        case .hostSleeping:
            String(localized: "This Mac is sleeping")
        case .hostWaking:
            String(localized: "Waking…")
        case .notStreaming:
            String(localized: "等待画面连接后可控制")
        }
    }
}
