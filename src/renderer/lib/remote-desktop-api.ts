import { invoke, transformCallback } from '@tauri-apps/api/core'
import { logFrontendError } from './log-api'
import { remoteAccessHeaders } from './remote-access-credential'
import type { Event, UnlistenFn } from './tauri-event'
import { isTauriContext } from './tauri-runtime'

/**
 * Local opt-ins a paired device may use beyond plain viewing. Each is an
 * independent, default-off boolean the host flattens into `DesktopSettings`.
 *
 * Older hosts (before the opt-ins shipped) omit every key. The facade keeps a
 * missing key `undefined` so callers can distinguish "this host cannot store
 * that preference" from "the user declined it"; UI renders `undefined` as off.
 */
export const REMOTE_DESKTOP_OPT_INS = [
  'allowRemoteUnlock',
  'allowWakeOnLan',
  'disconnectLockAllowed',
  'allowAudio',
  'allowVirtualDisplay'
] as const
export type RemoteDesktopOptIn = (typeof REMOTE_DESKTOP_OPT_INS)[number]

export interface RemoteDesktopPermissions {
  screenRecording: boolean
  accessibility: boolean
}

export interface RemoteDesktopSettings {
  supported: boolean
  viewEnabled: boolean
  controlEnabled: boolean
  /** Absent on hosts that predate opt-ins. Never filled with a default here. */
  allowRemoteUnlock?: boolean
  allowWakeOnLan?: boolean
  disconnectLockAllowed?: boolean
  allowAudio?: boolean
  allowVirtualDisplay?: boolean
  permissions: RemoteDesktopPermissions
}

export interface RemoteDesktopState {
  viewers: number
  controllers: number
  display: string | null
  controlEnabled: boolean
  /** Present on newer hosts; older hosts omit it and the consumer must accept that. */
  revision?: number
}

/**
 * Wire shape of `DesktopSettingsUpdate` on the host: `deny_unknown_fields`,
 * every key optional. An explicit patch carries only the keys the user changed;
 * the model is responsible for the legacy two-boolean fallback on old hosts.
 */
export interface RemoteDesktopSettingsUpdate {
  viewEnabled?: boolean
  controlEnabled?: boolean
  allowRemoteUnlock?: boolean
  allowWakeOnLan?: boolean
  disconnectLockAllowed?: boolean
  allowAudio?: boolean
  allowVirtualDisplay?: boolean
}

export const REMOTE_DESKTOP_STATE_EVENT = 'remote-desktop://state'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const booleanOr = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback

/** A boolean only when the host actually sent one; never a coerced consent. */
const optionalBoolean = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined

/**
 * Accept a host payload from any supported version. Required consent switches
 * default to `false` when malformed (fail closed); optional opt-ins that are
 * absent or malformed stay `undefined` so no caller mistakes "unsupported"
 * for "declined" and writes a new opt-in to a host that cannot store it.
 */
export function normalizeRemoteDesktopSettings(raw: unknown): RemoteDesktopSettings {
  if (!isRecord(raw)) throw new Error('Missing settings')
  const permissions = isRecord(raw.permissions) ? raw.permissions : {}
  return {
    supported: booleanOr(raw.supported, false),
    viewEnabled: booleanOr(raw.viewEnabled, false),
    controlEnabled: booleanOr(raw.controlEnabled, false),
    allowRemoteUnlock: optionalBoolean(raw.allowRemoteUnlock),
    allowWakeOnLan: optionalBoolean(raw.allowWakeOnLan),
    disconnectLockAllowed: optionalBoolean(raw.disconnectLockAllowed),
    allowAudio: optionalBoolean(raw.allowAudio),
    allowVirtualDisplay: optionalBoolean(raw.allowVirtualDisplay),
    permissions: {
      screenRecording: booleanOr(permissions.screenRecording, false),
      accessibility: booleanOr(permissions.accessibility, false)
    }
  }
}

/** The Tauri event plugin's browser-side registry, as installed by `@tauri-apps/api`. */
interface TauriEventPluginInternals {
  unregisterListener(event: string, eventId: number): void
}
interface TauriCallbackInternals {
  unregisterCallback(id: number): void
}

const eventPluginInternals = (): TauriEventPluginInternals | null =>
  (window as unknown as { __TAURI_EVENT_PLUGIN_INTERNALS__?: TauriEventPluginInternals })
    .__TAURI_EVENT_PLUGIN_INTERNALS__ ?? null

const callbackInternals = (): TauriCallbackInternals | null =>
  (window as unknown as { __TAURI_INTERNALS__?: TauriCallbackInternals }).__TAURI_INTERNALS__ ??
  null

/**
 * `listen()` from `@tauri-apps/api/event` registers the handler callback with
 * `transformCallback` *before* invoking the native plugin, and never returns
 * when that invoke rejects — so every failed registration strands a persistent
 * callback that no later success or release can reclaim. This facade owns the
 * registration instead so a rejection releases exactly the callback it made.
 * The success path mirrors `event.js` (`unregisterListener` + `plugin:event|unlisten`).
 */
