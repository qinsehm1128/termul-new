import * as Popover from '@radix-ui/react-popover'
import {
  ArrowUp,
  FileText,
  Minimize2,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Plus,
  Settings2,
  Slash,
  Square,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildSlashSections } from '@qb/core/slash'
import type {
  ExternalDraft,
  FileAttachment,
  ImageAttachment,
  ModelRouteInfo,
  PermissionMode,
  SendPayload,
  SlashCatalogItem,
  SlashEntry,
  UsageTotals
} from '@qb/core/types'
import { cn, formatTokens } from '@qb/core/utils'
import { EffortPicker, ModelPicker, PermissionToggle } from './ModelEffortControls'

const MAX_IMAGES = 6
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_FILES = 5
const MAX_FILE_BYTES = 512 * 1024
const TEXT_EXT_RE =
  /\.(txt|md|markdown|json|jsonl|ts|tsx|js|jsx|mjs|cjs|rs|py|swift|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|css|scss|less|html|htm|xml|svg|yml|yaml|toml|ini|conf|cfg|env|csv|tsv|log|sh|bash|zsh|fish|sql|graphql|proto|dockerfile|makefile)$/i

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

function isLikelyTextFile(file: File): boolean {
  if (file.type.startsWith('text/')) return true
  if (
    file.type === 'application/json' ||
    file.type === 'application/xml' ||
    file.type === 'application/javascript' ||
    file.type === 'application/x-yaml' ||
    file.type === 'application/toml'
  ) {
    return true
  }
  return TEXT_EXT_RE.test(file.name)
}

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

function readAsText(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.readAsText(file)
  })
}

