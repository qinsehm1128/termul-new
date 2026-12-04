import { describe, expect, it } from 'vitest'
import {
  createBoardPrefsStore,
  createPetPrefsStore,
  PET_PREFS_KEY,
  PREFS_KEY
} from '../prefs-store'
import type { SeHostBridge } from '../types'

/**
 * Simulates Se host profile storage with a single namespace-wide `revision`
 * (matching `org.qincode.board.json` in production) and optimistic CAS conflict errors.
 */
function createMockProfileStorage(initial?: { revision?: number; values?: Record<string, unknown> }) {
  let revision = initial?.revision ?? 1
  const values: Record<string, unknown> = structuredClone(initial?.values ?? {})
  const getHooks: Array<() => Promise<void>> = []

  const storage: SeHostBridge['storage'] = {
    async get(req) {
      const hook = getHooks.shift()
      if (hook) await hook()
      return {
        revision,
        value: Object.prototype.hasOwnProperty.call(values, req.key) ? structuredClone(values[req.key]) : null
      }
    },
    async set(req) {
      if (req.expectedRevision !== revision) {
        throw Object.assign(new Error('storage conflict'), { code: 'PLUGIN_STORAGE_CONFLICT' })
      }
      revision += 1
      values[req.key] = structuredClone(req.value)
      return { revision }
    }
  }

  return {
    se: { storage },
    values,
    getRevision: () => revision,
    delayNextGet: () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      getHooks.push(() => gate)
      return release
    }
  }
}

