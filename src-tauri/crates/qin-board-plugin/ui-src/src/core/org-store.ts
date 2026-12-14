import { useSyncExternalStore } from 'react'
import { CONTROL_CHAN, isUpgradeError, type ApiClient } from './api'
import type { Transport } from './transport'
import type {
  AutoAttachTier,
  BoardReply,
  BoardSession,
  OrgActionQueueItem,
  OrgActionResolvedFrame,
  OrgNodeDriver,
  OrgTopologyDeltaFrame,
  OrgTopologyEdge,
  OrgTopologyNode,
  OrgTopologySnapshotFrame,
  OrgTopologyUnit,
  ResolveOrgActionRequest,
  TodoItem
} from './types'
import { basename, errorMessage, shortId } from './utils'

export type OrgSyncStatus = 'idle' | 'subscribing' | 'ready' | 'resyncing' | 'unsupported' | 'error'

export interface OrgTopologyState {
  status: OrgSyncStatus
  hasSnapshot: boolean
  error: string | null
  rev: number
  generatedAtMs: number
  units: OrgTopologyUnit[]
  nodes: OrgTopologyNode[]
  edges: OrgTopologyEdge[]
  actionQueue: OrgActionQueueItem[]
  resolvingActionIds: string[]
}

export interface RepoLeaseInfo {
  repoRoot: string
  repoName: string
  domain: string | null
  officerId: string | null
  state: string
}

export interface OrgTreeNode {
  node: OrgTopologyNode
  depth: number
  children: OrgTreeNode[]
  lease: RepoLeaseInfo | null
  pendingActionCount: number
}

export interface OrgTreeProjection {
  commandRoots: OrgTreeNode[]
  manualTerminals: OrgTreeNode[]
  nodeById: Map<string, OrgTopologyNode>
  leaseByOfficerSid: Map<string, RepoLeaseInfo>
}

export interface BlackboardMemberView {
  edgeId: string
  sessionId: string
  seq: number
  state: string
}

export interface BlackboardGroup {
  key: string
  boardKey: string
  ownerSid: string
  visibility: 'blind' | 'open'
  round: number
  maxRounds: number
  state: string
  members: BlackboardMemberView[]
}

export interface TodoTreeNode {
  item: TodoItem
  key: string
  depth: number
  children: TodoTreeNode[]
}

export interface OrgSummary {
  runningCount: number
  externalCount: number
  pendingActionCount: number
  blockedCount: number
  dirtyContentionCount: number
  activeNodeNames: string[]
  oldestActionAgeMs: number | null
  agingTone: 'normal' | 'warm' | 'urgent'
}

export interface AutoAttachBadgeMeta {
  tier: AutoAttachTier
  symbol: string
  label: string
  tone: 'idle' | 'info' | 'warn' | 'run' | 'detached'
}

export interface NodeDriverBadgeMeta {
  driver: OrgNodeDriver
  label: string
  tone: 'lead' | 'managed' | 'human'
}

export interface OrgTopologyStore {
  getState: () => OrgTopologyState
  subscribe: (listener: () => void) => () => void
  start: () => void
  resync: (reason?: string) => Promise<void>
  applyFrame: (frame: Record<string, unknown> | null | undefined) => void
  resolveAction: (
    req: ResolveOrgActionRequest,
    opts?: { activeSessionId?: string | null; activeWorkingDir?: string | null }
  ) => Promise<OrgActionResolvedFrame>
  dispose: () => void
}

const INITIAL_STATE: OrgTopologyState = {
  status: 'idle',
  hasSnapshot: false,
  error: null,
  rev: 0,
  generatedAtMs: 0,
  units: [],
  nodes: [],
  edges: [],
  actionQueue: [],
  resolvingActionIds: []
}

const UNIT_KIND_ORDER: Record<string, number> = {
  headquarters: 0,
  repo: 1,
  adhoc: 2
}

const TIER_ORDER: Record<string, number> = {
  L0_Commander: 0,
  L1_Officer: 1,
  L2_Subagent: 2,
  Manual_Terminal: 3
}

const TODO_STATUS_ORDER: Record<string, number> = {
  in_progress: 0,
  pending: 1,
  completed: 2,
  cancelled: 3
}

