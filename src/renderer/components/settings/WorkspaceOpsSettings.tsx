import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  GitPullRequest,
  Plus,
  RefreshCw,
  RotateCw,
  Stethoscope,
  Trash2,
  XCircle
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { SettingsGroup, SettingsRow } from '@/components/settings/SettingsGroup'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useDeferredBusy } from '@/hooks/use-deferred-busy'
import { openerApi } from '@/lib/api'
import { requestConfirm } from '@/lib/in-app-confirm'
import { cn } from '@/lib/utils'
import {
  type AccountAuthMode,
  type AccountListSnapshot,
  type AgentAccountProfile,
  type AgentProvider,
  type BranchPrStatus,
  type CleanupExecutionResult,
  type CleanupScanReport,
  type DoctorReport,
  type DoctorStatus,
  type GhAvailability,
  type UsageScanReport,
  worktreeOpsApi
} from '@/lib/worktree-ops-api'
import { useProjectStore } from '@/stores/project-store'

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return String(count)
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount)) return '$0.00'
  return `$${amount.toFixed(2)}`
}

function cooldownRemainingText(rateLimitedUntil: number | undefined): string | null {
  if (!rateLimitedUntil) return null
  const untilMs = rateLimitedUntil < 1_000_000_000_000 ? rateLimitedUntil * 1000 : rateLimitedUntil
  const diffSec = Math.ceil((untilMs - Date.now()) / 1000)
  if (diffSec <= 0) return null
  if (diffSec < 60) return `${diffSec}s cooldown`
  return `${Math.ceil(diffSec / 60)}m cooldown`
}

function DoctorStatusIcon({ status }: { status: DoctorStatus }): React.JSX.Element {
  if (status === 'pass') {
    return <CheckCircle2 className="size-3.5 shrink-0 text-connection" aria-hidden="true" />
  }
  if (status === 'warn') {
    return <AlertCircle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
  }
  if (status === 'fail') {
    return <XCircle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
  }
  return <span className="size-2 shrink-0 rounded-full bg-muted-foreground/40" aria-hidden="true" />
}

