import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getMock, setMock, listHostsMock, deployMock, probeMock, isTauriRef } = vi.hoisted(() => ({
  getMock: vi.fn(),
  setMock: vi.fn(),
  listHostsMock: vi.fn(),
  deployMock: vi.fn(),
  probeMock: vi.fn(),
  isTauriRef: { current: true }
}))

vi.mock('@/lib/api', () => ({
  tunnelConfigApi: {
    get: (...args: unknown[]) => getMock(...args),
    set: (...args: unknown[]) => setMock(...args),
    listSshHosts: (...args: unknown[]) => listHostsMock(...args),
    deploySeRelay: (...args: unknown[]) => deployMock(...args),
    probeSeRelay: (...args: unknown[]) => probeMock(...args)
  }
}))

vi.mock('@/stores/ssh-store', () => ({
  useSSHStore: (
    selector: (state: { profiles: unknown[]; loadProfiles: () => Promise<void> }) => unknown
  ) =>
    selector({
      profiles: [
        {
          id: 'prof-1',
          name: 'Test VPS',
          host: '66.154.107.152',
          port: 22,
          username: 'root',
          authMethod: 'key',
          privateKeyPath: '~/.ssh/id_ed25519'
        }
      ],
      loadProfiles: async () => {}
    })
}))

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => isTauriRef.current
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

import { RemoteAccessSettings } from './RemoteAccessSettings'

const VIEW = {
  provider: 'cloudflareQuick' as const,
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

describe('RemoteAccessSettings', () => {
  beforeEach(() => {
    getMock.mockReset()
    setMock.mockReset()
    listHostsMock.mockReset()
    deployMock.mockReset()
    probeMock.mockReset()
    isTauriRef.current = true
    getMock.mockResolvedValue({ success: true, data: VIEW })
    listHostsMock.mockResolvedValue({ success: true, data: [] })
    setMock.mockResolvedValue({
      success: true,
      data: { ...VIEW, provider: 'cloudflareNamed', cloudflareNamedHostname: 'se.example.com' }
    })
    deployMock.mockResolvedValue({
      success: true,
      data: {
        host: '66.154.107.152',
        port: 8443,
        version: '0.1.0',
        spkiSha256: 'a'.repeat(64),
        serviceManager: 'systemd-system',
        udpQuicReachable: true,
        tcpHttpReachable: true,
        diagnostic: 'QUIC/UDP and TCP fallback ready'
      }
    })
    probeMock.mockResolvedValue({
      success: true,
      data: {
        host: '66.154.107.152',
        port: 8443,
        version: '0.1.0',
        spkiSha256: 'a'.repeat(64),
        serviceManager: 'systemd-system',
        udpQuicReachable: true,
        tcpHttpReachable: true,
        diagnostic: 'OK'
      }
    })
  })

  it('shows a desktop-only notice in the web client', () => {
    isTauriRef.current = false
    render(<RemoteAccessSettings />)
    expect(screen.getByText('remoteAccess.desktopOnly')).toBeDefined()
    expect(getMock).not.toHaveBeenCalled()
  })

  it('loads the current provider and persists a named-tunnel switch', async () => {
    render(<RemoteAccessSettings />)
    const select = await screen.findByLabelText('remoteAccess.provider')
    fireEvent.change(select, { target: { value: 'cloudflareNamed' } })
    await waitFor(() => {
      expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ provider: 'cloudflareNamed' }))
    })
  })

  it('imports an OpenSSH config host into the reverse-tunnel form', async () => {
    getMock.mockResolvedValue({
      success: true,
      data: { ...VIEW, provider: 'sshReverse' }
    })
    listHostsMock.mockResolvedValue({
      success: true,
      data: [
        {
          name: 'vps',
          host: '1.2.3.4',
          port: 22,
          username: 'ubuntu',
          authMethod: 'key',
          privateKeyPath: '/home/u/.ssh/id_ed25519'
        }
      ]
    })
    render(<RemoteAccessSettings />)
    const picker = await screen.findByLabelText('remoteAccess.sshConfigHost')
    fireEvent.change(picker, { target: { value: 'vps' } })
    expect((screen.getByLabelText('remoteAccess.sshHost') as HTMLInputElement).value).toBe(
      '1.2.3.4'
    )
    expect((screen.getByLabelText('remoteAccess.sshUser') as HTMLInputElement).value).toBe('ubuntu')
    expect(screen.queryByText('remoteAccess.sshPublicHttps')).toBeNull()
    expect(screen.getByLabelText('remoteAccess.sshPassword')).toBeDefined()
  })

  it('selects a saved SSH profile for seRelay and runs save + auto-deploy', async () => {
    getMock.mockResolvedValue({
      success: true,
      data: { ...VIEW, provider: 'seRelay' }
    })
    setMock.mockResolvedValue({
      success: true,
      data: {
        ...VIEW,
        provider: 'seRelay',
        seRelaySshProfileId: 'prof-1',
        sshHost: '66.154.107.152',
        sshPort: 22,
        sshUser: 'root',
        seRelayPort: 8443
      }
    })
    render(<RemoteAccessSettings />)
    const profilePicker = await screen.findByLabelText('remoteAccess.seRelaySavedProfile')
    fireEvent.change(profilePicker, { target: { value: 'prof-1' } })
    expect((screen.getByLabelText('remoteAccess.sshHost') as HTMLInputElement).value).toBe(
      '66.154.107.152'
    )
    fireEvent.click(screen.getByRole('button', { name: 'remoteAccess.seRelaySaveAndDeploy' }))
    await waitFor(() => {
      expect(setMock).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'seRelay',
          seRelaySshProfileId: 'prof-1',
          sshHost: '66.154.107.152',
          seRelayPort: 8443
        })
      )
      expect(deployMock).toHaveBeenCalledTimes(1)
    })
    expect(await screen.findByText('remoteAccess.seRelayUdpReady')).toBeDefined()
    expect(screen.getByText('remoteAccess.seRelayTcpReady')).toBeDefined()
  })
})
