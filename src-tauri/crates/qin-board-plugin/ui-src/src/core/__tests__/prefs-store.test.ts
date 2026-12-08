import { describe, expect, it } from 'vitest'
import { buildModel } from '../board-model'
import { createCommanderMonitor } from '../commander-monitor'
import { resolveCommanderPetState } from '../pet'
import {
  createBoardPrefsStore,
  createPetAckStore,
  createPetPrefsStore,
  PET_ACK_KEY,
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
      prefs: { enabled: true, style: 'mini-mecha', showBubble: true, gazeTracking: true },
      applied: true,
      migrated: true
    })
    await mainPet.save(bootMainPet.prefs)

    const bootFloatPet = await floatPet.load()
    expect(bootFloatPet.prefs.style).toBe('mini-mecha')
    expect(bootFloatPet.prefs.gazeTracking).toBe(true)

    // User right-clicks floating pet and switches character to `cyber-fox` and toggles gaze off
    await floatPet.save({ enabled: true, style: 'cyber-fox', showBubble: true, gazeTracking: false })
    expect((mock.values[PET_PREFS_KEY] as any).style).toBe('cyber-fox')
    expect((mock.values[PET_PREFS_KEY] as any).gazeTracking).toBe(false)

    // User switches directory/filter in main window BEFORE main window has refreshed pet prefs.
    // Main window still holds stale revision -> hits conflict -> retries ONLY `qin-board.prefs`!
    const savedBoard = await mainBoard.savePatch({ dir: '/Users/qs/project/other', filter: 'active' })
    expect(savedBoard?.dir).toBe('/Users/qs/project/other')
    expect(savedBoard?.filter).toBe('active')

    // `qin-board.pet` MUST remain `cyber-fox` + `gazeTracking: false` (never reverted to `mini-mecha`)
    expect(mock.values[PET_PREFS_KEY]).toEqual({
      enabled: true,
      style: 'cyber-fox',
      showBubble: true,
      gazeTracking: false
    })
    expect('pet' in (mock.values[PREFS_KEY] as Record<string, unknown>)).toBe(false)

    // Floating window periodic poll still sees `cyber-fox`
    const polled = await floatPet.load()
    expect(polled).toEqual({
      prefs: { enabled: true, style: 'cyber-fox', showBubble: true, gazeTracking: false },
      applied: true,
      migrated: false
    })

    // Main window focus / opening CommanderSettingsDialog syncs latest `cyber-fox`
    const syncedMain = await mainPet.load()
    expect(syncedMain).toEqual({
      prefs: { enabled: true, style: 'cyber-fox', showBubble: true, gazeTracking: false },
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
    const savePromise = floatPet.save({ enabled: true, style: 'shiba-butler', showBubble: true, gazeTracking: true })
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
      floatPet.save({ enabled: true, style: 'pixel-cat', showBubble: true, gazeTracking: true }),
      floatPet.save({ enabled: true, style: 'neon-orb', showBubble: false, gazeTracking: false }),
      floatPet.save({ enabled: true, style: 'cyber-fox', showBubble: true, gazeTracking: true })
    ])
    expect(mock.values[PET_PREFS_KEY]).toEqual({
      enabled: true,
      style: 'cyber-fox',
      showBubble: true,
      gazeTracking: true
    })
    const after = await floatPet.load()
    expect(after).toEqual({
      prefs: { enabled: true, style: 'cyber-fox', showBubble: true, gazeTracking: true },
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
      prefs: { enabled: true, style: 'shiba-butler', showBubble: false, gazeTracking: true },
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

  it('syncs P0 acknowledgment across main and floating windows via independent qin-board.pet-ack without regressing pet style', async () => {
    const mock = createMockProfileStorage({
      revision: 400,
      values: {
        [PET_PREFS_KEY]: { enabled: true, style: 'cyber-fox', showBubble: true },
        [PREFS_KEY]: { dir: '/Users/qs/project/me/termul', filter: 'all' }
      }
    })

    const mainAckStore = createPetAckStore(mock.se)
    const floatAckStore = createPetAckStore(mock.se)
    const floatPetStore = createPetPrefsStore(mock.se)

    // Floating pet loads chosen `cyber-fox` style
    const loadedStyle = await floatPetStore.load()
    expect(loadedStyle.prefs.style).toBe('cyber-fox')

    const cmdCard = buildModel(
      [
        {
          session_id: 'ses-cmd-hub',
          kind: 'root',
          role: 'hub-commander',
          is_commander: true,
          working_dir: '/Users/qs/.qin-code/hub',
          title: 'Hub Commander',
          state: 'idle',
          live: true,
          proactive_unread_p0: 4
        }
      ],
      { filter: 'all' }
    ).commander

    // Main window views Hub Commander chat and acknowledges watermark 4
    const mainMonitor = createCommanderMonitor()
    mainMonitor.onConnectionChange(true)
    mainMonitor.applyBoardCard(cmdCard, 10_000)
    const { ack } = mainMonitor.acknowledgeProactiveP0({ sessionId: 'ses-cmd-hub', nowMs: 10_500 })
    expect(ack).not.toBeNull()
    await mainAckStore.save(ack!)

    // Dedicated `qin-board.pet-ack` holds watermark 4 while `qin-board.pet` stays `cyber-fox`
    expect(mock.values[PET_ACK_KEY]).toMatchObject({ sessionId: 'ses-cmd-hub', watermark: 4 })
    expect(mock.values[PET_PREFS_KEY]).toEqual({ enabled: true, style: 'cyber-fox', showBubble: true })

    // Floating window syncs ack (even before or after applying board card) -> stays idle, NOT alert
    const floatMonitor = createCommanderMonitor()
    floatMonitor.onConnectionChange(true)
    const synced = await floatAckStore.load()
    expect(synced.applied).toBe(true)
    floatMonitor.syncAcknowledgedProactiveP0(synced.ack)
    floatMonitor.applyBoardCard(cmdCard, 12_000)
    expect(resolveCommanderPetState(floatMonitor.snapshot(12_100))).toEqual({
      state: 'idle',
      bubble: null,
      urgent: false
    })

    // Pet style remains `cyber-fox` after cross-window ack sync
    const styleAfterAck = await floatPetStore.load()
    expect(styleAfterAck.prefs.style).toBe('cyber-fox')
  })
})
