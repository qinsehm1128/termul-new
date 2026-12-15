import type { TerminalAgentSession } from '@shared/types/cli-session.types'
import type { TerminalStatus } from '@shared/types/ipc.types'
import { resolveTerminalScreenEngine } from '@shared/types/terminal-screen.types'
import { useEffect, useRef } from 'react'
import { useAcpStore } from '@/features/agent-session/stores/acp-store'
import { i18n } from '@/i18n'
import { formatNumber } from '@/i18n/format'
import { agentHooksApi } from '@/lib/agent-hooks-api'
import { resolveAgentEnv } from '@/lib/agent-launch'
import { getBuiltInAgent } from '@/lib/agents/agent-registry'
import { loadCustomAgents } from '@/lib/agents/custom-agents'
import {
  needsManualAgentStart,
  resumeCommandLine,
  reviveTerminalAgentSession
} from '@/lib/agents/live-agent-sessions'
import { terminalApi } from '@/lib/api'
import { resolveEnvForSpawn } from '@/lib/env-parser'
import { logFrontendError } from '@/lib/log-api'
import { shellApi } from '@/lib/shell-api'
import {
  beginProjectContinuityCorrelation,
  recordTerminalContinuityEvent as emitTerminalContinuityEvent
} from '@/lib/terminal-continuity-instrumentation'
import { adoptMissingProjectPtys, isAdoptableLiveTerminal } from '@/lib/terminal-recovery'
import { randomUUID } from '@/lib/uuid'
import { isVisibleReady, waitForVisibility } from '@/lib/visibility-signal'
import { ensureWorktreeSymlinks, getDefaultCwdForProject } from '@/lib/worktree-context'
import type { Terminal as TerminalRecord } from '@/types/project'
import type {
  PersistedTerminal,
  PersistedTerminalLayout
} from '../../shared/types/persistence.types'
import { getAgentHookRuntimeState } from '../stores/agent-hook-state-store'
import { useAppSettingsStore } from '../stores/app-settings-store'
import { useProjectStore } from '../stores/project-store'
import { useTerminalStore } from '../stores/terminal-store'
import { findPaneContainingTab, terminalTabId, useWorkspaceStore } from '../stores/workspace-store'
import {
  loadPersistedTerminals,
  saveTerminalLayout,
  setTerminalRestoreInProgress
} from './useTerminalAutoSave'

const RESTORE_RETRY_DELAY_MS = 100
const MAX_RESTORE_RETRIES = 10
// Safety timeout: prevent spawn from blocking lock forever
const SPAWN_TIMEOUT_MS = 30000

const PROJECT_RESTORE_LOCKS = new Set<string>()
const TERMINALS_PENDING_PTY_ASSIGNMENT = new Set<string>()

export function isTerminalPendingPtyAssignment(terminalStoreId: string): boolean {
  return TERMINALS_PENDING_PTY_ASSIGNMENT.has(terminalStoreId)
}

// DEBUG: Track spawn calls globally (exported for testing)
export const SPAWN_TRACKER = new Map<string, number>()
export const RESTORE_CALL_STACK: string[] = []

// CRITICAL: Global spawn lock with owner tracking to prevent race conditions
let GLOBAL_SPAWN_LOCK_OWNER: string | null = null
let SPAWN_CALL_COUNT = 0
const MAX_SPAWN_LIMIT = 50 // Safety limit

/** @internal - For testing only */
export function __TEST_RESET_LOCKS__(): void {
  GLOBAL_SPAWN_LOCK_OWNER = null
  SPAWN_CALL_COUNT = 0
  PROJECT_RESTORE_LOCKS.clear()
  TERMINALS_PENDING_PTY_ASSIGNMENT.clear()
  SPAWN_TRACKER.clear()
  RESTORE_CALL_STACK.length = 0
}

/**
 * CLEANUP: Clear global debug state to prevent memory leaks
 */
function cleanupGlobalState(ownerId: string): void {
  for (const [key] of SPAWN_TRACKER) {
    if (key.startsWith(ownerId)) {
      SPAWN_TRACKER.delete(key)
    }
  }
  const idx = RESTORE_CALL_STACK.indexOf(ownerId)
  if (idx > -1) RESTORE_CALL_STACK.splice(idx, 1)
}

/**
 * Kill orphan PTY process spawned by timeout race
 */
async function killOrphanPty(ptyId: string, label: string): Promise<void> {
  try {
    debugLog('SPAWN_TIMEOUT', `Killing orphan PTY [${label}]`, { ptyId })
    const result = await terminalApi.terminate(ptyId)
    if (!result.success) {
      console.warn(`Failed to kill orphan PTY ${ptyId}:`, result.error)
    }
  } catch (err) {
    console.warn(`Error killing orphan PTY ${ptyId}:`, err)
  }
}

/**
 * Acquire the global spawn lock
 * @returns true if lock was acquired, false if already held by another caller
 */
function acquireGlobalSpawnLock(ownerId: string): boolean {
  if (GLOBAL_SPAWN_LOCK_OWNER !== null && GLOBAL_SPAWN_LOCK_OWNER !== ownerId) {
    debugLog('SPAWN_LOCK', `LOCK ACQUIRE FAILED [${ownerId}]`, {
      owner: GLOBAL_SPAWN_LOCK_OWNER
    })
    return false
  }
  GLOBAL_SPAWN_LOCK_OWNER = ownerId
  debugLog('SPAWN_LOCK', `LOCK ACQUIRED [${ownerId}]`)
  return true
}

/**
 * Release the global spawn lock
 * @param ownerId The caller ID attempting to release
 */
function releaseGlobalSpawnLock(ownerId: string): void {
  if (GLOBAL_SPAWN_LOCK_OWNER === ownerId) {
    GLOBAL_SPAWN_LOCK_OWNER = null
    debugLog('SPAWN_LOCK', `LOCK RELEASED [${ownerId}]`)
  } else {
    debugLog('SPAWN_LOCK', `LOCK RELEASE FAILED [${ownerId}] - owned by ${GLOBAL_SPAWN_LOCK_OWNER}`)
  }
}

function resetSpawnCallCount(sessionId: string): void {
  SPAWN_CALL_COUNT = 0
  debugLog('SPAWN_LOCK', `RESET SPAWN COUNT [${sessionId}]`)
}

async function loadLiveProjectPtys(projectId: string): Promise<TerminalStatus[]> {
  if (typeof terminalApi.list !== 'function') {
    return []
  }
  try {
    const listed = await terminalApi.list()
    if (!listed.success) {
      return []
    }
    return listed.data.filter((live) => isAdoptableLiveTerminal(live, projectId))
  } catch {
    return []
  }
}

function matchLiveProjectPty(
  persisted: PersistedTerminal,
  liveById: Map<string, TerminalStatus>,
  unmatchedLive: TerminalStatus[],
  claimed: Set<string>,
  normalizedShell: string
): TerminalStatus | undefined {
  if (persisted.ptyId) {
    const live = liveById.get(persisted.ptyId)
    if (live && !claimed.has(live.id)) {
      return live
    }
    return undefined
  }
  // Legacy layouts carry no ptyId; same-project + shell + cwd is the best
  // available identity for them. Two same-directory shells in one project
  // can still cross-adopt on legacy data — new autosave writes ptyId, so this
  // path shrinks to zero over time.
  return unmatchedLive.find(
    (live) => !claimed.has(live.id) && live.shell === normalizedShell && live.cwd === persisted.cwd
  )
}

/**
 * The stable canvas card key a restored record keeps: an explicit `canvasId`
 * wins, and a layout saved before the field existed starts from its own id — the
 * very key the canvas host used for it (`terminal.canvasId ?? terminal.id`). Never
 * derived from a name or a PTY id: both can be shared or remapped.
 */
function stableCanvasId(persisted: PersistedTerminal): string {
  return persisted.canvasId ?? persisted.id
}

