import { DEFAULT_COMMANDER_CONFIG, normalizeCommanderConfig } from './board-model'
import type { ProactiveP0Ack } from './commander-monitor'
import { DEFAULT_NOTIFICATION_PREFS, normalizeNotificationPrefs } from './notifications'
import { DEFAULT_PET_PREFS, normalizePetPrefs, type PetPrefs } from './pet'
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH, type BoardPrefs, type PanelTab, type SeHostBridge } from './types'

export const PREFS_KEY = 'qin-board.prefs'
export const PET_PREFS_KEY = 'qin-board.pet'
export const PET_ACK_KEY = 'qin-board.pet-ack'

const DEFAULT_PANEL_WIDTH = 320

export type BoardNonPetPrefs = Omit<BoardPrefs, 'pet'>

export function clampBoardPanelWidth(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : DEFAULT_PANEL_WIDTH
  return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, n))
}

export function defaultBoardNonPetPrefs(defaultTodoOpen: boolean): BoardNonPetPrefs {
  return {
    dir: null,
    filter: 'all',
    todoOpen: defaultTodoOpen,
    commander: { ...DEFAULT_COMMANDER_CONFIG },
    commanderId: null,
    notifications: { ...DEFAULT_NOTIFICATION_PREFS },
    panelTab: 'org',
    panelWidth: DEFAULT_PANEL_WIDTH,
    chatWidth: 'normal'
  }
}

export function normalizeBoardNonPetPrefs(raw: unknown, defaultTodoOpen: boolean): BoardNonPetPrefs {
  const fallback = defaultBoardNonPetPrefs(defaultTodoOpen)
  if (!raw || typeof raw !== 'object') return fallback
  const v = raw as Record<string, unknown>
  return {
    dir: typeof v.dir === 'string' || v.dir === null ? (v.dir as string | null) : fallback.dir,
    filter: v.filter === 'active' || v.filter === 'all' ? v.filter : fallback.filter,
    todoOpen: typeof v.todoOpen === 'boolean' ? v.todoOpen : fallback.todoOpen,
    commander: normalizeCommanderConfig(v.commander),
    commanderId: typeof v.commanderId === 'string' && v.commanderId ? v.commanderId : null,
    notifications: normalizeNotificationPrefs(v.notifications),
    panelTab:
      v.panelTab === 'org' ||
      v.panelTab === 'outline' ||
      v.panelTab === 'bookmarks' ||
      v.panelTab === 'todo' ||
      v.panelTab === 'files' ||
      v.panelTab === 'changes'
        ? (v.panelTab as PanelTab)
        : 'org',
    panelWidth: clampBoardPanelWidth(v.panelWidth),
    chatWidth: v.chatWidth === 'wide' || v.chatWidth === 'full' ? v.chatWidth : 'normal'
  }
}

/**
 * Merges a local patch of non-pet board preferences onto the latest stored value
 * during optimistic revision conflict retry, without touching or clobbering unrelated fields.
 */
export function mergeBoardPrefsPatch(
  base: BoardNonPetPrefs,
  patch: Partial<BoardNonPetPrefs>
): BoardNonPetPrefs {
  return {
    ...base,
    ...patch,
    ...(patch.commander ? { commander: { ...base.commander, ...patch.commander } } : {}),
    ...(patch.notifications ? { notifications: { ...base.notifications, ...patch.notifications } } : {})
  }
}

export interface PetPrefsLoadResult {
  prefs: PetPrefs
  /** False when the read was superseded by an in-flight or newer local write (must NOT roll back UI). */
  applied: boolean
  /** True when `qin-board.pet` did not exist yet and values were migrated from legacy `qin-board.prefs.pet`. */
  migrated: boolean
}

export interface PetPrefsStore {
  load: (opts?: { legacyPet?: unknown }) => Promise<PetPrefsLoadResult>
  save: (next: PetPrefs) => Promise<PetPrefs>
  current: () => PetPrefs
}

