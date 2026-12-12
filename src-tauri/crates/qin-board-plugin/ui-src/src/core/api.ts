import type { Transport } from './transport'
import type {
  AskAnswerPayload,
  BoardReply,
  ModelsCatalog,
  OrgActionResolvedFrame,
  OrgTopologySnapshotFrame,
  PermissionMode,
  ResolveOrgActionRequest,
  RuntimeInfo,
  SlashCatalogItem,
  TodoItem
} from './types'

export const CONTROL_CHAN = 'control'
const CONTROL = CONTROL_CHAN
const DEFAULT_TIMEOUT_MS = 15000

export interface CreateSessionOptions {
  workingDir?: string | null
  title?: string | null
  role?: string | null
  managedHeadless?: boolean
  isCommander?: boolean
  model?: string | null
  reasoningEffort?: string | null
  permissionMode?: PermissionMode | null
}

export interface SendMessageOptions {
  images?: Array<[string, string]>
  noReply?: boolean
}

export interface ApiClient {
  sessionChan: (sessionId: string) => string
  onEvents: (chan: string, fn: (frame: any) => void) => () => void
  listBoard: (limit?: number) => Promise<BoardReply>
  subscribeOrgTopology: (cursorRev?: number) => Promise<OrgTopologySnapshotFrame>
  resolveOrgAction: (
    callerSessionId: string,
    req: ResolveOrgActionRequest,
    opts?: { workingDir?: string | null }
  ) => Promise<OrgActionResolvedFrame>
  getTodos: (sessionId: string) => Promise<TodoItem[]>
  peek: (sessionId: string, limit?: number) => Promise<any[]>
  listCatalogModels: () => Promise<ModelsCatalog>
  createSession: (opts?: CreateSessionOptions) => Promise<any>
  openSession: (sessionId: string, workingDir?: string | null, opts?: { keepHeadlessOnDetach?: boolean }) => Promise<any>
  closeSession: (sessionId: string) => void
  history: (sessionId: string) => Promise<{ messages: any[]; images: any[] }>
  send: (sessionId: string, content: string, opts?: SendMessageOptions) => Promise<void>
  /**
   * Queue / urgent-interrupt a running turn. `images` (`[mediaType, base64]` pairs) ride along
   * with the queued message so an image attached mid-run is delivered in order instead of being
   * rejected with "wait for the turn to finish".
   */
  softInterrupt: (
    sessionId: string,
    content: string,
    urgent?: boolean,
    images?: Array<[string, string]>
  ) => Promise<void>
  cancelSoftInterrupts: (sessionId: string) => Promise<void>
  rewind: (sessionId: string, messageIndex: number) => Promise<{ messages: any[]; images: any[] }>
  rewindUndo: (sessionId: string) => Promise<{ messages: any[]; images: any[] }>
  cancel: (sessionId: string) => Promise<void>
  respondPermission: (sessionId: string, requestId: string, decision: 'allow_once' | 'allow' | 'allow_always' | 'deny') => Promise<void>
  respondAsk: (sessionId: string, requestId: string, answers: AskAnswerPayload[], cancelled?: boolean) => Promise<void>
  listModels: (sessionId: string) => Promise<{ models: string[]; current: string | null }>
  getRuntimeInfo: (sessionId: string) => Promise<RuntimeInfo>
  setModel: (sessionId: string, model: string) => Promise<void>
  setReasoningEffort: (sessionId: string, effort: string) => Promise<void>
  setPermissionMode: (sessionId: string, mode: PermissionMode) => Promise<void>
  compact: (sessionId: string) => Promise<string>
  renameSession: (sessionId: string, title?: string | null) => Promise<void>
  clear: (sessionId: string) => Promise<void>
  listSlash: (workingDir?: string | null) => Promise<{ skills: SlashCatalogItem[]; commands: SlashCatalogItem[] }>
}

export function isUpgradeError(error: any): boolean {
  return !!error && (error.code === 'unknown_request' || error.code === 'unsupported_version')
}

const SEND_ACCEPT_EVENTS = new Set([
  'message_accepted',
  'text_delta',
  'reasoning_delta',
  'tool_start',
  'tool_exec',
  'turn_done',
  'ok'
])

