import { createContext, useContext, useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/shallow'
import { useEditorStore } from '@/stores/editor-store'
import type { WorkspaceTab } from '@/stores/workspace-store'
import { editorTabId, findPaneById, useWorkspaceStore } from '@/stores/workspace-store'
import type { DragPayload, DropPosition, TabReorderPosition } from '@/types/workspace.types'

export interface DropPreviewTarget {
  paneId: string
  position: DropPosition
}

export interface ReorderPreview {
  paneId: string
  targetTabId: string
  position: TabReorderPosition
}

export interface PaneDndState {
  isDragging: boolean
  dragPayload: DragPayload | null
  previewTarget: DropPreviewTarget | null
  reorderPreview: ReorderPreview | null
}

export interface PaneDndActions {
  setPreviewTarget: (paneId: string, position: DropPosition) => void
  clearPreviewTarget: (paneId?: string, position?: DropPosition) => void
  setReorderPreview: (paneId: string, targetTabId: string, position: TabReorderPosition) => void
  clearReorderPreview: () => void
  startTabDrag: (tabId: string, paneId: string, event: React.DragEvent) => void
  startFileDrag: (filePath: string, event: React.DragEvent) => void
  handleDrop: (targetPaneId: string, position: DropPosition, event: React.DragEvent) => void
  /**
   * Drop a dragged tab onto another tab.
   *
   * `targetPaneId` is the pane whose tab bar received the drop, which is not
   * necessarily where the drag began — dropping onto a *different* pane's tab
   * bar moves the tab there and lands it at the position aimed at, rather than
   * doing nothing (which is what it used to do, making the one obvious gesture
   * for merging a torn-out tab back the one gesture that had no effect).
   */
  handleTabReorder: (
    targetPaneId: string,
    targetTabId: string,
    position: TabReorderPosition
  ) => void
}

export interface PaneDndContextValue extends PaneDndState, PaneDndActions {}

/**
 * Lightweight Zustand store holding volatile drag state so `dragOver` / preview
 * target updates only re-render the specific pane/tab subscribed to that slice,
 * never cascading through `WorkspaceLayout`, `FileTreeNode`, or non-hovered panes.
 */
export const usePaneDndStore = create<PaneDndState>(() => ({
  isDragging: false,
  dragPayload: null,
  previewTarget: null,
  reorderPreview: null
}))

const PaneDndActionsContext = createContext<PaneDndActions | null>(null)

const noop = (): void => {}

const fallbackActions: PaneDndActions = {
  setPreviewTarget: noop,
  clearPreviewTarget: noop,
  setReorderPreview: noop,
  clearReorderPreview: noop,
  startTabDrag: noop,
  startFileDrag: noop,
  handleDrop: noop,
  handleTabReorder: noop
}

const fallbackContext: PaneDndContextValue = {
  isDragging: false,
  dragPayload: null,
  previewTarget: null,
  reorderPreview: null,
  ...fallbackActions
}

function parseDragPayload(raw: string): DragPayload | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') {
      return null
    }

    const payload = parsed as Record<string, unknown>

    if (payload.type === 'tab') {
      if (typeof payload.tabId !== 'string' || typeof payload.sourcePaneId !== 'string') {
        return null
      }
      return {
        type: 'tab',
        tabId: payload.tabId,
        sourcePaneId: payload.sourcePaneId
      }
    }

    if (payload.type === 'file') {
      if (typeof payload.filePath !== 'string') {
        return null
      }
      return {
        type: 'file',
        filePath: payload.filePath
      }
    }

    return null
  } catch {
    return null
  }
}

function clearPreviewTargetAction(paneId?: string, position?: DropPosition): void {
  const current = usePaneDndStore.getState().previewTarget
  if (!current) return
  if (paneId && current.paneId !== paneId) return
  if (position && current.position !== position) return
  usePaneDndStore.setState({ previewTarget: null })
}

function setPreviewTargetAction(paneId: string, position: DropPosition): void {
  const current = usePaneDndStore.getState().previewTarget
  if (current?.paneId === paneId && current.position === position) return
  usePaneDndStore.setState({ previewTarget: { paneId, position } })
}

function setReorderPreviewAction(
  paneId: string,
  targetTabId: string,
  position: TabReorderPosition
): void {
  const current = usePaneDndStore.getState().reorderPreview
  if (
    current?.paneId === paneId &&
    current.targetTabId === targetTabId &&
    current.position === position
  ) {
    return
  }
  usePaneDndStore.setState({ reorderPreview: { paneId, targetTabId, position } })
}

function clearReorderPreviewAction(): void {
  if (usePaneDndStore.getState().reorderPreview === null) return
  usePaneDndStore.setState({ reorderPreview: null })
}