async function listenOwned<T>(
  event: string,
  handler: (event: Event<T>) => void
): Promise<UnlistenFn> {
  const callbackId = transformCallback(handler)
  let eventId: number
  try {
    eventId = await invoke<number>('plugin:event|listen', {
      event,
      target: { kind: 'Any' },
      handler: callbackId
    })
  } catch (error) {
    callbackInternals()?.unregisterCallback(callbackId)
    throw error
  }
  return async () => {
    eventPluginInternals()?.unregisterListener(event, eventId)
    await invoke('plugin:event|unlisten', { event, eventId })
  }
}

const STABLE_ERROR_CODES = new Set([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'DEVICE_REVOKED',
  'SCREEN_UNSUPPORTED',
  'SETTINGS_FAILED'
])

const stableCode = (value: unknown): string | null =>
  typeof value === 'string' && STABLE_ERROR_CODES.has(value) ? value : null

async function operation<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    // Never include response bodies, display names, or host credentials in logs/UI.
    // Stable host codes such as SCREEN_UNSUPPORTED are safe to surface and act on.
    const code = stableCode(error instanceof Error ? error.message : error)
    void logFrontendError({
      source: 'remote-desktop-api',
      message: code ? `${name}: failed ${code}` : `${name}: failed`
    })
    throw code ? new Error(code) : new Error('远程桌面操作失败，请重试')
  }
}

async function webRequest<T>(
  path: string,
  method: 'GET' | 'PUT' | 'POST',
  body?: unknown
): Promise<T> {
  // The local-operator routes require the loopback bearer in addition to the
  // loopback peer; the same credential every other explicit web transport sends.
  const headers = remoteAccessHeaders(
    body === undefined ? {} : { 'content-type': 'application/json' }
  )
  const response = await fetch(`${window.location.origin}${path}`, {
    method,
    headers,
    cache: 'no-store',
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null)
    const bodyCode = isRecord(body) ? stableCode(body.code) : null
    // A 401/403 is a denial even when an intermediary or an alternate handler
    // sent no recognized JSON code; otherwise an admitted Web screen would keep
    // its stale enabled switches. Never surface body text.
    const statusCode =
      response.status === 401 ? 'UNAUTHORIZED' : response.status === 403 ? 'FORBIDDEN' : null
    throw new Error(bodyCode ?? statusCode ?? 'remote desktop request failed')
  }
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T)
}

/** Web transport for the host's LocalOperator routes. The server decides admission. */
export const webRemoteDesktopApi = {
  getSettings: (): Promise<RemoteDesktopSettings> =>
    operation('get_remote_desktop_settings', async () =>
      normalizeRemoteDesktopSettings(await webRequest('/api/remote-desktop/settings', 'GET'))
    ),
  setSettings: (settings: RemoteDesktopSettingsUpdate): Promise<RemoteDesktopSettings> =>
    operation('set_remote_desktop_settings', async () =>
      normalizeRemoteDesktopSettings(
        await webRequest('/api/remote-desktop/settings', 'PUT', settings)
      )
    ),
  emergencyStop: (): Promise<void> =>
    operation('remote_desktop_emergency_stop', () => webRequest('/api/remote-desktop/stop', 'POST'))
}

export const tauriRemoteDesktopApi = {
  getSettings: (): Promise<RemoteDesktopSettings> =>
    operation('get_remote_desktop_settings', async () =>
      normalizeRemoteDesktopSettings(await invoke('get_remote_desktop_settings'))
    ),
  setSettings: (settings: RemoteDesktopSettingsUpdate): Promise<RemoteDesktopSettings> =>
    operation('set_remote_desktop_settings', async () =>
      normalizeRemoteDesktopSettings(await invoke('set_remote_desktop_settings', { ...settings }))
    ),
  emergencyStop: (): Promise<void> =>
    operation('remote_desktop_emergency_stop', () => invoke('remote_desktop_emergency_stop'))
}

function requireLocalHost(): void {
  if (!isTauriContext()) throw new Error('请在桌面客户端设置远程桌面')
}

/** Native IPC or server-authorized LocalOperator settings; no client-side admission heuristic. */
export const remoteDesktopApi = {
  getSettings: (): Promise<RemoteDesktopSettings> =>
    (isTauriContext() ? tauriRemoteDesktopApi : webRemoteDesktopApi).getSettings(),
  setSettings: (settings: RemoteDesktopSettingsUpdate): Promise<RemoteDesktopSettings> =>
    (isTauriContext() ? tauriRemoteDesktopApi : webRemoteDesktopApi).setSettings(settings),
  emergencyStop: async (): Promise<void> => {
    requireLocalHost()
    return tauriRemoteDesktopApi.emergencyStop()
  },
  subscribeState: async (onState: (state: RemoteDesktopState) => void): Promise<UnlistenFn> => {
    if (!isTauriContext()) return () => {}
    return operation('remote_desktop_subscribe_state', () =>
      listenOwned<RemoteDesktopState>(REMOTE_DESKTOP_STATE_EVENT, (event) => onState(event.payload))
    )
  }
}
