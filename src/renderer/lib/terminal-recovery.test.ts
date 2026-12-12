import type { TerminalStatus } from '@shared/types/ipc.types'
import type { QuickTerminalRecord } from '@shared/types/quick-terminal.types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  layout: vi.fn(),
  restoring: vi.fn(),
  quickList: vi.fn()
}))
vi.mock('@/lib/api', () => ({ terminalApi: { list: mocks.list } }))
vi.mock('@/features/quick-terminal/quick-terminal-api', () => ({
  quickTerminalApi: {
    list: mocks.quickList,
    onChanged: vi.fn(() => () => undefined)
  }
}))
vi.mock('@/hooks/useTerminalAutoSave', () => ({
  loadPersistedTerminals: mocks.layout,
  isProjectTerminalRestoreInProgress: mocks.restoring
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(() => Promise.resolve()) }))

import {
  resetQuickTerminalStore,
  useQuickTerminalStore
} from '@/features/quick-terminal/quick-terminal-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { getAllLeafPanes, type LeafNode, useWorkspaceStore } from '@/stores/workspace-store'
import type { Terminal } from '@/types/project'
import {
  adoptLiveTerminalsOnBoot,
  recoverTerminalWorkspace,
  syncLiveQuickTerminalsFromHost
} from './terminal-recovery'

function live(id: string, projectId: string, extra: Partial<TerminalStatus> = {}): TerminalStatus {
  return {
    id,
    shell: 'zsh',
    cwd: `/work/${projectId}/${id}`,
    pid: 1,
    cols: 80,
    rows: 24,
    projectId,
    workspaceRefTracked: false,
    latestSeq: 0,
    active: true,
    lifecycle: 'running',
    ...extra
  }
}

function record(id: string, projectId: string, ptyId: string): Terminal {
  return {
    id,
    name: id,
    projectId,
    shell: 'zsh',
    cwd: '/',
    output: [],
    ptyId,
    viewState: 'visible'
  }
}

function tabTerminalIds(): string[] {
  return getAllLeafPanes(useWorkspaceStore.getState().root).flatMap((leaf) =>
    leaf.tabs.flatMap((tab) => (tab.type === 'terminal' ? [tab.terminalId] : []))
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  resetQuickTerminalStore()
  mocks.layout.mockResolvedValue(null)
  mocks.restoring.mockReturnValue(false)
  mocks.quickList.mockResolvedValue({ success: true, data: [] })
  useProjectStore.setState({
    activeProjectId: 'p1',
    projects: ['p1', 'p2', 'p3'].map((id) => ({ id, name: id }))
  } as never)
  useTerminalStore.setState({ terminals: [], activeTerminalId: '', ptyIdIndex: new Map() })
  useWorkspaceStore.setState(() => {
    const root: LeafNode = { type: 'leaf', id: 'pane-root', tabs: [], activeTabId: null }
    return { root, activePaneId: 'pane-root', fullscreenPaneId: null }
  })
})

