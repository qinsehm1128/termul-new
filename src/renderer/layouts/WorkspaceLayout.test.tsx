import { brandCanonical } from '@shared/brand'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { type MutableRefObject, type ReactElement, useEffect } from 'react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useConversationStore } from '@/features/agent-session/stores/conversation-store'
import { claimQuickTabClose } from '@/features/quick-terminal/quick-tab-close'
import {
  resetQuickTerminalStore,
  useQuickTerminalStore
} from '@/features/quick-terminal/quick-terminal-store'
import {
  persistState,
  restoreProjectWorkspace,
  subscribeProjectWorkspaceRestored
} from '@/hooks/use-editor-persistence'
import * as editorSave from '@/lib/editor-save'
import * as nativeEvents from '@/lib/tauri-event'
import WorkspaceDashboard from '@/pages/WorkspaceDashboard'
import { useEditorStore } from '@/stores/editor-store'
import { useFileExplorerStore } from '@/stores/file-explorer-store'
import { useProjectStore } from '@/stores/project-store'
import { useSessionWorkspaceSyncStore } from '@/stores/session-workspace-sync-store'
import { useSidebarStore } from '@/stores/sidebar-store'
import { useThemePickerStore } from '@/stores/theme-picker-store'
import { useWorkspaceManifestSyncStore } from '@/stores/workspace-manifest-sync-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import type { Project, ProjectColor, Terminal } from '@/types/project'
import WorkspaceLayout from './WorkspaceLayout'

const { platformState, tauriRef } = vi.hoisted(() => ({
  platformState: { isMac: false },
  tauriRef: { current: true as boolean }
}))

vi.mock('@/lib/tauri-runtime', async () => {
  const actual = await vi.importActual<typeof import('@/lib/tauri-runtime')>('@/lib/tauri-runtime')
  return { ...actual, isTauriContext: () => tauriRef.current }
})

vi.mock('@tauri-apps/api/app', () => ({
  getVersion: vi.fn(async () => '0.0.0')
}))

vi.mock('@/lib/platform', async () => {
  const actual = await vi.importActual<typeof import('@/lib/platform')>('@/lib/platform')
  return {
    ...actual,
    get isMac() {
      return platformState.isMac
    }
  }
})

function createProject(id: string, path: string, color: ProjectColor): Project {
  return {
    id,
    name: id.toUpperCase(),
    color,
    path,
    gitBranch: 'main',
    isActive: true
  }
}

// Mock the store hooks
// Group scope is driven per-test: the mock factory reads this ref, so a test
// can put the layout into group mode without re-mocking the whole store.
const { projectStoreRef } = vi.hoisted(() => ({
  projectStoreRef: {
    current: {
      groups: [] as Array<{ id: string; name: string; projectIds: string[] }>,
      activeGroupId: null as string | null
    }
  }
}))

const mockUseProjectsLoaded = vi.fn(() => true)
const mockUseProjects = vi.fn((): Project[] => [])
const mockUseActiveProject = vi.fn((): Project | null => null)
const mockUseActiveProjectId = vi.fn((): string => '')
const mockUseProjectActions = vi.fn(() => ({
  selectProject: vi.fn(),
  addProject: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
  archiveProject: vi.fn(),
  restoreProject: vi.fn(),
  reorderProjects: vi.fn()
}))

const mockUseTerminals = vi.fn((): Terminal[] => [])
const mockUseAllTerminals = vi.fn((): Terminal[] => [])
const mockUseActiveTerminal = vi.fn((): Terminal | null => null)
const mockUseActiveTerminalId = vi.fn((): string => '')
const mockCloseTerminalView = vi.fn(async () => true)
const mockTerminateTerminalResource = vi.fn(async () => true)
const mockUseTerminalActions = vi.fn(() => ({
  selectTerminal: vi.fn(),
  addTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  closeTerminalView: mockCloseTerminalView,
  reopenTerminalView: vi.fn(),
  terminateTerminalResource: mockTerminateTerminalResource,
  restartTerminalResource: vi.fn(async () => true),
  renameTerminal: vi.fn(),
  reorderTerminals: vi.fn(),
  setTerminalPtyId: vi.fn(),
  clearTerminalPtyId: vi.fn()
}))

vi.mock('@/stores/project-store', () => ({
  useProjectStore: Object.assign(
    vi.fn((selector) => {
      const state = {
        projects: [],
        activeProjectId: '',
        groups: projectStoreRef.current.groups,
        activeGroupId: projectStoreRef.current.activeGroupId,
        isLoaded: true,
        isWorktreeOperationLocked: false
      }
      return selector ? selector(state) : state
    }),
    {
      getState: vi.fn(() => ({
        projects: [],
        activeProjectId: '',
        groups: [],
        activeGroupId: null,
        isLoaded: true,
        isWorktreeOperationLocked: false,
        removeWorktree: vi.fn(),
        updateProject: vi.fn()
      }))
    }
  ),
  useProjectsLoaded: () => mockUseProjectsLoaded(),
  useProjects: () => mockUseProjects(),
  useActiveProject: () => mockUseActiveProject(),
  useActiveProjectId: () => mockUseActiveProjectId(),
  useProjectActions: () => mockUseProjectActions()
}))

vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: Object.assign(
    vi.fn((selector) =>
      selector({
        terminals: mockUseTerminals(),
        activeTerminalId: mockUseActiveTerminalId(),
        // Present in the real store's initial state and non-optional in its
        // type. Omitting it here made every consumer that reads the MRU stack
        // crash on `undefined` rather than exercise the branch.
        recentTerminalIds: []
      })
    ),
    {
      getState: () => ({
        terminals: mockUseTerminals(),
        activeTerminalId: mockUseActiveTerminalId(),
        recentTerminalIds: [],
        findTerminalByPtyId: (ptyId: string) =>
          mockUseTerminals().find((terminal) => terminal.ptyId === ptyId),
        selectTerminal: vi.fn(),
        isTerminalLimitReached: vi.fn(() => false)
      }),
      subscribe: vi.fn(() => () => {})
    }
  ),
  useTerminals: () => mockUseTerminals(),
  useAllTerminals: () => mockUseAllTerminals(),
  useActiveTerminal: () => mockUseActiveTerminal(),
  useActiveTerminalId: () => mockUseActiveTerminalId(),
  useTerminalActions: () => mockUseTerminalActions(),
  useProjectsWithActivity: () => [],
  useProjectsWithBlockedAgents: () => new Set<string>(),
  useProjectsWithErrors: () => new Set<string>(),
  cleanupProjectTerminals: vi.fn()
}))

vi.mock('@/stores/app-settings-store', () => ({
  useAppSettingsStore: vi.fn(
    (selector?: (state: { settings: { remoteBindMode: 'localhost' } }) => unknown) => {
      const state = { settings: { remoteBindMode: 'localhost' as const } }
      return selector ? selector(state) : state
    }
  ),
  useTerminalFontSize: vi.fn(() => 14),
  useUiZoomLevel: vi.fn(() => 1),
  useTerminalFontFamily: vi.fn(() => 'monospace'),
  useTerminalSymbolFontFamily: vi.fn(() => ''),
  useTerminalBufferSize: vi.fn(() => 10000),
  useDefaultShell: vi.fn(() => 'bash'),
  useMaxTerminalsPerProject: vi.fn(() => 10),
  useConfirmTerminalClose: vi.fn(() => true),
  useConfirmTerminalTerminate: vi.fn(() => true),
  useUpdateAppSetting: vi.fn(() => vi.fn()),
  useDefaultProjectColor: vi.fn(() => 'blue'),
  useColorTheme: vi.fn(() => brandCanonical().themeId),
  useAppearanceMode: vi.fn(() => 'dark')
}))

vi.mock('@/stores/remote-status-store', () => ({
  useRemoteStatus: vi.fn(() => null),
  useRemoteRestoreError: vi.fn(() => null),
  useRemoteStatusStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({ setStatus: vi.fn(), setRestoreError: vi.fn() }))
  })
}))

vi.mock('@/stores/keyboard-shortcuts-store', async () => {
  const actual = await vi.importActual<typeof import('@/stores/keyboard-shortcuts-store')>(
    '@/stores/keyboard-shortcuts-store'
  )

  const shortcuts = {
    commandPalette: { customKey: 'ctrl+k', defaultKey: 'ctrl+k' },
    commandPaletteAlt: { customKey: 'ctrl+shift+p', defaultKey: 'ctrl+shift+p' },
    terminalSearch: { customKey: 'ctrl+f', defaultKey: 'ctrl+f' },
    commandHistory: { customKey: 'ctrl+r', defaultKey: 'ctrl+r' },
    newProject: { customKey: 'ctrl+n', defaultKey: 'ctrl+n' },
    newTerminal: { customKey: 'ctrl+t', defaultKey: 'ctrl+t' },
    nextTerminal: { customKey: 'ctrl+pagedown', defaultKey: 'ctrl+pagedown' },
    prevTerminal: { customKey: 'ctrl+pageup', defaultKey: 'ctrl+pageup' },
    zoomIn: { customKey: 'ctrl+=', defaultKey: 'ctrl+=' },
    zoomOut: { customKey: 'ctrl+-', defaultKey: 'ctrl+-' },
    zoomReset: { customKey: 'ctrl+0', defaultKey: 'ctrl+0' },
    sidebarToggle: { customKey: 'ctrl+shift+b', defaultKey: 'ctrl+shift+b' },
    closeTab: { customKey: 'ctrl+w', defaultKey: 'ctrl+w' },
    saveFile: { customKey: 'ctrl+s', defaultKey: 'ctrl+s' },
    toggleFileExplorer: { customKey: 'ctrl+b', defaultKey: 'ctrl+b' },
    toggleCliSessionPanel: { customKey: 'ctrl+shift+h', defaultKey: 'ctrl+shift+h' },
    newBrowserTab: { customKey: 'ctrl+shift+n', defaultKey: 'ctrl+shift+n' },
    colorThemePicker: { customKey: 'ctrl+alt+t', defaultKey: 'ctrl+alt+t' }
  }

  return {
    ...actual,
    useKeyboardShortcutsStore: Object.assign(
      vi.fn((selector?: (state: { shortcuts: typeof shortcuts }) => unknown) => {
        const state = { shortcuts }
        return selector ? selector(state) : state
      }),
      { getState: () => ({ shortcuts }) }
    ),
    matchesShortcut: actual.matchesShortcut
  }
})

