import type { ITheme } from '@xterm/xterm'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { UI_CONTRAST_MAX } from '@/types/settings'
import { forEachTerminal } from '@/utils/terminal-registry'
import { ansi16FromPalette } from './ansi-palette'
import { applyThemeToTerminal } from './apply-theme-to-terminal'
import {
  DEFAULT_COLOR_THEME_ID,
  getColorThemeDefinition,
  hasColorThemeDefinition
} from './bundled-themes'
import {
  contrastRatio,
  darkenHex,
  hexToHslComponents,
  lightenHex,
  mixHex,
  mixHexWithContrastFloor,
  relativeLuminance
} from './color-utils'
import { deriveSurfaces } from './derive-surfaces'
import { resolveSyntaxColors } from './resolve-syntax'
import {
  COLOR_THEME_CHANGED_EVENT,
  type ColorThemeChangedDetail,
  type ColorThemeDefinition,
  type ThemeAppearance,
  type ThemePalette
} from './types'

let lastAppliedThemeId = DEFAULT_COLOR_THEME_ID

/** Class added to `<html>` during theme swaps so CSS transitions never flash/tear. */
export const THEME_TRANSITION_DISABLED_CLASS = 'theme-transition-disabled'

let pendingTransitionFrame1: number | null = null
let pendingTransitionFrame2: number | null = null
let pendingTransitionTimeout: ReturnType<typeof setTimeout> | null = null

function cancelPendingTransitionRestore(): void {
  if (typeof cancelAnimationFrame === 'function') {
    if (pendingTransitionFrame1 !== null) cancelAnimationFrame(pendingTransitionFrame1)
    if (pendingTransitionFrame2 !== null) cancelAnimationFrame(pendingTransitionFrame2)
  }
  if (pendingTransitionTimeout !== null) clearTimeout(pendingTransitionTimeout)
  pendingTransitionFrame1 = null
  pendingTransitionFrame2 = null
  pendingTransitionTimeout = null
}

function withTransitionsDisabled(apply: () => void): void {
  if (typeof document === 'undefined' || !document.documentElement) {
    apply()
    return
  }
  const root = document.documentElement
  cancelPendingTransitionRestore()
  root.classList.add(THEME_TRANSITION_DISABLED_CLASS)
  try {
    apply()
  } finally {
    const restore = () => {
      pendingTransitionFrame1 = null
      pendingTransitionFrame2 = null
      pendingTransitionTimeout = null
      root.classList.remove(THEME_TRANSITION_DISABLED_CLASS)
    }
    if (typeof requestAnimationFrame === 'function') {
      pendingTransitionFrame1 = requestAnimationFrame(() => {
        pendingTransitionFrame1 = null
        pendingTransitionFrame2 = requestAnimationFrame(restore)
      })
    } else {
      pendingTransitionTimeout = setTimeout(restore, 0)
    }
  }
}

export function getLastAppliedColorThemeId(): string {
  return lastAppliedThemeId
}

function applyDocumentAppearance(appearance: ThemeAppearance): void {
  const root = document.documentElement
  if (appearance === 'light') {
    root.style.colorScheme = 'light'
    root.classList.remove('dark')
  } else {
    root.style.colorScheme = 'dark'
    root.classList.add('dark')
  }
}

/**
 * WCAG contrast floors at both ends of the `uiContrast` slider; values in
 * between interpolate. Secondary tones are the theme ink faded toward the
 * background; a theme whose ink is already soft (One Dark) used to fade below
 * readability, so each fade stops at its floor. `ink: 0` keeps the theme's own
 * ink untouched. The midpoint (7 / 7 / 4.5) is what 0.14.7's "high" was.
 */
const FLOORS_AT_MIN = { ink: 0, secondary: 4.5, muted: 3 }
const FLOORS_AT_MAX = { ink: 14, secondary: 9.5, muted: 6 }

function contrastFloors(contrast: number): typeof FLOORS_AT_MIN {
  const t = Math.min(Math.max(contrast / UI_CONTRAST_MAX, 0), 1)
  const lerp = (key: keyof typeof FLOORS_AT_MIN) =>
    FLOORS_AT_MIN[key] + (FLOORS_AT_MAX[key] - FLOORS_AT_MIN[key]) * t
  return { ink: lerp('ink'), secondary: lerp('secondary'), muted: lerp('muted') }
}

