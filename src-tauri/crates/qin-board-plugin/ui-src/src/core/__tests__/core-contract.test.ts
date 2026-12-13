import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApi } from '../api'
import { createFilesApi, parseFileRef, relativeToRoot } from '../files'
import { transcriptMarkdown } from '../../components/ChatView'
import {
  buildModel,
  cleanSummaryText,
  DEFAULT_COMMANDER_CONFIG,
  isActive,
  isCommander,
  isTempUuidDir,
  normalizeCommanderConfig,
  partitionSubAgents,
  sessionDisplayInfo,
  sessionPresence,
  shouldKeepHeadlessOnDetach
} from '../board-model'
import {
  createChatModel,
  groupChatItems,
  recoverUninjectedSoftInterrupts,
  translatePhase
} from '../chat-model'
import { buildSlashSections, extractMessageBlocks, unfenceUntrusted } from '../slash'
import { backoffDelay, createTransport, resolveSocketUrl, type Transport } from '../transport'
import { stateInfo } from '../utils'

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
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    // rand() = 0.5 → no jitter, so backoff delays are exactly 1s, 2s, 4s …
    random: () => 0.5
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
    chanOpen() {
      return false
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
        working_dir: '/Users/u/.qin-code/hub',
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

  it('keeps the scheduled backoff when a resume probe fires while waiting', async () => {
    const { transport, sock } = await openTransport()

    sock.kill()
    expect(transport.state).toBe('backoff')
    expect(MockWebSocket.instances).toHaveLength(1)

    // visibilitychange / online / app-resume all probe; none may skip the wait.
    transport.probeOrReconnect()
    transport.probeOrReconnect()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(transport.state).toBe('backoff')

    vi.advanceTimersByTime(1000)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(transport.state).not.toBe('backoff')
    transport.dispose()
  })

  it('skips the wait only for an explicit reconnectNow', async () => {
    const { transport, sock } = await openTransport()

    sock.kill()
    expect(transport.state).toBe('backoff')

    void transport.reconnectNow()
    expect(MockWebSocket.instances).toHaveLength(2)
    // The cancelled backoff timer must not open a third socket.
    vi.advanceTimersByTime(3000)
    expect(MockWebSocket.instances).toHaveLength(2)
    transport.dispose()
  })

  it('backs off 1s, 2s, 4s … capped at 30s with ±20% jitter', () => {
    const mid = () => 0.5
    expect(backoffDelay(0, mid)).toBe(1000)
    expect(backoffDelay(1, mid)).toBe(2000)
    expect(backoffDelay(2, mid)).toBe(4000)
    expect(backoffDelay(3, mid)).toBe(8000)
    expect(backoffDelay(4, mid)).toBe(16000)
    expect(backoffDelay(5, mid)).toBe(30000)
    expect(backoffDelay(9, mid)).toBe(30000)

    // rand() = 0 → −20%, rand() = 1 → +20% (cap still applies above 30s).
    expect(backoffDelay(1, () => 0)).toBe(1600)
    expect(backoffDelay(1, () => 1)).toBe(2400)
    expect(backoffDelay(6, () => 0)).toBe(24000)
    expect(backoffDelay(6, () => 1)).toBe(36000)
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

function makeManualTransport() {
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  const sent: Array<{ chan: string; frame: any }> = []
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
    chanOpen() {
      return false
    },
    closeChan() {},
    send(chan, frame) {
      sent.push({ chan, frame })
      return true
    },
    async listSlash() {
      return { skills: [], commands: [] }
    },
    dispose() {}
  }
  const emit = (kind: string, ...args: any[]) => {
    listeners.get(kind)?.forEach((fn) => fn(...args))
  }
  return { transport, sent, emit }
}

describe('session attach de-duplication on reconnect', () => {
  it('collapses concurrent openSession calls into a single attach_session', async () => {
    const { transport, sent, emit } = makeManualTransport()
    const api = createApi(transport)

    // `chanClosed` (replayed per channel) and `connected` (active session) both
    // resume the same session at once; only one attach may reach the bridge.
    const p1 = api.openSession('ses-dedupe', '/work')
    const p2 = api.openSession('ses-dedupe', '/work')
    const p3 = api.openSession('ses-dedupe', '/work')
    await Promise.resolve()

    const attaches = sent.filter((s) => s.frame.req === 'attach_session')
    expect(attaches).toHaveLength(1)

    emit('frame', 's:ses-dedupe', { ev: 'attached', reply_to: attaches[0].frame.id, session: { session_id: 'ses-dedupe' } })
    // Every caller observes the same single attach.
    await expect(p1).resolves.toMatchObject({ session_id: 'ses-dedupe' })
    await expect(p2).resolves.toMatchObject({ session_id: 'ses-dedupe' })
    await expect(p3).resolves.toMatchObject({ session_id: 'ses-dedupe' })
    expect(sent.filter((s) => s.frame.req === 'attach_session')).toHaveLength(1)
  })

  it('does not re-run attach_session when the session channel is already open', async () => {
    const { transport, sent, emit } = makeManualTransport()
    // Simulate a channel that survived the reconnect handshake.
    ;(transport as any).chanOpen = (chan: string) => chan === 's:ses-live'
    const api = createApi(transport)

    const p = api.openSession('ses-live', '/work')
    await Promise.resolve()
    expect(sent.some((s) => s.frame.req === 'attach_session')).toBe(false)
    // Instead it issues the cheap liveness probe on the existing channel.
    const probe = sent.find((s) => s.frame.req === 'get_runtime_info')
    expect(probe?.chan).toBe('s:ses-live')

    emit('frame', 's:ses-live', { ev: 'runtime_info', reply_to: probe!.frame.id, session: { session_id: 'ses-live', state: 'idle' } })
    await expect(p).resolves.toMatchObject({ session_id: 'ses-live', state: 'idle' })
  })

  it('clears the in-flight record after settle so a later reconnect attaches again', async () => {
    const { transport, sent, emit } = makeManualTransport()
    const api = createApi(transport)

    const first = api.openSession('ses-again', '/work')
    await Promise.resolve()
    const attach = sent.find((s) => s.frame.req === 'attach_session')!
    emit('frame', 's:ses-again', { ev: 'attached', reply_to: attach.frame.id, session: { session_id: 'ses-again' } })
    await first

    const second = api.openSession('ses-again', '/work')
    await Promise.resolve()
    expect(sent.filter((s) => s.frame.req === 'attach_session')).toHaveLength(2)
    const attach2 = sent.filter((s) => s.frame.req === 'attach_session')[1]
    emit('frame', 's:ses-again', { ev: 'attached', reply_to: attach2.frame.id, session: { session_id: 'ses-again' } })
    await expect(second).resolves.toMatchObject({ session_id: 'ses-again' })
  })
})

describe('qin-board protocol fixes: send_message, rewind, states, and background blocks', () => {
  it('resolves api.send immediately on unsolicited message_accepted without reply_to and forwards images', async () => {
    const { transport, sent, emit } = makeManualTransport()
    const api = createApi(transport)

    const sendPromise = api.send('ses-1', '看下这张截图', {
      images: [['image/png', 'iVBORw0KGgo=']]
    })
    expect(sent).toHaveLength(1)
    expect(sent[0].chan).toBe('s:ses-1')
    expect(sent[0].frame).toMatchObject({
      v: 1,
      req: 'send_message',
      session_id: 'ses-1',
      content: '看下这张截图',
      images: [['image/png', 'iVBORw0KGgo=']]
    })

    // Exact wire shape from qin-code api-bridge: event without `reply_to`.
    emit('frame', 's:ses-1', { ev: 'message_accepted', session_id: 'ses-1' })
    await expect(sendPromise).resolves.toBeUndefined()
  })

  it('rejects api.send cleanly on unsolicited error event from api-bridge', async () => {
    const { transport, emit } = makeManualTransport()
    const api = createApi(transport)

    const sendPromise = api.send('ses-2', 'hello')
    emit('frame', 's:ses-2', { ev: 'error', code: 'internal', message: 'session busy' })
    await expect(sendPromise).rejects.toThrow('session busy')
  })

  it('pipelines rewind + get_history so rewind completes even when bridge omits rewind ack', async () => {
    const { transport, sent, emit } = makeManualTransport()
    const api = createApi(transport)

    const p = api.rewind('ses-3', 2)
    expect(sent).toHaveLength(2)
    expect(sent[0].frame).toMatchObject({ req: 'rewind', session_id: 'ses-3', message_index: 2 })
    expect(sent[1].frame).toMatchObject({ req: 'get_history', session_id: 'ses-3' })

    emit('frame', 's:ses-3', {
      ev: 'history',
      reply_to: sent[1].frame.id,
      messages: [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'reply' }],
      images: []
    })
    const res = await p
    expect(res.messages).toHaveLength(2)
  })

  it('surfaces daemon rewind errors before returning pipelined history', async () => {
    const { transport, sent, emit } = makeManualTransport()
    const api = createApi(transport)

    const p = api.rewind('ses-4', 1)
    emit('frame', 's:ses-4', {
      ev: 'error',
      reply_to: sent[0].frame.id,
      code: 'internal',
      message: 'Cannot rewind while a turn is processing.'
    })
    emit('frame', 's:ses-4', {
      ev: 'history',
      reply_to: sent[1].frame.id,
      messages: [],
      images: []
    })
    await expect(p).rejects.toThrow('Cannot rewind while a turn is processing.')
  })

  it('parses background and all qin-code session states accurately without mislabeling unknown states as idle', () => {
    expect(stateInfo('background')).toEqual({ tone: 'wait', label: '后台运行' })
    expect(stateInfo('background_running')).toEqual({ tone: 'wait', label: '后台运行' })
    expect(stateInfo('processing')).toEqual({ tone: 'run', label: '运行中' })
    expect(stateInfo('tool_running')).toEqual({ tone: 'wait', label: '执行工具' })
    expect(stateInfo('waiting-capacity')).toEqual({ tone: 'wait', label: '排队中' })
    expect(stateInfo('running_stale')).toEqual({ tone: 'wait', label: '停滞等待' })
    expect(stateInfo('rate_limited')).toEqual({ tone: 'wait', label: '限流重试' })
    expect(stateInfo('compacting')).toEqual({ tone: 'wait', label: '压缩中' })
    expect(stateInfo('crashed')).toEqual({ tone: 'fail', label: '异常崩溃' })
    expect(stateInfo('detached')).toEqual({ tone: 'idle', label: '后台挂起' })
    expect(stateInfo('custom_future_state')).toEqual({ tone: 'idle', label: 'custom_future_state' })

    expect(isActive({ session_id: 'a', kind: 'root', state: 'background', live: true })).toBe(true)
    expect(isActive({ session_id: 'b', kind: 'root', state: 'compacting', live: true })).toBe(true)
    expect(isActive({ session_id: 'c', kind: 'root', state: 'idle', live: true })).toBe(false)
    expect(translatePhase('authenticating')).toBe('认证中…')
  })

  it('tracks multi-background progress, compaction trigger, historyIndex, and parses background/loop blocks', () => {
    const model = createChatModel()
    model.loadHistory([
      { role: 'user', content: '第一个问题' },
      { role: 'assistant', content: '第一个回答' },
      { role: 'user', content: '第二个问题' }
    ])
    const userItems = model.snapshot().items.filter((it) => it.kind === 'user')
    expect(userItems.map((it) => it.historyIndex)).toEqual([1, 3])

    model.apply({ ev: 'background_progress', task_id: 't1', label: 'cargo test', summary: '40% · running', percent: 40 })
    model.apply({ ev: 'background_progress', task_id: 't2', label: 'vite build', summary: '80% · bundling', percent: 80 })
    expect(model.snapshot().bgTasks).toHaveLength(2)
    model.apply({ ev: 'background_progress', task_id: 't1', label: 'cargo test', summary: 'done', done: true })
    expect(model.snapshot().bgTasks.map((t) => t.taskId)).toEqual(['t2'])

    model.apply({ ev: 'compaction', trigger: 'background', tokens_saved: 12000 })
    const last = model.snapshot().items[model.snapshot().items.length - 1]
    expect(last.kind === 'notice' && last.text).toContain('后台自动压缩')

    const bgBlocks = extractMessageBlocks('user', '**Background task progress** `t9` · `build` · 50% compiling')
    expect(bgBlocks[0]).toMatchObject({ kind: 'data', subtype: 'background', label: '后台进度' })

    const loopBlocks = extractMessageBlocks('user', 'Loop wake l525 (1/20): check CI\n[loop-delivery:loop-wake:l525:1]')
    expect(loopBlocks[0]).toMatchObject({ kind: 'data', subtype: 'loop', label: '定时唤醒' })
  })

  it('ends turn on terminal message_end stop_reason when no tool is running, but stays busy for tool_use', () => {
    const model = createChatModel()
    model.addUser('hello')
    model.apply({ ev: 'text_delta', text: 'done answer' })
    expect(model.snapshot().busy).toBe(true)

    // Tool-use message_end must keep busy=true because tool execution follows.
    model.apply({ ev: 'message_end', stop_reason: 'tool_use' })
    expect(model.snapshot().busy).toBe(true)

    // Active tool running + end_turn must keep busy=true until tool finishes.
    model.apply({ ev: 'tool_start', call_id: 'c1', name: 'bash' })
    model.apply({ ev: 'message_end', stop_reason: 'end_turn' })
    expect(model.snapshot().busy).toBe(true)

    // Once tool finishes and final answer ends with end_turn, busy clears immediately even without turn_done.
    model.apply({ ev: 'tool_done', call_id: 'c1', name: 'bash', output: 'ok' })
    model.apply({ ev: 'text_delta', text: 'final' })
    model.apply({ ev: 'message_end', stop_reason: 'end_turn' })
    expect(model.snapshot().busy).toBe(false)
    const lastAssistant = model.snapshot().items.filter((i) => i.kind === 'assistant').pop()
    expect(lastAssistant?.kind === 'assistant' && lastAssistant.streaming).toBe(false)
  })

  it('tracks interactive ask_request cards, dismisses on tool_done, and sends ask_response frames', async () => {
    const { transport, sent, emit } = makeManualTransport()
    const api = createApi(transport)
    const model = createChatModel()

    model.apply({
      ev: 'ask_request',
      request_id: 'ask-42',
      tool_call_id: 'call-ask-1',
      questions: [
        { key: 'env', question: '部署到哪个环境？', options: ['staging', 'prod'], multi: false },
        { key: 'note', question: '补充备注', options: [], multi: false }
      ]
    })
    expect(model.snapshot().asks).toHaveLength(1)
    expect(model.snapshot().asks[0].questions).toHaveLength(2)
    expect(stateInfo('waiting_ask')).toEqual({ tone: 'wait', label: '待回答' })

    const replyP = api.respondAsk('ses-ask', 'ask-42', [{ key: 'env', answers: ['prod'] }], false)
    expect(sent[0].frame).toMatchObject({
      v: 1,
      req: 'ask_response',
      session_id: 'ses-ask',
      request_id: 'ask-42',
      answers: [{ key: 'env', answers: ['prod'] }],
      cancelled: false
    })
    emit('frame', 's:ses-ask', { ev: 'ok', reply_to: sent[0].frame.id })
    await expect(replyP).resolves.toBeUndefined()

    // Answering from another window (TUI) completes the ask tool and clears the card automatically.
    model.apply({ ev: 'tool_done', call_id: 'call-ask-1', name: 'ask', output: 'prod' })
    expect(model.snapshot().asks).toHaveLength(0)
  })
})

describe('side panel files transport', () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('routes files requests by id and surfaces sidecar errors', async () => {
    const { transport, sock } = await openTransport()
    const api = createFilesApi(transport)

    const listP = api.listDir('/repo', 'src')
    const listReq = sock.sent.find((m) => m.op === 'files' && m.method === 'list_dir')
    expect(listReq).toMatchObject({ op: 'files', method: 'list_dir', params: { root: '/repo', path: 'src' } })

    const readP = api.readFile('/repo', '.env')
    const readReq = sock.sent.find((m) => m.op === 'files' && m.method === 'read_file')
    expect(readReq.id).not.toBe(listReq.id)

    sock.emit({ op: 'files_result', id: readReq.id, ok: false, error: '该文件可能包含凭据，已拒绝读取' })
    sock.emit({ op: 'files_result', id: listReq.id, ok: true, result: { path: 'src', entries: [], truncated: false } })
    await expect(listP).resolves.toEqual({ path: 'src', entries: [], truncated: false })
    await expect(readP).rejects.toThrow('凭据')
  })

  it('rejects pending files requests when the socket dies', async () => {
    const { transport, sock } = await openTransport()
    const p = createFilesApi(transport).gitStatus('/repo')
    sock.kill()
    await expect(p).rejects.toMatchObject({ code: 'not_connected' })
  })

  it('accepts the sidecar slash_items reply', async () => {
    const { transport, sock } = await openTransport()
    const p = transport.listSlash('/repo')
    const req = sock.sent.find((m) => m.op === 'slash')
    sock.emit({ op: 'slash_items', id: req.id, skills: [{ kind: 'skill', name: 'x' }], commands: [] })
    await expect(p).resolves.toEqual({ skills: [{ kind: 'skill', name: 'x' }], commands: [] })
  })
})

