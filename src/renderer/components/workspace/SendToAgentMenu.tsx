import {
  Bot,
  ChevronDown,
  FileEdit,
  Loader2,
  MessageSquare,
  Send,
  Terminal as TerminalIcon
} from 'lucide-react'
import type React from 'react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  type AcpSession,
  type PendingPermission,
  type PendingQuestion,
  useAcpStore
} from '@/features/agent-session/stores/acp-store'
import { i18n } from '@/i18n'
import { persistenceApi } from '@/lib/persistence-api'
import { terminalApi } from '@/lib/terminal-api'
import { cn } from '@/lib/utils'
import { type AgentHookRuntimeState, useAgentHookStateStore } from '@/stores/agent-hook-state-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { getActiveWorktree, type Project, type Terminal } from '@/types/project'

export type AgentTargetStatus = 'working' | 'waiting' | 'idle' | 'error'
export type AgentDeliveryMode = 'send' | 'draft'

export interface AgentDeliveryTarget {
  id: string
  kind: 'agent-chat' | 'terminal'
  label: string
  subtitle?: string
  status: AgentTargetStatus
  /** Agent Chat session id when `kind === 'agent-chat'`. */
  sessionId?: string
  /** Project id owning this target (used for draft key persistence). */
  projectId?: string
  /** Terminal record id when `kind === 'terminal'`. */
  terminalId?: string
  /** Live PTY id used by `terminalApi.write` when `kind === 'terminal'`. */
  ptyId?: string
  /** True when backed by an active agent hook session. */
  hookTracked?: boolean
  cwd?: string
}

export interface SendToAgentScopeOption {
  id: string
  label: string
  count: number
}

export interface SendToAgentMenuProps {
  /** Number of items to deliver (drives default label and disabled state when `payload` is omitted). */
  itemCount?: number
  /** Custom trigger label; defaults to `Send N notes` / `Send 1 note`. */
  label?: string
  /** Static payload or lazy async builder invoked right before delivery. */
  payload?: string
  buildPayload?: () => string | Promise<string>
  /** Optional scope override (defaults to active project & active worktree). */
  projectId?: string
  cwd?: string
  /** Default delivery mode inside the menu (`send` = Send now, `draft` = Add to draft). */
  defaultMode?: AgentDeliveryMode
  /** Optional scope switcher rendered at the top of the menu (e.g. This file / All unsent notes). */
  scopes?: SendToAgentScopeOption[]
  activeScope?: string
  onScopeChange?: (scopeId: string) => void
  /** Invoked ONLY after delivery resolves successfully (e.g. to clear delivered notes). */
  onDelivered?: (result: {
    target: AgentDeliveryTarget
    mode: AgentDeliveryMode
    payload: string
  }) => void | Promise<void>
  disabled?: boolean
  size?: 'sm' | 'default'
  variant?: 'default' | 'secondary' | 'outline' | 'ghost'
  align?: 'start' | 'center' | 'end'
  className?: string
  ariaLabel?: string
}

const EMPTY_SESSIONS: Record<string, AcpSession> = {}
const EMPTY_PERMISSIONS: Record<string, PendingPermission> = {}
const EMPTY_QUESTIONS: Record<string, PendingQuestion> = {}
const EMPTY_TERMINALS: Terminal[] = []
const EMPTY_HOOK_STATES: Record<string, AgentHookRuntimeState> = {}
const EMPTY_PROJECTS: Project[] = []

export const AGENT_DRAFT_APPEND_EVENT = 'termul:agent-draft-append'

export interface AgentDraftAppendEventDetail {
  sessionId: string
  projectId?: string
  text: string
  fullDraft?: string
}

export const AGENT_STATUS_DOT_CLASS: Record<AgentTargetStatus, string> = {
  working: 'bg-primary',
  waiting: 'bg-warning',
  idle: 'bg-success',
  error: 'bg-destructive'
}

export const AGENT_STATUS_LABEL: Record<AgentTargetStatus, string> = {
  working: 'Working',
  waiting: 'Needs attention',
  idle: 'Ready',
  error: 'Error'
}

function normalizeFsPath(value?: string | null): string {
  if (!value) return ''
  return value.replace(/\\/g, '/').replace(/\/+$/, '')
}

