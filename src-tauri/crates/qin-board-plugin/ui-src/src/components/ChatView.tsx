import * as Popover from '@radix-ui/react-popover'
import {
  Activity,
  ArrowDown,
  ArrowLeft,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  CornerUpLeft,
  Folder,
  List,
  ListTree,
  Loader2,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  MoveHorizontal,
  PanelRight,
  RotateCcw,
  Search,
  Settings2,
  ShieldAlert,
  Sparkles,
  Terminal,
  X
} from 'lucide-react'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isCommander } from '@qb/core/board-model'
import { type ChatState, groupChatItems } from '@qb/core/chat-model'
import {
  buildBookmarkFromEntry,
  computePreservedScrollTop,
  DEFAULT_VISIBLE_MESSAGES,
  expandWindowForIndex,
  expandWindowOlder,
  extractSendNodes,
  formatMsgTime,
  initialWindowStart,
  JUMP_CONTEXT_BEFORE,
  LOAD_OLDER_BATCH,
  reconcileWindowStart,
  resolveSessionBookmarks,
  type ScrollPrependAnchor,
  searchEntries
} from '@qb/core/chat-nav'
import { type FilesApi, relativeToRoot } from '@qb/core/files'
import { computeOrgSummary, type OrgTopologyState } from '@qb/core/org-store'
import { isRemoteProxyLocation } from '@qb/core/transport'
import type {
  AskAnswerPayload,
  BoardSession,
  ChatItem,
  ChatWidth,
  MessageBookmark,
  ModelRouteInfo,
  OrgTopologyNode,
  PermissionMode,
  ResolveOrgActionRequest,
  SendPayload,
  SlashCatalogItem,
  TodoItem
} from '@qb/core/types'
import { triggerCopyResumeCommand } from '@qb/core/resume-command'
import { basename, cn, errorMessage, stateInfo } from '@qb/core/utils'
import { CopyResumeButton } from './CopyResumeButton'
import { NodeInspectDrawer } from './NodeInspectDrawer'
import { OrgCapsule } from './OrgCapsule'
import { AskCard } from './ai/AskCard'
import { ChainOfThought } from './ai/ChainOfThought'
import { MessageItem, SilentPatrolGroup } from './ai/MessageItem'
import { ExternalUrlContext, FileLinkContext, FileRevealContext, WorkspaceImageContext } from './ai/MarkdownRenderer'
import { MediaLightboxContext, MediaLightboxModal, type MediaLightboxTarget } from './ai/MediaLightbox'
import { PromptComposer } from './ai/PromptComposer'
import { FilePreviewSheet, type PanelTab, type PreviewTarget, SidePanel } from './SidePanel'

const COLUMN_CLASS: Record<ChatWidth, string> = {
  normal: 'max-w-3xl',
  wide: 'max-w-5xl',
  full: 'max-w-none'
}
const NEXT_WIDTH: Record<ChatWidth, ChatWidth> = { normal: 'wide', wide: 'full', full: 'normal' }
const WIDTH_LABEL: Record<ChatWidth, string> = { normal: '标准宽度', wide: '加宽', full: '铺满' }

/** Plain Markdown transcript of user/assistant turns (tool traffic omitted). */
export function transcriptMarkdown(title: string, items: ChatItem[]): string {
  const parts = [`# ${title}`]
  for (const it of items) {
    if (it.kind === 'user' && it.text.trim()) parts.push(`## 用户\n\n${it.text.trim()}`)
    else if (it.kind === 'assistant' && it.text.trim()) parts.push(`## 助手\n\n${it.text.trim()}`)
  }
  return `${parts.join('\n\n')}\n`
}

function findMsgElement(container: HTMLElement, msgKey: string): HTMLElement | null {
  const nodes = container.querySelectorAll<HTMLElement>('[data-msg-key]')
  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i].getAttribute('data-msg-key') === msgKey) return nodes[i]
  }
  return null
}

function captureFirstVisibleAnchor(container: HTMLElement): ScrollPrependAnchor {
  const base: ScrollPrependAnchor = {
    prevScrollHeight: container.scrollHeight,
    prevScrollTop: container.scrollTop
  }
  const cRect = container.getBoundingClientRect()
  const nodes = container.querySelectorAll<HTMLElement>('[data-msg-key]')
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i]
    const rect = el.getBoundingClientRect()
    if (rect.bottom >= cRect.top) {
      base.anchorKey = el.getAttribute('data-msg-key')
      base.anchorTopDelta = rect.top - cRect.top
      break
    }
  }
  return base
}

/** True when `node` is inside an editable form control or contentEditable host. */
export function isEditableElement(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const el = node as {
    tagName?: string
    isContentEditable?: boolean
    getAttribute?: (name: string) => string | null
    closest?: (selector: string) => unknown
  }
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  if (typeof el.getAttribute === 'function') {
    const ce = el.getAttribute('contenteditable')
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true
  }
  if (typeof el.closest === 'function') {
    if (el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')) {
      return true
    }
  }
  return false
}

/**
 * Handles `Cmd/Ctrl+A` inside the chat transcript so Select All stays scoped to
 * conversation messages instead of spilling into header/composer or host chrome.
 * Returns `true` when intercepted.
 */
export function handleScopedSelectAll(
  e: {
    metaKey: boolean
    ctrlKey: boolean
    shiftKey: boolean
    altKey: boolean
    key: string
    target: unknown
    preventDefault: () => void
  },
  container: HTMLElement | null,
  opts?: {
    blocked?: boolean
    activeElement?: unknown
    getSelection?: () => { removeAllRanges?: () => void; selectAllChildren: (node: Node) => void } | null
  }
): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'a') {
    return false
  }
  if (opts?.blocked || !container) return false
  const active = opts?.activeElement ?? (typeof document !== 'undefined' ? document.activeElement : null)
  if (isEditableElement(e.target) || isEditableElement(active)) return false
  // Let SidePanel keep its own focus/selection if user is interacting inside `<aside>`.
  const inAside = (n: unknown) =>
    !!(n && typeof (n as { closest?: (s: string) => unknown }).closest === 'function' && (n as { closest: (s: string) => unknown }).closest('aside'))
  if (inAside(e.target) || inAside(active)) return false

  e.preventDefault()
  const sel = opts?.getSelection ? opts.getSelection() : typeof window !== 'undefined' ? window.getSelection() : null
  if (sel) {
    sel.removeAllRanges?.()
    sel.selectAllChildren(container)
  }
  return true
}