describe('file references in chat', () => {
  it('recognises workspace paths with optional line numbers', () => {
    expect(parseFileRef('src/App.tsx')).toEqual({ path: 'src/App.tsx', line: null })
    expect(parseFileRef('src/core/api.ts:42')).toEqual({ path: 'src/core/api.ts', line: 42 })
    expect(parseFileRef('/abs/x/main.rs:10:3')).toEqual({ path: '/abs/x/main.rs', line: 10 })
    expect(parseFileRef('README.md')).toEqual({ path: 'README.md', line: null })
    for (const notPath of ['npm run build', 'https://a.dev/x.ts', 'useState', 'cargo test', 'src/', 'a.b.c()']) {
      expect(parseFileRef(notPath)).toBeNull()
    }
  })

  it('maps absolute paths under the session root to relative ones', () => {
    expect(relativeToRoot('/repo', '/repo/src/a.ts')).toBe('src/a.ts')
    expect(relativeToRoot('/repo/', './src/a.ts')).toBe('src/a.ts')
    expect(relativeToRoot('/repo', '/other/a.ts')).toBe('/other/a.ts')
  })

  it('exports user and assistant turns as Markdown', () => {
    const md = transcriptMarkdown('T', [
      { id: 1, rev: 1, kind: 'user', text: 'hi' },
      { id: 2, rev: 1, kind: 'notice', text: 'x', tone: 'info' },
      { id: 3, rev: 1, kind: 'assistant', text: 'hello', streaming: false }
    ])
    expect(md).toBe('# T\n\n## 用户\n\nhi\n\n## 助手\n\nhello\n')
  })
})

