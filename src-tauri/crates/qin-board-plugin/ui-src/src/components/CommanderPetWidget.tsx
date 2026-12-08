import {
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  HelpCircle,
  MessageSquare,
  MessageSquareOff,
  Palette,
  Power,
  Sparkles,
  X
} from 'lucide-react'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  buildPetNativeMenuItems,
  clampDockedPetPosition,
  computePetExpandedOffsetX,
  computePetGazeTarget,
  computePetMenuPosition,
  createPetDragController,
  createPetHitRectReporter,
  dispatchPetMenuAction,
  isPetGazeConverged,
  isVectorPetStyle,
  normalizePetHitRects,
  PET_FLOATING_COMPACT_BOUNDS,
  PET_FLOATING_MENU_FALLBACK_BOUNDS,
  PET_STYLES,
  petGifState,
  petGifUrl,
  petStateMeta,
  petStyleMeta,
  resolveFloatingPetBounds,
  stepPetGaze,
  ZERO_PET_GAZE,
  type PetDisplayState,
  type PetGazePose,
  type PetStyleId
} from '@qb/core/pet'
import { cn } from '@qb/core/utils'
import { VectorPetSprite } from './VectorPetSprite'

const MENU_WIDTH = 152
const MAIN_MENU_HEIGHT = 156
const STYLE_MENU_HEIGHT = 188
const HOVER_ENTER_DELAY_MS = 220
const HOVER_LEAVE_GRACE_MS = 120
const RESIZE_HOVER_LEAVE_GRACE_MS = 260
const POSITION_DRIFT_TOLERANCE_PX = 2
const GAZE_POLL_INTERVAL_MS = 55
const GAZE_LERP_ALPHA = 0.22

export interface CommanderPetWidgetProps {
  style: PetStyleId
  state: PetDisplayState
  bubble?: string | null
  urgent?: boolean
  showBubble?: boolean
  /** Enables real-time mouse gaze tracking (eye pupils + subtle 3D head tilt). Defaults to true. */
  gazeTracking?: boolean
  /**
   * `floating`: standalone transparent host window (`?view=pet`).
   * `docked`: compact in-plugin corner companion when host floating window is unavailable or failed.
   */
  mode?: 'floating' | 'docked'
  /** Optional initial context menu state (primarily useful for deterministic tests). */
  initialMenuOpen?: boolean
  onActivate?: () => void
  onDismissBubble?: () => void
  onChangeStyle?: (style: PetStyleId) => void
  onToggleBubble?: (showBubble: boolean) => void
  onToggleGaze?: (enabled: boolean) => void
  onClose?: () => void
}

/**
 * Hub Commander exclusive desktop pet renderer.
 * - Renders the transparent looping GIF for the active style + state (with visual fallback on load error).
 * - In `floating` mode on upgraded hosts:
 *   - Hugs the ~88px sprite inside a tight `96×96` window with zero wasted transparent skirt.
 *   - Dynamically expands upward via `setBounds(..., anchor: 'bottom-center')` when a speech bubble appears,
 *     and immediately shrinks back to `96×96` on hide/dismiss so the pet's feet stay planted.
 *   - Opens a native overflowing Chinese `popupMenu` on right-click (falling back to the compact DOM menu
 *     in `docked` mode or on older hosts without `popupMenu`).
 *   - Continuously reports tight measured DOM rects via `setHitRects` (rAF-debounced, ResizeObserver-driven,
 *     deduped) so transparent corners around the pet and bubble pass clicks through to underlying chrome.
 * - Supports press-and-drag repositioning (>5px threshold prevents accidental `onActivate` on release).
 */
