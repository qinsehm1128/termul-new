import type { Project, ProjectColor, ProjectGroup, Terminal } from '@/types/project'
import {
  isConversationScopedTerminal,
  isOpenTerminalView,
  isQuickTerminal,
  isSshTerminal
} from '@/types/project'

export interface TerminalBoardProjectBlock {
  projectId: string
  /** Set instead of a project when this block stands for a Conversation. */
  conversationId?: string
  projectName: string
  color: ProjectColor
  archived: boolean
  terminals: Terminal[]
}

export interface TerminalBoardGroupBlock {
  groupId: string | null
  groupName: string
  color?: ProjectColor
  projects: TerminalBoardProjectBlock[]
}

export type TerminalBoardStatusKey = 'live' | 'hidden' | 'exited' | 'disconnected' | 'attention'

export function terminalBoardStatus(terminal: Terminal): TerminalBoardStatusKey {
  if (terminal.needsAttention) return 'attention'
  // `exited` is its own key: `disconnected` means the transport or resume
  // failed, which is a problem to act on. A shell that ended with status 0 is
  // not, and must not be shown with the same alarming tone.
  if (terminal.healthStatus === 'exited') return 'exited'
  if (terminal.healthStatus === 'disconnected' || terminal.healthStatus === 'crashed') {
    return 'disconnected'
  }
  if (terminal.ptyId && !isOpenTerminalView(terminal)) return 'hidden'
  if (terminal.ptyId) return 'live'
  return 'disconnected'
}

/** The terminal's process is still there: not exited and not cut off. */
export function isTerminalRunning(terminal: Terminal): boolean {
  const status = terminalBoardStatus(terminal)
  return status !== 'exited' && status !== 'disconnected'
}

function projectGroupId(projectId: string, groups: readonly ProjectGroup[]): string | undefined {
  return groups.find((group) => group.projectIds.includes(projectId))?.id
}

/** Board group ids for terminals that live on their own pages. */
export const QUICK_TERMINAL_GROUP_ID = '__quick__'
export const SSH_TERMINAL_GROUP_ID = '__ssh__'

export function buildTerminalBoard(
  terminals: readonly Terminal[],
  projects: readonly Project[],
  groups: readonly ProjectGroup[],
  conversationNames: ReadonlyMap<string, string> = new Map(),
  conversationGroupName = 'Conversations',
  ownPageGroupNames: { quick: string; ssh: string } = { quick: 'Quick terminals', ssh: 'SSH' }
): TerminalBoardGroupBlock[] {
  const projectById = new Map(projects.map((project) => [project.id, project]))
  const usedProjectIds = new Set<string>()
  const unassigned: Terminal[] = []
  const byProject = new Map<string, Terminal[]>()
  const byConversation = new Map<string, Terminal[]>()
  const conversationOrder: string[] = []
  const quick: Terminal[] = []
  const ssh: Terminal[] = []

  for (const terminal of terminals) {
    // Quick and SSH terminals are managed on their own pages. They get their
    // own groups: filed by project they would land in the unassigned block or
    // under a synthetic `ssh-<profile>` id, and left off the board the user
    // could not see how many terminals are open.
    if (isQuickTerminal(terminal)) {
      quick.push(terminal)
      continue
    }
    if (isSshTerminal(terminal)) {
      ssh.push(terminal)
      continue
    }
    // A Conversation's terminal is listed under its Conversation, never under
    // the project it is attributed to. Filing it by project made the board
    // report shells the project does not own — and, with the Conversation's
    // own directory as its cwd, the rows looked like stray sandbox terminals
    // sitting inside the project.
    if (isConversationScopedTerminal(terminal) && terminal.conversationId) {
      const existing = byConversation.get(terminal.conversationId)
      if (existing) existing.push(terminal)
      else {
        byConversation.set(terminal.conversationId, [terminal])
        conversationOrder.push(terminal.conversationId)
      }
      continue
    }
    const projectId = terminal.projectId?.trim()
    if (!projectId) {
      unassigned.push(terminal)
      continue
    }
    const list = byProject.get(projectId) ?? []
    list.push(terminal)
    byProject.set(projectId, list)
    usedProjectIds.add(projectId)
  }

  const toProjectBlock = (projectId: string): TerminalBoardProjectBlock => {
    const project = projectById.get(projectId)
    return {
      projectId,
      projectName: project?.name || projectId,
      color: project?.color ?? 'gray',
      archived: Boolean(project?.isArchived),
      terminals: byProject.get(projectId) ?? []
    }
  }

  const blocks: TerminalBoardGroupBlock[] = []

  for (const group of groups) {
    const groupedProjects = group.projectIds
      .filter((projectId) => usedProjectIds.has(projectId))
      .map(toProjectBlock)
    if (groupedProjects.length === 0) continue
    blocks.push({
      groupId: group.id,
      groupName: group.name,
      color: group.color,
      projects: groupedProjects
    })
  }

  const ungroupedProjects = [...usedProjectIds]
    .filter((projectId) => !projectGroupId(projectId, groups))
    .map(toProjectBlock)
  if (ungroupedProjects.length > 0) {
    blocks.push({
      groupId: null,
      groupName: '',
      projects: ungroupedProjects
    })
  }

  if (conversationOrder.length > 0) {
    blocks.push({
      groupId: '__conversations__',
      groupName: conversationGroupName,
      projects: conversationOrder.map((conversationId) => ({
        projectId: '',
        conversationId,
        projectName: conversationNames.get(conversationId) ?? conversationId.slice(0, 8),
        color: 'gray' as const,
        archived: false,
        terminals: byConversation.get(conversationId) ?? []
      }))
    })
  }

  for (const [groupId, name, list] of [
    [QUICK_TERMINAL_GROUP_ID, ownPageGroupNames.quick, quick],
    [SSH_TERMINAL_GROUP_ID, ownPageGroupNames.ssh, ssh]
  ] as const) {
    if (list.length === 0) continue
    blocks.push({
      groupId,
      groupName: name,
      projects: [
        { projectId: '', projectName: name, color: 'gray', archived: false, terminals: list }
      ]
    })
  }

  if (unassigned.length > 0) {
    blocks.push({
      groupId: '__unassigned__',
      groupName: '',
      projects: [
        {
          projectId: '',
          projectName: '',
          color: 'gray',
          archived: false,
          terminals: unassigned
        }
      ]
    })
  }

  return blocks
}

