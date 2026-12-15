import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_CANVAS_ZOOM, MIN_CANVAS_ZOOM } from '@/types/terminal-canvas'
import {
  clearClosedCanvasMembers,
  flushTerminalCanvas,
  resetTerminalCanvasStore,
  useTerminalCanvasStore
} from './terminal-canvas-store'

const persistence = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }))
vi.mock('@/lib/persistence-api', () => ({ persistenceApi: persistence }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))

const store = useTerminalCanvasStore.getState
const frame = { x: 101, y: 202, z: 0, width: 480, height: 320 }
const members = [{ id: 'a', canvasId: 'card' }]
const camera = { x: 4, y: 5, zoom: 1.25 }
const saved = { version: 1, mode: 'canvas', camera, frames: { card: frame, other: frame } }
const ok = { success: true, data: saved }

function pause(mock: typeof persistence.read) {
  let resolve!: (result: unknown) => void
  mock.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  return resolve
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  persistence.read.mockResolvedValue(ok)
  persistence.write.mockResolvedValue({ success: true })
})

afterEach(() => {
  resetTerminalCanvasStore()
  vi.useRealTimers()
})

describe('terminal canvas lifecycle', () => {
  it('merges local mode and camera intent with saved geometry, including a flush during load', async () => {
    const resolve = pause(persistence.read)
    store().connect('p', members)
    store().setMode('canvas')
    const local = { x: 12, y: 13, zoom: 1 }
    store().setCamera(local)
    store().connect('p', [])
    const exit = flushTerminalCanvas()
    expect(flushTerminalCanvas()).toBe(exit)
    expect(persistence.write).not.toHaveBeenCalled()
    resolve({ success: true, data: { ...saved, mode: 'split' } })
    await exit
    expect(store()).toMatchObject({ mode: 'canvas', camera: local, frames: { a: frame } })
    expect(persistence.write).toHaveBeenCalledWith('terminal-canvas/p', { ...saved, camera: local })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('respects a return to split while restoring the untouched camera', async () => {
    const loading = store().connect('p', members)
    store().setMode('canvas')
    store().setMode('split')
    await loading
    expect(store()).toMatchObject({ mode: 'split', camera, frames: { a: frame } })
    await vi.advanceTimersByTimeAsync(500)
    expect(persistence.write.mock.calls[0][1].mode).toBe('split')
  })

  it('keeps transient empty lists but releases live and selected cards on confirmed close', async () => {
    await store().connect('p', members)
    store().select(['a'])
    store().connect('p', [])
    clearClosedCanvasMembers('different')
    expect(store().selected).toEqual(['a'])
    clearClosedCanvasMembers('p')
    store().setMode('split')
    store().setMode('canvas')
    expect(store().selected).toEqual([])
    expect(store().frames).toEqual({})
    await flushTerminalCanvas()
    expect(persistence.write.mock.calls[0][1].frames).toEqual({ other: frame })
  })

  it('does not revive pending cards when a read completes after close', async () => {
    const loading = store().connect('p', members)
    clearClosedCanvasMembers('p')
    await loading
    expect(store().frames).toEqual({})
    store().connect('p', [{ id: 'new', canvasId: 'other' }])
    expect(store().frames).toEqual({ new: frame })
    await flushTerminalCanvas()
    expect(persistence.write.mock.calls[0][1].frames).toEqual({ other: frame })
  })

  it('shares one drain and coalesces a burst behind a stalled write even across disconnect', async () => {
    await store().connect('p', members)
    const first = pause(persistence.write)
    const last = pause(persistence.write)
    const drain = flushTerminalCanvas()
    for (let x = 0; x < 1000; x++) {
      store().setCamera({ ...camera, x })
      store().flush()
    }
    store().disconnect()
    const exit = flushTerminalCanvas()
    expect(exit).toBe(drain)
    expect(persistence.write).toHaveBeenCalledTimes(1)
    let done = false
    void exit.then(() => {
      done = true
    })
    first({ success: false, code: 'WRITE_ERROR' })
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(false)
    expect(persistence.write).toHaveBeenCalledTimes(2)
    expect(persistence.write.mock.calls[1][1].camera.x).toBe(999)
    last({ success: true })
    await exit
    expect(done).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not read stale state when switching back before the write completes', async () => {
    await store().connect('p', members)
    const release = pause(persistence.write)
    store().updateFrames({ a: { x: 999 } })
    await store().connect('q', [])
    const back = store().connect('p', members)
    expect(persistence.read).toHaveBeenCalledTimes(2)
    persistence.read.mockResolvedValueOnce({
      success: true,
      data: persistence.write.mock.calls[0][1]
    })
    release({ success: true })
    await back
    expect(store().frames.a.x).toBe(999)
    expect(persistence.write.mock.calls.map(([key]) => key)).toEqual([
      'terminal-canvas/p',
      'terminal-canvas/q'
    ])
  })

  it('does not let a superseded pending flush write the next project', async () => {
    const release = pause(persistence.read)
    store().connect('old', members)
    store().setMode('canvas')
    const stale = flushTerminalCanvas()
    await store().connect('new', members)
    release(ok)
    await stale
    expect(store().scope).toBe('new')
    expect(persistence.write).not.toHaveBeenCalled()
  })

  it('backpressures new projects at 32 queued snapshots and resumes with the latest selection', async () => {
    const release = pause(persistence.write)
    for (let i = 0; i < 33; i++) await store().connect(`p${i}`, members)
    const skipped = store().connect('skipped', members)
    const last = store().connect('last', members)
    expect(last).toBe(skipped)
    expect(persistence.read).toHaveBeenCalledTimes(33)
    expect(persistence.write).toHaveBeenCalledTimes(1)
    release({ success: true })
    await last
    expect(persistence.read).toHaveBeenCalledTimes(34)
    expect(persistence.read).toHaveBeenLastCalledWith('terminal-canvas/last')
    expect(persistence.write).toHaveBeenCalledTimes(33)
    expect(store().frames.a).toEqual(frame)
  })

  it('bounds zoom, ignores pathological geometry, and excludes prototype keys and oversized IDs', async () => {
    const huge = Number.MAX_VALUE
    const bad = { ...frame, width: huge }
    persistence.read.mockResolvedValueOnce({
      success: true,
      data: {
        ...saved,
        camera: { ...camera, zoom: huge },
        frames: { card: bad, ['__proto__']: frame, ['x'.repeat(257)]: frame }
      }
    })
    await store().connect('p', [{ ...members[0], seed: bad }, { id: '__proto__' }])
    expect(store().camera.zoom).toBe(MAX_CANVAS_ZOOM)
    store().setCamera({ ...camera, zoom: 0.00001 })
    expect(store().camera.zoom).toBe(MIN_CANVAS_ZOOM)
    store().updateFrames({
      a: { x: huge, y: 17, width: huge, height: -1, z: huge, groupId: 'x'.repeat(257) }
    })
    store().select(['constructor', 'a'])
    store().raise('__proto__')
    const expected = { ...frame, x: 0, y: 17 }
    expect(store().frames).toEqual({ a: expected })
    expect(store().selected).toEqual(['a'])
    await flushTerminalCanvas()
    expect(persistence.write.mock.calls[0][1].frames).toEqual({ card: expected })
  })
})
