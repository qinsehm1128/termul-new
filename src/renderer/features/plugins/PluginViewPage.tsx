import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router-dom'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { Button } from '@/components/ui/button'
import { usePluginsStore } from '@/stores/plugins-store'
import { PluginViewPanel } from './PluginViewPanel'
import { usePluginWebViewKeptAlive } from './web/PluginWebViewKeepAlive'

export function PluginViewPage(): React.JSX.Element | null {
  const { pluginId, viewId } = useParams<{ pluginId: string; viewId: string }>()
  const { t } = useTranslation('plugins')
  const keptAlive = usePluginWebViewKeptAlive(pluginId, viewId)
  const isWeb = usePluginsStore(
    (state) =>
      state.plugins
        .find((plugin) => plugin.id === pluginId)
        ?.manifest.contributes.views.find((view) => view.id === viewId)?.kind === 'web'
  )
  if (keptAlive) {
    return null
  }
  const backControl = (
    <Button asChild variant="ghost" size="icon" className="size-8 shrink-0">
      <Link to="/plugins" aria-label={t('view.backToPlugins')}>
        <ArrowLeft size={16} aria-hidden="true" />
      </Link>
    </Button>
  )

  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto bg-background text-foreground">
      <div
        className={
          isWeb
            ? 'flex h-full min-h-0 w-full flex-1 flex-col'
            : 'mx-auto w-full max-w-6xl p-3 sm:p-6'
        }
      >
        {pluginId && viewId ? (
          <>
            {!isWeb ? (
              <div className="mb-3 flex items-center">
                <Button asChild variant="ghost" size="sm" className="-ml-2 gap-1.5">
                  <Link to="/plugins">
                    <ArrowLeft size={15} aria-hidden="true" />
                    {t('view.backToPlugins')}
                  </Link>
                </Button>
              </div>
            ) : null}
            <ErrorBoundary
              key={`${pluginId}/${viewId}`}
              fallback={(_error, retry) => (
                <div className="flex flex-col gap-3">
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
                pluginId={pluginId}
                viewId={viewId}
                backControl={isWeb ? backControl : undefined}
              />
            </ErrorBoundary>
          </>
        ) : (
          <p role="alert" className="text-destructive">
            {t('view.unavailable')}
          </p>
        )}
      </div>
    </div>
  )
}

export default PluginViewPage
