import CoreGraphics
import Foundation
import Observation

/// The one pointer position per display, shared by the canvas (direct touch,
/// on-feed trackpad) and the inset trackpad so both drive the same host
/// pointer. Also remembers the rendered image size so a relative delta from
/// the inset trackpad moves the pointer exactly as far as the same delta on
/// the feed would.
@MainActor
@Observable
final class DesktopPointerController {
    private var pointers: [String: CGPoint] = [:]
    /// Size of the rendered desktop image on screen (the canvas updates it).
    private(set) var renderedImageSize: CGSize = .zero

    func pointer(for display: String?) -> CGPoint {
        guard let display, let point = pointers[display] else { return CGPoint(x: 0.5, y: 0.5) }
        return point
    }

    func set(_ point: CGPoint, for display: String?) {
        guard let display else { return }
        pointers[display] = CGPoint(x: min(1, max(0, point.x.isFinite ? point.x : 0.5)),
                                    y: min(1, max(0, point.y.isFinite ? point.y : 0.5)))
    }

    func updateRenderedImageSize(_ size: CGSize) {
        guard size.width > 0, size.height > 0, size.width.isFinite, size.height.isFinite else { return }
        renderedImageSize = size
    }

    /// Relative move in on-screen points. Falls back to a 1:1 mapping against
    /// a 1000 pt-wide surface when no frame has been rendered yet.
    @discardableResult
    func move(delta: CGSize, for display: String?) -> CGPoint {
        let size = renderedImageSize.width > 0 ? renderedImageSize : CGSize(width: 1000, height: 1000)
        let next = DesktopInteractionPolicy.relativePointer(pointer(for: display), delta: delta, renderedSize: size)
        set(next, for: display)
        return next
    }

    func removeDisplay(_ display: String) { pointers.removeValue(forKey: display) }
    func reset() { pointers.removeAll() }
}

nonisolated struct DesktopModifiers: Equatable, Sendable {
    var shift = false
    var control = false
    var alt = false
    var meta = false

    var json: [String: Any] {
        ["shift": shift, "control": control, "alt": alt, "meta": meta]
    }
}

nonisolated enum DesktopMouseButton: String, CaseIterable, Sendable {
    case left, right, middle

    /// Wire token accepted by `src-tauri/src/screen/input.rs::MouseButton` (lowercase).
    var wire: String { rawValue }

    var systemImage: String {
        switch self {
        case .left: "computermouse"
        case .right: "computermouse.fill"
        case .middle: "smallcircle.filled.circle"
        }
    }
}

nonisolated enum DesktopInputMessage: Equatable, Sendable {
    case pointer(display: String, u: Double, v: Double)
    case button(button: String, down: Bool)
    case click(display: String, button: String, count: Int)
    case scroll(display: String, dx: Double, dy: Double)
    case key(code: String, down: Bool, modifiers: DesktopModifiers)
    case text(String)

    var json: [String: Any] {
        switch self {
        case let .pointer(display, u, v):
            ["type": "pointer", "display": display, "u": u, "v": v]
        case let .button(button, down):
            ["type": "button", "button": button, "down": down]
        case let .click(display, button, count):
            ["type": "click", "display": display, "button": button, "count": count]
        case let .scroll(display, dx, dy):
            ["type": "scroll", "display": display, "dx": Self.scrollInteger(dx), "dy": Self.scrollInteger(dy)]
        case let .key(code, down, modifiers):
            ["type": "key", "code": code, "down": down, "modifiers": modifiers.json]
        case let .text(text):
            ["type": "text", "text": text]
        }
    }

    private static func scrollInteger(_ value: Double) -> Int {
        guard value.isFinite else { return 0 }
        return Int(min(Double(Int32.max), max(Double(Int32.min), value.rounded())))
    }
}