/**
 * Dedicated persistence store for desktop pet preferences under `PET_PREFS_KEY = 'qin-board.pet'`.
 *
 * Guarantees:
 * - Completely isolated from `qin-board.prefs` writes (`dir`/`filter`/`panelTab` never overwrite `pet`).
 * - Monotonic write generation + serialized writes ensure a slow concurrent poll `load()` can never
 *   roll back a character/bubble change the user just selected.
 * - Seamlessly falls back to legacy `qin-board.prefs.pet` on first load before `qin-board.pet` exists.
 * - Retries once with a refreshed storage revision on `PLUGIN_STORAGE_CONFLICT`.
 */
export function createPetPrefsStore(
  se?: Pick<SeHostBridge, 'storage'> | null,
  makeRequestId: () => string = () => `qin-board-pet-${Date.now()}-${Math.random().toString(16).slice(2)}`
): PetPrefsStore {
  let revision: number | null = null
  let writeGen = 0
  let inFlightWrites = 0
  let latestLocal: PetPrefs = { ...DEFAULT_PET_PREFS }
  let hasLoadedOrWritten = false
  let writeQueue: Promise<void> = Promise.resolve()

  const load = async (opts?: { legacyPet?: unknown }): Promise<PetPrefsLoadResult> => {
    const startGen = writeGen
    if (inFlightWrites > 0 || !se?.storage) {
      return { prefs: { ...latestLocal }, applied: false, migrated: false }
    }

    try {
      const res = await se.storage.get({
        requestId: makeRequestId(),
        scope: 'profile',
        key: PET_PREFS_KEY
      })
      if (writeGen !== startGen || inFlightWrites > 0) {
        return { prefs: { ...latestLocal }, applied: false, migrated: false }
      }
      if (res && Number.isSafeInteger(res.revision)) {
        revision = res.revision!
      }
      if (res && res.value && typeof res.value === 'object') {
        const normalized = normalizePetPrefs(res.value)
        latestLocal = normalized
        hasLoadedOrWritten = true
        return { prefs: { ...normalized }, applied: true, migrated: false }
      }

      // First-time seamless fallback migration from legacy `qin-board.prefs.pet`.
      let legacyCandidate: unknown = opts?.legacyPet
      if (legacyCandidate === undefined) {
        const legacyRes = await se.storage.get({
          requestId: makeRequestId(),
          scope: 'profile',
          key: PREFS_KEY
        })
        if (writeGen !== startGen || inFlightWrites > 0) {
          return { prefs: { ...latestLocal }, applied: false, migrated: false }
        }
        if (legacyRes && Number.isSafeInteger(legacyRes.revision)) {
          revision = legacyRes.revision!
        }
        const raw = legacyRes?.value as Record<string, unknown> | null | undefined
        if (raw && typeof raw === 'object' && raw.pet && typeof raw.pet === 'object') {
          legacyCandidate = raw.pet
        }
      }

      if (legacyCandidate && typeof legacyCandidate === 'object') {
        const migrated = normalizePetPrefs(legacyCandidate)
        latestLocal = migrated
        hasLoadedOrWritten = true
        return { prefs: { ...migrated }, applied: true, migrated: true }
      }

      const firstLoad = !hasLoadedOrWritten
      hasLoadedOrWritten = true
      return { prefs: { ...latestLocal }, applied: firstLoad, migrated: false }
    } catch {
      return { prefs: { ...latestLocal }, applied: false, migrated: false }
    }
  }

  const save = (next: PetPrefs): Promise<PetPrefs> => {
    const normalized = normalizePetPrefs(next)
    writeGen += 1
    inFlightWrites += 1
    latestLocal = normalized
    hasLoadedOrWritten = true

    const run = async (): Promise<PetPrefs> => {
      if (!se?.storage) return { ...normalized }

      const writeWithRev = async (expectedRevision: number) => {
        const res = await se.storage.set({
          requestId: makeRequestId(),
          scope: 'profile',
          key: PET_PREFS_KEY,
          value: {
            enabled: normalized.enabled,
            style: normalized.style,
            showBubble: normalized.showBubble,
            gazeTracking: normalized.gazeTracking
          },
          expectedRevision
        })
        if (res && Number.isSafeInteger(res.revision)) {
          revision = res.revision!
        }
      }

      const fetchRevision = async (): Promise<number | null> => {
        const cur = await se.storage.get({
          requestId: makeRequestId(),
          scope: 'profile',
          key: PET_PREFS_KEY
        })
        if (cur && Number.isSafeInteger(cur.revision)) {
          revision = cur.revision!
          return cur.revision!
        }
        return null
      }

      try {
        const expected = revision ?? (await fetchRevision())
        if (expected == null) return { ...normalized }
        try {
          await writeWithRev(expected)
        } catch {
          // Retry once with refreshed revision (e.g. another key bumped profile revision).
          const refreshed = await fetchRevision()
          if (refreshed != null) {
            await writeWithRev(refreshed)
          }
        }
      } catch {
        // Ignore transient storage errors; latestLocal stays intact in memory.
      }
      return { ...normalized }
    }

    const resultPromise = writeQueue.then(run, run)
    writeQueue = resultPromise.then(
      () => {},
      () => {}
    )
    return resultPromise.finally(() => {
      inFlightWrites = Math.max(0, inFlightWrites - 1)
    })
  }

  return {
    load,
    save,
    current: () => ({ ...latestLocal })
  }
}

