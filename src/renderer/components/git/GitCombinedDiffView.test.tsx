import type { GitStatusDetail } from '@shared/types/ipc.types'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { diffKey } from '@/stores/git-status-store'
import { useDiffReviewNotesStore } from './diff-review-notes-store'
import { GitCombinedDiffView } from './GitCombinedDiffView'

const DIFF_A = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
-const a = 1
+const a = 2
`

const DIFF_B = `diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,2 @@
-const b = 'old'
+const b = 'new'
`

describe('GitCombinedDiffView (P1-8)', () => {
  beforeEach(() => {
    window.localStorage.clear()
    useDiffReviewNotesStore.getState().reset()
  })

  it('renders collapsible file tree and all file diffs, requesting missing diffs lazily', () => {
    const files: GitStatusDetail[] = [
      { path: 'src/a.ts', staged: false, status: 'modified' },
      { path: 'src/b.ts', staged: true, status: 'added' }
    ]
    const onRequestDiff = vi.fn()

    const { container } = render(
      <GitCombinedDiffView
        cwd="/repo"
        files={files}
        diffs={{ [diffKey('/repo', 'src/a.ts', false)]: DIFF_A }}
        mode="inline"
        onRequestDiff={onRequestDiff}
      />
    )

    expect(screen.getByTestId('git-combined-diff-view')).toBeInTheDocument()
    expect(container.textContent).toContain('const a = 2')
    // Missing diff for src/b.ts should be requested automatically
    expect(onRequestDiff).toHaveBeenCalledWith('src/b.ts', true)

    // Collapse all hides diff body
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }))
    expect(container.textContent).not.toContain('const a = 2')

    // Expand all restores diff body
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))
    expect(container.textContent).toContain('const a = 2')
  })

  it('supports collapsing and restoring the file tree sidebar and displays note badges', () => {
    useDiffReviewNotesStore.getState().addNote({
      cwd: '/repo',
      filePath: 'src/b.ts',
      lineNumber: 1,
      side: 'new',
      lineKind: 'addition',
      lineContent: "const b = 'new'",
      note: 'Verify naming'
    })

    const files: GitStatusDetail[] = [{ path: 'src/b.ts', staged: false, status: 'modified' }]
    render(
      <GitCombinedDiffView
        cwd="/repo"
        files={files}
        diffs={{ [diffKey('/repo', 'src/b.ts', false)]: DIFF_B }}
        mode="inline"
        onRequestDiff={vi.fn()}
      />
    )

    expect(screen.getByText('1 note')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Hide file tree'))
    expect(screen.getByRole('button', { name: /Show file tree/i })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Show file tree/i }))
    expect(screen.getByLabelText('Combined diff files')).toBeInTheDocument()
  })
})
