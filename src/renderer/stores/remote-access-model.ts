import type {
  RemoteDeviceAuditEntry,
  RemoteDeviceList,
  RemotePairingCode
} from '@shared/remote-devices'
import type {
  RemoteBindMode,
  RemotePublishMode,
  RemoteStatus,
  TunnelConfigView
} from '@shared/types/ipc.types'
import { create } from 'zustand'
import { toProjectGroupSummaries, toProjectSummaries } from '@/hooks/use-projects-persistence'
import { remoteServerApi, syncProjects, tunnelConfigApi } from '@/lib/api'
import { logFrontendError } from '@/lib/log-api'
import { getRemoteAccessCredentialRevision } from '@/lib/remote-access-credential'
import {
  REMOTE_DESKTOP_OPT_INS,
  type RemoteDesktopSettings,
  type RemoteDesktopSettingsUpdate,
  type RemoteDesktopState,
  remoteDesktopApi
} from '@/lib/remote-desktop-api'
import { remoteDevicesApi } from '@/lib/remote-devices-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { useProjectStore } from '@/stores/project-store'

const bindModeFor = (mode: RemotePublishMode): RemoteBindMode =>
  mode === 'lan' || mode === 'hybrid' ? 'all' : mode === 'tailnet' ? 'tailnet' : 'localhost'

class ServiceOperationError extends Error {}

function publishError(code?: string): string {
  switch (code) {
    case 'TAILNET_NOT_FOUND':
      return '未检测到 Tailscale'
    case 'TAILNET_NOT_RUNNING':
      return 'Tailscale 未连接'
    case 'TAILNET_NO_ADDRESS':
      return 'Tailscale 没有 IPv4 地址'
    default:
      return '远程服务切换失败，请重试'
  }
}

function parseHttpOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

export interface RemoteChannelAvailability {
  lan: boolean
  tailnet: boolean
  relay: boolean
}

/** Pure channel liveness snapshot derived from the host's reported status URLs. */
export function remoteChannelAvailability(status: RemoteStatus | null): RemoteChannelAvailability {
  if (!status?.running) {
    return { lan: false, tailnet: false, relay: false }
  }
  return {
    lan: parseHttpOrigin(status.lanUrl ?? status.lanAccessUrl) !== null,
    tailnet:
      parseHttpOrigin(status.tailnetUrl ?? status.tailnetAccessUrl ?? status.tailnetDnsUrl) !==
      null,
    relay: parseHttpOrigin(status.tunnelUrl ?? status.tunnelAccessUrl) !== null
  }
}

/** An origin can be displayed; legacy bearer fragments, query and userinfo cannot. */
export function pairingOrigin(status: RemoteStatus | null, mode: RemotePublishMode): string | null {
  if (!status?.running) return null
  const raw =
    mode === 'lan'
      ? (status.lanUrl ?? status.lanAccessUrl)
      : mode === 'tailnet'
        ? (status.tailnetUrl ?? status.tailnetAccessUrl ?? status.tailnetDnsUrl)
        : mode === 'hybrid'
          ? (status.tunnelUrl ??
            status.tunnelAccessUrl ??
            status.tailnetUrl ??
            status.tailnetAccessUrl ??
            status.tailnetDnsUrl ??
            status.lanUrl ??
            status.lanAccessUrl ??
            status.accessUrl)
          : (status.tunnelUrl ?? status.tunnelAccessUrl ?? status.accessUrl)
  return parseHttpOrigin(raw)
}

function isOptInKey(key: keyof RemoteDesktopSettingsUpdate): boolean {
  return key !== 'viewEnabled' && key !== 'controlEnabled'
}

