import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectFrame, SpatialMember, SpatialProject } from '@/types/spatial-canvas'
import type { CanvasFrame } from '@/types/terminal-canvas'
import {
  arrangeProjects,
  connectSpatial,
  disconnectSpatial,
  flushSpatialLayout,
  moveProject,
  PROJECT_DEFAULT_HEIGHT,
  PROJECT_DEFAULT_WIDTH,
  PROJECT_HEADER_HEIGHT,
  PROJECT_PADDING,
  SPATIAL_STORAGE_KEY,
  setProjectSort,
  toggleProjectPin,
  useSpatialLayoutStore
} from './spatial-layout'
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

const spatial = () => useSpatialLayoutStore.getState()
const canvas = () => useTerminalCanvasStore.getState()
const project = (id: string, extra: Partial<SpatialProject> = {}): SpatialProject => ({
  id,
  name: `Project ${id}`,
  ...extra
})
const member = (
  id: string,
  projectId: string,
  canvasId: string = id,
  extra: Partial<SpatialMember> = {}
): SpatialMember => ({
  id,
  projectId,
  canvasId,
  kind: 'terminal',
  ...extra
})
const frame = (x: number, y: number, extra: Partial<CanvasFrame> = {}): CanvasFrame => ({
  x,
  y,
  width: 480,
  height: 320,
  z: 0,
  ...extra
})
const rectsOverlap = (a: ProjectFrame, b: ProjectFrame): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
const containsWithChrome = (container: ProjectFrame, child: CanvasFrame): void => {
  expect(child.x).toBeGreaterThanOrEqual(container.x + PROJECT_PADDING)
  expect(child.y).toBeGreaterThanOrEqual(container.y + PROJECT_HEADER_HEIGHT + PROJECT_PADDING)
  expect(child.x + child.width).toBeLessThanOrEqual(container.x + container.width - PROJECT_PADDING)
  expect(child.y + child.height).toBeLessThanOrEqual(
    container.y + container.height - PROJECT_PADDING
  )
}
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function connectAndSettle(
  activeId: string,
  projects: SpatialProject[],
  members: SpatialMember[]
): Promise<void> {
  connectSpatial(activeId, projects, members)
  return flushSpatialLayout()
}

function memoryPersistence(initial: Record<string, unknown> = {}): Map<string, unknown> {
  const data = new Map(Object.entries(initial))
  persistence.read.mockImplementation(async (key: string) => {
    if (data.has(key)) return { success: true, data: data.get(key) }
    return { success: false, error: 'missing', code: 'KEY_NOT_FOUND' }
  })
  persistence.write.mockImplementation(async (key: string, value: unknown) => {
    data.set(key, clone(value))
    return { success: true, data: undefined }
  })
  return data
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  resetTerminalCanvasStore()
  persistence.read.mockResolvedValue({ success: false, error: 'missing', code: 'KEY_NOT_FOUND' })
  persistence.write.mockResolvedValue({ success: true, data: undefined })
  log.mockResolvedValue(undefined)
})

afterEach(async () => {
  disconnectSpatial()
  await flushSpatialLayout()
  resetTerminalCanvasStore()
  vi.useRealTimers()
})

