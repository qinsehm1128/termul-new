import { brandCanonical } from '@shared/brand'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_KEYBOARD_SHORTCUTS,
  type ShortcutCategory,
  TERMINAL_URL_OPEN_MODE_OPTIONS
} from '@/types/settings'
import { resources } from './resources'

type JsonObject = Record<string, unknown>

const CJK_CHAR_RE = /[\u4e00-\u9fff]/

const SHORTCUT_CATEGORIES: readonly ShortcutCategory[] = [
  'terminal',
  'panes',
  'workspace',
  'navigation',
  'editor',
  'worktree',
  'appearance',
  'plugins'
]

type ShortcutItemCatalog = Record<string, { label?: unknown; description?: unknown } | undefined>
type ShortcutCategoryCatalog = Record<string, unknown>

function leafKeys(value: JsonObject, prefix = ''): string[] {
  return Object.entries(value).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      return leafKeys(child as JsonObject, path)
    }
    return [path]
  })
}

describe('translation catalogs', () => {
  it('keeps English and Simplified Chinese namespace key sets aligned', () => {
    for (const namespace of Object.keys(resources.en) as Array<keyof typeof resources.en>) {
      expect(leafKeys(resources['zh-CN'][namespace])).toEqual(leafKeys(resources.en[namespace]))
    }
  })

  /**
   * `AppPreferences` renders the URL-mode dropdown as
   * `tSettings(`options.urlMode.${option.value}`)`. That `t` carries no
   * `defaultValue` and i18next runs with `returnNull: false`, so a key the
   * catalog is missing renders as the key itself — the dropdown would read
   * "options.urlMode.se". Renaming the enum member without renaming the key is
   * therefore silent in every type check and in every other test.
   */
  it('carries a urlMode label for every terminal URL open mode', () => {
    for (const language of Object.keys(resources) as Array<keyof typeof resources>) {
      const labels = (resources[language].settings.options as { urlMode: Record<string, string> })
        .urlMode
      for (const option of TERMINAL_URL_OPEN_MODE_OPTIONS) {
        expect(Object.keys(labels)).toContain(option.value)
      }
      expect(Object.keys(labels).sort()).toEqual(
        TERMINAL_URL_OPEN_MODE_OPTIONS.map((option) => option.value).sort()
      )
    }
  })

  it('keeps the built-in-browser option spelled as the brand seam names it', () => {
    // The union type needs an authored literal, so this member is the one
    // canonical brand value that cannot be read from `brand.ts` at runtime.
    // This is the gate that catches the two drifting apart.
    expect(TERMINAL_URL_OPEN_MODE_OPTIONS.map((option) => option.value)).toContain(
      brandCanonical().urlOpenMode
    )
  })

  it('does not contain empty translations', () => {
    for (const language of Object.values(resources)) {
      for (const namespace of Object.values(language)) {
        for (const key of leafKeys(namespace)) {
          const value = key.split('.').reduce<unknown>((current, part) => {
            return (current as JsonObject)[part]
          }, namespace)
          expect(value).not.toBe('')
        }
      }
    }
  })

  it('covers every DEFAULT_KEYBOARD_SHORTCUTS id with label and description in en and zh-CN', () => {
    const enItems = resources.en.shell.shortcuts.items as ShortcutItemCatalog
    const zhItems = resources['zh-CN'].shell.shortcuts.items as ShortcutItemCatalog
    const missingEn: string[] = []
    const missingZh: string[] = []

    for (const id of Object.keys(DEFAULT_KEYBOARD_SHORTCUTS)) {
      const enEntry = enItems[id]
      if (!enEntry || typeof enEntry.label !== 'string' || enEntry.label.trim().length === 0) {
        missingEn.push(`shortcuts.items.${id}.label`)
      }
      if (
        !enEntry ||
        typeof enEntry.description !== 'string' ||
        enEntry.description.trim().length === 0
      ) {
        missingEn.push(`shortcuts.items.${id}.description`)
      }

      const zhEntry = zhItems[id]
      if (!zhEntry || typeof zhEntry.label !== 'string' || zhEntry.label.trim().length === 0) {
        missingZh.push(`shortcuts.items.${id}.label`)
      }
      if (
        !zhEntry ||
        typeof zhEntry.description !== 'string' ||
        zhEntry.description.trim().length === 0
      ) {
        missingZh.push(`shortcuts.items.${id}.description`)
      }
    }

    expect(missingEn).toEqual([])
    expect(missingZh).toEqual([])
  })

  it('translates every zh-CN shortcut label and description with CJK text', () => {
    const zhItems = resources['zh-CN'].shell.shortcuts.items as ShortcutItemCatalog
    const shortcutIds = new Set([
      ...Object.keys(DEFAULT_KEYBOARD_SHORTCUTS),
      ...Object.keys(zhItems)
    ])
    const untranslated: string[] = []

    for (const id of shortcutIds) {
      const entry = zhItems[id]
      const label = typeof entry?.label === 'string' ? entry.label : ''
      const description = typeof entry?.description === 'string' ? entry.description : ''

      if (!CJK_CHAR_RE.test(label)) {
        untranslated.push(`shortcuts.items.${id}.label=${JSON.stringify(label)}`)
      }
      if (!CJK_CHAR_RE.test(description)) {
        untranslated.push(`shortcuts.items.${id}.description=${JSON.stringify(description)}`)
      }
    }

    expect(untranslated).toEqual([])
  })

  it('defines and translates every shortcut category in en and zh-CN', () => {
    const enCategories = resources.en.shell.shortcuts.categories as ShortcutCategoryCatalog
    const zhCategories = resources['zh-CN'].shell.shortcuts.categories as ShortcutCategoryCatalog

    const categoriesInDefaults = new Set(
      Object.values(DEFAULT_KEYBOARD_SHORTCUTS)
        .map((shortcut) => shortcut.category)
        .filter((category): category is ShortcutCategory => Boolean(category))
    )
    for (const category of categoriesInDefaults) {
      expect(SHORTCUT_CATEGORIES).toContain(category)
    }

    for (const category of SHORTCUT_CATEGORIES) {
      const enValue = enCategories[category]
      const zhValue = zhCategories[category]
      expect(typeof enValue === 'string' && enValue.trim().length > 0).toBe(true)
      expect(typeof zhValue === 'string' && zhValue.trim().length > 0).toBe(true)
      expect(CJK_CHAR_RE.test(String(zhValue ?? ''))).toBe(true)
    }
  })
})
