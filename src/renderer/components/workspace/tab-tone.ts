import { cn } from '@/lib/utils'

/**
 * Colour tone of an editor-style tab, shared by every tab strip so all of them
 * follow the user's colour theme (Preferences → colour theme) the same way.
 * Only theme tokens are used: `--background`, `--foreground`, `--muted-foreground`,
 * `--secondary`, `--border`, and `--primary` are rewritten by `applyColorTheme`.
 *
 * The active tab takes the content background and sits 1px over the strip's
 * bottom border, so it reads as connected to the panel beneath it; a thin
 * primary line on top marks it. On unfocused split panes (`isFocusedPane = false`),
 * both the top accent line and label contrast soften so the focused pane is
 * unmistakable at a glance. Inactive tabs stay muted until hovered.
 */
export function tabToneClass(isActive: boolean, isFocusedPane = true): string {
  if (!isActive) {
    return 'text-muted-foreground hover:bg-secondary/40 hover:text-foreground'
  }
  if (!isFocusedPane) {
    return 'z-[1] -mb-px bg-background/75 text-muted-foreground shadow-[inset_0_1px_0_0_hsl(var(--border)/0.75)]'
  }
  return 'z-[1] -mb-px bg-background text-foreground shadow-[inset_0_1px_0_0_hsl(var(--primary)/0.55)]'
}

/** Top 2px sliding indicator class for active tabs, softened on unfocused split panes. */
export function tabActiveIndicatorClass(isFocusedPane = true): string {
  return cn(
    'inset-x-0 top-0 bottom-auto z-10 h-[2px] rounded-none transition-colors duration-150',
    isFocusedPane ? 'bg-accent' : 'bg-border/60'
  )
}

/** Strip that hosts `tabToneClass` tabs. */
export const TAB_STRIP_CLASS = 'flex h-9 items-center border-b border-border/70 bg-sidebar'

/** Close button inside a tab: visible on the active tab, on hover otherwise. */
export function tabCloseButtonClass(isActive: boolean): string {
  return cn(
    'ml-auto flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground transition-opacity duration-150 ease-[var(--ease-out)] hover:bg-secondary hover:text-foreground disabled:cursor-wait',
    isActive ? 'opacity-70 hover:opacity-100' : 'opacity-0 group-hover:opacity-100'
  )
}
