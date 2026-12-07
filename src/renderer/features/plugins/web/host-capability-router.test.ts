import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAgentHookStateStore } from '@/stores/agent-hook-state-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useAttentionStore } from '@/stores/attention-store'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { useContextBarSettingsStore } from '@/stores/context-bar-settings-store'
import { useKeyboardShortcutsStore } from '@/stores/keyboard-shortcuts-store'
import { resetNavigationStore } from '@/stores/navigation-store'
import { useProjectStore } from '@/stores/project-store'
import { useSidebarStore } from '@/stores/sidebar-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'
import {
  createHostGatewaySessionController,
  type HostEventPayload,
  type HostGatewaySession,
  handleHostGatewayRequest,
  redactRendererPayload
} from './host-capability-router'

const TEST_SESSION: HostGatewaySession = {
  pluginId: 'example.organizer',
  viewId: 'main',
  sessionId: 'sess-1',
  generation: 'gen-1'
}

describe('host-capability-router', () => {
  beforeEach(() => {
    useProjectStore.setState({
      projects: [],
      groups: [],
      activeProjectId: '',
      activeGroupId: null,
      isLoaded: true
    })
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    useSidebarStore.setState({ isVisible: true })
    resetNavigationStore({ isLoaded: true })
    useContextBarSettingsStore.setState({
      settings: {
        showGitBranch: true,
        showGitStatus: true,
        showWorkingDirectory: true,
        showExitCode: true
      },
      isLoaded: true
    })
    useAttentionStore.getState().reset()
    useAgentHookStateStore.getState().reset()
    useBrowserSessionStore.setState({ tabs: new Map() })
    useTerminalStore.setState({ terminals: [], activeTerminalId: '', recentTerminalIds: [] })
    useWorkspaceStore.getState().resetLayout()
    useKeyboardShortcutsStore.getState().resetAllShortcuts()
  })

  it('refuses every SECRET-EXCLUDED op with CAPABILITY_SECRET_EXCLUDED before any IPC', async () => {
    const invokeCommand = vi.fn()
    const secretOps = [
      'se.ai.setChannelKey',
      'se.remote.pairingCode',
      'se.remote.rotateCredential',
      'se.terminal.rotateClaim',
      'se.ssh.createAskpass',
      'se.remote.desktop.unlock',
      'se.credentials.get',
      'se.ssh.setSecret',
      'se.mcp.getSecret',
      'secure_storage.get',
      'webview_storage_handoff.capture'
    ]
    for (const op of secretOps) {
      const res = await handleHostGatewayRequest('host.invoke', { op, params: {} }, TEST_SESSION, {
        isDesktop: () => true,
        invokeCommand
      })
      expect(res.success).toBe(false)
      expect(res.code).toBe('CAPABILITY_SECRET_EXCLUDED')
    }
    expect(invokeCommand).not.toHaveBeenCalled()
  })

  it('executes Group C project, settings, theme, layout, shortcuts, browser, attention & terminal UI ops', async () => {
    const deps = { isDesktop: () => false }

    // Create + list projects (strips envVars secret values into boolean hasEnvVars)
    const created = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.projects.create', params: { name: 'Alpha', color: 'blue', path: '/repo/alpha' } },
      TEST_SESSION,
      deps
    )
    expect(created.success).toBe(true)
    const createdData = (created.data as { data: { id: string; name: string } }).data
    expect(createdData.name).toBe('Alpha')

    const listed = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.projects.list', params: {} },
      TEST_SESSION,
      deps
    )
    expect(listed.success).toBe(true)
    expect((listed.data as { data: { projects: unknown[] } }).data.projects).toHaveLength(1)

    // Settings get + whitelisted set
    const setRes = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.settings.set', params: { terminalFontSize: 15, unknownDangerousKey: 'nope' } },
      TEST_SESSION,
      deps
    )
    expect(setRes.success).toBe(true)
    expect(useAppSettingsStore.getState().settings.terminalFontSize).toBe(15)

    // Theme get + list + set
    const themeList = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.theme.list', params: {} },
      TEST_SESSION,
      deps
    )
    expect(themeList.success).toBe(true)
    expect((themeList.data as { data: { themes: unknown[] } }).data.themes.length).toBeGreaterThan(
      0
    )

    const themeSet = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.theme.set', params: { appearanceMode: 'dark' } },
      TEST_SESSION,
      deps
    )
    expect(themeSet.success).toBe(true)
    expect(useAppSettingsStore.getState().settings.appearanceMode).toBe('dark')

    // Sidebar visibility toggle
    const sidebarRes = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.ui.sidebar.set', params: { visible: false } },
      TEST_SESSION,
      deps
    )
    expect(sidebarRes.success).toBe(true)
    expect(useSidebarStore.getState().isVisible).toBe(false)

    // Attention queue list & markAllRead
    useAttentionStore.getState().upsertItem({
      id: 'att-1',
      kind: 'approval',
      projectId: createdData.id,
      title: 'Approve command'
    })
    const attList = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.attention.list', params: {} },
      TEST_SESSION,
      deps
    )
    expect((attList.data as { data: { total: number } }).data.total).toBe(1)

    await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.attention.markAllRead', params: {} },
      TEST_SESSION,
      deps
    )
    expect(useAttentionStore.getState().items['att-1'].read).toBe(true)

    // Browser tabs list
    useBrowserSessionStore.getState().createTab('bt-1', 'https://example.test')
    const browserList = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.browser.tabs.list', params: {} },
      TEST_SESSION,
      deps
    )
    expect((browserList.data as { data: { tabs: unknown[] } }).data.tabs).toHaveLength(1)

    // Terminal UI list must NOT expose `claim`
    useTerminalStore.setState({
      terminals: [
        {
          id: 'term-1',
          name: 'zsh',
          projectId: createdData.id,
          claim: 'SENTINEL-CLAIM-999'
        } as never
      ],
      activeTerminalId: 'term-1'
    })
    const termList = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.terminal.ui.list', params: {} },
      TEST_SESSION,
      deps
    )
    expect(JSON.stringify(termList)).not.toContain('SENTINEL-CLAIM-999')
  })

  it('triggers in-app requestConfirm and mints confirmationToken for per-call ops on desktop', async () => {
    const issuedToken = 'tok-once-123'
    let consumed = false

    const invokeCommand = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      const payload = (args?.payload ?? {}) as Record<string, unknown>
      if (command === 'plugin_host_invoke') {
        if (!payload.confirmationToken) {
          return {
            success: false as const,
            code: 'CAPABILITY_CONFIRMATION_REQUIRED',
            error: JSON.stringify({
              op: 'se.git.push',
              scope: 'project',
              confirm: 'per-call',
              summary: 'Push commits to remote'
            })
          }
        }
        if (payload.confirmationToken === issuedToken && !consumed) {
          consumed = true
          return {
            success: true as const,
            data: { op: 'se.git.push', exposure: 'OPEN', data: { pushed: true } }
          }
        }
        return {
          success: false as const,
          code: 'CAPABILITY_CONFIRMATION_REQUIRED',
          error: 'replayed'
        }
      }
      if (command === 'plugin_host_confirm_capability') {
        return {
          success: true as const,
          data: {
            confirmationToken: issuedToken,
            pluginId: payload.pluginId,
            op: payload.op,
            expiresAtMs: Date.now() + 60_000
          }
        }
      }
      return { success: false as const, code: 'UNKNOWN', error: 'unexpected command' }
    })

    // Case 1: user cancels modal -> CAPABILITY_CONFIRMATION_DENIED and no token minted
    const cancelConfirm = vi.fn(async () => false)
    const denied = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.git.push', params: { cwd: '/repo' } },
      TEST_SESSION,
      { isDesktop: () => true, invokeCommand: invokeCommand as never, confirmModal: cancelConfirm }
    )
    expect(denied.success).toBe(false)
    expect(denied.code).toBe('CAPABILITY_CONFIRMATION_DENIED')
    expect(cancelConfirm).toHaveBeenCalledTimes(1)

    // Case 2: user approves modal -> token minted -> invoke retried and succeeds
    const approveConfirm = vi.fn(async () => true)
    const approved = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.git.push', params: { cwd: '/repo' } },
      TEST_SESSION,
      { isDesktop: () => true, invokeCommand: invokeCommand as never, confirmModal: approveConfirm }
    )
    expect(approved.success).toBe(true)
    expect(approveConfirm).toHaveBeenCalledTimes(1)
    expect(invokeCommand).toHaveBeenCalledWith('plugin_host_confirm_capability', {
      payload: { pluginId: TEST_SESSION.pluginId, op: 'se.git.push' }
    })
  })

  it('fans out live renderer store events to subscribed sessions and rejects non-whitelisted topics', async () => {
    const received: HostEventPayload[] = []
    const controller = createHostGatewaySessionController(TEST_SESSION, (ev) => received.push(ev), {
      isDesktop: () => false
    })

    // Non-whitelisted secret topic must fail closed
    const badSub = await controller.handle('host.subscribe', { topics: ['credentials.*'] })
    expect(badSub.success).toBe(false)
    expect(badSub.code).toBe('CAPABILITY_FORBIDDEN')

    const wildcardSub = await controller.handle('host.subscribe', { topics: ['*'] })
    expect(wildcardSub.success).toBe(false)
    expect(wildcardSub.code).toBe('CAPABILITY_FORBIDDEN')

    // Subscribe to whitelisted topics
    const sub = await controller.handle('host.subscribe', {
      topics: ['project.*', 'layout.*', 'attention.*', 'theme.*']
    })
    expect(sub.success).toBe(true)
    const subscriptionId = (sub.data as { subscriptionId: string }).subscriptionId

    // Trigger live store changes
    useProjectStore.getState().addProject('Beta', 'green', '/repo/beta')
    useSidebarStore.getState().setVisible(false)
    useAttentionStore.getState().upsertItem({
      id: 'att-live',
      kind: 'done',
      projectId: 'p1',
      title: 'Finished'
    })
    useAppSettingsStore.getState().updateSetting('appearanceMode', 'light')

    const topics = received.map((e) => e.topic)
    expect(topics).toContain('project.changed')
    expect(topics).toContain('layout.changed')
    expect(topics).toContain('attention.changed')
    expect(topics).toContain('theme.changed')

    // Unsubscribe stops further delivery
    const countBefore = received.length
    const unsub = await controller.handle('host.unsubscribe', { subscriptionId })
    expect(unsub.success).toBe(true)
    useSidebarStore.getState().setVisible(true)
    expect(received.length).toBe(countBefore)

    controller.dispose()
  })

  it('strips sentinel secrets in redactRendererPayload', () => {
    const sentinel = 'SENTINEL-SECRET-999'
    const redacted = redactRendererPayload({
      id: 'x',
      apiKey: sentinel,
      token: sentinel,
      headers: { Authorization: `Bearer ${sentinel}` },
      env: { API_SECRET: sentinel },
      nested: [{ password: sentinel }]
    })
    const json = JSON.stringify(redacted)
    expect(json).not.toContain(sentinel)
    expect((redacted as Record<string, unknown>).hasApiKey).toBe(true)
    expect((redacted as Record<string, unknown>).hasToken).toBe(true)
    expect((redacted as Record<string, unknown>).hasHeaders).toBe(true)
    expect((redacted as Record<string, unknown>).hasEnv).toBe(true)
  })
})