describe('recoverTerminalWorkspace', () => {
  it('takes the running terminals back into the active project and its tabs', async () => {
    const kept = record('kept', 'p1', 'pty-kept')
    useTerminalStore.getState().setTerminals([kept])
    mocks.list.mockResolvedValue({
      success: true,
      data: [live('pty-kept', 'p1'), live('pty-lost', 'p1')]
    })
    mocks.layout.mockResolvedValue({
      terminals: [{ id: 'old', name: 'api server', shell: 'zsh', cwd: '/', ptyId: 'pty-lost' }],
      activeTerminalId: 'old',
      updatedAt: ''
    })

    const result = await recoverTerminalWorkspace()

    expect(result).toEqual({ adopted: 1, tabsRestored: 2, disconnected: 0 })
    expect(tabTerminalIds().sort()).toEqual(['kept', 'pty-lost'])
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-lost')?.name).toBe('api server')
  })

  it('takes nothing that is not a running terminal of the project', async () => {
    mocks.list.mockResolvedValue({
      success: true,
      data: [
        live('pty-conversation', 'p1', { conversationId: 'c1', workspaceRefTracked: true }),
        live('pty-ended', 'p1', { active: false }),
        live('pty-ssh', '', { projectId: null })
      ]
    })

    const result = await recoverTerminalWorkspace()

    expect(result).toEqual({ adopted: 0, tabsRestored: 0, disconnected: 0 })
    expect(useTerminalStore.getState().terminals).toEqual([])
  })

  it('takes back the running terminals of every project, showing only the active one', async () => {
    useTerminalStore.getState().setTerminals([record('p2-one', 'p2', 'pty-p2-a')])
    mocks.list.mockResolvedValue({
      success: true,
      data: [live('pty-p2-a', 'p2'), live('pty-p2-b', 'p2'), live('pty-p3', 'p3')]
    })

    const result = await recoverTerminalWorkspace()

    expect(result.adopted).toBe(2)
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-p2-b')?.projectId).toBe('p2')
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-p3')?.projectId).toBe('p3')
    // Not the active project: its panes are not on screen.
    expect(tabTerminalIds()).toEqual([])
  })

  it('takes nothing for a project this renderer does not know', async () => {
    mocks.list.mockResolvedValue({ success: true, data: [live('pty-gone-project', 'p9')] })

    const result = await recoverTerminalWorkspace()

    expect(result.adopted).toBe(0)
    expect(useTerminalStore.getState().terminals).toEqual([])
  })

  it('marks a record whose process is gone as disconnected', async () => {
    useTerminalStore.getState().setTerminals([record('gone', 'p1', 'pty-gone')])
    mocks.list.mockResolvedValue({ success: true, data: [] })

    const result = await recoverTerminalWorkspace()

    expect(result.disconnected).toBe(1)
    expect(useTerminalStore.getState().terminals[0].healthStatus).toBe('disconnected')
    expect(tabTerminalIds()).toEqual([])
  })

  it('fails when Terminal Core cannot be asked', async () => {
    mocks.list.mockResolvedValue({ success: false, error: 'core down', code: 'X' })
    await expect(recoverTerminalWorkspace()).rejects.toThrow('core down')
  })
})