/**
 * Layouts saved before local spawns were marked can hold two records on one
 * PTY: the host terminal catalog adopted a restore spawn as if another device
 * had opened it. Restoring both adopts the PTY once and spawns a fresh shell
 * for the copy — one more on every restart, the older ones left running with
 * no tab. Keep one record per PTY: the active one if it is among them, else
 * the first. The dropped record's tab goes with the orphan-tab sync.
 */
export function dropDuplicatePtyRecords(layout: PersistedTerminalLayout): PersistedTerminalLayout {
  const keeperByPty = new Map<string, string>()
  for (const terminal of layout.terminals) {
    if (!terminal.ptyId) continue
    if (!keeperByPty.has(terminal.ptyId) || terminal.id === layout.activeTerminalId) {
      keeperByPty.set(terminal.ptyId, terminal.id)
    }
  }
  const terminals = layout.terminals.filter(
    (terminal) => !terminal.ptyId || keeperByPty.get(terminal.ptyId) === terminal.id
  )
  return terminals.length === layout.terminals.length ? layout : { ...layout, terminals }
}

async function cleanupSpawnedPtys(
  terminals: Array<{ ptyId?: string; adopted?: boolean }>,
  restoreId: string,
  phase: string
): Promise<void> {
  const ptyIds = Array.from(
    new Set(
      terminals
        .filter((terminal) => !terminal.adopted)
        .map((terminal) => terminal.ptyId)
        .filter((ptyId): ptyId is string => !!ptyId)
    )
  )

  if (ptyIds.length === 0) {
    return
  }

  debugLog('restoreFromLayout', `CLEANING UP SPAWNED PTYS [${restoreId}]`, {
    phase,
    ptyIds
  })

  for (const ptyId of ptyIds) {
    const killResult = await terminalApi.terminate(ptyId)
    if (!killResult.success) {
      console.error('Failed to kill cancelled restore PTY:', killResult.error)
    }
  }
}

const IS_DEV = import.meta.env.DEV

function debugLog(category: string, message: string, data?: unknown) {
  if (!IS_DEV) return
  const timestamp = new Date().toISOString().split('T')[1].slice(0, 12)
  const prefix = `[${timestamp}] [${category}]`
  if (data) {
    console.log(prefix, message, data)
  } else {
    console.log(prefix, message)
  }
}

// Summary interval tracker
let summaryInterval: ReturnType<typeof setInterval> | null = null

export function printTerminalSummary(): void {
  const terminalStore = useTerminalStore.getState()
  const projectStore = useProjectStore.getState()

  console.log('═══════════════════════════════════════════════════════════════')
  console.log('[TERMINAL SPAWN TRACKER SUMMARY]', {
    timestamp: new Date().toISOString(),
    totalTerminalsInStore: terminalStore.terminals.length,
    terminalsByProject: terminalStore.terminals.reduce(
      (acc, t) => {
        const scope = t.projectId ?? '<unattributed>'
        acc[scope] = (acc[scope] || 0) + 1
        return acc
      },
      {} as Record<string, number>
    ),
    activeProjectId: projectStore.activeProjectId,
    spawnTrackerEntries: Array.from(SPAWN_TRACKER.entries()),
    restoreLocks: Array.from(PROJECT_RESTORE_LOCKS),
    restoreCallStack: [...RESTORE_CALL_STACK],
    terminalsWithPtyId: terminalStore.terminals.filter((t) => t.ptyId).length,
    terminalsWithoutPtyId: terminalStore.terminals.filter((t) => !t.ptyId).length
  })
  console.log('═══════════════════════════════════════════════════════════════')
}

export function startPeriodicSummary(intervalMs: number = 5000): () => void {
  if (summaryInterval) clearInterval(summaryInterval)
  summaryInterval = setInterval(printTerminalSummary, intervalMs)
  return () => {
    if (summaryInterval) {
      clearInterval(summaryInterval)
      summaryInterval = null
    }
  }
}

// Make summary available globally for debugging
if (typeof window !== 'undefined' && IS_DEV) {
  ;(window as unknown as Record<string, unknown>).__SE_DEBUG__ = {
    printTerminalSummary,
    startPeriodicSummary,
    SPAWN_TRACKER,
    PROJECT_RESTORE_LOCKS,
    RESTORE_CALL_STACK,
    get GLOBAL_SPAWN_LOCK_OWNER() {
      return GLOBAL_SPAWN_LOCK_OWNER
    },
    SPAWN_CALL_COUNT,
    MAX_SPAWN_LIMIT,
    resetSpawnCount: () => {
      SPAWN_CALL_COUNT = 0
      GLOBAL_SPAWN_LOCK_OWNER = null
    }
  }
}

