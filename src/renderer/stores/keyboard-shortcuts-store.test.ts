import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUILTIN_KEYBINDING_SCHEMES, DEFAULT_SCHEME_ID } from '@/lib/keybinding-schemes'
import { isMac as isMacPlatform } from '@/lib/platform'
import {
  DEFAULT_KEYBOARD_SHORTCUTS,
  type ShortcutCategory,
  TERMINAL_SHORTCUT_POLICY_KEY
} from '@/types/settings'
import {
  canShortcutRunInContext,
  detectShortcutConflicts,
  findConflictingShortcut,
  findReservedShortcut,
  formatKeyForDisplay,
  isTuiConflictAction,
  matchesShortcut,
  normalizeKeyEvent,
  shouldAppHandleTerminalShortcut,
  TUI_CONFLICT_ACTIONS,
  useKeyboardShortcutsStore
} from './keyboard-shortcuts-store'

describe('keyboard-shortcuts-store', () => {
  beforeEach(() => {
    // Reset store to initial state before each test
    const defaults: Record<
      string,
      (typeof DEFAULT_KEYBOARD_SHORTCUTS)[keyof typeof DEFAULT_KEYBOARD_SHORTCUTS]
    > = {}
    for (const [key, shortcut] of Object.entries(DEFAULT_KEYBOARD_SHORTCUTS)) {
      defaults[key] = { ...shortcut }
    }
    useKeyboardShortcutsStore.setState({
      shortcuts: defaults,
      isLoaded: false,
      pluginShortcuts: {},
      pluginOverrides: {},
      pluginConflicts: {}
    })
  })

  describe('plugin contributions', () => {
    const binding = (pluginId: string, defaultKey = 'ctrl+alt+shift+y') => ({
      pluginId,
      pluginName: 'Example',
      bindingId: 'run',
      generation: 'g1',
      label: 'Run',
      defaultKey
    })
    it('keeps overrides through unregister, generation reload and scheme changes', () => {
      const store = useKeyboardShortcutsStore.getState()
      store.registerPluginShortcuts('example', 'g1', [binding('example')])
      store.updateShortcut('plugin:example:run', 'ctrl+alt+shift+u')
      store.unregisterPluginShortcuts('example', 'g1')
      expect(useKeyboardShortcutsStore.getState().shortcuts['plugin:example:run']).toBeUndefined()
      store.applyScheme('iterm2')
      store.registerPluginShortcuts('example', 'g2', [{ ...binding('example'), generation: 'g2' }])
      expect(useKeyboardShortcutsStore.getState().shortcuts['plugin:example:run'].customKey).toBe(
        'ctrl+alt+shift+u'
      )
      expect(
        useKeyboardShortcutsStore.getState().pluginShortcuts['plugin:example:run'].generation
      ).toBe('g2')
    })
    it('unbinds builtin and reserved conflicts and resolves plugin ties independently of registration order', () => {
      const store = useKeyboardShortcutsStore.getState()
      store.registerPluginShortcuts('z', 'g1', [binding('z')])
      store.registerPluginShortcuts('a', 'g1', [binding('a')])
      expect(useKeyboardShortcutsStore.getState().shortcuts['plugin:z:run'].customKey).toBe('')
      expect(useKeyboardShortcutsStore.getState().pluginConflicts['plugin:z:run']).toEqual([
        { kind: 'duplicate', otherId: 'plugin:a:run' }
      ])
      store.unregisterPluginShortcuts('a', 'g1')
      expect(
        useKeyboardShortcutsStore.getState().shortcuts['plugin:z:run'].customKey
      ).toBeUndefined()
      store.registerPluginShortcuts('builtin', 'g1', [binding('builtin', 'ctrl+shift+b')])
      expect(
        useKeyboardShortcutsStore.getState().pluginConflicts['plugin:builtin:run']
      ).toContainEqual({ kind: 'duplicate', otherId: 'sidebarToggle' })
      store.registerPluginShortcuts('reserved', 'g1', [binding('reserved', 'ctrl+1')])
      expect(useKeyboardShortcutsStore.getState().shortcuts['plugin:reserved:run'].customKey).toBe(
        ''
      )
      expect(
        useKeyboardShortcutsStore.getState().pluginConflicts['plugin:reserved:run'][0].kind
      ).toBe('reserved')
    })
    it('retains newer generations when stale cleanup arrives', () => {
      const store = useKeyboardShortcutsStore.getState()
      store.registerPluginShortcuts('example', 'g1', [binding('example')])
      store.registerPluginShortcuts('example', 'g2', [{ ...binding('example'), generation: 'g2' }])
      store.unregisterPluginShortcuts('example', 'g1')
      expect(
        useKeyboardShortcutsStore.getState().pluginShortcuts['plugin:example:run'].generation
      ).toBe('g2')
    })
    it('prioritizes plugin custom keys over plugin defaults independent of ids', () => {
      const store = useKeyboardShortcutsStore.getState()
      store.registerPluginShortcuts('a', 'g1', [binding('a')])
      store.registerPluginShortcuts('z', 'g1', [binding('z', 'ctrl+alt+shift+u')])
      store.updateShortcut('plugin:z:run', 'ctrl+alt+shift+y')
      expect(useKeyboardShortcutsStore.getState().shortcuts['plugin:z:run'].customKey).toBe(
        'ctrl+alt+shift+y'
      )
      expect(useKeyboardShortcutsStore.getState().shortcuts['plugin:a:run'].customKey).toBe('')
      expect(useKeyboardShortcutsStore.getState().pluginConflicts['plugin:a:run']).toContainEqual({
        kind: 'duplicate',
        otherId: 'plugin:z:run'
      })
    })
    it('uses ctrl-to-cmd collision semantics on macOS', () => {
      const store = useKeyboardShortcutsStore.getState()
      const key = isMacPlatform ? 'cmd+shift+b' : 'ctrl+shift+b'
      store.registerPluginShortcuts('example', 'g1', [binding('example', key)])
      expect(useKeyboardShortcutsStore.getState().shortcuts['plugin:example:run'].customKey).toBe(
        ''
      )
    })
    it('suppresses conflicting overrides without losing the intended override', () => {
      const store = useKeyboardShortcutsStore.getState()
      store.registerPluginShortcuts('example', 'g1', [binding('example')])
      store.updateShortcut('plugin:example:run', 'ctrl+shift+b')
      expect(useKeyboardShortcutsStore.getState().shortcuts['plugin:example:run'].customKey).toBe(
        ''
      )
      expect(useKeyboardShortcutsStore.getState().pluginOverrides['plugin:example:run']).toBe(
        'ctrl+shift+b'
      )
      store.updateShortcut('sidebarToggle', 'ctrl+alt+shift+o')
      expect(useKeyboardShortcutsStore.getState().shortcuts['plugin:example:run'].customKey).toBe(
        'ctrl+shift+b'
      )
    })
  })

  describe('initial state', () => {
    it('should have all default shortcuts', () => {
      const { shortcuts } = useKeyboardShortcutsStore.getState()
      expect(Object.keys(shortcuts).length).toBe(Object.keys(DEFAULT_KEYBOARD_SHORTCUTS).length)
    })

    it('should include sidebar toggle shortcut defaults', () => {
      const { shortcuts } = useKeyboardShortcutsStore.getState()
      expect(shortcuts.sidebarToggle.defaultKey).toBe('ctrl+shift+b')
      expect(shortcuts.sidebarToggle.customKey).toBeUndefined()
    })

    it('should include color theme picker shortcut defaults', () => {
      const { shortcuts } = useKeyboardShortcutsStore.getState()
      expect(shortcuts.colorThemePicker.defaultKey).toBe('ctrl+alt+t')
      expect(shortcuts.colorThemePicker.customKey).toBeUndefined()
    })

    it('should have commandPalette shortcut with default key', () => {
      const { shortcuts } = useKeyboardShortcutsStore.getState()
      expect(shortcuts.commandPalette.defaultKey).toBe('ctrl+k')
      expect(shortcuts.commandPalette.customKey).toBeUndefined()
    })

    it('should have isLoaded as false initially', () => {
      const { isLoaded } = useKeyboardShortcutsStore.getState()
      expect(isLoaded).toBe(false)
    })
  })

  describe('updateShortcut', () => {
    it('should update customKey for a shortcut', () => {
      const { updateShortcut } = useKeyboardShortcutsStore.getState()

      updateShortcut('commandPalette', 'ctrl+j')

      const { shortcuts } = useKeyboardShortcutsStore.getState()
      expect(shortcuts.commandPalette.customKey).toBe('ctrl+j')
      expect(shortcuts.commandPalette.defaultKey).toBe('ctrl+k') // unchanged
    })

    it('should clear customKey when set to same as default', () => {
      const { updateShortcut } = useKeyboardShortcutsStore.getState()

      // First set a custom key
      updateShortcut('commandPalette', 'ctrl+j')
      expect(useKeyboardShortcutsStore.getState().shortcuts.commandPalette.customKey).toBe('ctrl+j')

      // Then set it back to default
      updateShortcut('commandPalette', 'ctrl+k')
      expect(
        useKeyboardShortcutsStore.getState().shortcuts.commandPalette.customKey
      ).toBeUndefined()
    })

    it('should clear customKey when set to the default with reordered modifiers', () => {
      const { updateShortcut } = useKeyboardShortcutsStore.getState()

      updateShortcut('worktreeCreate', 'ctrl+alt+shift+n')

      expect(
        useKeyboardShortcutsStore.getState().shortcuts.worktreeCreate.customKey
      ).toBeUndefined()
    })

    it('should not affect other shortcuts when updating one', () => {
      const { updateShortcut } = useKeyboardShortcutsStore.getState()

      updateShortcut('commandPalette', 'ctrl+j')

      const { shortcuts } = useKeyboardShortcutsStore.getState()
      expect(shortcuts.terminalSearch.customKey).toBeUndefined()
      expect(shortcuts.terminalSearch.defaultKey).toBe('ctrl+f')
    })
  })

  describe('resetShortcut', () => {
    it('should reset a single shortcut to default', () => {
      const { updateShortcut, resetShortcut } = useKeyboardShortcutsStore.getState()

      // Set custom key
      updateShortcut('commandPalette', 'ctrl+j')
      expect(useKeyboardShortcutsStore.getState().shortcuts.commandPalette.customKey).toBe('ctrl+j')

      // Reset it
      resetShortcut('commandPalette')
      expect(
        useKeyboardShortcutsStore.getState().shortcuts.commandPalette.customKey
      ).toBeUndefined()
    })

    it('should not affect other shortcuts when resetting one', () => {
      const { updateShortcut, resetShortcut } = useKeyboardShortcutsStore.getState()

      // Set custom keys for two shortcuts
      updateShortcut('commandPalette', 'ctrl+j')
      updateShortcut('terminalSearch', 'ctrl+g')

      // Reset only one
      resetShortcut('commandPalette')

      const { shortcuts } = useKeyboardShortcutsStore.getState()
      expect(shortcuts.commandPalette.customKey).toBeUndefined()
      expect(shortcuts.terminalSearch.customKey).toBe('ctrl+g')
    })
  })

  describe('resetAllShortcuts', () => {
    it('should reset all shortcuts to defaults', () => {
      const { updateShortcut, resetAllShortcuts } = useKeyboardShortcutsStore.getState()

      // Set custom keys for multiple shortcuts
      updateShortcut('commandPalette', 'ctrl+j')
      updateShortcut('terminalSearch', 'ctrl+g')
      updateShortcut('newProject', 'ctrl+m')

      // Reset all
      resetAllShortcuts()

      const { shortcuts } = useKeyboardShortcutsStore.getState()
      expect(shortcuts.commandPalette.customKey).toBeUndefined()
      expect(shortcuts.terminalSearch.customKey).toBeUndefined()
      expect(shortcuts.newProject.customKey).toBeUndefined()
    })
  })

  describe('setShortcuts', () => {
    it('should replace all shortcuts and set isLoaded to true', () => {
      const newShortcuts = { ...DEFAULT_KEYBOARD_SHORTCUTS }
      newShortcuts.commandPalette = { ...newShortcuts.commandPalette, customKey: 'ctrl+j' }

      const { setShortcuts } = useKeyboardShortcutsStore.getState()
      setShortcuts(newShortcuts)

      const { shortcuts, isLoaded } = useKeyboardShortcutsStore.getState()
      expect(shortcuts.commandPalette.customKey).toBe('ctrl+j')
      expect(isLoaded).toBe(true)
    })
  })
})

