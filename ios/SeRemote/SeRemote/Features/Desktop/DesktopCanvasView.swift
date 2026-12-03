import AVFoundation
import SwiftUI
import UIKit

struct DesktopCanvasView: UIViewRepresentable {
    /// Zero-copy video frames (`.sampleBuffer`) and JPEG composites (`.image`).
    let frame: DesktopRenderedFrame?
    let displayID: String?
    /// True when the host hides the OS cursor (`meta.cursorHidden`), so the
    /// canvas must draw a visible virtual cursor instead of a subtle hint.
    var cursorHidden = false
    /// Monitor topology for edge-trigger traversal; empty keeps it disabled.
    var displays: [DesktopDisplay] = []
    let mode: DesktopInteractionMode
    let acceptsInput: Bool
    var allowsNavigation = true
    var zoom: CGFloat?
    /// Fit (letterbox) or Fill (crop to fill, 裁剪铺满).
    var contentMode: DesktopCanvasContentMode = .fit
    /// Left button held by Drag Lock: drags only move the pointer.
    var dragLocked = false
    /// Enables inertial glide after a two-finger scroll ends.
    var inertialScrolling = true
    let onInput: (DesktopInputMessage) -> Void
    let onKeyboard: () -> Void
    /// Reports a local zoom change (pinch or two-finger double-tap).
    var onZoomChanged: ((CGFloat) -> Void)?
    /// 120 ms push against a monitor edge: switch displays and seed the target
    /// pointer at the landing coordinate (keeps the control session alive).
    var onAutoSwitchDisplay: ((String, CGPoint) -> Void)?
    /// The video layer failed or the app returned from background: ask the
    /// socket for a fresh keyframe.
    var onNeedsKeyframe: (() -> Void)?

    func makeUIView(context: Context) -> DesktopCanvasUIView { DesktopCanvasUIView() }

    func updateUIView(_ view: DesktopCanvasUIView, context: Context) {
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
            allowsNavigation: allowsNavigation,
            zoom: zoom,
            contentMode: contentMode,
            dragLocked: dragLocked,
            inertialScrolling: inertialScrolling
        )
    }

    static func dismantleUIView(_ view: DesktopCanvasUIView, coordinator: ()) { view.cancelInteraction() }
}

/// JPEG composites go straight into CALayer.contents while H.264/HEVC
/// CMSampleBuffers are enqueued into AVSampleBufferDisplayLayer, so video
/// frames reach the screen with zero CPU memcpy.
final class DesktopCanvasUIView: UIView, UIGestureRecognizerDelegate {
    private let frameLayer = CALayer()
    /// Zero-copy video surface; mirrors `frameLayer`'s frame and gravity.
    private let displayLayer = AVSampleBufferDisplayLayer()
    private let cursorLayer = CAShapeLayer()
    private var viewports: [String: DesktopLocalViewport] = [:]
    private var pointers: [String: CGPoint] = [:]
    private var displayID: String?
    private var imageSize = CGSize.zero
    private var cursorHidden = false
    private var displays: [DesktopDisplay] = []
    private var edgeTracker = DesktopEdgeSwitchTracker()
    private var videoDisplayed = false
    /// Identity of the last enqueued sample buffer, so unrelated SwiftUI
    /// updates never enqueue the same frame twice.
    private var enqueuedBufferKey: UnsafeMutableRawPointer?
    private var mode: DesktopInteractionMode = .trackpad
    private var acceptsInput = false
    private var allowsNavigation = true
    private var appliedZoom: CGFloat?
    private var canvasContentMode: DesktopCanvasContentMode = .fit
    private var dragLocked = false
    private var inertialScrolling = true
    private var dragging = false
    private var pinching = false
    private var scrollTouching = false
    private var momentum = DesktopScrollMomentum()
    private var displayLink: CADisplayLink?
    private var lastMomentumStep: CFTimeInterval = 0
    var onInput: ((DesktopInputMessage) -> Void)?
    var onKeyboard: (() -> Void)?
    var onZoomChanged: ((CGFloat) -> Void)?
    var onAutoSwitchDisplay: ((String, CGPoint) -> Void)?
    var onNeedsKeyframe: (() -> Void)?

