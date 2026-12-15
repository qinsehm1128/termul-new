import { useEffect, useRef } from 'react'
import { isSameAgentSession } from '@/lib/agents/live-agent-sessions'
import { persistenceApi } from '@/lib/api'
import { logFrontendError } from '@/lib/log-api'
import { recordTerminalContinuityEvent } from '@/lib/terminal-continuity-instrumentation'
import { isProjectScopedTerminal, type Terminal } from '@/types/project'
import type {
  PersistedTerminal,
  PersistedTerminalLayout
} from '../../shared/types/persistence.types'
import { PersistenceKeys } from '../../shared/types/persistence.types'
import { useProjectStore } from '../stores/project-store'
import { useTerminalStore } from '../stores/terminal-store'
import { extractScrollback, getTerminalModes } from '../utils/terminal-registry'

function transcriptToScrollback(transcript?: string): string[] | undefined {
  if (!transcript) {
    return undefined
  }

  // Approximate reconstruction of rendered output from raw PTY transcript.
  const ESC = String.fromCharCode(27)
  const BEL = String.fromCharCode(7)
  const oscSequenceRegex = new RegExp(`${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)`, 'g')
  const ansiSequenceRegex = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, 'g')
  const withoutOsc = transcript.replace(oscSequenceRegex, '')
  const withoutAnsi = withoutOsc.replace(ansiSequenceRegex, '')
  const normalized = withoutAnsi
    .replace(/\r\n/g, '\n')
    .replace(/([^\n])\r(?!\n)/g, '$1')
    .replace(/\r/g, '\n')
  const lines = normalized.split('\n')

  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  return lines.length > 0 ? lines : undefined
}

function mergeScrollback(snapshot?: string[], transcript?: string): string[] | undefined {
  if (snapshot && snapshot.length > 0) {
    return snapshot
  }

  const transcriptLines = transcriptToScrollback(transcript)

  if (transcriptLines && transcriptLines.length > 0) {
    return transcriptLines
  }

  return undefined
}

interface PersistedTerminalSnapshot {
  persistedTerminal: PersistedTerminal
  scrollbackExtractionAvailable: boolean
  extractedScrollbackLineCount: number
}

function toPersistedTerminalSnapshot(terminal: Terminal): PersistedTerminalSnapshot {
  // R3: modes travel alongside scrollback, keyed by the same registry id the
  // tracker is registered under (ptyId ?? id), so they reach the restore payload.
  const registryId = terminal.ptyId ?? terminal.id
  const extractedScrollback = extractScrollback(registryId)
  const capturedModes = getTerminalModes(registryId)

  return {
    persistedTerminal: {
      id: terminal.id,
      name: terminal.name,
      shell: terminal.shell,
      cwd: terminal.cwd,
      // Project-scope only: serializeTerminalsForProject already drops conversation
      // terminals, so a ptyId here never becomes a second conversation authority.
      ...(terminal.ptyId && !terminal.conversationId ? { ptyId: terminal.ptyId } : {}),
      // Stable canvas card key. It equals `id` on a fresh terminal, where writing it
      // would only duplicate the id; an older record without it starts from `id`.
      ...(terminal.canvasId && terminal.canvasId !== terminal.id
        ? { canvasId: terminal.canvasId }
        : {}),
      scrollback: mergeScrollback(extractedScrollback, terminal.transcript),
      transcript: terminal.transcript,
      ...(capturedModes ? { modes: capturedModes } : {}),
      // ADR-004.4: persist agent identity + program/baseArgs (no seed prompt).
      ...(terminal.kind === 'agent'
        ? {
            kind: 'agent' as const,
            agentId: terminal.agentId,
            agentName: terminal.agentName,
            agentProgram: terminal.agentProgram,
            agentArgs: terminal.agentArgs
          }
        : {}),
      ...(terminal.agentSession
        ? {
            agentSession: {
              agentId: terminal.agentSession.agentId,
              sessionId: terminal.agentSession.sessionId,
              resumeArgv: [...terminal.agentSession.resumeArgv],
              ...(terminal.agentSession.cwd ? { cwd: terminal.agentSession.cwd } : {}),
              ...(terminal.agentSession.source ? { source: terminal.agentSession.source } : {}),
              ...(terminal.agentSession.descriptor_ref
                ? {
                    descriptor_ref: {
                      descriptor_id: terminal.agentSession.descriptor_ref.descriptor_id,
                      generation: terminal.agentSession.descriptor_ref.generation
                    }
                  }
                : {}),
              ...(terminal.agentSession.transcript_path
                ? { transcript_path: terminal.agentSession.transcript_path }
                : {})
            }
          }
        : {})
    },
    scrollbackExtractionAvailable: extractedScrollback !== undefined,
    extractedScrollbackLineCount: extractedScrollback?.length ?? 0
  }
}

