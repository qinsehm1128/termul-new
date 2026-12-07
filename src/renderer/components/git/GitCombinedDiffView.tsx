import type { GitFileStatus, GitStatusDetail } from '@shared/types/ipc.types'
import {
  Check,
  ChevronDown,
  ChevronRight,
  FileCode,
  FileQuestion,
  FileText,
  FolderTree,
  Minus,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw
} from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import type { GitDiffViewMode } from '@/lib/parse-unified-diff'
import { cn } from '@/lib/utils'
import { diffKey } from '@/stores/git-status-store'
import { selectNotesForRepo, useDiffReviewNotesStore } from './diff-review-notes-store'
import { GitDiffView } from './GitDiffView'

export interface GitCombinedDiffViewProps {
  cwd: string
  files: GitStatusDetail[]
  diffs: Record<string, string>
  mode: GitDiffViewMode
  onRequestDiff: (path: string, staged: boolean) => void
  onStageHunk?: (path: string, patch: string) => void
  onUnstageHunk?: (path: string, patch: string) => void
}

const INITIAL_EAGER_FILES = 6

function fileEntryKey(file: Pick<GitStatusDetail, 'path' | 'staged'>): string {
  return `${file.staged ? 'staged' : 'unstaged'}:${file.path}`
}

function StatusGlyph({ status }: { status: GitFileStatus }): React.JSX.Element {
  switch (status) {
    case 'added':
      return <Plus className="text-success shrink-0" size={12} aria-hidden />
    case 'modified':
      return <Pencil className="text-warning shrink-0" size={12} aria-hidden />
    case 'deleted':
      return <Minus className="text-destructive shrink-0" size={12} aria-hidden />
    case 'renamed':
      return <RotateCcw className="text-connection shrink-0" size={12} aria-hidden />
    case 'untracked':
      return <FileQuestion className="text-warning shrink-0" size={12} aria-hidden />
    case 'staged':
      return <Check className="text-primary shrink-0" size={12} aria-hidden />
    default:
      return <FileCode className="text-muted-foreground shrink-0" size={12} aria-hidden />
  }
}

interface LazyFileDiffSectionProps {
  cwd: string
  file: GitStatusDetail
  diff: string | undefined
  mode: GitDiffViewMode
  collapsed: boolean
  eager: boolean
  noteCount: number
  onToggleCollapse: () => void
  onRequestDiff: (path: string, staged: boolean) => void
  onStageHunk?: (path: string, patch: string) => void
  onUnstageHunk?: (path: string, patch: string) => void
  sectionRef?: (el: HTMLElement | null) => void
}

