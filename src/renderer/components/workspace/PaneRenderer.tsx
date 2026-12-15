import type { ShellInfo } from '@shared/types/ipc.types'
import { memo, useCallback, useEffect, useRef } from 'react'
import type { ImperativePanelGroupHandle } from 'react-resizable-panels'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import {
  canShortcutRunInContext,
  matchesShortcut,
  shouldAppHandleTerminalShortcut,
  useKeyboardShortcutsStore
} from '@/stores/keyboard-shortcuts-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { LeafNode, PaneNode, SplitNode } from '@/types/workspace.types'
import { PaneContent } from './PaneContent'

export const EQUALIZE_PANE_SIZES_EVENT = 'se:equalize-pane-sizes'
export const RESIZE_PANE_EVENT = 'se:resize-pane'
export type PaneResizeDirection = 'left' | 'right' | 'up' | 'down'

const MIN_PANE_SIZE_PERCENT = 10
const DEFAULT_KEYBOARD_RESIZE_STEP_PERCENT = 5

/** Return equal percentage sizes summing to 100 for `count` sibling panes. */
export function equalizeSplitSizes(count: number): number[] {
  if (count <= 0) return []
  const base = Math.floor((100 / count) * 100) / 100
  const sizes = Array.from({ length: count }, () => base)
  const remainder = Number((100 - base * count).toFixed(2))
  sizes[count - 1] = Number((sizes[count - 1] + remainder).toFixed(2))
  return sizes
}

/** Walk the pane tree and collect equalized sizes for every split node. */
export function collectEqualizedSplits(
  root: PaneNode
): Array<{ splitId: string; sizes: number[] }> {
  if (root.type === 'leaf') return []
  const current = {
    splitId: root.id,
    sizes: equalizeSplitSizes(root.children.length)
  }
  const nested = root.children.flatMap(collectEqualizedSplits)
  return [current, ...nested]
}

function containsPane(node: PaneNode, paneId: string): boolean {
  if (node.id === paneId) return true
  if (node.type === 'leaf') return false
  return node.children.some((child) => containsPane(child, paneId))
}

/**
 * Find the nearest ancestor split matching `direction` for `activePaneId` and
 * compute updated sibling sizes adjusted by `stepPercent` (clamped to `minSize`).
 */
export function computeKeyboardPaneResize(
  root: PaneNode,
  activePaneId: string,
  direction: PaneResizeDirection,
  stepPercent: number = DEFAULT_KEYBOARD_RESIZE_STEP_PERCENT
): { splitId: string; sizes: number[] } | null {
  const targetAxis = direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical'

  const findPath = (node: PaneNode, acc: SplitNode[]): SplitNode[] | null => {
    if (node.id === activePaneId) return acc
    if (node.type === 'leaf') return null
    for (const child of node.children) {
      const found = findPath(child, [...acc, node])
      if (found) return found
    }
    return null
  }

  const ancestors = findPath(root, [])
  if (!ancestors || ancestors.length === 0) return null

  // Walk from nearest parent upward for a split along the requested axis
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const split = ancestors[i]
    if (split.direction !== targetAxis || split.children.length < 2) continue

    const childIdx = split.children.findIndex((child) => containsPane(child, activePaneId))
    if (childIdx === -1) continue

    const currentSizes =
      split.sizes.length === split.children.length
        ? [...split.sizes]
        : equalizeSplitSizes(split.children.length)

    // Choose which boundary to move:
    // - If not the last child, adjust boundary between childIdx and childIdx + 1.
    // - If last child, adjust boundary between childIdx - 1 and childIdx.
    const isLastChild = childIdx === split.children.length - 1
    const primaryIdx = isLastChild ? childIdx - 1 : childIdx
    const secondaryIdx = primaryIdx + 1

    const growsPrimary = direction === 'right' || direction === 'down'
    const rawDelta = growsPrimary ? stepPercent : -stepPercent

    const pairSum = currentSizes[primaryIdx] + currentSizes[secondaryIdx]
    const nextPrimary = Math.min(
      pairSum - MIN_PANE_SIZE_PERCENT,
      Math.max(MIN_PANE_SIZE_PERCENT, currentSizes[primaryIdx] + rawDelta)
    )
    const nextSecondary = Number((pairSum - nextPrimary).toFixed(2))
    const roundedPrimary = Number(nextPrimary.toFixed(2))

    if (
      Math.abs(roundedPrimary - currentSizes[primaryIdx]) < 0.01 &&
      Math.abs(nextSecondary - currentSizes[secondaryIdx]) < 0.01
    ) {
      return null
    }

    currentSizes[primaryIdx] = roundedPrimary
    currentSizes[secondaryIdx] = nextSecondary
    return { splitId: split.id, sizes: currentSizes }
  }

  return null
}

