import { create } from 'zustand'

export type AttentionKind = 'approval' | 'question' | 'error' | 'exited' | 'done'

/** Strict 4-state Agent signal priority: Needs You > Working > Done Unread > Idle. */
export type AgentSignalState = 'needs_you' | 'working' | 'done_unread' | 'idle'

export interface AttentionItem {
  id: string
  kind: AttentionKind
  projectId: string
  terminalId?: string
  sessionId?: string
  worktreeId?: string
  worktreePath?: string
  title: string
  detail?: string
  toolName?: string
  agentId?: string
  exitCode?: number | null
  createdAt: number
  updatedAt: number
  read: boolean
  /** Approval / question items stay pinned at the top of the inbox. */
  pinned: boolean
}

export interface UpsertAttentionInput {
  id?: string
  kind: AttentionKind
  projectId: string
  terminalId?: string
  sessionId?: string
  worktreeId?: string
  worktreePath?: string
  title: string
  detail?: string
  toolName?: string
  agentId?: string
  exitCode?: number | null
  createdAt?: number
  read?: boolean
  pinned?: boolean
}

export interface AttentionSoundPrefs {
  enabled: boolean
  /** Normalized volume in [0, 1]. */
  volume: number
  approvalSound: 'chime' | 'bell' | 'ping' | 'none'
  doneSound: 'soft' | 'chime' | 'none'
  dockBadgeEnabled: boolean
  /** Fall back to an in-app toast when OS notifications are suppressed/denied. */
  inAppToastFallback: boolean
}

export const DEFAULT_ATTENTION_SOUND_PREFS: AttentionSoundPrefs = {
  enabled: true,
  volume: 0.7,
  approvalSound: 'chime',
  doneSound: 'soft',
  dockBadgeEnabled: true,
  inAppToastFallback: true
}

export const ATTENTION_MUTED_SCOPES_STORAGE_KEY = 'se:attention-muted-scopes:v1'
export const ATTENTION_SOUND_PREFS_STORAGE_KEY = 'se:attention-sound-prefs:v1'

/** Lower number = higher urgency when ordering the Attention Queue. */
export const ATTENTION_KIND_PRIORITY: Readonly<Record<AttentionKind, number>> = {
  approval: 0,
  question: 1,
  error: 2,
  exited: 3,
  done: 4
}

export function isUrgentAttentionKind(kind: AttentionKind): boolean {
  return kind === 'approval' || kind === 'question'
}

/**
 * Compute the single canonical status dot for a project/worktree row under
 * the strict hierarchy: Needs You > Working > Done Unread > Idle.
 */
export function computeAgentSignalState(signals: {
  hasNeedsYou: boolean
  isWorking: boolean
  hasDoneUnread: boolean
}): AgentSignalState {
  if (signals.hasNeedsYou) return 'needs_you'
  if (signals.isWorking) return 'working'
  if (signals.hasDoneUnread) return 'done_unread'
  return 'idle'
}

function readStorageJson<T>(key: string, fallback: T): T {
  try {
    if (typeof localStorage === 'undefined') return fallback
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeStorageJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore quota/private-mode storage failures.
  }
}

function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return DEFAULT_ATTENTION_SOUND_PREFS.volume
  return Math.min(1, Math.max(0, volume))
}

function loadInitialMutedScopes(): string[] {
  const parsed = readStorageJson<unknown>(ATTENTION_MUTED_SCOPES_STORAGE_KEY, [])
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
}

function loadInitialSoundPrefs(): AttentionSoundPrefs {
  const parsed = readStorageJson<Partial<AttentionSoundPrefs>>(
    ATTENTION_SOUND_PREFS_STORAGE_KEY,
    {}
  )
  return {
    ...DEFAULT_ATTENTION_SOUND_PREFS,
    ...parsed,
    volume:
      typeof parsed.volume === 'number'
        ? clampVolume(parsed.volume)
        : DEFAULT_ATTENTION_SOUND_PREFS.volume
  }
}

export function isAttentionItemMuted(
  item: Pick<AttentionItem, 'projectId' | 'worktreeId'>,
  mutedScopeIds: readonly string[]
): boolean {
  if (mutedScopeIds.length === 0) return false
  if (item.worktreeId && mutedScopeIds.includes(item.worktreeId)) return true
  return mutedScopeIds.includes(item.projectId)
}

