import { create } from 'zustand'
import {
  EDITOR_REVEAL_LINE_EVENT,
  PENDING_REVEAL_LINE_GLOBAL,
  type PendingRevealLineWindow
} from '@/lib/editor-events'
import { releaseShownFile } from '@/lib/file-open-target'
import { terminalApi } from '@/lib/terminal-api'
import { useEditorStore } from '@/stores/editor-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'

/**
 * The floating utility surface shows documents and quick project terminals in
 * three shapes. A collapsed ball stays available on the viewport edge so users
 * can open a terminal or return to open documents at any time.
 */
export type FloatingDocMode = 'collapsed' | 'floating' | 'fullscreen'

export interface FloatingDocPoint {
  x: number
  y: number
}

export interface FloatingBallAnchor {
  edge: 'left' | 'right'
  yRatio: number
}

export interface FloatingDocRect {
  x: number
  y: number
  width: number
  height: number
}

export interface FloatingTerminalTab {
  id: string
  title: string
  cwd?: string
  projectId?: string
  shell?: string
  sessionKey: number
  ptyId: string | null
  exited: boolean
}

export type FloatingActiveItem = { kind: 'doc'; path: string } | { kind: 'terminal'; id: string }

export interface OpenDocumentOptions {
  line?: number
  column?: number
  /** `fullscreen` promotes the preview; omitted keeps the current shape. */
  mode?: 'floating' | 'fullscreen'
}

export interface OpenFloatingTerminalOptions {
  title?: string
  cwd?: string
  projectId?: string
  shell?: string
  mode?: 'floating' | 'fullscreen'
}

/** Ball diameter in px. Kept here so clamping and the component agree. */
export const FLOATING_BALL_SIZE = 44
/** Gap the ball and window keep from viewport edges. */
export const FLOATING_BALL_MARGIN = 8
/** Default floating card size; the component shrinks it on small viewports. */
export const FLOATING_DOC_DEFAULT_WIDTH = 760
export const FLOATING_DOC_DEFAULT_HEIGHT = 600
export const FLOATING_DOC_MIN_WIDTH = 380
export const FLOATING_DOC_MIN_HEIGHT = 260

const BALL_POSITION_STORAGE_KEY = 'floating-doc-preview/ball-position'
const BALL_ANCHOR_STORAGE_KEY = 'floating-doc-preview/ball-anchor'
const WINDOW_RECT_STORAGE_KEY = 'floating-doc-preview/window-rect'

let terminalTabSeq = 1
let rawStoredBallPosition: FloatingDocPoint | null = null
let rawStoredRect: FloatingDocRect | null = null

interface ViewportSize {
  width: number
  height: number
}

function currentViewport(): ViewportSize {
  if (typeof window === 'undefined') return { width: 1280, height: 800 }
  return {
    width: window.innerWidth > 0 ? window.innerWidth : 1280,
    height: window.innerHeight > 0 ? window.innerHeight : 800
  }
}

/**
 * Keep the ball fully visible. A stored position from a larger window (or
 * another monitor) would otherwise land off-screen and become unreachable.
 */
export function clampBallPosition(
  position: FloatingDocPoint,
  viewport: ViewportSize = currentViewport(),
  size: number = FLOATING_BALL_SIZE,
  margin: number = FLOATING_BALL_MARGIN
): FloatingDocPoint {
  const maxX = Math.max(margin, viewport.width - size - margin)
  const maxY = Math.max(margin, viewport.height - size - margin)
  return {
    x: Math.min(maxX, Math.max(margin, position.x)),
    y: Math.min(maxY, Math.max(margin, position.y))
  }
}

/**
 * Keep the floating window reachable inside the viewport while allowing free
 * drag positioning and resizing.
 */
