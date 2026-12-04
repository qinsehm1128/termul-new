import type { PluginInfo } from '@shared/types/plugin.types'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePluginsStore } from '@/stores/plugins-store'
import { liteResources } from './i18n'
import { LiteRoutes } from './PluginsLiteApp'

vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/features/plugins/PluginViewPage', () => ({
  PluginViewPage: () => <div data-testid="plugin-view-page" />
}))

const plugin: PluginInfo = {
  id: 'org.qincode.board',
  desiredEnabled: true,
  state: 'active',
  generation: 'g1',
  configRevision: 1,
  sha256: 'a'.repeat(64),
  lastError: null,
  manifest: {
    schemaVersion: 1,
    id: 'org.qincode.board',
    name: 'Qin Board',
    version: '1.0.0',
    abi: { min: 1, max: 1 },
    services: { provides: [], requires: [] },
    contributes: {
      commands: [],
      configuration: { title: '', properties: {} },
      views: [{ id: 'qin-board', title: 'Qin Board', location: 'panel' }]
    }
  }
}

function renderAt(path: string): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <LiteRoutes />
    </MemoryRouter>
  )
}

beforeEach(() => {
  usePluginsStore.setState({
    plugins: [plugin],
    connected: true,
    loading: false,
    busy: null,
    error: null
  })
})
afterEach(cleanup)

describe('plugins lite entry', () => {
  it('renders the plugin list on /plugins', () => {
    renderAt('/plugins')
    expect(screen.queryByTestId('plugin-view-page')).not.toBeInTheDocument()
    expect(screen.getByText('Qin Board')).toBeInTheDocument()
  })

  it('lazy-loads the plugin view host on a view route', async () => {
    renderAt('/plugins/org.qincode.board/views/qin-board')
    await waitFor(() => expect(screen.getByTestId('plugin-view-page')).toBeInTheDocument())
  })

  it('sends any other route back to the plugin list', () => {
    renderAt('/terminal')
    expect(screen.queryByTestId('plugin-view-page')).not.toBeInTheDocument()
    expect(screen.getByText('Qin Board')).toBeInTheDocument()
  })

  it('ships only the namespaces the plugin surface renders', () => {
    for (const bundle of Object.values(liteResources)) {
      expect(Object.keys(bundle).sort()).toEqual(['common', 'plugins'])
    }
  })
})
