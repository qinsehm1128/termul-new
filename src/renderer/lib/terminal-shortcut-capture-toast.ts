import { toast } from 'sonner'
import { i18n } from '@/i18n'
import { isTuiConflictAction } from '@/stores/keyboard-shortcuts-store'

export const TERMINAL_SHORTCUT_CAPTURE_STORAGE_KEY = 'se:terminal-shortcut-capture-seen:v1'
export const TERMINAL_SHORTCUT_CAPTURE_TOAST_DURATION_MS = 20_000

function readSeenActions(): Set<string> {
  try {
    if (typeof localStorage === 'undefined') return new Set()
    const raw = localStorage.getItem(TERMINAL_SHORTCUT_CAPTURE_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((item): item is string => typeof item === 'string'))
  } catch {
    return new Set()
  }
}

function writeSeenActions(seen: ReadonlySet<string>): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(TERMINAL_SHORTCUT_CAPTURE_STORAGE_KEY, JSON.stringify([...seen]))
  } catch {
    // Ignore storage quota/availability failures.
  }
}

export function hasSeenTerminalShortcutCapture(actionId: string): boolean {
  return readSeenActions().has(actionId)
}

export function markTerminalShortcutCaptureSeen(actionId: string): void {
  const seen = readSeenActions()
  if (seen.has(actionId)) return
  seen.add(actionId)
  writeSeenActions(seen)
}

export function resetTerminalShortcutCaptureSeen(): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.removeItem(TERMINAL_SHORTCUT_CAPTURE_STORAGE_KEY)
  } catch {
    // Ignore storage failures.
  }
}

export interface TerminalShortcutCaptureToastParams {
  actionId: string
  shortcutLabel: string
  formattedKey: string
  onOpenShortcutSettings?: () => void
}

/**
 * Show a one-time 20-second guidance toast the first time a TUI-conflicting
 * shortcut is captured while a terminal has focus, with a direct link to
 * Shortcut Settings (`app-first` / `terminal-first`).
 *
 * Returns `true` if the toast was displayed, `false` if already seen or not a
 * TUI-conflicting action.
 */
export function maybeShowTerminalShortcutCaptureToast(
  params: TerminalShortcutCaptureToastParams
): boolean {
  const { actionId, shortcutLabel, formattedKey, onOpenShortcutSettings } = params
  if (!isTuiConflictAction(actionId)) return false
  if (hasSeenTerminalShortcutCapture(actionId)) return false

  markTerminalShortcutCaptureSeen(actionId)

  const localizedLabel = i18n.t(`shortcuts.items.${actionId}.label`, {
    ns: 'shell',
    defaultValue: shortcutLabel
  })

  toast(`${formattedKey} → ${localizedLabel}`, {
    description: i18n.t('shortcuts.captureToastDescription', {
      ns: 'shell',
      defaultValue: 'Captured by Se. Switch to Terminal-first in Shortcuts to pass it to the shell.'
    }),
    duration: TERMINAL_SHORTCUT_CAPTURE_TOAST_DURATION_MS,
    ...(onOpenShortcutSettings
      ? {
          action: {
            label: i18n.t('shortcuts.captureToastAction', {
              ns: 'shell',
              defaultValue: 'Shortcuts'
            }),
            onClick: onOpenShortcutSettings
          }
        }
      : {})
  })

  return true
}
