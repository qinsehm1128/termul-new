/**
 * Terminal Cache
 *
 * Keeps xterm Terminal instances alive across project switches by caching
 * them in memory instead of calling terminal.dispose() on unmount.
 *
 * Without this, terminal.dispose() destroys ALL terminal state (scrollback,
 * alt buffer, cursor position). The transcript replay mechanism can only
 * partially reconstruct it, producing garbled/truncated output — especially
 * for TUI apps running in the alt buffer.
 *
 * Usage:
 *   On unmount:  cacheTerminal(ptyId, { terminal, fitAddon, searchAddon })
 *   On remount:  takeCachedTerminal(ptyId) → CachedTerminalSession | undefined
 */

import type { FitAddon } from '@xterm/addon-fit'
import type { SearchAddon } from '@xterm/addon-search'
import type { Terminal } from '@xterm/xterm'

export interface CachedTerminalSession {
  terminal: Terminal
  fitAddon: FitAddon
  searchAddon: SearchAddon
  /**
   * Optional WebGL addon. `ConnectedTerminal` disposes it before caching, but
   * carrying it here lets `disposeSession` enforce the release for any other
   * caller instead of relying on that convention.
   */
  webglAddon?: { dispose(): void }
}

/**
 * Count cap. Combined with `MAX_CACHED_CELLS`, this keeps a handful of warm
 * terminals without letting a project switch retain hundreds of MB.
 */
export const MAX_CACHED_TERMINALS = 10
/**
 * Total cell budget across cached instances (`buffer.active.length * cols`).
 * A count-only cap let ten 50,000-line terminals hold multi-GB of cell objects;
 * ~1.5M cells is roughly 60 MB worst case.
 */
export const MAX_CACHED_CELLS = 1_500_000

/** Rows (including scrollback) × columns, defensively read from the instance. */
function sessionCells(session: CachedTerminalSession): number {
  const terminal = session.terminal as Terminal & {
    buffer?: { active?: { length?: number } }
  }
  const cols = Number(terminal.cols) || 0
  const lines = Number(terminal.buffer?.active?.length ?? terminal.rows) || 0
  return cols > 0 && lines > 0 ? cols * lines : 0
}

/** Map of PTY ID → cached xterm session, ordered from oldest to newest. */
const cache = new Map<string, CachedTerminalSession>()
let cachedCellsTotal = 0

/** Visit existing instances without creating an array or copying scrollback. */
export function forEachCachedTerminal(visit: (terminal: Terminal) => void): number {
  for (const session of cache.values()) visit(session.terminal)
  return cache.size
}

function disposeSession(session: CachedTerminalSession): void {
  // A cached instance must not keep a GPU context alive. The addon is normally
  // already disposed by ConnectedTerminal before caching; this is the enforced
  // fallback for every other caller.
  try {
    session.webglAddon?.dispose()
    session.webglAddon = undefined
  } catch {
    // Already disposed in another lifecycle path.
  }
  try {
    session.terminal.dispose()
  } catch {
    // Already disposed in another lifecycle path.
  }
}

/**
 * Notified just before capacity eviction disposes a session.
 *
 * Eviction only — not explicit close (`disposeCachedTerminal`), where the
 * terminal is gone on purpose, nor stale-occupant replacement in
 * `cacheTerminal`, where a newer instance already carries the state.
 *
 * Exists because a cached instance is a live sink for detached PTY output
 * (`use-terminal-detached-output.ts`). Once it has been written to, its buffer
 * is the ONLY copy of that span, so disposing it silently is data loss. The
 * handler gets a last look to move the content somewhere the restore path can
 * still find it.
 */
type CacheEvictionHandler = (ptyId: string, session: CachedTerminalSession) => void

let onEviction: CacheEvictionHandler | null = null

export function setCacheEvictionHandler(handler: CacheEvictionHandler | null): void {
  onEviction = handler
}

function evictOldestSession(): void {
  const oldest = cache.entries().next().value as [string, CachedTerminalSession] | undefined
  if (!oldest) return
  cache.delete(oldest[0])
  cachedCellsTotal = Math.max(0, cachedCellsTotal - sessionCells(oldest[1]))
  if (onEviction) {
    try {
      onEviction(oldest[0], oldest[1])
    } catch {
      // Salvage is best-effort; a failure here must still let the dispose run,
      // or the eviction leaks the very context it was freeing.
    }
  }
  disposeSession(oldest[1])
}