    private var viewport: DesktopLocalViewport {
        get { displayID.flatMap { viewports[$0] } ?? DesktopLocalViewport(contentMode: canvasContentMode) }
        set { if let displayID { viewports[displayID] = newValue } }
    }
    private var pointer: CGPoint {
        get { displayID.flatMap { pointers[$0] } ?? CGPoint(x: 0.5, y: 0.5) }
        set { if let displayID { pointers[displayID] = newValue } }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        layer.addSublayer(frameLayer)
        frameLayer.contentsGravity = .resize
        frameLayer.magnificationFilter = .linear
        frameLayer.minificationFilter = .linear
        // The video layer sits above the JPEG layer and mirrors its geometry, so
        // H.264/HEVC frames can be enqueued with zero CPU memcpy.
        layer.addSublayer(displayLayer)
        displayLayer.videoGravity = .resize
        displayLayer.backgroundColor = UIColor.clear.cgColor
        displayLayer.isHidden = true
        cursorLayer.fillColor = UIColor.white.withAlphaComponent(0.25).cgColor
        cursorLayer.strokeColor = UIColor.white.cgColor
        cursorLayer.lineWidth = 2
        cursorLayer.shadowColor = UIColor.black.cgColor
        cursorLayer.shadowOpacity = 0.8
        cursorLayer.shadowRadius = 2
        layer.addSublayer(cursorLayer)
        isAccessibilityElement = true
        accessibilityLabel = String(localized: "Remote desktop canvas")
        accessibilityHint = String(localized: "Use the toolbar to enable control or show gesture help.")

        let single = UITapGestureRecognizer(target: self, action: #selector(tap(_:)))
        let double = UITapGestureRecognizer(target: self, action: #selector(doubleTap(_:)))
        double.numberOfTapsRequired = 2
        single.require(toFail: double)
        let right = UITapGestureRecognizer(target: self, action: #selector(rightTap(_:)))
        right.numberOfTouchesRequired = 2
        let keyboard = UITapGestureRecognizer(target: self, action: #selector(keyboardTap))
        keyboard.numberOfTouchesRequired = 3
        right.require(toFail: keyboard)
        // Two-finger double-tap toggles 1.0x <-> 2.2x so the single-finger
        // double-tap stays the host's double-click.
        let quickZoom = UITapGestureRecognizer(target: self, action: #selector(quickZoomTap(_:)))
        quickZoom.numberOfTouchesRequired = 2
        quickZoom.numberOfTapsRequired = 2
        right.require(toFail: quickZoom)
        let pan = UIPanGestureRecognizer(target: self, action: #selector(pan(_:)))
        pan.maximumNumberOfTouches = 1
        let scroll = UIPanGestureRecognizer(target: self, action: #selector(scroll(_:)))
        scroll.minimumNumberOfTouches = 2
        scroll.maximumNumberOfTouches = 2
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(pinch(_:)))
        let long = UILongPressGestureRecognizer(target: self, action: #selector(longPress(_:)))
        long.minimumPressDuration = 0.5
        let drag = UILongPressGestureRecognizer(target: self, action: #selector(drag(_:)))
        drag.numberOfTapsRequired = 1 // tap, then hold the second contact and move
        drag.minimumPressDuration = 0.15
        pan.require(toFail: drag)
        long.require(toFail: drag)
        for recognizer in [single, double, right, keyboard, quickZoom, pan, scroll, pinch, long, drag] {
            recognizer.delegate = self
            addGestureRecognizer(recognizer)
        }
        // A backgrounded app flushes its video layer and requests a keyframe on
        // return; iOS otherwise shows the stale last frame or a failed layer.
        NotificationCenter.default.addObserver(
            self, selector: #selector(handleForegroundReturn),
            name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    deinit {
        // UIView is MainActor-isolated; deinit is nonisolated in Swift 6.
        MainActor.assumeIsolated { stopMomentum() }
    }

    func configure(
        frame: DesktopRenderedFrame?,
        displayID: String?,
        cursorHidden: Bool = false,
        displays: [DesktopDisplay] = [],
        mode: DesktopInteractionMode,
        acceptsInput: Bool,
        allowsNavigation: Bool = true,
        zoom: CGFloat? = nil,
        contentMode: DesktopCanvasContentMode = .fit,
        dragLocked: Bool = false,
        inertialScrolling: Bool = true
    ) {
        let displayChanged = self.displayID != displayID
        if displayChanged || self.mode != mode || (self.acceptsInput && !acceptsInput) {
            cancelInteraction()
        }
        if displayChanged {
            // A new display restarts video ancestry: drop the old layer content
            // and the pending dwell so the switch never ping-pongs.
            flushVideoLayer()
            edgeTracker.resetAll()
        }
        self.displayID = displayID
        self.cursorHidden = cursorHidden
        self.displays = displays
        self.mode = mode
        self.acceptsInput = acceptsInput
        self.dragLocked = dragLocked
        self.inertialScrolling = inertialScrolling
        let frameSize = frame?.size ?? .zero
        if canvasContentMode != contentMode {
            canvasContentMode = contentMode
            var state = viewport
            state.contentMode = contentMode
            state.constrain(in: bounds, imageSize: frameSize == .zero ? imageSize : frameSize)
            viewport = state
        }
        if self.allowsNavigation && !allowsNavigation {
            var reset = viewport
            reset.pan = .zero
            reset.zoom = 1
            viewport = reset
            appliedZoom = nil
        }
        self.allowsNavigation = allowsNavigation
        if let zoom, appliedZoom != zoom, displayID != nil {
            var state = viewport
            state.zoom = zoom
            state.constrain(in: bounds, imageSize: frameSize == .zero ? imageSize : frameSize)
            viewport = state
            appliedZoom = zoom
        }
        // The socket retains the last frame on reconnect and supplies only the
        // selected display's preview (or nil) when switching displays.
        render(frame)
        imageSize = frameSize
        accessibilityValue = acceptsInput ? String(localized: "Controlling") : String(localized: "View only")
        accessibilityCustomActions = acceptsInput ? [
            UIAccessibilityCustomAction(name: String(localized: "Left click"), target: self, selector: #selector(accessibleClick)),
            UIAccessibilityCustomAction(name: String(localized: "Right click"), target: self, selector: #selector(accessibleRightClick)),
            UIAccessibilityCustomAction(name: String(localized: "Middle click"), target: self, selector: #selector(accessibleMiddleClick)),
            UIAccessibilityCustomAction(name: String(localized: "Show keyboard"), target: self, selector: #selector(accessibleKeyboard))
        ] : []
        setNeedsLayout()
    }

    /// Routes a frame to the zero-copy video layer or the JPEG-backed CALayer.
    private func render(_ frame: DesktopRenderedFrame?) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        switch frame {
        case .sampleBuffer(let sampleBuffer, _):
            guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
                fallthroughToImage(nil)
                break
            }
            if displayLayer.status == .failed {
                // Failed layers must be rebuilt before accepting new frames.
                displayLayer.flush()
                onNeedsKeyframe?()
            }
            let key = UnsafeMutableRawPointer(Unmanaged.passUnretained(pixelBuffer).toOpaque())
            if enqueuedBufferKey != key {
                enqueuedBufferKey = key
                displayLayer.enqueue(sampleBuffer)
            }
            frameLayer.contents = nil
            displayLayer.isHidden = false
            videoDisplayed = true
        case .image(let image):
            flushVideoLayer()
            frameLayer.contents = image
            videoDisplayed = false
        case nil:
            flushVideoLayer()
            frameLayer.contents = nil
            videoDisplayed = false
        }
        CATransaction.commit()
    }

    private func fallthroughToImage(_ image: CGImage?) {
        flushVideoLayer()
        frameLayer.contents = image
        videoDisplayed = false
    }

    /// Empties the video surface when switching to JPEG tiles, a new display or
    /// a failed layer. No-op when video was never displayed.
    private func flushVideoLayer() {
        if videoDisplayed || enqueuedBufferKey != nil {
            displayLayer.flushAndRemoveImage()
            displayLayer.isHidden = true
        }
        enqueuedBufferKey = nil
        videoDisplayed = false
    }

    @objc private func handleForegroundReturn() {
        // iOS freezes the video layer while backgrounded; a flush plus a fresh
        // keyframe avoids a stale or failed layer on return.
        if videoDisplayed {
            flushVideoLayer()
            onNeedsKeyframe?()
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        var state = viewport
        state.constrain(in: bounds, imageSize: imageSize)
        viewport = state
        renderTransform()
    }

    private func renderTransform() {
        let rect = viewport.imageRect(in: bounds, imageSize: imageSize)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        frameLayer.frame = rect
        displayLayer.frame = rect
        cursorLayer.position = CGPoint(x: rect.minX + pointer.x * rect.width, y: rect.minY + pointer.y * rect.height)
        updateCursor(in: rect)
        CATransaction.commit()
    }

    /// `cursorHidden == true`: the host does not draw a cursor, so a crisp
    /// native-style arrow is the only pointer. `cursorHidden == false`: the
    /// host already draws the OS cursor into the frame, so the local hint stays
    /// a subtle hollow ring to avoid a double-cursor overlap.
    private func updateCursor(in rect: CGRect) {
        guard acceptsInput, imageSize != .zero else {
            cursorLayer.isHidden = true
            return
        }
        cursorLayer.isHidden = false
        cursorLayer.shadowOpacity = cursorHidden ? 0.85 : 0
        if cursorHidden {
            cursorLayer.path = Self.arrowCursorPath()
            cursorLayer.fillColor = UIColor.white.cgColor
            cursorLayer.strokeColor = UIColor.black.withAlphaComponent(0.9).cgColor
            cursorLayer.lineWidth = 1
        } else {
            let size: CGFloat = 12
            cursorLayer.path = UIBezierPath(roundedRect: CGRect(x: -size / 2, y: -size / 2, width: size, height: size),
                                            cornerRadius: size / 2).cgPath
            cursorLayer.fillColor = UIColor.clear.cgColor
            cursorLayer.strokeColor = UIColor.white.withAlphaComponent(0.55).cgColor
            cursorLayer.lineWidth = 1.5
        }
    }

    /// macOS-like arrow pointer with its tip at the layer origin.
    private static func arrowCursorPath() -> CGPath {
        let path = UIBezierPath()
        path.move(to: CGPoint(x: 0, y: 0))
        path.addLine(to: CGPoint(x: 0, y: 18))
        path.addLine(to: CGPoint(x: 4.5, y: 13.5))
        path.addLine(to: CGPoint(x: 8, y: 21))
        path.addLine(to: CGPoint(x: 11.5, y: 19.5))
        path.addLine(to: CGPoint(x: 8, y: 12))
        path.addLine(to: CGPoint(x: 14, y: 12))
        path.close()
        return path.cgPath
    }

    func cancelInteraction() {
        // Drag Lock's button is owned by the feature view, never by this gesture.
        if dragging, !dragLocked { onInput?(.button(button: DesktopMouseButton.left.wire, down: false)) }
        dragging = false
        pinching = false
        stopMomentum()
    }

    private func move(to point: CGPoint, clamped: Bool = false) -> Bool {
        guard acceptsInput, let displayID else { return false }
        let mapped = clamped
            ? viewport.clampedNormalized(point, in: bounds, imageSize: imageSize)
            : viewport.normalized(point, in: bounds, imageSize: imageSize)
        guard let normalized = mapped else { return false }
        pointer = normalized
        onInput?(.pointer(display: displayID, u: Double(normalized.x), v: Double(normalized.y)))
        renderTransform()
        return true
    }

    private func sendPointer() {
        guard acceptsInput, let displayID, imageSize != .zero else { return }
        onInput?(.pointer(display: displayID, u: Double(pointer.x), v: Double(pointer.y)))
        renderTransform()
    }

    private func click(at point: CGPoint?, button: DesktopMouseButton, count: Int) {
        guard acceptsInput, let displayID, imageSize != .zero else { return }
        // While Drag Lock holds the left button a click would double-press.
        if dragLocked, button == .left { sendPointer(); return }
        if mode == .direct, let point, !move(to: point) { return }
        sendPointer()
        onInput?(.click(display: displayID, button: button.wire, count: count))
    }

    @objc private func tap(_ gesture: UITapGestureRecognizer) { click(at: gesture.location(in: self), button: .left, count: 1) }
    @objc private func doubleTap(_ gesture: UITapGestureRecognizer) { click(at: gesture.location(in: self), button: .left, count: 2) }
    @objc private func rightTap(_ gesture: UITapGestureRecognizer) { click(at: gesture.location(in: self), button: .right, count: 1) }
    @objc private func keyboardTap() { if acceptsInput { onKeyboard?() } }
    @objc private func accessibleClick() -> Bool { click(at: nil, button: .left, count: 1); return acceptsInput }
    @objc private func accessibleRightClick() -> Bool { click(at: nil, button: .right, count: 1); return acceptsInput }
    @objc private func accessibleMiddleClick() -> Bool { click(at: nil, button: .middle, count: 1); return acceptsInput }
    @objc private func accessibleKeyboard() -> Bool { keyboardTap(); return acceptsInput }

    @objc private func quickZoomTap(_ gesture: UITapGestureRecognizer) {
        guard allowsNavigation else { return }
        stopMomentum()
        var state = viewport
        let zoom = state.toggleQuickZoom(around: gesture.location(in: self), in: bounds, imageSize: imageSize)
        viewport = state
        appliedZoom = zoom
        renderTransform()
        onZoomChanged?(zoom)
    }

    @objc private func longPress(_ gesture: UILongPressGestureRecognizer) {
        if gesture.state == .began { click(at: gesture.location(in: self), button: .right, count: 1) }
    }

    @objc private func pan(_ gesture: UIPanGestureRecognizer) {
        let delta = gesture.translation(in: self)
        gesture.setTranslation(.zero, in: self)
        guard gesture.state == .changed, !pinching else { return }
        if acceptsInput, mode == .trackpad {
            let rect = viewport.imageRect(in: bounds, imageSize: imageSize)
            pointer = DesktopInteractionPolicy.relativePointer(pointer, delta: CGSize(width: delta.x, height: delta.y), renderedSize: rect.size)
            handleEdgePush(delta: CGSize(width: delta.x, height: delta.y))
            sendPointer()
        } else {
            localPan(delta)
        }
    }

    /// Continuous 120 ms push against a monitor edge switches to the adjacent
    /// display and seeds the landing pointer there. The 600 ms cooldown inside
    /// the tracker stops two touching monitors from ping-ponging.
    private func handleEdgePush(delta: CGSize) {
        guard acceptsInput, mode == .trackpad, let displayID,
              displays.count >= 2, imageSize != .zero else {
            edgeTracker.reset()
            return
        }
        let threshold: CGFloat = 0.02
        let edge: DesktopEdge?
        if pointer.x <= threshold, delta.width < 0 { edge = .left }
        else if pointer.x >= 1 - threshold, delta.width > 0 { edge = .right }
        else if pointer.y <= threshold, delta.height < 0 { edge = .top }
        else if pointer.y >= 1 - threshold, delta.height > 0 { edge = .bottom }
        else { edge = nil }
        guard let edge else {
            // Pulling away cancels the dwell but keeps the switch cooldown.
            edgeTracker.reset()
            return
        }
        guard edgeTracker.push(edge, at: CACurrentMediaTime()) else { return }
        let topology = DesktopDisplayTopology(displays: displays)
        guard let target = topology.adjacentDisplay(from: displayID, u: pointer.x, v: pointer.y,
                                                    pushingTo: edge) else { return }
        let landing = CGPoint(x: target.u, y: target.v)
        pointers[target.id] = landing
        // Keep the just-started cooldown; only the dwell resets.
        edgeTracker.reset()
        onAutoSwitchDisplay?(target.id, landing)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    private func localPan(_ delta: CGPoint) {
        guard allowsNavigation else { return }
        var state = viewport
        state.pan.width += delta.x
        state.pan.height += delta.y
        state.constrain(in: bounds, imageSize: imageSize)
        viewport = state
        renderTransform()
    }

    @objc private func scroll(_ gesture: UIPanGestureRecognizer) {
        let delta = gesture.translation(in: self)
        gesture.setTranslation(.zero, in: self)
        let touchesHost = acceptsInput && displayID != nil
        switch gesture.state {
        case .began:
            // A new touch always cancels an in-flight glide.
            stopMomentum()
            scrollTouching = true
        case .changed:
            guard !pinching, let displayID else { return }
            if touchesHost {
                onInput?(.scroll(display: displayID, dx: Double(-delta.x), dy: Double(-delta.y)))
            } else {
                localPan(delta)
            }
        case .ended:
            scrollTouching = false
            guard touchesHost, inertialScrolling else { return }
            let velocity = gesture.velocity(in: self)
            let momentum = CGSize(width: -velocity.x, height: -velocity.y)
            guard hypot(momentum.width, momentum.height) >= DesktopScrollMomentum.stopVelocity else { return }
            self.momentum.start(velocity: momentum)
            startMomentum()
        case .cancelled, .failed:
            scrollTouching = false
            stopMomentum()
        default:
            break
        }
    }

    // MARK: - Inertial scroll

    private func startMomentum() {
        guard displayLink == nil else { return }
        lastMomentumStep = 0
        let link = CADisplayLink(target: self, selector: #selector(stepMomentum(_:)))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stopMomentum() {
        displayLink?.invalidate()
        displayLink = nil
        momentum.cancel()
    }

    @objc private func stepMomentum(_ link: CADisplayLink) {
        guard acceptsInput, let displayID, !scrollTouching, momentum.isMoving else {
            stopMomentum()
            return
        }
        // First frame has no reference timestamp; skip it rather than guess.
        guard lastMomentumStep > 0 else { lastMomentumStep = link.timestamp; return }
        let dt = link.timestamp - lastMomentumStep
        lastMomentumStep = link.timestamp
        let delta = momentum.step(dt: dt)
        guard delta.width != 0 || delta.height != 0 else { return }
        onInput?(.scroll(display: displayID, dx: Double(delta.width), dy: Double(delta.height)))
    }

    @objc private func pinch(_ gesture: UIPinchGestureRecognizer) {
        guard allowsNavigation else { pinching = false; return }
        pinching = gesture.state == .began || gesture.state == .changed
        if pinching {
            var state = viewport
            state.magnify(by: gesture.scale, around: gesture.location(in: self), in: bounds, imageSize: imageSize)
            viewport = state
            gesture.scale = 1
            renderTransform()
            onZoomChanged?(viewport.zoom)
        }
    }

    @objc private func drag(_ gesture: UILongPressGestureRecognizer) {
        guard acceptsInput, imageSize != .zero else { cancelInteraction(); return }
        switch gesture.state {
        case .began:
            guard mode == .trackpad || move(to: gesture.location(in: self)) else { return }
            sendPointer()
            // Drag Lock already holds the left button; only track the gesture.
            if !dragLocked { onInput?(.button(button: DesktopMouseButton.left.wire, down: true)) }
            dragging = true
        case .changed:
            guard dragging else { return }
            if mode == .direct { _ = move(to: gesture.location(in: self), clamped: true) }
            else {
                let point = gesture.location(in: self)
                let rect = viewport.imageRect(in: bounds, imageSize: imageSize)
                let delta = CGSize(width: point.x - lastDragPoint.x, height: point.y - lastDragPoint.y)
                pointer = DesktopInteractionPolicy.relativePointer(pointer, delta: delta, renderedSize: rect.size)
                handleEdgePush(delta: delta)
                sendPointer()
            }
        case .ended:
            if dragging, mode == .direct { _ = move(to: gesture.location(in: self), clamped: true) }
            cancelInteraction()
        case .cancelled, .failed: cancelInteraction()
        default: break
        }
        lastDragPoint = gesture.location(in: self)
    }
    private var lastDragPoint = CGPoint.zero

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        // Pinch is exclusively local: never turn its translation into host scroll.
        gestureRecognizer is UIPinchGestureRecognizer || otherGestureRecognizer is UIPinchGestureRecognizer
    }
}
