import { Loader2 } from 'lucide-react'
import { MonochromeSpinner } from '@/components/ui/monochrome-spinner'
import { useDeferredBusy } from '@/hooks/use-deferred-busy'
import { cn } from '@/lib/utils'
import type { AgentSignalState } from '@/stores/attention-store'

export interface AgentStateDotProps {
  /** Strict 4-state hierarchy: needs_you > working > done_unread > idle. */
  state: AgentSignalState
  /**
   * When true, delays showing the `working` spinner briefly (200ms) so fast
   * sub-200ms operations never flicker.
   */
  deferWorking?: boolean
  /**
   * Use the monochrome gradient-spin micro-glyph for `working` (project rows)
   * or the ultra-light rotating ring (`ring`, default for sub-rows & cards).
   */
  workingVariant?: 'ring' | 'matrix'
  /** Optional custom accessible label (falls back to canonical state label). */
  label?: string
  /** Optional tooltip title (falls back to label). */
  title?: string
  className?: string
}

const DEFAULT_LABELS: Readonly<Record<Exclude<AgentSignalState, 'idle'>, string>> = {
  needs_you: 'Needs attention',
  working: 'Working',
  done_unread: 'Done (unread)'
}

/**
 * Monochrome-quiet 4-state Agent signal indicator (P0-6).
 *
 * Strictly renders AT MOST ONE indicator per row/card under the priority
 * `needs_you > working > done_unread > idle`, guaranteeing an unread dot never
 * overlaps an active spinner or approval prompt:
 * - `needs_you`: amber warning question badge with subtle pulse
 * - `working`: subtle monochrome spinner
 * - `done_unread`: single calm cyan/emerald dot
 * - `idle`: silent (`null`)
 */
export function AgentStateDot({
  state,
  deferWorking = false,
  workingVariant = 'ring',
  label,
  title,
  className
}: AgentStateDotProps): React.JSX.Element | null {
  const deferredWorking = useDeferredBusy(state === 'working', deferWorking ? undefined : 0)

  if (state === 'idle') return null

  if (state === 'needs_you') {
    const ariaLabel = label ?? DEFAULT_LABELS.needs_you
    return (
      <span
        role="status"
        aria-label={ariaLabel}
        title={title ?? ariaLabel}
        data-agent-signal="needs_you"
        className={cn(
          'relative inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-warning/20 text-warning',
          className
        )}
      >
        <span
          aria-hidden="true"
          className="absolute inset-0 rounded-full bg-warning/35 motion-safe:animate-ping"
        />
        <span aria-hidden="true" className="relative font-mono text-4xs font-bold leading-none">
          ?
        </span>
      </span>
    )
  }

  if (state === 'working') {
    if (deferWorking && !deferredWorking) return null
    const ariaLabel = label ?? DEFAULT_LABELS.working
    if (workingVariant === 'matrix') {
      return (
        <span
          title={title ?? ariaLabel}
          data-agent-signal="working"
          className={cn('inline-flex shrink-0 items-center justify-center', className)}
          style={{ isolation: 'isolate' }}
        >
          <MonochromeSpinner
            pattern="diagonal"
            cellSize={2}
            cellGap={1}
            cellRadius={0.5}
            label={ariaLabel}
          />
        </span>
      )
    }
    return (
      <span
        role="status"
        aria-label={ariaLabel}
        title={title ?? ariaLabel}
        data-agent-signal="working"
        className={cn(
          'inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground',
          className
        )}
      >
        <Loader2 className="size-3 motion-safe:animate-spin" strokeWidth={2} aria-hidden="true" />
      </span>
    )
  }

  const ariaLabel = label ?? DEFAULT_LABELS.done_unread
  return (
    <span
      role="status"
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      data-agent-signal="done_unread"
      className={cn('inline-flex size-3.5 shrink-0 items-center justify-center', className)}
    >
      <span
        aria-hidden="true"
        className="size-1.5 rounded-full bg-connection ring-1 ring-connection/30"
      />
    </span>
  )
}
