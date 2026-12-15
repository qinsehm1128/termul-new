import type { TerminalStatus } from '@shared/types/ipc.types'
import type { PersistedTerminalLayout } from '@shared/types/persistence.types'
import { type QuickTerminalRecord, quickTerminalIds } from '@shared/types/quick-terminal.types'
import {
  quickTerminalName,
  useQuickTerminalStore
} from '@/features/quick-terminal/quick-terminal-store'
import {
  isProjectTerminalRestoreInProgress,
  loadPersistedTerminals
} from '@/hooks/useTerminalAutoSave'
import { terminalApi } from '@/lib/api'
import { logFrontendError } from '@/lib/log-api'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { findPaneContainingTab, terminalTabId, useWorkspaceStore } from '@/stores/workspace-store'

/**
 * A live PTY a project restore may take over: running, owned by this project
 * and by no Conversation workspace. An unscoped PTY (SSH, ad-hoc spawn) belongs
 * to no project, and another project's PTY must never be adopted.
 */
export function isAdoptableLiveTerminal(live: TerminalStatus, projectId: string): boolean {
  if (!live.active || live.workspaceRefTracked || live.conversationId) {
    return false
  }
  return live.projectId === projectId
}

/**
 * Adopt every running quick-terminal PTY reported by Terminal Core into the
 * renderer terminal store so restarted/reloaded sessions immediately recover
 * quick terminals in the switcher bar, board, and quick-terminals page.
 */
export function adoptLiveQuickTerminals(
  live: readonly TerminalStatus[],
  records: readonly QuickTerminalRecord[]
): number {
  if (records.length === 0) return 0
  const liveById = new Map<string, TerminalStatus>()
  const liveIdsByQuickId = new Map<string, string[]>()
  for (const terminal of live) {
    if (!terminal.active) continue
    liveById.set(terminal.id, terminal)
    if (!terminal.projectId && !terminal.workspaceRefTracked && terminal.conversationId) {
      const bucket = liveIdsByQuickId.get(terminal.conversationId)
      if (bucket) bucket.push(terminal.id)
      else liveIdsByQuickId.set(terminal.conversationId, [terminal.id])
    }
  }
  if (liveById.size === 0) return 0

  let adopted = 0
  for (const record of records) {
    const candidateIds = new Set<string>()
    for (const terminalId of quickTerminalIds(record)) {
      if (liveById.has(terminalId)) candidateIds.add(terminalId)
    }
    for (const terminalId of liveIdsByQuickId.get(record.id) ?? []) {
      candidateIds.add(terminalId)
    }
    if (candidateIds.size === 0) continue

    const name = quickTerminalName(record)
    for (const ptyId of candidateIds) {
      const store = useTerminalStore.getState()
      const existing = store.findTerminalByPtyId(ptyId)
      if (!existing) {
        const liveTerminal = liveById.get(ptyId)
        store.adoptQuickTerminal({
          quickTerminalId: record.id,
          ptyId,
          name,
          cwd: liveTerminal?.cwd || record.cwd
        })
        adopted += 1
        continue
      }
      if (existing.healthStatus === 'disconnected') {
        store.setTerminalHealthStatus(existing.id, 'running')
      }
      if (existing.name !== name) {
        store.renameTerminal(existing.id, name)
      }
    }
  }

  if (adopted > 0) {
    void logFrontendError({
      level: 'warn',
      source: 'terminal-recovery.quick',
      message: `operation=adopt_quick_terminals adopted=${adopted} stable_code=OK`
    }).catch(() => undefined)
  }

  return adopted
}

function pruneDeadQuickTerminals(
  live: readonly TerminalStatus[],
  records: readonly QuickTerminalRecord[]
): void {
  const liveIds = new Set(live.filter((terminal) => terminal.active).map((terminal) => terminal.id))
  const recordById = new Map(records.map((record) => [record.id, record]))
  const store = useTerminalStore.getState()
  const stale = store.terminals.filter((terminal) => {
    if (!terminal.quickTerminalId) return false
    const ptyId = terminal.ptyId ?? terminal.id
    if (liveIds.has(ptyId)) return false
    const record = recordById.get(terminal.quickTerminalId)
    return !record || !quickTerminalIds(record).includes(ptyId)
  })
  if (stale.length === 0) return
  const staleSet = new Set(stale)
  useTerminalStore.setState((state) => {
    const ptyIdIndex = new Map(state.ptyIdIndex)
    for (const item of stale) {
      if (item.ptyId) ptyIdIndex.delete(item.ptyId)
    }
    return {
      terminals: state.terminals.filter((item) => !staleSet.has(item)),
      ptyIdIndex
    }
  })
}

