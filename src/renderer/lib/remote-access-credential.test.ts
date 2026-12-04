import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  _resetRemoteAccessCredentialForTests,
  clearRemoteAccessCredential,
  getRemoteAccessCredential,
  getRemoteAccessCredentialRevision,
  isEmbeddedPluginHost,
  remoteAccessHeaders,
  revokeRemoteAccessCredential,
  setRemoteAccessCredential,
  subscribeRemoteAccessCredentialChanges
} from './remote-access-credential'

const STORAGE_KEY = 'se.remote.access_token'
const EMBEDDED_KEY = 'se.remote.embedded_plugin_host'

beforeEach(() => {
  _resetRemoteAccessCredentialForTests()
  window.sessionStorage.clear()
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
})

describe('remote access credential fragment', () => {
  it('consumes #access_token, strips it, and mirrors it into sessionStorage', () => {
    window.history.replaceState(null, '', '/?project=p1#access_token=SECRET&route=/plugins')
    expect(getRemoteAccessCredential()).toBe('SECRET')
    expect(window.location.hash).toBe('#/plugins')
    expect(window.location.search).toBe('?project=p1')
    expect(window.location.href).not.toContain('SECRET')
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe('SECRET')
    expect(remoteAccessHeaders().get('authorization')).toBe('Bearer SECRET')
  })

  it.each(['access_token', 'token'])('accepts a legacy #%s fragment', (key) => {
    window.history.replaceState(null, '', `/#${key}=LEGACY`)
    expect(getRemoteAccessCredential()).toBe('LEGACY')
    expect(window.location.hash).toBe('')
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe('LEGACY')
  })

  it('survives a WKWebView reload via sessionStorage after the hash was stripped', async () => {
    window.history.replaceState(null, '', '/#access_token=SECRET')
    getRemoteAccessCredential()
    // The webview reloads the already-stripped URL; module memory is gone.
    window.history.replaceState(null, '', '/')
    vi.resetModules()
    const fresh = await import('./remote-access-credential')
    expect(fresh.getRemoteAccessCredential()).toBe('SECRET')
    expect(fresh.remoteAccessHeaders().get('authorization')).toBe('Bearer SECRET')
  })

  it('adopts a fresh #access_token injected after the app has loaded', () => {
    expect(getRemoteAccessCredential()).toBe('')
    window.history.replaceState(null, '', '/#access_token=LATE&route=/plugins')
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(window.location.hash).toBe('#/plugins')
    expect(getRemoteAccessCredential()).toBe('LATE')
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe('LATE')
  })

  it('persists a redeemed device token and forgets it on clear or revoke', () => {
    setRemoteAccessCredential('DEVICE')
    expect(getRemoteAccessCredential()).toBe('DEVICE')
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe('DEVICE')
    clearRemoteAccessCredential()
    expect(getRemoteAccessCredential()).toBe('')
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull()
    setRemoteAccessCredential('DEVICE')
    revokeRemoteAccessCredential()
    expect(getRemoteAccessCredential()).toBe('')
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('notifies about credential changes without passing the bearer to listeners', () => {
    const initial = getRemoteAccessCredentialRevision()
    const notify = vi.fn()
    const unsubscribe = subscribeRemoteAccessCredentialChanges(notify)
    setRemoteAccessCredential('DEVICE')
    expect(getRemoteAccessCredentialRevision()).toBe(initial + 1)
    expect(notify).toHaveBeenCalledExactlyOnceWith()
    setRemoteAccessCredential('DEVICE')
    expect(notify).toHaveBeenCalledTimes(1)
    clearRemoteAccessCredential()
    expect(getRemoteAccessCredentialRevision()).toBe(initial + 2)
    expect(notify).toHaveBeenCalledTimes(2)
    unsubscribe()
    setRemoteAccessCredential('REPLACEMENT')
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it('stays empty when no fragment and no stored credential exist', () => {
    expect(getRemoteAccessCredential()).toBe('')
    expect(remoteAccessHeaders().get('authorization')).toBeNull()
  })
})

describe('embedded plugin host', () => {
  it('adopts embedded=1 from the credential fragment and survives navigation', () => {
    window.history.replaceState(null, '', '/?embedded=1#access_token=SECRET&route=/plugins')
    expect(getRemoteAccessCredential()).toBe('SECRET')
    expect(window.sessionStorage.getItem(EMBEDDED_KEY)).toBe('1')
    expect(isEmbeddedPluginHost()).toBe(true)
    // In-app navigation drops the query but the WebView session keeps the flag.
    window.history.replaceState(null, '', '/plugins')
    expect(isEmbeddedPluginHost()).toBe(true)
  })

  it('recognises embedded=1 in the query without a credential fragment', () => {
    window.history.replaceState(null, '', '/?embedded=1')
    expect(isEmbeddedPluginHost()).toBe(true)
    getRemoteAccessCredential()
    expect(window.sessionStorage.getItem(EMBEDDED_KEY)).toBe('1')
  })

  it('recognises the native WKWebView route bridge', () => {
    Object.defineProperty(window, 'webkit', {
      configurable: true,
      value: { messageHandlers: { seRoute: {} } }
    })
    expect(isEmbeddedPluginHost()).toBe(true)
    Reflect.deleteProperty(window, 'webkit')
    expect(isEmbeddedPluginHost()).toBe(false)
  })

  it('stays false in a plain browser and the test reset clears the flag', () => {
    expect(isEmbeddedPluginHost()).toBe(false)
    window.sessionStorage.setItem(EMBEDDED_KEY, '1')
    expect(isEmbeddedPluginHost()).toBe(true)
    _resetRemoteAccessCredentialForTests()
    expect(isEmbeddedPluginHost()).toBe(false)
    expect(window.sessionStorage.getItem(EMBEDDED_KEY)).toBeNull()
  })
})
