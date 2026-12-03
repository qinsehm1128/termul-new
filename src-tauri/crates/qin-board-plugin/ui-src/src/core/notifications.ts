import type { SeHostBridge } from './types'

export type NotificationEventKind = 'p0' | 'turn_done' | 'bg_task' | 'digest'

export interface NotificationPrefs {
  enabled: boolean
  /** P0 approval / ask prompt / urgent patrol alert (default ON). */
  p0: boolean
  /** Hub Commander main turn completed after running >= minTurnSecs (default ON). */
  turnDone: boolean
  /** Background task completed or failed (default OFF). */
  bgTask: boolean
  /** Routine proactive digest (default OFF). */
  digest: boolean
  /** Minimum commander turn duration (seconds) before notifying turn completion. */
  minTurnSecs: number
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  enabled: false,
  p0: true,
  turnDone: true,
  bgTask: false,
  digest: false,
  minTurnSecs: 10
}

export function normalizeNotificationPrefs(raw: unknown): NotificationPrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_NOTIFICATION_PREFS }
  const r = raw as Record<string, unknown>
  const minSecs =
    typeof r.minTurnSecs === 'number' && Number.isFinite(r.minTurnSecs)
      ? Math.max(0, Math.min(300, Math.round(r.minTurnSecs)))
      : DEFAULT_NOTIFICATION_PREFS.minTurnSecs
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_NOTIFICATION_PREFS.enabled,
    p0: typeof r.p0 === 'boolean' ? r.p0 : DEFAULT_NOTIFICATION_PREFS.p0,
    turnDone: typeof r.turnDone === 'boolean' ? r.turnDone : DEFAULT_NOTIFICATION_PREFS.turnDone,
    bgTask: typeof r.bgTask === 'boolean' ? r.bgTask : DEFAULT_NOTIFICATION_PREFS.bgTask,
    digest: typeof r.digest === 'boolean' ? r.digest : DEFAULT_NOTIFICATION_PREFS.digest,
    minTurnSecs: minSecs
  }
}

export interface NotifyGateInput {
  prefs: NotificationPrefs
  kind: NotificationEventKind
  sessionId: string
  /** True when the event comes from a subagent/teammate rather than the Hub Commander. */
  isSubagent?: boolean
  /** True when user is actively viewing this exact session in a visible focused window. */
  viewingSameSession: boolean
  /** Elapsed turn duration in milliseconds (checked for `turn_done`). */
  turnElapsedMs?: number | null
  /** True for explicit user-triggered test notification (bypasses focus/throttle/enabled checks). */
  forceTest?: boolean
  nowMs?: number
  throttleMs?: number
}

export const DEFAULT_NOTIFY_THROTTLE_MS = 8000

/**
 * Pure anti-spam & event-tier gate for Hub Commander system notifications.
 * Returns `{ allow: true }` or `{ allow: false, reason }` and tracks per-session
 * cooldown timestamps so rapid bursts collapse cleanly.
 */
export function createNotificationGate(throttleMs: number = DEFAULT_NOTIFY_THROTTLE_MS) {
  const lastSentBySession = new Map<string, number>()

  function evaluate(input: NotifyGateInput): { allow: true } | { allow: false; reason: string } {
    const now = input.nowMs ?? Date.now()
    if (input.forceTest) return { allow: true }
    if (!input.prefs.enabled) return { allow: false, reason: 'disabled' }
    if (input.isSubagent) return { allow: false, reason: 'subagent_muted' }

    const tierEnabled =
      input.kind === 'p0'
        ? input.prefs.p0
        : input.kind === 'turn_done'
          ? input.prefs.turnDone
          : input.kind === 'bg_task'
            ? input.prefs.bgTask
            : input.prefs.digest
    if (!tierEnabled) return { allow: false, reason: 'tier_disabled' }

    // Do not disturb when the user is actively looking at this session.
    if (input.viewingSameSession) return { allow: false, reason: 'focused_same_session' }

    if (input.kind === 'turn_done') {
      const minMs = Math.max(0, input.prefs.minTurnSecs) * 1000
      const elapsed = typeof input.turnElapsedMs === 'number' && Number.isFinite(input.turnElapsedMs) ? input.turnElapsedMs : 0
      if (minMs > 0 && elapsed < minMs) return { allow: false, reason: 'turn_too_short' }
    }

    const windowMs = input.throttleMs ?? throttleMs
    // P0 alerts bypass non-P0 throttle? Still throttle rapid duplicate P0 bursts within 4s.
    const effectiveWindow = input.kind === 'p0' ? Math.min(windowMs, 4000) : windowMs
    const prev = lastSentBySession.get(`${input.sessionId}:${input.kind}`) ?? 0
    if (prev > 0 && now - prev < effectiveWindow) {
      return { allow: false, reason: 'throttled' }
    }
    lastSentBySession.set(`${input.sessionId}:${input.kind}`, now)
    return { allow: true }
  }

  function reset() {
    lastSentBySession.clear()
  }

  return { evaluate, reset }
}

