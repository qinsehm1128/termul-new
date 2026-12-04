import {
  REMOTE_DEVICE_SCOPES,
  type RemoteDevice,
  type RemoteDevicePathObservation
} from '@shared/remote-devices'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeviceManagementPanel } from './DeviceManagementPanel'

const api = vi.hoisted(() => ({
  list: vi.fn(),
  rename: vi.fn(),
  setPermissions: vi.fn(),
  grantAll: vi.fn(),
  disconnect: vi.fn(),
  revoke: vi.fn(),
  disconnectAll: vi.fn(),
  audit: vi.fn(),
  pairingCode: vi.fn()
}))
vi.mock('@/lib/remote-devices-api', () => ({ remoteDevicesApi: api }))
vi.mock('@/stores/project-store', () => ({
  useProjectStore: (select: (state: { activeProjectId: string }) => unknown) =>
    select({ activeProjectId: 'p1' })
}))
const phone: RemoteDevice = {
  id: 'phone',
  name: '手机',
  platform: 'ios',
  createdAt: 1794210000,
  lastSeen: 1794210020,
  scopes: ['view'],
  revokedAt: null,
  legacy: false,
  projectId: 'p1',
  connectionCount: 2
}
const legacy: RemoteDevice = {
  ...phone,
  id: 'legacy-host',
  name: '旧版主机',
  legacy: true,
  projectId: null
}
const observedAtMs = 1794210020000
const observation = {
  kind: 'lan',
  rttUs: 12_340,
  sampleSource: 'quic',
  observedAtMs,
  active: true
} satisfies RemoteDevicePathObservation
const model = {
  refresh: vi.fn<() => Promise<void>>(),
  invalidateDevices: vi.fn<() => Promise<void>>(),
  revokeAll: vi.fn<() => Promise<void>>()
}

function panel(overrides: Partial<ComponentProps<typeof DeviceManagementPanel>> = {}) {
  return (
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <DeviceManagementPanel
        {...model}
        devices={{
          devices: [
            phone,
            { ...phone, id: 'other', name: '其他项目设备', projectId: 'p2' },
            legacy
          ],
          revision: 1
        }}
        audit={[{ at: 1794210020, event: 'device_disconnect', deviceId: 'phone' }]}
        devicesError={false}
        refreshing={false}
        {...overrides}
      />
    </MemoryRouter>
  )
}

beforeEach(() => {
  vi.resetAllMocks()
  for (const request of [...Object.values(api), ...Object.values(model)]) {
    request.mockResolvedValue(undefined)
  }
})

afterEach(() => vi.useRealTimers())

