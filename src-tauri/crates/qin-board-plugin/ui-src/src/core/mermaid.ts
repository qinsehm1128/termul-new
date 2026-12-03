/**
 * Pure, dependency-free Mermaid configuration, render serialization, and
 * Markdown image source classification helpers.
 *
 * Intentionally does NOT import `mermaid` so the heavy diagram runtime stays
 * isolated inside its own lazy-loaded async chunk.
 */

export type BoardAppearance = 'dark' | 'light'

export function isMermaidLanguage(lang: string): boolean {
  const n = lang.trim().toLowerCase()
  return n === 'mermaid' || n === 'mmd'
}

export function detectAppearance(doc?: Document | null): BoardAppearance {
  const target = doc ?? (typeof document !== 'undefined' ? document : null)
  if (!target) return 'dark'
  const raw = target.documentElement.dataset.appearance || target.documentElement.dataset.seTheme
  return raw === 'light' ? 'light' : 'dark'
}

/**
 * High-contrast Mermaid configuration tailored to qin-board's dark and light
 * themes with CJK-friendly fonts and strict security mode.
 */
export function buildMermaidConfig(appearance: BoardAppearance): Record<string, unknown> {
  const dark = appearance === 'dark'
  const fontFamily =
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif'

  return {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'base',
    fontFamily,
    flowchart: {
      // Pure SVG <text>/<tspan> labels avoid WKWebView / sandboxed-iframe <foreignObject>
      // clipping and DOMPurify stripping under securityLevel: 'strict'.
      htmlLabels: false,
      useMaxWidth: true,
      curve: 'basis'
    },
    sequence: {
      useMaxWidth: true
    },
    themeVariables: dark
      ? {
          darkMode: true,
          fontFamily,
          fontSize: '13px',
          background: '#171522',
          mainBkg: '#232033',
          nodeBkg: '#232033',
          primaryColor: '#27233a',
          primaryTextColor: '#f1effa',
          primaryBorderColor: '#6f5aa8',
          secondaryColor: '#2d2842',
          secondaryTextColor: '#ebe7f7',
          secondaryBorderColor: '#564c78',
          tertiaryColor: '#1f1c2e',
          tertiaryTextColor: '#e5e1f5',
          tertiaryBorderColor: '#484064',
          lineColor: '#a688e8',
          textColor: '#f1effa',
          titleColor: '#f5f3fc',
          edgeLabelBackground: '#1e1b2d',
          clusterBkg: '#1c192a',
          clusterBorder: '#4e456e',
          noteBkgColor: '#2c2640',
          noteTextColor: '#f1effa',
          noteBorderColor: '#6f5aa8',
          actorBkg: '#232033',
          actorTextColor: '#f1effa',
          actorBorder: '#6f5aa8',
          signalColor: '#c9b7f5',
          signalTextColor: '#f1effa',
          labelBoxBkgColor: '#232033',
          labelBoxBorderColor: '#564c78',
          labelTextColor: '#f1effa'
        }
      : {
          darkMode: false,
          fontFamily,
          fontSize: '13px',
          background: '#ffffff',
          mainBkg: '#f5f3fa',
          nodeBkg: '#f5f3fa',
          primaryColor: '#f3effb',
          primaryTextColor: '#1e1b2e',
          primaryBorderColor: '#8b68cc',
          secondaryColor: '#eef2f9',
          secondaryTextColor: '#1e1b2e',
          secondaryBorderColor: '#94a3b8',
          tertiaryColor: '#f8fafc',
          tertiaryTextColor: '#1e1b2e',
          tertiaryBorderColor: '#cbd5e1',
          lineColor: '#7c55c4',
          textColor: '#1e1b2e',
          titleColor: '#171426',
          edgeLabelBackground: '#ffffff',
          clusterBkg: '#f8f7fc',
          clusterBorder: '#cbd5e1',
          noteBkgColor: '#fef9e7',
          noteTextColor: '#1e1b2e',
          noteBorderColor: '#d97706',
          actorBkg: '#f5f3fa',
          actorTextColor: '#1e1b2e',
          actorBorder: '#8b68cc',
          signalColor: '#5b4494',
          signalTextColor: '#1e1b2e'
        }
  }
}

/**
 * Normalizes Mermaid's generated `<svg>` so Safari / WKWebView inside sandboxed
 * iframes never collapse `width="100%"` diagrams to 0px: derives explicit pixel
 * width/height from `viewBox` while keeping `max-width: 100%; height: auto;`.
 */
export function normalizeMermaidSvg(rawSvg: string): string {
  const svg = rawSvg.trim()
  if (!svg) return svg
  const openTagMatch = /^<svg\b[^>]*>/i.exec(svg)
  if (!openTagMatch) return svg
  const openTag = openTagMatch[0]
  const vbMatch = /\bviewBox=["']\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)\s*["']/i.exec(
    openTag
  )
  if (!vbMatch) return svg
  const vbW = Math.ceil(Number(vbMatch[3]))
  const vbH = Math.ceil(Number(vbMatch[4]))
  if (!Number.isFinite(vbW) || !Number.isFinite(vbH) || vbW <= 0 || vbH <= 0) return svg

  let nextTag = openTag
  if (/\bwidth=["'][^"']*["']/i.test(nextTag)) {
    nextTag = nextTag.replace(/\bwidth=["'][^"']*["']/i, `width="${vbW}"`)
  } else {
    nextTag = nextTag.replace(/^<svg\b/i, `<svg width="${vbW}"`)
  }
  if (/\bheight=["'][^"']*["']/i.test(nextTag)) {
    nextTag = nextTag.replace(/\bheight=["'][^"']*["']/i, `height="${vbH}"`)
  } else {
    nextTag = nextTag.replace(/^<svg\b/i, `<svg height="${vbH}"`)
  }
  if (/\bstyle=["']([^"']*)["']/i.test(nextTag)) {
    nextTag = nextTag.replace(
      /\bstyle=["']([^"']*)["']/i,
      (_m, existing: string) =>
        `style="${existing.replace(/max-width\s*:[^;]*;?/gi, '').trim()};max-width:100%;height:auto;"`
    )
  } else {
    nextTag = nextTag.replace(/^<svg\b/i, '<svg style="max-width:100%;height:auto;"')
  }
  return nextTag + svg.slice(openTag.length)
}

let renderQueue: Promise<unknown> = Promise.resolve()

/**
 * Serializes Mermaid `initialize` + `render` calls so multiple diagrams rendered
 * in the same frame cannot race on Mermaid's global config state.
 */
export function serializeMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const next = renderQueue.then(task, task)
  renderQueue = next.catch(() => {})
  return next
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp)$/i

export function isDirectImageUrl(src: string): boolean {
  const s = src.trim()
  return /^(?:https?:\/\/|data:image\/|blob:)/i.test(s)
}

/** True when a Markdown image `src` looks like a local/workspace image path readable via `filesApi.readFile`. */
export function isWorkspaceImagePath(src: string): boolean {
  const s = src.trim()
  if (!s || isDirectImageUrl(s) || /^[a-z][a-z0-9+.-]*:/i.test(s)) return false
  const clean = s.split(/[?#]/)[0]
  return IMAGE_EXT_RE.test(clean)
}
