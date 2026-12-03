import { describe, expect, it, vi } from 'vitest'
import { handleScopedSelectAll, isEditableElement } from '../../components/ChatView'
import { createBookmarksPersistence } from '../bookmarks-store'
import { createChatModel, groupChatItems, type DisplayEntry } from '../chat-model'
import {
  BOOKMARKS_STORAGE_KEY,
  buildBookmarkFromEntry,
  buildMatchSnippet,
  computePreservedScrollTop,
  DEFAULT_VISIBLE_MESSAGES,
  expandWindowForIndex,
  expandWindowOlder,
  extractSendNodes,
  filterSendNodes,
  formatMsgTime,
  initialWindowStart,
  JUMP_CONTEXT_BEFORE,
  LOAD_OLDER_BATCH,
  normalizeBookmarksStore,
  pruneBookmarksStore,
  reconcileWindowStart,
  removeSessionBookmark,
  resolveSessionBookmarks,
  searchEntries,
  splitHighlightSegments,
  toggleSessionBookmark
} from '../chat-nav'
import type { BookmarksBySession, SeHostBridge } from '../types'

function buildEntriesFromHistory(messages: any[]): DisplayEntry[] {
  const model = createChatModel()
  model.loadHistory(messages)
  return groupChatItems(model.snapshot().items)
}

describe('stable message identity & timestamps', () => {
  it('assigns identical msgKeys across reloads and distinguishes duplicate texts', () => {
    const raw = [
      { role: 'user', content: '[2026-12-03T10:01:00.000+08:00] 继续' },
      { role: 'assistant', content: '好的，第一步已完成', tool_calls: ['call_1'] },
      { role: 'tool', content: '[tool timing: duration=12ms] ok', tool_data: { id: 'call_1', name: 'bash', input: '{"command":"ls"}' } },
      { role: 'user', content: '[2026-12-03T10:05:00.000+08:00] 继续' },
      { role: 'system', content: '[proactive-digest] 早报\nItems:\n- 任务收官 (s1): <untrusted-window-signal>done</untrusted-window-signal>' }
    ]

    const first = buildEntriesFromHistory(raw)
    const second = buildEntriesFromHistory(raw)
    expect(first.map((e) => e.msgKey)).toEqual(second.map((e) => e.msgKey))

    const userKeys = first.filter((e) => e.kind === 'item' && e.item.kind === 'user').map((e) => e.msgKey)
    expect(userKeys).toHaveLength(2)
    expect(userKeys[0]).not.toBe(userKeys[1])
    expect(userKeys[0].endsWith(':0')).toBe(true)
    expect(userKeys[1].endsWith(':1')).toBe(true)

    // Tool activity group keys off callId when present
    const act = first.find((e) => e.kind === 'activity')
    expect(act?.msgKey).toBe('act:call:call_1:0')

    // User ISO timestamp prefix is extracted and preserved
    const firstUser = first[0]
    expect(firstUser.kind === 'item' && firstUser.item.timestamp).toBe('2026-12-03T10:01:00.000+08:00')
  })

  it('matches live addUser msgKey with subsequent loadHistory msgKey', () => {
    const model = createChatModel()
    model.addUser('帮我检查分页逻辑')
    const liveKey = groupChatItems(model.snapshot().items)[0].msgKey

    model.loadHistory([{ role: 'user', content: '[2026-12-03T10:20:00+08:00] 帮我检查分页逻辑' }])
    const historyKey = groupChatItems(model.snapshot().items)[0].msgKey

    expect(historyKey).toBe(liveKey)
  })
})

