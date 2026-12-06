import type { DetectedShells, ShellInfo } from '@shared/types/ipc.types'
import {
  Bot,
  ChevronDown,
  GitBranch,
  Globe,
  History,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  Terminal as TerminalIcon,
  X as XIcon
} from 'lucide-react'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/shallow'
import { pathBasename } from '@/components/lists'
import { dispatchTerminalAgentViewAction } from '@/components/terminal/TerminalAgentSurface'
import { SpringSlidingPill } from '@/components/ui/motion-primitives'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import { TabAgentMark, TabRunMark } from '@/components/workspace/tab-marks'
import { AgentIcon } from '@/features/agent-session/agents/AgentIcon'
import { AgentBadge } from '@/features/agent-session/chat/AgentBadge'
import { AgentConnectionLamp } from '@/features/agent-session/chat/AgentConnectionLamp'
import { isAgentConnected } from '@/features/agent-session/chat/is-agent-connected'
import { useAcpStore, useAgentIdentity } from '@/features/agent-session/stores/acp-store'
import { PluginMenuItems } from '@/features/plugins/PluginMenuItems'
import { usePaneDnd } from '@/hooks/use-pane-dnd'
import { clipboardApi, shellApi } from '@/lib/api'
import { browserTabHide, browserTabShow } from '@/lib/browser-api'
import { isPreferredShell } from '@/lib/shell-api'
import { closingKeepsProcessAlive } from '@/lib/terminal-close-intent'
import { cn } from '@/lib/utils'
import { useAnnotationStore } from '@/stores/annotation-store'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { useEditorStore } from '@/stores/editor-store'
import { type GitStatusState, useGitStatusStore } from '@/stores/git-status-store'
import { useTerminalHasActivity } from '@/stores/terminal-activity-store'
import { useTerminalStore } from '@/stores/terminal-store'
import type { AgentChatTab, WorkspaceTab } from '@/stores/workspace-store'
import { editorTabId, useLeafCount, useWorkspaceStore } from '@/stores/workspace-store'
import type { TabReorderPosition } from '@/types/workspace.types'
import { EditorTab } from './EditorTab'
import { type TabBulkCloseHandlers, TabContextMenu } from './tab-context-menu'
import {
  TAB_STRIP_CLASS,
  tabActiveIndicatorClass,
  tabCloseButtonClass,
  tabToneClass as tabTone
} from './tab-tone'

/** Module-level singleton promise cache so split panes don't re-query OS shells on every mount. */
let cachedShellsPromise: Promise<DetectedShells | null> | null = null

function getCachedAvailableShells(): Promise<DetectedShells | null> {
  if (!cachedShellsPromise) {
    cachedShellsPromise = shellApi
      .getAvailableShells()
      .then((result) => {
        if (result.success) return result.data
        cachedShellsPromise = null
        return null
      })
      .catch(() => {
        cachedShellsPromise = null
        return null
      })
  }
  return cachedShellsPromise
}

// Helper to compute drop position from mouse coordinates
function computeTabPosition(target: HTMLElement, clientX: number): TabReorderPosition {
  const rect = target.getBoundingClientRect()
  const x = clientX - rect.left
  const halfWidth = rect.width / 2
  return x < halfWidth ? 'before' : 'after'
}

const TAB_SURFACE =
  'group relative flex h-full min-w-[100px] cursor-grab select-none items-center px-2.5 transition-colors duration-150 ease-[var(--ease-out)]'

function tabToneClass(isActive: boolean, isDragging: boolean, isFocusedPane = true): string {
  return cn(TAB_SURFACE, tabTone(isActive, isFocusedPane), isDragging && 'opacity-50')
}

function TabDropMark({
  isDropTarget,
  dropPosition
}: {
  isDropTarget: boolean
  dropPosition: TabReorderPosition | null
}): React.JSX.Element | null {
  if (!isDropTarget || !dropPosition) return null
  return (
    <div
      className={cn(
        'absolute top-1.5 bottom-1.5 z-10 w-px bg-primary',
        dropPosition === 'before' ? 'left-0' : 'right-0'
      )}
    />
  )
}

function TabCloseButton({
  onClose,
  disabled = false,
  isActive,
  spinning = false,
  ariaLabel
}: {
  onClose: () => void
  disabled?: boolean
  isActive: boolean
  spinning?: boolean
  ariaLabel?: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={(e) => {
        e.stopPropagation()
        if (!disabled) onClose()
      }}
      disabled={disabled}
      className={tabCloseButtonClass(isActive || spinning)}
    >
      {spinning ? <Loader2 size={11} className="animate-spin" /> : <XIcon size={11} />}
    </button>
  )
}

// Inline TerminalTab matching the style from TerminalTabBar

interface TerminalTabInlineProps extends TabBulkCloseHandlers {
  terminalId: string
  tabId: string
  paneId: string
  isActive: boolean
  isFocusedPane?: boolean
  isDragging: boolean
  isDropTarget: boolean
  dropPosition: TabReorderPosition | null
  isClosing?: boolean
  onSelect: () => void
  onClose?: () => void
  onTerminate?: (id: string, tabId: string) => void
  onRename: (name: string) => void
  onDragStart: (e: React.DragEvent) => void
  onDragOver: (e: React.DragEvent) => void
  onDragLeave: () => void
  onDrop: (e: React.DragEvent) => void
}

