import { Grip, X } from 'lucide-react'
import { type ReactNode, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/shallow'
import { TERMINAL_STATUS_DOT_CLASS } from '@/components/ui/motion-primitives'
import { terminalBoardStatus } from '@/lib/terminal-board'
import { cn } from '@/lib/utils'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useTerminalStore } from '@/stores/terminal-store'
import type { Terminal } from '@/types/project'
import { activateCanvasTerminal, useCanvasEnabled } from './TerminalCanvas'

interface CardProps {
  terminal: Terminal
  visible: boolean
  active: boolean
  closing: boolean
  onClose: () => void
  children: (visible: boolean, preview: boolean) => ReactNode
}

/** Do not re-parent the body on mode changes. The render prop stays memoized
 * through panning, zoom gestures and card movement, including grouped drags. */
export function TerminalCanvasCard({
  terminal,
  visible,
  active,
  closing,
  onClose,
  children
}: CardProps) {
  const enabled = useCanvasEnabled()
  const { t } = useTranslation('terminal')
  const { id, name, needsAttention } = terminal
  // Only crossing a presentation threshold needs React. During a pan or a
  // pinch, move the shell without reconciling the terminal, icons or title.
  const shell = useRef<HTMLDivElement>(null)
  const [presentation, frame, selected] = useTerminalCanvasStore(
    useShallow(
      (s) =>
        [
          !enabled || s.camera.zoom === 1 ? 'native' : s.camera.zoom < 0.5 ? 'summary' : 'preview',
          enabled ? s.frames[id] : null,
          enabled && s.selected.includes(id)
        ] as const
    )
  )
  const overview = presentation !== 'native'
  const summary = presentation === 'summary'
  useLayoutEffect(() => {
    const element = shell.current
    if (!enabled || !frame || !element) return
    const position = ({ x, y, zoom }: { x: number; y: number; zoom: number }) => {
      element.style.transform = `translate(${x + frame.x * zoom}px, ${y + frame.y * zoom}px) scale(${zoom})`
    }
    position(useTerminalCanvasStore.getState().camera)
    const unsubscribe = useTerminalCanvasStore.subscribe((next, previous) => {
      if (next.camera !== previous.camera) position(next.camera)
    })
    return () => {
      unsubscribe()
      element.style.removeProperty('transform')
    }
  }, [enabled, frame])
  const preview = enabled && (!active || overview || !frame)
  const interactive = enabled ? !preview : visible
  const body = useMemo(() => children(interactive, preview), [children, interactive, preview])
  const content = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // The overlay stops pointers. Inert also excludes the hidden helper textarea
    // from keyboard traversal, including when zooming out during a session.
    const element = content.current
    if (!element) return
    element.inert = preview
    if (preview && element.contains(document.activeElement)) {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    }
  }, [preview])

  function acknowledge() {
    if (!active) activateCanvasTerminal(id)
    if (needsAttention) useTerminalStore.getState().setTerminalNeedsAttention(id, false)
  }

  const status = terminalBoardStatus(terminal)
  const statusText = !enabled
    ? null
    : status === 'attention'
      ? t('canvas.attention')
      : status === 'exited' || status === 'hidden'
        ? t(`board.status.${status}`)
        : status === 'live'
          ? t('canvas.running')
          : !terminal.ptyId && !terminal.healthStatus
            ? t('canvas.starting')
            : t('canvas.disconnected')
  return (
    <div
      ref={shell}
      data-canvas-id={enabled ? id : undefined}
      data-native-scale={enabled && !overview ? '' : undefined}
      data-canvas-preview={preview || undefined}
      className={cn(
        enabled
          ? 'flex flex-col overflow-hidden rounded-lg bg-terminal-bg shadow-lg ring-1 ring-border'
          : 'h-full w-full',
        enabled && !frame && 'invisible',
        enabled && (active || selected) && 'ring-2 ring-primary',
        !enabled && !visible && 'absolute inset-0 invisible pointer-events-none',
        needsAttention &&
          (enabled ? 'ring-2 ring-warning' : 'shadow-[inset_0_0_0_1px_hsl(var(--warning)/0.65)]')
      )}
      style={frame ? { width: frame.width, height: frame.height, zIndex: frame.z } : undefined}
    >
      {enabled && (
        <div
          data-canvas-drag=""
          className="flex h-8 shrink-0 touch-none select-none items-center gap-2 border-b border-border bg-sidebar px-2 text-xs cursor-grab active:cursor-grabbing"
        >
          <span className={cn('size-2 shrink-0 rounded-full', TERMINAL_STATUS_DOT_CLASS[status])} />
          <span className="flex-1 truncate">{name}</span>
          <span className={needsAttention ? 'text-warning' : 'text-muted-foreground'}>
            {statusText}
          </span>
          <button
            type="button"
            disabled={closing}
            onClick={onClose}
            aria-label={t('canvas.closeCard', { name })}
            className="grid size-6 place-items-center rounded hover:bg-muted"
          >
            <X className="size-4" />
          </button>
        </div>
      )}
      <div
        ref={content}
        data-canvas-body=""
        onPointerDownCapture={enabled && !overview ? acknowledge : undefined}
        onMouseDownCapture={enabled && !overview && !active ? acknowledge : undefined}
        className={enabled ? 'relative min-h-0 flex-1 overflow-hidden' : 'h-full w-full'}
        style={summary ? { display: 'none' } : undefined}
      >
        {body}
      </div>
      {preview && !overview && (
        <button
          type="button"
          aria-label={t('canvas.focusCard', { name })}
          onClick={() => {
            useTerminalCanvasStore.getState().raise(id)
            acknowledge()
          }}
          className="absolute inset-x-0 bottom-0 top-8 z-20 cursor-text focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
        />
      )}
      {overview && (
        <button
          type="button"
          data-canvas-focus=""
          aria-label={t('canvas.focusCard', { name })}
          className="absolute inset-x-0 bottom-0 top-8 z-20 flex touch-none flex-col items-center justify-center gap-3 overflow-hidden px-4 hover:bg-primary/5"
        >
          {summary && (
            <>
              <strong className="max-w-full truncate text-4xl">{name}</strong>
              <span className={cn('text-3xl', needsAttention && 'text-warning')}>{statusText}</span>
            </>
          )}
        </button>
      )}
      {enabled && (
        <div
          data-canvas-resize=""
          className="absolute bottom-0 right-0 z-30 grid size-5 touch-none cursor-nwse-resize place-items-center rounded-tl bg-sidebar/90 text-muted-foreground"
        >
          <Grip className="size-3.5" />
        </div>
      )}
    </div>
  )
}
