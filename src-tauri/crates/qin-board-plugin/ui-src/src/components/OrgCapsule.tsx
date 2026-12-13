import React, { useEffect, useMemo, useState } from 'react'
import { computeOrgSummary, type OrgTopologyState } from '@qb/core/org-store'
import { cn } from '@qb/core/utils'

export function OrgCapsule({
  state,
  open,
  compact = false,
  onClick
}: {
  state: OrgTopologyState
  open: boolean
  compact?: boolean
  onClick: () => void
}) {
  const [clockNow, setClockNow] = useState(() => Date.now())
  const hasActions = state.actionQueue.length > 0
  useEffect(() => {
    if (!hasActions) return
    setClockNow(Date.now())
    const timer = window.setInterval(() => setClockNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [hasActions])

  const summary = useMemo(() => computeOrgSummary(state, clockNow), [state, clockNow])
  const hasPending = summary.pendingActionCount > 0
  const hasRunning = summary.runningCount > 0
  const hasExternal = summary.externalCount > 0
  const hasDirty = summary.dirtyContentionCount > 0

  if (state.status === 'unsupported') return null

  const tooltipLines: string[] = [
    `协作拓扑：${summary.runningCount} 运行 · ${summary.externalCount} 外部终端`
  ]
  if (hasPending) tooltipLines.push(`待我拍板：${summary.pendingActionCount} 项`)
  if (hasDirty) tooltipLines.push(`脏树冲突：${summary.dirtyContentionCount} 个外部终端`)
  if (summary.activeNodeNames.length > 0) {
    tooltipLines.push(`活跃：${summary.activeNodeNames.slice(0, 4).join('、')}`)
  }

  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      aria-label={`协作拓扑：${summary.runningCount} 运行，${summary.externalCount} 外部${hasPending ? `，${summary.pendingActionCount} 待拍板` : ''}`}
      title={tooltipLines.join('\n')}
      data-testid="org-capsule"
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2 text-[11px] transition-colors',
        open
          ? 'border-primary/50 bg-primary/14 text-foreground'
          : hasPending
            ? 'border-destructive/50 bg-destructive/10 text-foreground hover:bg-destructive/15'
            : hasRunning
              ? 'border-border/75 bg-secondary/55 text-foreground hover:bg-secondary'
              : 'border-border/55 bg-secondary/30 text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
      )}
    >
      <span
        className={cn(
          'inline-block size-1.5 shrink-0 rounded-full',
          hasRunning
            ? 'bg-[var(--qb-run)] qb-dot-pulse'
            : hasPending
              ? 'bg-destructive'
              : summary.blockedCount > 0
                ? 'bg-[var(--qb-wait)]'
                : 'bg-[var(--qb-idle)]'
        )}
      />
      {compact ? (
        <span className="font-mono text-[10.5px] tabular-nums">
          {summary.runningCount}
          {hasExternal ? `·${summary.externalCount}` : ''}
        </span>
      ) : (
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <span className="font-mono tabular-nums">{summary.runningCount}</span>
          <span>运行</span>
          {hasExternal ? (
            <>
              <span className="text-muted-foreground/60">·</span>
              <span className="font-mono tabular-nums">{summary.externalCount}</span>
              <span>外部</span>
            </>
          ) : null}
        </span>
      )}

      {hasPending ? (
        <span
          data-testid="org-capsule-pending"
          data-aging-tone={summary.agingTone}
          className={cn(
            'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none',
            summary.agingTone === 'urgent'
              ? 'bg-destructive text-destructive-foreground shadow-sm ring-1 ring-destructive/50'
              : summary.agingTone === 'warm'
                ? 'bg-orange-600 text-white'
                : 'bg-[var(--qb-wait)] text-black/90'
          )}
        >
          <span
            className={cn(
              'inline-block size-1.5 rounded-full',
              summary.agingTone === 'normal' ? 'bg-black/75' : 'bg-white/95'
            )}
          />
          <span>{compact ? summary.pendingActionCount : `${summary.pendingActionCount} 待拍板`}</span>
        </span>
      ) : hasDirty ? (
        <span
          className="inline-block size-1.5 shrink-0 rounded-full bg-[var(--qb-wait)]"
          title="存在脏树冲突"
        />
      ) : null}
    </button>
  )
}
