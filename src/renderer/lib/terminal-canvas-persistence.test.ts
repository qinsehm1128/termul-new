import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWebPersistenceApi, WebStoreSocket } from './web-persistence-api'

const key = 'terminal-canvas/p'
const value = { version: 1, mode: 'canvas', frames: {} }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('browser-local terminal canvas', () => {
  it('survives reload, isolates browser storage and never touches the host', async () => {
    const request = vi.spyOn(WebStoreSocket.prototype, 'request').mockResolvedValue({})
    const first = new Map<string, string>()
    let browser = first
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => browser.get(k) ?? null,
      setItem: (k: string, text: string) => browser.set(k, text),
      removeItem: (k: string) => browser.delete(k)
    })
    const api = createWebPersistenceApi()
    const write = api.writeDebounced(key, value)
    await api.flushPendingWrites()
    await expect(write).resolves.toMatchObject({ success: true })
    await expect(createWebPersistenceApi().read(key)).resolves.toEqual({
      success: true,
      data: value
    })
    browser = new Map()
    await expect(api.read(key)).resolves.toMatchObject({ code: 'KEY_NOT_FOUND' })
    await api.write(key, { mode: 'split' })
    browser = first
    await expect(api.read(key)).resolves.toEqual({ success: true, data: value })
    await api.delete(key)
    expect(first.size).toBe(0)
    expect(request).not.toHaveBeenCalled()
  })

  it('returns a stable error on blocked or corrupt storage with no remote fallback', async () => {
    const request = vi.spyOn(WebStoreSocket.prototype, 'request').mockResolvedValue({})
    vi.stubGlobal('localStorage', { getItem: () => '{' })
    const api = createWebPersistenceApi()
    for (const result of [
      await api.read(key),
      await api.write(key, value),
      await api.delete(key)
    ]) {
      expect(result).toMatchObject({ success: false, code: 'LOCAL_STORAGE_ERROR' })
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps the shared transport for every other prefix', async () => {
    const request = vi.spyOn(WebStoreSocket.prototype, 'request').mockResolvedValue({})
    const api = createWebPersistenceApi()
    const key = 'terminal-canvas-settings/p'
    await api.read(key)
    await api.write(key, value)
    await api.delete(key)
    expect(request.mock.calls).toEqual([
      ['store_read', { key }],
      ['store_write', { key, value: { _version: 1, data: value } }],
      ['store_delete', { key }]
    ])
  })
})
