import { describe, expect, it } from 'vitest'
import { PENDING_IDLE_MS, settlePendingIdle } from './agent-terminal-state'

describe('settlePendingIdle', () => {
  it('holds an implied idle seen while working until it persists', () => {
    const implied = { state: 'idle' as const, matchedRule: null }
    expect(settlePendingIdle('working', implied, undefined, 1000)).toEqual({
      state: 'working',
      since: 1000
    })
    expect(settlePendingIdle('working', implied, 1000, 1000 + PENDING_IDLE_MS - 1)).toEqual({
      state: 'working',
      since: 1000
    })
    expect(settlePendingIdle('working', implied, 1000, 1000 + PENDING_IDLE_MS)).toEqual({
      state: 'idle',
      since: undefined
    })
  })

  it('accepts an explicit idle rule at once', () => {
    expect(
      settlePendingIdle('working', { state: 'idle', matchedRule: 'title-settled' }, undefined, 1000)
    ).toEqual({ state: 'idle', since: undefined })
  })

  it('never delays working, blocked or unknown', () => {
    for (const state of ['working', 'blocked', 'unknown'] as const) {
      expect(settlePendingIdle('working', { state, matchedRule: null }, 1000, 3000)).toEqual({
        state,
        since: undefined
      })
    }
  })
})
