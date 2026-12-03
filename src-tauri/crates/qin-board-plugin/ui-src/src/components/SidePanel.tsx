import {
  ArrowUpDown,
  Bookmark,
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  Copy,
  ExternalLink,
  File,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCompare,
  ListTodo,
  ListTree,
  Loader2,
  Lock,
  MessageSquarePlus,
  Paperclip,
  RefreshCw,
  Search,
  X,
  XCircle
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  filterSendNodes,
  formatMsgTime,
  type ResolvedBookmark,
  type SendNode
} from '@qb/core/chat-nav'
import {
  type DirEntry,
  type FilePreview,
  type FilesApi,
  type GitDiff,
  type GitFile,
  type GitStatus,
  type SearchHit,
  formatBytes
} from '@qb/core/files'
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH, type PanelTab, type TodoItem } from '@qb/core/types'
import { cn, errorMessage } from '@qb/core/utils'
import { MarkdownRenderer } from './ai/MarkdownRenderer'
import type { MediaLightboxTarget } from './ai/MediaLightbox'

export { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH }
export type { PanelTab }

export interface PreviewTarget {
  path: string
  line?: number | null
  mode: 'file' | 'diff'
}

const TODO_ORDER: Record<string, number> = { in_progress: 0, pending: 1, completed: 2, cancelled: 3 }

const GIT_TONE: Record<string, { letter: string; className: string }> = {
  modified: { letter: 'M', className: 'text-[var(--qb-wait)]' },
  added: { letter: 'A', className: 'text-[var(--qb-run)]' },
  untracked: { letter: 'U', className: 'text-[var(--qb-run)]' },
  deleted: { letter: 'D', className: 'text-destructive' },
  renamed: { letter: 'R', className: 'text-primary' },
  conflict: { letter: '!', className: 'text-destructive' }
}