describe('findConflictingShortcut', () => {
  it('should find a conflicting shortcut', () => {
    const shortcuts = { ...DEFAULT_KEYBOARD_SHORTCUTS }

    // Try to set terminalSearch to same key as commandPalette
    const conflict = findConflictingShortcut(shortcuts, 'ctrl+k', 'terminalSearch')
    expect(conflict).toBeDefined()
    expect(conflict?.id).toBe('commandPalette')
  })

  it('should not find conflict for same shortcut', () => {
    const shortcuts = { ...DEFAULT_KEYBOARD_SHORTCUTS }

    // Setting commandPalette to its own key should not conflict
    const conflict = findConflictingShortcut(shortcuts, 'ctrl+k', 'commandPalette')
    expect(conflict).toBeUndefined()
  })

  it('should not find conflict for unique key', () => {
    const shortcuts = { ...DEFAULT_KEYBOARD_SHORTCUTS }

    const conflict = findConflictingShortcut(shortcuts, 'ctrl+m', 'commandPalette')
    expect(conflict).toBeUndefined()
  })

  it('should find conflict with customKey', () => {
    const shortcuts = { ...DEFAULT_KEYBOARD_SHORTCUTS }
    shortcuts.terminalSearch = { ...shortcuts.terminalSearch, customKey: 'ctrl+j' }

    const conflict = findConflictingShortcut(shortcuts, 'ctrl+j', 'commandPalette')
    expect(conflict).toBeDefined()
    expect(conflict?.id).toBe('terminalSearch')
  })

  it('should find conflicts with reordered modifiers', () => {
    const shortcuts = { ...DEFAULT_KEYBOARD_SHORTCUTS }

    const conflict = findConflictingShortcut(shortcuts, 'ctrl+alt+shift+n', 'commandPalette')
    expect(conflict).toBeDefined()
    expect(conflict?.id).toBe('worktreeCreate')
  })
})

