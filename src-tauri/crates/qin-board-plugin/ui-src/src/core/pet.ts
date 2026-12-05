import type { BoardSession } from './types'

export type PetStyleId = 'pixel-cat' | 'mini-mecha' | 'shiba-butler' | 'neon-orb' | 'cyber-fox'
export type PetState = 'idle' | 'thinking' | 'busy' | 'alert' | 'celebrate'
export type PetDisplayState = PetState | 'unknown'

export interface PetStyleMeta {
  id: PetStyleId
  name: string
  englishName: string
  tagline: string
  pixelated?: boolean
}

export const PET_STYLES: readonly PetStyleMeta[] = [
  { id: 'pixel-cat', name: '像素橘猫', englishName: 'Pixel Tabby Cat', tagline: '复古像素 · 暖色治愈', pixelated: true },
  { id: 'mini-mecha', name: '迷你机甲指挥官', englishName: 'Mini Mecha Commander', tagline: '硬核科幻 · 紫银装甲' },
  { id: 'shiba-butler', name: '柴犬小管家', englishName: 'Shiba Butler', tagline: '贴心管家 · 领结西装' },
  { id: 'neon-orb', name: '极简光球精灵', englishName: 'Minimalist Neon Orb', tagline: '极简几何 · 悬浮光环' },
  { id: 'cyber-fox', name: '赛博小狐狸', englishName: 'Cyber Fox Assistant', tagline: '灵动赛博 · 护目镜尾' }
] as const

export interface PetStateMeta {
  id: PetState
  label: string
  bubbleHint: string
}

export const PET_STATES: readonly PetStateMeta[] = [
  { id: 'idle', label: '空闲打盹', bubbleHint: '总控待命中，随时可以派活' },
  { id: 'thinking', label: '思考回复', bubbleHint: '总控正在深度思考与生成回复…' },
  { id: 'busy', label: '后台派发', bubbleHint: '总控正在统筹后台任务与窗口调度' },
  { id: 'alert', label: '等待拍板', bubbleHint: '有 P0 审批或提问等待你确认！' },
  { id: 'celebrate', label: '完成欢呼', bubbleHint: '总控本轮目标已完成' }
] as const

export interface PetPrefs {
  enabled: boolean
  style: PetStyleId
  showBubble: boolean
}

export const DEFAULT_PET_PREFS: PetPrefs = {
  enabled: false,
  style: 'pixel-cat',
  showBubble: true
}

const VALID_STYLES = new Set<PetStyleId>(PET_STYLES.map((s) => s.id))

export function normalizePetPrefs(raw: unknown): PetPrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_PET_PREFS }
  const r = raw as Record<string, unknown>
  const style =
    typeof r.style === 'string' && VALID_STYLES.has(r.style as PetStyleId)
      ? (r.style as PetStyleId)
      : DEFAULT_PET_PREFS.style
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_PET_PREFS.enabled,
    style,
    showBubble: typeof r.showBubble === 'boolean' ? r.showBubble : DEFAULT_PET_PREFS.showBubble
  }
}

/** Resolves the relative asset URL for a pet style & state GIF (bundled under `ui/pets/<style>/<state>.gif`). */
export function petGifUrl(style: PetStyleId, state: PetState): string {
  return `./pets/${style}/${state}.gif`
}

export function petGifState(state: PetDisplayState): PetState {
  return state === 'unknown' ? 'idle' : state
}

export function petStyleMeta(style: PetStyleId): PetStyleMeta {
  return PET_STYLES.find((s) => s.id === style) || PET_STYLES[0]
}

export function petStateMeta(state: PetDisplayState): { id: PetDisplayState; label: string; bubbleHint: string } {
  if (state === 'unknown') {
    return { id: 'unknown', label: '连接未知', bubbleHint: '主控连接已断开，重连后自动恢复' }
  }
  return PET_STATES.find((s) => s.id === state) || PET_STATES[0]
}