/// Holds the left mouse button down until toggled off so a one-finger drag
/// moves windows or selects text on a phone without a long-press gesture.
/// Pure state: the caller sends the returned messages in order.
nonisolated struct DesktopDragLockState: Equatable, Sendable {
    private(set) var isLocked = false

    /// Enable -> `left down`; disable -> `left up`. Returns nothing when the
    /// requested state is already current so repeated taps never double-send.
    mutating func setLocked(_ locked: Bool) -> [DesktopInputMessage] {
        guard locked != isLocked else { return [] }
        isLocked = locked
        return [.button(button: DesktopMouseButton.left.wire, down: locked)]
    }

    mutating func toggle() -> [DesktopInputMessage] { setLocked(!isLocked) }

    /// Control hand-off, display switch or suspend: always release the button.
    mutating func releaseForHandoff() -> [DesktopInputMessage] {
        guard isLocked else { return [] }
        isLocked = false
        return [.button(button: DesktopMouseButton.left.wire, down: false)]
    }
}

/// Frame-rate independent momentum for two-finger scroll. Callers feed the
/// gesture's end velocity and step the model on a display link; each step
/// yields the scroll delta to send (already sign-flipped by the caller).
nonisolated struct DesktopScrollMomentum: Equatable, Sendable {
    /// Below this many points per second the scroll has visually stopped.
    static let stopVelocity: CGFloat = 40
    /// Fraction of velocity retained per second (0.985 ≈ a long, soft glide).
    static let defaultDecay: CGFloat = 0.985
    static let maxFrameInterval: TimeInterval = 1.0 / 30

    private(set) var velocity: CGSize = .zero
    let decay: CGFloat

    init(decay: CGFloat = DesktopScrollMomentum.defaultDecay) {
        self.decay = decay.isFinite ? min(0.999, max(0.5, decay)) : Self.defaultDecay
    }

    var isMoving: Bool {
        hypot(velocity.width, velocity.height) >= Self.stopVelocity
    }

    mutating func start(velocity: CGSize) {
        guard velocity.width.isFinite, velocity.height.isFinite else { return }
        self.velocity = velocity
    }

    mutating func cancel() { velocity = .zero }

    /// Advances the glide by `dt` and returns the delta accumulated this frame.
    /// Clamps `dt` so a stalled main thread never produces a giant jump.
    mutating func step(dt: TimeInterval) -> CGSize {
        guard isMoving else { return .zero }
        let interval = dt.isFinite ? min(Self.maxFrameInterval, max(0, dt)) : 0
        let delta = CGSize(width: velocity.width * interval, height: velocity.height * interval)
        let factor = pow(decay, CGFloat(max(0, interval) * 60))
        velocity = CGSize(width: velocity.width * factor, height: velocity.height * factor)
        if !isMoving { velocity = .zero }
        return delta
    }
}