describe('adoptLiveTerminalsOnBoot', () => {
  it('takes back other projects and leaves the active and restoring ones to their restore', async () => {
    mocks.restoring.mockImplementation((projectId: string) => projectId === 'p2')
    mocks.list.mockResolvedValue({
      success: true,
      data: [live('pty-p1', 'p1'), live('pty-p2', 'p2'), live('pty-p3', 'p3')]
    })
    mocks.layout.mockResolvedValue({
      terminals: [{ id: 'old', name: 'worker', shell: 'zsh', cwd: '/', ptyId: 'pty-p3' }],
      activeTerminalId: 'old',
      updatedAt: ''
    })

    expect(await adoptLiveTerminalsOnBoot()).toBe(1)

    const store = useTerminalStore.getState()
    expect(store.findTerminalByPtyId('pty-p1')).toBeUndefined()
    expect(store.findTerminalByPtyId('pty-p2')).toBeUndefined()
    expect(store.findTerminalByPtyId('pty-p3')?.name).toBe('worker')
    expect(tabTerminalIds()).toEqual([])
  })

  it('backs off when the project starts its own restore while its layout loads', async () => {
    let restoring = false
    mocks.restoring.mockImplementation(() => restoring)
    mocks.layout.mockImplementation(async () => {
      restoring = true
      return null
    })
    mocks.list.mockResolvedValue({ success: true, data: [live('pty-p3', 'p3')] })

    expect(await adoptLiveTerminalsOnBoot()).toBe(0)
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-p3')).toBeUndefined()
  })

  it('adopts running quick terminals on boot so they appear in the switcher bar after restart', async () => {
    const quickRecord: QuickTerminalRecord = {
      schemaVersion: 2,
      id: '77cf97fc-ac30-4c7e-a2da-7d01304e8817',
      title: 'Feishu audit',
      target: { kind: 'workspace' },
      cwd: '/Users/qs/Documents/Se/terminals/feishu',
      createdAtUtc: '2026-12-09T10:38:45.220Z',
      updatedAtUtc: '2026-12-12T02:59:51.857Z',
      terminalIds: ['pty-quick-1', 'pty-quick-dead'],
      terminalId: 'pty-quick-1',
      origin: 'created'
    }
    mocks.quickList.mockResolvedValue({ success: true, data: [quickRecord] })
    mocks.list.mockResolvedValue({
      success: true,
      data: [
        live('pty-quick-1', '', {
          projectId: null,
          conversationId: quickRecord.id,
          cwd: quickRecord.cwd
        }),
        live('pty-quick-dead', '', {
          projectId: null,
          conversationId: quickRecord.id,
          active: false
        })
      ]
    })

    expect(await adoptLiveTerminalsOnBoot()).toBe(1)

    const adopted = useTerminalStore.getState().findTerminalByPtyId('pty-quick-1')
    expect(adopted).toMatchObject({
      id: 'pty-quick-1',
      ptyId: 'pty-quick-1',
      quickTerminalId: quickRecord.id,
      name: 'Feishu audit',
      cwd: quickRecord.cwd,
      healthStatus: 'running'
    })
    expect(adopted?.projectId).toBeUndefined()
    expect(adopted?.claim).toBeUndefined()
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-quick-dead')).toBeUndefined()
    expect(useQuickTerminalStore.getState().records).toEqual([quickRecord])
  })

  it('recovers running quick terminals in recoverTerminalWorkspace and prunes closed ones on host sync', async () => {
    const quickRecord: QuickTerminalRecord = {
      schemaVersion: 2,
      id: '44502aae-bb84-4582-b5f0-b2a348c49214',
      title: 'DB sync',
      target: { kind: 'workspace' },
      cwd: '/work/db-sync',
      createdAtUtc: '2026-12-10T00:00:00.000Z',
      updatedAtUtc: '2026-12-11T00:00:00.000Z',
      terminalIds: ['pty-quick-live'],
      terminalId: 'pty-quick-live',
      origin: 'created'
    }
    mocks.quickList.mockResolvedValue({ success: true, data: [quickRecord] })
    mocks.list.mockResolvedValue({
      success: true,
      data: [
        live('pty-quick-live', '', {
          projectId: null,
          conversationId: quickRecord.id,
          cwd: quickRecord.cwd
        })
      ]
    })

    const recovered = await recoverTerminalWorkspace()
    expect(recovered).toEqual({ adopted: 1, tabsRestored: 0, disconnected: 0 })
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-quick-live')?.quickTerminalId).toBe(
      quickRecord.id
    )

    // When another client closes the quick terminal, host sync prunes it cleanly.
    mocks.quickList.mockResolvedValue({
      success: true,
      data: [{ ...quickRecord, terminalIds: [], terminalId: undefined }]
    })
    mocks.list.mockResolvedValue({ success: true, data: [] })

    expect(await syncLiveQuickTerminalsFromHost()).toBe(0)
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-quick-live')).toBeUndefined()
  })

  it('discards a stale boot snapshot when a newer host sync observes the quick terminal closed', async () => {
    const quickRecord: QuickTerminalRecord = {
      schemaVersion: 2,
      id: '99999999-9999-4999-8999-999999999999',
      title: 'Race shell',
      target: { kind: 'workspace' },
      cwd: '/work/race',
      createdAtUtc: '2026-12-10T00:00:00.000Z',
      updatedAtUtc: '2026-12-12T00:00:00.000Z',
      terminalIds: ['pty-race-1'],
      terminalId: 'pty-race-1',
      origin: 'created'
    }

    let resolveBootList: (value: { success: true; data: TerminalStatus[] }) => void = () =>
      undefined
    const bootListPromise = new Promise<{ success: true; data: TerminalStatus[] }>((resolve) => {
      resolveBootList = resolve
    })

    // 1. Boot request starts first and stalls waiting for terminalApi.list().
    mocks.list.mockReturnValueOnce(bootListPromise)
    mocks.quickList.mockResolvedValueOnce({ success: true, data: [quickRecord] })
    const bootPromise = adoptLiveTerminalsOnBoot()

    // 2. Before boot finishes, another client closes pty-race-1 and host sync commits the newer empty state.
    mocks.list.mockResolvedValueOnce({ success: true, data: [] })
    mocks.quickList.mockResolvedValueOnce({
      success: true,
      data: [{ ...quickRecord, terminalIds: [], terminalId: undefined }]
    })
    expect(await syncLiveQuickTerminalsFromHost()).toBe(0)
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-race-1')).toBeUndefined()

    // 3. Stale boot snapshot finally resolves claiming pty-race-1 was active — must be discarded.
    resolveBootList({
      success: true,
      data: [
        live('pty-race-1', '', {
          projectId: null,
          conversationId: quickRecord.id,
          cwd: quickRecord.cwd
        })
      ]
    })
    expect(await bootPromise).toBe(0)
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-race-1')).toBeUndefined()
  })

  it('still commits a valid deferred boot snapshot when a newer host refresh fails', async () => {
    const quickRecord: QuickTerminalRecord = {
      schemaVersion: 2,
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      title: 'Surviving quick shell',
      target: { kind: 'workspace' },
      cwd: '/work/surviving',
      createdAtUtc: '2026-12-10T00:00:00.000Z',
      updatedAtUtc: '2026-12-12T00:00:00.000Z',
      terminalIds: ['pty-boot-survive'],
      terminalId: 'pty-boot-survive',
      origin: 'created'
    }

    let resolveBootList: (value: { success: true; data: TerminalStatus[] }) => void = () =>
      undefined
    const bootListPromise = new Promise<{ success: true; data: TerminalStatus[] }>((resolve) => {
      resolveBootList = resolve
    })

    // 1. Boot starts and awaits terminalApi.list().
    mocks.list.mockReturnValueOnce(bootListPromise)
    mocks.quickList.mockResolvedValueOnce({ success: true, data: [quickRecord] })
    const bootPromise = adoptLiveTerminalsOnBoot()

    // 2. A newer host sync starts while boot is pending, but terminalApi.list() fails.
    mocks.list.mockResolvedValueOnce({ success: false, error: 'transient core timeout', code: 'E' })
    mocks.quickList.mockResolvedValueOnce({ success: true, data: [quickRecord] })
    expect(await syncLiveQuickTerminalsFromHost()).toBe(0)

    // 3. Boot resolves with the valid running quick terminal — must NOT be suppressed by the failed sync.
    resolveBootList({
      success: true,
      data: [
        live('pty-boot-survive', '', {
          projectId: null,
          conversationId: quickRecord.id,
          cwd: quickRecord.cwd
        })
      ]
    })
    expect(await bootPromise).toBe(1)
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-boot-survive')).toMatchObject({
      quickTerminalId: quickRecord.id,
      name: 'Surviving quick shell',
      healthStatus: 'running'
    })
  })

  it('still commits a valid deferred boot snapshot when a newer refresh gets PTYs but fails quick-record loading', async () => {
    const quickRecord: QuickTerminalRecord = {
      schemaVersion: 2,
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      title: 'Surviving after record error',
      target: { kind: 'workspace' },
      cwd: '/work/record-error',
      createdAtUtc: '2026-12-10T00:00:00.000Z',
      updatedAtUtc: '2026-12-12T00:00:00.000Z',
      terminalIds: ['pty-record-error-survive'],
      terminalId: 'pty-record-error-survive',
      origin: 'created'
    }
    const livePty = live('pty-record-error-survive', '', {
      projectId: null,
      conversationId: quickRecord.id,
      cwd: quickRecord.cwd
    })

    let resolveBootList: (value: { success: true; data: TerminalStatus[] }) => void = () =>
      undefined
    let resolveBootQuick: (value: { success: true; data: QuickTerminalRecord[] }) => void = () =>
      undefined
    const bootListPromise = new Promise<{ success: true; data: TerminalStatus[] }>((resolve) => {
      resolveBootList = resolve
    })
    const bootQuickPromise = new Promise<{ success: true; data: QuickTerminalRecord[] }>(
      (resolve) => {
        resolveBootQuick = resolve
      }
    )

    // 1. Boot starts with empty quick-record cache and deferred list + quickList responses.
    mocks.list.mockReturnValueOnce(bootListPromise)
    mocks.quickList.mockReturnValueOnce(bootQuickPromise)
    const bootPromise = adoptLiveTerminalsOnBoot()

    // 2. A newer host refresh receives a successful PTY list, but its quick-record fetch throws.
    mocks.list.mockResolvedValueOnce({ success: true, data: [livePty] })
    mocks.quickList.mockRejectedValueOnce(new Error('quick-terminal IPC failed'))
    expect(await syncLiveQuickTerminalsFromHost()).toBe(0)
    expect(
      useTerminalStore.getState().findTerminalByPtyId('pty-record-error-survive')
    ).toBeUndefined()

    // 3. Boot finishes with valid records and live PTY — must not be discarded by the failed refresh.
    resolveBootList({ success: true, data: [livePty] })
    resolveBootQuick({ success: true, data: [quickRecord] })
    expect(await bootPromise).toBe(1)
    expect(
      useTerminalStore.getState().findTerminalByPtyId('pty-record-error-survive')
    ).toMatchObject({
      quickTerminalId: quickRecord.id,
      name: 'Surviving after record error',
      healthStatus: 'running'
    })
  })

  it('still commits a valid deferred boot snapshot when a newer refresh succeeds on quick-records but fails on PTY list', async () => {
    const quickRecord: QuickTerminalRecord = {
      schemaVersion: 2,
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      title: 'Surviving after PTY list failure',
      target: { kind: 'workspace' },
      cwd: '/work/pty-error',
      createdAtUtc: '2026-12-10T00:00:00.000Z',
      updatedAtUtc: '2026-12-12T00:00:00.000Z',
      terminalIds: ['pty-list-error-survive'],
      terminalId: 'pty-list-error-survive',
      origin: 'created'
    }
    const livePty = live('pty-list-error-survive', '', {
      projectId: null,
      conversationId: quickRecord.id,
      cwd: quickRecord.cwd
    })

    let resolveBootList: (value: { success: true; data: TerminalStatus[] }) => void = () =>
      undefined
    let resolveBootQuick: (value: { success: true; data: QuickTerminalRecord[] }) => void = () =>
      undefined
    const bootListPromise = new Promise<{ success: true; data: TerminalStatus[] }>((resolve) => {
      resolveBootList = resolve
    })
    const bootQuickPromise = new Promise<{ success: true; data: QuickTerminalRecord[] }>(
      (resolve) => {
        resolveBootQuick = resolve
      }
    )

    // 1. Boot starts with deferred list + quickList responses.
    mocks.list.mockReturnValueOnce(bootListPromise)
    mocks.quickList.mockReturnValueOnce(bootQuickPromise)
    const bootPromise = adoptLiveTerminalsOnBoot()

    // 2. Newer host sync succeeds on quick-record fetch (populating store) but fails on terminalApi.list().
    mocks.list.mockResolvedValueOnce({ success: false, error: 'pty list failed', code: 'E' })
    mocks.quickList.mockResolvedValueOnce({ success: true, data: [quickRecord] })
    expect(await syncLiveQuickTerminalsFromHost()).toBe(0)
    expect(
      useTerminalStore.getState().findTerminalByPtyId('pty-list-error-survive')
    ).toBeUndefined()

    // 3. Boot finishes with valid list + quickList — must adopt using the fresh store records.
    resolveBootList({ success: true, data: [livePty] })
    resolveBootQuick({ success: true, data: [quickRecord] })
    expect(await bootPromise).toBe(1)
    expect(useTerminalStore.getState().findTerminalByPtyId('pty-list-error-survive')).toMatchObject(
      {
        quickTerminalId: quickRecord.id,
        name: 'Surviving after PTY list failure',
        healthStatus: 'running'
      }
    )
  })
})
