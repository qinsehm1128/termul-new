import SwiftUI

/// An editor for a frozen frame. The caller owns the screenshot and decides
/// where to deliver it only after the user confirms a selection in pixels.
struct DesktopViewfinder: View {
    let frame: CGImage
    @Binding var selection: CGRect
    let onConfirm: (CGRect) -> Void
    let onCancel: () -> Void

    private var imageSize: CGSize { CGSize(width: frame.width, height: frame.height) }

    var body: some View {
        VStack(spacing: SeSpace.sm) {
            GeometryReader { geometry in
                let bounds = CGRect(origin: .zero, size: geometry.size)
                ZStack {
                    Color.black
                    Image(decorative: frame, scale: 1)
                        .resizable()
                        .scaledToFit()
                        .frame(width: bounds.width, height: bounds.height)
                    DesktopViewfinderOverlay(selection: $selection, imageSize: imageSize, bounds: bounds)
                }
                .clipped()
            }
            HStack {
                Button("Cancel", role: .cancel, action: onCancel)
                    .frame(minWidth: SeSpace.hitTarget, minHeight: SeSpace.hitTarget)
                Spacer()
                Button("Confirm") { onConfirm(DesktopShotGeometry.prepared(selection, in: imageSize)) }
                    .buttonStyle(.borderedProminent)
                    .frame(minWidth: SeSpace.hitTarget, minHeight: SeSpace.hitTarget)
            }
            .padding(.horizontal, SeSpace.lg)
        }
    }
}

/// Dimmed frame with the drag/resize selection. Coordinates are image pixels;
/// the view rect is derived through the same viewport the canvas uses.
private struct DesktopViewfinderOverlay: View {
    @Binding var selection: CGRect
    let imageSize: CGSize
    let bounds: CGRect

    @Environment(\.sePalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var origin: CGRect?

    private enum Handle: CaseIterable {
        case topLeft, top, topRight, left, right, bottomLeft, bottom, bottomRight

        var affectsLeft: Bool { self == .topLeft || self == .left || self == .bottomLeft }
        var affectsRight: Bool { self == .topRight || self == .right || self == .bottomRight }
        var affectsTop: Bool { self == .topLeft || self == .top || self == .topRight }
        var affectsBottom: Bool { self == .bottomLeft || self == .bottom || self == .bottomRight }
    }

    private var frameRect: CGRect {
        DesktopShotGeometry.viewRect(fromImage: selection, in: bounds, imageSize: imageSize)
    }

    var body: some View {
        ZStack {
            // Swallows drags that miss a handle, so the canvas can never pan the
            // frame while the selection is being edited.
            Rectangle()
                .fill(Color.clear)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0))
                .accessibilityHidden(true)

            Path { path in
                path.addRect(bounds)
                path.addRect(frameRect)
            }
            .fill(Color.black.opacity(0.45), style: FillStyle(eoFill: true))
            .allowsHitTesting(false)

            Path { path in
                path.addRect(frameRect)
            }
            .stroke(palette.accent, lineWidth: 1.5)
            .shadow(color: palette.accentSubtle, radius: 3)
            .allowsHitTesting(false)

            Rectangle()
                .fill(Color.clear)
                .frame(width: max(frameRect.width, 1), height: max(frameRect.height, 1))
                .position(x: frameRect.midX, y: frameRect.midY)
                .contentShape(Rectangle())
                .gesture(moveGesture)

            ForEach(Array(Handle.allCases.enumerated()), id: \.offset) { _, handle in
                handleView(handle)
            }
        }
        .animation(reduceMotion ? nil : SeNocturneMotion.quick, value: frameRect)
    }

    private func handleView(_ handle: Handle) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(palette.accent)
                .frame(width: 14, height: 14)
                .overlay {
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .stroke(palette.canvas, lineWidth: 1)
                }
        }
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
        .position(handlePoint(handle))
        .gesture(resizeGesture(handle))
        .accessibilityHidden(true)
    }

    private func handlePoint(_ handle: Handle) -> CGPoint {
        switch handle {
        case .topLeft: CGPoint(x: frameRect.minX, y: frameRect.minY)
        case .top: CGPoint(x: frameRect.midX, y: frameRect.minY)
        case .topRight: CGPoint(x: frameRect.maxX, y: frameRect.minY)
        case .left: CGPoint(x: frameRect.minX, y: frameRect.midY)
        case .right: CGPoint(x: frameRect.maxX, y: frameRect.midY)
        case .bottomLeft: CGPoint(x: frameRect.minX, y: frameRect.maxY)
        case .bottom: CGPoint(x: frameRect.midX, y: frameRect.maxY)
        case .bottomRight: CGPoint(x: frameRect.maxX, y: frameRect.maxY)
        }
    }

    private var moveGesture: some Gesture {
        DragGesture(minimumDistance: 1)
            .onChanged { value in
                if origin == nil {
                    origin = selection
                }
                guard let origin else { return }
                let delta = imageDelta(value.translation)
                selection = DesktopShotGeometry.prepared(
                    origin.offsetBy(dx: delta.width, dy: delta.height),
                    in: imageSize
                )
            }
            .onEnded { _ in
                origin = nil
            }
    }

    private func resizeGesture(_ handle: Handle) -> some Gesture {
        DragGesture(minimumDistance: 1)
            .onChanged { value in
                if origin == nil {
                    origin = selection
                }
                guard let origin else { return }
                selection = resized(origin, handle: handle, by: imageDelta(value.translation))
            }
            .onEnded { _ in
                origin = nil
            }
    }

    private func imageDelta(_ translation: CGSize) -> CGSize {
        let frame = DesktopShotGeometry.imageFrame(in: bounds, imageSize: imageSize)
        guard frame.width > 0, frame.height > 0,
              imageSize.width > 0, imageSize.height > 0 else { return .zero }
        return CGSize(
            width: translation.width / frame.width * imageSize.width,
            height: translation.height / frame.height * imageSize.height
        )
    }

    private func resized(_ start: CGRect, handle: Handle, by delta: CGSize) -> CGRect {
        var minX = start.minX
        var maxX = start.maxX
        var minY = start.minY
        var maxY = start.maxY

        if handle.affectsLeft { minX += delta.width }
        if handle.affectsRight { maxX += delta.width }
        if handle.affectsTop { minY += delta.height }
        if handle.affectsBottom { maxY += delta.height }

        let minSide = DesktopShotGeometry.minSide(for: imageSize)
        if maxX - minX < minSide {
            if handle.affectsLeft {
                minX = maxX - minSide
            } else {
                maxX = minX + minSide
            }
        }
        if maxY - minY < minSide {
            if handle.affectsTop {
                minY = maxY - minSide
            } else {
                maxY = minY + minSide
            }
        }
        return DesktopShotGeometry.prepared(
            CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY),
            in: imageSize
        )
    }
}
