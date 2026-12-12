import { acceptedBrandValues, brandCanonical } from '@shared/brand'
import type { ProjectSortMode } from '@/lib/project-sort'

export type { ProjectSortMode }

// Context bar visibility settings
export interface ContextBarSettings {
  showGitBranch: boolean
  showGitStatus: boolean
  showWorkingDirectory: boolean
  showExitCode: boolean
}

// Default settings with all elements visible
export const DEFAULT_CONTEXT_BAR_SETTINGS: ContextBarSettings = {
  showGitBranch: true,
  showGitStatus: true,
  showWorkingDirectory: true,
  showExitCode: true
}

// Persistence key for context bar settings
export const CONTEXT_BAR_SETTINGS_KEY = 'settings/context-bar'

// Table of contents panel settings
export interface TocSettings {
  isVisible: boolean
  maxHeadingLevel: number
  width: number
}

export const TOC_MIN_WIDTH = 150
export const TOC_MAX_WIDTH = 350

export const DEFAULT_TOC_SETTINGS: TocSettings = {
  isVisible: true,
  maxHeadingLevel: 3,
  width: 220
}

export const TOC_SETTINGS_KEY = 'settings/toc'

export type TerminalUrlOpenMode = 'system' | 'se'
export type DocumentOpenTarget = 'floating' | 'editor-tab'
export type UiLanguage = 'en' | 'zh-CN'
export type UiLanguagePreference = 'system' | UiLanguage

export function isUiLanguagePreference(value: unknown): value is UiLanguagePreference {
  return value === 'system' || value === 'en' || value === 'zh-CN'
}

/** Which interface the remote terminal HTTP server binds to when started. */
export type RemoteBindMode = 'localhost' | 'all'

/** Project list row text size in px; the file tree rows run 2px larger. */
export const SIDEBAR_FONT_SIZE_DEFAULT = 12
export const SIDEBAR_FONT_SIZE_MIN = 10
export const SIDEBAR_FONT_SIZE_MAX = 20

// 0.14.7 stored a preset name; each still reads back as the size it showed.
const LEGACY_SIDEBAR_FONT_SIZES: Record<string, number> = {
  small: 11,
  default: 12,
  large: 13,
  xlarge: 14
}

/** A persisted sidebar font size as a valid px value, or null when unusable. */
export function normalizeSidebarFontSize(value: unknown): number | null {
  if (typeof value === 'string') return LEGACY_SIDEBAR_FONT_SIZES[value] ?? null
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  return value >= SIDEBAR_FONT_SIZE_MIN && value <= SIDEBAR_FONT_SIZE_MAX ? value : null
}

/**
 * How far secondary UI text (sidebar, muted labels) may fade toward the
 * background, 0–100. 0 keeps each theme's look but never drops below a
 * readable floor; higher values lift every UI text tone further.
 */
export const UI_CONTRAST_DEFAULT = 0
export const UI_CONTRAST_MIN = 0
export const UI_CONTRAST_MAX = 100

// 0.14.7 stored a preset name; `high` matched the slider's midpoint.
const LEGACY_UI_CONTRASTS: Record<string, number> = { standard: 0, high: 50 }

/** A persisted UI contrast as a valid 0–100 value, or null when unusable. */
export function normalizeUiContrast(value: unknown): number | null {
  if (typeof value === 'string') return LEGACY_UI_CONTRASTS[value] ?? null
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value >= UI_CONTRAST_MIN && value <= UI_CONTRAST_MAX ? value : null
}

/** Floating ball glow / brightness intensity (0–100%). */
export const FLOATING_BALL_GLOW_DEFAULT = 65
export const FLOATING_BALL_GLOW_MIN = 0
export const FLOATING_BALL_GLOW_MAX = 100
export const FLOATING_BALL_GLOW_STEP = 5

/** A persisted floating-ball glow level as a valid 0–100 integer, or null when unusable. */
export function normalizeFloatingBallGlow(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  return rounded >= FLOATING_BALL_GLOW_MIN && rounded <= FLOATING_BALL_GLOW_MAX ? rounded : null
}

