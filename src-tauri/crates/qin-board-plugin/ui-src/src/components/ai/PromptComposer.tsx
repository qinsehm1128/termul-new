import * as Popover from '@radix-ui/react-popover'
import {
  ArrowUp,
  Minimize2,
  MoreHorizontal,
  Pencil,
  Settings2,
  Slash,
  Square,
  Trash2
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildSlashSections } from '@qb/core/slash'
import type {
  ModelRouteInfo,
  PermissionMode,
  SlashCatalogItem,
  SlashEntry,
  UsageTotals
} from '@qb/core/types'
import { cn, formatTokens } from '@qb/core/utils'
import { EffortPicker, ModelPicker, PermissionToggle } from './ModelEffortControls'

export interface PromptComposerProps {
  disabled: boolean
  busy: boolean
  isCommander: boolean
  models: string[]
  routes: ModelRouteInfo[]
  currentModel: string | null
  currentEffort: string | null
  permissionMode: PermissionMode
  usage: UsageTotals | null
  skills: SlashCatalogItem[]
  commands: SlashCatalogItem[]
  onSend: (text: string) => void
  onStop: () => void
  onSelectModel: (model: string) => void
  onSelectEffort: (effort: string) => void
  onTogglePermission: (mode: PermissionMode) => void
  onCompact: () => void
  onClear: () => void
  onRename: () => void
  onOpenCommanderSettings?: () => void
}

