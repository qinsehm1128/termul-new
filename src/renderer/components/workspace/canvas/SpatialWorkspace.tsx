import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { registerSpatialCanvasAdapter } from '@/features/plugins/web/spatial-canvas-adapter'
import {
  arrangeProjects,
  connectSpatial,
  disconnectSpatial,
  moveProject,
  setProjectSort,
  toggleProjectPin,
  useSpatialLayoutStore
} from '@/stores/spatial-layout'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import type { Project } from '@/types/project'
import type { ProjectFramesProps, SpatialProject } from '@/types/spatial-canvas'
import type { PaneNode } from '@/types/workspace.types'
import { ProjectFrames } from './ProjectFrames'
import type { SpatialHostConfig } from './spatial-host'
import { TerminalCanvas } from './TerminalCanvas'
import { fitCamera, viewportSize } from './viewport-geometry'

interface SpatialWorkspaceProps
  extends Pick<ProjectFramesProps, 'onActivate' | 'onCreate' | 'onOpenProject'> {
  scope: string | null
  projects: Project[]
  root: PaneNode
  onAdd: (paneId: string) => void
  onCloseTerminal?: SpatialHostConfig['onCloseTerminal']
  restoring?: boolean
  children: ReactNode
}

const canvas = useTerminalCanvasStore.getState
const scene = useSpatialLayoutStore.getState

/** The split tree remains the sole owner of live tabs. Neither a project
 * selection nor a camera update is a reason to replace that tree. */
export function SpatialWorkspace({
  scope,
  projects,
  root,
  onAdd,
  onActivate,
  onCreate,
  onOpenProject,
  onCloseTerminal,
  restoring,
  children
}: SpatialWorkspaceProps) {
  const host = useRef<HTMLDivElement>(null)
  const layout = useSpatialLayoutStore()
  const available = useMemo<SpatialProject[]>(
    () => projects.filter((p) => !p.isArchived).map(({ id, name, color }) => ({ id, name, color })),
    [projects]
  )
  const adapter = useRef<(() => void) | null>(null)
  const connect = useCallback<SpatialHostConfig['connect']>((id, descriptors, members) => {
    adapter.current ??= registerSpatialCanvasAdapter({
      get scope() {
        return canvas().scope ?? ''
      },
      getState: scene,
      moveProject,
      arrangeProjects
    })
    connectSpatial(id, descriptors, members)
  }, [])
  const disconnect = useCallback(() => {
    disconnectSpatial()
    adapter.current?.()
    adapter.current = null
  }, [])

  function fitProjects(projectId?: string) {
    const element = host.current
    if (!element) return
    const size = viewportSize(element)
    const { projects: containers, owners } = scene()
    // Only projects that own cards are visible; a leftover empty frame must
    // never widen the fit and shrink the cards the user is looking at.
    const occupied = new Set(Object.values(owners))
    const targets = (projectId ? [projectId] : Object.keys(containers))
      .filter((id) => occupied.has(id) && containers[id])
      .map((id) => containers[id])
    if (!targets.length || !size.width) return
    canvas().setCamera(fitCamera({}, size, targets))
  }

  // A sidebar selection may point at a different part of the world. Do not
  // reframe a project that was selected by clicking an already visible card.
  const previousScope = useRef(scope)
  useLayoutEffect(() => {
    if (!scope || restoring || scope === previousScope.current) return
    const frame = layout.projects[scope]
    if (!frame || !host.current) return
    previousScope.current = scope
    if (canvas().mode !== 'canvas') return
    const { x, y, zoom } = canvas().camera
    const { width, height } = viewportSize(host.current)
    const left = x + frame.x * zoom
    const top = y + frame.y * zoom
    if (
      left >= width ||
      top >= height ||
      left + frame.width * zoom <= 0 ||
      top + frame.height * zoom <= 0
    ) {
      canvas().setCamera({
        x: width / 2 - (frame.x + frame.width / 2) * zoom,
        y: height / 2 - (frame.y + frame.height / 2) * zoom,
        zoom
      })
    }
  }, [scope, restoring, layout.projects])

  const spatial: SpatialHostConfig = {
    projects: available,
    onActivate,
    onCreate,
    onOpenProject,
    onCloseTerminal,
    restoring,
    connect,
    disconnect,
    projectBounds: layout.projects,
    onArrange: () => {
      arrangeProjects()
      fitProjects()
    },
    renderProjects: () => (
      <ProjectFrames
        projects={available}
        activeProjectId={scope ?? ''}
        layout={layout}
        onActivate={onActivate}
        onCreate={onCreate}
        onMove={moveProject}
        onArrange={(id) => {
          arrangeProjects(id)
          fitProjects(id)
        }}
        onFocus={(id) => {
          if (scope !== id) onActivate(id)
          fitProjects(id)
        }}
        onOpenProject={onOpenProject}
        sortKey={layout.sortKey}
        pinned={layout.pinned}
        onSort={setProjectSort}
        onPin={toggleProjectPin}
      />
    )
  }
  return (
    <div ref={host} className="h-full w-full">
      <TerminalCanvas scope={scope} root={root} onAdd={onAdd} spatial={spatial}>
        {children}
      </TerminalCanvas>
    </div>
  )
}
