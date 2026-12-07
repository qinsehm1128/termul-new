import { create } from 'zustand'

export type QuickCommandScope = 'global' | 'project'

export interface QuickCommand {
  id: string
  label: string
  command: string
  scope: QuickCommandScope
  /** Required when `scope === 'project'`. */
  projectId?: string
  /** When true, sending the command appends `\r` to execute immediately. */
  appendEnter: boolean
  category?: string
  createdAt: number
  updatedAt: number
}

export interface AddQuickCommandInput {
  label: string
  command: string
  scope?: QuickCommandScope
  projectId?: string
  appendEnter?: boolean
  category?: string
}

export const QUICK_COMMANDS_STORAGE_KEY = 'se:quick-commands:v1'

/** Ready-to-add starter templates offered in the Quick Commands editor. */
export const SUGGESTED_QUICK_COMMANDS: readonly Omit<
  QuickCommand,
  'id' | 'createdAt' | 'updatedAt'
>[] = [
  {
    label: 'Git Status',
    command: 'git status -sb',
    scope: 'global',
    appendEnter: true,
    category: 'git'
  },
  {
    label: 'Git Diff Stat',
    command: 'git diff --stat',
    scope: 'global',
    appendEnter: true,
    category: 'git'
  },
  { label: 'Kill Port', command: 'lsof -i :', scope: 'global', appendEnter: false, category: 'dev' }
] as const

export type BuiltinQuickCommandLabelKey =
  | 'quickCommands.suggested.gitStatus'
  | 'quickCommands.suggested.gitDiffStat'
  | 'quickCommands.suggested.killPort'

/** Map built-in quick command labels to their `workspace` i18n keys while keeping persisted labels stable. */
export const BUILTIN_QUICK_COMMAND_LABEL_KEYS: Readonly<
  Record<string, BuiltinQuickCommandLabelKey>
> = {
  'Git Status': 'quickCommands.suggested.gitStatus',
  'Git Diff Stat': 'quickCommands.suggested.gitDiffStat',
  'Kill Port': 'quickCommands.suggested.killPort'
}

let seq = 0
function nextQuickCommandId(): string {
  seq += 1
  return `qc-${Date.now()}-${seq}`
}

function loadCommands(): QuickCommand[] {
  try {
    if (typeof localStorage === 'undefined') return []
    const raw = localStorage.getItem(QUICK_COMMANDS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is QuickCommand =>
        Boolean(item) &&
        typeof item.id === 'string' &&
        typeof item.label === 'string' &&
        typeof item.command === 'string' &&
        typeof item.appendEnter === 'boolean'
    )
  } catch {
    return []
  }
}

function saveCommands(commands: readonly QuickCommand[]): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(QUICK_COMMANDS_STORAGE_KEY, JSON.stringify(commands))
  } catch {
    // Ignore storage quota/availability failures.
  }
}

/** Format the wire string to write to a terminal PTY for a quick command. */
export function formatQuickCommandPayload(
  command: Pick<QuickCommand, 'command' | 'appendEnter'>
): string {
  if (!command.appendEnter) return command.command
  if (command.command.endsWith('\r') || command.command.endsWith('\n')) return command.command
  return `${command.command}\r`
}

/** Partition quick commands into project-scoped first, then global commands. */
export function selectQuickCommandsForProject(
  commands: readonly QuickCommand[],
  projectId?: string | null
): { project: QuickCommand[]; global: QuickCommand[]; all: QuickCommand[] } {
  const project = projectId
    ? commands.filter((cmd) => cmd.scope === 'project' && cmd.projectId === projectId)
    : []
  const global = commands.filter((cmd) => cmd.scope === 'global')
  return { project, global, all: [...project, ...global] }
}

export interface QuickCommandsState {
  commands: QuickCommand[]
  addCommand: (input: AddQuickCommandInput) => QuickCommand | null
  updateCommand: (
    id: string,
    patch: Partial<
      Pick<QuickCommand, 'label' | 'command' | 'appendEnter' | 'category' | 'scope' | 'projectId'>
    >
  ) => void
  toggleAppendEnter: (id: string) => void
  removeCommand: (id: string) => void
  reorderCommands: (
    scope: QuickCommandScope,
    fromIndex: number,
    toIndex: number,
    projectId?: string
  ) => void
  /** Merge commands discovered from `.se-manager.yaml` without duplicating existing labels. */
  importFromConfig: (
    projectId: string,
    entries: readonly { label: string; command: string; appendEnter?: boolean; category?: string }[]
  ) => number
  clearProjectCommands: (projectId: string) => void
  reset: () => void
}

