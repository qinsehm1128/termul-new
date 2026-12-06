import { isMac } from '@/lib/platform'

export interface FocusableTerminalLike {
  focus: () => void
  textarea?: HTMLTextAreaElement | null
  element?: HTMLElement | null
}

export interface TerminalBufferScrollState {
  viewportY: number
  baseY: number
}

export interface OutputEpochScrollSnapshot {
  viewportY: number
  baseY: number
  atBottom: boolean
  outputEpoch: number
}

export type OutputEpochRestoreAction =
  | { action: 'none' }
  | { action: 'scrollToBottom' }
  | { action: 'scrollToLine'; line: number }

export interface OutputEpochScrollMemory {
  /** Increment epoch whenever new PTY output arrives. */
  markOutput: () => number
  /** Snapshot current scroll position and user scroll intent before hiding. */
  capture: (buffer: TerminalBufferScrollState) => OutputEpochScrollSnapshot
  /** Compute how to restore scroll position after becoming visible again. */
  computeRestoreAction: (currentBuffer: TerminalBufferScrollState) => OutputEpochRestoreAction
  /** Read current snapshot (useful for diagnostics/tests). */
  getSnapshot: () => OutputEpochScrollSnapshot | null
  /** Read current output epoch counter. */
  getOutputEpoch: () => number
  /** Clear captured snapshot after restoration. */
  clearSnapshot: () => void
}

const INTERACTIVE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'])
const OVERLAY_SELECTORS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-radix-popper-content-wrapper]',
  '[data-link-action-popover="true"]',
  '[data-inline-rename="true"]'
].join(', ')

function isXtermHelperTextarea(el: Element | null, terminalEl?: HTMLElement | null): boolean {
  if (!el) return false
  if (el.classList?.contains('xterm-helper-textarea')) {
    if (!terminalEl) return true
    return terminalEl.contains(el)
  }
  return false
}

/**
 * True when `el` is an interactive form control, inline rename input, contentEditable
 * region, or sits inside an open dialog/menu/popover overlay that must not lose focus
 * to a background terminal visibility restore.
 */
export function isInteractiveOverlayOrInput(
  el: Element | null,
  terminalEl?: HTMLElement | null
): boolean {
  if (!el) return false
  if (el === el.ownerDocument?.body || el === el.ownerDocument?.documentElement) {
    return false
  }
  if (isXtermHelperTextarea(el, terminalEl)) {
    return false
  }
  if (INTERACTIVE_TAGS.has(el.tagName)) {
    return true
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    return true
  }
  if (typeof el.closest === 'function' && el.closest(OVERLAY_SELECTORS)) {
    return true
  }
  return false
}

/**
 * Returns `true` when any modal dialog, context menu, or link-action popover is
 * currently mounted and visible in the document.
 */
export function hasActiveBlockingOverlay(doc: Document = document): boolean {
  const overlays = doc.querySelectorAll(
    '[role="dialog"], [role="alertdialog"], [role="menu"], [data-link-action-popover="true"], [data-inline-rename="true"]'
  )
  for (const node of overlays) {
    if (!(node instanceof HTMLElement)) return true
    if (node.dataset.state === 'closed') continue
    if (node.hidden) continue
    return true
  }
  return false
}

/**
 * Guard deciding whether a terminal may safely claim keyboard focus without
 * stealing focus from inline rename inputs, dialogs, popovers, or other controls.
 */
export function shouldStealFocusForTerminal(
  terminalEl: HTMLElement | null | undefined,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined
): boolean {
  if (!doc) return true
  if (hasActiveBlockingOverlay(doc)) return false
  return !isInteractiveOverlayOrInput(doc.activeElement, terminalEl ?? null)
}

/**
 * Refresh the browser/WebKit IME input context after a terminal transitions from
 * hidden (`visibility: hidden`) back to visible.
 *
 * On macOS WKWebView / Chromium, hiding a terminal while a CJK IME is active can
 * leave `NSTextInputContext` wedged so subsequent CJK composition events stop
 * arriving. Briefly cycling blur → focus on xterm's helper textarea rebinds the
 * native input context without clearing terminal state or disturbing an active
 * composition.
 */
