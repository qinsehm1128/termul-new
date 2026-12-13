import { extractMessageBlocks } from './slash'
import type {
  AskQuestionItem,
  AskRequestItem,
  BackgroundTaskItem,
  ChatImageRef,
  ChatItem,
  ModelRouteInfo,
  PermissionMode,
  PermissionRequestItem,
  UsageTotals
} from './types'

const BUSY_STATUS =
  /generat|stream|tool|think|running|busy|working|processing|background|compact|retry|reload|queue|spawn|block|wait|stall/i
const IDLE_STATUS = /^(idle|ready|done|completed|stopped|failed|error|closed|attached|detached|suspended|paused|crashed|cancelled|canceled|interrupted)$/i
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
  if (p === 'authenticating') return '认证中…'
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
    if (Array.isArray(obj.questions) && obj.questions.length) {
      const firstQ = obj.questions[0]?.question
      if (typeof firstQ === 'string' && firstQ.trim()) {
        const countSuffix = obj.questions.length > 1 ? ` (共 ${obj.questions.length} 题)` : ''
        return `${compactArg(firstQ, 'prompt')}${countSuffix}`
      }
      return `交互提问 (${obj.questions.length} 题)`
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
  asks: AskRequestItem[]
  status: string | null
  statusDetail: string | null
  phase: string | null
  bgTask: BackgroundTaskItem | null
  bgTasks: BackgroundTaskItem[]
  provider: string | null
  model: string | null
  effort: string | null
  permissionMode: PermissionMode | null
  routes: ModelRouteInfo[]
  usage: UsageTotals | null
  title: string | null
  rev: number
}

export interface AddUserOptions {
  soft?: boolean
  urgent?: boolean
  images?: ChatImageRef[]
  wireImages?: Array<[string, string]>
  files?: Array<{ name: string; size?: number }>
}

export type EndTurnReason = 'done' | 'interrupted' | 'error' | 'reconcile'

export type UserChatItem = Extract<ChatItem, { kind: 'user' }>

export interface ChatModel {
  readonly state: ChatState
  snapshot: () => ChatState
  apply: (ev: any) => boolean
  loadHistory: (messages: any[], opts?: { keepLive?: boolean; images?: any[] }) => void
  clearItems: () => void
  addUser: (text: string, opts?: AddUserOptions) => number
  removePendingUser: (itemId: number) => void
  takePendingUser: (itemId: number) => UserChatItem | null
  getPendingSoftUsers: () => UserChatItem[]
  markPendingSoftStopped: () => number
  markSoftInjectedById: (itemId: number) => boolean
  promotePendingSoftToSend: (itemId: number) => UserChatItem | null
  revertPendingSendToStoppedSoft: (itemId: number) => boolean
  clearPendingSoft: () => number
  notice: (text: string, tone?: 'info' | 'muted' | 'error') => void
  resolvePermission: (requestId: string) => void
  resolveAsk: (requestId: string) => void
  endTurn: (opts?: { reason?: EndTurnReason }) => void
}

