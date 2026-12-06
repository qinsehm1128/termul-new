import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteDesktopSettings as DesktopSettings } from '@/lib/remote-desktop-api'
import { useRemoteAccessModel } from '@/stores/remote-access-model'
import {
  firstMissingRemotePermission,
  REMOTE_PERMISSION_RETRY_LIMIT_MS,
  REMOTE_PERMISSION_RETRY_MS,
  RemoteDesktopSecurityToggles,
  RemoteDesktopSettings,
  remoteDesktopOptInsPresent
} from './RemoteDesktopSettings'

const mocks = vi.hoisted(() => ({
  openPrivacyPane: vi.fn(),
  refresh: vi.fn(),
  updateSettings: vi.fn(),
  desktop: true
}))
vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => mocks.desktop }))
vi.mock('@/lib/macos-permissions-api', () => ({ openPrivacyPane: mocks.openPrivacyPane }))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn()
}))

type ModelSlice = Partial<{
  settings: DesktopSettings | null
  settingsError: boolean
  savingSettings: boolean
  refreshing: boolean
  refresh: (reason: string) => Promise<void>
  updateSettings: (patch: Record<string, boolean>) => Promise<void>
}>

const initial = useRemoteAccessModel.getInitialState()

/**
 * Merge a slice on top of the current store so its actions are never dropped.
 * Tests install `refresh`/`updateSettings` mocks once in `beforeEach` and then
 * only override data fields; spreading `initial` here would silently restore the
 * real actions and make every mock assertion fail.
 */
function setModel(slice: ModelSlice): void {
  useRemoteAccessModel.setState({ ...useRemoteAccessModel.getState(), ...slice } as never, true)
}

const legacy: DesktopSettings = {
  supported: true,
  viewEnabled: true,
  controlEnabled: false,
  permissions: { screenRecording: true, accessibility: false }
}
const modern: DesktopSettings = {
  ...legacy,
  allowRemoteUnlock: false,
  allowWakeOnLan: false,
  disconnectLockAllowed: false,
  allowAudio: false,
  allowVirtualDisplay: false
}
const allGranted = (base: DesktopSettings): DesktopSettings => ({
  ...base,
  permissions: { screenRecording: true, accessibility: true }
})

function renderScreen() {
  return render(
    <MemoryRouter>
      <RemoteDesktopSettings />
    </MemoryRouter>
  )
}
function renderSecurity() {
  return render(
    <MemoryRouter>
      <RemoteDesktopSecurityToggles />
    </MemoryRouter>
  )
}

async function loaded() {
  await screen.findByRole('switch', { name: '允许查看桌面' })
  await waitFor(() =>
    expect(screen.getByRole('switch', { name: '允许查看桌面' }).hasAttribute('disabled')).toBe(
      false
    )
  )
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.desktop = true
  mocks.openPrivacyPane.mockResolvedValue(undefined)
  mocks.refresh.mockResolvedValue(undefined)
  mocks.updateSettings.mockResolvedValue(undefined)
  // Start from a clean, fully-populated store, then hand the actions to mocks.
  useRemoteAccessModel.setState(initial, true)
  setModel({
    settings: modern,
    settingsError: false,
    savingSettings: false,
    refreshing: false,
    refresh: mocks.refresh,
    updateSettings: mocks.updateSettings
  })
})
afterEach(() => {
  cleanup()
  useRemoteAccessModel.setState(initial, true)
})