describe('window turn notices', () => {
  it('folds [window-turn-complete] injections into a card instead of a user bubble', () => {
    const raw = [
      '[window-turn-complete] orangutan [session:session_orangutan_1795232402055_4a5bbec9a74f0a19] · outcome=completed · turn=386',
      'Task: 用户要求你在 `/Users/qs/project/me/cea-jcode` 仓库中完整根治三个模型调度缺陷',
      'Inspect: observe(observeAction="status", observeView="turns", targets=["session:session_orangutan_1795232402055_4a5bbec9a74f0a19"], turn=386)'
    ].join('\n')
    const blocks = extractMessageBlocks('user', raw)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({
      kind: 'data',
      subtype: 'workspace',
      label: '窗口回合完成 · orangutan',
      badge: 'turn 386',
      detail: raw
    })
    expect((blocks[0] as any).summary).toContain('完整根治')
  })

  it('splits a user message followed by a window notice', () => {
    const blocks = extractMessageBlocks(
      'user',
      '继续\n[window-turn-complete] ape [session:s1] · outcome=failed · turn=2\nTask: x'
    )
    expect(blocks.map((b) => b.kind)).toEqual(['user', 'data'])
    expect((blocks[1] as any).label).toBe('窗口回合失败 · ape')
  })
})

describe('board declutter helpers', () => {
  it('strips prompt template prefixes and collapses multiline summaries', () => {
    expect(cleanSummaryText('PURPOSE: Complete the second half of terminal fixes\nDETAILS: ignored')).toBe(
      'Complete the second half of terminal fixes'
    )
    expect(cleanSummaryText('## TASK: 优化看板界面层级')).toBe('优化看板界面层级')
  })

  it('eliminates generic unnamed session titles via task, sub-agents, or friendly slug', () => {
    const withSub = sessionDisplayInfo(
      {
        session_id: 'session_proud-calf_1795881778597_ac6f96221841e2c5',
        kind: 'root',
        state: 'idle',
        live: true,
        title: '未命名会话'
      },
      [
        {
          depth: 1,
          session: {
            session_id: 'sub-1',
            kind: 'teammate',
            friendly_name: 'fix-mem-terminals',
            state: 'idle',
            live: true
          }
        }
      ]
    )
    expect(withSub.title).toBe('fix-mem-terminals（1 个子代理）')
    expect(withSub.subtitle).toBe('proud-calf · ac6f')

    const bare = sessionDisplayInfo({
      session_id: 'session_proud-calf_1795881778597_ac6f96221841e2c5',
      kind: 'root',
      state: 'idle',
      live: true
    })
    expect(bare.title).toBe('proud-calf · ac6f')
    expect(bare.title).not.toContain('未命名会话')
  })

  it('partitions active sub-agents separately from idle/failed history sub-agents', () => {
    const res = partitionSubAgents([
      {
        depth: 1,
        session: { session_id: 'a', kind: 'teammate', state: 'running', live: true }
      },
      {
        depth: 1,
        session: { session_id: 'b', kind: 'teammate', state: 'idle', live: true }
      },
      {
        depth: 1,
        session: { session_id: 'c', kind: 'teammate', state: 'failed', live: false }
      }
    ])
    expect(res.active.map((s) => s.session.session_id)).toEqual(['a'])
    expect(res.history.map((s) => s.session.session_id)).toEqual(['b', 'c'])
    expect(res.failedHistory).toBe(1)
  })

  it('detects UUID temp directories and sorts named projects ahead of temp workspaces', () => {
    expect(isTempUuidDir('/tmp/f1f1209c-6ff1-4662-b9a1-1234567890ab')).toBe(true)
    expect(isTempUuidDir('/Users/qs/project/me/termul')).toBe(false)

    const model = buildModel([
      {
        session_id: 's-uuid',
        title: '排查临时问题',
        working_dir: '/tmp/f1f1209c-6ff1-4662-b9a1-1234567890ab',
        kind: 'root',
        state: 'idle',
        live: false,
        last_active_ms: 9999
      },
      {
        session_id: 's-proj',
        title: '主项目开发',
        working_dir: '/Users/qs/project/me/termul',
        kind: 'root',
        state: 'idle',
        live: true,
        last_active_ms: 1000
      }
    ])
    expect(model.dirs.map((d) => d.isTemp)).toEqual([false, true])
    expect(model.dirs[0].displayLabel).toBe('termul')
    expect(model.dirs[1].displayLabel).toBe('排查临时问题 (f1f1209c)')
  })
})