export type FloatingWindowState = 'idle' | 'opening' | 'open' | 'failed'

/**
 * Decides whether the in-page docked pet companion should render as a fallback.
 * Shown when host floating window API is unavailable OR when opening the native
 * floating window failed, so the user never ends up with neither surface.
 */
export function shouldShowDockedPetFallback(opts: {
  enabled: boolean
  page: 'board' | 'chat'
  compact: boolean
  embedded: boolean
  hasFloatingApi: boolean
  floatingState: FloatingWindowState
}): boolean {
  if (!opts.enabled || opts.page !== 'board' || opts.compact || opts.embedded) return false
  return !opts.hasFloatingApi || opts.floatingState === 'failed'
}

/** True when the plugin UI was opened in standalone floating pet view mode (`?view=pet` or `#view=pet`). */
export function isPetViewMode(loc?: { search?: string; hash?: string } | null): boolean {
  const target = loc ?? (typeof window !== 'undefined' ? window.location : null)
  if (!target) return false
  try {
    if (target.search) {
      const q = new URLSearchParams(target.search.startsWith('?') ? target.search.slice(1) : target.search)
      if (q.get('view') === 'pet') return true
    }
    if (target.hash) {
      const h = new URLSearchParams(target.hash.startsWith('#') ? target.hash.slice(1) : target.hash)
      if (h.get('view') === 'pet') return true
    }
  } catch {
    // ignore malformed URL
  }
  return false
}

export interface CommanderPetSnapshot {
  /** Whether the sidecar/daemon transport is currently connected. Defaults to true. */
  connected?: boolean
  /** Optional disconnect reason shown in the unknown-state bubble. */
  connectionDetail?: string | null
  /** The Hub Commander root session (strictly ignores non-commander & subagent sessions). */
  commander: BoardSession | null
  /** Live pending permission approvals on the Hub Commander. */
  pendingPermissions: number
  /** Live pending interactive ask prompts on the Hub Commander. */
  pendingAsks: number
  /** Active background tasks owned by the Hub Commander. */
  activeBgTasks: number
  /** Active teammate / subagent sessions dispatched by the Hub Commander. */
  activeSubagents?: number
  /** Unread proactive P0 notices reported on the Hub Commander board row. */
  proactiveUnreadP0?: number
  /** Live busy/streaming flag when observing the Hub Commander. */
  liveBusy?: boolean
  /** Timestamp (ms) of the last main Hub Commander turn completion (triggers brief celebrate window). */
  lastCompletedAtMs?: number | null
  /** Optional one-line summary for P0 alert or completion bubble. */
  alertSummary?: string | null
  celebrateSummary?: string | null
  nowMs?: number
}

export interface ResolvedPetStatus {
  state: PetDisplayState
  bubble: string | null
  urgent: boolean
}

export const CELEBRATE_WINDOW_MS = 12_000

const BUSY_RE = /generat|stream|think|tool|running|busy|working|processing/i
const WAIT_RE = /wait|ask|permission|approval|block/i

function isCommanderRoot(s: BoardSession | null | undefined): s is BoardSession {
  return !!(s && s.kind !== 'teammate' && (s.is_commander === true || s.role === 'hub-commander'))
}

/**
 * Pure Hub-Commander-only pet state machine.
 * Priority order:
 * 0. `unknown`: transport disconnected (never displays stale state as healthy).
 * 1. `alert`: pending permission/ask, proactive P0, or waiting state on the Hub Commander (P0 bubble).
 * 2. `busy`: active background tasks or active subagents dispatched by the Hub Commander.
 * 3. `thinking`: Hub Commander is actively streaming/thinking/running tools.
 * 4. `celebrate`: within `CELEBRATE_WINDOW_MS` after a main Hub Commander turn completes.
 * 5. `idle`: peaceful napping state.
 */
