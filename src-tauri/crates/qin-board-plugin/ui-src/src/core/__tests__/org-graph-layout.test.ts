import { describe, expect, it } from 'vitest'
import {
  buildOrgGraphLayout,
  computeFitViewport,
  computeHighlightedChain,
  type OrgGraphNode
} from '../org-graph-layout'
import type { OrgActionQueueItem, OrgTopologyEdge, OrgTopologyNode } from '../types'

function makeNode(overrides: Partial<OrgTopologyNode> & { session_id: string }): OrgTopologyNode {
  return {
    parent_session_id: null,
    tier: 'L2_Subagent',
    state: 'idle',
    title: null,
    role: null,
    model: null,
    cwd: null,
    todos_done: 0,
    todos_total: 0,
    active_task: null,
    elapsed_ms: null,
    budget_pct: null,
    escalation_tier: null,
    shared_dirty_contention: false,
    attached_clients: 0,
    output_tail: null,
    ...overrides
  }
}

function makeEdge(
  overrides: Partial<OrgTopologyEdge> & {
    edge_id: string
    kind: string
    from_sid: string
    to_sid: string
  }
): OrgTopologyEdge {
  return {
    seq: 1,
    state: 'active',
    meta: {},
    ...overrides
  }
}

function boxesOverlap(a: OrgGraphNode, b: OrgGraphNode): boolean {
  return !(
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  )
}

