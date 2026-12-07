import { brandCanonical } from '@shared/brand'
import type { BranchInfo } from '@shared/types/ipc.types'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  AlertTriangle,
  Bot,
  Check,
  GitBranch,
  Link2,
  Loader2,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  X
} from 'lucide-react'
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/hooks/use-toast'
import { launchAgentInPane } from '@/lib/agent-launch'
import { BUILT_IN_AGENTS, type TerminalAgentDefinition } from '@/lib/agents/agent-registry'
import { worktreeApi } from '@/lib/api'
import { activateAndOpenTerminal } from '@/lib/terminal-spawn'
import { cn } from '@/lib/utils'
import { randomUUID } from '@/lib/uuid'
import {
  type ConfigLoadResponse,
  type ParsedWorkItem,
  type WorkItemMetadata,
  worktreeOpsApi
} from '@/lib/worktree-ops-api'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useProjectActions, useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { useWorktreePromptQueueStore } from '@/stores/worktree-prompt-queue-store'
import type { Worktree } from '@/types/project'

export interface NewWorktreeModalProps {
  isOpen: boolean
  onClose: () => void
  projectId: string
  /** Optional pre-filled worktree name (e.g. from CommandPalette fallback). */
  initialName?: string
}

const WORK_ITEM_URL_RE = /^https?:\/\/\S+/i

interface ResolvedWorkItemHint {
  provider: string
  kind: string
  id: string
  title?: string
  url: string
}

