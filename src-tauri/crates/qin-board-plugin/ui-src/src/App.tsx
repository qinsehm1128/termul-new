import { ArrowLeft, RefreshCw, Search } from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createApi, isUpgradeError, type ApiClient } from '@qb/core/api'
import {
  buildModel,
  DEFAULT_COMMANDER_CONFIG,
  isActive,
  isCommander,
  projectDir,
  shouldKeepHeadlessOnDetach
} from '@qb/core/board-model'
import { createBookmarksPersistence, type BookmarksPersistence } from '@qb/core/bookmarks-store'
import {
  createChatModel,
  recoverUninjectedSoftInterrupts,
  type ChatModel,
  type ChatState
} from '@qb/core/chat-model'
import { removeSessionBookmark, toggleSessionBookmark } from '@qb/core/chat-nav'
import { createCommanderMonitor, type CommanderMonitorSignal } from '@qb/core/commander-monitor'
import { createFilesApi, type FilesApi } from '@qb/core/files'
import {
  createNotificationDispatcher,
  createNotificationGate,
  DEFAULT_NOTIFICATION_PREFS,
  type NotificationDispatcher,
  type NotificationEventKind,
  type NotificationPrefs
} from '@qb/core/notifications'
import {
  createOrgTopologyStore,
  mergeOrgNodesIntoBoardReply,
  orgNodeToBoardSession,
  shouldOverlayOrgSnapshot,
  useOrgTopology,
  type OrgTopologyStore
} from '@qb/core/org-store'
import {
  DEFAULT_PET_PREFS,
  isPetViewMode,
  resolveCommanderPetState,
  resolveFloatingPetBounds,
  shouldShowDockedPetFallback,
  type FloatingWindowState,
  type PetPrefs
} from '@qb/core/pet'
import {
  clampBoardPanelWidth,
  createBoardPrefsStore,
  createPetAckStore,
  createPetPrefsStore,
  mergeBoardPrefsPatch,
  type BoardNonPetPrefs,
  type BoardPrefsStore,
  type PetAckStore,
  type PetPrefsStore
} from '@qb/core/prefs-store'
import { createRefresher, type Refresher } from '@qb/core/refresh'
import { createTransport, type Transport } from '@qb/core/transport'
import {
  type AskAnswerPayload,
  type BoardPrefs,
  type BoardReply,
  type BoardSession,
  type BookmarksBySession,
  type ChatImageRef,
  type CommanderConfig,
  type ConnectionState,
  type MessageBookmark,
  type ModelRouteInfo,
  type OrgTopologyNode,
  type PermissionMode,
  type ResolveOrgActionRequest,
  type SendPayload,
  type SlashCatalogItem,
  type TodoItem
} from '@qb/core/types'
import { cn, errorMessage, relTime } from '@qb/core/utils'
import { useViewportMode, useVisualViewportSync } from '@qb/core/viewport'
import { BoardView } from './components/BoardView'

const loadChatView = () => import('./components/ChatView').then((m) => ({ default: m.ChatView }))
const ChatView = React.lazy(loadChatView)
const CommanderSettingsDialog = React.lazy(() =>
  import('./components/CommanderSettingsDialog').then((m) => ({ default: m.CommanderSettingsDialog }))
)
const CommanderPetWidget = React.lazy(() =>
  import('./components/CommanderPetWidget').then((m) => ({ default: m.CommanderPetWidget }))
)

function ChatLoadingSkeleton({ onBack }: { onBack: () => void }) {
  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background" aria-busy="true" aria-label="正在加载会话">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border/60 bg-card/45 px-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
          aria-label="返回看板"
        >
          <ArrowLeft className="size-4" />
        </button>
        <div className="h-3.5 w-36 animate-pulse rounded bg-secondary/70" />
      </div>
      <div className="flex-1 space-y-4 overflow-hidden px-4 py-5">
        <div className="mx-auto max-w-3xl space-y-3">
          <div className="ml-auto h-10 w-2/3 animate-pulse rounded-2xl bg-secondary/60" />
          <div className="h-24 w-4/5 animate-pulse rounded-2xl bg-card/70" />
          <div className="ml-auto h-9 w-1/2 animate-pulse rounded-2xl bg-secondary/60" />
        </div>
      </div>
    </main>
  )
}

const BOARD_PERIOD_MS = 10000
const PET_BOARD_PERIOD_MS = 4000
const PET_PREFS_SYNC_MS = 5000
const TODO_PERIOD_MS = 10000
const BUSY_STATUS =
  /generat|stream|tool|think|running|busy|working|processing|background|compact|retry|reload|queue|spawn|block|wait|stall/i

