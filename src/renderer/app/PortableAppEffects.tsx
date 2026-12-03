import { useEffect } from 'react'
import { useShallow } from 'zustand/shallow'
import { useUpdateToast } from '@/components/UpdateAvailableToast'
import { usePluginHostUiStore } from '@/features/plugins/host-ui-store'
import { PluginFeedback } from '@/features/plugins/PluginFeedback'
import { usePluginHostContext } from '@/features/plugins/use-plugin-host-context'
import { useAcpAgents } from '@/hooks/use-acp-agents'
import { useAcpHistory } from '@/hooks/use-acp-history'
import { useAcpListeners } from '@/hooks/use-acp-listeners'
import { useAcpMcp } from '@/hooks/use-acp-mcp'
import { useAcpSessionResume } from '@/hooks/use-acp-session-resume'
import { useAgentSessionTracker } from '@/hooks/use-agent-session-tracker'
import { useAgentTerminalState } from '@/hooks/use-agent-terminal-state'
import { useAppSettingsLoader } from '@/hooks/use-app-settings'
import { useAppliedColorThemeSync } from '@/hooks/use-color-theme'
import { useContextBarSettings } from '@/hooks/use-context-bar-settings'
import { useConversationHostBootstrap } from '@/hooks/use-conversation-host-bootstrap'
import { useConversationLifecycle } from '@/hooks/use-conversation-lifecycle'
import { useCrashRecovery } from '@/hooks/use-crash-recovery'
import { useCwd } from '@/hooks/use-cwd'
import { useExitCode } from '@/hooks/use-exit-code'
import { useExternalFileOpen } from '@/hooks/use-external-file-open'
import { useGitBranch } from '@/hooks/use-git-branch'
import { useGitStatus } from '@/hooks/use-git-status'
import { useHostTerminalCatalog } from '@/hooks/use-host-terminal-catalog'
import { useKeyboardShortcutsLoader } from '@/hooks/use-keyboard-shortcuts'
import { useAppliedLanguageSync } from '@/hooks/use-language'
import { useMenuSelectAll } from '@/hooks/use-menu-select-all'
import { useMenuUpdaterListener } from '@/hooks/use-menu-updater-listener'
import { usePreventFileDropNavigation } from '@/hooks/use-prevent-file-drop-navigation'
import { usePreventNativeContextMenu } from '@/hooks/use-prevent-native-context-menu'
import { useProjectsAutoSave, useProjectsLoader } from '@/hooks/use-projects-persistence'
import { useRemoteProjects } from '@/hooks/use-remote-projects'
import { useSessionWorkspaceBootstrap } from '@/hooks/use-session-workspace-sync'
import { useAppliedSidebarFontSizeSync } from '@/hooks/use-sidebar-font-size'
import { useTerminalDetachedOutput } from '@/hooks/use-terminal-detached-output'
import { useTerminalExitNotification } from '@/hooks/use-terminal-exit-notification'
import { useAdoptLiveTerminalsOnBoot } from '@/hooks/use-terminal-recovery'
import { useTerminalResourceLifecycle } from '@/hooks/use-terminal-resource-lifecycle'
import { useTerminalRestore } from '@/hooks/use-terminal-restore'
import { useAppliedUiZoomSync } from '@/hooks/use-ui-zoom'
import { useUpdateCheck } from '@/hooks/use-updater'
import { useVisibilityState } from '@/hooks/use-visibility-state'
import { useTerminalAutoSave } from '@/hooks/useTerminalAutoSave'
import { listenPluginFocusMain } from '@/lib/plugin-window-api'
import { isEmbeddedPluginHost } from '@/lib/remote-access-credential'
import { initNotificationPermissions } from '@/lib/tauri-notification-api'
import { usePluginsStore } from '@/stores/plugins-store'
import { useProjectStore } from '@/stores/project-store'

/** Minimal effects for the native iOS Plugins tab WebView: avoids spurious
 *  workspace / ACP / terminal background requests and 401s while keeping
 *  theme, language, and plugin store subscriptions alive. */