interface QuickRecordsRecoveryLoad {
  ok: boolean
  records: QuickTerminalRecord[]
}

async function loadQuickTerminalRecordsForRecovery(): Promise<QuickRecordsRecoveryLoad> {
  try {
    const loaded = await useQuickTerminalStore.getState().load()
    if (!loaded) {
      return { ok: false, records: [] }
    }
    return { ok: true, records: useQuickTerminalStore.getState().records }
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: 'terminal-recovery.quick',
      message: `operation=load_quick_terminals error=${error instanceof Error ? error.message : String(error)}`
    }).catch(() => undefined)
    return { ok: false, records: [] }
  }
}

let nextQuickReconcileSeq = 0
let lastCommittedQuickReconcileSeq = 0

function commitQuickTerminalReconciliation(
  seq: number,
  live: readonly TerminalStatus[],
  loaded: QuickRecordsRecoveryLoad,
  options?: { pruneDead?: boolean }
): number {
  // Never advance the committed watermark when quick-terminal record loading
  // failed, so a newer refresh whose record fetch fails cannot suppress a valid
  // deferred startup snapshot or prune live shells against an empty cache.
  if (!loaded.ok) return 0
  // Discard only snapshots older than the latest *successfully committed*
  // snapshot, so a newer failed refresh can never suppress valid startup
  // recovery while a newer committed host refresh still blocks stale replays.
  if (seq <= lastCommittedQuickReconcileSeq) return 0
  lastCommittedQuickReconcileSeq = seq
  if (options?.pruneDead) {
    pruneDeadQuickTerminals(live, loaded.records)
  }
  return adoptLiveQuickTerminals(live, loaded.records)
}

/**
 * Refresh quick terminal records and synchronize their live PTYs with the
 * renderer terminal store (adopting running shells and pruning shells that the
 * host has already closed). Safe to call on mount or on host change events.
 */
export async function syncLiveQuickTerminalsFromHost(): Promise<number> {
  if (typeof terminalApi.list !== 'function') return 0
  const seq = ++nextQuickReconcileSeq
  try {
    const [listed, quickLoaded] = await Promise.all([
      terminalApi.list(),
      loadQuickTerminalRecordsForRecovery()
    ])
    if (!listed.success || !quickLoaded.ok) return 0
    return commitQuickTerminalReconciliation(seq, listed.data, quickLoaded, { pruneDead: true })
  } catch {
    return 0
  }
}

/**
 * Take over every live PTY of a project the store does not hold yet, named as
 * the saved layout named it. Restore trusts the layout and the store; the PTYs
 * Terminal Core still runs are the ground truth both can lose track of.
 * Returns the ids of the records it added.
 */
export function adoptMissingProjectPtys(
  projectId: string,
  live: readonly TerminalStatus[],
  layout: PersistedTerminalLayout | null
): string[] {
  const adopted: string[] = []
  for (const terminal of live) {
    if (!isAdoptableLiveTerminal(terminal, projectId)) continue
    const store = useTerminalStore.getState()
    if (store.findTerminalByPtyId(terminal.id)) continue
    // The layout record this PTY was saved under lends its stable canvas card key
    // (explicit `canvasId`, else the record id). A PTY with no record carries none
    // and keeps the identity the canvas host already used for it.
    const saved = layout?.terminals.find((candidate) => candidate.ptyId === terminal.id)
    const id = store.adoptRemoteProjectTerminal(
      {
        terminalId: terminal.id,
        projectId,
        cwd: terminal.cwd,
        cols: terminal.cols,
        rows: terminal.rows,
        shell: terminal.shell
      },
      saved ? { canvasId: saved.canvasId ?? saved.id } : undefined
    )
    if (!id) continue
    if (saved?.name) useTerminalStore.getState().renameTerminal(id, saved.name)
    adopted.push(id)
  }
  return adopted
}

export interface TerminalRecoveryResult {
  /** Live PTYs the renderer had lost and took back. */
  adopted: number
  /** Tabs put back into the active project's panes. */
  tabsRestored: number
  /** Records whose PTY Terminal Core no longer runs. */
  disconnected: number
}

/**
 * Take back the live PTYs of every known project the store has lost, project
 * by project. `skip` leaves out a project whose own restore is about to run or
 * is running, so the two never add the same PTY. Returns how many came back.
 */
