/**
 * Se Manager Plugin WebView SDK TypeScript Declarations (`window.se`).
 *
 * Plugins rendered inside Se Manager's sandboxed WebView receive `window.se`
 * injected by the host shim (`se-plugin-ui.js`).
 *
 * Security invariants:
 * - Secret-bearing operations (`SECRET-EXCLUDED`) are never exposed and fail
 *   closed with `CAPABILITY_SECRET_EXCLUDED`.
 * - Operations marked `OPEN-REDACTED` strip all secret values into boolean
 *   presence flags (`hasApiKey`, `hasToken`, `hasHeaders`, `hasEnv`, etc.).
 * - Operations marked `confirm: "per-call"` prompt the user via the main window
 *   in-app confirmation modal before execution.
 */

export type SeJsonPrimitive = null | boolean | number | string
export type SeJsonValue = SeJsonPrimitive | SeJsonValue[] | { [key: string]: SeJsonValue }

export type SeUnsubscribe = () => void

export type SeCapabilityGroup = 'A' | 'B' | 'C'
export type SeCapabilityClass = 'R' | 'W' | 'SEC'
export type SeCapabilityConfirmLevel = 'none' | 'grant' | 'per-call'
export type SeCapabilityExposure = 'OPEN' | 'OPEN-REDACTED' | 'SECRET-EXCLUDED' | 'INTERNAL'
export type SeCapabilityBackend = 'rust' | 'renderer' | 'event'

/** Authoritative capability metadata returned by `window.se.host.capabilities()`. */
export interface SeCapabilityDescriptor {
  op: string
  group: SeCapabilityGroup
  class: SeCapabilityClass
  scope: string
  confirm: SeCapabilityConfirmLevel
  exposure: Extract<SeCapabilityExposure, 'OPEN' | 'OPEN-REDACTED'>
  backend: SeCapabilityBackend
}

/** Whitelisted non-secret host event topic namespaces. */
export type SeHostEventTopicPattern =
  | `terminal.${string}`
  | `git.${string}`
  | `agentHooks.${string}`
  | `acp.${string}`
  | `conversation.${string}`
  | `project.${string}`
  | `theme.${string}`
  | `layout.${string}`
  | `attention.${string}`
  | `ports.${string}`
  | `plugins.${string}`
  | `settings.${string}`
  | `shortcuts.${string}`

export interface SeHostCapabilitiesReply {
  revision: string
  capabilities: SeCapabilityDescriptor[]
  eventTopics: string[]
}

export interface SeHostInvokeReply<T extends SeJsonValue = SeJsonValue> {
  op: string
  exposure: Extract<SeCapabilityExposure, 'OPEN' | 'OPEN-REDACTED'>
  data: T
}

export interface SeHostEvent<T extends SeJsonValue = SeJsonValue> {
  subscriptionId: string
  sequence: number
  topic: string
  timestampMs: number
  payload: T
}

export interface SeHostSubscription {
  subscriptionId: string
  topics: string[]
  currentSequence: number
  unsubscribe: () => Promise<void>
}

export interface SeHostApi {
  /** True when mounted inside an embedded shell (such as the iOS plugin tab). */
  readonly embedded: boolean
  /** Host runtime surface (`'desktop' | 'web' | 'ios'`). */
  readonly platform: 'desktop' | 'web' | 'ios'
  /**
   * List all plugin-callable non-secret capabilities (`OPEN` and `OPEN-REDACTED`).
   * Never includes `SECRET-EXCLUDED` or `INTERNAL` operations.
   */
  capabilities(options?: { group?: SeCapabilityGroup }): Promise<SeHostCapabilitiesReply>
  /**
   * Invoke a host capability by canonical `se.*` op ID.
   * Destructive / `per-call` operations prompt the user in the main window.
   */
  invoke<T extends SeJsonValue = SeJsonValue>(
    op: string,
    params?: Record<string, SeJsonValue>
  ): Promise<SeHostInvokeReply<T>>
  /**
   * Subscribe to one or more whitelisted non-secret host event topics.
   * Payloads carry redacted metadata / revision IDs only.
   */
  subscribe<T extends SeJsonValue = SeJsonValue>(
    topics: readonly SeHostEventTopicPattern[] | readonly string[],
    handler: (event: SeHostEvent<T>) => void
  ): Promise<SeHostSubscription>
}

export interface SeThemeSnapshot {
  revision: number
  appearance: 'light' | 'dark'
  variables: Partial<Record<string, string>>
  fontFamily: string
  fontSize: string
}

export interface SeThemeApi {
  readonly current: SeThemeSnapshot | null
  get(): Promise<SeThemeSnapshot>
  onChange(handler: (theme: SeThemeSnapshot) => void): SeUnsubscribe
}

export interface SeViewApi {
  dispatch<T extends SeJsonValue = SeJsonValue>(action: string, payload?: SeJsonValue): Promise<T>
  onInvalidate(
    handler: (payload: { code?: string; [key: string]: SeJsonValue | undefined }) => void
  ): SeUnsubscribe
}

