import type { TerminalAgentSession } from '@shared/types/cli-session.types'
import type {
  IpcResult,
  TerminalApi,
  TerminalCoreRestartedEvent,
  TerminalDisplayMode,
  TerminalReplayCoverage,
  TerminalResumeGrant,
  TerminalSpawnedEvent
} from '@shared/types/ipc.types'
import type {
  TerminalResourceDescriptor,
  TerminalResourceHydrationStatus
} from '@shared/types/session-workspace.types'
import { resolveTerminalScreenEngine } from '@shared/types/terminal-screen.types'
import {
  readTerminalResourceFailure,
  type TerminalCleanupRecoveryInput
} from '@shared/types/web-terminal-protocol.types'
import { create } from 'zustand'
import { useShallow } from 'zustand/shallow'
import { disposeCachedTerminal } from '@/components/terminal/terminal-cache'
import { i18n } from '@/i18n'
import { formatNumber } from '@/i18n/format'
import type { AgentTerminalState } from '@/lib/agents/agent-terminal-state'
import { logFrontendError } from '@/lib/log-api'
import { terminalApi } from '@/lib/terminal-api'

declare module '@shared/types/ipc.types' {
  interface TerminalAttachResult {
    displayMode?: TerminalDisplayMode
  }
  interface TerminalStatus {
    displayMode?: TerminalDisplayMode
  }
}

import { LIVE_ONLY_LAST_SEQ } from '@/lib/terminal-live-cursor'
import {
  type GitStatus,
  isProjectScopedTerminal,
  type Terminal,
  type TerminalHealthStatus
} from '@/types/project'
import { useProjectStore } from './project-store'
import { useTerminalActivityStore } from './terminal-activity-store'

function gitStatusEquals(a: GitStatus | null | undefined, b: GitStatus | null): boolean {
  const normalizedA = a ?? null
  if (normalizedA === b) return true
  if (!normalizedA || !b) return false
  return (
    normalizedA.modified === b.modified &&
    normalizedA.staged === b.staged &&
    normalizedA.untracked === b.untracked &&
    normalizedA.ahead === b.ahead &&
    normalizedA.behind === b.behind &&
    normalizedA.hasChanges === b.hasChanges
  )
}

const GLOBAL_TERMINAL_LIMIT = 30
export const HIDDEN_BUFFER_TRUNCATION_DELAY = 15 * 60 * 1000 // 15 minutes
export const TRUNCATED_BUFFER_SIZE = 5000
export const MAX_TRANSCRIPT_CHARS = 1_500_000
/**
 * A transcript over the cap is trimmed this far below it. The trim copies the
 * whole retained tail, so trimming straight back to the cap repeated that copy
 * (3 MB once the output holds any non-Latin-1 character) on every chunk.
 */
const TRANSCRIPT_TRIM_HEADROOM = 256 * 1024
/**
 * Detached output arrives as a chunk every few milliseconds per busy terminal.
 * Committing each one rebuilt `terminals` and re-rendered every subscriber
 * hundreds of times a second, which pinned the main thread until WebKit killed
 * the page. Chunks are queued and committed together at most this often, or
 * sooner once the queue holds `TRANSCRIPT_COMMIT_MAX_PENDING_CHARS`.
 */
export const TRANSCRIPT_COMMIT_INTERVAL_MS = 50
const TRANSCRIPT_COMMIT_MAX_PENDING_CHARS = 1024 * 1024
const pendingTranscripts = new Map<string, string[]>()
let pendingTranscriptChars = 0
let transcriptCommitTimer: ReturnType<typeof setTimeout> | undefined
/**
 * A transcript is stored as a chunk ring rather than one string.
 *
 * Concatenating and re-trimming the whole transcript on every 50 ms commit
 * copied ~1.5 MB several times per commit (concat, `slice(-keep)`, then the
 * line-boundary regex). The ring only pushes the incoming chunk and, once the
 * cap is crossed, drops whole head chunks; the joined string is produced
 * lazily for readers (`peekTranscript` / `consumeTranscript` / a materializing
 * snapshot commit).
 */
interface TranscriptRing {
  chunks: string[]
  totalChars: number
  /** The `terminal.transcript` this ring was seeded from. */
  baseTranscript: string | undefined
  /** Chunks arrived or a head-drop happened since the last materialization. */
  dirty: boolean
  /** A head-drop happened since the last materialization. */
  trimmed: boolean
}

const transcriptRings = new Map<string, TranscriptRing>()
const LINE_BREAK_PATTERN = /\r\n|\r|\n/
const terminalResumeInFlight = new Map<string, Promise<IpcResult<TerminalReplayCoverage | null>>>()
const terminalCleanupRetryInFlight = new Map<string, Promise<boolean>>()
/**
 * One host rotation per terminal at a time. Two claim-gated actions racing
 * (the manual resync plus the automatic one after reattach) must not rotate in
 * parallel: the second rotation would invalidate the first claim while its
 * caller is still holding it.
 */
const terminalClaimAcquisitionInFlight = new Map<string, Promise<TerminalClaimAcquisition>>()

/**
 * Outcome of trying to get this window a host claim for an already-known PTY.
 *
 * `unavailable` means there is nothing to authorize (no record, no
 * Conversation, or the terminal already holds a claim). `denied` means the
 * host refused or the call failed; the record is left exactly as it was.
 */
export type TerminalClaimAcquisition =
  | { status: 'acquired'; claim: string }
  | { status: 'unavailable' }
  | { status: 'denied' }

export interface TerminalCleanupRecovery extends TerminalCleanupRecoveryInput {
  retrying: boolean
  retryFailed: boolean
}

// ADR-004.4: descriptive-only agent metadata applied to a Terminal record.
export interface TerminalAgentMetadata {
  agentId: string
  agentName: string
  agentProgram: string
  agentArgs: string[]
}

/**
 * Whether reattaching this terminal will skip the host replay, leaving the
 * renderer holding the only copy of whatever the PTY produced while detached.
 *
 * The single place this question is answered. `resumeTerminalResource` returns
 * `data: null` for exactly these terminals — no host round trip, no replayed
 * chunks — and `use-terminal-detached-output` uses the same answer to decide
 * whether it may feed the cached xterm directly. Two copies of this predicate
 * that disagree means either duplicated output (both wrote) or lost output
 * (neither did), so they read from here.
 */
export function rendererOwnsDetachedContinuity(
  terminal: Pick<Terminal, 'healthStatus' | 'claim'>
): boolean {
  return terminal.healthStatus === 'running' && Boolean(terminal.claim)
}

function trimTranscriptToMaxChars(transcript: string, keepChars = MAX_TRANSCRIPT_CHARS): string {
  if (transcript.length <= keepChars) {
    return transcript
  }

  const tail = transcript.slice(-keepChars)
  const firstBreak = LINE_BREAK_PATTERN.exec(tail)
  return firstBreak ? tail.slice(firstBreak.index + firstBreak[0].length) : tail
}

/**
 * Keep the newest `TRUNCATED_BUFFER_SIZE` lines by slicing the original string
 * at a line boundary, never by splitting and re-joining.
 *
 * A transcript is a raw PTY byte stream, not text: `\r` is the carriage return
 * every in-place redraw depends on. Re-joining with `\n` rewrote every `\r\n`
 * and every lone `\r`, which is destructive twice over. It corrupted the
 * replayed bytes, and — because the result then differed from the input — it
 * marked the record `transcriptTrimmed` even when no line had been dropped at
 * all. Since PTY output is full of `\r`, that fired for essentially any
 * transcript over `TRUNCATED_BUFFER_SIZE` characters. A trimmed mark is what
 * makes the cached-remount replay discard the whole detached interval
 * (`transcript-trimmed-unsafe-splice`), so a false mark cost real output: the
 * user came back to the frame they left, with nothing but a SIGWINCH able to
 * repaint it.
 *
 * Returns the input unchanged — same reference, so callers can compare
 * identity — when it is already within the line budget.
 */
function trimTranscriptToRecentLines(transcript: string): string {
  let breaks = 0
  let index = transcript.length - 1

  while (index >= 0) {
    const char = transcript[index]
    if (char === '\n' || char === '\r') {
      breaks += 1
      if (breaks === TRUNCATED_BUFFER_SIZE) {
        return transcript.slice(index + 1)
      }
      // `\r\n` is one break, not two.
      if (char === '\n' && index > 0 && transcript[index - 1] === '\r') {
        index -= 1
      }
    }
    index -= 1
  }

  return transcript
}

function seedTranscriptRing(transcript: string | undefined): TranscriptRing {
  return {
    chunks: transcript ? [transcript] : [],
    totalChars: transcript?.length ?? 0,
    baseTranscript: transcript,
    dirty: false,
    trimmed: false
  }
}

/**
 * Drop the oldest bytes until the ring holds `keepChars`.
 *
 * Whole chunks are dropped first, which is O(chunks) and never copies the
 * retained tail. Only the head chunk that straddles the boundary is sliced,
 * and even then the slice starts at a line break so the replayed stream does
 * not begin mid-line.
 */
function dropTranscriptRingHead(ring: TranscriptRing, keepChars: number): boolean {
  let dropped = false
  while (ring.totalChars > keepChars && ring.chunks.length > 0) {
    const head = ring.chunks[0]
    const withoutHead = ring.totalChars - head.length
    if (ring.chunks.length > 1 && withoutHead >= keepChars) {
      ring.chunks.shift()
      ring.totalChars = withoutHead
      dropped = true
      continue
    }

    const excess = ring.totalChars - keepChars
    if (excess <= 0) break
    if (excess >= head.length) {
      ring.chunks.shift()
      ring.totalChars -= head.length
      dropped = true
      continue
    }

    const tail = head.slice(excess)
    const firstBreak = LINE_BREAK_PATTERN.exec(tail)
    const nextHead = firstBreak ? tail.slice(firstBreak.index + firstBreak[0].length) : tail
    ring.chunks[0] = nextHead
    ring.totalChars -= head.length - nextHead.length
    dropped = true
    break
  }
  return dropped
}

