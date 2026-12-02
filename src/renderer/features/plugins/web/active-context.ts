import { createContext } from 'react'

/**
 * Whether the surrounding keep-alive host is showing this web plugin view.
 *
 * Defaults to true so a directly mounted view (plugin preview, route outlet)
 * keeps polling; `PluginWebViewKeepAliveLayer` provides `false` for the warm
 * iframes it keeps mounted off-screen.
 */
export const PluginWebViewActiveContext = createContext(true)