const TerminalTabInline = memo(function TerminalTabInline({
  terminalId,
  tabId,
  paneId,
  isActive,
  isFocusedPane = true,
  isDragging,
  isDropTarget,
  dropPosition,
  isClosing = false,
  onSelect,
  onClose,
  onTerminate,
  onRename,
  onCloseLeft,
  onCloseRight,
  onCloseOthers,
  onCloseAll,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop
}: TerminalTabInlineProps): React.JSX.Element {
  const { t } = useTranslation('workspace')
  const terminal = useTerminalStore(
    useShallow((state) => {
      const found = state.terminals.find((candidate) => candidate.id === terminalId)
      if (!found) return null
      return {
        id: found.id,
        ptyId: found.ptyId,
        name: found.name,
        cwd: found.cwd,
        projectId: found.projectId,
        kind: found.kind,
        agentId: found.agentId,
        agentName: found.agentName,
        agentState: found.agentState,
        healthStatus: found.healthStatus,
        needsAttention: found.needsAttention,
        hasActivity: found.hasActivity,
        conversationId: found.conversationId
      }
    })
  )
  const storeHasActivity = useTerminalHasActivity(terminalId)
  const hasActivity = storeHasActivity || Boolean(terminal?.hasActivity)

  const terminalName = terminal?.name ?? ''
  const folder = pathBasename(terminal?.cwd)
  const [isEditing, setIsEditing] = useState(false)
  const [editName, setEditName] = useState(terminalName)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [isEditing])

  const handleDoubleClick = useCallback(() => {
    setEditName(terminalName)
    setIsEditing(true)
  }, [terminalName])

  const handleSave = useCallback(() => {
    const trimmedName = editName.trim()
    if (trimmedName && trimmedName !== terminalName) {
      onRename(trimmedName)
    }
    setIsEditing(false)
  }, [editName, terminalName, onRename])

  const handleCancel = useCallback(() => {
    setEditName(terminalName)
    setIsEditing(false)
  }, [terminalName])

  const handleRenameFromMenu = useCallback(() => {
    setEditName(terminalName)
    setIsEditing(true)
  }, [terminalName])

  const handleClose = useCallback(() => {
    if (onClose) {
      onClose()
    } else {
      useWorkspaceStore.getState().closeTab(paneId, tabId)
    }
  }, [onClose, paneId, tabId])

  if (!terminal) {
    return (
      <div
        onClick={onSelect}
        onAuxClick={(e) => {
          if (e.button !== 1) return
          e.preventDefault()
          e.stopPropagation()
          if (!isClosing) handleClose()
        }}
        data-terminal-tab="missing"
        className={cn(
          tabToneClass(isActive, isDragging, isFocusedPane),
          'border-r border-border/50'
        )}
      >
        <TerminalIcon size={14} className="mr-2 text-muted-foreground" aria-hidden="true" />
        <span className="max-w-[120px] truncate text-2xs font-medium text-muted-foreground">
          {t('resume.disconnectedTitle', {
            ns: 'terminal',
            defaultValue: 'Disconnected terminal'
          })}
        </span>
        <TabCloseButton
          onClose={handleClose}
          disabled={isClosing}
          isActive={isActive}
          spinning={isClosing}
          ariaLabel={t('resume.closeTerminal', {
            ns: 'terminal',
            defaultValue: 'Close terminal'
          })}
        />
      </div>
    )
  }

  const isAgentTerminal = terminal.kind === 'agent' || Boolean(terminal.agentId)
  const onKill =
    onTerminate && closingKeepsProcessAlive(terminal)
      ? () => onTerminate(terminal.id, tabId)
      : undefined

  return (
    <TabContextMenu
      kind="terminal"
      path={terminal.cwd}
      isAgentTerminal={isAgentTerminal}
      onToggleTerminalChat={
        isAgentTerminal
          ? () =>
              dispatchTerminalAgentViewAction({
                terminalId: terminal.id,
                ptyId: terminal.ptyId,
                action: 'toggle'
              })
          : undefined
      }
      onSplitSideBySide={
        isAgentTerminal
          ? () =>
              dispatchTerminalAgentViewAction({
                terminalId: terminal.id,
                ptyId: terminal.ptyId,
                action: 'split'
              })
          : undefined
      }
      extraItems={
        <PluginMenuItems
          location="terminal.tab"
          target={{
            terminalId: terminal.id,
            ...(terminal.projectId ? { projectId: terminal.projectId } : {})
          }}
        />
      }
      onClose={handleClose}
      onKill={onKill}
      onRename={handleRenameFromMenu}
      isClosing={isClosing}
      onCloseLeft={onCloseLeft}
      onCloseRight={onCloseRight}
      onCloseOthers={onCloseOthers}
      onCloseAll={onCloseAll}
    >
      <div
        draggable={!isEditing}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onClick={onSelect}
        onAuxClick={(e) => {
          if (e.button !== 1) return
          e.preventDefault()
          e.stopPropagation()
          if (!isClosing) {
            handleClose()
          }
        }}
        className={cn(
          tabToneClass(isActive, isDragging, isFocusedPane),
          'border-r border-border/50'
        )}
      >
        <TabDropMark isDropTarget={isDropTarget} dropPosition={dropPosition} />
        <TabRunMark
          attention={terminal.needsAttention}
          activity={hasActivity}
          running={terminal.healthStatus === 'running'}
        />
        <TabAgentMark state={terminal.agentState} />

        {terminal.kind === 'agent' && terminal.agentId ? (
          <AgentIcon
            agentId={terminal.agentId}
            name={terminal.agentName}
            className={cn('mr-2 size-3.5', !isFocusedPane && 'opacity-70')}
          />
        ) : (
          <TerminalIcon
            size={14}
            className={cn(
              'mr-2',
              isActive && (isFocusedPane ? 'text-primary' : 'text-muted-foreground/70')
            )}
          />
        )}
        {isEditing ? (
          <input
            ref={inputRef}
            type="text"
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                handleSave()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                handleCancel()
              }
            }}
            onBlur={handleSave}
            onClick={(e) => e.stopPropagation()}
            className="text-2xs font-medium bg-transparent border-b border-primary outline-none w-full"
          />
        ) : (
          <span
            onDoubleClick={handleDoubleClick}
            className={cn(
              'max-w-[88px] truncate text-2xs font-medium',
              isActive && (isFocusedPane ? 'text-foreground' : 'text-muted-foreground')
            )}
          >
            {terminal.name}
          </span>
        )}
        {folder ? (
          <span className="ml-1 max-w-[64px] truncate text-3xs text-muted-foreground">
            {folder}
          </span>
        ) : null}
        <TabCloseButton
          onClose={handleClose}
          disabled={isClosing}
          isActive={isActive}
          spinning={isClosing}
          ariaLabel={
            closingKeepsProcessAlive(terminal)
              ? t('tabs.closeView', { name: terminal.name })
              : t('tabs.terminateProcess', { name: terminal.name })
          }
        />
      </div>
    </TabContextMenu>
  )
})