function appendToTranscriptRing(
  ptyId: string,
  transcript: string | undefined,
  chunks: readonly string[] | undefined
): TranscriptRing {
  let ring = transcriptRings.get(ptyId)
  if (!ring || ring.baseTranscript !== transcript) {
    // The store copy changed underneath us (consume, close, restart, or a test
    // reset). That copy is authoritative; drop the stale ring instead of
    // splicing unrelated bytes into it.
    ring = seedTranscriptRing(transcript)
  }

  for (const chunk of chunks ?? []) {
    if (!chunk) continue
    ring.chunks.push(chunk)
    ring.totalChars += chunk.length
    ring.dirty = true
  }

  if (ring.totalChars > MAX_TRANSCRIPT_CHARS) {
    const dropped = dropTranscriptRingHead(ring, MAX_TRANSCRIPT_CHARS - TRANSCRIPT_TRIM_HEADROOM)
    if (dropped) {
      ring.dirty = true
      ring.trimmed = true
    }
  }

  transcriptRings.set(ptyId, ring)
  return ring
}

/** Join the ring once for a reader and replace it with the materialized copy. */
function materializeTranscriptRing(ptyId: string, ring: TranscriptRing): string {
  const joined = ring.chunks.length === 1 ? (ring.chunks[0] ?? '') : ring.chunks.join('')
  transcriptRings.set(ptyId, {
    chunks: joined ? [joined] : [],
    totalChars: joined.length,
    baseTranscript: joined,
    dirty: false,
    trimmed: false
  })
  return joined
}

/** Drop every queued and materialized byte for a PTY that is going away. */
function forgetTranscriptRing(ptyId: string): void {
  transcriptRings.delete(ptyId)
  if (!pendingTranscripts.delete(ptyId)) return
  pendingTranscriptChars = 0
  for (const chunks of pendingTranscripts.values()) {
    for (const chunk of chunks) pendingTranscriptChars += chunk.length
  }
}

/**
 * Depth of the most-recently-used terminal stack. Only the head is needed for
 * jump-to-previous; the tail exists so the quick switcher can order by
 * recency, and so a jump still lands somewhere sensible when the immediately
 * previous terminal has since been closed.
 */
const RECENT_TERMINAL_LIMIT = 20

function promoteRecentTerminal(recent: readonly string[], id: string): string[] {
  if (!id || recent[0] === id) return [...recent]
  return [id, ...recent.filter((candidate) => candidate !== id)].slice(0, RECENT_TERMINAL_LIMIT)
}

export interface CommitTranscriptsOptions {
  /**
   * Join the ring into `terminal.transcript` so direct readers see it. The
   * 50 ms background commit passes `false`: it only needs the ring, and joining
   * the whole transcript there is exactly the allocation storm this ring exists
   * to remove.
   */
  materialize?: boolean
  /** Restrict the commit to these PTY ids (peek/consume must not flush others). */
  ptyIds?: ReadonlySet<string>
}

export interface TerminalState {
  // State
  terminals: Terminal[]
  activeTerminalId: string
  /** Most-recently-selected terminal ids, most recent first. May contain closed ids. */
  recentTerminalIds: string[]
  // Index for O(1) ptyId lookups
  ptyIdIndex: Map<string, string>
  /** Secret-free cleanup-only records keyed by the retained host terminal id. */
  cleanupRecoveries: Record<string, TerminalCleanupRecovery>
  /** Authoritative display mode ('desktop' | 'phone') per live PTY id, surviving view unmounts. */
  displayModeByPtyId: Record<string, TerminalDisplayMode>

  // Actions
  selectTerminal: (id: string) => void
  /** Head of the MRU stack that is neither the active terminal nor already closed. */
  getPreviousTerminalId: () => string | undefined
  addTerminal: (
    name: string,
    projectId: string,
    shell?: Terminal['shell'],
    cwd?: string,
    pendingScrollback?: string[],
    conversationId?: string
  ) => Terminal
  adoptRemoteProjectTerminal: (
    event: TerminalSpawnedEvent,
    options?: { canvasId?: string }
  ) => string | null
  /**
   * Register the PTY a quick terminal is showing. Mounting uses watch for both
   * new and reused shells. An explicit takeover can obtain a claim separately.
   */
  adoptQuickTerminal: (input: {
    quickTerminalId: string
    ptyId: string
    name: string
    cwd: string
  }) => Terminal
  /** Drop every record a quick terminal owns; the host already ended its PTY. */
  forgetQuickTerminal: (quickTerminalId: string) => void
  closeTerminal: (id: string, projectId: string) => void
  closeTerminalView: (id: string) => Promise<boolean>
  reopenTerminalView: (id: string) => void
  terminateTerminalResource: (id: string) => Promise<boolean>
  recordTerminalCleanupFailure: (result: IpcResult<unknown>) => TerminalCleanupRecoveryInput | null
  retryTerminalCleanup: (terminalId: string) => Promise<boolean>
  renameTerminal: (id: string, name: string) => void
  reorderTerminals: (projectId: string, orderedIds: string[]) => void
  setTerminals: (terminals: Terminal[]) => void
  hydrateTerminalResource: (
    descriptor: TerminalResourceDescriptor,
    grant?: TerminalResumeGrant,
    projectId?: string
  ) => void
  resumeTerminalResource: (id: string) => Promise<IpcResult<TerminalReplayCoverage | null>>
  /**
   * Ask the host for a claim this window can use on an already-attached PTY.
   *
   * Claims are memory-only, so a record reattached by `watch` after a renderer
   * reload has output but no credential and every claim-gated read fails. This
   * uses the existing host-authorized resume path with a live-only cursor: the
   * host validates the Conversation reference, rotates the claim, and replaces
   * the single output forwarder without replaying bytes this window already
   * painted. It never spawns, kills, or remounts the PTY.
   */
  acquireTerminalClaim: (ptyId: string) => Promise<TerminalClaimAcquisition>
  setTerminalPtyId: (id: string, ptyId: string) => boolean
  setTerminalClaim: (ptyId: string, claim: string | undefined) => void
  findTerminalByPtyId: (ptyId: string) => Terminal | undefined
  setTerminalAgentMetadata: (id: string, meta: TerminalAgentMetadata) => void
  /** Record (or clear) the agent session last detected under this terminal. */
  setTerminalAgentSession: (id: string, session: TerminalAgentSession | undefined) => void
  updateTerminalCwd: (id: string, cwd: string) => void
  updateTerminalGitBranch: (id: string, gitBranch: string | null) => void
  updateTerminalGitStatus: (id: string, gitStatus: GitStatus | null) => void
  updateTerminalExitCode: (id: string, exitCode: number | null) => void
  /** Record the child's latest OSC 0/2 title (evidence for `agentState`). */
  setTerminalOscTitle: (id: string, oscTitle: string | null) => void
  /** Record the derived agent state; a no-op when it has not changed. */
  setTerminalAgentState: (id: string, agentState: AgentTerminalState) => void
  updateTerminalScrollback: (id: string, scrollback: string[] | undefined) => void
  /** Queue detached output; it reaches `transcript` at the next commit. */
  appendTranscript: (ptyId: string, data: string) => void
  /**
   * Commit queued detached output now. Background (timer) commits pass
   * `materialize: false` so they update only the chunk ring; readers that
   * actually need the joined string (snapshot, peek, consume) use the default.
   */
  commitTranscripts: (options?: CommitTranscriptsOptions) => void
  peekTranscript: (ptyId: string) => string
  consumeTranscript: (ptyId: string) => string
  appendDetachedOutput: (ptyId: string, data: string) => void
  consumeDetachedOutput: (ptyId: string) => string
  setRendererAttached: (ptyId: string, attached: boolean) => void
  setTerminalHealthStatus: (id: string, status: TerminalHealthStatus) => void
  setTerminalDisplayMode: (ptyId: string, mode: TerminalDisplayMode | undefined) => void
  clearTerminalDisplayMode: (ptyId: string) => void
  ensureDisplayModeListener: () => void
  setTerminalResumeCursor: (id: string, cursor: number) => void
  setTerminalHidden: (id: string, isHidden: boolean) => void
  setTerminalNeedsAttention: (id: string, value: boolean) => void
  setAppHidden: (isHidden: boolean) => void
  /** @deprecated Use updateTerminalActivityBatch instead */
  updateTerminalActivity: (id: string, hasActivity: boolean) => void
  /** @deprecated Use updateTerminalActivityBatch instead */
  updateTerminalLastActivityTimestamp: (id: string, timestamp: number) => void
  restartTerminal: (id: string) => void
  restartTerminalResource: (id: string) => Promise<boolean>
  updateTerminalActivityBatch: (id: string, hasActivity: boolean, timestamp: number) => void
  clearTerminalPtyId: (ptyId: string) => void
  truncateHiddenTerminalBuffers: () => void
  cleanupProjectTerminals: (projectId: string) => void
  getTerminalCount: () => number
  isTerminalLimitReached: () => boolean
}

