import { RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react'
import React, { createContext, useCallback, useEffect, useRef, useState } from 'react'

export type MediaLightboxTarget =
  | { kind: 'image'; src: string; alt?: string }
  | { kind: 'svg'; svg: string; title?: string }

/** Opens the full-screen zoomable lightbox for any image or rendered SVG diagram. */
export const MediaLightboxContext = createContext<((target: MediaLightboxTarget) => void) | null>(null)

const MIN_SCALE = 0.35
const MAX_SCALE = 5

export function MediaLightboxModal({
  target,
  onClose
}: {
  target: MediaLightboxTarget
  onClose: () => void
}) {
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)

  const zoomBy = useCallback((factor: number) => {
    setScale((prev) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number((prev * factor).toFixed(2)))))
  }, [])

  const reset = useCallback(() => {
    setScale(1)
    setOffset({ x: 0, y: 0 })
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        zoomBy(1.2)
      } else if (e.key === '-') {
        e.preventDefault()
        zoomBy(1 / 1.2)
      } else if (e.key === '0') {
        e.preventDefault()
        reset()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, zoomBy, reset])

  useEffect(() => {
    const node = stageRef.current
    if (!node) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      zoomBy(e.deltaY > 0 ? 0.9 : 1.1)
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [zoomBy])

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = { startX: e.clientX, startY: e.clientY, origX: offset.x, origY: offset.y }
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return
    const d = dragRef.current
    setOffset({ x: d.origX + (e.clientX - d.startX), y: d.origY + (e.clientY - d.startY) })
  }

  const onPointerUp = () => {
    dragRef.current = null
  }

  const title = target.kind === 'image' ? target.alt || '图片预览' : target.title || 'Mermaid 图表'
  const btnCls =
    'inline-flex h-8 items-center gap-1 rounded-lg border border-border/70 bg-card/90 px-2 text-[12px] text-foreground transition-colors hover:bg-secondary'

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
      className="fixed inset-0 z-50 flex flex-col bg-background/88 backdrop-blur-sm"
    >
      <header
        onClick={(e) => e.stopPropagation()}
        className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/85 px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]"
      >
        <div className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground" title={title}>
          {title}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button type="button" className={btnCls} onClick={() => zoomBy(1 / 1.2)} title="缩小 (-)" aria-label="缩小">
            <ZoomOut className="size-3.5" />
          </button>
          <button
            type="button"
            className={`${btnCls} min-w-[52px] justify-center font-mono text-[11.5px]`}
            onClick={reset}
            title="重置缩放 (0)"
            aria-label="重置缩放"
          >
            {Math.round(scale * 100)}%
          </button>
          <button type="button" className={btnCls} onClick={() => zoomBy(1.2)} title="放大 (+)" aria-label="放大">
            <ZoomIn className="size-3.5" />
          </button>
          <button type="button" className={btnCls} onClick={reset} title="重置位置" aria-label="重置位置">
            <RotateCcw className="size-3.5" />
          </button>
          <button type="button" className={btnCls} onClick={onClose} title="关闭 (Esc)" aria-label="关闭预览">
            <X className="size-4" />
          </button>
        </div>
      </header>

      <div
        ref={stageRef}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={reset}
        className="flex min-h-0 flex-1 cursor-grab touch-none items-center justify-center overflow-hidden p-4 active:cursor-grabbing"
      >
        <div
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
            transformOrigin: 'center center'
          }}
          className="transition-transform duration-75 will-change-transform"
        >
          {target.kind === 'image' ? (
            <img
              src={target.src}
              alt={target.alt || '预览图片'}
              draggable={false}
              className="max-h-[82vh] max-w-[92vw] select-none rounded-xl border border-border/60 bg-card object-contain shadow-2xl"
            />
          ) : (
            <div
              className="qb-mermaid-svg qb-mermaid-lightbox select-none rounded-2xl border border-border/70 bg-card p-5 shadow-2xl"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG generated by trusted mermaid runtime with securityLevel=strict
              dangerouslySetInnerHTML={{ __html: target.svg }}
            />
          )}
        </div>
      </div>
    </div>
  )
}