/**
 * Store a terminal and its persistent addons, then detach its DOM element.
 * Call this in the cleanup (unmount) path instead of terminal.dispose().
 *
 * If a terminal is already cached for the same PTY ID (which can happen
 * during rapid project switches A -> B -> A -> B where React schedules
 * effects across two renders), we dispose the previous occupant before
 * caching the new one. Without this, the older xterm instance leaks and
 * its detached element keeps event listeners alive that can starve the
 * live renderer of focus / keystrokes — visible to users as "terminal
 * freezes after rapid switching".
 */
export function cacheTerminal(ptyId: string, session: CachedTerminalSession): void {
  if (session.webglAddon) {
    try {
      session.webglAddon.dispose()
    } catch {
      // Already disposed.
    }
    session.webglAddon = undefined
  }

  const existing = cache.get(ptyId)
  if (existing && existing.terminal !== session.terminal) {
    // Different instance already cached for this PTY — dispose the old
    // one to release its WebGL context, addons, and DOM node.
    cachedCellsTotal = Math.max(0, cachedCellsTotal - sessionCells(existing))
    disposeSession(existing)
    cache.delete(ptyId)
  } else if (existing?.terminal === session.terminal) {
    // Same session re-cached — refresh its recency and ensure DOM is detached.
    cache.delete(ptyId)
    session.terminal.element?.remove()
    cache.set(ptyId, session)
    return
  }

  // Detach the xterm element from the DOM so it doesn't linger in the
  // old container. The element is preserved for reattachment later.
  session.terminal.element?.remove()

  cache.set(ptyId, session)
  cachedCellsTotal += sessionCells(session)
  while (cache.size > MAX_CACHED_TERMINALS) {
    evictOldestSession()
  }
  // Keep at least the newest instance even if it alone exceeds the budget;
  // evicting it would just mean re-creating the same terminal on the next tick.
  while (cachedCellsTotal > MAX_CACHED_CELLS && cache.size > 1) {
    evictOldestSession()
  }
}

/**
 * Retrieve and remove a cached terminal session.
 * Returns undefined if no cached terminal exists for this PTY ID.
 * The caller is responsible for reattaching the terminal element via:
 *   container.appendChild(session.terminal.element!)
 */
export function takeCachedTerminal(ptyId: string): CachedTerminalSession | undefined {
  const session = cache.get(ptyId)
  if (session) {
    cache.delete(ptyId)
    cachedCellsTotal = Math.max(0, cachedCellsTotal - sessionCells(session))
  }
  return session
}

/**
 * Check if a terminal is in the cache without removing it.
 */
export function hasCachedTerminal(ptyId: string): boolean {
  return cache.has(ptyId)
}

/**
 * Look at a cached session without claiming it.
 *
 * A cached xterm is detached from the DOM but fully alive: its parser, buffer
 * and scrollback ring all still work, because `write()` is scheduled on
 * timers/microtasks and only the paint depends on the element. That makes it a
 * sink for detached PTY output — see `use-terminal-detached-output.ts`. Eviction
 * is then xterm's own bounded scrollback rather than a second, unbounded copy of
 * the byte stream that has to be spliced back in later.
 *
 * Distinct from `takeCachedTerminal`, which transfers ownership to a mounting
 * component. Peeking must never remove: the sink writes into a session that is
 * still cached, and removing it here would strand the terminal with no owner.
 */
export function peekCachedTerminal(ptyId: string): CachedTerminalSession | undefined {
  return cache.get(ptyId)
}

/** Dispose one cached renderer after its terminal resource is explicitly closed. */
export function disposeCachedTerminal(ptyId: string): boolean {
  const session = cache.get(ptyId)
  if (!session) return false
  cache.delete(ptyId)
  cachedCellsTotal = Math.max(0, cachedCellsTotal - sessionCells(session))
  disposeSession(session)
  return true
}

/**
 * Clear all cached terminals — useful for testing or app-wide cleanup.
 */
export function clearTerminalCache(): void {
  for (const session of cache.values()) {
    disposeSession(session)
  }
  cache.clear()
  cachedCellsTotal = 0
}