export const useTerminalStore = create<TerminalState>((set, get) => ({
  terminals: [],
  activeTerminalId: '',
  recentTerminalIds: [],
  ptyIdIndex: new Map(),
  cleanupRecoveries: {},
  displayModeByPtyId: {},

  selectTerminal: (id: string): void => {
    set((state) => {
      // Re-selecting the active terminal keeps the same state object, so a
      // repeated click does not rebuild every terminal record.
      if (
        state.activeTerminalId === id &&
        state.recentTerminalIds[0] === id &&
        state.terminals.every((t) => t.isActive === (t.id === id))
      ) {
        return state
      }
      let terminalsChanged = false
      const terminals = state.terminals.map((t) => {
        const nextActive = t.id === id
        if (t.isActive === nextActive) return t
        terminalsChanged = true
        return { ...t, isActive: nextActive }
      })
      return {
        activeTerminalId: id,
        recentTerminalIds: promoteRecentTerminal(state.recentTerminalIds, id),
        terminals: terminalsChanged ? terminals : state.terminals
      }
    })
  },

  getPreviousTerminalId: (): string | undefined => {
    const { terminals, activeTerminalId, recentTerminalIds } = get()
    // Resolved against the live set instead of pruned on close: a terminal can
    // leave through closeTerminal, cleanupProjectTerminals, setTerminals or a
    // host-driven teardown, and every one of those would need its own prune.
    // Filtering here makes a stale id unrepresentable in the answer.
    const live = new Set(terminals.map((terminal) => terminal.id))
    return recentTerminalIds.find((id) => id !== activeTerminalId && live.has(id))
  },

  addTerminal: (
    name: string,
    projectId: string,
    shell: Terminal['shell'] = 'powershell',
    cwd?: string,
    pendingScrollback?: string[],
    suppliedConversationId?: string
  ): Terminal => {
    // Check global terminal limit
    const { terminals } = get()
    if (terminals.length >= GLOBAL_TERMINAL_LIMIT) {
      throw new Error(
        i18n.t('limits.global', {
          ns: 'terminal',
          count: GLOBAL_TERMINAL_LIMIT,
          formattedCount: formatNumber(GLOBAL_TERMINAL_LIMIT),
          defaultValue: 'Maximum {{formattedCount}} terminals allowed across all projects'
        })
      )
    }

    // Scope-less project terminals carry no Conversation id; only terminals
    // created inside an open Conversation are conversation-scoped.
    const conversationId = suppliedConversationId

    const newTerminal: Terminal = {
      id: Date.now().toString(),
      conversationId,
      name,
      projectId,
      shell,
      cwd,
      output: [],
      pendingScrollback,
      healthStatus: 'running',
      viewState: 'visible',
      isHidden: false
    }
    set((state) => ({
      terminals: [...state.terminals, newTerminal],
      activeTerminalId: newTerminal.id,
      recentTerminalIds: promoteRecentTerminal(state.recentTerminalIds, newTerminal.id)
    }))
    return newTerminal
  },

  adoptRemoteProjectTerminal: (event, options) => {
    const projectId = event.projectId?.trim()
    if (!projectId || !event.terminalId.trim()) return null
    const existing = get().findTerminalByPtyId(event.terminalId)
    if (existing) return existing.id
    if (get().terminals.length >= GLOBAL_TERMINAL_LIMIT) {
      void logFrontendError({
        level: 'warn',
        source: 'terminal-store.adoptRemote',
        message: 'code=GLOBAL_TERMINAL_LIMIT'
      })
      return null
    }
    const folder = event.cwd.split(/[\\/]/).filter(Boolean).at(-1)
    const adopted: Terminal = {
      id: event.terminalId,
      ptyId: event.terminalId,
      conversationId: event.conversationId ?? undefined,
      // Stable canvas card key lent by the saved layout record, when there is one.
      ...(options?.canvasId ? { canvasId: options.canvasId } : {}),
      name:
        folder && folder.length > 0
          ? folder
          : i18n.t('defaultName', {
              ns: 'terminal',
              number: formatNumber(get().terminals.length + 1),
              defaultValue: 'Terminal {{number}}'
            }),
      projectId,
      shell: event.shell || 'shell',
      cwd: event.cwd,
      output: [],
      healthStatus: 'running',
      viewState: 'visible',
      isHidden: false
    }
    set((state) => {
      const nextIndex = new Map(state.ptyIdIndex)
      nextIndex.set(event.terminalId, adopted.id)
      return {
        terminals: [...state.terminals, adopted],
        ptyIdIndex: nextIndex
      }
    })
    void logFrontendError({
      level: 'warn',
      source: 'terminal-store.adoptRemote',
      message: `Adopted host terminal projectId=${projectId}`
    })
    return adopted.id
  },

  adoptQuickTerminal: ({ quickTerminalId, ptyId, name, cwd }) => {
    const existing = get().findTerminalByPtyId(ptyId)
    if (existing) return existing
    const adopted: Terminal = {
      id: ptyId,
      ptyId,
      quickTerminalId,
      name,
      shell: 'shell',
      cwd,
      output: [],
      healthStatus: 'running',
      viewState: 'visible',
      isHidden: false
    }
    set((state) => {
      const nextIndex = new Map(state.ptyIdIndex)
      nextIndex.set(ptyId, adopted.id)
      return { terminals: [...state.terminals, adopted], ptyIdIndex: nextIndex }
    })
    return adopted
  },

  forgetQuickTerminal: (quickTerminalId) => {
    for (const terminal of get().terminals) {
      if (terminal.quickTerminalId === quickTerminalId && terminal.ptyId) {
        forgetTranscriptRing(terminal.ptyId)
      }
    }
    set((state) => {
      const owned = state.terminals.filter(
        (terminal) => terminal.quickTerminalId === quickTerminalId
      )
      if (owned.length === 0) return state
      const nextIndex = new Map(state.ptyIdIndex)
      let nextDisplayModes = state.displayModeByPtyId
      for (const terminal of owned) {
        if (terminal.ptyId) {
          nextIndex.delete(terminal.ptyId)
          if (terminal.ptyId in nextDisplayModes) {
            if (nextDisplayModes === state.displayModeByPtyId) {
              nextDisplayModes = { ...state.displayModeByPtyId }
            }
            delete nextDisplayModes[terminal.ptyId]
          }
        }
      }
      return {
        terminals: state.terminals.filter(
          (terminal) => terminal.quickTerminalId !== quickTerminalId
        ),
        ptyIdIndex: nextIndex,
        displayModeByPtyId: nextDisplayModes
      }
    })
  },

  closeTerminal: (id: string, projectId: string): void => {
    const { terminals, activeTerminalId, ptyIdIndex } = get()
    const closedTerminal = terminals.find((t) => t.id === id)
    if (closedTerminal?.ptyId) forgetTranscriptRing(closedTerminal.ptyId)
    const remaining = terminals.filter((t) => t.id !== id)
    const projectTerminals = remaining.filter((t) => t.projectId === projectId)

    const newIndex = new Map(ptyIdIndex)
    const { displayModeByPtyId } = get()
    let nextDisplayModes = displayModeByPtyId
    if (closedTerminal?.ptyId) {
      disposeCachedTerminal(closedTerminal.ptyId)
      newIndex.delete(closedTerminal.ptyId)
      if (closedTerminal.ptyId in nextDisplayModes) {
        nextDisplayModes = { ...nextDisplayModes }
        delete nextDisplayModes[closedTerminal.ptyId]
      }
    }

    set({
      terminals: remaining,
      ptyIdIndex: newIndex,
      displayModeByPtyId: nextDisplayModes,
      activeTerminalId:
        activeTerminalId === id && projectTerminals.length > 0
          ? projectTerminals[0].id
          : activeTerminalId === id
            ? ''
            : activeTerminalId
    })
  },

  closeTerminalView: async (id: string): Promise<boolean> => {
    const terminal = get().terminals.find((candidate) => candidate.id === id)
    if (!terminal) return false
    if (terminal.ptyId) {
      const result = await terminalApi.closeView(terminal.ptyId)
      if (!result.success) {
        // Close-view is a local UI hide. The PTY is supposed to keep running,
        // so a detach/forwarder failure must not block removing the tab.
        void logFrontendError({
          level: 'warn',
          source: 'terminal-store.close-view',
          message: `code=${result.code ?? 'CLOSE_VIEW_FAILED'} terminalId=${terminal.ptyId}`
        })
      }
    }
    set((state) => ({
      terminals: state.terminals.map((candidate) =>
        candidate.id === id
          ? { ...candidate, viewState: 'hidden', isHidden: true, hiddenSince: Date.now() }
          : candidate
      ),
      activeTerminalId: state.activeTerminalId === id ? '' : state.activeTerminalId
    }))
    return true
  },

  reopenTerminalView: (id: string): void => {
    set((state) => ({
      terminals: state.terminals.map((candidate) =>
        candidate.id === id
          ? {
              ...candidate,
              viewState: 'visible',
              isHidden: false,
              hiddenSince: undefined
            }
          : candidate
      ),
      activeTerminalId: id,
      recentTerminalIds: promoteRecentTerminal(state.recentTerminalIds, id)
    }))
  },

  terminateTerminalResource: async (id: string): Promise<boolean> => {
    const terminal = get().terminals.find((candidate) => candidate.id === id)
    if (!terminal) return false
    const isAlreadyGoneCode = (code: string | undefined): boolean =>
      code === 'TERMINAL_GONE' ||
      code === 'TERMINAL_NOT_FOUND' ||
      code === 'NOT_FOUND' ||
      code === 'PTY_NOT_FOUND'
    const isDeadHealth =
      terminal.healthStatus === 'disconnected' ||
      terminal.healthStatus === 'crashed' ||
      terminal.healthStatus === 'exited'
    if (terminal.ptyId) {
      let result: IpcResult<void>
      try {
        result = await terminalApi.terminate(terminal.ptyId)
      } catch {
        result = { success: false, error: 'Terminal terminate failed', code: 'NETWORK_ERROR' }
      }
      if (!result.success) {
        if (isAlreadyGoneCode(result.code) || isDeadHealth) {
          void logFrontendError({
            level: 'warn',
            source: 'terminal-store.terminate',
            message: `retiring dead terminal after terminate failure code=${result.code ?? 'UNKNOWN'} health=${terminal.healthStatus ?? 'unknown'} terminalRecordId=${id}`
          })
        } else {
          get().recordTerminalCleanupFailure(result)
          return false
        }
      }
      set((state) => {
        if (!(terminal.ptyId! in state.cleanupRecoveries)) return state
        const cleanupRecoveries = { ...state.cleanupRecoveries }
        delete cleanupRecoveries[terminal.ptyId!]
        return { cleanupRecoveries }
      })
    }
    get().closeTerminal(id, terminal.projectId ?? '')
    return true
  },

  recordTerminalCleanupFailure: (
    result: IpcResult<unknown>
  ): TerminalCleanupRecoveryInput | null => {
    const failure = readTerminalResourceFailure(result)
    if (!failure) return null
    set((state) => ({
      cleanupRecoveries: {
        ...state.cleanupRecoveries,
        [failure.terminalId]: {
          ...failure,
          retrying: false,
          retryFailed: false
        }
      }
    }))
    return failure
  },

  retryTerminalCleanup: (terminalId: string): Promise<boolean> => {
    const existing = terminalCleanupRetryInFlight.get(terminalId)
    if (existing) return existing
    if (!get().cleanupRecoveries[terminalId]) return Promise.resolve(false)

    set((state) => ({
      cleanupRecoveries: {
        ...state.cleanupRecoveries,
        [terminalId]: {
          ...state.cleanupRecoveries[terminalId],
          retrying: true,
          retryFailed: false
        }
      }
    }))

    const task = (async (): Promise<boolean> => {
      let result: IpcResult<void>
      try {
        result = await terminalApi.terminate(terminalId)
      } catch {
        result = { success: false, error: 'Terminal cleanup retry failed', code: 'NETWORK_ERROR' }
      }

      if (result.success) {
        set((state) => {
          const cleanupRecoveries = { ...state.cleanupRecoveries }
          delete cleanupRecoveries[terminalId]
          let displayModeByPtyId = state.displayModeByPtyId
          if (terminalId in displayModeByPtyId) {
            displayModeByPtyId = { ...displayModeByPtyId }
            delete displayModeByPtyId[terminalId]
          }
          const ptyIdIndex = new Map(state.ptyIdIndex)
          ptyIdIndex.delete(terminalId)
          const terminals = state.terminals.filter((terminal) => terminal.ptyId !== terminalId)
          const removedIds = new Set(
            state.terminals
              .filter((terminal) => terminal.ptyId === terminalId)
              .map((terminal) => terminal.id)
          )
          return {
            cleanupRecoveries,
            displayModeByPtyId,
            ptyIdIndex,
            terminals,
            activeTerminalId: removedIds.has(state.activeTerminalId) ? '' : state.activeTerminalId
          }
        })
        return true
      }

      const decoded = readTerminalResourceFailure(result)
      set((state) => {
        const retained = state.cleanupRecoveries[terminalId]
        if (!retained) return state
        return {
          cleanupRecoveries: {
            ...state.cleanupRecoveries,
            [terminalId]: {
              ...(decoded?.terminalId === terminalId ? decoded : retained),
              retrying: false,
              retryFailed: true
            }
          }
        }
      })
      return false
    })()

    terminalCleanupRetryInFlight.set(terminalId, task)
    const clearInFlight = (): void => {
      if (terminalCleanupRetryInFlight.get(terminalId) === task) {
        terminalCleanupRetryInFlight.delete(terminalId)
      }
    }
    void task.then(clearInFlight, clearInFlight)
    return task
  },

  renameTerminal: (id: string, name: string): void => {
    set((state) => ({
      terminals: state.terminals.map((t) => (t.id === id ? { ...t, name } : t))
    }))
  },

  reorderTerminals: (projectId: string, orderedIds: string[]): void => {
    set((state) => {
      const projectTerminals = state.terminals.filter((t) => t.projectId === projectId)
      const otherTerminals = state.terminals.filter((t) => t.projectId !== projectId)

      const reordered = orderedIds
        .map((id) => projectTerminals.find((t) => t.id === id))
        .filter((t): t is Terminal => t !== undefined)

      return { terminals: [...otherTerminals, ...reordered] }
    })
  },

  setTerminals: (terminals: Terminal[]): void => {
    const livePtyIds = new Set(
      terminals.map((terminal) => terminal.ptyId).filter((id): id is string => Boolean(id))
    )
    for (const ptyId of transcriptRings.keys()) {
      if (!livePtyIds.has(ptyId)) forgetTranscriptRing(ptyId)
    }
    const newIndex = new Map<string, string>()
    for (const t of terminals) {
      if (t.ptyId) newIndex.set(t.ptyId, t.id)
    }
    set({ terminals, ptyIdIndex: newIndex })
  },

  /**
   * Materialize a passive SessionWorkspace terminal descriptor in renderer
   * memory. This action never spawns, terminates, or otherwise claims PTY
   * ownership; it only reconciles the renderer record and its ptyId index.
   */
  hydrateTerminalResource: (
    descriptor: TerminalResourceDescriptor,
    grant?: TerminalResumeGrant,
    projectId?: string
  ): void => {
    const recordId = descriptor.terminalRecordId ?? descriptor.terminalId
    const fallbackProjectId = projectId ?? useProjectStore.getState().activeProjectId

    set((state) => {
      const byRecord = state.terminals.find((terminal) => terminal.id === recordId)
      const indexedOwner = state.ptyIdIndex.get(descriptor.terminalId)
      const byPty = indexedOwner
        ? state.terminals.find((terminal) => terminal.id === indexedOwner)
        : state.terminals.find((terminal) => terminal.ptyId === descriptor.terminalId)
      const base = byRecord ?? byPty
      const firstIndex = state.terminals.findIndex(
        (terminal) => terminal.id === recordId || terminal.ptyId === descriptor.terminalId
      )
      const healthStatus: TerminalResourceHydrationStatus = grant ? 'running' : 'disconnected'
      const hydrated: Terminal = {
        ...base,
        id: recordId,
        conversationId: descriptor.conversationId,
        ptyId: descriptor.terminalId,
        name:
          base?.name ??
          i18n.t('resume.restoredName', {
            ns: 'terminal',
            defaultValue: 'Restored terminal'
          }),
        projectId: base?.projectId ?? fallbackProjectId,
        shell: grant?.terminal.shell ?? base?.shell ?? 'shell',
        cwd: grant?.terminal.cwd ?? base?.cwd,
        healthStatus,
        resumeCursor: grant?.terminal.latestSeq ?? base?.resumeCursor,
        claim: grant?.claim,
        viewState: base?.viewState ?? 'visible',
        isHidden: base?.isHidden ?? false,
        rendererAttachmentCount: base?.rendererAttachmentCount ?? 0
      }

      const terminals = state.terminals.filter(
        (terminal) => terminal.id !== recordId && terminal.ptyId !== descriptor.terminalId
      )
      terminals.splice(firstIndex >= 0 ? firstIndex : terminals.length, 0, hydrated)

      const nextIndex = new Map<string, string>()
      for (const terminal of terminals) {
        if (terminal.ptyId) nextIndex.set(terminal.ptyId, terminal.id)
      }

      let nextDisplayModes = state.displayModeByPtyId
      if (grant?.terminal.displayMode) {
        if (nextDisplayModes[descriptor.terminalId] !== grant.terminal.displayMode) {
          nextDisplayModes = {
            ...nextDisplayModes,
            [descriptor.terminalId]: grant.terminal.displayMode
          }
        }
      }

      return {
        terminals,
        ptyIdIndex: nextIndex,
        displayModeByPtyId: nextDisplayModes,
        activeTerminalId:
          state.activeTerminalId === byPty?.id || state.activeTerminalId === byRecord?.id
            ? recordId
            : state.activeTerminalId
      }
    })
  },

  /**
   * Ensure a hydrated terminal has a fresh host-authorized resume grant. A
   * running record with an in-memory claim is already reconciled and returns
   * immediately; all other records use the narrow resume path and never spawn.
   */
  resumeTerminalResource: (id: string): Promise<IpcResult<TerminalReplayCoverage | null>> => {
    const existing = terminalResumeInFlight.get(id)
    if (existing) return existing

    const task = (async (): Promise<IpcResult<TerminalReplayCoverage | null>> => {
      const terminal = get().terminals.find((candidate) => candidate.id === id)
      if (!terminal?.ptyId) {
        return { success: false, error: 'Terminal unavailable', code: 'TERMINAL_NOT_FOUND' }
      }
      // Scope-less project terminals already hold the spawn-issued claim.
      // Requiring a Conversation id here closes them on mount and blanks the pane.
      if (rendererOwnsDetachedContinuity(terminal)) {
        // Already reconciled: no host replay was requested, so the renderer is
        // the only source of continuity for the detached interval.
        return { success: true, data: null }
      }
      if (!terminal.conversationId) {
        return { success: false, error: 'Terminal unavailable', code: 'TERMINAL_NOT_FOUND' }
      }

      const descriptor: TerminalResourceDescriptor = {
        kind: 'terminal',
        terminalId: terminal.ptyId,
        terminalRecordId: terminal.id,
        conversationId: terminal.conversationId
      }
      let result: IpcResult<TerminalResumeGrant>
      try {
        result = await terminalApi.resume({
          conversationId: terminal.conversationId,
          terminalId: terminal.ptyId,
          lastSeq: terminal.resumeCursor ?? 0
        })
      } catch {
        result = { success: false, error: 'Terminal resume failed', code: 'NETWORK_ERROR' }
      }

      const current = get().terminals.find((candidate) => candidate.id === id)
      if (
        !current ||
        current.ptyId !== terminal.ptyId ||
        current.conversationId !== terminal.conversationId
      ) {
        return { success: false, error: 'Terminal resume failed', code: 'NETWORK_ERROR' }
      }

      if (result.success && result.data.terminal.id === terminal.ptyId && result.data.claim) {
        get().hydrateTerminalResource(descriptor, result.data, terminal.projectId)
        return {
          success: true,
          data: {
            latestSeq: result.data.terminal.latestSeq,
            gap: result.data.terminal.gap
          }
        }
      }

      // `TERMINAL_GONE` is the one failure that can never be retried: the host
      // still holds the SessionWorkspace reference, its PTY simply does not
      // exist any more — which is what every app exit leaves behind. Surface
      // the code and materialize NO placeholder; retiring the record is the
      // caller's job via `retireTerminalRecord`, which also drops the tab. This
      // store cannot do it: removing the record without the tab leaves an
      // orphan, and reaching the workspace store from here would invert the
      // dependency (workspace-store imports this one, never the reverse).
      // Every other failure still keeps its placeholder: those may be transient.
      if (!result.success && result.code === 'TERMINAL_GONE') return result
      get().hydrateTerminalResource(descriptor, undefined, terminal.projectId)
      if (result.success) {
        return { success: false, error: 'Terminal resume failed', code: 'NETWORK_ERROR' }
      }
      return result
    })()

    terminalResumeInFlight.set(id, task)
    const clearInFlight = (): void => {
      if (terminalResumeInFlight.get(id) === task) terminalResumeInFlight.delete(id)
    }
    void task.then(clearInFlight, clearInFlight)
    return task
  },

  acquireTerminalClaim: (ptyId: string): Promise<TerminalClaimAcquisition> => {
    const existing = terminalClaimAcquisitionInFlight.get(ptyId)
    if (existing) return existing

    const task = (async (): Promise<TerminalClaimAcquisition> => {
      const terminal = get().findTerminalByPtyId(ptyId)
      if (!terminal) return { status: 'unavailable' }
      if (terminal.claim) return { status: 'acquired', claim: terminal.claim }
      // Scope-less project PTYs (a plain project terminal running qin-code,
      // Claude Code, ...) have no Conversation reference. The host serves them
      // through its restart-adoption path instead, which only rotates a claim
      // for an active PTY that no SessionWorkspace tracks, so a Conversation
      // terminal can never be claimed this way.
      if (!terminal.ptyId) return { status: 'unavailable' }

      let result: IpcResult<TerminalResumeGrant>
      try {
        // A quick terminal has no SessionWorkspace reference, but its own id is
        // the PTY's host-side conversation scope. Passing it routes the resume
        // through `resume_for_conversation`; the host then verifies that scope
        // and the quick terminal record's ownership before rotating the claim.
        const conversationScope = terminal.conversationId ?? terminal.quickTerminalId
        result = await terminalApi.resume({
          ...(conversationScope ? { conversationId: conversationScope } : {}),
          terminalId: ptyId,
          // Live-only. This PTY is already painting through the claim-less
          // watch forwarder; replaying from `resumeCursor` would duplicate
          // every chunk watch delivered after that snapshot. The host aborts the
          // old forwarder, then subscribes from its latest seq under the log
          // lock (`subscribe_from`), so later output is streamed exactly once.
          //
          // Rotating the claim ends any other claim-bearing desktop stream for
          // this PTY, which is why only an explicit user takeover calls this.
          lastSeq: LIVE_ONLY_LAST_SEQ
        })
      } catch {
        return { status: 'denied' }
      }

      // The record may have been replaced or rebound while the host answered.
      const current = get().findTerminalByPtyId(ptyId)
      if (
        !current ||
        current.id !== terminal.id ||
        current.conversationId !== terminal.conversationId ||
        current.quickTerminalId !== terminal.quickTerminalId
      ) {
        return { status: 'denied' }
      }
      if (!result.success) {
        // Denial leaves the record untouched: a refused read must not flip a
        // healthy, output-receiving terminal to `disconnected`. Log the stable
        // code only — never the credential, terminal id, or project data.
        void logFrontendError({
          level: 'warn',
          source: 'terminal-store.acquire-claim',
          message: `code=${result.code ?? 'CLAIM_DENIED'}`
        })
        return { status: 'denied' }
      }
      if (result.data.terminal.id !== ptyId || !result.data.claim) {
        return { status: 'denied' }
      }

      const claim = result.data.claim
      get().setTerminalClaim(ptyId, claim)
      get().setTerminalHealthStatus(current.id, 'running')
      get().setTerminalResumeCursor(current.id, result.data.terminal.latestSeq)
      if (result.data.terminal.displayMode) {
        get().setTerminalDisplayMode(ptyId, result.data.terminal.displayMode)
      }
      return { status: 'acquired', claim }
    })()

    terminalClaimAcquisitionInFlight.set(ptyId, task)
    const clearInFlight = (): void => {
      if (terminalClaimAcquisitionInFlight.get(ptyId) === task) {
        terminalClaimAcquisitionInFlight.delete(ptyId)
      }
    }
    void task.then(clearInFlight, clearInFlight)
    return task
  },

  setTerminalPtyId: (id: string, ptyId: string): boolean => {
    let didSet = false
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      if (!target) {
        return state
      }

      if (target.ptyId && target.ptyId !== ptyId) {
        return state
      }

      const existingOwner = state.ptyIdIndex.get(ptyId)
      if (existingOwner && existingOwner !== id) {
        return state
      }

      const newIndex = new Map(state.ptyIdIndex)
      if (target.ptyId && target.ptyId !== ptyId) {
        newIndex.delete(target.ptyId)
      }
      newIndex.set(ptyId, id)
      didSet = true

      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, ptyId } : t)),
        ptyIdIndex: newIndex
      }
    })
    return didSet
  },

  /**
   * CAP-3: set (or clear, with `undefined`) the in-memory lease credential on
   * the terminal whose `ptyId` matches. Linear scan over `terminals` — this
   * does NOT consult the ptyIdIndex; the claim is written before/without any
   * index guarantee, and a scan keeps the behavior honest for records whose
   * ptyId predates the current index state. The claim is never persisted.
   */
  setTerminalClaim: (ptyId: string, claim: string | undefined): void => {
    set((state) => {
      const hasTarget = state.terminals.some((t) => t.ptyId === ptyId)
      if (!hasTarget) {
        return state
      }

      return {
        terminals: state.terminals.map((t) => (t.ptyId === ptyId ? { ...t, claim } : t))
      }
    })
  },

  findTerminalByPtyId: (ptyId: string): Terminal | undefined => {
    const state = get()
    const terminalId = state.ptyIdIndex.get(ptyId)
    if (terminalId) {
      return state.terminals.find((t) => t.id === terminalId)
    }
    // Fallback to linear scan (for terminals set before index existed)
    return state.terminals.find((t) => t.ptyId === ptyId)
  },

  setTerminalAgentMetadata: (id: string, meta: TerminalAgentMetadata): void => {
    set((state) => ({
      terminals: state.terminals.map((t) =>
        t.id === id
          ? {
              ...t,
              kind: 'agent',
              agentId: meta.agentId,
              agentName: meta.agentName,
              agentProgram: meta.agentProgram,
              agentArgs: meta.agentArgs
            }
          : t
      )
    }))
  },

  setTerminalAgentSession: (id: string, session: TerminalAgentSession | undefined): void => {
    set((state) => ({
      terminals: state.terminals.map((t) => {
        if (t.id !== id) return t
        if (session) return { ...t, agentSession: session }
        const { agentSession: _cleared, ...rest } = t
        return rest
      })
    }))
  },

  updateTerminalCwd: (id: string, cwd: string): void => {
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      if (!target || target.cwd === cwd) return state
      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, cwd } : t))
      }
    })
  },

  updateTerminalGitBranch: (id: string, gitBranch: string | null): void => {
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      if (!target || (target.gitBranch ?? null) === gitBranch) return state
      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, gitBranch } : t))
      }
    })
  },

  updateTerminalGitStatus: (id: string, gitStatus: GitStatus | null): void => {
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      if (!target || gitStatusEquals(target.gitStatus, gitStatus)) return state
      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, gitStatus } : t))
      }
    })
  },

  updateTerminalExitCode: (id: string, exitCode: number | null): void => {
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      if (!target || (target.lastExitCode ?? null) === exitCode) return state
      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, lastExitCode: exitCode } : t))
      }
    })
  },

  setTerminalOscTitle: (id: string, oscTitle: string | null): void => {
    set((state) => {
      // Agents repaint their title on every spinner frame. Bailing on an
      // unchanged value keeps that off the store's subscriber fan-out.
      const target = state.terminals.find((t) => t.id === id)
      // `state` (not `{}`): an empty merge still notifies every subscriber.
      if (!target || (target.oscTitle ?? null) === oscTitle) return state
      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, oscTitle } : t))
      }
    })
  },

  setTerminalAgentState: (id: string, agentState: AgentTerminalState): void => {
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      // `state`, not `{}`: the agent-state tick re-derives every agent terminal
      // every 600ms while idle, and zustand notifies on any merge — even an
      // empty one — so `{}` woke every store subscriber forever.
      if (!target || target.agentState === agentState) return state
      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, agentState } : t))
      }
    })
  },

  updateTerminalScrollback: (id: string, scrollback: string[] | undefined): void => {
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      if (!target || target.pendingScrollback === scrollback) {
        return state
      }

      return {
        terminals: state.terminals.map((t) =>
          t.id === id ? { ...t, pendingScrollback: scrollback } : t
        )
      }
    })
  },

  appendTranscript: (ptyId: string, data: string): void => {
    if (!data) return

    const chunks = pendingTranscripts.get(ptyId)
    if (chunks) {
      chunks.push(data)
    } else {
      pendingTranscripts.set(ptyId, [data])
    }
    pendingTranscriptChars += data.length

    if (pendingTranscriptChars >= TRANSCRIPT_COMMIT_MAX_PENDING_CHARS) {
      get().commitTranscripts({ materialize: false })
    } else {
      transcriptCommitTimer ??= setTimeout(
        () => get().commitTranscripts({ materialize: false }),
        TRANSCRIPT_COMMIT_INTERVAL_MS
      )
    }
  },

  commitTranscripts: (options?: CommitTranscriptsOptions): void => {
    const materialize = options?.materialize !== false
    const only = options?.ptyIds

    if (transcriptCommitTimer !== undefined) {
      clearTimeout(transcriptCommitTimer)
      transcriptCommitTimer = undefined
    }

    const batch = new Map<string, string[]>()
    for (const [ptyId, chunks] of pendingTranscripts) {
      if (only && !only.has(ptyId)) continue
      batch.set(ptyId, chunks)
      pendingTranscripts.delete(ptyId)
    }
    if (batch.size > 0) {
      pendingTranscriptChars = 0
      for (const chunks of pendingTranscripts.values()) {
        for (const chunk of chunks) pendingTranscriptChars += chunk.length
      }
    }

    // A per-PTY commit must not strand output queued for other terminals.
    if (pendingTranscripts.size > 0) {
      transcriptCommitTimer ??= setTimeout(
        () => get().commitTranscripts({ materialize: false }),
        TRANSCRIPT_COMMIT_INTERVAL_MS
      )
    }

    if (!materialize) {
      if (batch.size === 0) return
      const state = get()
      for (const [ptyId, chunks] of batch) {
        const target = state.terminals.find((t) => t.ptyId === ptyId)
        if (!target) continue
        appendToTranscriptRing(ptyId, target.transcript, chunks)
      }
      return
    }

    const candidates = new Set<string>(batch.keys())
    if (only) {
      for (const ptyId of only) {
        if (transcriptRings.has(ptyId)) candidates.add(ptyId)
      }
    } else {
      for (const ptyId of transcriptRings.keys()) candidates.add(ptyId)
    }
    if (candidates.size === 0) return

    set((state) => {
      let changed = false
      const terminals = state.terminals.map((t) => {
        const ptyId = t.ptyId
        if (!ptyId || !candidates.has(ptyId)) return t

        const ring = appendToTranscriptRing(ptyId, t.transcript, batch.get(ptyId))
        if (!ring.dirty) return t

        const joined = materializeTranscriptRing(ptyId, ring)
        changed = true
        return {
          ...t,
          transcript: joined,
          // A trim drops the OLDEST bytes, which may include a DEC mode
          // transition the PTY has since left. The cached-remount replay
          // writes the transcript raw onto a live instance — deliberately,
          // since its modes are already current — so it has neither the
          // `transcriptLooksPartial` heuristic nor `buildRehydrateSequences`
          // to fall back on. That leaves trim-induced mode loss the one
          // silently wrong replay, so mark it here and let the replay
          // telemetry carry it.
          transcriptTrimmed: t.transcriptTrimmed || ring.trimmed
        }
      })
      return changed ? { terminals } : state
    })

    if (!only) {
      const live = new Set(
        get()
          .terminals.map((t) => t.ptyId)
          .filter((id): id is string => Boolean(id))
      )
      for (const ptyId of transcriptRings.keys()) {
        if (!live.has(ptyId)) transcriptRings.delete(ptyId)
      }
    }
  },

  peekTranscript: (ptyId: string): string => {
    const ring = transcriptRings.get(ptyId)
    if (pendingTranscripts.has(ptyId) || ring?.dirty) {
      get().commitTranscripts({ materialize: true, ptyIds: new Set([ptyId]) })
    }
    const target = get().terminals.find((t) => t.ptyId === ptyId)
    return target?.transcript ?? ''
  },

  consumeTranscript: (ptyId: string): string => {
    const ring = transcriptRings.get(ptyId)
    if (pendingTranscripts.has(ptyId) || ring?.dirty) {
      get().commitTranscripts({ materialize: true, ptyIds: new Set([ptyId]) })
    }
    let consumed = ''

    set((state) => {
      const target = state.terminals.find((t) => t.ptyId === ptyId && t.transcript)
      if (!target) {
        return state
      }

      consumed = target.transcript ?? ''

      return {
        terminals: state.terminals.map((t) => {
          if (t.ptyId !== ptyId || !t.transcript) {
            return t
          }

          return {
            ...t,
            transcript: undefined,
            transcriptTrimmed: undefined
          }
        })
      }
    })

    transcriptRings.delete(ptyId)
    pendingTranscripts.delete(ptyId)
    return consumed
  },

  appendDetachedOutput: (ptyId: string, data: string): void => {
    if (!data) return

    set((state) => {
      const hasTarget = state.terminals.some((t) => t.ptyId === ptyId)
      if (!hasTarget) {
        return state
      }

      return {
        terminals: state.terminals.map((t) => {
          if (t.ptyId !== ptyId) {
            return t
          }

          return {
            ...t,
            detachedOutput: trimTranscriptToMaxChars((t.detachedOutput || '') + data)
          }
        })
      }
    })
  },

  consumeDetachedOutput: (ptyId: string): string => {
    let consumed = ''

    set((state) => {
      const target = state.terminals.find((t) => t.ptyId === ptyId && t.detachedOutput)
      if (!target) {
        return state
      }

      consumed = target.detachedOutput || ''

      return {
        terminals: state.terminals.map((t) => {
          if (t.ptyId !== ptyId || !t.detachedOutput) {
            return t
          }

          return {
            ...t,
            detachedOutput: ''
          }
        })
      }
    })

    return consumed
  },

  setRendererAttached: (ptyId: string, attached: boolean): void => {
    // Output queued while detached belongs to the detached interval, which the
    // replay after an attach reads; once attached it no longer reaches here.
    get().commitTranscripts()
    // F3/R-11: observability only. A miss here means the detached collector
    // (use-terminal-detached-output.ts) keeps writing this pty's bytes into the
    // transcript for its whole lifetime, so the failure cost is unbounded
    // transcript growth. Escalating this warn to a thrown error or a returned
    // failure is a deliberate follow-up decision, to be taken after the
    // real-world frequency of this warning has been observed - do not upgrade it
    // in the same change that first makes it visible.
    // The check is hoisted out of the `set` updater on purpose: a zustand
    // updater must stay pure, or the warning double-fires under StrictMode.
    if (!get().terminals.some((t) => t.ptyId === ptyId)) {
      void logFrontendError({
        level: 'warn',
        source: 'terminal-store.setRendererAttached',
        message: `code=TERMINAL_NOT_FOUND ptyId=${ptyId} attached=${attached}`
      })
      return
    }

    set((state) => {
      const target = state.terminals.find((t) => t.ptyId === ptyId)
      if (!target) {
        return state
      }

      const currentCount = target.rendererAttachmentCount ?? 0
      const nextCount = attached ? currentCount + 1 : Math.max(0, currentCount - 1)

      if (nextCount === currentCount) {
        return state
      }

      return {
        terminals: state.terminals.map((t) => {
          if (t.ptyId !== ptyId) {
            return t
          }

          return {
            ...t,
            rendererAttachmentCount: nextCount
          }
        })
      }
    })
  },

  setTerminalHealthStatus: (id: string, status: TerminalHealthStatus): void => {
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      let displayModeByPtyId = state.displayModeByPtyId
      if (
        (status === 'exited' || status === 'crashed') &&
        target?.ptyId &&
        target.ptyId in displayModeByPtyId
      ) {
        displayModeByPtyId = { ...displayModeByPtyId }
        delete displayModeByPtyId[target.ptyId]
      }
      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, healthStatus: status } : t)),
        displayModeByPtyId
      }
    })
  },

  setTerminalDisplayMode: (ptyId: string, mode: TerminalDisplayMode | undefined): void => {
    if (!ptyId) return
    set((state) => {
      if (mode === undefined) {
        if (!(ptyId in state.displayModeByPtyId)) return state
        const next = { ...state.displayModeByPtyId }
        delete next[ptyId]
        return { displayModeByPtyId: next }
      }
      if (state.displayModeByPtyId[ptyId] === mode) return state
      return {
        displayModeByPtyId: {
          ...state.displayModeByPtyId,
          [ptyId]: mode
        }
      }
    })
  },

  clearTerminalDisplayMode: (ptyId: string): void => {
    get().setTerminalDisplayMode(ptyId, undefined)
  },

  ensureDisplayModeListener: (): void => {
    ensureDisplayModeListener()
  },

  /**
   * Record the host-authoritative replay cursor returned by an attach.
   *
   * `hydrateTerminalResource` already closes this loop for the `resume` path;
   * the `watch` path had no equivalent, so its cursor stayed pinned at whatever
   * the last resume grant set and every later watch replayed the same backlog.
   *
   * Monotonic on purpose: a resume and a watch can settle in either order, and
   * taking the smaller value would rewind the cursor and widen the next replay.
   */
  setTerminalResumeCursor: (id: string, cursor: number): void => {
    if (!Number.isFinite(cursor) || cursor < 0) return
    set((state) => ({
      terminals: state.terminals.map((t) =>
        t.id === id ? { ...t, resumeCursor: Math.max(t.resumeCursor ?? 0, cursor) } : t
      )
    }))
  },

  setTerminalHidden: (id: string, isHidden: boolean): void => {
    set((state) => ({
      terminals: state.terminals.map((t) => {
        if (t.id !== id) {
          return t
        }

        if (t.isHidden === isHidden) {
          return t
        }

        return {
          ...t,
          viewState: isHidden ? 'hidden' : 'visible',
          isHidden,
          hiddenSince: isHidden ? Date.now() : undefined
        }
      })
    }))
  },

  setTerminalNeedsAttention: (id: string, value: boolean): void => {
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      // No-op when the flag is already at the requested value to avoid needless re-renders.
      if (!target || (target.needsAttention ?? false) === value) {
        return state
      }
      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, needsAttention: value } : t))
      }
    })
  },

  setAppHidden: (isHidden: boolean): void => {
    set((state) => {
      // Avoid allocating a new array if every terminal already has the correct state
      if (state.terminals.every((t) => t.isAppHidden === isHidden)) {
        return state
      }

      return {
        terminals: state.terminals.map((t) => {
          if (t.isAppHidden === isHidden) {
            return t
          }

          return {
            ...t,
            isAppHidden: isHidden,
            appHiddenSince: isHidden ? Date.now() : undefined
          }
        })
      }
    })
  },

  /** @deprecated Use updateTerminalActivityBatch instead */
  updateTerminalActivity: (id: string, hasActivity: boolean): void => {
    useTerminalActivityStore.getState().setTerminalActive(id, hasActivity)
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      if (!target || target.hasActivity === hasActivity) return state
      return {
        terminals: state.terminals.map((t) => (t.id === id ? { ...t, hasActivity } : t))
      }
    })
  },

  /** @deprecated Use updateTerminalActivityBatch instead */
  updateTerminalLastActivityTimestamp: (id: string, timestamp: number): void => {
    set((state) => ({
      terminals: state.terminals.map((t) =>
        t.id === id ? { ...t, lastActivityTimestamp: timestamp } : t
      )
    }))
  },

  restartTerminal: (id: string): void => {
    // Compatibility action for legacy callers that only reset renderer state.
    // User-facing restart paths use restartTerminalResource below so the live
    // PTY is explicitly terminated and re-spawned in the same Conversation.
    // Commit first, or output queued before the reset lands after it.
    get().commitTranscripts()
    const restartPtyId = get().terminals.find((terminal) => terminal.id === id)?.ptyId
    if (restartPtyId) forgetTranscriptRing(restartPtyId)
    set((state) => ({
      terminals: state.terminals.map((terminal) =>
        terminal.id === id
          ? {
              ...terminal,
              healthStatus: 'running',
              transcript: undefined,
              transcriptTrimmed: undefined,
              pendingScrollback: undefined,
              pendingModes: undefined
            }
          : terminal
      ),
      activeTerminalId: id,
      recentTerminalIds: promoteRecentTerminal(state.recentTerminalIds, id)
    }))
  },

  restartTerminalResource: async (id: string): Promise<boolean> => {
    const terminal = get().terminals.find((candidate) => candidate.id === id)
    if (!terminal) return false
    const isAlreadyGoneCode = (code: string | undefined): boolean =>
      code === 'TERMINAL_GONE' ||
      code === 'TERMINAL_NOT_FOUND' ||
      code === 'NOT_FOUND' ||
      code === 'PTY_NOT_FOUND'
    const isDeadHealth =
      terminal.healthStatus === 'disconnected' ||
      terminal.healthStatus === 'crashed' ||
      terminal.healthStatus === 'exited'
    if (!terminal.ptyId && !isDeadHealth) return false

    if (terminal.ptyId) {
      const terminated = await terminalApi.terminate(terminal.ptyId)
      if (!terminated.success) {
        if (isAlreadyGoneCode(terminated.code) || isDeadHealth) {
          void logFrontendError({
            level: 'warn',
            source: 'terminal-store.restart',
            message: `continuing restart after dead terminal terminate failure code=${terminated.code ?? 'UNKNOWN'} health=${terminal.healthStatus ?? 'unknown'} terminalRecordId=${id}`
          })
          set((state) => {
            if (!(terminal.ptyId! in state.cleanupRecoveries)) return state
            const cleanupRecoveries = { ...state.cleanupRecoveries }
            delete cleanupRecoveries[terminal.ptyId!]
            return { cleanupRecoveries }
          })
        } else {
          get().recordTerminalCleanupFailure(terminated)
          return false
        }
      }

      const previousPtyId = terminal.ptyId
      forgetTranscriptRing(previousPtyId)
      set((state) => {
        const nextIndex = new Map(state.ptyIdIndex)
        nextIndex.delete(previousPtyId)
        return {
          terminals: state.terminals.map((candidate) =>
            candidate.id === id
              ? {
                  ...candidate,
                  ptyId: undefined,
                  claim: undefined,
                  resumeCursor: undefined,
                  healthStatus: 'crashed'
                }
              : candidate
          ),
          ptyIdIndex: nextIndex
        }
      })
    }

    const spawned = await terminalApi.spawn({
      ...(terminal.conversationId ? { conversationId: terminal.conversationId } : {}),
      projectId: terminal.projectId,
      terminalScreenEngine: resolveTerminalScreenEngine(
        useProjectStore.getState().projects.find((p) => p.id === terminal.projectId)
      ),
      shell: terminal.agentProgram ? undefined : terminal.shell,
      cwd: terminal.cwd,
      kind: terminal.kind ?? 'shell',
      program: terminal.agentProgram,
      args: terminal.agentArgs
    })
    if (!spawned.success) return false

    set((state) => {
      if (!state.terminals.some((candidate) => candidate.id === id)) return state
      const nextIndex = new Map(state.ptyIdIndex)
      nextIndex.set(spawned.data.id, id)
      return {
        terminals: state.terminals.map((candidate) =>
          candidate.id === id
            ? {
                ...candidate,
                ptyId: spawned.data.id,
                claim: spawned.data.claim,
                resumeCursor: 0,
                healthStatus: 'running',
                viewState: 'visible',
                isHidden: false,
                hiddenSince: undefined,
                transcript: undefined,
                transcriptTrimmed: undefined,
                pendingScrollback: undefined,
                pendingModes: undefined
              }
            : candidate
        ),
        ptyIdIndex: nextIndex,
        activeTerminalId: id,
        recentTerminalIds: promoteRecentTerminal(state.recentTerminalIds, id)
      }
    })
    return true
  },

  updateTerminalActivityBatch: (id: string, hasActivity: boolean, timestamp: number): void => {
    useTerminalActivityStore.getState().setTerminalActive(id, hasActivity)
    set((state) => {
      const target = state.terminals.find((t) => t.id === id)
      // Edge-triggered: only clone `terminals` on actual `hasActivity` transitions
      // instead of on every 1s heartbeat while a terminal is continuously outputting.
      if (!target || target.hasActivity === hasActivity) {
        return state
      }
      return {
        terminals: state.terminals.map((t) =>
          t.id === id ? { ...t, hasActivity, lastActivityTimestamp: timestamp } : t
        )
      }
    })
  },

  clearTerminalPtyId: (ptyId: string): void => {
    forgetTranscriptRing(ptyId)
    set((state) => {
      const newIndex = new Map(state.ptyIdIndex)
      newIndex.delete(ptyId)
      let displayModeByPtyId = state.displayModeByPtyId
      if (ptyId in displayModeByPtyId) {
        displayModeByPtyId = { ...displayModeByPtyId }
        delete displayModeByPtyId[ptyId]
      }
      return {
        terminals: state.terminals.map((t) =>
          // CAP-3: the claim is bound to the PTY — dropping the ptyId drops
          // the lease with it.
          t.ptyId === ptyId
            ? { ...t, ptyId: undefined, claim: undefined, resumeCursor: undefined }
            : t
        ),
        ptyIdIndex: newIndex,
        displayModeByPtyId
      }
    })
  },

  truncateHiddenTerminalBuffers: (): void => {
    get().commitTranscripts()
    const now = Date.now()
    set((state) => {
      // Runs on a timer while the app is hidden. A pass that trims nothing must
      // not notify: the mapped array alone would be a new state object, and a
      // no-op notification still fans out to every subscriber.
      let changed = false
      const terminals = state.terminals.map((t) => {
        const hiddenSince = t.appHiddenSince ?? t.hiddenSince
        const isEligibleForTruncation =
          (t.isAppHidden || t.isHidden) &&
          hiddenSince !== undefined &&
          now - hiddenSince > HIDDEN_BUFFER_TRUNCATION_DELAY

        if (!isEligibleForTruncation) {
          return t
        }

        const nextScrollback =
          t.pendingScrollback && t.pendingScrollback.length > TRUNCATED_BUFFER_SIZE
            ? t.pendingScrollback.slice(-TRUNCATED_BUFFER_SIZE)
            : t.pendingScrollback

        const nextTranscript = t.transcript
          ? (() => {
              const trimmedMax = trimTranscriptToMaxChars(t.transcript!)
              return trimmedMax === t.transcript && t.transcript!.length <= TRUNCATED_BUFFER_SIZE
                ? t.transcript
                : trimTranscriptToRecentLines(trimmedMax)
            })()
          : t.transcript

        const nextDetachedOutput = t.detachedOutput
          ? (() => {
              const trimmedMax = trimTranscriptToMaxChars(t.detachedOutput!)
              return trimmedMax === t.detachedOutput &&
                t.detachedOutput!.length <= TRUNCATED_BUFFER_SIZE
                ? t.detachedOutput
                : trimTranscriptToRecentLines(trimmedMax)
            })()
          : t.detachedOutput

        if (
          nextScrollback === t.pendingScrollback &&
          nextTranscript === t.transcript &&
          nextDetachedOutput === t.detachedOutput
        ) {
          return t
        }

        changed = true
        return {
          ...t,
          pendingScrollback: nextScrollback,
          transcript: nextTranscript,
          // Hidden-buffer truncation drops the oldest bytes for the same
          // reason `appendTranscript`'s cap does, and costs the replay the
          // same mode transitions.
          transcriptTrimmed: t.transcriptTrimmed || nextTranscript !== t.transcript,
          detachedOutput: nextDetachedOutput
        }
      })
      return changed ? { terminals } : state
    })
  },

  cleanupProjectTerminals: (projectId: string): void => {
    // Project removal/navigation is not PTY termination. Preserve Conversation
    // terminal records and claims; only hide their renderer views.
    set((state) => ({
      terminals: state.terminals.map((terminal) =>
        terminal.projectId === projectId
          ? {
              ...terminal,
              viewState: 'hidden',
              isHidden: true,
              hiddenSince: terminal.hiddenSince ?? Date.now()
            }
          : terminal
      ),
      activeTerminalId: state.terminals.some(
        (terminal) => terminal.id === state.activeTerminalId && terminal.projectId === projectId
      )
        ? ''
        : state.activeTerminalId
    }))
  },

  getTerminalCount: (): number => {
    return get().terminals.length
  },

  isTerminalLimitReached: (): boolean => {
    return get().terminals.length >= GLOBAL_TERMINAL_LIMIT
  }
}))

