import { CornerDownLeft, FileSearch, Globe, Search, Sparkles, Terminal } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { cn } from '@/lib/utils'

export type SplitPaneActionId = 'agent' | 'terminal' | 'browser' | 'quick-open'

export interface SplitPaneLandingAction {
  id: SplitPaneActionId
  label: string
  keywords: string[]
  hint?: string
  available: boolean
  run: () => void
}

export interface SplitPaneLandingProps {
  paneId: string
  defaultAgentName?: string
  onLaunchAgent?: () => void
  onNewTerminal?: () => void
  onOpenBrowser?: () => void
  onQuickOpenFile?: () => void
  className?: string
}

function ActionIcon({ id }: { id: SplitPaneActionId }): React.JSX.Element {
  switch (id) {
    case 'agent':
      return <Sparkles className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
    case 'terminal':
      return <Terminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case 'browser':
      return <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case 'quick-open':
      return <FileSearch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
  }
}

/**
 * Zero-chrome inline command launcher for empty split panes (P1-4).
 *
 * - Auto-focused search input on mount
 * - Enter launches the selected item (default agent by default)
 * - ArrowUp / ArrowDown navigates actions; single click runs immediately
 * - Zero instructional prose
 */
export function SplitPaneLanding({
  paneId,
  defaultAgentName = 'Agent',
  onLaunchAgent,
  onNewTerminal,
  onOpenBrowser,
  onQuickOpenFile,
  className
}: SplitPaneLandingProps): React.JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const actions = useMemo<SplitPaneLandingAction[]>(
    () =>
      [
        {
          id: 'agent' as const,
          label: defaultAgentName,
          keywords: ['agent', 'ai', 'claude', 'codex', 'chat', defaultAgentName.toLowerCase()],
          hint: '↵',
          available: Boolean(onLaunchAgent),
          run: () => onLaunchAgent?.()
        },
        {
          id: 'terminal' as const,
          label: 'New Terminal',
          keywords: ['terminal', 'shell', 'bash', 'zsh', 'sh'],
          available: Boolean(onNewTerminal),
          run: () => onNewTerminal?.()
        },
        {
          id: 'browser' as const,
          label: 'Built-in Browser',
          keywords: ['browser', 'web', 'preview', 'url', 'http'],
          available: Boolean(onOpenBrowser),
          run: () => onOpenBrowser?.()
        },
        {
          id: 'quick-open' as const,
          label: 'Quick Open File',
          keywords: ['file', 'open', 'editor', 'find', 'quick'],
          available: Boolean(onQuickOpenFile),
          run: () => onQuickOpenFile?.()
        }
      ].filter((action) => action.available),
    [defaultAgentName, onLaunchAgent, onNewTerminal, onOpenBrowser, onQuickOpenFile]
  )

  const filteredActions = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return actions
    return actions.filter(
      (action) =>
        action.label.toLowerCase().includes(q) || action.keywords.some((kw) => kw.includes(q))
    )
  }, [actions, query])

  const clampedIndex =
    filteredActions.length === 0 ? 0 : Math.min(selectedIndex, filteredActions.length - 1)

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (filteredActions.length > 0) {
        setSelectedIndex((prev) => (prev + 1) % filteredActions.length)
      }
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (filteredActions.length > 0) {
        setSelectedIndex((prev) => (prev - 1 + filteredActions.length) % filteredActions.length)
      }
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const target = filteredActions[clampedIndex]
      target?.run()
      return
    }
    if (event.key === 'Escape' && query) {
      event.preventDefault()
      setQuery('')
      setSelectedIndex(0)
    }
  }

  return (
    <div
      data-testid={`split-pane-landing-${paneId}`}
      className={cn(
        'absolute inset-0 flex items-center justify-center bg-background p-4',
        className
      )}
    >
      <div className="w-full max-w-xs overflow-hidden rounded-md border border-border/70 bg-card/60 shadow-sm">
        <div className="relative flex items-center border-b border-border/60 px-2.5">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setSelectedIndex(0)
            }}
            onKeyDown={handleKeyDown}
            placeholder={defaultAgentName}
            aria-label="Open in pane"
            data-testid="split-pane-landing-input"
            className="h-8 w-full bg-transparent px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
          />
          <CornerDownLeft className="size-3 shrink-0 text-muted-foreground/60" aria-hidden="true" />
        </div>

        <div role="listbox" aria-label="Pane actions" className="p-1">
          {filteredActions.map((action, index) => {
            const isSelected = index === clampedIndex
            return (
              <button
                key={action.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-testid={`split-pane-action-${action.id}`}
                onMouseEnter={() => setSelectedIndex(index)}
                onClick={() => action.run()}
                className={cn(
                  'flex h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  isSelected
                    ? 'bg-secondary text-foreground'
                    : 'text-muted-foreground hover:bg-secondary/50 hover:text-foreground'
                )}
              >
                <ActionIcon id={action.id} />
                <span className="min-w-0 flex-1 truncate font-medium">{action.label}</span>
                {isSelected && action.hint && (
                  <span className="font-mono text-3xs text-muted-foreground">{action.hint}</span>
                )}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
