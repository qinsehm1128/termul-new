/**
 * Project containers on the global infinite canvas.
 *
 * The terminal-canvas-store stays the single store for camera, mode and the
 * active project's live frames (world coordinates keyed by renderer id). The
 * spatial layout store keeps the project containers and card ownership, and
 * mirrors the active project's live members into the terminal store. All
 * projects, owners and member frames are persisted under one global key that
 * still starts with `terminal-canvas/`, so the per-browser storage routing in
 * web-persistence-api applies while switching the active project never resets
 * or overwrites the canvas.
 *
 * Only stable identifiers and geometry reach storage: no project name, color,
 * file path, cwd, terminal content or PTY id.
 */
import { create } from 'zustand'
import { logFrontendError } from '@/lib/log-api'
import { persistenceApi } from '@/lib/persistence-api'
import type {
  ProjectFrame,
  SpatialLayout,
  SpatialMember,
  SpatialPoint,
  SpatialProject,
  SpatialSortKey
} from '@/types/spatial-canvas'
import {
  type CanvasCamera,
  type CanvasFrame,
  MAX_CANVAS_ZOOM,
  MIN_CANVAS_ZOOM,
  MIN_FRAME_HEIGHT,
  MIN_FRAME_WIDTH,
  type TerminalCanvasState
} from '@/types/terminal-canvas'
import { resetTerminalCanvasStore, useTerminalCanvasStore } from './terminal-canvas-store'

export const SPATIAL_STORAGE_KEY = 'terminal-canvas/spatial-layout'
export const PROJECT_HEADER_HEIGHT = 44
export const PROJECT_PADDING = 16
export const PROJECT_DEFAULT_WIDTH = 600
export const PROJECT_DEFAULT_HEIGHT = 380

const RECORD_VERSION = 1
const WRITE_DEBOUNCE_MS = 500
const DEFAULT_FRAME_WIDTH = 480
const DEFAULT_FRAME_HEIGHT = 320
const MEMBER_GAP = 16
const PROJECT_GAP = 24
const MEMBER_COLUMNS = 2
const PROJECT_COLUMNS = 2
const MAX_PLACEMENT_ROWS = 200
const MAX_PROJECTS = 64
const MAX_MEMBER_FRAMES = 256
const MAX_LEGACY_PROJECTS = 32
const MAX_COORDINATE = 1_000_000
const MAX_PROJECT_COORDINATE = 2_000_000
const MAX_FRAME_SIZE = 4096
const MAX_PROJECT_SIZE = 200_000
const MIN_PROJECT_WIDTH = 320
const MIN_PROJECT_HEIGHT = 200
const MAX_OVERLAP_PASSES = 128
const LOG_SOURCE = 'spatial-layout-store'

interface SpatialRecord {
  version: typeof RECORD_VERSION
  mode: TerminalCanvasState['mode']
  camera: CanvasCamera
  projects: Record<string, ProjectFrame>
  owners: Record<string, string>
  frames: Record<string, CanvasFrame>
  sort: SpatialSortKey
  pinned: string[]
  recent: Record<string, number>
}

interface LegacyRecord {
  version: typeof RECORD_VERSION
  mode: TerminalCanvasState['mode']
  camera: CanvasCamera
  frames: Record<string, CanvasFrame>
}

interface NormalizedMember {
  rendererId: string
  cardId: string
  projectId: string
  seed?: CanvasFrame
}

interface MemberBinding {
  rendererId: string
  cardId: string
  projectId: string
}

interface LayoutWork {
  projects: Record<string, ProjectFrame>
  owners: Record<string, string>
  frames: Map<string, CanvasFrame>
}

interface LoadingState {
  token: number
  ready: Promise<void>
  flushRequested: boolean
}

interface SpatialLayoutStoreState extends SpatialLayout {
  activeProjectId: string | null
  sortKey: SpatialSortKey
  pinned: string[]
}

const SORT_KEYS: readonly SpatialSortKey[] = ['manual', 'name', 'recent', 'count']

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

function projectCoordinate(value: unknown): value is number {
  return isFiniteNumber(value) && Math.abs(value) <= MAX_PROJECT_COORDINATE
}

function frameSize(value: unknown, min: number): value is number {
  return isFiniteNumber(value) && value >= min && value <= MAX_FRAME_SIZE
}

function projectSize(value: unknown, min: number): value is number {
  return isFiniteNumber(value) && value >= min && value <= MAX_PROJECT_SIZE
}

function readFrame(value: unknown): CanvasFrame | null {
  if (!value || typeof value !== 'object') return null
  const { x, y, width, height, z, groupId } = value as Record<string, unknown>
  if (!coordinate(x) || !coordinate(y) || !coordinate(z)) return null
  if (!frameSize(width, MIN_FRAME_WIDTH) || !frameSize(height, MIN_FRAME_HEIGHT)) return null
  const frame: CanvasFrame = { x, y, width, height, z }
  if (validId(groupId)) frame.groupId = groupId
  return frame
}

function readProjectFrame(value: unknown): ProjectFrame | null {
  if (!value || typeof value !== 'object') return null
  const { x, y, width, height } = value as Record<string, unknown>
  if (!projectCoordinate(x) || !projectCoordinate(y)) return null
  if (!projectSize(width, MIN_PROJECT_WIDTH) || !projectSize(height, MIN_PROJECT_HEIGHT))
    return null
  return { x, y, width, height }
}

function readCamera(value: unknown): CanvasCamera | null {
  if (!value || typeof value !== 'object') return null
  const { x, y, zoom } = value as Record<string, unknown>
  if (!coordinate(x) || !coordinate(y) || !isFiniteNumber(zoom) || zoom <= 0) return null
  return { x, y, zoom: Math.max(MIN_CANVAS_ZOOM, Math.min(MAX_CANVAS_ZOOM, zoom)) }
}

function sameProjectFrame(a: ProjectFrame | undefined, b: ProjectFrame | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function frameValuesEqual(a: CanvasFrame | undefined, b: CanvasFrame | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height) return false
  if (a.z !== b.z || a.groupId !== b.groupId) return false
  return Object.hasOwn(a, 'groupId') === Object.hasOwn(b, 'groupId')
}

function cameraEqual(a: CanvasCamera, b: CanvasCamera): boolean {
  return a.x === b.x && a.y === b.y && a.zoom === b.zoom
}

function sameProjects(a: Record<string, ProjectFrame>, b: Record<string, ProjectFrame>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => Object.hasOwn(b, key) && sameProjectFrame(a[key], b[key]))
}

function sameOwners(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => Object.hasOwn(b, key) && b[key] === a[key])
}

function sameFrameRecord(a: Record<string, CanvasFrame>, b: Record<string, CanvasFrame>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => Object.hasOwn(b, key) && frameValuesEqual(a[key], b[key]))
}

function sameFrameMap(a: Map<string, CanvasFrame>, b: Map<string, CanvasFrame>): boolean {
  if (a.size !== b.size) return false
  for (const [key, frame] of a) {
    if (!frameValuesEqual(frame, b.get(key))) return false
  }
  return true
}

function sameStringArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function readSortKey(value: unknown): SpatialSortKey | undefined {
  return SORT_KEYS.includes(value as SpatialSortKey) ? (value as SpatialSortKey) : undefined
}

function readPinned(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const pinned: string[] = []
  for (const entry of value) {
    if (pinned.length >= MAX_PROJECTS) break
    if (validId(entry) && !pinned.includes(entry)) pinned.push(entry)
  }
  return pinned
}

function readRecent(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const recent: Record<string, number> = {}
  let count = 0
  for (const projectId of Object.keys(value)) {
    if (++count > MAX_PROJECTS) break
    if (!validId(projectId)) continue
    const at = (value as Record<string, unknown>)[projectId]
    if (isFiniteNumber(at) && at > 0) recent[projectId] = at
  }
  return recent
}

