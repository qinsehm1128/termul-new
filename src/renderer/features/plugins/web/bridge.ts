import {
  type JsonValue,
  PLUGIN_WEB_CHANNEL,
  PLUGIN_WEB_JSON_MAX_BYTES,
  PLUGIN_WEB_LIMITS,
  parseWebBridgeEnvelope,
  type WebBridgeEnvelope,
  type WebEventName,
  type WebMethod
} from '@shared/types/plugin-web.types'
import {
  closePluginFloatingWindow,
  focusPluginMainWindow,
  getPluginFloatingWindowCursor,
  getPluginFloatingWindowPosition,
  openPluginFloatingWindow,
  type PluginPopupMenuItem,
  type PluginWindowBoundsAnchor,
  type PluginWindowHitRect,
  popupPluginFloatingWindowMenu,
  setPluginFloatingWindowBounds,
  setPluginFloatingWindowHitRects,
  setPluginFloatingWindowPosition,
  setPluginWindowIgnoreCursorEvents,
  startDraggingPluginFloatingWindow
} from '@/lib/plugin-window-api'
import type { PluginWebSession, TauriPluginApi } from '../plugin-api'
import {
  createHostGatewaySessionController,
  type HostGatewayMethod
} from './host-capability-router'
import { collectTheme, observeTheme } from './theme'

type BridgeOptions = {
  iframe: HTMLIFrameElement
  session: PluginWebSession
  api: TauriPluginApi
  onReady: () => void
  onError: (code: string) => void
  /**
   * Whether this view is the foreground screen. An inactive kept-alive view
   * must not keep waking its plugin with a 250 ms `readWebSession` poll.
   */
  active?: boolean
}

/** A per-mount capability. Call it to dispose; `setActive` pauses/resumes polling. */
export interface WebBridgeHandle {
  (): void
  setActive: (active: boolean) => void
  /**
   * Report that the iframe document finished downloading. The first load over a
   * 5G/relay link can take tens of seconds, so this tightens the handshake
   * deadline from the download budget to the post-load window.
   */
  notifyIframeLoaded: () => void
}

/** Budget for downloading a multi-megabyte bundle before the shim can say `ready`. */
const IFRAME_DOWNLOAD_BUDGET_MS = 30_000
/** Once the document reports `load`, the shim only needs to post `ready`. */
const HANDSHAKE_AFTER_LOAD_MS = 15_000
/** A single dropped heartbeat must not kill a plugin that is already rendered. */
const MAX_CONSECUTIVE_POLL_FAILURES = 4
const POLL_BACKOFF_MS = [500, 1000, 2000, 4000] as const
/** Revocations the host considers authoritative; retrying them cannot help. */
const TERMINAL_POLL_CODES = new Set([
  'PLUGIN_UI_SESSION_EXPIRED',
  'PLUGIN_UI_FORBIDDEN',
  'PLUGIN_NOT_FOUND'
])

