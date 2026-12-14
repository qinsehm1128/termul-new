import {
  buildOrgTree,
  groupBlackboards,
  nodeDisplayName,
  type BlackboardGroup,
  type OrgTreeNode
} from './org-store'
import type { OrgActionQueueItem, OrgTopologyEdge, OrgTopologyNode, OrgTopologyUnit } from './types'

export type OrgGraphDirection = 'TB' | 'LR'
export type OrgNodeFilter = 'all' | 'running' | 'blocked'
export type OrgGraphEdgeKind = 'dispatch' | 'cross_window' | 'blackboard' | 'watch'

export interface OrgGraphUnitBox {
  unitKey: string
  label: string
  kind: 'headquarters' | 'repo' | 'adhoc'
  repoRoot?: string
  leadSessionId?: string
  activeCount: number
  totalCount: number
  visibleNodeCount: number
  collapsed: boolean
  x: number
  y: number
  width: number
  height: number
}

export interface OrgGraphNode {
  id: string
  kind: 'agent' | 'blackboard'
  tier: string
  layer: number
  x: number
  y: number
  width: number
  height: number
  label: string
  state: string
  active: boolean
  blocked: boolean
  node?: OrgTopologyNode
  repoLabel?: string
  unitKey?: string
  unitLabel?: string
  isUnitLead?: boolean
  pendingActions: OrgActionQueueItem[]
  blackboard?: BlackboardGroup
}

export interface OrgGraphEdge {
  id: string
  kind: OrgGraphEdgeKind
  fromId: string
  toId: string
  path: string
  label?: string
  tooltip?: string
  labelX: number
  labelY: number
  active: boolean
  blocked: boolean
  seq?: number
}

export interface OrgGraphBounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
  width: number
  height: number
}

export interface OrgGraphLayout {
  direction: OrgGraphDirection
  unitBoxes: OrgGraphUnitBox[]
  nodes: OrgGraphNode[]
  edges: OrgGraphEdge[]
  bounds: OrgGraphBounds
  focusBounds: OrgGraphBounds
  nodeById: Map<string, OrgGraphNode>
  maxDepth: number
  hiddenHistoryCount: number
  adhocUnitKey: string | null
  adhocNodeCount: number
  adhocCollapsed: boolean
}

export interface OrgViewport {
  x: number
  y: number
  scale: number
}

export const AGENT_NODE_WIDTH = 224
export const AGENT_NODE_HEIGHT = 86
export const BLACKBOARD_NODE_WIDTH = 176
export const BLACKBOARD_NODE_HEIGHT = 58

const CANVAS_PADDING = 36
const TB_GAP_X = 38
const TB_GAP_Y = 78
const LR_GAP_X = 82
const LR_GAP_Y = 28
const MIN_COLLISION_GAP = 24

const UNIT_HEADER_H = 40
const UNIT_PAD_X = 18
const UNIT_PAD_TOP = 14
const UNIT_PAD_BOTTOM = 18
const UNIT_INNER_GAP_X = 24
const UNIT_INNER_GAP_Y = 54
const UNIT_LR_GAP_X = 56
const UNIT_LR_GAP_Y = 22
const UNIT_BOX_GAP_X = 32
const UNIT_BOX_GAP_Y = 48
const UNIT_COLLAPSED_W = 260
const UNIT_COLLAPSED_H = 52
const MAX_REPO_UNITS_PER_ROW = 3

export function matchesNodeFilter(node: OrgTopologyNode, filter: OrgNodeFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'running') return node.state === 'streaming'
  return node.state === 'blocked' || node.state === 'waiting_approval'
}

function isNodeBlocked(node: OrgTopologyNode, pendingCount: number): boolean {
  return node.state === 'blocked' || node.state === 'waiting_approval' || pendingCount > 0
}

function isNodeActiveOrBlocked(node: OrgTopologyNode, pendingCount: number): boolean {
  return node.state === 'streaming' || isNodeBlocked(node, pendingCount)
}

function repoLabelForNode(node: OrgTopologyNode, repoRoot?: string | null): string | undefined {
  const raw = (repoRoot || node.cwd || '').trim()
  if (!raw) return undefined
  const parts = raw.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || raw
}

function isCollapsibleHistoryNode(
  node: OrgTopologyNode,
  depth: number,
  pendingCount: number,
  activeSessionId?: string | null
): boolean {
  if (depth === 0 || node.tier === 'L0_Commander') return false
  if (activeSessionId && node.session_id === activeSessionId) return false
  if (pendingCount > 0) return false
  if (node.state === 'streaming' || node.state === 'blocked' || node.state === 'waiting_approval') {
    return false
  }
  if (node.state === 'sleeping') return true
  // Finished historical subagents (L2 or deeper) resting in idle are folded by default to keep live chains crisp.
  if ((node.tier === 'L2_Subagent' || depth >= 2) && node.state === 'idle') return true
  return false
}

function pruneHistoryBranch(
  branch: OrgTreeNode,
  depth: number,
  actionsBySession: Map<string, OrgActionQueueItem[]>,
  activeSessionId?: string | null
): { kept: OrgTreeNode | null; hidden: number } {
  let hidden = 0
  const keptChildren: OrgTreeNode[] = []
  for (const child of branch.children) {
    const res = pruneHistoryBranch(child, depth + 1, actionsBySession, activeSessionId)
    hidden += res.hidden
    if (res.kept) keptChildren.push(res.kept)
  }
  const pendingCount = actionsBySession.get(branch.node.session_id)?.length ?? 0
  if (
    keptChildren.length === 0 &&
    isCollapsibleHistoryNode(branch.node, depth, pendingCount, activeSessionId)
  ) {
    return { kept: null, hidden: hidden + 1 }
  }
  return { kept: { ...branch, children: keptChildren }, hidden }
}

function subtreeHasState(branch: OrgTreeNode, predicate: (n: OrgTopologyNode) => boolean): boolean {
  if (predicate(branch.node)) return true
  return branch.children.some((c) => subtreeHasState(c, predicate))
}

function branchPriorityScore(branch: OrgTreeNode, actionsBySession: Map<string, OrgActionQueueItem[]>): number {
  if (branch.node.tier === 'L0_Commander') return 0
  if (subtreeHasState(branch, (n) => n.tier === 'L0_Commander')) return 0
  const hasBlocked = subtreeHasState(
    branch,
    (n) =>
      n.state === 'blocked' ||
      n.state === 'waiting_approval' ||
      (actionsBySession.get(n.session_id)?.length ?? 0) > 0
  )
  const hasStreaming = subtreeHasState(branch, (n) => n.state === 'streaming')
  if (branch.node.tier !== 'Manual_Terminal') {
    if (hasBlocked) return 1
    if (hasStreaming) return 2
    if (branch.children.length > 0) return 3
    return 4
  }
  if (hasBlocked || hasStreaming) return 5
  if (branch.children.length > 0 || branch.node.shared_dirty_contention) return 6
  return 7
}

