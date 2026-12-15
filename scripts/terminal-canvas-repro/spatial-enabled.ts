// No workspace host: the test mounts CanvasViewport directly. A legacy split
// activation would navigate away from the canvas and must fail, not be ignored.
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'

export function useCanvasEnabled() {
  return useTerminalCanvasStore((s) => s.mode === 'canvas')
}

export function activateCanvasTerminal() {
  throw new Error('unexpected split activation')
}
