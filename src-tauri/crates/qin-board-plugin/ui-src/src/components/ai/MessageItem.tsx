import * as Collapsible from '@radix-ui/react-collapsible'
import {
  Activity,
  ArrowUp,
  Bookmark,
  Bot,
  Check,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  FileText,
  Info,
  Radio,
  ShieldAlert,
  Sparkles,
  Undo2,
  X,
  Zap
} from 'lucide-react'
import React, { memo, useCallback, useContext, useEffect, useState } from 'react'
import { prettyMaybeJson, type RawDisplayEntry } from '@qb/core/chat-model'
import { formatMsgTime } from '@qb/core/chat-nav'
import { splitTextWithFileRefs } from '@qb/core/files'
import { unfenceUntrusted } from '@qb/core/slash'
import type { ChatItem } from '@qb/core/types'
import { cn } from '@qb/core/utils'
import { ChainOfThought } from './ChainOfThought'
import { HighlightText } from './HighlightText'
import { FileChip, FileLinkContext, MarkdownRenderer } from './MarkdownRenderer'
import { MediaLightboxContext } from './MediaLightbox'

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
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground opacity-80 transition-opacity hover:bg-secondary hover:text-foreground sm:opacity-0 sm:group-hover/msg:opacity-100 focus-visible:opacity-100"
      title="复制消息"
      aria-label="复制消息"
    >
      {copied ? <Check className="size-3.5 text-[var(--qb-run)]" /> : <Copy className="size-3.5" />}
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  )
}

function BookmarkButton({
  bookmarked,
  onClick,
  compact
}: {
  bookmarked?: boolean
  onClick: () => void
  compact?: boolean
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className={cn(
        'inline-flex items-center gap-1 rounded-md transition-opacity',
        compact ? 'p-1' : 'px-1.5 py-1 text-[11px]',
        bookmarked
          ? 'text-primary opacity-100 hover:bg-primary/12'
          : 'text-muted-foreground opacity-80 hover:bg-secondary hover:text-foreground sm:opacity-0 sm:group-hover/msg:opacity-100 focus-visible:opacity-100'
      )}
      title={bookmarked ? '取消标记' : '标记此消息'}
      aria-label={bookmarked ? '取消标记' : '标记此消息'}
      aria-pressed={!!bookmarked}
    >
      <Bookmark className={cn('size-3.5', bookmarked && 'fill-current')} />
      {!compact ? <span>{bookmarked ? '已标记' : '标记'}</span> : null}
    </button>
  )
}

