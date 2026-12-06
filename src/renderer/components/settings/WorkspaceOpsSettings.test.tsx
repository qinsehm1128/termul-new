import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectStore } from '@/stores/project-store'
import { WorkspaceOpsSettings } from './WorkspaceOpsSettings'

const mocks = vi.hoisted(() => ({
  scanUsage: vi.fn(),
  listAgentAccounts: vi.fn(),
  addAgentAccount: vi.fn(),
  removeAgentAccount: vi.fn(),
  setActiveAgentAccount: vi.fn(),
  rotateAgentAccount: vi.fn(),
  runDoctor: vi.fn(),
  scanWorktreeCleanup: vi.fn(),
  executeWorktreeCleanup: vi.fn(),
  getGithubAvailability: vi.fn(),
  getBranchPrStatus: vi.fn(),
  togglePrAutoMerge: vi.fn(),
  openSystem: vi.fn(),
  confirm: vi.fn()
}))

vi.mock('@/lib/worktree-ops-api', () => ({
  worktreeOpsApi: {
    scanUsage: (...args: unknown[]) => mocks.scanUsage(...args),
    listAgentAccounts: (...args: unknown[]) => mocks.listAgentAccounts(...args),
    addAgentAccount: (...args: unknown[]) => mocks.addAgentAccount(...args),
    removeAgentAccount: (...args: unknown[]) => mocks.removeAgentAccount(...args),
    setActiveAgentAccount: (...args: unknown[]) => mocks.setActiveAgentAccount(...args),
    rotateAgentAccount: (...args: unknown[]) => mocks.rotateAgentAccount(...args),
    runDoctor: (...args: unknown[]) => mocks.runDoctor(...args),
    scanWorktreeCleanup: (...args: unknown[]) => mocks.scanWorktreeCleanup(...args),
    executeWorktreeCleanup: (...args: unknown[]) => mocks.executeWorktreeCleanup(...args),
    getGithubAvailability: (...args: unknown[]) => mocks.getGithubAvailability(...args),
    getBranchPrStatus: (...args: unknown[]) => mocks.getBranchPrStatus(...args),
    togglePrAutoMerge: (...args: unknown[]) => mocks.togglePrAutoMerge(...args)
  }
}))

vi.mock('@/lib/api', () => ({
  openerApi: {
    openUrlWithSystemBrowser: (...args: unknown[]) => mocks.openSystem(...args)
  }
}))

vi.mock('@/lib/in-app-confirm', () => ({
  requestConfirm: (...args: unknown[]) => mocks.confirm(...args)
}))

