// Browser-only substitutes for host state and IPC. No shell, filesystem or PTY.
import { create } from 'zustand'
import type { LeafNode, SplitNode } from '@/types/workspace.types'

export const count = Number(document.body.dataset.count)
export const terminals = Array.from({ length: count }, (_, i) => ({
  id: `term-${i}`,
  name: `Demo ${i + 1}`,
  shell: 'fixture',
  projectId: 'fixture',
  ptyId: `mock-${i}`,
  canvasId: `card-${i}`
}))
export const panes: LeafNode[] = terminals.map(({ id }) => ({
  type: 'leaf',
  id,
  tabs: [{ type: 'terminal', id, terminalId: id }],
  activeTabId: id
}))
export const root: SplitNode = {
  id: 'root',
  type: 'split',
  direction: 'horizontal',
  children: panes,
  sizes: panes.map(() => 100 / count)
}
export const getAllLeafPanes = () => panes
export const useWorkspaceStore = create(() => ({ root, activePaneId: panes[0].id }))
export const useTerminalStore = create(() => ({ terminals, activeTerminalId: terminals[0].id }))

export const io = { reads: 0, writes: 0 }
export const persistenceApi = {
  async read() {
    io.reads++
    return { success: false, code: 'KEY_NOT_FOUND' }
  },
  async write() {
    io.writes++
    return { success: true }
  }
}
export function logFrontendError({ message }: { message: string }) {
  console.error(message)
}
