import { brandCanonical, LEGACY } from '@shared/brand'
import type {
  PendingUpdatePlan,
  UpdateComponent,
  UpdateComponentAction,
  UpdateComponentPolicy
} from '@shared/types/updater.types'
import { legacyUpdateComponentPolicy } from '@shared/types/updater.types'
import { invoke } from '@tauri-apps/api/core'
import { confirm as nativeConfirm } from '@tauri-apps/plugin-dialog'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InAppConfirmHost, resetInAppConfirm } from '@/lib/in-app-confirm'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useKeyboardShortcutsStore } from '@/stores/keyboard-shortcuts-store'
import { DEFAULT_APP_SETTINGS, type TerminalUrlOpenMode } from '@/types/settings'
import AppPreferences from './AppPreferences'

/**
 * GH-539: the App Preferences switch/select are the ONLY write path for the
 * auto-save settings. These tests pin the wiring (click → store value), which
 * no auto-save unit test can reach because they inject settings directly.
 */

const mockWriteDebounced = vi.fn().mockResolvedValue(undefined)
const mockSetLogRetentionDays = vi.fn().mockResolvedValue(undefined)

vi.mock('@/lib/api', () => ({
  acpApi: { setTurnTimeout: vi.fn().mockResolvedValue({ success: true }) },
  logApi: {
    revealLogDir: vi.fn(),
    exportLogFile: vi.fn(),
    copyLogContents: vi.fn(),
    exportLogToDefault: vi.fn(),
    setLogRetentionDays: (...args: unknown[]) => mockSetLogRetentionDays(...args)
  },
  shellApi: {
    getAvailableShells: vi.fn().mockResolvedValue({
      success: true,
      data: { default: null, available: [] }
    })
  },
  terminalApi: { updateOrphanDetection: vi.fn().mockResolvedValue({ success: true }) },
  persistenceApi: {
    read: vi.fn().mockResolvedValue({ success: true, data: null }),
    write: vi.fn(),
    writeDebounced: (...args: unknown[]) => mockWriteDebounced(...args)
  },
  tunnelConfigApi: {
    get: vi.fn().mockResolvedValue({
      success: true,
      data: {
        provider: 'cloudflareQuick',
        cloudflareNamedHostname: null,
        cloudflareNamedLocalPort: null,
        cloudflareNamedTokenSet: false,
        frpServerAddr: null,
        frpServerPort: null,
        frpCustomDomain: null,
        frpRemotePort: null,
        frpPublicHttps: false,
        frpTokenSet: false,
        sshHost: null,
        sshPort: null,
        sshUser: null,
        sshRemotePort: null,
        sshPublicHostname: null,
        sshIdentityFile: null,
        sshPublicHttps: false,
        sshPrivateKeySet: false,
        sshPasswordSet: false
      }
    }),
    set: vi.fn(),
    listSshHosts: vi.fn().mockResolvedValue({ success: true, data: [] })
  }
}))

const { updaterFixture, updaterActions, isAurUpdateMode, hasActiveTerminalSessions } = vi.hoisted(
  () => ({
    updaterFixture: {
      isChecking: false,
      updateAvailable: false,
      downloaded: false,
      version: '0.4.8' as string | null,
      lastChecked: null as Date | null,
      autoUpdateEnabled: false,
      skippedVersion: null as string | null,
      error: null as string | null,
      isManualUpdateMode: false,
      updateChannel: 'stable' as const,
      componentPolicy: null as UpdateComponentPolicy | null,
      pendingUpdatePlan: null as PendingUpdatePlan | null,
      isDownloading: false,
      isPreparingDownload: false,
      downloadProgress: 0
    },
    updaterActions: {
      checkForUpdates: vi.fn(),
      downloadUpdate: vi.fn(),
      installAndRestart: vi.fn(),
      forceInstallAndRestart: vi.fn(),
      setAutoUpdateEnabled: vi.fn(),
      setUpdateChannel: vi.fn()
    },
    isAurUpdateMode: vi.fn(() => false),
    hasActiveTerminalSessions: vi.fn(() => false)
  })
)

vi.mock('@/lib/tauri-updater-api', () => ({
  isAurUpdateMode: () => isAurUpdateMode()
}))

const { fetchComponentRuntimeIdentities } = vi.hoisted(() => ({
  fetchComponentRuntimeIdentities: vi.fn()
}))

vi.mock('@/lib/update-component-diff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/update-component-diff')>()),
  fetchComponentRuntimeIdentities: () => fetchComponentRuntimeIdentities()
}))

vi.mock('@/lib/tauri-safe-update', () => ({
  hasActiveTerminalSessions: () => hasActiveTerminalSessions()
}))

vi.mock('@/stores/updater-store', () => ({
  useUpdaterStore: <T,>(selector: (state: typeof updaterFixture & typeof updaterActions) => T): T =>
    selector({ ...updaterFixture, ...updaterActions }),
  useUpdaterState: () => updaterFixture,
  useUpdaterActions: () => updaterActions
}))

vi.mock('@/stores/keyboard-shortcuts-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/keyboard-shortcuts-store')>()
  return actual
})

vi.mock('@/lib/core-runtime-api', () => {
  const core = {
    mode: 'separate',
    running: true,
    pid: 42,
    startedAtMs: null,
    buildId: 'test-core',
    activeResources: 0
  }
  return {
    coreRuntimeApi: {
      status: vi.fn().mockResolvedValue({
        gui: { pid: 1, startedAtMs: null, buildId: 'test-gui', version: '0.4.8' },
        acpCore: core,
        terminalCore: core,
        pluginCore: core,
        terminals: [],
        agents: []
      }),
      restartCore: vi.fn().mockResolvedValue(undefined),
      restartGui: vi.fn().mockResolvedValue(undefined)
    }
  }
})

