import type { BoardSession, FloatingHitRect, FloatingPopupMenuItem, FloatingWindowAnchor } from './types'

export type GifPetStyleId = 'pixel-cat' | 'mini-mecha' | 'shiba-butler' | 'neon-orb' | 'cyber-fox'
export type VectorPetStyleId =
  | 'kungfu-panda'
  | 'astro-bunny'
  | 'baby-dragon'
  | 'pixel-penguin'
  | 'phantom-spirit'
export type PetStyleId = GifPetStyleId | VectorPetStyleId
export type PetState = 'idle' | 'thinking' | 'busy' | 'alert' | 'celebrate'
export type PetDisplayState = PetState | 'unknown'

export interface PetStyleMeta {
  id: PetStyleId
  name: string
  englishName: string
  tagline: string
  renderMode: 'gif' | 'vector'
  pixelated?: boolean
}

export const PET_STYLES: readonly PetStyleMeta[] = [
  { id: 'pixel-cat', name: '像素橘猫', englishName: 'Pixel Tabby Cat', tagline: '复古像素 · 暖色治愈', renderMode: 'gif', pixelated: true },
  { id: 'mini-mecha', name: '迷你机甲指挥官', englishName: 'Mini Mecha Commander', tagline: '硬核科幻 · 紫银装甲', renderMode: 'gif' },
  { id: 'shiba-butler', name: '柴犬小管家', englishName: 'Shiba Butler', tagline: '贴心管家 · 领结西装', renderMode: 'gif' },
  { id: 'neon-orb', name: '极简光球精灵', englishName: 'Minimalist Neon Orb', tagline: '极简几何 · 悬浮光环', renderMode: 'gif' },
  { id: 'cyber-fox', name: '赛博小狐狸', englishName: 'Cyber Fox Assistant', tagline: '灵动赛博 · 护目镜尾', renderMode: 'gif' },
  { id: 'kungfu-panda', name: '功夫小熊猫', englishName: 'Kungfu Panda', tagline: '国潮武萌 · 竹叶功夫', renderMode: 'vector' },
  { id: 'astro-bunny', name: '宇航小兔', englishName: 'Astro Bunny', tagline: '太空漫游 · 玻璃头盔', renderMode: 'vector' },
  { id: 'baby-dragon', name: '迷你小飞龙', englishName: 'Baby Dragon', tagline: '翡翠幼龙 · 振翅火花', renderMode: 'vector' },
  { id: 'pixel-penguin', name: '像素企鹅码农', englishName: 'Pixel Penguin Coder', tagline: '8-bit 像素 · 咖啡敲码', renderMode: 'vector', pixelated: true },
  { id: 'phantom-spirit', name: '萌系小幽灵', englishName: 'Phantom Spirit', tagline: '霓虹灵体 · 轻盈浮游', renderMode: 'vector' }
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
  gazeTracking: boolean
}

export const DEFAULT_PET_PREFS: PetPrefs = {
  enabled: false,
  style: 'pixel-cat',
  showBubble: true,
  gazeTracking: true
}

const VALID_STYLES = new Set<PetStyleId>(PET_STYLES.map((s) => s.id))
const VECTOR_STYLES = new Set<PetStyleId>(
  PET_STYLES.filter((s) => s.renderMode === 'vector').map((s) => s.id)
)