/**
 * Whether this terminal belongs in `terminals/{projectId}`.
 *
 * A conversation-scoped terminal is already owned by its SessionWorkspace
 * (`sessions/YYYY/MM/DD/{conversationId}/workspace.json`), which is the single
 * authority for "which conversation does this terminal belong to". Writing it
 * here too would create a second authority: `PersistedTerminal` carries no
 * `conversationId`, so the project file can only describe *that* a terminal
 * existed, never *whose* it was — and the project restore path would then
 * materialise the same terminal a second time under whichever conversation
 * happened to be active.
 *
 * The project file therefore holds scope-less project terminals only. This
 * mirrors the host, which likewise skips SessionWorkspace admission when a
 * spawn carries no conversation id (`tracks_session_workspace_ref`).
 */
export { isProjectScopedTerminal }

export interface SaveTerminalLayoutOptions {
  correlationId?: string
  reason?: 'project-switch' | 'manual-save' | 'auto-save'
  targetProjectId?: string
}

const terminalRestoreProjectsInProgress = new Map<string, string>()

export function setTerminalRestoreInProgress(
  projectId: string,
  isRestoring: boolean,
  ownerId: string
): void {
  if (!projectId || !ownerId) {
    return
  }

  if (isRestoring) {
    terminalRestoreProjectsInProgress.set(projectId, ownerId)
    return
  }

  if (terminalRestoreProjectsInProgress.get(projectId) === ownerId) {
    terminalRestoreProjectsInProgress.delete(projectId)
  }
}

export function isTerminalRestoreInProgress(): boolean {
  return terminalRestoreProjectsInProgress.size > 0
}

/** Whether this project's terminals are still being restored (or adopted). */
export function isProjectTerminalRestoreInProgress(projectId: string): boolean {
  return terminalRestoreProjectsInProgress.has(projectId)
}

/**
 * Sync extracted scrollback to the terminal store
 * Updates each terminal's pendingScrollback field in memory
 * Skips terminals where scrollback extraction returns undefined
 */
export function syncScrollbackToStore(terminals: PersistedTerminal[]): void {
  const store = useTerminalStore.getState()
  for (const t of terminals) {
    // Skip if scrollback is undefined (terminal not in registry)
    if (t.scrollback === undefined) continue
    store.updateTerminalScrollback(t.id, t.scrollback)
  }
}

/**
 * Serialize terminal store state for persistence
 * Includes scrollback extraction from terminal registry
 */
export function serializeTerminalsForProject(
  terminals: Terminal[],
  projectId: string,
  activeTerminalId: string
): PersistedTerminalLayout {
  const projectTerminals = terminals.filter((t) => isProjectScopedTerminal(t, projectId))

  const terminalSnapshots = projectTerminals.map((terminal) =>
    toPersistedTerminalSnapshot(terminal)
  )

  return {
    activeTerminalId: projectTerminals.find((t) => t.id === activeTerminalId)?.id ?? null,
    terminals: terminalSnapshots.map(({ persistedTerminal }) => persistedTerminal),
    updatedAt: new Date().toISOString()
  }
}

/**
 * Whether two terminal lists differ in anything the persisted layout records
 * about the terminals themselves (membership or persisted fields).
 *
 * Deliberately excludes `activeTerminalId` and the per-terminal `isActive`
 * flag: those describe which tab is focused, not what any terminal contains.
 */