function EmbeddedPluginAppEffects(): React.JSX.Element {
  useAppSettingsLoader()
  useAppliedLanguageSync()
  useAppliedColorThemeSync()
  useEffect(() => usePluginsStore.getState().subscribe(), [])
  useEffect(() => usePluginHostUiStore.getState().subscribe(), [])
  useEffect(() => {
    const onResume = (): void => {
      const store = usePluginsStore.getState()
      if (!store.connected || store.error || store.plugins.length === 0) {
        void store.load()
      }
    }
    window.addEventListener('se:app-resume', onResume)
    return () => window.removeEventListener('se:app-resume', onResume)
  }, [])
  return <PluginFeedback />
}

/** Portable application effects, mounted in this fixed order by every renderer root. */
function ProjectTerminalRestoreEffect({ projectId }: { projectId: string }): null {
  useTerminalRestore(projectId)
  return null
}

/** Portable application effects, mounted in this fixed order by every renderer root. */
export function PortableAppEffects(): React.JSX.Element | null {
  if (isEmbeddedPluginHost()) {
    return <EmbeddedPluginAppEffects />
  }
  return <FullPortableAppEffects />
}

function FullPortableAppEffects(): React.JSX.Element | null {
  const activeGroupId = useProjectStore((state) => state.activeGroupId)
  const groupTerminalProjectIds = useProjectStore(
    useShallow((state) => {
      if (!state.activeGroupId) return []
      const group = state.groups.find((candidate) => candidate.id === state.activeGroupId)
      if (!group) return []
      const availableIds = new Set(
        state.projects
          .filter((project) => project.isArchived !== true && !!project.path)
          .map((project) => project.id)
      )
      return group.projectIds.filter((projectId) => availableIds.has(projectId))
    })
  )
  useTerminalAutoSave()
  useSessionWorkspaceBootstrap()
  useConversationHostBootstrap()
  useConversationLifecycle()
  useTerminalResourceLifecycle()
  useTerminalRestore(activeGroupId ? null : undefined)
  useAdoptLiveTerminalsOnBoot()
  useCrashRecovery()
  useTerminalDetachedOutput()
  useCwd()
  useGitBranch()
  useGitStatus()
  useExitCode()
  useAgentTerminalState()
  useContextBarSettings()
  useAppSettingsLoader()
  useAppliedLanguageSync()
  useAppliedColorThemeSync()
  useAppliedUiZoomSync()
  useAppliedSidebarFontSizeSync()
  useAgentSessionTracker()
  useKeyboardShortcutsLoader()
  useProjectsLoader()
  useProjectsAutoSave()
  useMenuUpdaterListener()
  useMenuSelectAll()
  useUpdateCheck()
  useUpdateToast()
  useVisibilityState()
  useTerminalExitNotification()
  useHostTerminalCatalog()
  useRemoteProjects()
  useAcpListeners()
  useAcpAgents()
  useAcpHistory()
  useAcpSessionResume()
  useAcpMcp()
  usePreventFileDropNavigation()
  // Bubble-phase suppression preserves the Radix global context-menu trigger
  // while covering portaled overlays on both browser and native webview roots.
  usePreventNativeContextMenu()
  usePluginHostContext()
  useExternalFileOpen()

  useEffect(() => {
    return usePluginsStore.getState().subscribe()
  }, [])

  useEffect(() => usePluginHostUiStore.getState().subscribe(), [])

  // A click on a floating plugin surface asks the main window to open that view.
  useEffect(() => {
    return listenPluginFocusMain(({ pluginId, viewId }) => {
      if (!pluginId || !viewId) return
      window.location.hash = `#/plugins/${encodeURIComponent(pluginId)}/views/${encodeURIComponent(viewId)}`
    })
  }, [])

  useEffect(() => {
    void initNotificationPermissions()
  }, [])

  return (
    <>
      <PluginFeedback />
      {activeGroupId &&
        groupTerminalProjectIds.map((projectId) => (
          <ProjectTerminalRestoreEffect key={projectId} projectId={projectId} />
        ))}
    </>
  )
}
