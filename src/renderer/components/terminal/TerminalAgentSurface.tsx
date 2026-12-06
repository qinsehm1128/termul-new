import type { AgentChatControlAction } from '@shared/types/agent-chat.types'
import { ArrowUpRight, Check, Columns2, Pencil, Play, ShieldAlert, Trash2, X } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ChatMessageList } from '../../features/agent-session/chat/ChatMessageList'
import { buildTimeline } from '../../features/agent-session/chat/chat-timeline'
import { useAcpStore } from '../../features/agent-session/stores/acp-store'
import { useTerminalAgentChat } from '../../hooks/use-terminal-agent-chat'
import { agentChatApi } from '../../lib/agent-chat-api'
import { terminalApi } from '../../lib/api'
import { logFrontendError } from '../../lib/log-api'
import { worktreeOpsApi } from '../../lib/worktree-ops-api'
import { agentHookStateKey, useAgentHookStateStore } from '../../stores/agent-hook-state-store'
import { useTerminalStore } from '../../stores/terminal-store'
import { useWorkspaceStore } from '../../stores/workspace-store'
import { useWorktreePromptQueueStore } from '../../stores/worktree-prompt-queue-store'
import { ErrorBoundary } from '../ErrorBoundary'

export type TerminalAgentViewMode = 'terminal' | 'chat' | 'split'
export const TERMINAL_AGENT_VIEW_EVENT = 'se:terminal-agent-view-action'
export const TERMINAL_AGENT_VIEW_ACTION_EVENT = TERMINAL_AGENT_VIEW_EVENT

export interface TerminalAgentViewEventDetail {
  terminalId?: string
  ptyId?: string
  action: 'toggle' | 'split' | 'terminal' | 'chat'
}

export function dispatchTerminalAgentViewAction(detail: TerminalAgentViewEventDetail): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<TerminalAgentViewEventDetail>(TERMINAL_AGENT_VIEW_EVENT, { detail })
  )
}

const storagePrefix = 'se:terminal-agent-view:'
const views = new Map<string, TerminalAgentViewMode>()

function parseRememberedView(raw: string | null): TerminalAgentViewMode {
  if (raw === 'chat' || raw === 'split') return raw
  return 'terminal'
}

function rememberedView(terminalId: string): TerminalAgentViewMode {
  const cached = views.get(terminalId)
  if (cached) return cached
  try {
    return parseRememberedView(localStorage.getItem(`${storagePrefix}${terminalId}`))
  } catch {
    return 'terminal'
  }
}

const deliveryLabels = {
  queued: '排队中',
  pending: '等待确认',
  delivered: '已送达',
  unconfirmed: '未确认'
} as const

type PermissionDecision = 'approve' | 'always' | 'deny'

const PERMISSION_PAYLOAD: Record<PermissionDecision, string> = {
  approve: 'y\r',
  always: 'a\r',
  deny: 'n\r'
}

function isNeedsApprovalState(
  hookRuntimeState: string | undefined,
  snapshotHookState: string | undefined
): boolean {
  const state = hookRuntimeState || snapshotHookState || ''
  return (
    state === 'needs_approval' || state === 'waiting_permission' || state === 'permission_request'
  )
}

interface TerminalAgentChatProps {
  terminalId: string
  onAdoptIntoNativeChat?: (sessionId: string) => void
}

