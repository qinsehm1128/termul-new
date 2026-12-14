import {
  buildOrgTree,
  groupBlackboards,
  nodeDisplayName,
  type BlackboardGroup,
  type OrgTreeNode
} from './org-store'
import type { OrgActionQueueItem, OrgTopologyEdge, OrgTopologyNode } from './types'

export type OrgGraphDirection = 'TB' | 'LR'
export type OrgNodeFilter = 'all' | 'running' | 'blocked'
export type OrgGraphEdgeKind = 'dispatch' | 'cross_window' | 'blackboard' | 'watch'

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
  nodes: OrgGraphNode[]
  edges: OrgGraphEdge[]
  bounds: OrgGraphBounds
  focusBounds: OrgGraphBounds
  nodeById: Map<string, OrgGraphNode>
  maxDepth: number
  hiddenHistoryCount: number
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

export function matchesNodeFilter(node: OrgTopologyNode, filter: OrgNodeFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'running') return node.state === 'streaming'
  return node.state === 'blocked' || node.state === 'waiting_approval'
}

function isNodeBlocked(node: OrgTopologyNode, pendingCount: number): boolean {
  return node.state === 'blocked' || node.state === 'waiting_approval' || pendingCount > 0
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

function countTreeNodes(branch: OrgTreeNode): number {
  return 1 + branch.children.reduce((acc, c) => acc + countTreeNodes(c), 0)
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

function computeNodesBounds(nodes: readonly OrgGraphNode[]): OrgGraphBounds {
  if (nodes.length === 0) {
    return { minX: 0, minY: 0, maxX: 320, maxY: 220, width: 320, height: 220 }
  }
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const n of nodes) {
    if (n.x < minX) minX = n.x
    if (n.y < minY) minY = n.y
    if (n.x + n.width > maxX) maxX = n.x + n.width
    if (n.y + n.height > maxY) maxY = n.y + n.height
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

/**
 * Pure deterministic layered layout engine:
 * - L0 Commander -> L1 Officers -> L2 Subagents -> deeper descendants
 * - External manual terminals placed cleanly in a non-overlapping lane
 * - Gated blackboards materialized as compact room nodes linked to participating agents
 * - Zero box overlaps guaranteed across every layer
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
  }
): OrgGraphLayout {
  const direction: OrgGraphDirection = opts?.direction ?? 'TB'
  const filter: OrgNodeFilter = opts?.filter ?? 'all'
  const hideHistory: boolean = opts?.hideHistory ?? false
  const activeSessionId = opts?.activeSessionId ?? null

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
  // Keep unused helper reference clean if tree pruning ever needs full subtree counts
  void countTreeNodes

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

  // Place manual terminals cleanly in a dedicated lane so they never collide with command roots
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

  // Materialize gated blackboard hub nodes connected to visible participating agents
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

  // 1. Hierarchical dispatch edges (parent -> child)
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

  // 2. Cross-window / task-lifetime / proactive-watch edges
  // Strictly skip structural/hierarchical edge kinds (`parent_child`, `repo_lease`, `blackboard_member`)
  // so they never double-render as purple dashed `cross_window` lines on top of `dispatch` edges.
  const seenEdgeIds = new Set<string>()
  for (const edge of rawEdges) {
    if (
      edge.kind === 'repo_lease' ||
      edge.kind === 'blackboard_member' ||
      edge.kind === 'parent_child'
    ) {
      continue
    }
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

  // 3. Blackboard membership edges (agent -> blackboard hub)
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

  // Compute full graph bounds + primary focus bounds (L0 Commander & active command subtree)
  const bounds = computeNodesBounds(graphNodes)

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
  const focusBounds = focusNodes.length > 0 ? computeNodesBounds(focusNodes) : bounds

  const maxDepth = graphNodes.reduce((acc, n) => Math.max(acc, n.layer), 0)
  return {
    direction,
    nodes: graphNodes,
    edges: graphEdges,
    bounds,
    focusBounds,
    nodeById,
    maxDepth,
    hiddenHistoryCount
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

  // BFS downstream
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

  // BFS upstream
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
  const fullFitsAtMin =
    fullGraphW * minScale <= safeW && fullGraphH * minScale <= safeH

  // On narrow viewports (< 640px) or whenever the full graph would overflow at minScale,
  // target `focusBounds` (L0 Commander + active command subtree) so L0 always stays in the first screen!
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

  // If even the focused target exceeds the viewport at minScale, anchor top-left of target
  // instead of centering blindly so L0 Commander is never pushed off-screen.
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
