import { createContext } from 'react'

/**
 * True inside the project-container canvas host. PaneContent then renders the
 * non-terminal tabs it owns (editor, browser, git, git history, agent chat) as
 * in-place spatial widgets: the same pane tree keeps the real hosts mounted,
 * and each tab is addressed by `widgetId(tab)` in the canvas frame store.
 *
 * Defaults to false so every existing consumer keeps split-pane behaviour.
 */
export const SpatialContext = createContext(false)

/** Lets a widget activate the project that owns it before selecting its tab. */
export const SpatialProjectActivationContext = createContext<((projectId: string) => void) | null>(
  null
)
