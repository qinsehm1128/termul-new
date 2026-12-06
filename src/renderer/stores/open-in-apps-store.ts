import { create } from 'zustand'

export type BuiltinOpenInAppId = 'finder' | 'cursor' | 'vscode' | 'zed' | 'ghostty' | 'iterm'
export type OpenInAppKind = 'file-manager' | 'editor' | 'terminal' | 'custom'

export interface OpenInAppDefinition {
  id: string
  name: string
  kind: OpenInAppKind
  /** CLI executable or launch command (e.g. 'cursor', 'code', 'zed', 'open'). */
  command: string
  /** Optional macOS application bundle display name (used with `open -a <macApp>`). */
  macApp?: string
  /** Optional argument template; `{path}` is replaced with the target path. */
  argsTemplate?: string[]
  /** Optional URI scheme for remote SSH opening (e.g. 'cursor', 'vscode', 'zed'). */
  remoteUriScheme?: string
  enabled: boolean
  isBuiltIn: boolean
}

export type TerminalLinkClickAction =
  | 'popover'
  | 'open-in-app-browser'
  | 'open-in-system-browser'
  | 'pass-to-terminal'

export type TerminalLinkMiddleClickAction =
  | 'none'
  | 'open-in-app-browser'
  | 'open-in-system-browser'
  | 'copy'
  | 'popover'

export type TerminalFileLinkClickAction =
  | 'popover'
  | 'open-in-editor'
  | 'open-in-external'
  | 'reveal-in-finder'
  | 'pass-to-terminal'

export interface TerminalLinkBehaviorPrefs {
  /** Action on plain left-click of a URL in the terminal. Cmd/Ctrl+Click always opens directly. */
  leftClickUrl: TerminalLinkClickAction
  /** Action on middle-click of a URL in the terminal. */
  middleClickUrl: TerminalLinkMiddleClickAction
  /** Action on plain click of a file/directory path link in the terminal. */
  leftClickFile: TerminalFileLinkClickAction
  /** Whether Cmd/Ctrl+Shift+Click opens the path with the OS default application. */
  cmdShiftClickOpensSystem: boolean
}

export const DEFAULT_TERMINAL_LINK_BEHAVIOR_PREFS: TerminalLinkBehaviorPrefs = {
  leftClickUrl: 'popover',
  middleClickUrl: 'open-in-system-browser',
  leftClickFile: 'open-in-editor',
  cmdShiftClickOpensSystem: true
}

export const MAX_CUSTOM_OPEN_IN_APPS = 8
export const OPEN_IN_APPS_STORAGE_KEY = 'se:open-in-apps:v1'

export const BUILTIN_OPEN_IN_APPS: readonly OpenInAppDefinition[] = [
  {
    id: 'finder',
    name: 'Finder',
    kind: 'file-manager',
    command: 'open',
    macApp: 'Finder',
    argsTemplate: ['-R', '{path}'],
    enabled: true,
    isBuiltIn: true
  },
  {
    id: 'cursor',
    name: 'Cursor',
    kind: 'editor',
    command: 'cursor',
    macApp: 'Cursor',
    argsTemplate: ['{path}'],
    remoteUriScheme: 'cursor',
    enabled: true,
    isBuiltIn: true
  },
  {
    id: 'vscode',
    name: 'VS Code',
    kind: 'editor',
    command: 'code',
    macApp: 'Visual Studio Code',
    argsTemplate: ['{path}'],
    remoteUriScheme: 'vscode',
    enabled: true,
    isBuiltIn: true
  },
  {
    id: 'zed',
    name: 'Zed',
    kind: 'editor',
    command: 'zed',
    macApp: 'Zed',
    argsTemplate: ['{path}'],
    remoteUriScheme: 'zed',
    enabled: true,
    isBuiltIn: true
  },
  {
    id: 'ghostty',
    name: 'Ghostty',
    kind: 'terminal',
    command: 'ghostty',
    macApp: 'Ghostty',
    argsTemplate: ['--working-directory={path}'],
    enabled: true,
    isBuiltIn: true
  },
  {
    id: 'iterm',
    name: 'iTerm',
    kind: 'terminal',
    command: 'iterm',
    macApp: 'iTerm',
    argsTemplate: ['{path}'],
    enabled: true,
    isBuiltIn: true
  }
] as const

interface PersistedOpenInState {
  disabledBuiltinIds: string[]
  customApps: OpenInAppDefinition[]
  defaultAppId: string
  terminalLinkPrefs: TerminalLinkBehaviorPrefs
}

