import type { DirectoryEntry } from '@shared/types/filesystem.types'
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { createContext, memo, useContext, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { CollapseExpandMotion } from '@/components/ui/collapse-expand-motion'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import * as paneDndModule from '@/hooks/use-pane-dnd'
import { useTreeLongPressDrag } from '@/hooks/use-tree-long-press-drag'
import { isFilePasteboardSupported } from '@/lib/file-pasteboard'
import { cn } from '@/lib/utils'
import * as editorStoreModule from '@/stores/editor-store'
import { isRejectedMove, useFileExplorerStore } from '@/stores/file-explorer-store'
import type { AppSettings } from '@/types/settings'
import { MaterialFileIcon } from './MaterialFileIcon'

/** Distinct from the pane DnD payload so neither drop target claims the other's drag. */
const TREE_MOVE_MIME = 'application/x-se-tree-move'

function resolveOptionalExport<T>(getter: () => T | undefined): T | undefined {
  try {
    return getter()
  } catch {
    return undefined
  }
}

/**
 * Resolve stable pane DnD actions without subscribing to volatile drag state.
 * Falls back to `usePaneDnd` only when a test module mock stubs `usePaneDnd`
 * without exporting `usePaneDndActions`.
 */
const useFileTreePaneDndActions: () => Pick<paneDndModule.PaneDndActions, 'startFileDrag'> =
  resolveOptionalExport(() =>
    typeof paneDndModule.usePaneDndActions === 'function'
      ? paneDndModule.usePaneDndActions
      : undefined
  ) ?? paneDndModule.usePaneDnd

/**
 * Atomic boolean selector for whether `path` is the currently active editor file.
 * Switching editor tabs only re-renders the 2 rows whose boolean flips, instead
 * of every visible tree row. Falls back to `useActiveFilePath` when a unit test
 * mocks only that hook on `@/stores/editor-store`.
 */
const useIsActiveEditorFile: (path: string, isDir: boolean) => boolean =
  resolveOptionalExport(() =>
    typeof editorStoreModule.useEditorStore === 'function'
      ? (path: string, isDir: boolean) =>
          editorStoreModule.useEditorStore(
            (state) =>
              !isDir && state.activeFilePath !== null && isSameTreePath(state.activeFilePath, path)
          )
      : undefined
  ) ??
  ((path: string, isDir: boolean) => {
    const activeFilePath = editorStoreModule.useActiveFilePath()
    return !isDir && activeFilePath !== null && isSameTreePath(activeFilePath, path)
  })

/**
 * Where the explorer's single inline name input sits in the tree, so it
 * appears inside the folder being created in (or over the row being renamed)
 * instead of trailing the whole tree.
 */
export interface InlineInputPlacement {
  /** Directory a new entry is being created in; the input leads its children. */
  createIn?: string
  /** Entry being renamed; the input replaces its row. */
  renaming?: string
  render: (depth: number) => ReactNode
}

export const InlineInputContext = createContext<InlineInputPlacement | null>(null)

export function isSameTreePath(a: string, b: string): boolean {
  return a.replace(/\\/g, '/') === b.replace(/\\/g, '/')
}

/**
 * A drag of files from outside the app (Finder). In-tree drags always carry
 * `dragPaths`, so an external one is a file drag without them.
 */
export function isExternalFileDrag(e: React.DragEvent, dragPaths: string[]): boolean {
  return (
    dragPaths.length === 0 &&
    isFilePasteboardSupported() &&
    Array.from(e.dataTransfer.types).includes('Files')
  )
}

interface FileTreeNodeProps {
  entry: DirectoryEntry
  depth: number
  isExpanded: boolean
  isSelected: boolean
  isLoading: boolean
  children?: DirectoryEntry[]
  /** When true, renders only this single row (used by virtualized flat lists). */
  flat?: boolean
  appearanceMode?: AppSettings['appearanceMode']
  onToggle: (path: string) => void
  onSelect: (path: string) => void
  onContextMenu: (e: React.MouseEvent, entry: DirectoryEntry) => void
  onClick?: (e: React.MouseEvent, entry: DirectoryEntry) => void
  /**
   * Builds the declarative `<ContextMenuContent>` for this node. When
   * provided, the row is wrapped in `<ContextMenu><ContextMenuTrigger
   * asChild>` so right-click opens the Radix menu at the pointer; the
   * `onContextMenu` prop still seeds selection + stops the global trigger.
   */
  renderContextMenu?: (entry: DirectoryEntry) => ReactNode
}

export const FileTreeNode = memo(function FileTreeNode({
  entry,
  depth,
  isExpanded,
  isSelected,
  isLoading,
  children,
  flat = false,
  appearanceMode,
  onToggle,
  onSelect,
  onContextMenu,
  onClick,
  renderContextMenu
}: FileTreeNodeProps): React.JSX.Element {
  const { t } = useTranslation('projects')
  const isDir = entry.type === 'directory'
  const isActiveFile = useIsActiveEditorFile(entry.path, isDir)
  const isIgnored = entry.ignored === true
  const suppressTreeAnimations = useFileExplorerStore((state) =>
    flat ? true : state.suppressTreeAnimations
  )
  const { startFileDrag } = useFileTreePaneDndActions()
  const inlineInput = useContext(InlineInputContext)
  const isRenaming = !!inlineInput?.renaming && isSameTreePath(inlineInput.renaming, entry.path)
  const createSlot =
    !flat && isDir && inlineInput?.createIn && isSameTreePath(inlineInput.createIn, entry.path)
      ? inlineInput.render(depth + 1)
      : null
  const [isDropTarget, setIsDropTarget] = useState(false)
  const [showTooltip, setShowTooltip] = useState(false)
  const tooltipTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (tooltipTimerRef.current !== null) {
        window.clearTimeout(tooltipTimerRef.current)
      }
    }
  }, [])

  const getDraggedPaths = (): string[] => {
    const { selectedPaths } = useFileExplorerStore.getState()
    return selectedPaths.has(entry.path) && selectedPaths.size > 1
      ? Array.from(selectedPaths)
      : [entry.path]
  }

  const handleClick = (e: React.MouseEvent): void => {
    // Pass click event if handler provided (for multi-select handling)
    if (onClick) {
      onClick(e, entry)
      return
    }

    if (isDir) {
      onToggle(entry.path)
    } else {
      onSelect(entry.path)
    }
  }

  const handleDragStart = (e: React.DragEvent): void => {
    // Dragging a row inside a multi-selection moves the whole selection, the
    // same rule the context menu's delete already follows.
    const dragged = getDraggedPaths()
    useFileExplorerStore.getState().beginEntryDrag(dragged)
    e.dataTransfer.setData(TREE_MOVE_MIME, JSON.stringify(dragged))
    e.dataTransfer.effectAllowed = 'move'

    // Files keep their existing "drop onto a pane to open it" payload; the two
    // live under different MIME types so neither drop target sees the other's.
    if (!isDir) startFileDrag(entry.path, e)
  }

  const handleDragEnd = (): void => {
    useFileExplorerStore.getState().endEntryDrag()
    setIsDropTarget(false)
  }

  function reportMoveError(error: string | null): void {
    if (error) toast.error(t('fileContext.moveFailed'), { description: error })
  }

  // Touch never fires HTML5 drag events, so the same move is reachable there
  // by holding the row and dragging with a finger.
  const longPress = useTreeLongPressDrag({
    getDragPaths: getDraggedPaths,
    onDragStart: (paths) => useFileExplorerStore.getState().beginEntryDrag(paths),
    onDrop: (paths, target) => {
      const store = useFileExplorerStore.getState()
      store.endEntryDrag()
      void store.moveEntries(paths, target.path).then(reportMoveError)
    },
    onCancel: () => useFileExplorerStore.getState().endEntryDrag()
  })

  // Files dropped from Finder land in this folder, or beside this file.
  const externalDropTarget = isDir ? entry.path : entry.path.slice(0, entry.path.lastIndexOf('/'))

  const handleDragOver = (e: React.DragEvent): void => {
    const { dragPaths } = useFileExplorerStore.getState()
    if (isExternalFileDrag(e, dragPaths)) {
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'copy'
      setIsDropTarget(true)
      return
    }
    const acceptsDrop = isDir && dragPaths.some((path) => !isRejectedMove(path, entry.path))
    if (!acceptsDrop) return
    // dataTransfer is in protected mode during dragover, so the decision has
    // to come from the store payload, not from reading the transfer.
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'move'
    setIsDropTarget(true)
  }

  const handleDragLeave = (): void => {
    setIsDropTarget(false)
  }

  const handleDrop = (e: React.DragEvent): void => {
    const store = useFileExplorerStore.getState()
    const { dragPaths } = store
    if (isExternalFileDrag(e, dragPaths)) {
      e.preventDefault()
      e.stopPropagation()
      setIsDropTarget(false)
      const names = Array.from(e.dataTransfer.files, (file) => file.name)
      void store.importDroppedFiles(externalDropTarget, names).then((error) => {
        if (error) toast.error(t('fileContext.dropFailed'), { description: error })
      })
      return
    }
    const acceptsDrop = isDir && dragPaths.some((path) => !isRejectedMove(path, entry.path))
    if (!acceptsDrop) return
    e.preventDefault()
    e.stopPropagation()
    const paths = dragPaths
    store.endEntryDrag()
    setIsDropTarget(false)
    void store.moveEntries(paths, entry.path).then(reportMoveError)
  }

  const handleMouseEnter = (): void => {
    if (tooltipTimerRef.current !== null) {
      window.clearTimeout(tooltipTimerRef.current)
    }

    tooltipTimerRef.current = window.setTimeout(() => {
      setShowTooltip(true)
    }, 900)
  }

  const handleMouseLeave = (): void => {
    if (tooltipTimerRef.current !== null) {
      window.clearTimeout(tooltipTimerRef.current)
      tooltipTimerRef.current = null
    }
    setShowTooltip(false)
  }

  return (
    <>
      {isRenaming && inlineInput?.render(depth)}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            data-path={entry.path}
            aria-current={isActiveFile ? 'true' : undefined}
            className={cn(
              'group relative flex h-7 min-w-0 cursor-pointer select-none items-center text-tree-row transition-colors duration-150 ease-[var(--ease-out)]',
              isIgnored && 'opacity-50',
              isRenaming && 'hidden',
              isDropTarget || longPress.hoverTarget?.path === entry.path
                ? 'bg-primary/15 ring-1 ring-inset ring-primary'
                : isSelected
                  ? 'bg-sidebar-accent text-foreground ring-1 ring-inset ring-primary/35'
                  : isActiveFile
                    ? 'bg-primary/10 text-foreground'
                    : 'hover:bg-sidebar-accent/50',
              isActiveFile &&
                'font-medium before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:rounded-full before:bg-primary'
            )}
            title={isIgnored ? t('fileContext.gitIgnored', { name: entry.name }) : undefined}
            style={{ paddingLeft: depth * 16 + 4 }}
            onClick={handleClick}
            onContextMenu={(e) => onContextMenu(e, entry)}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            data-entry-type={entry.type}
            draggable
            {...longPress.handlers}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <div className="flex min-w-0 flex-1 items-center overflow-hidden">
              {isDir && (
                <span className="flex-shrink-0 w-4 h-4 flex items-center justify-center mr-0.5">
                  {isLoading ? (
                    <Loader2 size={12} className="animate-spin text-muted-foreground" />
                  ) : isExpanded ? (
                    <ChevronDown size={12} className="text-muted-foreground" />
                  ) : (
                    <ChevronRight size={12} className="text-muted-foreground" />
                  )}
                </span>
              )}
              {!isDir && <span className="w-4 mr-0.5 flex-shrink-0" />}
              <MaterialFileIcon
                name={entry.name}
                extension={entry.extension}
                isDirectory={isDir}
                isExpanded={isExpanded}
                depth={depth}
                size={14}
                className="mr-1.5"
                appearanceMode={appearanceMode}
              />
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            </div>

            {showTooltip && (
              <div className="pointer-events-none absolute left-2 top-[calc(100%+2px)] z-50 max-w-[420px] rounded border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-lg">
                {entry.name}
              </div>
            )}
          </div>
        </ContextMenuTrigger>
        {renderContextMenu?.(entry)}
      </ContextMenu>

      {!flat &&
        isDir &&
        (suppressTreeAnimations ? (
          isExpanded && (
            <>
              {createSlot}
              {children?.map((child) => (
                <FileTreeNodeWrapper
                  key={child.path}
                  entry={child}
                  depth={depth + 1}
                  appearanceMode={appearanceMode}
                  onToggle={onToggle}
                  onSelect={onSelect}
                  onContextMenu={onContextMenu}
                  onClick={onClick}
                  renderContextMenu={renderContextMenu}
                />
              ))}
            </>
          )
        ) : (
          <CollapseExpandMotion
            open={isExpanded}
            onExitComplete={() =>
              useFileExplorerStore.getState().finalizeDirectoryCollapse(entry.path)
            }
          >
            {createSlot}
            {children?.map((child) => (
              <FileTreeNodeWrapper
                key={child.path}
                entry={child}
                depth={depth + 1}
                appearanceMode={appearanceMode}
                onToggle={onToggle}
                onSelect={onSelect}
                onContextMenu={onContextMenu}
                onClick={onClick}
                renderContextMenu={renderContextMenu}
              />
            ))}
          </CollapseExpandMotion>
        ))}
    </>
  )
})

