import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CommanderPetWidget } from '../../components/CommanderPetWidget'
import { VectorPetSprite } from '../../components/VectorPetSprite'
import { createApi } from '../api'
import { buildModel } from '../board-model'
import {
  createCommanderMonitor,
  IDLE_SELF_HEAL_GRACE_MS,
  PROACTIVE_P0_STALE_MS
} from '../commander-monitor'
import {
  createNotificationDispatcher,
  createNotificationGate,
  DEFAULT_NOTIFICATION_PREFS,
  normalizeNotificationPrefs
} from '../notifications'
import {
  arePetHitRectsEqual,
  buildPetNativeMenuItems,
  CELEBRATE_WINDOW_MS,
  clampDockedPetPosition,
  computePetGazeTarget,
  computePetMenuPosition,
  createPetDragController,
  createPetHitRectReporter,
  DEFAULT_PET_PREFS,
  dispatchPetMenuAction,
  exceededPetDragThreshold,
  isPetGazeConverged,
  isPetViewMode,
  isVectorPetStyle,
  normalizePetHitRects,
  normalizePetPrefs,
  PET_DRAG_THRESHOLD_PX,
  PET_FLOATING_ANCHOR,
  PET_FLOATING_BUBBLE_BOUNDS,
  PET_FLOATING_COMPACT_BOUNDS,
  PET_FLOATING_LEGACY_BOUNDS,
  PET_FLOATING_MENU_FALLBACK_BOUNDS,
  PET_GAZE_MAX_TILT_X_DEG,
  PET_GAZE_MAX_TILT_Y_DEG,
  PET_STATES,
  PET_STYLES,
  petGifState,
  petGifUrl,
  petStateMeta,
  resolveCommanderPetState,
  resolveFloatingPetBounds,
  shouldShowDockedPetFallback,
  stepPetGaze,
  ZERO_PET_GAZE,
  type VectorPetStyleId
} from '../pet'
import type { Transport } from '../transport'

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
  it('normalizes pet prefs (including gazeTracking default) and detects standalone ?view=pet / #view=pet entry mode', () => {
    expect(normalizePetPrefs(null)).toEqual(DEFAULT_PET_PREFS)
    expect(DEFAULT_PET_PREFS.gazeTracking).toBe(true)
    // Legacy stored prefs missing gazeTracking default cleanly to true
    expect(normalizePetPrefs({ enabled: true, style: 'cyber-fox', showBubble: false })).toEqual({
      enabled: true,
      style: 'cyber-fox',
      showBubble: false,
      gazeTracking: true
    })
    // Explicit gazeTracking: false and new vector style IDs are preserved
    expect(
      normalizePetPrefs({ enabled: true, style: 'kungfu-panda', showBubble: true, gazeTracking: false })
    ).toEqual({
      enabled: true,
      style: 'kungfu-panda',
      showBubble: true,
      gazeTracking: false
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

    // 2. busy when Hub Commander itself is actively executing alongside background tasks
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

    // 2b. idle Hub Commander with active background subagents/tasks stays calm `idle` (hover-only hint bubble, NOT busy)
    expect(
      resolveCommanderPetState({
        commander: baseCmd,
        pendingPermissions: 0,
        pendingAsks: 0,
        activeBgTasks: 0,
        activeSubagents: 3,
        liveBusy: false,
        nowMs: 1000
      })
    ).toEqual({ state: 'idle', bubble: '后台运行中 · 3 个子代理', urgent: false })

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

  it('ships all 10 styles (5 transparent GIF89a + 5 animated vector SVG characters) across all 5 states', () => {
    const publicPetsDir = path.resolve(__dirname, '../../../public/pets')
    expect(PET_STYLES).toHaveLength(10)
    expect(PET_STATES).toHaveLength(5)

    const gifStyles = PET_STYLES.filter((s) => s.renderMode === 'gif')
    const vectorStyles = PET_STYLES.filter((s) => s.renderMode === 'vector')
    expect(gifStyles.map((s) => s.id)).toEqual([
      'pixel-cat',
      'mini-mecha',
      'shiba-butler',
      'neon-orb',
      'cyber-fox'
    ])
    expect(vectorStyles.map((s) => s.id)).toEqual([
      'kungfu-panda',
      'astro-bunny',
      'baby-dragon',
      'pixel-penguin',
      'phantom-spirit'
    ])

    for (const style of gifStyles) {
      expect(isVectorPetStyle(style.id)).toBe(false)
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

    for (const style of vectorStyles) {
      expect(isVectorPetStyle(style.id)).toBe(true)
      expect(style.name.length).toBeGreaterThan(0)
      expect(style.englishName.length).toBeGreaterThan(0)
      expect(style.tagline.length).toBeGreaterThan(0)

      for (const state of [...PET_STATES.map((s) => s.id), 'unknown' as const]) {
        const html = renderToStaticMarkup(
          React.createElement(VectorPetSprite, {
            style: style.id as VectorPetStyleId,
            state,
            pupilX: 0.75,
            pupilY: -0.5
          })
        )
        expect(html).toContain(`data-vector-pet="${style.id}"`)
        expect(html).toContain(`data-pet-state="${state}"`)
        expect(html).toContain('viewBox="0 0 96 96"')
        expect(html).toContain('data-pupil-x="0.750"')
        expect(html).toContain('data-pupil-y="-0.500"')
        expect(html).toContain('data-pet-pupil="left"')
        expect(html).toContain('data-pet-pupil="right"')
        if (style.id === 'pixel-penguin') {
          expect(html).toContain('shape-rendering="crispEdges"')
        }
        if (state === 'unknown') {
          expect(html).toContain('opacity-65')
        }
      }
    }
  })

  it('computes deadzone, direction, clamping, smooth stepping, and convergence for mouse gaze math', () => {
    // Inside deadzone or non-finite -> zero pose
    expect(computePetGazeTarget({ dx: 0, dy: 0 })).toEqual(ZERO_PET_GAZE)
    expect(computePetGazeTarget({ dx: 4, dy: -5 })).toEqual(ZERO_PET_GAZE)
    expect(computePetGazeTarget({ dx: Number.NaN, dy: 20 })).toEqual(ZERO_PET_GAZE)

    // Cursor to bottom-right -> positive pupilX/pupilY, positive yaw tiltY, negative pitch tiltX
    const rightDown = computePetGazeTarget({ dx: 240, dy: 180, maxRadius: 380 })
    expect(rightDown.pupilX).toBeGreaterThan(0)
    expect(rightDown.pupilY).toBeGreaterThan(0)
    expect(rightDown.pupilX).toBeLessThanOrEqual(1)
    expect(rightDown.pupilY).toBeLessThanOrEqual(1)
    expect(rightDown.tiltY).toBeGreaterThan(0)
    expect(rightDown.tiltX).toBeLessThan(0)
    expect(rightDown.shiftX).toBeGreaterThan(0)
    expect(rightDown.shiftY).toBeGreaterThan(0)

    // Cursor far to top-left -> strictly clamped within [-1, 1] and ±tilt bounds
    const farLeftUp = computePetGazeTarget({ dx: -5000, dy: -3000, maxRadius: 380 })
    expect(farLeftUp.pupilX).toBeLessThan(0)
    expect(farLeftUp.pupilY).toBeLessThan(0)
    expect(Math.abs(farLeftUp.pupilX)).toBeLessThanOrEqual(1)
    expect(Math.abs(farLeftUp.pupilY)).toBeLessThanOrEqual(1)
    expect(Math.hypot(farLeftUp.pupilX, farLeftUp.pupilY)).toBeCloseTo(1, 5)
    expect(Math.abs(farLeftUp.tiltY)).toBeLessThanOrEqual(PET_GAZE_MAX_TILT_Y_DEG)
    expect(Math.abs(farLeftUp.tiltX)).toBeLessThanOrEqual(PET_GAZE_MAX_TILT_X_DEG)
    expect(farLeftUp.tiltY).toBeLessThan(0)
    expect(farLeftUp.tiltX).toBeGreaterThan(0)

    // Smooth interpolation converges monotonically to exact target in bounded steps
    let pose = { ...ZERO_PET_GAZE }
    expect(isPetGazeConverged(pose, rightDown)).toBe(false)
    let steps = 0
    while (!isPetGazeConverged(pose, rightDown) && steps < 60) {
      pose = stepPetGaze(pose, rightDown, 0.25)
      steps += 1
    }
    expect(steps).toBeGreaterThan(1)
    expect(steps).toBeLessThan(40)
    expect(isPetGazeConverged(pose, rightDown)).toBe(true)
    expect(pose).toEqual(rightDown)
  })

  it('enables transparent ?view=pet canvas CSS, docked fallback on floating failure, and renders floating widget states', () => {
    const cssPath = path.resolve(__dirname, '../../index.css')
    const css = readFileSync(cssPath, 'utf8')
    expect(css).toContain(':root[data-qb-view="pet"]')
    expect(css).toContain('background: transparent !important')

    // Docked fallback activates when floating API is missing OR openFloating failed
    expect(
      shouldShowDockedPetFallback({
        enabled: true,
        page: 'board',
        compact: false,
        embedded: false,
        hasFloatingApi: false,
        floatingState: 'idle'
      })
    ).toBe(true)
    expect(
      shouldShowDockedPetFallback({
        enabled: true,
        page: 'board',
        compact: false,
        embedded: false,
        hasFloatingApi: true,
        floatingState: 'open'
      })
    ).toBe(false)
    expect(
      shouldShowDockedPetFallback({
        enabled: true,
        page: 'board',
        compact: false,
        embedded: false,
        hasFloatingApi: true,
        floatingState: 'failed'
      })
    ).toBe(true)
    expect(
      shouldShowDockedPetFallback({
        enabled: false,
        page: 'board',
        compact: false,
        embedded: false,
        hasFloatingApi: true,
        floatingState: 'failed'
      })
    ).toBe(false)

    // Unknown state maps cleanly to idle GIF with explicit disconnected label
    expect(petGifState('unknown')).toBe('idle')
    expect(petStateMeta('unknown').label).toBe('连接未知')

    // Static markup in floating mode (240x220 viewport) renders GIF + P0 / unknown bubbles cleanly
    const alertHtml = renderToStaticMarkup(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'mini-mecha',
        state: 'alert',
        bubble: '请求授权：bash',
        urgent: true,
        showBubble: true
      })
    )
    expect(alertHtml).toContain('./pets/mini-mecha/alert.gif')
    expect(alertHtml).toContain('请求授权：bash')
    expect(alertHtml).toContain('data-pet-mode="floating"')
    expect(alertHtml).toContain('data-pet-state="alert"')

    const unknownHtml = renderToStaticMarkup(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'mini-mecha',
        state: 'unknown',
        bubble: '主控状态未知（连接已断开）',
        urgent: false,
        showBubble: true
      })
    )
    expect(unknownHtml).toContain('./pets/mini-mecha/idle.gif')
    expect(unknownHtml).toContain('主控状态未知（连接已断开）')
    expect(unknownHtml).toContain('data-pet-state="unknown"')
  })
})

