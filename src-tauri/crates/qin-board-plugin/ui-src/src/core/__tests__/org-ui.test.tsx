// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NodeInspectDrawer } from '../../components/NodeInspectDrawer'
import { OrgCapsule } from '../../components/OrgCapsule'
import { OrgTopologyPanel } from '../../components/OrgTopologyPanel'
import { SidePanel } from '../../components/SidePanel'
import type { OrgTopologyState } from '../org-store'
import type { OrgActionQueueItem, OrgTopologyEdge, OrgTopologyNode } from '../types'

afterEach(() => {
  cleanup()
})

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
  overrides: Partial<OrgTopologyEdge> & { edge_id: string; kind: string; from_sid: string; to_sid: string }
): OrgTopologyEdge {
  return {
    seq: 1,
    state: 'active',
    meta: {},
    ...overrides
  }
}

function makeAction(
  overrides: Partial<OrgActionQueueItem> & { action_id: string; session_id: string }
): OrgActionQueueItem {
  return {
    kind: 'child_permission',
    parent_session_id: 'ses-cmd',
    summary: '执行 git push',
    tool_name: 'bash',
    created_at_ms: Date.now() - 240_000,
    ...overrides
  }
}

function makeFixtureState(overrides?: Partial<OrgTopologyState>): OrgTopologyState {
  return {
    status: 'ready',
    hasSnapshot: true,
    error: null,
    rev: 12,
    generatedAtMs: Date.now(),
    units: [],
    nodes: [
      makeNode({
        session_id: 'ses-cmd',
        tier: 'L0_Commander',
        state: 'streaming',
        title: 'Hub 总控',
        active_task: '统筹 Wave 4',
        elapsed_ms: 120_000
      }),
      makeNode({
        session_id: 'ses-off-1',
        parent_session_id: 'ses-cmd',
        tier: 'L1_Officer',
        state: 'streaming',
        title: 'auth-officer',
        role: 'auth',
        cwd: '/repo/erp-api',
        active_task: '鉴权重构',
        budget_pct: 68,
        todos_done: 1,
        todos_total: 2,
        elapsed_ms: 90_000
      }),
      makeNode({
        session_id: 'ses-sub-1',
        parent_session_id: 'ses-off-1',
        tier: 'L2_Subagent',
        state: 'waiting_approval',
        title: 'auth-test',
        active_task: '等待命令审批',
        output_tail: 'running cargo test auth...'
      }),
      makeNode({
        session_id: 'ses-term-1',
        tier: 'Manual_Terminal',
        state: 'streaming',
        title: 'fe-build',
        active_task: 'vite build',
        escalation_tier: 'auto_assist',
        shared_dirty_contention: true
      }),
      makeNode({
        session_id: 'ses-term-2',
        tier: 'Manual_Terminal',
        state: 'idle',
        title: 'ops-ssh',
        escalation_tier: 'UserDetached',
        shared_dirty_contention: false
      })
    ],
    edges: [
      makeEdge({
        edge_id: 'wait:2',
        kind: 'cross_window_req',
        from_sid: 'ses-off-1',
        to_sid: 'ses-cmd',
        seq: 2,
        meta: { preview: '汇总鉴权重构结果' }
      }),
      makeEdge({
        edge_id: 'wait:1',
        kind: 'task_lifetime',
        from_sid: 'ses-sub-1',
        to_sid: 'ses-off-1',
        seq: 1,
        meta: { preview: '跑完单测回调' }
      }),
      makeEdge({
        edge_id: 'lease:/repo/erp-api',
        kind: 'repo_lease',
        from_sid: 'repo:/repo/erp-api',
        to_sid: 'ses-off-1',
        seq: 1,
        meta: { repo_root: '/repo/erp-api', domain: 'auth', officer_id: 'off-1' }
      }),
      makeEdge({
        edge_id: 'bb:ses-cmd:design:ses-off-1',
        kind: 'blackboard_member',
        from_sid: 'ses-off-1',
        to_sid: 'ses-cmd',
        seq: 1,
        state: 'open',
        meta: { board_key: 'design', round: 2, max_rounds: 3, visibility: 'blind' }
      })
    ],
    actionQueue: [
      makeAction({
        action_id: 'act-perm',
        kind: 'child_permission',
        session_id: 'ses-sub-1',
        tool_name: 'bash',
        summary: 'DROP INDEX idx_old'
      }),
      makeAction({
        action_id: 'act-budget',
        kind: 'child_budget',
        session_id: 'ses-off-1',
        tool_name: null,
        summary: '申请增加工具步数',
        requested_tool_steps: 30,
        requested_stall_minutes: 15
      }),
      makeAction({
        action_id: 'act-ask',
        kind: 'ask',
        session_id: 'ses-cmd',
        tool_name: 'ask',
        summary: '请选择发布分支'
      })
    ],
    resolvingActionIds: [],
    ...overrides
  }
}

