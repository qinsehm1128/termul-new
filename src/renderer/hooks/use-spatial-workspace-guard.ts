import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import type { PaneNode } from '@/types/workspace.types'

/**
 * Whether the workspace is currently presenting the spatial canvas.
 *
 * The canvas is a shared surface across projects: while it is active the
 * active project may change (for navigation and creation context) without
 * swapping the pane tree or clearing open editor files. Keeping the predicate
 * in a tiny module lets the persistence hook and the workspace integration
 * share the same definition without importing each other.
 */
export function isSpatialCanvasActive(): boolean {
  const { mode, scope } = useTerminalCanvasStore.getState()
  return mode === 'canvas' && scope !== null
}

export function useSpatialCanvasActive(): boolean {
  return useTerminalCanvasStore((state) => state.mode === 'canvas' && state.scope !== null)
}

function findLeaf(node: PaneNode, id: string): PaneNode | null {
  if (node.type === 'leaf') return node.id === id ? node : null
  for (const child of node.children) {
    const found = findLeaf(child, id)
    if (found) return found
  }
  return null
}

function firstLeaf(node: PaneNode): PaneNode | null {
  if (node.type === 'leaf') return node
  for (const child of node.children) {
    const found = firstLeaf(child)
    if (found) return found
  }
  return null
}

/**
 * Resolve a pane that really exists in the current tree. A project-container
 * action must never target a stale activePaneId: adding a tab to a missing
 * pane silently does nothing and the user sees a menu that did not work.
 */
export function resolveSpatialPaneId(
  root: PaneNode,
  activePaneId: string | null | undefined
): string | null {
  if (activePaneId) {
    const active = findLeaf(root, activePaneId)
    if (active) return active.id
  }
  return firstLeaf(root)?.id ?? null
}
