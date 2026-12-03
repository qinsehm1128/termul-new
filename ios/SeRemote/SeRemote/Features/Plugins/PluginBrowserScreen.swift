import SwiftUI
import UIKit

/// The desktop's remote-access web app, embedded as the 插件 tab.
///
/// The `WKWebView` itself belongs to `PluginWebViewStore` and outlives this
/// view, so the chrome is only chrome: a 36pt single-line bar with a dynamic
/// title, one compact "back to the plugin list" action while a plugin view is
/// open, and exactly one reload action. There is no modal close button — the
/// native tab bar is always the way out.
struct PluginBrowserScreen: View {
    let origin: URL
    let token: String?
    let store: PluginWebViewStore
    /// Host-scoped grant: the tab shows the disabled state instead of a page
    /// that would collect 403s everywhere.
    var entryEnabled: Bool = true

    @Environment(\.sePalette) private var palette
    @Environment(\.seThemeMode) private var theme

    private var bootstrap: URL? {
        guard entryEnabled else { return nil }
        return PluginBrowserPolicy.bootstrapURL(origin: origin, token: token, route: store.currentRoute)
    }

    private var webViewIdentity: PluginWebViewIdentity {
        PluginWebViewIdentity(origin: origin, token: token ?? "")
    }

    var body: some View {
        VStack(spacing: 0) {
            if entryEnabled && bootstrap != nil {
                topBar
                progressBar
            }
            content
        }
        .background(palette.canvas.ignoresSafeArea())
        .task(id: webViewIdentity) {
            // A transient tunnel blip can leave the store on its error page.
            // Re-appearing (tab switch, foreground) retries once by itself
            // instead of making the user find the reload button.
            if store.loadFailed {
                store.reload()
            }
        }
    }

    // MARK: - Content

    @ViewBuilder
    private var content: some View {
        if !entryEnabled {
            disabledState
        } else if let token, !token.isEmpty, bootstrap != nil, !store.loadFailed {
            // `.id` is keyed by the credential fingerprint: a rotated bearer
            // rebuilds the representable (and the store builds a fresh page),
            // while switching tabs re-attaches the exact same instance.
            ZStack {
                PluginWebView(
                    store: store,
                    origin: origin,
                    token: token,
                    backgroundColor: UIColor(palette.canvas)
                )
                .id(webViewIdentity)

                if store.isLoading && !store.hasRenderedContent {
                    VStack(spacing: 10) {
                        ProgressView()
                            .tint(palette.accent)
                        Text(store.progress > 0.05
                             ? "\(Int(min(max(store.progress, 0), 0.99) * 100))%"
                             : String(localized: "Loading plugins…"))
                            .font(SeNocturneType.font(12, mono: true))
                            .foregroundStyle(palette.inkSecondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(palette.canvas.opacity(0.92))
                    .allowsHitTesting(false)
                }
            }
        } else {
            errorState
        }
    }

    // MARK: - Chrome

    private var topBar: some View {
        HStack(spacing: 6) {
            if store.isInsidePlugin {
                Button {
                    store.returnToPluginsHome()
                } label: {
                    chromeGlyph("chevron.left")
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Back"))
            }

            Text(store.routeTitle)
                .font(SeNocturneType.font(14, weight: .semibold))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: 0)

            // One refresh action only: the back affordance above owns the left
            // side, so the right side never stacks a second "home" button next
            // to the reload glyph.
            Button {
                store.reload()
            } label: {
                if store.isLoading {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(palette.inkSecondary)
                        .frame(width: 28, height: 28)
                } else {
                    chromeGlyph("arrow.clockwise")
                }
            }
            .buttonStyle(.plain)
            .disabled(bootstrap == nil || store.isLoading)
            .opacity(bootstrap == nil ? 0.4 : 1)
            .accessibilityLabel(Text("Reload"))
        }
        .padding(.horizontal, 10)
        .frame(minHeight: 36)
        .background(theme.barSurface)
    }

    private func chromeGlyph(_ systemImage: String) -> some View {
        Image(systemName: systemImage)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(palette.ink)
            .frame(width: 28, height: 28)
            .background(theme.insetFill, in: RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(theme.insetStroke, lineWidth: 1) }
            // Expand the tappable area to the full bar height without growing
            // the visible 28pt control.
            .frame(width: 36, height: 36)
            .contentShape(Rectangle())
    }

    @ViewBuilder
    private var progressBar: some View {
        if store.isLoading && !store.loadFailed {
            GeometryReader { geometry in
                Rectangle()
                    .fill(palette.accent)
                    .frame(width: max(2, geometry.size.width * min(max(store.progress, 0), 1)))
                    .frame(maxHeight: .infinity, alignment: .top)
            }
            .frame(height: 2)
            .animation(.linear(duration: 0.15), value: store.progress)
            .accessibilityHidden(true)
        }
    }

    // MARK: - States

    private var disabledState: some View {
        VStack(spacing: 10) {
            SeIconView(icon: .plugins, size: 22, stroke: 1.6, color: palette.inkTertiary)
            Text("Plugins unavailable")
                .font(SeNocturneType.headline)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.center)
            Text("Plugins are not available for this connection.")
                .font(SeNocturneType.secondary)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.canvas)
    }

    private var errorState: some View {
        VStack(spacing: 10) {
            SeIconView(icon: .info, size: 22, stroke: 1.6, color: palette.inkTertiary)
            Text(bootstrap == nil ? String(localized: "Pairing needed") : String(localized: "Plugins unavailable"))
                .font(SeNocturneType.headline)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.center)
            if bootstrap != nil, let message = store.lastErrorMessage {
                Text(message)
                    .font(SeNocturneType.secondary)
                    .foregroundStyle(palette.inkSecondary)
                    .multilineTextAlignment(.center)
            }
            if bootstrap != nil {
                Button("Retry") { store.reload() }
                    .buttonStyle(.bordered)
                    .tint(palette.accent)
                    .frame(minWidth: 44, minHeight: SeSpace.hitTarget)
            }
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.canvas)
    }
}