interface EditorTabWrapperProps extends TabBulkCloseHandlers {
  tab: { type: 'editor'; id: string; filePath: string }
  isActive: boolean
  isFocusedPane?: boolean
  isDragging: boolean
  isDropTarget: boolean
  dropPosition: TabReorderPosition | null
  onSelect: () => void
  onClose: () => void
  onCopyPath: () => void
  onDragStart: (e: React.DragEvent) => void
  onDragOver: (e: React.DragEvent) => void
  onDragLeave: () => void
  onDrop: (e: React.DragEvent) => void
}

function EditorTabWrapper({
  tab,
  isActive,
  isFocusedPane = true,
  isDragging,
  isDropTarget,
  dropPosition,
  onSelect,
  onClose,
  onCloseLeft,
  onCloseRight,
  onCloseOthers,
  onCloseAll,
  onCopyPath,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop
}: EditorTabWrapperProps): React.JSX.Element {
  const { isDirty, operationStatus } = useEditorStore(
    useShallow((state) => {
      const file = state.openFiles.get(tab.filePath)
      return {
        isDirty: file?.isDirty ?? false,
        operationStatus: file?.operationStatus ?? 'idle'
      }
    })
  )
  return (
    <div
      draggable
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={cn(
        'relative h-full transition-colors duration-150 ease-out',
        '[&_.border-b-2]:border-b-transparent [&_.border-b-primary]:border-b-transparent [&_.border-r]:border-border/50',
        isActive &&
          (isFocusedPane
            ? 'z-[1] -mb-px shadow-[inset_0_1px_0_0_hsl(var(--primary)/0.55)]'
            : 'z-[1] -mb-px opacity-75 shadow-[inset_0_1px_0_0_hsl(var(--border)/0.75)]'),
        isDragging && 'opacity-50'
      )}
    >
      <TabDropMark isDropTarget={isDropTarget} dropPosition={dropPosition} />
      <EditorTab
        filePath={tab.filePath}
        isActive={isActive}
        isDirty={isDirty}
        operationStatus={operationStatus}
        onSelect={onSelect}
        onClose={onClose}
        onCloseLeft={onCloseLeft}
        onCloseRight={onCloseRight}
        onCloseOthers={onCloseOthers}
        onCloseAll={onCloseAll}
        onCopyPath={onCopyPath}
      />
    </div>
  )
}

interface BrowserTabInlineProps {
  tab: { type: 'browser'; id: string; browserTabId: string }
  isActive: boolean
  isFocusedPane?: boolean
  isDragging: boolean
  isDropTarget: boolean
  dropPosition: TabReorderPosition | null
  onSelect: () => void
  onClose: () => void
  onDragStart: (e: React.DragEvent) => void
  onDragOver: (e: React.DragEvent) => void
  onDragLeave: () => void
  onDrop: (e: React.DragEvent) => void
}

