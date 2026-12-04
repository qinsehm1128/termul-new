import type { PluginInfo } from '@shared/types/plugin.types'
import { ChevronRight, Puzzle, Search, WifiOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { isPluginExecutable, pluginViewPath } from '@/features/plugins/plugin-routes'
import { cn } from '@/lib/utils'

export interface EmbeddedPluginsProps {
  plugins: PluginInfo[]
  connected: boolean
  loading: boolean
  errorCode: string | null
  /** The search field only earns its space once the list is long. */
  searchable?: boolean
  query: string
  onQuery: (value: string) => void
  disabled: boolean
  onReconnect: () => void
  onRetry: (id: string) => void
}

/**
 * The plugin entry list shared by the iOS plugin tab hosts: the full app's
 * `/plugins` route (embedded branch) and the standalone lite entry. It is only
 * the list — navigation chrome belongs to the native screen, and opening a view
 * goes through `Link` so the surrounding router decides the URL scheme.
 */
export function EmbeddedPlugins({
  plugins,
  connected,
  loading,
  errorCode,
  searchable,
  query,
  onQuery,
  disabled,
  onReconnect,
  onRetry
}: EmbeddedPluginsProps): React.JSX.Element {
  const { t } = useTranslation('plugins')
  const search = query.trim().toLocaleLowerCase()
  const visible = plugins.filter((plugin) =>
    [plugin.manifest.name, plugin.id, plugin.manifest.version].some((value) =>
      value.toLocaleLowerCase().includes(search)
    )
  )
  return (
    <div className="flex h-full flex-col overflow-auto bg-background" data-embedded-plugins="">
      <div className="mx-auto w-full max-w-2xl space-y-3 p-3">
        {!connected ? (
          <div
            role="status"
            className="flex items-center gap-3 rounded-md border border-border bg-muted/40 p-3 text-sm"
          >
            <WifiOff size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <p className="min-w-0 flex-1">{t('state.disconnected')}</p>
            <Button variant="outline" size="sm" disabled={disabled} onClick={onReconnect}>
              {t('manager.reconnect')}
            </Button>
          </div>
        ) : null}
        {errorCode ? (
          <p role="alert" className="text-sm text-destructive">
            {errorCode === 'PLUGIN_CORE_UNAVAILABLE'
              ? t('manager.coreUnavailable')
              : t('errors.generic')}
          </p>
        ) : null}
        {searchable ? (
          <div className="relative">
            <Search
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              aria-label={t('manager.search')}
              placeholder={t('manager.search')}
              className="pl-9"
              value={query}
              onChange={(event) => onQuery(event.target.value)}
            />
          </div>
        ) : null}
        {loading && plugins.length === 0 ? (
          <p role="status" className="text-sm text-muted-foreground">
            {t('view.loading')}
          </p>
        ) : null}
        {!loading && plugins.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
            <Puzzle size={28} className="text-muted-foreground" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">{t('manager.empty')}</p>
          </div>
        ) : null}
        {visible.length > 0 ? (
          <ul className="space-y-2">
            {visible.map((plugin) => (
              <EmbeddedPluginCard
                key={plugin.id}
                plugin={plugin}
                connected={connected}
                disabled={disabled}
                onReconnect={onReconnect}
                onRetry={onRetry}
              />
            ))}
          </ul>
        ) : null}
        {plugins.length > 0 && visible.length === 0 ? (
          <p role="status" className="p-4 text-center text-sm text-muted-foreground">
            {t('manager.noResults')}
          </p>
        ) : null}
      </div>
    </div>
  )
}

function EmbeddedPluginCard({
  plugin,
  connected,
  disabled,
  onReconnect,
  onRetry
}: {
  plugin: PluginInfo
  connected: boolean
  disabled: boolean
  onReconnect: () => void
  onRetry: (id: string) => void
}): React.JSX.Element {
  const { t } = useTranslation('plugins')
  const views = plugin.manifest.contributes.views
  const primary = views.find((view) => view.location === 'sidebar') ?? views[0]
  const executable = isPluginExecutable(plugin, connected) && Boolean(primary)
  const broken = !connected || plugin.state === 'quarantined' || plugin.state === 'failed'
  const name = plugin.manifest.name
  const status = t(`state.${plugin.state}`)
  const dot = cn(
    'size-2.5 shrink-0 rounded-full',
    broken ? 'bg-destructive' : executable ? 'bg-connection' : 'bg-muted-foreground'
  )
  // A single view needs no extra tap target: the whole row opens it.
  if (executable && primary && views.length === 1) {
    return (
      <li>
        <Link
          to={pluginViewPath(plugin.id, primary.id)}
          aria-label={name}
          title={status}
          className="flex min-h-12 items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span className={dot} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            {name}
          </span>
          <ChevronRight size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        </Link>
      </li>
    )
  }
  return (
    <li
      title={status}
      data-embedded-plugin-card=""
      className="rounded-lg border border-border bg-card px-4 py-3"
    >
      <div className="flex min-h-6 items-center gap-3">
        <span className={dot} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{name}</span>
      </div>
      {executable ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {views.map((view) => (
            <Button key={view.id} asChild size="sm" variant="secondary">
              <Link to={pluginViewPath(plugin.id, view.id)}>{view.title}</Link>
            </Button>
          ))}
        </div>
      ) : broken || !plugin.desiredEnabled ? (
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          disabled={disabled}
          onClick={() => (connected ? onRetry(plugin.id) : onReconnect())}
        >
          {connected ? t('manager.retry') : t('manager.reconnect')}
        </Button>
      ) : null}
    </li>
  )
}
