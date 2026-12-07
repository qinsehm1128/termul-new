// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommanderPetWidget } from '../../components/CommanderPetWidget'
import {
  PET_FLOATING_BUBBLE_BOUNDS,
  PET_FLOATING_COMPACT_BOUNDS,
  PET_FLOATING_MENU_FALLBACK_BOUNDS,
  PET_STYLES
} from '../pet'
import type { FloatingHitRect, FloatingPopupMenuItem, SeHostWindowBridge } from '../types'

class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  observed = new Set<Element>()
  constructor(private readonly cb: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this)
  }
  observe(target: Element) {
    this.observed.add(target)
  }
  unobserve(target: Element) {
    this.observed.delete(target)
  }
  disconnect() {
    this.observed.clear()
  }
  trigger() {
    this.cb([], this as unknown as ResizeObserver)
  }
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({ left, top, width, height })
  } as DOMRect
}

describe('CommanderPetWidget floating primitives (setBounds, popupMenu, setHitRects)', () => {
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
  let nextRafId = 1
  let origRaf: typeof window.requestAnimationFrame
  let origCancelRaf: typeof window.cancelAnimationFrame
  let origRO: typeof globalThis.ResizeObserver | undefined
  let origGetBCR: typeof Element.prototype.getBoundingClientRect
  let rectMap: Map<string, DOMRect>

  function setViewport(width: number, height: number) {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: height, configurable: true })
  }

  function flushRaf() {
    const batch = rafQueue.slice()
    rafQueue = []
    for (const item of batch) {
      item.cb(Date.now())
    }
  }

  function installWindowBridge(bridge: SeHostWindowBridge | undefined) {
    ;(window as any).se = bridge ? { window: bridge } : undefined
  }

  beforeEach(() => {
    rafQueue = []
    nextRafId = 1
    MockResizeObserver.instances = []
    rectMap = new Map()

    origRaf = window.requestAnimationFrame
    origCancelRaf = window.cancelAnimationFrame
    origRO = globalThis.ResizeObserver
    origGetBCR = Element.prototype.getBoundingClientRect

    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    }) as typeof window.requestAnimationFrame
    window.cancelAnimationFrame = ((id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id)
    }) as typeof window.cancelAnimationFrame
    ;(globalThis as any).ResizeObserver = MockResizeObserver

    Element.prototype.getBoundingClientRect = function mockGetBCR() {
      if (this.getAttribute('data-pet-sprite') === 'true') {
        return rectMap.get('sprite') ?? makeRect(4, 4, 88, 88)
      }
      if (this.getAttribute('data-pet-bubble') === 'true') {
        return rectMap.get('bubble') ?? makeRect(18, 22, 200, 48)
      }
      if (this.getAttribute('role') === 'menu') {
        return rectMap.get('menu') ?? makeRect(12, 12, 152, 128)
      }
      return makeRect(0, 0, window.innerWidth, window.innerHeight)
    }

    setViewport(96, 96)
  })

  afterEach(() => {
    cleanup()
    window.requestAnimationFrame = origRaf
    window.cancelAnimationFrame = origCancelRaf
    if (origRO === undefined) delete (globalThis as any).ResizeObserver
    else (globalThis as any).ResizeObserver = origRO
    Element.prototype.getBoundingClientRect = origGetBCR
    delete (window as any).se
  })

  it('starts at tight 96x96 bounds, expands upward via anchor bottom-center for bubbles, and shrinks back immediately on hide', async () => {
    const setBounds = vi.fn(async (params: { width: number; height: number; anchor?: string }) => {
      setViewport(params.width, params.height)
      return { x: 100, y: 100, width: params.width, height: params.height }
    })
    const setHitRects = vi.fn(async (rects: FloatingHitRect[]) => ({ count: rects.length }))
    installWindowBridge({ setBounds, setHitRects })

    const { rerender } = render(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        bubble: null,
        showBubble: true
      })
    )

    expect(setBounds).toHaveBeenCalledTimes(1)
    expect(setBounds).toHaveBeenLastCalledWith({
      width: PET_FLOATING_COMPACT_BOUNDS.width,
      height: PET_FLOATING_COMPACT_BOUNDS.height,
      anchor: 'bottom-center'
    })

    // Urgent alert bubble appears -> expand upward anchored at bottom-center
    rectMap.set('sprite', makeRect(74, 92, 88, 88))
    rectMap.set('bubble', makeRect(20, 34, 196, 48))
    rerender(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'alert',
        bubble: '请求授权：bash',
        urgent: true,
        showBubble: true
      })
    )

    expect(setBounds).toHaveBeenCalledTimes(2)
    expect(setBounds).toHaveBeenLastCalledWith({
      width: PET_FLOATING_BUBBLE_BOUNDS.width,
      height: PET_FLOATING_BUBBLE_BOUNDS.height,
      anchor: 'bottom-center'
    })

    // Bubble dismisses -> shrink immediately back to 96x96 anchored at bottom-center
    rectMap.set('sprite', makeRect(4, 4, 88, 88))
    rerender(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        bubble: null,
        urgent: false,
        showBubble: true
      })
    )

    expect(setBounds).toHaveBeenCalledTimes(3)
    expect(setBounds).toHaveBeenLastCalledWith({
      width: 96,
      height: 96,
      anchor: 'bottom-center'
    })
  })

  it('invokes native popupMenu in floating mode and dispatches open-board, toggle-bubble, style:*, and close-pet', async () => {
    const actionsToReturn = ['open-board', 'toggle-bubble', 'style:cyber-fox', 'close-pet']
    const popupMenu = vi.fn(
      async (_items: FloatingPopupMenuItem[], _options?: { x?: number; y?: number; id?: string }) => ({
        selected: true,
        actionId: actionsToReturn.shift() ?? null
      })
    )
    installWindowBridge({ popupMenu })

    const onActivate = vi.fn()
    const onToggleBubble = vi.fn()
    const onChangeStyle = vi.fn()
    const onClose = vi.fn()

    const { container } = render(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        showBubble: true,
        onActivate,
        onToggleBubble,
        onChangeStyle,
        onClose
      })
    )

    const sprite = container.querySelector('[data-pet-sprite="true"]')!

    // 1. open-board
    fireEvent.contextMenu(sprite, { clientX: 40, clientY: 50 })
    await act(async () => {
      await Promise.resolve()
    })

    expect(popupMenu).toHaveBeenCalledTimes(1)
    const [menuItems, menuOpts] = popupMenu.mock.calls[0]
    expect(menuOpts).toEqual({ x: 40, y: 50 })
    expect(menuItems.map((i) => i.id || i.kind)).toEqual([
      'open-board',
      'toggle-bubble',
      'separator',
      'pet-style',
      'separator',
      'close-pet'
    ])
    expect(menuItems[0]).toMatchObject({ kind: 'item', id: 'open-board', label: '打开总控看板' })
    expect(menuItems[1]).toMatchObject({ kind: 'item', id: 'toggle-bubble', label: '隐藏气泡' })
    expect(menuItems[3]).toMatchObject({ kind: 'submenu', label: '宠物风格' })
    expect(menuItems[3].items).toHaveLength(PET_STYLES.length)
    expect(menuItems[3].items?.find((i) => i.id === 'style:shiba-butler')?.checked).toBe(true)
    expect(menuItems[3].items?.find((i) => i.id === 'style:pixel-cat')?.checked).toBe(false)
    expect(menuItems[5]).toMatchObject({ kind: 'item', id: 'close-pet', label: '关闭桌面宠物' })
    // Native menu must NOT render DOM fallback menu
    expect(container.querySelector('[role="menu"]')).toBeNull()
    expect(onActivate).toHaveBeenCalledTimes(1)

    // 2. toggle-bubble
    fireEvent.contextMenu(sprite, { clientX: 42, clientY: 48 })
    await act(async () => {
      await Promise.resolve()
    })
    expect(onToggleBubble).toHaveBeenCalledWith(false)

    // 3. style:cyber-fox
    fireEvent.contextMenu(sprite, { clientX: 44, clientY: 46 })
    await act(async () => {
      await Promise.resolve()
    })
    expect(onChangeStyle).toHaveBeenCalledWith('cyber-fox')

    // 4. close-pet
    fireEvent.contextMenu(sprite, { clientX: 46, clientY: 44 })
    await act(async () => {
      await Promise.resolve()
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('uses DOM fallback menu in docked mode and expands/shrinks via setBounds when floating lacks popupMenu', async () => {
    const popupMenu = vi.fn()
    const setBounds = vi.fn(async (params: { width: number; height: number }) => {
      setViewport(params.width, params.height)
      return { x: 0, y: 0, width: params.width, height: params.height }
    })
    const setHitRects = vi.fn(async (rects: FloatingHitRect[]) => ({ count: rects.length }))

    // Docked mode: never calls popupMenu, setBounds, or setHitRects
    installWindowBridge({ popupMenu, setBounds, setHitRects })
    const docked = render(
      React.createElement(CommanderPetWidget, {
        mode: 'docked',
        style: 'pixel-cat',
        state: 'idle',
        showBubble: true,
        onActivate: () => {},
        onChangeStyle: () => {},
        onToggleBubble: () => {},
        onClose: () => {}
      })
    )
    fireEvent.contextMenu(docked.container.querySelector('[data-pet-sprite="true"]')!, {
      clientX: 120,
      clientY: 120
    })
    expect(docked.container.querySelector('[role="menu"]')).not.toBeNull()
    expect(popupMenu).not.toHaveBeenCalled()
    expect(setBounds).not.toHaveBeenCalled()
    expect(setHitRects).not.toHaveBeenCalled()
    docked.unmount()

    // Floating mode without popupMenu (older host with setBounds): DOM fallback expands & shrinks back
    setBounds.mockClear()
    installWindowBridge({ setBounds, setHitRects })
    const floating = render(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        showBubble: true,
        onActivate: () => {},
        onChangeStyle: () => {},
        onToggleBubble: () => {},
        onClose: () => {}
      })
    )
    expect(setBounds).toHaveBeenLastCalledWith({
      width: PET_FLOATING_COMPACT_BOUNDS.width,
      height: PET_FLOATING_COMPACT_BOUNDS.height,
      anchor: 'bottom-center'
    })

    fireEvent.contextMenu(floating.container.querySelector('[data-pet-sprite="true"]')!, {
      clientX: 48,
      clientY: 48
    })
    expect(floating.container.querySelector('[role="menu"]')).not.toBeNull()
    expect(setBounds).toHaveBeenLastCalledWith({
      width: PET_FLOATING_MENU_FALLBACK_BOUNDS.width,
      height: PET_FLOATING_MENU_FALLBACK_BOUNDS.height,
      anchor: 'bottom-center'
    })

    // Pressing Escape closes fallback DOM menu and shrinks immediately back to 96x96
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(floating.container.querySelector('[role="menu"]')).toBeNull()
    expect(setBounds).toHaveBeenLastCalledWith({
      width: PET_FLOATING_COMPACT_BOUNDS.width,
      height: PET_FLOATING_COMPACT_BOUNDS.height,
      anchor: 'bottom-center'
    })
  })

  it('reports tight non-zero hit rects for pet and bubble, deduplicates unchanged rects, and preserves hit rect during drag/unmount', async () => {
    const setBounds = vi.fn(async (params: { width: number; height: number }) => {
      setViewport(params.width, params.height)
      return { x: 0, y: 0, width: params.width, height: params.height }
    })
    const setHitRects = vi.fn(async (rects: FloatingHitRect[]) => ({ count: rects.length }))
    const startDragging = vi.fn(async () => {})
    installWindowBridge({ setBounds, setHitRects, startDragging })

    rectMap.set('sprite', makeRect(4, 4, 88, 88))
    const { container, rerender, unmount } = render(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        bubble: null,
        showBubble: true
      })
    )

    await act(async () => {
      await Promise.resolve()
      flushRaf()
    })

    expect(setHitRects).toHaveBeenCalledTimes(1)
    expect(setHitRects).toHaveBeenLastCalledWith([{ x: 2, y: 2, width: 92, height: 92 }])

    // Trigger ResizeObserver + resize with identical geometry -> deduped (zero extra IPC)
    for (const ro of MockResizeObserver.instances) ro.trigger()
    fireEvent(window, new Event('resize'))
    await act(async () => {
      flushRaf()
    })
    expect(setHitRects).toHaveBeenCalledTimes(1)

    // Bubble becomes visible -> reports both pet rect AND tight bubble rect inside 236x184 viewport
    rectMap.set('sprite', makeRect(74, 92, 88, 88))
    rectMap.set('bubble', makeRect(26, 36, 184, 44))
    rerender(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'alert',
        bubble: '有审批等待拍板',
        urgent: true,
        showBubble: true
      })
    )

    await act(async () => {
      await Promise.resolve()
      flushRaf()
    })

    expect(setHitRects).toHaveBeenCalledTimes(2)
    expect(setHitRects).toHaveBeenLastCalledWith([
      { x: 72, y: 90, width: 92, height: 92 },
      { x: 24, y: 34, width: 188, height: 48 }
    ])

    // Starting drag keeps hit rects covering the pet (never sends empty [])
    const sprite = container.querySelector('[data-pet-sprite="true"]')!
    fireEvent.pointerDown(sprite, { pointerId: 1, button: 0, clientX: 100, clientY: 120 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 112, clientY: 120 })
    await act(async () => {
      flushRaf()
    })
    expect(startDragging).toHaveBeenCalledTimes(1)
    for (const call of setHitRects.mock.calls) {
      expect(call[0].length).toBeGreaterThan(0)
    }

    // Unmount does not clear hit rects to empty
    const callsBeforeUnmount = setHitRects.mock.calls.length
    unmount()
    expect(setHitRects.mock.calls.length).toBe(callsBeforeUnmount)
  })

  it('restores exact compact (x, y) origin when shrinking back to 96×96 after bubble expansion near screen edge', async () => {
    let currentPos = { x: 1608, y: 884 }
    const getPosition = vi.fn(async () => ({ ...currentPos }))
    const setBounds = vi.fn(async (bounds: { width: number; height: number; x?: number; y?: number }) => {
      if (bounds.width === 236 && bounds.height === 184) {
        currentPos = { x: 1492, y: 796 }
      } else if (typeof bounds.x === 'number' && typeof bounds.y === 'number') {
        currentPos = { x: bounds.x, y: bounds.y }
      }
      return { x: currentPos.x, y: currentPos.y, width: bounds.width, height: bounds.height }
    })
    installWindowBridge({ getPosition, setBounds })

    const { rerender } = render(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        showBubble: true
      })
    )
    await act(async () => {
      await Promise.resolve()
    })

    // Expand for bubble -> captures compact origin (1608, 884) and records expanded origin (1492, 796)
    rerender(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'alert',
        bubble: '有审批等待拍板',
        urgent: true,
        showBubble: true
      })
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(setBounds).toHaveBeenLastCalledWith({
      width: 236,
      height: 184,
      anchor: 'bottom-center'
    })

    // Shrink back without dragging -> live position still matches (1492, 796), so exact (1608, 884) is restored
    rerender(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        bubble: null,
        urgent: false,
        showBubble: true
      })
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(setBounds).toHaveBeenLastCalledWith({
      width: 96,
      height: 96,
      x: 1608,
      y: 884,
      anchor: 'bottom-center'
    })
  })

  it('never snaps back to pre-drag origin when user drags the expanded pet window and then shrinks to 96×96', async () => {
    let currentPos = { x: 1608, y: 884 }
    const getPosition = vi.fn(async () => ({ ...currentPos }))
    const setBounds = vi.fn(async (bounds: { width: number; height: number; x?: number; y?: number }) => {
      if (bounds.width === 236 && bounds.height === 184) {
        currentPos = { x: 1492, y: 796 }
      }
      return { x: currentPos.x, y: currentPos.y, width: bounds.width, height: bounds.height }
    })
    installWindowBridge({ getPosition, setBounds })

    const { rerender } = render(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        showBubble: true
      })
    )
    await act(async () => {
      await Promise.resolve()
    })

    // Expand bubble at initial edge position
    rerender(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'alert',
        bubble: '有审批等待拍板',
        urgent: true,
        showBubble: true
      })
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // Simulate OS native window drag moving the window to (640, 320) even without JS pointermove clearing refs
    currentPos = { x: 640, y: 320 }

    // Bubble hides / mouse leaves -> MUST shrink in place without x/y (never teleport back to 1608, 884!)
    rerender(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        bubble: null,
        urgent: false,
        showBubble: true
      })
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(setBounds).toHaveBeenLastCalledWith({
      width: 96,
      height: 96,
      anchor: 'bottom-center'
    })
  })

  it('drops stale in-flight getPosition when user actually drags (>=5px) before getPosition resolves, while preserving origin on plain click', async () => {
    let resolvePos!: (v: { x: number; y: number }) => void
    const getPosition = vi.fn(
      () =>
        new Promise<{ x: number; y: number }>((resolve) => {
          resolvePos = resolve
        })
    )
    const setBounds = vi.fn(async (bounds: { width: number; height: number }) => ({
      x: 1492,
      y: 796,
      width: bounds.width,
      height: bounds.height
    }))
    const startDragging = vi.fn(async () => {})
    installWindowBridge({ getPosition, setBounds, startDragging })

    const { rerender, getByRole } = render(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        showBubble: true
      })
    )
    await act(async () => {
      await Promise.resolve()
    })

    // Start expanding -> triggers async getPosition()
    rerender(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'alert',
        bubble: '紧急提醒',
        urgent: true,
        showBubble: true
      })
    )

    // User actually drags (>= 5px) BEFORE getPosition resolves
    const petBtn = getByRole('button', { name: /主总控桌宠/ })
    fireEvent.pointerDown(petBtn, { pointerId: 1, clientX: 40, clientY: 40, button: 0 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 60, clientY: 40 })

    // Stale getPosition resolves afterwards -> dragEpochRef must reject it!
    await act(async () => {
      resolvePos({ x: 1608, y: 884 })
      await Promise.resolve()
      await Promise.resolve()
    })
    // startDragging settled -> dragging class must be cleared even without pointerup (macOS behavior)
    expect(startDragging).toHaveBeenCalledTimes(1)
    expect(petBtn.className).toContain('cursor-grab')
    expect(petBtn.className).not.toContain('cursor-grabbing')

    // Now shrink back -> MUST NOT pass stale (1608, 884)
    rerender(
      React.createElement(CommanderPetWidget, {
        mode: 'floating',
        style: 'shiba-butler',
        state: 'idle',
        bubble: null,
        urgent: false,
        showBubble: true
      })
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    for (const call of setBounds.mock.calls) {
      expect(call[0]).not.toMatchObject({ x: 1608, y: 884 })
    }
  })

  it('useVisualViewportSync never freezes --qb-vh at 184px in pet mode or after shrinking to 96px', async () => {
    const { useVisualViewportSync } = await import('@qb/core/viewport')
    const listeners: Record<string, Array<() => void>> = {}
    const fakeVv = {
      height: 184,
      addEventListener: vi.fn((name: string, fn: () => void) => {
        ;(listeners[name] ||= []).push(fn)
      }),
      removeEventListener: vi.fn()
    }
    const origVv = window.visualViewport
    Object.defineProperty(window, 'visualViewport', { value: fakeVv, configurable: true })

    function Harness() {
      useVisualViewportSync()
      return null
    }

    try {
      // 1. In normal mode: expands to 184px -> sets --qb-vh; shrinks to 96px -> clears --qb-vh!
      window.history.replaceState(null, '', '/index.html')
      const view1 = render(React.createElement(Harness))
      expect(document.documentElement.style.getPropertyValue('--qb-vh')).toBe('184px')
      fakeVv.height = 96
      for (const fn of listeners.resize || []) fn()
      expect(document.documentElement.style.getPropertyValue('--qb-vh')).toBe('')
      view1.unmount()

      // 2. In pet view mode (?view=pet): NEVER sets --qb-vh even at 184px!
      fakeVv.height = 184
      document.documentElement.style.setProperty('--qb-vh', '184px')
      window.history.replaceState(null, '', '/index.html?view=pet')
      const view2 = render(React.createElement(Harness))
      expect(document.documentElement.style.getPropertyValue('--qb-vh')).toBe('')
      view2.unmount()
    } finally {
      window.history.replaceState(null, '', '/')
      Object.defineProperty(window, 'visualViewport', { value: origVv, configurable: true })
    }
  })
})
