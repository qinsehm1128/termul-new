import type { GitFileStatus, GitStatusDetail } from '@shared/types/ipc.types'
import {
  AlignLeft,
  Archive,
  ArchiveRestore,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ClipboardPaste,
  Columns2,
  Copy,
  FileCode,
  FileQuestion,
  FileText,
  FolderOpen,
  GitBranch,
  GitCommit,
  Layers,
  Loader2,
  Minus,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Trash2
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import {
  formatDiffReviewNotesForAgent,
  selectNotesForFile,
  selectNotesForRepo,
  useDiffReviewNotesStore
} from '@/components/git/diff-review-notes-store'
import { GitCombinedDiffView } from '@/components/git/GitCombinedDiffView'
import { GitDiffView } from '@/components/git/GitDiffView'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  type AgentDeliveryTarget,
  AgentStatusDot,
  collectAgentTargets,
  deliverToAgentTarget,
  SendToAgentMenu
} from '@/components/workspace/SendToAgentMenu'
import { useAcpStore } from '@/features/agent-session/stores/acp-store'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import { formatNumber } from '@/i18n/format'
import { clipboardApi } from '@/lib/clipboard-api'
import { gitApi } from '@/lib/git-api'
import {
  type GitDiffViewMode,
  loadGitDiffViewMode,
  saveGitDiffViewMode
} from '@/lib/parse-unified-diff'
import { openerApi } from '@/lib/tauri-opener-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { useAgentHookStateStore } from '@/stores/agent-hook-state-store'
import { diffKey, useGitStatusStore } from '@/stores/git-status-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'

const MAX_COMMIT_MESSAGE_DIFF_CHARS = 120_000

function joinRepoPath(cwd: string, relativePath: string): string {
  const base = cwd.replace(/[\\/]+$/, '')
  const rel = relativePath.replace(/^[\\/]+/, '')
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  return `${base}${sep}${rel}`
}

interface GitPanelProps {
  cwd: string
  isVisible: boolean
}

type Section = 'staged' | 'unstaged'

