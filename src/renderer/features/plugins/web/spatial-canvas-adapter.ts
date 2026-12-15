import type { SpatialLayout, SpatialPoint } from '@/types/spatial-canvas'

import type { CanvasFrame } from '@/types/terminal-canvas'

/** JSON contracts for se.host.invoke; never serialize store objects directly. */
export type SpatialCanvasContainer = { x: number; y: number; width: number; height: number }
export type SpatialCanvasFrame = SpatialCanvasContainer & { z: number; groupId: string | null }
export type SpatialCanvasSnapshot = {
  scope: string | null
  activeProjectId: string
  connected: boolean
  mode: 'split' | 'canvas'
  camera: { x: number; y: number; zoom: number }
  container?: SpatialCanvasContainer | null
  frames: Record<string, SpatialCanvasFrame>
  selected: string[]
  frameCount: number
  limits: Record<string, number>
}
export type SpatialCanvasUpdate = { projectId?: string } & (
  | { frames: Record<string, Partial<CanvasFrame>>; move?: never; arrange?: never }
  | { move: SpatialPoint; frames?: never; arrange?: never }
  | { arrange: true; frames?: never; move?: never }
)
export type SpatialCanvasEvent = Pick<SpatialCanvasSnapshot, 'mode' | 'scope'> & {
  revision: number
  area: 'canvas'
}

/** Installed by the workspace host, never supplied by a plugin or the bridge. */
export interface SpatialCanvasAdapter {
  /** Exact internal scope used by the host's shared canvas connection. */
  scope: string
  getState(): SpatialLayout
  moveProject(projectId: string, delta: SpatialPoint): void
  arrangeProjects(projectId: string): void
}

let adapter: SpatialCanvasAdapter | undefined

/** Register before connecting the shared canvas; dispose after disconnecting. */
export function registerSpatialCanvasAdapter(next: SpatialCanvasAdapter): () => void {
  adapter = next
  return () => {
    if (adapter === next) adapter = undefined
  }
}

export function getSpatialCanvasAdapter(): SpatialCanvasAdapter | undefined {
  return adapter
}