describe('normalizeKeyEvent', () => {
  it('should normalize a simple ctrl+key combination', () => {
    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })
    expect(normalizeKeyEvent(event)).toBe('ctrl+k')
  })

  it('should normalize ctrl+shift combination', () => {
    const event = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey: true })
    expect(normalizeKeyEvent(event)).toBe('ctrl+shift+p')
  })

  it('should handle Tab key', () => {
    const event = new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true })
    expect(normalizeKeyEvent(event)).toBe('ctrl+tab')
  })

  it('should handle meta key as cmd', () => {
    // metaKey produces 'cmd' token on all platforms (normalized output)
    const event = new KeyboardEvent('keydown', { key: 'k', metaKey: true })
    const normalized = normalizeKeyEvent(event)
    // On non-macOS (test env), metaKey → 'cmd' (secondary modifier)
    // On macOS, metaKey → 'cmd' (primary modifier)
    expect(normalized).toBe('cmd+k')
  })

  it('should normalize ctrl+alt in persisted shortcut order', () => {
    const event = new KeyboardEvent('keydown', { key: 't', ctrlKey: true, altKey: true })
    expect(normalizeKeyEvent(event)).toBe('ctrl+alt+t')
  })

  it('should normalize ctrl+shift+alt in persisted shortcut order', () => {
    const event = new KeyboardEvent('keydown', {
      key: 'n',
      ctrlKey: true,
      shiftKey: true,
      altKey: true
    })
    expect(normalizeKeyEvent(event)).toBe('ctrl+shift+alt+n')
  })

  it('should emit both cmd and ctrl for a ⌘⌃ combo on macOS', async () => {
    const { isMac: currentIsMac } = await import('@/lib/platform')
    const event = new KeyboardEvent('keydown', { key: 't', ctrlKey: true, metaKey: true })
    if (currentIsMac) {
      // macOS: both modifiers emitted in canonical order (ctrl before cmd).
      expect(normalizeKeyEvent(event)).toBe('ctrl+cmd+t')
    } else {
      // Non-macOS: ctrl takes precedence, cmd is dropped.
      expect(normalizeKeyEvent(event)).toBe('ctrl+t')
    }
  })

  it('should emit a full four-modifier combo on macOS', async () => {
    const { isMac: currentIsMac } = await import('@/lib/platform')
    if (!currentIsMac) return
    const event = new KeyboardEvent('keydown', {
      key: 't',
      ctrlKey: true,
      metaKey: true,
      shiftKey: true,
      altKey: true
    })
    expect(normalizeKeyEvent(event)).toBe('ctrl+cmd+shift+alt+t')
  })
})