export const useQuickCommandsStore = create<QuickCommandsState>((set) => ({
  commands: loadCommands(),

  addCommand: (input) => {
    const label = input.label.trim()
    const command = input.command.trim()
    if (!label || !command) return null
    const scope: QuickCommandScope = input.scope ?? (input.projectId ? 'project' : 'global')
    if (scope === 'project' && !input.projectId) return null

    const now = Date.now()
    const entry: QuickCommand = {
      id: nextQuickCommandId(),
      label,
      command,
      scope,
      projectId: scope === 'project' ? input.projectId : undefined,
      appendEnter: input.appendEnter ?? true,
      category: input.category?.trim() || undefined,
      createdAt: now,
      updatedAt: now
    }
    set((state) => {
      const commands = [...state.commands, entry]
      saveCommands(commands)
      return { commands }
    })
    return entry
  },

  updateCommand: (id, patch) =>
    set((state) => {
      let changed = false
      const commands = state.commands.map((item) => {
        if (item.id !== id) return item
        changed = true
        const nextScope = patch.scope ?? item.scope
        return {
          ...item,
          label: patch.label !== undefined ? patch.label.trim() || item.label : item.label,
          command:
            patch.command !== undefined ? patch.command.trim() || item.command : item.command,
          appendEnter: patch.appendEnter !== undefined ? patch.appendEnter : item.appendEnter,
          category:
            patch.category !== undefined ? patch.category.trim() || undefined : item.category,
          scope: nextScope,
          projectId: nextScope === 'project' ? (patch.projectId ?? item.projectId) : undefined,
          updatedAt: Date.now()
        }
      })
      if (!changed) return state
      saveCommands(commands)
      return { commands }
    }),

  toggleAppendEnter: (id) =>
    set((state) => {
      let changed = false
      const commands = state.commands.map((item) => {
        if (item.id !== id) return item
        changed = true
        return { ...item, appendEnter: !item.appendEnter, updatedAt: Date.now() }
      })
      if (!changed) return state
      saveCommands(commands)
      return { commands }
    }),

  removeCommand: (id) =>
    set((state) => {
      const commands = state.commands.filter((item) => item.id !== id)
      if (commands.length === state.commands.length) return state
      saveCommands(commands)
      return { commands }
    }),

  reorderCommands: (scope, fromIndex, toIndex, projectId) =>
    set((state) => {
      const matches = (item: QuickCommand) =>
        scope === 'global'
          ? item.scope === 'global'
          : item.scope === 'project' && item.projectId === projectId
      const subset = state.commands.filter(matches)
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= subset.length ||
        toIndex >= subset.length
      ) {
        return state
      }
      const reordered = [...subset]
      const [moved] = reordered.splice(fromIndex, 1)
      reordered.splice(toIndex, 0, moved)

      let cursor = 0
      const commands = state.commands.map((item) => (matches(item) ? reordered[cursor++] : item))
      saveCommands(commands)
      return { commands }
    }),

  importFromConfig: (projectId, entries) => {
    if (!projectId || entries.length === 0) return 0
    let addedCount = 0
    set((state) => {
      const existingKeys = new Set(
        state.commands
          .filter((c) => c.scope === 'project' && c.projectId === projectId)
          .map((c) => `${c.label.toLowerCase()}\0${c.command}`)
      )
      const now = Date.now()
      const additions: QuickCommand[] = []
      for (const raw of entries) {
        const label = raw.label.trim()
        const command = raw.command.trim()
        if (!label || !command) continue
        const dedupeKey = `${label.toLowerCase()}\0${command}`
        if (existingKeys.has(dedupeKey)) continue
        existingKeys.add(dedupeKey)
        additions.push({
          id: nextQuickCommandId(),
          label,
          command,
          scope: 'project',
          projectId,
          appendEnter: raw.appendEnter ?? true,
          category: raw.category?.trim() || undefined,
          createdAt: now,
          updatedAt: now
        })
      }
      addedCount = additions.length
      if (additions.length === 0) return state
      const commands = [...state.commands, ...additions]
      saveCommands(commands)
      return { commands }
    })
    return addedCount
  },

  clearProjectCommands: (projectId) =>
    set((state) => {
      const commands = state.commands.filter(
        (item) => !(item.scope === 'project' && item.projectId === projectId)
      )
      if (commands.length === state.commands.length) return state
      saveCommands(commands)
      return { commands }
    }),

  reset: () => {
    saveCommands([])
    set({ commands: [] })
  }
}))