export interface BoardPrefsStore {
  load: () => Promise<{ prefs: BoardNonPetPrefs; legacyPet: unknown; loaded: boolean }>
  savePatch: (patch: Partial<BoardNonPetPrefs>) => Promise<BoardNonPetPrefs | null>
  current: () => BoardNonPetPrefs
}

/**
 * Persistence store for non-pet board preferences under `PREFS_KEY = 'qin-board.prefs'`.
 *
 * Writes ONLY non-pet fields and merges ONLY the locally modified patch keys on
 * revision conflict retry so concurrent tabs or pet writes never clobber unrelated fields.
 */
export function createBoardPrefsStore(
  se?: Pick<SeHostBridge, 'storage'> | null,
  opts?: {
    defaultTodoOpen?: boolean
    makeRequestId?: () => string
  }
): BoardPrefsStore {
  const defaultTodoOpen = opts?.defaultTodoOpen ?? true
  const makeRequestId =
    opts?.makeRequestId ?? (() => `qin-board-prefs-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  let revision: number | null = null
  let latest: BoardNonPetPrefs = defaultBoardNonPetPrefs(defaultTodoOpen)
  let writeQueue: Promise<void> = Promise.resolve()

  const load = async (): Promise<{ prefs: BoardNonPetPrefs; legacyPet: unknown; loaded: boolean }> => {
    if (!se?.storage) {
      return { prefs: { ...latest }, legacyPet: null, loaded: false }
    }
    try {
      const res = await se.storage.get({
        requestId: makeRequestId(),
        scope: 'profile',
        key: PREFS_KEY
      })
      if (!res || !Number.isSafeInteger(res.revision)) {
        return { prefs: { ...latest }, legacyPet: null, loaded: false }
      }
      revision = res.revision!
      const raw = res.value as Record<string, unknown> | null | undefined
      if (raw && typeof raw === 'object') {
        latest = normalizeBoardNonPetPrefs(raw, defaultTodoOpen)
        const legacyPet = raw.pet && typeof raw.pet === 'object' ? raw.pet : null
        return { prefs: { ...latest }, legacyPet, loaded: true }
      }
      return { prefs: { ...latest }, legacyPet: null, loaded: false }
    } catch {
      revision = null
      return { prefs: { ...latest }, legacyPet: null, loaded: false }
    }
  }

  const savePatch = (patch: Partial<BoardNonPetPrefs>): Promise<BoardNonPetPrefs | null> => {
    const patchKeys = Object.keys(patch) as Array<keyof BoardNonPetPrefs>
    if (!patchKeys.length) return Promise.resolve({ ...latest })
    latest = mergeBoardPrefsPatch(latest, patch)

    const run = async (): Promise<BoardNonPetPrefs | null> => {
      if (!se?.storage) return { ...latest }

      const writePayload = async (payload: BoardNonPetPrefs, expectedRevision: number) => {
        const res = await se.storage.set({
          requestId: makeRequestId(),
          scope: 'profile',
          key: PREFS_KEY,
          value: {
            dir: payload.dir,
            filter: payload.filter,
            todoOpen: payload.todoOpen,
            commander: payload.commander,
            commanderId: payload.commanderId,
            notifications: payload.notifications,
            panelTab: payload.panelTab,
            panelWidth: payload.panelWidth,
            chatWidth: payload.chatWidth
          },
          expectedRevision
        })
        if (res && Number.isSafeInteger(res.revision)) {
          revision = res.revision!
        }
      }

      try {
        if (revision == null) {
          const cur = await se.storage.get({
            requestId: makeRequestId(),
            scope: 'profile',
            key: PREFS_KEY
          })
          if (!cur || !Number.isSafeInteger(cur.revision)) return null
          revision = cur.revision!
          if (cur.value && typeof cur.value === 'object') {
            latest = mergeBoardPrefsPatch(normalizeBoardNonPetPrefs(cur.value, defaultTodoOpen), patch)
          }
        }
        try {
          await writePayload(latest, revision)
          return { ...latest }
        } catch {
          // Conflict retry: re-read latest stored non-pet prefs and merge ONLY this patch.
          const fresh = await se.storage.get({
            requestId: makeRequestId(),
            scope: 'profile',
            key: PREFS_KEY
          })
          if (!fresh || !Number.isSafeInteger(fresh.revision)) return null
          revision = fresh.revision!
          const freshBase =
            fresh.value && typeof fresh.value === 'object'
              ? normalizeBoardNonPetPrefs(fresh.value, defaultTodoOpen)
              : latest
          const merged = mergeBoardPrefsPatch(freshBase, patch)
          latest = merged
          await writePayload(merged, fresh.revision!)
          return { ...merged }
        }
      } catch {
        return null
      }
    }

    const resultPromise = writeQueue.then(run, run)
    writeQueue = resultPromise.then(
      () => {},
      () => {}
    )
    return resultPromise
  }

  return {
    load,
    savePatch,
    current: () => ({ ...latest })
  }
}

export function normalizeProactiveP0Ack(raw: unknown): ProactiveP0Ack | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const sessionId = typeof r.sessionId === 'string' ? r.sessionId.trim() : ''
  if (!sessionId) return null
  const watermark =
    typeof r.watermark === 'number' && Number.isFinite(r.watermark) ? Math.max(0, Math.floor(r.watermark)) : 0
  const updatedAtMs =
    typeof r.updatedAtMs === 'number' && Number.isFinite(r.updatedAtMs) ? Math.max(0, Math.floor(r.updatedAtMs)) : 0
  return { sessionId, watermark, updatedAtMs }
}

function mergeProactiveP0Ack(base: ProactiveP0Ack | null, incoming: ProactiveP0Ack): ProactiveP0Ack {
  if (!base || base.sessionId !== incoming.sessionId) {
    return { ...incoming }
  }
  return {
    sessionId: incoming.sessionId,
    watermark: Math.max(base.watermark, incoming.watermark),
    updatedAtMs: Math.max(base.updatedAtMs ?? 0, incoming.updatedAtMs ?? 0)
  }
}

export interface PetAckStore {
  load: () => Promise<{ ack: ProactiveP0Ack | null; applied: boolean }>
  save: (next: ProactiveP0Ack) => Promise<ProactiveP0Ack | null>
  current: () => ProactiveP0Ack | null
}

/**
 * Dedicated persistence store for Hub Commander proactive P0 acknowledgment watermarks
 * under `PET_ACK_KEY = 'qin-board.pet-ack'`.
 *
 * Completely isolated from `qin-board.prefs` and `qin-board.pet` so dismissing or
 * syncing P0 reminders across main <-> floating windows never clobbers pet style or board prefs.
 */
export function createPetAckStore(
  se?: Pick<SeHostBridge, 'storage'> | null,
  makeRequestId: () => string = () => `qin-board-ack-${Date.now()}-${Math.random().toString(16).slice(2)}`
): PetAckStore {
  let revision: number | null = null
  let writeGen = 0
  let inFlightWrites = 0
  let latestLocal: ProactiveP0Ack | null = null
  let writeQueue: Promise<void> = Promise.resolve()

  const load = async (): Promise<{ ack: ProactiveP0Ack | null; applied: boolean }> => {
    const startGen = writeGen
    if (inFlightWrites > 0 || !se?.storage) {
      return { ack: latestLocal ? { ...latestLocal } : null, applied: false }
    }
    try {
      const res = await se.storage.get({
        requestId: makeRequestId(),
        scope: 'profile',
        key: PET_ACK_KEY
      })
      if (writeGen !== startGen || inFlightWrites > 0) {
        return { ack: latestLocal ? { ...latestLocal } : null, applied: false }
      }
      if (res && Number.isSafeInteger(res.revision)) {
        revision = res.revision!
      }
      const parsed = normalizeProactiveP0Ack(res?.value)
      if (!parsed) {
        return { ack: latestLocal ? { ...latestLocal } : null, applied: false }
      }
      latestLocal = mergeProactiveP0Ack(latestLocal, parsed)
      return { ack: { ...latestLocal }, applied: true }
    } catch {
      return { ack: latestLocal ? { ...latestLocal } : null, applied: false }
    }
  }

  const save = (next: ProactiveP0Ack): Promise<ProactiveP0Ack | null> => {
    const normalized = normalizeProactiveP0Ack(next)
    if (!normalized) return Promise.resolve(latestLocal ? { ...latestLocal } : null)
    writeGen += 1
    inFlightWrites += 1
    latestLocal = mergeProactiveP0Ack(latestLocal, normalized)
    const target = { ...latestLocal }

    const run = async (): Promise<ProactiveP0Ack | null> => {
      if (!se?.storage) return { ...target }

      const writePayload = async (payload: ProactiveP0Ack, expectedRevision: number) => {
        const res = await se.storage.set({
          requestId: makeRequestId(),
          scope: 'profile',
          key: PET_ACK_KEY,
          value: {
            sessionId: payload.sessionId,
            watermark: payload.watermark,
            updatedAtMs: payload.updatedAtMs ?? Date.now()
          },
          expectedRevision
        })
        if (res && Number.isSafeInteger(res.revision)) {
          revision = res.revision!
        }
      }

      const fetchState = async (): Promise<{ rev: number | null; remote: ProactiveP0Ack | null }> => {
        const cur = await se.storage.get({
          requestId: makeRequestId(),
          scope: 'profile',
          key: PET_ACK_KEY
        })
        const rev = cur && Number.isSafeInteger(cur.revision) ? cur.revision! : null
        if (rev != null) revision = rev
        return { rev, remote: normalizeProactiveP0Ack(cur?.value) }
      }

      try {
        let expected = revision
        let payload = target
        if (expected == null) {
          const cur = await fetchState()
          if (cur.rev == null) return { ...payload }
          expected = cur.rev
          payload = mergeProactiveP0Ack(cur.remote, target)
          latestLocal = payload
        }
        try {
          await writePayload(payload, expected)
        } catch {
          const refreshed = await fetchState()
          if (refreshed.rev != null) {
            payload = mergeProactiveP0Ack(refreshed.remote, target)
            latestLocal = payload
            await writePayload(payload, refreshed.rev)
          }
        }
        return { ...payload }
      } catch {
        return { ...target }
      }
    }

    const resultPromise = writeQueue.then(run, run)
    writeQueue = resultPromise.then(
      () => {},
      () => {}
    )
    return resultPromise.finally(() => {
      inFlightWrites = Math.max(0, inFlightWrites - 1)
    })
  }

  return {
    load,
    save,
    current: () => (latestLocal ? { ...latestLocal } : null)
  }
}
