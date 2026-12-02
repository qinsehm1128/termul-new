import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectStore } from '@/stores/project-store'

const { loadMcpConfigMock, syncProjectsMock, isTauriContextMock, listenMock } = vi.hoisted(() => ({
  loadMcpConfigMock: vi.fn(async () => undefined),
  syncProjectsMock: vi.fn(
    async (): Promise<{ success: boolean; error?: string }> => ({ success: true })
  ),
  isTauriContextMock: vi.fn(() => true),
  listenMock: vi.fn(async () => () => {})
}))

vi.mock('@/lib/api', () => ({
  persistenceApi: {
    read: vi.fn(async () => ({ success: false })),
    write: vi.fn(async () => ({ success: true })),
    writeDebounced: vi.fn(async () => ({ success: true })),
    delete: vi.fn(async () => ({ success: true }))
  },
  secureStorageApi: {
    setSecret: vi.fn(async () => ({ success: true })),
    getSecret: vi.fn(async () => ({ success: false })),
    deleteSecret: vi.fn(async () => ({ success: true }))
  },
  syncProjects: syncProjectsMock,
  terminalApi: { kill: vi.fn(async () => ({ success: true })) },
  worktreeApi: { list: vi.fn(async () => ({ success: false })) }
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: isTauriContextMock,
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/tauri-event', () => ({ listen: listenMock }))
vi.mock('@/stores/remote-status-store', () => ({
  useRemoteStatusStore: {
    getState: () => ({ status: { running: false } }),
    subscribe: () => () => {}
  }
}))
vi.mock('@/stores/mcp-store', () => ({
  useMcpStore: {
    getState: () => ({ load: loadMcpConfigMock })
  }
}))
vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: { getState: () => ({ terminals: [] }) }
}))
vi.mock('@/stores/workspace-manifest-sync-store', () => ({
  useWorkspaceManifestSyncStore: {
    getState: () => ({
      setBasedRevision: vi.fn(),
      setManifestRestoreInProgress: vi.fn(),
      pendingConflict: null,
      setPendingConflict: vi.fn()
    })
  }
}))
vi.mock('@/lib/workspace-manifest-api', () => ({
  workspaceManifestApi: { deleteManifest: vi.fn(async () => ({ success: true })) }
}))
vi.mock('@/lib/terminal-api', () => ({
  setTerminalProtected: vi.fn(async () => ({ success: true }))
}))
vi.mock('@/lib/acp-transport', () => ({
  getAcpTransport: () => ({ onEvent: () => () => {} })
}))
vi.mock('@/lib/web-server-api', () => ({
  webServerProjects: { list: vi.fn() }
}))

import { persistenceApi } from '@/lib/api'
import {
  type McpWorkspaceProjectMutatedEvent,
  useProjectsAutoSave
} from '../use-projects-persistence'