export function clampFloatingRect(
  rect: FloatingDocRect,
  viewport: ViewportSize = currentViewport(),
  margin: number = FLOATING_BALL_MARGIN
): FloatingDocRect {
  const maxWidth = Math.max(FLOATING_DOC_MIN_WIDTH, viewport.width - margin * 2)
  const maxHeight = Math.max(FLOATING_DOC_MIN_HEIGHT, viewport.height - margin * 2)
  const width = Math.min(
    maxWidth,
    Math.max(
      FLOATING_DOC_MIN_WIDTH,
      Math.round(Number.isFinite(rect.width) ? rect.width : FLOATING_DOC_DEFAULT_WIDTH)
    )
  )
  const height = Math.min(
    maxHeight,
    Math.max(
      FLOATING_DOC_MIN_HEIGHT,
      Math.round(Number.isFinite(rect.height) ? rect.height : FLOATING_DOC_DEFAULT_HEIGHT)
    )
  )
  const maxX = Math.max(margin, viewport.width - width - margin)
  const maxY = Math.max(margin, viewport.height - Math.min(height, 44) - margin)
  const rawX = Number.isFinite(rect.x) ? rect.x : Math.round((viewport.width - width) / 2)
  const rawY = Number.isFinite(rect.y) ? rect.y : Math.round((viewport.height - height) / 2)
  return {
    x: Math.min(maxX, Math.max(margin, Math.round(rawX))),
    y: Math.min(maxY, Math.max(margin, Math.round(rawY))),
    width,
    height
  }
}

export function ballAnchorFromPosition(
  position: FloatingDocPoint,
  viewport: ViewportSize = currentViewport(),
  size: number = FLOATING_BALL_SIZE,
  margin: number = FLOATING_BALL_MARGIN
): FloatingBallAnchor {
  const clamped = clampBallPosition(position, viewport, size, margin)
  const edge: 'left' | 'right' = clamped.x + size / 2 < viewport.width / 2 ? 'left' : 'right'
  const usableHeight = Math.max(1, viewport.height - size - margin * 2)
  const yRatio = Math.min(1, Math.max(0, (clamped.y - margin) / usableHeight))
  return { edge, yRatio }
}

export function resolveBallPositionFromAnchor(
  anchor: FloatingBallAnchor,
  viewport: ViewportSize = currentViewport(),
  size: number = FLOATING_BALL_SIZE,
  margin: number = FLOATING_BALL_MARGIN
): FloatingDocPoint {
  const x = anchor.edge === 'left' ? margin : Math.max(margin, viewport.width - size - margin)
  const usableHeight = Math.max(0, viewport.height - size - margin * 2)
  const ratio = Number.isFinite(anchor.yRatio) ? Math.min(1, Math.max(0, anchor.yRatio)) : 0.85
  const y = Math.round(margin + ratio * usableHeight)
  return clampBallPosition({ x, y }, viewport, size, margin)
}

function readStoredBallAnchor(): FloatingBallAnchor | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(BALL_ANCHOR_STORAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      ((parsed as FloatingBallAnchor).edge !== 'left' &&
        (parsed as FloatingBallAnchor).edge !== 'right') ||
      typeof (parsed as FloatingBallAnchor).yRatio !== 'number' ||
      !Number.isFinite((parsed as FloatingBallAnchor).yRatio)
    ) {
      return null
    }
    return {
      edge: (parsed as FloatingBallAnchor).edge,
      yRatio: Math.min(1, Math.max(0, (parsed as FloatingBallAnchor).yRatio))
    }
  } catch {
    return null
  }
}

function writeStoredBallAnchor(anchor: FloatingBallAnchor): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(BALL_ANCHOR_STORAGE_KEY, JSON.stringify(anchor))
  } catch {
    // A full or disabled storage must not break dragging.
  }
}

function readRawStoredBallPosition(): FloatingDocPoint | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(BALL_POSITION_STORAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as FloatingDocPoint).x !== 'number' ||
      typeof (parsed as FloatingDocPoint).y !== 'number' ||
      !Number.isFinite((parsed as FloatingDocPoint).x) ||
      !Number.isFinite((parsed as FloatingDocPoint).y)
    ) {
      return null
    }
    return { x: (parsed as FloatingDocPoint).x, y: (parsed as FloatingDocPoint).y }
  } catch {
    return null
  }
}

function readStoredBallPosition(anchor: FloatingBallAnchor | null): FloatingDocPoint | null {
  if (anchor) {
    return resolveBallPositionFromAnchor(anchor)
  }
  const raw = readRawStoredBallPosition()
  rawStoredBallPosition = raw
  return raw ? clampBallPosition(raw) : null
}

function writeStoredBallPosition(position: FloatingDocPoint): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(BALL_POSITION_STORAGE_KEY, JSON.stringify(position))
  } catch {
    // A full or disabled storage must not break dragging.
  }
}

