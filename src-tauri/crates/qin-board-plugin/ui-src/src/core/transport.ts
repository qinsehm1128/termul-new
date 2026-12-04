import type { ConnectionState, SlashCatalogItem } from './types'

const ENDPOINT_TRIES = 15
const ENDPOINT_DELAY_MS = 1000
/**
 * Reconnect backoff: 1s, 2s, 4s, 8s, 16s, then 30s, with ±20% jitter so
 * several plugin views (desktop + phones) that dropped together do not
 * re-knock the sidecar — and through it `qin-code api-bridge` — in lockstep.
 */
const BACKOFF_BASE_MS = 1000
const BACKOFF_CAP_MS = 30000
const BACKOFF_JITTER = 0.2
const LOCAL_READY_TIMEOUT_MS = 8000
const REMOTE_READY_TIMEOUT_MS = 18000
const LOCAL_CHAN_OPEN_TIMEOUT_MS = 12000
const REMOTE_CHAN_OPEN_TIMEOUT_MS = 22000
const PING_EVERY_MS = 15000
const SILENCE_LIMIT_MS = 40000
/** How long a resume probe waits for any inbound frame before declaring the socket dead. */
const FAST_PROBE_MS = 2500

export interface EndpointInfo {
  port: number
  token: string
}

export interface LocationLike {
  protocol: string
  pathname: string
  host: string
}

/** Same-origin host proxy prefix issued for this view: `/plugin-ui/{id}/{gen}/{session}`. */
const REMOTE_UI_PREFIX = /^\/plugin-ui\/([^/]+)\/([^/]+)\/([^/]+)/

/**
 * Resolves the sidecar websocket URL.
 *
 * - `se-plugin://` (desktop Tauri) or any non-HTTP origin keeps the local
 *   `invoke('endpoint')` → `ws://127.0.0.1:{port}/?token=…` path.
 * - A browser served over HTTP(S) under `/plugin-ui/{id}/{gen}/{session}` talks
 *   to the host's same-origin reverse proxy `/plugin-ui-ws/{id}/{gen}/{session}`;
 *   no loopback port or token crosses to the client.
 */
/** True when the plugin is served over HTTP(S) through the host's remote `/plugin-ui/` proxy. */
export function isRemoteProxyLocation(locationLike?: LocationLike | null): boolean {
  if (!locationLike) return false
  const remote = locationLike.protocol === 'http:' || locationLike.protocol === 'https:'
  return remote && REMOTE_UI_PREFIX.test(locationLike.pathname)
}

/**
 * Returns handshake/channel/probe timeouts tuned for either local loopback or
 * higher-latency remote tunnels (mobile / se-relay / Tailscale).
 */
export function transportTimeouts(locationLike?: LocationLike | null): {
  readyMs: number
  chanOpenMs: number
  fastProbeMs: number
} {
  if (isRemoteProxyLocation(locationLike)) {
    return {
      readyMs: REMOTE_READY_TIMEOUT_MS,
      chanOpenMs: REMOTE_CHAN_OPEN_TIMEOUT_MS,
      fastProbeMs: FAST_PROBE_MS
    }
  }
  return {
    readyMs: LOCAL_READY_TIMEOUT_MS,
    chanOpenMs: LOCAL_CHAN_OPEN_TIMEOUT_MS,
    fastProbeMs: FAST_PROBE_MS
  }
}

export function resolveSocketUrl(
  locationLike: LocationLike,
  endpoint: EndpointInfo | null
): string | null {
  const remote = locationLike.protocol === 'http:' || locationLike.protocol === 'https:'
  if (remote) {
    const match = REMOTE_UI_PREFIX.exec(locationLike.pathname)
    if (match) {
      const wsProtocol = locationLike.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${wsProtocol}//${locationLike.host}/plugin-ui-ws/${match[1]}/${match[2]}/${match[3]}`
    }
  }
  if (endpoint) {
    return `ws://127.0.0.1:${endpoint.port}/?token=${encodeURIComponent(endpoint.token)}`
  }
  return null
}

