import { extractMessageBlocks } from './slash'
import type {
  BackgroundTaskItem,
  ChatItem,
  ModelRouteInfo,
  PermissionMode,
  PermissionRequestItem,
  UsageTotals
} from './types'

const BUSY_STATUS = /generat|stream|tool|think|running|busy|working|processing/i
const IDLE_STATUS = /^(idle|ready|done|completed|stopped|failed|error|closed|attached)$/i
const TIMING_HEADER = /^\[tool timing:[^\]]*?\bduration=([^\s\]]+)\]\s*/
const PARTIAL_KEYS = ['intent', 'command', 'file_path', 'path', 'pattern', 'query', 'url', 'name', 'description', 'prompt']

export function splitToolTiming(raw: string): { duration: string | null; body: string } {
  if (typeof raw !== 'string' || !raw) return { duration: null, body: '' }
  const m = TIMING_HEADER.exec(raw)
  if (!m) return { duration: null, body: raw }
  return { duration: m[1] || null, body: raw.slice(m[0].length) }
}

export function translatePhase(phase?: string | null): string | null {
  if (typeof phase !== 'string' || !phase.trim()) return null
  const p = phase.trim().toLowerCase()
  if (p === 'streaming') return null
  if (p === 'connecting') return '连接模型…'
  if (p === 'sending request') return '发送请求…'
  if (p === 'waiting for response' || p === 'waiting') return '等待响应…'
  if (p.startsWith('retrying')) return `重试中 ${phase.trim().replace(/^retrying\s*/i, '')}`
  return phase.trim()
}

export function prettyMaybeJson(text?: string | null): string {
  if (typeof text !== 'string') return ''
  const t = text.trim()
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2)
    } catch {
      return text
    }
  }
  return text
}

export function parseBatchSubCalls(input: string): Array<Record<string, any>> {
  if (typeof input !== 'string' || !input) return []
  try {
    const obj = JSON.parse(input)
    if (obj && Array.isArray(obj.tool_calls)) return obj.tool_calls.filter((c: any) => c && typeof c === 'object')
  } catch {
    // partial JSON during stream
  }
  return []
}

function compactArg(val: string, key: string): string {
  const line = String(val).trim().split('\n')[0].trim()
  if ((key === 'file_path' || key === 'path') && line.length > 54 && line.startsWith('/')) {
    const parts = line.split('/').filter(Boolean)
    if (parts.length >= 3) return `…/${parts.slice(-2).join('/')}`
  }
  return line
}

export function toolSummary(input: string): string {
  if (typeof input !== 'string' || !input) return ''
  let obj: any = null
  try {
    obj = JSON.parse(input)
  } catch {
    obj = null
  }
  if (obj && typeof obj === 'object') {
    if (Array.isArray(obj.tool_calls) && obj.tool_calls.length) {
      const names = obj.tool_calls.map((c: any) => c && c.tool).filter(Boolean)
      const uniq = Array.from(new Set(names)).slice(0, 3).join(', ')
      const prefix = typeof obj.intent === 'string' && obj.intent.trim() ? `${obj.intent.trim()} · ` : ''
      return `${prefix}并行 ${obj.tool_calls.length} 项${uniq ? ` (${uniq})` : ''}`
    }
    for (const key of PARTIAL_KEYS) {
      if (typeof obj[key] === 'string' && obj[key].trim()) return compactArg(obj[key], key)
    }
    if (Array.isArray(obj.todos)) return `更新 ${obj.todos.length} 项任务`
    if (Array.isArray(obj.tasks)) return `派发 ${obj.tasks.length} 个子任务`
    return ''
  }
  for (const key of PARTIAL_KEYS) {
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"?`)
    const m = re.exec(input)
    if (m && m[1]) {
      const unescaped = m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
      if (unescaped) return compactArg(unescaped, key)
    }
  }
  return ''
}

export interface ChatState {
  items: ChatItem[]
  busy: boolean
  permissions: PermissionRequestItem[]
  status: string | null
  statusDetail: string | null
  phase: string | null
  bgTask: BackgroundTaskItem | null
  provider: string | null
  model: string | null
  effort: string | null
  permissionMode: PermissionMode | null
  routes: ModelRouteInfo[]
  usage: UsageTotals | null
  title: string | null
  rev: number
}