function TodoTab({ todos, error }: { todos: TodoItem[] | null; error: string | null }) {
  const sorted = useMemo(
    () => (todos || []).slice().sort((a, b) => (TODO_ORDER[a.status] ?? 9) - (TODO_ORDER[b.status] ?? 9)),
    [todos]
  )
  const done = sorted.filter((t) => t.status === 'completed').length
  const total = sorted.length
  const pct = total > 0 ? Math.round((done / total) * 100) : 0
  if (error) return <div className="p-3 text-[12px] text-destructive">{error}</div>
  if (!total) return <div className="py-10 text-center text-[12px] text-muted-foreground">暂无任务项</div>
  return (
    <div className="space-y-2.5 p-3">
      <div className="flex items-center gap-2">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary">
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
        </div>
        <span className="font-mono text-[11px] text-muted-foreground">
          {done}/{total}
        </span>
      </div>
      <ol className="space-y-2">
        {sorted.map((t, idx) => (
          <li
            key={t.id || idx}
            className={cn(
              'flex items-start gap-2 rounded-lg border border-border/50 bg-background/40 px-2.5 py-2 text-[12px] leading-snug',
              t.status === 'completed' && 'opacity-65 line-through',
              t.status === 'in_progress' && 'border-primary/45 bg-primary/5'
            )}
          >
            {t.status === 'in_progress' ? (
              <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-[var(--qb-run)]" />
            ) : t.status === 'completed' ? (
              <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-primary" />
            ) : t.status === 'cancelled' ? (
              <XCircle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 flex-1 break-words">{t.content}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}

type DirState = { entries: DirEntry[] | null; error: string | null; truncated: boolean }

function FilesTab({
  root,
  api,
  onOpen,
  refreshKey
}: {
  root: string
  api: FilesApi
  onOpen: (target: PreviewTarget) => void
  refreshKey: number
}) {
  const [dirs, setDirs] = useState<Record<string, DirState>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ '': true })
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<{ q: string; results: SearchHit[]; truncated: boolean; error: string | null } | null>(
    null
  )
  const [searching, setSearching] = useState(false)

  const load = useCallback(
    async (path: string) => {
      try {
        const res = await api.listDir(root, path)
        setDirs((prev) => ({ ...prev, [path]: { entries: res.entries, error: null, truncated: res.truncated } }))
      } catch (error) {
        setDirs((prev) => ({ ...prev, [path]: { entries: null, error: errorMessage(error), truncated: false } }))
      }
    },
    [api, root]
  )

  // Reset the tree when the session's working directory changes.
  useEffect(() => {
    setDirs({})
    setExpanded({ '': true })
    setHits(null)
    setQuery('')
  }, [root])

  // Refresh every expanded directory after a turn finishes or on manual refresh.
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  useEffect(() => {
    Object.keys(expandedRef.current)
      .filter((p) => expandedRef.current[p])
      .forEach((p) => void load(p))
  }, [load, refreshKey])

  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setHits(null)
      setSearching(false)
      return
    }
    setSearching(true)
    let cancelled = false
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.searchFiles(root, q)
        if (!cancelled) setHits({ q, results: res.results, truncated: res.truncated, error: null })
      } catch (error) {
        if (!cancelled) setHits({ q, results: [], truncated: false, error: errorMessage(error) })
      } finally {
        if (!cancelled) setSearching(false)
      }
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [api, root, query])

  const toggle = (entry: DirEntry) => {
    const next = !expanded[entry.path]
    setExpanded((prev) => ({ ...prev, [entry.path]: next }))
    if (next && !dirs[entry.path]) void load(entry.path)
  }

  const renderDir = (path: string, depth: number): React.ReactNode => {
    const state = dirs[path]
    if (!state) {
      return (
        <div className="flex items-center gap-1.5 py-1 text-[11.5px] text-muted-foreground" style={{ paddingLeft: depth * 12 + 8 }}>
          <Loader2 className="size-3 animate-spin" />
        </div>
      )
    }
    if (state.error) {
      return (
        <div className="py-1 text-[11.5px] text-destructive" style={{ paddingLeft: depth * 12 + 8 }}>
          {state.error}
        </div>
      )
    }
    return (
      <>
        {state.entries!.map((entry) => (
          <React.Fragment key={entry.path}>
            <button
              type="button"
              disabled={entry.locked}
              onClick={() => (entry.dir ? toggle(entry) : onOpen({ path: entry.path, mode: 'file' }))}
              title={entry.locked ? '可能包含凭据，不可预览' : entry.path}
              className={cn(
                'flex w-full items-center gap-1.5 rounded-md py-[3px] pr-2 text-left text-[12px] transition-colors hover:bg-secondary/70',
                entry.locked && 'cursor-not-allowed opacity-50 hover:bg-transparent'
              )}
              style={{ paddingLeft: depth * 12 + 6 }}
            >
              {entry.dir ? (
                <ChevronRight
                  className={cn('size-3 shrink-0 text-muted-foreground transition-transform', expanded[entry.path] && 'rotate-90')}
                />
              ) : (
                <span className="size-3 shrink-0" />
              )}
              {entry.dir ? (
                expanded[entry.path] ? (
                  <FolderOpen className="size-3.5 shrink-0 text-primary/80" />
                ) : (
                  <Folder className="size-3.5 shrink-0 text-primary/80" />
                )
              ) : entry.locked ? (
                <Lock className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <File className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            </button>
            {entry.dir && expanded[entry.path] ? renderDir(entry.path, depth + 1) : null}
          </React.Fragment>
        ))}
        {state.truncated ? (
          <div className="py-1 text-[11px] text-muted-foreground" style={{ paddingLeft: depth * 12 + 8 }}>
            …
          </div>
        ) : null}
      </>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative shrink-0 px-3 pt-2.5 pb-2">
        <Search className="pointer-events-none absolute left-5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="查找文件"
          aria-label="查找文件"
          className="h-7 w-full rounded-lg border border-border/70 bg-background/60 pl-8 pr-2.5 text-[12px] outline-none placeholder:text-muted-foreground focus:border-primary/60"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
        {query.trim() ? (
          searching && !hits ? (
            <div className="flex justify-center py-6">
              <Loader2 className="size-4 animate-spin text-muted-foreground" />
            </div>
          ) : hits?.error ? (
            <div className="p-2 text-[12px] text-destructive">{hits.error}</div>
          ) : hits && hits.results.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-muted-foreground">无匹配文件</div>
          ) : (
            hits?.results.map((hit) => (
              <button
                key={hit.path}
                type="button"
                onClick={() => (hit.dir ? setQuery(hit.path + '/') : onOpen({ path: hit.path, mode: 'file' }))}
                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12px] hover:bg-secondary/70"
                title={hit.path}
              >
                {hit.dir ? (
                  <Folder className="size-3.5 shrink-0 text-primary/80" />
                ) : (
                  <File className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="shrink-0">{hit.path.split('/').pop()}</span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{hit.path}</span>
              </button>
            ))
          )
        ) : (
          renderDir('', 0)
        )}
      </div>
    </div>
  )
}

function ChangesTab({
  root,
  api,
  onOpen,
  refreshKey
}: {
  root: string
  api: FilesApi
  onOpen: (target: PreviewTarget) => void
  refreshKey: number
}) {
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    api
      .gitStatus(root)
      .then((res) => {
        if (cancelled) return
        setStatus(res)
        setError(null)
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [api, root, refreshKey])

  if (error) return <div className="p-3 text-[12px] text-destructive">{error}</div>
  if (!status) {
    return (
      <div className="flex justify-center py-8">
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      </div>
    )
  }
  if (!status.repo) return <div className="py-10 text-center text-[12px] text-muted-foreground">不是 Git 仓库</div>

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {status.branch ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border/40 px-3.5 py-2 font-mono text-[11px] text-muted-foreground">
          <GitBranch className="size-3.5 shrink-0" />
          <span className="truncate" title={status.branch}>
            {status.branch}
          </span>
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {status.files.length === 0 ? (
          <div className="py-10 text-center text-[12px] text-muted-foreground">工作区无改动</div>
        ) : (
          status.files.map((f: GitFile) => {
            const tone = GIT_TONE[f.status] || GIT_TONE.modified
            const name = f.path.split('/').pop() || f.path
            const dir = f.path.slice(0, f.path.length - name.length).replace(/\/$/, '')
            return (
              <button
                key={f.path}
                type="button"
                disabled={f.locked}
                onClick={() => onOpen({ path: f.path, mode: f.status === 'untracked' ? 'file' : 'diff' })}
                title={f.locked ? '可能包含凭据，不可预览' : f.path}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12px] hover:bg-secondary/70',
                  f.locked && 'cursor-not-allowed opacity-50'
                )}
              >
                <span className={cn('w-3 shrink-0 text-center font-mono text-[11px] font-bold', tone.className)}>
                  {tone.letter}
                </span>
                <span className={cn('shrink-0', f.status === 'deleted' && 'line-through')}>{name}</span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{dir}</span>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}

const ROLE_BADGE: Record<string, { label: string; className: string }> = {
  user: { label: '用户', className: 'bg-primary/15 text-primary' },
  assistant: { label: '助手', className: 'bg-secondary text-foreground' },
  data: { label: '卡片', className: 'bg-secondary/80 text-muted-foreground' },
  activity: { label: '工具', className: 'bg-secondary/80 text-muted-foreground' },
  notice: { label: '通知', className: 'bg-secondary/80 text-muted-foreground' }
}

function OutlineTab({
  nodes,
  activeMsgKey,
  onJump
}: {
  nodes: SendNode[]
  activeMsgKey: string | null
  onJump: (msgKey: string) => void
}) {
  const [filter, setFilter] = useState('')
  const [onlyMarked, setOnlyMarked] = useState(false)
  const [newestFirst, setNewestFirst] = useState(false)

  const list = useMemo(() => {
    const filtered = filterSendNodes(nodes, filter, onlyMarked)
    return newestFirst ? filtered.slice().reverse() : filtered
  }, [nodes, filter, onlyMarked, newestFirst])

  if (!nodes.length) {
    return <div className="py-10 text-center text-[12px] text-muted-foreground">暂无发送节点</div>
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/40 px-2.5 py-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="筛选节点"
            aria-label="筛选发送节点"
            className="h-7 w-full rounded-lg border border-border/70 bg-background/60 pl-7 pr-2 text-[12px] outline-none placeholder:text-muted-foreground focus:border-primary/60"
          />
        </div>
        <button
          type="button"
          onClick={() => setOnlyMarked((v) => !v)}
          className={cn(
            'inline-flex size-7 shrink-0 items-center justify-center rounded-lg border text-muted-foreground transition-colors',
            onlyMarked
              ? 'border-primary/45 bg-primary/12 text-primary'
              : 'border-border/60 bg-background/50 hover:text-foreground'
          )}
          title={onlyMarked ? '显示全部节点' : '仅看已标记节点'}
          aria-label={onlyMarked ? '显示全部节点' : '仅看已标记节点'}
          aria-pressed={onlyMarked}
        >
          <Bookmark className={cn('size-3.5', onlyMarked && 'fill-current')} />
        </button>
        <button
          type="button"
          onClick={() => setNewestFirst((v) => !v)}
          className={cn(
            'inline-flex size-7 shrink-0 items-center justify-center rounded-lg border text-muted-foreground transition-colors',
            newestFirst
              ? 'border-primary/45 bg-primary/12 text-primary'
              : 'border-border/60 bg-background/50 hover:text-foreground'
          )}
          title={newestFirst ? '当前：最新在前（点击切换）' : '当前：按顺序（点击切换倒序）'}
          aria-label="切换排序方向"
          aria-pressed={newestFirst}
        >
          <ArrowUpDown className="size-3.5" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {list.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-muted-foreground">无匹配节点</div>
        ) : (
          <ol className="space-y-1">
            {list.map((node) => {
              const time = formatMsgTime(node.timestamp)
              const active = activeMsgKey === node.msgKey
              return (
                <li key={node.msgKey}>
                  <button
                    type="button"
                    onClick={() => onJump(node.msgKey)}
                    className={cn(
                      'flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors',
                      active
                        ? 'border-primary/50 bg-primary/10'
                        : 'border-transparent bg-background/35 hover:border-border/60 hover:bg-secondary/55'
                    )}
                    title={node.preview}
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                        #{node.ordinal}
                      </span>
                      {node.soft ? (
                        <span className="shrink-0 rounded bg-primary/12 px-1 py-0.5 text-[10px] text-primary">
                          插队
                        </span>
                      ) : null}
                      {node.hasAttachments ? (
                        <Paperclip className="size-3 shrink-0 text-muted-foreground" aria-label="含附件" />
                      ) : null}
                      <span className="flex-1" />
                      {node.bookmarked ? (
                        <Bookmark className="size-3 shrink-0 fill-current text-primary" aria-label="已标记" />
                      ) : null}
                      {time ? <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{time}</span> : null}
                    </div>
                    <div className="line-clamp-2 text-[12px] leading-snug text-foreground/95 break-words">
                      {node.preview}
                    </div>
                  </button>
                </li>
              )
            })}
          </ol>
        )}
      </div>
    </div>
  )
}

function BookmarksTab({
  bookmarks,
  activeMsgKey,
  onJump,
  onRemove
}: {
  bookmarks: ResolvedBookmark[]
  activeMsgKey: string | null
  onJump: (msgKey: string) => void
  onRemove: (msgKey: string) => void
}) {
  if (!bookmarks.length) {
    return <div className="py-10 text-center text-[12px] text-muted-foreground">暂无标记消息</div>
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
      <ol className="space-y-1">
        {bookmarks.map((bm) => {
          const badge = ROLE_BADGE[bm.role] || ROLE_BADGE.assistant
          const time = formatMsgTime(bm.timestamp || bm.bookmarkedAt)
          const active = activeMsgKey === bm.msgKey
          return (
            <li
              key={bm.msgKey}
              className={cn(
                'group/bm flex items-start gap-1 rounded-lg border transition-colors',
                active
                  ? 'border-primary/50 bg-primary/10'
                  : 'border-transparent bg-background/35 hover:border-border/60 hover:bg-secondary/55'
              )}
            >
              <button
                type="button"
                disabled={!bm.present}
                onClick={() => onJump(bm.msgKey)}
                className={cn(
                  'flex min-w-0 flex-1 flex-col gap-1 px-2.5 py-2 text-left',
                  !bm.present && 'cursor-not-allowed opacity-55'
                )}
                title={bm.present ? bm.preview : '该消息已不在当前会话历史中'}
              >
                <div className="flex items-center gap-1.5">
                  <span className={cn('shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium', badge.className)}>
                    {bm.label || badge.label}
                  </span>
                  {!bm.present ? (
                    <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground">
                      已移除
                    </span>
                  ) : null}
                  <span className="flex-1" />
                  {time ? <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{time}</span> : null}
                </div>
                <div className="line-clamp-2 text-[12px] leading-snug text-foreground/95 break-words">
                  {bm.preview || '（无摘要）'}
                </div>
              </button>
              <button
                type="button"
                onClick={() => onRemove(bm.msgKey)}
                className="mt-1.5 mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-70 transition-opacity hover:bg-secondary hover:text-foreground sm:opacity-0 sm:group-hover/bm:opacity-100 focus-visible:opacity-100"
                title="取消标记"
                aria-label="取消标记"
              >
                <X className="size-3.5" />
              </button>
            </li>
          )
        })}
      </ol>
    </div>
  )
}

export function SidePanel({
  tab,
  width,
  root,
  api,
  todos,
  todoError,
  activeTodoCount,
  sendNodes,
  bookmarks,
  activeMsgKey,
  refreshKey,
  onTab,
  onResize,
  onClose,
  onOpen,
  onJumpToMessage,
  onRemoveBookmark
}: {
  tab: PanelTab
  width: number
  root: string | null
  api: FilesApi | null
  todos: TodoItem[] | null
  todoError: string | null
  activeTodoCount: number
  sendNodes: SendNode[]
  bookmarks: ResolvedBookmark[]
  activeMsgKey: string | null
  refreshKey: number
  onTab: (tab: PanelTab) => void
  onResize: (width: number, done: boolean) => void
  onClose: () => void
  onOpen: (target: PreviewTarget) => void
  onJumpToMessage: (msgKey: string) => void
  onRemoveBookmark: (msgKey: string) => void
}) {
  const [localRefresh, setLocalRefresh] = useState(0)
  const key = refreshKey + localRefresh
  const dragRef = useRef<{ startX: number; startW: number } | null>(null)

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragRef.current = { startX: e.clientX, startW: width }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const widthFor = (clientX: number) => {
    const d = dragRef.current!
    const max = Math.min(PANEL_MAX_WIDTH, Math.round(window.innerWidth * 0.7))
    return Math.max(PANEL_MIN_WIDTH, Math.min(max, d.startW + (d.startX - clientX)))
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) onResize(widthFor(e.clientX), false)
  }
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return
    onResize(widthFor(e.clientX), true)
    dragRef.current = null
  }

  const tabs: Array<{ id: PanelTab; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'outline', label: '大纲', icon: <ListTree className="size-3.5" />, badge: sendNodes.length },
    { id: 'bookmarks', label: '标记', icon: <Bookmark className="size-3.5" />, badge: bookmarks.length },
    { id: 'todo', label: 'Todo', icon: <ListTodo className="size-3.5" />, badge: activeTodoCount },
    { id: 'files', label: '文件', icon: <FolderTree className="size-3.5" /> },
    { id: 'changes', label: '变更', icon: <GitCompare className="size-3.5" /> }
  ]

  return (
    <aside
      aria-label="会话侧栏"
      className="fixed inset-y-0 right-0 z-40 flex w-[min(90vw,360px)] shrink-0 flex-col border-l border-border/60 bg-card shadow-2xl md:relative md:inset-auto md:z-auto md:w-[var(--qb-panel-w)] md:shadow-none"
      style={{ '--qb-panel-w': `${width}px` } as React.CSSProperties}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整侧栏宽度"
        title="拖动调整宽度，双击恢复默认"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={() => onResize(320, true)}
        className="absolute inset-y-0 -left-1 z-10 hidden w-2 cursor-col-resize touch-none md:block [&:hover>span]:bg-primary/60"
      >
        <span className="absolute inset-y-0 left-[3px] w-[2px] transition-colors" />
      </div>

      <div className="flex shrink-0 items-center gap-1 border-b border-border/50 px-2 py-1.5">
        <div className="qb-no-scrollbar flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => onTab(t.id)}
              className={cn(
                'inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] transition-colors',
                tab === t.id ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t.icon}
              <span>{t.label}</span>
              {t.badge ? (
                <span className="rounded-full bg-primary/20 px-1.5 font-mono text-[10px] text-primary">{t.badge}</span>
              ) : null}
            </button>
          ))}
        </div>
        {tab === 'files' || tab === 'changes' ? (
          <button
            type="button"
            onClick={() => setLocalRefresh((n) => n + 1)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
            title="刷新"
            aria-label="刷新"
          >
            <RefreshCw className="size-3.5" />
          </button>
        ) : null}
        <button
          type="button"
          onClick={onClose}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
          title="收起侧栏"
          aria-label="收起侧栏"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {tab === 'outline' ? (
          <OutlineTab nodes={sendNodes} activeMsgKey={activeMsgKey} onJump={onJumpToMessage} />
        ) : tab === 'bookmarks' ? (
          <BookmarksTab
            bookmarks={bookmarks}
            activeMsgKey={activeMsgKey}
            onJump={onJumpToMessage}
            onRemove={onRemoveBookmark}
          />
        ) : tab === 'todo' ? (
          <TodoTab todos={todos} error={todoError} />
        ) : !root || !api ? (
          <div className="py-10 text-center text-[12px] text-muted-foreground">会话没有工作目录</div>
        ) : tab === 'files' ? (
          <FilesTab root={root} api={api} onOpen={onOpen} refreshKey={key} />
        ) : (
          <ChangesTab root={root} api={api} onOpen={onOpen} refreshKey={key} />
        )}
      </div>
    </aside>
  )
}

const LINE_PX = 18

function TextView({ content, line }: { content: string; line?: number | null }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const lines = useMemo(() => content.replace(/\n$/, '').split('\n'), [content])
  useEffect(() => {
    if (line && ref.current) ref.current.scrollTop = Math.max(0, (line - 6) * LINE_PX)
  }, [line, content])
  const gutter = useMemo(() => lines.map((_, i) => i + 1).join('\n'), [lines])
  return (
    <div ref={ref} className="min-h-0 flex-1 overflow-auto">
      <div className="relative flex min-w-max font-mono text-[12px]" style={{ lineHeight: `${LINE_PX}px` }}>
        {line ? (
          <div
            className="pointer-events-none absolute inset-x-0 bg-primary/15"
            style={{ top: 8 + (line - 1) * LINE_PX, height: LINE_PX }}
          />
        ) : null}
        <pre className="sticky left-0 shrink-0 select-none border-r border-border/40 bg-card px-2.5 py-2 text-right text-muted-foreground/70">
          {gutter}
        </pre>
        <pre className="px-3 py-2 text-foreground">{content}</pre>
      </div>
    </div>
  )
}

function DiffView({ diff }: { diff: string }) {
  const lines = useMemo(() => diff.replace(/\n$/, '').split('\n'), [diff])
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <pre className="min-w-max py-2 font-mono text-[12px] leading-[18px]">
        {lines.map((l, i) => (
          <div
            key={i}
            className={cn(
              'px-3',
              l.startsWith('+') && !l.startsWith('+++') && 'bg-[color-mix(in_srgb,var(--qb-run)_14%,transparent)] text-foreground',
              l.startsWith('-') && !l.startsWith('---') && 'bg-[color-mix(in_srgb,var(--qb-danger)_14%,transparent)] text-foreground',
              l.startsWith('@@') && 'bg-primary/8 text-primary',
              /^(diff |index |\+\+\+|---|new file|deleted file|similarity|rename )/.test(l) && 'text-muted-foreground'
            )}
          >
            {l || ' '}
          </div>
        ))}
      </pre>
    </div>
  )
}

export function FilePreviewSheet({
  target,
  root,
  api,
  isRemote = false,
  onClose,
  onReference,
  onSwitch,
  onOpenLightbox,
  onNotice
}: {
  target: PreviewTarget
  root: string | null
  api: FilesApi | null
  isRemote?: boolean
  onClose: () => void
  onReference: (path: string) => void
  onSwitch: (target: PreviewTarget) => void
  onOpenLightbox?: (target: MediaLightboxTarget) => void
  onNotice?: (msg: string) => void
}) {
  const [file, setFile] = useState<FilePreview | null>(null)
  const [diff, setDiff] = useState<GitDiff | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [rendered, setRendered] = useState(true)
  const [copied, setCopied] = useState(false)
  const [copiedContent, setCopiedContent] = useState(false)
  const [busyAction, setBusyAction] = useState<'reveal' | 'open' | null>(null)

  useEffect(() => {
    if (!api) {
      setError('文件服务未连接')
      return
    }
    if (target.mode === 'diff' && !root) {
      setError('会话没有工作目录，无法查看改动')
      return
    }
    let cancelled = false
    setFile(null)
    setDiff(null)
    setError(null)
    const job =
      target.mode === 'diff'
        ? api.gitDiff(root!, target.path).then((d) => !cancelled && setDiff(d))
        : api.filePreview(target.path, root).then((f) => !cancelled && setFile(f))
    job.catch((err) => {
      if (!cancelled) setError(errorMessage(err))
    })
    return () => {
      cancelled = true
    }
  }, [api, root, target.path, target.mode])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const shownPath = file?.path || diff?.path || target.path
  const actionPath = file?.abs_path || target.path
  const inWorkspace = !!root && !shownPath.startsWith('/') && !shownPath.startsWith('~/')
  const isMarkdown = /\.mdx?$/i.test(shownPath)

  const copyPath = () => {
    void navigator.clipboard?.writeText(actionPath).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    })
  }

  const copyContent = () => {
    if (!file || file.kind !== 'text') return
    void navigator.clipboard?.writeText(file.content).then(() => {
      setCopiedContent(true)
      window.setTimeout(() => setCopiedContent(false), 1400)
    })
  }

  const handleReveal = () => {
    if (!api || busyAction) return
    setBusyAction('reveal')
    void api
      .revealFile(actionPath, root)
      .then(() => onNotice?.('已在 Finder 中显示'))
      .catch((err) => onNotice?.(`显示失败：${errorMessage(err)}`))
      .finally(() => setBusyAction(null))
  }

  const handleOpen = () => {
    if (!api || busyAction) return
    setBusyAction('open')
    void api
      .openFile(actionPath, root)
      .then(() => onNotice?.('已用默认应用打开'))
      .catch((err) => onNotice?.(`打开失败：${errorMessage(err)}`))
      .finally(() => setBusyAction(null))
  }

  let body: React.ReactNode
  if (error) {
    body = <div className="p-4 text-[12.5px] text-destructive">{error}</div>
  } else if (target.mode === 'diff' && diff) {
    body =
      diff.kind === 'untracked' ? (
        <div className="p-4 text-[12.5px] text-muted-foreground">新文件，尚未纳入 Git</div>
      ) : diff.diff.trim() ? (
        <DiffView diff={diff.diff} />
      ) : (
        <div className="p-4 text-[12.5px] text-muted-foreground">无差异</div>
      )
  } else if (file) {
    body =
      file.kind === 'image' ? (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
          <img
            src={file.data_url}
            alt={file.path}
            title={onOpenLightbox ? '点击放大查看' : file.path}
            onClick={
              onOpenLightbox
                ? () => onOpenLightbox({ kind: 'image', src: file.data_url, alt: file.name || file.path })
                : undefined
            }
            className={cn(
              'max-h-full max-w-full rounded-lg border border-border/60 object-contain',
              onOpenLightbox && 'cursor-zoom-in'
            )}
          />
        </div>
      ) : file.kind === 'binary' ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="space-y-1">
            <div className="text-[13px] text-muted-foreground">
              {file.reason || '二进制文件，不支持文本预览'}（{formatBytes(file.size)}）
            </div>
            {file.modified_ms ? (
              <div className="font-mono text-[11px] text-muted-foreground/75">
                修改时间：{formatMsgTime(file.modified_ms)}
              </div>
            ) : null}
          </div>
          {!isRemote ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                disabled={!!busyAction}
                onClick={handleReveal}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-secondary/60 px-3 text-[12px] text-foreground hover:bg-secondary disabled:opacity-50"
              >
                <FolderOpen className="size-3.5 text-primary" />
                <span>在 Finder 中显示</span>
              </button>
              <button
                type="button"
                disabled={!!busyAction}
                onClick={handleOpen}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                <ExternalLink className="size-3.5" />
                <span>默认应用打开</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : isMarkdown && rendered ? (
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
          <MarkdownRenderer content={file.content} />
        </div>
      ) : (
        <TextView content={file.content} line={target.line} />
      )
  } else {
    body = (
      <div className="flex flex-1 items-center justify-center">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    )
  }

  const btn =
    'inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11.5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45'

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-background/55 backdrop-blur-[1px]" onClick={onClose}>
      <section
        role="dialog"
        aria-label={`预览 ${shownPath}`}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full flex-col border-l border-border bg-card shadow-2xl sm:w-[min(920px,78vw)]"
      >
        <header className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-3 py-2">
          {target.mode === 'diff' ? (
            <GitCompare className="size-4 shrink-0 text-primary" />
          ) : (
            <FileText className="size-4 shrink-0 text-primary" />
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate font-mono text-[12.5px] font-medium" title={actionPath}>
              {shownPath}
            </div>
          </div>
          {file && file.kind !== 'image' ? (
            <span className="hidden shrink-0 text-[11px] text-muted-foreground md:inline">
              {formatBytes(file.size)}
              {file.kind === 'text' && file.truncated ? ' · 已截断' : ''}
            </span>
          ) : null}
          {isMarkdown && file?.kind === 'text' ? (
            <button type="button" className={btn} onClick={() => setRendered((v) => !v)}>
              {rendered ? '源码' : '渲染'}
            </button>
          ) : null}
          {inWorkspace ? (
            <button
              type="button"
              className={btn}
              onClick={() => onSwitch({ path: target.path, mode: target.mode === 'diff' ? 'file' : 'diff' })}
              title={target.mode === 'diff' ? '查看文件' : '查看改动'}
            >
              {target.mode === 'diff' ? <FileText className="size-3.5" /> : <GitCompare className="size-3.5" />}
              <span className="hidden sm:inline">{target.mode === 'diff' ? '文件' : '改动'}</span>
            </button>
          ) : null}
          {!isRemote ? (
            <>
              <button
                type="button"
                disabled={!!busyAction}
                className={btn}
                onClick={handleReveal}
                title="在 Finder 中显示"
                aria-label="在 Finder 中显示"
              >
                <FolderOpen className="size-3.5" />
                <span className="hidden sm:inline">Finder</span>
              </button>
              <button
                type="button"
                disabled={!!busyAction}
                className={btn}
                onClick={handleOpen}
                title="用默认应用打开"
                aria-label="用默认应用打开"
              >
                <ExternalLink className="size-3.5" />
                <span className="hidden sm:inline">打开</span>
              </button>
            </>
          ) : null}
          {file?.kind === 'text' ? (
            <button
              type="button"
              className={btn}
              onClick={copyContent}
              title="复制文件内容"
              aria-label="复制文件内容"
            >
              {copiedContent ? <Check className="size-3.5 text-[var(--qb-run)]" /> : <Copy className="size-3.5" />}
              <span className="hidden sm:inline">{copiedContent ? '已复制' : '内容'}</span>
            </button>
          ) : null}
          <button type="button" className={btn} onClick={copyPath} title="复制路径" aria-label="复制路径">
            {copied ? <Check className="size-3.5 text-[var(--qb-run)]" /> : <Copy className="size-3.5" />}
            <span className="hidden md:inline">{copied ? '已复制' : '路径'}</span>
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => {
              onReference(shownPath)
              onClose()
            }}
            title="引用到输入框"
          >
            <MessageSquarePlus className="size-3.5" />
            <span className="hidden sm:inline">引用</span>
          </button>
          <button type="button" className={btn} onClick={onClose} title="关闭 (Esc)" aria-label="关闭预览">
            <X className="size-4" />
          </button>
        </header>
        {body}
      </section>
    </div>
  )
}
