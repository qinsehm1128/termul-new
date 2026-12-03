import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  createNotificationDispatcher,
  createNotificationGate,
  DEFAULT_NOTIFICATION_PREFS,
  normalizeNotificationPrefs
} from '../notifications'
import {
  CELEBRATE_WINDOW_MS,
  DEFAULT_PET_PREFS,
  isPetViewMode,
  normalizePetPrefs,
  PET_STATES,
  PET_STYLES,
  petGifUrl,
  resolveCommanderPetState
} from '../pet'

describe('Hub Commander system notifications', () => {
  it('normalizes notification prefs with safe defaults and clamps minTurnSecs', () => {
    expect(normalizeNotificationPrefs(null)).toEqual(DEFAULT_NOTIFICATION_PREFS)
    expect(DEFAULT_NOTIFICATION_PREFS).toMatchObject({
      enabled: false,
      p0: true,
      turnDone: true,
      bgTask: false,
      digest: false,
      minTurnSecs: 10
    })
    expect(normalizeNotificationPrefs({ enabled: true, minTurnSecs: 999, bgTask: true })).toMatchObject({
      enabled: true,
      minTurnSecs: 300,
      bgTask: true
    })
  })

  it('gates notifications by enabled, subagent mute, tier, focus, turn duration and throttle', () => {
    const gate = createNotificationGate(8000)
    const on = { ...DEFAULT_NOTIFICATION_PREFS, enabled: true }

    // Disabled by default
    expect(
      gate.evaluate({
        prefs: DEFAULT_NOTIFICATION_PREFS,
        kind: 'p0',
        sessionId: 'cmd',
        viewingSameSession: false,
        nowMs: 1000
      })
    ).toEqual({ allow: false, reason: 'disabled' })

    // Subagent noise always muted
    expect(
      gate.evaluate({
        prefs: on,
        kind: 'turn_done',
        sessionId: 'sub-1',
        isSubagent: true,
        viewingSameSession: false,
        turnElapsedMs: 60_000,
        nowMs: 1000
      })
    ).toEqual({ allow: false, reason: 'subagent_muted' })

    // Opt-in tiers stay muted by default
    expect(
      gate.evaluate({
        prefs: on,
        kind: 'digest',
        sessionId: 'cmd',
        viewingSameSession: false,
        nowMs: 1000
      })
    ).toEqual({ allow: false, reason: 'tier_disabled' })

    // Focused same session suppressed
    expect(
      gate.evaluate({
        prefs: on,
        kind: 'p0',
        sessionId: 'cmd',
        viewingSameSession: true,
        nowMs: 1000
      })
    ).toEqual({ allow: false, reason: 'focused_same_session' })

    // Short commander turn suppressed (< 10s)
    expect(
      gate.evaluate({
        prefs: on,
        kind: 'turn_done',
        sessionId: 'cmd',
        viewingSameSession: false,
        turnElapsedMs: 4000,
        nowMs: 1000
      })
    ).toEqual({ allow: false, reason: 'turn_too_short' })

    // Long commander turn allowed, then throttled for 8s
    expect(
      gate.evaluate({
        prefs: on,
        kind: 'turn_done',
        sessionId: 'cmd',
        viewingSameSession: false,
        turnElapsedMs: 15_000,
        nowMs: 10_000
      })
    ).toEqual({ allow: true })
    expect(
      gate.evaluate({
        prefs: on,
        kind: 'turn_done',
        sessionId: 'cmd',
        viewingSameSession: false,
        turnElapsedMs: 15_000,
        nowMs: 15_000
      })
    ).toEqual({ allow: false, reason: 'throttled' })
    expect(
      gate.evaluate({
        prefs: on,
        kind: 'turn_done',
        sessionId: 'cmd',
        viewingSameSession: false,
        turnElapsedMs: 15_000,
        nowMs: 19_000
      })
    ).toEqual({ allow: true })

    // Explicit test bypasses disabled/focus/throttle
    expect(
      gate.evaluate({
        prefs: DEFAULT_NOTIFICATION_PREFS,
        kind: 'p0',
        sessionId: 'cmd',
        viewingSameSession: true,
        forceTest: true,
        nowMs: 19_100
      })
    ).toEqual({ allow: true })
  })

  it('sends osNotify payload on upgraded host and gracefully downgrades on strict v1 host', async () => {
    const upgradedUpsert = vi.fn(async () => ({ accepted: true }))
    const upgraded = createNotificationDispatcher({
      feedback: { notification: { upsert: upgradedUpsert } }
    })
    const res1 = await upgraded.send({
      id: 'qb-p0-1',
      severity: 'warning',
      title: '等待拍板',
      message: '请求授权',
      sessionId: 'ses-cmd',
      kind: 'p0'
    })
    expect(res1).toEqual({ ok: true, mode: 'os+toast' })
    expect(upgradedUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        osNotify: true,
        target: { viewId: 'qin-board', sessionId: 'ses-cmd', eventKind: 'p0' }
      })
    )

    // Strict v1 host rejects unknown fields on first call -> downgrades and caches v1 mode
    const strictUpsert = vi.fn(async (params: Record<string, unknown>) => {
      if ('osNotify' in params || 'target' in params) {
        throw Object.assign(new Error('unknown field `osNotify`'), { code: 'PLUGIN_INVALID_REQUEST' })
      }
      return { accepted: true }
    })
    const strict = createNotificationDispatcher({
      feedback: { notification: { upsert: strictUpsert } }
    })
    const res2 = await strict.send({
      id: 'qb-p0-2',
      severity: 'warning',
      title: '等待拍板',
      message: '请求授权',
      sessionId: 'ses-cmd',
      kind: 'p0'
    })
    expect(res2).toEqual({ ok: true, mode: 'toast' })
    expect(strictUpsert).toHaveBeenCalledTimes(2)

    // Subsequent call goes directly to v1 payload without retrying rejected fields
    const res3 = await strict.send({
      id: 'qb-turn-3',
      severity: 'info',
      title: '完成',
      message: '已结束',
      sessionId: 'ses-cmd',
      kind: 'turn_done'
    })
    expect(res3).toEqual({ ok: true, mode: 'toast' })
    expect(strictUpsert).toHaveBeenCalledTimes(3)
  })
})

