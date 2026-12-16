import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import type { ProjectFramesProps } from '@/types/spatial-canvas'
import { CanvasViewport } from './CanvasViewport'
import { ProjectFrames } from './ProjectFrames'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const state = useTerminalCanvasStore.getState
const initial = { x: -20, y: 12, zoom: 0.5 }
function mount() {
  const props = {
    activeProjectId: 'a',
    projects: [
      { id: 'a', name: 'Alpha', color: 'green' },
      { id: 'b', name: 'Beta' },
      { id: 'c', name: 'Gamma' }
    ],
    layout: {
      projects: {
        a: { x: 40, y: 20, width: 640, height: 480 },
        b: { x: 800, y: 20, width: 640, height: 480 },
        c: { x: 40, y: 540, width: 640, height: 480 }
      },
      owners: { terminal: 'a', editor: 'a', betaTerminal: 'b' }
    },
    onActivate: vi.fn(),
    onMove: vi.fn(),
    onArrange: vi.fn(),
    onCreate: vi.fn(),
    onFocus: vi.fn(),
    onOpenProject: vi.fn()
  } satisfies ProjectFramesProps
  const tree = (visible: boolean) => (
    <CanvasViewport enabled activeId={null} onActivate={vi.fn()} onAdd={vi.fn()}>
      {visible && <ProjectFrames {...props} />}
      <div data-canvas-id="editor">editor</div>
    </CanvasViewport>
  )
  const view = render(tree(true))
  const root = view.container.firstElementChild as HTMLElement
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(24, 60, 320, 556))
  const alpha = screen.getByRole('region', { name: 'Alpha' })
  const beta = screen.getByRole('region', { name: 'Beta' })
  const title = within(beta).getByText('Beta')
  return { ...view, props, tree, root, alpha, beta, title }
}

function select(name: string) {
  fireEvent.click(screen.getByRole('menuitem', { name }))
}

function tick() {
  act(() => {
    vi.advanceTimersToNextFrame()
  })
}

