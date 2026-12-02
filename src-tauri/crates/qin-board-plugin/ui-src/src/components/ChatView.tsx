import {
  Activity,
  ArrowDown,
  Check,
  ClipboardCopy,
  CornerUpLeft,
  Folder,
  Loader2,
  Maximize2,
  Minimize2,
  MoveHorizontal,
  PanelRight,
  RotateCcw,
  Settings2,
  ShieldAlert,
  Sparkles
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type ChatState, groupChatItems } from '@qb/core/chat-model'
import { isCommander } from '@qb/core/board-model'
import { type FilesApi, relativeToRoot } from '@qb/core/files'
import type {
  AskAnswerPayload,
  BoardSession,
  ChatItem,
  ChatWidth,
  ModelRouteInfo,
  PermissionMode,
  SendPayload,
  SlashCatalogItem,
  TodoItem
} from '@qb/core/types'
import { basename, cn, stateInfo } from '@qb/core/utils'
import { AskCard } from './ai/AskCard'
import { ChainOfThought } from './ai/ChainOfThought'
import { MessageItem } from './ai/MessageItem'
import { FileLinkContext } from './ai/MarkdownRenderer'
import { PromptComposer } from './ai/PromptComposer'
import { FilePreviewSheet, type PanelTab, type PreviewTarget, SidePanel } from './SidePanel'

const COLUMN_CLASS: Record<ChatWidth, string> = {
  normal: 'max-w-3xl',
  wide: 'max-w-5xl',
  full: 'max-w-none'
}
const NEXT_WIDTH: Record<ChatWidth, ChatWidth> = { normal: 'wide', wide: 'full', full: 'normal' }
const WIDTH_LABEL: Record<ChatWidth, string> = { normal: '标准宽度', wide: '加宽', full: '铺满' }

/** Plain Markdown transcript of user/assistant turns (tool traffic omitted). */
export function transcriptMarkdown(title: string, items: ChatItem[]): string {
  const parts = [`# ${title}`]
  for (const it of items) {
    if (it.kind === 'user' && it.text.trim()) parts.push(`## 用户\n\n${it.text.trim()}`)
    else if (it.kind === 'assistant' && it.text.trim()) parts.push(`## 助手\n\n${it.text.trim()}`)
  }
  return `${parts.join('\n\n')}\n`
}