export function CommanderPetWidget({
  style,
  state,
  bubble,
  urgent = false,
  showBubble = true,
  gazeTracking = true,
  mode = 'floating',
  initialMenuOpen = false,
  onActivate,
  onDismissBubble,
  onChangeStyle,
  onToggleBubble,
  onToggleGaze,
  onClose
}: CommanderPetWidgetProps) {
  const [hovered, setHovered] = useState(false)
  const [petOffsetX, setPetOffsetX] = useState(0)
  const [gifFailed, setGifFailed] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [dockedPos, setDockedPos] = useState<{ left: number; top: number } | null>(null)
  const [gaze, setGaze] = useState<PetGazePose>(ZERO_PET_GAZE)
  const [menu, setMenu] = useState<{ x: number; y: number; view: 'main' | 'styles' } | null>(
    initialMenuOpen ? { x: 8, y: 8, view: 'main' } : null
  )

  const rootRef = useRef<HTMLDivElement | null>(null)
  const petButtonRef = useRef<HTMLButtonElement | null>(null)
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const dragCtrlRef = useRef(createPetDragController())
  const dragOriginRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null)
  const hoverEnterTimerRef = useRef<number | null>(null)
  const hoverLeaveTimerRef = useRef<number | null>(null)
  const resizeGraceUntilRef = useRef(0)
  const petOffsetXRef = useRef(0)
  const nativeMenuPendingRef = useRef(false)
  const lastBoundsRef = useRef<{ width: number; height: number } | null>(null)
  const compactOriginRef = useRef<{ x: number; y: number } | null>(null)
  const expandedOriginRef = useRef<{ x: number; y: number } | null>(null)
  const dragEpochRef = useRef(0)
  const hitRectRafRef = useRef<{ id: number; isRaf: boolean } | null>(null)
  const currentGazeRef = useRef<PetGazePose>(ZERO_PET_GAZE)
  const targetGazeRef = useRef<PetGazePose>(ZERO_PET_GAZE)
  const gazeRafRef = useRef<{ id: number; isRaf: boolean } | null>(null)
  const hitRectReporterRef = useRef(
    createPetHitRectReporter((rects) => window.se?.window?.setHitRects?.(rects))
  )

  const styleInfo = petStyleMeta(style)
  const stateInfo = petStateMeta(state)
  const isVector = isVectorPetStyle(style)
  const isUnknown = state === 'unknown'
  const gifSrc = petGifUrl(style, petGifState(state))
  const visibleBubble = Boolean(!menu && showBubble && bubble && (urgent || state === 'celebrate' || isUnknown || hovered))
  const hasFallbackMenu = Boolean(menu)

  const cancelHoverEnter = useCallback(() => {
    if (hoverEnterTimerRef.current !== null) {
      window.clearTimeout(hoverEnterTimerRef.current)
      hoverEnterTimerRef.current = null
    }
  }, [])

  const cancelHoverLeave = useCallback(() => {
    if (hoverLeaveTimerRef.current !== null) {
      window.clearTimeout(hoverLeaveTimerRef.current)
      hoverLeaveTimerRef.current = null
    }
  }, [])

  const handleHoverEnter = useCallback(() => {
    cancelHoverLeave()
    if (dragging) return
    if (hovered) return
    cancelHoverEnter()
    hoverEnterTimerRef.current = window.setTimeout(() => {
      hoverEnterTimerRef.current = null
      setHovered(true)
    }, HOVER_ENTER_DELAY_MS)
  }, [cancelHoverEnter, cancelHoverLeave, dragging, hovered])

  const handleHoverLeave = useCallback(() => {
    cancelHoverEnter()
    cancelHoverLeave()
    const remainingGrace = Math.max(0, resizeGraceUntilRef.current - Date.now())
    const delayMs = Math.max(HOVER_LEAVE_GRACE_MS, remainingGrace)
    hoverLeaveTimerRef.current = window.setTimeout(() => {
      hoverLeaveTimerRef.current = null
      setHovered(false)
    }, delayMs)
  }, [cancelHoverEnter, cancelHoverLeave])

  useEffect(() => {
    return () => {
      cancelHoverEnter()
      cancelHoverLeave()
    }
  }, [cancelHoverEnter, cancelHoverLeave])

  useEffect(() => {
    setGifFailed(false)
  }, [gifSrc, isVector])

  const stopGazeRaf = useCallback(() => {
    const pending = gazeRafRef.current
    if (!pending) return
    gazeRafRef.current = null
    if (typeof window === 'undefined') return
    if (pending.isRaf && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(pending.id)
    } else {
      window.clearTimeout(pending.id)
    }
  }, [])

  const scheduleGazeRaf = useCallback(() => {
    if (typeof window === 'undefined' || gazeRafRef.current !== null) return
    if (isPetGazeConverged(currentGazeRef.current, targetGazeRef.current)) return
    const tick = () => {
      gazeRafRef.current = null
      const next = stepPetGaze(currentGazeRef.current, targetGazeRef.current, GAZE_LERP_ALPHA)
      currentGazeRef.current = next
      setGaze(next)
      if (!isPetGazeConverged(next, targetGazeRef.current)) {
        if (typeof window.requestAnimationFrame === 'function') {
          gazeRafRef.current = { id: window.requestAnimationFrame(tick), isRaf: true }
        } else {
          gazeRafRef.current = { id: window.setTimeout(tick, 16), isRaf: false }
        }
      }
    }
    if (typeof window.requestAnimationFrame === 'function') {
      gazeRafRef.current = { id: window.requestAnimationFrame(tick), isRaf: true }
    } else {
      gazeRafRef.current = { id: window.setTimeout(tick, 16), isRaf: false }
    }
  }, [])

  const updateGazeTarget = useCallback(
    (nextTarget: PetGazePose) => {
      targetGazeRef.current = nextTarget
      if (!isPetGazeConverged(currentGazeRef.current, nextTarget)) {
        scheduleGazeRaf()
      }
    },
    [scheduleGazeRaf]
  )

  useEffect(() => {
    return () => {
      stopGazeRaf()
    }
  }, [stopGazeRaf])

  // Mouse gaze tracking: polls host `getCursor()` at ~18fps (non-overlapping) in floating mode on v0.19.5+,
  // gracefully degrades to in-window `pointermove` / `pointerleave` on older hosts, docked mode, or web.
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (!gazeTracking || dragging) {
      updateGazeTarget(ZERO_PET_GAZE)
      return
    }

    let disposed = false
    let inFlight = false
    let pollTimer: number | null = null
    const getCursor = mode === 'floating' ? window.se?.window?.getCursor : undefined
    const useHostCursor = typeof getCursor === 'function'

    const pollCursorOnce = () => {
      if (disposed || !useHostCursor || inFlight) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      inFlight = true
      try {
        void Promise.resolve(getCursor())
          .then((cursor) => {
            if (disposed || !cursor) return
            if (typeof cursor.dx === 'number' && typeof cursor.dy === 'number') {
              updateGazeTarget(
                computePetGazeTarget({ dx: cursor.dx - petOffsetXRef.current, dy: cursor.dy })
              )
            }
          })
          .catch(() => {
            // Silently ignore transient cursor IPC errors on older hosts.
          })
          .finally(() => {
            inFlight = false
          })
      } catch {
        inFlight = false
      }
    }

    const stopPolling = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer)
        pollTimer = null
      }
    }

    const startPolling = () => {
      if (!useHostCursor || pollTimer !== null) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      pollCursorOnce()
      pollTimer = window.setInterval(pollCursorOnce, GAZE_POLL_INTERVAL_MS)
    }

    const onPointerMove = (e: PointerEvent) => {
      if (disposed || useHostCursor) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const btn = petButtonRef.current
      if (!btn) return
      const rect = btn.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      updateGazeTarget(computePetGazeTarget({ dx: e.clientX - cx, dy: e.clientY - cy }))
    }

    const onPointerReset = () => {
      if (disposed || useHostCursor) return
      updateGazeTarget(ZERO_PET_GAZE)
    }

    const onVisibilityChange = () => {
      if (disposed) return
      if (document.visibilityState === 'hidden') {
        stopPolling()
        stopGazeRaf()
      } else if (useHostCursor) {
        startPolling()
      }
    }

    if (useHostCursor) {
      startPolling()
    } else {
      window.addEventListener('pointermove', onPointerMove, { passive: true })
      window.addEventListener('pointerleave', onPointerReset)
      window.addEventListener('blur', onPointerReset)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      disposed = true
      stopPolling()
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerleave', onPointerReset)
      window.removeEventListener('blur', onPointerReset)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [mode, gazeTracking, dragging, updateGazeTarget, stopGazeRaf])

  const cancelPendingHitRectSync = useCallback(() => {
    const pending = hitRectRafRef.current
    if (!pending) return
    hitRectRafRef.current = null
    if (pending.isRaf && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(pending.id)
    } else if (typeof window !== 'undefined') {
      window.clearTimeout(pending.id)
    }
  }, [])

  const flushHitRectsNow = useCallback(() => {
    if (mode !== 'floating' || typeof window === 'undefined') return
    if (typeof window.se?.window?.setHitRects !== 'function') return
    const rawRects: DOMRect[] = []
    if (petButtonRef.current) rawRects.push(petButtonRef.current.getBoundingClientRect())
    if (bubbleRef.current) rawRects.push(bubbleRef.current.getBoundingClientRect())
    if (menuRef.current) rawRects.push(menuRef.current.getBoundingClientRect())
    const rects = normalizePetHitRects(rawRects, {
      width: window.innerWidth,
      height: window.innerHeight
    })
    // Keep the last valid pet hit rect during transient 0x0 frames or drag transitions.
    if (rects.length === 0) return
    hitRectReporterRef.current.report(rects)
  }, [mode])

  const scheduleHitRectSync = useCallback(() => {
    if (mode !== 'floating' || typeof window === 'undefined') return
    if (typeof window.se?.window?.setHitRects !== 'function') return
    if (hitRectRafRef.current !== null) return
    if (typeof window.requestAnimationFrame === 'function') {
      const id = window.requestAnimationFrame(() => {
        hitRectRafRef.current = null
        flushHitRectsNow()
      })
      hitRectRafRef.current = { id, isRaf: true }
    } else {
      const id = window.setTimeout(() => {
        hitRectRafRef.current = null
        flushHitRectsNow()
      }, 0)
      hitRectRafRef.current = { id, isRaf: false }
    }
  }, [mode, flushHitRectsNow])

  // Reset deduplication state on unmount / mode change without clearing native hit rects (avoids blocking drag).
  useEffect(() => {
    return () => {
      cancelPendingHitRectSync()
      hitRectReporterRef.current.reset()
      lastBoundsRef.current = null
    }
  }, [mode, cancelPendingHitRectSync])

  // Dynamic anchored window sizing in `floating` mode (expands upward for bubbles / fallback DOM menu, shrinks to 96×96).
  useEffect(() => {
    if (mode !== 'floating' || typeof window === 'undefined') return
    const setBounds = window.se?.window?.setBounds
    if (typeof setBounds !== 'function') return

    const target = resolveFloatingPetBounds({
      hasBubble: visibleBubble,
      hasFallbackMenu,
      supportsDynamicBounds: true
    })

    const prevBounds = lastBoundsRef.current
    if (
      prevBounds &&
      prevBounds.width === target.width &&
      prevBounds.height === target.height
    ) {
      return
    }

    const expandingFromCompact =
      (visibleBubble || hasFallbackMenu) &&
      (!prevBounds || (prevBounds.width <= 110 && prevBounds.height <= 110))
    const shrinkingToCompact = !visibleBubble && !hasFallbackMenu

    lastBoundsRef.current = { width: target.width, height: target.height }
    let cancelled = false
    const myEpoch = dragEpochRef.current

    const applyBounds = async () => {
      resizeGraceUntilRef.current = Date.now() + RESIZE_HOVER_LEAVE_GRACE_MS
      const getPosition = window.se?.window?.getPosition
      if (expandingFromCompact && !compactOriginRef.current && typeof getPosition === 'function') {
        try {
          const pos = await Promise.resolve(getPosition())
          if (
            !cancelled &&
            dragEpochRef.current === myEpoch &&
            pos &&
            typeof pos.x === 'number' &&
            typeof pos.y === 'number' &&
            Number.isFinite(pos.x) &&
            Number.isFinite(pos.y)
          ) {
            compactOriginRef.current = { x: pos.x, y: pos.y }
          }
        } catch {
          // Fall back to pure anchor math if getPosition fails.
        }
      }
      if (cancelled || dragEpochRef.current !== myEpoch) return

      let savedOrigin: { x: number; y: number } | null = shrinkingToCompact ? compactOriginRef.current : null
      const expectedExpandedOrigin = shrinkingToCompact ? expandedOriginRef.current : null
      if (shrinkingToCompact) {
        compactOriginRef.current = null
        expandedOriginRef.current = null
        petOffsetXRef.current = 0
        setPetOffsetX(0)
      }

      // Verify the user did not drag the expanded window elsewhere before restoring savedOrigin.
      if (savedOrigin && expectedExpandedOrigin && typeof getPosition === 'function') {
        try {
          const livePos = await Promise.resolve(getPosition())
          if (cancelled || dragEpochRef.current !== myEpoch) return
          if (
            livePos &&
            typeof livePos.x === 'number' &&
            typeof livePos.y === 'number' &&
            Number.isFinite(livePos.x) &&
            Number.isFinite(livePos.y)
          ) {
            const movedByUser =
              Math.abs(livePos.x - expectedExpandedOrigin.x) > POSITION_DRIFT_TOLERANCE_PX ||
              Math.abs(livePos.y - expectedExpandedOrigin.y) > POSITION_DRIFT_TOLERANCE_PX
            if (movedByUser) {
              savedOrigin = null
            }
          }
        } catch {
          // If live position check fails, shrink in place rather than risking teleportation.
          savedOrigin = null
        }
      }
      if (cancelled || dragEpochRef.current !== myEpoch) return

      try {
        resizeGraceUntilRef.current = Date.now() + RESIZE_HOVER_LEAVE_GRACE_MS
        const applied = await Promise.resolve(
          savedOrigin
            ? setBounds({
                width: target.width,
                height: target.height,
                x: savedOrigin.x,
                y: savedOrigin.y,
                anchor: target.anchor
              })
            : setBounds({
                width: target.width,
                height: target.height,
                anchor: target.anchor
              })
        )
        if (!cancelled && dragEpochRef.current === myEpoch) {
          resizeGraceUntilRef.current = Date.now() + RESIZE_HOVER_LEAVE_GRACE_MS
          if (
            expandingFromCompact &&
            applied &&
            typeof applied.x === 'number' &&
            typeof applied.y === 'number' &&
            Number.isFinite(applied.x) &&
            Number.isFinite(applied.y)
          ) {
            expandedOriginRef.current = { x: applied.x, y: applied.y }
            const compactOrigin = compactOriginRef.current
            const nextOffsetX = compactOrigin
              ? computePetExpandedOffsetX({
                  compactX: compactOrigin.x,
                  expandedX: applied.x,
                  compactWidth: PET_FLOATING_COMPACT_BOUNDS.width,
                  expandedWidth:
                    typeof applied.width === 'number' && Number.isFinite(applied.width)
                      ? applied.width
                      : target.width
                })
              : 0
            petOffsetXRef.current = nextOffsetX
            setPetOffsetX(nextOffsetX)
          } else if (shrinkingToCompact) {
            petOffsetXRef.current = 0
            setPetOffsetX(0)
          }
          scheduleHitRectSync()
          window.setTimeout(() => {
            if (!cancelled) scheduleHitRectSync()
          }, 60)
        }
      } catch {
        // Ignore bounds update failures on legacy hosts.
      }
    }

    void applyBounds()
    return () => {
      cancelled = true
    }
  }, [mode, visibleBubble, hasFallbackMenu, scheduleHitRectSync])

  // Measure and report tight hit-test rects whenever layout, bubble, menu, or viewport size changes.
  useEffect(() => {
    if (mode !== 'floating' || typeof window === 'undefined') return
    if (typeof window.se?.window?.setHitRects !== 'function') return

    scheduleHitRectSync()

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => {
        scheduleHitRectSync()
      })
      if (rootRef.current) ro.observe(rootRef.current)
      if (petButtonRef.current) ro.observe(petButtonRef.current)
      if (bubbleRef.current) ro.observe(bubbleRef.current)
      if (menuRef.current) ro.observe(menuRef.current)
    }

    window.addEventListener('resize', scheduleHitRectSync)
    return () => {
      window.removeEventListener('resize', scheduleHitRectSync)
      ro?.disconnect()
    }
  }, [mode, visibleBubble, bubble, hasFallbackMenu, menu?.view, state, style, gifFailed, dragging, petOffsetX, scheduleHitRectSync])

  // Close fallback DOM context menu on outside click, Escape, or window blur.
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return
      close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', close)
    }
  }, [menu])

  // Keep a user-repositioned docked pet inside the viewport on window resize.
  useEffect(() => {
    if (mode !== 'docked' || !dockedPos) return
    const onResize = () => {
      const rect = rootRef.current?.getBoundingClientRect()
      const width = rect?.width || 108
      const height = rect?.height || 108
      setDockedPos((prev) =>
        prev
          ? clampDockedPetPosition({
              left: prev.left,
              top: prev.top,
              width,
              height,
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight
            })
          : prev
      )
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [mode, dockedPos])

  // Attach global pointermove/pointerup listeners to track drag smoothly across viewport edges.
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const step = dragCtrlRef.current.move(e.pointerId, e.clientX, e.clientY)
      if (!step.dragging) return
      if (step.justEnteredDrag) {
        setDragging(true)
        setMenu(null)
        cancelHoverEnter()
        setHovered(false)
        dragEpochRef.current += 1
        compactOriginRef.current = null
        expandedOriginRef.current = null
        petOffsetXRef.current = 0
        setPetOffsetX(0)
      }
      if (mode === 'floating') {
        if (dragCtrlRef.current.markNativeDragTriggered()) {
          const startDrag = window.se?.window?.startDragging
          if (typeof startDrag === 'function') {
            void Promise.resolve(startDrag())
              .catch(() => {})
              .finally(() => {
                // macOS `performWindowDragWithEvent:` swallows `pointerup`; always reset drag state
                // once the native drag loop returns so hover & subsequent clicks keep working.
                dragCtrlRef.current.reset()
                setDragging(false)
                dragOriginRef.current = null
                scheduleHitRectSync()
              })
          }
        }
        return
      }
      const origin = dragOriginRef.current
      if (!origin) return
      setDockedPos(
        clampDockedPetPosition({
          left: origin.left + step.dx,
          top: origin.top + step.dy,
          width: origin.width,
          height: origin.height,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight
        })
      )
    }

    const onPointerEnd = (e: PointerEvent) => {
      dragCtrlRef.current.end(e.pointerId)
      setDragging(false)
      dragOriginRef.current = null
    }

    const onWindowBlur = () => {
      dragCtrlRef.current.reset()
      setDragging(false)
      dragOriginRef.current = null
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerEnd)
    window.addEventListener('pointercancel', onPointerEnd)
    window.addEventListener('blur', onWindowBlur)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerEnd)
      window.removeEventListener('pointercancel', onPointerEnd)
      window.removeEventListener('blur', onWindowBlur)
    }
  }, [mode, cancelHoverEnter, scheduleHitRectSync])

  const handlePetPointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return
      cancelHoverEnter()
      if (dragCtrlRef.current.begin(e.pointerId, e.clientX, e.clientY, e.button)) {
        if (mode === 'docked' && rootRef.current) {
          const rect = rootRef.current.getBoundingClientRect()
          dragOriginRef.current = {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height
          }
        } else {
          dragOriginRef.current = null
        }
      }
    },
    [cancelHoverEnter, mode]
  )

  const handlePetClick = useCallback(() => {
    if (dragCtrlRef.current.shouldSuppressClick()) return
    cancelHoverEnter()
    cancelHoverLeave()
    setHovered(false)
    setMenu(null)
    onActivate?.()
  }, [cancelHoverEnter, cancelHoverLeave, onActivate])

  const handleBubbleClick = useCallback(() => {
    cancelHoverEnter()
    cancelHoverLeave()
    setHovered(false)
    setMenu(null)
    onActivate?.()
  }, [cancelHoverEnter, cancelHoverLeave, onActivate])

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      cancelHoverEnter()
      cancelHoverLeave()
      setHovered(false)

      const popupMenu = mode === 'floating' && typeof window !== 'undefined' ? window.se?.window?.popupMenu : undefined
      if (typeof popupMenu === 'function') {
        if (nativeMenuPendingRef.current) return
        setMenu(null)
        nativeMenuPendingRef.current = true
        const items = buildPetNativeMenuItems({
          style,
          showBubble,
          gazeTracking,
          canActivate: true,
          canToggleBubble: Boolean(onToggleBubble),
          canToggleGaze: Boolean(onToggleGaze),
          canChangeStyle: Boolean(onChangeStyle),
          canClose: Boolean(onClose)
        })
        const clientX = Math.round(e.clientX)
        const clientY = Math.round(e.clientY)
        void Promise.resolve(popupMenu(items, { x: clientX, y: clientY }))
          .then((res) => {
            if (res && res.selected && res.actionId) {
              dispatchPetMenuAction(res.actionId, {
                showBubble,
                gazeTracking,
                onActivate,
                onToggleBubble,
                onToggleGaze,
                onChangeStyle,
                onClose
              })
            }
          })
          .catch(() => {
            setMenu({ x: clientX, y: clientY, view: 'main' })
          })
          .finally(() => {
            nativeMenuPendingRef.current = false
          })
        return
      }

      setMenu({ x: e.clientX, y: e.clientY, view: 'main' })
    },
    [
      mode,
      style,
      showBubble,
      gazeTracking,
      onActivate,
      onToggleBubble,
      onToggleGaze,
      onChangeStyle,
      onClose,
      cancelHoverEnter,
      cancelHoverLeave
    ]
  )

  const floatingCanExpand =
    mode === 'floating' && typeof window !== 'undefined' && typeof window.se?.window?.setBounds === 'function'
  const fallbackViewportWidth =
    typeof window !== 'undefined'
      ? floatingCanExpand
        ? Math.max(window.innerWidth, PET_FLOATING_MENU_FALLBACK_BOUNDS.width)
        : window.innerWidth
      : 240
  const fallbackViewportHeight =
    typeof window !== 'undefined'
      ? floatingCanExpand
        ? Math.max(window.innerHeight, PET_FLOATING_MENU_FALLBACK_BOUNDS.height)
        : window.innerHeight
      : 220

  const menuPos = menu
    ? computePetMenuPosition({
        x: menu.x,
        y: menu.y,
        menuWidth: MENU_WIDTH,
        menuHeight: menu.view === 'styles' ? STYLE_MENU_HEIGHT : MAIN_MENU_HEIGHT,
        viewportWidth: fallbackViewportWidth,
        viewportHeight: fallbackViewportHeight
      })
    : null

  const hasActiveGaze =
    Math.abs(gaze.tiltX) > 0.01 ||
    Math.abs(gaze.tiltY) > 0.01 ||
    Math.abs(gaze.shiftX) > 0.01 ||
    Math.abs(gaze.shiftY) > 0.01
  const gazeTransform = hasActiveGaze
    ? `perspective(280px) translate3d(${gaze.shiftX.toFixed(2)}px, ${gaze.shiftY.toFixed(2)}px, 0) rotateY(${gaze.tiltY.toFixed(2)}deg) rotateX(${gaze.tiltX.toFixed(2)}deg)`
    : undefined

  return (
    <div
      ref={rootRef}
      data-pet-mode={mode}
      data-pet-state={state}
      onContextMenu={handleContextMenu}
      style={
        mode === 'docked' && dockedPos
          ? { left: dockedPos.left, top: dockedPos.top, right: 'auto', bottom: 'auto' }
          : undefined
      }
      className={cn(
        'relative flex select-none flex-col items-center justify-end bg-transparent',
        mode === 'floating' ? 'h-full w-full p-1' : 'pointer-events-none fixed bottom-4 right-4 z-30'
      )}
    >
      {visibleBubble ? (
        <div
          ref={bubbleRef}
          data-pet-bubble="true"
          onMouseEnter={handleHoverEnter}
          onMouseLeave={handleHoverLeave}
          onContextMenu={handleContextMenu}
          onClick={handleBubbleClick}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              handleBubbleClick()
            }
          }}
          className={cn(
            'pointer-events-auto mb-1.5 flex max-w-[220px] cursor-pointer items-start gap-1.5 rounded-2xl border px-2.5 py-1.5 text-[11.5px] leading-snug shadow-xl backdrop-blur-md transition-transform hover:scale-[1.02]',
            mode === 'floating' && 'max-h-[80px] overflow-hidden',
            urgent
              ? 'border-[color-mix(in_srgb,var(--qb-wait)_65%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_18%,var(--qb-elevated))] text-foreground'
              : isUnknown
                ? 'border-border/80 bg-popover/90 text-muted-foreground'
                : 'border-border/80 bg-popover/95 text-foreground'
          )}
        >
          {urgent ? (
            <Sparkles className="mt-0.5 size-3.5 shrink-0 text-[var(--qb-wait)]" />
          ) : isUnknown ? (
            <HelpCircle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          ) : null}
          <span className="min-w-0 flex-1 break-words">{bubble}</span>
          {onDismissBubble ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                cancelHoverEnter()
                cancelHoverLeave()
                setHovered(false)
                onDismissBubble()
              }}
              className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground"
              aria-label="关闭气泡"
            >
              <X className="size-2.5" />
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        data-pet-anchor-wrap="true"
        data-pet-offset-x={mode === 'floating' ? String(petOffsetX) : '0'}
        onMouseEnter={handleHoverEnter}
        onMouseLeave={handleHoverLeave}
        style={
          mode === 'floating' && petOffsetX !== 0
            ? { transform: `translateX(${petOffsetX}px)` }
            : undefined
        }
        className="pointer-events-auto group relative flex flex-col items-center"
      >
        {mode === 'docked' && onClose ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onClose()
            }}
            className="absolute -right-1 -top-1 z-10 inline-flex size-5 items-center justify-center rounded-full border border-border bg-popover/90 text-muted-foreground opacity-0 shadow transition-opacity group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100"
            title="关闭桌宠"
            aria-label="关闭桌宠"
          >
            <X className="size-3" />
          </button>
        ) : null}

        <button
          ref={petButtonRef}
          type="button"
          data-pet-sprite="true"
          onPointerDown={handlePetPointerDown}
          onClick={handlePetClick}
          onContextMenu={handleContextMenu}
          title={`${styleInfo.name} · ${stateInfo.label}（点击打开主总控，拖拽挪位，右键菜单）`}
          aria-label={`主总控桌宠：${styleInfo.name}，当前状态：${stateInfo.label}，点击打开主总控`}
          className={cn(
            'relative flex shrink-0 touch-none items-center justify-center rounded-2xl bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
            mode === 'floating' ? 'size-[88px]' : 'size-[96px] sm:size-[108px]',
            dragging ? 'cursor-grabbing' : 'cursor-grab'
          )}
        >
          <div
            data-pet-gaze-layer="true"
            data-gaze-pupil-x={gaze.pupilX.toFixed(3)}
            data-gaze-pupil-y={gaze.pupilY.toFixed(3)}
            className="flex h-full w-full items-center justify-center"
            style={gazeTransform ? { transform: gazeTransform } : undefined}
          >
            {isVector ? (
              <VectorPetSprite
                style={style}
                state={state}
                pupilX={gaze.pupilX}
                pupilY={gaze.pupilY}
                className={cn(
                  'transition-transform',
                  dragging ? 'scale-[0.98]' : 'group-hover:scale-105 group-active:scale-95'
                )}
              />
            ) : gifFailed ? (
              <span
                data-pet-fallback="true"
                className={cn(
                  'flex h-full w-full flex-col items-center justify-center gap-1 rounded-2xl border border-border/80 bg-popover/90 px-2 text-center text-[11px] font-medium text-foreground shadow-lg transition-transform',
                  dragging ? 'scale-[0.98]' : 'group-hover:scale-105 group-active:scale-95'
                )}
              >
                <Sparkles className="size-5 text-primary" />
                <span className="max-w-full truncate">{styleInfo.name}</span>
                <span className="text-[10px] text-muted-foreground">{stateInfo.label}</span>
              </span>
            ) : (
              <img
                src={gifSrc}
                alt={`${styleInfo.name} - ${stateInfo.label}`}
                draggable={false}
                onLoad={() => scheduleHitRectSync()}
                onError={() => {
                  console.warn('qin-board: pet gif failed to load', gifSrc)
                  setGifFailed(true)
                  scheduleHitRectSync()
                }}
                className={cn(
                  'h-full w-full object-contain drop-shadow-[0_6px_12px_rgba(0,0,0,0.35)] transition-[opacity,transform]',
                  dragging ? 'scale-[0.98]' : 'group-hover:scale-105 group-active:scale-95',
                  isUnknown && 'opacity-65 grayscale-[45%]'
                )}
                style={styleInfo.pixelated ? { imageRendering: 'pixelated' } : undefined}
              />
            )}
          </div>
          {urgent ? (
            <span
              className="absolute right-1.5 top-1.5 flex size-2.5 animate-ping rounded-full bg-[var(--qb-wait)] ring-2 ring-background"
              aria-hidden="true"
            />
          ) : isUnknown ? (
            <span
              title="主控连接未知"
              className="absolute right-1 top-1 inline-flex size-4 items-center justify-center rounded-full border border-border bg-popover/95 text-[10px] font-bold text-muted-foreground shadow"
              aria-hidden="true"
            >
              ?
            </span>
          ) : null}
        </button>
      </div>

      {menu && menuPos ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label="桌宠菜单"
          data-pet-context-menu={menu.view}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          style={{ left: menuPos.left, top: menuPos.top, width: MENU_WIDTH }}
          className="pointer-events-auto fixed z-50 overflow-hidden rounded-xl border border-border/90 bg-popover/95 p-1 text-[11.5px] text-popover-foreground shadow-2xl backdrop-blur-md"
        >
          {menu.view === 'main' ? (
            <div className="flex flex-col gap-0.5">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  onActivate?.()
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-foreground transition-colors hover:bg-secondary/80"
              >
                <ExternalLink className="size-3.5 shrink-0 text-primary" />
                <span className="flex-1 truncate">打开主总控</span>
              </button>

              {onChangeStyle ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => setMenu((prev) => (prev ? { ...prev, view: 'styles' } : prev))}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-foreground transition-colors hover:bg-secondary/80"
                >
                  <Palette className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="flex-1 truncate">切换形象</span>
                  <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                </button>
              ) : null}

              {onToggleBubble ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenu(null)
                    onToggleBubble(!showBubble)
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-foreground transition-colors hover:bg-secondary/80"
                >
                  {showBubble ? (
                    <MessageSquareOff className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="flex-1 truncate">{showBubble ? '隐藏气泡' : '显示气泡'}</span>
                </button>
              ) : null}

              {onToggleGaze ? (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={gazeTracking}
                  onClick={() => {
                    setMenu(null)
                    onToggleGaze(!gazeTracking)
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-foreground transition-colors hover:bg-secondary/80"
                >
                  {gazeTracking ? (
                    <Eye className="size-3.5 shrink-0 text-primary" />
                  ) : (
                    <EyeOff className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="flex-1 truncate">视线追踪鼠标</span>
                  {gazeTracking ? <Check className="size-3 shrink-0 text-primary" /> : null}
                </button>
              ) : null}

              {onClose ? (
                <>
                  <div className="my-0.5 h-px bg-border/60" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenu(null)
                      onClose()
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-destructive transition-colors hover:bg-destructive/15"
                  >
                    <Power className="size-3.5 shrink-0" />
                    <span className="flex-1 truncate">关闭桌宠</span>
                  </button>
                </>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              <button
                type="button"
                role="menuitem"
                onClick={() => setMenu((prev) => (prev ? { ...prev, view: 'main' } : prev))}
                className="flex w-full items-center gap-1.5 border-b border-border/60 px-2 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <ChevronLeft className="size-3 shrink-0" />
                <span>切换形象</span>
              </button>
              <div className="max-h-[146px] space-y-0.5 overflow-y-auto pr-0.5">
                {PET_STYLES.map((item) => {
                  const active = item.id === style
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      onClick={() => {
                        setMenu(null)
                        onChangeStyle?.(item.id)
                      }}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-secondary/80',
                        active ? 'bg-primary/12 font-medium text-primary' : 'text-foreground'
                      )}
                    >
                      <span className="truncate">{item.name}</span>
                      {active ? <Check className="size-3 shrink-0" /> : null}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
