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
  id?: string
  ignore: boolean
}

export interface PluginStartDraggingRequest {
  pluginId: string
  id?: string
}

export interface PluginWindowPositionRequest {
  pluginId: string
  id?: string
}

export interface PluginWindowCursorReply {
  x: number
  y: number
  windowX: number
  windowY: number
  windowWidth: number
  windowHeight: number
  dx: number
  dy: number
  distance: number
  angle: number
  inside: boolean
}

export interface PluginSetWindowPositionRequest {
  pluginId: string
  id?: string
  x: number
  y: number
}

export type PluginWindowBoundsAnchor =
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'bottom-center'
  | 'center'

export interface PluginSetWindowBoundsRequest {
  pluginId: string
  id?: string
  width: number
  height: number
  x?: number
  y?: number
  anchor?: PluginWindowBoundsAnchor
}

export interface PluginWindowBoundsReply {
  x: number
  y: number
  width: number
  height: number
}

export interface PluginWindowHitRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PluginSetWindowHitRectsRequest {
  pluginId: string
  id?: string
  rects: PluginWindowHitRect[]
}

export interface PluginWindowHitRectsReply {
  active: boolean
  count: number
}

export type PluginPopupMenuItemKind = 'item' | 'separator' | 'submenu'

export interface PluginPopupMenuItem {
  kind?: PluginPopupMenuItemKind
  id?: string
  label?: string
  enabled?: boolean
  checked?: boolean
  items?: PluginPopupMenuItem[]
}

export interface PluginPopupMenuRequest {
  pluginId: string
  id?: string
  items: PluginPopupMenuItem[]
  x?: number
  y?: number
}

export interface PluginPopupMenuReply {
  selected: boolean
  actionId: string | null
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

export function getPluginFloatingWindowCursor(
  request: PluginWindowPositionRequest
): Promise<PluginFloatingWindowResult<PluginWindowCursorReply>> {
  return invokeWindowCommand<PluginWindowCursorReply>('plugin_window_get_cursor', request)
}

export function setPluginFloatingWindowPosition(
  request: PluginSetWindowPositionRequest
): Promise<PluginFloatingWindowResult> {
  return invokeWindowCommand('plugin_window_set_position', request)
}

export function setPluginFloatingWindowBounds(
  request: PluginSetWindowBoundsRequest
): Promise<PluginFloatingWindowResult<PluginWindowBoundsReply>> {
  return invokeWindowCommand<PluginWindowBoundsReply>('plugin_window_set_bounds', request)
}

export function setPluginFloatingWindowHitRects(
  request: PluginSetWindowHitRectsRequest
): Promise<PluginFloatingWindowResult<PluginWindowHitRectsReply>> {
  return invokeWindowCommand<PluginWindowHitRectsReply>('plugin_window_set_hit_rects', request)
}

export function popupPluginFloatingWindowMenu(
  request: PluginPopupMenuRequest
): Promise<PluginFloatingWindowResult<PluginPopupMenuReply>> {
  return invokeWindowCommand<PluginPopupMenuReply>('plugin_window_popup_menu', request)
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