export function isVectorPetStyle(style: PetStyleId): style is VectorPetStyleId {
  return VECTOR_STYLES.has(style)
}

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
    showBubble: typeof r.showBubble === 'boolean' ? r.showBubble : DEFAULT_PET_PREFS.showBubble,
    gazeTracking: typeof r.gazeTracking === 'boolean' ? r.gazeTracking : DEFAULT_PET_PREFS.gazeTracking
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
 * 2. `busy`: Hub Commander itself is actively running AND coordinating background tasks / subagents.
 * 3. `thinking`: Hub Commander itself is actively streaming/thinking/running tools.
 * 4. `celebrate`: within `CELEBRATE_WINDOW_MS` after a main Hub Commander turn completes.
 * 5. `idle`: peaceful resting state (if background subagents/tasks are still running, surface only as a hover-only hint bubble without forcing `busy` animation).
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
  const activeBgTasks = Math.max(0, Number(snap.activeBgTasks) || 0)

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

  const bgHint =
    activeBgTasks > 0 && activeSubagents > 0
      ? `后台运行中 · ${activeSubagents} 子代理 / ${activeBgTasks} 任务`
      : activeBgTasks > 0
        ? `后台运行中 · ${activeBgTasks} 个后台任务`
        : activeSubagents > 0
          ? `后台运行中 · ${activeSubagents} 个子代理`
          : null

  const cmdDispatching = Boolean(cmd && cmd.live && /background|dispatch/i.test(cmd.state || ''))
  const cmdStreaming = Boolean(snap.liveBusy || (cmd && cmd.live && BUSY_RE.test(cmd.state || '')))

  // Only animate `busy` / `thinking` while Hub Commander itself is actively executing a turn.
  if (cmdDispatching || (cmdStreaming && (activeBgTasks > 0 || activeSubagents > 0))) {
    const label =
      activeBgTasks > 0 && activeSubagents > 0
        ? `总控派发中 · ${activeSubagents} 子代理 / ${activeBgTasks} 后台`
        : activeBgTasks > 0
          ? `总控派发中 · ${activeBgTasks} 个后台任务`
          : activeSubagents > 0
            ? `总控派发中 · ${activeSubagents} 个子代理运行中`
            : cmd?.current_task
              ? cmd.current_task.slice(0, 36)
              : '总控正在派发任务…'
    return { state: 'busy', bubble: label, urgent: false }
  }

  if (cmdStreaming) {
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

  // Hub Commander itself is idle: return calm `idle` sprite, surfacing any running background
  // work strictly as a hover-only hint (`urgent: false`).
  return { state: 'idle', bubble: bgHint, urgent: false }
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
 * Computes a context menu's `(left, top)` inside a compact viewport (such as the
 * fallback floating pet menu or docked viewport) by flipping left/up when near
 * edges and clamping with safe padding so menu items are never clipped.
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

/** Tight default floating pet window size hugging the ~88px pet sprite with zero wasted skirt. */
export const PET_FLOATING_COMPACT_BOUNDS = { width: 96, height: 96 } as const
/** Expanded floating pet window size when a speech bubble is visible above the pet. */
export const PET_FLOATING_BUBBLE_BOUNDS = { width: 236, height: 184 } as const
/** Temporary floating pet window size when the fallback DOM context menu opens without native `popupMenu`. */
export const PET_FLOATING_MENU_FALLBACK_BOUNDS = { width: 236, height: 220 } as const
/** Legacy static floating window dimensions used only when host lacks `setBounds`. */
export const PET_FLOATING_LEGACY_BOUNDS = { width: 240, height: 220 } as const
/** Anchor keeping the pet's feet planted at the exact same screen coordinates during expand/shrink. */
export const PET_FLOATING_ANCHOR: FloatingWindowAnchor = 'bottom-center'
/** Interactive hit-test cushion (logical px) around measured pet/bubble DOM rects. */
export const PET_HIT_RECT_CUSHION_PX = 2

export function resolveFloatingPetBounds(opts: {
  hasBubble: boolean
  hasFallbackMenu: boolean
  supportsDynamicBounds?: boolean
}): { width: number; height: number; anchor: FloatingWindowAnchor } {
  if (opts.supportsDynamicBounds === false) {
    return { ...PET_FLOATING_LEGACY_BOUNDS, anchor: PET_FLOATING_ANCHOR }
  }
  if (opts.hasFallbackMenu) {
    return { ...PET_FLOATING_MENU_FALLBACK_BOUNDS, anchor: PET_FLOATING_ANCHOR }
  }
  if (opts.hasBubble) {
    return { ...PET_FLOATING_BUBBLE_BOUNDS, anchor: PET_FLOATING_ANCHOR }
  }
  return { ...PET_FLOATING_COMPACT_BOUNDS, anchor: PET_FLOATING_ANCHOR }
}

/**
 * Computes the horizontal pixel offset (`petOffsetX`) inside an expanded floating
 * window (`236px` wide) needed to keep the `96px` pet sprite pinned at the exact
 * same screen X coordinate when the host had to clamp the expanded window against
 * the left or right monitor edge (e.g. `compactX = 1632` -> clamped `expandedX = 1492`
 * => `+70px` so the pet stays visually stationary under the user's cursor).
 */
