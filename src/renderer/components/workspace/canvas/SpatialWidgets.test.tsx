import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetTerminalCanvasStore, useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import type { WorkspaceTab } from '@/stores/workspace-store'
import type { CanvasFrame } from '@/types/terminal-canvas'
import type { LeafNode } from '@/types/workspace.types'
import { PaneContent } from '../PaneContent'
import { SpatialContext } from './SpatialContext'
import { widgetId } from './spatial-widget'

/**
 * The real PaneContent owns the non-terminal tabs. Inside the project-container
 * canvas (SpatialContext) each of them is an in-place widget: the same element
 * as the split-pane wrapper, carrying the canvas id `widgetId(tab)` directly
 * under the pane's `[data-canvas-shell]`, placed in world coordinates like the
 * terminal cards, with the real host still mounted inside — never a summary.
 */

type PaneProps = ComponentProps<typeof PaneContent>

const probe = vi.hoisted(() => ({
  editor: vi.fn(),
  browser: vi.fn(),
  git: vi.fn(),
  gitHistory: vi.fn(),
  agentChat: vi.fn(),
  closeFileIfIdle: vi.fn(),
  browserRemoveTab: vi.fn(),
  browserGetTab: vi.fn(),
  clearAnnotationsForTab: vi.fn(),
  setActiveTab: vi.fn(),
  setActivePane: vi.fn(),
  closeTab: vi.fn(),
  removeTab: vi.fn(),
  activePaneId: 'pane-other',
  root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null as string | null },
  renders: [] as string[]
}))

vi.mock('@/lib/persistence-api', () => ({
  persistenceApi: {
    read: vi.fn(async () => ({ success: false, code: 'KEY_NOT_FOUND' })),
    write: vi.fn()
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/hooks/use-command-history', () => ({ useAddCommand: () => vi.fn() }))
vi.mock('@/hooks/use-mobile-web-shell', () => ({ useMobileWebShell: () => false }))
vi.mock('@/hooks/use-pane-dnd', () => ({
  usePaneDnd: () => ({ isDragging: false, previewTarget: null })
}))

vi.mock('@/components/editor/EditorPanel', () => ({ EditorPanel: probe.editor }))
vi.mock('@/components/browser/BrowserPanel', () => ({ BrowserPanel: probe.browser }))
vi.mock('@/components/git/GitPanel', () => ({ GitPanel: probe.git }))
vi.mock('@/components/git/GitHistoryPanel', () => ({ GitHistoryPanel: probe.gitHistory }))
vi.mock('@/features/agent-session/chat/AgentChatPanel', () => ({ AgentChatPanel: probe.agentChat }))
vi.mock('@/components/workspace/WorkspaceTabBar', () => ({
  WorkspaceTabBar: () => <div data-testid="tabbar-stub" />
}))
vi.mock('@/components/workspace/DropZoneOverlay', () => ({ DropZoneOverlay: () => null }))
vi.mock('@/features/agent-session/agents/AgentLauncher', () => ({ AgentLauncher: () => null }))
vi.mock('@/features/agent-session/agents/AgentIcon', () => ({ AgentIcon: () => null }))

vi.mock('@/stores/project-store', () => ({
  useProjectStore: vi.fn((selector: (s: { activeProjectId: string }) => unknown) =>
    selector({ activeProjectId: 'proj-1' })
  )
}))
vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: vi.fn((selector: (s: { terminals: never[] }) => unknown) =>
    selector({ terminals: [] })
  ),
  useTerminalActions: vi.fn(() => ({ setTerminalPtyId: vi.fn() }))
}))
vi.mock('@/stores/editor-store', () => ({
  useEditorStore: Object.assign(vi.fn(), {
    getState: () => ({ closeFileIfIdle: probe.closeFileIfIdle })
  })
}))
vi.mock('@/stores/browser-session-store', () => ({
  useBrowserSessionStore: Object.assign(
    vi.fn((selector: (s: { getTab: () => unknown }) => unknown) =>
      selector({ getTab: probe.browserGetTab })
    ),
    { getState: () => ({ removeTab: probe.browserRemoveTab }) }
  )
}))
vi.mock('@/stores/annotation-store', () => ({
  useAnnotationStore: Object.assign(vi.fn(), {
    getState: () => ({ clearAnnotationsForTab: probe.clearAnnotationsForTab })
  })
}))
vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: Object.assign(
    vi.fn((selector: (s: Record<string, unknown>) => unknown) =>
      selector({
        root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
        activePaneId: probe.activePaneId,
        fullscreenPaneId: null,
        agentLauncherPaneId: null,
        setActivePane: probe.setActivePane
      })
    ),
    { getState: () => probe }
  ),
  findPaneById: vi.fn(),
  getAllLeafPanes: () => [],
  retireTerminalRecord: vi.fn()
}))