interface FileTreeNodeWrapperProps {
  entry: DirectoryEntry
  depth: number
  flat?: boolean
  appearanceMode?: AppSettings['appearanceMode']
  onToggle: (path: string) => void
  onSelect: (path: string) => void
  onContextMenu: (e: React.MouseEvent, entry: DirectoryEntry) => void
  onClick?: (e: React.MouseEvent, entry: DirectoryEntry) => void
  renderContextMenu?: (entry: DirectoryEntry) => ReactNode
}

const FileTreeNodeWrapper = memo(function FileTreeNodeWrapper({
  entry,
  depth,
  flat = false,
  appearanceMode,
  onToggle,
  onSelect,
  onContextMenu,
  onClick,
  renderContextMenu
}: FileTreeNodeWrapperProps): React.JSX.Element {
  const isExpanded = useFileExplorerStore((state) => state.expandedDirs.has(entry.path))
  const isSelected = useFileExplorerStore((state) => state.selectedPaths.has(entry.path))
  const isLoading = useFileExplorerStore((state) => state.loadingDirs.has(entry.path))
  const children = useFileExplorerStore((state) =>
    flat ? undefined : state.directoryContents.get(entry.path)
  )

  return (
    <FileTreeNode
      entry={entry}
      depth={depth}
      isExpanded={isExpanded}
      isSelected={isSelected}
      isLoading={isLoading}
      flat={flat}
      appearanceMode={appearanceMode}
      // biome-ignore lint/correctness/noChildrenProp: `children` is a typed directory-data prop, not React children
      children={children}
      onToggle={onToggle}
      onSelect={onSelect}
      onContextMenu={onContextMenu}
      onClick={onClick}
      renderContextMenu={renderContextMenu}
    />
  )
})

export { FileTreeNodeWrapper }
