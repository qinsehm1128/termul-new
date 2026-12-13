import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FolderGit2,
  GitBranch,
  HelpCircle,
  Loader2,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  Terminal,
  Wallet,
  X
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  actionRequestedBudget,
  autoAttachBadgeMeta,
  buildOrgTree,
  extractWatchEdges,
  formatAgingBadge,
  formatElapsedMs,
  groupBlackboards,
  nodeDisplayName,
  sortCallbackEdges,
  type OrgTopologyState,
  type OrgTreeNode
} from '@qb/core/org-store'
import type {
  OrgActionQueueItem,
  OrgTopologyNode,
  ResolveOrgActionRequest,
  TodoItem
} from '@qb/core/types'
import { cn, errorMessage, shortId } from '@qb/core/utils'
import { TodoTreeList } from './TodoTreeList'

type NodeFilter = 'all' | 'running' | 'blocked'

function nodeDotClass(state: string): string {
  switch (state) {
    case 'streaming':
      return 'bg-[var(--qb-run)] qb-dot-pulse'
    case 'waiting_approval':
      return 'bg-destructive'
    case 'blocked':
      return 'bg-[var(--qb-wait)]'
    case 'sleeping':
      return 'bg-[var(--qb-idle)] opacity-60'
    default:
      return 'bg-[var(--qb-idle)]'
  }
}

function tierTag(tier: string): string {
  switch (tier) {
    case 'L0_Commander':
      return 'L0'
    case 'L1_Officer':
      return 'L1'
    case 'L2_Subagent':
      return 'L2'
    default:
      return '终端'
  }
}

function autoAttachClass(tone: string): string {
  switch (tone) {
    case 'run':
      return 'border-[color-mix(in_srgb,var(--qb-run)_40%,transparent)] bg-[color-mix(in_srgb,var(--qb-run)_12%,transparent)] text-[var(--qb-run)]'
    case 'warn':
      return 'border-[color-mix(in_srgb,var(--qb-wait)_45%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_12%,transparent)] text-[var(--qb-wait)]'
    case 'info':
      return 'border-primary/35 bg-primary/10 text-primary'
    case 'detached':
      return 'border-border/80 bg-secondary/70 text-muted-foreground'
    default:
      return 'border-border/60 bg-background/50 text-muted-foreground'
  }
}

function matchesFilter(node: OrgTopologyNode, filter: NodeFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'running') return node.state === 'streaming'
  return node.state === 'blocked' || node.state === 'waiting_approval'
}

function branchHasMatch(branch: OrgTreeNode, filter: NodeFilter): boolean {
  if (matchesFilter(branch.node, filter)) return true
  return branch.children.some((c) => branchHasMatch(c, filter))
}

