import Foundation
import Testing
@testable import SeRemote

/// The plugins browser decides what it is willing to load and whether the hub
/// may offer the entry. Both questions are pure and exercised here without a
/// web view.
struct PluginBrowserPolicyTests {
    private let origin = URL(string: "http://10.0.0.5:8090")!

    // MARK: - Bootstrap URL

    @Test func tokenEncodingCannotBreakTheFragment() throws {
        let token = "a&=#+% b"
        let url = try #require(PluginBrowserPolicy.bootstrapURL(
            origin: URL(string: "http://10.0.0.5:8090/old/path?x=1#frag")!,
            token: token
        ))
        let expectedToken = ["a", "%26", "%3D", "%23", "%2B", "%25", "%20", "b"].joined()
        #expect(url.absoluteString == "http://10.0.0.5:8090/#access_token=" + expectedToken + "&route=/plugins&embedded=1")

        // Parse the raw fragment the way the renderer's URLSearchParams does:
        // exactly three pairs, and the token decodes back to its original bytes.
        let fragment = try #require(url.absoluteString.split(separator: "#", maxSplits: 1).last.map(String.init))
        let pairs = fragment.split(separator: "&").map { $0.split(separator: "=", maxSplits: 1) }
        #expect(pairs.count == 3)
        #expect(pairs.map { String($0[0]) } == ["access_token", "route", "embedded"])
        #expect(String(pairs[0][1]).removingPercentEncoding == token)
        #expect(String(pairs[1][1]) == "/plugins")
        #expect(String(pairs[2][1]) == "1")
    }

    @Test func portIsKeptAndOriginPathIsDropped() throws {
        let url = try #require(PluginBrowserPolicy.bootstrapURL(
            origin: URL(string: "http://10.0.0.5:8090/some/path?query=1#fragment")!,
            token: "token"
        ))
        #expect(url.absoluteString.hasPrefix("http://10.0.0.5:8090/#access_token="))
        #expect(!url.absoluteString.contains("/some/path"))
        #expect(!url.absoluteString.contains("query=1"))
        #expect(url.fragment != nil)
    }

    @Test func httpsOriginKeepsItsScheme() throws {
        let url = try #require(PluginBrowserPolicy.bootstrapURL(
            origin: URL(string: "https://desk.example.com")!,
            token: "token"
        ))
        #expect(url.absoluteString.hasPrefix("https://desk.example.com/#access_token="))
    }

    @Test func missingTokenHasNoBootstrap() {
        #expect(PluginBrowserPolicy.bootstrapURL(origin: origin, token: nil) == nil)
        #expect(PluginBrowserPolicy.bootstrapURL(origin: origin, token: "") == nil)
    }

    @Test func nonWebOriginsHaveNoBootstrap() {
        #expect(PluginBrowserPolicy.bootstrapURL(origin: URL(string: "ftp://host/x")!, token: "token") == nil)
        #expect(PluginBrowserPolicy.bootstrapURL(origin: URL(string: "file:///tmp/x")!, token: "token") == nil)
    }

    // MARK: - decide()

    @Test func mainFrameStaysOnThePairedOrigin() {
        #expect(PluginBrowserPolicy.decide(
            url: URL(string: "http://10.0.0.5:8090/plugins"), isMainFrame: true, origin: origin) == .allow)
        #expect(PluginBrowserPolicy.decide(
            url: URL(string: "about:blank"), isMainFrame: true, origin: origin) == .allow)
    }

    @Test func defaultPortsNormalize() {
        let https = URL(string: "https://host")!
        #expect(PluginBrowserPolicy.decide(
            url: URL(string: "https://host:443/x"), isMainFrame: true, origin: https) == .allow)
        let http = URL(string: "http://host")!
        #expect(PluginBrowserPolicy.decide(
            url: URL(string: "http://host:80/x"), isMainFrame: true, origin: http) == .allow)
    }

    @Test func mismatchedOriginsLeaveTheApp() throws {
        let otherPort = try #require(URL(string: "http://10.0.0.5:8091/x"))
        #expect(PluginBrowserPolicy.decide(url: otherPort, isMainFrame: true, origin: origin)
            == .openExternally(otherPort))
        let otherHost = try #require(URL(string: "https://example.com/x"))
        #expect(PluginBrowserPolicy.decide(url: otherHost, isMainFrame: true, origin: origin)
            == .openExternally(otherHost))
    }

    @Test func nonWebMainFrameSchemesAreCancelled() throws {
        #expect(PluginBrowserPolicy.decide(
            url: URL(string: "javascript:alert(1)"), isMainFrame: true, origin: origin) == .cancel)
        #expect(PluginBrowserPolicy.decide(
            url: URL(string: "file:///etc/passwd"), isMainFrame: true, origin: origin) == .cancel)
        #expect(PluginBrowserPolicy.decide(url: nil, isMainFrame: true, origin: origin) == .cancel)
    }

    @Test func subframesAllowHostGovernedContent() throws {
        let allowed = [
            "http://10.0.0.5:8090/plugin",
            "https://cdn.example.com/x",
            "about:blank",
            "data:text/html,x",
            "blob:http://10.0.0.5:8090/abc",
        ]
        for raw in allowed {
            let url = try #require(URL(string: raw))
            #expect(PluginBrowserPolicy.decide(url: url, isMainFrame: false, origin: origin) == .allow)
        }
        #expect(PluginBrowserPolicy.decide(
            url: URL(string: "javascript:void(0)"), isMainFrame: false, origin: origin) == .cancel)
        #expect(PluginBrowserPolicy.decide(
            url: URL(string: "custom://plugin"), isMainFrame: false, origin: origin) == .cancel)
    }

    // MARK: - Routes

    @Test func bootstrapRouteDefaultsToThePluginList() throws {
        let url = try #require(PluginBrowserPolicy.bootstrapURL(origin: origin, token: "token"))
        #expect(url.absoluteString.contains("&route=/plugins"))
        #expect(url.absoluteString.hasSuffix("&embedded=1"))
    }

    @Test func bootstrapKeepsACustomPluginViewRoute() throws {
        let route = "/plugins/org.qincode.board/views/qin-board"
        let url = try #require(PluginBrowserPolicy.bootstrapURL(origin: origin, token: "token", route: route))
        #expect(url.absoluteString == "http://10.0.0.5:8090/#access_token=token&route=\(route)&embedded=1")
    }

    @Test func liteEntryBootstrapLoadsThePluginOnlyDocument() throws {
        let route = "/plugins/org.qincode.board/views/qin-board"
        let url = try #require(PluginBrowserPolicy.bootstrapURL(
            origin: URL(string: "http://10.0.0.5:8090/old?x=1")!,
            token: "token",
            route: route,
            liteEntry: true
        ))
        #expect(url.absoluteString
            == "http://10.0.0.5:8090/plugins-lite.html#access_token=token&route=\(route)&embedded=1")
        #expect(url.path == PluginBrowserPolicy.liteEntryPath)
    }

    @Test func liteEntryRoutesAreReportedFromTheHash() {
        #expect(PluginBrowserPolicy.sanitizedRoute("/plugins-lite.html#/plugins/a/views/b") == "/plugins/a/views/b")
        #expect(PluginBrowserPolicy.sanitizedRoute("/plugins-lite.html#/plugins") == "/plugins")
        #expect(PluginBrowserPolicy.sanitizedRoute("/other.html#/plugins/a") == "/plugins")
    }

    @Test func onlyAMissingLiteEntryFallsBack() {
        let lite = URL(string: "http://10.0.0.5:8090/plugins-lite.html")
        #expect(PluginBrowserPolicy.liteEntryMissing(url: lite, statusCode: 404))
        #expect(!PluginBrowserPolicy.liteEntryMissing(url: lite, statusCode: 200))
        #expect(!PluginBrowserPolicy.liteEntryMissing(url: URL(string: "http://10.0.0.5:8090/"), statusCode: 404))
        #expect(!PluginBrowserPolicy.liteEntryMissing(url: nil, statusCode: 404))
    }

    @MainActor
    @Test func storeFallsBackToTheRootEntryOnce() {
        let store = PluginWebViewStore()
        _ = store.webView(origin: origin, token: "token", loadsOnCreation: false)
        #expect(store.usesLiteEntry)
        store.liteEntryUnavailable()
        #expect(!store.usesLiteEntry)
        // A new credential probes the lite entry again.
        _ = store.webView(origin: origin, token: "rotated", loadsOnCreation: false)
        #expect(store.usesLiteEntry)
    }

    @Test func bootstrapMarksEmbeddedMode() throws {
        let url = try #require(PluginBrowserPolicy.bootstrapURL(origin: origin, token: "token"))
        #expect(url.absoluteString.hasSuffix("&embedded=1"))
    }

    @Test func routesOutsideThePluginSurfaceFallBackToTheList() throws {
        let rejected = [
            "/terminal",
            "https://evil.example/plugins",
            "/plugins/../secret",
            "/plugins/&route=/x",
        ]
        for route in rejected {
            #expect(PluginBrowserPolicy.sanitizedRoute(route) == PluginBrowserPolicy.pluginsRoute)
            let url = try #require(PluginBrowserPolicy.bootstrapURL(origin: origin, token: "token", route: route))
            #expect(url.absoluteString.contains("&route=/plugins"), "route \(route) must fall back")
        }
        #expect(PluginBrowserPolicy.sanitizedRoute("/plugins/a/views/b") == "/plugins/a/views/b")
        #expect(PluginBrowserPolicy.sanitizedRoute("/plugins?tab=all#x") == "/plugins")
        #expect(PluginBrowserPolicy.sanitizedRoute("#/plugins/a") == "/plugins/a")
        #expect(PluginBrowserPolicy.sanitizedRoute(nil) == "/plugins")
    }

    @Test func cancelledAndInterruptedNavigationsAreIgnored() {
        // Our own external-open policy/reload answer -999, and WebKit answers
        // 102 when a frame load is interrupted by a newer navigation. Neither
        // is a page failure, so the error state must not replace the browser.
        #expect(PluginWebViewStore.ignoresNavigationError(
            NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)))
        #expect(PluginWebViewStore.ignoresNavigationError(
            NSError(domain: "WebKitErrorDomain", code: 102)))
        #expect(!PluginWebViewStore.ignoresNavigationError(
            NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut)))
    }

    // MARK: - Persistent web view store

    @MainActor
    @Test func storeCachesOneWebViewPerCredential() throws {
        let store = PluginWebViewStore()
        let first = store.webView(origin: origin, token: "token", loadsOnCreation: false)
        #expect(store.webView(origin: origin, token: "token", loadsOnCreation: false) === first)

        let rotated = store.webView(origin: origin, token: "rotated", loadsOnCreation: false)
        #expect(rotated !== first)

        let moved = try #require(URL(string: "http://10.0.0.6:8090"))
        let rebuilt = store.webView(origin: moved, token: "rotated", loadsOnCreation: false)
        #expect(rebuilt !== rotated)
        #expect(store.webView(origin: moved, token: "rotated", loadsOnCreation: false) === rebuilt)
    }

    @MainActor
    @Test func storeRemembersTheLastPluginRoute() {
        let store = PluginWebViewStore()
        #expect(store.lastPluginRoute == PluginBrowserPolicy.pluginsRoute)
        #expect(!store.isInsidePlugin)

        store.record(route: "/plugins/org.qincode.board/views/qin-board")
        #expect(store.lastPluginRoute == "/plugins/org.qincode.board/views/qin-board")
        #expect(store.isInsidePlugin)

        store.record(route: "/plugins")
        #expect(store.lastPluginRoute == PluginBrowserPolicy.pluginsRoute)
        #expect(!store.isInsidePlugin)
    }

    // MARK: - Deterministic load state machine

    /// `didCommit`/`didFinish`/`seRoute` are the earliest proof that the main
    /// frame rendered host content: the state becomes ready and the stalled
    /// bootstrap watchdog is cancelled immediately.
    @MainActor
    @Test func renderingDisarmsTheEpochBoundWatchdog() {
        let store = PluginWebViewStore()
        store.beginNavigation()
        #expect(store.loadState == .loading)
        #expect(!store.hasRenderedContent)
        #expect(store.isWatchdogArmed)

        store.markMainFrameRendered()
        #expect(store.loadState == .ready)
        #expect(store.hasRenderedContent)
        #expect(!store.isWatchdogArmed)
    }

    /// The key anti-false-positive rule: once the page rendered, a late
    /// main-frame failure (an SPA subrequest or a cancelled jump) must never
    /// replace what the user is looking at with the error state.
    @MainActor
    @Test func renderedPageIgnoresALateMainFrameFailure() {
        let store = PluginWebViewStore()
        store.beginNavigation()
        store.markMainFrameRendered()

        store.handleNavigationFailure(
            NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost),
            isMainFrame: true,
            epoch: store.navigationEpoch
        )

        #expect(store.loadState == .ready)
        #expect(!store.loadFailed)
        #expect(store.lastErrorMessage == nil)
    }

    /// Sandboxed plugin iframes may fail on their own; the host's CSP governs
    /// them, so a non-main-frame failure never fails the whole page.
    @MainActor
    @Test func subframeFailureNeverFailsThePage() {
        let store = PluginWebViewStore()
        store.beginNavigation()

        store.handleNavigationFailure(
            NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotFindHost),
            isMainFrame: false,
            epoch: store.navigationEpoch
        )

        #expect(store.loadState == .loading)
        #expect(!store.loadFailed)
    }

    /// A failure tagged with an older epoch belongs to a navigation a newer
    /// reload already superseded.
    @MainActor
    @Test func staleEpochFailureIsIgnored() {
        let store = PluginWebViewStore()
        store.beginNavigation()
        let supersededEpoch = store.navigationEpoch
        store.beginNavigation()

        store.handleNavigationFailure(
            NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut),
            isMainFrame: true,
            epoch: supersededEpoch
        )
        #expect(store.loadState == .loading)
        #expect(!store.loadFailed)

        // The current attempt still reports a genuine first-load failure.
        store.handleNavigationFailure(
            NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut),
            isMainFrame: true,
            epoch: store.navigationEpoch
        )
        #expect(store.loadFailed)
        #expect(store.isWatchdogArmed == false)
    }

    /// The 25s watchdog is bound to the epoch that armed it, so a firing from a
    /// superseded bootstrap can never fail the current one.
    @MainActor
    @Test func staleWatchdogCannotFailTheCurrentAttempt() {
        let store = PluginWebViewStore()
        store.beginNavigation()
        let supersededEpoch = store.navigationEpoch
        store.beginNavigation()

        store.mainFrameStalled(epoch: supersededEpoch)
        #expect(store.loadState == .loading)
        #expect(!store.loadFailed)

        store.mainFrameStalled(epoch: store.navigationEpoch)
        #expect(store.loadFailed)
        #expect(store.lastErrorMessage != nil)
    }

    /// A stall that fires after the page committed is stale by definition.
    @MainActor
    @Test func watchdogCannotFailARenderedPage() {
        let store = PluginWebViewStore()
        store.beginNavigation()
        store.markMainFrameRendered()

        store.mainFrameStalled(epoch: store.navigationEpoch)

        #expect(store.loadState == .ready)
        #expect(!store.loadFailed)
    }

    /// Cancelled (-999) and frame-load-interrupted (102) errors are never
    /// first-load failures.
    @Test func cancelledAndInterruptedFailuresAreIgnored() {
        #expect(PluginWebViewStore.failureDecision(
            error: NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled),
            isMainFrame: true, hasRenderedContent: false, epoch: 1, currentEpoch: 1
        ) == .ignored)
        #expect(PluginWebViewStore.failureDecision(
            error: NSError(domain: "WebKitErrorDomain", code: 102),
            isMainFrame: true, hasRenderedContent: false, epoch: 1, currentEpoch: 1
        ) == .ignored)
    }

    // MARK: - Entry gating

    @Test func pluginsEntryNeedsBothViewAndPluginScope() {
        // Host-scoped, but the page needs view and activation needs plugins.use.
        #expect(PluginBrowserPolicy.entryEnabled(isRevoked: false, scopes: ["view", "plugins.use"]))
        #expect(!PluginBrowserPolicy.entryEnabled(isRevoked: false, scopes: ["view"]))
        #expect(!PluginBrowserPolicy.entryEnabled(isRevoked: false, scopes: ["plugins.use"]))
        // Legacy bearers without a scope list keep the old allow policy.
        #expect(PluginBrowserPolicy.entryEnabled(isRevoked: false, scopes: nil))
    }

    @Test func pluginsEntryRequiresALiveGrant() {
        let missingGrant = makeLink(scopes: ["terminal.input"])
        #expect(PluginBrowserPolicy.entryEnabled(isRevoked: false, scopes: ["terminal.input"]) == false)
        #expect(PluginBrowserPolicy.entryEnabled(isRevoked: true, scopes: ["view", "plugins.use"]) == false)
        #expect(missingGrant.isRevoked == false)
    }

    @MainActor
    @Test func pluginsDestinationUsesTheLinkGrant() {
        #expect(ToolDestination.plugins.browserEntryEnabled(for: nil))
        #expect(ToolDestination.plugins.browserEntryEnabled(for: makeLink(scopes: ["view", "plugins.use"])))
        #expect(!ToolDestination.plugins.browserEntryEnabled(for: makeLink(scopes: ["view"])))
        #expect(!ToolDestination.plugins.browserEntryEnabled(for: makeLink(scopes: ["terminal.input"])))
        #expect(!ToolDestination.plugins.browserEntryEnabled(for: makeLink(isRevoked: true, scopes: ["view", "plugins.use"])))
        // Other tools keep their existing gate (terminal scope lives elsewhere).
        #expect(ToolDestination.git.browserEntryEnabled(for: makeLink(scopes: ["terminal.input"])))
    }

    @Test func pluginsIsAFirstClassPrimaryDestination() {
        #expect(SidebarDestination.primary == [.terminals, .conversations, .remoteControl, .plugins, .tools])
        #expect(SidebarDestination.primary.contains(.plugins))
        #expect(SidebarDestination.plugins.title == String(localized: "Plugins"))
        #expect(SidebarDestination.plugins.systemImage == "puzzlepiece.extension.fill")
        #expect(SidebarDestination.plugins.icon == .plugins)
    }

    private func makeLink(isRevoked: Bool = false, scopes: [String]?) -> RemoteLink {
        var link = RemoteLink(accessURL: origin, bearer: "token")
        link.scopes = scopes
        link.isRevoked = isRevoked
        return link
    }
}
