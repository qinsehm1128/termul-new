import type { Transport } from './transport'
import type { BoardReply, ModelsCatalog, PermissionMode, RuntimeInfo, SlashCatalogItem, TodoItem } from './types'

const CONTROL = 'control'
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

export interface ApiClient {
  sessionChan: (sessionId: string) => string
  onEvents: (chan: string, fn: (frame: any) => void) => () => void
  listBoard: (limit?: number) => Promise<BoardReply>
  getTodos: (sessionId: string) => Promise<TodoItem[]>
  peek: (sessionId: string, limit?: number) => Promise<any[]>
  listCatalogModels: () => Promise<ModelsCatalog>
  createSession: (opts?: CreateSessionOptions) => Promise<any>
  openSession: (sessionId: string, workingDir?: string | null, opts?: { keepHeadlessOnDetach?: boolean }) => Promise<any>
  closeSession: (sessionId: string) => void
  history: (sessionId: string) => Promise<{ messages: any[]; images: any[] }>
  send: (sessionId: string, content: string) => Promise<void>
  softInterrupt: (sessionId: string, content: string, urgent?: boolean) => Promise<void>
  cancel: (sessionId: string) => Promise<void>
  respondPermission: (sessionId: string, requestId: string, decision: 'allow_once' | 'allow_always' | 'deny') => Promise<void>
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

export function createApi(transport: Transport): ApiClient {
  let seq = 0
  let createSeq = 1
  const pending = new Map<
    string,
    { chan: string; resolve: (v: any) => void; reject: (e: any) => void; timer: number }
  >()
  const eventSubs = new Map<string, Set<(frame: any) => void>>()

  const sessionChan = (sessionId: string) => `s:${sessionId}`

  transport.on('frame', (chan: string, frame: any) => {
    if (!frame || typeof frame !== 'object') return
    if (typeof frame.reply_to === 'string' && pending.has(frame.reply_to)) {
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
  })

  function request(chan: string, body: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<any> {
    const id = `r${++seq}`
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

  async function control(): Promise<string> {
    await transport.openChan(CONTROL)
    return CONTROL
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
      const chan = sessionChan(sessionId)
      await transport.openChan(chan)
      const body: Record<string, unknown> = { req: 'attach_session', session_id: sessionId }
      if (workingDir) body.working_dir = workingDir
      if (oopts && oopts.keepHeadlessOnDetach === true) body.keep_headless_on_detach = true
      const reply = await request(chan, body, 30000)
      return reply.session || null
    },
    closeSession(sessionId) {
      transport.closeChan(sessionChan(sessionId))
    },
    async history(sessionId) {
      const reply = await request(sessionChan(sessionId), { req: 'get_history', session_id: sessionId }, 30000)
      return {
        messages: Array.isArray(reply.messages) ? reply.messages : [],
        images: Array.isArray(reply.images) ? reply.images : []
      }
    },
    async send(sessionId, content) {
      await request(sessionChan(sessionId), { req: 'send_message', session_id: sessionId, content }, 30000)
    },
    async softInterrupt(sessionId, content, urgent = false) {
      await request(sessionChan(sessionId), { req: 'soft_interrupt', session_id: sessionId, content, urgent }, 30000)
    },
    async cancel(sessionId) {
      await request(sessionChan(sessionId), { req: 'cancel', session_id: sessionId }, 10000)
    },
    async respondPermission(sessionId, requestId, decision) {
      await request(
        sessionChan(sessionId),
        { req: 'permission_response', session_id: sessionId, request_id: requestId, decision },
        15000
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
