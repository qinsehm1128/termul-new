import {
  ArrowLeft,
  BoxSelect,
  Grid2X2,
  Group,
  LocateFixed,
  Map as MapIcon,
  Minus,
  Plus,
  Scan,
  Ungroup,
  ZoomIn
} from 'lucide-react'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { randomUUID } from '@/lib/uuid'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import type { ProjectFrame } from '@/types/spatial-canvas'
import { type CanvasCamera, MAX_CANVAS_ZOOM, MIN_CANVAS_ZOOM } from '@/types/terminal-canvas'
import {
  arrange,
  bounds,
  center,
  fitCamera,
  focusCamera,
  viewportSize,
  zoomAt
} from './viewport-geometry'
import { bindGestures, selectCard } from './viewport-gestures'

interface ToolsProps {
  spatial?: boolean
  projectBounds?: Record<string, ProjectFrame>
  onArrange?: () => void
  activeId: string | null
  onActivate: (id: string) => void
  onAdd: () => void
}

interface CanvasViewportProps extends ToolsProps {
  enabled: boolean
  children: ReactNode
}

const state = useTerminalCanvasStore.getState

/** Keep the pane tree in its original slot, outside all high-frequency subscriptions. */
export function CanvasViewport({ enabled, children, ...tools }: CanvasViewportProps) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const scope = useTerminalCanvasStore((s) => (enabled ? s.scope : null))
  return (
    <div
      ref={setRoot}
      data-canvas-viewport=""
      data-canvas-enabled={enabled || undefined}
      className={cn('relative h-full w-full overflow-hidden', enabled && 'isolate')}
    >
      <div
        data-canvas-content=""
        className={cn(
          'h-full w-full',
          enabled && 'relative isolate pointer-events-none [&_[data-canvas-id]]:pointer-events-auto'
        )}
      >
        {children}
      </div>
      {enabled && root && <CanvasTools key={scope} root={root} {...tools} />}
    </div>
  )
}

function Dots({ selecting }: { selecting: boolean }) {
  const camera = useTerminalCanvasStore((s) => s.camera)
  const pitch = 24 * camera.zoom * 2 ** Math.ceil(Math.log2(2 / 3 / camera.zoom))
  return (
    <div
      aria-hidden="true"
      className={cn(
        'absolute inset-0 -z-10 touch-none text-foreground opacity-[0.15]',
        selecting ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
      )}
      style={{
        backgroundImage: 'radial-gradient(currentColor 1px, transparent 1.2px)',
        backgroundPosition: `${camera.x - pitch / 2}px ${camera.y - pitch / 2}px`,
        backgroundSize: `${pitch}px ${pitch}px`
      }}
    />
  )
}

function Minimap({
  root,
  activeId,
  projectBounds = {}
}: Pick<ToolsProps, 'activeId' | 'projectBounds'> & { root: HTMLElement }) {
  const { t } = useTranslation('terminal')
  const camera = useTerminalCanvasStore((s) => s.camera)
  const frames = useTerminalCanvasStore((s) => s.frames)
  const [size, setSize] = useState(() => viewportSize(root))
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => setSize(viewportSize(root)))
    observer.observe(root)
    return () => observer.disconnect()
  }, [root])
  const view = {
    x: -camera.x / camera.zoom,
    y: -camera.y / camera.zoom,
    width: size.width / camera.zoom,
    height: size.height / camera.zoom
  }
  const scene = bounds([view, ...Object.values(projectBounds), ...Object.values(frames)])
  const unit = Math.max(1, scene.width / 144, scene.height / 80)
  const left = scene.x + scene.width / 2 - unit * 80
  const top = scene.y + scene.height / 2 - unit * 48
  const label = t('canvas.minimap')
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-canvas-tools=""
      className="absolute bottom-16 right-3 z-10 w-40 max-w-[40%] cursor-crosshair overflow-hidden rounded-lg border border-border bg-popover/95 shadow-md"
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        const x = event.detail ? (event.clientX - rect.left) / rect.width : 0.5
        const y = event.detail ? (event.clientY - rect.top) / rect.height : 0.5
        state().setCamera({
          x: size.width / 2 - (left + x * 160 * unit) * camera.zoom,
          y: size.height / 2 - (top + y * 96 * unit) * camera.zoom,
          zoom: camera.zoom
        })
      }}
    >
      <svg
        viewBox={`${left} ${top} ${unit * 160} ${unit * 96}`}
        className="block w-full"
        aria-hidden="true"
      >
        {Object.entries(projectBounds).map(([id, rect]) => (
          <rect
            key={id}
            x={rect.x}
            y={rect.y}
            width={rect.width}
            height={rect.height}
            rx={unit * 2}
            strokeWidth={unit}
            className="fill-muted/50 stroke-muted-foreground"
          />
        ))}
        {Object.entries(frames).map(([id, frame]) => (
          <rect
            key={id}
            x={frame.x}
            y={frame.y}
            width={frame.width}
            height={frame.height}
            rx={unit * 2}
            className={id === activeId ? 'fill-primary/80' : 'fill-muted-foreground/50'}
          />
        ))}
        <rect {...view} className="fill-primary/10 stroke-primary" strokeWidth={unit * 1.5} />
      </svg>
    </button>
  )
}

