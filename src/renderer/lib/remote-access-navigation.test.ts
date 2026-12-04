import { describe, expect, it } from 'vitest'
import {
  normalizeRemoteAccessSection,
  REMOTE_ACCESS_SECTIONS,
  remoteAccessHref
} from './remote-access-navigation'

describe('remote access preferences links', () => {
  it.each(REMOTE_ACCESS_SECTIONS)('accepts %s and preserves its route', (section) => {
    const url = new URL(remoteAccessHref(section), 'https://example.test')
    expect(url.pathname).toBe('/preferences')
    expect(url.searchParams.get('section')).toBe('remote-access')
    expect(normalizeRemoteAccessSection(url.searchParams.get('remoteSection'))).toBe(section)
  })

  it.each([
    null,
    '',
    'Devices',
    ' devices',
    '#devices',
    'other',
    '../../devices',
    'constructor',
    'devices&other=yes'
  ])('falls back to connection for %s', (value) => {
    expect(normalizeRemoteAccessSection(value)).toBe('connection')
  })
})