describe('useProjectsAutoSave MCP sync on project switch (CAP-7)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    syncProjectsMock.mockResolvedValue({ success: true })
    isTauriContextMock.mockReturnValue(true)

    useProjectStore.setState({
      projects: [],
      groups: [],
      activeProjectId: 'warmup',
      activeGroupId: null,
      isLoaded: true
    })
  })

  it('seeds the existing host mirror on mount with remote access off and no env values', async () => {
    useProjectStore.setState({
      projects: [
        {
          id: 'p1',
          name: 'P1',
          color: 'blue',
          path: '/p1',
          isDefault: true,
          envVars: [{ key: 'TOKEN', value: 'do-not-mirror' }]
        }
      ],
      activeProjectId: 'p1'
    })
    const { unmount } = renderHook(() => useProjectsAutoSave())
    await waitFor(() => expect(syncProjectsMock).toHaveBeenCalledTimes(1))
    expect(syncProjectsMock).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'p1', path: '/p1', isDefault: true })],
      'p1',
      []
    )
    expect(JSON.stringify(syncProjectsMock.mock.calls)).not.toContain('do-not-mirror')
    expect(persistenceApi.write).not.toHaveBeenCalled()
    expect(persistenceApi.writeDebounced).not.toHaveBeenCalled()
    expect(loadMcpConfigMock).not.toHaveBeenCalled()
    unmount()
  })

  it('pushes the initial load transition even though autosave skips it', async () => {
    useProjectStore.setState({ isLoaded: false })
    const { unmount } = renderHook(() => useProjectsAutoSave())
    expect(syncProjectsMock).not.toHaveBeenCalled()
    await act(async () => {
      useProjectStore.setState({
        projects: [{ id: 'p1', name: 'P1', color: 'blue', path: '/p1' }],
        activeProjectId: 'p1',
        isLoaded: true
      })
    })
    expect(syncProjectsMock).toHaveBeenCalledTimes(1)
    expect(syncProjectsMock).toHaveBeenLastCalledWith(expect.any(Array), 'p1', [])
    expect(persistenceApi.writeDebounced).not.toHaveBeenCalled()
    expect(loadMcpConfigMock).not.toHaveBeenCalled()
    unmount()
  })

  it('pushes the first change and group changes without depending on the autosave warmup', async () => {
    const { unmount } = renderHook(() => useProjectsAutoSave())
    syncProjectsMock.mockClear()
    await act(async () => {
      useProjectStore.setState({ activeProjectId: 'p1' })
    })
    expect(syncProjectsMock).toHaveBeenCalledTimes(1)
    expect(syncProjectsMock).toHaveBeenLastCalledWith([], 'p1', [])
    await act(async () => {
      useProjectStore.setState({
        groups: [{ id: 'g1', name: 'Group', projectIds: [] }]
      })
    })
    expect(syncProjectsMock).toHaveBeenCalledTimes(2)
    expect(syncProjectsMock).toHaveBeenLastCalledWith([], 'p1', [
      { id: 'g1', name: 'Group', projectIds: [], color: null, preferredProjectId: null }
    ])
    expect(loadMcpConfigMock).not.toHaveBeenCalled()
    unmount()
  })

  it('does not push the desktop mirror in a web context', async () => {
    isTauriContextMock.mockReturnValue(false)
    const { unmount } = renderHook(() => useProjectsAutoSave())
    await act(async () => {
      useProjectStore.setState({ activeProjectId: 'web-project' })
    })
    expect(syncProjectsMock).not.toHaveBeenCalled()
    expect(persistenceApi.writeDebounced).not.toHaveBeenCalled()
    unmount()
  })

  it('reloads the MCP control plane when activeProjectId changes', async () => {
    const { unmount } = renderHook(() => useProjectsAutoSave())

    // First state change initializes the hasInitialized ref (skipped by guard).
    await act(async () => {
      useProjectStore.setState({ activeProjectId: 'warmup2' })
    })

    // Second state change: real project switch.
    await act(async () => {
      useProjectStore.setState({
        projects: [{ id: 'p1', name: 'P1', color: 'blue', path: '/p1' }],
        groups: [
          {
            id: 'group-1',
            name: 'Workspace',
            projectIds: ['p1'],
            preferredProjectId: 'p1'
          }
        ],
        activeProjectId: 'p1'
      })
    })

    await waitFor(() => {
      expect(syncProjectsMock).toHaveBeenCalled()
    })
    expect(syncProjectsMock).toHaveBeenLastCalledWith(expect.any(Array), 'p1', [
      {
        id: 'group-1',
        name: 'Workspace',
        projectIds: ['p1'],
        color: null,
        preferredProjectId: 'p1'
      }
    ])

    await waitFor(() => {
      expect(loadMcpConfigMock).toHaveBeenCalledTimes(1)
    })

    unmount()
  })

  it('does not reload MCP config when only projects change (no switch)', async () => {
    const { unmount } = renderHook(() => useProjectsAutoSave())

    await act(async () => {
      useProjectStore.setState({ activeProjectId: 'warmup2' })
    })

    await act(async () => {
      useProjectStore.setState({
        projects: [{ id: 'p1', name: 'P1', color: 'blue', path: '/p1' }],
        activeProjectId: 'warmup2'
      })
    })

    await waitFor(() => {
      expect(syncProjectsMock).toHaveBeenCalled()
    })

    expect(loadMcpConfigMock).not.toHaveBeenCalled()

    unmount()
  })

  it('waits for the host mirror before reloading after a stored-default change', async () => {
    const { unmount } = renderHook(() => useProjectsAutoSave())
    await act(async () => {
      useProjectStore.setState({ activeProjectId: 'p1' })
    })
    let resolveSync!: (result: { success: boolean }) => void
    syncProjectsMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSync = resolve
        })
    )
    await act(async () => {
      useProjectStore.setState({
        projects: [{ id: 'p2', name: 'Default', color: 'blue', path: '/p2', isDefault: true }]
      })
    })
    expect(loadMcpConfigMock).not.toHaveBeenCalled()
    await act(async () => resolveSync({ success: true }))
    expect(loadMcpConfigMock).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('does not reload MCP config when syncProjects fails', async () => {
    syncProjectsMock.mockResolvedValue({ success: false, error: 'boom' })

    const { unmount } = renderHook(() => useProjectsAutoSave())

    await act(async () => {
      useProjectStore.setState({ activeProjectId: 'warmup2' })
    })

    await act(async () => {
      useProjectStore.setState({
        projects: [{ id: 'p2', name: 'P2', color: 'green', path: '/p2' }],
        activeProjectId: 'p2'
      })
    })

    await waitFor(() => {
      expect(syncProjectsMock).toHaveBeenCalled()
    })

    expect(loadMcpConfigMock).not.toHaveBeenCalled()

    unmount()
  })
})

