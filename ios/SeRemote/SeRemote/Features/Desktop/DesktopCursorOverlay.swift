import Foundation
import SwiftUI

/// Lock-free single-value box for the nonisolated transport queue.
nonisolated final class DesktopAtomicBox<Value: Sendable & Equatable>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value

    init(_ value: Value) { self.value = value }

    func load() -> Value { lock.withLock { value } }

    func store(_ newValue: Value) { lock.withLock { value = newValue } }
}

/// Sequencing for `0x17` cursor datagrams (T15). A sample is accepted only when
/// its epoch is the one bound to the current stream (`meta.cursorEpoch`) and its
/// sequence is newer than the last accepted one in that epoch; everything else
/// is a stale or reordered sample and must never move the overlay.
///
/// A lock-guarded reference type: the transport queue calls `accept`, the main
/// actor calls `reset`, and both must see the same sequence state.
nonisolated final class DesktopCursorTracker: @unchecked Sendable {
    nonisolated struct Sample: Equatable, Sendable {
        let epoch: UInt32
        let seq: UInt32
        let u: Double
        let v: Double
        let visible: Bool
        let shape: SeDesktopCursorPacket.Shape
        /// Monotonic clock seconds the sample was accepted; staleness is judged
        /// against this, never against the host's clock.
        let acceptedAt: TimeInterval
    }

    private let lock = NSLock()
    private var epoch: UInt32?
    private var lastSeq: UInt32?

    var currentEpoch: UInt32? { lock.withLock { epoch } }
    var currentSeq: UInt32? { lock.withLock { lastSeq } }

    /// Same serial-number arithmetic as the video reassembler so a `u32`
    /// wraparound at 4 G samples does not freeze the overlay.
    private static func isNewer(_ candidate: UInt32, than current: UInt32) -> Bool {
        candidate != current && candidate &- current != 0 && (candidate &- current) < UInt32.max / 2
    }

    /// Feeds one datagram. `expectedEpoch` is the epoch published in `meta`;
    /// `nil` accepts any epoch (used before the first `meta`).
    func accept(
        _ packet: SeDesktopCursorPacket,
        expectedEpoch: UInt32?,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Sample? {
        lock.withLock {
            if let expectedEpoch, packet.epoch != expectedEpoch { return nil }
            if epoch != packet.epoch {
                epoch = packet.epoch
                lastSeq = nil
            }
            if let lastSeq, !Self.isNewer(packet.seq, than: lastSeq) { return nil }
            lastSeq = packet.seq
            return Sample(epoch: packet.epoch, seq: packet.seq, u: packet.u, v: packet.v,
                          visible: packet.visible, shape: packet.shape, acceptedAt: now)
        }
    }

    /// A sample older than this is treated as "no cursor" and the overlay hides.
    static let staleAfter: TimeInterval = 0.5

    static func isStale(_ sample: Sample, now: TimeInterval) -> Bool {
        !(now >= sample.acceptedAt) || now - sample.acceptedAt > staleAfter
    }

    func reset() {
        lock.withLock {
            epoch = nil
            lastSeq = nil
        }
    }
}

/// Decodes `cursor_state.shape` strings (T6 reliable path) into the same shape
/// enum the datagram path uses, so one overlay draws both.
nonisolated enum DesktopCursorShapeName {
    static let ordered: [String] = [
        "arrow", "iBeam", "crosshair", "pointingHand", "openHand",
        "closedHand", "resizeHorizontal", "resizeVertical",
    ]

    static func shape(fromWire name: String) -> SeDesktopCursorPacket.Shape {
        let index = ordered.firstIndex(of: name) ?? 0
        return SeDesktopCursorPacket.Shape(rawValue: UInt8(index)) ?? .arrow
    }
}

// MARK: - Overlay (T15)

/// Draws the host's own cursor (shape + position from `0x17` datagrams, or
/// the reliable `cursor_state` sample when the datagram path is unavailable)
/// above the feed. Only used while `separateV1` is negotiated: the host then
/// captures video *without* the cursor, so one overlay here is the only cursor.
struct DesktopCursorOverlay: View {
    /// Normalized position in 0...1 and the shape to draw.
    let sample: DesktopCursorTracker.Sample?
    /// The rendered image rect inside the canvas (already fit/fill/zoom/pan).
    let imageRect: CGRect
    /// The canvas bounds; the overlay is clamped inside the image rect.
    let bounds: CGRect
    /// Magnification of the loupe so the cursor matches the zoomed pixels.
    var loupeScale: CGFloat = 1
    var isVisible: Bool = true

    var body: some View {
        if let sample, isVisible, sample.visible, imageRect.width > 0, imageRect.height > 0 {
            let x = imageRect.minX + CGFloat(sample.u) * imageRect.width
            let y = imageRect.minY + CGFloat(sample.v) * imageRect.height
            // Clamp inside the feed so a pointer at an edge never draws outside.
            let clampedX = min(max(x, imageRect.minX), imageRect.maxX)
            let clampedY = min(max(y, imageRect.minY), imageRect.maxY)
            DesktopCursorGlyph(shape: sample.shape)
                .scaleEffect(loupeScale)
                .position(x: clampedX, y: clampedY)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

/// Vector glyphs for the eight frozen cursor shapes. Each is drawn with its
/// hotspot at the view origin (tip for arrow/hand, center for crosshair/resize).
struct DesktopCursorGlyph: View {
    let shape: SeDesktopCursorPacket.Shape

    var body: some View {
        switch shape {
        case .arrow:
            Image(systemName: "arrowtriangle.up.fill")
                .font(.system(size: 16, weight: .regular))
                .rotationEffect(.degrees(30))
                .offset(x: 7, y: 9)
                .foregroundStyle(.white)
                .shadow(color: .black.opacity(0.85), radius: 1, x: 0, y: 0.5)
        case .iBeam:
            RoundedRectangle(cornerRadius: 1).fill(.white).frame(width: 2, height: 16)
                .overlay(alignment: .top) { RoundedRectangle(cornerRadius: 1).fill(.white).frame(width: 8, height: 2) }
                .overlay(alignment: .bottom) { RoundedRectangle(cornerRadius: 1).fill(.white).frame(width: 8, height: 2) }
                .shadow(color: .black.opacity(0.85), radius: 1)
        case .crosshair:
            CrosshairGlyph().stroke(.white, lineWidth: 1.5).frame(width: 18, height: 18)
                .shadow(color: .black.opacity(0.85), radius: 1)
        case .pointingHand:
            Image(systemName: "hand.point.up.fill")
                .font(.system(size: 16)).foregroundStyle(.white)
                .shadow(color: .black.opacity(0.85), radius: 1)
        case .openHand:
            Image(systemName: "hand.raise.fill")
                .font(.system(size: 16)).foregroundStyle(.white)
                .shadow(color: .black.opacity(0.85), radius: 1)
        case .closedHand:
            Image(systemName: "hand.draw.fill")
                .font(.system(size: 16)).foregroundStyle(.white)
                .shadow(color: .black.opacity(0.85), radius: 1)
        case .resizeHorizontal:
            Image(systemName: "arrow.left.and.right")
                .font(.system(size: 14, weight: .semibold)).foregroundStyle(.white)
                .shadow(color: .black.opacity(0.85), radius: 1)
        case .resizeVertical:
            Image(systemName: "arrow.up.and.down")
                .font(.system(size: 14, weight: .semibold)).foregroundStyle(.white)
                .shadow(color: .black.opacity(0.85), radius: 1)
        }
    }
}

private nonisolated struct CrosshairGlyph: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.midX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
        path.move(to: CGPoint(x: rect.minX, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        return path
    }
}
