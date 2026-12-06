import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_DEFERRED_BUSY_DELAY_MS, useDeferredBusy } from './use-deferred-busy'

describe('useDeferredBusy', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stays false when busy is false', () => {
    const { result } = renderHook(() => useDeferredBusy(false))
    expect(result.current).toBe(false)
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current).toBe(false)
  })

  it('does not flicker for fast operations completing before the delay', () => {
    const { result, rerender } = renderHook(({ busy }) => useDeferredBusy(busy), {
      initialProps: { busy: true }
    })

    expect(result.current).toBe(false)

    act(() => {
      vi.advanceTimersByTime(DEFAULT_DEFERRED_BUSY_DELAY_MS - 50)
    })
    expect(result.current).toBe(false)

    rerender({ busy: false })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(result.current).toBe(false)
  })

  it('becomes true once busy persists past delayMs and clears immediately when done', () => {
    const { result, rerender } = renderHook(({ busy }) => useDeferredBusy(busy, 200), {
      initialProps: { busy: true }
    })

    act(() => {
      vi.advanceTimersByTime(199)
    })
    expect(result.current).toBe(false)

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current).toBe(true)

    rerender({ busy: false })
    expect(result.current).toBe(false)
  })

  it('surfaces immediately when delayMs is 0', () => {
    const { result } = renderHook(() => useDeferredBusy(true, 0))
    expect(result.current).toBe(true)
  })

  it('holds visibility for minVisibleMs when configured', () => {
    const { result, rerender } = renderHook(({ busy }) => useDeferredBusy(busy, 200, 300), {
      initialProps: { busy: true }
    })

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(result.current).toBe(true)

    // Finishes 100ms after becoming visible; should stay visible for remaining 200ms.
    act(() => {
      vi.advanceTimersByTime(100)
    })
    rerender({ busy: false })
    expect(result.current).toBe(true)

    act(() => {
      vi.advanceTimersByTime(199)
    })
    expect(result.current).toBe(true)

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current).toBe(false)
  })

  it('cancels pending timers cleanly on unmount', () => {
    const { unmount } = renderHook(() => useDeferredBusy(true, 200))
    unmount()
    expect(() => {
      act(() => {
        vi.advanceTimersByTime(500)
      })
    }).not.toThrow()
  })
})
