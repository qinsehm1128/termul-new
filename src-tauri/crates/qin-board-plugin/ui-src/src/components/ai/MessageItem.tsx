import * as Collapsible from '@radix-ui/react-collapsible'
import { Bot, Check, ChevronRight, Copy, FileCode2, Info, Radio } from 'lucide-react'
import React, { memo, useCallback, useState } from 'react'
import { prettyMaybeJson } from '@qb/core/chat-model'
import type { ChatItem } from '@qb/core/types'
import { cn } from '@qb/core/utils'
import { MarkdownRenderer } from './MarkdownRenderer'

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const handle = useCallback(() => {
    if (!text) return
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }, [text])

  return (
    <button
      type="button"
      onClick={handle}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground group-hover/msg:opacity-100 focus-visible:opacity-100"
      title="复制消息"
      aria-label="复制消息"
    >
      {copied ? <Check className="size-3.5 text-[var(--qb-run)]" /> : <Copy className="size-3.5" />}
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  )
}

function FoldDataCard({ item }: { item: Extract<ChatItem, { kind: 'data' }> }) {
  const [open, setOpen] = useState(item.open)
  const Icon = item.subtype === 'workspace' ? Radio : item.subtype === 'teammate' ? Bot : FileCode2

  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      className="my-1 overflow-hidden rounded-xl border border-border/60 bg-card/55"
    >
      <Collapsible.Trigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] transition-colors hover:bg-secondary/35"
        >
          <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <Icon className="size-3.5 shrink-0 text-primary/80" />
          <span className="shrink-0 font-medium text-foreground">{item.label}</span>
          {item.summary ? (
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{item.summary}</span>
          ) : (
            <span className="flex-1" />
          )}
          {item.badge ? (
            <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[10.5px] text-muted-foreground">
              {item.badge}
            </span>
          ) : null}
        </button>
      </Collapsible.Trigger>
      <Collapsible.Content className="space-y-1.5 border-t border-border/50 px-3 py-2">
        {item.meta ? <div className="text-[11px] text-muted-foreground">{item.meta}</div> : null}
        <pre className="max-h-72 overflow-auto rounded-md border border-border/50 bg-background/70 p-2.5 text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
          {prettyMaybeJson(item.detail)}
        </pre>
      </Collapsible.Content>
    </Collapsible.Root>
  )
}

export const MessageItem = memo(function MessageItem({ item }: { item: ChatItem }) {
  if (item.kind === 'user') {
    return (
      <div className={cn('group/msg flex flex-col items-end gap-1', item.pending && 'opacity-70')}>
        <div
          className={cn(
            'max-w-[85%] rounded-2xl rounded-br-sm border border-border/70 bg-secondary/75 px-3.5 py-2.5 text-[13.5px] leading-relaxed text-foreground whitespace-pre-wrap break-words',
            item.soft && 'border-primary/40 bg-primary/10'
          )}
        >
          {item.text}
        </div>
        <div className="flex items-center gap-2 pr-1">
          {item.soft ? (
            <span className="text-[11px] text-primary">{item.pending ? '追加中…' : '已追加'}</span>
          ) : null}
          <CopyButton text={item.text} />
        </div>
      </div>
    )
  }

  if (item.kind === 'assistant') {
    return (
      <div className="group/msg flex flex-col gap-1">
        <div className="min-w-0 px-0.5">
          <MarkdownRenderer content={item.text} streaming={item.streaming} />
        </div>
        {!item.streaming && item.text ? (
          <div className="flex items-center gap-1 pt-0.5">
            <CopyButton text={item.text} />
          </div>
        ) : null}
      </div>
    )
  }

  if (item.kind === 'data') {
    return <FoldDataCard item={item} />
  }

  if (item.kind === 'notice') {
    return (
      <div className="flex justify-center py-1">
        <div
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11.5px]',
            item.tone === 'error'
              ? 'border-destructive/40 bg-destructive/10 text-destructive'
              : item.tone === 'info'
                ? 'border-primary/35 bg-primary/10 text-foreground'
                : 'border-border/60 bg-secondary/40 text-muted-foreground'
          )}
        >
          <Info className="size-3 shrink-0" />
          <span>{item.text}</span>
        </div>
      </div>
    )
  }

  return null
})
