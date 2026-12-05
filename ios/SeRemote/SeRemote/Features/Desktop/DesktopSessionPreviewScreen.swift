#if DEBUG
import SwiftUI
import UIKit

/// DEBUG-only visual fixture for the remote-control session screen.
///
/// It renders the real `DesktopFeatureView` inside a connected shell with a
/// deterministic fake host, so the layout can be screenshotted with
/// `xcrun simctl io booted screenshot` without a paired Mac:
///
///     xcrun simctl launch booted <bundle> -SeSessionPreview -SeSessionState viewing
///
/// `-SeSessionState` is one of `viewing` (no control), `controlling` (control
/// on, feed streaming) or `connecting` (no frames yet).
struct DesktopSessionPreviewScreen: View {
    @State private var session: WorkspaceSession
    @State private var settings: AppSettings
    @State private var store = ConnectionStore()
    @State private var navigation = ShellNavigationState()
    private let link: RemoteLink
    private let scenario: Scenario

    enum Scenario: String {
        case viewing, controlling, connecting
    }

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        let raw = arguments.firstIndex(of: "-SeSessionState")
            .flatMap { index in arguments.indices.contains(index + 1) ? arguments[index + 1] : nil }
        let scenario = Scenario(rawValue: raw ?? "") ?? .viewing
        self.scenario = scenario
        let url = URL(string: "http://127.0.0.1:53239/preview")!
        link = RemoteLink(title: "studio-m4", accessURL: url, bearer: "preview")
        _settings = State(initialValue: AppSettings(defaults: .standard))
        _session = State(initialValue: WorkspaceSession(accessURL: url, bearer: "preview"))
        var navigation = ShellNavigationState()
        navigation.select(.remoteControl)
        navigation.remoteShowsSession = true
        _navigation = State(initialValue: navigation)
    }

    static var isRequested: Bool {
        ProcessInfo.processInfo.arguments.contains("-SeSessionPreview")
    }

    var body: some View {
        ConnectedShellScreen(
            session: session,
            store: store,
            link: link,
            navigation: $navigation,
            onOpenSettings: {}
        )
        .environment(settings)
        .environment(\.remoteDeviceLink, link)
        .environment(\.locale, settings.locale)
        // The prototype and the taskbook are the night theme; never inherit a
        // light simulator appearance, or the palette comparison is meaningless.
        // The app root owns `preferredColorScheme`, so pin both the resolved
        // Nocturne mode and the scheme on this subtree.
        .seThemeMode(.night)
        .environment(\.colorScheme, .dark)
        .preferredColorScheme(.dark)
        .task { await DesktopSessionPreviewSeed.apply(scenario, to: session) }
    }
}

/// Seeds the socket's observable state for a deterministic screenshot. The
/// socket's setters are `private(set)`; this is a DEBUG-only fixture, so it
/// drives the same public transitions the app uses rather than poking storage.
@MainActor
enum DesktopSessionPreviewSeed {
    static func apply(_ scenario: DesktopSessionPreviewScreen.Scenario, to session: WorkspaceSession) async {
        let socket = session.desktopSocket
        // Mount the session page without a host handshake.
        session.setPreviewDesktopSupported(true)
        session.phase = .connected
        socket.setPreviewVisible(true)
        socket.setPreviewFrame(seedFrame())
        socket.setPreviewDisplays([
            DesktopDisplay(id: "1", name: "Display #410", pixelWidth: 1920, pixelHeight: 1200,
                           scale: 1, originX: 0, originY: 0, isPrimary: true),
            DesktopDisplay(id: "2", name: "Studio Display", pixelWidth: 1920, pixelHeight: 1080,
                           scale: 2, originX: 1920, originY: 0, isPrimary: false),
        ])
        socket.setPreviewInfo(DesktopInfo(
            supported: true, viewEnabled: true, controlEnabled: scenario != .connecting,
            permissions: .init(screenRecording: true, accessibility: scenario != .connecting),
            displays: [], codecs: ["jpeg"], streamFeatures: nil, desktopCapsVersion: 1,
            hostState: nil, wakeTarget: nil))
        socket.setPreviewCapabilities(DesktopCapabilities.Model.offered)
        socket.setPreviewState(scenario == .connecting ? .connecting : .streaming)
        if scenario == .controlling {
            // The view's `canEnableControl` observer relinquishes control when
            // the gate flips during first layout; arm it on the next runloop so
            // the screenshot shows the real post-layout state.
            await Task.yield()
            socket.setControlActive(true)
        }
    }

    /// A deterministic desktop frame: dark canvas with a readable title bar so
    /// screenshots show the feed is actually rendering inside its 18 pt clip.
    static func seedFrame() -> DesktopRenderedFrame {
        let size = CGSize(width: 1920, height: 1200)
        let renderer = UIGraphicsImageRenderer(size: size)
        let image = renderer.image { context in
            UIColor(red: 0.08, green: 0.07, blue: 0.10, alpha: 1).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            UIColor(red: 0.14, green: 0.12, blue: 0.18, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: size.width, height: 120))
            let text = "claude — ~/code/termul — studio-m4"
            text.draw(at: CGPoint(x: 60, y: 40), withAttributes: [
                .font: UIFont.monospacedSystemFont(ofSize: 44, weight: .medium),
                .foregroundColor: UIColor(red: 0.81, green: 0.78, blue: 0.89, alpha: 1),
            ])
            let body = "❯ claude\n● Reading paste.ts\n● Clipboard image is dropped."
            body.draw(in: CGRect(x: 80, y: 240, width: 1700, height: 700), withAttributes: [
                .font: UIFont.monospacedSystemFont(ofSize: 40, weight: .regular),
                .foregroundColor: UIColor(red: 0.69, green: 0.66, blue: 0.79, alpha: 1),
            ])
        }
        return .image(image.cgImage!)
    }
}
#endif
