import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useContext, useEffect } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetTerminalCanvasStore, useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Terminal } from '@/types/project'
import type { SpatialMember } from '@/types/spatial-canvas'
import type { LeafNode } from '@/types/workspace.types'
import { PaneRenderer } from '../PaneRenderer'
import { SpatialContext } from './SpatialContext'
import type { SpatialHostConfig } from './spatial-host'
import { TerminalCanvas, TerminalLayoutSwitch, withPaneSeeds } from './TerminalCanvas'

const probe = vi.hoisted(() => ({
  mount: vi.fn(),
  unmount: vi.fn(),
  render: vi.fn(),
  add: vi.fn(),
  close: vi.fn(),
  read: vi.fn(),
  write: vi.fn()
}))
vi.mock('@/lib/persistence-api', () => ({
  persistenceApi: { read: probe.read, write: probe.write }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/hooks/use-command-history', () => ({ useAddCommand: () => vi.fn() }))
vi.mock('@/hooks/use-pane-dnd', () => ({
  usePaneDnd: () => ({ isDragging: false, previewTarget: null })
}))
vi.mock('../WorkspaceTabBar', () => ({ WorkspaceTabBar: () => <div>tabs</div> }))
vi.mock('@/components/editor/EditorPanel', () => ({ EditorPanel: () => <div>editor</div> }))
vi.mock('@/components/terminal/ConnectedTerminal', () => ({
  ConnectedTerminal: ({
    storeTerminalId: id,
    isVisible,
    canvasPreview
  }: {
    storeTerminalId: string
    isVisible: boolean
    canvasPreview: boolean
  }) => {
    probe.render(id)
    useEffect(() => {
      probe.mount(id)
      return () => {
        probe.unmount(id)
      }
    }, [id])
    return <textarea aria-label={id} data-live={isVisible} data-preview={canvasPreview} />
  }
}))

const state = useTerminalCanvasStore.getState
const workspace = useWorkspaceStore.getState
const term = (id: string, projectId = 'p1'): Terminal => ({
  id,
  projectId,
  name: id,
  shell: 'bash',
  ptyId: `pty-${id}`
})
function pane(id: string, ...ids: string[]): LeafNode {
  return {
    id,
    type: 'leaf',
    activeTabId: `term-${ids[0]}`,
    tabs: ids.map((terminalId) => ({ type: 'terminal', terminalId, id: `term-${terminalId}` }))
  }
}
function Host({ scope = 'p1' }: { scope?: string }) {
  const root = useWorkspaceStore((s) => s.root)
  return (
    <MemoryRouter>
      <TerminalLayoutSwitch />
      <TerminalCanvas scope={scope} root={root} onAdd={probe.add}>
        <PaneRenderer node={root} onCloseTerminal={probe.close} />
      </TerminalCanvas>
    </MemoryRouter>
  )
}

function mode(value: string) {
  fireEvent.click(document.querySelector(`[data-canvas-mode="${value}"]`)!)
}
function card(id: string) {
  return document.querySelector<HTMLElement>(`[data-canvas-id="${id}"]`)!
}

beforeEach(() => {
  vi.clearAllMocks()
  resetTerminalCanvasStore()
  probe.read.mockResolvedValue({ success: false, code: 'KEY_NOT_FOUND' })
  probe.write.mockResolvedValue({ success: true })
  useTerminalStore.setState({
    terminals: [term('a'), term('b', 'p2'), term('c'), term('outside')],
    activeTerminalId: 'a',
    recentTerminalIds: ['a']
  })
  useWorkspaceStore.setState({
    root: {
      type: 'split',
      id: 'group',
      direction: 'horizontal',
      sizes: [50, 50],
      children: [pane('left', 'a', 'b'), pane('right', 'c')]
    },
    activePaneId: 'left',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  })
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('SpatialContext', () => {
  it('is true inside the global spatial host and false outside it', () => {
    function Probe() {
      return <div data-spatial-context={String(useContext(SpatialContext))} />
    }
    const config = {
      projects: [],
      onActivate: vi.fn(),
      onCreate: vi.fn(),
      onOpenProject: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      renderProjects: () => null,
      onArrange: vi.fn()
    }
    const root = useWorkspaceStore.getState().root
    const spatial = render(
      <MemoryRouter>
        <TerminalCanvas scope="p1" root={root} onAdd={probe.add} spatial={config}>
          <Probe />
        </TerminalCanvas>
      </MemoryRouter>
    )
    expect(spatial.container.querySelector('[data-spatial-context]')).toHaveAttribute(
      'data-spatial-context',
      'true'
    )
    spatial.unmount()
    const split = render(
      <MemoryRouter>
        <TerminalCanvas scope="p1" root={root} onAdd={probe.add}>
          <Probe />
        </TerminalCanvas>
      </MemoryRouter>
    )
    expect(split.container.querySelector('[data-spatial-context]')).toHaveAttribute(
      'data-spatial-context',
      'false'
    )
  })
})

describe('spatial focus', () => {
  function SpatialHost({ config }: { config: SpatialHostConfig }) {
    const root = useWorkspaceStore((s) => s.root)
    return (
      <MemoryRouter>
        <TerminalCanvas scope="p1" root={root} onAdd={probe.add} spatial={config}>
          <PaneRenderer node={root} onCloseTerminal={probe.close} />
        </TerminalCanvas>
      </MemoryRouter>
    )
  }

  it('centers the camera on a card that opens while the global canvas is enabled', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 1000, 800)
    )
    const config: SpatialHostConfig = {
      projects: [],
      onActivate: vi.fn(),
      onCreate: vi.fn(),
      onOpenProject: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      renderProjects: () => null,
      onArrange: vi.fn()
    }
    render(<SpatialHost config={config} />)
    act(() => {
      useTerminalCanvasStore.setState({
        scope: 'p1',
        mode: 'canvas',
        camera: { x: 0, y: 0, zoom: 0.5 },
        frames: { a: { x: 100, y: 100, width: 400, height: 300, z: 1 } }
      })
    })
    expect(state().camera).toEqual({ x: 0, y: 0, zoom: 0.5 })
    // The file card exists before its tab is opened; opening the tab focuses it.
    act(() =>
      useTerminalCanvasStore.setState({
        frames: {
          ...state().frames,
          'widget:edit-/x.md': { x: 2000, y: 2000, width: 600, height: 400, z: 2 }
        }
      })
    )
    expect(state().camera).toEqual({ x: 0, y: 0, zoom: 0.5 })
    act(() => workspace().addEditorTab('/x.md'))
    expect(state().camera).toEqual({ x: -650, y: -728, zoom: 0.5 })
  })
})

describe('withPaneSeeds', () => {
  it('uses the measured pane size, keeps an explicit seed, and falls back to the viewport', () => {
    const element = document.createElement('div')
    const pane = document.createElement('div')
    pane.dataset.paneId = 'left'
    element.append(pane)
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 700))
    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 600))
    const slots = new Map([['a', 'left']])
    const explicit = { x: 0, y: 0, width: 500, height: 300, z: 0 }
    const members = [
      { id: 'a', projectId: 'p1', canvasId: 'card-a', kind: 'terminal' },
      { id: 'b', projectId: 'p1', canvasId: 'card-b', kind: 'terminal', seed: explicit },
      { id: 'c', projectId: 'p2', canvasId: 'card-c', kind: 'terminal' }
    ] as SpatialMember[]

    const seeded = withPaneSeeds(element, true, slots, members)
    expect(seeded[0].seed).toEqual({ x: 0, y: 0, width: 640, height: 600, z: 0 })
    expect(seeded[1].seed).toBe(explicit)
    expect(seeded[2].seed).toEqual({ x: 0, y: 0, width: 1000, height: 644, z: 0 })
    expect(withPaneSeeds(element, false, slots, members)).toBe(members)
  })
})

