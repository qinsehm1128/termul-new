/**
 * Infinite-canvas state for the active project scope
 * (.qin-code/docs/analysis/terminal-infinite-canvas.md).
 *
 * One small versioned record per scope (`terminal-canvas/<projectId>`): mode,
 * camera and card frames keyed by the card's stable identity (`canvasId`). A
 * renderer terminal id is remapped on every restore and a PTY id is only a host
 * handle, so neither may key a saved card: a `canvasId` is the only rebind, and
 * a member without one never claims a saved position.
 *
 * Only the active scope retains live members. Writes are debounced here — the
 * persistence API's own debounce queues one resolver per rAF-paced `setCamera`
 * — and the timer is cleared on flush, scope switch and disconnect. Nothing a
 * terminal prints, nor a path, cwd, name or PTY id, reaches the record or the
 * log: boundary failures report an operation and a code only.
 */
import { create } from 'zustand'
import { logFrontendError } from '@/lib/log-api'
import { persistenceApi } from '@/lib/persistence-api'
import {
  type CanvasCamera,
  type CanvasFrame,
  type CanvasMember,
  MAX_CANVAS_ZOOM,
  MIN_CANVAS_ZOOM,
  MIN_FRAME_HEIGHT,
  MIN_FRAME_WIDTH,
  type TerminalCanvasState
} from '@/types/terminal-canvas'

const RECORD_VERSION = 1
const WRITE_DEBOUNCE_MS = 500
const DEFAULT_FRAME_WIDTH = 480
const DEFAULT_FRAME_HEIGHT = 320
const PLACEMENT_STRIDE = 40
const MAX_PLACEMENT_STEPS = 100
/** Live cards first, then saved-but-unclaimed cards; anything past this is dropped. */
const MAX_SAVED_FRAMES = 64
const MAX_FRAME_SIZE = 4096
const MAX_COORDINATE = 1_000_000
const LOG_SOURCE = 'terminal-canvas-store'

interface CanvasRecord {
  version: typeof RECORD_VERSION
  mode: TerminalCanvasState['mode']
  camera: CanvasCamera
  /** Keyed by stable card identity (`canvasId`), never by a renderer terminal id. */
  frames: Record<string, CanvasFrame>
}

const storageKey = (scope: string): string => `terminal-canvas/${scope}`

function defaultCamera(): CanvasCamera {
  return { x: 0, y: 0, zoom: 1 }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !(value in Object.prototype)
  )
}

function coordinate(value: unknown): value is number {
  return isFiniteNumber(value) && Math.abs(value) <= MAX_COORDINATE
}

function frameSize(value: unknown, min: number): value is number {
  return isFiniteNumber(value) && value >= min && value <= MAX_FRAME_SIZE
}

/** Reject pathological dimensions before they can allocate a terminal surface. */
function readFrame(value: unknown): CanvasFrame | null {
  if (!value || typeof value !== 'object') return null
  const { x, y, width, height, z, groupId } = value as Record<string, unknown>
  if (!coordinate(x) || !coordinate(y) || !coordinate(z)) return null
  if (!frameSize(width, MIN_FRAME_WIDTH) || !frameSize(height, MIN_FRAME_HEIGHT)) return null
  const frame: CanvasFrame = { x, y, width, height, z }
  if (validId(groupId)) frame.groupId = groupId
  return frame
}

function readCamera(value: unknown): CanvasCamera | null {
  if (!value || typeof value !== 'object') return null
  const { x, y, zoom } = value as Record<string, unknown>
  if (!coordinate(x) || !coordinate(y) || !isFiniteNumber(zoom) || zoom <= 0) return null
  return { x, y, zoom: Math.max(MIN_CANVAS_ZOOM, Math.min(MAX_CANVAS_ZOOM, zoom)) }
}

/**
 * Decode a stored record, recovering what is valid: a bad frame or camera is
 * dropped on its own, and only a value that is not a record at all yields null.
 */
function decodeRecord(value: unknown): CanvasRecord | null {
  if (!value || typeof value !== 'object') return null
  const data = value as Record<string, unknown>
  if (
    data.version !== RECORD_VERSION ||
    !data.frames ||
    typeof data.frames !== 'object' ||
    Array.isArray(data.frames)
  ) {
    return null
  }
  const frames: Record<string, CanvasFrame> = {}
  let count = 0
  for (const canvasId in data.frames) {
    if (++count > MAX_SAVED_FRAMES) break
    if (!Object.hasOwn(data.frames, canvasId) || !validId(canvasId)) continue
    const parsed = readFrame((data.frames as Record<string, unknown>)[canvasId])
    if (parsed) frames[canvasId] = parsed
  }
  return {
    version: RECORD_VERSION,
    mode: data.mode === 'canvas' ? 'canvas' : 'split',
    camera: readCamera(data.camera) ?? defaultCamera(),
    frames
  }
}

