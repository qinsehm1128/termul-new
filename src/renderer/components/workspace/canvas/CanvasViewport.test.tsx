import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { CanvasViewport } from './CanvasViewport'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const state = useTerminalCanvasStore.getState
const initial = { x: 0, y: 0, zoom: 0.5 }
const frames = {
  a: { x: 100, y: 100, width: 400, height: 300, z: 1 },
  b: { x: 600, y: 100, width: 400, height: 300, z: 2 },
  c: { x: 1600, y: 100, width: 400, height: 300, z: 3 }
}

function tool(name: string) {
  return screen.getByRole('button', { name: `canvas.${name}` })
}

function mount() {
  const onActivate = vi.fn()
  const onAdd = vi.fn()
  const onInput = vi.fn()
  const panes = (
    <div data-canvas-id="a">
      <div data-canvas-drag="">
        <span>A</span>
        <button type="button" onClick={onInput}>
          control
        </button>
      </div>
      <div data-canvas-resize="">resize</div>
      <button type="button" data-canvas-focus="" onClick={onInput}>
        preview
      </button>
      <div onWheel={onInput} onPointerDown={onInput} onPointerMove={onInput}>
        body
      </div>
      <textarea aria-label="editor" onKeyDown={onInput} />
    </div>
  )
  const tree = (enabled: boolean) => (
    <CanvasViewport enabled={enabled} activeId="b" onActivate={onActivate} onAdd={onAdd}>
      {panes}
    </CanvasViewport>
  )
  const view = render(tree(true))
  const root = view.container.firstElementChild as HTMLElement
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 800, 556))
  return { ...view, root, tree, onActivate, onAdd, onInput }
}

function tick() {
  act(() => {
    vi.advanceTimersToNextFrame()
  })
}