function pathsMatchScope(targetCwd?: string | null, scopeCwd?: string | null): boolean {
  const normalizedTarget = normalizeFsPath(targetCwd)
  const normalizedScope = normalizeFsPath(scopeCwd)
  if (!normalizedTarget || !normalizedScope) return false
  return (
    normalizedTarget === normalizedScope ||
    normalizedTarget.startsWith(`${normalizedScope}/`) ||
    normalizedScope.startsWith(`${normalizedTarget}/`)
  )
}

function deriveChatStatus(
  session: AcpSession,
  pendingPermissions: Record<string, PendingPermission>,
  pendingQuestions: Record<string, PendingQuestion>
): AgentTargetStatus {
  if (session.status === 'error' || session.lastError) {
    return 'error'
  }
  const hasPermission = Object.values(pendingPermissions).some((p) => p.sessionId === session.id)
  const hasQuestion = Object.values(pendingQuestions).some((q) => q.sessionId === session.id)
  if (hasPermission || hasQuestion) {
    return 'waiting'
  }
  if (session.activeTurn || session.status === 'initializing') {
    return 'working'
  }
  return 'idle'
}

function deriveTerminalStatus(
  terminal: Terminal,
  hookState?: AgentHookRuntimeState
): AgentTargetStatus {
  if (terminal.healthStatus === 'crashed' || hookState?.state === 'error') {
    return 'error'
  }
  if (
    hookState?.state === 'needs_approval' ||
    hookState?.state === 'blocked' ||
    terminal.agentState === 'blocked'
  ) {
    return 'waiting'
  }
  if (hookState?.state === 'busy' || terminal.agentState === 'working') {
    return 'working'
  }
  return 'idle'
}

export interface CollectAgentTargetsInput {
  sessions: Record<string, AcpSession>
  pendingPermissions: Record<string, PendingPermission>
  pendingQuestions: Record<string, PendingQuestion>
  terminals: Terminal[]
  hookStates: Record<string, AgentHookRuntimeState>
  projectId?: string
  cwd?: string
}

/**
 * Resolve all active Agent Chats and Hook-tracked / live Terminals for a given
 * project or worktree scope. Hook-tracked terminals are prioritized ahead of
 * plain live shells so active CLI agents appear first.
 */
export function collectAgentTargets({
  sessions,
  pendingPermissions,
  pendingQuestions,
  terminals,
  hookStates,
  projectId,
  cwd
}: CollectAgentTargetsInput): {
  chats: AgentDeliveryTarget[]
  terminals: AgentDeliveryTarget[]
} {
  const hasScope = Boolean(projectId || cwd)

  const hookByTerminalId = new Map<string, AgentHookRuntimeState>()
  for (const state of Object.values(hookStates)) {
    if (state.state === 'ended') continue
    hookByTerminalId.set(state.terminal_id, state)
  }

  const chats: AgentDeliveryTarget[] = []
  for (const session of Object.values(sessions)) {
    if (!session || session.status === 'closed') continue
    if (hasScope) {
      const matchesProject = Boolean(projectId && session.projectId === projectId)
      const matchesCwd = pathsMatchScope(session.worktreePath ?? session.cwd, cwd)
      if (!matchesProject && !matchesCwd) continue
    }

    const status = deriveChatStatus(session, pendingPermissions, pendingQuestions)
    chats.push({
      id: `chat:${session.id}`,
      kind: 'agent-chat',
      label:
        session.title?.trim() ||
        i18n.t('sendToAgent.defaultChatLabel', { ns: 'workspace', id: session.id.slice(0, 6) }),
      subtitle: session.worktreeBranch || undefined,
      status,
      sessionId: session.id,
      projectId: session.projectId,
      cwd: session.worktreePath ?? session.cwd
    })
  }

  chats.sort((a, b) => a.label.localeCompare(b.label))

  const liveTerminals: AgentDeliveryTarget[] = []
  for (const terminal of terminals) {
    if (!terminal || terminal.quickTerminalId) continue
    if (terminal.healthStatus === 'exited' || terminal.healthStatus === 'crashed') continue
    const writeId = terminal.ptyId || terminal.id
    if (!writeId) continue

    const hookState =
      hookByTerminalId.get(terminal.id) ??
      (terminal.ptyId ? hookByTerminalId.get(terminal.ptyId) : undefined)

    if (hasScope) {
      const matchesProject = Boolean(
        projectId && (terminal.projectId === projectId || hookState?.project_id === projectId)
      )
      const matchesCwd = pathsMatchScope(terminal.cwd, cwd)
      if (!matchesProject && !matchesCwd) continue
    }

    const status = deriveTerminalStatus(terminal, hookState)
    const hookTracked = Boolean(hookState)
    const adapterLabel = hookState?.identity?.adapter_id
    const subtitle = adapterLabel
      ? `${adapterLabel} · hook`
      : terminal.agentName || terminal.shell || undefined

    liveTerminals.push({
      id: `terminal:${terminal.id}`,
      kind: 'terminal',
      label:
        terminal.name?.trim() ||
        i18n.t('sendToAgent.defaultTerminalLabel', {
          ns: 'workspace',
          id: terminal.id.slice(0, 6)
        }),
      subtitle,
      status,
      terminalId: terminal.id,
      projectId: terminal.projectId ?? hookState?.project_id,
      ptyId: writeId,
      hookTracked,
      cwd: terminal.cwd
    })
  }

  liveTerminals.sort((a, b) => {
    if (Boolean(a.hookTracked) !== Boolean(b.hookTracked)) {
      return a.hookTracked ? -1 : 1
    }
    return a.label.localeCompare(b.label)
  })

  return { chats, terminals: liveTerminals }
}