function topZ(frames: Record<string, CanvasFrame>): number {
  let top = -1
  for (const frame of Object.values(frames)) {
    if (frame.z > top) top = frame.z
  }
  return top
}

/** Seed position when valid, else the origin; same position steps aside. */
function placeFrame(
  seed: CanvasFrame | undefined,
  frames: Record<string, CanvasFrame>,
  z: number
): CanvasFrame {
  const base = readFrame(seed) ?? {
    x: 0,
    y: 0,
    width: DEFAULT_FRAME_WIDTH,
    height: DEFAULT_FRAME_HEIGHT,
    z: 0
  }
  let { x, y } = base
  const placed = Object.values(frames)
  for (let step = 0; step < MAX_PLACEMENT_STEPS; step++) {
    const taken = placed.some((frame) => frame.x === x && frame.y === y)
    if (!taken) break
    x += PLACEMENT_STRIDE
    y += PLACEMENT_STRIDE
  }
  return { x, y, width: base.width, height: base.height, z }
}

function applyFramePatch(frame: CanvasFrame, patch: Partial<CanvasFrame>): CanvasFrame {
  const next: CanvasFrame = { ...frame }
  let changed = false
  for (const field of ['x', 'y', 'width', 'height', 'z'] as const) {
    const value = patch[field]
    if (field === 'width' && !frameSize(value, MIN_FRAME_WIDTH)) continue
    if (field === 'height' && !frameSize(value, MIN_FRAME_HEIGHT)) continue
    if (coordinate(value) && value !== next[field]) {
      next[field] = value
      changed = true
    }
  }
  if ('groupId' in patch) {
    const groupId = patch.groupId
    if (groupId === undefined) {
      if ('groupId' in next) {
        delete next.groupId
        changed = true
      }
    } else if (validId(groupId) && groupId !== next.groupId) {
      next.groupId = groupId
      changed = true
    }
  }
  return changed ? next : frame
}

function sameFrames(a: Record<string, CanvasFrame>, b: Record<string, CanvasFrame>): boolean {
  const ids = Object.keys(a)
  return ids.length === Object.keys(b).length && ids.every((id) => b[id] === a[id])
}

function boundedEntries(entries: Iterable<[string, CanvasFrame]>): Map<string, CanvasFrame> {
  const bounded = new Map<string, CanvasFrame>()
  for (const [canvasId, frame] of entries) {
    if (bounded.size >= MAX_SAVED_FRAMES) break
    bounded.set(canvasId, frame)
  }
  return bounded
}

/** Live cards first, then the saved-but-unclaimed ones they would rebind to. */
function savedFrames(
  ids: ReadonlyMap<string, string>,
  unbound: ReadonlyMap<string, CanvasFrame>,
  frames: Record<string, CanvasFrame>
): Record<string, CanvasFrame> {
  const saved = new Map<string, CanvasFrame>()
  for (const [id, canvasId] of ids) {
    if (saved.size >= MAX_SAVED_FRAMES) break
    const frame = frames[id]
    if (frame) saved.set(canvasId, frame)
  }
  for (const [canvasId, frame] of unbound) {
    if (saved.size >= MAX_SAVED_FRAMES) break
    if (!saved.has(canvasId)) saved.set(canvasId, frame)
  }
  return Object.fromEntries(saved)
}

function buildRecord(): CanvasRecord {
  const { mode, camera, frames } = useTerminalCanvasStore.getState()
  return {
    version: RECORD_VERSION,
    mode,
    camera,
    frames: savedFrames(canvasIdById, unboundFrames, frames)
  }
}

/** Boundary log: an operation and a code, never the error text (paths, claims). */
function warn(operation: 'load' | 'write', code: string): void {
  const safeCode = /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'PERSISTENCE_FAILED'
  void logFrontendError({
    level: 'warn',
    source: LOG_SOURCE,
    message: `operation=${operation} code=${safeCode}`
  })
}

function clearWriteTimer(): void {
  if (writeTimer !== null) {
    clearTimeout(writeTimer)
    writeTimer = null
  }
}

function scheduleWrite(): void {
  if (!hydrated || useTerminalCanvasStore.getState().scope === null) return
  clearWriteTimer()
  writeTimer = setTimeout(() => {
    writeTimer = null
    void writeNow()
  }, WRITE_DEBOUNCE_MS)
}

// One in-flight write, one replaceable snapshot per waiting project. At the
// limit, delay the next hydration instead of dropping another project's edits.
const MAX_QUEUED_SCOPES = 32
const queuedWrites = new Map<string, CanvasRecord>()
let writing: { scope: string; record: CanvasRecord } | null = null
let draining: Promise<void> | null = null

