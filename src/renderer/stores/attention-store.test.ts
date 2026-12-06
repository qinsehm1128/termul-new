import { beforeEach, describe, expect, it } from 'vitest'
import {
  ATTENTION_MUTED_SCOPES_STORAGE_KEY,
  ATTENTION_SOUND_PREFS_STORAGE_KEY,
  computeAgentSignalState,
  selectOrderedAttentionItems,
  selectUnreadAttentionCount,
  selectUrgentAttentionCount,
  useAttentionStore
} from './attention-store'

describe('attention-store', () => {
  beforeEach(() => {
    localStorage.clear()
    useAttentionStore.getState().reset()
  })

  it('orders items with pinned approvals & questions ahead of errors, exits, and done', () => {
    const store = useAttentionStore.getState()
    store.upsertItem({
      kind: 'done',
      projectId: 'p1',
      terminalId: 't-done',
      title: 'Finished task',
      createdAt: 100
    })
    store.upsertItem({
      kind: 'exited',
      projectId: 'p1',
      terminalId: 't-exit',
      title: 'Shell exited',
      exitCode: 1,
      createdAt: 110
    })
    store.upsertItem({
      kind: 'question',
      projectId: 'p1',
      terminalId: 't-question',
      title: 'Needs clarification',
      createdAt: 120
    })
    store.upsertItem({
      kind: 'approval',
      projectId: 'p1',
      terminalId: 't-approval',
      title: 'Approve rm -rf',
      toolName: 'Bash',
      createdAt: 130
    })

    const ordered = selectOrderedAttentionItems(useAttentionStore.getState().items)
    expect(ordered.map((i) => i.kind)).toEqual(['approval', 'question', 'exited', 'done'])
    expect(ordered[0].pinned).toBe(true)
    expect(ordered[1].pinned).toBe(true)
    expect(ordered[2].pinned).toBe(false)
  })

  it('cycles through waiting targets on repeated getNextAttentionTarget calls', () => {
    const store = useAttentionStore.getState()
    store.upsertItem({
      kind: 'approval',
      projectId: 'p1',
      terminalId: 't1',
      title: 'Approve 1',
      createdAt: 10
    })
    store.upsertItem({
      kind: 'approval',
      projectId: 'p1',
      terminalId: 't2',
      title: 'Approve 2',
      createdAt: 20
    })
    store.upsertItem({
      kind: 'done',
      projectId: 'p2',
      terminalId: 't3',
      title: 'Done 3',
      createdAt: 30
    })

    const first = useAttentionStore.getState().getNextAttentionTarget('t1')
    expect(first?.terminalId).toBe('t2')

    const second = useAttentionStore.getState().getNextAttentionTarget('t2')
    expect(second?.terminalId).toBe('t3')

    const third = useAttentionStore.getState().getNextAttentionTarget('t3')
    expect(third?.terminalId).toBe('t1')
  })

  it('respects project and worktree mute scopes in counts and jump targets', () => {
    const store = useAttentionStore.getState()
    store.upsertItem({
      kind: 'approval',
      projectId: 'p1',
      worktreeId: 'wt-muted',
      terminalId: 't-muted',
      title: 'Muted approval',
      createdAt: 10
    })
    store.upsertItem({
      kind: 'done',
      projectId: 'p1',
      worktreeId: 'wt-live',
      terminalId: 't-live',
      title: 'Active done',
      createdAt: 20
    })

    store.setScopeMuted('wt-muted', true)
    expect(store.isScopeMuted('p1', 'wt-muted')).toBe(true)
    expect(store.isScopeMuted('p1', 'wt-live')).toBe(false)

    const state = useAttentionStore.getState()
    expect(selectUnreadAttentionCount(state.items, state.mutedScopeIds)).toBe(1)
    expect(selectUrgentAttentionCount(state.items, state.mutedScopeIds)).toBe(0)
    expect(state.getNextAttentionTarget()?.terminalId).toBe('t-live')

    // Persisted to localStorage
    expect(JSON.parse(localStorage.getItem(ATTENTION_MUTED_SCOPES_STORAGE_KEY) || '[]')).toEqual([
      'wt-muted'
    ])
  })

  it('marks non-approval terminal items read on screen while preserving pending approvals', () => {
    const store = useAttentionStore.getState()
    store.upsertItem({
      kind: 'approval',
      projectId: 'p1',
      terminalId: 't1',
      title: 'Pending approval'
    })
    store.upsertItem({
      kind: 'done',
      projectId: 'p1',
      terminalId: 't1',
      title: 'Finished turn'
    })

    store.markTerminalRead('t1')
    const items = useAttentionStore.getState().items
    expect(items['approval:t1'].read).toBe(false)
    expect(items['done:t1'].read).toBe(true)

    store.removeByTerminal('t1', ['approval'])
    expect(useAttentionStore.getState().items['approval:t1']).toBeUndefined()
    expect(useAttentionStore.getState().items['done:t1']).toBeDefined()
  })

  it('persists sound preferences and clamps volume to [0, 1]', () => {
    useAttentionStore.getState().updateSoundPrefs({ volume: 2.5, approvalSound: 'bell' })
    expect(useAttentionStore.getState().soundPrefs.volume).toBe(1)
    expect(useAttentionStore.getState().soundPrefs.approvalSound).toBe('bell')

    useAttentionStore.getState().updateSoundPrefs({ volume: -0.4 })
    expect(useAttentionStore.getState().soundPrefs.volume).toBe(0)

    const persisted = JSON.parse(localStorage.getItem(ATTENTION_SOUND_PREFS_STORAGE_KEY) || '{}')
    expect(persisted.volume).toBe(0)
    expect(persisted.approvalSound).toBe('bell')
  })

  it('computes strict 4-state agent signal hierarchy', () => {
    expect(
      computeAgentSignalState({ hasNeedsYou: true, isWorking: true, hasDoneUnread: true })
    ).toBe('needs_you')
    expect(
      computeAgentSignalState({ hasNeedsYou: false, isWorking: true, hasDoneUnread: true })
    ).toBe('working')
    expect(
      computeAgentSignalState({ hasNeedsYou: false, isWorking: false, hasDoneUnread: true })
    ).toBe('done_unread')
    expect(
      computeAgentSignalState({ hasNeedsYou: false, isWorking: false, hasDoneUnread: false })
    ).toBe('idle')
  })
})
