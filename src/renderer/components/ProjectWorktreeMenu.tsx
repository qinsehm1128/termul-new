import {
  Bell,
  BellOff,
  Check,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Plus,
  Trash2
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/shallow'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import { AgentStateDot } from '@/components/workspace/AgentStateDot'
import { reconcileProjectWorktreesNow } from '@/hooks/use-projects-persistence'
import { toast } from '@/hooks/use-toast'
import { worktreeApi } from '@/lib/api'
import { requestConfirm } from '@/lib/in-app-confirm'
import { getRevealInFileManagerLabel } from '@/lib/link-actions'
import { openerApi } from '@/lib/tauri-opener-api'
import { cn } from '@/lib/utils'
import { type ListeningPort, worktreeOpsApi } from '@/lib/worktree-ops-api'
import { useAgentHookStateStore } from '@/stores/agent-hook-state-store'
import {
  type AgentSignalState,
  computeAgentSignalState,
  isAttentionItemMuted,
  isUrgentAttentionKind,
  useAttentionStore
} from '@/stores/attention-store'
import { useTerminalStore } from '@/stores/terminal-store'
import type { Project, Worktree } from '@/types/project'

interface ProjectWorktreeMenuProps {
  project: Project
  /** `worktreeId` is null for the project's own checkout. */
  onOpenWorktreeTerminal: (projectId: string, worktreeId: string | null) => void
  onCreateWorktree: (projectId: string) => void
}

export function normalizeWorktreePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

function samePath(a: string, b: string): boolean {
  return normalizeWorktreePath(a) === normalizeWorktreePath(b)
}

/** Return linked worktrees for a project (excluding the root/main checkout). */
export function getLinkedWorktrees(project: Project): Worktree[] {
  const projectPath = project.path ?? ''
  return (project.worktrees ?? []).filter((w) => !samePath(w.path, projectPath))
}

// The menu lives in a portal, but React still bubbles its events through the
// component tree: without this a pick would also click, key or right-click the
// project row underneath.
const stopRowEvent = (e: React.SyntheticEvent): void => {
  e.stopPropagation()
}

/**
 * The project row's worktree button: lists the checkouts git knows about and
 * opens a terminal in the one picked, or starts the new-worktree flow.
 */
export function ProjectWorktreeMenu({
  project,
  onOpenWorktreeTerminal,
  onCreateWorktree
}: ProjectWorktreeMenuProps): React.JSX.Element {
  const { t } = useTranslation('projects')
  const projectPath = project.path ?? ''
  // `git worktree list` names the main checkout too; it is the root entry here.
  const mainCheckout = project.worktrees?.find((w) => samePath(w.path, projectPath))
  const linked = getLinkedWorktrees(project)
  const activeLinkedId = linked.some((w) => w.id === project.activeWorktreeId)
    ? project.activeWorktreeId
    : null

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        // Opening is the moment to look again: worktrees added from a shell
        // since the last pass should be in the list the user is reading.
        if (open) void reconcileProjectWorktreesNow(project.id)
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          onClick={stopRowEvent}
          onKeyDown={stopRowEvent}
          className={cn(
            'mr-1 inline-flex size-4 shrink-0 items-center justify-center rounded-sm transition-colors hover:bg-sidebar-accent hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground',
            linked.length > 0 ? 'text-sidebar-foreground' : 'text-muted-foreground/60'
          )}
          title={t('worktreeMenu.title')}
          aria-label={t('worktreeMenu.openFor', { name: project.name })}
          data-testid={`project-worktree-menu-${project.id}`}
        >
          <GitBranch size={11} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-64"
        onClick={stopRowEvent}
        onKeyDown={stopRowEvent}
        onContextMenu={stopRowEvent}
      >
        <DropdownMenuLabel>{t('worktreeMenu.title')}</DropdownMenuLabel>
        <DropdownMenuItem
          title={[project.name, mainCheckout?.branch ?? project.gitBranch, projectPath]
            .filter(Boolean)
            .join('\n')}
          onSelect={() => onOpenWorktreeTerminal(project.id, null)}
        >
          <FolderGit2 className="mr-2 h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{t('worktreeMenu.root')}</span>
          {mainCheckout && (
            <span className="ml-2 max-w-24 truncate text-xs text-muted-foreground">
              {mainCheckout.branch}
            </span>
          )}
          <Check className={cn('ml-2 h-3.5 w-3.5 shrink-0', activeLinkedId && 'invisible')} />
        </DropdownMenuItem>
        {linked.map((worktree) => (
          <DropdownMenuItem
            key={worktree.id}
            title={[
              worktree.name,
              worktree.branch !== worktree.name ? worktree.branch : null,
              worktree.path
            ]
              .filter(Boolean)
              .join('\n')}
            onSelect={() => onOpenWorktreeTerminal(project.id, worktree.id)}
          >
            <GitBranch className="mr-2 h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{worktree.name}</span>
            {worktree.branch !== worktree.name && (
              <span className="ml-2 max-w-24 truncate text-xs text-muted-foreground">
                {worktree.branch}
              </span>
            )}
            <Check
              className={cn(
                'ml-2 h-3.5 w-3.5 shrink-0',
                worktree.id !== activeLinkedId && 'invisible'
              )}
            />
          </DropdownMenuItem>
        ))}
        {linked.length === 0 && (
          <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('worktreeMenu.empty')}</p>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onCreateWorktree(project.id)}>
          <Plus className="mr-2 h-4 w-4" /> {t('worktreeMenu.create')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface WorktreeSubRowsProps {
  project: Project
  worktrees: Worktree[]
  onOpenWorktreeTerminal: (projectId: string, worktreeId: string | null) => void
}

/**
 * First-class minimal 26px worktree sub-rows with right-side HoverCard and
 * strict 4-state AgentSignalState dot (P0-6).
 */
export function WorktreeSubRows({
  project,
  worktrees,
  onOpenWorktreeTerminal
}: WorktreeSubRowsProps): React.JSX.Element | null {
  const { t: tWorkspace } = useTranslation('workspace')
  const [portsByPath, setPortsByPath] = useState<Record<string, ListeningPort[]>>({})
  const [removingId, setRemovingId] = useState<string | null>(null)

  const terminals = useTerminalStore(
    useShallow((state) => state.terminals.filter((t) => t.projectId === project.id))
  )
  const hookStates = useAgentHookStateStore((state) => state.states)
  const { attentionItems, mutedScopeIds, toggleMuteScope } = useAttentionStore(
    useShallow((state) => ({
      attentionItems: state.items,
      mutedScopeIds: state.mutedScopeIds,
      toggleMuteScope: state.toggleMuteScope
    }))
  )

  const worktreePathsKey = useMemo(() => worktrees.map((w) => w.path).join('\0'), [worktrees])

  // Best-effort listening port scan for visible expanded worktrees
  useEffect(() => {
    if (!worktreePathsKey) return
    let cancelled = false
    const paths = worktreePathsKey.split('\0').filter(Boolean)
    if (paths.length === 0) return

    const scan = async (): Promise<void> => {
      try {
        const res = await worktreeOpsApi.scanPorts(paths)
        if (cancelled || !res.success || !Array.isArray(res.data)) return
        const grouped: Record<string, ListeningPort[]> = {}
        for (const port of res.data) {
          const key = normalizeWorktreePath(port.worktreePath ?? port.cwd ?? '')
          if (!key) continue
          if (!grouped[key]) grouped[key] = []
          grouped[key].push(port)
        }
        setPortsByPath(grouped)
      } catch {
        // Ignore scan failures when port scanner is unavailable.
      }
    }

    void scan()
    const interval = setInterval(() => void scan(), 15_000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [worktreePathsKey])

  const handleRevealInFinder = useCallback(async (worktreePath: string) => {
    const res = await openerApi.revealInFileManager(worktreePath)
    if (!res.success && res.error) {
      toast({ title: res.error, variant: 'destructive' })
    }
  }, [])

  const handleDeleteWorktree = useCallback(
    async (worktree: Worktree) => {
      if (!project.path) return
      setRemovingId(worktree.id)
      try {
        const dirty = await worktreeApi.checkDirty(worktree.path)
        const hasChanges = Boolean(dirty.success && dirty.data?.hasChanges)
        const displayName = worktree.branch || worktree.name
        const confirmed = await requestConfirm({
          title: tWorkspace('worktreeHover.deleteTitle', { name: displayName }),
          message: hasChanges
            ? tWorkspace('worktreeHover.deleteDirtyMessage', { path: worktree.path })
            : tWorkspace('worktreeHover.deleteCleanMessage', { path: worktree.path }),
          confirmLabel: hasChanges
            ? tWorkspace('worktreeHover.forceDelete')
            : tWorkspace('worktreeHover.deleteWorktree'),
          cancelLabel: tWorkspace('cancel'),
          variant: 'danger'
        })
        if (!confirmed) return
        const res = await worktreeApi.remove(project.path, worktree.path, hasChanges)
        if (!res.success) {
          toast({
            title: res.error ?? tWorkspace('worktreeHover.removeFailed'),
            variant: 'destructive'
          })
          return
        }
        await reconcileProjectWorktreesNow(project.id)
      } catch (err) {
        toast({
          title: err instanceof Error ? err.message : tWorkspace('worktreeHover.removeFailed'),
          variant: 'destructive'
        })
      } finally {
        setRemovingId(null)
      }
    },
    [project.id, project.path, tWorkspace]
  )

  if (worktrees.length === 0) return null

  return (
    <div
      className="ml-4 flex flex-col border-l border-sidebar-border/60 pl-1.5 py-0.5"
      data-testid={`project-worktree-subrows-${project.id}`}
    >
      {worktrees.map((worktree) => {
        const normalizedWtPath = normalizeWorktreePath(worktree.path)
        const isActiveWorktree = project.activeWorktreeId === worktree.id
        const wtTerminals = terminals.filter(
          (t) =>
            t.worktreeId === worktree.id ||
            (t.cwd && normalizeWorktreePath(t.cwd).startsWith(normalizedWtPath))
        )
        const wtTerminalIds = new Set(wtTerminals.map((t) => t.id))

        const wtAttention = Object.values(attentionItems).filter(
          (item) =>
            !item.read &&
            !isAttentionItemMuted(item, mutedScopeIds) &&
            (item.worktreeId === worktree.id ||
              (item.terminalId !== undefined && wtTerminalIds.has(item.terminalId)) ||
              (item.worktreePath !== undefined &&
                normalizeWorktreePath(item.worktreePath) === normalizedWtPath))
        )

        const wtHooks = Object.values(hookStates).filter(
          (hook) =>
            wtTerminalIds.has(hook.terminal_id) ||
            (hook.identity.cwd &&
              normalizeWorktreePath(hook.identity.cwd).startsWith(normalizedWtPath))
        )

        const hasNeedsYou =
          wtAttention.some((item) => isUrgentAttentionKind(item.kind) || item.kind === 'error') ||
          wtHooks.some(
            (h) => h.state === 'needs_approval' || h.state === 'blocked' || h.state === 'error'
          )
        const isWorking =
          wtHooks.some((h) => h.state === 'busy') ||
          wtTerminals.some((t) => t.agentState === 'working' || t.hasActivity)
        const hasDoneUnread = wtAttention.some(
          (item) => item.kind === 'done' || item.kind === 'exited'
        )

        const signalState: AgentSignalState = computeAgentSignalState({
          hasNeedsYou,
          isWorking,
          hasDoneUnread
        })

        const listeningPorts = portsByPath[normalizedWtPath] ?? []
        const primaryPort = listeningPorts[0]
        const isMuted = mutedScopeIds.includes(worktree.id)
        const displayBranch = worktree.branch || worktree.name

        return (
          <HoverCard key={worktree.id} openDelay={260} closeDelay={120}>
            <HoverCardTrigger asChild>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenWorktreeTerminal(project.id, worktree.id)
                }}
                data-testid={`worktree-subrow-${worktree.id}`}
                data-worktree-active={isActiveWorktree ? 'true' : undefined}
                className={cn(
                  'group mx-0.5 flex h-[26px] w-[calc(100%-0.25rem)] items-center gap-1.5 rounded-sm px-1.5 text-left transition-colors duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  isActiveWorktree
                    ? 'bg-sidebar-accent/80 text-foreground'
                    : 'text-sidebar-foreground/85 hover:bg-sidebar-accent/50 hover:text-foreground'
                )}
              >
                <GitBranch
                  size={11}
                  className={cn(
                    'shrink-0',
                    isActiveWorktree ? 'text-primary' : 'text-muted-foreground/75'
                  )}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate font-mono text-2xs">{displayBranch}</span>

                {primaryPort && (
                  <span
                    data-testid={`worktree-port-pill-${worktree.id}`}
                    className="shrink-0 rounded-sm bg-secondary/80 px-1 py-0.5 font-mono text-3xs leading-none text-secondary-foreground"
                  >
                    :{primaryPort.port}
                    {listeningPorts.length > 1 ? `+${listeningPorts.length - 1}` : ''}
                  </span>
                )}

                {isMuted && (
                  <BellOff
                    size={10}
                    className="shrink-0 text-muted-foreground/60"
                    aria-label={tWorkspace('worktreeHover.muted')}
                  />
                )}

                <AgentStateDot state={signalState} />
              </button>
            </HoverCardTrigger>

            <HoverCardContent
              side="right"
              align="start"
              sideOffset={8}
              className="w-72 p-3"
              onClick={stopRowEvent}
              data-testid={`worktree-hovercard-${worktree.id}`}
            >
              <div className="space-y-2.5">
                {/* Header: Branch + Signal */}
                <div className="flex items-center gap-1.5">
                  <GitBranch className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-foreground">
                    {displayBranch}
                  </span>
                  <AgentStateDot state={signalState} />
                </div>

                {/* Full path */}
                <div className="rounded-sm bg-muted/40 px-2 py-1 font-mono text-3xs text-muted-foreground break-all">
                  {worktree.path}
                </div>

                {/* Active terminals */}
                <div className="flex items-center justify-between text-2xs">
                  <span className="text-muted-foreground">
                    {tWorkspace('worktreeHover.terminals')}
                  </span>
                  <span className="font-mono text-foreground">{wtTerminals.length}</span>
                </div>

                {/* Listening ports */}
                {listeningPorts.length > 0 && (
                  <div className="space-y-1">
                    <span className="text-3xs font-medium text-muted-foreground">
                      {tWorkspace('worktreeHover.listeningPorts')}
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {listeningPorts.map((lp) => (
                        <button
                          key={`${lp.pid}-${lp.port}`}
                          type="button"
                          onClick={() => void openerApi.openUrlWithSystemBrowser(lp.url)}
                          className="inline-flex items-center gap-1 rounded-sm border border-border/70 bg-secondary/60 px-1.5 py-0.5 font-mono text-3xs text-foreground transition-colors hover:bg-secondary"
                          title={`${lp.processName} (${lp.url})`}
                        >
                          <span>:{lp.port}</span>
                          <span className="max-w-20 truncate text-muted-foreground">
                            {lp.processName}
                          </span>
                          <ExternalLink
                            className="size-2.5 text-muted-foreground"
                            aria-hidden="true"
                          />
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Quick actions */}
                <div className="flex items-center justify-end gap-1 border-t border-border/60 pt-2">
                  <button
                    type="button"
                    onClick={() => void handleRevealInFinder(worktree.path)}
                    className="inline-flex size-6 items-center justify-center rounded-sm border border-border/70 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                    title={getRevealInFileManagerLabel()}
                    aria-label={getRevealInFileManagerLabel()}
                  >
                    <FolderOpen className="size-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleMuteScope(worktree.id)}
                    className="inline-flex size-6 items-center justify-center rounded-sm border border-border/70 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                    title={
                      isMuted
                        ? tWorkspace('worktreeHover.unmuteNotifications')
                        : tWorkspace('worktreeHover.muteNotifications')
                    }
                    aria-label={
                      isMuted
                        ? tWorkspace('worktreeHover.unmuteNotifications')
                        : tWorkspace('worktreeHover.muteNotifications')
                    }
                  >
                    {isMuted ? <Bell className="size-3" /> : <BellOff className="size-3" />}
                  </button>
                  <button
                    type="button"
                    disabled={removingId === worktree.id}
                    onClick={() => void handleDeleteWorktree(worktree)}
                    className="inline-flex size-6 items-center justify-center rounded-sm border border-border/70 text-muted-foreground transition-colors hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                    title={tWorkspace('worktreeHover.deleteWorktree')}
                    aria-label={tWorkspace('worktreeHover.deleteWorktree')}
                  >
                    <Trash2 className="size-3" />
                  </button>
                </div>
              </div>
            </HoverCardContent>
          </HoverCard>
        )
      })}
    </div>
  )
}
