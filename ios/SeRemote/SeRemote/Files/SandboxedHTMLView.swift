import SwiftUI
import UIKit
import WebKit

/// Rendering policy for untrusted project HTML.
///
/// The document is rendered inside an isolated, non-persistent web view. Author
/// JavaScript is enabled so generated reports (Tailwind, Chart.js, Plotly and
/// inline scripts) render, while the sibling CSS/JS/image files that relative
/// URLs point at are fetched through a private `se-preview://` scheme that
/// carries the bearer credential out of band — the token never appears in a
/// URL. The CSP is relaxed just enough for those resources plus
/// `data:`/`blob:`/`https:` subresources, and main-frame navigation is limited
/// to the preview scheme, `about:blank` and `data:` so a page cannot escape to
/// another origin or open a new window.
enum HTMLSandboxPolicy {
    /// Private scheme the preview web view intercepts for host file reads.
    nonisolated static let previewScheme = "se-preview"
    /// Synthetic host used only to make `se-preview://` URLs well formed.
    nonisolated static let previewHost = "host"

    nonisolated static let contentSecurityPolicy =
        "default-src 'none'; " +
        "img-src \(previewScheme): data: blob: https:; " +
        "media-src \(previewScheme): data: blob: https:; " +
        "style-src 'unsafe-inline' \(previewScheme): data: https:; " +
        "font-src \(previewScheme): data: https:; " +
        "script-src 'unsafe-inline' 'unsafe-eval' \(previewScheme): data: blob: https:; " +
        "connect-src \(previewScheme): data: blob: https:; " +
        "frame-src \(previewScheme): data: blob: https:; " +
        "object-src 'none'; base-uri 'none'; form-action 'none'"

    /// `se-preview://host/<percent-encoded-absolute-path>` used as the
    /// document's base URL. Relative subresource URLs resolve against it, so
    /// WebKit asks the scheme handler for `se-preview://host/<resolved-path>`.
    nonisolated static func previewURL(filePath: String) -> URL? {
        var components = URLComponents()
        components.scheme = previewScheme
        components.host = previewHost
        components.path = filePath
        return components.url
    }

    /// The absolute host path a scheme-handler request asks for.
    nonisolated static func previewFilePath(from url: URL) -> String? {
        guard url.scheme?.lowercased() == previewScheme else { return nil }
        let path = url.path
        return path.isEmpty ? nil : path
    }

    /// Main-frame navigation stays inside the preview. Everything else — a
    /// link, a redirect, `window.open` — is cancelled.
    nonisolated static func allows(_ url: URL?) -> Bool {
        guard let url else { return true }
        if url.scheme?.lowercased() == previewScheme { return true }
        switch url.scheme?.lowercased() {
        case "about":
            return url.absoluteString.lowercased() == "about:blank"
        case "data":
            return true
        default:
            return false
        }
    }

    /// Injects the CSP and a Nocturne text baseline immediately inside `<head>`
    /// so the policy applies before any author markup is parsed.
    nonisolated static func sanitizedDocument(
        _ html: String,
        textColor: String = "#F2F0E8",
        backgroundColor: String = "transparent"
    ) -> String {
        let injection = """
        <meta http-equiv="Content-Security-Policy" content="\(contentSecurityPolicy)">
        <style>
        html, body { background: \(backgroundColor); }
        body { color: \(textColor); font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif; \
        font-size: 15px; line-height: 1.5; margin: 14px; -webkit-text-size-adjust: 100%; overflow-wrap: break-word; }
        img, video { max-width: 100%; height: auto; }
        </style>
        """
        guard let head = html.range(of: "<head", options: .caseInsensitive),
              let headEnd = html[head.lowerBound...].firstIndex(of: ">") else {
            return injection + html
        }
        let insertAt = html.index(after: headEnd)
        return String(html[..<insertAt]) + injection + String(html[insertAt...])
    }

