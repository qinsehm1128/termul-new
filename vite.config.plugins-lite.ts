import path from 'node:path'
import { defineConfig } from 'vite'
import webConfig from './vite.config.web'

/**
 * Lightweight iOS plugin entry (`plugins-lite.html` → `dist-web/`).
 *
 * A separate build on purpose: inside the main web build Rolldown would fold
 * this entry's `lib/` modules into the shared `app-shared` chunk, and the
 * phone would download the whole workspace shell again. Same aliases, stubs
 * and defines as `vite.config.web.ts`; runs after it (`build:web`) without
 * emptying `dist-web/`.
 */
export default defineConfig({
  ...webConfig,
  build: {
    outDir: 'dist-web',
    emptyOutDir: false,
    target: 'esnext',
    rolldownOptions: {
      input: path.resolve(__dirname, 'plugins-lite.html')
    }
  }
})
