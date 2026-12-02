/**
 * APP BOOTSTRAP ENTRY POINT
 * =========================
 *
 * This is the generic renderer entry point for Se Manager.
 * The desktop runtime is Tauri-first, while this file remains useful for
 * browser-based development, preview, the web client (`build:web`), and tests.
 *
 * Bootstrap Strategy:
 * ------------------
 * 1. Tauri Runtime (Primary): Dynamic-imports TauriApp only when
 *    `isTauriContext()` is true, so the web entry path never evaluates the
 *    TauriApp module (and its `@tauri-apps/api/window` edge).
 *    - Desktop production entry remains: tauri-index.html -> tauri-main.tsx
 *      (static TauriApp import — unchanged).
 *
 * 2. Browser / web client: Redeems a one-time #pair code before importing App.
 *    The legacy fragment credential path remains supported. Real `@tauri-apps/*`
 *    packages are aliased to stubs in `vite.config.web.ts`
 *    so the App import graph does not ship native IPC code in `dist-web/`.
 *
 * Context Detection:
 * -----------------
 * Uses canonical `isTauriContext()` from `@/lib/tauri-runtime` (detects
 * `window.__TAURI_INTERNALS__`). Do not duplicate the detector here.
 *
 * NO SILENT FALLBACKS:
 * -------------------
 * - Tauri APIs are protected by explicit isTauriContext() guards
 * - Each runtime path is deliberately chosen, not accidentally discovered
 */

import { createRoot } from 'react-dom/client'
import { bootstrapI18n } from '@/i18n/bootstrap'
import { getRemoteAccessCredential } from '@/lib/remote-access-credential'
import { isTauriContext } from '@/lib/tauri-runtime'
import '@fontsource-variable/geist/index.css'
import '@fontsource-variable/inter/index.css'
import '@fontsource-variable/jetbrains-mono/index.css'
import { installBootInstrumentation } from './boot-instrumentation'
import { initializeRemoteAuth } from './lib/remote-auth'
import './index.css'
// Streamdown streaming animation keyframes (sd-fadeIn / sd-blurIn / sd-slideUp),
// used by AgentProse's `animated` word-by-word reveal.
import 'streamdown/styles.css'

// Error forwarding and lifecycle markers are installed after browser pairing.
// This keeps startup HTTP/WS requests behind the redeemed device credential.

// Prime CodeMirror language caches after first paint so the entry path stays fast.
const runIdle = (fn: () => void): void => {
  const fallback = window.setTimeout
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(fn, { timeout: 2000 })
  } else {
    fallback(fn, 1_000)
  }
}

/**
 * Initialize the selected language before rendering either runtime root, then
 * preserve the existing Tauri-safe dynamic import boundary.
 */
async function bootstrap(): Promise<void> {
  if (!isTauriContext()) {
    // Resolve #access_token=… (or the stored device token) before the App
    // module graph — and every remote HTTP/WS store it constructs — is
    // imported. Otherwise the first workspace/acp_catalog requests race the
    // fragment extraction and 401.
    getRemoteAccessCredential()
    try {
      await initializeRemoteAuth()
    } catch {
      createRoot(document.getElementById('root')!).render(
        <div role="alert" className="p-6 text-sm">
          配对失败，请重新扫码
        </div>
      )
      return
    }
  }
  installBootInstrumentation()
  await bootstrapI18n()
  const root = createRoot(document.getElementById('root')!)

  if (isTauriContext()) {
    try {
      const { default: TauriApp } = await import('./TauriApp')
      root.render(<TauriApp />)
    } catch (err) {
      console.error('Failed to load TauriApp; falling back to App', err)
      const { default: App } = await import('./App')
      root.render(<App />)
    }
  } else {
    const { default: App } = await import('./App')
    root.render(<App />)
  }

  runIdle(() => {
    void import('./hooks/use-codemirror').then((m) => m.preloadCommonLanguages())
  })
}

void bootstrap()
