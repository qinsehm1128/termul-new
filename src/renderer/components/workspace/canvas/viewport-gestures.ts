import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import {
  type CanvasCamera,
  type CanvasFrame,
  MIN_FRAME_HEIGHT,
  MIN_FRAME_WIDTH
} from '@/types/terminal-canvas'
import { boxSelection, type Point, withGroups, zoomAt } from './viewport-geometry'

const state = useTerminalCanvasStore.getState
const controls =
  'button,input,select,textarea,a,[contenteditable=true],[role=button],[data-canvas-tools]'

function consume(event: Event) {
  event.preventDefault()
  event.stopPropagation()
}

export function selectCard(id: string, toggle = false) {
  const { selected, frames, select, raise } = state()
  const group = withGroups(frames, [id])
  if (toggle && selected.includes(id)) {
    const removed = new Set(group)
    select(selected.filter((key) => !removed.has(key)))
    return
  }
  select(toggle ? [...new Set([...selected, ...group])] : group)
  raise(id)
}

function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function midpoint(a: Point, b: Point) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

type Gesture =
  | { type: 'pan'; focusId?: string }
  | { type: 'box' }
  | { type: 'move'; cards: [string, CanvasFrame][] }
  | { type: 'resize'; id: string; frame: CanvasFrame }
  | { type: 'pinch'; span: number }
  | { type: 'toggle' }

interface Callbacks {
  activate: (id: string) => void
  preview: (id: string) => void
  focus: (id: string) => void
  selecting: boolean
}

