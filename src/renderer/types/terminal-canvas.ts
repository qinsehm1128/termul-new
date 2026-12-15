export interface CanvasCamera {
  x: number
  y: number
  zoom: number
}

/** World coordinates in CSS pixels before applying the camera transform. */
export interface CanvasFrame {
  x: number
  y: number
  width: number
  height: number
  z: number
  groupId?: string
}

export interface CanvasMember {
  /** Renderer terminal ID, not a PTY ID or tab ID. */
  id: string
  projectId?: string
  ptyId?: string
  canvasId?: string
  seed?: CanvasFrame
}

export const MIN_CANVAS_ZOOM = 0.1
export const MAX_CANVAS_ZOOM = 2
export const MIN_FRAME_WIDTH = 320
export const MIN_FRAME_HEIGHT = 200

export interface TerminalCanvasState {
  scope: string | null
  mode: 'split' | 'canvas'
  camera: CanvasCamera
  frames: Record<string, CanvasFrame>
  selected: string[]
  connect(scope: string, members: CanvasMember[]): void
  disconnect(): void
  setMode(mode: 'split' | 'canvas'): void
  setCamera(camera: CanvasCamera): void
  updateFrames(patches: Record<string, Partial<CanvasFrame>>): void
  select(ids: string[]): void
  raise(id: string): void
  flush(): void
}
