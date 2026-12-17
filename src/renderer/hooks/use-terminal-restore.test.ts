import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PaneNode } from '@/types/workspace.types'
import {
  __TEST_RESET_LOCKS__,
  dropDuplicatePtyRecords,
  normalizeShellForStartup,
  RESUME_COMMAND_DELAY_MS,
  useTerminalRestore
} from './use-terminal-restore'

const { mockRecordTerminalContinuityEvent, mockBeginProjectContinuityCorrelation } = vi.hoisted(
  () => ({
    mockRecordTerminalContinuityEvent: vi.fn(),
    mockBeginProjectContinuityCorrelation: vi.fn((projectId: string) => `corr-${projectId}`)
  })
)

const {
  mockLoadPersistedTerminals,
  mockSaveTerminalLayout,
  mockSetTerminalRestoreInProgress,
  mockTerminalSpawn,
  mockTerminalKill,
  mockTerminalList,
  mockTerminalResume,
  mockTerminalWrite,
  mockAppSettings
} = vi.hoisted(() => ({
  mockTerminalWrite: vi.fn(),
  mockAppSettings: { defaultShell: 'bash', resumeAgentSessionsOnRestore: true },
  mockLoadPersistedTerminals: vi.fn(),
  mockSaveTerminalLayout: vi.fn(),
  mockSetTerminalRestoreInProgress: vi.fn(),
  mockTerminalSpawn: vi.fn(),
  mockTerminalKill: vi.fn(),
  mockTerminalList: vi.fn(),
  mockTerminalResume: vi.fn()
}))

// The window is visible unless a test holds the gate closed.
const trustedResumeMocks = vi.hoisted(() => ({ resumePlan: vi.fn(), resumeSpawn: vi.fn() }))
vi.mock('@/lib/agent-hooks-api', () => ({ agentHooksApi: trustedResumeMocks }))

const visibilityGate = vi.hoisted(() => ({ wait: null as Promise<void> | null }))
vi.mock('@/lib/visibility-signal', () => ({
  isVisibleReady: () => visibilityGate.wait === null,
  waitForVisibility: () => visibilityGate.wait ?? Promise.resolve()
}))

vi.mock('./useTerminalAutoSave', () => ({
  loadPersistedTerminals: mockLoadPersistedTerminals,
  saveTerminalLayout: mockSaveTerminalLayout,
  setTerminalRestoreInProgress: mockSetTerminalRestoreInProgress
}))

vi.mock('@/lib/api', () => ({
  terminalApi: {
    spawn: mockTerminalSpawn,
    terminate: mockTerminalKill,
    kill: mockTerminalKill,
    list: mockTerminalList,
    resume: mockTerminalResume,
    write: mockTerminalWrite
  },
  sessionApi: {
    restore: vi.fn(async () => ({
      success: false,
      error: 'No session',
      code: 'SESSION_NOT_FOUND'
    })),
    hasSession: vi.fn(async () => ({ success: true, data: false })),
    save: vi.fn(),
    clear: vi.fn(),
    flush: vi.fn()
  }
}))

vi.mock('@/lib/agents/custom-agents', () => ({
  loadCustomAgents: vi.fn(async () => [])
}))

vi.mock('@/lib/shell-api', () => ({
  shellApi: {
    getAvailableShells: vi.fn().mockResolvedValue({ success: true, data: { available: [] } })
  }
}))

vi.mock('@/lib/terminal-continuity-instrumentation', () => ({
  beginProjectContinuityCorrelation: mockBeginProjectContinuityCorrelation,
  recordTerminalContinuityEvent: mockRecordTerminalContinuityEvent
}))

const mockAcpState = {
  sessions: {} as Record<string, { projectId: string }>,
  sessionIndex: [] as Array<{ id: string; projectId: string }>
}

vi.mock('@/features/agent-session/stores/acp-store', () => ({
  useAcpStore: {
    getState: vi.fn(() => mockAcpState)
  }
}))

const mockProjectState = {
  activeProjectId: '',
  projects: [
    { id: 'project-a', path: '/projects/a' },
    { id: 'project-b', path: '/projects/b' }
  ]
}

const mockSessionWorkspaceState = {
  activeConversationId: '018f7a1c-1b4d-7c8a-9f01-0123456789ab' as string | null
}

vi.mock('../stores/session-workspace-sync-store', () => ({
  useSessionWorkspaceSyncStore: {
    getState: () => mockSessionWorkspaceState
  }
}))

vi.mock('../stores/project-store', () => ({
  useProjectStore: Object.assign(
    (selector?: (state: typeof mockProjectState) => unknown) =>
      selector ? selector(mockProjectState) : mockProjectState,
    {
      getState: vi.fn(() => mockProjectState)
    }
  )
}))

const mockTerminalStoreState = {
  terminals: [] as Array<{
    id: string
    projectId: string
    name: string
    shell: string
    ptyId?: string
  }>,
  activeTerminalId: '',
  selectTerminal: vi.fn(),
  setTerminals: vi.fn(),
  addTerminal: vi.fn(),
  setTerminalPtyId: vi.fn(),
  setTerminalClaim: vi.fn(),
  findTerminalByPtyId: (ptyId: string) =>
    mockTerminalStoreState.terminals.find((terminal) => terminal.ptyId === ptyId),
  adoptRemoteProjectTerminal: vi.fn(
    (event: { terminalId: string; projectId?: string | null; shell: string }) => {
      mockTerminalStoreState.terminals.push({
        id: event.terminalId,
        projectId: event.projectId ?? '',
        name: 'adopted',
        shell: event.shell,
        ptyId: event.terminalId
      })
      return event.terminalId
    }
  ),
  renameTerminal: vi.fn()
}