function sameRecent(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key] === b[key])
}

function recordsEqual(a: SpatialRecord, b: SpatialRecord): boolean {
  if (a.version !== b.version || a.mode !== b.mode || !cameraEqual(a.camera, b.camera)) {
    return false
  }
  return (
    a.sort === b.sort &&
    sameStringArray(a.pinned, b.pinned) &&
    sameRecent(a.recent, b.recent) &&
    sameProjects(a.projects, b.projects) &&
    sameOwners(a.owners, b.owners) &&
    sameFrameRecord(a.frames, b.frames)
  )
}

function decodeSpatialRecord(value: unknown): SpatialRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const data = value as Record<string, unknown>
  if (data.version !== RECORD_VERSION) return null
  const projects: Record<string, ProjectFrame> = {}
  if (data.projects && typeof data.projects === 'object' && !Array.isArray(data.projects)) {
    let count = 0
    for (const projectId of Object.keys(data.projects)) {
      if (++count > MAX_PROJECTS) break
      if (!validId(projectId)) continue
      const parsed = readProjectFrame((data.projects as Record<string, unknown>)[projectId])
      if (parsed) projects[projectId] = parsed
    }
  }
  const owners: Record<string, string> = {}
  if (data.owners && typeof data.owners === 'object' && !Array.isArray(data.owners)) {
    let count = 0
    for (const cardId of Object.keys(data.owners)) {
      if (++count > MAX_MEMBER_FRAMES) break
      if (!validId(cardId)) continue
      const projectId = (data.owners as Record<string, unknown>)[cardId]
      if (!validId(projectId) || !Object.hasOwn(projects, projectId)) continue
      owners[cardId] = projectId
    }
  }
  const frames: Record<string, CanvasFrame> = {}
  if (data.frames && typeof data.frames === 'object' && !Array.isArray(data.frames)) {
    let count = 0
    for (const cardId of Object.keys(data.frames)) {
      if (++count > MAX_MEMBER_FRAMES) break
      if (!validId(cardId) || !Object.hasOwn(owners, cardId)) continue
      const parsed = readFrame((data.frames as Record<string, unknown>)[cardId])
      if (parsed) frames[cardId] = parsed
    }
  }
  // Drop owners whose frame failed validation or was missing.
  for (const cardId of Object.keys(owners)) {
    if (!Object.hasOwn(frames, cardId)) delete owners[cardId]
  }
  return {
    version: RECORD_VERSION,
    mode: data.mode === 'canvas' ? 'canvas' : 'split',
    camera: readCamera(data.camera) ?? defaultCamera(),
    projects,
    owners,
    frames,
    sort: readSortKey(data.sort) ?? 'manual',
    pinned: readPinned(data.pinned) ?? [],
    recent: readRecent(data.recent) ?? {}
  }
}

function decodeLegacyRecord(value: unknown): LegacyRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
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
  for (const cardId of Object.keys(data.frames)) {
    if (++count > MAX_MEMBER_FRAMES) break
    if (!validId(cardId)) continue
    const parsed = readFrame((data.frames as Record<string, unknown>)[cardId])
    if (parsed) frames[cardId] = parsed
  }
  return {
    version: RECORD_VERSION,
    mode: data.mode === 'canvas' ? 'canvas' : 'split',
    camera: readCamera(data.camera) ?? defaultCamera(),
    frames
  }
}

/** Boundary log: an operation and a code, never error text (paths, claims). */
function warn(operation: 'load' | 'write', code: string): void {
  const safeCode = /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'PERSISTENCE_FAILED'
  void logFrontendError({
    level: 'warn',
    source: LOG_SOURCE,
    message: `operation=${operation} code=${safeCode}`
  })
}

export const useSpatialLayoutStore = create<SpatialLayoutStoreState>(() => ({
  projects: {},
  owners: {},
  activeProjectId: null,
  sortKey: 'manual',
  pinned: []
}))

// Connection-scoped state.
let connected = false
let hydrated = false
let session = 0
let activeProjectId: string | null = null
let loading: LoadingState | null = null
let unsubscribeCanvas: (() => void) | null = null
let applying = false
let projectOrder: string[] = []
let projectNames: Map<string, string> = new Map()
let recentProjects: Record<string, number> = {}
let recentActiveId: string | null = null
let localSortTouched = false
let membersByRenderer: Map<string, MemberBinding> = new Map()
let liveCards: Map<string, string> = new Map()
let memberFrames: Map<string, CanvasFrame> = new Map()
let localModeIntent: TerminalCanvasState['mode'] | undefined
let localCameraIntent: CanvasCamera | undefined
let localTouchedFrames: Set<string> = new Set()
let localTouchedProjects: Set<string> = new Set()
let locallyRemovedCards: Set<string> = new Set()

// Persistence queue: one debounce timer, one queued snapshot and one in-flight write.
let writeTimer: ReturnType<typeof setTimeout> | null = null
let queuedRecord: SpatialRecord | null = null
let activeWrite: Promise<void> | null = null

function clearWriteTimer(): void {
  if (writeTimer !== null) {
    clearTimeout(writeTimer)
    writeTimer = null
  }
}

async function persistRecord(record: SpatialRecord): Promise<void> {
  try {
    const result = await persistenceApi.write(SPATIAL_STORAGE_KEY, record)
    if (!result.success) warn('write', result.code)
  } catch {
    warn('write', 'WRITE_ERROR')
  }
}

function enqueueRecord(record: SpatialRecord): Promise<void> {
  queuedRecord = record
  if (activeWrite) return activeWrite
  activeWrite = (async () => {
    try {
      while (queuedRecord) {
        const next = queuedRecord
        queuedRecord = null
        await persistRecord(next)
      }
    } finally {
      activeWrite = null
    }
  })()
  return activeWrite
}

function buildRecord(): SpatialRecord {
  const canvas = useTerminalCanvasStore.getState()
  const spatial = useSpatialLayoutStore.getState()
  const mergedFrames = new Map(memberFrames)
  for (const [rendererId, binding] of membersByRenderer) {
    const live = canvas.frames[rendererId]
    if (live) mergedFrames.set(binding.cardId, live)
  }
  const projects: Record<string, ProjectFrame> = {}
  let projectCount = 0
  for (const projectId of Object.keys(spatial.projects)) {
    if (++projectCount > MAX_PROJECTS) break
    if (!validId(projectId)) continue
    const parsed = readProjectFrame(spatial.projects[projectId])
    if (parsed) projects[projectId] = parsed
  }
  const owners: Record<string, string> = {}
  const frames: Record<string, CanvasFrame> = {}
  const order: string[] = []
  const seen = new Set<string>()
  for (const binding of membersByRenderer.values()) {
    if (seen.has(binding.cardId)) continue
    seen.add(binding.cardId)
    order.push(binding.cardId)
  }
  for (const cardId of memberFrames.keys()) {
    if (seen.has(cardId)) continue
    seen.add(cardId)
    order.push(cardId)
  }
  for (const cardId of order) {
    if (Object.keys(frames).length >= MAX_MEMBER_FRAMES) break
    if (!validId(cardId)) continue
    const projectId = spatial.owners[cardId]
    if (!validId(projectId) || !Object.hasOwn(projects, projectId)) continue
    const frame = mergedFrames.get(cardId)
    if (!frame) continue
    const parsed = readFrame(frame)
    if (!parsed) continue
    owners[cardId] = projectId
    frames[cardId] = parsed
  }
  return {
    version: RECORD_VERSION,
    mode: canvas.mode === 'canvas' ? 'canvas' : 'split',
    camera: readCamera(canvas.camera) ?? defaultCamera(),
    projects,
    owners,
    frames,
    sort: spatial.sortKey,
    pinned: spatial.pinned,
    recent: { ...recentProjects }
  }
}