function endDragAction(): void {
  const state = usePaneDndStore.getState()
  if (
    !state.isDragging &&
    state.dragPayload === null &&
    state.previewTarget === null &&
    state.reorderPreview === null
  ) {
    return
  }
  usePaneDndStore.setState({
    isDragging: false,
    dragPayload: null,
    previewTarget: null,
    reorderPreview: null
  })
}

function startTabDragAction(tabId: string, paneId: string, event: React.DragEvent): void {
  const payload: DragPayload = {
    type: 'tab',
    tabId,
    sourcePaneId: paneId
  }
  event.dataTransfer.setData('application/json', JSON.stringify(payload))
  event.dataTransfer.effectAllowed = 'move'
  usePaneDndStore.setState({
    dragPayload: payload,
    isDragging: true,
    previewTarget: null
  })
}

function startFileDragAction(filePath: string, event: React.DragEvent): void {
  const payload: DragPayload = {
    type: 'file',
    filePath
  }
  event.dataTransfer.setData('application/json', JSON.stringify(payload))
  event.dataTransfer.effectAllowed = 'move'
  usePaneDndStore.setState({
    dragPayload: payload,
    isDragging: true,
    previewTarget: null
  })
}

function handleDropAction(
  targetPaneId: string,
  position: DropPosition,
  event: React.DragEvent
): void {
  let payload = usePaneDndStore.getState().dragPayload

  if (!payload) {
    const raw = event.dataTransfer.getData('application/json')
    if (raw) {
      payload = parseDragPayload(raw)
    }
  }

  if (!payload) {
    usePaneDndStore.setState({
      isDragging: false,
      dragPayload: null,
      previewTarget: null
    })
    return
  }

  const store = useWorkspaceStore.getState()

  if (payload.type === 'tab' && payload.tabId && payload.sourcePaneId) {
    if (position === 'center') {
      store.moveTabToPane(payload.tabId, payload.sourcePaneId, targetPaneId)
    } else {
      store.moveTabToNewSplit(payload.tabId, payload.sourcePaneId, targetPaneId, position)
    }
  }

  if (payload.type === 'file' && payload.filePath) {
    const filePath = payload.filePath
    void useEditorStore
      .getState()
      .openFile(filePath)
      .then(() => {
        const currentStore = useWorkspaceStore.getState()
        const tabId = editorTabId(filePath)
        const tab: WorkspaceTab = { type: 'editor', id: tabId, filePath }

        if (position === 'center') {
          currentStore.addTabToPane(targetPaneId, tab)
          return
        }

        const direction = position === 'left' || position === 'right' ? 'horizontal' : 'vertical'
        currentStore.splitPane(targetPaneId, direction, tab, position)
      })
      .catch(() => {
        // File couldn't be opened (binary, too large, etc.) — silently ignore
      })
  }

  usePaneDndStore.setState({
    isDragging: false,
    dragPayload: null,
    previewTarget: null
  })
}

function handleTabReorderAction(
  targetPaneId: string,
  targetTabId: string,
  position: TabReorderPosition
): void {
  const dragPayload = usePaneDndStore.getState().dragPayload
  if (dragPayload?.type !== 'tab' || !dragPayload.tabId || !dragPayload.sourcePaneId) {
    return
  }

  const sourceTabId = dragPayload.tabId
  const sourcePaneId = dragPayload.sourcePaneId

  // Don't reorder if dropping on self
  if (sourceTabId === targetTabId) {
    return
  }

  const store = useWorkspaceStore.getState()
  const targetPane = findPaneById(store.root, targetPaneId)

  if (targetPane?.type !== 'leaf') {
    return
  }

  const tabs = targetPane.tabs
  const targetIndex = tabs.findIndex((t: WorkspaceTab) => t.id === targetTabId)

  if (targetIndex === -1) {
    return
  }

  // Cross-pane: the tab is not in this list yet, so the drop index is read
  // straight off the target — nothing is being removed ahead of it first.
  if (sourcePaneId !== targetPaneId) {
    store.moveTabToPane(
      sourceTabId,
      sourcePaneId,
      targetPaneId,
      position === 'after' ? targetIndex + 1 : targetIndex
    )
    // The source tab unmounts with this move, so its `dragend` never
    // reaches `document`; end the drag here.
    endDragAction()
    return
  }

  const sourceIndex = tabs.findIndex((t: WorkspaceTab) => t.id === sourceTabId)
  if (sourceIndex === -1) {
    return
  }

  // Calculate new order
  const newTabs = [...tabs]
  const [movedTab] = newTabs.splice(sourceIndex, 1)

  // Adjust target index if source was before target
  let insertIndex = targetIndex
  if (sourceIndex < targetIndex) {
    insertIndex = targetIndex - 1
  }

  // Add offset for 'after' position
  if (position === 'after') {
    insertIndex += 1
  }

  newTabs.splice(insertIndex, 0, movedTab)

  store.reorderTabsInPane(
    targetPaneId,
    newTabs.map((t: WorkspaceTab) => t.id)
  )
  clearReorderPreviewAction()
}