function sortBranchTree(
  branch: OrgTreeNode,
  actionsBySession: Map<string, OrgActionQueueItem[]>
): OrgTreeNode {
  const sortedChildren = branch.children
    .map((c) => sortBranchTree(c, actionsBySession))
    .sort(
      (a, b) =>
        branchPriorityScore(a, actionsBySession) - branchPriorityScore(b, actionsBySession) ||
        a.node.session_id.localeCompare(b.node.session_id)
    )
  return { ...branch, children: sortedChildren }
}

function computeRectBounds(
  rects: ReadonlyArray<{ x: number; y: number; width: number; height: number }>
): OrgGraphBounds {
  if (rects.length === 0) {
    return { minX: 0, minY: 0, maxX: 320, maxY: 220, width: 320, height: 220 }
  }
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const r of rects) {
    if (r.x < minX) minX = r.x
    if (r.y < minY) minY = r.y
    if (r.x + r.width > maxX) maxX = r.x + r.width
    if (r.y + r.height > maxY) maxY = r.y + r.height
  }
  return {
    minX: Math.max(0, minX - CANVAS_PADDING),
    minY: Math.max(0, minY - CANVAS_PADDING),
    maxX: maxX + CANVAS_PADDING,
    maxY: maxY + CANVAS_PADDING,
    width: maxX - minX + CANVAS_PADDING * 2,
    height: maxY - minY + CANVAS_PADDING * 2
  }
}

function filterTreeBranch(branch: OrgTreeNode, filter: OrgNodeFilter): OrgTreeNode | null {
  const keptChildren = branch.children
    .map((child) => filterTreeBranch(child, filter))
    .filter((child): child is OrgTreeNode => child !== null)
  if (matchesNodeFilter(branch.node, filter) || keptChildren.length > 0) {
    return { ...branch, children: keptChildren }
  }
  return null
}

function buildCubicPath(
  source: OrgGraphNode,
  target: OrgGraphNode,
  direction: OrgGraphDirection,
  offsetIndex = 0
): { path: string; labelX: number; labelY: number } {
  const jitter = offsetIndex === 0 ? 0 : (offsetIndex % 2 === 1 ? 1 : -1) * Math.ceil(offsetIndex / 2) * 16

  if (direction === 'TB') {
    const goingDown = target.y >= source.y
    const sx = source.x + source.width / 2 + jitter * 0.4
    const sy = goingDown ? source.y + source.height : source.y
    const tx = target.x + target.width / 2 + jitter * 0.4
    const ty = goingDown ? target.y : target.y + target.height
    const dy = Math.max(36, Math.abs(ty - sy) * 0.52)
    const c1x = sx + jitter
    const c1y = goingDown ? sy + dy : sy - dy
    const c2x = tx + jitter
    const c2y = goingDown ? ty - dy : ty + dy
    const labelX = 0.125 * sx + 0.375 * c1x + 0.375 * c2x + 0.125 * tx
    const labelY = 0.125 * sy + 0.375 * c1y + 0.375 * c2y + 0.125 * ty
    return {
      path: `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`,
      labelX,
      labelY
    }
  }

  const goingRight = target.x >= source.x
  const sx = goingRight ? source.x + source.width : source.x
  const sy = source.y + source.height / 2 + jitter * 0.35
  const tx = goingRight ? target.x : target.x + target.width
  const ty = target.y + target.height / 2 + jitter * 0.35
  const dx = Math.max(40, Math.abs(tx - sx) * 0.52)
  const c1x = goingRight ? sx + dx : sx - dx
  const c1y = sy + jitter
  const c2x = goingRight ? tx - dx : tx + dx
  const c2y = ty + jitter
  const labelX = 0.125 * sx + 0.375 * c1x + 0.375 * c2x + 0.125 * tx
  const labelY = 0.125 * sy + 0.375 * c1y + 0.375 * c2y + 0.125 * ty
  return {
    path: `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`,
    labelX,
    labelY
  }
}

function normalizeUnitKind(kind: string, unitKey: string): 'headquarters' | 'repo' | 'adhoc' {
  if (kind === 'headquarters' || unitKey === 'hq') return 'headquarters'
  if (kind === 'adhoc' || unitKey === 'adhoc') return 'adhoc'
  return 'repo'
}

/** Honest parent session ID under Plan B: human-opened windows without `spawned_by` have NO parent dispatch link. */
function honestParentId(node: OrgTopologyNode): string | null {
  if (node.spawned_by && node.spawned_by !== node.session_id) return node.spawned_by
  if (node.origin === 'human') return null
  if (node.parent_session_id && node.parent_session_id !== node.session_id) {
    return node.parent_session_id
  }
  return null
}