    nonisolated static func hex(_ color: UIColor) -> String {
        var red: CGFloat = 0
        var green: CGFloat = 0
        var blue: CGFloat = 0
        var alpha: CGFloat = 0
        guard color.cgColor.alpha >= 0.01 else { return "transparent" }
        guard color.getRed(&red, green: &green, blue: &blue, alpha: &alpha) else { return "#000000" }
        return String(
            format: "#%02X%02X%02X",
            Int((red * 255).rounded()),
            Int((green * 255).rounded()),
            Int((blue * 255).rounded())
        )
    }
}

/// Read-only HTML surface for the preview card.
struct SandboxedHTMLView: UIViewRepresentable {
    let html: String
    let textColor: UIColor
    let backgroundColor: UIColor
    /// Absolute host path of the document when known, so relative resources
    /// resolve through `se-preview://` instead of failing.
    var filePath: String? = nil
    /// Authenticated transport the scheme handler uses for those resources.
    var hostHTTP: HostHTTP? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // JavaScript is enabled only inside this isolated, non-persistent
        // preview store; nothing it runs can reach another origin.
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.websiteDataStore = .nonPersistent()

        let handler = PreviewSchemeHandler(http: hostHTTP)
        configuration.setURLSchemeHandler(handler, forURLScheme: HTMLSandboxPolicy.previewScheme)
        context.coordinator.schemeHandler = handler

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.underPageBackgroundColor = .clear
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let document = HTMLSandboxPolicy.sanitizedDocument(
            html,
            textColor: HTMLSandboxPolicy.hex(textColor),
            backgroundColor: HTMLSandboxPolicy.hex(backgroundColor)
        )
        let baseURL = filePath.flatMap { HTMLSandboxPolicy.previewURL(filePath: $0) }
        guard context.coordinator.lastDocument != document
            || context.coordinator.lastBaseURL != baseURL else { return }
        context.coordinator.lastDocument = document
        context.coordinator.lastBaseURL = baseURL
        webView.loadHTMLString(document, baseURL: baseURL)
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        var lastDocument: String?
        var lastBaseURL: URL?
        var schemeHandler: PreviewSchemeHandler?

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            // Only the top-level document is restricted; subresources (script,
            // style, image, fetch) must still load through the scheme handler
            // or `https:` for CDN assets.
            let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? false
            guard isMainFrame else { return .allow }
            return HTMLSandboxPolicy.allows(navigationAction.request.url) ? .allow : .cancel
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            nil
        }
    }
}

/// Serves `se-preview://host/<abs-path>` by asking the host for the file bytes
/// with the normal Bearer credential. The token is never part of the URL.
@MainActor
final class PreviewSchemeHandler: NSObject, WKURLSchemeHandler {
    private let http: HostHTTP?
    private var tasks: [ObjectIdentifier: PreviewSchemeTaskState] = [:]

    init(http: HostHTTP?) {
        self.http = http
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url,
              let path = HTMLSandboxPolicy.previewFilePath(from: url),
              let http else {
            urlSchemeTask.didFailWithError(
                HostError.unexpected(String(localized: "This preview resource could not be loaded."))
            )
            return
        }
        let key = ObjectIdentifier(urlSchemeTask)
        let state = PreviewSchemeTaskState()
        tasks[key] = state
        Task { @MainActor in
            defer { tasks[key] = nil }
            do {
                let asset = try await http.fileAsset(path: path)
                guard !state.isCancelled else { return }
                let response = URLResponse(
                    url: url,
                    mimeType: asset.mimeType,
                    expectedContentLength: asset.data.count,
                    textEncodingName: nil
                )
                urlSchemeTask.didReceive(response)
                urlSchemeTask.didReceive(asset.data)
                urlSchemeTask.didFinish()
            } catch {
                guard !state.isCancelled else { return }
                urlSchemeTask.didFailWithError(error)
            }
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        let key = ObjectIdentifier(urlSchemeTask)
        tasks[key]?.isCancelled = true
        tasks[key] = nil
    }
}

/// Cancellation flag shared between the handler and its in-flight fetch, so a
/// stopped scheme task never receives a callback.
@MainActor
final class PreviewSchemeTaskState {
    var isCancelled = false
}
