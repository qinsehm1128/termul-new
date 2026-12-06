import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useKeyboardShortcutsStore } from '@/stores/keyboard-shortcuts-store'
import { useProjectStore } from '@/stores/project-store'
import {
  DEFAULT_FLOATING_TERMINAL_HEIGHT,
  FLOATING_TERMINAL_STORAGE_KEY,
  FloatingTerminalDrawer,
  useFloatingTerminalDrawerStore
} from './FloatingTerminalDrawer'

const { mockTerminate } = vi.hoisted(() => ({
  mockTerminate: vi.fn(() => Promise.resolve({ success: true }))
}))

vi.mock('@/lib/api', () => ({
  terminalApi: {
    terminate: mockTerminate,
    write: vi.fn(() => Promise.resolve({ success: true }))
  }
}))

describe('FloatingTerminalDrawer', () => {
  beforeEach(() => {
    localStorage.clear()
    mockTerminate.mockClear()
    useFloatingTerminalDrawerStore.setState({ isOpen: false })
    useProjectStore.setState({
      projects: [{ id: 'p1', name: 'Alpha', color: 'blue', path: '/work/alpha' }],
      activeProjectId: 'p1'
    })
    useKeyboardShortcutsStore.setState((state) => ({
      shortcuts: {
        ...state.shortcuts,
        toggleFloatingTerminal: {
          ...state.shortcuts.toggleFloatingTerminal,
          id: 'toggleFloatingTerminal',
          name: 'Toggle Quick Terminal',
          description: 'Toggle floating quick terminal drawer',
          defaultKey: 'ctrl+alt+a',
          customKey: 'ctrl+alt+a',
          category: 'terminal'
        }
      }
    }))
  })

  it('toggles open and collapsed via toggleFloatingTerminal shortcut without unmounting terminal', () => {
    const renderTerminal = vi.fn(({ isVisible, cwd }) => (
      <div data-testid="mock-terminal" data-visible={String(isVisible)} data-cwd={cwd ?? ''} />
    ))

    render(<FloatingTerminalDrawer renderTerminal={renderTerminal} />)
    expect(screen.queryByTestId('floating-terminal-drawer')).toBeNull()

    // Open via Ctrl+Alt+A
    fireEvent.keyDown(window, { key: 'a', code: 'KeyA', ctrlKey: true, altKey: true })
    const drawer = screen.getByTestId('floating-terminal-drawer')
    expect(drawer).toHaveAttribute('data-state', 'open')
    expect(drawer.style.height).toBe(`${DEFAULT_FLOATING_TERMINAL_HEIGHT}px`)
    expect(screen.getByTestId('mock-terminal')).toHaveAttribute('data-cwd', '/work/alpha')
    expect(screen.getByTestId('mock-terminal')).toHaveAttribute('data-visible', 'true')

    // Toggle closed -> collapses while keeping terminal mounted
    fireEvent.keyDown(window, { key: 'a', code: 'KeyA', ctrlKey: true, altKey: true })
    expect(screen.getByTestId('floating-terminal-drawer')).toHaveAttribute(
      'data-state',
      'collapsed'
    )
    expect(screen.getByTestId('mock-terminal')).toHaveAttribute('data-visible', 'false')
  })

  it('persists maximized state and restores height from localStorage', () => {
    localStorage.setItem(
      FLOATING_TERMINAL_STORAGE_KEY,
      JSON.stringify({ heightPx: 410, maximized: false })
    )
    useFloatingTerminalDrawerStore.setState({ isOpen: true })

    render(<FloatingTerminalDrawer renderTerminal={() => <div data-testid="mock-terminal" />} />)

    const drawer = screen.getByTestId('floating-terminal-drawer')
    expect(drawer.style.height).toBe('410px')
    expect(drawer).toHaveAttribute('data-maximized', 'false')

    fireEvent.click(screen.getByLabelText('Maximize quick terminal'))
    expect(drawer).toHaveAttribute('data-maximized', 'true')
    expect(JSON.parse(localStorage.getItem(FLOATING_TERMINAL_STORAGE_KEY) ?? '{}')).toEqual({
      heightPx: 410,
      maximized: true
    })

    fireEvent.click(screen.getByLabelText('Restore quick terminal'))
    expect(drawer).toHaveAttribute('data-maximized', 'false')
  })

  it('terminates spawned PTY and unmounts surface on close button click', () => {
    useFloatingTerminalDrawerStore.setState({ isOpen: true })

    render(
      <FloatingTerminalDrawer
        renderTerminal={({ onSpawned }) => (
          <button type="button" onClick={() => onSpawned('pty-quick-99')}>
            Bind PTY
          </button>
        )}
      />
    )

    fireEvent.click(screen.getByText('Bind PTY'))
    fireEvent.click(screen.getByLabelText('Close quick terminal'))

    expect(mockTerminate).toHaveBeenCalledWith('pty-quick-99')
    expect(useFloatingTerminalDrawerStore.getState().isOpen).toBe(false)
    expect(screen.queryByTestId('floating-terminal-drawer')).toBeNull()
  })
})