export interface DispatchNotificationPayload {
  id: string
  severity: 'info' | 'warning' | 'error'
  title: string
  message: string
  sessionId?: string | null
  kind?: NotificationEventKind
  ttlMs?: number
}

export interface NotificationDispatcher {
  send: (payload: DispatchNotificationPayload) => Promise<{ ok: boolean; mode: 'os+toast' | 'toast' | 'noop' }>
}

/**
 * Dispatches notifications through `se.feedback.notification.upsert` with
 * backward-compatible `osNotify: true` + click-target metadata:
 * - On an upgraded host supporting OS notification bridging, the extended payload
 *   is accepted directly (`mode: 'os+toast'`).
 * - On the current strict v1 host (`deny_unknown_fields`), the first rejection
 *   automatically caches `osNotifySupported = false` and immediately falls back
 *   to the strict v1 payload (`mode: 'toast'`) with the `open-board` action button.
 */
export function createNotificationDispatcher(
  se?: Pick<SeHostBridge, 'feedback'> | null
): NotificationDispatcher {
  let osNotifySupported: boolean | null = null

  const send = async (
    payload: DispatchNotificationPayload
  ): Promise<{ ok: boolean; mode: 'os+toast' | 'toast' | 'noop' }> => {
    const upsert = se?.feedback?.notification?.upsert || se?.feedback?.notify
    if (!upsert) return { ok: false, mode: 'noop' }

    const base: Record<string, unknown> = {
      id: payload.id.slice(0, 64),
      severity: payload.severity,
      title: payload.title.slice(0, 80),
      message: payload.message.slice(0, 220),
      ttlMs: payload.ttlMs ?? 8000,
      actions: [
        {
          label: '打开总控',
          commandId: 'open-board',
          ...(payload.sessionId ? { args: { sessionId: payload.sessionId } } : {})
        }
      ]
    }

    if (osNotifySupported !== false) {
      try {
        await upsert({
          ...base,
          osNotify: true,
          target: {
            viewId: 'qin-board',
            ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
            ...(payload.kind ? { eventKind: payload.kind } : {})
          }
        })
        osNotifySupported = true
        return { ok: true, mode: 'os+toast' }
      } catch (err: any) {
        const code = typeof err?.code === 'string' ? err.code : ''
        const msg = typeof err?.message === 'string' ? err.message.toLowerCase() : ''
        // Strict v1 host rejects unknown fields (`osNotify` / `target`): downgrade cleanly.
        if (
          code === 'PLUGIN_INVALID_REQUEST' ||
          msg.includes('unknown field') ||
          msg.includes('invalid')
        ) {
          osNotifySupported = false
        } else {
          console.warn('qin-board: host notification delivery failed', err)
          return { ok: false, mode: 'noop' }
        }
      }
    }

    try {
      await upsert(base)
      return { ok: true, mode: 'toast' }
    } catch (err) {
      console.warn('qin-board: fallback toast notification failed', err)
      return { ok: false, mode: 'noop' }
    }
  }

  return { send }
}
