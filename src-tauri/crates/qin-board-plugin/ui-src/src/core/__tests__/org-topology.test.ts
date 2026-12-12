import { describe, expect, it, vi } from 'vitest'
import { CONTROL_CHAN, createApi } from '../api'
import {
  applyOrgDelta,
  applyOrgSnapshot,
  autoAttachBadgeMeta,
  buildOrgTree,
  buildTodoTree,
  computeOrgSummary,
  createOrgTopologyStore,
  edgesForNode,
  extractWatchEdges,
  formatAgingBadge,
  formatElapsedMs,
  groupBlackboards,
  mergeOrgNodesIntoBoardReply,
  normalizeAutoAttachTier,
  selectOrgActionCaller,
  sortCallbackEdges
} from '../org-store'
import type { Transport } from '../transport'
import type {
  OrgActionQueueItem,
  OrgTopologyDeltaFrame,
  OrgTopologyEdge,
  OrgTopologyNode,
  OrgTopologySnapshotFrame
} from '../types'

const globalAny = globalThis as any
if (!globalAny.window) {
  globalAny.window = {
    setTimeout: (fn: (...args: any[]) => void, ms?: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id: any) => globalThis.clearTimeout(id)
  }
}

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
    summary: '申请执行命令',
    tool_name: 'bash',
    created_at_ms: 1000,
    ...overrides
  }
}

function createFakeTransport(opts?: {
  onSend?: (
    chan: string,
    frame: Record<string, any>,
    emit: (replyChan: string, replyFrame: Record<string, any>) => void
  ) => void
  initialOpenChans?: string[]
}) {
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  const openChans = new Set<string>(opts?.initialOpenChans || [])
  const sent: Array<{ chan: string; frame: Record<string, any> }> = []
  const closed: string[] = []
  let state: Transport['state'] = 'open'

  const emit = (kind: string, ...args: any[]) => {
    listeners.get(kind)?.forEach((fn) => fn(...args))
  }

  const transport: Transport = {
    get state() {
      return state
    },
    detail: null,
    on(kind, fn) {
      if (!listeners.has(kind)) listeners.set(kind, new Set())
      listeners.get(kind)!.add(fn)
      return () => listeners.get(kind)?.delete(fn)
    },
    async start() {},
    async refetch() {},
    async reconnectNow() {},
    probeOrReconnect() {},
    async openChan(chan) {
      openChans.add(chan)
      return null
    },
    chanOpen(chan) {
      return openChans.has(chan)
    },
    closeChan(chan) {
      openChans.delete(chan)
      closed.push(chan)
    },
    send(chan, frame) {
      sent.push({ chan, frame })
      if (opts?.onSend) {
        opts.onSend(chan, frame, (replyChan, replyFrame) => {
          queueMicrotask(() => emit('frame', replyChan, replyFrame))
        })
      }
      return true
    },
    async listSlash() {
      return { skills: [], commands: [] }
    },
    async files() {
      return {}
    },
    dispose() {
      state = 'disposed'
    }
  }

  return {
    transport,
    sent,
    closed,
    openChans,
    emitFrame: (chan: string, frame: Record<string, any>) => emit('frame', chan, frame),
    emitConnected: () => {
      state = 'open'
      emit('connected')
    },
    emitChanClosed: (chan: string, reason = 'closed') => {
      openChans.delete(chan)
      emit('chanClosed', chan, reason, { local: false })
    }
  }
}

