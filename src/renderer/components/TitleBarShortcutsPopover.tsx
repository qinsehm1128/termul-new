import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { ArrowUpRight, Keyboard, Search } from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import {
  SHORTCUT_CATEGORIES,
  type ShortcutCategoryId,
  ShortcutRecorder,
  shortcutCategory
} from '@/components/ShortcutRecorder'
import { useResetShortcut, useUpdateShortcut } from '@/hooks/use-keyboard-shortcuts'
import { formatKeyForDisplay, useKeyboardShortcutsStore } from '@/stores/keyboard-shortcuts-store'
import type { KeyboardShortcut } from '@/types/settings'

interface TitleBarShortcutsPopoverProps {
  buttonClassName: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

// forwardRef: Radix Tooltip's Slot attaches a ref to the trigger child; a
// plain function component would drop it and warn under `asChild`.
export const TitleBarShortcutsPopover = React.forwardRef<
  HTMLButtonElement,
  TitleBarShortcutsPopoverProps & React.ComponentPropsWithoutRef<'button'>
>(function TitleBarShortcutsPopover({ buttonClassName, open, onOpenChange, ...buttonProps }, ref) {
  const { t } = useTranslation('shell')
  const navigate = useNavigate()
  const reducedMotion = useReducedMotion() ?? false
  const [openFallback, setOpenFallback] = useState(false)
  const [query, setQuery] = useState('')
  const isOpen = open ?? openFallback
  const shortcuts = useKeyboardShortcutsStore((state) => state.shortcuts)
  const updateShortcut = useUpdateShortcut()
  const resetShortcut = useResetShortcut()
  const closeButtonRef = useRef<HTMLButtonElement>(null)

  const shortcutGroups = useMemo(() => {
    const search = query.trim().toLowerCase()
    const groups = new Map<ShortcutCategoryId, KeyboardShortcut[]>()
    for (const category of SHORTCUT_CATEGORIES) groups.set(category, [])
    for (const [entryId, rawShortcut] of Object.entries(shortcuts ?? {})) {
      if (!rawShortcut || typeof rawShortcut !== 'object') continue
      const shortcut = rawShortcut.id ? rawShortcut : { ...rawShortcut, id: entryId }
      if (search) {
        const label = t(`shortcuts.items.${shortcut.id}.label`, { defaultValue: shortcut.label })
        const description = t(`shortcuts.items.${shortcut.id}.description`, {
          defaultValue: shortcut.description
        })
        const activeKey = shortcut.customKey ?? shortcut.defaultKey ?? ''
        const haystack = [
          label,
          description,
          shortcut.id,
          activeKey,
          formatKeyForDisplay(activeKey)
        ]
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(search)) continue
      }
      groups.get(shortcutCategory(shortcut))?.push(shortcut)
    }
    return SHORTCUT_CATEGORIES.map((category) => ({
      category,
      items: groups.get(category) ?? []
    })).filter((group) => group.items.length > 0)
  }, [query, shortcuts, t])

  const setOpen = useCallback(
    (nextOpen: boolean) => {
      if (onOpenChange) {
        onOpenChange(nextOpen)
        return
      }

      setOpenFallback(nextOpen)
    },
    [onOpenChange]
  )

  const handleUpdate = (id: string, customKey: string): void => {
    void updateShortcut(id, customKey).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : t('shortcuts.saveFailed'))
    })
  }

  const handleReset = (id: string): void => {
    void resetShortcut(id).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : t('shortcuts.resetFailed'))
    })
  }

  const openAllSettings = (): void => {
    setOpen(false)
    navigate('/preferences?section=shortcuts')
  }

  // A stale search should not greet the user on the next open.
  useEffect(() => {
    if (!isOpen) setQuery('')
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return

    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
    setTimeout(() => closeButtonRef.current?.focus(), 0)
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return

      const activeElement = document.activeElement
      if (
        activeElement instanceof HTMLElement &&
        activeElement.closest('[data-shortcut-recorder="true"]')
      ) {
        return
      }

      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }

    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [isOpen, setOpen])

  return (
    <>
      <button
        {...buttonProps}
        ref={ref}
        type="button"
        className={buttonClassName}
        title={t('titleBar.keyboardShortcuts')}
        aria-label={t('titleBar.openKeyboardShortcuts')}
        aria-expanded={isOpen}
        onClick={(event) => {
          buttonProps.onClick?.(event)
          if (event.defaultPrevented) return
          event.stopPropagation()
          setOpen(!isOpen)
        }}
      >
        <Keyboard size={16} className={isOpen ? 'text-foreground' : 'text-muted-foreground'} />
      </button>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {isOpen && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="fixed inset-0 z-[110] flex flex-col items-center bg-black/70 pt-[7vh] backdrop-blur-[2px]"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => setOpen(false)}
              >
                <motion.div
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="shortcut-menu-title"
                  initial={{ opacity: 0, y: reducedMotion ? 0 : -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: reducedMotion ? 0 : -6 }}
                  transition={{ duration: reducedMotion ? 0 : 0.15 }}
                  className="w-full max-w-lg overflow-hidden rounded-md border border-border/80 bg-popover shadow-[0_18px_60px_hsl(var(--background)/0.7),inset_0_1px_0_0_hsl(var(--foreground)/0.05)]"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="border-b border-border/70 px-3 py-2">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div
                          id="shortcut-menu-title"
                          className="flex items-center gap-2 text-xs font-semibold tracking-[-0.01em] text-foreground"
                        >
                          <Keyboard aria-hidden="true" size={14} />
                          {t('titleBar.shortcutMenu')}
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {t('titleBar.shortcutMenuDescription')}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={openAllSettings}
                          title={t('shortcuts.openAllSettings')}
                          aria-label={t('shortcuts.openAllSettings')}
                          className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          <ArrowUpRight size={13} />
                          {t('shortcuts.openAllSettings')}
                        </button>
                        <button
                          ref={closeButtonRef}
                          type="button"
                          onClick={() => setOpen(false)}
                          className="inline-flex h-7 items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          Esc
                        </button>
                      </div>
                    </div>

                    <div className="relative mt-2">
                      <Search
                        size={13}
                        className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                      />
                      <input
                        type="search"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={t('shortcuts.searchPlaceholder')}
                        aria-label={t('shortcuts.searchPlaceholder')}
                        className="w-full rounded-md border border-border bg-secondary/30 py-1 pl-7 pr-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="max-h-[52vh] overflow-y-auto px-2 py-2">
                    {shortcutGroups.length === 0 ? (
                      <div className="px-2 py-6 text-center text-xs text-muted-foreground">
                        {query.trim() ? t('shortcuts.noMatches') : t('titleBar.noShortcuts')}
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {shortcutGroups.map(({ category, items }) => (
                          <div key={category}>
                            <div className="flex items-center justify-between px-2 pb-1">
                              <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                                {t(`shortcuts.categories.${category}`)}
                              </span>
                              <span className="text-2xs text-muted-foreground">{items.length}</span>
                            </div>
                            <div className="space-y-0.5">
                              {items.map((shortcut) => (
                                <ShortcutRecorder
                                  key={shortcut.id}
                                  shortcut={shortcut}
                                  allShortcuts={shortcuts}
                                  onUpdate={handleUpdate}
                                  onReset={handleReset}
                                  variant="compact"
                                />
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </>
  )
})
