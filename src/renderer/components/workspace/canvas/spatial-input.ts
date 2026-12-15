import type { Terminal } from '@xterm/xterm'
import { logFrontendError } from '@/lib/log-api'

type Point = Pick<MouseEvent, 'clientX' | 'clientY'>

// xterm 6.1.0-beta.315: these three internal methods only read clientX/clientY.
// Keep this dependency local and remove it once xterm.js#6023 is fixed.
interface CanvasCore {
  screenElement?: HTMLElement
  _mouseCoordsService?: {
    getCoords(
      event: Point,
      element: HTMLElement,
      cols: number,
      rows: number,
      selection?: boolean
    ): [number, number] | undefined
    getMouseReportCoords(
      event: Point,
      element: HTMLElement
    ): { x: number; y: number; col: number; row: number } | undefined
  }
  _selectionService?: {
    _getMouseEventScrollAmount(event: Point): number
  }
}

const installed = new WeakMap<CanvasCore, () => void>()

/** After open/re-attachment, adapt only this terminal's internal hit tests.
 * Do not modify or replay DOM events: the browser and surrounding controls
 * must still see the real screen coordinates. Cached terminals can reattach. */
export function attachCanvasCoordinates(terminal: Terminal): () => void {
  const core = (terminal as unknown as { _core?: CanvasCore })._core
  if (core) installed.get(core)?.()
  const shell = terminal.element?.closest?.('[data-canvas-body]')?.parentElement
  if (!shell) return () => {}
  const mouse = core?._mouseCoordsService
  const selection = core?._selectionService
  const screen = core?.screenElement
  if (
    !core ||
    !screen ||
    typeof mouse?.getCoords !== 'function' ||
    typeof mouse.getMouseReportCoords !== 'function' ||
    typeof selection?._getMouseEventScrollAmount !== 'function'
  ) {
    void logFrontendError({
      level: 'warn',
      source: 'terminal-canvas',
      message: 'xterm coordinate services unavailable'
    })
    return () => {}
  }

  // The transformed rect already includes the camera's translation, the
  // title bar and any sub-row scroll. Undo scale about that origin only;
  // xterm retains its padding, half-cell, clipping and buffer semantics.
  const local = (event: Point, element: HTMLElement): Point => {
    const zoom = Number(shell.dataset.spatialZoom)
    if (!(zoom > 0) || zoom === 1 || shell.hasAttribute('data-canvas-preview')) return event
    const { left, top } = element.getBoundingClientRect()
    return {
      clientX: left + (event.clientX - left) / zoom,
      clientY: top + (event.clientY - top) / zoom
    }
  }

  const coords = mouse.getCoords
  const report = mouse.getMouseReportCoords
  const scroll = selection._getMouseEventScrollAmount
  mouse.getCoords = (event, element, ...args) =>
    coords.call(mouse, local(event, element), element, ...args)
  mouse.getMouseReportCoords = (event, element) =>
    report.call(mouse, local(event, element), element)
  // Drag autoscroll bypasses MouseCoordsService. Without this adjustment
  // the bottom part of a magnified terminal scrolls during normal selection.
  selection._getMouseEventScrollAmount = (event) => scroll.call(selection, local(event, screen))

  const detach = () => {
    if (installed.get(core) !== detach) return
    installed.delete(core)
    mouse.getCoords = coords
    mouse.getMouseReportCoords = report
    selection._getMouseEventScrollAmount = scroll
  }
  installed.set(core, detach)
  return detach
}
