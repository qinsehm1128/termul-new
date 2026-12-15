import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { CanvasViewport } from './CanvasViewport'
import { attachCanvasCoordinates } from './spatial-input'
import { TerminalCanvasCard } from './TerminalCanvasCard'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('./TerminalCanvas', () => ({
  useCanvasEnabled: () => true,
  activateCanvasTerminal: vi.fn()
}))

const state = useTerminalCanvasStore.getState
const camera = { x: -80, y: 100, zoom: 0.25 }
const frame = { x: 500, y: 20, width: 800, height: 400, z: 1 }
const terminal = { id: 'a', name: 'Shell', projectId: 'p', ptyId: 'pty-a', shell: 'bash' }

function mount(active: boolean, spatial = true) {
  const activate = vi.fn()
  const input = vi.fn()
  const body = vi.fn((live: boolean, preview: boolean) => (
    <textarea aria-label="terminal" data-live={live} data-preview={preview} onKeyDown={input} />
  ))
  const tree = (enabled: boolean) => (
    <CanvasViewport
      enabled
      spatial={spatial}
      activeId={enabled ? 'a' : null}
      onActivate={activate}
      onAdd={vi.fn()}
    >
      <div data-spatial-control="">project</div>
      <TerminalCanvasCard
        terminal={terminal}
        visible
        active={enabled}
        spatial={spatial}
        closing={false}
        onClose={vi.fn()}
      >
        {body}
      </TerminalCanvasCard>
    </CanvasViewport>
  )
  const view = render(tree(active))
  const root = view.container.firstElementChild as HTMLElement
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 556))
  const editor = screen.getByLabelText('terminal')
  const card = root.querySelector<HTMLElement>('[data-canvas-id]')!
  return { ...view, root, activate, input, body, editor, card, tree }
}

