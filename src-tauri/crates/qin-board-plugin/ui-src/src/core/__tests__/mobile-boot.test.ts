import { describe, expect, it } from 'vitest'
import { isRemoteProxyLocation, resolveSocketUrl, transportTimeouts } from '../transport'
import { isEmbeddedView } from '../viewport'

describe('embedded & mobile viewport detection', () => {
  it('detects embed flag in query string, hash fragment, DOM dataset or se.host', () => {
    expect(isEmbeddedView({ search: '?embed=1', hash: '' })).toBe(true)
    expect(isEmbeddedView({ search: '?foo=bar&embedded=true', hash: '' })).toBe(true)
    expect(isEmbeddedView({ search: '', hash: '#sessionId=s1&nonce=n1&parentOrigin=https%3A%2F%2Fh&embedded=1' })).toBe(
      true
    )
    expect(isEmbeddedView({ search: '', hash: '#embedded=yes' })).toBe(true)
    expect(isEmbeddedView({ host: { embedded: true }, location: null, dataset: null })).toBe(true)
    expect(isEmbeddedView({ host: { embedded: false }, dataset: { seEmbedded: '1' }, location: null })).toBe(true)
  })

  it('returns false when embed flag is absent or falsy', () => {
    expect(isEmbeddedView({ search: '', hash: '#sessionId=s1&nonce=n1' })).toBe(false)
    expect(isEmbeddedView({ search: '?embed=0', hash: '' })).toBe(false)
    expect(isEmbeddedView({ search: '?embed=false', hash: '' })).toBe(false)
    expect(isEmbeddedView({ host: { embedded: false }, dataset: { seEmbedded: '0' }, location: null })).toBe(false)
    expect(isEmbeddedView(null)).toBe(false)
  })
})

describe('remote proxy timeout & socket resolution', () => {
  const remoteLoc = {
    protocol: 'https:',
    host: 'relay.example.com',
    pathname: '/plugin-ui/org.qincode.board/gen1/ses1/ui/index.html'
  }
  const localLoc = {
    protocol: 'se-plugin:',
    host: 'org.qincode.board',
    pathname: '/ui/index.html'
  }

  it('uses relaxed timeouts for remote /plugin-ui/ proxy and snappy defaults locally', () => {
    expect(isRemoteProxyLocation(remoteLoc)).toBe(true)
    expect(isRemoteProxyLocation(localLoc)).toBe(false)

    const remoteT = transportTimeouts(remoteLoc)
    const localT = transportTimeouts(localLoc)

    expect(remoteT.readyMs).toBeGreaterThan(localT.readyMs)
    expect(remoteT.chanOpenMs).toBeGreaterThan(localT.chanOpenMs)
    expect(localT).toEqual({ readyMs: 8000, chanOpenMs: 12000, fastProbeMs: 2500 })
    expect(remoteT).toEqual({ readyMs: 18000, chanOpenMs: 22000, fastProbeMs: 2500 })
  })

  it('resolves same-origin wss proxy URL without needing loopback endpoint', () => {
    expect(resolveSocketUrl(remoteLoc, null)).toBe(
      'wss://relay.example.com/plugin-ui-ws/org.qincode.board/gen1/ses1'
    )
    expect(resolveSocketUrl(localLoc, null)).toBeNull()
    expect(resolveSocketUrl(localLoc, { port: 4321, token: 'tok' })).toBe(
      'ws://127.0.0.1:4321/?token=tok'
    )
  })
})