describe('formatKeyForDisplay', () => {
  it('should format ctrl+k for display', () => {
    // Platform-dependent, but should contain the key
    const result = formatKeyForDisplay('ctrl+k')
    expect(result).toContain('K')
  })

  it('should format ctrl+shift+p for display', () => {
    const result = formatKeyForDisplay('ctrl+shift+p')
    expect(result).toContain('P')
  })

  it('should handle empty string', () => {
    expect(formatKeyForDisplay('')).toBe('')
  })

  it('should format ctrl+pagedown for display', () => {
    const result = formatKeyForDisplay('ctrl+pagedown')
    expect(result).toContain('PageDown')
  })
})

describe('matchesShortcut', () => {
  it('should match a simple shortcut', () => {
    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })
    expect(matchesShortcut(event, 'ctrl+k')).toBe(true)
  })

  it('should not match different key', () => {
    const event = new KeyboardEvent('keydown', { key: 'j', ctrlKey: true })
    expect(matchesShortcut(event, 'ctrl+k')).toBe(false)
  })

  it('should not match missing modifier', () => {
    const event = new KeyboardEvent('keydown', { key: 'k' })
    expect(matchesShortcut(event, 'ctrl+k')).toBe(false)
  })

  it('should match with shift modifier', () => {
    const event = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey: true })
    expect(matchesShortcut(event, 'ctrl+shift+p')).toBe(true)
  })

  it('should match the color theme picker shortcut', () => {
    const event = new KeyboardEvent('keydown', { key: 't', ctrlKey: true, altKey: true })
    expect(matchesShortcut(event, DEFAULT_KEYBOARD_SHORTCUTS.colorThemePicker.defaultKey)).toBe(
      true
    )
  })

  it('should match ctrl+shift+alt shortcuts using persisted default order', () => {
    const event = new KeyboardEvent('keydown', {
      key: 'n',
      ctrlKey: true,
      shiftKey: true,
      altKey: true
    })
    expect(matchesShortcut(event, DEFAULT_KEYBOARD_SHORTCUTS.worktreeCreate.defaultKey)).toBe(true)
  })

  it('should match cmd+k against ctrl+k on macOS (alias)', async () => {
    const { isMac: currentIsMac } = await import('@/lib/platform')
    if (!currentIsMac) {
      // Non-macOS: cmd+k does NOT alias to ctrl+k
      const event = new KeyboardEvent('keydown', { key: 'k', metaKey: true })
      expect(normalizeKeyEvent(event)).toBe('cmd+k')
      expect(matchesShortcut(event, 'ctrl+k')).toBe(false)
      return
    }
    // macOS: cmd+k should alias to ctrl+k
    const event = new KeyboardEvent('keydown', { key: 'k', metaKey: true })
    expect(normalizeKeyEvent(event)).toBe('cmd+k')
    expect(matchesShortcut(event, 'ctrl+k')).toBe(true)
  })

  it('should reject ctrl+k on macOS (shell passthrough guard)', async () => {
    const { isMac: currentIsMac } = await import('@/lib/platform')
    if (!currentIsMac) {
      // Non-macOS: ctrl+k matches ctrl+k normally
      const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })
      expect(matchesShortcut(event, 'ctrl+k')).toBe(true)
      return
    }
    // macOS: ctrl+k must NOT match — reserved for shell passthrough
    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })
    expect(matchesShortcut(event, 'ctrl+k')).toBe(false)
  })

  it('should match ctrl+k against ctrl+k directly (non-macOS)', async () => {
    const { isMac: currentIsMac } = await import('@/lib/platform')
    if (currentIsMac) return // tested in shell passthrough guard test
    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })
    expect(matchesShortcut(event, 'ctrl+k')).toBe(true)
  })

  it('should match a ⌘⌃ combo exactly without aliasing on macOS', async () => {
    const { isMac: currentIsMac } = await import('@/lib/platform')
    if (!currentIsMac) return
    const event = new KeyboardEvent('keydown', { key: 't', ctrlKey: true, metaKey: true })
    // Exact multi-modifier match succeeds.
    expect(matchesShortcut(event, 'ctrl+cmd+t')).toBe(true)
    // The cross-modifier alias must NOT fire for multi-modifier combos,
    // so it never collapses into a single-modifier binding.
    expect(matchesShortcut(event, 'cmd+t')).toBe(false)
    expect(matchesShortcut(event, 'ctrl+t')).toBe(false)
  })
})