function buildUnitGroupedLayout(
  rawUnits: OrgTopologyUnit[],
  rawNodes: OrgTopologyNode[],
  rawEdges: OrgTopologyEdge[],
  actionQueue: OrgActionQueueItem[],
  opts: {
    direction: OrgGraphDirection
    filter: OrgNodeFilter
    hideHistory: boolean
    collapseAdhoc?: boolean
    activeSessionId?: string | null
  }
): OrgGraphLayout {
  const { direction, filter, hideHistory, activeSessionId } = opts

  const actionsBySession = new Map<string, OrgActionQueueItem[]>()
  for (const act of actionQueue) {
    const list = actionsBySession.get(act.session_id)
    if (list) list.push(act)
    else actionsBySession.set(act.session_id, [act])
  }

  const rawNodeById = new Map<string, OrgTopologyNode>()
  for (const n of rawNodes) rawNodeById.set(n.session_id, n)

  // Resolve parent links using honest semantics (no fake L0 -> human links)
  const parentOf = new Map<string, string>()
  const childrenOf = new Map<string, string[]>()
  const createsCycle = (sid: string, pid: string): boolean => {
    let cur: string | null = pid
    const seen = new Set<string>([sid])
    while (cur) {
      if (seen.has(cur)) return true
      seen.add(cur)
      cur = parentOf.get(cur) || null
    }
    return false
  }
  for (const n of rawNodes) {
    const pid = honestParentId(n)
    if (pid && rawNodeById.has(pid) && !createsCycle(n.session_id, pid)) {
      parentOf.set(n.session_id, pid)
      const list = childrenOf.get(pid) || []
      list.push(n.session_id)
      childrenOf.set(pid, list)
    }
  }

  // Compute global tree depth for every node (L0=0, L1=1, L2=2, L3+=...)
  const depthOf = new Map<string, number>()
  const resolveDepth = (sid: string, trail = new Set<string>()): number => {
    const cached = depthOf.get(sid)
    if (cached !== undefined) return cached
    if (trail.has(sid)) return 0
    trail.add(sid)
    const pid = parentOf.get(sid)
    const d = pid ? resolveDepth(pid, trail) + 1 : 0
    depthOf.set(sid, d)
    return d
  }
  for (const n of rawNodes) resolveDepth(n.session_id)

  // Step 1: Filter nodes (keeping ancestor chain connected across units)
  const keptByFilter = new Set<string>()
  for (const n of rawNodes) {
    if (matchesNodeFilter(n, filter)) {
      keptByFilter.add(n.session_id)
      let cur = parentOf.get(n.session_id)
      while (cur) {
        keptByFilter.add(cur)
        cur = parentOf.get(cur)
      }
    }
  }

  // Step 2: Optional history pruning (fold sleeping / finished idle L2+ leaf subagents)
  const visibleNodeIds = new Set<string>(keptByFilter)
  let hiddenHistoryCount = 0
  if (hideHistory) {
    // Bottom-up prune by descending depth so nested finished subtrees fold cleanly
    const byDepthDesc = Array.from(keptByFilter).sort(
      (a, b) => (depthOf.get(b) ?? 0) - (depthOf.get(a) ?? 0)
    )
    for (const sid of byDepthDesc) {
      const node = rawNodeById.get(sid)
      if (!node) continue
      const hasVisibleChild = (childrenOf.get(sid) || []).some((cid) => visibleNodeIds.has(cid))
      if (hasVisibleChild) continue
      const pendingCount = actionsBySession.get(sid)?.length ?? 0
      const depth = depthOf.get(sid) ?? 0
      if (isCollapsibleHistoryNode(node, depth, pendingCount, activeSessionId)) {
        visibleNodeIds.delete(sid)
        hiddenHistoryCount += 1
      }
    }
  }

  // Step 3: Build normalized unit catalog (merging server units with any fallback unit_keys on nodes)
  const unitMap = new Map<string, OrgTopologyUnit>()
  for (const u of rawUnits) {
    if (u.unit_key) unitMap.set(u.unit_key, u)
  }

  const unitKeyForNode = (n: OrgTopologyNode): string => {
    if (n.unit_key && n.unit_key.trim()) return n.unit_key.trim()
    if (n.tier === 'L0_Commander') return 'hq'
    if (n.tier === 'Manual_Terminal') return 'adhoc'
    return 'adhoc'
  }

  const nodesByUnit = new Map<string, OrgTopologyNode[]>()
  for (const sid of visibleNodeIds) {
    const node = rawNodeById.get(sid)
    if (!node) continue
    const uk = unitKeyForNode(node)
    if (!unitMap.has(uk)) {
      const kind = normalizeUnitKind('', uk)
      unitMap.set(uk, {
        unit_key: uk,
        label:
          kind === 'headquarters'
            ? 'Hub Commander'
            : kind === 'adhoc'
              ? '独立终端'
              : repoLabelForNode(node) || uk,
        kind,
        active_count: 0,
        total_count: 0
      })
    }
    const bucket = nodesByUnit.get(uk) || []
    bucket.push(node)
    nodesByUnit.set(uk, bucket)
  }

  // Partition units into headquarters, repo, adhoc
  interface ResolvedUnit {
    meta: OrgTopologyUnit
    kind: 'headquarters' | 'repo' | 'adhoc'
    nodes: OrgTopologyNode[]
    activeCount: number
    totalCount: number
    hasBlocked: boolean
    hasActive: boolean
  }

  const allResolvedUnits: ResolvedUnit[] = []
  for (const meta of unitMap.values()) {
    const unitNodes = nodesByUnit.get(meta.unit_key) || []
    if (unitNodes.length === 0) continue
    const kind = normalizeUnitKind(meta.kind, meta.unit_key)
    const rawMembers = rawNodes.filter((n) => unitKeyForNode(n) === meta.unit_key)
    const activeCount =
      meta.total_count > 0
        ? meta.active_count
        : rawMembers.filter((n) =>
            isNodeActiveOrBlocked(n, actionsBySession.get(n.session_id)?.length ?? 0)
          ).length
    const totalCount = meta.total_count > 0 ? meta.total_count : rawMembers.length
    const hasBlocked = unitNodes.some((n) =>
      isNodeBlocked(n, actionsBySession.get(n.session_id)?.length ?? 0)
    )
    const hasActive = unitNodes.some((n) => n.state === 'streaming')
    allResolvedUnits.push({
      meta,
      kind,
      nodes: unitNodes,
      activeCount,
      totalCount,
      hasBlocked,
      hasActive
    })
  }

  const hqUnits = allResolvedUnits.filter((u) => u.kind === 'headquarters')
  const repoUnits = allResolvedUnits
    .filter((u) => u.kind === 'repo')
    .sort((a, b) => {
      if (a.hasBlocked !== b.hasBlocked) return a.hasBlocked ? -1 : 1
      if (a.hasActive !== b.hasActive) return a.hasActive ? -1 : 1
      const aLead = Boolean(a.meta.lead_session_id)
      const bLead = Boolean(b.meta.lead_session_id)
      if (aLead !== bLead) return aLead ? -1 : 1
      return a.meta.label.localeCompare(b.meta.label)
    })
  const adhocUnits = allResolvedUnits.filter((u) => u.kind === 'adhoc')

  const adhocUnit = adhocUnits[0] || null
  const adhocNodeCount = adhocUnits.reduce((acc, u) => acc + u.nodes.length, 0)
  const hasNonAdhocUnits = hqUnits.length > 0 || repoUnits.length > 0
  const adhocHasUrgent = adhocUnits.some(
    (u) =>
      u.hasBlocked ||
      u.hasActive ||
      (activeSessionId ? u.nodes.some((n) => n.session_id === activeSessionId) : false)
  )
  const adhocCollapsed = Boolean(
    adhocUnit &&
      hasNonAdhocUnits &&
      filter === 'all' &&
      !adhocHasUrgent &&
      (opts.collapseAdhoc ?? true)
  )

  // Step 4: Measure & layout each unit's internal hierarchy locally (relative to (0, 0) of unit box)
  interface MeasuredUnitBox {
    unit: ResolvedUnit
    collapsed: boolean
    width: number
    height: number
    localNodes: Array<{
      node: OrgTopologyNode
      localX: number
      localY: number
      globalLayer: number
    }>
  }

  const measureUnit = (unit: ResolvedUnit, collapsed: boolean): MeasuredUnitBox => {
    if (collapsed) {
      return {
        unit,
        collapsed: true,
        width: UNIT_COLLAPSED_W,
        height: UNIT_COLLAPSED_H,
        localNodes: []
      }
    }

    const memberIds = new Set(unit.nodes.map((n) => n.session_id))
    const localChildren = new Map<string, OrgTopologyNode[]>()
    const localRoots: OrgTopologyNode[] = []

    const seatPriority = (n: OrgTopologyNode): number => {
      if (n.tier === 'L0_Commander') return 0
      if (unit.meta.lead_session_id && n.session_id === unit.meta.lead_session_id) return 1
      if (n.driver === 'unit_lead') return 1
      if (isNodeBlocked(n, actionsBySession.get(n.session_id)?.length ?? 0)) return 2
      if (n.state === 'streaming') return 3
      if (n.driver === 'commander_managed') return 4
      if (n.driver === 'human') return 5
      return 6
    }

    for (const n of unit.nodes) {
      const pid = parentOf.get(n.session_id)
      if (pid && memberIds.has(pid)) {
        const list = localChildren.get(pid) || []
        list.push(n)
        localChildren.set(pid, list)
      } else {
        localRoots.push(n)
      }
    }

    const sortNodes = (list: OrgTopologyNode[]) =>
      list.sort(
        (a, b) => seatPriority(a) - seatPriority(b) || a.session_id.localeCompare(b.session_id)
      )
    sortNodes(localRoots)
    for (const list of localChildren.values()) sortNodes(list)

    const primaryExtent = direction === 'TB' ? AGENT_NODE_WIDTH : AGENT_NODE_HEIGHT
    const innerGapPrimary = direction === 'TB' ? UNIT_INNER_GAP_X : UNIT_LR_GAP_Y
    const innerStride =
      direction === 'TB'
        ? AGENT_NODE_HEIGHT + UNIT_INNER_GAP_Y
        : AGENT_NODE_WIDTH + UNIT_LR_GAP_X

    const spanMap = new Map<string, number>()
    const measureTree = (n: OrgTopologyNode): number => {
      const kids = localChildren.get(n.session_id) || []
      if (kids.length === 0) {
        spanMap.set(n.session_id, primaryExtent)
        return primaryExtent
      }
      const kidSpans = kids.map(measureTree)
      const total =
        kidSpans.reduce((a, b) => a + b, 0) + innerGapPrimary * Math.max(0, kidSpans.length - 1)
      const span = Math.max(primaryExtent, total)
      spanMap.set(n.session_id, span)
      return span
    }

    for (const root of localRoots) measureTree(root)

    const placed: MeasuredUnitBox['localNodes'] = []
    const placeTree = (n: OrgTopologyNode, localDepth: number, spanStart: number) => {
      const span = spanMap.get(n.session_id) ?? primaryExtent
      const centered = spanStart + (span - primaryExtent) / 2
      const localX =
        direction === 'TB'
          ? UNIT_PAD_X + centered
          : UNIT_PAD_X + localDepth * innerStride
      const localY =
        direction === 'TB'
          ? UNIT_HEADER_H + UNIT_PAD_TOP + localDepth * innerStride
          : UNIT_HEADER_H + UNIT_PAD_TOP + centered
      placed.push({
        node: n,
        localX: Math.round(localX),
        localY: Math.round(localY),
        globalLayer: depthOf.get(n.session_id) ?? localDepth
      })

      const kids = localChildren.get(n.session_id) || []
      if (kids.length > 0) {
        const kidSpans = kids.map((k) => spanMap.get(k.session_id) ?? primaryExtent)
        const total =
          kidSpans.reduce((a, b) => a + b, 0) + innerGapPrimary * Math.max(0, kidSpans.length - 1)
        let cursor = spanStart + Math.max(0, (span - total) / 2)
        for (let i = 0; i < kids.length; i += 1) {
          placeTree(kids[i], localDepth + 1, cursor)
          cursor += kidSpans[i] + innerGapPrimary
        }
      }
    }

    let rootCursor = 0
    for (const root of localRoots) {
      const span = spanMap.get(root.session_id) ?? primaryExtent
      placeTree(root, 0, rootCursor)
      rootCursor += span + innerGapPrimary
    }

    let maxRight = UNIT_COLLAPSED_W
    let maxBottom = UNIT_HEADER_H + UNIT_PAD_TOP + AGENT_NODE_HEIGHT + UNIT_PAD_BOTTOM
    for (const p of placed) {
      maxRight = Math.max(maxRight, p.localX + AGENT_NODE_WIDTH + UNIT_PAD_X)
      maxBottom = Math.max(maxBottom, p.localY + AGENT_NODE_HEIGHT + UNIT_PAD_BOTTOM)
    }

    return {
      unit,
      collapsed: false,
      width: Math.round(maxRight),
      height: Math.round(maxBottom),
      localNodes: placed
    }
  }

  const measuredHq = hqUnits.map((u) => measureUnit(u, false))
  const measuredRepos = repoUnits.map((u) => measureUnit(u, false))
  const measuredAdhoc = adhocUnits.map((u) => measureUnit(u, adhocCollapsed))

  // Step 5: Arrange unit boxes cleanly into bands with zero box overlap
  const unitBoxes: OrgGraphUnitBox[] = []
  const graphNodes: OrgGraphNode[] = []
  const nodeById = new Map<string, OrgGraphNode>()

  const commitMeasuredUnit = (m: MeasuredUnitBox, boxX: number, boxY: number) => {
    const box: OrgGraphUnitBox = {
      unitKey: m.unit.meta.unit_key,
      label: m.unit.meta.label,
      kind: m.unit.kind,
      repoRoot: m.unit.meta.repo_root,
      leadSessionId: m.unit.meta.lead_session_id,
      activeCount: m.unit.activeCount,
      totalCount: m.unit.totalCount,
      visibleNodeCount: m.unit.nodes.length,
      collapsed: m.collapsed,
      x: Math.round(boxX),
      y: Math.round(boxY),
      width: m.width,
      height: m.height
    }
    unitBoxes.push(box)

    for (const item of m.localNodes) {
      const n = item.node
      const pending = actionsBySession.get(n.session_id) ?? []
      const isUnitLead = Boolean(
        (m.unit.meta.lead_session_id && m.unit.meta.lead_session_id === n.session_id) ||
          n.driver === 'unit_lead'
      )
      const gNode: OrgGraphNode = {
        id: n.session_id,
        kind: 'agent',
        tier: n.tier,
        layer: item.globalLayer,
        x: Math.round(boxX + item.localX),
        y: Math.round(boxY + item.localY),
        width: AGENT_NODE_WIDTH,
        height: AGENT_NODE_HEIGHT,
        label: nodeDisplayName(n, n.session_id),
        state: n.state,
        active: n.state === 'streaming',
        blocked: isNodeBlocked(n, pending.length),
        node: n,
        repoLabel: repoLabelForNode(n, m.unit.meta.repo_root),
        unitKey: m.unit.meta.unit_key,
        unitLabel: m.unit.meta.label,
        isUnitLead,
        pendingActions: pending
      }
      graphNodes.push(gNode)
      nodeById.set(gNode.id, gNode)
    }
  }

  if (direction === 'TB') {
    // Compute repo grid rows (up to MAX_REPO_UNITS_PER_ROW boxes per row)
    const repoRows: MeasuredUnitBox[][] = []
    for (let i = 0; i < measuredRepos.length; i += MAX_REPO_UNITS_PER_ROW) {
      repoRows.push(measuredRepos.slice(i, i + MAX_REPO_UNITS_PER_ROW))
    }
    const rowWidth = (row: MeasuredUnitBox[]) =>
      row.reduce((acc, b) => acc + b.width, 0) + UNIT_BOX_GAP_X * Math.max(0, row.length - 1)
    const hqBandW = rowWidth(measuredHq)
    const maxRepoRowW = repoRows.reduce((acc, r) => Math.max(acc, rowWidth(r)), 0)
    const canvasInnerW = Math.max(hqBandW, maxRepoRowW, UNIT_COLLAPSED_W)

    let cursorY = CANVAS_PADDING

    // Band 0: Headquarters centered above departments (or aligned left when 1st repo is leftmost)
    if (measuredHq.length > 0) {
      let cursorX = CANVAS_PADDING + Math.max(0, Math.round((canvasInnerW - hqBandW) / 2))
      // For mobile-friendly top-left alignment when repo row is very wide, center HQ over first row's leading span
      if (repoRows.length > 0 && repoRows[0].length > 1) {
        const firstRowW = rowWidth(repoRows[0])
        cursorX = CANVAS_PADDING + Math.max(0, Math.round((firstRowW - hqBandW) / 2))
      }
      let bandH = 0
      for (const hq of measuredHq) {
        commitMeasuredUnit(hq, cursorX, cursorY)
        cursorX += hq.width + UNIT_BOX_GAP_X
        bandH = Math.max(bandH, hq.height)
      }
      cursorY += bandH + UNIT_BOX_GAP_Y
    }

    // Band 1..K: Git repository department boxes
    for (const row of repoRows) {
      let cursorX = CANVAS_PADDING
      let bandH = 0
      for (const box of row) {
        commitMeasuredUnit(box, cursorX, cursorY)
        cursorX += box.width + UNIT_BOX_GAP_X
        bandH = Math.max(bandH, box.height)
      }
      cursorY += bandH + UNIT_BOX_GAP_Y
    }

    // Final band: Adhoc independent terminals (collapsed pill or expanded box)
    if (measuredAdhoc.length > 0) {
      let cursorX = CANVAS_PADDING
      for (const box of measuredAdhoc) {
        commitMeasuredUnit(box, cursorX, cursorY)
        cursorX += box.width + UNIT_BOX_GAP_X
      }
    }
  } else {
    // LR direction: HQ on left column, repo department boxes stacked on right, adhoc below
    let leftBandW = 0
    let leftCursorY = CANVAS_PADDING
    for (const hq of measuredHq) {
      commitMeasuredUnit(hq, CANVAS_PADDING, leftCursorY)
      leftBandW = Math.max(leftBandW, hq.width)
      leftCursorY += hq.height + UNIT_BOX_GAP_Y
    }

    const rightX = measuredHq.length > 0 ? CANVAS_PADDING + leftBandW + UNIT_BOX_GAP_X * 1.5 : CANVAS_PADDING
    let rightCursorY = CANVAS_PADDING
    for (const repo of measuredRepos) {
      commitMeasuredUnit(repo, rightX, rightCursorY)
      rightCursorY += repo.height + UNIT_BOX_GAP_Y
    }

    const bottomY = Math.max(leftCursorY, rightCursorY)
    let adhocX = CANVAS_PADDING
    for (const box of measuredAdhoc) {
      commitMeasuredUnit(box, adhocX, bottomY)
      adhocX += box.width + UNIT_BOX_GAP_X
    }
  }

  // Materialize gated blackboard hub nodes cleanly below all unit boxes
  const blackboards = groupBlackboards(rawEdges)
  const visibleBlackboards = blackboards.filter((bb) =>
    bb.members.some((m) => nodeById.has(m.sessionId))
  )
  if (visibleBlackboards.length > 0) {
    const maxBoxBottom = unitBoxes.reduce((acc, b) => Math.max(acc, b.y + b.height), CANVAS_PADDING)
    const bbY = maxBoxBottom + UNIT_BOX_GAP_Y
    let bbX = CANVAS_PADDING
    const maxAgentLayer = graphNodes.reduce((acc, n) => Math.max(acc, n.layer), 0)
    for (const bb of visibleBlackboards) {
      const id = `bb:${bb.key}`
      const bbNode: OrgGraphNode = {
        id,
        kind: 'blackboard',
        tier: 'Blackboard',
        layer: maxAgentLayer + 1,
        x: Math.round(bbX),
        y: Math.round(bbY),
        width: BLACKBOARD_NODE_WIDTH,
        height: BLACKBOARD_NODE_HEIGHT,
        label: bb.boardKey,
        state: bb.visibility === 'blind' ? 'blocked' : 'streaming',
        active: bb.visibility !== 'blind',
        blocked: false,
        pendingActions: [],
        blackboard: bb
      }
      graphNodes.push(bbNode)
      nodeById.set(id, bbNode)
      bbX += BLACKBOARD_NODE_WIDTH + UNIT_BOX_GAP_X
    }
  }

  // Step 6: Build strictly honest edges
  const graphEdges: OrgGraphEdge[] = []
  const pairOffsetCounts = new Map<string, number>()
  const nextOffset = (a: string, b: string): number => {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`
    const n = pairOffsetCounts.get(key) ?? 0
    pairOffsetCounts.set(key, n + 1)
    return n
  }

  const seenDispatch = new Set<string>()
  const addDispatchEdge = (fromId: string, toId: string, edgeId?: string) => {
    const dedupeKey = `${fromId}->${toId}`
    if (seenDispatch.has(dedupeKey) || fromId === toId) return
    const src = nodeById.get(fromId)
    const dst = nodeById.get(toId)
    if (!src || !dst) return
    // Honesty guard: NEVER draw a fake L0 -> human-opened solid dispatch edge
    if (dst.node?.origin === 'human' && !dst.node.spawned_by) return
    seenDispatch.add(dedupeKey)
    const geom = buildCubicPath(src, dst, direction, nextOffset(src.id, dst.id))
    graphEdges.push({
      id: edgeId || `dispatch:${fromId}:${toId}`,
      kind: 'dispatch',
      fromId: src.id,
      toId: dst.id,
      path: geom.path,
      labelX: geom.labelX,
      labelY: geom.labelY,
      active: dst.active,
      blocked: dst.blocked
    })
  }

  // 1a. Honest solid dispatch edges from wire `delegate` / `parent_child`
  for (const edge of rawEdges) {
    if (edge.kind === 'delegate' || edge.kind === 'parent_child') {
      addDispatchEdge(edge.from_sid, edge.to_sid, `dispatch:${edge.from_sid}:${edge.to_sid}`)
    }
  }
  // 1b. Honest solid dispatch edges from node `spawned_by` / honest parent chain
  for (const [childId, parentId] of parentOf.entries()) {
    addDispatchEdge(parentId, childId)
  }

  // 2. Dashed cross-window task/callback edges (`cross_window_req` / `task_lifetime`) + `proactive_watch`
  const seenEdgeIds = new Set<string>()
  for (const edge of rawEdges) {
    if (
      edge.kind !== 'cross_window_req' &&
      edge.kind !== 'task_lifetime' &&
      edge.kind !== 'proactive_watch'
    ) {
      continue
    }
    if (seenEdgeIds.has(edge.edge_id)) continue
    seenEdgeIds.add(edge.edge_id)
    const src = nodeById.get(edge.from_sid)
    const dst = nodeById.get(edge.to_sid)
    if (!src || !dst || src.id === dst.id) continue

    const kind: OrgGraphEdgeKind = edge.kind === 'proactive_watch' ? 'watch' : 'cross_window'
    const preview = typeof edge.meta?.preview === 'string' ? edge.meta.preview.trim() : ''
    const geom = buildCubicPath(src, dst, direction, nextOffset(src.id, dst.id))
    graphEdges.push({
      id: edge.edge_id,
      kind,
      fromId: src.id,
      toId: dst.id,
      path: geom.path,
      label: kind === 'cross_window' ? `#${edge.seq}` : '监控',
      tooltip: preview || (edge.kind === 'task_lifetime' ? '生命周期回调' : '跨窗协作'),
      labelX: geom.labelX,
      labelY: geom.labelY,
      active: src.active || dst.active,
      blocked: src.blocked || dst.blocked,
      seq: edge.seq
    })
  }

  // 3. Blackboard membership edges
  for (const bb of visibleBlackboards) {
    const bbId = `bb:${bb.key}`
    const bbNode = nodeById.get(bbId)
    if (!bbNode) continue
    const seenMembers = new Set<string>()
    for (const member of bb.members) {
      if (seenMembers.has(member.sessionId)) continue
      seenMembers.add(member.sessionId)
      const agentNode = nodeById.get(member.sessionId)
      if (!agentNode) continue
      const geom = buildCubicPath(agentNode, bbNode, direction, nextOffset(agentNode.id, bbNode.id))
      graphEdges.push({
        id: member.edgeId,
        kind: 'blackboard',
        fromId: agentNode.id,
        toId: bbNode.id,
        path: geom.path,
        label: `R${bb.round}/${bb.maxRounds}`,
        tooltip: `黑板 ${bb.boardKey} (${bb.visibility})`,
        labelX: geom.labelX,
        labelY: geom.labelY,
        active: bb.visibility !== 'blind',
        blocked: false,
        seq: member.seq
      })
    }
  }

  // Compute full bounds & focusBounds (HQ + active/blocked repo units, or first repo unit)
  const allRects: Array<{ x: number; y: number; width: number; height: number }> = [
    ...unitBoxes,
    ...graphNodes
  ]
  const bounds = computeRectBounds(allRects)

  const focusUnitBoxes = unitBoxes.filter(
    (b) => b.kind === 'headquarters' || (b.kind === 'repo' && b.activeCount > 0)
  )
  if (focusUnitBoxes.every((b) => b.kind === 'headquarters')) {
    const firstRepo = unitBoxes.find((b) => b.kind === 'repo')
    if (firstRepo) focusUnitBoxes.push(firstRepo)
  }
  const focusBounds = focusUnitBoxes.length > 0 ? computeRectBounds(focusUnitBoxes) : bounds

  const maxDepth = graphNodes.reduce((acc, n) => Math.max(acc, n.layer), 0)
  return {
    direction,
    unitBoxes,
    nodes: graphNodes,
    edges: graphEdges,
    bounds,
    focusBounds,
    nodeById,
    maxDepth,
    hiddenHistoryCount,
    adhocUnitKey: adhocUnit?.meta.unit_key ?? null,
    adhocNodeCount,
    adhocCollapsed
  }
}

