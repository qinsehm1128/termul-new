import type { PluginConnectionChanged, PluginEvent } from '@shared/types/plugin.types'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginWebViewActiveContext } from './active-context'
import { PLUGIN_WEB_SANDBOX, PluginWebView } from './PluginWebView'
import { webSession } from './test-fixtures'

const api = vi.hoisted(() => ({
  openWebSession: vi.fn(),
  closeWebSession: vi.fn(),
  onChanged: vi.fn(),
  onConnectionChanged: vi.fn(),
  readWebSession: vi.fn(),
  requestWeb: vi.fn()
}))
vi.mock('../plugin-api', () => ({ pluginApi: api }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
const embedded = vi.hoisted(() => ({ current: false }))
vi.mock('@/lib/remote-access-credential', () => ({ isEmbeddedPluginHost: () => embedded.current }))
const tauri = vi.hoisted(() => ({ current: false }))
vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => tauri.current }))
let connectionChanged: (event: PluginConnectionChanged) => void
let changed: (event: PluginEvent) => void
const props = {
  pluginId: webSession.pluginId,
  viewId: webSession.viewId,
  title: 'Plugin dashboard',
  generation: webSession.generation,
  available: true
}
beforeEach(() => {
  vi.clearAllMocks()
  embedded.current = false
  tauri.current = false
  api.openWebSession.mockImplementation(async (request: { generation: string }) => ({
    success: true,
    data: { ...webSession, generation: request.generation }
  }))
  api.closeWebSession.mockResolvedValue({ success: true, data: { closed: true } })
  api.readWebSession.mockResolvedValue({
    success: true,
    data: { sequence: 0, resyncRequired: false, events: [] }
  })
  api.onChanged.mockImplementation((handler) => {
    changed = handler
    return vi.fn()
  })
  api.onConnectionChanged.mockImplementation((handler) => {
    connectionChanged = handler
    return vi.fn()
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
function frame(): HTMLIFrameElement {
  return screen.getByTitle(props.title, { selector: 'iframe' }) as HTMLIFrameElement
}
function handshake(target: HTMLIFrameElement = frame()): void {
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: target.contentWindow,
        origin: 'null',
        data: JSON.stringify({
          channel: 'se-plugin-ui',
          version: 1,
          sessionId: webSession.sessionId,
          nonce: webSession.nonce,
          type: 'ready'
        })
      })
    )
  })
}

