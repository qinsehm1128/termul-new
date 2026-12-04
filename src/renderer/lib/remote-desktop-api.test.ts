import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  normalizeRemoteDesktopSettings,
  REMOTE_DESKTOP_OPT_INS,
  REMOTE_DESKTOP_STATE_EVENT,
  type RemoteDesktopState,
  remoteDesktopApi,
  webRemoteDesktopApi
} from './remote-desktop-api'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  log: vi.fn(),
  headers: vi.fn(() => new Headers()),
  desktop: true
}))
/**
 * Counting stand-in for the Tauri bridge: every `transformCallback` registers a
 * callback id, every rejection path under test must unregister exactly it.
 */
const bridge = vi.hoisted(() => {
  const registered = new Map<number, () => void>()
  let next = 1
  return {
    registered,
    transformCallback: vi.fn(() => {
      const id = next++
      registered.set(id, () => {})
      return id
    }),
    unregisterCallback: vi.fn((id: number) => {
      registered.delete(id)
    })
  }
})
vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  transformCallback: bridge.transformCallback
}))
vi.mock('./tauri-event', () => ({ listen: mocks.listen }))
vi.mock('./tauri-runtime', () => ({ isTauriContext: () => mocks.desktop }))
vi.mock('./log-api', () => ({ logFrontendError: mocks.log }))
vi.mock('./remote-access-credential', () => ({ remoteAccessHeaders: mocks.headers }))

