import type { DisplayEntry } from './chat-model'
import { fnv1aHex, toolSummary } from './chat-model'
import type { BookmarkRole, BookmarksBySession, MessageBookmark } from './types'

export { fnv1aHex }

export const DEFAULT_VISIBLE_MESSAGES = 300
export const LOAD_OLDER_BATCH = 150
export const JUMP_CONTEXT_BEFORE = 20

export const BOOKMARKS_STORAGE_KEY = 'qin-board.bookmarks'
export const BOOKMARKS_FALLBACK_LS_KEY = 'qin-board.bookmarks.v1'
/** Safe budget under se-plugin-host's 64 KiB MAX_STORAGE_VALUE_BYTES limit. */
export const MAX_BOOKMARKS_BYTES = 48 * 1024

/* -------------------------------------------------------------------------- */
/* Pagination window & scroll anchor math                                     */
/* -------------------------------------------------------------------------- */

export function initialWindowStart(total: number, limit: number = DEFAULT_VISIBLE_MESSAGES): number {
  const safeTotal = Math.max(0, Math.floor(total))
  const safeLimit = Math.max(1, Math.floor(limit))
  return Math.max(0, safeTotal - safeLimit)
}

/**
 * Reconciles the current `windowStart` when `total` changes (initial history load,
 * live append at the bottom, or rewind/clear shrinkage):
 * - `prevStart === null` (uninitialized for this session): returns `initialWindowStart(total, limit)`
 *   when `total > 0`, else stays `null` until messages arrive.
 * - Live messages appended at the bottom: keeps `prevStart` fixed so the user's top anchor never jumps.
 * - Shrinkage (rewind/clear): clamps back to `initialWindowStart(total, limit)` if `prevStart > total`.
 */
export function reconcileWindowStart(
  prevStart: number | null,
  total: number,
  limit: number = DEFAULT_VISIBLE_MESSAGES
): number | null {
  const safeTotal = Math.max(0, Math.floor(total))
  if (safeTotal === 0) return null
  if (prevStart == null) return initialWindowStart(safeTotal, limit)
  if (prevStart > safeTotal) return initialWindowStart(safeTotal, limit)
  return Math.max(0, prevStart)
}

export function expandWindowOlder(currentStart: number, batch: number = LOAD_OLDER_BATCH): number {
  return Math.max(0, Math.floor(currentStart) - Math.max(1, Math.floor(batch)))
}

/**
 * Expands `windowStart` on demand so `targetIndex` (with `contextBefore` preceding entries)
 * becomes part of the rendered slice. Never shrinks an already-expanded window.
 */
export function expandWindowForIndex(
  currentStart: number,
  targetIndex: number,
  contextBefore: number = JUMP_CONTEXT_BEFORE
): number {
  if (targetIndex < 0) return Math.max(0, currentStart)
  if (targetIndex >= currentStart) return Math.max(0, currentStart)
  return Math.max(0, Math.floor(targetIndex) - Math.max(0, Math.floor(contextBefore)))
}

export interface ScrollPrependAnchor {
  prevScrollHeight: number
  prevScrollTop: number
  anchorKey?: string | null
  anchorTopDelta?: number | null
}

/**
 * Computes the exact `scrollTop` that keeps the previously visible top item stationary
 * after prepending older DOM nodes above it.
 */
export function computePreservedScrollTop(
  anchor: ScrollPrependAnchor,
  current: { scrollHeight: number; scrollTop: number; currentAnchorTopDelta?: number | null }
): number {
  if (
    anchor.anchorKey &&
    typeof anchor.anchorTopDelta === 'number' &&
    Number.isFinite(anchor.anchorTopDelta) &&
    typeof current.currentAnchorTopDelta === 'number' &&
    Number.isFinite(current.currentAnchorTopDelta)
  ) {
    return Math.max(0, current.scrollTop + (current.currentAnchorTopDelta - anchor.anchorTopDelta))
  }
  const heightDelta = current.scrollHeight - anchor.prevScrollHeight
  return Math.max(0, anchor.prevScrollTop + heightDelta)
}

/* -------------------------------------------------------------------------- */
/* Helpers: preview, timestamp, role                                          */
/* -------------------------------------------------------------------------- */

function compactOneLine(raw: string, max = 120): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}

export function entryRole(entry: DisplayEntry): BookmarkRole {
  if (entry.kind === 'activity' || entry.kind === 'silent_patrol') return 'activity'
  if (entry.item.kind === 'user') return 'user'
  if (entry.item.kind === 'assistant') return 'assistant'
  if (entry.item.kind === 'data') return 'data'
  return 'notice'
}

