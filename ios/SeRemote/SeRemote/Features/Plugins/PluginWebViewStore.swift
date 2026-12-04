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
/// connected session because this store keeps the instance alive. Requests
/// still use the protocol cache policy, so a reload can reuse the host's
/// in-memory `ETag`/`Cache-Control` responses.
@MainActor
@Observable
final class PluginWebViewStore {
    /// The credential/origin pair the retained web view was built for.
    struct Key: Hashable, Sendable {
        let origin: URL
        let token: String
    }

    /// Explicit main-frame navigation state. Every transition is decided by
    /// the store, never by the raw `WKNavigationDelegate` callbacks, so a late
    /// or unrelated web-view event can no longer flip a rendered page into
    /// the error state.
    enum LoadState: Equatable, Sendable {
        case idle
        case loading
        case ready
        case failed(String?)
    }

    /// The verdict for one navigation failure.
    enum NavigationFailure: Equatable, Sendable {
        case ignored
        case reported(String)
    }

    /// The page script posts its current SPA route here.
    static let routeHandlerName = "seRoute"
    /// The wake-up event the host sends to a rendered page on foreground.
    static let appResumeEventName = "se:app-resume"
    /// A main-frame bootstrap that has not finished or reported an SPA route
    /// within this window is treated as stalled.
    static let mainFrameStallTimeout: Duration = .seconds(45)

    /// The origin/token currently backing `webView`.
    private(set) var key: Key?
    /// The last route the renderer reported, always at least `/plugins`.
    private(set) var currentRoute = PluginBrowserPolicy.pluginsRoute

    /// The deterministic navigation state of the retained page.
    private(set) var loadState: LoadState = .idle
    /// Bumped on every bootstrap reload; a callback carrying an older epoch is
    /// stale and must never touch the current page.
    private(set) var navigationEpoch: UInt64 = 0
    /// Set by `didCommit`, `didFinish`, or the `seRoute` bridge — the earliest
    /// of them proves the main frame actually rendered host content.
    private(set) var hasRenderedContent = false

    var progress: Double = 0

    /// `true` until the main frame commits, finishes, reports a route or fails.
    var isLoading: Bool { loadState == .loading }
    /// `true` only for an unrecovered first-load failure; a rendered page is
    /// never replaced by the error state.
    var loadFailed: Bool {
        if case .failed = loadState { return true }
        return false
    }
    /// Concise reason for the last real navigation failure, shown by the
    /// error state. `nil` while the page is healthy.
    var lastErrorMessage: String? {
        if case .failed(let message) = loadState { return message }
        return nil
    }

    @ObservationIgnored private(set) var webView: WKWebView?
    @ObservationIgnored private var coordinator: PluginWebViewCoordinator?
    /// Tests observe this; production only needs the task itself.
    @ObservationIgnored private(set) var isWatchdogArmed = false
    @ObservationIgnored private var watchdogTask: Task<Void, Never>?
    /// Bootstrap into the lightweight `/plugins-lite.html` entry. Cleared for
    /// the current credential once a host answers 404 (hosts before v0.15.96).
    @ObservationIgnored private(set) var usesLiteEntry = true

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

    /// The app came back from the Home Screen. A rendered page is left exactly
    /// as it is and only receives a wake-up event; a blank or failed page is
    /// silently re-bootstrapped on the last route. A page that is still on its
    /// first load is not disturbed either — its own watchdog owns that attempt.
    func handleForegroundResume() {
        guard let webView, key != nil else { return }
        let blank = webView.url == nil || webView.url?.absoluteString == "about:blank"
        if blank || loadFailed {
            loadBootstrap(route: currentRoute)
            return
        }
        guard hasRenderedContent else { return }
        webView.evaluateJavaScript(
            "window.dispatchEvent(new Event('\(Self.appResumeEventName)'));"
        )
    }

    /// iOS reclaimed the WebContent process while the app was backgrounded.
    /// The DOM is gone, so re-bootstrap with the same credential and the last
    /// plugin route (e.g. `qin-board`) instead of dropping the user on the list.
    func recoverAfterProcessTermination() {
        loadBootstrap(route: currentRoute)
    }