export function ChatView({
  meta,
  chatState,
  linkState,
  linkError,
  models,
  routes,
  permissionMode,
  skills,
  commands,
  todos,
  todoError,
  todoOpen,
  panelTab,
  panelWidth,
  chatWidth,
  filesApi,
  fsRev,
  parentSession,
  onToggleTodo,
  onPanelTab,
  onPanelWidth,
  onChatWidth,
  onReferencePath,
  onOpenParent,
  onOpenCommanderSettings,
  onSend,
  onStop,
  onCancelSoftInterrupts,
  onRewind,
  onUndoRewind,
  onNotice,
  onRespondPermission,
  onRespondAsk,
  onSelectModel,
  onSelectEffort,
  onTogglePermission,
  onCompact,
  onClear,
  onRename,
  canUndoRewind = false,
  externalDraft = null
}: {
  meta: BoardSession
  chatState: ChatState
  linkState: 'idle' | 'attaching' | 'ready' | 'error'
  linkError: string | null
  models: string[]
  routes: ModelRouteInfo[]
  permissionMode: PermissionMode
  skills: SlashCatalogItem[]
  commands: SlashCatalogItem[]
  todos: TodoItem[] | null
  todoError: string | null
  todoOpen: boolean
  panelTab: PanelTab
  panelWidth: number
  chatWidth: ChatWidth
  filesApi: FilesApi | null
  fsRev: number
  parentSession: BoardSession | null
  onToggleTodo: () => void
  onPanelTab: (tab: PanelTab) => void
  onPanelWidth: (width: number) => void
  onChatWidth: (width: ChatWidth) => void
  onReferencePath: (path: string) => void
  onOpenParent: (parent: BoardSession) => void
  onOpenCommanderSettings: () => void
  onSend: (payload: SendPayload) => void
  onStop: () => void
  onCancelSoftInterrupts: () => void
  onRewind: (historyIndex: number, text: string) => void
  onUndoRewind: () => void
  onNotice: (message: string) => void
  onRespondPermission: (requestId: string, decision: 'allow_once' | 'allow_always' | 'deny') => void
  onRespondAsk: (requestId: string, answers: AskAnswerPayload[], cancelled: boolean) => void
  onSelectModel: (model: string) => void
  onSelectEffort: (effort: string) => void
  onTogglePermission: (mode: PermissionMode) => void
  onCompact: () => void
  onClear: () => void
  onRename: () => void
  canUndoRewind?: boolean
  externalDraft?: { seq: number; text: string; append?: boolean } | null
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [follow, setFollow] = useState(true)
  const [preview, setPreview] = useState<PreviewTarget | null>(null)
  // Live width while dragging; persisted only on release to avoid a storage write per frame.
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  const [copiedAll, setCopiedAll] = useState(false)
  const root = meta.working_dir || null
  const columnClass = COLUMN_CLASS[chatWidth] || COLUMN_CLASS.normal

  const openFileRef = useCallback(
    (path: string, line: number | null) => {
      setPreview({ path: relativeToRoot(root, path), line, mode: 'file' })
    },
    [root]
  )

  useEffect(() => {
    setPreview(null)
  }, [meta.session_id])
  const cmdFlag = isCommander(meta)
  const isHeadless = !!(meta.managed_headless || meta.is_headless)
  const isSub = meta.kind === 'teammate'

  const displayEntries = useMemo(() => groupChatItems(chatState.items), [chatState.items])
  const pendingSoftCount = useMemo(
    () => chatState.items.filter((it) => it.kind === 'user' && it.soft && it.pending).length,
    [chatState.items]
  )
  const info = useMemo(() => {
    if (chatState.asks.length > 0) {
      return stateInfo('waiting_ask')
    }
    if (chatState.busy) {
      return stateInfo(chatState.status && chatState.status !== 'idle' && chatState.status !== 'attached' ? chatState.status : 'streaming')
    }
    if (chatState.bgTasks.length > 0) {
      return stateInfo('background')
    }
    if (chatState.status && chatState.status !== 'attached') {
      return stateInfo(chatState.status)
    }
    return stateInfo(meta.state)
  }, [chatState.asks.length, chatState.busy, chatState.status, chatState.bgTasks.length, meta.state])

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    setFollow(true)
  }, [])

  useEffect(() => {
    if (follow) scrollToBottom()
  }, [chatState.rev, follow, scrollToBottom])

  const onScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64
    setFollow(nearBottom)
  }, [])

  const activeTodoCount = (todos || []).filter((t) => t.status === 'in_progress' || t.status === 'pending').length
  const title =
    chatState.title ||
    meta.title ||
    (cmdFlag ? 'Hub Commander' : isSub ? meta.friendly_name || '子代理' : meta.current_task || '未命名会话')

  const thinkingLabel = chatState.bgTask
    ? `${chatState.bgTask.label}${chatState.bgTask.summary ? ` · ${chatState.bgTask.summary}` : ''}`
    : chatState.phase || chatState.statusDetail || (chatState.busy ? '正在生成…' : null)

  return (
    <main className="flex min-h-0 flex-1 overflow-hidden">
      <section className="relative flex min-w-0 flex-1 flex-col">
        {/* Session Header */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-card/45 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            {cmdFlag ? <Sparkles className="size-4 shrink-0 text-primary" /> : null}
            <h1 className="truncate text-[14px] font-semibold text-foreground" title={`${title}\n${meta.session_id}`}>
              {title}
            </h1>
            {isSub ? (
              <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[10.5px] text-muted-foreground">
                子代理{meta.role ? ` · ${meta.role}` : ''}
              </span>
            ) : cmdFlag ? (
              <span className="shrink-0 rounded-full bg-primary/15 px-2 py-0.5 text-[10.5px] font-semibold text-primary">
                主总控
              </span>
            ) : isHeadless ? (
              <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--qb-wait)_15%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--qb-wait)]">
                无头托管
              </span>
            ) : null}
            {parentSession ? (
              <button
                type="button"
                onClick={() => onOpenParent(parentSession)}
                className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary/10 px-2 py-0.5 text-[11px] text-primary hover:bg-primary/20"
              >
                <CornerUpLeft className="size-3" />
                <span>返回父会话</span>
              </button>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
              <span
                className={cn(
                  'inline-block size-2 rounded-full',
                  info.tone === 'run'
                    ? 'bg-[var(--qb-run)] qb-dot-pulse'
                    : info.tone === 'wait'
                      ? 'bg-[var(--qb-wait)]'
                      : info.tone === 'done'
                        ? 'bg-primary/80'
                        : info.tone === 'fail'
                          ? 'bg-destructive'
                          : 'bg-[var(--qb-idle)]'
                )}
              />
              <span>{info.label}</span>
            </span>

            {meta.working_dir ? (
              <span
                className="hidden max-w-[160px] items-center gap-1 truncate rounded-md bg-secondary/60 px-2 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline-flex"
                title={meta.working_dir}
              >
                <Folder className="size-3 shrink-0" />
                <span className="truncate">{basename(meta.working_dir)}</span>
              </span>
            ) : null}

            {cmdFlag ? (
              <button
                type="button"
                onClick={onOpenCommanderSettings}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border/70 bg-secondary/50 px-2 text-[11.5px] text-foreground hover:bg-secondary"
                title="主总控默认配置"
              >
                <Settings2 className="size-3.5 text-primary" />
                <span>总控配置</span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => onChatWidth(NEXT_WIDTH[chatWidth] || 'normal')}
              className="hidden size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground md:inline-flex"
              title={`对话宽度：${WIDTH_LABEL[chatWidth]}（点击切换）`}
              aria-label={`对话宽度：${WIDTH_LABEL[chatWidth]}`}
            >
              {chatWidth === 'full' ? (
                <Minimize2 className="size-3.5" />
              ) : chatWidth === 'wide' ? (
                <Maximize2 className="size-3.5" />
              ) : (
                <MoveHorizontal className="size-3.5" />
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                const md = transcriptMarkdown(title, chatState.items)
                void navigator.clipboard
                  ?.writeText(md)
                  .then(() => {
                    setCopiedAll(true)
                    window.setTimeout(() => setCopiedAll(false), 1500)
                  })
                  .catch(() => onNotice('复制失败'))
              }}
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              title="复制整段对话（Markdown）"
              aria-label="复制整段对话"
            >
              {copiedAll ? <Check className="size-3.5 text-[var(--qb-run)]" /> : <ClipboardCopy className="size-3.5" />}
            </button>

            <button
              type="button"
              onClick={onToggleTodo}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-lg border px-2 text-[11.5px] transition-colors',
                todoOpen
                  ? 'border-primary/40 bg-primary/12 text-primary'
                  : 'border-border/70 bg-secondary/40 text-muted-foreground hover:text-foreground'
              )}
              aria-expanded={todoOpen}
              title="侧栏：Todo / 文件 / 变更"
            >
              <PanelRight className="size-3.5" />
              <span>侧栏</span>
              {activeTodoCount > 0 ? (
                <span className="rounded-full bg-primary/20 px-1.5 text-[10px] font-mono text-primary">
                  {activeTodoCount}
                </span>
              ) : null}
            </button>
          </div>
        </header>

        {/* Link / Error Banner */}
        {linkState === 'error' && linkError ? (
          <div className="shrink-0 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-[12px] text-destructive">
            {linkError}
          </div>
        ) : linkState === 'attaching' ? (
          <div className="flex shrink-0 items-center gap-2 border-b border-border/50 bg-secondary/35 px-4 py-1.5 text-[12px] text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin text-primary" />
            <span>正在连接会话…</span>
          </div>
        ) : null}

        {/* Inline Permission Approval Cards */}
        {chatState.permissions.length > 0 ? (
          <div className="shrink-0 space-y-2 border-b border-border/60 bg-[color-mix(in_srgb,var(--qb-wait)_8%,transparent)] px-4 py-2.5">
            {chatState.permissions.map((perm) => (
              <div
                key={perm.request_id}
                className={cn(
                  'mx-auto flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color-mix(in_srgb,var(--qb-wait)_45%,transparent)] bg-card px-3.5 py-2.5',
                  columnClass
                )}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <ShieldAlert className="mt-0.5 size-4 shrink-0 text-[var(--qb-wait)]" />
                  <div className="min-w-0">
                    <div className="font-mono text-[12px] font-semibold text-foreground">{perm.tool_name}</div>
                    {perm.description ? (
                      <div className="mt-0.5 text-[12px] text-muted-foreground break-words">{perm.description}</div>
                    ) : null}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onRespondPermission(perm.request_id, 'deny')}
                    className="rounded-lg border border-border bg-secondary/60 px-2.5 py-1 text-[11.5px] text-foreground hover:bg-secondary"
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    onClick={() => onRespondPermission(perm.request_id, 'allow_once')}
                    className="rounded-lg bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-foreground hover:opacity-90"
                  >
                    允许一次
                  </button>
                  <button
                    type="button"
                    onClick={() => onRespondPermission(perm.request_id, 'allow_always')}
                    className="rounded-lg border border-primary/40 bg-primary/12 px-2.5 py-1 text-[11.5px] font-medium text-primary hover:bg-primary/20"
                  >
                    始终允许
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* Undo Rewind Bar */}
        {canUndoRewind ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-secondary/35 px-4 py-1.5 text-[12px] text-muted-foreground">
            <span>已撤回消息，可修改后重新发送</span>
            <button
              type="button"
              onClick={onUndoRewind}
              className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-card px-2 py-0.5 text-[11.5px] font-medium text-foreground hover:bg-secondary"
            >
              <RotateCcw className="size-3" />
              <span>撤销撤回</span>
            </button>
          </div>
        ) : null}

        {/* Active Background Tasks Strip */}
        {chatState.bgTasks.length > 0 ? (
          <div className="shrink-0 space-y-1.5 border-b border-border/50 bg-[color-mix(in_srgb,var(--qb-wait)_6%,transparent)] px-4 py-2">
            {chatState.bgTasks.map((task) => (
              <div key={task.taskId} className={cn('mx-auto flex items-center gap-2.5 text-[11.5px]', columnClass)}>
                <Activity className="size-3.5 shrink-0 text-[var(--qb-wait)]" />
                <span className="shrink-0 font-medium text-foreground">{task.label || '后台任务'}</span>
                {task.summary ? <span className="min-w-0 flex-1 truncate text-muted-foreground">{task.summary}</span> : <span className="flex-1" />}
                {typeof task.percent === 'number' && Number.isFinite(task.percent) ? (
                  <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] text-muted-foreground">
                    <span className="h-1.5 w-16 overflow-hidden rounded-full bg-secondary">
                      <span
                        className="block h-full rounded-full bg-[var(--qb-wait)] transition-all"
                        style={{ width: `${Math.max(0, Math.min(100, Math.round(task.percent)))}%` }}
                      />
                    </span>
                    <span>{Math.round(task.percent)}%</span>
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}

        {/* Transcript Stream */}
        <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto px-4 py-5">
          <FileLinkContext.Provider value={root && filesApi ? openFileRef : null}>
          <div className={cn('mx-auto flex flex-col gap-3.5', columnClass)}>
            {displayEntries.length === 0 && linkState === 'ready' ? (
              <div className="py-16 text-center text-[13px] text-muted-foreground">
                {cmdFlag ? '主总控已就绪，直接输入跨项目目标开始调度' : '暂无对话记录'}
              </div>
            ) : null}

            {displayEntries.map((entry) =>
              entry.kind === 'activity' ? (
                <ChainOfThought key={entry.key} items={entry.items} />
              ) : (
                <MessageItem
                  key={entry.key}
                  item={entry.item}
                  busy={chatState.busy}
                  onRewind={onRewind}
                  onCancelSoft={onCancelSoftInterrupts}
                />
              )
            )}

            {thinkingLabel && chatState.asks.length === 0 ? (
              <div className="flex items-center gap-2 py-1 text-[12px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin text-primary" />
                <span className="qb-shimmer font-medium">{thinkingLabel}</span>
              </div>
            ) : null}
          </div>
          </FileLinkContext.Provider>
        </div>

        {/* Interactive Ask Prompt Cards */}
        {chatState.asks.length > 0 ? (
          <div className="shrink-0 space-y-2 border-t border-border/60 bg-background/95 px-4 py-3">
            {chatState.asks.map((ask) => (
              <AskCard
                key={ask.request_id}
                ask={ask}
                onSubmit={(requestId, answers) => onRespondAsk(requestId, answers, false)}
                onCancel={(requestId) => onRespondAsk(requestId, [], true)}
              />
            ))}
          </div>
        ) : null}

        {/* Jump to bottom */}
        {!follow ? (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute bottom-28 right-6 z-20 inline-flex items-center gap-1 rounded-full border border-border bg-popover/95 px-3 py-1.5 text-[11.5px] text-foreground shadow-lg transition-transform hover:scale-[1.02]"
          >
            <ArrowDown className="size-3.5 text-primary" />
            <span>最新消息</span>
          </button>
        ) : null}

        {/* Modern AI Prompt Composer */}
        <PromptComposer
          disabled={linkState !== 'ready'}
          busy={chatState.busy}
          isCommander={cmdFlag}
          models={models}
          routes={routes}
          currentModel={chatState.model || meta.model || null}
          currentEffort={chatState.effort}
          permissionMode={permissionMode}
          usage={chatState.usage}
          skills={skills}
          commands={commands}
          pendingSoftCount={pendingSoftCount}
          externalDraft={externalDraft}
          columnClass={columnClass}
          onSend={onSend}
          onStop={onStop}
          onCancelSoftInterrupts={onCancelSoftInterrupts}
          onNotice={onNotice}
          onSelectModel={onSelectModel}
          onSelectEffort={onSelectEffort}
          onTogglePermission={onTogglePermission}
          onCompact={onCompact}
          onClear={onClear}
          onRename={onRename}
          onOpenCommanderSettings={cmdFlag ? onOpenCommanderSettings : undefined}
        />
      </section>

      {todoOpen ? (
        <>
          <div
            aria-hidden="true"
            onClick={onToggleTodo}
            className="fixed inset-0 z-30 bg-background/60 backdrop-blur-[1px] md:hidden"
          />
          <SidePanel
            tab={panelTab}
            width={dragWidth ?? panelWidth}
            root={root}
            api={filesApi}
            todos={todos}
            todoError={todoError}
            activeTodoCount={activeTodoCount}
            refreshKey={fsRev}
            onTab={onPanelTab}
            onResize={(w, done) => {
              if (done) {
                setDragWidth(null)
                onPanelWidth(w)
              } else {
                setDragWidth(w)
              }
            }}
            onClose={onToggleTodo}
            onOpen={setPreview}
          />
        </>
      ) : null}

      {preview ? (
        <FilePreviewSheet
          target={preview}
          root={root}
          api={filesApi}
          onClose={() => setPreview(null)}
          onSwitch={setPreview}
          onReference={onReferencePath}
        />
      ) : null}
    </main>
  )
}