export function computePetExpandedOffsetX(params: {
  compactX: number
  expandedX: number
  compactWidth?: number
  expandedWidth?: number
}): number {
  const compactW = params.compactWidth ?? PET_FLOATING_COMPACT_BOUNDS.width
  const expandedW = params.expandedWidth ?? PET_FLOATING_BUBBLE_BOUNDS.width
  if (
    !Number.isFinite(params.compactX) ||
    !Number.isFinite(params.expandedX) ||
    !Number.isFinite(compactW) ||
    !Number.isFinite(expandedW) ||
    expandedW <= compactW
  ) {
    return 0
  }
  const compactCenterX = params.compactX + compactW / 2
  const defaultExpandedCenterX = params.expandedX + expandedW / 2
  const maxOffset = Math.max(0, (expandedW - compactW) / 2)
  const raw = Math.round(compactCenterX - defaultExpandedCenterX)
  if (Math.abs(raw) <= 1) return 0
  return Math.max(-maxOffset, Math.min(maxOffset, raw))
}

/** Builds the crisp Chinese native popup menu payload for `window.se.window.popupMenu`. */
export function buildPetNativeMenuItems(opts: {
  style: PetStyleId
  showBubble: boolean
  gazeTracking?: boolean
  canActivate?: boolean
  canToggleBubble?: boolean
  canToggleGaze?: boolean
  canChangeStyle?: boolean
  canClose?: boolean
}): FloatingPopupMenuItem[] {
  const items: FloatingPopupMenuItem[] = []
  if (opts.canActivate !== false) {
    items.push({ kind: 'item', id: 'open-board', label: '打开总控看板', enabled: true })
  }
  if (opts.canToggleBubble !== false) {
    items.push({
      kind: 'item',
      id: 'toggle-bubble',
      label: opts.showBubble ? '隐藏气泡' : '显示气泡',
      enabled: true
    })
  }
  if (opts.canToggleGaze !== false) {
    items.push({
      kind: 'item',
      id: 'toggle-gaze',
      label: '视线追踪鼠标',
      enabled: true,
      checked: opts.gazeTracking ?? true
    })
  }
  if (opts.canChangeStyle !== false) {
    if (items.length > 0) items.push({ kind: 'separator' })
    items.push({
      kind: 'submenu',
      id: 'pet-style',
      label: '宠物风格',
      enabled: true,
      items: PET_STYLES.map((s) => ({
        kind: 'item' as const,
        id: `style:${s.id}`,
        label: s.name,
        enabled: true,
        checked: s.id === opts.style
      }))
    })
  }
  if (opts.canClose !== false) {
    if (items.length > 0) items.push({ kind: 'separator' })
    items.push({ kind: 'item', id: 'close-pet', label: '关闭桌面宠物', enabled: true })
  }
  return items
}

/** Dispatches a `popupMenu` returned `actionId` to the corresponding pet widget callback. */
export function dispatchPetMenuAction(
  actionId: string | null | undefined,
  handlers: {
    showBubble: boolean
    gazeTracking?: boolean
    onActivate?: () => void
    onToggleBubble?: (showBubble: boolean) => void
    onToggleGaze?: (enabled: boolean) => void
    onChangeStyle?: (style: PetStyleId) => void
    onClose?: () => void
  }
): boolean {
  if (!actionId) return false
  if (actionId === 'open-board') {
    handlers.onActivate?.()
    return true
  }
  if (actionId === 'toggle-bubble') {
    handlers.onToggleBubble?.(!handlers.showBubble)
    return true
  }
  if (actionId === 'toggle-gaze') {
    handlers.onToggleGaze?.(!(handlers.gazeTracking ?? true))
    return true
  }
  if (actionId === 'close-pet') {
    handlers.onClose?.()
    return true
  }
  if (actionId.startsWith('style:')) {
    const styleId = actionId.slice('style:'.length) as PetStyleId
    if (VALID_STYLES.has(styleId)) {
      handlers.onChangeStyle?.(styleId)
      return true
    }
  }
  return false
}