import { findPaneById } from '@/stores/workspace-store'

// The real tree lookup drives the "already active" guard; only the actions are probes.
vi.mocked(findPaneById).mockImplementation((root, id) => (root.id === id ? root : null))

const FRAME: CanvasFrame = { x: 100, y: 50, width: 640, height: 400, z: 3 }
const CAMERA = { x: 300, y: 120, zoom: 0.75 }

const editorPane: LeafNode = {
  type: 'leaf',
  id: 'pane-1',
  activeTabId: 'tab-editor',
  tabs: [
    { type: 'editor', id: 'tab-editor', filePath: '/project/foo.ts' },
    { type: 'editor', id: 'tab-editor-2', filePath: '/project/bar.ts' }
  ]
}

const widgetPane: LeafNode = {
  type: 'leaf',
  id: 'pane-1',
  activeTabId: 'tab-editor',
  tabs: [
    { type: 'editor', id: 'tab-editor', filePath: '/project/foo.ts' },
    { type: 'browser', id: 'tab-browser', browserTabId: 'bt-1' },
    { type: 'git', id: 'tab-git', cwd: '/project' },
    { type: 'git-history', id: 'tab-git-history', cwd: '/project' },
    { type: 'agent-chat', id: 'tab-agent', sessionId: 'session-1' }
  ]
}

/** What the host does when it registers the pane's widgets as canvas members. */
function place(tabs: WorkspaceTab[]): void {
  useTerminalCanvasStore.setState({
    scope: 'proj-1',
    mode: 'canvas',
    camera: { ...CAMERA },
    selected: [],
    frames: Object.fromEntries(tabs.map((tab) => [widgetId(tab), { ...FRAME }]))
  })
}

function tree(pane: LeafNode, spatial: boolean, props: Partial<PaneProps> = {}) {
  return (
    <MemoryRouter>
      <SpatialContext.Provider value={spatial}>
        <PaneContent pane={pane} {...props} />
      </SpatialContext.Provider>
    </MemoryRouter>
  )
}

function renderSpatial(pane: LeafNode, props: Partial<PaneProps> = {}) {
  place(pane.tabs)
  const view = render(tree(pane, true, props))
  return { ...view, toSplit: () => view.rerender(tree(pane, false, props)) }
}

