import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CachedTerminalSession } from './terminal-cache'
import {
  cacheTerminal,
  clearTerminalCache,
  disposeCachedTerminal,
  hasCachedTerminal,
  MAX_CACHED_CELLS,
  MAX_CACHED_TERMINALS,
  peekCachedTerminal,
  setCacheEvictionHandler,
  takeCachedTerminal
} from './terminal-cache'

function createSession(cols = 0, lines = 0): CachedTerminalSession {
  return {
    terminal: {
      dispose: vi.fn(),
      element: { remove: vi.fn() },
      cols,
      buffer: { active: { length: lines } }
    },
    fitAddon: {},
    searchAddon: {}
  } as unknown as CachedTerminalSession
}

describe('terminal-cache', () => {
  beforeEach(() => {
    clearTerminalCache()
    setCacheEvictionHandler(null)
  })

  it('preserves the terminal and persistent addons as one session', () => {
    const session = createSession()

    cacheTerminal('pty-1', session)

    expect(hasCachedTerminal('pty-1')).toBe(true)
    expect(takeCachedTerminal('pty-1')).toBe(session)
    expect(hasCachedTerminal('pty-1')).toBe(false)
    expect(session.terminal.dispose).not.toHaveBeenCalled()
  })

  it('hands back a cached session on peek without giving up ownership', () => {
    const session = createSession()
    cacheTerminal('pty-peek', session)

    expect(peekCachedTerminal('pty-peek')).toBe(session)
    // The detached-output sink peeks on every PTY chunk. If peeking removed the
    // session the way `take` does, the very first chunk would evict the terminal
    // the remount is about to reuse — and take its scrollback with it.
    expect(hasCachedTerminal('pty-peek')).toBe(true)
    expect(takeCachedTerminal('pty-peek')).toBe(session)
    expect(peekCachedTerminal('pty-peek')).toBeUndefined()
  })

  it('disposes a stale occupant before replacing the same PTY key', () => {
    const stale = createSession()
    const current = createSession()

    cacheTerminal('pty-1', stale)
    cacheTerminal('pty-1', current)

    expect(stale.terminal.dispose).toHaveBeenCalledTimes(1)
    expect(takeCachedTerminal('pty-1')).toBe(current)
  })

  it('disposes a cached renderer when its terminal is explicitly closed', () => {
    const session = createSession()
    cacheTerminal('pty-1', session)

    expect(disposeCachedTerminal('pty-1')).toBe(true)
    expect(session.terminal.dispose).toHaveBeenCalledTimes(1)
    expect(hasCachedTerminal('pty-1')).toBe(false)
    expect(disposeCachedTerminal('pty-1')).toBe(false)
  })

  it('evicts and disposes the oldest session when capacity is exceeded', () => {
    const sessions = Array.from({ length: MAX_CACHED_TERMINALS + 1 }, () => createSession())

    sessions.forEach((session, index) => {
      cacheTerminal(`pty-${index}`, session)
    })

    expect(hasCachedTerminal('pty-0')).toBe(false)
    expect(sessions[0].terminal.dispose).toHaveBeenCalledTimes(1)
    expect(hasCachedTerminal(`pty-${MAX_CACHED_TERMINALS}`)).toBe(true)
  })

  it('evicts by the total cell budget even when the count cap is not reached', () => {
    // Each session is exactly the whole cell budget, so any second cached
    // terminal must evict the oldest — the count cap is nowhere near reached.
    const sessions = Array.from({ length: 4 }, () => createSession(100, MAX_CACHED_CELLS / 100))

    sessions.forEach((session, index) => {
      cacheTerminal(`pty-cells-${index}`, session)
    })

    expect(hasCachedTerminal('pty-cells-0')).toBe(false)
    expect(hasCachedTerminal('pty-cells-1')).toBe(false)
    expect(hasCachedTerminal('pty-cells-2')).toBe(false)
    expect(hasCachedTerminal('pty-cells-3')).toBe(true)
    expect(sessions[0].terminal.dispose).toHaveBeenCalledTimes(1)
    expect(sessions[1].terminal.dispose).toHaveBeenCalledTimes(1)
    expect(sessions[2].terminal.dispose).toHaveBeenCalledTimes(1)
    expect(sessions[3].terminal.dispose).not.toHaveBeenCalled()
  })

  it('keeps the newest session even when it alone exceeds the cell budget', () => {
    const giant = createSession(100, (MAX_CACHED_CELLS * 2) / 100)

    cacheTerminal('pty-giant', giant)

    // Evicting the only entry would just recreate the same terminal next tick.
    expect(hasCachedTerminal('pty-giant')).toBe(true)
    expect(giant.terminal.dispose).not.toHaveBeenCalled()
  })

  it('offers an evicted session to the salvage handler before disposing it', () => {
    const seen: Array<{ ptyId: string; disposed: boolean }> = []
    setCacheEvictionHandler((ptyId, session) => {
      // Read `dispose` through the session so the ordering claim is about the
      // instance actually handed over, not a captured alias.
      seen.push({ ptyId, disposed: vi.mocked(session.terminal.dispose).mock.calls.length > 0 })
    })
    const sessions = Array.from({ length: MAX_CACHED_TERMINALS + 1 }, () => createSession())

    sessions.forEach((session, index) => {
      cacheTerminal(`pty-${index}`, session)
    })

    // Salvage has to run while the buffer is still readable — after dispose the
    // only copy of everything written into that sink is already gone.
    expect(seen).toEqual([{ ptyId: 'pty-0', disposed: false }])
    expect(sessions[0].terminal.dispose).toHaveBeenCalledTimes(1)
  })

  it('still disposes an evicted session when the salvage handler throws', () => {
    setCacheEvictionHandler(() => {
      throw new Error('salvage failed')
    })
    const sessions = Array.from({ length: MAX_CACHED_TERMINALS + 1 }, () => createSession())

    sessions.forEach((session, index) => {
      cacheTerminal(`pty-${index}`, session)
    })

    // Eviction exists to release the WebGL context and DOM node. A failed
    // salvage that skipped the dispose would leak exactly what it was freeing.
    expect(sessions[0].terminal.dispose).toHaveBeenCalledTimes(1)
  })

  it('leaves explicit close and stale-occupant replacement out of salvage', () => {
    const handler = vi.fn()
    setCacheEvictionHandler(handler)

    const closed = createSession()
    cacheTerminal('pty-closed', closed)
    disposeCachedTerminal('pty-closed')

    const stale = createSession()
    const fresh = createSession()
    cacheTerminal('pty-replaced', stale)
    cacheTerminal('pty-replaced', fresh)

    // Neither is a capacity eviction: an explicit close means the terminal is
    // gone on purpose, and a replaced occupant is superseded by an instance that
    // already carries the state. Salvaging either would resurrect dead output.
    expect(handler).not.toHaveBeenCalled()
  })

  it('disposes every cached terminal when clearing the cache', () => {
    const first = createSession()
    const second = createSession()
    cacheTerminal('pty-1', first)
    cacheTerminal('pty-2', second)

    clearTerminalCache()

    expect(first.terminal.dispose).toHaveBeenCalledTimes(1)
    expect(second.terminal.dispose).toHaveBeenCalledTimes(1)
    expect(hasCachedTerminal('pty-1')).toBe(false)
    expect(hasCachedTerminal('pty-2')).toBe(false)
  })
})