describe('WorkspaceOpsSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProjectStore.setState({
      activeProjectId: 'proj-1',
      projects: [
        {
          id: 'proj-1',
          name: 'Termul',
          path: '/repo/termul',
          gitBranch: 'feat/wave-3b',
          color: 'purple'
        } as never
      ]
    })

    const futureEpochSec = Math.floor(Date.now() / 1000) + 600
    mocks.listAgentAccounts.mockResolvedValue({
      success: true,
      data: {
        accounts: [
          {
            id: 'acc-1',
            provider: 'claude',
            name: 'Personal',
            configDir: '/Users/me/.claude',
            authMode: 'oauth',
            createdAt: '2026-01-01T00:00:00Z'
          },
          {
            id: 'acc-2',
            provider: 'claude',
            name: 'Work',
            configDir: '/Users/me/.claude-work',
            authMode: 'api-key',
            rateLimitedUntil: futureEpochSec,
            createdAt: '2026-01-02T00:00:00Z'
          }
        ],
        activeByProvider: { claude: 'acc-1' }
      }
    })
    mocks.scanUsage.mockResolvedValue({
      success: true,
      data: {
        totals: {
          inputTokens: 120_000,
          outputTokens: 30_000,
          cacheReadTokens: 50_000,
          cacheWriteTokens: 0,
          totalTokens: 200_000,
          estimatedCostUsd: 4.25,
          messageCount: 42
        },
        byProvider: {
          claude: {
            inputTokens: 120_000,
            outputTokens: 30_000,
            cacheReadTokens: 50_000,
            cacheWriteTokens: 0,
            totalTokens: 200_000,
            estimatedCostUsd: 4.25,
            messageCount: 42
          }
        },
        daily: [
          {
            date: '2026-12-06',
            provider: 'claude',
            usage: {
              inputTokens: 120_000,
              outputTokens: 30_000,
              cacheReadTokens: 50_000,
              cacheWriteTokens: 0,
              totalTokens: 200_000,
              estimatedCostUsd: 4.25,
              messageCount: 42
            }
          }
        ],
        byProject: [
          {
            projectPath: '/repo/termul',
            provider: 'claude',
            usage: {
              inputTokens: 120_000,
              outputTokens: 30_000,
              cacheReadTokens: 50_000,
              cacheWriteTokens: 0,
              totalTokens: 200_000,
              estimatedCostUsd: 4.25,
              messageCount: 42
            }
          }
        ],
        filesScanned: 5,
        filesSkippedUnchanged: 2,
        bytesRead: 4096,
        scannedAt: '2026-12-06T22:00:00Z'
      }
    })
    mocks.setActiveAgentAccount.mockResolvedValue({
      success: true,
      data: {
        accounts: [],
        activeByProvider: { claude: 'acc-2' }
      }
    })
    mocks.rotateAgentAccount.mockResolvedValue({
      success: true,
      data: { id: 'acc-2', provider: 'claude', name: 'Work' }
    })
    mocks.addAgentAccount.mockResolvedValue({
      success: true,
      data: {
        id: 'acc-3',
        provider: 'codex',
        name: 'Codex Team',
        configDir: '/Users/me/.codex',
        authMode: 'oauth',
        createdAt: '2026-12-06T00:00:00Z'
      }
    })
    mocks.removeAgentAccount.mockResolvedValue({ success: true, data: true })
    mocks.runDoctor.mockResolvedValue({
      success: true,
      data: {
        checks: [
          {
            id: 'git',
            category: 'vcs',
            label: 'Git CLI',
            status: 'pass',
            detail: 'git 2.47.0'
          },
          {
            id: 'gh',
            category: 'github',
            label: 'GitHub CLI',
            status: 'warn',
            detail: 'Not logged in',
            remediation: 'Run gh auth login'
          }
        ],
        summary: {
          total: 2,
          passed: 1,
          warnings: 1,
          failed: 0,
          skipped: 0,
          healthy: false
        },
        generatedAt: '2026-12-06T22:00:00Z'
      }
    })
    mocks.scanWorktreeCleanup.mockResolvedValue({
      success: true,
      data: {
        baseBranch: 'main',
        staleDays: 14,
        totalWorktrees: 2,
        candidates: [
          {
            name: 'old-feature',
            path: '/repo/termul-old',
            branch: 'feat/old',
            headCommit: 'abc123',
            isMerged: true,
            isClean: true,
            dirtyChanges: 0,
            idleDays: 21,
            reason: 'merged-and-stale',
            safeToRemove: true
          }
        ]
      }
    })
    mocks.executeWorktreeCleanup.mockResolvedValue({
      success: true,
      data: [
        {
          worktreePath: '/repo/termul-old',
          branch: 'feat/old',
          removed: true,
          branchDeleted: false
        }
      ]
    })
    mocks.getGithubAvailability.mockResolvedValue({
      success: true,
      data: { installed: true, authenticated: true, version: 'gh 2.60.0' }
    })
    mocks.getBranchPrStatus.mockResolvedValue({
      success: true,
      data: {
        available: true,
        data: {
          number: 42,
          title: 'Wave 3B Settings & Layout',
          url: 'https://github.com/org/termul/pull/42',
          state: 'OPEN',
          isDraft: false,
          headBranch: 'feat/wave-3b',
          baseBranch: 'main',
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          autoMergeEnabled: false,
          ci: { total: 4, passed: 4, failed: 0, pending: 0, conclusion: 'success' }
        }
      }
    })
    mocks.togglePrAutoMerge.mockResolvedValue({
      success: true,
      data: {
        available: true,
        data: {
          enabled: true,
          usedMergeQueueFallback: false,
          message: 'Auto-merge enabled'
        }
      }
    })
  })

  afterEach(() => {
    cleanup()
    useProjectStore.setState({ activeProjectId: null, projects: [] })
  })

  it('scans usage and displays token totals, USD estimate, daily and project breakdown', async () => {
    render(<WorkspaceOpsSettings />)

    fireEvent.click(screen.getByRole('button', { name: 'Scan Usage' }))
    await waitFor(() => expect(mocks.scanUsage).toHaveBeenCalledTimes(1))

    expect(await screen.findByText('200.0k tok')).toBeInTheDocument()
    expect(screen.getAllByText('$4.25').length).toBeGreaterThan(0)
    expect(screen.getByText(/2026-12-06/)).toBeInTheDocument()
  })

  it('lists multi-account profiles with active & cooldown badges and supports add/activate/rotate', async () => {
    render(<WorkspaceOpsSettings />)

    expect(await screen.findByText('Personal')).toBeInTheDocument()
    expect(screen.getByText('Active')).toBeInTheDocument()
    expect(screen.getByText(/cooldown/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Rotate Claude' }))
    await waitFor(() => expect(mocks.rotateAgentAccount).toHaveBeenCalledWith('claude'))

    fireEvent.click(screen.getByRole('button', { name: 'Add Account' }))
    fireEvent.change(screen.getByLabelText('Account profile name'), {
      target: { value: 'Codex Team' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save Account' }))
    await waitFor(() => expect(mocks.addAgentAccount).toHaveBeenCalled())
  })

  it('runs Environment Doctor and shows remediation hints', async () => {
    render(<WorkspaceOpsSettings />)

    fireEvent.click(screen.getByRole('button', { name: 'Run Doctor' }))
    await waitFor(() =>
      expect(mocks.runDoctor).toHaveBeenCalledWith({ projectPath: '/repo/termul' })
    )

    expect(await screen.findByText('Git CLI')).toBeInTheDocument()
    expect(screen.getByText('Run gh auth login')).toBeInTheDocument()
  })

  it('requires explicit confirmation before executing worktree cleanup', async () => {
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    render(<WorkspaceOpsSettings />)

    fireEvent.click(screen.getByRole('button', { name: 'Scan Worktrees' }))
    expect(await screen.findByText('old-feature')).toBeInTheDocument()

    const cleanBtn = screen.getByRole('button', { name: 'Clean Selected (1)' })
    fireEvent.click(cleanBtn)
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    expect(mocks.executeWorktreeCleanup).not.toHaveBeenCalled()

    fireEvent.click(cleanBtn)
    await waitFor(() =>
      expect(mocks.executeWorktreeCleanup).toHaveBeenCalledWith(
        '/repo/termul',
        ['/repo/termul-old'],
        {
          deleteBranches: false
        }
      )
    )
  })

  it('shows GitHub PR & CI status and toggles Auto-Merge', async () => {
    render(<WorkspaceOpsSettings />)

    expect(await screen.findByText('#42 Wave 3B Settings & Layout')).toBeInTheDocument()
    expect(screen.getByText('Authenticated')).toBeInTheDocument()
    expect(screen.getByText('success')).toBeInTheDocument()

    const autoMergeSwitch = screen.getByRole('switch', { name: 'Auto-Merge' })
    expect(autoMergeSwitch).not.toBeChecked()

    fireEvent.click(autoMergeSwitch)
    await waitFor(() =>
      expect(mocks.togglePrAutoMerge).toHaveBeenCalledWith({
        projectPath: '/repo/termul',
        prNumber: 42,
        enable: true
      })
    )
    expect(await screen.findByText('Auto-merge enabled')).toBeInTheDocument()
  })
})