/** Equalize all split nodes in the current workspace store. */
export function equalizeAllPanes(): boolean {
  const workspace = useWorkspaceStore.getState()
  const updates = collectEqualizedSplits(workspace.root)
  if (updates.length === 0) return false
  for (const update of updates) {
    workspace.updatePaneSizes(update.splitId, update.sizes)
  }
  return true
}

/** Resize the active pane by one keyboard step along `direction`. */
export function resizeActivePaneByKeyboard(
  direction: PaneResizeDirection,
  stepPercent: number = DEFAULT_KEYBOARD_RESIZE_STEP_PERCENT
): boolean {
  const workspace = useWorkspaceStore.getState()
  if (!workspace.activePaneId) return false
  const next = computeKeyboardPaneResize(
    workspace.root,
    workspace.activePaneId,
    direction,
    stepPercent
  )
  if (!next) return false
  workspace.updatePaneSizes(next.splitId, next.sizes)
  return true
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

const RESIZE_DIRECTION_SHORTCUTS: ReadonlyArray<{
  id: 'resizePaneLeft' | 'resizePaneRight' | 'resizePaneUp' | 'resizePaneDown'
  direction: PaneResizeDirection
}> = [
  { id: 'resizePaneLeft', direction: 'left' },
  { id: 'resizePaneRight', direction: 'right' },
  { id: 'resizePaneUp', direction: 'up' },
  { id: 'resizePaneDown', direction: 'down' }
]

let paneResizeListenersMounted = 0

function usePaneResizeShortcuts(): void {
  useEffect(() => {
    paneResizeListenersMounted += 1
    if (paneResizeListenersMounted > 1) {
      return () => {
        paneResizeListenersMounted = Math.max(0, paneResizeListenersMounted - 1)
      }
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      const shortcutStore = useKeyboardShortcutsStore.getState()
      const inTextField = isEditableTarget(event.target)

      const eqShortcut = shortcutStore.shortcuts.equalizePaneSizes
      const eqKey = eqShortcut?.customKey ?? eqShortcut?.defaultKey
      if (
        eqKey &&
        matchesShortcut(event, eqKey) &&
        canShortcutRunInContext(eqShortcut, { inTextField }) &&
        shouldAppHandleTerminalShortcut('equalizePaneSizes', shortcutStore.terminalShortcutPolicy)
      ) {
        if (equalizeAllPanes()) {
          event.preventDefault()
        }
        return
      }

      for (const entry of RESIZE_DIRECTION_SHORTCUTS) {
        const shortcut = shortcutStore.shortcuts[entry.id]
        const activeKey = shortcut?.customKey ?? shortcut?.defaultKey
        if (!activeKey || !matchesShortcut(event, activeKey)) continue
        if (!canShortcutRunInContext(shortcut, { inTextField })) return
        if (!shouldAppHandleTerminalShortcut(entry.id, shortcutStore.terminalShortcutPolicy)) return
        if (resizeActivePaneByKeyboard(entry.direction)) {
          event.preventDefault()
        }
        return
      }
    }

    const handleEqualizeEvent = (): void => {
      equalizeAllPanes()
    }

    const handleResizeEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ direction?: PaneResizeDirection; step?: number }>)
        .detail
      if (!detail?.direction) return
      resizeActivePaneByKeyboard(detail.direction, detail.step)
    }

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener(EQUALIZE_PANE_SIZES_EVENT, handleEqualizeEvent)
    window.addEventListener(RESIZE_PANE_EVENT, handleResizeEvent)
    return () => {
      paneResizeListenersMounted = Math.max(0, paneResizeListenersMounted - 1)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener(EQUALIZE_PANE_SIZES_EVENT, handleEqualizeEvent)
      window.removeEventListener(RESIZE_PANE_EVENT, handleResizeEvent)
    }
  }, [])
}

function layoutsNearlyEqual(a: readonly number[] | null, b: readonly number[]): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (Math.abs(a[i] - b[i]) > 0.15) return false
  }
  return true
}

interface PaneRendererProps {
  node: PaneNode
  onAddTerminal?: (paneId: string, shell?: ShellInfo) => void
  onSplitTerminal?: (paneId: string, position: 'left' | 'right' | 'top' | 'bottom') => void
  onAddBrowserTab?: (paneId: string) => void
  onCloseTerminal?: (id: string, tabId: string) => void
  onTerminateTerminal?: (id: string, tabId: string) => void
  onRenameTerminal?: (id: string, name: string) => void
  onCloseEditorTab?: (filePath: string) => void
  closingTerminalIds?: string[]
  defaultShell?: string
}

