/**
 * The remote-access bearer credential, shared by every authenticated HTTP and
 * WebSocket client in the web build. Kept apart from any one transport so
 * features that only need the header do not depend on the agent transport.
 *
 * The bearer is mirrored into `sessionStorage` (scoped to this WebView session)
 * so an iOS WKWebView reload — for example after the WebContent process is
 * reclaimed — does not lose authentication once the one-time `#access_token`
 * fragment has been stripped from the URL.
 */

const STORAGE_KEY = 'se.remote.access_token'

let remoteAccessCredential: string | null = null
let hashListenerInstalled = false

const LANDING_ROUTE = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/

/**
 * A native client may add `route=/plugins` next to the credential so the app
 * opens on that page. Only plain in-app paths are honoured.
 */
export function remoteAccessLandingRoute(value: string | null): string | null {
  if (!value || value.length > 128 || !LANDING_ROUTE.test(value)) return null
  return value
}

function readStoredCredential(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage.getItem(STORAGE_KEY)
  } catch {
    /* Storage can be unavailable in restricted or private contexts. */
    return null
  }
}

function writeStoredCredential(credential: string | null): void {
  if (typeof window === 'undefined') return
  try {
    if (credential) window.sessionStorage.setItem(STORAGE_KEY, credential)
    else window.sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    /* Storage can be unavailable in restricted or private contexts. */
  }
}

/**
 * Adopt a QR-delivered credential fragment. Fragments are not sent to the
 * server; stripping the token immediately keeps it out of browser history
 * updates, query parameters, and later copied URLs. Returns `null` when the
 * current hash carries no credential.
 */
function adoptUrlCredential(): string | null {
  if (typeof window === 'undefined') return null
  const rawHash = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash
  if (!rawHash) return null
  const fragment = new URLSearchParams(rawHash)
  const key = fragment.has('access_token') ? 'access_token' : fragment.has('token') ? 'token' : null
  if (!key) return null
  const credential = fragment.get(key) ?? ''
  const route = remoteAccessLandingRoute(fragment.get('route'))
  window.history.replaceState(
    null,
    '',
    `${window.location.pathname}${window.location.search}${route ? `#${route}` : ''}`
  )
  remoteAccessCredential = credential || null
  writeStoredCredential(remoteAccessCredential)
  return credential
}

/** A native client may inject a fresh fragment after the app has loaded. */
function ensureHashListener(): void {
  if (hashListenerInstalled || typeof window === 'undefined') return
  hashListenerInstalled = true
  window.addEventListener('hashchange', () => {
    adoptUrlCredential()
  })
}

export function getRemoteAccessCredential(): string {
  if (typeof window === 'undefined') return ''
  ensureHashListener()
  const adopted = adoptUrlCredential()
  if (adopted !== null) return adopted
  if (remoteAccessCredential !== null) return remoteAccessCredential
  remoteAccessCredential = readStoredCredential()
  return remoteAccessCredential ?? ''
}

/** Install a redeemed device token before importing any authenticated transport. */
export function setRemoteAccessCredential(credential: string): void {
  ensureHashListener()
  remoteAccessCredential = credential || null
  writeStoredCredential(remoteAccessCredential)
}

/** Add the in-memory bearer credential without logging it. */
export function remoteAccessHeaders(initial?: HeadersInit): Headers {
  const headers = new Headers(initial)
  const credential = getRemoteAccessCredential()
  if (credential) headers.set('authorization', `Bearer ${credential}`)
  return headers
}

/** Drop the credential from memory and from the WebView session store. */
export function clearRemoteAccessCredential(): void {
  remoteAccessCredential = null
  writeStoredCredential(null)
}

/** @internal test helper */
export function _resetRemoteAccessCredentialForTests(): void {
  clearRemoteAccessCredential()
}

/** Forget the credential for good; the user must pair again. */
export function revokeRemoteAccessCredential(): void {
  clearRemoteAccessCredential()
}