export function createChatModel(): ChatModel {
  let seq = 0
  let historyMsgCount = 0
  const s: ChatState = {
    items: [],
    busy: false,
    permissions: [],
    asks: [],
    status: null,
    statusDetail: null,
    phase: null,
    bgTask: null,
    bgTasks: [],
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
  let seenImageKeys = new Set<string>()
  let userPromptByOrdinal = new Map<number, Extract<ChatItem, { kind: 'user' }>>()
  let nextUserOrdinal = 0
  const snapshotCache = new Map<number, { rev: number; clone: ChatItem }>()

  function imageFingerprint(ref: ChatImageRef): string {
    const d = ref.dataUrl || ''
    const head = d.slice(0, 64)
    const tail = d.length > 64 ? d.slice(-48) : ''
    return `${ref.mediaType || ''}|${d.length}|${head}|${tail}`
  }

  function recordImageSeen(ref: ChatImageRef, anchorTag?: string): boolean {
    const fp = imageFingerprint(ref)
    const key = anchorTag ? `${anchorTag}|${fp}` : fp
    if (seenImageKeys.has(fp) || seenImageKeys.has(key)) return false
    seenImageKeys.add(fp)
    seenImageKeys.add(key)
    return true
  }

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

  function countDeliveredUserMessages(): number {
    let count = 0
    for (const it of s.items) {
      if (it.kind === 'user' && !it.pending) count += 1
    }
    return count
  }

  function endTurn(opts?: { reason?: EndTurnReason }) {
    const reason: EndTurnReason = opts?.reason ?? 'done'
    endText()
    endReason()
    tools.forEach((t) => {
      if (t.status === 'pending' || t.status === 'running') {
        t.status = 'stopped'
        touch(t)
      }
    })
    s.items.forEach((it) => {
      if (it.kind !== 'user' || !it.pending) return
      if (it.soft) {
        // NEVER falsely clear `pending` on an uninjected soft-interrupt message.
        // When stopped/interrupted, freeze it into `stopped` so the user gets
        // explicit [立即发送] and [撤回编辑] actions.
        if (reason === 'interrupted' && it.softState !== 'stopped') {
          it.softState = 'stopped'
          touch(it)
        }
        return
      }
      if (reason !== 'interrupted') {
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
    s.asks = []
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

  function normalizeImageRef(img: any): ChatImageRef | null {
    if (!img || typeof img !== 'object') return null
    if (typeof img.dataUrl === 'string' && img.dataUrl) {
      return {
        name: typeof img.name === 'string' ? img.name : typeof img.label === 'string' ? img.label : undefined,
        mediaType: typeof img.mediaType === 'string' ? img.mediaType : 'image/png',
        dataUrl: img.dataUrl
      }
    }
    const mediaType =
      typeof img.media_type === 'string'
        ? img.media_type
        : typeof img.mediaType === 'string'
          ? img.mediaType
          : 'image/png'
    const data = typeof img.data === 'string' ? img.data : typeof img.base64 === 'string' ? img.base64 : ''
    if (!data) return null
    return {
      name: typeof img.label === 'string' ? img.label : typeof img.name === 'string' ? img.name : undefined,
      mediaType,
      dataUrl: data.startsWith('data:') ? data : `data:${mediaType};base64,${data}`
    }
  }

  function parseImageAnchor(
    raw: any
  ): { kind: 'user_prompt'; ordinal: number } | { kind: 'tool_call'; id: string } | null {
    if (!raw || typeof raw !== 'object') return null
    // Primary qin-code wire shape: `#[serde(tag = "kind", rename_all = "snake_case")]`
    if (raw.kind === 'user_prompt' && Number.isInteger(raw.ordinal) && raw.ordinal >= 0) {
      return { kind: 'user_prompt', ordinal: raw.ordinal }
    }
    if (raw.kind === 'tool_call' && typeof raw.id === 'string' && raw.id) {
      return { kind: 'tool_call', id: raw.id }
    }
    // Legacy/alternate shapes kept for compatibility
    if (raw.UserPrompt && Number.isInteger(raw.UserPrompt.ordinal) && raw.UserPrompt.ordinal >= 0) {
      return { kind: 'user_prompt', ordinal: raw.UserPrompt.ordinal }
    }
    if (raw.user_prompt && Number.isInteger(raw.user_prompt.ordinal) && raw.user_prompt.ordinal >= 0) {
      return { kind: 'user_prompt', ordinal: raw.user_prompt.ordinal }
    }
    if (raw.type === 'user_prompt' && Number.isInteger(raw.ordinal) && raw.ordinal >= 0) {
      return { kind: 'user_prompt', ordinal: raw.ordinal }
    }
    if (raw.ToolCall && typeof raw.ToolCall.id === 'string' && raw.ToolCall.id) {
      return { kind: 'tool_call', id: raw.ToolCall.id }
    }
    if (raw.tool_call && typeof raw.tool_call.id === 'string' && raw.tool_call.id) {
      return { kind: 'tool_call', id: raw.tool_call.id }
    }
    if (raw.type === 'tool_call' && typeof raw.id === 'string' && raw.id) {
      return { kind: 'tool_call', id: raw.id }
    }
    return null
  }

  function attachToolImage(toolCallId: string, ref: ChatImageRef, live: boolean): boolean {
    const toolIdx = s.items.findIndex((it) => it.kind === 'tool' && it.callId === toolCallId)
    if (toolIdx === -1) return false
    let insertAt = toolIdx + 1
    while (
      insertAt < s.items.length &&
      (s.items[insertAt].kind === 'tool' || s.items[insertAt].kind === 'reasoning')
    ) {
      insertAt += 1
    }
    const next = s.items[insertAt]
    if (next && next.kind === 'assistant') {
      next.images = [...(next.images || []), ref]
      touch(next)
    } else {
      const imgItem = {
        id: ++seq,
        rev: 1,
        kind: 'assistant',
        text: '',
        streaming: false,
        images: [ref]
      } as ChatItem
      s.items.splice(insertAt, 0, imgItem)
      if (live) liveTail.push(imgItem)
      s.rev += 1
    }
    return true
  }

  function loadHistory(messages: any[], opts?: { keepLive?: boolean; images?: any[] }) {
    const keep = opts?.keepLive && s.busy ? liveTail.slice() : []
    const prevPendingSoft = s.items.filter(
      (it): it is UserChatItem => it.kind === 'user' && !!it.soft && !!it.pending
    )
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
    historyMsgCount = 0
    seenImageKeys = new Set()
    userPromptByOrdinal = new Map()
    nextUserOrdinal = 0

    list.forEach((m, idx) => {
      if (!m || typeof m !== 'object') return
      const text = typeof m.content === 'string' ? m.content : ''
      const msgTs =
        typeof m.timestamp === 'string' && m.timestamp.trim()
          ? m.timestamp.trim()
          : typeof m.timestamp === 'number' && Number.isFinite(m.timestamp)
            ? new Date(m.timestamp).toISOString()
            : null
      if (m.role === 'tool') {
        const data = m.tool_data || {}
        const parsed = splitToolTiming(text)
        const t = toolItem(data.id ? String(data.id) : null, data.name || 'tool', false)
        if (typeof data.input === 'string' && data.input) t.input = data.input
        t.output = parsed.body
        if (parsed.duration) t.duration = parsed.duration
        if (msgTs && !t.timestamp) t.timestamp = msgTs
        t.status = 'done'
        return
      }
      const msgHistoryIdx = m.role === 'user' || m.role === 'assistant' ? ++historyMsgCount : null
      // Match qin-code `session/render.rs`: every rendered `role === "user"` message
      // advances `user_prompt_ordinal` (even if qin-board folds injected notices into data cards).
      const thisUserOrdinal = m.role === 'user' ? nextUserOrdinal++ : null
      const msgImages = Array.isArray(m.images)
        ? (m.images.map(normalizeImageRef).filter(Boolean) as ChatImageRef[])
        : []
      msgImages.forEach((img) => recordImageSeen(img))
      const blocks = extractMessageBlocks(m.role, text)
      let attachedMsgImages = false
      let recordedUserPrompt = false
      blocks.forEach((blk) => {
        if ((blk.kind === 'user' || blk.kind === 'assistant') && msgHistoryIdx != null) {
          ;(blk as any).historyIndex = msgHistoryIdx
        }
        if (msgTs && !(blk as any).timestamp) {
          ;(blk as any).timestamp = msgTs
        }
        if (!attachedMsgImages && msgImages.length && (blk.kind === 'user' || blk.kind === 'assistant')) {
          ;(blk as any).images = msgImages
          attachedMsgImages = true
        }
        const added = add(blk, false)
        if (!recordedUserPrompt && thisUserOrdinal != null && added.kind === 'user') {
          userPromptByOrdinal.set(thisUserOrdinal, added)
          recordedUserPrompt = true
        }
      })
      if (!attachedMsgImages && msgImages.length && (m.role === 'user' || m.role === 'assistant')) {
        const added = add(
          m.role === 'user'
            ? { kind: 'user', text: '', timestamp: msgTs, historyIndex: msgHistoryIdx, images: msgImages }
            : { kind: 'assistant', text: '', timestamp: msgTs, streaming: false, historyIndex: msgHistoryIdx, images: msgImages },
          false
        )
        if (!recordedUserPrompt && thisUserOrdinal != null && added.kind === 'user') {
          userPromptByOrdinal.set(thisUserOrdinal, added)
        }
      }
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

    // Attach daemon-provided RenderedImages strictly to their exact anchor in the visible
    // transcript. Never dump unanchored or compacted-away historical images onto the latest
    // assistant reply, which would repeat old screenshots above every new text-only reply.
    const histImages = Array.isArray(opts?.images) ? opts.images : []
    histImages.forEach((rawImg) => {
      const ref = normalizeImageRef(rawImg)
      if (!ref) return
      const anchor = parseImageAnchor(rawImg?.anchor)
      if (!anchor) {
        // Record fingerprint so a later live `side_pane_images` snapshot cannot re-inject it.
        recordImageSeen(ref)
        return
      }
      if (anchor.kind === 'user_prompt') {
        const target = userPromptByOrdinal.get(anchor.ordinal)
        if (!recordImageSeen(ref, `u:${anchor.ordinal}`)) return
        if (target) {
          target.images = [...(target.images || []), ref]
        }
        return
      }
      if (anchor.kind === 'tool_call') {
        if (!recordImageSeen(ref, `t:${anchor.id}`)) return
        attachToolImage(anchor.id, ref, false)
      }
    })

    liveTail = []
    const keptIds = new Set<number>()
    keep.forEach((item) => {
      if (item.kind === 'tool' && item.callId && tools.has(item.callId)) return
      if (item.kind === 'user' && item.soft && item.pending) return
      s.items.push(item)
      liveTail.push(item)
      keptIds.add(item.id)
      if (item.kind === 'tool' && item.callId) tools.set(item.callId, item)
      if (item.kind === 'tool' && (item.status === 'pending' || item.status === 'running')) lastLiveTool = item
      if (item.kind === 'assistant' && item.streaming) curText = item
      if (item.kind === 'reasoning' && !item.done) curReason = item
    })
    if (prevPendingSoft.length) {
      const stillPending = filterUninjectedPendingSoft(prevPendingSoft, s.items)
      for (const item of stillPending) {
        if (keptIds.has(item.id)) continue
        s.items.push(item)
        liveTail.push(item)
      }
    }
    s.rev += 1
  }

  function clearItems() {
    endTurn()
    s.items = []
    tools = new Map()
    liveTail = []
    seenImageKeys = new Set()
    userPromptByOrdinal = new Map()
    nextUserOrdinal = 0
    historyMsgCount = 0
    s.bgTasks = []
    s.bgTask = null
    s.rev += 1
  }

  function addUser(text: string, opts?: AddUserOptions): number {
    const soft = !!opts?.soft
    const urgent = !!opts?.urgent
    if (!soft) {
      endText()
      endReason()
      lastLiveTool = null
      pendingInputDelta = ''
    }
    const enqueuedHistoryUsers = countDeliveredUserMessages()
    const nextHistoryIdx = ++historyMsgCount
    s.busy = true
    const item = add(
      {
        kind: 'user',
        text,
        timestamp: new Date().toISOString(),
        pending: true,
        soft,
        ...(soft ? { softState: 'queued' as const, enqueuedHistoryUsers } : {}),
        urgent,
        historyIndex: nextHistoryIdx,
        ...(opts?.images?.length ? { images: opts.images } : {}),
        ...(opts?.wireImages?.length ? { wireImages: opts.wireImages } : {}),
        ...(opts?.files?.length ? { files: opts.files } : {})
      },
      true
    ) as UserChatItem
    userPromptByOrdinal.set(nextUserOrdinal++, item)
    opts?.images?.forEach((img) => recordImageSeen(img))
    return item.id
  }

  function removePendingUser(itemId: number) {
    takePendingUser(itemId)
  }

  function takePendingUser(itemId: number): UserChatItem | null {
    const idx = s.items.findIndex((it) => it.id === itemId && it.kind === 'user' && it.pending)
    if (idx === -1) return null
    const removed = s.items[idx] as UserChatItem
    s.items.splice(idx, 1)
    liveTail = liveTail.filter((it) => it.id !== itemId)
    if (removed.historyIndex === historyMsgCount && historyMsgCount > 0) {
      historyMsgCount -= 1
    }
    if (!removed.soft && !curText && !curReason && !lastLiveTool) {
      s.busy = false
    }
    s.rev += 1
    return removed
  }

  function getPendingSoftUsers(): UserChatItem[] {
    return s.items.filter((it): it is UserChatItem => it.kind === 'user' && !!it.soft && !!it.pending)
  }

  function markPendingSoftStopped(): number {
    let count = 0
    s.items.forEach((it) => {
      if (it.kind === 'user' && it.soft && it.pending) {
        if (it.softState !== 'stopped') {
          it.softState = 'stopped'
          touch(it)
        }
        count += 1
      }
    })
    return count
  }

  function markSoftInjectedById(itemId: number): boolean {
    const target = s.items.find(
      (it): it is UserChatItem => it.id === itemId && it.kind === 'user' && !!it.soft && !!it.pending
    )
    if (!target) return false
    target.pending = false
    target.softState = 'injected'
    target.wireImages = undefined
    touch(target)
    return true
  }

  function promotePendingSoftToSend(itemId: number): UserChatItem | null {
    const target = s.items.find(
      (it): it is UserChatItem => it.id === itemId && it.kind === 'user' && !!it.pending
    )
    if (!target) return null
    endText()
    endReason()
    lastLiveTool = null
    pendingInputDelta = ''
    target.soft = false
    target.urgent = false
    target.softState = undefined
    target.pending = true
    target.timestamp = new Date().toISOString()
    s.busy = true
    touch(target)
    return target
  }

  function revertPendingSendToStoppedSoft(itemId: number): boolean {
    const target = s.items.find((it): it is UserChatItem => it.id === itemId && it.kind === 'user')
    if (!target) return false
    target.soft = true
    target.pending = true
    target.softState = 'stopped'
    if (!curText && !curReason && !lastLiveTool) {
      s.busy = false
    }
    touch(target)
    return true
  }

  function clearPendingSoft(): number {
    const removedIds = new Set<number>()
    s.items.forEach((it) => {
      if (it.kind === 'user' && it.soft && it.pending) removedIds.add(it.id)
    })
    if (!removedIds.size) return 0
    s.items = s.items.filter((it) => !removedIds.has(it.id))
    liveTail = liveTail.filter((it) => !removedIds.has(it.id))
    s.rev += 1
    return removedIds.size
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
        if (!curText) {
          curText = add({ kind: 'assistant', text: '', timestamp: new Date().toISOString(), streaming: true }, true) as any
        }
        curText!.text += ev.text
        s.busy = true
        touch(curText!)
        return true
      }
      case 'text_replace': {
        if (typeof ev.text !== 'string') return false
        if (!curText) {
          curText = add({ kind: 'assistant', text: '', timestamp: new Date().toISOString(), streaming: true }, true) as any
        }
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
        if (ev.call_id && s.asks.length) {
          const cid = String(ev.call_id)
          s.asks = s.asks.filter((a) => a.tool_call_id !== cid)
        }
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
      case 'background_progress': {
        const taskId = String(ev.task_id || ev.label || 'bg')
        if (ev.done) {
          s.bgTasks = s.bgTasks.filter((t) => t.taskId !== taskId)
        } else {
          const nextItem: BackgroundTaskItem = {
            taskId,
            label: ev.label || '后台任务',
            summary: ev.summary || '',
            percent: typeof ev.percent === 'number' && Number.isFinite(ev.percent) ? ev.percent : null
          }
          const idx = s.bgTasks.findIndex((t) => t.taskId === taskId)
          if (idx === -1) s.bgTasks = [...s.bgTasks, nextItem]
          else {
            const copy = s.bgTasks.slice()
            copy[idx] = nextItem
            s.bgTasks = copy
          }
        }
        s.bgTask = s.bgTasks.length ? s.bgTasks[s.bgTasks.length - 1] : null
        s.rev += 1
        return true
      }
      case 'side_pane_images': {
        const imgs = Array.isArray(ev.images) ? ev.images : []
        let changed = false
        for (const rawImg of imgs) {
          const ref = normalizeImageRef(rawImg)
          if (!ref) continue
          const anchor = parseImageAnchor(rawImg?.anchor)
          if (anchor?.kind === 'user_prompt') {
            if (!recordImageSeen(ref, `u:${anchor.ordinal}`)) continue
            const target = userPromptByOrdinal.get(anchor.ordinal)
            if (target) {
              target.images = [...(target.images || []), ref]
              touch(target)
              changed = true
            }
            continue
          }
          if (anchor?.kind === 'tool_call') {
            if (!recordImageSeen(ref, `t:${anchor.id}`)) continue
            // Only attach inline if this tool call exists in the current transcript.
            if (attachToolImage(anchor.id, ref, true)) {
              changed = true
            }
            continue
          }
          // Unanchored `side_pane_images` items may be historical snapshots: deduplicate
          // strictly and never pollute an unrelated streaming text reply.
          recordImageSeen(ref)
        }
        return changed
      }
      case 'message_end': {
        endText()
        endReason()
        const stopReason = typeof ev.stop_reason === 'string' ? ev.stop_reason.trim().toLowerCase() : ''
        const hasActiveTool = Array.from(tools.values()).some((t) => t.status === 'pending' || t.status === 'running')
        if (
          !hasActiveTool &&
          (stopReason === 'end_turn' ||
            stopReason === 'stop' ||
            stopReason === 'max_tokens' ||
            stopReason === 'length' ||
            stopReason === 'stop_sequence' ||
            stopReason === 'refusal' ||
            stopReason === 'content_filter' ||
            stopReason === 'end' ||
            stopReason === 'finish_reason_stop')
        ) {
          endTurn()
        }
        return true
      }
      case 'turn_done':
      case 'nothing_to_do':
      case 'silent_turn':
        endTurn({ reason: 'done' })
        return true
      case 'interrupted':
      case 'turn_cancelled':
      case 'turn_aborted':
        endTurn({ reason: 'interrupted' })
        notice('已停止', 'muted')
        return true
      case 'message_accepted':
        s.items.forEach((it) => {
          if (it.kind === 'user' && it.pending && !it.soft) {
            it.pending = false
            it.wireImages = undefined
            touch(it)
          }
        })
        return true
      case 'soft_interrupt_injected': {
        const content = typeof ev.content === 'string' ? ev.content : ''
        const trimmed = content.trim()
        const mine =
          s.items.find((it) => it.kind === 'user' && it.soft && it.pending && it.text === content) ||
          (trimmed
            ? s.items.find((it) => it.kind === 'user' && it.soft && it.pending && it.text.trim() === trimmed)
            : undefined)
        if (mine && mine.kind === 'user') {
          mine.pending = false
          mine.softState = 'injected'
          mine.wireImages = undefined
          touch(mine)
          return true
        }
        if (trimmed) {
          endText()
          const blocks = extractMessageBlocks('user', content)
          blocks.forEach((blk) => {
            if (blk.kind === 'user') {
              blk.soft = true
              blk.softState = 'injected'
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
      case 'ask_request': {
        if (!ev.request_id || !Array.isArray(ev.questions) || !ev.questions.length) return false
        const reqId = String(ev.request_id)
        if (s.asks.some((a) => a.request_id === reqId)) return false
        const questions: AskQuestionItem[] = ev.questions
          .map((q: any, idx: number) => ({
            key: typeof q?.key === 'string' && q.key.trim() ? q.key.trim() : `q${idx + 1}`,
            question: typeof q?.question === 'string' ? q.question.trim() : '',
            options: Array.isArray(q?.options)
              ? q.options.map((opt: any) => String(opt ?? '').trim()).filter(Boolean)
              : [],
            multi: !!q?.multi
          }))
          .filter((q: AskQuestionItem) => !!q.question)
        if (!questions.length) return false
        s.asks.push({
          request_id: reqId,
          tool_call_id: typeof ev.tool_call_id === 'string' && ev.tool_call_id ? ev.tool_call_id : null,
          questions
        })
        s.phase = null
        s.rev += 1
        return true
      }
      case 'ask_resolved': {
        if (!ev.request_id) return false
        const before = s.asks.length
        s.asks = s.asks.filter((a) => a.request_id !== String(ev.request_id))
        if (s.asks.length !== before) {
          s.rev += 1
          return true
        }
        return false
      }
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
      case 'compaction': {
        const trigger = typeof ev.trigger === 'string' ? ev.trigger.trim().toLowerCase() : ''
        const triggerLabel =
          trigger === 'background'
            ? '后台自动压缩'
            : trigger === 'hard_compact'
              ? '强制压缩'
              : trigger === 'auto_recovery'
                ? '自动恢复压缩'
                : '上下文已压缩'
        const saved = Number(ev.tokens_saved)
        const suffix = Number.isFinite(saved) && saved > 0 ? `（节省 ${Math.round(saved).toLocaleString()} tokens）` : ''
        notice(`${triggerLabel}${suffix}`, 'muted')
        return true
      }
      case 'retry_after':
        notice(`${Math.round(Number(ev.retry_after_secs) || 0)} 秒后重试`, 'muted')
        return true
      case 'notification':
        notice((ev.from_name ? `${ev.from_name}：` : '') + (ev.message || ''), 'info')
        return true
      case 'error':
        if (s.busy) endTurn({ reason: 'error' })
        notice(ev.message || '出错了', 'error')
        return true
      case 'reloading':
        s.status = 'reloading'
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

  function resolveAsk(requestId: string) {
    const before = s.asks.length
    s.asks = s.asks.filter((a) => a.request_id !== requestId)
    if (s.asks.length !== before) s.rev += 1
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
        asks: s.asks.map((a) => ({
          ...a,
          questions: a.questions.map((q) => ({ ...q, options: q.options.slice() }))
        })),
        routes: s.routes.slice(),
        usage: s.usage ? { ...s.usage } : null,
        bgTask: s.bgTask ? { ...s.bgTask } : null,
        bgTasks: s.bgTasks.map((t) => ({ ...t }))
      }
    },
    apply,
    loadHistory,
    clearItems,
    addUser,
    removePendingUser,
    takePendingUser,
    getPendingSoftUsers,
    markPendingSoftStopped,
    markSoftInjectedById,
    promotePendingSoftToSend,
    revertPendingSendToStoppedSoft,
    clearPendingSoft,
    notice,
    resolvePermission,
    resolveAsk,
    endTurn
  }
}

function normalizeUserTextForDedupe(text: string): string {
  return String(text || '').trim()
}

/**
 * Given pending uninjected soft-interrupt user items and delivered `ChatItem[]`
 * from `loadHistory`, returns only those pending items NOT already represented
 * in delivered user messages after each item's `enqueuedHistoryUsers` baseline.
 */
export function filterUninjectedPendingSoft(
  pendingSoft: UserChatItem[],
  deliveredItems: ChatItem[]
): UserChatItem[] {
  if (!pendingSoft.length) return []
  const deliveredUsers = deliveredItems.filter(
    (it): it is UserChatItem => it.kind === 'user' && !it.pending
  )
  const consumedIndices = new Set<number>()
  const remaining: UserChatItem[] = []
  for (const item of pendingSoft) {
    const needle = normalizeUserTextForDedupe(item.text)
    const startIdx = Math.max(0, item.enqueuedHistoryUsers ?? 0)
    let matchedIdx = -1
    for (let i = startIdx; i < deliveredUsers.length; i += 1) {
      if (consumedIndices.has(i)) continue
      if (normalizeUserTextForDedupe(deliveredUsers[i].text) === needle) {
        matchedIdx = i
        break
      }
    }
    if (matchedIdx !== -1) {
      consumedIndices.add(matchedIdx)
    } else {
      remaining.push(item)
    }
  }
  return remaining
}

function extractHistoryUserTexts(messages: any[]): string[] {
  const texts: string[] = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object' || m.role !== 'user') continue
    const raw = typeof m.content === 'string' ? m.content : ''
    const blocks = extractMessageBlocks('user', raw)
    let pushed = false
    for (const blk of blocks) {
      if (blk.kind === 'user') {
        texts.push(normalizeUserTextForDedupe(blk.text))
        pushed = true
      }
    }
    if (!pushed && Array.isArray(m.images) && m.images.length) {
      texts.push('')
    }
  }
  return texts
}

export interface SoftInterruptRecoveryApi {
  history: (sessionId: string) => Promise<{ messages: any[]; images?: any[] }>
  cancelSoftInterrupts: (sessionId: string) => Promise<void>
  send: (
    sessionId: string,
    content: string,
    opts?: { images?: Array<[string, string]> }
  ) => Promise<unknown>
}

export type SoftInterruptRecoveryResult =
  | { action: 'noop' }
  | { action: 'stopped'; count: number }
  | { action: 'deduped'; deliveredIds: number[] }
  | { action: 'resent'; itemId: number; deliveredIds: number[] }
  | { action: 'failed'; itemId: number; error: unknown }

/**
 * Reconciles uninjected soft-interrupt user messages after a turn ends.
 * - If the user explicitly clicked Stop (`manualStopped`), freezes queued items
 *   into `stopped` so they stay visible with `[立即发送]` / `[撤回编辑]`.
 * - Otherwise checks daemon history first to avoid duplicate sends if the server
 *   actually injected the message and only the live event was missed.
 * - For genuinely dropped/uninjected queued messages, clears any stale server
 *   soft-interrupt slot idempotently and resends the oldest item via normal `send()`.
 */
export async function recoverUninjectedSoftInterrupts(params: {
  model: ChatModel
  api: SoftInterruptRecoveryApi
  sessionId: string
  manualStopped: boolean
  isStale?: () => boolean
  onSync?: () => void
}): Promise<SoftInterruptRecoveryResult> {
  const { model, api, sessionId, manualStopped, isStale, onSync } = params
  const queued = model.getPendingSoftUsers().filter((it) => it.softState !== 'stopped')
  if (!queued.length || model.state.busy) {
    return { action: 'noop' }
  }
  if (manualStopped) {
    const count = model.markPendingSoftStopped()
    onSync?.()
    return { action: 'stopped', count }
  }

  const deliveredIds: number[] = []
  try {
    const hist = await api.history(sessionId)
    if (isStale?.() || model.state.busy) return { action: 'noop' }
    const historyUsers = extractHistoryUserTexts(hist?.messages || [])
    const consumed = new Set<number>()
    for (const item of queued) {
      const needle = normalizeUserTextForDedupe(item.text)
      const startIdx = Math.max(0, item.enqueuedHistoryUsers ?? 0)
      for (let i = startIdx; i < historyUsers.length; i += 1) {
        if (consumed.has(i)) continue
        if (historyUsers[i] === needle) {
          consumed.add(i)
          if (model.markSoftInjectedById(item.id)) {
            deliveredIds.push(item.id)
          }
          break
        }
      }
    }
    if (deliveredIds.length) {
      onSync?.()
    }
  } catch {
    // History probe failed transiently; proceed with best-effort recovery below.
  }

  if (isStale?.() || model.state.busy) {
    return deliveredIds.length ? { action: 'deduped', deliveredIds } : { action: 'noop' }
  }

  const remaining = model.getPendingSoftUsers().filter((it) => it.softState !== 'stopped')
  if (!remaining.length) {
    return deliveredIds.length ? { action: 'deduped', deliveredIds } : { action: 'noop' }
  }

  const head = remaining[0]
  try {
    await api.cancelSoftInterrupts(sessionId)
  } catch {
    // Idempotent cleanup: ignore if queue is already empty on server.
  }
  if (isStale?.() || model.state.busy) {
    return deliveredIds.length ? { action: 'deduped', deliveredIds } : { action: 'noop' }
  }

  const promoted = model.promotePendingSoftToSend(head.id)
  if (!promoted) {
    return deliveredIds.length ? { action: 'deduped', deliveredIds } : { action: 'noop' }
  }
  onSync?.()

  try {
    await api.send(
      sessionId,
      promoted.text,
      promoted.wireImages?.length ? { images: promoted.wireImages } : undefined
    )
    return { action: 'resent', itemId: promoted.id, deliveredIds }
  } catch (error) {
    model.revertPendingSendToStoppedSoft(promoted.id)
    onSync?.()
    return { action: 'failed', itemId: promoted.id, error }
  }
}

export type RawDisplayEntry =
  | { kind: 'item'; key: string; item: ChatItem }
  | { kind: 'activity'; key: string; items: Array<Extract<ChatItem, { kind: 'tool' | 'reasoning' }>> }

export type DisplayEntry =
  | { kind: 'item'; key: string; msgKey: string; item: ChatItem }
  | { kind: 'activity'; key: string; msgKey: string; items: Array<Extract<ChatItem, { kind: 'tool' | 'reasoning' }>> }
  | {
      kind: 'silent_patrol'
      key: string
      msgKey: string
      turnCount: number
      entries: RawDisplayEntry[]
    }

/** Deterministic 32-bit FNV-1a hex hash for reload-stable message identities. */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function normalizeForMsgKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 512)
}

function computeEntrySignature(entry: RawDisplayEntry | Omit<Extract<DisplayEntry, { kind: 'silent_patrol' }>, 'msgKey'>): string {
  if (entry.kind === 'silent_patrol') {
    const raw = entry.entries.map((sub) => computeEntrySignature(sub)).join('|')
    return `patrol:${fnv1aHex(normalizeForMsgKey(`${entry.turnCount}:${raw}`))}`
  }
  if (entry.kind === 'activity') {
    const firstCall = entry.items.find((it) => it.kind === 'tool' && it.callId)
    if (firstCall && firstCall.kind === 'tool' && firstCall.callId) {
      return `act:call:${firstCall.callId}`
    }
    const raw = entry.items
      .map((it) => (it.kind === 'tool' ? `${it.name}:${toolSummary(it.input)}` : `r:${it.text.slice(0, 80)}`))
      .join('|')
    return `act:${fnv1aHex(normalizeForMsgKey(raw))}`
  }
  const item = entry.item
  if (item.kind === 'user') {
    const files = item.files?.map((f) => f.name).join(',') || ''
    return `user:${fnv1aHex(normalizeForMsgKey(`${item.text}\n${files}`))}`
  }
  if (item.kind === 'assistant') {
    if (item.streaming) return `live-assistant:${item.id}`
    return `assistant:${fnv1aHex(normalizeForMsgKey(item.text))}`
  }
  if (item.kind === 'data') {
    return `data:${fnv1aHex(normalizeForMsgKey(`${item.subtype}|${item.label}|${item.summary}|${item.detail.slice(0, 200)}`))}`
  }
  if (item.kind === 'notice') {
    return `notice:${fnv1aHex(normalizeForMsgKey(item.text))}`
  }
  return `item:${item.id}`
}

function isSilentEligibleTrigger(entry: RawDisplayEntry | undefined): boolean {
  return (
    !!entry &&
    entry.kind === 'item' &&
    entry.item.kind === 'data' &&
    entry.item.backgroundTrigger === 'silent_eligible'
  )
}

function isBlockingEntry(entry: RawDisplayEntry | undefined): boolean {
  if (!entry) return false
  if (entry.kind === 'item') {
    if (entry.item.kind === 'user') return true
    if (entry.item.kind === 'data' && entry.item.backgroundTrigger === 'blocking') return true
    if (entry.item.kind === 'notice' && entry.item.tone === 'error') return true
    return false
  }
  return entry.items.some(
    (it) =>
      it.kind === 'tool' &&
      (it.name === 'ask' || it.status === 'pending' || it.status === 'running')
  )
}

function isUserFacingAssistant(entry: RawDisplayEntry | undefined): boolean {
  if (!entry || entry.kind !== 'item' || entry.item.kind !== 'assistant') return false
  return Boolean(entry.item.streaming || entry.item.text.trim() || entry.item.images?.length)
}

function isSettledSilentActivity(
  entry: RawDisplayEntry | undefined,
  opts: { requireNothingToDo: boolean }
): boolean {
  if (!entry || entry.kind !== 'activity') return false
  let hasNothingToDo = false
  for (const it of entry.items) {
    if (it.kind === 'reasoning') {
      if (!it.done) return false
      continue
    }
    if (it.name === 'ask') return false
    if (it.status === 'pending' || it.status === 'running' || it.status === 'error') return false
    if (it.name === 'nothing_to_do') hasNothingToDo = true
  }
  return opts.requireNothingToDo ? hasNothingToDo : true
}

/**
 * Collapses consecutive silent background patrol turns (background wake trigger +
 * optional `nothing_to_do` / text-less tool activity, or standalone `nothing_to_do`
 * patrol activity not following a human prompt) into one compact `silent_patrol`
 * collapsible row. Human turns, visible assistant replies, in-progress turns, and
 * blocking approval/question cards are strictly preserved.
 */
function collapseSilentPatrols(
  raw: RawDisplayEntry[]
): Array<RawDisplayEntry | Omit<Extract<DisplayEntry, { kind: 'silent_patrol' }>, 'msgKey'>> {
  const out: Array<RawDisplayEntry | Omit<Extract<DisplayEntry, { kind: 'silent_patrol' }>, 'msgKey'>> = []
  let patrolEntries: RawDisplayEntry[] = []
  let patrolTurns = 0

  const flushPatrol = () => {
    if (!patrolEntries.length) return
    // Keep a single standalone digest/task card with no tool activity (excluding
    // runtime idle heartbeats) as its already-compact FoldDataCard instead of double-wrapping.
    if (
      patrolEntries.length === 1 &&
      patrolEntries[0].kind === 'item' &&
      patrolEntries[0].item.kind === 'data' &&
      patrolEntries[0].item.subtype !== 'runtime'
    ) {
      out.push(patrolEntries[0])
    } else {
      out.push({
        kind: 'silent_patrol',
        key: `patrol-${patrolEntries[0].key}`,
        turnCount: Math.max(1, patrolTurns),
        entries: patrolEntries
      })
    }
    patrolEntries = []
    patrolTurns = 0
  }

  let i = 0
  while (i < raw.length) {
    const cur = raw[i]

    // Case 1: Background wake trigger followed by zero visible assistant reply.
    if (isSilentEligibleTrigger(cur)) {
      let end = i + 1
      let blocked = false
      while (end < raw.length) {
        const next = raw[end]
        if (isSettledSilentActivity(next, { requireNothingToDo: false })) {
          end += 1
          continue
        }
        // Empty non-streaming assistant placeholder does not count as visible reply.
        if (next.kind === 'item' && next.item.kind === 'assistant' && !isUserFacingAssistant(next)) {
          end += 1
          continue
        }
        if (isUserFacingAssistant(next) || (next.kind === 'activity' && isBlockingEntry(next))) {
          blocked = true
        } else if (next.kind === 'activity') {
          // Activity had an error or unfinished tool: keep visible instead of hiding.
          blocked = true
        }
        break
      }
      if (!blocked) {
        for (let k = i; k < end; k += 1) patrolEntries.push(raw[k])
        patrolTurns += 1
        i = end
        continue
      }
    }

    // Case 2: Standalone settled `nothing_to_do` activity not replying to a human prompt
    // or blocking notice, and with no visible assistant text following it.
    if (isSettledSilentActivity(cur, { requireNothingToDo: true })) {
      const prev = i > 0 ? raw[i - 1] : undefined
      const next = i + 1 < raw.length ? raw[i + 1] : undefined
      const afterHumanOrBlocking =
        !!prev &&
        ((prev.kind === 'item' && prev.item.kind === 'user') ||
          (prev.kind === 'item' && prev.item.kind === 'data' && prev.item.backgroundTrigger === 'blocking'))
      if (!afterHumanOrBlocking && !isUserFacingAssistant(next)) {
        patrolEntries.push(cur)
        patrolTurns += 1
        i += 1
        continue
      }
    }

    flushPatrol()
    out.push(cur)
    i += 1
  }

  flushPatrol()
  return out
}

/** Group consecutive reasoning + tool items into collapsible Chain-of-Thought cards and fold silent background patrol turns. */
export function groupChatItems(items: ChatItem[]): DisplayEntry[] {
  const raw: RawDisplayEntry[] = []
  let buf: Array<Extract<ChatItem, { kind: 'tool' | 'reasoning' }>> = []
  const flush = () => {
    if (!buf.length) return
    raw.push({ kind: 'activity', key: `act-${buf[0].id}`, items: buf })
    buf = []
  }
  for (const item of items) {
    if (item.kind === 'tool' || item.kind === 'reasoning') {
      buf.push(item)
    } else {
      flush()
      raw.push({ kind: 'item', key: `it-${item.id}`, item })
    }
  }
  flush()
  const collapsed = collapseSilentPatrols(raw)
  const seen = new Map<string, number>()
  return collapsed.map((entry) => {
    const sig = computeEntrySignature(entry)
    const occ = seen.get(sig) ?? 0
    seen.set(sig, occ + 1)
    const msgKey = sig.startsWith('live-') ? sig : `${sig}:${occ}`
    return { ...entry, msgKey } as DisplayEntry
  })
}
