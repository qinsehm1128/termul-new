import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetTerminalCanvasStore, useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useWorkspaceManifestSyncStore } from '@/stores/workspace-manifest-sync-store'
import type { PaneNode } from '@/types/workspace.types'
import { persistState, useEditorPersistence } from './use-editor-persistence'

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  writeDebounced: vi.fn(),
  loadPersistedTerminals: vi.fn(),
  loadWorkspaceManifest: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  persistenceApi: {
    read: mocks.read,
    writeDebounced: mocks.writeDebounced
  }
}))

vi.mock('./useTerminalAutoSave', () => ({
  loadPersistedTerminals: mocks.loadPersistedTerminals
}))

vi.mock('./use-workspace-manifest-sync', () => ({
  loadWorkspaceManifest: mocks.loadWorkspaceManifest
}))

vi.mock('@/features/agent-session/stores/conversation-store', () => ({
  useConversationStore: {
    getState: () => ({ activeConversationId: null })
  }
}))

vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: {
    getState: () => ({ terminals: [] })
  }
}))

const mockEditorState = {
  openFiles: new Map<string, unknown>(),
  activeFilePath: null as string | null,
  clearAllFiles: vi.fn(),
  openFile: vi.fn(async () => {}),
  updateCursorPosition: vi.fn(),
  updateScrollTop: vi.fn(),
  setViewMode: vi.fn(),
  updateContent: vi.fn(),
  setActiveFilePath: vi.fn()
}

vi.mock('@/stores/editor-store', async () => {
  const actual =
    await vi.importActual<typeof import('@/stores/editor-store')>('@/stores/editor-store')
  return {
    getDefaultViewMode: actual.getDefaultViewMode,
    useEditorStore: {
      getState: vi.fn(() => mockEditorState),
      setState: vi.fn((state: Partial<typeof mockEditorState>) => {
        Object.assign(mockEditorState, state)
      }),
      subscribe: vi.fn(() => vi.fn())
    }
  }
})

const mockExplorerState = {
  expandedDirs: new Set<string>(),
  setAsideExpandedDirs: null as Set<string> | null,
  setExpandedDirs: vi.fn(),
  restoreExpandedDirs: vi.fn(async () => {})
}

vi.mock('@/stores/file-explorer-store', () => ({
  useFileExplorerStore: {
    getState: vi.fn(() => mockExplorerState),
    subscribe: vi.fn(() => vi.fn())
  }
}))

const mockWorkspaceState: {
  root: PaneNode
  activePaneId: string
  loadProjectWorkspace: ReturnType<typeof vi.fn>
  resetLayout: ReturnType<typeof vi.fn>
  syncEditorTabs: ReturnType<typeof vi.fn>
  remapTerminalTabs: ReturnType<typeof vi.fn>
  syncTerminalTabs: ReturnType<typeof vi.fn>
  clearEditorTabs: ReturnType<typeof vi.fn>
} = {
  root: { type: 'leaf', id: 'pane-p1', tabs: [], activeTabId: null },
  activePaneId: 'pane-p1',
  loadProjectWorkspace: vi.fn(),
  resetLayout: vi.fn(),
  syncEditorTabs: vi.fn(),
  remapTerminalTabs: vi.fn(),
  syncTerminalTabs: vi.fn(),
  clearEditorTabs: vi.fn()
}