// Mock hooks
vi.mock('@/hooks/use-snapshots', () => ({
  useCreateSnapshot: vi.fn(() => vi.fn().mockResolvedValue(undefined)),
  useSnapshotLoader: vi.fn()
}))

vi.mock('@/hooks/use-recent-commands', () => ({
  useRecentCommandsLoader: vi.fn(),
  useRecentCommandIds: vi.fn(() => []),
  useSaveRecentCommand: vi.fn()
}))

vi.mock('@/hooks/use-pinned-commands', () => ({
  usePinnedCommandsLoader: vi.fn(),
  usePinnedCommandIds: vi.fn(() => []),
  useTogglePinnedCommand: vi.fn()
}))

vi.mock('@/hooks/use-command-history', () => ({
  useCommandHistoryLoader: vi.fn(),
  useAddCommand: vi.fn(() => vi.fn()),
  useCommandHistory: vi.fn(() => []),
  useAllCommandHistory: vi.fn(() => [])
}))

const { mockUpdatePanelVisibility, mockWaitForPendingAppSettingsPersistence } = vi.hoisted(() => ({
  mockUpdatePanelVisibility: vi.fn(() => Promise.resolve()),
  mockWaitForPendingAppSettingsPersistence: vi.fn(() => Promise.resolve())
}))

vi.mock('@/hooks/use-app-settings', () => ({
  useUpdateAppSetting: vi.fn(() => vi.fn()),
  useUpdateAppSettings: vi.fn(() => vi.fn()),
  useUpdatePanelVisibility: vi.fn(() => mockUpdatePanelVisibility),
  waitForPendingAppSettingsPersistence: mockWaitForPendingAppSettingsPersistence
}))

vi.mock('@/hooks/use-file-watcher', () => ({
  useFileWatcher: vi.fn()
}))

vi.mock('@/hooks/use-editor-persistence', () => ({
  useEditorPersistence: vi.fn(),
  persistState: vi.fn(),
  restoreProjectWorkspace: vi.fn().mockResolvedValue(false),
  subscribeProjectWorkspaceRestored: vi.fn(() => () => {})
}))

// P17: shared canonical mock shape for the Story 6 sync hook + banner —
// identical inline factories across the three WorkspaceLayout suites so a
// future export-surface refactor breaks all three with the same error.
vi.mock('@/hooks/use-workspace-manifest-sync', () => ({
  useWorkspaceManifestSync: vi.fn(),
  loadWorkspaceManifest: vi.fn().mockResolvedValue(false),
  resolveManifestConflict: vi.fn().mockResolvedValue(undefined),
  performManifestWrite: vi.fn().mockResolvedValue(undefined)
}))
vi.mock('@/hooks/use-session-workspace-sync', () => ({
  useSessionWorkspaceSync: vi.fn(),
  useSessionWorkspaceBootstrap: vi.fn(),
  loadSessionWorkspace: vi.fn().mockResolvedValue(false),
  resolveSessionWorkspaceConflict: vi.fn().mockResolvedValue(undefined),
  resolveSessionWorkspaceRecovery: vi.fn().mockResolvedValue(undefined),
  performSessionWorkspaceWrite: vi.fn().mockResolvedValue('skipped')
}))
vi.mock('@/components/workspace/WorkspaceConflictBanner', () => ({
  WorkspaceConflictBanner: () => <div data-testid="workspace-conflict-banner" />
}))

const { mockSaveTerminalLayout, mockIsProjectTerminalRestoreInProgress } = vi.hoisted(() => ({
  mockSaveTerminalLayout: vi.fn(() => Promise.resolve()),
  mockIsProjectTerminalRestoreInProgress: vi.fn((_projectId: string) => false)
}))
vi.mock('@/hooks/useTerminalAutoSave', () => ({
  saveTerminalLayout: mockSaveTerminalLayout,
  isProjectTerminalRestoreInProgress: mockIsProjectTerminalRestoreInProgress,
  useTerminalAutoSave: vi.fn(),
  loadPersistedTerminals: vi.fn(),
  setTerminalRestoreInProgress: vi.fn(),
  syncScrollbackToStore: vi.fn(),
  serializeTerminalsForProject: vi.fn()
}))

vi.mock('@/components/cli-sessions/CliSessionPanel', () => ({
  CliSessionPanel: () => <div>cli-session-panel</div>
}))
vi.mock('@/components/file-explorer/FileExplorer', () => ({
  FileExplorer: () => <div data-testid="file-explorer" />
}))

vi.mock('@/components/workspace/PaneRenderer', () => ({
  PaneRenderer: () => <div data-testid="pane-renderer" />
}))

// Mock the active Tauri API seam used by WorkspaceLayout and nested components.
const { mockApi } = vi.hoisted(() => ({
  mockApi: {
    keyboard: {
      onShortcut: vi.fn((_callback: (shortcut: string) => void) => vi.fn())
    },
    shell: {
      getAvailableShells: vi
        .fn()
        .mockResolvedValue({ success: true, data: { default: null, available: [] } })
    },
    terminal: {
      getGitBranch: vi.fn().mockResolvedValue({ success: true, data: 'main' }),
      getGitStatus: vi.fn().mockResolvedValue({ success: true, data: { hasChanges: false } }),
      onData: vi.fn(() => vi.fn()),
      onTitleChange: vi.fn(() => vi.fn()),
      onExit: vi.fn(() => vi.fn()),
      spawn: vi.fn().mockResolvedValue({ success: true, data: 'mock-pty-id' }),
      resize: vi.fn().mockResolvedValue({ success: true }),
      closeView: vi.fn().mockResolvedValue({ success: true }),
      terminate: vi.fn().mockResolvedValue({ success: true }),
      kill: vi.fn().mockResolvedValue({ success: true }),
      write: vi.fn().mockResolvedValue({ success: true })
    },
    filesystem: {
      onFileChanged: vi.fn(() => vi.fn()),
      onFileCreated: vi.fn(() => vi.fn()),
      onFileDeleted: vi.fn(() => vi.fn()),
      onSearchFileNamesBatch: vi.fn(() => vi.fn()),
      onSearchFileNamesDone: vi.fn(() => vi.fn()),
      setWatchRoots: vi.fn().mockResolvedValue({ success: true }),
      watchDirectory: vi.fn().mockResolvedValue({ success: true }),
      unwatchDirectory: vi.fn().mockResolvedValue({ success: true }),
      readDirectory: vi.fn().mockResolvedValue({ success: true, data: [] })
    },
    system: {
      getHomeDirectory: vi.fn().mockResolvedValue({ success: true, data: '/home/user' }),
      getAvailableShells: vi.fn().mockResolvedValue({ success: true, data: [] })
    },
    persistence: {
      writeDebounced: vi.fn(() => Promise.resolve({ success: true, data: undefined })),
      read: vi.fn(() => Promise.resolve({ success: true, data: null })),
      write: vi.fn(() => Promise.resolve({ success: true, data: undefined })),
      delete: vi.fn(() => Promise.resolve({ success: true, data: undefined })),
      flushPendingWrites: vi.fn(() => Promise.resolve({ success: true, data: undefined }))
    },
    window: {
      minimize: vi.fn(),
      toggleMaximize: vi.fn().mockResolvedValue({ success: true, data: false }),
      close: vi.fn(),
      onMaximizeChange: vi.fn(() => vi.fn()),
      onCloseRequested: vi.fn<(callback: () => Promise<boolean>) => () => void>((_callback) =>
        vi.fn()
      ),
      respondToClose: vi.fn()
    },
    clipboard: {
      readText: vi.fn().mockResolvedValue({ success: true, data: '' }),
      writeText: vi.fn().mockResolvedValue({ success: true })
    },
    dialog: {
      selectDirectory: vi.fn(),
      selectFile: vi.fn(),
      saveFile: vi.fn(),
      showConfirm: vi.fn(),
      showMessage: vi.fn()
    },
    visibility: {
      setVisibilityState: vi.fn()
    },
    session: {
      save: vi.fn(),
      restore: vi.fn(),
      clear: vi.fn(),
      flush: vi.fn(),
      hasSession: vi.fn()
    },
    dataMigration: {
      getVersion: vi.fn(),
      getSchemaInfo: vi.fn(),
      getHistory: vi.fn(),
      getRegistered: vi.fn(),
      runMigration: vi.fn(),
      rollback: vi.fn()
    },
    addRendererRef: vi.fn(),
    removeRendererRef: vi.fn(),
    hasActiveTerminalSessions: vi.fn()
  }
}))

