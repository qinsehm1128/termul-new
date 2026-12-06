import type { ShellInfo, TerminalSpawnOptions } from '@shared/types/ipc.types'
import { RefreshCcw, Unplug, X } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router-dom'
// Import useShallow for selective re-rendering
import { useShallow } from 'zustand/shallow'
import { TerminalAgentSurface } from '@/components/terminal/TerminalAgentSurface'
import { Skeleton } from '@/components/ui/skeleton'
import { AgentIcon } from '@/features/agent-session/agents/AgentIcon'
import { AgentLauncher } from '@/features/agent-session/agents/AgentLauncher'
import { useAcpStore } from '@/features/agent-session/stores/acp-store'
import { useConversationStore } from '@/features/agent-session/stores/conversation-store'
import { useAddCommand } from '@/hooks/use-command-history'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import { usePaneDnd } from '@/hooks/use-pane-dnd'
import { agentHooksApi } from '@/lib/agent-hooks-api'
import { resolveConversationSessionId } from '@/lib/conversation-binding'
import { logFrontendError } from '@/lib/log-api'
import { cn } from '@/lib/utils'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalActions, useTerminalStore } from '@/stores/terminal-store'
import type { AgentChatTab, WorkspaceTab } from '@/stores/workspace-store'
import { getAllLeafPanes, retireTerminalRecord, useWorkspaceStore } from '@/stores/workspace-store'
import type { LeafNode } from '@/types/workspace.types'
import { DropZoneOverlay } from './DropZoneOverlay'
import { SplitPaneLanding } from './SplitPaneLanding'
import { WorkspaceTabBar } from './WorkspaceTabBar'

/** Inactive tabs stay mounted but must not intercept clicks on the active tab beneath. */
const INACTIVE_TAB_PANE_CLASS = 'w-full h-full absolute inset-0 invisible pointer-events-none'

const AgentChatPanel = lazy(() =>
  import('@/features/agent-session/chat/AgentChatPanel').then((m) => ({
    default: m.AgentChatPanel
  }))
)
const BrowserPanel = lazy(() =>
  import('@/components/browser/BrowserPanel').then((m) => ({ default: m.BrowserPanel }))
)
const ConnectedTerminal = lazy(() =>
  import('@/components/terminal/ConnectedTerminal').then((m) => ({ default: m.ConnectedTerminal }))
)
const EditorPanel = lazy(() =>
  import('@/components/editor/EditorPanel').then((m) => ({ default: m.EditorPanel }))
)
const GitHistoryPanel = lazy(() =>
  import('@/components/git/GitHistoryPanel').then((m) => ({ default: m.GitHistoryPanel }))
)
const GitPanel = lazy(() =>
  import('@/components/git/GitPanel').then((m) => ({ default: m.GitPanel }))
)

/** Lightweight Suspense fallback for lazy-loaded panes (reuses Skeleton). */
function PaneSkeleton(): React.JSX.Element {
  return <Skeleton className="h-full w-full" />
}

function ConversationAgentChatPanel({
  tab,
  paneId,
  isVisible
}: {
  tab: AgentChatTab
  paneId: string
  isVisible: boolean
}): React.JSX.Element {
  const sessionId = useAcpStore((state) => {
    if (tab.sessionId) return tab.sessionId
    if (!tab.conversationId) return null
    return resolveConversationSessionId(state, tab.conversationId)
  })
  const opening = useConversationStore((state) =>
    tab.conversationId ? state.openingById[tab.conversationId] === true : false
  )

  if (!sessionId) {
    if (opening) return <PaneSkeleton />
    // This tab already owns a Conversation; the launcher is its restart
    // surface, not a new-chat composer. Name the target explicitly — the
    // launcher deliberately no longer infers one from the sidebar selection.
    return <AgentLauncher paneId={paneId} continueConversationId={tab.conversationId} />
  }
  return <AgentChatPanel sessionId={sessionId} paneId={paneId} isVisible={isVisible} />
}