const DEFAULT_PERSISTED: PersistedOpenInState = {
  disabledBuiltinIds: [],
  customApps: [],
  defaultAppId: 'cursor',
  terminalLinkPrefs: { ...DEFAULT_TERMINAL_LINK_BEHAVIOR_PREFS }
}

function loadPersisted(): PersistedOpenInState {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_PERSISTED }
    const raw = localStorage.getItem(OPEN_IN_APPS_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_PERSISTED }
    const parsed = JSON.parse(raw) as Partial<PersistedOpenInState>
    const customApps = Array.isArray(parsed.customApps)
      ? parsed.customApps
          .filter(
            (a): a is OpenInAppDefinition =>
              Boolean(a) &&
              typeof a.id === 'string' &&
              typeof a.name === 'string' &&
              typeof a.command === 'string'
          )
          .slice(0, MAX_CUSTOM_OPEN_IN_APPS)
          .map((a) => ({ ...a, isBuiltIn: false }))
      : []
    const disabledBuiltinIds = Array.isArray(parsed.disabledBuiltinIds)
      ? parsed.disabledBuiltinIds.filter((id): id is string => typeof id === 'string')
      : []
    return {
      disabledBuiltinIds,
      customApps,
      defaultAppId:
        typeof parsed.defaultAppId === 'string' && parsed.defaultAppId
          ? parsed.defaultAppId
          : DEFAULT_PERSISTED.defaultAppId,
      terminalLinkPrefs: {
        ...DEFAULT_TERMINAL_LINK_BEHAVIOR_PREFS,
        ...(parsed.terminalLinkPrefs ?? {})
      }
    }
  } catch {
    return { ...DEFAULT_PERSISTED }
  }
}

function savePersisted(state: PersistedOpenInState): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(OPEN_IN_APPS_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage quota/availability errors.
  }
}

export interface AddCustomOpenInAppInput {
  name: string
  command: string
  kind?: OpenInAppKind
  macApp?: string
  argsTemplate?: string[]
  remoteUriScheme?: string
  enabled?: boolean
}

export type AddCustomOpenInAppResult =
  | { ok: true; app: OpenInAppDefinition }
  | { ok: false; error: string }

export interface OpenInAppsState {
  disabledBuiltinIds: string[]
  customApps: OpenInAppDefinition[]
  defaultAppId: string
  /** Optional runtime installation map populated by desktop app detection. */
  installedById: Record<string, boolean>
  terminalLinkPrefs: TerminalLinkBehaviorPrefs
  toggleBuiltinApp: (id: BuiltinOpenInAppId, enabled?: boolean) => void
  addCustomApp: (input: AddCustomOpenInAppInput) => AddCustomOpenInAppResult
  updateCustomApp: (
    id: string,
    patch: Partial<Omit<OpenInAppDefinition, 'id' | 'isBuiltIn'>>
  ) => void
  removeCustomApp: (id: string) => void
  setDefaultApp: (id: string) => void
  setInstalledApps: (installed: Record<string, boolean>) => void
  updateTerminalLinkPrefs: (patch: Partial<TerminalLinkBehaviorPrefs>) => void
  getAllApps: () => OpenInAppDefinition[]
  getVisibleApps: (options?: {
    onlyInstalled?: boolean
    kind?: OpenInAppKind
  }) => OpenInAppDefinition[]
  reset: () => void
}

let customSeq = 0
function nextCustomAppId(): string {
  customSeq += 1
  return `custom-app-${Date.now()}-${customSeq}`
}

/** Build the effective ordered app catalog (built-ins with enabled flags + custom apps). */
export function resolveOpenInApps(
  disabledBuiltinIds: readonly string[],
  customApps: readonly OpenInAppDefinition[]
): OpenInAppDefinition[] {
  const disabled = new Set(disabledBuiltinIds)
  const builtins = BUILTIN_OPEN_IN_APPS.map((app) => ({
    ...app,
    enabled: !disabled.has(app.id)
  }))
  return [...builtins, ...customApps]
}

const initial = loadPersisted()

