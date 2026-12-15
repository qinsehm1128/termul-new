import {
  type CanvasCamera,
  type CanvasFrame,
  MAX_CANVAS_ZOOM,
  MIN_CANVAS_ZOOM,
  type TerminalCanvasState
} from '@/types/terminal-canvas'

export type Point = Pick<CanvasFrame, 'x' | 'y'>
export type Size = Pick<CanvasFrame, 'width' | 'height'>
type Rect = Point & Size
type Frames = TerminalCanvasState['frames']

export function viewportSize(root: HTMLElement): Size {
  const { width, height } = root.getBoundingClientRect()
  return { width, height: Math.max(1, height - 56) }
}

export function center({ width, height }: Size): Point {
  return { x: width / 2, y: height / 2 }
}

export function zoomAt(
  camera: CanvasCamera,
  value: number,
  anchor: Point,
  to = anchor
): CanvasCamera {
  const zoom = Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, value))
  return {
    x: to.x - ((anchor.x - camera.x) * zoom) / camera.zoom,
    y: to.y - ((anchor.y - camera.y) * zoom) / camera.zoom,
    zoom
  }
}

export function bounds(rects: Rect[]): Rect {
  let x = Infinity
  let y = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const rect of rects) {
    x = Math.min(x, rect.x)
    y = Math.min(y, rect.y)
    right = Math.max(right, rect.x + rect.width)
    bottom = Math.max(bottom, rect.y + rect.height)
  }
  return { x, y, width: right - x, height: bottom - y }
}

export function fitCamera(frames: Frames, size: Size, projects: Rect[] = []): CanvasCamera {
  const rect = bounds([...projects, ...Object.values(frames)])
  const zoom = Math.max(
    MIN_CANVAS_ZOOM,
    Math.min(1, (size.width - 32) / rect.width, (size.height - 32) / rect.height)
  )
  return {
    x: (size.width - rect.width * zoom) / 2 - rect.x * zoom,
    y: (size.height - rect.height * zoom) / 2 - rect.y * zoom,
    zoom
  }
}

export function focusCamera(frame: CanvasFrame, size: Size): CanvasCamera {
  return {
    x: Math.max(0, Math.round((size.width - frame.width) / 2)) - frame.x,
    y: Math.max(0, Math.round((size.height - frame.height) / 2)) - frame.y,
    zoom: 1
  }
}

export function arrange(frames: Frames, size: Size): Record<string, Point> {
  const cards = Object.values(frames)
  const width = Math.max(...cards.map((frame) => frame.width)) + 24
  const height = Math.max(...cards.map((frame) => frame.height)) + 24
  const columns = Math.max(
    1,
    Math.round(Math.sqrt((cards.length * size.width * height) / (size.height * width)))
  )
  return Object.fromEntries(
    Object.keys(frames).map((id, index) => [
      id,
      {
        x: (index % columns) * width,
        y: Math.floor(index / columns) * height
      }
    ])
  )
}

export function withGroups(frames: Frames, ids: string[]): string[] {
  const groups = new Set(ids.map((id) => frames[id]?.groupId).filter(Boolean))
  if (!groups.size) return ids
  const expanded = new Set(ids)
  for (const [id, frame] of Object.entries(frames)) {
    if (groups.has(frame.groupId)) expanded.add(id)
  }
  return [...expanded]
}

export function boxSelection(frames: Frames, camera: CanvasCamera, box: Rect): string[] {
  const x = (box.x - camera.x) / camera.zoom
  const y = (box.y - camera.y) / camera.zoom
  const right = x + box.width / camera.zoom
  const bottom = y + box.height / camera.zoom
  return withGroups(
    frames,
    Object.keys(frames).filter((id) => {
      const card = frames[id]
      return (
        card.x < right && card.y < bottom && card.x + card.width > x && card.y + card.height > y
      )
    })
  )
}
