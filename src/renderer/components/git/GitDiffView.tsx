import { MessageSquarePlus, Pencil, Plus, Trash2 } from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { buildHunkPatches, type HunkPatch } from '@/lib/build-hunk-patch'
import {
  getLanguageForFile,
  isParserReady,
  preloadParser,
  tokenizeLine
} from '@/lib/diff-syntax-highlight'
import {
  type GitDiffViewMode,
  type ParsedDiffLine,
  parseUnifiedDiffInline,
  parseUnifiedDiffSplit
} from '@/lib/parse-unified-diff'
import { cn } from '@/lib/utils'
import { computeWordDiff, getChangedRanges } from '@/lib/word-diff'
import {
  type DiffReviewNote,
  type DiffReviewNoteLineKind,
  type DiffReviewNoteSide,
  selectNotesForFile,
  useDiffReviewNotesStore
} from './diff-review-notes-store'

interface GitDiffViewProps {
  diff: string
  mode: GitDiffViewMode
  filePath?: string
  /** Repository/worktree root path; enables persistent line-level review notes when paired with `filePath`. */
  cwd?: string
  /** Explicit override to toggle inline review note controls (defaults to `Boolean(cwd && filePath)`). */
  enableReviewNotes?: boolean
  /**
   * Which side of the diff is displayed: working-tree changes (`unstaged`,
   * hunk action stages) or staged changes (`staged`, hunk action unstages).
   * When omitted, no per-hunk action is rendered.
   */
  diffSide?: 'unstaged' | 'staged'
  /** Per-hunk stage callback. Receives a single-hunk patch built from `diff`. */
  onStageHunk?: (patch: string) => void
  /** Per-hunk unstage callback. */
  onUnstageHunk?: (patch: string) => void
}

/** Which side a hunk action should target for the given diff side. */
type HunkAction = 'stage' | 'unstage'

interface ReviewLineTarget {
  lineNumber: number
  side: DiffReviewNoteSide
  lineKind: DiffReviewNoteLineKind
  lineContent: string
}

function reviewTargetKey(side: DiffReviewNoteSide, lineNumber: number): string {
  return `${side}:${lineNumber}`
}

function getLineReviewTarget(
  line: ParsedDiffLine,
  preferredSide?: DiffReviewNoteSide
): ReviewLineTarget | null {
  if (line.kind !== 'addition' && line.kind !== 'deletion' && line.kind !== 'context') {
    return null
  }
  if (preferredSide === 'old' && line.oldLineNumber !== undefined) {
    return {
      lineNumber: line.oldLineNumber,
      side: 'old',
      lineKind: line.kind,
      lineContent: line.text
    }
  }
  if (preferredSide === 'new' && line.newLineNumber !== undefined) {
    return {
      lineNumber: line.newLineNumber,
      side: 'new',
      lineKind: line.kind,
      lineContent: line.text
    }
  }
  if (line.kind === 'deletion' && line.oldLineNumber !== undefined) {
    return {
      lineNumber: line.oldLineNumber,
      side: 'old',
      lineKind: 'deletion',
      lineContent: line.text
    }
  }
  if (line.newLineNumber !== undefined) {
    return {
      lineNumber: line.newLineNumber,
      side: 'new',
      lineKind: line.kind,
      lineContent: line.text
    }
  }
  if (line.oldLineNumber !== undefined) {
    return {
      lineNumber: line.oldLineNumber,
      side: 'old',
      lineKind: line.kind,
      lineContent: line.text
    }
  }
  return null
}

// Semantic theme tokens (P0-7): harmonious in Velvet Plum dark & light themes.
function lineClass(kind: ParsedDiffLine['kind']): string {
  return cn(
    'px-2 py-0.5 min-h-[1.25rem]',
    kind === 'addition' && 'bg-success/10 text-success',
    kind === 'deletion' && 'bg-destructive/10 text-destructive',
    (kind === 'header' || kind === 'meta') && 'text-muted-foreground italic bg-muted/20',
    kind === 'context' && 'text-foreground/90'
  )
}

interface ChangedRange {
  start: number
  end: number
}

function parseStyleString(styleStr: string): React.CSSProperties {
  const props: Record<string, string> = {}
  const parts = styleStr.split(';')
  for (const part of parts) {
    const idx = part.indexOf(':')
    if (idx > 0) {
      const key = part.slice(0, idx).trim()
      const value = part.slice(idx + 1).trim()
      if (key && value) {
        props[key] = value
      }
    }
  }
  return props as React.CSSProperties
}