describe('Hub Commander passive monitor (floating & non-chat tracking, isolation, disconnect/reconnect)', () => {
  const cmdSession = (overrides: Record<string, unknown> = {}) => ({
    session_id: 'ses-cmd-hub',
    kind: 'root',
    role: 'hub-commander',
    is_commander: true,
    working_dir: '/Users/qs/.qin-code/hub',
    title: 'Hub Commander',
    state: 'idle',
    live: true,
    ...overrides
  })

  const otherSession = (overrides: Record<string, unknown> = {}) => ({
    session_id: 'ses-other-project',
    kind: 'root',
    role: 'agent',
    is_commander: false,
    working_dir: '/Users/qs/project/me/termul',
    title: 'Other Project',
    state: 'streaming',
    live: true,
    ...overrides
  })

  it('tracks idle, short thinking turn, dispatching (bg + subagents), P0 alert, and celebrate without opening chat', () => {
    const monitor = createCommanderMonitor()

    // Before connection opens -> unknown
    expect(resolveCommanderPetState(monitor.snapshot(1000)).state).toBe('unknown')

    monitor.onConnectionChange(true)
    const initialModel = buildModel([cmdSession(), otherSession()], { filter: 'all' })
    const base = monitor.applyBoardCard(initialModel.commander, 1000)
    expect(base.signals).toEqual([])
    expect(resolveCommanderPetState(monitor.snapshot(1000)).state).toBe('idle')

    // Short 200ms turn captured by passive live stream (would be missed by 10s snapshot polling)
    monitor.applySessionFrame('ses-cmd-hub', { ev: 'text_delta', text: '正在分析…' }, 2000)
    expect(resolveCommanderPetState(monitor.snapshot(2050)).state).toBe('thinking')

    const done = monitor.applySessionFrame('ses-cmd-hub', { ev: 'turn_done' }, 2200)
    expect(done.signals).toHaveLength(1)
    expect(done.signals[0]).toMatchObject({ kind: 'turn_done', sessionId: 'ses-cmd-hub', turnElapsedMs: 200 })
    expect(resolveCommanderPetState(monitor.snapshot(2500)).state).toBe('celebrate')

    // Subsequent board poll within dedup window must NOT double-emit turn_done
    const pollAfterDone = monitor.applyBoardCard(initialModel.commander, 3000)
    expect(pollAfterDone.signals).toEqual([])

    // After celebrate window expires -> back to idle
    expect(resolveCommanderPetState(monitor.snapshot(2200 + CELEBRATE_WINDOW_MS + 10)).state).toBe('idle')

    // Background task running while commander itself is idle -> stays calm `idle` with hover-only hint (NOT typing `busy`)
    monitor.applySessionFrame(
      'ses-cmd-hub',
      { ev: 'background_progress', task_id: 'bg-1', label: '巡检', done: false },
      20_000
    )
    expect(resolveCommanderPetState(monitor.snapshot(20_100))).toEqual({
      state: 'idle',
      bubble: '后台运行中 · 1 个后台任务',
      urgent: false
    })

    // P0 permission request overrides idle -> alert
    const perm = monitor.applySessionFrame(
      'ses-cmd-hub',
      { ev: 'permission_request', request_id: 'req-1', tool_name: 'bash' },
      20_200
    )
    expect(perm.signals).toHaveLength(1)
    expect(perm.signals[0]).toMatchObject({ kind: 'p0', sessionId: 'ses-cmd-hub' })
    expect(resolveCommanderPetState(monitor.snapshot(20_250))).toMatchObject({
      state: 'alert',
      urgent: true,
      bubble: '请求授权：bash'
    })

    // Duplicate permission_request with same id does NOT duplicate notification
    const dupPerm = monitor.applySessionFrame(
      'ses-cmd-hub',
      { ev: 'permission_request', request_id: 'req-1', tool_name: 'bash' },
      20_300
    )
    expect(dupPerm.signals).toEqual([])

    // Resolving permission returns to calm idle (with hover bg hint) while commander is idle
    monitor.applySessionFrame('ses-cmd-hub', { ev: 'permission_resolved', request_id: 'req-1' }, 20_400)
    expect(resolveCommanderPetState(monitor.snapshot(20_450))).toEqual({
      state: 'idle',
      bubble: '后台运行中 · 1 个后台任务',
      urgent: false
    })

    // Completing bg task clears hover hint cleanly
    monitor.applySessionFrame(
      'ses-cmd-hub',
      { ev: 'background_progress', task_id: 'bg-1', label: '巡检', done: true },
      20_500
    )
    expect(resolveCommanderPetState(monitor.snapshot(20_550))).toEqual({
      state: 'idle',
      bubble: null,
      urgent: false
    })

    // Active subagent dispatched by Hub Commander while commander root is idle -> stays calm `idle` with hover hint!
    const dispatchedModel = buildModel(
      [
        cmdSession({ state: 'idle' }),
        {
          session_id: 'ses-cmd-sub-1',
          kind: 'teammate',
          parent_session_id: 'ses-cmd-hub',
          role: 'explorer',
          state: 'streaming',
          live: true
        }
      ],
      { filter: 'all' }
    )
    monitor.applyBoardCard(dispatchedModel.commander, 21_000)
    expect(resolveCommanderPetState(monitor.snapshot(21_050))).toEqual({
      state: 'idle',
      bubble: '后台运行中 · 1 个子代理',
      urgent: false
    })

    // Only while Hub Commander ITSELF is streaming alongside active subagents does it animate `busy`
    monitor.applySessionFrame('ses-cmd-hub', { ev: 'text_delta', text: '汇总中' }, 21_200)
    expect(resolveCommanderPetState(monitor.snapshot(21_250))).toMatchObject({
      state: 'busy',
      bubble: '总控派发中 · 1 个子代理运行中'
    })
    // Once commander finishes turn -> celebrate -> calm `idle` even though subagent is still running
    monitor.applySessionFrame('ses-cmd-hub', { ev: 'turn_done' }, 21_400)
    expect(resolveCommanderPetState(monitor.snapshot(21_500)).state).toBe('celebrate')
    expect(resolveCommanderPetState(monitor.snapshot(21_400 + CELEBRATE_WINDOW_MS + 100))).toEqual({
      state: 'idle',
      bubble: '后台运行中 · 1 个子代理',
      urgent: false
    })
  })

  it('strictly ignores non-commander sessions and subagent frames', () => {
    const monitor = createCommanderMonitor()
    monitor.onConnectionChange(true)

    // Board with ONLY non-commander active session -> commander stays null/idle
    const nonCmdModel = buildModel([otherSession({ state: 'streaming' })], { filter: 'all' })
    expect(nonCmdModel.commander).toBeNull()
    monitor.applyBoardCard(nonCmdModel.commander, 1000)
    expect(resolveCommanderPetState(monitor.snapshot(1000)).state).toBe('idle')

    // Even if someone passes a non-commander session directly to resolveCommanderPetState, it is ignored
    expect(
      resolveCommanderPetState({
        commander: otherSession({ state: 'waiting_permission' }),
        pendingPermissions: 0,
        pendingAsks: 0,
        activeBgTasks: 0,
        nowMs: 1000
      }).state
    ).toBe('idle')

    // Bind real commander, then inject frames from another session & a subagent
    const withCmd = buildModel([cmdSession({ state: 'idle' }), otherSession()], { filter: 'all' })
    monitor.applyBoardCard(withCmd.commander, 2000)
    const r1 = monitor.applySessionFrame('ses-other-project', { ev: 'permission_request', request_id: 'x', tool_name: 'rm' }, 2100)
    const r2 = monitor.applySessionFrame('ses-cmd-sub-1', { ev: 'text_delta', text: 'subagent work' }, 2200)
    const r3 = monitor.applySessionFrame('ses-other-project', { ev: 'turn_done' }, 2300)
    expect(r1.changed).toBe(false)
    expect(r1.signals).toEqual([])
    expect(r2.changed).toBe(false)
    expect(r3.signals).toEqual([])
    expect(resolveCommanderPetState(monitor.snapshot(2400)).state).toBe('idle')
  })

  it('shows unknown on disconnect and re-baselines on reconnect without false completion or duplicate P0', () => {
    const monitor = createCommanderMonitor()
    monitor.onConnectionChange(true)

    const streamingModel = buildModel([cmdSession({ state: 'streaming', proactive_unread_p0: 0 })], { filter: 'all' })
    monitor.applyBoardCard(streamingModel.commander, 1000)
    monitor.applySessionFrame('ses-cmd-hub', { ev: 'text_delta', text: 'working' }, 1100)
    expect(resolveCommanderPetState(monitor.snapshot(1200)).state).toBe('thinking')

    // Transport drops mid-turn -> immediately shows unknown, emits ZERO completion signals
    monitor.onConnectionChange(false, '主控连接中断，正在重连…')
    expect(resolveCommanderPetState(monitor.snapshot(2000))).toEqual({
      state: 'unknown',
      bubble: '主控连接中断，正在重连…',
      urgent: false
    })

    // Transport reconnects and commander has already finished while offline ->
    // first snapshot must re-baseline cleanly to idle WITHOUT false celebrate or turn_done notification!
    monitor.onConnectionChange(true)
    const idleModel = buildModel([cmdSession({ state: 'idle', proactive_unread_p0: 1 })], { filter: 'all' })
    const resync = monitor.applyBoardCard(idleModel.commander, 5000)
    expect(resync.signals).toEqual([])
    // Proactive unread P0 still reflects visually as alert, and repeat polls with same count do NOT notify
    expect(resolveCommanderPetState(monitor.snapshot(5100))).toMatchObject({
      state: 'alert',
      urgent: true
    })
    const samePoll = monitor.applyBoardCard(idleModel.commander, 9000)
    expect(samePoll.signals).toEqual([])

    // Interrupted turn clears busy cleanly without false celebrate
    const clearedModel = buildModel([cmdSession({ state: 'idle', proactive_unread_p0: 0 })], { filter: 'all' })
    monitor.applyBoardCard(clearedModel.commander, 10_000)
    monitor.applySessionFrame('ses-cmd-hub', { ev: 'text_delta', text: 'start' }, 11_000)
    expect(resolveCommanderPetState(monitor.snapshot(11_100)).state).toBe('thinking')
    const interrupted = monitor.applySessionFrame('ses-cmd-hub', { ev: 'interrupted' }, 11_200)
    expect(interrupted.signals).toEqual([])
    expect(resolveCommanderPetState(monitor.snapshot(11_300)).state).toBe('idle')
  })

  it('acknowledges proactive P0 watermark on dismiss/activate/chat view, prevents turn_done resurrection, re-alerts on increment, and auto-decays after 10 minutes', () => {
    const monitor = createCommanderMonitor()
    monitor.onConnectionChange(true)

    // Initial board snapshot has 4 unread proactive P0 notices -> alert + urgent exclamation
    const fourP0 = buildModel([cmdSession({ state: 'idle', proactive_unread_p0: 4 })], { filter: 'all' })
    monitor.applyBoardCard(fourP0.commander, 1_000)
    expect(resolveCommanderPetState(monitor.snapshot(1_100))).toEqual({
      state: 'alert',
      bubble: '总控有 4 条 P0 紧急提醒',
      urgent: true
    })

    // User clicks `×` (or clicks pet / opens commander chat) -> acknowledges watermark 4
    const acked = monitor.acknowledgeProactiveP0({ nowMs: 2_000 })
    expect(acked.changed).toBe(true)
    expect(acked.ack).toEqual({ sessionId: 'ses-cmd-hub', watermark: 4, updatedAtMs: 2_000 })

    // Even though backend list_board still carries proactive_unread_p0=4, alert & exclamation are GONE!
    monitor.applyBoardCard(fourP0.commander, 5_000)
    expect(resolveCommanderPetState(monitor.snapshot(5_100))).toEqual({
      state: 'idle',
      bubble: null,
      urgent: false
    })

    // Subsequent ordinary turn_done (reopenBubble: true) shows celebrate and NEVER resurrects old 4 P0 alert
    monitor.applySessionFrame('ses-cmd-hub', { ev: 'text_delta', text: '普通回答' }, 6_000)
    const done = monitor.applySessionFrame('ses-cmd-hub', { ev: 'turn_done' }, 6_500)
    expect(done.signals).toHaveLength(1)
    expect(done.signals[0].reopenBubble).toBe(true)
    expect(resolveCommanderPetState(monitor.snapshot(6_600))).toEqual({
      state: 'celebrate',
      bubble: 'Hub Commander',
      urgent: false
    })
    // After celebrate expires -> clean idle, NOT alert
    expect(resolveCommanderPetState(monitor.snapshot(6_500 + CELEBRATE_WINDOW_MS + 100))).toEqual({
      state: 'idle',
      bubble: null,
      urgent: false
    })

    // Genuine NEW P0 arrives (4 -> 5) -> re-enters alert with delta count 1 and reopenBubble
    const fiveP0 = buildModel([cmdSession({ state: 'idle', proactive_unread_p0: 5 })], { filter: 'all' })
    const raised = monitor.applyBoardCard(fiveP0.commander, 30_000)
    expect(raised.signals).toHaveLength(1)
    expect(raised.signals[0]).toMatchObject({ kind: 'p0', reopenBubble: true })
    expect(resolveCommanderPetState(monitor.snapshot(30_100))).toEqual({
      state: 'alert',
      bubble: '总控有 1 条 P0 紧急提醒',
      urgent: true
    })

    // Still active at 9m59s, auto-decays to idle at >= 10m without new increment
    expect(monitor.nextExpiryDelayMs(30_000 + 60_000)).toBeGreaterThan(0)
    expect(resolveCommanderPetState(monitor.snapshot(30_000 + PROACTIVE_P0_STALE_MS - 1_000)).state).toBe('alert')
    expect(resolveCommanderPetState(monitor.snapshot(30_000 + PROACTIVE_P0_STALE_MS)).state).toBe('idle')
    expect(resolveCommanderPetState(monitor.snapshot(30_000 + PROACTIVE_P0_STALE_MS)).urgent).toBe(false)

    // Backend counter drops to 0 (daemon reset/cleared) -> watermark clamps down so next 1 triggers alert
    const zeroP0 = buildModel([cmdSession({ state: 'idle', proactive_unread_p0: 0 })], { filter: 'all' })
    monitor.applyBoardCard(zeroP0.commander, 700_000)
    const oneFreshP0 = buildModel([cmdSession({ state: 'idle', proactive_unread_p0: 1 })], { filter: 'all' })
    const afterReset = monitor.applyBoardCard(oneFreshP0.commander, 705_000)
    expect(afterReset.signals).toHaveLength(1)
    expect(resolveCommanderPetState(monitor.snapshot(705_100))).toMatchObject({
      state: 'alert',
      urgent: true
    })
  })
})

