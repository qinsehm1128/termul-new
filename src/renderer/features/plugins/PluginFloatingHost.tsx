/**
 * Transparent root for the native floating plugin window.
 *
 * The desktop host opens this hash route in a frameless, always-on-top window
 * (used by the Hub Commander desktop pet). Everything here is deliberately
 * chromeless: the only opaque pixels are whatever the plugin renders, so the
 * native window stays click-through and visually transparent around the pet.
 */
import { useEffect } from 'react'
import { PluginWebView } from './web/PluginWebView'

const FLOATING_ROUTE = '/plugin-floating'

/** True when the renderer hash is the native floating-window route. */
export function isPluginFloatingRoute(hash: string = window.location.hash): boolean {
  return hash.replace(/^#/, '').startsWith(FLOATING_ROUTE)
}

export interface PluginFloatingParams {
  pluginId: string | null
  viewId: string | null
  generation: string | null
  entry?: string
  id?: string
}

/** Parse `#/plugin-floating?pluginId=…&viewId=…&generation=…&entry=…&windowId=…`. */
export function parsePluginFloatingParams(
  hash: string = window.location.hash
): PluginFloatingParams {
  const query = hash.indexOf('?')
  const params = new URLSearchParams(query === -1 ? '' : hash.slice(query + 1))
  const value = (key: string): string | null => {
    const item = params.get(key)
    return item && item.length > 0 && item.length <= 4096 ? item : null
  }
  const entry = value('entry')
  const id = value('windowId') ?? value('id')
  return {
    pluginId: value('pluginId'),
    viewId: value('viewId'),
    generation: value('generation'),
    ...(entry ? { entry } : {}),
    ...(id ? { id } : {})
  }
}

export function PluginFloatingHost(): React.JSX.Element | null {
  const { pluginId, viewId, generation, entry, id } = parsePluginFloatingParams()
  useEffect(() => {
    const root = document.documentElement
    const body = document.body
    const rootBackground = root.style.background
    const bodyBackground = body.style.background
    root.style.background = 'transparent'
    body.style.background = 'transparent'
    return () => {
      root.style.background = rootBackground
      body.style.background = bodyBackground
    }
  }, [])
  if (!pluginId || !viewId || !generation) return null
  return (
    <div
      className="fixed inset-0 h-full w-full overflow-hidden bg-transparent"
      data-window-id={id ?? 'floating'}
    >
      <PluginWebView
        pluginId={pluginId}
        viewId={viewId}
        generation={generation}
        title="Plugin Floating"
        available={true}
        crashed={false}
        entryOverride={entry}
        floatingMode={true}
      />
    </div>
  )
}