function shiftRanges(ranges: ChangedRange[], offset: number): ChangedRange[] {
  return ranges
    .map((r) => ({ start: Math.max(0, r.start - offset), end: r.end - offset }))
    .filter((r) => r.end > r.start)
}

function WordDiffSpan({
  text,
  kind
}: {
  text: string
  kind: 'deletion' | 'addition'
}): React.JSX.Element {
  return (
    <span
      className={cn(
        'rounded-sm',
        kind === 'deletion' && 'bg-destructive/25',
        kind === 'addition' && 'bg-success/25'
      )}
    >
      {text}
    </span>
  )
}

function renderWithWordDiff(
  text: string,
  changedRanges: ChangedRange[],
  kind: 'deletion' | 'addition'
): React.JSX.Element {
  if (changedRanges.length === 0) {
    return <>{text}</>
  }

  const result: React.ReactNode[] = []
  let pos = 0

  for (let i = 0; i < changedRanges.length; i += 1) {
    const range = changedRanges[i]
    if (range.start > pos) {
      result.push(text.slice(pos, range.start))
    }
    result.push(<WordDiffSpan key={i} text={text.slice(range.start, range.end)} kind={kind} />)
    pos = range.end
  }

  if (pos < text.length) {
    result.push(text.slice(pos))
  }

  return <>{result}</>
}

function HighlightedContent({
  text,
  language,
  changedRanges,
  kind
}: {
  text: string
  language: string
  changedRanges: ChangedRange[]
  kind: 'deletion' | 'addition' | 'context'
}): React.JSX.Element {
  const tokenSpans = tokenizeLine(text, language)
  const hasChanged = kind !== 'context' && changedRanges.length > 0

  if (tokenSpans.length === 0) {
    if (hasChanged) {
      return <>{renderWithWordDiff(text, changedRanges, kind)}</>
    }
    return <>{text}</>
  }

  return (
    <>
      {tokenSpans.map((span, i) => {
        const spanText = text.slice(span.start, span.end)
        const shifted = shiftRanges(changedRanges, span.start)
        const style = span.color ? parseStyleString(span.color) : undefined
        if (hasChanged) {
          return (
            <span key={i} style={style}>
              {renderWithWordDiff(spanText, shifted, kind)}
            </span>
          )
        }
        return (
          <span key={i} style={style}>
            {spanText}
          </span>
        )
      })}
    </>
  )
}

function computeInlineWordDiffRanges(
  lines: ParsedDiffLine[]
): Map<number, { removed: ChangedRange[]; added: ChangedRange[] }> {
  const result = new Map<number, { removed: ChangedRange[]; added: ChangedRange[] }>()
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    if (line.kind !== 'deletion') {
      i += 1
      continue
    }

    const deletionStart = i
    while (i < lines.length && lines[i].kind === 'deletion') {
      i += 1
    }
    const deletionEnd = i

    const additionStart = i
    while (i < lines.length && lines[i].kind === 'addition') {
      i += 1
    }
    const additionEnd = i

    const deletionCount = deletionEnd - deletionStart
    const additionCount = additionEnd - additionStart

    if (additionCount === 0) {
      continue
    }

    const pairCount = Math.min(deletionCount, additionCount)
    for (let p = 0; p < pairCount; p += 1) {
      const delLine = lines[deletionStart + p]
      const addLine = lines[additionStart + p]
      const segments = computeWordDiff(delLine.text, addLine.text)
      const removedRanges = getChangedRanges(segments, 'removed')
      const addedRanges = getChangedRanges(segments, 'added')
      result.set(deletionStart + p, { removed: removedRanges, added: [] })
      result.set(additionStart + p, { removed: [], added: addedRanges })
    }
  }

  return result
}

function HunkActionBar({
  action,
  onAction
}: {
  action: HunkAction
  onAction?: () => void
}): React.JSX.Element | null {
  const { t } = useTranslation('git')
  if (!onAction) return null
  const label = action === 'stage' ? t('diff.stageHunk') : t('diff.unstageHunk')
  return (
    <button
      type="button"
      onClick={onAction}
      className="ml-2 inline-flex items-center rounded border border-border/60 bg-background/80 px-1.5 py-0.5 text-3xs font-medium uppercase tracking-wide text-muted-foreground hover:bg-accent hover:text-accent-foreground"
      title={label}
      aria-label={label}
    >
      {label}
    </button>
  )
}