function defaultRect(): FloatingDocRect {
  const viewport = currentViewport()
  const width = Math.min(
    FLOATING_DOC_DEFAULT_WIDTH,
    Math.max(FLOATING_DOC_MIN_WIDTH, viewport.width - 32)
  )
  const height = Math.min(
    FLOATING_DOC_DEFAULT_HEIGHT,
    Math.max(FLOATING_DOC_MIN_HEIGHT, viewport.height - 32)
  )
  return {
    x: Math.max(FLOATING_BALL_MARGIN, Math.round((viewport.width - width) / 2)),
    y: Math.max(FLOATING_BALL_MARGIN, Math.round((viewport.height - height) / 2)),
    width,
    height
  }
}

function readStoredRect(): FloatingDocRect {
  if (typeof window === 'undefined') return defaultRect()
  try {
    const raw = window.localStorage.getItem(WINDOW_RECT_STORAGE_KEY)
    if (!raw) return defaultRect()
    const parsed: unknown = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as FloatingDocRect).x !== 'number' ||
      typeof (parsed as FloatingDocRect).y !== 'number' ||
      typeof (parsed as FloatingDocRect).width !== 'number' ||
      typeof (parsed as FloatingDocRect).height !== 'number'
    ) {
      return defaultRect()
    }
    rawStoredRect = parsed as FloatingDocRect
    return clampFloatingRect(parsed as FloatingDocRect)
  } catch {
    return defaultRect()
  }
}

function writeStoredRect(rect: FloatingDocRect): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(WINDOW_RECT_STORAGE_KEY, JSON.stringify(rect))
  } catch {
    // Ignore storage quota errors while dragging/resizing.
  }
}

function nextActivePath(docPaths: string[], removed: string, activePath: string | null): string {
  if (activePath && activePath !== removed) return activePath
  const index = docPaths.indexOf(removed)
  const neighbour = docPaths[index + 1] ?? docPaths[index - 1]
  return neighbour ?? docPaths.find((path) => path !== removed) ?? ''
}

function resolveFallbackAfterDocRemoval(
  remainingDocs: string[],
  terminalTabs: FloatingTerminalTab[],
  docPaths: string[],
  removed: string,
  activeItem: FloatingActiveItem | null,
  activePath: string | null
): { activeItem: FloatingActiveItem | null; activePath: string | null } {
  if (activeItem?.kind === 'terminal' && terminalTabs.some((tab) => tab.id === activeItem.id)) {
    return { activeItem, activePath: null }
  }
  if (remainingDocs.length > 0) {
    const next = nextActivePath(docPaths, removed, activePath) || remainingDocs[0]
    return { activeItem: { kind: 'doc', path: next }, activePath: next }
  }
  if (terminalTabs.length > 0) {
    const lastTerminal = terminalTabs[terminalTabs.length - 1]
    return { activeItem: { kind: 'terminal', id: lastTerminal.id }, activePath: null }
  }
  return { activeItem: null, activePath: null }
}

export interface FloatingDocState {
  docPaths: string[]
  activePath: string | null
  terminalTabs: FloatingTerminalTab[]
  activeItem: FloatingActiveItem | null
  mode: FloatingDocMode
  ballPosition: FloatingDocPoint | null
  ballAnchor: FloatingBallAnchor | null
  viewportVersion: number
  rect: FloatingDocRect

  /**
   * Open `path` in the editor store and show it here. Rejects when the file
   * cannot be read (missing, binary, too large) so callers can report it.
   */
  openDocument: (path: string, options?: OpenDocumentOptions) => Promise<void>
  setActiveDoc: (path: string) => void
  /** Drop a document from the preview; `discard` cancels auto-save and drops unshared dirty buffers. */
  closeDocument: (path: string, options?: { discard?: boolean }) => void
  pruneMissingDocuments: () => void
  closeAllDocuments: () => void

  /** Spawn and focus a quick shell terminal tab inside the floating window. */
  openTerminal: (options?: OpenFloatingTerminalOptions) => string
  setActiveTerminal: (id: string) => void
  setTerminalPtyId: (id: string, ptyId: string | null) => void
  setTerminalExited: (id: string, exited: boolean) => void
  restartTerminal: (id: string) => void
  closeTerminal: (id: string) => void
  closeAllItems: () => void

