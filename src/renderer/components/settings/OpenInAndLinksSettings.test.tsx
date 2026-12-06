import { brandCanonical, LEGACY } from '@shared/brand'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import {
  MAX_CUSTOM_OPEN_IN_APPS,
  OPEN_IN_APPS_STORAGE_KEY,
  useOpenInAppsStore
} from '@/stores/open-in-apps-store'
import { DEFAULT_APP_SETTINGS, type TerminalUrlOpenMode } from '@/types/settings'
import { OpenInAndLinksSettings } from './OpenInAndLinksSettings'

vi.mock('@/lib/api', () => ({
  persistenceApi: {
    writeDebounced: vi.fn().mockResolvedValue(undefined)
  }
}))

describe('OpenInAndLinksSettings', () => {
  beforeEach(() => {
    localStorage.removeItem(OPEN_IN_APPS_STORAGE_KEY)
    useOpenInAppsStore.getState().reset()
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
  })

  afterEach(() => {
    cleanup()
    localStorage.removeItem(OPEN_IN_APPS_STORAGE_KEY)
    useOpenInAppsStore.getState().reset()
  })

  it('toggles built-in Open In apps and persists state', () => {
    render(<OpenInAndLinksSettings />)

    const zedSwitch = screen.getByRole('switch', { name: 'Zed' })
    expect(zedSwitch).toBeChecked()

    fireEvent.click(zedSwitch)
    expect(useOpenInAppsStore.getState().disabledBuiltinIds).toContain('zed')
    expect(zedSwitch).not.toBeChecked()
  })

  it('adds and removes custom external apps up to the 8-app cap', () => {
    render(<OpenInAndLinksSettings />)

    fireEvent.click(screen.getByRole('button', { name: 'Add App' }))
    fireEvent.change(screen.getByLabelText('Custom app name'), { target: { value: 'Neovide' } })
    fireEvent.change(screen.getByLabelText('Custom app command'), {
      target: { value: 'neovide' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save App' }))

    expect(useOpenInAppsStore.getState().customApps).toHaveLength(1)
    expect(screen.getAllByText('Neovide').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(`1 / ${MAX_CUSTOM_OPEN_IN_APPS}`)).toBeInTheDocument()

    // Remove it
    fireEvent.click(screen.getByRole('button', { name: 'Remove Neovide' }))
    expect(useOpenInAppsStore.getState().customApps).toHaveLength(0)

    // Fill up to max cap (8)
    act(() => {
      for (let i = 1; i <= MAX_CUSTOM_OPEN_IN_APPS; i += 1) {
        useOpenInAppsStore.getState().addCustomApp({ name: `App ${i}`, command: `app-${i}` })
      }
    })
    expect(
      screen.getByText(`${MAX_CUSTOM_OPEN_IN_APPS} / ${MAX_CUSTOM_OPEN_IN_APPS}`)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add App' })).toBeDisabled()
  })

  it('updates plain-click and middle-click terminal URL segmented controls', () => {
    render(<OpenInAndLinksSettings />)

    const plainGroup = screen.getByRole('group', { name: 'Plain-click URL behavior' })
    expect(within(plainGroup).getByRole('button', { name: 'Actions' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )

    fireEvent.click(within(plainGroup).getByRole('button', { name: 'Open URL' }))
    expect(useOpenInAppsStore.getState().terminalLinkPrefs.leftClickUrl).toBe('open-in-app-browser')

    const targetGroup = screen.getByRole('group', { name: 'Open URL target' })
    fireEvent.click(within(targetGroup).getByRole('button', { name: 'System Browser' }))
    expect(useOpenInAppsStore.getState().terminalLinkPrefs.leftClickUrl).toBe(
      'open-in-system-browser'
    )

    fireEvent.click(within(plainGroup).getByRole('button', { name: 'Leave to terminal' }))
    expect(useOpenInAppsStore.getState().terminalLinkPrefs.leftClickUrl).toBe('pass-to-terminal')

    const middleGroup = screen.getByRole('group', { name: 'Middle-click URL behavior' })
    fireEvent.click(within(middleGroup).getByRole('button', { name: 'Copy' }))
    expect(useOpenInAppsStore.getState().terminalLinkPrefs.middleClickUrl).toBe('copy')
  })

  it('normalizes legacy terminalUrlOpenMode and updates Cmd+Click URL target', () => {
    useAppSettingsStore.setState({
      settings: {
        ...DEFAULT_APP_SETTINGS,
        terminalUrlOpenMode: LEGACY.urlOpenMode as TerminalUrlOpenMode
      },
      isLoaded: true
    })
    render(<OpenInAndLinksSettings />)

    const select = screen.getByLabelText('Open Terminal Links In') as HTMLSelectElement
    expect(select.value).toBe(brandCanonical().urlOpenMode)
    // Display normalization must not mutate persisted state until changed.
    expect(useAppSettingsStore.getState().settings.terminalUrlOpenMode).toBe(LEGACY.urlOpenMode)

    fireEvent.change(select, { target: { value: 'system' } })
    expect(useAppSettingsStore.getState().settings.terminalUrlOpenMode).toBe('system')
  })
})