vi.mock('@/components/KeybindingSchemePicker', () => ({ KeybindingSchemePicker: () => null }))

const mockResetAllShortcuts = vi.fn().mockResolvedValue(undefined)
vi.mock('@/hooks/use-keyboard-shortcuts', () => ({
  useUpdateShortcut: () => vi.fn(),
  useResetShortcut: () => vi.fn(),
  useResetAllShortcuts: () => mockResetAllShortcuts
}))

vi.mock('@/components/settings/AcpAgentsSettings', () => ({
  AcpAgentsSettings: () => null
}))

vi.mock('@/components/settings/McpControlPanel', () => ({
  McpUpstreamsPanel: () => null,
  McpCapabilitiesPanel: () => null
}))

vi.mock('@/components/settings/CliResumeDefaultsSettings', () => ({
  CliResumeDefaultsSettings: () => null
}))

function renderPage(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <AppPreferences />
      <InAppConfirmHost />
    </MemoryRouter>
  )
}

/** The confirm panel is the `tabIndex={-1}` container ConfirmDialog renders. */
async function findConfirmDialog(title: string): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { name: title })
  const panel = heading.closest('[tabindex="-1"]')
  if (!(panel instanceof HTMLElement)) throw new Error(`confirm dialog "${title}" has no panel`)
  return panel
}

function policyWith(
  actions: Partial<Record<UpdateComponent, UpdateComponentAction>>
): UpdateComponentPolicy {
  const base = legacyUpdateComponentPolicy('1.2.3')
  const components = { ...base.components }
  for (const component of Object.keys(actions) as UpdateComponent[]) {
    const action = actions[component]
    if (!action) continue
    components[component] = { buildId: `build-${component}`, action }
  }
  return { ...base, metadataState: 'declared', components }
}

function pendingPlan(
  status: PendingUpdatePlan['status'],
  overrides: Partial<PendingUpdatePlan> = {}
): PendingUpdatePlan {
  return {
    schemaVersion: 1,
    targetVersion: '1.2.3',
    componentPolicy: legacyUpdateComponentPolicy('1.2.3'),
    status,
    currentComponentBuildIds: { acpCore: 'live-build-not-for-ui' },
    requiredActions: ['acpCore'],
    deferredComponents: [],
    createdAt: '2026-08-14T00:00:00.000Z',
    updatedAt: '2026-08-14T00:00:00.000Z',
    ...overrides
  }
}