describe('org-graph-layout engine', () => {
  const nodes: OrgTopologyNode[] = [
    makeNode({ session_id: 'cmd', tier: 'L0_Commander', state: 'streaming', title: '总控' }),
    makeNode({
      session_id: 'off-1',
      parent_session_id: 'cmd',
      tier: 'L1_Officer',
      state: 'streaming',
      title: 'auth-officer',
      cwd: '/repo/erp-api'
    }),
    makeNode({
      session_id: 'off-2',
      parent_session_id: 'cmd',
      tier: 'L1_Officer',
      state: 'idle',
      title: 'ui-officer'
    }),
    makeNode({
      session_id: 'sub-1',
      parent_session_id: 'off-1',
      tier: 'L2_Subagent',
      state: 'waiting_approval',
      title: 'auth-test'
    }),
    makeNode({
      session_id: 'sub-2',
      parent_session_id: 'off-1',
      tier: 'L2_Subagent',
      state: 'streaming',
      title: 'auth-impl'
    }),
    makeNode({
      session_id: 'term-1',
      tier: 'Manual_Terminal',
      state: 'idle',
      title: 'ops-ssh'
    })
  ]

  const edges: OrgTopologyEdge[] = [
    makeEdge({
      edge_id: 'cw:1',
      kind: 'cross_window_req',
      from_sid: 'off-1',
      to_sid: 'cmd',
      seq: 2,
      meta: { preview: '同步鉴权进度' }
    }),
    makeEdge({
      edge_id: 'bb:cmd:arch:off-1',
      kind: 'blackboard_member',
      from_sid: 'off-1',
      to_sid: 'cmd',
      seq: 1,
      meta: { board_key: 'arch', round: 2, max_rounds: 3, visibility: 'blind' }
    }),
    makeEdge({
      edge_id: 'bb:cmd:arch:off-2',
      kind: 'blackboard_member',
      from_sid: 'off-2',
      to_sid: 'cmd',
      seq: 2,
      meta: { board_key: 'arch', round: 2, max_rounds: 3, visibility: 'blind' }
    })
  ]

  const actions: OrgActionQueueItem[] = [
    {
      action_id: 'a1',
      kind: 'child_permission',
      session_id: 'sub-1',
      parent_session_id: 'off-1',
      summary: 'git push',
      tool_name: 'bash',
      created_at_ms: Date.now()
    }
  ]

  it('lays out L0 -> L1 -> L2 hierarchically with zero node overlaps in both TB and LR directions', () => {
    for (const direction of ['TB', 'LR'] as const) {
      const layout = buildOrgGraphLayout(nodes, edges, actions, { direction })
      // 6 agent/terminal nodes + 1 blackboard room node
      expect(layout.nodes).toHaveLength(7)

      const cmd = layout.nodeById.get('cmd')!
      const off1 = layout.nodeById.get('off-1')!
      const sub1 = layout.nodeById.get('sub-1')!
      expect(cmd.layer).toBe(0)
      expect(off1.layer).toBe(1)
      expect(sub1.layer).toBe(2)

      if (direction === 'TB') {
        expect(cmd.y).toBeLessThan(off1.y)
        expect(off1.y).toBeLessThan(sub1.y)
      } else {
        expect(cmd.x).toBeLessThan(off1.x)
        expect(off1.x).toBeLessThan(sub1.x)
      }

      // Pairwise non-overlap invariant across ALL nodes (agents, manual terminals, blackboards)
      for (let i = 0; i < layout.nodes.length; i += 1) {
        for (let j = i + 1; j < layout.nodes.length; j += 1) {
          expect(boxesOverlap(layout.nodes[i], layout.nodes[j])).toBe(false)
        }
      }

      // Generates directed SVG cubic paths for dispatch, cross_window, and blackboard edges
      expect(layout.edges.some((e) => e.kind === 'dispatch' && e.fromId === 'cmd' && e.toId === 'off-1')).toBe(true)
      expect(layout.edges.some((e) => e.kind === 'dispatch' && e.fromId === 'off-1' && e.toId === 'sub-1' && e.blocked)).toBe(true)
      expect(layout.edges.some((e) => e.kind === 'cross_window' && e.label === '#2')).toBe(true)
      expect(layout.edges.filter((e) => e.kind === 'blackboard')).toHaveLength(2)
      for (const e of layout.edges) {
        expect(e.path.startsWith('M ')).toBe(true)
        expect(e.path).toContain(' C ')
      }
    }
  })

  it('traces full upstream and downstream invocation chains while excluding disconnected siblings', () => {
    const layout = buildOrgGraphLayout(nodes, edges, actions, { direction: 'TB' })
    const chain = computeHighlightedChain('sub-1', layout.edges)

    // sub-1 upstream reaches off-1 and cmd; disconnected manual terminal term-1 is excluded
    expect(chain.nodeIds.has('sub-1')).toBe(true)
    expect(chain.nodeIds.has('off-1')).toBe(true)
    expect(chain.nodeIds.has('cmd')).toBe(true)
    expect(chain.nodeIds.has('term-1')).toBe(false)
    expect(chain.edgeIds.has('dispatch:off-1:sub-1')).toBe(true)
    expect(chain.edgeIds.has('dispatch:cmd:off-1')).toBe(true)
  })

  it('filters to blocked nodes while keeping ancestor path connected and computes safe Fit View bounds', () => {
    const blockedLayout = buildOrgGraphLayout(nodes, edges, actions, {
      direction: 'TB',
      filter: 'blocked'
    })
    const ids = blockedLayout.nodes.map((n) => n.id)
    expect(ids).toContain('sub-1')
    expect(ids).toContain('off-1')
    expect(ids).toContain('cmd')
    expect(ids).not.toContain('term-1')
    expect(ids).not.toContain('off-2')

    // Narrow 300px container scales down cleanly within safe clamp bounds
    const narrow = computeFitViewport(blockedLayout.bounds, 300, 360)
    expect(narrow.scale).toBeGreaterThanOrEqual(0.42)
    expect(narrow.scale).toBeLessThanOrEqual(1.1)

    // Wide 900px container stays crisp and centered
    const wide = computeFitViewport(blockedLayout.bounds, 900, 640)
    expect(wide.scale).toBeGreaterThan(narrow.scale)
  })

  it('lays out arbitrary 4-level (L0 -> L1 -> L2 -> L3) parent chains including attached windows and folds sleeping/idle historical subagents cleanly', () => {
    const deepNodes: OrgTopologyNode[] = [
      makeNode({ session_id: 'l0', tier: 'L0_Commander', state: 'idle', title: '总控' }),
      makeNode({
        session_id: 'l1-hosted',
        parent_session_id: 'l0',
        tier: 'Manual_Terminal',
        state: 'streaming',
        title: 'termul-window'
      }),
      makeNode({
        session_id: 'l2-worker',
        parent_session_id: 'l1-hosted',
        tier: 'L2_Subagent',
        state: 'streaming',
        title: 'lane-worker'
      }),
      makeNode({
        session_id: 'l3-grandchild',
        parent_session_id: 'l2-worker',
        tier: 'L2_Subagent',
        state: 'streaming',
        title: 'leaf-verifier'
      }),
      makeNode({
        session_id: 'l2-old-review-1',
        parent_session_id: 'l1-hosted',
        tier: 'L2_Subagent',
        state: 'sleeping',
        title: 'old-review-1'
      }),
      makeNode({
        session_id: 'l2-old-review-2',
        parent_session_id: 'l1-hosted',
        tier: 'L2_Subagent',
        state: 'idle',
        title: 'old-review-2'
      })
    ]

    // Default focused view (hideHistory: true) folds the 2 historical subagents while preserving full 4-level live chain
    const focused = buildOrgGraphLayout(deepNodes, [], [], { direction: 'TB', hideHistory: true })
    expect(focused.hiddenHistoryCount).toBe(2)
    expect(focused.maxDepth).toBe(3)
    expect(focused.nodes.map((n) => n.id)).toEqual(['l0', 'l1-hosted', 'l2-worker', 'l3-grandchild'])
    const n0 = focused.nodeById.get('l0')!
    const n1 = focused.nodeById.get('l1-hosted')!
    const n2 = focused.nodeById.get('l2-worker')!
    const n3 = focused.nodeById.get('l3-grandchild')!
    expect([n0.layer, n1.layer, n2.layer, n3.layer]).toEqual([0, 1, 2, 3])
    expect(n0.y).toBeLessThan(n1.y)
    expect(n1.y).toBeLessThan(n2.y)
    expect(n2.y).toBeLessThan(n3.y)
    expect(focused.edges.map((e) => `${e.fromId}->${e.toId}`)).toEqual([
      'l0->l1-hosted',
      'l1-hosted->l2-worker',
      'l2-worker->l3-grandchild'
    ])

    // Expanding history reveals all 6 nodes with zero overlaps
    const full = buildOrgGraphLayout(deepNodes, [], [], { direction: 'TB', hideHistory: false })
    expect(full.hiddenHistoryCount).toBe(0)
    expect(full.nodes).toHaveLength(6)
    for (let i = 0; i < full.nodes.length; i += 1) {
      for (let j = i + 1; j < full.nodes.length; j += 1) {
        expect(boxesOverlap(full.nodes[i], full.nodes[j])).toBe(false)
      }
    }
  })

  it('skips parent_child edges to prevent duplicate cross_window purple edges, prioritizes L0 subtree first, and keeps L0 visible on narrow mobile viewports', () => {
    const mobileNodes: OrgTopologyNode[] = [
      // Deliberately put idle manual terminals and secondary roots BEFORE L0 in raw input
      ...Array.from({ length: 6 }, (_, i) =>
        makeNode({
          session_id: `term-idle-${i}`,
          tier: 'Manual_Terminal',
          state: 'idle',
          title: `idle-term-${i}`
        })
      ),
      makeNode({
        session_id: 'off-active',
        parent_session_id: 'cmd-root',
        tier: 'L1_Officer',
        state: 'streaming',
        title: 'active-window'
      }),
      makeNode({
        session_id: 'sub-live',
        parent_session_id: 'off-active',
        tier: 'L2_Subagent',
        state: 'streaming',
        title: 'live-worker'
      }),
      makeNode({
        session_id: 'cmd-root',
        tier: 'L0_Commander',
        state: 'idle',
        title: 'Hub 总控'
      })
    ]

    const rawEdges: OrgTopologyEdge[] = [
      makeEdge({
        edge_id: 'pc:1',
        kind: 'parent_child',
        from_sid: 'cmd-root',
        to_sid: 'off-active',
        seq: 1
      }),
      makeEdge({
        edge_id: 'pc:2',
        kind: 'parent_child',
        from_sid: 'off-active',
        to_sid: 'sub-live',
        seq: 3
      }),
      makeEdge({
        edge_id: 'cw:real',
        kind: 'cross_window_req',
        from_sid: 'off-active',
        to_sid: 'cmd-root',
        seq: 5,
        meta: { preview: '真实跨窗请求' }
      })
    ]

    const layout = buildOrgGraphLayout(mobileNodes, rawEdges, [], { direction: 'TB' })

    // 1. parent_child must NOT produce duplicate cross_window edges on top of dispatch edges
    const crossEdges = layout.edges.filter((e) => e.kind === 'cross_window')
    expect(crossEdges).toHaveLength(1)
    expect(crossEdges[0].id).toBe('cw:real')
    expect(crossEdges[0].label).toBe('#5')
    expect(layout.edges.filter((e) => e.kind === 'dispatch')).toHaveLength(2)

    // 2. L0 Commander is placed first (leftmost in TB, topmost in LR) ahead of all 6 idle terminals
    const cmdNode = layout.nodeById.get('cmd-root')!
    const firstIdleTerm = layout.nodeById.get('term-idle-0')!
    expect(cmdNode.x).toBeLessThan(firstIdleTerm.x)

    // 3. On a narrow 390x520 mobile viewport, Fit View focuses L0 + active subtree into first screen
    const vp = computeFitViewport(layout.bounds, 390, 520, { focusBounds: layout.focusBounds })
    const screenLeft = vp.x + cmdNode.x * vp.scale
    const screenRight = vp.x + (cmdNode.x + cmdNode.width) * vp.scale
    const screenTop = vp.y + cmdNode.y * vp.scale
    expect(screenLeft).toBeGreaterThanOrEqual(0)
    expect(screenRight).toBeLessThanOrEqual(390)
    expect(screenTop).toBeGreaterThanOrEqual(0)
    expect(screenTop).toBeLessThan(260)
  })

  it('builds Plan B unit container boxes (HQ -> Repo -> collapsible Adhoc) with honest edges and zero fake L0->human solid lines', () => {
    const units = [
      {
        unit_key: 'hq',
        label: 'Hub Commander',
        kind: 'headquarters',
        lead_session_id: 'ses-hq',
        active_count: 0,
        total_count: 1
      },
      {
        unit_key: 'repo:/repo/cea-jcode',
        label: 'cea-jcode',
        kind: 'repo',
        repo_root: '/repo/cea-jcode',
        lead_session_id: 'ses-lead',
        active_count: 2,
        total_count: 3
      },
      {
        unit_key: 'adhoc',
        label: '独立终端',
        kind: 'adhoc',
        active_count: 0,
        total_count: 2
      }
    ]

    const unitNodes: OrgTopologyNode[] = [
      makeNode({
        session_id: 'ses-hq',
        tier: 'L0_Commander',
        state: 'idle',
        title: 'Hub Commander',
        unit_key: 'hq',
        origin: 'human',
        driver: 'human'
      }),
      makeNode({
        session_id: 'ses-lead',
        parent_session_id: 'ses-hq',
        tier: 'L1_Officer',
        state: 'streaming',
        title: 'cea-jcode 主窗',
        unit_key: 'repo:/repo/cea-jcode',
        origin: 'commander',
        spawned_by: 'ses-hq',
        driver: 'unit_lead'
      }),
      makeNode({
        session_id: 'ses-sub',
        parent_session_id: 'ses-lead',
        tier: 'L2_Subagent',
        state: 'streaming',
        title: 'worker-1',
        unit_key: 'repo:/repo/cea-jcode',
        origin: 'subagent',
        spawned_by: 'ses-lead',
        driver: 'commander_managed'
      }),
      makeNode({
        session_id: 'ses-human-repo',
        parent_session_id: null,
        tier: 'Manual_Terminal',
        state: 'idle',
        title: '我的终端',
        unit_key: 'repo:/repo/cea-jcode',
        origin: 'human',
        driver: 'human'
      }),
      makeNode({
        session_id: 'ses-adhoc-1',
        tier: 'Manual_Terminal',
        state: 'idle',
        title: 'ops-1',
        unit_key: 'adhoc',
        origin: 'human',
        driver: 'human'
      }),
      makeNode({
        session_id: 'ses-adhoc-2',
        tier: 'Manual_Terminal',
        state: 'idle',
        title: 'ops-2',
        unit_key: 'adhoc',
        origin: 'human',
        driver: 'human'
      })
    ]

    const unitEdges: OrgTopologyEdge[] = [
      makeEdge({
        edge_id: 'delegate:ses-hq->ses-lead',
        kind: 'delegate',
        from_sid: 'ses-hq',
        to_sid: 'ses-lead',
        seq: 1
      }),
      // Even if a rogue/legacy delegate edge tried to point to a human-opened window without spawned_by, honesty guard rejects it!
      makeEdge({
        edge_id: 'delegate:fake-human',
        kind: 'delegate',
        from_sid: 'ses-hq',
        to_sid: 'ses-human-repo',
        seq: 2
      }),
      makeEdge({
        edge_id: 'cw:1',
        kind: 'cross_window_req',
        from_sid: 'ses-lead',
        to_sid: 'ses-hq',
        seq: 4
      })
    ]

    const layout = buildOrgGraphLayout(unitNodes, unitEdges, [], {
      direction: 'TB',
      units,
      collapseAdhoc: true
    })

    // 3 unit boxes in deterministic HQ -> Repo -> Adhoc order, with Adhoc collapsed by default
    expect(layout.unitBoxes.map((b) => b.unitKey)).toEqual([
      'hq',
      'repo:/repo/cea-jcode',
      'adhoc'
    ])
    const hqBox = layout.unitBoxes[0]
    const repoBox = layout.unitBoxes[1]
    const adhocBox = layout.unitBoxes[2]
    expect(hqBox.y + hqBox.height).toBeLessThanOrEqual(repoBox.y)
    expect(repoBox.y + repoBox.height).toBeLessThanOrEqual(adhocBox.y)
    expect(adhocBox.collapsed).toBe(true)
    expect(layout.adhocCollapsed).toBe(true)
    expect(layout.nodeById.has('ses-adhoc-1')).toBe(false)

    // Honest edges: real dispatch edges (hq->lead, lead->sub) + real cross_window (#4); ZERO fake L0->human solid line!
    const dispatchEdges = layout.edges.filter((e) => e.kind === 'dispatch')
    expect(dispatchEdges.map((e) => `${e.fromId}->${e.toId}`).sort()).toEqual([
      'ses-hq->ses-lead',
      'ses-lead->ses-sub'
    ])
    expect(layout.edges.some((e) => e.toId === 'ses-human-repo')).toBe(false)
    expect(layout.edges.filter((e) => e.kind === 'cross_window')).toHaveLength(1)

    // Expanding adhoc reveals both independent terminal cards with zero pairwise overlap
    const expanded = buildOrgGraphLayout(unitNodes, unitEdges, [], {
      direction: 'TB',
      units,
      collapseAdhoc: false
    })
    expect(expanded.adhocCollapsed).toBe(false)
    expect(expanded.nodeById.has('ses-adhoc-1')).toBe(true)
    expect(expanded.nodeById.has('ses-adhoc-2')).toBe(true)
    for (let i = 0; i < expanded.nodes.length; i += 1) {
      for (let j = i + 1; j < expanded.nodes.length; j += 1) {
        expect(boxesOverlap(expanded.nodes[i], expanded.nodes[j])).toBe(false)
      }
    }
  })
})
