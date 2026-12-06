import { beforeEach, describe, expect, it } from 'vitest'
import {
  BUILTIN_OPEN_IN_APPS,
  MAX_CUSTOM_OPEN_IN_APPS,
  OPEN_IN_APPS_STORAGE_KEY,
  useOpenInAppsStore
} from './open-in-apps-store'

describe('open-in-apps-store', () => {
  beforeEach(() => {
    localStorage.clear()
    useOpenInAppsStore.getState().reset()
  })

  it('ships Finder, Cursor, VS Code, Zed, Ghostty, and iTerm as built-ins', () => {
    const ids = BUILTIN_OPEN_IN_APPS.map((a) => a.id)
    expect(ids).toEqual(['finder', 'cursor', 'vscode', 'zed', 'ghostty', 'iterm'])
    expect(useOpenInAppsStore.getState().getVisibleApps()).toHaveLength(6)
  })

  it('toggles built-in apps and filters by installed status & kind', () => {
    const store = useOpenInAppsStore.getState()
    store.toggleBuiltinApp('iterm', false)
    store.setInstalledApps({ ghostty: false, cursor: true, vscode: true })

    const visibleEditors = useOpenInAppsStore
      .getState()
      .getVisibleApps({ onlyInstalled: true, kind: 'editor' })
    expect(visibleEditors.map((a) => a.id)).toEqual(['cursor', 'vscode', 'zed'])

    const visibleTerminals = useOpenInAppsStore
      .getState()
      .getVisibleApps({ onlyInstalled: true, kind: 'terminal' })
    expect(visibleTerminals).toEqual([])
  })

  it('supports up to 8 custom apps and rejects the 9th or invalid entries', () => {
    const store = useOpenInAppsStore.getState()
    expect(store.addCustomApp({ name: '', command: 'subl' }).ok).toBe(false)
    expect(store.addCustomApp({ name: 'Sublime', command: '   ' }).ok).toBe(false)

    const addedIds: string[] = []
    for (let i = 0; i < MAX_CUSTOM_OPEN_IN_APPS; i += 1) {
      const res = useOpenInAppsStore
        .getState()
        .addCustomApp({ name: `App ${i + 1}`, command: `app-${i + 1}`, kind: 'editor' })
      expect(res.ok).toBe(true)
      if (res.ok) addedIds.push(res.app.id)
    }

    const ninth = useOpenInAppsStore
      .getState()
      .addCustomApp({ name: 'Overflow', command: 'overflow' })
    expect(ninth.ok).toBe(false)

    // Update, set as default, then remove — default falls back cleanly
    useOpenInAppsStore.getState().updateCustomApp(addedIds[0], { name: 'Renamed App' })
    useOpenInAppsStore.getState().setDefaultApp(addedIds[0])
    expect(useOpenInAppsStore.getState().defaultAppId).toBe(addedIds[0])

    useOpenInAppsStore.getState().removeCustomApp(addedIds[0])
    expect(useOpenInAppsStore.getState().customApps).toHaveLength(MAX_CUSTOM_OPEN_IN_APPS - 1)
    expect(useOpenInAppsStore.getState().defaultAppId).toBe('cursor')
  })

  it('persists terminal link click and middle-click behavior preferences', () => {
    const store = useOpenInAppsStore.getState()
    expect(store.terminalLinkPrefs).toMatchObject({
      leftClickUrl: 'popover',
      middleClickUrl: 'open-in-system-browser',
      leftClickFile: 'open-in-editor',
      cmdShiftClickOpensSystem: true
    })

    store.updateTerminalLinkPrefs({
      leftClickUrl: 'open-in-app-browser',
      middleClickUrl: 'copy',
      cmdShiftClickOpensSystem: false
    })

    const next = useOpenInAppsStore.getState().terminalLinkPrefs
    expect(next.leftClickUrl).toBe('open-in-app-browser')
    expect(next.middleClickUrl).toBe('copy')
    expect(next.cmdShiftClickOpensSystem).toBe(false)

    const saved = JSON.parse(localStorage.getItem(OPEN_IN_APPS_STORAGE_KEY) || '{}')
    expect(saved.terminalLinkPrefs.leftClickUrl).toBe('open-in-app-browser')
    expect(saved.terminalLinkPrefs.middleClickUrl).toBe('copy')
  })
})