/**
 * Deliver text to a chosen Agent Chat or Terminal either immediately (`send`)
 * or as an unsent draft (`draft`). Rejects on delivery failure so callers keep
 * their pending notes intact.
 */
export async function deliverToAgentTarget(
  target: AgentDeliveryTarget,
  text: string,
  mode: AgentDeliveryMode
): Promise<void> {
  const payload = text.trim()
  if (!payload) {
    throw new Error(i18n.t('sendToAgent.nothingToSend', { ns: 'workspace' }))
  }

  if (target.kind === 'agent-chat') {
    if (!target.sessionId) {
      throw new Error(i18n.t('sendToAgent.errors.missingSessionId', { ns: 'workspace' }))
    }
    if (mode === 'send') {
      const sendPrompt = useAcpStore.getState().sendPrompt
      if (typeof sendPrompt !== 'function') {
        throw new Error(i18n.t('sendToAgent.errors.sendUnavailable', { ns: 'workspace' }))
      }
      await sendPrompt(target.sessionId, payload)
      return
    }

    // Add to draft: merge into the session's persisted draft key that ChatInputBar reads
    // and broadcast an event for any mounted composer instance.
    const draftProjectId = target.projectId ?? useProjectStore.getState().activeProjectId ?? ''
    const draftKey = `chat-draft/${draftProjectId}/${target.sessionId}`
    let existing = ''
    try {
      const res = await persistenceApi.read<string>(draftKey)
      if (res.success && typeof res.data === 'string') {
        existing = res.data
      }
    } catch {
      // Ignore read errors and write fresh draft.
    }
    const nextDraft = existing.trim().length > 0 ? `${existing.trimEnd()}\n\n${payload}` : payload
    const writeRes = await persistenceApi.write(draftKey, nextDraft)
    if (!writeRes.success) {
      throw new Error(
        writeRes.error || i18n.t('sendToAgent.errors.saveDraftFailed', { ns: 'workspace' })
      )
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(AGENT_DRAFT_APPEND_EVENT, {
          detail: {
            sessionId: target.sessionId,
            projectId: draftProjectId,
            text: payload,
            fullDraft: nextDraft
          }
        })
      )
    }
    return
  }

  const ptyId = target.ptyId ?? target.terminalId
  if (!ptyId) {
    throw new Error(i18n.t('sendToAgent.errors.missingPtyId', { ns: 'workspace' }))
  }

  // `send` submits with carriage return; `draft` inserts into the prompt without submitting.
  const data = mode === 'send' ? `${payload}\r` : payload
  const result = await terminalApi.write(ptyId, data)
  if (!result.success) {
    throw new Error(
      result.error || i18n.t('sendToAgent.errors.writeTerminalFailed', { ns: 'workspace' })
    )
  }
}

export function AgentStatusDot({
  status,
  className
}: {
  status: AgentTargetStatus
  className?: string
}): React.JSX.Element {
  const { t } = useTranslation('workspace')
  const statusLabel = t(`sendToAgent.status.${status}`)
  return (
    <span
      role="status"
      data-agent-status={status}
      aria-label={statusLabel}
      title={statusLabel}
      className={cn('size-2 shrink-0 rounded-full', AGENT_STATUS_DOT_CLASS[status], className)}
    />
  )
}