// Application-wide settings
export interface AppSettings {
  terminalFontFamily: string
  /** Symbol/glyph font for the terminal: '' = auto Nerd Font fallback chain, 'none' = disabled. */
  terminalSymbolFontFamily: string
  terminalFontSize: number
  terminalBufferSize: number // Scrollback buffer size in lines
  terminalRenderer: 'auto' | 'webgl' | 'dom'
  /** Expose xterm's accessibility tree for NVDA/VoiceOver. Off by default for throughput. */
  terminalScreenReaderMode: boolean
  /** Show Sixel and iTerm2 inline images in terminals. */
  terminalImages: boolean
  defaultShell: string
  defaultProjectColor: string // Default color for new projects (from PROJECT_COLORS)
  /**
   * Sidebar project ordering. `'name'` collates like a file manager; `'manual'`
   * keeps the drag order. Also gates drag itself — offering it while the list
   * re-sorts by name would make a dragged project snap back.
   */
  projectSortMode: ProjectSortMode
  maxTerminalsPerProject: number // Maximum terminals allowed per project
  orphanDetectionEnabled: boolean // Enable automatic cleanup of inactive terminals
  orphanDetectionTimeout: number | null // Timeout in ms, null = disabled
  logRetentionDays: number // Days of logs kept on disk, today included (desktop)
  confirmTerminalClose: boolean // Show a confirmation dialog before closing a terminal
  /**
   * Ask before ending a terminal's process. Separate from `confirmTerminalClose`
   * on purpose: that one guards closing a *view* and promises the process keeps
   * running, so turning it off must not also silence the prompt for a kill.
   */
  confirmTerminalTerminate: boolean
  /**
   * When a restored terminal's process is gone (machine restart, Terminal Core
   * restart), relaunch the claude / codex / pi / qin-code session it was
   * running with that agent's resume command instead of a bare shell.
   */
  resumeAgentSessionsOnRestore: boolean
  terminalUrlOpenMode: TerminalUrlOpenMode // Controls how Ctrl/Cmd+Click terminal URLs are opened
  /** Project id used when opening external files (e.g. Finder .md) that are not inside any known project; null = auto-match only. */
  externalFileDefaultProjectId: string | null
  /** Where externally opened files (.md/.html/etc.) open: floating preview window or workspace editor tab. */
  externalFileOpenTarget: DocumentOpenTarget
  /** Where files clicked in terminals / agent chat open: floating preview window or workspace editor tab. */
  terminalFileOpenTarget: DocumentOpenTarget
  sidebarVisible: boolean
  fileExplorerVisible: boolean
  sshPanelVisible: boolean
  cliSessionPanelVisible: boolean
  terminalListPanelVisible: boolean
  /** Remote server bind: localhost (127.0.0.1) or all interfaces (0.0.0.0). */
  remoteBindMode: RemoteBindMode
  /** App-wide color theme family id (without `-light` suffix). */
  colorTheme: string
  /** Light, dark, or follow OS (maps to `{colorTheme}` / `{colorTheme}-light`). */
  appearanceMode: 'light' | 'dark'
  /**
   * Terminal color theme, independent of the UI theme.
   *
   * `null` means "follow the UI theme" and is the default — nullable rather
   * than a concrete id on purpose: a concrete default would pin every terminal
   * to one theme the moment the user changed the UI theme, which is the exact
   * behaviour this setting exists to make opt-in.
   */
  terminalColorTheme: string | null
  /** Whole-UI zoom factor (1.0 = 100%). Scales the entire window like VS Code's window zoom. */
  uiZoomLevel: number
  /** Project list text size in px (file tree +2px); leaves the rest of the UI alone. */
  sidebarFontSize: number
  /** Contrast of UI text against its surface, 0–100. Terminals are unaffected. */
  uiContrast: number
  /** Show the collapsed floating utility ball even when no floating doc/terminal is open. */
  floatingBallVisible: boolean
  /** Floating ball brightness and luminous glow intensity, 0–100. */
  floatingBallGlow: number
  /** User-selected interface language, or follow the operating system. */
  uiLanguage: UiLanguagePreference
  /** ACP turn hard-cap timeout in seconds, or null = use the env var / Rust
   * default (unlimited by default). Set via App Preferences; pushed to the
   * Rust core. */
  acpTurnTimeoutSecs: number | null
  /** Automatically save dirty editor files after edits pause (GH-539). */
  editorAutoSave: boolean
  /** Idle delay in ms before a dirty editor file is auto-saved (GH-539). */
  editorAutoSaveDelayMs: number
  /** ACP per-turn idle timeout in seconds, or null = use the env var / Rust
   * default (unlimited by default). Set via App Preferences; pushed to the
   * Rust core. */
  acpTurnIdleTimeoutSecs: number | null
  /** ACP session/new timeout in seconds, or null = use the env var / Rust
   * default (60s). Set via App Preferences; pushed to the Rust core. */
  acpSessionNewTimeoutSecs: number | null
  /** ACP session reopen (load/resume) timeout in seconds, or null = use the
   * env var / Rust default (60s). Set via App Preferences; pushed to the
   * Rust core. */
  acpSessionReopenTimeoutSecs: number | null
  /** ACP first-prompt warmup timeout in seconds, or null = use the env var /
   * Rust default (45s); 0 disables the warmup entirely. Set via App
   * Preferences; pushed to the Rust core. */
  acpFirstPromptWarmupSecs: number | null
  /** When true (default), first `npx -y` agent launch installs the package
   * into Se's local prefix and later launches skip npx. When false,
   * always run through npx. Pushed to the Rust core. */
  acpPreferLocalNpmInstall: boolean
  /** Start the selected agent and a warm session for the active project at
   * launch, so Agent Chat opens instantly. Off by default: every warm session
   * is an agent process (~140 MB for Claude) even when Agent Chat is never
   * used. Opening the Agent launcher still warms it on demand. */
  acpPrewarm: boolean
}

