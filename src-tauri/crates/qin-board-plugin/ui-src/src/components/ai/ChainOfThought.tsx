import * as Collapsible from '@radix-ui/react-collapsible'
import {
  AlertCircle,
  Bookmark,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  FilePen,
  FileText,
  Globe,
  Layers,
  ListTodo,
  Loader2,
  Search,
  Square,
  TerminalSquare,
  Wrench
} from 'lucide-react'
import React, { memo, useEffect, useMemo, useState } from 'react'
import { parseBatchSubCalls, prettyMaybeJson, toolSummary } from '@qb/core/chat-model'
import type { ChatItem } from '@qb/core/types'
import { cn } from '@qb/core/utils'
import { HighlightText } from './HighlightText'

const TOOL_OUTPUT_MAX = 3600

type ActivityItem = Extract<ChatItem, { kind: 'tool' | 'reasoning' }>

function toolIcon(name: string) {
  const n = name.toLowerCase()
  if (n.includes('bash') || n.includes('shell') || n.includes('exec')) return TerminalSquare
  if (n.includes('read') || n.includes('file') || n.includes('doc')) return FileText
  if (n.includes('edit') || n.includes('write') || n.includes('patch')) return FilePen
  if (n.includes('grep') || n.includes('search') || n.includes('symbol') || n.includes('find')) return Search
  if (n.includes('web') || n.includes('fetch') || n.includes('http')) return Globe
  if (n.includes('teammate') || n.includes('agent') || n.includes('swarm')) return Bot
  if (n.includes('batch')) return Layers
  if (n.includes('todo') || n.includes('plan')) return ListTodo
  return Wrench
}

function summarizeActivity(items: ActivityItem[]) {
  const tools = items.filter((it): it is Extract<ChatItem, { kind: 'tool' }> => it.kind === 'tool')
  const reasons = items.filter((it): it is Extract<ChatItem, { kind: 'reasoning' }> => it.kind === 'reasoning')
  const active = items.find(
    (it) =>
      (it.kind === 'tool' && (it.status === 'running' || it.status === 'pending')) ||
      (it.kind === 'reasoning' && !it.done)
  )
  const errors = tools.filter((t) => t.status === 'error').length
  if (active) {
    if (active.kind === 'reasoning') {
      const doneTools = tools.filter((t) => t.status === 'done').length
      return {
        live: true,
        tone: 'run' as const,
        title: '正在思考…',
        sub: doneTools ? `已完成 ${doneTools} 步` : '',
        badge: `${items.length} 步`,
        errors
      }
    }
    return {
      live: true,
      tone: active.status === 'running' ? ('run' as const) : ('wait' as const),
      title: `${active.status === 'running' ? '正在执行' : '准备调用'} ${active.name}`,
      sub: toolSummary(active.input),
      badge: `${tools.filter((t) => t.status === 'done').length + 1}/${tools.length}`,
      errors
    }
  }
  const counts = new Map<string, number>()
  let totalOps = 0
  tools.forEach((t) => {
    if (t.name === 'batch') {
      const subs = parseBatchSubCalls(t.input)
      if (subs.length) {
        subs.forEach((sc) => {
          const sn = String(sc.tool || 'tool')
          counts.set(sn, (counts.get(sn) || 0) + 1)
          totalOps += 1
        })
        return
      }
    }
    counts.set(t.name, (counts.get(t.name) || 0) + 1)
    totalOps += 1
  })
  const top = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([n, c]) => (c > 1 ? `${n} ×${c}` : n))
    .join(' · ')
  const parts: string[] = []
  if (reasons.length) parts.push(`思考 ${reasons.length} 次`)
  if (top) parts.push(top)
  const stepCount = totalOps > tools.length ? `${tools.length} 步工具（${totalOps} 项）` : `${tools.length} 步工具`
  return {
    live: false,
    tone: errors ? ('fail' as const) : ('done' as const),
    title: tools.length ? `已执行 ${stepCount}` : '已完成思考',
    sub: parts.join(' · '),
    badge: errors ? `${errors} 失败` : '',
    errors
  }
}