function sameStatus(a: RemoteStatus | null, b: RemoteStatus | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keys = Object.keys(a) as (keyof RemoteStatus)[]
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

/**
 * Merge a successful PUT snapshot into the settings the UI already shows.
 *
 * Without a raced event the host snapshot is authoritative and is published as
 * is. When a desktop event arrived while the PUT was in flight, the event may
 * describe a later emergency stop, so the older `controlEnabled` from the PUT
 * is never re-published; every other key the operator actually sent is kept
 * from the acknowledged snapshot, and the unsent keys stay as the event left
 * them so a cleared opt-in can never look enabled by accident.
 */
function reconcileSavedSettings(
  current: RemoteDesktopSettings | null,
  next: RemoteDesktopSettings,
  update: RemoteDesktopSettingsUpdate,
  eventFree: boolean
): RemoteDesktopSettings {
  if (eventFree || !current) return next
  const merged: RemoteDesktopSettings = {
    ...current,
    supported: next.supported,
    permissions: next.permissions
  }
  for (const key of Object.keys(update) as (keyof RemoteDesktopSettingsUpdate)[]) {
    if (key === 'controlEnabled') continue
    // Every remaining key is a plain boolean on both shapes; an indexed write
    // cannot narrow it, so assign the pair through Object.assign instead.
    Object.assign(merged, { [key]: next[key] })
  }
  return merged
}

const log = (message: string, level: 'error' | 'warn' = 'error'): void => {
  void logFrontendError({ source: 'remote-access-model', level, message })
}

const settingsAccessDenied = (error: unknown): boolean =>
  error instanceof Error && ['UNAUTHORIZED', 'FORBIDDEN', 'DEVICE_REVOKED'].includes(error.message)

const LISTENER_RETRY_INITIAL_MS = 1_000
const LISTENER_RETRY_MAX_MS = 30_000

type Resource = 'status' | 'intent' | 'settings' | 'devices' | 'tunnel'
const resourcesByReason = {
  service: ['status'],
  connection: ['status', 'intent'],
  settings: ['settings'],
  focus: ['settings'],
  permissions: ['settings'],
  devices: ['devices'],
  tunnel: ['tunnel'],
  manual: ['status', 'intent', 'settings', 'devices', 'tunnel']
} as const satisfies Record<string, readonly Resource[]>
type RefreshReason = keyof typeof resourcesByReason

type Pairing = RemotePairingCode & { origin: string }

interface RemoteAccessModel {
  status: RemoteStatus | null
  restoreError: string | null
  serviceError: string | null
  serviceBusy: boolean
  publishMode: RemotePublishMode
  settings: RemoteDesktopSettings | null
  settingsError: boolean
  savingSettings: boolean
  refreshing: boolean
  desktopState: RemoteDesktopState | null
  devices: RemoteDeviceList | null
  devicesError: boolean
  refreshingDevices: boolean
  audit: RemoteDeviceAuditEntry[] | null
  tunnel: TunnelConfigView | null
  tunnelError: boolean
  pairing: Pairing | null
  pairingBusy: boolean
  pairingError: boolean
  revokingAll: boolean
  setStatus(status: RemoteStatus | null): void
  setRestoreError(error: string | null): void
  refresh(reason: RefreshReason): Promise<void>
  setServiceEnabled(enabled: boolean): Promise<void>
  setPublishMode(mode: RemotePublishMode): Promise<void>
  restoreService(): Promise<void>
  updateSettings(patch: Partial<RemoteDesktopSettingsUpdate>): Promise<void>
  invalidateDevices(): Promise<void>
  setTunnel(view: TunnelConfigView): void
  issuePairing(): Promise<void>
  clearPairing(): void
  revokeAll(): Promise<void>
  retainDesktopListener(): () => void
}

export function createRemoteAccessModel() {
  return create<RemoteAccessModel>((set, get) => {
    const pending = new Map<Resource, Promise<void>>()
    let pairingRevision = 0
    let pairingRequest: Promise<void> | undefined
    let pairingExpiry: ReturnType<typeof setTimeout> | undefined
    let listenerUsers = 0
    let listenerActive = false
    let disposeListener: (() => void) | undefined
    let listenerRetryTimer: ReturnType<typeof setTimeout> | undefined
    let listenerRetryDelay = LISTENER_RETRY_INITIAL_MS
    let desktopRevision: number | undefined
    let desktopEventSequence = 0
    let desktopEventControl = false
    let settingsAdmission: number | null = null

    const currentSettingsAdmission = (): number | null =>
      isTauriContext() ? null : getRemoteAccessCredentialRevision()

    const syncSettingsAdmission = (): number | null => {
      const next = currentSettingsAdmission()
      if (settingsAdmission !== next) {
        settingsAdmission = next
        pending.delete('settings')
        set({ settings: null, settingsError: false, refreshing: false, savingSettings: false })
      }
      return next
    }

    const canRead = (resource: Resource): boolean => {
      if (resource === 'status' || resource === 'intent') return !get().serviceBusy
      if (resource === 'settings') return !get().savingSettings
      if (resource === 'devices') return !get().revokingAll
      return true
    }

    const load = (resource: Resource): Promise<void> => {
      const current = pending.get(resource)
      if (current) return current
      if (!canRead(resource)) return Promise.resolve()
      const admission = settingsAdmission
      const accept = () => pending.get(resource) === request
      const admitted = () => resource !== 'settings' || admission === currentSettingsAdmission()
      const request = Promise.resolve()
        .then(async () => {
          if (!accept() || !admitted()) return
          try {
            switch (resource) {
              case 'status': {
                const result = await remoteServerApi.status()
                if (result.success && accept()) get().setStatus(result.data)
                else if (accept()) log('status: failed')
                break
              }
              case 'intent': {
                const result = await remoteServerApi.intent()
                if (result.success && accept() && !get().status?.running) {
                  set({ publishMode: result.data.publishMode })
                } else if (!result.success && accept()) log('intent: failed')
                break
              }
              case 'settings': {
                const eventSequence = desktopEventSequence
                const settings = await remoteDesktopApi.getSettings()
                if (!settings?.permissions) throw new Error('Missing settings')
                if (accept() && admitted()) {
                  set({
                    settings:
                      eventSequence === desktopEventSequence
                        ? settings
                        : { ...settings, controlEnabled: desktopEventControl },
                    settingsError: false
                  })
                }
                break
              }
              case 'devices': {
                const [devices, audit] = await Promise.all([
                  remoteDevicesApi.list(),
                  remoteDevicesApi.audit()
                ])
                if (!devices || !Array.isArray(audit)) throw new Error('Missing devices')
                if (accept() && devices.revision >= (get().devices?.revision ?? -1)) {
                  set({ devices, audit, devicesError: false })
                }
                break
              }
              case 'tunnel': {
                const result = await tunnelConfigApi.get()
                if (!result.success) throw new Error('Missing tunnel configuration')
                if (accept()) set({ tunnel: result.data, tunnelError: false })
                break
              }
            }
          } catch (error) {
            if (!accept() || !admitted()) return
            log(`${resource}: refresh failed`)
            if (resource === 'settings') {
              set(
                settingsAccessDenied(error)
                  ? { settings: null, settingsError: true }
                  : { settingsError: true }
              )
            }
            if (resource === 'devices') set({ devicesError: true })
            if (resource === 'tunnel') set({ tunnelError: true })
          }
        })
        .finally(() => {
          if (!accept()) return
          pending.delete(resource)
          if (resource === 'settings') set({ refreshing: false })
          if (resource === 'devices') set({ refreshingDevices: false })
        })
      pending.set(resource, request)
      if (resource === 'settings') set({ refreshing: true })
      if (resource === 'devices') set({ refreshingDevices: true })
      return request
    }

    const onDesktopState = (state: RemoteDesktopState) => {
      if (listenerUsers === 0) return
      const { revision } = state
      if (revision !== undefined && desktopRevision !== undefined && revision <= desktopRevision)
        return
      desktopRevision = revision ?? desktopRevision
      desktopEventSequence += 1
      desktopEventControl = state.controlEnabled
      const { settings, savingSettings } = get()
      if (settings && state.controlEnabled !== settings.controlEnabled) {
        set({
          desktopState: state,
          settings: { ...settings, controlEnabled: state.controlEnabled }
        })
        if (!savingSettings) void get().refresh('settings')
      } else set({ desktopState: state })
    }

    const resetDesktopListener = () => {
      clearTimeout(listenerRetryTimer)
      listenerRetryTimer = undefined
      listenerRetryDelay = LISTENER_RETRY_INITIAL_MS
      desktopRevision = undefined
      set({ desktopState: null })
    }

    const subscribeDesktopState = () => {
      if (listenerUsers === 0 || listenerActive || listenerRetryTimer !== undefined) return
      listenerActive = true
      void remoteDesktopApi
        .subscribeState(onDesktopState)
        .then((dispose) => {
          if (listenerUsers === 0) {
            dispose()
            listenerActive = false
            resetDesktopListener()
          } else {
            disposeListener = dispose
            listenerRetryDelay = LISTENER_RETRY_INITIAL_MS
          }
        })
        .catch(() => {
          listenerActive = false
          log('desktop state: listener unavailable')
          if (listenerUsers === 0) return
          listenerRetryTimer = setTimeout(() => {
            listenerRetryTimer = undefined
            subscribeDesktopState()
          }, listenerRetryDelay)
          listenerRetryDelay = Math.min(listenerRetryDelay * 2, LISTENER_RETRY_MAX_MS)
        })
    }

    const seedProjects = async () => {
      const { projects, groups, activeProjectId } = useProjectStore.getState()
      const result = await syncProjects(
        toProjectSummaries(projects, activeProjectId),
        activeProjectId || null,
        toProjectGroupSummaries(groups)
      )
      if (!result.success) log('seed projects: failed')
    }

    const serviceOperation = async (run: () => Promise<void>, restoring = false) => {
      if (!isTauriContext() || get().serviceBusy) return
      pending.delete('status')
      pending.delete('intent')
      get().clearPairing()
      set({ serviceBusy: true, serviceError: null, restoreError: null })
      try {
        await run()
        log(restoring ? 'restore service: completed' : 'change service: completed', 'warn')
      } catch (error) {
        const message = error instanceof ServiceOperationError ? error.message : publishError()
        set(restoring ? { restoreError: message } : { serviceError: message })
        log(restoring ? 'restore service: failed' : 'change service: failed')
      } finally {
        set({ serviceBusy: false })
        void get().refresh('connection')
      }
    }

    const start = async (mode: RemotePublishMode) => {
      // Hybrid shares the `0.0.0.0` (`all`) socket with LAN, so omit `bindMode`
      // and let `remote_server_start` load the persisted `hybrid` intent instead
      // of narrowing `bindMode: 'all'` back to `lan`.
      const result =
        mode === 'hybrid'
          ? await remoteServerApi.start()
          : await remoteServerApi.start({ bindMode: bindModeFor(mode) })
      if (!result.success) throw new ServiceOperationError(publishError(result.code))
      get().setStatus(result.data)
      await seedProjects()
    }
    const stop = async () => {
      const result = await remoteServerApi.stop()
      if (!result.success) throw new ServiceOperationError('远程服务停止失败，请重试')
      get().setStatus(result.data)
    }

    return {
      status: null,
      restoreError: null,
      serviceError: null,
      serviceBusy: false,
      publishMode: 'tunnel',
      settings: null,
      settingsError: false,
      savingSettings: false,
      refreshing: false,
      desktopState: null,
      devices: null,
      devicesError: false,
      refreshingDevices: false,
      audit: null,
      tunnel: null,
      tunnelError: false,
      pairing: null,
      pairingBusy: false,
      pairingError: false,
      revokingAll: false,
      setStatus: (status) => {
        if (sameStatus(get().status, status)) return
        const publishMode = status?.publishMode ?? get().publishMode
        if (pairingOrigin(get().status, get().publishMode) !== pairingOrigin(status, publishMode)) {
          get().clearPairing()
        }
        set({ status, publishMode })
      },
      setRestoreError: (restoreError) =>
        set((state) => (state.restoreError === restoreError ? state : { restoreError })),
      refresh: (reason) => {
        const requests: readonly Resource[] = resourcesByReason[reason]
        const applicable = isTauriContext() ? requests : requests.filter((r) => r === 'settings')
        if (applicable.includes('settings')) syncSettingsAdmission()
        if (applicable.length === 1) return load(applicable[0])
        return Promise.all(applicable.map(load)).then(() => {})
      },
      setServiceEnabled: (enabled) =>
        serviceOperation(async () => {
          if (!enabled) {
            await stop()
            return
          }
          const mode = get().publishMode
          if (mode === 'hybrid') {
            const intent = await remoteServerApi.setIntent({ publishMode: 'hybrid' })
            if (!intent.success) throw new ServiceOperationError(publishError(intent.code))
          }
          await start(mode)
        }),
      setPublishMode: (mode) =>
        serviceOperation(async () => {
          const result = await remoteServerApi.setIntent({ publishMode: mode })
          if (!result.success) throw new ServiceOperationError('访问方式切换失败，请重试')
          set({ publishMode: mode })
          if (!get().status?.running) return
          if (get().status?.bindMode !== bindModeFor(mode)) {
            await stop()
            await start(mode)
          }
        }),
      restoreService: () =>
        serviceOperation(async () => {
          const intent = await remoteServerApi.intent()
          if (!intent.success) return
          set({ publishMode: intent.data.publishMode })
          if (!intent.data.wanted) return
          const current = await remoteServerApi.status()
          if (current.success && current.data.running) get().setStatus(current.data)
          else await start(intent.data.publishMode)
        }, true),
      updateSettings: async (patch) => {
        const admission = syncSettingsAdmission()
        const { settings, savingSettings } = get()
        if (!settings?.supported || savingSettings) return
        const keys = Object.keys(patch) as (keyof RemoteDesktopSettingsUpdate)[]
        if (
          keys.length === 0 ||
          keys.some((key) => isOptInKey(key) && typeof settings[key] !== 'boolean')
        )
          return
        const supportsPatch = REMOTE_DESKTOP_OPT_INS.some(
          (key) => typeof settings[key] === 'boolean'
        )
        const update = supportsPatch
          ? patch
          : {
              viewEnabled: settings.viewEnabled,
              controlEnabled: settings.controlEnabled,
              ...patch
            }
        const eventSequence = desktopEventSequence
        pending.delete('settings')
        set({ refreshing: false, savingSettings: true })
        try {
          const next = await remoteDesktopApi.setSettings(update)
          if (!next?.permissions) throw new Error('Missing settings')
          if (admission === syncSettingsAdmission()) {
            set({
              settings: reconcileSavedSettings(
                get().settings,
                next,
                update,
                eventSequence === desktopEventSequence
              ),
              settingsError: false
            })
          }
          log('desktop settings: saved', 'warn')
        } catch (error) {
          if (admission === syncSettingsAdmission() && settingsAccessDenied(error)) {
            set({ settings: null, settingsError: true })
          }
          log('desktop settings: save failed')
          throw error
        } finally {
          if (admission === syncSettingsAdmission()) {
            set({ savingSettings: false })
            // A raced event means the host snapshot may describe newer state;
            // reconcile it, and surface the failure instead of silently keeping
            // the pre-write values.
            if (eventSequence !== desktopEventSequence) await get().refresh('settings')
          }
        }
      },
      invalidateDevices: () => {
        pending.delete('devices')
        return get().refresh('devices')
      },
      setTunnel: (tunnel) => {
        pending.delete('tunnel')
        set({ tunnel, tunnelError: false })
      },
      clearPairing: () => {
        pairingRevision += 1
        clearTimeout(pairingExpiry)
        if (get().pairing || get().pairingError) set({ pairing: null, pairingError: false })
      },
      issuePairing: () => {
        if (pairingRequest) return pairingRequest
        const { status, publishMode, serviceBusy, revokingAll } = get()
        const origin = pairingOrigin(status, publishMode)
        if (!isTauriContext() || !origin || serviceBusy || revokingAll) return Promise.resolve()
        get().clearPairing()
        const revision = pairingRevision
        set({ pairingBusy: true })
        pairingRequest = remoteDevicesApi
          .pairingCode()
          .then((next) => {
            if (revision !== pairingRevision) return
            const lifetime = next.expiresAt * 1000 - Date.now()
            if (!next.code || lifetime <= 0 || !Number.isFinite(lifetime))
              throw new Error('Expired code')
            set({ pairing: { ...next, origin } })
            pairingExpiry = setTimeout(() => get().clearPairing(), lifetime)
          })
          .catch(() => {
            if (revision !== pairingRevision) return
            set({ pairingError: true })
            log('pairing code: unavailable')
          })
          .finally(() => {
            pairingRequest = undefined
            set({ pairingBusy: false })
          })
        return pairingRequest
      },
      revokeAll: async () => {
        if (!isTauriContext() || get().revokingAll) return
        set({ revokingAll: true, refreshingDevices: false })
        get().clearPairing()
        pending.delete('devices')
        try {
          // Ensure an already-issued request cannot land after the revocation.
          await pairingRequest
          await remoteDevicesApi.disconnectAll()
        } finally {
          set({ revokingAll: false })
          await get().invalidateDevices()
        }
      },
      retainDesktopListener: () => {
        if (!isTauriContext()) return () => {}
        listenerUsers += 1
        subscribeDesktopState()
        let released = false
        return () => {
          if (released) return
          released = true
          listenerUsers -= 1
          if (listenerUsers !== 0) return
          // React StrictMode releases and re-retains the root synchronously.
          queueMicrotask(() => {
            if (listenerUsers !== 0) return
            if (disposeListener) {
              disposeListener()
              disposeListener = undefined
              listenerActive = false
            }
            resetDesktopListener()
          })
        }
      }
    }
  })
}

/** Ephemeral only. In particular, this store must never use persist middleware. */
export const useRemoteAccessModel = createRemoteAccessModel()