export async function adoptLiveTerminalsOfAllProjects(
  live: readonly TerminalStatus[],
  skip: (projectId: string) => boolean = () => false
): Promise<number> {
  const known = new Set(useProjectStore.getState().projects.map((project) => project.id))
  const projectIds = new Set<string>()
  for (const terminal of live) {
    if (!terminal.projectId || !known.has(terminal.projectId)) continue
    if (!isAdoptableLiveTerminal(terminal, terminal.projectId)) continue
    if (useTerminalStore.getState().findTerminalByPtyId(terminal.id)) continue
    projectIds.add(terminal.projectId)
  }

  let adopted = 0
  for (const projectId of projectIds) {
    if (skip(projectId)) continue
    const layout = await loadPersistedTerminals(projectId)
    // The restore may have started while the layout loaded.
    if (skip(projectId)) continue
    adopted += adoptMissingProjectPtys(projectId, live, layout).length
  }
  return adopted
}

/**
 * Run once when the renderer starts: a reload empties the store while
 * Terminal Core keeps every terminal running, and only the active project gets
 * its terminals back from its own restore. The active project and any project
 * already restoring are left to that restore.
 */
export async function adoptLiveTerminalsOnBoot(): Promise<number> {
  if (typeof terminalApi.list !== 'function') return 0
  const quickSeq = ++nextQuickReconcileSeq
  const [listed, quickLoaded] = await Promise.all([
    terminalApi.list(),
    loadQuickTerminalRecordsForRecovery()
  ])
  if (!listed.success) throw new Error(listed.error)
  // Reconcile quick terminals immediately under the monotonic commit guard
  // instead of waiting behind project layout I/O on a stale snapshot.
  const quickAdopted = commitQuickTerminalReconciliation(quickSeq, listed.data, quickLoaded)
  const projectAdopted = await adoptLiveTerminalsOfAllProjects(
    listed.data,
    (projectId) =>
      projectId === useProjectStore.getState().activeProjectId ||
      isProjectTerminalRestoreInProgress(projectId)
  )
  return projectAdopted + quickAdopted
}

/**
 * Rebuild the renderer's terminals from what Terminal Core is running, without
 * reloading the page or touching any process.
 *
 * Every project gets its running terminals back, not only the active one: a
 * renderer reload empties the store, and a project left out vanished from the
 * workspace while its terminals kept running. Only the active project's tabs
 * are put on screen; another project shows its tabs when it is opened.
 */
export async function recoverTerminalWorkspace(): Promise<TerminalRecoveryResult> {
  if (typeof terminalApi.list !== 'function') throw new Error('Terminal list unavailable')
  const quickSeq = ++nextQuickReconcileSeq
  const [listed, quickLoaded] = await Promise.all([
    terminalApi.list(),
    loadQuickTerminalRecordsForRecovery()
  ])
  if (!listed.success) throw new Error(listed.error)
  const live = listed.data
  const liveIds = new Set(live.filter((terminal) => terminal.active).map((terminal) => terminal.id))

  let disconnected = 0
  for (const terminal of useTerminalStore.getState().terminals) {
    if (!terminal.ptyId || liveIds.has(terminal.ptyId)) continue
    if (terminal.quickTerminalId && quickSeq <= lastCommittedQuickReconcileSeq) continue
    const status = terminal.healthStatus
    if (status === 'exited' || status === 'crashed' || status === 'disconnected') continue
    useTerminalStore.getState().setTerminalHealthStatus(terminal.id, 'disconnected')
    disconnected += 1
  }

  const quickAdopted = commitQuickTerminalReconciliation(quickSeq, live, quickLoaded)
  const projectAdopted = await adoptLiveTerminalsOfAllProjects(live)
  const adopted = projectAdopted + quickAdopted
  const activeProjectId = useProjectStore.getState().activeProjectId

  let tabsRestored = 0
  if (activeProjectId) {
    for (const terminal of useTerminalStore.getState().terminals) {
      if (terminal.projectId !== activeProjectId || terminal.viewState === 'hidden') continue
      if (!terminal.ptyId || !liveIds.has(terminal.ptyId)) continue
      const workspace = useWorkspaceStore.getState()
      if (findPaneContainingTab(workspace.root, terminalTabId(terminal.id))) continue
      workspace.ensureTerminalTab(terminal.id, undefined, false)
      tabsRestored += 1
    }
  }

  return { adopted, tabsRestored, disconnected }
}