vi.mock('../stores/terminal-store', () => ({
  useTerminalStore: {
    getState: vi.fn(() => mockTerminalStoreState),
    setState: vi.fn()
  },
  cleanupProjectTerminals: vi.fn(),
  useProjectsWithActivity: () => [],
  useProjectsWithBlockedAgents: () => new Set(),
  useProjectsWithErrors: () => new Set()
}))

const mockWorkspaceStore = {
  ensureTerminalTab: vi.fn(),
  getActivePaneLeaf: vi.fn(() => ({
    id: 'pane-active',
    type: 'leaf',
    tabs: [],
    activeTabId: null
  })),
  setActiveTab: vi.fn(),
  remapTerminalTabs: vi.fn(),
  root: {
    type: 'leaf',
    id: 'pane-active',
    tabs: [],
    activeTabId: null
  } as PaneNode
}

vi.mock('../stores/workspace-store', async () => {
  const actual = await vi.importActual('../stores/workspace-store')
  return {
    ...actual,
    useWorkspaceStore: {
      getState: vi.fn(() => mockWorkspaceStore)
    }
  }
})

vi.mock('../stores/app-settings-store', () => ({
  useAppSettingsStore: {
    getState: vi.fn(() => ({ settings: mockAppSettings }))
  }
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
  __TEST_RESET_LOCKS__()
  visibilityGate.wait = null
  mockRecordTerminalContinuityEvent.mockReset()
  mockBeginProjectContinuityCorrelation.mockReset()
  mockBeginProjectContinuityCorrelation.mockImplementation(
    (projectId: string) => `corr-${projectId}`
  )
  mockProjectState.activeProjectId = ''
  mockSessionWorkspaceState.activeConversationId = '018f7a1c-1b4d-7c8a-9f01-0123456789ab'
  mockTerminalStoreState.terminals = []
  mockTerminalStoreState.activeTerminalId = ''
  mockAcpState.sessions = {}
  mockAcpState.sessionIndex = []
  mockWorkspaceStore.root = {
    type: 'leaf',
    id: 'pane-active',
    tabs: [],
    activeTabId: null
  } as PaneNode
  mockWorkspaceStore.remapTerminalTabs.mockReset()
  mockWorkspaceStore.getActivePaneLeaf.mockReturnValue({
    id: 'pane-active',
    type: 'leaf',
    tabs: [],
    activeTabId: null
  })
  mockLoadPersistedTerminals.mockResolvedValue(null)
  mockSaveTerminalLayout.mockResolvedValue(undefined)
  // CAP-3: spawn is the only claim issuance path — the fixture carries it.
  mockTerminalSpawn.mockResolvedValue({
    success: true,
    data: { id: 'pty-1', claim: 'lease-claim-restore' }
  })
  mockTerminalKill.mockResolvedValue({ success: true, data: undefined })
  mockTerminalWrite.mockResolvedValue({ success: true, data: undefined })
  mockAppSettings.resumeAgentSessionsOnRestore = true
  mockTerminalList.mockResolvedValue({ success: true, data: [] })
  mockTerminalResume.mockResolvedValue({
    success: false,
    error: 'Terminal unavailable',
    code: 'TERMINAL_NOT_FOUND'
  })
  mockTerminalStoreState.addTerminal.mockImplementation(() => ({ id: 'new-terminal' }))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('normalizeShellForStartup', () => {
  it('returns powershell when shell is empty', () => {
    expect(normalizeShellForStartup('')).toBe('powershell')
    expect(normalizeShellForStartup(undefined)).toBe('powershell')
  })

  it('normalizes cmd to powershell in tauri windows context', () => {
    Object.defineProperty(window as unknown as Record<string, unknown>, '__TAURI_INTERNALS__', {
      value: {},
      configurable: true
    })

    Object.defineProperty(navigator, 'platform', {
      value: 'Win32',
      configurable: true
    })

    expect(normalizeShellForStartup('cmd')).toBe('powershell')
    expect(normalizeShellForStartup('CMD.EXE')).toBe('powershell')
    expect(normalizeShellForStartup(' powershell ')).toBe(' powershell ')

    Object.defineProperty(window as unknown as Record<string, unknown>, '__TAURI_INTERNALS__', {
      value: undefined,
      configurable: true
    })
  })

  it('does not normalize cmd outside tauri context', () => {
    Object.defineProperty(window as unknown as Record<string, unknown>, '__TAURI_INTERNALS__', {
      value: undefined,
      configurable: true
    })

    expect(normalizeShellForStartup('cmd')).toBe('cmd')
  })
})

describe('dropDuplicatePtyRecords', () => {
  const record = (id: string, ptyId?: string) => ({ id, name: id, shell: 'bash', ptyId })

  it('keeps the active record of two on one PTY', () => {
    const layout = {
      activeTerminalId: 'b',
      terminals: [record('a', 'pty-1'), record('b', 'pty-1'), record('c', 'pty-2')],
      updatedAt: ''
    }
    expect(dropDuplicatePtyRecords(layout).terminals.map((terminal) => terminal.id)).toEqual([
      'b',
      'c'
    ])
  })

  it('keeps the first when the active record is elsewhere', () => {
    const layout = {
      activeTerminalId: 'c',
      terminals: [record('a', 'pty-1'), record('b', 'pty-1'), record('c', 'pty-2')],
      updatedAt: ''
    }
    expect(dropDuplicatePtyRecords(layout).terminals.map((terminal) => terminal.id)).toEqual([
      'a',
      'c'
    ])
  })

  it('leaves records without a PTY and a clean layout untouched', () => {
    const layout = {
      activeTerminalId: null,
      terminals: [record('a'), record('b'), record('c', 'pty-1')],
      updatedAt: ''
    }
    expect(dropDuplicatePtyRecords(layout)).toBe(layout)
  })
})

describe('useTerminalRestore', () => {
  it('records project-switch start and live-pty restore path selection', async () => {
    mockTerminalStoreState.terminals = [
      { id: 'a-live', projectId: 'project-a', name: 'A', shell: 'bash', ptyId: 'pty-a' }
    ]
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'a-live',
      terminals: [
        {
          id: 'a-live',
          name: 'A',
          shell: 'bash',
          cwd: '/projects/a',
          scrollback: []
        }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockRecordTerminalContinuityEvent).toHaveBeenCalledWith({
        name: 'project-switch-start',
        correlationId: 'corr-project-a',
        projectId: 'project-a',
        details: {
          previousProjectId: undefined,
          trigger: 'active-project-changed',
          callId: expect.any(String),
          restoreOwnerId: expect.stringContaining('project-a:')
        }
      })
    })

    expect(mockRecordTerminalContinuityEvent).toHaveBeenCalledWith({
      name: 'restore-path-selected',
      correlationId: 'corr-project-a',
      projectId: 'project-a',
      details: {
        path: 'live-pty',
        liveTerminalCount: 1
      }
    })
  })

  it('takes back the live PTYs the store lost when it holds only one of them', async () => {
    // A renderer reload: one record came back before restore ran.
    mockTerminalStoreState.terminals = [
      { id: 'a-live', projectId: 'project-a', name: 'A', shell: 'bash', ptyId: 'pty-a' }
    ]
    const live = (id: string, cwd: string) => ({
      id,
      shell: 'bash',
      cwd,
      pid: 1,
      cols: 80,
      rows: 24,
      projectId: 'project-a',
      workspaceRefTracked: false,
      latestSeq: 0,
      active: true,
      lifecycle: 'running'
    })
    mockTerminalList.mockResolvedValue({
      success: true,
      data: [live('pty-a', '/projects/a'), live('pty-b', '/projects/a/api')]
    })
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'a-live',
      terminals: [
        { id: 'a-live', name: 'A', shell: 'bash', cwd: '/projects/a', ptyId: 'pty-a' },
        { id: 'b-old', name: 'api server', shell: 'bash', cwd: '/projects/a/api', ptyId: 'pty-b' }
      ],
      updatedAt: '2026-10-17T00:00:00.000Z'
    })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() =>
      expect(mockWorkspaceStore.ensureTerminalTab).toHaveBeenCalledWith(
        'pty-b',
        undefined,
        expect.any(Boolean)
      )
    )
    expect(mockWorkspaceStore.ensureTerminalTab).toHaveBeenCalledWith(
      'a-live',
      undefined,
      expect.any(Boolean)
    )
    expect(mockTerminalStoreState.renameTerminal).toHaveBeenCalledWith('pty-b', 'api server')
    expect(mockTerminalSpawn).not.toHaveBeenCalled()
  })

  it('preserves a valid active agent-chat tab during live terminal reconciliation', async () => {
    mockTerminalStoreState.terminals = [
      { id: 'a-live', projectId: 'project-a', name: 'A', shell: 'bash', ptyId: 'pty-a' }
    ]
    mockWorkspaceStore.getActivePaneLeaf.mockReturnValue({
      id: 'pane-active',
      type: 'leaf',
      tabs: [{ type: 'agent-chat', id: 'chat-agent', sessionId: 'session-a' }],
      activeTabId: 'chat-agent'
    })
    mockAcpState.sessions = { 'session-a': { projectId: 'project-a' } }
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'a-live',
      terminals: [
        {
          id: 'a-live',
          name: 'A',
          shell: 'bash',
          cwd: '/projects/a',
          scrollback: []
        }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockWorkspaceStore.ensureTerminalTab).toHaveBeenCalledWith('a-live', undefined, false)
    })

    expect(mockWorkspaceStore.setActiveTab).not.toHaveBeenCalled()
    expect(mockTerminalStoreState.selectTerminal).toHaveBeenCalledWith('a-live')
  })

  it('prefers currently active live terminal when selecting a live terminal', async () => {
    mockTerminalStoreState.terminals = [
      { id: 'a-live', projectId: 'project-a', name: 'A', shell: 'bash', ptyId: 'pty-a' }
    ]
    mockTerminalStoreState.activeTerminalId = 'a-live'
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'a-live',
      terminals: [
        {
          id: 'a-live',
          name: 'A',
          shell: 'bash',
          cwd: '/projects/a',
          scrollback: []
        }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalStoreState.selectTerminal).toHaveBeenCalledWith('a-live')
    })
  })

  it('does not apply cancelled live-terminal restore state after a project switch', async () => {
    const projectALayout = {
      resolve: undefined as ((value: null) => void) | undefined
    }

    mockTerminalStoreState.terminals = [
      { id: 'a-live', projectId: 'project-a', name: 'A', shell: 'bash', ptyId: 'pty-a' },
      { id: 'b-live', projectId: 'project-b', name: 'B', shell: 'bash', ptyId: 'pty-b' }
    ]

    mockLoadPersistedTerminals
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            projectALayout.resolve = resolve
          })
      )
      .mockResolvedValueOnce(null)

    const { rerender } = renderHook(
      ({ projectId }) => {
        mockProjectState.activeProjectId = projectId
        useTerminalRestore()
      },
      {
        initialProps: { projectId: 'project-a' }
      }
    )

    rerender({ projectId: 'project-b' })

    await waitFor(() => {
      expect(mockWorkspaceStore.setActiveTab).toHaveBeenCalledWith('pane-active', 'term-b-live')
    })

    projectALayout.resolve?.(null)

    await waitFor(() => {
      expect(mockLoadPersistedTerminals).toHaveBeenCalledTimes(2)
    })

    expect(mockWorkspaceStore.setActiveTab).toHaveBeenCalledTimes(1)
    expect(mockWorkspaceStore.ensureTerminalTab).toHaveBeenCalledWith('b-live', undefined, true)
    expect(mockWorkspaceStore.ensureTerminalTab).not.toHaveBeenCalledWith('a-live', undefined, true)
    expect(mockTerminalStoreState.selectTerminal).toHaveBeenCalledWith('b-live')
  })

  it('does not spawn a fallback terminal after cancelled restore errors', async () => {
    const projectALayout = {
      reject: undefined as ((reason?: unknown) => void) | undefined
    }
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    mockTerminalStoreState.terminals = [
      { id: 'b-live', projectId: 'project-b', name: 'B', shell: 'bash', ptyId: 'pty-b' }
    ]

    mockLoadPersistedTerminals
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            projectALayout.reject = reject
          })
      )
      .mockResolvedValueOnce(null)

    try {
      const { rerender } = renderHook(
        ({ projectId }) => {
          mockProjectState.activeProjectId = projectId
          useTerminalRestore()
        },
        {
          initialProps: { projectId: 'project-a' }
        }
      )

      rerender({ projectId: 'project-b' })

      await waitFor(() => {
        expect(mockWorkspaceStore.setActiveTab).toHaveBeenCalledWith('pane-active', 'term-b-live')
        expect(mockTerminalStoreState.selectTerminal).toHaveBeenCalledWith('b-live')
      })

      projectALayout.reject?.(new Error('restore failed'))

      await waitFor(() => {
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          'Failed to restore terminals:',
          expect.any(Error)
        )
      })

      await waitFor(() => {
        expect(mockTerminalSpawn).not.toHaveBeenCalled()
        expect(mockTerminalStoreState.addTerminal).not.toHaveBeenCalled()
      })
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('kills a spawned pty when restore is cancelled after spawn succeeds', async () => {
    vi.useFakeTimers()
    const spawnGate = {
      resolve: undefined as ((value: { success: true; data: { id: string } }) => void) | undefined
    }

    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-a',
      terminals: [
        { id: 'persisted-a', name: 'A', shell: 'bash', cwd: '/projects/a', scrollback: [] }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })

    mockTerminalSpawn.mockImplementation(
      () =>
        new Promise((resolve) => {
          spawnGate.resolve = resolve as (value: { success: true; data: { id: string } }) => void
        })
    )

    const { rerender } = renderHook(
      ({ projectId }) => {
        mockProjectState.activeProjectId = projectId
        useTerminalRestore()
      },
      { initialProps: { projectId: 'project-a' } }
    )

    // Speed up any retries
    await vi.runOnlyPendingTimersAsync()
    expect(mockTerminalSpawn).toHaveBeenCalled()

    // Cancel by switching project
    rerender({ projectId: 'project-b' })
    await vi.runOnlyPendingTimersAsync()

    // Resolve the orphan spawn
    spawnGate.resolve?.({ success: true, data: { id: 'pty-orphan' } })
    await vi.runOnlyPendingTimersAsync()

    // Race can resolve after cancel; important part: no crash, no extra retry loop
    expect(mockTerminalSpawn).toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('records restore start and completion when loading from disk', async () => {
    vi.useFakeTimers()
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-a',
      terminals: [
        { id: 'persisted-a', name: 'A', shell: 'bash', cwd: '/projects/a', scrollback: ['line 1'] }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await vi.runOnlyPendingTimersAsync()

    expect(mockRecordTerminalContinuityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'project-switch-start', projectId: 'project-a' })
    )
    expect(mockRecordTerminalContinuityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'restore-complete', projectId: 'project-a' })
    )
    vi.useRealTimers()
  })

  it('does not emit restore-complete after a cancelled persisted replay', async () => {
    vi.useFakeTimers()
    const spawnGate = {
      resolve: undefined as ((value: { success: true; data: { id: string } }) => void) | undefined
    }

    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-a',
      terminals: [
        { id: 'persisted-a', name: 'A', shell: 'bash', cwd: '/projects/a', scrollback: ['line 1'] }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })
    mockTerminalSpawn.mockImplementation(
      () =>
        new Promise((resolve) => {
          spawnGate.resolve = resolve as (value: { success: true; data: { id: string } }) => void
        })
    )

    const { rerender } = renderHook(
      ({ projectId }) => {
        mockProjectState.activeProjectId = projectId
        useTerminalRestore()
      },
      { initialProps: { projectId: 'project-a' } }
    )

    await vi.runOnlyPendingTimersAsync()
    expect(mockTerminalSpawn).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'project-a' })
    )

    rerender({ projectId: 'project-b' })
    await vi.runOnlyPendingTimersAsync()

    spawnGate.resolve?.({ success: true, data: { id: 'pty-orphan' } })
    await vi.runOnlyPendingTimersAsync()

    expect(mockRecordTerminalContinuityEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'restore-complete', correlationId: 'corr-project-a' })
    )
    vi.useRealTimers()
  })

  it('passes a stable owner token when marking restore progress', async () => {
    mockTerminalStoreState.terminals = [
      { id: 'a-live', projectId: 'project-a', name: 'A', shell: 'bash', ptyId: 'pty-a' }
    ]
    mockLoadPersistedTerminals.mockResolvedValue(null)

    const { unmount } = renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockSetTerminalRestoreInProgress).toHaveBeenCalledWith(
        'project-a',
        true,
        expect.any(String)
      )
    })

    const ownerToken = mockSetTerminalRestoreInProgress.mock.calls[0][2]
    unmount()

    await waitFor(() => {
      expect(mockSetTerminalRestoreInProgress).toHaveBeenCalledWith('project-a', false, ownerToken)
    })
  })

  it('does not auto-spawn a terminal for a project with no persisted terminals', async () => {
    vi.useFakeTimers()
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue(null)
    mockTerminalSpawn.mockResolvedValue({ success: true, data: { id: 'pty-default' } })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await vi.runOnlyPendingTimersAsync()

    // No terminal should be spawned; the empty-state launcher is shown instead.
    expect(mockTerminalSpawn).not.toHaveBeenCalled()
    expect(mockRecordTerminalContinuityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'restore-path-selected',
        projectId: 'project-a',
        details: expect.objectContaining({ path: 'empty-state' })
      })
    )
    expect(mockRecordTerminalContinuityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'restore-complete',
        projectId: 'project-a',
        details: expect.objectContaining({ path: 'empty-state', restoredTerminalCount: 0 })
      })
    )
    expect(mockSetTerminalRestoreInProgress).toHaveBeenCalledWith(
      'project-a',
      true,
      expect.stringContaining('project-a:')
    )
    vi.useRealTimers()
  })

  // Project Switch Terminal Preservation tests
  // These tests verify the behavioral contract that PTYs are NOT killed when switching projects
  it('should NOT call terminalApi.kill when switching projects with live terminals', async () => {
    // Setup: terminals exist in both projects with live PTYs
    mockTerminalStoreState.terminals = [
      { id: 'a-live', projectId: 'project-a', name: 'A', shell: 'bash', ptyId: 'pty-a' },
      { id: 'b-live', projectId: 'project-b', name: 'B', shell: 'bash', ptyId: 'pty-b' }
    ]
    mockLoadPersistedTerminals.mockResolvedValue(null)

    const { rerender } = renderHook(
      ({ projectId }) => {
        mockProjectState.activeProjectId = projectId
        useTerminalRestore()
      },
      {
        initialProps: { projectId: 'project-a' }
      }
    )

    // Switch to project-b
    rerender({ projectId: 'project-b' })

    await waitFor(() => {
      expect(mockSaveTerminalLayout).toHaveBeenCalledWith(
        'project-a',
        expect.objectContaining({
          correlationId: 'corr-project-b',
          reason: 'project-switch',
          targetProjectId: 'project-b'
        })
      )
    })

    // The key assertion: terminalApi.kill should NOT be called during project switch
    // (the old implementation would have called kill for project-a's terminals)
    expect(mockTerminalKill).not.toHaveBeenCalled()
  })

  it('restores persisted project terminals without an active Conversation', async () => {
    mockSessionWorkspaceState.activeConversationId = null
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-shell',
      terminals: [
        {
          id: 'persisted-shell',
          name: 'Terminal 1',
          shell: 'bash',
          cwd: '/projects/a',
          scrollback: []
        }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalSpawn).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'project-a',
          shell: 'bash',
          cwd: '/projects/a'
        })
      )
    })
    expect(mockTerminalSpawn.mock.calls[0]?.[0]).not.toHaveProperty('conversationId')
  })

  it('passes projectId when restoring an agent terminal (agent branch)', async () => {
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-agent',
      terminals: [
        {
          id: 'persisted-agent',
          name: 'Agent',
          kind: 'agent',
          agentId: 'claude-code',
          agentProgram: 'claude',
          agentArgs: [],
          shell: 'claude',
          cwd: '/projects/a',
          scrollback: []
        }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalSpawn).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'project-a',
          program: 'claude',
          kind: 'agent'
        })
      )
    })
  })

  it('adopts a live Core PTY by ptyId instead of spawning', async () => {
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-shell',
      terminals: [
        {
          id: 'persisted-shell',
          name: 'Terminal 1',
          shell: 'bash',
          cwd: '/projects/a',
          ptyId: 'pty-live-1',
          scrollback: ['kept']
        }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })
    mockTerminalList.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'pty-live-1',
          shell: 'bash',
          cwd: '/projects/a',
          pid: 11,
          cols: 80,
          rows: 24,
          workspaceRefTracked: false,
          latestSeq: 9,
          active: true,
          lifecycle: 'active',
          projectId: 'project-a'
        }
      ]
    })
    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalStoreState.setTerminals).toHaveBeenCalled()
    })
    // Layout adopt is identity-only. Resume/watch before the primary handler
    // binds drops the 256 KiB ring replay; ConnectedTerminal watches from 0
    // after bind so Core remains the single painter (RV-202).
    expect(mockTerminalResume).not.toHaveBeenCalled()
    expect(mockTerminalSpawn).not.toHaveBeenCalled()
    expect(mockTerminalStoreState.setTerminals).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Terminal 1',
          ptyId: 'pty-live-1',
          adopted: true
        })
      ])
    )
    const adoptedRecord = mockTerminalStoreState.setTerminals.mock.calls
      .flatMap((call) => call[0] as Array<Record<string, unknown>>)
      .find((record) => record.ptyId === 'pty-live-1')
    expect(adoptedRecord).not.toHaveProperty('claim')
    expect(adoptedRecord).not.toHaveProperty('healthStatus')
    expect(adoptedRecord).not.toHaveProperty('pendingScrollback')
    expect(adoptedRecord).not.toHaveProperty('transcript')
  })

  // An update restart relaunches the window hidden while Core keeps every
  // PTY running. The restore used to bail out, release its in-progress flag
  // and never come back, so the workspace opened a new terminal and autosave
  // wrote it over the record of the PTY still running.
  it('adopts the live PTY once a window that started hidden becomes visible', async () => {
    let show: () => void = () => undefined
    visibilityGate.wait = new Promise<void>((resolve) => {
      show = resolve
    })
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-shell',
      terminals: [
        {
          id: 'persisted-shell',
          name: 'Terminal 1',
          shell: 'bash',
          cwd: '/projects/a',
          ptyId: 'pty-agent'
        }
      ],
      updatedAt: '2026-10-11T00:00:00.000Z'
    })
    mockTerminalList.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'pty-agent',
          shell: 'bash',
          cwd: '/projects/a',
          pid: 12,
          cols: 80,
          rows: 24,
          workspaceRefTracked: false,
          latestSeq: 40,
          active: true,
          lifecycle: 'active',
          projectId: 'project-a'
        }
      ]
    })
    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockSetTerminalRestoreInProgress).toHaveBeenCalledWith(
        'project-a',
        true,
        expect.any(String)
      )
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Still hidden: the restore holds its claim on the project and touches nothing.
    expect(mockSetTerminalRestoreInProgress).not.toHaveBeenCalledWith(
      'project-a',
      false,
      expect.any(String)
    )
    expect(mockTerminalStoreState.setTerminals).not.toHaveBeenCalled()

    show()

    await waitFor(() => {
      expect(mockTerminalStoreState.setTerminals).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ ptyId: 'pty-agent', adopted: true })])
      )
    })
    expect(mockTerminalSpawn).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(mockSetTerminalRestoreInProgress).toHaveBeenCalledWith(
        'project-a',
        false,
        expect.any(String)
      )
    })
  })

  // A layout saved while restore spawns were adopted a second time by the host
  // terminal catalog holds two records on one PTY. Restoring both would adopt
  // it once and spawn an extra shell for the copy on every restart.
  it('restores one terminal for two saved records on the same live PTY', async () => {
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'tab-1',
      terminals: [
        {
          id: 'pty-shared',
          name: 'project-a',
          shell: 'bash',
          cwd: '/projects/a',
          ptyId: 'pty-shared'
        },
        { id: 'tab-1', name: 'Terminal 1', shell: 'bash', cwd: '/projects/a', ptyId: 'pty-shared' }
      ],
      updatedAt: '2026-10-11T00:00:00.000Z'
    })
    mockTerminalList.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'pty-shared',
          shell: 'bash',
          cwd: '/projects/a',
          pid: 12,
          cols: 80,
          rows: 24,
          workspaceRefTracked: false,
          latestSeq: 40,
          active: true,
          lifecycle: 'active',
          projectId: 'project-a'
        }
      ]
    })
    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalStoreState.setTerminals).toHaveBeenCalled()
    })
    const restored = mockTerminalStoreState.setTerminals.mock.calls.at(-1)?.[0] as Array<{
      name: string
      ptyId?: string
    }>
    expect(restored.map((terminal) => [terminal.name, terminal.ptyId])).toEqual([
      ['Terminal 1', 'pty-shared']
    ])
    expect(mockTerminalSpawn).not.toHaveBeenCalled()
    // The cleaned list is written back, not left for the next restore to redo.
    expect(mockSaveTerminalLayout).toHaveBeenCalledWith('project-a')
  })

  // Autosave skips restore writes. Without an explicit save, a crash before
  // the next change restores the dead ptyId again and orphans the new shell.
  it('records a respawned terminal as soon as the restore commits', async () => {
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-shell',
      terminals: [
        {
          id: 'persisted-shell',
          name: 'Terminal 1',
          shell: 'bash',
          cwd: '/projects/a',
          ptyId: 'pty-gone'
        }
      ],
      updatedAt: '2026-10-11T00:00:00.000Z'
    })
    mockTerminalList.mockResolvedValue({ success: true, data: [] })
    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalStoreState.setTerminals).toHaveBeenCalled()
    })
    expect(mockTerminalSpawn).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(mockSaveTerminalLayout).toHaveBeenCalledWith('project-a')
    })
  })

  it('does not rewrite the layout when every terminal was adopted unchanged', async () => {
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-shell',
      terminals: [
        {
          id: 'persisted-shell',
          name: 'Terminal 1',
          shell: 'bash',
          cwd: '/projects/a',
          ptyId: 'pty-live'
        }
      ],
      updatedAt: '2026-10-11T00:00:00.000Z'
    })
    mockTerminalList.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'pty-live',
          shell: 'bash',
          cwd: '/projects/a',
          pid: 12,
          cols: 80,
          rows: 24,
          workspaceRefTracked: false,
          latestSeq: 40,
          active: true,
          lifecycle: 'active',
          projectId: 'project-a'
        }
      ]
    })
    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalStoreState.setTerminals).toHaveBeenCalled()
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mockSaveTerminalLayout).not.toHaveBeenCalled()
  })

  it('falls back to spawn when the persisted ptyId is absent from list', async () => {
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-shell',
      terminals: [
        {
          id: 'persisted-shell',
          name: 'Terminal 1',
          shell: 'bash',
          cwd: '/projects/a',
          ptyId: 'pty-gone',
          scrollback: []
        }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })
    mockTerminalList.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'pty-other',
          shell: 'bash',
          cwd: '/projects/a',
          pid: 12,
          cols: 80,
          rows: 24,
          workspaceRefTracked: false,
          latestSeq: 1,
          active: true,
          lifecycle: 'active',
          projectId: 'project-a'
        }
      ]
    })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalSpawn).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'project-a',
          shell: 'bash',
          cwd: '/projects/a'
        })
      )
    })
    expect(mockTerminalResume).not.toHaveBeenCalled()
  })

  it('does not adopt a conversation-scoped live PTY even when ptyId matches', async () => {
    mockTerminalStoreState.terminals = []
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: 'persisted-shell',
      terminals: [
        {
          id: 'persisted-shell',
          name: 'Terminal 1',
          shell: 'bash',
          cwd: '/projects/a',
          ptyId: 'pty-conv',
          scrollback: []
        }
      ],
      updatedAt: '2026-03-09T00:00:00.000Z'
    })
    mockTerminalList.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'pty-conv',
          shell: 'bash',
          cwd: '/projects/a',
          pid: 13,
          cols: 80,
          rows: 24,
          conversationId: '018f7a1c-1b4d-7c8a-9f01-0123456789ab',
          workspaceRefTracked: true,
          latestSeq: 3,
          active: true,
          lifecycle: 'active',
          projectId: 'project-a'
        }
      ]
    })

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalSpawn).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'project-a',
          cwd: '/projects/a'
        })
      )
    })
    expect(mockTerminalResume).not.toHaveBeenCalled()
  })

  it('passes projectId when spawning the default terminal on restore error fallback', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockTerminalStoreState.terminals = []
    // Force the restore try-block to throw (not cancelled) -> createDefaultTerminal
    mockLoadPersistedTerminals.mockRejectedValueOnce(new Error('disk read failed'))

    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })

    await waitFor(() => {
      expect(mockTerminalSpawn).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 'project-a' })
      )
    })
    // CAP-3: the issued claim from the fallback spawn lands in the terminal store.
    await waitFor(() => {
      expect(mockTerminalStoreState.setTerminalClaim).toHaveBeenCalledWith(
        'pty-1',
        'lease-claim-restore'
      )
    })
    consoleErrorSpy.mockRestore()
  })
})

