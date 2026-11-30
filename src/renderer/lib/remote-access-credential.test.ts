import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  _resetRemoteAccessCredentialForTests,
  clearRemoteAccessCredential,
  getRemoteAccessCredential,
  remoteAccessHeaders,
  revokeRemoteAccessCredential,
  setRemoteAccessCredential
} from './remote-access-credential'

const STORAGE_KEY = 'se.remote.access_token'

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

  it('stays empty when no fragment and no stored credential exist', () => {
    expect(getRemoteAccessCredential()).toBe('')
    expect(remoteAccessHeaders().get('authorization')).toBeNull()
  })
})