/// All units are local points except pixelSize; no Retina scale or host origin is
/// applied here. The host converts the normalized result using its native display.
nonisolated struct DesktopViewport: Equatable, Sendable {
    let pixelSize: CGSize
    let viewportSize: CGSize
    let zoom: CGFloat
    let pan: CGPoint

    init(pixelSize: CGSize, viewportSize: CGSize, zoom: CGFloat = 1, pan: CGPoint = .zero) {
        self.pixelSize = pixelSize
        self.viewportSize = viewportSize
        self.zoom = zoom.isFinite ? min(8, max(1, zoom)) : 1
        self.pan = CGPoint(x: pan.x.isFinite ? pan.x : 0, y: pan.y.isFinite ? pan.y : 0)
    }

    var imageRect: CGRect {
        guard pixelSize.width.isFinite, pixelSize.height.isFinite,
              viewportSize.width.isFinite, viewportSize.height.isFinite,
              pixelSize.width > 0, pixelSize.height > 0,
              viewportSize.width > 0, viewportSize.height > 0 else { return .zero }
        let fit = min(viewportSize.width / pixelSize.width, viewportSize.height / pixelSize.height)
        let width = pixelSize.width * fit * zoom
        let height = pixelSize.height * fit * zoom
        guard width.isFinite, height.isFinite, width > 0, height > 0 else { return .zero }
        let limitX = max(0, (width - viewportSize.width) / 2)
        let limitY = max(0, (height - viewportSize.height) / 2)
        let x = min(limitX, max(-limitX, pan.x))
        let y = min(limitY, max(-limitY, pan.y))
        return CGRect(x: (viewportSize.width - width) / 2 + x,
                      y: (viewportSize.height - height) / 2 + y, width: width, height: height)
    }

    func normalizedPoint(_ point: CGPoint) -> CGPoint? {
        let rect = imageRect
        guard rect.width > 0, rect.height > 0, point.x.isFinite, point.y.isFinite,
              point.x >= 0, point.y >= 0,
              point.x <= viewportSize.width, point.y <= viewportSize.height,
              point.x >= rect.minX, point.x <= rect.maxX,
              point.y >= rect.minY, point.y <= rect.maxY else { return nil }
        return clampedNormalizedPoint(point)
    }

    /// A drag which began on the canvas may leave it; keep its pointer on an edge.
    func clampedNormalizedPoint(_ point: CGPoint) -> CGPoint? {
        let rect = imageRect
        guard rect.width > 0, rect.height > 0, point.x.isFinite, point.y.isFinite else { return nil }
        return CGPoint(x: min(1, max(0, (point.x - rect.minX) / rect.width)),
                       y: min(1, max(0, (point.y - rect.minY) / rect.height)))
    }
}

nonisolated enum DesktopInputMode: Sendable { case trackpad, direct }

/// Local pinch/zoom and three-finger keyboard gestures deliberately emit no host input.
nonisolated enum DesktopGesture: Sendable {
    case tap(location: CGPoint, count: Int, fingers: Int)
    case longPress(location: CGPoint)
    case move(location: CGPoint, delta: CGSize)
    case dragBegan(location: CGPoint)
    case dragChanged(location: CGPoint, delta: CGSize)
    case dragEnded
    case scroll(delta: CGSize)
    case localOnly
}

nonisolated struct DesktopGestureMapper: Sendable {
    var display: String
    var mode: DesktopInputMode
    /// When true the left button is already held by Drag Lock, so a drag only
    /// moves the pointer and must never emit a second `left down` / `left up`.
    var dragLocked = false
    private(set) var pointer: CGPoint
    private(set) var dragging = false

    init(display: String, mode: DesktopInputMode, pointer: CGPoint = CGPoint(x: 0.5, y: 0.5), dragLocked: Bool = false) {
        self.display = display
        self.mode = mode
        self.dragLocked = dragLocked
        self.pointer = CGPoint(x: pointer.x.isFinite ? min(1, max(0, pointer.x)) : 0.5,
                               y: pointer.y.isFinite ? min(1, max(0, pointer.y)) : 0.5)
    }

    mutating func messages(for gesture: DesktopGesture, in viewport: DesktopViewport) -> [DesktopInputMessage] {
        switch gesture {
        case let .tap(location, count, fingers):
            guard (1...3).contains(count), (1...2).contains(fingers),
                  move(to: location, delta: .zero, in: viewport) else { return [] }
            // A tap while Drag Lock holds the button would double-press; just move.
            if dragLocked { return [pointerMessage] }
            return [pointerMessage, .click(display: display, button: fingers == 2 ? "right" : "left", count: count)]
        case let .longPress(location):
            guard move(to: location, delta: .zero, in: viewport) else { return [] }
            if dragLocked { return [pointerMessage] }
            return [pointerMessage, .click(display: display, button: "right", count: 1)]
        case let .move(location, delta):
            guard move(to: location, delta: delta, in: viewport) else { return [] }
            return [pointerMessage]
        case let .dragBegan(location):
            guard !dragging, move(to: location, delta: .zero, in: viewport) else { return [] }
            dragging = true
            // Drag Lock already holds left down; track the gesture without a new press.
            return dragLocked ? [pointerMessage] : [pointerMessage, .button(button: "left", down: true)]
        case let .dragChanged(location, delta):
            guard dragging, move(to: location, delta: delta, in: viewport, clamped: true) else { return [] }
            return [pointerMessage]
        case .dragEnded:
            return cancelDrag()
        case let .scroll(delta):
            guard delta.width.isFinite, delta.height.isFinite else { return [] }
            return [.scroll(display: display, dx: Double(delta.width), dy: Double(delta.height))]
        case .localOnly: return []
        }
    }

    /// Call before switching displays/modes or suspending so a held mouse cannot stick.
    /// Drag Lock is owned by the caller, so its held button is never released here.
    mutating func cancelDrag() -> [DesktopInputMessage] {
        guard dragging else { return [] }
        dragging = false
        return dragLocked ? [] : [.button(button: "left", down: false)]
    }

    private var pointerMessage: DesktopInputMessage {
        .pointer(display: display, u: Double(pointer.x), v: Double(pointer.y))
    }

    private mutating func move(to location: CGPoint, delta: CGSize, in viewport: DesktopViewport,
                               clamped: Bool = false) -> Bool {
        switch mode {
        case .direct:
            guard let point = clamped ? viewport.clampedNormalizedPoint(location) : viewport.normalizedPoint(location) else {
                return false
            }
            pointer = point
        case .trackpad:
            let rect = viewport.imageRect
            guard rect.width > 0, rect.height > 0, delta.width.isFinite, delta.height.isFinite else { return false }
            pointer.x = min(1, max(0, pointer.x + delta.width / rect.width))
            pointer.y = min(1, max(0, pointer.y + delta.height / rect.height))
        }
        return true
    }
}