export interface UiTextTones {
  /** Primary UI text. */
  ink: string
  /** Sidebar and secondary-surface text (a light fade of `ink`). */
  secondary: string
  /** Muted labels, hints, counts (a stronger fade). */
  muted: string
  statusBar: string
}

/** Derive the UI text tones of a palette under a contrast level. Terminals keep `palette.ink`. */
export function deriveUiTextTones(
  palette: ThemePalette,
  appearance: ThemeAppearance,
  contrast: number
): UiTextTones {
  const { card, secondary, sidebar } = deriveSurfaces(palette, appearance)
  const floors = contrastFloors(contrast)
  const surfaces = [palette.neutral, sidebar, card, secondary]

  // Raised contrast moves the ink itself away from the background until it
  // clears its floor, in fine steps so the slider moves it smoothly.
  const extreme = appearance === 'light' ? '#000000' : '#ffffff'
  let ink = palette.ink
  for (
    let step = 1;
    step <= 100 && surfaces.some((s) => contrastRatio(ink, s) < floors.ink);
    step++
  ) {
    ink = mixHex(palette.ink, extreme, step / 100)
  }

  const fade = (weight: number, minContrast: number): string =>
    mixHexWithContrastFloor(ink, palette.neutral, weight, surfaces, minContrast)
  return {
    ink,
    secondary: fade(0.35, floors.secondary),
    muted: fade(0.5, floors.muted),
    statusBar: fade(0.45, floors.muted)
  }
}

/**
 * Pick a high-contrast (>= 4.5:1 WCAG AA) ink color for a given surface hex
 * using WCAG relative luminance. The crossover where `#ffffff` and `#000000`
 * yield equal contrast (4.58:1) is `L = sqrt(1.05 * 0.05) - 0.05 ≈ 0.1791`.
 */
export function deriveAccessibleForeground(backgroundHex: string): string {
  const lum = relativeLuminance(backgroundHex)
  if (lum > 0.1791) {
    const tintedDark = darkenHex(backgroundHex, 0.88)
    return contrastRatio(tintedDark, backgroundHex) >= 4.5 ? tintedDark : '#000000'
  }
  const tintedLight = lightenHex(backgroundHex, 0.96)
  return contrastRatio(tintedLight, backgroundHex) >= 4.5 ? tintedLight : '#ffffff'
}

function applyCssVariables(palette: ThemePalette, appearance: ThemeAppearance): void {
  const root = document.documentElement
  const surfaces = deriveSurfaces(palette, appearance)
  const { card, popover, secondary, muted, border, sidebar } = surfaces
  const text = deriveUiTextTones(
    palette,
    appearance,
    useAppSettingsStore.getState().settings.uiContrast
  )
  const primaryForeground = hexToHslComponents(deriveAccessibleForeground(palette.primary))
  const accentForeground = hexToHslComponents(deriveAccessibleForeground(palette.accent))
  const destructiveForeground = hexToHslComponents(deriveAccessibleForeground(palette.error))
  const successForeground = hexToHslComponents(deriveAccessibleForeground(palette.success))
  const warningForeground = hexToHslComponents(deriveAccessibleForeground(palette.warning))

  const vars: Record<string, string> = {
    '--background': hexToHslComponents(palette.neutral),
    '--foreground': hexToHslComponents(text.ink),
    '--card': hexToHslComponents(card),
    '--card-foreground': hexToHslComponents(text.ink),
    '--popover': hexToHslComponents(popover),
    '--popover-foreground': hexToHslComponents(text.ink),
    '--primary': hexToHslComponents(palette.primary),
    '--primary-foreground': primaryForeground,
    '--secondary': hexToHslComponents(secondary),
    '--secondary-foreground': hexToHslComponents(text.secondary),
    '--muted': hexToHslComponents(muted),
    '--muted-foreground': hexToHslComponents(text.muted),
    '--accent': hexToHslComponents(palette.accent),
    '--accent-foreground': accentForeground,
    '--destructive': hexToHslComponents(palette.error),
    '--destructive-foreground': destructiveForeground,
    '--success': hexToHslComponents(palette.success),
    '--success-foreground': successForeground,
    '--connection': hexToHslComponents(palette.info),
    '--warning': hexToHslComponents(palette.warning),
    '--warning-foreground': warningForeground,
    '--border': hexToHslComponents(border),
    '--input': hexToHslComponents(border),
    '--ring': hexToHslComponents(palette.primary),
    '--terminal-bg': hexToHslComponents(palette.neutral),
    '--terminal-fg': hexToHslComponents(palette.ink),
    '--surface-dark': hexToHslComponents(card),
    '--surface-darker': hexToHslComponents(palette.neutral),
    '--status-bar': hexToHslComponents(sidebar),
    '--status-bar-foreground': hexToHslComponents(text.statusBar),
    '--sidebar-background': hexToHslComponents(sidebar),
    '--sidebar-foreground': hexToHslComponents(text.secondary),
    '--sidebar-primary': hexToHslComponents(palette.primary),
    '--sidebar-primary-foreground': primaryForeground,
    '--sidebar-accent': hexToHslComponents(secondary),
    '--sidebar-accent-foreground': hexToHslComponents(text.ink),
    '--sidebar-border': hexToHslComponents(border),
    '--sidebar-ring': hexToHslComponents(palette.primary)
  }

  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value)
  }

  applyDocumentAppearance(appearance)
}