function TerminalAgentChat({ terminalId, onAdoptIntoNativeChat }: TerminalAgentChatProps) {
  const {
    snapshot,
    error,
    absence,
    refresh,
    loadOlder,
    loadingOlder,
    browsingOlder,
    returnLatest
  } = useTerminalAgentChat(terminalId)
  const tracked = useTerminalStore(
    (state) => state.terminals.find((terminal) => terminal.ptyId === terminalId)?.agentSession
  )
  const terminalCwd = useTerminalStore(
    (state) => state.terminals.find((terminal) => terminal.ptyId === terminalId)?.cwd
  )
  const hookInstanceId = useAgentHookStateStore((state) => state.instanceId)
  const hookRuntime = useAgentHookStateStore((state) =>
    state.instanceId ? state.states[agentHookStateKey(state.instanceId, terminalId)] : undefined
  )

  const queueKey = `terminal:${terminalId}`
  const localQueue = useWorktreePromptQueueStore((state) => state.queues[queueKey])
  const enqueuePrompt = useWorktreePromptQueueStore((state) => state.enqueue)
  const updateQueuedPrompt = useWorktreePromptQueueStore((state) => state.updatePrompt)
  const removeQueuedPrompt = useWorktreePromptQueueStore((state) => state.removePrompt)
  const claimNextPrompt = useWorktreePromptQueueStore((state) => state.claimNext)
  const acknowledgeQueuedSent = useWorktreePromptQueueStore((state) => state.acknowledgeSent)
  const failQueuedAndHandBack = useWorktreePromptQueueStore((state) => state.failAndHandBack)

  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [approving, setApproving] = useState(false)
  const [dismissedApprovalKey, setDismissedApprovalKey] = useState<string | null>(null)
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null)
  const [editingQueueText, setEditingQueueText] = useState('')
  const sending = useRef(false)
  const timeline = useMemo(
    () => buildTimeline(snapshot?.messages ?? [], snapshot?.tool_calls ?? []),
    [snapshot?.messages, snapshot?.tool_calls]
  )
  const ready = snapshot?.state === 'ready' && !error

  const approvalKey = hookRuntime
    ? `${hookRuntime.revision}:${hookRuntime.hook_at ?? 0}:${hookRuntime.tool_name ?? ''}`
    : `${snapshot?.hook_state ?? ''}:${snapshot?.cursor ?? 0}`
  const showApprovalBar =
    isNeedsApprovalState(hookRuntime?.state, snapshot?.hook_state) &&
    dismissedApprovalKey !== approvalKey

  const handlePermissionDecision = async (decision: PermissionDecision) => {
    if (approving) return
    setApproving(true)
    setActionError(null)
    try {
      await terminalApi.write(terminalId, PERMISSION_PAYLOAD[decision])
      await worktreeOpsApi.inferPermissionAnswered({
        instance_id: hookInstanceId ?? undefined,
        terminal_id: terminalId,
        session_id: snapshot?.session_id ?? undefined,
        baseline_timestamp: hookRuntime?.hook_at,
        is_explicit_yes: decision !== 'deny',
        sole_awaited_permission: true
      })
      setDismissedApprovalKey(approvalKey)
      await refresh()
    } catch (cause) {
      setActionError(`审批操作失败，请检查终端状态：${String(cause)}`)
      void logFrontendError({
        source: 'terminal-agent-chat:permission',
        level: 'warn',
        message: `Inline hook permission decision (${decision}) failed`
      })
    } finally {
      setApproving(false)
    }
  }

  const send = async () => {
    if (sending.current || !text.trim() || !ready) return
    sending.current = true
    setBusy(true)
    setActionError(null)
    try {
      // One request only: the host owns queuing and transcript-based confirmation.
      await agentChatApi.send(terminalId, text)
      setText('')
      await refresh()
    } catch (cause) {
      setActionError(`发送状态未知，请先在终端核实，不要重复发送。${String(cause)}`)
      void logFrontendError({
        source: 'terminal-agent-chat:send',
        level: 'warn',
        message: 'Terminal Agent send failed or unconfirmed; no automatic retry.'
      })
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const handleEnqueueLocal = () => {
    const trimmed = text.trim()
    if (!trimmed) return
    const item = enqueuePrompt(queueKey, {
      text: trimmed,
      agentId: tracked?.agentId ?? snapshot?.agent ?? undefined
    })
    if (item) {
      setText('')
    }
  }

  const sendLocalQueuedNow = async () => {
    if (sending.current || !ready) return
    const claimed = claimNextPrompt(queueKey)
    if (!claimed) return
    sending.current = true
    setBusy(true)
    setActionError(null)
    try {
      await agentChatApi.send(terminalId, claimed.text)
      acknowledgeQueuedSent(queueKey, claimed.id)
      await refresh()
    } catch (cause) {
      failQueuedAndHandBack(queueKey, claimed.id, String(cause), { keepInQueue: true })
      setActionError(`排队消息发送失败：${String(cause)}`)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const forceAllowed =
    snapshot?.can_force_send === true &&
    !snapshot.deliveries.some((receipt) => receipt.status === 'pending') &&
    ![
      'busy',
      'running',
      'compacting',
      'waiting_permission',
      'permission_request',
      'needs_approval'
    ].includes(snapshot.hook_state ?? '')

  const forceSend = async (deliveryId: string) => {
    if (
      sending.current ||
      !forceAllowed ||
      !snapshot?.deliveries.some(
        (receipt) => receipt.id === deliveryId && receipt.status === 'queued'
      )
    )
      return
    sending.current = true
    setBusy(true)
    setActionError(null)
    try {
      await agentChatApi.send(terminalId, '', { force: true, delivery_id: deliveryId })
      await refresh()
    } catch (cause) {
      setActionError(`发送状态未知，请先在终端核实，不要重复发送。${String(cause)}`)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const control = async (action: AgentChatControlAction) => {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setActionError(null)
    try {
      await agentChatApi.control(terminalId, action)
      await refresh()
    } catch (cause) {
      setActionError(`操作失败：${String(cause)}`)
      void logFrontendError({
        source: 'terminal-agent-chat:control',
        level: 'warn',
        message: `Terminal Agent ${action} control failed; terminal fallback remains available.`
      })
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const nativeAcpSessionId = useAcpStore((state) => {
    const candidate = snapshot?.session_id
    if (!candidate || !state?.sessions) return null
    const direct = state.sessions[candidate]
    if (direct && direct.status !== 'closed') return direct.id
    const matched = Object.values(state.sessions).find(
      (s) => s && s.status !== 'closed' && (s.id === candidate || s.conversationId === candidate)
    )
    return matched?.id ?? null
  })

  const adoptTargetSessionId =
    nativeAcpSessionId ?? (onAdoptIntoNativeChat ? (snapshot?.session_id ?? null) : null)
  const canAdoptIntoNativeChat = Boolean(adoptTargetSessionId)

  const handleAdoptNativeChat = () => {
    if (!adoptTargetSessionId) return
    if (onAdoptIntoNativeChat) {
      onAdoptIntoNativeChat(adoptTargetSessionId)
      return
    }
    if (!nativeAcpSessionId) return
    const workspace = useWorkspaceStore.getState?.()
    if (typeof workspace?.addAgentChatTab === 'function') {
      workspace.addAgentChatTab(nativeAcpSessionId)
      toast.success?.('已切换到对应的原生对话标签页')
    }
  }

  const seedComposerWithQuote = useCallback((quoted: string) => {
    setText((prev) => (prev.trim() ? `${prev}\n${quoted}` : quoted))
  }, [])

  const queuedItems = localQueue ?? []

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="终端 Agent 对话">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {snapshot?.agent ?? tracked?.agentId ?? 'Agent'}
        </span>
        <span className="rounded bg-muted px-1.5 py-0.5 text-2xs">
          {hookRuntime?.state || snapshot?.hook_state || '等待会话'}
        </span>
        {tracked?.source === 'hook' && (
          <span className="rounded border border-border px-1.5 py-0.5 text-2xs">Hook</span>
        )}
        {(canAdoptIntoNativeChat || Boolean(snapshot?.session_id)) && (
          <button
            type="button"
            disabled={!canAdoptIntoNativeChat}
            title={
              canAdoptIntoNativeChat
                ? '在原生对话标签页中打开此会话'
                : '当前 CLI 会话尚未关联原生 ACP 对话，无法直接接入'
            }
            className="ml-auto inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-2xs text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            onClick={handleAdoptNativeChat}
          >
            <ArrowUpRight className="h-3 w-3" />
            接入原生对话
          </button>
        )}
      </div>

      {showApprovalBar && (
        <section
          aria-label="权限审批"
          data-testid="hook-permission-approval-bar"
          className="flex flex-wrap items-center gap-2 border-b border-border bg-secondary/40 px-3 py-2 text-xs"
        >
          <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning" />
          <span className="min-w-0 flex-1 truncate text-foreground">
            {hookRuntime?.tool_name
              ? `等待权限确认：${hookRuntime.tool_name}`
              : 'Agent 等待权限确认'}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={approving}
              className="inline-flex items-center gap-1 rounded bg-primary px-2 py-1 text-2xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
              onClick={() => void handlePermissionDecision('approve')}
            >
              <Check className="h-3 w-3" />
              Approve (Yes)
            </button>
            <button
              type="button"
              disabled={approving}
              className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
              onClick={() => void handlePermissionDecision('always')}
            >
              Always
            </button>
            <button
              type="button"
              disabled={approving}
              className="inline-flex items-center gap-1 rounded border border-destructive/40 px-2 py-1 text-2xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
              onClick={() => void handlePermissionDecision('deny')}
            >
              <X className="h-3 w-3" />
              Deny
            </button>
          </div>
        </section>
      )}

      {(error || snapshot?.state === 'degraded') && (
        <div role="status" className="border-b border-border px-3 py-2 text-sm text-warning">
          对话视图已降级：{error || snapshot?.reason || '无法解析会话记录'}。请切回终端继续操作。
        </div>
      )}
      {!snapshot && !error && absence && (
        <p role="status" className="p-3 text-sm text-muted-foreground">
          {absence === 'unsupported'
            ? '该 Agent 会话不支持对话视图。请切回终端继续操作。'
            : '未检测到已连接的 Agent 会话。请在终端中启动受支持的 Agent 并启用 hooks，或切回终端。'}
        </p>
      )}
      {!snapshot && !error && !absence && (
        <p role="status" className="p-3 text-sm text-muted-foreground">
          正在读取会话记录…
        </p>
      )}
      {snapshot?.state === 'ready' && timeline.length === 0 && (
        <p className="p-3 text-sm text-muted-foreground">暂无会话消息</p>
      )}
      {browsingOlder && (
        <button
          type="button"
          className="shrink-0 border-b border-border px-3 py-2 text-sm"
          onClick={() => void returnLatest()}
        >
          返回最新消息
        </button>
      )}
      {snapshot?.older_cursor != null && (
        <button
          type="button"
          className="shrink-0 border-b border-border px-3 py-2 text-sm disabled:opacity-50"
          disabled={loadingOlder}
          onClick={() => void loadOlder()}
        >
          {loadingOlder ? '正在加载…' : '加载更早消息'}
        </button>
      )}
      <ChatMessageList
        items={timeline}
        sessionId={snapshot?.session_id ?? `terminal:${terminalId}`}
        agentId={tracked?.agentId ?? snapshot?.agent ?? 'terminal-agent'}
        showRunningIndicator={false}
        filePathContext={terminalCwd ? { cwd: terminalCwd } : undefined}
        onEditMessage={seedComposerWithQuote}
        onAddSelectionToChat={seedComposerWithQuote}
        onReplyMessage={seedComposerWithQuote}
        rewindDisabledReason="CLI terminal transcript is read-only"
      />

      {queuedItems.length > 0 && (
        <ul
          aria-label="可编辑排队消息"
          data-testid="editable-queued-prompts"
          className="max-h-36 shrink-0 space-y-1 overflow-y-auto border-t border-border bg-muted/30 px-3 py-2 text-xs"
        >
          {queuedItems.map((item, idx) => {
            const isEditing = editingQueueId === item.id
            return (
              <li key={item.id} className="flex items-center gap-2 py-0.5">
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                  {item.status === 'failed' ? '失败' : `队列 #${idx + 1}`}
                </span>
                {isEditing ? (
                  <>
                    <input
                      aria-label="编辑排队消息"
                      className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-0.5 text-xs text-foreground"
                      value={editingQueueText}
                      onChange={(event) => setEditingQueueText(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          if (editingQueueText.trim()) {
                            updateQueuedPrompt(queueKey, item.id, { text: editingQueueText.trim() })
                          }
                          setEditingQueueId(null)
                        } else if (event.key === 'Escape') {
                          setEditingQueueId(null)
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="shrink-0 rounded border border-border px-1.5 py-0.5 text-2xs"
                      onClick={() => {
                        if (editingQueueText.trim()) {
                          updateQueuedPrompt(queueKey, item.id, { text: editingQueueText.trim() })
                        }
                        setEditingQueueId(null)
                      }}
                    >
                      保存
                    </button>
                  </>
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate text-foreground">{item.text}</span>
                    {idx === 0 && ready && (
                      <button
                        type="button"
                        aria-label="发送排队消息"
                        disabled={busy}
                        className="shrink-0 rounded border border-border px-1.5 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
                        onClick={() => void sendLocalQueuedNow()}
                      >
                        <Play className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label="编辑排队消息"
                      className="shrink-0 rounded border border-border px-1.5 py-0.5 text-2xs hover:bg-muted"
                      onClick={() => {
                        setEditingQueueId(item.id)
                        setEditingQueueText(item.text)
                      }}
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label="移除排队消息"
                      className="shrink-0 rounded border border-border px-1.5 py-0.5 text-2xs text-destructive hover:bg-destructive/10"
                      onClick={() => removeQueuedPrompt(queueKey, item.id)}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {snapshot && snapshot.deliveries.length > 0 && (
        <ul
          aria-label="消息送达状态"
          className="max-h-28 shrink-0 overflow-y-auto border-t border-border px-3 py-2 text-xs"
        >
          {snapshot.deliveries.map((delivery) => (
            <li key={delivery.id} className="flex items-center gap-2 py-1">
              <span className="shrink-0 rounded bg-muted px-1.5" data-status={delivery.status}>
                {deliveryLabels[delivery.status]}
              </span>
              <span className="min-w-0 flex-1 truncate">{delivery.text}</span>
              {delivery.status === 'queued' && (
                <button
                  type="button"
                  className="shrink-0 rounded border border-border px-2 py-0.5 text-2xs hover:bg-muted"
                  onClick={() => setText(delivery.text)}
                >
                  编辑
                </button>
              )}
              {delivery.status === 'queued' && forceAllowed && (
                <button
                  type="button"
                  className="shrink-0 rounded border border-border px-2 py-1"
                  disabled={busy}
                  onClick={() => void forceSend(delivery.id)}
                >
                  立即发送
                </button>
              )}
              {delivery.status === 'unconfirmed' && (
                <span className="shrink-0 text-muted-foreground">不会自动重发</span>
              )}
            </li>
          ))}
        </ul>
      )}
      <form
        className="shrink-0 space-y-2 border-t border-border p-3"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        {actionError && (
          <p role="alert" className="text-xs text-destructive">
            {actionError}
          </p>
        )}
        <textarea
          aria-label="发送给终端 Agent"
          placeholder="发送给 Agent（忙碌时自动排队）"
          className="w-full resize-y rounded border border-border bg-background p-2 text-sm"
          rows={2}
          value={text}
          onChange={(event) => setText(event.target.value)}
          disabled={!ready || busy}
        />
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            className="rounded border border-border px-2 py-1 text-xs"
            disabled={!snapshot || busy}
            onClick={() => void control('interrupt')}
          >
            中断 (Esc)
          </button>
          <button
            type="button"
            className="rounded border border-border px-2 py-1 text-xs"
            disabled={!snapshot || busy}
            onClick={() => void control('stop')}
          >
            强制停止 (Ctrl-C)
          </button>
          <button
            type="button"
            className="rounded border border-border px-2 py-1 text-xs disabled:opacity-50"
            disabled={!text.trim() || busy}
            onClick={handleEnqueueLocal}
          >
            加入队列
          </button>
          <button
            type="submit"
            className="rounded bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-50"
            disabled={!ready || busy || !text.trim()}
          >
            发送
          </button>
        </div>
      </form>
    </section>
  )
}

/** The PTY subtree stays mounted at the same position when switching views. */
export function TerminalAgentSurface({
  terminalId,
  ptyId,
  isVisible,
  onAdoptIntoNativeChat,
  children
}: {
  terminalId: string
  ptyId?: string
  isVisible: boolean
  onAdoptIntoNativeChat?: (sessionId: string) => void
  children: (terminalVisible: boolean) => ReactNode
}) {
  const [view, setView] = useState<TerminalAgentViewMode>(() => rememberedView(terminalId))
  const isStoreAgentTerminal = useTerminalStore((state) => {
    const term = state.terminals.find(
      (terminal) => terminal.id === terminalId || (ptyId ? terminal.ptyId === ptyId : false)
    )
    return Boolean(term && (term.kind === 'agent' || term.agentId || term.agentSession))
  })
  const hasHookRuntime = useAgentHookStateStore((state) => {
    if (!state.instanceId) return false
    const byTerminal = state.states[agentHookStateKey(state.instanceId, terminalId)]
    if (byTerminal && byTerminal.state !== 'ended') return true
    if (ptyId) {
      const byPty = state.states[agentHookStateKey(state.instanceId, ptyId)]
      if (byPty && byPty.state !== 'ended') return true
    }
    return false
  })
  const isAgentTerminal = isStoreAgentTerminal || hasHookRuntime

  const selectView = useCallback(
    (next: TerminalAgentViewMode) => {
      views.set(terminalId, next)
      try {
        localStorage.setItem(`${storagePrefix}${terminalId}`, next)
      } catch {
        /* Memory fallback. */
      }
      setView(next)
    },
    [terminalId]
  )

  const toggleView = useCallback(() => {
    selectView(view === 'chat' ? 'terminal' : 'chat')
  }, [selectView, view])

  // Targeted custom event dispatched by WorkspaceLayout (active terminal shortcut)
  // or context/tab menus so split panes never flip simultaneously.
  useEffect(() => {
    const handleViewAction = (event: Event) => {
      const detail = (event as CustomEvent<TerminalAgentViewEventDetail>).detail
      if (!detail) return
      const matchesTarget =
        (detail.terminalId && detail.terminalId === terminalId) ||
        (detail.ptyId && ptyId && detail.ptyId === ptyId)
      if (!matchesTarget) return

      if (detail.action === 'toggle') {
        toggleView()
      } else {
        selectView(detail.action)
      }
    }

    window.addEventListener(TERMINAL_AGENT_VIEW_EVENT, handleViewAction)
    return () => window.removeEventListener(TERMINAL_AGENT_VIEW_EVENT, handleViewAction)
  }, [terminalId, ptyId, toggleView, selectView])

  const isSplit = view === 'split'
  const terminalVisible = isVisible && view !== 'chat'
  const showViewSwitcher = isAgentTerminal || view !== 'terminal'

  return (
    <div className="flex h-full min-h-0 flex-col">
      {showViewSwitcher && (
        <fieldset className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1">
          <legend className="sr-only">终端视图</legend>
          <button
            type="button"
            aria-pressed={view === 'terminal'}
            className="rounded px-2 py-0.5 text-xs aria-pressed:bg-muted"
            onClick={() => selectView('terminal')}
          >
            终端
          </button>
          <button
            type="button"
            aria-pressed={view === 'chat'}
            className="rounded px-2 py-0.5 text-xs aria-pressed:bg-muted"
            onClick={() => selectView('chat')}
          >
            对话
          </button>
          <button
            type="button"
            aria-pressed={isSplit}
            aria-label="分屏"
            title="Terminal + Chat Side-by-Side"
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs aria-pressed:bg-muted"
            onClick={() => selectView(isSplit ? 'terminal' : 'split')}
          >
            <Columns2 className="h-3 w-3" />
            分屏
          </button>
        </fieldset>
      )}
      {/* The terminal keeps its layout box while the conversation is shown:
          display:none collapses xterm to 0x0, and on return its cell metrics
          stay wrong until the next width change. visibility:hidden keeps the
          size, like inactive workspace tabs. In split mode both panes sit
          side-by-side without remounting the PTY subtree. */}
      <div className={isSplit ? 'relative flex min-h-0 flex-1' : 'relative min-h-0 flex-1'}>
        <div
          className={isSplit ? 'relative min-w-0 flex-1' : 'absolute inset-0'}
          style={view === 'chat' ? { visibility: 'hidden', pointerEvents: 'none' } : undefined}
        >
          {children(terminalVisible)}
        </div>
        {view !== 'terminal' && (
          <div
            data-testid={isSplit ? 'terminal-agent-split-chat' : undefined}
            className={
              isSplit
                ? 'min-w-0 flex-1 border-l border-border bg-background'
                : 'absolute inset-0 bg-background'
            }
          >
            {ptyId ? (
              <ErrorBoundary key={ptyId} context="agentChat">
                <TerminalAgentChat
                  terminalId={ptyId}
                  onAdoptIntoNativeChat={onAdoptIntoNativeChat}
                />
              </ErrorBoundary>
            ) : (
              <p role="status" className="p-3 text-sm text-muted-foreground">
                终端尚未就绪，请切回终端启动会话。
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