export function PaneRenderer({
  node,
  onAddTerminal,
  onSplitTerminal,
  onAddBrowserTab,
  onCloseTerminal,
  onTerminateTerminal,
  onRenameTerminal,
  onCloseEditorTab,
  closingTerminalIds,
  defaultShell
}: PaneRendererProps): React.JSX.Element {
  usePaneResizeShortcuts()

  if (node.type === 'leaf') {
    return (
      <PaneLeafRenderer
        pane={node}
        onAddTerminal={onAddTerminal}
        onSplitTerminal={onSplitTerminal}
        onAddBrowserTab={onAddBrowserTab}
        onCloseTerminal={onCloseTerminal}
        onTerminateTerminal={onTerminateTerminal}
        onRenameTerminal={onRenameTerminal}
        onCloseEditorTab={onCloseEditorTab}
        closingTerminalIds={closingTerminalIds}
        defaultShell={defaultShell}
      />
    )
  }
  return (
    <PaneSplitRenderer
      node={node}
      onAddTerminal={onAddTerminal}
      onSplitTerminal={onSplitTerminal}
      onAddBrowserTab={onAddBrowserTab}
      onCloseTerminal={onCloseTerminal}
      onTerminateTerminal={onTerminateTerminal}
      onRenameTerminal={onRenameTerminal}
      onCloseEditorTab={onCloseEditorTab}
      closingTerminalIds={closingTerminalIds}
      defaultShell={defaultShell}
    />
  )
}

interface PaneLeafRendererProps {
  pane: LeafNode
  onAddTerminal?: (paneId: string, shell?: ShellInfo) => void
  onSplitTerminal?: (paneId: string, position: 'left' | 'right' | 'top' | 'bottom') => void
  onAddBrowserTab?: (paneId: string) => void
  onCloseTerminal?: (id: string, tabId: string) => void
  onTerminateTerminal?: (id: string, tabId: string) => void
  onRenameTerminal?: (id: string, name: string) => void
  onCloseEditorTab?: (filePath: string) => void
  closingTerminalIds?: string[]
  defaultShell?: string
}

const PaneLeafRenderer = memo(
  ({
    pane,
    onAddTerminal,
    onSplitTerminal,
    onAddBrowserTab,
    onCloseTerminal,
    onTerminateTerminal,
    onRenameTerminal,
    onCloseEditorTab,
    closingTerminalIds,
    defaultShell
  }: PaneLeafRendererProps): React.JSX.Element => {
    return (
      <ErrorBoundary context="terminalPane">
        <PaneContent
          pane={pane}
          onAddTerminal={onAddTerminal}
          onSplitTerminal={onSplitTerminal}
          onAddBrowserTab={onAddBrowserTab}
          onCloseTerminal={onCloseTerminal}
          onTerminateTerminal={onTerminateTerminal}
          onRenameTerminal={onRenameTerminal}
          onCloseEditorTab={onCloseEditorTab}
          closingTerminalIds={closingTerminalIds}
          defaultShell={defaultShell}
        />
      </ErrorBoundary>
    )
  }
)

interface PaneSplitRendererProps {
  node: SplitNode
  onAddTerminal?: (paneId: string, shell?: ShellInfo) => void
  onSplitTerminal?: (paneId: string, position: 'left' | 'right' | 'top' | 'bottom') => void
  onAddBrowserTab?: (paneId: string) => void
  onCloseTerminal?: (id: string, tabId: string) => void
  onTerminateTerminal?: (id: string, tabId: string) => void
  onRenameTerminal?: (id: string, name: string) => void
  onCloseEditorTab?: (filePath: string) => void
  closingTerminalIds?: string[]
  defaultShell?: string
}