describe('shared permission gate', () => {
  it('asks for Screen Recording while anything is shared, Accessibility only while control is armed', () => {
    expect(firstMissingRemotePermission(null)).toBeNull()
    expect(
      firstMissingRemotePermission({
        ...legacy,
        permissions: { screenRecording: false, accessibility: false }
      })
    ).toBe('screenRecording')
    expect(firstMissingRemotePermission(legacy)).toBeNull()
    expect(
      firstMissingRemotePermission({
        ...legacy,
        controlEnabled: true,
        permissions: { screenRecording: true, accessibility: false }
      })
    ).toBe('accessibility')
    expect(firstMissingRemotePermission(allGranted({ ...legacy, controlEnabled: true }))).toBeNull()
    expect(
      firstMissingRemotePermission({
        ...legacy,
        supported: false,
        permissions: { screenRecording: false, accessibility: false }
      })
    ).toBeNull()
  })

  it('reports only the opt-ins the host actually exposed', () => {
    expect(remoteDesktopOptInsPresent(legacy)).toEqual([])
    expect(remoteDesktopOptInsPresent(modern)).toEqual([
      'allowRemoteUnlock',
      'allowWakeOnLan',
      'disconnectLockAllowed',
      'allowAudio',
      'allowVirtualDisplay'
    ])
    expect(
      remoteDesktopOptInsPresent({ ...modern, allowAudio: undefined, allowVirtualDisplay: false })
    ).toEqual([
      'allowRemoteUnlock',
      'allowWakeOnLan',
      'disconnectLockAllowed',
      'allowVirtualDisplay'
    ])
  })
})

