import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { launchAgentInPane } from '@/lib/agent-launch'
import { worktreeApi } from '@/lib/api'
import { activateAndOpenTerminal } from '@/lib/terminal-spawn'
import { worktreeOpsApi } from '@/lib/worktree-ops-api'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { useWorktreePromptQueueStore } from '@/stores/worktree-prompt-queue-store'
import { NewWorktreeModal } from './NewWorktreeModal'

vi.mock('@/lib/api', () => ({
  worktreeApi: {
    branches: vi.fn(async () => ({ success: true, data: [] })),
    create: vi.fn(),
    createSymlinks: vi.fn(async () => ({ success: true, data: [] }))
  }
}))

vi.mock('@/lib/worktree-ops-api', () => ({
  worktreeOpsApi: {
    loadWorktreeConfig: vi.fn(async () => ({
      success: true,
      data: { loaded: null, trust: null }
    })),
    approveWorktreeConfigTrust: vi.fn(async () => ({
      success: true,
      data: {
        repoPath: '/work/repo',
        approvedSha256: 'abc123def456',
        previousContentHashes: [],
        updatedAt: '2026-12-06T00:00:00Z'
      }
    })),
    parseWorkItemUrl: vi.fn(),
    fetchWorkItemMetadata: vi.fn()
  }
}))

vi.mock('@/lib/terminal-spawn', () => ({
  activateAndOpenTerminal: vi.fn(async () => ({ status: 'opened', terminalId: 'term-1' }))
}))

vi.mock('@/lib/agent-launch', () => ({
  launchAgentInPane: vi.fn(async () => ({ success: true, terminalId: 'term-agent' }))
}))

vi.mock('@/hooks/use-toast', () => ({
  toast: vi.fn()
}))