interface PaneContentProps {
  pane: LeafNode
  onAddTerminal?: (paneId: string, shell?: ShellInfo) => void
  onSplitTerminal?: (paneId: string, position: 'left' | 'right' | 'top' | 'bottom') => void
  onAddBrowserTab?: (paneId: string) => void
  onCloseTerminal?: (id: string, tabId: string) => void
  onTerminateTerminal?: (id: string, tabId: string) => void
  onRenameTerminal?: (id: string, name: string) => void
  onCloseEditorTab?: (filePath: string) => void
  closingTerminalIds?: string[]
  defaultShell?: string
}

export function PaneContent({
  pane,
  onAddTerminal,
  onSplitTerminal,
  onAddBrowserTab,
  onCloseTerminal,
  onTerminateTerminal,
  onRenameTerminal,
  onCloseEditorTab,
  closingTerminalIds = [],
  defaultShell
}: PaneContentProps): React.JSX.Element {
  const { t } = useTranslation(['workspace', 'terminal'])
  const location = useLocation()
  const isConversationWorkspace = location.pathname.startsWith('/c/')
  const addCommandToHistory = useAddCommand()
  // CRITICAL FIX: Get terminal IDs from this pane's tabs
  const terminalIdsInPane = useMemo(
    () => new Set(pane.tabs.filter((t) => t.type === 'terminal').map((t) => t.terminalId)),
    [pane.tabs]
  )

  // Subscribe to terminals referenced by this pane's tabs. Do not filter by
  // active projectId: conversation-scoped terminals must still render, and
  // stale project-id mismatches previously produced a blank pane.
  const terminalsInPane = useTerminalStore(
    useShallow((state) => state.terminals.filter((t) => terminalIdsInPane.has(t.id)))
  )

  // FIX: Batch workspace store subscriptions with useShallow to prevent cascading re-renders
  const { activePaneId, fullscreenPaneId, agentLauncherPaneId, setActivePane } = useWorkspaceStore(
    useShallow((state) => ({
      activePaneId: state.activePaneId,
      fullscreenPaneId: state.fullscreenPaneId,
      agentLauncherPaneId: state.agentLauncherPaneId,
      setActivePane: state.setActivePane
    }))
  )

  const hasMultiplePanes = useWorkspaceStore((state) => getAllLeafPanes(state.root).length > 1)

  const { setTerminalPtyId } = useTerminalActions()
  const { isDragging, previewTarget } = usePaneDnd()
  const isMobileWebShell = useMobileWebShell()

  const isFullscreenPane = fullscreenPaneId === pane.id
  const isActivePane = activePaneId === pane.id
  const activeTab = pane.tabs.find((t) => t.id === pane.activeTabId)
  const activeTerminalIdInPane = activeTab?.type === 'terminal' ? activeTab.terminalId : null
  const panePreviewPosition =
    previewTarget?.paneId === pane.id && !isFullscreenPane ? previewTarget.position : null

  /**
   * Identity of everything the per-terminal props below close over.
   *
   * `terminalsInPane` gets a new reference whenever ANY terminal in the pane
   * reports activity (a busy terminal does so every couple of seconds), but
   * none of those updates touch the fields these props are built from.
   * Deriving the props from this key instead keeps their identity stable
   * across activity churn, and changes it exactly when a captured value does.
   */
  const terminalPropsKey = useMemo(
    () =>
      terminalsInPane
        .map((terminal) =>
          [
            terminal.id,
            terminal.ptyId ?? '',
            terminal.conversationId ?? '',
            terminal.projectId ?? '',
            terminal.shell ?? '',
            terminal.cwd ?? '',
            terminal.name
          ].join('')
        )
        .join(''),
    [terminalsInPane]
  )

  /**
   * Stable per-terminal props for `ConnectedTerminal`.
   *
   * `ConnectedTerminal` is `memo()`'d (ConnectedTerminal.tsx), but a fresh
   * `spawnOptions` object literal and three inline arrows per render defeated
   * that entirely — every terminal in the pane re-rendered whenever any one of
   * them saw output, and again on every tab switch.
   *
   * Identity must track the captured values rather than being frozen outright:
   * the component stores these callbacks in refs during render, so skipping a
   * re-render also skips the ref update and would leave a stale closure (e.g.
   * command history filed under a terminal's previous name).
   */
  const closeDeadTerminal = useCallback(
    (terminalId: string, tabId: string) => {
      if (onCloseTerminal) {
        onCloseTerminal(terminalId, tabId)
        return
      }
      retireTerminalRecord(terminalId)
      const workspace = useWorkspaceStore.getState?.()
      if (workspace?.closeTab) {
        workspace.closeTab(pane.id, tabId)
      }
    },
    [onCloseTerminal, pane.id]
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: terminalPropsKey is the value-identity of terminalsInPane; depending on the array itself would rebuild on activity churn
  const stableTerminalProps = useMemo(() => {
    const byTerminalId = new Map<
      string,
      {
        spawnOptions: TerminalSpawnOptions
        onBoundToStoreTerminal: (ptyId: string) => void
        onCommand: (command: string) => void
        onClose: () => void
      }
    >()

    for (const terminal of terminalsInPane) {
      const tabId = `term-${terminal.id}`
      byTerminalId.set(terminal.id, {
        spawnOptions: {
          conversationId: terminal.conversationId,
          projectId: terminal.projectId,
          shell: terminal.shell,
          cwd: terminal.cwd
        },
        onBoundToStoreTerminal: (ptyId: string) => {
          if (terminal.ptyId !== ptyId) {
            setTerminalPtyId(terminal.id, ptyId)
          }
        },
        onCommand: (command: string) => {
          // History is keyed by project; a terminal without one
          // has nowhere to be filed.
          if (!terminal.projectId) return
          void addCommandToHistory(command, terminal.name, terminal.id, terminal.projectId)
        },
        onClose: () => {
          closeDeadTerminal(terminal.id, tabId)
        }
      })
    }

    return byTerminalId
  }, [terminalPropsKey, setTerminalPtyId, addCommandToHistory, closeDeadTerminal])

  // Agent loading: show pulsing icon for a minimum duration after the terminal
  // is first seen. The xterm renderer attaches almost instantly (same frame),
  // so rendererAttachmentCount alone isn't enough for a visible loading state.
  const [agentLoadingIds, setAgentLoadingIds] = useState<Set<string>>(new Set())
  const [retryingTerminalIds, setRetryingTerminalIds] = useState<Set<string>>(new Set())
  const agentLoadingTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const prevAgentTerminalIdsRef = useRef<string[]>([])
  const AGENT_LOADING_MS = 1500

  // Detect newly appeared agent terminals and start loading timers.
  // This runs after every render where terminalsInPane changes (useShallow).
  useEffect(() => {
    const currentIds = terminalsInPane
      .filter((t) => t.kind === 'agent' && t.agentId && t.ptyId)
      .map((t) => t.id)
    const prevIds = prevAgentTerminalIdsRef.current
    prevAgentTerminalIdsRef.current = currentIds

    for (const id of currentIds) {
      if (!prevIds.includes(id) && !agentLoadingTimers.current.has(id)) {
        // New agent terminal — add to loading set with a minimum duration.
        setAgentLoadingIds((prev) => new Set(prev).add(id))
        agentLoadingTimers.current.set(
          id,
          setTimeout(() => {
            setAgentLoadingIds((prev) => {
              const next = new Set(prev)
              next.delete(id)
              return next
            })
            agentLoadingTimers.current.delete(id)
          }, AGENT_LOADING_MS)
        )
      }
    }
  }, [terminalsInPane])

  const handleFocus = useCallback(() => {
    if (!isActivePane) {
      setActivePane(pane.id)
    }
    // Clicking into the pane is an explicit acknowledgment of its visible terminal:
    // clear the finished-terminal highlight. This is the ONLY clear path — we do not
    // auto-clear on tab-switch or remount, so a flagged background tab keeps its border
    // until the user actually looks at it.
    if (activeTerminalIdInPane) {
      const store = useTerminalStore.getState()
      const term = store.terminals.find((t) => t.id === activeTerminalIdInPane)
      if (term?.needsAttention) {
        store.setTerminalNeedsAttention(activeTerminalIdInPane, false)
      }
    }
  }, [isActivePane, setActivePane, pane.id, activeTerminalIdInPane])

  // Keyboard parity for the mouse acknowledgment above: a keystroke directed at this
  // pane's visible terminal is an explicit "I'm looking at it" signal, so clear the
  // highlight. Capture phase + a real key event means this never fires on a passive
  // tab-switch (which only auto-focuses the terminal, no keypress), avoiding the
  // flash-and-vanish that auto-clear-on-visibility caused.
  const handleKeyDownCapture = useCallback(() => {
    if (!activeTerminalIdInPane) return
    const store = useTerminalStore.getState()
    const term = store.terminals.find((t) => t.id === activeTerminalIdInPane)
    if (term?.needsAttention) {
      store.setTerminalNeedsAttention(activeTerminalIdInPane, false)
    }
  }, [activeTerminalIdInPane])

  const retryDisconnectedTerminal = useCallback(async (terminalId: string): Promise<void> => {
    setRetryingTerminalIds((current) => new Set(current).add(terminalId))
    try {
      const store = useTerminalStore.getState()
      const terminal = store.terminals.find((candidate) => candidate.id === terminalId)
      if (!terminal) return

      let ptyGone = false
      if (terminal.conversationId) {
        const result = await store.resumeTerminalResource(terminalId)
        if (result.success) return
        void logFrontendError({
          level: 'warn',
          source: 'pane-content.terminal-resume',
          message: `code=${result.code} terminalRecordId=${terminalId}`
        })
        if (result.code === 'TERMINAL_GONE' || result.code === 'TERMINAL_NOT_FOUND') {
          ptyGone = true
        } else {
          return
        }
      } else if (terminal.ptyId) {
        const acquired = await store.acquireTerminalClaim(terminal.ptyId)
        if (acquired.status === 'acquired') return
        void logFrontendError({
          level: 'warn',
          source: 'pane-content.terminal-resume',
          message: `code=CLAIM_${acquired.status.toUpperCase()} terminalRecordId=${terminalId}`
        })
        ptyGone = true
      } else {
        ptyGone = true
      }

      if (!ptyGone) return

      // Try host-authorized hook resume when the terminal carries a trusted
      // hook descriptor reference. Resume argv is resolved strictly on the host.
      const descriptorRef = terminal.agentDescriptor
        ? {
            descriptorId: terminal.agentDescriptor.descriptorId,
            generation: terminal.agentDescriptor.generation
          }
        : terminal.agentSession?.descriptor_ref
          ? {
              descriptorId: terminal.agentSession.descriptor_ref.descriptor_id,
              generation: terminal.agentSession.descriptor_ref.generation
            }
          : null
      const projectId = terminal.projectId || useProjectStore.getState?.()?.activeProjectId || ''
      if (
        descriptorRef &&
        projectId &&
        typeof agentHooksApi?.resumePlan === 'function' &&
        typeof agentHooksApi?.resumeSpawn === 'function'
      ) {
        try {
          const plan = await agentHooksApi.resumePlan({
            descriptor_id: descriptorRef.descriptorId,
            project_id: projectId,
            expected_generation: descriptorRef.generation
          })
          const restored = await agentHooksApi.resumeSpawn({
            plan_id: plan.plan_id,
            descriptor_id: descriptorRef.descriptorId,
            expected_generation: descriptorRef.generation
          })
          const oldPtyId = terminal.ptyId
          useTerminalStore.setState((state) => {
            const nextIndex = new Map(state.ptyIdIndex)
            if (oldPtyId) nextIndex.delete(oldPtyId)
            nextIndex.set(restored.pty_id, terminalId)
            return {
              terminals: state.terminals.map((candidate) =>
                candidate.id === terminalId
                  ? {
                      ...candidate,
                      ptyId: restored.pty_id,
                      claim: undefined,
                      resumeCursor: 0,
                      healthStatus: 'running',
                      agentDescriptor: {
                        descriptorId: descriptorRef.descriptorId,
                        generation: restored.generation
                      },
                      ...(candidate.agentSession
                        ? {
                            agentSession: {
                              ...candidate.agentSession,
                              descriptor_ref: {
                                descriptor_id: descriptorRef.descriptorId,
                                generation: restored.generation
                              }
                            }
                          }
                        : {})
                    }
                  : candidate
              ),
              ptyIdIndex: nextIndex
            }
          })
          if (terminal.conversationId) {
            await useTerminalStore.getState().resumeTerminalResource(terminalId)
          }
          return
        } catch (error) {
          void logFrontendError({
            level: 'warn',
            source: 'pane-content.terminal-resume',
            message: `hook resume refused terminalRecordId=${terminalId} reason=${error instanceof Error ? error.message : String(error)}`
          })
        }
      }

      // Plain shell or ineligible hook session: cleanly respawn in place in the
      // same project, cwd, and shell so the tab becomes usable again.
      const restarted = await useTerminalStore.getState().restartTerminalResource(terminalId)
      if (!restarted) {
        void logFrontendError({
          level: 'warn',
          source: 'pane-content.terminal-resume',
          message: `respawn failed for disconnected terminalRecordId=${terminalId}`
        })
      }
    } finally {
      setRetryingTerminalIds((current) => {
        const next = new Set(current)
        next.delete(terminalId)
        return next
      })
    }
  }, [])

  const previewSpaceClass =
    panePreviewPosition === 'left'
      ? 'pl-6'
      : panePreviewPosition === 'right'
        ? 'pr-6'
        : panePreviewPosition === 'top'
          ? 'pt-6'
          : panePreviewPosition === 'bottom'
            ? 'pb-6'
            : ''

  const previewTranslateClass =
    panePreviewPosition === 'left'
      ? 'translate-x-2'
      : panePreviewPosition === 'right'
        ? '-translate-x-2'
        : panePreviewPosition === 'top'
          ? 'translate-y-2'
          : panePreviewPosition === 'bottom'
            ? '-translate-y-2'
            : ''

  const handleAddTerminalForPane = useMemo(
    () => (onAddTerminal ? (shell?: ShellInfo) => onAddTerminal(pane.id, shell) : undefined),
    [onAddTerminal, pane.id]
  )
  const handleAddBrowserTabForPane = useMemo(
    () => (onAddBrowserTab ? () => onAddBrowserTab(pane.id) : undefined),
    [onAddBrowserTab, pane.id]
  )
  // Bound to *this* pane rather than the active one: a right-click reaches a
  // terminal without focusing its pane, and splitting whichever pane happened
  // to be active would put the new terminal somewhere the user never pointed.
  const handleSplitTerminalForPane = useMemo(
    () =>
      onSplitTerminal
        ? (position: 'left' | 'right' | 'top' | 'bottom') => onSplitTerminal(pane.id, position)
        : undefined,
    [onSplitTerminal, pane.id]
  )

  return (
    <div
      data-pane-id={pane.id}
      className={cn(
        'flex flex-col h-full relative',
        isActivePane &&
          hasMultiplePanes &&
          !isFullscreenPane &&
          'shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.34)]',
        isFullscreenPane && 'overflow-hidden shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.34)]'
      )}
      // Capture, not bubble: the terminal surface stops `mousedown` from
      // propagating, so a bubble listener never heard a click (or the
      // right-click that opens the split menu) inside a terminal and the store
      // kept naming some other pane active.
      onMouseDownCapture={handleFocus}
      onKeyDownCapture={handleKeyDownCapture}
    >
      {!isMobileWebShell && (
        <WorkspaceTabBar
          paneId={pane.id}
          tabs={pane.tabs}
          activeTabId={pane.activeTabId}
          closingTerminalIds={closingTerminalIds}
          onAddTerminal={handleAddTerminalForPane}
          onAddBrowserTab={handleAddBrowserTabForPane}
          onCloseTerminal={onCloseTerminal}
          onTerminateTerminal={onTerminateTerminal}
          onRenameTerminal={onRenameTerminal}
          onCloseEditorTab={onCloseEditorTab}
          defaultShell={defaultShell}
        />
      )}

      <div className="flex-1 overflow-hidden bg-terminal-bg relative h-full">
        <div
          className={cn(
            'w-full h-full relative transition-all duration-150 ease-out',
            previewSpaceClass
          )}
        >
          {(panePreviewPosition === 'left' || panePreviewPosition === 'right') && (
            <div
              className={cn(
                'pointer-events-none absolute top-0 bottom-0 w-4 border-primary/35 bg-primary/8',
                panePreviewPosition === 'left' ? 'left-0 border-r' : 'right-0 border-l'
              )}
            />
          )}
          {(panePreviewPosition === 'top' || panePreviewPosition === 'bottom') && (
            <div
              className={cn(
                'pointer-events-none absolute left-0 right-0 h-4 border-primary/35 bg-primary/8',
                panePreviewPosition === 'top' ? 'top-0 border-b' : 'bottom-0 border-t'
              )}
            />
          )}

          <div
            className={cn(
              'w-full h-full relative transition-transform duration-150 ease-out',
              previewTranslateClass
            )}
          >
            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'terminal' } => t.type === 'terminal')
              .map((tab) => {
                const terminal = terminalsInPane.find((t) => t.id === tab.terminalId)
                const isVisible = activeTab?.id === tab.id
                if (!terminal) {
                  if (!isVisible) {
                    return null
                  }
                  const missingTitleId = `terminal-missing-${tab.terminalId}`
                  return (
                    <section
                      key={tab.id}
                      className="flex h-full w-full items-center justify-center p-6"
                      aria-labelledby={missingTitleId}
                      data-terminal-health="missing"
                    >
                      <div className="flex w-full max-w-md flex-col items-center gap-3 border border-border/50 bg-card/40 px-5 py-6 text-center">
                        <span className="flex h-10 w-10 items-center justify-center bg-muted text-muted-foreground">
                          <Unplug className="h-5 w-5" aria-hidden="true" />
                        </span>
                        <div className="space-y-2">
                          <h2 id={missingTitleId} className="text-base font-semibold">
                            {t('resume.disconnectedTitle', { ns: 'terminal' })}
                          </h2>
                          <p
                            className="text-sm leading-relaxed text-muted-foreground"
                            role="status"
                            aria-live="polite"
                          >
                            {t('resume.disconnectedDescription', { ns: 'terminal' })}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center justify-center gap-2">
                          <button
                            type="button"
                            className="inline-flex min-h-9 items-center justify-center gap-1.5 border border-border/60 bg-background px-3 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            onClick={() => closeDeadTerminal(tab.terminalId, tab.id)}
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                            {t('resume.closeTerminal', { ns: 'terminal' })}
                          </button>
                        </div>
                      </div>
                    </section>
                  )
                }
                if (terminal.healthStatus === 'disconnected') {
                  const isRetrying = retryingTerminalIds.has(terminal.id)
                  const disconnectedTitleId = `terminal-disconnected-${terminal.id}`
                  return (
                    <section
                      key={tab.id}
                      className={cn(
                        isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS,
                        'flex items-center justify-center p-6'
                      )}
                      aria-labelledby={disconnectedTitleId}
                      data-terminal-health="disconnected"
                    >
                      <div className="flex w-full max-w-md flex-col items-center gap-3 border border-border/50 bg-card/40 px-5 py-6 text-center">
                        <span className="flex h-10 w-10 items-center justify-center bg-muted text-muted-foreground">
                          <Unplug className="h-5 w-5" aria-hidden="true" />
                        </span>
                        <div className="space-y-2">
                          <h2 id={disconnectedTitleId} className="text-base font-semibold">
                            {t('resume.disconnectedTitle', { ns: 'terminal' })}
                          </h2>
                          <p
                            className="text-sm leading-relaxed text-muted-foreground"
                            role="status"
                            aria-live="polite"
                          >
                            {t('resume.disconnectedDescription', { ns: 'terminal' })}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center justify-center gap-2">
                          <button
                            type="button"
                            className="inline-flex min-h-9 items-center justify-center gap-2 bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                            disabled={isRetrying}
                            onClick={() => void retryDisconnectedTerminal(terminal.id)}
                          >
                            <RefreshCcw
                              className={cn('h-4 w-4', isRetrying && 'animate-spin')}
                              aria-hidden="true"
                            />
                            {isRetrying
                              ? t('resume.retrying', { ns: 'terminal' })
                              : t('resume.retry', { ns: 'terminal' })}
                          </button>
                          <button
                            type="button"
                            className="inline-flex min-h-9 items-center justify-center gap-1.5 border border-border/60 bg-background px-3 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            onClick={() => closeDeadTerminal(terminal.id, tab.id)}
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                            {t('resume.closeTerminal', { ns: 'terminal' })}
                          </button>
                        </div>
                      </div>
                    </section>
                  )
                }
                // CRITICAL: Only skip rendering if terminal doesn't have a PTY
                // ID yet — this prevents spawn loops when workspace tabs aren't
                // fully synced. For agent terminals with a ptyId, ConnectedTerminal
                // MUST mount so it can attach the renderer (which sets
                // rendererAttachmentCount to 1). Instead of blocking the mount,
                // we overlay the agent loading icon on top until the renderer
                // attaches — see the overlay div after ConnectedTerminal.
                if (!terminal.ptyId) {
                  const isAgent = terminal.kind === 'agent' && !!terminal.agentId
                  return (
                    <div
                      key={tab.id}
                      className={
                        isVisible
                          ? 'w-full h-full flex flex-col items-center justify-center gap-3'
                          : 'hidden'
                      }
                    >
                      {isAgent ? (
                        <>
                          <span className="animate-pulse motion-reduce:animate-none">
                            <AgentIcon agentId={terminal.agentId!} className="h-16 w-16" />
                          </span>
                          <span className="text-sm text-muted-foreground">
                            {t('pane.starting', { name: terminal.agentName ?? terminal.name })}
                          </span>
                        </>
                      ) : (
                        <span className="text-sm text-muted-foreground">
                          {t('pane.connecting')}
                        </span>
                      )}
                    </div>
                  )
                }
                const isAgentLoading =
                  terminal.kind === 'agent' &&
                  !!terminal.agentId &&
                  agentLoadingIds.has(terminal.id)
                const stableProps = stableTerminalProps.get(terminal.id)
                return (
                  <div
                    key={tab.id}
                    className={cn(
                      isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS,
                      // A quiet inset warning keeps a finished background terminal
                      // visible without competing with pane focus or drop previews.
                      terminal.needsAttention && 'shadow-[inset_0_0_0_1px_hsl(var(--warning)/0.65)]'
                    )}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <TerminalAgentSurface
                        terminalId={terminal.id}
                        ptyId={terminal.ptyId}
                        isVisible={isVisible}
                      >
                        {(terminalVisible) => (
                          <ConnectedTerminal
                            terminalId={terminal.ptyId}
                            storeTerminalId={terminal.id}
                            autoSpawn={false}
                            spawnOptions={stableProps?.spawnOptions}
                            onBoundToStoreTerminal={stableProps?.onBoundToStoreTerminal}
                            onCommand={stableProps?.onCommand}
                            initialScrollback={terminal.pendingScrollback}
                            initialModes={terminal.pendingModes}
                            className="w-full h-full"
                            isVisible={terminalVisible}
                            onSplit={handleSplitTerminalForPane}
                            onClose={stableProps?.onClose}
                          />
                        )}
                      </TerminalAgentSurface>
                    </Suspense>
                    {/* Agent loading overlay: shown until ConnectedTerminal attaches
											the renderer (rendererAttachmentCount flips to 1). Covers the
											xterm div with a centered pulsing icon so the user sees feedback. */}
                    {isAgentLoading && (
                      <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-background/95">
                        <span className="animate-pulse motion-reduce:animate-none">
                          <AgentIcon
                            agentId={terminal.agentId!}
                            name={terminal.agentName}
                            className="h-16 w-16"
                          />
                        </span>
                        <span className="text-sm text-muted-foreground">
                          {t('pane.starting', { name: terminal.agentName ?? terminal.name })}
                        </span>
                      </div>
                    )}
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'editor' } => t.type === 'editor')
              .map((tab) => {
                const isVisible = activeTab?.id === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <EditorPanel filePath={tab.filePath} isVisible={isVisible} />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'browser' } => t.type === 'browser')
              .map((tab) => {
                const isVisible = activeTab?.id === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <BrowserPanel browserTabId={tab.browserTabId} isVisible={isVisible} />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'git' } => t.type === 'git')
              .map((tab) => {
                const isVisible = activeTab?.id === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <GitPanel cwd={tab.cwd} isVisible={isVisible} />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'git-history' } => t.type === 'git-history')
              .map((tab) => {
                const isVisible = activeTab?.id === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <GitHistoryPanel cwd={tab.cwd} isVisible={isVisible} />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'agent-chat' } => t.type === 'agent-chat')
              .map((tab) => {
                const isVisible = activeTab?.id === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <ConversationAgentChatPanel
                        tab={tab}
                        paneId={pane.id}
                        isVisible={isVisible}
                      />
                    </Suspense>
                  </div>
                )
              })}

            {(() => {
              const hasRenderableContent = pane.tabs.length > 0
              if (hasRenderableContent) return null
              if (isConversationWorkspace) {
                return (
                  <div className="absolute inset-0">
                    <AgentLauncher paneId={pane.id} />
                  </div>
                )
              }
              const handleLaunchDefaultAgent = (): void => {
                const ws = useWorkspaceStore.getState?.()
                ws?.setActivePane?.(pane.id)
                ws?.showAgentLauncher?.(pane.id)
              }
              const handleQuickOpenFile = (): void => {
                useWorkspaceStore.getState?.()?.setActivePane?.(pane.id)
                window.dispatchEvent(
                  new KeyboardEvent('keydown', {
                    key: 'k',
                    ctrlKey: true,
                    metaKey: true,
                    bubbles: true
                  })
                )
              }
              return (
                <SplitPaneLanding
                  paneId={pane.id}
                  onLaunchAgent={handleLaunchDefaultAgent}
                  onNewTerminal={handleAddTerminalForPane}
                  onOpenBrowser={handleAddBrowserTabForPane}
                  onQuickOpenFile={handleQuickOpenFile}
                />
              )
            })()}
          </div>
        </div>

        {isDragging && !isFullscreenPane && <DropZoneOverlay paneId={pane.id} />}
      </div>

      {/* ADR-004.5 overlay: pane-level so Ctrl+T covers tab bar + content. */}
      {agentLauncherPaneId === pane.id ? (
        <div
          className="absolute inset-0 z-30 flex flex-col bg-background/95 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label={t('pane.agentLauncher')}
          onKeyDown={(e) => {
            if (e.key === 'Escape') useWorkspaceStore.getState().hideAgentLauncher()
          }}
        >
          <button
            type="button"
            className="absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            title={t('pane.closeAgentLauncherEsc')}
            aria-label={t('pane.closeAgentLauncher')}
            onClick={() => useWorkspaceStore.getState().hideAgentLauncher()}
          >
            <X className="h-4 w-4" />
          </button>
          <AgentLauncher paneId={pane.id} />
        </div>
      ) : null}
    </div>
  )
}
