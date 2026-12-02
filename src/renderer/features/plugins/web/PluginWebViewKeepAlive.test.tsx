import type { PluginInfo } from '@shared/types/plugin.types'
import { act, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { usePluginsStore } from '@/stores/plugins-store'
import { PluginViewPage } from '../PluginViewPage'
import {
  PluginWebViewKeepAliveLayer,
  PluginWebViewKeepAliveProvider,
  parsePluginViewRoute,
  reconcileKeptPluginWebViews,
  useHasActiveKeptPluginWebView
} from './PluginWebViewKeepAlive'

const mountCounts = new Map<string, number>()
const unmountCounts = new Map<string, number>()

vi.mock('../PluginViewPanel', () => ({
  PluginViewPanel: ({ pluginId, viewId }: { pluginId: string; viewId: string }) => {
    const id = `${pluginId}/${viewId}`
    useEffect(() => {
      mountCounts.set(id, (mountCounts.get(id) ?? 0) + 1)
      return () => {
        unmountCounts.set(id, (unmountCounts.get(id) ?? 0) + 1)
      }
    }, [id])
    return <div data-testid={`kept-panel-${id}`}>{id}</div>
  }
}))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

function makeWebPlugin(
  id: string,
  viewId: string,
  overrides: Partial<PluginInfo> = {},
  kind: 'web' | 'panel' = 'web'
): PluginInfo {
  return {
    id,
    desiredEnabled: true,
    state: 'active',
    generation: 'gen-1',
    sha256: 'a'.repeat(64),
    lastError: null,
    manifest: {
      schemaVersion: 1,
      id,
      name: id,
      version: '0.1.0',
      abi: { min: 1, max: 1 },
      services: { provides: [], requires: [] },
      contributes: {
        commands: [],
        configuration: { title: '', properties: {} },
        views: [
          kind === 'web'
            ? {
                id: viewId,
                title: `${id}:${viewId}`,
                kind: 'web',
                entry: 'index.html',
                location: 'sidebar'
              }
            : { id: viewId, title: `${id}:${viewId}`, location: 'panel' }
        ]
      }
    },
    ...overrides
  }
}

function Harness({
  onNavigateReady,
  maxEntries = 3
}: {
  onNavigateReady: (nav: (path: string) => void) => void
  maxEntries?: number
}) {
  const navigate = useNavigate()
  useEffect(() => {
    onNavigateReady((path) => navigate(path))
  }, [navigate, onNavigateReady])

  return (
    <PluginWebViewKeepAliveProvider maxEntries={maxEntries}>
      <HarnessBody />
    </PluginWebViewKeepAliveProvider>
  )
}

function HarnessBody() {
  const active = useHasActiveKeptPluginWebView()
  return (
    <div>
      <PluginWebViewKeepAliveLayer />
      <div data-testid="outlet-wrapper" className={active ? 'hidden' : 'block'}>
        <Routes>
          <Route path="/" element={<div>home</div>} />
          <Route path="/plugins" element={<div>plugins list</div>} />
          <Route path="/plugins/:pluginId/views/:viewId" element={<PluginViewPage />} />
        </Routes>
      </div>
    </div>
  )
}

describe('PluginWebViewKeepAlive', () => {
  beforeEach(() => {
    mountCounts.clear()
    unmountCounts.clear()
    usePluginsStore.setState({ plugins: [], connected: true })
  })

  it('parses encoded plugin view routes and ignores unrelated paths', () => {
    expect(parsePluginViewRoute('/plugins/org.qincode.board/views/qin-board')).toEqual({
      pluginId: 'org.qincode.board',
      viewId: 'qin-board'
    })
    expect(parsePluginViewRoute('/plugins')).toBeNull()
    expect(parsePluginViewRoute('/')).toBeNull()
  })

  it('keeps a web plugin view mounted across route switches and reuses it without remounting', () => {
    usePluginsStore.setState({
      connected: true,
      plugins: [makeWebPlugin('org.qincode.board', 'qin-board')]
    })
    let go: (path: string) => void = () => {}
    const { container } = render(
      <MemoryRouter initialEntries={['/plugins/org.qincode.board/views/qin-board']}>
        <Harness onNavigateReady={(fn) => (go = fn)} />
      </MemoryRouter>
    )
    const slot = (): Element | null =>
      container.querySelector('[data-plugin-webview-slot="org.qincode.board/qin-board"]')

    expect(screen.getAllByTestId('kept-panel-org.qincode.board/qin-board')).toHaveLength(1)
    expect(mountCounts.get('org.qincode.board/qin-board')).toBe(1)
    expect(slot()?.getAttribute('data-plugin-webview-active')).toBe('true')
    expect(screen.getByTestId('outlet-wrapper')).toHaveClass('hidden')

    act(() => go('/'))
    expect(screen.getByTestId('outlet-wrapper')).toHaveClass('block')
    expect(screen.getByText('home')).toBeInTheDocument()
    expect(screen.getByTestId('kept-panel-org.qincode.board/qin-board')).toBeInTheDocument()
    // Still mounted, but foregrounded nowhere: its bridge must stop polling.
    expect(slot()?.getAttribute('data-plugin-webview-active')).toBe('false')
    expect(unmountCounts.get('org.qincode.board/qin-board') ?? 0).toBe(0)

    act(() => go('/plugins/org.qincode.board/views/qin-board'))
    expect(mountCounts.get('org.qincode.board/qin-board')).toBe(1)
    expect(slot()?.getAttribute('data-plugin-webview-active')).toBe('true')
    expect(unmountCounts.get('org.qincode.board/qin-board') ?? 0).toBe(0)
    expect(screen.getByTestId('outlet-wrapper')).toHaveClass('hidden')
  })

  it('evicts cached views on plugin disable, generation reload, disconnect, and LRU overflow', () => {
    const p1 = makeWebPlugin('p1', 'v1', { generation: 'g1' })
    const p2 = makeWebPlugin('p2', 'v2', { generation: 'g1' })
    const p3 = makeWebPlugin('p3', 'v3', { generation: 'g1' })
    const p4 = makeWebPlugin('p4', 'v4', { generation: 'g1' })
    const all = [p1, p2, p3, p4]

    let kept = reconcileKeptPluginWebViews([], all, true, { pluginId: 'p1', viewId: 'v1' }, 3)
    kept = reconcileKeptPluginWebViews(kept, all, true, { pluginId: 'p2', viewId: 'v2' }, 3)
    kept = reconcileKeptPluginWebViews(kept, all, true, { pluginId: 'p3', viewId: 'v3' }, 3)
    kept = reconcileKeptPluginWebViews(kept, all, true, { pluginId: 'p4', viewId: 'v4' }, 3)
    expect(kept.map((item) => item.pluginId)).toEqual(['p4', 'p3', 'p2'])

    // Reloading p3 bumps generation -> stale p3 entry evicted while inactive.
    const reloaded = [p1, p2, { ...p3, generation: 'g2' }, p4]
    kept = reconcileKeptPluginWebViews(kept, reloaded, true, null, 3)
    expect(kept.map((item) => item.pluginId)).toEqual(['p4', 'p2'])

    // Disabling p2 evicts it immediately.
    const disabled = [p1, { ...p2, desiredEnabled: false, state: 'disabled' as const }, p3, p4]
    kept = reconcileKeptPluginWebViews(kept, disabled, true, null, 3)
    expect(kept.map((item) => item.pluginId)).toEqual(['p4'])

    // Plugin Core disconnect clears all warm views.
    kept = reconcileKeptPluginWebViews(kept, disabled, false, null, 3)
    expect(kept).toEqual([])
  })
})