export interface Transport {
  readonly state: ConnectionState
  readonly detail: Record<string, unknown> | null
  on: (kind: 'state' | 'frame' | 'chanClosed' | 'connected', fn: (...args: any[]) => void) => () => void
  start: () => Promise<void>
  refetch: () => Promise<void>
  reconnectNow: () => Promise<void>
  /**
   * Resume-time liveness probe. Invisible to the user when the socket is
   * healthy; fast-fails a zombie socket that iOS kept "open" after backgrounding.
   */
  probeOrReconnect: (fastTimeoutMs?: number) => void
  openChan: (chan: string) => Promise<any>
  /** True when `chan` completed its handshake on the current socket. */
  chanOpen: (chan: string) => boolean
  closeChan: (chan: string) => void
  send: (chan: string, frame: Record<string, unknown>) => boolean
  listSlash: (workingDir?: string | null) => Promise<{ skills: SlashCatalogItem[]; commands: SlashCatalogItem[] }>
  /** Read-only side-panel request (`list_dir`, `read_file`, `search_files`, `git_status`, `git_diff`). */
  files: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<any>
  dispose: () => void
}

/**
 * Delay before the n-th consecutive reconnect: 1s, 2s, 4s … capped at 30s, with
 * ±20% jitter. `rand` is injectable so tests get a deterministic schedule.
 */
export function backoffDelay(attempt: number, rand: () => number = Math.random): number {
  const n = Math.max(0, attempt | 0)
  const base = Math.min(BACKOFF_BASE_MS * 2 ** n, BACKOFF_CAP_MS)
  const jitter = 1 + (rand() * 2 - 1) * BACKOFF_JITTER
  return Math.round(Math.min(base * jitter, BACKOFF_CAP_MS * (1 + BACKOFF_JITTER)))
}

function validEndpoint(res: any): res is EndpointInfo {
  return (
    !!res &&
    res.ready === true &&
    Number.isInteger(res.port) &&
    res.port > 0 &&
    res.port < 65536 &&
    typeof res.token === 'string' &&
    res.token.length > 0 &&
    res.token.length <= 512
  )
}

async function fetchEndpoint(
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<any>,
  opts: { tries: number; delayMs: number; isCancelled: () => boolean; sleep: (ms: number) => Promise<void> }
): Promise<EndpointInfo> {
  let last = '服务未就绪'
  for (let i = 0; i < opts.tries; i++) {
    if (opts.isCancelled()) throw Object.assign(new Error('cancelled'), { cancelled: true })
    try {
      const res = await invoke('endpoint', {})
      if (validEndpoint(res)) return { port: res.port, token: res.token }
      last = res && res.error ? String(res.error) : '服务未就绪'
    } catch (error: any) {
      last = (error && error.message) || String(error)
    }
    if (i < opts.tries - 1) await opts.sleep(opts.delayMs)
  }
  if (opts.isCancelled()) throw Object.assign(new Error('cancelled'), { cancelled: true })
  throw Object.assign(new Error(last), { code: 'endpoint_unavailable' })
}

