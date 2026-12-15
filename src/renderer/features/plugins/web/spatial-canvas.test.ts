import type { JsonValue } from '@shared/types/plugin-web.types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { SpatialLayout } from '@/types/spatial-canvas'
import {
  createHostGatewaySessionController,
  type HostEventPayload,
  type HostGatewayDependencies,
  handleHostGatewayRequest
} from './host-capability-router'
import { registerSpatialCanvasAdapter } from './spatial-canvas-adapter'

const session = {
  pluginId: 'example.spatial',
  viewId: 'main',
  sessionId: 'spatial',
  generation: 'g1'
}
const web = { isDesktop: () => false, confirmModal: vi.fn(async () => true) }
const frame = { x: 12, y: 13, width: 520, height: 420, z: 1 }
const camera = { x: 15, y: 22, zoom: 1.25 }
const project = { x: -8, y: -4, width: 820, height: 560 }
const move = { x: 40, y: -6 }
const originalReset = useWorkspaceStore.getState().resetLayout
const resetLayout = vi.fn()
const arrangeProjects = vi.fn()
const moveProject = vi.fn((id: string, delta: typeof move) => {
  layout.projects[id].x += delta.x
  layout.projects[id].y += delta.y
})
let layout: SpatialLayout
let dispose: () => void

async function invoke(name: string, params: JsonValue = {}, deps: HostGatewayDependencies = web) {
  const reply = await handleHostGatewayRequest(
    'host.invoke',
    { op: `workspace.layout.${name}`, params },
    session,
    deps
  )
  return reply.success ? { ...reply, code: undefined } : { ...reply, data: undefined }
}

const operations: [string, JsonValue][] = [
  ['canvas.get', {}],
  ['mode.set', { mode: 'split' }],
  ['camera.set', { camera: { ...camera, x: 99 } }],
  ['frames.update', { frames: { local: { x: 99 } } }],
  ['frames.update', { move }],
  ['frames.update', { arrange: true }],
  ['reset', {}],
  ['reset', { target: 'canvas' }],
  ['reset', { target: 'all' }]
]

