import type { BoardSession, CommanderConfig, ReasoningEffort } from './types'
import { basename, normalizeStateKey, shortId, stateInfo } from './utils'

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

const UUID_DIR_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_DIR_PATTERN = /^[0-9a-f]{16,}$/i
const SESSION_SLUG_PATTERN = /^session_([a-z0-9-]+?)_\d+_([0-9a-f]{4,})$/i
const PROMPT_TEMPLATE_PREFIX =
  /^(?:[#*\-\s>]*)(?:PURPOSE|TASK|FIND|SCOPE|CONTEXT|EXPECTED|CONSTRAINTS|OBJECTIVE|GOAL|BACKGROUND|PROMPT)\s*[:：]\s*/i
const GENERIC_SESSION_TITLES = new Set(['未命名会话', 'untitled', 'untitled session', 'new session', 'session'])

/** Detect ephemeral UUID / raw-hash workspace directories that clutter the sidebar. */
export function isTempUuidDir(path?: string | null): boolean {
  const base = basename(normPath(path))
  if (!base) return false
  return UUID_DIR_PATTERN.test(base) || HEX_DIR_PATTERN.test(base) || SESSION_SLUG_PATTERN.test(base)
}

/**
 * Strip prompt-template boilerplate (`PURPOSE:`, `TASK:`, leading markdown) and
 * collapse multiline blobs into one clean scannable summary line.
 */
export function cleanSummaryText(raw?: string | null, maxLen = 140): string {
  if (typeof raw !== 'string') return ''
  let text = raw.replace(/\r\n?/g, '\n').trim()
  if (!text) return ''
  // Take the first meaningful non-empty line, stripping template labels.
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  text = lines[0] ?? ''
  // Strip repeated template prefixes (e.g. "## PURPOSE: ...")
  for (let i = 0; i < 3; i += 1) {
    const stripped = text.replace(PROMPT_TEMPLATE_PREFIX, '').replace(/^[#*\->\s]+/, '').trim()
    if (stripped === text) break
    text = stripped
  }
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > maxLen) {
    return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
  }
  return text
}

/** Friendly fallback identifier derived from a session ID (never blank or identical). */
export function sessionFriendlyAlias(sessionId?: string | null): string {
  if (!sessionId) return '会话'
  const match = SESSION_SLUG_PATTERN.exec(sessionId.trim())
  if (match) {
    return `${match[1]} · ${match[2].slice(0, 4)}`
  }
  return `会话 #${shortId(sessionId).slice(0, 8)}`
}

export interface SessionDisplayInfo {
  title: string
  subtitle: string
  isFallback: boolean
}

/**
 * Resolve a meaningful, non-duplicative primary title and secondary subtitle for
 * a root or teammate session, eliminating generic "未命名会话" rows wherever possible.
 */
export function sessionDisplayInfo(session: BoardSession, subs: SubItem[] = []): SessionDisplayInfo {
  const explicitTitle = cleanSummaryText(session.title, 120)
  const hasExplicitTitle = explicitTitle.length > 0 && !GENERIC_SESSION_TITLES.has(explicitTitle.toLowerCase())
  const cleanedTask = cleanSummaryText(session.current_task, 140)
  const friendlyName = cleanSummaryText(session.friendly_name, 80)

  if (session.kind === 'teammate') {
    const title = friendlyName || (hasExplicitTitle ? explicitTitle : '') || sessionFriendlyAlias(session.session_id)
    const subtitle = cleanedTask && cleanedTask !== title ? cleanedTask : cleanSummaryText(session.output_tail, 120)
    return { title, subtitle: subtitle === title ? '' : subtitle, isFallback: !friendlyName && !hasExplicitTitle }
  }

  if (hasExplicitTitle) {
    const subtitle = cleanedTask && cleanedTask !== explicitTitle ? cleanedTask : ''
    return { title: explicitTitle, subtitle, isFallback: false }
  }

  if (cleanedTask) {
    return { title: cleanedTask, subtitle: '', isFallback: false }
  }

  if (friendlyName && !GENERIC_SESSION_TITLES.has(friendlyName.toLowerCase())) {
    return { title: friendlyName, subtitle: '', isFallback: false }
  }

  // Try deriving context from the most relevant sub-agent (active first, then latest).
  if (subs.length > 0) {
    const primarySub = subs.find((item) => isActive(item.session)) ?? subs[0]
    const subLabel =
      cleanSummaryText(primarySub.session.friendly_name, 60) ||
      cleanSummaryText(primarySub.session.title, 80) ||
      cleanSummaryText(primarySub.session.current_task, 80)
    if (subLabel) {
      const alias = sessionFriendlyAlias(session.session_id)
      return {
        title: `${subLabel}（${subs.length} 个子代理）`,
        subtitle: alias,
        isFallback: true
      }
    }
  }

  const tailSummary = cleanSummaryText(session.output_tail, 100)
  if (tailSummary) {
    return { title: tailSummary, subtitle: '', isFallback: true }
  }

  return {
    title: sessionFriendlyAlias(session.session_id),
    subtitle: '',
    isFallback: true
  }
}

export interface PartitionedSubAgents {
  active: SubItem[]
  history: SubItem[]
  failedHistory: number
}

/** Partition sub-agents into live/active rows (expanded by default) and idle/historical rows (collapsed by default). */
export function partitionSubAgents(subs: SubItem[]): PartitionedSubAgents {
  const active: SubItem[] = []
  const history: SubItem[] = []
  let failedHistory = 0
  for (const item of subs) {
    if (isActive(item.session)) {
      active.push(item)
    } else {
      history.push(item)
      if (stateInfo(item.session.state).tone === 'fail') {
        failedHistory += 1
      }
    }
  }
  return { active, history, failedHistory }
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
  isTemp: boolean
  displayLabel: string
}

export interface BoardGroup {
  path: string
  isProject: boolean
  isTemp: boolean
  displayLabel: string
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

const HUB_DIR_SUFFIX = '/.qin-code/hub'

/** True when `dir` is the commander anchor: the configured dir, else the neutral `~/.qin-code/hub`. */
export function isCommanderAnchorDir(dir: string | null | undefined, configuredDir?: string | null): boolean {
  const d = normPath(dir)
  if (!d) return false
  const want = normPath(configuredDir)
  return want ? d === want : d.endsWith(HUB_DIR_SUFFIX)
}

/**
 * Picks the Hub Commander card. Any session tagged `hub-commander` counts, including
 * project-scoped ones (e.g. a commander once started inside a repo), so liveness alone must
 * not decide: the last commander the user opened wins, then one anchored in the commander dir,
 * and only then live/active/recent.
 */
function commanderComparator(preferredId: string | null, anchorDir: string | null) {
  return (a: BoardCard, b: BoardCard): number => {
    if (preferredId) {
      const prefDiff = (b.root.session_id === preferredId ? 1 : 0) - (a.root.session_id === preferredId ? 1 : 0)
      if (prefDiff) return prefDiff
    }
    const anchorDiff =
      (isCommanderAnchorDir(b.dir, anchorDir) ? 1 : 0) - (isCommanderAnchorDir(a.dir, anchorDir) ? 1 : 0)
    if (anchorDiff) return anchorDiff
    return byCommanderPriority(a, b)
  }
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
  opts?: {
    filter?: 'active' | 'all'
    query?: string
    dir?: string | null
    projectPath?: string | null
    /** Last commander session the user opened; pinned as the Hub Commander. */
    commanderId?: string | null
    /** Configured commander working dir; null means the neutral `~/.qin-code/hub`. */
    commanderDir?: string | null
  }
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

  // Only commanders anchored in the commander dir (default `~/.qin-code/hub`) may own the
  // Hub Commander entry; project-scoped ones stay ordinary cards.
  const commanderCards = cards
    .filter((c) => c.isCommander && isCommanderAnchorDir(c.dir, o.commanderDir || null))
    .sort(commanderComparator(o.commanderId || null, o.commanderDir || null))
  const commander = commanderCards.length ? commanderCards[0] : null
  const regularCards = commander ? cards.filter((c) => c !== commander) : cards

  const project = normPath(o.projectPath)
  const dirMap = new Map<string, BoardDir>()
  const dirLatestCard = new Map<string, BoardCard>()
  regularCards.forEach((c) => {
    const prevBest = dirLatestCard.get(c.dir)
    if (!prevBest || (c.active ? 1 : 0) > (prevBest.active ? 1 : 0) || c.latest > prevBest.latest) {
      dirLatestCard.set(c.dir, c)
    }
    if (!dirMap.has(c.dir)) {
      const isProj = !!project && c.dir === project
      const temp = !isProj && isTempUuidDir(c.dir)
      dirMap.set(c.dir, {
        path: c.dir,
        active: 0,
        total: 0,
        latest: 0,
        isProject: isProj,
        isTemp: temp,
        displayLabel: c.dir ? basename(c.dir) : '未知目录'
      })
    }
    const d = dirMap.get(c.dir)!
    d.total += 1
    if (c.active) d.active += 1
    d.latest = Math.max(d.latest, c.latest)
  })

  // Give temp UUID directories a readable label derived from their latest session title.
  dirMap.forEach((d, dirPath) => {
    if (!d.isTemp) return
    const shortTag = basename(dirPath).slice(0, 8)
    const best = dirLatestCard.get(dirPath)
    if (best) {
      const info = sessionDisplayInfo(best.root, best.subs)
      if (!info.isFallback && info.title) {
        d.displayLabel = `${cleanSummaryText(info.title, 20)} (${shortTag})`
        return
      }
    }
    d.displayLabel = `临时 #${shortTag}`
  })

  const dirs = Array.from(dirMap.values()).sort(
    (a, b) =>
      Number(b.isProject) - Number(a.isProject) ||
      Number(a.isTemp) - Number(b.isTemp) ||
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
    if (!groupMap.has(c.dir)) {
      const meta = dirMap.get(c.dir)
      groupMap.set(c.dir, {
        path: c.dir,
        isProject: !!project && c.dir === project,
        isTemp: meta?.isTemp ?? isTempUuidDir(c.dir),
        displayLabel: meta?.displayLabel ?? (c.dir ? basename(c.dir) : '未知目录'),
        cards: []
      })
    }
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