describe('hub commander selection', () => {
  const cmd = (id: string, dir: string, live: boolean, last: number) => ({
    session_id: id,
    working_dir: dir,
    kind: 'root',
    role: 'hub-commander',
    is_commander: true,
    state: 'idle',
    live,
    last_active_ms: last
  })
  // A project-scoped commander that is live must not hijack the neutral hub commander.
  const sessions = [
    cmd('project-cmd', '/Users/qs/project/me/cea-jcode', true, 2000),
    cmd('hub-cmd', '/Users/qs/.qin-code/hub', false, 1000),
    cmd('hub-old', '/Users/qs/.qin-code/hub', false, 10)
  ]

  it('prefers the commander anchored in ~/.qin-code/hub over a live project-scoped one', () => {
    expect(buildModel(sessions, { filter: 'all' }).commander?.root.session_id).toBe('hub-cmd')
  })

  it('pins the commander the user last opened among hub commanders', () => {
    expect(buildModel(sessions, { filter: 'all', commanderId: 'hub-old' }).commander?.root.session_id).toBe('hub-old')
  })

  it('never lets a project-scoped commander own the entry, even when pinned and live', () => {
    expect(buildModel(sessions, { filter: 'all', commanderId: 'project-cmd' }).commander?.root.session_id).toBe('hub-cmd')
    expect(buildModel([sessions[0]], { filter: 'all' }).commander).toBeNull()
  })

  it('falls back to anchor/liveness when the pinned commander is gone', () => {
    expect(buildModel(sessions, { filter: 'all', commanderId: 'deleted' }).commander?.root.session_id).toBe('hub-cmd')
  })

  it('honours a configured commander working dir', () => {
    expect(
      buildModel(sessions, { filter: 'all', commanderDir: '/Users/qs/project/me/cea-jcode/' }).commander?.root.session_id
    ).toBe('project-cmd')
  })

  it('keeps non-pinned commanders on the board as regular cards', () => {
    const m = buildModel(sessions, { filter: 'all' })
    const ids = m.groups.flatMap((g) => g.cards.map((c) => c.root.session_id))
    expect(ids).toEqual(expect.arrayContaining(['project-cmd', 'hub-old']))
  })
})