/** Whole-UI zoom bounds â€” match the native View menu semantics (0.5xâ€“3.0x, 10% steps). */
export const UI_ZOOM_DEFAULT = 1.0
export const UI_ZOOM_MIN = 0.5
export const UI_ZOOM_MAX = 3.0
export const UI_ZOOM_STEP = 0.1

export type AppPanelVisibilitySettingKey =
  | 'sidebarVisible'
  | 'fileExplorerVisible'
  | 'sshPanelVisible'
  | 'cliSessionPanelVisible'
  | 'terminalListPanelVisible'

export type AppSettingsUpdate = Partial<Omit<AppSettings, AppPanelVisibilitySettingKey>>

// Terminal buffer size options
export const BUFFER_SIZE_OPTIONS = [
  { value: 1000, label: '1,000 lines' },
  { value: 3000, label: '3,000 lines' },
  { value: 5000, label: '5,000 lines' },
  { value: 10000, label: '10,000 lines' },
  { value: 25000, label: '25,000 lines' },
  { value: 50000, label: '50,000 lines' }
]

// Font family options for terminal
export const FONT_FAMILY_OPTIONS = [
  { value: 'Menlo, Monaco, "Courier New", monospace', label: 'Menlo' },
  { value: 'Monaco, Menlo, "Courier New", monospace', label: 'Monaco' },
  { value: 'Consolas, "Courier New", monospace', label: 'Consolas' },
  { value: '"Courier New", Courier, monospace', label: 'Courier New' },
  { value: '"Source Code Pro", Menlo, monospace', label: 'Source Code Pro' },
  { value: '"JetBrains Mono", Menlo, monospace', label: 'JetBrains Mono' },
  { value: '"Fira Code", Menlo, monospace', label: 'Fira Code' },
  {
    value: '"MesloLGLDZ Nerd Font Mono", Menlo, monospace',
    label: 'MesloLGLDZ Nerd Font Mono'
  }
]

// Max terminals per project options
export const MAX_TERMINALS_OPTIONS = [
  { value: 5, label: '5 terminals' },
  { value: 10, label: '10 terminals' },
  { value: 15, label: '15 terminals' },
  { value: 20, label: '20 terminals' },
  { value: 50, label: '50 terminals' }
]

// Orphan detection timeout options
export const ORPHAN_TIMEOUT_OPTIONS = [
  { value: 60000, label: '1 minute' },
  { value: 300000, label: '5 minutes' },
  { value: 600000, label: '10 minutes' },
  { value: 1800000, label: '30 minutes' },
  { value: 3600000, label: '1 hour' }
]

// Days of logs kept on disk, today included
export const LOG_RETENTION_OPTIONS = [1, 3, 7, 14, 30, 90]

// Editor auto-save delay options (GH-539)
export const EDITOR_AUTO_SAVE_DELAY_OPTIONS = [
  { value: 500, label: '0.5 seconds' },
  { value: 1000, label: '1 second' },
  { value: 2000, label: '2 seconds' },
  { value: 5000, label: '5 seconds' }
]

// Terminal renderer strategy options
export const TERMINAL_RENDERER_OPTIONS = [
  { value: 'auto', label: 'Auto (Prefer WebGL, DOM fallback)' },
  { value: 'webgl', label: 'WebGL' },
  { value: 'dom', label: 'DOM' }
] as const

// Terminal URL opening mode options
export const TERMINAL_URL_OPEN_MODE_OPTIONS: Array<{
  value: TerminalUrlOpenMode
  label: string
}> = [
  { value: 'system', label: 'System Default Browser' },
  { value: 'se', label: 'Se Browser' }
]

/**
 * The canonical spelling of a persisted `terminalUrlOpenMode`.
 *
 * A settings blob written before the rename still names the built-in browser
 * by its legacy enum member, and that member is deliberately absent from
 * {@link TERMINAL_URL_OPEN_MODE_OPTIONS} — nothing may write it any more. A
 * `<select>` bound straight to the persisted value would therefore match no
 * `<option>` and silently display the first entry ("System Default Browser"),
 * while `openTerminalUrl`'s compatibility read still opens links in the
 * built-in one. The settings UI would state the opposite of what the app does.
 *
 * The membership test is the same `acceptedBrandValues('urlOpenMode')` that
 * `openTerminalUrl` branches on, so display and behaviour cannot disagree.
 * Normalizing for display never writes: the persisted spelling stays on disk
 * until the user picks something, and what they pick is always canonical.
 */
export function normalizeTerminalUrlOpenMode(value: string): TerminalUrlOpenMode {
  return acceptedBrandValues('urlOpenMode').includes(value) ? 'se' : 'system'
}

export const REMOTE_BIND_MODE_OPTIONS: Array<{
  value: RemoteBindMode
  label: string
  description: string
}> = [
  {
    value: 'localhost',
    label: 'Localhost only (127.0.0.1)',
    description: 'Only this machine can connect directly. Safest default.'
  },
  {
    value: 'all',
    label: 'All interfaces (0.0.0.0)',
    description: 'Listen on every network interface. Other devices on your LAN can reach the port.'
  }
]

