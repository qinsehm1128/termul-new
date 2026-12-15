import { useAnnotationStore } from '@/stores/annotation-store'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { useEditorStore } from '@/stores/editor-store'
import { findPaneById, useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace-store'

/**
 * Runtime identity of a spatial widget.
 *
 * Terminals keep their terminal id so the existing canvas frames, selection,
 * persistence and gestures address them unchanged. Every other tab gets a
 * namespaced key derived from its workspace tab id. The key is only a canvas
 * frame key: it is never persisted as a bare file name.
 */
export function widgetId(tab: WorkspaceTab): string {
  return tab.type === 'terminal' ? tab.terminalId : `widget:${tab.id}`
}

export function isWidgetId(id: string): boolean {
  return id.startsWith('widget:')
}

/**
 * Make the tab the active tab of its pane — the same store path as pressing
 * the tab in the strip. It never touches the canvas camera or mode, so a
 * single click inside a widget only activates it.
 */
export function activateCanvasWidget(paneId: string, tabId: string): void {
  const workspace = useWorkspaceStore.getState()
  const pane = findPaneById(workspace.root, paneId)
  const alreadyActive =
    pane?.type === 'leaf' && pane.activeTabId === tabId && workspace.activePaneId === paneId
  if (!alreadyActive) workspace.setActiveTab(paneId, tabId)
  if (workspace.activePaneId !== paneId) workspace.setActivePane(paneId)
}

/**
 * Close a non-terminal tab exactly the way its tab-strip close button does
 * (WorkspaceTabBar `closeTabByKind`): the editor path goes through the host
 * handler first (dirty drafts) and otherwise only closes an idle file; the
 * browser path releases its session and annotations; git and agent tabs go
 * through the workspace store.
 */
export function closeWidgetTab(
  tab: WorkspaceTab,
  paneId: string,
  onCloseEditorTab?: (filePath: string) => void
): void {
  const workspace = useWorkspaceStore.getState()
  switch (tab.type) {
    case 'terminal':
      return
    case 'editor':
      if (onCloseEditorTab) {
        onCloseEditorTab(tab.filePath)
        return
      }
      if (!useEditorStore.getState().closeFileIfIdle(tab.filePath)) return
      workspace.closeTab(paneId, tab.id)
      return
    case 'browser':
      useBrowserSessionStore.getState().removeTab(tab.browserTabId)
      useAnnotationStore.getState().clearAnnotationsForTab(tab.browserTabId)
      workspace.closeTab(paneId, tab.id)
      return
    case 'git':
    case 'git-history':
      workspace.removeTab(tab.id)
      return
    case 'agent-chat':
      workspace.closeTab(paneId, tab.id)
  }
}
