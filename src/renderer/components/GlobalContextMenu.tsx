/**
 * Global right-click context menu wrapping the app root.
 *
 * Renders Copy / Cut / Paste / Select All (no Reload / Back / Inspect — those
 * are intentionally excluded per the spec) using the existing Radix primitive
 * (`@/components/ui/context-menu`), plus context-aware link, code, and quote
 * actions when right-clicking a link, code block, or non-editable text
 * selection.
 *
 * P3: the disabled flags + focused element + right-click target metadata are
 * snapshotted synchronously on the capture-phase `contextmenu` event (BEFORE
 * Radix moves focus to the first menu item). `onOpenChange(true)` reads that
 * snapshot. The saved element is re-focused in each item's `onSelect` so
 * `execCommand` + the `text-edit-ops` helpers operate on the element that was
 * actually right-clicked.
 *
 * P8: Copy works on any selection (including readonly inputs); Cut/Paste/
 * Select All are gated on a MUTABLE editable (not readOnly, not disabled).
 * P9: Select All is disabled when no mutable editable is focused (no
 * document-wide selectAll fallback).
 */

import { AppWindow, Code2, Copy, FileCode2, FolderOpen, Globe, Quote } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { copyText } from '@/lib/copy-text'
import {
  executeLinkAction,
  extractLinksFromText,
  getRevealInFileManagerLabel,
  parseLinkTarget,
  type ResolvedLinkTarget
} from '@/lib/link-actions'
import { isMac } from '@/lib/platform'
import { isTauriContext } from '@/lib/tauri-runtime'
import {
  copySelection,
  cutSelection,
  pasteIntoFocused,
  selectAllFocused
} from '@/lib/text-edit-ops'

// Platform-aware shortcut modifier for display labels (⌘ on macOS, Ctrl elsewhere).
const SHORTCUT_MOD = isMac ? '⌘' : 'Ctrl'

interface GlobalContextMenuState {
  hasSelection: boolean
  selectedText: string
  isMutableEditableFocused: boolean
  focusedEditable: HTMLElement | null
  detectedLink: ResolvedLinkTarget | null
  codeBlockText: string | null
}

const CLOSED_STATE: GlobalContextMenuState = {
  hasSelection: false,
  selectedText: '',
  isMutableEditableFocused: false,
  focusedEditable: null,
  detectedLink: null,
  codeBlockText: null
}

function isMutableEditableElement(el: Element | null): boolean {
  if (!el) return false
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return !el.readOnly && !el.disabled
  }
  return el instanceof HTMLElement && el.isContentEditable
}

function detectLinkFromTarget(
  target: EventTarget | null,
  selectedText: string
): ResolvedLinkTarget | null {
  if (target instanceof Element) {
    const anchor = target.closest('a[href]')
    if (anchor instanceof HTMLAnchorElement) {
      const href = anchor.getAttribute('href')?.trim() || anchor.href
      const parsed = parseLinkTarget(href)
      if (parsed) return parsed
    }
    const filePathAttr = target.closest('[data-file-path]')?.getAttribute('data-file-path')
    if (filePathAttr) {
      const parsed = parseLinkTarget(filePathAttr)
      if (parsed) return parsed
    }
  }

  if (selectedText.trim()) {
    const links = extractLinksFromText(selectedText, { maxLinks: 1 })
    if (links.length > 0) return links[0]
  }
  return null
}

function detectCodeBlockText(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null
  const codeEl = target.closest('pre, code')
  if (!codeEl) return null
  const text = codeEl.textContent?.trim()
  return text ? text : null
}

/**
 * Snapshot the current selection + focused mutable editable + right-click target.
 * P2: selections inside `<input>`/`<textarea>` use `selectionStart`/`selectionEnd`,
 * NOT `window.getSelection()` — check the focused editable first.
 */
function readState(event?: MouseEvent): GlobalContextMenuState {
  if (typeof window === 'undefined' || typeof document === 'undefined') return CLOSED_STATE
  const activeEl = document.activeElement

  let selectedText = ''
  if (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement) {
    const start = activeEl.selectionStart
    const end = activeEl.selectionEnd
    if (start !== null && end !== null && start !== end) {
      selectedText = activeEl.value.slice(start, end)
    }
  }
  if (!selectedText) {
    const sel = window.getSelection()
    selectedText = sel ? sel.toString() : ''
  }

  const isMutableEditableFocused = isMutableEditableElement(activeEl)
  const detectedLink = detectLinkFromTarget(event?.target ?? null, selectedText)
  const codeBlockText = detectCodeBlockText(event?.target ?? null)

  return {
    hasSelection: selectedText.length > 0,
    selectedText,
    isMutableEditableFocused,
    focusedEditable: activeEl instanceof HTMLElement ? activeEl : null,
    detectedLink,
    codeBlockText
  }
}

interface GlobalContextMenuProps {
  children: ReactNode
}