export interface PetGazePose {
  /** Normalized pupil horizontal offset in [-1, 1] (+right). */
  pupilX: number
  /** Normalized pupil vertical offset in [-1, 1] (+down). */
  pupilY: number
  /** 3D pitch angle in degrees (`rotateX`; cursor above pet => positive tilt upward). */
  tiltX: number
  /** 3D yaw angle in degrees (`rotateY`; cursor right of pet => positive turn right). */
  tiltY: number
  /** Subtle horizontal body lean in logical px (+right). */
  shiftX: number
  /** Subtle vertical body lean in logical px (+down). */
  shiftY: number
}

export const ZERO_PET_GAZE: PetGazePose = {
  pupilX: 0,
  pupilY: 0,
  tiltX: 0,
  tiltY: 0,
  shiftX: 0,
  shiftY: 0
}

export const PET_GAZE_DEFAULT_MAX_RADIUS = 380
export const PET_GAZE_DEADZONE_PX = 8
export const PET_GAZE_MAX_TILT_Y_DEG = 12
export const PET_GAZE_MAX_TILT_X_DEG = 9
export const PET_GAZE_MAX_SHIFT_X_PX = 2.6
export const PET_GAZE_MAX_SHIFT_Y_PX = 2.0
export const PET_GAZE_CONVERGENCE_EPSILON = 0.004

const TANH_SCALE = 1.65
const TANH_NORM = Math.tanh(TANH_SCALE)

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(min, Math.min(max, value))
}

/**
 * Pure cursor-to-gaze target projection with deadzone jitter suppression and
 * soft saturation clamping. Produces synchronized eye pupil coordinates (`[-1, 1]`),
 * restrained 3D head-turn angles (`±12deg` yaw / `±9deg` pitch), and subtle body lean.
 */
export function computePetGazeTarget(opts: {
  dx: number
  dy: number
  maxRadius?: number
  deadzone?: number
}): PetGazePose {
  const { dx, dy } = opts
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
    return { ...ZERO_PET_GAZE }
  }
  const dist = Math.hypot(dx, dy)
  const deadzone = Math.max(0, Number.isFinite(opts.deadzone) ? opts.deadzone! : PET_GAZE_DEADZONE_PX)
  if (dist <= deadzone) {
    return { ...ZERO_PET_GAZE }
  }
  const maxRadius = Math.max(
    deadzone + 1,
    Number.isFinite(opts.maxRadius) ? opts.maxRadius! : PET_GAZE_DEFAULT_MAX_RADIUS
  )
  const effective = clampNumber((dist - deadzone) / (maxRadius - deadzone), 0, 1)
  const magnitude = Math.tanh(effective * TANH_SCALE) / TANH_NORM
  const ux = dx / dist
  const uy = dy / dist
  const pupilX = clampNumber(ux * magnitude, -1, 1)
  const pupilY = clampNumber(uy * magnitude, -1, 1)

  return {
    pupilX,
    pupilY,
    tiltX: clampNumber(-pupilY * PET_GAZE_MAX_TILT_X_DEG, -PET_GAZE_MAX_TILT_X_DEG, PET_GAZE_MAX_TILT_X_DEG),
    tiltY: clampNumber(pupilX * PET_GAZE_MAX_TILT_Y_DEG, -PET_GAZE_MAX_TILT_Y_DEG, PET_GAZE_MAX_TILT_Y_DEG),
    shiftX: clampNumber(pupilX * PET_GAZE_MAX_SHIFT_X_PX, -PET_GAZE_MAX_SHIFT_X_PX, PET_GAZE_MAX_SHIFT_X_PX),
    shiftY: clampNumber(pupilY * PET_GAZE_MAX_SHIFT_Y_PX, -PET_GAZE_MAX_SHIFT_Y_PX, PET_GAZE_MAX_SHIFT_Y_PX)
  }
}

/** True once every gaze axis is within `epsilon` (normalized) of the target pose, enabling zero-redraw sleep. */
export function isPetGazeConverged(
  current: PetGazePose,
  target: PetGazePose,
  epsilon: number = PET_GAZE_CONVERGENCE_EPSILON
): boolean {
  const eps = Math.max(1e-6, Number.isFinite(epsilon) ? epsilon : PET_GAZE_CONVERGENCE_EPSILON)
  return (
    Math.abs(current.pupilX - target.pupilX) < eps &&
    Math.abs(current.pupilY - target.pupilY) < eps &&
    Math.abs(current.tiltX - target.tiltX) < eps * PET_GAZE_MAX_TILT_X_DEG &&
    Math.abs(current.tiltY - target.tiltY) < eps * PET_GAZE_MAX_TILT_Y_DEG &&
    Math.abs(current.shiftX - target.shiftX) < eps * PET_GAZE_MAX_SHIFT_X_PX &&
    Math.abs(current.shiftY - target.shiftY) < eps * PET_GAZE_MAX_SHIFT_Y_PX
  )
}

