import { useCallback, useEffect, useRef } from 'react'
import { cn } from '@/lib/utils'

/** Body classes applied during drag so native/guest webviews & iframes pass pointer events through. */
export const PANEL_RESIZE_DRAGGING_CLASS = 'se-panel-resizing'
export const WEBVIEW_POINTER_PASSTHROUGH_CLASS = 'webview-pointer-passthrough'
export const PANEL_RESIZE_DRAGGING_EVENT = 'se:panel-resize-dragging'

interface PanelResizeHandleProps {
  axis: 'x' | 'y'
  /** When true, dragging toward the start of the axis shrinks the size. */
  invert?: boolean
  value: number
  min: number
  max: number
  onChange: (next: number) => void
  label: string
  title: string
  /** Optional custom CSS variable updated directly on the target container during drag. */
  cssVarName?: string
  /** Optional explicit container element to mutate during drag (defaults to handle's parentElement). */
  targetRef?: React.RefObject<HTMLElement | null>
  className?: string
}

function clampSize(next: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, next))
}

function setBodyResizingState(dragging: boolean, axis: 'x' | 'y'): void {
  if (typeof document === 'undefined') return
  if (dragging) {
    document.body.style.userSelect = 'none'
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize'
    document.body.classList.add(PANEL_RESIZE_DRAGGING_CLASS, WEBVIEW_POINTER_PASSTHROUGH_CLASS)
    document.body.dataset.panelResizing = axis
  } else {
    document.body.style.userSelect = ''
    document.body.style.cursor = ''
    document.body.classList.remove(PANEL_RESIZE_DRAGGING_CLASS, WEBVIEW_POINTER_PASSTHROUGH_CLASS)
    delete document.body.dataset.panelResizing
  }
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(PANEL_RESIZE_DRAGGING_EVENT, {
        detail: { dragging, axis }
      })
    )
  }
}

/**
 * Zero-rerender panel resize handle (P1-4).
 *
 * Uses `setPointerCapture` + direct DOM CSS variable and inline dimension
 * mutation during `pointermove` so dragging triggers zero React re-renders,
 * committing `onChange` once on `pointerup`. Also toggles webview
 * pointer-passthrough classes on `document.body` while dragging.
 */
export function PanelResizeHandle({
  axis,
  invert = false,
  value,
  min,
  max,
  onChange,
  label,
  title,
  cssVarName = '--panel-resize-size',
  targetRef,
  className
}: PanelResizeHandleProps): React.JSX.Element {
  const dragRef = useRef<{
    pointerId: number
    start: number
    size: number
    current: number
    handleEl: HTMLButtonElement
    targetEl: HTMLElement | null
  } | null>(null)
  const cleanupRef = useRef<(() => void) | null>(null)

  const commitAndStopDrag = useCallback(
    (commit: boolean) => {
      const drag = dragRef.current
      if (!drag) return
      dragRef.current = null

      if (
        typeof drag.handleEl.hasPointerCapture === 'function' &&
        typeof drag.handleEl.releasePointerCapture === 'function'
      ) {
        try {
          if (drag.handleEl.hasPointerCapture(drag.pointerId)) {
            drag.handleEl.releasePointerCapture(drag.pointerId)
          }
        } catch {
          // Ignore invalid pointerId release errors in synthetic test events.
        }
      }

      if (drag.targetEl) {
        drag.targetEl.style.removeProperty(cssVarName)
      }

      setBodyResizingState(false, axis)
      cleanupRef.current?.()
      cleanupRef.current = null

      if (commit && drag.current !== drag.size) {
        onChange(drag.current)
      }
    },
    [axis, cssVarName, onChange]
  )

  useEffect(() => {
    return () => {
      commitAndStopDrag(false)
    }
  }, [commitAndStopDrag])

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return
      event.preventDefault()

      const handleEl = event.currentTarget
      const targetEl = targetRef?.current ?? handleEl.parentElement

      if (typeof handleEl.setPointerCapture === 'function') {
        try {
          handleEl.setPointerCapture(event.pointerId)
        } catch {
          // Synthetic events in tests may omit a real active pointerId.
        }
      }

      setBodyResizingState(true, axis)

      dragRef.current = {
        pointerId: event.pointerId,
        start: axis === 'x' ? event.clientX : event.clientY,
        size: value,
        current: value,
        handleEl,
        targetEl
      }

      const applyMove = (moveEvent: PointerEvent): void => {
        const drag = dragRef.current
        if (!drag) return
        const coord = axis === 'x' ? moveEvent.clientX : moveEvent.clientY
        const delta = coord - drag.start
        const next = clampSize(invert ? drag.size - delta : drag.size + delta, min, max)
        drag.current = next

        if (drag.targetEl) {
          drag.targetEl.style.setProperty(cssVarName, `${next}px`)
          if (axis === 'x') {
            drag.targetEl.style.width = `${next}px`
          } else {
            drag.targetEl.style.height = `${next}px`
          }
        }
        drag.handleEl.setAttribute('aria-valuenow', String(Math.round(next)))
      }

      const onUp = (): void => {
        commitAndStopDrag(true)
      }

      const onCancel = (): void => {
        commitAndStopDrag(true)
      }

      handleEl.addEventListener('pointermove', applyMove)
      handleEl.addEventListener('pointerup', onUp)
      handleEl.addEventListener('pointercancel', onCancel)
      document.addEventListener('pointermove', applyMove)
      document.addEventListener('pointerup', onUp)
      window.addEventListener('blur', onCancel)

      cleanupRef.current = () => {
        handleEl.removeEventListener('pointermove', applyMove)
        handleEl.removeEventListener('pointerup', onUp)
        handleEl.removeEventListener('pointercancel', onCancel)
        document.removeEventListener('pointermove', applyMove)
        document.removeEventListener('pointerup', onUp)
        window.removeEventListener('blur', onCancel)
      }
    },
    [axis, commitAndStopDrag, cssVarName, invert, max, min, targetRef, value]
  )

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      const backward = axis === 'x' ? 'ArrowLeft' : 'ArrowUp'
      const forward = axis === 'x' ? 'ArrowRight' : 'ArrowDown'
      if (
        event.key !== backward &&
        event.key !== forward &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return
      }
      event.preventDefault()
      if (event.key === 'Home') {
        onChange(min)
        return
      }
      if (event.key === 'End') {
        onChange(max)
        return
      }
      const step = event.key === backward ? -16 : 16
      onChange(clampSize(value + (invert ? -step : step), min, max))
    },
    [axis, invert, max, min, onChange, value]
  )

  return (
    <button
      type="button"
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      title={title}
      aria-label={label}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      className={cn(
        'absolute z-20 bg-transparent hover:bg-ring/25 focus-visible:bg-ring/30 focus-visible:outline-none',
        axis === 'x'
          ? 'top-0 h-full w-1 cursor-col-resize'
          : 'left-0 h-1.5 w-full cursor-row-resize',
        className
      )}
    />
  )
}
