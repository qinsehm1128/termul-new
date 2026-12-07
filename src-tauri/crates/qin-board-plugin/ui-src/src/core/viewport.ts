import { useEffect, useState } from 'react'
import { isPetViewMode } from './pet'

export interface LocationParts {
  search?: string
  hash?: string
}

export interface EmbeddedCheckEnv {
  location?: LocationParts | null
  host?: { embedded?: boolean } | null
  dataset?: { seEmbedded?: string } | null
}

function flagTruthy(val: string | null | undefined): boolean {
  if (!val) return false
  const v = val.trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes'
}

function isLocationParts(arg: LocationParts | EmbeddedCheckEnv): arg is LocationParts {
  return 'search' in arg || 'hash' in arg
}

/**
 * Detects whether the plugin is hosted inside a compact/native embedded shell
 * (e.g. iOS SeRemote). Checks all three host-provided signals in priority order:
 * 1. `window.se.host.embedded === true` (SDK contract from `se-plugin-ui.js`)
 * 2. `document.documentElement.dataset.seEmbedded === '1'` (`:root[data-se-embedded="1"]`)
 * 3. URL query/hash `embed=1` or `embedded=1` (`#sessionId=...&embedded=1`)
 */
export function isEmbeddedView(arg?: LocationParts | EmbeddedCheckEnv | null): boolean {
  const env: EmbeddedCheckEnv =
    arg === null
      ? { location: null, host: null, dataset: null }
      : arg && isLocationParts(arg)
        ? { location: arg, host: null, dataset: null }
        : arg ?? {
            location: typeof window !== 'undefined' ? window.location : null,
            host: typeof window !== 'undefined' ? window.se?.host ?? null : null,
            dataset: typeof document !== 'undefined' ? document.documentElement.dataset : null
          }

  if (env.host?.embedded === true) return true
  if (flagTruthy(env.dataset?.seEmbedded)) return true

  const target = env.location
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
 * - `embedded`: host explicitly signalled embedded mode (`se.host.embedded`, `data-se-embedded="1"`, or `embedded=1`)
 * - `compact`: viewport width < 640px (phone / narrow pane)
 */
export function useViewportMode(): { embedded: boolean; compact: boolean } {
  const [embedded, setEmbedded] = useState(() => isEmbeddedView())
  const [compact, setCompact] = useState(() => isCompactViewport())

  useEffect(() => {
    const syncEmbedded = () => setEmbedded(isEmbeddedView())
    syncEmbedded()
    let obs: MutationObserver | null = null
    if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
      obs = new MutationObserver(syncEmbedded)
      obs.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-se-embedded']
      })
    }

    let cleanupMq: (() => void) | null = null
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(max-width: 639px)')
      const onChange = () => setCompact(mq.matches)
      onChange()
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onChange)
        cleanupMq = () => mq.removeEventListener('change', onChange)
      } else {
        mq.addListener(onChange)
        cleanupMq = () => mq.removeListener(onChange)
      }
    }

    return () => {
      obs?.disconnect()
      cleanupMq?.()
    }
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
    // The floating pet window dynamically resizes between 96×96 and 236×184.
    // Never pin `--qb-vh` in pet view mode — leaving a stale 184px height after
    // shrinking back to 96px pushes the bottom-aligned sprite out of the window.
    if (isPetViewMode()) {
      document.documentElement.style.removeProperty('--qb-vh')
      return
    }
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => {
      const h = Math.round(vv.height)
      if (h > 180) {
        document.documentElement.style.setProperty('--qb-vh', `${h}px`)
      } else {
        document.documentElement.style.removeProperty('--qb-vh')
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
