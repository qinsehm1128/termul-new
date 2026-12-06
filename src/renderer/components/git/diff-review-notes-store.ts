import { create } from 'zustand'
import { randomUUID } from '@/lib/uuid'

export type DiffReviewNoteSide = 'old' | 'new'
export type DiffReviewNoteLineKind = 'addition' | 'deletion' | 'context'

export interface DiffReviewNote {
  id: string
  cwd: string
  filePath: string
  lineNumber: number
  side: DiffReviewNoteSide
  lineKind: DiffReviewNoteLineKind
  lineContent: string
  note: string
  createdAt: number
  updatedAt: number
}

export type NewDiffReviewNoteInput = Omit<DiffReviewNote, 'id' | 'createdAt' | 'updatedAt'>

export interface DiffReviewNotesState {
  notes: DiffReviewNote[]
  addNote: (input: NewDiffReviewNoteInput) => DiffReviewNote
  updateNote: (id: string, note: string) => void
  removeNote: (id: string) => void
  removeNotes: (ids: string[]) => void
  clearNotesForFile: (cwd: string, filePath: string) => void
  clearNotesForRepo: (cwd: string) => void
  reset: () => void
}

const STORAGE_KEY = 'termul:diff-review-notes:v1'
const MAX_STORED_NOTES = 500

function loadPersistedNotes(): DiffReviewNote[] {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return []
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is DiffReviewNote =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as DiffReviewNote).id === 'string' &&
        typeof (item as DiffReviewNote).cwd === 'string' &&
        typeof (item as DiffReviewNote).filePath === 'string' &&
        typeof (item as DiffReviewNote).lineNumber === 'number' &&
        typeof (item as DiffReviewNote).note === 'string'
    )
  } catch {
    return []
  }
}

function persistNotes(notes: DiffReviewNote[]): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return
  }
  try {
    if (notes.length === 0) {
      window.localStorage.removeItem(STORAGE_KEY)
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(notes.slice(-MAX_STORED_NOTES)))
    }
  } catch {
    // Storage quota or private mode — degrade gracefully to in-memory state.
  }
}

export const useDiffReviewNotesStore = create<DiffReviewNotesState>((set) => ({
  notes: loadPersistedNotes(),

  addNote: (input) => {
    const now = Date.now()
    const created: DiffReviewNote = {
      ...input,
      note: input.note.trim(),
      id: randomUUID(),
      createdAt: now,
      updatedAt: now
    }
    set((state) => {
      const next = [...state.notes, created].slice(-MAX_STORED_NOTES)
      persistNotes(next)
      return { notes: next }
    })
    return created
  },

  updateNote: (id, note) => {
    const trimmed = note.trim()
    set((state) => {
      const next = state.notes.map((entry) =>
        entry.id === id ? { ...entry, note: trimmed, updatedAt: Date.now() } : entry
      )
      persistNotes(next)
      return { notes: next }
    })
  },

  removeNote: (id) => {
    set((state) => {
      const next = state.notes.filter((entry) => entry.id !== id)
      persistNotes(next)
      return { notes: next }
    })
  },

  removeNotes: (ids) => {
    if (ids.length === 0) return
    const idSet = new Set(ids)
    set((state) => {
      const next = state.notes.filter((entry) => !idSet.has(entry.id))
      persistNotes(next)
      return { notes: next }
    })
  },

  clearNotesForFile: (cwd, filePath) => {
    set((state) => {
      const next = state.notes.filter(
        (entry) => !(entry.cwd === cwd && entry.filePath === filePath)
      )
      persistNotes(next)
      return { notes: next }
    })
  },

  clearNotesForRepo: (cwd) => {
    set((state) => {
      const next = state.notes.filter((entry) => entry.cwd !== cwd)
      persistNotes(next)
      return { notes: next }
    })
  },

  reset: () => {
    persistNotes([])
    set({ notes: [] })
  }
}))

export function selectNotesForFile(
  notes: readonly DiffReviewNote[],
  cwd: string,
  filePath: string
): DiffReviewNote[] {
  return notes.filter((entry) => entry.cwd === cwd && entry.filePath === filePath)
}

export function selectNotesForRepo(
  notes: readonly DiffReviewNote[],
  cwd: string
): DiffReviewNote[] {
  return notes.filter((entry) => entry.cwd === cwd)
}

/**
 * Format unsent diff review notes grouped by file into an actionable prompt
 * with `@filepath:line` references for Agent Chats and CLI Agents.
 */
export function formatDiffReviewNotesForAgent(
  notes: readonly DiffReviewNote[],
  options?: { heading?: string }
): string {
  if (notes.length === 0) return ''

  const grouped = new Map<string, DiffReviewNote[]>()
  for (const note of notes) {
    const existing = grouped.get(note.filePath) ?? []
    existing.push(note)
    grouped.set(note.filePath, existing)
  }

  const lines: string[] = [options?.heading ?? '## Diff Review Notes', '']
  for (const [filePath, fileNotes] of grouped.entries()) {
    const sorted = [...fileNotes].sort((a, b) => a.lineNumber - b.lineNumber)
    lines.push(`### @${filePath}`)
    for (const item of sorted) {
      const sign = item.lineKind === 'addition' ? '+' : item.lineKind === 'deletion' ? '-' : ' '
      const sideLabel = item.side === 'old' ? ' (old)' : ''
      lines.push(`- **@${filePath}:${item.lineNumber}${sideLabel}**`)
      if (item.lineContent.trim().length > 0) {
        lines.push(`  \`${sign}${item.lineContent.trim()}\``)
      }
      lines.push(`  ${item.note}`)
    }
    lines.push('')
  }

  return lines.join('\n').trim()
}