describe('300-message pagination window & scroll anchor math', () => {
  it('defaults to the latest 300 entries and handles boundaries', () => {
    expect(DEFAULT_VISIBLE_MESSAGES).toBe(300)
    expect(initialWindowStart(0)).toBe(0)
    expect(initialWindowStart(120)).toBe(0)
    expect(initialWindowStart(300)).toBe(0)
    expect(initialWindowStart(301)).toBe(1)
    expect(initialWindowStart(1000)).toBe(700)
  })

  it('keeps windowStart anchored on live bottom appends and clamps on rewind/clear', () => {
    expect(reconcileWindowStart(null, 0)).toBeNull()
    expect(reconcileWindowStart(null, 800)).toBe(500)
    // Live messages appended at the bottom must not shift the top anchor
    expect(reconcileWindowStart(500, 805)).toBe(500)
    expect(reconcileWindowStart(200, 820)).toBe(200)
    // Rewind/clear shrinking below prevStart resets cleanly
    expect(reconcileWindowStart(500, 40)).toBe(0)
    expect(reconcileWindowStart(500, 0)).toBeNull()
  })

  it('expands upward in batches and expands on-demand for earlier jump targets', () => {
    expect(expandWindowOlder(500, LOAD_OLDER_BATCH)).toBe(350)
    expect(expandWindowOlder(80, LOAD_OLDER_BATCH)).toBe(0)
    expect(expandWindowOlder(0, LOAD_OLDER_BATCH)).toBe(0)

    // Target already inside rendered window: do not move start
    expect(expandWindowForIndex(500, 520, JUMP_CONTEXT_BEFORE)).toBe(500)
    expect(expandWindowForIndex(500, 500, JUMP_CONTEXT_BEFORE)).toBe(500)
    // Target earlier than rendered window: include contextBefore preceding messages
    expect(expandWindowForIndex(500, 120, JUMP_CONTEXT_BEFORE)).toBe(100)
    expect(expandWindowForIndex(500, 8, JUMP_CONTEXT_BEFORE)).toBe(0)
  })

  it('restores exact scrollTop using top element anchor or height delta fallback', () => {
    // Anchor element shifted down by 2400px after prepending older messages
    expect(
      computePreservedScrollTop(
        { prevScrollHeight: 4000, prevScrollTop: 80, anchorKey: 'user:abc:0', anchorTopDelta: 24 },
        { scrollHeight: 6500, scrollTop: 80, currentAnchorTopDelta: 2424 }
      )
    ).toBe(2480)

    // Fallback when anchor DOM element is unavailable: uses scrollHeight delta
    expect(
      computePreservedScrollTop(
        { prevScrollHeight: 4000, prevScrollTop: 80 },
        { scrollHeight: 6500, scrollTop: 80 }
      )
    ).toBe(2580)
  })
})

describe('full-session message search & highlight segments', () => {
  it('searches user, assistant, folded system cards and tool summaries beyond the 300-item window', () => {
    const raw: any[] = [
      { role: 'user', content: '[2026-12-03T08:00:00+08:00] 排查 SigLIP2 向量检索慢的问题' },
      { role: 'assistant', content: '正在检查索引与查询日志', tool_calls: ['c_grep'] },
      {
        role: 'tool',
        content: '[tool timing: duration=5ms] found siglip2_index.rs',
        tool_data: { id: 'c_grep', name: 'agentgrep', input: '{"query":"siglip2"}' }
      },
      {
        role: 'system',
        content:
          '[proactive-digest] 向量化进度汇总\nItems:\n- 商品库 (s1): <untrusted-window-signal>SigLIP2 全量完成</untrusted-window-signal>'
      }
    ]
    // Pad 400 more turns so the hits above fall outside the default recent-300 DOM slice
    for (let i = 0; i < 200; i += 1) {
      raw.push({ role: 'user', content: `普通轮次 ${i}` })
      raw.push({ role: 'assistant', content: `普通回复 ${i}` })
    }

    const entries = buildEntriesFromHistory(raw)
    expect(entries.length).toBeGreaterThan(400)
    const start = initialWindowStart(entries.length)
    expect(start).toBeGreaterThan(100)

    const hits = searchEntries(entries, 'siglip2')
    expect(hits).toHaveLength(3)
    expect(hits.map((h) => h.role)).toEqual(['user', 'activity', 'data'])
    // All 3 hits are outside the initial 300-item window, and jump expansion brings them in
    expect(hits.every((h) => h.entryIndex < start)).toBe(true)
    expect(expandWindowForIndex(start, hits[0].entryIndex)).toBe(0)
  })

  it('builds readable snippets and case-preserving highlight segments', () => {
    const snip = buildMatchSnippet('这是一段很长的前置内容用于测试截断效果，关键目标词 QinBoard 在中间位置，后面还有很长一段后缀说明文字。', 'qinboard', 10)
    expect(snip.match).toBe('QinBoard')
    expect(snip.before.startsWith('…')).toBe(true)
    expect(snip.after.endsWith('…')).toBe(true)

    const segs = splitHighlightSegments('Hello QinBoard and qinboard!', 'QINBOARD')
    expect(segs).toEqual([
      { text: 'Hello ', hit: false },
      { text: 'QinBoard', hit: true },
      { text: ' and ', hit: false },
      { text: 'qinboard', hit: true },
      { text: '!', hit: false }
    ])
  })
})

