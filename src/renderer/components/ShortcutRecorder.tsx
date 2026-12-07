import { RotateCcw, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { beginShortcutCapture, endShortcutCapture } from '@/lib/shortcut-capture'
import {
  findConflictingShortcut,
  findReservedShortcut,
  formatKeyForDisplay,
  normalizeKeyEvent,
  type ReservedShortcutId,
  type ShortcutConflict
} from '@/stores/keyboard-shortcuts-store'
import type { KeyboardShortcut, KeyboardShortcutsConfig } from '@/types/settings'

interface ShortcutRecorderProps {
  shortcut: KeyboardShortcut
  allShortcuts: KeyboardShortcutsConfig
  onUpdate: (id: string, customKey: string) => void
  onReset: (id: string) => void
  variant?: 'default' | 'compact'
  /** Conflicts of the saved key, from `detectShortcutConflicts`. */
  conflicts?: ShortcutConflict[]
}

// Canonical shortcut categories, shared with the settings type. Kept locally so
// this component compiles whether or not `KeyboardShortcut.category` exists.
export const SHORTCUT_CATEGORIES = [
  'terminal',
  'panes',
  'workspace',
  'navigation',
  'editor',
  'worktree',
  'appearance',
  'plugins'
] as const

export type ShortcutCategoryId = (typeof SHORTCUT_CATEGORIES)[number]

const CATEGORY_BY_ID: Record<string, ShortcutCategoryId> = {
  // terminal
  newTerminal: 'terminal',
  agentLauncher: 'terminal',
  launchAgent: 'terminal',
  newBrowserTab: 'terminal',
  closeTab: 'terminal',
  nextTerminal: 'terminal',
  prevTerminal: 'terminal',
  terminalSwitcher: 'terminal',
  lastTerminal: 'terminal',
  toggleTerminalList: 'terminal',
  terminalSearch: 'terminal',
  commandHistory: 'terminal',
  clearTerminal: 'terminal',
  recoverTerminals: 'terminal',
  reloadAndRecover: 'terminal',
  toggleTerminalChatView: 'terminal',
  toggleFloatingTerminal: 'terminal',
  // panes
  splitRight: 'panes',
  splitDown: 'panes',
  focusPaneLeft: 'panes',
  focusPaneRight: 'panes',
  focusPaneUp: 'panes',
  focusPaneDown: 'panes',
  focusPaneNext: 'panes',
  focusPanePrev: 'panes',
  togglePaneZoom: 'panes',
  equalizePaneSizes: 'panes',
  resizePaneLeft: 'panes',
  resizePaneRight: 'panes',
  resizePaneUp: 'panes',
  resizePaneDown: 'panes',
  // workspace
  commandPalette: 'workspace',
  commandPaletteAlt: 'workspace',
  newProject: 'workspace',
  saveSnapshot: 'workspace',
  openProjectSettings: 'workspace',
  openAppPreferences: 'workspace',
  openShortcutMenu: 'workspace',
  sidebarToggle: 'workspace',
  toggleFileExplorer: 'workspace',
  toggleCliSessionPanel: 'workspace',
  openPortsPanel: 'workspace',
  openAgentStatusDrawer: 'workspace',
  // navigation
  jumpToNextAttention: 'navigation',
  openWorkspace: 'navigation',
  openConversations: 'navigation',
  openTerminalBoard: 'navigation',
  openQuickTerminals: 'navigation',
  openPlugins: 'navigation',
  openSnapshots: 'navigation',
  openScheduledTasks: 'navigation',
  openSkills: 'navigation',
  openMcp: 'navigation',
  openAiChannels: 'navigation',
  // editor
  saveFile: 'editor',
  fileExplorerRename: 'editor',
  fileExplorerDelete: 'editor',
  // worktree
  worktreeCreate: 'worktree',
  worktreeSwitchNext: 'worktree',
  worktreeSwitchPrev: 'worktree',
  worktreeOpenTerminal: 'worktree',
  worktreeMergeToMain: 'worktree',
  worktreeSyncMain: 'worktree',
  worktreeArchive: 'worktree',
  worktreeSwitchRoot: 'worktree',
  // appearance
  colorThemePicker: 'appearance',
  zoomIn: 'appearance',
  zoomOut: 'appearance',
  zoomReset: 'appearance'
}

function isShortcutCategory(value: unknown): value is ShortcutCategoryId {
  return typeof value === 'string' && (SHORTCUT_CATEGORIES as readonly string[]).includes(value)
}

/** Category for a shortcut id when the config carries no explicit category. */
export function inferShortcutCategory(id?: string): ShortcutCategoryId {
  if (typeof id !== 'string' || id.length === 0) return 'workspace'
  if (id.startsWith('plugin:')) return 'plugins'
  return CATEGORY_BY_ID[id] ?? 'workspace'
}

/**
 * Category of a shortcut: the explicit `category` field once the settings type
 * provides it, otherwise inferred from the id.
 */
export function shortcutCategory(shortcut?: KeyboardShortcut | null): ShortcutCategoryId {
  if (!shortcut) return 'workspace'
  const declared = (shortcut as { category?: unknown }).category
  return isShortcutCategory(declared) ? declared : inferShortcutCategory(shortcut.id)
}

export function ShortcutRecorder({
  shortcut,
  allShortcuts,
  onUpdate,
  onReset,
  variant = 'default',
  conflicts = []
}: ShortcutRecorderProps): React.JSX.Element {
  const { t } = useTranslation('shell')
  const [isRecording, setIsRecording] = useState(false)
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [conflict, setConflict] = useState<KeyboardShortcut | null>(null)
  const [reservedConflict, setReservedConflict] = useState<ReservedShortcutId | null>(null)
  const inputRef = useRef<HTMLDivElement>(null)

  const activeKey = shortcut.customKey ?? shortcut.defaultKey
  const isCustomized = shortcut.customKey !== undefined
  const displayKey = pendingKey ?? activeKey
  const shortcutLabel = t(`shortcuts.items.${shortcut.id}.label`, {
    defaultValue: shortcut.label
  })
  const shortcutDescription = t(`shortcuts.items.${shortcut.id}.description`, {
    defaultValue: shortcut.description
  })
  const keyLabel = displayKey ? formatKeyForDisplay(displayKey) : t('shortcuts.unbound')
  const conflictMessage = (item: ShortcutConflict) =>
    item.kind === 'duplicate'
      ? t('shortcuts.conflict', {
          label: t(`shortcuts.items.${item.otherId}.label`, {
            defaultValue: allShortcuts[item.otherId]?.label ?? item.otherId
          })
        })
      : t('shortcuts.reservedConflict', { label: t(`shortcuts.reserved.${item.reservedId}`) })
  // While recording, the pending key's conflicts replace the saved key's.
  const savedConflictMessages = isRecording && pendingKey ? [] : conflicts.map(conflictMessage)
  const pendingConflictMessage = conflict
    ? conflictMessage({ kind: 'duplicate', otherId: conflict.id })
    : reservedConflict
      ? conflictMessage({ kind: 'reserved', reservedId: reservedConflict })
      : null

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()

      // Check for escape to cancel before normalizing so Esc is never recorded.
      if (e.key === 'Escape') {
        setIsRecording(false)
        setPendingKey(null)
        setConflict(null)
        setReservedConflict(null)
        return
      }

      const normalized = normalizeKeyEvent(e)

      // Ignore if only modifiers pressed
      if (
        !normalized ||
        normalized.split('+').every((p) => ['ctrl', 'cmd', 'meta', 'alt', 'shift'].includes(p))
      ) {
        return
      }

      setPendingKey(normalized)

      // Check for conflicts
      const conflicting = findConflictingShortcut(allShortcuts, normalized, shortcut.id)
      const reserved = findReservedShortcut(normalized)
      setConflict(conflicting ?? null)
      setReservedConflict(reserved ?? null)

      if (!conflicting && !reserved) {
        onUpdate(shortcut.id, normalized)
        setIsRecording(false)
        setPendingKey(null)
      }
    },
    [allShortcuts, onUpdate, shortcut.id]
  )

  const handleBlur = useCallback(() => {
    window.removeEventListener('keydown', handleKeyDown, { capture: true })
    setIsRecording(false)
    setPendingKey(null)
    setConflict(null)
    setReservedConflict(null)
  }, [handleKeyDown])

  const handleClick = useCallback(() => {
    if (!isRecording) {
      setIsRecording(true)
      setPendingKey(null)
      setConflict(null)
      setReservedConflict(null)
    }
  }, [isRecording])

  const handleConfirmWithConflict = useCallback(() => {
    if (pendingKey) {
      onUpdate(shortcut.id, pendingKey)
    }
    setIsRecording(false)
    setPendingKey(null)
    setConflict(null)
    setReservedConflict(null)
  }, [pendingKey, onUpdate, shortcut.id])

  const handleReset = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      onReset(shortcut.id)
    },
    [onReset, shortcut.id]
  )

  const handleUnbind = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      setIsRecording(false)
      setPendingKey(null)
      setConflict(null)
      setReservedConflict(null)
      onUpdate(shortcut.id, '')
    },
    [onUpdate, shortcut.id]
  )

  const handleKeyboardActivate = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!isRecording && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault()
        handleClick()
      }
    },
    [handleClick, isRecording]
  )

  // Suspend the native app menu while recording so its accelerators (e.g. ⌘W,
  // ⌘R, ⌘C) stop intercepting keys before they reach the webview, letting the
  // user record any combination. Keyed only on `isRecording` so a change in
  // `handleKeyDown`'s identity does not churn the menu mid-recording.
  useEffect(() => {
    if (!isRecording) return
    void beginShortcutCapture()
    return () => {
      void endShortcutCapture()
    }
  }, [isRecording])

  // Attach the capture-phase keydown listener while recording. Re-binds when
  // `handleKeyDown` changes identity (e.g. after the shortcut map updates).
  useEffect(() => {
    if (isRecording && inputRef.current) {
      inputRef.current.focus()
      window.addEventListener('keydown', handleKeyDown, { capture: true })
      return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
    }
  }, [isRecording, handleKeyDown])

  if (variant === 'compact') {
    return (
      <div className="rounded-md px-2 py-1.5 hover:bg-secondary/40">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-secondary-foreground">
              {shortcutLabel}
            </div>
            <div className="truncate text-2xs text-muted-foreground">{shortcutDescription}</div>
          </div>

          {isCustomized && (
            <button
              type="button"
              onClick={handleReset}
              className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              title={t('shortcuts.reset')}
              aria-label={t('shortcuts.resetAria', { label: shortcutLabel })}
            >
              <RotateCcw size={13} />
            </button>
          )}

          {activeKey.length > 0 && (
            <button
              type="button"
              onClick={handleUnbind}
              className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              title={t('shortcuts.unbind')}
              aria-label={t('shortcuts.unbindAria', { label: shortcutLabel })}
            >
              <X size={13} />
            </button>
          )}

          <div
            ref={inputRef}
            tabIndex={0}
            role="button"
            data-shortcut-recorder="true"
            aria-label={t('shortcuts.recordAria', { label: shortcutLabel })}
            onClick={handleClick}
            onBlur={handleBlur}
            onKeyDown={handleKeyboardActivate}
            className={`
              min-w-[88px] shrink-0 rounded-md border px-2 py-1 text-center font-mono text-2xs transition-colors cursor-pointer
              ${
                isRecording
                  ? 'border-primary bg-primary/10 ring-2 ring-primary/30'
                  : 'border-border bg-secondary/50 hover:bg-secondary'
              }
              ${conflict || reservedConflict ? 'border-destructive' : savedConflictMessages.length > 0 ? 'border-warning' : ''}
              ${isCustomized ? 'text-primary' : 'text-foreground'}
            `}
          >
            {isRecording && !pendingKey ? (
              <span className="text-muted-foreground">{t('shortcuts.pressKeys')}</span>
            ) : (
              keyLabel
            )}
          </div>
        </div>

        {savedConflictMessages.map((message) => (
          <div key={message} className="mt-1 text-2xs text-warning">
            {message}
          </div>
        ))}

        {pendingConflictMessage && (
          <div className="mt-1 text-2xs text-destructive">
            {pendingConflictMessage}{' '}
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleConfirmWithConflict}
              className="underline hover:no-underline"
            >
              {t('shortcuts.useAnyway')}
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="flex items-center gap-2">
      <div className="flex-1">
        <div className="flex items-center justify-between mb-1">
          <span className="text-sm font-medium text-secondary-foreground">{shortcutLabel}</span>
          {isCustomized && (
            <button
              type="button"
              onClick={handleReset}
              className="p-1 hover:bg-secondary rounded text-muted-foreground hover:text-foreground transition-colors"
              title={t('shortcuts.reset')}
              aria-label={t('shortcuts.resetAria', { label: shortcutLabel })}
            >
              <RotateCcw size={14} />
            </button>
          )}
        </div>
        <p className="text-xs text-muted-foreground mb-2">{shortcutDescription}</p>

        <div className="flex items-center gap-1.5">
          <div
            ref={inputRef}
            tabIndex={0}
            role="button"
            data-shortcut-recorder="true"
            aria-label={t('shortcuts.recordAria', { label: shortcutLabel })}
            onClick={handleClick}
            onBlur={handleBlur}
            onKeyDown={handleKeyboardActivate}
            className={`
              min-w-0 flex-1 rounded-md border px-3 py-2 text-sm font-mono cursor-pointer transition-colors
              ${
                isRecording
                  ? 'border-primary bg-primary/10 ring-2 ring-primary/30'
                  : 'border-border bg-secondary/50 hover:bg-secondary'
              }
              ${conflict || reservedConflict ? 'border-destructive' : savedConflictMessages.length > 0 ? 'border-warning' : ''}
              ${isCustomized ? 'text-primary' : 'text-foreground'}
            `}
          >
            {isRecording && !pendingKey ? (
              <span className="text-muted-foreground">{t('shortcuts.pressKeys')}</span>
            ) : (
              keyLabel
            )}
          </div>

          {activeKey.length > 0 && (
            <button
              type="button"
              onClick={handleUnbind}
              className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              title={t('shortcuts.unbind')}
              aria-label={t('shortcuts.unbindAria', { label: shortcutLabel })}
            >
              <X size={14} />
            </button>
          )}
        </div>

        {savedConflictMessages.map((message) => (
          <div key={message} className="mt-2 text-xs text-warning">
            {message}
          </div>
        ))}

        {pendingConflictMessage && (
          <div className="mt-2 text-xs text-destructive">
            {pendingConflictMessage}{' '}
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleConfirmWithConflict}
              className="underline hover:no-underline"
            >
              {t('shortcuts.useAnyway')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