export function filterTerminalBoard(
  board: readonly TerminalBoardGroupBlock[],
  query: string
): TerminalBoardGroupBlock[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...board]

  const matchesTerminal = (terminal: Terminal): boolean => {
    const haystack = [
      terminal.name,
      terminal.shell,
      terminal.cwd,
      terminal.agentName,
      terminal.kind
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return haystack.includes(needle)
  }

  return board
    .map((group) => {
      const groupMatches = group.groupName.toLowerCase().includes(needle)
      const projects = group.projects
        .map((project) => {
          if (groupMatches || project.projectName.toLowerCase().includes(needle)) {
            return project
          }
          const terminals = project.terminals.filter(matchesTerminal)
          return terminals.length > 0 ? { ...project, terminals } : null
        })
        .filter((project): project is TerminalBoardProjectBlock => project !== null)
      return projects.length > 0 ? { ...group, projects } : null
    })
    .filter((group): group is TerminalBoardGroupBlock => group !== null)
}

export function countBoardTerminals(board: readonly TerminalBoardGroupBlock[]): number {
  return board.reduce(
    (total, group) =>
      total + group.projects.reduce((sum, project) => sum + project.terminals.length, 0),
    0
  )
}

/** How recently a terminal must have printed to count as working. */
export const BOARD_WORKING_WINDOW_MS = 3000

/**
 * What a board row tells the user, most urgent first. `live` / `hidden` in
 * {@link terminalBoardStatus} describe the view, not the process, so every
 * running terminal read "Live" and the column carried no information. The
 * board instead asks whether the terminal needs you, is busy, or is waiting.
 */
export type TerminalRowState = 'attention' | 'disconnected' | 'working' | 'idle' | 'exited'

const ROW_STATE_ORDER: readonly TerminalRowState[] = [
  'attention',
  'disconnected',
  'working',
  'idle',
  'exited'
]

/**
 * `lastOutputAt` comes from the app-wide output clock rather than the record's
 * `hasActivity`, which only a mounted terminal maintains. A blocked agent is
 * waiting on the user just as much as a finished background command is.
 */
export function terminalRowState(
  terminal: Terminal,
  lastOutputAt: number | undefined,
  now: number
): TerminalRowState {
  const status = terminalBoardStatus(terminal)
  if (status === 'attention' || terminal.agentState === 'blocked') return 'attention'
  if (status === 'exited' || status === 'disconnected') return status
  // An agent that reports its state stays busy between output bursts and stays
  // idle after one; the output window only answers for terminals with no state.
  if (terminal.agentState === 'working') return 'working'
  if (terminal.agentState === 'idle') return 'idle'
  if (lastOutputAt !== undefined && now - lastOutputAt < BOARD_WORKING_WINDOW_MS) return 'working'
  return 'idle'
}

/** The status filter a row state falls under. */
export type BoardStatusBucket = 'attention' | 'working' | 'idle' | 'ended'

export const BOARD_STATUS_BUCKETS: readonly BoardStatusBucket[] = [
  'attention',
  'working',
  'idle',
  'ended'
]

export function boardStatusBucket(state: TerminalRowState): BoardStatusBucket {
  if (state === 'attention' || state === 'disconnected') return 'attention'
  if (state === 'exited') return 'ended'
  return state
}

export interface BoardRowFacts {
  state: TerminalRowState
  /** Latest of the output clock and the record's own activity stamp. */
  lastActiveAt: number | undefined
}

/**
 * Rows that are still printing advance their stamp on every tick; ordering them
 * by it made two busy terminals swap places every few seconds.
 */
const RECENCY_ORDERED_STATES: ReadonlySet<TerminalRowState> = new Set(['idle', 'exited'])

/**
 * Most urgent first. Quiet rows (idle, exited) then go most recently active
 * first; live ones keep their input order so the list does not reshuffle.
 */
export function compareBoardRows(a: BoardRowFacts, b: BoardRowFacts): number {
  const byState = ROW_STATE_ORDER.indexOf(a.state) - ROW_STATE_ORDER.indexOf(b.state)
  if (byState !== 0) return byState
  if (!RECENCY_ORDERED_STATES.has(a.state)) return 0
  return (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)
}

export function latestActivity(
  terminal: Terminal,
  lastOutputAt: number | undefined
): number | undefined {
  const stamps = [lastOutputAt, terminal.lastActivityTimestamp].filter(
    (stamp): stamp is number => stamp !== undefined
  )
  return stamps.length > 0 ? Math.max(...stamps) : undefined
}

/**
 * The one line that says what a terminal is doing: the title its program set
 * (agents put their current task there), else where it is.
 */
export function terminalActivityText(terminal: Terminal): string | undefined {
  const title = terminal.oscTitle?.trim()
  if (title) return title
  return terminal.cwd ? abbreviateHome(terminal.cwd) : undefined
}

function abbreviateHome(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
}