async function persist(scope: string, record: CanvasRecord): Promise<void> {
  try {
    const result = await persistenceApi.write(storageKey(scope), record)
    if (!result.success) warn('write', result.code)
  } catch {
    warn('write', 'WRITE_ERROR')
  }
}

async function drainWrites(): Promise<void> {
  for (const [scope, record] of queuedWrites) {
    queuedWrites.delete(scope)
    writing = { scope, record }
    await persist(scope, record)
  }
  writing = null
  draining = null
}

function writeNow(): Promise<void> {
  const scope = useTerminalCanvasStore.getState().scope
  if (hydrated && scope !== null) {
    const record = buildRecord()
    const current = writing?.scope === scope ? writing.record : null
    if (
      current &&
      current.mode === record.mode &&
      current.camera === record.camera &&
      sameFrames(current.frames, record.frames)
    ) {
      queuedWrites.delete(scope)
    } else {
      queuedWrites.set(scope, record)
      draining ??= drainWrites()
    }
  }
  return draining ?? Promise.resolve()
}

/** Exit barrier: do not overwrite a still-loading scope with its defaults. */
export function flushTerminalCanvas(): Promise<void> {
  if (loading) {
    loading.flushRequested = true
    return loading.ready
  }
  clearWriteTimer()
  return writeNow()
}

function dedupeMembers(members: readonly CanvasMember[]): CanvasMember[] {
  const seen = new Set<string>()
  return members.filter((member) => {
    if (!validId(member.id) || seen.has(member.id)) return false
    seen.add(member.id)
    return true
  })
}

/**
 * Bring the live member list and the saved cards together under the current
 * scope. An empty list is a transient state (restore or adoption mid-flight)
 * and changes nothing. A card claims a saved position by `canvasId` only; a new
 * card is placed from its seed when the canvas is active, and otherwise waits
 * for the first canvas entry so it gets the latest split-layout seed.
 */
function reconcile(members: readonly CanvasMember[]): void {
  if (members.length === 0) return
  const state = useTerminalCanvasStore.getState()
  const available = new Map(unboundFrames)
  for (const [id, canvasId] of canvasIdById) {
    const frame = state.frames[id]
    if (frame && !available.has(canvasId)) available.set(canvasId, frame)
  }

  const frames: Record<string, CanvasFrame> = {}
  const canvasIds = new Map<string, string>()
  let z = topZ(state.frames) + 1
  for (const member of members) {
    const canvasId = validId(member.canvasId) ? member.canvasId : undefined
    const existing = state.frames[member.id]
    let frame = existing
    if (canvasId !== undefined && available.has(canvasId)) {
      // Claim the saved position when the card is new or its identity arrived late.
      if (!existing || canvasIdById.get(member.id) !== canvasId) {
        frame = available.get(canvasId) ?? existing
      }
      available.delete(canvasId)
    }
    if (!frame) {
      if (state.mode !== 'canvas') continue
      frame = placeFrame(member.seed, frames, z)
      z += 1
    }
    frames[member.id] = frame
    if (canvasId !== undefined) canvasIds.set(member.id, canvasId)
  }

  const before = savedFrames(canvasIdById, unboundFrames, state.frames)
  const after = savedFrames(canvasIds, available, frames)
  canvasIdById = canvasIds
  unboundFrames = boundedEntries(available)
  if (!sameFrames(state.frames, frames)) {
    useTerminalCanvasStore.setState({
      frames,
      selected: state.selected.filter((id) => id in frames)
    })
  }
  if (!sameFrames(before, after)) scheduleWrite()
}

interface LoadingScope {
  ready: Promise<void>
  flushRequested?: boolean
  mode?: TerminalCanvasState['mode']
  camera?: CanvasCamera
  closed: Set<string>
}

// Share one waiter even if the user switches projects repeatedly during a stall.
let deferredLoad: Promise<void> | null = null

function startLoad(scope: string, pending: LoadingScope): Promise<void> {
  if (
    !draining ||
    (writing?.scope !== scope && !queuedWrites.has(scope) && queuedWrites.size < MAX_QUEUED_SCOPES)
  ) {
    return loadScope(scope, pending)
  }
  deferredLoad ??= draining.then(() => {
    const resume = loading?.ready === deferredLoad
    deferredLoad = null
    const active = useTerminalCanvasStore.getState().scope
    if (resume && loading && active !== null) return loadScope(active, loading)
  })
  return deferredLoad
}