export interface ChatModel {
  readonly state: ChatState
  snapshot: () => ChatState
  apply: (ev: any) => boolean
  loadHistory: (messages: any[], opts?: { keepLive?: boolean }) => void
  clearItems: () => void
  addUser: (text: string, opts?: { soft?: boolean }) => void
  notice: (text: string, tone?: 'info' | 'muted' | 'error') => void
  resolvePermission: (requestId: string) => void
  endTurn: () => void
}

export function createChatModel(): ChatModel {
  let seq = 0
  const s: ChatState = {
    items: [],
    busy: false,
    permissions: [],
    status: null,
    statusDetail: null,
    phase: null,
    bgTask: null,
    provider: null,
    model: null,
    effort: null,
    permissionMode: null,
    routes: [],
    usage: null,
    title: null,
    rev: 0
  }

  let curText: Extract<ChatItem, { kind: 'assistant' }> | null = null
  let curReason: Extract<ChatItem, { kind: 'reasoning' }> | null = null
  let lastLiveTool: Extract<ChatItem, { kind: 'tool' }> | null = null
  let pendingInputDelta = ''
  let tools = new Map<string, Extract<ChatItem, { kind: 'tool' }>>()
  let liveTail: ChatItem[] = []
  const snapshotCache = new Map<number, { rev: number; clone: ChatItem }>()

  const touch = <T extends ChatItem>(item: T): T => {
    item.rev = (item.rev || 0) + 1
    s.rev += 1
    return item
  }

  function add<T extends Omit<ChatItem, 'id' | 'rev'>>(draft: T, live: boolean): ChatItem {
    const item = { ...draft, id: ++seq, rev: 1 } as ChatItem
    s.items.push(item)
    if (live) liveTail.push(item)
    s.rev += 1
    return item
  }

  function endText() {
    if (curText) {
      curText.streaming = false
      touch(curText)
      curText = null
    }
  }

  function endReason(secs?: number) {
    if (!curReason) return
    curReason.done = true
    if (secs != null && Number.isFinite(secs)) curReason.secs = secs
    touch(curReason)
    curReason = null
  }

  function endTurn() {
    endText()
    endReason()
    tools.forEach((t) => {
      if (t.status === 'pending' || t.status === 'running') {
        t.status = 'stopped'
        touch(t)
      }
    })
    s.items.forEach((it) => {
      if (it.kind === 'user' && it.pending) {
        it.pending = false
        touch(it)
      }
    })
    s.busy = false
    s.phase = null
    s.statusDetail = null
    s.bgTask = null
    lastLiveTool = null
    pendingInputDelta = ''
    liveTail = []
    s.rev += 1
  }

  function rollbackLiveAttempt() {
    if (liveTail.length) {
      const drop = new Set(liveTail.filter((it) => it.kind !== 'user'))
      s.items = s.items.filter((it) => !drop.has(it))
      liveTail = liveTail.filter((it) => !drop.has(it))
      tools.forEach((val, key) => {
        if (drop.has(val)) tools.delete(key)
      })
    }
    curText = null
    curReason = null
    lastLiveTool = null
    pendingInputDelta = ''
    s.rev += 1
  }

  function toolItem(callId: string | null | undefined, name: string | null | undefined, live: boolean) {
    const key = typeof callId === 'string' && callId ? callId : null
    let t = key ? tools.get(key) || null : null
    if (!t) {
      t = add(
        {
          kind: 'tool',
          callId: key,
          name: name || '工具',
          input: '',
          output: null,
          error: null,
          duration: null,
          status: 'pending',
          open: false
        },
        live
      ) as Extract<ChatItem, { kind: 'tool' }>
      if (key) tools.set(key, t)
    } else if (name && (t.name === '工具' || t.name !== name)) {
      t.name = name
      touch(t)
    }
    return t
  }

  function loadHistory(messages: any[], opts?: { keepLive?: boolean }) {
    const keep = opts?.keepLive && s.busy ? liveTail.slice() : []
    const list = Array.isArray(messages) ? messages : []
    const toolMsgIds = new Set<string>()
    let lastToolIdx = -1
    list.forEach((m, idx) => {
      if (m && m.role === 'tool') {
        lastToolIdx = idx
        if (m.tool_data?.id) toolMsgIds.add(String(m.tool_data.id))
      }
    })

    s.items = []
    tools = new Map()
    curText = null
    curReason = null
    lastLiveTool = null

    list.forEach((m, idx) => {
      if (!m || typeof m !== 'object') return
      const text = typeof m.content === 'string' ? m.content : ''
      if (m.role === 'tool') {
        const data = m.tool_data || {}
        const parsed = splitToolTiming(text)
        const t = toolItem(data.id ? String(data.id) : null, data.name || 'tool', false)
        if (typeof data.input === 'string' && data.input) t.input = data.input
        t.output = parsed.body
        if (parsed.duration) t.duration = parsed.duration
        t.status = 'done'
        return
      }
      const blocks = extractMessageBlocks(m.role, text)
      blocks.forEach((blk) => add(blk, false))
      if (m.role === 'assistant') {
        const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
        calls.forEach((raw: unknown) => {
          const ref = String(raw == null ? '' : raw).trim()
          if (!ref) return
          if (toolMsgIds.has(ref)) {
            const t = toolItem(ref, null, false)
            t.status = 'done'
          } else if (idx > lastToolIdx && !keep.some((it) => it.kind === 'tool')) {
            const t = toolItem(null, ref, false)
            t.status = s.busy ? 'running' : 'done'
          }
        })
      }
    })

    liveTail = []
    keep.forEach((item) => {
      if (item.kind === 'tool' && item.callId && tools.has(item.callId)) return
      s.items.push(item)
      liveTail.push(item)
      if (item.kind === 'tool' && item.callId) tools.set(item.callId, item)
      if (item.kind === 'tool' && (item.status === 'pending' || item.status === 'running')) lastLiveTool = item
      if (item.kind === 'assistant' && item.streaming) curText = item
      if (item.kind === 'reasoning' && !item.done) curReason = item
    })
    s.rev += 1
  }

  function clearItems() {
    endTurn()
    s.items = []
    tools = new Map()
    liveTail = []
    s.rev += 1
  }

  function addUser(text: string, opts?: { soft?: boolean }) {
    const soft = !!opts?.soft
    if (!soft) {
      endText()
      endReason()
      lastLiveTool = null
      pendingInputDelta = ''
    }
    s.busy = true
    add({ kind: 'user', text, pending: true, soft }, true)
  }

  function notice(text: string, tone: 'info' | 'muted' | 'error' = 'info') {
    endText()
    const blocks = extractMessageBlocks('system', String(text ?? ''))
    if (blocks.length === 1 && blocks[0].kind === 'data') {
      add(blocks[0], true)
      return
    }
    add({ kind: 'notice', text: String(text ?? ''), tone }, true)
  }

  function apply(ev: any): boolean {
    if (!ev || typeof ev.ev !== 'string') return false
    switch (ev.ev) {
      case 'text_delta': {
        if (typeof ev.text !== 'string' || !ev.text) return false
        endReason()
        s.phase = null
        if (!curText) curText = add({ kind: 'assistant', text: '', streaming: true }, true) as any
        curText!.text += ev.text
        s.busy = true
        touch(curText!)
        return true
      }
      case 'text_replace': {
        if (typeof ev.text !== 'string') return false
        if (!curText) curText = add({ kind: 'assistant', text: '', streaming: true }, true) as any
        curText!.text = ev.text
        touch(curText!)
        return true
      }
      case 'reasoning_delta': {
        if (typeof ev.text !== 'string' || !ev.text) return false
        s.phase = null
        if (!curReason) {
          endText()
          curReason = add({ kind: 'reasoning', text: '', done: false, secs: null, open: false }, true) as any
        }
        curReason!.text += ev.text
        s.busy = true
        touch(curReason!)
        return true
      }
      case 'reasoning_done':
        endReason(Number(ev.duration_secs))
        return true
      case 'tool_start': {
        endText()
        endReason()
        s.phase = null
        const t = toolItem(ev.call_id, ev.name, true)
        if (pendingInputDelta && !t.input) {
          t.input = pendingInputDelta
          pendingInputDelta = ''
        }
        t.status = 'pending'
        lastLiveTool = t
        s.busy = true
        touch(t)
        return true
      }
      case 'tool_input_delta': {
        const delta = typeof ev.delta === 'string' ? ev.delta : ''
        if (!delta) return false
        const key = typeof ev.call_id === 'string' && ev.call_id ? ev.call_id : null
        const t = key ? toolItem(key, null, true) : lastLiveTool
        if (!t) {
          pendingInputDelta += delta
          s.busy = true
          return false
        }
        t.input += delta
        touch(t)
        return true
      }
      case 'tool_exec': {
        const t = toolItem(ev.call_id, ev.name, true)
        if (pendingInputDelta && !t.input) {
          t.input = pendingInputDelta
          pendingInputDelta = ''
        }
        t.status = 'running'
        lastLiveTool = t
        s.busy = true
        touch(t)
        return true
      }
      case 'tool_done': {
        const t = toolItem(ev.call_id, ev.name, true)
        if (pendingInputDelta && !t.input) {
          t.input = pendingInputDelta
          pendingInputDelta = ''
        }
        const parsed = splitToolTiming(typeof ev.output === 'string' ? ev.output : '')
        t.output = parsed.body
        if (parsed.duration) t.duration = parsed.duration
        t.error = ev.error ? String(ev.error) : null
        t.status = t.error ? 'error' : 'done'
        if (lastLiveTool === t) lastLiveTool = null
        touch(t)
        return true
      }
      case 'token_usage':
      case 'usage_totals': {
        const input = Number(ev.input) || 0
        const output = Number(ev.output) || 0
        const cacheRead = ev.cache_read_input != null ? Number(ev.cache_read_input) : s.usage?.cacheRead
        s.usage = { input, output, cacheRead }
        s.rev += 1
        return true
      }
      case 'retry_rollback':
        rollbackLiveAttempt()
        s.statusDetail = ev.attempt && ev.max ? `重试中 (${ev.attempt}/${ev.max})` : '重试中…'
        return true
      case 'connection_phase':
        s.phase = translatePhase(ev.phase)
        s.rev += 1
        return true
      case 'background_progress':
        s.bgTask = ev.done
          ? null
          : { taskId: ev.task_id, label: ev.label || '', summary: ev.summary || '', percent: ev.percent }
        s.rev += 1
        return true
      case 'message_end':
        endText()
        endReason()
        return true
      case 'turn_done':
        endTurn()
        return true
      case 'interrupted':
        endTurn()
        notice('已停止', 'muted')
        return true
      case 'message_accepted':
        s.items.forEach((it) => {
          if (it.kind === 'user' && it.pending && !it.soft) {
            it.pending = false
            touch(it)
          }
        })
        return true
      case 'soft_interrupt_injected': {
        const content = typeof ev.content === 'string' ? ev.content : ''
        const mine = s.items.find((it) => it.kind === 'user' && it.soft && it.pending && it.text === content)
        if (mine && mine.kind === 'user') {
          mine.pending = false
          touch(mine)
          return true
        }
        if (content.trim()) {
          endText()
          const blocks = extractMessageBlocks('user', content)
          blocks.forEach((blk) => {
            if (blk.kind === 'user') {
              blk.soft = true
              blk.role = ev.display_role || null
            }
            add(blk, true)
          })
        }
        return true
      }
      case 'permission_request':
        if (!ev.request_id || s.permissions.some((p) => p.request_id === ev.request_id)) return false
        s.permissions.push({
          request_id: String(ev.request_id),
          tool_name: ev.tool_name || '',
          description: ev.description || ''
        })
        s.rev += 1
        return true
      case 'session_status': {
        const st = typeof ev.status === 'string' ? ev.status : ''
        s.status = st || null
        if (IDLE_STATUS.test(st)) {
          if (s.busy) endTurn()
        } else if (BUSY_STATUS.test(st)) {
          s.busy = true
        }
        s.rev += 1
        return true
      }
      case 'status_detail':
        s.statusDetail = typeof ev.detail === 'string' && ev.detail ? ev.detail : null
        s.rev += 1
        return true
      case 'model_info':
      case 'model_changed':
      case 'runtime_info': {
        let changed = false
        if (ev.provider) {
          s.provider = String(ev.provider)
          changed = true
        }
        if (ev.model) {
          s.model = String(ev.model)
          changed = true
        }
        if (ev.reasoning_effort !== undefined) {
          s.effort = ev.reasoning_effort || null
          changed = true
        }
        if (ev.effort !== undefined) {
          s.effort = ev.effort || null
          changed = true
        }
        if (ev.permission_mode === 'auto' || ev.permission_mode === 'ask') {
          s.permissionMode = ev.permission_mode
          changed = true
        }
        if (Array.isArray(ev.routes)) {
          s.routes = ev.routes
          changed = true
        }
        if (changed) s.rev += 1
        return changed
      }
      case 'session_renamed':
        s.title = ev.display_title || ev.title || s.title
        s.rev += 1
        return true
      case 'compacted':
      case 'compaction':
        notice('上下文已压缩', 'muted')
        return true
      case 'retry_after':
        notice(`${Math.round(Number(ev.retry_after_secs) || 0)} 秒后重试`, 'muted')
        return true
      case 'notification':
        notice((ev.from_name ? `${ev.from_name}：` : '') + (ev.message || ''), 'info')
        return true
      case 'error':
        if (s.busy) endTurn()
        notice(ev.message || '出错了', 'error')
        return true
      case 'reloading':
        notice('qin-code 正在重载', 'muted')
        return true
      default:
        return false
    }
  }

  function resolvePermission(requestId: string) {
    const before = s.permissions.length
    s.permissions = s.permissions.filter((p) => p.request_id !== requestId)
    if (s.permissions.length !== before) s.rev += 1
  }

  return {
    get state() {
      return s
    },
    snapshot: () => {
      const items = s.items.map((it) => {
        const cached = snapshotCache.get(it.id)
        if (cached && cached.rev === it.rev) return cached.clone
        const clone = { ...it } as ChatItem
        snapshotCache.set(it.id, { rev: it.rev, clone })
        return clone
      })
      if (snapshotCache.size > s.items.length + 64) {
        const alive = new Set(s.items.map((it) => it.id))
        for (const id of snapshotCache.keys()) {
          if (!alive.has(id)) snapshotCache.delete(id)
        }
      }
      return {
        ...s,
        items,
        permissions: s.permissions.slice(),
        routes: s.routes.slice(),
        usage: s.usage ? { ...s.usage } : null,
        bgTask: s.bgTask ? { ...s.bgTask } : null
      }
    },
    apply,
    loadHistory,
    clearItems,
    addUser,
    notice,
    resolvePermission,
    endTurn
  }
}

export type DisplayEntry =
  | { kind: 'item'; key: string; item: ChatItem }
  | { kind: 'activity'; key: string; items: Array<Extract<ChatItem, { kind: 'tool' | 'reasoning' }>> }

/** Group consecutive reasoning + tool items into collapsible Chain-of-Thought cards. */
export function groupChatItems(items: ChatItem[]): DisplayEntry[] {
  const out: DisplayEntry[] = []
  let buf: Array<Extract<ChatItem, { kind: 'tool' | 'reasoning' }>> = []
  const flush = () => {
    if (!buf.length) return
    out.push({ kind: 'activity', key: `act-${buf[0].id}`, items: buf })
    buf = []
  }
  for (const item of items) {
    if (item.kind === 'tool' || item.kind === 'reasoning') {
      buf.push(item)
    } else {
      flush()
      out.push({ kind: 'item', key: `it-${item.id}`, item })
    }
  }
  flush()
  return out
}
