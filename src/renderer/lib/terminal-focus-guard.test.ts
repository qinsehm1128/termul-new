import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createOutputEpochScrollMemory,
  hasActiveBlockingOverlay,
  isInteractiveOverlayOrInput,
  refreshTerminalImeInputContext,
  scheduleDoubleRafTerminalFocus,
  shouldStealFocusForTerminal
} from './terminal-focus-guard'

describe('terminal-focus-guard', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('refuses to steal focus from inputs, inline rename fields, and open dialogs', () => {
    const termRoot = document.createElement('div')
    const helper = document.createElement('textarea')
    helper.className = 'xterm-helper-textarea'
    termRoot.appendChild(helper)
    document.body.appendChild(termRoot)

    // Own helper textarea is allowed
    helper.focus()
    expect(isInteractiveOverlayOrInput(helper, termRoot)).toBe(false)
    expect(shouldStealFocusForTerminal(termRoot, document)).toBe(true)

    // External input must NOT have focus stolen
    const renameInput = document.createElement('input')
    renameInput.dataset.inlineRename = 'true'
    document.body.appendChild(renameInput)
    renameInput.focus()
    expect(isInteractiveOverlayOrInput(renameInput, termRoot)).toBe(true)
    expect(shouldStealFocusForTerminal(termRoot, document)).toBe(false)

    renameInput.remove()

    // Open dialog blocks focus steal even if body is activeElement
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    expect(hasActiveBlockingOverlay(document)).toBe(true)
    expect(shouldStealFocusForTerminal(termRoot, document)).toBe(false)
  })

  it('cycles helper textarea blur/focus on refreshTerminalImeInputContext when safe', () => {
    const textarea = document.createElement('textarea')
    textarea.className = 'xterm-helper-textarea'
    document.body.appendChild(textarea)

    const blurSpy = vi.spyOn(textarea, 'blur')
    const focusSpy = vi.spyOn(textarea, 'focus')
    const terminal = { focus: vi.fn(), textarea }

    expect(refreshTerminalImeInputContext(terminal, { force: true })).toBe(true)
    expect(blurSpy).toHaveBeenCalledTimes(1)
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })

    // Never disrupts an active composition string
    textarea.value = 'zhong'
    expect(refreshTerminalImeInputContext(terminal, { force: true })).toBe(false)
    expect(blurSpy).toHaveBeenCalledTimes(1)
  })

  it('waits two animation frames, refreshes IME after hidden restore, and honors cancellation', () => {
    const queue: FrameRequestCallback[] = []
    let nextId = 1
    const raf = (cb: FrameRequestCallback) => {
      queue.push(cb)
      return nextId++
    }
    const cancelRaf = vi.fn()

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    const blurSpy = vi.spyOn(textarea, 'blur')
    const focusSpy = vi.spyOn(textarea, 'focus')
    const termFocus = vi.fn()
    const onBeforeFocus = vi.fn()
    const onAfterFocus = vi.fn()

    scheduleDoubleRafTerminalFocus({
      terminal: { focus: termFocus, textarea, element: document.createElement('div') },
      isStillVisible: () => true,
      wasHidden: true,
      onBeforeFocus,
      onAfterFocus,
      raf,
      cancelRaf,
      forceImeRefresh: true
    })

    expect(termFocus).not.toHaveBeenCalled()
    queue.shift()?.(16)
    expect(termFocus).not.toHaveBeenCalled()
    queue.shift()?.(32)

    expect(onBeforeFocus).toHaveBeenCalledTimes(1)
    expect(termFocus).toHaveBeenCalledTimes(1)
    expect(blurSpy).toHaveBeenCalledTimes(1)
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(onAfterFocus).toHaveBeenCalledWith(true)

    // Cancellation stops pending frame from focusing
    const termFocus2 = vi.fn()
    const cancel = scheduleDoubleRafTerminalFocus({
      terminal: { focus: termFocus2 },
      isStillVisible: () => true,
      raf,
      cancelRaf
    })
    cancel()
    expect(cancelRaf).toHaveBeenCalled()
    queue.shift()?.(48)
    expect(termFocus2).not.toHaveBeenCalled()
  })

  it('preserves scroll-to-bottom vs scrolled-up reading intent across output epochs', () => {
    const memory = createOutputEpochScrollMemory()

    // Case 1: At bottom when hidden, output arrives while hidden → scrollToBottom
    memory.capture({ viewportY: 100, baseY: 100 })
    expect(memory.getSnapshot()?.atBottom).toBe(true)
    memory.markOutput()
    memory.markOutput()
    expect(memory.getOutputEpoch()).toBe(2)
    expect(memory.computeRestoreAction({ viewportY: 0, baseY: 140 })).toEqual({
      action: 'scrollToBottom'
    })
    expect(memory.computeRestoreAction({ viewportY: 140, baseY: 140 })).toEqual({
      action: 'none'
    })

    // Case 2: Scrolled up when hidden, output arrives while hidden → preserve exact reading line
    memory.capture({ viewportY: 35, baseY: 140 })
    memory.markOutput()
    expect(memory.computeRestoreAction({ viewportY: 0, baseY: 180 })).toEqual({
      action: 'scrollToLine',
      line: 35
    })
  })
})