/// Deterministic latest-value coalescing. Pass monotonic clock seconds and schedule
/// flush at the next interval; no timer, Task, actor or socket is owned here.
nonisolated struct DesktopPointerCoalescer: Sendable {
    /// 60 Hz flush interval (16.7ms) used by the live desktop stream.
    /// Tests assert `<= 0.017s`.
    static let frameInterval: TimeInterval = 1.0 / 60
    /// The timestamped API's default stays 30 Hz for callers which schedule
    /// their own flush; `DesktopSocket` opts into `frameInterval` instead.
    static let defaultInterval: TimeInterval = 1.0 / 30

    let interval: TimeInterval
    private var lastSent: TimeInterval?
    private var pending: DesktopInputMessage?

    init(interval: TimeInterval = DesktopPointerCoalescer.defaultInterval) {
        self.interval = interval.isFinite && interval > 0 ? interval : Self.defaultInterval
    }

    /// Clock-free storage for a caller which already owns its 60Hz scheduler.
    /// Use this pair OR the timestamped API, rather than mixing timing policies.
    mutating func offer(_ message: DesktopInputMessage) {
        guard case .pointer = message else { return }
        pending = message
    }

    mutating func take() -> DesktopInputMessage? {
        defer { pending = nil }
        return pending
    }

    mutating func offer(_ message: DesktopInputMessage, at time: TimeInterval) -> DesktopInputMessage? {
        guard case .pointer = message else { return message }
        guard time.isFinite else { return nil }
        pending = message
        return flush(at: time)
    }

    mutating func flush(at time: TimeInterval, force: Bool = false) -> DesktopInputMessage? {
        guard time.isFinite, let pending else { return nil }
        guard force || lastSent == nil || time - (lastSent ?? time) >= interval else { return nil }
        self.pending = nil
        lastSent = time
        return pending
    }

    /// For mixed messages, flush the latest pointer BEFORE a click/key/button.
    /// This prevents a coalesced move from arriving after its click or mouse-up.
    mutating func submit(_ message: DesktopInputMessage, at time: TimeInterval) -> [DesktopInputMessage] {
        if case .pointer = message { return offer(message, at: time).map { [$0] } ?? [] }
        return (flush(at: time, force: true).map { [$0] } ?? []) + [message]
    }

    mutating func reset() { lastSent = nil; pending = nil }
}