describe('project canvas interaction', () => {
  beforeEach(() => {
    useTerminalCanvasStore.setState({
      scope: 'test',
      mode: 'canvas',
      frames: { a: frame },
      selected: [],
      camera
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps real previews inert, activates in place and preserves the focused input across zoom and pan', () => {
    const { card, editor, activate, body, input, rerender, tree } = mount(false)
    const content = card.querySelector<HTMLElement>('[data-canvas-body]')!
    expect(editor).toBeVisible()
    expect(content.inert).toBe(true)
    expect(body).toHaveBeenCalledWith(false, true)
    const overlay = card.querySelector('button[data-canvas-focus]')!
    fireEvent.pointerDown(overlay)
    fireEvent.pointerUp(overlay)
    expect(activate).toHaveBeenCalledExactlyOnceWith('a')
    expect(state().camera).toBe(camera)
    rerender(tree(true))
    expect(content.inert).toBe(false)
    expect(card.querySelector('[data-canvas-focus]')).toBeNull()
    expect(body).toHaveBeenLastCalledWith(true, false)
    const count = body.mock.calls.length
    editor.focus()
    for (const zoom of [0.1, 0.45, 1, 2, 2]) {
      act(() => state().setCamera({ ...camera, x: state().camera.x + 10, zoom }))
      expect(card.dataset.spatialZoom).toBe(String(zoom))
      expect(card.style.transform).toContain(`scale(${zoom})`)
      expect(screen.getByLabelText('terminal')).toBe(editor)
      expect(editor).toBeVisible()
      expect(editor).toHaveFocus()
      fireEvent.keyDown(editor, { key: 'a' })
    }
    expect(input).toHaveBeenCalledTimes(5)
    expect(body).toHaveBeenCalledTimes(count)
    rerender(tree(false))
    expect(content.inert).toBe(true)
    expect(editor).not.toHaveFocus()
  })

  it('keeps the old overview focus semantics but does not replace the terminal with a summary', () => {
    const { editor, card } = mount(true, false)
    expect(editor).toBeVisible()
    expect(editor.dataset.preview).toBe('true')
    fireEvent.click(card.querySelector('[data-canvas-focus]')!)
    expect(state().camera.zoom).toBe(1)
    expect(editor.dataset.live).toBe('true')
  })

  it('ignores project controls, pans on empty space and moves only by title in world units', () => {
    const { root, editor, activate } = mount(true)
    const project = screen.getByText('project')
    expect(fireEvent.pointerDown(project)).toBe(true)
    expect(fireEvent.wheel(project, { deltaY: 30 })).toBe(true)
    fireEvent.pointerMove(project, { clientX: 30 })
    fireEvent.pointerUp(project)
    expect(activate).not.toHaveBeenCalled()
    expect(state().camera).toBe(camera)
    fireEvent.pointerDown(root)
    fireEvent.pointerMove(root, { clientX: 10 })
    fireEvent.pointerUp(root)
    expect(state().camera.x).toBe(-70)
    const panned = state().camera
    const title = screen.getByText('Shell')
    fireEvent.pointerDown(title)
    fireEvent.pointerMove(root, { clientX: 10, clientY: -5 })
    fireEvent.pointerUp(root)
    expect(state().frames.a).toMatchObject({ x: 540, y: 0 })
    fireEvent.doubleClick(editor)
    expect(state().camera).toBe(panned)
    fireEvent.doubleClick(title)
    expect(state().camera.zoom).toBe(1)
    fireEvent.click(screen.getByLabelText('canvas.back'))
    expect(state().camera).toEqual(panned)
  })

  it('fits and maps empty projects and delegates arrangement', () => {
    useTerminalCanvasStore.setState({ frames: {} })
    const arrange = vi.fn()
    const { container } = render(
      <CanvasViewport
        enabled
        spatial
        onArrange={arrange}
        activeId={null}
        onActivate={vi.fn()}
        onAdd={vi.fn()}
        projectBounds={{ empty: { x: -2000, y: 100, width: 1536, height: 600 } }}
      >
        <div />
      </CanvasViewport>
    )
    vi.spyOn(container.firstElementChild!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 800, 556)
    )
    fireEvent.click(screen.getByLabelText('canvas.arrange'))
    expect(arrange).toHaveBeenCalledExactlyOnceWith()
    fireEvent.click(screen.getByLabelText('canvas.fit'))
    expect(state().camera).toEqual({ x: 1016, y: 50, zoom: 0.5 })
    fireEvent.click(screen.getByLabelText('canvas.toggleMinimap'))
    expect(screen.getByLabelText('canvas.minimap').querySelector('rect[x="-2000"]')).not.toBeNull()
  })

  it('selects the same cells in real xterm at every scale without replaying events or resizing', async () => {
    // jsdom has no font metrics or canvas; supply 10x20 cells, not a mock mouse service.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return {
            measureText: () => ({ width: 10, fontBoundingBoxAscent: 15, fontBoundingBoxDescent: 5 })
          }
        }
      }
    )
    const { Terminal } = await import('@xterm/xterm')
    const { card } = mount(true)
    const xterm = new Terminal({ rows: 4, cols: 20 })
    const host = card.querySelector<HTMLElement>('[data-canvas-body]')!
    xterm.open(host)
    const surface = host.querySelector<HTMLElement>('.xterm-screen')!
    surface.style.padding = '0px'
    vi.spyOn(surface, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(100, 30, 200 * state().camera.zoom, 80 * state().camera.zoom)
    )
    const data = vi.fn()
    xterm.onData(data)
    const resized = vi.fn()
    xterm.onResize(resized)
    const down = vi.fn()
    host.addEventListener('mousedown', down, true)
    const first = attachCanvasCoordinates(xterm)
    const detach = attachCanvasCoordinates(xterm)
    first()
    try {
      await new Promise<void>((done) => xterm.write('first\r\nsecond\r\n0123456789', done))
      function drag(zoom: number) {
        act(() => state().setCamera({ ...camera, zoom }))
        const point = (x: number) => ({
          clientX: 100 + x * zoom,
          clientY: 30 + 50 * zoom,
          detail: 1
        })
        fireEvent.mouseDown(surface, point(20))
        fireEvent.mouseMove(document, point(80))
        fireEvent.mouseUp(document, point(80))
      }
      for (const zoom of [0.1, 0.5, 1, 2]) {
        drag(zoom)
        expect(xterm.getSelection()).toBe('234567')
        fireEvent.input(xterm.textarea!, { inputType: 'insertText', data: 'a' })
      }
      expect(data.mock.calls).toEqual([['a'], ['a'], ['a'], ['a']])
      expect(down).toHaveBeenCalledTimes(4)
      await new Promise<void>((done) => xterm.write('\x1b[?1000h\x1b[?1006h', done))
      data.mockClear()
      drag(0.5)
      expect(data.mock.calls).toEqual([['\x1b[<0;3;3M'], ['\x1b[<0;9;3m']])
      await new Promise<void>((done) => xterm.write('\x1b[?1000l\x1b[?1006l', done))
      expect(resized).not.toHaveBeenCalled()
      detach()
      drag(0.5)
      expect(xterm.getSelection()).not.toBe('234567')
    } finally {
      detach()
      xterm.dispose()
    }
  })
})
