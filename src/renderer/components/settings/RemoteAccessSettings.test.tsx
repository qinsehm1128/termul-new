import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

vi.mock('@/stores/ssh-store', () => {
  const state = {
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
  }
  return { useSSHStore: (selector: (value: typeof state) => unknown) => selector(state) }
})

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => isTauriRef.current
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

import { useRemoteAccessModel } from '@/stores/remote-access-model'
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
    useRemoteAccessModel.setState({ tunnel: null, tunnelError: false })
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

  it.each([
    'cloudflareNamed',
    'cloudflareQuick'
  ] as const)('keeps cached form edits when the mount refresh reports %s', async (provider) => {
    const cached = {
      ...VIEW,
      provider: 'cloudflareNamed' as const,
      cloudflareNamedHostname: 'cached.example.com',
      cloudflareNamedLocalPort: 18787
    }
    const fresh = {
      ...cached,
      provider,
      cloudflareNamedHostname: 'fresh.example.com',
      cloudflareNamedLocalPort: 28787
    }
    const saved = {
      ...fresh,
      provider: cached.provider,
      cloudflareNamedHostname: 'saved.example.com',
      cloudflareNamedTokenSet: true
    }
    useRemoteAccessModel.setState({ tunnel: cached })
    let resolveRefresh!: (result: { success: true; data: typeof fresh }) => void
    getMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefresh = resolve
      })
    )
    setMock.mockResolvedValueOnce({ success: true, data: saved })

    render(<RemoteAccessSettings />)
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1))
    const hostname = screen.getByLabelText<HTMLInputElement>('remoteAccess.namedHostname')
    const token = screen.getByLabelText<HTMLInputElement>('remoteAccess.namedToken')
    const port = screen.getByLabelText<HTMLInputElement>('remoteAccess.namedLocalPort')
    expect(hostname.value).toBe('cached.example.com')
    expect(port.value).toBe('18787')
    fireEvent.change(hostname, { target: { value: 'draft.example.com' } })
    const draftToken = 'draft-value'
    fireEvent.change(token, { target: { value: draftToken } })

    await act(async () => resolveRefresh({ success: true, data: fresh }))

    expect(useRemoteAccessModel.getState().tunnel).toBe(fresh)
    // RV-012: the provider is no longer pinned by typing. The select follows the
    // host snapshot; text edits survive the refresh, while a credential typed for
    // the previous provider is dropped for review instead of being mixed in.
    expect(screen.getByLabelText<HTMLSelectElement>('remoteAccess.provider').value).toBe(provider)
    if (provider === 'cloudflareNamed') {
      expect(port.value).toBe('28787')
      expect(hostname.value).toBe('draft.example.com')
      expect(token.value).toBe(draftToken)
    } else {
      // A quick tunnel has no fields and no save button; the typed token was
      // bound to the named-tunnel provider and must not carry over.
      expect(screen.queryByLabelText('remoteAccess.namedHostname')).toBeNull()
      expect(screen.queryByRole('button', { name: 'remoteAccess.save' })).toBeNull()
      expect(screen.getByRole('alert').textContent).toBe(
        'remoteAccess.credentialDestinationChanged'
      )
      return
    }

    fireEvent.click(screen.getByRole('button', { name: 'remoteAccess.save' }))
    await waitFor(() => {
      expect(setMock).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'cloudflareNamed',
          cloudflareNamedHostname: 'draft.example.com',
          cloudflareNamedLocalPort: 28787,
          cloudflareNamedToken: draftToken
        })
      )
      expect(hostname.value).toBe('saved.example.com')
      expect(token.value).toBe('')
    })
  })

  it('imports an OpenSSH config host into the reverse-tunnel form with name and IP search', async () => {
    getMock.mockResolvedValue({
      success: true,
      data: { ...VIEW, provider: 'sshReverse' }
    })
    listHostsMock.mockResolvedValue({
      success: true,
      data: [
        {
          name: 'prod-tokyo',
          host: '10.20.30.40',
          port: 2222,
          username: 'ops',
          authMethod: 'key',
          privateKeyPath: '/home/u/.ssh/prod_ed25519'
        },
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
    fireEvent.click(picker)

    const searchInput = await screen.findByPlaceholderText('remoteAccess.sshSearchPlaceholder')
    // Search by IP narrows the list to the matching host.
    fireEvent.change(searchInput, { target: { value: '1.2.3.4' } })
    expect(screen.queryByRole('option', { name: /prod-tokyo/i })).toBeNull()
    const vpsOption = screen.getByRole('option', { name: /vps/i })
    fireEvent.click(vpsOption)

    expect((screen.getByLabelText('remoteAccess.sshHost') as HTMLInputElement).value).toBe(
      '1.2.3.4'
    )
    expect((screen.getByLabelText('remoteAccess.sshUser') as HTMLInputElement).value).toBe('ubuntu')
    expect(screen.queryByText('remoteAccess.sshPublicHttps')).toBeNull()
    expect(screen.getByLabelText('remoteAccess.sshPassword')).toBeDefined()

    // Re-open and search by host name; non-matching query shows empty state.
    fireEvent.click(screen.getByLabelText('remoteAccess.sshConfigHost'))
    const secondSearch = await screen.findByPlaceholderText('remoteAccess.sshSearchPlaceholder')
    fireEvent.change(secondSearch, { target: { value: 'no-such-host' } })
    expect(screen.getByText('remoteAccess.sshSearchNoMatches')).toBeDefined()

    fireEvent.change(secondSearch, { target: { value: 'tokyo' } })
    fireEvent.keyDown(secondSearch, { key: 'Enter' })
    expect((screen.getByLabelText('remoteAccess.sshHost') as HTMLInputElement).value).toBe(
      '10.20.30.40'
    )
    expect((screen.getByLabelText('remoteAccess.sshUser') as HTMLInputElement).value).toBe('ops')
  })

  it('selects a saved SSH profile via IP/name search for seRelay and runs save + auto-deploy', async () => {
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
    fireEvent.click(profilePicker)
    const searchInput = await screen.findByPlaceholderText('remoteAccess.sshSearchPlaceholder')
    fireEvent.change(searchInput, { target: { value: '66.154' } })
    fireEvent.click(screen.getByRole('option', { name: /Test VPS/i }))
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

  it('RV-012: drops a credential draft when a later snapshot names a different destination, and asks for review', async () => {
    const cached = {
      ...VIEW,
      provider: 'sshReverse' as const,
      sshHost: 'old.example.com',
      sshUser: 'old'
    }
    const moved = { ...cached, sshHost: 'new.example.com', sshUser: 'new' }
    useRemoteAccessModel.setState({ tunnel: cached })
    let resolveRefresh!: (result: { success: true; data: typeof moved }) => void
    getMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefresh = resolve
      })
    )
    render(<RemoteAccessSettings />)
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1))
    const host = screen.getByLabelText<HTMLInputElement>('remoteAccess.sshHost')
    const password = screen.getByLabelText<HTMLInputElement>('remoteAccess.sshPassword')
    expect(host.value).toBe('old.example.com')
    fireEvent.change(password, { target: { value: 'typed-for-old-destination' } })

    // The host moved the reverse tunnel elsewhere while the credential sat in the draft.
    await act(async () => resolveRefresh({ success: true, data: moved }))
    expect(useRemoteAccessModel.getState().tunnel).toBe(moved)

    expect(screen.getByRole('alert').textContent).toBe('remoteAccess.credentialDestinationChanged')
    expect(password.value).toBe('')
    expect(host.value).toBe('new.example.com')

    // Save sends the refreshed destination without the stale credential.
    fireEvent.click(screen.getByRole('button', { name: 'remoteAccess.save' }))
    await waitFor(() => expect(setMock).toHaveBeenCalledOnce())
    const sent = setMock.mock.calls[0][0] as Record<string, unknown>
    expect(sent).toMatchObject({
      provider: 'sshReverse',
      sshHost: 'new.example.com',
      sshUser: 'new'
    })
    expect(sent.sshPassword).toBeUndefined()
  })

  it('RV-012: keeps the credential draft when the refresh leaves the destination unchanged', async () => {
    const cached = { ...VIEW, provider: 'sshReverse' as const, sshHost: 'same.example.com' }
    const fresh = { ...cached, sshPublicHostname: 'refreshed.example.com:18787' }
    useRemoteAccessModel.setState({ tunnel: cached })
    let resolveRefresh!: (result: { success: true; data: typeof fresh }) => void
    getMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefresh = resolve
      })
    )
    render(<RemoteAccessSettings />)
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1))
    const password = screen.getByLabelText<HTMLInputElement>('remoteAccess.sshPassword')
    fireEvent.change(password, { target: { value: 'still-mine' } })
    await act(async () => resolveRefresh({ success: true, data: fresh }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(password.value).toBe('still-mine')
  })

  it('RV-012: does not pin the old provider when the user types during a provider switch', async () => {
    const frpView = { ...VIEW, provider: 'frp' as const }
    const namedView = { ...VIEW, provider: 'cloudflareNamed' as const }
    useRemoteAccessModel.setState({ tunnel: frpView })
    // The mount refresh must agree with the cached snapshot, or it would win.
    getMock.mockResolvedValue({ success: true, data: frpView })
    let resolveSwitch!: (result: { success: true; data: typeof namedView }) => void
    setMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSwitch = resolve
      })
    )
    render(<RemoteAccessSettings />)
    await screen.findByLabelText('remoteAccess.provider')

    // Switch provider; while that save is in flight the FRP fields are still shown.
    fireEvent.change(screen.getByLabelText('remoteAccess.provider'), {
      target: { value: 'cloudflareNamed' }
    })
    await waitFor(() => expect(setMock).toHaveBeenCalledOnce())
    expect(setMock.mock.calls[0][0]).toMatchObject({ provider: 'cloudflareNamed' })

    // A keystroke typed while that save runs must not pin the previous provider.
    fireEvent.change(screen.getByLabelText('remoteAccess.frpServerAddr'), {
      target: { value: 'typed-during-switch.example.com' }
    })
    await act(async () => resolveSwitch({ success: true, data: namedView }))
    expect(screen.getByLabelText<HTMLSelectElement>('remoteAccess.provider').value).toBe(
      'cloudflareNamed'
    )

    // The next save keeps the host provider instead of switching back to frp.
    setMock.mockResolvedValueOnce({ success: true, data: namedView })
    fireEvent.click(screen.getByRole('button', { name: 'remoteAccess.save' }))
    await waitFor(() => expect(setMock).toHaveBeenCalledTimes(2))
    expect(setMock.mock.calls[1][0]).toMatchObject({ provider: 'cloudflareNamed' })
  })

  it('RV-012: acknowledges only the fields a save actually sent', async () => {
    const namedView = { ...VIEW, provider: 'cloudflareNamed' as const }
    useRemoteAccessModel.setState({ tunnel: namedView })
    // The mount refresh must agree with the cached snapshot, or it would win.
    getMock.mockResolvedValue({ success: true, data: namedView })
    // The host stores the hostname and token as sent, but reports a different
    // local port than the form submitted: the draft port is not acknowledged.
    const saved = {
      ...VIEW,
      provider: 'cloudflareNamed' as const,
      cloudflareNamedHostname: 'sent.example.com',
      cloudflareNamedLocalPort: 18787,
      cloudflareNamedTokenSet: true
    }
    setMock.mockResolvedValueOnce({ success: true, data: saved })
    render(<RemoteAccessSettings />)
    const hostname = await screen.findByLabelText<HTMLInputElement>('remoteAccess.namedHostname')
    const token = screen.getByLabelText<HTMLInputElement>('remoteAccess.namedToken')
    const port = screen.getByLabelText<HTMLInputElement>('remoteAccess.namedLocalPort')
    fireEvent.change(hostname, { target: { value: 'sent.example.com' } })
    fireEvent.change(token, { target: { value: 'secret-sent' } })
    fireEvent.change(port, { target: { value: '28787' } })
    fireEvent.click(screen.getByRole('button', { name: 'remoteAccess.save' }))
    await waitFor(() => expect(useRemoteAccessModel.getState().tunnel).toBe(saved))
    // Every sent value still matching its draft is acknowledged (token cleared).
    await waitFor(() => expect(token.value).toBe(''))
    expect(hostname.value).toBe('sent.example.com')
  })
})