export function normalizeShellForStartup(shell?: string): string {
  const fallback = 'powershell'
  if (!shell) return fallback

  if (
    typeof window !== 'undefined' &&
    typeof (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ !== 'undefined'
  ) {
    const isWindows = typeof navigator !== 'undefined' && /win/i.test(navigator.platform)
    if (isWindows) {
      const normalized = shell.trim().toLowerCase()
      if (normalized === 'cmd' || normalized === 'cmd.exe') {
        return fallback
      }
    }
  }

  return shell
}

/**
 * Resolve shell identifier to an absolute path.
 * If the shell is already a path (contains \ or /), return it as-is.
 * If it's just a name (e.g., "pwsh", "bash"), look up the path from available shells.
 * Also matches by executable basename (e.g., "pwsh.exe" matches shell with path ending in "pwsh.exe").
 */
async function resolveShellToPath(shell: string): Promise<string> {
  // If shell is already a path, return it as-is
  if (shell.includes('\\') || shell.includes('/')) {
    return shell
  }

  // Otherwise, look up the path from available shells
  try {
    const result = await shellApi.getAvailableShells()
    if (result.success && result.data.available) {
      // Match by name or by executable basename
      const match = result.data.available.find((s) => {
        if (s.name === shell) return true
        // Also match by basename of path (e.g., "pwsh.exe" matches "C:\...\pwsh.exe")
        const pathBasename = s.path.split(/[\\/]/).pop()
        return pathBasename === shell
      })
      if (match) {
        return match.path
      }
    }
  } catch (error) {
    console.error('Failed to resolve shell path:', error)
  }

  // Fallback: return original value
  return shell
}

/**
 * Hook to restore terminals when switching projects
 * Loads persisted terminal layout and creates terminal instances
 */
export function useTerminalRestore(projectIdOverride?: string | null): void {
  const storeActiveProjectId = useProjectStore((state) => state.activeProjectId)
  const activeProjectId =
    projectIdOverride === undefined ? storeActiveProjectId : (projectIdOverride ?? '')
  const previousProjectIdRef = useRef<string>('')
  // FIX #4: Use Set instead of boolean to track multiple restoring projects
  const isRestoringRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const callId = randomUUID().slice(0, 7)
    RESTORE_CALL_STACK.push(callId)

    debugLog('useTerminalRestore', `EFFECT RUN [callId: ${callId}]`, {
      activeProjectId,
      previousProjectId: previousProjectIdRef.current,
      isRestoring: Array.from(isRestoringRef.current),
      hasLock: PROJECT_RESTORE_LOCKS.has(activeProjectId || ''),
      locks: Array.from(PROJECT_RESTORE_LOCKS),
      callStack: [...RESTORE_CALL_STACK]
    })

    // Skip if no project selected or same project
    if (!activeProjectId || activeProjectId === previousProjectIdRef.current) {
      debugLog('useTerminalRestore', `SKIPPED [${callId}]: no project or same project`)
      const idx = RESTORE_CALL_STACK.indexOf(callId)
      if (idx > -1) RESTORE_CALL_STACK.splice(idx, 1)
      return
    }

    // FIX #4: Check if this specific project is already being restored
    if (isRestoringRef.current.has(activeProjectId) || PROJECT_RESTORE_LOCKS.has(activeProjectId)) {
      debugLog('useTerminalRestore', `SKIPPED [${callId}]: already restoring`, {
        isRestoring: Array.from(isRestoringRef.current),
        hasLock: PROJECT_RESTORE_LOCKS.has(activeProjectId)
      })
      const idx = RESTORE_CALL_STACK.indexOf(callId)
      if (idx > -1) RESTORE_CALL_STACK.splice(idx, 1)
      return
    }

    // Set flag immediately to prevent race condition
    isRestoringRef.current.add(activeProjectId)
    PROJECT_RESTORE_LOCKS.add(activeProjectId)
    const projectIdToRestore = activeProjectId
    const restoreOwnerId = `${projectIdToRestore}:${callId}`
    setTerminalRestoreInProgress(projectIdToRestore, true, restoreOwnerId)

    debugLog('useTerminalRestore', `STARTING RESTORE [${callId}]`, {
      projectId: projectIdToRestore
    })

    // FIX #3: Capture ACTUAL previous project ID BEFORE overwriting the ref
    // This is critical for the PTY cleanup logic below
    const actualPreviousProjectId = previousProjectIdRef.current
    const continuityCorrelationId = beginProjectContinuityCorrelation(projectIdToRestore)

    emitTerminalContinuityEvent({
      name: 'project-switch-start',
      correlationId: continuityCorrelationId,
      projectId: projectIdToRestore,
      details: {
        previousProjectId: actualPreviousProjectId || undefined,
        trigger: 'active-project-changed',
        callId,
        restoreOwnerId
      }
    })

    // FIX #3: Move previousProjectIdRef update BEFORE async to prevent rapid switch bugs
    previousProjectIdRef.current = projectIdToRestore

    // FIX #5: Add cancellation token to handle cleanup properly
    let cancelled = false
    const cancelRestore = () => {
      cancelled = true
    }
    const isCancelled = (): boolean =>
      cancelled || previousProjectIdRef.current !== projectIdToRestore

    const restoreTerminals = async (): Promise<void> => {
      try {
        // Check for cancellation before starting
        if (isCancelled()) {
          debugLog('useTerminalRestore', `CANCELLED [${callId}] before restore`)
          return
        }

        // Gate: don't spawn terminals until the app window is visible.
        // In production builds, Tauri starts with `visible: false` and
        // `showWindow()` resolves asynchronously. Spawning during the hidden
        // phase causes the Rust backend to defer PTY cleanup, accumulating
        // zombie PTYs and RAM growth (manager.rs:993).
        //
        // Wait here, inside this restore, holding its lock and in-progress
        // flag. Returning and retrying from the effect instead released both:
        // the retry was then skipped as "same project", the restore never ran,
        // the workspace opened a fresh terminal for the empty project, and
        // autosave wrote it over the record of the PTY still running in Core
        // — after an update restart, every running terminal and agent was
        // left unreachable.
        if (!isVisibleReady()) {
          await waitForVisibility()
          if (isCancelled()) {
            debugLog('useTerminalRestore', `CANCELLED [${callId}] while waiting for visibility`)
            return
          }
        }

        // Save layout for crash recovery purposes, but preserve live PTYs
        // PTYs are kept alive across project switches to preserve TUI sessions
        if (actualPreviousProjectId && actualPreviousProjectId !== projectIdToRestore) {
          await saveTerminalLayout(actualPreviousProjectId, {
            correlationId: continuityCorrelationId,
            reason: 'project-switch',
            targetProjectId: projectIdToRestore
          })
        }

        if (isCancelled()) {
          debugLog('useTerminalRestore', `CANCELLED [${callId}] after save`)
          return
        }

        const terminalStore = useTerminalStore.getState()
        const existingTerminals = terminalStore.terminals.filter(
          (t) => t.projectId === projectIdToRestore
        )
        let liveProjectTerminals = existingTerminals.filter((terminal) => !!terminal.ptyId)

        if (liveProjectTerminals.length > 0) {
          emitTerminalContinuityEvent({
            name: 'restore-path-selected',
            correlationId: continuityCorrelationId,
            projectId: projectIdToRestore,
            details: {
              path: 'live-pty',
              liveTerminalCount: liveProjectTerminals.length
            }
          })

          // FIX #1: Release lock before disk I/O so other projects aren't blocked
          releaseGlobalSpawnLock(restoreOwnerId)
          const layout = await loadPersistedTerminals(projectIdToRestore)
          if (isCancelled()) {
            debugLog('useTerminalRestore', `CANCELLED [${callId}] after live layout load`)
            return
          }
          // The store may hold only some of this project's PTYs (one record
          // arrived before restore, e.g. after a renderer reload). Taking this
          // path on that alone used to drop every other running terminal's tab.
          const adoptedIds = adoptMissingProjectPtys(
            projectIdToRestore,
            await loadLiveProjectPtys(projectIdToRestore),
            layout
          )
          if (isCancelled()) {
            return
          }
          if (adoptedIds.length > 0) {
            liveProjectTerminals = useTerminalStore
              .getState()
              .terminals.filter(
                (terminal) => terminal.projectId === projectIdToRestore && !!terminal.ptyId
              )
          }

          const workspaceStore = useWorkspaceStore.getState()
          const preserveActiveTab = hasValidActiveAgentChatTab(workspaceStore, projectIdToRestore)
          reconcilePersistedHistoryIntoLiveTerminals(liveProjectTerminals, layout)
          const terminalIdToSelect = selectTerminalForProject(liveProjectTerminals, layout)

          for (const terminal of liveProjectTerminals) {
            workspaceStore.ensureTerminalTab(
              terminal.id,
              undefined,
              !preserveActiveTab && terminal.id === terminalIdToSelect
            )
          }

          if (isCancelled()) {
            debugLog('useTerminalRestore', `CANCELLED [${callId}] before workspace selection`)
            return
          }

          const terminalTab = terminalIdToSelect ? terminalTabId(terminalIdToSelect) : null
          const containingPane = terminalTab
            ? findPaneContainingTab(useWorkspaceStore.getState().root, terminalTab)
            : null
          const activePane = containingPane ?? workspaceStore.getActivePaneLeaf()
          if (!preserveActiveTab && terminalTab && activePane) {
            workspaceStore.setActiveTab(activePane.id, terminalTab)
          }

          if (terminalIdToSelect) {
            if (isCancelled()) {
              debugLog('useTerminalRestore', `CANCELLED [${callId}] before terminal selection`)
              return
            }

            useTerminalStore.getState().selectTerminal(terminalIdToSelect)
          }

          emitTerminalContinuityEvent({
            name: 'restore-complete',
            correlationId: continuityCorrelationId,
            projectId: projectIdToRestore,
            terminalId: terminalIdToSelect ?? undefined,
            details: {
              path: 'live-pty',
              liveTerminalCount: liveProjectTerminals.length,
              persistedLayoutLoaded: layout !== null
            }
          })
          return
        }

        // No terminals in memory - load from disk or create default
        // FIX #1: Release lock before disk I/O so other projects aren't blocked
        releaseGlobalSpawnLock(restoreOwnerId)
        const layout = await loadPersistedTerminals(projectIdToRestore)
        if (isCancelled()) {
          debugLog('useTerminalRestore', `CANCELLED [${callId}] after persisted layout load`)
          return
        }

        const restoreMode = layout && layout.terminals.length > 0 ? 'layout' : 'default'
        emitTerminalContinuityEvent({
          name: 'restore-path-selected',
          correlationId: continuityCorrelationId,
          projectId: projectIdToRestore,
          details: {
            path: restoreMode === 'layout' ? 'persisted-replay' : 'empty-state',
            persistedTerminalCount: layout?.terminals.length ?? 0
          }
        })

        let attempt = 0

        if (restoreMode !== 'layout') {
          // No live or persisted terminals for this project. Do NOT auto-spawn a
          // default terminal — that forces a terminal on the user every time they
          // create or switch to a project, which is poor UX. Instead, leave the
          // workspace on its empty leaf pane so PaneContent renders the empty-state
          // launcher (AgentLauncher), letting the user choose whether to open a
          // terminal or launch an agent.
          if (!isCancelled()) {
            emitTerminalContinuityEvent({
              name: 'restore-complete',
              correlationId: continuityCorrelationId,
              projectId: projectIdToRestore,
              details: {
                path: 'empty-state',
                persistedTerminalCount: layout?.terminals.length ?? 0,
                restoredTerminalCount: 0,
                attempt
              }
            })
          }
        } else {
          // Layout restore: let restoreFromLayout manage its own lock
          while (!isCancelled()) {
            const restoreResult = await restoreFromLayout(projectIdToRestore, layout!, isCancelled)

            if (restoreResult.status === 'completed') {
              if (!isCancelled()) {
                emitTerminalContinuityEvent({
                  name: 'restore-complete',
                  correlationId: continuityCorrelationId,
                  projectId: projectIdToRestore,
                  terminalId: restoreResult.selectedTerminalId,
                  details: {
                    path: restoreResult.path,
                    persistedTerminalCount: layout?.terminals.length ?? 0,
                    restoredTerminalCount: restoreResult.restoredTerminalCount ?? 0,
                    attempt
                  }
                })
              }
              break
            }

            if (restoreResult.status === 'cancelled') {
              break
            }

            if (restoreResult.status === 'failed') {
              emitTerminalContinuityEvent({
                name: 'restore-failed',
                correlationId: continuityCorrelationId,
                projectId: projectIdToRestore,
                details: {
                  callId,
                  attempt,
                  reason: 'permanent-restore-failure',
                  path: restoreResult.path
                }
              })
              break
            }

            // Blocked or retryable — wait and try again
            attempt += 1
            if (attempt >= MAX_RESTORE_RETRIES) {
              break
            }

            const retryDelayMs = RESTORE_RETRY_DELAY_MS * attempt
            emitTerminalContinuityEvent({
              name: 'restore-failed',
              correlationId: continuityCorrelationId,
              projectId: projectIdToRestore,
              details: {
                callId,
                attempt,
                reason: attempt >= MAX_RESTORE_RETRIES ? 'retry-limit-reached' : 'spawn-blocked',
                owner: GLOBAL_SPAWN_LOCK_OWNER,
                path: 'persisted-replay',
                nextDelayMs: attempt >= MAX_RESTORE_RETRIES ? undefined : retryDelayMs
              }
            })

            await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
          }
        }
      } catch (err: unknown) {
        debugLog('useTerminalRestore', `RESTORE ERROR [${callId}]`, {
          error: err instanceof Error ? err.message : String(err)
        })
        emitTerminalContinuityEvent({
          name: 'restore-failed',
          correlationId: continuityCorrelationId,
          projectId: projectIdToRestore,
          details: {
            callId,
            error: err instanceof Error ? err.message : String(err)
          }
        })
        console.error('Failed to restore terminals:', err)
        if (isCancelled()) {
          debugLog('useTerminalRestore', `CANCELLED [${callId}] after error`)
          return
        }
        // Fall back to default terminal
        await createDefaultTerminal(projectIdToRestore, isCancelled)
      } finally {
        // FIX #2: Always release & force-clear lock on cleanup to prevent deadlock
        if (GLOBAL_SPAWN_LOCK_OWNER === restoreOwnerId) {
          releaseGlobalSpawnLock(restoreOwnerId)
        }
        // Force-clear in case lock was held by this owner but release didn't catch it
        if (GLOBAL_SPAWN_LOCK_OWNER === restoreOwnerId) {
          GLOBAL_SPAWN_LOCK_OWNER = null
          debugLog('SPAWN_LOCK', `FORCE-RELEASED LOCK [${restoreOwnerId}]`)
        }
        debugLog('useTerminalRestore', `RESTORE COMPLETE [${callId}]`, {
          projectId: projectIdToRestore
        })
        isRestoringRef.current.delete(projectIdToRestore)
        PROJECT_RESTORE_LOCKS.delete(projectIdToRestore)
        setTerminalRestoreInProgress(projectIdToRestore, false, restoreOwnerId)
        const idx = RESTORE_CALL_STACK.indexOf(callId)
        if (idx > -1) RESTORE_CALL_STACK.splice(idx, 1)
      }
    }

    restoreTerminals()

    // CRITICAL: Cleanup function to handle project switching mid-restore
    // Capture projectId at effect run time to avoid stale closure in cleanup
    const projectIdForCleanup = activeProjectId
    return () => {
      // Signal cancellation to the async function
      cancelRestore()

      // If this effect is being cleaned up (project changed), remove the call from stack
      const idx = RESTORE_CALL_STACK.indexOf(callId)
      if (idx > -1) RESTORE_CALL_STACK.splice(idx, 1)

      // FIX #5: Also clean up the restoring flag for this project on cleanup
      isRestoringRef.current.delete(projectIdForCleanup)
      PROJECT_RESTORE_LOCKS.delete(projectIdForCleanup)
      setTerminalRestoreInProgress(projectIdForCleanup, false, restoreOwnerId)

      // FIX #1: Force-release global spawn lock on cleanup to prevent deadlock
      if (
        GLOBAL_SPAWN_LOCK_OWNER === restoreOwnerId ||
        GLOBAL_SPAWN_LOCK_OWNER?.startsWith(projectIdForCleanup)
      ) {
        GLOBAL_SPAWN_LOCK_OWNER = null
        debugLog('SPAWN_LOCK', `FORCE-RELEASED LOCK on cleanup [${restoreOwnerId}]`)
      }

      // FIX #7: Removed automatic cleanup on project switch.
      // Keeping terminals in memory allows "live-pty" restoration when switching back,
      // and prevents a race condition where terminals are wiped before being saved to disk.
      // PTYs are managed by the backend and their lifecycle is independent of the renderer store.
    }
  }, [activeProjectId])
}