vi.mock('@/lib/api', () => ({
  keyboardApi: mockApi.keyboard,
  shellApi: mockApi.shell,
  terminalApi: mockApi.terminal,
  filesystemApi: mockApi.filesystem,
  systemApi: mockApi.system,
  persistenceApi: mockApi.persistence,
  windowApi: mockApi.window,
  clipboardApi: mockApi.clipboard,
  dialogApi: mockApi.dialog,
  visibilityApi: mockApi.visibility,
  sessionApi: mockApi.session,
  dataMigrationApi: mockApi.dataMigration,
  addRendererRef: mockApi.addRendererRef,
  removeRendererRef: mockApi.removeRendererRef,
  hasActiveTerminalSessions: mockApi.hasActiveTerminalSessions,
  sshApi: { onConnectionStatusChanged: vi.fn(() => vi.fn()) },
  worktreeApi: { list: vi.fn(() => Promise.resolve({ success: true, data: [] })) },
  tauriUpdaterApi: {},
  tauriVersionSkipService: {},
  remoteServerApi: {
    start: vi.fn(),
    stop: vi.fn(),
    status: vi.fn(),
    intent: vi.fn(() =>
      Promise.resolve({ success: true, data: { wanted: false, publishMode: 'tunnel' } })
    ),
    setIntent: vi.fn(),
    rotateCredential: vi.fn()
  },
  openerApi: {
    openUrlWithSystemBrowser: vi.fn(() => Promise.resolve({ success: true, data: undefined }))
  },
  editorWorkspaceApi: {
    list: vi.fn(() => Promise.resolve({ success: true, data: { candidates: [] } })),
    parseFile: vi.fn(() => Promise.resolve({ success: true, data: { candidates: [] } }))
  }
}))

beforeEach(() => {
  platformState.isMac = false
  tauriRef.current = true
  vi.stubGlobal('api', mockApi)
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn()
  }
  // Reset mocks
  mockUseProjectsLoaded.mockReturnValue(true)
  mockUseProjects.mockReturnValue([])
  mockUseActiveProject.mockReturnValue(null)
  mockUseActiveProjectId.mockReturnValue('')
  // Module-level store: a restore flag left set by one test would blank the
  // pane area for every test after it.
  useWorkspaceManifestSyncStore.setState({
    manifestRestoreInProgressByProject: {},
    restoredWorkspaceScope: null
  })
  mockUseTerminals.mockReturnValue([])
  mockUseAllTerminals.mockReturnValue([])
  mockUseActiveTerminal.mockReturnValue(null)
  mockUseActiveTerminalId.mockReturnValue('')
  mockCloseTerminalView.mockReset()
  mockCloseTerminalView.mockResolvedValue(true)
  mockTerminateTerminalResource.mockReset()
  mockTerminateTerminalResource.mockResolvedValue(true)
  mockUpdatePanelVisibility.mockReset()
  mockWaitForPendingAppSettingsPersistence.mockReset()
  useConversationStore.getState().reset()
  useFileExplorerStore.setState({ isVisible: true })
  useSessionWorkspaceSyncStore.setState({ activeConversationId: null })
  useSidebarStore.setState({ isVisible: true })
  useThemePickerStore.getState().close()
  mockApi.filesystem.watchDirectory.mockReset()
  mockApi.filesystem.unwatchDirectory.mockReset()
  mockApi.filesystem.watchDirectory.mockResolvedValue({ success: true })
  mockApi.keyboard.onShortcut.mockReset()
  mockApi.keyboard.onShortcut.mockImplementation((_callback: (shortcut: string) => void) => vi.fn())
  mockApi.persistence.flushPendingWrites.mockReset()
  mockApi.persistence.flushPendingWrites.mockResolvedValue({ success: true, data: undefined })
  mockApi.window.onCloseRequested.mockReset()
  mockApi.window.onCloseRequested.mockImplementation(() => vi.fn())
  mockApi.window.respondToClose.mockReset()
})

afterEach(() => {
  vi.clearAllTimers()
})

// Helper to render with router
const renderWithRouter = (initialEntries = ['/c/018f7a1c-1b4d-7c8a-9f01-0123456789ab']) => {
  return render(
    <TooltipProvider>
      <MemoryRouter initialEntries={initialEntries}>
        <WorkspaceLayout />
      </MemoryRouter>
    </TooltipProvider>
  )
}

describe('quick workspace save shortcut ownership', () => {
  it.each([
    '/quick-terminals/quick-a',
    '/quick-terminals'
  ])('saves only the visible quick editor on %s and ignores a quick terminal tab', (route) => {
    const previousWorkspace = useWorkspaceStore.getState()
    const previousPath = useEditorStore.getState().activeFilePath
    const save = vi.spyOn(editorSave, 'requestSaveEditorFile').mockResolvedValue(true)
    useWorkspaceStore.getState().addEditorTab('/project/hidden.ts')
    useEditorStore.getState().setActiveFilePath('/quick/visible.ts')
    const view = renderWithRouter([route])
    try {
      fireEvent.keyDown(window, { key: 's', ctrlKey: true })
      expect(save).toHaveBeenCalledExactlyOnceWith('/quick/visible.ts')
      save.mockClear()
      act(() => useEditorStore.getState().setActiveFilePath(null))
      fireEvent.keyDown(window, { key: 's', ctrlKey: true })
      expect(save).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      save.mockRestore()
      useWorkspaceStore.setState(previousWorkspace)
      useEditorStore.getState().setActiveFilePath(previousPath)
    }
  })
})

describe('quick workspace close command ownership', () => {
  it('disposes a native close listener that resolves after unmount', async () => {
    let resolveMenu: ((unlisten: () => void) => void) | undefined
    const dispose = vi.fn()
    const listen = vi.spyOn(nativeEvents, 'listen').mockImplementation((event) => {
      if (event === 'menu:close-tab') {
        return new Promise((resolve) => {
          resolveMenu = resolve
        })
      }
      return Promise.resolve(() => {})
    })
    const view = renderWithRouter(['/quick-terminals'])
    try {
      expect(resolveMenu).toBeDefined()
      view.unmount()
      await act(async () => resolveMenu?.(dispose))
      expect(dispose).toHaveBeenCalledOnce()
    } finally {
      view.unmount()
      listen.mockRestore()
    }
  })

  it.each([
    { route: '/quick-terminals/quick-a', hasOwner: true },
    { route: '/quick-terminals/quick-a', hasOwner: false },
    { route: '/quick-terminals', hasOwner: false }
  ])('protects hidden project tabs from native and DOM close on $route (owner=$hasOwner)', ({
    route,
    hasOwner
  }) => {
    const previousWorkspace = useWorkspaceStore.getState()
    useWorkspaceStore.getState().addEditorTab('/project/do-not-close.ts')
    const root = useWorkspaceStore.getState().root
    const quickClose = vi.fn()
    const release = hasOwner ? claimQuickTabClose(quickClose) : () => {}
    let menuClose: (() => void) | undefined
    const listen = vi.spyOn(nativeEvents, 'listen').mockImplementation(async (event, handler) => {
      if (event === 'menu:close-tab') {
        menuClose = () => handler({ event: 'menu:close-tab', id: 1, payload: undefined })
      }
      return () => {}
    })
    const view = renderWithRouter([route])
    try {
      expect(menuClose).toBeDefined()
      act(() => menuClose?.())
      const key = new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, cancelable: true })
      act(() => window.dispatchEvent(key))
      expect(key.defaultPrevented).toBe(true)
      expect(quickClose).toHaveBeenCalledTimes(hasOwner ? 2 : 0)
      expect(useWorkspaceStore.getState().root).toBe(root)
      expect(mockCloseTerminalView).not.toHaveBeenCalled()
      expect(mockTerminateTerminalResource).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      release()
      listen.mockRestore()
      useWorkspaceStore.setState(previousWorkspace)
    }
  })
})

function WorkspaceLayoutWithNavigate({
  navigateRef
}: {
  navigateRef: MutableRefObject<((to: string) => void) | null>
}) {
  const navigate = useNavigate()
  useEffect(() => {
    navigateRef.current = navigate
  }, [navigate, navigateRef])
  return <WorkspaceLayout />
}

