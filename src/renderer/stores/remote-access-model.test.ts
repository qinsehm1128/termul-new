import type { RemoteDeviceList } from '@shared/remote-devices'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearRemoteAccessCredential,
  setRemoteAccessCredential
} from '@/lib/remote-access-credential'
import type { RemoteDesktopSettings, RemoteDesktopState } from '@/lib/remote-desktop-api'
import {
  createRemoteAccessModel,
  pairingOrigin,
  remoteChannelAvailability
} from './remote-access-model'

const api = vi.hoisted(() => ({
  getSettings: vi.fn(),
  setSettings: vi.fn(),
  subscribeState: vi.fn(),
  list: vi.fn(),
  audit: vi.fn(),
  pairingCode: vi.fn(),
  disconnectAll: vi.fn(),
  status: vi.fn(),
  intent: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  setIntent: vi.fn(),
  syncProjects: vi.fn(),
  desktop: true
}))
vi.mock('@/lib/remote-desktop-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/remote-desktop-api')>()),
  remoteDesktopApi: api
}))
vi.mock('@/lib/remote-devices-api', () => ({ remoteDevicesApi: api }))
vi.mock('@/lib/api', () => ({ remoteServerApi: api, syncProjects: api.syncProjects }))
vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => api.desktop }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))

const listing = (revision: number): RemoteDeviceList => ({ revision, devices: [] })
const desktopSettings: RemoteDesktopSettings = {
  supported: true,
  viewEnabled: true,
  controlEnabled: false,
  permissions: { screenRecording: true, accessibility: false }
}
const hostStatus = {
  running: true,
  url: null,
  port: null,
  bindMode: null,
  bindHost: null,
  tunnelUrl: null,
  accessUrl: 'https://user:legacy@safe.example/path?token=legacy#legacy'
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((finish, fail) => {
    resolve = finish
    reject = fail
  })
  return { resolve, reject, promise }
}

beforeEach(() => {
  vi.resetAllMocks()
  api.desktop = true
  api.audit.mockResolvedValue([])
  api.syncProjects.mockResolvedValue({ success: true })
})
afterEach(() => {
  vi.useRealTimers()
  clearRemoteAccessCredential()
})

