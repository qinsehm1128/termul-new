import type { TerminalStatus } from '@shared/types/ipc.types'
import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  PersistedTerminal,
  PersistedTerminalLayout
} from '../../shared/types/persistence.types'
import { adoptMissingProjectPtys } from '../lib/terminal-recovery'
import { useTerminalStore } from '../stores/terminal-store'
import { __TEST_RESET_LOCKS__, useTerminalRestore } from './use-terminal-restore'
import { hasStructuralTerminalChange, serializeTerminalsForProject } from './useTerminalAutoSave'

const {
  disk,
  mockAppSettings,
  mockProjectState,
  mockRecordTerminalContinuityEvent,
  mockBeginProjectContinuityCorrelation,
  mockWorkspaceStore,
  mockTerminalSpawn,
  mockTerminalKill,
  mockTerminalList,
  mockTerminalResume,
  mockTerminalWrite,
  trustedResumeMocks
} = vi.hoisted(() => ({
  // In-memory persistence: a layout really travels write → read across a restart.
  disk: new Map<string, string>(),
  mockAppSettings: { defaultShell: 'bash', resumeAgentSessionsOnRestore: false },
  mockProjectState: {
    activeProjectId: '',
    projects: [{ id: 'project-a', path: '/projects/a' }]
  },
  mockRecordTerminalContinuityEvent: vi.fn(),
  mockBeginProjectContinuityCorrelation: vi.fn((projectId: string) => `corr-${projectId}`),
  mockWorkspaceStore: {
    ensureTerminalTab: vi.fn(),
    getActivePaneLeaf: vi.fn(() => null),
    setActiveTab: vi.fn(),
    remapTerminalTabs: vi.fn()
  },
  mockTerminalSpawn: vi.fn(),
  mockTerminalKill: vi.fn(),
  mockTerminalList: vi.fn(),
  mockTerminalResume: vi.fn(),
  mockTerminalWrite: vi.fn(),
  trustedResumeMocks: { resumePlan: vi.fn(), resumeSpawn: vi.fn() }
}))

vi.mock('@/lib/agent-hooks-api', () => ({ agentHooksApi: trustedResumeMocks }))

// The window is visible: no restore may stall on the hidden start-up phase.
vi.mock('@/lib/visibility-signal', () => ({
  isVisibleReady: () => true,
  waitForVisibility: () => Promise.resolve()
}))

vi.mock('@/lib/api', () => {
  const write = async (key: string, value: unknown) => {
    disk.set(key, JSON.stringify(value))
    return { success: true, data: undefined }
  }
  return {
    terminalApi: {
      spawn: mockTerminalSpawn,
      terminate: mockTerminalKill,
      kill: mockTerminalKill,
      list: mockTerminalList,
      resume: mockTerminalResume,
      write: mockTerminalWrite
    },
    persistenceApi: {
      read: async (key: string) =>
        disk.has(key)
          ? { success: true, data: JSON.parse(disk.get(key) ?? 'null') }
          : { success: false, error: 'missing', code: 'FILE_NOT_FOUND' },
      write,
      writeDebounced: write,
      delete: async () => ({ success: true, data: undefined })
    }
  }
})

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

vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => undefined) }))

vi.mock('@/features/agent-session/stores/acp-store', () => ({
  useAcpStore: { getState: vi.fn(() => ({ sessions: {}, sessionIndex: [] })) }
}))

vi.mock('../stores/project-store', () => ({
  useProjectStore: Object.assign(
    (selector?: (state: typeof mockProjectState) => unknown) =>
      selector ? selector(mockProjectState) : mockProjectState,
    { getState: vi.fn(() => mockProjectState) }
  )
}))

vi.mock('../stores/workspace-store', () => ({
  terminalTabId: (id: string) => `term-${id}`,
  findPaneContainingTab: vi.fn(() => null),
  useWorkspaceStore: { getState: vi.fn(() => mockWorkspaceStore) }
}))

vi.mock('../stores/app-settings-store', () => ({
  useAppSettingsStore: { getState: vi.fn(() => ({ settings: mockAppSettings })) }
}))

const PROJECT = 'project-a'
const LAYOUT_KEY = `terminals/${PROJECT}`

const projectTerminals = () =>
  useTerminalStore.getState().terminals.filter((t) => t.projectId === PROJECT)

const byPty = (ptyId: string) => useTerminalStore.getState().findTerminalByPtyId(ptyId)

const storedLayout = (): PersistedTerminalLayout | null => {
  const raw = disk.get(LAYOUT_KEY)
  return raw ? (JSON.parse(raw) as PersistedTerminalLayout) : null
}