describe('WorkspaceLayout - Empty States', () => {
  it('locks the desktop shell to the root height without viewport overflow', () => {
    const view = renderWithRouter()

    expect(view.container.firstElementChild).toHaveClass('h-full', 'min-h-0', 'overflow-hidden')
    expect(view.container.firstElementChild).not.toHaveClass('h-screen')
  })

  /**
   * `useEditorPersistence` keeps the OUTGOING project's pane tree mounted for
   * the whole restore — it defers `loadProjectWorkspace` to the very end to
   * avoid a flash of empty pane, and that window spans a serial `openFile`
   * loop. The result is worse than an empty pane: the previous project's tabs
   * stay on screen looking real and clickable. The restore guard already exists
   * for the manifest writer; the pane area has to honour it too.
   */
  it('shows a skeleton instead of the stale pane tree while the active project restores', async () => {
    mockUseActiveProjectId.mockReturnValue('project-1')
    act(() => {
      useWorkspaceManifestSyncStore.getState().setManifestRestoreInProgress('project-1', true)
    })

    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<WorkspaceLayout />} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    )

    expect(screen.queryByTestId('pane-renderer')).not.toBeInTheDocument()

    // And it comes straight back once the destination layout has landed, so the
    // guard cannot pass by hiding the pane area for good.
    act(() => {
      useWorkspaceManifestSyncStore.getState().setManifestRestoreInProgress('project-1', false)
    })
    expect(await screen.findByTestId('pane-renderer')).toBeVisible()
  })

  /**
   * The restore flag rises in an effect, so the frame right after
   * `activeProjectId` flips still has no flag up. A second switch landing in
   * that window therefore un-hid the pane area for a painted frame and
   * remounted the OUTGOING project's whole tree — every terminal in it created
   * and then destroyed a WebGL context on the way through, which is what the
   * tab flicker during rapid project switching was.
   *
   * "Which project does the tree on screen belong to" is a render-time fact,
   * so the gate reads that instead of waiting for the flag.
   */
  it('keeps the skeleton when the project switches again before the restore flag rises', async () => {
    mockUseActiveProjectId.mockReturnValue('project-1')
    act(() => {
      useWorkspaceManifestSyncStore.getState().setRestoredWorkspaceScope('project-1')
    })

    // A fresh element each time: React bails out of re-rendering a subtree
    // whose element is referentially identical, which would skip the frame
    // under test entirely.
    const tree = (): ReactElement => (
      <TooltipProvider>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<WorkspaceLayout />} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    )
    const view = render(tree())
    expect(await screen.findByTestId('pane-renderer')).toBeVisible()

    // The switch lands. No flag is up for project-2 yet — this is the frame.
    mockUseActiveProjectId.mockReturnValue('project-2')
    view.rerender(tree())
    expect(screen.queryByTestId('pane-renderer')).not.toBeInTheDocument()

    // And it comes back as soon as project-2's tree has actually landed, so the
    // scope term cannot hide the pane area for good either.
    act(() => {
      useWorkspaceManifestSyncStore.getState().setRestoredWorkspaceScope('project-2')
    })
    expect(await screen.findByTestId('pane-renderer')).toBeVisible()
  })

  it('keeps the pane tree while a DIFFERENT project restores', async () => {
    mockUseActiveProjectId.mockReturnValue('project-1')
    act(() => {
      useWorkspaceManifestSyncStore.getState().setManifestRestoreInProgress('project-2', true)
    })

    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<WorkspaceLayout />} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    )

    expect(await screen.findByTestId('pane-renderer')).toBeVisible()
  })

  it('renders the regular project workspace at root without the conversation area', async () => {
    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<WorkspaceLayout />}>
              <Route path="conversations" element={<WorkspaceDashboard />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    )

    expect(await screen.findByTestId('pane-renderer')).toBeVisible()
    expect(
      screen.queryByRole('heading', { name: 'Your Conversation workspace' })
    ).not.toBeInTheDocument()
    // Exclusive sidebars: root shows the project sidebar, never the conversation one.
    expect(screen.queryByLabelText('Search conversations')).not.toBeInTheDocument()
  })

  it('renders the independent conversation area only on the conversations route', async () => {
    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/conversations']}>
          <Routes>
            <Route path="/" element={<WorkspaceLayout />}>
              <Route path="conversations" element={<WorkspaceDashboard />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    )

    expect(
      await screen.findByRole('heading', { name: 'Your Conversation workspace' })
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'New Chat' })).toBeEnabled()
    expect(screen.getByLabelText('Search conversations')).toBeVisible()
    expect(screen.queryByTestId('pane-renderer')).not.toBeInTheDocument()
  })

  it('renders a full-width macOS titlebar zone above workspace chrome', () => {
    platformState.isMac = true

    renderWithRouter()

    const strip = document.querySelector('[data-testid="macos-titlebar-strip"]')
    expect(strip).not.toBeNull()
    expect(strip?.className).toContain('h-8')
    // Panel-visibility toggles were relocated into the macOS titlebar strip.
    expect(strip?.querySelector('button[title="Toggle sidebar"]')).not.toBeNull()
    expect(strip?.querySelector('button[title="Toggle file explorer"]')).not.toBeNull()
    // Patch 18: the Story 6 conflict banner is mounted at the workspace root.
    expect(screen.getByTestId('workspace-conflict-banner')).toBeInTheDocument()
  })

  it('renders active project name in macOS titlebar strip when a project is active', () => {
    platformState.isMac = true
    mockUseActiveProject.mockReturnValue(createProject('my-app', '/workspace/my-app', 'blue'))

    renderWithRouter()

    expect(screen.getByText('MY-APP')).toBeInTheDocument()
  })

  it('does not render project name in macOS titlebar strip when no project is active', () => {
    platformState.isMac = true

    renderWithRouter()

    const strip = document.querySelector('[data-testid="macos-titlebar-strip"]')
    expect(strip).not.toBeNull()
    expect(strip?.querySelector('span')).not.toBeTruthy()
  })

  it('persists terminal layout before unload when a project is active', async () => {
    mockUseActiveProjectId.mockReturnValue('project-1')
    mockUseActiveProject.mockReturnValue(createProject('project-1', '/workspace/project-1', 'blue'))

    renderWithRouter()

    const conversationId = '018f7a1c-1b4d-7c8a-9f01-0123456789ab'
    act(() => useConversationStore.getState().setActiveConversationId(conversationId))
    const { useSessionWorkspaceSync } = await import('@/hooks/use-session-workspace-sync')
    expect(useSessionWorkspaceSync).toHaveBeenCalledWith(conversationId)

    window.dispatchEvent(new Event('beforeunload'))

    await waitFor(() => {
      expect(mockSaveTerminalLayout).toHaveBeenCalledWith('project-1')
    })
  })

  describe('Zero-project Conversation state', () => {
    beforeEach(() => {
      mockUseProjects.mockReturnValue([])
      mockUseActiveProject.mockReturnValue(null)
      mockUseActiveProjectId.mockReturnValue('')
    })

    it('keeps the workspace and global Conversation navigation usable with no projects', () => {
      renderWithRouter()

      expect(screen.getByText('Conversations')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'New Chat' })).toBeEnabled()
      expect(screen.getByTestId('pane-renderer')).toBeInTheDocument()
    })

    it('keeps project-only file explorer and Git controls gated', () => {
      renderWithRouter()

      expect(screen.queryByTestId('file-explorer')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Open git changes' })).toBeDisabled()
    })

    it('keeps project-less New Chat enabled on the web root', () => {
      tauriRef.current = false
      renderWithRouter()

      expect(screen.getByRole('button', { name: 'New Chat' })).toBeEnabled()
    })
  })

  describe('Empty Workspace Pane State', () => {
    beforeEach(() => {
      // Set up a project but no terminals/tabs
      mockUseProjects.mockReturnValue([
        {
          id: '1',
          name: 'Test Project',
          color: 'blue',
          path: '/test/project',
          gitBranch: 'main',
          isActive: true
        }
      ])
      mockUseActiveProject.mockReturnValue({
        id: '1',
        name: 'Test Project',
        color: 'blue',
        path: '/test/project',
        gitBranch: 'main',
        isActive: true
      })
      mockUseActiveProjectId.mockReturnValue('1')
      mockUseTerminals.mockReturnValue([])
      mockUseAllTerminals.mockReturnValue([])
      mockUseActiveTerminal.mockReturnValue(null)
      mockUseActiveTerminalId.mockReturnValue('')
    })

    it.skip('should render empty pane hint when project exists but has no tabs', () => {
      renderWithRouter()

      expect(screen.getByText('Drag a tab or file here')).toBeInTheDocument()
    })

    it.skip('should show pane-level new terminal action', () => {
      renderWithRouter()

      expect(screen.getByTitle('Open terminal menu')).toBeInTheDocument()
    })

    it('should not show legacy terminal empty-state CTA', () => {
      renderWithRouter()

      expect(screen.queryByText('No Terminals Yet')).not.toBeInTheDocument()
      expect(screen.queryByText('Create Your First Terminal')).not.toBeInTheDocument()
    })

    it('should not show no projects empty state when project exists', () => {
      renderWithRouter()

      expect(screen.queryByText('No Projects Yet')).not.toBeInTheDocument()
    })
  })

  describe('Zero-project styling', () => {
    it('keeps the Conversation sidebar and workspace pane visible', () => {
      mockUseProjects.mockReturnValue([])
      mockUseActiveProject.mockReturnValue(null)
      mockUseActiveProjectId.mockReturnValue('')

      renderWithRouter()

      expect(screen.getByText('Conversations')).toBeVisible()
      expect(screen.getByTestId('pane-renderer')).toBeVisible()
    })
  })

  describe('Transitions Between States', () => {
    it('keeps project-less New Chat and the workspace pane visible', () => {
      mockUseProjects.mockReturnValue([])
      mockUseActiveProject.mockReturnValue(null)
      mockUseActiveProjectId.mockReturnValue('')

      renderWithRouter()

      expect(screen.getByRole('button', { name: 'New Chat' })).toBeEnabled()
      expect(screen.getByTestId('pane-renderer')).toBeInTheDocument()
    })

    it.skip('should show empty pane hint when project exists but has no tabs', () => {
      mockUseProjects.mockReturnValue([
        {
          id: '1',
          name: 'Test Project',
          color: 'blue',
          path: '/test/project',
          gitBranch: 'main',
          isActive: true
        }
      ])
      mockUseActiveProject.mockReturnValue({
        id: '1',
        name: 'Test Project',
        color: 'blue',
        path: '/test/project',
        gitBranch: 'main',
        isActive: true
      })
      mockUseActiveProjectId.mockReturnValue('1')
      mockUseTerminals.mockReturnValue([])
      mockUseAllTerminals.mockReturnValue([])
      mockUseActiveTerminal.mockReturnValue(null)
      mockUseActiveTerminalId.mockReturnValue('')

      renderWithRouter()

      expect(screen.queryByText('No Projects Yet')).not.toBeInTheDocument()
      expect(screen.getByText('Drag a tab or file here')).toBeInTheDocument()
    })

    it.skip('should not show empty states when terminals exist', () => {
      mockUseProjects.mockReturnValue([
        {
          id: '1',
          name: 'Test Project',
          color: 'blue',
          path: '/test/project',
          gitBranch: 'main',
          isActive: true
        }
      ])
      mockUseActiveProject.mockReturnValue({
        id: '1',
        name: 'Test Project',
        color: 'blue',
        path: '/test/project',
        gitBranch: 'main',
        isActive: true
      })
      mockUseActiveProjectId.mockReturnValue('1')
      mockUseTerminals.mockReturnValue([
        {
          id: 'terminal-1',
          projectId: '1',
          name: 'Terminal 1',
          shell: 'bash',
          cwd: '/test/project'
        }
      ])
      mockUseAllTerminals.mockReturnValue([
        {
          id: 'terminal-1',
          projectId: '1',
          name: 'Terminal 1',
          shell: 'bash',
          cwd: '/test/project'
        }
      ])
      mockUseActiveTerminal.mockReturnValue({
        id: 'terminal-1',
        projectId: '1',
        name: 'Terminal 1',
        shell: 'bash',
        cwd: '/test/project'
      })
      mockUseActiveTerminalId.mockReturnValue('terminal-1')

      renderWithRouter()

      expect(screen.queryByText('No Projects Yet')).not.toBeInTheDocument()
      expect(screen.queryByText('No Terminals Yet')).not.toBeInTheDocument()
    })
  })

  describe('Keyboard panel visibility shortcuts', () => {
    beforeEach(() => {
      const project = createProject('a', '/workspace/a', 'blue')
      mockUseProjects.mockReturnValue([project])
      mockUseActiveProject.mockReturnValue(project)
      mockUseActiveProjectId.mockReturnValue('a')
      mockUseTerminals.mockReturnValue([])
      mockUseAllTerminals.mockReturnValue([])
      mockUseActiveTerminal.mockReturnValue(null)
      mockUseActiveTerminalId.mockReturnValue('')
    })

    it.skip('keeps Ctrl+B toggling file explorer and persists globally', () => {
      renderWithRouter()

      fireEvent.keyDown(window, { key: 'b', ctrlKey: true })

      expect(mockUpdatePanelVisibility).toHaveBeenCalledWith('fileExplorerVisible', false)
    })

    it.skip('toggles sidebar with configured sidebar shortcut and persists globally', () => {
      renderWithRouter()

      fireEvent.keyDown(window, { key: 'B', ctrlKey: true, shiftKey: true })

      expect(mockUpdatePanelVisibility).toHaveBeenCalledWith('sidebarVisible', false)
    })

    it.skip('does not toggle panel shortcuts when focus is in input', () => {
      renderWithRouter()

      const input = document.createElement('input')
      document.body.appendChild(input)
      input.focus()

      fireEvent.keyDown(input, { key: 'b', ctrlKey: true })
      fireEvent.keyDown(input, { key: 'B', ctrlKey: true, shiftKey: true })

      expect(useFileExplorerStore.getState().isVisible).toBe(true)
      expect(useSidebarStore.getState().isVisible).toBe(true)
      expect(mockUpdatePanelVisibility).not.toHaveBeenCalled()

      document.body.removeChild(input)
    })

    it.skip('treats xterm textarea focus as terminal focus for sidebar shortcuts', () => {
      renderWithRouter()

      const terminalRoot = document.createElement('div')
      terminalRoot.className = 'xterm'
      const textarea = document.createElement('textarea')
      terminalRoot.appendChild(textarea)
      document.body.appendChild(terminalRoot)
      textarea.focus()

      fireEvent.keyDown(textarea, { key: 'B', ctrlKey: true, shiftKey: true })

      expect(mockUpdatePanelVisibility).toHaveBeenCalledTimes(1)
      expect(mockUpdatePanelVisibility).toHaveBeenCalledWith('sidebarVisible', false)

      document.body.removeChild(terminalRoot)
    })

    it.skip('does not suppress global non-sidebar shortcuts when focus is in xterm', () => {
      // Verify that a global shortcut whose active element is xterm's textarea
      // fires the appropriate handler rather than being suppressed.
      // Ctrl+N opens the new project modal — it is global and must work from terminal focus.
      renderWithRouter()

      const terminalRoot = document.createElement('div')
      terminalRoot.className = 'xterm'
      const textarea = document.createElement('textarea')
      terminalRoot.appendChild(textarea)
      document.body.appendChild(terminalRoot)
      textarea.focus()

      // File explorer toggle (Ctrl+B) is intentionally blocked in terminal — use
      // sidebar toggle (Ctrl+Shift+B) which IS global from terminal focus.
      // The sidebar was already tested above; here we confirm the panel
      // visibility mock is called exactly once (not zero, as a plain
      // textarea would produce).
      mockUpdatePanelVisibility.mockClear()
      fireEvent.keyDown(textarea, { key: 'B', ctrlKey: true, shiftKey: true })

      expect(mockUpdatePanelVisibility).toHaveBeenCalledTimes(1)
      expect(mockUpdatePanelVisibility).toHaveBeenCalledWith('sidebarVisible', false)

      document.body.removeChild(terminalRoot)
    })

    it.skip('opens the command palette when Ctrl+K is pressed from terminal focus', () => {
      renderWithRouter()

      const terminalRoot = document.createElement('div')
      terminalRoot.className = 'xterm'
      const textarea = document.createElement('textarea')
      terminalRoot.appendChild(textarea)
      document.body.appendChild(terminalRoot)
      textarea.focus()

      fireEvent.keyDown(textarea, { key: 'k', ctrlKey: true })

      expect(screen.getByPlaceholderText('Type a command or search...')).toBeInTheDocument()

      document.body.removeChild(terminalRoot)
    })

    it.skip('opens command history when Ctrl+R is pressed from terminal focus', () => {
      renderWithRouter()

      const terminalRoot = document.createElement('div')
      terminalRoot.className = 'xterm'
      const textarea = document.createElement('textarea')
      terminalRoot.appendChild(textarea)
      document.body.appendChild(terminalRoot)
      textarea.focus()

      fireEvent.keyDown(textarea, { key: 'r', ctrlKey: true })

      expect(screen.getByText('Command History')).toBeInTheDocument()

      document.body.removeChild(terminalRoot)
    })

    it('opens the color theme picker from backend shortcut callbacks', async () => {
      let backendShortcut: ((shortcut: string) => void) | undefined
      // Prefer mockImplementation over Once: Strict Mode remounts / sibling
      // subscribers can consume a one-shot mock before the layout effect runs.
      mockApi.keyboard.onShortcut.mockImplementation((callback: (shortcut: string) => void) => {
        backendShortcut = callback
        return vi.fn()
      })

      renderWithRouter()

      // The onShortcut subscription registers in a layout effect; under
      // full-suite contention this can slip past the default 1s waitFor.
      await waitFor(() => expect(backendShortcut).toBeDefined(), { timeout: 10000 })
      act(() => backendShortcut?.('colorThemePicker'))
      // ThemePicker is React.lazy — allow extra time for the chunk to resolve
      // under full-suite resource contention (passes instantly in isolation).
      expect(
        await screen.findByRole('dialog', { name: 'Color theme picker' }, { timeout: 10000 })
      ).toBeInTheDocument()
    }, 15_000)
  })

  describe('Close flow persistence coordination', () => {
    it.skip('waits for pending app-settings persistence before responding to close with no dirty files', async () => {
      let closeRequestedCallback: (() => Promise<boolean>) | undefined
      mockApi.window.onCloseRequested.mockImplementation((callback: () => Promise<boolean>) => {
        closeRequestedCallback = callback
        return vi.fn()
      })

      const project = createProject('a', '/workspace/a', 'blue')
      mockUseProjects.mockReturnValue([project])
      mockUseActiveProject.mockReturnValue(project)
      mockUseActiveProjectId.mockReturnValue('a')

      const deferred = new Promise<void>((resolve) => {
        mockWaitForPendingAppSettingsPersistence.mockImplementationOnce(async () => {
          await new Promise<void>((r) => setTimeout(r, 0))
          resolve()
        })
      })

      renderWithRouter()
      expect(closeRequestedCallback).toBeDefined()
      if (!closeRequestedCallback) throw new Error('close callback missing')

      await expect(closeRequestedCallback()).resolves.toBe(false)

      expect(mockApi.window.respondToClose).not.toHaveBeenCalled()
      await deferred
      await waitFor(() => {
        expect(mockApi.window.respondToClose).toHaveBeenCalledWith('close')
      })
    })

    it.skip('waits for pending app-settings persistence before confirm-dialog discard close', async () => {
      let closeRequestedCallback: (() => Promise<boolean>) | undefined
      mockApi.window.onCloseRequested.mockImplementation((callback: () => Promise<boolean>) => {
        closeRequestedCallback = callback
        return vi.fn()
      })

      const project = createProject('a', '/workspace/a', 'blue')
      mockUseProjects.mockReturnValue([project])
      mockUseActiveProject.mockReturnValue(project)
      mockUseActiveProjectId.mockReturnValue('a')

      const dirtyEditorState = {
        activeFilePath: '/workspace/a/src/file.ts',
        openFiles: new Map([
          [
            '/workspace/a/src/file.ts',
            {
              filePath: '/workspace/a/src/file.ts',
              isDirty: true
            }
          ]
        ]),
        getDirtyFileCount: vi.fn(() => 1),
        saveAllDirty: vi.fn().mockResolvedValue(undefined),
        closeFile: vi.fn(),
        saveFile: vi.fn().mockResolvedValue(true)
      }

      const useEditorStoreModule = await import('@/stores/editor-store')
      const getStateSpy = vi
        .spyOn(useEditorStoreModule.useEditorStore, 'getState')
        .mockReturnValue(
          dirtyEditorState as unknown as ReturnType<
            typeof useEditorStoreModule.useEditorStore.getState
          >
        )

      renderWithRouter()
      expect(closeRequestedCallback).toBeDefined()
      if (!closeRequestedCallback) throw new Error('close callback missing')

      await expect(closeRequestedCallback()).resolves.toBe(false)

      const dontSaveButton = await screen.findByRole('button', { name: "Don't Save" })

      let resolveWait: (() => void) | undefined
      mockWaitForPendingAppSettingsPersistence.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveWait = resolve
          })
      )

      await act(async () => {
        fireEvent.click(dontSaveButton)
      })

      expect(mockApi.window.respondToClose).not.toHaveBeenCalled()
      resolveWait?.()
      await waitFor(() => {
        expect(mockApi.window.respondToClose).toHaveBeenCalledWith('close')
      })

      getStateSpy.mockRestore()
    })

    it.skip('still closes when waiting for app-settings persistence rejects', async () => {
      let closeRequestedCallback: (() => Promise<boolean>) | undefined
      mockApi.window.onCloseRequested.mockImplementation((callback: () => Promise<boolean>) => {
        closeRequestedCallback = callback
        return vi.fn()
      })

      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const project = createProject('a', '/workspace/a', 'blue')
      mockUseProjects.mockReturnValue([project])
      mockUseActiveProject.mockReturnValue(project)
      mockUseActiveProjectId.mockReturnValue('a')

      mockWaitForPendingAppSettingsPersistence.mockRejectedValueOnce(
        new Error('settings flush failed')
      )

      renderWithRouter()
      expect(closeRequestedCallback).toBeDefined()
      if (!closeRequestedCallback) throw new Error('close callback missing')

      await expect(closeRequestedCallback()).resolves.toBe(false)

      await waitFor(() => {
        expect(mockApi.window.respondToClose).toHaveBeenCalledWith('close')
      })
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'Failed to wait for app settings persistence before close:',
        expect.any(Error)
      )

      consoleErrorSpy.mockRestore()
    })
  })

  describe('Project switch watcher orchestration', () => {
    it.skip('watches unrelated roots across project switches and unwatches old root', async () => {
      const projects = [
        createProject('a', '/workspace/a', 'blue'),
        createProject('b', '/outside/b', 'green')
      ]

      mockUseProjects.mockReturnValue(projects)
      mockUseTerminals.mockReturnValue([])
      mockUseAllTerminals.mockReturnValue([])
      mockUseActiveTerminal.mockReturnValue(null)
      mockUseActiveTerminalId.mockReturnValue('')

      mockUseActiveProject.mockReturnValue(projects[0])
      mockUseActiveProjectId.mockReturnValue('a')

      const view = renderWithRouter()

      await waitFor(() => {
        expect(mockApi.filesystem.watchDirectory).toHaveBeenCalledWith('/workspace/a')
      })

      mockUseActiveProject.mockReturnValue(projects[1])
      mockUseActiveProjectId.mockReturnValue('b')
      view.rerender(
        <TooltipProvider>
          <MemoryRouter initialEntries={['/']}>
            <WorkspaceLayout />
          </MemoryRouter>
        </TooltipProvider>
      )

      await waitFor(() => {
        expect(mockApi.filesystem.watchDirectory).toHaveBeenCalledWith('/outside/b')
      })

      expect(mockApi.filesystem.unwatchDirectory).toHaveBeenCalledWith('/workspace/a')
    })

    it.skip('ignores stale async watch completion from older project switch', async () => {
      let resolveFirstWatch: (value: { success: boolean }) => void = () => undefined
      mockApi.filesystem.watchDirectory
        .mockImplementationOnce(
          () =>
            new Promise<{ success: boolean }>((resolve) => {
              resolveFirstWatch = resolve
            })
        )
        .mockResolvedValueOnce({ success: true })

      const projects = [
        createProject('a', '/workspace/a', 'blue'),
        createProject('c', '/workspace/c', 'purple')
      ]

      mockUseProjects.mockReturnValue(projects)
      mockUseTerminals.mockReturnValue([])
      mockUseAllTerminals.mockReturnValue([])
      mockUseActiveTerminal.mockReturnValue(null)
      mockUseActiveTerminalId.mockReturnValue('')

      mockUseActiveProject.mockReturnValue(projects[0])
      mockUseActiveProjectId.mockReturnValue('a')
      const view = renderWithRouter()

      mockUseActiveProject.mockReturnValue(projects[1])
      mockUseActiveProjectId.mockReturnValue('c')
      view.rerender(
        <TooltipProvider>
          <MemoryRouter initialEntries={['/']}>
            <WorkspaceLayout />
          </MemoryRouter>
        </TooltipProvider>
      )

      await waitFor(() => {
        expect(mockApi.filesystem.watchDirectory).toHaveBeenCalledWith('/workspace/c')
      })

      resolveFirstWatch({ success: true })

      await waitFor(() => {
        expect(mockApi.filesystem.unwatchDirectory).toHaveBeenCalledWith('/workspace/a')
      })
    })

    it('surfaces hidden live Conversation terminals as reopenable on desktop', () => {
      const projects = [createProject('a', '/workspace/a', 'blue')]
      const terminal = {
        id: 'terminal-hidden',
        conversationId: '018f7a1c-1b4d-7c8a-9f01-0123456789ab',
        projectId: 'a',
        name: 'Hidden shell',
        shell: 'bash',
        ptyId: 'pty-hidden',
        claim: 'memory-only',
        viewState: 'hidden',
        healthStatus: 'running'
      } as Terminal
      useConversationStore
        .getState()
        .setActiveConversationId('018f7a1c-1b4d-7c8a-9f01-0123456789ab')
      useSessionWorkspaceSyncStore.setState({
        activeConversationId: '018f7a1c-1b4d-7c8a-9f01-0123456789ab'
      })
      mockUseProjects.mockReturnValue(projects)
      mockUseTerminals.mockReturnValue([terminal])
      mockUseAllTerminals.mockReturnValue([terminal])
      mockUseActiveProject.mockReturnValue(projects[0])
      mockUseActiveProjectId.mockReturnValue('a')

      renderWithRouter()

      fireEvent.click(screen.getByRole('button', { name: 'Hidden running terminals' }))
      expect(screen.getByRole('button', { name: 'Reopen Hidden shell' })).toHaveClass('h-9')
      expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    })

    it('keeps project terminals out of a Conversation workspace', async () => {
      // A Conversation's workspace is loaded and written by the session sync.
      // The project tab sync must not add the project's own shells to it —
      // doing so put a project terminal in the Conversation's tab bar, the
      // mirror of Conversation terminals leaking into the project's.
      const projects = [createProject('a', '/workspace/a', 'blue')]
      const terminal = {
        id: 'project-shell',
        projectId: 'a',
        name: 'zsh',
        shell: 'zsh',
        ptyId: 'pty-project-shell',
        viewState: 'visible',
        healthStatus: 'running'
      } as Terminal
      mockUseProjects.mockReturnValue(projects)
      mockUseActiveProject.mockReturnValue(projects[0])
      mockUseActiveProjectId.mockReturnValue('a')
      // Start with no terminals: the effect skips its first run for a project
      // it has not seen, so the terminal has to arrive on a later run for the
      // sync to be reachable at all.
      mockUseTerminals.mockReturnValue([])
      mockUseAllTerminals.mockReturnValue([])
      useConversationStore.setState({
        activeConversationId: '018f7a1c-1b4d-7c8a-9f01-0123456789ab'
      })

      const view = renderWithRouter(['/c/018f7a1c-1b4d-7c8a-9f01-0123456789ab'])
      // Fake timers, not real sleeps: this file is already slow enough that
      // half a second of waiting here pushes unrelated `waitFor` assertions in
      // it over their deadline under full-suite load.
      vi.useFakeTimers()
      try {
        await act(async () => {
          vi.advanceTimersByTime(250)
        })

        mockUseTerminals.mockReturnValue([terminal])
        mockUseAllTerminals.mockReturnValue([terminal])
        view.rerender(
          <TooltipProvider>
            <MemoryRouter initialEntries={['/c/018f7a1c-1b4d-7c8a-9f01-0123456789ab']}>
              <WorkspaceLayout />
            </MemoryRouter>
          </TooltipProvider>
        )
        // Past the sync effect's 100ms debounce.
        await act(async () => {
          vi.advanceTimersByTime(250)
        })
      } finally {
        vi.useRealTimers()
      }

      const tabs = getAllLeafPanes(useWorkspaceStore.getState().root).flatMap((leaf) => leaf.tabs)
      expect(tabs.filter((tab) => tab.type === 'terminal')).toEqual([])
    })

    it('surfaces hidden live project terminals so they can be reopened or stopped', () => {
      const projects = [createProject('a', '/workspace/a', 'blue')]
      const terminal = {
        id: 'terminal-project-hidden',
        projectId: 'a',
        name: 'zsh',
        shell: 'zsh',
        ptyId: 'pty-project-hidden',
        viewState: 'hidden',
        healthStatus: 'running'
      } as Terminal
      mockUseProjects.mockReturnValue(projects)
      mockUseTerminals.mockReturnValue([terminal])
      mockUseAllTerminals.mockReturnValue([terminal])
      mockUseActiveProject.mockReturnValue(projects[0])
      mockUseActiveProjectId.mockReturnValue('a')

      renderWithRouter(['/'])

      fireEvent.click(screen.getByRole('button', { name: 'Hidden running terminals' }))
      expect(screen.getByRole('button', { name: 'Reopen zsh' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
      expect(screen.getByText('Terminate terminal process?')).toBeInTheDocument()
    })

    it.skip('does not re-run terminal sync when terminal ids stay unchanged across rerenders', async () => {
      const projects = [createProject('a', '/workspace/a', 'blue')]
      const terminal = {
        id: 'terminal-a',
        projectId: 'a',
        name: 'Terminal A',
        shell: 'bash',
        ptyId: 'pty-a'
      } as Terminal

      mockUseProjects.mockReturnValue(projects)
      mockUseTerminals.mockReturnValue([terminal])
      mockUseAllTerminals.mockReturnValue([terminal])
      mockUseActiveTerminal.mockReturnValue(terminal)
      mockUseActiveTerminalId.mockReturnValue('terminal-a')
      mockUseActiveProject.mockReturnValue(projects[0])
      mockUseActiveProjectId.mockReturnValue('a')

      const view = renderWithRouter()

      await waitFor(() => {
        expect(mockApi.terminal.onData).toHaveBeenCalledTimes(1)
      })

      const consoleLogSpy = vi.spyOn(console, 'log')
      const initialSyncCalls = consoleLogSpy.mock.calls.filter((call) =>
        String(call[0]).includes('[WorkspaceLayout] syncTerminalTabs CALL')
      ).length

      view.rerender(
        <TooltipProvider>
          <MemoryRouter initialEntries={['/']}>
            <WorkspaceLayout />
          </MemoryRouter>
        </TooltipProvider>
      )

      await new Promise((resolve) => setTimeout(resolve, 0))

      const syncCallsAfter = consoleLogSpy.mock.calls.filter((call) =>
        String(call[0]).includes('[WorkspaceLayout] syncTerminalTabs CALL')
      ).length

      expect(syncCallsAfter).toBe(initialSyncCalls)
      consoleLogSpy.mockRestore()
    })

    it('treats setWatchRoots WEB_UNSUPPORTED as a soft no-op on web (no rootLoadError)', async () => {
      const prev = tauriRef.current
      tauriRef.current = false
      useFileExplorerStore.setState({ rootLoadError: null })
      mockApi.filesystem.setWatchRoots.mockResolvedValue({
        success: false,
        code: 'WEB_UNSUPPORTED',
        error: 'Directory watching is not available in the web client'
      })
      try {
        const projects = [createProject('a', '/workspace/a', 'blue')]
        mockUseProjects.mockReturnValue(projects)
        mockUseTerminals.mockReturnValue([])
        mockUseAllTerminals.mockReturnValue([])
        mockUseActiveTerminal.mockReturnValue(null)
        mockUseActiveTerminalId.mockReturnValue('')
        mockUseActiveProject.mockReturnValue(projects[0])
        mockUseActiveProjectId.mockReturnValue('a')

        renderWithRouter()

        await waitFor(
          () => {
            expect(mockApi.filesystem.setWatchRoots).toHaveBeenCalledWith(['/workspace/a'])
          },
          { timeout: 10000 }
        )

        // Give the async project-switch effect a tick to settle.
        await new Promise((resolve) => setTimeout(resolve, 10))

        // WEB_UNSUPPORTED must NOT set rootLoadError — the project switch
        // completes (file explorer works, just no live change events).
        expect(useFileExplorerStore.getState().rootLoadError).toBeNull()
      } finally {
        tauriRef.current = prev
        mockApi.filesystem.setWatchRoots.mockResolvedValue({ success: true })
      }
    }, 15_000)

    // The group branch used to register no root at all: it released the tracked
    // one and returned, leaving the explorer's own per-directory registrations
    // as the only thing watching. Every project in the group is a root now.
    it('registers every project in an active group as a watch root', async () => {
      const projects = [
        createProject('a', '/workspace/a', 'blue'),
        createProject('b', '/workspace/b', 'green')
      ]
      mockUseProjects.mockReturnValue(projects)
      mockUseTerminals.mockReturnValue([])
      mockUseAllTerminals.mockReturnValue([])
      mockUseActiveTerminal.mockReturnValue(null)
      mockUseActiveTerminalId.mockReturnValue('')
      mockUseActiveProject.mockReturnValue(projects[0])
      mockUseActiveProjectId.mockReturnValue('a')
      projectStoreRef.current = {
        groups: [{ id: 'group-1', name: 'G', projectIds: ['a', 'b'] }],
        activeGroupId: 'group-1'
      }

      try {
        // Explicitly the project route: the default entry is a conversation
        // route, where the watched root is the conversation's workspace cwd.
        renderWithRouter(['/'])

        await waitFor(() => {
          expect(mockApi.filesystem.setWatchRoots).toHaveBeenCalledWith([
            '/workspace/a',
            '/workspace/b'
          ])
        })
      } finally {
        projectStoreRef.current = { groups: [], activeGroupId: null }
      }
    })

    // The tree and the watched set decide scope separately, and they disagreed:
    // the tree asks `startsWith('/c/')`, the watcher asked
    // `isConversationAreaPath`, which also matches `/conversations`. On the
    // conversation LIST route the tree therefore showed the active project while
    // the host was told to watch the conversation cwd — nothing, with no
    // conversation open. Live refresh, git status and external-edit reloads all
    // went quiet there.
    it('watches the active project on the conversation list route, where the tree shows it', async () => {
      const projects = [createProject('a', '/workspace/a', 'blue')]
      mockUseProjects.mockReturnValue(projects)
      mockUseTerminals.mockReturnValue([])
      mockUseAllTerminals.mockReturnValue([])
      mockUseActiveTerminal.mockReturnValue(null)
      mockUseActiveTerminalId.mockReturnValue('')
      mockUseActiveProject.mockReturnValue(projects[0])
      mockUseActiveProjectId.mockReturnValue('a')
      mockApi.filesystem.setWatchRoots.mockClear()

      renderWithRouter(['/conversations'])

      // The generous budget matches its neighbours in this block: the whole
      // layout mounts here, and the default 1s waitFor flakes under a loaded
      // full-suite run.
      await waitFor(
        () => {
          expect(mockApi.filesystem.setWatchRoots).toHaveBeenCalled()
        },
        { timeout: 10000 }
      )
      // Every root set this route asks for is the project's — never the empty
      // set a conversation-scoped reading produces with no conversation open.
      for (const [roots] of mockApi.filesystem.setWatchRoots.mock.calls) {
        expect(roots).toEqual(['/workspace/a'])
      }
    }, 15_000)
  })
})

// After an update restart the pane layout comes back before the project's
// terminals are re-adopted from Core. Opening a terminal for the "empty"
// project in that window raced the restore, and autosave then wrote the new
// terminal over the record of the PTY still running an agent.
describe('WorkspaceLayout - project terminal after a workspace restore', () => {
  let onWorkspaceRestored: (projectId: string) => void = () => undefined

  beforeEach(() => {
    const project = createProject('a', '/workspace/a', 'blue')
    mockUseProjects.mockReturnValue([project])
    mockUseActiveProject.mockReturnValue(project)
    mockUseActiveProjectId.mockReturnValue('a')
    vi.mocked(useProjectStore.getState).mockReturnValue({
      projects: [project],
      activeProjectId: 'a',
      groups: [],
      activeGroupId: null,
      isLoaded: true,
      isWorktreeOperationLocked: false,
      removeWorktree: vi.fn(),
      updateProject: vi.fn()
    } as unknown as ReturnType<typeof useProjectStore.getState>)
    mockApi.terminal.spawn.mockClear()
    mockIsProjectTerminalRestoreInProgress.mockReset()
    mockIsProjectTerminalRestoreInProgress.mockReturnValue(false)
    vi.mocked(subscribeProjectWorkspaceRestored).mockImplementation((listener) => {
      onWorkspaceRestored = listener
      return () => undefined
    })
  })

  it('opens a terminal for a project with none once nothing is being restored', async () => {
    renderWithRouter(['/'])

    act(() => onWorkspaceRestored('a'))

    await waitFor(() => expect(mockApi.terminal.spawn).toHaveBeenCalled())
  })

  it('leaves the project alone while its terminals are still being restored', async () => {
    mockIsProjectTerminalRestoreInProgress.mockImplementation((projectId) => projectId === 'a')
    renderWithRouter(['/'])

    act(() => onWorkspaceRestored('a'))

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(mockIsProjectTerminalRestoreInProgress).toHaveBeenCalledWith('a')
    expect(mockApi.terminal.spawn).not.toHaveBeenCalled()
  })
})

describe('WorkspaceLayout - conversation area navigation', () => {
  afterEach(() => {
    useWorkspaceStore.getState().resetLayout()
    vi.mocked(restoreProjectWorkspace).mockReset()
    vi.mocked(restoreProjectWorkspace).mockResolvedValue(false)
    vi.mocked(persistState).mockReset()
  })

  function setupActiveProject(): void {
    const projects = [createProject('a', '/workspace/a', 'blue')]
    mockUseProjects.mockReturnValue(projects)
    mockUseActiveProject.mockReturnValue(projects[0])
    mockUseActiveProjectId.mockReturnValue('a')
  }

  it('does not restore the project workspace when leaving an open chat for the conversation list', async () => {
    setupActiveProject()
    const navigateRef: MutableRefObject<((to: string) => void) | null> = { current: null }
    vi.mocked(restoreProjectWorkspace).mockClear()

    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/c/018f7a1c-1b4d-7c8a-9f01-0123456789ab']}>
          <WorkspaceLayoutWithNavigate navigateRef={navigateRef} />
        </MemoryRouter>
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(navigateRef.current).not.toBeNull()
    })

    act(() => {
      navigateRef.current?.('/conversations')
    })

    await waitFor(() => {
      expect(vi.mocked(restoreProjectWorkspace)).not.toHaveBeenCalled()
    })
  })

  it('restores the project workspace only when leaving the conversation area for projects', async () => {
    setupActiveProject()
    const terminal = {
      id: 'terminal-a',
      projectId: 'a',
      name: 'zsh',
      shell: 'zsh',
      ptyId: 'pty-a',
      viewState: 'open',
      healthStatus: 'running'
    } as Terminal
    mockUseTerminals.mockReturnValue([terminal])
    mockUseAllTerminals.mockReturnValue([terminal])
    useWorkspaceStore.getState().addTerminalTab('terminal-a')
    const navigateRef: MutableRefObject<((to: string) => void) | null> = { current: null }
    vi.mocked(restoreProjectWorkspace).mockReset()
    vi.mocked(restoreProjectWorkspace).mockResolvedValue(true)

    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/c/018f7a1c-1b4d-7c8a-9f01-0123456789ab']}>
          <WorkspaceLayoutWithNavigate navigateRef={navigateRef} />
        </MemoryRouter>
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(navigateRef.current).not.toBeNull()
    })

    act(() => {
      navigateRef.current?.('/')
    })

    await waitFor(() => {
      expect(vi.mocked(restoreProjectWorkspace)).toHaveBeenCalledWith('a')
    })
  })

  it('persists the project layout when entering the conversation list from the project workspace', async () => {
    setupActiveProject()
    const navigateRef: MutableRefObject<((to: string) => void) | null> = { current: null }
    vi.mocked(persistState).mockClear()

    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/']}>
          <WorkspaceLayoutWithNavigate navigateRef={navigateRef} />
        </MemoryRouter>
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(navigateRef.current).not.toBeNull()
    })

    act(() => {
      navigateRef.current?.('/conversations')
    })

    await waitFor(() => {
      expect(vi.mocked(persistState)).toHaveBeenCalledWith('a')
    })
  })
})