function shortProjectLabel(projectPath: string): string {
  const trimmed = projectPath.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/**
 * Workspace Operations settings (P1-6 + P1-9 + P2-4 + P2-3):
 * 1. Usage & Multi-Account Profiles (Claude / Codex token & USD scan, rotation)
 * 2. Environment Doctor & Worktree Cleanup (explicit confirmation before removal)
 * 3. GitHub CLI Bridge (availability, branch PR & CI rollup, Auto-Merge toggle)
 */
export function WorkspaceOpsSettings(): React.JSX.Element {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const projects = useProjectStore((state) => state.projects)

  const selectableProjects = useMemo(
    () => projects.filter((project) => !project.isArchived && Boolean(project.path)),
    [projects]
  )

  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    () => activeProjectId ?? selectableProjects[0]?.id ?? ''
  )

  const selectedProject = useMemo(() => {
    const direct = selectableProjects.find((p) => p.id === selectedProjectId)
    if (direct) return direct
    const active = selectableProjects.find((p) => p.id === activeProjectId)
    return active ?? selectableProjects[0]
  }, [selectableProjects, selectedProjectId, activeProjectId])

  // ── 1. Usage & Accounts ────────────────────────────────────────────────
  const [usageReport, setUsageReport] = useState<UsageScanReport | null>(null)
  const [usageBusy, setUsageBusy] = useState(false)
  const [usageError, setUsageError] = useState<string | null>(null)
  const showUsageBusy = useDeferredBusy(usageBusy, 200)

  const [accountsSnapshot, setAccountsSnapshot] = useState<AccountListSnapshot>({
    accounts: [],
    activeByProvider: {}
  })
  const [accountsBusy, setAccountsBusy] = useState(false)
  const [accountsError, setAccountsError] = useState<string | null>(null)
  const [showAddAccountForm, setShowAddAccountForm] = useState(false)
  const [newAccProvider, setNewAccProvider] = useState<AgentProvider>('claude')
  const [newAccName, setNewAccName] = useState('')
  const [newAccAuthMode, setNewAccAuthMode] = useState<AccountAuthMode>('oauth')
  const [newAccConfigDir, setNewAccConfigDir] = useState('')

  // ── 2. Doctor & Worktree Cleanup ───────────────────────────────────────
  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null)
  const [doctorBusy, setDoctorBusy] = useState(false)
  const [doctorError, setDoctorError] = useState<string | null>(null)
  const showDoctorBusy = useDeferredBusy(doctorBusy, 200)

  const [cleanupReport, setCleanupReport] = useState<CleanupScanReport | null>(null)
  const [cleanupBusy, setCleanupBusy] = useState(false)
  const [cleanupExecuting, setCleanupExecuting] = useState(false)
  const [cleanupError, setCleanupError] = useState<string | null>(null)
  const [selectedWorktrees, setSelectedWorktrees] = useState<string[]>([])
  const [deleteBranches, setDeleteBranches] = useState(false)
  const [cleanupResults, setCleanupResults] = useState<CleanupExecutionResult[] | null>(null)
  const showCleanupBusy = useDeferredBusy(cleanupBusy, 200)

  // ── 3. GitHub CLI Bridge ───────────────────────────────────────────────
  const [ghAvailability, setGhAvailability] = useState<GhAvailability | null>(null)
  const [prStatus, setPrStatus] = useState<BranchPrStatus | null>(null)
  const [ghBusy, setGhBusy] = useState(false)
  const [ghError, setGhError] = useState<string | null>(null)
  const [autoMergeBusy, setAutoMergeBusy] = useState(false)
  const [autoMergeNotice, setAutoMergeNotice] = useState<string | null>(null)
  const showGhBusy = useDeferredBusy(ghBusy, 200)

  const handleScanUsage = useCallback(async () => {
    setUsageBusy(true)
    setUsageError(null)
    try {
      const result = await worktreeOpsApi.scanUsage()
      if (!result.success) {
        setUsageError(result.error || 'Failed to scan token usage')
        return
      }
      if (!result.data) return
      setUsageReport(result.data)
    } finally {
      setUsageBusy(false)
    }
  }, [])

  const loadAccounts = useCallback(async () => {
    setAccountsBusy(true)
    setAccountsError(null)
    try {
      const result = await worktreeOpsApi.listAgentAccounts()
      if (!result.success) {
        setAccountsError(result.error || 'Failed to load agent accounts')
        return
      }
      if (!result.data || !Array.isArray(result.data.accounts)) return
      setAccountsSnapshot(result.data)
    } finally {
      setAccountsBusy(false)
    }
  }, [])

  const refreshGithub = useCallback(async () => {
    setGhBusy(true)
    setGhError(null)
    setAutoMergeNotice(null)
    try {
      const availResult = await worktreeOpsApi.getGithubAvailability()
      if (!availResult.success) {
        setGhError(availResult.error || 'Failed to check GitHub CLI availability')
        return
      }
      if (!availResult.data || typeof availResult.data.installed !== 'boolean') {
        setGhAvailability(null)
        setPrStatus(null)
        return
      }
      setGhAvailability(availResult.data)

      if (!availResult.data.installed || !availResult.data.authenticated) {
        setPrStatus(null)
        return
      }

      if (!selectedProject?.path) {
        setPrStatus(null)
        return
      }

      const prResult = await worktreeOpsApi.getBranchPrStatus(
        selectedProject.path,
        selectedProject.gitBranch
      )
      if (!prResult.success) {
        setGhError(prResult.error ?? 'Failed to fetch PR status')
        setPrStatus(null)
        return
      }
      if (prResult.data?.error && !prResult.data.data) {
        setGhError(prResult.data.error)
      }
      setPrStatus(prResult.data?.data ?? null)
    } finally {
      setGhBusy(false)
    }
  }, [selectedProject?.path, selectedProject?.gitBranch])

  useEffect(() => {
    void loadAccounts()
    void refreshGithub()
  }, [loadAccounts, refreshGithub])

  const handleAddAccount = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (!newAccName.trim()) return
    setAccountsBusy(true)
    setAccountsError(null)
    try {
      const result = await worktreeOpsApi.addAgentAccount({
        provider: newAccProvider,
        name: newAccName.trim(),
        authMode: newAccAuthMode,
        configDir: newAccConfigDir.trim() || undefined
      })
      if (!result.success) {
        setAccountsError(result.error ?? 'Failed to add account')
        return
      }
      setNewAccName('')
      setNewAccConfigDir('')
      setShowAddAccountForm(false)
      await loadAccounts()
    } finally {
      setAccountsBusy(false)
    }
  }

  const handleSetActiveAccount = async (account: AgentAccountProfile): Promise<void> => {
    setAccountsBusy(true)
    setAccountsError(null)
    try {
      const result = await worktreeOpsApi.setActiveAgentAccount(account.provider, account.id)
      if (!result.success) {
        setAccountsError(result.error || 'Failed to activate account')
        return
      }
      if (!result.data || !Array.isArray(result.data.accounts)) return
      setAccountsSnapshot(result.data)
    } finally {
      setAccountsBusy(false)
    }
  }

  const handleRemoveAccount = async (account: AgentAccountProfile): Promise<void> => {
    const confirmed = await requestConfirm({
      title: `Remove ${account.name}?`,
      message: `Removes the ${account.provider} profile "${account.name}" from Se. Local credentials in ${account.configDir} are untouched.`,
      confirmLabel: 'Remove',
      cancelLabel: 'Cancel',
      variant: 'danger'
    })
    if (!confirmed) return

    setAccountsBusy(true)
    setAccountsError(null)
    try {
      const result = await worktreeOpsApi.removeAgentAccount(account.id)
      if (!result.success) {
        setAccountsError(result.error ?? 'Failed to remove account')
        return
      }
      await loadAccounts()
    } finally {
      setAccountsBusy(false)
    }
  }

  const handleRotateAccount = async (provider: AgentProvider): Promise<void> => {
    setAccountsBusy(true)
    setAccountsError(null)
    try {
      const result = await worktreeOpsApi.rotateAgentAccount(provider)
      if (!result.success) {
        setAccountsError(result.error ?? `Failed to rotate ${provider} account`)
        return
      }
      if (!result.data) {
        toast.info(`No alternative ${provider} account available to rotate to.`)
      } else {
        toast.success(`Switched active ${provider} account to ${result.data.name}`)
      }
      await loadAccounts()
    } finally {
      setAccountsBusy(false)
    }
  }

  const handleRunDoctor = async (): Promise<void> => {
    setDoctorBusy(true)
    setDoctorError(null)
    try {
      const result = await worktreeOpsApi.runDoctor({
        projectPath: selectedProject?.path
      })
      if (!result.success) {
        setDoctorError(result.error || 'Environment Doctor failed')
        return
      }
      if (!result.data || !Array.isArray(result.data.checks)) return
      setDoctorReport(result.data)
    } finally {
      setDoctorBusy(false)
    }
  }

  const handleScanCleanup = async (): Promise<void> => {
    if (!selectedProject?.path) {
      setCleanupError('Select a project first to scan worktrees.')
      return
    }
    setCleanupBusy(true)
    setCleanupError(null)
    setCleanupResults(null)
    try {
      const result = await worktreeOpsApi.scanWorktreeCleanup(selectedProject.path)
      if (!result.success) {
        setCleanupError(result.error || 'Failed to scan worktrees for cleanup')
        return
      }
      if (!result.data || !Array.isArray(result.data.candidates)) return
      setCleanupReport(result.data)
      setSelectedWorktrees(result.data.candidates.filter((c) => c.safeToRemove).map((c) => c.path))
    } finally {
      setCleanupBusy(false)
    }
  }

  const toggleWorktreeSelection = (path: string): void => {
    setSelectedWorktrees((prev) =>
      prev.includes(path) ? prev.filter((item) => item !== path) : [...prev, path]
    )
  }

  const handleExecuteCleanup = async (): Promise<void> => {
    if (!selectedProject?.path || selectedWorktrees.length === 0) return
    const confirmed = await requestConfirm({
      title: `Remove ${selectedWorktrees.length} worktree${selectedWorktrees.length === 1 ? '' : 's'}?`,
      message: deleteBranches
        ? 'Selected worktree directories and their merged local branches will be removed.'
        : 'Selected worktree directories will be removed. Local git branches will be kept.',
      confirmLabel: 'Remove worktrees',
      cancelLabel: 'Cancel',
      variant: 'danger'
    })
    if (!confirmed) return

    setCleanupExecuting(true)
    setCleanupError(null)
    try {
      const result = await worktreeOpsApi.executeWorktreeCleanup(
        selectedProject.path,
        selectedWorktrees,
        { deleteBranches }
      )
      if (!result.success) {
        setCleanupError(result.error || 'Worktree cleanup failed')
        return
      }
      if (!Array.isArray(result.data)) return
      setCleanupResults(result.data)
      const removedPaths = new Set(result.data.filter((r) => r.removed).map((r) => r.worktreePath))
      setSelectedWorktrees((prev) => prev.filter((p) => !removedPaths.has(p)))
      setCleanupReport((prev) =>
        prev
          ? {
              ...prev,
              candidates: prev.candidates.filter((c) => !removedPaths.has(c.path))
            }
          : prev
      )
    } finally {
      setCleanupExecuting(false)
    }
  }

  const handleToggleAutoMerge = async (enable: boolean): Promise<void> => {
    if (!selectedProject?.path || !prStatus) return
    setAutoMergeBusy(true)
    setGhError(null)
    setAutoMergeNotice(null)
    try {
      const result = await worktreeOpsApi.togglePrAutoMerge({
        projectPath: selectedProject.path,
        prNumber: prStatus.number,
        enable
      })
      if (!result.success) {
        setGhError(result.error || 'Failed to update auto-merge')
        return
      }
      if (!result.data?.data) {
        setGhError(result.data?.error ?? 'Failed to update auto-merge')
        return
      }
      const next = result.data.data
      setPrStatus((prev) => (prev ? { ...prev, autoMergeEnabled: next.enabled } : prev))
      setAutoMergeNotice(next.message)
    } finally {
      setAutoMergeBusy(false)
    }
  }

  const providerCounts = useMemo(() => {
    let claude = 0
    let codex = 0
    for (const acc of accountsSnapshot.accounts) {
      if (acc.provider === 'claude') claude += 1
      if (acc.provider === 'codex') codex += 1
    }
    return { claude, codex }
  }, [accountsSnapshot.accounts])

  return (
    <div className="space-y-6">
      {/* Project scope selector when multiple projects exist */}
      {selectableProjects.length > 0 ? (
        <SettingsGroup title="Target Project Scope">
          <SettingsRow label="Project" htmlFor="workspace-ops-project-select">
            <select
              id="workspace-ops-project-select"
              value={selectedProject?.id ?? ''}
              onChange={(event) => setSelectedProjectId(event.target.value)}
              className="h-8 rounded-md border border-input/80 bg-secondary/35 px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
            >
              {selectableProjects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                  {project.gitBranch ? ` (${project.gitBranch})` : ''}
                </option>
              ))}
            </select>
          </SettingsRow>
        </SettingsGroup>
      ) : null}

      {/* 1A. Usage Scanner (Claude / Codex) */}
      <SettingsGroup
        title="Usage — Claude & Codex"
        id="workspace-ops-usage"
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={usageBusy}
            onClick={() => void handleScanUsage()}
          >
            <RefreshCw
              className={cn('size-3.5', showUsageBusy && 'animate-spin')}
              aria-hidden="true"
            />
            {showUsageBusy ? 'Scanning…' : 'Scan Usage'}
          </Button>
        }
      >
        {usageError ? (
          <div role="alert" className="px-3.5 py-2.5 text-xs text-destructive">
            {usageError}
          </div>
        ) : null}

        {usageReport ? (
          <>
            <SettingsRow
              label="Total Token Usage"
              hint={`${usageReport.totals.messageCount} messages · ${usageReport.filesScanned} files scanned (${usageReport.filesSkippedUnchanged} cached)`}
            >
              <div className="flex items-center gap-2 font-mono text-xs">
                <span className="font-semibold text-foreground">
                  {formatTokenCount(usageReport.totals.totalTokens)} tok
                </span>
                <span className="rounded-full bg-primary/15 px-2 py-0.5 font-medium text-primary">
                  {formatUsd(usageReport.totals.estimatedCostUsd)}
                </span>
              </div>
            </SettingsRow>

            {Object.entries(usageReport.byProvider).map(([provider, stats]) => (
              <SettingsRow
                key={provider}
                label={provider.charAt(0).toUpperCase() + provider.slice(1)}
                hint={`In ${formatTokenCount(stats.inputTokens)} · Out ${formatTokenCount(stats.outputTokens)} · Cache ${formatTokenCount(stats.cacheReadTokens)}`}
              >
                <span className="font-mono text-xs text-foreground">
                  {formatUsd(stats.estimatedCostUsd)}
                </span>
              </SettingsRow>
            ))}

            {usageReport.daily.length > 0 ? (
              <div className="px-3.5 py-2.5 space-y-1.5">
                <div className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                  Daily Breakdown
                </div>
                <div className="space-y-1">
                  {usageReport.daily.slice(0, 7).map((bucket) => (
                    <div
                      key={`${bucket.date}:${bucket.provider}`}
                      className="flex items-center justify-between text-xs"
                    >
                      <span className="font-mono text-muted-foreground">
                        {bucket.date} · {bucket.provider}
                      </span>
                      <span className="font-mono text-foreground">
                        {formatTokenCount(bucket.usage.totalTokens)} (
                        {formatUsd(bucket.usage.estimatedCostUsd)})
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {usageReport.byProject.length > 0 ? (
              <div className="px-3.5 py-2.5 space-y-1.5">
                <div className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                  By Project
                </div>
                <div className="space-y-1">
                  {usageReport.byProject.slice(0, 5).map((bucket) => (
                    <div
                      key={`${bucket.projectPath}:${bucket.provider}`}
                      className="flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="truncate text-foreground" title={bucket.projectPath}>
                        {shortProjectLabel(bucket.projectPath)}{' '}
                        <span className="text-muted-foreground">({bucket.provider})</span>
                      </span>
                      <span className="shrink-0 font-mono text-foreground">
                        {formatUsd(bucket.usage.estimatedCostUsd)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <div className="px-3.5 py-3 text-xs text-muted-foreground">
            Run an incremental scan to summarize local Claude Code and Codex token usage & estimated
            USD cost.
          </div>
        )}
      </SettingsGroup>

      {/* 1B. Multi-Account Profiles */}
      <SettingsGroup
        title="Multi-Account Profiles"
        id="workspace-ops-accounts"
        action={
          <div className="flex items-center gap-1.5">
            {providerCounts.claude > 1 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={accountsBusy}
                onClick={() => void handleRotateAccount('claude')}
              >
                <RotateCw className="size-3" aria-hidden="true" />
                Rotate Claude
              </Button>
            ) : null}
            {providerCounts.codex > 1 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={accountsBusy}
                onClick={() => void handleRotateAccount('codex')}
              >
                <RotateCw className="size-3" aria-hidden="true" />
                Rotate Codex
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={accountsBusy}
              onClick={() => setShowAddAccountForm((prev) => !prev)}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Add Account
            </Button>
          </div>
        }
      >
        {accountsError ? (
          <div role="alert" className="px-3.5 py-2.5 text-xs text-destructive">
            {accountsError}
          </div>
        ) : null}

        {accountsSnapshot.accounts.length === 0 ? (
          <div className="px-3.5 py-3 text-xs text-muted-foreground">
            No agent account profiles configured yet.
          </div>
        ) : (
          accountsSnapshot.accounts.map((account) => {
            const isActive = accountsSnapshot.activeByProvider[account.provider] === account.id
            const cooldown = cooldownRemainingText(account.rateLimitedUntil)
            return (
              <SettingsRow
                key={account.id}
                label={
                  <span className="inline-flex items-center gap-1.5">
                    <span>{account.name}</span>
                    <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-3xs uppercase text-secondary-foreground">
                      {account.provider}
                    </span>
                    {isActive ? (
                      <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-3xs font-medium text-primary">
                        Active
                      </span>
                    ) : null}
                    {cooldown ? (
                      <span className="rounded-full bg-warning/15 px-1.5 py-0.5 font-mono text-3xs font-medium text-warning">
                        {cooldown}
                      </span>
                    ) : null}
                  </span>
                }
                hint={`${account.authMode} · ${account.configDir}`}
              >
                {!isActive ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={accountsBusy}
                    onClick={() => void handleSetActiveAccount(account)}
                  >
                    Set Active
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                  disabled={accountsBusy}
                  onClick={() => void handleRemoveAccount(account)}
                  aria-label={`Remove account ${account.name}`}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </Button>
              </SettingsRow>
            )
          })
        )}

        {showAddAccountForm ? (
          <form
            onSubmit={(event) => void handleAddAccount(event)}
            className="space-y-2 px-3.5 py-3"
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <select
                value={newAccProvider}
                onChange={(event) => setNewAccProvider(event.target.value as AgentProvider)}
                aria-label="Account provider"
                className="h-8 rounded-md border border-input/80 bg-secondary/35 px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="claude">Claude</option>
                <option value="codex">Codex</option>
              </select>
              <input
                type="text"
                value={newAccName}
                onChange={(event) => setNewAccName(event.target.value)}
                placeholder="Profile name (e.g. Work)"
                aria-label="Account profile name"
                className="h-8 rounded-md border border-input/80 bg-secondary/30 px-2.5 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
              />
              <select
                value={newAccAuthMode}
                onChange={(event) => setNewAccAuthMode(event.target.value as AccountAuthMode)}
                aria-label="Account auth mode"
                className="h-8 rounded-md border border-input/80 bg-secondary/35 px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="oauth">OAuth</option>
                <option value="api-key">API Key</option>
              </select>
              <input
                type="text"
                value={newAccConfigDir}
                onChange={(event) => setNewAccConfigDir(event.target.value)}
                placeholder="Config dir (optional)"
                aria-label="Account config directory"
                className="h-8 rounded-md border border-input/80 bg-secondary/30 px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
            <div className="flex justify-end gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowAddAccountForm(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="outline"
                size="sm"
                disabled={accountsBusy || !newAccName.trim()}
              >
                Save Account
              </Button>
            </div>
          </form>
        ) : null}
      </SettingsGroup>

      {/* 2A. Environment Doctor */}
      <SettingsGroup
        title="Environment Doctor"
        id="workspace-ops-doctor"
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={doctorBusy}
            onClick={() => void handleRunDoctor()}
          >
            <Stethoscope className="size-3.5" aria-hidden="true" />
            {showDoctorBusy ? 'Running…' : 'Run Doctor'}
          </Button>
        }
      >
        {doctorError ? (
          <div role="alert" className="px-3.5 py-2.5 text-xs text-destructive">
            {doctorError}
          </div>
        ) : null}

        {doctorReport ? (
          <>
            <SettingsRow
              label={doctorReport.summary.healthy ? 'Environment Healthy' : 'Issues Detected'}
              hint={`${doctorReport.summary.passed} pass · ${doctorReport.summary.warnings} warn · ${doctorReport.summary.failed} fail`}
            >
              <span
                className={cn(
                  'rounded-full border px-2 py-0.5 text-3xs font-medium',
                  doctorReport.summary.healthy
                    ? 'border-connection/40 bg-connection/10 text-connection'
                    : 'border-warning/40 bg-warning/10 text-warning'
                )}
              >
                {doctorReport.summary.healthy ? 'Pass' : 'Attention'}
              </span>
            </SettingsRow>
            {doctorReport.checks.map((check) => (
              <div key={check.id} className="space-y-1 px-3.5 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <DoctorStatusIcon status={check.status} />
                    <span className="truncate text-xs font-medium text-foreground">
                      {check.label}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-3xs uppercase text-muted-foreground">
                    {check.status}
                  </span>
                </div>
                <p className="pl-5 text-2xs text-muted-foreground">{check.detail}</p>
                {check.remediation ? (
                  <p className="pl-5 text-2xs text-warning">{check.remediation}</p>
                ) : null}
              </div>
            ))}
          </>
        ) : (
          <div className="px-3.5 py-3 text-xs text-muted-foreground">
            Run diagnostics for Git, shells, CLI agents, hooks, and local port tooling.
          </div>
        )}
      </SettingsGroup>

      {/* 2B. Worktree Cleanup */}
      <SettingsGroup
        title="Worktree Cleanup"
        id="workspace-ops-cleanup"
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={cleanupBusy || !selectedProject?.path}
            onClick={() => void handleScanCleanup()}
          >
            <RefreshCw
              className={cn('size-3.5', showCleanupBusy && 'animate-spin')}
              aria-hidden="true"
            />
            {showCleanupBusy ? 'Scanning…' : 'Scan Worktrees'}
          </Button>
        }
      >
        {cleanupError ? (
          <div role="alert" className="px-3.5 py-2.5 text-xs text-destructive">
            {cleanupError}
          </div>
        ) : null}

        {cleanupReport ? (
          cleanupReport.candidates.length === 0 ? (
            <div className="px-3.5 py-3 text-xs text-muted-foreground">
              No merged or stale worktrees found (base: {cleanupReport.baseBranch}, total:{' '}
              {cleanupReport.totalWorktrees}).
            </div>
          ) : (
            <>
              {cleanupReport.candidates.map((candidate) => {
                const checked = selectedWorktrees.includes(candidate.path)
                return (
                  <label
                    key={candidate.path}
                    className="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-xs hover:bg-secondary/20"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleWorktreeSelection(candidate.path)}
                        className="rounded border-border bg-background"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">
                            {candidate.name}
                          </span>
                          <span className="font-mono text-3xs text-muted-foreground">
                            {candidate.branch}
                          </span>
                        </div>
                        <div className="text-2xs text-muted-foreground">
                          {candidate.idleDays}d idle ·{' '}
                          {candidate.isClean
                            ? 'clean'
                            : `${candidate.dirtyChanges} uncommitted change(s)`}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {candidate.reason ? (
                        <span className="rounded-full bg-secondary px-2 py-0.5 text-3xs font-medium text-secondary-foreground">
                          {candidate.reason}
                        </span>
                      ) : null}
                      {!candidate.safeToRemove ? (
                        <span className="rounded-full bg-warning/15 px-2 py-0.5 text-3xs font-medium text-warning">
                          Dirty
                        </span>
                      ) : null}
                    </div>
                  </label>
                )
              })}

              <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={deleteBranches}
                    onChange={(event) => setDeleteBranches(event.target.checked)}
                    className="rounded border-border bg-background"
                  />
                  Also delete merged local branches
                </label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={cleanupExecuting || selectedWorktrees.length === 0}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => void handleExecuteCleanup()}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  Clean Selected ({selectedWorktrees.length})
                </Button>
              </div>
            </>
          )
        ) : (
          <div className="px-3.5 py-3 text-xs text-muted-foreground">
            Scan for merged or stale worktrees before explicitly confirming removal.
          </div>
        )}

        {cleanupResults && cleanupResults.length > 0 ? (
          <div className="space-y-1 px-3.5 py-2.5 text-2xs">
            {cleanupResults.map((res) => (
              <div key={res.worktreePath} className="flex items-center justify-between gap-2">
                <span className="truncate font-mono text-foreground">{res.worktreePath}</span>
                <span className={res.removed ? 'text-connection' : 'text-destructive'}>
                  {res.removed
                    ? res.branchDeleted
                      ? 'Removed + branch deleted'
                      : 'Removed'
                    : (res.error ?? 'Failed')}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </SettingsGroup>

      {/* 3. GitHub CLI Bridge */}
      <SettingsGroup
        title="GitHub CLI Bridge"
        id="workspace-ops-github"
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={ghBusy}
            onClick={() => void refreshGithub()}
          >
            <RefreshCw
              className={cn('size-3.5', showGhBusy && 'animate-spin')}
              aria-hidden="true"
            />
            Refresh
          </Button>
        }
      >
        <SettingsRow
          label="gh CLI Status"
          hint={ghAvailability?.version ?? ghAvailability?.reason ?? undefined}
        >
          <span
            className={cn(
              'rounded-full border px-2 py-0.5 text-3xs font-medium',
              ghAvailability?.installed && ghAvailability.authenticated
                ? 'border-connection/40 bg-connection/10 text-connection'
                : ghAvailability?.installed
                  ? 'border-warning/40 bg-warning/10 text-warning'
                  : 'border-border/70 bg-secondary/40 text-muted-foreground'
            )}
          >
            {ghAvailability
              ? ghAvailability.installed && ghAvailability.authenticated
                ? 'Authenticated'
                : ghAvailability.installed
                  ? 'Not Authenticated'
                  : 'Not Installed'
              : 'Checking…'}
          </span>
        </SettingsRow>

        {ghError ? (
          <div role="alert" className="px-3.5 py-2.5 text-xs text-destructive">
            {ghError}
          </div>
        ) : null}

        {prStatus ? (
          <>
            <SettingsRow
              label={
                <span className="inline-flex items-center gap-1.5">
                  <GitPullRequest className="size-3.5 text-primary" aria-hidden="true" />
                  <span>
                    #{prStatus.number} {prStatus.title}
                  </span>
                </span>
              }
              hint={`${prStatus.headBranch} → ${prStatus.baseBranch} · ${prStatus.isDraft ? 'Draft' : prStatus.state}`}
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => void openerApi.openUrlWithSystemBrowser(prStatus.url)}
              >
                <ExternalLink className="size-3" aria-hidden="true" />
                Open PR
              </Button>
            </SettingsRow>

            <SettingsRow
              label="CI Checks Rollup"
              hint={`${prStatus.ci.passed}/${prStatus.ci.total} passed · ${prStatus.ci.failed} failed · ${prStatus.ci.pending} pending`}
            >
              <span
                className={cn(
                  'rounded-full border px-2 py-0.5 font-mono text-3xs font-medium uppercase',
                  prStatus.ci.conclusion === 'success'
                    ? 'border-connection/40 bg-connection/10 text-connection'
                    : prStatus.ci.conclusion === 'failure'
                      ? 'border-destructive/40 bg-destructive/10 text-destructive'
                      : 'border-warning/40 bg-warning/10 text-warning'
                )}
              >
                {prStatus.ci.conclusion}
              </span>
            </SettingsRow>

            <SettingsRow
              label="Auto-Merge"
              hint={autoMergeNotice ?? `Merge state: ${prStatus.mergeStateStatus}`}
              htmlFor="github-pr-auto-merge"
            >
              <Switch
                id="github-pr-auto-merge"
                checked={prStatus.autoMergeEnabled}
                disabled={autoMergeBusy}
                onCheckedChange={(checked) => void handleToggleAutoMerge(checked)}
              />
            </SettingsRow>
          </>
        ) : ghAvailability?.installed && ghAvailability.authenticated ? (
          <div className="px-3.5 py-3 text-xs text-muted-foreground">
            {selectedProject?.path
              ? 'No open pull request found for the current branch.'
              : 'Open a Git project to inspect branch PR & CI status.'}
          </div>
        ) : null}
      </SettingsGroup>
    </div>
  )
}