describe('shared canvas active-project plugin boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProjectStore.setState({ activeProjectId: 'first' })
    useWorkspaceStore.setState({ resetLayout })
    const secret = { claim: 'SENTINEL', path: '/private/file.md', output: 'terminal text' }
    const container = { ...project, ...secret }
    const local = { ...frame, ...secret, groupId: '/private/group' }
    layout = {
      projects: { first: container, second: { ...project, x: 1000 } },
      owners: {
        local: 'first',
        foreign: 'second',
        'file:/private/file.md': 'first',
        constructor: 'first'
      }
    }
    useTerminalCanvasStore.setState({
      scope: 'shared',
      mode: 'canvas',
      camera,
      frames: {
        local,
        foreign: frame,
        orphan: frame,
        'file:/private/file.md': frame,
        constructor: frame
      },
      selected: ['foreign', 'orphan', 'ghost', 'local', 'file:/private/file.md', 'constructor']
    })
    dispose = registerSpatialCanvasAdapter({
      scope: 'shared',
      getState: () => layout,
      arrangeProjects,
      moveProject
    })
  })
  afterEach(() => {
    dispose()
    useWorkspaceStore.setState({ resetLayout: originalReset })
    useTerminalCanvasStore.setState(useTerminalCanvasStore.getInitialState(), true)
  })

  it('projects only owned geometry, filtered selection and safe scope on both transports', async () => {
    const caps = await handleHostGatewayRequest('host.capabilities', { group: 'C' }, session, web)
    if (!caps.success) throw new Error(caps.error)
    expect(caps.data).toMatchObject({
      revision: '2026-12-15.canvas.v2',
      capabilities: expect.arrayContaining([
        expect.objectContaining({
          op: 'se.workspace.layout.reset',
          scope: 'active project panes / canvas',
          confirm: 'per-call'
        })
      ])
    })
    const authorize = vi.fn(async () => ({ success: true, data: { authorized: true } }))
    for (const deps of [web, { isDesktop: () => true, invokeCommand: authorize as never }]) {
      const reply = await invoke('canvas.get', {}, deps)
      expect(reply.data).toMatchObject({
        data: {
          scope: 'first',
          connected: true,
          container: project,
          selected: ['local'],
          frameCount: 1,
          frames: { local: { ...frame, groupId: null } }
        }
      })
      expect(JSON.stringify(reply)).not.toMatch(
        /shared|foreign|second|ghost|orphan|constructor|private|SENTINEL|terminal text/
      )
    }
    expect(authorize).toHaveBeenCalledWith('plugin_host_authorize_renderer_op', {
      payload: { pluginId: session.pluginId, op: 'se.workspace.layout.canvas.get' }
    })
  })

  it('rejects all explicit foreign assertions, even for default panes reset', async () => {
    for (const [name, params] of operations) {
      const reply = await invoke(name, {
        ...(params as Record<string, JsonValue>),
        projectId: 'second'
      })
      expect(reply.code, name).toBe('CAPABILITY_FORBIDDEN')
    }
    expect(resetLayout).not.toHaveBeenCalled()
    expect(moveProject).not.toHaveBeenCalled()
    expect(arrangeProjects).not.toHaveBeenCalled()
    expect(useTerminalCanvasStore.getState()).toMatchObject({
      mode: 'canvas',
      camera,
      frames: { local: frame }
    })
  })

  it('filters workspace tabs to the active project while the shared canvas is connected', async () => {
    layout.owners = {
      ...layout.owners,
      'widget:local-editor': 'first',
      'widget:foreign-editor': 'second'
    }
    useTerminalCanvasStore.setState({
      frames: {
        ...useTerminalCanvasStore.getState().frames,
        'widget:local-editor': frame,
        'widget:foreign-editor': frame
      }
    })
    useWorkspaceStore.setState({
      activePaneId: 'pane',
      root: {
        type: 'leaf',
        id: 'pane',
        activeTabId: 'term-local',
        tabs: [
          { type: 'terminal', id: 'term-local', terminalId: 'local' },
          { type: 'terminal', id: 'term-foreign', terminalId: 'foreign' },
          { type: 'editor', id: 'local-editor', filePath: '/private/local.ts' },
          { type: 'editor', id: 'foreign-editor', filePath: '/private/foreign.ts' }
        ]
      }
    })

    const reply = await handleHostGatewayRequest(
      'host.invoke',
      { op: 'se.workspace.tabs.list', params: {} },
      session,
      web
    )
    const result = reply.success ? { ...reply, code: undefined } : { ...reply, data: undefined }
    expect(result.data).toMatchObject({
      data: {
        tabs: [
          { tab: { type: 'terminal', terminalId: 'local' } },
          { tab: { type: 'editor', id: 'local-editor' } }
        ]
      }
    })
    expect(JSON.stringify(result)).not.toContain('foreign')
    expect(JSON.stringify(result)).toContain('/private/local.ts')
  })

  it('rejects a stale connection or missing container, even if scope equals the project ID', async () => {
    for (const scope of ['first', 'shared']) {
      useTerminalCanvasStore.setState({ scope })
      if (scope === 'shared') delete layout.projects.first
      expect((await invoke('canvas.get')).data).toMatchObject({
        data: {
          scope: null,
          container: null,
          connected: false,
          frameCount: 0,
          selected: [],
          frames: {},
          camera: { x: 0, y: 0, zoom: 1 }
        }
      })
      for (const [name, params] of operations.slice(1))
        expect((await invoke(name, params)).code, name).toBe('CAPABILITY_UNAVAILABLE')
    }
    expect(resetLayout).not.toHaveBeenCalled()
  })

  it('validates the entire owner set before any patch and sanitizes the update echo', async () => {
    for (const id of ['foreign', 'ghost', 'constructor', 'orphan', 'file:/private/file.md']) {
      const reply = await invoke('frames.update', { frames: { local: { x: 77 }, [id]: { x: 88 } } })
      expect(reply.code).toBe('CAPABILITY_INVALID_PARAMS')
      expect(useTerminalCanvasStore.getState().frames.local.x).toBe(12)
    }
    const result = await invoke('frames.update', { frames: { local: { x: 100 } } })
    expect(result.data).toMatchObject({
      data: { scope: 'first', frames: { local: { ...frame, x: 100, groupId: null } } }
    })
    expect(JSON.stringify(result)).not.toMatch(/shared|SENTINEL|private|foreign|terminal text/)
    expect(useTerminalCanvasStore.getState().frames.foreign).toEqual(frame)
  })

  it('supports only one bounded container mutation, never a global arrange', async () => {
    const invalidUpdates: JsonValue[] = [
      { move, arrange: true },
      { move, frames: {} },
      { arrange: false },
      { arrange: 'all' },
      { move: { ...move, id: 'second' } },
      { move: { x: 1 } },
      { move: { ...move, y: NaN } },
      { move: { ...move, x: -10000000 } }
    ]
    for (const invalid of invalidUpdates) {
      expect((await invoke('frames.update', invalid)).code).toBe('CAPABILITY_INVALID_PARAMS')
    }
    expect(moveProject).not.toHaveBeenCalled()
    expect(arrangeProjects).not.toHaveBeenCalled()
    const result = await invoke('frames.update', { move })
    expect(result.data).toMatchObject({
      data: { scope: 'first', container: { ...project, x: 32, y: -10 } }
    })
    expect(JSON.stringify(result)).not.toContain('SENTINEL')
    expect(moveProject).toHaveBeenCalledWith('first', move)
    expect((await invoke('frames.update', { arrange: true })).success).toBe(true)
    expect(arrangeProjects).toHaveBeenCalledWith('first')
    dispose()
    useTerminalCanvasStore.setState({ scope: 'first' })
    expect((await invoke('frames.update', { arrange: true })).code).toBe('CAPABILITY_UNAVAILABLE')
  })

  it('does not retarget pending calls after a project switch or accept a negative grant', async () => {
    const deny = vi.fn(async () => ({ success: true, data: { authorized: false } }))
    expect(
      (
        await invoke(
          'frames.update',
          { move },
          { isDesktop: () => true, invokeCommand: deny as never }
        )
      ).code
    ).toBe('CAPABILITY_FORBIDDEN')
    expect(moveProject).not.toHaveBeenCalled()
    const denied = await invoke(
      'reset',
      { target: 'all' },
      { ...web, confirmModal: async () => false }
    )
    expect(denied.code).toBe('CAPABILITY_CONFIRMATION_DENIED')
    const switched = await invoke(
      'reset',
      { target: 'all' },
      {
        ...web,
        confirmModal: async () => {
          useProjectStore.setState({ activeProjectId: 'second' })
          return true
        }
      }
    )
    expect(switched.code).toBe('CAPABILITY_FORBIDDEN')
    expect(resetLayout).not.toHaveBeenCalled()
    expect(useTerminalCanvasStore.getState()).toMatchObject({ mode: 'canvas', camera })
  })

  it('never pushes raw scope, selection, camera or container drags to subscribers', async () => {
    const events: HostEventPayload[] = []
    const controller = createHostGatewaySessionController(
      session,
      (event) => events.push(event),
      web
    )
    try {
      await controller.handle('host.subscribe', { topics: ['layout.*'] })
      expect((await invoke('camera.set', { camera: { ...camera, x: 72 } })).data).toMatchObject({
        data: { scope: 'first' }
      })
      await invoke('frames.update', { move })
      await invoke('frames.update', { arrange: true })
      expect(events).toHaveLength(0)
      expect((await invoke('reset', { target: 'canvas' })).success).toBe(true)
      expect(events.map((e) => e.payload)).toEqual([
        { revision: expect.any(Number), area: 'canvas', scope: 'first', mode: 'split' }
      ])
      expect(useTerminalCanvasStore.getState().frames.foreign).toEqual(frame)
    } finally {
      controller.dispose()
    }
  })
})