describe('WorkspaceLayout - quick terminal file tree', () => {
  const quickTerminalCwd = '/Users/qs/Documents/Se/terminals/2026/10/08/qt-1'

  beforeEach(() => {
    const project = createProject('a', '/workspace/a', 'blue')
    mockUseProjects.mockReturnValue([project])
    mockUseActiveProject.mockReturnValue(project)
    mockUseActiveProjectId.mockReturnValue('a')
    useQuickTerminalStore.setState({
      loaded: true,
      records: [
        {
          schemaVersion: 1,
          id: 'qt-1',
          target: { kind: 'workspace' },
          cwd: quickTerminalCwd,
          createdAtUtc: '2026-10-08T00:00:00Z',
          updatedAtUtc: '2026-10-08T00:00:00Z',
          origin: 'created'
        }
      ]
    })
    mockApi.filesystem.setWatchRoots.mockClear()
  })

  afterEach(() => {
    resetQuickTerminalStore()
    useFileExplorerStore.getState().setRootPath(null)
  })

  function renderAt(path: string): MutableRefObject<((to: string) => void) | null> {
    const navigateRef: MutableRefObject<((to: string) => void) | null> = { current: null }
    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={[path]}>
          <WorkspaceLayoutWithNavigate navigateRef={navigateRef} />
        </MemoryRouter>
      </TooltipProvider>
    )
    return navigateRef
  }

  function lastWatchRoots(): unknown {
    return mockApi.filesystem.setWatchRoots.mock.calls.at(-1)?.[0]
  }

  // Reported: an open quick terminal's page showed its folder in the header
  // while the explorer beside it listed the active project's files.
  it("roots the file tree and the watched set at the open quick terminal's folder", async () => {
    const navigateRef = renderAt('/')
    await waitFor(() => {
      expect(useFileExplorerStore.getState().rootPath).toBe('/workspace/a')
    })

    act(() => {
      navigateRef.current?.('/quick-terminals/qt-1')
    })

    await waitFor(() => {
      expect(useFileExplorerStore.getState().rootPath).toBe(quickTerminalCwd)
      expect(lastWatchRoots()).toEqual([quickTerminalCwd])
    })
    expect(screen.getByTestId('file-explorer-panel-fade')).toHaveClass('opacity-100')

    act(() => {
      navigateRef.current?.('/')
    })

    await waitFor(() => {
      expect(useFileExplorerStore.getState().rootPath).toBe('/workspace/a')
      expect(lastWatchRoots()).toEqual(['/workspace/a'])
    })
  })

  it('keeps the project tree on the quick terminal list, where no folder is open', async () => {
    renderAt('/quick-terminals')

    await waitFor(() => {
      expect(useFileExplorerStore.getState().rootPath).toBe('/workspace/a')
      expect(lastWatchRoots()).toEqual(['/workspace/a'])
    })
  })

  it("brings the project's expanded directories back after visiting a quick terminal", async () => {
    mockApi.filesystem.readDirectory.mockResolvedValue({ success: true, data: [] })
    const navigateRef = renderAt('/')
    await waitFor(() => {
      expect(useFileExplorerStore.getState().rootPath).toBe('/workspace/a')
    })
    useFileExplorerStore.getState().setExpandedDirs(new Set(['/workspace/a/src']))

    act(() => {
      navigateRef.current?.('/quick-terminals/qt-1')
    })
    await waitFor(() => {
      expect(useFileExplorerStore.getState().rootPath).toBe(quickTerminalCwd)
    })
    // Persistence keeps saving the project's own set while the tree is away.
    expect([...(useFileExplorerStore.getState().setAsideExpandedDirs ?? [])]).toEqual([
      '/workspace/a/src'
    ])

    act(() => {
      navigateRef.current?.('/')
    })

    await waitFor(() => {
      expect(useFileExplorerStore.getState().expandedDirs.has('/workspace/a/src')).toBe(true)
    })
    expect(useFileExplorerStore.getState().setAsideExpandedDirs).toBeNull()
  })
})