describe('DeviceManagementPanel', () => {
  it('uses the shared list, filters by project, and links to Connection for pairing', () => {
    render(panel())
    const row = screen.getByRole('listitem', { name: '手机' })
    expect(within(row).getByText('在线 · 2 个连接')).toBeDefined()
    expect(screen.queryByText('其他项目设备')).toBeNull()
    fireEvent.click(screen.getByLabelText('全部设备'))
    expect(screen.getByText('其他项目设备')).toBeDefined()
    const old = screen.getByRole('listitem', { name: '旧版主机' })
    expect(within(old).getByText('旧版主机凭据 · 不可单独撤销')).toBeDefined()
    expect(within(old).queryByRole('button', { name: '撤销配对' })).toBeNull()
    expect(within(old).queryByRole('button', { name: '全部授权' })).toBeNull()
    expect(screen.getByRole('link', { name: '前往连接设置配对设备' }).getAttribute('href')).toBe(
      '/preferences?section=remote-access&remoteSection=connection'
    )
    expect(api.pairingCode).not.toHaveBeenCalled()
    expect(api.list).not.toHaveBeenCalled()
  })

  it('updates a scope, grants all separately, renames, and invalidates the shared model', async () => {
    render(panel())
    const row = screen.getByRole('listitem', { name: '手机' })
    fireEvent.click(within(row).getByText('设备与权限'))
    expect(within(row).getAllByRole('checkbox')).toHaveLength(REMOTE_DEVICE_SCOPES.length)
    fireEvent.click(within(row).getByLabelText('终端输入'))
    await waitFor(() =>
      expect(api.setPermissions).toHaveBeenCalledWith('phone', ['view', 'terminal.input'])
    )
    await waitFor(() =>
      expect(within(row).getByRole('button', { name: '全部授权' })).toHaveProperty(
        'disabled',
        false
      )
    )
    fireEvent.click(within(row).getByRole('button', { name: '全部授权' }))
    await waitFor(() => expect(api.grantAll).toHaveBeenCalledWith('phone'))
    await waitFor(() =>
      expect(within(row).getByLabelText('手机 名称')).toHaveProperty('disabled', false)
    )
    fireEvent.change(within(row).getByLabelText('手机 名称'), { target: { value: '我的手机' } })
    fireEvent.click(within(row).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.rename).toHaveBeenCalledWith('phone', '我的手机'))
    expect(model.invalidateDevices).toHaveBeenCalledTimes(3)
    expect(REMOTE_DEVICE_SCOPES).not.toContain('manage')
  })

  it('keeps disconnecting a socket separate from revoking its credential', async () => {
    render(panel())
    const row = screen.getByRole('listitem', { name: '手机' })
    expect(within(row).getByRole('button', { name: '断开连接' }).getAttribute('title')).toContain(
      '可重新连接'
    )
    fireEvent.click(within(row).getByRole('button', { name: '断开连接' }))
    await waitFor(() => expect(api.disconnect).toHaveBeenCalledWith('phone'))
    expect(api.revoke).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(within(row).getByRole('button', { name: '撤销配对' })).toHaveProperty(
        'disabled',
        false
      )
    )
    fireEvent.click(within(row).getByRole('button', { name: '撤销配对' }))
    await waitFor(() => expect(api.revoke).toHaveBeenCalledWith('phone'))
    expect(model.invalidateDevices).toHaveBeenCalledTimes(2)
  })

  it('requires confirmation, with cross-project and unused-code consequences, before revoking all', async () => {
    render(panel())
    const trigger = screen.getByRole('button', { name: '撤销所有设备配对' })
    fireEvent.click(trigger)
    const dialog = screen.getByRole('alertdialog', { name: '撤销所有设备配对？' })
    expect(dialog.textContent).toContain('所有项目')
    expect(dialog.textContent).toContain('旧版主机凭据')
    expect(dialog.textContent).toContain('尚未使用的配对码立即失效')
    expect(dialog.textContent).toContain('所有设备都必须重新配对')
    expect(model.revokeAll).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(model.revokeAll).not.toHaveBeenCalled()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: '撤销全部并断开' }))
    await waitFor(() => expect(model.revokeAll).toHaveBeenCalledTimes(1))
    expect(api.disconnectAll).not.toHaveBeenCalled()
  })

  it('reads audit from the shared model, preserving safe errors and UNIX-second timestamps', async () => {
    render(panel())
    fireEvent.click(screen.getByRole('button', { name: '操作记录' }))
    expect(model.refresh).toHaveBeenCalledWith('devices')
    expect(api.audit).not.toHaveBeenCalled()
    const audit = screen.getByRole('list', { name: '操作记录' })
    expect(audit.textContent).toContain(new Date(1794210020 * 1000).toLocaleString())
    expect(audit.textContent).toContain('手机')
    api.revoke.mockRejectedValue(new Error('SECRET'))
    fireEvent.click(screen.getByRole('button', { name: '撤销配对' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '设备操作失败，请重试')
    expect(document.body.textContent).not.toContain('SECRET')
    expect(model.invalidateDevices).not.toHaveBeenCalled()
  })

  it('distinguishes an empty device list from failed loading', () => {
    const { rerender } = render(panel({ devices: null, devicesError: true }))
    expect(screen.getByRole('alert').textContent).toContain('设备列表加载失败')
    expect(screen.queryByText('暂无设备')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '刷新设备' }))
    expect(model.refresh).toHaveBeenCalledWith('manual')
    rerender(panel({ devices: { devices: [], revision: 1 } }))
    expect(screen.getByText('暂无设备')).toBeDefined()
  })
})

