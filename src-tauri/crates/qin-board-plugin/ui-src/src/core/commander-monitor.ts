import { isActive, isCommander, type BoardCard } from './board-model'
import type { NotificationEventKind } from './notifications'
import { CELEBRATE_WINDOW_MS, type CommanderPetSnapshot } from './pet'
import type { BoardSession } from './types'

const BUSY_RE =
  /generat|stream|tool|think|running|busy|working|processing|background|compact|retry|reload|queue|spawn|block|wait|stall/i
const WAIT_RE = /wait|ask|permission|approval|block/i
const CONNECTION_PHASE_BUSY_RE = /generat|stream|think|tool|working|processing/i
const CONNECTION_PHASE_IDLE_RE = /idle|ready|done|complete|standby|open|connected/i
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

/**
 * Grace window before an idle board snapshot self-heals a stale `liveBusy = true`
 * (e.g. missed `turn_done` or a `nothing_to_do` silent turn).
 */
export const IDLE_SELF_HEAL_GRACE_MS = 4_000
/** Longer grace window to self-heal even leaked `activeTools` when board continuously reports idle. */
export const IDLE_SELF_HEAL_STALE_TOOLS_MS = 15_000

/**
 * Auto-decay window for unacknowledged proactive P0 reminders (10 minutes).
 * If no new P0 increment arrives within this window, the pet stops showing
 * a stale persistent alert / exclamation badge.
 */
export const PROACTIVE_P0_STALE_MS = 10 * 60 * 1000

export interface ProactiveP0Ack {
  sessionId: string
  watermark: number
  updatedAtMs?: number
}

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
  /**
   * Explicitly acknowledge the current Hub Commander proactive P0 watermark
   * (e.g. clicking `×`, clicking the pet, or viewing/messaging Hub Commander).
   * Clears stale `alert` state and returns the persisted ack payload for cross-window sync.
   */
  acknowledgeProactiveP0: (opts?: {
    sessionId?: string | null
    nowMs?: number
  }) => { changed: boolean; ack: ProactiveP0Ack | null }
  /** Apply a cross-window synced P0 acknowledgment watermark (from main <-> floating window). */
  syncAcknowledgedProactiveP0: (ack: ProactiveP0Ack | null | undefined) => boolean
  /** Remaining ms until the next time-based state expiry (`celebrate` or 10m proactive P0 decay). */
  nextExpiryDelayMs: (nowMs?: number) => number | null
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
 * - Tracks an acknowledged proactive P0 watermark + 10-minute auto-decay so dismissed,
 *   viewed, or stale P0 reminders never stay stuck in `alert` or resurrect on `turn_done`.
 * - Disconnecting immediately switches snapshot to `connected: false` (`unknown`)
 *   and re-baselines on reconnect without synthesizing false completions or duplicate alerts.
 */