export function entryTimestamp(entry: DisplayEntry): string | null {
  if (entry.kind === 'silent_patrol') {
    for (let i = entry.entries.length - 1; i >= 0; i -= 1) {
      const sub = entry.entries[i]
      if (sub.kind === 'activity') {
        for (let j = sub.items.length - 1; j >= 0; j -= 1) {
          if (sub.items[j].timestamp) return sub.items[j].timestamp || null
        }
      } else if (sub.item.timestamp) {
        return sub.item.timestamp
      }
    }
    return null
  }
  if (entry.kind === 'activity') {
    for (const it of entry.items) {
      if (it.timestamp) return it.timestamp
    }
    return null
  }
  return entry.item.timestamp || null
}

export function entryLabel(entry: DisplayEntry): string {
  if (entry.kind === 'silent_patrol') {
    return `后台静默巡检 (${entry.turnCount})`
  }
  if (entry.kind === 'activity') {
    const tools = entry.items.filter((it) => it.kind === 'tool')
    if (tools.length) return `工具调用 (${tools.length})`
    return '思考过程'
  }
  const item = entry.item
  if (item.kind === 'user') return '用户'
  if (item.kind === 'assistant') return '助手'
  if (item.kind === 'data') return item.label || '系统卡片'
  return '通知'
}

export function entryPreview(entry: DisplayEntry, max = 120): string {
  if (entry.kind === 'silent_patrol') {
    return compactOneLine(`已折叠 ${entry.turnCount} 条后台静默巡检`, max)
  }
  if (entry.kind === 'activity') {
    const tools = entry.items.filter((it): it is Extract<typeof it, { kind: 'tool' }> => it.kind === 'tool')
    if (tools.length) {
      const names = tools
        .slice(0, 3)
        .map((t) => {
          const sum = toolSummary(t.input)
          return sum ? `${t.name}(${sum})` : t.name
        })
        .join(' · ')
      return compactOneLine(names, max)
    }
    const reason = entry.items.find((it) => it.kind === 'reasoning')
    return compactOneLine(reason?.text || '思考过程', max)
  }
  const item = entry.item
  if (item.kind === 'user') {
    if (item.text.trim()) return compactOneLine(item.text, max)
    if (item.images?.length) return `[图片 ×${item.images.length}]`
    if (item.files?.length) return `[文件] ${item.files.map((f) => f.name).join(', ')}`
    return '（空消息）'
  }
  if (item.kind === 'assistant') {
    if (item.text.trim()) return compactOneLine(item.text, max)
    if (item.images?.length) return `[输出图片 ×${item.images.length}]`
    return '（空回复）'
  }
  if (item.kind === 'data') {
    return compactOneLine(item.summary || item.detail || item.label, max)
  }
  if (item.kind === 'notice') {
    return compactOneLine(item.text, max)
  }
  return ''
}