/**
 * Select the appropriate terminal for a project
 * Uses multiple matching strategies: ID match, then name match, then fallback
 */
function hasValidActiveAgentChatTab(
  workspaceStore: ReturnType<typeof useWorkspaceStore.getState>,
  projectId: string
): boolean {
  const activePane = workspaceStore.getActivePaneLeaf()
  if (!activePane?.activeTabId) return false

  const activeTab = activePane.tabs.find((tab) => tab.id === activePane.activeTabId)
  if (!activeTab || activeTab.type !== 'agent-chat') return false

  const acpState = useAcpStore.getState()
  if (activeTab.conversationId) {
    return (
      Object.values(acpState.sessions).some(
        (session) =>
          session.conversationId === activeTab.conversationId && session.projectId === projectId
      ) ||
      acpState.sessionIndex.some(
        (entry) =>
          entry.conversationId === activeTab.conversationId && entry.projectId === projectId
      )
    )
  }
  return Boolean(
    activeTab.sessionId &&
      (acpState.sessions[activeTab.sessionId]?.projectId === projectId ||
        acpState.sessionIndex.some(
          (entry) => entry.id === activeTab.sessionId && entry.projectId === projectId
        ))
  )
}

function reconcilePersistedHistoryIntoLiveTerminals(
  liveProjectTerminals: TerminalRecord[],
  layout: PersistedTerminalLayout | null
): void {
  if (!layout) {
    return
  }

  const store = useTerminalStore.getState()
  const persistedById = new Map(layout.terminals.map((terminal) => [terminal.id, terminal]))

  const nextTerminals = store.terminals.map((terminal) => {
    const liveTerminal = liveProjectTerminals.find((candidate) => candidate.id === terminal.id)
    if (!liveTerminal) {
      return terminal
    }

    const persistedTerminal =
      persistedById.get(liveTerminal.id) ||
      layout.terminals.find(
        (candidate) =>
          candidate.name === liveTerminal.name &&
          candidate.shell === liveTerminal.shell &&
          candidate.cwd === liveTerminal.cwd
      )

    if (!persistedTerminal) {
      return terminal
    }

    return {
      ...terminal,
      pendingScrollback: terminal.pendingScrollback ?? persistedTerminal.scrollback,
      transcript: terminal.transcript ?? persistedTerminal.transcript,
      // R3: also carry the captured DEC modes so a pane-transition remount can
      // replay them (the live tracker is reset on unmount→remount). Prefer the
      // persisted snapshot when present so a stale in-memory pendingModes can't
      // override newer persisted state (e.g. alt-screen turned off after restore).
      pendingModes:
        persistedTerminal.modes != null ? persistedTerminal.modes : terminal.pendingModes
    }
  })

  store.setTerminals(nextTerminals)
}

