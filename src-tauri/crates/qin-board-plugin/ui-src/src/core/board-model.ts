import type { BoardSession, CommanderConfig, ReasoningEffort } from './types'
import { normalizeStateKey, stateInfo } from './utils'

const ACTIVE_STATES = new Set([
  'streaming',
  'generating',
  'running',
  'processing',
  'thinking',
  'active',
  'in_progress',
  'working',
  'busy',
  'background',
  'background_running',
  'bg',
  'bg_running',
  'tool_running',
  'running_tool',
  'waiting',
  'waiting_permission',
  'permission',
  'awaiting_permission',
  'blocked',
  'queued',
  'spawned',
  'waiting_capacity',
  'running_stale',
  'stalled',
  'retrying',
  'rate_limited',
  'compacting',
  'reloading'
])
const VALID_EFFORTS = new Set<ReasoningEffort>([
  'default',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
])

export const DEFAULT_COMMANDER_CONFIG: CommanderConfig = {
  title: 'Hub Commander',
  model: null,
  reasoningEffort: 'default',
  permissionMode: 'auto',
  workingDir: null
}

export function normalizeCommanderConfig(raw: unknown): CommanderConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_COMMANDER_CONFIG }
  const r = raw as Record<string, unknown>
  const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim() : DEFAULT_COMMANDER_CONFIG.title
  const model = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : null
  const eff =
    typeof r.reasoningEffort === 'string' && VALID_EFFORTS.has(r.reasoningEffort as ReasoningEffort)
      ? (r.reasoningEffort as ReasoningEffort)
      : 'default'
  const permissionMode = r.permissionMode === 'ask' ? 'ask' : 'auto'
  const workingDir = typeof r.workingDir === 'string' && r.workingDir.trim() ? r.workingDir.trim() : null
  return { title, model, reasoningEffort: eff, permissionMode, workingDir }
}

export const isActive = (s?: BoardSession | null): boolean => {
  if (!s) return false
  const key = normalizeStateKey(s.state)
  if (ACTIVE_STATES.has(key)) return true
  const tone = stateInfo(s.state).tone
  return tone === 'run' || tone === 'wait'
}
export const lastActive = (s?: BoardSession | null): number =>
  s && Number.isFinite(s.last_active_ms) ? (s.last_active_ms as number) : 0
export const normPath = (p?: string | null): string =>
  typeof p === 'string' ? p.replace(/[\\/]+$/, '') || p.slice(0, 1) : ''

export const isCommander = (s?: BoardSession | null): boolean =>
  !!(s && (s.is_commander === true || s.role === 'hub-commander'))

export const shouldKeepHeadlessOnDetach = (s?: BoardSession | null): boolean =>
  !!(s && (isCommander(s) || s.managed_headless === true || s.is_headless === true))

export interface SessionPresence {
  kind: 'attached' | 'headless' | 'live' | 'offline'
  label: string
}

export function sessionPresence(s?: BoardSession | null): SessionPresence {
  if (!s || !s.live) return { kind: 'offline', label: '离线历史' }
  const attached = Number(s.attached_clients) || 0
  if (attached > 0) return { kind: 'attached', label: '前端在线' }
  if (s.managed_headless === true || s.is_headless === true) return { kind: 'headless', label: '无头托管' }
  return { kind: 'live', label: '在线' }
}

export interface SubItem {
  session: BoardSession
  depth: number
}

export interface BoardCard {
  root: BoardSession
  subs: SubItem[]
  active: boolean
  latest: number
  dir: string
  isCommander: boolean
}

export interface BoardDir {
  path: string
  active: number
  total: number
  latest: number
  isProject: boolean
}

export interface BoardGroup {
  path: string
  isProject: boolean
  cards: BoardCard[]
}

export interface BoardModel {
  commander: BoardCard | null
  dirs: BoardDir[]
  groups: BoardGroup[]
  selected: string | null
  totals: { active: number; total: number }
  shown: number
  empty: 'none' | 'filtered' | null
}

function byActivity(a: BoardSession, b: BoardSession): number {
  const d = (isActive(b) ? 1 : 0) - (isActive(a) ? 1 : 0)
  return d || lastActive(b) - lastActive(a)
}

function byCommanderPriority(a: BoardCard, b: BoardCard): number {
  const liveDiff = (b.root.live ? 1 : 0) - (a.root.live ? 1 : 0)
  if (liveDiff) return liveDiff
  const activeDiff = (b.active ? 1 : 0) - (a.active ? 1 : 0)
  if (activeDiff) return activeDiff
  return b.latest - a.latest
}