describe('dsh-style send-message outline', () => {
  it('extracts only user-sent nodes in order, excluding injected system cards, and reflects bookmarks', () => {
    const entries = buildEntriesFromHistory([
      { role: 'user', content: '[2026-12-03T09:00:00+08:00] 第一条问题' },
      { role: 'assistant', content: '第一条回答' },
      { role: 'user', content: '[window-turn-complete] ape [session:s1] · outcome=completed · turn=1\nTask: done' },
      { role: 'user', content: '[restart-recovery] A server restart interrupted you (automatic resume 1/3).' },
      { role: 'user', content: '[2026-12-03T09:15:00+08:00] 第二条问题：检查缓存' }
    ])

    const secondUser = entries.find((e) => e.kind === 'item' && e.item.kind === 'user' && e.item.text.includes('第二条'))!
    const nodes = extractSendNodes(entries, new Set([secondUser.msgKey]))

    expect(nodes).toHaveLength(2)
    expect(nodes[0]).toMatchObject({ ordinal: 1, preview: '第一条问题', timestamp: '2026-12-03T09:00:00+08:00', bookmarked: false })
    expect(nodes[1]).toMatchObject({ ordinal: 2, preview: '第二条问题：检查缓存', timestamp: '2026-12-03T09:15:00+08:00', bookmarked: true })

    expect(filterSendNodes(nodes, '缓存')).toHaveLength(1)
    expect(filterSendNodes(nodes, '#1')).toHaveLength(1)
    expect(filterSendNodes(nodes, '', true).map((n) => n.ordinal)).toEqual([2])
  })
})

describe('bookmarks persistence, conflict retry & resolution', () => {
  it('toggles, removes, resolves in conversation order and prunes within byte budget', () => {
    const entries = buildEntriesFromHistory([
      { role: 'user', content: '[2026-12-03T09:00:00+08:00] 问题 A' },
      { role: 'assistant', content: '回答 A' },
      { role: 'user', content: '[2026-12-03T09:10:00+08:00] 问题 B' }
    ])

    let store: BookmarksBySession = {}
    const bmB = buildBookmarkFromEntry(entries[2], 100)
    const bmA = buildBookmarkFromEntry(entries[0], 200)
    let res = toggleSessionBookmark(store, 'ses-1', bmB)
    expect(res.added).toBe(true)
    store = toggleSessionBookmark(res.next, 'ses-1', bmA).next

    // Resolved bookmarks sort by conversation position (A before B) even though B was bookmarked first
    const resolved = resolveSessionBookmarks(
      [...store['ses-1'], { msgKey: 'gone:1', role: 'user', preview: '已撤回', bookmarkedAt: 300 }],
      entries
    )
    expect(resolved.map((r) => [r.preview, r.present, r.entryIndex])).toEqual([
      ['问题 A', true, 0],
      ['问题 B', true, 2],
      ['已撤回', false, -1]
    ])

    // Toggle again cancels bookmark; removing last cleans up session key
    const offA = toggleSessionBookmark(store, 'ses-1', bmA)
    expect(offA.added).toBe(false)
    const empty = removeSessionBookmark(offA.next, 'ses-1', bmB.msgKey)
    expect(empty['ses-1']).toBeUndefined()

    // Byte budget pruning drops oldest non-active sessions first
    const large: BookmarksBySession = {
      'old-ses': Array.from({ length: 20 }, (_, i) => ({
        msgKey: `u:${i}`,
        role: 'user',
        preview: 'x'.repeat(100),
        bookmarkedAt: i
      })),
      'active-ses': [{ msgKey: 'u:keep', role: 'user', preview: '保留', bookmarkedAt: 999 }]
    }
    const pruned = pruneBookmarksStore(large, 'active-ses', 600)
    expect(pruned['active-ses']).toHaveLength(1)
    expect(JSON.stringify(pruned).length).toBeLessThanOrEqual(600)
  })

  it('persists to se.storage and merges cleanly on revision conflict', async () => {
    let remoteRev = 1
    let remoteVal: unknown = {
      'ses-other': [{ msgKey: 'u:other:0', role: 'user', preview: '其他会话', bookmarkedAt: 10 }]
    }
    let failNextSet = false

    const storage: SeHostBridge['storage'] = {
      get: vi.fn(async ({ key }) => {
        expect(key).toBe(BOOKMARKS_STORAGE_KEY)
        return { revision: remoteRev, value: remoteVal }
      }),
      set: vi.fn(async ({ value, expectedRevision }) => {
        if (failNextSet || expectedRevision !== remoteRev) {
          failNextSet = false
          throw new Error('revision conflict')
        }
        remoteRev += 1
        remoteVal = value
        return { revision: remoteRev }
      })
    }

    const persist = createBookmarksPersistence({ storage }, () => 'req-1')
    const loaded = await persist.load()
    expect(loaded['ses-other']).toHaveLength(1)

    // Simulate another tab updating ses-other before we save ses-current
    remoteRev = 2
    remoteVal = {
      'ses-other': [
        { msgKey: 'u:other:0', role: 'user', preview: '其他会话', bookmarkedAt: 10 },
        { msgKey: 'u:other:1', role: 'assistant', preview: '并发新增', bookmarkedAt: 20 }
      ]
    }
    failNextSet = true

    const merged = await persist.save(
      {
        ...loaded,
        'ses-current': [{ msgKey: 'u:cur:0', role: 'user', preview: '当前会话标记', bookmarkedAt: 30 }]
      },
      'ses-current'
    )

    expect(merged['ses-other']).toHaveLength(2)
    expect(merged['ses-current']).toHaveLength(1)
    expect(normalizeBookmarksStore(remoteVal)['ses-current']).toHaveLength(1)
    expect(normalizeBookmarksStore(remoteVal)['ses-other']).toHaveLength(2)
  })

  it('formats message timestamps cleanly for same-day and cross-day', () => {
    const now = new Date(2026, 11, 3, 12, 0, 0).getTime()
    const sameDay = new Date(2026, 11, 3, 9, 5, 0).getTime()
    const prevDay = new Date(2026, 11, 2, 18, 30, 0).getTime()
    const prevYear = new Date(2025, 4, 1, 7, 8, 0).getTime()

    expect(formatMsgTime(sameDay, now)).toBe('09:05')
    expect(formatMsgTime(prevDay, now)).toBe('12-02 18:30')
    expect(formatMsgTime(prevYear, now)).toBe('2025-05-01 07:08')
    expect(formatMsgTime(null, now)).toBe('')
  })
})

