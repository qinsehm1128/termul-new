import type { TerminalAgentSession } from './cli-session.types'
import type { TerminalModes } from './ipc.types'
import type { AgentDescriptorRef } from './session-workspace.types'
import type { TerminalScreenEngine } from './terminal-screen.types'

// Persisted terminal data (subset of Terminal for storage)
export interface PersistedTerminal {
  id: string
  name: string
  shell: string
  cwd?: string
  /** Host PTY id for project-scope terminals only. Never written for conversation terminals. */
  ptyId?: string
  /**
   * Stable canvas card key. A renderer id is remapped on every restore and a PTY id
   * is a host handle, so neither may key a saved card. Auto-save writes it only when
   * it differs from `id` (a fresh terminal needs no duplicate); a record without it
   * starts from its own `id`, so a pre-existing layout keeps a stable key too.
   */
  canvasId?: string
  scrollback?: string[] // Legacy text snapshot for restoration fallback
  transcript?: string // Raw PTY transcript for ANSI/styling-preserving restoration; cap at renderer MAX_TRANSCRIPT_CHARS to avoid unbounded persistence
  /**
   * Captured DEC private-mode snapshot (R3). Replayed before `scrollback` on
   * restore via `buildRehydrateSequences` so an alt-screen TUI (vim/tmux/less)
   * screen/modes survive refresh. Optional — absence degrades to content-only.
   */
  modes?: TerminalModes
  // ADR-004.4: terminal-native agent metadata. Persisted so a restored agent
  // terminal re-spawns the agent TUI — but the seed prompt is intentionally NOT
  // persisted, so restore boots the agent fresh rather than re-submitting a
  // stale task. Restore-prompt suppression is enforced in use-terminal-restore.
  kind?: 'shell' | 'agent'
  agentId?: string
  agentName?: string
  agentProgram?: string
  agentArgs?: string[]
  /**
   * The agent session last seen running in this terminal. Restore uses it only
   * when the process is gone, to reopen that session rather than a bare shell.
   */
  agentSession?: TerminalAgentSession
  /** Passive host reference survives cold hydration without runtime session state. */
  agentDescriptor?: AgentDescriptorRef
}

// Default scrollback limit to prevent excessive storage
export const DEFAULT_SCROLLBACK_LIMIT = 10000

// Stored at terminals/{projectId}.json
export interface PersistedTerminalLayout {
  activeTerminalId: string | null
  terminals: PersistedTerminal[]
  updatedAt: string // ISO timestamp
}

// Window position and size state
export interface WindowState {
  x: number
  y: number
  width: number
  height: number
  isMaximized: boolean
}

// Persisted snapshot data (subset of Snapshot for storage)
export interface PersistedSnapshot {
  id: string
  projectId: string
  name: string
  description?: string
  createdAt: string // ISO timestamp
  terminals: PersistedTerminal[]
  activeTerminalId: string | null
  tag?: 'stable' | 'base'
}

// Stored at snapshots/{projectId}.json
export interface PersistedSnapshotList {
  snapshots: PersistedSnapshot[]
  updatedAt: string // ISO timestamp
}

// Keys used for persistence storage
export const PersistenceKeys = {
  terminals: (projectId: string): string => `terminals/${projectId}`,
  snapshots: (projectId: string): string => `snapshots/${projectId}`,
  projects: 'projects',
  settings: 'settings',
  windowState: 'window-state',
  // ADR-004.3 / ADR-004.6: user-defined terminal-native agent definitions.
  customAgents: 'agents/custom',
  // Last-selected agent in the launcher (persisted across sessions).
  // GH-289: value shape is `LastSelectedAgent` ({ agentId, mode }); legacy
  // records carrying only `{ agentId }` are read as `mode: 'cli'`.
  lastSelectedAgent: 'agents/last-selected',
  // Last composer selections (model, thinking level, config, mode, worktree
  // isolation + base branch) per agent-config-id. Restored on launcher mount
  // so the next chat starts with the user's last pick regardless of which
  // surface (launcher or running chatbox) set it.
  lastComposerOptions: (configId: string): string => `agents/composer-options/${configId}`,
  // Last composer selections for one Conversation (agent + model/mode/config).
  // Restored on closed-history reopen and reconnect so this chat keeps its own
  // last run, not the global last pick for the agent.
  conversationComposer: (conversationId: string): string =>
    `conversations/composer-options/${conversationId}`,
  // Per-agent default extra argv used when resuming a scanned CLI session.
  cliResumeDefaults: 'agents/cli-resume-defaults',
  // Mobile file explorer: last folder the user navigated into, per project.
  // Restored on drawer reopen across close/reopen and page reloads (web only).
  mobileFileExplorerFolder: (projectId: string): string => `mobile-file-explorer/${projectId}`,
  // Folders projects were cloned into, most recent first (new-project dialog).
  cloneParentDirs: 'projects/clone-parent-dirs'
} as const

// GH-289: persisted launcher selection — the chosen agent plus its call mode.
// Legacy persisted values may be `{ agentId }` only (migrated to mode 'cli').
export interface LastSelectedAgent {
  agentId: string
  mode: 'cli' | 'acp'
}

// Persisted composer selections per agent-config-id. Written by both the
// launcher (pre-launch pending options + worktree isolation) and the store
// setters (running-chatbox model/mode/config changes). Restored on launcher
// mount. All fields optional — an absent field means "use agent default".
export interface PersistedComposerOptions {
  modelId?: string
  modeId?: string
  configValues?: Record<string, string>
  isolationMode?: 'current' | 'worktree'
  baseBranch?: string | null
}

/** Per-conversation composer snapshot, including display names for closed-session chips. */
export interface ConversationComposerSnapshot {
  agentConfigId?: string
  modelId?: string
  modelName?: string
  modeId?: string
  modeName?: string
  configValues?: Record<string, string>
  configLabels?: Record<string, { optionName?: string; valueName?: string }>
}

// Persisted project data (stored at projects.json)
export interface PersistedProjectData {
  projects: PersistedProject[]
  groups?: PersistedProjectGroup[]
  activeProjectId: string
  activeGroupId?: string | null
  updatedAt: string // ISO timestamp
}

export interface PersistedProjectGroup {
  id: string
  name: string
  projectIds: string[]
  preferredProjectId?: string
  isCollapsed?: boolean
  color?: string
}

export interface PersistedEnvVariable {
  key: string
  value: string
  isSecret?: boolean
}

// Minimal project data for persistence (matches Project from renderer)
export interface PersistedProject {
  id: string
  name: string
  color: string
  path?: string
  isArchived?: boolean
  gitBranch?: string
  defaultShell?: string
  terminalScreenEngine?: TerminalScreenEngine
  envVars?: PersistedEnvVariable[]
  // Worktree fields (added by worktree feature)
  worktrees?: PersistedWorktree[]
  activeWorktreeId?: string | null
  // Git detection (cached)
  isGitRepo?: boolean
}

// ============================================================================
// Worktree Persistence Types
// ============================================================================

/**
 * Persisted worktree data (subset of Worktree for storage)
 * Stored as part of the project record — no separate persistence hook.
 */
export interface PersistedWorktree {
  id: string
  name: string
  branch: string
  path: string
  createdAt: string // ISO timestamp
}
