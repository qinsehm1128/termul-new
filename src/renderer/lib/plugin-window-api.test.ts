import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closePluginFloatingWindow,
  focusPluginMainWindow,
  getPluginFloatingWindowCursor,
  getPluginFloatingWindowPosition,
  listenPluginFocusMain,
  openPluginFloatingWindow,
  PLUGIN_WINDOW_NOT_SUPPORTED,
  PLUGIN_WINDOW_NOT_SUPPORTED_MESSAGE,
  popupPluginFloatingWindowMenu,
  setPluginFloatingWindowBounds,
  setPluginFloatingWindowHitRects,
  setPluginFloatingWindowPosition,
  setPluginWindowIgnoreCursorEvents,
  startDraggingPluginFloatingWindow
} from './plugin-window-api'

const runtime = vi.hoisted(() => ({ tauri: false }))
vi.mock('./tauri-runtime', () => ({ isTauriContext: () => runtime.tauri }))
const ipc = vi.hoisted(() => ({ invokeDecodedIpcResult: vi.fn() }))
vi.mock('./invoke-decoded-ipc-result', () => ipc)
const events = vi.hoisted(() => ({ onHostEvent: vi.fn() }))
vi.mock('./host-events', () => events)

const unsupported = {
  success: false,
  code: PLUGIN_WINDOW_NOT_SUPPORTED,
  error: PLUGIN_WINDOW_NOT_SUPPORTED_MESSAGE
}

beforeEach(() => {
  vi.clearAllMocks()
  runtime.tauri = false
  ipc.invokeDecodedIpcResult.mockResolvedValue({ success: true, data: { opened: true } })
})