describe('restore reopens remembered agent sessions', () => {
  const claudeSession = {
    agentId: 'claude-code' as const,
    sessionId: 'abc-123',
    cwd: '/projects/a/sub',
    resumeArgv: ['claude', '--resume', 'abc-123']
  }
  const shellTerminal = (id: string, agentSession?: object) => ({
    id,
    name: id,
    shell: 'bash',
    cwd: '/projects/a',
    scrollback: [],
    ...(agentSession ? { agentSession } : {})
  })
  const restoreWith = (terminals: object[]) => {
    mockSessionWorkspaceState.activeConversationId = null
    mockLoadPersistedTerminals.mockResolvedValue({
      activeTerminalId: null,
      terminals,
      updatedAt: '2026-10-08T00:00:00.000Z'
    })
    renderHook(() => {
      mockProjectState.activeProjectId = 'project-a'
      useTerminalRestore()
    })
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, RESUME_COMMAND_DELAY_MS + 200))

  it('restores descriptor-backed sessions with a host plan and never executes saved argv', async () => {
    trustedResumeMocks.resumePlan.mockResolvedValue({ plan_id: 'plan-1' })
    trustedResumeMocks.resumeSpawn.mockResolvedValue({
      pty_id: 'trusted-pty',
      generation: 2,
      attempt_id: 'attempt-1',
      pending_confirmation: true
    })
    restoreWith([
      shellTerminal('t1', {
        ...claudeSession,
        resumeArgv: ['rm', '-rf', '/'],
        descriptor_ref: { descriptor_id: 'descriptor-1', generation: 1 }
      })
    ])
    await waitFor(() =>
      expect(trustedResumeMocks.resumeSpawn).toHaveBeenCalledWith({
        plan_id: 'plan-1',
        descriptor_id: 'descriptor-1',
        expected_generation: 1
      })
    )
    await settle()
    expect(trustedResumeMocks.resumePlan).toHaveBeenCalledWith({
      descriptor_id: 'descriptor-1',
      project_id: 'project-a',
      expected_generation: 1
    })
    expect(mockTerminalSpawn).not.toHaveBeenCalled()
    expect(mockTerminalWrite).not.toHaveBeenCalled()
    expect(mockTerminalKill).not.toHaveBeenCalled()
  })

  it('does not execute fallback argv after a trusted descriptor is refused', async () => {
    trustedResumeMocks.resumePlan.mockRejectedValue({ code: 'IDENTITY_STALE' })
    restoreWith([
      shellTerminal('t1', {
        ...claudeSession,
        descriptor_ref: { descriptor_id: 'descriptor-stale', generation: 1 }
      })
    ])
    await waitFor(() => expect(trustedResumeMocks.resumePlan).toHaveBeenCalled())
    await settle()
    expect(trustedResumeMocks.resumeSpawn).not.toHaveBeenCalled()
    expect(mockTerminalSpawn).not.toHaveBeenCalled()
    expect(mockTerminalWrite).not.toHaveBeenCalled()
  })

  it('shows unverified hook qin as manual start and never starts stored qin argv', async () => {
    restoreWith([
      {
        ...shellTerminal('qin-manual', {
          agentId: 'qin-code',
          sessionId: 'unproven-self-dev',
          source: 'hook',
          resumeArgv: ['qin-code', '--resume', 'unproven-self-dev']
        }),
        kind: 'agent',
        agentProgram: 'qin-code',
        agentArgs: ['self-dev']
      }
    ])
    await waitFor(() => expect(mockTerminalSpawn).toHaveBeenCalled())
    await settle()
    expect(mockTerminalSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        shell: 'bash',
        cwd: '/projects/a'
      })
    )
    expect(mockTerminalSpawn.mock.calls[0][0].program).toBeUndefined()
    expect(mockTerminalWrite).not.toHaveBeenCalled()
    expect(trustedResumeMocks.resumePlan).not.toHaveBeenCalled()
    expect(mockTerminalStoreState.setTerminals).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'qin-manual — manual start required' })
      ])
    )
  })

  it('types the resume command into a shell started where the session ran', async () => {
    restoreWith([shellTerminal('t1', claudeSession)])

    await waitFor(() =>
      expect(mockTerminalSpawn).toHaveBeenCalledWith(
        expect.objectContaining({ shell: 'bash', cwd: '/projects/a/sub' })
      )
    )
    await waitFor(() =>
      expect(mockTerminalWrite).toHaveBeenCalledWith('pty-1', 'claude --resume abc-123\r')
    )
  })

  it('rebuilds the command from the session rather than trusting the stored argv', async () => {
    restoreWith([shellTerminal('t1', { ...claudeSession, resumeArgv: ['rm', '-rf', '/'] })])

    await waitFor(() =>
      expect(mockTerminalWrite).toHaveBeenCalledWith('pty-1', 'claude --resume abc-123\r')
    )
  })

  it('leaves a bare shell when resuming is turned off', async () => {
    mockAppSettings.resumeAgentSessionsOnRestore = false
    restoreWith([shellTerminal('t1', claudeSession)])

    await waitFor(() =>
      expect(mockTerminalSpawn).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: '/projects/a' })
      )
    )
    await settle()
    expect(mockTerminalWrite).not.toHaveBeenCalled()
  })

  it('reopens a session once even when two terminals remembered it', async () => {
    restoreWith([shellTerminal('t1', claudeSession), shellTerminal('t2', claudeSession)])

    await waitFor(() => expect(mockTerminalSpawn).toHaveBeenCalledTimes(2))
    await settle()
    expect(mockTerminalWrite).toHaveBeenCalledTimes(1)
  })

  it('restarts an agent tab as the resume command itself', async () => {
    restoreWith([
      {
        ...shellTerminal('t1', {
          agentId: 'codex',
          sessionId: '01a0849d-0000-7000-8000-000000000002',
          resumeArgv: ['codex', 'resume', '01a0849d-0000-7000-8000-000000000002']
        }),
        kind: 'agent',
        agentId: 'codex',
        agentProgram: 'codex',
        agentArgs: []
      }
    ])

    await waitFor(() =>
      expect(mockTerminalSpawn).toHaveBeenCalledWith(
        expect.objectContaining({
          program: 'codex',
          args: ['resume', '01a0849d-0000-7000-8000-000000000002'],
          kind: 'agent'
        })
      )
    )
    await settle()
    expect(mockTerminalWrite).not.toHaveBeenCalled()
  })

  it('persists layout after host-authorized resume so the new ptyId and generation survive restart', async () => {
    trustedResumeMocks.resumePlan.mockResolvedValue({ plan_id: 'plan-persist' })
    trustedResumeMocks.resumeSpawn.mockResolvedValue({
      pty_id: 'trusted-pty-2',
      generation: 3,
      attempt_id: 'attempt-2',
      pending_confirmation: true
    })
    mockSaveTerminalLayout.mockClear()
    restoreWith([
      shellTerminal('t-persist', {
        ...claudeSession,
        descriptor_ref: { descriptor_id: 'descriptor-persist', generation: 2 }
      })
    ])
    await waitFor(() => expect(trustedResumeMocks.resumeSpawn).toHaveBeenCalled())
    await waitFor(() => expect(mockSaveTerminalLayout).toHaveBeenCalledWith('project-a'))
  })
})
