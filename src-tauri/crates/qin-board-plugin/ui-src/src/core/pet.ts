import type { BoardSession } from './types'

export type PetStyleId = 'pixel-cat' | 'mini-mecha' | 'shiba-butler' | 'neon-orb' | 'cyber-fox'
export type PetState = 'idle' | 'thinking' | 'busy' | 'alert' | 'celebrate'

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

export function petStyleMeta(style: PetStyleId): PetStyleMeta {
  return PET_STYLES.find((s) => s.id === style) || PET_STYLES[0]
}

export function petStateMeta(state: PetState): PetStateMeta {
  return PET_STATES.find((s) => s.id === state) || PET_STATES[0]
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
  /** The Hub Commander root session (strictly ignores non-commander & subagent sessions). */
  commander: BoardSession | null
  /** Live pending permission approvals on the Hub Commander. */
  pendingPermissions: number
  /** Live pending interactive ask prompts on the Hub Commander. */
  pendingAsks: number
  /** Active background tasks owned by the Hub Commander. */
  activeBgTasks: number
  /** Live busy/streaming flag when attached to the Hub Commander. */
  liveBusy?: boolean
  /** Timestamp (ms) of the last main Hub Commander turn completion (triggers brief celebrate window). */
  lastCompletedAtMs?: number | null
  /** Optional one-line summary for P0 alert or completion bubble. */
  alertSummary?: string | null
  celebrateSummary?: string | null
  nowMs?: number
}

export interface ResolvedPetStatus {
  state: PetState
  bubble: string | null
  urgent: boolean
}

export const CELEBRATE_WINDOW_MS = 12_000

const BUSY_RE = /generat|stream|think|tool|running|busy|working|processing/i
const WAIT_RE = /wait|ask|permission|approval|block/i

/**
 * Pure Hub-Commander-only pet state machine.
 * Priority order:
 * 1. `alert`: pending permission/ask or waiting state on the Hub Commander (P0 bubble).
 * 2. `busy`: active background tasks dispatched by the Hub Commander.
 * 3. `thinking`: Hub Commander is actively streaming/thinking/running tools.
 * 4. `celebrate`: within `CELEBRATE_WINDOW_MS` after a main Hub Commander turn completes.
 * 5. `idle`: peaceful napping state.
 */
export function resolveCommanderPetState(snap: CommanderPetSnapshot): ResolvedPetStatus {
  const now = snap.nowMs ?? Date.now()
  const cmd = snap.commander

  const waiting =
    snap.pendingPermissions > 0 ||
    snap.pendingAsks > 0 ||
    (!!cmd && WAIT_RE.test(cmd.state || ''))

  if (waiting) {
    const count = snap.pendingPermissions + snap.pendingAsks
    const defaultMsg =
      snap.pendingPermissions > 0
        ? `总控有 ${snap.pendingPermissions} 项审批待确认`
        : snap.pendingAsks > 0
          ? `总控有 ${snap.pendingAsks} 个问题等你拍板`
          : count > 0
            ? `总控有 ${count} 项待确认`
            : '总控正在等待你拍板'
    return {
      state: 'alert',
      bubble: snap.alertSummary?.trim() || defaultMsg,
      urgent: true
    }
  }

  if (snap.activeBgTasks > 0 || (cmd && /background|dispatch/i.test(cmd.state || ''))) {
    const label =
      snap.activeBgTasks > 0
        ? `总控派发中 · ${snap.activeBgTasks} 个后台任务`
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