describe('spatial-layout', () => {
  it('gives containers only to projects with windows and places new windows in two columns', async () => {
    await connectAndSettle('p1', [project('p1')], [])
    // A project without windows is not part of the layout at all.
    expect(spatial().projects).toEqual({})
    expect(spatial().owners).toEqual({})
    expect(canvas().scope).toBe('p1')

    await connectAndSettle(
      'p1',
      [project('p1')],
      [member('a', 'p1', 'card-a'), member('b', 'p1', 'card-b')]
    )
    const a = canvas().frames.a
    const b = canvas().frames.b
    expect(a).toMatchObject({ x: 16, y: 60, width: 480, height: 320 })
    expect(b).toMatchObject({ x: 512, y: 60, width: 480, height: 320 })
    expect(a.z).not.toBe(b.z)
    expect(spatial().owners).toEqual({ 'card-a': 'p1', 'card-b': 'p1' })
    const p1 = spatial().projects.p1
    containsWithChrome(p1, a)
    containsWithChrome(p1, b)
    expect(p1).toEqual({ x: 0, y: 0, width: 1008, height: 396 })

    // A third window wraps to the next row without moving the first two.
    await connectAndSettle(
      'p1',
      [project('p1')],
      [member('a', 'p1', 'card-a'), member('b', 'p1', 'card-b'), member('c', 'p1', 'card-c')]
    )
    expect(canvas().frames.a).toMatchObject({ x: a.x, y: a.y })
    expect(canvas().frames.b).toMatchObject({ x: b.x, y: b.y })
    const c = canvas().frames.c
    expect(c).toMatchObject({ x: 16, y: 60 + 320 + 16 })
    const p1Next = spatial().projects.p1
    containsWithChrome(p1Next, c)
    expect(p1Next.height).toBe(396 + 336)
  })

  it('keeps frames for referenced projects visible while another project is active', async () => {
    await connectAndSettle(
      'p1',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    )
    expect(canvas().frames).toEqual(
      expect.objectContaining({ a: expect.any(Object), b: expect.any(Object) })
    )
    expect(spatial().owners).toMatchObject({ 'card-a': 'p1', 'card-b': 'p2' })
  })

  it('drops the container and stays in canvas mode when the last card closes', async () => {
    await connectAndSettle('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    canvas().setMode('canvas')
    expect(canvas().mode).toBe('canvas')
    expect(spatial().projects.p1).toBeDefined()

    connectSpatial('p1', [project('p1')], [])
    expect(canvas().mode).toBe('canvas')
    expect(spatial().projects).toEqual({})
    expect(spatial().owners).toEqual({})
    expect(canvas().frames).toEqual({})
    await flushSpatialLayout()
    const [, record] = persistence.write.mock.calls.at(-1) ?? []
    expect(record.mode).toBe('canvas')
    expect(record.projects).toEqual({})
    expect(record.owners).toEqual({})
    expect(record.frames).toEqual({})
  })

  it('only lays out projects that own windows and places them next to each other', async () => {
    await connectAndSettle(
      'p1',
      [project('p1'), project('p2'), project('p3'), project('p4')],
      [member('a', 'p1', 'card-a'), member('b', 'p4', 'card-b')]
    )
    expect(Object.keys(spatial().projects).sort()).toEqual(['p1', 'p4'])
    const p1 = spatial().projects.p1
    const p4 = spatial().projects.p4
    expect(rectsOverlap(p1, p4)).toBe(false)
    // The two projects share one row: the empty projects take no grid slots.
    expect(p4.y).toBe(p1.y)
    expect(p4.x - (p1.x + p1.width)).toBeLessThanOrEqual(64)

    arrangeProjects()
    const arrangedP1 = spatial().projects.p1
    const arrangedP4 = spatial().projects.p4
    expect(arrangedP1).toMatchObject({ x: 0, y: 0 })
    expect(arrangedP4.y).toBe(0)
    expect(Object.keys(spatial().projects).sort()).toEqual(['p1', 'p4'])
  })

  it('drops empty project containers that older records still carry on load', async () => {
    memoryPersistence({
      [SPATIAL_STORAGE_KEY]: {
        version: 1,
        mode: 'canvas',
        camera: { x: 0, y: 0, zoom: 1 },
        projects: {
          p1: { x: 0, y: 0, width: PROJECT_DEFAULT_WIDTH, height: PROJECT_DEFAULT_HEIGHT },
          p2: { x: 0, y: 3760, width: PROJECT_DEFAULT_WIDTH, height: PROJECT_DEFAULT_HEIGHT },
          p3: { x: 624, y: 0, width: PROJECT_DEFAULT_WIDTH, height: PROJECT_DEFAULT_HEIGHT }
        },
        owners: { 'card-a': 'p1', 'card-b': 'p3' },
        frames: { 'card-a': frame(16, 60), 'card-b': frame(640, 60) }
      }
    })
    connectSpatial(
      'p1',
      [project('p1'), project('p2'), project('p3')],
      [member('a', 'p1', 'card-a'), member('b', 'p3', 'card-b')]
    )
    await flushSpatialLayout()
    expect(Object.keys(spatial().projects).sort()).toEqual(['p1', 'p3'])
    expect(canvas().frames.a).toBeDefined()
    expect(canvas().frames.b).toBeDefined()
    await flushSpatialLayout()
    const [, record] = persistence.write.mock.calls.at(-1) ?? []
    expect(Object.keys(record.projects).sort()).toEqual(['p1', 'p3'])
  })

  it('wraps a container around its own card as it moves or resizes and leaves neighbours alone', async () => {
    await connectAndSettle(
      'p1',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    )
    const p2Before = { ...spatial().projects.p2 }
    const bBefore = { ...canvas().frames.b }

    // Dragging a card past the border grows its own container to wrap it.
    canvas().updateFrames({ a: { x: -100, y: -50 } })
    let a = canvas().frames.a
    let p1 = spatial().projects.p1
    expect(p1).toEqual({
      x: a.x - PROJECT_PADDING,
      y: a.y - PROJECT_HEADER_HEIGHT - PROJECT_PADDING,
      width: 600,
      height: 396
    })
    containsWithChrome(p1, a)
    expect(spatial().projects.p2).toEqual(p2Before)
    expect(canvas().frames.b).toEqual(bBefore)

    // Growing the card grows the container with it.
    canvas().updateFrames({ a: { width: 900, height: 500 } })
    a = canvas().frames.a
    p1 = spatial().projects.p1
    containsWithChrome(p1, a)
    expect(p1.width).toBe(900 + PROJECT_PADDING * 2)
    expect(p1.height).toBe(500 + PROJECT_HEADER_HEIGHT + PROJECT_PADDING * 2)

    // Dragging it back shrinks the container again; nothing else moves.
    canvas().updateFrames({ a: { x: 16, y: 60, width: 480, height: 320 } })
    expect(spatial().projects.p1).toEqual({ x: 0, y: 0, width: 600, height: 396 })
    expect(spatial().projects.p2).toEqual(p2Before)
    expect(canvas().frames.b).toEqual(bBefore)
  })

  it('moves containers with their owned children only, never cross-project or across bad deltas', async () => {
    await connectAndSettle(
      'p1',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    )
    // Deliberately overlap the containers; ownership, not geometry, decides who moves.
    moveProject('p2', { x: -600, y: 100 })
    await flushSpatialLayout()
    const before = clone(persistence.write.mock.calls.at(-1)?.[1])
    const p1Before = { ...spatial().projects.p1 }
    const aBefore = { ...canvas().frames.a }

    moveProject('p1', { x: 100, y: 50 })
    expect(spatial().projects.p1).toEqual({
      ...p1Before,
      x: p1Before.x + 100,
      y: p1Before.y + 50
    })
    expect(canvas().frames.a).toMatchObject({ x: aBefore.x + 100, y: aBefore.y + 50 })
    expect(spatial().projects.p2).toEqual(before.projects.p2)
    expect(spatial().owners).toEqual({ 'card-a': 'p1', 'card-b': 'p2' })
    await flushSpatialLayout()
    const after = persistence.write.mock.calls.at(-1)?.[1]
    expect(after.frames['card-a']).toMatchObject({ x: aBefore.x + 100, y: aBefore.y + 50 })
    expect(after.frames['card-b']).toEqual(before.frames['card-b'])

    const snapshot = clone(spatial().projects)
    moveProject('p1', { x: Number.NaN, y: 0 })
    moveProject('p1', { x: Number.POSITIVE_INFINITY, y: 0 })
    moveProject('ghost', { x: 10, y: 10 })
    moveProject('__proto__', { x: 10, y: 10 })
    expect(spatial().projects).toEqual(snapshot)
  })

  it('places new projects in free space, preserves manual layout, and supports local/global arrange', async () => {
    await connectAndSettle('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    canvas().updateFrames({ a: { x: 200, y: 120 } })
    const p1Frame = { ...spatial().projects.p1 }
    expect(p1Frame).toMatchObject({ x: 184, y: 60, width: 600, height: 396 })

    await connectAndSettle(
      'p1',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    )
    expect(spatial().projects.p1).toEqual(p1Frame)
    expect(canvas().frames.a).toMatchObject({ x: 200, y: 120 })
    const p2Frame = { ...spatial().projects.p2 }
    expect(rectsOverlap(p1Frame, p2Frame)).toBe(false)
    await flushSpatialLayout()
    const beforeArrange = clone(persistence.write.mock.calls.at(-1)?.[1])
    containsWithChrome(p2Frame, beforeArrange.frames['card-b'])

    // Local arrange compacts only the chosen project's cards/container.
    canvas().updateFrames({ a: { x: 40, y: 100 } })
    expect(spatial().projects.p1).toEqual({ x: 24, y: 40, width: 600, height: 396 })
    arrangeProjects('p1')
    expect(canvas().frames.a).toMatchObject({ x: 40, y: 100 })
    expect(spatial().projects.p1).toMatchObject({ x: 24, y: 40, width: 600, height: 396 })
    expect(spatial().projects.p2).toEqual(p2Frame)
    await flushSpatialLayout()
    const afterLocal = clone(persistence.write.mock.calls.at(-1)?.[1])
    expect(afterLocal.frames['card-b']).toEqual(beforeArrange.frames['card-b'])

    // Adding a window that widens p1 avoids overlap by pushing p2 instead of collapsing layouts.
    await connectAndSettle(
      'p1',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-a'), member('c', 'p1', 'card-c'), member('b', 'p2', 'card-b')]
    )
    const p1Expanded = spatial().projects.p1
    const p2Pushed = spatial().projects.p2
    expect(rectsOverlap(p1Expanded, p2Pushed)).toBe(false)
    expect(canvas().frames.a).toMatchObject({ x: 40, y: 100 })
    expect(canvas().frames.c).toMatchObject({ x: 536, y: 100 })

    // Global arrange lays out all containers and their members without overlap.
    arrangeProjects()
    const p1Arranged = spatial().projects.p1
    const p2Arranged = spatial().projects.p2
    expect(rectsOverlap(p1Arranged, p2Arranged)).toBe(false)
    await flushSpatialLayout()
    const arranged = persistence.write.mock.calls.at(-1)?.[1]
    containsWithChrome(p1Arranged, arranged.frames['card-a'])
    containsWithChrome(p1Arranged, arranged.frames['card-c'])
    containsWithChrome(p2Arranged, arranged.frames['card-b'])
    expect(arranged.frames['card-c'].y).toBe(arranged.frames['card-a'].y)
    expect(arranged.frames['card-c'].x - arranged.frames['card-a'].x).toBe(480 + 16)
  })

  it('persists one global key with safe identifiers, switches projects without resetting, and restores on reload', async () => {
    const data = memoryPersistence()
    await connectAndSettle(
      'p1',
      [
        project('p1', { name: 'Secret Project Alpha', color: '#ff0000' }),
        project('p2', { name: 'Secret Project Beta' })
      ],
      [
        member('a', 'p1', 'card-a', { ptyId: 'pty-secret-a' }),
        member('b', 'p2', 'card-b', { ptyId: 'pty-secret-b' })
      ]
    )
    canvas().setMode('canvas')
    canvas().setCamera({ x: 12, y: 34, zoom: 1.5 })
    canvas().updateFrames({ a: { x: 333, y: 222 } })
    await flushSpatialLayout()

    expect(persistence.write).toHaveBeenCalled()
    for (const [key] of persistence.write.mock.calls) expect(key).toBe(SPATIAL_STORAGE_KEY)
    expect(SPATIAL_STORAGE_KEY.startsWith('terminal-canvas/')).toBe(true)
    const record = clone(data.get(SPATIAL_STORAGE_KEY))
    expect(record.version).toBe(1)
    expect(record.mode).toBe('canvas')
    expect(record.camera).toEqual({ x: 12, y: 34, zoom: 1.5 })
    expect(Object.keys(record.projects).sort()).toEqual(['p1', 'p2'])
    expect(record.owners).toEqual({ 'card-a': 'p1', 'card-b': 'p2' })
    expect(record.frames['card-a']).toMatchObject({ x: 333, y: 222 })
    expect(record.frames['card-b']).toBeDefined()
    const serialized = JSON.stringify(record)
    for (const leak of ['Secret Project', '#ff0000', 'pty-secret', 'cwd', 'transcript', 'name']) {
      expect(serialized).not.toContain(leak)
    }
    const projectsBefore = clone(spatial().projects)
    const ownersBefore = clone(spatial().owners)
    const bSaved = { ...record.frames['card-b'] }

    // Switch active project: global camera, mode, containers, owners and geometry stay.
    connectSpatial(
      'p2',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    )
    expect(canvas().scope).toBe('p2')
    expect(canvas().mode).toBe('canvas')
    expect(canvas().camera).toEqual({ x: 12, y: 34, zoom: 1.5 })
    expect(spatial().projects).toEqual(projectsBefore)
    expect(spatial().owners).toEqual(ownersBefore)
    expect(canvas().frames.b).toEqual(bSaved)

    connectSpatial(
      'p1',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    )
    expect(canvas().scope).toBe('p1')
    expect(canvas().frames.a).toMatchObject({ x: 333, y: 222 })

    // Reload with remapped renderer ids: recovery uses only the stable canvasId.
    await flushSpatialLayout()
    disconnectSpatial()
    resetTerminalCanvasStore()
    connectSpatial(
      'p1',
      [project('p1'), project('p2')],
      [member('renderer-new-a', 'p1', 'card-a'), member('renderer-new-b', 'p2', 'card-b')]
    )
    await flushSpatialLayout()
    expect(canvas().scope).toBe('p1')
    expect(canvas().mode).toBe('canvas')
    expect(canvas().camera).toEqual({ x: 12, y: 34, zoom: 1.5 })
    expect(canvas().frames['renderer-new-a']).toMatchObject({ x: 333, y: 222 })
    expect(spatial().projects).toEqual(projectsBefore)
    expect(spatial().owners).toEqual(ownersBefore)
  })

  it('imports legacy per-project layouts safely and leaves old single-project connect working', async () => {
    const legacyFrames: Record<string, unknown> = {
      'card-a': frame(101, 202, { z: 3, groupId: 'g1' }),
      broken: { x: Number.POSITIVE_INFINITY, y: 0, width: 10, height: 10, z: 0 }
    }
    Object.defineProperty(legacyFrames, '__proto__', {
      value: frame(5, 5),
      enumerable: true
    })
    const data = memoryPersistence({
      'terminal-canvas/p1': {
        version: 1,
        mode: 'canvas',
        camera: { x: 3, y: 4, zoom: 1.2 },
        frames: legacyFrames
      }
    })

    connectSpatial(
      'p1',
      [project('p1')],
      [member('renderer-new', 'p1', 'card-a', { ptyId: 'pty-hidden' })]
    )
    await flushSpatialLayout()
    expect(canvas().scope).toBe('p1')
    expect(canvas().mode).toBe('canvas')
    expect(canvas().camera).toEqual({ x: 3, y: 4, zoom: 1.2 })
    expect(canvas().frames['renderer-new']).toEqual(frame(101, 202, { z: 3, groupId: 'g1' }))
    expect(spatial().owners).toEqual({ 'card-a': 'p1' })
    const container = spatial().projects.p1
    // The imported container is tightened around its card on load.
    expect(container).toEqual({ x: 85, y: 142, width: 600, height: 396 })
    containsWithChrome(container, canvas().frames['renderer-new'])
    expect(data.get(SPATIAL_STORAGE_KEY)).toBeDefined()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // After spatial disconnects, the legacy single-project store still works.
    disconnectSpatial()
    await (useTerminalCanvasStore
      .getState()
      .connect('p1', [{ id: 'legacy-renderer', canvasId: 'card-a' }]) as unknown as Promise<void>)
    expect(useTerminalCanvasStore.getState().scope).toBe('p1')
    expect(useTerminalCanvasStore.getState().mode).toBe('canvas')
    expect(useTerminalCanvasStore.getState().frames['legacy-renderer']).toMatchObject({
      x: 101,
      y: 202
    })
  })

  it('recovers valid entries from a malformed global record and drops unsafe entries', async () => {
    const malformed = {
      version: 1,
      mode: 'canvas',
      camera: { x: 1, y: 2, zoom: 99 },
      projects: {
        p1: { x: 0, y: 0, width: 600, height: 396 },
        bad: { x: 0, y: 0, width: -1, height: 380 }
      },
      owners: {
        'card-a': 'p1',
        'card-missing': 'ghost-project'
      },
      frames: {
        'card-a': frame(50, 60),
        'card-missing': frame(1, 2),
        'card-broken': { x: Number.NaN, y: 0, width: 480, height: 320, z: 0 }
      }
    }
    Object.defineProperty(malformed.projects, '__proto__', {
      value: { x: 0, y: 0, width: 600, height: 380 },
      enumerable: true
    })
    persistence.read.mockImplementation(async (key: string) => {
      if (key === SPATIAL_STORAGE_KEY) return { success: true, data: malformed }
      return { success: false, error: 'missing', code: 'KEY_NOT_FOUND' }
    })
    connectSpatial('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    await flushSpatialLayout()
    expect(canvas().mode).toBe('canvas')
    expect(canvas().camera.zoom).toBe(2)
    expect(canvas().frames.a).toMatchObject({ x: 50, y: 60 })
    expect(spatial().owners).toEqual({ 'card-a': 'p1' })
    expect(spatial().projects.p1).toBeDefined()
    containsWithChrome(spatial().projects.p1, canvas().frames.a)
    expect(Object.hasOwn(spatial().projects, '__proto__')).toBe(false)
    expect(Object.hasOwn(spatial().owners, 'card-missing')).toBe(false)
  })

  it('merges local intent during hydration and holds a flush barrier until loading finishes', async () => {
    let resolveGlobal!: (value: unknown) => void
    persistence.read.mockImplementation((key: string) => {
      if (key === SPATIAL_STORAGE_KEY) {
        return new Promise((resolve) => {
          resolveGlobal = resolve
        })
      }
      return Promise.resolve({ success: false, error: 'missing', code: 'KEY_NOT_FOUND' })
    })
    connectSpatial('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    expect(persistence.write).not.toHaveBeenCalled()
    canvas().setMode('canvas')
    canvas().setCamera({ x: 12, y: 13, zoom: 1 })
    canvas().updateFrames({ a: { x: 70 } })
    const exit = flushSpatialLayout()
    expect(flushSpatialLayout()).toBe(exit)
    expect(persistence.write).not.toHaveBeenCalled()

    resolveGlobal({
      success: true,
      data: {
        version: 1,
        mode: 'split',
        camera: { x: 9, y: 8, zoom: 1.25 },
        projects: { p1: { x: 10, y: 20, width: 700, height: 500 } },
        owners: { 'card-a': 'p1', 'card-b': 'p1' },
        frames: { 'card-a': frame(111, 222), 'card-b': frame(333, 444) }
      }
    })
    await exit
    expect(canvas().mode).toBe('canvas')
    expect(canvas().camera).toEqual({ x: 12, y: 13, zoom: 1 })
    expect(canvas().frames.a).toMatchObject({ x: 70, y: 60 })
    expect(persistence.write).toHaveBeenCalledTimes(1)
    const [, record] = persistence.write.mock.calls[0]
    expect(record.mode).toBe('canvas')
    expect(record.camera).toEqual({ x: 12, y: 13, zoom: 1 })
    expect(record.frames['card-a']).toMatchObject({ x: 70 })
    expect(record.frames['card-b']).toEqual(frame(333, 444))
    expect(record.projects.p1).toBeDefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('debounces bursts, coalesces behind a stalled write, flushes on disconnect, and leaks no subscriptions', async () => {
    await connectAndSettle('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    persistence.write.mockClear()

    for (let i = 0; i < 50; i++) canvas().updateFrames({ a: { x: 16 + i } })
    await vi.advanceTimersByTimeAsync(499)
    expect(persistence.write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(persistence.write).toHaveBeenCalledTimes(1)
    expect(persistence.write.mock.calls[0][0]).toBe(SPATIAL_STORAGE_KEY)
    expect(persistence.write.mock.calls[0][1].frames['card-a'].x).toBe(65)

    persistence.write.mockClear()
    let resolveFirst!: (value: unknown) => void
    let resolveSecond!: (value: unknown) => void
    persistence.write.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolveFirst = done
        })
    )
    persistence.write.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolveSecond = done
        })
    )
    const drain = flushSpatialLayout()
    for (let x = 0; x < 100; x++) {
      canvas().setCamera({ x, y: 0, zoom: 1 })
      void flushSpatialLayout()
    }
    expect(persistence.write).toHaveBeenCalledTimes(1)
    let done = false
    void drain.then(() => {
      done = true
    })
    resolveFirst({ success: false, code: 'WRITE_ERROR' })
    await vi.advanceTimersByTimeAsync(0)
    expect(persistence.write).toHaveBeenCalledTimes(2)
    expect(persistence.write.mock.calls[1][1].camera.x).toBe(99)
    expect(done).toBe(false)
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'operation=write code=WRITE_ERROR' })
    )
    resolveSecond({ success: true })
    await drain

    persistence.write.mockClear()
    persistence.write.mockResolvedValue({ success: true, data: undefined })
    canvas().setCamera({ x: 5, y: 6, zoom: 1 })
    disconnectSpatial()
    expect(persistence.write).toHaveBeenCalledTimes(1)
    expect(spatial()).toMatchObject({ projects: {}, owners: {}, activeProjectId: null })
    expect(canvas().scope).toBeNull()
    expect(vi.getTimerCount()).toBe(0)

    useTerminalCanvasStore.setState({
      scope: 'p1',
      mode: 'canvas',
      camera: { x: 0, y: 0, zoom: 1 },
      frames: { a: frame(10, 20) },
      selected: []
    })
    canvas().updateFrames({ a: { x: 500 } })
    canvas().setCamera({ x: 1, y: 1, zoom: 1 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(persistence.write).toHaveBeenCalledTimes(1)
    expect(spatial().projects).toEqual({})

    // Repeated connects do not stack subscriptions either.
    await connectAndSettle('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    connectSpatial('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    connectSpatial('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    disconnectSpatial()
    persistence.write.mockClear()
    useTerminalCanvasStore.setState({
      scope: 'p1',
      mode: 'canvas',
      camera: { x: 0, y: 0, zoom: 1 },
      frames: { a: frame(10, 20) },
      selected: []
    })
    canvas().updateFrames({ a: { x: 3 } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(persistence.write).not.toHaveBeenCalled()
    expect(spatial().projects).toEqual({})
  })

  it('processes geometry only on frames changes, avoids sync loops, and never writes per-scope keys', async () => {
    await connectAndSettle('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    persistence.write.mockClear()
    const projectsBefore = clone(spatial().projects)

    canvas().select(['a'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(persistence.write).not.toHaveBeenCalled()

    canvas().setCamera({ x: 7, y: 8, zoom: 1.1 })
    await vi.advanceTimersByTimeAsync(500)
    expect(persistence.write).toHaveBeenCalledTimes(1)
    expect(persistence.write.mock.calls[0][1].camera).toEqual({ x: 7, y: 8, zoom: 1.1 })
    expect(spatial().projects).toEqual(projectsBefore)
    expect(canvas().frames.a).toMatchObject({ x: 16, y: 60 })

    persistence.write.mockClear()
    canvas().updateFrames({ a: { x: 900 } })
    expect(canvas().frames.a.x).toBe(900)
    expect(spatial().projects.p1).toEqual({ x: 884, y: 0, width: 600, height: 396 })
    await vi.advanceTimersByTimeAsync(500)
    expect(persistence.write).toHaveBeenCalledTimes(1)
    for (const [key] of persistence.write.mock.calls) expect(key).toBe(SPATIAL_STORAGE_KEY)
    // Our guarded sync did not queue a second write.
    await vi.advanceTimersByTimeAsync(1000)
    expect(persistence.write).toHaveBeenCalledTimes(1)
  })

  it('never assigns a card across conflicting projects', async () => {
    await connectAndSettle(
      'p1',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-shared'), member('b', 'p2', 'card-shared')]
    )
    expect(spatial().owners).toEqual({ 'card-shared': 'p1' })
    expect(canvas().frames.a).toBeDefined()
    expect(canvas().frames.b).toBeUndefined()

    moveProject('p2', { x: 100, y: 0 })
    await flushSpatialLayout()
    const record = persistence.write.mock.calls.at(-1)?.[1]
    expect(spatial().owners).toEqual({ 'card-shared': 'p1' })
    expect(record.frames['card-shared'].x).toBe(16)
    expect(spatial().projects.p1.x).toBe(0)
  })

  it('gives a new window the measured pane size when its member carries a seed', async () => {
    await connectAndSettle(
      'p1',
      [project('p1')],
      [member('a', 'p1', 'card-a', { seed: { x: 0, y: 0, width: 1280, height: 760, z: 0 } })]
    )
    expect(canvas().frames.a).toMatchObject({ x: 16, y: 60, width: 1280, height: 760 })
    const p1 = spatial().projects.p1
    containsWithChrome(p1, canvas().frames.a)
    expect(p1).toEqual({
      x: 0,
      y: 0,
      width: 1280 + PROJECT_PADDING * 2,
      height: PROJECT_HEADER_HEIGHT + PROJECT_PADDING * 2 + 760
    })
  })

  it('tightens a restored container and re-seeds a legacy default card on load', async () => {
    memoryPersistence({
      [SPATIAL_STORAGE_KEY]: {
        version: 1,
        mode: 'canvas',
        camera: { x: 0, y: 0, zoom: 0.2 },
        projects: { p1: { x: 0, y: 0, width: 3400, height: 1600 } },
        owners: { 'card-a': 'p1' },
        frames: { 'card-a': frame(2400, 900) }
      }
    })
    connectSpatial(
      'p1',
      [project('p1')],
      [member('a', 'p1', 'card-a', { seed: { x: 0, y: 0, width: 1280, height: 760, z: 0 } })]
    )
    await flushSpatialLayout()
    const a = canvas().frames.a
    expect(a).toMatchObject({ x: 2400, y: 900, width: 1280, height: 760 })
    const p1 = spatial().projects.p1
    expect(p1).toEqual({
      x: a.x - PROJECT_PADDING,
      y: a.y - PROJECT_HEADER_HEIGHT - PROJECT_PADDING,
      width: a.width + PROJECT_PADDING * 2,
      height: a.height + PROJECT_HEADER_HEIGHT + PROJECT_PADDING * 2
    })
    containsWithChrome(p1, a)
  })

  it('wraps a restored card that sits outside its container on load', async () => {
    memoryPersistence({
      [SPATIAL_STORAGE_KEY]: {
        version: 1,
        mode: 'canvas',
        camera: { x: 0, y: 0, zoom: 1 },
        projects: { p1: { x: 0, y: 0, width: 600, height: 396 } },
        owners: { 'card-a': 'p1' },
        frames: { 'card-a': frame(900, 60) }
      }
    })
    connectSpatial('p1', [project('p1')], [member('a', 'p1', 'card-a')])
    await flushSpatialLayout()
    expect(spatial().projects.p1).toEqual({ x: 884, y: 0, width: 600, height: 396 })
    expect(canvas().frames.a).toMatchObject({ x: 900, y: 60, width: 480, height: 320 })
    containsWithChrome(spatial().projects.p1, canvas().frames.a)
  })

  it('arranges project containers by the chosen sort key, with pinned projects first', async () => {
    await connectAndSettle(
      'p1',
      [project('p1', { name: 'Zeta' }), project('p2', { name: 'Alpha' })],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    )
    setProjectSort('name')
    arrangeProjects()
    expect(spatial().projects.p2).toMatchObject({ x: 0, y: 0 })
    expect(spatial().projects.p1.x).toBeGreaterThan(0)

    toggleProjectPin('p1')
    arrangeProjects()
    expect(spatial().projects.p1).toMatchObject({ x: 0, y: 0 })
    expect(spatial().projects.p2.x).toBeGreaterThan(0)

    toggleProjectPin('p1')
    arrangeProjects()
    expect(spatial().projects.p2).toMatchObject({ x: 0, y: 0 })
  })

  it('arranges project containers by owned window count', async () => {
    await connectAndSettle(
      'p1',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b'), member('c', 'p2', 'card-c')]
    )
    setProjectSort('count')
    arrangeProjects()
    expect(spatial().projects.p2).toMatchObject({ x: 0, y: 0 })
    expect(spatial().projects.p1.x).toBeGreaterThan(0)
  })

  it('arranges project containers by most recently used project', async () => {
    const projects = [project('p1'), project('p2')]
    const members = [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    await connectAndSettle('p1', projects, members)
    vi.advanceTimersByTime(1000)
    connectSpatial('p2', projects, members)
    await flushSpatialLayout()
    setProjectSort('recent')
    arrangeProjects()
    expect(spatial().projects.p2).toMatchObject({ x: 0, y: 0 })
    expect(spatial().projects.p1.x).toBeGreaterThan(0)
  })

  it('persists the sort key and pinned projects', async () => {
    const data = memoryPersistence()
    await connectAndSettle(
      'p1',
      [project('p1'), project('p2')],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    )
    setProjectSort('count')
    toggleProjectPin('p2')
    await flushSpatialLayout()
    const record = data.get(SPATIAL_STORAGE_KEY) as { sort?: string; pinned?: string[] }
    expect(record.sort).toBe('count')
    expect(record.pinned).toEqual(['p2'])
  })

  it('restores the sort key and pinned projects from disk', async () => {
    memoryPersistence({
      [SPATIAL_STORAGE_KEY]: {
        version: 1,
        mode: 'canvas',
        camera: { x: 0, y: 0, zoom: 1 },
        projects: {
          p1: { x: 0, y: 0, width: PROJECT_DEFAULT_WIDTH, height: PROJECT_DEFAULT_HEIGHT },
          p2: { x: 700, y: 0, width: PROJECT_DEFAULT_WIDTH, height: PROJECT_DEFAULT_HEIGHT }
        },
        owners: { 'card-a': 'p1', 'card-b': 'p2' },
        frames: { 'card-a': frame(16, 60), 'card-b': frame(716, 60) },
        sort: 'name',
        pinned: ['p2']
      }
    })
    connectSpatial(
      'p1',
      [project('p1', { name: 'Zeta' }), project('p2', { name: 'Alpha' })],
      [member('a', 'p1', 'card-a'), member('b', 'p2', 'card-b')]
    )
    await flushSpatialLayout()
    expect(spatial().sortKey).toBe('name')
    expect(spatial().pinned).toEqual(['p2'])
    arrangeProjects()
    expect(spatial().projects.p2).toMatchObject({ x: 0, y: 0 })
    expect(spatial().projects.p1.x).toBeGreaterThan(0)
  })
})