function makeRequestId(): string {
  return `qin-board-${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
}

/** Phone layout default: the Todo drawer starts closed so the chat keeps its width. */
function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 767px)').matches
    : false
}

const DEFAULT_PANEL_WIDTH = 320

export function App() {
  const se = window.se
  const petOnlyMode = useMemo(() => isPetViewMode(), [])
  const { embedded, compact } = useViewportMode()
  useVisualViewportSync()
  const [standaloneError, setStandaloneError] = useState<string | null>(
    !se || !se.ready ? '请从 Se 打开此插件视图' : null
  )
  const [page, setPage] = useState<'board' | 'chat'>('board')
  const [connState, setConnState] = useState<ConnectionState>('idle')
  const [boardData, setBoardData] = useState<BoardReply | null>(null)
  const boardDataRef = useRef<BoardReply | null>(null)
  const hasBoardDataRef = useRef(false)
  const [problem, setProblem] = useState<{ kind: string; text?: string | null } | null>({
    kind: 'connecting',
    text: '连接中…'
  })
  const [lastRefresh, setLastRefresh] = useState<number | null>(null)
  const [query, setQuery] = useState('')
  const [projectPath, setProjectPath] = useState<string | null>(null)
  const [prefs, setPrefs] = useState<BoardPrefs>({
    dir: null,
    filter: 'all',
    todoOpen: !isMobileViewport(),
    commander: { ...DEFAULT_COMMANDER_CONFIG },
    commanderId: null,
    notifications: { ...DEFAULT_NOTIFICATION_PREFS },
    pet: { ...DEFAULT_PET_PREFS },
    panelTab: 'org',
    panelWidth: DEFAULT_PANEL_WIDTH,
    chatWidth: 'normal'
  })
  const [commanderLaunching, setCommanderLaunching] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [toastMsg, setToastMsg] = useState<string | null>(null)

  // Global & session model catalog
  const [catalogModels, setCatalogModels] = useState<string[]>([])
  const [catalogRoutes, setCatalogRoutes] = useState<ModelRouteInfo[]>([])

  // Active chat state
  const [activeSession, setActiveSession] = useState<BoardSession | null>(null)
  const [linkState, setLinkState] = useState<'idle' | 'attaching' | 'ready' | 'error'>('idle')
  const [linkError, setLinkError] = useState<string | null>(null)
  const [chatState, setChatState] = useState<ChatState>(() => createChatModel().snapshot())
  const [sessionModels, setSessionModels] = useState<string[]>([])
  const [slashCatalog, setSlashCatalog] = useState<{ skills: SlashCatalogItem[]; commands: SlashCatalogItem[] }>({
    skills: [],
    commands: []
  })
  const [todos, setTodos] = useState<TodoItem[] | null>(null)
  const [todoError, setTodoError] = useState<string | null>(null)
  const [canUndoRewind, setCanUndoRewind] = useState(false)
  const [composerDraft, setComposerDraft] = useState<import('@qb/core/types').ExternalDraft | null>(null)
  const [filesApi, setFilesApi] = useState<FilesApi | null>(null)
  // Bumped after every finished turn so the file tree and git changes refresh.
  const [fsRev, setFsRev] = useState(0)
  const [bookmarksBySession, setBookmarksBySession] = useState<BookmarksBySession>({})
  const bookmarksRef = useRef<BookmarksBySession>({})
  const bookmarksStoreRef = useRef<BookmarksPersistence | null>(null)
  const draftSeqRef = useRef(0)

  // Mutable refs for async callbacks
  const disposedRef = useRef(false)
  const transportRef = useRef<Transport | null>(null)
  const apiRef = useRef<ApiClient | null>(null)
  const orgStoreRef = useRef<OrgTopologyStore | null>(null)
  const [orgStore, setOrgStore] = useState<OrgTopologyStore | null>(null)
  const orgState = useOrgTopology(orgStore)
  const lastActiveTodoSigRef = useRef<string>('')
  const boardRefresherRef = useRef<Refresher | null>(null)
  const todoRefresherRef = useRef<Refresher | null>(null)
  const chatModelRef = useRef<ChatModel>(createChatModel())
  const chatGenRef = useRef(0)
  const chatOffRef = useRef<(() => void) | null>(null)
  const activeSessionRef = useRef<BoardSession | null>(null)
  const pageRef = useRef<'board' | 'chat'>('board')
  const followProjectRef = useRef(true)
  const projectPathRef = useRef<string | null>(null)
  const prefsRef = useRef<BoardPrefs>(prefs)
  const boardPrefsStoreRef = useRef<BoardPrefsStore | null>(null)
  const petPrefsStoreRef = useRef<PetPrefsStore | null>(null)
  const petAckStoreRef = useRef<PetAckStore | null>(null)
  const pendingBoardPatchRef = useRef<Partial<BoardNonPetPrefs>>({})
  const prefsTimerRef = useRef<number | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const lastStreamEventAtRef = useRef<number>(0)
  const reconcileTimerRef = useRef<number | null>(null)
  const reconcileBusyInFlightRef = useRef(false)
  const manualStopRef = useRef(false)
  const softRecoveryInFlightRef = useRef(false)
  const notifGateRef = useRef(createNotificationGate())
  const notifDispatcherRef = useRef<NotificationDispatcher | null>(null)
  const commanderMonitorRef = useRef(createCommanderMonitor())
  const commanderObsRef = useRef<{ sessionId: string; off: () => void; passive: boolean } | null>(null)
  const commanderAttachInFlightRef = useRef<string | null>(null)
  const floatingRestoredRef = useRef(false)
  const [petMonitorRev, setPetMonitorRev] = useState(0)
  const [petBubbleDismissed, setPetBubbleDismissed] = useState(false)
  const [floatingWindowState, setFloatingWindowState] = useState<FloatingWindowState>('idle')

  // Standalone floating pet view: make viewport background transparent and suppress native English context menu.
  useEffect(() => {
    if (!petOnlyMode) return
    document.documentElement.dataset.qbView = 'pet'
    document.documentElement.style.background = 'transparent'
    document.body.style.background = 'transparent'
    const rootEl = document.getElementById('root')
    if (rootEl) rootEl.style.background = 'transparent'
    const blockNativeContextMenu = (e: MouseEvent) => {
      e.preventDefault()
    }
    window.addEventListener('contextmenu', blockNativeContextMenu)
    return () => {
      window.removeEventListener('contextmenu', blockNativeContextMenu)
      delete document.documentElement.dataset.qbView
      document.documentElement.style.removeProperty('background')
      document.body.style.removeProperty('background')
      if (rootEl) rootEl.style.removeProperty('background')
    }
  }, [petOnlyMode])

  useEffect(() => {
    notifDispatcherRef.current = createNotificationDispatcher(se)
  }, [se])

  const emitCommanderNotification = useCallback(
    (
      kind: NotificationEventKind,
      opts: {
        sessionId: string
        title: string
        message: string
        severity?: 'info' | 'warning' | 'error'
        turnElapsedMs?: number | null
        isSubagent?: boolean
        forceTest?: boolean
      }
    ) => {
      // Floating pet window renders alerts/completions via its own pet bubble;
      // only the main plugin view dispatches host OS/toast notifications so dual
      // open views never duplicate the same alert.
      if (petOnlyMode && !opts.forceTest) {
        return Promise.resolve({ ok: false, mode: 'noop' as const })
      }
      const focusedSameSession =
        !opts.forceTest &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        document.hasFocus() &&
        pageRef.current === 'chat' &&
        activeSessionRef.current?.session_id === opts.sessionId

      const gate = notifGateRef.current.evaluate({
        prefs: prefsRef.current.notifications,
        kind,
        sessionId: opts.sessionId,
        isSubagent: opts.isSubagent,
        viewingSameSession: focusedSameSession,
        turnElapsedMs: opts.turnElapsedMs,
        forceTest: opts.forceTest
      })
      if (!gate.allow) return Promise.resolve({ ok: false, mode: 'noop' as const })

      const disp = notifDispatcherRef.current || createNotificationDispatcher(se)
      return disp.send({
        id: `qb-${kind}-${opts.sessionId.slice(-12)}`,
        severity: opts.severity || (kind === 'p0' ? 'warning' : 'info'),
        title: opts.title,
        message: opts.message,
        sessionId: opts.sessionId,
        kind
      })
    },
    [se, petOnlyMode]
  )

  const handleMonitorSignals = useCallback(
    (signals: CommanderMonitorSignal[]) => {
      for (const sig of signals) {
        if (sig.reopenBubble) setPetBubbleDismissed(false)
        void emitCommanderNotification(sig.kind, {
          sessionId: sig.sessionId,
          title: sig.title,
          message: sig.message,
          severity: sig.severity,
          turnElapsedMs: sig.turnElapsedMs
        })
      }
    },
    [emitCommanderNotification]
  )

  useEffect(() => {
    pageRef.current = page
  }, [page])
  useEffect(() => {
    activeSessionRef.current = activeSession
  }, [activeSession])
  useEffect(() => {
    prefsRef.current = prefs
  }, [prefs])
  useEffect(() => {
    projectPathRef.current = projectPath
  }, [projectPath])

  const notify = useCallback((msg: string) => {
    setToastMsg(msg)
    if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 4500)
  }, [])

  const syncChatSnapshot = useCallback(() => {
    setChatState(chatModelRef.current.snapshot())
  }, [])

  const flushBoardPrefsPatch = useCallback(async () => {
    const store = boardPrefsStoreRef.current
    const patch = pendingBoardPatchRef.current
    pendingBoardPatchRef.current = {}
    if (!store || disposedRef.current || Object.keys(patch).length === 0) return
    const saved = await store.savePatch(patch)
    if (saved && !disposedRef.current) {
      // Preserve live pet state (owned exclusively by `qin-board.pet`) while absorbing any non-conflicting merges.
      const merged: BoardPrefs = { ...saved, pet: prefsRef.current.pet }
      prefsRef.current = merged
      setPrefs(merged)
    }
  }, [])

  const savePrefs = useCallback(
    (patch: Partial<BoardNonPetPrefs>) => {
      const { pet: currentPet, ...currentNonPet } = prefsRef.current
      const nextNonPet = mergeBoardPrefsPatch(currentNonPet, patch)
      const next: BoardPrefs = { ...nextNonPet, pet: currentPet }
      prefsRef.current = next
      setPrefs(next)
      if (!se) return
      pendingBoardPatchRef.current = {
        ...pendingBoardPatchRef.current,
        ...patch,
        ...(patch.commander
          ? { commander: { ...(pendingBoardPatchRef.current.commander || currentNonPet.commander), ...patch.commander } }
          : {}),
        ...(patch.notifications
          ? {
              notifications: {
                ...(pendingBoardPatchRef.current.notifications || currentNonPet.notifications),
                ...patch.notifications
              }
            }
          : {})
      }
      if (prefsTimerRef.current != null) window.clearTimeout(prefsTimerRef.current)
      prefsTimerRef.current = window.setTimeout(() => {
        prefsTimerRef.current = null
        void flushBoardPrefsPatch()
      }, 350)
    },
    [se, flushBoardPrefsPatch]
  )

  const persistPetPrefsNow = useCallback(
    async (nextPet: PetPrefs): Promise<PetPrefs> => {
      const merged: BoardPrefs = { ...prefsRef.current, pet: nextPet }
      prefsRef.current = merged
      setPrefs(merged)
      const store = petPrefsStoreRef.current
      if (!store || disposedRef.current) return nextPet
      const saved = await store.save(nextPet)
      if (!disposedRef.current) {
        const synced: BoardPrefs = { ...prefsRef.current, pet: saved }
        prefsRef.current = synced
        setPrefs(synced)
      }
      return saved
    },
    []
  )

  const syncFloatingPetWindow = useCallback(
    async (petPrefs: PetPrefs, opts?: { notifyOnError?: boolean }) => {
      if (petOnlyMode || !se?.window) return
      if (petPrefs.enabled) {
        if (typeof se.window.openFloating !== 'function') {
          setFloatingWindowState('failed')
          return
        }
        setFloatingWindowState('opening')
        try {
          const initialBounds = resolveFloatingPetBounds({
            hasBubble: false,
            hasFallbackMenu: false,
            supportsDynamicBounds: typeof se.window.setBounds === 'function'
          })
          await se.window.openFloating({
            id: 'commander-pet',
            entry: 'index.html?view=pet',
            width: initialBounds.width,
            height: initialBounds.height,
            transparent: true,
            alwaysOnTop: true,
            // Upgraded hosts use tight 96x96 bounds + `setBounds(bottom-center)` + `setHitRects`
            // so transparent corners pass clicks straight through while the pet remains interactive.
            clickThrough: false
          })
          if (!disposedRef.current) setFloatingWindowState('open')
        } catch (err) {
          console.warn('qin-board: openFloating commander-pet failed; falling back to docked pet', err)
          if (!disposedRef.current) {
            setFloatingWindowState('failed')
            if (opts?.notifyOnError) notify('桌面浮窗开启失败，已切换为看板内桌宠')
          }
        }
      } else {
        if (typeof se.window.closeFloating === 'function') {
          try {
            await se.window.closeFloating({ id: 'commander-pet' })
          } catch (err) {
            console.warn('qin-board: closeFloating commander-pet failed', err)
          }
        }
        if (!disposedRef.current) setFloatingWindowState('idle')
      }
    },
    [petOnlyMode, se, notify]
  )

  const syncPetAckFromStorage = useCallback(async () => {
    const store = petAckStoreRef.current
    if (!store || disposedRef.current) return
    const res = await store.load()
    if (disposedRef.current || !res.applied || !res.ack) return
    if (commanderMonitorRef.current.syncAcknowledgedProactiveP0(res.ack)) {
      setPetMonitorRev((n) => n + 1)
    }
  }, [])

  const acknowledgeCommanderP0 = useCallback((sessionId?: string | null) => {
    const { changed, ack } = commanderMonitorRef.current.acknowledgeProactiveP0({ sessionId })
    if (changed) setPetMonitorRev((n) => n + 1)
    if (ack && petAckStoreRef.current && !disposedRef.current) {
      void petAckStoreRef.current.save(ack)
    }
  }, [])

  const handleDismissPetBubble = useCallback(() => {
    acknowledgeCommanderP0()
    setPetBubbleDismissed(true)
  }, [acknowledgeCommanderP0])

  const syncPetPrefsFromStorage = useCallback(
    async (opts?: { legacyPet?: unknown; allowRestoreFloating?: boolean }) => {
      const store = petPrefsStoreRef.current
      if (!store || disposedRef.current) return
      const res = await store.load({ legacyPet: opts?.legacyPet })
      if (disposedRef.current || !res.applied) return
      const merged: BoardPrefs = { ...prefsRef.current, pet: res.prefs }
      prefsRef.current = merged
      setPrefs(merged)
      if (res.migrated) {
        // Materialize dedicated `qin-board.pet` key once after seamless legacy migration.
        void store.save(res.prefs)
      }
      if (opts?.allowRestoreFloating && !petOnlyMode && res.prefs.enabled && !floatingRestoredRef.current) {
        floatingRestoredRef.current = true
        void syncFloatingPetWindow(res.prefs)
      }
      if (petOnlyMode && !res.prefs.enabled && typeof se?.window?.closeFloating === 'function') {
        void se.window.closeFloating({ id: 'commander-pet' }).catch(() => {})
      }
    },
    [petOnlyMode, se, syncFloatingPetWindow]
  )

  const teardownCommanderObserver = useCallback((closePassiveChan: boolean) => {
    const prev = commanderObsRef.current
    commanderObsRef.current = null
    commanderAttachInFlightRef.current = null
    if (!prev) return
    try {
      prev.off()
    } catch {
      // noop
    }
    if (
      closePassiveChan &&
      prev.passive &&
      apiRef.current &&
      activeSessionRef.current?.session_id !== prev.sessionId
    ) {
      apiRef.current.closeSession(prev.sessionId)
    }
    if (commanderMonitorRef.current.onDetach(prev.sessionId)) {
      setPetMonitorRev((n) => n + 1)
    }
  }, [])

  const syncCommanderObserver = useCallback(
    (cmdRoot: BoardSession | null) => {
      const api = apiRef.current
      const tr = transportRef.current
      const wantObserve =
        !disposedRef.current &&
        !!api &&
        tr?.state === 'open' &&
        !!cmdRoot &&
        cmdRoot.live === true &&
        isCommander(cmdRoot) &&
        (petOnlyMode || prefsRef.current.pet.enabled || prefsRef.current.notifications.enabled)

      if (!wantObserve || !cmdRoot || !api) {
        teardownCommanderObserver(true)
        return
      }

      const sid = cmdRoot.session_id
      const isViewingCommander = activeSessionRef.current?.session_id === sid && pageRef.current === 'chat'
      const cur = commanderObsRef.current

      if (cur && cur.sessionId === sid) {
        // Already subscribed; if user left chat and channel isn't open, re-attach passively.
        cur.passive = !isViewingCommander
        if (!isViewingCommander && !tr.chanOpen(api.sessionChan(sid)) && commanderAttachInFlightRef.current !== sid) {
          commanderAttachInFlightRef.current = sid
          void api
            .openSession(sid, cmdRoot.working_dir || null, { keepHeadlessOnDetach: true })
            .then((attached) => {
              if (commanderAttachInFlightRef.current === sid) commanderAttachInFlightRef.current = null
              if (disposedRef.current || commanderObsRef.current?.sessionId !== sid) return
              if (commanderMonitorRef.current.onAttachState(sid, attached?.status)) {
                setPetMonitorRev((n) => n + 1)
              }
            })
            .catch((err) => {
              if (commanderAttachInFlightRef.current === sid) commanderAttachInFlightRef.current = null
              console.warn('qin-board: passive commander re-attach failed', err)
            })
        }
        return
      }

      teardownCommanderObserver(true)
      const chan = api.sessionChan(sid)
      const off = api.onEvents(chan, (frame) => {
        if (disposedRef.current) return
        const { changed, signals } = commanderMonitorRef.current.applySessionFrame(sid, frame)
        if (changed) setPetMonitorRev((n) => n + 1)
        if (signals.length) handleMonitorSignals(signals)
      })
      commanderObsRef.current = { sessionId: sid, off, passive: !isViewingCommander }

      if (!isViewingCommander) {
        commanderAttachInFlightRef.current = sid
        void api
          .openSession(sid, cmdRoot.working_dir || null, { keepHeadlessOnDetach: true })
          .then((attached) => {
            if (commanderAttachInFlightRef.current === sid) commanderAttachInFlightRef.current = null
            if (disposedRef.current || commanderObsRef.current?.sessionId !== sid) return
            if (commanderMonitorRef.current.onAttachState(sid, attached?.status)) {
              setPetMonitorRev((n) => n + 1)
            }
          })
          .catch((err) => {
            if (commanderAttachInFlightRef.current === sid) commanderAttachInFlightRef.current = null
            console.warn('qin-board: passive commander attach failed', err)
          })
      }
    },
    [petOnlyMode, teardownCommanderObserver, handleMonitorSignals]
  )

  const refreshCatalogModels = useCallback(async () => {
    const api = apiRef.current
    if (!api) return
    try {
      const cat = await api.listCatalogModels()
      if (disposedRef.current) return
      if (cat.models.length) setCatalogModels((prev) => Array.from(new Set([...cat.models, ...prev])))
      if (cat.routes.length) setCatalogRoutes(cat.routes)
    } catch {
      // daemon may not support stateless list yet
    }
  }, [])

  const openCommanderSettings = useCallback(() => {
    void refreshCatalogModels()
    void syncPetPrefsFromStorage()
    setSettingsOpen(true)
  }, [refreshCatalogModels, syncPetPrefsFromStorage])

  const loadTodosForActive = useCallback(async () => {
    const api = apiRef.current
    const s = activeSessionRef.current
    if (!api || !s) return
    try {
      const items = await api.getTodos(s.session_id)
      if (disposedRef.current || activeSessionRef.current?.session_id !== s.session_id) return
      setTodos(items)
      setTodoError(null)
      setLastRefresh(Date.now())
    } catch (error) {
      if (disposedRef.current || activeSessionRef.current?.session_id !== s.session_id) return
      setTodoError(errorMessage(error))
    }
  }, [])

  const loadBoard = useCallback(async () => {
    const api = apiRef.current
    if (!api) return
    try {
      const rawReply = await api.listBoard()
      if (disposedRef.current) return
      const orgSnap = orgStoreRef.current?.getState()
      const reply = shouldOverlayOrgSnapshot(orgSnap)
        ? mergeOrgNodesIntoBoardReply(rawReply, orgSnap!) || rawReply
        : rawReply
      setProblem(null)
      setLastRefresh(Date.now())
      hasBoardDataRef.current = true
      boardDataRef.current = reply
      setBoardData(reply)

      // Collect seen models from sessions as fallback hints
      const seenModels = reply.sessions.map((s) => s.model).filter((m): m is string => !!m)
      if (seenModels.length) {
        setCatalogModels((prev) => Array.from(new Set([...prev, ...seenModels])))
      }

      if (followProjectRef.current && projectPathRef.current) {
        followProjectRef.current = false
        const m = buildModel(reply.sessions, {
          filter: prefsRef.current.filter,
          dir: prefsRef.current.dir,
          projectPath: projectPathRef.current
        })
        const matched = projectDir(m.dirs, projectPathRef.current)
        if (matched && matched !== prefsRef.current.dir) {
          savePrefs({ dir: matched })
        }
      }

      if (activeSessionRef.current) {
        const fresh = reply.sessions.find((s) => s.session_id === activeSessionRef.current?.session_id)
        if (fresh) setActiveSession(fresh)
      }

      // Track Hub Commander state transitions even while viewing the board, another project, or floating pet.
      const cmdModel = buildModel(reply.sessions, {
        filter: 'all',
        commanderId: prefsRef.current.commanderId,
        commanderDir: prefsRef.current.commander.workingDir
      })
      const cmdCard = cmdModel.commander
      const { changed, signals } = commanderMonitorRef.current.applyBoardCard(cmdCard)
      if (changed) setPetMonitorRev((n) => n + 1)
      if (signals.length) handleMonitorSignals(signals)
      // If user is actively viewing the Hub Commander chat in the main window, acknowledge any unread P0 / live alert
      // and persist the ack watermark so the floating pet WebView clears its stale exclamation badge promptly.
      if (
        !petOnlyMode &&
        cmdCard &&
        pageRef.current === 'chat' &&
        activeSessionRef.current?.session_id === cmdCard.root.session_id &&
        document.visibilityState === 'visible' &&
        ((Number(cmdCard.root.proactive_unread_p0) || 0) > 0 ||
          (commanderMonitorRef.current.snapshot().proactiveUnreadP0 || 0) > 0)
      ) {
        acknowledgeCommanderP0(cmdCard.root.session_id)
      }
      syncCommanderObserver(cmdCard?.root || null)
    } catch (error: any) {
      if (disposedRef.current) return
      if (isUpgradeError(error)) {
        setProblem({ kind: 'upgrade', text: null })
      } else if (hasBoardDataRef.current) {
        // Board already rendered: keep it visible on transient network blips; header badge tracks reconnect.
        console.warn('qin-board: transient board refresh failure', error)
      } else if (error?.code === 'not_connected' || error?.code === 'timeout' || error?.code === 'chan_closed') {
        setProblem({ kind: 'connecting', text: '网络较慢，正在重连…' })
      } else {
        setProblem({ kind: 'qin', text: errorMessage(error) })
      }
      throw error
    }
  }, [savePrefs, petOnlyMode, handleMonitorSignals, acknowledgeCommanderP0, syncCommanderObserver])

  const triggerSoftInterruptRecovery = useCallback(async () => {
    const api = apiRef.current
    const cur = activeSessionRef.current
    if (!api || !cur || disposedRef.current || softRecoveryInFlightRef.current) return
    const sid = cur.session_id
    const myGen = chatGenRef.current
    softRecoveryInFlightRef.current = true
    try {
      const result = await recoverUninjectedSoftInterrupts({
        model: chatModelRef.current,
        api,
        sessionId: sid,
        manualStopped: manualStopRef.current,
        isStale: () =>
          disposedRef.current ||
          myGen !== chatGenRef.current ||
          activeSessionRef.current?.session_id !== sid,
        onSync: syncChatSnapshot
      })
      if (result.action === 'resent') {
        lastStreamEventAtRef.current = Date.now()
      } else if (result.action === 'failed') {
        notify(`补发排队消息失败：${errorMessage(result.error)}`)
      }
    } finally {
      softRecoveryInFlightRef.current = false
    }
  }, [syncChatSnapshot, notify])

  const reconcileActiveSessionState = useCallback(async () => {
    const api = apiRef.current
    const cur = activeSessionRef.current
    if (!api || !cur || disposedRef.current || reconcileBusyInFlightRef.current) return
    if (transportRef.current?.state !== 'open') return
    reconcileBusyInFlightRef.current = true
    const sid = cur.session_id
    try {
      const reply = await api.listBoard(500)
      if (disposedRef.current || activeSessionRef.current?.session_id !== sid) return
      const fresh = reply.sessions.find((item) => item.session_id === sid)
      if (!fresh) return
      setActiveSession(fresh)
      const quietMs = Date.now() - lastStreamEventAtRef.current
      if (chatModelRef.current.state.busy && !isActive(fresh) && quietMs >= 450) {
        chatModelRef.current.endTurn({ reason: manualStopRef.current ? 'interrupted' : 'reconcile' })
        syncChatSnapshot()
        void triggerSoftInterruptRecovery()
      }
    } catch {
      // Transient board probe error; keep current chat view untouched.
    } finally {
      reconcileBusyInFlightRef.current = false
    }
  }, [syncChatSnapshot, triggerSoftInterruptRecovery])

  const scheduleReconcile = useCallback(
    (delayMs = 600) => {
      if (reconcileTimerRef.current != null) window.clearTimeout(reconcileTimerRef.current)
      reconcileTimerRef.current = window.setTimeout(() => {
        reconcileTimerRef.current = null
        void reconcileActiveSessionState()
      }, delayMs)
    },
    [reconcileActiveSessionState]
  )

  useEffect(() => {
    if (page !== 'chat' || !chatState.busy || linkState !== 'ready') return
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - lastStreamEventAtRef.current < 2500) return
      void reconcileActiveSessionState()
    }, 3500)
    return () => window.clearInterval(timer)
  }, [page, chatState.busy, linkState, reconcileActiveSessionState])

  const leaveChat = useCallback(() => {
    chatGenRef.current += 1
    if (reconcileTimerRef.current != null) {
      window.clearTimeout(reconcileTimerRef.current)
      reconcileTimerRef.current = null
    }
    if (chatOffRef.current) {
      chatOffRef.current()
      chatOffRef.current = null
    }
    const cur = activeSessionRef.current
    if (cur && apiRef.current) {
      const keepForObserver =
        commanderObsRef.current?.sessionId === cur.session_id &&
        (prefsRef.current.pet.enabled || prefsRef.current.notifications.enabled)
      if (keepForObserver) {
        commanderObsRef.current!.passive = true
      } else {
        apiRef.current.closeSession(cur.session_id)
      }
    }
    activeSessionRef.current = null
    setActiveSession(null)
    setLinkState('idle')
    setLinkError(null)
    setTodos(null)
    setTodoError(null)
    setCanUndoRewind(false)
  }, [])

  const attachSession = useCallback(
    async (session: BoardSession, opts?: { initialApplyConfig?: CommanderConfig }) => {
      const api = apiRef.current
      if (!api) return
      const myGen = ++chatGenRef.current
      if (reconcileTimerRef.current != null) {
        window.clearTimeout(reconcileTimerRef.current)
        reconcileTimerRef.current = null
      }
      if (chatOffRef.current) {
        chatOffRef.current()
        chatOffRef.current = null
      }
      const prev = activeSessionRef.current
      if (prev && prev.session_id !== session.session_id) {
        const keepForObserver =
          commanderObsRef.current?.sessionId === prev.session_id &&
          (prefsRef.current.pet.enabled || prefsRef.current.notifications.enabled)
        if (keepForObserver) {
          commanderObsRef.current!.passive = true
        } else {
          api.closeSession(prev.session_id)
        }
      }

      activeSessionRef.current = session
      setActiveSession(session)
      if (isCommander(session)) {
        acknowledgeCommanderP0(session.session_id)
        if (prefsRef.current.commanderId !== session.session_id) {
          console.info('qin-board: pin hub commander', { session_id: session.session_id, dir: session.working_dir || null })
          savePrefs({ commanderId: session.session_id })
        }
      }
      chatModelRef.current = createChatModel()
      manualStopRef.current = false
      softRecoveryInFlightRef.current = false
      if (session.model) chatModelRef.current.state.model = session.model
      if (session.permission_mode === 'auto' || session.permission_mode === 'ask') {
        chatModelRef.current.state.permissionMode = session.permission_mode
      }
      if (session.title) chatModelRef.current.state.title = session.title
      syncChatSnapshot()

      setLinkState('attaching')
      setLinkError(null)
      setTodos(null)
      setTodoError(null)
      lastActiveTodoSigRef.current = ''
      setCanUndoRewind(false)
      setPage('chat')

      const chan = api.sessionChan(session.session_id)
      chatOffRef.current = api.onEvents(chan, (frame) => {
        if (myGen !== chatGenRef.current) return
        if (
          frame &&
          (frame.ev === 'text_delta' ||
            frame.ev === 'reasoning_delta' ||
            frame.ev === 'tool_start' ||
            frame.ev === 'tool_input_delta' ||
            frame.ev === 'tool_exec' ||
            frame.ev === 'tool_done' ||
            frame.ev === 'connection_phase' ||
            frame.ev === 'message_accepted')
        ) {
          lastStreamEventAtRef.current = Date.now()
        }
        const wasBusyBeforeFrame = chatModelRef.current.state.busy
        if (chatModelRef.current.apply(frame)) {
          syncChatSnapshot()
        }
        if (frame && frame.ev === 'message_end' && chatModelRef.current.state.busy) {
          // `qin-code api-bridge` omits `turn_done` for turns started by another
          // window (TUI/teammate) or via `soft_interrupt`, and some providers omit
          // `stop_reason` on `message_end`. Reconcile with the daemon shortly after.
          scheduleReconcile(700)
        }
        const turnJustEndedNormally =
          frame &&
          !chatModelRef.current.state.busy &&
          (frame.ev === 'turn_done' ||
            frame.ev === 'nothing_to_do' ||
            frame.ev === 'silent_turn' ||
            (wasBusyBeforeFrame && (frame.ev === 'message_end' || frame.ev === 'session_status')))
        if (turnJustEndedNormally) {
          void triggerSoftInterruptRecovery()
        }
        if (frame && (frame.ev === 'turn_done' || frame.ev === 'interrupted')) {
          void todoRefresherRef.current?.trigger('turn')
          setFsRev((n) => n + 1)
        }
        if (isCommander(session) && frame && commanderObsRef.current?.sessionId !== session.session_id) {
          const { changed, signals } = commanderMonitorRef.current.applySessionFrame(session.session_id, frame)
          if (changed) setPetMonitorRev((n) => n + 1)
          if (signals.length) handleMonitorSignals(signals)
        }
        if (frame && frame.ev === 'session_close_requested') {
          setLinkState('error')
          setLinkError(frame.reason || '会话已关闭')
        }
      })

      try {
        const keepHeadlessOnDetach = shouldKeepHeadlessOnDetach(session)
        const attached = await api.openSession(session.session_id, session.working_dir || null, {
          keepHeadlessOnDetach
        })
        if (myGen !== chatGenRef.current) return
        if (attached?.title && !chatModelRef.current.state.title) {
          chatModelRef.current.state.title = attached.title
        }
        if (attached && typeof attached.status === 'string') {
          chatModelRef.current.state.busy = BUSY_STATUS.test(attached.status)
          if (isCommander(session) && commanderMonitorRef.current.onAttachState(session.session_id, attached.status)) {
            setPetMonitorRev((n) => n + 1)
          }
        }
        syncChatSnapshot()

        // Apply initial config fallback if daemon didn't support fields on create_session
        const initCfg = opts?.initialApplyConfig
        if (initCfg) {
          if (initCfg.model && chatModelRef.current.state.model !== initCfg.model) {
            await api.setModel(session.session_id, initCfg.model).catch(() => {})
          }
          if (initCfg.reasoningEffort && initCfg.reasoningEffort !== 'default') {
            await api.setReasoningEffort(session.session_id, initCfg.reasoningEffort).catch(() => {})
          }
          if (initCfg.permissionMode) {
            await api.setPermissionMode(session.session_id, initCfg.permissionMode).catch(() => {})
          }
        }

        const [histRes, modelsRes, runtimeRes, slashRes] = await Promise.allSettled([
          api.history(session.session_id),
          api.listModels(session.session_id),
          api.getRuntimeInfo(session.session_id),
          api.listSlash(session.working_dir || null)
        ])
        if (myGen !== chatGenRef.current) return

        if (histRes.status === 'fulfilled') {
          chatModelRef.current.loadHistory(histRes.value.messages, {
            keepLive: true,
            images: histRes.value.images
          })
        }
        if (modelsRes.status === 'fulfilled') {
          const list = modelsRes.value.models
          setSessionModels(list)
          if (list.length) setCatalogModels((prevList) => Array.from(new Set([...list, ...prevList])))
          if (modelsRes.value.current) chatModelRef.current.state.model = modelsRes.value.current
        }
        if (runtimeRes.status === 'fulfilled') {
          const rt = runtimeRes.value
          chatModelRef.current.apply({ ev: 'runtime_info', ...rt })
          if (rt.routes.length) setCatalogRoutes(rt.routes)
        }
        if (slashRes.status === 'fulfilled') {
          setSlashCatalog(slashRes.value)
        }

        syncChatSnapshot()
        setLinkState('ready')
        // One-shot Todo load on session enter; refresher still honors `isActive()`
        // so zero periodic polling timer is scheduled when org push is active.
        void todoRefresherRef.current?.trigger('enter')
      } catch (error) {
        if (myGen !== chatGenRef.current) return
        setLinkState('error')
        setLinkError(errorMessage(error))
      }
    },
    [syncChatSnapshot, scheduleReconcile, savePrefs, acknowledgeCommanderP0]
  )

  /**
   * Quietly re-attach the active session after a transport reconnect. The
   * rendered transcript stays on screen (no reset, no `attaching` spinner) and
   * fresh history is swapped in only once it has arrived, so returning from an
   * iOS background needs no user action.
   */
  const resumeSession = useCallback(
    async (session: BoardSession) => {
      const api = apiRef.current
      if (!api) return
      const sid = session.session_id
      let attached: any = null
      try {
        attached = await api.openSession(sid, session.working_dir || null, {
          keepHeadlessOnDetach: shouldKeepHeadlessOnDetach(session)
        })
      } catch {
        // Keep the transcript on screen; live events or the next refresh catch up.
      }
      if (disposedRef.current || activeSessionRef.current?.session_id !== sid) return
      if (attached && typeof attached.status === 'string') {
        const stillBusy = BUSY_STATUS.test(attached.status)
        if (!stillBusy && chatModelRef.current.state.busy) {
          chatModelRef.current.endTurn()
        } else if (stillBusy) {
          chatModelRef.current.state.busy = true
        }
        if (isCommander(session) && commanderMonitorRef.current.onAttachState(session.session_id, attached.status)) {
          setPetMonitorRev((n) => n + 1)
        }
      }
      try {
        const hist = await api.history(sid)
        if (disposedRef.current || activeSessionRef.current?.session_id !== sid) return
        chatModelRef.current.loadHistory(hist.messages, { keepLive: true, images: hist.images })
        syncChatSnapshot()
        setLinkState('ready')
        setLinkError(null)
      } catch {
        // Never blank a rendered transcript because a history refresh failed.
      }
      void todoRefresherRef.current?.trigger('resume')
      void reconcileActiveSessionState()
    },
    [syncChatSnapshot, reconcileActiveSessionState]
  )

  const openSession = useCallback(
    (session: BoardSession) => {
      const full = boardData?.sessions.find((s) => s.session_id === session.session_id) || session
      void attachSession(full)
    },
    [boardData, attachSession]
  )

  const openCommander = useCallback(
    async (existing: BoardSession | null) => {
      if (existing && existing.session_id) {
        openSession(existing)
        return
      }
      if (commanderLaunching || !apiRef.current) return
      setCommanderLaunching(true)
      try {
        const cfg = prefsRef.current.commander
        // Keep Hub Commander anchored to neutral `~/.qin-code/hub/` by default;
        // only forward `workingDir` when explicitly configured by the user.
        const workingDir = cfg.workingDir || null
        const created = await apiRef.current.createSession({
          workingDir,
          title: cfg.title || 'Hub Commander',
          role: 'hub-commander',
          managedHeadless: true,
          isCommander: true,
          model: cfg.model,
          reasoningEffort: cfg.reasoningEffort,
          permissionMode: cfg.permissionMode
        })
        if (disposedRef.current) return
        if (!created || !created.session_id) {
          notify('启动主总控失败：未返回会话 ID')
          return
        }
        const meta: BoardSession = {
          session_id: created.session_id,
          title: created.title || cfg.title || 'Hub Commander',
          working_dir: created.working_dir || workingDir || '',
          kind: 'root',
          role: 'hub-commander',
          is_commander: true,
          managed_headless: true,
          is_headless: true,
          live: true,
          state: 'idle',
          model: cfg.model || created.model || null,
          permission_mode: cfg.permissionMode
        }
        void attachSession(meta, { initialApplyConfig: cfg })
        void boardRefresherRef.current?.trigger('manual')
      } catch (error) {
        if (!disposedRef.current) notify(`启动主总控失败：${errorMessage(error)}`)
      } finally {
        if (!disposedRef.current) setCommanderLaunching(false)
      }
    },
    [commanderLaunching, openSession, attachSession, notify]
  )

  const backToBoard = useCallback(() => {
    leaveChat()
    setPage('board')
    boardRefresherRef.current?.sync('back')
  }, [leaveChat])

  // Boot host integration
  useEffect(() => {
    if (!se || !se.ready) return
    disposedRef.current = false
    const cleanups: Array<() => void> = []

    const transport = createTransport({ invoke: (cmd, args) => se.invoke(cmd, args) })
    const api = createApi(transport)
    const orgTopology = createOrgTopologyStore({ api, transport })
    transportRef.current = transport
    apiRef.current = api
    orgStoreRef.current = orgTopology
    setOrgStore(orgTopology)
    setFilesApi(createFilesApi(transport))

    // When Wave 3 org_topology push stream is active (`ready` / `resyncing`),
    // legacy 10s/4s periodic polling is completely disabled; refresher remains
    // solely for initial one-shot hydration, manual refresh, or legacy daemon fallback.
    const isOrgPushActive = () => {
      const st = orgTopology.getState().status
      return st === 'ready' || st === 'resyncing'
    }

    const boardRefresher = createRefresher({
      intervalMs: petOnlyMode ? PET_BOARD_PERIOD_MS : BOARD_PERIOD_MS,
      isActive: () =>
        !disposedRef.current &&
        !isOrgPushActive() &&
        (petOnlyMode ||
          pageRef.current === 'board' ||
          prefsRef.current.pet.enabled ||
          prefsRef.current.notifications.enabled) &&
        document.visibilityState === 'visible' &&
        transport.state === 'open',
      load: () => loadBoard()
    })
    const todoRefresher = createRefresher({
      intervalMs: TODO_PERIOD_MS,
      isActive: () =>
        !disposedRef.current &&
        !isOrgPushActive() &&
        !petOnlyMode &&
        pageRef.current === 'chat' &&
        document.visibilityState === 'visible' &&
        transport.state === 'open' &&
        !!activeSessionRef.current,
      load: () => loadTodosForActive()
    })
    boardRefresherRef.current = boardRefresher
    todoRefresherRef.current = todoRefresher
    orgTopology.start()

    cleanups.push(
      transport.on('state', (st: ConnectionState, info: any) => {
        setConnState(st)
        const connDetail =
          st === 'failed'
            ? info?.error || '看板服务未就绪'
            : st === 'backoff'
              ? '主控连接中断，正在重连…'
              : st === 'disposed'
                ? '视图连接已失效'
                : '正在连接主控…'
        if (commanderMonitorRef.current.onConnectionChange(st === 'open', st === 'open' ? null : connDetail)) {
          setPetMonitorRev((n) => n + 1)
        }
        if (st !== 'open') {
          teardownCommanderObserver(false)
        }
        if (st === 'failed' && !hasBoardDataRef.current) {
          setProblem({ kind: 'down', text: info?.error || '服务未就绪' })
        }
        boardRefresher.sync('transport')
        todoRefresher.sync('transport')
      })
    )
    cleanups.push(
      transport.on('connected', () => {
        if (!petOnlyMode) void refreshCatalogModels()
        boardRefresher.sync('connected')
        const cur = activeSessionRef.current
        if (!petOnlyMode && pageRef.current === 'chat' && cur) {
          // A live subscription means the transcript is already rendered: resume
          // quietly instead of resetting the chat model, which would blank it.
          if (chatOffRef.current) void resumeSession(cur)
          else void attachSession(cur)
        }
      })
    )
    cleanups.push(
      transport.on('chanClosed', (chan: string, reason: string, info: any) => {
        if (info?.local) return
        const obs = commanderObsRef.current
        if (obs && chan === api.sessionChan(obs.sessionId)) {
          teardownCommanderObserver(false)
          if (transport.state === 'open') {
            void boardRefresher.trigger('commander_chan_closed')
          }
        }
        const cur = activeSessionRef.current
        if (cur && chan === api.sessionChan(cur.session_id) && transport.state === 'open') {
          if (chatModelRef.current.state.items.length > 0) {
            // Transcript already visible: recover silently instead of flashing an error banner.
            void resumeSession(cur)
          } else {
            setLinkState('error')
            setLinkError(reason || '会话连接断开')
          }
        }
      })
    )

    const probeTransport = () => {
      if (disposedRef.current) return
      transport.probeOrReconnect()
    }
    const syncRefreshers = (reason: string) => {
      boardRefresher.sync(reason)
      todoRefresher.sync(reason)
    }
    const onVisibility = () => {
      syncRefreshers('visible')
      if (document.visibilityState === 'visible') probeTransport()
    }
    // iOS restores pages from the back/forward cache without a visibilitychange,
    // and the host shell forwards `se:app-resume` when the app foregrounds.
    const onPageShow = () => {
      syncRefreshers('pageshow')
      probeTransport()
    }
    const onOnline = () => probeTransport()
    const onHostResume = (event: MessageEvent) => {
      if (event?.data?.type === 'se:app-resume') probeTransport()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('online', onOnline)
    window.addEventListener('message', onHostResume)
    cleanups.push(() => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('message', onHostResume)
    })

    const readProject = async () => {
      try {
        const snap = await se.context.snapshot({ scope: 'activeProject' })
        const next = snap?.context?.activeProject?.path ?? null
        if (next !== projectPathRef.current) {
          followProjectRef.current = true
          setProjectPath(next)
        }
      } catch {
        // optional
      }
    }

    const boardPrefsStore = createBoardPrefsStore(se, {
      defaultTodoOpen: !isMobileViewport(),
      makeRequestId
    })
    const petPrefsStore = createPetPrefsStore(se, makeRequestId)
    const petAckStore = createPetAckStore(se, makeRequestId)
    boardPrefsStoreRef.current = boardPrefsStore
    petPrefsStoreRef.current = petPrefsStore
    petAckStoreRef.current = petAckStore

    const loadPrefs = async () => {
      const [boardRes] = await Promise.all([boardPrefsStore.load(), syncPetAckFromStorage()])
      if (disposedRef.current) return
      if (boardRes.loaded) {
        const prevCommanderId = prefsRef.current.commanderId
        const merged: BoardPrefs = { ...boardRes.prefs, pet: prefsRef.current.pet }
        prefsRef.current = merged
        setPrefs(merged)
        if (merged.commanderId !== prevCommanderId && transport.state === 'open') {
          void boardRefresher.trigger('prefs')
        }
      }
      await syncPetPrefsFromStorage({ legacyPet: boardRes.legacyPet, allowRestoreFloating: true })
    }

    if (petOnlyMode) {
      const petPrefsTimer = window.setInterval(() => {
        if (!disposedRef.current && document.visibilityState === 'visible') {
          void syncPetPrefsFromStorage()
          void syncPetAckFromStorage()
        }
      }, PET_PREFS_SYNC_MS)
      const onPetFocus = () => {
        if (!disposedRef.current) {
          void syncPetPrefsFromStorage()
          void syncPetAckFromStorage()
        }
      }
      window.addEventListener('focus', onPetFocus)
      cleanups.push(() => {
        window.clearInterval(petPrefsTimer)
        window.removeEventListener('focus', onPetFocus)
      })
    } else {
      const onMainFocus = () => {
        if (!disposedRef.current) {
          void syncPetPrefsFromStorage()
          void syncPetAckFromStorage()
        }
      }
      window.addEventListener('focus', onMainFocus)
      cleanups.push(() => {
        window.removeEventListener('focus', onMainFocus)
      })
    }

    ;(async () => {
      try {
        await se.ready
      } catch (error) {
        if (!disposedRef.current) setStandaloneError(errorMessage(error))
        return
      }
      if (disposedRef.current) return

      // Start the sidecar WebSocket immediately without waiting for secondary host RPCs
      // (theme / prefs / bookmarks / project), eliminating a 3-round-trip waterfall on mobile.
      void transport.start()

      cleanups.push(
        se.onInvalidate((ev) => {
          if (ev?.code && ev.code !== 'PLUGIN_UI_INVALIDATED') {
            setProblem({ kind: 'revoked', text: '视图已失效，请重新打开' })
            transport.dispose()
            return
          }
          void transport.refetch()
        })
      )
      cleanups.push(se.onResyncRequired(() => void transport.refetch()))
      cleanups.push(
        se.context.onEvent('project', () => {
          followProjectRef.current = true
          void readProject()
        })
      )

      const loadTheme = async () => {
        try {
          const theme = await se.theme.get()
          if (disposedRef.current) return
          if (theme?.appearance) document.documentElement.dataset.appearance = theme.appearance
          cleanups.push(
            se.theme.onChange((t) => {
              if (t?.appearance) document.documentElement.dataset.appearance = t.appearance
            })
          )
        } catch {
          // default dark
        }
      }

      const bmStore = createBookmarksPersistence(se, makeRequestId)
      bookmarksStoreRef.current = bmStore
      const loadBookmarks = async () => {
        const loaded = await bmStore.load()
        if (disposedRef.current) return
        bookmarksRef.current = loaded
        setBookmarksBySession(loaded)
      }

      void Promise.allSettled([loadTheme(), loadPrefs(), loadBookmarks(), readProject()])
    })()

    return () => {
      disposedRef.current = true
      orgTopology.dispose()
      orgStoreRef.current = null
      boardRefresher.dispose()
      todoRefresher.dispose()
      teardownCommanderObserver(true)
      if (chatOffRef.current) chatOffRef.current()
      if (prefsTimerRef.current != null) window.clearTimeout(prefsTimerRef.current)
      if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current)
      transport.dispose()
      cleanups.forEach((fn) => {
        try {
          fn()
        } catch {
          // noop
        }
      })
    }
  }, [
    se,
    petOnlyMode,
    loadBoard,
    loadTodosForActive,
    refreshCatalogModels,
    attachSession,
    resumeSession,
    syncFloatingPetWindow,
    syncPetAckFromStorage,
    syncPetPrefsFromStorage,
    teardownCommanderObserver
  ])

  // Push-driven synchronization from `org_topology_snapshot` / `org_topology_delta`:
  // stops legacy 10s/4s polling as soon as push stream is active, overlays live node
  // states onto board/activeSession/commanderMonitor, and refreshes active Todos on change.
  useEffect(() => {
    if (disposedRef.current) return
    if (orgState.status === 'ready' || orgState.status === 'resyncing') {
      boardRefresherRef.current?.sync('org_push')
      todoRefresherRef.current?.sync('org_push')
    } else if (orgState.status === 'unsupported' || orgState.status === 'error') {
      boardRefresherRef.current?.sync(orgState.status === 'error' ? 'org_error' : 'org_unsupported')
      todoRefresherRef.current?.sync(orgState.status === 'error' ? 'org_error' : 'org_unsupported')
      return
    }
    if (orgState.status !== 'ready' || !orgState.hasSnapshot) return

    setProblem(null)
    setLastRefresh(orgState.generatedAtMs || Date.now())
    hasBoardDataRef.current = true

    const merged = mergeOrgNodesIntoBoardReply(boardDataRef.current, orgState)
    if (merged) {
      boardDataRef.current = merged
      setBoardData(merged)
      const cmdModel = buildModel(merged.sessions, {
        filter: 'all',
        commanderId: prefsRef.current.commanderId,
        commanderDir: prefsRef.current.commander.workingDir
      })
      const cmdCard = cmdModel.commander
      const { changed, signals } = commanderMonitorRef.current.applyBoardCard(cmdCard)
      if (changed) setPetMonitorRev((n) => n + 1)
      if (signals.length) handleMonitorSignals(signals)
      syncCommanderObserver(cmdCard?.root || null)
    }

    const cur = activeSessionRef.current
    if (cur) {
      const liveNode = orgState.nodes.find((n) => n.session_id === cur.session_id)
      if (liveNode) {
        setActiveSession((prev) => (prev && prev.session_id === cur.session_id ? orgNodeToBoardSession(liveNode, prev) : prev))
        const todoSig = `${cur.session_id}:${liveNode.todos_done}/${liveNode.todos_total}:${liveNode.active_task || ''}`
        if (todoSig !== lastActiveTodoSigRef.current) {
          lastActiveTodoSigRef.current = todoSig
          if (!petOnlyMode && pageRef.current === 'chat') {
            void loadTodosForActive()
          }
        }
      }
    }
  }, [orgState, petOnlyMode, handleMonitorSignals, syncCommanderObserver, loadTodosForActive])

  const boardModel = useMemo(
    () =>
      boardData
        ? buildModel(boardData.sessions, {
            filter: prefs.filter,
            query,
            dir: prefs.dir,
            projectPath,
            commanderId: prefs.commanderId,
            commanderDir: prefs.commander.workingDir
          })
        : null,
    [boardData, prefs.filter, prefs.dir, prefs.commanderId, prefs.commander.workingDir, query, projectPath]
  )

  const mergedModels = useMemo(
    () => Array.from(new Set([...sessionModels, ...catalogModels])),
    [sessionModels, catalogModels]
  )

  const mergedRoutes = useMemo(
    () => (chatState.routes.length ? chatState.routes : catalogRoutes),
    [chatState.routes, catalogRoutes]
  )

  // Chat actions
  const restoreDraft = useCallback(
    (text: string, images?: import('@qb/core/types').ImageAttachment[]) => {
      draftSeqRef.current += 1
      setComposerDraft({
        seq: draftSeqRef.current,
        text,
        ...(images && images.length ? { images } : {})
      })
    },
    []
  )

  const appendDraft = useCallback((text: string) => {
    draftSeqRef.current += 1
    setComposerDraft({ seq: draftSeqRef.current, text, append: true })
  }, [])

  const handleToggleBookmark = useCallback(
    (bookmark: MessageBookmark) => {
      const sid = activeSessionRef.current?.session_id
      if (!sid) return
      const { next, added } = toggleSessionBookmark(bookmarksRef.current, sid, bookmark)
      bookmarksRef.current = next
      setBookmarksBySession(next)
      notify(added ? '已标记消息' : '已取消标记')
      const store = bookmarksStoreRef.current
      if (store) {
        void store.save(next, sid).then((persisted) => {
          if (disposedRef.current) return
          if (persisted !== next) {
            bookmarksRef.current = persisted
            setBookmarksBySession(persisted)
          }
        })
      }
    },
    [notify]
  )

  const handleRemoveBookmark = useCallback((msgKey: string) => {
    const sid = activeSessionRef.current?.session_id
    if (!sid) return
    const next = removeSessionBookmark(bookmarksRef.current, sid, msgKey)
    if (next === bookmarksRef.current) return
    bookmarksRef.current = next
    setBookmarksBySession(next)
    const store = bookmarksStoreRef.current
    if (store) {
      void store.save(next, sid).then((persisted) => {
        if (disposedRef.current) return
        if (persisted !== next) {
          bookmarksRef.current = persisted
          setBookmarksBySession(persisted)
        }
      })
    }
  }, [])

  const handleSend = useCallback(
    async (payload: SendPayload) => {
      const api = apiRef.current
      const s = activeSessionRef.current
      if (!api || !s) return
      const text = payload.text
      const isBusy = chatModelRef.current.state.busy
      const mode = payload.mode || (isBusy ? 'queue' : 'send')
      const isSoft = mode === 'queue' || mode === 'urgent' || isBusy
      const isUrgent = mode === 'urgent'

      const imageRefs: ChatImageRef[] = (payload.attachments || [])
        .filter((a) => a.kind === 'image' && a.previewUrl)
        .map((a) => ({ name: a.name, mediaType: 'image/*', dataUrl: a.previewUrl! }))
      const fileRefs = (payload.attachments || [])
        .filter((a) => a.kind === 'file')
        .map((a) => ({ name: a.name, size: a.size }))

      setCanUndoRewind(false)
      manualStopRef.current = false
      if (isCommander(s)) {
        acknowledgeCommanderP0(s.session_id)
      }
      const itemId = chatModelRef.current.addUser(text, {
        soft: isSoft,
        urgent: isUrgent,
        images: imageRefs,
        wireImages: payload.images,
        files: fileRefs
      })
      syncChatSnapshot()
      try {
        if (isSoft) {
          // Images attached during a running turn travel with the queued / urgent interrupt.
          await api.softInterrupt(s.session_id, text, isUrgent, payload.images)
        } else {
          await api.send(s.session_id, text, { images: payload.images })
        }
      } catch (error) {
        chatModelRef.current.removePendingUser(itemId)
        restoreDraft(text)
        chatModelRef.current.notice(`发送失败：${errorMessage(error)}`, 'error')
        syncChatSnapshot()
      }
    },
    [syncChatSnapshot, restoreDraft, acknowledgeCommanderP0]
  )

  const handleCancelSoftInterrupts = useCallback(async () => {
    const api = apiRef.current
    const s = activeSessionRef.current
    if (!api || !s) return
    try {
      await api.cancelSoftInterrupts(s.session_id)
      const cleared = chatModelRef.current.clearPendingSoft()
      syncChatSnapshot()
      notify(cleared > 0 ? `已撤回 ${cleared} 条排队插队消息` : '已清空排队插队')
    } catch (error) {
      notify(`撤回插队失败：${errorMessage(error)}`)
    }
  }, [syncChatSnapshot, notify])

  const handleRewind = useCallback(
    async (historyIndex: number, withdrawnText: string) => {
      const api = apiRef.current
      const s = activeSessionRef.current
      if (!api || !s) return
      if (chatModelRef.current.state.busy) {
        notify('当前正在生成回复，请先停止后再撤回')
        return
      }
      try {
        if (historyIndex <= 1) {
          await api.clear(s.session_id)
          chatModelRef.current.clearItems()
          setCanUndoRewind(false)
        } else {
          const hist = await api.rewind(s.session_id, historyIndex - 1)
          chatModelRef.current.loadHistory(hist.messages, { keepLive: false, images: hist.images })
          setCanUndoRewind(true)
        }
        syncChatSnapshot()
        if (withdrawnText) restoreDraft(withdrawnText)
        notify('已撤回消息并回填到输入框')
      } catch (error) {
        notify(`撤回失败：${errorMessage(error)}`)
      }
    },
    [syncChatSnapshot, restoreDraft, notify]
  )

  const handleUndoRewind = useCallback(async () => {
    const api = apiRef.current
    const s = activeSessionRef.current
    if (!api || !s) return
    try {
      const hist = await api.rewindUndo(s.session_id)
      chatModelRef.current.loadHistory(hist.messages, { keepLive: false, images: hist.images })
      setCanUndoRewind(false)
      syncChatSnapshot()
      notify('已恢复刚才撤回的对话')
    } catch (error) {
      notify(`恢复撤回失败：${errorMessage(error)}`)
    }
  }, [syncChatSnapshot, notify])

  const handleSendPendingSoft = useCallback(
    async (itemId: number) => {
      const api = apiRef.current
      const s = activeSessionRef.current
      if (!api || !s) return
      if (chatModelRef.current.state.busy) {
        notify('当前正在生成回复，请等待本轮结束或先停止')
        return
      }
      manualStopRef.current = false
      try {
        await api.cancelSoftInterrupts(s.session_id)
      } catch {
        // Ignore if server queue is already empty.
      }
      const promoted = chatModelRef.current.promotePendingSoftToSend(itemId)
      if (!promoted) return
      lastStreamEventAtRef.current = Date.now()
      syncChatSnapshot()
      try {
        await api.send(
          s.session_id,
          promoted.text,
          promoted.wireImages?.length ? { images: promoted.wireImages } : undefined
        )
      } catch (error) {
        chatModelRef.current.revertPendingSendToStoppedSoft(itemId)
        syncChatSnapshot()
        notify(`发送失败：${errorMessage(error)}`)
      }
    },
    [syncChatSnapshot, notify]
  )

  const handleWithdrawPendingSoft = useCallback(
    async (itemId: number) => {
      const api = apiRef.current
      const s = activeSessionRef.current
      if (!api || !s) return
      try {
        await api.cancelSoftInterrupts(s.session_id)
      } catch {
        // Ignore if server queue is already empty or cleared on stop.
      }
      const removed = chatModelRef.current.takePendingUser(itemId)
      syncChatSnapshot()
      if (!removed) return
      const restoredImages: import('@qb/core/types').ImageAttachment[] = (removed.wireImages || []).map(
        ([mediaType, data], idx) => ({
          id: `restored-${itemId}-${idx}-${Date.now()}`,
          name: removed.images?.[idx]?.name || `图片 ${idx + 1}`,
          mediaType,
          data,
          previewUrl: removed.images?.[idx]?.dataUrl || `data:${mediaType};base64,${data}`,
          size: Math.round((data.length * 3) / 4)
        })
      )
      restoreDraft(removed.text, restoredImages)
      notify('已撤回到输入框，可修改后重新发送')
    },
    [syncChatSnapshot, restoreDraft, notify]
  )

  const handleStop = useCallback(async () => {
    const api = apiRef.current
    const s = activeSessionRef.current
    if (!api || !s) return
    manualStopRef.current = true
    const stoppedSoft = chatModelRef.current.markPendingSoftStopped()
    if (stoppedSoft > 0) {
      syncChatSnapshot()
    }
    try {
      await api.cancelSoftInterrupts(s.session_id).catch(() => {})
      await api.cancel(s.session_id)
    } catch (error) {
      notify(`停止失败：${errorMessage(error)}`)
    }
  }, [syncChatSnapshot, notify])

  const handleRespondPermission = useCallback(
    async (requestId: string, decision: 'allow_once' | 'allow_always' | 'deny') => {
      const api = apiRef.current
      const s = activeSessionRef.current
      if (!api || !s) return
      chatModelRef.current.resolvePermission(requestId)
      syncChatSnapshot()
      try {
        await api.respondPermission(s.session_id, requestId, decision)
      } catch (error) {
        notify(`审批提交失败：${errorMessage(error)}`)
      }
    },
    [syncChatSnapshot, notify]
  )

  const handleRespondAsk = useCallback(
    async (requestId: string, answers: AskAnswerPayload[], cancelled: boolean) => {
      const api = apiRef.current
      const s = activeSessionRef.current
      if (!api || !s) return
      const backup = chatModelRef.current.state.asks.find((a) => a.request_id === requestId) || null
      chatModelRef.current.resolveAsk(requestId)
      syncChatSnapshot()
      try {
        await api.respondAsk(s.session_id, requestId, answers, cancelled)
      } catch (error) {
        if (backup) {
          chatModelRef.current.apply({
            ev: 'ask_request',
            request_id: backup.request_id,
            tool_call_id: backup.tool_call_id,
            questions: backup.questions
          })
          syncChatSnapshot()
        }
        notify(`提交回答失败：${errorMessage(error)}`)
      }
    },
    [syncChatSnapshot, notify]
  )

  const handleSelectModel = useCallback(
    async (model: string) => {
      const api = apiRef.current
      const s = activeSessionRef.current
      if (!api || !s) return
      try {
        await api.setModel(s.session_id, model)
        chatModelRef.current.state.model = model
        syncChatSnapshot()
        if (isCommander(s)) {
          savePrefs({ commander: { ...prefsRef.current.commander, model } })
        }
        notify(`已切换模型：${model}`)
      } catch (error) {
        notify(`切换模型失败：${errorMessage(error)}`)
      }
    },
    [syncChatSnapshot, savePrefs, notify]
  )

  const handleSelectEffort = useCallback(
    async (effort: string) => {
      const api = apiRef.current
      const s = activeSessionRef.current
      if (!api || !s) return
      try {
        await api.setReasoningEffort(s.session_id, effort)
        chatModelRef.current.state.effort = effort
        syncChatSnapshot()
        if (isCommander(s)) {
          savePrefs({
            commander: { ...prefsRef.current.commander, reasoningEffort: effort as CommanderConfig['reasoningEffort'] }
          })
        }
        notify(`思考强度已设为：${effort}`)
      } catch (error) {
        notify(`设置思考强度失败：${errorMessage(error)}`)
      }
    },
    [syncChatSnapshot, savePrefs, notify]
  )

  const handleTogglePermission = useCallback(
    async (mode: PermissionMode) => {
      const api = apiRef.current
      const s = activeSessionRef.current
      if (!api || !s) return
      chatModelRef.current.state.permissionMode = mode
      syncChatSnapshot()
      if (isCommander(s)) {
        savePrefs({ commander: { ...prefsRef.current.commander, permissionMode: mode } })
      }
      try {
        await api.setPermissionMode(s.session_id, mode)
        notify(`权限模式已切换为：${mode === 'auto' ? '自动免审批' : '需人工审批'}`)
      } catch (error: any) {
        if (isUpgradeError(error)) {
          notify(`已保存偏好（${mode === 'auto' ? '自动' : '审批'}），等待守护进程支持热切`)
        } else {
          notify(`切换权限模式失败：${errorMessage(error)}`)
        }
      }
    },
    [syncChatSnapshot, savePrefs, notify]
  )

  const handleCompact = useCallback(async () => {
    const api = apiRef.current
    const s = activeSessionRef.current
    if (!api || !s) return
    try {
      const msg = await api.compact(s.session_id)
      notify(msg)
    } catch (error) {
      notify(`压缩失败：${errorMessage(error)}`)
    }
  }, [notify])

  const handleClear = useCallback(async () => {
    const api = apiRef.current
    const s = activeSessionRef.current
    if (!api || !s) return
    try {
      await api.clear(s.session_id)
      chatModelRef.current.clearItems()
      syncChatSnapshot()
      notify('已清空对话历史')
    } catch (error) {
      notify(`清空失败：${errorMessage(error)}`)
    }
  }, [syncChatSnapshot, notify])

  const handleRename = useCallback(async () => {
    const api = apiRef.current
    const s = activeSessionRef.current
    if (!api || !s) return
    const next = window.prompt('重命名会话', chatModelRef.current.state.title || s.title || '')
    if (next == null) return
    try {
      await api.renameSession(s.session_id, next)
      chatModelRef.current.state.title = next.trim() || null
      syncChatSnapshot()
      notify('会话名称已更新')
    } catch (error) {
      notify(`重命名失败：${errorMessage(error)}`)
    }
  }, [syncChatSnapshot, notify])

  const handleSaveCommanderConfig = useCallback(
    async (nextCfg: CommanderConfig) => {
      savePrefs({ commander: nextCfg })
      const api = apiRef.current
      const liveCmd =
        (activeSessionRef.current && isCommander(activeSessionRef.current) ? activeSessionRef.current : null) ||
        boardModel?.commander?.root ||
        null

      if (api && liveCmd && activeSessionRef.current?.session_id === liveCmd.session_id) {
        const sid = liveCmd.session_id
        if (nextCfg.model) {
          await api.setModel(sid, nextCfg.model).catch(() => {})
          chatModelRef.current.state.model = nextCfg.model
        }
        if (nextCfg.reasoningEffort && nextCfg.reasoningEffort !== 'default') {
          await api.setReasoningEffort(sid, nextCfg.reasoningEffort).catch(() => {})
          chatModelRef.current.state.effort = nextCfg.reasoningEffort
        }
        await api.setPermissionMode(sid, nextCfg.permissionMode).catch(() => {})
        chatModelRef.current.state.permissionMode = nextCfg.permissionMode
        if (nextCfg.title && nextCfg.title !== chatModelRef.current.state.title) {
          await api.renameSession(sid, nextCfg.title).catch(() => {})
          chatModelRef.current.state.title = nextCfg.title
        }
        syncChatSnapshot()
        notify('主总控配置已保存并应用')
      } else {
        notify('主总控配置已保存')
      }
    },
    [savePrefs, boardModel, syncChatSnapshot, notify]
  )

  const handleRestartService = useCallback(async () => {
    if (!se) return
    notify('正在重启看板服务…')
    try {
      await se.invoke('restart-service', {})
    } catch (error) {
      notify(`重启失败：${errorMessage(error)}`)
    }
    setProblem({ kind: 'connecting', text: '连接中…' })
    void transportRef.current?.start()
  }, [se, notify])

  const handleResyncOrg = useCallback(() => {
    void orgStoreRef.current?.resync('manual')
  }, [])

  const handleResolveOrgAction = useCallback(async (req: ResolveOrgActionRequest) => {
    const store = orgStoreRef.current
    if (!store) throw new Error('组织拓扑通道未就绪')
    await store.resolveAction(req, {
      activeSessionId: activeSessionRef.current?.session_id ?? null,
      activeWorkingDir: activeSessionRef.current?.working_dir ?? null
    })
  }, [])

  const handlePeekOrgNode = useCallback(async (sessionId: string, limit = 20) => {
    const api = apiRef.current
    if (!api) throw new Error('服务未连接')
    return await api.peek(sessionId, limit)
  }, [])

  const handleLoadOrgNodeTodos = useCallback(async (sessionId: string) => {
    const api = apiRef.current
    if (!api) throw new Error('服务未连接')
    return await api.getTodos(sessionId)
  }, [])

  const handleSteerOrgNode = useCallback(
    async (sessionId: string, mode: 'steer' | 'follow_up', message: string) => {
      const api = apiRef.current
      const tr = transportRef.current
      const store = orgStoreRef.current
      if (!api) throw new Error('服务未连接')
      // Active/attached follow_up queues directly on the session channel; steer and
      // detached remote nodes route through authenticated `resolve_org_action`.
      if (
        mode === 'follow_up' &&
        (activeSessionRef.current?.session_id === sessionId || tr?.chanOpen(api.sessionChan(sessionId)))
      ) {
        await api.softInterrupt(sessionId, message, false)
        return
      }
      if (store && store.getState().status !== 'unsupported') {
        await store.resolveAction(
          {
            action_id: `${mode}-${Date.now()}`,
            kind: mode,
            session_id: sessionId,
            decision: 'steer',
            message
          },
          {
            activeSessionId: activeSessionRef.current?.session_id ?? null,
            activeWorkingDir: activeSessionRef.current?.working_dir ?? null
          }
        )
        return
      }
      await api.softInterrupt(sessionId, message, mode === 'steer')
    },
    []
  )

  const handleAbortOrgNode = useCallback(async (sessionId: string, reason?: string) => {
    const api = apiRef.current
    const store = orgStoreRef.current
    if (!api) throw new Error('服务未连接')
    if (store && store.getState().status !== 'unsupported') {
      await store.resolveAction(
        {
          action_id: `abort-${Date.now()}`,
          kind: 'abort',
          session_id: sessionId,
          decision: 'abort',
          reason
        },
        {
          activeSessionId: activeSessionRef.current?.session_id ?? null,
          activeWorkingDir: activeSessionRef.current?.working_dir ?? null
        }
      )
      return
    }
    await api.cancel(sessionId)
  }, [])

  const handleSwitchToOrgNode = useCallback(
    (node: OrgTopologyNode) => {
      const existing = boardData?.sessions.find((s) => s.session_id === node.session_id) || null
      openSession(orgNodeToBoardSession(node, existing))
    },
    [boardData, openSession]
  )

  const handleRefresh = useCallback(() => {
    const tr = transportRef.current
    if (!tr) return
    if (tr.state === 'failed') {
      void tr.start()
      return
    }
    if (tr.state === 'backoff') {
      void tr.reconnectNow()
      return
    }
    void orgStoreRef.current?.resync('manual')
    if (pageRef.current === 'board') {
      void boardRefresherRef.current?.trigger('manual')
      void refreshCatalogModels()
    } else if (activeSessionRef.current) {
      void attachSession(activeSessionRef.current)
      void todoRefresherRef.current?.trigger('manual')
    }
  }, [refreshCatalogModels, attachSession])

  const connBadge = useMemo(() => {
    if (standaloneError) return { tone: 'fail', text: '未连接宿主' }
    if (connState === 'disposed') return { tone: 'fail', text: '已失效' }
    if (connState === 'failed') return { tone: 'fail', text: '服务未就绪' }
    if (connState === 'open') {
      if (problem?.kind === 'upgrade') return { tone: 'wait', text: '需要升级' }
      if (problem?.kind === 'qin') return { tone: 'fail', text: 'qin-code 未运行' }
      return { tone: 'run', text: '已连接' }
    }
    if (connState === 'backoff') return { tone: 'wait', text: '重连中' }
    return { tone: 'wait', text: '连接中' }
  }, [standaloneError, connState, problem])

  const activePermissionMode: PermissionMode =
    chatState.permissionMode ||
    (activeSession?.permission_mode === 'ask' ? 'ask' : null) ||
    (activeSession && isCommander(activeSession) ? prefs.commander.permissionMode : 'auto')

  const parentSession = useMemo(() => {
    if (!activeSession || activeSession.kind !== 'teammate' || !activeSession.parent_session_id) return null
    return boardData?.sessions.find((s) => s.session_id === activeSession.parent_session_id) || null
  }, [activeSession, boardData])

  const handleSaveNotifications = useCallback(
    (next: NotificationPrefs) => {
      savePrefs({ notifications: next })
      boardRefresherRef.current?.sync('notif_prefs')
      syncCommanderObserver(boardModel?.commander?.root || null)
    },
    [savePrefs, syncCommanderObserver, boardModel]
  )

  const handleSavePet = useCallback(
    (next: PetPrefs) => {
      floatingRestoredRef.current = true
      if (next.showBubble) setPetBubbleDismissed(false)
      // Flush dedicated `qin-board.pet` storage BEFORE opening/reopening the floating window so
      // `?view=pet` immediately reads the latest style/showBubble/enabled instead of stale prefs.
      void persistPetPrefsNow(next).finally(() => {
        if (petOnlyMode) {
          if (!next.enabled && typeof se?.window?.closeFloating === 'function') {
            void se.window.closeFloating({ id: 'commander-pet' }).catch(() => {})
          }
          return
        }
        void syncFloatingPetWindow(next, { notifyOnError: true })
        boardRefresherRef.current?.sync('pet_prefs')
        syncCommanderObserver(boardModel?.commander?.root || null)
      })
    },
    [persistPetPrefsNow, petOnlyMode, se, syncFloatingPetWindow, syncCommanderObserver, boardModel]
  )

  const handleChangePetStyle = useCallback(
    (nextStyle: PetPrefs['style']) => {
      const nextPet: PetPrefs = { ...prefsRef.current.pet, style: nextStyle }
      if (petOnlyMode) {
        void persistPetPrefsNow(nextPet)
        return
      }
      handleSavePet(nextPet)
    },
    [petOnlyMode, persistPetPrefsNow, handleSavePet]
  )

  const handleTogglePetBubble = useCallback(
    (nextShowBubble: boolean) => {
      if (nextShowBubble) setPetBubbleDismissed(false)
      const nextPet: PetPrefs = { ...prefsRef.current.pet, showBubble: nextShowBubble }
      if (petOnlyMode) {
        void persistPetPrefsNow(nextPet)
        return
      }
      handleSavePet(nextPet)
    },
    [petOnlyMode, persistPetPrefsNow, handleSavePet]
  )

  const handleTogglePetGaze = useCallback(
    (nextGazeTracking: boolean) => {
      const nextPet: PetPrefs = { ...prefsRef.current.pet, gazeTracking: nextGazeTracking }
      if (petOnlyMode) {
        void persistPetPrefsNow(nextPet)
        return
      }
      handleSavePet(nextPet)
    },
    [petOnlyMode, persistPetPrefsNow, handleSavePet]
  )

  const handleClosePet = useCallback(() => {
    handleSavePet({ ...prefsRef.current.pet, enabled: false })
  }, [handleSavePet])

  const handleTestNotification = useCallback(async () => {
    const sid = boardModel?.commander?.root.session_id || activeSessionRef.current?.session_id || 'hub-commander'
    const res = await emitCommanderNotification('p0', {
      sessionId: sid,
      title: 'Hub Commander 测试通知',
      message: '系统通知通道正常；宿主接通 osNotify 后将自动升格为原生系统通知',
      severity: 'info',
      forceTest: true
    })
    if (res.ok) {
      notify(res.mode === 'os+toast' ? '已发送系统通知' : '已发送宿主测试通知（应用内通道）')
    } else {
      notify('当前环境未连接宿主通知通道')
    }
  }, [boardModel, emitCommanderNotification, notify])

  const handleActivatePet = useCallback(() => {
    const cmd = boardModel?.commander?.root || null
    acknowledgeCommanderP0(cmd?.session_id)
    setPetBubbleDismissed(true)
    if (petOnlyMode && se?.window?.focusMain) {
      void se.window
        .focusMain({ viewId: 'qin-board', ...(cmd ? { sessionId: cmd.session_id } : {}) })
        .catch(() => {})
      return
    }
    if (petOnlyMode && se?.invoke) {
      void se.invoke('open-board', cmd ? { sessionId: cmd.session_id } : {}).catch(() => {})
      return
    }
    void openCommander(cmd)
  }, [boardModel, petOnlyMode, se, openCommander, acknowledgeCommanderP0])

  const petSnapshot = useMemo(
    () => commanderMonitorRef.current.snapshot(),
    [petMonitorRev, connState]
  )

  const petStatus = useMemo(() => resolveCommanderPetState(petSnapshot), [petSnapshot])

  // Auto-expire both the brief `celebrate` window (12s) and stale proactive P0 reminders (10m)
  // back to `idle` even if no new events arrive.
  useEffect(() => {
    const remain = commanderMonitorRef.current.nextExpiryDelayMs()
    if (remain == null) return
    const timer = window.setTimeout(() => setPetMonitorRev((n) => n + 1), remain)
    return () => window.clearTimeout(timer)
  }, [petMonitorRev, petStatus.state, petSnapshot.lastCompletedAtMs, petSnapshot.proactiveUnreadP0])

  // Idle-prefetch ChatView once the initial board has rendered so entering a session feels instant.
  useEffect(() => {
    if (!boardData || petOnlyMode) return
    const timer = window.setTimeout(() => {
      void loadChatView().catch(() => {})
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [boardData, petOnlyMode])

  // Standalone floating desktop pet view (`index.html?view=pet`) hosted in Se's transparent always-on-top window.
  if (petOnlyMode) {
    const effectiveState = standaloneError ? 'unknown' : petStatus.state
    const effectiveBubble = standaloneError
      ? standaloneError
      : petBubbleDismissed
        ? null
        : petStatus.bubble
    return (
      <React.Suspense fallback={null}>
        <CommanderPetWidget
          mode="floating"
          style={prefs.pet.style}
          state={effectiveState}
          bubble={effectiveBubble}
          urgent={!standaloneError && petStatus.urgent}
          showBubble={prefs.pet.showBubble}
          gazeTracking={prefs.pet.gazeTracking}
          onActivate={handleActivatePet}
          onDismissBubble={handleDismissPetBubble}
          onChangeStyle={handleChangePetStyle}
          onToggleBubble={handleTogglePetBubble}
          onToggleGaze={handleTogglePetGaze}
          onClose={handleClosePet}
        />
      </React.Suspense>
    )
  }

  if (standaloneError) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center">
        <div className="text-[13px] text-muted-foreground">{standaloneError}</div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary/60 px-3 py-1.5 text-[12px] text-foreground hover:bg-secondary"
        >
          <RefreshCw className="size-3.5" />
          <span>重新加载</span>
        </button>
      </div>
    )
  }

  const compactChatHeader = page === 'chat' && (compact || embedded)

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
      {/* Top Navigation Bar (collapsed into ChatView's unified 1-row bar on mobile / embedded) */}
      {!compactChatHeader ? (
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border/60 bg-card/65 px-2.5 py-1.5 sm:h-11 sm:flex-nowrap sm:gap-3 sm:px-3.5 sm:py-0">
          {!embedded ? (
            <div className="order-1 flex min-w-0 items-center gap-2">
              {page === 'chat' ? (
                <button
                  type="button"
                  onClick={backToBoard}
                  className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                  title="返回看板"
                  aria-label="返回看板"
                >
                  <ArrowLeft className="size-4" />
                </button>
              ) : null}
              <span className="text-[13px] font-semibold tracking-tight sm:text-[13.5px]">qin-code</span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-secondary/45 px-2 py-0.5 text-[10.5px] text-muted-foreground sm:text-[11px]">
                <span
                  className={cn(
                    'inline-block size-1.5 rounded-full',
                    connBadge.tone === 'run'
                      ? 'bg-[var(--qb-run)]'
                      : connBadge.tone === 'wait'
                        ? 'bg-[var(--qb-wait)]'
                        : 'bg-destructive'
                  )}
                />
                <span>{connBadge.text}</span>
              </span>
            </div>
          ) : connBadge.tone !== 'run' ? (
            <span
              className="order-1 inline-flex shrink-0 items-center gap-1 rounded-full border border-border/60 bg-secondary/45 px-2 py-0.5 text-[10.5px] text-muted-foreground"
              title={connBadge.text}
            >
              <span
                className={cn(
                  'inline-block size-1.5 rounded-full',
                  connBadge.tone === 'wait' ? 'bg-[var(--qb-wait)]' : 'bg-destructive'
                )}
              />
              <span>{connBadge.text}</span>
            </span>
          ) : null}

          {page === 'board' ? (
            <div className="order-3 flex w-full min-w-0 items-center gap-1.5 sm:order-2 sm:w-auto sm:flex-1 sm:justify-center sm:gap-2">
              <div className="relative flex w-full min-w-0 items-center sm:max-w-xs">
                <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索会话、目录、任务"
                  aria-label="搜索会话"
                  className="h-7 w-full rounded-lg border border-border/70 bg-background/60 pl-8 pr-2.5 text-[12px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
                />
              </div>
              <div className="inline-flex shrink-0 rounded-lg border border-border/70 bg-background/50 p-0.5 text-[11.5px]" role="group">
                <button
                  type="button"
                  aria-pressed={prefs.filter === 'active'}
                  onClick={() => savePrefs({ filter: 'active' })}
                  className={cn(
                    'rounded-md px-2 py-0.5 transition-colors sm:px-2.5',
                    prefs.filter === 'active' ? 'bg-primary text-primary-foreground font-medium' : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  活跃
                </button>
                <button
                  type="button"
                  aria-pressed={prefs.filter === 'all'}
                  onClick={() => savePrefs({ filter: 'all' })}
                  className={cn(
                    'rounded-md px-2 py-0.5 transition-colors sm:px-2.5',
                    prefs.filter === 'all' ? 'bg-primary text-primary-foreground font-medium' : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  全部
                </button>
              </div>
            </div>
          ) : (
            <div className="order-3 hidden flex-1 sm:block" />
          )}

          {!embedded ? (
            <div className="order-2 flex shrink-0 items-center gap-2 sm:order-3">
              {lastRefresh ? (
                <span className="hidden text-[11px] text-muted-foreground sm:inline">{relTime(lastRefresh)}</span>
              ) : null}
              <button
                type="button"
                onClick={handleRefresh}
                className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                title="刷新"
                aria-label="刷新"
              >
                <RefreshCw className="size-3.5" />
              </button>
            </div>
          ) : null}
        </header>
      ) : null}

      {/* Main Content */}
      {page === 'board' || !activeSession ? (
        <BoardView
          model={boardModel}
          problem={problem}
          commanderConfig={prefs.commander}
          commanderLaunching={commanderLaunching}
          onSelectDir={(dir) => {
            followProjectRef.current = false
            savePrefs({ dir })
          }}
          onOpenSession={openSession}
          onOpenCommander={(existing) => void openCommander(existing)}
          onOpenCommanderSettings={openCommanderSettings}
          onRestartService={() => void handleRestartService()}
          onRetry={handleRefresh}
          onNotice={notify}
        />
      ) : (
        <React.Suspense fallback={<ChatLoadingSkeleton onBack={backToBoard} />}>
          <ChatView
            meta={activeSession}
            chatState={chatState}
            linkState={linkState}
            linkError={linkError}
            compactHeader={compactChatHeader}
            connTone={connBadge.tone}
            connLabel={connBadge.text}
            onBack={backToBoard}
            models={mergedModels}
            routes={mergedRoutes}
            permissionMode={activePermissionMode}
            skills={slashCatalog.skills}
            commands={slashCatalog.commands}
            todos={todos}
            todoError={todoError}
            todoOpen={prefs.todoOpen}
            panelTab={prefs.panelTab}
            panelWidth={prefs.panelWidth}
            chatWidth={prefs.chatWidth}
            filesApi={filesApi}
            fsRev={fsRev}
            bookmarks={bookmarksBySession[activeSession.session_id] || []}
            onToggleBookmark={handleToggleBookmark}
            onRemoveBookmark={handleRemoveBookmark}
            parentSession={parentSession}
            onToggleTodo={() => savePrefs({ todoOpen: !prefsRef.current.todoOpen })}
            onPanelTab={(panelTab) => savePrefs({ panelTab, todoOpen: true })}
            onPanelWidth={(w) => savePrefs({ panelWidth: clampBoardPanelWidth(w) })}
            onChatWidth={(chatWidth) => savePrefs({ chatWidth })}
            onReferencePath={(path) => appendDraft(`\`${path}\` `)}
            onOpenParent={openSession}
            onOpenCommanderSettings={openCommanderSettings}
            onSend={(payload) => void handleSend(payload)}
            onStop={() => void handleStop()}
            onCancelSoftInterrupts={() => void handleCancelSoftInterrupts()}
            onSendPendingSoft={(itemId) => void handleSendPendingSoft(itemId)}
            onWithdrawPendingSoft={(itemId) => void handleWithdrawPendingSoft(itemId)}
            onRewind={(idx, txt) => void handleRewind(idx, txt)}
            onUndoRewind={() => void handleUndoRewind()}
            onNotice={notify}
            canUndoRewind={canUndoRewind}
            externalDraft={composerDraft}
            onRespondPermission={(reqId, dec) => void handleRespondPermission(reqId, dec)}
            onRespondAsk={(reqId, answers, cancelled) => void handleRespondAsk(reqId, answers, cancelled)}
            onSelectModel={(m) => void handleSelectModel(m)}
            onSelectEffort={(eff) => void handleSelectEffort(eff)}
            onTogglePermission={(mode) => void handleTogglePermission(mode)}
            onCompact={() => void handleCompact()}
            onClear={() => void handleClear()}
            onRename={() => void handleRename()}
            orgState={orgState}
            onResyncOrg={handleResyncOrg}
            onResolveOrgAction={handleResolveOrgAction}
            onPeekOrgNode={handlePeekOrgNode}
            onLoadOrgNodeTodos={handleLoadOrgNodeTodos}
            onSteerOrgNode={handleSteerOrgNode}
            onAbortOrgNode={handleAbortOrgNode}
            onSwitchToOrgNode={handleSwitchToOrgNode}
          />
        </React.Suspense>
      )}

      {/* Commander Settings Modal (lazy-loaded on first open) */}
      {settingsOpen ? (
        <React.Suspense fallback={null}>
          <CommanderSettingsDialog
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            config={prefs.commander}
            notifications={prefs.notifications}
            pet={prefs.pet}
            models={mergedModels}
            routes={mergedRoutes}
            hasLiveCommander={!!(boardModel?.commander?.root.live || (activeSession && isCommander(activeSession)))}
            activeProjectPath={projectPath}
            onSave={handleSaveCommanderConfig}
            onSaveNotifications={handleSaveNotifications}
            onSavePet={handleSavePet}
            onTestNotification={handleTestNotification}
          />
        </React.Suspense>
      ) : null}

      {/* Docked Hub Commander Pet (desktop corner companion when host floating API is absent or failed) */}
      {shouldShowDockedPetFallback({
        enabled: prefs.pet.enabled,
        page,
        compact,
        embedded,
        hasFloatingApi: typeof se?.window?.openFloating === 'function',
        floatingState: floatingWindowState
      }) ? (
        <React.Suspense fallback={null}>
          <CommanderPetWidget
            mode="docked"
            style={prefs.pet.style}
            state={petStatus.state}
            bubble={petBubbleDismissed ? null : petStatus.bubble}
            urgent={petStatus.urgent}
            showBubble={prefs.pet.showBubble}
            gazeTracking={prefs.pet.gazeTracking}
            onActivate={handleActivatePet}
            onDismissBubble={handleDismissPetBubble}
            onChangeStyle={handleChangePetStyle}
            onToggleBubble={handleTogglePetBubble}
            onToggleGaze={handleTogglePetGaze}
            onClose={handleClosePet}
          />
        </React.Suspense>
      ) : null}

      {/* Toast */}
      {toastMsg ? (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-full border border-border bg-popover/95 px-4 py-1.5 text-[12px] text-popover-foreground shadow-xl"
        >
          {toastMsg}
        </div>
      ) : null}
    </div>
  )
}