const savedLayout = (terminals: PersistedTerminal[]): PersistedTerminalLayout => ({
  activeTerminalId: terminals[0]?.id ?? null,
  terminals,
  updatedAt: '2026-12-15T00:00:00.000Z'
})

/** A running host PTY Terminal Core still reports for this project. */
const live = (id: string): TerminalStatus => ({
  id,
  shell: 'bash',
  cwd: '/projects/a',
  pid: 1,
  cols: 120,
  rows: 30,
  projectId: PROJECT,
  workspaceRefTracked: false,
  latestSeq: 0,
  active: true,
  lifecycle: 'running'
})

/** Every restore spawn succeeds with a distinct PTY id. */
const spawnSequence = (prefix: string): void => {
  let count = 0
  mockTerminalSpawn.mockImplementation(async () => ({
    success: true,
    data: { id: `${prefix}-${++count}`, claim: `lease-${count}` }
  }))
}

/** A fresh renderer for the project: the real restore path against the real store. */
const restart = async (): Promise<void> => {
  __TEST_RESET_LOCKS__()
  const { unmount } = renderHook(() => useTerminalRestore(PROJECT))
  await waitFor(() =>
    expect(mockRecordTerminalContinuityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'restore-complete', projectId: PROJECT })
    )
  )
  unmount()
}

beforeEach(() => {
  vi.clearAllMocks()
  __TEST_RESET_LOCKS__()
  disk.clear()
  useTerminalStore.getState().setTerminals([])
  useTerminalStore.setState({ activeTerminalId: '' })
  mockAppSettings.resumeAgentSessionsOnRestore = false
  mockTerminalList.mockResolvedValue({ success: true, data: [] })
  mockTerminalKill.mockResolvedValue({ success: true, data: undefined })
  mockTerminalWrite.mockResolvedValue({ success: true, data: undefined })
  mockTerminalResume.mockResolvedValue({
    success: false,
    error: 'gone',
    code: 'TERMINAL_NOT_FOUND'
  })
  spawnSequence('pty')
})