/**
 * Pure deterministic topology layout engine:
 * - Plan B mode (`units[]` present or nodes carry `unit_key`): renders architectural Unit Container Boxes
 *   (Headquarters -> Git Repo Departments -> Collapsible Independent Terminals) with honest `spawned_by`
 *   solid edges and `cross_window_req`/`task_lifetime` dashed edges.
 * - Legacy fallback mode (older servers without `units`/`unit_key`): layered L0 -> L1 -> L2 -> L3+ tree.
 */
export function buildOrgGraphLayout(
  rawNodes: OrgTopologyNode[],
  rawEdges: OrgTopologyEdge[],
  actionQueue: OrgActionQueueItem[],
  opts?: {
    direction?: OrgGraphDirection
    filter?: OrgNodeFilter
    hideHistory?: boolean
    activeSessionId?: string | null
    units?: OrgTopologyUnit[]
    collapseAdhoc?: boolean
  }
): OrgGraphLayout {
  const direction: OrgGraphDirection = opts?.direction ?? 'TB'
  const filter: OrgNodeFilter = opts?.filter ?? 'all'
  const hideHistory: boolean = opts?.hideHistory ?? false
  const activeSessionId = opts?.activeSessionId ?? null
  const units = opts?.units ?? []

  const hasUnitModel =
    units.length > 0 || rawNodes.some((n) => typeof n.unit_key === 'string' && n.unit_key.trim().length > 0)
  if (hasUnitModel) {
    return buildUnitGroupedLayout(units, rawNodes, rawEdges, actionQueue, {
      direction,
      filter,
      hideHistory,
      collapseAdhoc: opts?.collapseAdhoc,
      activeSessionId
    })
  }

  // Legacy fallback mode (pre-Plan B servers without `units` / `unit_key`)
  const tree = buildOrgTree(rawNodes, rawEdges, actionQueue)
  const blackboards = groupBlackboards(rawEdges)
  const actionsBySession = new Map<string, OrgActionQueueItem[]>()
  for (const act of actionQueue) {
    const list = actionsBySession.get(act.session_id)
    if (list) list.push(act)
    else actionsBySession.set(act.session_id, [act])
  }

  let hiddenHistoryCount = 0
  const applyPrune = (roots: OrgTreeNode[]): OrgTreeNode[] => {
    const filtered = roots
      .map((root) => filterTreeBranch(root, filter))
      .filter((root): root is OrgTreeNode => root !== null)
    if (!hideHistory) return filtered
    const pruned: OrgTreeNode[] = []
    for (const root of filtered) {
      const res = pruneHistoryBranch(root, 0, actionsBySession, activeSessionId)
      hiddenHistoryCount += res.hidden
      if (res.kept) pruned.push(res.kept)
    }
    return pruned
  }

  const sortRoots = (roots: OrgTreeNode[]): OrgTreeNode[] =>
    roots
      .map((r) => sortBranchTree(r, actionsBySession))
      .sort(
        (a, b) =>
          branchPriorityScore(a, actionsBySession) - branchPriorityScore(b, actionsBySession) ||
          a.node.session_id.localeCompare(b.node.session_id)
      )

  const commandRoots = sortRoots(applyPrune(tree.commandRoots))
  const manualBranches = sortRoots(applyPrune(tree.manualTerminals))

  const graphNodes: OrgGraphNode[] = []
  const nodeById = new Map<string, OrgGraphNode>()
  const dispatchLinks: Array<{ fromId: string; toId: string }> = []

  const spanMap = new Map<string, number>()
  const primaryExtent = (w: number, h: number) => (direction === 'TB' ? w : h)
  const siblingGap = direction === 'TB' ? TB_GAP_X : LR_GAP_Y
  const layerStride =
    direction === 'TB' ? AGENT_NODE_HEIGHT + TB_GAP_Y : AGENT_NODE_WIDTH + LR_GAP_X

  const measureBranch = (branch: OrgTreeNode): number => {
    const selfSize = primaryExtent(AGENT_NODE_WIDTH, AGENT_NODE_HEIGHT)
    if (branch.children.length === 0) {
      spanMap.set(branch.node.session_id, selfSize)
      return selfSize
    }
    const childSpans = branch.children.map((c) => measureBranch(c))
    const totalChildren =
      childSpans.reduce((acc, v) => acc + v, 0) + siblingGap * Math.max(0, childSpans.length - 1)
    const span = Math.max(selfSize, totalChildren)
    spanMap.set(branch.node.session_id, span)
    return span
  }

  for (const root of commandRoots) measureBranch(root)
  for (const branch of manualBranches) measureBranch(branch)

  const registerAgentBranch = (branch: OrgTreeNode, depth: number, spanStart: number): void => {
    const span = spanMap.get(branch.node.session_id) ?? primaryExtent(AGENT_NODE_WIDTH, AGENT_NODE_HEIGHT)
    const selfPrimary = primaryExtent(AGENT_NODE_WIDTH, AGENT_NODE_HEIGHT)
    const centeredOffset = spanStart + (span - selfPrimary) / 2
    const x =
      direction === 'TB' ? CANVAS_PADDING + centeredOffset : CANVAS_PADDING + depth * layerStride
    const y =
      direction === 'TB' ? CANVAS_PADDING + depth * layerStride : CANVAS_PADDING + centeredOffset

    const pending = actionsBySession.get(branch.node.session_id) ?? []
    const gNode: OrgGraphNode = {
      id: branch.node.session_id,
      kind: 'agent',
      tier: branch.node.tier,
      layer: depth,
      x: Math.round(x),
      y: Math.round(y),
      width: AGENT_NODE_WIDTH,
      height: AGENT_NODE_HEIGHT,
      label: nodeDisplayName(branch.node, branch.node.session_id),
      state: branch.node.state,
      active: branch.node.state === 'streaming',
      blocked: isNodeBlocked(branch.node, pending.length),
      node: branch.node,
      repoLabel: repoLabelForNode(branch.node, branch.lease?.repoRoot),
      pendingActions: pending
    }
    graphNodes.push(gNode)
    nodeById.set(gNode.id, gNode)

    let cursor = spanStart
    if (branch.children.length > 0) {
      const childSpans = branch.children.map(
        (c) => spanMap.get(c.node.session_id) ?? primaryExtent(AGENT_NODE_WIDTH, AGENT_NODE_HEIGHT)
      )
      const totalChildren =
        childSpans.reduce((acc, v) => acc + v, 0) +
        siblingGap * Math.max(0, childSpans.length - 1)
      cursor = spanStart + Math.max(0, (span - totalChildren) / 2)
      for (let i = 0; i < branch.children.length; i += 1) {
        const child = branch.children[i]
        dispatchLinks.push({ fromId: branch.node.session_id, toId: child.node.session_id })
        registerAgentBranch(child, depth + 1, cursor)
        cursor += childSpans[i] + siblingGap
      }
    }
  }

  let rootCursor = 0
  for (const root of commandRoots) {
    const span = spanMap.get(root.node.session_id) ?? primaryExtent(AGENT_NODE_WIDTH, AGENT_NODE_HEIGHT)
    registerAgentBranch(root, 0, rootCursor)
    rootCursor += span + siblingGap * 1.4
  }

  if (manualBranches.length > 0) {
    const manualBaseDepth = commandRoots.length > 0 ? 1 : 0
    let manualCursor = rootCursor > 0 ? rootCursor + siblingGap * 0.6 : 0
    for (const branch of manualBranches) {
      const span =
        spanMap.get(branch.node.session_id) ?? primaryExtent(AGENT_NODE_WIDTH, AGENT_NODE_HEIGHT)
      registerAgentBranch(branch, manualBaseDepth, manualCursor)
      manualCursor += span + siblingGap
    }
    rootCursor = manualCursor
  }

  const visibleBlackboards = blackboards.filter((bb) =>
    bb.members.some((m) => nodeById.has(m.sessionId))
  )
  if (visibleBlackboards.length > 0) {
    const maxAgentLayer = graphNodes.reduce((acc, n) => Math.max(acc, n.layer), 0)
    const bbLayer = maxAgentLayer + 1
    const bbPrimary = primaryExtent(BLACKBOARD_NODE_WIDTH, BLACKBOARD_NODE_HEIGHT)
    let bbCursor = 0
    for (const bb of visibleBlackboards) {
      const id = `bb:${bb.key}`
      const participants = bb.members
        .map((m) => nodeById.get(m.sessionId))
        .filter((n): n is OrgGraphNode => Boolean(n))
      const avgPrimary =
        participants.length > 0
          ? participants.reduce(
              (acc, n) =>
                acc +
                (direction === 'TB'
                  ? n.x + n.width / 2 - CANVAS_PADDING
                  : n.y + n.height / 2 - CANVAS_PADDING),
              0
            ) / participants.length
          : bbCursor + bbPrimary / 2
      const preferredStart = Math.max(bbCursor, avgPrimary - bbPrimary / 2)
      const x =
        direction === 'TB'
          ? CANVAS_PADDING + preferredStart
          : CANVAS_PADDING + bbLayer * layerStride
      const y =
        direction === 'TB'
          ? CANVAS_PADDING + bbLayer * layerStride
          : CANVAS_PADDING + preferredStart

      const bbNode: OrgGraphNode = {
        id,
        kind: 'blackboard',
        tier: 'Blackboard',
        layer: bbLayer,
        x: Math.round(x),
        y: Math.round(y),
        width: BLACKBOARD_NODE_WIDTH,
        height: BLACKBOARD_NODE_HEIGHT,
        label: bb.boardKey,
        state: bb.visibility === 'blind' ? 'blocked' : 'streaming',
        active: bb.visibility !== 'blind',
        blocked: false,
        pendingActions: [],
        blackboard: bb
      }
      graphNodes.push(bbNode)
      nodeById.set(id, bbNode)
      bbCursor = preferredStart + bbPrimary + siblingGap
    }
  }

  // Guarantee zero overlap within every layer along the primary axis
  const byLayer = new Map<number, OrgGraphNode[]>()
  for (const n of graphNodes) {
    const bucket = byLayer.get(n.layer) || []
    bucket.push(n)
    byLayer.set(n.layer, bucket)
  }
  for (const layerNodes of byLayer.values()) {
    layerNodes.sort((a, b) => (direction === 'TB' ? a.x - b.x : a.y - b.y))
    for (let i = 1; i < layerNodes.length; i += 1) {
      const prev = layerNodes[i - 1]
      const cur = layerNodes[i]
      if (direction === 'TB') {
        const minX = prev.x + prev.width + MIN_COLLISION_GAP
        if (cur.x < minX) cur.x = minX
      } else {
        const minY = prev.y + prev.height + MIN_COLLISION_GAP
        if (cur.y < minY) cur.y = minY
      }
    }
  }

  // Build deduplicated directed edges with smooth bezier curves
  const graphEdges: OrgGraphEdge[] = []
  const pairOffsetCounts = new Map<string, number>()
  const nextOffset = (a: string, b: string): number => {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`
    const n = pairOffsetCounts.get(key) ?? 0
    pairOffsetCounts.set(key, n + 1)
    return n
  }

  const seenDispatch = new Set<string>()
  for (const link of dispatchLinks) {
    const dedupeKey = `${link.fromId}->${link.toId}`
    if (seenDispatch.has(dedupeKey)) continue
    seenDispatch.add(dedupeKey)
    const src = nodeById.get(link.fromId)
    const dst = nodeById.get(link.toId)
    if (!src || !dst) continue
    const geom = buildCubicPath(src, dst, direction, nextOffset(src.id, dst.id))
    graphEdges.push({
      id: `dispatch:${link.fromId}:${link.toId}`,
      kind: 'dispatch',
      fromId: src.id,
      toId: dst.id,
      path: geom.path,
      labelX: geom.labelX,
      labelY: geom.labelY,
      active: dst.active,
      blocked: dst.blocked
    })
  }

  const seenEdgeIds = new Set<string>()
  for (const edge of rawEdges) {
    if (
      edge.kind !== 'cross_window_req' &&
      edge.kind !== 'task_lifetime' &&
      edge.kind !== 'proactive_watch'
    ) {
      continue
    }
    if (seenEdgeIds.has(edge.edge_id)) continue
    seenEdgeIds.add(edge.edge_id)
    const src = nodeById.get(edge.from_sid)
    const dst = nodeById.get(edge.to_sid)
    if (!src || !dst || src.id === dst.id) continue

    const kind: OrgGraphEdgeKind = edge.kind === 'proactive_watch' ? 'watch' : 'cross_window'
    const preview = typeof edge.meta?.preview === 'string' ? edge.meta.preview.trim() : ''
    const geom = buildCubicPath(src, dst, direction, nextOffset(src.id, dst.id))
    graphEdges.push({
      id: edge.edge_id,
      kind,
      fromId: src.id,
      toId: dst.id,
      path: geom.path,
      label: kind === 'cross_window' ? `#${edge.seq}` : '监控',
      tooltip: preview || (edge.kind === 'task_lifetime' ? '生命周期回调' : '跨窗协作'),
      labelX: geom.labelX,
      labelY: geom.labelY,
      active: src.active || dst.active,
      blocked: src.blocked || dst.blocked,
      seq: edge.seq
    })
  }

  for (const bb of visibleBlackboards) {
    const bbId = `bb:${bb.key}`
    const bbNode = nodeById.get(bbId)
    if (!bbNode) continue
    const seenMembers = new Set<string>()
    for (const member of bb.members) {
      if (seenMembers.has(member.sessionId)) continue
      seenMembers.add(member.sessionId)
      const agentNode = nodeById.get(member.sessionId)
      if (!agentNode) continue
      const geom = buildCubicPath(agentNode, bbNode, direction, nextOffset(agentNode.id, bbNode.id))
      graphEdges.push({
        id: member.edgeId,
        kind: 'blackboard',
        fromId: agentNode.id,
        toId: bbNode.id,
        path: geom.path,
        label: `R${bb.round}/${bb.maxRounds}`,
        tooltip: `黑板 ${bb.boardKey} (${bb.visibility})`,
        labelX: geom.labelX,
        labelY: geom.labelY,
        active: bb.visibility !== 'blind',
        blocked: false,
        seq: member.seq
      })
    }
  }

  const bounds = computeRectBounds(graphNodes)

  const commandNodeIds = new Set<string>()
  const collectBranchIds = (b: OrgTreeNode) => {
    commandNodeIds.add(b.node.session_id)
    for (const c of b.children) collectBranchIds(c)
  }
  const commanderRoot = commandRoots.find(
    (r) => r.node.tier === 'L0_Commander' || subtreeHasState(r, (n) => n.tier === 'L0_Commander')
  )
  if (commanderRoot) {
    collectBranchIds(commanderRoot)
  } else {
    for (const r of commandRoots) collectBranchIds(r)
  }
  const focusNodes = graphNodes.filter(
    (n) => n.kind === 'agent' && (commandNodeIds.has(n.id) || n.active || n.blocked)
  )
  const focusBounds = focusNodes.length > 0 ? computeRectBounds(focusNodes) : bounds

  const maxDepth = graphNodes.reduce((acc, n) => Math.max(acc, n.layer), 0)
  return {
    direction,
    unitBoxes: [],
    nodes: graphNodes,
    edges: graphEdges,
    bounds,
    focusBounds,
    nodeById,
    maxDepth,
    hiddenHistoryCount,
    adhocUnitKey: null,
    adhocNodeCount: 0,
    adhocCollapsed: false
  }
}