// ACP turn (hard-cap) timeout options for the App Preferences UI. `null` =
// follow the env var / Rust default (unlimited); a number is the override in
// seconds.
export const ACP_TURN_TIMEOUT_OPTIONS: Array<{
  value: number | null
  label: string
}> = [
  { value: null, label: 'Environment/default (unlimited)' },
  { value: 3600, label: '1 hour' },
  { value: 7200, label: '2 hours' },
  { value: 21600, label: '6 hours' },
  { value: 86400, label: '24 hours' },
  { value: 31536000, label: '1 year' }
]

// ACP turn idle-timeout options (the silent-turn window). `null` = follow the
// env var / Rust default (unlimited); a number is the override in seconds.
export const ACP_TURN_IDLE_TIMEOUT_OPTIONS: Array<{
  value: number | null
  label: string
}> = [
  { value: null, label: 'Environment/default (unlimited)' },
  { value: 300, label: '5 minutes' },
  { value: 600, label: '10 minutes' },
  { value: 900, label: '15 minutes' },
  { value: 1800, label: '30 minutes' },
  { value: 3600, label: '1 hour' }
]

// ACP session/new timeout options. `null` = follow the env var / Rust default
// (60 seconds); a number is the override in seconds.
export const ACP_SESSION_NEW_TIMEOUT_OPTIONS: Array<{
  value: number | null
  label: string
}> = [
  { value: null, label: 'Environment/default (60 seconds)' },
  { value: 30, label: '30 seconds' },
  { value: 60, label: '1 minute' },
  { value: 120, label: '2 minutes' },
  { value: 300, label: '5 minutes' }
]

// ACP session reopen (load/resume) timeout options. `null` = follow the env
// var / Rust default (60 seconds); a number is the override in seconds.
export const ACP_SESSION_REOPEN_TIMEOUT_OPTIONS: Array<{
  value: number | null
  label: string
}> = [
  { value: null, label: 'Environment/default (60 seconds)' },
  { value: 30, label: '30 seconds' },
  { value: 60, label: '1 minute' },
  { value: 120, label: '2 minutes' },
  { value: 300, label: '5 minutes' }
]

// ACP first-prompt warmup timeout options. `null` = follow the env var / Rust
// default (45 seconds); 0 disables the warmup entirely; a positive number is
// the override in seconds.
export const ACP_FIRST_PROMPT_WARMUP_OPTIONS: Array<{
  value: number | null
  label: string
}> = [
  { value: null, label: 'Environment/default (45 seconds)' },
  { value: 0, label: 'Disabled' },
  { value: 15, label: '15 seconds' },
  { value: 45, label: '45 seconds' },
  { value: 120, label: '2 minutes' }
]

// Default application settings
// Symbol font choices offered in App Preferences; values are CSS family lists.
export const SYMBOL_FONT_OPTIONS = [
  { value: '', label: 'Auto (Nerd Font fallback)' },
  { value: 'none', label: 'None' },
  {
    value: '"MesloLGLDZ Nerd Font Mono", "MesloLGLDZ Nerd Font"',
    label: 'MesloLGLDZ Nerd Font'
  },
  { value: '"MesloLGS NF", "MesloLGL NF", "MesloLGM NF"', label: 'MesloLGS NF' },
  {
    value: '"JetBrainsMono Nerd Font", "JetBrainsMono Nerd Font Mono"',
    label: 'JetBrainsMono Nerd Font'
  },
  { value: '"FiraCode Nerd Font", "FiraCode Nerd Font Mono"', label: 'FiraCode Nerd Font' },
  { value: '"Hack Nerd Font", "Hack Nerd Font Mono"', label: 'Hack Nerd Font' },
  { value: '"Symbols Nerd Font", "Symbols Nerd Font Mono"', label: 'Symbols Nerd Font' }
]

export const DEFAULT_APP_SETTINGS: AppSettings = {
  terminalFontFamily: 'Menlo, Monaco, "Courier New", monospace',
  terminalSymbolFontFamily: '',
  terminalFontSize: 14,
  terminalBufferSize: 3000,
  terminalRenderer: 'webgl',
  terminalScreenReaderMode: false,
  terminalImages: true,
  defaultShell: '',
  defaultProjectColor: 'blue',
  projectSortMode: 'name',
  maxTerminalsPerProject: 10,
  orphanDetectionEnabled: true,
  orphanDetectionTimeout: 600000, // 10 minutes
  logRetentionDays: 7,
  confirmTerminalClose: true,
  confirmTerminalTerminate: true,
  resumeAgentSessionsOnRestore: true,
  terminalUrlOpenMode: 'system',
  externalFileDefaultProjectId: null,
  externalFileOpenTarget: 'floating',
  terminalFileOpenTarget: 'floating',
  sidebarVisible: true,
  fileExplorerVisible: true,
  sshPanelVisible: true,
  cliSessionPanelVisible: false,
  terminalListPanelVisible: false,
  remoteBindMode: 'localhost',
  colorTheme: brandCanonical().themeId,
  appearanceMode: 'dark',
  terminalColorTheme: null,
  uiZoomLevel: UI_ZOOM_DEFAULT,
  sidebarFontSize: SIDEBAR_FONT_SIZE_DEFAULT,
  uiContrast: UI_CONTRAST_DEFAULT,
  floatingBallVisible: true,
  floatingBallGlow: FLOATING_BALL_GLOW_DEFAULT,
  uiLanguage: 'system',
  acpTurnTimeoutSecs: null,
  editorAutoSave: false,
  editorAutoSaveDelayMs: 1000,
  acpTurnIdleTimeoutSecs: null,
  acpSessionNewTimeoutSecs: null,
  acpSessionReopenTimeoutSecs: null,
  acpFirstPromptWarmupSecs: null,
  acpPreferLocalNpmInstall: true,
  acpPrewarm: false
}

