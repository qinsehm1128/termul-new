import { type ReactNode, useContext, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { logFrontendError } from '@/lib/log-api'
import { isEmbeddedPluginHost } from '@/lib/remote-access-credential'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { type PluginWebSession, pluginApi } from '../plugin-api'
import { PluginWebViewActiveContext } from './active-context'
import { createWebBridge, type WebBridgeHandle } from './bridge'

export const PLUGIN_WEB_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-popups allow-downloads'
/** Bound silent reopens so a permanently broken backend cannot loop forever. */
const MAX_AUTO_RECOVERIES = 2
const AUTO_RECOVERY_WINDOW_MS = 60_000
type ViewState = 'loading' | 'ready' | 'error' | 'crashed' | 'revoked'
interface Props {
  pluginId: string
  viewId: string
  title: string
  generation: string | null
  available: boolean
  crashed?: boolean
  /** False while this view is kept alive but not the foreground screen. */
  active?: boolean
  backControl?: ReactNode
  /** Entry path relative to the view's `ui/` directory, e.g. `index.html?view=pet`. */
  entryOverride?: string
  /** Transparent, chromeless surface for the native floating pet window. */
  floatingMode?: boolean
}

/**
 * Resolve an optional entry override against the session's `ui/` directory,
 * preserving a `?query` while refusing to escape the session origin or subtree.
 */
function resolveSessionUrl(sessionUrl: string, entryOverride?: string): URL {
  const base = new URL(sessionUrl, window.location.origin)
  if (!entryOverride) return base
  const directory = new URL(base.href)
  directory.search = ''
  directory.hash = ''
  directory.pathname = directory.pathname.slice(0, directory.pathname.lastIndexOf('/') + 1)
  const resolved = new URL(entryOverride, directory)
  if (
    resolved.protocol !== base.protocol ||
    resolved.host !== base.host ||
    !resolved.pathname.startsWith(directory.pathname)
  )
    return base
  resolved.hash = ''
  return resolved
}

export function PluginWebView({
  pluginId,
  viewId,
  title,
  generation,
  available,
  crashed = false,
  active,
  backControl,
  entryOverride,
  floatingMode = false
}: Props): React.JSX.Element {
  const { t } = useTranslation('plugins')
  // The keep-alive layer wraps its warm iframes in this provider; an explicit
  // prop wins for every other mount site.
  const contextActive = useContext(PluginWebViewActiveContext)
  const isActive = active ?? contextActive
  const iframe = useRef<HTMLIFrameElement>(null)
  const [session, setSession] = useState<PluginWebSession | null>(null)
  const [state, setState] = useState<ViewState>('loading')
  const [reload, setReload] = useState(0)
  const loaded = useRef(false)
  const revoke = useRef<() => void>(() => {})
  const recoveries = useRef<number[]>([])
  // Mirrors the newest authority so a late bridge callback never reopens a view
  // whose plugin was disabled, reloaded, or replaced by another generation.
  const authority = useRef({ available, generation })
  useEffect(() => {
    authority.current = { available, generation }
  }, [available, generation])
  // Read at bridge creation time; the effect below applies later transitions.
  const activeRef = useRef(isActive)
  activeRef.current = isActive
  const bridgeRef = useRef<WebBridgeHandle | null>(null)
  // True once the current document completed the handshake; a connection flap
  // must never paint an error/loading overlay over a rendered plugin.
  const readyRef = useRef(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: explicit reload rotates the session capability even when its native owner is unchanged.
  useEffect(() => {
    let live = true
    let current: PluginWebSession | null = null
    let stopBridge = (): void => {}
    let closed = false
    let revoked = false
    loaded.current = false
    readyRef.current = false
    setSession(null)
    const close = (): void => {
      revoked = true
      stopBridge()
      bridgeRef.current = null
      if (current && !closed) {
        closed = true
        void pluginApi.closeWebSession({ sessionId: current.sessionId }).catch(() => {})
      }
    }
    const fail = (next: ViewState): void => {
      if (!live) return
      if (floatingMode) {
        void logFrontendError({
          level: 'warn',
          source: 'plugin-floating-webview',
          message: `floating view transitioned to ${next} pluginId=${pluginId} viewId=${viewId}`
        })
      }
      readyRef.current = false
      close()
      setSession(null)
      setState(next)
    }
    revoke.current = () => fail('revoked')
    if (!available || !generation) {
      setState(crashed ? 'crashed' : 'revoked')
      return () => {
        live = false
        close()
      }
    }
    setState('loading')
    // A relay/Wi-Fi flap reports `disconnected` (some transports additionally
    // surface `reconnecting`). Killing a rendered plugin on a transient drop was
    // the "loaded but failed" bug: only a view that never reached `ready` is
    // revoked. A published view stays mounted and the bridge's backed-off poll
    // decides whether the loss is durable.
    let reconnectPending = false
    const disconnect = pluginApi.onConnectionChanged((event) => {
      if (!live) return
      const state = event.state as string
      if (state === 'connected') {
        // Returning after a drop: silently reopen only if the view went away.
        if (reconnectPending) {
          reconnectPending = false
          if (!readyRef.current) recover()
        }
        return
      }
      if (state === 'reconnecting') return
      if (readyRef.current) {
        reconnectPending = true
        return
      }
      fail('revoked')
    })
    const changed = pluginApi.onChanged((event) => {
      if (event.pluginId && event.pluginId !== pluginId) return
      if (
        event.type === 'resync_required' ||
        event.type === 'registry_changed' ||
        event.type === 'state_changed' ||
        (event.generation && event.generation !== generation)
      )
        fail('revoked')
    })
    void Promise.all([disconnect.ready, changed.ready])
      .then(async () => {
        if (!live || revoked) return
        const result = await pluginApi.openWebSession({ id: pluginId, viewId, generation })
        if (!result.success) {
          if (live) fail('error')
          return
        }
        current = result.data
        if (!live || revoked) {
          close()
          return
        }
        // Never attach an RPC response for a different native owner or generation.
        if (
          current.pluginId !== pluginId ||
          current.viewId !== viewId ||
          current.generation !== generation
        ) {
          fail('revoked')
          return
        }
        setSession(current)
      })
      .catch(() => fail('error'))
    // An idle lease can lapse while iOS suspended the WebView. Reopen the same
    // view silently instead of showing a dead-end revocation, but stop after a
    // small budget so a broken backend cannot spin.
    const recover = (): void => {
      const latest = authority.current
      if (!latest.available || !latest.generation || latest.generation !== generation) {
        fail('revoked')
        return
      }
      const now = Date.now()
      const recent = recoveries.current.filter((at) => now - at < AUTO_RECOVERY_WINDOW_MS)
      if (recent.length >= MAX_AUTO_RECOVERIES) {
        recoveries.current = recent
        fail('revoked')
        return
      }
      recoveries.current = [...recent, now]
      readyRef.current = false
      setState('loading')
      close()
      setReload((value) => value + 1)
    }
    // Bridge mounting follows the iframe's ref commit in the separate effect below.
    const attach = (): void => {
      if (iframe.current && current && !closed && live) {
        // Re-attaching for a reloaded document must drop the previous listener
        // set or the new document would never be welcomed.
        stopBridge()
        const bridge = createWebBridge({
          iframe: iframe.current,
          session: current,
          api: pluginApi,
          active: activeRef.current,
          onReady: () => {
            if (!live) return
            readyRef.current = true
            setState('ready')
          },
          onError: (code) => {
            if (code.includes('EXPIRED') || (floatingMode && code === 'PLUGIN_UI_UNAVAILABLE')) {
              recover()
              return
            }
            fail('error')
          }
        })
        bridgeRef.current = bridge
        stopBridge = bridge
      }
    }
    attachBridge.current = attach
    return () => {
      live = false
      close()
      changed()
      disconnect()
      attachBridge.current = () => {}
    }
  }, [pluginId, viewId, generation, available, crashed, reload])
  const attachBridge = useRef<() => void>(() => {})
  useEffect(() => {
    if (session) attachBridge.current()
  }, [session])
  useEffect(() => {
    bridgeRef.current?.setActive(isActive)
  }, [isActive])

  // Waking from an iOS suspension must not look like a fresh mount: nudge the
  // embedded plugin so it can probe or reconnect its own sockets immediately.
  // If the view is currently stuck on an error/revoked screen (no live iframe),
  // trigger a clean reopen automatically instead of trapping the user.
  const stateRef = useRef<ViewState>(state)
  stateRef.current = state
  useEffect(() => {
    const forward = (): void => {
      if (iframe.current?.contentWindow) {
        iframe.current.contentWindow.postMessage({ type: 'se:app-resume' }, '*')
        return
      }
      const latest = authority.current
      if (
        (stateRef.current === 'error' || stateRef.current === 'revoked') &&
        latest.available &&
        latest.generation
      ) {
        setReload((value) => value + 1)
      }
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') forward()
    }
    window.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('se:app-resume', forward)
    return () => {
      window.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('se:app-resume', forward)
    }
  }, [])

  // Absolute capability URLs ignore the base; the browser transport returns a
  // same-origin relative path (/plugin-ui/…) that must resolve against this origin.
  const url = session ? resolveSessionUrl(session.url, entryOverride) : null
  // The native iOS plugin screen owns the title, back/home and refresh chrome;
  // an embedded view renders only its surface plus a compact in-place retry.
  const embedded = isEmbeddedPluginHost()
  // Capability fragments are not sent in HTTP requests or Referer headers.
  if (url && session) {
    const fragment = new URLSearchParams({
      sessionId: session.sessionId,
      nonce: session.nonce,
      parentOrigin: window.location.origin
    })
    // Read by the shim from the fragment to expose `window.se.host` to plugins.
    if (embedded) fragment.set('embedded', '1')
    // Only the desktop host can spawn a native floating window; the shim hides
    // `window.se.window` everywhere else so plugins fall back to their in-page UI.
    if (isTauriContext()) fragment.set('desktopWindow', '1')
    url.hash = fragment.toString()
  }
  const failed = state === 'error' || state === 'revoked' || state === 'crashed'
  const handleLoad = (): void => {
    if (!loaded.current) {
      loaded.current = true
      // If the iframe loaded before React's passive `[session]` effect attached
      // the bridge, attach it immediately so `ready` is never missed.
      if (!bridgeRef.current) attachBridge.current()
      // The bundle finished downloading, so the shim only has to say `ready`:
      // tighten the deadline from 30 s to 15 s.
      bridgeRef.current?.notifyIframeLoaded()
      return
    }
    // iOS WebKit restores or reloads the same document after suspension.
    // Re-handshake the existing session instead of revoking the view; a
    // third-party document cannot complete the handshake without the session
    // nonce, so the capability stays safe without a dead end.
    attachBridge.current()
    bridgeRef.current?.notifyIframeLoaded()
  }
  // The floating window is a transparent, chromeless surface: render only the
  // plugin iframe (or nothing while its capability is being negotiated).
  if (floatingMode)
    return (
      <div className="h-full w-full bg-transparent">
        {session && url ? (
          <iframe
            ref={iframe}
            title={title}
            src={url.href}
            sandbox={PLUGIN_WEB_SANDBOX}
            referrerPolicy="no-referrer"
            allowTransparency
            className="h-full w-full border-0 bg-transparent"
            onLoad={handleLoad}
            onError={() => revoke.current()}
          />
        ) : null}
      </div>
    )
  return (
    <section
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden text-foreground"
      aria-label={title}
      aria-busy={state === 'loading'}
    >
      {embedded ? null : (
        <header className="flex shrink-0 select-none items-center gap-2 border-b px-3 py-2 sm:gap-3 sm:px-4">
          {backControl}
          <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h2>
          <span className="hidden text-xs text-muted-foreground sm:inline" title={t('web.trust')}>
            {t('web.trust')}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={!available || !generation}
            onClick={() => setReload((value) => value + 1)}
          >
            {t('web.reload')}
          </Button>
        </header>
      )}
      {state !== 'ready' ? (
        embedded ? (
          <div
            className={cn(
              'flex flex-col items-center justify-center gap-3 px-6 py-6 text-center',
              failed && 'min-h-0 flex-1'
            )}
          >
            <p
              role={state === 'loading' ? 'status' : 'alert'}
              className="text-sm text-muted-foreground"
            >
              {t(`web.${state}`)}
            </p>
            {failed ? (
              <Button size="sm" variant="outline" onClick={() => setReload((value) => value + 1)}>
                {t('web.reload')}
              </Button>
            ) : null}
          </div>
        ) : (
          <p
            role={state === 'loading' ? 'status' : 'alert'}
            className="p-4 text-sm text-muted-foreground"
          >
            {t(`web.${state}`)}
          </p>
        )
      ) : null}
      {session && url ? (
        <iframe
          ref={iframe}
          title={title}
          src={url.href}
          sandbox={PLUGIN_WEB_SANDBOX}
          referrerPolicy="no-referrer"
          className="min-h-0 w-full flex-1 border-0"
          onLoad={handleLoad}
          onError={() => revoke.current()}
        />
      ) : null}
    </section>
  )
}
