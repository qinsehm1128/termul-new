import SwiftUI
import UIKit

/// Screenshot → choose-window flow (T8 / prototype 03).
///
/// Input is one frozen frame (full screen or the session's latest full frame).
/// Step 1 lets the user crop it with the shared viewfinder; step 2 encodes a
/// PNG within the frozen limits and opens the target picker. A failed send
/// keeps the preview so the user can re-pick; nothing is ever redirected.
struct DesktopShotFlow: View {
    let session: WorkspaceSession
    let socket: DesktopSocket
    let image: UIImage
    let onClose: () -> Void

    init(session: WorkspaceSession, socket: DesktopSocket, image: UIImage, onClose: @escaping () -> Void) {
        self.session = session
        self.socket = socket
        self.image = image
        self.onClose = onClose
    }

    var body: some View {
        DesktopShotFlowBody(
            frame: image.cgImage,
            sourceSize: image.size,
            session: session,
            socket: socket,
            onClose: onClose
        )
    }
}

private struct DesktopShotFlowBody: View {
    let frame: CGImage?
    let sourceSize: CGSize
    let session: WorkspaceSession
    let socket: DesktopSocket
    let onClose: () -> Void

    private enum Step: Equatable {
        case crop
        case pick(DesktopShotPNGEncoder.Output)
    }

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme
    @State private var step: Step = .crop
    @State private var selection: CGRect = .zero
    @State private var encoding = false
    @State private var encodeFailed = false
    @State private var shareURL: URL?

    private var pixelSize: CGSize {
        guard let frame else { return .zero }
        return CGSize(width: frame.width, height: frame.height)
    }

    /// The workbench terminal the picker preselects, read live so a terminal
    /// that exited since the capture is not preselected any more.
    private var currentTerminalID: String? { session.terminals.activeId }

    var body: some View {
        Group {
            switch step {
            case .crop:
                cropStep
            case let .pick(png):
                DesktopShotTargetPicker(
                    session: session,
                    socket: socket,
                    png: png,
                    currentTerminalID: currentTerminalID,
                    onDone: { _ in onClose() },
                    onReselect: { step = .crop }
                )
            }
        }
        .background(theme.sheetSurface)
        .foregroundStyle(palette.ink)
        .sheet(item: Binding(get: { shareURL.map(DesktopShotFlowShareItem.init) }, set: { _ in shareURL = nil })) { item in
            DesktopShotFlowShareSheet(url: item.url)
        }
        .onAppear {
            guard selection == .zero else { return }
            selection = DesktopShotGeometry.defaultSelection(in: pixelSize)
        }
    }

    private var cropStep: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                SeIconButton(icon: .close, accessibilityLabel: String(localized: "Cancel screenshot"), size: 34) { onClose() }
                VStack(alignment: .leading, spacing: 2) {
                    Text(String(localized: "Crop to send"))
                        .font(SeNocturneType.font(17, weight: .semibold))
                        .foregroundStyle(palette.ink)
                    Text(String(localized: "Sent as PNG. Never saved to Photos."))
                        .font(SeNocturneType.font(9, mono: true))
                        .foregroundStyle(palette.inkTertiary)
                }
                Spacer(minLength: 0)
                Button {
                    selection = CGRect(origin: .zero, size: pixelSize)
                } label: {
                    Text(String(localized: "Full screen"))
                        .font(SeNocturneType.font(11, mono: true))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(minWidth: SeSpace.hitTarget, minHeight: SeSpace.hitTarget)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Use the full frame"))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)

            if let frame {
                DesktopViewfinder(frame: frame, selection: $selection, onConfirm: { _ in confirmCrop() }, onCancel: { onClose() })
                    .padding(.horizontal, 12)
            } else {
                ContentUnavailableView(String(localized: "No frame to send"), systemImage: "rectangle.slash")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }

            VStack(spacing: 8) {
                if encodeFailed {
                    SeErrorBanner(message: String(localized: "The screenshot could not be encoded. Try a smaller region."))
                }
                Text(cropMetaLabel)
                    .font(SeNocturneType.font(9, mono: true))
                    .foregroundStyle(palette.inkTertiary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                SeSolidButton(title: String(localized: "Choose window"), icon: .viewfinder) { confirmCrop() }
                    .disabled(encoding)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(theme.barSurface)
        }
    }

    private var cropMetaLabel: String {
        let prepared = DesktopShotGeometry.prepared(selection, in: pixelSize)
        return "\(Int(prepared.width)) × \(Int(prepared.height)) · PNG"
    }

    private func confirmCrop() {
        guard let frame, !encoding else { return }
        let rect = DesktopShotGeometry.prepared(selection, in: pixelSize)
        encoding = true
        encodeFailed = false
        let box = SendableFrame(frame)
        Task { @MainActor in
            let encoded = await Task.detached(priority: .userInitiated) { () -> DesktopShotPNGEncoder.Output? in
                let cropped = DesktopShotCropper.crop(box.image, to: rect) ?? box.image
                return DesktopShotPNGEncoder.encode(cropped)
            }.value
            encoding = false
            if let encoded {
                step = .pick(encoded)
            } else {
                encodeFailed = true
            }
        }
    }
}

/// Carries an immutable `CGImage` into the detached encode task.
private struct SendableFrame: @unchecked Sendable {
    let image: CGImage
    init(_ image: CGImage) { self.image = image }
}

private struct DesktopShotFlowShareItem: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

private struct DesktopShotFlowShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