function scheduleWrite(): void {
  if (!hydrated || activeProjectId === null) return
  clearWriteTimer()
  writeTimer = setTimeout(() => {
    writeTimer = null
    if (!hydrated || activeProjectId === null) return
    void enqueueRecord(buildRecord())
  }, WRITE_DEBOUNCE_MS)
}

export function flushSpatialLayout(): Promise<void> {
  if (loading) {
    loading.flushRequested = true
    return loading.ready
  }
  clearWriteTimer()
  if (!hydrated || activeProjectId === null) return activeWrite ?? Promise.resolve()
  return enqueueRecord(buildRecord())
}

// ---------------------------------------------------------------------------
// Geometry helpers (all positions are world coordinates).
// ---------------------------------------------------------------------------

function overlaps(
  a: SpatialPoint & { width: number; height: number },
  b: SpatialPoint & { width: number; height: number }
): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

function contentOrigin(project: ProjectFrame): SpatialPoint {
  return { x: project.x + PROJECT_PADDING, y: project.y + PROJECT_HEADER_HEIGHT + PROJECT_PADDING }
}

function fitProject(project: ProjectFrame, frames: CanvasFrame[]): ProjectFrame {
  let left = project.x
  let top = project.y
  let right = project.x + project.width
  let bottom = project.y + project.height
  for (const frame of frames) {
    left = Math.min(left, frame.x - PROJECT_PADDING)
    top = Math.min(top, frame.y - PROJECT_HEADER_HEIGHT - PROJECT_PADDING)
    right = Math.max(right, frame.x + frame.width + PROJECT_PADDING)
    bottom = Math.max(bottom, frame.y + frame.height + PROJECT_PADDING)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

function validProjectFrame(frame: ProjectFrame): boolean {
  return (
    projectCoordinate(frame.x) &&
    projectCoordinate(frame.y) &&
    projectSize(frame.width, MIN_PROJECT_WIDTH) &&
    projectSize(frame.height, MIN_PROJECT_HEIGHT)
  )
}

function topZ(frames: Iterable<CanvasFrame>): number {
  let top = -1
  for (const frame of frames) {
    if (frame.z > top) top = frame.z
  }
  return top
}

function copyProjects(source: Record<string, ProjectFrame>): Record<string, ProjectFrame> {
  const out: Record<string, ProjectFrame> = {}
  for (const key of Object.keys(source)) {
    if (validId(key)) out[key] = source[key]
  }
  return out
}

function copyOwners(source: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of Object.keys(source)) {
    if (validId(key) && validId(source[key])) out[key] = source[key]
  }
  return out
}

function currentWork(): LayoutWork {
  const state = useSpatialLayoutStore.getState()
  return {
    projects: copyProjects(state.projects),
    owners: copyOwners(state.owners),
    frames: new Map(memberFrames)
  }
}

function markLocalDiff(before: LayoutWork, after: LayoutWork): void {
  if (hydrated) return
  for (const projectId of Object.keys(after.projects)) {
    if (!sameProjectFrame(before.projects[projectId], after.projects[projectId])) {
      localTouchedProjects.add(projectId)
    }
  }
  for (const [cardId, frame] of after.frames) {
    if (!frameValuesEqual(before.frames.get(cardId), frame)) {
      localTouchedFrames.add(cardId)
    }
  }
}

function activeFramesFromWork(work: LayoutWork): Record<string, CanvasFrame> {
  const frames: Record<string, CanvasFrame> = {}
  for (const [rendererId, binding] of membersByRenderer) {
    const frame = work.frames.get(binding.cardId)
    if (frame) frames[rendererId] = frame
  }
  return frames
}

function setCanvasState(partial: Partial<TerminalCanvasState>): void {
  applying = true
  try {
    useTerminalCanvasStore.setState(partial)
  } finally {
    applying = false
  }
}

function commitWork(work: LayoutWork, options: { write?: boolean } = {}): boolean {
  const spatial = useSpatialLayoutStore.getState()
  const projectsChanged = !sameProjects(spatial.projects, work.projects)
  const ownersChanged = !sameOwners(spatial.owners, work.owners)
  if (projectsChanged || ownersChanged) {
    useSpatialLayoutStore.setState({
      projects: projectsChanged ? work.projects : spatial.projects,
      owners: ownersChanged ? work.owners : spatial.owners
    })
  }

  const framesChanged = !sameFrameMap(memberFrames, work.frames)
  if (framesChanged) memberFrames = work.frames

  const nextActiveFrames = activeFramesFromWork(work)
  const canvas = useTerminalCanvasStore.getState()
  const activeChanged = !sameFrameRecord(canvas.frames, nextActiveFrames)
  if (activeChanged) {
    const nextSelected = canvas.selected.filter((id) => Object.hasOwn(nextActiveFrames, id))
    setCanvasState({ frames: nextActiveFrames, selected: nextSelected })
  }

  const changed = projectsChanged || ownersChanged || framesChanged || activeChanged
  if (options.write && changed) scheduleWrite()
  return changed
}

function translateProjectInWork(
  work: LayoutWork,
  projectId: string,
  dx: number,
  dy: number
): boolean {
  const project = work.projects[projectId]
  if (!project) return false
  const nextX = project.x + dx
  const nextY = project.y + dy
  if (!projectCoordinate(nextX) || !projectCoordinate(nextY)) return false
  const owned: Array<[string, CanvasFrame]> = []
  for (const [cardId, owner] of Object.entries(work.owners)) {
    if (owner !== projectId) continue
    const frame = work.frames.get(cardId)
    if (!frame) continue
    const nx = frame.x + dx
    const ny = frame.y + dy
    if (!coordinate(nx) || !coordinate(ny)) return false
    owned.push([cardId, frame])
  }
  work.projects[projectId] = { ...project, x: nextX, y: nextY }
  for (const [cardId, frame] of owned) {
    work.frames.set(cardId, { ...frame, x: frame.x + dx, y: frame.y + dy })
  }
  return true
}

function separationCandidates(
  target: ProjectFrame,
  other: ProjectFrame
): Array<{ x: number; y: number }> {
  return [
    { x: other.x + other.width + PROJECT_GAP - target.x, y: 0 },
    { x: other.x - PROJECT_GAP - (target.x + target.width), y: 0 },
    { x: 0, y: other.y + other.height + PROJECT_GAP - target.y },
    { x: 0, y: other.y - PROJECT_GAP - (target.y + target.height) }
  ].sort((a, b) => Math.abs(a.x) + Math.abs(a.y) - (Math.abs(b.x) + Math.abs(b.y)))
}

function pushProjectApart(work: LayoutWork, targetId: string, otherId: string): boolean {
  const target = work.projects[targetId]
  const other = work.projects[otherId]
  if (!target || !other) return false
  for (const delta of separationCandidates(target, other)) {
    if (translateProjectInWork(work, targetId, delta.x, delta.y)) return true
  }
  return false
}

/**
 * Push pushed projects away from fixed projects with the smallest displacement.
 * Pre-existing overlaps that do not involve a seeded project are left alone.
 */
function resolveOverlaps(work: LayoutWork, fixedIds: ReadonlySet<string>): boolean {
  const active = new Set(fixedIds)
  let changed = false
  for (let pass = 0; pass < MAX_OVERLAP_PASSES; pass++) {
    let moved = false
    const ids = Object.keys(work.projects)
    outer: for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const aId = ids[i]
        const bId = ids[j]
        if (!active.has(aId) && !active.has(bId)) continue
        const a = work.projects[aId]
        const b = work.projects[bId]
        if (!a || !b || !overlaps(a, b)) continue
        const fixedA = fixedIds.has(aId)
        const fixedB = fixedIds.has(bId)
        let targetId: string
        let otherId: string
        if (fixedA && !fixedB) {
          targetId = bId
          otherId = aId
        } else if (fixedB && !fixedA) {
          targetId = aId
          otherId = bId
        } else {
          targetId = bId
          otherId = aId
        }
        let didMove = pushProjectApart(work, targetId, otherId)
        let movedId = targetId
        if (!didMove) {
          didMove = pushProjectApart(work, otherId, targetId)
          movedId = otherId
        }
        if (didMove) {
          active.add(movedId)
          changed = true
          moved = true
          break outer
        }
      }
    }
    if (!moved) break
  }
  return changed
}

