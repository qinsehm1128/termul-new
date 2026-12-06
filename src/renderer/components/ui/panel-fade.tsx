import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { cn } from '@/lib/utils'

const FADE_MS = 140
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

let sharedMql: MediaQueryList | null = null
let sharedMqlSource: typeof window.matchMedia | undefined
let attachedMql: MediaQueryList | null = null
const reducedMotionListeners = new Set<() => void>()

function getReducedMotionMql(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return null
  }
  if (!sharedMql || sharedMqlSource !== window.matchMedia) {
    sharedMql = window.matchMedia(REDUCED_MOTION_QUERY)
    sharedMqlSource = window.matchMedia
  }
  return sharedMql
}

function handleReducedMotionChange(): void {
  for (const listener of reducedMotionListeners) {
    listener()
  }
}

function subscribeReducedMotion(listener: () => void): () => void {
  reducedMotionListeners.add(listener)
  const mql = getReducedMotionMql()
  if (mql && attachedMql !== mql) {
    attachedMql?.removeEventListener?.('change', handleReducedMotionChange)
    attachedMql = mql
    mql.addEventListener?.('change', handleReducedMotionChange)
  }
  return () => {
    reducedMotionListeners.delete(listener)
    if (reducedMotionListeners.size === 0 && attachedMql) {
      attachedMql.removeEventListener?.('change', handleReducedMotionChange)
      attachedMql = null
    }
  }
}

function getReducedMotionSnapshot(): boolean {
  return getReducedMotionMql()?.matches === true
}

function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, getReducedMotionSnapshot, () => false)
}

interface PanelFadeProps {
  open: boolean
  children: ReactNode
  className?: string
  /** Keep panel mounted after first open using `hidden` + `inert` + `content-visibility: hidden`. Defaults to `true`. */
  keepAlive?: boolean
  'data-testid'?: string
}

/**
 * Opacity-only show/hide for IDE side rails. Width/height stay with the child
 * so toggling does not tween layout or scrollports. Once mounted, closed panels
 * stay alive in `hidden` + `inert` + `content-visibility: hidden` mode by default
 * so reopening is instant with zero React remount or scroll reset.
 */
export function PanelFade({
  open,
  children,
  className,
  keepAlive = true,
  'data-testid': testId = 'panel-fade'
}: PanelFadeProps): React.JSX.Element | null {
  const reduced = usePrefersReducedMotion()
  const duration = reduced ? 0 : FADE_MS
  const [hasMounted, setHasMounted] = useState(open)
  const [hidden, setHidden] = useState(!open)
  const [visible, setVisible] = useState(open)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open) {
      setHasMounted(true)
      setHidden(false)
      if (reduced) {
        setVisible(true)
        return
      }
      const frame = window.requestAnimationFrame(() => setVisible(true))
      return () => window.cancelAnimationFrame(frame)
    }

    setVisible(false)
    if (duration === 0) {
      setHidden(true)
      return
    }
    const timeout = window.setTimeout(() => setHidden(true), duration)
    return () => window.clearTimeout(timeout)
  }, [duration, open, reduced])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const isInert = !open || hidden
    el.inert = isInert
    if (isInert) {
      el.setAttribute('inert', '')
    } else {
      el.removeAttribute('inert')
    }
  }, [open, hidden])

  if (!hasMounted) return null
  if (!keepAlive && hidden && !open) return null

  return (
    <div
      ref={containerRef}
      hidden={hidden}
      data-testid={testId}
      data-panel-fade=""
      data-state={visible ? 'open' : 'closed'}
      style={hidden ? { contentVisibility: 'hidden' } : undefined}
      className={cn(
        'min-h-0 overflow-hidden',
        !reduced &&
          'transition-opacity duration-[var(--duration-fast)] ease-[var(--ease-out-expo)] motion-reduce:transition-none',
        visible ? 'opacity-100' : 'pointer-events-none opacity-0',
        className,
        hidden && 'hidden'
      )}
    >
      {children}
    </div>
  )
}