  setMode: (mode: FloatingDocMode) => void
  toggleCollapse: () => void
  toggleFullscreen: () => void
  setBallPosition: (position: FloatingDocPoint) => void
  /** Re-project persisted ball/window bounds to the latest viewport without overwriting storage. */
  reconcileViewport: () => void
  setRect: (rect: FloatingDocRect) => void
  resetRect: () => void
  /** Move a preview document into the workspace tab strip instead. */
  moveToWorkspaceTab: (path: string) => void
}

const initialBallAnchor = readStoredBallAnchor()

export const useFloatingDocStore = create<FloatingDocState>((set, get) => ({
  docPaths: [],
  activePath: null,
  terminalTabs: [],
  activeItem: null,
  mode: 'collapsed',
  ballPosition: readStoredBallPosition(initialBallAnchor),
  ballAnchor: initialBallAnchor,
  viewportVersion: 0,
  rect: readStoredRect(),

  openDocument: async (path, options = {}): Promise<void> => {
    await useEditorStore.getState().openFile(path)

    // The tab limit can silently refuse a new file; showing an empty preview
    // for it would hang on the loading state forever.
    if (!useEditorStore.getState().openFiles.has(path)) {
      throw new Error(`Unable to open ${path}`)
    }

    if (options.line && options.line > 0) {
      const lineNumber = options.line
      const columnNumber = Math.max(1, options.column ?? 1)
      useEditorStore.getState().updateCursorPosition(path, lineNumber, columnNumber)
      // Rendered views have no lines to reveal; only source editors scroll.
      if (useEditorStore.getState().openFiles.get(path)?.viewMode !== 'code') {
        useEditorStore.getState().setViewMode(path, 'code')
      }
      const detail = { filePath: path, lineNumber }
      ;(window as unknown as PendingRevealLineWindow)[PENDING_REVEAL_LINE_GLOBAL] = detail
      window.dispatchEvent(new CustomEvent(EDITOR_REVEAL_LINE_EVENT, { detail }))
    }

    set((state) => ({
      docPaths: state.docPaths.includes(path) ? state.docPaths : [...state.docPaths, path],
      activePath: path,
      activeItem: { kind: 'doc', path },
      mode: options.mode ?? (state.mode === 'fullscreen' ? 'fullscreen' : 'floating')
    }))
  },

  setActiveDoc: (path): void => {
    if (!get().docPaths.includes(path)) return
    set({ activePath: path, activeItem: { kind: 'doc', path } })
  },

  closeDocument: (path, options = {}): void => {
    const { docPaths, terminalTabs, activePath, activeItem, mode } = get()
    if (!docPaths.includes(path)) return
    const remaining = docPaths.filter((candidate) => candidate !== path)
    const next = resolveFallbackAfterDocRemoval(
      remaining,
      terminalTabs,
      docPaths,
      path,
      activeItem,
      activePath
    )
    const isEmpty = remaining.length === 0 && terminalTabs.length === 0
    set({
      docPaths: remaining,
      activePath: next.activePath,
      activeItem: next.activeItem,
      mode: isEmpty ? 'collapsed' : mode
    })
    if (options.discard) {
      const inPanes = getAllLeafPanes(useWorkspaceStore.getState().root).some((leaf) =>
        leaf.tabs.some((tab) => tab.type === 'editor' && tab.filePath === path)
      )
      if (!inPanes) {
        useEditorStore.getState().closeFile(path)
        return
      }
    }
    // Persisted open files outlive the preview unless a pane still shows them.
    releaseShownFile(path)
  },

  pruneMissingDocuments: (): void => {
    const { docPaths, terminalTabs, activePath, activeItem, mode } = get()
    if (docPaths.length === 0) return
    const { openFiles } = useEditorStore.getState()
    const remaining = docPaths.filter((path) => openFiles.has(path))
    if (remaining.length === docPaths.length) return
    let nextItem: FloatingActiveItem | null = activeItem
    let nextPath: string | null = activePath
    if (activeItem?.kind === 'doc' && !remaining.includes(activeItem.path)) {
      if (remaining.length > 0) {
        nextPath = remaining[0]
        nextItem = { kind: 'doc', path: remaining[0] }
      } else if (terminalTabs.length > 0) {
        nextPath = null
        nextItem = { kind: 'terminal', id: terminalTabs[terminalTabs.length - 1].id }
      } else {
        nextPath = null
        nextItem = null
      }
    } else if (!activeItem && remaining.length > 0) {
      nextPath = remaining[0]
      nextItem = { kind: 'doc', path: remaining[0] }
    } else if (remaining.length === 0 && activeItem?.kind !== 'terminal') {
      nextPath = null
    }
    const isEmpty = remaining.length === 0 && terminalTabs.length === 0
    set({
      docPaths: remaining,
      activePath: nextPath,
      activeItem: nextItem,
      mode: isEmpty ? 'collapsed' : mode
    })
  },

  closeAllDocuments: (): void => {
    const { docPaths, terminalTabs, activeItem, mode } = get()
    const nextItem =
      activeItem?.kind === 'terminal' && terminalTabs.some((tab) => tab.id === activeItem.id)
        ? activeItem
        : terminalTabs.length > 0
          ? ({ kind: 'terminal', id: terminalTabs[terminalTabs.length - 1].id } as const)
          : null
    set({
      docPaths: [],
      activePath: null,
      activeItem: nextItem,
      mode: terminalTabs.length === 0 ? 'collapsed' : mode
    })
    docPaths.forEach(releaseShownFile)
  },

  openTerminal: (options = {}): string => {
    const id = `floating-term-${terminalTabSeq++}`
    const existingCount = get().terminalTabs.length
    const title = options.title?.trim() || `Terminal ${existingCount + 1}`
    const tab: FloatingTerminalTab = {
      id,
      title,
      cwd: options.cwd,
      projectId: options.projectId,
      shell: options.shell,
      sessionKey: 1,
      ptyId: null,
      exited: false
    }
    set((state) => ({
      terminalTabs: [...state.terminalTabs, tab],
      activePath: null,
      activeItem: { kind: 'terminal', id },
      mode: options.mode ?? (state.mode === 'fullscreen' ? 'fullscreen' : 'floating')
    }))
    return id
  },

  setActiveTerminal: (id): void => {
    if (!get().terminalTabs.some((tab) => tab.id === id)) return
    set({ activePath: null, activeItem: { kind: 'terminal', id } })
  },

  setTerminalPtyId: (id, ptyId): void => {
    set((state) => ({
      terminalTabs: state.terminalTabs.map((tab) =>
        tab.id === id ? { ...tab, ptyId, exited: ptyId ? false : tab.exited } : tab
      )
    }))
  },

  setTerminalExited: (id, exited): void => {
    set((state) => ({
      terminalTabs: state.terminalTabs.map((tab) => (tab.id === id ? { ...tab, exited } : tab))
    }))
  },

  restartTerminal: (id): void => {
    const target = get().terminalTabs.find((tab) => tab.id === id)
    if (!target) return
    if (target.ptyId) {
      void terminalApi.terminate(target.ptyId).catch(() => undefined)
    }
    set((state) => ({
      terminalTabs: state.terminalTabs.map((tab) =>
        tab.id === id ? { ...tab, ptyId: null, exited: false, sessionKey: tab.sessionKey + 1 } : tab
      )
    }))
  },

  closeTerminal: (id): void => {
    const { terminalTabs, docPaths, activeItem, mode } = get()
    const index = terminalTabs.findIndex((tab) => tab.id === id)
    if (index === -1) return
    const removed = terminalTabs[index]
    const remainingTerminals = terminalTabs.filter((tab) => tab.id !== id)
    let nextItem: FloatingActiveItem | null = activeItem
    let nextPath: string | null = get().activePath
    if (activeItem?.kind === 'terminal' && activeItem.id === id) {
      const neighbour = remainingTerminals[index] ?? remainingTerminals[index - 1]
      if (neighbour) {
        nextItem = { kind: 'terminal', id: neighbour.id }
        nextPath = null
      } else if (docPaths.length > 0) {
        nextPath = docPaths[docPaths.length - 1]
        nextItem = { kind: 'doc', path: nextPath }
      } else {
        nextItem = null
        nextPath = null
      }
    }
    const isEmpty = remainingTerminals.length === 0 && docPaths.length === 0
    set({
      terminalTabs: remainingTerminals,
      activeItem: nextItem,
      activePath: nextPath,
      mode: isEmpty ? 'collapsed' : mode
    })
    if (removed.ptyId) {
      void terminalApi.terminate(removed.ptyId).catch(() => undefined)
    }
  },

  closeAllItems: (): void => {
    const { docPaths, terminalTabs } = get()
    set({
      docPaths: [],
      activePath: null,
      terminalTabs: [],
      activeItem: null,
      mode: 'collapsed'
    })
    docPaths.forEach(releaseShownFile)
    for (const tab of terminalTabs) {
      if (tab.ptyId) {
        void terminalApi.terminate(tab.ptyId).catch(() => undefined)
      }
    }
  },

  setMode: (mode): void => {
    set({ mode })
  },

  toggleCollapse: (): void => {
    const { mode } = get()
    set({ mode: mode === 'collapsed' ? 'floating' : 'collapsed' })
  },

  toggleFullscreen: (): void => {
    const { mode } = get()
    set({ mode: mode === 'fullscreen' ? 'floating' : 'fullscreen' })
  },

  setBallPosition: (position): void => {
    const viewport = currentViewport()
    const clamped = clampBallPosition(position, viewport)
    const anchor = ballAnchorFromPosition(clamped, viewport)
    rawStoredBallPosition = clamped
    set({ ballPosition: clamped, ballAnchor: anchor })
    writeStoredBallPosition(clamped)
    writeStoredBallAnchor(anchor)
  },

  reconcileViewport: (): void => {
    const viewport = currentViewport()
    set((state) => {
      let nextBallPosition = state.ballPosition
      if (state.ballAnchor) {
        nextBallPosition = resolveBallPositionFromAnchor(state.ballAnchor, viewport)
      } else if (rawStoredBallPosition) {
        nextBallPosition = clampBallPosition(rawStoredBallPosition, viewport)
      } else if (state.ballPosition) {
        nextBallPosition = clampBallPosition(state.ballPosition, viewport)
      }
      const nextRect = clampFloatingRect(rawStoredRect ?? state.rect, viewport)
      return {
        ballPosition: nextBallPosition,
        rect: nextRect,
        viewportVersion: state.viewportVersion + 1
      }
    })
  },

  setRect: (rect): void => {
    const clamped = clampFloatingRect(rect)
    rawStoredRect = clamped
    set({ rect: clamped })
    writeStoredRect(clamped)
  },

  resetRect: (): void => {
    const next = defaultRect()
    rawStoredRect = null
    set({ rect: next })
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(WINDOW_RECT_STORAGE_KEY)
      } catch {
        // Ignore storage errors.
      }
    }
  },

  moveToWorkspaceTab: (path): void => {
    const { docPaths, terminalTabs, activePath, activeItem, mode } = get()
    useWorkspaceStore.getState().addEditorTab(path)
    const remaining = docPaths.filter((candidate) => candidate !== path)
    const next = resolveFallbackAfterDocRemoval(
      remaining,
      terminalTabs,
      docPaths,
      path,
      activeItem,
      activePath
    )
    const isEmpty = remaining.length === 0 && terminalTabs.length === 0
    set({
      docPaths: remaining,
      activePath: next.activePath,
      activeItem: next.activeItem,
      mode: isEmpty ? 'collapsed' : mode
    })
  }
}))

/** Reset helper for tests: no documents/terminals, defaults, no stored position. */
export function resetFloatingDocStoreForTests(): void {
  terminalTabSeq = 1
  rawStoredBallPosition = null
  rawStoredRect = null
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(BALL_POSITION_STORAGE_KEY)
      window.localStorage.removeItem(BALL_ANCHOR_STORAGE_KEY)
      window.localStorage.removeItem(WINDOW_RECT_STORAGE_KEY)
    } catch {
      // Ignore storage errors in tests.
    }
  }
  useFloatingDocStore.setState({
    docPaths: [],
    activePath: null,
    terminalTabs: [],
    activeItem: null,
    mode: 'collapsed',
    ballPosition: null,
    ballAnchor: null,
    viewportVersion: 0,
    rect: defaultRect()
  })
}

/** Re-hydrate ball/rect state from localStorage for tests simulating an app restart. */
export function rehydrateFloatingDocStorageForTests(): void {
  const anchor = readStoredBallAnchor()
  rawStoredBallPosition = null
  rawStoredRect = null
  useFloatingDocStore.setState({
    ballAnchor: anchor,
    ballPosition: readStoredBallPosition(anchor),
    rect: readStoredRect(),
    viewportVersion: 0
  })
}