export function paletteToXtermTheme(palette: ThemePalette, appearance: ThemeAppearance): ITheme {
  const isLight = appearance === 'light'
  return {
    background: palette.neutral,
    foreground: palette.ink,
    cursor: palette.ink,
    cursorAccent: palette.neutral,
    selectionBackground: mixHex(palette.primary, palette.neutral, isLight ? 0.25 : 0.35),
    selectionForeground: palette.ink,
    selectionInactiveBackground: isLight
      ? darkenHex(palette.neutral, 0.06)
      : lightenHex(palette.neutral, 0.12),
    ...ansi16FromPalette(palette, appearance)
  }
}

/**
 * Push the *resolved* terminal theme onto every live terminal.
 *
 * Takes no theme argument on purpose. Every path that hands a terminal its
 * theme — this one, `terminal-config.ts`'s `getTerminalOptions`, and
 * `ConnectedTerminal`'s cached-restore branch — reads `getActiveTerminalTheme`,
 * so an already-open terminal and a newly-opened one cannot disagree. A second
 * theme source here is exactly how the split state appears.
 */
function applyTerminalThemes(): void {
  const xtermTheme = getActiveTerminalTheme()
  forEachTerminal((terminal) => {
    applyThemeToTerminal(terminal, xtermTheme)
  })
}

function dispatchThemeChanged(detail: ColorThemeChangedDetail): void {
  window.dispatchEvent(new CustomEvent(COLOR_THEME_CHANGED_EVENT, { detail }))
}

/** Apply theme to document, terminals, and notify editors (instant, no persistence). */
export function applyColorTheme(themeId: string): void {
  const theme = getColorThemeDefinition(themeId)
  const variant = theme.dark
  const syntax = resolveSyntaxColors(theme)

  withTransitionsDisabled(() => {
    applyCssVariables(variant.palette, theme.appearance)
    // Before the terminal pass: `getActiveTerminalTheme` derives from it when the
    // terminal follows the UI theme.
    lastAppliedThemeId = theme.id
    applyTerminalThemes()
    dispatchThemeChanged({ themeId: theme.id, syntax })
  })
}

/**
 * The id the terminals should render, which is not always the UI theme's.
 *
 * `terminalColorTheme` is nullable and `null` means "follow the UI theme". An
 * id that no longer resolves — a custom theme the user deleted — also falls
 * back to the UI theme rather than to `getColorThemeDefinition`'s silent
 * default, which would otherwise strand the terminals on a theme nothing else
 * in the window is using.
 */
export function getActiveTerminalThemeId(): string {
  const override = useAppSettingsStore.getState().settings.terminalColorTheme
  if (override === null || !isKnownColorThemeId(override)) return lastAppliedThemeId
  return override
}

export function getActiveTerminalTheme(): ITheme {
  const theme = getColorThemeDefinition(getActiveTerminalThemeId())
  return paletteToXtermTheme(theme.dark.palette, theme.appearance)
}

export function isKnownColorThemeId(themeId: string): boolean {
  return hasColorThemeDefinition(themeId)
}

/** @internal for tests */
export function resolveThemeForTest(theme: ColorThemeDefinition): {
  syntax: ReturnType<typeof resolveSyntaxColors>
  xterm: ITheme
} {
  return {
    syntax: resolveSyntaxColors(theme),
    xterm: paletteToXtermTheme(theme.dark.palette, theme.appearance)
  }
}