// The macOS branches above are guarded by the runtime `isMac` value, so they
// no-op on non-macOS CI. This block mocks `@/lib/platform` to force macOS and
// re-imports the store, exercising the regression deterministically everywhere.
describe('macOS multi-modifier normalization (platform mocked)', () => {
  let normalizeKeyEvent: typeof import('./keyboard-shortcuts-store').normalizeKeyEvent
  let matchesShortcut: typeof import('./keyboard-shortcuts-store').matchesShortcut
  let formatKeyForDisplay: typeof import('./keyboard-shortcuts-store').formatKeyForDisplay
  let findReservedShortcut: typeof import('./keyboard-shortcuts-store').findReservedShortcut

  beforeAll(async () => {
    vi.resetModules()
    vi.doMock('@/lib/platform', async () => {
      const actual = await vi.importActual<typeof import('@/lib/platform')>('@/lib/platform')
      return { ...actual, isMac: true }
    })
    const mod = await import('./keyboard-shortcuts-store')
    normalizeKeyEvent = mod.normalizeKeyEvent
    matchesShortcut = mod.matchesShortcut
    formatKeyForDisplay = mod.formatKeyForDisplay
    findReservedShortcut = mod.findReservedShortcut
  })

  afterAll(() => {
    vi.doUnmock('@/lib/platform')
    vi.resetModules()
  })

  it('emits both cmd and ctrl for a ⌘⌃ combo', () => {
    const event = new KeyboardEvent('keydown', { key: 't', ctrlKey: true, metaKey: true })
    expect(normalizeKeyEvent(event)).toBe('ctrl+cmd+t')
  })

  it('emits a full four-modifier combo', () => {
    const event = new KeyboardEvent('keydown', {
      key: 't',
      ctrlKey: true,
      metaKey: true,
      shiftKey: true,
      altKey: true
    })
    expect(normalizeKeyEvent(event)).toBe('ctrl+cmd+shift+alt+t')
  })

  it('matches a ⌘⌃ combo exactly without aliasing', () => {
    const event = new KeyboardEvent('keydown', { key: 't', ctrlKey: true, metaKey: true })
    expect(matchesShortcut(event, 'ctrl+cmd+t')).toBe(true)
    // The cross-modifier alias must not fire for multi-modifier combos.
    expect(matchesShortcut(event, 'cmd+t')).toBe(false)
    expect(matchesShortcut(event, 'ctrl+t')).toBe(false)
  })

  it('names an ⌥ combo by its physical key, not the composed character', () => {
    // ⌘⌥T on a US layout reports key '†'; ⌘⇧⌥N reports '˜'.
    const themePicker = new KeyboardEvent('keydown', {
      key: '†',
      code: 'KeyT',
      metaKey: true,
      altKey: true
    })
    expect(normalizeKeyEvent(themePicker)).toBe('cmd+alt+t')
    expect(
      matchesShortcut(themePicker, DEFAULT_KEYBOARD_SHORTCUTS.colorThemePicker.defaultKey)
    ).toBe(true)

    const createWorktree = new KeyboardEvent('keydown', {
      key: '˜',
      code: 'KeyN',
      metaKey: true,
      shiftKey: true,
      altKey: true
    })
    expect(
      matchesShortcut(createWorktree, DEFAULT_KEYBOARD_SHORTCUTS.worktreeCreate.defaultKey)
    ).toBe(true)
  })

  it('names a ⇧ symbol combo by its unshifted key', () => {
    const event = new KeyboardEvent('keydown', {
      key: '}',
      code: 'BracketRight',
      metaKey: true,
      shiftKey: true
    })
    expect(normalizeKeyEvent(event)).toBe('cmd+shift+]')
  })

  it('keeps the layout letter when it is a plain letter', () => {
    // AZERTY: the key labelled A sits where QWERTY has Q.
    const event = new KeyboardEvent('keydown', {
      key: 'A',
      code: 'KeyQ',
      metaKey: true,
      shiftKey: true
    })
    expect(normalizeKeyEvent(event)).toBe('cmd+shift+a')
  })

  it('treats ctrl+x and cmd+x as the same press, and reserves the mac app keys', () => {
    expect(findReservedShortcut('cmd+2')).toBe('projectSwitch')
    expect(findReservedShortcut('cmd+q')).toBe('macQuit')
    expect(findReservedShortcut('ctrl+cmd+2')).toBeUndefined()
  })

  it('shows a lone ctrl modifier as ⌘ because only ⌘ fires it', () => {
    expect(formatKeyForDisplay('ctrl+shift+b')).toBe('⌘⇧B')
    expect(formatKeyForDisplay('ctrl+cmd+t')).toBe('⌃⌘T')
    expect(formatKeyForDisplay('ctrl+shift+arrowup')).toBe('⌘⇧↑')
  })
})

