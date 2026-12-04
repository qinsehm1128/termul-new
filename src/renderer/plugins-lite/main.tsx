/**
 * Lightweight entry for the native iOS Plugins tab (`/plugins-lite.html`).
 *
 * The full web client ships the whole workspace shell (~375 KB gzip on first
 * load). Over a lossy relay link that often never finished, so the phone tab
 * loads this entry instead: credential bootstrap, the plugin list and the
 * plugin view host (iframe + bridge) only. Built by its own Vite config so it
 * never shares the main app's `app-shared` chunk.
 */

import { createRoot } from 'react-dom/client'
import { installGlobalErrorForwarding, logFrontendError } from '@/lib/log-api'
import { getRemoteAccessCredential } from '@/lib/remote-access-credential'
import { initializeRemoteAuth } from '@/lib/remote-auth'
import { initializeLiteI18n } from './i18n'
import { PluginsLiteApp } from './PluginsLiteApp'
import './plugins-lite.css'

async function bootstrap(): Promise<void> {
  // Adopt `#access_token=…&route=…&embedded=1` before any plugin request.
  getRemoteAccessCredential()
  const root = createRoot(document.getElementById('root')!)
  try {
    await initializeRemoteAuth()
  } catch {
    root.render(
      <div role="alert" className="p-6 text-sm">
        配对失败，请重新扫码
      </div>
    )
    return
  }
  installGlobalErrorForwarding()
  await initializeLiteI18n()
  root.render(<PluginsLiteApp />)
}

bootstrap().catch((error: unknown) => {
  void logFrontendError({
    source: 'plugins-lite.boot',
    message: `plugins lite entry failed to boot: ${error instanceof Error ? error.message : String(error)}`
  })
})