describe('desktop pet Chinese context menu & drag-to-move threshold', () => {
  it('positions context menu inside 240x220 floating viewport without clipping for main and style views', () => {
    const corners: Array<[number, number]> = [
      [0, 0],
      [235, 10],
      [10, 215],
      [230, 210],
      [120, 140]
    ]
    for (const menuHeight of [128, 184]) {
      for (const [x, y] of corners) {
        const pos = computePetMenuPosition({
          x,
          y,
          menuWidth: 152,
          menuHeight,
          viewportWidth: 240,
          viewportHeight: 220,
          padding: 6
        })
        expect(pos.left).toBeGreaterThanOrEqual(6)
        expect(pos.top).toBeGreaterThanOrEqual(6)
        expect(pos.left + 152).toBeLessThanOrEqual(240 - 6)
        expect(pos.top + menuHeight).toBeLessThanOrEqual(220 - 6)
      }
    }
  })

  it('renders compact Chinese context menu items for floating and docked modes', () => {
    const htmlShow = renderToStaticMarkup(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'mini-mecha',
        state: 'idle',
        showBubble: true,
        initialMenuOpen: true,
        onActivate: () => {},
        onChangeStyle: () => {},
        onToggleBubble: () => {},
        onClose: () => {}
      })
    )
    expect(htmlShow).toContain('role="menu"')
    expect(htmlShow).toContain('打开主总控')
    expect(htmlShow).toContain('切换形象')
    expect(htmlShow).toContain('隐藏气泡')
    expect(htmlShow).toContain('关闭桌宠')
    expect(htmlShow).not.toContain('Inspect')
    expect(htmlShow).not.toContain('Reload')

    const htmlHidden = renderToStaticMarkup(
      React.createElement(CommanderPetWidget, {
        mode: 'docked',
        style: 'pixel-cat',
        state: 'idle',
        showBubble: false,
        initialMenuOpen: true,
        onActivate: () => {},
        onChangeStyle: () => {},
        onToggleBubble: () => {},
        onClose: () => {}
      })
    )
    expect(htmlHidden).toContain('显示气泡')
    expect(htmlHidden).toContain('关闭桌宠')
  })

  it('never gets stuck in thinking on idle connection_phase, silent turns, or missed turn_done', () => {
    const makeCommander = (overrides: Record<string, unknown> = {}) =>
      ({
        session_id: 'session_hub_commander',
        title: 'Hub Commander',
        name: 'spry-bonehound',
        working_dir: '/Users/qs/.qin-code/hub',
        is_commander: true,
        state: 'idle',
        live: true,
        streaming: false,
        proactive_unread_p0: 0,
        ...overrides
      }) as any

    const monitor = createCommanderMonitor()
    monitor.onConnectionChange(true)
    const root = makeCommander()
    monitor.applyBoardCard({ root, subs: [] } as any, 1_000)

    // 1. Non-busy connection_phase (e.g. "connected" / "idle") must NOT flip liveBusy to true
    monitor.applySessionFrame(root.session_id, { ev: 'connection_phase', phase: 'connected' }, 1_100)
    expect(monitor.snapshot(1_100).liveBusy).toBe(false)
    expect(resolveCommanderPetState(monitor.snapshot(1_100)).state).toBe('idle')

    // 2. Active streaming phase sets liveBusy=true, and nothing_to_do / silent_turn clears it immediately
    monitor.applySessionFrame(root.session_id, { ev: 'connection_phase', phase: 'streaming' }, 1_200)
    expect(monitor.snapshot(1_200).liveBusy).toBe(true)
    expect(resolveCommanderPetState(monitor.snapshot(1_200)).state).toBe('thinking')

    monitor.applySessionFrame(root.session_id, { ev: 'nothing_to_do' }, 1_300)
    expect(monitor.snapshot(1_300).liveBusy).toBe(false)
    expect(resolveCommanderPetState(monitor.snapshot(1_300)).state).toBe('idle')

    // 3. Missed turn_done: board polling confirms idle after IDLE_SELF_HEAL_GRACE_MS -> self-heals to idle
    monitor.applySessionFrame(root.session_id, { ev: 'text_delta', text: 'working' }, 2_000)
    expect(monitor.snapshot(2_000).liveBusy).toBe(true)

    // Within grace period (2s later): still trusts live stream
    monitor.applyBoardCard({ root: makeCommander(), subs: [] } as any, 4_000)
    expect(monitor.snapshot(4_000).liveBusy).toBe(true)

    // Past IDLE_SELF_HEAL_GRACE_MS: self-heals back to idle cleanly!
    const afterGrace = 2_000 + IDLE_SELF_HEAL_GRACE_MS + 100
    monitor.applyBoardCard({ root: makeCommander(), subs: [] } as any, afterGrace)
    expect(monitor.snapshot(afterGrace).liveBusy).toBe(false)
    expect(resolveCommanderPetState(monitor.snapshot(afterGrace)).state).toBe('idle')
  })

  it('clears stale permission/ask/liveProactiveAlert on turn_done, silent_turn, interrupted, message_accepted, onAttachState(idle), idle board self-heal, and cross-window ack', () => {
    const makeCommander = (overrides: Record<string, unknown> = {}) =>
      ({
        session_id: 'session_hub_commander',
        title: 'Hub Commander',
        name: 'spry-bonehound',
        working_dir: '/Users/qs/.qin-code/hub',
        is_commander: true,
        state: 'idle',
        live: true,
        streaming: false,
        proactive_unread_p0: 0,
        ...overrides
      }) as any

    const monitor = createCommanderMonitor()
    monitor.onConnectionChange(true)
    const idleCard = { root: makeCommander(), subs: [] } as any
    monitor.applyBoardCard(idleCard, 1_000)

    // 1. Leaked permission_request + ask_request + liveProactiveAlert MUST clear on turn_done -> celebrate -> idle
    monitor.applySessionFrame('session_hub_commander', { ev: 'permission_request', request_id: 'p-1', tool_name: 'bash' }, 2_000)
    monitor.applySessionFrame('session_hub_commander', { ev: 'ask_request', request_id: 'a-1', questions: [{ question: '继续？' }] }, 2_050)
    monitor.applySessionFrame('session_hub_commander', { ev: 'notification', message: '[proactive-p0] 紧急告警' }, 2_100)
    expect(resolveCommanderPetState(monitor.snapshot(2_150)).state).toBe('alert')

    monitor.applySessionFrame('session_hub_commander', { ev: 'turn_done' }, 2_500)
    expect(monitor.snapshot(2_550).pendingPermissions).toBe(0)
    expect(monitor.snapshot(2_550).pendingAsks).toBe(0)
    expect(monitor.snapshot(2_550).proactiveUnreadP0).toBe(0)
    expect(resolveCommanderPetState(monitor.snapshot(2_550)).state).toBe('celebrate')
    expect(resolveCommanderPetState(monitor.snapshot(2_500 + CELEBRATE_WINDOW_MS + 100)).state).toBe('idle')

    // 2. Leaked alerts clear on message_accepted (user sends new message -> immediately thinking, never stuck in alert)
    const t2 = 30_000
    monitor.applySessionFrame('session_hub_commander', { ev: 'permission_request', request_id: 'p-2', tool_name: 'edit' }, t2)
    monitor.applySessionFrame('session_hub_commander', { ev: 'notification', message: '[proactive-p0] 旧提醒' }, t2 + 10)
    expect(resolveCommanderPetState(monitor.snapshot(t2 + 20)).state).toBe('alert')

    const accepted = monitor.applySessionFrame('session_hub_commander', { ev: 'message_accepted' }, t2 + 50)
    expect(accepted.changed).toBe(true)
    expect(resolveCommanderPetState(monitor.snapshot(t2 + 60)).state).toBe('thinking')

    // 3. Leaked alerts clear on silent_turn / nothing_to_do / interrupted / error
    for (const [idx, ev] of (['silent_turn', 'nothing_to_do', 'interrupted', 'error'] as const).entries()) {
      const ts = 50_000 + idx * 5_000
      monitor.applySessionFrame('session_hub_commander', { ev: 'ask_request', request_id: `a-${ev}`, questions: [{ question: 'q' }] }, ts)
      expect(resolveCommanderPetState(monitor.snapshot(ts + 10)).state).toBe('alert')
      const res = monitor.applySessionFrame('session_hub_commander', { ev }, ts + 100)
      expect(res.changed).toBe(true)
      expect(resolveCommanderPetState(monitor.snapshot(ts + 120)).state).toBe('idle')
    }

    // 4. Leaked alert clears immediately when onAttachState confirms idle
    monitor.applySessionFrame('session_hub_commander', { ev: 'permission_request', request_id: 'p-attach', tool_name: 'bash' }, 90_000)
    expect(resolveCommanderPetState(monitor.snapshot(90_050)).state).toBe('alert')
    expect(monitor.onAttachState('session_hub_commander', 'idle', 90_100)).toBe(true)
    expect(resolveCommanderPetState(monitor.snapshot(90_150)).state).toBe('idle')

    // 5. Missed permission_resolved self-heals when board persistently reports idle past IDLE_SELF_HEAL_GRACE_MS
    monitor.applySessionFrame('session_hub_commander', { ev: 'permission_request', request_id: 'p-leak', tool_name: 'bash' }, 100_000)
    // Within grace period: still respects live permission_request
    monitor.applyBoardCard(idleCard, 101_000)
    expect(resolveCommanderPetState(monitor.snapshot(101_050)).state).toBe('alert')
    // Past grace period while board stays idle: self-heals back to idle!
    const healAt = 100_000 + IDLE_SELF_HEAL_GRACE_MS + 100
    monitor.applyBoardCard(idleCard, healAt)
    expect(monitor.snapshot(healAt).pendingPermissions).toBe(0)
    expect(resolveCommanderPetState(monitor.snapshot(healAt)).state).toBe('idle')

    // 6. Cross-window ack from main window clears leaked prompts on floating pet when commander is idle
    monitor.applySessionFrame('session_hub_commander', { ev: 'permission_request', request_id: 'p-float', tool_name: 'bash' }, 120_000)
    expect(resolveCommanderPetState(monitor.snapshot(120_050)).state).toBe('alert')
    expect(
      monitor.syncAcknowledgedProactiveP0({
        sessionId: 'session_hub_commander',
        watermark: 0,
        updatedAtMs: 120_100
      })
    ).toBe(true)
    expect(resolveCommanderPetState(monitor.snapshot(120_150)).state).toBe('idle')
  })

  it('enforces ~5px drag threshold, triggers native drag once, suppresses post-drag click, and clamps docked coordinates', () => {
    expect(PET_DRAG_THRESHOLD_PX).toBe(5)
    expect(exceededPetDragThreshold(10, 10, 13, 13)).toBe(false) // ~4.24px < 5px
    expect(exceededPetDragThreshold(10, 10, 13, 14)).toBe(true) // 5px >= 5px
    expect(exceededPetDragThreshold(10, 10, 16, 10)).toBe(true)

    const ctrl = createPetDragController()

    // Right-click must never start a drag
    expect(ctrl.begin(1, 50, 50, 2)).toBe(false)

    // Short left-click below threshold allows normal onActivate
    expect(ctrl.begin(1, 50, 50, 0)).toBe(true)
    expect(ctrl.move(1, 52, 52, 1000)).toEqual({ dragging: false, justEnteredDrag: false, dx: 2, dy: 2 })
    expect(ctrl.end(1, 1020)).toEqual({ wasDragging: false })
    expect(ctrl.shouldSuppressClick(1025)).toBe(false)

    // Left-drag past threshold enters drag, triggers native startDragging once, and suppresses release click
    expect(ctrl.begin(2, 50, 50, 0)).toBe(true)
    expect(ctrl.move(2, 53, 52, 2000).dragging).toBe(false)
    const entered = ctrl.move(2, 60, 52, 2020)
    expect(entered).toEqual({ dragging: true, justEnteredDrag: true, dx: 10, dy: 2 })
    expect(ctrl.markNativeDragTriggered()).toBe(true)
    expect(ctrl.markNativeDragTriggered()).toBe(false)
    const movedAgain = ctrl.move(2, 80, 62, 2050)
    expect(movedAgain).toEqual({ dragging: true, justEnteredDrag: false, dx: 30, dy: 12 })
    expect(ctrl.end(2, 2100)).toEqual({ wasDragging: true })
    // Release click right after drag MUST be suppressed (no accidental onActivate)
    expect(ctrl.shouldSuppressClick(2110)).toBe(true)
    // Subsequent genuine click works normally
    expect(ctrl.shouldSuppressClick(2120)).toBe(false)

    // Docked mode clamps strictly within viewport margins
    expect(
      clampDockedPetPosition({
        left: -40,
        top: -20,
        width: 108,
        height: 108,
        viewportWidth: 800,
        viewportHeight: 600,
        margin: 8
      })
    ).toEqual({ left: 8, top: 8 })
    expect(
      clampDockedPetPosition({
        left: 900,
        top: 700,
        width: 108,
        height: 108,
        viewportWidth: 800,
        viewportHeight: 600,
        margin: 8
      })
    ).toEqual({ left: 684, top: 484 })
  })
})

