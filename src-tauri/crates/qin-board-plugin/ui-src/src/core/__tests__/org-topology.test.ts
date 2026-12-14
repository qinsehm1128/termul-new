import { describe, expect, it, vi } from 'vitest'
import { CONTROL_CHAN, createApi } from '../api'
import { createRefresher } from '../refresh'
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
  nodeDriverBadgeMeta,
  nodeOriginLabel,
  normalizeAutoAttachTier,
  selectOrgActionCaller,
  shouldOverlayOrgSnapshot,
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
        units: [],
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
        units: [],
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

    // Case 2: active session is child itself -> fail-closed selector picks parent (`ses-off`),
    // opens an isolated ephemeral `org-action:*` channel with keep_headless_on_detach, then closes it!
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
    const tempAttach = fake.sent.find(
      (s) => s.chan.startsWith('org-action:') && s.frame.req === 'attach_session'
    )
    expect(tempAttach?.frame.keep_headless_on_detach).toBe(true)
    expect(tempAttach?.frame.session_id).toBe('ses-off')
    expect(fake.closed).toContain(tempAttach?.chan)
    expect(fake.openChans.has('s:ses-off')).toBe(false)

    store.dispose()
  })

  it('RV-001: isolates concurrent resolveOrgAction calls and never leaks s:<sid> when attach_session fails', async () => {
    let failAttach = true
    const fake = createFakeTransport({
      onSend(chan, frame, emit) {
        if (frame.req === 'attach_session') {
          if (failAttach) {
            emit(chan, { v: 1, reply_to: frame.id, ev: 'error', code: 'internal', message: 'attach failed' })
          } else {
            emit(chan, { v: 1, reply_to: frame.id, ev: 'attached', session: { session_id: frame.session_id, status: 'idle' } })
          }
          return
        }
        if (frame.req === 'resolve_org_action') {
          emit(chan, {
            v: 1,
            reply_to: frame.id,
            ev: 'org_action_resolved',
            action_id: frame.action_id,
            ok: true
          })
        }
      }
    })
    const api = createApi(fake.transport)

    await expect(
      api.resolveOrgAction('ses-off', {
        action_id: 'act-fail',
        kind: 'child_permission',
        session_id: 'ses-sub',
        decision: 'approve'
      })
    ).rejects.toThrow('attach failed')
    // Ephemeral channel was closed in finally; shared `s:ses-off` was never opened/leaked
    expect(fake.openChans.size).toBe(0)
    expect(fake.closed.some((c) => c.startsWith('org-action:'))).toBe(true)

    // Subsequent concurrent calls succeed on distinct isolated ephemeral channels without racing each other
    failAttach = false
    const [r1, r2] = await Promise.all([
      api.resolveOrgAction('ses-off', {
        action_id: 'act-c1',
        kind: 'child_permission',
        session_id: 'ses-sub',
        decision: 'approve'
      }),
      api.resolveOrgAction('ses-off', {
        action_id: 'act-c2',
        kind: 'child_permission',
        session_id: 'ses-sub',
        decision: 'deny'
      })
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    const actionChans = new Set(
      fake.sent.filter((s) => s.frame.req === 'resolve_org_action').map((s) => s.chan)
    )
    expect(actionChans.size).toBe(2)
    expect(fake.openChans.size).toBe(0)
  })

  it('RV-002: selects commander for managed-window relayed permission and never picks L2_Subagent for direct permission', () => {
    const state = {
      status: 'ready' as const,
      hasSnapshot: true,
      error: null,
      rev: 3,
      generatedAtMs: 1000,
      nodes: [
        makeNode({ session_id: 'ses-cmd', tier: 'L0_Commander', state: 'idle' }),
        makeNode({ session_id: 'ses-win', tier: 'Manual_Terminal', state: 'waiting_approval' }),
        makeNode({ session_id: 'ses-sub', parent_session_id: 'ses-cmd', tier: 'L2_Subagent', state: 'waiting_approval' })
      ],
      edges: [],
      actionQueue: [
        makeAction({
          action_id: 'act-relayed-win',
          kind: 'permission',
          session_id: 'ses-win',
          parent_session_id: 'ses-cmd'
        }),
        makeAction({
          action_id: 'act-direct-sub',
          kind: 'permission',
          session_id: 'ses-sub',
          parent_session_id: null
        })
      ],
      resolvingActionIds: []
    }

    // Active chat IS the managed window (`ses-win`) -> MUST choose `ses-cmd`, not `ses-win`
    expect(
      selectOrgActionCaller(
        state,
        { action_id: 'act-relayed-win', kind: 'permission', session_id: 'ses-win', decision: 'approve' },
        'ses-win'
      ).sessionId
    ).toBe('ses-cmd')

    // Active chat IS an L2_Subagent (`ses-sub`) -> MUST NOT choose `ses-sub` for direct permission
    expect(
      selectOrgActionCaller(
        state,
        { action_id: 'act-direct-sub', kind: 'permission', session_id: 'ses-sub', decision: 'approve' },
        'ses-sub'
      ).sessionId
    ).toBe('ses-cmd')
  })

  it('RV-003: post-snapshot resync failure transitions status to error, preserves cached nodes, and recovers via backoff retry', async () => {
    vi.useFakeTimers()
    try {
      let attempt = 0
      const fake = createFakeTransport({
        onSend(chan, frame, emit) {
          if (chan === CONTROL_CHAN && frame.req === 'subscribe_org_topology') {
            attempt += 1
            if (attempt === 2) {
              emit(chan, { v: 1, reply_to: frame.id, ev: 'error', code: 'internal', message: 'daemon busy' })
              return
            }
            emit(chan, {
              v: 1,
              reply_to: frame.id,
              ev: 'org_topology_snapshot',
              rev: attempt * 10,
              generated_at_ms: attempt * 1000,
              nodes: [makeNode({ session_id: 'ses-cmd', tier: 'L0_Commander', title: `Hub-${attempt}` })],
              edges: [],
              action_queue: []
            })
          }
        }
      })
      const api = createApi(fake.transport)
      const store = createOrgTopologyStore({ api, transport: fake.transport })
      store.start()
      await vi.waitFor(() => expect(store.getState().rev).toBe(10))

      // Trigger post-snapshot resync that fails (attempt 2)
      await store.resync('delta_gap')
      expect(store.getState().status).toBe('error')
      expect(store.getState().hasSnapshot).toBe(true)
      expect(store.getState().nodes[0].title).toBe('Hub-1')

      // Advance backoff timer (1s) -> automatic retry succeeds (attempt 3)
      await vi.advanceTimersByTimeAsync(1100)
      await vi.waitFor(() => expect(store.getState().status).toBe('ready'))
      expect(store.getState().rev).toBe(30)
      expect(store.getState().nodes[0].title).toBe('Hub-3')

      store.dispose()
    } finally {
      vi.useRealTimers()
    }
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

    // Callback edges grouped by subscriber (commander first), then seq ascending
    const callbacks = sortCallbackEdges(edges, 'ses-cmd')
    expect(callbacks.map((e) => `${e.to_sid}#${e.seq}`)).toEqual([
      'ses-cmd#2',
      'ses-off-1#1',
      'ses-off-1#3'
    ])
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
    expect(autoAttachBadgeMeta('silent_cold')).toBeNull()
    expect(autoAttachBadgeMeta('auto_managed')?.symbol).toBe('●')
    expect(nodeDriverBadgeMeta('unit_lead')).toEqual({ driver: 'unit_lead', label: '单位主窗', tone: 'lead' })
    expect(nodeDriverBadgeMeta('commander_managed')).toEqual({
      driver: 'commander_managed',
      label: '总控托管',
      tone: 'managed'
    })
    expect(nodeDriverBadgeMeta('human')).toEqual({ driver: 'human', label: '人驾驶', tone: 'human' })
    expect(nodeOriginLabel('human')).toBe('人类开启')
    expect(nodeOriginLabel('commander')).toBe('总控派发')
    expect(nodeOriginLabel('subagent')).toBe('子代理派生')

    // Plan B snapshot & delta merging for `units`, `upsert_units`, `remove_unit_keys`, and node seat fields
    const unitSnap: OrgTopologySnapshotFrame = {
      ev: 'org_topology_snapshot',
      rev: 10,
      generated_at_ms: 50_000,
      units: [
        { unit_key: 'adhoc', label: '独立终端', kind: 'adhoc', active_count: 0, total_count: 1 },
        {
          unit_key: 'repo:/repo/cea-jcode',
          label: 'cea-jcode',
          kind: 'repo',
          repo_root: '/repo/cea-jcode',
          lead_session_id: 'ses-lead',
          active_count: 1,
          total_count: 2
        },
        {
          unit_key: 'hq',
          label: 'Hub Commander',
          kind: 'headquarters',
          lead_session_id: 'ses-hq',
          active_count: 0,
          total_count: 1
        }
      ],
      nodes: [
        makeNode({
          session_id: 'ses-hq',
          tier: 'L0_Commander',
          unit_key: 'hq',
          origin: 'human',
          driver: 'human'
        }),
        makeNode({
          session_id: 'ses-lead',
          parent_session_id: 'ses-hq',
          tier: 'L1_Officer',
          state: 'streaming',
          unit_key: 'repo:/repo/cea-jcode',
          origin: 'commander',
          spawned_by: 'ses-hq',
          driver: 'unit_lead'
        })
      ],
      edges: [],
      action_queue: []
    }

    const baseState = applyOrgSnapshot(
      {
        status: 'subscribing',
        hasSnapshot: false,
        error: null,
        rev: 0,
        generatedAtMs: 0,
        units: [],
        nodes: [],
        edges: [],
        actionQueue: [],
        resolvingActionIds: []
      },
      unitSnap
    )
    expect(baseState.units.map((u) => u.unit_key)).toEqual([
      'hq',
      'repo:/repo/cea-jcode',
      'adhoc'
    ])
    expect(baseState.nodes.find((n) => n.session_id === 'ses-lead')).toMatchObject({
      unit_key: 'repo:/repo/cea-jcode',
      origin: 'commander',
      spawned_by: 'ses-hq',
      driver: 'unit_lead'
    })

    const unitDelta: OrgTopologyDeltaFrame = {
      ev: 'org_topology_delta',
      rev: 11,
      base_rev: 10,
      generated_at_ms: 51_000,
      upsert_units: [
        {
          unit_key: 'repo:/repo/termul',
          label: 'termul',
          kind: 'repo',
          repo_root: '/repo/termul',
          active_count: 1,
          total_count: 1
        }
      ],
      remove_unit_keys: ['adhoc']
    }
    const afterDelta = applyOrgDelta(baseState, unitDelta)
    expect(afterDelta.applied).toBe(true)
    expect(afterDelta.next.units.map((u) => u.unit_key)).toEqual([
      'hq',
      'repo:/repo/cea-jcode',
      'repo:/repo/termul'
    ])

    const mergedBoard = mergeOrgNodesIntoBoardReply(
      {
        generated_at_ms: 100,
        sessions: [
          { session_id: 'ses-old-hist', kind: 'root', state: 'idle', live: false, title: 'Old' },
          { session_id: 'ses-cmd', kind: 'root', state: 'streaming', live: true, streaming_since_ms: 99_000, title: 'OldHub' }
        ]
      },
      {
        status: 'ready',
        hasSnapshot: true,
        error: null,
        rev: 2,
        generatedAtMs: 500,
        units: [],
        nodes: [makeNode({ session_id: 'ses-cmd', tier: 'L0_Commander', state: 'idle', title: 'Hub' })],
        edges: [],
        actionQueue: [],
        resolvingActionIds: []
      }
    )
    expect(mergedBoard?.sessions.find((s) => s.session_id === 'ses-cmd')?.state).toBe('idle')
    // RV-007: leaving streaming clears stale streaming_since_ms
    expect(mergedBoard?.sessions.find((s) => s.session_id === 'ses-cmd')?.streaming_since_ms).toBeNull()
    expect(mergedBoard?.sessions.find((s) => s.session_id === 'ses-old-hist')?.live).toBe(false)
  })

  it('RV-004: refresher trigger("enter") hydrates once under active org push without scheduling periodic polling', async () => {
    vi.useFakeTimers()
    try {
      let loads = 0
      const refresher = createRefresher({
        intervalMs: 10_000,
        isActive: () => false, // org push active disables periodic polling
        load: async () => {
          loads += 1
        }
      })
      refresher.sync('enter')
      expect(loads).toBe(0)

      await refresher.trigger('enter')
      expect(loads).toBe(1)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(loads).toBe(1)
      refresher.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('R2 RV-001/002/003/006: polling fallback gate, standalone multi-terminal caller auth, id=0 resync race, and Manual_Terminal child nesting', async () => {
    // R2 RV-001: error state never overlays stale orgSnap onto list_board fallback
    expect(shouldOverlayOrgSnapshot({ hasSnapshot: true, status: 'ready' })).toBe(true)
    expect(shouldOverlayOrgSnapshot({ hasSnapshot: true, status: 'resyncing' })).toBe(true)
    expect(shouldOverlayOrgSnapshot({ hasSnapshot: true, status: 'error' })).toBe(false)
    expect(shouldOverlayOrgSnapshot({ hasSnapshot: true, status: 'unsupported' })).toBe(false)

    // R2 RV-002: without an L0 Commander, acting on manual-B while active in manual-A MUST select manual-B
    const standaloneState = {
      status: 'ready' as const,
      hasSnapshot: true,
      error: null,
      rev: 1,
      generatedAtMs: 1000,
      nodes: [
        makeNode({ session_id: 'manual-A', tier: 'Manual_Terminal', state: 'idle' }),
        makeNode({ session_id: 'manual-B', tier: 'Manual_Terminal', state: 'waiting_approval' })
      ],
      edges: [],
      actionQueue: [
        makeAction({ action_id: 'p-b', kind: 'permission', session_id: 'manual-B', parent_session_id: null }),
        makeAction({ action_id: 'a-b', kind: 'ask', session_id: 'manual-B', parent_session_id: null })
      ],
      resolvingActionIds: []
    }
    expect(
      selectOrgActionCaller(
        standaloneState,
        { action_id: 'p-b', kind: 'permission', session_id: 'manual-B', decision: 'approve' },
        'manual-A'
      ).sessionId
    ).toBe('manual-B')
    expect(
      selectOrgActionCaller(
        standaloneState,
        { action_id: 'a-b', kind: 'ask', session_id: 'manual-B', decision: 'answer', message: 'ok' },
        'manual-A'
      ).sessionId
    ).toBe('manual-B')
    expect(
      selectOrgActionCaller(
        standaloneState,
        { action_id: 'steer-b', kind: 'steer', session_id: 'manual-B', decision: 'steer', message: 'hi' },
        'manual-A'
      ).sessionId
    ).toBe('manual-B')

    // Multi-commander relayed managed-window permission selects exact action.parent_session_id (`cmd-2`)
    const multiCmdState = {
      status: 'ready' as const,
      hasSnapshot: true,
      error: null,
      rev: 1,
      generatedAtMs: 1000,
      nodes: [
        makeNode({ session_id: 'cmd-1', tier: 'L0_Commander', state: 'idle' }),
        makeNode({ session_id: 'cmd-2', tier: 'L0_Commander', state: 'idle' }),
        makeNode({ session_id: 'win-2', tier: 'Manual_Terminal', state: 'waiting_approval' })
      ],
      edges: [],
      actionQueue: [
        makeAction({ action_id: 'relayed-2', kind: 'permission', session_id: 'win-2', parent_session_id: 'cmd-2' })
      ],
      resolvingActionIds: []
    }
    expect(
      selectOrgActionCaller(
        multiCmdState,
        { action_id: 'relayed-2', kind: 'permission', session_id: 'win-2', decision: 'approve' },
        'cmd-1'
      ).sessionId
    ).toBe('cmd-2')

    // R2 RV-006: L2_Subagent spawned by a Manual_Terminal nests under that terminal in manualTerminals
    const nestedTree = buildOrgTree(
      [
        makeNode({ session_id: 'manual-A', tier: 'Manual_Terminal', state: 'streaming', title: 'term-A' }),
        makeNode({ session_id: 'sub-of-manual', parent_session_id: 'manual-A', tier: 'L2_Subagent', state: 'streaming', title: 'helper' })
      ],
      []
    )
    expect(nestedTree.commandRoots).toHaveLength(0)
    expect(nestedTree.manualTerminals).toHaveLength(1)
    expect(nestedTree.manualTerminals[0].children.map((c) => c.node.session_id)).toEqual(['sub-of-manual'])

    // R2 RV-003: in-flight resync rejection does NOT demote healthy 'ready' state restored by an unsolicited id=0 snapshot
    let rejectPendingSubscribe!: () => void
    let callNum = 0
    const fake = createFakeTransport({
      onSend(chan, frame, emit) {
        if (chan === CONTROL_CHAN && frame.req === 'subscribe_org_topology') {
          callNum += 1
          if (callNum === 1) {
            emit(chan, {
              v: 1,
              reply_to: frame.id,
              ev: 'org_topology_snapshot',
              rev: 1,
              generated_at_ms: 1000,
              nodes: [makeNode({ session_id: 'cmd-1', tier: 'L0_Commander' })],
              edges: [],
              action_queue: []
            })
            return
          }
          rejectPendingSubscribe = () =>
            emit(chan, { v: 1, reply_to: frame.id, ev: 'error', code: 'internal', message: 'late timeout' })
        }
      }
    })
    const api = createApi(fake.transport)
    const store = createOrgTopologyStore({ api, transport: fake.transport })
    store.start()
    await vi.waitFor(() => expect(store.getState().rev).toBe(1))

    // Start resync #2; before it fails, an unsolicited id=0 snapshot restores healthy rev=9
    const resyncPromise = store.resync('delta_gap')
    await vi.waitFor(() => expect(callNum).toBe(2))
    fake.emitFrame(CONTROL_CHAN, {
      v: 1,
      id: 0,
      ev: 'org_topology_snapshot',
      rev: 9,
      generated_at_ms: 2000,
      nodes: [makeNode({ session_id: 'cmd-1', tier: 'L0_Commander', title: 'Fresh' })],
      edges: [],
      action_queue: []
    })
    expect(store.getState().status).toBe('ready')
    expect(store.getState().rev).toBe(9)

    // Now the stale resync #2 rejects -> status MUST stay 'ready' without error demotion
    rejectPendingSubscribe()
    await resyncPromise
    expect(store.getState().status).toBe('ready')
    expect(store.getState().rev).toBe(9)
    expect(store.getState().error).toBeNull()
    store.dispose()
  })
})