export function createApi(transport: Transport): ApiClient {
  let seq = 0
  let createSeq = 1
  let orgActionSeq = 1
  const pending = new Map<
    number,
    { chan: string; resolve: (v: any) => void; reject: (e: any) => void; timer: number }
  >()
  const pendingSends = new Map<
    string,
    Array<{ id: number; resolve: () => void; reject: (e: any) => void; timer: number }>
  >()
  const attachMeta = new Map<string, { workingDir: string | null; keepHeadlessOnDetach: boolean }>()
  /** In-flight `attach_session` per session id, so concurrent attaches collapse. */
  const attaching = new Map<string, Promise<any>>()
  const eventSubs = new Map<string, Set<(frame: any) => void>>()

  const sessionChan = (sessionId: string) => `s:${sessionId}`

  function settlePendingSend(chan: string, outcome: { ok: true } | { ok: false; error: any }, matchId?: number) {
    const queue = pendingSends.get(chan)
    if (!queue || !queue.length) return false
    const idx = matchId != null ? queue.findIndex((item) => item.id === matchId) : 0
    if (idx === -1) return false
    const [entry] = queue.splice(idx, 1)
    if (!queue.length) pendingSends.delete(chan)
    window.clearTimeout(entry.timer)
    if (outcome.ok) entry.resolve()
    else entry.reject(outcome.error)
    return true
  }

  transport.on('frame', (chan: string, frame: any) => {
    if (!frame || typeof frame !== 'object') return
    if (typeof frame.reply_to === 'number' && pending.has(frame.reply_to)) {
      const p = pending.get(frame.reply_to)!
      pending.delete(frame.reply_to)
      window.clearTimeout(p.timer)
      if (frame.ev === 'error') {
        p.reject(Object.assign(new Error(frame.message || frame.code || '请求失败'), { code: frame.code || 'error' }))
      } else {
        p.resolve(frame)
      }
      return
    }
    if (typeof frame.reply_to === 'number' && pendingSends.has(chan)) {
      const matched =
        frame.ev === 'error'
          ? settlePendingSend(
              chan,
              {
                ok: false,
                error: Object.assign(new Error(frame.message || frame.code || '发送失败'), {
                  code: frame.code || 'error'
                })
              },
              frame.reply_to
            )
          : settlePendingSend(chan, { ok: true }, frame.reply_to)
      if (matched) return
    }
    // `qin-code api-bridge` acknowledges `send_message` via an unsolicited
    // `message_accepted` event (and failures via an unsolicited `error` event)
    // without `reply_to`. Settle the oldest in-flight send on this channel
    // while still forwarding the event to subscribers so chat UI updates too.
    if (pendingSends.has(chan)) {
      if (frame.ev === 'error') {
        settlePendingSend(chan, {
          ok: false,
          error: Object.assign(new Error(frame.message || frame.code || '发送失败'), { code: frame.code || 'error' })
        })
      } else if (typeof frame.ev === 'string' && SEND_ACCEPT_EVENTS.has(frame.ev)) {
        settlePendingSend(chan, { ok: true })
      }
    }
    const subs = eventSubs.get(chan)
    if (subs) {
      subs.forEach((fn) => {
        try {
          fn(frame)
        } catch (e) {
          console.error(e)
        }
      })
    }
  })

  transport.on('chanClosed', (chan: string, reason: string) => {
    for (const [id, p] of Array.from(pending.entries())) {
      if (p.chan !== chan) continue
      pending.delete(id)
      window.clearTimeout(p.timer)
      p.reject(Object.assign(new Error(reason || '通道已关闭'), { code: 'chan_closed' }))
    }
    const queue = pendingSends.get(chan)
    if (queue) {
      pendingSends.delete(chan)
      for (const entry of queue) {
        window.clearTimeout(entry.timer)
        entry.reject(Object.assign(new Error(reason || '通道已关闭'), { code: 'chan_closed' }))
      }
    }
  })

  function request(chan: string, body: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<any> {
    const id = ++seq
    const frame = { v: 1, id, ...body }
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(id)
        reject(Object.assign(new Error('请求超时'), { code: 'timeout' }))
      }, timeoutMs)
      pending.set(id, { chan, resolve, reject, timer })
      if (!transport.send(chan, frame)) {
        pending.delete(id)
        window.clearTimeout(timer)
        reject(Object.assign(new Error('服务未连接'), { code: 'not_connected' }))
      }
    })
  }

  async function ensureSessionAttached(sessionId: string): Promise<string> {
    const chan = sessionChan(sessionId)
    const meta = attachMeta.get(sessionId)
    await transport.openChan(chan)
    const body: Record<string, unknown> = { req: 'attach_session', session_id: sessionId }
    if (meta?.workingDir) body.working_dir = meta.workingDir
    if (meta?.keepHeadlessOnDetach) body.keep_headless_on_detach = true
    await request(chan, body, 30000)
    return chan
  }

  async function sendWithRetry(
    sessionId: string,
    buildFrame: (id: number) => Record<string, unknown>,
    waiter: (chan: string, id: number, frame: Record<string, unknown>) => Promise<any>
  ): Promise<any> {
    const chan = sessionChan(sessionId)
    const id = ++seq
    const frame = buildFrame(id)
    try {
      return await waiter(chan, id, frame)
    } catch (error: any) {
      if (error?.code !== 'not_connected' && error?.code !== 'chan_closed') {
        throw error
      }
      await ensureSessionAttached(sessionId)
      const retryId = ++seq
      return await waiter(chan, retryId, buildFrame(retryId))
    }
  }

  function sendFireAndAwaitAccepted(chan: string, id: number, frame: Record<string, unknown>, timeoutMs = 30000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        settlePendingSend(
          chan,
          { ok: false, error: Object.assign(new Error('消息发送超时'), { code: 'timeout' }) },
          id
        )
      }, timeoutMs)
      const queue = pendingSends.get(chan) || []
      queue.push({ id, resolve, reject, timer })
      pendingSends.set(chan, queue)
      if (!transport.send(chan, frame)) {
        settlePendingSend(
          chan,
          { ok: false, error: Object.assign(new Error('服务未连接'), { code: 'not_connected' }) },
          id
        )
      }
    })
  }

  async function control(): Promise<string> {
    await transport.openChan(CONTROL)
    return CONTROL
  }

  async function rewindAndReload(sessionId: string, body: Record<string, unknown>): Promise<{ messages: any[]; images: any[] }> {
    const chan = sessionChan(sessionId)
    const cmdId = ++seq
    const cmdFrame = { v: 1, id: cmdId, ...body }
    let cmdError: any = null
    // Note: current qin-code api-bridge translates daemon's `rewind`/`rewind_undo`
    // History reply against `SimpleKind::Ok` (Ack), so it only forwards an Error
    // frame on failure and swallows the History reply on success. Pipelining
    // `get_history` immediately on the same FIFO socket lets us detect any Error
    // first and receive the updated transcript without waiting for a timeout.
    const cmdPromise = new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(cmdId)
        resolve()
      }, 15000)
      pending.set(cmdId, {
        chan,
        resolve: () => resolve(),
        reject: (err) => {
          cmdError = err
          reject(err)
        },
        timer
      })
      if (!transport.send(chan, cmdFrame)) {
        pending.delete(cmdId)
        window.clearTimeout(timer)
        cmdError = Object.assign(new Error('服务未连接'), { code: 'not_connected' })
        reject(cmdError)
      }
    })
    cmdPromise.catch(() => {})
    const histReply = await request(chan, { req: 'get_history', session_id: sessionId }, 20000)
    // Cancel pending cmd waiter once the FIFO follow-up history has arrived.
    const leftover = pending.get(cmdId)
    if (leftover) {
      pending.delete(cmdId)
      window.clearTimeout(leftover.timer)
      leftover.resolve(null)
    }
    if (cmdError) throw cmdError
    return {
      messages: Array.isArray(histReply.messages) ? histReply.messages : [],
      images: Array.isArray(histReply.images) ? histReply.images : []
    }
  }

  return {
    sessionChan,
    onEvents(chan, fn) {
      if (!eventSubs.has(chan)) eventSubs.set(chan, new Set())
      eventSubs.get(chan)!.add(fn)
      return () => {
        const set = eventSubs.get(chan)
        if (!set) return
        set.delete(fn)
        if (!set.size) eventSubs.delete(chan)
      }
    },
    async listBoard(limit) {
      const chan = await control()
      const reply = await request(chan, limit ? { req: 'list_board', limit } : { req: 'list_board' })
      if (reply.ev !== 'board') throw Object.assign(new Error(`意外回复：${reply.ev}`), { code: 'internal' })
      return {
        generated_at_ms: reply.generated_at_ms,
        sessions: Array.isArray(reply.sessions) ? reply.sessions : []
      }
    },
    async subscribeOrgTopology(cursorRev) {
      const chan = await control()
      const body: Record<string, unknown> = { req: 'subscribe_org_topology' }
      if (typeof cursorRev === 'number' && Number.isFinite(cursorRev) && cursorRev >= 0) {
        body.cursor_rev = Math.floor(cursorRev)
      }
      const reply = await request(chan, body, 15000)
      if (reply.ev !== 'org_topology_snapshot') {
        throw Object.assign(new Error(`意外回复：${reply.ev}`), { code: 'internal' })
      }
      return {
        ev: 'org_topology_snapshot',
        rev: typeof reply.rev === 'number' && Number.isFinite(reply.rev) ? reply.rev : 0,
        generated_at_ms:
          typeof reply.generated_at_ms === 'number' && Number.isFinite(reply.generated_at_ms)
            ? reply.generated_at_ms
            : Date.now(),
        nodes: Array.isArray(reply.nodes) ? reply.nodes : [],
        edges: Array.isArray(reply.edges) ? reply.edges : [],
        action_queue: Array.isArray(reply.action_queue) ? reply.action_queue : []
      }
    },
    async resolveOrgAction(callerSessionId, req, opts) {
      const sid = callerSessionId.trim()
      if (!sid) {
        throw Object.assign(new Error('缺少已附着的调度会话，无法执行组织控制动作'), {
          code: 'invalid_request'
        })
      }
      const sharedChan = sessionChan(sid)
      const inFlightAttach = attaching.get(sid)
      if (inFlightAttach) {
        await inFlightAttach.catch(() => {})
      }
      const reuseShared = transport.chanOpen(sharedChan) && !attaching.has(sid)
      const chan = reuseShared ? sharedChan : `org-action:${orgActionSeq++}`
      const body: Record<string, unknown> = {
        req: 'resolve_org_action',
        action_id: req.action_id,
        kind: req.kind,
        session_id: req.session_id,
        decision: req.decision
      }
      if (req.scope) body.scope = req.scope
      if (typeof req.tool_steps === 'number' && Number.isFinite(req.tool_steps) && req.tool_steps > 0) {
        body.tool_steps = Math.floor(req.tool_steps)
      }
      if (typeof req.stall_minutes === 'number' && Number.isFinite(req.stall_minutes) && req.stall_minutes > 0) {
        body.stall_minutes = Math.floor(req.stall_minutes)
      }
      if (req.reason && req.reason.trim()) body.reason = req.reason.trim()
      if (req.message && req.message.trim()) body.message = req.message.trim()
      try {
        if (!reuseShared) {
          await transport.openChan(chan)
          const attachBody: Record<string, unknown> = {
            req: 'attach_session',
            session_id: sid,
            keep_headless_on_detach: true
          }
          if (opts?.workingDir) attachBody.working_dir = opts.workingDir
          await request(chan, attachBody, 30000)
        }
        const reply = await request(chan, body, 15000)
        if (reply.ev !== 'org_action_resolved') {
          throw Object.assign(new Error(`意外回复：${reply.ev}`), { code: 'internal' })
        }
        return {
          ev: 'org_action_resolved',
          action_id: typeof reply.action_id === 'string' ? reply.action_id : req.action_id,
          ok: Boolean(reply.ok),
          detail: typeof reply.detail === 'string' ? reply.detail : undefined
        }
      } finally {
        if (!reuseShared) {
          transport.closeChan(chan)
        }
      }
    },
    async getTodos(sessionId) {
      const chan = await control()
      const reply = await request(chan, { req: 'get_session_todos', session_id: sessionId })
      return Array.isArray(reply.items) ? reply.items : []
    },
    async peek(sessionId, limit = 60) {
      const chan = await control()
      const reply = await request(chan, { req: 'peek_session', session_id: sessionId, limit })
      return Array.isArray(reply.messages) ? reply.messages : []
    },
    async listCatalogModels() {
      const chan = await control()
      let models: string[] = []
      let current: string | null = null
      let routes: ModelsCatalog['routes'] = []
      try {
        const r = await request(chan, { req: 'get_runtime_info', session_id: '' }, 8000)
        if (r && r.ev === 'runtime_info') {
          current = typeof r.model === 'string' ? r.model : null
          routes = Array.isArray(r.routes) ? r.routes : []
          models = routes.filter((rt: any) => rt && typeof rt.model === 'string').map((rt: any) => rt.model)
        }
      } catch {
        // fallback to stateless list_models
      }
      if (!models.length) {
        try {
          const r = await request(chan, { req: 'list_models', session_id: '' }, 8000)
          if (r && r.ev === 'models') {
            models = Array.isArray(r.models) ? r.models : []
            if (!current && typeof r.current === 'string') current = r.current
          }
        } catch {
          // daemon version requires attached session; caller merges with session catalog
        }
      }
      return { models: Array.from(new Set(models)), current, routes }
    },
    async createSession(copts) {
      const o = copts || {}
      const chan = `create:${createSeq++}`
      await transport.openChan(chan)
      try {
        const body: Record<string, unknown> = { req: 'create_session' }
        if (o.workingDir) body.working_dir = o.workingDir
        if (o.title) body.title = o.title
        if (o.role) body.role = o.role
        if (o.managedHeadless === true) body.managed_headless = true
        if (o.isCommander === true) body.is_commander = true
        if (o.model) body.model = o.model
        if (o.reasoningEffort && o.reasoningEffort !== 'default') body.reasoning_effort = o.reasoningEffort
        if (o.permissionMode) body.permission_mode = o.permissionMode
        const reply = await request(chan, body, 30000)
        return reply.session || null
      } finally {
        transport.closeChan(chan)
      }
    },
    async openSession(sessionId, workingDir, oopts) {
      attachMeta.set(sessionId, {
        workingDir: workingDir || null,
        keepHeadlessOnDetach: !!(oopts && oopts.keepHeadlessOnDetach === true)
      })
      const chan = sessionChan(sessionId)
      // A reconnect replays `chanClosed` for every open channel *and* the
      // `connected` handler re-attaches the active session, so two paths used to
      // race the same `attach_session`. Collapse them: whoever gets there first
      // attaches, everyone else awaits the same result — no second attach.
      const inFlight = attaching.get(sessionId)
      if (inFlight) return inFlight
      // Already attached on this socket: a resume only needs a cheap probe, not
      // another `attach_session` (which the daemon bills as a fresh client).
      if (transport.chanOpen(chan)) {
        return request(chan, { req: 'get_runtime_info', session_id: sessionId }, 15000).then(
          (reply) => reply.session || null
        )
      }
      const attempt = (async () => {
        await transport.openChan(chan)
        const body: Record<string, unknown> = { req: 'attach_session', session_id: sessionId }
        if (workingDir) body.working_dir = workingDir
        if (oopts && oopts.keepHeadlessOnDetach === true) body.keep_headless_on_detach = true
        const reply = await request(chan, body, 30000)
        return reply.session || null
      })()
      attaching.set(sessionId, attempt)
      try {
        return await attempt
      } finally {
        if (attaching.get(sessionId) === attempt) attaching.delete(sessionId)
      }
    },
    closeSession(sessionId) {
      attachMeta.delete(sessionId)
      attaching.delete(sessionId)
      transport.closeChan(sessionChan(sessionId))
    },
    async history(sessionId) {
      const reply = await request(sessionChan(sessionId), { req: 'get_history', session_id: sessionId }, 30000)
      return {
        messages: Array.isArray(reply.messages) ? reply.messages : [],
        images: Array.isArray(reply.images) ? reply.images : []
      }
    },
    async send(sessionId, content, opts) {
      const images = opts?.images?.length ? opts.images : undefined
      if (opts?.noReply) {
        await sendWithRetry(
          sessionId,
          (id) => ({
            v: 1,
            id,
            req: 'send_message',
            session_id: sessionId,
            content,
            no_reply: true,
            ...(images ? { images } : {})
          }),
          (chan, id, frame) =>
            new Promise((resolve, reject) => {
              const timer = window.setTimeout(() => {
                pending.delete(id)
                reject(Object.assign(new Error('请求超时'), { code: 'timeout' }))
              }, 30000)
              pending.set(id, { chan, resolve, reject, timer })
              if (!transport.send(chan, frame)) {
                pending.delete(id)
                window.clearTimeout(timer)
                reject(Object.assign(new Error('服务未连接'), { code: 'not_connected' }))
              }
            })
        )
        return
      }
      await sendWithRetry(
        sessionId,
        (id) => ({
          v: 1,
          id,
          req: 'send_message',
          session_id: sessionId,
          content,
          ...(images ? { images } : {})
        }),
        (chan, id, frame) => sendFireAndAwaitAccepted(chan, id, frame, 30000)
      )
    },
    async softInterrupt(sessionId, content, urgent = false, images?: Array<[string, string]>) {
      await sendWithRetry(
        sessionId,
        (id) => ({
          v: 1,
          id,
          req: 'soft_interrupt',
          session_id: sessionId,
          content,
          urgent,
          ...(images && images.length ? { images } : {})
        }),
        (chan, id, frame) =>
          new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
              pending.delete(id)
              reject(Object.assign(new Error('插队发送超时'), { code: 'timeout' }))
            }, 30000)
            pending.set(id, { chan, resolve, reject, timer })
            if (!transport.send(chan, frame)) {
              pending.delete(id)
              window.clearTimeout(timer)
              reject(Object.assign(new Error('服务未连接'), { code: 'not_connected' }))
            }
          })
      )
    },
    async cancelSoftInterrupts(sessionId) {
      await request(sessionChan(sessionId), { req: 'cancel_soft_interrupts', session_id: sessionId }, 10000)
    },
    async rewind(sessionId, messageIndex) {
      return await rewindAndReload(sessionId, {
        req: 'rewind',
        session_id: sessionId,
        message_index: messageIndex
      })
    },
    async rewindUndo(sessionId) {
      return await rewindAndReload(sessionId, {
        req: 'rewind_undo',
        session_id: sessionId
      })
    },
    async cancel(sessionId) {
      await request(sessionChan(sessionId), { req: 'cancel', session_id: sessionId }, 10000)
    },
    async respondPermission(sessionId, requestId, decision) {
      const wireDecision = decision === 'allow_once' ? 'allow' : decision
      await request(
        sessionChan(sessionId),
        { req: 'permission_response', session_id: sessionId, request_id: requestId, decision: wireDecision },
        15000
      )
    },
    async respondAsk(sessionId, requestId, answers, cancelled = false) {
      await sendWithRetry(
        sessionId,
        (id) => ({
          v: 1,
          id,
          req: 'ask_response',
          session_id: sessionId,
          request_id: requestId,
          answers,
          cancelled
        }),
        (chan, id, frame) =>
          new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
              pending.delete(id)
              reject(Object.assign(new Error('提交回答超时'), { code: 'timeout' }))
            }, 15000)
            pending.set(id, { chan, resolve, reject, timer })
            if (!transport.send(chan, frame)) {
              pending.delete(id)
              window.clearTimeout(timer)
              reject(Object.assign(new Error('服务未连接'), { code: 'not_connected' }))
            }
          })
      )
    },
    async listModels(sessionId) {
      const reply = await request(sessionChan(sessionId), { req: 'list_models', session_id: sessionId }, 15000)
      return {
        models: Array.isArray(reply.models) ? reply.models : [],
        current: typeof reply.current === 'string' ? reply.current : null
      }
    },
    async getRuntimeInfo(sessionId) {
      const reply = await request(sessionChan(sessionId), { req: 'get_runtime_info', session_id: sessionId }, 15000)
      return {
        session_id: reply.session_id,
        provider: reply.provider ?? null,
        model: reply.model ?? null,
        reasoning_effort: reply.reasoning_effort ?? null,
        permission_mode: reply.permission_mode ?? null,
        routes: Array.isArray(reply.routes) ? reply.routes : []
      }
    },
    async setModel(sessionId, model) {
      await request(sessionChan(sessionId), { req: 'set_model', session_id: sessionId, model }, 15000)
    },
    async setReasoningEffort(sessionId, effort) {
      await request(sessionChan(sessionId), { req: 'set_reasoning_effort', session_id: sessionId, effort }, 15000)
    },
    async setPermissionMode(sessionId, mode) {
      await request(sessionChan(sessionId), { req: 'set_permission_mode', session_id: sessionId, mode }, 15000)
    },
    async compact(sessionId) {
      const reply = await request(sessionChan(sessionId), { req: 'compact', session_id: sessionId }, 20000)
      return reply.message || '已触发压缩'
    },
    async renameSession(sessionId, title) {
      const body: Record<string, unknown> = { req: 'rename_session', session_id: sessionId }
      if (title != null && title.trim()) body.title = title.trim()
      await request(sessionChan(sessionId), body, 10000)
    },
    async clear(sessionId) {
      await request(sessionChan(sessionId), { req: 'clear', session_id: sessionId }, 15000)
    },
    listSlash(workingDir) {
      return transport.listSlash(workingDir)
    }
  }
}