function card(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-canvas-id="${id}"]`)
  expect(element, `canvas card ${id}`).not.toBeNull()
  return element!
}

function closeButton(id: string): HTMLElement {
  const button = card(id).querySelector<HTMLElement>('[data-canvas-drag] button')
  expect(button, `close button of ${id}`).not.toBeNull()
  return button!
}

describe('widgetId', () => {
  it('keeps the terminal id for terminals and namespaces every other tab', () => {
    expect(widgetId({ type: 'terminal', id: 'term-1', terminalId: 'tty-1' })).toBe('tty-1')
    expect(widgetId({ type: 'editor', id: 'edit-/a.ts', filePath: '/a.ts' })).toBe(
      'widget:edit-/a.ts'
    )
    expect(widgetId({ type: 'agent-chat', id: 'chat-1', conversationId: 'c-1' })).toBe(
      'widget:chat-1'
    )
  })
})

describe('SpatialWidgets — non-terminal tabs on the project-container canvas', () => {
  beforeEach(() => {
    probe.activePaneId = 'pane-other'
    probe.root = { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null }
    probe.renders.length = 0
    probe.closeFileIfIdle.mockReset().mockReturnValue(true)
    probe.browserGetTab.mockReset().mockReturnValue(undefined)
    // The actions mirror what the real store publishes, so a repeated press on
    // the same widget is recognised as "already active".
    probe.setActiveTab.mockImplementation((paneId: string, tabId: string) => {
      probe.root = { ...probe.root, id: paneId, activeTabId: tabId }
    })
    probe.setActivePane.mockImplementation((paneId: string) => {
      probe.activePaneId = paneId
    })
    probe.editor.mockImplementation(
      ({ filePath, isVisible }: { filePath: string; isVisible: boolean }) => {
        probe.renders.push(`editor:${filePath}`)
        return (
          <div
            data-testid={`editor-${filePath}`}
            data-visible={String(isVisible)}
            data-filepath={filePath}
          />
        )
      }
    )
    const host =
      (testId: string) =>
      ({ isVisible }: { isVisible: boolean }) => {
        probe.renders.push(testId)
        return <div data-testid={testId} data-visible={String(isVisible)} />
      }
    probe.browser.mockImplementation(host('browser-stub'))
    probe.git.mockImplementation(host('git-stub'))
    probe.gitHistory.mockImplementation(host('git-history-stub'))
    probe.agentChat.mockImplementation(host('agent-chat-stub'))
  })

  afterEach(() => {
    act(() => resetTerminalCanvasStore())
    vi.clearAllMocks()
  })

  it('renders every non-terminal tab as an in-place widget with its real host', async () => {
    renderSpatial(widgetPane)

    expect(await screen.findByTestId('editor-/project/foo.ts')).toHaveAttribute(
      'data-visible',
      'true'
    )
    for (const testId of ['browser-stub', 'git-stub', 'git-history-stub', 'agent-chat-stub']) {
      expect(await screen.findByTestId(testId)).toHaveAttribute('data-visible', 'true')
    }

    for (const tab of widgetPane.tabs) {
      const id = widgetId(tab)
      const element = card(id)
      // A direct child of the pane's shell, addressed exactly like a terminal card.
      expect(element.parentElement?.hasAttribute('data-canvas-shell')).toBe(true)
      expect(element.getAttribute('data-canvas-widget')).toBe(tab.type)
      // Title drag + bottom-right resize are what the viewport gestures recognise.
      expect(element.querySelector('[data-canvas-drag]')).toBeTruthy()
      expect(element.querySelector('[data-canvas-resize]')).toBeTruthy()
      // Never a summary: no preview state, the real host sits in the body.
      expect(element.hasAttribute('data-canvas-preview')).toBe(false)
      expect(element.querySelector('[data-canvas-body]')?.hasAttribute('inert')).toBe(false)
      // World coordinates: translate(camera + frame * zoom) scale(zoom), size from the frame.
      expect(element.style.transform).toBe('translate(375px, 157.5px) scale(0.75)')
      expect(element.style.width).toBe('640px')
      expect(element.style.height).toBe('400px')
      expect(element.style.zIndex).toBe('3')
    }
    expect(document.querySelectorAll('[data-canvas-id]')).toHaveLength(widgetPane.tabs.length)
  })

  it('keeps the split-pane behaviour outside the canvas', async () => {
    render(tree(widgetPane, false))

    const editor = await screen.findByTestId('editor-/project/foo.ts')
    expect(editor).toHaveAttribute('data-visible', 'true')
    expect(editor.closest('[data-canvas-id]')).toBeNull()
    expect(document.querySelector('[data-canvas-id]')).toBeNull()

    const shell = (testId: string) =>
      screen.getByTestId(testId).closest('[data-canvas-body]')!.parentElement!
    expect(shell('editor-/project/foo.ts')).toHaveClass('w-full', 'h-full')
    expect(shell('editor-/project/foo.ts')).not.toHaveClass('invisible')
    expect(screen.getByTestId('browser-stub')).toHaveAttribute('data-visible', 'false')
    expect(shell('browser-stub')).toHaveClass('invisible', 'pointer-events-none')
  })

  it('keeps the real host mounted when the canvas turns on, so drafts survive', async () => {
    probe.activePaneId = 'pane-1'
    const view = render(tree(editorPane, false))
    const active = await screen.findByTestId('editor-/project/foo.ts')
    const idle = screen.getByTestId('editor-/project/bar.ts')
    expect(idle).toHaveAttribute('data-visible', 'false')
    expect(document.querySelector('[data-canvas-id]')).toBeNull()

    act(() => place(editorPane.tabs))
    view.rerender(tree(editorPane, true))

    // Same DOM nodes: React kept the hosts, nothing was rebuilt or re-parented.
    expect(screen.getByTestId('editor-/project/foo.ts')).toBe(active)
    expect(screen.getByTestId('editor-/project/bar.ts')).toBe(idle)
    expect(card('widget:tab-editor').querySelector('[data-canvas-body]')?.contains(active)).toBe(
      true
    )
    expect(card('widget:tab-editor-2').querySelector('[data-canvas-body]')?.contains(idle)).toBe(
      true
    )
    // Every widget is now visible in place, not only the active split tab.
    expect(idle).toHaveAttribute('data-visible', 'true')
    expect(card('widget:tab-editor')).toHaveClass('ring-2', 'ring-primary')
    expect(card('widget:tab-editor-2')).not.toHaveClass('ring-2')

    // And back to split: still the same hosts.
    view.rerender(tree(editorPane, false))
    expect(screen.getByTestId('editor-/project/foo.ts')).toBe(active)
    expect(screen.getByTestId('editor-/project/bar.ts')).toBe(idle)
    expect(idle).toHaveAttribute('data-visible', 'false')
  })

  it('follows world coordinates on pan, zoom and resize without reconciling the host', async () => {
    renderSpatial(editorPane)
    await screen.findByTestId('editor-/project/foo.ts')
    const element = card('widget:tab-editor')
    const renders = probe.renders.length

    act(() => useTerminalCanvasStore.getState().setCamera({ x: 400, y: 120, zoom: 0.75 }))
    expect(element.style.transform).toBe('translate(475px, 157.5px) scale(0.75)')
    expect(probe.renders.length).toBe(renders)
    expect(element.hasAttribute('data-native-scale')).toBe(false)

    act(() => useTerminalCanvasStore.getState().setCamera({ x: 400, y: 120, zoom: 1 }))
    expect(element.style.transform).toBe('translate(500px, 170px) scale(1)')
    expect(element.hasAttribute('data-native-scale')).toBe(true)

    // What the bottom-right handle writes through the gesture module.
    act(() =>
      useTerminalCanvasStore.getState().updateFrames({ 'widget:tab-editor': { width: 800 } })
    )
    expect(element.style.width).toBe('800px')
    expect(screen.getByTestId('editor-/project/foo.ts')).toHaveAttribute('data-visible', 'true')
  })

  it('activates the tab on a single click without touching zoom, mode or focus', async () => {
    renderSpatial(widgetPane)
    await screen.findByTestId('browser-stub')
    const before = useTerminalCanvasStore.getState()
    const element = card('widget:tab-browser')
    const body = element.querySelector('[data-canvas-body]')!

    // Not prevented and not stopped: the press keeps reaching the host so the
    // editor/webview/form control receives its native focus.
    expect(fireEvent.pointerDown(body)).toBe(true)
    expect(fireEvent.mouseDown(body)).toBe(true)
    expect(probe.setActiveTab).toHaveBeenCalledTimes(1)
    expect(probe.setActiveTab).toHaveBeenCalledWith('pane-1', 'tab-browser')
    expect(probe.setActivePane).toHaveBeenCalledWith('pane-1')

    const after = useTerminalCanvasStore.getState()
    expect(after.camera).toEqual(before.camera)
    expect(after.mode).toBe('canvas')
    expect(after.frames).toBe(before.frames)
    expect(after.selected).toEqual(before.selected)

    // Pressing the title activates too — except on its close button.
    probe.root = { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null }
    probe.activePaneId = 'pane-other'
    probe.setActiveTab.mockClear()
    fireEvent.pointerDown(element.querySelector('[data-canvas-drag] span')!)
    expect(probe.setActiveTab).toHaveBeenCalledWith('pane-1', 'tab-browser')
    probe.setActiveTab.mockClear()
    fireEvent.pointerDown(closeButton('widget:tab-browser'))
    expect(probe.setActiveTab).not.toHaveBeenCalled()
  })

  it('is a no-op to click the widget that is already the active tab', async () => {
    probe.activePaneId = 'pane-1'
    probe.root = { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: 'tab-editor' }
    renderSpatial(widgetPane)
    await screen.findByTestId('editor-/project/foo.ts')

    fireEvent.pointerDown(card('widget:tab-editor').querySelector('[data-canvas-body]')!)
    expect(probe.setActiveTab).not.toHaveBeenCalled()
    expect(probe.setActivePane).not.toHaveBeenCalled()
  })

  it('closes through the existing tab paths: host veto, dirty guard, session release', async () => {
    const onCloseEditorTab = vi.fn()
    const first = renderSpatial(widgetPane, { onCloseEditorTab })
    await screen.findByTestId('editor-/project/foo.ts')

    // The host owns the editor close (it asks about dirty drafts itself).
    fireEvent.click(closeButton('widget:tab-editor'))
    expect(onCloseEditorTab).toHaveBeenCalledWith('/project/foo.ts')
    expect(probe.closeFileIfIdle).not.toHaveBeenCalled()
    expect(probe.closeTab).not.toHaveBeenCalled()
    // Pressing close did not activate the tab on the way.
    expect(probe.setActiveTab).not.toHaveBeenCalled()
    first.unmount()

    renderSpatial(widgetPane)
    await screen.findByTestId('editor-/project/foo.ts')

    // Without a host handler: a busy or dirty file is left alone, an idle one closes.
    probe.closeFileIfIdle.mockReturnValueOnce(false)
    fireEvent.click(closeButton('widget:tab-editor'))
    expect(probe.closeFileIfIdle).toHaveBeenCalledWith('/project/foo.ts')
    expect(probe.closeTab).not.toHaveBeenCalled()
    fireEvent.click(closeButton('widget:tab-editor'))
    expect(probe.closeTab).toHaveBeenCalledWith('pane-1', 'tab-editor')

    // Browser releases its session and annotations before the tab goes.
    fireEvent.click(closeButton('widget:tab-browser'))
    expect(probe.browserRemoveTab).toHaveBeenCalledWith('bt-1')
    expect(probe.clearAnnotationsForTab).toHaveBeenCalledWith('bt-1')
    expect(probe.closeTab).toHaveBeenCalledWith('pane-1', 'tab-browser')

    fireEvent.click(closeButton('widget:tab-git'))
    expect(probe.removeTab).toHaveBeenCalledWith('tab-git')
    fireEvent.click(closeButton('widget:tab-git-history'))
    expect(probe.removeTab).toHaveBeenCalledWith('tab-git-history')
    fireEvent.click(closeButton('widget:tab-agent'))
    expect(probe.closeTab).toHaveBeenCalledWith('pane-1', 'tab-agent')
  })

  it('keeps a widget mounted but invisible until the host places its frame', async () => {
    // The canvas host is up (SpatialContext) but has not registered this pane's
    // widgets as canvas members yet.
    render(tree(widgetPane, true))

    const editor = await screen.findByTestId('editor-/project/foo.ts')
    const element = card('widget:tab-editor')
    expect(editor).toHaveAttribute('data-visible', 'false')
    expect(element).toHaveClass('invisible')
    expect(element.style.transform).toBe('')

    // The host registers the member late through the real store path: connect
    // with a seed, then enter the canvas. The same host node is placed.
    let ready: Promise<void> | undefined
    act(() => {
      ready = useTerminalCanvasStore.getState().connect('proj-1', [
        {
          id: 'widget:tab-editor',
          canvasId: 'widget:tab-editor',
          projectId: 'proj-1',
          seed: FRAME
        }
      ])
      useTerminalCanvasStore.getState().setMode('canvas')
    })
    await act(async () => {
      await ready
    })

    expect(useTerminalCanvasStore.getState().frames['widget:tab-editor']).toMatchObject({
      x: FRAME.x,
      y: FRAME.y,
      width: FRAME.width,
      height: FRAME.height
    })
    expect(screen.getByTestId('editor-/project/foo.ts')).toBe(editor)
    expect(element).not.toHaveClass('invisible')
    expect(element.style.width).toBe('640px')
    expect(element.style.transform).toBe('translate(100px, 50px) scale(1)')
    expect(editor).toHaveAttribute('data-visible', 'true')
    // Members the host has not registered stay mounted and hidden.
    expect(card('widget:tab-browser')).toHaveClass('invisible')
    expect(screen.getByTestId('browser-stub')).toHaveAttribute('data-visible', 'false')
  })
})
