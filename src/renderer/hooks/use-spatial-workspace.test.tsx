import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUILT_IN_AGENTS } from '@/lib/agents/agent-registry'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { useProjectStore } from '@/stores/project-store'
import { resetTerminalCanvasStore, useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useWorkspaceManifestSyncStore } from '@/stores/workspace-manifest-sync-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import type { LeafNode } from '@/types/workspace.types'
import {
  addSpatialGitTab,
  createSpatialBrowserTab,
  launchSpatialAgent,
  openSpatialQuickOpenFile,
  SPATIAL_QUICK_OPEN_FILE_EVENT,
  type SpatialWorkspaceExtras,
  useSpatialWorkspace
} from './use-spatial-workspace'
import { isSpatialCanvasActive, resolveSpatialPaneId } from './use-spatial-workspace-guard'

const mocks = vi.hoisted(() => ({
  launchAgentInPane: vi.fn()
}))

vi.mock('@/lib/agent-launch', () => ({
  launchAgentInPane: mocks.launchAgentInPane
}))

function leaf(id: string): LeafNode {
  return { type: 'leaf', id, tabs: [], activeTabId: null }
}

function rootTree() {
  return {
    type: 'split' as const,
    id: 'split',
    direction: 'horizontal' as const,
    sizes: [50, 50],
    children: [leaf('left'), leaf('right')]
  }
}

function Harness({
  createTerminal,
  onProps
}: {
  createTerminal: (paneId: string, projectId: string) => void | Promise<void>
  onProps: (props: SpatialWorkspaceExtras) => void
}) {
  const projects = useProjectStore((s) => s.projects)
  const props = useSpatialWorkspace({
    projects,
    selectProject: (id) => useProjectStore.getState().selectProject(id),
    onOpenProject: () => {},
    createTerminal
  })
  onProps(props)
  return null
}

let root: ReturnType<typeof rootTree>