describe('pet & board prefs storage isolation, anti-rollback, and field-level conflict merge', () => {
  it('prevents main window dir/filter writes from rolling back floating pet character selection', async () => {
    const mock = createMockProfileStorage({
      revision: 339,
      values: {
        [PREFS_KEY]: {
          dir: '/Users/qs/project/me/termul',
          filter: 'all',
          todoOpen: false,
          panelTab: 'outline',
          pet: { enabled: true, style: 'mini-mecha', showBubble: true }
        }
      }
    })

    const mainBoard = createBoardPrefsStore(mock.se)
    const mainPet = createPetPrefsStore(mock.se)
    const floatPet = createPetPrefsStore(mock.se)

    // Both windows boot and seamlessly inherit legacy `qin-board.prefs.pet`
    const bootBoard = await mainBoard.load()
    const bootMainPet = await mainPet.load({ legacyPet: bootBoard.legacyPet })
    expect(bootMainPet).toEqual({
      prefs: { enabled: true, style: 'mini-mecha', showBubble: true },
      applied: true,
      migrated: true
    })
    await mainPet.save(bootMainPet.prefs)

    const bootFloatPet = await floatPet.load()
    expect(bootFloatPet.prefs.style).toBe('mini-mecha')

    // User right-clicks floating pet and switches character to `cyber-fox`
    await floatPet.save({ enabled: true, style: 'cyber-fox', showBubble: true })
    expect((mock.values[PET_PREFS_KEY] as any).style).toBe('cyber-fox')

    // User switches directory/filter in main window BEFORE main window has refreshed pet prefs.
    // Main window still holds stale revision -> hits conflict -> retries ONLY `qin-board.prefs`!
    const savedBoard = await mainBoard.savePatch({ dir: '/Users/qs/project/other', filter: 'active' })
    expect(savedBoard?.dir).toBe('/Users/qs/project/other')
    expect(savedBoard?.filter).toBe('active')

    // `qin-board.pet` MUST remain `cyber-fox` (never reverted to `mini-mecha`)
    expect(mock.values[PET_PREFS_KEY]).toEqual({
      enabled: true,
      style: 'cyber-fox',
      showBubble: true
    })
    expect('pet' in (mock.values[PREFS_KEY] as Record<string, unknown>)).toBe(false)

    // Floating window periodic poll still sees `cyber-fox`
    const polled = await floatPet.load()
    expect(polled).toEqual({
      prefs: { enabled: true, style: 'cyber-fox', showBubble: true },
      applied: true,
      migrated: false
    })

    // Main window focus / opening CommanderSettingsDialog syncs latest `cyber-fox`
    const syncedMain = await mainPet.load()
    expect(syncedMain).toEqual({
      prefs: { enabled: true, style: 'cyber-fox', showBubble: true },
      applied: true,
      migrated: false
    })
  })

  it('discards stale concurrent poll reads so a just-selected character is never rolled back', async () => {
    const mock = createMockProfileStorage({
      revision: 10,
      values: {
        [PET_PREFS_KEY]: { enabled: true, style: 'mini-mecha', showBubble: true }
      }
    })
    const floatPet = createPetPrefsStore(mock.se)
    await floatPet.load()

    // Start a slow poll read while storage still has `mini-mecha`
    const releaseSlowPoll = mock.delayNextGet()
    const slowPollPromise = floatPet.load()

    // Before the slow poll resolves, user switches character to `shiba-butler`
    const savePromise = floatPet.save({ enabled: true, style: 'shiba-butler', showBubble: true })
    expect(floatPet.current().style).toBe('shiba-butler')

    // Now the stale poll read returns `mini-mecha` -> MUST be discarded (`applied: false`)
    releaseSlowPoll()
    const staleResult = await slowPollPromise
    expect(staleResult.applied).toBe(false)
    expect(staleResult.prefs.style).toBe('shiba-butler')

    await savePromise
    expect((mock.values[PET_PREFS_KEY] as any).style).toBe('shiba-butler')

    // Rapid sequential style clicks serialize cleanly without out-of-order regression
    await Promise.all([
      floatPet.save({ enabled: true, style: 'pixel-cat', showBubble: true }),
      floatPet.save({ enabled: true, style: 'neon-orb', showBubble: false }),
      floatPet.save({ enabled: true, style: 'cyber-fox', showBubble: true })
    ])
    expect(mock.values[PET_PREFS_KEY]).toEqual({
      enabled: true,
      style: 'cyber-fox',
      showBubble: true
    })
    const after = await floatPet.load()
    expect(after).toEqual({
      prefs: { enabled: true, style: 'cyber-fox', showBubble: true },
      applied: true,
      migrated: false
    })
  })

  it('seamlessly migrates legacy qin-board.prefs.pet even when floating window boots first', async () => {
    const mock = createMockProfileStorage({
      revision: 50,
      values: {
        [PREFS_KEY]: {
          dir: '/repo',
          pet: { enabled: true, style: 'shiba-butler', showBubble: false }
        }
      }
    })
    const floatPet = createPetPrefsStore(mock.se)
    const res = await floatPet.load()
    expect(res).toEqual({
      prefs: { enabled: true, style: 'shiba-butler', showBubble: false },
      applied: true,
      migrated: true
    })
  })

  it('merges only changed fields on qin-board.prefs conflict retry instead of clobbering sibling tabs', async () => {
    const mock = createMockProfileStorage({
      revision: 20,
      values: {
        [PREFS_KEY]: {
          dir: '/repo-initial',
          filter: 'all',
          todoOpen: true,
          panelTab: 'todo',
          panelWidth: 320,
          chatWidth: 'normal'
        }
      }
    })

    const tabA = createBoardPrefsStore(mock.se)
    const tabB = createBoardPrefsStore(mock.se)
    await tabA.load()
    await tabB.load()

    // Tab A updates `filter` and `panelTab` (rev 20 -> 21)
    await tabA.savePatch({ filter: 'active', panelTab: 'files' })
    expect(mock.getRevision()).toBe(21)

    // Tab B updates `dir` and `chatWidth` with stale rev 20 -> conflict -> merges onto rev 21
    const merged = await tabB.savePatch({ dir: '/repo-b', chatWidth: 'full' })
    expect(merged).toMatchObject({
      dir: '/repo-b',
      filter: 'active',
      panelTab: 'files',
      chatWidth: 'full',
      todoOpen: true
    })
    expect(mock.values[PREFS_KEY]).toMatchObject({
      dir: '/repo-b',
      filter: 'active',
      panelTab: 'files',
      chatWidth: 'full'
    })
  })
})
