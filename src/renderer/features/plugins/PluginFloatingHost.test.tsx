import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginFloatingHost, parsePluginFloatingParams } from './PluginFloatingHost'

const listenMock = vi.hoisted(() => vi.fn())
const invokeMock = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => listenMock(...args)
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args)
}))

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => true
}))

vi.mock('@/lib/log-api', () => ({
  logFrontendError: vi.fn()
}))

const PLUGIN_ID = 'org.qincode.board'
const VIEW_ID = 'qin-board'
const BOOT_ID = '44444444-4444-4444-8444-444444444444'
const GENERATION = '22222222-2222-4222-8222-222222222222'
const SESSION_ID = '33333333-3333-4333-8333-333333333333'
const NONCE = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const FLOATING_HASH = `#/plugin-floating?pluginId=${PLUGIN_ID}&viewId=${VIEW_ID}&generation=${GENERATION}&entry=${encodeURIComponent('index.html?view=pet')}`

describe('PluginFloatingHost end-to-end host-event ACL, iframe rendering and cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.location.hash = FLOATING_HASH
  })

  afterEach(() => {
    cleanup()
    window.location.hash = ''
  })

  it('listens to lifecycle events via Tauri event ACL, establishes sandboxed se-plugin iframe, completes handshake render, and cleans up on unmount', async () => {
    const unlistenByEvent = new Map<string, ReturnType<typeof vi.fn>>()
    listenMock.mockImplementation(async (eventName: string) => {
      const unlisten = vi.fn()
      unlistenByEvent.set(eventName, unlisten)
      return unlisten
    })
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'plugin_web_open') {
        return {
          success: true,
          data: {
            bootId: BOOT_ID,
            sessionId: SESSION_ID,
            nonce: NONCE,
            pluginId: PLUGIN_ID,
            viewId: VIEW_ID,
            generation: GENERATION,
            entry: 'ui/index.html',
            packageDigest: 'a'.repeat(64),
            allow: ['commands', 'view.dispatch'],
            shimVersion: 1,
            url: `se-plugin://localhost/${PLUGIN_ID}/${GENERATION}/${SESSION_ID}/ui/index.html`
          }
        }
      }
      if (command === 'plugin_web_close') {
        return { success: true, data: { closed: true } }
      }
      return { success: true, data: {} }
    })

    const { container, unmount } = render(<PluginFloatingHost />)

    // Verify exact minimal Tauri event listeners requested by the floating host shell.
    await waitFor(() => {
      expect(listenMock).toHaveBeenCalledWith('plugins:connection_changed', expect.any(Function))
      expect(listenMock).toHaveBeenCalledWith('plugins:changed', expect.any(Function))
    })

    // Host shell opens the plugin web session with exact route parameters.
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('plugin_web_open', {
        payload: {
          id: PLUGIN_ID,
          viewId: VIEW_ID,
          generation: GENERATION
        }
      })
    })

    // Verify sandboxed se-plugin:// iframe mounts with ?view=pet and NO allow-same-origin.
    const iframe = await waitFor(() => {
      const el = container.querySelector('iframe')
      expect(el).not.toBeNull()
      return el as HTMLIFrameElement
    })
    const src = iframe.getAttribute('src') ?? ''
    expect(
      src.startsWith(
        `se-plugin://localhost/${PLUGIN_ID}/${GENERATION}/${SESSION_ID}/ui/index.html?view=pet#`
      )
    ).toBe(true)
    expect(src).toContain(`sessionId=${SESSION_ID}`)
    expect(src).toContain('desktopWindow=1')
    const sandbox = iframe.getAttribute('sandbox') ?? ''
    expect(sandbox).toContain('allow-scripts')
    expect(sandbox).not.toContain('allow-same-origin')

    // Complete se-plugin-ui ready handshake to verify actual rendered visibility.
    const postMessage = vi.fn()
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: { postMessage }
    })
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          origin: 'null',
          data: JSON.stringify({
            channel: 'se-plugin-ui',
            version: 1,
            sessionId: SESSION_ID,
            nonce: NONCE,
            type: 'ready'
          })
        })
      )
    })
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(expect.stringContaining('"type":"welcome"'), '*')
    })
    expect(iframe.className).toContain('bg-transparent')

    // Bridge forwards window.startDragging / getPosition / setPosition bound strictly to session.pluginId,
    // ignoring any plugin-forged pluginId and rejecting non-numeric position inputs.
    const sendRpc = (requestId: string, method: string, params: Record<string, unknown>): void => {
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            origin: 'null',
            data: JSON.stringify({
              channel: 'se-plugin-ui',
              version: 1,
              sessionId: SESSION_ID,
              nonce: NONCE,
              type: 'request',
              requestId,
              method,
              params
            })
          })
        )
      })
    }

    sendRpc('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'window.startDragging', {
      pluginId: 'org.evil.spoof'
    })
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('plugin_window_start_dragging', {
        payload: { pluginId: PLUGIN_ID }
      })
    })

    sendRpc('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'window.getPosition', {
      pluginId: 'org.evil.spoof'
    })
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('plugin_window_get_position', {
        payload: { pluginId: PLUGIN_ID }
      })
    })

    sendRpc('cccccccccccccccccccccccccccccccc', 'window.setPosition', {
      pluginId: 'org.evil.spoof',
      x: 200,
      y: 160
    })
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('plugin_window_set_position', {
        payload: { pluginId: PLUGIN_ID, x: 200, y: 160 }
      })
    })

    sendRpc('dddddddddddddddddddddddddddddddd', 'window.setPosition', { x: 'bad', y: 160 })
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        expect.stringContaining('"code":"PLUGIN_INVALID_REQUEST"'),
        '*'
      )
    })

    // Unmount must unlisten both events (requiring core:event:allow-unlisten) and close web session.
    unmount()
    expect(unlistenByEvent.get('plugins:connection_changed')).toHaveBeenCalledTimes(1)
    expect(unlistenByEvent.get('plugins:changed')).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith('plugin_web_close', {
      payload: { sessionId: SESSION_ID }
    })
  })

  it('reproduces ACL denial: never opens web session or renders iframe when plugin:event|listen is blocked', async () => {
    listenMock.mockRejectedValue(new Error('Command plugin:event|listen not allowed by ACL'))

    const { container, unmount } = render(<PluginFloatingHost />)

    await waitFor(() => {
      expect(listenMock).toHaveBeenCalledWith('plugins:connection_changed', expect.any(Function))
      expect(listenMock).toHaveBeenCalledWith('plugins:changed', expect.any(Function))
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Opening the native window alone does NOT render the pet iframe when event listen ACL is missing.
    expect(invokeMock).not.toHaveBeenCalledWith('plugin_web_open', expect.anything())
    expect(container.querySelector('iframe')).toBeNull()

    unmount()
  })

  it('parses optional windowId from hash query and exposes it on the floating host shell', () => {
    expect(parsePluginFloatingParams(FLOATING_HASH)).toEqual({
      pluginId: PLUGIN_ID,
      viewId: VIEW_ID,
      generation: GENERATION,
      entry: 'index.html?view=pet'
    })

    const namedHash = `${FLOATING_HASH}&windowId=bubble`
    expect(parsePluginFloatingParams(namedHash)).toEqual({
      pluginId: PLUGIN_ID,
      viewId: VIEW_ID,
      generation: GENERATION,
      entry: 'index.html?view=pet',
      id: 'bubble'
    })

    listenMock.mockResolvedValue(vi.fn())
    invokeMock.mockResolvedValue({ success: false, error: 'noop' })
    window.location.hash = namedHash
    const { container, unmount } = render(<PluginFloatingHost />)
    expect(container.firstElementChild?.getAttribute('data-window-id')).toBe('bubble')
    unmount()
  })
})