export function normalizeAutoAttachTier(raw?: string | null): AutoAttachTier | null {
  if (!raw || typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  switch (key) {
    case 'silent_cold':
    case 'silentcold':
      return 'SilentCold'
    case 'auto_observe':
    case 'autoobserve':
      return 'AutoObserve'
    case 'auto_assist':
    case 'autoassist':
      return 'AutoAssist'
    case 'auto_managed':
    case 'automanaged':
      return 'AutoManaged'
    case 'user_detached':
    case 'userdetached':
      return 'UserDetached'
    default:
      return null
  }
}

export function autoAttachBadgeMeta(raw?: string | null): AutoAttachBadgeMeta | null {
  const tier = normalizeAutoAttachTier(raw)
  if (!tier) return null
  switch (tier) {
    case 'SilentCold':
      // Plan B removes SilentCold noise badges completely.
      return null
    case 'AutoObserve':
      return { tier, symbol: '◉', label: 'AutoObserve', tone: 'info' }
    case 'AutoAssist':
      return { tier, symbol: '◐', label: 'AutoAssist', tone: 'warn' }
    case 'AutoManaged':
      return { tier, symbol: '●', label: 'AutoManaged', tone: 'run' }
    case 'UserDetached':
      return { tier, symbol: '⊘', label: 'UserDetached', tone: 'detached' }
  }
}

export function nodeDriverBadgeMeta(
  driver?: string | null,
  isUnitLead?: boolean
): NodeDriverBadgeMeta | null {
  const key = typeof driver === 'string' ? driver.trim().toLowerCase() : ''
  if (key === 'unit_lead' || isUnitLead) {
    return { driver: 'unit_lead', label: '单位主窗', tone: 'lead' }
  }
  if (key === 'commander_managed') {
    return { driver: 'commander_managed', label: '总控托管', tone: 'managed' }
  }
  if (key === 'human') {
    return { driver: 'human', label: '人驾驶', tone: 'human' }
  }
  return null
}

export function nodeOriginLabel(origin?: string | null): string | null {
  const key = typeof origin === 'string' ? origin.trim().toLowerCase() : ''
  if (key === 'human') return '人类开启'
  if (key === 'commander') return '总控派发'
  if (key === 'subagent') return '子代理派生'
  return null
}

export function nodeDisplayName(
  node: Pick<OrgTopologyNode, 'session_id' | 'title' | 'role' | 'tier' | 'cwd'> | null | undefined,
  fallbackId?: string
): string {
  if (!node) return fallbackId ? shortId(fallbackId) : '未命名节点'
  if (node.title && node.title.trim()) return node.title.trim()
  if (node.role && node.role.trim()) return node.role.trim()
  if (node.tier === 'L0_Commander') return 'Hub 总控'
  if (node.cwd && node.cwd.trim()) return basename(node.cwd)
  return shortId(node.session_id)
}

export function formatElapsedMs(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return ''
  const secs = Math.floor(ms / 1000)
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`
}

export function formatAgingBadge(
  createdAtMs: number,
  nowMs = Date.now()
): { label: string; ageMs: number; tone: 'normal' | 'warm' | 'urgent' } {
  const ageMs = Math.max(0, nowMs - (Number.isFinite(createdAtMs) ? createdAtMs : nowMs))
  const tone: 'normal' | 'warm' | 'urgent' =
    ageMs >= 3 * 60 * 1000 ? 'urgent' : ageMs >= 60 * 1000 ? 'warm' : 'normal'
  const label = ageMs < 10_000 ? '刚刚' : formatElapsedMs(ageMs)
  return { label, ageMs, tone }
}

export function actionRequestedBudget(item: OrgActionQueueItem): {
  toolSteps?: number
  stallMinutes?: number
} {
  const steps =
    typeof item.requested_tool_steps === 'number' && Number.isFinite(item.requested_tool_steps)
      ? item.requested_tool_steps
      : typeof item.requested_budget?.tool_steps === 'number' &&
          Number.isFinite(item.requested_budget.tool_steps)
        ? item.requested_budget.tool_steps
        : undefined
  const mins =
    typeof item.requested_stall_minutes === 'number' && Number.isFinite(item.requested_stall_minutes)
      ? item.requested_stall_minutes
      : typeof item.requested_budget?.stall_minutes === 'number' &&
          Number.isFinite(item.requested_budget.stall_minutes)
        ? item.requested_budget.stall_minutes
        : undefined
  return { toolSteps: steps, stallMinutes: mins }
}

function edgeSeq(edge: OrgTopologyEdge): number {
  if (typeof edge.seq === 'number' && Number.isFinite(edge.seq)) return edge.seq
  const legacyOrder = (edge as unknown as { order?: unknown }).order
  return typeof legacyOrder === 'number' && Number.isFinite(legacyOrder) ? legacyOrder : 0
}

function normalizeUnit(raw: OrgTopologyUnit): OrgTopologyUnit {
  const unitKey = String(raw.unit_key || '').trim()
  const kind = typeof raw.kind === 'string' && raw.kind ? raw.kind : unitKey === 'hq' ? 'headquarters' : unitKey === 'adhoc' ? 'adhoc' : 'repo'
  const repoRoot = typeof raw.repo_root === 'string' && raw.repo_root.trim() ? raw.repo_root.trim() : undefined
  const leadSid =
    typeof raw.lead_session_id === 'string' && raw.lead_session_id.trim()
      ? raw.lead_session_id.trim()
      : undefined
  const label =
    typeof raw.label === 'string' && raw.label.trim()
      ? raw.label.trim()
      : kind === 'headquarters'
        ? 'Hub Commander'
        : kind === 'adhoc'
          ? '独立终端'
          : repoRoot
            ? basename(repoRoot) || repoRoot
            : unitKey
  return {
    unit_key: unitKey,
    label,
    kind,
    ...(repoRoot ? { repo_root: repoRoot } : {}),
    ...(leadSid ? { lead_session_id: leadSid } : {}),
    active_count: Number.isFinite(raw.active_count) ? Math.max(0, Math.floor(raw.active_count)) : 0,
    total_count: Number.isFinite(raw.total_count) ? Math.max(0, Math.floor(raw.total_count)) : 0
  }
}

function sortUnitsDeterministic(units: OrgTopologyUnit[]): OrgTopologyUnit[] {
  return units.slice().sort((a, b) => {
    const ka = UNIT_KIND_ORDER[a.kind] ?? 9
    const kb = UNIT_KIND_ORDER[b.kind] ?? 9
    if (ka !== kb) return ka - kb
    return a.label.localeCompare(b.label) || a.unit_key.localeCompare(b.unit_key)
  })
}

function normalizeNode(raw: OrgTopologyNode): OrgTopologyNode {
  const unitKey = typeof raw.unit_key === 'string' && raw.unit_key.trim() ? raw.unit_key.trim() : undefined
  const origin = typeof raw.origin === 'string' && raw.origin.trim() ? raw.origin.trim() : undefined
  const spawnedBy = typeof raw.spawned_by === 'string' && raw.spawned_by.trim() ? raw.spawned_by.trim() : undefined
  const driver = typeof raw.driver === 'string' && raw.driver.trim() ? raw.driver.trim() : undefined
  return {
    session_id: String(raw.session_id || ''),
    parent_session_id: typeof raw.parent_session_id === 'string' && raw.parent_session_id ? raw.parent_session_id : null,
    tier: typeof raw.tier === 'string' && raw.tier ? raw.tier : 'Manual_Terminal',
    state: typeof raw.state === 'string' && raw.state ? raw.state : 'idle',
    title: typeof raw.title === 'string' ? raw.title : null,
    role: typeof raw.role === 'string' ? raw.role : null,
    model: typeof raw.model === 'string' ? raw.model : null,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
    todos_done: Number.isFinite(raw.todos_done) ? Math.max(0, Math.floor(raw.todos_done)) : 0,
    todos_total: Number.isFinite(raw.todos_total) ? Math.max(0, Math.floor(raw.todos_total)) : 0,
    active_task: typeof raw.active_task === 'string' ? raw.active_task : null,
    elapsed_ms: typeof raw.elapsed_ms === 'number' && Number.isFinite(raw.elapsed_ms) ? raw.elapsed_ms : null,
    budget_pct:
      typeof raw.budget_pct === 'number' && Number.isFinite(raw.budget_pct)
        ? Math.max(0, Math.min(100, raw.budget_pct))
        : null,
    escalation_tier: typeof raw.escalation_tier === 'string' ? raw.escalation_tier : null,
    shared_dirty_contention: Boolean(raw.shared_dirty_contention),
    attached_clients: Number.isFinite(raw.attached_clients) ? Math.max(0, Math.floor(raw.attached_clients)) : 0,
    output_tail: typeof raw.output_tail === 'string' ? raw.output_tail : null,
    ...(unitKey ? { unit_key: unitKey } : {}),
    ...(origin ? { origin } : {}),
    ...(spawnedBy ? { spawned_by: spawnedBy } : {}),
    ...(driver ? { driver } : {})
  }
}

function normalizeEdge(raw: OrgTopologyEdge): OrgTopologyEdge {
  return {
    edge_id: String(raw.edge_id || ''),
    kind: typeof raw.kind === 'string' ? raw.kind : '',
    from_sid: String(raw.from_sid || ''),
    to_sid: String(raw.to_sid || ''),
    seq: edgeSeq(raw),
    state: typeof raw.state === 'string' ? raw.state : 'active',
    meta: raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {}
  }
}

function normalizeAction(raw: OrgActionQueueItem): OrgActionQueueItem {
  return {
    action_id: String(raw.action_id || ''),
    kind: typeof raw.kind === 'string' ? raw.kind : 'permission',
    session_id: String(raw.session_id || ''),
    parent_session_id: typeof raw.parent_session_id === 'string' && raw.parent_session_id ? raw.parent_session_id : null,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    tool_name: typeof raw.tool_name === 'string' ? raw.tool_name : null,
    ...(typeof raw.requested_tool_steps === 'number' ? { requested_tool_steps: raw.requested_tool_steps } : {}),
    ...(typeof raw.requested_stall_minutes === 'number'
      ? { requested_stall_minutes: raw.requested_stall_minutes }
      : {}),
    ...(raw.requested_budget ? { requested_budget: raw.requested_budget } : {}),
    ...(Array.isArray(raw.questions) ? { questions: raw.questions } : {}),
    created_at_ms: Number.isFinite(raw.created_at_ms) ? raw.created_at_ms : 0
  }
}

function sortActionsStable(items: OrgActionQueueItem[]): OrgActionQueueItem[] {
  return items
    .slice()
    .sort((a, b) => a.created_at_ms - b.created_at_ms || a.action_id.localeCompare(b.action_id))
}

export function applyOrgSnapshot(
  prev: OrgTopologyState,
  snap: OrgTopologySnapshotFrame
): OrgTopologyState {
  const units = sortUnitsDeterministic(
    (Array.isArray(snap.units) ? snap.units : [])
      .map(normalizeUnit)
      .filter((u) => u.unit_key.length > 0)
  )
  const nodes = (Array.isArray(snap.nodes) ? snap.nodes : [])
    .map(normalizeNode)
    .filter((n) => n.session_id.length > 0)
  const edges = (Array.isArray(snap.edges) ? snap.edges : [])
    .map(normalizeEdge)
    .filter((e) => e.edge_id.length > 0)
  const actionQueue = sortActionsStable(
    (Array.isArray(snap.action_queue) ? snap.action_queue : [])
      .map(normalizeAction)
      .filter((a) => a.action_id.length > 0)
  )
  const activeActionIds = new Set(actionQueue.map((a) => a.action_id))
  const resolvingActionIds = prev.resolvingActionIds.filter((id) => activeActionIds.has(id))
  return {
    status: 'ready',
    hasSnapshot: true,
    error: null,
    rev: Number.isFinite(snap.rev) ? snap.rev : 0,
    generatedAtMs: Number.isFinite(snap.generated_at_ms) ? snap.generated_at_ms : Date.now(),
    units,
    nodes,
    edges,
    actionQueue,
    resolvingActionIds
  }
}

export function applyOrgDelta(
  prev: OrgTopologyState,
  delta: OrgTopologyDeltaFrame
): { next: OrgTopologyState; needsResync: boolean; applied: boolean } {
  const nextRev = Number.isFinite(delta.rev) ? delta.rev : 0
  const baseRev = Number.isFinite(delta.base_rev) ? delta.base_rev : 0

  // Cannot apply a delta before the initial snapshot has established a baseline.
  if (!prev.hasSnapshot) {
    return { next: prev, needsResync: true, applied: false }
  }
  // Ignore stale or already-applied revisions idempotently.
  if (nextRev > 0 && nextRev <= prev.rev) {
    return { next: prev, needsResync: false, applied: false }
  }
  // Revision gap: keep last known consistent snapshot and request resync.
  if (baseRev !== prev.rev) {
    return { next: prev, needsResync: true, applied: false }
  }

  const unitMap = new Map<string, OrgTopologyUnit>()
  for (const u of prev.units || []) unitMap.set(u.unit_key, u)
  for (const key of delta.remove_unit_keys || []) unitMap.delete(key)
  for (const raw of delta.upsert_units || []) {
    const u = normalizeUnit(raw)
    if (u.unit_key) unitMap.set(u.unit_key, u)
  }

  const nodeMap = new Map<string, OrgTopologyNode>()
  for (const n of prev.nodes) nodeMap.set(n.session_id, n)
  for (const id of delta.remove_node_ids || []) nodeMap.delete(id)
  for (const raw of delta.upsert_nodes || []) {
    const n = normalizeNode(raw)
    if (n.session_id) nodeMap.set(n.session_id, n)
  }

  const edgeMap = new Map<string, OrgTopologyEdge>()
  for (const e of prev.edges) edgeMap.set(e.edge_id, e)
  for (const id of delta.remove_edge_ids || []) edgeMap.delete(id)
  for (const raw of delta.upsert_edges || []) {
    const e = normalizeEdge(raw)
    if (e.edge_id) edgeMap.set(e.edge_id, e)
  }

  const actionMap = new Map<string, OrgActionQueueItem>()
  for (const a of prev.actionQueue) actionMap.set(a.action_id, a)
  for (const id of delta.remove_action_ids || []) actionMap.delete(id)
  for (const raw of delta.upsert_actions || []) {
    const a = normalizeAction(raw)
    if (a.action_id) actionMap.set(a.action_id, a)
  }

  const actionQueue = sortActionsStable(Array.from(actionMap.values()))
  const activeActionIds = new Set(actionMap.keys())
  const resolvingActionIds = prev.resolvingActionIds.filter((id) => activeActionIds.has(id))

  return {
    next: {
      status: 'ready',
      hasSnapshot: true,
      error: null,
      rev: nextRev,
      generatedAtMs: Number.isFinite(delta.generated_at_ms) ? delta.generated_at_ms : prev.generatedAtMs,
      units: sortUnitsDeterministic(Array.from(unitMap.values())),
      nodes: Array.from(nodeMap.values()),
      edges: Array.from(edgeMap.values()),
      actionQueue,
      resolvingActionIds
    },
    needsResync: false,
    applied: true
  }
}

export function buildOrgTree(
  nodes: OrgTopologyNode[],
  edges: OrgTopologyEdge[],
  actionQueue: OrgActionQueueItem[] = []
): OrgTreeProjection {
  const nodeById = new Map<string, OrgTopologyNode>()
  for (const n of nodes) nodeById.set(n.session_id, n)

  const pendingCountBySid = new Map<string, number>()
  for (const act of actionQueue) {
    pendingCountBySid.set(act.session_id, (pendingCountBySid.get(act.session_id) || 0) + 1)
  }

  const leaseByOfficerSid = new Map<string, RepoLeaseInfo>()
  for (const e of edges) {
    if (e.kind !== 'repo_lease') continue
    const repoRoot =
      (typeof e.meta?.repo_root === 'string' && e.meta.repo_root) ||
      (e.from_sid.startsWith('repo:') ? e.from_sid.slice(5) : e.from_sid)
    leaseByOfficerSid.set(e.to_sid, {
      repoRoot,
      repoName: basename(repoRoot) || repoRoot,
      domain: typeof e.meta?.domain === 'string' ? e.meta.domain : null,
      officerId: typeof e.meta?.officer_id === 'string' ? e.meta.officer_id : null,
      state: e.state
    })
  }

  const createsCycle = (nodeId: string, parentId: string): boolean => {
    let cur: string | null = parentId
    const seen = new Set<string>([nodeId])
    while (cur) {
      if (seen.has(cur)) return true
      seen.add(cur)
      const parent = nodeById.get(cur)
      cur = parent?.parent_session_id || null
    }
    return false
  }

  const commandNodes: OrgTopologyNode[] = []
  const manualNodes: OrgTopologyNode[] = []
  for (const n of nodes) {
    const hasValidParent = Boolean(
      n.parent_session_id &&
        n.parent_session_id !== n.session_id &&
        nodeById.has(n.parent_session_id) &&
        !createsCycle(n.session_id, n.parent_session_id)
    )
    if (n.tier === 'Manual_Terminal' && !hasValidParent) manualNodes.push(n)
    else commandNodes.push(n)
  }

  // Stable sort prevents row jitter while streaming.
  const compareCommand = (a: OrgTopologyNode, b: OrgTopologyNode): number => {
    const ta = TIER_ORDER[a.tier] ?? 9
    const tb = TIER_ORDER[b.tier] ?? 9
    if (ta !== tb) return ta - tb
    return a.session_id.localeCompare(b.session_id)
  }

  commandNodes.sort(compareCommand)
  const primaryCommander = commandNodes.find((n) => n.tier === 'L0_Commander') || null

  const childrenByParent = new Map<string, OrgTopologyNode[]>()
  const rootNodes: OrgTopologyNode[] = []

  for (const n of commandNodes) {
    let parentId = n.spawned_by || n.parent_session_id
    // Only synthesize an L1 -> L0 parent link for legacy servers that omit Plan B `origin`/`unit_key`.
    // Under Plan B, human-opened seats (`origin === 'human'` without `spawned_by`) NEVER get a fake L0 link.
    if (
      !parentId &&
      n.tier === 'L1_Officer' &&
      n.origin !== 'human' &&
      !n.unit_key &&
      primaryCommander &&
      primaryCommander.session_id !== n.session_id
    ) {
      parentId = primaryCommander.session_id
    }
    if (parentId && parentId !== n.session_id && nodeById.has(parentId) && !createsCycle(n.session_id, parentId)) {
      const list = childrenByParent.get(parentId) || []
      list.push(n)
      childrenByParent.set(parentId, list)
    } else {
      rootNodes.push(n)
    }
  }

  const buildBranch = (node: OrgTopologyNode, depth: number): OrgTreeNode => {
    const kids = (childrenByParent.get(node.session_id) || []).slice().sort(compareCommand)
    return {
      node,
      depth,
      lease: leaseByOfficerSid.get(node.session_id) || null,
      pendingActionCount: pendingCountBySid.get(node.session_id) || 0,
      children: kids.map((child) => buildBranch(child, depth + 1))
    }
  }

  const commandRoots = rootNodes.sort(compareCommand).map((n) => buildBranch(n, 0))

  const manualTerminals = manualNodes
    .slice()
    .sort((a, b) => {
      if (a.shared_dirty_contention !== b.shared_dirty_contention) {
        return a.shared_dirty_contention ? -1 : 1
      }
      return a.session_id.localeCompare(b.session_id)
    })
    .map((node) => buildBranch(node, 0))

  return {
    commandRoots,
    manualTerminals,
    nodeById,
    leaseByOfficerSid
  }
}

export function sortCallbackEdges(
  edges: OrgTopologyEdge[],
  commanderSid?: string | null
): OrgTopologyEdge[] {
  return edges
    .filter((e) => e.kind === 'task_lifetime' || e.kind === 'cross_window_req')
    .slice()
    .sort((a, b) => {
      if (commanderSid) {
        const aCmd = a.to_sid === commanderSid ? 0 : 1
        const bCmd = b.to_sid === commanderSid ? 0 : 1
        if (aCmd !== bCmd) return aCmd - bCmd
      }
      return (
        a.to_sid.localeCompare(b.to_sid) ||
        edgeSeq(a) - edgeSeq(b) ||
        a.edge_id.localeCompare(b.edge_id)
      )
    })
}

export function extractWatchEdges(edges: OrgTopologyEdge[]): OrgTopologyEdge[] {
  return edges
    .filter((e) => e.kind === 'proactive_watch')
    .slice()
    .sort((a, b) => edgeSeq(a) - edgeSeq(b) || a.edge_id.localeCompare(b.edge_id))
}

export function groupBlackboards(edges: OrgTopologyEdge[]): BlackboardGroup[] {
  const map = new Map<string, BlackboardGroup>()
  for (const e of edges) {
    if (e.kind !== 'blackboard_member') continue
    const boardKey =
      (typeof e.meta?.board_key === 'string' && e.meta.board_key.trim()) ||
      e.edge_id.split(':')[2] ||
      e.edge_id
    const key = `${e.to_sid}::${boardKey}`
    let group = map.get(key)
    if (!group) {
      const rawVis = typeof e.meta?.visibility === 'string' ? e.meta.visibility.toLowerCase() : 'open'
      group = {
        key,
        boardKey,
        ownerSid: e.to_sid,
        visibility: rawVis === 'blind' ? 'blind' : 'open',
        round: typeof e.meta?.round === 'number' && Number.isFinite(e.meta.round) ? e.meta.round : 1,
        maxRounds:
          typeof e.meta?.max_rounds === 'number' && Number.isFinite(e.meta.max_rounds)
            ? e.meta.max_rounds
            : 1,
        state: e.state || 'active',
        members: []
      }
      map.set(key, group)
    }
    group.members.push({
      edgeId: e.edge_id,
      sessionId: e.from_sid,
      seq: edgeSeq(e),
      state: e.state || 'active'
    })
  }
  const list = Array.from(map.values())
  for (const g of list) {
    g.members.sort((a, b) => a.seq - b.seq || a.sessionId.localeCompare(b.sessionId))
  }
  list.sort((a, b) => a.boardKey.localeCompare(b.boardKey) || a.ownerSid.localeCompare(b.ownerSid))
  return list
}

export function edgesForNode(
  edges: OrgTopologyEdge[],
  sessionId: string
): {
  incoming: OrgTopologyEdge[]
  outgoing: OrgTopologyEdge[]
  leases: OrgTopologyEdge[]
  blackboards: BlackboardGroup[]
} {
  const incoming: OrgTopologyEdge[] = []
  const outgoing: OrgTopologyEdge[] = []
  const leases: OrgTopologyEdge[] = []
  for (const e of edges) {
    if (e.kind === 'repo_lease') {
      if (e.to_sid === sessionId) leases.push(e)
      continue
    }
    if (e.kind === 'blackboard_member') continue
    if (e.to_sid === sessionId) incoming.push(e)
    if (e.from_sid === sessionId) outgoing.push(e)
  }
  const bySeq = (a: OrgTopologyEdge, b: OrgTopologyEdge) =>
    edgeSeq(a) - edgeSeq(b) || a.edge_id.localeCompare(b.edge_id)
  incoming.sort(bySeq)
  outgoing.sort(bySeq)
  const blackboards = groupBlackboards(edges).filter(
    (bb) => bb.ownerSid === sessionId || bb.members.some((m) => m.sessionId === sessionId)
  )
  return { incoming, outgoing, leases, blackboards }
}

export function buildTodoTree(items: TodoItem[] | null | undefined): TodoTreeNode[] {
  if (!items || !items.length) return []
  const withKeys = items.map((item, idx) => ({
    item,
    key: item.id && item.id.trim() ? item.id.trim() : `__idx_${idx}`,
    idx
  }))
  const byKey = new Map(withKeys.map((entry) => [entry.key, entry]))

  const createsCycle = (key: string, parentKey: string): boolean => {
    let cur: string | null = parentKey
    const seen = new Set<string>([key])
    while (cur) {
      if (seen.has(cur)) return true
      seen.add(cur)
      const parent = byKey.get(cur)
      cur = parent?.item.parent?.trim() || null
    }
    return false
  }

  const childrenMap = new Map<string, typeof withKeys>()
  const roots: typeof withKeys = []
  for (const entry of withKeys) {
    const parentKey = entry.item.parent?.trim() || null
    if (parentKey && parentKey !== entry.key && byKey.has(parentKey) && !createsCycle(entry.key, parentKey)) {
      const list = childrenMap.get(parentKey) || []
      list.push(entry)
      childrenMap.set(parentKey, list)
    } else {
      roots.push(entry)
    }
  }

  const compareEntries = (a: (typeof withKeys)[number], b: (typeof withKeys)[number]) => {
    const oa = TODO_STATUS_ORDER[a.item.status] ?? 9
    const ob = TODO_STATUS_ORDER[b.item.status] ?? 9
    if (oa !== ob) return oa - ob
    return a.idx - b.idx
  }

  const build = (entry: (typeof withKeys)[number], depth: number): TodoTreeNode => {
    const kids = (childrenMap.get(entry.key) || []).slice().sort(compareEntries)
    return {
      item: entry.item,
      key: entry.key,
      depth,
      children: kids.map((k) => build(k, depth + 1))
    }
  }

  return roots.slice().sort(compareEntries).map((r) => build(r, 0))
}

export function computeOrgSummary(state: OrgTopologyState, nowMs = Date.now()): OrgSummary {
  let runningCount = 0
  let externalCount = 0
  let blockedCount = 0
  let dirtyContentionCount = 0
  const activeNodeNames: string[] = []

  for (const n of state.nodes) {
    if (n.tier === 'Manual_Terminal') externalCount += 1
    if (n.state === 'streaming') {
      runningCount += 1
      activeNodeNames.push(nodeDisplayName(n))
    } else if (n.state === 'blocked' || n.state === 'waiting_approval') {
      blockedCount += 1
      activeNodeNames.push(nodeDisplayName(n))
    }
    if (n.shared_dirty_contention) dirtyContentionCount += 1
  }

  let oldestActionAgeMs: number | null = null
  for (const a of state.actionQueue) {
    if (!Number.isFinite(a.created_at_ms) || a.created_at_ms <= 0) continue
    const age = Math.max(0, nowMs - a.created_at_ms)
    if (oldestActionAgeMs == null || age > oldestActionAgeMs) oldestActionAgeMs = age
  }

  const agingTone: 'normal' | 'warm' | 'urgent' =
    oldestActionAgeMs != null && oldestActionAgeMs >= 3 * 60 * 1000
      ? 'urgent'
      : oldestActionAgeMs != null && oldestActionAgeMs >= 60 * 1000
        ? 'warm'
        : 'normal'

  return {
    runningCount,
    externalCount,
    pendingActionCount: state.actionQueue.length,
    blockedCount,
    dirtyContentionCount,
    activeNodeNames,
    oldestActionAgeMs,
    agingTone
  }
}

/**
 * Selects an authorized caller session id for `resolve_org_action` matching the
 * Wave 3 daemon's fail-closed `OrgControlCaller::AttachedSession` checks.
 */
export function selectOrgActionCaller(
  state: OrgTopologyState,
  req: ResolveOrgActionRequest,
  activeSessionId?: string | null
): { sessionId: string | null; workingDir: string | null } {
  const nodeById = new Map(state.nodes.map((n) => [n.session_id, n]))
  const commander = state.nodes.find((n) => n.tier === 'L0_Commander') || null
  const action = state.actionQueue.find((a) => a.action_id === req.action_id) || null
  const actionParentSid = action?.parent_session_id || null
  const parentSid = actionParentSid || nodeById.get(req.session_id)?.parent_session_id || null
  const active = activeSessionId?.trim() || null
  const activeNode = active ? nodeById.get(active) || null : null
  const activeIsCommander = !!(active && nodeById.get(active)?.tier === 'L0_Commander')
  const isChildSession = (sid: string | null | undefined) =>
    !!(sid && nodeById.get(sid)?.tier === 'L2_Subagent')
  const isChildAction = req.kind === 'child_permission' || req.kind === 'child_budget'
  const isDirectPermission = req.kind === 'permission'

  let chosen: string | null = null
  if (isDirectPermission && actionParentSid && !isChildSession(actionParentSid)) {
    // Managed-window relayed permissions carry `action.parent_session_id = cmd_sid`
    // and daemon strictly requires `caller_sid == cmd_sid` (even if another commander is active).
    chosen = actionParentSid
  } else if (activeIsCommander) {
    chosen = active
  } else if (isChildAction) {
    if (active && parentSid && active === parentSid && active !== req.session_id) {
      chosen = active
    } else if (parentSid && parentSid !== req.session_id) {
      chosen = parentSid
    } else if (commander && commander.session_id !== req.session_id) {
      chosen = commander.session_id
    } else if (active && active !== req.session_id && !isChildSession(active)) {
      chosen = active
    }
  } else if (isDirectPermission) {
    // Direct SafetySystem permissions forbid `L2_Subagent` callers and require
    // caller to be the target owner, its parent, or an L0 Commander.
    if (active && active === parentSid && !isChildSession(active)) {
      chosen = active
    } else if (active && active === req.session_id && !isChildSession(active)) {
      chosen = active
    } else if (parentSid && !isChildSession(parentSid)) {
      chosen = parentSid
    } else if (commander) {
      chosen = commander.session_id
    } else if (!isChildSession(req.session_id)) {
      chosen = req.session_id || null
    } else if (active && !isChildSession(active)) {
      chosen = active
    }
  } else {
    // `ask`, `steer`, `abort`: daemon authorizes target self, direct parent, or L0 Commander.
    if (active && (active === parentSid || active === req.session_id)) {
      chosen = active
    } else if (parentSid) {
      chosen = parentSid
    } else if (commander) {
      chosen = commander.session_id
    } else {
      chosen = req.session_id || active || null
    }
  }

  // Defensive check: direct permission can never use an L2_Subagent caller even if activeNode was missing earlier.
  if (isDirectPermission && chosen && activeNode && chosen === active && activeNode.tier === 'L2_Subagent') {
    chosen = commander?.session_id || null
  }

  return {
    sessionId: chosen,
    workingDir: chosen ? nodeById.get(chosen)?.cwd ?? null : null
  }
}

export function orgNodeToBoardSession(
  node: OrgTopologyNode,
  existing?: BoardSession | null
): BoardSession {
  const isCmd = node.tier === 'L0_Commander'
  const isSub = node.tier === 'L2_Subagent'
  const mappedState =
    node.state === 'waiting_approval'
      ? 'waiting_permission'
      : node.state === 'streaming'
        ? 'streaming'
        : node.state === 'blocked'
          ? 'blocked'
          : node.state === 'sleeping'
            ? 'idle'
            : node.state || 'idle'
  return {
    ...(existing || {}),
    session_id: node.session_id,
    title: node.title ?? existing?.title ?? null,
    working_dir: node.cwd ?? existing?.working_dir ?? null,
    kind: isSub ? 'teammate' : existing?.kind || 'root',
    parent_session_id: node.parent_session_id ?? existing?.parent_session_id ?? null,
    friendly_name: existing?.friendly_name ?? node.title ?? null,
    role: node.role ?? existing?.role ?? (isCmd ? 'hub-commander' : null),
    state: mappedState,
    live: true,
    attached_clients: node.attached_clients,
    streaming_since_ms:
      node.state === 'streaming'
        ? node.elapsed_ms != null
          ? Math.max(0, Date.now() - node.elapsed_ms)
          : existing?.streaming_since_ms ?? null
        : null,
    last_active_ms: existing?.last_active_ms ?? Date.now(),
    model: node.model ?? existing?.model ?? null,
    current_task: node.active_task ?? existing?.current_task ?? null,
    todo_done: node.todos_done,
    todo_total: node.todos_total,
    output_tail: node.output_tail ?? existing?.output_tail ?? null,
    is_commander: isCmd || existing?.is_commander || false,
    managed_headless: existing?.managed_headless ?? (isCmd || node.tier === 'L1_Officer')
  }
}

export function shouldOverlayOrgSnapshot(
  state: Pick<OrgTopologyState, 'hasSnapshot' | 'status'> | null | undefined
): boolean {
  return !!(state?.hasSnapshot && (state.status === 'ready' || state.status === 'resyncing'))
}

/**
 * Overlays live org topology nodes onto the latest `BoardReply` so board views,
 * active session badges, and commander monitors update immediately from push
 * deltas without periodic `list_board` polling.
 */
export function mergeOrgNodesIntoBoardReply(
  prev: BoardReply | null,
  state: OrgTopologyState
): BoardReply | null {
  if (!state.nodes.length && !prev) return prev
  const existingById = new Map<string, BoardSession>()
  for (const s of prev?.sessions || []) {
    existingById.set(s.session_id, s)
  }
  const seenLive = new Set<string>()
  const merged: BoardSession[] = []
  for (const node of state.nodes) {
    seenLive.add(node.session_id)
    merged.push(orgNodeToBoardSession(node, existingById.get(node.session_id) || null))
  }
  // Preserve historical non-live sessions already loaded by `list_board`.
  for (const s of prev?.sessions || []) {
    if (seenLive.has(s.session_id)) continue
    merged.push(s.live ? { ...s, live: false, state: 'idle' } : s)
  }
  return {
    generated_at_ms: state.generatedAtMs || prev?.generated_at_ms || Date.now(),
    sessions: merged
  }
}

export function createOrgTopologyStore(deps: {
  api: Pick<ApiClient, 'onEvents' | 'subscribeOrgTopology' | 'resolveOrgAction'>
  transport: Pick<Transport, 'state' | 'on'>
}): OrgTopologyStore {
  const { api, transport } = deps
  let state: OrgTopologyState = INITIAL_STATE
  const listeners = new Set<() => void>()
  const cleanups: Array<() => void> = []
  let started = false
  let disposed = false
  let inFlightResync: Promise<void> | null = null
  let resyncQueued = false
  let resyncGen = 0
  let appliedPushSeq = 0
  let retryAttempt = 0
  let retryTimer: number | null = null

  const clearRetryTimer = () => {
    if (retryTimer != null) {
      window.clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const scheduleRetry = () => {
    clearRetryTimer()
    if (disposed || state.status === 'unsupported' || transport.state !== 'open') return
    const delayMs = Math.min(1000 * 2 ** Math.min(retryAttempt, 5), 30_000)
    retryAttempt += 1
    retryTimer = window.setTimeout(() => {
      retryTimer = null
      if (!disposed && state.status !== 'unsupported' && transport.state === 'open') {
        void resync('retry_backoff')
      }
    }, delayMs)
  }

  const emit = () => {
    listeners.forEach((fn) => {
      try {
        fn()
      } catch (e) {
        console.error(e)
      }
    })
  }

  const setState = (next: OrgTopologyState) => {
    if (next === state) return
    state = next
    emit()
  }

  const resync = async (_reason = 'resync'): Promise<void> => {
    if (disposed || state.status === 'unsupported') return
    if (inFlightResync) {
      resyncQueued = true
      return inFlightResync
    }
    clearRetryTimer()
    const myGen = ++resyncGen
    const startPushSeq = appliedPushSeq
    setState({
      ...state,
      status: state.hasSnapshot ? 'resyncing' : 'subscribing',
      error: null
    })
    const job = (async () => {
      try {
        const snap = await api.subscribeOrgTopology(state.hasSnapshot ? state.rev : undefined)
        if (disposed || myGen !== resyncGen) return
        retryAttempt = 0
        setState(applyOrgSnapshot(state, snap))
      } catch (err) {
        if (disposed || myGen !== resyncGen) return
        if (isUpgradeError(err)) {
          clearRetryTimer()
          setState({
            ...state,
            status: 'unsupported',
            error: null
          })
          return
        }
        // If an unsolicited id=0 snapshot or valid delta already restored `'ready'`
        // while this resync was in flight, do not demote the healthy stream back to `'error'`.
        if (appliedPushSeq !== startPushSeq && state.status === 'ready') {
          return
        }
        // Keep cached nodes/edges/actionQueue intact so UI never blanks, but
        // transition status to `'error'` so polling fallback engages while
        // bounded exponential backoff recovers the push subscription.
        setState({
          ...state,
          status: 'error',
          error: errorMessage(err)
        })
        scheduleRetry()
      } finally {
        inFlightResync = null
        if (!disposed && resyncQueued && state.status !== 'unsupported') {
          resyncQueued = false
          void resync('queued')
        }
      }
    })()
    inFlightResync = job
    return job
  }

  const applyFrame = (frame: Record<string, unknown> | null | undefined) => {
    if (disposed || !frame || typeof frame !== 'object') return
    const ev = frame.ev
    if (ev === 'org_topology_snapshot') {
      // Unsolicited `id=0` lagged resync snapshot replaces local state atomically.
      appliedPushSeq += 1
      clearRetryTimer()
      retryAttempt = 0
      setState(applyOrgSnapshot(state, frame as unknown as OrgTopologySnapshotFrame))
      return
    }
    if (ev === 'org_topology_delta') {
      const { next, needsResync } = applyOrgDelta(state, frame as unknown as OrgTopologyDeltaFrame)
      if (needsResync) {
        void resync('delta_gap')
      } else if (next !== state) {
        appliedPushSeq += 1
        clearRetryTimer()
        retryAttempt = 0
        setState(next)
      }
    }
  }

  const start = () => {
    if (started || disposed) return
    started = true
    cleanups.push(
      api.onEvents(CONTROL_CHAN, (frame) => {
        applyFrame(frame)
      })
    )
    cleanups.push(
      transport.on('connected', () => {
        if (disposed || state.status === 'unsupported') return
        retryAttempt = 0
        void resync('connected')
      })
    )
    cleanups.push(
      transport.on('chanClosed', (chan: string) => {
        if (disposed || state.status === 'unsupported') return
        if (chan === CONTROL_CHAN && transport.state === 'open') {
          void resync('chan_closed')
        }
      })
    )
    if (transport.state === 'open') {
      void resync('start')
    }
  }

  const resolveAction = async (
    req: ResolveOrgActionRequest,
    opts?: { activeSessionId?: string | null; activeWorkingDir?: string | null }
  ): Promise<OrgActionResolvedFrame> => {
    const caller = selectOrgActionCaller(state, req, opts?.activeSessionId)
    if (!caller.sessionId) {
      throw Object.assign(new Error('未找到可用的调度会话来执行审批操作'), { code: 'invalid_request' })
    }
    const alreadyResolving = state.resolvingActionIds.includes(req.action_id)
    if (!alreadyResolving) {
      setState({
        ...state,
        resolvingActionIds: [...state.resolvingActionIds, req.action_id]
      })
    }
    try {
      const result = await api.resolveOrgAction(caller.sessionId, req, {
        workingDir: caller.workingDir ?? opts?.activeWorkingDir ?? null
      })
      if (!result.ok) {
        throw Object.assign(new Error(result.detail || '操作未获服务端确认'), { code: 'org_action_rejected' })
      }
      // Optimistically remove settled action from queue; authoritative server delta confirms.
      if (!disposed) {
        setState({
          ...state,
          actionQueue: state.actionQueue.filter((a) => a.action_id !== req.action_id),
          resolvingActionIds: state.resolvingActionIds.filter((id) => id !== req.action_id)
        })
      }
      return result
    } catch (err) {
      if (!disposed) {
        setState({
          ...state,
          resolvingActionIds: state.resolvingActionIds.filter((id) => id !== req.action_id)
        })
      }
      throw err
    }
  }

  const dispose = () => {
    disposed = true
    resyncGen += 1
    clearRetryTimer()
    while (cleanups.length) {
      const fn = cleanups.pop()
      try {
        fn?.()
      } catch {
        // noop
      }
    }
    listeners.clear()
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    start,
    resync,
    applyFrame,
    resolveAction,
    dispose
  }
}

export function useOrgTopology(store: OrgTopologyStore | null): OrgTopologyState {
  return useSyncExternalStore(
    (onStoreChange) => (store ? store.subscribe(onStoreChange) : () => {}),
    () => (store ? store.getState() : INITIAL_STATE),
    () => INITIAL_STATE
  )
}
