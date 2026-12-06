import { beforeEach, describe, expect, it } from 'vitest'
import {
  useWorktreePromptQueueStore,
  WORKTREE_PROMPT_QUEUE_STORAGE_KEY
} from './worktree-prompt-queue-store'

describe('worktree-prompt-queue-store', () => {
  beforeEach(() => {
    localStorage.clear()
    useWorktreePromptQueueStore.getState().reset()
  })

  it('enqueues, edits, reorders, and removes prompts per worktree', () => {
    const store = useWorktreePromptQueueStore.getState()
    expect(store.enqueue('wt-1', { text: '   ' })).toBeNull()

    const first = store.enqueue('wt-1', { text: 'First prompt', agentId: 'claude-code' })!
    const second = store.enqueue('wt-1', {
      text: 'Second prompt',
      attachments: [
        { id: 'a1', name: 'shot.png', mimeType: 'image/png', pathOrUrl: '/tmp/shot.png' }
      ]
    })!

    expect(useWorktreePromptQueueStore.getState().queues['wt-1']).toHaveLength(2)

    store.updatePrompt('wt-1', first.id, { text: 'First prompt (edited)' })
    expect(useWorktreePromptQueueStore.getState().queues['wt-1'][0].text).toBe(
      'First prompt (edited)'
    )

    store.reorderPrompt('wt-1', 0, 1)
    expect(useWorktreePromptQueueStore.getState().queues['wt-1'].map((p) => p.id)).toEqual([
      second.id,
      first.id
    ])

    store.removePrompt('wt-1', second.id)
    expect(useWorktreePromptQueueStore.getState().queues['wt-1'].map((p) => p.id)).toEqual([
      first.id
    ])
  })

  it('rebinds queued prompts from a pending creation key to the final worktree path', () => {
    const store = useWorktreePromptQueueStore.getState()
    store.enqueue('pending:feat-x', { text: 'Implement feature X' })
    store.setDraft('pending:feat-x', 'draft notes')

    store.rebindWorktreeKey('pending:feat-x', '/repo/.se-manager/worktrees/feat-x')

    const state = useWorktreePromptQueueStore.getState()
    expect(state.queues['pending:feat-x']).toBeUndefined()
    expect(state.queues['/repo/.se-manager/worktrees/feat-x']).toHaveLength(1)
    expect(state.queues['/repo/.se-manager/worktrees/feat-x'][0].worktreeKey).toBe(
      '/repo/.se-manager/worktrees/feat-x'
    )
    expect(state.drafts['/repo/.se-manager/worktrees/feat-x']?.text).toBe('draft notes')
  })

  it('serializes claimNext per worktree and hands back failed deliveries to draft', () => {
    const store = useWorktreePromptQueueStore.getState()
    const p1 = store.enqueue('wt-1', {
      text: 'Do not lose this text',
      attachments: [{ id: 'img1', name: 'a.png', mimeType: 'image/png', pathOrUrl: '/a.png' }]
    })!
    store.enqueue('wt-1', { text: 'Queued behind' })

    const claimed = store.claimNext('wt-1')
    expect(claimed?.id).toBe(p1.id)
    expect(claimed?.status).toBe('sending')

    // Second claim while first is sending returns null
    expect(useWorktreePromptQueueStore.getState().claimNext('wt-1')).toBeNull()

    // Failing hands text & attachment back to draft so nothing is lost
    store.failAndHandBack('wt-1', p1.id, 'PTY closed')
    const draft = useWorktreePromptQueueStore.getState().consumeDraft('wt-1')
    expect(draft?.text).toBe('Do not lose this text')
    expect(draft?.attachments).toHaveLength(1)
    expect(useWorktreePromptQueueStore.getState().drafts['wt-1']).toBeUndefined()

    // Next queued item can now be claimed and acknowledged
    const next = useWorktreePromptQueueStore.getState().claimNext('wt-1')
    expect(next?.text).toBe('Queued behind')
    useWorktreePromptQueueStore.getState().acknowledgeSent('wt-1', next!.id)
    expect(useWorktreePromptQueueStore.getState().queues['wt-1']).toBeUndefined()
  })

  it('supports keepInQueue failure mode with retry and persists to localStorage', () => {
    const store = useWorktreePromptQueueStore.getState()
    const item = store.enqueue('wt-2', { text: 'Retryable' })!
    store.claimNext('wt-2')
    store.failAndHandBack('wt-2', item.id, 'Transient error', { keepInQueue: true })

    expect(useWorktreePromptQueueStore.getState().queues['wt-2'][0]).toMatchObject({
      status: 'failed',
      lastError: 'Transient error'
    })

    store.retryPrompt('wt-2', item.id)
    expect(useWorktreePromptQueueStore.getState().queues['wt-2'][0]).toMatchObject({
      status: 'queued',
      lastError: undefined
    })

    const saved = JSON.parse(localStorage.getItem(WORKTREE_PROMPT_QUEUE_STORAGE_KEY) || '{}')
    expect(saved.queues['wt-2']).toHaveLength(1)
  })
})