export function refreshTerminalImeInputContext(
  terminal: FocusableTerminalLike | null | undefined,
  options?: { force?: boolean; isComposing?: boolean }
): boolean {
  if (!terminal) return false
  if (options?.isComposing) return false
  if (!options?.force && !isMac) return false

  const textarea = terminal.textarea
  if (!textarea?.isConnected) return false
  // Never disturb an in-flight IME composition string.
  if (textarea.value.length > 0) return false

  try {
    textarea.blur()
    textarea.focus({ preventScroll: true })
    return true
  } catch {
    try {
      terminal.focus()
      return true
    } catch {
      return false
    }
  }
}

export interface DoubleRafFocusOptions {
  terminal: FocusableTerminalLike
  isStillVisible: () => boolean
  wasHidden?: boolean
  onBeforeFocus?: () => void
  onAfterFocus?: (focused: boolean) => void
  doc?: Document
  raf?: (cb: FrameRequestCallback) => number
  cancelRaf?: (id: number) => void
  forceImeRefresh?: boolean
}

/**
 * Orca-style double-rAF focus guard for hidden → visible terminal transitions.
 *
 * Waits two animation frames so pane layout and visibility settle, checks that
 * the terminal is still visible and that no inline rename input / modal / menu
 * holds focus, focuses the terminal, and refreshes the macOS IME input context
 * after a hidden → visible restore.
 *
 * Returns a cancel function to abort pending frames on hide or unmount.
 */
export function scheduleDoubleRafTerminalFocus(options: DoubleRafFocusOptions): () => void {
  const rafFn = options.raf ?? ((cb: FrameRequestCallback) => requestAnimationFrame(cb))
  const cancelRafFn = options.cancelRaf ?? ((id: number) => cancelAnimationFrame(id))
  let cancelled = false
  let frame1: number | null = null
  let frame2: number | null = null

  frame1 = rafFn(() => {
    frame1 = null
    if (cancelled || !options.isStillVisible()) return
    frame2 = rafFn(() => {
      frame2 = null
      if (cancelled || !options.isStillVisible()) return

      options.onBeforeFocus?.()

      let focused = false
      if (shouldStealFocusForTerminal(options.terminal.element, options.doc)) {
        options.terminal.focus()
        focused = true
        if (options.wasHidden) {
          refreshTerminalImeInputContext(options.terminal, {
            force: options.forceImeRefresh
          })
        }
      }

      options.onAfterFocus?.(focused)
    })
  })

  return () => {
    cancelled = true
    if (frame1 !== null) {
      cancelRafFn(frame1)
      frame1 = null
    }
    if (frame2 !== null) {
      cancelRafFn(frame2)
      frame2 = null
    }
  }
}

/**
 * Create an `outputEpoch`-tracked scroll visibility memory for a single terminal.
 *
 * Switching away while pinned at bottom (`viewportY >= baseY`) restores to bottom
 * even when new output arrived while hidden (`outputEpoch` increased). Switching
 * away while scrolled up into history preserves the exact line the reader was on.
 */
export function createOutputEpochScrollMemory(): OutputEpochScrollMemory {
  let outputEpoch = 0
  let snapshot: OutputEpochScrollSnapshot | null = null

  return {
    markOutput() {
      outputEpoch += 1
      return outputEpoch
    },
    capture(buffer) {
      const baseY =
        typeof buffer.baseY === 'number' && Number.isFinite(buffer.baseY) ? buffer.baseY : 0
      const viewportY =
        typeof buffer.viewportY === 'number' && Number.isFinite(buffer.viewportY)
          ? buffer.viewportY
          : baseY
      snapshot = {
        viewportY,
        baseY,
        atBottom: viewportY >= baseY,
        outputEpoch
      }
      return { ...snapshot }
    },
    computeRestoreAction(currentBuffer) {
      if (!snapshot) return { action: 'none' }
      const captured = snapshot
      snapshot = null

      if (captured.atBottom) {
        return { action: 'scrollToBottom' }
      }

      const maxBaseY =
        typeof currentBuffer.baseY === 'number' && Number.isFinite(currentBuffer.baseY)
          ? Math.max(0, currentBuffer.baseY)
          : captured.viewportY
      return {
        action: 'scrollToLine',
        line: Math.max(0, Math.min(captured.viewportY, maxBaseY))
      }
    },
    getSnapshot() {
      return snapshot ? { ...snapshot } : null
    },
    getOutputEpoch() {
      return outputEpoch
    },
    clearSnapshot() {
      snapshot = null
    }
  }
}