export function resolveCommanderPetState(snap: CommanderPetSnapshot): ResolvedPetStatus {
  if (snap.connected === false) {
    return {
      state: 'unknown',
      bubble: snap.connectionDetail?.trim() || '主控状态未知（连接已断开）',
      urgent: false
    }
  }

  const now = snap.nowMs ?? Date.now()
  const cmd = isCommanderRoot(snap.commander) ? snap.commander : null
  const proactiveP0 =
    snap.proactiveUnreadP0 !== undefined
      ? Math.max(0, Number(snap.proactiveUnreadP0) || 0)
      : Math.max(0, Number(cmd?.proactive_unread_p0) || 0)
  const activeSubagents = Math.max(0, Number(snap.activeSubagents) || 0)

  const waiting =
    snap.pendingPermissions > 0 ||
    snap.pendingAsks > 0 ||
    proactiveP0 > 0 ||
    (!!cmd && WAIT_RE.test(cmd.state || ''))

  if (waiting) {
    const count = snap.pendingPermissions + snap.pendingAsks + proactiveP0
    const defaultMsg =
      snap.pendingPermissions > 0
        ? `总控有 ${snap.pendingPermissions} 项审批待确认`
        : snap.pendingAsks > 0
          ? `总控有 ${snap.pendingAsks} 个问题等你拍板`
          : proactiveP0 > 0
            ? `总控有 ${proactiveP0} 条 P0 紧急提醒`
            : count > 0
              ? `总控有 ${count} 项待确认`
              : '总控正在等待你拍板'
    return {
      state: 'alert',
      bubble: snap.alertSummary?.trim() || defaultMsg,
      urgent: true
    }
  }

  if (
    snap.activeBgTasks > 0 ||
    activeSubagents > 0 ||
    (cmd && /background|dispatch/i.test(cmd.state || ''))
  ) {
    const label =
      snap.activeBgTasks > 0 && activeSubagents > 0
        ? `总控派发中 · ${activeSubagents} 子代理 / ${snap.activeBgTasks} 后台`
        : snap.activeBgTasks > 0
          ? `总控派发中 · ${snap.activeBgTasks} 个后台任务`
          : activeSubagents > 0
            ? `总控派发中 · ${activeSubagents} 个子代理运行中`
            : cmd?.current_task
              ? cmd.current_task.slice(0, 36)
              : '总控正在派发任务…'
    return { state: 'busy', bubble: label, urgent: false }
  }

  if (snap.liveBusy || (cmd && cmd.live && BUSY_RE.test(cmd.state || ''))) {
    return {
      state: 'thinking',
      bubble: cmd?.current_task ? cmd.current_task.slice(0, 36) : '总控正在思考回复…',
      urgent: false
    }
  }

  if (
    typeof snap.lastCompletedAtMs === 'number' &&
    Number.isFinite(snap.lastCompletedAtMs) &&
    now - snap.lastCompletedAtMs >= 0 &&
    now - snap.lastCompletedAtMs < CELEBRATE_WINDOW_MS
  ) {
    return {
      state: 'celebrate',
      bubble: snap.celebrateSummary?.trim() || '总控本轮已完成',
      urgent: false
    }
  }

  return { state: 'idle', bubble: null, urgent: false }
}

/** Minimum pointer displacement (px) before a press transitions into dragging the pet. */
export const PET_DRAG_THRESHOLD_PX = 5

/** True once pointer displacement reaches or exceeds the drag threshold. */
export function exceededPetDragThreshold(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
  threshold: number = PET_DRAG_THRESHOLD_PX
): boolean {
  return Math.hypot(currentX - startX, currentY - startY) >= threshold
}

/**
 * Pure pointer gesture controller for the desktop pet:
 * - Tracks press start -> move -> release.
 * - Crosses into `dragging` only once movement >= `threshold` px (~5px).
 * - Suppresses the synthetic `click` immediately following a drag so releasing never triggers `onActivate`.
 * - Short presses below threshold allow normal `onActivate`.
 */