const DISPLAY_MODE_SYNC_SYMBOL = Symbol.for('se.terminalDisplayModeSync')
;(globalThis as Record<symbol, unknown>)[DISPLAY_MODE_SYNC_SYMBOL] = (
  ptyId: string,
  mode: TerminalDisplayMode
): void => {
  useTerminalStore.getState().setTerminalDisplayMode(ptyId, mode)
}

let terminalListenersInitialized = false
let displayModeUnsubscribe: (() => void) | null = null
let displayModeSubscriberFn: TerminalApi['onDisplayModeChanged'] | null = null
let displayModeExitUnsubscribe: (() => void) | null = null
let displayModeExitSubscriberFn: TerminalApi['onExit'] | null = null

/**
 * Install a process-wide singleton listener for `display_mode_changed` and
 * PTY exit cleanup so display mode state survives across project/tab/route
 * switches when individual `ConnectedTerminal` instances unmount.
 */
export function ensureDisplayModeListener(): void {
  const subscribeDisplayMode = terminalApi.onDisplayModeChanged
  if (
    subscribeDisplayMode &&
    (!displayModeUnsubscribe || displayModeSubscriberFn !== subscribeDisplayMode)
  ) {
    displayModeUnsubscribe?.()
    displayModeSubscriberFn = subscribeDisplayMode
    displayModeUnsubscribe = subscribeDisplayMode((event) => {
      if (!event?.terminalId) return
      useTerminalStore.getState().setTerminalDisplayMode(event.terminalId, event.mode)
    })
  }
  const subscribeExit = terminalApi.onExit
  if (
    subscribeExit &&
    (!displayModeExitUnsubscribe || displayModeExitSubscriberFn !== subscribeExit)
  ) {
    displayModeExitUnsubscribe?.()
    displayModeExitSubscriberFn = subscribeExit
    displayModeExitUnsubscribe = subscribeExit((ptyId) => {
      if (!ptyId) return
      useTerminalStore.getState().clearTerminalDisplayMode(ptyId)
    })
  }
}