export interface SeConfigApi {
  get<T extends SeJsonValue = Record<string, SeJsonValue>>(): Promise<T>
  set<T extends SeJsonValue = Record<string, SeJsonValue>>(
    params: Record<string, SeJsonValue>
  ): Promise<T>
  onChange(handler: (payload: SeJsonValue) => void): SeUnsubscribe
}

export interface SeContextApi {
  snapshot<T extends SeJsonValue = SeJsonValue>(params?: Record<string, SeJsonValue>): Promise<T>
  onEvent(subscriptionId: string, handler: (event: SeJsonValue) => void): SeUnsubscribe
}

export interface SeStorageApi {
  get<T extends SeJsonValue = SeJsonValue>(params: {
    scope?: 'plugin' | 'project'
    key: string
    projectId?: string
  }): Promise<T>
  set<T extends SeJsonValue = SeJsonValue>(params: {
    scope?: 'plugin' | 'project'
    key: string
    value: SeJsonValue
    projectId?: string
    requestId?: string
  }): Promise<T>
  delete<T extends SeJsonValue = SeJsonValue>(params: {
    scope?: 'plugin' | 'project'
    key: string
    projectId?: string
    requestId?: string
  }): Promise<T>
}

export interface SeNotificationParams {
  id: string
  title: string
  message?: string
  level?: 'info' | 'success' | 'warning' | 'error'
  [key: string]: SeJsonValue | undefined
}

export interface SeProgressParams {
  id: string
  title: string
  message?: string
  percentage?: number
  done?: boolean
  [key: string]: SeJsonValue | undefined
}

export interface SeFeedbackApi {
  notify(params: SeNotificationParams): Promise<SeJsonValue>
  progress: ((params: SeProgressParams) => Promise<SeJsonValue>) & {
    upsert(params: SeProgressParams): Promise<SeJsonValue>
  }
  notification: {
    upsert(params: SeNotificationParams): Promise<SeJsonValue>
    close(params: { id: string }): Promise<SeJsonValue>
  }
}

export interface SeWindowRect {
  x: number
  y: number
  width: number
  height: number
}

export interface SePopupMenuItem {
  id: string
  label: string
  disabled?: boolean
  separator?: boolean
}

export interface SeWindowOpenFloatingParams {
  id?: string
  entry?: string
  width?: number
  height?: number
  x?: number
  y?: number
  transparent?: boolean
  alwaysOnTop?: boolean
  clickThrough?: boolean
}

export interface SeWindowOpenFloatingResult {
  opened: boolean
  label: string
  id: string
  width: number
  height: number
}

export interface SeWindowPosition {
  x: number
  y: number
}

export interface SeWindowCursor {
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

/**
 * Desktop-only native floating-window API.
 * Omitted on web, remote, and iOS runtimes so plugins can fall back cleanly.
 */
export interface SeWindowApi {
  openFloating(params?: SeWindowOpenFloatingParams): Promise<SeWindowOpenFloatingResult>
  closeFloating(params?: { id?: string }): Promise<{ closed: boolean }>
  setBounds?(bounds: Partial<SeWindowRect>): Promise<SeWindowRect>
  setHitRects?(rects: readonly SeWindowRect[]): Promise<{ updated: boolean }>
  popupMenu?(params: {
    x?: number
    y?: number
    items: readonly SePopupMenuItem[]
  }): Promise<{ selectedId: string | null }>
  focusMain(params?: { sessionId?: string }): Promise<{ focused: boolean }>
  setIgnoreCursorEvents(ignore: boolean): Promise<{ ignored: boolean }>
  startDragging(): Promise<{ dragging: boolean }>
  getPosition(windowId?: string): Promise<SeWindowPosition>
  getCursor?(windowId?: string): Promise<SeWindowCursor>
  setPosition(params: SeWindowPosition): Promise<SeWindowPosition>
}

export interface SeUiEventsApi {
  onMessage(handler: (payload: SeJsonValue) => void): SeUnsubscribe
  onResyncRequired(handler: (payload: SeJsonValue) => void): SeUnsubscribe
}

export interface SePluginSdk {
  readonly version: 1
  readonly host: SeHostApi
  readonly ready: Promise<void>
  /** Invoke a plugin-owned native command on this plugin's Plugin Core instance. */
  invoke<T extends SeJsonValue = SeJsonValue>(
    command: string,
    args?: Record<string, SeJsonValue>
  ): Promise<T>
  readonly view: SeViewApi
  readonly config: SeConfigApi
  readonly context: SeContextApi
  readonly storage: SeStorageApi
  readonly feedback: SeFeedbackApi
  readonly ui: SeUiEventsApi
  readonly theme: SeThemeApi
  /** Present only on the desktop host runtime. */
  readonly window?: SeWindowApi
  onMessage(handler: (payload: SeJsonValue) => void): SeUnsubscribe
  onInvalidate(handler: (payload: SeJsonValue) => void): SeUnsubscribe
  onResyncRequired(handler: (payload: SeJsonValue) => void): SeUnsubscribe
}

declare global {
  interface Window {
    readonly se: SePluginSdk
  }
}