const settings = {
  supported: true,
  viewEnabled: true,
  controlEnabled: false,
  permissions: { screenRecording: true, accessibility: false }
}
const optIns = {
  allowRemoteUnlock: true,
  allowWakeOnLan: true,
  disconnectLockAllowed: true,
  allowAudio: true,
  allowVirtualDisplay: true
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.desktop = true
  mocks.log.mockResolvedValue(undefined)
  mocks.headers.mockImplementation(() => new Headers())
  bridge.registered.clear()
  bridge.transformCallback.mockImplementation(() => {
    const id = bridge.registered.size + 1
    bridge.registered.set(id, () => {})
    return id
  })
  bridge.unregisterCallback.mockImplementation((id: number) => {
    bridge.registered.delete(id)
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('normalizeRemoteDesktopSettings', () => {
  it('keeps absent opt-ins undefined so an old host is never mistaken for a declined one', () => {
    const next = normalizeRemoteDesktopSettings(settings)
    expect(next).toEqual({ ...settings })
    for (const key of REMOTE_DESKTOP_OPT_INS) {
      expect(next[key]).toBeUndefined()
      expect(Object.hasOwn(next, key)).toBe(true)
    }
  })

  it('passes through booleans the host actually sent', () => {
    expect(normalizeRemoteDesktopSettings({ ...settings, ...optIns })).toEqual({
      ...settings,
      ...optIns
    })
  })

  it('drops malformed opt-ins instead of coercing them into consent and fails consent closed', () => {
    const next = normalizeRemoteDesktopSettings({
      supported: 'yes',
      viewEnabled: 1,
      controlEnabled: true,
      allowRemoteUnlock: 'true',
      allowAudio: 1,
      allowWakeOnLan: false,
      permissions: { screenRecording: 'true', accessibility: true }
    })
    expect(next.supported).toBe(false)
    expect(next.viewEnabled).toBe(false)
    expect(next.controlEnabled).toBe(true)
    expect(next.allowRemoteUnlock).toBeUndefined()
    expect(next.allowAudio).toBeUndefined()
    expect(next.allowWakeOnLan).toBe(false)
    expect(next.permissions).toEqual({ screenRecording: false, accessibility: true })
  })

  it('rejects a missing payload', () => {
    expect(() => normalizeRemoteDesktopSettings(null)).toThrow('Missing settings')
    expect(() => normalizeRemoteDesktopSettings('x')).toThrow('Missing settings')
  })
})

describe('remote desktop host facade', () => {
  it('invokes exact native commands and forwards an explicit patch without inventing keys', async () => {
    mocks.invoke.mockResolvedValue({ ...settings, ...optIns })
    expect(await remoteDesktopApi.getSettings()).toEqual({ ...settings, ...optIns })
    await remoteDesktopApi.setSettings({ allowAudio: true })
    expect(mocks.invoke.mock.calls).toEqual([
      ['get_remote_desktop_settings'],
      ['set_remote_desktop_settings', { allowAudio: true }]
    ])
    await remoteDesktopApi.emergencyStop()
    expect(mocks.invoke.mock.calls[2]).toEqual(['remote_desktop_emergency_stop'])
  })

  it('sends both legacy consent switches only when the caller asks for them', async () => {
    mocks.invoke.mockResolvedValue(settings)
    await remoteDesktopApi.setSettings({ viewEnabled: false, controlEnabled: true })
    expect(mocks.invoke).toHaveBeenLastCalledWith('set_remote_desktop_settings', {
      viewEnabled: false,
      controlEnabled: true
    })
  })

  it('routes admitted browser reads and writes through the production facade with the operator bearer', async () => {
    mocks.desktop = false
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...settings, ...optIns })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...settings, ...optIns })))
    vi.stubGlobal('fetch', fetcher)
    mocks.headers.mockImplementation(
      (init?: HeadersInit) => new Headers({ authorization: 'Bearer local-operator', ...init })
    )
    expect(await remoteDesktopApi.getSettings()).toEqual({ ...settings, ...optIns })
    await expect(remoteDesktopApi.setSettings({ disconnectLockAllowed: true })).resolves.toEqual({
      ...settings,
      ...optIns
    })
    expect(fetcher.mock.calls.map(([url, init]) => [new URL(url).pathname, init.method])).toEqual([
      ['/api/remote-desktop/settings', 'GET'],
      ['/api/remote-desktop/settings', 'PUT']
    ])
    // Both requests carry the credential; the PUT also carries JSON.
    for (const [, init] of fetcher.mock.calls) {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer local-operator')
      expect(init.cache).toBe('no-store')
    }
    expect(new Headers(fetcher.mock.calls[1][1].headers).get('content-type')).toBe(
      'application/json'
    )
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ disconnectLockAllowed: true })
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it('rejects denied browser reads and writes through the same production facade', async () => {
    mocks.desktop = false
    const denial = (code: string, status: number) =>
      new Response(JSON.stringify({ code, error: 'private-response-sentinel' }), { status })
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(denial('UNAUTHORIZED', 401))
      .mockResolvedValueOnce(denial('FORBIDDEN', 403))
    vi.stubGlobal('fetch', fetcher)
    await expect(remoteDesktopApi.getSettings()).rejects.toThrow(/^UNAUTHORIZED$/)
    await expect(remoteDesktopApi.setSettings({ controlEnabled: true })).rejects.toThrow(
      /^FORBIDDEN$/
    )
    expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'PUT'])
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('private-response-sentinel')
  })

  it('keeps the host stop and state subscription built into the native banner off in browsers', async () => {
    mocks.desktop = false
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await expect(remoteDesktopApi.emergencyStop()).rejects.toThrow('桌面客户端')
    const cleanup = await remoteDesktopApi.subscribeState(vi.fn())
    cleanup()
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(mocks.listen).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(mocks.headers).not.toHaveBeenCalled()
  })

  it('retains explicit Web stop transport parity, including an empty success response', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true })))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetcher)
    await webRemoteDesktopApi.emergencyStop()
    await webRemoteDesktopApi.emergencyStop()
    expect(fetcher.mock.calls.map(([url, init]) => [new URL(url).pathname, init.method])).toEqual([
      ['/api/remote-desktop/stop', 'POST'],
      ['/api/remote-desktop/stop', 'POST']
    ])
  })

  it('forwards native state payloads through the owned registration and unlistens on release', async () => {
    mocks.invoke.mockResolvedValueOnce(41).mockResolvedValueOnce(undefined)
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: vi.fn() }
    const callback = vi.fn()
    const unlisten = await remoteDesktopApi.subscribeState(callback)
    expect(mocks.listen).not.toHaveBeenCalled()
    expect(mocks.invoke.mock.calls[0][0]).toBe('plugin:event|listen')
    const payload: RemoteDesktopState = {
      revision: 7,
      viewers: 1,
      controllers: 0,
      display: '2',
      controlEnabled: false
    }
    const handler = bridge.transformCallback.mock.calls[0][0] as (event: {
      payload: RemoteDesktopState
    }) => void
    handler({ payload })
    expect(callback).toHaveBeenCalledExactlyOnceWith(payload)
    await unlisten()
    expect(mocks.invoke).toHaveBeenLastCalledWith('plugin:event|unlisten', {
      event: REMOTE_DESKTOP_STATE_EVENT,
      eventId: 41
    })
  })

  it('sanitizes native failures and logs no backend secrets', async () => {
    mocks.invoke.mockRejectedValue(new Error('private-token secret host path'))
    await expect(remoteDesktopApi.emergencyStop()).rejects.toThrow('远程桌面操作失败')
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('private-token')
    expect(mocks.log).toHaveBeenCalledWith({
      source: 'remote-desktop-api',
      message: 'remote_desktop_emergency_stop: failed'
    })
  })

  it('surfaces the stable host code SCREEN_UNSUPPORTED so the UI can explain it without leaking bodies', async () => {
    mocks.invoke.mockRejectedValue(new Error('SCREEN_UNSUPPORTED'))
    await expect(remoteDesktopApi.setSettings({ allowVirtualDisplay: true })).rejects.toThrow(
      'SCREEN_UNSUPPORTED'
    )
    expect(mocks.log).toHaveBeenCalledWith({
      source: 'remote-desktop-api',
      message: 'set_remote_desktop_settings: failed SCREEN_UNSUPPORTED'
    })
  })

  it('allows only known host codes and never surfaces raw Web response bodies', async () => {
    mocks.desktop = false
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'SCREEN_UNSUPPORTED' }), { status: 501 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'PRIVATE_SENTINEL' }), { status: 500 })
      )
      .mockResolvedValueOnce(new Response('sensitive error', { status: 500 }))
    vi.stubGlobal('fetch', fetcher)
    await expect(remoteDesktopApi.setSettings({ allowAudio: true })).rejects.toThrow(
      /^SCREEN_UNSUPPORTED$/
    )
    await expect(remoteDesktopApi.getSettings()).rejects.toThrow('远程桌面操作失败')
    await expect(remoteDesktopApi.getSettings()).rejects.toThrow('远程桌面操作失败')
    mocks.desktop = true
    mocks.invoke.mockRejectedValueOnce('PRIVATE_SENTINEL')
    await expect(remoteDesktopApi.getSettings()).rejects.toThrow('远程桌面操作失败')
    expect(JSON.stringify(mocks.log.mock.calls)).not.toMatch(/sensitive error|PRIVATE_SENTINEL/)
  })

  it('RV-014: maps status-only 401/403 denials to UNAUTHORIZED/FORBIDDEN so the model clears cached settings', async () => {
    mocks.desktop = false
    const fetcher = vi
      .fn()
      // Bodyless denial, e.g. from an intermediary or an alternate handler.
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      // Non-JSON body on a 403.
      .mockResolvedValueOnce(new Response('private-sentinel', { status: 403 }))
      // A recognized JSON code still wins over the bare status.
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'DEVICE_REVOKED' }), { status: 403 })
      )
    vi.stubGlobal('fetch', fetcher)
    await expect(remoteDesktopApi.getSettings()).rejects.toThrow(/^UNAUTHORIZED$/)
    await expect(remoteDesktopApi.getSettings()).rejects.toThrow(/^FORBIDDEN$/)
    await expect(remoteDesktopApi.getSettings()).rejects.toThrow(/^DEVICE_REVOKED$/)
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('private-sentinel')
  })

  describe('RV-011: owned native listener registration', () => {
    beforeEach(() => {
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: vi.fn()
      }
      window.__TAURI_INTERNALS__ = { unregisterCallback: bridge.unregisterCallback }
    })

    it('releases exactly the callback a rejected registration created, across repeated failures', async () => {
      mocks.invoke.mockRejectedValue(new Error('registration rejected'))
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(remoteDesktopApi.subscribeState(vi.fn())).rejects.toThrow()
      }
      expect(mocks.invoke).toHaveBeenCalledTimes(3)
      expect(mocks.invoke.mock.calls.every(([cmd]) => cmd === 'plugin:event|listen')).toBe(true)
      // One callback allocated per attempt and one release per attempt: no leak.
      expect(bridge.transformCallback).toHaveBeenCalledTimes(3)
      expect(bridge.unregisterCallback).toHaveBeenCalledTimes(3)
      expect(bridge.registered.size).toBe(0)
    })

    it('releases the callback even when the registry provides no listener side-channel', async () => {
      delete window.__TAURI_EVENT_PLUGIN_INTERNALS__
      mocks.invoke.mockRejectedValue(new Error('registration rejected'))
      await expect(remoteDesktopApi.subscribeState(vi.fn())).rejects.toThrow()
      expect(bridge.unregisterCallback).toHaveBeenCalledTimes(1)
      expect(bridge.registered.size).toBe(0)
    })

    it('registers once on success and unlistens through the plugin registry on release', async () => {
      mocks.invoke.mockResolvedValueOnce(41)
      const callback = vi.fn()
      const unlisten = await remoteDesktopApi.subscribeState(callback)
      expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('plugin:event|listen', {
        event: REMOTE_DESKTOP_STATE_EVENT,
        target: { kind: 'Any' },
        handler: expect.any(Number)
      })
      expect(bridge.unregisterCallback).not.toHaveBeenCalled()
      expect(bridge.registered.size).toBe(1)

      // The registered handler forwards the event payload, like `listen()` does.
      const handler = bridge.transformCallback.mock.calls[0][0] as (event: {
        payload: RemoteDesktopState
      }) => void
      handler({ payload: { viewers: 1, controllers: 0, display: null, controlEnabled: false } })
      expect(callback).toHaveBeenCalledOnce()

      mocks.invoke.mockResolvedValueOnce(undefined)
      await unlisten()
      expect(
        window.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener
      ).toHaveBeenCalledExactlyOnceWith(REMOTE_DESKTOP_STATE_EVENT, 41)
      expect(mocks.invoke).toHaveBeenLastCalledWith('plugin:event|unlisten', {
        event: REMOTE_DESKTOP_STATE_EVENT,
        eventId: 41
      })
    })
  })
})

declare global {
  interface Window {
    __TAURI_EVENT_PLUGIN_INTERNALS__?: { unregisterListener(event: string, eventId: number): void }
    __TAURI_INTERNALS__?: { unregisterCallback(id: number): void }
  }
}