function expandProjectToFitOwned(work: LayoutWork, projectId: string): boolean {
  const project = work.projects[projectId]
  if (!project) return false
  const owned: CanvasFrame[] = []
  for (const [cardId, owner] of Object.entries(work.owners)) {
    if (owner !== projectId) continue
    const frame = work.frames.get(cardId)
    if (frame) owned.push(frame)
  }
  if (!owned.length) return false
  const fitted = fitProject(project, owned)
  if (!validProjectFrame(fitted)) return false
  if (sameProjectFrame(project, fitted)) return false
  work.projects[projectId] = fitted
  return true
}

/**
 * Wrap a container tightly around its own cards: header, padding and the
 * default minimum size. A card moved, resized or dragged past the border grows
 * or shrinks its own container; no other project is moved to make room.
 */
function hugProjectToOwned(work: LayoutWork, projectId: string): boolean {
  const project = work.projects[projectId]
  if (!project) return false
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  let owned = 0
  for (const [cardId, owner] of Object.entries(work.owners)) {
    if (owner !== projectId) continue
    const frame = work.frames.get(cardId)
    if (!frame) continue
    owned++
    left = Math.min(left, frame.x - PROJECT_PADDING)
    top = Math.min(top, frame.y - PROJECT_HEADER_HEIGHT - PROJECT_PADDING)
    right = Math.max(right, frame.x + frame.width + PROJECT_PADDING)
    bottom = Math.max(bottom, frame.y + frame.height + PROJECT_PADDING)
  }
  if (!owned) return false
  const fitted: ProjectFrame = {
    x: left,
    y: top,
    width: Math.max(PROJECT_DEFAULT_WIDTH, right - left),
    height: Math.max(PROJECT_DEFAULT_HEIGHT, bottom - top)
  }
  if (!validProjectFrame(fitted) || sameProjectFrame(project, fitted)) return false
  work.projects[projectId] = fitted
  return true
}

/**
 * The first global-canvas build could only write the unseeded default size for
 * cards that were never resized. A restored card that still has that exact
 * size inherits its member's measured pane size instead.
 */
function reseedLegacyCards(work: LayoutWork, projectId: string): boolean {
  let changed = false
  for (const [cardId, owner] of Object.entries(work.owners)) {
    if (owner !== projectId) continue
    const frame = work.frames.get(cardId)
    if (!frame) continue
    if (frame.width !== DEFAULT_FRAME_WIDTH || frame.height !== DEFAULT_FRAME_HEIGHT) continue
    const seed = memberSeeds.get(cardId)
    if (!seed || (seed.width === frame.width && seed.height === frame.height)) continue
    const next: CanvasFrame = { ...frame, width: seed.width, height: seed.height }
    if (!readFrame(next)) continue
    work.frames.set(cardId, next)
    changed = true
  }
  return changed
}

function placeNewProjectFrame(work: LayoutWork, projectId: string): ProjectFrame {
  const occupied = Object.values(work.projects)
  const width = PROJECT_DEFAULT_WIDTH
  const height = PROJECT_DEFAULT_HEIGHT
  let maxW = width
  let maxH = height
  for (const frame of occupied) {
    maxW = Math.max(maxW, frame.width)
    maxH = Math.max(maxH, frame.height)
  }
  const cellW = maxW + PROJECT_GAP
  const cellH = maxH + PROJECT_GAP
  for (let row = 0; row < MAX_PLACEMENT_ROWS; row++) {
    for (let col = 0; col < PROJECT_COLUMNS; col++) {
      const candidate: ProjectFrame = { x: col * cellW, y: row * cellH, width, height }
      if (!occupied.some((frame) => overlaps(frame, candidate))) return candidate
    }
  }
  const bottom = occupied.reduce(
    (max, frame) => Math.max(max, frame.y + frame.height + PROJECT_GAP),
    0
  )
  const fallback: ProjectFrame = { x: 0, y: bottom, width, height }
  work.projects[projectId] = fallback
  return fallback
}

function placeNewMemberFrame(
  work: LayoutWork,
  projectId: string,
  cardId: string,
  seed: CanvasFrame | undefined
): CanvasFrame | null {
  const project = work.projects[projectId]
  if (!project) return null
  const existing: CanvasFrame[] = []
  for (const [otherId, owner] of Object.entries(work.owners)) {
    if (owner !== projectId || otherId === cardId) continue
    const frame = work.frames.get(otherId)
    if (frame) existing.push(frame)
  }
  const parsedSeed = seed ? readFrame(seed) : null
  const width = parsedSeed?.width ?? DEFAULT_FRAME_WIDTH
  const height = parsedSeed?.height ?? DEFAULT_FRAME_HEIGHT
  let maxW = width
  let maxH = height
  for (const frame of existing) {
    maxW = Math.max(maxW, frame.width)
    maxH = Math.max(maxH, frame.height)
  }
  const cellW = maxW + MEMBER_GAP
  const cellH = maxH + MEMBER_GAP
  const origin = contentOrigin(project)
  const z = topZ(work.frames.values()) + 1
  for (let row = 0; row < MAX_PLACEMENT_ROWS; row++) {
    for (let col = 0; col < MEMBER_COLUMNS; col++) {
      const x = origin.x + col * cellW
      const y = origin.y + row * cellH
      if (!coordinate(x) || !coordinate(y)) continue
      const candidate: CanvasFrame = { x, y, width, height, z }
      if (!existing.some((frame) => overlaps(frame, candidate))) return candidate
    }
  }
  const bottom = existing.reduce(
    (max, frame) => Math.max(max, frame.y + frame.height + MEMBER_GAP),
    origin.y
  )
  return { x: origin.x, y: bottom, width, height, z }
}

// ---------------------------------------------------------------------------
// Membership & hydration.
// ---------------------------------------------------------------------------

function normalizeProjectIds(projects: SpatialProject[], activeId: string): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const project of Array.isArray(projects) ? projects : []) {
    if (!project || typeof project !== 'object') continue
    const id = project.id
    if (!validId(id) || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= MAX_PROJECTS) break
  }
  if (validId(activeId) && !seen.has(activeId) && ids.length < MAX_PROJECTS) {
    ids.push(activeId)
  }
  return ids
}

/**
 * Measured pane size of each live card's member seed. A restored card that
 * still stores the legacy unseeded size is re-seeded from this.
 */
let memberSeeds = new Map<string, { width: number; height: number }>()