export function GlobalContextMenu({ children }: GlobalContextMenuProps): React.JSX.Element {
  const { t } = useTranslation('common')
  const snapshotRef = useRef<GlobalContextMenuState>(CLOSED_STATE)
  const [state, setState] = useState<GlobalContextMenuState>(CLOSED_STATE)

  // P3: capture the state synchronously on the capture-phase `contextmenu`
  // event, BEFORE Radix moves focus to the first menu item. This fires on
  // every right-click (even in regions that stopPropagation in the bubble
  // phase) but is harmless — it only snapshots state to a ref.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const handler = (event: MouseEvent): void => {
      snapshotRef.current = readState(event)
    }
    document.addEventListener('contextmenu', handler, { capture: true })
    return () => document.removeEventListener('contextmenu', handler, { capture: true })
  }, [])

  const handleOpenChange = useCallback((open: boolean) => {
    if (open) {
      setState(snapshotRef.current)
    }
  }, [])

  // P3: re-focus the saved element before running the action so
  // `execCommand` + `getSelectionText()` operate on the right input.
  const refocusEditable = useCallback(() => {
    const el = snapshotRef.current.focusedEditable
    if (el?.isConnected) {
      el.focus()
    }
  }, [])

  const { hasSelection, selectedText, isMutableEditableFocused, detectedLink, codeBlockText } =
    state
  const showQuoteSelection =
    hasSelection && !isMutableEditableFocused && selectedText.trim().length > 0
  const hasContextExtras = Boolean(detectedLink || codeBlockText || showQuoteSelection)
  const isDesktop = isTauriContext()

  const runLinkAction = useCallback(
    (actionId: Parameters<typeof executeLinkAction>[0], target: ResolvedLinkTarget) => {
      void executeLinkAction(actionId, target).then((result) => {
        if (!result.ok && result.error) {
          toast.error(result.error)
        } else if (result.copied) {
          toast.success?.(
            target.kind === 'url' ? t('linkActions.linkCopied') : t('linkActions.pathCopied')
          )
        }
      })
    },
    [t]
  )

  return (
    <ContextMenu onOpenChange={handleOpenChange}>
      <ContextMenuTrigger asChild>
        <div className="contents">{children}</div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-56">
        <ContextMenuItem
          disabled={!hasSelection}
          onSelect={() => {
            refocusEditable()
            void copySelection()
          }}
        >
          {t('actions.copy')} <ContextMenuShortcut>{SHORTCUT_MOD}+C</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!hasSelection || !isMutableEditableFocused}
          onSelect={() => {
            refocusEditable()
            void cutSelection()
          }}
        >
          {t('actions.cut')} <ContextMenuShortcut>{SHORTCUT_MOD}+X</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          disabled={!isMutableEditableFocused}
          onSelect={() => {
            refocusEditable()
            void pasteIntoFocused()
          }}
        >
          {t('actions.paste')} <ContextMenuShortcut>{SHORTCUT_MOD}+V</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!isMutableEditableFocused}
          onSelect={() => {
            refocusEditable()
            selectAllFocused()
          }}
        >
          {t('actions.selectAll')} <ContextMenuShortcut>{SHORTCUT_MOD}+A</ContextMenuShortcut>
        </ContextMenuItem>

        {hasContextExtras && (
          <>
            <ContextMenuSeparator />
            {detectedLink?.kind === 'url' && (
              <>
                <ContextMenuItem
                  onSelect={() => runLinkAction('open-in-app-browser', detectedLink)}
                >
                  <AppWindow className="mr-2 h-4 w-4" />
                  {t('linkActions.openInBuiltInBrowser')}
                </ContextMenuItem>
                <ContextMenuItem
                  onSelect={() => runLinkAction('open-in-system-browser', detectedLink)}
                >
                  <Globe className="mr-2 h-4 w-4" />
                  {t('linkActions.openInSystemBrowser')}
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => runLinkAction('copy-link', detectedLink)}>
                  <Copy className="mr-2 h-4 w-4" />
                  {t('linkActions.copyLink')}
                </ContextMenuItem>
              </>
            )}

            {detectedLink && detectedLink.kind !== 'url' && (
              <>
                {detectedLink.kind === 'file' && (
                  <ContextMenuItem onSelect={() => runLinkAction('open-in-editor', detectedLink)}>
                    <FileCode2 className="mr-2 h-4 w-4" />
                    {t('linkActions.openInBuiltInEditor')}
                  </ContextMenuItem>
                )}
                {isDesktop && (
                  <ContextMenuItem onSelect={() => runLinkAction('reveal-in-finder', detectedLink)}>
                    <FolderOpen className="mr-2 h-4 w-4" />
                    {getRevealInFileManagerLabel()}
                  </ContextMenuItem>
                )}
                <ContextMenuItem onSelect={() => runLinkAction('copy-path', detectedLink)}>
                  <Copy className="mr-2 h-4 w-4" />
                  {t('linkActions.copyPath')}
                </ContextMenuItem>
              </>
            )}

            {codeBlockText && (
              <ContextMenuItem
                onSelect={() => {
                  void copyText(codeBlockText).then((ok) => {
                    if (ok) toast.success?.(t('linkActions.codeCopied'))
                  })
                }}
              >
                <Code2 className="mr-2 h-4 w-4" />
                {t('linkActions.copyCode')}
              </ContextMenuItem>
            )}

            {showQuoteSelection && (
              <ContextMenuItem
                onSelect={() => {
                  const quoted = selectedText
                    .trim()
                    .split('\n')
                    .map((line) => `> ${line}`)
                    .join('\n')
                  void copyText(quoted).then((ok) => {
                    if (ok) toast.success?.(t('linkActions.selectionQuoted'))
                  })
                }}
              >
                <Quote className="mr-2 h-4 w-4" />
                {t('linkActions.quoteSelection')}
              </ContextMenuItem>
            )}
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}
