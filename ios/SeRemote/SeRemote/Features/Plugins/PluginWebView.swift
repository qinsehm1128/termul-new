import SwiftUI
import UIKit
import WebKit

/// The remote-access web app as a live surface.
///
/// This is deliberately not `SandboxedHTMLView`: plugin pages need JavaScript,
/// network access and same-origin iframes. `PluginBrowserPolicy` is what keeps
/// the frame on the paired host, and `PluginWebViewStore` keeps the single
/// `WKWebView` alive across tab switches, so this representable only ever
/// re-attaches that instance — it never loads a page of its own.
struct PluginWebView: UIViewRepresentable {
    let store: PluginWebViewStore
    let origin: URL
    let token: String
    let backgroundColor: UIColor

    func makeUIView(context: Context) -> WKWebView {
        // A tab switch may hand us back to a web view that still has a
        // superview for one frame; detach it before SwiftUI re-hosts it.
        let webView = store.webView(origin: origin, token: token)
        webView.removeFromSuperview()
        store.apply(backgroundColor: backgroundColor)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        store.apply(backgroundColor: backgroundColor)
    }
}