type MutationListener = (event: { payload: McpWorkspaceProjectMutatedEvent }) => void

function mutationListener(): MutationListener {
  const call = listenMock.mock.calls.find(([name]) => name === 'se:mcp-workspace-project-mutated')
  if (!call) throw new Error('MCP workspace mutation listener was not registered')
  return call[1] as MutationListener
}

describe('useProjectsAutoSave MCP workspace mutation bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    syncProjectsMock.mockResolvedValue({ success: true })
    isTauriContextMock.mockReturnValue(true)
    useProjectStore.setState({
      projects: [],
      groups: [],
      activeProjectId: '',
      activeGroupId: null,
      isLoaded: true
    })
  })

  it('imports with the exact host id, joins its group and activates it', async () => {
    useProjectStore.setState({
      groups: [{ id: 'g1', name: 'Group', projectIds: [] }],
      activeGroupId: 'g1'
    })
    const { unmount } = renderHook(() => useProjectsAutoSave())
    await act(async () => {
      mutationListener()({
        payload: {
          action: 'import',
          project: { id: 'host-abc', name: 'Remote', path: '/srv/remote', color: 'green' },
          groupId: 'g1',
          activate: true
        }
      })
    })
    const state = useProjectStore.getState()
    expect(state.projects).toEqual([
      expect.objectContaining({
        id: 'host-abc',
        name: 'Remote',
        path: '/srv/remote',
        color: 'green',
        isActive: true
      })
    ])
    expect(state.projects[0].id).toBe('host-abc')
    expect(state.activeProjectId).toBe('host-abc')
    expect(state.groups[0]).toMatchObject({
      projectIds: ['host-abc'],
      preferredProjectId: 'host-abc'
    })
    unmount()
  })

  it('ignores an import whose normalized path already exists', async () => {
    useProjectStore.setState({
      projects: [{ id: 'existing', name: 'Existing', color: 'blue', path: '/srv/remote/' }],
      activeProjectId: 'existing'
    })
    const { unmount } = renderHook(() => useProjectsAutoSave())
    await act(async () => {
      mutationListener()({
        payload: {
          action: 'import',
          project: { id: 'host-new', name: 'Duplicate', path: '/srv/remote' },
          activate: true
        }
      })
    })
    const state = useProjectStore.getState()
    expect(state.projects.map((project) => project.id)).toEqual(['existing'])
    expect(state.activeProjectId).toBe('existing')
    unmount()
  })

  it('removes a project cleanly and treats a repeat removal as a no-op', async () => {
    useProjectStore.setState({
      projects: [
        { id: 'a', name: 'A', color: 'blue', path: '/a' },
        { id: 'b', name: 'B', color: 'blue', path: '/b' }
      ],
      activeProjectId: 'a'
    })
    const { unmount } = renderHook(() => useProjectsAutoSave())
    await act(async () => {
      mutationListener()({ payload: { action: 'remove', projectId: 'a' } })
    })
    expect(useProjectStore.getState().projects.map((project) => project.id)).toEqual(['b'])
    expect(useProjectStore.getState().activeProjectId).toBe('b')
    await act(async () => {
      mutationListener()({ payload: { action: 'remove', projectId: 'missing' } })
    })
    expect(useProjectStore.getState().projects.map((project) => project.id)).toEqual(['b'])
    unmount()
  })

  it('disposes a listener registration that resolves after unmount', async () => {
    let resolveListen!: (dispose: () => void) => void
    listenMock.mockImplementationOnce(
      () =>
        new Promise<() => void>((resolve) => {
          resolveListen = resolve
        })
    )
    const dispose = vi.fn()
    const { unmount } = renderHook(() => useProjectsAutoSave())
    unmount()
    await act(async () => {
      resolveListen(dispose)
    })
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})
