import {
  BOOKMARKS_FALLBACK_LS_KEY,
  BOOKMARKS_STORAGE_KEY,
  normalizeBookmarksStore,
  pruneBookmarksStore
} from './chat-nav'
import type { BookmarksBySession, SeHostBridge } from './types'

export interface BookmarksPersistence {
  load: () => Promise<BookmarksBySession>
  save: (store: BookmarksBySession, activeSessionId?: string | null) => Promise<BookmarksBySession>
}

function readLocalFallback(): BookmarksBySession {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {}
    const raw = window.localStorage.getItem(BOOKMARKS_FALLBACK_LS_KEY)
    if (!raw) return {}
    return normalizeBookmarksStore(JSON.parse(raw))
  } catch {
    return {}
  }
}

function writeLocalFallback(store: BookmarksBySession): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(BOOKMARKS_FALLBACK_LS_KEY, JSON.stringify(store))
  } catch {
    // quota / private mode
  }
}

function defaultRequestId(): string {
  return `qin-board-bm-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

/**
 * Persists per-session message bookmarks in Se host storage (`scope: 'profile'`)
 * with optimistic revision conflict retry and `localStorage` fallback.
 */
export function createBookmarksPersistence(
  se?: Pick<SeHostBridge, 'storage'> | null,
  makeRequestId: () => string = defaultRequestId
): BookmarksPersistence {
  let revision: number | null = null

  const load = async (): Promise<BookmarksBySession> => {
    const fallback = readLocalFallback()
    if (!se?.storage) return fallback
    try {
      const res = await se.storage.get({
        requestId: makeRequestId(),
        scope: 'profile',
        key: BOOKMARKS_STORAGE_KEY
      })
      if (res && Number.isSafeInteger(res.revision)) {
        revision = res.revision!
      }
      if (res && res.value && typeof res.value === 'object') {
        const normalized = normalizeBookmarksStore(res.value)
        writeLocalFallback(normalized)
        return normalized
      }
      return fallback
    } catch (error) {
      console.warn('qin-board: failed to load bookmarks from host storage', error)
      revision = null
      return fallback
    }
  }

  const save = async (
    store: BookmarksBySession,
    activeSessionId?: string | null
  ): Promise<BookmarksBySession> => {
    const pruned = pruneBookmarksStore(store, activeSessionId)
    writeLocalFallback(pruned)
    if (!se?.storage) return pruned

    const attemptWrite = async (payload: BookmarksBySession, expectedRev: number): Promise<boolean> => {
      const res = await se.storage.set({
        requestId: makeRequestId(),
        scope: 'profile',
        key: BOOKMARKS_STORAGE_KEY,
        value: payload,
        expectedRevision: expectedRev
      })
      if (res && Number.isSafeInteger(res.revision)) {
        revision = res.revision!
      }
      return true
    }

    try {
      if (revision == null) {
        const cur = await se.storage.get({
          requestId: makeRequestId(),
          scope: 'profile',
          key: BOOKMARKS_STORAGE_KEY
        })
        if (cur && Number.isSafeInteger(cur.revision)) revision = cur.revision!
      }
      if (revision == null) return pruned
      await attemptWrite(pruned, revision)
      return pruned
    } catch {
      // Revision conflict from another tab/device: fetch latest, merge active session, retry once.
      try {
        const latest = await se.storage.get({
          requestId: makeRequestId(),
          scope: 'profile',
          key: BOOKMARKS_STORAGE_KEY
        })
        if (!latest || !Number.isSafeInteger(latest.revision)) return pruned
        revision = latest.revision!
        const remote = normalizeBookmarksStore(latest.value)
        const merged: BookmarksBySession = { ...remote }
        if (activeSessionId) {
          if (pruned[activeSessionId]?.length) merged[activeSessionId] = pruned[activeSessionId]
          else delete merged[activeSessionId]
        } else {
          Object.assign(merged, pruned)
        }
        const finalStore = pruneBookmarksStore(merged, activeSessionId)
        await attemptWrite(finalStore, revision)
        writeLocalFallback(finalStore)
        return finalStore
      } catch (retryError) {
        console.warn('qin-board: failed to persist bookmarks after conflict retry', retryError)
        return pruned
      }
    }
  }

  return { load, save }
}
