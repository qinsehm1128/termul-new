import type { HookStateDto } from '@shared/types/agent-hooks.types'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAgentHookStateStore } from '@/stores/agent-hook-state-store'
import { useAttentionStore } from '@/stores/attention-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { AgentStatusDrawer } from './AgentStatusDrawer'

function makeHook(
  overrides: Partial<HookStateDto> & { state: HookStateDto['state'] }
): HookStateDto {
  return {
    instance_id: 'inst-1',
    terminal_id: 't-work',
    generation: 1,
    adapter_install_id: 'claude-code',
    agent_session_id: 'sess-1',
    project_id: 'proj-1',
    restore_state: 'confirmed',
    revision: 1,
    identity: {
      adapter_id: 'claude-code',
      agent_session_id: 'sess-1',
      transcript_path: null,
      cwd: '/repo',
      source: 'hook',
      descriptor_id: null,
      resume_argv: null
    },
    ...overrides
  }
}

describe('AgentStatusDrawer', () => {
  beforeEach(() => {
    useAttentionStore.getState().reset()
    useAgentHookStateStore.getState().reset()
    useProjectStore.setState({
      projects: [
        { id: 'proj-1', name: 'Core API', color: 'blue', gitBranch: 'main' },
        { id: 'proj-2', name: 'Web App', color: 'green', gitBranch: 'feat/ui' }
      ],
      activeProjectId: 'proj-1'
    })
    useTerminalStore.setState({
      terminals: [
        { id: 't-need', name: 'Deploy Agent', projectId: 'proj-1', shell: 'zsh' },
        { id: 't-work', name: 'Refactor Agent', projectId: 'proj-2', shell: 'zsh' },
        { id: 't-done', name: 'Docs Agent', projectId: 'proj-1', shell: 'zsh' }
      ],
      activeTerminalId: 't-need'
    })
  })

  afterEach(() => {
    useAttentionStore.getState().reset()
    useAgentHookStateStore.getState().reset()
  })

  it('renders Needs You, Working, and Done columns with neutral column surfaces and card accents', () => {
    useAttentionStore.getState().upsertItem({
      id: 'approval:t-need',
      kind: 'approval',
      projectId: 'proj-1',
      terminalId: 't-need',
      title: 'Deploy Agent',
      toolName: 'Bash'
    })
    useAttentionStore.getState().upsertItem({
      id: 'done:t-done',
      kind: 'done',
      projectId: 'proj-1',
      terminalId: 't-done',
      title: 'Docs Agent'
    })
    useAgentHookStateStore.getState().applySync({
      kind: 'snapshot',
      instance_id: 'inst-1',
      current_revision: 1,
      states: [
        makeHook({ terminal_id: 't-work', project_id: 'proj-2', state: 'busy', revision: 1 })
      ],
      tombstones: []
    })

    const onJump = vi.fn()
    const onOpenChange = vi.fn()
    render(<AgentStatusDrawer open={true} onOpenChange={onOpenChange} onJump={onJump} />)

    const needsCol = screen.getByTestId('agent-status-column-needs_you')
    const workingCol = screen.getByTestId('agent-status-column-working')
    const doneCol = screen.getByTestId('agent-status-column-done')

    // Neutral column surfaces
    expect(needsCol).toHaveClass('bg-muted/20')
    expect(workingCol).toHaveClass('bg-muted/20')
    expect(doneCol).toHaveClass('bg-muted/20')

    // Cards placed in the right columns with card-only left status accent
    const needCard = within(needsCol).getByText('Deploy Agent').closest('button')!
    const workCard = within(workingCol).getByText('Refactor Agent').closest('button')!
    const doneCard = within(doneCol).getByText('Docs Agent').closest('button')!
    expect(needCard).toHaveClass('border-l-warning')
    expect(workCard).toHaveClass('border-l-primary')
    expect(doneCard).toHaveClass('border-l-connection')

    // Search filters across project/title
    fireEvent.change(screen.getByTestId('agent-status-search'), { target: { value: 'Web App' } })
    expect(within(workingCol).getByText('Refactor Agent')).toBeInTheDocument()
    expect(within(needsCol).queryByText('Deploy Agent')).not.toBeInTheDocument()

    // Click card jumps and closes drawer
    fireEvent.click(workCard)
    expect(onJump).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-2',
        terminalId: 't-work'
      })
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