/** Stable singleton actions reference — never changes across renders. */
const stablePaneDndActions: PaneDndActions = {
  setPreviewTarget: setPreviewTargetAction,
  clearPreviewTarget: clearPreviewTargetAction,
  setReorderPreview: setReorderPreviewAction,
  clearReorderPreview: clearReorderPreviewAction,
  startTabDrag: startTabDragAction,
  startFileDrag: startFileDragAction,
  handleDrop: handleDropAction,
  handleTabReorder: handleTabReorderAction
}

/**
 * Subscribe ONLY to stable drag-and-drop actions (zero re-renders on drag state
 * changes or parent layout updates). Preferred for drag sources such as `FileTreeNode`.
 */
export function usePaneDndActions(): PaneDndActions {
  const ctx = useContext(PaneDndActionsContext)
  return ctx ?? fallbackActions
}

/** Granular selector: true only while this specific pane is the active drop preview target. */
export function useIsPaneDropTarget(paneId: string): boolean {
  const mounted = useContext(PaneDndActionsContext) !== null
  const isTarget = usePaneDndStore((state) => state.previewTarget?.paneId === paneId)
  return mounted && isTarget
}

/** Granular selector: returns the tab reorder preview only when it targets this specific pane. */
export function useTabReorderPreview(paneId: string): ReorderPreview | null {
  const mounted = useContext(PaneDndActionsContext) !== null
  const preview = usePaneDndStore((state) =>
    state.reorderPreview?.paneId === paneId ? state.reorderPreview : null
  )
  return mounted ? preview : null
}

/**
 * Backwards-compatible combined hook. Returns a memoized value combining
 * volatile drag state from `usePaneDndStore` with stable actions.
 */
export function usePaneDnd(): PaneDndContextValue {
  const actions = useContext(PaneDndActionsContext)
  const { isDragging, dragPayload, previewTarget, reorderPreview } = usePaneDndStore(
    useShallow((state) => ({
      isDragging: state.isDragging,
      dragPayload: state.dragPayload,
      previewTarget: state.previewTarget,
      reorderPreview: state.reorderPreview
    }))
  )

  return useMemo<PaneDndContextValue>(() => {
    if (!actions) return fallbackContext
    return {
      isDragging,
      dragPayload,
      previewTarget,
      reorderPreview,
      ...actions
    }
  }, [actions, isDragging, dragPayload, previewTarget, reorderPreview])
}

interface PaneDndProviderProps {
  children: React.ReactNode
}

export function PaneDndProvider({ children }: PaneDndProviderProps): React.JSX.Element {
  // Track drag state via document-level events without subscribing the provider
  // itself to volatile drag state (preventing full-tree provider re-renders).
  useEffect(() => {
    let staleListenersAttached = false

    const endStaleDrag = (event: PointerEvent): void => {
      if (event.type === 'pointerdown' || event.buttons === 0) {
        endDragAction()
      }
    }

    const syncStaleDragListeners = (dragging: boolean): void => {
      if (dragging && !staleListenersAttached) {
        staleListenersAttached = true
        // `dragend` is dispatched on the drag source. When the drop removed that
        // element (a tab moved to another pane), the event never reaches `document`,
        // and every pane kept its drop overlay: terminals went on printing beneath
        // it while scrolling, selection and paste stopped working. The page gets no
        // pointer events during a drag, so a pointer event with no button held means
        // the drag is long over.
        document.addEventListener('pointermove', endStaleDrag)
        document.addEventListener('pointerdown', endStaleDrag)
      } else if (!dragging && staleListenersAttached) {
        staleListenersAttached = false
        document.removeEventListener('pointermove', endStaleDrag)
        document.removeEventListener('pointerdown', endStaleDrag)
      }
    }

    document.addEventListener('dragend', endDragAction)
    syncStaleDragListeners(usePaneDndStore.getState().isDragging)

    const unsubscribe = usePaneDndStore.subscribe((state, prev) => {
      if (state.isDragging !== prev.isDragging) {
        syncStaleDragListeners(state.isDragging)
      }
    })

    return () => {
      unsubscribe()
      document.removeEventListener('dragend', endDragAction)
      syncStaleDragListeners(false)
      endDragAction()
    }
  }, [])

  return (
    <PaneDndActionsContext.Provider value={stablePaneDndActions}>
      {children}
    </PaneDndActionsContext.Provider>
  )
}
