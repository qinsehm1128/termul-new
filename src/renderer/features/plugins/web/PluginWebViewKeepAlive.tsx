import type { PluginInfo } from '@shared/types/plugin.types'
import { ArrowLeft } from 'lucide-react'
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { Button } from '@/components/ui/button'
import { usePluginsStore } from '@/stores/plugins-store'
import { PluginViewPanel } from '../PluginViewPanel'
import { PluginWebViewActiveContext } from './active-context'

/** Maximum number of web plugin iframes kept warm simultaneously (LRU). */
export const MAX_KEEP_ALIVE_PLUGIN_WEB_VIEWS = 3

export interface KeptPluginWebView {
  key: string
  pluginId: string
  viewId: string
  generation: string
}

export interface ParsedPluginViewRoute {
  pluginId: string
  viewId: string
}

const PLUGIN_VIEW_ROUTE_RE = /^\/plugins\/([^/]+)\/views\/([^/]+)$/

/** Decode `/plugins/:pluginId/views/:viewId`, returning null for any other route. */
export function parsePluginViewRoute(pathname: string): ParsedPluginViewRoute | null {
  const match = PLUGIN_VIEW_ROUTE_RE.exec(pathname)
  if (!match) return null
  try {
    const pluginId = decodeURIComponent(match[1])
    const viewId = decodeURIComponent(match[2])
    return pluginId && viewId ? { pluginId, viewId } : null
  } catch {
    return null
  }
}

export function pluginWebViewKey(pluginId: string, viewId: string): string {
  return `${pluginId}\0${viewId}`
}

function findActiveWebView(
  plugins: PluginInfo[],
  connected: boolean,
  pluginId: string,
  viewId: string
): { generation: string } | null {
  if (!connected) return null
  const plugin = plugins.find((item) => item.id === pluginId)
  if (plugin?.state !== 'active' || !plugin.desiredEnabled || !plugin.generation) {
    return null
  }
  const view = plugin.manifest.contributes.views.find((item) => item.id === viewId)
  if (view?.kind !== 'web') return null
  return { generation: plugin.generation }
}

/**
 * Pure LRU reconciler for warm plugin web views.
 *
 * - Drops any entry whose plugin disconnected, disabled, uninstalled, or moved
 *   to a new generation (so stale iframes tear down cleanly).
 * - When `active` points to a live web view, promotes it to the front (MRU)
 *   and trims the tail to `maxEntries`.
 */
export function reconcileKeptPluginWebViews(
  current: KeptPluginWebView[],
  plugins: PluginInfo[],
  connected: boolean,
  active: ParsedPluginViewRoute | null,
  maxEntries = MAX_KEEP_ALIVE_PLUGIN_WEB_VIEWS
): KeptPluginWebView[] {
  const stillValid = current.filter((entry) => {
    const live = findActiveWebView(plugins, connected, entry.pluginId, entry.viewId)
    return live !== null && live.generation === entry.generation
  })

  if (!active) {
    return sameEntries(current, stillValid) ? current : stillValid
  }

  const liveActive = findActiveWebView(plugins, connected, active.pluginId, active.viewId)
  if (!liveActive) {
    return sameEntries(current, stillValid) ? current : stillValid
  }

  const activeKey = pluginWebViewKey(active.pluginId, active.viewId)
  const existing = stillValid.find((entry) => entry.key === activeKey)
  const head: KeptPluginWebView = existing ?? {
    key: activeKey,
    pluginId: active.pluginId,
    viewId: active.viewId,
    generation: liveActive.generation
  }
  const next = [head, ...stillValid.filter((entry) => entry.key !== activeKey)].slice(
    0,
    Math.max(1, maxEntries)
  )
  return sameEntries(current, next) ? current : next
}

function sameEntries(a: KeptPluginWebView[], b: KeptPluginWebView[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].key !== b[i].key || a[i].generation !== b[i].generation) return false
  }
  return true
}

interface KeepAliveContextValue {
  entries: KeptPluginWebView[]
  activeKey: string | null
}

const KeepAliveContext = createContext<KeepAliveContextValue | null>(null)

