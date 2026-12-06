import { lazy, Suspense, useEffect, useState } from 'react'
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { Toaster } from '@/components/ui/sonner'
import { EmbeddedPlugins } from '@/features/plugins/embedded/EmbeddedPlugins'
import { usePluginHostUiStore } from '@/features/plugins/host-ui-store'
import { PluginFeedback } from '@/features/plugins/PluginFeedback'
import { usePluginsStore } from '@/stores/plugins-store'

// The view host (iframe bridge, UI-tree renderer, Radix select) loads on demand
// so the list paints from the smallest possible first download.
const PluginViewPage = lazy(() =>
  import('@/features/plugins/PluginViewPage').then((m) => ({ default: m.PluginViewPage }))
)

/** The plugin entry list, same component the full app's embedded branch uses. */
export function LitePluginList(): React.JSX.Element {
  const plugins = usePluginsStore((state) => state.plugins)
  const connected = usePluginsStore((state) => state.connected)
  const loading = usePluginsStore((state) => state.loading)
  const busy = usePluginsStore((state) => state.busy)
  const error = usePluginsStore((state) => state.error)
  const setEnabled = usePluginsStore((state) => state.setEnabled)
  const load = usePluginsStore((state) => state.load)
  const [query, setQuery] = useState('')
  return (
    <EmbeddedPlugins
      plugins={plugins}
      connected={connected}
      loading={loading}
      errorCode={error?.code ?? null}
      searchable={plugins.length > 5}
      query={query}
      onQuery={setQuery}
      disabled={!!busy || loading}
      onReconnect={() => void load()}
      onRetry={(id) => void setEnabled(id, true)}
    />
  )
}

/**
 * Same effects as the full app's `EmbeddedPluginAppEffects`, minus the
 * settings/theme loaders: keep plugin subscriptions alive and reload an
 * unhealthy list when the native app comes back to the foreground.
 */
export function useLitePluginEffects(): void {
  useEffect(() => usePluginsStore.getState().subscribe(), [])
  useEffect(() => usePluginHostUiStore.getState().subscribe(), [])
  useEffect(() => {
    const onResume = (): void => {
      const store = usePluginsStore.getState()
      if (!store.connected || store.error || store.plugins.length === 0) {
        void store.load()
      }
    }
    window.addEventListener('se:app-resume', onResume)
    return () => window.removeEventListener('se:app-resume', onResume)
  }, [])
}

/** Routes keep the full app's `/plugins…` hash grammar the native bridge reports. */
export function LiteRoutes(): React.JSX.Element {
  return (
    <Routes>
      <Route path="/plugins" element={<LitePluginList />} />
      <Route
        path="/plugins/:pluginId/views/:viewId"
        element={
          <Suspense fallback={null}>
            <PluginViewPage />
          </Suspense>
        }
      />
      <Route path="*" element={<Navigate to="/plugins" replace />} />
    </Routes>
  )
}

export function PluginsLiteApp(): React.JSX.Element {
  useLitePluginEffects()
  return (
    <ErrorBoundary context="appRoot">
      <PluginFeedback />
      <Toaster />
      <HashRouter>
        <LiteRoutes />
      </HashRouter>
    </ErrorBoundary>
  )
}
