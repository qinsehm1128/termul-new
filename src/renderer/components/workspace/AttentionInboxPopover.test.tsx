import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAttentionStore } from '@/stores/attention-store'
import { useProjectStore } from '@/stores/project-store'
import { AttentionInboxPopover } from './AttentionInboxPopover'

describe('AttentionInboxPopover', () => {
  beforeEach(() => {
    useAttentionStore.getState().reset()
    useProjectStore.setState({
      projects: [
        { id: 'proj-1', name: 'Alpha', color: 'blue' },
        { id: 'proj-2', name: 'Beta', color: 'green' }
      ],
      activeProjectId: 'proj-1'
    })
  })

  afterEach(() => {
    useAttentionStore.getState().reset()
    useProjectStore.setState({ projects: [], activeProjectId: '' })
  })

  it('pins approvals at top without collapsing them and caps other items at 5 with Show N more', () => {
    const store = useAttentionStore.getState()
    // 2 pinned approvals
    store.upsertItem({
      id: 'approval-1',
      kind: 'approval',
      projectId: 'proj-1',
      terminalId: 't-a1',
      title: 'Bash Approval 1',
      toolName: 'Bash',
      createdAt: 100
    })
    store.upsertItem({
      id: 'approval-2',
      kind: 'approval',
      projectId: 'proj-1',
      terminalId: 't-a2',
      title: 'Edit Approval 2',
      toolName: 'Edit',
      createdAt: 200
    })
    // 7 non-pinned done items
    for (let i = 1; i <= 7; i += 1) {
      store.upsertItem({
        id: `done-${i}`,
        kind: 'done',
        projectId: 'proj-2',
        terminalId: `t-d${i}`,
        title: `Done Task ${i}`,
        createdAt: 300 + i * 10
      })
    }

    render(<AttentionInboxPopover open={true} onOpenChange={vi.fn()} />)

    // Badge shows total 9 unread
    expect(screen.getByTestId('attention-inbox-badge')).toHaveTextContent('9')

    // Both pinned approvals are visible
    const pinnedSection = screen.getByTestId('attention-pinned-section')
    expect(pinnedSection).toHaveTextContent('Bash Approval 1')
    expect(pinnedSection).toHaveTextContent('Edit Approval 2')

    // Other section capped at 5 initially
    const otherSection = screen.getByTestId('attention-other-section')
    expect(otherSection.querySelectorAll('[data-testid^="attention-item-"]')).toHaveLength(5)
    expect(screen.getByTestId('attention-show-more')).toHaveTextContent('Show 2 more')

    // Expanding shows all 7 non-pinned items
    fireEvent.click(screen.getByTestId('attention-show-more'))
    expect(otherSection.querySelectorAll('[data-testid^="attention-item-"]')).toHaveLength(7)
    expect(screen.getByTestId('attention-show-more')).toHaveTextContent('Show less')
  })

  it('supports one-click jump, dismiss, per-project mute, and sound toggle/volume controls', () => {
    const onJump = vi.fn()
    const onOpenChange = vi.fn()
    const store = useAttentionStore.getState()
    store.upsertItem({
      id: 'approval-1',
      kind: 'approval',
      projectId: 'proj-1',
      terminalId: 't-1',
      title: 'Run tests',
      toolName: 'Bash'
    })
    store.upsertItem({
      id: 'done-1',
      kind: 'done',
      projectId: 'proj-2',
      terminalId: 't-2',
      title: 'Build finished'
    })

    render(<AttentionInboxPopover open={true} onOpenChange={onOpenChange} onJump={onJump} />)

    // One-click jump
    fireEvent.click(screen.getByText('Run tests'))
    expect(onJump).toHaveBeenCalledTimes(1)
    expect(onJump.mock.calls[0][0].id).toBe('approval-1')
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Dismiss item
    fireEvent.click(screen.getByTestId('attention-dismiss-done-1'))
    expect(useAttentionStore.getState().items['done-1']).toBeUndefined()

    // Per-project mute toggle
    fireEvent.click(screen.getByTestId('attention-mute-proj-1'))
    expect(useAttentionStore.getState().mutedScopeIds).toContain('proj-1')
    expect(screen.getByTestId('attention-inbox-empty')).toBeInTheDocument()

    // Unmute via chip
    fireEvent.click(screen.getByTestId('attention-unmute-chip-proj-1'))
    expect(useAttentionStore.getState().mutedScopeIds).not.toContain('proj-1')

    // Sound volume + mute toggle
    const volumeInput = screen.getByTestId('attention-sound-volume')
    fireEvent.change(volumeInput, { target: { value: '40' } })
    expect(useAttentionStore.getState().soundPrefs.volume).toBeCloseTo(0.4, 2)

    fireEvent.click(screen.getByTestId('attention-sound-toggle'))
    expect(useAttentionStore.getState().soundPrefs.enabled).toBe(false)
    expect(screen.queryByTestId('attention-sound-volume')).not.toBeInTheDocument()
  })

  it('resolves worktree names instead of raw UUIDs in muted scope chips', () => {
    useProjectStore.setState({
      projects: [
        {
          id: 'proj-1',
          name: 'Alpha',
          color: 'blue',
          worktrees: [
            {
              id: 'wt-uuid-1234',
              name: 'feat-auth',
              branch: 'feat/auth',
              path: '/repo/alpha-wt'
            }
          ]
        }
      ],
      activeProjectId: 'proj-1'
    })
    useAttentionStore.getState().toggleMuteScope('wt-uuid-1234')

    render(<AttentionInboxPopover open={true} onOpenChange={vi.fn()} />)

    const chip = screen.getByTestId('attention-unmute-chip-wt-uuid-1234')
    expect(chip).toHaveTextContent('feat-auth')
    expect(chip).not.toHaveTextContent('wt-uuid-1234')
  })
})