describe('worktree arrow defaults', () => {
  it('match the arrow keys the browser reports', () => {
    // ⌃-only combos stay with the shell on macOS; ⌘ is the mac primary.
    const primary = { metaKey: isMacPlatform, ctrlKey: !isMacPlatform }
    const next = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      code: 'ArrowDown',
      shiftKey: true,
      ...primary
    })
    const prev = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      code: 'ArrowUp',
      shiftKey: true,
      ...primary
    })
    expect(matchesShortcut(next, DEFAULT_KEYBOARD_SHORTCUTS.worktreeSwitchNext.defaultKey)).toBe(
      true
    )
    expect(matchesShortcut(prev, DEFAULT_KEYBOARD_SHORTCUTS.worktreeSwitchPrev.defaultKey)).toBe(
      true
    )
  })
})

describe('keybinding schemes in the store', () => {
  beforeEach(() => {
    useKeyboardShortcutsStore.setState({ schemeId: 'se-default', schemeIssues: [] })
    useKeyboardShortcutsStore.getState().setUserSchemes([], [])
    useKeyboardShortcutsStore.getState().applyScheme('se-default')
    useKeyboardShortcutsStore.getState().resetAllShortcuts()
  })

  it('switches the scheme and keeps keys the user recorded', () => {
    const store = useKeyboardShortcutsStore.getState()
    store.updateShortcut('sidebarToggle', 'cmd+shift+s')
    store.setUserSchemes(
      [{ id: 'user:mine', name: 'Mine', builtin: false, bindings: { splitRight: 'cmd+e' } }],
      []
    )
    useKeyboardShortcutsStore.getState().applyScheme('user:mine')

    const { schemeId, shortcuts } = useKeyboardShortcutsStore.getState()
    expect(schemeId).toBe('user:mine')
    expect(shortcuts.splitRight.defaultKey).toBe('cmd+e')
    expect(shortcuts.sidebarToggle.customKey).toBe('cmd+shift+s')
  })

  it('falls back to the Se scheme for an unknown id', () => {
    useKeyboardShortcutsStore.getState().applyScheme('user:deleted')
    const { schemeId, shortcuts } = useKeyboardShortcutsStore.getState()
    expect(schemeId).toBe('se-default')
    expect(shortcuts.splitRight.defaultKey).toBe(DEFAULT_KEYBOARD_SHORTCUTS.splitRight.defaultKey)
  })

  it('resets every shortcut to the active scheme, not to the Se defaults', () => {
    const store = useKeyboardShortcutsStore.getState()
    store.setUserSchemes(
      [{ id: 'user:mine', name: 'Mine', builtin: false, bindings: { splitRight: 'cmd+e' } }],
      []
    )
    useKeyboardShortcutsStore.getState().applyScheme('user:mine')
    useKeyboardShortcutsStore.getState().updateShortcut('splitRight', 'cmd+y')
    useKeyboardShortcutsStore.getState().resetAllShortcuts()

    const { shortcuts } = useKeyboardShortcutsStore.getState()
    expect(shortcuts.splitRight.defaultKey).toBe('cmd+e')
    expect(shortcuts.splitRight.customKey).toBeUndefined()
  })
})