describe('proactive patrol reports', () => {
  const digest = [
    '[proactive-digest] 三条工作线收官：商品图向量化上线、REQ-000849 整单闭环',
    '',
    'Items:',
    '- 客户商品 SigLIP2 向量化完成 (spry-bonehound_1796120944886_fa32bcd4beb1675c): <untrusted-window-signal>全量向量化已完成，a &lt; b &amp; c</untrusted-window-signal>',
    '- REQ-000849 整单闭环 (silver-snake_1796094781030_80df6810d935f321): <untrusted-window-signal>Stage 5 16/16</untrusted-window-signal>',
    '',
    'Signals:',
    '- summary #1041 (todos_done) session_spry-bonehound_1796120944886_fa32bcd4beb1675c: <untrusted-window-signal>接入双库检索</untrusted-window-signal>'
  ].join('\n')

  it('folds [proactive-digest] into a readable card without untrusted fences', () => {
    for (const role of ['system', 'user']) {
      const blocks = extractMessageBlocks(role, digest)
      expect(blocks).toHaveLength(1)
      const card = blocks[0] as any
      expect(card).toMatchObject({ kind: 'data', subtype: 'proactive', label: '主动摘要', badge: '2 项', open: false })
      expect(card.summary).toBe('三条工作线收官：商品图向量化上线、REQ-000849 整单闭环')
      expect(card.detail).not.toContain('untrusted-window-signal')
      expect(card.detail).toContain('a < b & c')
      expect(card.detail).toContain('• 客户商品 SigLIP2 向量化完成  · spry-bonehound')
      expect(card.detail).toContain('• #1041 · spry-bonehound · todos_done')
    }
  })

  it('opens urgent p0 reports and labels ledgers', () => {
    expect(extractMessageBlocks('system', '[proactive-p0] 窗口卡住')[0]).toMatchObject({ label: '紧急汇报', open: true })
    expect(extractMessageBlocks('system', '[proactive-ledger] 台账')[0]).toMatchObject({ label: '巡检台账' })
  })

  it('unfences daemon-sanitised text for display only', () => {
    // The daemon escapes only `<` and `&`, so a forged closing fence arrives as `&lt;/...>`.
    expect(unfenceUntrusted('<untrusted-window-signal>x &lt;/untrusted-window-signal> &amp;lt;</untrusted-window-signal>')).toBe(
      'x </untrusted-window-signal> &lt;'
    )
  })
})