describe('remote access model', () => {
  it('deduplicates overlapping refresh reasons while a settings read is pending', async () => {
    const request = deferred<RemoteDesktopSettings>()
    api.getSettings.mockReturnValueOnce(request.promise)
    const model = createRemoteAccessModel()
    const a = model.getState().refresh('focus')
    const b = model.getState().refresh('permissions')
    expect(a).toBe(b)
    expect(model.getState().refreshing).toBe(true)
    request.resolve(desktopSettings)
    await a
    expect(api.getSettings).toHaveBeenCalledTimes(1)
    expect(model.getState().settings).toEqual(desktopSettings)
    expect(model.getState().refreshing).toBe(false)
  })

  it('discards superseded requests and lower host revisions, but accepts telemetry at the same revision', async () => {
    const slow = deferred<RemoteDeviceList>()
    api.list.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(listing(4))
    const model = createRemoteAccessModel()
    const pending = model.getState().refresh('devices')
    await Promise.resolve()
    await model.getState().invalidateDevices()
    slow.resolve(listing(8))
    await pending
    api.list.mockResolvedValueOnce(listing(3))
    await model.getState().refresh('devices')
    expect(model.getState().devices?.revision).toBe(4)
    const fresh = listing(4)
    api.list.mockResolvedValueOnce(fresh)
    await model.getState().refresh('devices')
    expect(model.getState().devices).toBe(fresh)
  })

  it('does not allow a late settings GET to replace a successful PUT', async () => {
    const slow = deferred<RemoteDesktopSettings>()
    api.getSettings.mockReturnValueOnce(slow.promise)
    const saved = { ...desktopSettings, allowAudio: true }
    api.setSettings.mockResolvedValueOnce(saved)
    const model = createRemoteAccessModel()
    const initial = { ...desktopSettings, allowAudio: false }
    model.setState({ settings: initial })
    const pending = model.getState().refresh('settings')
    await Promise.resolve()
    await model.getState().updateSettings({ allowAudio: true })
    slow.resolve(initial)
    await pending
    expect(api.setSettings).toHaveBeenCalledWith({ allowAudio: true })
    expect(model.getState().settings).toBe(saved)
  })

  it('never sends missing opt-in fields to older hosts and sends both legacy booleans', async () => {
    const model = createRemoteAccessModel()
    model.setState({ settings: desktopSettings })
    api.setSettings.mockResolvedValue({ ...desktopSettings, viewEnabled: false })
    await model.getState().updateSettings({ allowAudio: true })
    expect(api.setSettings).not.toHaveBeenCalled()
    await model.getState().updateSettings({ viewEnabled: false })
    expect(api.setSettings).toHaveBeenCalledWith({ viewEnabled: false, controlEnabled: false })
  })

  it('discards a pre-change service poll and preserves the host error code mapping', async () => {
    const slow = deferred<{ success: boolean; data: typeof hostStatus }>()
    const stopped = { ...hostStatus, running: false }
    api.status.mockReturnValueOnce(slow.promise).mockResolvedValue({ success: true, data: stopped })
    api.intent.mockResolvedValue({ success: true, data: { wanted: false, publishMode: 'tailnet' } })
    api.start.mockResolvedValue({ success: false, code: 'TAILNET_NOT_RUNNING' })
    const model = createRemoteAccessModel()
    model.setState({ status: stopped, publishMode: 'tailnet' })
    const pending = model.getState().refresh('service')
    await Promise.resolve()
    await model.getState().setServiceEnabled(true)
    slow.resolve({ success: true, data: hostStatus })
    await pending
    expect(api.start).toBeCalledWith({ bindMode: 'tailnet' })
    expect(model.getState().status?.running).toBe(false)
    expect(model.getState().serviceError).toBe('Tailscale 未连接')
  })

  it('persists publish mode and rebinds an active service before seeding projects', async () => {
    const stopped = { ...hostStatus, running: false }
    const started = { ...hostStatus, bindMode: 'tailnet', publishMode: 'tailnet' }
    api.setIntent.mockResolvedValueOnce({
      success: true,
      data: { wanted: true, publishMode: 'tailnet' }
    })
    api.stop.mockResolvedValueOnce({ success: true, data: stopped })
    api.start.mockResolvedValueOnce({ success: true, data: started })
    api.status.mockResolvedValueOnce({ success: true, data: started })
    api.intent.mockResolvedValueOnce({
      success: true,
      data: { wanted: true, publishMode: 'tailnet' }
    })
    const model = createRemoteAccessModel()
    model.setState({ status: { ...hostStatus, bindMode: 'localhost' } })
    await model.getState().setPublishMode('tailnet')
    expect(api.setIntent).toHaveBeenCalledWith({ publishMode: 'tailnet' })
    expect(api.stop).toHaveBeenCalledOnce()
    expect(api.start).toHaveBeenCalledWith({ bindMode: 'tailnet' })
    expect(api.syncProjects).toHaveBeenCalledOnce()
    expect(model.getState().status).toEqual(started)
  })

  it('keeps new stop consent when a deferred PUT returns its older armed snapshot', async () => {
    const previous = { ...desktopSettings, controlEnabled: true }
    const put = deferred<RemoteDesktopSettings>()
    const reconciliation = deferred<RemoteDesktopSettings>()
    api.setSettings.mockReturnValueOnce(put.promise)
    api.getSettings.mockReturnValueOnce(reconciliation.promise)
    api.subscribeState.mockResolvedValueOnce(vi.fn())
    const model = createRemoteAccessModel()
    model.setState({ settings: { ...previous, allowAudio: false } })
    const release = model.getState().retainDesktopListener()
    const emit = api.subscribeState.mock.calls[0][0] as (state: RemoteDesktopState) => void
    const displayedConsent: (boolean | undefined)[] = []
    const unsubscribe = model.subscribe(({ settings }) =>
      displayedConsent.push(settings?.controlEnabled)
    )
    const saving = model.getState().updateSettings({ allowAudio: true })

    emit({ revision: 5, viewers: 0, controllers: 0, display: null, controlEnabled: false })
    displayedConsent.length = 0
    expect(model.getState().settings?.controlEnabled).toBe(false)
    expect(api.getSettings).not.toHaveBeenCalled()
    put.resolve({ ...previous, allowAudio: true })
    await vi.waitFor(() => expect(api.getSettings).toHaveBeenCalledOnce())
    expect(model.getState().settings?.controlEnabled).toBe(false)

    reconciliation.resolve({ ...desktopSettings, allowAudio: true })
    await saving
    expect(displayedConsent.length).toBeGreaterThan(0)
    expect(displayedConsent.every((consent) => consent === false)).toBe(true)
    expect(model.getState().settings?.allowAudio).toBe(true)
    unsubscribe()
    release()
  })

  it('never briefly arms consent when a stop matches the pre-write value', async () => {
    const put = deferred<RemoteDesktopSettings>()
    api.setSettings.mockReturnValueOnce(put.promise)
    api.getSettings.mockResolvedValueOnce(desktopSettings)
    api.subscribeState.mockResolvedValueOnce(vi.fn())
    const model = createRemoteAccessModel()
    model.setState({ settings: desktopSettings })
    const release = model.getState().retainDesktopListener()
    const emit = api.subscribeState.mock.calls[0][0] as (state: RemoteDesktopState) => void
    const changes = vi.fn()
    const unsubscribe = model.subscribe(({ settings }) => changes(settings?.controlEnabled))
    const enabling = model.getState().updateSettings({ controlEnabled: true })
    emit({ viewers: 0, controllers: 0, display: null, controlEnabled: false })
    put.resolve({ ...desktopSettings, controlEnabled: true })
    await enabling
    expect(api.getSettings).toHaveBeenCalledOnce()
    expect(changes).not.toHaveBeenCalledWith(true)
    unsubscribe()
    release()
  })

  it('RV-013: keeps the acknowledged opt-out when an event races the PUT and reconciliation fails', async () => {
    const put = deferred<RemoteDesktopSettings>()
    const reconciliation = deferred<RemoteDesktopSettings>()
    api.setSettings.mockReturnValueOnce(put.promise)
    api.getSettings.mockReturnValueOnce(reconciliation.promise)
    api.subscribeState.mockResolvedValueOnce(vi.fn())
    const model = createRemoteAccessModel()
    // Opt-in currently enabled on the host; the operator clears it.
    model.setState({
      settings: { ...desktopSettings, allowAudio: true, disconnectLockAllowed: true }
    })
    const release = model.getState().retainDesktopListener()
    const emit = api.subscribeState.mock.calls[0][0] as (state: RemoteDesktopState) => void
    const displayed: (boolean | undefined)[] = []
    const unsubscribe = model.subscribe(({ settings }) => displayed.push(settings?.allowAudio))
    const clearing = model.getState().updateSettings({ allowAudio: false })

    // An unrelated activity event arrives while the PUT is in flight.
    emit({ revision: 4, viewers: 1, controllers: 0, display: null, controlEnabled: false })
    displayed.length = 0
    put.resolve({
      ...desktopSettings,
      allowAudio: false,
      disconnectLockAllowed: true
    })
    // The PUT succeeded: the acknowledged opt-out is published immediately...
    await vi.waitFor(() => expect(api.getSettings).toHaveBeenCalledOnce())
    expect(model.getState().settings?.allowAudio).toBe(false)
    // ...and is never shown enabled again, even before reconciliation answers.
    expect(displayed.every((allowAudio) => allowAudio === false)).toBe(true)

    // Reconciliation then fails: the cached snapshot stays, but the error is
    // surfaced instead of silently pretending the refresh succeeded.
    reconciliation.reject(new Error('network down'))
    await clearing
    expect(model.getState().settings?.allowAudio).toBe(false)
    expect(model.getState().settings?.disconnectLockAllowed).toBe(true)
    expect(model.getState().settingsError).toBe(true)
    expect(model.getState().savingSettings).toBe(false)
    unsubscribe()
    release()
  })

  it('RV-013: keeps newer stop consent while acknowledging the other sent keys after a raced event', async () => {
    const put = deferred<RemoteDesktopSettings>()
    // The reconciliation GET is authoritative and reflects the acknowledged PUT.
    api.setSettings.mockReturnValueOnce(put.promise)
    api.getSettings.mockResolvedValueOnce({
      ...desktopSettings,
      allowAudio: true,
      allowWakeOnLan: true
    })
    api.subscribeState.mockResolvedValueOnce(vi.fn())
    const model = createRemoteAccessModel()
    model.setState({
      settings: {
        ...desktopSettings,
        controlEnabled: true,
        allowAudio: false,
        allowWakeOnLan: false
      }
    })
    const release = model.getState().retainDesktopListener()
    const emit = api.subscribeState.mock.calls[0][0] as (state: RemoteDesktopState) => void
    // The operator enables two opt-ins; a stop lands while the PUT is in flight.
    const saving = model.getState().updateSettings({ allowAudio: true, allowWakeOnLan: true })
    emit({ revision: 6, viewers: 0, controllers: 0, display: null, controlEnabled: false })
    put.resolve({
      ...desktopSettings,
      controlEnabled: true,
      allowAudio: true,
      allowWakeOnLan: true
    })
    await saving
    expect(model.getState().settings?.controlEnabled).toBe(false)
    expect(model.getState().settings?.allowAudio).toBe(true)
    expect(model.getState().settings?.allowWakeOnLan).toBe(true)
    release()
  })

  it('shares one listener and rejects out-of-order versioned events while accepting legacy events', async () => {
    const unlisten = vi.fn()
    api.subscribeState.mockResolvedValueOnce(unlisten)
    const model = createRemoteAccessModel()
    const first = model.getState().retainDesktopListener()
    const last = model.getState().retainDesktopListener()
    await Promise.resolve()
    expect(api.subscribeState).toHaveBeenCalledTimes(1)
    const emit = api.subscribeState.mock.calls[0][0] as (value: RemoteDesktopState) => void
    emit({ viewers: 2, controllers: 0, display: null, controlEnabled: false })
    expect(model.getState().desktopState?.viewers).toBe(2)
    const stop = { revision: 3, viewers: 0, controllers: 0, display: null, controlEnabled: false }
    emit(stop)
    emit({ ...stop, revision: 2, viewers: 1, controllers: 1, controlEnabled: true })
    emit({ ...stop, viewers: 1, controllers: 1, controlEnabled: true })
    expect(model.getState().desktopState).toBe(stop)
    first()
    first()
    await Promise.resolve()
    expect(unlisten).not.toHaveBeenCalled()
    last()
    last()
    await Promise.resolve()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it('backs off after rejected listener registration and recovers without a new retainer', async () => {
    vi.useFakeTimers()
    const dispose = vi.fn()
    api.subscribeState
      .mockRejectedValueOnce(new Error('first rejection'))
      .mockRejectedValueOnce(new Error('second rejection'))
      .mockResolvedValueOnce(dispose)
    const model = createRemoteAccessModel()
    const release = model.getState().retainDesktopListener()
    await vi.advanceTimersByTimeAsync(999)
    expect(api.subscribeState).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(api.subscribeState).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1999)
    expect(api.subscribeState).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(api.subscribeState).toHaveBeenCalledTimes(3)
    const activity = {
      revision: 7,
      viewers: 1,
      controllers: 1,
      display: null,
      controlEnabled: true
    }
    api.subscribeState.mock.calls[2][0](activity)
    expect(model.getState().desktopState).toBe(activity)
    release()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(dispose).toHaveBeenCalledOnce()
    expect(model.getState().desktopState).toBeNull()
    expect(api.subscribeState).toHaveBeenCalledTimes(3)
  })

  it('cancels a scheduled listener retry on final release and disposes late registration', async () => {
    vi.useFakeTimers()
    const registration = deferred<() => void>()
    api.subscribeState.mockRejectedValueOnce(new Error('unavailable'))
    api.subscribeState.mockReturnValueOnce(registration.promise)
    const model = createRemoteAccessModel()
    const release = model.getState().retainDesktopListener()
    await vi.advanceTimersByTimeAsync(0)
    release()
    release()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(api.subscribeState).toHaveBeenCalledOnce()

    model.getState().retainDesktopListener()()
    const dispose = vi.fn()
    registration.resolve(dispose)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(dispose).toHaveBeenCalledOnce()
    expect(api.subscribeState).toHaveBeenCalledTimes(2)
  })

  it('strips legacy credentials, clears a pending QR before revoke-all and prevents reissuance until done', async () => {
    expect(pairingOrigin(hostStatus, 'tunnel')).toBe('https://safe.example')
    const issued = deferred<{ code: string; expiresAt: number }>()
    api.pairingCode.mockReturnValueOnce(issued.promise)
    api.disconnectAll.mockResolvedValueOnce(undefined)
    api.list.mockResolvedValueOnce(listing(1))
    const model = createRemoteAccessModel()
    model.setState({ status: hostStatus })
    const pairing = model.getState().issuePairing()
    const revoke = model.getState().revokeAll()
    expect(api.disconnectAll).not.toHaveBeenCalled()
    issued.resolve({ code: 'secret-sentinel', expiresAt: Date.now() / 1000 + 60 })
    await Promise.all([revoke, pairing])
    expect(api.disconnectAll).toHaveBeenCalledTimes(1)
    expect(model.getState().pairing).toBeNull()
    expect(model.getState().devices?.revision).toBe(1)
  })

  it('discards a pairing code issued for a previous origin', async () => {
    const issued = deferred<{ code: string; expiresAt: number }>()
    api.pairingCode.mockReturnValueOnce(issued.promise)
    const model = createRemoteAccessModel()
    model.getState().setStatus(hostStatus)
    const request = model.getState().issuePairing()
    model.getState().setStatus({ ...hostStatus, tunnelUrl: 'https://new.test' })
    issued.resolve({ code: 'stale', expiresAt: Date.now() / 1000 + 60 })
    await request
    expect(model.getState().pairing).toBeNull()
  })

  it('expires generated pairing codes without persisting them', async () => {
    vi.useFakeTimers()
    api.pairingCode.mockResolvedValue({ code: 'ephemeral', expiresAt: Date.now() / 1000 + 5 })
    const model = createRemoteAccessModel()
    model.setState({ status: hostStatus })
    await model.getState().issuePairing()
    expect(model.getState().pairing?.code).toBe('ephemeral')
    await vi.advanceTimersByTimeAsync(5000)
    expect(model.getState().pairing).toBeNull()
  })

  it('allows authorized browser settings without requesting unrelated native management', async () => {
    api.desktop = false
    api.getSettings.mockResolvedValueOnce(desktopSettings)
    api.setSettings.mockResolvedValueOnce({ ...desktopSettings, viewEnabled: false })
    const model = createRemoteAccessModel()
    await model.getState().refresh('manual')
    await model.getState().updateSettings({ viewEnabled: false })
    model.getState().retainDesktopListener()()
    await model.getState().revokeAll()
    expect(api.getSettings).toHaveBeenCalledOnce()
    expect(api.setSettings).toHaveBeenCalledExactlyOnceWith({
      viewEnabled: false,
      controlEnabled: false
    })
    expect(model.getState().settings?.viewEnabled).toBe(false)
    expect(api.list).not.toHaveBeenCalled()
    expect(api.subscribeState).not.toHaveBeenCalled()
    expect(api.disconnectAll).not.toHaveBeenCalled()
  })

  it('clears cached Web settings when the operator bearer is revoked', async () => {
    api.desktop = false
    api.getSettings.mockResolvedValueOnce(desktopSettings)
    api.getSettings.mockRejectedValueOnce(new Error('DEVICE_REVOKED'))
    const model = createRemoteAccessModel()
    await model.getState().refresh('settings')
    expect(model.getState().settings).toBe(desktopSettings)
    await model.getState().refresh('focus')
    expect(model.getState().settingsError).toBe(true)
    expect(model.getState().settings).toBeNull()
  })

  it('RV-014: clears cached Web settings on a status-only denial after an admitted read', async () => {
    api.desktop = false
    api.getSettings.mockResolvedValueOnce(desktopSettings)
    // The facade maps a bodyless 401/403 to UNAUTHORIZED/FORBIDDEN; the model
    // only sees the stable code and must drop the previously admitted snapshot.
    api.getSettings.mockRejectedValueOnce(new Error('UNAUTHORIZED'))
    const model = createRemoteAccessModel()
    await model.getState().refresh('settings')
    expect(model.getState().settings).toBe(desktopSettings)
    expect(model.getState().settingsError).toBe(false)
    await model.getState().refresh('focus')
    expect(model.getState().settingsError).toBe(true)
    expect(model.getState().settings).toBeNull()

    // Same for a status-only FORBIDDEN on a PUT after a re-admitted read.
    api.getSettings.mockResolvedValueOnce(desktopSettings)
    api.setSettings.mockRejectedValueOnce(new Error('FORBIDDEN'))
    await model.getState().refresh('settings')
    expect(model.getState().settings).toBe(desktopSettings)
    await expect(model.getState().updateSettings({ viewEnabled: false })).rejects.toThrow(
      'FORBIDDEN'
    )
    expect(model.getState().settings).toBeNull()
    expect(model.getState().settingsError).toBe(true)
  })

  it('does not reuse a pending Web settings read across a credential change', async () => {
    api.desktop = false
    const previous = deferred<RemoteDesktopSettings>()
    api.getSettings.mockReturnValueOnce(previous.promise)
    api.getSettings.mockRejectedValueOnce(new Error('FORBIDDEN'))
    const model = createRemoteAccessModel()
    const stale = model.getState().refresh('settings')
    await Promise.resolve()
    setRemoteAccessCredential('new-session')
    await model.getState().refresh('settings')
    previous.resolve(desktopSettings)
    await stale
    expect(api.getSettings).toHaveBeenCalledTimes(2)
    expect(model.getState().settingsError).toBe(true)
    expect(model.getState().settings).toBeNull()
  })

  it('resolves hybrid pairingOrigin with tunnel -> tailnet -> lan fallback and strips credentials', () => {
    expect(pairingOrigin(null, 'hybrid')).toBeNull()
    expect(pairingOrigin({ ...hostStatus, running: false }, 'hybrid')).toBeNull()

    expect(
      pairingOrigin(
        {
          ...hostStatus,
          tunnelUrl: 'https://relay.example.com:8443/path?x=1#access_token=secret',
          tailnetUrl: 'http://100.64.0.9:59048',
          lanUrl: 'http://192.168.1.10:59048'
        },
        'hybrid'
      )
    ).toBe('https://relay.example.com:8443')

    expect(
      pairingOrigin(
        {
          ...hostStatus,
          tunnelUrl: null,
          tunnelAccessUrl: 'https://user:pass@relay-fallback.example/a#access_token=secret',
          tailnetUrl: 'http://100.64.0.9:59048',
          lanUrl: 'http://192.168.1.10:59048'
        },
        'hybrid'
      )
    ).toBe('https://relay-fallback.example')

    expect(
      pairingOrigin(
        {
          ...hostStatus,
          tunnelUrl: null,
          tunnelAccessUrl: null,
          tailnetUrl: 'http://100.64.0.9:59048',
          lanUrl: 'http://192.168.1.10:59048'
        },
        'hybrid'
      )
    ).toBe('http://100.64.0.9:59048')

    expect(
      pairingOrigin(
        {
          ...hostStatus,
          tunnelUrl: null,
          tunnelAccessUrl: null,
          tailnetUrl: null,
          tailnetDnsUrl: 'http://mac.tailnet.ts.net:59048',
          lanUrl: 'http://192.168.1.10:59048'
        },
        'hybrid'
      )
    ).toBe('http://mac.tailnet.ts.net:59048')

    expect(
      pairingOrigin(
        {
          ...hostStatus,
          tunnelUrl: null,
          tunnelAccessUrl: null,
          tailnetUrl: null,
          tailnetAccessUrl: null,
          tailnetDnsUrl: null,
          lanUrl: 'http://192.168.1.10:59048'
        },
        'hybrid'
      )
    ).toBe('http://192.168.1.10:59048')

    expect(
      pairingOrigin(
        {
          ...hostStatus,
          tunnelUrl: null,
          tunnelAccessUrl: null,
          tailnetUrl: null,
          tailnetAccessUrl: null,
          tailnetDnsUrl: null,
          lanUrl: null,
          lanAccessUrl: null
        },
        'hybrid'
      )
    ).toBe('https://safe.example')

    expect(
      pairingOrigin(
        {
          ...hostStatus,
          tunnelUrl: 'javascript:alert(1)'
        },
        'hybrid'
      )
    ).toBeNull()
  })

  it('computes live channel availability independently for lan, tailnet, and relay', () => {
    expect(remoteChannelAvailability(null)).toEqual({
      lan: false,
      tailnet: false,
      relay: false
    })
    expect(
      remoteChannelAvailability({
        ...hostStatus,
        running: false,
        lanUrl: 'http://192.168.1.10:59048',
        tailnetUrl: 'http://100.64.0.9:59048',
        tunnelUrl: 'https://relay.example.com'
      })
    ).toEqual({
      lan: false,
      tailnet: false,
      relay: false
    })
    expect(
      remoteChannelAvailability({
        ...hostStatus,
        lanUrl: 'http://192.168.1.10:59048',
        tailnetUrl: 'http://100.64.0.9:59048',
        tunnelUrl: 'https://relay.example.com'
      })
    ).toEqual({
      lan: true,
      tailnet: true,
      relay: true
    })
    expect(
      remoteChannelAvailability({
        ...hostStatus,
        lanUrl: 'http://192.168.1.10:59048',
        tailnetDnsUrl: 'http://mac.tailnet.ts.net:59048',
        tunnelUrl: null,
        tunnelAccessUrl: null
      })
    ).toEqual({
      lan: true,
      tailnet: true,
      relay: false
    })
    expect(
      remoteChannelAvailability({
        ...hostStatus,
        lanUrl: null,
        lanAccessUrl: null,
        tailnetUrl: null,
        tunnelUrl: null,
        tunnelAccessUrl: null
      })
    ).toEqual({
      lan: false,
      tailnet: false,
      relay: false
    })
  })

  it('switches to hybrid mode cleanly without narrowing bindMode back to lan', async () => {
    const stopped = { ...hostStatus, running: false }
    const hybridStarted = {
      ...hostStatus,
      bindMode: 'all' as const,
      bindHost: '0.0.0.0',
      publishMode: 'hybrid' as const,
      lanUrl: 'http://192.168.1.10:59048',
      tailnetUrl: 'http://100.64.0.9:59048',
      tunnelUrl: 'https://relay.example.com'
    }
    api.setIntent.mockResolvedValueOnce({
      success: true,
      data: { wanted: true, publishMode: 'hybrid' }
    })
    api.stop.mockResolvedValueOnce({ success: true, data: stopped })
    api.start.mockResolvedValueOnce({ success: true, data: hybridStarted })
    api.status.mockResolvedValueOnce({ success: true, data: hybridStarted })
    api.intent.mockResolvedValueOnce({
      success: true,
      data: { wanted: true, publishMode: 'hybrid' }
    })

    const model = createRemoteAccessModel()
    model.setState({ status: { ...hostStatus, bindMode: 'localhost' }, publishMode: 'tunnel' })
    await model.getState().setPublishMode('hybrid')

    expect(api.setIntent).toHaveBeenCalledWith({ publishMode: 'hybrid' })
    expect(api.stop).toHaveBeenCalledOnce()
    expect(api.start).toHaveBeenCalledWith()
    expect(api.syncProjects).toHaveBeenCalledOnce()
    expect(model.getState().publishMode).toBe('hybrid')
    expect(model.getState().status).toEqual(hybridStarted)
  })

  it('starts hybrid mode from setServiceEnabled by persisting hybrid intent before starting', async () => {
    const stopped = { ...hostStatus, running: false }
    const hybridStarted = {
      ...hostStatus,
      bindMode: 'all' as const,
      bindHost: '0.0.0.0',
      publishMode: 'hybrid' as const,
      lanUrl: 'http://192.168.1.10:59048',
      tailnetUrl: null,
      tunnelUrl: null
    }
    api.setIntent.mockResolvedValueOnce({
      success: true,
      data: { wanted: false, publishMode: 'hybrid' }
    })
    api.start.mockResolvedValueOnce({ success: true, data: hybridStarted })
    api.status.mockResolvedValueOnce({ success: true, data: hybridStarted })
    api.intent.mockResolvedValueOnce({
      success: true,
      data: { wanted: true, publishMode: 'hybrid' }
    })

    const model = createRemoteAccessModel()
    model.setState({ status: stopped, publishMode: 'hybrid' })
    await model.getState().setServiceEnabled(true)

    expect(api.setIntent).toHaveBeenCalledWith({ publishMode: 'hybrid' })
    expect(api.start).toHaveBeenCalledWith()
    expect(model.getState().status).toEqual(hybridStarted)
  })

  it('does not restart when switching between lan and hybrid because both bind all interfaces', async () => {
    const hybridStatus = {
      ...hostStatus,
      bindMode: 'all' as const,
      publishMode: 'hybrid' as const,
      lanUrl: 'http://192.168.1.10:59048'
    }
    api.setIntent.mockResolvedValueOnce({
      success: true,
      data: { wanted: true, publishMode: 'hybrid' }
    })
    api.status.mockResolvedValueOnce({ success: true, data: hybridStatus })
    api.intent.mockResolvedValueOnce({
      success: true,
      data: { wanted: true, publishMode: 'hybrid' }
    })

    const model = createRemoteAccessModel()
    model.setState({
      status: { ...hostStatus, bindMode: 'all', publishMode: 'lan' },
      publishMode: 'lan'
    })
    await model.getState().setPublishMode('hybrid')

    expect(api.setIntent).toHaveBeenCalledWith({ publishMode: 'hybrid' })
    expect(api.stop).not.toHaveBeenCalled()
    expect(api.start).not.toHaveBeenCalled()
    expect(model.getState().publishMode).toBe('hybrid')
  })
})