export interface PromptComposerProps {
  disabled: boolean
  busy: boolean
  isCommander: boolean
  models: string[]
  routes: ModelRouteInfo[]
  currentModel: string | null
  currentProvider?: string | null
  currentEffort: string | null
  permissionMode: PermissionMode
  usage: UsageTotals | null
  skills: SlashCatalogItem[]
  commands: SlashCatalogItem[]
  pendingSoftCount?: number
  externalDraft?: ExternalDraft | null
  /** Tailwind max-width class for the composer column, matching the transcript. */
  columnClass?: string
  onSend: (payload: SendPayload) => void
  onStop: () => void
  onCancelSoftInterrupts?: () => void
  onNotice?: (message: string) => void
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
  currentProvider,
  currentEffort,
  permissionMode,
  usage,
  skills,
  commands,
  pendingSoftCount = 0,
  externalDraft,
  columnClass = 'max-w-3xl',
  onSend,
  onStop,
  onCancelSoftInterrupts,
  onNotice,
  onSelectModel,
  onSelectEffort,
  onTogglePermission,
  onCompact,
  onClear,
  onRename,
  onOpenCommanderSettings
}: PromptComposerProps) {
  const [text, setText] = useState('')
  const [images, setImages] = useState<ImageAttachment[]>([])
  const [files, setFiles] = useState<FileAttachment[]>([])
  const [dragging, setDragging] = useState(false)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [moreOpen, setMoreOpen] = useState(false)
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const lastDraftSeqRef = useRef<number>(0)

  useEffect(() => {
    if (!externalDraft || externalDraft.seq === lastDraftSeqRef.current) return
    lastDraftSeqRef.current = externalDraft.seq
    if (externalDraft.append) {
      setText((prev) => (prev && !/\s$/.test(prev) ? `${prev} ${externalDraft.text}` : `${prev}${externalDraft.text}`))
    } else {
      setText(externalDraft.text)
    }
    if (externalDraft.images && externalDraft.images.length > 0) {
      setImages((prev) => [...prev, ...externalDraft.images!].slice(0, MAX_IMAGES))
    }
    setSlashDismissed(true)
    textareaRef.current?.focus()
  }, [externalDraft])

  const sections = useMemo(() => {
    if (disabled || slashDismissed || !text.startsWith('/')) return []
    return buildSlashSections(text, {
      models,
      routes,
      currentModel,
      currentProvider,
      currentEffort,
      permissionMode,
      skills,
      commands
    })
  }, [disabled, slashDismissed, text, models, routes, currentModel, currentProvider, currentEffort, permissionMode, skills, commands])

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

  const ingestFiles = useCallback(
    async (incoming: File[]) => {
      if (!incoming.length || disabled) return
      const nextImgs: ImageAttachment[] = []
      const nextFiles: FileAttachment[] = []

      for (const file of incoming) {
        if (file.type.startsWith('image/')) {
          if (images.length + nextImgs.length >= MAX_IMAGES) {
            onNotice?.(`单次最多附加 ${MAX_IMAGES} 张图片`)
            break
          }
          if (file.size > MAX_IMAGE_BYTES) {
            onNotice?.(`图片 ${file.name || ''} 超过 10MB 上限`)
            continue
          }
          try {
            const dataUrl = await readAsDataUrl(file)
            const comma = dataUrl.indexOf(',')
            if (comma === -1) continue
            const base64 = dataUrl.slice(comma + 1)
            nextImgs.push({
              id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
              name: file.name || `image-${Date.now()}.png`,
              mediaType: file.type || 'image/png',
              base64,
              previewUrl: dataUrl,
              size: file.size
            })
          } catch {
            onNotice?.(`读取图片 ${file.name || ''} 失败`)
          }
          continue
        }

        if (files.length + nextFiles.length >= MAX_FILES) {
          onNotice?.(`单次最多附加 ${MAX_FILES} 个文件`)
          break
        }
        if (file.size > MAX_FILE_BYTES) {
          onNotice?.(`文件 ${file.name} 超过 512KB，请缩小后重试`)
          continue
        }
        if (!isLikelyTextFile(file)) {
          onNotice?.(`暂不支持直接附加二进制文件 ${file.name}（支持图片与代码/文本文件）`)
          continue
        }
        try {
          const content = await readAsText(file)
          nextFiles.push({
            id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
            name: file.name || 'attachment.txt',
            mimeType: file.type || 'text/plain',
            size: file.size,
            textContent: content
          })
        } catch {
          onNotice?.(`读取文件 ${file.name} 失败`)
        }
      }

      if (nextImgs.length) setImages((prev) => [...prev, ...nextImgs])
      if (nextFiles.length) setFiles((prev) => [...prev, ...nextFiles])
    },
    [disabled, images.length, files.length, onNotice]
  )

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(e.clipboardData?.items || [])
      const pastedFiles: File[] = []
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile()
          if (f) pastedFiles.push(f)
        }
      }
      if (pastedFiles.length > 0) {
        e.preventDefault()
        void ingestFiles(pastedFiles)
      }
    },
    [ingestFiles]
  )

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault()
      setDragging(false)
      const dropped = Array.from(e.dataTransfer?.files || [])
      if (dropped.length > 0) void ingestFiles(dropped)
    },
    [ingestFiles]
  )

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

  const hasContent = Boolean(text.trim() || images.length > 0 || files.length > 0)

  const submitWithMode = useCallback(
    (explicitMode?: 'send' | 'queue' | 'urgent') => {
      const trimmed = text.trim()
      if (disabled || (!trimmed && images.length === 0 && files.length === 0)) return

      if (!images.length && !files.length) {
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
      }

      // A running turn no longer blocks image attachments: the payload is queued (`queue`) or
      // injected (`urgent`) through `soft_interrupt`, which carries `images` alongside the text so
      // the backend delivers them in order when the current turn yields.
      const mode: 'send' | 'queue' | 'urgent' = explicitMode || (busy ? 'queue' : 'send')

      const fileBlocks = files.map((f) => `[Attached file: ${f.name}]\n\`\`\`\n${f.textContent}\n\`\`\``)
      const combinedText = [trimmed, ...fileBlocks].filter(Boolean).join('\n\n')
      const finalText = combinedText || (images.length > 0 ? '请查看附带的图片。' : '')

      const payload: SendPayload = {
        text: finalText,
        images: images.length ? images.map((img) => [img.mediaType, img.base64]) : undefined,
        attachments: [
          ...images.map((img) => ({
            name: img.name,
            previewUrl: img.previewUrl,
            kind: 'image' as const,
            size: img.size
          })),
          ...files.map((f) => ({ name: f.name, kind: 'file' as const, size: f.size }))
        ],
        mode
      }

      setText('')
      setImages([])
      setFiles([])
      setSlashDismissed(false)
      onSend(payload)
    },
    [text, images, files, disabled, busy, onCompact, onClear, onSelectModel, onSelectEffort, onSend]
  )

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
      if (e.key === 'Enter' && e.altKey && busy) {
        e.preventDefault()
        submitWithMode('urgent')
        return
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        submitWithMode()
      }
    },
    [flatEntries, slashIdx, applySlashEntry, submitWithMode, busy]
  )

  let cursor = 0

  return (
    <footer className="shrink-0 border-t border-border/60 bg-background/90 px-2 pt-1.5 pb-[max(0.45rem,env(safe-area-inset-bottom))] backdrop-blur-sm sm:px-4 sm:pt-3 sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div className={cn('relative mx-auto', columnClass)}>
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

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,.txt,.md,.json,.jsonl,.ts,.tsx,.js,.jsx,.rs,.py,.swift,.go,.java,.c,.cpp,.h,.css,.html,.xml,.yml,.yaml,.toml,.csv,.log,.sh,.sql"
          className="hidden"
          onChange={(e) => {
            const picked = Array.from(e.target.files || [])
            e.target.value = ''
            if (picked.length > 0) void ingestFiles(picked)
          }}
        />

        <div
          onDragOver={(e) => {
            e.preventDefault()
            if (!disabled) setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          className={cn(
            'rounded-2xl border bg-card shadow-sm transition-colors focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/15',
            dragging ? 'border-primary ring-2 ring-primary/25' : 'border-border/80'
          )}
        >
          {images.length > 0 || files.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 border-b border-border/40 px-3 pt-2.5 pb-2">
              {images.map((img) => (
                <div key={img.id} className="group relative overflow-hidden rounded-lg border border-border/70 bg-secondary/40">
                  <img src={img.previewUrl} alt={img.name} className="size-12 object-cover" />
                  <button
                    type="button"
                    onClick={() => setImages((prev) => prev.filter((item) => item.id !== img.id))}
                    className="absolute right-0.5 top-0.5 inline-flex size-4 items-center justify-center rounded-full bg-background/85 text-foreground shadow hover:bg-destructive hover:text-destructive-foreground"
                    aria-label={`移除 ${img.name}`}
                  >
                    <X className="size-3" />
                  </button>
                </div>
              ))}
              {files.map((f) => (
                <span
                  key={f.id}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-secondary/45 px-2 py-1 text-[11.5px] text-foreground"
                >
                  <FileText className="size-3.5 shrink-0 text-primary" />
                  <span className="max-w-[140px] truncate">{f.name}</span>
                  <span className="text-[10.5px] text-muted-foreground">{formatSize(f.size)}</span>
                  <button
                    type="button"
                    onClick={() => setFiles((prev) => prev.filter((item) => item.id !== f.id))}
                    className="ml-0.5 text-muted-foreground hover:text-destructive"
                    aria-label={`移除 ${f.name}`}
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          {pendingSoftCount > 0 && onCancelSoftInterrupts ? (
            <div className="flex items-center justify-between gap-2 border-b border-border/40 px-2.5 py-1 text-[11px] text-primary sm:hidden">
              <span>排队插队中（{pendingSoftCount}）</span>
              <button
                type="button"
                onClick={onCancelSoftInterrupts}
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-destructive hover:bg-destructive/10"
              >
                <X className="size-3" />
                <span>撤回</span>
              </button>
            </div>
          ) : null}

          {/* Mobile: compact 1-row input (left '+' popover + textarea + right icon send/stop). Desktop: textarea above full toolbar. */}
          <div className="flex items-end gap-1.5 px-2 py-1.5 sm:block sm:px-3.5 sm:pt-2.5 sm:pb-1.5">
            <Popover.Root open={mobileToolsOpen} onOpenChange={setMobileToolsOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  disabled={disabled}
                  className={cn(
                    'inline-flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-secondary/45 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40 sm:hidden',
                    mobileToolsOpen && 'border-primary/50 bg-primary/15 text-primary'
                  )}
                  title="附件、模型与会话选项"
                  aria-label="附件、模型与会话选项"
                >
                  <Plus className={cn('size-4 transition-transform', mobileToolsOpen && 'rotate-45')} />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  side="top"
                  align="start"
                  sideOffset={8}
                  className="z-50 w-[min(92vw,320px)] space-y-2.5 rounded-2xl border border-border bg-popover p-2.5 text-popover-foreground shadow-2xl"
                >
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setMobileToolsOpen(false)
                        fileInputRef.current?.click()
                      }}
                      className="flex items-center justify-center gap-1.5 rounded-xl border border-border/70 bg-secondary/45 px-2.5 py-2 text-[12px] text-foreground hover:bg-secondary disabled:opacity-40"
                    >
                      <Paperclip className="size-3.5 text-primary" />
                      <span>图片 / 文件</span>
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setMobileToolsOpen(false)
                        setText((prev) => (prev.startsWith('/') ? '' : `/${prev}`))
                        setSlashDismissed(false)
                        textareaRef.current?.focus()
                      }}
                      className="flex items-center justify-center gap-1.5 rounded-xl border border-border/70 bg-secondary/45 px-2.5 py-2 text-[12px] text-foreground hover:bg-secondary disabled:opacity-40"
                    >
                      <Slash className="size-3.5 text-primary" />
                      <span>命令 / 技能</span>
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-2">
                    <ModelPicker
                      models={models}
                      routes={routes}
                      current={currentModel}
                      currentProvider={currentProvider}
                      disabled={disabled}
                      onSelect={(m) => {
                        if (m) onSelectModel(m)
                      }}
                    />
                    <EffortPicker current={currentEffort} disabled={disabled} onSelect={onSelectEffort} />
                    <PermissionToggle mode={permissionMode} disabled={disabled} onToggle={onTogglePermission} />
                  </div>

                  <div className="grid grid-cols-2 gap-1 border-t border-border/50 pt-2">
                    {isCommander && onOpenCommanderSettings ? (
                      <button
                        type="button"
                        onClick={() => {
                          setMobileToolsOpen(false)
                          onOpenCommanderSettings()
                        }}
                        className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] hover:bg-secondary"
                      >
                        <Settings2 className="size-3.5 text-primary" />
                        <span>总控配置</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => {
                        setMobileToolsOpen(false)
                        onCompact()
                      }}
                      className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] hover:bg-secondary"
                    >
                      <Minimize2 className="size-3.5 text-muted-foreground" />
                      <span>压缩上下文</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMobileToolsOpen(false)
                        onRename()
                      }}
                      className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] hover:bg-secondary"
                    >
                      <Pencil className="size-3.5 text-muted-foreground" />
                      <span>重命名</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMobileToolsOpen(false)
                        onClear()
                      }}
                      className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] text-destructive hover:bg-destructive/10"
                    >
                      <Trash2 className="size-3.5" />
                      <span>清空对话</span>
                    </button>
                  </div>

                  {usage && (usage.input > 0 || usage.output > 0) ? (
                    <div className="border-t border-border/50 pt-1.5 text-right font-mono text-[10.5px] text-muted-foreground">
                      {formatTokens(usage.input)}↑ {formatTokens(usage.output)}↓
                    </div>
                  ) : null}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            <textarea
              ref={textareaRef}
              rows={1}
              value={text}
              disabled={disabled}
              onPaste={handlePaste}
              onChange={(e) => {
                setText(e.target.value)
                setSlashDismissed(false)
              }}
              onKeyDown={onKeyDown}
              placeholder={busy ? '输入插队消息…' : isCommander ? '向主总控下达任务…' : '输入消息…'}
              aria-label="消息输入框"
              className="max-h-28 min-h-[28px] min-w-0 flex-1 resize-none bg-transparent py-1 text-[14px] leading-snug text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50 sm:max-h-44 sm:min-h-[26px] sm:w-full sm:py-0 sm:text-[13.5px] sm:leading-relaxed"
            />

            <div className="flex shrink-0 items-center gap-1 sm:hidden">
              {busy ? (
                <button
                  type="button"
                  onClick={onStop}
                  className="inline-flex size-8 items-center justify-center rounded-xl bg-destructive/15 text-destructive transition-colors hover:bg-destructive/25"
                  title="停止当前生成"
                  aria-label="停止当前生成"
                >
                  <Square className="size-3.5 fill-current" />
                </button>
              ) : null}

              {busy && hasContent ? (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => submitWithMode('urgent')}
                  className="inline-flex size-8 items-center justify-center rounded-xl border border-[color-mix(in_srgb,var(--qb-wait)_50%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_16%,transparent)] text-[var(--qb-wait)] disabled:opacity-35"
                  title="立即打断"
                  aria-label="立即打断"
                >
                  <Zap className="size-3.5" />
                </button>
              ) : null}

              <button
                type="button"
                disabled={disabled || !hasContent}
                onClick={() => submitWithMode()}
                className="inline-flex size-8 items-center justify-center rounded-xl bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-35"
                title={busy ? '排队插队' : '发送'}
                aria-label={busy ? '排队插队' : '发送'}
              >
                <ArrowUp className="size-4" />
              </button>
            </div>
          </div>

          <div className="hidden flex-wrap items-center justify-between gap-2 border-t border-border/40 px-2.5 py-1.5 sm:flex">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={disabled}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex size-9 items-center justify-center rounded-lg border border-border/70 bg-secondary/40 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40 sm:size-7"
                title="附加图片或文件（也支持直接粘贴图片）"
                aria-label="附加图片或文件"
              >
                <Paperclip className="size-3.5" />
              </button>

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
                currentProvider={currentProvider}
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

              {pendingSoftCount > 0 && onCancelSoftInterrupts ? (
                <button
                  type="button"
                  onClick={onCancelSoftInterrupts}
                  className="inline-flex h-9 items-center gap-1 rounded-lg border border-border/70 bg-secondary/60 px-2 text-[11.5px] text-muted-foreground hover:bg-secondary hover:text-foreground sm:h-7"
                  title="撤回全部排队中的插队消息"
                >
                  <X className="size-3" />
                  <span>撤回插队({pendingSoftCount})</span>
                </button>
              ) : null}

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

              {busy && hasContent ? (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => submitWithMode('urgent')}
                  className="inline-flex h-9 items-center gap-1 rounded-lg border border-[color-mix(in_srgb,var(--qb-wait)_50%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_16%,transparent)] px-2.5 text-[12px] font-medium text-[var(--qb-wait)] transition-opacity hover:opacity-90 disabled:opacity-35 sm:h-7"
                  title="立即打断当前步骤并插入此消息 (Alt+Enter)"
                >
                  <Zap className="size-3.5" />
                  <span>打断</span>
                </button>
              ) : null}

              <button
                type="button"
                disabled={disabled || !hasContent}
                onClick={() => submitWithMode()}
                className="inline-flex h-9 items-center gap-1 rounded-lg bg-primary px-2.5 text-[12px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-35 sm:h-7"
                title={busy ? '排队插队（安全点注入）' : '发送 (Enter)'}
              >
                <ArrowUp className="size-3.5" />
                <span>{busy ? '插队' : '发送'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </footer>
  )
}
