import { useEffect, useRef, useState } from 'react'

/** Default delay before surfacing a busy indicator (keeps 0–200ms operations flicker-free). */
export const DEFAULT_DEFERRED_BUSY_DELAY_MS = 200

/**
 * Delay surfacing a busy/loading indicator so fast operations (< `delayMs`,
 * default 200ms) produce zero visual change. Optionally holds the indicator
 * visible for `minVisibleMs` once shown to prevent a single-frame flash.
 */
export function useDeferredBusy(
  busy: boolean,
  delayMs: number = DEFAULT_DEFERRED_BUSY_DELAY_MS,
  minVisibleMs = 0
): boolean {
  const [visible, setVisible] = useState<boolean>(() => busy && delayMs <= 0)
  const shownAtRef = useRef<number | null>(busy && delayMs <= 0 ? Date.now() : null)

  useEffect(() => {
    if (busy) {
      if (visible) return
      if (delayMs <= 0) {
        shownAtRef.current = Date.now()
        setVisible(true)
        return
      }
      const timer = setTimeout(() => {
        shownAtRef.current = Date.now()
        setVisible(true)
      }, delayMs)
      return () => clearTimeout(timer)
    }

    if (!visible) {
      shownAtRef.current = null
      return
    }

    if (minVisibleMs > 0 && shownAtRef.current !== null) {
      const elapsed = Date.now() - shownAtRef.current
      const remaining = minVisibleMs - elapsed
      if (remaining > 0) {
        const timer = setTimeout(() => {
          shownAtRef.current = null
          setVisible(false)
        }, remaining)
        return () => clearTimeout(timer)
      }
    }

    shownAtRef.current = null
    setVisible(false)
    return undefined
  }, [busy, delayMs, minVisibleMs, visible])

  return visible
}