export function resetDisplayModeListenerForTest(): void {
  displayModeUnsubscribe?.()
  displayModeUnsubscribe = null
  displayModeSubscriberFn = null
  displayModeExitUnsubscribe?.()
  displayModeExitUnsubscribe = null
  displayModeExitSubscriberFn = null
}

function applyTerminalCoreRestarted(payload: TerminalCoreRestartedEvent): void {
  const live = new Set(payload.liveTerminalIds)
  const store = useTerminalStore.getState()
  for (const ptyId of Object.keys(store.displayModeByPtyId)) {
    if (!live.has(ptyId)) {
      store.clearTerminalDisplayMode(ptyId)
    }
  }
  for (const terminal of store.terminals) {
    const ptyId = terminal.ptyId
    if (!ptyId || live.has(ptyId)) continue
    store.setTerminalHealthStatus(terminal.id, 'exited')
  }
}

/**
 * Subscribe the store to desktop Terminal Core restart and display-mode events.
 * Idempotent: a second call is a no-op until the returned teardown runs.
 */
export function initTerminalEventListeners(): () => void {
  ensureDisplayModeListener()
  if (terminalListenersInitialized) {
    return () => {
      /* already initialized elsewhere; the owning caller tears down */
    }
  }
  terminalListenersInitialized = true
  const unsubscribe = terminalApi.onCoreRestarted?.(applyTerminalCoreRestarted)
  return () => {
    unsubscribe?.()
    terminalListenersInitialized = false
  }
}

