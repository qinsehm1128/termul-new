import Foundation
import Observation
import UIKit
import WebKit

/// Shell-lifetime cache of the one `WKWebView` that renders the host's
/// remote-access plugin app.
///
/// The web view is created once per `(origin, token)` and then re-attached to
/// whatever `PluginWebView` is on screen, so switching tabs, presenting a
/// sheet, or returning from the Home Screen never reloads the page, never runs
/// a second `openWebSession`, and never loses the SPA's scroll/chat state.
///
/// The configuration stays `.nonPersistent()`: nothing is written to disk, yet
/// the DOM, JS heap, `sessionStorage` and WebSockets live in RAM for the whole
/// connected session because this store keeps the instance alive.
@MainActor
@Observable
final class PluginWebViewStore {
    /// The credential/origin pair the retained web view was built for.
    struct Key: Hashable, Sendable {
        let origin: URL
        let token: String
    }

    /// The page script posts its current SPA route here.
    static let routeHandlerName = "seRoute"

    /// The origin/token currently backing `webView`.
    private(set) var key: Key?
    /// The last route the renderer reported, always at least `/plugins`.
    private(set) var currentRoute = PluginBrowserPolicy.pluginsRoute

    var progress: Double = 0
    var isLoading = false
    var loadFailed = false

    @ObservationIgnored private(set) var webView: WKWebView?
    @ObservationIgnored private var coordinator: PluginWebViewCoordinator?

    /// The route to return to after a process termination or an explicit
    /// refresh: `/plugins` until the user opens a specific plugin view.
    var lastPluginRoute: String { currentRoute }

    /// Whether the web view is showing a plugin view rather than the list.
    var isInsidePlugin: Bool { currentRoute != PluginBrowserPolicy.pluginsRoute }

    /// Title for the compact top bar: the plugin list name, or the plugin
    /// view's own slug (e.g. `qin-board` -> "Qin Board").
    var routeTitle: String {
        guard isInsidePlugin else { return String(localized: "Plugins") }
        let components = currentRoute.split(separator: "/").map(String.init)
        let slug: String? = {
            if let views = components.lastIndex(of: "views"), views + 1 < components.count {
                return components[views + 1]
            }
            return components.last
        }()
        guard let slug, !slug.isEmpty else { return String(localized: "Plugins") }
        return slug
            .split(separator: "-")
            .map { String($0.prefix(1)).uppercased() + String($0.dropFirst()) }
            .joined(separator: " ")
    }

    // MARK: - Lifecycle

    /// Attach (or reuse) the web view for this credential. A different origin
    /// or token tears the old page down and builds a fresh one on the plugin
    /// list, so a re-paired bearer never reuses the rejected page.
    @discardableResult
    func webView(origin: URL, token: String, loadsOnCreation: Bool = true) -> WKWebView {
        let requested = Key(origin: origin, token: token)
        if let webView, key == requested { return webView }

        reset()
        key = requested
        let webView = makeWebView()
        self.webView = webView
        if loadsOnCreation { loadBootstrap(route: PluginBrowserPolicy.pluginsRoute) }
        return webView
    }

    /// Explicit user reload: re-bootstrap with the latest token and return to
    /// the route the user is on. The web view instance is kept.
    func reload() {
        loadBootstrap(route: currentRoute)
    }

    /// One tap back to the plugin list, staying on the same web view.
    func returnToPluginsHome() {
        loadBootstrap(route: PluginBrowserPolicy.pluginsRoute)
    }

    /// The app came back from the Home Screen. A healthy page is left exactly
    /// as it is and only receives a wake-up event; a blank or dead page is
    /// silently re-bootstrapped on the last route.
    func handleForegroundResume() {
        guard let webView, key != nil else { return }
        let blank = webView.url == nil || webView.url?.absoluteString == "about:blank"
        if blank || loadFailed {
            loadBootstrap(route: currentRoute)
            return
        }
        webView.evaluateJavaScript("window.dispatchEvent(new Event('se:app-resume'));")
    }

    /// iOS reclaimed the WebContent process while the app was backgrounded.
    /// The DOM is gone, so re-bootstrap with the same credential and the last
    /// plugin route (e.g. `qin-board`) instead of dropping the user on the list.
    func recoverAfterProcessTermination() {
        loadBootstrap(route: currentRoute)
    }

    // MARK: - Route tracking

    /// Record a route reported by the page script or a finished navigation.
    func record(route raw: String) {
        currentRoute = PluginBrowserPolicy.sanitizedRoute(raw)
    }

    func record(url: URL?) {
        guard let url else { return }
        // The bootstrap URL carries its route in the credential fragment.
        if let fragment = url.fragment, fragment.hasPrefix("access_token="),
           let pair = fragment.split(separator: "&").first(where: { $0.hasPrefix("route=") }) {
            record(route: String(pair.dropFirst("route=".count)))
            return
        }
        var raw = url.path
        if let fragment = url.fragment, !fragment.isEmpty { raw += "#\(fragment)" }
        record(route: raw)
    }

    // MARK: - Navigation decisions