export function PromptComposer({
  disabled,
  busy,
  isCommander,
  models,
  routes,
  currentModel,
  currentEffort,
  permissionMode,
  usage,
  skills,
  commands,
  onSend,
  onStop,
  onSelectModel,
  onSelectEffort,
  onTogglePermission,
  onCompact,
  onClear,
  onRename,
  onOpenCommanderSettings
}: PromptComposerProps) {
  const [text, setText] = useState('')
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [moreOpen, setMoreOpen] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const sections = useMemo(() => {
    if (disabled || slashDismissed || !text.startsWith('/')) return []
    return buildSlashSections(text, {
      models,
      currentModel,
      currentEffort,
      permissionMode,
      skills,
      commands
    })
  }, [disabled, slashDismissed, text, models, currentModel, currentEffort, permissionMode, skills, commands])

  const flatEntries = useMemo(() => sections.flatMap((sec) => sec.items), [sections])

  useEffect(() => {
    if (slashIdx >= flatEntries.length) setSlashIdx(0)
  }, [flatEntries.length, slashIdx])

  const autoResize = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [])

  useEffect(() => {
    autoResize()
  }, [text, autoResize])

  const applySlashEntry = useCallback(
    (entry: SlashEntry) => {
      if (entry.kind === 'model' && entry.value) {
        setText('')
        onSelectModel(entry.value)
        return
      }
      if (entry.kind === 'effort' && entry.value) {
        setText('')
        onSelectEffort(entry.value)
        return
      }
      if (entry.kind === 'action') {
        if (entry.action === 'compact') {
          setText('')
          onCompact()
          return
        }
        if (entry.action === 'clear') {
          setText('')
          onClear()
          return
        }
      }
      if (entry.insert) {
        setText(entry.insert)
        setSlashDismissed(false)
        textareaRef.current?.focus()
      }
    },
    [onSelectModel, onSelectEffort, onCompact, onClear]
  )

  const submit = useCallback(() => {
    const trimmed = text.trim()
    if (!trimmed || disabled) return
    if (trimmed === '/compact') {
      setText('')
      onCompact()
      return
    }
    if (trimmed === '/clear') {
      setText('')
      onClear()
      return
    }
    if (trimmed.startsWith('/model ')) {
      const target = trimmed.slice(7).trim()
      if (target) {
        setText('')
        onSelectModel(target)
        return
      }
    }
    if (trimmed.startsWith('/effort ') || trimmed.startsWith('/thinking ')) {
      const target = trimmed.replace(/^\/(?:effort|thinking)\s+/, '').trim()
      if (target) {
        setText('')
        onSelectEffort(target)
        return
      }
    }
    setText('')
    setSlashDismissed(false)
    onSend(trimmed)
  }, [text, disabled, onCompact, onClear, onSelectModel, onSelectEffort, onSend])

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing) return
      if (flatEntries.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setSlashIdx((i) => (i + 1) % flatEntries.length)
          return
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          setSlashIdx((i) => (i - 1 + flatEntries.length) % flatEntries.length)
          return
        }
        if (e.key === 'Tab') {
          e.preventDefault()
          const entry = flatEntries[slashIdx]
          if (entry) applySlashEntry(entry)
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          setSlashDismissed(true)
          return
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          const entry = flatEntries[slashIdx]
          if (entry && (entry.kind === 'model' || entry.kind === 'effort' || entry.kind === 'action')) {
            e.preventDefault()
            applySlashEntry(entry)
            return
          }
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        submit()
      }
    },
    [flatEntries, slashIdx, applySlashEntry, submit]
  )

  let cursor = 0

  return (
    <footer className="shrink-0 border-t border-border/60 bg-background/90 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-sm">
      <div className="relative mx-auto max-w-3xl">
        {flatEntries.length > 0 ? (
          <div
            role="listbox"
            aria-label="斜线命令"
            className="absolute bottom-full left-0 right-0 z-40 mb-2 max-h-72 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-2xl"
          >
            {sections.map((sec) => (
              <div key={sec.title} className="mb-1 last:mb-0">
                <div className="px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {sec.title}
                </div>
                {sec.items.map((item) => {
                  const idx = cursor++
                  const selected = idx === slashIdx
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onMouseDown={(e) => {
                        e.preventDefault()
                        applySlashEntry(item)
                      }}
                      onMouseEnter={() => setSlashIdx(idx)}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors',
                        selected ? 'bg-primary/15 text-foreground' : 'text-foreground/90 hover:bg-secondary/60'
                      )}
                    >
                      <span className="shrink-0 font-mono font-medium text-primary">{item.title}</span>
                      {item.sub ? <span className="min-w-0 flex-1 truncate text-muted-foreground">{item.sub}</span> : <span className="flex-1" />}
                      {item.badge ? (
                        <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[10.5px] text-muted-foreground">
                          {item.badge}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        ) : null}

        <div className="rounded-2xl border border-border/80 bg-card shadow-sm transition-colors focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/15">
          <div className="px-3.5 pt-2.5 pb-1.5">
            <textarea
              ref={textareaRef}
              rows={1}
              value={text}
              disabled={disabled}
              onChange={(e) => {
                setText(e.target.value)
                setSlashDismissed(false)
              }}
              onKeyDown={onKeyDown}
              placeholder={
                busy
                  ? '输入追问以排队插队，或按停止中止当前轮次…'
                  : isCommander
                    ? '向主总控下达跨项目任务，或输入 / 呼出命令…'
                    : '输入消息，或输入 / 切换模型与调用技能…'
              }
              aria-label="消息输入框"
              className="max-h-44 min-h-[26px] w-full resize-none bg-transparent text-[13.5px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/40 px-2.5 py-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  setText((prev) => (prev.startsWith('/') ? '' : `/${prev}`))
                  setSlashDismissed(false)
                  textareaRef.current?.focus()
                }}
                className="inline-flex size-9 items-center justify-center rounded-lg border border-border/70 bg-secondary/40 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40 sm:size-7"
                title="斜线命令与技能 (/)"
                aria-label="斜线命令与技能"
              >
                <Slash className="size-3.5" />
              </button>

              <ModelPicker
                models={models}
                routes={routes}
                current={currentModel}
                disabled={disabled}
                onSelect={(m) => {
                  if (m) onSelectModel(m)
                }}
              />

              <EffortPicker current={currentEffort} disabled={disabled} onSelect={onSelectEffort} />

              <PermissionToggle mode={permissionMode} disabled={disabled} onToggle={onTogglePermission} />
            </div>

            <div className="flex items-center gap-1.5">
              {usage && (usage.input > 0 || usage.output > 0) ? (
                <span
                  className="hidden font-mono text-[11px] text-muted-foreground sm:inline"
                  title={`输入 ${usage.input.toLocaleString()} · 输出 ${usage.output.toLocaleString()}`}
                >
                  {formatTokens(usage.input)}↑ {formatTokens(usage.output)}↓
                </span>
              ) : null}

              <Popover.Root open={moreOpen} onOpenChange={setMoreOpen}>
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    disabled={disabled}
                    className="inline-flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40 sm:size-7"
                    title="会话操作"
                    aria-label="会话操作"
                  >
                    <MoreHorizontal className="size-4" />
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content
                    side="top"
                    align="end"
                    sideOffset={6}
                    className="z-50 w-44 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-xl"
                  >
                    {isCommander && onOpenCommanderSettings ? (
                      <button
                        type="button"
                        onClick={() => {
                          setMoreOpen(false)
                          onOpenCommanderSettings()
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] hover:bg-secondary"
                      >
                        <Settings2 className="size-3.5 text-primary" />
                        <span>总控默认配置</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false)
                        onCompact()
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] hover:bg-secondary"
                    >
                      <Minimize2 className="size-3.5 text-muted-foreground" />
                      <span>压缩上下文</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false)
                        onRename()
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] hover:bg-secondary"
                    >
                      <Pencil className="size-3.5 text-muted-foreground" />
                      <span>重命名会话</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false)
                        onClear()
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-destructive hover:bg-destructive/10"
                    >
                      <Trash2 className="size-3.5" />
                      <span>清空对话</span>
                    </button>
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>

              {busy ? (
                <button
                  type="button"
                  onClick={onStop}
                  className="inline-flex h-9 items-center gap-1 rounded-lg bg-destructive/15 px-2.5 text-[12px] font-medium text-destructive transition-colors hover:bg-destructive/25 sm:h-7"
                  title="停止当前生成"
                >
                  <Square className="size-3 fill-current" />
                  <span>停止</span>
                </button>
              ) : null}

              <button
                type="button"
                disabled={disabled || !text.trim()}
                onClick={submit}
                className="inline-flex h-9 items-center gap-1 rounded-lg bg-primary px-2.5 text-[12px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-35 sm:h-7"
                title={busy ? '排队追加发送' : '发送 (Enter)'}
              >
                <ArrowUp className="size-3.5" />
                <span>{busy ? '追加' : '发送'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </footer>
  )
}
