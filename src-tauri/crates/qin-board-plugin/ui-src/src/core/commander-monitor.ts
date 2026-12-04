import { isActive, isCommander, type BoardCard } from './board-model'
import type { NotificationEventKind } from './notifications'
import type { CommanderPetSnapshot } from './pet'
import type { BoardSession } from './types'

const BUSY_RE =
  /generat|stream|tool|think|running|busy|working|processing|background|compact|retry|reload|queue|spawn|block|wait|stall/i
const WAIT_RE = /wait|ask|permission|approval|block/i
const TERMINAL_STOP_REASONS = new Set([
  'end_turn',
  'stop',
  'max_tokens',
  'length',
  'stop_sequence',
  'refusal',
  'content_filter',
  'end',
  'finish_reason_stop'
])

/** Dedup window between live stream `turn_done` / `message_end` and subsequent `list_board` snapshots. */
const TURN_DONE_DEDUP_MS = 15_000

export interface CommanderMonitorSignal {
  kind: NotificationEventKind
  sessionId: string
  title: string
  message: string
  severity?: 'info' | 'warning' | 'error'
  turnElapsedMs?: number
  /** Set when a new P0 or completion bubble should reopen a dismissed bubble. */
  reopenBubble?: boolean
}

export interface CommanderMonitor {
  /** Update transport connectivity; disconnecting resets live transient state without triggering completion. */
  onConnectionChange: (connected: boolean, detail?: string | null) => boolean
  /** Feed the latest `boardModel.commander` card (strictly Hub Commander only). */
  applyBoardCard: (card: BoardCard | null, nowMs?: number) => { changed: boolean; signals: CommanderMonitorSignal[] }
  /** Record initial status returned by `attach_session` (re-baselines live state without false completion). */
  onAttachState: (sessionId: string, status: string | null | undefined, nowMs?: number) => boolean
  /** Clear passive/active live subscription state (e.g. channel closed or switched). */
  onDetach: (sessionId?: string) => boolean
  /** Feed a real-time `qin-code` frame from `s:<sessionId>`; non-commander sessions are strictly ignored. */
  applySessionFrame: (
    sessionId: string,
    frame: Record<string, any> | null | undefined,
    nowMs?: number
  ) => { changed: boolean; signals: CommanderMonitorSignal[] }
  /** Current bound Hub Commander session id, if any. */
  getBoundSessionId: () => string | null
  /** Produce a `CommanderPetSnapshot` for `resolveCommanderPetState`. */
  snapshot: (nowMs?: number) => CommanderPetSnapshot
}

/**
 * Stateful, pure-logic Hub Commander status monitor shared by both the main
 * plugin view and the standalone `?view=pet` floating window.
 *
 * Guarantees:
 * - Strictly binds to the Hub Commander root session (ignores all other roots/subagents).
 * - Combines real-time passive session events (`text_delta`, `permission_request`,
 *   `ask_request`, `background_progress`, `turn_done`) with board snapshots
 *   (`activeSubagents`, `proactive_unread_p0`, `streaming`).
 * - Disconnecting immediately switches snapshot to `connected: false` (`unknown`)
 *   and re-baselines on reconnect without synthesizing false completions or duplicate alerts.
 */