export function createCommanderMonitor(): CommanderMonitor {
  let connected = false
  let connectionDetail: string | null = null
  let needsResync = true

  let commander: BoardSession | null = null
  let activeSubagents = 0
  let rawProactiveUnreadP0 = 0
  let acknowledgedProactiveP0 = 0
  let proactiveP0UpdatedAtMs: number | null = null
  let liveProactiveAlert: { message: string; atMs: number } | null = null
  const ackWatermarkBySession = new Map<string, { watermark: number; updatedAtMs: number }>()

  let liveAttached = false
  let liveBusy = false
  let lastLiveActivityAtMs: number | null = null
  let lastPromptAlertAtMs: number | null = null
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

  function effectiveBoardProactiveP0(now: number): number {
    const unread = Math.max(0, rawProactiveUnreadP0 - acknowledgedProactiveP0)
    if (unread <= 0) return 0
    if (proactiveP0UpdatedAtMs != null && now - proactiveP0UpdatedAtMs >= PROACTIVE_P0_STALE_MS) {
      return 0
    }
    return unread
  }

  function activeLiveProactiveMessage(now: number): string | null {
    if (!liveProactiveAlert) return null
    if (now - liveProactiveAlert.atMs >= PROACTIVE_P0_STALE_MS) {
      return null
    }
    return liveProactiveAlert.message
  }

  function clearLiveTransient() {
    liveAttached = false
    liveBusy = false
    lastLiveActivityAtMs = null
    lastPromptAlertAtMs = null
    turnStartedAt = null
    activeTools.clear()
    pendingPermissions.clear()
    pendingAsks.clear()
    bgTasks.clear()
  }

  /**
   * Clears stale live prompt/proactive alerts when a turn finishes, gets cancelled,
   * accepts a new user message, or when the daemon confirms the session is back to idle.
   * Returns true if any alert state actually changed.
   */
  function clearStaleLiveAlerts(now: number, opts?: { clearLiveProactive?: boolean; acknowledgeBoardP0?: boolean }): boolean {
    let changed = false
    if (pendingPermissions.size > 0) {
      pendingPermissions.clear()
      changed = true
    }
    if (pendingAsks.size > 0) {
      pendingAsks.clear()
      changed = true
    }
    lastPromptAlertAtMs = null
    if (opts?.clearLiveProactive && liveProactiveAlert !== null) {
      liveProactiveAlert = null
      changed = true
    }
    if (opts?.acknowledgeBoardP0 && rawProactiveUnreadP0 > acknowledgedProactiveP0) {
      acknowledgedProactiveP0 = rawProactiveUnreadP0
      proactiveP0UpdatedAtMs = null
      if (commander?.session_id) {
        const prevRec = ackWatermarkBySession.get(commander.session_id)
        ackWatermarkBySession.set(commander.session_id, {
          watermark: Math.max(prevRec?.watermark ?? 0, acknowledgedProactiveP0),
          updatedAtMs: now
        })
      }
      changed = true
    }
    const cmdWaiting = !!(commander && WAIT_RE.test(commander.state || ''))
    if (
      pendingPermissions.size === 0 &&
      pendingAsks.size === 0 &&
      !activeLiveProactiveMessage(now) &&
      effectiveBoardProactiveP0(now) === 0 &&
      !cmdWaiting
    ) {
      if (alertSummary !== null) changed = true
      alertSummary = null
    }
    return changed
  }

  function clearAllForSessionSwitch(nextCmd: BoardSession | null) {
    clearLiveTransient()
    commander = nextCmd
    activeSubagents = 0
    rawProactiveUnreadP0 = 0
    const remembered = nextCmd ? ackWatermarkBySession.get(nextCmd.session_id) : undefined
    acknowledgedProactiveP0 = remembered ? remembered.watermark : 0
    proactiveP0UpdatedAtMs = null
    liveProactiveAlert = null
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
      if (commander === null && activeSubagents === 0 && rawProactiveUnreadP0 === 0) {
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

    // If the backend counter decreased (e.g. daemon cleared or restarted), lower the
    // acknowledged watermark to match so future P0s starting at 1 trigger immediately.
    if (nextProactiveP0 < acknowledgedProactiveP0) {
      acknowledgedProactiveP0 = nextProactiveP0
      const prevRec = ackWatermarkBySession.get(root.session_id)
      if (prevRec && nextProactiveP0 < prevRec.watermark) {
        ackWatermarkBySession.set(root.session_id, {
          watermark: nextProactiveP0,
          updatedAtMs: prevRec.updatedAtMs
        })
      }
    }

    if (switched || needsResync) {
      // Baseline cleanly after first load, session switch, or reconnect.
      activeSubagents = nextSubagents
      rawProactiveUnreadP0 = nextProactiveP0
      prevBoardBusy = cmdBusy
      prevBoardWaiting = cmdWaiting
      prevBoardProactiveP0 = nextProactiveP0
      boardTurnStartedAt = cmdBusy ? root.streaming_since_ms || now : null
      if (!root.live) {
        clearLiveTransient()
      } else if (!cmdBusy && !cmdWaiting) {
        liveBusy = false
        lastLiveActivityAtMs = null
        turnStartedAt = null
        activeTools.clear()
        clearStaleLiveAlerts(now, { clearLiveProactive: nextProactiveP0 <= acknowledgedProactiveP0 })
      } else if (!cmdBusy && liveBusy) {
        liveBusy = false
        lastLiveActivityAtMs = null
        turnStartedAt = null
        activeTools.clear()
      }
      const unacked = Math.max(0, nextProactiveP0 - acknowledgedProactiveP0)
      if (unacked > 0) {
        if (proactiveP0UpdatedAtMs == null) {
          proactiveP0UpdatedAtMs = now
        }
        if (effectiveBoardProactiveP0(now) > 0 && !alertSummary) {
          alertSummary = `总控有 ${unacked} 条 P0 紧急提醒`
        }
      } else {
        proactiveP0UpdatedAtMs = null
        if (pendingPermissions.size === 0 && pendingAsks.size === 0 && !activeLiveProactiveMessage(now) && !cmdWaiting) {
          alertSummary = null
        }
      }
      needsResync = false
      return { changed: true, signals }
    }

    activeSubagents = nextSubagents
    rawProactiveUnreadP0 = nextProactiveP0

    if (!root.live) {
      clearLiveTransient()
    } else if (!cmdBusy && !cmdWaiting) {
      if (liveBusy) {
        const idleElapsed = lastLiveActivityAtMs === null ? Infinity : now - lastLiveActivityAtMs
        const canHealClean = activeTools.size === 0 && idleElapsed >= IDLE_SELF_HEAL_GRACE_MS
        const canHealStaleTools = idleElapsed >= IDLE_SELF_HEAL_STALE_TOOLS_MS
        if (canHealClean || canHealStaleTools) {
          liveBusy = false
          lastLiveActivityAtMs = null
          turnStartedAt = null
          activeTools.clear()
        }
      }
      // Self-heal leaked permission/ask prompts (e.g. missed `permission_resolved` across reconnect/reload)
      // once the authoritative board continuously reports `!cmdBusy && !cmdWaiting` past the grace window.
      if (pendingPermissions.size > 0 || pendingAsks.size > 0) {
        const promptAge = lastPromptAlertAtMs === null ? Infinity : now - lastPromptAlertAtMs
        if (promptAge >= IDLE_SELF_HEAL_GRACE_MS) {
          clearStaleLiveAlerts(now, { clearLiveProactive: false })
        }
      }
      // Self-heal a live `[proactive-p0]` alert if the board confirms zero unacked proactive P0s past grace.
      if (
        liveProactiveAlert !== null &&
        nextProactiveP0 <= acknowledgedProactiveP0 &&
        now - liveProactiveAlert.atMs >= IDLE_SELF_HEAL_GRACE_MS
      ) {
        liveProactiveAlert = null
      }
    }

    // Proactive unread P0 increment (triggers ONLY when strictly above both previous raw & acked watermark).
    if (nextProactiveP0 > prevBoardProactiveP0 && nextProactiveP0 > acknowledgedProactiveP0) {
      proactiveP0UpdatedAtMs = now
      const unacked = nextProactiveP0 - acknowledgedProactiveP0
      const msg = root.current_task || `总控有 ${unacked} 条 P0 紧急提醒`
      alertSummary = msg
      signals.push({
        kind: 'p0',
        sessionId: root.session_id,
        title: 'Hub Commander 紧急汇报',
        message: msg,
        severity: 'warning',
        reopenBubble: true
      })
    } else if (
      effectiveBoardProactiveP0(now) === 0 &&
      !activeLiveProactiveMessage(now) &&
      pendingPermissions.size === 0 &&
      pendingAsks.size === 0 &&
      !cmdWaiting
    ) {
      alertSummary = null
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

  function acknowledgeProactiveP0(opts?: {
    sessionId?: string | null
    nowMs?: number
  }): { changed: boolean; ack: ProactiveP0Ack | null } {
    const now = opts?.nowMs ?? Date.now()
    const targetSid = opts?.sessionId || commander?.session_id || null
    if (commander && targetSid && targetSid !== commander.session_id) {
      return { changed: false, ack: null }
    }
    const prevEff = effectiveBoardProactiveP0(now)
    const hadLive = activeLiveProactiveMessage(now) !== null
    const nextWatermark = Math.max(acknowledgedProactiveP0, rawProactiveUnreadP0)
    const watermarkAdvanced = nextWatermark > acknowledgedProactiveP0

    acknowledgedProactiveP0 = nextWatermark
    proactiveP0UpdatedAtMs = null
    liveProactiveAlert = null
    const cmdWaiting = !!(commander && WAIT_RE.test(commander.state || ''))
    let clearedPrompts = false
    if (!cmdWaiting && (pendingPermissions.size > 0 || pendingAsks.size > 0)) {
      pendingPermissions.clear()
      pendingAsks.clear()
      lastPromptAlertAtMs = null
      clearedPrompts = true
    }
    if (pendingPermissions.size === 0 && pendingAsks.size === 0 && !cmdWaiting) {
      alertSummary = null
    }

    if (targetSid) {
      const prevRec = ackWatermarkBySession.get(targetSid)
      const persistedWatermark = Math.max(prevRec?.watermark ?? 0, nextWatermark)
      ackWatermarkBySession.set(targetSid, { watermark: persistedWatermark, updatedAtMs: now })
    }

    const changed = prevEff > 0 || hadLive || watermarkAdvanced || clearedPrompts
    const ack: ProactiveP0Ack | null = targetSid
      ? {
          sessionId: targetSid,
          watermark: nextWatermark,
          updatedAtMs: now
        }
      : null
    return { changed, ack }
  }

  function syncAcknowledgedProactiveP0(ack: ProactiveP0Ack | null | undefined): boolean {
    if (!ack || typeof ack.sessionId !== 'string' || !ack.sessionId) return false
    const watermark = Math.max(0, Math.floor(Number(ack.watermark) || 0))
    const updatedAtMs =
      typeof ack.updatedAtMs === 'number' && Number.isFinite(ack.updatedAtMs) ? ack.updatedAtMs : 0

    const prevRec = ackWatermarkBySession.get(ack.sessionId)
    if (prevRec && prevRec.watermark >= watermark && prevRec.updatedAtMs >= updatedAtMs) {
      return false
    }
    ackWatermarkBySession.set(ack.sessionId, {
      watermark: Math.max(prevRec?.watermark ?? 0, watermark),
      updatedAtMs: Math.max(prevRec?.updatedAtMs ?? 0, updatedAtMs)
    })

    if (!commander || commander.session_id !== ack.sessionId) {
      return false
    }

    let changed = false
    if (watermark > acknowledgedProactiveP0) {
      acknowledgedProactiveP0 = watermark
      changed = true
    }
    if (liveProactiveAlert && (updatedAtMs === 0 || updatedAtMs >= liveProactiveAlert.atMs)) {
      liveProactiveAlert = null
      changed = true
    }
    if (
      !WAIT_RE.test(commander.state || '') &&
      (pendingPermissions.size > 0 || pendingAsks.size > 0) &&
      (updatedAtMs === 0 || lastPromptAlertAtMs === null || updatedAtMs >= lastPromptAlertAtMs)
    ) {
      pendingPermissions.clear()
      pendingAsks.clear()
      lastPromptAlertAtMs = null
      changed = true
    }
    if (rawProactiveUnreadP0 <= acknowledgedProactiveP0) {
      proactiveP0UpdatedAtMs = null
      if (
        !liveProactiveAlert &&
        pendingPermissions.size === 0 &&
        pendingAsks.size === 0 &&
        !WAIT_RE.test(commander.state || '')
      ) {
        if (alertSummary !== null) changed = true
        alertSummary = null
      }
    }
    return changed
  }

  function nextExpiryDelayMs(nowMs?: number): number | null {
    const now = nowMs ?? Date.now()
    let minDelay: number | null = null
    const push = (remain: number) => {
      if (remain <= 0) return
      const clamped = Math.max(50, remain + 50)
      if (minDelay === null || clamped < minDelay) minDelay = clamped
    }
    if (typeof lastCompletedAtMs === 'number' && Number.isFinite(lastCompletedAtMs)) {
      const remain = CELEBRATE_WINDOW_MS - (now - lastCompletedAtMs)
      if (remain > 0) push(remain)
    }
    if (
      Math.max(0, rawProactiveUnreadP0 - acknowledgedProactiveP0) > 0 &&
      proactiveP0UpdatedAtMs != null
    ) {
      const remain = PROACTIVE_P0_STALE_MS - (now - proactiveP0UpdatedAtMs)
      if (remain > 0) push(remain)
    }
    if (liveProactiveAlert) {
      const remain = PROACTIVE_P0_STALE_MS - (now - liveProactiveAlert.atMs)
      if (remain > 0) push(remain)
    }
    return minDelay
  }

  function onAttachState(sessionId: string, status: string | null | undefined, nowMs?: number): boolean {
    if (!commander || commander.session_id !== sessionId) return false
    const now = nowMs ?? Date.now()
    const nextBusy = typeof status === 'string' && BUSY_RE.test(status)
    const nextWaiting = typeof status === 'string' && WAIT_RE.test(status)
    let changed = !liveAttached || liveBusy !== nextBusy
    liveAttached = true
    liveBusy = nextBusy
    lastLiveActivityAtMs = nextBusy ? now : null
    if (nextBusy && !turnStartedAt) {
      turnStartedAt = commander.streaming_since_ms || now
    } else if (!nextBusy) {
      turnStartedAt = null
      activeTools.clear()
      if (!nextWaiting) {
        if (clearStaleLiveAlerts(now, { clearLiveProactive: true })) {
          changed = true
        }
      }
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
      case 'message_accepted': {
        const wasBusy = liveBusy
        liveBusy = true
        lastLiveActivityAtMs = now
        if (!turnStartedAt) turnStartedAt = now
        // A newly accepted user message supersedes any lingering prior prompt/proactive alerts
        // even in a separate floating pet WebView before storage ack polling fires.
        const cleared = clearStaleLiveAlerts(now, { clearLiveProactive: true, acknowledgeBoardP0: true })
        return { changed: !wasBusy || cleared, signals }
      }
      case 'text_delta':
      case 'reasoning_delta': {
        const wasBusy = liveBusy
        liveBusy = true
        lastLiveActivityAtMs = now
        if (!turnStartedAt) turnStartedAt = now
        return { changed: !wasBusy, signals }
      }
      case 'connection_phase': {
        const phase = String(frame.phase ?? frame.state ?? frame.status ?? '').trim()
        if (phase && CONNECTION_PHASE_BUSY_RE.test(phase)) {
          const wasBusy = liveBusy
          liveBusy = true
          lastLiveActivityAtMs = now
          if (!turnStartedAt) turnStartedAt = now
          return { changed: !wasBusy, signals }
        }
        if (phase && CONNECTION_PHASE_IDLE_RE.test(phase)) {
          const cleared = clearStaleLiveAlerts(now, { clearLiveProactive: false })
          const changed = liveBusy || activeTools.size > 0 || cleared
          liveBusy = false
          lastLiveActivityAtMs = null
          turnStartedAt = null
          activeTools.clear()
          return { changed, signals }
        }
        return { changed: false, signals }
      }
      case 'tool_start':
      case 'tool_exec': {
        const wasBusy = liveBusy
        liveBusy = true
        lastLiveActivityAtMs = now
        if (!turnStartedAt) turnStartedAt = now
        if (typeof frame.call_id === 'string' && frame.call_id) {
          activeTools.add(frame.call_id)
        }
        return { changed: !wasBusy, signals }
      }
      case 'tool_done': {
        let changed = false
        lastLiveActivityAtMs = now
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
        lastPromptAlertAtMs = now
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
        lastPromptAlertAtMs = now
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
          const summary = text.slice(0, 60) || '总控有紧急汇报'
          liveProactiveAlert = { message: summary, atMs: now }
          proactiveP0UpdatedAtMs = now
          alertSummary = summary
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
          clearStaleLiveAlerts(now, { clearLiveProactive: true })
          recordTurnDone(sessionId, commander.title || '总控本轮回复已完成', elapsed, now, signals)
          return { changed: true, signals }
        }
        return { changed: false, signals }
      }
      case 'turn_done': {
        const wasBusy = liveBusy || prevBoardBusy
        const elapsed = turnStartedAt ? now - turnStartedAt : 0
        liveBusy = false
        lastLiveActivityAtMs = null
        turnStartedAt = null
        activeTools.clear()
        prevBoardBusy = false
        clearStaleLiveAlerts(now, { clearLiveProactive: true })
        if (wasBusy || lastTurnDoneNotifiedAt === 0 || now - lastTurnDoneNotifiedAt >= TURN_DONE_DEDUP_MS) {
          recordTurnDone(sessionId, commander.title || '总控本轮回复已完成', elapsed, now, signals)
        }
        return { changed: true, signals }
      }
      case 'silent_turn':
      case 'nothing_to_do':
      case 'turn_cancelled':
      case 'turn_aborted':
      case 'interrupted':
      case 'error':
      case 'session_close_requested': {
        const cleared = clearStaleLiveAlerts(now, { clearLiveProactive: true })
        const changed = liveBusy || activeTools.size > 0 || cleared
        liveBusy = false
        lastLiveActivityAtMs = null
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
    const now = nowMs ?? Date.now()
    const firstPerm = pendingPermissions.values().next().value
    const firstAsk = pendingAsks.values().next().value?.label
    const effBoardP0 = effectiveBoardProactiveP0(now)
    const liveP0Msg = activeLiveProactiveMessage(now)
    const effectiveP0Count = effBoardP0 > 0 ? effBoardP0 : liveP0Msg ? 1 : 0
    const cmdWaiting = !!(commander && WAIT_RE.test(commander.state || ''))
    const effectiveAlertSummary =
      firstPerm ||
      firstAsk ||
      liveP0Msg ||
      (effBoardP0 > 0
        ? alertSummary || `总控有 ${effBoardP0} 条 P0 紧急提醒`
        : cmdWaiting
          ? alertSummary
          : null)

    return {
      connected,
      connectionDetail,
      commander,
      pendingPermissions: pendingPermissions.size,
      pendingAsks: pendingAsks.size,
      activeBgTasks: bgTasks.size,
      activeSubagents,
      proactiveUnreadP0: effectiveP0Count,
      liveBusy,
      lastCompletedAtMs,
      alertSummary: effectiveAlertSummary,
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
    acknowledgeProactiveP0,
    syncAcknowledgedProactiveP0,
    nextExpiryDelayMs,
    getBoundSessionId: () => commander?.session_id ?? null,
    snapshot
  }
}