const PaneSplitRenderer = memo(
  ({
    node,
    onAddTerminal,
    onSplitTerminal,
    onAddBrowserTab,
    onCloseTerminal,
    onTerminateTerminal,
    onRenameTerminal,
    onCloseEditorTab,
    closingTerminalIds,
    defaultShell
  }: PaneSplitRendererProps): React.JSX.Element => {
    const updatePaneSizes = useWorkspaceStore((state) => state.updatePaneSizes)
    const panelGroupRef = useRef<ImperativePanelGroupHandle | null>(null)
    const pendingSizesRef = useRef<number[] | null>(null)
    const lastReportedLayoutRef = useRef<number[] | null>(null)
    const isDraggingRef = useRef(false)

    // Sync programmatic size changes (equalize / keyboard resize) into the mounted PanelGroup
    useEffect(() => {
      if (isDraggingRef.current) return
      if (node.sizes.length !== node.children.length) return
      if (layoutsNearlyEqual(lastReportedLayoutRef.current, node.sizes)) return
      const handle = panelGroupRef.current
      if (!handle) return
      try {
        lastReportedLayoutRef.current = [...node.sizes]
        handle.setLayout(node.sizes)
      } catch {
        // Ignore if panel group hasn't finished registering panels yet.
      }
    }, [node.sizes, node.children.length])

    const handleLayout = useCallback(
      (sizes: number[]) => {
        lastReportedLayoutRef.current = sizes
        pendingSizesRef.current = sizes
        // Only commit to store when not actively dragging to prevent
        // re-render feedback loop that fights with the drag direction
        if (!isDraggingRef.current) {
          updatePaneSizes(node.id, sizes)
          pendingSizesRef.current = null
        }
      },
      [node.id, updatePaneSizes]
    )

    const handleDragging = useCallback(
      (dragging: boolean) => {
        isDraggingRef.current = dragging
        if (!dragging && pendingSizesRef.current) {
          // Drag ended — flush pending sizes to the store
          updatePaneSizes(node.id, pendingSizesRef.current)
          pendingSizesRef.current = null
        }
      },
      [node.id, updatePaneSizes]
    )

    const handleDoubleClickDivider = useCallback(() => {
      const equalized = equalizeSplitSizes(node.children.length)
      updatePaneSizes(node.id, equalized)
    }, [node.children.length, node.id, updatePaneSizes])

    useEffect(() => {
      return () => {
        // If this split unmounts while a drag is active, do not leak drag state
        isDraggingRef.current = false
        pendingSizesRef.current = null
      }
    }, [])

    return (
      <ResizablePanelGroup
        data-canvas-shell=""
        ref={panelGroupRef}
        id={node.id}
        direction={node.direction}
        onLayout={handleLayout}
        className="bg-sidebar"
      >
        {node.children.map((child, index) => (
          <PaneRendererPanel
            key={child.id}
            child={child}
            panelOrder={index}
            defaultSize={node.sizes[index] ?? 50}
            isLast={index === node.children.length - 1}
            onDragging={handleDragging}
            onDoubleClickDivider={handleDoubleClickDivider}
            onAddTerminal={onAddTerminal}
            onSplitTerminal={onSplitTerminal}
            onAddBrowserTab={onAddBrowserTab}
            onCloseTerminal={onCloseTerminal}
            onTerminateTerminal={onTerminateTerminal}
            onRenameTerminal={onRenameTerminal}
            onCloseEditorTab={onCloseEditorTab}
            closingTerminalIds={closingTerminalIds}
            defaultShell={defaultShell}
          />
        ))}
      </ResizablePanelGroup>
    )
  }
)

interface PaneRendererPanelProps {
  child: PaneNode
  panelOrder: number
  defaultSize: number
  isLast: boolean
  onDragging: (isDragging: boolean) => void
  onDoubleClickDivider?: () => void
  onAddTerminal?: (paneId: string, shell?: ShellInfo) => void
  onSplitTerminal?: (paneId: string, position: 'left' | 'right' | 'top' | 'bottom') => void
  onAddBrowserTab?: (paneId: string) => void
  onCloseTerminal?: (id: string, tabId: string) => void
  onTerminateTerminal?: (id: string, tabId: string) => void
  onRenameTerminal?: (id: string, name: string) => void
  onCloseEditorTab?: (filePath: string) => void
  closingTerminalIds?: string[]
  defaultShell?: string
}

const PaneRendererPanel = memo(
  ({
    child,
    panelOrder,
    defaultSize,
    isLast,
    onDragging,
    onDoubleClickDivider,
    onAddTerminal,
    onSplitTerminal,
    onAddBrowserTab,
    onCloseTerminal,
    onTerminateTerminal,
    onRenameTerminal,
    onCloseEditorTab,
    closingTerminalIds,
    defaultShell
  }: PaneRendererPanelProps): React.JSX.Element => {
    return (
      <>
        <ResizablePanel
          data-canvas-shell=""
          id={child.id}
          order={panelOrder}
          defaultSize={defaultSize}
          minSize={MIN_PANE_SIZE_PERCENT}
        >
          <PaneRenderer
            node={child}
            onAddTerminal={onAddTerminal}
            onSplitTerminal={onSplitTerminal}
            onAddBrowserTab={onAddBrowserTab}
            onCloseTerminal={onCloseTerminal}
            onTerminateTerminal={onTerminateTerminal}
            onRenameTerminal={onRenameTerminal}
            onCloseEditorTab={onCloseEditorTab}
            closingTerminalIds={closingTerminalIds}
            defaultShell={defaultShell}
          />
        </ResizablePanel>
        {!isLast && (
          <ResizableHandle
            onDragging={onDragging}
            onDoubleClick={onDoubleClickDivider}
            className="bg-border/45 hover:bg-primary/40 data-[resize-handle-state=hover]:bg-primary/40 data-[resize-handle-state=drag]:bg-primary/70"
          />
        )}
      </>
    )
  }
)
