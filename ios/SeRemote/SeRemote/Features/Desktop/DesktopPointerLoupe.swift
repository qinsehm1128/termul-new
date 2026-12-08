import SwiftUI

/// 2× magnifier around the **real remote pointer** (T6), never the finger.
///
/// Position source: the newest accepted remote cursor sample — `0x17`
/// datagram when `separateV1` is agreed, else the reliable `cursor_state`
/// (15 Hz). A sample older than 500 ms, an off-screen pointer or a hidden
/// host cursor hides the loupe; it is always clamped inside the feed. A
/// double-tap on the feed toggles it (`se.desktop.loupeEnabled`, default on).
struct DesktopPointerLoupe: View {
    /// Where the pointer is on screen (points, canvas coordinates).
    let pointer: CGPoint?
    /// When the sample was accepted; stale samples hide the loupe.
    let sampledAt: TimeInterval?
    let imageRect: CGRect
    let bounds: CGRect
    /// The feed snapshot the loupe magnifies. Nil until a frame exists.
    let image: CGImage?
    var magnification: CGFloat = 2
    var now: TimeInterval = ProcessInfo.processInfo.systemUptime

    @Environment(\.sePalette) private var palette

    static let diameter: CGFloat = 88
    static let magnificationDefault: CGFloat = 2
    /// How far the loupe sits from the pointer so it never covers the hotspot.
    static let offset = CGSize(width: 18, height: -52)
    static let staleAfter: TimeInterval = 0.5

    /// Clamps the loupe circle inside `bounds`.
    static func clampedCenter(for pointer: CGPoint, in bounds: CGRect) -> CGPoint {
        let radius = diameter / 2
        let desired = CGPoint(x: pointer.x + offset.width, y: pointer.y + offset.height)
        let x = min(max(desired.x, bounds.minX + radius), max(bounds.minX + radius, bounds.maxX - radius))
        let y = min(max(desired.y, bounds.minY + radius), max(bounds.minY + radius, bounds.maxY - radius))
        return CGPoint(x: x, y: y)
    }

    /// The source rect in image pixels the loupe shows: centred on the
    /// pointer, 1/magnification of the loupe's on-screen size.
    static func sourceRect(pointer: CGPoint, imageRect: CGRect, imageSize: CGSize, magnification: CGFloat) -> CGRect {
        guard imageRect.width > 0, imageRect.height > 0, imageSize.width > 0, imageSize.height > 0 else { return .zero }
        let scale = imageSize.width / imageRect.width
        let side = (diameter / max(1, magnification)) * scale
        let cx = (pointer.x - imageRect.minX) * scale
        let cy = (pointer.y - imageRect.minY) * scale
        return CGRect(x: min(max(0, cx - side / 2), max(0, imageSize.width - side)),
                      y: min(max(0, cy - side / 2), max(0, imageSize.height - side)),
                      width: side, height: side)
    }

    private var isVisible: Bool {
        guard let pointer, let sampledAt, image != nil, imageRect.width > 0, imageRect.height > 0,
              pointer.x.isFinite, pointer.y.isFinite else { return false }
        guard now >= sampledAt, now - sampledAt <= Self.staleAfter else { return false }
        return imageRect.insetBy(dx: -1, dy: -1).contains(pointer)
    }

    var body: some View {
        if isVisible, let pointer, let image {
            let center = Self.clampedCenter(for: pointer, in: bounds)
            let imageSize = CGSize(width: image.width, height: image.height)
            let source = Self.sourceRect(pointer: pointer, imageRect: imageRect, imageSize: imageSize,
                                         magnification: magnification)
            ZStack {
                Circle().fill(palette.canvas)
                DesktopLoupeCrop(image: image, source: source)
                    .frame(width: Self.diameter, height: Self.diameter)
                    .clipShape(Circle())
                // Anchor tick towards the real pointer.
                Circle().fill(palette.accent).frame(width: 4, height: 4)
                    .offset(x: -(center.x - pointer.x) * 0.28, y: -(center.y - pointer.y) * 0.28)
            }
            .overlay(Circle().strokeBorder(palette.strokeStrong, lineWidth: 1.5))
            .shadow(color: .black.opacity(0.4), radius: 12, y: 4)
            .frame(width: Self.diameter, height: Self.diameter)
            .position(center)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }
}

/// Magnifies `source` (image pixels) to fill the loupe's circle.
private struct DesktopLoupeCrop: View {
    let image: CGImage
    let source: CGRect

    var body: some View {
        if let cropped = DesktopShotCropper.crop(image, to: source) {
            Image(decorative: cropped, scale: 1)
                .resizable()
                .interpolation(.none)
        } else {
            Color.clear
        }
    }
}

// MARK: - Feed surface (canvas + loupe + overlay cursor)

/// Composes the live canvas with the pointer loupe (T6) and, when `separateV1`
/// is negotiated, the overlay cursor (T15). It is the single place that knows
/// the on-screen image rect, so both overlays are clamped inside the feed.
struct DesktopFeedSurface: UIViewRepresentable {
    let frame: DesktopRenderedFrame?
    let displayID: String?
    let cursorHidden: Bool
    let separateCursor: Bool
    let cursorSample: DesktopCursorTracker.Sample?
    let cursorSampledAt: TimeInterval?
    let loupeEnabled: Bool
    let displays: [DesktopDisplay]
    let mode: DesktopInteractionMode
    let acceptsInput: Bool
    let contentMode: DesktopCanvasContentMode
    let dragLocked: Bool
    let inertialScrolling: Bool
    var zoom: CGFloat? = nil
    let pointer: DesktopPointerController
    let onInput: (DesktopInputMessage) -> Void
    let onKeyboard: () -> Void
    let onLoupeToggle: () -> Void
    var onZoomChanged: ((CGFloat) -> Void)? = nil
    var onAutoSwitchDisplay: ((String, CGPoint) -> Void)?
    var onNeedsKeyframe: (() -> Void)?

    func makeUIView(context: Context) -> DesktopCanvasUIView {
        let view = DesktopCanvasUIView()
        view.pointerController = pointer
        configure(view)
        return view
    }

    func updateUIView(_ view: DesktopCanvasUIView, context: Context) {
        view.pointerController = pointer
        // Subscribe to shared pointer updates so inset trackpad moves repaint
        // the canvas cursor hint immediately.
        _ = pointer.pointer(for: displayID)
        view.onLoupeToggle = onLoupeToggle
        configure(view)
        view.updateOverlays(
            sample: cursorSample,
            sampledAt: cursorSampledAt,
            separateCursor: separateCursor,
            loupeEnabled: loupeEnabled
        )
    }

    private func configure(_ view: DesktopCanvasUIView) {
        view.onInput = onInput
        view.onKeyboard = onKeyboard
        view.onZoomChanged = onZoomChanged
        view.onAutoSwitchDisplay = onAutoSwitchDisplay
        view.onNeedsKeyframe = onNeedsKeyframe
        view.configure(
            frame: frame,
            displayID: displayID,
            cursorHidden: cursorHidden,
            displays: displays,
            mode: mode,
            acceptsInput: acceptsInput,
            zoom: zoom,
            contentMode: contentMode,
            dragLocked: dragLocked,
            inertialScrolling: inertialScrolling
        )
    }

    static func dismantleUIView(_ view: DesktopCanvasUIView, coordinator: ()) { view.cancelInteraction() }
}