function normalizeMembers(
  members: SpatialMember[],
  projectIds: ReadonlySet<string>
): NormalizedMember[] {
  const list: NormalizedMember[] = []
  const rendererIds = new Set<string>()
  const cardIds = new Set<string>()
  for (const member of Array.isArray(members) ? members : []) {
    if (!member || typeof member !== 'object') continue
    if (!validId(member.id) || rendererIds.has(member.id)) continue
    if (!validId(member.projectId) || !projectIds.has(member.projectId)) continue
    const cardId = validId(member.canvasId) ? member.canvasId : member.id
    if (!validId(cardId) || cardIds.has(cardId)) continue
    const seed = member.seed ? (readFrame(member.seed) ?? undefined) : undefined
    rendererIds.add(member.id)
    cardIds.add(cardId)
    list.push({
      rendererId: member.id,
      cardId,
      projectId: member.projectId,
      seed
    })
  }
  return list
}

function pruneProjects(work: LayoutWork, projectIds: readonly string[]): boolean {
  let changed = false
  const host = new Set(projectIds)
  for (const projectId of Object.keys(work.projects)) {
    if (!host.has(projectId)) {
      delete work.projects[projectId]
      changed = true
    }
  }
  for (const [cardId, projectId] of Object.entries(work.owners)) {
    if (!validId(projectId) || !Object.hasOwn(work.projects, projectId)) {
      delete work.owners[cardId]
      if (work.frames.delete(cardId)) changed = true
      changed = true
    }
  }
  return changed
}

/** A project takes part in the spatial layout only while it owns a card. */
function projectHasCards(work: LayoutWork, projectId: string): boolean {
  for (const [cardId, owner] of Object.entries(work.owners)) {
    if (owner === projectId && work.frames.has(cardId)) return true
  }
  return false
}

/** Projects without windows are neither stored nor given space on the canvas. */
function dropEmptyProjects(work: LayoutWork): boolean {
  let changed = false
  for (const projectId of Object.keys(work.projects)) {
    if (projectHasCards(work, projectId)) continue
    delete work.projects[projectId]
    changed = true
  }
  return changed
}

function ensureProjectFrames(work: LayoutWork, projectIds: readonly string[]): boolean {
  let changed = false
  for (const projectId of projectIds) {
    if (Object.hasOwn(work.projects, projectId)) continue
    work.projects[projectId] = placeNewProjectFrame(work, projectId)
    changed = true
  }
  return changed
}

function reconcileMembership(work: LayoutWork, processed: NormalizedMember[]): boolean {
  let changed = false
  const newLive = new Map<string, string>()
  for (const member of processed) newLive.set(member.cardId, member.projectId)

  if (processed.length === 0) {
    if (liveCards.size > 0) {
      for (const cardId of liveCards.keys()) {
        if (Object.hasOwn(work.owners, cardId)) {
          delete work.owners[cardId]
          changed = true
        }
        if (work.frames.delete(cardId)) changed = true
        if (!hydrated) locallyRemovedCards.add(cardId)
        memberSeeds.delete(cardId)
      }
      liveCards = new Map()
      membersByRenderer = new Map()
      return changed
    }
    return false
  }

  for (const cardId of liveCards.keys()) {
    if (newLive.has(cardId)) continue
    if (Object.hasOwn(work.owners, cardId)) {
      delete work.owners[cardId]
      changed = true
    }
    if (work.frames.delete(cardId)) changed = true
    if (!hydrated) locallyRemovedCards.add(cardId)
    memberSeeds.delete(cardId)
  }

  const touchedProjects = new Set<string>()
  for (const member of processed) {
    if (member.seed) {
      memberSeeds.set(member.cardId, { width: member.seed.width, height: member.seed.height })
    } else {
      memberSeeds.delete(member.cardId)
    }
    if (!Object.hasOwn(work.projects, member.projectId)) continue
    if (work.owners[member.cardId] !== member.projectId) {
      work.owners[member.cardId] = member.projectId
      touchedProjects.add(member.projectId)
      changed = true
    }
    if (!work.frames.has(member.cardId)) {
      const frame = placeNewMemberFrame(work, member.projectId, member.cardId, member.seed)
      if (frame) {
        work.frames.set(member.cardId, frame)
        touchedProjects.add(member.projectId)
        changed = true
      }
    }
  }

  liveCards = newLive
  const activeMap = new Map<string, MemberBinding>()
  for (const member of processed) {
    // Global spatial mode renders every project on one surface. The terminal
    // store is still scoped to the active project for writes, but its frame
    // projection must retain foreign cards so their mounted previews can draw.
    activeMap.set(member.rendererId, {
      rendererId: member.rendererId,
      cardId: member.cardId,
      projectId: member.projectId
    })
  }
  membersByRenderer = activeMap

  const expanded = new Set<string>()
  for (const projectId of touchedProjects) {
    if (expandProjectToFitOwned(work, projectId)) {
      expanded.add(projectId)
      changed = true
    }
  }
  if (expanded.size && resolveOverlaps(work, expanded)) changed = true
  return changed
}

function mergeRecord(work: LayoutWork, record: SpatialRecord): boolean {
  let changed = false
  const host = new Set(projectOrder)

  for (const projectId of projectOrder) {
    if (localTouchedProjects.has(projectId) && Object.hasOwn(work.projects, projectId)) continue
    const saved = record.projects[projectId]
    if (!saved) continue
    if (!sameProjectFrame(work.projects[projectId], saved)) {
      work.projects[projectId] = { ...saved }
      changed = true
    }
  }

  const nextOwners: Record<string, string> = {}
  const nextFrames = new Map<string, CanvasFrame>()
  for (const cardId of Object.keys(record.frames)) {
    if (!validId(cardId)) continue
    if (locallyRemovedCards.has(cardId)) continue
    const savedOwner = record.owners[cardId]
    if (!validId(savedOwner) || !host.has(savedOwner)) continue
    const liveOwner = liveCards.get(cardId)
    const owner = liveOwner ?? savedOwner
    if (!host.has(owner)) continue
    const savedFrame = record.frames[cardId]
    if (localTouchedFrames.has(cardId) && work.frames.has(cardId)) {
      nextOwners[cardId] = owner
      nextFrames.set(cardId, work.frames.get(cardId) as CanvasFrame)
      continue
    }
    nextOwners[cardId] = owner
    nextFrames.set(cardId, { ...savedFrame })
  }

  for (const [cardId, frame] of work.frames) {
    if (nextFrames.has(cardId) || locallyRemovedCards.has(cardId)) continue
    const owner = liveCards.get(cardId) ?? work.owners[cardId]
    if (!validId(owner) || !host.has(owner)) continue
    if (!liveCards.has(cardId) && !localTouchedFrames.has(cardId) && !work.owners[cardId]) continue
    nextOwners[cardId] = owner
    nextFrames.set(cardId, frame)
  }
  for (const [cardId, owner] of liveCards) {
    if (!nextFrames.has(cardId)) continue
    nextOwners[cardId] = owner
  }

  if (!sameOwners(work.owners, nextOwners)) {
    work.owners = nextOwners
    changed = true
  }
  if (!sameFrameMap(work.frames, nextFrames)) {
    work.frames = nextFrames
    changed = true
  }
  return changed
}

interface LegacyImport {
  frames: Array<{ cardId: string; frame: CanvasFrame; projectId: string }>
  mode?: TerminalCanvasState['mode']
  camera?: CanvasCamera
}