describe('WorkspaceLayout - quick terminal switcher bar', () => {
  beforeEach(() => {
    mockUseTerminals.mockReturnValue([
      { id: 't1', name: 'build', projectId: 'a', shell: 'bash', ptyId: 'pty-t1' },
      { id: 'tq', name: 'scratch', quickTerminalId: 'qt-1', shell: 'zsh', ptyId: 'pty-tq' }
    ])
    mockUseActiveTerminalId.mockReturnValue('t1')
  })

  function renderAt(path: string): void {
    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={[path]}>
          <WorkspaceLayout />
        </MemoryRouter>
      </TooltipProvider>
    )
  }

  // Reported: an open quick terminal had no bar, so going back to a project
  // meant a detour through the activity rail.
  it('shows the bar on an open quick terminal, with its chip marked', () => {
    renderAt('/quick-terminals/qt-1')

    expect(screen.getByRole('tab', { name: /scratch/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /^a/ })).toHaveAttribute('aria-selected', 'false')
  })

  it('shows the bar on the quick terminal list, which is the same page', () => {
    renderAt('/quick-terminals')

    expect(screen.getByRole('tab', { name: /scratch/ })).toBeInTheDocument()
  })

  it('keeps the bar off other non-workspace pages', () => {
    renderAt('/terminals')

    expect(screen.queryByRole('tab', { name: /scratch/ })).not.toBeInTheDocument()
  })
})