describe('TerminalCanvas with real split panels', () => {
  it('seeds from the latest split, preserves renderer instances and skips re-rendering during pan', async () => {
    const view = render(<Host />)
    const b = await screen.findByLabelText('b')
    const right = view.container.querySelector('[data-pane-id="right"]')!
    vi.spyOn(right, 'getBoundingClientRect').mockReturnValue(new DOMRect(450, 10, 420, 320))
    mode('canvas')
    expect(state().scope).toBe('p1')
    expect(Object.keys(state().frames)).toEqual(['a', 'b', 'c'])
    expect(card('c').style.transform).toBe('translate(450px, 10px) scale(1)')
    expect(card('b').closest('[data-panel]')?.getAttribute('data-panel-id')).toBe('left')
    expect(card('b').querySelector('[data-canvas-resize]')).toBeTruthy()
    expect(card('b').querySelector('[data-canvas-drag]')).toBeTruthy()
    expect(b.dataset.preview).toBe('true')
    expect(document.querySelectorAll('[data-live=true]')).toHaveLength(1)
    const before = probe.render.mock.calls.length
    for (let i = 0; i < 10; i++) act(() => state().setCamera({ x: i, y: 12, zoom: 1 }))
    expect(card('c').style.transform).toBe('translate(459px, 22px) scale(1)')
    expect(probe.render).toHaveBeenCalledTimes(before)
    for (let i = 0; i < 5; i++) {
      mode('split')
      mode('canvas')
    }
    expect(state().camera).toEqual({ x: 9, y: 12, zoom: 1 })
    mode('split')
    expect(card('b')).toBeNull()
    expect(screen.getByLabelText('b')).toBe(b)
    expect(probe.mount).toHaveBeenCalledTimes(3)
    expect(probe.unmount).not.toHaveBeenCalled()
    view.unmount()
    expect(probe.unmount).toHaveBeenCalledTimes(3)
    expect(state().scope).toBeNull()
    expect(state().frames).toEqual({})
  })

  it('persists legacy ids and explicit cross-project identities, never PTY ids or unrelated records', async () => {
    const restored = { ...term('b', 'p2'), canvasId: 'saved-card' }
    useTerminalStore.setState({ terminals: [term('a'), restored, term('c'), term('outside')] })
    const view = render(<Host />)
    await screen.findByLabelText('b')
    mode('canvas')
    const { a, b, c } = state().frames
    view.unmount()
    expect(probe.write).toHaveBeenCalledWith(
      'terminal-canvas/p1',
      expect.objectContaining({
        frames: { a, 'saved-card': b, c }
      })
    )
  })

  it('isolates overview input, activates the original tab at 1:1 and routes close to its owner', async () => {
    render(<Host />)
    const b = await screen.findByLabelText('b')
    mode('canvas')
    act(() => state().setCamera({ x: 12, y: 10, zoom: 0.35 }))
    expect(document.querySelectorAll('[data-live=true]')).toHaveLength(0)
    expect(card('b').querySelector<HTMLElement>('[data-canvas-body]')?.inert).toBe(true)
    fireEvent.click(card('b').querySelector('[data-canvas-focus]')!)
    expect(state().camera.zoom).toBe(1)
    expect(useTerminalStore.getState().activeTerminalId).toBe('b')
    expect(b.dataset.live).toBe('true')
    expect(fireEvent.wheel(b, { deltaY: 1 })).toBe(true)
    expect(fireEvent.keyDown(b, { key: 'Process', isComposing: true })).toBe(true)
    fireEvent.mouseDown(screen.getByLabelText('c'))
    expect(workspace().activePaneId).toBe('right')
    expect(b.dataset.preview).toBe('true')
    fireEvent.click(card('b').querySelector('button')!)
    expect(probe.close).toHaveBeenCalledWith('b', 'term-b')
    act(() => workspace().closeTab('left', 'term-b'))
    expect(card('b')).toBeNull()
    expect(state().frames.b).toBeUndefined()
    expect(probe.unmount).toHaveBeenCalledTimes(1)
  })

  it('allows adding a terminal in an empty canvas and returns to split on last close', async () => {
    useWorkspaceStore.setState({ root: { ...pane('left'), activeTabId: null } })
    render(<Host />)
    await act(async () => {})
    mode('canvas')
    fireEvent.click(screen.getByRole('toolbar').querySelector('button')!)
    expect(probe.add).toHaveBeenCalledWith('left')
    act(() => workspace().addTerminalTab('a'))
    expect(card('a')).toBeTruthy()
    act(() => workspace().closeTab('left', 'term-a'))
    expect(card('a')).toBeNull()
    expect(state().mode).toBe('split')
  })

  it('returns to split for editor activation and fullscreen and releases the old project on scope changes', async () => {
    const view = render(<Host />)
    await screen.findByLabelText('a')
    mode('canvas')
    act(() => workspace().addEditorTab('/x.ts'))
    expect(state().mode).toBe('split')
    act(() => workspace().setActiveTab('left', 'term-a'))
    mode('canvas')
    act(() => workspace().togglePaneFullscreen('left'))
    expect(state().mode).toBe('split')
    act(() => workspace().togglePaneFullscreen('left'))
    view.rerender(<Host scope="p2" />)
    await waitFor(() => expect(state().scope).toBe('p2'))
    expect(state().frames).toEqual({})
    expect(probe.read).toHaveBeenCalledTimes(2)
  })
})