describe('Hub Commander desktop pet state machine & bundled GIF assets', () => {
  it('normalizes pet prefs and detects standalone ?view=pet / #view=pet entry mode', () => {
    expect(normalizePetPrefs(null)).toEqual(DEFAULT_PET_PREFS)
    expect(normalizePetPrefs({ enabled: true, style: 'cyber-fox', showBubble: false })).toEqual({
      enabled: true,
      style: 'cyber-fox',
      showBubble: false
    })
    expect(normalizePetPrefs({ style: 'unknown-style' }).style).toBe('pixel-cat')
    expect(petGifUrl('mini-mecha', 'alert')).toBe('./pets/mini-mecha/alert.gif')
    expect(isPetViewMode({ search: '?view=pet', hash: '' })).toBe(true)
    expect(isPetViewMode({ search: '', hash: '#sessionId=s1&view=pet' })).toBe(true)
    expect(isPetViewMode({ search: '', hash: '#sessionId=s1' })).toBe(false)
  })

  it('resolves all 5 commander pet states in strict priority order', () => {
    const baseCmd = {
      session_id: 'ses-cmd',
      kind: 'root',
      role: 'hub-commander',
      is_commander: true,
      state: 'idle',
      live: true
    }

    // 1. alert wins over everything
    expect(
      resolveCommanderPetState({
        commander: { ...baseCmd, state: 'streaming' },
        pendingPermissions: 1,
        pendingAsks: 0,
        activeBgTasks: 2,
        liveBusy: true,
        alertSummary: '请审批部署',
        nowMs: 1000
      })
    ).toEqual({ state: 'alert', bubble: '请审批部署', urgent: true })

    // 2. busy when background tasks active
    expect(
      resolveCommanderPetState({
        commander: baseCmd,
        pendingPermissions: 0,
        pendingAsks: 0,
        activeBgTasks: 2,
        liveBusy: true,
        nowMs: 1000
      })
    ).toMatchObject({ state: 'busy', urgent: false })

    // 3. thinking when streaming/liveBusy
    expect(
      resolveCommanderPetState({
        commander: { ...baseCmd, state: 'streaming', current_task: '整理方案' },
        pendingPermissions: 0,
        pendingAsks: 0,
        activeBgTasks: 0,
        liveBusy: true,
        nowMs: 1000
      })
    ).toEqual({ state: 'thinking', bubble: '整理方案', urgent: false })

    // 4. celebrate within window, then returns to idle
    expect(
      resolveCommanderPetState({
        commander: baseCmd,
        pendingPermissions: 0,
        pendingAsks: 0,
        activeBgTasks: 0,
        lastCompletedAtMs: 1000,
        celebrateSummary: '全部完成',
        nowMs: 5000
      })
    ).toEqual({ state: 'celebrate', bubble: '全部完成', urgent: false })

    expect(
      resolveCommanderPetState({
        commander: baseCmd,
        pendingPermissions: 0,
        pendingAsks: 0,
        activeBgTasks: 0,
        lastCompletedAtMs: 1000,
        nowMs: 1000 + CELEBRATE_WINDOW_MS + 1
      })
    ).toEqual({ state: 'idle', bubble: null, urgent: false })
  })

  it('ships valid transparent GIF89a assets for all 5 styles × 5 states', () => {
    const publicPetsDir = path.resolve(__dirname, '../../../public/pets')
    expect(PET_STYLES).toHaveLength(5)
    expect(PET_STATES).toHaveLength(5)
    for (const style of PET_STYLES) {
      for (const state of PET_STATES) {
        const file = path.join(publicPetsDir, style.id, `${state.id}.gif`)
        expect(existsSync(file), `missing ${style.id}/${state.id}.gif`).toBe(true)
        const stat = statSync(file)
        expect(stat.size).toBeGreaterThan(2000)
        expect(stat.size).toBeLessThan(80 * 1024)
        const header = readFileSync(file).subarray(0, 6).toString('ascii')
        expect(header).toBe('GIF89a')
      }
    }
  })
})
