import { LEGACY } from '@shared/brand'
import type { DetectedShells } from '@shared/types/ipc.types'
import {
  Activity,
  AlertCircle,
  Bot,
  CheckCircle2,
  Clipboard,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  HardDriveDownload,
  Keyboard,
  Monitor,
  Palette,
  RotateCcw,
  Search,
  ShieldCheck,
  Sliders,
  Terminal,
  Webhook,
  X
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { KeybindingSchemePicker } from '@/components/KeybindingSchemePicker'
import {
  SHORTCUT_CATEGORIES,
  type ShortcutCategoryId,
  ShortcutRecorder,
  shortcutCategory
} from '@/components/ShortcutRecorder'
import { AcpAgentsSettings } from '@/components/settings/AcpAgentsSettings'
import { AgentHookSessionsPanel } from '@/components/settings/AgentHookSessionsPanel'
import { AgentHooksSettings } from '@/components/settings/AgentHooksSettings'
import { CliResumeDefaultsSettings } from '@/components/settings/CliResumeDefaultsSettings'
import { CoreRuntimeSettings } from '@/components/settings/CoreRuntimeSettings'
import { DataMigrationSettings } from '@/components/settings/DataMigrationSettings'
import { MacosPermissionsSettings } from '@/components/settings/MacosPermissionsSettings'
import { OpenInAndLinksSettings } from '@/components/settings/OpenInAndLinksSettings'
import { RemoteAccessCenter } from '@/components/settings/RemoteAccessCenter'
import { SettingsGroup, SettingsRow } from '@/components/settings/SettingsGroup'
import {
  type SettingsCategory,
  SettingsDivider,
  SettingsLayout,
  SettingsSection
} from '@/components/settings/SettingsLayout'
import { UpdateComponentDiff } from '@/components/settings/UpdateComponentDiff'
import { WorkspaceOpsSettings } from '@/components/settings/WorkspaceOpsSettings'
import { useResetAppSettings, useUpdateAppSetting } from '@/hooks/use-app-settings'
import {
  useResetAllShortcuts,
  useResetShortcut,
  useUpdateShortcut
} from '@/hooks/use-keyboard-shortcuts'
import { formatDateTime, formatNumber } from '@/i18n/format'
import { acpApi, logApi, shellApi, terminalApi } from '@/lib/api'
import { availableColors, getColorClasses } from '@/lib/colors'
import { scheduleAllDirtyAutoSaves } from '@/lib/editor-auto-save'
import { requestConfirm } from '@/lib/in-app-confirm'
import { logFrontendError } from '@/lib/log-api'
import { isMac } from '@/lib/platform'
import { normalizeRemoteAccessSection } from '@/lib/remote-access-navigation'
import { isSettingsCategoryAvailable } from '@/lib/settings-categories'
import type { SettingsSearchEntry } from '@/lib/settings-search'
import { isTauriContext } from '@/lib/tauri-runtime'
import { hasActiveTerminalSessions } from '@/lib/tauri-safe-update'
import { isAurUpdateMode } from '@/lib/tauri-updater-api'
import {
  buildComponentDiff,
  fetchComponentRuntimeIdentities,
  forcedUpdateCasualties
} from '@/lib/update-component-diff'
import {
  buildUpdateInstallConfirmation,
  getUpdateImpactLines,
  presentPendingUpdate,
  translateUpdateCopy
} from '@/lib/updater-status'
import { cn } from '@/lib/utils'
import { type SystemHotkeyConflict, worktreeOpsApi } from '@/lib/worktree-ops-api'
import {
  useAcpFirstPromptWarmup,
  useAcpPreferLocalNpmInstall,
  useAcpPrewarm,
  useAcpSessionNewTimeout,
  useAcpSessionReopenTimeout,
  useAcpTurnIdleTimeout,
  useAcpTurnTimeout,
  useConfirmTerminalClose,
  useConfirmTerminalTerminate,
  useDefaultProjectColor,
  useDefaultShell,
  useEditorAutoSave,
  useEditorAutoSaveDelayMs,
  useExternalFileDefaultProjectId,
  useExternalFileOpenTarget,
  useLogRetentionDays,
  useMaxTerminalsPerProject,
  useOrphanDetectionEnabled,
  useOrphanDetectionTimeout,
  useResumeAgentSessionsOnRestore,
  useSidebarFontSize,
  useTerminalBufferSize,
  useTerminalFileOpenTarget,
  useTerminalFontFamily,
  useTerminalFontSize,
  useTerminalImages,
  useTerminalRenderer,
  useTerminalScreenReaderMode,
  useTerminalSymbolFontFamily,
  useTerminalUrlOpenMode,
  useUiContrast,
  useUiLanguage,
  useUiZoomLevel
} from '@/stores/app-settings-store'
import {
  detectShortcutConflicts,
  formatKeyForDisplay,
  useKeyboardShortcutsStore
} from '@/stores/keyboard-shortcuts-store'
import { useProjectStore } from '@/stores/project-store'
import { useUpdaterActions, useUpdaterState } from '@/stores/updater-store'
import type { ProjectColor } from '@/types/project'
import {
  ACP_FIRST_PROMPT_WARMUP_OPTIONS,
  ACP_SESSION_NEW_TIMEOUT_OPTIONS,
  ACP_SESSION_REOPEN_TIMEOUT_OPTIONS,
  ACP_TURN_IDLE_TIMEOUT_OPTIONS,
  ACP_TURN_TIMEOUT_OPTIONS,
  BUFFER_SIZE_OPTIONS,
  DEFAULT_APP_SETTINGS,
  type DocumentOpenTarget,
  EDITOR_AUTO_SAVE_DELAY_OPTIONS,
  FONT_FAMILY_OPTIONS,
  type KeyboardShortcut,
  LOG_RETENTION_OPTIONS,
  MAX_TERMINALS_OPTIONS,
  normalizeTerminalUrlOpenMode,
  ORPHAN_TIMEOUT_OPTIONS,
  SIDEBAR_FONT_SIZE_DEFAULT,
  SIDEBAR_FONT_SIZE_MAX,
  SIDEBAR_FONT_SIZE_MIN,
  SYMBOL_FONT_OPTIONS,
  TERMINAL_RENDERER_OPTIONS,
  TERMINAL_URL_OPEN_MODE_OPTIONS,
  type TerminalUrlOpenMode,
  UI_CONTRAST_DEFAULT,
  UI_CONTRAST_MAX,
  UI_CONTRAST_MIN,
  UI_ZOOM_DEFAULT,
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  UI_ZOOM_STEP,
  type UiLanguagePreference
} from '@/types/settings'

const APP_PREF_CATEGORY_DEFS = [
  { id: 'appearance', labelKey: 'categories.appearance', icon: <Palette size={16} /> },
  { id: 'shell', labelKey: 'categories.shell', icon: <Terminal size={16} /> },
  { id: 'behavior', labelKey: 'categories.behavior', icon: <Sliders size={16} /> },
  {
    id: 'open-in-links',
    labelKey: 'categories.openInLinks',
    defaultLabel: 'Open In & Links',
    icon: <ExternalLink size={16} />
  },
  {
    id: 'project-defaults',
    labelKey: 'categories.projectDefaults',
    icon: <Monitor size={16} />
  },
  { id: 'ai-agents', labelKey: 'categories.aiAgents', icon: <Bot size={16} /> },
  { id: 'agent-hooks', labelKey: 'categories.hooks', icon: <Webhook size={16} /> },
  {
    id: 'workspace-ops',
    labelKey: 'categories.workspaceOps',
    defaultLabel: 'Usage & Ops',
    icon: <Activity size={16} />
  },
  { id: 'remote-access', labelKey: 'categories.remoteAccess', icon: <Monitor size={16} /> },
  { id: 'shortcuts', labelKey: 'categories.shortcuts', icon: <Keyboard size={16} /> },
  { id: 'updates', labelKey: 'categories.updates', icon: <Download size={16} /> },
  // Desktop-only; same filtering.
  { id: 'runtime', labelKey: 'categories.runtime', icon: <Activity size={16} /> },
  // macOS-only; filtered out of the sidebar and the search index below.
  { id: 'privacy', labelKey: 'categories.privacy', icon: <ShieldCheck size={16} /> },
  // Desktop-only; same filtering.
  {
    id: 'data-migration',
    labelKey: 'categories.dataMigration',
    icon: <HardDriveDownload size={16} />
  },
  { id: 'diagnostics', labelKey: 'categories.diagnostics', icon: <FileText size={16} /> },
  { id: 'reset', labelKey: 'categories.reset', icon: <RotateCcw size={16} /> }
] as const

const APP_PREF_SEARCH_DEFS = [
  {
    categoryId: 'appearance',
    labelKey: 'appearance.fontFamily',
    descriptionKey: 'appearance.fontFamilyHint',
    keywords: ['typeface', 'monospace']
  },
  {
    categoryId: 'appearance',
    labelKey: 'appearance.symbolFont',
    descriptionKey: 'appearance.symbolFontHint',
    keywords: ['nerd font', 'glyph', 'icons', 'symbols']
  },
  {
    categoryId: 'appearance',
    labelKey: 'appearance.fontSizeLabel',
    descriptionKey: 'appearance.fontSizeHint',
    keywords: ['text size', 'zoom']
  },
  {
    categoryId: 'appearance',
    labelKey: 'appearance.uiZoom',
    descriptionKey: 'appearance.zoomHint',
    keywords: ['ui zoom', 'zoom', 'interface scale', 'window zoom', 'magnify']
  },
  {
    categoryId: 'appearance',
    labelKey: 'appearance.sidebarFontSize',
    descriptionKey: 'appearance.sidebarFontSizeHint',
    keywords: ['sidebar', 'file tree', 'project list', 'text size', 'font size']
  },
  {
    categoryId: 'appearance',
    labelKey: 'appearance.uiContrast',
    descriptionKey: 'appearance.uiContrastHint',
    keywords: ['contrast', 'readability', 'dim', 'brightness', 'accessibility']
  },
  {
    categoryId: 'appearance',
    labelKey: 'appearance.bufferSize',
    descriptionKey: 'appearance.bufferHint',
    keywords: ['history', 'lines', 'memory']
  },
  {
    categoryId: 'appearance',
    labelKey: 'appearance.maxTerminals',
    descriptionKey: 'appearance.maxTerminalsHint',
    keywords: ['tabs', 'limit']
  },
  {
    categoryId: 'appearance',
    labelKey: 'appearance.renderer',
    descriptionKey: 'appearance.rendererHint',
    keywords: ['webgl', 'dom', 'gpu']
  },
  {
    categoryId: 'appearance',
    labelKey: 'appearance.screenReader',
    descriptionKey: 'appearance.screenReaderHint',
    keywords: ['accessibility', 'screen reader', 'voiceover', 'nvda']
  },
  {
    categoryId: 'shell',
    labelKey: 'categories.shell',
    descriptionKey: 'shell.description',
    keywords: ['bash', 'zsh', 'powershell', 'fish']
  },
  {
    categoryId: 'behavior',
    labelKey: 'behavior.openLinks',
    descriptionKey: 'behavior.openLinksHint',
    keywords: ['url', 'links', 'browser']
  },
  {
    categoryId: 'behavior',
    labelKey: 'behavior.resumeAgentSessions',
    descriptionKey: 'behavior.resumeAgentSessionsHint',
    keywords: ['resume', 'restore', 'claude', 'codex', 'pi', 'qin-code', 'agent']
  },
  {
    categoryId: 'behavior',
    labelKey: 'behavior.orphanDetection',
    descriptionKey: 'behavior.orphanDetectionHint',
    keywords: ['cleanup', 'inactive', 'timeout']
  },
  {
    categoryId: 'behavior',
    labelKey: 'behavior.cleanupTimeout',
    descriptionKey: 'behavior.cleanupTimeoutHint',
    keywords: ['orphan', 'inactive']
  },
  {
    categoryId: 'behavior',
    labelKey: 'behavior.autoSave',
    descriptionKey: 'behavior.autoSaveHint',
    keywords: ['editor', 'autosave', 'auto save', 'save']
  },
  {
    categoryId: 'behavior',
    labelKey: 'behavior.autoSaveDelay',
    descriptionKey: 'behavior.autoSaveDelayHint',
    keywords: ['editor', 'autosave', 'delay', 'timeout']
  },
  {
    categoryId: 'behavior',
    labelKey: 'behavior.documentOpen',
    descriptionKey: 'behavior.externalFileOpenTargetHint',
    keywords: ['external file', 'finder', 'open with', 'floating', 'preview', 'project']
  },
  {
    categoryId: 'behavior',
    labelKey: 'behavior.terminalFileOpenTarget',
    descriptionKey: 'behavior.terminalFileOpenTargetHint',
    keywords: ['terminal', 'chat', 'file link', 'floating', 'preview']
  },
  {
    categoryId: 'project-defaults',
    labelKey: 'projectDefaults.color',
    descriptionKey: 'projectDefaults.colorHint',
    keywords: ['theme', 'appearance']
  },
  {
    categoryId: 'ai-agents',
    labelKey: 'categories.aiAgents',
    descriptionKey: 'aiAgents.description',
    keywords: ['acp', 'agent', 'coding assistant']
  },
  {
    categoryId: 'ai-agents',
    labelKey: 'aiAgents.preferLocalNpmInstall',
    descriptionKey: 'aiAgents.preferLocalNpmInstallHint',
    keywords: ['npx', 'npm', 'local install', 'codex', 'claude']
  },
  {
    categoryId: 'ai-agents',
    labelKey: 'aiAgents.prewarm',
    descriptionKey: 'aiAgents.prewarmHint',
    keywords: ['prewarm', 'warm', 'startup', 'process', 'memory', 'claude']
  },
  {
    categoryId: 'ai-agents',
    labelKey: 'aiAgents.turnTimeout',
    descriptionKey: 'aiAgents.turnTimeoutHint',
    keywords: ['acp', 'timeout', 'turn', 'hard cap', 'unlimited', 'wedge']
  },
  {
    categoryId: 'agent-hooks',
    labelKey: 'agentHooks.title',
    descriptionKey: 'agentHooks.help',
    keywords: [
      'hook',
      'hooks',
      'agent hook',
      'adapter',
      'install',
      'uninstall',
      '集成',
      '安装',
      '卸载'
    ]
  },
  {
    categoryId: 'agent-hooks',
    labelKey: 'agentHooks.sessions.title',
    descriptionKey: 'agentHooks.sessions.help',
    keywords: ['hook', 'hooks', 'live', 'session', 'sessions', '实时', '会话']
  },
  {
    categoryId: 'remote-access',
    labelKey: 'categories.remoteAccess',
    descriptionKey: 'remoteAccess.description',
    keywords: ['tunnel', 'cloudflare', 'frp', 'remote', 'qr', 'ios']
  },
  {
    categoryId: 'open-in-links',
    labelKey: 'categories.openInLinks',
    defaultLabel: 'Open In & Links',
    descriptionKey: 'openInLinks.description',
    defaultDescription: 'External apps and terminal link click behavior',
    keywords: ['open in', 'finder', 'cursor', 'vscode', 'zed', 'ghostty', 'iterm', 'url', 'link']
  },
  {
    categoryId: 'workspace-ops',
    labelKey: 'categories.workspaceOps',
    defaultLabel: 'Usage & Ops',
    descriptionKey: 'workspaceOps.description',
    defaultDescription: 'Token usage, multi-account profiles, doctor, worktree cleanup, GitHub PR',
    keywords: [
      'usage',
      'tokens',
      'cost',
      'accounts',
      'doctor',
      'cleanup',
      'worktree',
      'github',
      'pr'
    ]
  },
  {
    categoryId: 'shortcuts',
    labelKey: 'categories.shortcuts',
    descriptionKey: 'shortcuts.description',
    keywords: [
      'hotkeys',
      'bindings',
      'keybindings',
      'terminal-first',
      'app-first',
      'mission control'
    ]
  },
  {
    categoryId: 'updates',
    labelKey: 'updates.check',
    descriptionKey: 'updates.description',
    keywords: ['version', 'upgrade']
  },
  {
    categoryId: 'updates',
    labelKey: 'updates.autoUpdate',
    descriptionKey: 'updates.autoUpdateHint',
    keywords: ['automatic', 'version']
  },
  {
    categoryId: 'updates',
    labelKey: 'updates.releaseChannel',
    descriptionKey: 'updates.releaseChannelHint',
    keywords: ['insider', 'nightly', 'stable', 'prerelease', 'beta', 'channel']
  },
  {
    categoryId: 'runtime',
    labelKey: 'categories.runtime',
    descriptionKey: 'runtime.description',
    keywords: ['core', 'process', 'pid', 'restart', 'terminal core', 'acp core', 'background']
  },
  {
    categoryId: 'privacy',
    labelKey: 'categories.privacy',
    descriptionKey: 'macosPrivacy.description',
    keywords: [
      'permission',
      'privacy',
      'tcc',
      'local network',
      'full disk access',
      'accessibility',
      'screen recording',
      'input monitoring',
      'macos'
    ]
  },
  {
    categoryId: 'data-migration',
    labelKey: 'categories.dataMigration',
    descriptionKey: 'dataMigration.description',
    keywords: [
      'migration',
      'migrate',
      'legacy',
      'previous version',
      'old data',
      'import',
      'merge',
      'keychain',
      'upgrade',
      // The pre-rename product name: a user looking for their old data will
      // search for what the app used to be called. Read from the brand module
      // rather than spelled out — this file is not one of the two allowed to
      // carry a legacy brand literal.
      LEGACY.displayName.toLowerCase()
    ]
  },
  {
    categoryId: 'diagnostics',
    labelKey: 'categories.diagnostics',
    descriptionKey: 'diagnostics.description',
    keywords: ['logs', 'export', 'troubleshoot', 'debug']
  },
  {
    categoryId: 'reset',
    labelKey: 'categories.reset',
    descriptionKey: 'reset.description',
    keywords: ['restore', 'defaults', 'clear']
  }
] as const

/**
 * Read once at module load; `isMac` is itself a module-level constant and
 * `isTauriContext()` answers from a global the shell installs before any
 * module here evaluates.
 */
const HOST = { isMac, isDesktop: isTauriContext() }

const TERMINAL_RENDERER_TRANSLATION_KEYS = {
  auto: 'options.renderer.auto',
  webgl: 'options.renderer.webgl',
  dom: 'options.renderer.dom'
} as const

export default function AppPreferences(): React.JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const query = new URLSearchParams(location.search)
  const initialSectionId = query.get('section') ?? undefined
  const remoteSection = normalizeRemoteAccessSection(query.get('remoteSection'))
  const isRemoteTabSwitch =
    typeof location.state === 'object' &&
    location.state !== null &&
    'remoteTabSwitch' in location.state &&
    Boolean((location.state as { remoteTabSwitch?: unknown }).remoteTabSwitch)
  const scrollSectionId = isRemoteTabSwitch ? undefined : initialSectionId
  const sectionRequestKey = isRemoteTabSwitch ? undefined : location.key
  const { t: tSettings } = useTranslation('settings')
  const { t: tShell } = useTranslation('shell')
  const { t: tCommon } = useTranslation('common')
  const isAurUpdater = isAurUpdateMode()
  // The privacy section reports macOS TCC grants and has no counterpart on
  // Windows or Linux. Filtered out of the sidebar *and* the search index so it
  // cannot be reached by a search that scrolls to a section that isn't rendered.
  const categories = useMemo<SettingsCategory[]>(
    () =>
      APP_PREF_CATEGORY_DEFS.filter((category) =>
        isSettingsCategoryAvailable(category.id, HOST)
      ).map((category) => ({
        id: category.id,
        icon: category.icon,
        label:
          'defaultLabel' in category
            ? tSettings(category.labelKey, { defaultValue: category.defaultLabel })
            : tSettings(category.labelKey)
      })),
    [tSettings]
  )
  const searchIndex = useMemo<SettingsSearchEntry[]>(
    () =>
      APP_PREF_SEARCH_DEFS.filter((entry) =>
        isSettingsCategoryAvailable(entry.categoryId, HOST)
      ).map((entry) => ({
        categoryId: entry.categoryId,
        keywords: [...entry.keywords],
        label:
          'defaultLabel' in entry
            ? tSettings(entry.labelKey, { defaultValue: entry.defaultLabel })
            : tSettings(entry.labelKey),
        description:
          'defaultDescription' in entry
            ? tSettings(entry.descriptionKey, { defaultValue: entry.defaultDescription })
            : tSettings(entry.descriptionKey)
      })),
    [tSettings]
  )

  const formatDurationOption = (seconds: number): string => {
    if (seconds >= 31536000 && seconds % 31536000 === 0) {
      return tSettings('options.years', { count: seconds / 31536000 })
    }
    if (seconds >= 3600 && seconds % 3600 === 0) {
      return tSettings('options.hours', { count: seconds / 3600 })
    }
    if (seconds >= 60 && seconds % 60 === 0) {
      return tSettings('options.minutes', { count: seconds / 60 })
    }
    return tSettings('options.seconds', { count: seconds })
  }

  const formatEditorDelayOption = (milliseconds: number): string =>
    milliseconds === 500
      ? tSettings('options.halfSecond')
      : tSettings('options.seconds', { count: milliseconds / 1000 })
  const fontFamily = useTerminalFontFamily()
  const symbolFontFamily = useTerminalSymbolFontFamily()
  const fontSize = useTerminalFontSize()
  const uiZoomLevel = useUiZoomLevel()
  const sidebarFontSize = useSidebarFontSize()
  const uiContrast = useUiContrast()
  const languagePreference = useUiLanguage()
  const bufferSize = useTerminalBufferSize()
  const terminalRenderer = useTerminalRenderer()
  const terminalScreenReaderMode = useTerminalScreenReaderMode()
  const terminalImages = useTerminalImages()
  const defaultShell = useDefaultShell()
  const defaultProjectColor = useDefaultProjectColor() as ProjectColor
  const maxTerminals = useMaxTerminalsPerProject()
  const orphanDetectionEnabled = useOrphanDetectionEnabled()
  const orphanDetectionTimeout = useOrphanDetectionTimeout()
  const logRetentionDays = useLogRetentionDays()
  const confirmTerminalClose = useConfirmTerminalClose()
  const resumeAgentSessionsOnRestore = useResumeAgentSessionsOnRestore()
  const confirmTerminalTerminate = useConfirmTerminalTerminate()
  const terminalUrlOpenMode = useTerminalUrlOpenMode()
  const acpTurnTimeoutSecs = useAcpTurnTimeout()
  const editorAutoSave = useEditorAutoSave()
  const editorAutoSaveDelayMs = useEditorAutoSaveDelayMs()
  const acpTurnIdleTimeoutSecs = useAcpTurnIdleTimeout()
  const acpSessionNewTimeoutSecs = useAcpSessionNewTimeout()
  const acpSessionReopenTimeoutSecs = useAcpSessionReopenTimeout()
  const acpFirstPromptWarmupSecs = useAcpFirstPromptWarmup()
  const acpPreferLocalNpmInstall = useAcpPreferLocalNpmInstall()
  const acpPrewarm = useAcpPrewarm()
  const externalFileDefaultProjectId = useExternalFileDefaultProjectId()
  const externalFileOpenTarget = useExternalFileOpenTarget()
  const terminalFileOpenTarget = useTerminalFileOpenTarget()
  const projects = useProjectStore((state) => state.projects)
  const updateSetting = useUpdateAppSetting()
  const resetSettings = useResetAppSettings()

  const [availableShells, setAvailableShells] = useState<DetectedShells | null>(null)
  const [isResetDialogOpen, setIsResetDialogOpen] = useState(false)
  const [isResetShortcutsDialogOpen, setIsResetShortcutsDialogOpen] = useState(false)
  const [shortcutQuery, setShortcutQuery] = useState('')

  // Keyboard shortcuts
  const shortcuts = useKeyboardShortcutsStore((state) => state.shortcuts)
  const terminalShortcutPolicy = useKeyboardShortcutsStore((state) => state.terminalShortcutPolicy)
  const setTerminalShortcutPolicy = useKeyboardShortcutsStore(
    (state) => state.setTerminalShortcutPolicy
  )
  const pluginShortcuts = useKeyboardShortcutsStore((state) => state.pluginShortcuts) ?? {}
  const pluginConflicts = useKeyboardShortcutsStore((state) => state.pluginConflicts) ?? {}
  const [systemHotkeyConflicts, setSystemHotkeyConflicts] = useState<SystemHotkeyConflict[]>([])

  useEffect(() => {
    let active = true
    void worktreeOpsApi
      .scanSystemHotkeys()
      .then((result) => {
        if (!active || !result.success || !Array.isArray(result.data)) return
        setSystemHotkeyConflicts(result.data.filter((conflict) => conflict.enabled))
      })
      .catch(() => {
        // Non-macOS or unavailable backend; leave conflict list empty.
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!location.hash) return
    const targetId = location.hash.slice(1)
    if (!targetId) return
    const element = document.getElementById(targetId)
    element?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [location.hash])
  const shortcutConflicts = useMemo(
    () => ({ ...detectShortcutConflicts(shortcuts), ...pluginConflicts }),
    [shortcuts, pluginConflicts]
  )
  const shortcutGroups = useMemo(() => {
    const query = shortcutQuery.trim().toLowerCase()
    const groups = new Map<ShortcutCategoryId, KeyboardShortcut[]>()
    for (const category of SHORTCUT_CATEGORIES) groups.set(category, [])
    for (const stored of Object.values(shortcuts)) {
      const plugin = pluginShortcuts[stored.id]
      const shortcut: KeyboardShortcut = plugin
        ? {
            ...stored,
            label: `${stored.label} — ${plugin.pluginName}`,
            description: `${plugin.pluginId} · ${plugin.bindingId}`
          }
        : stored
      if (query) {
        const label = tShell(`shortcuts.items.${shortcut.id}.label`, {
          defaultValue: shortcut.label
        })
        const description = tShell(`shortcuts.items.${shortcut.id}.description`, {
          defaultValue: shortcut.description
        })
        const activeKey = shortcut.customKey ?? shortcut.defaultKey
        const haystack = [
          label,
          description,
          shortcut.id,
          activeKey,
          shortcut.defaultKey,
          formatKeyForDisplay(activeKey)
        ]
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(query)) continue
      }
      groups.get(shortcutCategory(shortcut))?.push(shortcut)
    }
    return SHORTCUT_CATEGORIES.map((category) => ({
      category,
      items: groups.get(category) ?? []
    })).filter((group) => group.items.length > 0)
  }, [pluginShortcuts, shortcutQuery, shortcuts, tShell])
  const updateShortcut = useUpdateShortcut()
  const resetShortcut = useResetShortcut()
  const resetAllShortcuts = useResetAllShortcuts()

  // Updater state
  const {
    isChecking,
    updateAvailable,
    downloaded,
    version,
    lastChecked,
    autoUpdateEnabled,
    skippedVersion,
    error: updateError,
    isManualUpdateMode,
    updateChannel,
    componentPolicy,
    pendingUpdatePlan,
    isDownloading,
    isPreparingDownload,
    downloadProgress
  } = useUpdaterState()
  const {
    checkForUpdates,
    downloadUpdate,
    installAndRestart,
    forceInstallAndRestart,
    setAutoUpdateEnabled,
    setUpdateChannel
  } = useUpdaterActions()
  const [isInstallingUpdate, setIsInstallingUpdate] = useState(false)
  const pendingUpdate = presentPendingUpdate(pendingUpdatePlan, translateUpdateCopy)
  // The two ways to install are shown from the moment an update is found, not
  // only once it is downloaded: the choice is the point of the section. Both
  // stay disabled until the download finishes; nothing restarts on its own.
  const showInstallChoices = (updateAvailable || downloaded) && !isManualUpdateMode && !isAurUpdater

  const handleSafeInstallAndRestart = async (): Promise<void> => {
    if (!downloaded || isInstallingUpdate) return

    const activeTerminals = hasActiveTerminalSessions()
    // In-app dialog, never the native one: a native NSAlert sheet self-deadlocks
    // the macOS main thread while tao holds its event-loop mutex.
    const confirmed = await requestConfirm({
      title: tShell('updates.safeInstallTitle'),
      message: buildUpdateInstallConfirmation({
        policy: componentPolicy,
        hasActiveTerminalSessions: activeTerminals,
        version: version ?? '',
        translate: translateUpdateCopy
      }),
      confirmLabel: tShell('updates.safeInstallRestart'),
      cancelLabel: tShell('updates.notNow')
    })
    if (!confirmed) return

    setIsInstallingUpdate(true)
    try {
      await installAndRestart()
    } finally {
      setIsInstallingUpdate(false)
    }
  }

  const handleForceInstallAndRestart = async (): Promise<void> => {
    if (!downloaded || isInstallingUpdate || !componentPolicy) return

    // Read the Cores again: the counts the user confirms must be current. An
    // unreadable Core shows "?" rather than a reassuring zero.
    let terminals = '?'
    let agents = '?'
    try {
      const casualties = forcedUpdateCasualties(
        buildComponentDiff(componentPolicy, await fetchComponentRuntimeIdentities())
      )
      terminals = String(casualties.terminals)
      agents = String(casualties.agentSessions)
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'AppPreferences.forceInstall',
        message: `code=RUNTIME_IDENTITIES_UNAVAILABLE ${error instanceof Error ? error.message : String(error)}`
      })
    }
    // Casualty counts are read before the dialog opens so the user confirms
    // current numbers. In-app danger dialog, never the native one.
    const confirmed = await requestConfirm({
      title: tShell('updates.forceInstallTitle'),
      message: tShell('updates.forceInstallConfirm', {
        version: version ?? '',
        terminals,
        agents
      }),
      confirmLabel: tShell('updates.forceInstall'),
      cancelLabel: tShell('updates.notNow'),
      variant: 'danger'
    })
    if (!confirmed) return

    setIsInstallingUpdate(true)
    try {
      await forceInstallAndRestart()
    } finally {
      setIsInstallingUpdate(false)
    }
  }

  // Load available shells
  useEffect(() => {
    async function loadShells(): Promise<void> {
      try {
        const result = await shellApi.getAvailableShells()
        if (result.success && result.data) {
          setAvailableShells(result.data)
        }
      } catch {
        // Silently fail - user will see empty dropdown with System Default option
      }
    }
    void loadShells()
  }, [])

  const handleFontFamilyChange = (value: string) => {
    updateSetting('terminalFontFamily', value)
  }

  const handleSymbolFontChange = (value: string) => {
    updateSetting('terminalSymbolFontFamily', value)
  }

  const handleFontSizeChange = (value: number) => {
    updateSetting('terminalFontSize', value)
  }

  const handleUiZoomChange = (value: number) => {
    updateSetting('uiZoomLevel', value)
  }

  const handleUiZoomReset = () => {
    updateSetting('uiZoomLevel', UI_ZOOM_DEFAULT)
  }

  const handleSidebarFontSizeChange = (value: number) => {
    updateSetting('sidebarFontSize', value)
  }

  const handleUiContrastChange = (value: number) => {
    updateSetting('uiContrast', value)
  }

  const handleLanguageChange = (value: string) => {
    if (value === 'system' || value === 'en' || value === 'zh-CN') {
      updateSetting('uiLanguage', value as UiLanguagePreference)
    }
  }

  const handleBufferSizeChange = (value: number) => {
    updateSetting('terminalBufferSize', value)
  }

  const handleRendererChange = (value: string) => {
    if (value === 'auto' || value === 'webgl' || value === 'dom') {
      updateSetting('terminalRenderer', value)
    }
  }

  const handleScreenReaderModeToggle = (enabled: boolean) => {
    updateSetting('terminalScreenReaderMode', enabled)
  }

  const handleTerminalImagesToggle = (enabled: boolean) => {
    updateSetting('terminalImages', enabled)
  }

  const handleDefaultShellChange = (value: string) => {
    updateSetting('defaultShell', value)
  }

  const handleDefaultProjectColorChange = (value: ProjectColor) => {
    updateSetting('defaultProjectColor', value)
  }

  const handleMaxTerminalsChange = (value: number) => {
    updateSetting('maxTerminalsPerProject', value)
  }

  const isTerminalUrlOpenMode = (value: string): value is TerminalUrlOpenMode =>
    TERMINAL_URL_OPEN_MODE_OPTIONS.some((option) => option.value === value)

  const handleTerminalUrlOpenModeChange = (value: string) => {
    if (!isTerminalUrlOpenMode(value)) {
      return
    }

    updateSetting('terminalUrlOpenMode', value)
  }

  const handleConfirmTerminalCloseToggle = async (enabled: boolean) => {
    await updateSetting('confirmTerminalClose', enabled)
  }

  const handleConfirmTerminalTerminateToggle = async (enabled: boolean) => {
    await updateSetting('confirmTerminalTerminate', enabled)
  }

  const handleResumeAgentSessionsToggle = async (enabled: boolean) => {
    await updateSetting('resumeAgentSessionsOnRestore', enabled)
  }

  const handleOrphanDetectionToggle = async (enabled: boolean) => {
    await updateSetting('orphanDetectionEnabled', enabled)
    // Apply to PtyManager immediately
    try {
      await terminalApi.updateOrphanDetection(enabled, orphanDetectionTimeout)
    } catch (error) {
      console.error('Failed to update orphan detection:', error)
    }
  }

  const handleLogRetentionChange = async (days: number) => {
    await updateSetting('logRetentionDays', days)
    try {
      await logApi.setLogRetentionDays(days)
    } catch (error) {
      console.error('Failed to update log retention:', error)
    }
  }

  const handleOrphanTimeoutChange = async (value: number | null) => {
    await updateSetting('orphanDetectionTimeout', value)
    // Apply to PtyManager immediately
    try {
      await terminalApi.updateOrphanDetection(orphanDetectionEnabled, value)
    } catch (error) {
      console.error('Failed to update orphan detection timeout:', error)
    }
  }

  const handleAcpTurnTimeoutChange = async (value: number | null) => {
    await updateSetting('acpTurnTimeoutSecs', value)
    // Push to the Rust core so the next turn picks up the new hard cap.
    try {
      await acpApi.setTurnTimeout(value)
    } catch (error) {
      console.error('Failed to apply ACP turn timeout:', error)
    }
  }

  const handleEditorAutoSaveToggle = async (enabled: boolean) => {
    await updateSetting('editorAutoSave', enabled)
    // Cover buffers that were already dirty when the setting was turned on.
    if (enabled) {
      scheduleAllDirtyAutoSaves()
    }
  }

  const handleEditorAutoSaveDelayChange = async (value: number) => {
    await updateSetting('editorAutoSaveDelayMs', value)
  }

  const handleExternalFileOpenTargetChange = (value: string) => {
    if (value !== 'floating' && value !== 'editor-tab') return
    void updateSetting('externalFileOpenTarget', value as DocumentOpenTarget)
  }

  const handleTerminalFileOpenTargetChange = (value: string) => {
    if (value !== 'floating' && value !== 'editor-tab') return
    void updateSetting('terminalFileOpenTarget', value as DocumentOpenTarget)
  }

  const handleExternalFileDefaultProjectChange = (value: string) => {
    void updateSetting('externalFileDefaultProjectId', value === '' ? null : value)
  }

  const handleAcpTurnIdleTimeoutChange = async (value: number | null) => {
    await updateSetting('acpTurnIdleTimeoutSecs', value)
    // Push to the Rust core so the next turn picks up the new idle window.
    try {
      await acpApi.setTurnIdleTimeout(value)
    } catch (error) {
      console.error('Failed to apply ACP turn idle timeout:', error)
    }
  }

  const handleAcpSessionNewTimeoutChange = async (value: number | null) => {
    await updateSetting('acpSessionNewTimeoutSecs', value)
    // Push to the Rust core so the next session/new picks up the new budget.
    try {
      await acpApi.setSessionNewTimeout(value)
    } catch (error) {
      console.error('Failed to apply ACP session/new timeout:', error)
    }
  }

  const handleAcpSessionReopenTimeoutChange = async (value: number | null) => {
    await updateSetting('acpSessionReopenTimeoutSecs', value)
    // Push to the Rust core so the next session/load|resume uses the new budget.
    try {
      await acpApi.setSessionReopenTimeout(value)
    } catch (error) {
      console.error('Failed to apply ACP session reopen timeout:', error)
    }
  }

  const handleAcpPreferLocalNpmInstallToggle = async (enabled: boolean) => {
    await updateSetting('acpPreferLocalNpmInstall', enabled)
    try {
      await acpApi.setPreferLocalNpmInstall(enabled)
    } catch (error) {
      console.error('Failed to apply ACP local npm install preference:', error)
    }
  }

  const handleAcpPrewarmToggle = async (enabled: boolean) => {
    await updateSetting('acpPrewarm', enabled)
  }

  const handleAcpFirstPromptWarmupChange = async (value: number | null) => {
    await updateSetting('acpFirstPromptWarmupSecs', value)
    // Push to the Rust core so the next session creation uses the new warmup
    // budget (0 disables the warmup entirely).
    try {
      await acpApi.setFirstPromptWarmupTimeout(value)
    } catch (error) {
      console.error('Failed to apply ACP first-prompt warmup timeout:', error)
    }
  }

  const handleResetConfirm = async () => {
    await resetSettings()
    await resetAllShortcuts()
    setIsResetDialogOpen(false)
  }

  const handleResetShortcutsConfirm = async () => {
    await resetAllShortcuts()
    setIsResetShortcutsDialogOpen(false)
  }

  const handleAutoUpdateToggle = async (enabled: boolean) => {
    await setAutoUpdateEnabled(enabled)
  }

  const formatLastChecked = (date: Date | null): string => {
    if (!date) return tCommon('status.never')
    return formatDateTime(date)
  }

  return (
    <>
      <main className="flex-1 flex flex-col min-w-0 h-full relative">
        {/* Header */}
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/70 bg-sidebar px-3 shadow-[inset_0_1px_0_hsl(var(--foreground)/0.025)]">
          <div className="flex min-w-0 items-baseline gap-2">
            <h1 className="truncate text-sm font-medium text-foreground">
              {tSettings('page.title')}
            </h1>
            <p className="truncate text-2xs text-muted-foreground">{tSettings('page.subtitle')}</p>
          </div>
          <button
            onClick={() => {
              navigate('/')
            }}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-secondary hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            title={tCommon('actions.close')}
            aria-label={tCommon('actions.close')}
          >
            <X size={16} />
          </button>
        </div>

        {/* Content */}
        <SettingsLayout
          categories={categories}
          searchIndex={searchIndex}
          initialSectionId={scrollSectionId}
          sectionRequestKey={sectionRequestKey}
        >
          {/* Terminal Appearance Section */}
          <SettingsSection id="appearance">
            <div className="flex items-start gap-6 border-b border-border/70 pb-6">
              <div className="w-1/3 pt-1">
                <h2 className="text-lg font-medium text-foreground">
                  {tSettings('categories.appearance')}
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings('appearance.description')}
                </p>
              </div>
              <div className="w-2/3 space-y-4">
                <div>
                  <label
                    htmlFor="ui-language"
                    className="block text-sm font-medium text-secondary-foreground mb-2"
                  >
                    {tSettings('language.title')}
                  </label>
                  <select
                    id="ui-language"
                    value={languagePreference}
                    onChange={(event) => handleLanguageChange(event.target.value)}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  >
                    <option value="system">{tSettings('language.system')}</option>
                    <option value="en">{tSettings('language.english')}</option>
                    <option value="zh-CN">{tSettings('language.simplifiedChinese')}</option>
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('language.systemHint')}
                  </p>
                </div>

                {/* UI Zoom Level (whole interface) */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="block text-sm font-medium text-secondary-foreground">
                      {tSettings('appearance.uiZoom')}
                    </label>
                    <button
                      type="button"
                      onClick={handleUiZoomReset}
                      className="text-xs text-primary hover:underline disabled:opacity-50"
                      disabled={uiZoomLevel === UI_ZOOM_DEFAULT}
                    >
                      {tSettings('appearance.resetZoom')}
                    </button>
                  </div>
                  <div className="flex items-center gap-4">
                    <input
                      type="range"
                      min={UI_ZOOM_MIN}
                      max={UI_ZOOM_MAX}
                      step={UI_ZOOM_STEP}
                      value={uiZoomLevel}
                      onChange={(e) => handleUiZoomChange(parseFloat(e.target.value))}
                      className="flex-1 h-2 bg-secondary rounded-lg appearance-none cursor-pointer accent-primary"
                    />
                    <span className="text-sm text-muted-foreground w-14 text-right">
                      {Math.round(uiZoomLevel * 100)}%
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('appearance.zoomHint')}
                  </p>
                </div>

                {/* Project list / file tree text size */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label
                      htmlFor="sidebar-font-size"
                      className="block text-sm font-medium text-secondary-foreground"
                    >
                      {tSettings('appearance.sidebarFontSize')}
                    </label>
                    <button
                      type="button"
                      onClick={() => handleSidebarFontSizeChange(SIDEBAR_FONT_SIZE_DEFAULT)}
                      className="text-xs text-primary hover:underline disabled:opacity-50"
                      disabled={sidebarFontSize === SIDEBAR_FONT_SIZE_DEFAULT}
                    >
                      {tSettings('appearance.resetToDefault')}
                    </button>
                  </div>
                  <div className="flex items-center gap-4">
                    <input
                      id="sidebar-font-size"
                      type="range"
                      min={SIDEBAR_FONT_SIZE_MIN}
                      max={SIDEBAR_FONT_SIZE_MAX}
                      step={1}
                      value={sidebarFontSize}
                      onChange={(e) => handleSidebarFontSizeChange(Number(e.target.value))}
                      className="flex-1 h-2 bg-secondary rounded-lg appearance-none cursor-pointer accent-primary"
                    />
                    <span className="text-sm text-muted-foreground w-14 text-right">
                      {sidebarFontSize}px
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('appearance.sidebarFontSizeHint')}
                  </p>
                </div>

                {/* UI text contrast */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label
                      htmlFor="ui-contrast"
                      className="block text-sm font-medium text-secondary-foreground"
                    >
                      {tSettings('appearance.uiContrast')}
                    </label>
                    <button
                      type="button"
                      onClick={() => handleUiContrastChange(UI_CONTRAST_DEFAULT)}
                      className="text-xs text-primary hover:underline disabled:opacity-50"
                      disabled={uiContrast === UI_CONTRAST_DEFAULT}
                    >
                      {tSettings('appearance.resetToDefault')}
                    </button>
                  </div>
                  <div className="flex items-center gap-4">
                    <input
                      id="ui-contrast"
                      type="range"
                      min={UI_CONTRAST_MIN}
                      max={UI_CONTRAST_MAX}
                      step={1}
                      value={uiContrast}
                      onChange={(e) => handleUiContrastChange(Number(e.target.value))}
                      className="flex-1 h-2 bg-secondary rounded-lg appearance-none cursor-pointer accent-primary"
                    />
                    <span className="text-sm text-muted-foreground w-14 text-right">
                      {uiContrast}%
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('appearance.uiContrastHint')}
                  </p>
                </div>

                {/* Font Family */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('appearance.fontFamily')}
                  </label>
                  <select
                    value={fontFamily}
                    onChange={(e) => handleFontFamilyChange(e.target.value)}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  >
                    {FONT_FAMILY_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('appearance.fontFamilyHint')}
                  </p>
                </div>

                {/* Symbol Font */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('appearance.symbolFont')}
                  </label>
                  <select
                    value={symbolFontFamily}
                    onChange={(e) => handleSymbolFontChange(e.target.value)}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  >
                    {SYMBOL_FONT_OPTIONS.map((option) => (
                      <option key={option.label} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('appearance.symbolFontHint')}
                  </p>
                </div>

                {/* Font Size */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('appearance.fontSize', { size: fontSize })}
                  </label>
                  <div className="flex items-center gap-4">
                    <input
                      type="range"
                      min={10}
                      max={24}
                      value={fontSize}
                      onChange={(e) => handleFontSizeChange(parseInt(e.target.value, 10))}
                      className="flex-1 h-2 bg-secondary rounded-lg appearance-none cursor-pointer accent-primary"
                    />
                    <span className="text-sm text-muted-foreground w-12 text-right">
                      {fontSize}px
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('appearance.fontSizeHint')}
                  </p>
                </div>

                {/* Buffer Size */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('appearance.bufferSize')}
                  </label>
                  <select
                    value={bufferSize}
                    onChange={(e) => handleBufferSizeChange(parseInt(e.target.value, 10))}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  >
                    {BUFFER_SIZE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {tSettings('options.lineCount', {
                          count: option.value,
                          formattedCount: formatNumber(option.value)
                        })}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('appearance.bufferHint')}
                  </p>
                </div>

                {/* Max Terminals */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('appearance.maxTerminals')}
                  </label>
                  <select
                    value={maxTerminals}
                    onChange={(e) => handleMaxTerminalsChange(parseInt(e.target.value, 10))}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  >
                    {MAX_TERMINALS_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {tSettings('options.terminalCount', { count: option.value })}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('appearance.maxTerminalsHint')}
                  </p>
                </div>

                {/* Terminal Renderer */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('appearance.renderer')}
                  </label>
                  <select
                    value={terminalRenderer}
                    onChange={(e) => handleRendererChange(e.target.value)}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  >
                    {TERMINAL_RENDERER_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {tSettings(TERMINAL_RENDERER_TRANSLATION_KEYS[option.value])}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('appearance.rendererHint')}
                  </p>
                </div>

                {/* Terminal screen reader accessibility */}
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="text-sm font-medium text-secondary-foreground">
                      {tSettings('appearance.screenReader')}
                    </div>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {tSettings('appearance.screenReaderHint')}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={terminalScreenReaderMode}
                    aria-label={tSettings('appearance.screenReader')}
                    onClick={() => handleScreenReaderModeToggle(!terminalScreenReaderMode)}
                    className={cn(
                      'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2',
                      terminalScreenReaderMode ? 'bg-primary' : 'bg-input'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                        terminalScreenReaderMode ? 'translate-x-6' : 'translate-x-1'
                      )}
                    />
                  </button>
                </div>

                {/* Inline images (Sixel, iTerm2) */}
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="text-sm font-medium text-secondary-foreground">
                      {tSettings('appearance.images')}
                    </div>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {tSettings('appearance.imagesHint')}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={terminalImages}
                    aria-label={tSettings('appearance.images')}
                    onClick={() => handleTerminalImagesToggle(!terminalImages)}
                    className={cn(
                      'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2',
                      terminalImages ? 'bg-primary' : 'bg-input'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                        terminalImages ? 'translate-x-6' : 'translate-x-1'
                      )}
                    />
                  </button>
                </div>

                {/* Preview */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('appearance.preview')}
                  </label>
                  <div
                    className="rounded-md bg-terminal-bg p-4 text-terminal-fg shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.04)]"
                    style={{
                      fontFamily: fontFamily,
                      fontSize: `${fontSize}px`,
                      lineHeight: 1
                    }}
                  >
                    <div>$ echo "Hello, World!"</div>
                    <div>Hello, World!</div>
                    <div>$ ls -la</div>
                    <div>drwxr-xr-x 5 user staff 160 Jan 11 10:00 .</div>
                  </div>
                </div>
              </div>
            </div>
          </SettingsSection>

          {/* Default Shell Section */}
          <SettingsSection id="shell">
            <div className="flex items-start gap-6 border-b border-border/70 pb-6">
              <div className="w-1/3 pt-1">
                <h2 className="text-lg font-medium text-foreground">
                  {tSettings('categories.shell')}
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings('shell.description')}
                </p>
              </div>
              <div className="w-2/3 space-y-4">
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('shell.label')}
                  </label>
                  <select
                    value={(() => {
                      // Normalize the stored defaultShell for display
                      // If it's a path, use it directly; if it's a name, find matching shell's path
                      if (!defaultShell) return ''
                      if (defaultShell.includes('\\') || defaultShell.includes('/')) {
                        return defaultShell
                      }
                      // Find shell by name or by basename of path
                      const match = availableShells?.available.find((s) => {
                        if (s.name === defaultShell) return true
                        const pathBasename = s.path.split(/[\\/]/).pop()
                        return pathBasename === defaultShell
                      })
                      return match?.path ?? defaultShell
                    })()}
                    onChange={(e) => handleDefaultShellChange(e.target.value)}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  >
                    <option value="">{tSettings('shell.systemDefault')}</option>
                    {availableShells?.available?.map((shell) => (
                      <option key={shell.path} value={shell.path}>
                        {shell.displayName}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('shell.overrideHint')}
                  </p>
                </div>
              </div>
            </div>
          </SettingsSection>

          {/* Terminal Behavior Section */}
          <SettingsSection id="behavior">
            <div className="flex items-start gap-6 border-b border-border/70 pb-6">
              <div className="w-1/3 pt-1">
                <h2 className="text-lg font-medium text-foreground">
                  {tSettings('categories.behavior')}
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings('behavior.description')}
                </p>
              </div>
              <div className="w-2/3 space-y-4">
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('behavior.openLinks')}
                  </label>
                  <select
                    // Normalized, not raw: a mode persisted before the rename
                    // matches no <option>, and the select would then display
                    // "System Default Browser" while links still open in the
                    // built-in one.
                    value={normalizeTerminalUrlOpenMode(terminalUrlOpenMode)}
                    onChange={(e) => handleTerminalUrlOpenModeChange(e.target.value)}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                  >
                    {TERMINAL_URL_OPEN_MODE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {tSettings(`options.urlMode.${option.value}`)}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('behavior.openLinksHint')}
                  </p>
                </div>

                {/* Terminal close confirmations */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('behavior.terminalClose')}
                  </label>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                      <div className="flex-1">
                        <div className="text-sm text-foreground">
                          {tSettings('behavior.confirmTerminalTerminate')}
                        </div>
                        <div className="text-xs text-muted-foreground mt-0.5">
                          {tSettings('behavior.confirmTerminalTerminateHint')}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={confirmTerminalTerminate}
                        aria-label={tSettings('behavior.confirmTerminalTerminate')}
                        onClick={() =>
                          handleConfirmTerminalTerminateToggle(!confirmTerminalTerminate)
                        }
                        className={cn(
                          'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2',
                          confirmTerminalTerminate ? 'bg-primary' : 'bg-input'
                        )}
                      >
                        <span
                          className={cn(
                            'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                            confirmTerminalTerminate ? 'translate-x-6' : 'translate-x-1'
                          )}
                        />
                      </button>
                    </div>

                    <div className="flex items-center justify-between rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                      <div className="flex-1">
                        <div className="text-sm text-foreground">
                          {tSettings('behavior.confirmTerminalClose')}
                        </div>
                        <div className="text-xs text-muted-foreground mt-0.5">
                          {tSettings('behavior.confirmTerminalCloseHint')}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={confirmTerminalClose}
                        aria-label={tSettings('behavior.confirmTerminalClose')}
                        onClick={() => handleConfirmTerminalCloseToggle(!confirmTerminalClose)}
                        className={cn(
                          'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2',
                          confirmTerminalClose ? 'bg-primary' : 'bg-input'
                        )}
                      >
                        <span
                          className={cn(
                            'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                            confirmTerminalClose ? 'translate-x-6' : 'translate-x-1'
                          )}
                        />
                      </button>
                    </div>

                    <div className="flex items-center justify-between rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                      <div className="flex-1">
                        <div className="text-sm text-foreground">
                          {tSettings('behavior.resumeAgentSessions')}
                        </div>
                        <div className="text-xs text-muted-foreground mt-0.5">
                          {tSettings('behavior.resumeAgentSessionsHint')}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={resumeAgentSessionsOnRestore}
                        aria-label={tSettings('behavior.resumeAgentSessions')}
                        onClick={() =>
                          handleResumeAgentSessionsToggle(!resumeAgentSessionsOnRestore)
                        }
                        className={cn(
                          'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2',
                          resumeAgentSessionsOnRestore ? 'bg-primary' : 'bg-input'
                        )}
                      >
                        <span
                          className={cn(
                            'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                            resumeAgentSessionsOnRestore ? 'translate-x-6' : 'translate-x-1'
                          )}
                        />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Orphan Detection Toggle */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('behavior.orphanDetection')}
                  </label>
                  <div className="flex items-center justify-between rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                    <div className="flex-1">
                      <div className="text-sm text-foreground">
                        {tSettings('behavior.enableOrphanDetection')}
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {tSettings('behavior.orphanDetectionHint')}
                      </div>
                    </div>
                    <button
                      onClick={() => handleOrphanDetectionToggle(!orphanDetectionEnabled)}
                      className={cn(
                        'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2',
                        orphanDetectionEnabled ? 'bg-primary' : 'bg-input'
                      )}
                    >
                      <span
                        className={cn(
                          'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                          orphanDetectionEnabled ? 'translate-x-6' : 'translate-x-1'
                        )}
                      />
                    </button>
                  </div>
                </div>

                {/* Timeout Dropdown */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('behavior.cleanupTimeout')}
                  </label>
                  <select
                    value={orphanDetectionTimeout ?? 600000}
                    onChange={(e) =>
                      handleOrphanTimeoutChange(
                        e.target.value ? parseInt(e.target.value, 10) : null
                      )
                    }
                    disabled={!orphanDetectionEnabled}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {ORPHAN_TIMEOUT_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {formatDurationOption(option.value / 1000)}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('behavior.cleanupTimeoutHint')}
                  </p>
                </div>

                {/* Editor Auto Save Toggle (GH-539) */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('behavior.autoSave')}
                  </label>
                  <div className="flex items-center justify-between rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                    <div className="flex-1">
                      <div className="text-sm text-foreground">
                        {tSettings('behavior.enableAutoSave')}
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {tSettings('behavior.autoSaveHint')}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={editorAutoSave}
                      aria-label={tSettings('behavior.enableAutoSave')}
                      onClick={() => handleEditorAutoSaveToggle(!editorAutoSave)}
                      className={cn(
                        'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2',
                        editorAutoSave ? 'bg-primary' : 'bg-input'
                      )}
                    >
                      <span
                        className={cn(
                          'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                          editorAutoSave ? 'translate-x-6' : 'translate-x-1'
                        )}
                      />
                    </button>
                  </div>
                </div>

                {/* Auto Save Delay Dropdown (GH-539) */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('behavior.autoSaveDelay')}
                  </label>
                  <select
                    value={
                      EDITOR_AUTO_SAVE_DELAY_OPTIONS.some(
                        (option) => option.value === editorAutoSaveDelayMs
                      )
                        ? editorAutoSaveDelayMs
                        : DEFAULT_APP_SETTINGS.editorAutoSaveDelayMs
                    }
                    onChange={(e) => handleEditorAutoSaveDelayChange(parseInt(e.target.value, 10))}
                    disabled={!editorAutoSave}
                    aria-label={tSettings('behavior.autoSaveDelayAria')}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {EDITOR_AUTO_SAVE_DELAY_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {formatEditorDelayOption(option.value)}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('behavior.autoSaveDelayHint')}
                  </p>
                </div>

                {/* Documents & external files */}
                <div>
                  <div className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('behavior.documentOpen')}
                  </div>
                  <div className="space-y-4 rounded-md bg-secondary/25 px-3 py-3 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                    <div>
                      <label
                        htmlFor="external-file-default-project"
                        className="block text-xs text-muted-foreground mb-1"
                      >
                        {tSettings('behavior.externalFileDefaultProject')}
                      </label>
                      <select
                        id="external-file-default-project"
                        value={externalFileDefaultProjectId ?? ''}
                        onChange={(e) => handleExternalFileDefaultProjectChange(e.target.value)}
                        className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                      >
                        <option value="">
                          {tSettings('behavior.externalFileDefaultProjectAuto')}
                        </option>
                        {projects
                          .filter((project) => !project.isArchived)
                          .map((project) => (
                            <option key={project.id} value={project.id}>
                              {project.name}
                            </option>
                          ))}
                      </select>
                      <p className="text-xs text-muted-foreground mt-1">
                        {tSettings('behavior.externalFileDefaultProjectHint')}
                      </p>
                    </div>

                    <div>
                      <label
                        htmlFor="external-file-open-target"
                        className="block text-xs text-muted-foreground mb-1"
                      >
                        {tSettings('behavior.externalFileOpenTarget')}
                      </label>
                      <select
                        id="external-file-open-target"
                        value={externalFileOpenTarget}
                        onChange={(e) => handleExternalFileOpenTargetChange(e.target.value)}
                        className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                      >
                        <option value="floating">
                          {tSettings('behavior.documentOpenFloating')}
                        </option>
                        <option value="editor-tab">
                          {tSettings('behavior.documentOpenEditorTab')}
                        </option>
                      </select>
                      <p className="text-xs text-muted-foreground mt-1">
                        {tSettings('behavior.externalFileOpenTargetHint')}
                      </p>
                    </div>

                    <div>
                      <label
                        htmlFor="terminal-file-open-target"
                        className="block text-xs text-muted-foreground mb-1"
                      >
                        {tSettings('behavior.terminalFileOpenTarget')}
                      </label>
                      <select
                        id="terminal-file-open-target"
                        value={terminalFileOpenTarget}
                        onChange={(e) => handleTerminalFileOpenTargetChange(e.target.value)}
                        className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                      >
                        <option value="floating">
                          {tSettings('behavior.documentOpenFloating')}
                        </option>
                        <option value="editor-tab">
                          {tSettings('behavior.documentOpenEditorTab')}
                        </option>
                      </select>
                      <p className="text-xs text-muted-foreground mt-1">
                        {tSettings('behavior.terminalFileOpenTargetHint')}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </SettingsSection>

          {/* New Project Defaults Section */}
          <SettingsSection id="project-defaults">
            <div className="flex items-start gap-6 border-b border-border/70 pb-6">
              <div className="w-1/3 pt-1">
                <h2 className="text-lg font-medium text-foreground">
                  {tSettings('categories.projectDefaults')}
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings('projectDefaults.description')}
                </p>
              </div>
              <div className="w-2/3 space-y-4">
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('projectDefaults.color')}
                  </label>
                  <div className="flex gap-2 flex-wrap">
                    {availableColors.map((color) => {
                      const colors = getColorClasses(color)
                      return (
                        <button
                          key={color}
                          onClick={() => handleDefaultProjectColorChange(color)}
                          className={cn(
                            'w-8 h-8 rounded-full transition-all',
                            colors.bg,
                            defaultProjectColor === color
                              ? 'ring-2 ring-offset-2 ring-offset-background ring-current'
                              : 'hover:opacity-80'
                          )}
                          title={tSettings(`projectDefaults.colors.${color}`, {
                            defaultValue: color
                          })}
                        />
                      )
                    })}
                  </div>
                  <p className="text-xs text-muted-foreground mt-2">
                    {tSettings('projectDefaults.colorHint')}
                  </p>
                </div>
              </div>
            </div>
          </SettingsSection>

          <SettingsDivider label="ACP" />

          {/* AI Agents Section */}
          <SettingsSection id="ai-agents">
            <div className="flex items-start gap-6 border-b border-border/70 pb-6">
              <div className="w-1/3 pt-1">
                <div className="flex items-center gap-2">
                  <Bot size={16} className="text-primary" />
                  <h2 className="text-lg font-medium text-foreground">
                    {tSettings('categories.aiAgents')}
                  </h2>
                </div>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings('aiAgents.description')}
                </p>
              </div>
              <div className="w-2/3 space-y-4">
                <AcpAgentsSettings />
                <CliResumeDefaultsSettings />
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('aiAgents.preferLocalNpmInstall')}
                  </label>
                  <div className="flex items-center justify-between rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                    <div className="flex-1">
                      <div className="text-sm text-foreground">
                        {tSettings('aiAgents.preferLocalNpmInstall')}
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {tSettings('aiAgents.preferLocalNpmInstallHint')}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={acpPreferLocalNpmInstall}
                      aria-label={tSettings('aiAgents.preferLocalNpmInstall')}
                      disabled={!isTauriContext()}
                      onClick={() =>
                        handleAcpPreferLocalNpmInstallToggle(!acpPreferLocalNpmInstall)
                      }
                      className={cn(
                        'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed',
                        acpPreferLocalNpmInstall ? 'bg-primary' : 'bg-input'
                      )}
                    >
                      <span
                        className={cn(
                          'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                          acpPreferLocalNpmInstall ? 'translate-x-6' : 'translate-x-1'
                        )}
                      />
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('aiAgents.prewarm')}
                  </label>
                  <div className="flex items-center justify-between rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                    <div className="flex-1">
                      <div className="text-sm text-foreground">{tSettings('aiAgents.prewarm')}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {tSettings('aiAgents.prewarmHint')}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={acpPrewarm}
                      aria-label={tSettings('aiAgents.prewarm')}
                      onClick={() => handleAcpPrewarmToggle(!acpPrewarm)}
                      className={cn(
                        'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed',
                        acpPrewarm ? 'bg-primary' : 'bg-input'
                      )}
                    >
                      <span
                        className={cn(
                          'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                          acpPrewarm ? 'translate-x-6' : 'translate-x-1'
                        )}
                      />
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('aiAgents.turnTimeout')}
                  </label>
                  <select
                    value={acpTurnTimeoutSecs === null ? 'null' : String(acpTurnTimeoutSecs)}
                    onChange={(e) =>
                      handleAcpTurnTimeoutChange(
                        e.target.value === 'null' ? null : parseInt(e.target.value, 10)
                      )
                    }
                    disabled={!isTauriContext()}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {ACP_TURN_TIMEOUT_OPTIONS.map((option) => (
                      <option
                        key={option.value === null ? 'null' : String(option.value)}
                        value={option.value === null ? 'null' : String(option.value)}
                      >
                        {option.value === null
                          ? tSettings('options.environmentUnlimited')
                          : formatDurationOption(option.value)}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('aiAgents.turnTimeoutHint')}
                  </p>
                </div>
                <div>
                  <label
                    htmlFor="acp-turn-idle-timeout"
                    className="block text-sm font-medium text-secondary-foreground mb-2"
                  >
                    {tSettings('aiAgents.turnIdleTimeout')}
                  </label>
                  <select
                    id="acp-turn-idle-timeout"
                    value={
                      acpTurnIdleTimeoutSecs === null ? 'null' : String(acpTurnIdleTimeoutSecs)
                    }
                    onChange={(e) =>
                      handleAcpTurnIdleTimeoutChange(
                        e.target.value === 'null' ? null : parseInt(e.target.value, 10)
                      )
                    }
                    disabled={!isTauriContext()}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {ACP_TURN_IDLE_TIMEOUT_OPTIONS.map((option) => (
                      <option
                        key={option.value === null ? 'null' : String(option.value)}
                        value={option.value === null ? 'null' : String(option.value)}
                      >
                        {option.value === null
                          ? tSettings('options.environmentUnlimited')
                          : formatDurationOption(option.value)}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('aiAgents.turnIdleTimeoutHint')}
                  </p>
                </div>
                <div>
                  <label
                    htmlFor="acp-session-new-timeout"
                    className="block text-sm font-medium text-secondary-foreground mb-2"
                  >
                    {tSettings('aiAgents.sessionNewTimeout')}
                  </label>
                  <select
                    id="acp-session-new-timeout"
                    value={
                      acpSessionNewTimeoutSecs === null ? 'null' : String(acpSessionNewTimeoutSecs)
                    }
                    onChange={(e) =>
                      handleAcpSessionNewTimeoutChange(
                        e.target.value === 'null' ? null : parseInt(e.target.value, 10)
                      )
                    }
                    disabled={!isTauriContext()}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {ACP_SESSION_NEW_TIMEOUT_OPTIONS.map((option) => (
                      <option
                        key={option.value === null ? 'null' : String(option.value)}
                        value={option.value === null ? 'null' : String(option.value)}
                      >
                        {option.value === null
                          ? tSettings('options.environment60Seconds')
                          : formatDurationOption(option.value)}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('aiAgents.sessionNewTimeoutHint')}
                  </p>
                </div>
                <div>
                  <label
                    htmlFor="acp-session-reopen-timeout"
                    className="block text-sm font-medium text-secondary-foreground mb-2"
                  >
                    {tSettings('aiAgents.sessionReopenTimeout')}
                  </label>
                  <select
                    id="acp-session-reopen-timeout"
                    value={
                      acpSessionReopenTimeoutSecs === null
                        ? 'null'
                        : String(acpSessionReopenTimeoutSecs)
                    }
                    onChange={(e) =>
                      handleAcpSessionReopenTimeoutChange(
                        e.target.value === 'null' ? null : parseInt(e.target.value, 10)
                      )
                    }
                    disabled={!isTauriContext()}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {ACP_SESSION_REOPEN_TIMEOUT_OPTIONS.map((option) => (
                      <option
                        key={option.value === null ? 'null' : String(option.value)}
                        value={option.value === null ? 'null' : String(option.value)}
                      >
                        {option.value === null
                          ? tSettings('options.environment60Seconds')
                          : formatDurationOption(option.value)}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('aiAgents.sessionReopenTimeoutHint')}
                  </p>
                </div>
                <div>
                  <label
                    htmlFor="acp-first-prompt-warmup"
                    className="block text-sm font-medium text-secondary-foreground mb-2"
                  >
                    {tSettings('aiAgents.firstPromptWarmup')}
                  </label>
                  <select
                    id="acp-first-prompt-warmup"
                    value={
                      acpFirstPromptWarmupSecs === null ? 'null' : String(acpFirstPromptWarmupSecs)
                    }
                    onChange={(e) =>
                      handleAcpFirstPromptWarmupChange(
                        e.target.value === 'null' ? null : parseInt(e.target.value, 10)
                      )
                    }
                    disabled={!isTauriContext()}
                    className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {ACP_FIRST_PROMPT_WARMUP_OPTIONS.map((option) => (
                      <option
                        key={option.value === null ? 'null' : String(option.value)}
                        value={option.value === null ? 'null' : String(option.value)}
                      >
                        {option.value === null
                          ? tSettings('options.environment45Seconds')
                          : option.value === 0
                            ? tSettings('options.disabled')
                            : formatDurationOption(option.value)}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tSettings('aiAgents.firstPromptWarmupHint')}
                  </p>
                </div>
              </div>
            </div>
          </SettingsSection>

          {/* Agent Hooks Section */}
          <SettingsSection id="agent-hooks">
            <div className="flex flex-col gap-6 border-b border-border/70 pb-6 lg:flex-row lg:items-start">
              <div className="w-full pt-1 lg:w-1/3">
                <div className="flex items-center gap-2">
                  <Webhook size={16} className="text-primary" />
                  <h2 className="text-lg font-medium text-foreground">
                    {tSettings('categories.hooks')}
                  </h2>
                </div>
              </div>
              <div className="w-full space-y-6 lg:w-2/3">
                <AgentHooksSettings />
                <AgentHookSessionsPanel />
              </div>
            </div>
          </SettingsSection>

          {/* Open In & Links Section */}
          <SettingsSection id="open-in-links">
            <div className="flex flex-col gap-6 border-b border-border/70 pb-6 lg:flex-row lg:items-start">
              <div className="w-full pt-1 lg:w-1/3">
                <div className="flex items-center gap-2">
                  <ExternalLink size={16} className="text-primary" />
                  <h2 className="text-lg font-medium text-foreground">
                    {tSettings('categories.openInLinks', 'Open In & Links')}
                  </h2>
                </div>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings(
                    'openInLinks.description',
                    'Manage external apps and terminal URL/file link click actions.'
                  )}
                </p>
              </div>
              <div className="w-full lg:w-2/3">
                <OpenInAndLinksSettings />
              </div>
            </div>
          </SettingsSection>

          {/* Workspace Operations Section (Usage, Multi-Account, Doctor, Cleanup, GitHub) */}
          <SettingsSection id="workspace-ops">
            <div className="flex flex-col gap-6 border-b border-border/70 pb-6 lg:flex-row lg:items-start">
              <div className="w-full pt-1 lg:w-1/3">
                <div className="flex items-center gap-2">
                  <Activity size={16} className="text-primary" />
                  <h2 className="text-lg font-medium text-foreground">
                    {tSettings('categories.workspaceOps', 'Usage & Ops')}
                  </h2>
                </div>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings(
                    'workspaceOps.description',
                    'Usage metering, multi-account profiles, environment doctor, worktree cleanup, and GitHub CLI bridge.'
                  )}
                </p>
              </div>
              <div className="w-full lg:w-2/3">
                <WorkspaceOpsSettings />
              </div>
            </div>
          </SettingsSection>

          <SettingsDivider label="Remote & diagnostics" />

          <SettingsSection id="remote-access">
            <div className="flex flex-col gap-6 border-b border-border/70 pb-6 lg:flex-row lg:items-start">
              <div className="w-full pt-1 lg:w-1/3">
                <div className="flex items-center gap-2">
                  <Monitor size={16} className="text-primary" />
                  <h2 className="text-lg font-medium text-foreground">
                    {tSettings('categories.remoteAccess')}
                  </h2>
                </div>
              </div>
              <div className="w-full lg:w-2/3">
                <RemoteAccessCenter
                  section={remoteSection}
                  requestKey={
                    !isRemoteTabSwitch && initialSectionId === 'remote-access'
                      ? location.key
                      : undefined
                  }
                />
              </div>
            </div>
          </SettingsSection>

          <SettingsSection id="shortcuts">
            <div className="flex items-start gap-6 border-b border-border/70 pb-6">
              <div className="w-1/3 pt-1">
                <div className="flex items-center gap-2">
                  <Keyboard size={16} className="text-primary" />
                  <h2 className="text-lg font-medium text-foreground">
                    {tSettings('categories.shortcuts')}
                  </h2>
                </div>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings('shortcuts.description')}
                </p>
                <button
                  onClick={() => setIsResetShortcutsDialogOpen(true)}
                  className="mt-4 flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  <RotateCcw size={12} />
                  {tSettings('shortcuts.resetAll')}
                </button>
              </div>
              <div className="w-2/3 space-y-4">
                {/* Terminal Shortcut Policy (P0-8) */}
                <SettingsGroup title="Terminal Shortcut Policy" id="terminal-shortcut-policy">
                  <SettingsRow
                    label="Conflict Priority"
                    hint={
                      terminalShortcutPolicy === 'app-first'
                        ? 'Se handles overlapping shortcuts while a terminal is focused'
                        : 'Overlapping shortcuts pass through to the terminal PTY (vim, tmux, fzf)'
                    }
                  >
                    <fieldset
                      aria-label="Terminal Shortcut Policy"
                      className="inline-flex rounded-md border border-border/70 bg-secondary/35 p-0.5"
                    >
                      {(
                        [
                          { value: 'app-first', label: 'App-First' },
                          { value: 'terminal-first', label: 'Terminal-First' }
                        ] as const
                      ).map((option) => {
                        const active = terminalShortcutPolicy === option.value
                        return (
                          <button
                            key={option.value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setTerminalShortcutPolicy(option.value)}
                            className={cn(
                              'rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                              active
                                ? 'bg-background text-foreground shadow-sm'
                                : 'text-muted-foreground hover:text-foreground'
                            )}
                          >
                            {option.label}
                          </button>
                        )
                      })}
                    </fieldset>
                  </SettingsRow>
                </SettingsGroup>

                {/* macOS AppleSymbolicHotKeys (118–126) Conflict Warning (P2-5) */}
                {systemHotkeyConflicts.length > 0 ? (
                  <div
                    role="status"
                    data-testid="system-hotkey-conflicts"
                    className="rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-3 space-y-2"
                  >
                    <div className="flex items-start gap-2">
                      <AlertCircle
                        size={15}
                        className="mt-0.5 shrink-0 text-warning"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="text-xs font-medium text-foreground">
                          macOS System Hotkey Conflicts ({systemHotkeyConflicts.length})
                        </div>
                        <p className="text-2xs text-muted-foreground">
                          macOS Mission Control shortcuts intercept these chords before Se receives
                          them. Disable them in System Settings → Keyboard → Keyboard Shortcuts →
                          Mission Control.
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5 pl-6">
                      {systemHotkeyConflicts.map((conflict) => (
                        <span
                          key={conflict.id}
                          className="inline-flex items-center gap-1.5 rounded-full border border-warning/40 bg-background/80 px-2 py-0.5 text-2xs text-foreground"
                          title={`${conflict.source} #${conflict.id}: ${conflict.action}`}
                        >
                          <kbd className="font-mono font-medium text-warning">{conflict.chord}</kbd>
                          <span className="text-muted-foreground">{conflict.action}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                <KeybindingSchemePicker />
                <div className="relative">
                  <Search
                    size={14}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                  />
                  <input
                    type="search"
                    value={shortcutQuery}
                    onChange={(event) => setShortcutQuery(event.target.value)}
                    placeholder={tShell('shortcuts.searchPlaceholder')}
                    aria-label={tShell('shortcuts.searchPlaceholder')}
                    className="w-full rounded-md border border-border bg-secondary/30 py-1.5 pl-8 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                  />
                </div>
                {shortcutGroups.length === 0 ? (
                  <div className="rounded-md border border-dashed border-border px-3 py-6 text-center text-sm text-muted-foreground">
                    {tShell('shortcuts.noMatches')}
                  </div>
                ) : (
                  <div className="space-y-6">
                    {shortcutGroups.map(({ category, items }) => (
                      <div key={category} className="space-y-3">
                        <div className="flex items-center justify-between">
                          <h3 className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                            {tShell(`shortcuts.categories.${category}`)}
                          </h3>
                          <span className="text-2xs text-muted-foreground">{items.length}</span>
                        </div>
                        <div className="space-y-4">
                          {items.map((shortcut) => (
                            <ShortcutRecorder
                              key={shortcut.id}
                              shortcut={shortcut}
                              allShortcuts={shortcuts}
                              onUpdate={updateShortcut}
                              onReset={resetShortcut}
                              conflicts={shortcutConflicts[shortcut.id]}
                            />
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </SettingsSection>

          <SettingsDivider label={tSettings('groups.updatesAndRuntime')} />

          {/* Updates Section */}
          <SettingsSection id="updates">
            <div className="flex items-start gap-6 border-b border-border/70 pb-6">
              <div className="w-1/3 pt-1">
                <div className="flex items-center gap-2">
                  <Download size={16} className="text-primary" />
                  <h2 className="text-lg font-medium text-foreground">
                    {tSettings('categories.updates')}
                  </h2>
                </div>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings('updates.description')}
                </p>
              </div>
              <div className="w-2/3 space-y-4">
                {/* Current Version */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('updates.currentVersion')}
                  </label>
                  <div className="rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                    <span className="text-sm font-mono text-foreground">
                      v{import.meta.env.PACKAGE_VERSION || '0.1.0'}
                    </span>
                  </div>
                </div>

                {/* Release Channel */}
                {!isAurUpdater && (
                  <div>
                    <label className="block text-sm font-medium text-secondary-foreground mb-2">
                      {tSettings('updates.releaseChannel')}
                    </label>
                    <div className="space-y-2">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        {(['stable', 'insider', 'nightly'] as const).map((channel) => {
                          const option = { id: channel }
                          const active = updateChannel === option.id
                          return (
                            <button
                              key={option.id}
                              type="button"
                              onClick={() => setUpdateChannel(option.id)}
                              aria-pressed={active}
                              disabled={isChecking}
                              className={cn(
                                'flex flex-col items-start gap-0.5 rounded-md px-3 py-2.5 text-left transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50',
                                active
                                  ? 'bg-secondary text-foreground shadow-[inset_0_1px_0_hsl(var(--foreground)/0.035)] ring-1 ring-inset ring-primary/35'
                                  : 'bg-secondary/25 hover:bg-secondary/50'
                              )}
                            >
                              <span
                                className={cn(
                                  'text-sm font-medium',
                                  active ? 'text-primary' : 'text-foreground'
                                )}
                              >
                                {tSettings(`updates.channels.${option.id}`)}
                              </span>
                              <span className="text-3xs text-muted-foreground font-normal">
                                {tSettings(`updates.channels.${option.id}Description`)}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                      {updateChannel !== 'stable' && (
                        <div className="flex items-start gap-2 bg-amber-500/10 border border-amber-500/20 rounded-md px-3 py-2.5">
                          <AlertCircle size={14} className="text-amber-500 flex-shrink-0 mt-0.5" />
                          <div className="text-xs text-foreground">
                            {updateChannel === 'nightly'
                              ? tSettings('updates.nightlyWarning')
                              : tSettings('updates.insiderWarning')}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Update Status */}
                {updateAvailable && version && (
                  <div>
                    <label className="block text-sm font-medium text-secondary-foreground mb-2">
                      {tSettings('updates.available')}
                    </label>
                    <div
                      className={cn(
                        'border rounded-md px-4 py-3 flex items-center gap-3',
                        isManualUpdateMode
                          ? 'bg-amber-500/10 border-amber-500/20'
                          : 'bg-green-500/10 border-green-500/20'
                      )}
                    >
                      <CheckCircle2
                        size={18}
                        className={cn(
                          'flex-shrink-0',
                          isManualUpdateMode ? 'text-amber-500' : 'text-green-500'
                        )}
                      />
                      <div className="flex-1">
                        <div className="text-sm font-medium text-foreground">
                          {tSettings('updates.versionAvailable', { version })}
                        </div>
                        <div className="text-xs text-muted-foreground mt-0.5">
                          {isAurUpdater
                            ? tSettings('updates.aurHint')
                            : isManualUpdateMode
                              ? tSettings('updates.manualHint')
                              : tSettings('updates.downloadHint')}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {updateAvailable &&
                  version &&
                  !downloaded &&
                  !isManualUpdateMode &&
                  !isAurUpdater && (
                    <div className="space-y-2">
                      <button
                        type="button"
                        onClick={() => void downloadUpdate()}
                        disabled={isDownloading}
                        className="inline-flex h-8 items-center gap-2 rounded-md bg-primary px-3 text-sm text-primary-foreground transition-colors duration-150 hover:bg-primary/90 disabled:cursor-not-allowed disabled:bg-primary/50"
                      >
                        <HardDriveDownload size={16} />
                        {isPreparingDownload
                          ? tShell('updates.preparingDownload')
                          : isDownloading
                            ? tShell('updates.complete', {
                                progress: String(Math.round(downloadProgress))
                              })
                            : tShell('updates.downloadUpdate')}
                      </button>
                      {isDownloading && (
                        <div
                          className="h-1.5 w-full overflow-hidden rounded-full bg-secondary"
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round(downloadProgress)}
                        >
                          <div
                            className="h-full bg-primary transition-[width] duration-150"
                            style={{ width: `${downloadProgress}%` }}
                          />
                        </div>
                      )}
                    </div>
                  )}

                {(updateAvailable || downloaded) &&
                  !isManualUpdateMode &&
                  componentPolicy &&
                  isTauriContext() && (
                    <UpdateComponentDiff
                      key={componentPolicy.targetVersion}
                      policy={componentPolicy}
                    />
                  )}

                {updateAvailable && version && (
                  <div>
                    <label className="block text-sm font-medium text-secondary-foreground mb-2">
                      {tShell('updates.impact')}
                    </label>
                    <div className="rounded-md bg-secondary/25 px-3 py-2.5 text-xs text-muted-foreground space-y-1">
                      {getUpdateImpactLines(componentPolicy, translateUpdateCopy).map((line) => (
                        <div key={line}>{line}</div>
                      ))}
                    </div>
                  </div>
                )}

                {pendingUpdate && (
                  <div>
                    <label className="block text-sm font-medium text-secondary-foreground mb-2">
                      {tShell('updates.pendingPlan')}
                    </label>
                    <div
                      className={cn(
                        'rounded-md border px-3 py-2.5 text-xs text-foreground',
                        pendingUpdate.tone === 'danger'
                          ? 'border-red-500/20 bg-red-500/10'
                          : pendingUpdate.tone === 'success'
                            ? 'border-green-500/20 bg-green-500/10'
                            : pendingUpdate.tone === 'progress'
                              ? 'border-primary/20 bg-primary/5'
                              : 'border-amber-500/20 bg-amber-500/10'
                      )}
                      role="status"
                      aria-label={pendingUpdate.label}
                    >
                      <p>{pendingUpdate.summary}</p>
                      {pendingUpdate.lastError && (
                        <p className="mt-1 break-words">{pendingUpdate.lastError}</p>
                      )}
                      {pendingUpdate.offerRetry && (
                        <button
                          type="button"
                          onClick={checkForUpdates}
                          className="mt-2 underline underline-offset-2"
                        >
                          {tShell('updates.retryCheck')}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* Update Error */}
                {updateError && (
                  <div>
                    <label className="block text-sm font-medium text-secondary-foreground mb-2">
                      {tSettings('updates.error')}
                    </label>
                    <div className="bg-red-500/10 border border-red-500/20 rounded-md px-4 py-3 flex items-center gap-3">
                      <AlertCircle size={18} className="text-red-500 flex-shrink-0" />
                      <div className="flex-1">
                        <div className="text-sm text-foreground">{updateError}</div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Check for Updates Button */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('updates.check')}
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={checkForUpdates}
                      disabled={isChecking}
                      className="inline-flex h-8 items-center gap-2 rounded-md bg-primary px-3 text-sm text-primary-foreground transition-colors duration-150 hover:bg-primary/90 disabled:cursor-not-allowed disabled:bg-primary/50"
                    >
                      <Download size={16} />
                      {isChecking ? tSettings('updates.checking') : tSettings('updates.check')}
                    </button>
                    {updateAvailable && isManualUpdateMode && (
                      <button
                        type="button"
                        onClick={installAndRestart}
                        className="inline-flex h-8 items-center gap-2 rounded-md bg-amber-500 px-3 text-sm text-white transition-colors duration-150 hover:bg-amber-500/90"
                      >
                        <ExternalLink size={16} />
                        {tSettings('updates.openDownloadPage')}
                      </button>
                    )}
                    {showInstallChoices && (
                      <button
                        type="button"
                        onClick={() => void handleSafeInstallAndRestart()}
                        disabled={isInstallingUpdate || !downloaded}
                        className="inline-flex h-8 items-center gap-2 rounded-md bg-primary px-3 text-sm text-primary-foreground transition-colors duration-150 hover:bg-primary/90 disabled:cursor-not-allowed disabled:bg-primary/50"
                      >
                        <RotateCcw
                          size={16}
                          className={isInstallingUpdate ? 'animate-spin' : undefined}
                        />
                        {tShell('updates.safeInstallRestart')}
                      </button>
                    )}
                    {showInstallChoices && componentPolicy && (
                      <button
                        type="button"
                        onClick={() => void handleForceInstallAndRestart()}
                        disabled={isInstallingUpdate || !downloaded}
                        className="inline-flex h-8 items-center gap-2 rounded-md bg-red-500 px-3 text-sm text-white transition-colors duration-150 hover:bg-red-500/90 disabled:cursor-not-allowed disabled:bg-red-500/50"
                      >
                        <AlertCircle size={16} />
                        {tShell('updates.forceInstall')}
                      </button>
                    )}
                  </div>
                  {showInstallChoices && !downloaded && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {tShell('updates.installAfterDownload')}
                    </p>
                  )}
                  {showInstallChoices && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {tShell('updates.safeRestartHint')}
                    </p>
                  )}
                  {showInstallChoices && componentPolicy && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {tShell('updates.forceInstallHint')}
                    </p>
                  )}
                  {lastChecked && (
                    <p className="text-xs text-muted-foreground mt-1">
                      {tSettings('updates.lastChecked', {
                        date: formatLastChecked(lastChecked)
                      })}
                    </p>
                  )}
                </div>

                {/* Auto-update Toggle */}
                <div>
                  <label className="block text-sm font-medium text-secondary-foreground mb-2">
                    {tSettings('updates.autoUpdate')}
                  </label>
                  <div className="flex items-center justify-between rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                    <div className="flex-1">
                      <div className="text-sm text-foreground">
                        {tSettings('updates.autoUpdateLabel')}
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {tSettings('updates.autoUpdateHint')}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleAutoUpdateToggle(!autoUpdateEnabled)}
                      className={cn(
                        'relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2',
                        autoUpdateEnabled ? 'bg-primary' : 'bg-input'
                      )}
                    >
                      <span
                        className={cn(
                          'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
                          autoUpdateEnabled ? 'translate-x-6' : 'translate-x-1'
                        )}
                      />
                    </button>
                  </div>
                </div>

                {/* Skipped Version */}
                {skippedVersion && (
                  <div>
                    <label className="block text-sm font-medium text-secondary-foreground mb-2">
                      {tSettings('updates.skippedVersion')}
                    </label>
                    <div className="rounded-md bg-secondary/25 px-3 py-2.5 shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)]">
                      <div className="text-sm text-foreground">
                        {tSettings('updates.skipping', { version: skippedVersion })}
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {tSettings('updates.skippingHint')}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </SettingsSection>

          {/* The background Cores and what they hold. Desktop-only: a browser
              client has no local processes to inspect. */}
          {isSettingsCategoryAvailable('runtime', HOST) && (
            <SettingsSection id="runtime">
              <div className="flex items-start gap-6 border-b border-border/70 pb-6">
                <div className="w-1/3 pt-1">
                  <div className="flex items-center gap-2">
                    <Activity size={16} className="text-primary" />
                    <h2 className="text-lg font-medium text-foreground">
                      {tSettings('categories.runtime')}
                    </h2>
                  </div>
                  <p className="text-sm text-muted-foreground mt-1">
                    {tSettings('runtime.description')}
                  </p>
                </div>
                <CoreRuntimeSettings />
              </div>
            </SettingsSection>
          )}

          {(isSettingsCategoryAvailable('privacy', HOST) ||
            isSettingsCategoryAvailable('data-migration', HOST)) && (
            <SettingsDivider label={tSettings('groups.privacyAndData')} />
          )}

          {/* macOS privacy (TCC) grants */}
          {isSettingsCategoryAvailable('privacy', HOST) && (
            <SettingsSection id="privacy">
              <div className="flex items-start gap-6 border-b border-border/70 pb-6">
                <div className="w-1/3 pt-1">
                  <div className="flex items-center gap-2">
                    <ShieldCheck size={16} className="text-primary" />
                    <h2 className="text-lg font-medium text-foreground">
                      {tSettings('categories.privacy')}
                    </h2>
                  </div>
                  <p className="text-sm text-muted-foreground mt-1">
                    {tSettings('macosPrivacy.description')}
                  </p>
                </div>
                <MacosPermissionsSettings />
              </div>
            </SettingsSection>
          )}

          {/* Merge of data left by the pre-rename install. Desktop-only: there
              is no legacy install reachable from a browser client. */}
          {isSettingsCategoryAvailable('data-migration', HOST) && (
            <SettingsSection id="data-migration">
              <div className="flex items-start gap-6 border-b border-border/70 pb-6">
                <div className="w-1/3 pt-1">
                  <div className="flex items-center gap-2">
                    <HardDriveDownload size={16} className="text-primary" />
                    <h2 className="text-lg font-medium text-foreground">
                      {tSettings('categories.dataMigration')}
                    </h2>
                  </div>
                  <p className="text-sm text-muted-foreground mt-1">
                    {tSettings('dataMigration.description')}
                  </p>
                </div>
                <DataMigrationSettings />
              </div>
            </SettingsSection>
          )}

          <SettingsDivider label={tSettings('groups.diagnosticsAndReset')} />

          <SettingsSection id="diagnostics">
            <div className="flex items-start gap-6 border-b border-border/70 pb-6">
              <div className="w-1/3 pt-1">
                <div className="flex items-center gap-2">
                  <FileText size={16} className="text-primary" />
                  <h2 className="text-lg font-medium text-foreground">
                    {tSettings('categories.diagnostics')}
                  </h2>
                </div>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings('diagnostics.description')}
                </p>
              </div>
              <div className="w-2/3 space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => void logApi.revealLogDir()}
                    className="flex items-center justify-start gap-2.5 rounded-md bg-secondary/25 px-3 py-2.5 text-sm font-medium text-foreground shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)] transition-colors duration-150 hover:bg-secondary/50"
                  >
                    <FolderOpen size={16} className="text-muted-foreground" />
                    <div className="text-left">
                      <div>{tSettings('diagnostics.revealFolder')}</div>
                      <div className="text-3xs text-muted-foreground font-normal">
                        {tSettings('diagnostics.revealFolderHint')}
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => void logApi.exportLogFile()}
                    className="flex items-center justify-start gap-2.5 rounded-md bg-secondary/25 px-3 py-2.5 text-sm font-medium text-foreground shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)] transition-colors duration-150 hover:bg-secondary/50"
                  >
                    <FileText size={16} className="text-muted-foreground" />
                    <div className="text-left">
                      <div>{tSettings('diagnostics.exportFile')}</div>
                      <div className="text-3xs text-muted-foreground font-normal">
                        {tSettings('diagnostics.exportFileHint')}
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => void logApi.copyLogContents()}
                    className="flex items-center justify-start gap-2.5 rounded-md bg-secondary/25 px-3 py-2.5 text-sm font-medium text-foreground shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)] transition-colors duration-150 hover:bg-secondary/50"
                  >
                    <Clipboard size={16} className="text-muted-foreground" />
                    <div className="text-left">
                      <div>{tSettings('diagnostics.copyContents')}</div>
                      <div className="text-3xs text-muted-foreground font-normal">
                        {tSettings('diagnostics.copyContentsHint')}
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => void logApi.exportLogToDefault()}
                    className="flex items-center justify-start gap-2.5 rounded-md bg-secondary/25 px-3 py-2.5 text-sm font-medium text-foreground shadow-[inset_0_1px_0_0_hsl(var(--foreground)/0.035)] transition-colors duration-150 hover:bg-secondary/50"
                  >
                    <Download size={16} className="text-muted-foreground" />
                    <div className="text-left">
                      <div>{tSettings('diagnostics.exportDefault')}</div>
                      <div className="text-3xs text-muted-foreground font-normal">
                        {tSettings('diagnostics.exportDefaultHint')}
                      </div>
                    </div>
                  </button>
                </div>

                {isTauriContext() && (
                  <div>
                    <label
                      htmlFor="log-retention-days"
                      className="block text-sm font-medium text-secondary-foreground mb-2"
                    >
                      {tSettings('diagnostics.retention')}
                    </label>
                    <select
                      id="log-retention-days"
                      value={logRetentionDays}
                      onChange={(e) => void handleLogRetentionChange(parseInt(e.target.value, 10))}
                      className="h-8 w-full rounded-md border border-input/80 bg-secondary/35 px-2.5 text-sm text-foreground outline-none transition-[border-color,background-color] duration-150 focus-visible:border-ring/70 focus-visible:bg-secondary/50 focus-visible:ring-1 focus-visible:ring-ring/35"
                    >
                      {LOG_RETENTION_OPTIONS.map((days) => (
                        <option key={days} value={days}>
                          {tSettings('diagnostics.retentionDays', { count: days })}
                        </option>
                      ))}
                    </select>
                    <p className="text-xs text-muted-foreground mt-1">
                      {tSettings('diagnostics.retentionHint')}
                    </p>
                  </div>
                )}
              </div>
            </div>
          </SettingsSection>

          {/* Reset Section */}
          <SettingsSection id="reset">
            <div className="flex items-start gap-6 pb-6">
              <div className="w-1/3 pt-1">
                <h2 className="text-lg font-medium text-foreground">
                  {tSettings('categories.reset')}
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  {tSettings('reset.description')}
                </p>
              </div>
              <div className="w-2/3">
                <button
                  onClick={() => setIsResetDialogOpen(true)}
                  className="inline-flex h-8 items-center gap-2 rounded-md bg-secondary/50 px-3 text-sm text-foreground transition-colors duration-150 hover:bg-secondary"
                >
                  <RotateCcw size={16} />
                  {tSettings('reset.button')}
                </button>
              </div>
            </div>
          </SettingsSection>
        </SettingsLayout>
      </main>

      {/* Reset Confirmation Dialog */}
      <ConfirmDialog
        isOpen={isResetDialogOpen}
        title={tSettings('reset.title')}
        message={tSettings('reset.message')}
        confirmLabel={tCommon('actions.reset')}
        cancelLabel={tCommon('actions.cancel')}
        variant="danger"
        onConfirm={handleResetConfirm}
        onCancel={() => setIsResetDialogOpen(false)}
      />

      {/* Reset Shortcuts Confirmation Dialog */}
      <ConfirmDialog
        isOpen={isResetShortcutsDialogOpen}
        title={tSettings('shortcuts.resetTitle')}
        message={tSettings('shortcuts.resetMessage')}
        confirmLabel={tCommon('actions.reset')}
        cancelLabel={tCommon('actions.cancel')}
        variant="danger"
        onConfirm={handleResetShortcutsConfirm}
        onCancel={() => setIsResetShortcutsDialogOpen(false)}
      />
    </>
  )
}