export function GitPanel({ cwd, isVisible }: GitPanelProps) {
  const { t } = useTranslation('git')
  const statuses = useGitStatusStore((state) => state.statuses)
  const diffs = useGitStatusStore((state) => state.diffs)
  const selectedFile = useGitStatusStore((state) => state.selectedFile)
  const setSelectedFile = useGitStatusStore((state) => state.setSelectedFile)
  const refreshStatus = useGitStatusStore((state) => state.refreshStatus)
  const fetchDiff = useGitStatusStore((state) => state.fetchDiff)
  const stageFiles = useGitStatusStore((state) => state.stageFiles)
  const unstageFiles = useGitStatusStore((state) => state.unstageFiles)
  const discardFiles = useGitStatusStore((state) => state.discardFiles)
  const stageHunk = useGitStatusStore((state) => state.stageHunk)
  const unstageHunk = useGitStatusStore((state) => state.unstageHunk)
  const commitContexts = useGitStatusStore((state) => state.commitContexts)
  const fetchCommitContext = useGitStatusStore((state) => state.fetchCommitContext)
  const commit = useGitStatusStore((state) => state.commit)
  const push = useGitStatusStore((state) => state.push)
  const selectedAgentConfigId = useAcpStore((state) => state.selectedAgentConfigId)
  const agentConfigs = useAcpStore((state) => state.agentConfigs)
  const generateCommitMessage = useAcpStore((state) => state.generateCommitMessage)

  const stashesState = useGitStatusStore((state) => state.stashes)
  const branchesState = useGitStatusStore((state) => state.branches)
  const fetchStashes = useGitStatusStore((state) => state.fetchStashes)
  const fetchBranches = useGitStatusStore((state) => state.fetchBranches)
  const stashSave = useGitStatusStore((state) => state.stashSave)
  const stashApply = useGitStatusStore((state) => state.stashApply)
  const stashPop = useGitStatusStore((state) => state.stashPop)
  const stashDrop = useGitStatusStore((state) => state.stashDrop)
  const branchSwitch = useGitStatusStore((state) => state.branchSwitch)
  const branchCreate = useGitStatusStore((state) => state.branchCreate)

  const commitContext = commitContexts[cwd] ?? null
  const stashes = stashesState[cwd] ?? []
  const branches = branchesState[cwd] ?? []

  const [searchQuery, setSearchQuery] = useState('')
  // Track which side (staged vs unstaged) of the selected path is shown, since
  // an `MM` file appears in both sections under the same path.
  const [selectedStaged, setSelectedStaged] = useState(false)
  const [isMutating, setIsMutating] = useState(false)

  // Multi-selection model. Selection is scoped to a single section (staged or
  // unstaged), since the same path can exist in both and they are staged /
  // unstaged independently. `anchorPath` is the pivot for shift-range selects.
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set())
  const [selectionSection, setSelectionSection] = useState<Section | null>(null)
  const [anchorPath, setAnchorPath] = useState<string | null>(null)

  // Discard is confirmed through the app dialog; remember what it targets.
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false)
  const [discardTargets, setDiscardTargets] = useState<string[]>([])

  // Create branch modal state
  const [isCreateBranchOpen, setIsCreateBranchOpen] = useState(false)
  const [branchNameInput, setBranchNameInput] = useState('')

  // Stash modal state
  const [isStashOpen, setIsStashOpen] = useState(false)
  const [stashMessage, setStashMessage] = useState('')
  const [stashIncludeUntracked, setStashIncludeUntracked] = useState(false)

  // Branch switch confirmation modal state
  const [confirmBranchSwitchOpen, setConfirmBranchSwitchOpen] = useState(false)
  const [pendingBranchName, setPendingBranchName] = useState('')

  // Commit footer state.
  const [summary, setSummary] = useState('')
  const [description, setDescription] = useState('')
  const [amend, setAmend] = useState(false)
  const [isCommitting, setIsCommitting] = useState(false)
  const [isGenerating, setIsGenerating] = useState(false)
  const [isPushing, setIsPushing] = useState(false)
  const [confirmAmendOpen, setConfirmAmendOpen] = useState(false)
  const [diffViewMode, setDiffViewMode] = useState<GitDiffViewMode>(loadGitDiffViewMode)
  const [diffLayoutMode, setDiffLayoutMode] = useState<'single' | 'combined'>('single')
  const [noteScope, setNoteScope] = useState<'file' | 'all'>('file')
  const pendingNoteIdsRef = React.useRef<string[]>([])

  const allReviewNotes = useDiffReviewNotesStore((s) => s.notes)
  const removeReviewNotes = useDiffReviewNotesStore((s) => s.removeNotes)

  const acpSessions = useAcpStore((s) => s.sessions)
  const acpPermissions = useAcpStore((s) => s.pendingPermissions)
  const acpQuestions = useAcpStore((s) => s.pendingQuestions)
  const terminals = useTerminalStore((s) => s.terminals)
  const hookStates = useAgentHookStateStore((s) => s.states)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  // Synchronous in-flight guard so a same-tick double-click cannot dispatch two
  // commits before the isCommitting state has re-rendered.
  const commitInFlight = React.useRef(false)
  const generationInFlight = React.useRef(false)
  // Synchronous guard for per-hunk stage/unstage: a fast second click on
  // another hunk would otherwise build a patch from the pre-mutation diff
  // and apply it at a shifted offset once `--recount` relaxes the header.
  const hunkInFlight = React.useRef(false)
  const generationToken = React.useRef(0)
  const currentCwd = React.useRef(cwd)
  const currentStatuses = React.useRef(statuses)

  const currentDiff = selectedFile ? diffs[diffKey(cwd, selectedFile, selectedStaged)] : null

  useEffect(() => {
    currentCwd.current = cwd
    currentStatuses.current = statuses
  }, [cwd, statuses])

  useEffect(() => {
    if (isVisible) {
      refreshStatus(cwd)
      fetchCommitContext(cwd)
      fetchStashes(cwd)
      fetchBranches(cwd)
    }
  }, [isVisible, cwd, refreshStatus, fetchCommitContext, fetchStashes, fetchBranches])

  // Reset the commit footer and any multi-selection when the repo (cwd) changes
  // so half-typed messages or stale selections never carry over between repos.
  // biome-ignore lint/correctness/useExhaustiveDependencies: cwd intentionally resets state when the repo changes
  useEffect(() => {
    generationToken.current += 1
    setSelectedFile(null)
    setSelectedStaged(false)
    setSummary('')
    setDescription('')
    setAmend(false)
    setConfirmAmendOpen(false)
    setSelectedPaths(new Set())
    setSelectionSection(null)
    setAnchorPath(null)
  }, [cwd, setSelectedFile])

  useEffect(() => {
    if (!isVisible || !selectedFile) {
      return
    }

    const key = diffKey(cwd, selectedFile, selectedStaged)
    if (!Object.prototype.hasOwnProperty.call(diffs, key)) {
      fetchDiff(cwd, selectedFile, selectedStaged)
    }
  }, [isVisible, selectedFile, selectedStaged, cwd, diffs, fetchDiff])

  const filteredStatuses = useMemo(() => {
    const currentStatuses = statuses[cwd] || []
    if (!searchQuery) return currentStatuses
    return currentStatuses.filter((s: GitStatusDetail) =>
      s.path.toLowerCase().includes(searchQuery.toLowerCase())
    )
  }, [statuses, cwd, searchQuery])

  const { stagedFiles, unstagedFiles } = useMemo(() => {
    const staged = filteredStatuses.filter((s: GitStatusDetail) => s.staged)
    const unstaged = filteredStatuses.filter((s: GitStatusDetail) => !s.staged)
    return { stagedFiles: staged, unstagedFiles: unstaged }
  }, [filteredStatuses])

  const allStatuses = statuses[cwd] ?? []
  const hasUncommittedChanges = allStatuses.length > 0

  const repoReviewNotes = useMemo(
    () => selectNotesForRepo(allReviewNotes, cwd),
    [allReviewNotes, cwd]
  )
  const fileReviewNotes = useMemo(
    () => (selectedFile ? selectNotesForFile(repoReviewNotes, cwd, selectedFile) : []),
    [repoReviewNotes, cwd, selectedFile]
  )

  const effectiveNoteScope: 'file' | 'all' =
    diffLayoutMode === 'combined' ||
    !selectedFile ||
    (noteScope === 'file' && fileReviewNotes.length === 0)
      ? 'all'
      : noteScope
  const activeReviewNotes = effectiveNoteScope === 'file' ? fileReviewNotes : repoReviewNotes

  const buildReviewNotesPayload = useCallback(() => {
    const targetNotes = activeReviewNotes
    pendingNoteIdsRef.current = targetNotes.map((n) => n.id)
    return formatDiffReviewNotesForAgent(targetNotes)
  }, [activeReviewNotes])

  const handleReviewNotesDelivered = useCallback(() => {
    const ids = pendingNoteIdsRef.current
    pendingNoteIdsRef.current = []
    removeReviewNotes(ids)
  }, [removeReviewNotes])

  const reviewNoteScopes = useMemo(() => {
    if (diffLayoutMode === 'single' && selectedFile) {
      return [
        { id: 'file', label: t('reviewNotes.thisFile'), count: fileReviewNotes.length },
        { id: 'all', label: t('reviewNotes.allUnsent'), count: repoReviewNotes.length }
      ]
    }
    return [{ id: 'all', label: t('reviewNotes.allUnsent'), count: repoReviewNotes.length }]
  }, [diffLayoutMode, selectedFile, fileReviewNotes.length, repoReviewNotes.length, t])

  const agentTargets = useMemo(() => {
    const collected = collectAgentTargets({
      sessions: acpSessions ?? {},
      pendingPermissions: acpPermissions ?? {},
      pendingQuestions: acpQuestions ?? {},
      terminals: terminals ?? [],
      hookStates: hookStates ?? {},
      projectId: activeProjectId || undefined,
      cwd
    })
    return [...collected.chats, ...collected.terminals]
  }, [acpSessions, acpPermissions, acpQuestions, terminals, hookStates, activeProjectId, cwd])

  const handleCopyRelativePath = useCallback(
    async (relativePath: string) => {
      const res = await clipboardApi.writeText(relativePath)
      if (res.success) {
        toast.success(t('fileActions.copiedRelativePath', { path: relativePath }))
      } else {
        toast.error(t('fileActions.copyFailed'))
      }
    },
    [t]
  )

  const handleCopyAbsolutePath = useCallback(
    async (relativePath: string) => {
      const absPath = joinRepoPath(cwd, relativePath)
      const res = await clipboardApi.writeText(absPath)
      if (res.success) {
        toast.success(t('fileActions.copiedAbsolutePath'))
      } else {
        toast.error(t('fileActions.copyFailed'))
      }
    },
    [cwd, t]
  )

  const handleRevealInFinder = useCallback(
    async (relativePath: string) => {
      const absPath = joinRepoPath(cwd, relativePath)
      const res = await openerApi.revealInFileManager(absPath)
      if (!res.success) {
        toast.error(res.error || t('fileActions.revealFailed'))
      }
    },
    [cwd, t]
  )

  const handleSendFileToAgent = useCallback(
    async (relativePath: string, target: AgentDeliveryTarget) => {
      try {
        await deliverToAgentTarget(target, `@${relativePath}`, 'send')
        toast.success(t('fileActions.sentToAgent', { path: relativePath, label: target.label }))
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('fileActions.sendToAgentFailed'))
      }
    },
    [t]
  )

  const handleRequestCombinedDiff = useCallback(
    (path: string, staged: boolean) => {
      const key = diffKey(cwd, path, staged)
      if (!Object.prototype.hasOwnProperty.call(diffs, key)) {
        void fetchDiff(cwd, path, staged)
      }
    },
    [cwd, diffs, fetchDiff]
  )

  const runStageHunkForFile = useCallback(
    async (path: string, patch: string) => {
      if (generationInFlight.current || hunkInFlight.current) return
      hunkInFlight.current = true
      setIsMutating(true)
      try {
        await stageHunk(cwd, path, patch)
        await fetchDiff(cwd, path, false)
      } catch (error) {
        toast.error(t('errors.stageHunkFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
        hunkInFlight.current = false
      }
    },
    [cwd, stageHunk, fetchDiff, t]
  )

  const runUnstageHunkForFile = useCallback(
    async (path: string, patch: string) => {
      if (generationInFlight.current || hunkInFlight.current) return
      hunkInFlight.current = true
      setIsMutating(true)
      try {
        await unstageHunk(cwd, path, patch)
        await fetchDiff(cwd, path, true)
      } catch (error) {
        toast.error(t('errors.unstageHunkFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
        hunkInFlight.current = false
      }
    },
    [cwd, unstageHunk, fetchDiff, t]
  )

  const combinedFiles = useMemo(
    () => [...stagedFiles, ...unstagedFiles],
    [stagedFiles, unstagedFiles]
  )

  const clearSelection = useCallback(() => {
    setSelectedPaths(new Set())
    setSelectionSection(null)
    setAnchorPath(null)
  }, [])

  // Click selection with VSCode-style modifiers:
  // - plain click  → select only this row
  // - ctrl/cmd     → toggle this row in the selection
  // - shift        → select the contiguous range from the anchor
  // Selection is always scoped to the clicked row's section.
  const handleFileClick = useCallback(
    (
      e: React.MouseEvent | React.KeyboardEvent,
      path: string,
      staged: boolean,
      sectionFiles: GitStatusDetail[]
    ) => {
      const section: Section = staged ? 'staged' : 'unstaged'
      const sameSection = selectionSection === section

      if (e.shiftKey && sameSection && anchorPath) {
        const paths = sectionFiles.map((f) => f.path)
        const a = paths.indexOf(anchorPath)
        const b = paths.indexOf(path)
        if (a !== -1 && b !== -1) {
          const [lo, hi] = a < b ? [a, b] : [b, a]
          setSelectedPaths(new Set(paths.slice(lo, hi + 1)))
          setSelectionSection(section)
        }
      } else if (e.ctrlKey || e.metaKey) {
        const next = new Set(sameSection ? selectedPaths : [])
        if (next.has(path)) {
          next.delete(path)
        } else {
          next.add(path)
        }
        setSelectedPaths(next)
        setSelectionSection(next.size > 0 ? section : null)
        setAnchorPath(path)
      } else {
        setSelectedPaths(new Set([path]))
        setSelectionSection(section)
        setAnchorPath(path)
      }

      // The diff view always follows the most-recently clicked row.
      setSelectedFile(path)
      setSelectedStaged(staged)
    },
    [selectionSection, selectedPaths, anchorPath, setSelectedFile]
  )

  // Resolve the paths an inline row action should affect: when the row is part
  // of an active multi-selection in its section, act on the whole selection;
  // otherwise act on just that row.
  const targetsFor = useCallback(
    (path: string, section: Section): string[] => {
      if (selectionSection === section && selectedPaths.size > 0 && selectedPaths.has(path)) {
        return [...selectedPaths]
      }
      return [path]
    },
    [selectionSection, selectedPaths]
  )

  const runStage = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0 || generationInFlight.current) return
      setIsMutating(true)
      try {
        await stageFiles(cwd, paths)
        clearSelection()
        if (selectedFile && paths.includes(selectedFile)) {
          setSelectedStaged(true)
        }
      } catch (error) {
        toast.error(t('errors.stageFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
      }
    },
    [cwd, stageFiles, clearSelection, selectedFile, t]
  )

  const runUnstage = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0 || generationInFlight.current) return
      setIsMutating(true)
      try {
        await unstageFiles(cwd, paths)
        clearSelection()
        if (selectedFile && paths.includes(selectedFile)) {
          setSelectedStaged(false)
        }
      } catch (error) {
        toast.error(t('errors.unstageFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
      }
    },
    [cwd, unstageFiles, clearSelection, selectedFile, t]
  )

  // Per-hunk stage/unstage (#257). The patch is built by GitDiffView from
  // the displayed diff and applied to the index without touching the rest
  // of the file. After mutation, fetchDiff re-loads the (now smaller) diff
  // so the panel reflects the partial stage.
  const runStageHunk = useCallback(
    async (patch: string) => {
      if (!selectedFile || generationInFlight.current || hunkInFlight.current) return
      hunkInFlight.current = true
      setIsMutating(true)
      try {
        await stageHunk(cwd, selectedFile, patch)
        await fetchDiff(cwd, selectedFile, false)
      } catch (error) {
        toast.error(t('errors.stageHunkFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
        hunkInFlight.current = false
      }
    },
    [cwd, selectedFile, stageHunk, fetchDiff, t]
  )

  const runUnstageHunk = useCallback(
    async (patch: string) => {
      if (!selectedFile || generationInFlight.current || hunkInFlight.current) return
      hunkInFlight.current = true
      setIsMutating(true)
      try {
        await unstageHunk(cwd, selectedFile, patch)
        await fetchDiff(cwd, selectedFile, true)
      } catch (error) {
        toast.error(t('errors.unstageHunkFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
        hunkInFlight.current = false
      }
    },
    [cwd, selectedFile, unstageHunk, fetchDiff, t]
  )

  // Discard only reverts unstaged (working-tree) changes, so it is only ever
  // offered for unstaged rows. Confirm before destroying work.
  const requestDiscard = useCallback((paths: string[]) => {
    if (paths.length === 0 || generationInFlight.current) return
    setDiscardTargets(paths)
    setConfirmDiscardOpen(true)
  }, [])

  const confirmDiscard = useCallback(async () => {
    if (discardTargets.length === 0 || generationInFlight.current) return
    setIsMutating(true)
    try {
      await discardFiles(cwd, discardTargets)
      if (selectedFile && discardTargets.includes(selectedFile)) {
        setSelectedFile(null)
        setSelectedStaged(false)
      }
      clearSelection()
    } catch (error) {
      toast.error(t('errors.discardFailed', { details: String(error) }))
    } finally {
      setIsMutating(false)
      setConfirmDiscardOpen(false)
      setDiscardTargets([])
    }
  }, [cwd, discardTargets, discardFiles, selectedFile, setSelectedFile, clearSelection, t])

  // Toggling amend on prefills the message from the last commit so the user can
  // reword it — but only when the inputs are empty, so we never clobber text the
  // user already typed. Toggling off clears a prefill that the user did not edit.
  const handleToggleAmend = () => {
    if (generationInFlight.current) return
    const next = !amend
    setAmend(next)
    if (next && commitContext?.hasHead) {
      if (summary.trim() === '' && description.trim() === '') {
        setSummary(commitContext.lastSubject)
        setDescription(commitContext.lastBody)
      }
    } else if (!next) {
      // Only auto-clear if the inputs still match the prefilled last commit
      // (i.e. the user did not type their own message over it).
      if (
        summary === (commitContext?.lastSubject ?? '') &&
        description === (commitContext?.lastBody ?? '')
      ) {
        setSummary('')
        setDescription('')
      }
    }
  }

  const stagedCount = commitContext?.stagedCount ?? 0
  const hasUsableAgent =
    selectedAgentConfigId !== null &&
    agentConfigs.some((config) => config.id === selectedAgentConfigId)
  const canGenerate = stagedCount > 0 && !isGenerating && !isCommitting && !isPushing && !isMutating
  const canCommit =
    summary.trim().length > 0 &&
    !isCommitting &&
    !isGenerating &&
    !isPushing &&
    (amend ? !!commitContext?.hasHead : stagedCount > 0)

  const handleGenerateMessage = async () => {
    if (
      generationInFlight.current ||
      commitInFlight.current ||
      isCommitting ||
      isPushing ||
      isMutating
    ) {
      return
    }
    if (!hasUsableAgent) {
      toast.error(t('commit.errors.agentRequired'))
      return
    }
    if (stagedCount === 0) {
      toast.error(t('commit.errors.stageRequired'))
      return
    }

    generationInFlight.current = true
    const requestedCwd = cwd
    const requestedToken = ++generationToken.current
    setIsGenerating(true)
    try {
      const paths = [
        ...new Set(
          (statuses[cwd] ?? []).filter((status) => status.staged).map((status) => status.path)
        )
      ]
      if (paths.length !== stagedCount) {
        throw new Error(t('commit.errors.stagedFilesChanged'))
      }
      const sections = await Promise.all(
        paths.map(async (path) => ({ path, diff: await gitApi.getDiff(requestedCwd, path, true) }))
      )
      const latestPaths = [
        ...new Set(
          (currentStatuses.current[requestedCwd] ?? [])
            .filter((status) => status.staged)
            .map((status) => status.path)
        )
      ]
      const sortedPaths = [...paths].sort()
      const sortedLatestPaths = [...latestPaths].sort()
      if (
        currentCwd.current !== requestedCwd ||
        generationToken.current !== requestedToken ||
        sortedLatestPaths.length !== sortedPaths.length ||
        sortedLatestPaths.some((path, index) => path !== sortedPaths[index])
      ) {
        throw new Error(t('commit.errors.generationChanged'))
      }
      const stagedDiff = sections
        .filter(({ diff }) => diff.trim().length > 0)
        .map(
          ({ path, diff }) =>
            `--- BEGIN STAGED FILE: ${path} ---\n${diff}\n--- END STAGED FILE: ${path} ---`
        )
        .join('\n\n')
        .trim()
      if (stagedDiff.length === 0) {
        throw new Error(t('commit.errors.emptyDiff'))
      }
      if (stagedDiff.length > MAX_COMMIT_MESSAGE_DIFF_CHARS) {
        throw new Error(
          t('commit.errors.diffTooLarge', {
            count: stagedDiff.length,
            formattedCount: formatNumber(stagedDiff.length),
            formattedLimit: formatNumber(MAX_COMMIT_MESSAGE_DIFF_CHARS)
          })
        )
      }
      const generated = await generateCommitMessage(requestedCwd, stagedDiff)
      if (currentCwd.current !== requestedCwd || generationToken.current !== requestedToken) {
        throw new Error(t('commit.errors.repositoryChanged'))
      }
      setSummary(generated.summary)
      setDescription(generated.description)
      toast.success(t('commit.toasts.generated'))
    } catch (error) {
      toast.error(String(error instanceof Error ? error.message : error))
    } finally {
      setIsGenerating(false)
      generationInFlight.current = false
    }
  }

  const runCommit = async () => {
    if (commitInFlight.current || generationInFlight.current) return
    commitInFlight.current = true
    setIsCommitting(true)
    try {
      await commit(cwd, summary, description, amend)
      setSummary('')
      setDescription('')
      setAmend(false)
      toast.success(amend ? t('commit.toasts.amended') : t('commit.toasts.committed'))
    } catch (error) {
      toast.error(t('commit.errors.commitFailed', { details: String(error) }))
    } finally {
      setIsCommitting(false)
      setConfirmAmendOpen(false)
      commitInFlight.current = false
    }
  }

  const handleCommit = () => {
    if (!canCommit || commitInFlight.current || generationInFlight.current) return
    // Amending a commit that already matches the upstream rewrites published
    // history; gate it behind a confirmation.
    if (amend && commitContext?.hasUpstream && commitContext.ahead === 0) {
      setConfirmAmendOpen(true)
      return
    }
    void runCommit()
  }

  const handlePush = async () => {
    if (isPushing || isCommitting || generationInFlight.current) return
    setIsPushing(true)
    try {
      await push(cwd)
      toast.success(t('push.toasts.success'))
    } catch (error) {
      toast.error(t('push.errors.failed', { details: String(error) }))
    } finally {
      setIsPushing(false)
    }
  }

  const handleSwitchBranch = useCallback(
    async (name: string) => {
      if (generationInFlight.current) return
      const hasChanges = hasUncommittedChanges
      if (hasChanges) {
        setPendingBranchName(name)
        setConfirmBranchSwitchOpen(true)
        return
      }

      setIsMutating(true)
      try {
        await branchSwitch(cwd, name)
        toast.success(t('branch.toasts.switched', { branch: name }))
      } catch (error) {
        toast.error(t('branch.errors.switchFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
      }
    },
    [cwd, branchSwitch, hasUncommittedChanges, t]
  )

  const handleExecuteSwitchBranch = useCallback(
    async (strategy: 'bring' | 'stash') => {
      if (generationInFlight.current) return
      const name = pendingBranchName
      if (!name) return
      setConfirmBranchSwitchOpen(false)
      setIsMutating(true)

      try {
        if (strategy === 'stash') {
          await stashSave(cwd, `Auto-stash before checkout to ${name}`, true)
          await branchSwitch(cwd, name)
          try {
            await stashPop(cwd, 0)
            toast.success(t('branch.toasts.switchedReapplied', { branch: name }))
          } catch (popErr) {
            console.error('Auto-stash pop failed:', popErr)
            toast.warning(t('branch.toasts.stashConflict', { branch: name }))
          }
        } else {
          await branchSwitch(cwd, name)
          toast.success(t('branch.toasts.switchedCarried', { branch: name }))
        }
      } catch (error) {
        toast.error(t('branch.errors.switchFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
        setPendingBranchName('')
      }
    },
    [cwd, pendingBranchName, branchSwitch, stashSave, stashPop, t]
  )

  const handleCreateBranch = useCallback(async () => {
    if (generationInFlight.current) return
    const name = branchNameInput.trim()
    if (!name) return
    setIsMutating(true)
    try {
      await branchCreate(cwd, name)
      toast.success(t('branch.toasts.created', { branch: name }))
      setIsCreateBranchOpen(false)
      setBranchNameInput('')
    } catch (error) {
      toast.error(t('branch.errors.createFailed', { details: String(error) }))
    } finally {
      setIsMutating(false)
    }
  }, [cwd, branchNameInput, branchCreate, t])

  const handleStashSave = useCallback(async () => {
    if (generationInFlight.current) return
    const msg = stashMessage.trim() || undefined
    setIsMutating(true)
    try {
      await stashSave(cwd, msg, stashIncludeUntracked)
      toast.success(t('stash.toasts.saved'))
      setIsStashOpen(false)
      setStashMessage('')
      setStashIncludeUntracked(false)
    } catch (error) {
      toast.error(t('stash.errors.saveFailed', { details: String(error) }))
    } finally {
      setIsMutating(false)
    }
  }, [cwd, stashMessage, stashIncludeUntracked, stashSave, t])

  const handleApplyStash = useCallback(
    async (index: number) => {
      if (generationInFlight.current) return
      setIsMutating(true)
      try {
        await stashApply(cwd, index)
        toast.success(t('stash.toasts.applied', { index }))
      } catch (error) {
        toast.error(t('stash.errors.applyFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
      }
    },
    [cwd, stashApply, t]
  )

  const handlePopStash = useCallback(
    async (index: number) => {
      if (generationInFlight.current) return
      setIsMutating(true)
      try {
        await stashPop(cwd, index)
        toast.success(t('stash.toasts.popped', { index }))
      } catch (error) {
        toast.error(t('stash.errors.popFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
      }
    },
    [cwd, stashPop, t]
  )

  const handleDropStash = useCallback(
    async (index: number) => {
      if (generationInFlight.current) return
      setIsMutating(true)
      try {
        await stashDrop(cwd, index)
        toast.success(t('stash.toasts.dropped', { index }))
      } catch (error) {
        toast.error(t('stash.errors.dropFailed', { details: String(error) }))
      } finally {
        setIsMutating(false)
      }
    },
    [cwd, stashDrop, t]
  )

  const onBranch = !!commitContext?.branch
  const ahead = commitContext?.ahead ?? 0
  const behind = commitContext?.behind ?? 0
  // Once an upstream exists, there is nothing to push when we are not ahead.
  // Before an upstream exists, publishing is always meaningful.
  const hasSomethingToPush = !commitContext?.hasUpstream || ahead > 0
  const canPush = onBranch && hasSomethingToPush && !isPushing && !isCommitting && !isGenerating
  const pushLabel = !commitContext?.hasUpstream
    ? t('push.publish')
    : ahead > 0
      ? t('push.count', { count: ahead, formattedCount: formatNumber(ahead) })
      : t('push.upToDate')

  const stagedSelectionCount = selectionSection === 'staged' ? selectedPaths.size : 0
  const unstagedSelectionCount = selectionSection === 'unstaged' ? selectedPaths.size : 0

  const isMobileWebShell = useMobileWebShell()

  // Mobile web shell (≤767px): render a stacked single-panel layout instead
  // of the desktop two-column split. The store's `selectedFile` doubles as the
  // mobile stack pointer — file list when null, diff view + back button when
  // set. All handlers/selectors are reused unchanged; only the layout JSX and
  // the outer wrapper className (`w-full` vs `w-80 border-r`) differ. The
  // desktop return below this block is byte-identical to the pre-CAP-5 code.
  if (isMobileWebShell) {
    return (
      <div className="flex h-full w-full bg-background overflow-hidden">
        {selectedFile ? (
          <div className="flex min-w-0 w-full flex-col bg-background">
            <div className="flex h-9 items-center justify-between gap-2 border-b border-border/70 bg-sidebar px-2.5 shadow-[inset_0_1px_0_hsl(var(--foreground)/0.025)]">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 shrink-0"
                aria-label={t('diff.backToFiles')}
                onClick={() => setSelectedFile(null)}
              >
                <ChevronLeft size={16} />
              </Button>
              <div className="flex items-center gap-3 overflow-hidden min-w-0">
                <FileCode size={16} className="text-primary shrink-0" />
                <span className="text-sm font-medium truncate">{selectedFile}</span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {repoReviewNotes.length > 0 && (
                  <SendToAgentMenu
                    itemCount={activeReviewNotes.length}
                    label={
                      activeReviewNotes.length > 0
                        ? t('reviewNotes.sendNotes', { count: activeReviewNotes.length })
                        : t('reviewNotes.sendToAgent')
                    }
                    buildPayload={buildReviewNotesPayload}
                    onDelivered={handleReviewNotesDelivered}
                    cwd={cwd}
                    scopes={reviewNoteScopes}
                    activeScope={effectiveNoteScope}
                    onScopeChange={(scopeId) => setNoteScope(scopeId as 'file' | 'all')}
                  />
                )}
                <div
                  className="flex items-center rounded-md bg-secondary/35 p-0.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]"
                  role="group"
                  aria-label={t('diff.viewMode')}
                >
                  <Button
                    type="button"
                    variant={diffViewMode === 'inline' ? 'secondary' : 'ghost'}
                    size="icon"
                    className="h-7 w-7"
                    title={t('diff.inline')}
                    aria-label={t('diff.inline')}
                    aria-pressed={diffViewMode === 'inline'}
                    onClick={() => {
                      setDiffViewMode('inline')
                      saveGitDiffViewMode('inline')
                    }}
                  >
                    <AlignLeft size={14} />
                  </Button>
                  <Button
                    type="button"
                    variant={diffViewMode === 'split' ? 'secondary' : 'ghost'}
                    size="icon"
                    className="h-7 w-7"
                    title={t('diff.sideBySide')}
                    aria-label={t('diff.sideBySide')}
                    aria-pressed={diffViewMode === 'split'}
                    onClick={() => {
                      setDiffViewMode('split')
                      saveGitDiffViewMode('split')
                    }}
                  >
                    <Columns2 size={14} />
                  </Button>
                </div>
                <span className="label-group text-muted-foreground">
                  {selectedStaged ? t('diff.staged') : t('diff.workingTree')}
                </span>
              </div>
            </div>
            <ScrollArea className="flex-1 font-mono text-xs">
              {currentDiff === undefined || currentDiff === null ? (
                <div className="h-full flex items-center justify-center text-muted-foreground">
                  <RefreshCw className="animate-spin mr-2" size={16} />
                  {t('diff.loading')}
                </div>
              ) : currentDiff.trim().length > 0 ? (
                <GitDiffView
                  diff={currentDiff}
                  mode={diffViewMode}
                  cwd={cwd}
                  filePath={selectedFile ?? undefined}
                />
              ) : (
                <div className="h-full flex flex-col items-center justify-center text-muted-foreground p-8 text-center">
                  <div className="w-10 h-10 rounded-full bg-secondary flex items-center justify-center mb-3 text-muted-foreground/60">
                    <FileText size={18} />
                  </div>
                  <h3 className="text-sm font-medium text-foreground mb-1">
                    {t('diff.noAvailable')}
                  </h3>
                  <p className="text-xs max-w-[260px]">{t('diff.unavailableDescription')}</p>
                </div>
              )}
            </ScrollArea>
          </div>
        ) : (
          <div className="flex w-full shrink-0 flex-col bg-sidebar">
            <div className="flex flex-col gap-1.5 border-b border-border/70 bg-sidebar px-2.5 py-1.5 shadow-[inset_0_1px_0_hsl(var(--foreground)/0.025)]">
              <div className="flex items-center justify-between">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 px-2 font-medium text-xs flex items-center gap-1.5 max-w-[190px] truncate hover:bg-secondary"
                    >
                      <GitBranch size={14} className="shrink-0 text-muted-foreground" />
                      <span className="truncate">
                        {commitContext?.branch ?? t('branch.detachedHead')}
                      </span>
                      <ChevronDown
                        size={12}
                        className="text-muted-foreground opacity-50 shrink-0"
                      />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    className="z-50 max-h-[300px] w-56 overflow-y-auto shadow-[0_12px_36px_hsl(var(--background)/0.65),inset_0_1px_0_0_hsl(var(--foreground)/0.05)]"
                  >
                    <DropdownMenuItem
                      onClick={() => setIsCreateBranchOpen(true)}
                      className="flex items-center gap-2 text-xs cursor-pointer"
                    >
                      <Plus size={12} />
                      {t('branch.createNew')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    {branches.length === 0 ? (
                      <div className="px-2 py-1.5 text-xs text-muted-foreground">
                        {t('branch.noneFound')}
                      </div>
                    ) : (
                      branches.map((b) => (
                        <DropdownMenuItem
                          key={b}
                          onClick={() => handleSwitchBranch(b)}
                          className={cn(
                            'flex items-center justify-between text-xs cursor-pointer',
                            b === commitContext?.branch && 'bg-accent font-semibold'
                          )}
                        >
                          <span className="truncate">{b}</span>
                          {b === commitContext?.branch && (
                            <Check size={12} className="text-primary" />
                          )}
                        </DropdownMenuItem>
                      ))
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>

                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 text-muted-foreground hover:text-foreground hover:bg-secondary"
                  title={t('stash.action')}
                  aria-label={t('stash.action')}
                  onClick={() => setIsStashOpen(true)}
                  disabled={!hasUncommittedChanges || isGenerating}
                >
                  <Archive size={14} />
                </Button>
              </div>

              <div className="relative">
                <Search
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                  size={14}
                />
                <input
                  type="text"
                  placeholder={t('changes.filterPlaceholder')}
                  aria-label={t('changes.filterLabel')}
                  className="h-8 w-full rounded-md border-0 bg-secondary/35 py-1.5 pl-8 pr-3 text-xs outline-none transition-[background-color] duration-150 placeholder:text-muted-foreground/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
            </div>

            <ScrollArea className="flex-1 w-full">
              <div className="p-2 pr-3 space-y-4 w-full">
                {stagedFiles.length > 0 && (
                  <div className="space-y-1">
                    <SectionHeader
                      label={t('changes.staged')}
                      count={stagedFiles.length}
                      selectionCount={stagedSelectionCount}
                    >
                      <SectionAction
                        icon={<Minus size={13} />}
                        label={t('changes.unstageAll')}
                        disabled={isMutating || isGenerating}
                        onClick={() => runUnstage(stagedFiles.map((f) => f.path))}
                      />
                    </SectionHeader>
                    {stagedFiles.map((file: GitStatusDetail) => {
                      const inSelection =
                        selectionSection === 'staged' && selectedPaths.has(file.path)
                      return (
                        <FileItem
                          key={file.path}
                          file={file}
                          isActive={selectedFile === file.path && selectedStaged}
                          isSelected={inSelection}
                          onClick={(e) => handleFileClick(e, file.path, true, stagedFiles)}
                          contextMenu={
                            <GitFileContextMenuContent
                              file={file}
                              staged={true}
                              disabled={isMutating || isGenerating}
                              agentTargets={agentTargets}
                              onToggleStage={() => runUnstage(targetsFor(file.path, 'staged'))}
                              onCopyRelativePath={() => void handleCopyRelativePath(file.path)}
                              onCopyAbsolutePath={() => void handleCopyAbsolutePath(file.path)}
                              onRevealInFinder={() => void handleRevealInFinder(file.path)}
                              onSendToAgent={(target) =>
                                void handleSendFileToAgent(file.path, target)
                              }
                            />
                          }
                        >
                          <RowAction
                            icon={<Minus size={13} />}
                            label={t('changes.unstage')}
                            disabled={isMutating || isGenerating}
                            onClick={() => runUnstage(targetsFor(file.path, 'staged'))}
                          />
                        </FileItem>
                      )
                    })}
                  </div>
                )}

                <div className="space-y-1">
                  <SectionHeader
                    label={t('changes.title')}
                    count={unstagedFiles.length}
                    selectionCount={unstagedSelectionCount}
                  >
                    {unstagedFiles.length > 0 && (
                      <>
                        <SectionAction
                          icon={<RotateCcw size={13} />}
                          label={t('changes.discardAll')}
                          variant="danger"
                          disabled={isMutating || isGenerating}
                          onClick={() => requestDiscard(unstagedFiles.map((f) => f.path))}
                        />
                        <SectionAction
                          icon={<Plus size={13} />}
                          label={t('changes.stageAll')}
                          disabled={isMutating || isGenerating}
                          onClick={() => runStage(unstagedFiles.map((f) => f.path))}
                        />
                      </>
                    )}
                  </SectionHeader>
                  {unstagedFiles.length === 0 ? (
                    <div className="px-4 py-8 text-center">
                      <p className="text-xs text-muted-foreground">{t('changes.none')}</p>
                    </div>
                  ) : (
                    unstagedFiles.map((file: GitStatusDetail) => {
                      const inSelection =
                        selectionSection === 'unstaged' && selectedPaths.has(file.path)
                      return (
                        <FileItem
                          key={file.path}
                          file={file}
                          isActive={selectedFile === file.path && !selectedStaged}
                          isSelected={inSelection}
                          onClick={(e) => handleFileClick(e, file.path, false, unstagedFiles)}
                          contextMenu={
                            <GitFileContextMenuContent
                              file={file}
                              staged={false}
                              disabled={isMutating || isGenerating}
                              agentTargets={agentTargets}
                              onToggleStage={() => runStage(targetsFor(file.path, 'unstaged'))}
                              onDiscard={() => requestDiscard(targetsFor(file.path, 'unstaged'))}
                              onCopyRelativePath={() => void handleCopyRelativePath(file.path)}
                              onCopyAbsolutePath={() => void handleCopyAbsolutePath(file.path)}
                              onRevealInFinder={() => void handleRevealInFinder(file.path)}
                              onSendToAgent={(target) =>
                                void handleSendFileToAgent(file.path, target)
                              }
                            />
                          }
                        >
                          <RowAction
                            icon={<RotateCcw size={13} />}
                            label={t('changes.discard')}
                            variant="danger"
                            disabled={isMutating || isGenerating}
                            onClick={() => requestDiscard(targetsFor(file.path, 'unstaged'))}
                          />
                          <RowAction
                            icon={<Plus size={13} />}
                            label={t('changes.stage')}
                            disabled={isMutating || isGenerating}
                            onClick={() => runStage(targetsFor(file.path, 'unstaged'))}
                          />
                        </FileItem>
                      )
                    })
                  )}
                </div>

                {stashes.length > 0 && (
                  <div className="space-y-1 pt-2 border-t border-border/30 w-full min-w-0">
                    <SectionHeader
                      label={t('stash.title')}
                      count={stashes.length}
                      selectionCount={0}
                    />
                    <div className="space-y-0.5 w-full min-w-0">
                      {stashes.map((s) => (
                        <div
                          key={s.index}
                          className="group flex w-full min-w-0 cursor-default items-center justify-between rounded-sm px-2 py-1.5 text-xs text-foreground transition-colors duration-150 hover:bg-sidebar-accent/50"
                        >
                          <div className="flex flex-col min-w-0 flex-1 pr-1.5">
                            <span className="font-semibold text-muted-foreground text-3xs">{`stash@{${s.index}}`}</span>
                            <span
                              className="truncate text-muted-foreground text-2xs leading-tight"
                              title={s.message}
                            >
                              {s.message || t('stash.noMessage')}
                            </span>
                          </div>
                          <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                            <button
                              type="button"
                              title={t('stash.apply')}
                              aria-label={t('stash.apply')}
                              onClick={() => handleApplyStash(s.index)}
                              className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                            >
                              <ClipboardPaste size={11} />
                            </button>
                            <button
                              type="button"
                              title={t('stash.pop')}
                              aria-label={t('stash.pop')}
                              onClick={() => handlePopStash(s.index)}
                              className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                            >
                              <ArchiveRestore size={11} />
                            </button>
                            <button
                              type="button"
                              title={t('stash.drop')}
                              aria-label={t('stash.drop')}
                              onClick={() => handleDropStash(s.index)}
                              className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </ScrollArea>

            {/* Commit footer (GitHub Desktop style) */}
            <div className="space-y-2 border-t border-border/70 bg-secondary/25 p-3">
              <input
                type="text"
                aria-label={t('commit.summaryLabel')}
                placeholder={amend ? t('commit.updateMessage') : t('commit.summaryRequired')}
                className="h-8 w-full rounded-md border-0 bg-secondary/35 px-3 py-1.5 text-xs outline-none transition-[background-color] duration-150 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                disabled={isCommitting || isGenerating}
              />
              <textarea
                aria-label={t('commit.descriptionLabel')}
                placeholder={t('commit.descriptionOptional')}
                rows={3}
                className="w-full resize-none rounded-md border-0 bg-secondary/35 px-3 py-1.5 text-xs outline-none transition-[background-color] duration-150 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                disabled={isCommitting || isGenerating}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full h-8 text-xs gap-2"
                onClick={() => void handleGenerateMessage()}
                disabled={!canGenerate}
                title={
                  stagedCount === 0
                    ? t('commit.generateNeedsStage')
                    : !hasUsableAgent
                      ? t('commit.generateNeedsAgent')
                      : t('commit.generateTitle')
                }
              >
                {isGenerating ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Sparkles size={14} />
                )}
                {isGenerating ? t('commit.generating') : t('commit.generate')}
              </Button>
              <label
                className={cn(
                  'flex items-center gap-2 text-2xs select-none',
                  commitContext?.hasHead
                    ? 'text-muted-foreground cursor-pointer'
                    : 'text-muted-foreground/40 cursor-not-allowed'
                )}
                title={
                  commitContext?.hasHead
                    ? t('commit.amendDescription')
                    : t('commit.noCommitToAmend')
                }
              >
                <input
                  type="checkbox"
                  className="h-3 w-3 accent-primary"
                  checked={amend}
                  onChange={handleToggleAmend}
                  disabled={!commitContext?.hasHead || isCommitting || isGenerating}
                />
                {t('commit.amendLast')}
              </label>
              <Button
                variant="default"
                size="sm"
                className="w-full h-8 text-xs gap-2"
                onClick={handleCommit}
                disabled={!canCommit}
                title={
                  amend
                    ? t('commit.amendTitle')
                    : stagedCount === 0
                      ? t('commit.stageToCommit')
                      : t('commit.commitStaged')
                }
              >
                <GitCommit size={14} />
                {isCommitting
                  ? t('commit.committing')
                  : amend
                    ? t('commit.amend')
                    : commitContext?.branch
                      ? t('commit.toBranch', { branch: commitContext.branch })
                      : t('commit.action')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="w-full h-8 text-xs gap-2"
                onClick={handlePush}
                disabled={!canPush}
                title={
                  !onBranch
                    ? t('push.detached')
                    : !commitContext?.hasUpstream
                      ? t('push.publishTitle')
                      : ahead > 0
                        ? t('push.pushTitle')
                        : t('push.nothingToPush')
                }
              >
                {isPushing ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={14} />}
                {isPushing ? t('push.pushing') : pushLabel}
                {behind > 0 && <span className="text-3xs text-warning">↓{behind}</span>}
              </Button>
            </div>
          </div>
        )}

        <ConfirmDialog
          isOpen={confirmDiscardOpen}
          variant="danger"
          title={t('discard.title')}
          message={
            discardTargets.length > 1
              ? t('discard.multiple', {
                  count: discardTargets.length,
                  formattedCount: formatNumber(discardTargets.length)
                })
              : discardTargets[0]
                ? t('discard.single', { path: discardTargets[0] })
                : ''
          }
          confirmLabel={t('discard.confirm')}
          isLoading={isMutating}
          onConfirm={confirmDiscard}
          onCancel={() => {
            setConfirmDiscardOpen(false)
            setDiscardTargets([])
          }}
        />

        <ConfirmDialog
          isOpen={confirmAmendOpen}
          variant="danger"
          title={t('commit.amendPushedTitle')}
          message={t('commit.amendPushedMessage')}
          confirmLabel={t('commit.amendAnyway')}
          isLoading={isCommitting}
          onConfirm={runCommit}
          onCancel={() => setConfirmAmendOpen(false)}
        />

        <Dialog open={isCreateBranchOpen} onOpenChange={setIsCreateBranchOpen}>
          <DialogContent className="sm:max-w-[425px]">
            <DialogHeader>
              <DialogTitle>{t('branch.createTitle')}</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-2 text-xs">
              <div className="space-y-1">
                <label className="text-muted-foreground">{t('branch.nameLabel')}</label>
                <input
                  type="text"
                  className="h-8 w-full rounded-md border-0 bg-secondary/35 px-3 py-1.5 text-xs outline-none transition-[background-color] duration-150 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  placeholder={t('branch.namePlaceholder')}
                  value={branchNameInput}
                  onChange={(e) => setBranchNameInput(e.target.value)}
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant="ghost" size="sm" onClick={() => setIsCreateBranchOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="default"
                size="sm"
                onClick={handleCreateBranch}
                disabled={!branchNameInput.trim() || isMutating || isGenerating}
              >
                {t('branch.createAndSwitch')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={isStashOpen} onOpenChange={setIsStashOpen}>
          <DialogContent className="sm:max-w-[425px]">
            <DialogHeader>
              <DialogTitle>{t('stash.dialogTitle')}</DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-2 text-xs">
              <div className="space-y-1">
                <label className="text-muted-foreground">{t('stash.messageOptional')}</label>
                <input
                  type="text"
                  className="h-8 w-full rounded-md border-0 bg-secondary/35 px-3 py-1.5 text-xs outline-none transition-[background-color] duration-150 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  placeholder={t('stash.placeholder')}
                  value={stashMessage}
                  onChange={(e) => setStashMessage(e.target.value)}
                />
              </div>
              <label className="flex items-center gap-2 cursor-pointer select-none text-2xs">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-primary"
                  checked={stashIncludeUntracked}
                  onChange={(e) => setStashIncludeUntracked(e.target.checked)}
                />
                {t('stash.includeUntracked')}
              </label>
            </div>
            <DialogFooter>
              <Button variant="ghost" size="sm" onClick={() => setIsStashOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="default"
                size="sm"
                onClick={handleStashSave}
                disabled={isMutating || isGenerating}
              >
                {t('stash.action')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={confirmBranchSwitchOpen} onOpenChange={setConfirmBranchSwitchOpen}>
          <DialogContent className="sm:max-w-[425px]">
            <DialogHeader>
              <DialogTitle>{t('branch.uncommittedTitle')}</DialogTitle>
            </DialogHeader>
            <div className="py-2 text-xs text-muted-foreground space-y-2">
              <p>{t('branch.uncommittedMessage', { branch: pendingBranchName })}</p>
              <ul className="list-disc pl-4 space-y-1">
                <li>{t('branch.bringDescription')}</li>
                <li>{t('branch.stashDescription')}</li>
              </ul>
            </div>
            <DialogFooter className="gap-2 sm:gap-0">
              <Button variant="ghost" size="sm" onClick={() => setConfirmBranchSwitchOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => handleExecuteSwitchBranch('bring')}
                disabled={isMutating || isGenerating}
              >
                {t('branch.bringChanges')}
              </Button>
              <Button
                variant="default"
                size="sm"
                onClick={() => handleExecuteSwitchBranch('stash')}
                disabled={isMutating || isGenerating}
              >
                {t('branch.stashAndSwitch')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    )
  }

  return (
    <div className="flex h-full w-full bg-background overflow-hidden">
      {/* File List Sidebar */}
      <div className="flex w-80 shrink-0 flex-col border-r border-border/70 bg-sidebar shadow-[inset_-1px_0_0_hsl(var(--background)/0.35)]">
        <div className="flex flex-col gap-1.5 border-b border-border/70 bg-sidebar px-2.5 py-1.5 shadow-[inset_0_1px_0_hsl(var(--foreground)/0.025)]">
          <div className="flex items-center justify-between">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 px-2 font-medium text-xs flex items-center gap-1.5 max-w-[190px] truncate hover:bg-secondary"
                >
                  <GitBranch size={14} className="shrink-0 text-muted-foreground" />
                  <span className="truncate">
                    {commitContext?.branch ?? t('branch.detachedHead')}
                  </span>
                  <ChevronDown size={12} className="text-muted-foreground opacity-50 shrink-0" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="z-50 max-h-[300px] w-56 overflow-y-auto shadow-[0_12px_36px_hsl(var(--background)/0.65),inset_0_1px_0_0_hsl(var(--foreground)/0.05)]"
              >
                <DropdownMenuItem
                  onClick={() => setIsCreateBranchOpen(true)}
                  className="flex items-center gap-2 text-xs cursor-pointer"
                >
                  <Plus size={12} />
                  {t('branch.createNew')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {branches.length === 0 ? (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">
                    {t('branch.noneFound')}
                  </div>
                ) : (
                  branches.map((b) => (
                    <DropdownMenuItem
                      key={b}
                      onClick={() => handleSwitchBranch(b)}
                      className={cn(
                        'flex items-center justify-between text-xs cursor-pointer',
                        b === commitContext?.branch && 'bg-accent font-semibold'
                      )}
                    >
                      <span className="truncate">{b}</span>
                      {b === commitContext?.branch && <Check size={12} className="text-primary" />}
                    </DropdownMenuItem>
                  ))
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            <div className="flex items-center gap-1">
              <div
                role="group"
                aria-label={t('diff.layoutMode')}
                className="flex items-center rounded-md bg-secondary/40 p-0.5"
              >
                <Button
                  type="button"
                  variant={diffLayoutMode === 'single' ? 'secondary' : 'ghost'}
                  size="icon"
                  className="h-7 w-7"
                  title={t('diff.singleFile')}
                  aria-label={t('diff.singleFile')}
                  aria-pressed={diffLayoutMode === 'single'}
                  onClick={() => setDiffLayoutMode('single')}
                >
                  <FileCode size={13} />
                </Button>
                <Button
                  type="button"
                  variant={diffLayoutMode === 'combined' ? 'secondary' : 'ghost'}
                  size="icon"
                  className="h-7 w-7"
                  title={t('diff.allCombined')}
                  aria-label={t('diff.allCombined')}
                  aria-pressed={diffLayoutMode === 'combined'}
                  onClick={() => setDiffLayoutMode('combined')}
                >
                  <Layers size={13} />
                </Button>
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-muted-foreground hover:text-foreground hover:bg-secondary"
                title={t('stash.action')}
                aria-label={t('stash.action')}
                onClick={() => setIsStashOpen(true)}
                disabled={!hasUncommittedChanges || isGenerating}
              >
                <Archive size={14} />
              </Button>
            </div>
          </div>

          <div className="relative">
            <Search
              className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
              size={14}
            />
            <input
              type="text"
              placeholder={t('changes.filterPlaceholder')}
              aria-label={t('changes.filterLabel')}
              className="h-8 w-full rounded-md border-0 bg-secondary/35 py-1.5 pl-8 pr-3 text-xs outline-none transition-[background-color] duration-150 placeholder:text-muted-foreground/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        </div>

        <ScrollArea className="flex-1 w-full">
          <div className="p-2 pr-3 space-y-4 w-[303px]">
            {stagedFiles.length > 0 && (
              <div className="space-y-1">
                <SectionHeader
                  label={t('changes.staged')}
                  count={stagedFiles.length}
                  selectionCount={stagedSelectionCount}
                >
                  <SectionAction
                    icon={<Minus size={13} />}
                    label={t('changes.unstageAll')}
                    disabled={isMutating || isGenerating}
                    onClick={() => runUnstage(stagedFiles.map((f) => f.path))}
                  />
                </SectionHeader>
                {stagedFiles.map((file: GitStatusDetail) => {
                  const inSelection = selectionSection === 'staged' && selectedPaths.has(file.path)
                  return (
                    <FileItem
                      key={file.path}
                      file={file}
                      isActive={selectedFile === file.path && selectedStaged}
                      isSelected={inSelection}
                      onClick={(e) => {
                        setDiffLayoutMode('single')
                        handleFileClick(e, file.path, true, stagedFiles)
                      }}
                      contextMenu={
                        <GitFileContextMenuContent
                          file={file}
                          staged={true}
                          disabled={isMutating || isGenerating}
                          agentTargets={agentTargets}
                          onToggleStage={() => runUnstage(targetsFor(file.path, 'staged'))}
                          onCopyRelativePath={() => void handleCopyRelativePath(file.path)}
                          onCopyAbsolutePath={() => void handleCopyAbsolutePath(file.path)}
                          onRevealInFinder={() => void handleRevealInFinder(file.path)}
                          onSendToAgent={(target) => void handleSendFileToAgent(file.path, target)}
                        />
                      }
                    >
                      <RowAction
                        icon={<Minus size={13} />}
                        label={t('changes.unstage')}
                        disabled={isMutating || isGenerating}
                        onClick={() => runUnstage(targetsFor(file.path, 'staged'))}
                      />
                    </FileItem>
                  )
                })}
              </div>
            )}

            <div className="space-y-1">
              <SectionHeader
                label={t('changes.title')}
                count={unstagedFiles.length}
                selectionCount={unstagedSelectionCount}
              >
                {unstagedFiles.length > 0 && (
                  <>
                    <SectionAction
                      icon={<RotateCcw size={13} />}
                      label={t('changes.discardAll')}
                      variant="danger"
                      disabled={isMutating || isGenerating}
                      onClick={() => requestDiscard(unstagedFiles.map((f) => f.path))}
                    />
                    <SectionAction
                      icon={<Plus size={13} />}
                      label={t('changes.stageAll')}
                      disabled={isMutating || isGenerating}
                      onClick={() => runStage(unstagedFiles.map((f) => f.path))}
                    />
                  </>
                )}
              </SectionHeader>
              {unstagedFiles.length === 0 ? (
                <div className="px-4 py-8 text-center">
                  <p className="text-xs text-muted-foreground">{t('changes.none')}</p>
                </div>
              ) : (
                unstagedFiles.map((file: GitStatusDetail) => {
                  const inSelection =
                    selectionSection === 'unstaged' && selectedPaths.has(file.path)
                  return (
                    <FileItem
                      key={file.path}
                      file={file}
                      isActive={selectedFile === file.path && !selectedStaged}
                      isSelected={inSelection}
                      onClick={(e) => {
                        setDiffLayoutMode('single')
                        handleFileClick(e, file.path, false, unstagedFiles)
                      }}
                      contextMenu={
                        <GitFileContextMenuContent
                          file={file}
                          staged={false}
                          disabled={isMutating || isGenerating}
                          agentTargets={agentTargets}
                          onToggleStage={() => runStage(targetsFor(file.path, 'unstaged'))}
                          onDiscard={() => requestDiscard(targetsFor(file.path, 'unstaged'))}
                          onCopyRelativePath={() => void handleCopyRelativePath(file.path)}
                          onCopyAbsolutePath={() => void handleCopyAbsolutePath(file.path)}
                          onRevealInFinder={() => void handleRevealInFinder(file.path)}
                          onSendToAgent={(target) => void handleSendFileToAgent(file.path, target)}
                        />
                      }
                    >
                      <RowAction
                        icon={<RotateCcw size={13} />}
                        label={t('changes.discard')}
                        variant="danger"
                        disabled={isMutating || isGenerating}
                        onClick={() => requestDiscard(targetsFor(file.path, 'unstaged'))}
                      />
                      <RowAction
                        icon={<Plus size={13} />}
                        label={t('changes.stage')}
                        disabled={isMutating || isGenerating}
                        onClick={() => runStage(targetsFor(file.path, 'unstaged'))}
                      />
                    </FileItem>
                  )
                })
              )}
            </div>

            {stashes.length > 0 && (
              <div className="space-y-1 pt-2 border-t border-border/30 w-full min-w-0">
                <SectionHeader label={t('stash.title')} count={stashes.length} selectionCount={0} />
                <div className="space-y-0.5 w-full min-w-0">
                  {stashes.map((s) => (
                    <div
                      key={s.index}
                      className="group flex w-full min-w-0 cursor-default items-center justify-between rounded-sm px-2 py-1.5 text-xs text-foreground transition-colors duration-150 hover:bg-sidebar-accent/50"
                    >
                      <div className="flex flex-col min-w-0 flex-1 pr-1.5">
                        <span className="font-semibold text-muted-foreground text-3xs">{`stash@{${s.index}}`}</span>
                        <span
                          className="truncate text-muted-foreground text-2xs leading-tight"
                          title={s.message}
                        >
                          {s.message || t('stash.noMessage')}
                        </span>
                      </div>
                      <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                        <button
                          type="button"
                          title={t('stash.apply')}
                          aria-label={t('stash.apply')}
                          onClick={() => handleApplyStash(s.index)}
                          className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                        >
                          <ClipboardPaste size={11} />
                        </button>
                        <button
                          type="button"
                          title={t('stash.pop')}
                          aria-label={t('stash.pop')}
                          onClick={() => handlePopStash(s.index)}
                          className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                        >
                          <ArchiveRestore size={11} />
                        </button>
                        <button
                          type="button"
                          title={t('stash.drop')}
                          aria-label={t('stash.drop')}
                          onClick={() => handleDropStash(s.index)}
                          className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </ScrollArea>

        {/* Commit footer (GitHub Desktop style) */}
        <div className="space-y-2 border-t border-border/70 bg-secondary/25 p-3">
          <input
            type="text"
            aria-label={t('commit.summaryLabel')}
            placeholder={amend ? t('commit.updateMessage') : t('commit.summaryRequired')}
            className="h-8 w-full rounded-md border-0 bg-secondary/35 px-3 py-1.5 text-xs outline-none transition-[background-color] duration-150 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            disabled={isCommitting || isGenerating}
          />
          <textarea
            aria-label={t('commit.descriptionLabel')}
            placeholder={t('commit.descriptionOptional')}
            rows={3}
            className="w-full resize-none rounded-md border-0 bg-secondary/35 px-3 py-1.5 text-xs outline-none transition-[background-color] duration-150 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            disabled={isCommitting || isGenerating}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full h-8 text-xs gap-2"
            onClick={() => void handleGenerateMessage()}
            disabled={!canGenerate}
            title={
              stagedCount === 0
                ? t('commit.generateNeedsStage')
                : !hasUsableAgent
                  ? t('commit.generateNeedsAgent')
                  : t('commit.generateTitle')
            }
          >
            {isGenerating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
            {isGenerating ? t('commit.generating') : t('commit.generate')}
          </Button>
          <label
            className={cn(
              'flex items-center gap-2 text-2xs select-none',
              commitContext?.hasHead
                ? 'text-muted-foreground cursor-pointer'
                : 'text-muted-foreground/40 cursor-not-allowed'
            )}
            title={
              commitContext?.hasHead ? t('commit.amendDescription') : t('commit.noCommitToAmend')
            }
          >
            <input
              type="checkbox"
              className="h-3 w-3 accent-primary"
              checked={amend}
              onChange={handleToggleAmend}
              disabled={!commitContext?.hasHead || isCommitting || isGenerating}
            />
            {t('commit.amendLast')}
          </label>
          <Button
            variant="default"
            size="sm"
            className="w-full h-8 text-xs gap-2"
            onClick={handleCommit}
            disabled={!canCommit}
            title={
              amend
                ? t('commit.amendTitle')
                : stagedCount === 0
                  ? t('commit.stageToCommit')
                  : t('commit.commitStaged')
            }
          >
            <GitCommit size={14} />
            {isCommitting
              ? t('commit.committing')
              : amend
                ? t('commit.amend')
                : commitContext?.branch
                  ? t('commit.toBranch', { branch: commitContext.branch })
                  : t('commit.action')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="w-full h-8 text-xs gap-2"
            onClick={handlePush}
            disabled={!canPush}
            title={
              !onBranch
                ? t('push.detached')
                : !commitContext?.hasUpstream
                  ? t('push.publishTitle')
                  : ahead > 0
                    ? t('push.pushTitle')
                    : t('push.nothingToPush')
            }
          >
            {isPushing ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={14} />}
            {isPushing ? t('push.pushing') : pushLabel}
            {behind > 0 && <span className="text-3xs text-warning">↓{behind}</span>}
          </Button>
        </div>
      </div>

      {/* Diff View */}
      <div className="flex min-w-0 flex-1 flex-col bg-background">
        {diffLayoutMode === 'combined' ? (
          <>
            <div className="flex h-9 items-center justify-between gap-2 border-b border-border/70 bg-sidebar px-2.5 shadow-[inset_0_1px_0_hsl(var(--foreground)/0.025)]">
              <div className="flex items-center gap-2 overflow-hidden min-w-0">
                <Layers size={15} className="text-primary shrink-0" />
                <span className="text-sm font-medium truncate">
                  {t('diff.allChangesCount', { count: formatNumber(combinedFiles.length) })}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {repoReviewNotes.length > 0 && (
                  <SendToAgentMenu
                    itemCount={repoReviewNotes.length}
                    label={t('reviewNotes.sendNotes', { count: repoReviewNotes.length })}
                    buildPayload={buildReviewNotesPayload}
                    onDelivered={handleReviewNotesDelivered}
                    cwd={cwd}
                    scopes={reviewNoteScopes}
                    activeScope="all"
                    onScopeChange={(scopeId) => setNoteScope(scopeId as 'file' | 'all')}
                  />
                )}
                <div
                  className="flex items-center rounded-md bg-secondary/35 p-0.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]"
                  role="group"
                  aria-label={t('diff.viewMode')}
                >
                  <Button
                    type="button"
                    variant={diffViewMode === 'inline' ? 'secondary' : 'ghost'}
                    size="icon"
                    className="h-7 w-7"
                    title={t('diff.inline')}
                    aria-label={t('diff.inline')}
                    aria-pressed={diffViewMode === 'inline'}
                    onClick={() => {
                      setDiffViewMode('inline')
                      saveGitDiffViewMode('inline')
                    }}
                  >
                    <AlignLeft size={14} />
                  </Button>
                  <Button
                    type="button"
                    variant={diffViewMode === 'split' ? 'secondary' : 'ghost'}
                    size="icon"
                    className="h-7 w-7"
                    title={t('diff.sideBySide')}
                    aria-label={t('diff.sideBySide')}
                    aria-pressed={diffViewMode === 'split'}
                    onClick={() => {
                      setDiffViewMode('split')
                      saveGitDiffViewMode('split')
                    }}
                  >
                    <Columns2 size={14} />
                  </Button>
                </div>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
              <GitCombinedDiffView
                cwd={cwd}
                files={combinedFiles}
                diffs={diffs}
                mode={diffViewMode}
                onRequestDiff={handleRequestCombinedDiff}
                onStageHunk={(path, patch) => void runStageHunkForFile(path, patch)}
                onUnstageHunk={(path, patch) => void runUnstageHunkForFile(path, patch)}
              />
            </div>
          </>
        ) : selectedFile ? (
          <>
            <div className="flex h-9 items-center justify-between gap-2 border-b border-border/70 bg-sidebar px-2.5 shadow-[inset_0_1px_0_hsl(var(--foreground)/0.025)]">
              <div className="flex items-center gap-3 overflow-hidden min-w-0">
                <FileCode size={16} className="text-primary shrink-0" />
                <span className="text-sm font-medium truncate">{selectedFile}</span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {repoReviewNotes.length > 0 && (
                  <SendToAgentMenu
                    itemCount={activeReviewNotes.length}
                    label={
                      activeReviewNotes.length > 0
                        ? t('reviewNotes.sendNotes', { count: activeReviewNotes.length })
                        : t('reviewNotes.sendToAgent')
                    }
                    buildPayload={buildReviewNotesPayload}
                    onDelivered={handleReviewNotesDelivered}
                    cwd={cwd}
                    scopes={reviewNoteScopes}
                    activeScope={effectiveNoteScope}
                    onScopeChange={(scopeId) => setNoteScope(scopeId as 'file' | 'all')}
                  />
                )}
                <div
                  className="flex items-center rounded-md bg-secondary/35 p-0.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]"
                  role="group"
                  aria-label={t('diff.viewMode')}
                >
                  <Button
                    type="button"
                    variant={diffViewMode === 'inline' ? 'secondary' : 'ghost'}
                    size="icon"
                    className="h-7 w-7"
                    title={t('diff.inline')}
                    aria-label={t('diff.inline')}
                    aria-pressed={diffViewMode === 'inline'}
                    onClick={() => {
                      setDiffViewMode('inline')
                      saveGitDiffViewMode('inline')
                    }}
                  >
                    <AlignLeft size={14} />
                  </Button>
                  <Button
                    type="button"
                    variant={diffViewMode === 'split' ? 'secondary' : 'ghost'}
                    size="icon"
                    className="h-7 w-7"
                    title={t('diff.sideBySide')}
                    aria-label={t('diff.sideBySide')}
                    aria-pressed={diffViewMode === 'split'}
                    onClick={() => {
                      setDiffViewMode('split')
                      saveGitDiffViewMode('split')
                    }}
                  >
                    <Columns2 size={14} />
                  </Button>
                </div>
                <span className="label-group text-muted-foreground">
                  {selectedStaged ? t('diff.staged') : t('diff.workingTree')}
                </span>
              </div>
            </div>
            <ScrollArea className="flex-1 font-mono text-xs">
              {currentDiff === undefined || currentDiff === null ? (
                <div className="h-full flex items-center justify-center text-muted-foreground">
                  <RefreshCw className="animate-spin mr-2" size={16} />
                  {t('diff.loading')}
                </div>
              ) : currentDiff.trim().length > 0 ? (
                <GitDiffView
                  diff={currentDiff}
                  mode={diffViewMode}
                  cwd={cwd}
                  filePath={selectedFile ?? undefined}
                  diffSide={selectedStaged ? 'staged' : 'unstaged'}
                  onStageHunk={runStageHunk}
                  onUnstageHunk={runUnstageHunk}
                />
              ) : (
                <div className="h-full flex flex-col items-center justify-center text-muted-foreground p-8 text-center">
                  <div className="w-10 h-10 rounded-full bg-secondary flex items-center justify-center mb-3 text-muted-foreground/60">
                    <FileText size={18} />
                  </div>
                  <h3 className="text-sm font-medium text-foreground mb-1">
                    {t('diff.noAvailable')}
                  </h3>
                  <p className="text-xs max-w-[260px]">{t('diff.unavailableDescription')}</p>
                </div>
              )}
            </ScrollArea>
          </>
        ) : (
          <div className="h-full flex flex-col items-center justify-center text-muted-foreground p-8 text-center">
            <div className="w-12 h-12 rounded-full bg-secondary flex items-center justify-center mb-4 text-muted-foreground/50">
              <GitBranch size={24} />
            </div>
            <h3 className="text-sm font-medium text-foreground mb-1">{t('diff.selectFile')}</h3>
            <p className="text-xs max-w-[240px]">{t('diff.selectFileDescription')}</p>
            {combinedFiles.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-4 h-7 gap-1.5 text-xs"
                onClick={() => setDiffLayoutMode('combined')}
              >
                <Layers size={13} />
                {t('diff.viewAllCombined', { count: formatNumber(combinedFiles.length) })}
              </Button>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        isOpen={confirmDiscardOpen}
        variant="danger"
        title={t('discard.title')}
        message={
          discardTargets.length > 1
            ? t('discard.multiple', {
                count: discardTargets.length,
                formattedCount: formatNumber(discardTargets.length)
              })
            : discardTargets[0]
              ? t('discard.single', { path: discardTargets[0] })
              : ''
        }
        confirmLabel={t('discard.confirm')}
        isLoading={isMutating}
        onConfirm={confirmDiscard}
        onCancel={() => {
          setConfirmDiscardOpen(false)
          setDiscardTargets([])
        }}
      />

      <ConfirmDialog
        isOpen={confirmAmendOpen}
        variant="danger"
        title={t('commit.amendPushedTitle')}
        message={t('commit.amendPushedMessage')}
        confirmLabel={t('commit.amendAnyway')}
        isLoading={isCommitting}
        onConfirm={runCommit}
        onCancel={() => setConfirmAmendOpen(false)}
      />

      <Dialog open={isCreateBranchOpen} onOpenChange={setIsCreateBranchOpen}>
        <DialogContent className="sm:max-w-[425px]">
          <DialogHeader>
            <DialogTitle>{t('branch.createTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2 text-xs">
            <div className="space-y-1">
              <label className="text-muted-foreground">{t('branch.nameLabel')}</label>
              <input
                type="text"
                className="h-8 w-full rounded-md border-0 bg-secondary/35 px-3 py-1.5 text-xs outline-none transition-[background-color] duration-150 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                placeholder={t('branch.namePlaceholder')}
                value={branchNameInput}
                onChange={(e) => setBranchNameInput(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setIsCreateBranchOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="default"
              size="sm"
              onClick={handleCreateBranch}
              disabled={!branchNameInput.trim() || isMutating || isGenerating}
            >
              {t('branch.createAndSwitch')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isStashOpen} onOpenChange={setIsStashOpen}>
        <DialogContent className="sm:max-w-[425px]">
          <DialogHeader>
            <DialogTitle>{t('stash.dialogTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2 text-xs">
            <div className="space-y-1">
              <label className="text-muted-foreground">{t('stash.messageOptional')}</label>
              <input
                type="text"
                className="h-8 w-full rounded-md border-0 bg-secondary/35 px-3 py-1.5 text-xs outline-none transition-[background-color] duration-150 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                placeholder={t('stash.placeholder')}
                value={stashMessage}
                onChange={(e) => setStashMessage(e.target.value)}
              />
            </div>
            <label className="flex items-center gap-2 cursor-pointer select-none text-2xs">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-primary"
                checked={stashIncludeUntracked}
                onChange={(e) => setStashIncludeUntracked(e.target.checked)}
              />
              {t('stash.includeUntracked')}
            </label>
          </div>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setIsStashOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="default"
              size="sm"
              onClick={handleStashSave}
              disabled={isMutating || isGenerating}
            >
              {t('stash.action')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmBranchSwitchOpen} onOpenChange={setConfirmBranchSwitchOpen}>
        <DialogContent className="sm:max-w-[425px]">
          <DialogHeader>
            <DialogTitle>{t('branch.uncommittedTitle')}</DialogTitle>
          </DialogHeader>
          <div className="py-2 text-xs text-muted-foreground space-y-2">
            <p>{t('branch.uncommittedMessage', { branch: pendingBranchName })}</p>
            <ul className="list-disc pl-4 space-y-1">
              <li>{t('branch.bringDescription')}</li>
              <li>{t('branch.stashDescription')}</li>
            </ul>
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="ghost" size="sm" onClick={() => setConfirmBranchSwitchOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => handleExecuteSwitchBranch('bring')}
              disabled={isMutating || isGenerating}
            >
              {t('branch.bringChanges')}
            </Button>
            <Button
              variant="default"
              size="sm"
              onClick={() => handleExecuteSwitchBranch('stash')}
              disabled={isMutating || isGenerating}
            >
              {t('branch.stashAndSwitch')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function SectionHeader({
  label,
  count,
  selectionCount,
  children
}: {
  label: string
  count: number
  selectionCount: number
  children?: React.ReactNode
}) {
  const { t } = useTranslation('git')

  return (
    <div className="group/section flex items-center justify-between px-2 py-1">
      <div className="label-group text-muted-foreground flex items-center gap-2">
        <ChevronDown size={12} />
        {label} ({formatNumber(count)})
        {selectionCount > 1 && (
          <span className="text-primary normal-case font-medium">
            ·{' '}
            {t('changes.selectedCount', {
              count: selectionCount,
              formattedCount: formatNumber(selectionCount)
            })}
          </span>
        )}
      </div>
      <div className="flex items-center gap-0.5 opacity-60 group-hover/section:opacity-100 focus-within:opacity-100 transition-opacity">
        {children}
      </div>
    </div>
  )
}

function SectionAction({
  icon,
  label,
  onClick,
  disabled,
  variant
}: {
  icon: React.ReactNode
  label: string
  onClick: () => void
  disabled?: boolean
  variant?: 'danger'
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex h-6 w-6 items-center justify-center rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed',
        variant === 'danger'
          ? 'text-muted-foreground hover:bg-destructive/10 hover:text-destructive'
          : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
      )}
    >
      {icon}
    </button>
  )
}

function RowAction({
  icon,
  label,
  onClick,
  disabled,
  variant
}: {
  icon: React.ReactNode
  label: string
  onClick: () => void
  disabled?: boolean
  variant?: 'danger'
}) {
  // Stop the click from bubbling to the row, which would otherwise change the
  // selection / diff target instead of running the action.
  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    onClick()
  }
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={handleClick}
      className={cn(
        'flex h-6 w-6 items-center justify-center rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed',
        variant === 'danger'
          ? 'text-muted-foreground hover:bg-destructive/10 hover:text-destructive'
          : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
      )}
    >
      {icon}
    </button>
  )
}

const GIT_STATUS_LABEL_KEYS = {
  added: 'status.added',
  modified: 'status.modified',
  deleted: 'status.deleted',
  renamed: 'status.renamed',
  untracked: 'status.untracked',
  staged: 'status.staged'
} as const satisfies Record<GitFileStatus, string>

function GitStatusBadge({ status }: { status: GitFileStatus }) {
  const { t } = useTranslation('git')
  const label = t(GIT_STATUS_LABEL_KEYS[status])
  let icon: React.ReactNode
  switch (status) {
    case 'added':
      icon = <Plus className="text-success" size={14} aria-hidden />
      break
    case 'modified':
      icon = <Pencil className="text-warning" size={14} aria-hidden />
      break
    case 'deleted':
      icon = <Minus className="text-destructive" size={14} aria-hidden />
      break
    case 'renamed':
      icon = <RotateCcw className="text-connection" size={14} aria-hidden />
      break
    case 'untracked':
      icon = <FileQuestion className="text-warning" size={14} aria-hidden />
      break
    case 'staged':
      icon = <Check className="text-primary" size={14} aria-hidden />
      break
    default:
      icon = <FileCode size={14} aria-hidden />
  }

  return (
    <div
      className="flex h-5 w-5 shrink-0 items-center justify-center"
      title={label}
      aria-label={label}
    >
      {icon}
    </div>
  )
}

function GitFileContextMenuContent({
  file,
  staged,
  disabled,
  agentTargets,
  onToggleStage,
  onDiscard,
  onCopyRelativePath,
  onCopyAbsolutePath,
  onRevealInFinder,
  onSendToAgent
}: {
  file: { path: string; status: GitFileStatus }
  staged: boolean
  disabled: boolean
  agentTargets: AgentDeliveryTarget[]
  onToggleStage: () => void
  onDiscard?: () => void
  onCopyRelativePath: () => void
  onCopyAbsolutePath: () => void
  onRevealInFinder: () => void
  onSendToAgent: (target: AgentDeliveryTarget) => void
}) {
  const { t } = useTranslation('git')

  return (
    <ContextMenuContent className="w-56">
      <ContextMenuItem disabled={disabled} onSelect={onToggleStage}>
        {staged ? <Minus className="mr-2 h-3.5 w-3.5" /> : <Plus className="mr-2 h-3.5 w-3.5" />}
        {staged ? t('changes.unstage') : t('changes.stage')}
      </ContextMenuItem>
      {!staged && onDiscard && (
        <ContextMenuItem variant="destructive" disabled={disabled} onSelect={onDiscard}>
          <RotateCcw className="mr-2 h-3.5 w-3.5" />
          {t('changes.discard')}
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      {agentTargets.length > 0 ? (
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <Send className="mr-2 h-3.5 w-3.5" />
            {t('fileActions.sendToAgent')}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-56">
            {agentTargets.map((target) => (
              <ContextMenuItem
                key={target.id}
                onSelect={() => onSendToAgent(target)}
                className="flex items-center gap-2"
              >
                <AgentStatusDot status={target.status} />
                <span className="truncate">{target.label}</span>
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
      ) : (
        <ContextMenuItem disabled>
          <Send className="mr-2 h-3.5 w-3.5" />
          {t('fileActions.sendToAgent')}
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={onCopyRelativePath}>
        <Copy className="mr-2 h-3.5 w-3.5" />
        {t('fileActions.copyRelativePath')}
      </ContextMenuItem>
      <ContextMenuItem onSelect={onCopyAbsolutePath}>
        <Copy className="mr-2 h-3.5 w-3.5" />
        {t('fileActions.copyAbsolutePath')}
      </ContextMenuItem>
      {isTauriContext() && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={onRevealInFinder}>
            <FolderOpen className="mr-2 h-3.5 w-3.5" />
            {t('fileActions.revealInFinder')}
          </ContextMenuItem>
        </>
      )}
    </ContextMenuContent>
  )
}

function FileItem({
  file,
  isActive,
  isSelected,
  onClick,
  contextMenu,
  children
}: {
  file: { path: string; status: GitFileStatus }
  isActive: boolean
  isSelected: boolean
  onClick: (e: React.MouseEvent | React.KeyboardEvent) => void
  contextMenu?: React.ReactNode
  children?: React.ReactNode
}) {
  const fileName = file.path.split('/').pop() || file.path
  const dirName = file.path.includes('/') ? file.path.substring(0, file.path.lastIndexOf('/')) : ''

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.currentTarget !== e.target) {
      return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onClick(e)
    }
  }

  const row = (
    <div
      role="option"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={handleKeyDown}
      onContextMenu={(e) => {
        if (contextMenu) e.stopPropagation()
      }}
      aria-selected={isSelected || isActive}
      className={cn(
        'group/row flex h-7 w-full cursor-pointer select-none items-center gap-3 rounded-sm px-2 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
        isSelected
          ? 'bg-sidebar-accent text-foreground ring-1 ring-inset ring-primary/35'
          : isActive
            ? 'bg-sidebar-accent/80 text-foreground ring-1 ring-inset ring-ring/40'
            : 'text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground'
      )}
    >
      <GitStatusBadge status={file.status} />
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        <span className="text-2xs font-medium truncate leading-tight">{fileName}</span>
        {dirName && <span className="text-4xs truncate opacity-50 leading-tight">{dirName}</span>}
      </div>
      <div
        className={cn(
          'flex shrink-0 items-center gap-0.5 transition-opacity focus-within:opacity-100',
          isSelected || isActive ? 'opacity-100' : 'opacity-60 group-hover/row:opacity-100'
        )}
      >
        {children}
      </div>
    </div>
  )

  if (!contextMenu) {
    return row
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      {contextMenu}
    </ContextMenu>
  )
}