export function formatMsgTime(ts?: string | number | null, nowMs: number = Date.now()): string {
  if (ts == null || ts === '') return ''
  const ms = typeof ts === 'number' ? ts : Date.parse(ts)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const now = new Date(nowMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return hhmm
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`
}

/* -------------------------------------------------------------------------- */
/* Full-session message search                                                */
/* -------------------------------------------------------------------------- */

export function extractEntrySearchText(entry: DisplayEntry): string {
  if (entry.kind === 'silent_patrol') {
    return entry.entries
      .map((sub) =>
        extractEntrySearchText({ ...sub, msgKey: entry.msgKey } as DisplayEntry)
      )
      .filter(Boolean)
      .join('\n')
  }
  if (entry.kind === 'activity') {
    return entry.items
      .map((it) => {
        if (it.kind === 'reasoning') return it.text
        return [it.name, toolSummary(it.input), it.output || '', it.error || ''].filter(Boolean).join(' ')
      })
      .join('\n')
  }
  const item = entry.item
  if (item.kind === 'user') {
    const fileNames = item.files?.map((f) => f.name).join(' ') || ''
    return fileNames ? `${item.text}\n${fileNames}` : item.text
  }
  if (item.kind === 'assistant') return item.text
  if (item.kind === 'data') {
    return [item.label, item.summary, item.badge, item.meta, item.detail].filter(Boolean).join('\n')
  }
  if (item.kind === 'notice') return item.text
  return ''
}

export interface MatchSnippet {
  before: string
  match: string
  after: string
}

export function buildMatchSnippet(text: string, query: string, radius = 32): MatchSnippet {
  const clean = text.replace(/\s+/g, ' ').trim()
  const needle = query.trim().toLowerCase()
  if (!needle) return { before: clean.slice(0, radius * 2), match: '', after: '' }
  const idx = clean.toLowerCase().indexOf(needle)
  if (idx === -1) return { before: clean.slice(0, radius * 2), match: '', after: '' }
  const start = Math.max(0, idx - radius)
  const end = Math.min(clean.length, idx + needle.length + radius)
  return {
    before: (start > 0 ? '…' : '') + clean.slice(start, idx),
    match: clean.slice(idx, idx + needle.length),
    after: clean.slice(idx + needle.length, end) + (end < clean.length ? '…' : '')
  }
}

export interface SearchMatch {
  msgKey: string
  entryIndex: number
  role: BookmarkRole
  label: string
  snippet: MatchSnippet
  matchCount: number
  timestamp: string | null
}

/** Searches ALL display entries in the session (including entries outside the 300-item DOM window). */
export function searchEntries(entries: DisplayEntry[], rawQuery: string): SearchMatch[] {
  const needle = rawQuery.trim().toLowerCase()
  if (!needle) return []
  const matches: SearchMatch[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    const text = extractEntrySearchText(entry)
    if (!text) continue
    const lower = text.toLowerCase()
    let pos = lower.indexOf(needle)
    if (pos === -1) continue
    let count = 0
    while (pos !== -1) {
      count += 1
      pos = lower.indexOf(needle, pos + needle.length)
    }
    matches.push({
      msgKey: entry.msgKey,
      entryIndex: i,
      role: entryRole(entry),
      label: entryLabel(entry),
      snippet: buildMatchSnippet(text, rawQuery),
      matchCount: count,
      timestamp: entryTimestamp(entry)
    })
  }
  return matches
}

export interface HighlightSegment {
  text: string
  hit: boolean
}

export function splitHighlightSegments(text: string, rawQuery: string): HighlightSegment[] {
  const needle = rawQuery.trim().toLowerCase()
  if (!needle || !text) return [{ text, hit: false }]
  const lower = text.toLowerCase()
  const segments: HighlightSegment[] = []
  let cursor = 0
  let idx = lower.indexOf(needle, cursor)
  if (idx === -1) return [{ text, hit: false }]
  while (idx !== -1) {
    if (idx > cursor) segments.push({ text: text.slice(cursor, idx), hit: false })
    segments.push({ text: text.slice(idx, idx + needle.length), hit: true })
    cursor = idx + needle.length
    idx = lower.indexOf(needle, cursor)
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), hit: false })
  return segments
}

/* -------------------------------------------------------------------------- */
/* dsh-style send-message outline                                             */
/* -------------------------------------------------------------------------- */

export interface SendNode {
  /** 1-based sequence number across all user-sent messages in this session. */
  ordinal: number
  msgKey: string
  entryIndex: number
  preview: string
  timestamp: string | null
  bookmarked: boolean
  soft: boolean
  hasAttachments: boolean
}

/** Extracts user-sent message nodes in chronological order (system cards already separated). */
export function extractSendNodes(entries: DisplayEntry[], bookmarkedKeys?: ReadonlySet<string>): SendNode[] {
  const nodes: SendNode[] = []
  let ordinal = 0
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (entry.kind !== 'item' || entry.item.kind !== 'user') continue
    ordinal += 1
    const item = entry.item
    nodes.push({
      ordinal,
      msgKey: entry.msgKey,
      entryIndex: i,
      preview: entryPreview(entry, 120),
      timestamp: item.timestamp || null,
      bookmarked: !!bookmarkedKeys?.has(entry.msgKey),
      soft: !!item.soft,
      hasAttachments: !!(item.images?.length || item.files?.length)
    })
  }
  return nodes
}

export function filterSendNodes(nodes: SendNode[], rawQuery: string, onlyBookmarked = false): SendNode[] {
  const needle = rawQuery.trim().toLowerCase()
  return nodes.filter((node) => {
    if (onlyBookmarked && !node.bookmarked) return false
    if (!needle) return true
    return node.preview.toLowerCase().includes(needle) || `#${node.ordinal}`.includes(needle)
  })
}

/* -------------------------------------------------------------------------- */
/* Bookmarks persistence & resolution                                         */
/* -------------------------------------------------------------------------- */

export function buildBookmarkFromEntry(entry: DisplayEntry, now: number = Date.now()): MessageBookmark {
  return {
    msgKey: entry.msgKey,
    role: entryRole(entry),
    preview: entryPreview(entry, 120),
    label: entryLabel(entry),
    timestamp: entryTimestamp(entry),
    bookmarkedAt: now
  }
}

export function toggleSessionBookmark(
  store: BookmarksBySession,
  sessionId: string,
  bookmark: MessageBookmark
): { next: BookmarksBySession; added: boolean } {
  const current = store[sessionId] || []
  const exists = current.some((b) => b.msgKey === bookmark.msgKey)
  if (exists) {
    const filtered = current.filter((b) => b.msgKey !== bookmark.msgKey)
    const next = { ...store }
    if (filtered.length) next[sessionId] = filtered
    else delete next[sessionId]
    return { next, added: false }
  }
  return {
    next: { ...store, [sessionId]: [...current, bookmark] },
    added: true
  }
}