function haystack(s: BoardSession): string {
  return [s.title, s.working_dir, s.current_task, s.friendly_name, s.role, s.model, s.session_id]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join('\n')
    .toLowerCase()
}

export function buildModel(
  sessions: BoardSession[] | null | undefined,
  opts?: { filter?: 'active' | 'all'; query?: string; dir?: string | null; projectPath?: string | null }
): BoardModel {
  const o = opts || {}
  const list = (Array.isArray(sessions) ? sessions : []).filter((s) => s && typeof s.session_id === 'string')
  const byId = new Map(list.map((s) => [s.session_id, s]))
  const kids = new Map<string, BoardSession[]>()
  list.forEach((s) => {
    const parent = s.kind === 'teammate' ? s.parent_session_id : null
    if (parent && parent !== s.session_id && byId.has(parent)) {
      if (!kids.has(parent)) kids.set(parent, [])
      kids.get(parent)!.push(s)
    }
  })
  const roots = list.filter(
    (s) => !(s.kind === 'teammate' && s.parent_session_id && s.parent_session_id !== s.session_id && byId.has(s.parent_session_id))
  )

  const seen = new Set<string>()
  function descend(id: string, depth: number, out: SubItem[]): SubItem[] {
    const children = (kids.get(id) || []).slice().sort(byActivity)
    children.forEach((c) => {
      if (seen.has(c.session_id)) return
      seen.add(c.session_id)
      out.push({ session: c, depth: Math.min(depth, 3) })
      descend(c.session_id, depth + 1, out)
    })
    return out
  }

  const cards: BoardCard[] = roots.map((r) => {
    seen.add(r.session_id)
    const subs = descend(r.session_id, 1, [])
    const active = isActive(r) || subs.some((x) => isActive(x.session))
    const latest = Math.max(lastActive(r), ...subs.map((x) => lastActive(x.session)))
    return { root: r, subs, active, latest, dir: normPath(r.working_dir), isCommander: isCommander(r) }
  })

  const commanderCards = cards.filter((c) => c.isCommander).sort(byCommanderPriority)
  const commander = commanderCards.length ? commanderCards[0] : null
  const regularCards = commander ? cards.filter((c) => c !== commander) : cards

  const project = normPath(o.projectPath)
  const dirMap = new Map<string, BoardDir>()
  regularCards.forEach((c) => {
    if (!dirMap.has(c.dir)) {
      dirMap.set(c.dir, { path: c.dir, active: 0, total: 0, latest: 0, isProject: !!project && c.dir === project })
    }
    const d = dirMap.get(c.dir)!
    d.total += 1
    if (c.active) d.active += 1
    d.latest = Math.max(d.latest, c.latest)
  })
  const dirs = Array.from(dirMap.values()).sort(
    (a, b) =>
      Number(b.isProject) - Number(a.isProject) ||
      Number(b.active > 0) - Number(a.active > 0) ||
      b.latest - a.latest ||
      a.path.localeCompare(b.path)
  )

  const selectedDir = o.dir != null && dirMap.has(normPath(o.dir)) ? normPath(o.dir) : null
  const query = String(o.query || '').trim().toLowerCase()
  const terms = query ? query.split(/\s+/) : []
  const visible = regularCards.filter((c) => {
    if (selectedDir != null && c.dir !== selectedDir) return false
    if (o.filter === 'active' && !c.active) return false
    if (!terms.length) return true
    const text = `${haystack(c.root)}\n${c.subs.map((x) => haystack(x.session)).join('\n')}`
    return terms.every((t) => text.includes(t))
  })
  visible.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || b.latest - a.latest)

  const groupMap = new Map<string, BoardGroup>()
  visible.forEach((c) => {
    if (!groupMap.has(c.dir)) groupMap.set(c.dir, { path: c.dir, isProject: !!project && c.dir === project, cards: [] })
    groupMap.get(c.dir)!.cards.push(c)
  })
  const order = new Map(dirs.map((d, i) => [d.path, i]))
  const groups = Array.from(groupMap.values()).sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0))

  return {
    commander,
    dirs,
    groups,
    selected: selectedDir,
    totals: { active: regularCards.filter((c) => c.active).length, total: regularCards.length },
    shown: visible.length,
    empty: regularCards.length === 0 ? (commander ? null : 'none') : visible.length === 0 ? 'filtered' : null
  }
}

export function projectDir(dirs: BoardDir[], projectPath?: string | null): string | null {
  const p = normPath(projectPath)
  if (!p) return null
  const exact = dirs.find((d) => d.path === p)
  if (exact) return exact.path
  const inside = dirs.filter((d) => d.path.startsWith(`${p}/`)).sort((a, b) => b.latest - a.latest)[0]
  return inside ? inside.path : null
}
