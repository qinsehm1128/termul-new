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

  it('mutates drawer height directly during drag and commits to localStorage once on pointerup', () => {
    useFloatingTerminalDrawerStore.setState({ isOpen: true })
    const renderTerminal = vi.fn(() => <div data-testid="mock-terminal" />)

    render(<FloatingTerminalDrawer renderTerminal={renderTerminal} />)
    const drawer = screen.getByTestId('floating-terminal-drawer')
    const handle = screen.getByLabelText('Resize quick terminal')
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    const initialRenderCount = renderTerminal.mock.calls.length
    fireEvent.pointerDown(handle, { clientY: 500 })
    const afterDownRenderCount = renderTerminal.mock.calls.length

    // Multiple pointer moves update the DOM height directly without re-rendering or writing localStorage
    fireEvent.pointerMove(window, { clientY: 460 })
    fireEvent.pointerMove(window, { clientY: 420 })
    expect(drawer.style.height).toBe(`${DEFAULT_FLOATING_TERMINAL_HEIGHT + 80}px`)
    expect(renderTerminal.mock.calls.length).toBe(afterDownRenderCount)
    expect(setItemSpy).not.toHaveBeenCalled()

    // Single commit on pointerup
    fireEvent.pointerUp(window)
    expect(setItemSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(localStorage.getItem(FLOATING_TERMINAL_STORAGE_KEY) ?? '{}')).toEqual({
      heightPx: DEFAULT_FLOATING_TERMINAL_HEIGHT + 80,
      maximized: false
    })
    expect(initialRenderCount).toBeGreaterThan(0)
    setItemSpy.mockRestore()
  })
})