const SEARCH_ROLE_TAG: Record<string, string> = {
  user: '用户',
  assistant: '助手',
  data: '卡片',
  activity: '工具',
  notice: '通知'
}

export function ChatView({
  meta,
  chatState,
  linkState,
  linkError,
  compactHeader = false,
  connTone,
  connLabel,
  onBack,
  models,
  routes,
  permissionMode,
  skills,
  commands,
  todos,
  todoError,
  todoOpen,
  panelTab,
  panelWidth,
  chatWidth,
  filesApi,
  fsRev,
  bookmarks,
  onToggleBookmark,
  onRemoveBookmark,
  parentSession,
  onToggleTodo,
  onPanelTab,
  onPanelWidth,
  onChatWidth,
  onReferencePath,
  onOpenParent,
  onOpenCommanderSettings,
  onSend,
  onStop,
  onCancelSoftInterrupts,
  onSendPendingSoft,
  onWithdrawPendingSoft,
  onRewind,
  onUndoRewind,
  onNotice,
  onRespondPermission,
  onRespondAsk,
  onSelectModel,
  onSelectEffort,
  onTogglePermission,
  onCompact,
  onClear,
  onRename,
  canUndoRewind = false,
  externalDraft = null,
  orgState,
  onResyncOrg,
  onResolveOrgAction,
  onPeekOrgNode,
  onLoadOrgNodeTodos,
  onSteerOrgNode,
  onAbortOrgNode,
  onSwitchToOrgNode
}: {
  meta: BoardSession
  chatState: ChatState
  linkState: 'idle' | 'attaching' | 'ready' | 'error'
  linkError: string | null
  compactHeader?: boolean
  connTone?: string
  connLabel?: string
  onBack?: () => void
  models: string[]
  routes: ModelRouteInfo[]
  permissionMode: PermissionMode
  skills: SlashCatalogItem[]
  commands: SlashCatalogItem[]
  todos: TodoItem[] | null
  todoError: string | null
  todoOpen: boolean
  panelTab: PanelTab
  panelWidth: number
  chatWidth: ChatWidth
  filesApi: FilesApi | null
  fsRev: number
  bookmarks: MessageBookmark[]
  onToggleBookmark: (bookmark: MessageBookmark) => void
  onRemoveBookmark: (msgKey: string) => void
  parentSession: BoardSession | null
  onToggleTodo: () => void
  onPanelTab: (tab: PanelTab) => void
  onPanelWidth: (width: number) => void
  onChatWidth: (width: ChatWidth) => void
  onReferencePath: (path: string) => void
  onOpenParent: (parent: BoardSession) => void
  onOpenCommanderSettings: () => void
  onSend: (payload: SendPayload) => void
  onStop: () => void
  onCancelSoftInterrupts: () => void
  onSendPendingSoft?: (itemId: number) => void
  onWithdrawPendingSoft?: (itemId: number) => void
  onRewind: (historyIndex: number, text: string) => void
  onUndoRewind: () => void
  onNotice: (message: string) => void
  onRespondPermission: (requestId: string, decision: 'allow_once' | 'allow_always' | 'deny') => void
  onRespondAsk: (requestId: string, answers: AskAnswerPayload[], cancelled: boolean) => void
  onSelectModel: (model: string) => void
  onSelectEffort: (effort: string) => void
  onTogglePermission: (mode: PermissionMode) => void
  onCompact: () => void
  onClear: () => void
  onRename: () => void
  canUndoRewind?: boolean
  externalDraft?: import('@qb/core/types').ExternalDraft | null
  orgState?: OrgTopologyState | null
  onResyncOrg?: () => void
  onResolveOrgAction?: (req: ResolveOrgActionRequest) => Promise<void>
  onPeekOrgNode?: (sessionId: string, limit?: number) => Promise<any[]>
  onLoadOrgNodeTodos?: (sessionId: string) => Promise<TodoItem[]>
  onSteerOrgNode?: (sessionId: string, mode: 'steer' | 'follow_up', message: string) => Promise<void>
  onAbortOrgNode?: (sessionId: string, reason?: string) => Promise<void>
  onSwitchToOrgNode?: (node: OrgTopologyNode) => void
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [follow, setFollow] = useState(true)
  const followRef = useRef(true)
  const [preview, setPreview] = useState<PreviewTarget | null>(null)
  const [inspectNodeId, setInspectNodeId] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<MediaLightboxTarget | null>(null)
  // Live width while dragging; persisted only on release to avoid a storage write per frame.
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  const [copiedAll, setCopiedAll] = useState(false)
  const [headerMoreOpen, setHeaderMoreOpen] = useState(false)

  // Pagination window (default recent 300 entries; load older upward without scroll jump)
  const [windowStart, setWindowStart] = useState<number | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const loadingOlderRef = useRef(false)
  const prependAnchorRef = useRef<ScrollPrependAnchor | null>(null)
  const initialScrollDoneRef = useRef(false)

  // Message search & jump-highlight state
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCursor, setSearchCursor] = useState(-1)
  const [searchListOpen, setSearchListOpen] = useState(false)
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null)
  const [activeNavKey, setActiveNavKey] = useState<string | null>(null)
  const [pendingJump, setPendingJump] = useState<{ msgKey: string; seq: number } | null>(null)
  const pendingJumpRef = useRef<string | null>(null)
  const jumpSeqRef = useRef(0)
  const highlightTimerRef = useRef<number | null>(null)

  const root = meta.working_dir || null
  const columnClass = COLUMN_CLASS[chatWidth] || COLUMN_CLASS.normal

  const isRemoteClient = useMemo(
    () => (typeof window !== 'undefined' ? isRemoteProxyLocation(window.location) : false),
    []
  )

  const openFileRef = useCallback(
    (path: string, line: number | null) => {
      setPreview({ path: relativeToRoot(root, path), line, mode: 'file' })
    },
    [root]
  )

  const revealLocalFile = useCallback(
    (path: string) => {
      if (!filesApi || isRemoteClient) return
      void filesApi
        .revealFile(path, root)
        .then(() => onNotice('已在 Finder 中显示'))
        .catch((err) => onNotice(`显示失败：${errorMessage(err)}`))
    },
    [filesApi, isRemoteClient, root, onNotice]
  )

  const openExternalUrl = useCallback(
    (url: string) => {
      // Remote browser / iOS opens directly on the client device; desktop Tauri uses sidecar open-url.
      if (isRemoteClient || !filesApi) {
        window.open(url, '_blank', 'noopener,noreferrer')
        return
      }
      void filesApi.openUrl(url).catch((err) => {
        onNotice(`打开链接失败：${errorMessage(err)}`)
      })
    },
    [isRemoteClient, filesApi, onNotice]
  )

  useEffect(() => {
    setPreview(null)
    setLightbox(null)
    setWindowStart(null)
    setLoadingOlder(false)
    loadingOlderRef.current = false
    prependAnchorRef.current = null
    initialScrollDoneRef.current = false
    setFollow(true)
    followRef.current = true
    setSearchOpen(false)
    setSearchQuery('')
    setSearchCursor(-1)
    setSearchListOpen(false)
    setHighlightedKey(null)
    setActiveNavKey(null)
    setPendingJump(null)
    pendingJumpRef.current = null
  }, [meta.session_id])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current != null) window.clearTimeout(highlightTimerRef.current)
    }
  }, [])

  const cmdFlag = isCommander(meta)
  const isHeadless = !!(meta.managed_headless || meta.is_headless)
  const isSub = meta.kind === 'teammate'

  const displayEntries = useMemo(() => groupChatItems(chatState.items), [chatState.items])
  const effectiveStart = reconcileWindowStart(windowStart, displayEntries.length, DEFAULT_VISIBLE_MESSAGES) ?? 0
  const visibleEntries = useMemo(() => displayEntries.slice(effectiveStart), [displayEntries, effectiveStart])

  const bookmarkedSet = useMemo(() => new Set(bookmarks.map((b) => b.msgKey)), [bookmarks])
  const resolvedBookmarks = useMemo(
    () => resolveSessionBookmarks(bookmarks, displayEntries),
    [bookmarks, displayEntries]
  )
  const sendNodes = useMemo(
    () => extractSendNodes(displayEntries, bookmarkedSet),
    [displayEntries, bookmarkedSet]
  )
  const searchMatches = useMemo(
    () => (searchOpen && searchQuery.trim() ? searchEntries(displayEntries, searchQuery) : []),
    [displayEntries, searchOpen, searchQuery]
  )
  const searchHitSet = useMemo(() => new Set(searchMatches.map((m) => m.msgKey)), [searchMatches])
  const activeSearchKey =
    searchCursor >= 0 && searchCursor < searchMatches.length ? searchMatches[searchCursor].msgKey : null

  // Lock windowStart once initial history settles or if history shrinks (rewind/clear).
  useEffect(() => {
    if (linkState === 'ready' && displayEntries.length > 0 && windowStart === null) {
      setWindowStart(initialWindowStart(displayEntries.length, DEFAULT_VISIBLE_MESSAGES))
      return
    }
    if (windowStart !== null && windowStart > displayEntries.length) {
      setWindowStart(reconcileWindowStart(windowStart, displayEntries.length, DEFAULT_VISIBLE_MESSAGES))
    }
  }, [linkState, displayEntries.length, windowStart])

  // Keep searchCursor in bounds when searchMatches updates.
  useEffect(() => {
    if (searchCursor >= searchMatches.length) {
      setSearchCursor(searchMatches.length ? searchMatches.length - 1 : -1)
    }
  }, [searchCursor, searchMatches.length])

  const pendingSoftCount = useMemo(
    () =>
      chatState.items.filter(
        (it) => it.kind === 'user' && it.soft && it.pending && it.softState !== 'stopped'
      ).length,
    [chatState.items]
  )
  const info = useMemo(() => {
    if (chatState.asks.length > 0) {
      return stateInfo('waiting_ask')
    }
    if (chatState.busy) {
      return stateInfo(chatState.status && chatState.status !== 'idle' && chatState.status !== 'attached' ? chatState.status : 'streaming')
    }
    if (chatState.bgTasks.length > 0) {
      return stateInfo('background')
    }
    if (chatState.status && chatState.status !== 'attached') {
      return stateInfo(chatState.status)
    }
    return stateInfo(meta.state)
  }, [chatState.asks.length, chatState.busy, chatState.status, chatState.bgTasks.length, meta.state])

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    followRef.current = true
    setFollow(true)
  }, [])

  // Initial scroll to bottom before enabling upward auto-load on scroll.
  useLayoutEffect(() => {
    if (initialScrollDoneRef.current) return
    if (linkState !== 'ready') return
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
    initialScrollDoneRef.current = true
  }, [linkState, displayEntries.length, meta.session_id])

  // Restore exact scroll anchor synchronously before paint when prepending older messages.
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current
    const el = scrollRef.current
    if (!anchor || !el) return
    prependAnchorRef.current = null
    let currentAnchorTopDelta: number | null = null
    if (anchor.anchorKey) {
      const anchorEl = findMsgElement(el, anchor.anchorKey)
      if (anchorEl) {
        currentAnchorTopDelta = anchorEl.getBoundingClientRect().top - el.getBoundingClientRect().top
      }
    }
    el.scrollTop = computePreservedScrollTop(anchor, {
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      currentAnchorTopDelta
    })
    window.requestAnimationFrame(() => {
      loadingOlderRef.current = false
      setLoadingOlder(false)
    })
  }, [effectiveStart])

  useEffect(() => {
    if (follow) scrollToBottom()
  }, [chatState.rev, follow, scrollToBottom])

  const loadOlder = useCallback(() => {
    const el = scrollRef.current
    if (!el || effectiveStart <= 0 || loadingOlderRef.current) return
    prependAnchorRef.current = captureFirstVisibleAnchor(el)
    loadingOlderRef.current = true
    setLoadingOlder(true)
    setWindowStart(expandWindowOlder(effectiveStart, LOAD_OLDER_BATCH))
  }, [effectiveStart])

  const onScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64
    followRef.current = nearBottom
    setFollow(nearBottom)
    if (
      initialScrollDoneRef.current &&
      !nearBottom &&
      !pendingJumpRef.current &&
      effectiveStart > 0 &&
      el.scrollTop < 120 &&
      el.scrollHeight > el.clientHeight
    ) {
      loadOlder()
    }
  }, [effectiveStart, loadOlder])

  const flashHighlight = useCallback((msgKey: string) => {
    if (highlightTimerRef.current != null) window.clearTimeout(highlightTimerRef.current)
    setHighlightedKey(null)
    window.requestAnimationFrame(() => {
      setHighlightedKey(msgKey)
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedKey(null)
        highlightTimerRef.current = null
      }, 2200)
    })
  }, [])

  const jumpToMessage = useCallback(
    (msgKey: string, opts?: { closeMobilePanel?: boolean }) => {
      const targetIdx = displayEntries.findIndex((e) => e.msgKey === msgKey)
      if (targetIdx === -1) {
        onNotice('未找到对应消息（可能已被清理或撤回）')
        return
      }
      followRef.current = false
      setFollow(false)
      prependAnchorRef.current = null
      loadingOlderRef.current = false
      setLoadingOlder(false)
      setActiveNavKey(msgKey)
      if (targetIdx < effectiveStart) {
        setWindowStart(expandWindowForIndex(effectiveStart, targetIdx, JUMP_CONTEXT_BEFORE))
      }
      jumpSeqRef.current += 1
      pendingJumpRef.current = msgKey
      setPendingJump({ msgKey, seq: jumpSeqRef.current })
      if (opts?.closeMobilePanel && todoOpen && typeof window !== 'undefined' && window.innerWidth < 768) {
        onToggleTodo()
      }
    },
    [displayEntries, effectiveStart, onNotice, todoOpen, onToggleTodo]
  )

  useEffect(() => {
    if (!pendingJump || !scrollRef.current) return
    const targetEl = findMsgElement(scrollRef.current, pendingJump.msgKey)
    if (!targetEl) return
    if (typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
    flashHighlight(pendingJump.msgKey)
    pendingJumpRef.current = null
    setPendingJump(null)
  }, [pendingJump, effectiveStart, displayEntries.length, flashHighlight])

  const openSearch = useCallback(() => {
    setSearchOpen(true)
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [])

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setSearchQuery('')
    setSearchCursor(-1)
    setSearchListOpen(false)
  }, [])

  const stepSearch = useCallback(
    (dir: -1 | 1) => {
      if (!searchMatches.length) return
      let next: number
      if (searchCursor < 0) {
        next = dir > 0 ? searchMatches.length - 1 : 0
      } else {
        next = (searchCursor + dir + searchMatches.length) % searchMatches.length
      }
      setSearchCursor(next)
      setSearchListOpen(false)
      jumpToMessage(searchMatches[next].msgKey)
    },
    [searchMatches, searchCursor, jumpToMessage]
  )

  // Cmd/Ctrl+F opens in-session message search; Cmd/Ctrl+A stays scoped to the transcript.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        if (preview || lightbox || inspectNodeId) return
        e.preventDefault()
        openSearch()
        return
      }
      handleScopedSelectAll(e, transcriptRef.current, { blocked: !!(preview || lightbox || inspectNodeId) })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openSearch, preview, lightbox, inspectNodeId])

  const workspaceImageCtx = useMemo(() => ({ root, api: filesApi }), [root, filesApi])

  const toggleSideTab = useCallback(
    (targetTab: PanelTab) => {
      if (todoOpen && panelTab === targetTab) {
        onToggleTodo()
      } else {
        onPanelTab(targetTab)
      }
    },
    [todoOpen, panelTab, onToggleTodo, onPanelTab]
  )

  const activeTodoCount = (todos || []).filter((t) => t.status === 'in_progress' || t.status === 'pending').length
  const title =
    chatState.title ||
    meta.title ||
    (cmdFlag ? 'Hub Commander' : isSub ? meta.friendly_name || '子代理' : meta.current_task || '未命名会话')

  const thinkingLabel = chatState.bgTask
    ? `${chatState.bgTask.label}${chatState.bgTask.summary ? ` · ${chatState.bgTask.summary}` : ''}`
    : chatState.phase || chatState.statusDetail || (chatState.busy ? '正在生成…' : null)

  const copyTranscript = useCallback(() => {
    const md = transcriptMarkdown(title, chatState.items)
    void navigator.clipboard
      ?.writeText(md)
      .then(() => {
        setCopiedAll(true)
        window.setTimeout(() => setCopiedAll(false), 1500)
      })
      .catch(() => onNotice('复制失败'))
  }, [title, chatState.items, onNotice])

  const effectiveDotTone = connTone === 'fail' ? 'fail' : connTone === 'wait' ? 'wait' : info.tone
  const orgSummary = useMemo(() => (orgState ? computeOrgSummary(orgState) : null), [orgState])
  const pendingOrgActions = orgSummary?.pendingActionCount || 0
  const drawerBadgeCount = pendingOrgActions > 0 ? pendingOrgActions : activeTodoCount + bookmarks.length

  return (
    <main className="flex min-h-0 flex-1 overflow-hidden">
      <section className="relative flex min-w-0 flex-1 flex-col">
        {/* Session Header: single 44px row on mobile/embedded, full toolbar on desktop */}
        {compactHeader ? (
          <header className="flex h-11 shrink-0 flex-nowrap items-center gap-1.5 border-b border-border/60 bg-card/55 px-2">
            {onBack ? (
              <button
                type="button"
                onClick={onBack}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                title="返回看板"
                aria-label="返回看板"
              >
                <ArrowLeft className="size-4" />
              </button>
            ) : null}

            <span
              className={cn(
                'inline-block size-2 shrink-0 rounded-full',
                effectiveDotTone === 'run'
                  ? 'bg-[var(--qb-run)] qb-dot-pulse'
                  : effectiveDotTone === 'wait'
                    ? 'bg-[var(--qb-wait)]'
                    : effectiveDotTone === 'done'
                      ? 'bg-primary/80'
                      : effectiveDotTone === 'fail'
                        ? 'bg-destructive'
                        : 'bg-[var(--qb-idle)]'
              )}
              title={connLabel && connTone !== 'run' ? `${connLabel} · ${info.label}` : info.label}
            />

            <h1
              className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-foreground"
              title={`${title}\n${meta.session_id}`}
            >
              {title}
            </h1>

            {parentSession ? (
              <button
                type="button"
                onClick={() => onOpenParent(parentSession)}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-primary hover:bg-primary/15"
                title="返回父会话"
                aria-label="返回父会话"
              >
                <CornerUpLeft className="size-3.5" />
              </button>
            ) : null}

            {orgState ? (
              <OrgCapsule
                state={orgState}
                open={todoOpen && panelTab === 'org'}
                compact
                onClick={() => toggleSideTab('org')}
              />
            ) : null}

            <button
              type="button"
              onClick={() => (searchOpen ? closeSearch() : openSearch())}
              className={cn(
                'inline-flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                searchOpen
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
              )}
              title="搜索消息"
              aria-label="搜索消息"
              aria-pressed={searchOpen}
            >
              <Search className="size-4" />
            </button>

            <button
              type="button"
              onClick={onToggleTodo}
              className={cn(
                'relative inline-flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                todoOpen
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
              )}
              aria-expanded={todoOpen}
              title="侧栏：拓扑 / 大纲 / 标记 / Todo / 文件 / 变更"
              aria-label="侧栏"
            >
              <PanelRight className="size-4" />
              {drawerBadgeCount > 0 ? (
                <span
                  className={cn(
                    'absolute right-0.5 top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-0.5 font-mono text-[9px] font-semibold',
                    pendingOrgActions > 0
                      ? 'bg-destructive text-destructive-foreground'
                      : 'bg-primary text-primary-foreground'
                  )}
                >
                  {drawerBadgeCount > 99 ? '99' : drawerBadgeCount}
                </span>
              ) : null}
            </button>

            <Popover.Root open={headerMoreOpen} onOpenChange={setHeaderMoreOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                  title="更多操作"
                  aria-label="更多操作"
                >
                  <MoreHorizontal className="size-4" />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  side="bottom"
                  align="end"
                  sideOffset={6}
                  className="z-50 w-44 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-xl"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setHeaderMoreOpen(false)
                      onPanelTab('outline')
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] hover:bg-secondary"
                  >
                    <span className="inline-flex items-center gap-2">
                      <ListTree className="size-3.5 text-muted-foreground" />
                      <span>发送大纲</span>
                    </span>
                    {sendNodes.length > 0 ? (
                      <span className="font-mono text-[10.5px] text-muted-foreground">{sendNodes.length}</span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setHeaderMoreOpen(false)
                      onPanelTab('bookmarks')
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] hover:bg-secondary"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Bookmark className={cn('size-3.5', bookmarks.length > 0 ? 'fill-current text-primary' : 'text-muted-foreground')} />
                      <span>已标记消息</span>
                    </span>
                    {bookmarks.length > 0 ? (
                      <span className="font-mono text-[10.5px] text-primary">{bookmarks.length}</span>
                    ) : null}
                  </button>
                  {cmdFlag ? (
                    <button
                      type="button"
                      onClick={() => {
                        setHeaderMoreOpen(false)
                        onOpenCommanderSettings()
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] hover:bg-secondary"
                    >
                      <Settings2 className="size-3.5 text-primary" />
                      <span>总控配置</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={(e) => {
                      setHeaderMoreOpen(false)
                      void triggerCopyResumeCommand(e, meta, { onNotice })
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] hover:bg-secondary"
                    aria-label="复制终端恢复命令"
                  >
                    <Terminal className="size-3.5 text-muted-foreground" />
                    <span>复制终端恢复命令</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setHeaderMoreOpen(false)
                      copyTranscript()
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] hover:bg-secondary"
                  >
                    {copiedAll ? (
                      <Check className="size-3.5 text-[var(--qb-run)]" />
                    ) : (
                      <ClipboardCopy className="size-3.5 text-muted-foreground" />
                    )}
                    <span>{copiedAll ? '已复制对话' : '复制对话'}</span>
                  </button>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          </header>
        ) : (
          <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-card/45 px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              {cmdFlag ? <Sparkles className="size-4 shrink-0 text-primary" /> : null}
              <h1 className="truncate text-[14px] font-semibold text-foreground" title={`${title}\n${meta.session_id}`}>
                {title}
              </h1>
              {isSub ? (
                <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[10.5px] text-muted-foreground">
                  子代理{meta.role ? ` · ${meta.role}` : ''}
                </span>
              ) : cmdFlag ? (
                <span className="shrink-0 rounded-full bg-primary/15 px-2 py-0.5 text-[10.5px] font-semibold text-primary">
                  主总控
                </span>
              ) : isHeadless ? (
                <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--qb-wait)_15%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--qb-wait)]">
                  无头托管
                </span>
              ) : null}
              {parentSession ? (
                <button
                  type="button"
                  onClick={() => onOpenParent(parentSession)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary/10 px-2 py-0.5 text-[11px] text-primary hover:bg-primary/20"
                >
                  <CornerUpLeft className="size-3" />
                  <span>返回父会话</span>
                </button>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              {orgState ? (
                <OrgCapsule
                  state={orgState}
                  open={todoOpen && panelTab === 'org'}
                  onClick={() => toggleSideTab('org')}
                />
              ) : null}

              <span className="inline-flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                <span
                  className={cn(
                    'inline-block size-2 rounded-full',
                    info.tone === 'run'
                      ? 'bg-[var(--qb-run)] qb-dot-pulse'
                      : info.tone === 'wait'
                        ? 'bg-[var(--qb-wait)]'
                        : info.tone === 'done'
                          ? 'bg-primary/80'
                          : info.tone === 'fail'
                            ? 'bg-destructive'
                            : 'bg-[var(--qb-idle)]'
                  )}
                />
                <span>{info.label}</span>
              </span>

              {meta.working_dir ? (
                <span
                  className="hidden max-w-[160px] items-center gap-1 truncate rounded-md bg-secondary/60 px-2 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline-flex"
                  title={meta.working_dir}
                >
                  <Folder className="size-3 shrink-0" />
                  <span className="truncate">{basename(meta.working_dir)}</span>
                </span>
              ) : null}

              {cmdFlag ? (
                <button
                  type="button"
                  onClick={onOpenCommanderSettings}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-border/70 bg-secondary/50 px-2 text-[11.5px] text-foreground hover:bg-secondary"
                  title="主总控默认配置"
                >
                  <Settings2 className="size-3.5 text-primary" />
                  <span>总控配置</span>
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => (searchOpen ? closeSearch() : openSearch())}
                className={cn(
                  'inline-flex size-7 items-center justify-center rounded-lg transition-colors',
                  searchOpen
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                )}
                title="搜索消息 (⌘F)"
                aria-label="搜索消息"
                aria-pressed={searchOpen}
              >
                <Search className="size-3.5" />
              </button>

              <button
                type="button"
                onClick={() => toggleSideTab('outline')}
                className={cn(
                  'inline-flex h-7 items-center gap-1 rounded-lg px-1.5 text-[11.5px] transition-colors',
                  todoOpen && panelTab === 'outline'
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                )}
                title="发送节点大纲"
                aria-label="发送节点大纲"
                aria-pressed={todoOpen && panelTab === 'outline'}
              >
                <ListTree className="size-3.5" />
                {sendNodes.length > 0 ? <span className="hidden font-mono text-[10.5px] sm:inline">{sendNodes.length}</span> : null}
              </button>

              <button
                type="button"
                onClick={() => toggleSideTab('bookmarks')}
                className={cn(
                  'inline-flex h-7 items-center gap-1 rounded-lg px-1.5 text-[11.5px] transition-colors',
                  todoOpen && panelTab === 'bookmarks'
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                )}
                title="已标记消息"
                aria-label="已标记消息"
                aria-pressed={todoOpen && panelTab === 'bookmarks'}
              >
                <Bookmark className={cn('size-3.5', bookmarks.length > 0 && 'fill-current text-primary')} />
                {bookmarks.length > 0 ? <span className="font-mono text-[10.5px] text-primary">{bookmarks.length}</span> : null}
              </button>

              <button
                type="button"
                onClick={() => onChatWidth(NEXT_WIDTH[chatWidth] || 'normal')}
                className="hidden size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground md:inline-flex"
                title={`对话宽度：${WIDTH_LABEL[chatWidth]}（点击切换）`}
                aria-label={`对话宽度：${WIDTH_LABEL[chatWidth]}`}
              >
                {chatWidth === 'full' ? (
                  <Minimize2 className="size-3.5" />
                ) : chatWidth === 'wide' ? (
                  <Maximize2 className="size-3.5" />
                ) : (
                  <MoveHorizontal className="size-3.5" />
                )}
              </button>

              <CopyResumeButton session={meta} onNotice={onNotice} />

              <button
                type="button"
                onClick={copyTranscript}
                className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                title="复制整段对话（Markdown）"
                aria-label="复制整段对话"
              >
                {copiedAll ? <Check className="size-3.5 text-[var(--qb-run)]" /> : <ClipboardCopy className="size-3.5" />}
              </button>

              <button
                type="button"
                onClick={onToggleTodo}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-lg border px-2 text-[11.5px] transition-colors',
                  todoOpen
                    ? 'border-primary/40 bg-primary/12 text-primary'
                    : 'border-border/70 bg-secondary/40 text-muted-foreground hover:text-foreground'
                )}
                aria-expanded={todoOpen}
                title="侧栏：拓扑 / 大纲 / 标记 / Todo / 文件 / 变更"
              >
                <PanelRight className="size-3.5" />
                <span>侧栏</span>
                {pendingOrgActions > 0 ? (
                  <span className="rounded-full bg-destructive px-1.5 font-mono text-[10px] font-semibold text-destructive-foreground">
                    {pendingOrgActions}
                  </span>
                ) : activeTodoCount > 0 ? (
                  <span className="rounded-full bg-primary/20 px-1.5 text-[10px] font-mono text-primary">
                    {activeTodoCount}
                  </span>
                ) : null}
              </button>
            </div>
          </header>
        )}

        {/* In-session Message Search Bar */}
        {searchOpen ? (
          <div className="relative z-20 shrink-0 border-b border-border/60 bg-card/90 px-4 py-2 backdrop-blur-sm">
            <div className={cn('mx-auto flex items-center gap-1.5', columnClass)}>
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={searchQuery}
                  onChange={(e) => {
                    const next = e.target.value
                    setSearchQuery(next)
                    setSearchCursor(-1)
                    setSearchListOpen(!!next.trim())
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      closeSearch()
                    } else if (e.key === 'Enter') {
                      e.preventDefault()
                      stepSearch(e.shiftKey ? -1 : 1)
                    }
                  }}
                  placeholder="搜索当前会话消息…"
                  aria-label="搜索当前会话消息"
                  className="h-7 w-full rounded-lg border border-border/70 bg-background/75 pl-8 pr-2.5 text-[12.5px] outline-none placeholder:text-muted-foreground focus:border-primary/60"
                />
              </div>
              {searchQuery.trim() ? (
                <>
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                    {searchMatches.length === 0
                      ? '0 结果'
                      : searchCursor >= 0
                        ? `${searchCursor + 1} / ${searchMatches.length}`
                        : `${searchMatches.length} 条`}
                  </span>
                  <button
                    type="button"
                    disabled={!searchMatches.length}
                    onClick={() => stepSearch(-1)}
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40"
                    title="上一条 (Shift+Enter)"
                    aria-label="上一条命中"
                  >
                    <ChevronUp className="size-4" />
                  </button>
                  <button
                    type="button"
                    disabled={!searchMatches.length}
                    onClick={() => stepSearch(1)}
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40"
                    title="下一条 (Enter)"
                    aria-label="下一条命中"
                  >
                    <ChevronDown className="size-4" />
                  </button>
                  <button
                    type="button"
                    disabled={!searchMatches.length}
                    onClick={() => setSearchListOpen((v) => !v)}
                    className={cn(
                      'inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40',
                      searchListOpen && 'bg-secondary text-foreground'
                    )}
                    title="展开/收起命中列表"
                    aria-label="展开命中列表"
                    aria-expanded={searchListOpen}
                  >
                    <List className="size-3.5" />
                  </button>
                </>
              ) : null}
              <button
                type="button"
                onClick={closeSearch}
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
                title="关闭搜索 (Esc)"
                aria-label="关闭搜索"
              >
                <X className="size-3.5" />
              </button>
            </div>

            {searchListOpen && searchMatches.length > 0 ? (
              <div className={cn('mx-auto mt-2 max-h-56 overflow-y-auto rounded-xl border border-border/70 bg-popover p-1 shadow-xl', columnClass)}>
                {searchMatches.map((m, idx) => {
                  const time = formatMsgTime(m.timestamp)
                  const active = idx === searchCursor
                  return (
                    <button
                      key={m.msgKey}
                      type="button"
                      onClick={() => {
                        setSearchCursor(idx)
                        setSearchListOpen(false)
                        jumpToMessage(m.msgKey)
                      }}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors',
                        active ? 'bg-primary/15 text-foreground' : 'hover:bg-secondary/70'
                      )}
                    >
                      <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {SEARCH_ROLE_TAG[m.role] || m.label}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-foreground/90">
                        {m.snippet.before}
                        <mark className="qb-search-hit">{m.snippet.match}</mark>
                        {m.snippet.after}
                      </span>
                      {m.matchCount > 1 ? (
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">×{m.matchCount}</span>
                      ) : null}
                      {time ? <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{time}</span> : null}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Link / Error Banner */}
        {linkState === 'error' && linkError ? (
          <div className="shrink-0 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-[12px] text-destructive">
            {linkError}
          </div>
        ) : linkState === 'attaching' ? (
          <div className="flex shrink-0 items-center gap-2 border-b border-border/50 bg-secondary/35 px-4 py-1.5 text-[12px] text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin text-primary" />
            <span>正在连接会话…</span>
          </div>
        ) : null}

        {/* Inline Permission Approval Cards */}
        {chatState.permissions.length > 0 ? (
          <div className="shrink-0 space-y-2 border-b border-border/60 bg-[color-mix(in_srgb,var(--qb-wait)_8%,transparent)] px-4 py-2.5">
            {chatState.permissions.map((perm) => (
              <div
                key={perm.request_id}
                className={cn(
                  'mx-auto flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color-mix(in_srgb,var(--qb-wait)_45%,transparent)] bg-card px-3.5 py-2.5',
                  columnClass
                )}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <ShieldAlert className="mt-0.5 size-4 shrink-0 text-[var(--qb-wait)]" />
                  <div className="min-w-0">
                    <div className="font-mono text-[12px] font-semibold text-foreground">{perm.tool_name}</div>
                    {perm.description ? (
                      <div className="mt-0.5 text-[12px] text-muted-foreground break-words">{perm.description}</div>
                    ) : null}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onRespondPermission(perm.request_id, 'deny')}
                    className="rounded-lg border border-border bg-secondary/60 px-2.5 py-1 text-[11.5px] text-foreground hover:bg-secondary"
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    onClick={() => onRespondPermission(perm.request_id, 'allow_once')}
                    className="rounded-lg bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-foreground hover:opacity-90"
                  >
                    允许一次
                  </button>
                  <button
                    type="button"
                    onClick={() => onRespondPermission(perm.request_id, 'allow_always')}
                    className="rounded-lg border border-primary/40 bg-primary/12 px-2.5 py-1 text-[11.5px] font-medium text-primary hover:bg-primary/20"
                  >
                    始终允许
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* Undo Rewind Bar */}
        {canUndoRewind ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-secondary/35 px-4 py-1.5 text-[12px] text-muted-foreground">
            <span>已撤回消息，可修改后重新发送</span>
            <button
              type="button"
              onClick={onUndoRewind}
              className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-card px-2 py-0.5 text-[11.5px] font-medium text-foreground hover:bg-secondary"
            >
              <RotateCcw className="size-3" />
              <span>撤销撤回</span>
            </button>
          </div>
        ) : null}

        {/* Active Background Tasks Strip */}
        {chatState.bgTasks.length > 0 ? (
          <div className="shrink-0 space-y-1.5 border-b border-border/50 bg-[color-mix(in_srgb,var(--qb-wait)_6%,transparent)] px-4 py-2">
            {chatState.bgTasks.map((task) => (
              <div key={task.taskId} className={cn('mx-auto flex items-center gap-2.5 text-[11.5px]', columnClass)}>
                <Activity className="size-3.5 shrink-0 text-[var(--qb-wait)]" />
                <span className="shrink-0 font-medium text-foreground">{task.label || '后台任务'}</span>
                {task.summary ? <span className="min-w-0 flex-1 truncate text-muted-foreground">{task.summary}</span> : <span className="flex-1" />}
                {typeof task.percent === 'number' && Number.isFinite(task.percent) ? (
                  <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] text-muted-foreground">
                    <span className="h-1.5 w-16 overflow-hidden rounded-full bg-secondary">
                      <span
                        className="block h-full rounded-full bg-[var(--qb-wait)] transition-all"
                        style={{ width: `${Math.max(0, Math.min(100, Math.round(task.percent)))}%` }}
                      />
                    </span>
                    <span>{Math.round(task.percent)}%</span>
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}

        {/* Transcript Stream */}
        <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto px-2.5 py-3 sm:px-4 sm:py-5">
          <MediaLightboxContext.Provider value={setLightbox}>
          <ExternalUrlContext.Provider value={openExternalUrl}>
          <WorkspaceImageContext.Provider value={workspaceImageCtx}>
          <FileRevealContext.Provider value={!isRemoteClient && filesApi ? revealLocalFile : null}>
          <FileLinkContext.Provider value={filesApi ? openFileRef : null}>
          <div
            ref={transcriptRef}
            tabIndex={-1}
            className={cn('mx-auto flex flex-col gap-3 outline-none sm:gap-3.5', columnClass)}
          >
            {displayEntries.length === 0 && linkState === 'attaching' ? (
              <div className="space-y-3 py-4 select-none" aria-busy="true" aria-label="正在加载历史消息">
                <div className="ml-auto h-9 w-2/3 animate-pulse rounded-2xl bg-secondary/60" />
                <div className="h-20 w-4/5 animate-pulse rounded-2xl bg-card/70" />
                <div className="ml-auto h-8 w-1/2 animate-pulse rounded-2xl bg-secondary/60" />
              </div>
            ) : null}
            {effectiveStart > 0 ? (
              <div className="flex justify-center pb-1 select-none">
                <button
                  type="button"
                  disabled={loadingOlder}
                  onClick={loadOlder}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-card/80 px-3 py-1 text-[11.5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-60"
                >
                  {loadingOlder ? <Loader2 className="size-3 animate-spin text-primary" /> : null}
                  <span>{loadingOlder ? '正在加载更早消息…' : `加载更早消息（还有 ${effectiveStart} 条）`}</span>
                </button>
              </div>
            ) : displayEntries.length > 0 && linkState === 'ready' ? (
              <div className="flex items-center gap-3 py-1 text-[11px] text-muted-foreground/60 select-none">
                <span className="h-px flex-1 bg-border/40" />
                <span>已到最早消息</span>
                <span className="h-px flex-1 bg-border/40" />
              </div>
            ) : null}

            {displayEntries.length === 0 && linkState === 'ready' ? (
              <div className="py-16 text-center text-[13px] text-muted-foreground">
                {cmdFlag ? '主总控已就绪，直接输入跨项目目标开始调度' : '暂无对话记录'}
              </div>
            ) : null}

            {visibleEntries.map((entry) => {
              const isMarked = bookmarkedSet.has(entry.msgKey)
              const isHighlighted = highlightedKey === entry.msgKey
              const isSearchHit = searchOpen && searchHitSet.has(entry.msgKey)
              const entryQuery = isSearchHit ? searchQuery : undefined
              const isActiveHit = isSearchHit && activeSearchKey === entry.msgKey
              const toggleMark = () => onToggleBookmark(buildBookmarkFromEntry(entry))
              return entry.kind === 'silent_patrol' ? (
                <SilentPatrolGroup
                  key={entry.key}
                  msgKey={entry.msgKey}
                  turnCount={entry.turnCount}
                  entries={entry.entries}
                  bookmarked={isMarked}
                  highlighted={isHighlighted}
                  searchQuery={entryQuery}
                  activeSearchHit={isActiveHit}
                  onToggleBookmark={toggleMark}
                />
              ) : entry.kind === 'activity' ? (
                <ChainOfThought
                  key={entry.key}
                  msgKey={entry.msgKey}
                  items={entry.items}
                  bookmarked={isMarked}
                  highlighted={isHighlighted}
                  searchQuery={entryQuery}
                  activeSearchHit={isActiveHit}
                  onToggleBookmark={toggleMark}
                />
              ) : (
                <MessageItem
                  key={entry.key}
                  msgKey={entry.msgKey}
                  item={entry.item}
                  busy={chatState.busy}
                  bookmarked={isMarked}
                  highlighted={isHighlighted}
                  searchQuery={entryQuery}
                  activeSearchHit={isActiveHit}
                  onToggleBookmark={toggleMark}
                  onRewind={onRewind}
                  onCancelSoft={onCancelSoftInterrupts}
                  onSendPendingSoft={onSendPendingSoft}
                  onWithdrawPendingSoft={onWithdrawPendingSoft}
                />
              )
            })}

            {thinkingLabel && chatState.asks.length === 0 ? (
              <div className="flex items-center gap-2 py-1 text-[12px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin text-primary" />
                <span className="qb-shimmer font-medium">{thinkingLabel}</span>
              </div>
            ) : null}
          </div>
          </FileLinkContext.Provider>
          </FileRevealContext.Provider>
          </WorkspaceImageContext.Provider>
          </ExternalUrlContext.Provider>
          </MediaLightboxContext.Provider>
        </div>

        {/* Interactive Ask Prompt Cards */}
        {chatState.asks.length > 0 ? (
          <div className="shrink-0 space-y-2 border-t border-border/60 bg-background/95 px-4 py-3">
            {chatState.asks.map((ask) => (
              <AskCard
                key={ask.request_id}
                ask={ask}
                onSubmit={(requestId, answers) => onRespondAsk(requestId, answers, false)}
                onCancel={(requestId) => onRespondAsk(requestId, [], true)}
              />
            ))}
          </div>
        ) : null}

        {/* Jump to bottom */}
        {!follow ? (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute bottom-16 right-4 z-20 inline-flex items-center gap-1 rounded-full border border-border bg-popover/95 px-3 py-1.5 text-[11.5px] text-foreground shadow-lg transition-transform hover:scale-[1.02] sm:bottom-28 sm:right-6"
          >
            <ArrowDown className="size-3.5 text-primary" />
            <span>最新消息</span>
          </button>
        ) : null}

        {/* Modern AI Prompt Composer */}
        <PromptComposer
          disabled={linkState !== 'ready'}
          busy={chatState.busy}
          isCommander={cmdFlag}
          models={models}
          routes={routes}
          currentModel={chatState.model || meta.model || null}
          currentProvider={chatState.provider}
          currentEffort={chatState.effort}
          permissionMode={permissionMode}
          usage={chatState.usage}
          skills={skills}
          commands={commands}
          pendingSoftCount={pendingSoftCount}
          externalDraft={externalDraft}
          columnClass={columnClass}
          onSend={onSend}
          onStop={onStop}
          onCancelSoftInterrupts={onCancelSoftInterrupts}
          onNotice={onNotice}
          onSelectModel={onSelectModel}
          onSelectEffort={onSelectEffort}
          onTogglePermission={onTogglePermission}
          onCompact={onCompact}
          onClear={onClear}
          onRename={onRename}
          onOpenCommanderSettings={cmdFlag ? onOpenCommanderSettings : undefined}
        />
      </section>

      {todoOpen ? (
        <>
          <div
            aria-hidden="true"
            onClick={onToggleTodo}
            className="fixed inset-0 z-30 bg-background/60 backdrop-blur-[1px] md:hidden"
          />
          <SidePanel
            tab={panelTab}
            width={dragWidth ?? panelWidth}
            root={root}
            api={filesApi}
            todos={todos}
            todoError={todoError}
            activeTodoCount={activeTodoCount}
            sendNodes={sendNodes}
            bookmarks={resolvedBookmarks}
            activeMsgKey={activeNavKey}
            refreshKey={fsRev}
            onTab={onPanelTab}
            onResize={(w, done) => {
              if (done) {
                setDragWidth(null)
                onPanelWidth(w)
              } else {
                setDragWidth(w)
              }
            }}
            onClose={onToggleTodo}
            onOpen={setPreview}
            onJumpToMessage={(msgKey) => jumpToMessage(msgKey, { closeMobilePanel: true })}
            onRemoveBookmark={onRemoveBookmark}
            orgState={orgState}
            activeSessionId={meta.session_id}
            onResyncOrg={onResyncOrg}
            onResolveOrgAction={onResolveOrgAction}
            onInspectNode={setInspectNodeId}
            onLoadNodeTodos={onLoadOrgNodeTodos}
            onNotice={onNotice}
          />
        </>
      ) : null}

      {inspectNodeId &&
      orgState &&
      onPeekOrgNode &&
      onLoadOrgNodeTodos &&
      onSteerOrgNode &&
      onAbortOrgNode &&
      onResolveOrgAction &&
      onSwitchToOrgNode ? (
        <NodeInspectDrawer
          nodeId={inspectNodeId}
          state={orgState}
          activeSessionId={meta.session_id}
          onClose={() => setInspectNodeId(null)}
          onSelectNode={setInspectNodeId}
          onSwitchSession={onSwitchToOrgNode}
          onPeekNode={onPeekOrgNode}
          onLoadNodeTodos={onLoadOrgNodeTodos}
          onSteerNode={onSteerOrgNode}
          onAbortNode={onAbortOrgNode}
          onResolveAction={onResolveOrgAction}
          onNotice={onNotice}
        />
      ) : null}

      {preview ? (
        <FilePreviewSheet
          target={preview}
          root={root}
          api={filesApi}
          isRemote={isRemoteClient}
          onClose={() => setPreview(null)}
          onSwitch={setPreview}
          onReference={onReferencePath}
          onOpenLightbox={setLightbox}
          onNotice={onNotice}
        />
      ) : null}

      {lightbox ? <MediaLightboxModal target={lightbox} onClose={() => setLightbox(null)} /> : null}
    </main>
  )
}