export function PluginWebViewKeepAliveProvider({
  children,
  maxEntries = MAX_KEEP_ALIVE_PLUGIN_WEB_VIEWS
}: {
  children: ReactNode
  maxEntries?: number
}): React.JSX.Element {
  const location = useLocation()
  const plugins = usePluginsStore((state) => state.plugins)
  const connected = usePluginsStore((state) => state.connected)
  const activeRoute = useMemo(() => parsePluginViewRoute(location.pathname), [location.pathname])
  const [entries, setEntries] = useState<KeptPluginWebView[]>(() =>
    reconcileKeptPluginWebViews([], plugins, connected, activeRoute, maxEntries)
  )

  useEffect(() => {
    setEntries((prev) =>
      reconcileKeptPluginWebViews(prev, plugins, connected, activeRoute, maxEntries)
    )
  }, [plugins, connected, activeRoute, maxEntries])

  const activeKey = useMemo(() => {
    if (!activeRoute) return null
    const candidate = pluginWebViewKey(activeRoute.pluginId, activeRoute.viewId)
    return entries.some((entry) => entry.key === candidate) ? candidate : null
  }, [activeRoute, entries])

  const value = useMemo<KeepAliveContextValue>(() => ({ entries, activeKey }), [entries, activeKey])

  return <KeepAliveContext.Provider value={value}>{children}</KeepAliveContext.Provider>
}

/**
 * Returns true when the given web plugin view is currently owned and rendered
 * by the workspace keep-alive host, so `PluginViewPage` avoids mounting a
 * duplicate iframe inside `<Outlet />`.
 */
export function usePluginWebViewKeptAlive(pluginId?: string, viewId?: string): boolean {
  const ctx = useContext(KeepAliveContext)
  if (!ctx || !pluginId || !viewId) return false
  return ctx.activeKey === pluginWebViewKey(pluginId, viewId)
}

/** Returns true when a kept-alive web plugin view is the active foreground screen. */
export function useHasActiveKeptPluginWebView(): boolean {
  const ctx = useContext(KeepAliveContext)
  return Boolean(ctx?.activeKey)
}

/**
 * Renders warm plugin web views in a persistent layer that hides inactive
 * iframes with `display: none` instead of unmounting them on route switch.
 */
export function PluginWebViewKeepAliveLayer(): React.JSX.Element | null {
  const ctx = useContext(KeepAliveContext)
  const { t } = useTranslation('plugins')
  if (!ctx || ctx.entries.length === 0) return null

  return (
    <div
      data-plugin-webview-keepalive=""
      className={
        ctx.activeKey
          ? 'relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-background text-foreground'
          : 'hidden'
      }
      aria-hidden={ctx.activeKey ? undefined : true}
    >
      {ctx.entries.map((entry) => {
        const active = ctx.activeKey === entry.key
        const backControl = (
          <Button asChild variant="ghost" size="icon" className="size-8 shrink-0">
            <Link to="/plugins" aria-label={t('view.backToPlugins')}>
              <ArrowLeft size={16} aria-hidden="true" />
            </Link>
          </Button>
        )
        return (
          <div
            key={`${entry.key}\0${entry.generation}`}
            data-plugin-webview-slot={`${entry.pluginId}/${entry.viewId}`}
            data-plugin-webview-active={active ? 'true' : 'false'}
            className={active ? 'flex h-full min-h-0 w-full flex-1 flex-col' : 'hidden'}
            aria-hidden={active ? undefined : true}
          >
            <PluginWebViewActiveContext.Provider value={active}>
              <ErrorBoundary
                key={`${entry.pluginId}/${entry.viewId}/${entry.generation}`}
                fallback={(_error, retry) => (
                  <div className="flex flex-col gap-3 p-4">
                    <p role="alert" className="text-destructive">
                      {t('errors.generic')}
                    </p>
                    <Button variant="outline" onClick={retry}>
                      {t('view.retry')}
                    </Button>
                  </div>
                )}
              >
                <PluginViewPanel
                  pluginId={entry.pluginId}
                  viewId={entry.viewId}
                  backControl={backControl}
                />
              </ErrorBoundary>
            </PluginWebViewActiveContext.Provider>
          </div>
        )
      })}
    </div>
  )
}