describe('soft_interrupt with image attachments during running turn', () => {
  function makeStubTransport() {
    const sent: Array<{ chan: string; frame: Record<string, unknown> }> = []
    const frameHandlers = new Set<(...args: any[]) => void>()
    const transport: Transport = {
      state: 'open',
      detail: null,
      on(kind, fn) {
        if (kind === 'frame') frameHandlers.add(fn)
        return () => {
          if (kind === 'frame') frameHandlers.delete(fn)
        }
      },
      async start() {},
      async refetch() {},
      async reconnectNow() {},
      probeOrReconnect() {},
      async openChan() {
        return {}
      },
      chanOpen: () => true,
      closeChan() {},
      send(chan, frame) {
        sent.push({ chan, frame })
        const reply = { ev: 'ok', reply_to: frame.id }
        queueMicrotask(() => {
          frameHandlers.forEach((fn) => fn(chan, reply))
        })
        return true
      },
      async listSlash() {
        return { skills: [], commands: [] }
      },
      async files() {
        return {}
      },
      dispose() {}
    }
    return { transport, sent }
  }

  it('forwards images on queued and urgent softInterrupt and omits images when empty or undefined', async () => {
    const prevWindow = (globalThis as any).window
    ;(globalThis as any).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis)
    }
    try {
      const { transport, sent } = makeStubTransport()
      const api = createApi(transport)

      await api.softInterrupt('ses-1', '请看截图', false, [['image/png', 'iVBORw0KGgo=']])
      expect(sent[0].frame).toMatchObject({
        req: 'soft_interrupt',
        session_id: 'ses-1',
        content: '请看截图',
        urgent: false,
        images: [['image/png', 'iVBORw0KGgo=']]
      })

      await api.softInterrupt('ses-1', '紧急纠偏', true, [['image/jpeg', '/9j/4AAQ']])
      expect(sent[1].frame).toMatchObject({
        req: 'soft_interrupt',
        session_id: 'ses-1',
        content: '紧急纠偏',
        urgent: true,
        images: [['image/jpeg', '/9j/4AAQ']]
      })

      await api.softInterrupt('ses-1', '空数组不带字段', false, [])
      expect(sent[2].frame).toMatchObject({
        req: 'soft_interrupt',
        session_id: 'ses-1',
        content: '空数组不带字段',
        urgent: false
      })
      expect('images' in sent[2].frame).toBe(false)

      await api.softInterrupt('ses-1', '无图插队', false)
      expect('images' in sent[3].frame).toBe(false)

      // Confirm PromptComposer no longer blocks busy image submissions
      const composerSrc = readFileSync(
        path.resolve(__dirname, '../../components/ai/PromptComposer.tsx'),
        'utf8'
      )
      expect(composerSrc).not.toContain('当前轮次运行中，附带图片请等待完成')
    } finally {
      if (prevWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = prevWindow
    }
  })
})