function BrowserTabInline({
  tab,
  isActive,
  isFocusedPane = true,
  isDragging,
  isDropTarget,
  dropPosition,
  onSelect,
  onClose,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop
}: BrowserTabInlineProps): React.JSX.Element {
  const { t } = useTranslation('workspace')
  const browserTab = useBrowserSessionStore((state) => state.getTab(tab.browserTabId))
  const label = (() => {
    if (!browserTab) return t('tabs.browser')
    if (browserTab.title.trim()) return browserTab.title.trim()
    if (browserTab.url) {
      try {
        const parsed = new URL(browserTab.url)
        return parsed.host || parsed.hostname || browserTab.url
      } catch {
        return browserTab.url.replace(/^https?:\/\//, '').split('/')[0] || t('tabs.browser')
      }
    }
    return t('tabs.browser')
  })()

  return (
    <TabContextMenu kind="browser" onClose={onClose}>
      <div
        draggable
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onClick={onSelect}
        onAuxClick={(e) => {
          if (e.button !== 1) return
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }}
        className={cn(
          tabToneClass(isActive, isDragging, isFocusedPane),
          'border-r border-border/50'
        )}
      >
        <TabDropMark isDropTarget={isDropTarget} dropPosition={dropPosition} />

        <Globe
          size={14}
          className={cn(
            'mr-2',
            isActive && (isFocusedPane ? 'text-primary' : 'text-muted-foreground/70')
          )}
        />
        <span
          className={cn(
            'text-2xs font-medium truncate',
            isActive && (isFocusedPane ? 'text-foreground' : 'text-muted-foreground')
          )}
        >
          {label}
        </span>
        <TabCloseButton onClose={onClose} isActive={isActive} />
      </div>
    </TabContextMenu>
  )
}

function GitTabInline({
  tab,
  isActive,
  isFocusedPane = true,
  isDragging,
  isDropTarget,
  dropPosition,
  onSelect,
  onClose,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop
}: {
  tab: { type: 'git'; id: string; cwd: string }
  isActive: boolean
  isFocusedPane?: boolean
  isDragging: boolean
  isDropTarget: boolean
  dropPosition: TabReorderPosition | null
  onSelect: () => void
  onClose: () => void
  onDragStart: (e: React.DragEvent) => void
  onDragOver: (e: React.DragEvent) => void
  onDragLeave: () => void
  onDrop: (e: React.DragEvent) => void
}) {
  const { t } = useTranslation('workspace')
  const totalChanges = useGitStatusStore(
    (state: GitStatusState) => (state.statuses[tab.cwd] || []).length
  )

  return (
    <TabContextMenu kind="git" onClose={onClose}>
      <div
        draggable
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onClick={onSelect}
        onAuxClick={(e) => {
          if (e.button !== 1) return
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }}
        className={cn(
          tabToneClass(isActive, isDragging, isFocusedPane),
          'max-w-[200px] min-w-[120px] gap-2 border-r border-border/50'
        )}
      >
        <TabDropMark isDropTarget={isDropTarget} dropPosition={dropPosition} />
        <GitBranch
          size={14}
          className={isActive ? (isFocusedPane ? 'text-primary' : 'text-muted-foreground/70') : ''}
        />
        <span className="truncate text-2xs font-medium flex-1">{t('tabs.gitChanges')}</span>
        {totalChanges > 0 && (
          <span
            className={cn(
              'min-w-[1ch] text-3xs font-medium tabular-nums',
              isActive && isFocusedPane ? 'text-primary' : 'text-muted-foreground'
            )}
          >
            {totalChanges}
          </span>
        )}
        <TabCloseButton onClose={onClose} isActive={isActive} />
      </div>
    </TabContextMenu>
  )
}

function GitHistoryTabInline({
  tab: _tab,
  isActive,
  isFocusedPane = true,
  isDragging,
  isDropTarget,
  dropPosition,
  onSelect,
  onClose,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop
}: {
  tab: { type: 'git-history'; id: string; cwd: string }
  isActive: boolean
  isFocusedPane?: boolean
  isDragging: boolean
  isDropTarget: boolean
  dropPosition: TabReorderPosition | null
  onSelect: () => void
  onClose: () => void
  onDragStart: (e: React.DragEvent) => void
  onDragOver: (e: React.DragEvent) => void
  onDragLeave: () => void
  onDrop: (e: React.DragEvent) => void
}) {
  const { t } = useTranslation('workspace')
  return (
    <TabContextMenu kind="git-history" onClose={onClose}>
      <div
        draggable
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onClick={onSelect}
        onAuxClick={(e) => {
          if (e.button !== 1) return
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }}
        className={cn(
          tabToneClass(isActive, isDragging, isFocusedPane),
          'max-w-[200px] min-w-[120px] gap-2 border-r border-border/50'
        )}
      >
        <TabDropMark isDropTarget={isDropTarget} dropPosition={dropPosition} />
        <History
          size={14}
          className={isActive ? (isFocusedPane ? 'text-primary' : 'text-muted-foreground/70') : ''}
        />
        <span className="truncate text-2xs font-medium flex-1">{t('tabs.gitHistory')}</span>
        <TabCloseButton onClose={onClose} isActive={isActive} />
      </div>
    </TabContextMenu>
  )
}

function AgentChatTabInline({
  tab,
  isActive,
  isFocusedPane = true,
  isDragging,
  isDropTarget,
  dropPosition,
  onSelect,
  onClose,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop
}: {
  tab: AgentChatTab
  isActive: boolean
  isFocusedPane?: boolean
  isDragging: boolean
  isDropTarget: boolean
  dropPosition: TabReorderPosition | null
  onSelect: () => void
  onClose: () => void
  onDragStart: (e: React.DragEvent) => void
  onDragOver: (e: React.DragEvent) => void
  onDragLeave: () => void
  onDrop: (e: React.DragEvent) => void
}) {
  const { t } = useTranslation('workspace')
  const session = useAcpStore((state) => {
    if (tab.sessionId) return state.sessions[tab.sessionId]
    return Object.values(state.sessions).find(
      (candidate) => candidate.conversationId === tab.conversationId
    )
  })
  const agentStatus = useAcpStore((s) => (session ? s.agentStatus[session.agentId] : undefined))
  const isLaunchingSession = useAcpStore((s) =>
    session ? Boolean(s.launchingSessionIds[session.id]) : false
  )
  const { name: agentName } = useAgentIdentity(session?.agentId ?? null)
  // The persisted index entry carries the effective title (agent-pushed title,
  // first-message derivation, or "Untitled Chat N"). `session.title` stays null
  // until an event sets it, so fall through to the index entry for the label.
  const indexTitle = useAcpStore((state) => {
    if (tab.conversationId) {
      return (
        state.sessionIndex.find((entry) => entry.conversationId === tab.conversationId)?.title ??
        null
      )
    }
    return state.sessionIndex.find((entry) => entry.id === tab.sessionId)?.title ?? null
  })
  // Treat in-flight launcher handoff as connected so we don't flash a red
  // disconnected lamp on the optimistic placeholder chat.
  const connected = isLaunchingSession || isAgentConnected(session, agentStatus)
  const isClosed = session?.status === 'closed'
  const tabLabel = session?.title ?? indexTitle ?? agentName ?? t('tabs.agentChat')
  const pluginSessionId = session?.id ?? tab.sessionId

  return (
    <TabContextMenu
      kind="agent-chat"
      onClose={onClose}
      extraItems={
        pluginSessionId ? (
          <PluginMenuItems
            location="agentSession.context"
            target={{
              sessionId: pluginSessionId,
              ...(session?.projectId ? { projectId: session.projectId } : {})
            }}
          />
        ) : undefined
      }
    >
      <div
        draggable
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onClick={onSelect}
        onAuxClick={(e) => {
          if (e.button !== 1) return
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }}
        aria-label={`${tabLabel}, ${connected ? t('tabs.connected') : t('tabs.disconnected')}`}
        className={cn(
          tabToneClass(isActive, isDragging, isFocusedPane),
          'max-w-[200px] min-w-[120px] gap-1.5 border-r border-border/50'
        )}
      >
        <TabDropMark isDropTarget={isDropTarget} dropPosition={dropPosition} />
        {session ? (
          <>
            <AgentBadge
              agentId={session.agentId}
              showName={false}
              iconSize={14}
              className={cn('shrink-0', !isFocusedPane && 'opacity-70')}
            />
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-2xs font-medium',
                isClosed && 'line-through opacity-60',
                isActive
                  ? isFocusedPane
                    ? 'text-foreground'
                    : 'text-muted-foreground'
                  : 'text-inherit'
              )}
            >
              {tabLabel}
            </span>
            <AgentConnectionLamp connected={connected} />
          </>
        ) : (
          <span className="truncate text-2xs font-medium flex-1">{t('tabs.agentChat')}</span>
        )}
        <TabCloseButton onClose={onClose} isActive={isActive} />
      </div>
    </TabContextMenu>
  )
}