/** Capture only canvas gestures. Never register keyboard handlers on the terminal tree. */
export function bindGestures(root: HTMLElement, box: HTMLElement, callbacks: () => Callbacks) {
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  const pointers = new Map<number, Point>()
  let titleCapture: HTMLElement | null = null
  let gesture: Gesture | null = null
  let origin: Point
  let initial: CanvasCamera
  let rect: DOMRect
  let moved = false
  let pending: number | undefined
  let wheelCamera: CanvasCamera | undefined

  function local(event: MouseEvent): Point {
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  function apply() {
    pending = undefined
    if (wheelCamera) {
      state().setCamera(wheelCamera)
      wheelCamera = undefined
    }
    if (!gesture || !moved) return
    const [a, b] = pointers.values()
    const dx = a.x - origin.x
    const dy = a.y - origin.y
    const { setCamera, updateFrames, frames, select } = state()
    switch (gesture.type) {
      case 'pan':
        setCamera({ ...initial, x: initial.x + dx, y: initial.y + dy })
        break
      case 'pinch':
        setCamera(
          zoomAt(initial, (initial.zoom * distance(a, b)) / gesture.span, origin, midpoint(a, b))
        )
        break
      case 'box': {
        const x = Math.min(a.x, origin.x)
        const y = Math.min(a.y, origin.y)
        const width = Math.abs(dx)
        const height = Math.abs(dy)
        Object.assign(box.style, {
          display: 'block',
          transform: `translate(${x}px,${y}px)`,
          width: `${width}px`,
          height: `${height}px`
        })
        select(boxSelection(frames, initial, { x, y, width, height }))
        break
      }
      case 'move':
        updateFrames(
          Object.fromEntries(
            gesture.cards.map(([id, frame]) => [
              id,
              {
                x: frame.x + dx / initial.zoom,
                y: frame.y + dy / initial.zoom
              }
            ])
          )
        )
        break
      case 'resize':
        updateFrames({
          [gesture.id]: {
            width: Math.max(MIN_FRAME_WIDTH, Math.round(gesture.frame.width + dx / initial.zoom)),
            height: Math.max(MIN_FRAME_HEIGHT, Math.round(gesture.frame.height + dy / initial.zoom))
          }
        })
        break
    }
  }

  function schedule() {
    pending ??= requestAnimationFrame(apply)
  }

  function flush() {
    if (pending === undefined) return
    cancelAnimationFrame(pending)
    apply()
  }

  function reset() {
    if (pending !== undefined) cancelAnimationFrame(pending)
    pending = undefined
    wheelCamera = undefined
    gesture = null
    box.style.display = 'none'
    for (const pointerId of pointers.keys()) {
      if (root.hasPointerCapture?.(pointerId)) root.releasePointerCapture(pointerId)
      if (titleCapture?.hasPointerCapture?.(pointerId))
        titleCapture.releasePointerCapture(pointerId)
    }
    titleCapture = null
    pointers.clear()
  }

  function down(event: PointerEvent) {
    if (event.button !== 0) return
    const target = event.target as Element
    if (target.closest('[data-spatial-control]')) return
    const id = target.closest<HTMLElement>('[data-canvas-id]')?.dataset.canvasId
    const title = target.closest<HTMLElement>('[data-canvas-drag]')
    const focus = target.closest('[data-canvas-focus]')
    const resize = target.closest('[data-canvas-resize]')
    if (gesture) {
      consume(event)
      if (event.pointerType !== 'touch' || pointers.size !== 1) return
      flush()
      box.style.display = 'none'
      pointers.set(event.pointerId, local(event))
      root.setPointerCapture?.(event.pointerId)
      const [a, b] = pointers.values()
      initial = state().camera
      origin = midpoint(a, b)
      gesture = { type: 'pinch', span: Math.max(1, distance(a, b)) }
      moved = false
      return
    }
    if (!focus && !resize && target.closest(controls)) return
    flush()
    const { camera, select, frames, selected, raise } = state()
    const multi = event.shiftKey || callbacks().selecting
    if (!id) {
      select([])
      gesture = { type: multi ? 'box' : 'pan' }
    } else if (!frames[id]) return
    else if (multi && (focus || title)) {
      selectCard(id, true)
      gesture = { type: 'toggle' }
    } else if (focus) {
      gesture = { type: 'pan', focusId: id }
    } else if (resize || title) {
      if (!selected.includes(id)) selectCard(id)
      else raise(id)
      callbacks().activate(id)
      gesture = resize
        ? { type: 'resize', id, frame: frames[id] }
        : {
            type: 'move',
            cards: state().selected.map((key) => [key, frames[key]])
          }
    } else {
      selectCard(id)
      return
    }
    consume(event)
    rect = root.getBoundingClientRect()
    origin = local(event)
    initial = camera
    moved = false
    pointers.set(event.pointerId, origin)
    // Keep the original title as click target so native double-click survives capture.
    if (!gesture) return
    titleCapture = gesture.type === 'move' ? title : null
    const capture = titleCapture ?? root
    capture.setPointerCapture?.(event.pointerId)
  }

  function move(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return
    consume(event)
    const point = local(event)
    pointers.set(event.pointerId, point)
    if (gesture?.type === 'toggle') return
    if (!moved && gesture?.type !== 'pinch' && distance(origin, point) < 3) return
    moved = true
    schedule()
  }

  function up(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return
    consume(event)
    flush()
    pointers.delete(event.pointerId)
    if (gesture?.type === 'pinch') {
      gesture = { type: 'pan' }
      initial = state().camera
      ;[origin] = pointers.values()
      moved = false
      return
    }
    if (gesture?.type === 'box') {
      const { selected, frames, updateFrames } = state()
      if (selected.length) {
        const top = Math.max(...Object.values(frames).map((frame) => frame.z))
        const order = [...selected].sort((a, b) => frames[a].z - frames[b].z)
        updateFrames(Object.fromEntries(order.map((id, i) => [id, { z: top + i + 1 }])))
      }
    }
    const focus = gesture?.type === 'pan' && !moved && gesture.focusId
    reset()
    if (focus) callbacks().preview(focus)
  }

  function cancel(event: PointerEvent) {
    if (pointers.has(event.pointerId)) reset()
  }

  function click(event: MouseEvent) {
    if (gesture) return consume(event)
    const target = event.target as Element
    if (target.closest('[data-spatial-control]')) return
    const id = target.closest<HTMLElement>('[data-canvas-id]')?.dataset.canvasId
    if (!id) return
    if (target.closest('[data-canvas-focus]')) {
      consume(event)
      if (event.type === 'click') callbacks().preview(id)
    } else if (
      event.type === 'dblclick' &&
      target.closest('[data-canvas-drag]') &&
      !target.closest(controls)
    ) {
      consume(event)
      callbacks().focus(id)
    }
  }

  function wheel(event: WheelEvent) {
    if (gesture) return consume(event)
    const target = event.target as Element
    if (target.closest('[data-spatial-control]')) return
    if (
      !target.closest('[data-canvas-focus]') &&
      (target.closest(controls) ||
        (target.closest('[data-canvas-id]') && !target.closest('[data-canvas-drag]')))
    )
      return
    consume(event)
    if (!wheelCamera) rect = root.getBoundingClientRect()
    const camera = wheelCamera ?? state().camera
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1
    const dx = event.deltaX * unit
    const dy = event.deltaY * unit
    wheelCamera =
      event.ctrlKey || event.metaKey
        ? zoomAt(camera, camera.zoom * Math.exp(-dy / 300), local(event))
        : { ...camera, x: camera.x - dx, y: camera.y - dy }
    schedule()
  }

  root.addEventListener('pointerdown', down, options)
  root.addEventListener('pointermove', move, options)
  root.addEventListener('pointerup', up, options)
  root.addEventListener('pointercancel', cancel, options)
  root.addEventListener('lostpointercapture', cancel, options)
  root.addEventListener('click', click, options)
  root.addEventListener('dblclick', click, options)
  root.addEventListener('wheel', wheel, { ...options, passive: false })
  window.addEventListener('blur', reset, { signal: controller.signal })
  return () => {
    controller.abort()
    reset()
  }
}