// Helper to cleanup project terminals from outside the store
export function cleanupProjectTerminals(projectId: string): void {
  useTerminalStore.getState().cleanupProjectTerminals(projectId)
}

// Selectors for performance (selective subscriptions)
// These selectors use the project store's activeProjectId for filtering

/**
 * The active project's own terminals.
 *
 * Excludes Conversation terminals even though they carry this project's id —
 * they belong to their Conversation's workspace. This list drives the project
 * tab sync, so including them dropped one Conversation's terminal into
 * whichever workspace happened to be on screen.
 */
export function useTerminals(): Terminal[] {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  return useTerminalStore(
    useShallow((state) =>
      state.terminals.filter((t) => isProjectScopedTerminal(t, activeProjectId))
    )
  )
}

export function useConversationTerminals(conversationId: string | null): Terminal[] {
  return useTerminalStore(
    useShallow((state) =>
      conversationId
        ? state.terminals.filter((terminal) => terminal.conversationId === conversationId)
        : []
    )
  )
}

export function useAllTerminals(): Terminal[] {
  return useTerminalStore(useShallow((state) => state.terminals))
}

export function useActiveTerminal(): Terminal | undefined {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  return useTerminalStore((state) => {
    const projectTerminals = state.terminals.filter((t) => t.projectId === activeProjectId)
    // Find by activeTerminalId, or fall back to first terminal in project
    const activeById = projectTerminals.find((t) => t.id === state.activeTerminalId)
    return activeById || projectTerminals[0]
  })
}