function InlineNoteComposer({
  filePath,
  target,
  initialValue = '',
  submitLabel,
  onSave,
  onCancel
}: {
  filePath: string
  target: ReviewLineTarget
  initialValue?: string
  submitLabel?: string
  onSave: (note: string) => void
  onCancel: () => void
}): React.JSX.Element {
  const { t } = useTranslation('git')
  const [value, setValue] = useState(initialValue)
  const resolvedSubmitLabel = submitLabel ?? t('reviewNotes.saveNote')

  const handleSubmit = () => {
    const trimmed = value.trim()
    if (!trimmed) return
    onSave(trimmed)
  }

  return (
    <div
      data-testid="diff-note-composer"
      className="my-1.5 mx-2 rounded-md border border-primary/40 bg-card p-2 font-sans shadow-sm"
    >
      <div className="mb-1 flex items-center justify-between text-3xs text-muted-foreground">
        <span className="font-mono">
          @{filePath}:{target.lineNumber}
          {target.side === 'old' ? ` (${t('reviewNotes.oldSide')})` : ''}
        </span>
        <span>{t('reviewNotes.shortcutHint')}</span>
      </div>
      <textarea
        // biome-ignore lint/a11y/noAutofocus: explicit user action opened this inline review note composer
        autoFocus
        rows={2}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onCancel()
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            e.stopPropagation()
            handleSubmit()
          }
        }}
        placeholder={t('reviewNotes.placeholder', { filePath, line: target.lineNumber })}
        aria-label={t('reviewNotes.inputAriaLabel', { line: target.lineNumber })}
        className="w-full resize-none rounded border border-border/70 bg-background px-2 py-1.5 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-2xs"
          onClick={onCancel}
        >
          {t('common.cancel')}
        </Button>
        <Button
          type="button"
          size="sm"
          className="h-6 px-2.5 text-2xs"
          disabled={!value.trim()}
          onClick={handleSubmit}
        >
          {resolvedSubmitLabel}
        </Button>
      </div>
    </div>
  )
}

function InlineNoteThread({
  notes,
  onUpdate,
  onDelete
}: {
  notes: DiffReviewNote[]
  onUpdate: (id: string, note: string) => void
  onDelete: (id: string) => void
}): React.JSX.Element | null {
  const { t } = useTranslation('git')
  const [editingId, setEditingId] = useState<string | null>(null)

  if (notes.length === 0) return null

  return (
    <div className="my-1 mx-2 space-y-1 font-sans">
      {notes.map((entry) =>
        editingId === entry.id ? (
          <InlineNoteComposer
            key={entry.id}
            filePath={entry.filePath}
            target={{
              lineNumber: entry.lineNumber,
              side: entry.side,
              lineKind: entry.lineKind,
              lineContent: entry.lineContent
            }}
            initialValue={entry.note}
            submitLabel={t('reviewNotes.updateNote')}
            onSave={(nextText) => {
              onUpdate(entry.id, nextText)
              setEditingId(null)
            }}
            onCancel={() => setEditingId(null)}
          />
        ) : (
          <div
            key={entry.id}
            data-testid="diff-review-note"
            className="group/note flex items-start gap-2 rounded-md border border-border/80 bg-card/90 px-2.5 py-1.5 text-xs text-foreground"
          >
            <MessageSquarePlus size={13} className="mt-0.5 shrink-0 text-primary" />
            <div className="min-w-0 flex-1">
              <div className="mb-0.5 text-3xs font-mono text-muted-foreground">
                @{entry.filePath}:{entry.lineNumber}
                {entry.side === 'old' ? ` (${t('reviewNotes.oldSide')})` : ''}
              </div>
              <p className="whitespace-pre-wrap break-words text-xs text-foreground">
                {entry.note}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-0.5 opacity-70 transition-opacity group-hover/note:opacity-100">
              <button
                type="button"
                aria-label={t('reviewNotes.edit')}
                title={t('reviewNotes.edit')}
                onClick={() => setEditingId(entry.id)}
                className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <Pencil size={11} />
              </button>
              <button
                type="button"
                aria-label={t('reviewNotes.delete')}
                title={t('reviewNotes.delete')}
                onClick={() => onDelete(entry.id)}
                className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 size={11} />
              </button>
            </div>
          </div>
        )
      )}
    </div>
  )
}