async function readLegacyLayout(
  token: number,
  pending: LoadingState,
  projectIds: readonly string[]
): Promise<LegacyImport | null> {
  const frames: LegacyImport['frames'] = []
  let mode: TerminalCanvasState['mode'] | undefined
  let camera: CanvasCamera | undefined
  let count = 0
  const limit = Math.min(projectIds.length, MAX_LEGACY_PROJECTS)
  for (let index = 0; index < limit; index++) {
    const projectId = projectIds[index]
    let record: LegacyRecord | null = null
    try {
      const result = await persistenceApi.read<unknown>(`terminal-canvas/${projectId}`)
      if (!isCurrent(token, pending)) return null
      if (result.success) {
        record = decodeLegacyRecord(result.data)
        if (!record) warn('load', 'CORRUPT_RECORD')
      } else if (result.code !== 'KEY_NOT_FOUND') {
        warn('load', result.code)
      }
    } catch {
      if (!isCurrent(token, pending)) return null
      warn('load', 'READ_ERROR')
    }
    if (!isCurrent(token, pending)) return null
    if (!record) continue
    if (projectId === activeProjectId) {
      mode = record.mode
      camera = record.camera
    }
    for (const cardId of Object.keys(record.frames)) {
      if (count >= MAX_MEMBER_FRAMES) break
      if (!validId(cardId)) continue
      frames.push({ cardId, frame: record.frames[cardId], projectId })
      count++
    }
  }
  if (!frames.length && mode === undefined && camera === undefined) return null
  return { frames, mode, camera }
}

function mergeLegacy(work: LayoutWork, legacy: LegacyImport): boolean {
  let changed = false
  const host = new Set(projectOrder)
  const nextOwners: Record<string, string> = {}
  const nextFrames = new Map<string, CanvasFrame>()

  for (const entry of legacy.frames) {
    if (!validId(entry.cardId) || !host.has(entry.projectId)) continue
    if (locallyRemovedCards.has(entry.cardId)) continue
    const liveOwner = liveCards.get(entry.cardId)
    if (liveOwner && liveOwner !== entry.projectId) continue
    const owner = liveOwner ?? entry.projectId
    if (localTouchedFrames.has(entry.cardId) && work.frames.has(entry.cardId)) {
      nextOwners[entry.cardId] = owner
      nextFrames.set(entry.cardId, work.frames.get(entry.cardId) as CanvasFrame)
      continue
    }
    nextOwners[entry.cardId] = owner
    nextFrames.set(entry.cardId, { ...entry.frame })
  }

  for (const [cardId, frame] of work.frames) {
    if (nextFrames.has(cardId) || locallyRemovedCards.has(cardId)) continue
    const owner = liveCards.get(cardId) ?? work.owners[cardId]
    if (!validId(owner) || !host.has(owner)) continue
    if (!liveCards.has(cardId) && !localTouchedFrames.has(cardId)) continue
    nextOwners[cardId] = owner
    nextFrames.set(cardId, frame)
  }
  for (const [cardId, owner] of liveCards) {
    if (!nextFrames.has(cardId)) continue
    nextOwners[cardId] = owner
  }

  if (!sameOwners(work.owners, nextOwners)) {
    work.owners = nextOwners
    changed = true
  }
  if (!sameFrameMap(work.frames, nextFrames)) {
    work.frames = nextFrames
    changed = true
  }
  return changed
}

function isCurrent(token: number, pending: LoadingState): boolean {
  return connected && session === token && loading === pending
}

async function hydrateSpatial(token: number, pending: LoadingState): Promise<void> {
  let record: SpatialRecord | null = null
  try {
    const result = await persistenceApi.read<unknown>(SPATIAL_STORAGE_KEY)
    if (!isCurrent(token, pending)) return
    if (result.success) {
      record = decodeSpatialRecord(result.data)
      if (!record) warn('load', 'CORRUPT_RECORD')
    } else if (result.code !== 'KEY_NOT_FOUND') {
      warn('load', result.code)
    }
  } catch {
    if (!isCurrent(token, pending)) return
    warn('load', 'READ_ERROR')
  }
  if (!isCurrent(token, pending)) return

  const projectIds = projectOrder.slice()
  let legacy: LegacyImport | null = null
  if (!record) {
    legacy = await readLegacyLayout(token, pending, projectIds)
    if (!isCurrent(token, pending)) return
  }

  const work = currentWork()
  let changed = false
  if (record) changed = mergeRecord(work, record) || changed
  else if (legacy) changed = mergeLegacy(work, legacy) || changed

  for (const projectId of projectIds) {
    if (localTouchedProjects.has(projectId)) continue
    if (reseedLegacyCards(work, projectId)) changed = true
    // A restored container wraps its cards again (bloated legacy frames shrink,
    // legacy imports and dragged-out cards are enclosed). Other projects stay put.
    if (hugProjectToOwned(work, projectId)) changed = true
  }
  // Saved records from before projects were pruned still carry containers for
  // projects with no windows; they must not take space on the canvas.
  if (dropEmptyProjects(work)) changed = true

  const canvas = useTerminalCanvasStore.getState()
  let nextMode = canvas.mode
  let nextCamera = canvas.camera
  if (record) {
    nextMode = localModeIntent ?? record.mode
    nextCamera = localCameraIntent ?? record.camera
  } else if (legacy) {
    nextMode = localModeIntent ?? legacy.mode ?? canvas.mode
    nextCamera = localCameraIntent ?? legacy.camera ?? canvas.camera
  } else {
    nextMode = localModeIntent ?? canvas.mode
    nextCamera = localCameraIntent ?? canvas.camera
  }

  if (record) {
    for (const [projectId, at] of Object.entries(record.recent)) {
      if ((recentProjects[projectId] ?? 0) < at) recentProjects[projectId] = at
    }
    if (!localSortTouched) applySort(record.sort, record.pinned)
  }

  hydrated = true
  loading = null

  const activeFrames = activeFramesFromWork(work)
  const selected = canvas.selected.filter((id) => Object.hasOwn(activeFrames, id))
  const canvasChanged =
    canvas.mode !== nextMode ||
    !cameraEqual(canvas.camera, nextCamera) ||
    !sameFrameRecord(canvas.frames, activeFrames) ||
    !sameStringArray(canvas.selected, selected)
  if (canvasChanged) {
    setCanvasState({
      scope: activeProjectId ?? canvas.scope,
      mode: nextMode,
      camera: nextCamera,
      frames: activeFrames,
      selected
    })
  }
  const committed = commitWork(work, { write: false })
  changed = changed || committed || canvasChanged

  localModeIntent = undefined
  localCameraIntent = undefined
  localTouchedFrames = new Set()
  localTouchedProjects = new Set()
  locallyRemovedCards = new Set()

  if (pending.flushRequested) {
    await flushSpatialLayout()
    return
  }
  if (!record) {
    scheduleWrite()
    return
  }
  if (changed || !recordsEqual(buildRecord(), record)) scheduleWrite()
}

// ---------------------------------------------------------------------------
// Live frame changes from terminal-canvas-store (drag, resize, raise, close).
// ---------------------------------------------------------------------------

function processActiveFrames(
  nextFrames: Record<string, CanvasFrame>,
  prevFrames: Record<string, CanvasFrame>
): boolean {
  const before = currentWork()
  const work = currentWork()
  const changedCards = new Set<string>()

  for (const rendererId of Object.keys(nextFrames)) {
    const binding = membersByRenderer.get(rendererId)
    if (!binding) continue
    const frame = nextFrames[rendererId]
    if (!frame) continue
    if (work.owners[binding.cardId] !== binding.projectId) {
      work.owners[binding.cardId] = binding.projectId
      changedCards.add(binding.cardId)
    }
    if (!frameValuesEqual(work.frames.get(binding.cardId), frame)) {
      work.frames.set(binding.cardId, frame)
      changedCards.add(binding.cardId)
      localTouchedFrames.add(binding.cardId)
    }
  }

  let removed = false
  for (const rendererId of Object.keys(prevFrames)) {
    if (Object.hasOwn(nextFrames, rendererId)) continue
    const binding = membersByRenderer.get(rendererId)
    if (!binding) continue
    if (Object.hasOwn(work.owners, binding.cardId)) {
      delete work.owners[binding.cardId]
      removed = true
    }
    if (work.frames.delete(binding.cardId)) removed = true
    if (!hydrated) locallyRemovedCards.add(binding.cardId)
    liveCards.delete(binding.cardId)
    memberSeeds.delete(binding.cardId)
    membersByRenderer.delete(rendererId)
    localTouchedFrames.delete(binding.cardId)
    changedCards.delete(binding.cardId)
  }

  const dropped = dropEmptyProjects(work)

  // A container wraps its own cards: moving or resizing one card re-fits only
  // that project's frame, never a neighbouring project.
  for (const cardId of changedCards) {
    const projectId = work.owners[cardId]
    if (validId(projectId) && Object.hasOwn(work.projects, projectId)) {
      hugProjectToOwned(work, projectId)
    }
  }
  markLocalDiff(before, work)

  const committed = commitWork(work, { write: false })
  return committed || removed || dropped || changedCards.size > 0
}

