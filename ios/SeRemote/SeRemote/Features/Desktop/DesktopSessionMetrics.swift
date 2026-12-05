import CoreGraphics

/// Layout of the session column after the chrome, toolbar and keyboard dock
/// have taken their space. The caption is a fixed row, not part of the surface.
nonisolated enum DesktopSessionMetrics {
    static let chromeHeight: CGFloat = 56
    static let toolbarHeight: CGFloat = 64
    static let captionHeight: CGFloat = 14
    static let trackpadLabelHeight: CGFloat = 44
    static let modifierBarHeight: CGFloat = 34
    static let controlSpacing: CGFloat = 6
    static let feedTopInset: CGFloat = 8
    static let feedCaptionGap: CGFloat = 8
    static let columnBottomInset: CGFloat = 6

    // Keep a usable desktop on short screens rather than compressing it to
    // fit the iPhone SE or a landscape viewport.
    static let minimumFeedHeight: CGFloat = 250
    static let minimumTrackpadHeight: CGFloat = 120
    static let defaultTrackpadHeight: CGFloat = 168
    /// With the computer keyboard docked the keyboard is the input surface, so
    /// the trackpad rows collapse (still mounted) and the feed takes the rest.
    static let minimumDockedFeedHeight: CGFloat = 120
    static var dockedFixedHeight: CGFloat {
        captionHeight + feedTopInset + feedCaptionGap + columnBottomInset
    }
    static var minimumDockedViewportHeight: CGFloat { dockedFixedHeight + minimumDockedFeedHeight }

    static var portraitFixedHeight: CGFloat {
        captionHeight + trackpadLabelHeight + modifierBarHeight
            + feedTopInset + feedCaptionGap + controlSpacing * 2 + columnBottomInset
    }

    nonisolated struct Allocation: Equatable {
        let viewportHeight: CGFloat
        let feedSurfaceHeight: CGFloat
        let trackpadHeight: CGFloat
        let requiresScroll: Bool
    }

    static func viewportHeight(_ height: CGFloat) -> CGFloat {
        height.isFinite ? max(0, height) : 0
    }

    static func allocate(available: CGFloat, keyboardDocked: Bool) -> Allocation {
        let height = viewportHeight(available)
        if keyboardDocked {
            let feed = height - dockedFixedHeight
            return Allocation(
                viewportHeight: height,
                feedSurfaceHeight: max(minimumDockedFeedHeight, feed),
                trackpadHeight: 0,
                requiresScroll: feed < minimumDockedFeedHeight
            )
        }
        let remaining = height - portraitFixedHeight
        let pad = min(defaultTrackpadHeight, max(minimumTrackpadHeight, remaining - minimumFeedHeight))
        return Allocation(
            viewportHeight: height,
            feedSurfaceHeight: max(minimumFeedHeight, remaining - pad),
            trackpadHeight: pad,
            requiresScroll: remaining < minimumTrackpadHeight + minimumFeedHeight
        )
    }
}
