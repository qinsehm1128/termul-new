import type { PluginInfo } from '@shared/types/plugin.types'

/**
 * Plugin view routing helpers. Kept free of UI imports so the lightweight iOS
 * plugin entry (`plugins.html`) can use them without pulling in the manager.
 */
export function isPluginExecutable(plugin: PluginInfo, connected: boolean): boolean {
  return connected && plugin.state === 'active' && plugin.desiredEnabled && !!plugin.generation
}

export function pluginViewPath(pluginId: string, viewId: string): string {
  return `/plugins/${encodeURIComponent(pluginId)}/views/${encodeURIComponent(viewId)}`
}
