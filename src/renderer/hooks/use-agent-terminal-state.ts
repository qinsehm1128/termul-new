import { usableHostScreenText } from '@shared/types/terminal-screen.types'
import { logFrontendError } from '@/lib/log-api'
import { readTerminalScreen } from '@/lib/terminal-api'
import { useScreenObservationStore } from '@/stores/screen-observation-store'
/**
 * Keeps every agent terminal's `agentState` current.
 *
 * Two inputs feed it. The OSC title arrives as a host event and covers terminals
 * that have never been rendered. The screen tail has to be polled, because
 * xterm has no "buffer changed" event — but polling is gated on output, so an
 * idle workspace does no work at all.
 *
 * This runs across every terminal, so treat it as a multiplicative path: cost is
 * per tick × agent terminals. Shell terminals and agents with no rules are
 * filtered out before any buffer is touched.
 */

import { useEffect } from 'react'
import { activeHookState, resolveHookFallback } from '@/lib/agents/agent-hook-state'
import { readTerminalScreenTail } from '@/lib/agents/agent-screen-source'
import {
  type AgentStateEvidence,
  type AgentStateResult,
  deriveAgentTerminalState,
  isStateAwareAgent,
  settlePendingIdle
} from '@/lib/agents/agent-terminal-state'
import { terminalApi } from '@/lib/api'
import { useTerminalStore } from '@/stores/terminal-store'
import type { Terminal } from '@/types/project'

/** How often the screen tail is sampled while a terminal is producing output. */
const SCAN_INTERVAL_MS = 600

/**
 * Extra passes after output stops.
 *
 * xterm schedules `write()` on timers/microtasks, so the buffer can still be
 * behind the activity timestamp that triggered a scan. Without a trailing pass
 * the final frame of a turn — the one that says the agent went idle or is now
 * asking a question — can be missed until the next output, which may never come.
 */
const SETTLE_PASSES = 2

export interface ScanMemory {
  /** `lastActivityTimestamp` observed at the last scan. */
  activityAt: number | undefined
  /** Trailing passes still owed after the most recent fresh output. */
  settleRemaining: number
}

/**
 * Whether this terminal needs its screen read on this tick.
 *
 * Returns the decision plus the memory to carry forward, so the caller never
 * has to reason about when to decrement the settle counter.
 */
export function planTerminalScan(
  terminal: Pick<Terminal, 'lastActivityTimestamp'>,
  memory: ScanMemory | undefined
): { scan: boolean; next: ScanMemory } {
  const activityAt = terminal.lastActivityTimestamp

  if (memory === undefined) {
    // First sight of this terminal: read it once so a long-idle agent still
    // reports a state instead of sitting at unknown forever.
    return { scan: true, next: { activityAt, settleRemaining: SETTLE_PASSES } }
  }

  if (activityAt !== memory.activityAt) {
    return { scan: true, next: { activityAt, settleRemaining: SETTLE_PASSES } }
  }

  if (memory.settleRemaining > 0) {
    return { scan: true, next: { activityAt, settleRemaining: memory.settleRemaining - 1 } }
  }

  return { scan: false, next: memory }
}

/** Terminals this hook is responsible for. */
export function isAgentStateCandidate(terminal: Terminal): boolean {
  return terminal.kind === 'agent' && isStateAwareAgent(terminal.agentId)
}

function priorityHookState(terminal: Terminal | undefined) {
  return activeHookState(terminal?.agentSession, terminal?.lastActivityTimestamp)
}