describe('shortcut conflicts', () => {
  const withKeys = (keys: Record<string, string>) => {
    const config = Object.fromEntries(
      Object.entries(DEFAULT_KEYBOARD_SHORTCUTS).map(([id, shortcut]) => [
        id,
        { ...shortcut, defaultKey: '' }
      ])
    )
    for (const [id, key] of Object.entries(keys)) config[id].defaultKey = key
    return config
  }

  it('flags two global shortcuts on the same key, both ways', () => {
    const conflicts = detectShortcutConflicts(
      withKeys({ splitRight: 'cmd+d', newProject: 'cmd+d' })
    )
    expect(conflicts.splitRight).toEqual([{ kind: 'duplicate', otherId: 'newProject' }])
    expect(conflicts.newProject).toEqual([{ kind: 'duplicate', otherId: 'splitRight' }])
  })

  it('lets different focus scopes share a key', () => {
    const conflicts = detectShortcutConflicts(
      withKeys({ clearTerminal: 'f2', fileExplorerRename: 'f2' })
    )
    expect(conflicts).toEqual({})
  })

  it('flags a scoped shortcut that a global one shadows', () => {
    const conflicts = detectShortcutConflicts(
      withKeys({ clearTerminal: 'cmd+k', commandPalette: 'cmd+k' })
    )
    expect(conflicts.clearTerminal).toEqual([{ kind: 'duplicate', otherId: 'commandPalette' }])
  })

  it('keeps ctrl and cmd apart off macOS', () => {
    if (isMacPlatform) return
    expect(findReservedShortcut('cmd+2')).toBeUndefined()
    expect(findReservedShortcut('cmd+q')).toBeUndefined()
  })

  it('ignores unbound shortcuts', () => {
    expect(detectShortcutConflicts(withKeys({}))).toEqual({})
  })

  it('reserves project switching and the system edit keys', () => {
    const primary = isMacPlatform ? 'cmd' : 'ctrl'
    expect(findReservedShortcut(`${primary}+3`)).toBe('projectSwitch')
    expect(findReservedShortcut('ctrl+3')).toBe('projectSwitch')
    expect(findReservedShortcut(`${primary}+v`)).toBe('systemEdit')
    expect(findReservedShortcut(`${primary}+shift+3`)).toBeUndefined()
    expect(detectShortcutConflicts(withKeys({ splitRight: 'ctrl+1' })).splitRight).toEqual([
      { kind: 'reserved', reservedId: 'projectSwitch' }
    ])
  })

  it('does not report a conflict with a shortcut in another scope while recording', () => {
    const config = withKeys({ fileExplorerRename: 'f2' })
    expect(findConflictingShortcut(config, 'f2', 'clearTerminal')).toBeUndefined()
    expect(findConflictingShortcut(config, 'f2', 'splitRight')?.id).toBe('fileExplorerRename')
  })
})

describe('built-in shortcut defaults and categories', () => {
  const ALL_CATEGORIES: ShortcutCategory[] = [
    'terminal',
    'panes',
    'workspace',
    'navigation',
    'editor',
    'worktree',
    'appearance',
    'plugins'
  ]

  it('binds ⌘T / Ctrl+T to a real New Terminal action', () => {
    const shortcut = DEFAULT_KEYBOARD_SHORTCUTS.newTerminal
    expect(shortcut.defaultKey).toBe('ctrl+t')
    expect(shortcut.label).toBe('New Terminal')
    expect(shortcut.description).toBe('Create a new terminal in the active pane')
    expect(shortcut.category).toBe('terminal')
  })

  it('gives the Agent Launcher its own dedicated ⌘⇧T / Ctrl+Shift+T shortcut', () => {
    const shortcut = DEFAULT_KEYBOARD_SHORTCUTS.agentLauncher
    expect(shortcut.defaultKey).toBe('ctrl+shift+t')
    expect(shortcut.label).toBe('Agent Launcher')
    expect(shortcut.description).toBe('Show or hide the agent launcher in the active pane')
    expect(shortcut.category).toBe('terminal')
  })

  it('gives every built-in shortcut an id, a label, a description and a valid category', () => {
    for (const [id, shortcut] of Object.entries(DEFAULT_KEYBOARD_SHORTCUTS)) {
      expect(shortcut.id).toBe(id)
      expect(shortcut.label.length).toBeGreaterThan(0)
      expect(shortcut.description.length).toBeGreaterThan(0)
      expect(ALL_CATEGORIES).toContain(shortcut.category)
    }
  })

  it('groups the built-in actions into the documented categories', () => {
    const byCategory = (category: ShortcutCategory) =>
      Object.values(DEFAULT_KEYBOARD_SHORTCUTS).filter((shortcut) => shortcut.category === category)

    expect(byCategory('terminal')).toHaveLength(17)
    expect(byCategory('panes')).toHaveLength(14)
    expect(byCategory('workspace')).toHaveLength(12)
    expect(byCategory('navigation')).toHaveLength(11)
    expect(byCategory('editor')).toHaveLength(3)
    expect(byCategory('worktree')).toHaveLength(8)
    expect(byCategory('appearance')).toHaveLength(4)
    // No built-in plugins category yet; plugin-contributed shortcuts leave it unset.
    expect(byCategory('plugins')).toHaveLength(0)
  })
})