export function NewWorktreeModal({
  isOpen,
  onClose,
  projectId,
  initialName
}: NewWorktreeModalProps) {
  const { t } = useTranslation('agents')
  const reducedMotion = useReducedMotion() ?? false
  const project = useProjectStore((state) => state.projects.find((p) => p.id === projectId))
  const isWorktreeOperationLocked = useProjectStore((state) => state.isWorktreeOperationLocked)
  const { addWorktree, setWorktreeOperationLock } = useProjectActions()

  // Form state
  const [branchType, setBranchType] = useState<'existing' | 'new'>('new')
  const [selectedBranch, setSelectedBranch] = useState('')
  const [newBranchName, setNewBranchName] = useState('')
  const [startRef, setStartRef] = useState('')
  const [worktreeName, setWorktreeName] = useState('')

  // P1-5: Optional startup prompt (Zero-Wait Typing queue)
  const [startupPrompt, setStartupPrompt] = useState('')

  // P1-5: Smart Issue/PR URL naming
  const [workItemHint, setWorkItemHint] = useState<ResolvedWorkItemHint | null>(null)
  const [resolvingUrl, setResolvingUrl] = useState(false)
  const urlResolveSeqRef = useRef(0)
  const userEditedNameAfterPasteRef = useRef(false)

  // P1-2: Declarative `.se-manager.yaml` / `orca.yaml` trust banner
  const [configState, setConfigState] = useState<ConfigLoadResponse | null>(null)
  const [approvingTrust, setApprovingTrust] = useState(false)

  // P2-2: Multi-agent fan-out
  const [fanOutEnabled, setFanOutEnabled] = useState(false)
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([])

  // Branches state
  const [branches, setBranches] = useState<BranchInfo[]>([])
  const [showRemoteBranches, setShowRemoteBranches] = useState(false)
  const [branchSearch, setBranchSearch] = useState('')
  const [branchesLoading, setBranchesLoading] = useState(false)

  // Operation state
  const [isCreating, setIsCreating] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)

  // Symlink dirs state
  const [enabledSymlinkDirs, setEnabledSymlinkDirs] = useState<Set<string>>(new Set())
  const [showSymlinkSection, setShowSymlinkSection] = useState(false)

  // Advanced (git plumbing) disclosure — collapsed by default for non-technical users
  const [showAdvanced, setShowAdvanced] = useState(false)

  const projectPath = project?.path ?? ''
  const isGitRepo = project?.isGitRepo ?? false

  // Sanitize branch name for git (replace invalid chars with dashes)
  const sanitizeBranchName = useCallback((name: string): string => {
    return name
      .replace(/[^a-zA-Z0-9/_.-]/g, '-')
      .replace(/--+/g, '-')
      .replace(/^-|-$/g, '')
  }, [])

  const sanitizeWorktreeSlug = useCallback((name: string): string => {
    return name
      .replace(/[^a-zA-Z0-9_.-]/g, '-')
      .replace(/--+/g, '-')
      .replace(/^-|-$/g, '')
  }, [])

  const selectedAgents: TerminalAgentDefinition[] = useMemo(
    () =>
      selectedAgentIds
        .map((id) => BUILT_IN_AGENTS.find((agent) => agent.id === id))
        .filter((agent): agent is TerminalAgentDefinition => Boolean(agent)),
    [selectedAgentIds]
  )

  const isMultiFanOut = fanOutEnabled && selectedAgents.length > 1

  // Auto-fill worktree name from branch ONLY when the user hasn't named it yet.
  useEffect(() => {
    if (worktreeName.trim()) return
    if (branchType === 'new' && newBranchName) {
      setWorktreeName(sanitizeBranchName(newBranchName))
    } else if (branchType === 'existing' && selectedBranch) {
      const name = selectedBranch.split('/').pop() ?? selectedBranch
      setWorktreeName(name)
    }
  }, [branchType, newBranchName, selectedBranch, worktreeName, sanitizeBranchName])

  // Reset form when modal opens
  useEffect(() => {
    if (isOpen) {
      setBranchType('new')
      setSelectedBranch('')
      setNewBranchName('')
      setStartRef('')
      setWorktreeName(initialName ?? '')
      setStartupPrompt('')
      setWorkItemHint(null)
      setResolvingUrl(false)
      urlResolveSeqRef.current += 1
      userEditedNameAfterPasteRef.current = false
      setConfigState(null)
      setApprovingTrust(false)
      setFanOutEnabled(false)
      setSelectedAgentIds([])
      setBranchSearch('')
      setShowRemoteBranches(false)
      setValidationError(null)
      setIsCreating(false)
      setShowSymlinkSection(false)
      setShowAdvanced(false)

      const projectSymlinkDirs = project?.symlinkDirs ?? []
      setEnabledSymlinkDirs(new Set(projectSymlinkDirs))
    }
  }, [initialName, isOpen, project?.symlinkDirs])

  // Keep symlink dirs in sync with project settings without resetting the form
  useEffect(() => {
    const dirs = project?.symlinkDirs ?? []
    setEnabledSymlinkDirs(new Set(dirs))
  }, [project?.symlinkDirs])

  // Fetch branches & worktree config trust state when modal opens
  useEffect(() => {
    if (!isOpen || !projectPath) return
    let cancelled = false

    const fetchBranches = async () => {
      setBranchesLoading(true)
      try {
        const result = await worktreeApi.branches(projectPath)
        if (!cancelled) {
          setBranches(result.success && result.data ? result.data : [])
        }
      } catch {
        if (!cancelled) setBranches([])
      } finally {
        if (!cancelled) setBranchesLoading(false)
      }
    }

    const fetchConfig = async () => {
      try {
        const result = await worktreeOpsApi.loadWorktreeConfig(projectPath)
        if (!cancelled && result.success && result.data) {
          setConfigState(result.data)
        }
      } catch {
        // Non-blocking: config is optional.
      }
    }

    void fetchBranches()
    void fetchConfig()
    return () => {
      cancelled = true
    }
  }, [isOpen, projectPath])

  // Handle Escape key
  useEffect(() => {
    if (!isOpen) return
    const handleEscape = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', handleEscape)
    return () => window.removeEventListener('keydown', handleEscape)
  }, [isOpen, onClose])

  // Smart Issue/PR URL paste & naming handler
  const resolveWorkItemFromUrl = useCallback(
    async (rawUrl: string) => {
      const url = rawUrl.trim()
      if (!WORK_ITEM_URL_RE.test(url)) return
      const seq = ++urlResolveSeqRef.current
      userEditedNameAfterPasteRef.current = false
      setResolvingUrl(true)

      try {
        const parsedRes = await worktreeOpsApi.parseWorkItemUrl(url)
        if (urlResolveSeqRef.current !== seq) return

        const parsed: ParsedWorkItem | null =
          parsedRes.success && parsedRes.data ? parsedRes.data : null
        if (!parsed) {
          setResolvingUrl(false)
          return
        }

        setBranchType('new')
        setWorktreeName(parsed.suggestedWorktree)
        setNewBranchName(parsed.suggestedBranch)
        setWorkItemHint({
          provider: parsed.provider,
          kind: parsed.kind,
          id: parsed.id,
          url: parsed.url
        })

        // Fetch richer metadata (title, exact PR branch) asynchronously
        const metaRes = await worktreeOpsApi.fetchWorkItemMetadata(url, projectPath || undefined)
        if (urlResolveSeqRef.current !== seq) return
        const meta: WorkItemMetadata | undefined =
          metaRes.success && metaRes.data?.available ? metaRes.data.data : undefined
        if (meta) {
          setWorkItemHint({
            provider: meta.provider,
            kind: meta.kind,
            id: meta.id,
            title: meta.title,
            url: meta.url
          })
          if (!userEditedNameAfterPasteRef.current) {
            if (meta.suggestedWorktree) setWorktreeName(meta.suggestedWorktree)
            if (meta.branch || meta.suggestedBranch) {
              setNewBranchName(meta.branch || meta.suggestedBranch)
            }
          }
        }
      } catch {
        // Non-blocking: user can still name manually.
      } finally {
        if (urlResolveSeqRef.current === seq) {
          setResolvingUrl(false)
        }
      }
    },
    [projectPath]
  )

  const handleNameChange = useCallback(
    (value: string) => {
      if (WORK_ITEM_URL_RE.test(value.trim())) {
        setWorktreeName(value)
        void resolveWorkItemFromUrl(value)
        return
      }
      userEditedNameAfterPasteRef.current = true
      setWorktreeName(value)
    },
    [resolveWorkItemFromUrl]
  )

  const handleApproveTrust = useCallback(async () => {
    const sha256 = configState?.trust?.sha256
    if (!projectPath || !sha256) return
    setApprovingTrust(true)
    try {
      const result = await worktreeOpsApi.approveWorktreeConfigTrust(projectPath, sha256)
      if (result.success) {
        setConfigState((current) =>
          current?.trust
            ? {
                ...current,
                trust: { ...current.trust, status: 'trusted', previouslyTrusted: true }
              }
            : current
        )
        toast({
          title: t('newWorktree.configApproved'),
          description: configState.loaded?.sourceFile ?? '.se-manager.yaml'
        })
      } else {
        toast({
          title: t('newWorktree.configApproveFailed'),
          description: result.error,
          variant: 'destructive'
        })
      }
    } finally {
      setApprovingTrust(false)
    }
  }, [configState, projectPath, t])

  const toggleAgentSelection = useCallback((agentId: string) => {
    setSelectedAgentIds((current) =>
      current.includes(agentId) ? current.filter((id) => id !== agentId) : [...current, agentId]
    )
  }, [])

  // Compute planned worktree targets (1 for standard/single-agent, N for multi-agent fan-out)
  const plannedTargets = useMemo(() => {
    const baseName = worktreeName.trim()
    const baseBranch =
      branchType === 'existing'
        ? selectedBranch
        : sanitizeBranchName(newBranchName.trim() || baseName)

    if (isMultiFanOut) {
      return selectedAgents.map((agent) => {
        const suffix = sanitizeWorktreeSlug(agent.id)
        const name = baseName ? sanitizeWorktreeSlug(`${baseName}-${suffix}`) : ''
        const branch = baseBranch ? sanitizeBranchName(`${baseBranch}-${suffix}`) : ''
        return { name, branch, isNewBranch: true, agent }
      })
    }

    return [
      {
        name: baseName,
        branch: baseBranch,
        isNewBranch: branchType === 'new',
        agent: fanOutEnabled ? selectedAgents[0] : undefined
      }
    ]
  }, [
    branchType,
    fanOutEnabled,
    isMultiFanOut,
    newBranchName,
    sanitizeBranchName,
    sanitizeWorktreeSlug,
    selectedAgents,
    selectedBranch,
    worktreeName
  ])

  // Validate form
  const validate = useCallback((): string | null => {
    if (!isGitRepo) return t('newWorktree.notGitRepo')
    if (isWorktreeOperationLocked) return t('newWorktree.operationInProgress')

    const effectiveNewBranch = newBranchName.trim() || worktreeName.trim()
    if (branchType === 'new' || isMultiFanOut) {
      if (!effectiveNewBranch) return t('newWorktree.nameRequired')
      if (!sanitizeBranchName(effectiveNewBranch).trim()) return t('newWorktree.nameUnusable')
    } else {
      if (!selectedBranch) return t('newWorktree.selectBranch')
    }

    if (!worktreeName.trim()) return t('newWorktree.nameRequired')

    for (const target of plannedTargets) {
      const existingWorktree = project?.worktrees?.find(
        (w: Worktree) => w.branch === target.branch || w.name === target.name
      )
      if (existingWorktree) {
        return t('newWorktree.worktreeExists', { branch: target.branch })
      }
      const targetPath = `${projectPath}/${brandCanonical().workspaceDir}/worktrees/${target.name}/`
      if (targetPath.length > 240) return t('newWorktree.pathTooLong')
    }

    return null
  }, [
    isGitRepo,
    isWorktreeOperationLocked,
    branchType,
    isMultiFanOut,
    selectedBranch,
    newBranchName,
    worktreeName,
    plannedTargets,
    project,
    sanitizeBranchName,
    projectPath,
    t
  ])

  const canProceed = isGitRepo && !isWorktreeOperationLocked

  // Filter branches for search
  const filteredBranches = branches.filter((b) => {
    if (!showRemoteBranches && b.isRemote) return false
    if (branchSearch && !b.name.toLowerCase().includes(branchSearch.toLowerCase())) return false
    return true
  })

  // Local branches first, then remote
  const sortedBranches = [...filteredBranches].sort((a, b) => {
    if (a.isRemote !== b.isRemote) return a.isRemote ? 1 : -1
    if (a.isCurrent) return -1
    if (b.isCurrent) return 1
    return a.name.localeCompare(b.name)
  })

  const createOneTarget = useCallback(
    async (target: {
      name: string
      branch: string
      isNewBranch: boolean
      agent?: TerminalAgentDefinition
    }): Promise<{ ok: boolean; name: string; branch: string; error?: string }> => {
      const promptStore = useWorktreePromptQueueStore.getState()
      const trimmedPrompt = startupPrompt.trim()
      const pendingKey = `pending:${projectId}:${target.name}:${randomUUID()}`

      // Zero-Wait Typing: enqueue before worktree creation starts so prompt is durable immediately.
      const enqueued =
        trimmedPrompt.length > 0
          ? promptStore.enqueue(pendingKey, {
              text: startupPrompt,
              agentId: target.agent?.id
            })
          : null

      const result = await worktreeApi.create({
        projectPath,
        name: target.name,
        branch: target.branch,
        isNewBranch: target.isNewBranch,
        startRef: startRef || undefined
      })

      if (!result.success || !result.data) {
        const errorMsg = !result.success ? result.error : t('newWorktree.failedToCreate')
        if (enqueued) {
          useWorktreePromptQueueStore.getState().failAndHandBack(pendingKey, enqueued.id, errorMsg)
        }
        return { ok: false, name: target.name, branch: target.branch, error: errorMsg }
      }

      const worktreePath = result.data.path
      const newWorktree: Worktree = {
        id: randomUUID(),
        name: result.data.name,
        branch: result.data.branch,
        path: worktreePath,
        createdAt: new Date().toISOString()
      }
      addWorktree(projectId, newWorktree)

      // Rebind queued prompt from temporary pending key to the real worktree path.
      if (enqueued) {
        useWorktreePromptQueueStore.getState().rebindWorktreeKey(pendingKey, worktreePath)
      }

      // Create symlinks for enabled directories (best-effort)
      const enabledDirs = Array.from(enabledSymlinkDirs)
      if (enabledDirs.length > 0) {
        try {
          await worktreeApi.createSymlinks(projectPath, worktreePath, enabledDirs)
        } catch {
          // Symlink failure is non-blocking.
        }
      }

      // Launch agent directly when selected, claiming and acknowledging queued prompt;
      // otherwise open a normal shell terminal in the new worktree.
      if (target.agent) {
        useProjectStore.getState().setActiveWorktree(projectId, newWorktree.id)
        const paneId = useWorkspaceStore.getState().activePaneId
        const claimed = enqueued
          ? useWorktreePromptQueueStore.getState().claimNext(worktreePath)
          : null

        if (!paneId) {
          if (claimed) {
            useWorktreePromptQueueStore
              .getState()
              .failAndHandBack(worktreePath, claimed.id, t('newWorktree.noActivePane'))
          }
          return { ok: true, name: result.data.name, branch: result.data.branch }
        }

        const maxTerminalsPerProject =
          useAppSettingsStore.getState().settings.maxTerminalsPerProject
        const launchResult = await launchAgentInPane(
          paneId,
          projectId,
          worktreePath,
          target.agent,
          claimed?.text,
          { maxTerminalsPerProject }
        )
        if (launchResult.success) {
          if (claimed) {
            useWorktreePromptQueueStore.getState().acknowledgeSent(worktreePath, claimed.id)
          }
        } else if (claimed) {
          useWorktreePromptQueueStore
            .getState()
            .failAndHandBack(
              worktreePath,
              claimed.id,
              launchResult.error ?? t('newWorktree.launchAgentFailed')
            )
        }
      } else {
        const outcome = await activateAndOpenTerminal(projectId, newWorktree.id, worktreePath)
        if (outcome.status === 'no-pane') {
          toast({
            title: t('newWorktree.readyNoTerminal'),
            description: t('newWorktree.noPaneDesc')
          })
        } else if (outcome.status === 'spawn-failed') {
          toast({
            title: t('newWorktree.readyNoTerminal'),
            description: outcome.error || t('newWorktree.openTerminalFailed')
          })
        }
      }

      return { ok: true, name: result.data.name, branch: result.data.branch }
    },
    [addWorktree, enabledSymlinkDirs, projectId, projectPath, startRef, startupPrompt, t]
  )

  const handleCreate = useCallback(async () => {
    const error = validate()
    if (error) {
      setValidationError(error)
      return
    }

    setIsCreating(true)
    setValidationError(null)
    setWorktreeOperationLock(true)

    try {
      const outcomes = await Promise.all(plannedTargets.map((target) => createOneTarget(target)))
      const succeeded = outcomes.filter((item) => item.ok)
      const failed = outcomes.filter((item) => !item.ok)

      if (succeeded.length > 0 && failed.length === 0) {
        if (succeeded.length > 1) {
          toast({
            title: t('newWorktree.createdFanOut', { count: succeeded.length }),
            description: succeeded.map((s) => s.name).join(', ')
          })
        } else {
          const single = succeeded[0]
          toast({
            title: t('newWorktree.created'),
            description: t('newWorktree.createdDesc', {
              name: single.name,
              branch: single.branch
            })
          })
        }
        onClose()
      } else if (succeeded.length > 0 && failed.length > 0) {
        const errText = failed
          .map((f) => `${f.name}: ${f.error ?? t('newWorktree.failedShort')}`)
          .join('; ')
        setValidationError(errText)
        toast({
          title: t('newWorktree.createdPartial', {
            succeeded: succeeded.length,
            total: outcomes.length
          }),
          description: errText,
          variant: 'destructive'
        })
      } else {
        const firstError = failed[0]?.error ?? t('newWorktree.failedToCreate')
        setValidationError(firstError)
        toast({
          title: t('newWorktree.failedToCreate'),
          description: firstError,
          variant: 'destructive'
        })
      }
    } catch (err) {
      const msg = String(err)
      setValidationError(msg)
      toast({
        title: t('newWorktree.errorCreating'),
        description: msg,
        variant: 'destructive'
      })
    } finally {
      setIsCreating(false)
      setWorktreeOperationLock(false)
    }
  }, [createOneTarget, onClose, plannedTargets, setWorktreeOperationLock, t, validate])

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const isTextarea = (e.target as HTMLElement | null)?.tagName === 'TEXTAREA'
      if (
        e.key === 'Enter' &&
        (!isTextarea || e.metaKey || e.ctrlKey) &&
        canProceed &&
        worktreeName.trim()
      ) {
        e.preventDefault()
        void handleCreate()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    },
    [canProceed, worktreeName, handleCreate, onClose]
  )

  // Path preview
  const pathPreview = projectPath
    ? `${projectPath}/${brandCanonical().workspaceDir}/worktrees/${
        plannedTargets[0]?.name || t('newWorktree.pathNamePlaceholder')
      }/`
    : t('newWorktree.pathSelectProject')

  const needsTrustApproval =
    Boolean(configState?.loaded) &&
    (configState?.trust?.status === 'untrusted' || configState?.trust?.status === 'changed')

  if (!project) return null

  const submitLabel = isCreating
    ? t('newWorktree.creating')
    : isMultiFanOut
      ? t('newWorktree.createAndLaunchAgents', { count: selectedAgents.length })
      : fanOutEnabled && selectedAgents.length === 1
        ? t('newWorktree.createAndLaunchAgent', { name: selectedAgents[0].name })
        : t('newWorktree.createAndOpen')

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-[2px]"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, y: reducedMotion ? 0 : -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: reducedMotion ? 0 : -6 }}
            transition={{ duration: reducedMotion ? 0 : 0.15 }}
            className="max-h-[90vh] w-[540px] overflow-hidden rounded-md border border-border/80 bg-card shadow-[0_18px_60px_hsl(var(--background)/0.7),inset_0_1px_0_0_hsl(var(--foreground)/0.05)] flex flex-col"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleKeyDown}
          >
            {/* Header */}
            <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/70 px-3">
              <div className="flex items-center gap-2">
                <GitBranch size={14} className="text-primary" />
                <h3 className="text-xs font-semibold tracking-[-0.01em] text-foreground">
                  {t('newWorktree.title')}
                </h3>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={t('newWorktree.close')}
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <X size={14} />
              </button>
            </div>

            {/* Content */}
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
              {/* P1-2: `.se-manager.yaml` / `orca.yaml` Trust Banner */}
              {needsTrustApproval && configState?.loaded && configState.trust && (
                <div
                  data-testid="worktree-config-trust-banner"
                  className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5 font-medium text-warning">
                      <ShieldAlert size={13} className="shrink-0" aria-hidden="true" />
                      <span className="truncate">
                        {configState.trust.status === 'changed'
                          ? t('newWorktree.configChanged', { file: configState.loaded.sourceFile })
                          : t('newWorktree.configUntrusted', {
                              file: configState.loaded.sourceFile
                            })}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={approvingTrust}
                      onClick={() => void handleApproveTrust()}
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded bg-primary px-2 text-2xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                    >
                      {approvingTrust ? (
                        <Loader2 size={11} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <ShieldCheck size={11} aria-hidden="true" />
                      )}
                      {t('newWorktree.approveTrust')}
                    </button>
                  </div>
                  <div className="flex items-center gap-2 font-mono text-3xs text-muted-foreground">
                    <span title={configState.trust.sha256}>
                      SHA-256: {configState.trust.sha256.slice(0, 12)}…
                    </span>
                    {configState.loaded.config.scripts.setup && (
                      <span className="truncate">
                        {t('newWorktree.configSetup', {
                          command: configState.loaded.config.scripts.setup
                        })}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {configState?.loaded && configState.trust?.status === 'trusted' && (
                <div
                  data-testid="worktree-config-trusted-badge"
                  className="flex items-center gap-1.5 rounded-md border border-border/70 bg-secondary/35 px-2.5 py-1.5 text-2xs text-muted-foreground"
                >
                  <ShieldCheck size={12} className="text-success" aria-hidden="true" />
                  <span>{configState.loaded.sourceFile}</span>
                  <span className="font-mono text-3xs">{configState.trust.sha256.slice(0, 8)}</span>
                </div>
              )}

              {/* Project name (read-only) */}
              <div>
                <label
                  htmlFor="new-worktree-project"
                  className="mb-1 block text-xs font-medium text-muted-foreground"
                >
                  {t('newWorktree.project')}
                </label>
                <input
                  id="new-worktree-project"
                  type="text"
                  value={project.name}
                  readOnly
                  className="h-8 w-full cursor-not-allowed rounded-md border border-input/80 bg-secondary/50 px-2.5 text-sm text-muted-foreground"
                />
              </div>

              {/* Worktree name — supports pasting GitHub/GitLab/Linear/Jira issue or PR URLs */}
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label
                    htmlFor="new-worktree-name"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {t('newWorktree.name')}
                  </label>
                  {resolvingUrl && (
                    <span className="flex items-center gap-1 text-3xs text-muted-foreground">
                      <Loader2 size={10} className="animate-spin" aria-hidden="true" />
                      {t('newWorktree.parsingUrl')}
                    </span>
                  )}
                </div>
                <input
                  id="new-worktree-name"
                  type="text"
                  value={worktreeName}
                  onChange={(e) => handleNameChange(e.target.value)}
                  placeholder={t('newWorktree.nameOrUrlPlaceholder')}
                  aria-label={t('newWorktree.name')}
                  className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring/70 focus-visible:ring-1 focus-visible:ring-ring/35"
                />
                {workItemHint && (
                  <div
                    data-testid="work-item-hint"
                    className="mt-1 flex items-center gap-1.5 rounded border border-border/70 bg-secondary/40 px-2 py-1 text-2xs text-foreground"
                  >
                    <Sparkles size={11} className="shrink-0 text-primary" aria-hidden="true" />
                    <span className="shrink-0 uppercase text-muted-foreground">
                      {workItemHint.provider}
                    </span>
                    <span className="shrink-0 font-mono">#{workItemHint.id}</span>
                    {workItemHint.title && (
                      <span className="truncate text-muted-foreground">{workItemHint.title}</span>
                    )}
                  </div>
                )}
              </div>

              {/* P1-5: Optional Startup Prompt (Zero-Wait Typing) */}
              <div>
                <label
                  htmlFor="new-worktree-startup-prompt"
                  className="mb-1 block text-xs font-medium text-muted-foreground"
                >
                  {t('newWorktree.startupPrompt')}{' '}
                  <span className="text-muted-foreground/60">{t('newWorktree.optional')}</span>
                </label>
                <textarea
                  id="new-worktree-startup-prompt"
                  rows={2}
                  value={startupPrompt}
                  onChange={(e) => setStartupPrompt(e.target.value)}
                  placeholder={t('newWorktree.startupPromptPlaceholder')}
                  aria-label={t('newWorktree.startupPrompt')}
                  className="w-full resize-none rounded-md border border-input/80 bg-secondary/35 px-2.5 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring/70 focus-visible:ring-1 focus-visible:ring-ring/35"
                />
              </div>

              {/* P2-2: GUI Prompt Fan-Out compact toggle */}
              <div className="space-y-2 rounded-md border border-border/70 bg-secondary/20 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setFanOutEnabled((prev) => !prev)}
                    aria-expanded={fanOutEnabled}
                    className="flex items-center gap-1.5 text-xs font-medium text-foreground"
                  >
                    <Bot size={13} className="text-primary" aria-hidden="true" />
                    <span>{t('newWorktree.launchAgentsFanOut')}</span>
                    {selectedAgents.length > 0 && (
                      <span className="rounded bg-primary/15 px-1.5 py-px font-mono text-3xs text-primary">
                        {selectedAgents.length}
                      </span>
                    )}
                  </button>
                  <span className="text-3xs text-muted-foreground">
                    {fanOutEnabled ? '▼' : '▶'}
                  </span>
                </div>

                {fanOutEnabled && (
                  <div className="space-y-2" data-testid="agent-fanout-picker">
                    <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto">
                      {BUILT_IN_AGENTS.map((agent) => {
                        const selected = selectedAgentIds.includes(agent.id)
                        return (
                          <button
                            key={agent.id}
                            type="button"
                            onClick={() => toggleAgentSelection(agent.id)}
                            aria-pressed={selected}
                            className={cn(
                              'inline-flex items-center gap-1 rounded border px-2 py-0.5 text-2xs transition-colors',
                              selected
                                ? 'border-primary bg-primary/15 text-foreground'
                                : 'border-border/80 bg-background/60 text-muted-foreground hover:bg-secondary hover:text-foreground'
                            )}
                          >
                            {selected && (
                              <Check size={10} className="text-primary" aria-hidden="true" />
                            )}
                            <span>{agent.name}</span>
                          </button>
                        )
                      })}
                    </div>

                    {isMultiFanOut && (
                      <div
                        data-testid="fanout-preview"
                        className="flex flex-wrap gap-1 border-t border-border/60 pt-1.5 font-mono text-3xs text-muted-foreground"
                      >
                        {plannedTargets.map((target) => (
                          <span
                            key={target.agent?.id}
                            className="rounded bg-secondary/70 px-1.5 py-0.5"
                          >
                            {target.name ||
                              `${t('newWorktree.pathNamePlaceholder')}-${target.agent?.id}`}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Advanced (git plumbing) — collapsed by default */}
              <button
                type="button"
                onClick={() => setShowAdvanced(!showAdvanced)}
                className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                aria-expanded={showAdvanced}
              >
                <GitBranch size={12} aria-hidden="true" />
                <span>{t('newWorktree.advanced')}</span>
                <span className="text-3xs" aria-hidden="true">
                  {showAdvanced ? '▼' : '▶'}
                </span>
              </button>

              {showAdvanced && (
                <div className="space-y-4">
                  {/* Branch type toggle */}
                  <div>
                    <div className="mb-1 block text-xs font-medium text-muted-foreground">
                      {t('newWorktree.branchType')}
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setBranchType('new')}
                        className={cn(
                          'inline-flex h-8 flex-1 items-center justify-center rounded-md border px-3 text-xs font-medium transition-colors',
                          branchType === 'new'
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-border/80 bg-secondary/50 text-muted-foreground hover:bg-secondary hover:text-foreground'
                        )}
                      >
                        {t('newWorktree.newBranch')}
                      </button>
                      <button
                        type="button"
                        disabled={isMultiFanOut}
                        onClick={() => setBranchType('existing')}
                        className={cn(
                          'inline-flex h-8 flex-1 items-center justify-center rounded-md border px-3 text-xs font-medium transition-colors disabled:opacity-40',
                          branchType === 'existing'
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-border/80 bg-secondary/50 text-muted-foreground hover:bg-secondary hover:text-foreground'
                        )}
                      >
                        {t('newWorktree.existingBranch')}
                      </button>
                    </div>
                  </div>

                  {/* Branch picker for existing branches */}
                  {branchType === 'existing' && !isMultiFanOut && (
                    <div>
                      <div className="mb-1 block text-xs font-medium text-muted-foreground">
                        {t('newWorktree.selectBranchLabel')}
                      </div>
                      {branchesLoading ? (
                        <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                          <Loader2 size={14} className="animate-spin" />
                          {t('newWorktree.loadingBranches')}
                        </div>
                      ) : (
                        <>
                          <div className="relative mb-2">
                            <Search
                              size={12}
                              className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground"
                            />
                            <input
                              type="text"
                              value={branchSearch}
                              onChange={(e) => setBranchSearch(e.target.value)}
                              placeholder={t('newWorktree.searchBranches')}
                              className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 py-1 pl-7 pr-3 text-xs text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring/70 focus-visible:ring-1 focus-visible:ring-ring/35"
                            />
                          </div>
                          <label className="mb-2 flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                            <input
                              type="checkbox"
                              checked={showRemoteBranches}
                              onChange={(e) => setShowRemoteBranches(e.target.checked)}
                              className="rounded border-border"
                            />
                            {t('newWorktree.showRemote')}
                          </label>
                          <div className="max-h-32 overflow-y-auto rounded-md border border-border/80 bg-secondary/50">
                            {sortedBranches.length === 0 ? (
                              <div className="p-2 text-center text-xs text-muted-foreground">
                                {t('newWorktree.noBranches')}
                              </div>
                            ) : (
                              sortedBranches.map((branch) => (
                                <button
                                  key={branch.name}
                                  type="button"
                                  onClick={() => setSelectedBranch(branch.name)}
                                  className={cn(
                                    'flex w-full items-center px-3 py-1 text-left text-xs transition-colors',
                                    selectedBranch === branch.name
                                      ? 'bg-primary/15 text-foreground'
                                      : 'text-muted-foreground hover:bg-sidebar-accent/50'
                                  )}
                                >
                                  <GitBranch size={10} className="mr-1.5 flex-shrink-0" />
                                  <span className="flex-1 truncate">{branch.name}</span>
                                  {branch.isCurrent && (
                                    <span className="ml-1 text-3xs text-primary">
                                      {t('newWorktree.current')}
                                    </span>
                                  )}
                                  {branch.isRemote && (
                                    <span className="ml-1 text-3xs text-muted-foreground">
                                      {t('newWorktree.remote')}
                                    </span>
                                  )}
                                </button>
                              ))
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {/* New branch name + start ref */}
                  {(branchType === 'new' || isMultiFanOut) && (
                    <>
                      <div>
                        <label
                          htmlFor="new-worktree-branch-name"
                          className="mb-1 block text-xs font-medium text-muted-foreground"
                        >
                          {t('newWorktree.branchName')}{' '}
                          <span className="text-muted-foreground/60">
                            {t('newWorktree.optional')}
                          </span>
                        </label>
                        <input
                          id="new-worktree-branch-name"
                          type="text"
                          value={newBranchName}
                          onChange={(e) => setNewBranchName(e.target.value)}
                          placeholder={
                            worktreeName
                              ? sanitizeBranchName(worktreeName)
                              : t('newWorktree.branchNamePlaceholder')
                          }
                          aria-label={t('newWorktree.branchName')}
                          className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring/70 focus-visible:ring-1 focus-visible:ring-ring/35"
                        />
                        {newBranchName && sanitizeBranchName(newBranchName) !== newBranchName && (
                          <p className="mt-0.5 text-3xs text-muted-foreground">
                            {t('newWorktree.willSanitize', {
                              name: sanitizeBranchName(newBranchName)
                            })}
                          </p>
                        )}
                      </div>
                      <div>
                        <label
                          htmlFor="new-worktree-start-ref"
                          className="mb-1 block text-xs font-medium text-muted-foreground"
                        >
                          {t('newWorktree.startReference')}{' '}
                          <span className="text-muted-foreground/60">
                            {t('newWorktree.optional')}
                          </span>
                        </label>
                        <input
                          id="new-worktree-start-ref"
                          type="text"
                          value={startRef}
                          onChange={(e) => setStartRef(e.target.value)}
                          placeholder={t('newWorktree.startRefPlaceholder')}
                          className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring/70 focus-visible:ring-1 focus-visible:ring-ring/35"
                        />
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Path preview */}
              <div>
                <div className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t('newWorktree.pathPreview')}
                </div>
                <code className="block overflow-x-auto whitespace-nowrap rounded-md border border-border/80 bg-secondary/50 px-3 py-1.5 text-3xs text-muted-foreground">
                  {pathPreview}
                </code>
              </div>

              {/* Symlink Directories section */}
              {project.symlinkDirs && project.symlinkDirs.length > 0 && (
                <div>
                  <button
                    type="button"
                    onClick={() => setShowSymlinkSection(!showSymlinkSection)}
                    className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <Link2 size={12} />
                    <span>
                      {t('newWorktree.symlinkDirectories', { count: project.symlinkDirs.length })}
                    </span>
                    <span className="text-3xs">{showSymlinkSection ? '▼' : '▶'}</span>
                  </button>
                  {showSymlinkSection && (
                    <div className="mt-1.5 space-y-1 rounded-md border border-border/80 bg-secondary/30 p-2">
                      {project.symlinkDirs.map((dir) => (
                        <label
                          key={dir}
                          className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                        >
                          <input
                            type="checkbox"
                            checked={enabledSymlinkDirs.has(dir)}
                            onChange={(e) => {
                              const next = new Set(enabledSymlinkDirs)
                              if (e.target.checked) next.add(dir)
                              else next.delete(dir)
                              setEnabledSymlinkDirs(next)
                            }}
                            className="rounded border-border"
                          />
                          <span>{dir}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Validation error */}
              {validationError && (
                <div className="flex items-start gap-2 rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <AlertTriangle size={12} className="mt-0.5 flex-shrink-0" />
                  {validationError}
                </div>
              )}

              {/* Pre-check warnings */}
              {!isGitRepo && (
                <div className="flex items-start gap-2 rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning">
                  <AlertTriangle size={12} className="mt-0.5 flex-shrink-0" />
                  {t('newWorktree.notGitWarning')}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="flex h-10 shrink-0 items-center justify-end gap-2 border-t border-border/70 bg-secondary/20 px-4">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex h-8 items-center rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {t('newWorktree.cancel')}
              </button>
              <button
                type="button"
                onClick={() => void handleCreate()}
                disabled={!canProceed || isCreating || !worktreeName.trim()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isCreating && <Loader2 size={12} className="animate-spin" />}
                {!isCreating && (isMultiFanOut ? <Bot size={12} /> : <Terminal size={12} />)}
                {submitLabel}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