// Persistence key for app settings
export const APP_SETTINGS_KEY = 'settings/app'

// Where a shortcut is listened for. Global shortcuts fire from any focus
// (including the terminal); scoped ones only while that surface has focus, so
// the same key may mean different things in different scopes.
export type ShortcutScope = 'global' | 'terminal' | 'fileExplorer'

/**
 * Policy governing shortcut keys that can collide with interactive terminal TUI
 * apps (vim, emacs, tmux, fzf, Claude Code, Codex, readline) when a terminal has focus.
 *  - `'app-first'`: Se handles bound shortcuts before forwarding to the PTY (default).
 *  - `'terminal-first'`: TUI-conflicting shortcuts pass through to the terminal PTY.
 */
export type TerminalShortcutPolicy = 'app-first' | 'terminal-first'

// Keyboard shortcut definition

/** Grouping used by the shortcuts UI; plugin-contributed entries leave it unset. */
export type ShortcutCategory =
  | 'terminal'
  | 'panes'
  | 'workspace'
  | 'navigation'
  | 'editor'
  | 'worktree'
  | 'appearance'
  | 'plugins'

export interface KeyboardShortcut {
  id: string
  category?: ShortcutCategory
  label: string
  description: string
  defaultKey: string // Normalized format: "ctrl+k", "ctrl+shift+p"; '' = unbound
  customKey?: string // User's custom binding, undefined = use default
  scope?: ShortcutScope // undefined = 'global'
  /** Whether this shortcut still fires when focus is inside a text input/textarea. */
  allowInTextField?: boolean
  /** Whether this shortcut still fires when focus is inside an agent chat prompt composer. */
  runsInChatPrompt?: boolean
  /** True when the action's shortcut commonly collides with terminal/TUI bindings. */
  tuiConflict?: boolean
}

// All keyboard shortcuts configuration
export type KeyboardShortcutsConfig = Record<string, KeyboardShortcut>