export function removeSessionBookmark(
  store: BookmarksBySession,
  sessionId: string,
  msgKey: string
): BookmarksBySession {
  const current = store[sessionId]
  if (!current || !current.some((b) => b.msgKey === msgKey)) return store
  const filtered = current.filter((b) => b.msgKey !== msgKey)
  const next = { ...store }
  if (filtered.length) next[sessionId] = filtered
  else delete next[sessionId]
  return next
}

const VALID_ROLES = new Set<BookmarkRole>(['user', 'assistant', 'data', 'activity', 'notice'])

export function normalizeBookmarksStore(raw: unknown): BookmarksBySession {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: BookmarksBySession = {}
  for (const [sid, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!sid || !Array.isArray(list)) continue
    const seen = new Set<string>()
    const clean: MessageBookmark[] = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const r = item as Record<string, unknown>
      const msgKey = typeof r.msgKey === 'string' && r.msgKey ? r.msgKey : null
      if (!msgKey || seen.has(msgKey)) continue
      seen.add(msgKey)
      const role = VALID_ROLES.has(r.role as BookmarkRole) ? (r.role as BookmarkRole) : 'assistant'
      clean.push({
        msgKey,
        role,
        preview: typeof r.preview === 'string' ? r.preview.slice(0, 140) : '',
        ...(typeof r.label === 'string' && r.label ? { label: r.label.slice(0, 40) } : {}),
        timestamp: typeof r.timestamp === 'string' ? r.timestamp : null,
        bookmarkedAt: typeof r.bookmarkedAt === 'number' && Number.isFinite(r.bookmarkedAt) ? r.bookmarkedAt : 0
      })
    }
    if (clean.length) out[sid] = clean
  }
  return out
}

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length
  return str.length * 2
}

/** Ensures the persisted bookmark map never exceeds the host's per-key byte budget. */
export function pruneBookmarksStore(
  store: BookmarksBySession,
  activeSessionId?: string | null,
  maxBytes: number = MAX_BOOKMARKS_BYTES
): BookmarksBySession {
  const copy: BookmarksBySession = {}
  for (const [sid, list] of Object.entries(store)) {
    if (list.length) copy[sid] = list.slice()
  }
  if (utf8ByteLength(JSON.stringify(copy)) <= maxBytes) return copy

  // Drop oldest bookmarks from non-active sessions first, then active session if still over budget.
  const ranked: Array<{ sid: string; msgKey: string; priority: number; at: number }> = []
  for (const [sid, list] of Object.entries(copy)) {
    const priority = sid === activeSessionId ? 1 : 0
    for (const b of list) {
      ranked.push({ sid, msgKey: b.msgKey, priority, at: b.bookmarkedAt || 0 })
    }
  }
  ranked.sort((a, b) => a.priority - b.priority || a.at - b.at)
  for (const victim of ranked) {
    const list = copy[victim.sid]
    if (!list) continue
    const next = list.filter((b) => b.msgKey !== victim.msgKey)
    if (next.length) copy[victim.sid] = next
    else delete copy[victim.sid]
    if (utf8ByteLength(JSON.stringify(copy)) <= maxBytes) break
  }
  return copy
}

export interface ResolvedBookmark extends MessageBookmark {
  /** Position in the full `displayEntries` array, or -1 if absent from current history. */
  entryIndex: number
  present: boolean
}

export function resolveSessionBookmarks(
  bookmarks: MessageBookmark[],
  entries: DisplayEntry[]
): ResolvedBookmark[] {
  const indexByKey = new Map<string, number>()
  entries.forEach((e, idx) => indexByKey.set(e.msgKey, idx))
  return bookmarks
    .map((bm) => {
      const idx = indexByKey.get(bm.msgKey)
      if (idx == null) {
        return { ...bm, entryIndex: -1, present: false }
      }
      const entry = entries[idx]
      return {
        ...bm,
        role: entryRole(entry),
        label: entryLabel(entry),
        preview: entryPreview(entry, 120) || bm.preview,
        timestamp: entryTimestamp(entry) || bm.timestamp || null,
        entryIndex: idx,
        present: true
      }
    })
    .sort((a, b) => {
      if (a.present && b.present) return a.entryIndex - b.entryIndex
      if (a.present !== b.present) return a.present ? -1 : 1
      return (b.bookmarkedAt || 0) - (a.bookmarkedAt || 0)
    })
}
