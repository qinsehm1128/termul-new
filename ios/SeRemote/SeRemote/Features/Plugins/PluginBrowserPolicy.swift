import Foundation

/// Entry gating and navigation policy for the remote-access web app shown inside
/// the app's plugins browser.
///
/// The browser is the one place in the app that loads arbitrary author markup
/// from the host, so the policy is a pure value type: the view can be thin and
/// the rules are exercised without a web view.
enum PluginBrowserPolicy {
    /// Route the renderer understands next to the credential fragment:
    /// `#access_token=<token>&route=/plugins`.
    nonisolated static let pluginsRoute = "/plugins"

    /// Lightweight plugin entry served by hosts from v0.15.96: only the plugin
    /// list, the plugin view host and its bridge (~130 KB gzip instead of the
    /// whole workspace shell). Older hosts answer 404 and the browser falls
    /// back to the root entry.
    nonisolated static let liteEntryPath = "/plugins-lite.html"

    nonisolated enum Decision: Equatable, Sendable {
        case allow
        case openExternally(URL)
        case cancel
    }

    // MARK: - Bootstrap URL

    /// The first URL the browser loads: the paired origin's root with the
    /// credential and a route in the fragment.
    ///
    /// The token is percent-encoded with unreserved characters only. The fragment
    /// grammar splits on `&` and `=`, and the renderer reads it with
    /// `URLSearchParams` (where a bare `+` means a space), so `&`, `=`, `#`, `+`,
    /// `%` and spaces must never reach it raw. `nil` means the caller has no usable
    /// credential or origin and should show the pairing state instead of loading.
    ///
    /// `route` defaults to the plugin list so existing callers keep their URL.
    /// Anything that is not `/plugins` or one of its sub-routes is sanitized back
    /// to `/plugins`, which keeps a stale/hostile route from leaving the plugin
    /// surface. `liteEntry` loads `/plugins-lite.html` instead of the full app.
    nonisolated static func bootstrapURL(
        origin: URL,
        token: String?,
        route: String = pluginsRoute,
        liteEntry: Bool = false
    ) -> URL? {
        guard let token, !token.isEmpty else { return nil }
        guard let scheme = origin.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
        guard let host = origin.host(), !host.isEmpty else { return nil }
        guard var components = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
        // The bootstrap is an origin, never the path/query/fragment of the saved link.
        components.path = ""
        components.query = nil
        components.fragment = nil
        components.user = nil
        guard var base = components.url?.absoluteString else { return nil }
        while base.hasSuffix("/") { base.removeLast() }
        let fragment = "access_token=\(encodedToken(token))&route=\(encodedRoute(sanitizedRoute(route)))&embedded=1"
        // Build the string by hand: assigning `fragment` via URLComponents
        // would re-encode the already valid `%XX` escapes.
        let path = liteEntry ? liteEntryPath : "/"
        return URL(string: "\(base)\(path)#\(fragment)")
    }

    /// Keep a route inside the plugin surface: `/plugins` itself or a
    /// `/plugins/...` sub-route. Query strings and fragments are dropped (the
    /// credential fragment owns the `&`/`=` grammar) and anything else — an
    /// external host, a `..` traversal, a command-like scheme — falls back to
    /// the plugin list.
    nonisolated static func sanitizedRoute(_ raw: String?) -> String {
        guard let raw else { return pluginsRoute }
        var candidate = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !candidate.isEmpty else { return pluginsRoute }

        // A hash route (`#/plugins/...`) is accepted when the path in front of
        // it is empty or an entry document: some shells only change the
        // fragment, and the lite entry routes entirely in the hash.
        if let hashIndex = candidate.firstIndex(of: "#") {
            let hash = String(candidate[candidate.index(after: hashIndex)...])
            let pathPart = String(candidate[..<hashIndex])
            if hash.hasPrefix(pluginsRoute),
               pathPart.isEmpty || pathPart == "/" || pathPart == liteEntryPath {
                candidate = hash
            } else {
                candidate = pathPart
            }
        }
        if let queryIndex = candidate.firstIndex(of: "?") {
            candidate = String(candidate[..<queryIndex])
        }

        guard candidate.hasPrefix("/"),
              !candidate.contains("&"),
              !candidate.contains("="),
              !candidate.contains("#"),
              !candidate.contains(" "),
              !candidate.contains("..")
        else { return pluginsRoute }
        if candidate == pluginsRoute { return pluginsRoute }
        guard candidate.hasPrefix(pluginsRoute + "/") else { return pluginsRoute }
        return candidate
    }