function FoldDataCard({
  item,
  msgKey,
  bookmarked,
  highlighted,
  searchQuery,
  activeSearchHit,
  onToggleBookmark
}: {
  item: Extract<ChatItem, { kind: 'data' }>
  msgKey?: string
  bookmarked?: boolean
  highlighted?: boolean
  searchQuery?: string
  activeSearchHit?: boolean
  onToggleBookmark?: () => void
}) {
  const [open, setOpen] = useState(item.open)

  useEffect(() => {
    if (activeSearchHit) setOpen(true)
  }, [activeSearchHit])

  const Icon =
    item.subtype === 'proactive'
      ? Sparkles
      : item.subtype === 'workspace'
        ? Radio
        : item.subtype === 'teammate'
          ? Bot
          : item.subtype === 'background'
            ? Activity
            : item.subtype === 'loop'
              ? Clock
              : item.subtype === 'permission'
                ? ShieldAlert
                : FileCode2

  return (
    <div data-msg-key={msgKey} className={cn('group/msg scroll-mt-16', highlighted && 'qb-msg-highlight')}>
      <Collapsible.Root
        open={open}
        onOpenChange={setOpen}
        className={cn(
          'my-1 overflow-hidden rounded-xl border border-border/60 bg-card/55',
          bookmarked && 'border-primary/45'
        )}
      >
        <div className="flex items-center">
          <Collapsible.Trigger asChild>
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-[12px] transition-colors hover:bg-secondary/35"
            >
              <ChevronRight
                className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')}
              />
              <Icon className="size-3.5 shrink-0 text-primary/80" />
              <span className="shrink-0 font-medium text-foreground">
                <HighlightText text={item.label} query={searchQuery} active={activeSearchHit} />
              </span>
              {item.summary ? (
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  <HighlightText text={item.summary} query={searchQuery} active={activeSearchHit} />
                </span>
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
          {onToggleBookmark ? (
            <div className="pr-1.5">
              <BookmarkButton bookmarked={bookmarked} onClick={onToggleBookmark} compact />
            </div>
          ) : null}
        </div>
        <Collapsible.Content className="space-y-1.5 border-t border-border/50 px-3 py-2">
          {item.meta ? (
            <div className="text-[11px] text-muted-foreground">
              <HighlightText text={item.meta} query={searchQuery} active={activeSearchHit} />
            </div>
          ) : null}
          <pre className="max-h-72 overflow-auto rounded-md border border-border/50 bg-background/70 p-2.5 text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
            <HighlightText
              text={prettyMaybeJson(unfenceUntrusted(item.detail))}
              query={searchQuery}
              active={activeSearchHit}
            />
          </pre>
        </Collapsible.Content>
      </Collapsible.Root>
    </div>
  )
}

export const MessageItem = memo(function MessageItem({
  item,
  msgKey,
  busy,
  bookmarked,
  highlighted,
  searchQuery,
  activeSearchHit,
  onToggleBookmark,
  onRewind,
  onCancelSoft,
  onSendPendingSoft,
  onWithdrawPendingSoft
}: {
  item: ChatItem
  msgKey?: string
  busy?: boolean
  bookmarked?: boolean
  highlighted?: boolean
  searchQuery?: string
  activeSearchHit?: boolean
  onToggleBookmark?: () => void
  onRewind?: (historyIndex: number, text: string) => void
  onCancelSoft?: () => void
  onSendPendingSoft?: (itemId: number) => void
  onWithdrawPendingSoft?: (itemId: number) => void
}) {
  const openLightbox = useContext(MediaLightboxContext)
  const openFile = useContext(FileLinkContext)

  if (item.kind === 'user') {
    const canRewind = !busy && !item.pending && typeof item.historyIndex === 'number' && item.historyIndex >= 1 && !!onRewind
    const timeText = formatMsgTime(item.timestamp)
    return (
      <div
        data-msg-key={msgKey}
        className={cn(
          'group/msg flex scroll-mt-16 flex-col items-end gap-1 p-0.5',
          item.pending && 'opacity-75',
          highlighted && 'qb-msg-highlight'
        )}
      >
        <div
          className={cn(
            'max-w-[85%] rounded-2xl rounded-br-sm border border-border/70 bg-secondary/75 px-3.5 py-2.5 text-[13.5px] leading-relaxed text-foreground whitespace-pre-wrap break-words',
            item.soft && !item.urgent && 'border-primary/40 bg-primary/10',
            item.urgent && 'border-[color-mix(in_srgb,var(--qb-wait)_55%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_12%,transparent)]',
            bookmarked && 'border-primary/55'
          )}
        >
          {item.images && item.images.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {item.images.map((img, i) => (
                <img
                  key={`${img.name || 'img'}-${i}`}
                  src={img.dataUrl}
                  alt={img.name || `图片 ${i + 1}`}
                  title={openLightbox ? '点击放大查看' : img.name}
                  onClick={
                    openLightbox
                      ? () => openLightbox({ kind: 'image', src: img.dataUrl, alt: img.name || `图片 ${i + 1}` })
                      : undefined
                  }
                  className={cn(
                    'max-h-48 max-w-[240px] rounded-lg border border-border/60 bg-background/40 object-contain',
                    openLightbox && 'cursor-zoom-in transition-opacity hover:opacity-95'
                  )}
                />
              ))}
            </div>
          ) : null}
          {item.files && item.files.length > 0 ? (
            <div className="mb-1.5 flex flex-wrap gap-1.5">
              {item.files.map((f, i) => (
                <span
                  key={`${f.name}-${i}`}
                  className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground"
                >
                  <FileText className="size-3 shrink-0" />
                  <span className="max-w-[160px] truncate">
                    <HighlightText text={f.name} query={searchQuery} active={activeSearchHit} />
                  </span>
                </span>
              ))}
            </div>
          ) : null}
          {openFile ? (
            splitTextWithFileRefs(item.text).map((seg, idx) =>
              seg.kind === 'file' ? (
                <FileChip key={idx} label={seg.text} path={seg.path} line={seg.line}>
                  <HighlightText text={seg.text} query={searchQuery} active={activeSearchHit} />
                </FileChip>
              ) : (
                <React.Fragment key={idx}>
                  <HighlightText text={seg.text} query={searchQuery} active={activeSearchHit} />
                </React.Fragment>
              )
            )
          ) : (
            <HighlightText text={item.text} query={searchQuery} active={activeSearchHit} />
          )}
        </div>
        <div className="flex items-center gap-1.5 pr-1">
          {timeText ? (
            <span className="font-mono text-[10.5px] text-muted-foreground/70">{timeText}</span>
          ) : null}
          {item.soft ? (
            <span
              className={cn(
                'inline-flex items-center gap-0.5 text-[11px]',
                item.pending && item.softState === 'stopped'
                  ? 'text-[var(--qb-wait)]'
                  : item.urgent
                    ? 'text-[var(--qb-wait)]'
                    : 'text-primary'
              )}
            >
              {item.urgent ? <Zap className="size-3" /> : null}
              <span>
                {item.pending
                  ? item.softState === 'stopped'
                    ? '已停止，未发送'
                    : item.urgent
                      ? '打断中…'
                      : '排队插队中…'
                  : item.urgent
                    ? '已打断注入'
                    : '已插队'}
              </span>
            </span>
          ) : null}
          {item.soft && item.pending && (item.softState === 'stopped' || !busy) && onSendPendingSoft ? (
            <button
              type="button"
              onClick={() => onSendPendingSoft(item.id)}
              className="inline-flex items-center gap-0.5 rounded-md bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/25"
              title="立即发送此消息"
            >
              <ArrowUp className="size-3" />
              <span>立即发送</span>
            </button>
          ) : null}
          {item.soft && item.pending && (onWithdrawPendingSoft || onCancelSoft) ? (
            <button
              type="button"
              onClick={() => (onWithdrawPendingSoft ? onWithdrawPendingSoft(item.id) : onCancelSoft?.())}
              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-destructive transition-colors hover:bg-destructive/10"
              title="撤回并回填到输入框编辑"
            >
              <Undo2 className="size-3" />
              <span>撤回编辑</span>
            </button>
          ) : null}
          {!item.pending && onToggleBookmark ? (
            <BookmarkButton bookmarked={bookmarked} onClick={onToggleBookmark} />
          ) : null}
          {canRewind ? (
            <button
              type="button"
              onClick={() => onRewind(item.historyIndex!, item.text)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground opacity-80 transition-opacity hover:bg-secondary hover:text-foreground sm:opacity-0 sm:group-hover/msg:opacity-100 focus-visible:opacity-100"
              title="撤回此消息及后续对话"
              aria-label="撤回此消息及后续对话"
            >
              <Undo2 className="size-3.5" />
              <span>撤回</span>
            </button>
          ) : null}
          <CopyButton text={item.text} />
        </div>
      </div>
    )
  }

  if (item.kind === 'assistant') {
    return (
      <div
        data-msg-key={msgKey}
        className={cn(
          'group/msg flex scroll-mt-16 flex-col gap-1 rounded-xl p-0.5',
          bookmarked && 'border-l-2 border-primary/60 pl-2.5',
          highlighted && 'qb-msg-highlight'
        )}
      >
        <div className="min-w-0 px-0.5">
          {item.images && item.images.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-2">
              {item.images.map((img, i) => (
                <img
                  key={`${img.name || 'out'}-${i}`}
                  src={img.dataUrl}
                  alt={img.name || `输出图片 ${i + 1}`}
                  title={openLightbox ? '点击放大查看' : img.name}
                  onClick={
                    openLightbox
                      ? () => openLightbox({ kind: 'image', src: img.dataUrl, alt: img.name || `输出图片 ${i + 1}` })
                      : undefined
                  }
                  className={cn(
                    'max-h-80 max-w-full rounded-xl border border-border/60 bg-background/40 object-contain',
                    openLightbox && 'cursor-zoom-in transition-opacity hover:opacity-95'
                  )}
                />
              ))}
            </div>
          ) : null}
          {item.text ? (
            <MarkdownRenderer
              content={item.text}
              streaming={item.streaming}
              highlightQuery={searchQuery}
              activeHighlight={activeSearchHit}
            />
          ) : null}
        </div>
        {!item.streaming && (item.text || item.images?.length) ? (
          <div className="flex items-center gap-1 pt-0.5">
            {onToggleBookmark ? <BookmarkButton bookmarked={bookmarked} onClick={onToggleBookmark} /> : null}
            {item.text ? <CopyButton text={item.text} /> : null}
          </div>
        ) : null}
      </div>
    )
  }

  if (item.kind === 'data') {
    return (
      <FoldDataCard
        item={item}
        msgKey={msgKey}
        bookmarked={bookmarked}
        highlighted={highlighted}
        searchQuery={searchQuery}
        activeSearchHit={activeSearchHit}
        onToggleBookmark={onToggleBookmark}
      />
    )
  }

  if (item.kind === 'notice') {
    return (
      <div
        data-msg-key={msgKey}
        className={cn('group/msg flex scroll-mt-16 items-center justify-center gap-1 py-1', highlighted && 'qb-msg-highlight')}
      >
        <div
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11.5px]',
            item.tone === 'error'
              ? 'border-destructive/40 bg-destructive/10 text-destructive'
              : item.tone === 'info'
                ? 'border-border/70 bg-card text-muted-foreground'
                : 'border-border/50 bg-secondary/45 text-muted-foreground',
            bookmarked && 'border-primary/50'
          )}
        >
          <Info className="size-3.5 shrink-0" />
          <span className="break-words">
            <HighlightText text={item.text} query={searchQuery} active={activeSearchHit} />
          </span>
        </div>
        {onToggleBookmark ? <BookmarkButton bookmarked={bookmarked} onClick={onToggleBookmark} compact /> : null}
      </div>
    )
  }

  return null
})

