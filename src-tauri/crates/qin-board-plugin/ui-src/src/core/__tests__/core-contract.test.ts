import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApi } from '../api'
import {
  buildModel,
  DEFAULT_COMMANDER_CONFIG,
  isCommander,
  normalizeCommanderConfig,
  sessionPresence,
  shouldKeepHeadlessOnDetach
} from '../board-model'
import { createChatModel, groupChatItems } from '../chat-model'
import { buildSlashSections } from '../slash'
import { createTransport, resolveSocketUrl, type Transport } from '../transport'

// Vitest runs this suite in the `node` environment, so install the small slice of
// the browser surface the transport and api clients touch. Delegating to
// `globalThis` keeps `vi.useFakeTimers()` authoritative.
const globalAny = globalThis as any
if (!globalAny.window) {
  globalAny.window = {
    setTimeout: (fn: (...args: any[]) => void, ms?: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id: any) => globalThis.clearTimeout(id),
    location: {
      protocol: 'http:',
      pathname: '/plugin-ui/org.qincode.board/gen/sess/index.html',
      host: '127.0.0.1:7788'
    }
  }
}

/** Minimal WebSocket double that records frames and lets a test emit inbound traffic. */
class MockWebSocket {
  static instances: MockWebSocket[] = []
  readyState = 1
  closed = false
  sent: any[] = []
  onopen: ((ev: any) => void) | null = null
  onmessage: ((ev: any) => void) | null = null
  onclose: ((ev: any) => void) | null = null
  onerror: ((ev: any) => void) | null = null
  constructor(readonly url: string) {
    MockWebSocket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.onclose?.({})
  }
  emit(msg: any) {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
  /** The browser delivers `onclose` when the TCP socket really dies. */
  kill() {
    this.readyState = 3
    this.onclose?.({})
  }
}

async function openTransport() {
  const transport = createTransport({
    invoke: async () => ({ ready: true, port: 4321, token: 'test-token' }),
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket
  })
  await transport.start()
  const sock = MockWebSocket.instances[MockWebSocket.instances.length - 1]
  expect(sock).toBeTruthy()
  sock.emit({ op: 'ready' })
  expect(transport.state).toBe('open')
  return { transport, sock }
}

function makeMockTransport() {
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  const sent: Array<{ chan: string; frame: any }> = []
  const closed: string[] = []
  const transport: Transport = {
    state: 'open',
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
    async openChan() {
      return null
    },
    closeChan(chan) {
      closed.push(chan)
    },
    send(chan, frame) {
      sent.push({ chan, frame })
      const emit = (reply: any) => {
        queueMicrotask(() => {
          listeners.get('frame')?.forEach((fn) => fn(chan, reply))
        })
      }
      if (frame.req === 'create_session') {
        emit({
          v: 1,
          reply_to: frame.id,
          ev: 'attached',
          session: {
            session_id: 'ses_cmd_1',
            title: frame.title,
            working_dir: frame.working_dir,
            model: frame.model,
            status: 'idle'
          }
        })
      } else if (frame.req === 'attach_session') {
        emit({
          v: 1,
          reply_to: frame.id,
          ev: 'attached',
          session: { session_id: frame.session_id, status: 'idle' }
        })
      } else if (frame.req === 'get_runtime_info') {
        emit({
          v: 1,
          reply_to: frame.id,
          ev: 'runtime_info',
          provider: 'anthropic',
          model: 'claude-opus-4-6',
          reasoning_effort: 'high',
          permission_mode: 'auto',
          routes: [
            { model: 'claude-opus-4-6', provider: 'anthropic', available: true, detail: 'direct' },
            { model: 'gpt-5.4', provider: 'openai', available: true, detail: 'direct' }
          ]
        })
      } else {
        emit({ v: 1, reply_to: frame.id, ev: 'ok' })
      }
      return true
    },
    async listSlash() {
      return { skills: [], commands: [] }
    },
    dispose() {}
  }
  return { transport, sent, closed }
}

describe('qin-board v0.2 core contracts', () => {
  it('normalizes commander config safely', () => {
    expect(normalizeCommanderConfig(null)).toEqual(DEFAULT_COMMANDER_CONFIG)
    expect(
      normalizeCommanderConfig({
        title: '  My Hub ',
        model: 'claude-opus-4-6',
        reasoningEffort: 'xhigh',
        permissionMode: 'ask',
        workingDir: '/work/termul'
      })
    ).toEqual({
      title: 'My Hub',
      model: 'claude-opus-4-6',
      reasoningEffort: 'xhigh',
      permissionMode: 'ask',
      workingDir: '/work/termul'
    })
  })

  it('pins live commander and classifies presence accurately', () => {
    const sessions = [
      {
        session_id: 'cmd-1',
        title: 'Hub Commander',
        working_dir: '/work/a',
        kind: 'root',
        role: 'hub-commander',
        is_commander: true,
        managed_headless: true,
        is_headless: true,
        live: true,
        attached_clients: 0,
        last_active_ms: 2000,
        state: 'idle'
      },
      {
        session_id: 'tui-1',
        title: 'Frontend',
        working_dir: '/work/a',
        kind: 'root',
        live: true,
        attached_clients: 1,
        last_active_ms: 3000,
        state: 'streaming'
      },
      {
        session_id: 'old-1',
        title: 'Old Task',
        working_dir: '/work/b',
        kind: 'root',
        live: false,
        attached_clients: 0,
        last_active_ms: 1000,
        state: 'idle'
      }
    ]
    expect(isCommander(sessions[0])).toBe(true)
    expect(shouldKeepHeadlessOnDetach(sessions[0])).toBe(true)
    expect(shouldKeepHeadlessOnDetach(sessions[1])).toBe(false)
    expect(sessionPresence(sessions[0]).label).toBe('无头托管')
    expect(sessionPresence(sessions[1]).label).toBe('前端在线')
    expect(sessionPresence(sessions[2]).label).toBe('离线历史')

    const model = buildModel(sessions, { filter: 'all', projectPath: '/work/a' })
    expect(model.commander?.root.session_id).toBe('cmd-1')
    expect(model.groups.flatMap((g) => g.cards.map((c) => c.root.session_id))).toEqual(['tui-1', 'old-1'])
  })

  it('sends full commander config on createSession and keep_headless_on_detach on attach', async () => {
    const { transport, sent, closed } = makeMockTransport()
    const api = createApi(transport)

    const cat = await api.listCatalogModels()
    expect(cat.models).toEqual(['claude-opus-4-6', 'gpt-5.4'])
    expect(cat.current).toBe('claude-opus-4-6')

    const created = await api.createSession({
      workingDir: '/work/termul',
      title: 'Hub Commander',
      role: 'hub-commander',
      managedHeadless: true,
      isCommander: true,
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
      permissionMode: 'auto'
    })
    expect(created.session_id).toBe('ses_cmd_1')
    const createReq = sent.find((s) => s.frame.req === 'create_session')
    expect(typeof createReq?.frame.id).toBe('number')
    expect(createReq?.frame.id).toBeGreaterThan(0)
    expect(createReq?.frame).toMatchObject({
      working_dir: '/work/termul',
      title: 'Hub Commander',
      role: 'hub-commander',
      managed_headless: true,
      is_commander: true,
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
      permission_mode: 'auto'
    })
    expect(closed).toContain(createReq?.chan)

    await api.openSession('ses_cmd_1', '/work/termul', { keepHeadlessOnDetach: true })
    const attachReq = sent.find((s) => s.frame.req === 'attach_session')
    expect(attachReq?.frame.keep_headless_on_detach).toBe(true)

    await api.setModel('ses_cmd_1', 'gpt-5.4')
    await api.setReasoningEffort('ses_cmd_1', 'xhigh')
    await api.setPermissionMode('ses_cmd_1', 'ask')
    expect(sent.map((s) => s.frame.req)).toContain('set_model')
    expect(sent.map((s) => s.frame.req)).toContain('set_reasoning_effort')
    expect(sent.map((s) => s.frame.req)).toContain('set_permission_mode')
  })

  it('groups reasoning and tool calls and tracks runtime metadata in chat model', () => {
    const m = createChatModel()
    m.addUser('检查所有项目')
    m.apply({ ev: 'reasoning_delta', text: '先列出项目' })
    m.apply({ ev: 'reasoning_done', duration_secs: 2.1 })
    m.apply({ ev: 'tool_start', call_id: 'c1', name: 'bash' })
    m.apply({ ev: 'tool_input_delta', call_id: 'c1', delta: '{"command":"ls"}' })
    m.apply({ ev: 'tool_done', call_id: 'c1', name: 'bash', output: 'ok' })
    m.apply({ ev: 'text_delta', text: '全部正常。' })
    m.apply({ ev: 'token_usage', input: 1200, output: 300 })
    m.apply({
      ev: 'runtime_info',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
      permission_mode: 'auto',
      routes: []
    })
    m.apply({ ev: 'turn_done' })

    const snap = m.snapshot()
    expect(snap.model).toBe('claude-opus-4-6')
    expect(snap.effort).toBe('high')
    expect(snap.permissionMode).toBe('auto')
    expect(snap.usage).toEqual({ input: 1200, output: 300, cacheRead: undefined })

    const grouped = groupChatItems(snap.items)
    expect(grouped.map((g) => g.kind)).toEqual(['item', 'activity', 'item'])
    if (grouped[1].kind === 'activity') {
      expect(grouped[1].items.map((it) => it.kind)).toEqual(['reasoning', 'tool'])
    }
  })

  it('produces fresh immutable item references on streaming deltas so React.memo re-renders live', () => {
    const m = createChatModel()
    m.addUser('hello')
    m.apply({ ev: 'message_accepted' })
    const s0 = m.snapshot()
    m.apply({ ev: 'text_delta', text: '你' })
    const s1 = m.snapshot()
    m.apply({ ev: 'text_delta', text: '好' })
    const s2 = m.snapshot()
    m.apply({ ev: 'turn_done' })
    const s3 = m.snapshot()

    // Untouched historical user message keeps referential equality for React.memo
    expect(s1.items[0]).toBe(s0.items[0])
    expect(s2.items[0]).toBe(s1.items[0])
    // Actively streaming assistant item gets fresh object references on every delta and on turn_done
    expect(s1.items[1]).not.toBe(s2.items[1])
    expect(s1.items[1].kind === 'assistant' && s1.items[1].text).toBe('你')
    expect(s2.items[1].kind === 'assistant' && s2.items[1].text).toBe('你好')
    expect(s2.items[1].kind === 'assistant' && s2.items[1].streaming).toBe(true)
    expect(s3.items[1]).not.toBe(s2.items[1])
    expect(s3.items[1].kind === 'assistant' && s3.items[1].streaming).toBe(false)
  })

  it('builds slash sections for /model and /effort', () => {
    const modelSec = buildSlashSections('/model opus', {
      models: ['claude-opus-4-6', 'gpt-5.4'],
      currentModel: 'claude-opus-4-6',
      skills: [],
      commands: []
    })
    expect(modelSec[0].items.map((i) => i.value)).toEqual(['claude-opus-4-6'])

    const effSec = buildSlashSections('/effort hi', {
      models: [],
      currentEffort: 'high',
      skills: [],
      commands: []
    })
    expect(effSec[0].items.some((i) => i.value === 'high')).toBe(true)
  })

  it('resolves socket urls for desktop, http proxy and https proxy', () => {
    const endpoint = { port: 4321, token: 'a b&c' }
    // Desktop custom protocol keeps the loopback sidecar with its token.
    expect(
      resolveSocketUrl(
        {
          protocol: 'se-plugin:',
          pathname: '/org.qincode.board/gen/sess/index.html',
          host: 'localhost'
        },
        endpoint
      )
    ).toBe('ws://127.0.0.1:4321/?token=a%20b%26c')

    // LAN browser talks to the host's same-origin proxy, no port/token.
    expect(
      resolveSocketUrl(
        {
          protocol: 'http:',
          pathname: '/plugin-ui/org.qincode.board/gen/sess/index.html',
          host: '192.168.1.5:8787'
        },
        null
      )
    ).toBe('ws://192.168.1.5:8787/plugin-ui-ws/org.qincode.board/gen/sess')

    // Tailnet HTTPS upgrades the proxy socket to wss.
    expect(
      resolveSocketUrl(
        {
          protocol: 'https:',
          pathname: '/plugin-ui/org.qincode.board/gen/sess/ui/index.html',
          host: 'box.tailnet.ts.net'
        },
        endpoint
      )
    ).toBe('wss://box.tailnet.ts.net/plugin-ui-ws/org.qincode.board/gen/sess')
  })
})

describe('transport resume probe', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reconnects immediately from backoff without waiting for the backoff timer', async () => {
    const { transport, sock } = await openTransport()

    sock.kill()
    expect(transport.state).toBe('backoff')
    expect(MockWebSocket.instances).toHaveLength(1)

    transport.probeOrReconnect()

    expect(MockWebSocket.instances).toHaveLength(2)
    expect(transport.state).not.toBe('backoff')
    // The cancelled 1s backoff timer must not open a third socket.
    vi.advanceTimersByTime(3000)
    expect(MockWebSocket.instances).toHaveLength(2)
    transport.dispose()
  })

  it('reconnects a silent zombie `open` socket after the default fast timeout', async () => {
    const { transport, sock } = await openTransport()

    transport.probeOrReconnect()
    expect(sock.sent.some((frame) => frame.op === 'ping')).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(1)

    vi.advanceTimersByTime(2499)
    expect(MockWebSocket.instances).toHaveLength(1)

    vi.advanceTimersByTime(2)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(transport.state).not.toBe('open')
    transport.dispose()
  })

  it('keeps a healthy `open` socket when a pong arrives before the fast timeout', async () => {
    const { transport, sock } = await openTransport()

    transport.probeOrReconnect()
    sock.emit({ op: 'pong' })

    vi.advanceTimersByTime(10000)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(transport.state).toBe('open')
    expect(sock.closed).toBe(false)
    transport.dispose()
  })

  it('honours an explicit fast timeout', async () => {
    const { transport } = await openTransport()

    transport.probeOrReconnect(600)
    vi.advanceTimersByTime(599)
    expect(MockWebSocket.instances).toHaveLength(1)

    vi.advanceTimersByTime(2)
    expect(MockWebSocket.instances).toHaveLength(2)
    transport.dispose()
  })
})
