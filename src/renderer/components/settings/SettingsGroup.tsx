import type * as React from 'react'
import { cn } from '@/lib/utils'

export interface SettingsGroupProps {
  /** External section title rendered above the card (no redundant subtitle prose). */
  title?: React.ReactNode
  /** Optional compact action slot aligned to the right of the external title. */
  action?: React.ReactNode
  /** Card rows — typically `<SettingsRow />` elements separated by hairline dividers. */
  children: React.ReactNode
  className?: string
  contentClassName?: string
  id?: string
}

/**
 * Unified minimal settings card primitive (P2-3):
 *  - 720px max content width
 *  - External muted label above the surface
 *  - Hairline dividers between rows
 *  - Zero redundant helper prose
 */
export function SettingsGroup({
  title,
  action,
  children,
  className,
  contentClassName,
  id
}: SettingsGroupProps): React.JSX.Element {
  return (
    <div id={id} className={cn('w-full max-w-[720px] space-y-2', className)}>
      {title || action ? (
        <div className="flex items-center justify-between gap-2 px-1">
          {title ? (
            <h3 className="text-xs font-medium tracking-wide text-muted-foreground">{title}</h3>
          ) : (
            <span />
          )}
          {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
        </div>
      ) : null}
      <div
        className={cn(
          'overflow-hidden rounded-lg border border-border/70 bg-card divide-y divide-border/60',
          contentClassName
        )}
      >
        {children}
      </div>
    </div>
  )
}

export interface SettingsRowProps {
  /** Concise setting label. */
  label: React.ReactNode
  /** Optional single-line secondary value/hint (omit redundant prose). */
  hint?: React.ReactNode
  /** Right-aligned control (Switch, Select, Input, Button, etc.). */
  children: React.ReactNode
  /** Optional HTML `for` attribute linking the label to a control. */
  htmlFor?: string
  className?: string
}

/** Single 44px minimum-height row inside `<SettingsGroup />`. */
export function SettingsRow({
  label,
  hint,
  children,
  htmlFor,
  className
}: SettingsRowProps): React.JSX.Element {
  return (
    <div
      className={cn(
        'flex min-h-11 items-center justify-between gap-4 px-4 py-2.5 text-sm',
        className
      )}
    >
      <div className="min-w-0 flex-1">
        {htmlFor ? (
          <label
            htmlFor={htmlFor}
            className="block truncate font-medium text-foreground cursor-pointer"
          >
            {label}
          </label>
        ) : (
          <div className="truncate font-medium text-foreground">{label}</div>
        )}
        {hint ? <div className="truncate text-xs text-muted-foreground">{hint}</div> : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}