describe('plugin window facade', () => {
  it('returns PLUGIN_NOT_SUPPORTED without invoking Tauri off desktop', async () => {
    await expect(
      openPluginFloatingWindow({ pluginId: 'org.test', viewId: 'pet', generation: 'g' })
    ).resolves.toEqual(unsupported)
    await expect(closePluginFloatingWindow({ pluginId: 'org.test' })).resolves.toEqual(unsupported)
    await expect(focusPluginMainWindow({ pluginId: 'org.test' })).resolves.toEqual(unsupported)
    await expect(
      setPluginWindowIgnoreCursorEvents({ pluginId: 'org.test', ignore: true })
    ).resolves.toEqual(unsupported)
    await expect(startDraggingPluginFloatingWindow({ pluginId: 'org.test' })).resolves.toEqual(
      unsupported
    )
    await expect(getPluginFloatingWindowPosition({ pluginId: 'org.test' })).resolves.toEqual(
      unsupported
    )
    await expect(getPluginFloatingWindowCursor({ pluginId: 'org.test' })).resolves.toEqual(
      unsupported
    )
    await expect(
      setPluginFloatingWindowPosition({ pluginId: 'org.test', x: 10, y: 20 })
    ).resolves.toEqual(unsupported)
    await expect(
      setPluginFloatingWindowBounds({
        pluginId: 'org.test',
        width: 240,
        height: 180,
        anchor: 'bottom-center'
      })
    ).resolves.toEqual(unsupported)
    await expect(
      setPluginFloatingWindowHitRects({
        pluginId: 'org.test',
        rects: [{ x: 0, y: 0, width: 96, height: 96 }]
      })
    ).resolves.toEqual(unsupported)
    await expect(
      popupPluginFloatingWindowMenu({
        pluginId: 'org.test',
        items: [{ id: 'open', label: 'Open' }]
      })
    ).resolves.toEqual(unsupported)
    expect(ipc.invokeDecodedIpcResult).not.toHaveBeenCalled()
  })

  it('invokes the desktop floating-window commands with the caller payload', async () => {
    runtime.tauri = true
    const open = {
      pluginId: 'org.test',
      viewId: 'pet',
      generation: '22222222-2222-4222-8222-222222222222',
      id: 'hud',
      entry: 'index.html?view=pet',
      x: 120,
      y: 240
    }
    await expect(openPluginFloatingWindow(open)).resolves.toEqual({
      success: true,
      data: { opened: true }
    })
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      1,
      'plugin_window_open_floating',
      expect.any(Function),
      { payload: open }
    )

    const close = { pluginId: 'org.test', id: 'hud' }
    await closePluginFloatingWindow(close)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      2,
      'plugin_window_close_floating',
      expect.any(Function),
      { payload: close }
    )

    const focus = { pluginId: 'org.test', viewId: 'pet', sessionId: 'session-1' }
    await focusPluginMainWindow(focus)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      3,
      'plugin_window_focus_main',
      expect.any(Function),
      { payload: focus }
    )

    const ignore = { pluginId: 'org.test', id: 'hud', ignore: true }
    await setPluginWindowIgnoreCursorEvents(ignore)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      4,
      'plugin_window_set_ignore_cursor_events',
      expect.any(Function),
      { payload: ignore }
    )

    const drag = { pluginId: 'org.test', id: 'hud' }
    await startDraggingPluginFloatingWindow(drag)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      5,
      'plugin_window_start_dragging',
      expect.any(Function),
      { payload: drag }
    )

    const getPos = { pluginId: 'org.test', id: 'hud' }
    await getPluginFloatingWindowPosition(getPos)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      6,
      'plugin_window_get_position',
      expect.any(Function),
      { payload: getPos }
    )

    const setPos = { pluginId: 'org.test', id: 'hud', x: 300, y: 400 }
    await setPluginFloatingWindowPosition(setPos)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      7,
      'plugin_window_set_position',
      expect.any(Function),
      { payload: setPos }
    )

    const setBounds = {
      pluginId: 'org.test',
      id: 'hud',
      width: 260,
      height: 180,
      anchor: 'bottom-center' as const
    }
    await setPluginFloatingWindowBounds(setBounds)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      8,
      'plugin_window_set_bounds',
      expect.any(Function),
      { payload: setBounds }
    )

    const setHitRects = {
      pluginId: 'org.test',
      id: 'hud',
      rects: [{ x: 8, y: 8, width: 80, height: 80 }]
    }
    await setPluginFloatingWindowHitRects(setHitRects)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      9,
      'plugin_window_set_hit_rects',
      expect.any(Function),
      { payload: setHitRects }
    )

    const popupMenu = {
      pluginId: 'org.test',
      id: 'hud',
      items: [
        { id: 'open', label: 'Open' },
        { kind: 'separator' as const },
        { id: 'mute', label: 'Mute', checked: true }
      ],
      x: 40,
      y: 60
    }
    await popupPluginFloatingWindowMenu(popupMenu)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      10,
      'plugin_window_popup_menu',
      expect.any(Function),
      { payload: popupMenu }
    )

    const getCursor = { pluginId: 'org.test', id: 'hud' }
    await getPluginFloatingWindowCursor(getCursor)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      11,
      'plugin_window_get_cursor',
      expect.any(Function),
      { payload: getCursor }
    )
  })

  it('forwards plugin:focus-main only in the desktop host', () => {
    const handler = vi.fn()
    listenPluginFocusMain(handler)()
    expect(events.onHostEvent).not.toHaveBeenCalled()

    runtime.tauri = true
    let forward: ((value: unknown) => void) | undefined
    const stopHostEvent = vi.fn()
    events.onHostEvent.mockImplementation((_name, callback) => {
      forward = callback
      return Object.assign(stopHostEvent, { ready: Promise.resolve() })
    })
    const stop = listenPluginFocusMain(handler)
    expect(events.onHostEvent).toHaveBeenCalledWith('plugin:focus-main', expect.any(Function))
    forward?.({ pluginId: 'org.test', viewId: 'pet' })
    expect(handler).toHaveBeenCalledWith({ pluginId: 'org.test', viewId: 'pet' })
    forward?.({ pluginId: 'org.test', viewId: 7 })
    forward?.({})
    expect(handler).toHaveBeenCalledOnce()
    stop()
    expect(stopHostEvent).toHaveBeenCalledOnce()
  })
})