export function createTransport(deps: {
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<any>
  WebSocketImpl?: typeof WebSocket
  /** Jitter source for reconnect backoff; defaults to `Math.random`. */
  random?: () => number
}): Transport {
  const invoke = deps.invoke
  const WS = deps.WebSocketImpl || window.WebSocket
  const random = deps.random || Math.random
  const listeners = {
    state: new Set<(...args: any[]) => void>(),
    frame: new Set<(...args: any[]) => void>(),
    chanClosed: new Set<(...args: any[]) => void>(),
    connected: new Set<(...args: any[]) => void>()
  }

  let state: ConnectionState = 'idle'
  let detail: Record<string, unknown> | null = null
  let gen = 0
  let ws: WebSocket | null = null
  let endpoint: EndpointInfo | null = null
  let attempt = 0
  let everConnected = false
  let backoffTimer: number | null = null
  let readyTimer: number | null = null
  let pingTimer: number | null = null
  let fastProbeTimer: number | null = null
  let lastSeen = 0

  interface ChanEntry {
    open: boolean
    hello: any
    waiters: Array<{ resolve: (v: any) => void; reject: (e: any) => void }>
    timer: number | null
  }
  const chans = new Map<string, ChanEntry>()
  const slashWaiters = new Map<
    string,
    { resolve: (v: { skills: SlashCatalogItem[]; commands: SlashCatalogItem[] }) => void; timer: number }
  >()
  let slashSeq = 0
  const fileWaiters = new Map<
    string,
    { resolve: (v: any) => void; reject: (e: any) => void; timer: number }
  >()
  let fileSeq = 0

  const emit = (kind: keyof typeof listeners, ...args: any[]) => {
    listeners[kind].forEach((fn) => {
      try {
        fn(...args)
      } catch (e) {
        console.error(e)
      }
    })
  }

  function setState(next: ConnectionState, info?: Record<string, unknown>) {
    state = next
    detail = info || null
    emit('state', state, detail)
  }

  function clearTimers() {
    if (backoffTimer != null) {
      window.clearTimeout(backoffTimer)
      backoffTimer = null
    }
    if (readyTimer != null) {
      window.clearTimeout(readyTimer)
      readyTimer = null
    }
    if (pingTimer != null) {
      window.clearTimeout(pingTimer)
      pingTimer = null
    }
    if (fastProbeTimer != null) {
      window.clearTimeout(fastProbeTimer)
      fastProbeTimer = null
    }
  }

  /**
   * Any inbound frame proves the socket is alive, so a pending resume probe is
   * satisfied and must not tear the connection down.
   */
  function cancelFastProbe() {
    if (fastProbeTimer != null) {
      window.clearTimeout(fastProbeTimer)
      fastProbeTimer = null
    }
  }

  /**
   * Resume-time probe for the iOS "zombie socket" case: the app was suspended,
   * the TCP connection died, but the browser never fired `onclose`, so we still
   * believe we are `open` and would otherwise wait a full ping interval (15s)
   * plus the silence limit (40s) before noticing.
   *
   * - Healthy socket: one extra ping, answered by a pong/frame in a few ms and
   *   the fast timer is cancelled — the user sees nothing.
   * - Dead socket: no inbound frame within `fastTimeoutMs`, so we force a
   *   reconnect immediately instead of waiting for the periodic ping timeout.
   * - Not open (backoff/connecting/closed): skip the probe and reconnect now.
   */
  function probeOrReconnect(fastTimeoutMs?: number) {
    if (state === 'disposed') return
    if (state !== 'open') {
      cancelFastProbe()
      // A reconnect is already scheduled with backoff: leave the timer alone.
      // Resuming the app must not reset the schedule, otherwise every
      // visibilitychange / online / app-resume event re-kicks the sidecar (and
      // through it `qin-code api-bridge`) at the 1s step and a flapping link
      // turns into a spawn storm.
      if (backoffTimer != null) return
      void reconnectNow()
      return
    }
    const my = gen
    cancelFastProbe()
    if (!rawSend({ op: 'ping' })) return
    const defaultMs = transportTimeouts(window.location).fastProbeMs
    const timeout =
      typeof fastTimeoutMs === 'number' && Number.isFinite(fastTimeoutMs) && fastTimeoutMs > 0
        ? fastTimeoutMs
        : defaultMs
    fastProbeTimer = window.setTimeout(() => {
      fastProbeTimer = null
      if (my !== gen || state !== 'open') return
      void reconnectNow()
    }, timeout)
  }

  function dropChans(reason: string) {
    const sList = Array.from(slashWaiters.values())
    slashWaiters.clear()
    sList.forEach((w) => {
      window.clearTimeout(w.timer)
      w.resolve({ skills: [], commands: [] })
    })
    const fList = Array.from(fileWaiters.values())
    fileWaiters.clear()
    fList.forEach((w) => {
      window.clearTimeout(w.timer)
      w.reject(Object.assign(new Error(reason), { code: 'not_connected' }))
    })
    const list = Array.from(chans.entries())
    chans.clear()
    list.forEach(([chan, c]) => {
      if (c.timer != null) window.clearTimeout(c.timer)
      c.waiters.forEach((w) => w.reject(Object.assign(new Error(reason), { code: 'chan_closed' })))
      emit('chanClosed', chan, reason, { local: false })
    })
  }

  function teardownSocket(reason?: string) {
    clearTimers()
    if (ws) {
      const old = ws
      ws = null
      old.onopen = old.onmessage = old.onclose = old.onerror = null
      try {
        old.close()
      } catch {
        // already closed
      }
    }
    dropChans(reason || '连接已断开')
  }

  function rawSend(obj: Record<string, unknown>): boolean {
    if (!ws || ws.readyState !== 1) return false
    ws.send(JSON.stringify(obj))
    return true
  }

  function schedulePing(my: number) {
    if (pingTimer != null) window.clearTimeout(pingTimer)
    pingTimer = window.setTimeout(() => {
      if (my !== gen || state !== 'open') return
      if (Date.now() - lastSeen > SILENCE_LIMIT_MS) {
        try {
          ws?.close()
        } catch {
          // noop
        }
        return
      }
      rawSend({ op: 'ping' })
      schedulePing(my)
    }, PING_EVERY_MS)
  }

  function scheduleReconnect(my: number, reason: string) {
    if (my !== gen || state === 'disposed') return
    const delay = backoffDelay(attempt, random)
    attempt += 1
    setState('backoff', { delay, attempt, error: reason })
    backoffTimer = window.setTimeout(() => {
      if (my === gen) void connect({ refetch: false })
    }, delay)
  }

  function handleMessage(msg: any, my: number) {
    switch (msg.op) {
      case 'ready':
        if (readyTimer != null) {
          window.clearTimeout(readyTimer)
          readyTimer = null
        }
        attempt = 0
        setState('open')
        schedulePing(my)
        emit('connected', { reconnected: everConnected })
        everConnected = true
        break
      case 'opened': {
        const c = chans.get(msg.chan)
        if (!c) return
        if (c.timer != null) {
          window.clearTimeout(c.timer)
          c.timer = null
        }
        c.open = true
        c.hello = msg.hello || null
        const waiters = c.waiters.splice(0)
        waiters.forEach((w) => w.resolve(c.hello))
        break
      }
      case 'closed': {
        const c = chans.get(msg.chan)
        chans.delete(msg.chan)
        const reason = msg.reason || '通道已关闭'
        if (c) {
          if (c.timer != null) window.clearTimeout(c.timer)
          c.waiters.forEach((w) => w.reject(Object.assign(new Error(reason), { code: 'chan_closed' })))
        }
        emit('chanClosed', msg.chan, reason, { local: false })
        break
      }
      case 'frame':
        emit('frame', msg.chan, msg.frame)
        break
      case 'slash':
      case 'slash_items': {
        const w = slashWaiters.get(msg.id)
        if (!w) return
        slashWaiters.delete(msg.id)
        window.clearTimeout(w.timer)
        w.resolve({
          skills: Array.isArray(msg.skills) ? msg.skills : [],
          commands: Array.isArray(msg.commands) ? msg.commands : []
        })
        break
      }
      case 'files_result': {
        const w = fileWaiters.get(msg.id)
        if (!w) return
        fileWaiters.delete(msg.id)
        window.clearTimeout(w.timer)
        if (msg.ok) w.resolve(msg.result)
        else w.reject(Object.assign(new Error(msg.error || '请求失败'), { code: 'files_error' }))
        break
      }
      default:
        break
    }
  }

  function openSocket(my: number) {
    const url = resolveSocketUrl(window.location, endpoint)
    if (!url) return
    setState('connecting', { attempt })
    let sock: WebSocket
    try {
      sock = new WS(url)
    } catch (error: any) {
      scheduleReconnect(my, (error && error.message) || 'WebSocket 创建失败')
      return
    }
    ws = sock
    readyTimer = window.setTimeout(() => {
      if (my === gen && state !== 'open') {
        try {
          sock.close()
        } catch {
          // noop
        }
      }
    }, transportTimeouts(window.location).readyMs)
    sock.onmessage = (event) => {
      if (my !== gen) return
      lastSeen = Date.now()
      cancelFastProbe()
      try {
        const msg = JSON.parse(String(event.data))
        if (msg && typeof msg === 'object') handleMessage(msg, my)
      } catch {
        // ignore malformed frames
      }
    }
    sock.onclose = () => {
      if (my !== gen || ws !== sock) return
      ws = null
      clearTimers()
      scheduleReconnect(my, '连接已断开')
      dropChans('连接已断开')
    }
    sock.onerror = () => {
      // onclose follows
    }
  }

  async function connect(opts: { refetch: boolean }) {
    const my = ++gen
    const fresh = opts.refetch || !endpoint
    setState(fresh ? 'endpoint' : 'connecting')
    teardownSocket('重新连接')
    // A browser served through the host proxy has no loopback endpoint to ask
    // for: the same-origin `/ws` route already carries the authorization.
    if (resolveSocketUrl(window.location, null)) {
      if (my !== gen) return
      openSocket(my)
      return
    }
    try {
      endpoint = await fetchEndpoint(invoke, {
        tries: fresh ? ENDPOINT_TRIES : 1,
        delayMs: ENDPOINT_DELAY_MS,
        isCancelled: () => my !== gen,
        sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms))
      })
    } catch (error: any) {
      if (my !== gen) return
      if (fresh) {
        setState('failed', { error: error.message })
        return
      }
      scheduleReconnect(my, error.message)
      return
    }
    if (my !== gen) return
    openSocket(my)
  }

  function reconnectNow(): Promise<void> {
    attempt = 0
    return connect({ refetch: false })
  }

  function openChan(chan: string): Promise<any> {
    if (state !== 'open') {
      return Promise.reject(Object.assign(new Error('服务未连接'), { code: 'not_connected' }))
    }
    const existing = chans.get(chan)
    if (existing) {
      if (existing.open) return Promise.resolve(existing.hello)
      return new Promise((resolve, reject) => existing.waiters.push({ resolve, reject }))
    }
    const entry: ChanEntry = { open: false, hello: null, waiters: [], timer: null }
    chans.set(chan, entry)
    return new Promise((resolve, reject) => {
      entry.waiters.push({ resolve, reject })
      entry.timer = window.setTimeout(() => {
        if (chans.get(chan) !== entry || entry.open) return
        chans.delete(chan)
        rawSend({ op: 'close', chan })
        entry.waiters.forEach((w) => w.reject(Object.assign(new Error('连接 qin-code 超时'), { code: 'timeout' })))
      }, transportTimeouts(window.location).chanOpenMs)
      if (!rawSend({ op: 'open', chan })) {
        if (entry.timer != null) window.clearTimeout(entry.timer)
        chans.delete(chan)
        reject(Object.assign(new Error('服务未连接'), { code: 'not_connected' }))
      }
    })
  }

  function closeChan(chan: string) {
    const existing = chans.get(chan)
    chans.delete(chan)
    if (existing) {
      if (existing.timer != null) window.clearTimeout(existing.timer)
      existing.waiters.forEach((w) => w.reject(Object.assign(new Error('通道已关闭'), { code: 'chan_closed' })))
    }
    rawSend({ op: 'close', chan })
    emit('chanClosed', chan, '已关闭', { local: true })
  }

  function listSlash(workingDir?: string | null) {
    if (state !== 'open') return Promise.resolve({ skills: [], commands: [] })
    const id = `slash_${++slashSeq}`
    return new Promise<{ skills: SlashCatalogItem[]; commands: SlashCatalogItem[] }>((resolve) => {
      const timer = window.setTimeout(() => {
        slashWaiters.delete(id)
        resolve({ skills: [], commands: [] })
      }, 4000)
      slashWaiters.set(id, { resolve, timer })
      const payload: Record<string, unknown> = { op: 'slash', id }
      if (workingDir) payload.working_dir = workingDir
      if (!rawSend(payload)) {
        slashWaiters.delete(id)
        window.clearTimeout(timer)
        resolve({ skills: [], commands: [] })
      }
    })
  }

  function files(method: string, params: Record<string, unknown>, timeoutMs = 20000): Promise<any> {
    if (state !== 'open') {
      return Promise.reject(Object.assign(new Error('服务未连接'), { code: 'not_connected' }))
    }
    const id = `files_${++fileSeq}`
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        fileWaiters.delete(id)
        reject(Object.assign(new Error('请求超时'), { code: 'timeout' }))
      }, timeoutMs)
      fileWaiters.set(id, { resolve, reject, timer })
      if (!rawSend({ op: 'files', id, method, params })) {
        fileWaiters.delete(id)
        window.clearTimeout(timer)
        reject(Object.assign(new Error('服务未连接'), { code: 'not_connected' }))
      }
    })
  }

  return {
    get state() {
      return state
    },
    get detail() {
      return detail
    },
    on(kind, fn) {
      listeners[kind].add(fn)
      return () => listeners[kind].delete(fn)
    },
    start: () => {
      attempt = 0
      return connect({ refetch: true })
    },
    refetch: () => {
      attempt = 0
      return connect({ refetch: true })
    },
    reconnectNow,
    probeOrReconnect,
    openChan,
    chanOpen: (chan: string) => chans.get(chan)?.open === true,
    closeChan,
    send: (chan, frame) => rawSend({ op: 'send', chan, frame }),
    listSlash,
    files,
    dispose: () => {
      gen += 1
      setState('disposed')
      teardownSocket('视图已关闭')
    }
  }
}
