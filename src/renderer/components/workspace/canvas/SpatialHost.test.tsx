import { act, fireEvent, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectStore } from '@/stores/project-store'
import { resetTerminalCanvasStore, useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceManifestSyncStore } from '@/stores/workspace-manifest-sync-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Terminal } from '@/types/project'
import type { SpatialMember, SpatialProject } from '@/types/spatial-canvas'
import type { LeafNode } from '@/types/workspace.types'
import { PaneRenderer } from '../PaneRenderer'
import { TerminalCanvas, TerminalLayoutSwitch } from './TerminalCanvas'

const probe = vi.hoisted(() => ({
  live: new Set<string>(),
  duplicate: vi.fn(),
  write: vi.fn(),
  unsafeMount: vi.fn(),
  activate: vi.fn(),
  create: vi.fn(),
  close: vi.fn()
}))
vi.mock('@/lib/persistence-api', () => ({
  persistenceApi: {
    read: async () => ({ success: false, code: 'KEY_NOT_FOUND' }),
    write: probe.write
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/hooks/use-command-history', () => ({ useAddCommand: () => vi.fn() }))
vi.mock('@/hooks/use-pane-dnd', () => ({
  usePaneDnd: () => ({ isDragging: false, previewTarget: null })
}))
vi.mock('../WorkspaceTabBar', () => ({ WorkspaceTabBar: () => null }))
vi.mock('@/features/agent-session/agents/AgentLauncher', () => ({
  AgentLauncher: () => <div>launcher</div>
}))
vi.mock('@/components/browser/BrowserPanel', () => ({ BrowserPanel: () => <div>browser</div> }))
vi.mock('@/components/git/GitHistoryPanel', () => ({ GitHistoryPanel: () => <div>history</div> }))
vi.mock('@/components/editor/EditorPanel', () => ({ EditorPanel: () => <div>editor</div> }))
vi.mock('@/components/terminal/ConnectedTerminal', () => ({
  ConnectedTerminal: ({
    terminalId: pty,
    storeTerminalId: id,
    autoSpawn,
    canvasPreview
  }: {
    terminalId: string
    storeTerminalId: string
    autoSpawn: boolean
    canvasPreview: boolean
  }) => {
    useEffect(() => {
      if (!pty || autoSpawn !== false) probe.unsafeMount(id)
      if (probe.live.has(pty)) probe.duplicate(pty)
      probe.live.add(pty)
      return () => {
        probe.live.delete(pty)
      }
    }, [id, pty, autoSpawn])
    return <textarea aria-label={id} data-preview={canvasPreview} />
  }
}))

const canvas = useTerminalCanvasStore.getState
const workspace = useWorkspaceStore.getState
const projects = [
  { id: 'p1', name: 'Root' },
  { id: 'p2', name: 'Nested' },
  { id: 'empty', name: 'Empty' }
]
// The production spatial store is injected by WorkspaceLayout. Use the existing
// store with a single persistent scope so real cards and gestures run here too.
const connect = vi.fn((_scope: string, _projects: SpatialProject[], members: SpatialMember[]) => {
  canvas().connect('global', members)
})
const disconnect = vi.fn(() => canvas().disconnect())
const spatial = {
  projects,
  connect,
  disconnect,
  onActivate: probe.activate,
  onCreate: probe.create,
  onCloseTerminal: probe.close,
  onArrange: vi.fn(),
  onOpenProject: vi.fn(),
  renderProjects: () => <div data-testid="projects" />
}
function Host({ scope = 'p1' }: { scope?: string }) {
  const root = useWorkspaceStore((s) => s.root)
  return (
    <MemoryRouter>
      <TerminalLayoutSwitch />
      <TerminalCanvas scope={scope} root={root} spatial={spatial} onAdd={vi.fn()}>
        <PaneRenderer node={root} />
      </TerminalCanvas>
    </MemoryRouter>
  )
}
function term(id: string, projectId: string, overrides?: Partial<Terminal>): Terminal {
  return { id, name: id, shell: 'sh', projectId, ptyId: `pty-${id}`, ...overrides }
}
function pane(id?: string): LeafNode {
  return {
    type: 'leaf',
    id: 'leaf',
    activeTabId: id ? `term-${id}` : null,
    tabs: id ? [{ type: 'terminal', id: `term-${id}`, terminalId: id }] : []
  }
}
const last = () => connect.mock.calls.at(-1)!
function mode(value: string) {
  fireEvent.click(document.querySelector(`[data-canvas-mode="${value}"]`)!)
}
function card(id: string) {
  return document.querySelector<HTMLElement>(`[data-canvas-id="${id}"]`)!
}

beforeEach(() => {
  vi.clearAllMocks()
  resetTerminalCanvasStore()
  probe.write.mockResolvedValue({ success: true })
  useProjectStore.setState({
    projects: [
      { id: 'p1', name: 'Root', path: '/code', color: 'blue' },
      { id: 'p2', name: 'Nested', path: '/code/sub', color: 'red' }
    ]
  })
  useWorkspaceManifestSyncStore.setState({
    restoredWorkspaceScope: null,
    manifestRestoreInProgressByProject: {}
  })
  useTerminalStore.setState({
    terminals: [term('a', 'p1'), term('b', 'p2')],
    activeTerminalId: 'a',
    recentTerminalIds: ['a']
  })
  useWorkspaceStore.setState({
    root: pane('a'),
    activePaneId: 'leaf',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  expect(probe.unsafeMount).not.toHaveBeenCalled()
  expect(probe.duplicate).not.toHaveBeenCalled()
})

describe('global spatial canvas host', () => {
  it('mounts only open project PTYs once, including referenced projects, and cleans up without closing sessions', async () => {
    useTerminalStore.setState({
      terminals: [
        term('alias', 'p2', { ptyId: 'pty-a' }),
        term('a', 'p1'),
        term('b', 'p2'),
        term('c', 'p3', { kind: 'agent' }),
        term('hidden', 'p2', { isHidden: true }),
        term('closed', 'p2', { viewState: 'hidden' }),
        term('session', 'p2', { conversationId: 'session' }),
        term('quick', 'p2', { quickTerminalId: 'quick' }),
        term('ssh', 'ssh-remote'),
        term('pending', 'p2', { ptyId: undefined }),
        term('dead', 'p2', { healthStatus: 'exited' })
      ]
    })
    const view = render(<Host />)
    const a = await screen.findByLabelText('a')
    expect(screen.queryByLabelText('b')).toBeNull()
    mode('canvas')
    const b = await screen.findByLabelText('b')
    expect(await screen.findByLabelText('c')).toBeTruthy()
    expect(b.dataset.preview).toBe('true')
    expect(last()[1].map((p) => p.id)).toEqual(['p1', 'p2', 'empty', 'p3'])
    expect(last()[2].map((m) => [m.id, m.kind, m.projectId])).toEqual([
      ['a', 'terminal', 'p1'],
      ['b', 'terminal', 'p2'],
      ['c', 'agent', 'p3']
    ])
    expect(screen.getAllByRole('textbox', { hidden: true })).toHaveLength(3)
    expect(document.querySelector('[data-canvas-content]')?.firstElementChild).toBe(
      screen.getByTestId('projects')
    )
    fireEvent.click(card('b').querySelector('button')!)
    expect(probe.close).toHaveBeenCalledWith('b', 'term-b')
    mode('split')
    expect(screen.getByLabelText('a')).toBe(a)
    expect(probe.live).toEqual(new Set(['pty-a']))
    mode('canvas')
    expect(screen.getByLabelText('a')).toBe(a)
    view.unmount()
    expect(probe.live.size).toBe(0)
    expect(disconnect).toHaveBeenCalledTimes(1)
    expect(canvas().scope).toBeNull()
    expect(useTerminalStore.getState().terminals).toHaveLength(11)
  })

  it('activates an external PTY on its destination tree after restore, keeping the camera and process', async () => {
    const view = render(<Host />)
    await screen.findByLabelText('a')
    mode('canvas')
    await screen.findByLabelText('b')
    const camera = { x: 70, y: 90, zoom: 0.27 }
    act(() => canvas().setCamera(camera))
    const title = card('b').querySelector('[data-canvas-drag]')!
    fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 20, clientY: 20 })
    fireEvent.pointerUp(title, { button: 0, pointerId: 1, clientX: 20, clientY: 20 })
    expect(probe.activate).toHaveBeenCalledWith('p2')
    expect(useTerminalStore.getState().activeTerminalId).toBe('b')
    expect(workspace().root).toEqual(pane('a'))
    act(() => useWorkspaceManifestSyncStore.setState({ restoredWorkspaceScope: 'p1' }))
    view.rerender(<Host scope="p2" />)
    expect(last()[0]).toBe('p1')
    expect(canvas().mode).toBe('canvas')
    act(() => {
      useWorkspaceStore.setState({ root: pane() })
      useWorkspaceManifestSyncStore.setState({ restoredWorkspaceScope: 'p2' })
    })
    expect(workspace().getActiveTab()).toEqual({ type: 'terminal', id: 'term-b', terminalId: 'b' })
    expect(screen.getAllByLabelText('b')).toHaveLength(1)
    expect(screen.getByLabelText('a').dataset.preview).toBe('true')
    expect(canvas().camera).toEqual(camera)
    expect(last()[0]).toBe('p2')
    expect(disconnect).not.toHaveBeenCalled()
    view.unmount()
    expect(probe.live.size).toBe(0)
  })

  it('keeps file, browser and Git cards on canvas with stable path-free keys and longest owner match', async () => {
    const view = render(<Host />)
    await screen.findByLabelText('a')
    mode('canvas')
    act(() => canvas().setCamera({ x: 12, y: 14, zoom: 0.25 }))
    act(() => workspace().addBrowserTab('web'))
    act(() =>
      workspace().addTabToPane('leaf', {
        type: 'git-history',
        id: 'git-/code/submarine',
        cwd: '/code/submarine'
      })
    )
    await act(async () => workspace().addEditorTab('/code/sub/private.ts'))
    expect(canvas().mode).toBe('canvas')
    expect(canvas().camera.zoom).toBe(0.25)
    expect(
      last()[2]
        .slice(-3)
        .map((entry) => [entry.id, entry.projectId, entry.kind])
    ).toEqual([
      ['widget:browser-web', 'p1', 'browser'],
      ['widget:git-/code/submarine', 'p1', 'git-history'],
      ['widget:edit-/code/sub/private.ts', 'p2', 'file']
    ])
    const keys = last()[2].map((entry) => entry.canvasId)
    expect(keys.join()).not.toContain('/code')
    view.rerender(<Host scope="p2" />)
    expect(last()[2].map((entry) => entry.canvasId)).toEqual(keys)
    expect(last()[2].find((entry) => entry.kind === 'browser')?.projectId).toBe('p1')
    expect(canvas().mode).toBe('canvas')
    view.unmount()
    expect(JSON.stringify(probe.write.mock.calls)).not.toContain('/code')
  })

  it('suspends for fullscreen and launcher without changing mode and retains an empty workspace', async () => {
    render(<Host />)
    const a = await screen.findByLabelText('a')
    mode('canvas')
    for (const key of ['fullscreenPaneId', 'agentLauncherPaneId']) {
      act(() => useWorkspaceStore.setState({ [key]: 'leaf' }))
      expect(card('a')).toBeNull()
      expect(canvas().mode).toBe('canvas')
      act(() => useWorkspaceStore.setState({ [key]: null }))
      expect(card('a')).toBeTruthy()
      expect(screen.getByLabelText('a')).toBe(a)
    }
    act(() => {
      useTerminalStore.setState({ terminals: [] })
      useWorkspaceStore.setState({ root: pane() })
    })
    expect(last()[2]).toEqual([])
    expect(last()[1]).toHaveLength(3)
    expect(canvas().mode).toBe('canvas')
    fireEvent.click(screen.getByRole('toolbar').querySelector('button')!)
    expect(probe.create).toHaveBeenCalledWith('p1', 'terminal')
  })
})