function LazyFileDiffSection({
  cwd,
  file,
  diff,
  mode,
  collapsed,
  eager,
  noteCount,
  onToggleCollapse,
  onRequestDiff,
  onStageHunk,
  onUnstageHunk,
  sectionRef
}: LazyFileDiffSectionProps): React.JSX.Element {
  const { t } = useTranslation('git')
  const localRef = useRef<HTMLElement | null>(null)
  const [hasEnteredViewport, setHasEnteredViewport] = useState(
    eager || typeof IntersectionObserver === 'undefined'
  )

  useEffect(() => {
    if (hasEnteredViewport) return
    const node = localRef.current
    if (!node || typeof IntersectionObserver === 'undefined') {
      setHasEnteredViewport(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setHasEnteredViewport(true)
          observer.disconnect()
        }
      },
      { rootMargin: '400px 0px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasEnteredViewport])

  useEffect(() => {
    if (!collapsed && hasEnteredViewport && diff === undefined) {
      onRequestDiff(file.path, file.staged)
    }
  }, [collapsed, hasEnteredViewport, diff, file.path, file.staged, onRequestDiff])

  const bindRef = useCallback(
    (el: HTMLElement | null) => {
      localRef.current = el
      sectionRef?.(el)
    },
    [sectionRef]
  )

  return (
    <section
      ref={bindRef}
      data-testid={`combined-diff-file-${file.path}`}
      className="border-b border-border/70 bg-background"
    >
      <header className="sticky top-0 z-10 flex items-center gap-2 border-b border-border/50 bg-sidebar/95 px-3 py-1.5 backdrop-blur-sm">
        <button
          type="button"
          onClick={onToggleCollapse}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {collapsed ? (
            <ChevronRight size={13} className="shrink-0 text-muted-foreground" />
          ) : (
            <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
          )}
          <StatusGlyph status={file.status} />
          <span className="truncate font-mono text-xs font-medium text-foreground">
            {file.path}
          </span>
        </button>

        {noteCount > 0 && (
          <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-3xs font-medium text-primary">
            {t('combined.noteCount', { count: noteCount })}
          </span>
        )}

        <span className="rounded border border-border/60 bg-secondary/40 px-1.5 py-0.5 text-3xs text-muted-foreground">
          {file.staged ? t('diff.staged') : t('diff.workingTree')}
        </span>
      </header>

      {!collapsed && (
        <div className="min-h-[3rem]">
          {!hasEnteredViewport ? (
            <div className="px-4 py-6 text-center text-xs text-muted-foreground">
              {t('combined.scrollToLoad')}
            </div>
          ) : diff === undefined ? (
            <div className="flex items-center justify-center py-6 text-xs text-muted-foreground">
              <RefreshCw className="mr-2 animate-spin" size={14} />
              {t('diff.loading')}
            </div>
          ) : diff.trim().length > 0 ? (
            <GitDiffView
              diff={diff}
              mode={mode}
              cwd={cwd}
              filePath={file.path}
              diffSide={file.staged ? 'staged' : 'unstaged'}
              onStageHunk={onStageHunk ? (patch) => onStageHunk(file.path, patch) : undefined}
              onUnstageHunk={onUnstageHunk ? (patch) => onUnstageHunk(file.path, patch) : undefined}
            />
          ) : (
            <div className="flex items-center gap-2 px-4 py-4 text-xs text-muted-foreground">
              <FileText size={14} className="shrink-0 opacity-60" />
              <span>{t('diff.noAvailable')}</span>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

/**
 * Combined multi-file diff view (P1-8) backed by Termul's lightweight Lezer
 * diff parser (`GitDiffView`), featuring a collapsible file tree jump-bar and
 * IntersectionObserver lazy diff loading.
 */
export function GitCombinedDiffView({
  cwd,
  files,
  diffs,
  mode,
  onRequestDiff,
  onStageHunk,
  onUnstageHunk
}: GitCombinedDiffViewProps): React.JSX.Element {
  const { t } = useTranslation('git')
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set())
  const [treeOpen, setTreeOpen] = useState(true)
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map())

  const allNotes = useDiffReviewNotesStore((s) => s.notes)
  const noteCountByFile = useMemo(() => {
    const repoNotes = selectNotesForRepo(allNotes, cwd)
    const counts = new Map<string, number>()
    for (const note of repoNotes) {
      counts.set(note.filePath, (counts.get(note.filePath) ?? 0) + 1)
    }
    return counts
  }, [allNotes, cwd])

  const allCollapsed = files.length > 0 && collapsedKeys.size >= files.length

  const toggleCollapse = useCallback((key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const toggleAll = useCallback(() => {
    if (allCollapsed) {
      setCollapsedKeys(new Set())
    } else {
      setCollapsedKeys(new Set(files.map(fileEntryKey)))
    }
  }, [allCollapsed, files])

  const jumpToFile = useCallback((key: string) => {
    setCollapsedKeys((prev) => {
      if (!prev.has(key)) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
    const node = sectionRefs.current.get(key)
    node?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }, [])

  if (files.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-8 text-center text-muted-foreground">
        <FileText size={20} className="mb-2 opacity-60" />
        <p className="text-xs">{t('combined.empty')}</p>
      </div>
    )
  }

  return (
    <div
      data-testid="git-combined-diff-view"
      className="flex h-full min-h-0 w-full overflow-hidden"
    >
      {/* Collapsible file tree index */}
      {treeOpen && (
        <aside
          aria-label={t('combined.filesAriaLabel')}
          className="flex w-52 shrink-0 flex-col border-r border-border/60 bg-sidebar/50"
        >
          <div className="flex items-center justify-between border-b border-border/50 px-2.5 py-1.5">
            <span className="text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('combined.filesHeader', { count: files.length })}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={toggleAll}
                className="rounded px-1.5 py-0.5 text-3xs text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                {allCollapsed ? t('combined.expandAll') : t('combined.collapseAll')}
              </button>
              <button
                type="button"
                aria-label={t('combined.hideFileTree')}
                title={t('combined.hideFileTree')}
                onClick={() => setTreeOpen(false)}
                className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <FolderTree size={12} />
              </button>
            </div>
          </div>
          <ScrollArea className="flex-1">
            <div className="space-y-0.5 p-1.5">
              {files.map((file) => {
                const key = fileEntryKey(file)
                const noteCount = noteCountByFile.get(file.path) ?? 0
                const fileName = file.path.split('/').pop() || file.path
                const dirName = file.path.includes('/')
                  ? file.path.slice(0, file.path.lastIndexOf('/'))
                  : ''
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => jumpToFile(key)}
                    className={cn(
                      'flex w-full items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-2xs transition-colors hover:bg-sidebar-accent/60',
                      collapsedKeys.has(key) ? 'text-muted-foreground/70' : 'text-foreground'
                    )}
                  >
                    <StatusGlyph status={file.status} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium leading-tight">{fileName}</div>
                      {dirName && (
                        <div className="truncate text-4xs text-muted-foreground/70 leading-tight">
                          {dirName}
                        </div>
                      )}
                    </div>
                    {noteCount > 0 && (
                      <span className="shrink-0 rounded-full bg-primary/15 px-1 text-4xs font-medium text-primary">
                        {noteCount}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </ScrollArea>
        </aside>
      )}

      {/* Main combined diff stream */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {!treeOpen && (
          <div className="flex items-center justify-between border-b border-border/50 bg-sidebar/40 px-2.5 py-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 gap-1.5 px-2 text-2xs"
              onClick={() => setTreeOpen(true)}
            >
              <FolderTree size={12} />
              {t('combined.showFileTree', { count: files.length })}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-2xs"
              onClick={toggleAll}
            >
              {allCollapsed ? t('combined.expandAll') : t('combined.collapseAll')}
            </Button>
          </div>
        )}

        <ScrollArea className="flex-1">
          <div>
            {files.map((file, idx) => {
              const key = fileEntryKey(file)
              const dKey = diffKey(cwd, file.path, file.staged)
              return (
                <LazyFileDiffSection
                  key={key}
                  cwd={cwd}
                  file={file}
                  diff={Object.prototype.hasOwnProperty.call(diffs, dKey) ? diffs[dKey] : undefined}
                  mode={mode}
                  collapsed={collapsedKeys.has(key)}
                  eager={idx < INITIAL_EAGER_FILES}
                  noteCount={noteCountByFile.get(file.path) ?? 0}
                  onToggleCollapse={() => toggleCollapse(key)}
                  onRequestDiff={onRequestDiff}
                  onStageHunk={onStageHunk}
                  onUnstageHunk={onUnstageHunk}
                  sectionRef={(el) => {
                    if (el) sectionRefs.current.set(key, el)
                    else sectionRefs.current.delete(key)
                  }}
                />
              )
            })}
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
