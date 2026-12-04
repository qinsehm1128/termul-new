import type { Config } from 'tailwindcss'
import base from './tailwind.config'

/**
 * Tailwind config for the lightweight iOS plugin entry (`plugins-lite.html`).
 * Same theme as the main app, but only scans the plugin surface so the CSS
 * stays a few KB instead of the main app's full utility set.
 */
export default {
  ...base,
  content: [
    './src/renderer/plugins-lite/**/*.{ts,tsx}',
    './src/renderer/features/plugins/**/*.{ts,tsx}',
    './src/renderer/components/ui/{badge,button,context-menu,input,select,separator,sonner,switch,tabs}.tsx',
    './src/renderer/components/Error*.tsx'
  ]
} satisfies Config