describe('CanvasViewport', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    useTerminalCanvasStore.setState({
      scope: 'test',
      mode: 'canvas',
      camera: initial,
      frames,
      selected: []
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('keeps the same editor and never consumes keys, editable wheel, text drags or controls', () => {
    const { root, tree, rerender, onActivate, onInput } = mount()
    const editor = screen.getByRole('textbox')
    editor.focus()
    fireEvent.keyDown(editor, { key: 'Escape' })
    const body = screen.getByText('body')
    expect(fireEvent.wheel(body, { deltaY: 20 })).toBe(true)
    expect(fireEvent.pointerDown(body)).toBe(true)
    fireEvent.pointerMove(body)
    const button = screen.getByText('control')
    expect(fireEvent.pointerDown(button)).toBe(true)
    fireEvent.click(button)
    fireEvent.doubleClick(button)
    expect(onInput).toHaveBeenCalledTimes(5)
    expect(onActivate).not.toHaveBeenCalled()
    rerender(tree(false))
    expect(fireEvent.wheel(root, { deltaY: 60 })).toBe(true)
    tick()
    expect(state().camera).toEqual(initial)
    rerender(tree(true))
    expect(screen.getByRole('textbox')).toBe(editor)
    expect(editor).toHaveFocus()
  })

  it('batches wheel deltas and anchors zoom to the cursor relative to the viewport', () => {
    const { root } = mount()
    expect(fireEvent.wheel(root, { deltaX: -10, deltaY: 5 })).toBe(false)
    fireEvent.wheel(root, { deltaX: -10, deltaY: 10 })
    expect(state().camera).toEqual(initial)
    tick()
    expect(state().camera).toEqual({ x: 20, y: -15, zoom: 0.5 })
    fireEvent.wheel(root, { ctrlKey: true, clientX: 220, clientY: 130, deltaY: -3000 })
    tick()
    expect(state().camera).toEqual({ x: -520, y: -360, zoom: 2 })
  })

  it('consumes a pan across terminal contents and commits the final frame on release', () => {
    const { root, onInput } = mount()
    fireEvent.pointerDown(root, { clientX: 30, clientY: 50 })
    fireEvent.pointerMove(screen.getByText('body'), { clientX: 130, clientY: 80 })
    fireEvent.wheel(screen.getByText('body'), { deltaY: 50 })
    fireEvent.click(screen.getByText('control'))
    expect(state().camera).toEqual(initial)
    fireEvent.pointerUp(root)
    expect(state().camera).toEqual({ ...initial, x: 100, y: 30 })
    expect(onInput).not.toHaveBeenCalled()
  })

  it('pinches around the moving midpoint without focusing the tapped preview', () => {
    const { root, onActivate } = mount()
    const touch = { pointerType: 'touch', clientY: 130 }
    fireEvent.pointerDown(screen.getByText('preview'), { ...touch, pointerId: 1, clientX: 120 })
    fireEvent.pointerDown(root, { ...touch, pointerId: 2, clientX: 220 })
    fireEvent.pointerMove(root, { ...touch, pointerId: 2, clientX: 320 })
    fireEvent.pointerUp(root, { pointerId: 2 })
    expect(state().camera).toEqual({ x: -100, y: -100, zoom: 1 })
    fireEvent.pointerMove(root, { ...touch, pointerId: 1, clientX: 130 })
    fireEvent.pointerUp(root, { pointerId: 1 })
    expect(state().camera.x).toBe(-90)
    expect(onActivate).not.toHaveBeenCalled()
  })

  it('selects intersecting cards, groups, drags at world scale, and ungroups', () => {
    const { root } = mount()
    fireEvent.pointerDown(root, { clientX: 30, clientY: 40, shiftKey: true })
    fireEvent.pointerMove(root, { clientX: 520, clientY: 200 })
    fireEvent.pointerUp(root)
    expect(state().selected).toEqual(['a', 'b'])
    expect(state().frames.a.z).toBeGreaterThan(state().frames.c.z)
    fireEvent.click(tool('group'))
    expect(state().frames.a.groupId).toBeTruthy()
    expect(state().frames.b.groupId).toEqual(state().frames.a.groupId)
    fireEvent.pointerDown(root)
    fireEvent.pointerUp(root)
    fireEvent.pointerDown(screen.getByText('A'), { clientX: 50, clientY: 90 })
    fireEvent.pointerMove(root, { clientX: 80, clientY: 80 })
    fireEvent.pointerUp(root)
    expect(state().frames.a).toMatchObject({ x: 160, y: 80 })
    expect(state().frames.b).toMatchObject({ x: 660, y: 80 })
    expect(state().frames.c.x).toBe(1600)
    fireEvent.click(tool('ungroup'))
    expect(state().frames.a.groupId).toBeUndefined()
    expect(state().frames.b.groupId).toBeUndefined()
  })

  it('resizes only the touched frame, clamps minimum dimensions and supports touch selection', () => {
    const { root } = mount()
    fireEvent.pointerDown(screen.getByText('resize'), { clientX: 250, clientY: 200 })
    fireEvent.pointerMove(root, { clientX: 100, clientY: 250 })
    fireEvent.pointerUp(root)
    expect(state().frames.a).toMatchObject({ width: 320, height: 400 })
    expect(state().frames.b).toEqual(frames.b)
    fireEvent.click(tool('select'))
    fireEvent.pointerDown(screen.getByText('A'), { pointerType: 'touch' })
    fireEvent.pointerUp(root)
    expect(state().selected).toEqual([])
  })

  it('focuses at 1:1 from the preview, title or active tool and returns to the saved view', () => {
    const { onActivate, onInput, root } = mount()
    fireEvent.click(screen.getByText('preview'))
    expect(onActivate).toHaveBeenCalledWith('a')
    expect(onInput).not.toHaveBeenCalled()
    expect(state().camera).toEqual({ x: 100, y: 0, zoom: 1 })
    fireEvent.click(tool('focusActive'))
    expect(onActivate).toHaveBeenLastCalledWith('b')
    expect(state().camera).toEqual({ x: -400, y: 0, zoom: 1 })
    fireEvent.click(tool('back'))
    expect(state().camera).toEqual(initial)
    vi.mocked(root.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 350, 340))
    fireEvent.doubleClick(screen.getByText('A'))
    expect(state().camera).toEqual({ x: -100, y: -100, zoom: 1 })
  })

  it('fits and arranges all cards, navigates the minimap, resets zoom and adds a terminal', () => {
    const { onAdd } = mount()
    fireEvent.click(tool('fit'))
    expect(state().camera.zoom).toBeCloseTo(768 / 1900, 2)
    fireEvent.click(tool('arrange'))
    expect(state().frames.a).toMatchObject({ x: 0, y: 0 })
    expect(state().frames.b.x).toBeGreaterThanOrEqual(400)
    fireEvent.click(tool('resetZoom'))
    expect(state().camera.zoom).toBe(1)
    fireEvent.click(tool('toggleMinimap'))
    const map = tool('minimap')
    vi.spyOn(map, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 160, 96))
    const before = state().camera.x
    fireEvent.click(map, { clientX: 140, clientY: 60, detail: 1 })
    expect(state().camera.x).toBeLessThan(before)
    fireEvent.click(tool('add'))
    expect(onAdd).toHaveBeenCalledOnce()
  })

  it('drops pending writes and releases observers on cancellation, disable and unmount', () => {
    const disconnect = vi.spyOn(ResizeObserver.prototype, 'disconnect')
    const { root, rerender, tree, unmount } = mount()
    fireEvent.pointerDown(root)
    fireEvent.pointerMove(root, { clientX: 100 })
    fireEvent.pointerCancel(root)
    fireEvent.pointerDown(root)
    fireEvent.pointerMove(root, { clientX: 100 })
    fireEvent.blur(window)
    tick()
    expect(state().camera).toEqual(initial)
    fireEvent.click(tool('toggleMinimap'))
    fireEvent.wheel(root, { deltaY: 40 })
    rerender(tree(false))
    expect(disconnect).toHaveBeenCalledOnce()
    tick()
    expect(state().camera).toEqual(initial)
    rerender(tree(true))
    fireEvent.pointerDown(screen.getByText('A'))
    fireEvent.pointerMove(root, { clientX: 60 })
    unmount()
    tick()
    expect(state().frames.a.x).toBe(100)
    expect(fireEvent.wheel(root, { deltaY: 40 })).toBe(true)
  })
})