describe('Wave 4 3-layer progressive disclosure UI', () => {
  it('OrgCapsule reflects running/external counts, red pending badge, and click toggle', () => {
    const onClick = vi.fn()
    const state = makeFixtureState()
    const { rerender } = render(<OrgCapsule state={state} open={false} onClick={onClick} />)

    const btn = screen.getByTestId('org-capsule')
    expect(btn.textContent).toContain('3')
    expect(btn.textContent).toContain('运行')
    expect(btn.textContent).toContain('2')
    expect(btn.textContent).toContain('外部')
    expect(screen.getByTestId('org-capsule-pending').textContent).toContain('3 待拍板')

    fireEvent.click(btn)
    expect(onClick).toHaveBeenCalledTimes(1)

    // Without pending actions, red badge disappears cleanly
    rerender(<OrgCapsule state={makeFixtureState({ actionQueue: [] })} open={true} onClick={onClick} />)
    expect(screen.queryByTestId('org-capsule-pending')).toBeNull()

    // Unsupported daemon hides capsule completely
    rerender(<OrgCapsule state={makeFixtureState({ status: 'unsupported' })} open={false} onClick={onClick} />)
    expect(screen.queryByTestId('org-capsule')).toBeNull()
  })

  it('OrgTopologyPanel renders interactive node-edge topology graph with hover chain highlight, filter, zoom/fit, drawer inspection, and collapsible P0 approvals', async () => {
    const onResolveAction = vi.fn(async () => {})
    const onInspectNode = vi.fn()
    const onLoadNodeTodos = vi.fn(async () => [
      { id: 't1', content: '父任务：改造鉴权', status: 'in_progress' },
      { id: 't1.1', parent: 't1', content: '子任务：补齐单测', status: 'pending' }
    ])

    const state = makeFixtureState()
    const { rerender } = render(
      <OrgTopologyPanel
        state={state}
        activeSessionId="ses-cmd"
        onResync={vi.fn()}
        onResolveAction={onResolveAction}
        onInspectNode={onInspectNode}
        onLoadNodeTodos={onLoadNodeTodos}
      />
    )

    // ① Interactive SVG + HTML graph canvas is the hero view
    expect(screen.getByTestId('org-topology-canvas')).toBeTruthy()
    const svgEdges = screen.getByTestId('org-topology-edges')
    expect(svgEdges.querySelectorAll('[data-testid^="org-edge-"]').length).toBeGreaterThanOrEqual(4)
    expect(screen.getByTestId('org-edge-dispatch:ses-cmd:ses-off-1')).toBeTruthy()
    expect(screen.getByTestId('org-edge-dispatch:ses-off-1:ses-sub-1')).toBeTruthy()
    expect(screen.getByTestId('org-edge-wait:2')).toBeTruthy()
    expect(screen.getByTestId('org-blackboard-node-design').textContent).toContain('blind')
    expect(screen.getByTestId('org-blackboard-node-design').textContent).toContain('R2/3')

    // ② Node cards show repo lease, budget, AutoAttach badge, dirty contention & pending count
    const offNode = screen.getByTestId('org-node-ses-off-1')
    expect(offNode.textContent).toContain('erp-api')
    expect(offNode.textContent).toContain('68%')
    expect(screen.getByTestId('org-node-badge-ses-term-1').textContent).toBe('终端')
    expect(screen.getByTestId('org-node-badge-ses-term-1').textContent).not.toContain('L1')
    expect(screen.getByTestId('org-node-badge-ses-term-2').textContent).toBe('终端')
    expect(screen.getByTestId('org-node-pending-ses-off-1').textContent).toContain('1 待审')
    expect(screen.getByTestId('org-auto-badge-ses-term-1').textContent).toContain('AutoAssist')
    expect(screen.getByTestId('org-dirty-ses-term-1').textContent).toContain('脏树')
    expect(screen.getByTestId('org-auto-badge-ses-term-2').textContent).toContain('UserDetached')
    expect(screen.getByTestId('org-node-pending-ses-sub-1').textContent).toContain('1 待审')

    // ③ Hovering a node highlights its upstream/downstream chain and dims unrelated terminals
    fireEvent.mouseEnter(screen.getByTestId('org-node-ses-sub-1'))
    expect(screen.getByTestId('org-node-ses-sub-1').getAttribute('data-highlighted')).toBe('true')
    expect(screen.getByTestId('org-node-ses-off-1').getAttribute('data-highlighted')).toBe('true')
    expect(screen.getByTestId('org-node-ses-cmd').getAttribute('data-highlighted')).toBe('true')
    expect(screen.getByTestId('org-node-ses-term-2').getAttribute('data-dimmed')).toBe('true')
    expect(screen.getByTestId('org-edge-dispatch:ses-off-1:ses-sub-1').getAttribute('data-highlighted')).toBe('true')
    fireEvent.mouseLeave(screen.getByTestId('org-node-ses-sub-1'))

    // ④ Clicking any node opens NodeInspectDrawer via onInspectNode
    fireEvent.click(offNode)
    expect(onInspectNode).toHaveBeenCalledWith('ses-off-1')

    // ⑤ Zoom in / out, Fit View, and TB <-> LR direction switch work cleanly
    const beforeZoom = screen.getByTestId('org-zoom-readout').textContent
    fireEvent.click(screen.getByTestId('org-zoom-in'))
    expect(screen.getByTestId('org-zoom-readout').textContent).not.toBe(beforeZoom)
    fireEvent.click(screen.getByTestId('org-fit-view'))
    expect(screen.getByTestId('org-direction-toggle').textContent).toContain('纵向')
    fireEvent.click(screen.getByTestId('org-direction-toggle'))
    expect(screen.getByTestId('org-direction-toggle').textContent).toContain('横向')

    // ⑥ Filtering to 'blocked' hides unmatched idle manual terminals and keeps blocked path
    fireEvent.click(screen.getByTestId('org-filter-blocked'))
    expect(screen.queryByTestId('org-node-ses-term-2')).toBeNull()
    expect(screen.getByTestId('org-node-ses-sub-1')).toBeTruthy()
    fireEvent.click(screen.getByTestId('org-filter-all'))
    expect(screen.getByTestId('org-node-ses-term-2')).toBeTruthy()

    // ⑦ Collapsible P0 ActionQueue expands on click for 1-click approve / budget / ask
    expect(screen.getByTestId('org-action-queue')).toBeTruthy()
    expect(screen.queryByTestId('org-action-act-perm')).toBeNull()
    fireEvent.click(screen.getByTestId('org-action-queue-toggle'))

    const permCard = screen.getByTestId('org-action-act-perm')
    fireEvent.click(within(permCard).getByText('批准'))
    await waitFor(() =>
      expect(onResolveAction).toHaveBeenCalledWith({
        action_id: 'act-perm',
        kind: 'child_permission',
        session_id: 'ses-sub-1',
        decision: 'approve',
        scope: 'once'
      })
    )

    const budgetCard = screen.getByTestId('org-action-act-budget')
    fireEvent.click(within(budgetCard).getByText('批准预算'))
    await waitFor(() =>
      expect(onResolveAction).toHaveBeenCalledWith({
        action_id: 'act-budget',
        kind: 'child_budget',
        session_id: 'ses-off-1',
        decision: 'approve',
        tool_steps: 30,
        stall_minutes: 15
      })
    )

    const askCard = screen.getByTestId('org-action-act-ask')
    const askInput = askCard.querySelector('input[type="text"]') as HTMLInputElement
    fireEvent.change(askInput, { target: { value: 'dev 分支' } })
    fireEvent.click(within(askCard).getByText('回复'))
    await waitFor(() =>
      expect(onResolveAction).toHaveBeenCalledWith({
        action_id: 'act-ask',
        kind: 'ask',
        session_id: 'ses-cmd',
        decision: 'answer',
        message: 'dev 分支'
      })
    )

    // Empty actionQueue hides P0 bar completely
    rerender(
      <OrgTopologyPanel
        state={makeFixtureState({ actionQueue: [] })}
        activeSessionId="ses-cmd"
        onResync={vi.fn()}
        onResolveAction={onResolveAction}
        onInspectNode={onInspectNode}
        onLoadNodeTodos={onLoadNodeTodos}
      />
    )
    expect(screen.queryByTestId('org-action-queue')).toBeNull()
  })

  it('OrgTopologyPanel renders 3+ level nested L0->L1->L2->L3 chains and folds historical sleeping/idle subagents with 1-click toggle', () => {
    const deepState = makeFixtureState({
      actionQueue: [],
      edges: [],
      nodes: [
        {
          session_id: 'ses-l0',
          parent_session_id: null,
          tier: 'L0_Commander',
          state: 'idle',
          title: 'Hub 总控',
          role: 'hub-commander',
          model: 'gpt-5',
          cwd: '/hub',
          todos_done: 0,
          todos_total: 0,
          active_task: null,
          elapsed_ms: null,
          budget_pct: null,
          escalation_tier: null,
          shared_dirty_contention: false,
          attached_clients: 1,
          output_tail: null
        },
        {
          session_id: 'ses-l1',
          parent_session_id: 'ses-l0',
          tier: 'L1_Officer',
          state: 'streaming',
          title: 'termul-officer',
          role: 'officer',
          model: 'gpt-5',
          cwd: '/termul',
          todos_done: 1,
          todos_total: 2,
          active_task: '构建拓扑',
          elapsed_ms: 5000,
          budget_pct: 40,
          escalation_tier: null,
          shared_dirty_contention: false,
          attached_clients: 0,
          output_tail: null
        },
        {
          session_id: 'ses-l2-live',
          parent_session_id: 'ses-l1',
          tier: 'L2_Subagent',
          state: 'streaming',
          title: 'sub-worker',
          role: 'general-executor',
          model: 'gpt-5',
          cwd: '/termul',
          todos_done: 0,
          todos_total: 1,
          active_task: '执行单测',
          elapsed_ms: 2000,
          budget_pct: 20,
          escalation_tier: null,
          shared_dirty_contention: false,
          attached_clients: 0,
          output_tail: null
        },
        {
          session_id: 'ses-l3-live',
          parent_session_id: 'ses-l2-live',
          tier: 'L2_Subagent',
          state: 'streaming',
          title: 'leaf-checker',
          role: 'verifier',
          model: 'gpt-5',
          cwd: '/termul',
          todos_done: 0,
          todos_total: 0,
          active_task: '核验产物',
          elapsed_ms: 1000,
          budget_pct: 10,
          escalation_tier: null,
          shared_dirty_contention: false,
          attached_clients: 0,
          output_tail: null
        },
        {
          session_id: 'ses-l2-old',
          parent_session_id: 'ses-l1',
          tier: 'L2_Subagent',
          state: 'sleeping',
          title: 'old-reviewer',
          role: 'reviewer',
          model: 'gpt-5',
          cwd: '/termul',
          todos_done: 1,
          todos_total: 1,
          active_task: '已完成审查',
          elapsed_ms: null,
          budget_pct: 100,
          escalation_tier: null,
          shared_dirty_contention: false,
          attached_clients: 0,
          output_tail: null
        }
      ]
    })

    render(
      <OrgTopologyPanel
        state={deepState}
        activeSessionId="ses-l0"
        onResync={vi.fn()}
        onResolveAction={vi.fn(async () => {})}
        onInspectNode={vi.fn()}
        onLoadNodeTodos={vi.fn(async () => [])}
      />
    )

    // True 4-level hierarchy rendered with exact depth attributes, crisp tier badges & dispatch edges
    expect(screen.getByTestId('org-node-ses-l0').getAttribute('data-node-layer')).toBe('0')
    expect(screen.getByTestId('org-node-badge-ses-l0').textContent).toBe('L0 总控')
    expect(screen.getByTestId('org-node-ses-l1').getAttribute('data-node-layer')).toBe('1')
    expect(screen.getByTestId('org-node-badge-ses-l1').textContent).toBe('L1 窗口')
    expect(screen.getByTestId('org-node-ses-l2-live').getAttribute('data-node-layer')).toBe('2')
    expect(screen.getByTestId('org-node-badge-ses-l2-live').textContent).toBe('L2 子代理')
    expect(screen.getByTestId('org-node-ses-l3-live').getAttribute('data-node-layer')).toBe('3')
    expect(screen.getByTestId('org-node-badge-ses-l3-live').textContent).toBe('L3 子代理')
    expect(screen.getByTestId('org-edge-dispatch:ses-l0:ses-l1')).toBeTruthy()
    expect(screen.getByTestId('org-edge-dispatch:ses-l1:ses-l2-live')).toBeTruthy()
    expect(screen.getByTestId('org-edge-dispatch:ses-l2-live:ses-l3-live')).toBeTruthy()

    // Historical sleeping subagent collapsed by default with 1-click expand toggle
    expect(screen.queryByTestId('org-node-ses-l2-old')).toBeNull()
    const historyToggle = screen.getByTestId('org-history-toggle')
    expect(historyToggle.textContent).toContain('历史 +1')

    fireEvent.click(historyToggle)
    expect(screen.getByTestId('org-node-ses-l2-old')).toBeTruthy()
    expect(historyToggle.textContent).toContain('隐藏历史')
  })

  it('OrgTopologyPanel & NodeInspectDrawer render Plan B unit boxes, driver badges, honest edges, collapsible adhoc, and zero SilentCold noise', async () => {
    const planBState: OrgTopologyState = {
      status: 'ready',
      hasSnapshot: true,
      error: null,
      rev: 20,
      generatedAtMs: 1_797_264_000_000,
      units: [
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
          total_count: 1
        }
      ],
      nodes: [
        {
          session_id: 'ses-hq',
          parent_session_id: null,
          tier: 'L0_Commander',
          state: 'idle',
          title: 'Hub Commander',
          role: 'hub-commander',
          model: 'gpt-5',
          cwd: '/Users/qs/.qin-code/hub',
          todos_done: 0,
          todos_total: 0,
          active_task: null,
          elapsed_ms: null,
          budget_pct: null,
          escalation_tier: null,
          shared_dirty_contention: false,
          attached_clients: 1,
          output_tail: null,
          unit_key: 'hq',
          origin: 'human',
          driver: 'human'
        },
        {
          session_id: 'ses-lead',
          parent_session_id: 'ses-hq',
          tier: 'L1_Officer',
          state: 'streaming',
          title: 'cea-jcode 主窗',
          role: null,
          model: 'gpt-5',
          cwd: '/repo/cea-jcode',
          todos_done: 1,
          todos_total: 3,
          active_task: 'run gate',
          elapsed_ms: 4200,
          budget_pct: null,
          escalation_tier: null,
          shared_dirty_contention: false,
          attached_clients: 0,
          output_tail: null,
          unit_key: 'repo:/repo/cea-jcode',
          origin: 'commander',
          spawned_by: 'ses-hq',
          driver: 'unit_lead'
        },
        {
          session_id: 'ses-worker',
          parent_session_id: 'ses-lead',
          tier: 'L2_Subagent',
          state: 'streaming',
          title: 'unit-worker',
          role: 'general-executor',
          model: 'gpt-5',
          cwd: '/repo/cea-jcode',
          todos_done: 0,
          todos_total: 1,
          active_task: '编译测试',
          elapsed_ms: 1200,
          budget_pct: null,
          escalation_tier: null,
          shared_dirty_contention: false,
          attached_clients: 0,
          output_tail: null,
          unit_key: 'repo:/repo/cea-jcode',
          origin: 'subagent',
          spawned_by: 'ses-lead',
          driver: 'commander_managed'
        },
        {
          session_id: 'ses-human',
          parent_session_id: null,
          tier: 'Manual_Terminal',
          state: 'idle',
          title: '我的终端',
          role: null,
          model: null,
          cwd: '/repo/cea-jcode',
          todos_done: 0,
          todos_total: 0,
          active_task: null,
          elapsed_ms: null,
          budget_pct: null,
          escalation_tier: 'silent_cold',
          shared_dirty_contention: false,
          attached_clients: 1,
          output_tail: null,
          unit_key: 'repo:/repo/cea-jcode',
          origin: 'human',
          driver: 'human'
        },
        {
          session_id: 'ses-adhoc-1',
          parent_session_id: null,
          tier: 'Manual_Terminal',
          state: 'idle',
          title: 'scratch-term',
          role: null,
          model: null,
          cwd: '/tmp/work',
          todos_done: 0,
          todos_total: 0,
          active_task: null,
          elapsed_ms: null,
          budget_pct: null,
          escalation_tier: 'silent_cold',
          shared_dirty_contention: false,
          attached_clients: 1,
          output_tail: null,
          unit_key: 'adhoc',
          origin: 'human',
          driver: 'human'
        }
      ],
      edges: [
        {
          edge_id: 'delegate:ses-hq->ses-lead',
          kind: 'delegate',
          from_sid: 'ses-hq',
          to_sid: 'ses-lead',
          seq: 1,
          state: 'active',
          meta: {}
        }
      ],
      actionQueue: [],
      resolvingActionIds: []
    }

    const { unmount } = render(
      <OrgTopologyPanel
        state={planBState}
        activeSessionId="ses-hq"
        onResync={vi.fn()}
        onResolveAction={vi.fn(async () => {})}
        onInspectNode={vi.fn()}
        onLoadNodeTodos={vi.fn(async () => [])}
      />
    )

    // Unit container boxes render HQ, Repo (with 主窗 & 2/3), and collapsed Adhoc
    expect(screen.getByTestId('org-unit-hq').textContent).toContain('Hub Commander')
    expect(screen.getByTestId('org-unit-repo:/repo/cea-jcode').textContent).toContain('cea-jcode')
    expect(screen.getByTestId('org-unit-lead-repo:/repo/cea-jcode').textContent).toContain('主窗')
    expect(screen.getByTestId('org-unit-count-repo:/repo/cea-jcode').textContent).toBe('2/3')
    expect(screen.getByTestId('org-unit-adhoc').getAttribute('data-collapsed')).toBe('true')
    expect(screen.queryByTestId('org-node-ses-adhoc-1')).toBeNull()

    // Driver badges render accurately and SilentCold noise is completely gone
    expect(screen.getByTestId('org-driver-badge-ses-lead').textContent).toContain('单位主窗')
    expect(screen.getByTestId('org-driver-badge-ses-worker').textContent).toContain('总控托管')
    expect(screen.getByTestId('org-driver-badge-ses-human').textContent).toContain('人驾驶')
    expect(screen.getByTestId('org-topology-panel').textContent).not.toContain('SilentCold')

    // Honest edges: hq->lead and lead->worker exist; NO fake edge to human-opened terminal
    expect(screen.getByTestId('org-edge-dispatch:ses-hq:ses-lead')).toBeTruthy()
    expect(screen.getByTestId('org-edge-dispatch:ses-lead:ses-worker')).toBeTruthy()
    expect(screen.queryByTestId('org-edge-dispatch:ses-hq:ses-human')).toBeNull()

    // 1-click expand Adhoc reveals independent terminal card (still without SilentCold)
    fireEvent.click(screen.getByTestId('org-adhoc-toggle'))
    expect(screen.getByTestId('org-node-ses-adhoc-1')).toBeTruthy()
    expect(screen.getByTestId('org-node-ses-adhoc-1').textContent).not.toContain('SilentCold')
    unmount()

    // NodeInspectDrawer shows unit, driver, and origin cleanly
    render(
      <NodeInspectDrawer
        nodeId="ses-lead"
        state={planBState}
        activeSessionId="ses-hq"
        onClose={vi.fn()}
        onSelectNode={vi.fn()}
        onSwitchSession={vi.fn()}
        onPeekNode={vi.fn(async () => [])}
        onLoadNodeTodos={vi.fn(async () => [])}
        onSteerNode={vi.fn(async () => {})}
        onAbortNode={vi.fn(async () => {})}
        onResolveAction={vi.fn(async () => {})}
      />
    )
    expect(screen.getByTestId('drawer-node-unit').textContent).toContain('cea-jcode')
    expect(screen.getByTestId('drawer-node-driver').textContent).toContain('单位主窗')
    expect(screen.getByTestId('drawer-node-origin').textContent).toContain('总控派发')
  })

  it('NodeInspectDrawer loads peek/todos once, supports steer/follow_up, 2-step abort, and session switch', async () => {
    const onPeekNode = vi.fn(async () => [{ role: 'assistant', content: '已完成 80% 鉴权测试' }])
    const onLoadNodeTodos = vi.fn(async () => [
      { id: '1', content: '执行回归测试', status: 'in_progress' }
    ])
    const onSteerNode = vi.fn(async () => {})
    const onAbortNode = vi.fn(async () => {})
    const onSwitchSession = vi.fn()
    const onClose = vi.fn()

    render(
      <NodeInspectDrawer
        nodeId="ses-sub-1"
        state={makeFixtureState()}
        activeSessionId="ses-cmd"
        onClose={onClose}
        onSelectNode={vi.fn()}
        onSwitchSession={onSwitchSession}
        onPeekNode={onPeekNode}
        onLoadNodeTodos={onLoadNodeTodos}
        onSteerNode={onSteerNode}
        onAbortNode={onAbortNode}
        onResolveAction={vi.fn(async () => {})}
      />
    )

    await waitFor(() => expect(screen.getByText('已完成 80% 鉴权测试')).toBeTruthy())
    expect(onPeekNode).toHaveBeenCalledTimes(1)
    expect(screen.getByText('running cargo test auth...')).toBeTruthy()
    expect(screen.getByText('执行回归测试')).toBeTruthy()

    // Steer command
    const input = screen.getByPlaceholderText(/向 auth-test 发送即时插话指令/)
    fireEvent.change(input, { target: { value: '优先修复 token 过期用例' } })
    fireEvent.click(screen.getByText('发送'))
    await waitFor(() =>
      expect(onSteerNode).toHaveBeenCalledWith('ses-sub-1', 'steer', '优先修复 token 过期用例')
    )

    // Switch to follow_up mode and send
    fireEvent.click(screen.getByText('排队 follow_up'))
    fireEvent.change(input, { target: { value: '跑完补文档' } })
    fireEvent.click(screen.getByText('发送'))
    await waitFor(() =>
      expect(onSteerNode).toHaveBeenCalledWith('ses-sub-1', 'follow_up', '跑完补文档')
    )

    // 2-step abort confirmation
    fireEvent.click(screen.getByText('中止子树'))
    expect(onAbortNode).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('确认中止'))
    await waitFor(() => expect(onAbortNode).toHaveBeenCalledWith('ses-sub-1', expect.any(String)))

    // Switch session button
    fireEvent.click(screen.getByText('切换会话'))
    expect(onSwitchSession).toHaveBeenCalledWith(expect.objectContaining({ session_id: 'ses-sub-1' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('RV-006: NodeInspectDrawer forwards child_budget params, supports ask replies, and discards stale manual refresh on node switch', async () => {
    let resolveStalePeek!: (msgs: any[]) => void
    let peekCount = 0
    const onPeekNode = vi.fn((sid: string) => {
      peekCount += 1
      if (sid === 'ses-off-1' && peekCount === 2) {
        return new Promise<any[]>((resolve) => {
          resolveStalePeek = resolve
        })
      }
      return Promise.resolve([{ role: 'assistant', content: `output-for-${sid}` }])
    })
    const onResolveAction = vi.fn(async () => {})

    const { rerender } = render(
      <NodeInspectDrawer
        nodeId="ses-off-1"
        state={makeFixtureState()}
        activeSessionId="ses-cmd"
        onClose={vi.fn()}
        onSelectNode={vi.fn()}
        onSwitchSession={vi.fn()}
        onPeekNode={onPeekNode}
        onLoadNodeTodos={vi.fn(async () => [])}
        onSteerNode={vi.fn(async () => {})}
        onAbortNode={vi.fn(async () => {})}
        onResolveAction={onResolveAction}
      />
    )
    await waitFor(() => expect(screen.getByText('output-for-ses-off-1')).toBeTruthy())

    // Approve child_budget inside drawer forwards tool_steps & stall_minutes without scope
    fireEvent.click(screen.getByText('批准预算'))
    await waitFor(() =>
      expect(onResolveAction).toHaveBeenCalledWith({
        action_id: 'act-budget',
        kind: 'child_budget',
        session_id: 'ses-off-1',
        decision: 'approve',
        tool_steps: 30,
        stall_minutes: 15
      })
    )

    // Start a manual refresh for ses-off-1, then switch drawer to ses-cmd BEFORE it resolves
    fireEvent.click(screen.getByLabelText('刷新尾流'))
    rerender(
      <NodeInspectDrawer
        nodeId="ses-cmd"
        state={makeFixtureState()}
        activeSessionId="ses-cmd"
        onClose={vi.fn()}
        onSelectNode={vi.fn()}
        onSwitchSession={vi.fn()}
        onPeekNode={onPeekNode}
        onLoadNodeTodos={vi.fn(async () => [])}
        onSteerNode={vi.fn(async () => {})}
        onAbortNode={vi.fn(async () => {})}
        onResolveAction={onResolveAction}
      />
    )
    await waitFor(() => expect(screen.getByText('output-for-ses-cmd')).toBeTruthy())
    // Late stale response from ses-off-1 must NOT overwrite ses-cmd's drawer
    resolveStalePeek([{ role: 'assistant', content: 'STALE-OVERWRITE' }])
    await Promise.resolve()
    expect(screen.queryByText('STALE-OVERWRITE')).toBeNull()
    expect(screen.getByText('output-for-ses-cmd')).toBeTruthy()

    // Inline ask reply inside drawer works for ses-cmd (shared OrgActionCard with Enter support)
    const askInput = screen.getByLabelText('回复 Hub 总控')
    fireEvent.change(askInput, { target: { value: 'main' } })
    fireEvent.keyDown(askInput, { key: 'Enter' })
    await waitFor(() =>
      expect(onResolveAction).toHaveBeenCalledWith({
        action_id: 'act-ask',
        kind: 'ask',
        session_id: 'ses-cmd',
        decision: 'answer',
        message: 'main'
      })
    )
  })

  it('SidePanel places 拓扑 as first tab with urgent pending badge and renders collapsible parent-child TodoTab', () => {
    const onTab = vi.fn()
    const state = makeFixtureState()
    const { rerender } = render(
      <SidePanel
        tab="org"
        width={340}
        root="/repo/erp-api"
        api={null}
        todos={[
          { id: 'p1', content: '顶层里程碑', status: 'in_progress' },
          { id: 'p1.1', parent: 'p1', content: '叶子校验', status: 'pending' }
        ]}
        todoError={null}
        activeTodoCount={2}
        sendNodes={[]}
        bookmarks={[]}
        activeMsgKey={null}
        refreshKey={0}
        onTab={onTab}
        onResize={vi.fn()}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onJumpToMessage={vi.fn()}
        onRemoveBookmark={vi.fn()}
        orgState={state}
        activeSessionId="ses-cmd"
        onResyncOrg={vi.fn()}
        onResolveOrgAction={vi.fn(async () => {})}
        onInspectNode={vi.fn()}
        onLoadNodeTodos={vi.fn(async () => [])}
      />
    )

    const tabs = screen.getAllByRole('tab')
    expect(tabs[0].textContent).toContain('拓扑')
    expect(tabs[0].textContent).toContain('3')
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('org-action-queue')).toBeTruthy()

    // Switching to Todo tab renders collapsible parent-child todo tree
    rerender(
      <SidePanel
        tab="todo"
        width={340}
        root="/repo/erp-api"
        api={null}
        todos={[
          { id: 'p1', content: '顶层里程碑', status: 'in_progress' },
          { id: 'p1.1', parent: 'p1', content: '叶子校验', status: 'pending' }
        ]}
        todoError={null}
        activeTodoCount={2}
        sendNodes={[]}
        bookmarks={[]}
        activeMsgKey={null}
        refreshKey={0}
        onTab={onTab}
        onResize={vi.fn()}
        onClose={vi.fn()}
        onOpen={vi.fn()}
        onJumpToMessage={vi.fn()}
        onRemoveBookmark={vi.fn()}
        orgState={state}
        activeSessionId="ses-cmd"
        onResyncOrg={vi.fn()}
        onResolveOrgAction={vi.fn(async () => {})}
        onInspectNode={vi.fn()}
        onLoadNodeTodos={vi.fn(async () => [])}
      />
    )
    expect(screen.getByText('顶层里程碑')).toBeTruthy()
    expect(screen.getByText('叶子校验')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('折叠子任务'))
    expect(screen.queryByText('叶子校验')).toBeNull()
  })
})
