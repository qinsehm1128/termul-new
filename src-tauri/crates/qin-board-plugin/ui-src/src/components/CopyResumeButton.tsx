import { Check, Terminal } from 'lucide-react'
import React, { useEffect, useRef, useState } from 'react'
import { buildResumeShellCommand, triggerCopyResumeCommand } from '@qb/core/resume-command'
import { cn } from '@qb/core/utils'

export interface CopyResumeButtonProps {
  session: { session_id: string; working_dir?: string | null }
  onNotice?: (message: string) => void
  size?: 'xs' | 'sm' | 'md'
  className?: string
}

/**
 * Minimalist icon button that copies `cd <working_dir> && qin-code --resume <session_id>`
 * with tooltip feedback and `stopPropagation()` so it is safe inside clickable cards.
 */
export function CopyResumeButton({
  session,
  onNotice,
  size = 'sm',
  className
}: CopyResumeButtonProps) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)
  const cmd = buildResumeShellCommand(session)

  useEffect(() => {
    return () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current)
    }
  }, [])

  if (!cmd) return null

  const boxClass =
    size === 'xs'
      ? 'size-6 rounded-md'
      : size === 'md'
        ? 'size-8 rounded-lg border border-border/80 bg-background/60'
        : 'size-7 rounded-lg'
  const iconClass = size === 'xs' ? 'size-3' : 'size-3.5'

  return (
    <button
      type="button"
      onClick={(e) => {
        void triggerCopyResumeCommand(e, session, {
          onCopied: () => {
            setCopied(true)
            if (timerRef.current != null) window.clearTimeout(timerRef.current)
            timerRef.current = window.setTimeout(() => setCopied(false), 1600)
          },
          onNotice
        })
      }}
      title={copied ? '已复制恢复命令' : `复制终端恢复命令：${cmd}`}
      aria-label="复制终端恢复命令"
      className={cn(
        'inline-flex shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground',
        copied && 'text-[var(--qb-run)] hover:text-[var(--qb-run)]',
        boxClass,
        className
      )}
    >
      {copied ? <Check className={iconClass} /> : <Terminal className={iconClass} />}
    </button>
  )
}