/** Exponentially eases `current` toward `target` and snaps cleanly once converged. */
export function stepPetGaze(
  current: PetGazePose,
  target: PetGazePose,
  alpha: number = 0.2
): PetGazePose {
  const a = clampNumber(alpha, 0, 1)
  const next: PetGazePose = {
    pupilX: current.pupilX + (target.pupilX - current.pupilX) * a,
    pupilY: current.pupilY + (target.pupilY - current.pupilY) * a,
    tiltX: current.tiltX + (target.tiltX - current.tiltX) * a,
    tiltY: current.tiltY + (target.tiltY - current.tiltY) * a,
    shiftX: current.shiftX + (target.shiftX - current.shiftX) * a,
    shiftY: current.shiftY + (target.shiftY - current.shiftY) * a
  }
  if (isPetGazeConverged(next, target)) {
    return { ...target }
  }
  return next
}

export interface RawRectLike {
  left: number
  top: number
  right?: number
  bottom?: number
  width: number
  height: number
}

/**
 * Normalizes measured DOM rects into integer logical hit rects with a small
 * interactive cushion (default 2px), strictly clamped to the viewport.
 */
export function normalizePetHitRects(
  rawRects: ReadonlyArray<RawRectLike | null | undefined>,
  viewport: { width: number; height: number },
  cushion: number = PET_HIT_RECT_CUSHION_PX
): FloatingHitRect[] {
  const vw = Math.max(0, Math.round(viewport.width))
  const vh = Math.max(0, Math.round(viewport.height))
  if (vw <= 0 || vh <= 0) return []
  const pad = Math.max(0, cushion)
  const out: FloatingHitRect[] = []
  for (const r of rawRects) {
    if (!r) continue
    if (
      !Number.isFinite(r.left) ||
      !Number.isFinite(r.top) ||
      !Number.isFinite(r.width) ||
      !Number.isFinite(r.height)
    ) {
      continue
    }
    if (r.width <= 0 || r.height <= 0) continue
    const right = r.right ?? r.left + r.width
    const bottom = r.bottom ?? r.top + r.height
    const x1 = Math.max(0, Math.floor(r.left - pad))
    const y1 = Math.max(0, Math.floor(r.top - pad))
    const x2 = Math.min(vw, Math.ceil(right + pad))
    const y2 = Math.min(vh, Math.ceil(bottom + pad))
    const width = x2 - x1
    const height = y2 - y1
    if (width > 0 && height > 0) {
      out.push({ x: x1, y: y1, width, height })
    }
  }
  return out
}

export function arePetHitRectsEqual(
  a: ReadonlyArray<FloatingHitRect> | null | undefined,
  b: ReadonlyArray<FloatingHitRect> | null | undefined
): boolean {
  if (!a || !b) return a === b
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].x !== b[i].x ||
      a[i].y !== b[i].y ||
      a[i].width !== b[i].width ||
      a[i].height !== b[i].height
    ) {
      return false
    }
  }
  return true
}

/**
 * Deduplicating reporter for `window.se.window.setHitRects`.
 * Skips redundant IPC calls when measured logical rects are unchanged.
 */
export function createPetHitRectReporter(
  send: (rects: FloatingHitRect[]) => Promise<unknown> | unknown
) {
  let lastSent: FloatingHitRect[] | null = null

  function report(rects: FloatingHitRect[], opts?: { force?: boolean }): boolean {
    if (!opts?.force && arePetHitRectsEqual(lastSent, rects)) {
      return false
    }
    lastSent = rects.map((r) => ({ ...r }))
    try {
      void Promise.resolve(send(lastSent)).catch(() => {})
    } catch {
      // Ignore synchronous bridge errors on older hosts.
    }
    return true
  }

  function reset() {
    lastSent = null
  }

  return { report, reset }
}