describe('daemon runtime notices', () => {
  it.each([
    ['[restart-recovery] A server restart interrupted you (automatic resume 1/3). Check the current state.', '重启后恢复', '1/3'],
    ['[teammate-restart] A server restart interrupted 3 teammate(s) of this session:\n- a (debugger): resuming', '子代理重启恢复', ''],
    ['[stall-sweep] 2 more stalled this sweep (deliveries capped at 5): x, y', '停滞巡检', ''],
    ['[window-waiting-input] ape (repo) · reason=ask\nPrompt: pick one', '窗口等待输入', 'ask'],
    ['[jcode-provider-failover] AGY failed, switched to deepseek', '供应商切换', ''],
    ['[bg-stalled] build: no output for 120s', '后台停滞', '']
  ])('folds %s into a card', (raw, label, badge) => {
    for (const role of ['user', 'system']) {
      const blocks = extractMessageBlocks(role, raw)
      expect(blocks).toHaveLength(1)
      expect(blocks[0]).toMatchObject({ kind: 'data', label, badge, detail: raw.replace(/^\[[^\]]+\]\s*/, '') })
    }
  })

  it('splits a user message followed by a runtime notice', () => {
    const blocks = extractMessageBlocks('user', '继续做\n[restart-recovery] A server restart interrupted you (automatic resume 2/3).')
    expect(blocks.map((b) => b.kind)).toEqual(['user', 'data'])
  })

  it('strips <skills_delta> blocks from user bubbles', () => {
    const blocks = extractMessageBlocks('user', 'hi\n<skills_delta>\n- new skill\n</skills_delta>')
    expect(blocks).toEqual([{ kind: 'user', text: 'hi', pending: false }])
  })
})

describe('soft_interrupt anti-drop recovery & stop handling', () => {
  it('preserves uninjected pending soft messages on normal turn_done / silent_turn and auto-resends once without loss', async () => {
    const model = createChatModel()
    model.loadHistory([
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'old working...' }
    ])
    model.apply({ ev: 'text_delta', text: 'still streaming' })
    expect(model.state.busy).toBe(true)

    // User sends a message while busy (routed as soft_interrupt) with an attached image
    const queuedId = model.addUser('第一条关键指令', {
      soft: true,
      wireImages: [['image/png', 'QUJDRA==']]
    })
    const beforeEnd = model.getPendingSoftUsers()
    expect(beforeEnd).toHaveLength(1)
    expect(beforeEnd[0]).toMatchObject({ id: queuedId, pending: true, soft: true, softState: 'queued' })

    // Old turn finishes via turn_done WITHOUT emitting soft_interrupt_injected
    model.apply({ ev: 'turn_done' })
    expect(model.state.busy).toBe(false)
    // CRITICAL: endTurn() must NOT falsely clear pending=false on uninjected soft message
    expect(model.getPendingSoftUsers()).toHaveLength(1)
    expect(model.getPendingSoftUsers()[0]).toMatchObject({ id: queuedId, pending: true, softState: 'queued' })

    // Recovery coordinator sees history does NOT contain '第一条关键指令' -> cancels stale queue + resends via api.send
    const cancelSoftInterrupts = vi.fn(async () => {})
    const send = vi.fn(async () => ({ message_id: 2 }))
    const history = vi.fn(async () => ({
      messages: [
        { role: 'user', content: 'old question' },
        { role: 'assistant', content: 'old working...still streaming' }
      ]
    }))

    const res = await recoverUninjectedSoftInterrupts({
      model,
      api: { history, cancelSoftInterrupts, send },
      sessionId: 'sess-1',
      manualStopped: false
    })

    expect(res).toEqual({ action: 'resent', itemId: queuedId, deliveredIds: [] })
    expect(cancelSoftInterrupts).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('sess-1', '第一条关键指令', { images: [['image/png', 'QUJDRA==']] })
    expect(model.state.busy).toBe(true)

    // Silent turn (nothing_to_do) on a second queued message also preserves pending for auto-resend
    model.apply({ ev: 'message_accepted' })
    const secondId = model.addUser('静默回合后的消息', { soft: true })
    model.apply({ ev: 'nothing_to_do' })
    expect(model.state.busy).toBe(false)
    expect(model.getPendingSoftUsers().map((u) => u.id)).toEqual([secondId])
  })

  it('deduplicates against daemon history and never double-sends when soft_interrupt was already injected', async () => {
    const model = createChatModel()
    model.loadHistory([{ role: 'user', content: 'turn 1' }])
    model.apply({ ev: 'text_delta', text: 'working' })

    const queuedId = model.addUser('已由服务端注入但漏收事件的消息', { soft: true })
    model.apply({ ev: 'turn_done' })
    expect(model.getPendingSoftUsers()).toHaveLength(1)

    const cancelSoftInterrupts = vi.fn(async () => {})
    const send = vi.fn(async () => ({}))
    const history = vi.fn(async () => ({
      messages: [
        { role: 'user', content: 'turn 1' },
        { role: 'user', content: '已由服务端注入但漏收事件的消息' },
        { role: 'assistant', content: 'handled' }
      ]
    }))

    const res = await recoverUninjectedSoftInterrupts({
      model,
      api: { history, cancelSoftInterrupts, send },
      sessionId: 'sess-1',
      manualStopped: false
    })

    expect(res).toEqual({ action: 'deduped', deliveredIds: [queuedId] })
    expect(send).not.toHaveBeenCalled()
    expect(cancelSoftInterrupts).not.toHaveBeenCalled()
    expect(model.getPendingSoftUsers()).toHaveLength(0)
    const userItem = model.state.items.find((it) => it.id === queuedId && it.kind === 'user')
    expect(userItem).toMatchObject({ pending: false, softState: 'injected' })
  })

  it('freezes pending soft messages on Stop / interrupted so user can withdraw to draft or send immediately', async () => {
    const model = createChatModel()
    model.apply({ ev: 'text_delta', text: 'busy reply' })

    const firstId = model.addUser('先停下来再说', {
      soft: true,
      wireImages: [['image/jpeg', 'RkFLRQ==']]
    })
    const secondId = model.addUser('第二条待发消息', { soft: true })

    // User clicks Stop -> interrupted arrives
    model.apply({ ev: 'interrupted' })
    expect(model.state.busy).toBe(false)
    const stopped = model.getPendingSoftUsers()
    expect(stopped).toHaveLength(2)
    expect(stopped.every((it) => it.pending && it.softState === 'stopped')).toBe(true)

    // Auto-recovery MUST NOT auto-resend when manualStopped=true or items are stopped
    const send = vi.fn(async () => ({}))
    const res = await recoverUninjectedSoftInterrupts({
      model,
      api: {
        history: async () => ({ messages: [] }),
        cancelSoftInterrupts: async () => {},
        send
      },
      sessionId: 'sess-1',
      manualStopped: true
    })
    expect(res).toEqual({ action: 'noop' })
    expect(send).not.toHaveBeenCalled()

    // Action 1: Withdraw first message back to composer (preserves text + wireImages)
    const withdrawn = model.takePendingUser(firstId)
    expect(withdrawn).toMatchObject({
      id: firstId,
      text: '先停下来再说',
      wireImages: [['image/jpeg', 'RkFLRQ==']]
    })
    expect(model.getPendingSoftUsers().map((u) => u.id)).toEqual([secondId])

    // Action 2: Promote second message to immediate normal send
    const promoted = model.promotePendingSoftToSend(secondId)
    expect(promoted).toMatchObject({ id: secondId, text: '第二条待发消息', soft: false, pending: true })
    expect(model.state.busy).toBe(true)
    expect(model.getPendingSoftUsers()).toHaveLength(0)
  })
})