describe('terminalShortcutPolicy and new Wave 1C shortcut metadata', () => {
  beforeEach(() => {
    localStorage.clear()
    useKeyboardShortcutsStore.getState().setTerminalShortcutPolicy('app-first')
  })

  it('defaults to app-first and persists switches to terminal-first', () => {
    expect(useKeyboardShortcutsStore.getState().terminalShortcutPolicy).toBe('app-first')
    expect(shouldAppHandleTerminalShortcut('commandHistory', 'app-first')).toBe(true)
    expect(shouldAppHandleTerminalShortcut('commandHistory', 'terminal-first')).toBe(false)
    expect(shouldAppHandleTerminalShortcut('jumpToNextAttention', 'terminal-first')).toBe(true)
    expect(TUI_CONFLICT_ACTIONS.has('commandPalette')).toBe(true)
    expect(isTuiConflictAction('commandPalette')).toBe(true)
    expect(isTuiConflictAction('jumpToNextAttention')).toBe(false)

    useKeyboardShortcutsStore.getState().setTerminalShortcutPolicy('terminal-first')
    expect(useKeyboardShortcutsStore.getState().terminalShortcutPolicy).toBe('terminal-first')
    expect(localStorage.getItem(TERMINAL_SHORTCUT_POLICY_KEY)).toBe('terminal-first')
  })

  it('evaluates allowInTextField and runsInChatPrompt metadata cleanly', () => {
    expect(
      canShortcutRunInContext(DEFAULT_KEYBOARD_SHORTCUTS.jumpToNextAttention, {
        inTextField: true
      })
    ).toBe(true)
    expect(
      canShortcutRunInContext(DEFAULT_KEYBOARD_SHORTCUTS.jumpToNextAttention, {
        inChatPrompt: true
      })
    ).toBe(true)
    expect(
      canShortcutRunInContext(DEFAULT_KEYBOARD_SHORTCUTS.commandHistory, {
        inTextField: true
      })
    ).toBe(false)
    expect(
      canShortcutRunInContext(DEFAULT_KEYBOARD_SHORTCUTS.commandHistory, {
        inChatPrompt: true
      })
    ).toBe(false)
    expect(canShortcutRunInContext(DEFAULT_KEYBOARD_SHORTCUTS.commandHistory, {})).toBe(true)
    expect(canShortcutRunInContext(undefined, {})).toBe(false)
  })

  it('registers all Wave 1C shortcut defaults without losing user overrides across schemes', () => {
    const store = useKeyboardShortcutsStore.getState()
    store.updateShortcut('jumpToNextAttention', 'ctrl+alt+u')
    store.applyScheme('ghostty')
    const shortcuts = useKeyboardShortcutsStore.getState().shortcuts

    expect(shortcuts.jumpToNextAttention.customKey).toBe('ctrl+alt+u')
    expect(shortcuts.toggleTerminalChatView.defaultKey).toMatch(/^(cmd|ctrl)\+shift\+j$/)
    expect(shortcuts.toggleFloatingTerminal.defaultKey).toMatch(/^(cmd|ctrl)\+alt\+a$/)
    expect(shortcuts.equalizePaneSizes.defaultKey).toMatch(/^(cmd|ctrl)\+shift\+0$/)
    expect(shortcuts.openPortsPanel.defaultKey).toMatch(/^(cmd|ctrl)\+shift\+i$/)
    expect(shortcuts.openAgentStatusDrawer.defaultKey).toMatch(/^(cmd|ctrl)\+shift\+a$/)
    expect(shortcuts.resizePaneLeft.defaultKey).toMatch(/^(cmd|ctrl)\+shift\+alt\+arrowleft$/)
    expect(shortcuts.resizePaneRight.defaultKey).toMatch(/^(cmd|ctrl)\+shift\+alt\+arrowright$/)
    expect(shortcuts.resizePaneUp.defaultKey).toMatch(/^(cmd|ctrl)\+shift\+alt\+arrowup$/)
    expect(shortcuts.resizePaneDown.defaultKey).toMatch(/^(cmd|ctrl)\+shift\+alt\+arrowdown$/)

    // Restore default scheme cleanly for subsequent tests
    store.applyScheme(DEFAULT_SCHEME_ID)
    store.resetAllShortcuts()
  })
})

// The built-in defaults must never ship two actions on the same physical press,
// under any bundled keybinding scheme, on either platform. Forcing `isMac` both
// ways exercises the ⌘/Ctrl alias rule everywhere instead of only on macOS CI.
describe('default conflict matrix', () => {
  const SCHEME_IDS = [DEFAULT_SCHEME_ID, 'iterm2', 'ghostty'] as const

  async function conflictsForPlatform(mac: boolean): Promise<Record<string, unknown>> {
    vi.resetModules()
    vi.doMock('@/lib/platform', async () => {
      const actual = await vi.importActual<typeof import('@/lib/platform')>('@/lib/platform')
      return { ...actual, isMac: mac }
    })
    try {
      const schemes = await import('@/lib/keybinding-schemes')
      const store = await import('./keyboard-shortcuts-store')
      const result: Record<string, unknown> = {}
      for (const schemeId of SCHEME_IDS) {
        const shortcuts = schemes.buildSchemeShortcuts(
          schemes.resolveSchemeBindings(schemeId, schemes.BUILTIN_KEYBINDING_SCHEMES, mac),
          {}
        )
        result[schemeId] = store.detectShortcutConflicts(shortcuts)
      }
      return result
    } finally {
      vi.doUnmock('@/lib/platform')
      vi.resetModules()
    }
  }

  it.each([
    true,
    false
  ])('reports zero conflicts on macOS=%s under every bundled scheme', async (mac) => {
    const conflicts = await conflictsForPlatform(mac)
    for (const schemeId of SCHEME_IDS) {
      expect(conflicts[schemeId]).toEqual({})
    }
  })

  it('keeps the built-in schemes message-free for every action they name', () => {
    for (const scheme of BUILTIN_KEYBINDING_SCHEMES) {
      for (const actionId of Object.keys(scheme.bindings)) {
        expect(DEFAULT_KEYBOARD_SHORTCUTS).toHaveProperty(actionId)
      }
    }
  })
})