export function selectOrderedAttentionItems(
  items: Readonly<Record<string, AttentionItem>>,
  mutedScopeIds: readonly string[] = [],
  options?: { includeRead?: boolean; includeMuted?: boolean }
): AttentionItem[] {
  const includeRead = options?.includeRead ?? false
  const includeMuted = options?.includeMuted ?? false
  return Object.values(items)
    .filter((item) => {
      if (!includeRead && item.read) return false
      if (!includeMuted && isAttentionItemMuted(item, mutedScopeIds)) return false
      return true
    })
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      const prioDiff = ATTENTION_KIND_PRIORITY[a.kind] - ATTENTION_KIND_PRIORITY[b.kind]
      if (prioDiff !== 0) return prioDiff
      return a.createdAt - b.createdAt
    })
}

export function selectUnreadAttentionCount(
  items: Readonly<Record<string, AttentionItem>>,
  mutedScopeIds: readonly string[] = []
): number {
  return selectOrderedAttentionItems(items, mutedScopeIds, {
    includeRead: false,
    includeMuted: false
  }).length
}

export function selectUrgentAttentionCount(
  items: Readonly<Record<string, AttentionItem>>,
  mutedScopeIds: readonly string[] = []
): number {
  return selectOrderedAttentionItems(items, mutedScopeIds, {
    includeRead: false,
    includeMuted: false
  }).filter((item) => isUrgentAttentionKind(item.kind)).length
}

/**
 * Pick the next unread, unmuted item for single-key jump (`Mod+Shift+U`).
 * Prioritizes approvals > questions > errors > exited > done, and cycles past
 * the currently focused terminal / last jumped item so repeated presses visit
 * every waiting agent.
 */
export function selectNextAttentionItem(
  items: Readonly<Record<string, AttentionItem>>,
  mutedScopeIds: readonly string[] = [],
  currentTerminalId?: string | null,
  lastJumpedId?: string | null
): AttentionItem | null {
  const ordered = selectOrderedAttentionItems(items, mutedScopeIds, {
    includeRead: false,
    includeMuted: false
  })
  if (ordered.length === 0) return null
  if (ordered.length === 1) return ordered[0]

  if (lastJumpedId) {
    const lastIdx = ordered.findIndex((item) => item.id === lastJumpedId)
    if (lastIdx >= 0) {
      return ordered[(lastIdx + 1) % ordered.length]
    }
  }

  if (currentTerminalId) {
    const other = ordered.find((item) => item.terminalId !== currentTerminalId)
    if (other) return other
  }

  return ordered[0]
}

export interface AttentionStoreState {
  items: Record<string, AttentionItem>
  mutedScopeIds: string[]
  lastJumpedId: string | null
  soundPrefs: AttentionSoundPrefs
  upsertItem: (input: UpsertAttentionInput) => AttentionItem
  removeItem: (id: string) => void
  removeByTerminal: (terminalId: string, kinds?: readonly AttentionKind[]) => void
  markRead: (id: string) => void
  markTerminalRead: (terminalId: string) => void
  markAllRead: () => void
  dismissItem: (id: string) => void
  clearDone: () => void
  toggleMuteScope: (scopeId: string) => void
  setScopeMuted: (scopeId: string, muted: boolean) => void
  isScopeMuted: (projectId: string, worktreeId?: string) => boolean
  updateSoundPrefs: (patch: Partial<AttentionSoundPrefs>) => void
  getNextAttentionTarget: (currentTerminalId?: string | null) => AttentionItem | null
  reset: () => void
}

function defaultAttentionItemId(input: UpsertAttentionInput): string {
  if (input.id) return input.id
  const target = input.terminalId ?? input.sessionId ?? input.worktreeId ?? input.projectId
  return `${input.kind}:${target}`
}