describe('terminal canvas identity', () => {
  it('a fresh terminal saves no canvasId: its initial id already is the card key', () => {
    const created = useTerminalStore.getState().addTerminal('Shell', PROJECT, 'bash', '/projects/a')
    expect(created.canvasId).toBeUndefined()

    const { terminals } = serializeTerminalsForProject(
      useTerminalStore.getState().terminals,
      PROJECT,
      created.id
    )
    expect(terminals).toEqual([
      { id: created.id, name: 'Shell', shell: 'bash', cwd: '/projects/a' }
    ])
    // The canvas host keys the card by `canvasId ?? id`, so the first card is the
    // initial id — no duplicate value is written to say so.
    expect(terminals[0]?.canvasId ?? terminals[0]?.id).toBe(created.id)
  })

  it('keeps one card key across two restarts while the renderer id changes each time', async () => {
    // A layout saved before canvasId existed: the record id is the key the host used.
    disk.set(
      LAYOUT_KEY,
      JSON.stringify(
        savedLayout([{ id: 'legacy-1', name: 'Shell', shell: 'bash', cwd: '/projects/a' }])
      )
    )

    await restart()
    const first = projectTerminals()
    expect(first).toHaveLength(1)
    expect(first[0]?.id).not.toBe('legacy-1')
    expect(first[0]?.canvasId).toBe('legacy-1')
    // The restore's own save now carries the explicit key beside the new renderer id.
    await waitFor(() => expect(storedLayout()?.terminals[0]?.canvasId).toBe('legacy-1'))
    expect(storedLayout()?.terminals[0]?.id).toBe(first[0]?.id)

    // Second restart: the explicit canvasId wins and the renderer id moves on again.
    useTerminalStore.getState().setTerminals([])
    useTerminalStore.setState({ activeTerminalId: '' })
    spawnSequence('pty')
    await restart()
    const second = projectTerminals()
    expect(second).toHaveLength(1)
    expect(second[0]?.id).not.toBe(first[0]?.id)
    expect(second[0]?.canvasId).toBe('legacy-1')
    await waitFor(() =>
      expect(storedLayout()?.terminals[0]).toEqual(
        expect.objectContaining({ id: second[0]?.id, canvasId: 'legacy-1' })
      )
    )
  })

  it('the adopt branch keeps each saved key and spawns nothing for a live PTY', async () => {
    disk.set(
      LAYOUT_KEY,
      JSON.stringify(
        savedLayout([
          { id: 'rec-a', ptyId: 'pty-a', name: 'Shell', shell: 'bash', cwd: '/projects/a' },
          {
            id: 'rec-b',
            canvasId: 'card-b',
            ptyId: 'pty-b',
            name: 'Shell',
            shell: 'bash',
            cwd: '/projects/a'
          }
        ])
      )
    )
    mockTerminalList.mockResolvedValue({ success: true, data: [live('pty-a'), live('pty-b')] })

    await restart()
    expect(projectTerminals()).toHaveLength(2)
    expect(projectTerminals().map((t) => [t.ptyId, t.canvasId])).toEqual([
      ['pty-a', 'rec-a'],
      ['pty-b', 'card-b']
    ])
    expect(mockTerminalSpawn).not.toHaveBeenCalled()
    // What the next auto-save writes carries both keys explicitly.
    const { terminals } = serializeTerminalsForProject(projectTerminals(), PROJECT, '')
    expect(terminals.map((t) => [t.ptyId, t.canvasId])).toEqual([
      ['pty-a', 'rec-a'],
      ['pty-b', 'card-b']
    ])
  })

  it('the trusted-resume branch keeps the saved key', async () => {
    mockAppSettings.resumeAgentSessionsOnRestore = true
    trustedResumeMocks.resumePlan.mockResolvedValue({ plan_id: 'plan-1' })
    trustedResumeMocks.resumeSpawn.mockResolvedValue({
      pty_id: 'pty-trusted',
      generation: 2,
      attempt_id: 'attempt-1',
      pending_confirmation: true
    })
    disk.set(
      LAYOUT_KEY,
      JSON.stringify(
        savedLayout([
          {
            id: 'rec-agent',
            canvasId: 'card-agent',
            ptyId: 'pty-dead',
            name: 'Agent',
            shell: 'bash',
            cwd: '/projects/a',
            agentSession: {
              agentId: 'claude-code',
              sessionId: 'abc-123',
              resumeArgv: ['claude', '--resume', 'abc-123'],
              descriptor_ref: { descriptor_id: 'descriptor-1', generation: 1 }
            }
          }
        ])
      )
    )

    await restart()
    const [restored] = projectTerminals()
    expect(restored?.canvasId).toBe('card-agent')
    expect(restored?.ptyId).toBe('pty-trusted')
    expect(mockTerminalSpawn).not.toHaveBeenCalled()
    await waitFor(() => expect(storedLayout()?.terminals[0]?.canvasId).toBe('card-agent'))
  })

  it('adopting a live PTY takes the key of its own record, never a name or a bare PTY', () => {
    const layout = savedLayout([
      { id: 'rec-a', ptyId: 'pty-a', name: 'Shell', shell: 'bash', cwd: '/projects/a' },
      {
        id: 'rec-b',
        canvasId: 'card-b',
        ptyId: 'pty-b',
        name: 'Shell',
        shell: 'bash',
        cwd: '/projects/a'
      },
      // Same name, shell and cwd as pty-c below, but a different PTY: lends nothing.
      { id: 'rec-x', ptyId: 'pty-x', name: 'Shell', shell: 'bash', cwd: '/projects/a' }
    ])
    expect(
      adoptMissingProjectPtys(PROJECT, [live('pty-a'), live('pty-b'), live('pty-c')], layout)
    ).toEqual(expect.arrayContaining([expect.any(String)]))
    expect(useTerminalStore.getState().terminals).toHaveLength(3)

    // The record the PTY was saved under lends its key: explicit, else the record id.
    expect(byPty('pty-a')?.canvasId).toBe('rec-a')
    expect(byPty('pty-a')?.name).toBe('Shell')
    expect(byPty('pty-b')?.canvasId).toBe('card-b')
    // No record for this PTY: no key is invented from the matching name, and none
    // from the PTY id either — the canvas host keeps the id it already used.
    expect(byPty('pty-c')?.canvasId).toBeUndefined()
    expect(byPty('pty-c')?.name).not.toBe('Shell')

    // Idempotent: a second pass adopts nothing and invents nothing.
    expect(
      adoptMissingProjectPtys(PROJECT, [live('pty-a'), live('pty-b'), live('pty-c')], layout)
    ).toEqual([])
    expect(useTerminalStore.getState().terminals).toHaveLength(3)
    expect(byPty('pty-c')?.canvasId).toBeUndefined()
  })

  it('a canvasId change alone is a structural change; an unchanged one is not', () => {
    const terminal = {
      id: '1',
      name: 'Shell',
      projectId: PROJECT,
      shell: 'bash',
      canvasId: 'card-1'
    }
    expect(hasStructuralTerminalChange([terminal], [terminal])).toBe(false)
    expect(hasStructuralTerminalChange([{ ...terminal, canvasId: 'card-2' }], [terminal])).toBe(
      true
    )
    expect(hasStructuralTerminalChange([{ ...terminal, canvasId: undefined }], [terminal])).toBe(
      true
    )
  })
})
