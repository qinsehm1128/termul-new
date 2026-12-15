import type { ReactNode } from 'react'
import { useCallback, useMemo } from 'react'
import { toast } from 'sonner'
import { runtimeT } from '@/i18n/runtime'
import { launchAgentInPane } from '@/lib/agent-launch'
import { BUILT_IN_AGENTS } from '@/lib/agents/agent-registry'
import { randomUUID } from '@/lib/uuid'
import { getDefaultCwdForProject } from '@/lib/worktree-context'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { useProjectStore } from '@/stores/project-store'
import { setRestoredWorkspaceScope } from '@/stores/workspace-manifest-sync-store'
import { findPaneById, useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'
import type { SpatialAction, SpatialPoint } from '@/types/spatial-canvas'
import type { PaneNode } from '@/types/workspace.types'
import {
  isSpatialCanvasActive,
  resolveSpatialPaneId,
  useSpatialCanvasActive
} from './use-spatial-workspace-guard'

/**
 * Event consumed by WorkspaceLayout's command-palette opener. The same string
 * PaneContent dispatches for the split-pane "Quick Open File" action.
 */
export const SPATIAL_QUICK_OPEN_FILE_EVENT = 'se:open-command-palette'

/**
 * Props WorkspaceLayout passes to the production SpatialWorkspace component.
 *
 * `scope`, `root`, `onAdd` and `children` are unchanged from TerminalCanvas.
 * The spatial additions are the project container catalogue and the three
 * project-level actions the containers expose.
 */
export interface SpatialWorkspaceProps {
  scope: string | null
  root: PaneNode
  onAdd: (paneId: string) => void
  children: ReactNode
  /** Existing project catalogue (the same Project[] the sidebar renders). */
  projects: Project[]
  /** Global project navigation; updates selection without tearing down the canvas. */
  onActivate: (projectId: string) => void
  /** Create an action target inside `projectId`'s container. */
  onCreate: (projectId: string, action: SpatialAction, point?: SpatialPoint) => void
  /** Open the existing NewProjectModal. */
  onOpenProject: () => void
}

export type SpatialWorkspaceExtras = Pick<
  SpatialWorkspaceProps,
  'projects' | 'onActivate' | 'onCreate' | 'onOpenProject'
>

export interface UseSpatialWorkspaceOptions {
  projects: Project[]
  selectProject: (projectId: string) => void
  /** Opens the existing NewProjectModal. */
  onOpenProject: () => void
  /**
   * Reuses WorkspaceLayout's handleCreateTerminalInPane with its explicit
   * targetProjectId, so cwd, project env, shell and terminal limit resolution
   * stay in one place.
   */
  createTerminal: (paneId: string, projectId: string) => void | Promise<void>
}

function isWritableProject(projectId: string): Project | null {
  const project = useProjectStore.getState().projects.find((item) => item.id === projectId)
  if (!project || project.isArchived === true) return null
  return project
}

function validLeafPane(paneId: string): boolean {
  const workspace = useWorkspaceStore.getState()
  const pane = findPaneById(workspace.root, paneId)
  return pane?.type === 'leaf'
}

/** Add a Git-changes tab rooted at the target project's active worktree/root. */
export function addSpatialGitTab(projectId: string, paneId: string): boolean {
  if (!isWritableProject(projectId) || !validLeafPane(paneId)) return false
  const cwd = getDefaultCwdForProject(projectId)
  if (!cwd) return false
  useWorkspaceStore.getState().addTabToPane(paneId, {
    type: 'git',
    id: `git-${randomUUID()}`,
    cwd
  })
  return true
}

/** Open a browser tab inside `paneId`, attributed to the active target project. */
export function createSpatialBrowserTab(paneId: string): boolean {
  if (!validLeafPane(paneId)) return false
  const browserTabId = randomUUID()
  useBrowserSessionStore.getState().createTab(browserTabId)
  useWorkspaceStore.getState().addBrowserTab(browserTabId, paneId)
  return true
}

/** Trigger the existing file quick-open flow for the focused project pane. */
export function openSpatialQuickOpenFile(paneId: string): boolean {
  if (!validLeafPane(paneId)) return false
  useWorkspaceStore.getState().setActivePane(paneId)
  window.dispatchEvent(new CustomEvent(SPATIAL_QUICK_OPEN_FILE_EVENT))
  return true
}

/** Launch the default agent in the target project's own cwd/env. */
export async function launchSpatialAgent(
  paneId: string,
  projectId: string
): Promise<{ success: boolean; error?: string }> {
  const project = isWritableProject(projectId)
  if (!project) return { success: false, error: 'Project is not available' }
  if (!validLeafPane(paneId)) return { success: false, error: 'No valid pane' }
  const cwd = getDefaultCwdForProject(projectId)
  if (!cwd) return { success: false, error: 'Project has no working directory' }
  const maxTerminalsPerProject = useAppSettingsStore.getState().settings.maxTerminalsPerProject
  const result = await launchAgentInPane(paneId, projectId, cwd, BUILT_IN_AGENTS[0], undefined, {
    envVars: project.envVars,
    maxTerminalsPerProject
  })
  if (!result.success) {
    toast.error(
      result.error || runtimeT('workspace', 'errors.launchAgent', 'Failed to launch agent')
    )
  }
  return { success: result.success, error: result.error }
}

/**
 * Canvas-aware project navigation.
 *
 * In canvas mode selecting a project is a focus/context change, not a
 * workspace swap: it must not trigger use-editor-persistence's clear/restore
 * (which would drop the other projects' open files and unmount the whole
 * canvas tree). `setRestoredWorkspaceScope` is updated synchronously before
 * `selectProject` so the first render after the flip is not treated as a
 * pending restore by the pane area or the spatial host.
 */
export function useSpatialProjectNavigation(selectProject: (projectId: string) => void): {
  spatialCanvasActive: boolean
  activateProject: (projectId: string) => void
} {
  const spatialCanvasActive = useSpatialCanvasActive()
  const activateProject = useCallback(
    (projectId: string) => {
      if (!projectId) return
      if (isSpatialCanvasActive()) setRestoredWorkspaceScope(projectId)
      selectProject(projectId)
    },
    [selectProject]
  )
  return { spatialCanvasActive, activateProject }
}

export function useSpatialWorkspace(options: UseSpatialWorkspaceOptions): SpatialWorkspaceExtras {
  const { projects, onOpenProject, createTerminal } = options
  const { activateProject } = useSpatialProjectNavigation(options.selectProject)

  const onCreate = useCallback(
    (projectId: string, action: SpatialAction, _point?: SpatialPoint) => {
      if (!isWritableProject(projectId)) return
      const workspace = useWorkspaceStore.getState()
      const paneId = resolveSpatialPaneId(workspace.root, workspace.activePaneId)
      if (!paneId) return
      // Switch the navigation context first so project-owned widgets (browser,
      // agent chat fallback owner) are attributed to the target container.
      activateProject(projectId)
      switch (action) {
        case 'terminal':
          void createTerminal(paneId, projectId)
          break
        case 'browser':
          createSpatialBrowserTab(paneId)
          break
        case 'agent':
          void launchSpatialAgent(paneId, projectId)
          break
        case 'file':
          openSpatialQuickOpenFile(paneId)
          break
        case 'git':
          addSpatialGitTab(projectId, paneId)
          break
      }
    },
    [activateProject, createTerminal]
  )

  return useMemo(
    () => ({
      projects,
      onActivate: activateProject,
      onCreate,
      onOpenProject
    }),
    [projects, activateProject, onCreate, onOpenProject]
  )
}