function handleCanvasStoreChange(state: TerminalCanvasState, prev: TerminalCanvasState): void {
  if (!connected || applying) return
  if (state.scope !== activeProjectId) return
  let changed = false
  if (state.frames !== prev.frames) {
    changed = processActiveFrames(state.frames, prev.frames) || changed
  }
  if (state.camera !== prev.camera) {
    localCameraIntent = state.camera
    changed = true
  }
  if (state.mode !== prev.mode) {
    localModeIntent = state.mode
    changed = true
  }
  if (changed) scheduleWrite()
}

// ---------------------------------------------------------------------------
// Public API.
// ---------------------------------------------------------------------------

export function connectSpatial(
  activeId: string,
  projects: SpatialProject[],
  members: SpatialMember[]
): void {
  if (!validId(activeId)) return
  projectNames = new Map()
  for (const project of Array.isArray(projects) ? projects : []) {
    if (!project || !validId(project.id) || typeof project.name !== 'string') continue
    projectNames.set(project.id, project.name)
  }
  const projectIds = normalizeProjectIds(projects, activeId)
  if (!projectIds.length) return
  const processed = normalizeMembers(members, new Set(projectIds))

  const first = !connected
  let initialMode: TerminalCanvasState['mode'] = 'split'
  let initialCamera = defaultCamera()
  let priorFrames: Record<string, CanvasFrame> | null = null

  if (first) {
    const prior = useTerminalCanvasStore.getState()
    if (prior.scope === activeId) {
      initialMode = prior.mode
      initialCamera = prior.camera
      priorFrames = prior.frames
    }
    resetTerminalCanvasStore()
    connected = true
    hydrated = false
    activeProjectId = activeId
    projectOrder = []
    memberFrames = new Map()
    memberSeeds = new Map()
    liveCards = new Map()
    membersByRenderer = new Map()
    localModeIntent = undefined
    localCameraIntent = undefined
    localTouchedFrames = new Set()
    localTouchedProjects = new Set()
    locallyRemovedCards = new Set()
    recentProjects = {}
    recentActiveId = null
    localSortTouched = false
    unsubscribeCanvas?.()
    unsubscribeCanvas = useTerminalCanvasStore.subscribe(handleCanvasStoreChange)
    useSpatialLayoutStore.setState({
      projects: {},
      owners: {},
      activeProjectId: activeId,
      sortKey: 'manual',
      pinned: []
    })
  } else {
    activeProjectId = activeId
  }

  projectOrder = projectIds.slice()
  if (recentActiveId !== activeId) {
    recentActiveId = activeId
    recentProjects[activeId] = Date.now()
  }
  const work = currentWork()
  if (first && priorFrames) {
    for (const member of processed) {
      if (member.projectId !== activeId) continue
      const priorFrame = priorFrames[member.rendererId]
      if (!priorFrame) continue
      const parsed = readFrame(priorFrame)
      if (parsed) work.frames.set(member.cardId, parsed)
    }
  }

  let changed = pruneProjects(work, projectIds)
  const withMembers = new Set(processed.map((member) => member.projectId))
  if (ensureProjectFrames(work, [...withMembers])) changed = true
  if (reconcileMembership(work, processed)) changed = true
  if (dropEmptyProjects(work)) changed = true

  const activeFrames = activeFramesFromWork(work)
  if (first) {
    setCanvasState({
      scope: activeId,
      mode: initialMode,
      camera: initialCamera,
      frames: activeFrames,
      selected: []
    })
  } else {
    const current = useTerminalCanvasStore.getState()
    const sameScope = current.scope === activeId
    const nextSelected = sameScope
      ? current.selected.filter((id) => Object.hasOwn(activeFrames, id))
      : []
    const scopeChanged = current.scope !== activeId
    const framesChanged = !sameFrameRecord(current.frames, activeFrames)
    const selectedChanged = !sameStringArray(current.selected, nextSelected)
    if (scopeChanged || framesChanged || selectedChanged) {
      setCanvasState({
        scope: activeId,
        frames: activeFrames,
        selected: nextSelected
      })
    }
  }
  const committed = commitWork(work, { write: false })
  if (useSpatialLayoutStore.getState().activeProjectId !== activeId) {
    useSpatialLayoutStore.setState({ activeProjectId: activeId })
  }
  if (hydrated && (changed || committed)) scheduleWrite()

  if (first) {
    const token = ++session
    const pending: LoadingState = { token, ready: Promise.resolve(), flushRequested: false }
    loading = pending
    pending.ready = hydrateSpatial(token, pending)
  }
}

export function disconnectSpatial(): void {
  if (!connected) return
  clearWriteTimer()
  if (hydrated && activeProjectId !== null) {
    void enqueueRecord(buildRecord())
  }
  session += 1
  loading = null
  connected = false
  hydrated = false
  activeProjectId = null
  projectOrder = []
  membersByRenderer = new Map()
  liveCards = new Map()
  memberFrames = new Map()
  localModeIntent = undefined
  localCameraIntent = undefined
  localTouchedFrames = new Set()
  localTouchedProjects = new Set()
  locallyRemovedCards = new Set()
  projectNames = new Map()
  recentProjects = {}
  recentActiveId = null
  localSortTouched = false
  unsubscribeCanvas?.()
  unsubscribeCanvas = null
  useSpatialLayoutStore.setState({
    projects: {},
    owners: {},
    activeProjectId: null,
    sortKey: 'manual',
    pinned: []
  })
  resetTerminalCanvasStore()
}

export function moveProject(projectId: string, delta: SpatialPoint): void {
  if (!connected) return
  if (!validId(projectId)) return
  if (!delta || typeof delta !== 'object') return
  const { x: dx, y: dy } = delta
  if (!isFiniteNumber(dx) || !isFiniteNumber(dy)) return
  if (Math.abs(dx) > MAX_COORDINATE || Math.abs(dy) > MAX_COORDINATE) return
  if (dx === 0 && dy === 0) return
  const before = currentWork()
  const work = currentWork()
  if (!Object.hasOwn(work.projects, projectId)) return
  if (!translateProjectInWork(work, projectId, dx, dy)) return
  markLocalDiff(before, work)
  commitWork(work, { write: true })
}

interface ArrangedProject {
  id: string
  width: number
  height: number
  frames: Array<[string, CanvasFrame]>
}