describe('device path observations', () => {
  beforeEach(() => vi.useFakeTimers({ now: observedAtMs }))

  function observed(pathObservation?: RemoteDevicePathObservation, revokedAt?: number) {
    return panel({
      devices: {
        devices: [{ ...phone, pathObservation, revokedAt: revokedAt ?? null }],
        revision: 1
      }
    })
  }

  it.each([
    ['lan', 'quic', 'LAN', 'RTT'],
    ['tailnet', 'quic', 'Tailnet', 'RTT'],
    ['p2p', 'pathProbe', 'P2P', 'RTT'],
    ['relay', 'relayProbe', 'Relay', '中继探针 RTT'],
    ['unknown', 'quic', '未知', 'RTT']
  ] as const)('shows the %s observation and valid %s RTT', (kind, sampleSource, label, metric) => {
    render(observed({ ...observation, kind, sampleSource }))
    expect(screen.getByText(`路径 · ${label}`)).toBeDefined()
    expect(screen.getByText(`${metric} · 12 ms`)).toBeDefined()
  })

  it.each([
    ['missing observation', undefined],
    ['inactive observation', { ...observation, active: false }],
    ['expired observation', { ...observation, observedAtMs: observedAtMs - 10_000 }],
    ['future observation', { ...observation, observedAtMs: observedAtMs + 1 }],
    ['bad timestamp', { ...observation, observedAtMs: Number.NaN }],
    ['unknown route without a measurement', { ...observation, kind: 'unknown', rttUs: undefined }]
  ] as const)('shows no inferred path or RTT with %s even when the device is online', (_, path) => {
    render(observed(path))
    expect(screen.getByText('在线 · 2 个连接')).toBeDefined()
    expect(screen.getByText('路径 · 未知')).toBeDefined()
    expect(screen.getByText('RTT · —')).toBeDefined()
  })

  it.each([
    ['no measurement', { rttUs: undefined }],
    ['negative RTT', { rttUs: -12 }],
    ['zero RTT', { rttUs: 0 }],
    ['non-finite RTT', { rttUs: Number.POSITIVE_INFINITY }],
    ['no sample provenance', { sampleSource: undefined }],
    ['a relay probe on a direct path', { sampleSource: 'relayProbe' }]
  ] as const)('retains the observed path but hides RTT with %s', (_, invalid) => {
    render(observed({ ...observation, ...invalid }))
    expect(screen.getByText('路径 · LAN')).toBeDefined()
    expect(screen.getByText('RTT · —')).toBeDefined()
  })

  it('expires on the 10s boundary even without a model refresh', () => {
    render(observed(observation))
    act(() => vi.advanceTimersByTime(9_999))
    expect(screen.getByText('RTT · 12 ms')).toBeDefined()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.getByText('路径 · 未知')).toBeDefined()
    expect(screen.getByText('RTT · —')).toBeDefined()
    expect(model.refresh).not.toHaveBeenCalled()
  })

  it('does not carry direct RTT over to relay or display a revoked device observation', () => {
    const { rerender } = render(observed(observation))
    rerender(observed({ ...observation, kind: 'relay' }))
    expect(screen.getByText('路径 · Relay')).toBeDefined()
    expect(screen.getByText('RTT · —')).toBeDefined()
    rerender(observed({ ...observation, kind: 'relay', sampleSource: 'relayProbe' }, 1794210020))
    expect(screen.getByText('已撤销')).toBeDefined()
    expect(screen.getByText('路径 · 未知')).toBeDefined()
    expect(screen.getByText('RTT · —')).toBeDefined()
  })
})
