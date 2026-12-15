import { brandCanonical } from '@shared/brand'
import type { ShellInfo } from '@shared/types/ipc.types'
import type { SFTPEntry } from '@shared/types/ssh.types'
import { FolderGit2, SquareTerminal, X } from 'lucide-react'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { matchPath, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { useShallow } from 'zustand/shallow'
import { ActivityRail } from '@/components/ActivityRail'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { CreateSnapshotModal } from '@/components/CreateSnapshotModal'
import { ImportEditorWorkspacesDialog } from '@/components/ImportEditorWorkspacesDialog'
import { MergePreviewDialog } from '@/components/MergePreviewDialog'
import { NewProjectModal } from '@/components/NewProjectModal'
import { NewWorktreeModal } from '@/components/NewWorktreeModal'
import { ProjectSidebar } from '@/components/ProjectSidebar'
import { ResizeEdges } from '@/components/ResizeEdges'
import { OPEN_GIT_CHANGES_EVENT, StatusBar } from '@/components/StatusBar'
import { TitleBar } from '@/components/TitleBar'
import {
  CliSessionPanelToggleButton,
  FileExplorerToggleButton,
  SidebarToggleButton,
  titlebarNoDragStyle
} from '@/components/TitlebarPanelToggles'
import { dispatchTerminalAgentViewAction } from '@/components/terminal/TerminalAgentSurface'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { SpringCollapsibleWidth, WorkspaceSkeleton } from '@/components/ui/motion-primitives'
import { PanelFade } from '@/components/ui/panel-fade'
import { Sheet, SheetContent } from '@/components/ui/sheet'
import {
  AgentStatusDrawer,
  OPEN_AGENT_STATUS_DRAWER_EVENT
} from '@/components/workspace/AgentStatusDrawer'
import { AttentionInboxPopover } from '@/components/workspace/AttentionInboxPopover'
import { SpatialWorkspace } from '@/components/workspace/canvas/SpatialWorkspace'
import { TerminalLayoutSwitch } from '@/components/workspace/canvas/TerminalCanvas'
import {
  FloatingTerminalDrawer,
  useFloatingTerminalDrawerStore
} from '@/components/workspace/FloatingTerminalDrawer'
import { HiddenTerminalPopover } from '@/components/workspace/HiddenTerminalPopover'
import { LastSessionNotice } from '@/components/workspace/LastSessionNotice'
import { OPEN_COMMAND_PALETTE_EVENT } from '@/components/workspace/PaneContent'
import {
  EQUALIZE_PANE_SIZES_EVENT,
  PaneRenderer,
  type PaneResizeDirection,
  RESIZE_PANE_EVENT
} from '@/components/workspace/PaneRenderer'
import { ResizableRail } from '@/components/workspace/ResizableRail'
import { RightInspectorRail } from '@/components/workspace/RightInspectorRail'
import { TerminalListPanel } from '@/components/workspace/TerminalListPanel'
import { TerminalSwitcherBar } from '@/components/workspace/TerminalSwitcherBar'
import { WorkspaceConflictBanner } from '@/components/workspace/WorkspaceConflictBanner'
import {
  OPEN_PORTS_PANEL_EVENT,
  WorktreePortsPanel
} from '@/components/workspace/WorktreePortsPanel'
import { AgentLauncher } from '@/features/agent-session/agents/AgentLauncher'
import { ConversationSidebar } from '@/features/agent-session/conversation/ConversationSidebar'
import { useAcpStore } from '@/features/agent-session/stores/acp-store'
import { useConversationStore } from '@/features/agent-session/stores/conversation-store'
import {
  PluginWebViewKeepAliveLayer,
  PluginWebViewKeepAliveProvider,
  useHasActiveKeptPluginWebView
} from '@/features/plugins/web/PluginWebViewKeepAlive'
import { closeQuickTab, isQuickTerminalPath } from '@/features/quick-terminal/quick-tab-close'
import { useQuickTerminalStore } from '@/features/quick-terminal/quick-terminal-store'
import {
  useUpdateAppSetting,
  useUpdatePanelVisibility,
  waitForPendingAppSettingsPersistence
} from '@/hooks/use-app-settings'
import { useAttentionBridge } from '@/hooks/use-attention-bridge'
import {
  useAllCommandHistory,
  useCommandHistory,
  useCommandHistoryLoader
} from '@/hooks/use-command-history'
import {
  persistState,
  restoreProjectWorkspace,
  subscribeProjectWorkspaceRestored,
  useEditorPersistence
} from '@/hooks/use-editor-persistence'
import { useFileWatcher } from '@/hooks/use-file-watcher'
import { handlePluginShortcut, usePluginKeyboardShortcuts } from '@/hooks/use-keyboard-shortcuts'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import { PaneDndProvider } from '@/hooks/use-pane-dnd'
import { usePinnedCommandsLoader } from '@/hooks/use-pinned-commands'
import {
  flushPendingProjectsSnapshot,
  reconcileProjectWorktreesNow
} from '@/hooks/use-projects-persistence'
import { useRecentCommandsLoader } from '@/hooks/use-recent-commands'
import { useSessionWorkspaceSync } from '@/hooks/use-session-workspace-sync'
import { useCreateSnapshot, useSnapshotLoader } from '@/hooks/use-snapshots'
import { useSpatialProjectNavigation, useSpatialWorkspace } from '@/hooks/use-spatial-workspace'
import { isSpatialCanvasActive, useSpatialCanvasActive } from '@/hooks/use-spatial-workspace-guard'
import { useSSHConnection } from '@/hooks/use-ssh-connection'
import { recoverTerminals, reloadAndRecover } from '@/hooks/use-terminal-recovery'
import { useWorkspaceActiveTabSync } from '@/hooks/use-workspace-active-tab-sync'
import { useWorktreeShortcuts, WORKTREE_EVENTS } from '@/hooks/use-worktree-shortcuts'
import { isProjectTerminalRestoreInProgress, saveTerminalLayout } from '@/hooks/useTerminalAutoSave'
import { runtimeT } from '@/i18n/runtime'
import { flushSessionHistory, waitForPendingSessionIndexWrite } from '@/lib/acp-history-persistence'
import { launchAgentInPane } from '@/lib/agent-launch'
import { BUILT_IN_AGENTS } from '@/lib/agents/agent-registry'
import { loadCustomAgents } from '@/lib/agents/custom-agents'
import {
  filesystemApi,
  keyboardApi,
  persistenceApi,
  sshApi,
  terminalApi,
  windowApi,
  worktreeApi
} from '@/lib/api'
import { browserTabHide, browserTabShow } from '@/lib/browser-api'
import { runCloseFlush } from '@/lib/close-flush'
import { getColorClasses } from '@/lib/colors'
import { isSaveFileShortcut, requestSaveEditorFile } from '@/lib/editor-save'
import { requestConfirm, requestPrompt } from '@/lib/in-app-confirm'
import { logFrontendError } from '@/lib/log-api'
import { handlePaneShortcut } from '@/lib/pane-navigation'
import { isMac, macOsTitlebarStripClass } from '@/lib/platform'
import { isConversationAreaPath, setRouterNavigate } from '@/lib/router-navigate'
import { listen, type UnlistenFn } from '@/lib/tauri-event'
import { isTauriContext } from '@/lib/tauri-runtime'
import {
  applyPendingTerminalFocus,
  openBoardTerminal,
  peekPendingTerminalFocus
} from '@/lib/terminal-board-navigation'
import { terminalCloseIntent } from '@/lib/terminal-close-intent'
import { maybeShowTerminalShortcutCaptureToast } from '@/lib/terminal-shortcut-capture-toast'
import {
  activateAndOpenTerminal,
  spawnTerminalInPane,
  spawnTerminalInSplit
} from '@/lib/terminal-spawn'
import { getEffectiveThemeId } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { randomUUID } from '@/lib/uuid'
import type { MergePreviewInfo } from '@/lib/worktree-api'
import { getActiveWorktreeForProject, getDefaultCwdForProject } from '@/lib/worktree-context'
import type { GlobalMemorySearchHit } from '@/lib/worktree-ops-api'
import {
  useAppearanceMode,
  useColorTheme,
  useConfirmTerminalClose,
  useConfirmTerminalTerminate,
  useDefaultShell,
  useMaxTerminalsPerProject,
  useUiZoomLevel
} from '@/stores/app-settings-store'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import {
  useCliSessionPanelStore,
  useCliSessionPanelVisible
} from '@/stores/cli-session-panel-store'
import { useCommandHistoryStore } from '@/stores/command-history-store'
import { useEditorStore } from '@/stores/editor-store'
import { useFileExplorerStore, useFileExplorerVisible } from '@/stores/file-explorer-store'
import {
  canShortcutRunInContext,
  formatKeyForDisplay,
  matchesShortcut,
  shouldAppHandleTerminalShortcut,
  useKeyboardShortcutsStore
} from '@/stores/keyboard-shortcuts-store'
import { useLastSessionStore } from '@/stores/last-session-store'
import {
  useActiveProject,
  useActiveProjectId,
  useProjectActions,
  useProjectStore,
  useProjects,
  useProjectsLoaded
} from '@/stores/project-store'
import { useSidebarVisible } from '@/stores/sidebar-store'
import { flushSpatialLayout } from '@/stores/spatial-layout'
import {
  useActiveSSHProfile,
  useActiveSSHProfileId,
  useSSHActions,
  useSSHProfiles,
  useSSHStore
} from '@/stores/ssh-store'
import { flushTerminalCanvas } from '@/stores/terminal-canvas-store'
import { useTerminalListPanelVisible } from '@/stores/terminal-list-panel-store'
import { useActiveTerminalId, useTerminalActions, useTerminalStore } from '@/stores/terminal-store'
import { useThemePickerOpen, useThemePickerStore } from '@/stores/theme-picker-store'
import {
  setRestoredWorkspaceScope,
  useWorkspaceManifestSyncStore
} from '@/stores/workspace-manifest-sync-store'
import {
  editorTabId,
  findPaneById,
  findPaneContainingTab,
  getAllLeafPanes,
  terminalTabId,
  useActiveTab,
  useFullscreenPaneId,
  usePaneRoot,
  useWorkspaceStore
} from '@/stores/workspace-store'
import type { Worktree } from '@/types/project'
import { isHiddenRunningTerminal, isOpenTerminalView } from '@/types/project'
import { UI_ZOOM_DEFAULT, UI_ZOOM_MAX, UI_ZOOM_MIN, UI_ZOOM_STEP } from '@/types/settings'

interface McpOpenTerminalEvent {
  terminalId: string
  projectId?: string | null
  quickTerminalId?: string | null
  cwd: string
  title: string
  targetRoute: string
}

const SSHWorkspace = lazy(() =>
  import('@/components/ssh/SSHWorkspace').then((m) => ({ default: m.SSHWorkspace }))
)
const CommandHistoryModal = lazy(() =>
  import('@/components/CommandHistoryModal').then((m) => ({
    default: m.CommandHistoryModal
  }))
)
const TerminalQuickSwitcher = lazy(() =>
  import('@/components/workspace/TerminalQuickSwitcher').then((m) => ({
    default: m.TerminalQuickSwitcher
  }))
)
const CommandPalette = lazy(() =>
  import('@/components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
)
const GitPanel = lazy(() =>
  import('@/components/git/GitPanel').then((m) => ({ default: m.GitPanel }))
)
const ThemePicker = lazy(() =>
  import('@/components/ThemePicker').then((m) => ({ default: m.ThemePicker }))
)
const FileExplorer = lazy(() =>
  import('@/components/file-explorer/FileExplorer').then((m) => ({ default: m.FileExplorer }))
)
const CliSessionPanel = lazy(() =>
  import('@/components/cli-sessions/CliSessionPanel').then((m) => ({ default: m.CliSessionPanel }))
)
const MobileChatShell = lazy(() =>
  import('@/components/mobile/MobileChatShell').then((m) => ({ default: m.MobileChatShell }))
)
const SSHFileExplorer = lazy(() =>
  import('@/components/ssh/SSHFileExplorer').then((m) => ({ default: m.SSHFileExplorer }))
)

/** Lightweight structured skeleton Suspense fallback for lazy-loaded shell components. */
function ShellSkeleton(): React.JSX.Element {
  return <WorkspaceSkeleton />
}

function getShortcutTargetContext(target: EventTarget | null): {
  isInEditor: boolean
  isInTerminal: boolean
  isInInput: boolean
} {
  const element = target instanceof HTMLElement ? target : document.body
  const isInEditor = !!(element.closest('.cm-content') || element.closest('.bn-editor'))
  const isInTerminal = !!element.closest('.xterm')
  const isInInput =
    !isInTerminal &&
    (element.tagName === 'INPUT' ||
      element.tagName === 'TEXTAREA' ||
      element.isContentEditable ||
      !!element.closest('[contenteditable="true"]'))

  return { isInEditor, isInTerminal, isInInput }
}

/**
 * Width of the draggable spacer that clears the macOS native traffic lights
 * (tauri.conf.json trafficLightPosition x=14; three ~12px lights ~8px apart
 * end near x=66). The spacer is its own drag handle so the clearance area
 * stays a window-drag zone; the toggle sits in a separate no-drag container.
 */
const macOsTrafficLightClearance = 'w-[80px] shrink-0'
function MacOsTitlebarStrip(): React.JSX.Element | null {
  const activeProject = useActiveProject()
  const activeGroupName = useProjectStore((state) => {
    if (!state.activeGroupId) return null
    return state.groups.find((group) => group.id === state.activeGroupId)?.name ?? null
  })

  if (!isMac) return null

  return (
    <div
      className={macOsTitlebarStripClass}
      data-tauri-drag-region
      data-testid="macos-titlebar-strip"
    >
      {/* Draggable spacer clearing the native traffic lights so the area
          left of the sidebar toggle stays a window-drag handle. */}
      <div className={`h-full ${macOsTrafficLightClearance}`} data-tauri-drag-region />

      {/* Left-sidebar toggle — no-drag, sits right of the traffic lights. */}
      <div className="flex items-center h-full" style={titlebarNoDragStyle}>
        <SidebarToggleButton />
      </div>

      {(activeGroupName || activeProject) && (
        <span className="pointer-events-none absolute left-1/2 max-w-[50%] -translate-x-1/2 select-none truncate text-2xs font-medium tracking-[0.01em] text-muted-foreground/80">
          {activeGroupName ?? activeProject?.name}
        </span>
      )}

      <div className="flex-1 h-full" data-tauri-drag-region />

      {/* Right-sidebar toggles + canonical attention inbox bell — top-right. */}
      <div className="flex items-center h-full" style={titlebarNoDragStyle}>
        <AttentionInboxPopover
          onOpenStatusDrawer={() =>
            window.dispatchEvent(
              new CustomEvent(OPEN_AGENT_STATUS_DRAWER_EVENT, { detail: { open: true } })
            )
          }
        />
        <CliSessionPanelToggleButton />
        <FileExplorerToggleButton />
      </div>
    </div>
  )
}

/**
 * Isolated self-subscribing bar for hidden running terminals so terminal store
 * mutations never fan out to re-render the entire WorkspaceLayout shell.
 */
const HiddenTerminalsBar = memo(function HiddenTerminalsBar({
  projectId,
  conversationId,
  onStop
}: {
  projectId: string
  conversationId: string | null
  onStop: (terminalId: string) => void
}): React.JSX.Element | null {
  const hiddenRunningTerminals = useTerminalStore(
    useShallow((state) =>
      state.terminals.filter((terminal) =>
        isHiddenRunningTerminal(terminal, { conversationId, projectId })
      )
    )
  )

  if (hiddenRunningTerminals.length === 0) return null

  return (
    <div className="flex h-8 shrink-0 items-center justify-end border-b border-border/70 bg-sidebar px-2">
      <HiddenTerminalPopover
        terminals={hiddenRunningTerminals}
        onReopen={(terminalId) => useWorkspaceStore.getState().reopenTerminalView(terminalId)}
        onStop={onStop}
      />
    </div>
  )
})

export default function WorkspaceLayout(): React.JSX.Element {
  usePluginKeyboardShortcuts()
  const { jumpToNextAttention } = useAttentionBridge()
  const { t } = useTranslation('workspace')
  const location = useLocation()
  const navigate = useNavigate()
  const [isNewProjectModalOpen, setIsNewProjectModalOpen] = useState(false)
  const [isImportEditorOpen, setIsImportEditorOpen] = useState(false)
  const [importEditorGroupId, setImportEditorGroupId] = useState<string | null>(null)

  useEffect(() => {
    setRouterNavigate(navigate)
    return () => setRouterNavigate(null)
  }, [navigate])
  // Agent chat entry point (moved from the pane tab bar to the Activity Rail).
  // The dialogs are owned here so the rail button can open them globally; the

  const hiddenBrowserTabForModalRef = useRef<string | null>(null)
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false)
  const [isTerminalSwitcherOpen, setIsTerminalSwitcherOpen] = useState(false)
  const [isShortcutMenuOpen, setIsShortcutMenuOpen] = useState(false)
  const [isPortsPanelOpen, setIsPortsPanelOpen] = useState(false)
  const [isAgentStatusDrawerOpen, setIsAgentStatusDrawerOpen] = useState(false)
  const [newWorktreeModal, setNewWorktreeModal] = useState<{
    isOpen: boolean
    projectId: string
    initialName?: string
  }>({ isOpen: false, projectId: '' })
  const [mergeDialog, setMergeDialog] = useState<{
    isOpen: boolean
    worktreePath: string
    projectPath: string
    sourceBranch: string
    targetBranch: string
    projectName: string
    preview: MergePreviewInfo | null
    loading: boolean
    error: string | null
  }>({
    isOpen: false,
    worktreePath: '',
    projectPath: '',
    sourceBranch: '',
    targetBranch: 'main',
    projectName: '',
    preview: null,
    loading: false,
    error: null
  })
  const [isCreateSnapshotModalOpen, setIsCreateSnapshotModalOpen] = useState(false)
  const [closeConfirmTerminal, setCloseConfirmTerminal] = useState<{
    terminalId: string
    tabId: string
  } | null>(null)
  const [closeConfirmLoading, setCloseConfirmLoading] = useState(false)
  const [closeConfirmRememberChoice, setCloseConfirmRememberChoice] = useState(false)
  const [terminateConfirmTerminal, setTerminateConfirmTerminal] = useState<{
    terminalId: string
    tabId?: string
  } | null>(null)
  const [terminateConfirmLoading, setTerminateConfirmLoading] = useState(false)
  const [closingTerminalIds, setClosingTerminalIds] = useState<string[]>([])
  const [dirtyCloseFilePath, setDirtyCloseFilePath] = useState<string | null>(null)
  const [isCommandHistoryOpen, setIsCommandHistoryOpen] = useState(false)
  const [pendingTerminalRoot, setPendingTerminalRoot] = useState<{
    paneId: string
    shellName?: string
    /** Carried across the project prompt so a split request is not lost by it. */
    splitPosition?: 'left' | 'right' | 'top' | 'bottom'
  } | null>(null)
  const [isAppCloseDialogOpen, setIsAppCloseDialogOpen] = useState(false)
  // Mobile-only full-width Sheet rendering GitPanel (single-column mobile branch).
  const [gitSheetOpen, setGitSheetOpen] = useState(false)
  const [appCloseDirtyCount, setAppCloseDirtyCount] = useState(0)

  const isLoaded = useProjectsLoaded()

  // Warm custom-agent cache so tab icons resolve before the launcher opens.
  useEffect(() => {
    void loadCustomAgents()
  }, [])

  // Window custom-event bridges for Wave 3B drawers & terminal/chat view toggles.
  useEffect(() => {
    const handleOpenPortsPanel = (event: Event): void => {
      const detail = (event as CustomEvent<{ open?: boolean; toggle?: boolean }>).detail
      if (detail?.toggle) {
        setIsPortsPanelOpen((prev) => !prev)
      } else {
        setIsPortsPanelOpen(detail?.open ?? true)
      }
    }
    const handleOpenAgentStatusDrawer = (event: Event): void => {
      const detail = (event as CustomEvent<{ open?: boolean; toggle?: boolean }>).detail
      if (detail?.toggle) {
        setIsAgentStatusDrawerOpen((prev) => !prev)
      } else {
        setIsAgentStatusDrawerOpen(detail?.open ?? true)
      }
    }
    const handleToggleFloatingTerminal = (): void => {
      useFloatingTerminalDrawerStore.getState().toggle()
    }
    const handleToggleTerminalChatView = (event: Event): void => {
      const detail = (event as CustomEvent<{ terminalId?: string }>).detail
      const targetTerminalId = detail?.terminalId ?? useTerminalStore.getState().activeTerminalId
      if (!targetTerminalId) return
      dispatchTerminalAgentViewAction({ terminalId: targetTerminalId, action: 'toggle' })
    }
    const handleOpenCommandPalette = (): void => {
      setIsCommandPaletteOpen(true)
    }

    window.addEventListener(OPEN_PORTS_PANEL_EVENT, handleOpenPortsPanel)
    window.addEventListener(OPEN_AGENT_STATUS_DRAWER_EVENT, handleOpenAgentStatusDrawer)
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, handleOpenCommandPalette)
    window.addEventListener('se:toggle-floating-terminal', handleToggleFloatingTerminal)
    window.addEventListener('se:toggle-terminal-chat-view', handleToggleTerminalChatView)
    return () => {
      window.removeEventListener(OPEN_PORTS_PANEL_EVENT, handleOpenPortsPanel)
      window.removeEventListener(OPEN_AGENT_STATUS_DRAWER_EVENT, handleOpenAgentStatusDrawer)
      window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, handleOpenCommandPalette)
      window.removeEventListener('se:toggle-floating-terminal', handleToggleFloatingTerminal)
      window.removeEventListener('se:toggle-terminal-chat-view', handleToggleTerminalChatView)
    }
  }, [])

  const confirmTerminalClose = useConfirmTerminalClose()
  const confirmTerminalTerminate = useConfirmTerminalTerminate()
  const projects = useProjects()
  const activeProject = useActiveProject()
  const activeGroupId = useProjectStore((state) => state.activeGroupId) ?? null
  const activeProjectId = useActiveProjectId()
  const spatialCanvasActive = useSpatialCanvasActive()
  // `useEditorPersistence` raises this synchronously, before its first await,
  // and lowers it in its `finally`. It already existed for the manifest writer;
  // the pane area reads it so the outgoing project's tabs are never on screen
  // while the destination is still being restored.
  const isActiveProjectRestoreFlagged = useWorkspaceManifestSyncStore((state) =>
    Boolean(activeProjectId && state.manifestRestoreInProgressByProject[activeProjectId])
  )
  const restoredWorkspaceScope = useWorkspaceManifestSyncStore(
    (state) => state.restoredWorkspaceScope
  )
  const groups = useProjectStore((state) => state.groups) ?? []
  const activeGroup = useMemo(
    () => groups.find((group) => group.id === activeGroupId),
    [activeGroupId, groups]
  )
  const activeGroupProjects = useMemo(() => {
    if (!activeGroup) return []
    const projectsById = new Map(projects.map((project) => [project.id, project]))
    return activeGroup.projectIds.flatMap((projectId) => {
      const project = projectsById.get(projectId)
      return project && project.isArchived !== true && project.path ? [project] : []
    })
  }, [activeGroup, projects])
  // The workspace is keyed by project, never by group.
  //
  // A group used to own a whole second workspace under `editor-state/group-<id>`,
  // saved and restored consistently — this was a design, not a bug. But it meant
  // one project had two tab sets, chosen by how you arrived: open tabs on a
  // project, then activate its group, and the group's own (initially empty)
  // workspace loaded instead. Nothing was closed and nothing was lost — the tabs
  // sat on disk under the other key — but it is indistinguishable from having
  // lost them, which is how it was reported.
  //
  // Groups keep the part that earns them: `useEditorPersistence` below still
  // receives every member's `rootPaths`, so the explorer stays multi-root. What
  // they give up is a tab set of their own; switching the active project inside
  // a group now swaps tabs, the same as switching anywhere else.
  const editorPersistenceScopeKey = activeProjectId
  const activeConversationId = useConversationStore((state) => state.activeConversationId)
  const activeConversation = useConversationStore((state) =>
    activeConversationId ? state.summariesById[activeConversationId] : undefined
  )
  // The scope `useEditorPersistence` is restoring for. Empty in the Conversation
  // area, where the pane tree is a Conversation's and belongs to no project.
  const editorPersistenceProjectId =
    isConversationAreaPath(location.pathname) || activeConversationId
      ? ''
      : editorPersistenceScopeKey
  // Two terms, because neither alone covers the switch:
  //   - the flag is authoritative once raised, but it is raised from an effect,
  //     so the first render after `activeProjectId` flips never sees it;
  //   - the scope closes exactly that window — it is a render-time fact — but
  //     it says nothing about a re-restore of the project already on screen.
  const isRestoringActiveProjectWorkspace =
    !spatialCanvasActive &&
    (isActiveProjectRestoreFlagged ||
      (Boolean(editorPersistenceProjectId) &&
        restoredWorkspaceScope !== null &&
        restoredWorkspaceScope !== editorPersistenceProjectId))
  const {
    selectProject,
    selectGroup,
    addProject,
    updateProject,
    deleteProject,
    archiveProject,
    restoreProject,
    reorderProjects,
    updateGroup
  } = useProjectActions()
  const { activateProject } = useSpatialProjectNavigation(selectProject)

  const activeTerminalId = useActiveTerminalId()
  const {
    addTerminal,
    closeTerminalView,
    terminateTerminalResource,
    restartTerminalResource,
    renameTerminal
  } = useTerminalActions()

  // File explorer & editor state
  const isExplorerVisible = useFileExplorerVisible()
  const isCliSessionPanelVisible = useCliSessionPanelVisible()
  const isTerminalListVisible = useTerminalListPanelVisible()
  const isSidebarVisible = useSidebarVisible()
  const isMobileWebShell = useMobileWebShell()

  // SSH state
  const sshProfiles = useSSHProfiles()
  const { loadProfiles: loadSSHProfiles, selectProfile: selectSSHProfile } = useSSHActions()
  const activeSSHProfileId = useActiveSSHProfileId()
  const activeSSHProfile = useActiveSSHProfile()
  const [sshPasswordPrompt, setSSHPasswordPrompt] = useState<{
    profileId: string
    profileName: string
  } | null>(null)
  const [sshPasswordInput, setSSHPasswordInput] = useState('')
  const [sshPromptPasswords, setSSHPromptPasswords] = useState<Record<string, string>>({})

  const sshProfileWithPassword = activeSSHProfile
    ? {
        ...activeSSHProfile,
        password: sshPromptPasswords[activeSSHProfile.id] ?? activeSSHProfile.password
      }
    : null

  const sshConn = useSSHConnection(sshProfileWithPassword)

  const handleSSHMkdir = useCallback(async () => {
    if (!sshConn.connectionId) return
    const name = await requestPrompt({
      title: runtimeT('ssh', 'files.newFolderTitle', 'New folder'),
      message: runtimeT('ssh', 'files.newFolderPrompt', 'New folder name:'),
      placeholder: 'folder-name'
    })
    if (!name) return
    const newPath = sshConn.currentPath.endsWith('/')
      ? `${sshConn.currentPath}${name}`
      : `${sshConn.currentPath}/${name}`
    try {
      const r = await sshApi.sftpMkdir(sshConn.connectionId, newPath)
      if (r.success) {
        toast.success(runtimeT('ssh', 'files.created', 'Created: {{name}}', { name }))
        sshConn.loadDirectory(sshConn.currentPath)
      } else toast.error(runtimeT('ssh', 'files.failed', 'Failed: {{error}}', { error: r.error }))
    } catch (error) {
      toast.error(
        runtimeT('ssh', 'files.failed', 'Failed: {{error}}', {
          error: error instanceof Error ? error.message : String(error)
        })
      )
    }
  }, [sshConn.connectionId, sshConn.currentPath, sshConn.loadDirectory])

  const handleSSHCreateFile = useCallback(async () => {
    if (!sshConn.connectionId) return
    const name = await requestPrompt({
      title: runtimeT('ssh', 'files.newFileTitle', 'New file'),
      message: runtimeT('ssh', 'files.newFilePrompt', 'New file name:'),
      placeholder: 'file.txt'
    })
    if (!name) return
    const newPath = sshConn.currentPath.endsWith('/')
      ? `${sshConn.currentPath}${name}`
      : `${sshConn.currentPath}/${name}`
    try {
      const r = await sshApi.sftpCreateFile(sshConn.connectionId, newPath)
      if (r.success) {
        toast.success(runtimeT('ssh', 'files.created', 'Created: {{name}}', { name }))
        sshConn.loadDirectory(sshConn.currentPath)
      } else toast.error(runtimeT('ssh', 'files.failed', 'Failed: {{error}}', { error: r.error }))
    } catch (error) {
      toast.error(
        runtimeT('ssh', 'files.failed', 'Failed: {{error}}', {
          error: error instanceof Error ? error.message : String(error)
        })
      )
    }
  }, [sshConn.connectionId, sshConn.currentPath, sshConn.loadDirectory])

  const handleSSHDelete = useCallback(
    async (entry: SFTPEntry) => {
      if (!sshConn.connectionId) return
      const confirmed = await requestConfirm({
        title: runtimeT('ssh', 'files.deleteTitle', 'Delete'),
        message: runtimeT('ssh', 'files.deletePrompt', 'Delete {{type}} "{{name}}"?', {
          type: entry.entryType,
          name: entry.name
        }),
        variant: 'danger'
      })
      if (!confirmed) return
      try {
        const r = await sshApi.sftpDelete(sshConn.connectionId, entry.path)
        if (r.success) {
          toast.success(runtimeT('ssh', 'files.deleted', 'Deleted: {{name}}', { name: entry.name }))
          sshConn.loadDirectory(sshConn.currentPath)
        } else
          toast.error(
            runtimeT('ssh', 'files.deleteFailed', 'Delete failed: {{error}}', { error: r.error })
          )
      } catch (error) {
        toast.error(
          runtimeT('ssh', 'files.deleteFailed', 'Delete failed: {{error}}', {
            error: error instanceof Error ? error.message : String(error)
          })
        )
      }
    },
    [sshConn.connectionId, sshConn.currentPath, sshConn.loadDirectory]
  )

  const handleSSHRename = useCallback(
    async (entry: SFTPEntry) => {
      if (!sshConn.connectionId) return
      const newName = await requestPrompt({
        title: runtimeT('ssh', 'files.renameTitle', 'Rename'),
        message: runtimeT('ssh', 'files.renamePrompt', 'Rename "{{name}}" to:', {
          name: entry.name
        }),
        defaultValue: entry.name
      })
      if (!newName || newName === entry.name) return
      const pp = entry.path.substring(0, entry.path.lastIndexOf('/'))
      try {
        const r = await sshApi.sftpRename(sshConn.connectionId, entry.path, `${pp}/${newName}`)
        if (r.success) {
          toast.success(
            runtimeT('ssh', 'files.renamed', 'Renamed: {{name}} → {{newName}}', {
              name: entry.name,
              newName
            })
          )
          sshConn.loadDirectory(sshConn.currentPath)
        } else
          toast.error(
            runtimeT('ssh', 'files.renameFailed', 'Rename failed: {{error}}', { error: r.error })
          )
      } catch (error) {
        toast.error(
          runtimeT('ssh', 'files.renameFailed', 'Rename failed: {{error}}', {
            error: error instanceof Error ? error.message : String(error)
          })
        )
      }
    },
    [sshConn.connectionId, sshConn.currentPath, sshConn.loadDirectory]
  )

  // Load SSH profiles on mount
  useEffect(() => {
    loadSSHProfiles()
  }, [loadSSHProfiles])

  // Reconcile real SSH connection status from the backend (heartbeat,
  // reconnect, failure). Without this the badge can only ever show the
  // optimistic state set at connect time.
  useEffect(() => {
    if (typeof sshApi?.onConnectionStatusChanged !== 'function') return
    const unlisten = sshApi.onConnectionStatusChanged((connectionId, status, error) => {
      useSSHStore.getState().updateConnectionStatus(connectionId, status, error)
    })
    return () => {
      unlisten?.()
    }
  }, [])

  const handleSelectSSHProfile = useCallback(
    (profileId: string) => {
      selectSSHProfile(profileId)
    },
    [selectSSHProfile]
  )

  // Snapshot what was on disk before this session writes anything back, so a
  // crash or an accidental close leaves something the user can look at.
  useEffect(() => {
    if (!isLoaded || projects.length === 0) return
    void useLastSessionStore.getState().capture(projects)
  }, [isLoaded, projects])

  const handleSelectProject = useCallback(
    (id: string) => {
      useWorkspaceStore.getState().hideAgentLauncher()
      if (isSpatialCanvasActive()) {
        // One shared canvas across projects: switching the active project is a
        // navigation/context change, not a workspace swap. Never restore or
        // clear the canvas tree while the canvas is presenting it.
        selectSSHProfile(null)
        projectTerminalDismissedRef.current = false
        activateProject(id)
        return
      }
      selectProject(id)
      selectSSHProfile(null) // Deselect SSH when switching to project
      // Keep file explorer visibility strictly aligned with the user's global
      // preference (`fileExplorerVisible`): switching projects or opening a new
      // project terminal updates the explorer root without forcibly reopening
      // a panel the user chose to keep closed.
      projectTerminalDismissedRef.current = false
      if (location.pathname !== '/') {
        navigate('/')
        return
      }
      // Returned so a caller can act on the project's own layout once it has
      // replaced the previous one.
      return restoreProjectWorkspace(id).then((restored) => {
        useConversationStore.getState().setActiveConversationId(null)
        if (!restored) useWorkspaceStore.getState().resetLayout()
      })
    },
    [activateProject, location.pathname, navigate, selectProject, selectSSHProfile]
  )
  const ensureWorkspaceVisible = useCallback(() => {
    if (useSSHStore.getState().activeProfileId) {
      useSSHStore.getState().selectProfile(null)
    }
    if (location.pathname !== '/') {
      navigate('/')
    }
  }, [location.pathname, navigate])

  // Explicit terminal launch from the project row. Selects the project first so
  // the terminal lands in the right one, and passes `explicit` so a user who
  // just closed the last terminal can still ask for another.
  const handleOpenProjectTerminal = useCallback(
    (id: string) => {
      if (useProjectStore.getState().activeProjectId !== id) handleSelectProject(id)
      setTimeout(() => ensureVisibleProjectTerminalRef.current(id, { explicit: true }), 0)
    },
    [handleSelectProject]
  )

  // A pick in the row's worktree menu: always a new shell, rooted in that
  // worktree (`null` = the main checkout), which also becomes the active one.
  // Switching projects first waits for that project's layout to land, or the
  // restore would replace the pane the new terminal was just put in.
  const handleOpenWorktreeTerminal = useCallback(
    (projectId: string, worktreeId: string | null) => {
      const switching = useProjectStore.getState().activeProjectId !== projectId
      const ready = switching ? handleSelectProject(projectId) : undefined
      void Promise.resolve(ready).then(async () => {
        const project = useProjectStore.getState().projects.find((p) => p.id === projectId)
        const cwd = worktreeId
          ? project?.worktrees?.find((w) => w.id === worktreeId)?.path
          : project?.path
        if (!cwd) return
        useWorkspaceStore.getState().hideAgentLauncher()
        const outcome = await activateAndOpenTerminal(projectId, worktreeId, cwd)
        if (outcome.status !== 'opened') {
          toast.error(
            runtimeT(
              'projects',
              'worktreeMenu.openFailed',
              'Could not open a terminal in this worktree'
            ),
            outcome.status === 'spawn-failed' && outcome.error
              ? { description: outcome.error }
              : undefined
          )
        }
      })
    },
    [handleSelectProject]
  )

  const handleSelectGroup = useCallback(
    (groupId: string) => {
      const group = groups.find((candidate) => candidate.id === groupId)
      if (!group) return
      if (isSpatialCanvasActive()) {
        useWorkspaceStore.getState().hideAgentLauncher()
        selectGroup(groupId)
        selectSSHProfile(null)
        const groupProjectId = useProjectStore.getState().activeProjectId
        if (groupProjectId) setRestoredWorkspaceScope(groupProjectId)
        return
      }
      useWorkspaceStore.getState().hideAgentLauncher()
      selectGroup(groupId)
      selectSSHProfile(null)
      projectTerminalDismissedRef.current = false
      if (location.pathname !== '/') {
        navigate('/')
        return
      }
      // Restore the project the group just activated, not a workspace belonging
      // to the group. `selectGroup` above has already moved `activeProjectId` to
      // the group's preferred member, so this is that member's own tab set — the
      // same one a direct click on it would show.
      const groupProjectId = useProjectStore.getState().activeProjectId
      if (!groupProjectId) {
        useConversationStore.getState().setActiveConversationId(null)
        useWorkspaceStore.getState().resetLayout()
        return
      }
      void restoreProjectWorkspace(groupProjectId).then((restored) => {
        useConversationStore.getState().setActiveConversationId(null)
        if (!restored) useWorkspaceStore.getState().resetLayout()
      })
    },
    [groups, location.pathname, navigate, selectGroup, selectSSHProfile]
  )
  const activeTab = useActiveTab()
  const paneRoot = usePaneRoot()
  const fullscreenPaneId = useFullscreenPaneId()
  const isAgentLauncherOpen = useWorkspaceStore((s) => s.agentLauncherPaneId !== null)
  const fullscreenPane = useMemo(() => {
    if (!fullscreenPaneId) return null
    const pane = findPaneById(paneRoot, fullscreenPaneId)
    return pane?.type === 'leaf' ? pane : null
  }, [fullscreenPaneId, paneRoot])
  const prevProjectIdRef = useRef<string>('')
  /** Root path the file explorer is currently showing (display only, not watching). */
  const displayedRootPathRef = useRef<string | null>(null)
  const projectSwitchRequestIdRef = useRef(0)
  const projectTerminalDismissedRef = useRef(false)
  const closingTerminalIdsRef = useRef<string[]>([])
  closingTerminalIdsRef.current = closingTerminalIds
  const ensureVisibleProjectTerminalRef = useRef<
    (projectId: string, options?: { explicit?: boolean }) => void
  >(() => {})
  const locationPathRef = useRef(location.pathname)
  locationPathRef.current = location.pathname

  // Ref for terminal close handler — used inside keydown effect to avoid
  // declaration-order dependency. The ref is updated each render.
  const handleCloseTerminalRef = useRef<((id: string, tabId: string) => void) | null>(null)

  /** Close the active tab (reused by keyboard shortcut and native menu event). */
  const closeActiveTab = useCallback(() => {
    if (!activeTab) return
    if (activeTab.type === 'editor') {
      const fileState = useEditorStore.getState().openFiles.get(activeTab.filePath)
      if (fileState?.isDirty) {
        setDirtyCloseFilePath(activeTab.filePath)
      } else {
        const didClose = useEditorStore.getState().closeFileIfIdle(activeTab.filePath)
        if (didClose) {
          useWorkspaceStore.getState().removeTab(activeTab.id)
        }
      }
    } else if (activeTab.type === 'git' || activeTab.type === 'git-history') {
      useWorkspaceStore.getState().removeTab(activeTab.id)
    } else if (activeTab.type === 'terminal') {
      handleCloseTerminalRef.current?.(activeTab.terminalId, activeTab.id)
    } else if (activeTab.type === 'browser') {
      useBrowserSessionStore.getState().removeTab(activeTab.browserTabId)
      useWorkspaceStore.getState().removeTab(activeTab.id)
    } else if (activeTab.type === 'agent-chat') {
      const acp = useAcpStore.getState()
      const conversationId =
        activeTab.conversationId ??
        (activeTab.sessionId ? acp.sessions[activeTab.sessionId]?.conversationId : undefined)
      if (conversationId) acp.closeChatView(conversationId)
      else if (activeTab.sessionId) useWorkspaceStore.getState().removeTab(activeTab.id)
    }
  }, [activeTab])

  // File watcher hook
  useFileWatcher()

  useEffect(() => {
    const persistBeforeUnload = () => {
      if (!activeProjectId) return
      void flushTerminalCanvas()
      void flushSpatialLayout()
      persistState(editorPersistenceScopeKey)
      const terminalProjectIds =
        activeGroupProjects.length > 0
          ? activeGroupProjects.map((project) => project.id)
          : [activeProjectId]
      for (const projectId of terminalProjectIds) {
        void saveTerminalLayout(projectId).catch((error) => {
          console.warn('Failed to persist terminal layout before reload:', error)
        })
      }
      // R4: force-flush a non-debounced snapshot of every live ACP session's
      // cached payload on refresh unload so the durable copy is at worst one
      // turn behind (never truncated by a live-window trim). Best-effort: a
      // hard refresh may still abort the in-flight async drain (matching
      // `persistSession`'s never-throw contract) — log on failure, never
      // throw on unload.
      try {
        useAcpStore.getState().flushLiveSessionSaves()
      } catch (error) {
        console.warn('Failed to snapshot ACP sessions before reload:', error)
      }
      void flushSessionHistory().catch((error) => {
        console.warn('Failed to flush ACP history before reload:', error)
      })
    }

    window.addEventListener('beforeunload', persistBeforeUnload)
    window.addEventListener('pagehide', persistBeforeUnload)

    return () => {
      window.removeEventListener('beforeunload', persistBeforeUnload)
      window.removeEventListener('pagehide', persistBeforeUnload)
    }
  }, [activeGroupProjects, activeProjectId, editorPersistenceScopeKey])

  // Worktree shortcut handlers
  useWorktreeShortcuts()

  // Sync file explorer root path and register project root watcher when project changes
  useEffect(() => {
    if (activeGroupId) {
      const groupScopeKey = `group:${activeGroupId}:${activeGroupProjects
        .map((project) => `${project.id}:${project.path}`)
        .join('|')}`
      if (groupScopeKey === prevProjectIdRef.current) return
      useFileExplorerStore.getState().setRoots(
        activeGroupProjects.map((project) => ({
          projectId: project.id,
          name: project.name,
          path: project.path ?? ''
        })),
        activeProject?.path
      )
      prevProjectIdRef.current = groupScopeKey
      return
    }

    const nextRootPathCandidate = activeProject?.path
    if (
      !activeProjectId ||
      typeof nextRootPathCandidate !== 'string' ||
      nextRootPathCandidate === ''
    ) {
      // Project removed or has no path — clear the explorer root. The watched
      // root set is owned by the effect below and follows the same scope.
      useFileExplorerStore.getState().setRootPath('')
      prevProjectIdRef.current = activeProjectId
      return
    }
    if (activeProjectId === prevProjectIdRef.current) {
      return
    }

    const nextRootPath = nextRootPathCandidate

    const switchRequestId = ++projectSwitchRequestIdRef.current

    let cancelled = false

    // Only the explorer's displayed root moves here. Watching follows the same
    // scope but is owned by the effect below, so a switch no longer has to
    // sequence "watch the new root, then release the old one" by hand.
    async function applyProjectSwitch(): Promise<void> {
      if (cancelled || switchRequestId !== projectSwitchRequestIdRef.current) return
      useFileExplorerStore.getState().setRootPath(nextRootPath)
      prevProjectIdRef.current = activeProjectId
    }

    void applyProjectSwitch()

    return () => {
      cancelled = true
    }
  }, [activeGroupId, activeGroupProjects, activeProject?.path, activeProjectId])

  // One predicate for "the file tree is showing a Conversation's workspace".
  //
  // The displayed root, the watched root set and the explorer's visibility gate
  // must agree, and they did not: the tree used `/c/` while the watched set used
  // `isConversationAreaPath`, which also matches `/conversations`. On that route
  // the tree showed the active project while the host watched the Conversation's
  // cwd — or nothing at all — so file changes, git status and external-edit
  // reloads all went quiet with no way to tell.
  //
  // `/conversations` is the list, not an open Conversation; only `/c/<id>` has a
  // workspace to follow.
  const fileTreeFollowsConversation = location.pathname.startsWith('/c/')
  // Likewise only an open quick terminal, not the list, has a folder to follow.
  const openQuickTerminalId = matchPath('/quick-terminals/:quickTerminalId', location.pathname)
    ?.params.quickTerminalId
  const openQuickTerminalCwd = useQuickTerminalStore((state) =>
    openQuickTerminalId
      ? state.records.find((record) => record.id === openQuickTerminalId)?.cwd
      : undefined
  )
  // The folder the file tree follows instead of the active project: the open
  // Conversation's workspace, or the open quick terminal's folder. Empty while
  // that is still loading; null everywhere else, where the tree shows the
  // project.
  const fileTreeFollowedRoot = fileTreeFollowsConversation
    ? (activeConversation?.workspaceCwd ?? '')
    : openQuickTerminalId
      ? (openQuickTerminalCwd ?? '')
      : null

  // The file tree follows that folder while one is open, and the active project
  // elsewhere. Project switches keep their dedicated effect above; this one only
  // owns scope transitions.
  useEffect(() => {
    const explorer = useFileExplorerStore.getState()
    // The project's tree as it was before the detour, if there was one.
    const setAsideExpandedDirs = explorer.setAsideExpandedDirs
    if (fileTreeFollowedRoot === null && activeGroupId) {
      explorer.setRoots(
        activeGroupProjects.map((project) => ({
          projectId: project.id,
          name: project.name,
          path: project.path ?? ''
        })),
        activeProject?.path
      )
      displayedRootPathRef.current = null
      if (setAsideExpandedDirs) void explorer.restoreExpandedDirs([...setAsideExpandedDirs])
      return
    }
    const desiredRoot = fileTreeFollowedRoot ?? activeProject?.path ?? ''
    if (!desiredRoot || desiredRoot === displayedRootPathRef.current) return
    if (fileTreeFollowedRoot !== null) {
      explorer.showOutsideRoot(desiredRoot)
    } else {
      explorer.setRootPath(desiredRoot)
      if (setAsideExpandedDirs) void explorer.restoreExpandedDirs([...setAsideExpandedDirs])
    }
    displayedRootPathRef.current = desiredRoot
    return
  }, [fileTreeFollowedRoot, activeGroupId, activeGroupProjects, activeProject?.path])

  // Single owner of the watched root set.
  //
  // Roots, not directories: the host watches each one recursively, so the file
  // explorer expanding a folder registers nothing. This used to be split across
  // two effects with different rules — one released the previous root before
  // clearing its ref, the other cleared the ref without releasing — while the
  // explorer registered roots of its own on top. With no refcount behind the
  // shared key, an unwatch from either side silently released a root the other
  // still believed it held, and the group branch never registered a root at all.
  useEffect(() => {
    const candidates =
      fileTreeFollowedRoot !== null
        ? [fileTreeFollowedRoot]
        : activeGroupId
          ? activeGroupProjects.map((project) => project.path)
          : [activeProject?.path]
    const roots = candidates.filter((root): root is string => Boolean(root))

    let cancelled = false
    void filesystemApi.setWatchRoots(roots).then((result) => {
      if (cancelled || result.success) return
      // Web client: watching is unavailable there. The explorer still works, it
      // just gets no live events — not a load error to put in the user's face.
      if (result.code === 'WEB_UNSUPPORTED') return
      useFileExplorerStore.getState().setRootLoadError({
        message:
          result.error ??
          runtimeT(
            'projects',
            'filesystemErrors.watchProjectDirectory',
            'Failed to watch project directory'
          ),
        code: result.code ?? 'WATCH_FAILED'
      })
    })

    return () => {
      cancelled = true
    }
  }, [fileTreeFollowedRoot, activeGroupId, activeGroupProjects, activeProject?.path])

  // Editor state persistence
  useEditorPersistence(
    editorPersistenceProjectId,
    activeGroupId
      ? {
          projectIds: activeGroupProjects.map((project) => project.id),
          rootPaths: activeGroupProjects.flatMap((project) => (project.path ? [project.path] : [])),
          manifestProjectId: null,
          notificationProjectId: activeProjectId
        }
      : {
          projectIds: activeProjectId ? [activeProjectId] : [],
          rootPaths: activeProject?.path ? [activeProject.path] : [],
          manifestProjectId: activeProjectId || null,
          notificationProjectId: activeProjectId
        }
  )

  // SessionWorkspace is keyed only by canonical ConversationId. The legacy
  // project manifest remains a read-only migration input and receives no live writes.
  useSessionWorkspaceSync(activeConversationId)

  // Ensure tabs exist for currently visible project terminals.
  // Project workspace loading/removal is owned by persistence + restore flows.
  // Debounce: rapid terminal store mutations (addTerminal → setTerminalPtyId →
  // addTabToPane) settle before syncTerminalTabs runs, preventing the MOUNT/UNMOUNT
  // cascade where intermediate states look like "orphaned" tabs.
  const ensureCallCountRef = useRef(0)
  const lastEnsuredTerminalIdsRef = useRef<string[]>([])
  const lastEnsuredProjectIdRef = useRef<string>('')
  const syncDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const openTerminalIdsKey = useTerminalStore((state) =>
    state.terminals
      .filter((terminal) => terminal.projectId === activeProjectId && isOpenTerminalView(terminal))
      .map((terminal) => terminal.id)
      .join('\0')
  )

  useEffect(() => {
    const terminalIds = openTerminalIdsKey ? openTerminalIdsKey.split('\0') : []

    // Clear any pending debounce — only the latest mutation triggers a sync.
    if (syncDebounceTimerRef.current) {
      clearTimeout(syncDebounceTimerRef.current)
      syncDebounceTimerRef.current = null
    }

    // The spatial canvas aggregates live terminals across projects; rewriting
    // this shared tree against one project's terminal list would leak tabs.
    if (isSpatialCanvasActive()) {
      lastEnsuredTerminalIdsRef.current = terminalIds
      lastEnsuredProjectIdRef.current = activeProjectId
      return
    }

    // A Conversation's workspace is not this sync's tree to edit. It is loaded
    // and written by the session-workspace sync, and the project's terminals
    // have no business in it — materialising one here put a project shell in
    // the Conversation's tab bar, the mirror image of the leak in the other
    // direction. Same reasoning as the project-switch guard below: syncing the
    // wrong tree leaks tabs into it.
    //
    // The ref is still advanced so returning to the project workspace does not
    // then look like a project switch.
    if (activeConversationId) {
      lastEnsuredTerminalIdsRef.current = terminalIds
      lastEnsuredProjectIdRef.current = activeProjectId
      return
    }

    // If we switched projects, we should wait for the persistence layer (useEditorPersistence)
    // to finish its job of replacing the entire workspace tree.
    // Forcing a sync on the WRONG tree (the old project's tree) causes "leaking" tabs.
    if (activeProjectId !== lastEnsuredProjectIdRef.current) {
      lastEnsuredTerminalIdsRef.current = terminalIds
      lastEnsuredProjectIdRef.current = activeProjectId
      // We skip the sync here because useEditorPersistence will handle the initial layout.
      return
    }

    const prevIds = lastEnsuredTerminalIdsRef.current
    if (terminalIds.length === prevIds.length && terminalIds.every((id, i) => id === prevIds[i])) {
      return
    }

    // Debounce: wait for store mutations to settle before syncing tabs.
    // This prevents the cascade where syncTerminalTabs runs between addTerminal
    // and addTabToPane, sees a tab as orphaned, removes it, triggering
    // ConnectedTerminal unmount and a restore re-trigger.
    syncDebounceTimerRef.current = setTimeout(() => {
      lastEnsuredTerminalIdsRef.current = terminalIds
      const ensureId = `ensure-${ensureCallCountRef.current++}-${Date.now().toString().slice(-6)}`

      console.log(`[WorkspaceLayout] syncTerminalTabs CALL [${ensureId}]`, {
        projectId: activeProjectId,
        terminalCount: terminalIds.length,
        terminalIds,
        prevCount: prevIds.length,
        callCount: ensureCallCountRef.current
      })

      const workspaceStore = useWorkspaceStore.getState()
      workspaceStore.syncTerminalTabs(terminalIds)
    }, 100)

    return () => {
      if (syncDebounceTimerRef.current) {
        clearTimeout(syncDebounceTimerRef.current)
        syncDebounceTimerRef.current = null
      }
    }
  }, [openTerminalIdsKey, activeProjectId, activeConversationId])

  // Quick workspaces own their terminal/editor tabs, not the hidden project panes.
  useWorkspaceActiveTabSync(!isQuickTerminalPath(location.pathname))

  // Set by the native "Quit and End All Terminals" item; any other close keeps
  // the Cores (and every terminal) running for the next launch to adopt.
  const endCoreSessionsOnCloseRef = useRef(false)

  const closeAppWithPersistenceFlush = useCallback(async () => {
    try {
      // Each stage is individually bounded and never rejects — see
      // `runCloseFlush`. Previously these were unbounded, so any one hung
      // writer held the window open indefinitely.
      await Promise.all([
        runCloseFlush('app-settings', waitForPendingAppSettingsPersistence()),
        runCloseFlush('terminal-canvas', flushTerminalCanvas()),
        runCloseFlush('spatial-layout', flushSpatialLayout()),
        runCloseFlush(
          'pending-writes',
          // The projects snapshot must be BUILT before the writes are flushed.
          // A focus-only change waits out a coalesce window before
          // `persistProjectsSnapshot` runs, so at this moment it has queued
          // nothing for `flushPendingWrites` to find — quitting right after
          // clicking a project lost that selection.
          flushPendingProjectsSnapshot()
            .then(() => persistenceApi.flushPendingWrites())
            .then((result) => {
              if (!result.success) {
                throw new Error(result.error)
              }
            })
        ),
        // Note: waitForPendingSessionIndexWrite swallows rejections internally
        // (trackPendingIndexWrite catches and logs them), so its failure branch
        // is effectively unreachable — kept bounded anyway in case the
        // swallowing behavior changes.
        runCloseFlush('session-index', waitForPendingSessionIndexWrite()),
        runCloseFlush('acp-history', flushSessionHistory())
      ])

      // Release the consolidated fs watcher while the app can still respond.
      // Tauri otherwise drops it inside `cleanup_before_exit`, which joins the
      // watcher thread ON THE MAIN THREAD with no timeout.
      //
      // This is belt-and-braces, not the fix: macOS Dock/menu quit arrives as
      // an Apple Event and terminates via `applicationWillTerminate` without
      // ever reaching the renderer, so that path still relies on there being
      // exactly one watcher to join (see `tauri-filesystem-api.ts`).
      const unwatched = await filesystemApi.unwatchAllDirectories()
      if (!unwatched.success) {
        void logFrontendError({
          level: 'warn',
          source: 'workspace-close.unwatch',
          message: `stable_code=CLOSE_UNWATCH_FAILED result=DEGRADED error=${unwatched.error}`
        })
      }
    } finally {
      if (endCoreSessionsOnCloseRef.current) {
        windowApi.respondToClose('close', { endCoreSessions: true })
      } else {
        windowApi.respondToClose('close')
      }
      setIsAppCloseDialogOpen(false)
    }
  }, [])

  // Intercept app close to check for unsaved files
  useEffect(() => {
    return windowApi.onCloseRequested(() => {
      endCoreSessionsOnCloseRef.current = false
      const dirtyCount = useEditorStore.getState().getDirtyFileCount()
      if (dirtyCount > 0) {
        setAppCloseDirtyCount(dirtyCount)
        setIsAppCloseDialogOpen(true)
      } else {
        void closeAppWithPersistenceFlush()
      }

      return Promise.resolve(false)
    })
  }, [closeAppWithPersistenceFlush])

  // Tray Quit is an explicit app-quit request. It reuses the renderer's
  // existing dirty-file prompt and persistence flush instead of bypassing it
  // with a native app.exit(0). The payload says whether the quit also ends
  // every terminal and agent session ("Quit and End All Terminals").
  useEffect(() => {
    let unlisten: UnlistenFn | undefined
    let disposed = false
    listen<{ endCoreSessions?: boolean } | null>('tray:quit-requested', (event) => {
      endCoreSessionsOnCloseRef.current = event?.payload?.endCoreSessions === true
      const dirtyCount = useEditorStore.getState().getDirtyFileCount()
      if (dirtyCount > 0) {
        setAppCloseDirtyCount(dirtyCount)
        setIsAppCloseDialogOpen(true)
      } else {
        void closeAppWithPersistenceFlush()
      }
    })
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlisten = fn
        }
      })
      .catch((error) => {
        console.error('Failed to register tray quit listener:', error)
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [closeAppWithPersistenceFlush])

  // Listen for native menu "Close Tab" event (macOS Cmd+W intercepted by menu bar)
  useEffect(() => {
    let unlisten: UnlistenFn | undefined
    let disposed = false
    listen<void>('menu:close-tab', () => {
      if (isQuickTerminalPath(locationPathRef.current)) {
        closeQuickTab()
        return
      }
      // Skip when Agent Launcher is open to avoid accidental tab closure
      if (!isAgentLauncherOpen) {
        closeActiveTab()
      }
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {
        // Not in Tauri context — ignore
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [closeActiveTab, isAgentLauncherOpen])

  // Load snapshots when project changes
  useSnapshotLoader()
  // Load recent commands for command palette
  useRecentCommandsLoader()
  // Load pinned commands for command palette
  usePinnedCommandsLoader()
  // Load command history for current project
  useCommandHistoryLoader(activeProjectId)
  const commandHistory = useCommandHistory(activeProjectId)
  const allCommandHistory = useAllCommandHistory()
  const createSnapshot = useCreateSnapshot()

  const handleCreateSnapshot = useCallback(
    async (name: string, description?: string) => {
      await createSnapshot(name, description)
    },
    [createSnapshot]
  )

  const handleOpenSnapshotModal = useCallback(() => {
    setIsCommandPaletteOpen(false)
    setIsCreateSnapshotModalOpen(true)
  }, [])

  // Keyboard shortcuts
  const shortcuts = useKeyboardShortcutsStore((state) => state.shortcuts)
  const handleOpenProjectSettings = useCallback(() => {
    setIsCommandPaletteOpen(false)
    navigate('/settings')
  }, [navigate])

  const handleOpenAppPreferences = useCallback(() => {
    setIsCommandPaletteOpen(false)
    if (useThemePickerStore.getState().isOpen) {
      useThemePickerStore.getState().cancel()
    }
    navigate('/preferences')
  }, [navigate])

  const handleOpenCommandHistory = useCallback(() => {
    setIsCommandPaletteOpen(false)
    setIsCommandHistoryOpen(true)
  }, [])

  const handleOpenShortcutMenu = useCallback(() => {
    setIsCommandPaletteOpen(false)
    setIsShortcutMenuOpen(true)
  }, [])

  // SSH - just select profile (SSH workspace handles its own connect/terminal)
  const handleSSHConnect = useCallback(
    (profileId: string) => {
      const profile = sshProfiles.find((p) => p.id === profileId)
      if (!profile) return

      if (profile.authMethod === 'password' && !profile.hasStoredPassword) {
        // No password in OS keychain — show password prompt
        setSSHPasswordPrompt({ profileId, profileName: profile.name })
        setSSHPasswordInput('')
      } else {
        // Select profile → SSH workspace handles connect
        selectSSHProfile(profileId)
      }
    },
    [sshProfiles, selectSSHProfile]
  )

  const handleSSHPasswordSubmit = useCallback(() => {
    if (!sshPasswordPrompt) return
    const password = sshPasswordInput
    setSSHPromptPasswords((prev) => ({
      ...prev,
      [sshPasswordPrompt.profileId]: password
    }))
    setSSHPasswordPrompt(null)
    setSSHPasswordInput('')
    selectSSHProfile(sshPasswordPrompt.profileId)
  }, [sshPasswordPrompt, sshPasswordInput, selectSSHProfile])

  const getShortcutLabel = useCallback(
    (id: string): string | undefined => {
      const shortcut = shortcuts[id]
      const key = shortcut ? (shortcut.customKey ?? shortcut.defaultKey) : ''
      return key ? formatKeyForDisplay(key) : undefined
    },
    [shortcuts]
  )

  // ⌘1–9 / Ctrl+1–9 switch projects; fixed, not part of the shortcut table.
  const getProjectShortcutLabel = useCallback(
    (index: number): string | undefined => formatKeyForDisplay(`ctrl+${index + 1}`),
    []
  )

  const uiZoomLevel = useUiZoomLevel()
  const colorTheme = useColorTheme()
  const appearanceMode = useAppearanceMode()

  const isThemePickerOpen = useThemePickerOpen()

  const closeThemePickerPeerOverlays = useCallback(() => {
    setIsCommandPaletteOpen(false)
    setIsShortcutMenuOpen(false)
    setIsCommandHistoryOpen(false)
  }, [])

  const handleToggleThemePicker = useCallback(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
    if (location.pathname === '/preferences') {
      navigate('/')
    }
    closeThemePickerPeerOverlays()
    useThemePickerStore.getState().toggle(getEffectiveThemeId(colorTheme, appearanceMode))
  }, [appearanceMode, closeThemePickerPeerOverlays, colorTheme, location.pathname, navigate])

  const handleOpenThemePicker = useCallback(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
    if (location.pathname === '/preferences') {
      navigate('/')
    }
    closeThemePickerPeerOverlays()
    const store = useThemePickerStore.getState()
    if (!store.isOpen) {
      store.open(getEffectiveThemeId(colorTheme, appearanceMode))
    }
  }, [appearanceMode, closeThemePickerPeerOverlays, colorTheme, location.pathname, navigate])

  const appDefaultShell = useDefaultShell()
  const maxTerminals = useMaxTerminalsPerProject()
  const updateAppSetting = useUpdateAppSetting()
  const updatePanelVisibility = useUpdatePanelVisibility()

  const handleToggleTerminalList = useCallback((): void => {
    void updatePanelVisibility('terminalListPanelVisible', !isTerminalListVisible).catch(
      (error) => {
        toast.error(
          error instanceof Error
            ? error.message
            : runtimeT(
                'workspace',
                'errors.updateTerminalListVisibility',
                'Failed to update terminal list visibility'
              )
        )
      }
    )
  }, [updatePanelVisibility, isTerminalListVisible])

  // Helper to get active key for a shortcut
  const getActiveKey = useCallback(
    (id: string): string => {
      const shortcut = shortcuts[id]
      return shortcut?.customKey ?? shortcut?.defaultKey ?? ''
    },
    [shortcuts]
  )

  // Shared whole-UI zoom action used by both the DOM keydown path and the
  // keyboardApi.onShortcut callback so behavior stays identical.
  const applyZoomAction = useCallback(
    (action: 'zoomIn' | 'zoomOut' | 'zoomReset'): void => {
      const next =
        action === 'zoomIn'
          ? Math.min(uiZoomLevel + UI_ZOOM_STEP, UI_ZOOM_MAX)
          : action === 'zoomOut'
            ? Math.max(uiZoomLevel - UI_ZOOM_STEP, UI_ZOOM_MIN)
            : UI_ZOOM_DEFAULT
      if (next !== uiZoomLevel) updateAppSetting('uiZoomLevel', next)
    },
    [uiZoomLevel, updateAppSetting]
  )

  // Desktop: the independent Conversation area (list dashboard + open conversations) is
  // entered from the Activity Rail chat toggle; the portable index route owns the regular
  // project workspace with terminal panes, so the two areas never render side by side.
  // The phone shell keeps its own navigation and still owns the dashboard at its root.
  const isConversationListRoute = location.pathname === '/conversations'
  const isOpenConversationRoute = location.pathname.startsWith('/c/')
  // File explorer visibility follows the open Conversation's or quick terminal's
  // folder there and the active project elsewhere — the same scope the
  // displayed root and the watched root set use.
  const explorerRootVisible =
    fileTreeFollowedRoot !== null ? Boolean(fileTreeFollowedRoot) : Boolean(activeProject?.path)
  const isConversationRoute =
    isConversationListRoute ||
    location.pathname.startsWith('/c/') ||
    (isMobileWebShell && location.pathname === '/')
  const isWorkspaceRoute =
    location.pathname.startsWith('/c/') ||
    (!isMobileWebShell && (location.pathname === '/' || location.pathname === '/terminal'))
  // The quick terminal page gets the switcher bar too, so a project is one click
  // away. The list and an open quick terminal are one page, so both get it and
  // picking a quick terminal does not shift the page. Not on the phone shell,
  // where `/` is the conversation list and a project chip could not land.
  const isQuickTerminalRoute =
    !isMobileWebShell &&
    (location.pathname === '/quick-terminals' || location.pathname.startsWith('/quick-terminals/'))

  useEffect(() => {
    if (isOpenConversationRoute) {
      useWorkspaceStore.getState().hideAgentLauncher()
    }
  }, [isOpenConversationRoute])

  // Unified tab cycling - cycles through ALL workspace tabs in active pane
  const cycleTab = useCallback(
    (direction: 'next' | 'prev') => {
      if (!isWorkspaceRoute) return
      const store = useWorkspaceStore.getState()
      const nextTabId = store.getNextTabId(direction === 'next' ? 1 : -1)
      if (nextTabId) {
        store.setActiveTab(store.activePaneId, nextTabId)
      }
    },
    [isWorkspaceRoute]
  )

  // Terminal creation callbacks - defined before keyboard shortcut useEffect
  const handleCreateTerminalInPane = useCallback(
    async (
      paneId: string,
      shellName?: string,
      targetProjectId?: string,
      // When set, the terminal lands in a fresh pane on that side of `paneId`
      // instead of as another tab in it. Threaded through here rather than
      // given its own function so the cwd / Conversation-scope / group-prompt
      // resolution above it has exactly one implementation.
      splitPosition?: 'left' | 'right' | 'top' | 'bottom'
    ) => {
      // Terminals are Conversation-scoped only inside an open Conversation;
      // the regular project workspace keeps scope-less project terminals.
      const inConversationScope =
        location.pathname.startsWith('/c/') && Boolean(activeConversationId)
      if (!inConversationScope && activeGroupProjects.length > 1 && !targetProjectId) {
        setPendingTerminalRoot({ paneId, shellName, splitPosition })
        return
      }
      const terminalProjectId = targetProjectId ?? activeProjectId
      const terminalProject = projects.find((project) => project.id === terminalProjectId)
      const cwd = inConversationScope
        ? (activeConversation?.workspaceCwd ?? getDefaultCwdForProject(activeProjectId))
        : getDefaultCwdForProject(terminalProjectId)

      const spawnOptions = {
        shell: shellName || terminalProject?.defaultShell || appDefaultShell || undefined,
        envVars: terminalProject?.envVars,
        maxTerminalsPerProject: maxTerminals,
        conversationId: inConversationScope ? (activeConversationId ?? undefined) : undefined
      }
      const result = splitPosition
        ? await spawnTerminalInSplit(paneId, terminalProjectId, cwd, splitPosition, spawnOptions)
        : await spawnTerminalInPane(paneId, terminalProjectId, cwd, spawnOptions)
      if (!result.success) {
        toast.error(
          result.error ||
            runtimeT('workspace', 'errors.createTerminal', 'Failed to create terminal')
        )
      }
    },
    [
      activeConversation?.workspaceCwd,
      activeConversationId,
      activeGroupProjects,
      activeProjectId,
      appDefaultShell,
      location.pathname,
      maxTerminals,
      projects
    ]
  )

  // ADR-004.5: command-bar "Launch Agent" entry. Launches the default agent's
  // TUI in the active pane with no seed prompt so the user composes inside the
  // agent UI; the empty-pane launcher offers the full prompt+picker flow.
  const handleLaunchAgent = useCallback(async () => {
    ensureWorkspaceVisible()
    const paneId = useWorkspaceStore.getState().activePaneId
    if (!paneId || !activeProjectId) return
    const cwd = getDefaultCwdForProject(activeProjectId)
    const result = await launchAgentInPane(
      paneId,
      activeProjectId,
      cwd,
      BUILT_IN_AGENTS[0],
      undefined,
      {
        envVars: activeProject?.envVars,
        maxTerminalsPerProject: maxTerminals
      }
    )
    if (!result.success) {
      toast.error(
        result.error || runtimeT('workspace', 'errors.launchAgent', 'Failed to launch agent')
      )
    }
  }, [activeProjectId, activeProject?.envVars, maxTerminals, ensureWorkspaceVisible])

  const handleAddTerminal = useCallback(
    (paneId: string | undefined, shell?: ShellInfo) => {
      ensureWorkspaceVisible()
      const targetPaneId = paneId ?? useWorkspaceStore.getState().activePaneId
      if (!targetPaneId) return
      if (shell) {
        handleCreateTerminalInPane(targetPaneId, shell.path)
      } else {
        handleCreateTerminalInPane(targetPaneId)
      }
    },
    [handleCreateTerminalInPane, ensureWorkspaceVisible]
  )

  const handleSplitTerminal = useCallback(
    (paneId: string, position: 'left' | 'right' | 'top' | 'bottom') => {
      void handleCreateTerminalInPane(paneId, undefined, undefined, position)
    },
    [handleCreateTerminalInPane]
  )

  useEffect(() => {
    if (location.pathname !== '/terminal') return
    const workspace = useWorkspaceStore.getState()
    const existing = getAllLeafPanes(workspace.root).flatMap((leaf) =>
      (leaf.tabs ?? [])
        .filter((tab) => tab.type === 'terminal')
        .map((tab) => ({ paneId: leaf.id, tabId: tab.id }))
    )
    const first = existing[0]
    if (first) {
      if (workspace.activePaneId !== first.paneId) {
        workspace.setActivePane(first.paneId)
      }
      workspace.setActiveTab(first.paneId, first.tabId)
      return
    }
    handleAddTerminal(undefined)
  }, [handleAddTerminal, location.pathname])

  const ensureVisibleProjectTerminal = useCallback(
    (projectId: string, options?: { explicit?: boolean }) => {
      if (locationPathRef.current !== '/') return
      if (applyPendingTerminalFocus(projectId)) return
      // The project's terminals are still being restored. Opening one now
      // would race that restore, and autosave would write the new terminal
      // over the record of the PTY the restore is about to adopt. The restore
      // opens a terminal itself when there is nothing to bring back.
      if (isProjectTerminalRestoreInProgress(projectId) && !options?.explicit) return
      // The user just hid the last project terminal. Do not undo that close
      // by spawning or reopening from the restore path. An explicit click on
      // the row's terminal button is the user asking again, so it overrides.
      if (projectTerminalDismissedRef.current && !options?.explicit) {
        void logFrontendError({
          level: 'warn',
          source: 'workspace-layout.project-terminal',
          message: `skip auto-open after user close projectId=${projectId}`
        })
        return
      }
      const workspace = useWorkspaceStore.getState()
      const terminals = useTerminalStore
        .getState()
        .terminals.filter((terminal) => terminal.projectId === projectId)
      const hasVisibleProjectTerminal = getAllLeafPanes(workspace.root).some((leaf) =>
        leaf.tabs.some((tab) => {
          if (tab.type !== 'terminal') return false
          return terminals.some((terminal) => terminal.id === tab.terminalId)
        })
      )
      if (hasVisibleProjectTerminal) return
      const hiddenLive = terminals.find(
        (terminal) => terminal.ptyId && !isOpenTerminalView(terminal)
      )
      if (hiddenLive) {
        useWorkspaceStore.getState().reopenTerminalView(hiddenLive.id)
        return
      }
      const liveVisible = terminals.find(
        (terminal) => terminal.ptyId && isOpenTerminalView(terminal)
      )
      if (liveVisible) {
        useWorkspaceStore.getState().ensureTerminalTab(liveVisible.id, undefined, true)
        return
      }
      const hasOtherProjectContent = getAllLeafPanes(workspace.root).some((leaf) =>
        leaf.tabs.some(
          (tab) =>
            tab.type === 'editor' ||
            tab.type === 'browser' ||
            tab.type === 'git' ||
            tab.type === 'git-history'
        )
      )
      if (!hasOtherProjectContent) {
        workspace.resetLayout()
      }
      useWorkspaceStore.getState().hideAgentLauncher()
      handleAddTerminal(undefined)
    },
    [handleAddTerminal]
  )
  ensureVisibleProjectTerminalRef.current = ensureVisibleProjectTerminal

  // Desktop host heads-up: an MCP workspace call opened a terminal. Attach the
  // existing live PTY (never spawn or kill another) and reveal its tab.
  useEffect(() => {
    if (!isTauriContext()) return

    let cancelled = false
    let unlisten: UnlistenFn | undefined
    try {
      void listen<McpOpenTerminalEvent>('se:mcp-open-terminal', (event) => {
        if (cancelled) return
        const payload = event.payload
        if (payload.quickTerminalId && !payload.projectId) {
          navigate(`/quick-terminals/${payload.quickTerminalId}`)
          return
        }
        const projectId = payload.projectId
        if (!projectId) return

        useWorkspaceStore.getState().hideAgentLauncher()
        activateProject(projectId)
        if (locationPathRef.current !== '/') navigate('/')

        const terminalStore = useTerminalStore.getState()
        let record =
          terminalStore.findTerminalByPtyId(payload.terminalId) ??
          terminalStore.terminals.find((terminal) => terminal.id === payload.terminalId)
        if (!record) {
          const adoptedId = terminalStore.adoptRemoteProjectTerminal({
            terminalId: payload.terminalId,
            projectId,
            cwd: payload.cwd,
            cols: 80,
            rows: 24,
            shell: 'shell'
          })
          if (adoptedId) {
            record = useTerminalStore
              .getState()
              .terminals.find((terminal) => terminal.id === adoptedId)
            if (record && payload.title) {
              useTerminalStore.getState().renameTerminal(record.id, payload.title)
            }
          }
        }
        if (!record) return

        const workspace = useWorkspaceStore.getState()
        const paneId = workspace.activePaneId
        if (!paneId) return
        const tabId = terminalTabId(record.id)
        const existingPane = findPaneContainingTab(workspace.root, tabId)
        if (!existingPane) {
          workspace.addTabToPane(paneId, { type: 'terminal', id: tabId, terminalId: record.id })
        } else if (existingPane.id !== paneId) {
          workspace.setActivePane(existingPane.id)
        }
        useTerminalStore.getState().selectTerminal(record.id)
        useWorkspaceStore.getState().setActiveTab(existingPane?.id ?? paneId, tabId)
      })
        .then((dispose) => {
          if (cancelled) dispose()
          else unlisten = dispose
        })
        .catch((error: unknown) => {
          console.debug('[workspace] MCP terminal-open listener unavailable', error)
        })
    } catch (error) {
      console.debug('[workspace] MCP terminal-open listener unavailable', error)
    }

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [navigate, activateProject])

  // Entering a project (sidebar click or startup with a restored active project)
  // always lands in the regular project workspace: leave the independent
  // Conversation area and open one terminal when the project has none yet, so
  // the project section is entered instead of the chat launcher empty state.
  const conversationWorkspaceActiveRef = useRef(isConversationAreaPath(location.pathname))

  // Opening a conversation replaces the pane tree. Persist the project layout
  // when entering the conversation area (list or an open chat), and restore it
  // only when leaving that area for the project workspace — not when closing
  // or deleting a chat back to /conversations.
  useEffect(() => {
    const inConversationWorkspace = isConversationAreaPath(location.pathname)
    const wasInConversationWorkspace = conversationWorkspaceActiveRef.current
    conversationWorkspaceActiveRef.current = inConversationWorkspace
    if (!wasInConversationWorkspace && inConversationWorkspace && activeProjectId) {
      persistState(activeProjectId)
      return
    }
    if (!wasInConversationWorkspace || inConversationWorkspace || isMobileWebShell) return
    const projectId = activeProjectId
    let cancelled = false
    void (async () => {
      const restored = projectId ? await restoreProjectWorkspace(projectId) : false
      if (cancelled) return
      useConversationStore.getState().setActiveConversationId(null)
      if (!restored) useWorkspaceStore.getState().resetLayout()
      if (projectId) {
        // Layout only. Launching a terminal is an explicit act now — the row's
        // terminal button — so returning from the conversation area restores
        // what was open and adds nothing the user did not ask for.
        projectTerminalDismissedRef.current = false
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeProjectId, isMobileWebShell, location.pathname])
  useEffect(() => {
    if (location.pathname !== '/') return
    const pending = peekPendingTerminalFocus()
    if (!pending || pending.projectId !== activeProjectId) return
    const timer = setTimeout(() => {
      ensureVisibleProjectTerminalRef.current(pending.projectId)
    }, 400)
    return () => clearTimeout(timer)
  }, [activeProjectId, location.pathname])

  // Entering a project used to spawn a terminal here after 400ms, which made
  // every project click a terminal launch. Selecting a project now means "show
  // me this folder" — the file tree follows the selection — and a terminal is
  // launched from the row's terminal button. Nothing is left for this effect to
  // do: `handleSelectProject` and `handleSelectGroup` already clear the
  // dismissed flag on the paths that used to rely on it.

  useEffect(() => {
    return subscribeProjectWorkspaceRestored((projectId) => {
      if (locationPathRef.current !== '/') return
      if (useProjectStore.getState().activeProjectId !== projectId) return
      ensureVisibleProjectTerminal(projectId)
    })
  }, [ensureVisibleProjectTerminal])

  const handleNewBrowserTab = useCallback(
    (paneId?: string) => {
      ensureWorkspaceVisible()
      const resolvedPaneId = paneId ?? useWorkspaceStore.getState().activePaneId
      if (resolvedPaneId) {
        const browserTabId = randomUUID()
        useBrowserSessionStore.getState().createTab(browserTabId)
        useWorkspaceStore.getState().addBrowserTab(browserTabId, resolvedPaneId)
      }
    },
    [ensureWorkspaceVisible]
  )

  const handleOpenAgentChat = useCallback(() => {
    const open = (): void => {
      const paneId = useWorkspaceStore.getState().activePaneId
      if (paneId) useWorkspaceStore.getState().showAgentLauncher(paneId)
    }
    if (!isMobileWebShell && isConversationRoute) {
      if (location.pathname !== '/conversations') navigate('/conversations')
      requestAnimationFrame(open)
      return
    }
    // The launcher overlay only renders on the workspace route; navigate there
    // first when invoked from a child route (e.g. preferences/settings).
    if (location.pathname !== '/') {
      navigate('/')
      requestAnimationFrame(open)
    } else {
      open()
    }
  }, [isConversationRoute, isMobileWebShell, location.pathname, navigate])

  const handleAddGitTab = useCallback(
    (paneId?: string) => {
      ensureWorkspaceVisible()
      const resolvedPaneId = paneId ?? useWorkspaceStore.getState().activePaneId
      if (!resolvedPaneId) return
      const resolvedCwd = getDefaultCwdForProject(activeProjectId) ?? activeProject?.path
      if (!resolvedCwd) return
      useWorkspaceStore.getState().addTabToPane(resolvedPaneId, {
        type: 'git',
        id: `git-${randomUUID()}`,
        cwd: resolvedCwd
      })
    },
    [activeProjectId, activeProject?.path, ensureWorkspaceVisible]
  )

  // If the active project loses its path (switched/deleted) while the mobile
  // Git Changes sheet is open, close it so it never lingers empty.
  useEffect(() => {
    if (gitSheetOpen && !activeProject?.path) {
      setGitSheetOpen(false)
    }
  }, [gitSheetOpen, activeProject?.path])

  const handleAddGitHistoryTab = useCallback(
    (paneId?: string) => {
      ensureWorkspaceVisible()
      const resolvedPaneId = paneId ?? useWorkspaceStore.getState().activePaneId
      if (!resolvedPaneId) return
      // Resolve the worktree-aware cwd (same helper terminal creation uses) so
      // the history reflects the active worktree, not just the project root.
      const resolvedCwd = getDefaultCwdForProject(activeProjectId)
      if (!resolvedCwd) return
      useWorkspaceStore.getState().addTabToPane(resolvedPaneId, {
        type: 'git-history',
        id: `git-history-${randomUUID()}`,
        cwd: resolvedCwd
      })
    },
    [activeProjectId, ensureWorkspaceVisible]
  )

  // Wire StatusBar Git Changes click + WORKTREE_EVENTS (create / merge / archive / terminal)
  const handleSpatialCreateTerminal = useCallback(
    (paneId: string, projectId: string) => handleCreateTerminalInPane(paneId, undefined, projectId),
    [handleCreateTerminalInPane]
  )
  const handleOpenNewProjectModal = useCallback(() => setIsNewProjectModalOpen(true), [])
  const spatialWorkspace = useSpatialWorkspace({
    projects,
    selectProject,
    onOpenProject: handleOpenNewProjectModal,
    createTerminal: handleSpatialCreateTerminal
  })
  useEffect(() => {
    const handleOpenGitChanges = (): void => {
      handleAddGitTab()
    }
    const handleOpenCreateModal = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string; initialName?: string }>).detail
      const targetProjectId = detail?.projectId ?? useProjectStore.getState().activeProjectId
      if (!targetProjectId) return
      setNewWorktreeModal({
        isOpen: true,
        projectId: targetProjectId,
        initialName: detail?.initialName
      })
    }
    const handleOpenMergeDialog = (event: Event): void => {
      const detail = (
        event as CustomEvent<{
          worktreePath?: string
          projectPath?: string
          sourceBranch?: string
          projectName?: string
          targetBranch?: string
        }>
      ).detail
      if (!detail?.worktreePath || !detail.targetBranch) return
      setMergeDialog({
        isOpen: true,
        worktreePath: detail.worktreePath,
        projectPath: detail.projectPath ?? '',
        sourceBranch: detail.sourceBranch ?? '',
        targetBranch: detail.targetBranch,
        projectName: detail.projectName ?? '',
        preview: null,
        loading: true,
        error: null
      })
      void worktreeApi
        .mergePreview(detail.worktreePath, detail.targetBranch)
        .then((result) => {
          setMergeDialog((prev) =>
            prev.isOpen && prev.worktreePath === detail.worktreePath
              ? {
                  ...prev,
                  loading: false,
                  preview: result.success ? (result.data ?? null) : null,
                  error: result.success ? null : (result.error ?? 'Failed to preview merge')
                }
              : prev
          )
        })
        .catch((err) => {
          setMergeDialog((prev) =>
            prev.isOpen && prev.worktreePath === detail.worktreePath
              ? {
                  ...prev,
                  loading: false,
                  error: err instanceof Error ? err.message : 'Failed to preview merge'
                }
              : prev
          )
        })
    }
    const handleOpenArchiveDialog = (event: Event): void => {
      const detail = (event as CustomEvent<{ worktree?: Worktree; projectId?: string }>).detail
      const worktree = detail?.worktree
      const targetProjectId = detail?.projectId ?? useProjectStore.getState().activeProjectId
      const project = useProjectStore.getState().projects.find((p) => p.id === targetProjectId)
      if (!worktree || !project?.path) return
      void (async () => {
        const dirty = await worktreeApi.checkDirty(worktree.path)
        const hasChanges = Boolean(dirty.success && dirty.data?.hasChanges)
        const displayName = worktree.branch || worktree.name
        const confirmed = await requestConfirm({
          title: t('worktreeHover.archiveTitle', { name: displayName }),
          message: hasChanges
            ? t('worktreeHover.archiveDirtyMessage', { path: worktree.path })
            : t('worktreeHover.archiveCleanMessage', { path: worktree.path }),
          confirmLabel: t('worktreeHover.archiveConfirm'),
          cancelLabel: t('worktreeHover.archiveCancel'),
          variant: 'danger'
        })
        if (!confirmed) return
        const res = await worktreeApi.archive(project.path!, worktree.path)
        if (!res.success) {
          toast.error(res.error ?? t('worktreeHover.archiveFailed'))
          return
        }
        toast.success(t('worktreeHover.archivedToast', { name: displayName }))
        await reconcileProjectWorktreesNow(project.id)
      })()
    }
    const handleOpenWorktreeTerminalEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string; worktreeId?: string | null }>)
        .detail
      const targetProjectId = detail?.projectId ?? useProjectStore.getState().activeProjectId
      if (!targetProjectId) return
      ensureWorkspaceVisible()
      const activeWt =
        detail?.worktreeId !== undefined
          ? detail.worktreeId
          : (getActiveWorktreeForProject(targetProjectId)?.id ?? null)
      handleOpenWorktreeTerminal(targetProjectId, activeWt)
    }

    window.addEventListener(OPEN_GIT_CHANGES_EVENT, handleOpenGitChanges)
    window.addEventListener(WORKTREE_EVENTS.OPEN_CREATE_MODAL, handleOpenCreateModal)
    window.addEventListener(WORKTREE_EVENTS.OPEN_MERGE_DIALOG, handleOpenMergeDialog)
    window.addEventListener(WORKTREE_EVENTS.OPEN_ARCHIVE_DIALOG, handleOpenArchiveDialog)
    window.addEventListener(WORKTREE_EVENTS.OPEN_TERMINAL, handleOpenWorktreeTerminalEvent)
    return () => {
      window.removeEventListener(OPEN_GIT_CHANGES_EVENT, handleOpenGitChanges)
      window.removeEventListener(WORKTREE_EVENTS.OPEN_CREATE_MODAL, handleOpenCreateModal)
      window.removeEventListener(WORKTREE_EVENTS.OPEN_MERGE_DIALOG, handleOpenMergeDialog)
      window.removeEventListener(WORKTREE_EVENTS.OPEN_ARCHIVE_DIALOG, handleOpenArchiveDialog)
      window.removeEventListener(WORKTREE_EVENTS.OPEN_TERMINAL, handleOpenWorktreeTerminalEvent)
    }
  }, [ensureWorkspaceVisible, handleAddGitTab, handleOpenWorktreeTerminal, t])

  const handleExecuteWorktreeMerge = useCallback(() => {
    if (!mergeDialog.worktreePath || !mergeDialog.targetBranch) return
    const { worktreePath, targetBranch, sourceBranch } = mergeDialog
    void worktreeApi.mergeExecute(worktreePath, targetBranch).then((result) => {
      if (!result.success) {
        toast.error(result.error ?? 'Failed to merge worktree')
        return
      }
      toast.success(`Merged ${sourceBranch || 'worktree'} into ${targetBranch}`)
      setMergeDialog((prev) => ({ ...prev, isOpen: false }))
    })
  }, [mergeDialog])

  const handleSelectMemoryHit = useCallback(
    (hit: GlobalMemorySearchHit) => {
      const matchedProject = useProjectStore
        .getState()
        .projects.find(
          (project) =>
            project.path &&
            hit.projectRoot &&
            (hit.projectRoot === project.path || hit.projectRoot.startsWith(`${project.path}/`))
        )
      if (matchedProject) {
        activateProject(matchedProject.id)
      }
      if (!useCliSessionPanelStore.getState().isVisible) {
        useCliSessionPanelStore.getState().setVisible(true)
        void updatePanelVisibility('cliSessionPanelVisible', true).catch(() => {})
      }
    },
    [activateProject, updatePanelVisibility]
  )

  // Capture-phase save so WebView/editors cannot block Ctrl+S before it reaches us.
  useEffect(() => {
    const handleSaveShortcut = (e: KeyboardEvent): void => {
      if (!isSaveFileShortcut(e)) return
      e.preventDefault()
      e.stopPropagation()
      const path =
        isWorkspaceRoute && activeTab?.type === 'editor'
          ? activeTab.filePath
          : useEditorStore.getState().activeFilePath
      if (path) {
        void requestSaveEditorFile(path)
      }
    }

    window.addEventListener('keydown', handleSaveShortcut, { capture: true })
    return () => window.removeEventListener('keydown', handleSaveShortcut, { capture: true })
  }, [activeTab, isWorkspaceRoute])

  // biome-ignore lint/correctness/useExhaustiveDependencies: handler reads latest values via closure; deps intentionally narrow
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isSaveFileShortcut(e)) return

      // Safety net: skip workspace handling when an earlier handler has already
      // processed this event by calling preventDefault() — e.g. xterm clipboard
      // ops or ConnectedTerminal's customKeyEventHandler for terminal-owned keys.
      if (e.defaultPrevented) return

      const { isInEditor, isInTerminal, isInInput } = getShortcutTargetContext(e.target)
      const shortcutState = useKeyboardShortcutsStore.getState()
      const terminalShortcutPolicy = shortcutState.terminalShortcutPolicy
      const canRunContextualShortcut = (id: string): boolean => {
        const entry = shortcutState.shortcuts[id]
        if (!canShortcutRunInContext(entry, { inTextField: isInInput || isInEditor })) {
          return false
        }
        if (isInTerminal && !shouldAppHandleTerminalShortcut(id, terminalShortcutPolicy)) {
          return false
        }
        return true
      }
      const notifyTerminalCaptureIfNeeded = (id: string): void => {
        if (!isInTerminal || terminalShortcutPolicy !== 'app-first') return
        const entry = shortcutState.shortcuts[id]
        if (!entry) return
        maybeShowTerminalShortcutCaptureToast({
          actionId: id,
          shortcutLabel: entry.label,
          formattedKey: formatKeyForDisplay(entry.customKey ?? entry.defaultKey),
          onOpenShortcutSettings: () =>
            navigate('/preferences?section=shortcuts#terminal-shortcut-policy')
        })
      }

      // Jump to next unread attention item (Mod+Shift+U)
      if (
        matchesShortcut(e, getActiveKey('jumpToNextAttention')) &&
        canRunContextualShortcut('jumpToNextAttention')
      ) {
        e.preventDefault()
        e.stopPropagation()
        jumpToNextAttention()
        return
      }

      // Toggle Terminal / Chat View (Mod+Shift+J)
      if (
        matchesShortcut(e, getActiveKey('toggleTerminalChatView')) &&
        canRunContextualShortcut('toggleTerminalChatView')
      ) {
        e.preventDefault()
        e.stopPropagation()
        window.dispatchEvent(
          new CustomEvent('se:toggle-terminal-chat-view', {
            detail: { terminalId: activeTerminalId || undefined }
          })
        )
        return
      }

      // Toggle Floating Quick Terminal Drawer (Mod+Alt+A)
      if (
        matchesShortcut(e, getActiveKey('toggleFloatingTerminal')) &&
        canRunContextualShortcut('toggleFloatingTerminal')
      ) {
        e.preventDefault()
        e.stopPropagation()
        window.dispatchEvent(new CustomEvent('se:toggle-floating-terminal'))
        return
      }

      // Open Worktree Ports Panel (Mod+Shift+I)
      if (
        matchesShortcut(e, getActiveKey('openPortsPanel')) &&
        canRunContextualShortcut('openPortsPanel')
      ) {
        e.preventDefault()
        e.stopPropagation()
        notifyTerminalCaptureIfNeeded('openPortsPanel')
        setIsPortsPanelOpen((open) => !open)
        return
      }

      // Open Agent Status Drawer (Mod+Shift+A)
      if (
        matchesShortcut(e, getActiveKey('openAgentStatusDrawer')) &&
        canRunContextualShortcut('openAgentStatusDrawer')
      ) {
        e.preventDefault()
        e.stopPropagation()
        setIsAgentStatusDrawerOpen((open) => !open)
        return
      }

      // Equalize pane sizes (Mod+Shift+0) — workspace only
      if (
        isWorkspaceRoute &&
        matchesShortcut(e, getActiveKey('equalizePaneSizes')) &&
        canRunContextualShortcut('equalizePaneSizes')
      ) {
        e.preventDefault()
        e.stopPropagation()
        window.dispatchEvent(new CustomEvent(EQUALIZE_PANE_SIZES_EVENT))
        return
      }

      // Keyboard pane resize (Mod+Shift+Alt+Arrows) — workspace only
      if (isWorkspaceRoute) {
        const resizeShortcuts: ReadonlyArray<readonly [string, PaneResizeDirection]> = [
          ['resizePaneLeft', 'left'],
          ['resizePaneRight', 'right'],
          ['resizePaneUp', 'up'],
          ['resizePaneDown', 'down']
        ]
        for (const [id, direction] of resizeShortcuts) {
          if (matchesShortcut(e, getActiveKey(id)) && canRunContextualShortcut(id)) {
            e.preventDefault()
            e.stopPropagation()
            window.dispatchEvent(
              new CustomEvent<{ direction: PaneResizeDirection }>(RESIZE_PANE_EVENT, {
                detail: { direction }
              })
            )
            return
          }
        }
      }

      // Close Tab (Ctrl+W / ⌘+W)
      // On macOS: ⌘+W closes tab, Ctrl+W is forwarded to shell (backward-kill-word)
      // On Windows/Linux: Ctrl+W closes tab
      // Always preventDefault to suppress OS/webview close behavior; only
      // close the tab when the Agent Launcher is not open.
      if (matchesShortcut(e, getActiveKey('closeTab'))) {
        e.preventDefault()
        if (isQuickTerminalPath(locationPathRef.current)) {
          closeQuickTab()
          return
        }
        if (!isAgentLauncherOpen) {
          closeActiveTab()
        }
        return
      }

      // Toggle File Explorer (Ctrl+B / ⌘+B) — skip when in editor/input/terminal
      if (matchesShortcut(e, getActiveKey('toggleFileExplorer'))) {
        if (!isInEditor && !isInInput && !isInTerminal) {
          e.preventDefault()
          void updatePanelVisibility('fileExplorerVisible', !isExplorerVisible).catch((error) => {
            toast.error(
              error instanceof Error
                ? error.message
                : runtimeT(
                    'workspace',
                    'errors.updateFileExplorerVisibility',
                    'Failed to update file explorer visibility'
                  )
            )
          })
        }
        return
      }

      if (matchesShortcut(e, getActiveKey('toggleCliSessionPanel'))) {
        if (!isInEditor && !isInInput && !isInTerminal) {
          e.preventDefault()
          void updatePanelVisibility('cliSessionPanelVisible', !isCliSessionPanelVisible).catch(
            (error) => {
              toast.error(
                error instanceof Error
                  ? error.message
                  : runtimeT(
                      'shell',
                      'titleBar.failedCliSessions',
                      'Failed to update CLI sessions visibility'
                    )
              )
            }
          )
        }
        return
      }

      if (matchesShortcut(e, getActiveKey('sidebarToggle'))) {
        if (!isInEditor && !isInInput) {
          e.preventDefault()
          e.stopPropagation()
          void updatePanelVisibility('sidebarVisible', !isSidebarVisible).catch((error) => {
            toast.error(
              error instanceof Error
                ? error.message
                : runtimeT(
                    'workspace',
                    'errors.updateSidebarVisibility',
                    'Failed to update sidebar visibility'
                  )
            )
          })
        }
        return
      }

      // ── Global shortcuts — work from any focus context ────────────────
      // These must be checked before the isInInput/isInEditor guard.
      // They open overlays or perform workspace actions that should be
      // reachable while typing in the editor, browser, or terminal.

      // Command palette (Ctrl+K / Ctrl+Shift+P)
      if (
        matchesShortcut(e, getActiveKey('commandPalette')) ||
        matchesShortcut(e, getActiveKey('commandPaletteAlt'))
      ) {
        e.preventDefault()
        e.stopPropagation()
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur()
        }
        setIsCommandPaletteOpen(true)
        return
      }

      // Command history (Ctrl+R)
      if (matchesShortcut(e, getActiveKey('commandHistory'))) {
        e.preventDefault()
        e.stopPropagation()
        if (activeProjectId) {
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur()
          }
          setIsCommandHistoryOpen(true)
        }
        return
      }

      // Color theme picker (Ctrl+Alt+T)
      if (matchesShortcut(e, getActiveKey('colorThemePicker'))) {
        e.preventDefault()
        e.stopPropagation()
        handleOpenThemePicker()
        return
      }

      // New project (Ctrl+N)
      if (matchesShortcut(e, getActiveKey('newProject'))) {
        e.preventDefault()
        e.stopPropagation()
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur()
        }
        setIsNewProjectModalOpen(true)
        return
      }

      // Ctrl+T / ⌘T creates a real default-shell terminal in the active pane —
      // the same path as the tab bar's "+" button. Agent Launcher keeps its own
      // dedicated shortcut (agentLauncher / ⌘⇧T) below.
      if (matchesShortcut(e, getActiveKey('newTerminal'))) {
        // A route with no project has no workspace to create a terminal in.
        if (!isWorkspaceRoute && !activeProjectId) return
        e.preventDefault()
        e.stopPropagation()
        // The launcher overlay would cover the new terminal; close it first.
        useWorkspaceStore.getState().hideAgentLauncher()
        // From preferences/settings/another activity view, land on the workspace
        // so the spawned tab is visible. The pane tree lives in the store, so
        // handleAddTerminal can spawn before React re-renders the route.
        if (!isWorkspaceRoute) navigate('/')
        handleAddTerminal(undefined)
        return
      }

      // Ctrl+Shift+T / ⌘⇧T toggles the agent launcher overlay in the active pane.
      // The launcher is an overlay — existing tabs are preserved underneath.
      if (matchesShortcut(e, getActiveKey('agentLauncher'))) {
        if (!isWorkspaceRoute) return
        e.preventDefault()
        e.stopPropagation()
        const paneId = useWorkspaceStore.getState().activePaneId
        if (paneId) {
          const current = useWorkspaceStore.getState().agentLauncherPaneId
          // Toggle: if already showing on this pane, hide it; otherwise show it.
          if (current === paneId) {
            useWorkspaceStore.getState().hideAgentLauncher()
          } else {
            useWorkspaceStore.getState().showAgentLauncher(paneId)
          }
        }
        return
      }

      // Launch the default CLI agent in the active pane (command-bar action).
      if (matchesShortcut(e, getActiveKey('launchAgent'))) {
        e.preventDefault()
        e.stopPropagation()
        void handleLaunchAgent()
        return
      }

      // Terminal list panel toggle — the same callback the title-bar list uses.
      if (matchesShortcut(e, getActiveKey('toggleTerminalList'))) {
        e.preventDefault()
        e.stopPropagation()
        handleToggleTerminalList()
        return
      }

      // Workspace snapshot modal (Command Palette "Save Snapshot" action).
      if (matchesShortcut(e, getActiveKey('saveSnapshot'))) {
        e.preventDefault()
        e.stopPropagation()
        handleOpenSnapshotModal()
        return
      }

      // Settings routes.
      if (matchesShortcut(e, getActiveKey('openProjectSettings'))) {
        e.preventDefault()
        e.stopPropagation()
        handleOpenProjectSettings()
        return
      }
      if (matchesShortcut(e, getActiveKey('openAppPreferences'))) {
        e.preventDefault()
        e.stopPropagation()
        handleOpenAppPreferences()
        return
      }
      if (matchesShortcut(e, getActiveKey('openShortcutMenu'))) {
        e.preventDefault()
        e.stopPropagation()
        setIsShortcutMenuOpen((open) => !open)
        return
      }

      // Terminal recovery — in-place recovery works in the desktop app and in
      // the browser build alike, so neither shortcut is Tauri-gated.
      if (matchesShortcut(e, getActiveKey('recoverTerminals'))) {
        e.preventDefault()
        e.stopPropagation()
        void recoverTerminals()
        return
      }
      if (matchesShortcut(e, getActiveKey('reloadAndRecover'))) {
        e.preventDefault()
        e.stopPropagation()
        reloadAndRecover()
        return
      }

      // Activity-rail navigation. Unbound by default so a user can opt in
      // without a default key stealing anything from the shell.
      const navigationRoutes: Array<[string, string]> = [
        ['openWorkspace', '/'],
        ['openConversations', '/conversations'],
        ['openTerminalBoard', '/terminals'],
        ['openQuickTerminals', '/quick-terminals'],
        ['openPlugins', '/plugins'],
        ['openSnapshots', '/snapshots'],
        ['openScheduledTasks', '/scheduled-tasks'],
        ['openSkills', '/skills'],
        ['openMcp', '/mcp'],
        ['openAiChannels', '/ai-channels']
      ]
      for (const [id, path] of navigationRoutes) {
        if (!matchesShortcut(e, getActiveKey(id))) continue
        e.preventDefault()
        e.stopPropagation()
        if (path === '/') {
          ensureWorkspaceVisible()
        } else {
          navigate(path)
        }
        return
      }

      // New browser tab (Ctrl+Shift+N) - workspace only
      if (matchesShortcut(e, getActiveKey('newBrowserTab'))) {
        if (!isWorkspaceRoute) return
        e.preventDefault()
        e.stopPropagation()
        handleNewBrowserTab()
        return
      }

      // Tab cycling (Ctrl+PageDown / Ctrl+PageUp)
      if (matchesShortcut(e, getActiveKey('nextTerminal'))) {
        e.preventDefault()
        e.stopPropagation()
        cycleTab('next')
        return
      }
      if (matchesShortcut(e, getActiveKey('prevTerminal'))) {
        e.preventDefault()
        e.stopPropagation()
        cycleTab('prev')
        return
      }

      // Unbounded counterpart to the bounded switcher row above the panes.
      if (matchesShortcut(e, getActiveKey('terminalSwitcher'))) {
        e.preventDefault()
        e.stopPropagation()
        setIsTerminalSwitcherOpen((open) => !open)
        return
      }

      // Jump straight back to the terminal you came from. Unlike the tab
      // cycling above this is not positional — it follows the MRU stack, so it
      // reaches a terminal in another pane or another project too.
      if (matchesShortcut(e, getActiveKey('lastTerminal'))) {
        e.preventDefault()
        e.stopPropagation()
        const store = useTerminalStore.getState()
        const previousId = store.getPreviousTerminalId()
        if (previousId) {
          const previous = store.terminals.find((terminal) => terminal.id === previousId)
          openBoardTerminal({
            projectId: previous?.projectId ?? null,
            terminalId: previousId,
            navigate
          })
          store.selectTerminal(previousId)
        }
        return
      }

      // Pane actions (iTerm2 / Ghostty style): split, move focus, maximize.
      if (isWorkspaceRoute && handlePaneShortcut(e, getActiveKey, handleSplitTerminal)) {
        e.preventDefault()
        e.stopPropagation()
        return
      }

      // Zoom in/out/reset — whole-UI zoom (VS Code style)
      if (matchesShortcut(e, getActiveKey('zoomIn'))) {
        e.preventDefault()
        e.stopPropagation()
        applyZoomAction('zoomIn')
        return
      }
      if (matchesShortcut(e, getActiveKey('zoomOut'))) {
        e.preventDefault()
        e.stopPropagation()
        applyZoomAction('zoomOut')
        return
      }
      if (matchesShortcut(e, getActiveKey('zoomReset'))) {
        e.preventDefault()
        e.stopPropagation()
        applyZoomAction('zoomReset')
        return
      }

      // Cmd/Ctrl + 1-9 for project switching
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        e.preventDefault()
        const index = parseInt(e.key, 10) - 1
        if (projects[index]) activateProject(projects[index].id)
        return
      }

      // ── Below this: only runs when NOT in input/editor ────────────────
      // Terminal search (Ctrl+F) - handled at pane level
      if (matchesShortcut(e, getActiveKey('terminalSearch'))) {
        if (isWorkspaceRoute) {
          e.preventDefault()
          e.stopPropagation()
        }
        return
      }
      handlePluginShortcut(e)
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    projects,
    activateProject,
    addTerminal,
    activeProjectId,
    activeProject,
    activeTerminalId,
    getActiveKey,
    ensureWorkspaceVisible,
    applyZoomAction,
    appDefaultShell,
    maxTerminals,
    isWorkspaceRoute,
    cycleTab,
    activeTab,
    handleCreateTerminalInPane,
    handleSplitTerminal,
    handleNewBrowserTab,
    updatePanelVisibility,
    isExplorerVisible,
    isCliSessionPanelVisible,
    isSidebarVisible,
    handleOpenThemePicker,
    closeActiveTab,
    isAgentLauncherOpen,
    handleAddTerminal,
    handleLaunchAgent,
    handleToggleTerminalList,
    handleOpenSnapshotModal,
    handleOpenProjectSettings,
    handleOpenAppPreferences,
    navigate
  ])

  useEffect(() => {
    // Hide the active browser webview while a modal/overlay is open, since native
    // child webviews paint above the DOM and would otherwise obscure it. Covers
    // the New Project modal and the agent launcher overlay.
    const modalOpen = isNewProjectModalOpen || isAgentLauncherOpen
    if (modalOpen) {
      if (activeTab?.type === 'browser') {
        hiddenBrowserTabForModalRef.current = activeTab.browserTabId
        browserTabHide(activeTab.browserTabId).catch(console.error)
      }
      return
    }

    const hiddenBrowserTabId = hiddenBrowserTabForModalRef.current
    if (hiddenBrowserTabId) {
      browserTabShow(hiddenBrowserTabId).catch(console.error)
      hiddenBrowserTabForModalRef.current = null
    }
  }, [isNewProjectModalOpen, isAgentLauncherOpen, activeTab])

  // Listen for optional backend shortcut callbacks. In current Tauri fallback mode this is effectively a future-compat shim.
  useEffect(() => {
    return keyboardApi.onShortcut((shortcut) => {
      switch (shortcut) {
        case 'nextTerminal':
          cycleTab('next')
          break
        case 'prevTerminal':
          cycleTab('prev')
          break
        case 'zoomIn':
          applyZoomAction('zoomIn')
          break
        case 'zoomOut':
          applyZoomAction('zoomOut')
          break
        case 'zoomReset':
          applyZoomAction('zoomReset')
          break
        case 'sidebarToggle':
          void updatePanelVisibility('sidebarVisible', !isSidebarVisible).catch((error) => {
            toast.error(
              error instanceof Error
                ? error.message
                : runtimeT(
                    'workspace',
                    'errors.updateSidebarVisibility',
                    'Failed to update sidebar visibility'
                  )
            )
          })
          break
        case 'colorThemePicker':
          handleOpenThemePicker()
          break
      }
    })
  }, [cycleTab, applyZoomAction, handleOpenThemePicker, updatePanelVisibility, isSidebarVisible])

  const requestTerminateTerminal = useCallback((terminalId: string, tabId?: string) => {
    setCloseConfirmTerminal(null)
    setTerminateConfirmTerminal({ terminalId, tabId })
  }, [])

  const markProjectTerminalDismissedIfEmpty = useCallback(() => {
    const projectId = useProjectStore.getState().activeProjectId
    if (!projectId) return
    const stillHasVisibleProjectTab = getAllLeafPanes(useWorkspaceStore.getState().root).some(
      (leaf) =>
        leaf.tabs.some((tab) => {
          if (tab.type !== 'terminal') return false
          const record = useTerminalStore
            .getState()
            .terminals.find((terminal) => terminal.id === tab.terminalId)
          return record?.projectId === projectId && isOpenTerminalView(record)
        })
    )
    if (!stillHasVisibleProjectTab) {
      projectTerminalDismissedRef.current = true
    }
  }, [])

  const terminateTerminalByRecordId = useCallback(
    async (terminalId: string): Promise<boolean> => {
      if (closingTerminalIdsRef.current.includes(terminalId)) return false
      setClosingTerminalIds((current) => [...current, terminalId])
      try {
        const record = useTerminalStore
          .getState()
          .terminals.find((candidate) => candidate.id === terminalId)
        if (!record) {
          // Orphan tab whose record is already gone: drop the tab cleanly.
          useWorkspaceStore.getState().closeTerminalView(terminalId)
          markProjectTerminalDismissedIfEmpty()
          return true
        }
        const didTerminate = await terminateTerminalResource(terminalId)
        if (!didTerminate) {
          toast.error(
            runtimeT(
              'terminal',
              'lifecycle.terminateFailed',
              'Failed to terminate terminal process.'
            )
          )
          return false
        }
        useWorkspaceStore.getState().closeTerminalView(terminalId)
        markProjectTerminalDismissedIfEmpty()
        return true
      } finally {
        setClosingTerminalIds((current) => current.filter((id) => id !== terminalId))
      }
    },
    [markProjectTerminalDismissedIfEmpty, terminateTerminalResource]
  )

  const closeTerminalViewByRecordId = useCallback(
    async (terminalRecordId: string): Promise<boolean> => {
      if (closingTerminalIdsRef.current.includes(terminalRecordId)) return false
      setClosingTerminalIds((current) => [...current, terminalRecordId])
      try {
        const didClose = await closeTerminalView(terminalRecordId)
        if (!didClose) {
          toast.error(
            runtimeT(
              'terminal',
              'lifecycle.closeViewFailed',
              'Failed to close terminal view. The process is still running.'
            )
          )
          return false
        }
        useWorkspaceStore.getState().closeTerminalView(terminalRecordId)
        markProjectTerminalDismissedIfEmpty()
        return true
      } finally {
        setClosingTerminalIds((current) => current.filter((id) => id !== terminalRecordId))
      }
    },
    [closeTerminalView, markProjectTerminalDismissedIfEmpty]
  )

  const handleCloseTerminal = useCallback(
    (id: string, tabId: string) => {
      if (closingTerminalIdsRef.current.includes(id)) return
      const terminal = useTerminalStore
        .getState()
        .terminals.find((candidate) => candidate.id === id)
      // An orphan tab or an already-disconnected/crashed/exited terminal has no
      // live process to guard or keep running in the background: always retire
      // it in one click without stranding it behind a confirmation dialog.
      if (
        !terminal ||
        terminal.healthStatus === 'disconnected' ||
        terminal.healthStatus === 'crashed' ||
        terminal.healthStatus === 'exited'
      ) {
        void terminateTerminalByRecordId(id)
        return
      }
      // Project shells are not conversation resources. Closing the tab must
      // stop the PTY; otherwise the process keeps consuming memory with no tab.
      //
      // A terminal-backed Conversation's own terminal goes the same way. Only
      // an agent's terminal survives its tab, because the agent still owns it;
      // for a Conversation whose entire content is this shell, keeping the
      // process after the user closed it leaves something running that no
      // surface lists and no button can reach.
      switch (terminalCloseIntent(terminal, confirmTerminalClose, confirmTerminalTerminate)) {
        case 'terminate-confirm':
          requestTerminateTerminal(id, tabId)
          return
        case 'terminate':
          void terminateTerminalByRecordId(id)
          return
        case 'close-view':
          void closeTerminalViewByRecordId(id)
          return
        case 'close-view-confirm':
          setCloseConfirmRememberChoice(false)
          setCloseConfirmTerminal({ terminalId: id, tabId })
          return
      }
    },
    [
      closeTerminalViewByRecordId,
      confirmTerminalClose,
      confirmTerminalTerminate,
      requestTerminateTerminal,
      terminateTerminalByRecordId
    ]
  )

  const handleConfirmCloseTerminal = useCallback(async () => {
    if (!closeConfirmTerminal) return
    setCloseConfirmLoading(true)
    try {
      if (closeConfirmRememberChoice) {
        await updateAppSetting('confirmTerminalClose', false)
      }
      const didClose = await closeTerminalViewByRecordId(closeConfirmTerminal.terminalId)
      if (didClose) {
        setCloseConfirmTerminal(null)
        setCloseConfirmRememberChoice(false)
      }
    } finally {
      setCloseConfirmLoading(false)
    }
  }, [
    closeConfirmRememberChoice,
    closeConfirmTerminal,
    closeTerminalViewByRecordId,
    updateAppSetting
  ])

  const handleConfirmTerminateTerminal = useCallback(async () => {
    if (!terminateConfirmTerminal) return
    setTerminateConfirmLoading(true)
    try {
      const didTerminate = await terminateTerminalByRecordId(terminateConfirmTerminal.terminalId)
      if (didTerminate) {
        setTerminateConfirmTerminal(null)
      }
    } finally {
      setTerminateConfirmLoading(false)
    }
  }, [terminateConfirmTerminal, terminateTerminalByRecordId])

  const handleCancelCloseTerminal = useCallback(() => {
    if (closeConfirmLoading) return
    setCloseConfirmRememberChoice(false)
    setCloseConfirmTerminal(null)
  }, [closeConfirmLoading])

  // Keep ref in sync so the keydown effect can call it without declaration-order issues
  handleCloseTerminalRef.current = handleCloseTerminal

  // Dirty file close handlers
  const handleCloseEditorTab = useCallback((filePath: string) => {
    const fileState = useEditorStore.getState().openFiles.get(filePath)
    if (fileState?.operationStatus === 'saving' || fileState?.operationStatus === 'reloading') {
      return
    }
    if (fileState?.isDirty) {
      setDirtyCloseFilePath(filePath)
    } else {
      useEditorStore.getState().closeFileIfIdle(filePath)
      useWorkspaceStore.getState().removeTab(editorTabId(filePath))
    }
  }, [])

  const handleSaveThenClose = useCallback(async () => {
    if (dirtyCloseFilePath) {
      const saved = await useEditorStore.getState().saveFile(dirtyCloseFilePath)
      if (!saved) {
        toast.error(t('failedSaveFile'))
        setDirtyCloseFilePath(null)
        return
      }
      useEditorStore.getState().closeFileIfIdle(dirtyCloseFilePath)
      useWorkspaceStore.getState().removeTab(editorTabId(dirtyCloseFilePath))
      setDirtyCloseFilePath(null)
    }
  }, [dirtyCloseFilePath, t])

  const handleDiscardAndClose = useCallback(() => {
    if (dirtyCloseFilePath) {
      useEditorStore.getState().closeFileIfIdle(dirtyCloseFilePath)
      useWorkspaceStore.getState().removeTab(editorTabId(dirtyCloseFilePath))
      setDirtyCloseFilePath(null)
    }
  }, [dirtyCloseFilePath])

  const handleCancelDirtyClose = useCallback(() => {
    setDirtyCloseFilePath(null)
  }, [])

  // App close dialog handlers
  const handleSaveAllAndClose = useCallback(async () => {
    await useEditorStore.getState().saveAllDirty()
    const remaining = useEditorStore.getState().getDirtyFileCount()
    if (remaining > 0) {
      toast.error(t('someFilesFailedSave'))
      return
    }
    await closeAppWithPersistenceFlush()
  }, [closeAppWithPersistenceFlush, t])

  const handleDiscardAllAndClose = useCallback(() => {
    void closeAppWithPersistenceFlush()
  }, [closeAppWithPersistenceFlush])

  const handleCancelAppClose = useCallback(() => {
    endCoreSessionsOnCloseRef.current = false
    windowApi.respondToClose('cancel')
    setIsAppCloseDialogOpen(false)
  }, [])

  // Command history handlers
  const handleInsertCommand = useCallback((command: string) => {
    const state = useTerminalStore.getState()
    const current = state.terminals.find((t) => t.id === state.activeTerminalId)
    if (current?.ptyId) {
      terminalApi.write(current.ptyId, command)
    }
  }, [])

  const handleClearCommandHistory = useCallback(async () => {
    if (!activeProjectId) return
    // Persist empty array first, then clear in-memory on success
    const result = await persistenceApi.write(`projects/${activeProjectId}/command-history`, [])
    if (!result.success) {
      toast.error(
        runtimeT('shell', 'commandHistory.clearFailed', 'Failed to clear history: {{error}}', {
          error: result.error
        })
      )
      throw new Error(result.error)
    }
    // Only clear in-memory state after successful persistence
    const { clearHistory } = useCommandHistoryStore.getState()
    clearHistory(activeProjectId)
  }, [activeProjectId])

  const terminalToClose = useTerminalStore
    .getState()
    .terminals.find(
      (terminal) =>
        terminal.id === (terminateConfirmTerminal?.terminalId ?? closeConfirmTerminal?.terminalId)
    )

  // Show loading state while projects are being loaded
  if (!isLoaded) {
    if (isMobileWebShell) {
      return (
        <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
          <div className="flex flex-1 items-center justify-center">
            <div className="text-sm text-muted-foreground">{t('loading')}</div>
          </div>
        </div>
      )
    }
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
        <ResizeEdges />
        <div className="flex-1 flex flex-col overflow-hidden min-h-0 h-full">
          <MacOsTitlebarStrip />
          <div className="flex-1 flex overflow-hidden min-h-0">
            <ActivityRail
              isShortcutsOpen={isShortcutMenuOpen}
              onShortcutsOpenChange={setIsShortcutMenuOpen}
              canOpenGitChanges={false}
            />
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <TitleBar />
              <div className="flex-1 flex items-center justify-center">
                <div className="text-muted-foreground text-sm">{t('loading')}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const workspaceMain = (
    <PluginWebViewKeepAliveProvider>
      <PluginWebViewKeepAliveLayer />
      {activeSSHProfile ? (
        <Suspense fallback={<ShellSkeleton />}>
          <SSHWorkspace profile={sshProfileWithPassword!} conn={sshConn} />
        </Suspense>
      ) : (
        <>
          {isWorkspaceRoute ? (
            <>
              <Outlet />
              <TerminalSwitcherBar
                isListOpen={isTerminalListVisible}
                onToggleList={handleToggleTerminalList}
                layoutSwitch={
                  activeProjectId && !isRestoringActiveProjectWorkspace && !fullscreenPane ? (
                    <TerminalLayoutSwitch />
                  ) : null
                }
              />
              <HiddenTerminalsBar
                projectId={activeProjectId}
                conversationId={activeConversationId}
                onStop={requestTerminateTerminal}
              />
              <div className="flex h-full min-h-0 flex-1 overflow-hidden">
                {/* min-w-0 so the pane group yields width to the list instead of
                    overflowing it off-screen. */}
                <div className="min-w-0 flex-1">
                  {isRestoringActiveProjectWorkspace ? (
                    // The pane tree is still the OUTGOING project's until the
                    // restore reaches `loadProjectWorkspace` at its very end —
                    // it deliberately defers the swap to avoid a flash of empty
                    // pane. That window spans a serial `openFile` loop, so the
                    // previous project's tabs stay on screen long enough to look
                    // real and clickable. A skeleton is honest about both: the
                    // stale tabs are gone and the pane reads as loading rather
                    // than as "you have no tabs".
                    <ShellSkeleton />
                  ) : (
                    <SpatialWorkspace
                      scope={activeProjectId || null}
                      root={paneRoot}
                      onAdd={handleAddTerminal}
                      onCloseTerminal={handleCloseTerminal}
                      restoring={isRestoringActiveProjectWorkspace}
                      {...spatialWorkspace}
                    >
                      <PaneRenderer
                        node={fullscreenPane ?? paneRoot}
                        onAddTerminal={handleAddTerminal}
                        onSplitTerminal={handleSplitTerminal}
                        onAddBrowserTab={handleNewBrowserTab}
                        onCloseTerminal={handleCloseTerminal}
                        onTerminateTerminal={requestTerminateTerminal}
                        onRenameTerminal={renameTerminal}
                        onCloseEditorTab={handleCloseEditorTab}
                        closingTerminalIds={closingTerminalIds}
                        defaultShell={activeProject?.defaultShell || appDefaultShell}
                      />
                    </SpatialWorkspace>
                  )}
                </div>
                <SpringCollapsibleWidth
                  open={isTerminalListVisible}
                  data-testid="terminal-list-panel-spring"
                >
                  <TerminalListPanel />
                </SpringCollapsibleWidth>
              </div>
            </>
          ) : (
            <NonWorkspaceOutlet isQuickTerminalRoute={isQuickTerminalRoute} />
          )}
          {!isMobileWebShell && <StatusBar project={activeProject} />}
        </>
      )}
    </PluginWebViewKeepAliveProvider>
  )

  const appModals = (
    <>
      <NewProjectModal
        isOpen={isNewProjectModalOpen}
        onClose={() => setIsNewProjectModalOpen(false)}
        onImportFromEditor={() => {
          setIsNewProjectModalOpen(false)
          setImportEditorGroupId(null)
          setIsImportEditorOpen(true)
        }}
        onCreateProject={addProject}
      />
      <ImportEditorWorkspacesDialog
        isOpen={isImportEditorOpen}
        targetGroupId={importEditorGroupId}
        onClose={() => {
          setIsImportEditorOpen(false)
          setImportEditorGroupId(null)
        }}
      />

      <Dialog
        open={pendingTerminalRoot !== null}
        onOpenChange={(open) => {
          if (!open) setPendingTerminalRoot(null)
        }}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {runtimeT('workspace', 'multiRoot.terminalTitle', 'Choose terminal project')}
            </DialogTitle>
            <DialogDescription>
              {runtimeT(
                'workspace',
                'multiRoot.terminalDescription',
                'Choose a project to create the terminal immediately.'
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[min(420px,60vh)] space-y-2 overflow-y-auto pr-1">
            {activeGroupProjects.map((project) => {
              const color = getColorClasses(project.color)
              return (
                <button
                  key={project.id}
                  type="button"
                  className="group flex w-full items-center gap-3 rounded-lg border border-border/70 bg-secondary/20 px-3 py-3 text-left transition-colors hover:border-primary/45 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={`${project.name}: ${project.path}`}
                  onClick={() => {
                    const pending = pendingTerminalRoot
                    if (!pending) return
                    if (activeGroupId) {
                      updateGroup(activeGroupId, { preferredProjectId: project.id })
                    }
                    setPendingTerminalRoot(null)
                    void handleCreateTerminalInPane(
                      pending.paneId,
                      pending.shellName,
                      project.id,
                      pending.splitPosition
                    )
                  }}
                >
                  <span
                    className={cn(
                      'flex size-9 shrink-0 items-center justify-center rounded-md bg-background/70',
                      color.text
                    )}
                    aria-hidden="true"
                  >
                    <FolderGit2 size={18} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-foreground">
                      {project.name}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {project.path}
                    </span>
                  </span>
                  <SquareTerminal
                    size={17}
                    className="shrink-0 text-muted-foreground transition-colors group-hover:text-primary"
                    aria-hidden="true"
                  />
                </button>
              )
            })}
          </div>
        </DialogContent>
      </Dialog>

      {isThemePickerOpen && (
        <Suspense fallback={null}>
          <ThemePicker />
        </Suspense>
      )}

      {isTerminalSwitcherOpen && (
        <Suspense fallback={null}>
          <TerminalQuickSwitcher
            isOpen={isTerminalSwitcherOpen}
            onClose={() => setIsTerminalSwitcherOpen(false)}
          />
        </Suspense>
      )}

      {isCommandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            isOpen={isCommandPaletteOpen}
            onClose={() => setIsCommandPaletteOpen(false)}
            projects={projects}
            onSwitchProject={activateProject}
            onAddTerminal={() => handleAddTerminal(undefined)}
            onShowAgentLauncher={() => {
              ensureWorkspaceVisible()
              const paneId = useWorkspaceStore.getState().activePaneId
              if (paneId) {
                useWorkspaceStore.getState().showAgentLauncher(paneId)
              }
            }}
            onLaunchAgent={handleLaunchAgent}
            onNewBrowserTab={handleNewBrowserTab}
            onSaveSnapshot={handleOpenSnapshotModal}
            onOpenProjectSettings={handleOpenProjectSettings}
            onOpenAppPreferences={handleOpenAppPreferences}
            onOpenCommandHistory={activeProjectId ? handleOpenCommandHistory : undefined}
            onOpenShortcutMenu={handleOpenShortcutMenu}
            onOpenThemePicker={handleOpenThemePicker}
            onToggleCliSessionPanel={() => {
              void updatePanelVisibility('cliSessionPanelVisible', !isCliSessionPanelVisible).catch(
                (error) => {
                  toast.error(
                    error instanceof Error
                      ? error.message
                      : runtimeT(
                          'shell',
                          'titleBar.failedCliSessions',
                          'Failed to update CLI sessions visibility'
                        )
                  )
                }
              )
            }}
            onCreateWorktree={(name, projectId) =>
              setNewWorktreeModal({ isOpen: true, projectId, initialName: name })
            }
            onSelectMemoryHit={handleSelectMemoryHit}
            onSSHConnect={handleSSHConnect}
            sshProfiles={sshProfiles.map((p) => ({
              id: p.id,
              name: p.name,
              host: p.host,
              username: p.username
            }))}
            getShortcutLabel={getShortcutLabel}
            getProjectShortcutLabel={getProjectShortcutLabel}
          />
        </Suspense>
      )}

      <CreateSnapshotModal
        isOpen={isCreateSnapshotModalOpen}
        onClose={() => setIsCreateSnapshotModalOpen(false)}
        onCreateSnapshot={handleCreateSnapshot}
      />

      {isCommandHistoryOpen && (
        <Suspense fallback={null}>
          <CommandHistoryModal
            isOpen={isCommandHistoryOpen}
            onClose={() => setIsCommandHistoryOpen(false)}
            entries={commandHistory}
            allEntries={allCommandHistory}
            onSelectCommand={handleInsertCommand}
            onClearHistory={handleClearCommandHistory}
          />
        </Suspense>
      )}

      {/* SSH Password Prompt */}
      {sshPasswordPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="bg-background border border-border rounded-lg shadow-lg w-[360px] p-4">
            <h3 className="text-sm font-semibold mb-1">{t('sshPassword.title')}</h3>
            <p className="text-xs text-muted-foreground mb-3">
              {t('sshPassword.prompt', { name: sshPasswordPrompt.profileName })}
            </p>
            <input
              type="password"
              value={sshPasswordInput}
              onChange={(e) => setSSHPasswordInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSSHPasswordSubmit()
                if (e.key === 'Escape') {
                  setSSHPasswordPrompt(null)
                  setSSHPasswordInput('')
                }
              }}
              placeholder={runtimeT('ssh', 'profile.password', 'Password')}
              autoFocus
              className="w-full px-3 py-1.5 text-sm bg-muted border border-border rounded focus:outline-none focus:ring-1 focus:ring-ring"
            />
            <div className="flex justify-end gap-2 mt-3">
              <button
                type="button"
                onClick={() => {
                  setSSHPasswordPrompt(null)
                  setSSHPasswordInput('')
                }}
                className="px-3 py-1.5 text-xs rounded border border-border hover:bg-accent"
              >
                {runtimeT('ssh', 'actions.cancel', 'Cancel')}
              </button>
              <button
                type="button"
                onClick={handleSSHPasswordSubmit}
                className="px-3 py-1.5 text-xs rounded bg-primary text-primary-foreground hover:bg-primary/90"
              >
                {runtimeT('ssh', 'connection.connect', 'Connect')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Close Terminal Confirmation */}
      <ConfirmDialog
        isOpen={closeConfirmTerminal !== null}
        title={t('closeTerminal.title')}
        message={t('closeTerminal.message', {
          name: terminalToClose?.name || t('closeTerminal.thisTerminal')
        })}
        confirmLabel={runtimeT('terminal', 'lifecycle.closeView', 'Close view')}
        cancelLabel={t('cancel')}
        secondaryAction={{
          label: runtimeT('terminal', 'lifecycle.terminateProcess', 'Terminate process'),
          onClick: () => {
            if (closeConfirmTerminal) {
              requestTerminateTerminal(closeConfirmTerminal.terminalId, closeConfirmTerminal.tabId)
            }
          }
        }}
        isLoading={closeConfirmLoading}
        onConfirm={handleConfirmCloseTerminal}
        onCancel={handleCancelCloseTerminal}
      >
        <label className="flex items-center gap-2 text-xs text-muted-foreground select-none">
          <input
            type="checkbox"
            checked={closeConfirmRememberChoice}
            onChange={(e) => setCloseConfirmRememberChoice(e.target.checked)}
            disabled={closeConfirmLoading}
            className="rounded border-border bg-background"
          />
          {t('closeTerminal.dontAsk')}
        </label>
      </ConfirmDialog>

      <ConfirmDialog
        isOpen={terminateConfirmTerminal !== null}
        title={runtimeT('terminal', 'lifecycle.terminateTitle', 'Terminate terminal process?')}
        message={runtimeT(
          'terminal',
          'lifecycle.terminateDescription',
          'This stops the live process and removes only its terminal resource. Conversation chat and history are preserved.'
        )}
        confirmLabel={runtimeT('terminal', 'lifecycle.terminateProcess', 'Terminate process')}
        cancelLabel={t('cancel')}
        variant="danger"
        isLoading={terminateConfirmLoading}
        onConfirm={handleConfirmTerminateTerminal}
        onCancel={() => {
          if (!terminateConfirmLoading) setTerminateConfirmTerminal(null)
        }}
      />

      {/* Dirty File Close Confirmation */}
      <ConfirmDialog
        isOpen={dirtyCloseFilePath !== null}
        title={t('unsaved.title')}
        message={t('unsaved.saveChangesBeforeClose', {
          name: dirtyCloseFilePath?.split(/[\\/]/).pop() ?? ''
        })}
        confirmLabel={t('unsaved.save')}
        cancelLabel={t('cancel')}
        secondaryAction={{ label: t('unsaved.discard'), onClick: handleDiscardAndClose }}
        onConfirm={handleSaveThenClose}
        onCancel={handleCancelDirtyClose}
      />

      {/* App Close Unsaved Files Confirmation */}
      <ConfirmDialog
        isOpen={isAppCloseDialogOpen}
        title={t('unsaved.title')}
        message={t('unsaved.unsavedFiles', { count: appCloseDirtyCount })}
        confirmLabel={t('unsaved.saveAll')}
        cancelLabel={t('cancel')}
        secondaryAction={{
          label: t('unsaved.dontSave'),
          onClick: handleDiscardAllAndClose
        }}
        onConfirm={handleSaveAllAndClose}
        onCancel={handleCancelAppClose}
      />

      {/* Worktree Modals (lifted single owner for sidebar, shortcuts, and CommandPalette) */}
      <NewWorktreeModal
        isOpen={newWorktreeModal.isOpen}
        onClose={() => setNewWorktreeModal({ isOpen: false, projectId: '' })}
        projectId={newWorktreeModal.projectId}
        initialName={newWorktreeModal.initialName}
      />
      <MergePreviewDialog
        isOpen={mergeDialog.isOpen}
        onClose={() => setMergeDialog((prev) => ({ ...prev, isOpen: false }))}
        preview={mergeDialog.preview}
        loading={mergeDialog.loading}
        error={mergeDialog.error}
        onExecuteMerge={handleExecuteWorktreeMerge}
        worktreePath={mergeDialog.worktreePath}
        projectName={mergeDialog.projectName}
        sourceBranch={mergeDialog.sourceBranch}
      />

      {/* Worktree Ports Drawer (P1-1), Agent Status Drawer (P1-8), Floating Quick Terminal (P0-6) */}
      {isPortsPanelOpen ? (
        <WorktreePortsPanel open={isPortsPanelOpen} onOpenChange={setIsPortsPanelOpen} />
      ) : null}
      {isAgentStatusDrawerOpen ? (
        <AgentStatusDrawer
          open={isAgentStatusDrawerOpen}
          onOpenChange={setIsAgentStatusDrawerOpen}
        />
      ) : null}
      <FloatingTerminalDrawer listenToShortcut={false} />
    </>
  )

  if (isMobileWebShell) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
        <Suspense fallback={<ShellSkeleton />}>
          <MobileChatShell
            onNewChat={handleOpenAgentChat}
            canNewChat
            onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
            onOpenGitChanges={() => setGitSheetOpen(true)}
            onOpenGitHistory={() => handleAddGitHistoryTab()}
            onNewTerminal={() => handleAddTerminal(undefined)}
            onCloseTerminal={handleCloseTerminal}
            onTerminateTerminal={(terminalId, tabId) => requestTerminateTerminal(terminalId, tabId)}
            onRenameTerminal={renameTerminal}
            onRestartTerminal={(terminalId) => {
              void restartTerminalResource(terminalId).then((restarted) => {
                if (!restarted) {
                  toast.error(
                    runtimeT(
                      'terminal',
                      'lifecycle.restartFailed',
                      'Failed to restart terminal process.'
                    )
                  )
                }
              })
            }}
          >
            <PaneDndProvider>
              <main className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
                <WorkspaceConflictBanner conversationId={activeConversationId} />
                {workspaceMain}
              </main>
            </PaneDndProvider>
          </MobileChatShell>
        </Suspense>

        {/* Mobile-only full-width Git Changes sheet. GitPanel branches on
            useMobileWebShell() internally to render a single-column stacked
            layout (file list → diff + back). Only mounted in the mobile path
            so the desktop two-column GitPanel (a workspace tab) is untouched.
            The `open` prop is gated on `activeProject?.path` in addition to
            `gitSheetOpen` so the sheet can never be open during the
            empty-content race when the active project loses its path; the
            `useEffect` below also resets `gitSheetOpen` to keep state honest. */}
        <Sheet open={gitSheetOpen && Boolean(activeProject?.path)} onOpenChange={setGitSheetOpen}>
          <SheetContent side="bottom" className="h-full p-0" aria-label={t('gitChangesSheet')}>
            {activeProject?.path ? (
              <Suspense fallback={<ShellSkeleton />}>
                <GitPanel cwd={activeProject.path} isVisible={gitSheetOpen} />
              </Suspense>
            ) : null}
          </SheetContent>
        </Sheet>

        {appModals}
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <ResizeEdges />
      <div className="flex-1 flex flex-col overflow-hidden min-h-0 h-full">
        <MacOsTitlebarStrip />
        <div className="flex-1 flex overflow-hidden min-h-0">
          <div className="flex shrink-0 select-none">
            <ActivityRail
              isShortcutsOpen={isShortcutMenuOpen}
              onShortcutsOpenChange={setIsShortcutMenuOpen}
              onOpenGitChanges={() => handleAddGitTab()}
              canOpenGitChanges={Boolean(activeProject?.path)}
              onOpenGitHistory={() => handleAddGitHistoryTab()}
              canOpenGitHistory={Boolean(activeProject?.path)}
              isThemePickerOpen={isThemePickerOpen}
              onToggleThemePicker={handleToggleThemePicker}
            />
          </div>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 select-none">
              <TitleBar />
            </div>

            <div className="flex-1 flex overflow-hidden min-h-0 h-full">
              {/* Sidebar */}
              <PanelFade
                open={isSidebarVisible}
                data-testid="sidebar-panel-fade"
                className="h-full min-h-0 overflow-hidden border-r border-sidebar-border/70 select-none"
              >
                <ResizableRail
                  side="left"
                  storageKey={`${brandCanonical().storageKeyPrefix}sidebar-width`}
                  initial={240}
                  min={180}
                  max={420}
                  resizeTitle={t('sidePanels.resizeSidebar')}
                  resizeLabel={t('sidePanels.resizeSidebarAria')}
                >
                  {isConversationRoute ? (
                    <ConversationSidebar onNewChat={handleOpenAgentChat} />
                  ) : (
                    <ProjectSidebar
                      projects={projects}
                      activeProjectId={activeProjectId}
                      onSelectProject={handleSelectProject}
                      onOpenProjectTerminal={handleOpenProjectTerminal}
                      onSelectGroup={handleSelectGroup}
                      onNewProject={() => setIsNewProjectModalOpen(true)}
                      onImportFromEditor={(groupId) => {
                        setImportEditorGroupId(groupId ?? null)
                        setIsImportEditorOpen(true)
                      }}
                      onUpdateProject={updateProject}
                      onDeleteProject={deleteProject}
                      onArchiveProject={archiveProject}
                      onRestoreProject={restoreProject}
                      onReorderProjects={reorderProjects}
                      onOpenWorktreeTerminal={
                        isTauriContext() ? handleOpenWorktreeTerminal : undefined
                      }
                      onSSHConnect={handleSSHConnect}
                      onSelectSSHProfile={handleSelectSSHProfile}
                      activeSSHProfileId={activeSSHProfileId}
                    />
                  )}
                </ResizableRail>
              </PanelFade>

              {/* Main Content and File Explorer Container */}
              <PaneDndProvider>
                <div className="flex-1 flex min-h-0 h-full gap-0 overflow-hidden min-w-0">
                  {/* Main Content Area */}
                  <main className="relative flex-1 flex flex-col min-w-0 bg-background overflow-hidden">
                    <WorkspaceConflictBanner conversationId={activeConversationId} />
                    {workspaceMain}
                    {isConversationListRoute && isAgentLauncherOpen ? (
                      <div
                        className="absolute inset-0 z-30 flex flex-col bg-background/95 backdrop-blur-sm"
                        role="dialog"
                        aria-modal="true"
                        aria-label={runtimeT('workspace', 'pane.agentLauncher', 'Agent launcher')}
                      >
                        <button
                          type="button"
                          className="absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                          aria-label={runtimeT(
                            'workspace',
                            'pane.closeAgentLauncher',
                            'Close agent launcher'
                          )}
                          onClick={() => useWorkspaceStore.getState().hideAgentLauncher()}
                        >
                          <X className="h-4 w-4" aria-hidden="true" />
                        </button>
                        <AgentLauncher
                          paneId={useWorkspaceStore.getState().activePaneId}
                          onLaunched={(conversationId) => {
                            useWorkspaceStore.getState().hideAgentLauncher()
                            navigate(`/c/${conversationId}`)
                          }}
                        />
                      </div>
                    ) : null}
                    <LastSessionNotice onRestore={handleOpenProjectTerminal} />
                  </main>

                  {/* File Explorer / CLI sessions / SSH - segmented right inspector rail */}
                  <RightInspectorRail
                    hasFiles={Boolean(isExplorerVisible && explorerRootVisible)}
                    hasCli={isCliSessionPanelVisible}
                    hasSsh={Boolean(activeSSHProfile)}
                    storageKey={`${brandCanonical().storageKeyPrefix}file-explorer-width`}
                    resizeTitle={t('sidePanels.resizeRightRail')}
                    resizeLabel={t('sidePanels.resizeRightRailAria')}
                    cliContent={
                      <Suspense fallback={<ShellSkeleton />}>
                        <CliSessionPanel />
                      </Suspense>
                    }
                    filesContent={
                      <Suspense fallback={<ShellSkeleton />}>
                        <FileExplorer
                          side="right"
                          fillContainer
                          hideHeader={
                            Number(Boolean(isExplorerVisible && explorerRootVisible)) +
                              Number(isCliSessionPanelVisible) +
                              Number(Boolean(activeSSHProfile)) >
                            1
                          }
                        />
                      </Suspense>
                    }
                    sshContent={
                      activeSSHProfile ? (
                        <div className="flex h-full min-h-0 flex-col overflow-hidden bg-sidebar">
                          <Suspense fallback={<ShellSkeleton />}>
                            <SSHFileExplorer
                              connectionId={sshConn.connectionId ?? ''}
                              isConnected={sshConn.isConnected}
                              sftpReady={sshConn.sftpReady}
                              entries={sshConn.entries}
                              currentPath={sshConn.currentPath}
                              expandedDirs={sshConn.expandedDirs}
                              childEntries={sshConn.childEntries}
                              loadingDirs={sshConn.loadingDirs}
                              isLoadingRoot={sshConn.isLoadingRoot}
                              profileName={activeSSHProfile.name}
                              onConnect={sshConn.handleConnect}
                              onBrowseFiles={sshConn.handleBrowseFiles}
                              onToggleDir={sshConn.toggleDirectory}
                              onLoadDir={sshConn.loadDirectory}
                              onMkdir={handleSSHMkdir}
                              onCreateFile={handleSSHCreateFile}
                              onDelete={handleSSHDelete}
                              onRename={handleSSHRename}
                            />
                          </Suspense>
                        </div>
                      ) : null
                    }
                  />
                </div>
              </PaneDndProvider>
            </div>
          </div>
        </div>
      </div>

      {/* Modals */}
      {appModals}
    </div>
  )
}

function NonWorkspaceOutlet({
  isQuickTerminalRoute
}: {
  isQuickTerminalRoute: boolean
}): React.JSX.Element {
  const keptWebViewActive = useHasActiveKeptPluginWebView()
  return (
    <>
      {isQuickTerminalRoute ? <TerminalSwitcherBar /> : null}
      <div
        className={keptWebViewActive ? 'hidden' : 'relative flex-1 overflow-hidden bg-background'}
      >
        <div className="h-full w-full">
          <Outlet />
        </div>
      </div>
    </>
  )
}