function ExpandableCode({ text, isError }: { text: string; isError?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const formatted = useMemo(() => prettyMaybeJson(text), [text])
  const clipped = formatted.length > TOOL_OUTPUT_MAX
  const shown = clipped && !expanded ? formatted.slice(0, TOOL_OUTPUT_MAX) : formatted

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard?.writeText(formatted).then(() => {
            setCopied(true)
            window.setTimeout(() => setCopied(false), 1400)
          })
        }}
        className="absolute right-2 top-2 inline-flex items-center gap-1 rounded border border-border/60 bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
        title="复制"
      >
        {copied ? <Check className="size-3 text-[var(--qb-run)]" /> : <Copy className="size-3" />}
      </button>
      <pre
        className={cn(
          'max-h-72 overflow-auto rounded-md border border-border/60 bg-background/75 p-2.5 pr-9 text-[11.5px] leading-relaxed whitespace-pre-wrap break-words',
          isError && 'border-destructive/40 text-destructive'
        )}
      >
        {shown}
      </pre>
      {clipped ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-[11px] text-primary hover:underline"
        >
          {expanded ? '收起长文本' : `展开完整内容（${formatted.length.toLocaleString()} 字符）`}
        </button>
      ) : null}
    </div>
  )
}

function ReasoningRow({
  item,
  searchQuery,
  activeSearchHit
}: {
  item: Extract<ChatItem, { kind: 'reasoning' }>
  searchQuery?: string
  activeSearchHit?: boolean
}) {
  const [open, setOpen] = useState(false)
  const label = item.done
    ? `思考过程${item.secs && item.secs > 0 ? ` · ${Math.round(item.secs)}s` : ''}`
    : '思考中…'
  const preview = item.text.split('\n')[0]?.trim() || ''

  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="rounded-lg border border-border/50 bg-background/35">
      <Collapsible.Trigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-secondary/40"
        >
          <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <Brain className={cn('size-3.5 shrink-0', item.done ? 'text-muted-foreground' : 'text-primary animate-pulse')} />
          <span className={cn('shrink-0 font-medium', !item.done && 'qb-shimmer')}>{label}</span>
          {preview ? (
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              <HighlightText text={preview} query={searchQuery} active={activeSearchHit} />
            </span>
          ) : null}
        </button>
      </Collapsible.Trigger>
      <Collapsible.Content className="border-t border-border/40 px-3 py-2 text-[12px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words">
        <HighlightText text={item.text || '…'} query={searchQuery} active={activeSearchHit} />
      </Collapsible.Content>
    </Collapsible.Root>
  )
}

function ToolRow({
  item,
  searchQuery,
  activeSearchHit
}: {
  item: Extract<ChatItem, { kind: 'tool' }>
  searchQuery?: string
  activeSearchHit?: boolean
}) {
  const [open, setOpen] = useState(item.status === 'error')
  const Icon = toolIcon(item.name)
  const summary = useMemo(() => toolSummary(item.input), [item.input])
  const batchSubs = useMemo(() => (item.name === 'batch' ? parseBatchSubCalls(item.input) : []), [item.name, item.input])
  const out = item.error || item.output

  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      className={cn(
        'rounded-lg border border-border/50 bg-background/35',
        item.status === 'error' && 'border-destructive/40'
      )}
    >
      <Collapsible.Trigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-secondary/40"
        >
          <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          {item.status === 'running' || item.status === 'pending' ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-[var(--qb-run)]" />
          ) : item.status === 'error' ? (
            <AlertCircle className="size-3.5 shrink-0 text-destructive" />
          ) : item.status === 'stopped' ? (
            <Square className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <CheckCircle2 className="size-3.5 shrink-0 text-primary/75" />
          )}
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-mono text-[11.5px] font-medium text-foreground">
            <HighlightText text={item.name} query={searchQuery} active={activeSearchHit} />
          </span>
          {summary ? (
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={summary}>
              <HighlightText text={summary} query={searchQuery} active={activeSearchHit} />
            </span>
          ) : (
            <span className="flex-1" />
          )}
          {item.duration ? (
            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">{item.duration}</span>
          ) : null}
        </button>
      </Collapsible.Trigger>
      <Collapsible.Content className="space-y-2 border-t border-border/40 px-3 py-2.5">
        {batchSubs.length ? (
          <div className="space-y-1">
            <div className="text-[11px] font-medium text-muted-foreground">并行子调用 ({batchSubs.length})</div>
            <div className="flex flex-wrap gap-1.5">
              {batchSubs.map((sc, idx) => {
                const subSum = sc.intent || sc.file_path || sc.path || sc.command || sc.query || ''
                return (
                  <span
                    key={idx}
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-secondary/50 px-2 py-0.5 text-[11px]"
                  >
                    <code className="text-primary">{sc.tool || 'tool'}</code>
                    {subSum ? <span className="truncate text-muted-foreground">{String(subSum)}</span> : null}
                  </span>
                )
              })}
            </div>
          </div>
        ) : null}
        {item.input ? (
          <div className="space-y-1">
            <div className="text-[11px] font-medium text-muted-foreground">参数</div>
            <ExpandableCode text={item.input} />
          </div>
        ) : null}
        {out != null && out !== '' ? (
          <div className="space-y-1">
            <div className={cn('text-[11px] font-medium', item.error ? 'text-destructive' : 'text-muted-foreground')}>
              {item.error ? '错误' : '结果'}
            </div>
            <ExpandableCode text={out} isError={!!item.error} />
          </div>
        ) : null}
      </Collapsible.Content>
    </Collapsible.Root>
  )
}

