import { Search, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/shallow'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { jumpToAttentionItem } from '@/hooks/use-attention-bridge'
import { cn } from '@/lib/utils'
import { useAgentHookStateStore } from '@/stores/agent-hook-state-store'
import {
  type AgentSignalState,
  type AttentionItem,
  isUrgentAttentionKind,
  selectOrderedAttentionItems,
  useAttentionStore
} from '@/stores/attention-store'
import {
  canShortcutRunInContext,
  matchesShortcut,
  shouldAppHandleTerminalShortcut,
  useKeyboardShortcutsStore
} from '@/stores/keyboard-shortcuts-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { AgentStateDot } from './AgentStateDot'

export const OPEN_AGENT_STATUS_DRAWER_EVENT = 'se:open-agent-status-drawer'

type StatusColumnKey = 'needs_you' | 'working' | 'done'

interface StatusCardEntry {
  id: string
  column: StatusColumnKey
  signal: AgentSignalState
  projectId: string
  projectName: string
  terminalId?: string
  worktreeId?: string
  title: string
  detail?: string
  toolName?: string
  branch?: string
  updatedAt: number
  attentionItem?: AttentionItem
}

export interface AgentStatusDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Optional custom jump handler (defaults to `jumpToAttentionItem`). */
  onJump?: (target: {
    projectId: string
    terminalId?: string
    worktreeId?: string
    attentionItem?: AttentionItem
  }) => void
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

function formatRelativeTime(timestamp: number): string {
  const deltaSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (deltaSec < 60) return 'now'
  const deltaMin = Math.floor(deltaSec / 60)
  if (deltaMin < 60) return `${deltaMin}m`
  const deltaHr = Math.floor(deltaMin / 60)
  if (deltaHr < 24) return `${deltaHr}h`
  return `${Math.floor(deltaHr / 24)}d`
}

const CARD_ACCENT_CLASS: Readonly<Record<StatusColumnKey, string>> = {
  needs_you: 'border-l-warning',
  working: 'border-l-primary',
  done: 'border-l-connection'
}

/**
 * Global 3-column Agent Status Drawer (P1-8):
 * `Needs You / Working / Done` with neutral column surfaces, card-only status
 * color accents, instant search filter, and click-to-jump navigation.
 */
export function AgentStatusDrawer({
  open,
  onOpenChange,
  onJump
}: AgentStatusDrawerProps): React.JSX.Element {
  const [query, setQuery] = useState('')

  const { items, mutedScopeIds } = useAttentionStore(
    useShallow((state) => ({
      items: state.items,
      mutedScopeIds: state.mutedScopeIds
    }))
  )
  const hookStates = useAgentHookStateStore((state) => state.states)
  const projects = useProjectStore((state) => state.projects)
  const terminals = useTerminalStore((state) => state.terminals)

  // Listen for Mod+Shift+A (`openAgentStatusDrawer`) and custom event
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      const shortcutStore = useKeyboardShortcutsStore.getState()
      const shortcut = shortcutStore.shortcuts.openAgentStatusDrawer
      const activeKey = shortcut?.customKey ?? shortcut?.defaultKey
      if (!activeKey || !matchesShortcut(event, activeKey)) return
      if (!canShortcutRunInContext(shortcut, { inTextField: isEditableTarget(event.target) }))
        return
      if (
        !shouldAppHandleTerminalShortcut(
          'openAgentStatusDrawer',
          shortcutStore.terminalShortcutPolicy
        )
      ) {
        return
      }
      event.preventDefault()
      onOpenChange(!open)
    }

    const handleCustomOpen = (): void => {
      onOpenChange(true)
    }

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener(OPEN_AGENT_STATUS_DRAWER_EVENT, handleCustomOpen)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener(OPEN_AGENT_STATUS_DRAWER_EVENT, handleCustomOpen)
    }
  }, [open, onOpenChange])

  const entries = useMemo<StatusCardEntry[]>(() => {
    const projectMap = new Map(projects.map((p) => [p.id, p]))
    const terminalMap = new Map(terminals.map((t) => [t.id, t]))
    const placedTerminals = new Set<string>()
    const result: StatusCardEntry[] = []

    const resolveProjectName = (projectId: string): string =>
      projectMap.get(projectId)?.name ?? 'Workspace'

    const resolveBranch = (
      projectId: string,
      terminalId?: string,
      worktreeId?: string
    ): string | undefined => {
      const terminal = terminalId ? terminalMap.get(terminalId) : undefined
      if (terminal?.gitBranch) return terminal.gitBranch
      const project = projectMap.get(projectId)
      if (worktreeId) {
        const wt = project?.worktrees?.find((w) => w.id === worktreeId)
        if (wt?.branch) return wt.branch
      }
      return project?.gitBranch
    }

    // 1. Attention queue items — Needs You first (approval/question/error)
    const orderedAttention = selectOrderedAttentionItems(items, mutedScopeIds, {
      includeRead: false,
      includeMuted: false
    })
    for (const item of orderedAttention) {
      if (isUrgentAttentionKind(item.kind) || item.kind === 'error') {
        if (item.terminalId) placedTerminals.add(item.terminalId)
        result.push({
          id: item.id,
          column: 'needs_you',
          signal: 'needs_you',
          projectId: item.projectId,
          projectName: resolveProjectName(item.projectId),
          terminalId: item.terminalId,
          worktreeId: item.worktreeId,
          title: item.title,
          detail: item.detail,
          toolName: item.toolName,
          branch: resolveBranch(item.projectId, item.terminalId, item.worktreeId),
          updatedAt: item.updatedAt,
          attentionItem: item
        })
      }
    }

    // 2. Hook states in needs_approval / blocked / error not already placed
    for (const hook of Object.values(hookStates)) {
      if (
        (hook.state === 'needs_approval' || hook.state === 'blocked' || hook.state === 'error') &&
        !placedTerminals.has(hook.terminal_id)
      ) {
        placedTerminals.add(hook.terminal_id)
        const terminal = terminalMap.get(hook.terminal_id)
        const projectId = hook.project_id || terminal?.projectId || ''
        result.push({
          id: `hook:${hook.terminal_id}`,
          column: 'needs_you',
          signal: 'needs_you',
          projectId,
          projectName: resolveProjectName(projectId),
          terminalId: hook.terminal_id,
          worktreeId: terminal?.worktreeId,
          title: terminal?.name ?? hook.identity.adapter_id,
          detail: hook.tool_name ?? hook.state.replace('_', ' '),
          toolName: hook.tool_name,
          branch: resolveBranch(projectId, hook.terminal_id, terminal?.worktreeId),
          updatedAt: hook.hook_at ?? Date.now()
        })
      }
    }

    // 3. Working — hook states in `busy` + terminals with `agentState === 'working'`
    for (const hook of Object.values(hookStates)) {
      if (hook.state === 'busy' && !placedTerminals.has(hook.terminal_id)) {
        placedTerminals.add(hook.terminal_id)
        const terminal = terminalMap.get(hook.terminal_id)
        const projectId = hook.project_id || terminal?.projectId || ''
        result.push({
          id: `hook-busy:${hook.terminal_id}`,
          column: 'working',
          signal: 'working',
          projectId,
          projectName: resolveProjectName(projectId),
          terminalId: hook.terminal_id,
          worktreeId: terminal?.worktreeId,
          title: terminal?.name ?? hook.identity.adapter_id,
          detail: hook.tool_name,
          toolName: hook.tool_name,
          branch: resolveBranch(projectId, hook.terminal_id, terminal?.worktreeId),
          updatedAt: hook.hook_at ?? Date.now()
        })
      }
    }
    for (const terminal of terminals) {
      if (terminal.agentState === 'working' && !placedTerminals.has(terminal.id)) {
        placedTerminals.add(terminal.id)
        const projectId = terminal.projectId ?? ''
        result.push({
          id: `term-working:${terminal.id}`,
          column: 'working',
          signal: 'working',
          projectId,
          projectName: resolveProjectName(projectId),
          terminalId: terminal.id,
          worktreeId: terminal.worktreeId,
          title: terminal.agentName ?? terminal.name,
          branch: resolveBranch(projectId, terminal.id, terminal.worktreeId),
          updatedAt: terminal.lastActivityTimestamp ?? Date.now()
        })
      }
    }

    // 4. Done — attention done/exited items + ready idle hook states
    for (const item of orderedAttention) {
      if (item.kind === 'done' || item.kind === 'exited') {
        if (item.terminalId && placedTerminals.has(item.terminalId)) continue
        if (item.terminalId) placedTerminals.add(item.terminalId)
        result.push({
          id: item.id,
          column: 'done',
          signal: 'done_unread',
          projectId: item.projectId,
          projectName: resolveProjectName(item.projectId),
          terminalId: item.terminalId,
          worktreeId: item.worktreeId,
          title: item.title,
          detail: item.detail,
          branch: resolveBranch(item.projectId, item.terminalId, item.worktreeId),
          updatedAt: item.updatedAt,
          attentionItem: item
        })
      }
    }
    for (const hook of Object.values(hookStates)) {
      if (hook.state === 'idle' && hook.ready && !placedTerminals.has(hook.terminal_id)) {
        placedTerminals.add(hook.terminal_id)
        const terminal = terminalMap.get(hook.terminal_id)
        const projectId = hook.project_id || terminal?.projectId || ''
        result.push({
          id: `hook-done:${hook.terminal_id}`,
          column: 'done',
          signal: 'idle',
          projectId,
          projectName: resolveProjectName(projectId),
          terminalId: hook.terminal_id,
          worktreeId: terminal?.worktreeId,
          title: terminal?.name ?? hook.identity.adapter_id,
          branch: resolveBranch(projectId, hook.terminal_id, terminal?.worktreeId),
          updatedAt: hook.hook_at ?? Date.now()
        })
      }
    }

    return result
  }, [items, mutedScopeIds, hookStates, projects, terminals])

  const normalizedQuery = query.trim().toLowerCase()
  const filteredEntries = useMemo(() => {
    if (!normalizedQuery) return entries
    return entries.filter((entry) => {
      const haystack = [entry.title, entry.projectName, entry.branch, entry.toolName, entry.detail]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return haystack.includes(normalizedQuery)
    })
  }, [entries, normalizedQuery])

  const columns = useMemo(
    () => [
      {
        key: 'needs_you' as const,
        label: 'Needs You',
        items: filteredEntries.filter((e) => e.column === 'needs_you')
      },
      {
        key: 'working' as const,
        label: 'Working',
        items: filteredEntries.filter((e) => e.column === 'working')
      },
      {
        key: 'done' as const,
        label: 'Done',
        items: filteredEntries.filter((e) => e.column === 'done')
      }
    ],
    [filteredEntries]
  )

  const handleCardClick = (entry: StatusCardEntry): void => {
    if (onJump) {
      onJump({
        projectId: entry.projectId,
        terminalId: entry.terminalId,
        worktreeId: entry.worktreeId,
        attentionItem: entry.attentionItem
      })
    } else if (entry.attentionItem) {
      jumpToAttentionItem(entry.attentionItem)
    } else {
      jumpToAttentionItem({
        id: entry.id,
        kind: entry.column === 'needs_you' ? 'question' : 'done',
        projectId: entry.projectId,
        terminalId: entry.terminalId,
        worktreeId: entry.worktreeId,
        title: entry.title,
        createdAt: entry.updatedAt,
        updatedAt: entry.updatedAt,
        read: false,
        pinned: false
      })
    }
    onOpenChange(false)
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-[min(92vw,920px)] flex-col gap-3 p-4 sm:max-w-4xl"
        data-testid="agent-status-drawer"
      >
        <SheetHeader className="flex-row items-center justify-between space-y-0 pr-8">
          <div className="flex items-center gap-2">
            <SheetTitle className="text-sm font-semibold">Agent Status</SheetTitle>
            <span className="rounded-full bg-secondary px-2 py-0.5 font-mono text-3xs text-secondary-foreground">
              {filteredEntries.length}
            </span>
          </div>
          <div className="relative w-56">
            <Search
              className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter..."
              aria-label="Filter agents"
              data-testid="agent-status-search"
              className="h-7 w-full rounded-sm border border-input bg-background pl-7 pr-6 text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/40 [&::-webkit-search-cancel-button]:hidden"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="Clear filter"
                className="absolute right-1 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </SheetHeader>

        {/* Neutral 3-column board; status accents live strictly on individual cards */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden md:grid-cols-3">
          {columns.map((column) => (
            <section
              key={column.key}
              aria-label={column.label}
              data-testid={`agent-status-column-${column.key}`}
              className="flex min-h-0 flex-col rounded-md border border-border/60 bg-muted/20"
            >
              <header className="flex h-8 shrink-0 items-center justify-between border-b border-border/50 px-2.5">
                <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {column.label}
                </span>
                <span className="font-mono text-3xs text-muted-foreground">
                  {column.items.length}
                </span>
              </header>

              <div className="flex-1 space-y-1.5 overflow-y-auto p-2">
                {column.items.length === 0 ? (
                  <div className="flex h-12 items-center justify-center text-2xs text-muted-foreground/60">
                    —
                  </div>
                ) : (
                  column.items.map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => handleCardClick(entry)}
                      data-testid={`agent-status-card-${entry.id}`}
                      className={cn(
                        'flex w-full flex-col gap-1 rounded-sm border border-border/60 border-l-2 bg-card px-2.5 py-2 text-left transition-colors hover:bg-secondary/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                        CARD_ACCENT_CLASS[entry.column]
                      )}
                    >
                      <div className="flex items-center gap-1.5">
                        <AgentStateDot state={entry.signal} />
                        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                          {entry.title}
                        </span>
                        <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                          {formatRelativeTime(entry.updatedAt)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                        <span className="truncate">{entry.projectName}</span>
                        {entry.branch && (
                          <span className="truncate font-mono text-3xs text-muted-foreground/80">
                            · {entry.branch}
                          </span>
                        )}
                      </div>
                      {(entry.toolName || entry.detail) && (
                        <div className="truncate font-mono text-3xs text-muted-foreground/80">
                          {entry.toolName ?? entry.detail}
                        </div>
                      )}
                    </button>
                  ))
                )}
              </div>
            </section>
          ))}
        </div>
      </SheetContent>
    </Sheet>
  )
}