export function useActiveTerminalId(): string {
  return useTerminalStore((state) => state.activeTerminalId)
}

export function useTerminalActions(): Pick<
  TerminalState,
  | 'selectTerminal'
  | 'addTerminal'
  | 'closeTerminal'
  | 'closeTerminalView'
  | 'reopenTerminalView'
  | 'terminateTerminalResource'
  | 'recordTerminalCleanupFailure'
  | 'retryTerminalCleanup'
  | 'restartTerminalResource'
  | 'renameTerminal'
  | 'reorderTerminals'
  | 'updateTerminalCwd'
  | 'updateTerminalScrollback'
  | 'appendTranscript'
  | 'peekTranscript'
  | 'consumeTranscript'
  | 'appendDetachedOutput'
  | 'consumeDetachedOutput'
  | 'setRendererAttached'
  | 'setTerminalPtyId'
  | 'clearTerminalPtyId'
> {
  return useTerminalStore(
    useShallow((state) => ({
      selectTerminal: state.selectTerminal,
      addTerminal: state.addTerminal,
      closeTerminal: state.closeTerminal,
      closeTerminalView: state.closeTerminalView,
      reopenTerminalView: state.reopenTerminalView,
      terminateTerminalResource: state.terminateTerminalResource,
      recordTerminalCleanupFailure: state.recordTerminalCleanupFailure,
      retryTerminalCleanup: state.retryTerminalCleanup,
      restartTerminalResource: state.restartTerminalResource,
      renameTerminal: state.renameTerminal,
      reorderTerminals: state.reorderTerminals,
      updateTerminalCwd: state.updateTerminalCwd,
      updateTerminalScrollback: state.updateTerminalScrollback,
      appendTranscript: state.appendTranscript,
      peekTranscript: state.peekTranscript,
      consumeTranscript: state.consumeTranscript,
      appendDetachedOutput: state.appendDetachedOutput,
      consumeDetachedOutput: state.consumeDetachedOutput,
      setRendererAttached: state.setRendererAttached,
      setTerminalPtyId: state.setTerminalPtyId,
      clearTerminalPtyId: state.clearTerminalPtyId
    }))
  )
}