export function createPetDragController(threshold: number = PET_DRAG_THRESHOLD_PX) {
  let active: {
    pointerId: number
    startX: number
    startY: number
    dragging: boolean
    nativeDragTriggered: boolean
  } | null = null
  let suppressClickUntil = 0

  function begin(pointerId: number, x: number, y: number, button: number): boolean {
    if (button !== 0) return false
    active = {
      pointerId,
      startX: x,
      startY: y,
      dragging: false,
      nativeDragTriggered: false
    }
    return true
  }

  function move(
    pointerId: number,
    x: number,
    y: number,
    nowMs: number = Date.now()
  ): {
    dragging: boolean
    justEnteredDrag: boolean
    dx: number
    dy: number
  } {
    if (!active || active.pointerId !== pointerId) {
      return { dragging: false, justEnteredDrag: false, dx: 0, dy: 0 }
    }
    const dx = x - active.startX
    const dy = y - active.startY
    let justEnteredDrag = false
    if (!active.dragging && exceededPetDragThreshold(active.startX, active.startY, x, y, threshold)) {
      active.dragging = true
      justEnteredDrag = true
      suppressClickUntil = nowMs + 450
    } else if (active.dragging) {
      suppressClickUntil = nowMs + 450
    }
    return { dragging: active.dragging, justEnteredDrag, dx, dy }
  }

  function end(pointerId: number, nowMs: number = Date.now()): { wasDragging: boolean } {
    if (!active || active.pointerId !== pointerId) return { wasDragging: false }
    const wasDragging = active.dragging
    if (wasDragging) {
      suppressClickUntil = nowMs + 450
    }
    active = null
    return { wasDragging }
  }

  function markNativeDragTriggered(): boolean {
    if (!active || active.nativeDragTriggered) return false
    active.nativeDragTriggered = true
    return true
  }

  function shouldSuppressClick(nowMs: number = Date.now()): boolean {
    if (suppressClickUntil > 0 && nowMs <= suppressClickUntil) {
      suppressClickUntil = 0
      return true
    }
    suppressClickUntil = 0
    return false
  }

  function reset() {
    active = null
    suppressClickUntil = 0
  }

  return {
    begin,
    move,
    end,
    markNativeDragTriggered,
    shouldSuppressClick,
    reset
  }
}

/** Clamps a docked pet's fixed top-left coordinates strictly inside the current viewport. */
export function clampDockedPetPosition(params: {
  left: number
  top: number
  width: number
  height: number
  viewportWidth: number
  viewportHeight: number
  margin?: number
}): { left: number; top: number } {
  const margin = params.margin ?? 8
  const maxLeft = Math.max(margin, params.viewportWidth - params.width - margin)
  const maxTop = Math.max(margin, params.viewportHeight - params.height - margin)
  return {
    left: Math.round(Math.max(margin, Math.min(maxLeft, params.left))),
    top: Math.round(Math.max(margin, Math.min(maxTop, params.top)))
  }
}

/**
 * Computes a context menu's `(left, top)` inside a small viewport (such as the
 * 240×220 floating pet window) by flipping left/up when near edges and clamping
 * with safe padding so menu items are never clipped.
 */
export function computePetMenuPosition(params: {
  x: number
  y: number
  menuWidth: number
  menuHeight: number
  viewportWidth: number
  viewportHeight: number
  padding?: number
}): { left: number; top: number } {
  const padding = params.padding ?? 6
  const preferLeft =
    params.x + params.menuWidth + padding <= params.viewportWidth ? params.x : params.x - params.menuWidth
  const preferTop =
    params.y + params.menuHeight + padding <= params.viewportHeight ? params.y : params.y - params.menuHeight
  const maxLeft = Math.max(padding, params.viewportWidth - params.menuWidth - padding)
  const maxTop = Math.max(padding, params.viewportHeight - params.menuHeight - padding)
  return {
    left: Math.round(Math.max(padding, Math.min(maxLeft, preferLeft))),
    top: Math.round(Math.max(padding, Math.min(maxTop, preferTop)))
  }
}
