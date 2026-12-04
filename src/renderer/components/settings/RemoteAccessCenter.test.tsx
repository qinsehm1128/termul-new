import type { RemoteStatus } from '@shared/types/ipc.types'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearRemoteAccessCredential,
  setRemoteAccessCredential
} from '@/lib/remote-access-credential'
import type { RemoteAccessSection } from '@/lib/remote-access-navigation'
import type { RemoteDesktopSettings } from '@/lib/remote-desktop-api'
import { useRemoteAccessModel } from '@/stores/remote-access-model'
import { RemoteAccessCenter, remoteAccessDiagnostics } from './RemoteAccessCenter'

const mocks = vi.hoisted(() => ({
  local: true,
  confirm: vi.fn(),
  refresh: vi.fn(),
  revoke: vi.fn(),
  pair: vi.fn(),
  setServiceEnabled: vi.fn()
}))
vi.mock('@/lib/tauri-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tauri-runtime')>()),
  isTauriContext: () => mocks.local
}))
vi.mock('@/lib/in-app-confirm', () => ({ requestConfirm: mocks.confirm }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('qrcode.react', () => ({
  QRCodeSVG: ({ value }: { value: string }) => <div data-testid="pairing-qr" data-value={value} />
}))

const service: RemoteStatus = {
  running: true,
  port: 1234,
  bindMode: 'localhost',
  bindHost: '127.0.0.1',
  url: 'https://address-sentinel.invalid',
  tunnelUrl: null,
  publishMode: 'tunnel',
  tunnelProvider: 'unknown-provider-sentinel',
  accessUrl: 'https://legacy-user@pair.test/path?token=old#credential-sentinel'
}
const desktop: RemoteDesktopSettings = {
  supported: true,
  viewEnabled: true,
  controlEnabled: true,
  permissions: { screenRecording: true, accessibility: true },
  allowAudio: false
}

function show(section: RemoteAccessSection) {
  return render(
    <MemoryRouter>
      <RemoteAccessCenter section={section} />
    </MemoryRouter>
  )
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.local = true
  mocks.refresh.mockResolvedValue(undefined)
  mocks.revoke.mockResolvedValue(undefined)
  useRemoteAccessModel.setState({
    status: service,
    settings: desktop,
    refresh: mocks.refresh,
    revokeAll: mocks.revoke,
    issuePairing: mocks.pair,
    setServiceEnabled: mocks.setServiceEnabled
  })
})
afterEach(() => {
  cleanup()
  clearRemoteAccessCredential()
  vi.unstubAllGlobals()
  useRemoteAccessModel.setState(useRemoteAccessModel.getInitialState(), true)
})

describe('RemoteAccessCenter', () => {
  it('confirms network exposure before starting the service', async () => {
    useRemoteAccessModel.setState({ status: { ...service, running: false } })
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    show('connection')
    const serviceSwitch = screen.getByRole('switch', { name: '远程服务' })
    fireEvent.click(serviceSwitch)
    await waitFor(() =>
      expect(mocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({ title: '开启远程服务？' })
      )
    )
    expect(mocks.setServiceEnabled).not.toHaveBeenCalled()
    fireEvent.click(serviceSwitch)
    await waitFor(() => expect(mocks.setServiceEnabled).toHaveBeenCalledWith(true))
  })

  it('requires consent before the single pairing reset/revoke-all operation', async () => {
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    show('security')
    expect(mocks.refresh.mock.calls).toEqual([['settings']])
    fireEvent.click(screen.getByRole('button', { name: '重置配对' }))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    expect(mocks.revoke).not.toHaveBeenCalled()
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: 'danger',
        message: expect.stringMatching(/设备.*撤销.*配对码.*作废/)
      })
    )
    fireEvent.click(screen.getByRole('button', { name: '重置配对' }))
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledTimes(1))
  })

  it('requires missing screen permissions first, and renders only the short-lived code and clean origin', () => {
    useRemoteAccessModel.setState({
      settings: { ...desktop, permissions: { screenRecording: true, accessibility: false } }
    })
    show('connection')
    expect(screen.getByRole('link', { name: '先授予屏幕权限' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '生成一次性配对码' })).toBeNull()
    act(() =>
      useRemoteAccessModel.setState({
        settings: {
          ...desktop,
          controlEnabled: false,
          permissions: { screenRecording: true, accessibility: false }
        }
      })
    )
    fireEvent.click(screen.getByRole('button', { name: '生成一次性配对码' }))
    expect(mocks.pair).toHaveBeenCalledTimes(1)
    act(() =>
      useRemoteAccessModel.setState({
        pairing: {
          origin: 'https://pair.test',
          code: 'short-lived',
          expiresAt: Date.now() / 1000 + 5
        }
      })
    )
    expect(screen.getByTestId('pairing-qr')).toHaveAttribute(
      'data-value',
      'https://pair.test/#pair=short-lived'
    )
  })

  it.each([
    'connection',
    'devices',
    'network'
  ] as const)('falls back from the native %s section to Screen in the browser', (section) => {
    mocks.local = false
    show(section)
    const navigation = screen.getByRole('navigation', { name: '远程访问设置' })
    expect(
      within(navigation)
        .getAllByRole('link')
        .map((link) => link.textContent)
    ).toEqual(['屏幕', '安全'])
    expect(within(navigation).getByRole('link', { name: '屏幕' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.getByRole('switch', { name: '允许查看桌面' })).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: '远程服务' })).toBeNull()
  })

  it('shows only settings toggles in browser Security', () => {
    mocks.local = false
    show('security')
    expect(screen.getByRole('switch', { name: '转发 Mac 声音' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '重置配对' })).toBeNull()
    expect(screen.queryByRole('button', { name: '导出脱敏诊断' })).toBeNull()
    expect(mocks.refresh.mock.calls).toEqual([['settings']])
  })

  it.each([
    ['screen', '允许查看桌面', '无法读取远程桌面设置。请重试'],
    ['security', '转发 Mac 声音', '无法读取远程桌面安全设置']
  ] as const)('makes one rejected settings GET on %s mount, then one per explicit retry or focus', async (section, toggle, error) => {
    mocks.local = false
    useRemoteAccessModel.setState(useRemoteAccessModel.getInitialState(), true)
    const settingsUrl = `${window.location.origin}/api/remote-desktop/settings`
    // More than two calls can finish successfully so a broken retry loop fails the
    // assertions instead of keeping the test runner in an infinite microtask chain.
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(desktop))
    const forbidden = () => Response.json({ code: 'FORBIDDEN' }, { status: 403 })
    fetcher.mockResolvedValueOnce(forbidden()).mockResolvedValueOnce(forbidden())
    vi.stubGlobal('fetch', fetcher)
    show(section)
    await screen.findByText(error)
    const retry = screen.getByRole('button', { name: '重试' })
    await waitFor(() => expect(retry).toBeEnabled())
    expect(screen.queryByRole('switch')).toBeNull()
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      settingsUrl,
      expect.objectContaining({ method: 'GET' })
    )
    await act(async () => fireEvent.click(retry))
    expect(retry).toBeEnabled()
    expect(fetcher).toHaveBeenCalledTimes(2)
    fireEvent(window, new Event('focus'))
    expect(await screen.findByRole('switch', { name: toggle })).toBeEnabled()
    expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [settingsUrl, 'GET'],
      [settingsUrl, 'GET'],
      [settingsUrl, 'GET']
    ])
  })

  it('reloads once per browser credential change and saves only in the admitted scope', async () => {
    mocks.local = false
    useRemoteAccessModel.setState(useRemoteAccessModel.getInitialState(), true)
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, request) => {
      if (new Headers(request?.headers).get('authorization') !== 'Bearer operator-fixture') {
        return Response.json({ code: 'FORBIDDEN' }, { status: 403 })
      }
      return Response.json({ ...desktop, allowAudio: request?.method === 'PUT' })
    })
    vi.stubGlobal('fetch', fetcher)
    show('security')
    await screen.findByText('无法读取远程桌面安全设置')
    expect(fetcher).toHaveBeenCalledTimes(1)

    act(() => setRemoteAccessCredential('operator-fixture'))
    const audio = await screen.findByRole('switch', { name: '转发 Mac 声音' })
    expect(audio).toBeEnabled()
    expect(fetcher).toHaveBeenCalledTimes(2)
    fireEvent.click(audio)
    await waitFor(() => expect(audio).toBeChecked())
    expect(fetcher).toHaveBeenLastCalledWith(
      `${window.location.origin}/api/remote-desktop/settings`,
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ allowAudio: true }) })
    )

    act(() => setRemoteAccessCredential('non-operator-fixture'))
    await screen.findByText('无法读取远程桌面安全设置')
    expect(screen.queryByRole('switch')).toBeNull()
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'PUT', 'GET'])
  })

  it('exports only allowlisted connection fields and stable codes without raw errors, IDs or credentials', () => {
    useRemoteAccessModel.setState({
      serviceError: 'error-sentinel',
      desktopState: {
        viewers: 2,
        controllers: 1,
        display: 'display-sentinel',
        controlEnabled: true
      },
      pairing: { origin: 'https://pair.test', code: 'pairing-sentinel', expiresAt: 0 }
    })
    const data = remoteAccessDiagnostics('0.16.0')
    expect(data).toMatchObject({
      serviceRunning: true,
      appVersion: '0.16.0',
      controllers: 1,
      provider: null,
      errors: ['SERVICE_CHANGE_FAILED']
    })
    expect(JSON.stringify(data)).not.toContain('sentinel')
    expect(JSON.stringify(data)).not.toContain('https://')
    expect(remoteAccessDiagnostics('0.16.0/secret-sentinel').appVersion).toBeNull()
  })
})