/**
 * Optimized selector that returns a Set of project IDs with active terminal activity.
 * Uses useShallow to prevent re-renders unless the set of active projects actually changes.
 */
export function useProjectsWithActivity(): string[] {
  return useTerminalStore(
    useShallow((state) => {
      const activeProjectIds = new Set<string>()
      for (const t of state.terminals) {
        if (!t.projectId) continue
        // An agent that reports its state (hook or screen evidence) decides for
        // itself; output activity is only the fallback for terminals we cannot
        // read, such as a plain shell or an agent with no evidence yet.
        const knownAgentState = t.agentState !== undefined && t.agentState !== 'unknown'
        const working = knownAgentState
          ? t.agentState === 'working'
          : t.hasActivity || (t.healthStatus === 'running' && !t.ptyId)
        if (working) activeProjectIds.add(t.projectId)
      }
      return Array.from(activeProjectIds).sort()
    })
  )
}

/**
 * Returns project IDs with an agent waiting on the user. Screen evidence can
 * report a blocking prompt without an attention item, so the sidebar reads it
 * here alongside hook-sourced attention.
 */
export function useProjectsWithBlockedAgents(): Set<string> {
  return useTerminalStore(
    useShallow((state) => {
      const blocked = new Set<string>()
      for (const t of state.terminals) {
        if (t.projectId && t.agentState === 'blocked') blocked.add(t.projectId)
      }
      return blocked
    })
  )
}

/**
 * Returns a Set of project IDs that have at least one crashed or disconnected terminal.
 */
export function useProjectsWithErrors(): Set<string> {
  return useTerminalStore(
    useShallow((state) => {
      const errorProjectIds = new Set<string>()
      for (const t of state.terminals) {
        if (t.projectId && (t.healthStatus === 'crashed' || t.healthStatus === 'disconnected')) {
          errorProjectIds.add(t.projectId)
        }
      }
      return errorProjectIds
    })
  )
}