/** A per-mount capability. Disposing it prevents all late RPCs, events and replies. */
export function createWebBridge({
  iframe,
  session,
  api,
  onReady,
  onError,
  active: initiallyActive = true
}: BridgeOptions): WebBridgeHandle {
  let active = true
  let polling = initiallyActive
  let ready = false
  let sequence = 0
  let themeSequence = 0
  let tokens: number = PLUGIN_WEB_LIMITS.burst
  let lastRefill = Date.now()
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  let pollInFlight = false
  let consecutivePollFailures = 0
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  const seen = new Set<string>()
  const base = {
    channel: PLUGIN_WEB_CHANNEL,
    version: 1 as const,
    sessionId: session.sessionId,
    nonce: session.nonce
  }
  const send = (message: WebBridgeEnvelope): void => {
    if (!active) return
    // Validate outgoing data too. Opaque origins REQUIRE '*'; the target window is never broadcast.
    try {
      const parsed = parseWebBridgeEnvelope(JSON.stringify(message))
      if (new TextEncoder().encode(JSON.stringify(parsed)).length <= PLUGIN_WEB_JSON_MAX_BYTES) {
        iframe.contentWindow?.postMessage(JSON.stringify(parsed), '*')
      }
    } catch {
      /* Malformed host data must not be exposed to a plugin. */
    }
  }
  const event = (name: WebEventName, payload: JsonValue, eventSequence = ++themeSequence): void => {
    if (ready) send({ ...base, type: 'event', sequence: eventSequence, event: name, payload })
  }
  const errorReply = (requestId: string, code: string, message: string): void => {
    send({ ...base, type: 'response', requestId, ok: false, error: { code, message } })
  }
  const windowPresent = (method: WebMethod): boolean => method.startsWith('window.')
  const hostPresent = (method: WebMethod): boolean => method.startsWith('host.')
  const hostController = createHostGatewaySessionController(session, (payload) =>
    event('hostEvent', payload as unknown as JsonValue)
  )
  const windowRecord = (value: JsonValue): Record<string, JsonValue> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const windowString = (value: JsonValue | undefined, max: number): string | undefined =>
    typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined
  const windowNumber = (value: JsonValue | undefined): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const windowFlag = (value: JsonValue | undefined): boolean | undefined =>
    typeof value === 'boolean' ? value : undefined
  /**
   * Window commands are host-local: plugin-supplied `pluginId`/`generation`
   * are ignored so a view can only act on behalf of its own session.
   */
  const handleWindowRequest = (
    method: WebMethod,
    params: JsonValue
  ): ReturnType<typeof openPluginFloatingWindow> => {
    const input = windowRecord(params)
    switch (method) {
      case 'window.openFloating': {
        const id = windowString(input.id, 256)
        const entry = windowString(input.entry, 512)
        const width = windowNumber(input.width)
        const height = windowNumber(input.height)
        const x = windowNumber(input.x)
        const y = windowNumber(input.y)
        const transparent = windowFlag(input.transparent)
        const alwaysOnTop = windowFlag(input.alwaysOnTop)
        const clickThrough = windowFlag(input.clickThrough)
        return openPluginFloatingWindow({
          pluginId: session.pluginId,
          viewId: session.viewId,
          generation: session.generation,
          ...(id ? { id } : {}),
          ...(entry ? { entry } : {}),
          ...(width === undefined ? {} : { width }),
          ...(height === undefined ? {} : { height }),
          ...(x === undefined ? {} : { x }),
          ...(y === undefined ? {} : { y }),
          ...(transparent === undefined ? {} : { transparent }),
          ...(alwaysOnTop === undefined ? {} : { alwaysOnTop }),
          ...(clickThrough === undefined ? {} : { clickThrough })
        })
      }
      case 'window.closeFloating': {
        const id = windowString(input.id, 256)
        return closePluginFloatingWindow({ pluginId: session.pluginId, ...(id ? { id } : {}) })
      }
      case 'window.focusMain': {
        const sessionId = windowString(input.sessionId, 256)
        return focusPluginMainWindow({
          pluginId: session.pluginId,
          viewId: session.viewId,
          ...(sessionId ? { sessionId } : {})
        })
      }
      case 'window.setIgnoreCursorEvents': {
        const id = windowString(input.id, 64)
        return setPluginWindowIgnoreCursorEvents({
          pluginId: session.pluginId,
          ...(id ? { id } : {}),
          ignore: input.ignore === true
        })
      }
      case 'window.startDragging': {
        const id = windowString(input.id, 64)
        return startDraggingPluginFloatingWindow({
          pluginId: session.pluginId,
          ...(id ? { id } : {})
        })
      }
      case 'window.getPosition': {
        const id = windowString(input.id, 64)
        return getPluginFloatingWindowPosition({
          pluginId: session.pluginId,
          ...(id ? { id } : {})
        })
      }
      case 'window.getCursor': {
        const id = windowString(input.id, 64)
        return getPluginFloatingWindowCursor({
          pluginId: session.pluginId,
          ...(id ? { id } : {})
        })
      }
      case 'window.setPosition': {
        const id = windowString(input.id, 64)
        const x = windowNumber(input.x)
        const y = windowNumber(input.y)
        if (x === undefined || y === undefined) {
          return Promise.resolve({
            success: false as const,
            code: 'PLUGIN_INVALID_REQUEST',
            error: 'Invalid plugin window position'
          })
        }
        return setPluginFloatingWindowPosition({
          pluginId: session.pluginId,
          ...(id ? { id } : {}),
          x,
          y
        })
      }
      case 'window.setBounds': {
        const id = windowString(input.id, 64)
        const width = windowNumber(input.width)
        const height = windowNumber(input.height)
        const x = windowNumber(input.x)
        const y = windowNumber(input.y)
        const anchor = windowString(input.anchor, 32) as PluginWindowBoundsAnchor | undefined
        if (width === undefined || height === undefined) {
          return Promise.resolve({
            success: false as const,
            code: 'PLUGIN_INVALID_REQUEST',
            error: 'Invalid plugin window bounds'
          })
        }
        return setPluginFloatingWindowBounds({
          pluginId: session.pluginId,
          ...(id ? { id } : {}),
          width,
          height,
          ...(x === undefined ? {} : { x }),
          ...(y === undefined ? {} : { y }),
          ...(anchor ? { anchor } : {})
        })
      }
      case 'window.setHitRects': {
        const id = windowString(input.id, 64)
        if (!Array.isArray(input.rects)) {
          return Promise.resolve({
            success: false as const,
            code: 'PLUGIN_INVALID_REQUEST',
            error: 'Invalid plugin window hit rects'
          })
        }
        const rects: PluginWindowHitRect[] = []
        for (const item of input.rects) {
          const rec = windowRecord(item)
          const x = windowNumber(rec.x)
          const y = windowNumber(rec.y)
          const width = windowNumber(rec.width)
          const height = windowNumber(rec.height)
          if (x === undefined || y === undefined || width === undefined || height === undefined) {
            return Promise.resolve({
              success: false as const,
              code: 'PLUGIN_INVALID_REQUEST',
              error: 'Invalid plugin window hit rect'
            })
          }
          rects.push({ x, y, width, height })
        }
        return setPluginFloatingWindowHitRects({
          pluginId: session.pluginId,
          ...(id ? { id } : {}),
          rects
        })
      }
      case 'window.popupMenu': {
        const id = windowString(input.id, 64)
        const x = windowNumber(input.x)
        const y = windowNumber(input.y)
        if (!Array.isArray(input.items) || input.items.length === 0) {
          return Promise.resolve({
            success: false as const,
            code: 'PLUGIN_INVALID_REQUEST',
            error: 'Invalid plugin popup menu items'
          })
        }
        return popupPluginFloatingWindowMenu({
          pluginId: session.pluginId,
          ...(id ? { id } : {}),
          items: input.items as unknown as PluginPopupMenuItem[],
          ...(x === undefined ? {} : { x }),
          ...(y === undefined ? {} : { y })
        })
      }
      default:
        return Promise.resolve({
          success: false as const,
          code: 'PLUGIN_UI_NOT_ALLOWED',
          error: 'Unsupported window method'
        })
    }
  }
  const invalidate = (code: string): void => {
    if (!active) return
    event('invalidate', { code })
    dispose()
    onError(code)
  }
  /**
   * Transient failures back off 500 → 1000 → 2000 → 4000 ms; returning to
   * `pollMs` after any success keeps the heartbeat responsive once the relay
   * recovers.
   */
  const pollDelay = (): number => {
    if (consecutivePollFailures === 0) return PLUGIN_WEB_LIMITS.pollMs
    const index = Math.min(consecutivePollFailures - 1, POLL_BACKOFF_MS.length - 1)
    return POLL_BACKOFF_MS[index]
  }
  const schedulePoll = (): void => {
    if (!active || !polling) return
    clearTimeout(pollTimer)
    pollTimer = setTimeout(() => {
      void poll()
    }, pollDelay())
  }
  /** Returns true once the failure budget is exhausted. */
  const recordPollFailure = (): boolean => {
    consecutivePollFailures += 1
    return consecutivePollFailures >= MAX_CONSECUTIVE_POLL_FAILURES
  }
  const poll = async (): Promise<void> => {
    if (!active || !polling || !ready || pollInFlight) return
    pollInFlight = true
    let schedule = true
    try {
      const result = await api.readWebSession({
        sessionId: session.sessionId,
        afterSequence: sequence
      })
      // A view that went inactive during the read must not arm the next poll.
      if (!active) schedule = false
      else if (!result.success) {
        // An authoritative revocation is final; a dropped heartbeat is not, so a
        // single 5G blip can no longer kill a plugin that is already rendered.
        if (TERMINAL_POLL_CODES.has(result.code)) {
          invalidate(result.code)
          schedule = false
        } else if (recordPollFailure()) {
          invalidate(result.code || 'PLUGIN_UI_UNAVAILABLE')
          schedule = false
        }
      } else {
        consecutivePollFailures = 0
        if (result.data.resyncRequired)
          event('resyncRequired', { code: 'PLUGIN_UI_RESYNC_REQUIRED' }, result.data.sequence)
        for (const item of result.data.events) {
          if (item.sequence > sequence) event(item.type, item.payload, item.sequence)
        }
        sequence = Math.max(sequence, result.data.sequence)
      }
    } catch {
      if (!active) schedule = false
      else if (recordPollFailure()) {
        invalidate('PLUGIN_UI_UNAVAILABLE')
        schedule = false
      }
    } finally {
      pollInFlight = false
    }
    if (schedule) schedulePoll()
  }
  const listener = (message: MessageEvent): void => {
    if (
      !active ||
      message.source !== iframe.contentWindow ||
      message.origin !== 'null' ||
      typeof message.data !== 'string'
    )
      return
    let envelope: WebBridgeEnvelope
    try {
      // Check byte size before walking/parsing the untrusted envelope.
      if (new TextEncoder().encode(message.data).length > PLUGIN_WEB_JSON_MAX_BYTES) return
      envelope = parseWebBridgeEnvelope(message.data)
    } catch {
      return
    }
    if (envelope.sessionId !== session.sessionId || envelope.nonce !== session.nonce) return
    if (envelope.type === 'ready') {
      if (ready) return
      ready = true
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
      send({
        ...base,
        type: 'welcome',
        pluginId: session.pluginId,
        viewId: session.viewId,
        generation: session.generation,
        theme: collectTheme()
      })
      onReady()
      void poll()
      return
    }
    if (!ready || envelope.type !== 'request') return
    const { requestId, method, params } = envelope
    if (seen.has(requestId)) return
    const now = Date.now()
    tokens = Math.min(
      PLUGIN_WEB_LIMITS.burst,
      tokens + ((now - lastRefill) / 1000) * PLUGIN_WEB_LIMITS.operationsPerSecond
    )
    lastRefill = now
    if (tokens < 1 || pending.size >= PLUGIN_WEB_LIMITS.pendingRequests) {
      errorReply(requestId, 'PLUGIN_UI_RATE_LIMITED', 'Too many pending requests')
      return
    }
    if (seen.size >= 4096) {
      invalidate('PLUGIN_UI_SESSION_EXPIRED')
      return
    }
    seen.add(requestId)
    tokens -= 1
    if (method === 'theme.get') {
      send({
        ...base,
        type: 'response',
        requestId,
        ok: true,
        result: collectTheme() as unknown as JsonValue
      })
      return
    }
    const timeout = setTimeout(() => {
      pending.delete(requestId)
      errorReply(requestId, 'PLUGIN_UI_TIMEOUT', 'Request timed out')
    }, PLUGIN_WEB_LIMITS.requestTimeoutMs)
    pending.set(requestId, timeout)
    if (hostPresent(method)) {
      void hostController
        .handle(method as HostGatewayMethod, params)
        .then((result) => {
          if (!active || !pending.has(requestId)) return
          clearTimeout(timeout)
          pending.delete(requestId)
          if (result.success)
            send({
              ...base,
              type: 'response',
              requestId,
              ok: true,
              result: (result.data ?? null) as JsonValue
            })
          else errorReply(requestId, result.code, result.error)
        })
        .catch(() => {
          if (!active || !pending.has(requestId)) return
          clearTimeout(timeout)
          pending.delete(requestId)
          errorReply(requestId, 'PLUGIN_UI_UNAVAILABLE', 'Host capability request failed')
        })
      return
    }
    if (windowPresent(method)) {
      void handleWindowRequest(method, params)
        .then((result) => {
          if (!active || !pending.has(requestId)) return
          clearTimeout(timeout)
          pending.delete(requestId)
          if (result.success)
            send({
              ...base,
              type: 'response',
              requestId,
              ok: true,
              result: (result.data ?? null) as JsonValue
            })
          else errorReply(requestId, result.code, result.error)
        })
        .catch(() => {
          if (!active || !pending.has(requestId)) return
          clearTimeout(timeout)
          pending.delete(requestId)
          errorReply(requestId, 'PLUGIN_UI_UNAVAILABLE', 'Window request failed')
        })
      return
    }
    void api
      .requestWeb({ sessionId: session.sessionId, requestId, method, params })
      .then((result) => {
        if (!active || !pending.has(requestId)) return
        clearTimeout(timeout)
        pending.delete(requestId)
        if (result.success)
          send({ ...base, type: 'response', requestId, ok: true, result: result.data })
        else errorReply(requestId, result.code, result.error)
      })
      .catch(() => {
        if (!active || !pending.has(requestId)) return
        clearTimeout(timeout)
        pending.delete(requestId)
        errorReply(requestId, 'PLUGIN_UI_UNAVAILABLE', 'Host request failed')
      })
  }
  /**
   * Arm (or re-arm) the single handshake deadline. Every callback re-checks
   * `ready` so a stale timer can never revoke a plugin that has already
   * rendered — the race that produced "loaded but shows failure".
   */
  const armHandshakeTimer = (delayMs: number): void => {
    clearTimeout(handshakeTimer)
    handshakeTimer = setTimeout(() => {
      if (!active || ready) return
      invalidate('PLUGIN_UI_HANDSHAKE_TIMEOUT')
    }, delayMs)
  }
  const notifyIframeLoaded = (): void => {
    if (!active || ready) return
    armHandshakeTimer(HANDSHAKE_AFTER_LOAD_MS)
  }
  // The document has not loaded yet: allow the full download budget.
  armHandshakeTimer(IFRAME_DOWNLOAD_BUDGET_MS)
  const stopTheme = observeTheme((theme) => event('themeChanged', theme as unknown as JsonValue))
  function dispose(): void {
    active = false
    window.removeEventListener('message', listener)
    clearTimeout(handshakeTimer)
    clearTimeout(pollTimer)
    stopTheme()
    hostController.dispose()
    for (const timer of pending.values()) clearTimeout(timer)
    pending.clear()
    seen.clear()
  }
  window.addEventListener('message', listener)
  const setActive = (next: boolean): void => {
    if (!active || next === polling) return
    polling = next
    if (next) {
      // Resume at once instead of waiting out a poll interval, but never start
      // a second concurrent read: an in-flight one will schedule the next tick
      // itself now that `polling` is true again.
      if (ready && !pollInFlight) {
        clearTimeout(pollTimer)
        pollTimer = undefined
        void poll()
      }
      return
    }
    clearTimeout(pollTimer)
    pollTimer = undefined
  }
  return Object.assign(dispose, { setActive, notifyIframeLoaded })
}