export function createCommanderMonitor(): CommanderMonitor {
  let connected = false
  let connectionDetail: string | null = null
  let needsResync = true

  let commander: BoardSession | null = null
  let activeSubagents = 0
  let proactiveUnreadP0 = 0

  let liveAttached = false
  let liveBusy = false
  let turnStartedAt: number | null = null
  const activeTools = new Set<string>()
  const pendingPermissions = new Map<string, string>()
  const pendingAsks = new Map<string, { label: string; toolCallId: string | null }>()
  const bgTasks = new Map<string, string>()

  let prevBoardBusy = false
  let prevBoardWaiting = false
  let prevBoardProactiveP0 = 0
  let boardTurnStartedAt: number | null = null

  let lastCompletedAtMs: number | null = null
  let lastTurnDoneNotifiedAt = 0
  let celebrateSummary: string | null = null
  let alertSummary: string | null = null
  const seenP0RequestIds = new Set<string>()

  function clearLiveTransient() {
    liveAttached = false
    liveBusy = false
    turnStartedAt = null
    activeTools.clear()
    pendingPermissions.clear()
    pendingAsks.clear()
    bgTasks.clear()
  }

  function clearAllForSessionSwitch(nextCmd: BoardSession | null) {
    clearLiveTransient()
    commander = nextCmd
    activeSubagents = 0
    proactiveUnreadP0 = 0
    prevBoardBusy = false
    prevBoardWaiting = false
    prevBoardProactiveP0 = 0
    boardTurnStartedAt = null
    alertSummary = null
    lastCompletedAtMs = null
    celebrateSummary = null
    seenP0RequestIds.clear()
    needsResync = true
  }

  function recordTurnDone(
    sessionId: string,
    summary: string,
    elapsedMs: number,
    now: number,
    signals: CommanderMonitorSignal[]
  ) {
    if (lastTurnDoneNotifiedAt > 0 && now - lastTurnDoneNotifiedAt < TURN_DONE_DEDUP_MS) {
      return false
    }
    lastTurnDoneNotifiedAt = now
    lastCompletedAtMs = now
    celebrateSummary = summary
    signals.push({
      kind: 'turn_done',
      sessionId,
      title: 'Hub Commander 回复完成',
      message: summary,
      severity: 'info',
      turnElapsedMs: Math.max(0, elapsedMs),
      reopenBubble: true
    })
    return true
  }

  function onConnectionChange(nextConnected: boolean, detail?: string | null): boolean {
    const nextDetail = nextConnected ? null : detail?.trim() || null
    const changed = connected !== nextConnected || connectionDetail !== nextDetail
    connected = nextConnected
    connectionDetail = nextDetail
    if (!nextConnected) {
      clearLiveTransient()
      needsResync = true
      prevBoardBusy = false
      prevBoardWaiting = false
      boardTurnStartedAt = null
      return true
    }
    // Returning to connected: require the first fresh snapshot/attach to re-baseline
    // so a turn that ended while offline never fires a false completion on reconnect.
    needsResync = true
    return changed
  }

  function applyBoardCard(
    card: BoardCard | null,
    nowMs?: number
  ): { changed: boolean; signals: CommanderMonitorSignal[] } {
    const now = nowMs ?? Date.now()
    const signals: CommanderMonitorSignal[] = []
    const root = card && isCommander(card.root) && card.root.kind !== 'teammate' ? card.root : null

    if (!root) {
      if (commander === null && activeSubagents === 0 && proactiveUnreadP0 === 0) {
        return { changed: false, signals }
      }
      clearAllForSessionSwitch(null)
      return { changed: true, signals }
    }

    const switched = commander?.session_id !== root.session_id
    if (switched) {
      clearAllForSessionSwitch(root)
    } else {
      commander = root
    }

    const nextSubagents = card ? card.subs.filter((sub) => isActive(sub.session)).length : 0
    const nextProactiveP0 = Math.max(0, Number(root.proactive_unread_p0) || 0)
    const cmdBusy = !!(root.live && BUSY_RE.test(root.state || ''))
    const cmdWaiting = WAIT_RE.test(root.state || '')

    if (switched || needsResync) {
      // Baseline cleanly after first load, session switch, or reconnect.
      activeSubagents = nextSubagents
      proactiveUnreadP0 = nextProactiveP0
      prevBoardBusy = cmdBusy
      prevBoardWaiting = cmdWaiting
      prevBoardProactiveP0 = nextProactiveP0
      boardTurnStartedAt = cmdBusy ? root.streaming_since_ms || now : null
      if (!root.live) {
        clearLiveTransient()
      }
      if (nextProactiveP0 > 0 && !alertSummary) {
        alertSummary = `总控有 ${nextProactiveP0} 条 P0 紧急提醒`
      }
      needsResync = false
      return { changed: true, signals }
    }

    activeSubagents = nextSubagents
    proactiveUnreadP0 = nextProactiveP0

    if (!root.live) {
      clearLiveTransient()
    }

    // Proactive unread P0 increment (works even when chat is not open and stream missed it).
    if (nextProactiveP0 > prevBoardProactiveP0) {
      const msg = root.current_task || `总控有 ${nextProactiveP0} 条 P0 紧急提醒`
      alertSummary = msg
      signals.push({
        kind: 'p0',
        sessionId: root.session_id,
        title: 'Hub Commander 紧急汇报',
        message: msg,
        severity: 'warning',
        reopenBubble: true
      })
    }

    // Fallback waiting detection from board state when not already covered by live stream.
    if (!prevBoardWaiting && cmdWaiting && pendingPermissions.size === 0 && pendingAsks.size === 0) {
      const msg = root.current_task || '总控等待你拍板'
      alertSummary = msg
      signals.push({
        kind: 'p0',
        sessionId: root.session_id,
        title: 'Hub Commander 等待拍板',
        message: msg,
        severity: 'warning',
        reopenBubble: true
      })
    }

    // Fallback completion detection from board state (deduped against live `turn_done`).
    if (!liveAttached && prevBoardBusy && !cmdBusy && !cmdWaiting && root.live) {
      const elapsed = boardTurnStartedAt ? now - boardTurnStartedAt : 0
      recordTurnDone(root.session_id, root.current_task || '总控本轮已完成', elapsed, now, signals)
    }

    prevBoardBusy = cmdBusy
    prevBoardWaiting = cmdWaiting
    prevBoardProactiveP0 = nextProactiveP0
    boardTurnStartedAt = cmdBusy ? boardTurnStartedAt || root.streaming_since_ms || now : null

    return { changed: true, signals }
  }

  function onAttachState(sessionId: string, status: string | null | undefined, nowMs?: number): boolean {
    if (!commander || commander.session_id !== sessionId) return false
    const now = nowMs ?? Date.now()
    const nextBusy = typeof status === 'string' && BUSY_RE.test(status)
    const changed = !liveAttached || liveBusy !== nextBusy
    liveAttached = true
    liveBusy = nextBusy
    if (nextBusy && !turnStartedAt) {
      turnStartedAt = commander.streaming_since_ms || now
    } else if (!nextBusy) {
      turnStartedAt = null
    }
    return changed
  }

  function onDetach(sessionId?: string): boolean {
    if (sessionId && commander && commander.session_id !== sessionId) return false
    if (!liveAttached && !liveBusy && pendingPermissions.size === 0 && pendingAsks.size === 0 && bgTasks.size === 0) {
      return false
    }
    clearLiveTransient()
    return true
  }

  function applySessionFrame(
    sessionId: string,
    frame: Record<string, any> | null | undefined,
    nowMs?: number
  ): { changed: boolean; signals: CommanderMonitorSignal[] } {
    const signals: CommanderMonitorSignal[] = []
    if (!frame || typeof frame !== 'object' || !commander || commander.session_id !== sessionId) {
      return { changed: false, signals }
    }
    const now = nowMs ?? Date.now()
    const ev = typeof frame.ev === 'string' ? frame.ev : ''
    if (!ev) return { changed: false, signals }

    liveAttached = true

    switch (ev) {
      case 'message_accepted':
      case 'text_delta':
      case 'reasoning_delta':
      case 'connection_phase': {
        const wasBusy = liveBusy
        liveBusy = true
        if (!turnStartedAt) turnStartedAt = now
        return { changed: !wasBusy, signals }
      }
      case 'tool_start':
      case 'tool_exec': {
        const wasBusy = liveBusy
        liveBusy = true
        if (!turnStartedAt) turnStartedAt = now
        if (typeof frame.call_id === 'string' && frame.call_id) {
          activeTools.add(frame.call_id)
        }
        return { changed: !wasBusy, signals }
      }
      case 'tool_done': {
        let changed = false
        if (typeof frame.call_id === 'string' && frame.call_id) {
          activeTools.delete(frame.call_id)
          for (const [reqId, item] of Array.from(pendingAsks.entries())) {
            if (item.toolCallId === frame.call_id) {
              pendingAsks.delete(reqId)
              changed = true
            }
          }
          if (changed && pendingPermissions.size === 0 && pendingAsks.size === 0) {
            alertSummary = null
          }
        }
        return { changed, signals }
      }
      case 'permission_request': {
        const reqId = String(frame.request_id || `perm-${now}`)
        const msg = `请求授权：${frame.tool_name || '敏感操作'}`
        pendingPermissions.set(reqId, msg)
        alertSummary = msg
        if (!seenP0RequestIds.has(`perm:${reqId}`)) {
          seenP0RequestIds.add(`perm:${reqId}`)
          signals.push({
            kind: 'p0',
            sessionId,
            title: 'Hub Commander 等待拍板',
            message: msg,
            severity: 'warning',
            reopenBubble: true
          })
        }
        return { changed: true, signals }
      }
      case 'permission_resolved': {
        const reqId = String(frame.request_id || '')
        const deleted = reqId ? pendingPermissions.delete(reqId) : pendingPermissions.size > 0
        if (!reqId) pendingPermissions.clear()
        if (pendingPermissions.size === 0 && pendingAsks.size === 0) {
          alertSummary = null
        }
        return { changed: deleted, signals }
      }
      case 'ask_request': {
        const reqId = String(frame.request_id || `ask-${now}`)
        const firstQ = Array.isArray(frame.questions) ? frame.questions[0]?.question : null
        const msg = typeof firstQ === 'string' && firstQ.trim() ? firstQ.trim() : '有交互提问等待回答'
        pendingAsks.set(reqId, {
          label: msg,
          toolCallId: typeof frame.tool_call_id === 'string' ? frame.tool_call_id : null
        })
        alertSummary = msg
        if (!seenP0RequestIds.has(`ask:${reqId}`)) {
          seenP0RequestIds.add(`ask:${reqId}`)
          signals.push({
            kind: 'p0',
            sessionId,
            title: 'Hub Commander 等待拍板',
            message: msg,
            severity: 'warning',
            reopenBubble: true
          })
        }
        return { changed: true, signals }
      }
      case 'background_progress': {
        const taskId = String(frame.task_id || frame.label || 'bg')
        const label = String(frame.summary || frame.label || '后台任务')
        if (frame.done) {
          bgTasks.delete(taskId)
          signals.push({
            kind: 'bg_task',
            sessionId,
            title: '总控后台任务结束',
            message: label,
            severity: 'info'
          })
        } else {
          bgTasks.set(taskId, label)
        }
        return { changed: true, signals }
      }
      case 'bg_task_done':
      case 'background_task_completed': {
        const taskId = String(frame.task_id || frame.label || '')
        if (taskId) bgTasks.delete(taskId)
        else bgTasks.clear()
        signals.push({
          kind: 'bg_task',
          sessionId,
          title: '总控后台任务结束',
          message: String(frame.summary || frame.label || '后台任务已完成'),
          severity: 'info'
        })
        return { changed: true, signals }
      }
      case 'notification': {
        if (typeof frame.message !== 'string') return { changed: false, signals }
        if (frame.message.includes('[proactive-p0]')) {
          const text = frame.message.replace('[proactive-p0]', '').trim()
          alertSummary = text.slice(0, 60) || '总控有紧急汇报'
          signals.push({
            kind: 'p0',
            sessionId,
            title: 'Hub Commander 紧急汇报',
            message: text || '总控有紧急汇报',
            severity: 'warning',
            reopenBubble: true
          })
          return { changed: true, signals }
        }
        if (frame.message.includes('[proactive-digest]')) {
          const text = frame.message.replace('[proactive-digest]', '').trim()
          signals.push({
            kind: 'digest',
            sessionId,
            title: 'Hub Commander 主动摘要',
            message: text || '总控已生成阶段摘要',
            severity: 'info'
          })
          return { changed: false, signals }
        }
        return { changed: false, signals }
      }
      case 'message_end': {
        const stopReason = typeof frame.stop_reason === 'string' ? frame.stop_reason.trim().toLowerCase() : ''
        if (liveBusy && activeTools.size === 0 && TERMINAL_STOP_REASONS.has(stopReason)) {
          const elapsed = turnStartedAt ? now - turnStartedAt : 0
          liveBusy = false
          turnStartedAt = null
          prevBoardBusy = false
          recordTurnDone(sessionId, commander.title || '总控本轮回复已完成', elapsed, now, signals)
          return { changed: true, signals }
        }
        return { changed: false, signals }
      }
      case 'turn_done': {
        const wasBusy = liveBusy || prevBoardBusy
        const elapsed = turnStartedAt ? now - turnStartedAt : 0
        liveBusy = false
        turnStartedAt = null
        activeTools.clear()
        prevBoardBusy = false
        if (wasBusy || lastTurnDoneNotifiedAt === 0 || now - lastTurnDoneNotifiedAt >= TURN_DONE_DEDUP_MS) {
          recordTurnDone(sessionId, commander.title || '总控本轮回复已完成', elapsed, now, signals)
        }
        return { changed: true, signals }
      }
      case 'interrupted':
      case 'error':
      case 'session_close_requested': {
        const changed = liveBusy || activeTools.size > 0
        liveBusy = false
        turnStartedAt = null
        activeTools.clear()
        prevBoardBusy = false
        return { changed, signals }
      }
      default:
        return { changed: false, signals }
    }
  }

  function snapshot(nowMs?: number): CommanderPetSnapshot {
    const firstPerm = pendingPermissions.values().next().value
    const firstAsk = pendingAsks.values().next().value?.label
    return {
      connected,
      connectionDetail,
      commander,
      pendingPermissions: pendingPermissions.size,
      pendingAsks: pendingAsks.size,
      activeBgTasks: bgTasks.size,
      activeSubagents,
      proactiveUnreadP0,
      liveBusy,
      lastCompletedAtMs,
      alertSummary: firstPerm || firstAsk || alertSummary,
      celebrateSummary,
      nowMs
    }
  }

  return {
    onConnectionChange,
    applyBoardCard,
    onAttachState,
    onDetach,
    applySessionFrame,
    getBoundSessionId: () => commander?.session_id ?? null,
    snapshot
  }
}
