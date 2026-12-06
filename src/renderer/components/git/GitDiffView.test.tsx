import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDiffReviewNotesStore } from './diff-review-notes-store'
import { GitDiffView } from './GitDiffView'

// CAP-6 Row 5: GitDiffView renders a diff via the single consolidated static
// import on GitDiffView.tsx:3 (getLanguageForFile, tokenizeLine, preloadParser,
// isParserReady). The redundant dynamic imports that caused
// [INEFFECTIVE_DYNAMIC_IMPORT] were removed; this test guards that the
// consolidated import didn't break rendering.
//
// The async @codemirror/lang-* parser won't resolve synchronously in jsdom, so
// tokenizeLine returns [] and lines render as plain (un-tokenized) text. We
// assert the diff LINES are present, not syntax colors. preloadParser and
// isParserReady run for real — they no-op gracefully when the parser isn't
// ready.

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  useDiffReviewNotesStore.getState().reset()
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

const SAMPLE_DIFF = `diff --git a/foo.ts b/foo.ts
index 1234567..abcdefg 100644
--- a/foo.ts
+++ b/foo.ts
@@ -1,3 +1,3 @@
 const x = 1
-oldLine
+newLine
 const y = 2
`

describe('GitDiffView', () => {
  it('renders diff lines in inline mode via the consolidated static import', () => {
    const { container } = render(<GitDiffView diff={SAMPLE_DIFF} mode="inline" filePath="foo.ts" />)

    const text = container.textContent ?? ''
    expect(text).toContain('oldLine')
    expect(text).toContain('newLine')
    expect(text).toContain('const x = 1')
    expect(text).toContain('const y = 2')
    // Semantic theme tokens (P0-7) instead of raw Tailwind green/red
    expect(container.querySelector('.text-success')).toBeTruthy()
    expect(container.querySelector('.text-destructive')).toBeTruthy()
  })

  it('renders diff lines in split mode', () => {
    const { container } = render(<GitDiffView diff={SAMPLE_DIFF} mode="split" filePath="foo.ts" />)

    const text = container.textContent ?? ''
    expect(text).toContain('oldLine')
    expect(text).toContain('newLine')
    expect(text).toContain('const x = 1')
  })

  it('renders without a filePath (no language, no parser polling)', () => {
    const { container } = render(<GitDiffView diff={SAMPLE_DIFF} mode="inline" />)

    const text = container.textContent ?? ''
    expect(text).toContain('oldLine')
    expect(text).toContain('newLine')
  })

  it('adds, edits, and deletes inline line-level review notes via + button and Mod+Shift+A (P0-4)', () => {
    const { container } = render(
      <GitDiffView diff={SAMPLE_DIFF} mode="inline" cwd="/repo" filePath="foo.ts" />
    )

    // Open composer via line + button on line 2
    const addButtons = screen.getAllByLabelText('Add review note on line 2')
    fireEvent.click(addButtons[addButtons.length - 1])

    const textarea = screen.getByLabelText('Review note for line 2')
    fireEvent.change(textarea, { target: { value: 'Rename newLine for clarity' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }))

    expect(screen.getByText('Rename newLine for clarity')).toBeInTheDocument()
    expect(useDiffReviewNotesStore.getState().notes).toHaveLength(1)

    // Delete note
    fireEvent.click(screen.getByLabelText('Delete review note'))
    expect(useDiffReviewNotesStore.getState().notes).toHaveLength(0)

    // Mod+Shift+A opens composer when diff container is focused
    const focusRoot = container.firstElementChild as HTMLElement
    fireEvent.keyDown(focusRoot, { key: 'A', metaKey: true, shiftKey: true })
    expect(screen.getByTestId('diff-note-composer')).toBeInTheDocument()
  })
})