describe('floating pet window primitives (96x96 compact bounds, native popupMenu, tight hit rects)', () => {
  it('resolves tight 96x96 default bounds, bottom-center bubble/menu expansion, and legacy host fallback', () => {
    expect(PET_FLOATING_COMPACT_BOUNDS).toEqual({ width: 96, height: 96 })
    expect(PET_FLOATING_BUBBLE_BOUNDS).toEqual({ width: 236, height: 184 })
    expect(PET_FLOATING_MENU_FALLBACK_BOUNDS).toEqual({ width: 236, height: 220 })
    expect(PET_FLOATING_ANCHOR).toBe('bottom-center')

    // Compact default (upgraded host)
    expect(resolveFloatingPetBounds({ hasBubble: false, hasFallbackMenu: false })).toEqual({
      width: 96,
      height: 96,
      anchor: 'bottom-center'
    })

    // Speech bubble expands upward with bottom-center anchor
    expect(resolveFloatingPetBounds({ hasBubble: true, hasFallbackMenu: false })).toEqual({
      width: 236,
      height: 184,
      anchor: 'bottom-center'
    })

    // Fallback DOM menu expands with bottom-center anchor
    expect(resolveFloatingPetBounds({ hasBubble: false, hasFallbackMenu: true })).toEqual({
      width: 236,
      height: 220,
      anchor: 'bottom-center'
    })

    // Legacy host without setBounds falls back cleanly to static 240x220
    expect(
      resolveFloatingPetBounds({ hasBubble: false, hasFallbackMenu: false, supportsDynamicBounds: false })
    ).toEqual({
      ...PET_FLOATING_LEGACY_BOUNDS,
      anchor: 'bottom-center'
    })
  })

  it('builds Chinese native popupMenu items and dispatches all action IDs safely', () => {
    const itemsShow = buildPetNativeMenuItems({ style: 'shiba-butler', showBubble: true, gazeTracking: true })
    expect(itemsShow).toEqual([
      { kind: 'item', id: 'open-board', label: '打开总控看板', enabled: true },
      { kind: 'item', id: 'toggle-bubble', label: '隐藏气泡', enabled: true },
      { kind: 'item', id: 'toggle-gaze', label: '视线追踪鼠标', enabled: true, checked: true },
      { kind: 'separator' },
      {
        kind: 'submenu',
        id: 'pet-style',
        label: '宠物风格',
        enabled: true,
        items: PET_STYLES.map((s) => ({
          kind: 'item',
          id: `style:${s.id}`,
          label: s.name,
          enabled: true,
          checked: s.id === 'shiba-butler'
        }))
      },
      { kind: 'separator' },
      { kind: 'item', id: 'close-pet', label: '关闭桌面宠物', enabled: true }
    ])

    const itemsHidden = buildPetNativeMenuItems({ style: 'kungfu-panda', showBubble: false, gazeTracking: false })
    expect(itemsHidden[1]).toMatchObject({ id: 'toggle-bubble', label: '显示气泡' })
    expect(itemsHidden[2]).toMatchObject({ id: 'toggle-gaze', label: '视线追踪鼠标', checked: false })

    const onActivate = vi.fn()
    const onToggleBubble = vi.fn()
    const onToggleGaze = vi.fn()
    const onChangeStyle = vi.fn()
    const onClose = vi.fn()

    expect(
      dispatchPetMenuAction('open-board', {
        showBubble: true,
        gazeTracking: true,
        onActivate,
        onToggleBubble,
        onToggleGaze,
        onChangeStyle,
        onClose
      })
    ).toBe(true)
    expect(onActivate).toHaveBeenCalledTimes(1)

    expect(
      dispatchPetMenuAction('toggle-bubble', {
        showBubble: true,
        gazeTracking: true,
        onActivate,
        onToggleBubble,
        onToggleGaze,
        onChangeStyle,
        onClose
      })
    ).toBe(true)
    expect(onToggleBubble).toHaveBeenLastCalledWith(false)

    expect(
      dispatchPetMenuAction('toggle-bubble', {
        showBubble: false,
        gazeTracking: true,
        onActivate,
        onToggleBubble,
        onToggleGaze,
        onChangeStyle,
        onClose
      })
    ).toBe(true)
    expect(onToggleBubble).toHaveBeenLastCalledWith(true)

    expect(
      dispatchPetMenuAction('toggle-gaze', {
        showBubble: true,
        gazeTracking: true,
        onActivate,
        onToggleBubble,
        onToggleGaze,
        onChangeStyle,
        onClose
      })
    ).toBe(true)
    expect(onToggleGaze).toHaveBeenLastCalledWith(false)

    expect(
      dispatchPetMenuAction('toggle-gaze', {
        showBubble: true,
        gazeTracking: false,
        onActivate,
        onToggleBubble,
        onToggleGaze,
        onChangeStyle,
        onClose
      })
    ).toBe(true)
    expect(onToggleGaze).toHaveBeenLastCalledWith(true)

    expect(
      dispatchPetMenuAction('style:neon-orb', {
        showBubble: true,
        gazeTracking: true,
        onActivate,
        onToggleBubble,
        onToggleGaze,
        onChangeStyle,
        onClose
      })
    ).toBe(true)
    expect(onChangeStyle).toHaveBeenCalledWith('neon-orb')

    expect(
      dispatchPetMenuAction('style:baby-dragon', {
        showBubble: true,
        gazeTracking: true,
        onActivate,
        onToggleBubble,
        onToggleGaze,
        onChangeStyle,
        onClose
      })
    ).toBe(true)
    expect(onChangeStyle).toHaveBeenCalledWith('baby-dragon')

    expect(
      dispatchPetMenuAction('style:invalid-id', {
        showBubble: true,
        gazeTracking: true,
        onActivate,
        onToggleBubble,
        onToggleGaze,
        onChangeStyle,
        onClose
      })
    ).toBe(false)
    expect(onChangeStyle).toHaveBeenCalledTimes(2)

    expect(
      dispatchPetMenuAction('close-pet', {
        showBubble: true,
        gazeTracking: true,
        onActivate,
        onToggleBubble,
        onToggleGaze,
        onChangeStyle,
        onClose
      })
    ).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)

    expect(dispatchPetMenuAction(null, { showBubble: true, onActivate })).toBe(false)
  })

  it('normalizes tight hit rects with 2px cushion, clamps to viewport, and deduplicates unchanged reports', () => {
    const rects = normalizePetHitRects(
      [
        { left: 4, top: 4, width: 88, height: 88 },
        { left: -3, top: 1, width: 20, height: 10 },
        { left: 0, top: 0, width: 0, height: 40 },
        null
      ],
      { width: 96, height: 96 }
    )
    expect(rects).toEqual([
      { x: 2, y: 2, width: 92, height: 92 },
      { x: 0, y: 0, width: 19, height: 13 }
    ])

    expect(arePetHitRectsEqual(rects, [{ x: 2, y: 2, width: 92, height: 92 }, { x: 0, y: 0, width: 19, height: 13 }])).toBe(
      true
    )
    expect(arePetHitRectsEqual(rects, [{ x: 2, y: 2, width: 92, height: 92 }])).toBe(false)

    const send = vi.fn(async () => ({ count: 1 }))
    const reporter = createPetHitRectReporter(send)

    expect(reporter.report([{ x: 2, y: 2, width: 92, height: 92 }])).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)

    // Identical rects are deduped (no IPC spam)
    expect(reporter.report([{ x: 2, y: 2, width: 92, height: 92 }])).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)

    // Adding bubble rect sends updated array
    expect(
      reporter.report([
        { x: 72, y: 90, width: 92, height: 92 },
        { x: 24, y: 34, width: 188, height: 48 }
      ])
    ).toBe(true)
    expect(send).toHaveBeenCalledTimes(2)

    // Reset allows re-sending same rects on next mount
    reporter.reset()
    expect(
      reporter.report([
        { x: 72, y: 90, width: 92, height: 92 },
        { x: 24, y: 34, width: 188, height: 48 }
      ])
    ).toBe(true)
    expect(send).toHaveBeenCalledTimes(3)
  })
})
