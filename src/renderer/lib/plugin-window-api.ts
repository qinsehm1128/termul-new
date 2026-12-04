/**
 * Floating plugin window facade.
 *
 * The floating (transparent, always-on-top, optional click-through) plugin
 * window is a desktop-only capability. Every entry point gates on
 * `isTauriContext()` first so the browser/remote/iOS runtimes receive a
 * structured `PLUGIN_NOT_SUPPORTED` result instead of invoking a throwing
 * Tauri stub. The web bridge can then let plugins fall back to their in-page
 * surface without a failed promise.
 */
import type { IpcDataDecoder, IpcResult } from '@shared/types/ipc.types'
import { onHostEvent } from './host-events'
import { invokeDecodedIpcResult } from './invoke-decoded-ipc-result'
import { isTauriContext } from './tauri-runtime'

export const PLUGIN_WINDOW_NOT_SUPPORTED = 'PLUGIN_NOT_SUPPORTED' as const
export const PLUGIN_WINDOW_NOT_SUPPORTED_MESSAGE =
  'Floating plugin windows are only supported on desktop' as const

export type PluginFloatingWindowResult<T = unknown> = IpcResult<T>

export interface PluginFloatingWindowRequest {
  pluginId: string
  viewId: string
  generation: string
  /** Optional caller-chosen instance id so one plugin can own several windows. */
  id?: string
  /** Entry path relative to the view's `ui/` directory, optionally with a query. */
  entry?: string
  width?: number
  height?: number
  x?: number
  y?: number
  transparent?: boolean
  alwaysOnTop?: boolean
  clickThrough?: boolean
}

export interface PluginFloatingWindowCloseRequest {
  pluginId: string
  id?: string
}

export interface PluginMainWindowFocusRequest {
  pluginId: string
  viewId?: string
  sessionId?: string
}

export interface PluginSetIgnoreCursorEventsRequest {
  pluginId: string
  ignore: boolean
}

export interface PluginStartDraggingRequest {
  pluginId: string
}

export interface PluginWindowPositionRequest {
  pluginId: string
}

export interface PluginSetWindowPositionRequest {
  pluginId: string
  x: number
  y: number
}

export interface PluginFocusMainEvent {
  pluginId: string
  viewId?: string
  sessionId?: string
}

/** The Rust commands return their own opaque acknowledgement data. */
const anyPayload: IpcDataDecoder<unknown> = (value) => value

function unsupported<T>(): IpcResult<T> {
  return {
    success: false,
    code: PLUGIN_WINDOW_NOT_SUPPORTED,
    error: PLUGIN_WINDOW_NOT_SUPPORTED_MESSAGE
  }
}

async function invokeWindowCommand<T = unknown>(
  command: string,
  payload: unknown
): Promise<IpcResult<T>> {
  if (!isTauriContext()) return unsupported<T>()
  return invokeDecodedIpcResult<T>(command, anyPayload as IpcDataDecoder<T>, { payload })
}

export function openPluginFloatingWindow(
  request: PluginFloatingWindowRequest
): Promise<PluginFloatingWindowResult> {
  return invokeWindowCommand('plugin_window_open_floating', request)
}

export function closePluginFloatingWindow(
  request: PluginFloatingWindowCloseRequest
): Promise<PluginFloatingWindowResult> {
  return invokeWindowCommand('plugin_window_close_floating', request)
}

export function focusPluginMainWindow(
  request: PluginMainWindowFocusRequest
): Promise<PluginFloatingWindowResult> {
  return invokeWindowCommand('plugin_window_focus_main', request)
}

export function setPluginWindowIgnoreCursorEvents(
  request: PluginSetIgnoreCursorEventsRequest
): Promise<PluginFloatingWindowResult> {
  return invokeWindowCommand('plugin_window_set_ignore_cursor_events', request)
}

export function startDraggingPluginFloatingWindow(
  request: PluginStartDraggingRequest
): Promise<PluginFloatingWindowResult> {
  return invokeWindowCommand('plugin_window_start_dragging', request)
}

export function getPluginFloatingWindowPosition(
  request: PluginWindowPositionRequest
): Promise<PluginFloatingWindowResult> {
  return invokeWindowCommand('plugin_window_get_position', request)
}

export function setPluginFloatingWindowPosition(
  request: PluginSetWindowPositionRequest
): Promise<PluginFloatingWindowResult> {
  return invokeWindowCommand('plugin_window_set_position', request)
}

function isFocusMainEvent(value: unknown): value is PluginFocusMainEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  return (
    typeof event.pluginId === 'string' &&
    event.pluginId.length > 0 &&
    (event.viewId === undefined || typeof event.viewId === 'string') &&
    (event.sessionId === undefined || typeof event.sessionId === 'string')
  )
}

/**
 * Listen for the desktop host asking the main window to focus a plugin view.
 * Outside the desktop app there is no push channel, so this is a no-op.
 */
export function listenPluginFocusMain(handler: (event: PluginFocusMainEvent) => void): () => void {
  if (!isTauriContext()) return () => {}
  const subscription = onHostEvent<unknown>('plugin:focus-main', (event) => {
    if (isFocusMainEvent(event)) handler(event)
  })
  return () => subscription()
}