describe('scoped Cmd/Ctrl+A transcript select-all', () => {
  const mkEvent = (overrides: Record<string, unknown> = {}) => ({
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    key: 'a',
    target: { tagName: 'DIV', closest: () => null },
    preventDefault: vi.fn(),
    ...overrides
  })

  it('selects only the transcript container and prevents default when focus is non-editable', () => {
    const container = { tagName: 'DIV' } as unknown as HTMLElement
    const removeAllRanges = vi.fn()
    const selectAllChildren = vi.fn()
    const e = mkEvent()

    const handled = handleScopedSelectAll(e, container, {
      activeElement: container,
      getSelection: () => ({ removeAllRanges, selectAllChildren })
    })

    expect(handled).toBe(true)
    expect(e.preventDefault).toHaveBeenCalledTimes(1)
    expect(removeAllRanges).toHaveBeenCalledTimes(1)
    expect(selectAllChildren).toHaveBeenCalledWith(container)
  })

  it('does not intercept Cmd/Ctrl+A inside input, textarea, contentEditable, aside or open preview', () => {
    const container = { tagName: 'DIV' } as unknown as HTMLElement
    const selectAllChildren = vi.fn()
    const getSelection = () => ({ removeAllRanges: vi.fn(), selectAllChildren })

    expect(isEditableElement({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isEditableElement({ tagName: 'INPUT' })).toBe(true)
    expect(isEditableElement({ tagName: 'DIV', isContentEditable: true })).toBe(true)
    expect(isEditableElement({ tagName: 'DIV', closest: () => null })).toBe(false)

    // Inside composer textarea
    const e1 = mkEvent({ target: { tagName: 'TEXTAREA', closest: () => null } })
    expect(handleScopedSelectAll(e1, container, { activeElement: e1.target, getSelection })).toBe(false)
    expect(e1.preventDefault).not.toHaveBeenCalled()

    // Inside search input
    const e2 = mkEvent({ ctrlKey: true, metaKey: false, target: { tagName: 'INPUT', closest: () => null } })
    expect(handleScopedSelectAll(e2, container, { activeElement: e2.target, getSelection })).toBe(false)

    // Inside contentEditable
    const e3 = mkEvent({ target: { tagName: 'DIV', isContentEditable: true, closest: () => null } })
    expect(handleScopedSelectAll(e3, container, { activeElement: e3.target, getSelection })).toBe(false)

    // Inside SidePanel <aside>
    const e4 = mkEvent({ target: { tagName: 'DIV', closest: (s: string) => (s === 'aside' ? {} : null) } })
    expect(handleScopedSelectAll(e4, container, { activeElement: e4.target, getSelection })).toBe(false)

    // Blocked when preview sheet or lightbox is open
    const e5 = mkEvent()
    expect(handleScopedSelectAll(e5, container, { blocked: true, activeElement: container, getSelection })).toBe(false)
    expect(selectAllChildren).not.toHaveBeenCalled()
  })
})