vi.mock('@/stores/workspace-store', async () => {
  const actual = await vi.importActual<typeof import('@/stores/workspace-store')>(
    '@/stores/workspace-store'
  )
  return {
    ...actual,
    useWorkspaceStore: {
      getState: vi.fn(() => mockWorkspaceState),
      setState: vi.fn(),
      subscribe: vi.fn(() => vi.fn())
    }
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  resetTerminalCanvasStore()
  mockEditorState.openFiles = new Map()
  mockEditorState.activeFilePath = null
  mockExplorerState.expandedDirs = new Set()
  mockExplorerState.setAsideExpandedDirs = null
  mockWorkspaceState.root = { type: 'leaf', id: 'pane-p1', tabs: [], activeTabId: null }
  mockWorkspaceState.activePaneId = 'pane-p1'
  mocks.read.mockResolvedValue({ success: false, code: 'KEY_NOT_FOUND' })
  mocks.loadWorkspaceManifest.mockResolvedValue(false)
  mocks.loadPersistedTerminals.mockResolvedValue(null)
  useWorkspaceManifestSyncStore.setState({
    restoredWorkspaceScope: null,
    manifestRestoreInProgressByProject: {},
    pendingConflict: null,
    legacyRevisionByProject: {}
  })
  useTerminalCanvasStore.setState({ scope: 'p1', mode: 'split' })
})

afterEach(() => {
  vi.restoreAllMocks()
})

const options = (projectId: string) => ({
  projectIds: [projectId],
  rootPaths: [`/work/${projectId}`],
  manifestProjectId: projectId,
  notificationProjectId: projectId
})

describe('editor persistence across the spatial canvas', () => {
  it('keeps open files and the shared tree on project focus, and suspends project saves', async () => {
    const { rerender } = renderHook(
      ({ projectId }: { projectId: string }) => useEditorPersistence(projectId, options(projectId)),
      { initialProps: { projectId: 'p1' } }
    )
    await waitFor(() => expect(mocks.read).toHaveBeenCalled())
    await act(async () => {})
    mocks.read.mockClear()
    mocks.writeDebounced.mockClear()
    mockEditorState.clearAllFiles.mockClear()
    mockWorkspaceState.loadProjectWorkspace.mockClear()

    mockEditorState.openFiles.set('/work/p1/a.ts', { filePath: '/work/p1/a.ts' })
    act(() => {
      useTerminalCanvasStore.setState({ scope: 'p1', mode: 'canvas' })
    })

    rerender({ projectId: 'p2' })
    await waitFor(() =>
      expect(useWorkspaceManifestSyncStore.getState().restoredWorkspaceScope).toBe('p2')
    )
    await act(async () => {})

    expect(mockEditorState.openFiles.has('/work/p1/a.ts')).toBe(true)
    expect(mockEditorState.clearAllFiles).not.toHaveBeenCalled()
    expect(mockWorkspaceState.loadProjectWorkspace).not.toHaveBeenCalled()
    expect(mocks.read).not.toHaveBeenCalled()
    expect(mocks.writeDebounced).not.toHaveBeenCalled()
    expect(mockWorkspaceState.root.id).toBe('pane-p1')

    // A direct persist call from any route/effect while on the canvas is a no-op.
    act(() => persistState('p1'))
    expect(mocks.writeDebounced).not.toHaveBeenCalled()
  })

  it('restores the active project layout on canvas exit without saving the shared tree to the old project', async () => {
    const { rerender } = renderHook(
      ({ projectId }: { projectId: string }) => useEditorPersistence(projectId, options(projectId)),
      { initialProps: { projectId: 'p1' } }
    )
    await waitFor(() => expect(mocks.read).toHaveBeenCalled())
    await act(async () => {})
    mocks.read.mockClear()
    mocks.writeDebounced.mockClear()
    mockEditorState.clearAllFiles.mockClear()
    mockWorkspaceState.loadProjectWorkspace.mockClear()

    act(() => {
      useTerminalCanvasStore.setState({ scope: 'p1', mode: 'canvas' })
    })
    rerender({ projectId: 'p2' })
    await waitFor(() =>
      expect(useWorkspaceManifestSyncStore.getState().restoredWorkspaceScope).toBe('p2')
    )

    mocks.read.mockResolvedValue({
      success: true,
      data: {
        openFiles: [],
        activeFilePath: null,
        expandedDirs: [],
        activeTabId: null,
        paneLayout: { type: 'leaf', id: 'pane-p2', tabs: [], activeTabId: null },
        activePaneId: 'pane-p2'
      }
    })
    act(() => {
      useTerminalCanvasStore.setState({ scope: null, mode: 'split' })
    })

    await waitFor(() => expect(mockWorkspaceState.loadProjectWorkspace).toHaveBeenCalled())
    expect(mockWorkspaceState.loadProjectWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'leaf', id: 'pane-p2' }),
      'pane-p2'
    )
    expect(mocks.read).toHaveBeenCalledWith(expect.stringContaining('p2'))
    expect(mocks.writeDebounced).not.toHaveBeenCalled()
    expect(mockEditorState.clearAllFiles).toHaveBeenCalled()
  })
})
