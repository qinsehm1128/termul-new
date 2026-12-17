import {
  Bot,
  Check,
  Ellipsis,
  FileText,
  FolderOpen,
  GitBranch,
  Globe,
  Grid2X2,
  LocateFixed,
  Pin,
  PinOff,
  Plus,
  SquareTerminal
} from 'lucide-react'
import { type PointerEvent as ReactPointerEvent, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { getColorClasses } from '@/lib/colors'
import { cn } from '@/lib/utils'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import type { ProjectColor } from '@/types/project'
import type { ProjectFramesProps, SpatialPoint, SpatialProject } from '@/types/spatial-canvas'

const state = useTerminalCanvasStore.getState
const tool =
  'relative grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-1 focus-visible:ring-ring [&_svg]:size-4'
const actions = [
  ['terminal', 'canvas.projectTerminal', SquareTerminal],
  ['agent', 'canvas.projectAgent', Bot],
  ['file', 'canvas.projectFile', FileText],
  ['browser', 'canvas.projectBrowser', Globe],
  ['git', 'canvas.projectGit', GitBranch]
] as const
const sortOptions = [
  ['manual', 'canvas.sortManual'],
  ['name', 'canvas.sortName'],
  ['recent', 'canvas.sortRecent'],
  ['count', 'canvas.sortCount']
] as const

interface ContextTarget {
  left: number
  top: number
  id?: string
  point: SpatialPoint
}

/** The viewport captures the pointer on blank space, so the resulting click may
 * target the viewport rather than the project where the gesture started. */
function useProjectLayer(onActivate: ProjectFramesProps['onActivate']) {
  const layer = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<ContextTarget | null>(null)
  const activate = useRef(onActivate)
  useLayoutEffect(() => {
    activate.current = onActivate
  }, [onActivate])

  useLayoutEffect(() => {
    const element = layer.current!
    const viewport = element.closest<HTMLElement>('[data-canvas-viewport]') ?? element
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    let down: { id: string; x: number; y: number } | undefined
    function background(target: EventTarget | null) {
      if (!(target instanceof Element) || target.closest('[data-spatial-control]')) return
      return target.closest<HTMLElement>('[data-spatial-project]')?.dataset.spatialProject
    }
    viewport.addEventListener(
      'pointerdown',
      (event) => {
        const id = background(event.target)
        down =
          event.button === 0 && !event.shiftKey && id
            ? { id, x: event.clientX, y: event.clientY }
            : undefined
      },
      options
    )
    viewport.addEventListener(
      'click',
      (event) => {
        const start = down
        down = undefined
        if (
          event.shiftKey ||
          (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 3)
        )
          return
        const id = event.target === viewport ? start?.id : background(event.target)
        if (id) activate.current(id)
      },
      options
    )
    viewport.addEventListener(
      'contextmenu',
      (event) => {
        const target = event.target as Element
        if (target.closest('[data-canvas-id],[data-canvas-tools],[data-spatial-control]')) return
        event.preventDefault()
        event.stopPropagation()
        const rect = viewport.getBoundingClientRect()
        const left = event.clientX - rect.left
        const top = event.clientY - rect.top
        const { x, y, zoom } = state().camera
        setMenu({
          left,
          top,
          id: background(target),
          point: { x: (left - x) / zoom, y: (top - y) / zoom }
        })
      },
      options
    )

    // One composited world layer, no React updates during camera gestures.
    function position({ x, y, zoom } = state().camera) {
      element.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`
    }
    position()
    const unsubscribe = useTerminalCanvasStore.subscribe((next, previous) => {
      if (next.camera !== previous.camera) position(next.camera)
    })
    return () => {
      controller.abort()
      unsubscribe()
    }
  }, [])
  return { layer, menu, setMenu }
}

function useTitleDrag(id: string, onMove: ProjectFramesProps['onMove']) {
  const cancel = useRef<() => void>()
  const move = useRef(onMove)
  useLayoutEffect(() => {
    move.current = onMove
  }, [onMove])
  useLayoutEffect(() => () => cancel.current?.(), [])

  return (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || cancel.current) return
    const { pointerId, currentTarget: title } = event
    const { zoom } = state().camera
    const controller = new AbortController()
    const options = { signal: controller.signal }
    let x = event.clientX
    let y = event.clientY
    let latest: PointerEvent
    let pending: number | undefined
    let dragging = false
    function apply() {
      pending = undefined
      const dx = latest.clientX - x
      const dy = latest.clientY - y
      if (!dx && !dy) return
      x = latest.clientX
      y = latest.clientY
      move.current(id, { x: dx / zoom, y: dy / zoom })
    }
    function stop() {
      controller.abort()
      if (pending !== undefined) cancelAnimationFrame(pending)
      if (title.hasPointerCapture?.(pointerId)) title.releasePointerCapture(pointerId)
      cancel.current = undefined
    }
    cancel.current = stop
    title.setPointerCapture?.(pointerId)
    window.addEventListener(
      'pointermove',
      (next) => {
        if (next.pointerId !== pointerId) return
        if (!dragging && Math.hypot(next.clientX - x, next.clientY - y) < 3) return
        dragging = true
        latest = next
        pending ??= requestAnimationFrame(apply)
      },
      options
    )
    function finish(next: PointerEvent) {
      if (next.pointerId !== pointerId) return
      stop()
      if (next.type === 'pointerup' && pending !== undefined) apply()
    }
    window.addEventListener('pointerup', finish, options)
    window.addEventListener('pointercancel', finish, options)
    title.addEventListener('lostpointercapture', finish, options)
    window.addEventListener('blur', stop, options)
  }
}

function ProjectActions({
  props,
  id,
  point
}: {
  props: ProjectFramesProps
  id: string
  point?: SpatialPoint
}) {
  const { t } = useTranslation('terminal')
  return (
    <>
      {actions.map(([action, label, Icon]) => (
        <DropdownMenuItem
          key={action}
          onSelect={() => (point ? props.onCreate(id, action, point) : props.onCreate(id, action))}
        >
          <Icon />
          {t(label)}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => props.onFocus(id)}>
        <LocateFixed />
        {t('canvas.projectFocus')}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => props.onArrange(id)}>
        <Grid2X2 />
        {t('canvas.projectArrange')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => props.onPin?.(id)}>
        {props.pinned?.includes(id) ? <PinOff /> : <Pin />}
        {t(props.pinned?.includes(id) ? 'canvas.unpinProject' : 'canvas.pinProject')}
      </DropdownMenuItem>
      <SortItems props={props} />
    </>
  )
}

function SortItems({ props }: { props: ProjectFramesProps }) {
  const { t } = useTranslation('terminal')
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>{t('canvas.sortProjects')}</DropdownMenuLabel>
      {sortOptions.map(([key, label]) => (
        <DropdownMenuItem key={key} onSelect={() => props.onSort?.(key)}>
          {props.sortKey === key ? <Check /> : <span className="size-4" />}
          {t(label)}
        </DropdownMenuItem>
      ))}
    </>
  )
}

const menuStyle =
  'pointer-events-auto w-52 max-w-[calc(100vw-1rem)] [&_[role=menuitem]]:min-h-9 [&_[role=menuitem]]:gap-2 [&_svg]:size-4 [&_svg]:shrink-0'

function Frame({
  props,
  project,
  count
}: {
  props: ProjectFramesProps
  project: SpatialProject
  count: number
}) {
  const { t } = useTranslation('terminal')
  const { id, name, color } = project
  const drag = useTitleDrag(id, props.onMove)
  const frame = props.layout.projects[id]
  if (!frame) return null
  const active = id === props.activeProjectId
  const colors = getColorClasses((color ?? 'blue') as ProjectColor)
  const create = () => props.onCreate(id, 'terminal')
  const focus = () => props.onFocus(id)
  return (
    <section
      data-spatial-project={id}
      aria-label={name}
      className={cn(
        'pointer-events-auto absolute flex touch-none cursor-grab select-none flex-col overflow-hidden rounded-2xl bg-sidebar/60 text-foreground shadow-sm active:cursor-grabbing',
        active && 'bg-sidebar/85 shadow-md'
      )}
      style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}
    >
      <div
        className={cn(
          'pointer-events-none absolute inset-0 rounded-[inherit] border',
          active ? colors.border : colors.borderMuted
        )}
      />
      <div
        data-spatial-control=""
        className="relative flex h-[44px] shrink-0 items-center gap-1 border-b border-border/60 bg-sidebar/80 px-[16px]"
      >
        <button
          type="button"
          data-spatial-control=""
          aria-pressed={active}
          title={name}
          className="flex h-full min-w-0 max-w-36 flex-1 touch-none cursor-grab items-center gap-2 text-sm font-semibold after:absolute after:inset-0 active:cursor-grabbing"
          onClick={() => props.onActivate(id)}
          onPointerDown={drag}
          onDoubleClick={focus}
        >
          <span className={cn('size-2.5 shrink-0 rounded-full', colors.bg)} />
          <span className="truncate">{name}</span>
          <span className="rounded-md bg-muted px-1.5 text-xs font-medium text-muted-foreground tabular-nums">
            {count}
          </span>
        </button>
        <button
          type="button"
          data-spatial-control=""
          title={t('canvas.projectTerminal')}
          aria-label={t('canvas.projectTerminal')}
          className={cn(tool, 'bg-primary/10 text-primary')}
          onClick={create}
        >
          <Plus />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger
            data-spatial-control=""
            title={t('canvas.projectMore')}
            aria-label={t('canvas.projectMore')}
            className={tool}
          >
            <Ellipsis />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            data-spatial-control=""
            align="start"
            collisionPadding={8}
            className={menuStyle}
          >
            <ProjectActions props={props} id={id} />
          </DropdownMenuContent>
        </DropdownMenu>
        <button
          type="button"
          data-spatial-control=""
          title={t('canvas.projectFocus')}
          aria-label={t('canvas.projectFocus')}
          className={tool}
          onClick={focus}
        >
          <LocateFixed />
        </button>
        <button
          type="button"
          data-spatial-control=""
          title={t('canvas.projectArrange')}
          aria-label={t('canvas.projectArrange')}
          className={tool}
          onClick={() => props.onArrange(id)}
        >
          <Grid2X2 />
        </button>
      </div>
      {count === 0 && (
        <div className="grid flex-1 place-items-center p-[16px]">
          <button
            type="button"
            data-spatial-control=""
            className="flex items-center gap-2 rounded-lg border border-dashed border-primary/50 bg-background/80 px-4 py-2 text-sm font-medium text-primary hover:bg-accent"
            onClick={create}
          >
            <Plus className="size-4" />
            {t('canvas.projectTerminal')}
          </button>
        </div>
      )}
    </section>
  )
}

export function ProjectFrames(props: ProjectFramesProps) {
  const { t } = useTranslation('terminal')
  const { layer, menu, setMenu } = useProjectLayer(props.onActivate)
  const counts = new Map<string, number>()
  for (const id of Object.values(props.layout.owners)) counts.set(id, (counts.get(id) ?? 0) + 1)
  const visibleProjects = props.projects.filter((project) => (counts.get(project.id) ?? 0) > 0)
  return (
    <>
      <div ref={layer} className="pointer-events-none absolute left-0 top-0 origin-top-left">
        {visibleProjects.map((project) => (
          <Frame
            key={project.id}
            project={project}
            count={counts.get(project.id) ?? 0}
            props={props}
          />
        ))}
      </div>
      {menu && (!menu.id || props.layout.projects[menu.id]) && (
        <DropdownMenu open onOpenChange={(open) => !open && setMenu(null)}>
          <DropdownMenuTrigger asChild>
            <span
              data-spatial-control=""
              className="pointer-events-none absolute"
              style={{ left: menu.left, top: menu.top }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            data-spatial-control=""
            align="start"
            collisionPadding={8}
            className={menuStyle}
          >
            {menu.id ? (
              <ProjectActions props={props} id={menu.id} point={menu.point} />
            ) : (
              <>
                <DropdownMenuItem onSelect={() => props.onOpenProject()}>
                  <FolderOpen />
                  {t('canvas.openProject')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => props.onArrange()}>
                  <Grid2X2 />
                  {t('canvas.arrangeProjects')}
                </DropdownMenuItem>
                <SortItems props={props} />
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t('canvas.locateProject')}</DropdownMenuLabel>
                {visibleProjects.map(({ id, name }) => (
                  <DropdownMenuItem key={id} onSelect={() => props.onFocus(id)}>
                    <LocateFixed />
                    <span className="truncate">{name}</span>
                  </DropdownMenuItem>
                ))}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  )
}