beforeEach(() => {
  vi.clearAllMocks()
  resetTerminalCanvasStore()
  root = rootTree()
  useProjectStore.setState({
    projects: [
      {
        id: 'p1',
        name: 'One',
        color: 'blue',
        path: '/work/p1',
        isActive: true
      },
      {
        id: 'p2',
        name: 'Two',
        color: 'red',
        path: '/work/p2',
        envVars: [{ key: 'P2_ENV', value: '1', enabled: true }]
      },
      {
        id: 'archived',
        name: 'Old',
        color: 'gray',
        path: '/work/old',
        isArchived: true
      }
    ],
    activeProjectId: 'p1',
    groups: [],
    activeGroupId: null,
    isLoaded: true
  })
  useWorkspaceStore.setState({
    root,
    activePaneId: 'left',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  })
  useWorkspaceManifestSyncStore.setState({
    restoredWorkspaceScope: 'p1',
    manifestRestoreInProgressByProject: {},
    pendingConflict: null,
    legacyRevisionByProject: {}
  })
  useBrowserSessionStore.setState({ tabs: new Map() })
  useAppSettingsStore.setState({
    settings: { ...useAppSettingsStore.getState().settings, maxTerminalsPerProject: 4 }
  })
  mocks.launchAgentInPane.mockResolvedValue({ success: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('spatial workspace guard', () => {
  it('only treats canvas mode with an active scope as spatial canvas', () => {
    expect(isSpatialCanvasActive()).toBe(false)
    useTerminalCanvasStore.setState({ scope: 'p1', mode: 'split' })
    expect(isSpatialCanvasActive()).toBe(false)
    useTerminalCanvasStore.setState({ scope: 'p1', mode: 'canvas' })
    expect(isSpatialCanvasActive()).toBe(true)
    useTerminalCanvasStore.setState({ scope: null, mode: 'canvas' })
    expect(isSpatialCanvasActive()).toBe(false)
  })

  it('resolves a valid leaf pane and falls back when activePaneId is stale', () => {
    expect(resolveSpatialPaneId(root, 'right')).toBe('right')
    expect(resolveSpatialPaneId(root, 'missing')).toBe('left')
    expect(resolveSpatialPaneId(root, null)).toBe('left')
  })
})

describe('spatial workspace adapter', () => {
  it('keeps the canvas tree and restored scope aligned when activating a project', () => {
    useTerminalCanvasStore.setState({ scope: 'p1', mode: 'canvas' })
    let props: SpatialWorkspaceExtras | undefined
    render(<Harness createTerminal={vi.fn()} onProps={(value) => (props = value)} />)

    act(() => props!.onActivate('p2'))

    expect(useProjectStore.getState().activeProjectId).toBe('p2')
    expect(useWorkspaceStore.getState().root).toBe(root)
    expect(useWorkspaceManifestSyncStore.getState().restoredWorkspaceScope).toBe('p2')
  })

  it('creates a terminal for the target project through a valid pane and targetProjectId callback', () => {
    useTerminalCanvasStore.setState({ scope: 'p1', mode: 'canvas' })
    useWorkspaceStore.setState({ activePaneId: 'stale-pane' })
    let activeAtCall = ''
    const createTerminal = vi.fn((_paneId: string, _projectId: string) => {
      activeAtCall = useProjectStore.getState().activeProjectId
    })
    let props: SpatialWorkspaceExtras | undefined
    render(<Harness createTerminal={createTerminal} onProps={(value) => (props = value)} />)

    act(() => props!.onCreate('p2', 'terminal', { x: 20, y: 30 }))

    expect(createTerminal).toHaveBeenCalledWith('left', 'p2')
    expect(activeAtCall).toBe('p2')
    expect(useWorkspaceStore.getState().root).toBe(root)
  })

  it('ignores unknown and archived projects', () => {
    useTerminalCanvasStore.setState({ scope: 'p1', mode: 'canvas' })
    const createTerminal = vi.fn()
    let props: SpatialWorkspaceExtras | undefined
    render(<Harness createTerminal={createTerminal} onProps={(value) => (props = value)} />)

    act(() => props!.onCreate('missing', 'terminal'))
    act(() => props!.onCreate('archived', 'terminal'))

    expect(createTerminal).not.toHaveBeenCalled()
    expect(useProjectStore.getState().activeProjectId).toBe('p1')
  })

  it('opens browser, Git, file quick-open and agent against the target project', async () => {
    useTerminalCanvasStore.setState({ scope: 'p1', mode: 'canvas' })
    let props: SpatialWorkspaceExtras | undefined
    render(<Harness createTerminal={vi.fn()} onProps={(value) => (props = value)} />)

    act(() => props!.onCreate('p2', 'browser'))
    expect(useBrowserSessionStore.getState().tabs.size).toBe(1)
    const browserPane = getAllLeafPanes(useWorkspaceStore.getState().root).find((pane) =>
      pane.tabs.some((tab) => tab.type === 'browser')
    )
    expect(browserPane?.id).toBe('left')

    act(() => props!.onCreate('p2', 'git'))
    const gitTab = getAllLeafPanes(useWorkspaceStore.getState().root)
      .flatMap((pane) => pane.tabs)
      .find((tab) => tab.type === 'git')
    expect(gitTab).toMatchObject({ type: 'git', cwd: '/work/p2' })

    const quickOpen = vi.fn()
    window.addEventListener(SPATIAL_QUICK_OPEN_FILE_EVENT, quickOpen)
    act(() => props!.onCreate('p2', 'file'))
    expect(quickOpen).toHaveBeenCalledTimes(1)
    expect(useWorkspaceStore.getState().activePaneId).toBe('left')
    window.removeEventListener(SPATIAL_QUICK_OPEN_FILE_EVENT, quickOpen)

    await act(async () => {
      props!.onCreate('p2', 'agent')
    })
    expect(mocks.launchAgentInPane).toHaveBeenCalledWith(
      'left',
      'p2',
      '/work/p2',
      BUILT_IN_AGENTS[0],
      undefined,
      {
        envVars: [{ key: 'P2_ENV', value: '1', enabled: true }],
        maxTerminalsPerProject: 4
      }
    )
  })

  it('rejects stale panes instead of mutating the workspace', () => {
    useTerminalCanvasStore.setState({ scope: 'p1', mode: 'canvas' })
    expect(addSpatialGitTab('p2', 'missing')).toBe(false)
    expect(createSpatialBrowserTab('missing')).toBe(false)
    expect(openSpatialQuickOpenFile('missing')).toBe(false)
    expect(
      getAllLeafPanes(useWorkspaceStore.getState().root).every((p) => p.tabs.length === 0)
    ).toBe(true)
  })

  it('reports agent launch failures without throwing', async () => {
    useTerminalCanvasStore.setState({ scope: 'p1', mode: 'canvas' })
    mocks.launchAgentInPane.mockResolvedValue({ success: false, error: 'nope' })
    const result = await launchSpatialAgent('left', 'p2')
    expect(result).toEqual({ success: false, error: 'nope' })
  })
})
