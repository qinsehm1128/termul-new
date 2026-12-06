import { beforeEach, describe, expect, it } from 'vitest'
import {
  formatDiffReviewNotesForAgent,
  selectNotesForFile,
  selectNotesForRepo,
  useDiffReviewNotesStore
} from './diff-review-notes-store'

describe('diff-review-notes-store (P0-4)', () => {
  beforeEach(() => {
    window.localStorage.clear()
    useDiffReviewNotesStore.getState().reset()
  })

  it('adds, updates, removes, and persists review notes per project and file', () => {
    const store = useDiffReviewNotesStore.getState()
    const n1 = store.addNote({
      cwd: '/repo-a',
      filePath: 'src/app.ts',
      lineNumber: 12,
      side: 'new',
      lineKind: 'addition',
      lineContent: 'const x = fetchUser()',
      note: 'Handle null user gracefully'
    })
    const n2 = store.addNote({
      cwd: '/repo-a',
      filePath: 'src/utils.ts',
      lineNumber: 5,
      side: 'old',
      lineKind: 'deletion',
      lineContent: 'return oldVal',
      note: 'Confirm backward compatibility'
    })
    store.addNote({
      cwd: '/repo-b',
      filePath: 'src/app.ts',
      lineNumber: 1,
      side: 'new',
      lineKind: 'context',
      lineContent: 'export {}',
      note: 'Other project note'
    })

    const all = useDiffReviewNotesStore.getState().notes
    expect(selectNotesForFile(all, '/repo-a', 'src/app.ts')).toHaveLength(1)
    expect(selectNotesForRepo(all, '/repo-a')).toHaveLength(2)

    store.updateNote(n1.id, 'Handle null user and add retry')
    expect(useDiffReviewNotesStore.getState().notes.find((n) => n.id === n1.id)?.note).toBe(
      'Handle null user and add retry'
    )

    // Verify localStorage persistence
    const raw = window.localStorage.getItem('termul:diff-review-notes:v1')
    expect(raw).toBeTruthy()
    expect(raw).toContain('Handle null user and add retry')

    // Clearing delivered IDs only removes delivered notes
    store.removeNotes([n1.id])
    expect(selectNotesForRepo(useDiffReviewNotesStore.getState().notes, '/repo-a')).toEqual([n2])

    store.clearNotesForRepo('/repo-a')
    expect(selectNotesForRepo(useDiffReviewNotesStore.getState().notes, '/repo-a')).toHaveLength(0)
    expect(selectNotesForRepo(useDiffReviewNotesStore.getState().notes, '/repo-b')).toHaveLength(1)
  })

  it('formats diff review notes grouped by @filepath:line for Agent delivery', () => {
    const store = useDiffReviewNotesStore.getState()
    const n1 = store.addNote({
      cwd: '/repo',
      filePath: 'src/a.ts',
      lineNumber: 20,
      side: 'new',
      lineKind: 'addition',
      lineContent: 'doWork()',
      note: 'Check error handling'
    })
    const n2 = store.addNote({
      cwd: '/repo',
      filePath: 'src/a.ts',
      lineNumber: 4,
      side: 'old',
      lineKind: 'deletion',
      lineContent: 'oldWork()',
      note: 'Was this intentionally removed?'
    })

    const prompt = formatDiffReviewNotesForAgent([n1, n2])
    expect(prompt).toContain('## Diff Review Notes')
    expect(prompt).toContain('### @src/a.ts')
    // Sorted by lineNumber ascending
    expect(prompt.indexOf('@src/a.ts:4')).toBeLessThan(prompt.indexOf('@src/a.ts:20'))
    expect(prompt).toContain('`-oldWork()`')
    expect(prompt).toContain('`+doWork()`')
    expect(prompt).toContain('Check error handling')
  })
})