/**
 * Computes the complete upstream (callers/ancestors) and downstream (callees/descendants)
 * node & edge sets connected to `focusId` for hover/selection chain highlighting.
 */
export function computeHighlightedChain(
  focusId: string | null,
  edges: readonly OrgGraphEdge[]
): { nodeIds: Set<string>; edgeIds: Set<string> } {
  const nodeIds = new Set<string>()
  const edgeIds = new Set<string>()
  if (!focusId) return { nodeIds, edgeIds }

  nodeIds.add(focusId)

  const outgoing = new Map<string, OrgGraphEdge[]>()
  const incoming = new Map<string, OrgGraphEdge[]>()
  for (const e of edges) {
    const out = outgoing.get(e.fromId) || []
    out.push(e)
    outgoing.set(e.fromId, out)
    const inc = incoming.get(e.toId) || []
    inc.push(e)
    incoming.set(e.toId, inc)
  }

  const downQueue = [focusId]
  const visitedDown = new Set<string>([focusId])
  while (downQueue.length > 0) {
    const cur = downQueue.shift()!
    for (const edge of outgoing.get(cur) || []) {
      edgeIds.add(edge.id)
      nodeIds.add(edge.toId)
      if (!visitedDown.has(edge.toId)) {
        visitedDown.add(edge.toId)
        downQueue.push(edge.toId)
      }
    }
  }

  const upQueue = [focusId]
  const visitedUp = new Set<string>([focusId])
  while (upQueue.length > 0) {
    const cur = upQueue.shift()!
    for (const edge of incoming.get(cur) || []) {
      edgeIds.add(edge.id)
      nodeIds.add(edge.fromId)
      if (!visitedUp.has(edge.fromId)) {
        visitedUp.add(edge.fromId)
        upQueue.push(edge.fromId)
      }
    }
  }

  return { nodeIds, edgeIds }
}