function selectTerminalForProject(
  existingTerminals: Array<{ id: string; name: string; projectId?: string }>,
  layout: PersistedTerminalLayout | null
): string | null {
  if (existingTerminals.length === 0) {
    return null
  }

  const terminalStore = useTerminalStore.getState()
  const activeTerminalId = terminalStore.activeTerminalId

  // Strategy 0: keep currently active live terminal selected if it still belongs to project
  if (activeTerminalId) {
    const activeLiveMatch = existingTerminals.find((t) => t.id === activeTerminalId)
    if (activeLiveMatch) {
      return activeLiveMatch.id
    }
  }

  let terminalIdToSelect: string | null = null

  if (layout?.activeTerminalId) {
    // Strategy 1: Direct ID match (terminals stayed in memory with same IDs)
    const directMatch = existingTerminals.find((t) => t.id === layout.activeTerminalId)
    if (directMatch) {
      terminalIdToSelect = directMatch.id
    } else {
      // Strategy 2: Match by name (IDs regenerated but names preserved)
      const persistedActive = layout.terminals.find((pt) => pt.id === layout.activeTerminalId)
      if (persistedActive) {
        const nameMatch = existingTerminals.find((t) => t.name === persistedActive.name)
        if (nameMatch) {
          terminalIdToSelect = nameMatch.id
        }
      }
    }
  }

  // Fallback: select first terminal for this project
  if (!terminalIdToSelect) {
    terminalIdToSelect = existingTerminals[0].id
  }

  return terminalIdToSelect
}

/**
 * Restore terminals from persisted layout (only when no terminals exist in memory)
 */
interface RestoreExecutionResult {
  status: 'completed' | 'cancelled' | 'blocked' | 'failed'
  selectedTerminalId?: string
  restoredTerminalCount?: number
  path: 'live-pty' | 'persisted-replay' | 'default-terminal'
}

