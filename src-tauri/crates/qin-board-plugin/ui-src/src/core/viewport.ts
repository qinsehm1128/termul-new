import { useEffect, useState } from 'react'

export interface LocationParts {
  search?: string
  hash?: string
}

function flagTruthy(val: string | null): boolean {
  if (!val) return false
  const v = val.trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes'
}

/**
 * Detects whether the plugin is hosted inside a compact/native embedded shell
 * (e.g. iOS SeRemote passing `?embed=1` or `#embed=1`), which already renders
 * its own native top navigation bar and refresh button.
 */
export function isEmbeddedView(loc?: LocationParts | null): boolean {
  const target = loc ?? (typeof window !== 'undefined' ? window.location : null)
  if (!target) return false
  try {
    if (target.search) {
      const q = new URLSearchParams(target.search.startsWith('?') ? target.search.slice(1) : target.search)
      if (flagTruthy(q.get('embed')) || flagTruthy(q.get('embedded'))) return true
    }
    if (target.hash) {
      const raw = target.hash.startsWith('#') ? target.hash.slice(1) : target.hash
      const h = new URLSearchParams(raw)
      if (flagTruthy(h.get('embed')) || flagTruthy(h.get('embedded'))) return true
    }
  } catch {
    // malformed URL params
  }
  return false
}

export function isCompactViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(max-width: 639px)').matches
}

/**
 * Reactive compact/embedded detector. Returns `{ embedded, compact }` where:
 * - `embedded`: host explicitly signalled embedded mode (`embed=1`)
 * - `compact`: viewport width < 640px (phone / narrow pane)
 */
export function useViewportMode(): { embedded: boolean; compact: boolean } {
  const [embedded] = useState(() => isEmbeddedView())
  const [compact, setCompact] = useState(() => isCompactViewport())

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(max-width: 639px)')
    const onChange = () => setCompact(mq.matches)
    onChange()
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    }
    mq.addListener(onChange)
    return () => mq.removeListener(onChange)
  }, [])

  return { embedded, compact }
}

/**
 * Keeps `--qb-vh` synced with `window.visualViewport.height` on mobile browsers
 * / iOS WKWebView so opening the soft keyboard shrinks the layout cleanly
 * without pushing the header off-screen or leaving dead space below the composer.
 */
export function useVisualViewportSync(): void {
  useEffect(() => {
    if (typeof window === 'undefined') return
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => {
      const h = Math.round(vv.height)
      if (h > 180) {
        document.documentElement.style.setProperty('--qb-vh', `${h}px`)
      }
    }
    sync()
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    return () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
      document.documentElement.style.removeProperty('--qb-vh')
    }
  }, [])
}