/**
 * Computes a centered pan+zoom viewport fitting `bounds` comfortably inside
 * `(containerWidth, containerHeight)`.
 */
export function computeFitViewport(
  bounds: OrgGraphBounds,
  containerWidth: number,
  containerHeight: number,
  opts?: {
    minScale?: number
    maxScale?: number
    padding?: number
    focusBounds?: OrgGraphBounds
  }
): OrgViewport {
  const minScale = opts?.minScale ?? 0.52
  const maxScale = opts?.maxScale ?? 1.15
  const pad = opts?.padding ?? 18
  const safeW = Math.max(160, containerWidth - pad * 2)
  const safeH = Math.max(140, containerHeight - pad * 2)

  const fullGraphW = Math.max(1, bounds.width)
  const fullGraphH = Math.max(1, bounds.height)
  const fullFitsAtMin = fullGraphW * minScale <= safeW && fullGraphH * minScale <= safeH

  const useFocus = Boolean(
    opts?.focusBounds &&
      (containerWidth < 640 || !fullFitsAtMin) &&
      (opts.focusBounds.width < bounds.width || opts.focusBounds.height < bounds.height)
  )
  const target = useFocus && opts?.focusBounds ? opts.focusBounds : bounds

  const graphW = Math.max(1, target.width)
  const graphH = Math.max(1, target.height)
  const rawScale = Math.min(safeW / graphW, safeH / graphH)
  const scale = Number(Math.min(maxScale, Math.max(minScale, rawScale)).toFixed(3))
  const scaledW = graphW * scale
  const scaledH = graphH * scale

  const x =
    scaledW <= containerWidth
      ? Math.round((containerWidth - scaledW) / 2 - target.minX * scale)
      : Math.round(pad - target.minX * scale)
  const y =
    scaledH <= containerHeight
      ? Math.round((containerHeight - scaledH) / 2 - target.minY * scale)
      : Math.round(pad - target.minY * scale)
  return { x, y, scale }
}