async function restoreFromLayout(
  projectId: string,
  persistedLayout: PersistedTerminalLayout,
  isCancelled: () => boolean
): Promise<RestoreExecutionResult> {
  const restoreId = `restore-${randomUUID().slice(0, 5)}`
  const layout = dropDuplicatePtyRecords(persistedLayout)
  if (layout !== persistedLayout) {
    debugLog('restoreFromLayout', `DROPPED duplicate PTY records [${restoreId}]`, {
      projectId,
      dropped: persistedLayout.terminals.length - layout.terminals.length
    })
  }
  // No conversation scope here by construction: `terminals/{projectId}` holds
  // scope-less project terminals only (see `isProjectScopedTerminal`), and the
  // record carries no conversation of its own. Adopting whichever conversation
  // happens to be active at restore time would attribute these terminals to an
  // unrelated chat and register them as its SessionWorkspace resources.

  // FIX #2: Use proper lock acquire/release with owner tracking
  if (!acquireGlobalSpawnLock(restoreId)) {
    debugLog('restoreFromLayout', `BLOCKED [${restoreId}] Global spawn lock is active!`)
    return { status: 'blocked', path: 'persisted-replay' }
  }

  resetSpawnCallCount(restoreId)

  if (layout.terminals.length > MAX_SPAWN_LIMIT) {
    debugLog('restoreFromLayout', `BLOCKED [${restoreId}] Spawn limit exceeded`, {
      count: layout.terminals.length,
      limit: MAX_SPAWN_LIMIT
    })
    releaseGlobalSpawnLock(restoreId)
    return { status: 'failed', path: 'persisted-replay' }
  }

  try {
    if (isCancelled()) {
      debugLog('restoreFromLayout', `CANCELLED [${restoreId}] before restore`)
      return { status: 'cancelled', path: 'persisted-replay' }
    }

    const terminalStore = useTerminalStore.getState()
    const projectStore = useProjectStore.getState()
    const project = projectStore.projects.find((p) => p.id === projectId)

    // Resolve project env vars for spawn
    // TODO: Pass actual system env from backend for variable expansion
    const { env: projectEnv, hasProjectEnv } = resolveEnvForSpawn(project?.envVars, {})
    const customAgents = await loadCustomAgents()

    debugLog('restoreFromLayout', `START [${restoreId}] ACQUIRING LOCK`, {
      projectId,
      terminalCount: layout.terminals.length,
      existingTerminalsCount: terminalStore.terminals.filter((t) => t.projectId === projectId)
        .length,
      allTerminalsCount: terminalStore.terminals.length,
      spawnCallCount: SPAWN_CALL_COUNT
    })

    // Create all terminals at once to avoid multiple re-renders
    const newTerminals: Array<{
      id: string
      name: string
      projectId: string
      shell: string
      viewState: 'visible'
      cwd?: string
      output: never[]
      healthStatus?: 'running'
      pendingScrollback?: string[]
      transcript?: string
      // R3: DEC private-mode snapshot replayed before pendingScrollback on mount.
      pendingModes?: PersistedTerminal['modes']
      ptyId?: string
      // Live Core PTY adopted by identity; must not be terminated on cancel.
      adopted?: boolean
      // CAP-3: lease credential issued by resume (adopt) or restore re-spawn.
      // In-memory only, never persisted.
      claim?: string
      // Stable canvas card key carried from the persisted record.
      canvasId?: string
      // ADR-004.4: restored agent metadata (re-applied after store insert)
      kind?: 'shell' | 'agent'
      agentId?: string
      agentName?: string
      agentProgram?: string
      agentArgs?: string[]
      agentSession?: TerminalAgentSession
    }> = []

    // A remembered agent session is reopened at most once per restore, even if
    // two terminals remembered it; its resume command is typed into the fresh
    // shell once the terminals are in the store.
    const resumeAgentSessions = useAppSettingsStore.getState().settings.resumeAgentSessionsOnRestore
    const resumedSessionKeys = new Set<string>()
    const pendingResumeWrites: PendingResumeWrite[] = []
    let hasHostResumedTerminal = false

    // Map old IDs to new IDs for active terminal selection and pane remapping
    const idMap = new Map<string, string>()
    const liveProjectPtys = await loadLiveProjectPtys(projectId)
    if (isCancelled()) {
      debugLog('restoreFromLayout', `CANCELLED [${restoreId}] after live PTY list`)
      return { status: 'cancelled', path: 'persisted-replay' }
    }
    const liveById = new Map(liveProjectPtys.map((live) => [live.id, live]))
    const claimedLiveIds = new Set<string>()

    for (const persistedTerminal of layout.terminals) {
      if (isCancelled()) {
        await cleanupSpawnedPtys(newTerminals, restoreId, 'during restore loop')
        debugLog('restoreFromLayout', `CANCELLED [${restoreId}] during restore loop`)
        return { status: 'cancelled', path: 'persisted-replay' }
      }

      const terminalCallId = `${restoreId}-${persistedTerminal.name}-${randomUUID().slice(0, 3)}`
      SPAWN_TRACKER.set(terminalCallId, (SPAWN_TRACKER.get(terminalCallId) || 0) + 1)
      let spawnTimeout: ReturnType<typeof setTimeout> | null = null

      debugLog('restoreFromLayout', `Spawning terminal [${terminalCallId}]`, {
        name: persistedTerminal.name,
        shell: persistedTerminal.shell,
        cwd: persistedTerminal.cwd,
        spawnCount: SPAWN_TRACKER.get(terminalCallId)
      })

      const newId = randomUUID()
      TERMINALS_PENDING_PTY_ASSIGNMENT.add(newId)

      try {
        const resolvedShell = await resolveShellToPath(persistedTerminal.shell)
        if (isCancelled()) {
          await cleanupSpawnedPtys(newTerminals, restoreId, 'after shell resolution')
          debugLog('restoreFromLayout', `CANCELLED [${terminalCallId}] after shell resolution`)
          return { status: 'cancelled', path: 'persisted-replay' }
        }

        const normalizedShell = normalizeShellForStartup(resolvedShell)
        // ADR-004.4: agent terminals restore by re-spawning the agent program
        // with its baseArgs but WITHOUT the seed prompt, so the TUI boots fresh
        // rather than re-submitting a stale task. The transcript replay still
        // shows the prior conversation visually.
        const isAgentTerminal =
          persistedTerminal.kind === 'agent' && !!persistedTerminal.agentProgram
        const agentDef =
          isAgentTerminal && persistedTerminal.agentId
            ? (getBuiltInAgent(persistedTerminal.agentId) ??
              customAgents.find((a) => a.id === persistedTerminal.agentId))
            : undefined
        const agentEnv = agentDef?.env ? resolveAgentEnv(agentDef.env, projectEnv) : {}
        const spawnEnv =
          hasProjectEnv || Object.keys(agentEnv).length > 0
            ? { ...projectEnv, ...agentEnv }
            : undefined
        const agentSpawnOptions = isAgentTerminal
          ? {
              program: persistedTerminal.agentProgram,
              args: persistedTerminal.agentArgs ?? [],
              kind: 'agent' as const
            }
          : null
        const rememberedSession = reviveTerminalAgentSession(persistedTerminal.agentSession)

        const liveMatch = matchLiveProjectPty(
          persistedTerminal,
          liveById,
          liveProjectPtys,
          claimedLiveIds,
          normalizedShell
        )
        if (liveMatch) {
          // Adopt identity only. Resume/watch here would start Core replay
          // before ConnectedTerminal binds the primary writer, and the bytes
          // would never reach xterm. The mounted pane watches from seq 0 so
          // the 256 KiB ring is the single painter (RV-202); the persisted
          // snapshot is deliberately NOT applied on top of it.
          if (isCancelled()) {
            debugLog(
              'restoreFromLayout',
              `CANCELLED [${terminalCallId}] after live PTY adopt; leaving Core PTY intact`,
              { ptyId: liveMatch.id }
            )
            continue
          }
          claimedLiveIds.add(liveMatch.id)
          idMap.set(persistedTerminal.id, newId)
          newTerminals.push({
            id: newId,
            name: persistedTerminal.name,
            projectId,
            shell: normalizedShell,
            cwd: persistedTerminal.cwd,
            output: [],
            viewState: 'visible',
            ptyId: liveMatch.id,
            adopted: true,
            canvasId: stableCanvasId(persistedTerminal),
            ...(persistedTerminal.modes ? { pendingModes: persistedTerminal.modes } : {}),
            ...(isAgentTerminal
              ? {
                  kind: 'agent' as const,
                  agentId: persistedTerminal.agentId,
                  agentName: persistedTerminal.agentName,
                  agentProgram: persistedTerminal.agentProgram,
                  agentArgs: persistedTerminal.agentArgs
                }
              : {}),
            // Still running: nothing to resume, but keep knowing what it is.
            ...(rememberedSession ? { agentSession: rememberedSession } : {})
          })
          debugLog('restoreFromLayout', `Adopted live PTY [${terminalCallId}]`, {
            ptyId: liveMatch.id
          })
          continue
        }

        // The process is gone. If it was running an agent session, reopen that
        // session where it ran instead of only replaying its old screen.
        const runtimeHook = persistedTerminal.ptyId
          ? getAgentHookRuntimeState(persistedTerminal.ptyId)
          : undefined
        const runtimeTrustedRef =
          runtimeHook &&
          runtimeHook.state !== 'ended' &&
          (runtimeHook.restore_state === 'confirmed' ||
            runtimeHook.restore_state === 'interrupted') &&
          runtimeHook.identity.source === 'hook' &&
          runtimeHook.identity.descriptor_id
            ? {
                descriptor_id: runtimeHook.identity.descriptor_id,
                generation: runtimeHook.generation
              }
            : undefined
        const trustedRef = persistedTerminal.agentSession?.descriptor_ref ?? runtimeTrustedRef
        if (resumeAgentSessions && trustedRef) {
          // Display argv in the layout is never executable authority.
          const facade = agentHooksApi
          try {
            const plan = await facade.resumePlan({
              descriptor_id: trustedRef.descriptor_id,
              project_id: projectId,
              expected_generation: trustedRef.generation
            })
            if (isCancelled()) {
              await cleanupSpawnedPtys(newTerminals, restoreId, 'cancelled-trusted-resume')
              return { status: 'cancelled', path: 'persisted-replay' }
            }
            const restored = await facade.resumeSpawn({
              plan_id: plan.plan_id,
              descriptor_id: trustedRef.descriptor_id,
              expected_generation: trustedRef.generation
            })
            // A project switch cannot kill a PTY already started by the host.
            if (isCancelled()) {
              await cleanupSpawnedPtys(newTerminals, restoreId, 'cancelled-trusted-resume')
              return { status: 'cancelled', path: 'persisted-replay' }
            }
            hasHostResumedTerminal = true
            idMap.set(persistedTerminal.id, newId)
            newTerminals.push({
              id: newId,
              name: persistedTerminal.name,
              projectId,
              shell: normalizedShell,
              cwd: persistedTerminal.cwd,
              output: [],
              healthStatus: 'running',
              viewState: 'visible',
              ptyId: restored.pty_id,
              adopted: true,
              canvasId: stableCanvasId(persistedTerminal),
              ...(isAgentTerminal
                ? {
                    kind: 'agent' as const,
                    agentId: persistedTerminal.agentId,
                    agentName: persistedTerminal.agentName,
                    agentProgram: persistedTerminal.agentProgram,
                    agentArgs: persistedTerminal.agentArgs
                  }
                : {}),
              ...(rememberedSession
                ? {
                    agentSession: {
                      ...rememberedSession,
                      descriptor_ref: {
                        descriptor_id: trustedRef.descriptor_id,
                        generation: restored.generation
                      }
                    }
                  }
                : {})
            })
          } catch {
            void logFrontendError({
              source: 'terminal-restore',
              message: 'Trusted agent resume refused',
              level: 'warn'
            })
          }
          // Do not fall back to layout argv when the trusted host refuses.
          continue
        }

        const manualAgentStart = needsManualAgentStart(rememberedSession)
        const sessionKey = rememberedSession
          ? `${rememberedSession.agentId}:${rememberedSession.sessionId}`
          : ''
        const resumeSession =
          resumeAgentSessions &&
          !manualAgentStart &&
          rememberedSession &&
          !resumedSessionKeys.has(sessionKey)
            ? rememberedSession
            : null
        if (resumeSession) resumedSessionKeys.add(sessionKey)
        const spawnCwd = resumeSession?.cwd ?? persistedTerminal.cwd
        // An agent tab has no shell to type into: run the resume command as
        // its program. A shell tab gets the command typed once it is up.
        const programSpawnOptions = manualAgentStart
          ? undefined
          : resumeSession && agentSpawnOptions
            ? {
                program: resumeSession.resumeArgv[0],
                args: resumeSession.resumeArgv.slice(1),
                kind: 'agent' as const
              }
            : agentSpawnOptions

        // FIX #1: Wrap spawn in timeout to prevent indefinite lock blocking
        // FIX #1b: Kill orphan PTY if timeout fires after spawn resolves
        let spawnPtyId: string | null = null
        let timedOut = false
        const spawnResult = await Promise.race([
          (async () => {
            const result = await terminalApi.spawn(
              programSpawnOptions
                ? {
                    projectId,
                    terminalScreenEngine: resolveTerminalScreenEngine(
                      useProjectStore.getState().projects.find((p) => p.id === projectId)
                    ),
                    cwd: spawnCwd,
                    ...programSpawnOptions,
                    ...(spawnEnv ? { env: spawnEnv } : {})
                  }
                : {
                    projectId,
                    terminalScreenEngine: resolveTerminalScreenEngine(
                      useProjectStore.getState().projects.find((p) => p.id === projectId)
                    ),
                    shell: normalizedShell,
                    cwd: spawnCwd,
                    ...(spawnEnv ? { env: spawnEnv } : {})
                  }
            )
            if (spawnTimeout) {
              clearTimeout(spawnTimeout)
              spawnTimeout = null
            }
            if (result.success) {
              if (timedOut) {
                void killOrphanPty(result.data.id, terminalCallId)
                spawnPtyId = null
                return { success: false, error: 'Spawn timeout exceeded', data: null }
              }

              spawnPtyId = result.data.id
            } else {
              spawnPtyId = null
            }
            return result
          })(),
          (async () => {
            return new Promise<{ success: false; error: string; data: null }>((resolve) => {
              spawnTimeout = setTimeout(() => {
                timedOut = true
                debugLog('restoreFromLayout', `SPAWN TIMEOUT for terminal [${terminalCallId}]`)
                if (spawnPtyId) void killOrphanPty(spawnPtyId, terminalCallId)
                resolve({ success: false, error: 'Spawn timeout exceeded', data: null })
              }, SPAWN_TIMEOUT_MS)
            })
          })()
        ])

        debugLog('restoreFromLayout', `Spawn result [${terminalCallId}]`, {
          success: spawnResult.success,
          error: spawnResult.success ? undefined : spawnResult.error,
          ptyId: spawnResult.success && spawnResult.data ? spawnResult.data.id : 'FAILED'
        })

        const spawnData = spawnResult.success ? spawnResult.data : null

        if (!spawnResult.success || !spawnData) {
          debugLog('restoreFromLayout', `Spawn FAILED, skipping [${terminalCallId}]`)
          continue
        }

        if (isCancelled()) {
          debugLog('restoreFromLayout', `CANCELLED [${terminalCallId}] after spawn; killing PTY`, {
            ptyId: spawnData.id
          })

          const killResult = await terminalApi.terminate(spawnData.id)
          if (!killResult.success) {
            console.error('Failed to kill cancelled restore PTY:', killResult.error)
          }
          continue
        }

        // FIX #6: Increment SPAWN_CALL_COUNT for each successful spawn in the loop
        SPAWN_CALL_COUNT++

        if (resumeSession && !agentSpawnOptions) {
          pendingResumeWrites.push({
            ptyId: spawnData.id,
            command: resumeCommandLine(resumeSession)
          })
        }

        idMap.set(persistedTerminal.id, newId)
        newTerminals.push({
          id: newId,
          name:
            manualAgentStart && !persistedTerminal.name.endsWith(' — manual start required')
              ? `${persistedTerminal.name} — manual start required`
              : persistedTerminal.name,
          projectId,
          shell: normalizedShell,
          cwd: spawnCwd,
          output: [],
          healthStatus: 'running',
          viewState: 'visible',
          pendingScrollback: persistedTerminal.scrollback,
          transcript: persistedTerminal.transcript,
          ptyId: spawnData.id,
          canvasId: stableCanvasId(persistedTerminal),
          // CAP-3: the restore re-spawn issues a fresh lease — capture it.
          ...(spawnData.claim ? { claim: spawnData.claim } : {}),
          // R3: carry the captured DEC mode snapshot so ConnectedTerminal can
          // replay it (via buildScrollbackRestorePayload) before the content.
          ...(persistedTerminal.modes ? { pendingModes: persistedTerminal.modes } : {}),
          // ADR-004.4: carry restored agent metadata so the tab labels as the
          // agent and re-persists correctly. Seed prompt stays dropped.
          ...(isAgentTerminal && !manualAgentStart
            ? {
                kind: 'agent' as const,
                agentId: persistedTerminal.agentId,
                agentName: persistedTerminal.agentName,
                agentProgram: persistedTerminal.agentProgram,
                agentArgs: persistedTerminal.agentArgs
              }
            : {}),
          ...(manualAgentStart
            ? { agentSession: rememberedSession! }
            : resumeSession
              ? { agentSession: resumeSession }
              : {})
        })
      } finally {
        if (spawnTimeout) clearTimeout(spawnTimeout)
        TERMINALS_PENDING_PTY_ASSIGNMENT.delete(newId)
      }
    }

    if (isCancelled()) {
      await cleanupSpawnedPtys(newTerminals, restoreId, 'before store mutation')
      debugLog('restoreFromLayout', `CANCELLED [${restoreId}] before store mutation`)
      return { status: 'cancelled', path: 'persisted-replay' }
    }

    if (newTerminals.length === 0) {
      if (
        resumeAgentSessions &&
        layout.terminals.some((terminal) => terminal.agentSession?.descriptor_ref)
      ) {
        return { status: 'failed', path: 'persisted-replay' }
      }
      debugLog(
        'restoreFromLayout',
        `NO TERMINALS RESTORED [${restoreId}] - falling back to default terminal`,
        {
          projectId,
          persistedCount: layout.terminals.length
        }
      )
      // FIX #1: Release lock before fallback (createDefaultTerminal acquires its own)
      releaseGlobalSpawnLock(restoreId)
      const fallbackResult = await createDefaultTerminal(projectId, isCancelled)
      return {
        ...fallbackResult,
        path: fallbackResult.path
      }
    }

    // Add all terminals at once
    // The restore work awaits PTY spawns. Read the store again here so a
    // terminal created by the user while restore was in flight is not erased
    // by the stale startup snapshot.
    const existingTerminals = useTerminalStore.getState().terminals
    useTerminalStore.getState().setTerminals([...existingTerminals, ...newTerminals])
    typeResumeCommands(pendingResumeWrites)

    if (idMap.size > 0) {
      useWorkspaceStore.getState().remapTerminalTabs(Object.fromEntries(idMap))
    }

    // Determine which terminal should be active
    let activeId = newTerminals[0]?.id || ''
    if (layout.activeTerminalId && idMap.has(layout.activeTerminalId)) {
      activeId = idMap.get(layout.activeTerminalId)!
    }

    // Select the active terminal
    if (activeId) {
      terminalStore.selectTerminal(activeId)
    }

    // Autosave skips the restore's own store writes, so a PTY spawned here
    // stays unrecorded until something else changes. If Se then exits without
    // its quit flush (crash, forced kill), the next restore finds the old dead
    // ptyId, spawns yet another shell and leaves this one running with no tab.
    // Record the result now — also when duplicate records were dropped.
    if (
      hasHostResumedTerminal ||
      newTerminals.some((terminal) => !terminal.adopted) ||
      layout !== persistedLayout
    ) {
      void saveTerminalLayout(projectId)
    }

    // CRITICAL: Get fresh state after mutations for accurate logging
    const freshTerminalStore = useTerminalStore.getState()

    debugLog('restoreFromLayout', `COMPLETE [${restoreId}]`, {
      terminalsCreated: newTerminals.length,
      totalTerminalsInStore: freshTerminalStore.terminals.length,
      terminalIds: freshTerminalStore.terminals.map((t) => ({ id: t.id, ptyId: t.ptyId })),
      spawnTrackerEntries: SPAWN_TRACKER.size,
      totalSpawnCalls: SPAWN_CALL_COUNT
    })

    return {
      status: 'completed',
      path: 'persisted-replay',
      selectedTerminalId: activeId || undefined,
      restoredTerminalCount: newTerminals.length
    }
  } finally {
    cleanupGlobalState(restoreId)
    releaseGlobalSpawnLock(restoreId)
    debugLog('restoreFromLayout', `RELEASED LOCK [${restoreId}]`, {
      totalSpawnCalls: SPAWN_CALL_COUNT
    })
  }
}