/**
 * Shared P0-4 dropdown menu listing active Agent Chats & Hook-tracked/live
 * Terminals in the current project/worktree with live 4-state status dots.
 * Holds delivery in-flight to prevent duplicate sends and invokes `onDelivered`
 * only after delivery succeeds.
 */
export function SendToAgentMenu({
  itemCount,
  label,
  payload,
  buildPayload,
  projectId,
  cwd,
  defaultMode = 'send',
  scopes,
  activeScope,
  onScopeChange,
  onDelivered,
  disabled = false,
  size = 'sm',
  variant = 'default',
  align = 'end',
  className,
  ariaLabel
}: SendToAgentMenuProps): React.JSX.Element {
  const { t } = useTranslation('workspace')
  const sessions = useAcpStore((s) => s.sessions ?? EMPTY_SESSIONS)
  const pendingPermissions = useAcpStore((s) => s.pendingPermissions ?? EMPTY_PERMISSIONS)
  const pendingQuestions = useAcpStore((s) => s.pendingQuestions ?? EMPTY_QUESTIONS)
  const terminals = useTerminalStore((s) => s.terminals ?? EMPTY_TERMINALS)
  const hookStates = useAgentHookStateStore((s) => s.states ?? EMPTY_HOOK_STATES)
  const projects = useProjectStore((s) => s.projects ?? EMPTY_PROJECTS)
  const activeProjectId = useProjectStore((s) => s.activeProjectId ?? '')

  const [mode, setMode] = useState<AgentDeliveryMode>(defaultMode)
  const [isSending, setIsSending] = useState(false)
  const inFlightRef = useRef(false)

  const resolvedScope = useMemo(() => {
    if (projectId || cwd) {
      return { projectId, cwd }
    }
    const activeProject = projects.find((p) => p.id === activeProjectId)
    if (!activeProject) {
      return { projectId: activeProjectId || undefined, cwd: undefined }
    }
    const activeWorktree = getActiveWorktree(activeProject)
    return {
      projectId: activeProject.id,
      cwd: activeWorktree?.path ?? activeProject.path
    }
  }, [projectId, cwd, projects, activeProjectId])

  const { chats, terminals: terminalTargets } = useMemo(
    () =>
      collectAgentTargets({
        sessions,
        pendingPermissions,
        pendingQuestions,
        terminals,
        hookStates,
        projectId: resolvedScope.projectId,
        cwd: resolvedScope.cwd
      }),
    [
      sessions,
      pendingPermissions,
      pendingQuestions,
      terminals,
      hookStates,
      resolvedScope.projectId,
      resolvedScope.cwd
    ]
  )

  const totalTargets = chats.length + terminalTargets.length
  const effectiveCount = itemCount ?? (payload && payload.trim().length > 0 ? 1 : 0)
  const triggerDisabled = disabled || isSending || (itemCount !== undefined && itemCount <= 0)

  const defaultLabel =
    effectiveCount > 0
      ? t('sendToAgent.sendNotes', { count: effectiveCount })
      : t('sendToAgent.sendToAgent')

  const triggerText = label ?? defaultLabel

  const handleDeliver = useCallback(
    async (target: AgentDeliveryTarget, deliveryMode: AgentDeliveryMode) => {
      if (inFlightRef.current) return
      inFlightRef.current = true
      setIsSending(true)
      try {
        const text = buildPayload ? await buildPayload() : (payload ?? '')
        if (!text.trim()) {
          toast.error(t('sendToAgent.nothingToSend'))
          return
        }
        await deliverToAgentTarget(target, text, deliveryMode)
        await onDelivered?.({ target, mode: deliveryMode, payload: text })
        toast.success(
          deliveryMode === 'send'
            ? t('sendToAgent.sentToast', { target: target.label })
            : t('sendToAgent.draftAddedToast', { target: target.label })
        )
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('sendToAgent.deliverFailed'))
      } finally {
        inFlightRef.current = false
        setIsSending(false)
      }
    },
    [buildPayload, payload, onDelivered, t]
  )

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size={size}
          variant={variant}
          disabled={triggerDisabled}
          aria-label={ariaLabel ?? triggerText}
          aria-busy={isSending}
          className={cn('h-7 gap-1.5 px-2.5 text-xs', className)}
        >
          {isSending ? (
            <Loader2 size={13} className="animate-spin shrink-0" />
          ) : (
            <Send size={13} className="shrink-0" />
          )}
          <span className="truncate">{isSending ? t('sendToAgent.sending') : triggerText}</span>
          <ChevronDown size={12} className="shrink-0 opacity-70" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align={align} className="w-72 p-1.5">
        {/* Delivery mode toggle: Send now vs Add to draft */}
        <div
          role="group"
          aria-label={t('sendToAgent.deliveryMode')}
          className="mb-1.5 grid grid-cols-2 gap-1 rounded-md bg-secondary/50 p-0.5"
        >
          <button
            type="button"
            aria-pressed={mode === 'send'}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setMode('send')
            }}
            className={cn(
              'flex items-center justify-center gap-1 rounded-sm px-2 py-1 text-2xs font-medium transition-colors',
              mode === 'send'
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            <Send size={11} />
            {t('sendToAgent.sendNow')}
          </button>
          <button
            type="button"
            aria-pressed={mode === 'draft'}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setMode('draft')
            }}
            className={cn(
              'flex items-center justify-center gap-1 rounded-sm px-2 py-1 text-2xs font-medium transition-colors',
              mode === 'draft'
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            <FileEdit size={11} />
            {t('sendToAgent.addToDraft')}
          </button>
        </div>

        {/* Optional scope selector (e.g. This file / All unsent notes) */}
        {scopes && scopes.length > 0 && onScopeChange && (
          <div
            role="group"
            aria-label={t('sendToAgent.noteScope')}
            className="mb-1.5 flex items-center gap-1 rounded-md border border-border/60 bg-background/60 p-0.5"
          >
            {scopes.map((scope) => {
              const isActive = scope.id === activeScope
              return (
                <button
                  key={scope.id}
                  type="button"
                  aria-pressed={isActive}
                  disabled={scope.count === 0 && !isActive}
                  onClick={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    onScopeChange(scope.id)
                  }}
                  className={cn(
                    'flex-1 rounded-sm px-2 py-1 text-2xs font-medium transition-colors disabled:opacity-40',
                    isActive
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {scope.label} ({scope.count})
                </button>
              )
            })}
          </div>
        )}

        <DropdownMenuSeparator />

        {totalTargets === 0 ? (
          <div className="px-2 py-4 text-center text-xs text-muted-foreground">
            <Bot size={16} className="mx-auto mb-1.5 opacity-60" />
            <p>{t('sendToAgent.empty')}</p>
          </div>
        ) : (
          <>
            {chats.length > 0 && (
              <>
                <DropdownMenuLabel className="px-2 py-1 text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t('sendToAgent.agentChats')}
                </DropdownMenuLabel>
                {chats.map((target) => (
                  <DropdownMenuItem
                    key={target.id}
                    disabled={isSending}
                    onSelect={() => {
                      void handleDeliver(target, mode)
                    }}
                    className="flex items-center gap-2 px-2 py-1.5 cursor-pointer"
                  >
                    <AgentStatusDot status={target.status} />
                    <MessageSquare size={13} className="shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-foreground">
                        {target.label}
                      </div>
                      {target.subtitle && (
                        <div className="truncate text-3xs text-muted-foreground">
                          {target.subtitle}
                        </div>
                      )}
                    </div>
                    <span className="shrink-0 text-3xs text-muted-foreground">
                      {mode === 'send' ? t('sendToAgent.sendShort') : t('sendToAgent.draftShort')}
                    </span>
                  </DropdownMenuItem>
                ))}
              </>
            )}

            {chats.length > 0 && terminalTargets.length > 0 && <DropdownMenuSeparator />}

            {terminalTargets.length > 0 && (
              <>
                <DropdownMenuLabel className="px-2 py-1 text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t('sendToAgent.terminals')}
                </DropdownMenuLabel>
                {terminalTargets.map((target) => (
                  <DropdownMenuItem
                    key={target.id}
                    disabled={isSending}
                    onSelect={() => {
                      void handleDeliver(target, mode)
                    }}
                    className="flex items-center gap-2 px-2 py-1.5 cursor-pointer"
                  >
                    <AgentStatusDot status={target.status} />
                    <TerminalIcon size={13} className="shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-foreground">
                        {target.label}
                      </div>
                      {target.subtitle && (
                        <div className="truncate text-3xs text-muted-foreground">
                          {target.subtitle}
                        </div>
                      )}
                    </div>
                    <span className="shrink-0 text-3xs text-muted-foreground">
                      {mode === 'send' ? t('sendToAgent.sendShort') : t('sendToAgent.draftShort')}
                    </span>
                  </DropdownMenuItem>
                ))}
              </>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