describe('AppPreferences settings controls', () => {
  beforeEach(() => {
    resetInAppConfirm()
    vi.clearAllMocks()
    isAurUpdateMode.mockReturnValue(false)
    hasActiveTerminalSessions.mockReturnValue(false)
    vi.mocked(nativeConfirm).mockResolvedValue(false)
    updaterFixture.isChecking = false
    updaterFixture.updateAvailable = false
    updaterFixture.downloaded = false
    updaterFixture.version = '0.4.8'
    updaterFixture.lastChecked = null
    updaterFixture.autoUpdateEnabled = false
    updaterFixture.skippedVersion = null
    updaterFixture.error = null
    updaterFixture.isManualUpdateMode = false
    updaterFixture.componentPolicy = null
    updaterFixture.pendingUpdatePlan = null
    updaterFixture.isDownloading = false
    updaterFixture.downloadProgress = 0
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
  })

  it('shows plugin shortcut attribution and conflicts for unbound defaults', () => {
    const store = useKeyboardShortcutsStore.getState()
    store.registerPluginShortcuts('org.test.keys', 'g1', [
      {
        pluginId: 'org.test.keys',
        pluginName: 'Test keys',
        generation: 'g1',
        bindingId: 'run',
        label: 'Run plugin command',
        defaultKey: 'ctrl+shift+b'
      }
    ])
    renderPage()
    expect(screen.getByText('Run plugin command — Test keys')).toBeInTheDocument()
    expect(screen.getByText('org.test.keys · run')).toBeInTheDocument()
    expect(
      useKeyboardShortcutsStore.getState().shortcuts['plugin:org.test.keys:run'].customKey
    ).toBe('')
    expect(screen.getAllByText(/conflict|already used/i).length).toBeGreaterThan(0)
    store.unregisterPluginShortcuts('org.test.keys', 'g1')
  })

  afterEach(() => {
    vi.mocked(nativeConfirm).mockReset()
  })

  it('hides local runtime controls in a browser without querying or restarting Cores', async () => {
    expect(
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    ).toBeUndefined()
    renderPage()

    await screen.findByRole('switch', { name: 'Enable auto save' })
    expect(screen.queryByTestId('runtime-restart-pluginCore')).not.toBeInTheDocument()
    expect(document.querySelector('[data-runtime-card]')).toBeNull()
    expect(document.getElementById('runtime')).toBeNull()
    expect(
      vi
        .mocked(invoke)
        .mock.calls.some(([command]) => ['core_runtime_status', 'restart_core'].includes(command))
    ).toBe(false)
  })

  it('toggling the auto-save switch writes editorAutoSave (with correct negation)', async () => {
    renderPage()

    const toggle = await screen.findByRole('switch', { name: 'Enable auto save' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(toggle)
    await waitFor(() => {
      expect(useAppSettingsStore.getState().settings.editorAutoSave).toBe(true)
    })
    expect(mockWriteDebounced).toHaveBeenCalled()

    fireEvent.click(toggle)
    await waitFor(() => {
      expect(useAppSettingsStore.getState().settings.editorAutoSave).toBe(false)
    })
  })

  it('writes the dragged sidebar text size and text contrast', async () => {
    renderPage()

    const size = await screen.findByLabelText('Sidebar text size')
    expect(size).toHaveAttribute('type', 'range')
    fireEvent.change(size, { target: { value: '15' } })
    fireEvent.change(screen.getByLabelText('Text contrast'), { target: { value: '35' } })

    await waitFor(() => {
      const { settings } = useAppSettingsStore.getState()
      expect(settings.sidebarFontSize).toBe(15)
      expect(settings.uiContrast).toBe(35)
    })
  })

  it('configures floating ball visibility and glow intensity from Appearance preferences', async () => {
    renderPage()

    const glow = await screen.findByLabelText('Floating ball glow')
    expect(glow).toHaveAttribute('type', 'range')
    fireEvent.change(glow, { target: { value: '90' } })
    await waitFor(() => {
      expect(useAppSettingsStore.getState().settings.floatingBallGlow).toBe(90)
    })

    const toggle = screen.getByLabelText('Floating ball')
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(useAppSettingsStore.getState().settings.floatingBallVisible).toBe(false)
      expect(glow).toBeDisabled()
    })
  })

  it('keeps logs for the chosen days and tells the host at once', async () => {
    const tauriWindow = window as unknown as { __TAURI_INTERNALS__?: unknown }
    tauriWindow.__TAURI_INTERNALS__ = {}
    try {
      renderPage()

      const select = await screen.findByLabelText('Keep logs for')
      expect(select).toHaveValue('7')

      fireEvent.change(select, { target: { value: '30' } })
      await waitFor(() => {
        expect(useAppSettingsStore.getState().settings.logRetentionDays).toBe(30)
        expect(mockSetLogRetentionDays).toHaveBeenCalledWith(30)
      })
    } finally {
      delete tauriWindow.__TAURI_INTERNALS__
    }
  })

  it('offers no log retention in the web client, where the server owns its logs', async () => {
    renderPage()

    await screen.findByLabelText('Auto save delay')
    expect(screen.queryByLabelText('Keep logs for')).not.toBeInTheDocument()
  })

  it('changing the delay select writes editorAutoSaveDelayMs and is disabled while off', async () => {
    renderPage()

    const select = await screen.findByLabelText('Auto save delay')
    expect(select).toBeDisabled()

    fireEvent.click(screen.getByRole('switch', { name: 'Enable auto save' }))
    await waitFor(() => {
      expect(screen.getByLabelText('Auto save delay')).toBeEnabled()
    })

    fireEvent.change(screen.getByLabelText('Auto save delay'), { target: { value: '2000' } })
    await waitFor(() => {
      expect(useAppSettingsStore.getState().settings.editorAutoSaveDelayMs).toBe(2000)
    })
  })

  /**
   * S-02 — the settings UI must not contradict `openTerminalUrl`.
   *
   * A blob written before the rename still names the built-in browser by its
   * legacy enum member. That member is absent from the option list (nothing
   * writes it any more), so a select bound to the raw value matches no
   * `<option>` and falls back to displaying the first entry. Meanwhile the
   * compatibility read in `openTerminalUrl` still routes links to the built-in
   * browser — the dropdown would state the opposite of what the app does.
   */
  it('shows the built-in browser for a mode persisted under the legacy id', async () => {
    useAppSettingsStore.setState({
      // Cast for the same reason as `terminal-url-navigation.brand.test.ts`:
      // a value read back from disk is a `string`, and the legacy member is
      // deliberately no longer part of the union.
      settings: {
        ...DEFAULT_APP_SETTINGS,
        terminalUrlOpenMode: LEGACY.urlOpenMode as TerminalUrlOpenMode
      },
      isLoaded: true
    })
    renderPage()

    const option = await screen.findByRole('option', { name: 'Se Browser' })
    const select = option.closest('select')
    expect(select).not.toBeNull()
    expect((select as HTMLSelectElement).value).toBe(brandCanonical().urlOpenMode)
    expect((select as HTMLSelectElement).selectedOptions[0]?.textContent).toBe('Se Browser')
  })

  it('leaves the persisted legacy mode on disk until the user picks something', async () => {
    useAppSettingsStore.setState({
      settings: {
        ...DEFAULT_APP_SETTINGS,
        terminalUrlOpenMode: LEGACY.urlOpenMode as TerminalUrlOpenMode
      },
      isLoaded: true
    })
    renderPage()

    await screen.findByRole('option', { name: 'Se Browser' })
    // Display normalization is a read. It must not schedule a write of its own.
    expect(useAppSettingsStore.getState().settings.terminalUrlOpenMode).toBe(LEGACY.urlOpenMode)
  })

  it('uses compact sidebar chrome for the page header', () => {
    renderPage()

    const header = screen.getByRole('heading', { name: 'Application Preferences' }).closest('.h-9')
    expect(header).toHaveClass('h-9', 'bg-sidebar')
  })

  it('keeps screen reader mode opt-in and persists the user toggle', async () => {
    renderPage()

    const toggle = await screen.findByRole('switch', { name: 'Screen reader mode' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(toggle)

    await waitFor(() => {
      expect(useAppSettingsStore.getState().settings.terminalScreenReaderMode).toBe(true)
    })
    expect(mockWriteDebounced).toHaveBeenCalled()
  })

  it('shows terminal images by default and persists turning them off', async () => {
    renderPage()

    const toggle = await screen.findByRole('switch', { name: 'Show images' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(toggle)

    await waitFor(() => {
      expect(useAppSettingsStore.getState().settings.terminalImages).toBe(false)
    })
    expect(mockWriteDebounced).toHaveBeenCalled()
  })

  it('resumes agent sessions on restore by default and lets the user turn it off', async () => {
    renderPage()

    const toggle = await screen.findByRole('switch', { name: 'Resume agent sessions on restore' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(toggle)

    await waitFor(() => {
      expect(useAppSettingsStore.getState().settings.resumeAgentSessionsOnRestore).toBe(false)
    })
    expect(mockWriteDebounced).toHaveBeenCalled()
  })

  it('explains a preserved Core as reconnect and still restarts the GUI', () => {
    updaterFixture.updateAvailable = true
    updaterFixture.version = '1.2.3'
    updaterFixture.componentPolicy = policyWith({
      renderer: 'restart',
      guiNative: 'restart',
      acpCore: 'preserve',
      terminalCore: 'preserve'
    })

    renderPage()

    expect(screen.getByText(/The app window always restarts/)).toBeInTheDocument()
    expect(
      screen.getByText('Kept and reconnected because the build matches: ACP Core, Terminal Core.')
    ).toBeInTheDocument()
    expect(screen.queryByText(/ACP Core does not match/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Terminal Core does not match/)).not.toBeInTheDocument()
    expect(screen.getByText(/Renderer restarts with the app window/)).toBeInTheDocument()
  })

  it('confirms active matching Cores separately from an active mismatched Terminal defer', async () => {
    updaterFixture.downloaded = true
    updaterFixture.version = '1.2.3'
    hasActiveTerminalSessions.mockReturnValue(true)
    updaterFixture.componentPolicy = policyWith({
      acpCore: 'preserve',
      terminalCore: 'preserve'
    })
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Safe Install & Restart' }))
    const firstDialog = await findConfirmDialog('Safe update installation')
    expect(firstDialog).toHaveTextContent('The app window always restarts.')
    expect(firstDialog).toHaveTextContent(
      'Restarting the app window itself does not stop terminals owned by Terminal Core.'
    )
    expect(firstDialog).toHaveTextContent(
      'Kept and reconnected because the build matches: ACP Core, Terminal Core.'
    )
    expect(firstDialog).toHaveTextContent('This is not a zero-interruption swap.')
    expect(firstDialog).not.toHaveTextContent('Replacement waits while a terminal is active.')
    expect(updaterActions.installAndRestart).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()

    fireEvent.click(within(firstDialog).getByRole('button', { name: 'Not now' }))
    await waitFor(() =>
      expect(
        screen.queryByRole('heading', { name: 'Safe update installation' })
      ).not.toBeInTheDocument()
    )
    cleanup()

    updaterFixture.componentPolicy = policyWith({
      acpCore: 'preserve',
      terminalCore: 'defer-if-active'
    })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Safe Install & Restart' }))
    const deferredDialog = await findConfirmDialog('Safe update installation')
    expect(deferredDialog).toHaveTextContent(
      'Terminal Core build identity is checked. If it differs, replacement waits while a terminal is active.'
    )
    expect(deferredDialog).toHaveTextContent(
      'Kept and reconnected because the build matches: ACP Core.'
    )
    expect(deferredDialog).not.toHaveTextContent('No terminal is active')
    expect(updaterActions.installAndRestart).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()
  })

  it('installs only after the in-app confirmation is accepted, never through the native dialog', async () => {
    updaterFixture.downloaded = true
    updaterFixture.version = '1.2.3'
    updaterFixture.componentPolicy = policyWith({ acpCore: 'preserve', terminalCore: 'preserve' })
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Safe Install & Restart' }))
    const dialog = await findConfirmDialog('Safe update installation')
    expect(updaterActions.installAndRestart).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Safe Install & Restart' }))
    await waitFor(() => expect(updaterActions.installAndRestart).toHaveBeenCalledTimes(1))
    expect(nativeConfirm).not.toHaveBeenCalled()
  })

  it('shows durable plan states, the failed error, and a check that does not install', () => {
    updaterFixture.pendingUpdatePlan = pendingPlan('failed', { lastError: 'reconnect timed out' })
    const view = renderPage()

    expect(
      screen.getByText('Saved update plan failed. Review the error, then check again.')
    ).toBeInTheDocument()
    expect(screen.getByText('reconnect timed out')).toBeInTheDocument()
    expect(screen.queryByText('live-build-not-for-ui')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(updaterActions.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(updaterActions.installAndRestart).not.toHaveBeenCalled()

    updaterFixture.pendingUpdatePlan = pendingPlan('reconciling')
    view.rerender(
      <MemoryRouter>
        <AppPreferences />
        <InAppConfirmHost />
      </MemoryRouter>
    )
    expect(
      screen.getByText(
        'Saved update plan: components are reconnecting. This is not a zero-interruption swap.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument()

    updaterFixture.pendingUpdatePlan = pendingPlan('deferred', {
      deferredComponents: ['terminalCore']
    })
    view.rerender(
      <MemoryRouter>
        <AppPreferences />
        <InAppConfirmHost />
      </MemoryRouter>
    )
    expect(
      screen.getByText(
        'Saved update plan: replacement of Terminal Core is waiting because a terminal or AI session is still running. Restarting the app window does not interrupt them; to apply it now, use “Quit Se and End All Terminals” and reopen the app.'
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument()

    updaterFixture.pendingUpdatePlan = pendingPlan('completed')
    view.rerender(
      <MemoryRouter>
        <AppPreferences />
        <InAppConfirmHost />
      </MemoryRouter>
    )
    expect(
      screen.getByText(
        'Saved update plan finished. Matching Cores stayed running and were reconnected.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument()

    updaterFixture.pendingUpdatePlan = pendingPlan('prepared')
    view.rerender(
      <MemoryRouter>
        <AppPreferences />
        <InAppConfirmHost />
      </MemoryRouter>
    )
    expect(screen.queryByText('Pending component migration')).not.toBeInTheDocument()
  })

  it('keeps the AUR and manual update instructions unchanged', () => {
    updaterFixture.updateAvailable = true
    updaterFixture.version = '1.2.3'
    isAurUpdateMode.mockReturnValue(true)
    renderPage()

    expect(screen.getByText('Update through AUR with: yay -S se-manager')).toBeInTheDocument()
    expect(screen.queryByText('Release Channel')).not.toBeInTheDocument()

    isAurUpdateMode.mockReturnValue(false)
    updaterFixture.isManualUpdateMode = true
    renderPage()
    expect(
      screen.getByText(
        'Automatic update is unavailable. Please download and install the latest version manually.'
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open Download Page' })).toBeInTheDocument()
  })
})

describe('AppPreferences update component diff and forced install', () => {
  const tauriWindow = window as unknown as Record<string, unknown>

  beforeEach(() => {
    resetInAppConfirm()
    vi.clearAllMocks()
    tauriWindow.__TAURI_INTERNALS__ = {}
    isAurUpdateMode.mockReturnValue(false)
    hasActiveTerminalSessions.mockReturnValue(true)
    vi.mocked(nativeConfirm).mockResolvedValue(false)
    updaterFixture.updateAvailable = true
    updaterFixture.downloaded = true
    updaterFixture.version = '1.2.3'
    updaterFixture.isManualUpdateMode = false
    updaterFixture.pendingUpdatePlan = null
    updaterFixture.isDownloading = false
    updaterFixture.isPreparingDownload = false
    updaterFixture.downloadProgress = 0
    updaterFixture.componentPolicy = policyWith({
      renderer: 'restart',
      guiNative: 'restart',
      acpCore: 'defer-if-active',
      terminalCore: 'defer-if-active',
      pluginCore: 'defer-if-active'
    })
    fetchComponentRuntimeIdentities.mockResolvedValue({
      guiNative: 'build-guiNative',
      acpCore: { buildId: 'build-acpCore', activeResources: 2 },
      terminalCore: { buildId: 'old-terminal', activeResources: 3 },
      pluginCore: { buildId: 'old-plugin', activeResources: 1 }
    })
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
  })

  afterEach(() => {
    delete tauriWindow.__TAURI_INTERNALS__
    resetInAppConfirm()
    vi.mocked(nativeConfirm).mockReset()
  })

  it('lists each component with its running and new build ID', async () => {
    renderPage()

    const table = await screen.findByTestId('update-component-diff')
    const status = (component: string) =>
      table.querySelector(`tr[data-component="${component}"]`)?.getAttribute('data-status')
    expect(status('renderer')).toBe('bundled')
    expect(status('guiNative')).toBe('same')
    expect(status('acpCore')).toBe('same')
    expect(status('terminalCore')).toBe('replace')
    expect(status('pluginCore')).toBe('replace')
    expect(table).toHaveTextContent('old-plugin')
    expect(table).toHaveTextContent('old-terminal')
    expect(table).toHaveTextContent('3 terminal(s) running')
  })

  it('names the terminals a forced install ends and installs only after confirmation', async () => {
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Force Update' }))
    const dialog = await findConfirmDialog('Force update')
    expect(dialog).toHaveTextContent('This ends 3 running terminal(s) and 0 agent session(s).')
    expect(dialog).toHaveTextContent('their private runtime state resets')
    expect(dialog).toHaveTextContent('plugin installation records and configuration are preserved')
    expect(updaterActions.forceInstallAndRestart).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()
    // Ending running terminals/agents is destructive: danger styling, not default.
    expect(within(dialog).getByRole('button', { name: 'Force Update' })).toHaveClass(
      'bg-destructive'
    )

    fireEvent.click(within(dialog).getByRole('button', { name: 'Force Update' }))
    await waitFor(() => expect(updaterActions.forceInstallAndRestart).toHaveBeenCalledTimes(1))
    expect(updaterActions.installAndRestart).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()
  })

  it('does not force install when the in-app confirmation is cancelled', async () => {
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Force Update' }))
    const dialog = await findConfirmDialog('Force update')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Not now' }))

    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Force update' })).not.toBeInTheDocument()
    )
    expect(updaterActions.forceInstallAndRestart).not.toHaveBeenCalled()
    expect(nativeConfirm).not.toHaveBeenCalled()
  })

  it('offers a download with progress before the update is downloaded', () => {
    updaterFixture.downloaded = false
    updaterFixture.isDownloading = true
    updaterFixture.downloadProgress = 42

    renderPage()

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42')
    expect(screen.getByRole('button', { name: /42% complete/ })).toBeDisabled()
  })

  // The choice between a safe and a forced install is the point of the
  // section. It is on screen as soon as an update is found; installing still
  // waits for the download and for the user's click.
  it('shows the component diff and both install choices once an update is found', async () => {
    updaterFixture.downloaded = false

    renderPage()

    expect(await screen.findByTestId('update-component-diff')).toBeInTheDocument()
    const safe = screen.getByRole('button', { name: 'Safe Install & Restart' })
    const force = screen.getByRole('button', { name: 'Force Update' })
    expect(safe).toBeDisabled()
    expect(force).toBeDisabled()
    expect(
      screen.getByText(
        'Download first, then pick how to install. Nothing restarts until you choose.'
      )
    ).toBeInTheDocument()

    fireEvent.click(safe)
    fireEvent.click(force)
    expect(nativeConfirm).not.toHaveBeenCalled()
    expect(
      screen.queryByRole('heading', { name: 'Safe update installation' })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Force update' })).not.toBeInTheDocument()
    expect(updaterActions.installAndRestart).not.toHaveBeenCalled()
    expect(updaterActions.forceInstallAndRestart).not.toHaveBeenCalled()
  })

  it('opens at the updates section when a link asks for it', () => {
    const scrollIntoView = vi.fn()
    const original = window.HTMLElement.prototype.scrollIntoView
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView
    try {
      const { container } = render(
        <MemoryRouter initialEntries={['/preferences?section=updates']}>
          <AppPreferences />
        </MemoryRouter>
      )

      expect(scrollIntoView.mock.contexts).toContain(
        container.querySelector('[data-settings-section="updates"]')
      )
    } finally {
      window.HTMLElement.prototype.scrollIntoView = original
    }
  })

  it.each([
    ['devices', '设备'],
    ['invalid', '连接']
  ])('scrolls and focuses remote access %s', async (remoteSection, label) => {
    const original = window.HTMLElement.prototype.scrollIntoView
    const scrollIntoView = vi.fn()
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView
    try {
      render(
        <MemoryRouter
          initialEntries={[`/preferences?section=remote-access&remoteSection=${remoteSection}`]}
        >
          <AppPreferences />
        </MemoryRouter>
      )
      const heading = screen.getByRole('heading', { name: label })
      await waitFor(() => expect(heading).toHaveFocus())
      expect(scrollIntoView.mock.contexts).toContain(heading)
    } finally {
      window.HTMLElement.prototype.scrollIntoView = original
    }
  })

  it('does not scroll the page when switching tabs inside RemoteAccessCenter', async () => {
    const original = window.HTMLElement.prototype.scrollIntoView
    const scrollIntoView = vi.fn()
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView
    try {
      render(
        <MemoryRouter initialEntries={['/preferences?section=remote-access&remoteSection=screen']}>
          <AppPreferences />
        </MemoryRouter>
      )
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled())
      scrollIntoView.mockClear()

      const remoteNav = screen.getByRole('navigation', { name: '远程访问设置' })
      fireEvent.click(within(remoteNav).getByRole('link', { name: '连接' }))
      fireEvent.click(within(remoteNav).getByRole('link', { name: '安全' }))

      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
      expect(scrollIntoView).not.toHaveBeenCalled()
    } finally {
      window.HTMLElement.prototype.scrollIntoView = original
    }
  })

  it('enables both install choices once the update is downloaded', () => {
    renderPage()

    expect(screen.getByRole('button', { name: 'Safe Install & Restart' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Force Update' })).toBeEnabled()
    expect(
      screen.queryByText(
        'Download first, then pick how to install. Nothing restarts until you choose.'
      )
    ).not.toBeInTheDocument()
  })

  it('says the download is being prepared instead of showing 0% before it starts', () => {
    updaterFixture.downloaded = false
    updaterFixture.isDownloading = true
    updaterFixture.isPreparingDownload = true

    renderPage()

    expect(screen.getByRole('button', { name: /Preparing the download/ })).toBeDisabled()
    expect(screen.queryByRole('button', { name: /0% complete/ })).not.toBeInTheDocument()
  })
})

describe('AppPreferences updates and runtime grouping', () => {
  const tauriWindow = window as Window & { __TAURI_INTERNALS__?: Record<string, unknown> }
  const originalScrollIntoView = window.HTMLElement.prototype.scrollIntoView
  let scrollIntoView: ReturnType<typeof vi.fn>

  beforeEach(() => {
    cleanup()
    vi.clearAllMocks()
    scrollIntoView = vi.fn()
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView
    isAurUpdateMode.mockReturnValue(false)
    hasActiveTerminalSessions.mockReturnValue(false)
    Object.assign(updaterFixture, {
      isChecking: false,
      updateAvailable: false,
      downloaded: false,
      error: null,
      isManualUpdateMode: false,
      componentPolicy: null,
      pendingUpdatePlan: null,
      isDownloading: false,
      isPreparingDownload: false,
      downloadProgress: 0
    })
  })

  afterEach(async () => {
    // Unmount before resetting modules: the runtime panel owns a polling timer.
    cleanup()
    delete tauriWindow.__TAURI_INTERNALS__
    window.HTMLElement.prototype.scrollIntoView = originalScrollIntoView
    vi.restoreAllMocks()
    const { initializeI18n } = await import('@/i18n')
    await initializeI18n('en')
    vi.resetModules()
  })

  async function renderHostPage({
    desktop = true,
    platform = 'MacIntel',
    language = 'en',
    section
  }: {
    desktop?: boolean
    platform?: string
    language?: 'en' | 'zh-CN'
    section?: 'updates' | 'runtime' | 'agent-hooks'
  } = {}) {
    if (desktop) tauriWindow.__TAURI_INTERNALS__ = {}
    else delete tauriWindow.__TAURI_INTERNALS__
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform)

    // HOST is captured at import time. Reload the page and its real layout
    // after selecting the host; do not change product detection for tests.
    vi.resetModules()
    const { initializeI18n } = await import('@/i18n')
    const i18n = await initializeI18n(language)
    const { I18nextProvider } = await import('react-i18next')
    const { MemoryRouter: HostMemoryRouter } = await import('react-router-dom')
    const { useAppSettingsStore: hostSettingsStore } = await import('@/stores/app-settings-store')
    hostSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    const { coreRuntimeApi } = await import('@/lib/core-runtime-api')
    vi.mocked(coreRuntimeApi.status).mockClear()
    vi.mocked(coreRuntimeApi.restartCore).mockClear()
    vi.mocked(coreRuntimeApi.restartGui).mockClear()
    const { brandMigrationApi } = await import('@/lib/brand-migration-api')
    vi.spyOn(brandMigrationApi, 'detectLegacyData').mockResolvedValue(null)
    vi.spyOn(brandMigrationApi, 'lastRun').mockResolvedValue(null)
    const settingsSearch = await import('@/lib/settings-search')
    // Observe the index without replacing the search engine or SettingsLayout.
    const search = vi.spyOn(settingsSearch, 'searchSettings')
    const { default: HostAppPreferences } = await import('./AppPreferences')
    const rendered = render(
      <I18nextProvider i18n={i18n}>
        <HostMemoryRouter initialEntries={[`/preferences${section ? `?section=${section}` : ''}`]}>
          <HostAppPreferences />
        </HostMemoryRouter>
      </I18nextProvider>
    )
    await act(async () => {
      await Promise.resolve()
    })
    return { ...rendered, coreRuntimeApi, i18n, search }
  }

  function getSection(container: HTMLElement, id: string): HTMLElement {
    const section = container.querySelector<HTMLElement>(`[data-settings-section="${id}"]`)
    expect(section).toBeInTheDocument()
    if (!section) throw new Error(`Missing settings section: ${id}`)
    return section
  }

  it.each([
    {
      language: 'en' as const,
      updatesTitle: 'Updates & runtime status',
      privacyTitle: 'Privacy & data',
      diagnosticsTitle: 'Diagnostics & reset'
    },
    {
      language: 'zh-CN' as const,
      updatesTitle: '更新与运行状态',
      privacyTitle: '隐私与数据',
      diagnosticsTitle: '诊断与重置'
    }
  ])('keeps updates and runtime adjacent under the localized $language group', async ({
    language,
    updatesTitle,
    privacyTitle,
    diagnosticsTitle
  }) => {
    const { container, coreRuntimeApi, i18n } = await renderHostPage({ language })
    const nav = screen.getByRole('navigation', {
      name: i18n.t('layout.categoriesAria', { ns: 'settings' })
    })
    const updatesButton = within(nav).getByRole('button', {
      name: i18n.t('categories.updates', { ns: 'settings' }),
      exact: true
    })
    const runtimeButton = within(nav).getByRole('button', {
      name: i18n.t('categories.runtime', { ns: 'settings' }),
      exact: true
    })
    expect(updatesButton.nextElementSibling).toBe(runtimeButton)
    expect(runtimeButton.nextElementSibling).toHaveTextContent(
      i18n.t('categories.privacy', { ns: 'settings' })
    )

    const updates = getSection(container, 'updates')
    const runtime = getSection(container, 'runtime')
    expect(updates.previousElementSibling).toHaveAttribute('data-settings-divider', 'true')
    expect(updates.previousElementSibling).toHaveTextContent(updatesTitle)
    // Immediate element siblings, not merely the same section ordering: a
    // divider or unrelated node between these two must fail this regression.
    expect(updates.nextElementSibling).toBe(runtime)
    expect(runtime.previousElementSibling).toBe(updates)
    expect(runtime.nextElementSibling).toHaveAttribute('data-settings-divider', 'true')
    expect(runtime.nextElementSibling).toHaveTextContent(privacyTitle)
    expect(runtime.nextElementSibling?.nextElementSibling).toBe(getSection(container, 'privacy'))
    expect(getSection(container, 'privacy').nextElementSibling).toBe(
      getSection(container, 'data-migration')
    )
    expect(getSection(container, 'diagnostics').previousElementSibling).toHaveAttribute(
      'data-settings-divider',
      'true'
    )
    expect(getSection(container, 'diagnostics').previousElementSibling).toHaveTextContent(
      diagnosticsTitle
    )
    await waitFor(() => expect(coreRuntimeApi.status).toHaveBeenCalled())
    expect(coreRuntimeApi.restartCore).not.toHaveBeenCalled()
    expect(coreRuntimeApi.restartGui).not.toHaveBeenCalled()
  })

  it('opens the dedicated Hooks category with adapter management and the live view', async () => {
    const { container, i18n } = await renderHostPage({ section: 'agent-hooks' })
    const hooks = getSection(container, 'agent-hooks')
    const hooksLabel = i18n.t('categories.hooks', { ns: 'settings' })

    expect(within(hooks).getByRole('heading', { name: hooksLabel })).toBeInTheDocument()
    expect(within(hooks).getByText('Agent integrations')).toBeInTheDocument()
    expect(within(hooks).getByRole('heading', { name: 'Live sessions' })).toBeInTheDocument()
    // Moved, not duplicated: the AI agents section no longer carries hooks UI.
    const aiAgents = getSection(container, 'ai-agents')
    expect(within(aiAgents).queryByText('Agent integrations')).not.toBeInTheDocument()
    expect(within(aiAgents).queryByText('Live sessions')).not.toBeInTheDocument()
    expect(scrollIntoView.mock.contexts).toContain(hooks)
    expect(
      within(screen.getByRole('navigation', { name: 'Settings categories' })).getByRole('button', {
        name: hooksLabel,
        exact: true
      })
    ).toHaveAttribute('aria-current', 'true')
  })

  it('indexes Hooks right after AI agents and finds it by hook/hooks/集成/安装', async () => {
    const { search } = await renderHostPage()
    const index = search.mock.calls.at(-1)?.[1] ?? []
    const categoryIds = index.map((entry) => entry.categoryId)
    const hooksIndex = categoryIds.indexOf('agent-hooks')
    expect(hooksIndex).toBeGreaterThan(categoryIds.lastIndexOf('ai-agents'))
    expect(hooksIndex).toBeLessThan(categoryIds.indexOf('remote-access'))

    for (const query of ['hook', 'hooks', '集成', '安装']) {
      expect(search(query, index).some((entry) => entry.categoryId === 'agent-hooks')).toBe(true)
    }
  })

  it('keeps the privacy/data group when only data migration is available', async () => {
    const { container } = await renderHostPage({ platform: 'Linux x86_64' })
    expect(container.querySelector('[data-settings-section="privacy"]')).not.toBeInTheDocument()
    const migration = getSection(container, 'data-migration')
    expect(migration.previousElementSibling).toHaveAttribute('data-settings-divider', 'true')
    expect(migration.previousElementSibling).toHaveTextContent('Privacy & data')
    expect(migration.previousElementSibling?.previousElementSibling).toBe(
      getSection(container, 'runtime')
    )
    expect(getSection(container, 'updates').nextElementSibling).toBe(
      getSection(container, 'runtime')
    )
  })

  it('keeps the privacy/data group when only macOS privacy is available', async () => {
    const { container, coreRuntimeApi } = await renderHostPage({ desktop: false })
    const privacy = getSection(container, 'privacy')
    expect(privacy.previousElementSibling).toHaveAttribute('data-settings-divider', 'true')
    expect(privacy.previousElementSibling).toHaveTextContent('Privacy & data')
    expect(privacy.previousElementSibling?.previousElementSibling).toBe(
      getSection(container, 'updates')
    )
    expect(
      container.querySelector('[data-settings-section="data-migration"]')
    ).not.toBeInTheDocument()
    expect(container.querySelector('[data-settings-section="runtime"]')).not.toBeInTheDocument()
    expect(coreRuntimeApi.status).not.toHaveBeenCalled()
    expect(coreRuntimeApi.restartCore).not.toHaveBeenCalled()
    expect(coreRuntimeApi.restartGui).not.toHaveBeenCalled()
  })

  it('keeps the runtime search definition after all update entries and before privacy/data, and navigates to runtime', async () => {
    const { container, i18n, search } = await renderHostPage()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'runtime' } })
    const runtimeLabel = i18n.t('categories.runtime', { ns: 'settings' })
    const result = within(
      screen.getByRole('navigation', { name: 'Settings categories' })
    ).getByRole('button', {
      name: `${runtimeLabel}${runtimeLabel}`,
      exact: true
    })
    const index = search.mock.calls.at(-1)?.[1]
    expect(index).toBeDefined()
    const categoryIds = index?.map((entry) => entry.categoryId) ?? []
    const runtimeIndex = categoryIds.indexOf('runtime')
    expect(runtimeIndex).toBeGreaterThan(categoryIds.lastIndexOf('updates'))
    expect(categoryIds.filter((id) => id === 'updates')).toHaveLength(3)
    expect(categoryIds.filter((id) => id === 'runtime')).toHaveLength(1)
    expect(categoryIds.indexOf('privacy')).toBeGreaterThan(runtimeIndex)
    expect(categoryIds.indexOf('data-migration')).toBeGreaterThan(runtimeIndex)
    expect(index?.[runtimeIndex]).toMatchObject({ categoryId: 'runtime', label: runtimeLabel })

    scrollIntoView.mockClear()
    fireEvent.click(result)
    expect(scrollIntoView.mock.contexts).toContain(getSection(container, 'runtime'))
    expect(scrollIntoView.mock.contexts).not.toContain(getSection(container, 'updates'))
  })

  it.each([
    'updates',
    'runtime'
  ] as const)('preserves the desktop %s deep link', async (section) => {
    const { container, i18n } = await renderHostPage({ section })
    const target = getSection(container, section)
    expect(scrollIntoView.mock.contexts).toContain(target)
    const label = i18n.t(`categories.${section}`, { ns: 'settings' })
    expect(
      within(screen.getByRole('navigation', { name: 'Settings categories' })).getByRole('button', {
        name: label,
        exact: true
      })
    ).toHaveAttribute('aria-current', 'true')
  })

  it.each([
    'updates',
    'runtime'
  ] as const)('keeps browser updates available without runtime or empty privacy groups for a %s link', async (section) => {
    const { container, coreRuntimeApi, i18n, search } = await renderHostPage({
      desktop: false,
      platform: 'Linux x86_64',
      section
    })
    const updates = getSection(container, 'updates')
    expect(updates.previousElementSibling).toHaveTextContent('Updates & runtime status')
    expect(updates.nextElementSibling).toHaveAttribute('data-settings-divider', 'true')
    expect(updates.nextElementSibling).toHaveTextContent('Diagnostics & reset')
    expect(updates.nextElementSibling?.nextElementSibling).toBe(
      getSection(container, 'diagnostics')
    )
    expect(container.querySelector('[data-settings-section="runtime"]')).not.toBeInTheDocument()
    expect(container.querySelector('[data-settings-section="privacy"]')).not.toBeInTheDocument()
    expect(
      container.querySelector('[data-settings-section="data-migration"]')
    ).not.toBeInTheDocument()
    expect(screen.queryByText('Privacy & data')).not.toBeInTheDocument()
    const nav = screen.getByRole('navigation', { name: 'Settings categories' })
    expect(
      within(nav).getByRole('button', {
        name: i18n.t('categories.updates', { ns: 'settings' }),
        exact: true
      })
    ).toBeInTheDocument()
    expect(
      within(nav).queryByRole('button', {
        name: i18n.t('categories.runtime', { ns: 'settings' }),
        exact: true
      })
    ).not.toBeInTheDocument()
    if (section === 'updates') expect(scrollIntoView.mock.contexts).toContain(updates)

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'runtime' } })
    expect(search.mock.calls.at(-1)?.[1].some((entry) => entry.categoryId === 'runtime')).toBe(
      false
    )
    expect(coreRuntimeApi.status).not.toHaveBeenCalled()
    expect(coreRuntimeApi.restartCore).not.toHaveBeenCalled()
    expect(coreRuntimeApi.restartGui).not.toHaveBeenCalled()
  })
})