export function useAgentTerminalState(): void {
  const setTerminalOscTitle = useTerminalStore((state) => state.setTerminalOscTitle)
  const setTerminalAgentState = useTerminalStore((state) => state.setTerminalAgentState)
  const findTerminalByPtyId = useTerminalStore((state) => state.findTerminalByPtyId)

  useEffect(() => {
    return terminalApi.onOscTitleChanged((ptyId: string, title: string | null) => {
      const terminal = findTerminalByPtyId(ptyId)
      if (terminal) setTerminalOscTitle(terminal.id, title)
    })
  }, [findTerminalByPtyId, setTerminalOscTitle])

  useEffect(() => {
    const memories = new Map<string, ScanMemory>()
    const inFlight = new Set<string>()
    /** First moment an implied idle was seen while the agent was working. */
    const pendingIdle = new Map<string, number>()
    let disposed = false

    const applyScreenState = (terminalId: string, derived: AgentStateResult): void => {
      const current = useTerminalStore.getState().terminals.find((t) => t.id === terminalId)
      const now = Date.now()
      const resolved = resolveHookFallback(
        current?.agentSession,
        current?.lastActivityTimestamp,
        derived.state,
        now
      )
      const settled =
        resolved === derived.state
          ? settlePendingIdle(current?.agentState, derived, pendingIdle.get(terminalId), now)
          : { state: resolved, since: undefined }
      if (settled.since === undefined) pendingIdle.delete(terminalId)
      else pendingIdle.set(terminalId, settled.since)
      setTerminalAgentState(terminalId, settled.state)
    }

    const tick = (): void => {
      const terminals = useTerminalStore.getState().terminals
      const live = new Set<string>()

      for (const terminal of terminals) {
        const hookState = priorityHookState(terminal)
        if (hookState !== null) {
          setTerminalAgentState(terminal.id, hookState)
          memories.delete(terminal.id)
          pendingIdle.delete(terminal.id)
          continue
        }
        if (!isAgentStateCandidate(terminal)) continue
        live.add(terminal.id)

        const { scan, next } = planTerminalScan(terminal, memories.get(terminal.id))
        // A pending idle still needs scans to confirm: output has stopped, so the
        // activity-gated plan would otherwise never look again.
        const awaitingIdle = pendingIdle.has(terminal.id)
        memories.set(terminal.id, awaitingIdle ? { ...next, settleRemaining: 1 } : next)
        if (!scan && !awaitingIdle) continue

        const host = terminal.ptyId
          ? useScreenObservationStore.getState().byPtyId[terminal.ptyId]
          : undefined
        if (host?.terminalScreenEngine === 'ghostty-vt' && terminal.ptyId) {
          // Opted-in PTYs use host evidence only. Never re-label an xterm fallback as host-ready.
          const ptyId = terminal.ptyId
          const claim = terminal.claim
          if (!claim || host.status?.state === 'degraded' || host.status?.state === 'unsupported') {
            applyScreenState(terminal.id, { state: 'unknown', matchedRule: null })
            continue
          }
          if (inFlight.has(terminal.id)) continue
          inFlight.add(terminal.id)
          void readTerminalScreen(ptyId, claim, 40)
            .then((result) => {
              const current = useTerminalStore.getState()
              if (
                disposed ||
                priorityHookState(current.terminals.find((t) => t.id === terminal.id)) !== null ||
                current.terminals.find((t) => t.id === terminal.id)?.ptyId !== ptyId ||
                current.terminals.find((t) => t.id === terminal.id)?.claim !== claim
              )
                return
              if (!result.success) {
                applyScreenState(terminal.id, { state: 'unknown', matchedRule: null })
                void logFrontendError({
                  level: 'warn',
                  source: 'host-screen-evidence',
                  message: 'Host screen read failed'
                })
                return
              }
              // Reuse the existing tick only while an opted-in observer is catching up.
              if (
                result.data.status.state === 'starting' ||
                result.data.status.state === 'catching-up'
              )
                memories.delete(terminal.id)
              const observations = useScreenObservationStore.getState()
              observations.recordHost(ptyId, {
                terminalScreenEngine: result.data.status.terminalScreenEngine,
                status: result.data.status
              })
              const accepted = useScreenObservationStore.getState().byPtyId[ptyId]?.status
              const text =
                accepted === result.data.status ? usableHostScreenText(result.data) : null
              applyScreenState(
                terminal.id,
                text === null
                  ? { state: 'unknown', matchedRule: null }
                  : deriveAgentTerminalState({
                      agentId: terminal.agentId as string,
                      oscTitle:
                        current.terminals.find((t) => t.id === terminal.id)?.oscTitle ?? null,
                      screenTail: text
                    })
              )
            })
            .catch(() => {
              if (
                !disposed &&
                priorityHookState(
                  useTerminalStore.getState().terminals.find((t) => t.id === terminal.id)
                ) === null &&
                useTerminalStore.getState().terminals.find((t) => t.id === terminal.id)?.ptyId ===
                  ptyId &&
                useTerminalStore.getState().terminals.find((t) => t.id === terminal.id)?.claim ===
                  claim
              ) {
                applyScreenState(terminal.id, { state: 'unknown', matchedRule: null })
                void logFrontendError({
                  level: 'warn',
                  source: 'host-screen-evidence',
                  message: 'Host screen transport failed'
                })
              }
            })
            .finally(() => {
              inFlight.delete(terminal.id)
            })
          continue
        }
        const evidence: AgentStateEvidence = {
          // `isAgentStateCandidate` already established this is set.
          agentId: terminal.agentId as string,
          oscTitle: terminal.oscTitle ?? null,
          screenTail: readTerminalScreenTail(terminal.id, terminal.ptyId)
        }
        applyScreenState(terminal.id, deriveAgentTerminalState(evidence))
      }

      // Closed terminals must not keep their scan memory: an id can come back
      // on restore, and a stale activity timestamp would suppress its first scan.
      for (const id of memories.keys()) {
        if (!live.has(id)) memories.delete(id)
      }
      for (const id of pendingIdle.keys()) {
        if (!live.has(id)) pendingIdle.delete(id)
      }
    }

    tick()
    const timer = setInterval(tick, SCAN_INTERVAL_MS)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [setTerminalAgentState])
}
