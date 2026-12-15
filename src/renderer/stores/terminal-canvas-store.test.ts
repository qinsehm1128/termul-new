import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasFrame, CanvasMember } from '@/types/terminal-canvas'
import { resetTerminalCanvasStore, useTerminalCanvasStore } from './terminal-canvas-store'

const persistence = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  writeDebounced: vi.fn(),
  flushPendingWrites: vi.fn(),
  delete: vi.fn()
}))
const log = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/persistence-api', () => ({ persistenceApi: persistence }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: log }))

const store = () => useTerminalCanvasStore.getState()
const member = (id: string, extra: Partial<CanvasMember> = {}): CanvasMember => ({ id, ...extra })
const frame = (x: number, y: number, extra: Partial<CanvasFrame> = {}): CanvasFrame => ({
  x,
  y,
  width: 480,
  height: 320,
  z: 0,
  ...extra
})
const savedRecord = (frames: Record<string, CanvasFrame>, mode: 'split' | 'canvas' = 'canvas') => ({
  version: 1,
  mode,
  camera: { x: 0, y: 0, zoom: 1 },
  frames
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  resetTerminalCanvasStore()
  persistence.read.mockResolvedValue({ success: false, error: 'missing', code: 'KEY_NOT_FOUND' })
  persistence.write.mockResolvedValue({ success: true, data: undefined })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('terminal-canvas-store', () => {
  it('starts a scope in split mode and places cards only on first canvas entry', async () => {
    await store().connect('p1', [member('a', { seed: frame(10, 20) })])
    expect(store().scope).toBe('p1')
    expect(store().mode).toBe('split')
    expect(store().frames).toEqual({})
    expect(persistence.read).toHaveBeenCalledWith('terminal-canvas/p1')

    store().setMode('canvas')
    expect(store().frames.a).toEqual(frame(10, 20))

    // Leaving and re-entering the canvas keeps the position; it is never re-seeded.
    store().updateFrames({ a: { x: 555 } })
    store().setMode('split')
    store().setMode('canvas')
    expect(store().frames.a.x).toBe(555)
    expect(store().mode).toBe('canvas')
  })

  it('reconnecting the same scope only reconciles members and keeps positions through an empty list', async () => {
    await store().connect('p1', [member('a')])
    store().setMode('canvas')
    store().updateFrames({ a: { x: 77 } })

    await store().connect('p1', [member('a'), member('b')])
    expect(persistence.read).toHaveBeenCalledTimes(1)
    expect(store().mode).toBe('canvas')
    expect(store().frames.a.x).toBe(77)
    expect(store().frames.b).toEqual(frame(0, 0, { z: 1 }))

    await store().connect('p1', [])
    expect(Object.keys(store().frames)).toEqual(['a', 'b'])

    await store().connect('p1', [member('a'), member('b')])
    expect(store().frames.a.x).toBe(77)
    expect(store().frames.b).toEqual(frame(0, 0, { z: 1 }))
    expect(persistence.read).toHaveBeenCalledTimes(1)
  })

  it('takes the latest seed on first canvas entry and steps aside on collisions or missing seeds', async () => {
    await store().connect('p1', [
      member('a', { seed: frame(0, 0) }),
      member('b', { seed: frame(0, 0) })
    ])
    await store().connect('p1', [
      member('a', { seed: frame(100, 100) }),
      member('b', { seed: frame(0, 0) }),
      member('c')
    ])
    expect(store().mode).toBe('split')
    expect(store().frames).toEqual({})

    store().setMode('canvas')
    expect(store().frames.a).toEqual(frame(100, 100, { z: 0 }))
    expect(store().frames.b).toEqual(frame(0, 0, { z: 1 }))
    expect(store().frames.c).toEqual(frame(40, 40, { z: 2 }))
  })

  it('merges frame patches, ignores unknown ids and clears the group with groupId: undefined', async () => {
    await store().connect('p1', [member('a')])
    store().setMode('canvas')

    store().updateFrames({ a: { x: 10, y: 20, groupId: 'g1' }, ghost: { x: 1 } })
    expect(store().frames.a).toEqual(frame(10, 20, { groupId: 'g1' }))
    expect(store().frames.ghost).toBeUndefined()

    store().updateFrames({ a: { groupId: undefined } })
    expect('groupId' in store().frames.a).toBe(false)

    store().updateFrames({ a: { x: Number.NaN, width: Number.POSITIVE_INFINITY } })
    expect(store().frames.a).toEqual(frame(10, 20))
  })

  it('raises a card above the stack once and keeps selection to known ids', async () => {
    await store().connect('p1', [member('a'), member('b'), member('c')])
    store().setMode('canvas')
    expect([store().frames.a.z, store().frames.b.z, store().frames.c.z]).toEqual([0, 1, 2])

    store().raise('a')
    expect(store().frames.a.z).toBe(3)
    store().raise('a')
    expect(store().frames.a.z).toBe(3)
    store().raise('ghost')

    store().select(['a', 'a', 'ghost', 'b'])
    expect(store().selected).toEqual(['a', 'b'])
    store().select(['c'])
    expect(store().selected).toEqual(['c'])
  })

  it('writes once per idle period, flushes on disconnect and never writes after it', async () => {
    await store().connect('p1', [member('a', { canvasId: 'card-a', seed: frame(5, 6) })])
    store().setMode('canvas')

    await vi.advanceTimersByTimeAsync(499)
    expect(persistence.write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(persistence.write).toHaveBeenCalledTimes(1)
    expect(persistence.write).toHaveBeenLastCalledWith('terminal-canvas/p1', {
      version: 1,
      mode: 'canvas',
      camera: { x: 0, y: 0, zoom: 1 },
      frames: { 'card-a': frame(5, 6) }
    })

    // An rAF-paced burst collapses into one write carrying the final camera.
    for (let i = 0; i < 50; i++) {
      store().setCamera({ x: i, y: 0, zoom: 1 })
    }
    await vi.advanceTimersByTimeAsync(500)
    expect(persistence.write).toHaveBeenCalledTimes(2)
    expect(persistence.write.mock.calls.at(-1)?.[1].camera).toEqual({ x: 49, y: 0, zoom: 1 })

    store().disconnect()
    expect(persistence.write).toHaveBeenCalledTimes(3)
    expect(store().scope).toBeNull()
    expect(store().mode).toBe('split')
    expect(store().frames).toEqual({})
    await vi.advanceTimersByTimeAsync(2000)
    expect(persistence.write).toHaveBeenCalledTimes(3)
  })

  it('flushes the old scope on switch, isolates frames and reloads the new scope', async () => {
    await store().connect('p1', [member('a', { canvasId: 'card-a', seed: frame(1, 2) })])
    store().setMode('canvas')
    store().updateFrames({ a: { x: 55 } })

    await store().connect('p2', [member('x')])
    expect(persistence.write).toHaveBeenCalledWith('terminal-canvas/p1', {
      version: 1,
      mode: 'canvas',
      camera: { x: 0, y: 0, zoom: 1 },
      frames: { 'card-a': frame(55, 2) }
    })
    expect(store().scope).toBe('p2')
    expect(store().mode).toBe('split')
    expect(store().frames).toEqual({})

    // Back on p1 the renderer id is new; the saved card follows its canvasId.
    persistence.read.mockResolvedValue({
      success: true,
      data: {
        version: 1,
        mode: 'canvas',
        camera: { x: 9, y: 8, zoom: 1.25 },
        frames: { 'card-a': frame(1, 2, { z: 4, groupId: 'g' }) }
      }
    })
    await store().connect('p1', [member('remapped', { canvasId: 'card-a' })])
    expect(store().mode).toBe('canvas')
    expect(store().camera).toEqual({ x: 9, y: 8, zoom: 1.25 })
    expect(store().frames.remapped).toEqual(frame(1, 2, { z: 4, groupId: 'g' }))
    expect(persistence.read).toHaveBeenCalledTimes(3)
  })

  it('rebinds saved cards by canvasId only, never by renderer or PTY id, and persists no terminal data', async () => {
    persistence.read.mockResolvedValue({
      success: true,
      data: savedRecord({ 'card-a': frame(1, 2), 'card-b': frame(300, 300) })
    })
    await store().connect('p1', [
      member('new-id', { canvasId: 'card-a', ptyId: 'pty-1', projectId: 'p1' }),
      member('card-b', { ptyId: 'card-b' }),
      member('adopted', { ptyId: 'pty-9' })
    ])
    expect(store().frames['new-id']).toEqual(frame(1, 2))
    // A renderer id or a bare PTY id equal to a saved key claims nothing.
    expect(store().frames['card-b']).toEqual(frame(0, 0))
    expect(store().frames.adopted).toEqual(frame(40, 40, { z: 1 }))

    store().disconnect()
    const [, record] = persistence.write.mock.calls.at(-1) ?? []
    expect(record.frames).toEqual({ 'card-a': frame(1, 2), 'card-b': frame(300, 300) })
    const json = JSON.stringify(record)
    for (const leak of ['new-id', 'adopted', 'pty-1', 'pty-9', 'projectId', 'cwd', 'name']) {
      expect(json).not.toContain(leak)
    }
  })

  it('keeps saved cards through an empty connect and a vanished member so a later canvasId rebinds', async () => {
    persistence.read.mockResolvedValue({
      success: true,
      data: savedRecord({ 'card-a': frame(7, 8) })
    })
    await store().connect('p1', [])
    expect(store().frames).toEqual({})

    await store().connect('p1', [member('late', { canvasId: 'card-a' })])
    expect(store().frames.late).toEqual(frame(7, 8))

    await store().connect('p1', [member('back', { canvasId: 'card-a' })])
    expect(store().frames.late).toBeUndefined()
    expect(store().frames.back).toEqual(frame(7, 8))
  })

  it('applies the members a same-scope connect supplies while the load is still pending', async () => {
    let resolveRead!: (value: unknown) => void
    persistence.read.mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve
      })
    )
    const loading = store().connect('p1', [])
    store().connect('p1', [member('a', { canvasId: 'card-a' })])
    resolveRead({ success: true, data: savedRecord({ 'card-a': frame(7, 8) }) })
    await loading
    expect(store().frames.a).toEqual(frame(7, 8))
    expect(persistence.read).toHaveBeenCalledTimes(1)
  })

  it('recovers from a corrupt record with defaults and a sanitized warning, keeping valid parts', async () => {
    persistence.read.mockResolvedValue({ success: true, data: { nope: true } })
    await store().connect('p1', [member('a')])
    expect(store().mode).toBe('split')
    expect(store().camera).toEqual({ x: 0, y: 0, zoom: 1 })
    expect(log).toHaveBeenCalledWith({
      level: 'warn',
      source: 'terminal-canvas-store',
      message: 'operation=load code=CORRUPT_RECORD'
    })

    persistence.read.mockResolvedValue({
      success: true,
      data: {
        version: 1,
        mode: 'canvas',
        camera: { x: 'bad' },
        frames: { good: frame(1, 2), bad: { x: 'no' } }
      }
    })
    await store().connect('p2', [member('g', { canvasId: 'good' })])
    expect(store().camera).toEqual({ x: 0, y: 0, zoom: 1 })
    expect(Object.keys(store().frames)).toEqual(['g'])
    expect(store().frames.g).toEqual(frame(1, 2))
  })

  it('logs failed reads and writes by code only, never the raw error', async () => {
    persistence.read.mockResolvedValue({
      success: false,
      error: 'SECRET /Users/qs',
      code: 'READ_ERROR'
    })
    await store().connect('p1', [member('a')])
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'operation=load code=READ_ERROR' })
    )

    store().setMode('canvas')
    persistence.write.mockResolvedValue({ success: false, error: 'SECRET', code: 'QUOTA_EXCEEDED' })
    store().flush()
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'operation=write code=QUOTA_EXCEEDED' })
      )
    )

    persistence.write.mockResolvedValue({ success: false, error: 'SECRET', code: 'not a code!' })
    store().flush()
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'operation=write code=PERSISTENCE_FAILED' })
      )
    )
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET')
    expect(JSON.stringify(log.mock.calls)).not.toContain('/Users')
  })

  it('does not clobber the saved record when disconnecting before the load settles', async () => {
    let resolveRead!: (value: unknown) => void
    persistence.read.mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve
      })
    )
    const loading = store().connect('p1', [member('a')])
    store().disconnect()
    expect(persistence.write).not.toHaveBeenCalled()

    resolveRead({ success: true, data: savedRecord({ 'card-a': frame(7, 8) }) })
    await loading
    expect(store().scope).toBeNull()
    expect(store().frames).toEqual({})
    expect(persistence.write).not.toHaveBeenCalled()
  })

  it('bounds the saved record so closed cards cannot grow it without limit', async () => {
    const frames = Object.fromEntries(
      Array.from({ length: 70 }, (_, i) => [`card-${i}`, frame(i, i)])
    )
    persistence.read.mockResolvedValue({ success: true, data: savedRecord(frames) })
    await store().connect('p1', [])
    store().disconnect()
    const [, record] = persistence.write.mock.calls.at(-1) ?? []
    expect(Object.keys(record.frames)).toHaveLength(64)
    expect(record.frames['card-0']).toEqual(frame(0, 0))
    expect(record.frames['card-69']).toBeUndefined()
  })

  it('ignores a non-finite camera', async () => {
    await store().connect('p1', [])
    store().setCamera({ x: Number.NaN, y: 0, zoom: 1 })
    store().setCamera({ x: 0, y: 0, zoom: 0 })
    expect(store().camera).toEqual({ x: 0, y: 0, zoom: 1 })
    store().setCamera({ x: 5, y: -3, zoom: 1.5 })
    expect(store().camera).toEqual({ x: 5, y: -3, zoom: 1.5 })
  })
})