export const ChainOfThought = memo(function ChainOfThought({
  items,
  msgKey,
  bookmarked,
  highlighted,
  searchQuery,
  activeSearchHit,
  onToggleBookmark
}: {
  items: ActivityItem[]
  msgKey?: string
  bookmarked?: boolean
  highlighted?: boolean
  searchQuery?: string
  activeSearchHit?: boolean
  onToggleBookmark?: () => void
}) {
  const summary = useMemo(() => summarizeActivity(items), [items])
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (activeSearchHit) setOpen(true)
  }, [activeSearchHit])

  return (
    <div data-msg-key={msgKey} className={cn('group/msg scroll-mt-16', highlighted && 'qb-msg-highlight')}>
      <Collapsible.Root
        open={open}
        onOpenChange={setOpen}
        className={cn(
          'my-1 overflow-hidden rounded-xl border border-border/70 bg-card/70 transition-colors',
          summary.live && 'border-primary/40 bg-card',
          bookmarked && 'border-primary/45'
        )}
      >
        <div className="flex items-center">
          <Collapsible.Trigger asChild>
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-[12.5px] transition-colors hover:bg-secondary/35"
            >
              <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
              {summary.live ? (
                <Loader2 className="size-3.5 shrink-0 animate-spin text-[var(--qb-run)]" />
              ) : summary.errors ? (
                <AlertCircle className="size-3.5 shrink-0 text-destructive" />
              ) : (
                <CheckCircle2 className="size-3.5 shrink-0 text-primary/80" />
              )}
              <span className={cn('shrink-0 font-medium', summary.live ? 'qb-shimmer' : 'text-foreground')}>
                {summary.title}
              </span>
              {summary.sub ? (
                <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground" title={summary.sub}>
                  <HighlightText text={summary.sub} query={searchQuery} active={activeSearchHit} />
                </span>
              ) : (
                <span className="flex-1" />
              )}
              {summary.badge ? (
                <span
                  className={cn(
                    'shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                    summary.errors ? 'bg-destructive/15 text-destructive' : 'bg-secondary text-muted-foreground'
                  )}
                >
                  {summary.badge}
                </span>
              ) : null}
            </button>
          </Collapsible.Trigger>
          {onToggleBookmark ? (
            <div className="pr-1.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onToggleBookmark()
                }}
                className={cn(
                  'inline-flex items-center rounded-md p-1 transition-opacity',
                  bookmarked
                    ? 'text-primary opacity-100 hover:bg-primary/12'
                    : 'text-muted-foreground opacity-80 hover:bg-secondary hover:text-foreground sm:opacity-0 sm:group-hover/msg:opacity-100 focus-visible:opacity-100'
                )}
                title={bookmarked ? '取消标记' : '标记此工具卡片'}
                aria-label={bookmarked ? '取消标记' : '标记此工具卡片'}
                aria-pressed={!!bookmarked}
              >
                <Bookmark className={cn('size-3.5', bookmarked && 'fill-current')} />
              </button>
            </div>
          ) : null}
        </div>
        <Collapsible.Content className="space-y-1.5 border-t border-border/50 px-2.5 py-2">
          {items.map((it) =>
            it.kind === 'reasoning' ? (
              <ReasoningRow key={it.id} item={it} searchQuery={searchQuery} activeSearchHit={activeSearchHit} />
            ) : (
              <ToolRow key={it.id} item={it} searchQuery={searchQuery} activeSearchHit={activeSearchHit} />
            )
          )}
        </Collapsible.Content>
      </Collapsible.Root>
    </div>
  )
})