describe('org-store protocol, resync, projections & action routing', () => {
  it('applies initial snapshot, merges deltas, ignores duplicate revs, and detects base_rev gaps', () => {
    const initialSnap: OrgTopologySnapshotFrame = {
      ev: 'org_topology_snapshot',
      rev: 5,
      generated_at_ms: 10_000,
      nodes: [
        makeNode({ session_id: 'ses-cmd', tier: 'L0_Commander', state: 'streaming', title: 'Hub' }),
        makeNode({
          session_id: 'ses-sub-1',
          parent_session_id: 'ses-cmd',
          tier: 'L2_Subagent',
          state: 'streaming',
          title: 'worker-1'
        })
      ],
      edges: [
        makeEdge({
          edge_id: 'wait:e1',
          kind: 'task_lifetime',
          from_sid: 'ses-sub-1',
          to_sid: 'ses-cmd',
          seq: 1
        })
      ],
      action_queue: [makeAction({ action_id: 'act-1', session_id: 'ses-sub-1' })]
    }

    const s1 = applyOrgSnapshot(
      {
        status: 'subscribing',
        hasSnapshot: false,
        error: null,
        rev: 0,
        generatedAtMs: 0,
        nodes: [],
        edges: [],
        actionQueue: [],
        resolvingActionIds: ['act-1', 'act-stale']
      },
      initialSnap
    )
    expect(s1.status).toBe('ready')
    expect(s1.rev).toBe(5)
    expect(s1.nodes).toHaveLength(2)
    expect(s1.resolvingActionIds).toEqual(['act-1'])

    // Valid delta: rev 5 -> 6
    const deltaOk: OrgTopologyDeltaFrame = {
      ev: 'org_topology_delta',
      rev: 6,
      base_rev: 5,
      generated_at_ms: 10_200,
      upsert_nodes: [
        makeNode({
          session_id: 'ses-sub-2',
          parent_session_id: 'ses-cmd',
          tier: 'L2_Subagent',
          state: 'waiting_approval',
          title: 'worker-2'
        })
      ],
      remove_node_ids: ['ses-sub-1'],
      remove_edge_ids: ['wait:e1'],
      upsert_actions: [makeAction({ action_id: 'act-2', session_id: 'ses-sub-2', created_at_ms: 2000 })],
      remove_action_ids: ['act-1']
    }
    const r2 = applyOrgDelta(s1, deltaOk)
    expect(r2.needsResync).toBe(false)
    expect(r2.applied).toBe(true)
    expect(r2.next.rev).toBe(6)
    expect(r2.next.nodes.map((n) => n.session_id).sort()).toEqual(['ses-cmd', 'ses-sub-2'])
    expect(r2.next.edges).toEqual([])
    expect(r2.next.actionQueue.map((a) => a.action_id)).toEqual(['act-2'])
    expect(r2.next.resolvingActionIds).toEqual([])

    // Duplicate/older rev ignored idempotently
    const rDup = applyOrgDelta(r2.next, { ...deltaOk, rev: 6, base_rev: 5 })
    expect(rDup.needsResync).toBe(false)
    expect(rDup.applied).toBe(false)
    expect(rDup.next).toBe(r2.next)

    // Gap (base_rev 8 !== local rev 6) triggers resync without corrupting local state
    const rGap = applyOrgDelta(r2.next, {
      ev: 'org_topology_delta',
      rev: 9,
      base_rev: 8,
      generated_at_ms: 11_000,
      remove_node_ids: ['ses-cmd']
    })
    expect(rGap.needsResync).toBe(true)
    expect(rGap.applied).toBe(false)
    expect(rGap.next).toBe(r2.next)

    // Initial snapshot with rev=0 establishes baseline and accepts base_rev=0 -> rev=1 delta
    const sZero = applyOrgSnapshot(
      {
        status: 'subscribing',
        hasSnapshot: false,
        error: null,
        rev: 0,
        generatedAtMs: 0,
        nodes: [],
        edges: [],
        actionQueue: [],
        resolvingActionIds: []
      },
      { ...initialSnap, rev: 0 }
    )
    expect(sZero.hasSnapshot).toBe(true)
    expect(sZero.rev).toBe(0)
    const rFromZero = applyOrgDelta(sZero, {
      ev: 'org_topology_delta',
      rev: 1,
      base_rev: 0,
      generated_at_ms: 10_500,
      upsert_nodes: [makeNode({ session_id: 'ses-new', tier: 'L2_Subagent', state: 'streaming' })]
    })
    expect(rFromZero.needsResync).toBe(false)
    expect(rFromZero.applied).toBe(true)
    expect(rFromZero.next.rev).toBe(1)
  })

  it('consumes live control WS snapshot, delta, id=0 lagged resync, delta-gap resync, and reconnect', async () => {
    let subscribeCalls = 0
    const fake = createFakeTransport({
      onSend(chan, frame, emit) {
        if (chan === CONTROL_CHAN && frame.req === 'subscribe_org_topology') {
          subscribeCalls += 1
          emit(chan, {
            v: 1,
            reply_to: frame.id,
            ev: 'org_topology_snapshot',
            rev: subscribeCalls * 10,
            generated_at_ms: 1000 + subscribeCalls * 100,
            nodes: [
              makeNode({
                session_id: 'ses-cmd',
                tier: 'L0_Commander',
                state: 'streaming',
                title: `Hub-${subscribeCalls}`
              })
            ],
            edges: [],
            action_queue: []
          })
        }
      }
    })
    const api = createApi(fake.transport)
    const store = createOrgTopologyStore({ api, transport: fake.transport })
    const changes = vi.fn()
    store.subscribe(changes)

    store.start()
    await vi.waitFor(() => expect(store.getState().rev).toBe(10))
    expect(subscribeCalls).toBe(1)
    expect(store.getState().nodes[0].title).toBe('Hub-1')

    // Unsolicited 150ms coalesced delta on `control`
    fake.emitFrame(CONTROL_CHAN, {
      v: 1,
      ev: 'org_topology_delta',
      rev: 11,
      base_rev: 10,
      generated_at_ms: 1200,
      upsert_nodes: [
        makeNode({
          session_id: 'ses-term-1',
          tier: 'Manual_Terminal',
          state: 'streaming',
          title: 'fe-build',
          escalation_tier: 'auto_assist',
          shared_dirty_contention: true
        })
      ]
    })
    expect(store.getState().rev).toBe(11)
    expect(store.getState().nodes).toHaveLength(2)

    // Unsolicited `id=0` lagged resync snapshot on `control` (no `reply_to`)
    fake.emitFrame(CONTROL_CHAN, {
      v: 1,
      id: 0,
      ev: 'org_topology_snapshot',
      rev: 42,
      generated_at_ms: 2000,
      nodes: [
        makeNode({ session_id: 'ses-cmd', tier: 'L0_Commander', state: 'idle', title: 'Hub-Lagged' })
      ],
      edges: [],
      action_queue: [makeAction({ action_id: 'act-lagged', session_id: 'ses-cmd' })]
    })
    expect(store.getState().rev).toBe(42)
    expect(store.getState().nodes).toHaveLength(1)
    expect(store.getState().nodes[0].title).toBe('Hub-Lagged')
    expect(store.getState().actionQueue).toHaveLength(1)

    // Delta gap (base_rev 99 !== 42) triggers automatic subscribe resync
    fake.emitFrame(CONTROL_CHAN, {
      v: 1,
      ev: 'org_topology_delta',
      rev: 100,
      base_rev: 99,
      generated_at_ms: 2500
    })
    await vi.waitFor(() => expect(subscribeCalls).toBe(2))
    expect(store.getState().rev).toBe(20)

    // Reconnect triggers clean resync
    fake.emitConnected()
    await vi.waitFor(() => expect(subscribeCalls).toBe(3))
    expect(store.getState().rev).toBe(30)

    store.dispose()
  })

  it('degrades gracefully to unsupported when legacy daemon rejects subscribe_org_topology', async () => {
    const fake = createFakeTransport({
      onSend(chan, frame, emit) {
        if (frame.req === 'subscribe_org_topology') {
          emit(chan, {
            v: 1,
            reply_to: frame.id,
            ev: 'error',
            code: 'unknown_request',
            message: 'unknown request'
          })
        }
      }
    })
    const api = createApi(fake.transport)
    const store = createOrgTopologyStore({ api, transport: fake.transport })
    store.start()
    await vi.waitFor(() => expect(store.getState().status).toBe('unsupported'))
    expect(store.getState().error).toBeNull()
    store.dispose()
  })

  it('routes resolve_org_action over attached session channel and closes temporary attaches safely', async () => {
    const fake = createFakeTransport({
      initialOpenChans: ['s:ses-cmd'],
      onSend(chan, frame, emit) {
        if (frame.req === 'subscribe_org_topology') {
          emit(chan, {
            v: 1,
            reply_to: frame.id,
            ev: 'org_topology_snapshot',
            rev: 1,
            generated_at_ms: 1000,
            nodes: [
              makeNode({ session_id: 'ses-cmd', tier: 'L0_Commander', state: 'idle' }),
              makeNode({ session_id: 'ses-off', parent_session_id: 'ses-cmd', tier: 'L1_Officer', state: 'idle' }),
              makeNode({ session_id: 'ses-sub', parent_session_id: 'ses-off', tier: 'L2_Subagent', state: 'waiting_approval' })
            ],
            edges: [],
            action_queue: [
              makeAction({
                action_id: 'act-perm-1',
                kind: 'child_permission',
                session_id: 'ses-sub',
                parent_session_id: 'ses-off',
                summary: 'run cargo test'
              })
            ]
          })
          return
        }
        if (frame.req === 'attach_session') {
          emit(chan, { v: 1, reply_to: frame.id, ev: 'attached', session: { session_id: frame.session_id, status: 'idle' } })
          return
        }
        if (frame.req === 'resolve_org_action') {
          emit(chan, {
            v: 1,
            reply_to: frame.id,
            ev: 'org_action_resolved',
            action_id: frame.action_id,
            ok: true,
            detail: 'settled'
          })
        }
      }
    })
    const api = createApi(fake.transport)
    const store = createOrgTopologyStore({ api, transport: fake.transport })
    store.start()
    await vi.waitFor(() => expect(store.getState().rev).toBe(1))

    // Case 1: active session is L0 Commander -> reuses already-open `s:ses-cmd` without re-attaching!
    const res1 = await store.resolveAction(
      {
        action_id: 'act-perm-1',
        kind: 'child_permission',
        session_id: 'ses-sub',
        decision: 'approve',
        scope: 'once'
      },
      { activeSessionId: 'ses-cmd' }
    )
    expect(res1.ok).toBe(true)
    expect(store.getState().actionQueue).toHaveLength(0)
    const resolveFrame = fake.sent.find((s) => s.frame.req === 'resolve_org_action')
    expect(resolveFrame?.chan).toBe('s:ses-cmd')
    expect(fake.sent.some((s) => s.frame.req === 'attach_session')).toBe(false)

    // Case 2: active session is child itself -> fail-closed selector picks parent (`ses-off`), attaches with keep_headless_on_detach, then closes temporary channel!
    const caller = selectOrgActionCaller(
      store.getState(),
      { action_id: 'act-perm-2', kind: 'child_budget', session_id: 'ses-sub', decision: 'approve' },
      'ses-sub'
    )
    expect(caller.sessionId).toBe('ses-off')

    const res2 = await api.resolveOrgAction('ses-off', {
      action_id: 'act-perm-2',
      kind: 'child_budget',
      session_id: 'ses-sub',
      decision: 'approve',
      tool_steps: 20,
      stall_minutes: 10
    })
    expect(res2.ok).toBe(true)
    const tempAttach = fake.sent.find((s) => s.chan === 's:ses-off' && s.frame.req === 'attach_session')
    expect(tempAttach?.frame.keep_headless_on_detach).toBe(true)
    expect(fake.closed).toContain('s:ses-off')

    store.dispose()
  })

  it('builds L0->L1->L2 tree with repo leases, separate Manual_Terminal group, ordered callback chains, blackboards, and Todo parent tree', () => {
    const nodes: OrgTopologyNode[] = [
      makeNode({ session_id: 'ses-sub-b', parent_session_id: 'ses-off-1', tier: 'L2_Subagent', state: 'streaming', title: 'B' }),
      makeNode({ session_id: 'ses-term-clean', tier: 'Manual_Terminal', state: 'idle', title: 'ops', escalation_tier: 'silent_cold' }),
      makeNode({
        session_id: 'ses-off-1',
        parent_session_id: null,
        tier: 'L1_Officer',
        state: 'streaming',
        title: 'auth-officer',
        budget_pct: 64
      }),
      makeNode({ session_id: 'ses-cmd', tier: 'L0_Commander', state: 'streaming', title: 'Hub' }),
      makeNode({
        session_id: 'ses-term-dirty',
        tier: 'Manual_Terminal',
        state: 'streaming',
        title: 'fe-build',
        escalation_tier: 'AutoAssist',
        shared_dirty_contention: true
      }),
      makeNode({ session_id: 'ses-sub-a', parent_session_id: 'ses-off-1', tier: 'L2_Subagent', state: 'blocked', title: 'A' })
    ]
    const edges: OrgTopologyEdge[] = [
      makeEdge({ edge_id: 'wait:3', kind: 'task_lifetime', from_sid: 'ses-sub-b', to_sid: 'ses-off-1', seq: 3 }),
      makeEdge({ edge_id: 'wait:1', kind: 'task_lifetime', from_sid: 'ses-sub-a', to_sid: 'ses-off-1', seq: 1 }),
      makeEdge({ edge_id: 'wait:2', kind: 'cross_window_req', from_sid: 'ses-off-1', to_sid: 'ses-cmd', seq: 2 }),
      makeEdge({
        edge_id: 'lease:/repo/erp',
        kind: 'repo_lease',
        from_sid: 'repo:/repo/erp',
        to_sid: 'ses-off-1',
        seq: 1,
        meta: { repo_root: '/repo/erp', domain: 'auth', officer_id: 'off-1' }
      }),
      makeEdge({
        edge_id: 'bb:ses-cmd:arch:ses-sub-b',
        kind: 'blackboard_member',
        from_sid: 'ses-sub-b',
        to_sid: 'ses-cmd',
        seq: 2,
        state: 'open',
        meta: { board_key: 'arch', round: 2, max_rounds: 3, visibility: 'blind' }
      }),
      makeEdge({
        edge_id: 'bb:ses-cmd:arch:ses-sub-a',
        kind: 'blackboard_member',
        from_sid: 'ses-sub-a',
        to_sid: 'ses-cmd',
        seq: 1,
        state: 'open',
        meta: { board_key: 'arch', round: 2, max_rounds: 3, visibility: 'blind' }
      }),
      makeEdge({
        edge_id: 'watch:ses-term-dirty',
        kind: 'proactive_watch',
        from_sid: 'ses-term-dirty',
        to_sid: 'ses-cmd',
        seq: 1,
        meta: { escalation_tier: 'auto_assist', shared_dirty_contention: true }
      })
    ]

    const tree = buildOrgTree(nodes, edges)
    expect(tree.commandRoots).toHaveLength(1)
    expect(tree.commandRoots[0].node.session_id).toBe('ses-cmd')
    expect(tree.commandRoots[0].children).toHaveLength(1)
    const officer = tree.commandRoots[0].children[0]
    expect(officer.node.session_id).toBe('ses-off-1')
    expect(officer.depth).toBe(1)
    expect(officer.lease?.repoName).toBe('erp')
    // Stable sort by session_id: ses-sub-a before ses-sub-b
    expect(officer.children.map((c) => c.node.session_id)).toEqual(['ses-sub-a', 'ses-sub-b'])
    // Manual terminals separated, dirty contention pinned first
    expect(tree.manualTerminals.map((m) => m.node.session_id)).toEqual(['ses-term-dirty', 'ses-term-clean'])

    // Callback edges sorted strictly by seq: #1 -> #2 -> #3
    const callbacks = sortCallbackEdges(edges)
    expect(callbacks.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(extractWatchEdges(edges)).toHaveLength(1)

    // Blackboard grouped with members ordered by seq
    const bbs = groupBlackboards(edges)
    expect(bbs).toHaveLength(1)
    expect(bbs[0]).toMatchObject({
      boardKey: 'arch',
      ownerSid: 'ses-cmd',
      visibility: 'blind',
      round: 2,
      maxRounds: 3
    })
    expect(bbs[0].members.map((m) => m.sessionId)).toEqual(['ses-sub-a', 'ses-sub-b'])

    // Node edge index
    const offEdges = edgesForNode(edges, 'ses-off-1')
    expect(offEdges.incoming.map((e) => e.seq)).toEqual([1, 3])
    expect(offEdges.outgoing.map((e) => e.seq)).toEqual([2])
    expect(offEdges.leases).toHaveLength(1)

    // Todo parent-child tree + cycle safety
    const todoTree = buildTodoTree([
      { id: '1', content: 'Parent', status: 'in_progress' },
      { id: '1.2', parent: '1', content: 'Child pending', status: 'pending' },
      { id: '1.1', parent: '1', content: 'Child running', status: 'in_progress' },
      { id: 'orphan', parent: 'missing', content: 'Orphan root', status: 'pending' },
      { id: 'cyc-a', parent: 'cyc-b', content: 'Cycle A', status: 'pending' },
      { id: 'cyc-b', parent: 'cyc-a', content: 'Cycle B', status: 'pending' }
    ])
    expect(todoTree[0].key).toBe('1')
    expect(todoTree[0].children.map((c) => c.key)).toEqual(['1.1', '1.2'])
    expect(todoTree.some((n) => n.key === 'orphan')).toBe(true)
    expect(todoTree.some((n) => n.key === 'cyc-a')).toBe(true)

    // Summary, aging, auto-attach normalization, board overlay
    const summary = computeOrgSummary(
      {
        status: 'ready',
        hasSnapshot: true,
        error: null,
        rev: 1,
        generatedAtMs: 500_000,
        nodes,
        edges,
        actionQueue: [makeAction({ action_id: 'a1', session_id: 'ses-sub-a', created_at_ms: 200_000 })],
        resolvingActionIds: []
      },
      500_000
    )
    expect(summary.runningCount).toBe(4)
    expect(summary.externalCount).toBe(2)
    expect(summary.pendingActionCount).toBe(1)
    expect(summary.blockedCount).toBe(1)
    expect(summary.dirtyContentionCount).toBe(1)
    expect(summary.agingTone).toBe('urgent')

    expect(formatElapsedMs(125_000)).toBe('2m')
    expect(formatAgingBadge(100_000, 190_000).tone).toBe('warm')
    expect(normalizeAutoAttachTier('silent_cold')).toBe('SilentCold')
    expect(normalizeAutoAttachTier('UserDetached')).toBe('UserDetached')
    expect(autoAttachBadgeMeta('auto_managed')?.symbol).toBe('●')

    const mergedBoard = mergeOrgNodesIntoBoardReply(
      {
        generated_at_ms: 100,
        sessions: [
          { session_id: 'ses-old-hist', kind: 'root', state: 'idle', live: false, title: 'Old' },
          { session_id: 'ses-cmd', kind: 'root', state: 'idle', live: true, title: 'OldHub' }
        ]
      },
      {
        status: 'ready',
        hasSnapshot: true,
        error: null,
        rev: 2,
        generatedAtMs: 500,
        nodes: [makeNode({ session_id: 'ses-cmd', tier: 'L0_Commander', state: 'streaming', title: 'Hub' })],
        edges: [],
        actionQueue: [],
        resolvingActionIds: []
      }
    )
    expect(mergedBoard?.sessions.find((s) => s.session_id === 'ses-cmd')?.state).toBe('streaming')
    expect(mergedBoard?.sessions.find((s) => s.session_id === 'ses-old-hist')?.live).toBe(false)
  })
})