describe('WorkspaceLayout panel fade structure', () => {
  it('wraps the project sidebar and file explorer in opacity-only fades', () => {
    const project = createProject('a', '/workspace/a', 'blue')
    mockUseProjects.mockReturnValue([project])
    mockUseActiveProject.mockReturnValue(project)
    mockUseActiveProjectId.mockReturnValue('a')

    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/']}>
          <WorkspaceLayout />
        </MemoryRouter>
      </TooltipProvider>
    )

    const sidebar = screen.getByTestId('sidebar-panel-fade')
    const explorer = screen.getByTestId('file-explorer-panel-fade')
    expect(sidebar).toHaveClass('duration-150', 'overflow-hidden', 'opacity-100')
    expect(explorer).toHaveClass('duration-150', 'overflow-hidden', 'opacity-100')
    expect(sidebar.className).not.toMatch(/scale-/)
    expect(explorer.className).not.toMatch(/scale-/)
    expect(screen.getByTestId('file-explorer')).toBeInTheDocument()
  })

  it('unmounts faded rails after the visibility store turns them off', async () => {
    const project = createProject('a', '/workspace/a', 'blue')
    mockUseProjects.mockReturnValue([project])
    mockUseActiveProject.mockReturnValue(project)
    mockUseActiveProjectId.mockReturnValue('a')

    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/']}>
          <WorkspaceLayout />
        </MemoryRouter>
      </TooltipProvider>
    )

    expect(screen.getByTestId('sidebar-panel-fade')).toBeInTheDocument()
    expect(screen.getByTestId('file-explorer-panel-fade')).toBeInTheDocument()

    act(() => {
      useSidebarStore.setState({ isVisible: false })
      useFileExplorerStore.setState({ isVisible: false })
    })

    await waitFor(() => {
      expect(screen.queryByTestId('sidebar-panel-fade')).not.toBeInTheDocument()
      expect(screen.queryByTestId('file-explorer-panel-fade')).not.toBeInTheDocument()
    })
  })

  it('preserves hidden file explorer state when selecting another project instead of forcing it open', async () => {
    const projectA = createProject('a', '/workspace/a', 'blue')
    const projectB = createProject('b', '/workspace/b', 'green')
    const selectProject = vi.fn()
    mockUseProjectActions.mockReturnValue({
      selectProject,
      addProject: vi.fn(),
      updateProject: vi.fn(),
      deleteProject: vi.fn(),
      archiveProject: vi.fn(),
      restoreProject: vi.fn(),
      reorderProjects: vi.fn()
    })
    mockUseProjects.mockReturnValue([projectA, projectB])
    mockUseActiveProject.mockReturnValue(projectA)
    mockUseActiveProjectId.mockReturnValue('a')
    useFileExplorerStore.setState({ isVisible: false })

    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/']}>
          <WorkspaceLayout />
        </MemoryRouter>
      </TooltipProvider>
    )

    expect(screen.queryByTestId('file-explorer-panel-fade')).not.toBeInTheDocument()

    // Select project B in the sidebar -> must NOT forcibly open the hidden file explorer.
    fireEvent.click(screen.getByText(projectB.name))

    await waitFor(() => {
      expect(selectProject).toHaveBeenCalledWith('b')
    })
    expect(useFileExplorerStore.getState().isVisible).toBe(false)
    expect(screen.queryByTestId('file-explorer-panel-fade')).not.toBeInTheDocument()
  })
})