async function loadScope(scope: string, pending: LoadingScope): Promise<void> {
  let record: CanvasRecord | null = null
  try {
    const result = await persistenceApi.read<unknown>(storageKey(scope))
    if (loading !== pending) return
    if (result.success) {
      record = decodeRecord(result.data)
      if (!record) warn('load', 'CORRUPT_RECORD')
    } else if (result.code !== 'KEY_NOT_FOUND') {
      warn('load', result.code)
    }
  } catch {
    warn('load', 'READ_ERROR')
  }
  if (loading !== pending) return
  loading = null
  unboundFrames = boundedEntries(Object.entries(record?.frames ?? {}))
  for (const id of pending.closed) unboundFrames.delete(id)
  hydrated = true
  if (record) {
    useTerminalCanvasStore.setState({
      mode: pending.mode ?? record.mode,
      camera: pending.camera ?? record.camera
    })
  }
  reconcile(latestMembers)
  if (pending.flushRequested) return flushTerminalCanvas()
  if (pending.mode || pending.camera || pending.closed.size) scheduleWrite()
}

// A single list serves both pending hydration and the latest split-layout seed.
let loading: LoadingScope | null = null
let hydrated = false
let latestMembers: readonly CanvasMember[] = []
let canvasIdById: ReadonlyMap<string, string> = new Map()
let unboundFrames = new Map<string, CanvasFrame>()
let writeTimer: ReturnType<typeof setTimeout> | null = null

export const useTerminalCanvasStore = create<TerminalCanvasState>((set, get) => ({
  scope: null,
  mode: 'split',
  camera: defaultCamera(),
  frames: {},
  selected: [],

  connect: (scope, members) => {
    const list = dedupeMembers(members)
    if (scope === get().scope) {
      if (list.length) latestMembers = list
      if (hydrated) reconcile(list)
      return
    }
    clearWriteTimer()
    void writeNow()
    hydrated = false
    canvasIdById = new Map()
    unboundFrames = new Map()
    latestMembers = list
    const pending: LoadingScope = { ready: Promise.resolve(), closed: new Set() }
    loading = pending
    set({ scope, mode: 'split', camera: defaultCamera(), frames: {}, selected: [] })
    pending.ready = startLoad(scope, pending)
    return pending.ready
  },

  disconnect: () => {
    // Flush first: the record is captured synchronously, before memory goes.
    clearWriteTimer()
    void writeNow()
    resetTerminalCanvasStore()
  },

  setMode: (mode) => {
    if (mode !== 'canvas' && mode !== 'split') return
    if (loading) loading.mode = mode
    if (get().mode === mode) return
    set({ mode })
    if (hydrated && mode === 'canvas') reconcile(latestMembers)
    scheduleWrite()
  },

  setCamera: (camera) => {
    const parsed = readCamera(camera)
    if (!parsed) return
    if (loading) loading.camera = parsed
    const current = get().camera
    if (parsed.x === current.x && parsed.y === current.y && parsed.zoom === current.zoom) return
    set({ camera: parsed })
    scheduleWrite()
  },

  updateFrames: (patches) => {
    const state = get()
    let frames = state.frames
    for (const [id, patch] of Object.entries(patches)) {
      if (!Object.hasOwn(frames, id) || !patch || typeof patch !== 'object') continue
      const current = frames[id]
      const next = applyFramePatch(current, patch)
      if (next === current) continue
      if (frames === state.frames) frames = { ...state.frames }
      frames[id] = next
    }
    if (frames === state.frames) return
    set({ frames })
    scheduleWrite()
  },

  select: (ids) =>
    set((state) => ({
      selected: [...new Set(ids.filter((id) => Object.hasOwn(state.frames, id)))]
    })),

  raise: (id) => {
    const state = get()
    if (!Object.hasOwn(state.frames, id)) return
    const frame = state.frames[id]
    const top = topZ(state.frames)
    if (frame.z === top) return
    set({ frames: { ...state.frames, [id]: { ...frame, z: top + 1 } } })
    scheduleWrite()
  },

  flush: flushTerminalCanvas
}))

/** Only called after the owner confirms the last terminal was closed. */
export function clearClosedCanvasMembers(scope: string): void {
  const state = useTerminalCanvasStore.getState()
  if (state.scope !== scope || !latestMembers.length) return
  if (loading) {
    for (const { canvasId } of latestMembers) {
      if (loading.closed.size >= MAX_SAVED_FRAMES) break
      if (validId(canvasId)) loading.closed.add(canvasId)
    }
  }
  latestMembers = []
  canvasIdById = new Map()
  useTerminalCanvasStore.setState({ frames: {}, selected: [] })
  scheduleWrite()
}

/** Forget everything without writing (tests, or a host that never mounted). */
export function resetTerminalCanvasStore(): void {
  clearWriteTimer()
  loading = null
  hydrated = false
  latestMembers = []
  canvasIdById = new Map()
  unboundFrames = new Map()
  useTerminalCanvasStore.setState({
    scope: null,
    mode: 'split',
    camera: defaultCamera(),
    frames: {},
    selected: []
  })
}