export const SilentPatrolGroup = memo(function SilentPatrolGroup({
  msgKey,
  turnCount,
  entries,
  bookmarked,
  highlighted,
  searchQuery,
  activeSearchHit,
  onToggleBookmark
}: {
  msgKey?: string
  turnCount: number
  entries: RawDisplayEntry[]
  bookmarked?: boolean
  highlighted?: boolean
  searchQuery?: string
  activeSearchHit?: boolean
  onToggleBookmark?: () => void
}) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (activeSearchHit) setOpen(true)
  }, [activeSearchHit])

  let latestTs: string | null = null
  for (let i = entries.length - 1; i >= 0 && !latestTs; i -= 1) {
    const sub = entries[i]
    if (sub.kind === 'activity') {
      for (let j = sub.items.length - 1; j >= 0; j -= 1) {
        if (sub.items[j].timestamp) {
          latestTs = sub.items[j].timestamp || null
          break
        }
      }
    } else if (sub.item.timestamp) {
      latestTs = sub.item.timestamp
    }
  }
  const timeText = formatMsgTime(latestTs)

  return (
    <div
      data-msg-key={msgKey}
      data-testid="silent-patrol-group"
      className={cn('group/msg scroll-mt-16', highlighted && 'qb-msg-highlight')}
    >
      <Collapsible.Root
        open={open}
        onOpenChange={setOpen}
        className={cn(
          'my-0.5 overflow-hidden rounded-xl border border-border/40 bg-secondary/20 transition-colors',
          open && 'border-border/65 bg-card/45',
          bookmarked && 'border-primary/45'
        )}
      >
        <div className="flex items-center">
          <Collapsible.Trigger asChild>
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left text-[11.5px] text-muted-foreground transition-colors hover:bg-secondary/35 hover:text-foreground"
            >
              <ChevronRight
                className={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')}
              />
              <Clock className="size-3 shrink-0 opacity-75" />
              <span className="min-w-0 flex-1 truncate">
                已折叠 {turnCount} 条后台静默巡检
              </span>
              {timeText ? (
                <span className="shrink-0 font-mono text-[10px] opacity-70">{timeText}</span>
              ) : null}
            </button>
          </Collapsible.Trigger>
          {onToggleBookmark ? (
            <div className="pr-1.5">
              <BookmarkButton bookmarked={bookmarked} onClick={onToggleBookmark} compact />
            </div>
          ) : null}
        </div>
        <Collapsible.Content className="space-y-2 border-t border-border/40 px-2.5 py-2">
          {entries.map((sub) =>
            sub.kind === 'activity' ? (
              <ChainOfThought
                key={sub.key}
                items={sub.items}
                searchQuery={searchQuery}
                activeSearchHit={activeSearchHit}
              />
            ) : (
              <MessageItem
                key={sub.key}
                item={sub.item}
                searchQuery={searchQuery}
                activeSearchHit={activeSearchHit}
              />
            )
          )}
        </Collapsible.Content>
      </Collapsible.Root>
    </div>
  )
})