interface PendingResumeWrite {
  ptyId: string
  command: string
}

/** How long a fresh shell gets to start before its resume command is typed. */
export const RESUME_COMMAND_DELAY_MS = 600

function typeResumeCommands(writes: PendingResumeWrite[]): void {
  if (writes.length === 0) return
  setTimeout(() => {
    for (const { ptyId, command } of writes) {
      void terminalApi.write(ptyId, `${command}\r`).then((result) => {
        if (!result.success) {
          console.warn('[restore] could not type the agent resume command:', result.error)
        }
      })
    }
  }, RESUME_COMMAND_DELAY_MS)
}

/**
 * Create a default terminal when no persisted data exists
 */
async function createDefaultTerminal(
  projectId: string,
  isCancelled: () => boolean
): Promise<RestoreExecutionResult> {
  const defaultId = `default-${randomUUID().slice(0, 5)}`
  // A project's default terminal is scope-less for the same reason the restored
  // ones are: nothing about it belongs to whichever chat is open right now.

  // FIX #2: Use proper lock acquire/release with owner tracking
  if (!acquireGlobalSpawnLock(defaultId)) {
    debugLog('createDefaultTerminal', `BLOCKED [${defaultId}] Global spawn lock is active`)
    return { status: 'blocked', path: 'default-terminal' }
  }

  resetSpawnCallCount(defaultId)
  let spawnTimeout: ReturnType<typeof setTimeout> | null = null

  try {
    if (isCancelled()) {
      debugLog('createDefaultTerminal', `CANCELLED [${defaultId}] before restore`)
      return { status: 'cancelled', path: 'default-terminal' }
    }

    const terminalStore = useTerminalStore.getState()
    const projectStore = useProjectStore.getState()
    const appSettings = useAppSettingsStore.getState()

    debugLog('createDefaultTerminal', `START [${defaultId}] ACQUIRING LOCK`, {
      projectId,
      existingTerminals: terminalStore.terminals.filter((t) => t.projectId === projectId).length,
      spawnCallCount: SPAWN_CALL_COUNT
    })

    // CRITICAL: Double-check if project already has terminals (including those just added)
    // This prevents race conditions where multiple createDefaultTerminal calls happen
    const existingTerminals = terminalStore.terminals.filter((t) => t.projectId === projectId)
    if (existingTerminals.length > 0) {
      debugLog('createDefaultTerminal', `SKIPPED [${defaultId}]: terminals already exist`, {
        count: existingTerminals.length,
        terminalIds: existingTerminals.map((t) => t.id)
      })
      terminalStore.selectTerminal(existingTerminals[0].id)
      return {
        status: 'completed',
        path: 'default-terminal',
        selectedTerminalId: existingTerminals[0].id,
        restoredTerminalCount: existingTerminals.length
      }
    }

    // CRITICAL: Also check if a spawn is already in progress for this project
    // by checking if any terminal in the store is being restored
    const restoringTerminals = terminalStore.terminals.filter(
      (t) => !t.ptyId && t.projectId === projectId
    )
    if (restoringTerminals.length > 0) {
      debugLog('createDefaultTerminal', `SKIPPED [${defaultId}]: terminals already being created`, {
        count: restoringTerminals.length
      })
      return { status: 'blocked', path: 'default-terminal' }
    }

    // Get shell from fallback chain: project -> app settings -> system default
    // Then resolve shell name to path for backward compatibility
    const project = projectStore.projects.find((p) => p.id === projectId)
    const shellSetting = project?.defaultShell || appSettings.settings.defaultShell || ''
    const resolvedShell = await resolveShellToPath(shellSetting)
    if (isCancelled()) {
      debugLog('createDefaultTerminal', `CANCELLED [${defaultId}] after shell resolution`)
      return { status: 'cancelled', path: 'default-terminal' }
    }

    const shell = normalizeShellForStartup(resolvedShell)

    // Resolve project env vars for spawn
    // TODO: Pass actual system env from backend for variable expansion
    const { env, hasProjectEnv } = resolveEnvForSpawn(project?.envVars, {})

    const cwd = getDefaultCwdForProject(projectId)

    // Ensure worktree symlinks are reconciled before spawning
    try {
      await ensureWorktreeSymlinks(projectId)
    } catch {
      // Symlink reconciliation is best-effort during restore
    }

    debugLog('createDefaultTerminal', `Spawning default terminal [${defaultId}]`, {
      shell,
      cwd
    })

    // FIX #1: Wrap spawn in timeout to prevent indefinite lock blocking
    let spawnPtyId: string | null = null
    let timedOut = false
    const spawnResult = await Promise.race([
      (async () => {
        const result = await terminalApi.spawn({
          shell,
          cwd,
          projectId,
          terminalScreenEngine: resolveTerminalScreenEngine(
            useProjectStore.getState().projects.find((p) => p.id === projectId)
          ),
          ...(hasProjectEnv ? { env } : {})
        })
        if (spawnTimeout) {
          clearTimeout(spawnTimeout)
          spawnTimeout = null
        }
        if (result.success) {
          if (timedOut) {
            void killOrphanPty(result.data.id, defaultId)
            spawnPtyId = null
            return { success: false, error: 'Spawn timeout exceeded', data: null }
          }

          spawnPtyId = result.data.id
        } else {
          spawnPtyId = null
        }
        return result
      })(),
      (async () => {
        return new Promise<{ success: false; error: string; data: null }>((resolve) => {
          spawnTimeout = setTimeout(() => {
            timedOut = true
            debugLog('createDefaultTerminal', `SPAWN TIMEOUT [${defaultId}]`)
            if (spawnPtyId) void killOrphanPty(spawnPtyId, defaultId)
            resolve({ success: false, error: 'Spawn timeout exceeded', data: null })
          }, SPAWN_TIMEOUT_MS)
        })
      })()
    ])

    debugLog('createDefaultTerminal', `Spawn result [${defaultId}]`, {
      success: spawnResult.success,
      error: spawnResult.success ? undefined : spawnResult.error,
      ptyId: spawnResult.success && spawnResult.data ? spawnResult.data.id : 'FAILED'
    })

    const spawnData = spawnResult.success ? spawnResult.data : null

    if (isCancelled()) {
      if (spawnData) {
        debugLog('createDefaultTerminal', `CANCELLED [${defaultId}] after spawn; killing PTY`, {
          ptyId: spawnData.id
        })

        const killResult = await terminalApi.terminate(spawnData.id)
        if (!killResult.success) {
          console.error('Failed to kill cancelled default terminal PTY:', killResult.error)
        }
      } else {
        debugLog('createDefaultTerminal', `CANCELLED [${defaultId}] after failed spawn`)
      }
      return { status: 'cancelled', path: 'default-terminal' }
    }

    if (!spawnData) {
      debugLog('createDefaultTerminal', `Spawn FAILED [${defaultId}]`)
      return { status: 'failed', path: 'default-terminal' }
    }

    SPAWN_CALL_COUNT++

    // Create default terminal - addTerminal also sets it as active
    const newTerminal = terminalStore.addTerminal(
      i18n.t('defaultName', {
        ns: 'terminal',
        number: formatNumber(1),
        defaultValue: 'Terminal {{number}}'
      }),
      projectId,
      shell,
      cwd
    )
    useTerminalStore.setState((state) => ({
      terminals: state.terminals.map((terminal) =>
        terminal.id === newTerminal.id
          ? {
              ...terminal,
              viewState: 'visible'
            }
          : terminal
      )
    }))
    terminalStore.setTerminalPtyId(newTerminal.id, spawnData.id)
    // CAP-3: store the issued lease credential (in-memory only).
    if (spawnData.claim) {
      terminalStore.setTerminalClaim(spawnData.id, spawnData.claim)
    }

    // Explicitly select to ensure activeTerminalId is set correctly
    terminalStore.selectTerminal(newTerminal.id)

    // CRITICAL: Get fresh state after mutations for accurate logging
    const freshTerminalStore = useTerminalStore.getState()

    debugLog('createDefaultTerminal', `COMPLETE [${defaultId}]`, {
      terminalId: newTerminal.id,
      ptyId: spawnData.id,
      totalTerminalsInStore: freshTerminalStore.terminals.length,
      totalSpawnCalls: SPAWN_CALL_COUNT
    })

    return {
      status: 'completed',
      path: 'default-terminal',
      selectedTerminalId: newTerminal.id,
      restoredTerminalCount: 1
    }
  } finally {
    if (spawnTimeout) clearTimeout(spawnTimeout)
    // FIX #2: Always release the global spawn lock
    releaseGlobalSpawnLock(defaultId)
    // FIX #7: Cleanup global debug state
    cleanupGlobalState(defaultId)
    debugLog('createDefaultTerminal', `RELEASED LOCK [${defaultId}]`, {
      totalSpawnCalls: SPAWN_CALL_COUNT
    })
  }
}