    /// `PluginBrowserPolicy.decide` against the credential's origin.
    func decide(url: URL?, isMainFrame: Bool) -> PluginBrowserPolicy.Decision {
        guard let origin = key?.origin else { return .cancel }
        return PluginBrowserPolicy.decide(url: url, isMainFrame: isMainFrame, origin: origin)
    }

    /// Match the web view's chrome to the active palette.
    func apply(backgroundColor: UIColor) {
        guard let webView else { return }
        webView.isOpaque = false
        webView.backgroundColor = backgroundColor
        webView.scrollView.backgroundColor = backgroundColor
        webView.underPageBackgroundColor = backgroundColor
    }

    // MARK: - Private

    private func loadBootstrap(route: String) {
        guard let key,
              let url = PluginBrowserPolicy.bootstrapURL(origin: key.origin, token: key.token, route: route)
        else { return }
        currentRoute = PluginBrowserPolicy.sanitizedRoute(route)
        loadFailed = false
        progress = 0
        isLoading = true
        webView?.load(URLRequest(url: url))
    }

    private func makeWebView() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.allowsInlineMediaPlayback = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.addUserScript(
            WKUserScript(source: Self.routeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )

        let coordinator = PluginWebViewCoordinator(store: self)
        configuration.userContentController.add(coordinator, name: Self.routeHandlerName)

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = coordinator
        webView.uiDelegate = coordinator
        webView.isOpaque = false
        webView.allowsBackForwardNavigationGestures = false
        self.coordinator = coordinator
        coordinator.observe(webView)
        return webView
    }

    private func reset() {
        if let webView {
            webView.stopLoading()
            webView.navigationDelegate = nil
            webView.uiDelegate = nil
            webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.routeHandlerName)
            webView.removeFromSuperview()
        }
        webView = nil
        coordinator = nil
        key = nil
        currentRoute = PluginBrowserPolicy.pluginsRoute
        progress = 0
        isLoading = false
        loadFailed = false
    }

    /// Reports the SPA's route on load and on every history change. Only the
    /// main frame posts, so sandboxed plugin iframes cannot hijack the route.
    private static let routeScript = """
    (function () {
      function seReportRoute() {
        try {
          window.webkit.messageHandlers.\(routeHandlerName).postMessage(
            location.pathname + location.search + location.hash
          );
        } catch (error) {}
      }
      function wrap(name) {
        var original = history[name];
        if (typeof original !== 'function') { return; }
        history[name] = function () {
          var result = original.apply(this, arguments);
          seReportRoute();
          return result;
        };
      }
      wrap('pushState');
      wrap('replaceState');
      window.addEventListener('popstate', seReportRoute);
      window.addEventListener('hashchange', seReportRoute);
      document.addEventListener('DOMContentLoaded', seReportRoute);
      window.addEventListener('load', seReportRoute);
    })();
    """
}

/// A view identity that changes when the credential rotates, without carrying
/// the bearer itself into SwiftUI's identity tree.
struct PluginWebViewIdentity: Hashable {
    let origin: URL
    let tokenFingerprint: String

    init(origin: URL, token: String) {
        self.origin = origin
        self.tokenFingerprint = PluginBrowserPolicy.tokenFingerprint(token)
    }
}

/// Owns the delegate callbacks for exactly one web view instance.
@MainActor
private final class PluginWebViewCoordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    weak var store: PluginWebViewStore?
    private var observations: [NSKeyValueObservation] = []

    init(store: PluginWebViewStore) {
        self.store = store
    }

    func observe(_ webView: WKWebView) {
        observations = [
            webView.observe(\.estimatedProgress, options: [.new]) { [weak self] _, change in
                guard let value = change.newValue else { return }
                Task { @MainActor [weak self] in self?.store?.progress = value }
            },
            webView.observe(\.isLoading, options: [.new]) { [weak self] _, change in
                guard let value = change.newValue else { return }
                Task { @MainActor [weak self] in self?.store?.isLoading = value }
            },
        ]
    }

    // MARK: - Navigation

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? false
        switch store?.decide(url: navigationAction.request.url, isMainFrame: isMainFrame) ?? .cancel {
        case .allow:
            return .allow
        case .openExternally(let url):
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            return .cancel
        case .cancel:
            return .cancel
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let url = navigationAction.request.url else { return nil }
        switch store?.decide(url: url, isMainFrame: true) ?? .cancel {
        case .allow:
            webView.load(URLRequest(url: url))
        case .openExternally(let external):
            UIApplication.shared.open(external, options: [:], completionHandler: nil)
        case .cancel:
            break
        }
        return nil
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        store?.isLoading = true
        store?.progress = 0
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        store?.record(url: webView.url)
        store?.loadFailed = false
        store?.isLoading = false
        store?.progress = 1
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        report(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        report(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        store?.recoverAfterProcessTermination()
    }

    // MARK: - Script messages

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == PluginWebViewStore.routeHandlerName,
              let route = message.body as? String else { return }
        store?.record(route: route)
    }

    private func report(_ error: Error) {
        let failure = error as NSError
        // A cancelled navigation is the policy sending a link to the system
        // browser, not a page that failed to load.
        guard failure.code != NSURLErrorCancelled else { return }
        HostLog.ui.error("plugins load failed: \(failure.domain, privacy: .public) \(failure.code)")
        store?.loadFailed = true
        store?.isLoading = false
    }
}