export function hasStructuralTerminalChange(next: Terminal[], prev: Terminal[]): boolean {
  if (next === prev) return false
  if (next.length !== prev.length) return true

  const prevIds = new Set(prev.map((t) => t.id))
  const nextIds = new Set(next.map((t) => t.id))
  if (next.some((t) => !prevIds.has(t.id))) return true
  if (prev.some((t) => !nextIds.has(t.id))) return true

  return next.some((t) => {
    const previous = prev.find((p) => p.id === t.id)
    if (!previous) return false
    return (
      t.name !== previous.name ||
      t.shell !== previous.shell ||
      t.cwd !== previous.cwd ||
      t.projectId !== previous.projectId ||
      t.canvasId !== previous.canvasId ||
      t.isAppHidden !== previous.isAppHidden ||
      t.appHiddenSince !== previous.appHiddenSince ||
      t.kind !== previous.kind ||
      t.agentId !== previous.agentId ||
      t.agentName !== previous.agentName ||
      t.agentProgram !== previous.agentProgram ||
      JSON.stringify(t.agentArgs ?? []) !== JSON.stringify(previous.agentArgs ?? []) ||
      !isSameAgentSession(t.agentSession, previous.agentSession)
    )
  })
}

/**
 * How long a focus-only change waits before it serialises.
 *
 * Matched to `persistenceApi.writeDebounced`'s own window: extracting
 * scrollback more often than the write can flush it is pure waste.
 * `selectTerminal` rebuilds the entire `terminals` array on every tab switch,
 * so a burst of switches previously re-extracted every terminal in the project
 * once per switch.
 *
 * Structural changes are NOT coalesced — deferring an add/remove would leave a
 * window where the persisted layout describes a set that never existed.
 */
const FOCUS_ONLY_COALESCE_MS = 500

/**
 * Hook to auto-save terminal layout for the active project
 * Subscribes to terminal store changes and triggers debounced writes
 */
export function useTerminalAutoSave(): void {
  const hasInitialized = useRef(false)
  const activeProjectIdRef = useRef<string>('')
  const activeProjectId = useProjectStore((state) => state.activeProjectId)

  // Keep ref in sync with current activeProjectId
  activeProjectIdRef.current = activeProjectId

  useEffect(() => {
    let coalesceTimer: ReturnType<typeof setTimeout> | null = null
    const pendingProjectIds = new Set<string>()

    /**
     * Serialise and write the given projects from the CURRENT store state.
     *
     * Reads the store at call time rather than closing over the change event,
     * so a coalesced flush persists the latest layout rather than whichever
     * intermediate state happened to schedule it.
     */
    const flushProjects = (projectIds: Set<string>): void => {
      if (projectIds.size === 0) return
      if (isTerminalRestoreInProgress()) return

      // Detached output still queued for the store is part of the latest state.
      useTerminalStore.getState().commitTranscripts()
      const current = useTerminalStore.getState()
      for (const projectId of projectIds) {
        const layout = serializeTerminalsForProject(
          current.terminals,
          projectId,
          current.activeTerminalId
        )
        // NOTE: syncScrollbackToStore is already called in saveTerminalLayout
        // before writing to disk, so we skip it here to avoid double writes.
        persistenceApi
          .writeDebounced(PersistenceKeys.terminals(projectId), layout)
          .catch((err: unknown) => {
            void logFrontendError({
              level: 'error',
              source: 'terminal-autosave.multi-root',
              message: `projectId=${projectId} error=${err instanceof Error ? err.message : String(err)}`
            })
          })
      }
    }

    // Subscribe to terminal store changes
    const unsubscribe = useTerminalStore.subscribe((state, prevState) => {
      // Skip the first state change (from restore)
      if (!hasInitialized.current) {
        hasInitialized.current = true
        return
      }

      // Only save if terminals or activeTerminalId changed
      if (
        state.terminals === prevState.terminals &&
        state.activeTerminalId === prevState.activeTerminalId
      ) {
        return
      }

      const structural = hasStructuralTerminalChange(state.terminals, prevState.terminals)
      const focusChanged = state.activeTerminalId !== prevState.activeTerminalId

      // Activity-only changes (hasActivity/lastActivityTimestamp) and
      // reorderings rebuild the array without touching anything persisted.
      if (!structural && !focusChanged) {
        return
      }

      if (isTerminalRestoreInProgress()) {
        return
      }

      // A multi-root group can show terminals from several projects at once.
      // Persist every affected project independently; projectId remains the
      // terminal ownership/security boundary even when the pane layout is shared.
      const projectIds = new Set<string>()
      if (activeProjectIdRef.current) projectIds.add(activeProjectIdRef.current)
      for (const terminal of [...state.terminals, ...prevState.terminals]) {
        if (terminal.projectId) projectIds.add(terminal.projectId)
      }

      if (structural) {
        // Membership or persisted fields changed — write now, and let this
        // write subsume anything a focus change had queued.
        if (coalesceTimer) {
          clearTimeout(coalesceTimer)
          coalesceTimer = null
        }
        for (const id of pendingProjectIds) projectIds.add(id)
        pendingProjectIds.clear()
        flushProjects(projectIds)
        return
      }

      // Focus-only: `selectTerminal` rebuilds the whole terminals array, so a
      // burst of tab switches would otherwise re-extract every terminal's
      // scrollback once per switch. Coalesce onto the write debounce window —
      // the final persisted layout is identical, only the wasted intermediate
      // extractions are gone.
      for (const id of projectIds) pendingProjectIds.add(id)
      if (!coalesceTimer) {
        coalesceTimer = setTimeout(() => {
          coalesceTimer = null
          const due = new Set(pendingProjectIds)
          pendingProjectIds.clear()
          flushProjects(due)
        }, FOCUS_ONLY_COALESCE_MS)
      }
    })

    return () => {
      unsubscribe()
      if (coalesceTimer) {
        clearTimeout(coalesceTimer)
        coalesceTimer = null
      }
      // Do not flush here: unmount races app close, and the close path already
      // runs its own bounded flush.
      pendingProjectIds.clear()
    }
  }, [])
}