// Default keyboard shortcuts matching current WorkspaceDashboard handlers
export const DEFAULT_KEYBOARD_SHORTCUTS: KeyboardShortcutsConfig = {
  commandPalette: {
    id: 'commandPalette',
    category: 'workspace',
    label: 'Command Palette',
    description: 'Open the command palette for quick actions',
    defaultKey: 'ctrl+k',
    allowInTextField: true,
    runsInChatPrompt: true,
    tuiConflict: true
  },
  commandPaletteAlt: {
    id: 'commandPaletteAlt',
    category: 'workspace',
    label: 'Command Palette (Alt)',
    description: 'Open command palette (VS Code style)',
    defaultKey: 'ctrl+shift+p',
    allowInTextField: true,
    runsInChatPrompt: true
  },
  terminalSearch: {
    id: 'terminalSearch',
    category: 'terminal',
    label: 'Terminal Search',
    description: 'Search within terminal output',
    defaultKey: 'ctrl+f',
    allowInTextField: false,
    runsInChatPrompt: false,
    tuiConflict: true
  },
  commandHistory: {
    id: 'commandHistory',
    category: 'terminal',
    label: 'Command History',
    description: 'Search command history',
    defaultKey: 'ctrl+r',
    allowInTextField: false,
    runsInChatPrompt: false,
    tuiConflict: true
  },
  newProject: {
    id: 'newProject',
    category: 'workspace',
    label: 'New Project',
    description: 'Create a new project',
    defaultKey: 'ctrl+n',
    allowInTextField: false,
    runsInChatPrompt: false,
    tuiConflict: true
  },
  saveSnapshot: {
    id: 'saveSnapshot',
    category: 'workspace',
    label: 'Save Workspace Snapshot',
    description: 'Save a snapshot of the current workspace layout',
    defaultKey: ''
  },
  openProjectSettings: {
    id: 'openProjectSettings',
    category: 'workspace',
    label: 'Project Settings',
    description: 'Open settings for the active project',
    defaultKey: ''
  },
  openAppPreferences: {
    id: 'openAppPreferences',
    category: 'workspace',
    label: 'App Preferences',
    description: 'Open global application preferences',
    defaultKey: 'ctrl+,'
  },
  openShortcutMenu: {
    id: 'openShortcutMenu',
    category: 'workspace',
    label: 'Keyboard Shortcuts',
    description: 'Open the quick keyboard shortcuts menu',
    defaultKey: 'ctrl+/'
  },
  newTerminal: {
    id: 'newTerminal',
    category: 'terminal',
    label: 'New Terminal',
    description: 'Create a new terminal in the active pane',
    defaultKey: 'ctrl+t'
  },
  agentLauncher: {
    id: 'agentLauncher',
    category: 'terminal',
    label: 'Agent Launcher',
    description: 'Show or hide the agent launcher in the active pane',
    defaultKey: 'ctrl+shift+t'
  },
  launchAgent: {
    id: 'launchAgent',
    category: 'terminal',
    label: 'Launch Agent',
    description: 'Open the CLI agent launcher picker',
    defaultKey: ''
  },
  newBrowserTab: {
    id: 'newBrowserTab',
    category: 'terminal',
    label: 'New Browser Tab',
    description: 'Create a new browser tab',
    defaultKey: 'ctrl+shift+n'
  },
  nextTerminal: {
    id: 'nextTerminal',
    category: 'terminal',
    label: 'Next Tab',
    description: 'Switch to next tab (terminal or editor) using the Tauri-safe fallback',
    defaultKey: 'ctrl+pagedown'
  },
  prevTerminal: {
    id: 'prevTerminal',
    category: 'terminal',
    label: 'Previous Tab',
    description: 'Switch to previous tab (terminal or editor) using the Tauri-safe fallback',
    defaultKey: 'ctrl+pageup'
  },
  terminalSwitcher: {
    id: 'terminalSwitcher',
    category: 'terminal',
    label: 'Switch Terminal',
    description: 'Search every terminal by name or project and jump to it',
    defaultKey: 'ctrl+shift+e'
  },
  lastTerminal: {
    id: 'lastTerminal',
    category: 'terminal',
    label: 'Last Terminal',
    description: 'Jump back to the previously active terminal, wherever it lives',
    // Not ctrl+tab: on macOS the store aliases ctrl+X config to ⌘+X, and ⌘⇧Tab
    // is the OS app switcher. ctrl+shift+l is free on both surfaces and leaves
    // the shell's own Ctrl+L (clear) untouched.
    defaultKey: 'ctrl+shift+l'
  },
  zoomIn: {
    id: 'zoomIn',
    category: 'appearance',
    label: 'Zoom In',
    description: 'Zoom in the entire UI',
    defaultKey: 'ctrl+='
  },
  zoomOut: {
    id: 'zoomOut',
    category: 'appearance',
    label: 'Zoom Out',
    description: 'Zoom out the entire UI',
    defaultKey: 'ctrl+-'
  },
  zoomReset: {
    id: 'zoomReset',
    category: 'appearance',
    label: 'Reset Zoom',
    description: 'Reset the whole-UI zoom to 100%',
    defaultKey: 'ctrl+0'
  },
  sidebarToggle: {
    id: 'sidebarToggle',
    category: 'workspace',
    label: 'Toggle Sidebar',
    description: 'Show or hide the project sidebar',
    defaultKey: 'ctrl+shift+b'
  },
  closeTab: {
    id: 'closeTab',
    category: 'terminal',
    label: 'Close Tab',
    description: 'Close the active tab (terminal, editor, or browser)',
    defaultKey: 'ctrl+w'
  },
  saveFile: {
    id: 'saveFile',
    category: 'editor',
    label: 'Save File',
    description: 'Save the current editor file',
    defaultKey: 'ctrl+s'
  },
  toggleFileExplorer: {
    id: 'toggleFileExplorer',
    category: 'workspace',
    label: 'Toggle File Explorer',
    description: 'Show or hide the file explorer panel',
    defaultKey: 'ctrl+b'
  },
  toggleCliSessionPanel: {
    id: 'toggleCliSessionPanel',
    category: 'workspace',
    label: 'Toggle CLI Sessions',
    description: 'Show or hide the CLI session vault panel',
    defaultKey: 'ctrl+shift+h'
  },
  fileExplorerRename: {
    id: 'fileExplorerRename',
    category: 'editor',
    label: 'Rename File',
    description: 'Rename selected file',
    defaultKey: 'f2',
    scope: 'fileExplorer'
  },
  fileExplorerDelete: {
    id: 'fileExplorerDelete',
    category: 'editor',
    label: 'Delete Files',
    description: 'Delete selected files',
    defaultKey: 'delete',
    scope: 'fileExplorer'
  },

  // Pane shortcuts. `cmd+` (not `ctrl+`) keeps them macOS-only by default:
  // on Windows/Linux ctrl+d is the shell's EOF and must reach the terminal.
  splitRight: {
    id: 'splitRight',
    category: 'panes',
    label: 'Split Right',
    description: 'Open a new terminal in a pane to the right',
    defaultKey: 'cmd+d'
  },
  splitDown: {
    id: 'splitDown',
    category: 'panes',
    label: 'Split Down',
    description: 'Open a new terminal in a pane below',
    defaultKey: 'cmd+shift+d'
  },
  focusPaneLeft: {
    id: 'focusPaneLeft',
    category: 'panes',
    label: 'Focus Pane Left',
    description: 'Move focus to the pane on the left',
    defaultKey: 'cmd+alt+arrowleft'
  },
  focusPaneRight: {
    id: 'focusPaneRight',
    category: 'panes',
    label: 'Focus Pane Right',
    description: 'Move focus to the pane on the right',
    defaultKey: 'cmd+alt+arrowright'
  },
  focusPaneUp: {
    id: 'focusPaneUp',
    category: 'panes',
    label: 'Focus Pane Above',
    description: 'Move focus to the pane above',
    defaultKey: 'cmd+alt+arrowup'
  },
  focusPaneDown: {
    id: 'focusPaneDown',
    category: 'panes',
    label: 'Focus Pane Below',
    description: 'Move focus to the pane below',
    defaultKey: 'cmd+alt+arrowdown'
  },
  focusPaneNext: {
    id: 'focusPaneNext',
    category: 'panes',
    label: 'Next Pane',
    description: 'Move focus to the next pane',
    defaultKey: 'cmd+]'
  },
  focusPanePrev: {
    id: 'focusPanePrev',
    category: 'panes',
    label: 'Previous Pane',
    description: 'Move focus to the previous pane',
    defaultKey: 'cmd+['
  },
  togglePaneZoom: {
    id: 'togglePaneZoom',
    category: 'panes',
    label: 'Maximize Pane',
    description: 'Maximize the active pane or restore the split layout',
    defaultKey: 'cmd+shift+enter'
  },
  clearTerminal: {
    id: 'clearTerminal',
    category: 'terminal',
    label: 'Clear Terminal',
    description: 'Clear the focused terminal screen and scrollback',
    defaultKey: '',
    scope: 'terminal'
  },
  toggleTerminalList: {
    id: 'toggleTerminalList',
    category: 'terminal',
    label: 'Toggle Terminal List',
    description: 'Show or hide the terminal list panel',
    defaultKey: ''
  },
  recoverTerminals: {
    id: 'recoverTerminals',
    category: 'terminal',
    label: 'Recover Terminals',
    description: 'Reconnect and recover unresponsive terminals',
    defaultKey: ''
  },
  reloadAndRecover: {
    id: 'reloadAndRecover',
    category: 'terminal',
    label: 'Reload & Recover',
    description: 'Reload the window and recover active terminals',
    defaultKey: ''
  },

  // Worktree shortcuts
  worktreeCreate: {
    id: 'worktreeCreate',
    category: 'worktree',
    label: 'Create Worktree',
    description: 'Open the new worktree creation modal',
    defaultKey: 'ctrl+shift+alt+n'
  },
  worktreeSwitchNext: {
    id: 'worktreeSwitchNext',
    category: 'worktree',
    label: 'Switch to Next Worktree',
    description: 'Cycle to the next worktree in the sidebar',
    defaultKey: 'ctrl+shift+arrowdown'
  },
  worktreeSwitchPrev: {
    id: 'worktreeSwitchPrev',
    category: 'worktree',
    label: 'Switch to Previous Worktree',
    description: 'Cycle to the previous worktree in the sidebar',
    defaultKey: 'ctrl+shift+arrowup'
  },
  worktreeOpenTerminal: {
    id: 'worktreeOpenTerminal',
    category: 'worktree',
    label: 'Open Terminal in Worktree',
    description: 'Spawn a new terminal in the active worktree',
    defaultKey: 'ctrl+shift+alt+t'
  },
  worktreeMergeToMain: {
    id: 'worktreeMergeToMain',
    category: 'worktree',
    label: 'Merge Worktree to Main',
    description: 'Start merge workflow: worktree branch to main',
    defaultKey: 'ctrl+shift+m'
  },
  worktreeSyncMain: {
    id: 'worktreeSyncMain',
    category: 'worktree',
    label: 'Sync Main into Worktree',
    description: 'Start merge workflow: main into worktree branch',
    defaultKey: 'ctrl+shift+alt+s'
  },
  worktreeArchive: {
    id: 'worktreeArchive',
    category: 'worktree',
    label: 'Archive Active Worktree',
    description: 'Archive the current active worktree',
    defaultKey: 'ctrl+shift+alt+a'
  },
  worktreeSwitchRoot: {
    id: 'worktreeSwitchRoot',
    category: 'worktree',
    label: 'Switch to Project Root',
    description: 'Switch active context to the project root directory',
    defaultKey: 'ctrl+shift+home'
  },
  jumpToNextAttention: {
    id: 'jumpToNextAttention',
    category: 'navigation',
    label: 'Jump to Next Attention',
    description: 'Jump to the next terminal or agent waiting for your input',
    defaultKey: 'ctrl+shift+u',
    allowInTextField: true,
    runsInChatPrompt: true
  },
  toggleTerminalChatView: {
    id: 'toggleTerminalChatView',
    category: 'terminal',
    label: 'Toggle Terminal / Chat View',
    description: 'Switch the active terminal tab between terminal and chat view',
    defaultKey: 'ctrl+alt+j',
    allowInTextField: true,
    runsInChatPrompt: true
  },
  toggleFloatingTerminal: {
    id: 'toggleFloatingTerminal',
    category: 'terminal',
    label: 'Toggle Floating Terminal',
    description: 'Show or hide the global floating quick terminal overlay',
    defaultKey: 'ctrl+alt+a',
    allowInTextField: true,
    runsInChatPrompt: true
  },
  equalizePaneSizes: {
    id: 'equalizePaneSizes',
    category: 'panes',
    label: 'Equalize Pane Sizes',
    description: 'Reset split panes to equal proportions',
    defaultKey: 'ctrl+shift+0',
    allowInTextField: false,
    runsInChatPrompt: false
  },
  resizePaneLeft: {
    id: 'resizePaneLeft',
    category: 'panes',
    label: 'Resize Pane Left',
    description: 'Adjust the active pane boundary to the left',
    defaultKey: 'ctrl+shift+alt+arrowleft',
    allowInTextField: false,
    runsInChatPrompt: false
  },
  resizePaneRight: {
    id: 'resizePaneRight',
    category: 'panes',
    label: 'Resize Pane Right',
    description: 'Adjust the active pane boundary to the right',
    defaultKey: 'ctrl+shift+alt+arrowright',
    allowInTextField: false,
    runsInChatPrompt: false
  },
  resizePaneUp: {
    id: 'resizePaneUp',
    category: 'panes',
    label: 'Resize Pane Up',
    description: 'Adjust the active pane boundary upward',
    defaultKey: 'ctrl+shift+alt+arrowup',
    allowInTextField: false,
    runsInChatPrompt: false
  },
  resizePaneDown: {
    id: 'resizePaneDown',
    category: 'panes',
    label: 'Resize Pane Down',
    description: 'Adjust the active pane boundary downward',
    defaultKey: 'ctrl+shift+alt+arrowdown',
    allowInTextField: false,
    runsInChatPrompt: false
  },
  openPortsPanel: {
    id: 'openPortsPanel',
    category: 'workspace',
    label: 'Open Ports Panel',
    description: 'Show listening local and forwarded ports for the active worktree',
    defaultKey: 'ctrl+alt+p',
    allowInTextField: true,
    runsInChatPrompt: true,
    tuiConflict: true
  },
  openAgentStatusDrawer: {
    id: 'openAgentStatusDrawer',
    category: 'workspace',
    label: 'Open Agent Status Drawer',
    description: 'Toggle the global agent status drawer',
    defaultKey: 'ctrl+shift+a',
    allowInTextField: true,
    runsInChatPrompt: true
  },
  colorThemePicker: {
    id: 'colorThemePicker',
    category: 'appearance',
    label: 'Change Color Theme',
    description: 'Open the color theme picker with live preview',
    defaultKey: 'ctrl+alt+t'
  },
  openWorkspace: {
    id: 'openWorkspace',
    category: 'navigation',
    label: 'Workspace',
    description: 'Switch to the main terminal workspace',
    defaultKey: ''
  },
  openConversations: {
    id: 'openConversations',
    category: 'navigation',
    label: 'Conversations',
    description: 'Open the conversations view',
    defaultKey: ''
  },
  openTerminalBoard: {
    id: 'openTerminalBoard',
    category: 'navigation',
    label: 'Terminal Board',
    description: 'Open the cross-project terminal board',
    defaultKey: ''
  },
  openQuickTerminals: {
    id: 'openQuickTerminals',
    category: 'navigation',
    label: 'Quick Terminals',
    description: 'Open quick terminals',
    defaultKey: ''
  },
  openPlugins: {
    id: 'openPlugins',
    category: 'navigation',
    label: 'Plugins',
    description: 'Open the plugins manager',
    defaultKey: ''
  },
  openSnapshots: {
    id: 'openSnapshots',
    category: 'navigation',
    label: 'Snapshots',
    description: 'Open workspace snapshots',
    defaultKey: ''
  },
  openScheduledTasks: {
    id: 'openScheduledTasks',
    category: 'navigation',
    label: 'Scheduled Tasks',
    description: 'Open scheduled tasks',
    defaultKey: ''
  },
  openSkills: {
    id: 'openSkills',
    category: 'navigation',
    label: 'Skills',
    description: 'Open the skills hub',
    defaultKey: ''
  },
  openMcp: {
    id: 'openMcp',
    category: 'navigation',
    label: 'MCP Servers',
    description: 'Open MCP server management',
    defaultKey: ''
  },
  openAiChannels: {
    id: 'openAiChannels',
    category: 'navigation',
    label: 'AI Channels',
    description: 'Open AI provider channels',
    defaultKey: ''
  }
}

// Persistence key for keyboard shortcuts
export const KEYBOARD_SHORTCUTS_KEY = 'settings/keyboard-shortcuts'

// Persistence key for the selected keybinding scheme id
export const KEYBINDING_SCHEME_KEY = 'settings/keybinding-scheme'

// Persistence key for terminal shortcut conflict policy (app-first | terminal-first)
export const TERMINAL_SHORTCUT_POLICY_KEY = 'settings/terminal-shortcut-policy'