interface WorkspaceTabBarProps {
  paneId: string
  tabs: WorkspaceTab[]
  activeTabId: string | null
  closingTerminalIds?: string[]
  onAddTerminal?: (shell?: ShellInfo) => void
  onAddBrowserTab?: () => void
  onCloseTerminal?: (id: string, tabId: string) => void
  /**
   * Stop the process outright. Offered only where × would *not* — otherwise the
   * menu would list two rows that do the same thing.
   */
  onTerminateTerminal?: (id: string, tabId: string) => void
  onRenameTerminal?: (id: string, name: string) => void
  onCloseEditorTab?: (filePath: string) => void
  defaultShell?: string
}

export const WorkspaceTabBar = memo(function WorkspaceTabBar({
  paneId,
  tabs,
  activeTabId,
  closingTerminalIds = [],
  onAddTerminal,
  onAddBrowserTab,
  onCloseTerminal,
  onTerminateTerminal,
  onRenameTerminal,
  onCloseEditorTab,
  defaultShell
}: WorkspaceTabBarProps): React.JSX.Element {
  const { t } = useTranslation('workspace')
  const { setActiveTab, setActivePane, activePaneId, fullscreenPaneId, togglePaneFullscreen } =
    useWorkspaceStore(
      useShallow((state) => ({
        setActiveTab: state.setActiveTab,
        setActivePane: state.setActivePane,
        activePaneId: state.activePaneId,
        fullscreenPaneId: state.fullscreenPaneId,
        togglePaneFullscreen: state.togglePaneFullscreen
      }))
    )
  const leafCount = useLeafCount()
  const isFocusedPane = !(leafCount > 1 && Boolean(activePaneId) && activePaneId !== paneId)
  const {
    startTabDrag,
    dragPayload,
    reorderPreview,
    setReorderPreview,
    clearReorderPreview,
    handleTabReorder
  } = usePaneDnd()

  const [isTerminalMenuOpen, setIsTerminalMenuOpen] = useState(false)
  const [shells, setShells] = useState<DetectedShells | null>(null)
  const [loading, setLoading] = useState(true)
  const [hasOverflow, setHasOverflow] = useState(false)
  const tabsContainerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let active = true
    void getCachedAvailableShells().then((data) => {
      if (!active) return
      setShells(data)
      setLoading(false)
    })
    return () => {
      active = false
    }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: tabs.length intentionally retriggers overflow checks
  useEffect(() => {
    const checkOverflow = (): void => {
      if (tabsContainerRef.current) {
        const { scrollWidth, clientWidth } = tabsContainerRef.current
        setHasOverflow(scrollWidth > clientWidth)
      }
    }
    checkOverflow()
    window.addEventListener('resize', checkOverflow)
    return () => window.removeEventListener('resize', checkOverflow)
  }, [tabs.length])

  // Native child webviews paint above the DOM, so the terminal popover would be
  // obscured unless we temporarily hide browser webviews while the menu is open.
  useEffect(() => {
    const browserTabs = tabs.filter(
      (tab): tab is WorkspaceTab & { type: 'browser'; browserTabId: string } =>
        tab.type === 'browser'
    )
    if (browserTabs.length === 0) return

    const hideAll = (tabsToHide: Array<{ browserTabId: string }>): void => {
      for (const tab of tabsToHide) {
        void browserTabHide(tab.browserTabId).catch(console.error)
      }
    }

    const showActive = (activeBrowserTab?: { browserTabId: string }): void => {
      if (activeBrowserTab) {
        void browserTabShow(activeBrowserTab.browserTabId).catch(console.error)
      }
    }

    if (isTerminalMenuOpen) {
      hideAll(browserTabs)
      return
    }

    const activeBrowserTab = browserTabs.find((tab) => tab.id === activeTabId)
    showActive(activeBrowserTab)
  }, [isTerminalMenuOpen, tabs, activeTabId])

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (tabsContainerRef.current) {
      e.preventDefault()
      tabsContainerRef.current.scrollLeft += e.deltaY
    }
  }, [])

  const handleSelectShell = useCallback(
    (shell: ShellInfo) => {
      if (onAddTerminal) {
        onAddTerminal(shell)
      }
      setIsTerminalMenuOpen(false)
    },
    [onAddTerminal]
  )

  const handleCloseEditorTab = useCallback(
    (filePath: string) => {
      const operationStatus =
        useEditorStore.getState().openFiles.get(filePath)?.operationStatus ?? 'idle'
      if (operationStatus === 'saving' || operationStatus === 'reloading') {
        return
      }

      if (onCloseEditorTab) {
        onCloseEditorTab(filePath)
      } else {
        // Fallback: close from store directly
        const didClose = useEditorStore.getState().closeFileIfIdle(filePath)
        if (didClose) {
          useWorkspaceStore.getState().closeTab(paneId, editorTabId(filePath))
        }
      }
    },
    [onCloseEditorTab, paneId]
  )

  /**
   * Close one tab through the same path its own × uses.
   *
   * Routed per kind rather than through `closeTab` for all of them, because
   * three of the five own state outside the pane tree — a terminal has a PTY, a
   * browser tab has a session and annotations, an editor may be mid-save. A
   * bulk action that dropped the tab and left that behind would leak exactly
   * the things that cost the most to leak.
   */
  const closeTabByKind = useCallback(
    (tab: WorkspaceTab): void => {
      switch (tab.type) {
        case 'terminal':
          onCloseTerminal?.(tab.terminalId, tab.id)
          return
        case 'editor':
          handleCloseEditorTab(tab.filePath)
          return
        case 'browser':
          useBrowserSessionStore.getState().removeTab(tab.browserTabId)
          useAnnotationStore.getState().clearAnnotationsForTab(tab.browserTabId)
          useWorkspaceStore.getState().closeTab(paneId, tab.id)
          return
        case 'git':
        case 'git-history':
          useWorkspaceStore.getState().removeTab(tab.id)
          return
        default:
          useWorkspaceStore.getState().closeTab(paneId, tab.id)
      }
    },
    [onCloseTerminal, handleCloseEditorTab, paneId]
  )

  /**
   * Bulk close, scoped to `anchor`'s kind and positioned relative to it.
   *
   * `side` is read against the pane's full tab order, so "to the left" means
   * what the user sees, while only same-kind tabs in that range are closed —
   * see the note on `TabContextMenuProps` for why the scope is not literal.
   *
   * The list is snapshotted before the first close, since each one mutates the
   * pane's tabs underneath us.
   */
  const closeTabsRelativeTo = useCallback(
    (anchor: WorkspaceTab, side: 'left' | 'right' | 'others' | 'all'): void => {
      const anchorIndex = tabs.findIndex((t) => t.id === anchor.id)
      if (anchorIndex === -1) return
      const inScope = (tab: WorkspaceTab, index: number): boolean => {
        switch (side) {
          case 'left':
            return index < anchorIndex
          case 'right':
            return index > anchorIndex
          case 'others':
            return tab.id !== anchor.id
          case 'all':
            return true
        }
      }
      const doomed = tabs.filter((tab, index) => tab.type === anchor.type && inScope(tab, index))
      for (const tab of doomed) closeTabByKind(tab)
    },
    [tabs, closeTabByKind]
  )

  /**
   * The bulk handlers for one tab, with the two positional ones left
   * `undefined` when that side holds no same-kind tab — the menu then omits the
   * row rather than showing one that cannot do anything.
   */
  const bulkCloseHandlers = useCallback(
    (tab: WorkspaceTab) => {
      const index = tabs.findIndex((t) => t.id === tab.id)
      const sameKind = tabs.filter((t) => t.type === tab.type)
      const hasLeft = tabs.some((t, i) => i < index && t.type === tab.type)
      const hasRight = tabs.some((t, i) => i > index && t.type === tab.type)
      return {
        onCloseLeft: hasLeft ? () => closeTabsRelativeTo(tab, 'left') : undefined,
        onCloseRight: hasRight ? () => closeTabsRelativeTo(tab, 'right') : undefined,
        onCloseOthers: sameKind.length > 1 ? () => closeTabsRelativeTo(tab, 'others') : undefined,
        onCloseAll: () => closeTabsRelativeTo(tab, 'all')
      }
    },
    [tabs, closeTabsRelativeTo]
  )

  const handleTabDragStart = useCallback(
    (tabId: string, e: React.DragEvent) => {
      startTabDrag(tabId, paneId, e)
    },
    [startTabDrag, paneId]
  )

  const handleTabDragOver = useCallback(
    (tabId: string, e: React.DragEvent) => {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'

      // Deliberately not gated on the drag having started in this pane: a tab
      // dragged in from another pane gets the same insertion marker, because
      // dropping it here is now a real move rather than a no-op.
      if (dragPayload?.type !== 'tab') return
      if (dragPayload.tabId === tabId) return

      const position = computeTabPosition(e.currentTarget as HTMLElement, e.clientX)
      setReorderPreview(paneId, tabId, position)
    },
    [dragPayload, paneId, setReorderPreview]
  )

  const handleTabDragLeave = useCallback(() => {
    // Only clear if we're not entering a child element
    // This is handled by the individual tab components
  }, [])

  const handleContainerDragLeave = useCallback(
    (e: React.DragEvent) => {
      // Only clear preview if actually leaving the container (not moving to child)
      const relatedTarget = e.relatedTarget as Node | null
      if (relatedTarget && e.currentTarget.contains(relatedTarget)) {
        return
      }
      clearReorderPreview()
    },
    [clearReorderPreview]
  )

  const handleTabDrop = useCallback(
    (tabId: string, e: React.DragEvent) => {
      if (dragPayload?.type !== 'tab') {
        return
      }

      // Stopped in both directions now. A cross-pane drop used to be left to
      // bubble to the pane's centre drop zone, which appended the tab to the
      // end and threw away the position the user aimed at.
      e.preventDefault()
      e.stopPropagation()

      const position = computeTabPosition(e.currentTarget as HTMLElement, e.clientX)
      handleTabReorder(paneId, tabId, position)
    },
    [dragPayload, paneId, handleTabReorder]
  )

  const sortedShells = shells?.available?.slice().sort((a, b) => {
    if (defaultShell) {
      if (isPreferredShell(a, defaultShell)) return -1
      if (isPreferredShell(b, defaultShell)) return 1
    }
    return a.displayName.localeCompare(b.displayName)
  })

  const isFullscreenPane = fullscreenPaneId === paneId

  // Check if this tab is being dragged
  const isTabDragging = (tabId: string): boolean =>
    dragPayload?.type === 'tab' && dragPayload.tabId === tabId

  // Check if this tab is a drop target
  const isTabDropTarget = (
    tabId: string
  ): { isTarget: boolean; position: TabReorderPosition | null } => {
    if (!reorderPreview || reorderPreview.paneId !== paneId) {
      return { isTarget: false, position: null }
    }
    if (reorderPreview.targetTabId === tabId) {
      return { isTarget: true, position: reorderPreview.position }
    }
    return { isTarget: false, position: null }
  }

  return (
    <div
      className={TAB_STRIP_CLASS}
      data-pane-focused={isFocusedPane ? 'true' : 'false'}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
      }}
    >
      <div className="relative flex items-center h-full min-w-0 flex-1 overflow-hidden">
        <div
          ref={tabsContainerRef}
          onWheel={handleWheel}
          onDragLeave={handleContainerDragLeave}
          className="overflow-x-auto scrollbar-hide flex items-center h-full min-w-0 flex-1"
        >
          <div className="flex items-center h-full min-w-max">
            {tabs.map((tab) => {
              const dragging = isTabDragging(tab.id)
              const { isTarget, position } = isTabDropTarget(tab.id)
              const isTabActive = tab.id === activeTabId

              return (
                <div key={tab.id} className="relative list-none h-full">
                  {isTabActive && (
                    <SpringSlidingPill
                      layoutId={`workspace-tab-active-${paneId}`}
                      className={tabActiveIndicatorClass(isFocusedPane)}
                    />
                  )}
                  {tab.type === 'terminal' ? (
                    <TerminalTabInline
                      terminalId={tab.terminalId}
                      tabId={tab.id}
                      paneId={paneId}
                      isActive={tab.id === activeTabId}
                      isFocusedPane={isFocusedPane}
                      isDragging={dragging}
                      isDropTarget={isTarget}
                      dropPosition={position}
                      isClosing={closingTerminalIds.includes(tab.terminalId)}
                      onSelect={() => {
                        setActiveTab(paneId, tab.id)
                        setActivePane(paneId)
                      }}
                      onClose={
                        onCloseTerminal ? () => onCloseTerminal(tab.terminalId, tab.id) : undefined
                      }
                      onTerminate={onTerminateTerminal}
                      onRename={(name) => {
                        if (onRenameTerminal) onRenameTerminal(tab.terminalId, name)
                      }}
                      {...bulkCloseHandlers(tab)}
                      onDragStart={(e) => handleTabDragStart(tab.id, e)}
                      onDragOver={(e) => handleTabDragOver(tab.id, e)}
                      onDragLeave={handleTabDragLeave}
                      onDrop={(e) => handleTabDrop(tab.id, e)}
                    />
                  ) : tab.type === 'editor' ? (
                    <EditorTabWrapper
                      tab={tab as { type: 'editor'; id: string; filePath: string }}
                      isActive={tab.id === activeTabId}
                      isFocusedPane={isFocusedPane}
                      isDragging={dragging}
                      isDropTarget={isTarget}
                      dropPosition={position}
                      onSelect={() => {
                        setActiveTab(paneId, tab.id)
                        setActivePane(paneId)
                      }}
                      onClose={() => handleCloseEditorTab(tab.filePath)}
                      {...bulkCloseHandlers(tab)}
                      onCopyPath={() => void clipboardApi.writeText(tab.filePath)}
                      onDragStart={(e) => handleTabDragStart(tab.id, e)}
                      onDragOver={(e) => handleTabDragOver(tab.id, e)}
                      onDragLeave={handleTabDragLeave}
                      onDrop={(e) => handleTabDrop(tab.id, e)}
                    />
                  ) : tab.type === 'git' ? (
                    <GitTabInline
                      tab={tab as { type: 'git'; id: string; cwd: string }}
                      isActive={tab.id === activeTabId}
                      isFocusedPane={isFocusedPane}
                      isDragging={dragging}
                      isDropTarget={isTarget}
                      dropPosition={position}
                      onSelect={() => {
                        setActiveTab(paneId, tab.id)
                        setActivePane(paneId)
                      }}
                      onClose={() => {
                        useWorkspaceStore.getState().removeTab(tab.id)
                      }}
                      onDragStart={(e) => handleTabDragStart(tab.id, e)}
                      onDragOver={(e) => handleTabDragOver(tab.id, e)}
                      onDragLeave={handleTabDragLeave}
                      onDrop={(e) => handleTabDrop(tab.id, e)}
                    />
                  ) : tab.type === 'git-history' ? (
                    <GitHistoryTabInline
                      tab={tab as { type: 'git-history'; id: string; cwd: string }}
                      isActive={tab.id === activeTabId}
                      isFocusedPane={isFocusedPane}
                      isDragging={dragging}
                      isDropTarget={isTarget}
                      dropPosition={position}
                      onSelect={() => {
                        setActiveTab(paneId, tab.id)
                        setActivePane(paneId)
                      }}
                      onClose={() => {
                        useWorkspaceStore.getState().removeTab(tab.id)
                      }}
                      onDragStart={(e) => handleTabDragStart(tab.id, e)}
                      onDragOver={(e) => handleTabDragOver(tab.id, e)}
                      onDragLeave={handleTabDragLeave}
                      onDrop={(e) => handleTabDrop(tab.id, e)}
                    />
                  ) : tab.type === 'agent-chat' ? (
                    <AgentChatTabInline
                      tab={tab as AgentChatTab}
                      isActive={tab.id === activeTabId}
                      isFocusedPane={isFocusedPane}
                      isDragging={dragging}
                      isDropTarget={isTarget}
                      dropPosition={position}
                      onSelect={() => {
                        setActiveTab(paneId, tab.id)
                        setActivePane(paneId)
                      }}
                      onClose={() => {
                        useWorkspaceStore.getState().closeTab(paneId, tab.id)
                      }}
                      onDragStart={(e) => handleTabDragStart(tab.id, e)}
                      onDragOver={(e) => handleTabDragOver(tab.id, e)}
                      onDragLeave={handleTabDragLeave}
                      onDrop={(e) => handleTabDrop(tab.id, e)}
                    />
                  ) : (
                    <BrowserTabInline
                      tab={tab as { type: 'browser'; id: string; browserTabId: string }}
                      isActive={tab.id === activeTabId}
                      isFocusedPane={isFocusedPane}
                      isDragging={dragging}
                      isDropTarget={isTarget}
                      dropPosition={position}
                      onSelect={() => {
                        setActiveTab(paneId, tab.id)
                        setActivePane(paneId)
                      }}
                      onClose={() => {
                        useBrowserSessionStore.getState().removeTab(tab.browserTabId)
                        useAnnotationStore.getState().clearAnnotationsForTab(tab.browserTabId)
                        useWorkspaceStore.getState().closeTab(paneId, tab.id)
                      }}
                      onDragStart={(e) => handleTabDragStart(tab.id, e)}
                      onDragOver={(e) => handleTabDragOver(tab.id, e)}
                      onDragLeave={handleTabDragLeave}
                      onDrop={(e) => handleTabDrop(tab.id, e)}
                    />
                  )}
                </div>
              )
            })}
          </div>
        </div>

        {hasOverflow && (
          <div className="pointer-events-none absolute right-0 top-0 h-full w-8 bg-gradient-to-l from-sidebar to-transparent" />
        )}
      </div>

      <div className="ml-auto flex h-full shrink-0 items-center border-l border-border/50">
        {leafCount > 1 && (
          <button
            type="button"
            onClick={() => togglePaneFullscreen(paneId)}
            className="flex h-full w-8 items-center justify-center text-muted-foreground transition-colors duration-150 ease-[var(--ease-out)] hover:bg-secondary hover:text-foreground"
            title={isFullscreenPane ? t('tabs.restorePane') : t('tabs.focusPane')}
            aria-label={isFullscreenPane ? t('tabs.restorePane') : t('tabs.focusPane')}
          >
            {isFullscreenPane ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        )}
        {onAddTerminal && (
          <div className="flex h-full items-center">
            <button
              type="button"
              onClick={() => onAddTerminal()}
              className="flex h-full w-8 items-center justify-center text-muted-foreground transition-colors duration-150 ease-[var(--ease-out)] hover:bg-secondary hover:text-foreground"
              title={t('tabs.newTerminal', { defaultValue: 'New Terminal' })}
              aria-label={t('tabs.newTerminal', { defaultValue: 'New Terminal' })}
              data-testid={`pane-add-terminal-${paneId}`}
            >
              <Plus size={14} />
            </button>
            <Popover open={isTerminalMenuOpen} onOpenChange={setIsTerminalMenuOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className={cn(
                    'flex h-full w-5 items-center justify-center text-muted-foreground transition-colors duration-150 ease-[var(--ease-out)] hover:bg-secondary hover:text-foreground',
                    isTerminalMenuOpen && 'bg-secondary text-foreground'
                  )}
                  title={t('tabs.terminalMenu')}
                  aria-label={t('tabs.terminalMenu')}
                  aria-haspopup="menu"
                >
                  <ChevronDown size={12} />
                </button>
              </PopoverTrigger>

              <PopoverContent
                align="end"
                sideOffset={4}
                role="menu"
                aria-label={t('tabs.terminal')}
                className="w-48 overflow-hidden p-1 shadow-lg"
              >
                <div className="px-2 py-1 font-mono text-2xs font-medium text-muted-foreground">
                  {t('tabs.terminal')}
                </div>
                {loading ? (
                  <div className="space-y-1.5 px-2 py-1">
                    <Skeleton className="h-6 w-full" />
                    <Skeleton className="h-6 w-full" />
                  </div>
                ) : sortedShells && sortedShells.length > 0 ? (
                  <div className="space-y-0.5 py-0.5">
                    {sortedShells.map((shell) => (
                      <button
                        type="button"
                        role="menuitem"
                        key={shell.name}
                        onClick={() => handleSelectShell(shell)}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-2xs leading-none transition-colors hover:bg-secondary focus-visible:bg-secondary focus-visible:outline-none',
                          isPreferredShell(shell, defaultShell)
                            ? 'font-medium text-accent'
                            : 'text-foreground'
                        )}
                      >
                        <TerminalIcon size={11} className="shrink-0 opacity-80" />
                        <span className="truncate">{shell.displayName}</span>
                        {isPreferredShell(shell, defaultShell) && (
                          <span className="ml-auto font-mono text-3xs text-muted-foreground">
                            {t('tabs.default')}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="px-2 py-1.5 text-2xs text-muted-foreground">
                    {t('tabs.noShells')}
                  </div>
                )}
                <div className="my-1 border-t border-border/60" />
                <div className="space-y-0.5">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setIsTerminalMenuOpen(false)
                      const ws = useWorkspaceStore.getState()
                      ws.setActivePane(paneId)
                      ws.showAgentLauncher(paneId)
                    }}
                    className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-2xs leading-none text-foreground transition-colors hover:bg-secondary focus-visible:bg-secondary focus-visible:outline-none"
                  >
                    <Bot size={11} className="shrink-0 opacity-80" />
                    <span className="truncate">
                      {t('tabs.launchAgent', { defaultValue: 'Agent' })}
                    </span>
                  </button>
                  {onAddBrowserTab && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setIsTerminalMenuOpen(false)
                        onAddBrowserTab()
                      }}
                      className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-2xs leading-none text-foreground transition-colors hover:bg-secondary focus-visible:bg-secondary focus-visible:outline-none"
                    >
                      <Globe size={11} className="shrink-0 opacity-80" />
                      <span className="truncate">{t('tabs.newBrowser')}</span>
                    </button>
                  )}
                </div>
              </PopoverContent>
            </Popover>
          </div>
        )}

        {onAddBrowserTab && (
          <button
            type="button"
            onClick={onAddBrowserTab}
            className="flex h-full w-8 items-center justify-center text-muted-foreground transition-colors duration-150 ease-[var(--ease-out)] hover:bg-secondary hover:text-foreground"
            title={t('tabs.newBrowser')}
          >
            <Globe size={14} />
          </button>
        )}
      </div>
    </div>
  )
})