function arrangeProjectMembers(work: LayoutWork, projectId: string): boolean {
  const project = work.projects[projectId]
  if (!project) return false
  const cards: Array<[string, CanvasFrame]> = []
  for (const [cardId, owner] of Object.entries(work.owners)) {
    if (owner !== projectId) continue
    const frame = work.frames.get(cardId)
    if (frame) cards.push([cardId, frame])
  }
  if (!cards.length) return false
  cards.sort((a, b) => a[1].y - b[1].y || a[1].x - b[1].x || a[0].localeCompare(b[0]))
  let maxW = 0
  let maxH = 0
  for (const [, frame] of cards) {
    maxW = Math.max(maxW, frame.width)
    maxH = Math.max(maxH, frame.height)
  }
  const cellW = maxW + MEMBER_GAP
  const cellH = maxH + MEMBER_GAP
  const origin = contentOrigin(project)
  let changed = false
  cards.forEach(([cardId, frame], index) => {
    const col = index % MEMBER_COLUMNS
    const row = Math.floor(index / MEMBER_COLUMNS)
    const x = origin.x + col * cellW
    const y = origin.y + row * cellH
    if (frame.x !== x || frame.y !== y) {
      work.frames.set(cardId, { ...frame, x, y })
      changed = true
    }
  })
  const cols = Math.min(cards.length, MEMBER_COLUMNS)
  const rows = Math.ceil(cards.length / MEMBER_COLUMNS)
  const contentW = cols * maxW + Math.max(0, cols - 1) * MEMBER_GAP
  const contentH = rows * maxH + Math.max(0, rows - 1) * MEMBER_GAP
  const width = Math.max(PROJECT_DEFAULT_WIDTH, contentW + PROJECT_PADDING * 2)
  const height = Math.max(
    PROJECT_DEFAULT_HEIGHT,
    PROJECT_HEADER_HEIGHT + PROJECT_PADDING * 2 + contentH
  )
  if (project.width !== width || project.height !== height) {
    work.projects[projectId] = { ...project, width, height }
    changed = true
  }
  return changed
}

function applySort(sortKey: SpatialSortKey, pinned: string[]): void {
  const state = useSpatialLayoutStore.getState()
  if (state.sortKey === sortKey && sameStringArray(state.pinned, pinned)) return
  useSpatialLayoutStore.setState({ sortKey, pinned: pinned.slice() })
}

/** Order in which the canvas arranges project containers. Pinned projects come first. */
function orderedProjectIds(work: LayoutWork, ids: string[]): string[] {
  const { sortKey, pinned } = useSpatialLayoutStore.getState()
  const pinRank = (id: string) => {
    const index = pinned.indexOf(id)
    return index === -1 ? pinned.length : index
  }
  const countOwned = (id: string) => {
    let total = 0
    for (const owner of Object.values(work.owners)) if (owner === id) total += 1
    return total
  }
  const byKey = (a: string, b: string): number => {
    if (sortKey === 'name')
      return (projectNames.get(a) ?? a).localeCompare(projectNames.get(b) ?? b)
    if (sortKey === 'recent') return (recentProjects[b] ?? 0) - (recentProjects[a] ?? 0)
    if (sortKey === 'count') return countOwned(b) - countOwned(a)
    // manual: keep the order the containers currently take on the canvas
    const left = work.projects[a]
    const right = work.projects[b]
    if (!left || !right) return 0
    return left.y - right.y || left.x - right.x
  }
  return ids.slice().sort((a, b) => pinRank(a) - pinRank(b) || byKey(a, b))
}

function arrangeAllProjects(work: LayoutWork): boolean {
  let changed = dropEmptyProjects(work)
  const ids = orderedProjectIds(work, [
    ...projectOrder.filter((id) => Object.hasOwn(work.projects, id)),
    ...Object.keys(work.projects)
      .filter((id) => !projectOrder.includes(id))
      .sort()
  ])
  if (!ids.length) return changed
  const arranged: ArrangedProject[] = ids.map((projectId) => {
    const owned: Array<[string, CanvasFrame]> = []
    for (const [cardId, owner] of Object.entries(work.owners)) {
      if (owner !== projectId) continue
      const frame = work.frames.get(cardId)
      if (frame) owned.push([cardId, frame])
    }
    owned.sort((a, b) => a[1].y - b[1].y || a[1].x - b[1].x || a[0].localeCompare(b[0]))
    if (!owned.length) {
      return {
        id: projectId,
        width: PROJECT_DEFAULT_WIDTH,
        height: PROJECT_DEFAULT_HEIGHT,
        frames: []
      }
    }
    let maxW = 0
    let maxH = 0
    for (const [, frame] of owned) {
      maxW = Math.max(maxW, frame.width)
      maxH = Math.max(maxH, frame.height)
    }
    const cellW = maxW + MEMBER_GAP
    const cellH = maxH + MEMBER_GAP
    const frames: Array<[string, CanvasFrame]> = owned.map(([cardId, frame], index) => {
      const col = index % MEMBER_COLUMNS
      const row = Math.floor(index / MEMBER_COLUMNS)
      return [
        cardId,
        {
          ...frame,
          x: PROJECT_PADDING + col * cellW,
          y: PROJECT_HEADER_HEIGHT + PROJECT_PADDING + row * cellH
        }
      ]
    })
    const cols = Math.min(owned.length, MEMBER_COLUMNS)
    const rows = Math.ceil(owned.length / MEMBER_COLUMNS)
    const contentW = cols * maxW + Math.max(0, cols - 1) * MEMBER_GAP
    const contentH = rows * maxH + Math.max(0, rows - 1) * MEMBER_GAP
    return {
      id: projectId,
      width: Math.max(PROJECT_DEFAULT_WIDTH, contentW + PROJECT_PADDING * 2),
      height: Math.max(
        PROJECT_DEFAULT_HEIGHT,
        PROJECT_HEADER_HEIGHT + PROJECT_PADDING * 2 + contentH
      ),
      frames
    }
  })

  let cursorY = 0
  for (let index = 0; index < arranged.length; index += PROJECT_COLUMNS) {
    const row = arranged.slice(index, index + PROJECT_COLUMNS)
    let cursorX = 0
    let rowHeight = 0
    for (const item of row) {
      const frame: ProjectFrame = {
        x: cursorX,
        y: cursorY,
        width: item.width,
        height: item.height
      }
      if (!sameProjectFrame(work.projects[item.id], frame)) {
        work.projects[item.id] = frame
        changed = true
      }
      for (const [cardId, relative] of item.frames) {
        const world: CanvasFrame = {
          ...relative,
          x: cursorX + relative.x,
          y: cursorY + relative.y
        }
        if (!frameValuesEqual(work.frames.get(cardId), world)) {
          work.frames.set(cardId, world)
          changed = true
        }
      }
      cursorX += item.width + PROJECT_GAP
      rowHeight = Math.max(rowHeight, item.height)
    }
    cursorY += rowHeight + PROJECT_GAP
  }
  return changed
}

export function setProjectSort(sortKey: SpatialSortKey): void {
  if (!SORT_KEYS.includes(sortKey)) return
  if (useSpatialLayoutStore.getState().sortKey === sortKey) return
  localSortTouched = true
  useSpatialLayoutStore.setState({ sortKey })
  scheduleWrite()
}

export function toggleProjectPin(projectId: string): void {
  if (!validId(projectId)) return
  const state = useSpatialLayoutStore.getState()
  const pinned = state.pinned.includes(projectId)
    ? state.pinned.filter((id) => id !== projectId)
    : [...state.pinned, projectId]
  localSortTouched = true
  useSpatialLayoutStore.setState({ pinned })
  scheduleWrite()
}

export function arrangeProjects(projectId?: string): void {
  if (!connected) return
  const before = currentWork()
  const work = currentWork()
  let changed = false
  if (projectId !== undefined) {
    if (!validId(projectId) || !Object.hasOwn(work.projects, projectId)) return
    changed = arrangeProjectMembers(work, projectId)
    if (changed) {
      if (resolveOverlaps(work, new Set([projectId]))) changed = true
    }
  } else {
    changed = arrangeAllProjects(work)
  }
  if (changed) {
    markLocalDiff(before, work)
    commitWork(work, { write: true })
  }
}
