import { type ReactNode, useLayoutEffect, useMemo, useRef } from 'react'
import { useShallow } from 'zustand/shallow'
import { useAcpStore } from '@/features/agent-session/stores/acp-store'
import { useConversationStore } from '@/features/agent-session/stores/conversation-store'
import { findOwningProject } from '@/lib/external-file-router'
import { useProjectStore } from '@/stores/project-store'
import type { WorkspaceTab } from '@/stores/workspace-store'
import {
  isManagedOnOwnPage,
  isOpenTerminalView,
  isProjectScopedTerminal,
  type Terminal
} from '@/types/project'
import type {
  ProjectFrame,
  ProjectFramesProps,
  SpatialMember,
  SpatialProject
} from '@/types/spatial-canvas'
import type { CanvasMember } from '@/types/terminal-canvas'
import type { LeafNode } from '@/types/workspace.types'

export interface SpatialHostConfig
  extends Pick<ProjectFramesProps, 'projects' | 'onActivate' | 'onCreate' | 'onOpenProject'> {
  connect: (activeProjectId: string, projects: SpatialProject[], members: SpatialMember[]) => void
  disconnect: () => void
  renderProjects: () => ReactNode
  onArrange: () => void
  projectBounds?: Record<string, ProjectFrame>
  onCloseTerminal?: (id: string, tabId: string) => void
  restoring?: boolean
}

export function isSpatialTerminal(terminal: Terminal) {
  return (
    !!terminal.projectId &&
    isProjectScopedTerminal(terminal, terminal.projectId) &&
    !isManagedOnOwnPage(terminal) &&
    isOpenTerminalView(terminal) &&
    terminal.viewState !== 'detached'
  )
}

export function spatialId(tab: WorkspaceTab) {
  return tab.type === 'terminal' ? tab.terminalId : `widget:${tab.id}`
}

// Editor and Git tab ids include absolute paths. FNV-1a gives a stable layout
// identity without copying them into a saved frame key (not a security token).
function widgetKey(id: string): string {
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < id.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(id.charCodeAt(i))) * 0x100000001b3n)
  }
  return `widget:${hash.toString(36)}`
}

type Widget = Exclude<WorkspaceTab, { type: 'terminal' }>

export function useSpatialMembers(
  scope: string | null,
  spatial: SpatialHostConfig | undefined,
  panes: LeafNode[],
  terminals: CanvasMember[],
  restoring: boolean
) {
  const catalog = useProjectStore((s) => (spatial ? s.projects : null))
  const enabled = !!spatial
  const widgets = useMemo(
    () =>
      enabled
        ? panes.flatMap((pane) => pane.tabs.filter((tab): tab is Widget => tab.type !== 'terminal'))
        : [],
    [panes, enabled]
  )
  const conversationOwners = useConversationStore(
    useShallow((s) =>
      widgets.map((tab) => {
        if (tab.type !== 'agent-chat' || !tab.conversationId) return undefined
        const record = s.summariesById[tab.conversationId]
        return (
          record?.projectAttachment?.projectId ??
          (record && record.executionTarget.kind !== 'workspace'
            ? record.executionTarget.projectId
            : undefined)
        )
      })
    )
  )
  const sessionOwners = useAcpStore(
    useShallow((s) =>
      widgets.map((tab) =>
        tab.type === 'agent-chat' && tab.sessionId ? s.sessions[tab.sessionId]?.projectId : null
      )
    )
  )
  // A browser or external file has no path owner. Remember its opening project
  // until that tab closes, rather than moving it on every sidebar selection.
  const owners = useRef(new Map<string, string>())
  const projects = spatial?.projects
  const snapshot = useMemo(() => {
    if (!scope || !projects || !catalog || restoring) return null
    const roots = catalog.flatMap((project) => [
      project,
      ...(project.worktrees ?? []).map(({ path }) => ({ ...project, path }))
    ])
    const members = terminals.filter(
      (item): item is SpatialMember => 'kind' in item && !!item.projectId
    )
    const ownersById = new Map<string, string>()
    for (const [index, tab] of widgets.entries()) {
      const id = spatialId(tab)
      const path = tab.type === 'editor' ? tab.filePath : 'cwd' in tab ? tab.cwd : undefined
      const projectId =
        ('projectId' in tab && typeof tab.projectId === 'string' && tab.projectId) ||
        conversationOwners[index] ||
        sessionOwners[index] ||
        (path && findOwningProject(path, roots)?.id) ||
        owners.current.get(id) ||
        scope
      ownersById.set(id, projectId)
      members.push({
        id,
        canvasId: widgetKey(id),
        projectId,
        kind: tab.type === 'editor' ? 'file' : tab.type
      })
    }
    const all = new Map(projects.map(({ id, name, color }) => [id, { id, name, color }]))
    for (const id of [scope, ...members.map((member) => member.projectId)]) {
      if (all.has(id)) continue
      const project = catalog.find((item) => item.id === id)
      all.set(id, { id, name: project?.name ?? id, color: project?.color })
    }
    return { scope, members, projects: Array.from(all.values()), ownersById }
  }, [scope, projects, catalog, widgets, terminals, restoring, conversationOwners, sessionOwners])
  useLayoutEffect(() => {
    if (snapshot) owners.current = snapshot.ownersById
    else if (!enabled || !scope) owners.current.clear()
  }, [snapshot, enabled, scope])
  return snapshot
}
