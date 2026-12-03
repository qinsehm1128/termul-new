import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closePluginFloatingWindow,
  focusPluginMainWindow,
  listenPluginFocusMain,
  openPluginFloatingWindow,
  PLUGIN_WINDOW_NOT_SUPPORTED,
  PLUGIN_WINDOW_NOT_SUPPORTED_MESSAGE,
  setPluginWindowIgnoreCursorEvents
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
    expect(ipc.invokeDecodedIpcResult).not.toHaveBeenCalled()
  })

  it('invokes the four desktop commands with the caller payload', async () => {
    runtime.tauri = true
    const open = {
      pluginId: 'org.test',
      viewId: 'pet',
      generation: '22222222-2222-4222-8222-222222222222',
      entry: 'index.html?view=pet'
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

    const close = { pluginId: 'org.test', id: 'pet' }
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

    const ignore = { pluginId: 'org.test', ignore: true }
    await setPluginWindowIgnoreCursorEvents(ignore)
    expect(ipc.invokeDecodedIpcResult).toHaveBeenNthCalledWith(
      4,
      'plugin_window_set_ignore_cursor_events',
      expect.any(Function),
      { payload: ignore }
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