describe('RemoteDesktopSettings · Screen section', () => {
  it('renders legacy host fallback without opt-in controls and does not mutate on mount', async () => {
    setModel({ settings: legacy })
    renderScreen()
    await loaded()
    expect(screen.getByRole('switch', { name: '允许查看桌面' }).getAttribute('aria-checked')).toBe(
      'true'
    )
    expect(
      screen.getByRole('switch', { name: '允许控制鼠标键盘' }).getAttribute('aria-checked')
    ).toBe('false')
    expect(screen.queryByRole('switch', { name: '断线即锁屏' })).toBeNull()
    expect(screen.queryByText('辅助功能 ·')).toBeNull()
    expect(mocks.updateSettings).not.toHaveBeenCalled()
    expect(mocks.openPrivacyPane).not.toHaveBeenCalled()
  })

  it('orders Screen Recording before Accessibility and asks for Accessibility only when control is on', async () => {
    setModel({
      settings: {
        ...modern,
        controlEnabled: true,
        permissions: { screenRecording: false, accessibility: false }
      }
    })
    renderScreen()
    await loaded()
    const rows = screen.getAllByTestId(/-state$/).map((node) => node.dataset.testid)
    expect(rows).toEqual(['screenRecording-state', 'accessibility-state'])
    expect(screen.getByTestId('screenRecording-state').textContent).toBe('未授权')
    expect(screen.getByTestId('accessibility-state').textContent).toBe('未授权')
    expect(screen.getByText('未授权时只能保持连接，无法查看画面。')).toBeTruthy()
    expect(screen.getByText('未授权时仅可观看，无法控制鼠标和键盘。')).toBeTruthy()
    expect(
      screen.queryByText('已配对设备可操作这台电脑。随时可以关闭，正在进行的控制会立即停止。')
    ).toBeNull()
  })

  it('hides permission explanation paragraphs when permissions are already granted', async () => {
    setModel({ settings: allGranted({ ...modern, controlEnabled: true }) })
    renderScreen()
    await loaded()
    expect(screen.getByTestId('screenRecording-state')).toHaveTextContent('已授权')
    expect(screen.getByTestId('accessibility-state')).toHaveTextContent('已授权')
    expect(screen.queryByText('未授权时只能保持连接，无法查看画面。')).toBeNull()
    expect(screen.queryByText('未授权时仅可观看，无法控制鼠标和键盘。')).toBeNull()
  })

  it('does not disable already-loaded switches during a background refresh', async () => {
    setModel({ settings: allGranted({ ...modern, controlEnabled: true }), refreshing: true })
    renderScreen()
    expect(screen.getByRole('switch', { name: '允许查看桌面' })).toBeEnabled()
    expect(screen.getByRole('switch', { name: '允许控制鼠标键盘' })).toBeEnabled()
    cleanup()
    renderSecurity()
    expect(screen.getByRole('switch', { name: '允许同一网络唤醒' })).toBeEnabled()
    expect(screen.getByRole('switch', { name: '断线即锁屏' })).toBeEnabled()
  })

  it('hides Accessibility and shows no permission block when nothing is shared', async () => {
    setModel({ settings: { ...modern, viewEnabled: false, controlEnabled: false } })
    renderScreen()
    await loaded()
    expect(screen.queryByTestId('screenRecording-state')).toBeNull()
    expect(screen.queryByTestId('accessibility-state')).toBeNull()
    expect(screen.queryByText('系统权限')).toBeNull()
  })

  it('disables the control switch when viewing is off instead of pretending it can arm', async () => {
    setModel({ settings: { ...modern, viewEnabled: false } })
    renderScreen()
    await loaded()
    expect(screen.getByRole('switch', { name: '允许控制鼠标键盘' }).hasAttribute('disabled')).toBe(
      true
    )
    fireEvent.click(screen.getByRole('switch', { name: '允许控制鼠标键盘' }))
    expect(mocks.updateSettings).not.toHaveBeenCalled()
  })

  it('links to the pairing QR on the connection section via the shared hash-router href', async () => {
    renderScreen()
    await loaded()
    const link = screen.getByRole('link', { name: '生成配对二维码' })
    expect(link.getAttribute('href')).toBe(
      '/preferences?section=remote-access&remoteSection=connection'
    )
  })

  it('sends only the explicit switch patch through the shared model', async () => {
    renderScreen()
    await loaded()
    fireEvent.click(screen.getByRole('switch', { name: '允许控制鼠标键盘' }))
    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1))
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({ controlEnabled: true })
    fireEvent.click(screen.getByRole('switch', { name: '允许查看桌面' }))
    await waitFor(() =>
      expect(mocks.updateSettings).toHaveBeenLastCalledWith({ viewEnabled: false })
    )
  })

  it('opens the existing privacy facade only on explicit clicks', async () => {
    setModel({
      settings: {
        ...modern,
        controlEnabled: true,
        permissions: { screenRecording: false, accessibility: false }
      }
    })
    renderScreen()
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: '打开屏幕录制系统设置' }))
    expect(mocks.openPrivacyPane).toHaveBeenLastCalledWith('screenRecording')
    fireEvent.click(screen.getByRole('button', { name: '打开辅助功能系统设置' }))
    expect(mocks.openPrivacyPane).toHaveBeenLastCalledWith('accessibility')
    mocks.openPrivacyPane.mockRejectedValueOnce(new Error('x'))
    fireEvent.click(screen.getByRole('button', { name: '打开屏幕录制系统设置' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('alert').textContent).toContain('无法打开系统设置')
  })

  it('re-checks every second for up to 30s while a permission is missing, then stops and offers a manual check', async () => {
    vi.useFakeTimers()
    try {
      setModel({
        settings: { ...modern, permissions: { screenRecording: false, accessibility: false } }
      })
      renderScreen()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByTestId('permission-retry-status').textContent).toContain('每秒自动检查')
      expect(screen.queryByText(/移除并重新添加此应用/)).toBeNull()
      const before = mocks.refresh.mock.calls.filter(([reason]) => reason === 'permissions').length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REMOTE_PERMISSION_RETRY_MS * 5)
      })
      const after = mocks.refresh.mock.calls.filter(([reason]) => reason === 'permissions').length
      expect(after - before).toBeGreaterThanOrEqual(4)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          REMOTE_PERMISSION_RETRY_LIMIT_MS - REMOTE_PERMISSION_RETRY_MS * 5 - 1
        )
      })
      expect(screen.queryByText(/移除并重新添加此应用/)).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(screen.getByTestId('permission-retry-status')).toHaveTextContent(
        /若已授权但仍显示未授权.*隐私与安全性.*移除并重新添加此应用.*重启应用/
      )
      const settled = mocks.refresh.mock.calls.filter(([reason]) => reason === 'permissions').length
      expect(settled - before).toBe(
        REMOTE_PERMISSION_RETRY_LIMIT_MS / REMOTE_PERMISSION_RETRY_MS - 1
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REMOTE_PERMISSION_RETRY_MS * 3)
      })
      expect(mocks.refresh.mock.calls.filter(([reason]) => reason === 'permissions').length).toBe(
        settled
      )
      fireEvent.click(screen.getByRole('button', { name: '手动检查权限' }))
      expect(mocks.refresh).toHaveBeenLastCalledWith('settings')
      expect(screen.getByTestId('permission-retry-status').textContent).toContain('每秒自动检查')
      expect(screen.queryByText(/移除并重新添加此应用/)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes the retry window as soon as the grant lands and stops re-checking', async () => {
    vi.useFakeTimers()
    try {
      setModel({
        settings: { ...modern, permissions: { screenRecording: false, accessibility: false } }
      })
      renderScreen()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REMOTE_PERMISSION_RETRY_MS)
      })
      act(() => {
        setModel({ settings: allGranted(modern) })
      })
      expect(screen.queryByTestId('permission-retry-status')).toBeNull()
      const settled = mocks.refresh.mock.calls.length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REMOTE_PERMISSION_RETRY_MS * 3)
      })
      expect(mocks.refresh.mock.calls.length).toBe(settled)
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-checks on window focus independent of the bounded window', async () => {
    setModel({ settings: allGranted(modern) })
    renderScreen()
    await loaded()
    const before = mocks.refresh.mock.calls.length
    fireEvent(window, new Event('focus'))
    await waitFor(() => expect(mocks.refresh.mock.calls.length).toBe(before + 1))
    expect(mocks.refresh.mock.calls[before][0]).toBe('focus')
  })

  it('loads once from the model when settings are still absent and retries after a read failure', async () => {
    setModel({ settings: null, settingsError: false })
    renderScreen()
    expect(screen.getByRole('status').textContent).toContain('正在读取')
    expect(mocks.refresh.mock.calls).toEqual([['settings']])
    act(() => {
      setModel({ settings: null, settingsError: true })
    })
    expect(screen.getByRole('alert').textContent).toContain('无法读取远程桌面设置')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(mocks.refresh.mock.calls).toEqual([['settings'], ['settings']])
    act(() => setModel({ settings: modern, settingsError: false }))
    await loaded()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the previous value and explains a save failure', async () => {
    mocks.updateSettings.mockRejectedValueOnce(new Error('secret'))
    renderScreen()
    await loaded()
    fireEvent.click(screen.getByRole('switch', { name: '允许控制鼠标键盘' }))
    await screen.findByText('无法保存远程桌面设置，请重试')
    expect(
      screen.getByRole('switch', { name: '允许控制鼠标键盘' }).getAttribute('aria-checked')
    ).toBe('false')
  })

  it('explains SCREEN_UNSUPPORTED honestly when the host rejects an enable', async () => {
    mocks.updateSettings.mockRejectedValueOnce(new Error('SCREEN_UNSUPPORTED'))
    renderScreen()
    await loaded()
    fireEvent.click(screen.getByRole('switch', { name: '允许查看桌面' }))
    expect((await screen.findByRole('alert')).textContent).toContain('这台设备不支持这项能力')
  })

  it('offers permission states, manual checks and focus refresh in the browser without native actions', () => {
    mocks.desktop = false
    setModel({
      settings: {
        ...modern,
        controlEnabled: true,
        permissions: { screenRecording: true, accessibility: false }
      }
    })
    renderScreen()
    expect(screen.getByRole('switch', { name: '允许查看桌面' })).toBeEnabled()
    expect(screen.getByTestId('screenRecording-state')).toHaveTextContent('已授权')
    expect(screen.getByTestId('accessibility-state')).toHaveTextContent('未授权')
    expect(screen.queryByRole('button', { name: /打开.*系统设置/ })).toBeNull()
    expect(screen.queryByRole('link', { name: '生成配对二维码' })).toBeNull()
    expect(screen.queryByTestId('permission-retry-status')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '手动检查权限' }))
    fireEvent(window, new Event('focus'))
    expect(mocks.refresh.mock.calls).toEqual([['settings'], ['settings'], ['focus']])
    expect(mocks.openPrivacyPane).not.toHaveBeenCalled()
  })

  it('shows an unsupported platform without exposing switches', async () => {
    setModel({ settings: { ...modern, supported: false } })
    renderScreen()
    expect(screen.getByText('此设备不支持远程桌面')).toBeTruthy()
    renderSecurity()
    expect(screen.getAllByText('此设备不支持远程桌面').length).toBe(2)
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('cleans up the focus listener and the retry timer on unmount', async () => {
    setModel({
      settings: { ...modern, permissions: { screenRecording: false, accessibility: false } }
    })
    const { unmount } = renderScreen()
    await loaded()
    const reads = mocks.refresh.mock.calls.length
    unmount()
    fireEvent(window, new Event('focus'))
    await new Promise((resolve) => setTimeout(resolve, REMOTE_PERMISSION_RETRY_MS * 2))
    expect(mocks.refresh.mock.calls.length).toBe(reads)
  })

  it('RV-013: shows a stale-values alert with retry while cached switches stay on screen', async () => {
    setModel({ settings: modern, settingsError: true })
    renderScreen()
    await loaded()
    // The cached switches remain usable/visible, but the operator is told the
    // values may be stale (e.g. an opt-in cleared by the host) and can retry.
    expect(screen.getByRole('switch', { name: '允许查看桌面' }).getAttribute('aria-checked')).toBe(
      'true'
    )
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('无法刷新远程桌面设置')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(mocks.refresh).toHaveBeenLastCalledWith('settings')
    act(() => setModel({ settingsError: false }))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('RemoteDesktopSecurityToggles · opt-ins', () => {
  it('lists the five opt-ins in prototype order with one accessible capability description each', async () => {
    setModel({ settings: modern })
    renderSecurity()
    const toggles = await screen.findAllByRole('switch')
    expect(toggles.map((node) => node.getAttribute('aria-label'))).toEqual([
      '断线即锁屏',
      '允许同一网络唤醒',
      '允许远程解锁',
      '转发 Mac 声音',
      '使用虚拟显示器'
    ])
    expect(toggles[0]).toHaveAccessibleDescription(
      /需辅助功能权限.*意外断线等待 60 秒.*有人正在使用 Mac 时不锁屏/
    )
    expect(toggles[1]).toHaveAccessibleDescription(/同一局域网.*公网中继不支持/)
    expect(toggles[2]).toHaveAccessibleDescription(/macOS 不允许第三方应用远程解锁/)
    expect(toggles[3]).toHaveAccessibleDescription(/Mac 和协商后的会话均支持音频/)
    expect(toggles[4]).toHaveAccessibleDescription(/Mac 和协商后的会话均支持虚拟显示器/)
    expect(
      within(screen.getByRole('region', { name: '远程桌面安全选项' })).getAllByRole('paragraph')
    ).toHaveLength(5)
    expect(screen.queryByRole('tooltip')).toBeNull()
    cleanup()
    setModel({ settings: legacy })
    renderSecurity()
    expect(screen.getByText('此设备没有可配置的远程桌面安全选项')).toBeTruthy()
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('hides only the opt-ins the host omits instead of showing dead switches', async () => {
    setModel({ settings: { ...modern, allowAudio: undefined, allowVirtualDisplay: undefined } })
    renderSecurity()
    const toggles = await screen.findAllByRole('switch')
    expect(toggles.map((node) => node.getAttribute('aria-label'))).toEqual([
      '断线即锁屏',
      '允许同一网络唤醒',
      '允许远程解锁'
    ])
  })

  it('blocks enabling unsupported remote unlock but lets a legacy true value be cleared', async () => {
    renderSecurity()
    const toggle = screen.getByRole('switch', { name: '允许远程解锁' })
    expect(toggle).toBeDisabled()
    fireEvent.click(toggle)
    expect(mocks.updateSettings).not.toHaveBeenCalled()
    act(() => setModel({ settings: { ...modern, allowRemoteUnlock: true } }))
    expect(toggle).toBeEnabled()
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(mocks.updateSettings).toHaveBeenCalledWith({ allowRemoteUnlock: false })
    )
  })

  it('sends a single-key patch through the model for each toggle', async () => {
    setModel({ settings: allGranted(modern) })
    renderSecurity()
    await screen.findAllByRole('switch')
    fireEvent.click(screen.getByRole('switch', { name: '允许同一网络唤醒' }))
    await waitFor(() =>
      expect(mocks.updateSettings).toHaveBeenLastCalledWith({ allowWakeOnLan: true })
    )
    fireEvent.click(screen.getByRole('switch', { name: '断线即锁屏' }))
    await waitFor(() =>
      expect(mocks.updateSettings).toHaveBeenLastCalledWith({ disconnectLockAllowed: true })
    )
    fireEvent.click(screen.getByRole('switch', { name: '转发 Mac 声音' }))
    await waitFor(() => expect(mocks.updateSettings).toHaveBeenLastCalledWith({ allowAudio: true }))
    fireEvent.click(screen.getByRole('switch', { name: '使用虚拟显示器' }))
    await waitFor(() =>
      expect(mocks.updateSettings).toHaveBeenLastCalledWith({ allowVirtualDisplay: true })
    )
  })

  it('blocks enabling disconnect lock without Accessibility but allows opting out without re-granting it', async () => {
    setModel({ settings: { ...modern, controlEnabled: true } })
    renderSecurity()
    const toggle = await screen.findByRole('switch', { name: '断线即锁屏' })
    expect(toggle.hasAttribute('disabled')).toBe(true)
    expect(toggle).toHaveAccessibleDescription(/需辅助功能权限/)
    fireEvent.click(toggle)
    expect(mocks.updateSettings).not.toHaveBeenCalled()
    act(() => {
      setModel({ settings: allGranted({ ...modern, controlEnabled: true }) })
    })
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: '断线即锁屏' }).hasAttribute('disabled')).toBe(
        false
      )
    )
    act(() => setModel({ settings: { ...modern, disconnectLockAllowed: true } }))
    expect(toggle).toBeEnabled()
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(mocks.updateSettings).toHaveBeenCalledWith({ disconnectLockAllowed: false })
    )
  })

  it('disables every toggle while a save is in flight and blocks a concurrent change', async () => {
    let finish!: () => void
    mocks.updateSettings.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    setModel({ settings: allGranted(modern) })
    renderSecurity()
    await screen.findAllByRole('switch')
    fireEvent.click(screen.getByRole('switch', { name: '允许同一网络唤醒' }))
    act(() => {
      setModel({ savingSettings: true })
    })
    const toggle = screen.getByRole('switch', { name: '断线即锁屏' })
    expect(toggle.hasAttribute('disabled')).toBe(true)
    fireEvent.click(toggle)
    expect(mocks.updateSettings).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    act(() => {
      setModel({ savingSettings: false })
    })
    expect(screen.getByRole('switch', { name: '断线即锁屏' }).hasAttribute('disabled')).toBe(false)
  })

  it('keeps the previous value and offers a generic message on save failure', async () => {
    mocks.updateSettings.mockRejectedValueOnce(new Error('secret'))
    setModel({ settings: allGranted(modern) })
    renderSecurity()
    await screen.findAllByRole('switch')
    fireEvent.click(screen.getByRole('switch', { name: '允许同一网络唤醒' }))
    expect((await screen.findByRole('alert')).textContent).toBe('无法保存远程桌面设置，请重试')
    expect(
      screen.getByRole('switch', { name: '允许同一网络唤醒' }).getAttribute('aria-checked')
    ).toBe('false')
  })

  it('loads from the model and offers retry after a read failure', async () => {
    setModel({ settings: null, settingsError: false })
    renderSecurity()
    expect(screen.getByRole('status').textContent).toContain('正在读取')
    expect(mocks.refresh.mock.calls).toEqual([['settings']])
    act(() => {
      setModel({ settings: null, settingsError: true })
    })
    expect(screen.getByRole('status').textContent).toBe('无法读取远程桌面安全设置')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(mocks.refresh.mock.calls).toEqual([['settings'], ['settings']])
  })

  it('RV-013: shows a stale-values alert with retry while cached opt-ins stay on screen', async () => {
    setModel({ settings: allGranted(modern), settingsError: true })
    renderSecurity()
    const toggle = await screen.findByRole('switch', { name: '允许同一网络唤醒' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('无法刷新远程桌面设置')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(mocks.refresh).toHaveBeenLastCalledWith('settings')
    act(() => setModel({ settingsError: false }))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