export function OrgActionCard({
  item,
  nodeName,
  nowMs,
  resolving,
  onResolve,
  onInspectNode
}: {
  item: OrgActionQueueItem
  nodeName: string
  nowMs: number
  resolving: boolean
  onResolve: (req: ResolveOrgActionRequest) => Promise<void>
  onInspectNode: (sessionId: string) => void
}) {
  const budget = actionRequestedBudget(item)
  const aging = formatAgingBadge(item.created_at_ms, nowMs)
  const [answerText, setAnswerText] = useState('')
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string>>({})
  const [toolSteps, setToolSteps] = useState(budget.toolSteps ?? 20)
  const [stallMinutes, setStallMinutes] = useState(budget.stallMinutes ?? 10)

  const kindLabel =
    item.kind === 'child_budget'
      ? '预算申请'
      : item.kind === 'ask'
        ? '等待回答'
        : item.kind === 'child_permission'
          ? '子代理审批'
          : '权限审批'

  const KindIcon =
    item.kind === 'child_budget' ? Wallet : item.kind === 'ask' ? HelpCircle : ShieldAlert

  const submitAsk = () => {
    const parts: string[] = []
    if (item.questions?.length) {
      for (const q of item.questions) {
        const picked = selectedOptions[q.key]
        if (picked) parts.push(`${q.key}: ${picked}`)
      }
    }
    if (answerText.trim()) parts.push(answerText.trim())
    const message = parts.join('\n').trim()
    if (!message || resolving) return
    void onResolve({
      action_id: item.action_id,
      kind: item.kind,
      session_id: item.session_id,
      decision: 'answer',
      message
    })
  }

  return (
    <div
      data-testid={`org-action-${item.action_id}`}
      className={cn(
        'rounded-xl border bg-background/80 p-2.5 shadow-xs',
        aging.tone === 'urgent'
          ? 'border-destructive/60 bg-destructive/5'
          : aging.tone === 'warm'
            ? 'border-[color-mix(in_srgb,var(--qb-wait)_55%,transparent)]'
            : 'border-border/80'
      )}
    >
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => onInspectNode(item.session_id)}
          className="flex min-w-0 items-center gap-1.5 text-left hover:text-primary"
          title={`查看节点 ${nodeName}`}
        >
          <KindIcon
            className={cn(
              'size-3.5 shrink-0',
              item.kind === 'ask'
                ? 'text-primary'
                : aging.tone === 'urgent'
                  ? 'text-destructive'
                  : 'text-[var(--qb-wait)]'
            )}
          />
          <span className="truncate text-[12px] font-semibold text-foreground">{nodeName}</span>
          <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {kindLabel}
          </span>
        </button>
        <span
          className={cn(
            'shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px]',
            aging.tone === 'urgent'
              ? 'bg-destructive/15 font-semibold text-destructive'
              : aging.tone === 'warm'
                ? 'bg-[color-mix(in_srgb,var(--qb-wait)_18%,transparent)] text-[var(--qb-wait)]'
                : 'text-muted-foreground'
          )}
        >
          {aging.label}
        </span>
      </div>

      {item.tool_name ? (
        <div className="mt-1 font-mono text-[11px] font-medium text-primary">{item.tool_name}</div>
      ) : null}
      {item.summary ? (
        <div className="mt-0.5 break-words text-[11.5px] leading-snug text-foreground/90">{item.summary}</div>
      ) : null}

      {item.kind === 'child_budget' ? (
        <div className="mt-2 space-y-2">
          <div className="flex items-center gap-2 text-[11px]">
            <label className="inline-flex items-center gap-1 text-muted-foreground">
              <span>步数</span>
              <input
                type="number"
                min={1}
                max={200}
                value={toolSteps}
                disabled={resolving}
                onChange={(e) => setToolSteps(Math.max(1, Number(e.target.value) || 1))}
                className="h-6 w-14 rounded border border-border bg-background px-1.5 font-mono text-[11px] text-foreground outline-none focus:border-primary"
              />
            </label>
            <label className="inline-flex items-center gap-1 text-muted-foreground">
              <span>分钟</span>
              <input
                type="number"
                min={1}
                max={60}
                value={stallMinutes}
                disabled={resolving}
                onChange={(e) => setStallMinutes(Math.max(1, Number(e.target.value) || 1))}
                className="h-6 w-14 rounded border border-border bg-background px-1.5 font-mono text-[11px] text-foreground outline-none focus:border-primary"
              />
            </label>
          </div>
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={resolving}
              onClick={() =>
                void onResolve({
                  action_id: item.action_id,
                  kind: item.kind,
                  session_id: item.session_id,
                  decision: 'deny'
                })
              }
              className="inline-flex h-6.5 items-center gap-1 rounded-lg border border-border bg-secondary/60 px-2 text-[11px] text-foreground hover:bg-secondary disabled:opacity-45"
            >
              <X className="size-3" />
              <span>拒绝</span>
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() =>
                void onResolve({
                  action_id: item.action_id,
                  kind: item.kind,
                  session_id: item.session_id,
                  decision: 'approve',
                  tool_steps: toolSteps,
                  stall_minutes: stallMinutes
                })
              }
              className="inline-flex h-6.5 items-center gap-1 rounded-lg bg-primary px-2.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
            >
              {resolving ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
              <span>批准预算</span>
            </button>
          </div>
        </div>
      ) : item.kind === 'ask' ? (
        <div className="mt-2 space-y-1.5">
          {item.questions?.map((q) => (
            <div key={q.key} className="space-y-1">
              <div className="text-[11px] font-medium text-foreground">{q.question}</div>
              {q.options.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {q.options.map((opt) => {
                    const active = selectedOptions[q.key] === opt
                    return (
                      <button
                        key={opt}
                        type="button"
                        disabled={resolving}
                        onClick={() =>
                          setSelectedOptions((prev) => ({
                            ...prev,
                            [q.key]: active ? '' : opt
                          }))
                        }
                        className={cn(
                          'rounded-md border px-2 py-0.5 text-[11px] transition-colors',
                          active
                            ? 'border-primary bg-primary/15 text-primary'
                            : 'border-border bg-secondary/50 text-foreground hover:bg-secondary'
                        )}
                      >
                        {opt}
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          ))}
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={answerText}
              disabled={resolving}
              onChange={(e) => setAnswerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  submitAsk()
                }
              }}
              placeholder="输入回复…"
              aria-label={`回复 ${nodeName}`}
              className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-background px-2 text-[11.5px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
            />
            <button
              type="button"
              disabled={resolving || (!answerText.trim() && !Object.values(selectedOptions).some(Boolean))}
              onClick={submitAsk}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-primary px-2.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
            >
              {resolving ? <Loader2 className="size-3 animate-spin" /> : <Send className="size-3" />}
              <span>回复</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
          <button
            type="button"
            disabled={resolving}
            onClick={() =>
              void onResolve({
                action_id: item.action_id,
                kind: item.kind,
                session_id: item.session_id,
                decision: 'deny'
              })
            }
            className="inline-flex h-6.5 items-center gap-1 rounded-lg border border-border bg-secondary/60 px-2 text-[11px] text-foreground hover:bg-secondary disabled:opacity-45"
          >
            <X className="size-3" />
            <span>拒绝</span>
          </button>
          {item.kind === 'child_permission' ? (
            <button
              type="button"
              disabled={resolving}
              onClick={() =>
                void onResolve({
                  action_id: item.action_id,
                  kind: item.kind,
                  session_id: item.session_id,
                  decision: 'approve',
                  scope: 'run'
                })
              }
              className="inline-flex h-6.5 items-center gap-1 rounded-lg border border-primary/40 bg-primary/12 px-2 text-[11px] font-medium text-primary hover:bg-primary/20 disabled:opacity-45"
            >
              <span>本次运行</span>
            </button>
          ) : null}
          <button
            type="button"
            disabled={resolving}
            onClick={() =>
              void onResolve({
                action_id: item.action_id,
                kind: item.kind,
                session_id: item.session_id,
                decision: 'approve',
                scope: 'once'
              })
            }
            className="inline-flex h-6.5 items-center gap-1 rounded-lg bg-primary px-2.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
          >
            {resolving ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
            <span>批准</span>
          </button>
        </div>
      )}
    </div>
  )
}

function OrgNodeRow({
  branch,
  activeSessionId,
  filter,
  todoCache,
  expandedTodos,
  onToggleTodos,
  onInspectNode
}: {
  branch: OrgTreeNode
  activeSessionId?: string | null
  filter: NodeFilter
  todoCache: Record<string, { items: TodoItem[] | null; loading: boolean; error: string | null }>
  expandedTodos: Record<string, boolean>
  onToggleTodos: (sessionId: string) => void
  onInspectNode: (sessionId: string) => void
}) {
  if (!branchHasMatch(branch, filter)) return null
  const { node, depth, lease, pendingActionCount } = branch
  const isCurrent = activeSessionId === node.session_id
  const name = nodeDisplayName(node)
  const elapsed = formatElapsedMs(node.elapsed_ms)
  const hasTodos = node.todos_total > 0
  const todosOpen = !!expandedTodos[node.session_id]
  const cachedTodo = todoCache[node.session_id]
  const autoBadge = node.tier === 'Manual_Terminal' ? autoAttachBadgeMeta(node.escalation_tier) : null
  const taskLine = node.active_task?.trim() || (node.state === 'sleeping' ? '休眠' : node.role || '空闲')

  return (
    <div className="space-y-1">
      <div
        data-testid={`org-node-${node.session_id}`}
        style={{ paddingLeft: depth > 0 ? `${Math.min(depth, 3) * 14 + 6}px` : '6px' }}
        className={cn(
          'group rounded-lg border pr-2 py-1.5 transition-colors',
          isCurrent
            ? 'border-primary/45 bg-primary/8'
            : pendingActionCount > 0
              ? 'border-destructive/45 bg-destructive/5'
              : 'border-border/45 bg-background/45 hover:border-border hover:bg-secondary/50'
        )}
      >
        <div className="flex items-start gap-1.5">
          {hasTodos ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onToggleTodos(node.session_id)
              }}
              aria-expanded={todosOpen}
              aria-label={`展开 ${name} 的 Todo 树`}
              title="展开/折叠 Todo 树"
              className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              {todosOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            </button>
          ) : (
            <span className="mt-1.5 inline-block size-2 shrink-0 rounded-full" aria-hidden="true">
              <span className={cn('block size-2 rounded-full', nodeDotClass(node.state))} />
            </span>
          )}

          <button
            type="button"
            onClick={() => onInspectNode(node.session_id)}
            className="min-w-0 flex-1 text-left"
          >
            {/* Row 1: status dot (when chevron occupies left) + name + tier/lease/auto-attach + right metrics */}
            <div className="flex items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                {hasTodos ? (
                  <span className={cn('inline-block size-2 shrink-0 rounded-full', nodeDotClass(node.state))} />
                ) : null}
                <span className="truncate text-[12px] font-medium text-foreground">{name}</span>
                <span
                  className={cn(
                    'shrink-0 rounded px-1 py-0.2 font-mono text-[9.5px]',
                    node.tier === 'L0_Commander'
                      ? 'bg-primary/15 font-semibold text-primary'
                      : node.tier === 'L1_Officer'
                        ? 'bg-secondary font-medium text-foreground/85'
                        : 'bg-secondary/70 text-muted-foreground'
                  )}
                >
                  {tierTag(node.tier)}
                </span>
                {lease ? (
                  <span
                    className="inline-flex max-w-[92px] shrink-0 items-center gap-0.5 truncate rounded bg-secondary/80 px-1 py-0.2 font-mono text-[9.5px] text-muted-foreground"
                    title={lease.repoRoot}
                  >
                    <FolderGit2 className="size-2.5 shrink-0" />
                    <span className="truncate">{lease.repoName}</span>
                  </span>
                ) : null}
                {autoBadge ? (
                  <span
                    data-testid={`org-auto-badge-${node.session_id}`}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-0.5 rounded border px-1 py-0.2 font-mono text-[9.5px]',
                      autoAttachClass(autoBadge.tone)
                    )}
                    title={`自动挂载态：${autoBadge.label}`}
                  >
                    <span>{autoBadge.symbol}</span>
                    <span>{autoBadge.label}</span>
                  </span>
                ) : null}
                {node.shared_dirty_contention ? (
                  <span
                    data-testid={`org-dirty-${node.session_id}`}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded bg-destructive/15 px-1 py-0.2 text-[9.5px] font-medium text-destructive"
                    title="外部终端存在共享工作区脏树冲突"
                  >
                    <AlertTriangle className="size-2.5" />
                    <span>脏树冲突</span>
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                {pendingActionCount > 0 ? (
                  <span className="rounded-full bg-destructive px-1.5 py-0.2 font-semibold text-destructive-foreground">
                    {pendingActionCount}
                  </span>
                ) : null}
                {hasTodos ? (
                  <span>
                    {node.todos_done}/{node.todos_total}
                  </span>
                ) : null}
                {elapsed ? <span>{elapsed}</span> : null}
              </div>
            </div>

            {/* Row 2: 1-line active task summary */}
            <div className="mt-0.5 truncate text-[11px] text-muted-foreground" title={taskLine}>
              {taskLine}
            </div>

            {/* L1 Officer slim budget bar */}
            {node.budget_pct != null ? (
              <div
                className="mt-1 flex items-center gap-1.5"
                title={`预算消耗 ${Math.round(node.budget_pct)}%`}
              >
                <div className="h-1 flex-1 overflow-hidden rounded-full bg-secondary">
                  <div
                    className={cn(
                      'h-full rounded-full transition-all',
                      node.budget_pct >= 85
                        ? 'bg-destructive'
                        : node.budget_pct >= 60
                          ? 'bg-[var(--qb-wait)]'
                          : 'bg-primary'
                    )}
                    style={{ width: `${Math.max(2, Math.min(100, Math.round(node.budget_pct)))}%` }}
                  />
                </div>
                <span className="font-mono text-[9.5px] text-muted-foreground">
                  {Math.round(node.budget_pct)}%
                </span>
              </div>
            ) : null}
          </button>
        </div>

        {todosOpen ? (
          <div className="mt-1.5 border-t border-border/40 pt-1.5">
            {cachedTodo?.loading && !cachedTodo.items ? (
              <div className="flex items-center gap-1.5 py-1.5 text-[11px] text-muted-foreground">
                <Loader2 className="size-3 animate-spin" />
                <span>加载 Todo…</span>
              </div>
            ) : (
              <TodoTreeList
                todos={cachedTodo?.items || null}
                error={cachedTodo?.error}
                compact
                showProgress={false}
                emptyText="暂无 Todo"
              />
            )}
          </div>
        ) : null}
      </div>

      {branch.children.length > 0 ? (
        <div className="space-y-1">
          {branch.children.map((child) => (
            <OrgNodeRow
              key={child.node.session_id}
              branch={child}
              activeSessionId={activeSessionId}
              filter={filter}
              todoCache={todoCache}
              expandedTodos={expandedTodos}
              onToggleTodos={onToggleTodos}
              onInspectNode={onInspectNode}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function OrgTopologyPanel({
  state,
  activeSessionId,
  onResync,
  onResolveAction,
  onInspectNode,
  onLoadNodeTodos,
  onNotice
}: {
  state: OrgTopologyState
  activeSessionId?: string | null
  onResync: () => void
  onResolveAction: (req: ResolveOrgActionRequest) => Promise<void>
  onInspectNode: (sessionId: string) => void
  onLoadNodeTodos: (sessionId: string) => Promise<TodoItem[]>
  onNotice?: (message: string) => void
}) {
  const [filter, setFilter] = useState<NodeFilter>('all')
  const [expandedTodos, setExpandedTodos] = useState<Record<string, boolean>>({})
  const [todoCache, setTodoCache] = useState<
    Record<string, { items: TodoItem[] | null; loading: boolean; error: string | null }>
  >({})
  const [clockNow, setClockNow] = useState(() => Date.now())
  const hasActions = state.actionQueue.length > 0

  useEffect(() => {
    if (!hasActions) return
    setClockNow(Date.now())
    const timer = window.setInterval(() => setClockNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [hasActions])

  const tree = useMemo(
    () => buildOrgTree(state.nodes, state.edges, state.actionQueue),
    [state.nodes, state.edges, state.actionQueue]
  )
  const commanderSid = useMemo(
    () => state.nodes.find((n) => n.tier === 'L0_Commander')?.session_id ?? null,
    [state.nodes]
  )
  const callbacks = useMemo(
    () => sortCallbackEdges(state.edges, commanderSid),
    [state.edges, commanderSid]
  )
  const watchEdges = useMemo(() => extractWatchEdges(state.edges), [state.edges])
  const blackboards = useMemo(() => groupBlackboards(state.edges), [state.edges])
  const resolvingSet = useMemo(() => new Set(state.resolvingActionIds), [state.resolvingActionIds])

  const visibleCommandRoots = useMemo(
    () => tree.commandRoots.filter((root) => branchHasMatch(root, filter)),
    [tree.commandRoots, filter]
  )
  const visibleManualTerminals = useMemo(
    () => tree.manualTerminals.filter((branch) => branchHasMatch(branch, filter)),
    [tree.manualTerminals, filter]
  )

  const counts = useMemo(() => {
    let running = 0
    let blocked = 0
    for (const n of state.nodes) {
      if (n.state === 'streaming') running += 1
      if (n.state === 'blocked' || n.state === 'waiting_approval') blocked += 1
    }
    return { all: state.nodes.length, running, blocked }
  }, [state.nodes])

  const todoReqGenRef = useRef<Record<string, number>>({})
  const unmountedRef = useRef(false)
  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
    }
  }, [])

  const handleToggleTodos = useCallback(
    (sessionId: string) => {
      const nextOpen = !expandedTodos[sessionId]
      setExpandedTodos((prev) => ({ ...prev, [sessionId]: nextOpen }))
      const myGen = (todoReqGenRef.current[sessionId] || 0) + 1
      todoReqGenRef.current[sessionId] = myGen
      if (!nextOpen) return
      setTodoCache((cache) => ({
        ...cache,
        [sessionId]: { items: cache[sessionId]?.items ?? null, loading: true, error: null }
      }))
      void onLoadNodeTodos(sessionId)
        .then((items) => {
          if (unmountedRef.current || todoReqGenRef.current[sessionId] !== myGen) return
          setTodoCache((cache) => ({
            ...cache,
            [sessionId]: { items, loading: false, error: null }
          }))
        })
        .catch((err) => {
          if (unmountedRef.current || todoReqGenRef.current[sessionId] !== myGen) return
          setTodoCache((cache) => ({
            ...cache,
            [sessionId]: { items: cache[sessionId]?.items ?? null, loading: false, error: errorMessage(err) }
          }))
        })
    },
    [expandedTodos, onLoadNodeTodos]
  )

  const handleResolve = useCallback(
    async (req: ResolveOrgActionRequest) => {
      try {
        await onResolveAction(req)
      } catch (err) {
        onNotice?.(`操作失败：${errorMessage(err)}`)
      }
    },
    [onResolveAction, onNotice]
  )

  const labelFor = useCallback(
    (sid: string) => nodeDisplayName(tree.nodeById.get(sid), sid),
    [tree.nodeById]
  )

  if (state.status === 'unsupported') {
    return (
      <div className="p-4 text-center text-[12px] text-muted-foreground">
        当前 qin-code 版本暂不支持实时组织拓扑协议
      </div>
    )
  }

  return (
    <div className="space-y-3 p-2.5">
      {/* ① P0 待我拍板（无项时不占位） */}
      {state.actionQueue.length > 0 ? (
        <section aria-label="待我拍板" data-testid="org-action-queue" className="space-y-2">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-destructive">
              <span className="inline-block size-2 rounded-full bg-destructive" />
              <span>待我拍板</span>
              <span className="rounded-full bg-destructive px-1.5 py-0.2 font-mono text-[10px] text-destructive-foreground">
                {state.actionQueue.length}
              </span>
            </div>
          </div>
          <div className="space-y-2">
            {state.actionQueue.map((item) => (
              <OrgActionCard
                key={item.action_id}
                item={item}
                nodeName={labelFor(item.session_id)}
                nowMs={clockNow}
                resolving={resolvingSet.has(item.action_id)}
                onResolve={handleResolve}
                onInspectNode={onInspectNode}
              />
            ))}
          </div>
        </section>
      ) : null}

      {/* ② 指挥树与外部终端 */}
      <section aria-label="指挥树与外部终端" className="space-y-2">
        <div className="flex items-center justify-between gap-1.5 px-0.5">
          <div className="inline-flex items-center rounded-lg border border-border/60 bg-background/50 p-0.5 text-[10.5px]" role="group">
            {(
              [
                ['all', `全部 ${counts.all}`],
                ['running', `运行 ${counts.running}`],
                ['blocked', `卡住 ${counts.blocked}`]
              ] as const
            ).map(([id, text]) => (
              <button
                key={id}
                type="button"
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
                className={cn(
                  'rounded-md px-1.5 py-0.5 transition-colors',
                  filter === id
                    ? 'bg-secondary font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {text}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={onResync}
            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
            title={state.rev > 0 ? `同步拓扑 (rev ${state.rev})` : '同步拓扑'}
            aria-label="重新同步拓扑"
          >
            <RefreshCw
              className={cn(
                'size-3',
                (state.status === 'subscribing' || state.status === 'resyncing') && 'animate-spin'
              )}
            />
          </button>
        </div>

        {state.error ? (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11.5px] text-destructive">
            {state.error}
          </div>
        ) : null}

        {visibleCommandRoots.length > 0 ? (
          <div className="space-y-1.5" data-testid="org-command-tree">
            {visibleCommandRoots.map((root) => (
              <OrgNodeRow
                key={root.node.session_id}
                branch={root}
                activeSessionId={activeSessionId}
                filter={filter}
                todoCache={todoCache}
                expandedTodos={expandedTodos}
                onToggleTodos={handleToggleTodos}
                onInspectNode={onInspectNode}
              />
            ))}
          </div>
        ) : state.status === 'subscribing' ? (
          <div className="flex items-center justify-center gap-1.5 py-6 text-[11.5px] text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin text-primary" />
            <span>连接组织拓扑…</span>
          </div>
        ) : visibleManualTerminals.length === 0 ? (
          <div className="py-4 text-center text-[11.5px] text-muted-foreground">
            {filter === 'all' ? '暂无活跃指挥节点' : '当前筛选无匹配节点'}
          </div>
        ) : null}

        {/* 独立分组：外部手动终端窗 */}
        {visibleManualTerminals.length > 0 ? (
          <div className="space-y-1.5 pt-1" data-testid="org-manual-terminals">
            <div className="flex items-center gap-1.5 px-0.5 text-[10.5px] font-medium text-muted-foreground">
              <Terminal className="size-3" />
              <span>外部手动终端窗</span>
              <span className="font-mono text-[10px]">({visibleManualTerminals.length})</span>
            </div>
            <div className="space-y-1">
              {visibleManualTerminals.map((branch) => (
                <OrgNodeRow
                  key={branch.node.session_id}
                  branch={branch}
                  activeSessionId={activeSessionId}
                  filter={filter}
                  todoCache={todoCache}
                  expandedTodos={expandedTodos}
                  onToggleTodos={handleToggleTodos}
                  onInspectNode={onInspectNode}
                />
              ))}
            </div>
          </div>
        ) : null}
      </section>

      {/* ③ 监控与回调订阅顺序（线性清晰，不做2D网图） */}
      {callbacks.length > 0 || blackboards.length > 0 || watchEdges.length > 0 ? (
        <section
          aria-label="监控与回调订阅顺序"
          data-testid="org-subscriptions"
          className="space-y-2 border-t border-border/50 pt-2.5"
        >
          {callbacks.length > 0 ? (
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 px-0.5 text-[10.5px] font-medium text-muted-foreground">
                <GitBranch className="size-3" />
                <span>回调订阅顺序</span>
                <span className="font-mono text-[10px]">({callbacks.length})</span>
              </div>
              <ol className="space-y-1">
                {callbacks.map((edge) => {
                  const preview = typeof edge.meta?.preview === 'string' ? edge.meta.preview.trim() : ''
                  return (
                    <li
                      key={edge.edge_id}
                      data-testid={`org-callback-${edge.edge_id}`}
                      data-callback-seq={edge.seq}
                      className="rounded-lg border border-border/45 bg-background/45 px-2 py-1.5 text-[11px]"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="shrink-0 rounded bg-primary/15 px-1 py-0.2 font-mono text-[10px] font-semibold text-primary">
                          #{edge.seq}
                        </span>
                        <button
                          type="button"
                          onClick={() => onInspectNode(edge.from_sid)}
                          className="min-w-0 truncate font-medium text-foreground hover:text-primary"
                          title={edge.from_sid}
                        >
                          {labelFor(edge.from_sid)}
                        </button>
                        <ArrowRight className="size-3 shrink-0 text-muted-foreground" />
                        <button
                          type="button"
                          onClick={() => onInspectNode(edge.to_sid)}
                          className="min-w-0 truncate font-medium text-foreground hover:text-primary"
                          title={edge.to_sid}
                        >
                          {labelFor(edge.to_sid)}
                        </button>
                        <span className="ml-auto shrink-0 rounded bg-secondary px-1 py-0.2 font-mono text-[9.5px] text-muted-foreground">
                          {edge.kind === 'task_lifetime' ? '生命周期' : '单轮'}
                        </span>
                      </div>
                      {preview ? (
                        <div className="mt-0.5 truncate pl-6 text-[10.5px] text-muted-foreground" title={preview}>
                          {preview}
                        </div>
                      ) : null}
                    </li>
                  )
                })}
              </ol>
            </div>
          ) : null}

          {blackboards.length > 0 ? (
            <div className="space-y-1" data-testid="org-blackboards">
              <div className="flex items-center gap-1.5 px-0.5 text-[10.5px] font-medium text-muted-foreground">
                <Radio className="size-3" />
                <span>门控黑板</span>
                <span className="font-mono text-[10px]">({blackboards.length})</span>
              </div>
              <div className="space-y-1.5">
                {blackboards.map((bb) => (
                  <div
                    key={bb.key}
                    className="rounded-lg border border-border/50 bg-background/50 px-2 py-1.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-mono font-medium text-foreground">{bb.boardKey}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        <span
                          className={cn(
                            'inline-flex items-center gap-0.5 rounded px-1.5 py-0.2 font-mono text-[9.5px]',
                            bb.visibility === 'blind'
                              ? 'bg-[color-mix(in_srgb,var(--qb-wait)_16%,transparent)] text-[var(--qb-wait)]'
                              : 'bg-[color-mix(in_srgb,var(--qb-run)_16%,transparent)] text-[var(--qb-run)]'
                          )}
                        >
                          {bb.visibility === 'blind' ? (
                            <EyeOff className="size-2.5" />
                          ) : (
                            <Eye className="size-2.5" />
                          )}
                          <span>{bb.visibility}</span>
                        </span>
                        <span className="rounded bg-secondary px-1.5 py-0.2 font-mono text-[9.5px] text-muted-foreground">
                          R{bb.round}/{bb.maxRounds}
                        </span>
                      </div>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {bb.members.map((m) => (
                        <button
                          key={m.edgeId}
                          type="button"
                          onClick={() => onInspectNode(m.sessionId)}
                          className="inline-flex items-center gap-1 rounded bg-secondary/70 px-1.5 py-0.5 text-[10px] text-foreground/90 hover:bg-secondary"
                          title={m.sessionId}
                        >
                          <span className="font-mono text-muted-foreground">#{m.seq}</span>
                          <span>{labelFor(m.sessionId)}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {watchEdges.length > 0 ? (
            <div className="space-y-1" data-testid="org-watches">
              <div className="flex items-center gap-1.5 px-0.5 text-[10.5px] font-medium text-muted-foreground">
                <Eye className="size-3" />
                <span>主动监听</span>
                <span className="font-mono text-[10px]">({watchEdges.length})</span>
              </div>
              <div className="flex flex-wrap gap-1">
                {watchEdges.map((edge) => {
                  const badge = autoAttachBadgeMeta(
                    typeof edge.meta?.escalation_tier === 'string' ? edge.meta.escalation_tier : null
                  )
                  return (
                    <button
                      key={edge.edge_id}
                      type="button"
                      onClick={() => onInspectNode(edge.from_sid)}
                      className="inline-flex items-center gap-1 rounded-md border border-border/55 bg-background/50 px-1.5 py-0.5 text-[10.5px] text-foreground/90 hover:border-border hover:bg-secondary/60"
                      title={`${labelFor(edge.from_sid)} → ${labelFor(edge.to_sid)} (${shortId(edge.from_sid)})`}
                    >
                      {badge ? <span className="font-mono">{badge.symbol}</span> : null}
                      <span className="max-w-[110px] truncate">{labelFor(edge.from_sid)}</span>
                      <ArrowRight className="size-2.5 text-muted-foreground" />
                      <span className="max-w-[80px] truncate text-muted-foreground">{labelFor(edge.to_sid)}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
