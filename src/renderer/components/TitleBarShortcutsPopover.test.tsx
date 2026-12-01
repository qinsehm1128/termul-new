import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TitleBarShortcutsPopover } from './TitleBarShortcutsPopover'

vi.mock('@/hooks/use-keyboard-shortcuts', () => ({
  useUpdateShortcut: () => vi.fn(),
  useResetShortcut: () => vi.fn()
}))

const { mockNavigate } = vi.hoisted(() => ({ mockNavigate: vi.fn() }))

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return { ...actual, useNavigate: () => mockNavigate }
})

function openPopover(): HTMLElement {
  render(
    <MemoryRouter>
      <TitleBarShortcutsPopover buttonClassName="rail-button" />
    </MemoryRouter>
  )
  fireEvent.click(screen.getByRole('button', { name: 'Open keyboard shortcuts menu' }))
  return screen.getByRole('dialog')
}

describe('TitleBarShortcutsPopover', () => {
  beforeEach(() => {
    mockNavigate.mockClear()
  })

  it('lists every shortcut grouped by category, not just a quick list', () => {
    const dialog = openPopover()

    expect(within(dialog).getByText('Terminal')).toBeInTheDocument()
    expect(within(dialog).getByText('Worktrees')).toBeInTheDocument()
    // Outside the old hardcoded quick list:
    expect(
      within(dialog).getByRole('button', { name: 'Record Merge Worktree to Main shortcut' })
    ).toBeInTheDocument()
    expect(
      within(dialog).getByRole('button', { name: 'Record Split Right shortcut' })
    ).toBeInTheDocument()
  })

  it('filters by label and hides non-matching shortcuts', () => {
    const dialog = openPopover()

    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'split' } })

    expect(
      within(dialog).getByRole('button', { name: 'Record Split Right shortcut' })
    ).toBeInTheDocument()
    expect(
      within(dialog).queryByRole('button', { name: 'Record Clear Terminal shortcut' })
    ).not.toBeInTheDocument()
  })

  it('shows no-match feedback for a search that matches nothing', () => {
    const dialog = openPopover()

    fireEvent.change(within(dialog).getByRole('searchbox'), {
      target: { value: 'definitely-not-a-shortcut' }
    })

    expect(within(dialog).getByText('No shortcuts match.')).toBeInTheDocument()
  })

  it('jumps to the full preferences shortcuts section', () => {
    const dialog = openPopover()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Open all settings' }))

    expect(mockNavigate).toHaveBeenCalledWith('/preferences?section=shortcuts')
  })
})