function CanvasTools({
  root,
  activeId,
  onActivate,
  onAdd,
  spatial = false,
  projectBounds = {},
  onArrange
}: ToolsProps & { root: HTMLElement }) {
  const { t } = useTranslation('terminal')
  const zoom = useTerminalCanvasStore((s) => s.camera.zoom)
  const selected = useTerminalCanvasStore((s) => s.selected)
  const hasFrames = useTerminalCanvasStore((s) => Object.keys(s.frames).length > 0)
  const empty = !hasFrames && Object.keys(projectBounds).length === 0
  const grouped = useTerminalCanvasStore((s) => s.selected.some((id) => s.frames[id]?.groupId))
  const [selecting, setSelecting] = useState(false)
  const [previous, setPrevious] = useState<CanvasCamera | null>(null)
  const [showMap, setShowMap] = useState(() => root.clientWidth > 640)
  const box = useRef<HTMLDivElement>(null)

  function focus(id: string) {
    const { frames, camera, setCamera } = state()
    if (!frames[id]) return
    setPrevious((saved) => saved ?? camera)
    setSelecting(false)
    selectCard(id)
    setCamera(focusCamera(frames[id], viewportSize(root)))
    onActivate(id)
  }

  function preview(id: string) {
    if (!spatial) return focus(id)
    selectCard(id)
    onActivate(id)
  }

  const handlers = useRef({ activate: onActivate, selecting, focus, preview })
  useLayoutEffect(() => {
    handlers.current = { activate: onActivate, selecting, focus, preview }
  })
  useLayoutEffect(() => bindGestures(root, box.current!, () => handlers.current), [root])

  function changeZoom(value: number) {
    state().setCamera(zoomAt(state().camera, value, center(viewportSize(root))))
  }

  function fitAll(layout = false) {
    const size = viewportSize(root)
    if (layout) state().updateFrames(arrange(state().frames, size))
    state().setCamera(fitCamera(state().frames, size, Object.values(projectBounds)))
  }

  function group(groupId?: string) {
    state().updateFrames(Object.fromEntries(selected.map((id) => [id, { groupId }])))
  }

  function tool(
    label: string,
    icon: ReactNode,
    action: () => void,
    disabled = false,
    pressed?: boolean
  ) {
    return (
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-pressed={pressed}
        disabled={disabled}
        className="inline-flex h-9 min-w-9 shrink-0 items-center justify-center rounded-md px-1 text-xs font-medium text-muted-foreground tabular-nums hover:bg-accent hover:text-accent-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40 aria-pressed:bg-primary/15 aria-pressed:text-primary [&_svg]:size-4"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => action()}
      >
        {icon}
      </button>
    )
  }

  return (
    <>
      <Dots selecting={selecting} />
      <div
        ref={box}
        aria-hidden="true"
        className="pointer-events-none absolute top-0 left-0 z-10 hidden border border-primary bg-primary/10"
      />
      {showMap && <Minimap root={root} activeId={activeId} projectBounds={projectBounds} />}
      <div
        role="toolbar"
        aria-label={t('canvas.toolbar')}
        data-canvas-tools=""
        className="absolute bottom-2 left-1/2 z-10 flex max-w-[calc(100%-1rem)] -translate-x-1/2 items-center overflow-x-auto rounded-xl border border-border bg-popover/95 p-1 shadow-md [scrollbar-width:none]"
      >
        {tool(t('canvas.add'), <Plus />, onAdd)}
        {tool(
          t('canvas.back'),
          <ArrowLeft />,
          () => {
            if (previous) state().setCamera(previous)
            setPrevious(null)
          },
          !previous
        )}
        {tool(t('canvas.fit'), <Scan />, () => fitAll(), empty)}
        {tool(
          t('canvas.focusActive'),
          <LocateFixed />,
          () => activeId && focus(activeId),
          !activeId
        )}
        <span className="mx-1 h-5 w-px shrink-0 bg-border" />
        {tool(
          t('canvas.zoomOut'),
          <Minus />,
          () => changeZoom(zoom / 1.2),
          zoom <= MIN_CANVAS_ZOOM
        )}
        {tool(t('canvas.resetZoom'), `${Math.round(zoom * 100)}%`, () => changeZoom(1))}
        {tool(
          t('canvas.zoomIn'),
          <ZoomIn />,
          () => changeZoom(zoom * 1.2),
          zoom >= MAX_CANVAS_ZOOM
        )}
        <span className="mx-1 h-5 w-px shrink-0 bg-border" />
        {tool(t('canvas.select'), <BoxSelect />, () => setSelecting(!selecting), false, selecting)}
        {tool(t('canvas.group'), <Group />, () => group(randomUUID()), selected.length < 2)}
        {tool(t('canvas.ungroup'), <Ungroup />, () => group(), !grouped)}
        {tool(
          t('canvas.arrange'),
          <Grid2X2 />,
          onArrange ?? (() => fitAll(true)),
          empty || (spatial && !onArrange)
        )}
        {tool(t('canvas.toggleMinimap'), <MapIcon />, () => setShowMap(!showMap), false, showMap)}
      </div>
    </>
  )
}
