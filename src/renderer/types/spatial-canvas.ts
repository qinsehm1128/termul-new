import type { CanvasFrame, CanvasMember } from './terminal-canvas'

export type SpatialAction = 'terminal' | 'agent' | 'file' | 'browser' | 'git'
/** Order applied to project containers when the canvas arranges projects. */
export type SpatialSortKey = 'manual' | 'name' | 'recent' | 'count'
export type SpatialPoint = Pick<CanvasFrame, 'x' | 'y'>
export interface SpatialProject {
  id: string
  name: string
  color?: string
}

/** Positions are world coordinates. A project is never a terminal or a user selection group. */
export interface ProjectFrame extends SpatialPoint {
  width: number
  height: number
}

export interface SpatialMember extends CanvasMember {
  projectId: string
  kind: SpatialAction | 'git-history' | 'agent-chat'
}

export interface SpatialLayout {
  projects: Record<string, ProjectFrame>
  owners: Record<string, string>
}

export interface ProjectFramesProps {
  projects: SpatialProject[]
  activeProjectId: string
  layout: SpatialLayout
  onActivate: (projectId: string) => void
  onCreate: (projectId: string, action: SpatialAction, point?: SpatialPoint) => void
  onMove: (projectId: string, delta: SpatialPoint) => void
  onArrange: (projectId?: string) => void
  onFocus: (projectId: string) => void
  onOpenProject: () => void
  sortKey?: SpatialSortKey
  pinned?: string[]
  onSort?: (key: SpatialSortKey) => void
  onPin?: (projectId: string) => void
}