export const useOpenInAppsStore = create<OpenInAppsState>((set, get) => {
  const persist = (state: OpenInAppsState) => {
    savePersisted({
      disabledBuiltinIds: state.disabledBuiltinIds,
      customApps: state.customApps,
      defaultAppId: state.defaultAppId,
      terminalLinkPrefs: state.terminalLinkPrefs
    })
  }

  return {
    disabledBuiltinIds: initial.disabledBuiltinIds,
    customApps: initial.customApps,
    defaultAppId: initial.defaultAppId,
    installedById: {},
    terminalLinkPrefs: initial.terminalLinkPrefs,

    toggleBuiltinApp: (id, enabled) =>
      set((state) => {
        const isDisabled = state.disabledBuiltinIds.includes(id)
        const targetEnabled = enabled ?? isDisabled
        const disabledBuiltinIds = targetEnabled
          ? state.disabledBuiltinIds.filter((item) => item !== id)
          : isDisabled
            ? state.disabledBuiltinIds
            : [...state.disabledBuiltinIds, id]
        const next = { ...state, disabledBuiltinIds }
        persist(next)
        return { disabledBuiltinIds }
      }),

    addCustomApp: (input) => {
      const state = get()
      if (state.customApps.length >= MAX_CUSTOM_OPEN_IN_APPS) {
        return {
          ok: false,
          error: `At most ${MAX_CUSTOM_OPEN_IN_APPS} custom applications are supported`
        }
      }
      const name = input.name.trim()
      const command = input.command.trim()
      if (!name || !command) {
        return { ok: false, error: 'Name and command are required' }
      }
      const app: OpenInAppDefinition = {
        id: nextCustomAppId(),
        name,
        command,
        kind: input.kind ?? 'custom',
        macApp: input.macApp?.trim() || undefined,
        argsTemplate: input.argsTemplate ? [...input.argsTemplate] : ['{path}'],
        remoteUriScheme: input.remoteUriScheme?.trim() || undefined,
        enabled: input.enabled ?? true,
        isBuiltIn: false
      }
      set((prev) => {
        const customApps = [...prev.customApps, app]
        persist({ ...prev, customApps })
        return { customApps }
      })
      return { ok: true, app }
    },

    updateCustomApp: (id, patch) =>
      set((state) => {
        let changed = false
        const customApps = state.customApps.map((app) => {
          if (app.id !== id) return app
          changed = true
          return {
            ...app,
            ...patch,
            name: patch.name !== undefined ? patch.name.trim() || app.name : app.name,
            command: patch.command !== undefined ? patch.command.trim() || app.command : app.command
          }
        })
        if (!changed) return state
        persist({ ...state, customApps })
        return { customApps }
      }),

    removeCustomApp: (id) =>
      set((state) => {
        const customApps = state.customApps.filter((app) => app.id !== id)
        if (customApps.length === state.customApps.length) return state
        const defaultAppId =
          state.defaultAppId === id ? DEFAULT_PERSISTED.defaultAppId : state.defaultAppId
        persist({ ...state, customApps, defaultAppId })
        return { customApps, defaultAppId }
      }),

    setDefaultApp: (id) =>
      set((state) => {
        const exists = resolveOpenInApps(state.disabledBuiltinIds, state.customApps).some(
          (app) => app.id === id
        )
        if (!exists) return state
        persist({ ...state, defaultAppId: id })
        return { defaultAppId: id }
      }),

    setInstalledApps: (installed) =>
      set((state) => ({
        installedById: { ...state.installedById, ...installed }
      })),

    updateTerminalLinkPrefs: (patch) =>
      set((state) => {
        const terminalLinkPrefs = { ...state.terminalLinkPrefs, ...patch }
        persist({ ...state, terminalLinkPrefs })
        return { terminalLinkPrefs }
      }),

    getAllApps: () => {
      const { disabledBuiltinIds, customApps } = get()
      return resolveOpenInApps(disabledBuiltinIds, customApps)
    },

    getVisibleApps: (options) => {
      const { disabledBuiltinIds, customApps, installedById } = get()
      const onlyInstalled = options?.onlyInstalled ?? false
      return resolveOpenInApps(disabledBuiltinIds, customApps).filter((app) => {
        if (!app.enabled) return false
        if (options?.kind && app.kind !== options.kind) return false
        if (onlyInstalled && app.isBuiltIn && installedById[app.id] === false) return false
        return true
      })
    },

    reset: () => {
      const fresh: PersistedOpenInState = {
        disabledBuiltinIds: [],
        customApps: [],
        defaultAppId: DEFAULT_PERSISTED.defaultAppId,
        terminalLinkPrefs: { ...DEFAULT_TERMINAL_LINK_BEHAVIOR_PREFS }
      }
      savePersisted(fresh)
      set({ ...fresh, installedById: {} })
    }
  }
})
