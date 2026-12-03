import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const pluginDir = path.resolve(__dirname)
const repoRoot = path.resolve(pluginDir, '../../..')
const cargoTarget = process.env.CARGO_TARGET_DIR || path.resolve(repoRoot, 'src-tauri/target')
const outDir = path.resolve(cargoTarget, 'qin-board/ui-dist')

export default defineConfig({
  root: path.resolve(pluginDir, 'ui-src'),
  base: './',
  plugins: [react()],
  css: {
    postcss: path.resolve(repoRoot, 'postcss.config.js')
  },
  resolve: {
    alias: {
      '@qb': path.resolve(pluginDir, 'ui-src/src')
    }
  },
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    rolldownOptions: {
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
        codeSplitting: {
          groups: [
            {
              name: 'react-vendor',
              test: /node_modules[\\/](?:react|react-dom|scheduler|clsx|tailwind-merge)[\\/]|preload-helper/,
              priority: 25
            },
            {
              name: 'mermaid-vendor',
              test: /node_modules[\\/](?:mermaid|dagre-d3-es|@mermaid-js|d3|d3-[^\\/]+|khroma|stylis|dompurify|roughjs|lodash-es)[\\/]/,
              priority: 18
            },
            {
              name: 'markdown-vendor',
              test: /node_modules[\\/](?:streamdown|micromark|mdast|hast|remark|rehype|unist|vfile|shiki)[\\/]/,
              priority: 15
            },
            {
              name: 'radix-vendor',
              test: /node_modules[\\/]@radix-ui[\\/]/,
              priority: 10
            }
          ]
        }
      }
    }
  }
})