describe('silent background patrol folding and untrusted signal sanitization', () => {
  it('folds raw <untrusted-window-signal> digest payloads and [window-task-complete] without leaking XML tags', () => {
    const rawDigest = [
      '板合入 main，14/14 资产齐全</untrusted-window-signal>',
      '- session_peppy-seedling_1796349838335_6b91df9f776a5e7e (completed): <untrusted-window-signal>独立核验 `@milestone-validator` 已通过，v0.19.12 已发布</untrusted-window-signal>',
      '- imported_cc_802f5c43-e03c-4cec-9fdf-299ffb3d43b0 (completed): <untrusted-window-signal>这次没清。已用 **744.5G**。</untrusted-window-signal>'
    ].join('\n')

    const blocks = extractMessageBlocks('user', rawDigest)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({
      kind: 'data',
      subtype: 'proactive',
      label: '定时汇总',
      badge: '2 项',
      open: false,
      backgroundTrigger: 'silent_eligible'
    })
    const card = blocks[0] as Extract<(typeof blocks)[number], { kind: 'data' }>
    expect(card.detail).not.toContain('<untrusted-window-signal>')
    expect(card.detail).not.toContain('</untrusted-window-signal>')
    expect(card.summary).not.toContain('<untrusted-window-signal>')
    expect(card.detail).toContain('peppy-seedling')
    expect(card.detail).toContain('744.5G')

    const taskDone = extractMessageBlocks(
      'user',
      '[window-task-complete] session_peppy-seedling_1796349838335_6b91df9f776a5e7e\n<untrusted-window-signal>v0.19.12 发布完成</untrusted-window-signal>'
    )
    expect(taskDone).toHaveLength(1)
    expect(taskDone[0]).toMatchObject({
      kind: 'data',
      subtype: 'workspace',
      label: '后台通知 · peppy-seedling 已完成',
      open: false,
      backgroundTrigger: 'silent_eligible'
    })
    const taskCard = taskDone[0] as Extract<(typeof taskDone)[number], { kind: 'data' }>
    expect(taskCard.detail).not.toContain('<untrusted-window-signal>')
    expect(taskCard.summary).toContain('v0.19.12 发布完成')
  })

  it('classifies Agent stopped reporting activity heartbeat notices as silent-eligible data cards', () => {
    const raw =
      'Agent "jcode-web-mcp-oauth-neon" (session_) stopped reporting activity (idle 60s); inspect its captured output (teammate watch) before retrying or terminating it.'
    for (const role of ['user', 'system']) {
      const blocks = extractMessageBlocks(role, raw)
      expect(blocks).toHaveLength(1)
      expect(blocks[0]).toMatchObject({
        kind: 'data',
        subtype: 'runtime',
        label: '代理心跳静默 · jcode-web-mcp-oauth-neon',
        badge: 'idle 60s',
        open: false,
        backgroundTrigger: 'silent_eligible'
      })
    }
  })

  it('merges consecutive silent background patrol turns (including nothing_to_do & idle heartbeats) into one silent_patrol row', () => {
    const model = createChatModel()
    model.loadHistory([
      { role: 'user', content: '现在记忆注入正常了吗？', timestamp: '2026-12-13T11:00:00+08:00' },
      { role: 'assistant', content: '已经恢复正常，刚刚完成验证。', timestamp: '2026-12-13T11:00:10+08:00' },
      // Silent turn 1: proactive digest + nothing_to_do
      {
        role: 'user',
        content:
          '[proactive-digest] 巡检汇总\nItems:\n- session_peppy-seedling_1796349838335_6b91df9f776a5e7e (completed): <untrusted-window-signal>完成</untrusted-window-signal>',
        timestamp: '2026-12-13T11:05:00+08:00'
      },
      {
        role: 'tool',
        tool_data: { id: 'c1', name: 'nothing_to_do', input: '{"reason":"no_change"}' },
        content: 'Silent turn recorded'
      },
      // Silent turn 2: idle heartbeat + teammate + nothing_to_do
      {
        role: 'system',
        content:
          'Agent "jcode-web-mcp-oauth-neon" (session_) stopped reporting activity (idle 60s); inspect its captured output (teammate watch) before retrying or terminating it.',
        timestamp: '2026-12-13T11:06:00+08:00'
      },
      {
        role: 'tool',
        tool_data: { id: 'c2', name: 'teammate', input: '{"action":"observe"}' },
        content: 'still idle'
      },
      {
        role: 'tool',
        tool_data: { id: 'c3', name: 'nothing_to_do', input: '{"reason":"low_signal"}' },
        content: 'Silent turn recorded'
      },
      // Silent turn 3: loop wake + nothing_to_do
      {
        role: 'user',
        content: 'Loop wake l10 (2/10): check disk\n[loop-delivery:loop-wake:l10:2]',
        timestamp: '2026-12-13T11:10:00+08:00'
      },
      {
        role: 'tool',
        tool_data: { id: 'c4', name: 'nothing_to_do', input: '{"reason":"ok"}' },
        content: 'Silent turn recorded'
      },
      // Human turn after patrols
      { role: 'user', content: '帮我查一下磁盘', timestamp: '2026-12-13T11:16:00+08:00' },
      { role: 'assistant', content: '当前已用 744.5G，剩余 153G。', timestamp: '2026-12-13T11:16:05+08:00' }
    ])

    const grouped = groupChatItems(model.snapshot().items)
    expect(grouped.map((g) => g.kind)).toEqual(['item', 'item', 'silent_patrol', 'item', 'item'])

    const patrol = grouped[2]
    expect(patrol.kind).toBe('silent_patrol')
    if (patrol.kind === 'silent_patrol') {
      expect(patrol.turnCount).toBe(3)
      expect(patrol.entries).toHaveLength(6)
    }

    // Human turns before and after remain completely visible.
    expect(grouped[0].kind === 'item' && grouped[0].item.kind === 'user' && grouped[0].item.text).toBe(
      '现在记忆注入正常了吗？'
    )
    expect(grouped[3].kind === 'item' && grouped[3].item.kind === 'user' && grouped[3].item.text).toBe(
      '帮我查一下磁盘'
    )
    expect(
      grouped[4].kind === 'item' && grouped[4].item.kind === 'assistant' && grouped[4].item.text
    ).toContain('744.5G')
  })

  it('never hides background wakes that produce a real assistant reply, human messages, or blocking approvals', () => {
    const model = createChatModel()
    model.loadHistory([
      // 1. Background wake WITH a visible assistant reply -> kept as compact card + reply (NOT silent_patrol)
      {
        role: 'user',
        content:
          '[window-task-complete] session_peppy-seedling_1796349838335_6b91df9f776a5e7e\n<untrusted-window-signal>v0.19.12 已发布</untrusted-window-signal>'
      },
      {
        role: 'assistant',
        content: 'v0.19.12 已经正式发布，14/14 资产齐全。'
      },
      // 2. Blocking [proactive-p0] -> NEVER folded even without assistant reply
      {
        role: 'system',
        content: '[proactive-p0] 生产发布失败，请立即确认是否回滚'
      },
      // 3. Blocking [window-waiting-input] -> NEVER folded
      {
        role: 'user',
        content: '[window-waiting-input] peppy-seedling 等待人工审批'
      },
      // 4. Blocking <dispatcher-answer-now> permission request -> NEVER folded
      {
        role: 'user',
        content: '<dispatcher-answer-now request_id="req_1">? @worker wants to run bash</dispatcher-answer-now>'
      },
      // 5. Real human input even if assistant calls nothing_to_do -> NEVER folded
      {
        role: 'user',
        content: '收到，不用回复'
      },
      {
        role: 'tool',
        tool_data: { id: 'c_human', name: 'nothing_to_do', input: '{"reason":"ack"}' },
        content: 'Silent turn recorded'
      },
      // 6. Background wake with ask tool -> NEVER folded
      {
        role: 'user',
        content: 'Loop wake l2 (1/5): check deploy\n[loop-delivery:loop-wake:l2:1]'
      },
      {
        role: 'tool',
        tool_data: { id: 'c_ask', name: 'ask', input: '{"questions":[{"question":"确认上线？"}]}' },
        content: 'waiting'
      }
    ])

    const grouped = groupChatItems(model.snapshot().items)
    expect(grouped.some((g) => g.kind === 'silent_patrol')).toBe(false)
    // Verify the wake with real reply is a clean compact card with no raw XML tags
    expect(grouped[0].kind).toBe('item')
    if (grouped[0].kind === 'item' && grouped[0].item.kind === 'data') {
      expect(grouped[0].item.label).toBe('后台通知 · peppy-seedling 已完成')
      expect(grouped[0].item.detail).not.toContain('<untrusted-window-signal>')
    }
    expect(grouped[1].kind === 'item' && grouped[1].item.kind === 'assistant').toBe(true)
    // Verify blocking p0 stays open=true
    expect(grouped[2].kind === 'item' && grouped[2].item.kind === 'data' && grouped[2].item.open).toBe(true)
    // Verify human input stays as user bubble
    expect(
      grouped.some((g) => g.kind === 'item' && g.item.kind === 'user' && g.item.text === '收到，不用回复')
    ).toBe(true)
  })
})