    /// Percent-encode a route for the credential fragment. Only the characters
    /// that cannot break the `access_token=...&route=...` grammar survive raw.
    nonisolated static func encodedRoute(_ route: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~/")
        return route.addingPercentEncoding(withAllowedCharacters: allowed) ?? pluginsRoute
    }

    /// Stable, non-secret fingerprint of a credential, for view identities that
    /// must change when the bearer rotates without ever carrying the secret.
    nonisolated static func tokenFingerprint(_ token: String) -> String {
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in token.utf8 {
            hash ^= UInt64(byte)
            hash &*= 0x0000_0100_0000_01b3
        }
        return String(hash, radix: 16)
    }

    /// RFC 3986 unreserved characters: letters, digits, `-._~`.
    nonisolated static func encodedToken(_ token: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return token.addingPercentEncoding(withAllowedCharacters: allowed) ?? token
    }

    // MARK: - Entry gating

    /// Plugins are host-scoped, not terminal-scoped: the hub must offer this
    /// entry without an open terminal. On a live link with fine-grained scopes
    /// the entry needs both `view` (the plugin page and browse reads) and
    /// `plugins.use` (activating a plugin), so a view-only device never enters
    /// the browser only to collect 403s everywhere. Legacy bearers without a
    /// scope list keep the old allow policy.
    nonisolated static func entryEnabled(isRevoked: Bool, scopes: [String]?) -> Bool {
        guard !isRevoked else { return false }
        guard let scopes else { return true }
        return scopes.contains("view") && scopes.contains("plugins.use")
    }

    // MARK: - Navigation

    /// Decide a navigation action.
    ///
    /// Main frame: stay on the paired origin (scheme, host and normalized port),
    /// allow the initial `about:blank`, send other web pages to the system
    /// browser and refuse every other scheme.
    ///
    /// Subframes: the plugin host is expected to sandbox plugin content in
    /// same-origin iframes, and its CSP governs what those frames load, so
    /// web/data/blob frames are allowed here.
    nonisolated static func decide(url: URL?, isMainFrame: Bool, origin: URL) -> Decision {
        guard let url else { return .cancel }
        let scheme = url.scheme?.lowercased()
        if isMainFrame {
            if scheme == "about", url.absoluteString.lowercased() == "about:blank" { return .allow }
            guard scheme == "http" || scheme == "https" else { return .cancel }
            return sameOrigin(url, origin) ? .allow : .openExternally(url)
        }
        switch scheme {
        case "http", "https", "about", "data", "blob":
            return .allow
        default:
            return .cancel
        }
    }

    /// An old host has no lite entry: the main-frame response for it is a 404
    /// and the browser must reload the root entry instead.
    nonisolated static func liteEntryMissing(url: URL?, statusCode: Int) -> Bool {
        guard statusCode == 404, let url else { return false }
        return url.path == liteEntryPath
    }

    /// Same scheme + host + effective port, with `http`/`https` default ports
    /// normalized so `https://host` and `https://host:443` match.
    nonisolated static func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
        guard let left = normalizedOrigin(lhs), let right = normalizedOrigin(rhs) else { return false }
        return left == right
    }

    nonisolated private static func normalizedOrigin(_ url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), let host = url.host(), !host.isEmpty else { return nil }
        let defaultPort: Int? = switch scheme {
        case "http": 80
        case "https": 443
        default: nil
        }
        let port = url.port ?? defaultPort
        return "\(scheme)://\(host.lowercased()):\(port ?? 0)"
    }
}

extension ToolDestination {
    /// Whether this hub entry is usable for the active link. Plugins do not
    /// depend on the terminal scope; every other tool keeps its existing gate.
    func browserEntryEnabled(for link: RemoteLink?) -> Bool {
        guard self == .plugins else { return true }
        guard let link else { return true }
        return PluginBrowserPolicy.entryEnabled(isRevoked: link.isRevoked, scopes: link.scopes)
    }
}