describe('PluginWebView lifecycle and isolation', () => {
  it('waits for lifecycle listener readiness and aborts opens when disconnected during setup', async () => {
    let release!: () => void
    const ready = new Promise<void>((done) => {
      release = done
    })
    api.onConnectionChanged.mockImplementationOnce((handler) => {
      connectionChanged = handler
      return Object.assign(vi.fn(), { ready })
    })
    render(<PluginWebView {...props} />)
    await act(async () => {})
    expect(api.openWebSession).not.toHaveBeenCalled()
    act(() => connectionChanged({ state: 'disconnected' } as PluginConnectionChanged))
    await act(async () => {
      release()
    })
    expect(api.openWebSession).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('web.revoked')
  })

  it('re-handshakes the same session after a WebKit document reload instead of revoking', async () => {
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    const target = frame()
    const post = vi
      .spyOn(target.contentWindow as Window, 'postMessage')
      .mockImplementation(() => {})
    fireEvent.load(target)
    handshake(target)
    expect(post.mock.calls.map(([data]) => JSON.parse(data as string))).toContainEqual(
      expect.objectContaining({ type: 'welcome' })
    )
    post.mockClear()
    // iOS restores the WebContent process: the same document loads again.
    fireEvent.load(target)
    expect(api.closeWebSession).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // The restored document completes a fresh handshake on the same capability.
    handshake(target)
    expect(post.mock.calls.map(([data]) => JSON.parse(data as string))).toContainEqual(
      expect.objectContaining({ type: 'welcome' })
    )
  })

  it('silently reopens an expired session and only revokes after the retry budget', async () => {
    let opened = 0
    api.openWebSession.mockImplementation(async (request: { generation: string }) => {
      opened += 1
      return {
        success: true,
        data: {
          ...webSession,
          generation: request.generation,
          url: `${webSession.url}?v=${opened}`
        }
      }
    })
    const expired = { success: false, code: 'PLUGIN_UI_SESSION_EXPIRED', error: 'expired' }
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame().src).toContain('v=1'))

    await act(async () => {})
    api.readWebSession.mockResolvedValueOnce(expired)
    handshake()
    await waitFor(() => expect(api.openWebSession).toHaveBeenCalledTimes(2))
    expect(api.closeWebSession).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await waitFor(() => expect(frame().src).toContain('v=2'))

    await act(async () => {})
    api.readWebSession.mockResolvedValueOnce(expired)
    handshake()
    await waitFor(() => expect(api.openWebSession).toHaveBeenCalledTimes(3))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await waitFor(() => expect(frame().src).toContain('v=3'))

    await act(async () => {})
    api.readWebSession.mockResolvedValueOnce(expired)
    handshake()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('web.revoked'))
    expect(api.openWebSession).toHaveBeenCalledTimes(3)
  })

  it('forwards app resume to the active plugin frame', async () => {
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    const post = vi
      .spyOn(frame().contentWindow as Window, 'postMessage')
      .mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new Event('se:app-resume'))
    })
    expect(post).toHaveBeenCalledWith({ type: 'se:app-resume' }, '*')
    post.mockClear()
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'))
    })
    expect(post).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible')
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'))
    })
    expect(post).toHaveBeenCalledWith({ type: 'se:app-resume' }, '*')
  })

  it('uses the exact opaque sandbox, session URL and host-owned title/trust/reload chrome', async () => {
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    expect(frame()).toHaveAttribute('sandbox', PLUGIN_WEB_SANDBOX)
    expect(frame().getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(frame()).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(frame().src).toContain(webSession.url)
    expect(new URLSearchParams(new URL(frame().src).hash.slice(1)).get('nonce')).toBe(
      webSession.nonce
    )
    expect(screen.getByRole('heading')).toHaveTextContent(props.title)
    expect(screen.getByText('web.trust')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'web.reload' })).toBeEnabled()
    expect(screen.getByRole('status')).toHaveTextContent('web.loading')
    expect(api.openWebSession).toHaveBeenCalledWith({
      id: props.pluginId,
      viewId: props.viewId,
      generation: props.generation
    })
  })

  it('closes on generation change and unmount, dropping late-generation replies', async () => {
    const view = render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    view.rerender(<PluginWebView {...props} generation="33333333-3333-4333-8333-333333333333" />)
    await waitFor(() => expect(api.openWebSession).toHaveBeenCalledTimes(2))
    expect(api.closeWebSession).toHaveBeenCalledWith({ sessionId: webSession.sessionId })
    view.unmount()
    expect(api.closeWebSession).toHaveBeenCalledTimes(2)
  })

  it('closes an in-flight open resolved after unmount or disconnect', async () => {
    let resolve!: (value: unknown) => void
    api.openWebSession.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      })
    )
    const view = render(<PluginWebView {...props} />)
    await waitFor(() => expect(api.openWebSession).toHaveBeenCalledOnce())
    view.unmount()
    await act(async () => {
      resolve({ success: true, data: webSession })
    })
    expect(api.closeWebSession).toHaveBeenCalledOnce()
    api.closeWebSession.mockClear()
    api.openWebSession.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      })
    )
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(api.openWebSession).toHaveBeenCalledTimes(2))
    act(() => connectionChanged({ state: 'disconnected' } as PluginConnectionChanged))
    await act(async () => {
      resolve({ success: true, data: webSession })
    })
    expect(api.closeWebSession).toHaveBeenCalledOnce()
    expect(screen.queryByTitle(props.title, { selector: 'iframe' })).not.toBeInTheDocument()
  })

  it('revokes the bridge and frame when native authority changes or disconnects', async () => {
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    act(() => changed({ type: 'registry_changed', revision: 2 } as PluginEvent))
    expect(api.closeWebSession).toHaveBeenCalledOnce()
    expect(screen.getByRole('alert')).toHaveTextContent('web.revoked')
    expect(screen.queryByTitle(props.title, { selector: 'iframe' })).not.toBeInTheDocument()
  })

  it('sends theme changes after handshake without changing frame source', async () => {
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    const target = frame()
    const src = target.src
    const post = vi
      .spyOn(target.contentWindow as Window, 'postMessage')
      .mockImplementation(() => {})
    act(() =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: target.contentWindow,
          origin: 'null',
          data: JSON.stringify({
            channel: 'se-plugin-ui',
            version: 1,
            sessionId: webSession.sessionId,
            nonce: webSession.nonce,
            type: 'ready'
          })
        })
      )
    )
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    await act(async () => {
      document.documentElement.classList.add('dark')
    })
    expect(post.mock.calls.map(([data]) => JSON.parse(data as string))).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: 'themeChanged',
        payload: expect.objectContaining({ appearance: 'dark' })
      })
    )
    expect(target.src).toBe(src)
    expect(api.openWebSession).toHaveBeenCalledOnce()
    document.documentElement.classList.remove('dark')
  })

  it('reload closes the previous capability and opens a fresh session', async () => {
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'web.reload' }))
    await waitFor(() => expect(api.openWebSession).toHaveBeenCalledTimes(2))
    expect(api.closeWebSession).toHaveBeenCalledOnce()
  })

  it('renders crashed/revoked/open error without mounting an iframe', async () => {
    const view = render(<PluginWebView {...props} available={false} crashed />)
    expect(screen.getByRole('alert')).toHaveTextContent('web.crashed')
    expect(api.openWebSession).not.toHaveBeenCalled()
    view.rerender(<PluginWebView {...props} available={false} />)
    expect(screen.getByRole('alert')).toHaveTextContent('web.revoked')
    api.openWebSession.mockResolvedValueOnce({
      success: false,
      code: 'PLUGIN_NOT_SUPPORTED',
      error: 'Unavailable'
    })
    view.rerender(<PluginWebView {...props} />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('web.error'))
    expect(screen.queryByTitle(props.title, { selector: 'iframe' })).not.toBeInTheDocument()
  })

  it('pauses background polling for an inactive keep-alive view', async () => {
    const view = render(
      <PluginWebViewActiveContext.Provider value={false}>
        <PluginWebView {...props} />
      </PluginWebViewActiveContext.Provider>
    )
    await waitFor(() => expect(frame()).toBeInTheDocument())
    const post = vi
      .spyOn(frame().contentWindow as Window, 'postMessage')
      .mockImplementation(() => {})
    handshake()
    await act(async () => {})
    // The handshake completes, but an off-screen view must not poll the core.
    expect(post.mock.calls.map(([data]) => JSON.parse(data as string))).toContainEqual(
      expect.objectContaining({ type: 'welcome' })
    )
    expect(api.readWebSession).not.toHaveBeenCalled()

    view.rerender(
      <PluginWebViewActiveContext.Provider value>
        <PluginWebView {...props} />
      </PluginWebViewActiveContext.Provider>
    )
    await waitFor(() => expect(api.readWebSession).toHaveBeenCalled())
  })

  it('renders only the plugin surface when embedded in the iOS plugin screen', async () => {
    embedded.current = true
    render(<PluginWebView {...props} backControl={<a href="/plugins">back</a>} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
    expect(screen.queryByText('web.trust')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'back' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'web.reload' })).not.toBeInTheDocument()
    expect(screen.getByTitle(props.title, { selector: 'iframe' })).toBeInTheDocument()
  })

  it('marks the capability fragment as embedded only inside the iOS plugin screen', async () => {
    embedded.current = true
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    expect(new URLSearchParams(new URL(frame().src).hash.slice(1)).get('embedded')).toBe('1')
    cleanup()
    embedded.current = false
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    expect(new URLSearchParams(new URL(frame().src).hash.slice(1)).has('embedded')).toBe(false)
  })

  it('keeps a rendered plugin mounted through transient connection drops', async () => {
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    const target = frame()
    handshake(target)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    // A relay/Wi-Fi flap must not close the session or paint an error overlay.
    act(() => connectionChanged({ state: 'reconnecting' } as unknown as PluginConnectionChanged))
    expect(api.closeWebSession).not.toHaveBeenCalled()
    expect(frame()).toBeInTheDocument()
    act(() => connectionChanged({ state: 'disconnected' } as PluginConnectionChanged))
    expect(api.closeWebSession).not.toHaveBeenCalled()
    expect(frame()).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    act(() => connectionChanged({ state: 'connected' } as PluginConnectionChanged))
    expect(api.closeWebSession).not.toHaveBeenCalled()
    expect(frame()).toBeInTheDocument()
  })

  it('offers an in-place reload when an embedded view fails to open', async () => {
    embedded.current = true
    api.openWebSession.mockResolvedValueOnce({
      success: false,
      code: 'PLUGIN_NOT_SUPPORTED',
      error: 'Unavailable'
    })
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('web.error'))
    fireEvent.click(screen.getByRole('button', { name: 'web.reload' }))
    await waitFor(() => expect(api.openWebSession).toHaveBeenCalledTimes(2))
  })

  it('resolves an entry override against ui/ while keeping its query and capability fragment', async () => {
    render(<PluginWebView {...props} entryOverride="index.html?view=pet" />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    const src = new URL(frame().src)
    expect(src.pathname).toBe(new URL(webSession.url).pathname)
    expect(src.search).toBe('?view=pet')
    const fragment = new URLSearchParams(src.hash.slice(1))
    expect(fragment.get('sessionId')).toBe(webSession.sessionId)
    expect(fragment.get('nonce')).toBe(webSession.nonce)
  })

  it('advertises the desktop floating-window capability only in the Tauri host', async () => {
    tauri.current = true
    const first = render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    expect(new URLSearchParams(new URL(frame().src).hash.slice(1)).get('desktopWindow')).toBe('1')
    first.unmount()
    tauri.current = false
    render(<PluginWebView {...props} />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    expect(new URLSearchParams(new URL(frame().src).hash.slice(1)).has('desktopWindow')).toBe(false)
  })

  it('renders only a transparent iframe in floating mode', async () => {
    render(<PluginWebView {...props} floatingMode />)
    await waitFor(() => expect(frame()).toBeInTheDocument())
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
    expect(screen.queryByText('web.trust')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'web.reload' })).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(frame().className).toContain('bg-transparent')
    expect(frame().parentElement?.className).toContain('bg-transparent')
  })
})