describe('NewWorktreeModal', () => {
  beforeEach(() => {
    localStorage.clear()
    useWorktreePromptQueueStore.getState().reset()
    useWorkspaceStore.getState().resetLayout()
    useProjectStore.setState({
      projects: [
        {
          id: 'proj-1',
          name: 'Termul',
          color: 'blue',
          path: '/work/repo',
          isGitRepo: true,
          worktrees: []
        }
      ],
      activeProjectId: 'proj-1',
      isWorktreeOperationLocked: false
    })
    vi.mocked(worktreeApi.branches).mockResolvedValue({ success: true, data: [] })
    vi.mocked(worktreeApi.create).mockReset()
    vi.mocked(worktreeOpsApi.loadWorktreeConfig).mockResolvedValue({
      success: true,
      data: { loaded: null, trust: null }
    })
    vi.mocked(worktreeOpsApi.parseWorkItemUrl).mockReset()
    vi.mocked(worktreeOpsApi.fetchWorkItemMetadata).mockReset()
    vi.mocked(activateAndOpenTerminal).mockClear()
    vi.mocked(launchAgentInPane).mockClear()
  })

  it('auto-fills branch and worktree name when an Issue/PR URL is pasted', async () => {
    vi.mocked(worktreeOpsApi.parseWorkItemUrl).mockResolvedValueOnce({
      success: true,
      data: {
        provider: 'github',
        kind: 'pull-request',
        id: '128',
        repo: 'acme/termul',
        suggestedBranch: 'pr-128',
        suggestedWorktree: 'pr-128',
        url: 'https://github.com/acme/termul/pull/128'
      }
    })
    vi.mocked(worktreeOpsApi.fetchWorkItemMetadata).mockResolvedValueOnce({
      success: true,
      data: {
        available: true,
        data: {
          provider: 'github',
          kind: 'pull-request',
          id: '128',
          title: 'Fix auth token refresh',
          state: 'OPEN',
          url: 'https://github.com/acme/termul/pull/128',
          branch: 'fix/auth-token-refresh',
          suggestedBranch: 'fix/auth-token-refresh',
          suggestedWorktree: 'fix-auth-token-refresh',
          labels: [],
          isDraft: false
        }
      }
    })

    render(<NewWorktreeModal isOpen onClose={vi.fn()} projectId="proj-1" />)

    const nameInput = screen.getByLabelText('Name')
    fireEvent.change(nameInput, {
      target: { value: 'https://github.com/acme/termul/pull/128' }
    })

    await waitFor(() => {
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe(
        'fix-auth-token-refresh'
      )
    })
    expect(screen.getByTestId('work-item-hint')).toHaveTextContent('Fix auth token refresh')
  })

  it('shows .se-manager.yaml trust banner and approves trust with one click', async () => {
    vi.mocked(worktreeOpsApi.loadWorktreeConfig).mockResolvedValueOnce({
      success: true,
      data: {
        loaded: {
          sourceFile: '.se-manager.yaml',
          sourcePath: '/work/repo/.se-manager.yaml',
          sha256: 'abc123def4567890',
          hasExecutableScripts: true,
          config: {
            scripts: { setup: 'bun install' },
            worktree: { sharedDirectories: [], include: [] },
            defaultTabs: [],
            commands: [],
            setupAgentStartupPolicy: 'wait-for-setup'
          }
        },
        trust: {
          status: 'untrusted',
          sha256: 'abc123def4567890',
          previouslyTrusted: false,
          sourceFile: '.se-manager.yaml'
        }
      }
    })

    render(<NewWorktreeModal isOpen onClose={vi.fn()} projectId="proj-1" />)

    const banner = await screen.findByTestId('worktree-config-trust-banner')
    expect(banner).toHaveTextContent('Untrusted .se-manager.yaml')
    expect(banner).toHaveTextContent('abc123def456')
    expect(banner).toHaveTextContent('bun install')

    fireEvent.click(screen.getByText('Approve Trust'))

    await waitFor(() => {
      expect(worktreeOpsApi.approveWorktreeConfigTrust).toHaveBeenCalledWith(
        '/work/repo',
        'abc123def4567890'
      )
      expect(screen.getByTestId('worktree-config-trusted-badge')).toBeInTheDocument()
    })
  })

  it('queues startup prompt under pending key and rebinds to created worktree path', async () => {
    const onClose = vi.fn()
    vi.mocked(worktreeApi.create).mockResolvedValueOnce({
      success: true,
      data: {
        name: 'fix-login',
        branch: 'fix-login',
        path: '/work/repo/.se/worktrees/fix-login'
      }
    })

    render(<NewWorktreeModal isOpen onClose={onClose} projectId="proj-1" />)

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'fix-login' } })
    fireEvent.change(screen.getByLabelText('Startup prompt'), {
      target: { value: 'Investigate OAuth race condition' }
    })
    fireEvent.click(screen.getByText('Create & open'))

    await waitFor(() => expect(onClose).toHaveBeenCalled())

    const queued =
      useWorktreePromptQueueStore.getState().queues['/work/repo/.se/worktrees/fix-login']
    expect(queued).toHaveLength(1)
    expect(queued?.[0]?.text).toBe('Investigate OAuth race condition')
  })

  it('hands queued startup prompt back to draft when worktree creation fails', async () => {
    vi.mocked(worktreeApi.create).mockResolvedValueOnce({
      success: false,
      error: 'branch already exists'
    })

    render(<NewWorktreeModal isOpen onClose={vi.fn()} projectId="proj-1" />)

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'dup-branch' } })
    fireEvent.change(screen.getByLabelText('Startup prompt'), {
      target: { value: 'Keep my prompt safe' }
    })
    fireEvent.click(screen.getByText('Create & open'))

    await waitFor(() => expect(screen.getByText('branch already exists')).toBeInTheDocument())

    const drafts = Object.values(useWorktreePromptQueueStore.getState().drafts)
    expect(drafts.some((draft) => draft.text === 'Keep my prompt safe')).toBe(true)
  })

  it('fans out to N parallel isolated worktrees when multiple agents are selected', async () => {
    const onClose = vi.fn()
    vi.mocked(worktreeApi.create).mockImplementation(async (args) => ({
      success: true,
      data: {
        name: args.name,
        branch: args.branch,
        path: `/work/repo/.se/worktrees/${args.name}`
      }
    }))

    render(<NewWorktreeModal isOpen onClose={onClose} projectId="proj-1" />)

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'perf-opt' } })
    fireEvent.change(screen.getByLabelText('Startup prompt'), {
      target: { value: 'Optimize parser throughput' }
    })

    // Expand fan-out picker and select 2 built-in agents
    fireEvent.click(screen.getByText('Launch agents (fan-out)'))
    fireEvent.click(screen.getByText('Claude Code'))
    fireEvent.click(screen.getByText('Codex'))

    expect(screen.getByTestId('fanout-preview')).toHaveTextContent('perf-opt-claude-code')
    expect(screen.getByTestId('fanout-preview')).toHaveTextContent('perf-opt-codex')

    fireEvent.click(screen.getByText('Create & launch 2 agents'))

    await waitFor(() => expect(onClose).toHaveBeenCalled())

    expect(worktreeApi.create).toHaveBeenCalledTimes(2)
    expect(launchAgentInPane).toHaveBeenCalledTimes(2)
    expect(launchAgentInPane).toHaveBeenCalledWith(
      expect.any(String),
      'proj-1',
      '/work/repo/.se/worktrees/perf-opt-claude-code',
      expect.objectContaining({ id: 'claude-code' }),
      'Optimize parser throughput',
      expect.any(Object)
    )
    expect(launchAgentInPane).toHaveBeenCalledWith(
      expect.any(String),
      'proj-1',
      '/work/repo/.se/worktrees/perf-opt-codex',
      expect.objectContaining({ id: 'codex' }),
      'Optimize parser throughput',
      expect.any(Object)
    )
  })
})