/**
 * Load persisted terminals for a project
 * Returns null if no persisted data exists
 */
export async function loadPersistedTerminals(
  projectId: string
): Promise<PersistedTerminalLayout | null> {
  const result = await persistenceApi.read<PersistedTerminalLayout>(
    PersistenceKeys.terminals(projectId)
  )

  if (result.success) {
    return result.data
  }

  // FILE_NOT_FOUND is expected for new projects
  if (result.code === 'FILE_NOT_FOUND') {
    return null
  }

  console.error('Failed to load terminal layout:', result.error)
  return null
}

/**
 * Manually trigger a save of the current terminal layout
 * Useful for ensuring save before app quit
 */
export async function saveTerminalLayout(
  projectId: string,
  options?: SaveTerminalLayoutOptions
): Promise<void> {
  // Detached output still queued for the store is part of the latest state.
  useTerminalStore.getState().commitTranscripts()
  const state = useTerminalStore.getState()
  const projectTerminals = state.terminals.filter((terminal) =>
    isProjectScopedTerminal(terminal, projectId)
  )
  const terminalSnapshots = projectTerminals.map((terminal) => ({
    terminal,
    snapshot: toPersistedTerminalSnapshot(terminal)
  }))
  const layout: PersistedTerminalLayout = {
    activeTerminalId:
      projectTerminals.find((terminal) => terminal.id === state.activeTerminalId)?.id ?? null,
    terminals: terminalSnapshots.map(({ snapshot }) => snapshot.persistedTerminal),
    updatedAt: new Date().toISOString()
  }

  if (options?.reason === 'project-switch') {
    for (const { terminal, snapshot } of terminalSnapshots) {
      recordTerminalContinuityEvent({
        name: 'transcript-persistence-evaluated',
        correlationId: options.correlationId,
        projectId,
        terminalId: terminal.id,
        ptyId: terminal.ptyId,
        details: {
          reason: options.reason,
          targetProjectId: options.targetProjectId,
          transcriptLength: terminal.transcript?.length ?? 0,
          scrollbackExtractionAvailable: snapshot.scrollbackExtractionAvailable,
          extractedScrollbackLineCount: snapshot.extractedScrollbackLineCount,
          persistedScrollbackLineCount: snapshot.persistedTerminal.scrollback?.length ?? 0
        }
      })
    }
  }

  // Sync layout.terminals scrollback to the in-memory store's pendingScrollback.
  // This preserves scrollback across project switches by updating the store before
  // the xterm instance is disposed, avoiding state loss when switching projects.
  syncScrollbackToStore(layout.terminals)

  const result = await persistenceApi.write(PersistenceKeys.terminals(projectId), layout)

  if (!result.success) {
    console.error('Failed to save terminal layout:', result.error)
  }
}
