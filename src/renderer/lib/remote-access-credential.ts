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
/**
 * Marks a WebView that the native iOS client hosts inside a plugin tab. Unlike
 * the bearer this is not a secret: it only tells the web shell to drop chrome
 * the native screen already provides.
 */
const EMBEDDED_STORAGE_KEY = 'se.remote.embedded_plugin_host'

let remoteAccessCredential: string | null = null
let hashListenerInstalled = false
let credentialRevision = 0
const credentialListeners = new Set<() => void>()

export function getRemoteAccessCredentialRevision(): number {
  return credentialRevision
}

export function subscribeRemoteAccessCredentialChanges(listener: () => void): () => void {
  credentialListeners.add(listener)
  return () => credentialListeners.delete(listener)
}

function replaceCredential(credential: string | null): void {
  const previous = remoteAccessCredential
  remoteAccessCredential = credential
  writeStoredCredential(credential)
  if (credential === previous) return
  credentialRevision += 1
  for (const listener of credentialListeners) listener()
}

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

function readHashParams(): URLSearchParams {
  if (typeof window === 'undefined') return new URLSearchParams()
  return new URLSearchParams(window.location.hash.replace(/^#/, ''))
}

function readSearchParams(): URLSearchParams {
  if (typeof window === 'undefined') return new URLSearchParams()
  return new URLSearchParams(window.location.search)
}

/** The native client flags the plugin-tab WebView with `embedded=1`. */
function urlRequestsEmbedded(): boolean {
  return readSearchParams().get('embedded') === '1' || readHashParams().get('embedded') === '1'
}

function writeEmbeddedFlag(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(EMBEDDED_STORAGE_KEY, '1')
  } catch {
    /* Storage can be unavailable in restricted or private contexts. */
  }
}

/**
 * Adopt the one-time `embedded=1` marker before the fragment is stripped so a
 * later route change (or in-app navigation) still knows this is a plugin host.
 */
function adoptEmbeddedFlag(): void {
  if (urlRequestsEmbedded()) writeEmbeddedFlag()
}

function clearStoredEmbeddedFlag(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(EMBEDDED_STORAGE_KEY)
  } catch {
    /* Storage can be unavailable in restricted or private contexts. */
  }
}

/** The WKWebView route bridge is only installed by the native plugin screen. */
function hasNativeRouteBridge(): boolean {
  if (typeof window === 'undefined') return false
  const webkit = (window as { webkit?: { messageHandlers?: { seRoute?: unknown } } }).webkit
  return Boolean(webkit?.messageHandlers?.seRoute)
}

/**
 * True when the web app runs inside the iOS plugin tab: either the native
 * route bridge is wired, the URL carries `embedded=1`, or the marker survived
 * an earlier fragment strip in this WebView session.
 */
export function isEmbeddedPluginHost(): boolean {
  if (typeof window === 'undefined') return false
  try {
    if (window.sessionStorage.getItem(EMBEDDED_STORAGE_KEY) === '1') return true
  } catch {
    /* Storage can be unavailable in restricted or private contexts. */
  }
  return hasNativeRouteBridge() || urlRequestsEmbedded()
}

/**
 * Adopt a QR-delivered credential fragment. Fragments are not sent to the
 * server; stripping the token immediately keeps it out of browser history
 * updates, query parameters, and later copied URLs. Returns `null` when the
 * current hash carries no credential.
 */
function adoptUrlCredential(): string | null {
  if (typeof window === 'undefined') return null
  adoptEmbeddedFlag()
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
  replaceCredential(credential || null)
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
  replaceCredential(credential || null)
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
  replaceCredential(null)
}

/** @internal test helper */
export function _resetRemoteAccessCredentialForTests(): void {
  clearRemoteAccessCredential()
  clearStoredEmbeddedFlag()
}

/** Forget the credential for good; the user must pair again. */
export function revokeRemoteAccessCredential(): void {
  clearRemoteAccessCredential()
}