    /// The host has no lite entry: remember that for this credential and
    /// bootstrap the full web app on the same route.
    func liteEntryUnavailable() {
        guard usesLiteEntry else { return }
        HostLog.ui.info("plugins lite entry missing on host, falling back to full web app")
        usesLiteEntry = false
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

    // MARK: - Navigation state machine

    /// Start a fresh main-frame bootstrap: invalidate earlier navigation
    /// callbacks, drop the rendered marker and arm the epoch-bound watchdog.
    /// Split from `loadBootstrap` so the state machine is exercised without a
    /// live web view.
    func beginNavigation() {
        navigationEpoch &+= 1
        hasRenderedContent = false
        loadState = .loading
        progress = 0
        armWatchdog(epoch: navigationEpoch)
    }

    /// A provisional main-frame load began. The first load is already owned by
    /// `beginNavigation`; a later in-app navigation keeps the rendered page and
    /// only restarts its progress line.
    func navigationStarted() {
        guard !hasRenderedContent else {
            progress = 0
            return
        }
        loadState = .loading
        progress = 0
    }

    /// `didCommit`, `didFinish` or a `seRoute` message: the main frame proved it
    /// renders real host content, so the error state is closed for good and the
    /// stall watchdog is cancelled immediately.
    func markMainFrameRendered() {
        hasRenderedContent = true
        loadState = .ready
        disarmWatchdog()
    }

    /// Apply a navigation failure. Cancelled/interrupted errors, stale epochs
    /// and any failure after the page rendered are ignored; everything else
    /// becomes the error state with a concise reason.
    func handleNavigationFailure(_ error: Error, isMainFrame: Bool, epoch: UInt64?) {
        guard case .reported(let message) = Self.failureDecision(
            error: error,
            isMainFrame: isMainFrame,
            hasRenderedContent: hasRenderedContent,
            epoch: epoch,
            currentEpoch: navigationEpoch
        ) else { return }

        let failure = error as NSError
        HostLog.ui.error("plugins load failed: \(failure.domain, privacy: .public) \(failure.code)")
        disarmWatchdog()
        loadState = .failed(message)
        progress = 0
    }

    /// The epoch-bound watchdog fired: only the current, not-yet-rendered
    /// bootstrap may fail, and only while no other failure already landed.
    func mainFrameStalled(epoch: UInt64) {
        guard epoch == navigationEpoch, !hasRenderedContent else { return }
        if case .failed = loadState { return }
        HostLog.ui.error("plugins load stalled after \(Int(Self.mainFrameStallTimeout.components.seconds), privacy: .public)s")
        disarmWatchdog()
        loadState = .failed(String(localized: "The page took too long to load."))
        progress = 0
    }

    /// Pure failure verdict, so the anti-false-positive rules are testable
    /// without a web view. Only a genuine, current, first-load main-frame
    /// failure may reach the error state.
    nonisolated static func failureDecision(
        error: Error,
        isMainFrame: Bool,
        hasRenderedContent: Bool,
        epoch: UInt64?,
        currentEpoch: UInt64
    ) -> NavigationFailure {
        guard isMainFrame else { return .ignored }
        guard !ignoresNavigationError(error) else { return .ignored }
        if let epoch, epoch != currentEpoch { return .ignored }
        guard !hasRenderedContent else { return .ignored }
        return .reported(conciseErrorMessage(for: error))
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
              let url = PluginBrowserPolicy.bootstrapURL(
                  origin: key.origin,
                  token: key.token,
                  route: route,
                  liteEntry: usesLiteEntry
              )
        else { return }
        currentRoute = PluginBrowserPolicy.sanitizedRoute(route)
        beginNavigation()
        var request = URLRequest(url: url)
        // `.nonPersistent()` keeps DOM/storage in RAM only, but WKWebView still
        // honours `URLCache`: the host's ETag/Cache-Control let a reload reuse
        // the in-memory SPA shell instead of refetching it.
        request.cachePolicy = .useProtocolCachePolicy
        webView?.load(request)
    }

    private func armWatchdog(epoch: UInt64) {
        watchdogTask?.cancel()
        isWatchdogArmed = true
        watchdogTask = Task { [weak self] in
            try? await Task.sleep(for: Self.mainFrameStallTimeout)
            guard let self, !Task.isCancelled, self.navigationEpoch == epoch else { return }
            self.mainFrameStalled(epoch: epoch)
        }
    }

    private func disarmWatchdog() {
        watchdogTask?.cancel()
        watchdogTask = nil
        isWatchdogArmed = false
    }

    /// True when a web-view navigation error is an expected interruption, not
    /// a page failure. `NSURLErrorCancelled` (-999) is our own external-open
    /// policy or a reload, and WebKit's `102` means a frame load was
    /// interrupted by a newer navigation. Both must never flip the error state.
    nonisolated static func ignoresNavigationError(_ error: Error) -> Bool {
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain, failure.code == NSURLErrorCancelled { return true }
        if failure.domain == "WebKitErrorDomain", failure.code == 102 { return true }
        return false
    }

    /// A short, human reason for the error state. Prefers a known
    /// `NSURLError` explanation over the raw localized description.
    nonisolated static func conciseErrorMessage(for error: Error) -> String {
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain {
            switch failure.code {
            case NSURLErrorNotConnectedToInternet:
                return String(localized: "No internet connection.")
            case NSURLErrorTimedOut:
                return String(localized: "The page took too long to load.")
            case NSURLErrorCannotConnectToHost, NSURLErrorCannotFindHost, NSURLErrorNetworkConnectionLost:
                return String(localized: "The host could not be reached.")
            default:
                break
            }
        }
        let text = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? String(localized: "The page could not be loaded.") : text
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
        disarmWatchdog()
        webView = nil
        coordinator = nil
        key = nil
        usesLiteEntry = true
        currentRoute = PluginBrowserPolicy.pluginsRoute
        // Invalidate every callback that still carries the previous page's epoch.
        navigationEpoch &+= 1
        hasRenderedContent = false
        loadState = .idle
        progress = 0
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
    /// Maps each in-flight `WKNavigation` to the bootstrap epoch it belongs to,
    /// so a failure from an older load can be recognised as stale.
    private var navigationEpochs: [ObjectIdentifier: UInt64] = [:]

    init(store: PluginWebViewStore) {
        self.store = store
    }

    func observe(_ webView: WKWebView) {
        observations = [
            webView.observe(\.estimatedProgress, options: [.new]) { [weak self] _, change in
                guard let value = change.newValue else { return }
                Task { @MainActor [weak self] in self?.store?.progress = value }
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
        decidePolicyFor navigationResponse: WKNavigationResponse
    ) async -> WKNavigationResponsePolicy {
        if navigationResponse.isForMainFrame,
           let response = navigationResponse.response as? HTTPURLResponse,
           PluginBrowserPolicy.liteEntryMissing(url: response.url, statusCode: response.statusCode) {
            store?.liteEntryUnavailable()
            return .cancel
        }
        return .allow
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
        if let navigation, let epoch = store?.navigationEpoch {
            navigationEpochs[ObjectIdentifier(navigation)] = epoch
        }
        store?.navigationStarted()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        // `didCommit` fires as soon as the 2KB HTML shell arrives, long before
        // the JS bundles finish downloading over a remote tunnel. Keep the
        // loading indicator and epoch intact until `didFinish` or `seRoute`.
        guard isCurrent(peekEpoch(for: navigation)) else { return }
        if let store, store.progress < 0.1 {
            store.progress = 0.1
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard isCurrent(takeEpoch(for: navigation)) else { return }
        store?.markMainFrameRendered()
        store?.record(url: webView.url)
        store?.progress = 1
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        store?.handleNavigationFailure(error, isMainFrame: true, epoch: takeEpoch(for: navigation))
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        store?.handleNavigationFailure(error, isMainFrame: true, epoch: takeEpoch(for: navigation))
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        navigationEpochs.removeAll()
        store?.recoverAfterProcessTermination()
    }

    // MARK: - Script messages

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == PluginWebViewStore.routeHandlerName,
              let route = message.body as? String else { return }
        // Ignore the unstripped bootstrap fragment (`#access_token=...`) that can
        // fire before React mounts; once the SPA strips it into `#/plugins...`,
        // host content is genuinely rendered.
        if !route.contains("access_token=") {
            store?.markMainFrameRendered()
        }
        store?.record(route: route)
    }

    private func peekEpoch(for navigation: WKNavigation!) -> UInt64? {
        guard let navigation else { return nil }
        return navigationEpochs[ObjectIdentifier(navigation)]
    }

    private func takeEpoch(for navigation: WKNavigation!) -> UInt64? {
        guard let navigation else { return nil }
        return navigationEpochs.removeValue(forKey: ObjectIdentifier(navigation))
    }

    /// A callback without a recorded epoch predates the map and is treated as
    /// current; a recorded epoch must match the live bootstrap.
    private func isCurrent(_ epoch: UInt64?) -> Bool {
        guard let epoch else { return true }
        return epoch == store?.navigationEpoch
    }
}