interface ReviewCallbacks {
  enabled: boolean
  filePath: string
  notesByKey: Map<string, DiffReviewNote[]>
  composerTarget: ReviewLineTarget | null
  onOpenComposer: (target: ReviewLineTarget) => void
  onHoverLine: (target: ReviewLineTarget) => void
  onSaveNewNote: (target: ReviewLineTarget, note: string) => void
  onCloseComposer: () => void
  onUpdateNote: (id: string, note: string) => void
  onDeleteNote: (id: string) => void
}

function InlineDiff({
  diff,
  language,
  hunkByIndex,
  action,
  onAction,
  review
}: {
  diff: string
  language: string
  hunkByIndex: Map<number, HunkPatch>
  action?: HunkAction
  onAction?: (patch: string) => void
  review: ReviewCallbacks
}): React.JSX.Element {
  const { t } = useTranslation('git')
  const lines = useMemo(() => parseUnifiedDiffInline(diff), [diff])
  const wordDiffRanges = useMemo(() => computeInlineWordDiffRanges(lines), [lines])

  return (
    <div className="p-4 font-mono text-xs min-w-full" style={{ tabSize: 4, MozTabSize: 4 }}>
      {lines.map((line, i) => {
        const isHunkBody =
          line.kind === 'context' || line.kind === 'deletion' || line.kind === 'addition'
        const diffRanges = wordDiffRanges.get(i)
        const changedRanges =
          line.kind === 'deletion'
            ? (diffRanges?.removed ?? [])
            : line.kind === 'addition'
              ? (diffRanges?.added ?? [])
              : []
        const target = review.enabled ? getLineReviewTarget(line) : null
        const key = target ? reviewTargetKey(target.side, target.lineNumber) : null
        const lineNotes = key ? (review.notesByKey.get(key) ?? []) : []
        const isComposerOpen = Boolean(
          target &&
            review.composerTarget &&
            review.composerTarget.side === target.side &&
            review.composerTarget.lineNumber === target.lineNumber
        )

        return (
          <div key={i} className="w-full">
            <div
              className="group/diffline flex w-full items-stretch"
              onMouseEnter={() => {
                if (target) review.onHoverLine(target)
              }}
            >
              {/* Review comment gutter button */}
              {review.enabled && (
                <div className="flex w-6 shrink-0 select-none items-center justify-center">
                  {target ? (
                    <button
                      type="button"
                      aria-label={t('reviewNotes.addOnLine', { line: target.lineNumber })}
                      title={t('reviewNotes.addOnLineTitle', { line: target.lineNumber })}
                      onClick={() => review.onOpenComposer(target)}
                      className={cn(
                        'flex h-4 w-4 items-center justify-center rounded bg-primary/15 text-primary transition-opacity hover:bg-primary hover:text-primary-foreground',
                        lineNotes.length > 0 || isComposerOpen
                          ? 'opacity-100'
                          : 'opacity-0 group-hover/diffline:opacity-100 focus-visible:opacity-100'
                      )}
                    >
                      <Plus size={11} />
                    </button>
                  ) : null}
                </div>
              )}

              {/* Old line number gutter */}
              <div className="w-11 shrink-0 select-none border-r border-border/40 px-2 py-0.5 min-h-[1.25rem] text-right text-muted-foreground/60">
                {line.oldLineNumber !== undefined ? line.oldLineNumber : ''}
              </div>

              {/* New line number gutter */}
              <div className="mr-2 w-11 shrink-0 select-none border-r border-border/40 px-2 py-0.5 min-h-[1.25rem] text-right text-muted-foreground/60">
                {line.newLineNumber !== undefined ? line.newLineNumber : ''}
              </div>

              {/* Code content */}
              <div
                className={cn(
                  'min-w-0 flex-1 whitespace-pre-wrap break-words',
                  lineClass(line.kind),
                  line.kind === 'deletion' && changedRanges.length > 0 && 'bg-destructive/15',
                  line.kind === 'addition' && changedRanges.length > 0 && 'bg-success/15'
                )}
              >
                {isHunkBody ? (
                  <HighlightedContent
                    text={line.text || ' '}
                    language={language}
                    changedRanges={changedRanges}
                    kind={line.kind as 'deletion' | 'addition' | 'context'}
                  />
                ) : line.kind === 'header' && line.raw.startsWith('@@') ? (
                  <span className="flex items-center">
                    <span className="flex-1">{line.raw}</span>
                    {action ? (
                      <HunkActionBar
                        action={action}
                        onAction={
                          hunkByIndex.has(i) && onAction
                            ? () => onAction(hunkByIndex.get(i)!.patch)
                            : undefined
                        }
                      />
                    ) : null}
                  </span>
                ) : (
                  line.raw || ' '
                )}
              </div>
            </div>

            {lineNotes.length > 0 && (
              <InlineNoteThread
                notes={lineNotes}
                onUpdate={review.onUpdateNote}
                onDelete={review.onDeleteNote}
              />
            )}

            {isComposerOpen && target && (
              <InlineNoteComposer
                filePath={review.filePath}
                target={target}
                onSave={(note) => review.onSaveNewNote(target, note)}
                onCancel={review.onCloseComposer}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

function SplitCell({
  cell,
  side,
  language,
  changedRanges,
  showLineNumber = true,
  review
}: {
  cell: ParsedDiffLine | null
  side: 'left' | 'right'
  language: string
  changedRanges: ChangedRange[]
  showLineNumber?: boolean
  review: ReviewCallbacks
}): React.JSX.Element {
  const { t } = useTranslation('git')
  const lineNumber = side === 'left' ? cell?.oldLineNumber : cell?.newLineNumber
  const noteSide: DiffReviewNoteSide = side === 'left' ? 'old' : 'new'
  const target = review.enabled && cell ? getLineReviewTarget(cell, noteSide) : null

  return (
    <div
      className="group/splitcell flex"
      onMouseEnter={() => {
        if (target) review.onHoverLine(target)
      }}
    >
      {review.enabled && (
        <div className="flex w-5 shrink-0 select-none items-center justify-center">
          {target ? (
            <button
              type="button"
              aria-label={t('reviewNotes.addOnLine', { line: target.lineNumber })}
              title={t('reviewNotes.addOnLineTitle', { line: target.lineNumber })}
              onClick={() => review.onOpenComposer(target)}
              className="flex h-4 w-4 items-center justify-center rounded bg-primary/15 text-primary opacity-0 transition-opacity hover:bg-primary hover:text-primary-foreground group-hover/splitcell:opacity-100 focus-visible:opacity-100"
            >
              <Plus size={10} />
            </button>
          ) : null}
        </div>
      )}
      {showLineNumber && (
        <div className="flex-shrink-0 min-w-[3rem] px-2 py-0.5 min-h-[1.25rem] text-right text-muted-foreground/60 select-none border-r border-border/40">
          {lineNumber !== undefined ? lineNumber : ''}
        </div>
      )}
      <div
        className={cn(
          'flex-1 px-2 py-0.5 min-h-[1.25rem] whitespace-pre-wrap break-words',
          cell ? lineClass(cell.kind) : 'bg-muted/5',
          cell?.kind === 'deletion' && changedRanges.length > 0 && 'bg-destructive/15',
          cell?.kind === 'addition' && changedRanges.length > 0 && 'bg-success/15'
        )}
      >
        {cell ? (
          cell.kind === 'context' || cell.kind === 'deletion' || cell.kind === 'addition' ? (
            <HighlightedContent
              text={cell.text || ' '}
              language={language}
              changedRanges={changedRanges}
              kind={cell.kind as 'deletion' | 'addition' | 'context'}
            />
          ) : (
            cell.raw || ' '
          )
        ) : (
          '\u00a0'
        )}
      </div>
    </div>
  )
}

function SplitDiff({
  diff,
  language,
  hunkByRowIndex,
  action,
  onAction,
  review
}: {
  diff: string
  language: string
  hunkByRowIndex: Map<number, HunkPatch>
  action?: HunkAction
  onAction?: (patch: string) => void
  review: ReviewCallbacks
}): React.JSX.Element {
  const rows = useMemo(() => parseUnifiedDiffSplit(diff), [diff])

  const splitWordDiffRanges = useMemo(() => {
    const leftRanges = new Map<number, ChangedRange[]>()
    const rightRanges = new Map<number, ChangedRange[]>()

    rows.forEach((row, i) => {
      if (row.fullWidth || !row.left || !row.right) return
      if (row.left.kind !== 'deletion' || row.right.kind !== 'addition') return

      const segments = computeWordDiff(row.left.text, row.right.text)
      leftRanges.set(i, getChangedRanges(segments, 'removed'))
      rightRanges.set(i, getChangedRanges(segments, 'added'))
    })

    return { leftRanges, rightRanges }
  }, [rows])

  return (
    <div className="p-4 font-mono text-xs" style={{ tabSize: 4, MozTabSize: 4 }}>
      {rows.map((row, i) => {
        if (row.fullWidth) {
          return (
            <div
              key={i}
              className={cn(
                lineClass(row.fullWidth.kind),
                row.fullWidth.kind === 'header' &&
                  row.fullWidth.raw.startsWith('@@') &&
                  'flex items-center'
              )}
            >
              <span className="flex-1 whitespace-pre-wrap break-words">{row.fullWidth.raw}</span>
              {row.fullWidth.kind === 'header' &&
              row.fullWidth.raw.startsWith('@@') &&
              action &&
              hunkByRowIndex.has(i) &&
              onAction ? (
                <HunkActionBar
                  action={action}
                  onAction={() => onAction(hunkByRowIndex.get(i)!.patch)}
                />
              ) : null}
            </div>
          )
        }

        const leftTarget = review.enabled && row.left ? getLineReviewTarget(row.left, 'old') : null
        const rightTarget =
          review.enabled && row.right ? getLineReviewTarget(row.right, 'new') : null
        const rowNotes = [
          ...(leftTarget
            ? (review.notesByKey.get(reviewTargetKey(leftTarget.side, leftTarget.lineNumber)) ?? [])
            : []),
          ...(rightTarget
            ? (review.notesByKey.get(reviewTargetKey(rightTarget.side, rightTarget.lineNumber)) ??
              [])
            : [])
        ]
        const composerForRow =
          review.composerTarget &&
          ((leftTarget &&
            review.composerTarget.side === leftTarget.side &&
            review.composerTarget.lineNumber === leftTarget.lineNumber) ||
            (rightTarget &&
              review.composerTarget.side === rightTarget.side &&
              review.composerTarget.lineNumber === rightTarget.lineNumber))
            ? review.composerTarget
            : null

        return (
          <div key={i} className="border-b border-border/20">
            <div className="grid grid-cols-2 gap-0">
              <SplitCell
                cell={row.left}
                side="left"
                language={language}
                changedRanges={splitWordDiffRanges.leftRanges.get(i) ?? []}
                review={review}
              />
              <SplitCell
                cell={row.right}
                side="right"
                language={language}
                changedRanges={splitWordDiffRanges.rightRanges.get(i) ?? []}
                review={review}
              />
            </div>
            {rowNotes.length > 0 && (
              <InlineNoteThread
                notes={rowNotes}
                onUpdate={review.onUpdateNote}
                onDelete={review.onDeleteNote}
              />
            )}
            {composerForRow && (
              <InlineNoteComposer
                filePath={review.filePath}
                target={composerForRow}
                onSave={(note) => review.onSaveNewNote(composerForRow, note)}
                onCancel={review.onCloseComposer}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

export function GitDiffView({
  diff,
  mode,
  filePath,
  cwd,
  enableReviewNotes,
  diffSide,
  onStageHunk,
  onUnstageHunk
}: GitDiffViewProps): React.JSX.Element {
  const language = useMemo(() => (filePath ? getLanguageForFile(filePath) : ''), [filePath])
  const canComment = (enableReviewNotes ?? Boolean(cwd && filePath)) && Boolean(cwd && filePath)

  const allNotes = useDiffReviewNotesStore((s) => s.notes)
  const addNote = useDiffReviewNotesStore((s) => s.addNote)
  const updateNote = useDiffReviewNotesStore((s) => s.updateNote)
  const removeNote = useDiffReviewNotesStore((s) => s.removeNote)

  const [composerTarget, setComposerTarget] = useState<ReviewLineTarget | null>(null)
  const [hoveredLineTarget, setHoveredLineTarget] = useState<ReviewLineTarget | null>(null)

  const fileNotes = useMemo(
    () => (canComment && cwd && filePath ? selectNotesForFile(allNotes, cwd, filePath) : []),
    [allNotes, canComment, cwd, filePath]
  )

  const notesByKey = useMemo(() => {
    const map = new Map<string, DiffReviewNote[]>()
    for (const note of fileNotes) {
      const key = reviewTargetKey(note.side, note.lineNumber)
      const list = map.get(key) ?? []
      list.push(note)
      map.set(key, list)
    }
    return map
  }, [fileNotes])

  const firstReviewableTarget = useMemo(() => {
    if (!canComment) return null
    const parsed = parseUnifiedDiffInline(diff)
    for (const line of parsed) {
      const target = getLineReviewTarget(line)
      if (target) return target
    }
    return null
  }, [canComment, diff])

  useEffect(() => {
    if (language) {
      void preloadParser(filePath ?? '')
    }
  }, [language, filePath])

  const [, setRenderTick] = useState(0)
  useEffect(() => {
    if (!language) return
    let mounted = true
    const checkReady = (): void => {
      if (!mounted) return
      if (isParserReady(language)) {
        setRenderTick((n) => n + 1)
      } else {
        setTimeout(checkReady, 50)
      }
    }
    setTimeout(checkReady, 50)
    return () => {
      mounted = false
    }
  }, [language])

  // Per-hunk stage/unstage (#257). Build single-hunk patches and index them
  // by line/row so each rendered `@@` header can look up its patch.
  const hunks = useMemo(() => buildHunkPatches(diff, filePath ?? ''), [diff, filePath])
  const hunkByInlineIndex = useMemo(() => {
    const m = new Map<number, HunkPatch>()
    for (const h of hunks) m.set(h.headerIndex, h)
    return m
  }, [hunks])
  const hunkBySplitRowIndex = useMemo(() => {
    const m = new Map<number, HunkPatch>()
    const rows = parseUnifiedDiffSplit(diff)
    let hunkIdx = 0
    rows.forEach((row, i) => {
      if (row.fullWidth?.raw.startsWith('@@') && hunks[hunkIdx]) {
        m.set(i, hunks[hunkIdx])
        hunkIdx += 1
      }
    })
    return m
  }, [diff, hunks])

  // The displayed side decides whether a hunk action stages or unstages.
  const action: HunkAction | undefined =
    diffSide === 'unstaged' ? 'stage' : diffSide === 'staged' ? 'unstage' : undefined
  const onAction =
    action === 'stage' ? onStageHunk : action === 'unstage' ? onUnstageHunk : undefined

  const handleSaveNewNote = useCallback(
    (target: ReviewLineTarget, note: string) => {
      if (!cwd || !filePath) return
      addNote({
        cwd,
        filePath,
        lineNumber: target.lineNumber,
        side: target.side,
        lineKind: target.lineKind,
        lineContent: target.lineContent,
        note
      })
      setComposerTarget(null)
    },
    [addNote, cwd, filePath]
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!canComment) return
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
        const target = hoveredLineTarget ?? firstReviewableTarget
        if (!target) return
        e.preventDefault()
        e.stopPropagation()
        setComposerTarget(target)
      }
    },
    [canComment, firstReviewableTarget, hoveredLineTarget]
  )

  const reviewCallbacks: ReviewCallbacks = useMemo(
    () => ({
      enabled: canComment,
      filePath: filePath ?? '',
      notesByKey,
      composerTarget,
      onOpenComposer: setComposerTarget,
      onHoverLine: setHoveredLineTarget,
      onSaveNewNote: handleSaveNewNote,
      onCloseComposer: () => setComposerTarget(null),
      onUpdateNote: updateNote,
      onDeleteNote: removeNote
    }),
    [canComment, filePath, notesByKey, composerTarget, handleSaveNewNote, updateNote, removeNote]
  )

  return (
    <div
      tabIndex={canComment ? 0 : undefined}
      onKeyDown={handleKeyDown}
      className="outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/40"
    >
      {mode === 'split' ? (
        <SplitDiff
          diff={diff}
          language={language}
          hunkByRowIndex={hunkBySplitRowIndex}
          action={action}
          onAction={onAction}
          review={reviewCallbacks}
        />
      ) : (
        <InlineDiff
          diff={diff}
          language={language}
          hunkByIndex={hunkByInlineIndex}
          action={action}
          onAction={onAction}
          review={reviewCallbacks}
        />
      )}
    </div>
  )
}