export const useAttentionStore = create<AttentionStoreState>((set, get) => ({
  items: {},
  mutedScopeIds: loadInitialMutedScopes(),
  lastJumpedId: null,
  soundPrefs: loadInitialSoundPrefs(),

  upsertItem: (input) => {
    const id = defaultAttentionItemId(input)
    const now = Date.now()
    const existing = get().items[id]
    const nextItem: AttentionItem = {
      id,
      kind: input.kind,
      projectId: input.projectId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
      worktreeId: input.worktreeId,
      worktreePath: input.worktreePath,
      title: input.title,
      detail: input.detail,
      toolName: input.toolName,
      agentId: input.agentId,
      exitCode: input.exitCode,
      createdAt: input.createdAt ?? existing?.createdAt ?? now,
      updatedAt: now,
      read: input.read ?? false,
      pinned: input.pinned ?? isUrgentAttentionKind(input.kind)
    }
    set((state) => ({
      items: { ...state.items, [id]: nextItem }
    }))
    return nextItem
  },

  removeItem: (id) =>
    set((state) => {
      if (!(id in state.items)) return state
      const items = { ...state.items }
      delete items[id]
      return {
        items,
        lastJumpedId: state.lastJumpedId === id ? null : state.lastJumpedId
      }
    }),

  removeByTerminal: (terminalId, kinds) =>
    set((state) => {
      let changed = false
      const items: Record<string, AttentionItem> = {}
      let lastJumpedId = state.lastJumpedId
      for (const [id, item] of Object.entries(state.items)) {
        const matchesTerminal = item.terminalId === terminalId
        const matchesKind = !kinds || kinds.includes(item.kind)
        if (matchesTerminal && matchesKind) {
          changed = true
          if (lastJumpedId === id) lastJumpedId = null
          continue
        }
        items[id] = item
      }
      return changed ? { items, lastJumpedId } : state
    }),

  markRead: (id) =>
    set((state) => {
      const existing = state.items[id]
      if (!existing || existing.read) return state
      return {
        items: { ...state.items, [id]: { ...existing, read: true, updatedAt: Date.now() } }
      }
    }),

  markTerminalRead: (terminalId) =>
    set((state) => {
      let changed = false
      const now = Date.now()
      const items: Record<string, AttentionItem> = {}
      for (const [id, item] of Object.entries(state.items)) {
        // Pending approvals remain unread until explicitly approved/denied or removed.
        if (item.terminalId === terminalId && !item.read && item.kind !== 'approval') {
          changed = true
          items[id] = { ...item, read: true, updatedAt: now }
        } else {
          items[id] = item
        }
      }
      return changed ? { items } : state
    }),

  markAllRead: () =>
    set((state) => {
      const now = Date.now()
      const items: Record<string, AttentionItem> = {}
      let changed = false
      for (const [id, item] of Object.entries(state.items)) {
        if (!item.read) {
          changed = true
          items[id] = { ...item, read: true, updatedAt: now }
        } else {
          items[id] = item
        }
      }
      return changed ? { items } : state
    }),

  dismissItem: (id) => get().removeItem(id),

  clearDone: () =>
    set((state) => {
      let changed = false
      const items: Record<string, AttentionItem> = {}
      for (const [id, item] of Object.entries(state.items)) {
        if (item.kind === 'done' || item.kind === 'exited') {
          changed = true
          continue
        }
        items[id] = item
      }
      return changed ? { items } : state
    }),

  toggleMuteScope: (scopeId) => {
    const muted = get().mutedScopeIds.includes(scopeId)
    get().setScopeMuted(scopeId, !muted)
  },

  setScopeMuted: (scopeId, muted) =>
    set((state) => {
      const exists = state.mutedScopeIds.includes(scopeId)
      if (muted && exists) return state
      if (!muted && !exists) return state
      const mutedScopeIds = muted
        ? [...state.mutedScopeIds, scopeId]
        : state.mutedScopeIds.filter((id) => id !== scopeId)
      writeStorageJson(ATTENTION_MUTED_SCOPES_STORAGE_KEY, mutedScopeIds)
      return { mutedScopeIds }
    }),

  isScopeMuted: (projectId, worktreeId) =>
    isAttentionItemMuted({ projectId, worktreeId }, get().mutedScopeIds),

  updateSoundPrefs: (patch) =>
    set((state) => {
      const next: AttentionSoundPrefs = {
        ...state.soundPrefs,
        ...patch,
        volume: patch.volume !== undefined ? clampVolume(patch.volume) : state.soundPrefs.volume
      }
      writeStorageJson(ATTENTION_SOUND_PREFS_STORAGE_KEY, next)
      return { soundPrefs: next }
    }),

  getNextAttentionTarget: (currentTerminalId) => {
    const state = get()
    const target = selectNextAttentionItem(
      state.items,
      state.mutedScopeIds,
      currentTerminalId,
      state.lastJumpedId
    )
    if (target) {
      set({ lastJumpedId: target.id })
    }
    return target
  },

  reset: () => {
    writeStorageJson(ATTENTION_MUTED_SCOPES_STORAGE_KEY, [])
    writeStorageJson(ATTENTION_SOUND_PREFS_STORAGE_KEY, DEFAULT_ATTENTION_SOUND_PREFS)
    set({
      items: {},
      mutedScopeIds: [],
      lastJumpedId: null,
      soundPrefs: { ...DEFAULT_ATTENTION_SOUND_PREFS }
    })
  }
}))