describe('ProjectFrames', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    useTerminalCanvasStore.setState({
      scope: 'test',
      mode: 'canvas',
      camera: initial,
      frames: {},
      selected: []
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('renders only projects with canvas windows and counts all window kinds', () => {
    const { alpha, beta, props, root } = mount()
    expect(root.querySelector('[data-canvas-content]')?.firstElementChild).toBe(alpha.parentElement)
    expect(alpha.parentElement?.style.transform).toBe('translate(-20px, 12px) scale(0.5)')
    expect(alpha).toHaveStyle({ left: '40px', top: '20px', width: '640px', height: '480px' })
    expect(alpha).toHaveClass('pointer-events-auto')
    expect(alpha.querySelector('.bg-project-green')).not.toBeNull()
    expect(within(alpha).getByText('2')).toBeInTheDocument()
    expect(within(beta).getByText('1')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Gamma' })).toBeNull()
    fireEvent.click(within(alpha).getByRole('button', { name: 'canvas.projectTerminal' }))
    const buttons = within(beta).getAllByRole('button', { name: 'canvas.projectTerminal' })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveAttribute('data-spatial-control')
    fireEvent.click(buttons[0])
    expect(props.onCreate.mock.calls).toEqual([
      ['a', 'terminal'],
      ['b', 'terminal']
    ])
    expect(props.onActivate).not.toHaveBeenCalled()
    expect(props.onFocus).not.toHaveBeenCalled()
  })

  it('keeps title actions local to the selected project without starting a pan', () => {
    const { title, beta, props } = mount()
    fireEvent.click(title)
    expect(props.onActivate).toHaveBeenCalledWith('b')
    fireEvent.doubleClick(title)
    fireEvent.click(within(beta).getByRole('button', { name: 'canvas.projectFocus' }))
    expect(props.onFocus.mock.calls).toEqual([['b'], ['b']])
    fireEvent.click(within(beta).getByRole('button', { name: 'canvas.projectArrange' }))
    expect(props.onArrange).toHaveBeenCalledWith('b')
    expect(state().camera).toEqual(initial)
  })

  it.each([
    'Agent',
    'File',
    'Browser',
    'Git'
  ])('opens %s via the portalled project menu', (kind) => {
    const { beta, props } = mount()
    const more = within(beta).getByRole('button', { name: 'canvas.projectMore' })
    fireEvent.pointerDown(more, { button: 0 })
    expect(screen.getByRole('menu')).toHaveAttribute('data-spatial-control')
    expect(beta).not.toContainElement(screen.getByRole('menu'))
    select(`canvas.project${kind}`)
    expect(props.onCreate).toHaveBeenCalledWith('b', kind.toLowerCase())
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('converts the context point from viewport pixels to world units at menu open', () => {
    const { alpha, props } = mount()
    expect(fireEvent.contextMenu(alpha, { clientX: 104, clientY: 162 })).toBe(false)
    act(() => state().setCamera({ x: 0, y: 0, zoom: 1 }))
    select('canvas.projectTerminal')
    expect(props.onCreate).toHaveBeenCalledWith('a', 'terminal', { x: 200, y: 180 })
  })

  it('opens, locates and arranges projects on empty canvas, leaving tools and cards alone', () => {
    const { root, props } = mount()
    expect(fireEvent.contextMenu(screen.getByText('editor'))).toBe(true)
    expect(fireEvent.contextMenu(screen.getByRole('toolbar'))).toBe(true)
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.contextMenu(root)
    select('canvas.openProject')
    expect(props.onOpenProject).toHaveBeenCalledOnce()
    fireEvent.contextMenu(root)
    select('Beta')
    expect(props.onFocus).toHaveBeenCalledWith('b')
    fireEvent.contextMenu(root)
    select('canvas.arrangeProjects')
    expect(props.onArrange).toHaveBeenCalledWith()
  })

  it('activates on a blank click retargeted to the viewport, but lets pans and wheel gestures pass', () => {
    const { beta, props, root } = mount()
    const start = { clientX: 40, clientY: 60 }
    fireEvent.pointerDown(beta, start)
    fireEvent.pointerUp(root, start)
    fireEvent.click(root, start)
    expect(props.onActivate).toHaveBeenCalledWith('b')
    const end = { clientX: 60, clientY: 100 }
    fireEvent.pointerDown(beta, start)
    fireEvent.pointerMove(root, end)
    fireEvent.pointerUp(root, end)
    fireEvent.click(root, end)
    const box = { ...start, shiftKey: true }
    fireEvent.pointerDown(beta, box)
    fireEvent.pointerUp(root, box)
    fireEvent.click(root, box)
    expect(props.onActivate).toHaveBeenCalledOnce()
    expect(state().camera).toEqual({ x: 0, y: 52, zoom: 0.5 })
    fireEvent.wheel(beta, { deltaY: 30 })
    tick()
    expect(beta.parentElement?.style.transform).toBe('translate(0px, 22px) scale(0.5)')
  })

  it('coalesces subpixel title movement to incremental world deltas and flushes once on release', () => {
    const { title, props, root, tree, rerender } = mount()
    fireEvent.pointerDown(title, { clientX: 12, clientY: 9, pointerId: 1 })
    fireEvent.pointerMove(root, { clientX: 14, clientY: 9, pointerId: 1 })
    tick()
    expect(props.onMove).not.toHaveBeenCalled()
    fireEvent.pointerMove(root, { clientX: 16, clientY: 10, pointerId: 1 })
    fireEvent.pointerMove(root, { clientX: 18.25, clientY: 6, pointerId: 1 })
    fireEvent.pointerMove(root, { clientX: 100, clientY: 100, pointerId: 2 })
    expect(props.onMove).not.toHaveBeenCalled()
    tick()
    expect(props.onMove.mock.calls).toEqual([['b', { x: 12.5, y: -6 }]])
    props.onMove = vi.fn()
    rerender(tree(true))
    fireEvent.pointerMove(root, { clientX: 18.75, clientY: 6.5, pointerId: 1 })
    fireEvent.pointerUp(root, { pointerId: 1 })
    tick()
    expect(props.onMove.mock.calls).toEqual([['b', { x: 1, y: 1 }]])
    expect(state().camera).toEqual(initial)
  })

  it('drops pending moves on cancel, blur and unmount, detaching camera and viewport observers', () => {
    const { title, beta, props, root, tree, rerender } = mount()
    const layer = beta.parentElement!
    function drag() {
      fireEvent.pointerDown(title, { pointerId: 1 })
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 40 })
    }
    drag()
    fireEvent.pointerCancel(window, { pointerId: 1 })
    tick()
    drag()
    fireEvent.blur(window)
    tick()
    drag()
    rerender(tree(false))
    fireEvent.pointerUp(window, { pointerId: 1 })
    act(() => state().setCamera({ x: 50, y: 60, zoom: 2 }))
    tick()
    expect(props.onMove).not.toHaveBeenCalled()
    expect(layer.style.transform).toBe('translate(-20px, 12px) scale(0.5)')
    expect(fireEvent.contextMenu(root)).toBe(true)
  })
})
