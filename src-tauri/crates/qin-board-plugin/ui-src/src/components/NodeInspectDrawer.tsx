import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Folder,
  Loader2,
  OctagonX,
  Radio,
  RefreshCw,
  Send,
  X
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  actionRequestedBudget,
  autoAttachBadgeMeta,
  edgesForNode,
  formatElapsedMs,
  nodeDisplayName,
  type OrgTopologyState
} from '@qb/core/org-store'
import type { OrgTopologyNode, ResolveOrgActionRequest, TodoItem } from '@qb/core/types'
import { basename, cn, errorMessage, shortId, stateInfo } from '@qb/core/utils'
import { TodoTreeList } from './TodoTreeList'

interface PeekMessage {
  role?: string
  content?: string
  tool_data?: { name?: string; input?: string }
}

function summarizePeekText(raw?: string): string {
  if (!raw) return ''
  const trimmed = raw.trim()
  return trimmed.length > 360 ? `${trimmed.slice(0, 360)}…` : trimmed
}

export function NodeInspectDrawer({
  nodeId,
  state,
  activeSessionId,
  onClose,
  onSelectNode,
  onSwitchSession,
  onPeekNode,
  onLoadNodeTodos,
  onSteerNode,
  onAbortNode,
  onResolveAction,
  onNotice
}: {
  nodeId: string
  state: OrgTopologyState
  activeSessionId?: string | null
  onClose: () => void
  onSelectNode: (sessionId: string) => void
  onSwitchSession: (node: OrgTopologyNode) => void
  onPeekNode: (sessionId: string, limit?: number) => Promise<any[]>
  onLoadNodeTodos: (sessionId: string) => Promise<TodoItem[]>
  onSteerNode: (sessionId: string, mode: 'steer' | 'follow_up', message: string) => Promise<void>
  onAbortNode: (sessionId: string, reason?: string) => Promise<void>
  onResolveAction: (req: ResolveOrgActionRequest) => Promise<void>
  onNotice?: (message: string) => void
}) {
  const nodeById = useMemo(() => new Map(state.nodes.map((n) => [n.session_id, n])), [state.nodes])
  const node = nodeById.get(nodeId) || null
  const relEdges = useMemo(() => edgesForNode(state.edges, nodeId), [state.edges, nodeId])
  const nodeActions = useMemo(
    () => state.actionQueue.filter((a) => a.session_id === nodeId),
    [state.actionQueue, nodeId]
  )
  const resolvingSet = useMemo(() => new Set(state.resolvingActionIds), [state.resolvingActionIds])

  const [peekMessages, setPeekMessages] = useState<PeekMessage[]>([])
  const [peekLoading, setPeekLoading] = useState(false)
  const [peekError, setPeekError] = useState<string | null>(null)
  const [liveFollow, setLiveFollow] = useState(true)

  const [todos, setTodos] = useState<TodoItem[] | null>(null)
  const [todoError, setTodoError] = useState<string | null>(null)

  const [commandMode, setCommandMode] = useState<'steer' | 'follow_up'>('steer')
  const [commandText, setCommandText] = useState('')
  const [askDrafts, setAskDrafts] = useState<Record<string, string>>({})
  const [sending, setSending] = useState(false)
  const [confirmAbort, setConfirmAbort] = useState(false)
  const [aborting, setAborting] = useState(false)

  const reqGenRef = useRef(0)
  const unmountedRef = useRef(false)
  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      reqGenRef.current += 1
    }
  }, [])

  const loadDetails = useCallback(() => {
    const myGen = ++reqGenRef.current
    const targetId = nodeId
    setPeekLoading(true)
    setPeekError(null)
    void onPeekNode(targetId, 20)
      .then((msgs) => {
        if (!unmountedRef.current && reqGenRef.current === myGen) {
          setPeekMessages(Array.isArray(msgs) ? msgs : [])
        }
      })
      .catch((err) => {
        if (!unmountedRef.current && reqGenRef.current === myGen) {
          setPeekError(errorMessage(err))
        }
      })
      .finally(() => {
        if (!unmountedRef.current && reqGenRef.current === myGen) {
          setPeekLoading(false)
        }
      })
    void onLoadNodeTodos(targetId)
      .then((items) => {
        if (!unmountedRef.current && reqGenRef.current === myGen) {
          setTodos(items)
          setTodoError(null)
        }
      })
      .catch((err) => {
        if (!unmountedRef.current && reqGenRef.current === myGen) {
          setTodoError(errorMessage(err))
        }
      })
  }, [nodeId, onPeekNode, onLoadNodeTodos])

  const nodeFingerprint = node
    ? `${node.state}:${node.todos_done}/${node.todos_total}:${node.output_tail || ''}:${node.active_task || ''}`
    : ''
  const lastLoadedRef = useRef<{ nodeId: string; fp: string } | null>(null)

  useEffect(() => {
    setConfirmAbort(false)
    setCommandText('')
    setPeekMessages([])
    setPeekError(null)
    setTodos(null)
    setTodoError(null)
    lastLoadedRef.current = { nodeId, fp: nodeFingerprint }
    loadDetails()
    // Initial load or target node switch; delta-driven refreshes are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadDetails, nodeId])

  // Event-driven live tail sync: refresh peek/todos only when topology delta updates this node.
  useEffect(() => {
    if (!liveFollow || !nodeFingerprint) return
    if (lastLoadedRef.current?.nodeId === nodeId && lastLoadedRef.current.fp === nodeFingerprint) {
      return
    }
    lastLoadedRef.current = { nodeId, fp: nodeFingerprint }
    loadDetails()
  }, [liveFollow, nodeId, nodeFingerprint, loadDetails])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const labelFor = (sid: string) => nodeDisplayName(nodeById.get(sid), sid)
  const title = nodeDisplayName(node, nodeId)
  const info = stateInfo(node?.state)
  const autoBadge = node?.tier === 'Manual_Terminal' ? autoAttachBadgeMeta(node.escalation_tier) : null
  const elapsed = formatElapsedMs(node?.elapsed_ms)
  const isCurrentSession = activeSessionId === nodeId

  const handleSendCommand = async () => {
    const text = commandText.trim()
    if (!text || sending) return
    setSending(true)
    try {
      await onSteerNode(nodeId, commandMode, text)
      setCommandText('')
      onNotice?.(commandMode === 'steer' ? `已向 ${title} 插话` : `已向 ${title} 排队消息`)
    } catch (err) {
      onNotice?.(`发送失败：${errorMessage(err)}`)
    } finally {
      setSending(false)
    }
  }

  const handleConfirmAbort = async () => {
    if (aborting) return
    setAborting(true)
    try {
      await onAbortNode(nodeId, '指挥官从拓扑详情抽屉中止')
      setConfirmAbort(false)
      onNotice?.(`已中止 ${title}`)
    } catch (err) {
      onNotice?.(`中止失败：${errorMessage(err)}`)
    } finally {
      setAborting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-background/70 backdrop-blur-[2px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`节点详情：${title}`}
      data-testid="node-inspect-drawer"
    >
      <div
        className="flex h-full w-full max-w-xl flex-col border-l border-border bg-card shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
              aria-label="返回拓扑"
              title="返回拓扑 (Esc)"
            >
              <ArrowLeft className="size-4" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span
                  className={cn(
                    'inline-block size-2 shrink-0 rounded-full',
                    info.tone === 'run'
                      ? 'bg-[var(--qb-run)] qb-dot-pulse'
                      : info.tone === 'wait'
                        ? 'bg-[var(--qb-wait)]'
                        : info.tone === 'fail'
                          ? 'bg-destructive'
                          : 'bg-[var(--qb-idle)]'
                  )}
                />
                <h2 className="truncate text-[13.5px] font-semibold text-foreground">{title}</h2>
                {node ? (
                  <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {node.tier}
                  </span>
                ) : null}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                <span>{info.label}</span>
                {elapsed ? <span className="font-mono">{elapsed}</span> : null}
                {node?.model ? <span className="truncate font-mono">{node.model}</span> : null}
                {node?.cwd ? (
                  <span className="inline-flex items-center gap-0.5 font-mono" title={node.cwd}>
                    <Folder className="size-3" />
                    <span>{basename(node.cwd)}</span>
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {node ? (
              <button
                type="button"
                disabled={isCurrentSession}
                onClick={() => {
                  onSwitchSession(node)
                  onClose()
                }}
                className={cn(
                  'inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11.5px] font-medium transition-colors',
                  isCurrentSession
                    ? 'border border-border bg-secondary/40 text-muted-foreground opacity-60'
                    : 'bg-primary text-primary-foreground hover:opacity-90'
                )}
              >
                <ExternalLink className="size-3" />
                <span>{isCurrentSession ? '当前会话' : '切换会话'}</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
              aria-label="关闭抽屉"
            >
              <X className="size-4" />
            </button>
          </div>
        </header>

        {/* Status chips (auto-attach, dirty contention, budget) */}
        {autoBadge || node?.shared_dirty_contention || node?.budget_pct != null ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/45 bg-secondary/20 px-3.5 py-2 text-[11px]">
            {autoBadge ? (
              <span className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/70 px-1.5 py-0.5 font-mono text-[10.5px]">
                <span>{autoBadge.symbol}</span>
                <span>{autoBadge.label}</span>
              </span>
            ) : null}
            {node?.shared_dirty_contention ? (
              <span className="inline-flex items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 font-medium text-destructive">
                <AlertTriangle className="size-3" />
                <span>共享工作区脏树冲突</span>
              </span>
            ) : null}
            {node?.budget_pct != null ? (
              <span className="ml-auto inline-flex items-center gap-1.5 font-mono text-[10.5px] text-muted-foreground">
                <span>预算 {Math.round(node.budget_pct)}%</span>
                <span className="h-1.5 w-20 overflow-hidden rounded-full bg-secondary">
                  <span
                    className={cn(
                      'block h-full rounded-full',
                      node.budget_pct >= 85
                        ? 'bg-destructive'
                        : node.budget_pct >= 60
                          ? 'bg-[var(--qb-wait)]'
                          : 'bg-primary'
                    )}
                    style={{ width: `${Math.max(2, Math.min(100, Math.round(node.budget_pct)))}%` }}
                  />
                </span>
              </span>
            ) : null}
          </div>
        ) : null}

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3.5 py-3">
          {/* Pending actions scoped to this node */}
          {nodeActions.length > 0 ? (
            <section className="space-y-1.5">
              <div className="text-[11px] font-semibold text-destructive">挂起审批 ({nodeActions.length})</div>
              {nodeActions.map((act) => {
                const busy = resolvingSet.has(act.action_id)
                const budget = actionRequestedBudget(act)
                const askText = askDrafts[act.action_id] || ''
                return (
                  <div
                    key={act.action_id}
                    className="space-y-1.5 rounded-lg border border-destructive/45 bg-destructive/5 px-2.5 py-2 text-[11.5px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        {act.tool_name ? (
                          <span className="mr-1.5 font-mono font-semibold text-primary">{act.tool_name}</span>
                        ) : null}
                        <span>{act.summary}</span>
                      </div>
                      {act.kind !== 'ask' ? (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void onResolveAction({
                                action_id: act.action_id,
                                kind: act.kind,
                                session_id: act.session_id,
                                decision: 'deny'
                              }).catch((err) => onNotice?.(`操作失败：${errorMessage(err)}`))
                            }
                            className="rounded-md border border-border bg-secondary/70 px-2 py-0.5 text-[11px] hover:bg-secondary disabled:opacity-45"
                          >
                            拒绝
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void onResolveAction(
                                act.kind === 'child_budget'
                                  ? {
                                      action_id: act.action_id,
                                      kind: act.kind,
                                      session_id: act.session_id,
                                      decision: 'approve',
                                      ...(budget.toolSteps ? { tool_steps: budget.toolSteps } : {}),
                                      ...(budget.stallMinutes ? { stall_minutes: budget.stallMinutes } : {})
                                    }
                                  : {
                                      action_id: act.action_id,
                                      kind: act.kind,
                                      session_id: act.session_id,
                                      decision: 'approve',
                                      scope: 'once'
                                    }
                              ).catch((err) => onNotice?.(`操作失败：${errorMessage(err)}`))
                            }
                            className="rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                          >
                            {act.kind === 'child_budget' ? '批准预算' : '批准'}
                          </button>
                        </div>
                      ) : null}
                    </div>
                    {act.kind === 'ask' ? (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={askText}
                          disabled={busy}
                          onChange={(e) =>
                            setAskDrafts((prev) => ({ ...prev, [act.action_id]: e.target.value }))
                          }
                          placeholder="输入回复…"
                          aria-label={`回复 ${act.summary}`}
                          className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-[11.5px] text-foreground outline-none focus:border-primary"
                        />
                        <button
                          type="button"
                          disabled={busy || !askText.trim()}
                          onClick={() =>
                            void onResolveAction({
                              action_id: act.action_id,
                              kind: act.kind,
                              session_id: act.session_id,
                              decision: 'answer',
                              message: askText.trim()
                            })
                              .then(() =>
                                setAskDrafts((prev) => {
                                  const next = { ...prev }
                                  delete next[act.action_id]
                                  return next
                                })
                              )
                              .catch((err) => onNotice?.(`回复失败：${errorMessage(err)}`))
                          }
                          className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                        >
                          回复
                        </button>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </section>
          ) : null}

          {/* 1. Live Output Tail & Peek Stream */}
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-semibold text-foreground">实时尾流</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-pressed={liveFollow}
                  onClick={() => setLiveFollow((v) => !v)}
                  className={cn(
                    'inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[10.5px] transition-colors',
                    liveFollow
                      ? 'border-[color-mix(in_srgb,var(--qb-run)_45%,transparent)] bg-[color-mix(in_srgb,var(--qb-run)_12%,transparent)] text-[var(--qb-run)]'
                      : 'border-border bg-secondary/40 text-muted-foreground'
                  )}
                >
                  <Radio className="size-3" />
                  <span>实时尾看</span>
                </button>
                <button
                  type="button"
                  onClick={loadDetails}
                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
                  aria-label="刷新尾流"
                >
                  <RefreshCw className={cn('size-3', peekLoading && 'animate-spin')} />
                </button>
              </div>
            </div>

            {node?.output_tail ? (
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/55 bg-background/70 px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-foreground/90">
                {node.output_tail}
              </pre>
            ) : null}

            {peekError ? (
              <div className="text-[11.5px] text-destructive">{peekError}</div>
            ) : peekLoading && peekMessages.length === 0 ? (
              <div className="flex items-center gap-1.5 py-2 text-[11.5px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin text-primary" />
                <span>加载最近消息…</span>
              </div>
            ) : peekMessages.length > 0 ? (
              <div className="space-y-1.5">
                {peekMessages.slice(-8).map((m, idx) => {
                  const isTool = m.role === 'tool' || !!m.tool_data
                  const text = summarizePeekText(m.content)
                  if (isTool) {
                    return (
                      <details
                        key={idx}
                        className="rounded-lg border border-border/45 bg-background/40 px-2.5 py-1.5 text-[11px]"
                      >
                        <summary className="cursor-pointer font-mono text-muted-foreground hover:text-foreground">
                          工具：{m.tool_data?.name || 'tool'}
                        </summary>
                        <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[10.5px] text-muted-foreground">
                          {text || m.tool_data?.input || ''}
                        </pre>
                      </details>
                    )
                  }
                  return (
                    <div
                      key={idx}
                      className={cn(
                        'rounded-lg border px-2.5 py-1.5 text-[11.5px] leading-relaxed',
                        m.role === 'user'
                          ? 'border-primary/30 bg-primary/8 text-foreground'
                          : 'border-border/50 bg-background/55 text-foreground/90'
                      )}
                    >
                      <span className="mr-1.5 font-mono text-[10px] uppercase text-muted-foreground">
                        {m.role === 'user' ? '指令' : '输出'}
                      </span>
                      <span className="whitespace-pre-wrap break-words">{text || '(空)'}</span>
                    </div>
                  )
                })}
              </div>
            ) : !node?.output_tail ? (
              <div className="py-2 text-[11.5px] text-muted-foreground">暂无输出尾流</div>
            ) : null}
          </section>

          {/* 2. Todo Subtree */}
          <section className="space-y-1.5 border-t border-border/45 pt-3">
            <div className="flex items-center justify-between text-[11.5px] font-semibold text-foreground">
              <span>Todo 子树</span>
              {node && node.todos_total > 0 ? (
                <span className="font-mono text-[10.5px] font-normal text-muted-foreground">
                  {node.todos_done}/{node.todos_total}
                </span>
              ) : null}
            </div>
            <TodoTreeList todos={todos} error={todoError} compact showProgress emptyText="暂无 Todo 项" />
          </section>

          {/* 3. Upstream / Downstream Subscriptions */}
          <section className="space-y-2 border-t border-border/45 pt-3">
            <div className="text-[11.5px] font-semibold text-foreground">上下游订阅关系</div>
            {relEdges.incoming.length === 0 &&
            relEdges.outgoing.length === 0 &&
            relEdges.leases.length === 0 &&
            relEdges.blackboards.length === 0 ? (
              <div className="text-[11.5px] text-muted-foreground">无活跃订阅边</div>
            ) : (
              <div className="space-y-1.5 text-[11px]">
                {relEdges.incoming.map((e) => (
                  <div
                    key={e.edge_id}
                    className="flex items-center gap-1.5 rounded-lg border border-border/45 bg-background/45 px-2 py-1"
                  >
                    <span className="rounded bg-primary/15 px-1 font-mono text-[10px] text-primary">
                      #{e.seq}
                    </span>
                    <button
                      type="button"
                      onClick={() => onSelectNode(e.from_sid)}
                      className="truncate font-medium text-foreground hover:text-primary"
                    >
                      {labelFor(e.from_sid)}
                    </button>
                    <ArrowRight className="size-3 shrink-0 text-muted-foreground" />
                    <span className="text-muted-foreground">本节点</span>
                    <span className="ml-auto font-mono text-[10px] text-muted-foreground">{e.kind}</span>
                  </div>
                ))}
                {relEdges.outgoing.map((e) => (
                  <div
                    key={e.edge_id}
                    className="flex items-center gap-1.5 rounded-lg border border-border/45 bg-background/45 px-2 py-1"
                  >
                    <span className="rounded bg-secondary px-1 font-mono text-[10px] text-muted-foreground">
                      #{e.seq}
                    </span>
                    <span className="text-muted-foreground">本节点</span>
                    <ArrowRight className="size-3 shrink-0 text-muted-foreground" />
                    <button
                      type="button"
                      onClick={() => onSelectNode(e.to_sid)}
                      className="truncate font-medium text-foreground hover:text-primary"
                    >
                      {labelFor(e.to_sid)}
                    </button>
                    <span className="ml-auto font-mono text-[10px] text-muted-foreground">{e.kind}</span>
                  </div>
                ))}
                {relEdges.leases.map((e) => (
                  <div
                    key={e.edge_id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/45 bg-background/45 px-2 py-1"
                  >
                    <span className="font-mono text-[10.5px] text-foreground">
                      仓租约：{String(e.meta?.repo_root || e.from_sid)}
                    </span>
                    <span className="rounded bg-secondary px-1 font-mono text-[10px] text-muted-foreground">
                      {e.state}
                    </span>
                  </div>
                ))}
                {relEdges.blackboards.map((bb) => (
                  <div
                    key={bb.key}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/45 bg-background/45 px-2 py-1"
                  >
                    <span className="font-mono text-[10.5px] text-foreground">黑板：{bb.boardKey}</span>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {bb.visibility} · R{bb.round}/{bb.maxRounds}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        {/* Footer Command Bar: Steer / Follow-up + Abort Subtree */}
        <footer className="shrink-0 space-y-2 border-t border-border/60 bg-card/85 px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex rounded-lg border border-border/70 bg-background/60 p-0.5 text-[11px]" role="group">
              <button
                type="button"
                aria-pressed={commandMode === 'steer'}
                onClick={() => setCommandMode('steer')}
                className={cn(
                  'rounded-md px-2 py-0.5 transition-colors',
                  commandMode === 'steer'
                    ? 'bg-primary font-medium text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                插话 steer
              </button>
              <button
                type="button"
                aria-pressed={commandMode === 'follow_up'}
                onClick={() => setCommandMode('follow_up')}
                className={cn(
                  'rounded-md px-2 py-0.5 transition-colors',
                  commandMode === 'follow_up'
                    ? 'bg-primary font-medium text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                排队 follow_up
              </button>
            </div>

            {!confirmAbort ? (
              <button
                type="button"
                onClick={() => setConfirmAbort(true)}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-destructive/45 bg-destructive/10 px-2 text-[11px] font-medium text-destructive hover:bg-destructive/20"
              >
                <OctagonX className="size-3.5" />
                <span>中止子树</span>
              </button>
            ) : (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-destructive">将中止当前轮次与挂起请求</span>
                <button
                  type="button"
                  disabled={aborting}
                  onClick={() => setConfirmAbort(false)}
                  className="rounded-md border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={aborting}
                  onClick={() => void handleConfirmAbort()}
                  className="inline-flex items-center gap-1 rounded-md bg-destructive px-2 py-0.5 text-[11px] font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-45"
                >
                  {aborting ? <Loader2 className="size-3 animate-spin" /> : null}
                  <span>确认中止</span>
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={commandText}
              disabled={sending}
              onChange={(e) => setCommandText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleSendCommand()
                }
              }}
              placeholder={
                commandMode === 'steer'
                  ? `向 ${title} 发送即时插话指令…`
                  : `向 ${title} 排队下一轮消息…`
              }
              aria-label={`向 ${title} 发送指令 (${shortId(nodeId)})`}
              className="h-8 min-w-0 flex-1 rounded-lg border border-border/80 bg-background px-2.5 text-[12px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
            />
            <button
              type="button"
              disabled={sending || !commandText.trim()}
              onClick={() => void handleSendCommand()}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-primary px-3 text-[12px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
            >
              {sending ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
              <span>发送</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
