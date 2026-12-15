/**
 * Terminal workspace dual layout (split / infinite canvas) plugin capability tests.
 *
 * Covers the Group C renderer ops added around `se.workspace.layout`:
 * read/write of layout mode, camera and window frame geometry plus reset targets,
 * active-project scope enforcement, trusted-input validation, desktop authorization,
 * and the "no per-frame push" event contract.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { CanvasFrame, TerminalCanvasState } from '@/types/terminal-canvas'
import {
  createHostGatewaySessionController,
  type HostEventPayload,
  type HostGatewaySession,
  handleHostGatewayRequest
} from './host-capability-router'

// The isolated lane may not yet contain the shared contract file; fall back to the
// exact constants declared in src/renderer/types/terminal-canvas.ts so this suite
// still exercises the router. Once merged, the real contract module is used.
vi.mock('@/types/terminal-canvas', async (importOriginal) => {
  try {
    return await importOriginal()
  } catch {
    return {
      MIN_CANVAS_ZOOM: 0.1,
      MAX_CANVAS_ZOOM: 2,
      MIN_FRAME_WIDTH: 320,
      MIN_FRAME_HEIGHT: 200
    }
  }
})

// Deterministic stand-in for the store owned by the canvas-state lane. It follows the
// `TerminalCanvasState` contract only and records lifecycle calls so the tests can
// prove the plugin path never connects/disconnects/flushes the host canvas.
vi.mock('@/stores/terminal-canvas-store', async () => {
  const { create } = await vi.importActual<typeof import('zustand')>('zustand')
  type TestCanvasState = TerminalCanvasState & { calls: string[]; claim?: string }
  const log = (state: TestCanvasState, entry: string): string[] => [...state.calls, entry]
  return {
    useTerminalCanvasStore: create<TestCanvasState>((set) => ({
      scope: null,
      mode: 'split',
      camera: { x: 0, y: 0, zoom: 1 },
      frames: {},
      selected: [],
      calls: [],
      connect: (scope, members) =>
        set((state) => ({
          scope,
          selected: [],
          frames: Object.fromEntries(
            members
              .filter((member) => member.seed)
              .map((member) => [member.id, { ...(member.seed as CanvasFrame) }])
          ),
          calls: log(state, 'connect')
        })),
      disconnect: () =>
        set((state) => ({
          scope: null,
          frames: {},
          selected: [],
          calls: log(state, 'disconnect')
        })),
      setMode: (mode) => set((state) => ({ mode, calls: log(state, `mode:${mode}`) })),
      setCamera: (camera) =>
        set((state) => ({ camera: { ...camera }, calls: log(state, 'camera') })),
      updateFrames: (patches) =>
        set((state) => ({
          frames: {
            ...state.frames,
            ...Object.fromEntries(
              Object.entries(patches).map(([id, patch]) => [id, { ...state.frames[id], ...patch }])
            )
          },
          calls: log(state, 'frames')
        })),
      select: (ids) => set((state) => ({ selected: [...ids], calls: log(state, 'select') })),
      raise: (id) => set((state) => ({ calls: log(state, `raise:${id}`) })),
      flush: () => set((state) => ({ calls: log(state, 'flush') }))
    }))
  }
})

const TEST_SESSION: HostGatewaySession = {
  pluginId: 'example.canvas',
  viewId: 'main',
  sessionId: 'sess-canvas',
  generation: 'gen-canvas'
}

const PROJECT_ID = 'proj-canvas-1'
const WEB_DEPS = { isDesktop: () => false }
/** `reset` is per-call: on web the in-app modal must be answered before execution. */
const WEB_DEPS_CONFIRMED = {
  isDesktop: () => false,
  confirmModal: vi.fn(async () => true)
}
const IDENTITY_CAMERA = { x: 0, y: 0, zoom: 1 }
const BASE_FRAMES: Record<string, CanvasFrame & { claim?: string }> = {
  'term-a': { x: 0, y: 0, width: 800, height: 480, z: 1 },
  'term-b': { x: 820, y: 0, width: 640, height: 480, z: 2, groupId: 'group-1' }
}

const originalResetLayout = useWorkspaceStore.getState().resetLayout

function canvasData(
  res: Awaited<ReturnType<typeof handleHostGatewayRequest>>
): Record<string, never> {
  const outer = res.data as { data: Record<string, never> }
  return outer.data
}

function invoke(op: string, params: Record<string, unknown> = {}, deps = WEB_DEPS) {
  return handleHostGatewayRequest('host.invoke', { op, params }, TEST_SESSION, deps)
}

describe('terminal canvas plugin capability', () => {
  beforeEach(() => {
    useProjectStore.setState({
      projects: [],
      groups: [],
      activeProjectId: PROJECT_ID,
      activeGroupId: null,
      isLoaded: true
    })
    useWorkspaceStore.setState({ resetLayout: originalResetLayout })
    useWorkspaceStore.getState().resetLayout()
    useTerminalCanvasStore.setState({
      scope: PROJECT_ID,
      mode: 'canvas',
      camera: { x: 120, y: -40, zoom: 1.25 },
      frames: { ...BASE_FRAMES },
      selected: ['term-a'],
      calls: [],
      claim: undefined
    })
  })

  it('publishes the canvas descriptors in the Group C catalog and normalizes bare aliases', async () => {
    const caps = await handleHostGatewayRequest('host.capabilities', { group: 'C' }, TEST_SESSION, {
      isDesktop: () => false
    })
    expect(caps.success).toBe(true)
    const data = caps.data as unknown as {
      revision: string
      capabilities: Array<Record<string, string>>
      eventTopics: string[]
    }
    expect(data.revision).toBe('2026-12-15.canvas.v1')
    const byOp = new Map(data.capabilities.map((cap) => [cap.op, cap]))
    const expected: Array<[string, string, string]> = [
      ['se.workspace.layout.canvas.get', 'R', 'none'],
      ['se.workspace.layout.mode.set', 'W', 'none'],
      ['se.workspace.layout.camera.set', 'W', 'none'],
      ['se.workspace.layout.frames.update', 'W', 'none']
    ]
    for (const [op, cls, confirm] of expected) {
      expect(byOp.get(op), op).toMatchObject({
        group: 'C',
        class: cls,
        scope: 'active project canvas',
        confirm,
        exposure: 'OPEN',
        backend: 'renderer'
      })
    }
    expect(byOp.get('se.workspace.layout.reset')).toMatchObject({ class: 'W', confirm: 'per-call' })
    expect(data.eventTopics).toContain('layout.')

    const aliased = await invoke('workspace.layout.canvas.get')
    expect(aliased.success).toBe(true)
    expect((aliased.data as { op: string }).op).toBe('se.workspace.layout.canvas.get')
  })

  it('reads mode/camera/frames for the active project through an allowlist projection', async () => {
    useTerminalCanvasStore.setState({
      claim: 'SENTINEL-STATE-CLAIM',
      frames: { 'term-a': { ...BASE_FRAMES['term-a'], claim: 'SENTINEL-FRAME-CLAIM' } }
    } as never)

    const res = await invoke('se.workspace.layout.canvas.get')
    expect(res.success).toBe(true)
    const data = canvasData(res)
    expect(Object.keys(data).sort()).toEqual(
      [
        'activeProjectId',
        'camera',
        'connected',
        'frameCount',
        'frames',
        'limits',
        'mode',
        'scope',
        'selected'
      ].sort()
    )
    expect(data.connected).toBe(true)
    expect(data.scope).toBe(PROJECT_ID)
    expect(data.activeProjectId).toBe(PROJECT_ID)
    expect(data.mode).toBe('canvas')
    expect(data.camera).toEqual({ x: 120, y: -40, zoom: 1.25 })
    expect(data.frameCount).toBe(1)
    expect(data.frames['term-a']).toEqual({
      x: 0,
      y: 0,
      width: 800,
      height: 480,
      z: 1,
      groupId: null
    })
    expect(data.selected).toEqual(['term-a'])
    expect(data.limits).toMatchObject({
      minZoom: 0.1,
      maxZoom: 2,
      minFrameWidth: 320,
      minFrameHeight: 200,
      maxFramePatchesPerCall: 64
    })
    const json = JSON.stringify(res)
    expect(json).not.toContain('SENTINEL-STATE-CLAIM')
    expect(json).not.toContain('SENTINEL-FRAME-CLAIM')
    expect(useTerminalCanvasStore.getState().calls).toEqual([])
  })

  it('keeps reads callable but empty when the canvas is not connected for the active project', async () => {
    useTerminalCanvasStore.setState({ scope: 'proj-other', frames: { ...BASE_FRAMES } })

    const res = await invoke('se.workspace.layout.canvas.get')
    expect(res.success).toBe(true)
    const data = canvasData(res)
    expect(data.connected).toBe(false)
    expect(data.scope).toBe('proj-other')
    expect(data.frames).toEqual({})
    expect(data.selected).toEqual([])
    expect(data.frameCount).toBe(0)
    expect(data.camera).toEqual(IDENTITY_CAMERA)
    expect(JSON.stringify(res)).not.toContain('term-a')

    const forbidden = await invoke('se.workspace.layout.canvas.get', { projectId: 'proj-other' })
    expect(forbidden.success).toBe(false)
    expect(forbidden.code).toBe('CAPABILITY_FORBIDDEN')

    const sameProject = await invoke('se.workspace.layout.canvas.get', { projectId: PROJECT_ID })
    expect(sameProject.success).toBe(true)

    const badType = await invoke('se.workspace.layout.canvas.get', { projectId: 42 })
    expect(badType.code).toBe('CAPABILITY_INVALID_PARAMS')
  })

  it('switches the layout mode without requiring a connected canvas but never across projects', async () => {
    const res = await invoke('se.workspace.layout.mode.set', { mode: 'split' })
    expect(res.success).toBe(true)
    expect(canvasData(res)).toEqual({ mode: 'split', scope: PROJECT_ID })
    expect(useTerminalCanvasStore.getState().mode).toBe('split')

    for (const mode of ['grid', '', 1, null, undefined]) {
      const bad = await invoke('se.workspace.layout.mode.set', { mode })
      expect(bad.success).toBe(false)
      expect(bad.code).toBe('CAPABILITY_INVALID_PARAMS')
    }
    expect(useTerminalCanvasStore.getState().mode).toBe('split')

    useTerminalCanvasStore.setState({ scope: null })
    const unconnected = await invoke('se.workspace.layout.mode.set', { mode: 'canvas' })
    expect(unconnected.success).toBe(true)
    expect(useTerminalCanvasStore.getState().mode).toBe('canvas')

    useTerminalCanvasStore.setState({ scope: 'proj-other' })
    const stale = await invoke('se.workspace.layout.mode.set', { mode: 'split' })
    expect(stale.code).toBe('CAPABILITY_UNAVAILABLE')
    expect(useTerminalCanvasStore.getState().mode).toBe('canvas')

    const otherProject = await invoke('se.workspace.layout.mode.set', {
      mode: 'split',
      projectId: 'proj-other'
    })
    expect(otherProject.code).toBe('CAPABILITY_FORBIDDEN')
    expect(useTerminalCanvasStore.getState().mode).toBe('canvas')

    useProjectStore.setState({ activeProjectId: '' })
    const noProject = await invoke('se.workspace.layout.mode.set', { mode: 'split' })
    expect(noProject.code).toBe('CAPABILITY_UNAVAILABLE')
    expect(useTerminalCanvasStore.getState().mode).toBe('canvas')
  })

  it('writes a validated camera only to a connected active-project canvas', async () => {
    const res = await invoke('se.workspace.layout.camera.set', {
      camera: { x: -300, y: 1250.5, zoom: 0.5 }
    })
    expect(res.success).toBe(true)
    expect(canvasData(res)).toEqual({
      camera: { x: -300, y: 1250.5, zoom: 0.5 },
      scope: PROJECT_ID
    })
    expect(useTerminalCanvasStore.getState().camera).toEqual({ x: -300, y: 1250.5, zoom: 0.5 })

    const invalid = [
      { camera: { x: 0, y: 0 } },
      { camera: { x: Number.NaN, y: 0, zoom: 1 } },
      { camera: { x: 0, y: 0, zoom: 0.05 } },
      { camera: { x: 0, y: 0, zoom: 2.5 } },
      { camera: { x: 0, y: 0, zoom: 1, token: 'x' } },
      { camera: { x: 1e9, y: 0, zoom: 1 } },
      { camera: [0, 0, 1] },
      {}
    ]
    for (const params of invalid) {
      const bad = await invoke('se.workspace.layout.camera.set', params)
      expect(bad.success).toBe(false)
      expect(bad.code).toBe('CAPABILITY_INVALID_PARAMS')
    }
    expect(useTerminalCanvasStore.getState().camera).toEqual({ x: -300, y: 1250.5, zoom: 0.5 })

    useTerminalCanvasStore.setState({ scope: null })
    const unconnected = await invoke('se.workspace.layout.camera.set', {
      camera: { x: 1, y: 1, zoom: 1 }
    })
    expect(unconnected.code).toBe('CAPABILITY_UNAVAILABLE')
    expect(useTerminalCanvasStore.getState().camera).toEqual({ x: -300, y: 1250.5, zoom: 0.5 })
  })

  it('patches only existing frames with bounded geometry and rejects the whole call otherwise', async () => {
    const res = await invoke('se.workspace.layout.frames.update', {
      frames: {
        'term-a': { x: 10, y: 20, z: 3, groupId: 'group-1' },
        'term-b': { width: 1024 }
      }
    })
    expect(res.success).toBe(true)
    const data = canvasData(res)
    expect(data.scope).toBe(PROJECT_ID)
    expect(data.frames['term-a']).toEqual({
      x: 10,
      y: 20,
      width: 800,
      height: 480,
      z: 3,
      groupId: 'group-1'
    })
    expect(data.frames['term-b']).toEqual({
      x: 820,
      y: 0,
      width: 1024,
      height: 480,
      z: 2,
      groupId: 'group-1'
    })
    expect(useTerminalCanvasStore.getState().frames['term-b'].width).toBe(1024)

    const before = JSON.stringify(useTerminalCanvasStore.getState().frames)
    const invalid = [
      { frames: {} },
      { frames: [] },
      {},
      { frames: { 'term-a': {} } },
      { frames: { 'term-a': { width: 100 } } },
      { frames: { 'term-a': { width: 1_000_000 } } },
      { frames: { 'term-a': { height: -1 } } },
      { frames: { 'term-a': { x: Number.POSITIVE_INFINITY } } },
      { frames: { 'term-a': { z: 1.5 } } },
      { frames: { 'term-a': { z: -1 } } },
      { frames: { 'term-a': { token: 'x' } } },
      { frames: { 'term-a': { groupId: null } } },
      { frames: { 'term-a': { groupId: '__proto__' } } },
      { frames: { 'term-unknown': { x: 1 } } },
      { frames: { constructor: { x: 1 } } },
      { frames: { ' term-a': { x: 1 } } },
      {
        frames: Object.fromEntries(
          Array.from({ length: 65 }, (_, index) => [`term-${index}`, { x: index }])
        )
      }
    ]
    for (const params of invalid) {
      const bad = await invoke('se.workspace.layout.frames.update', params)
      expect(bad.success).toBe(false)
      expect(bad.code).toBe('CAPABILITY_INVALID_PARAMS')
    }
    expect(JSON.stringify(useTerminalCanvasStore.getState().frames)).toBe(before)

    useTerminalCanvasStore.setState({ scope: 'proj-other' })
    const stale = await invoke('se.workspace.layout.frames.update', {
      frames: { 'term-a': { x: 1 } }
    })
    expect(stale.code).toBe('CAPABILITY_UNAVAILABLE')
    expect(JSON.stringify(useTerminalCanvasStore.getState().frames)).toBe(before)
  })

  it('resets panes, canvas (mode + identity camera) or both, and never destroys window frames', async () => {
    const resetLayout = vi.fn(originalResetLayout)
    useWorkspaceStore.setState({ resetLayout })
    const confirmModal = vi.fn(async () => true)
    const reset = (params: Record<string, unknown> = {}) =>
      invoke('se.workspace.layout.reset', params, { isDesktop: () => false, confirmModal })

    const panes = await reset()
    expect(panes.success).toBe(true)
    expect(confirmModal).toHaveBeenCalledTimes(1)
    expect(canvasData(panes)).toEqual({
      reset: true,
      target: 'panes',
      panes: true,
      mode: false,
      camera: false
    })
    expect(resetLayout).toHaveBeenCalledTimes(1)
    expect(useTerminalCanvasStore.getState().mode).toBe('canvas')
    expect(useTerminalCanvasStore.getState().camera).toEqual({ x: 120, y: -40, zoom: 1.25 })

    const canvas = await reset({ target: 'canvas' })
    expect(canvasData(canvas)).toEqual({
      reset: true,
      target: 'canvas',
      panes: false,
      mode: true,
      camera: true
    })
    expect(resetLayout).toHaveBeenCalledTimes(1)
    expect(useTerminalCanvasStore.getState().mode).toBe('split')
    expect(useTerminalCanvasStore.getState().camera).toEqual(IDENTITY_CAMERA)
    expect(useTerminalCanvasStore.getState().frames).toEqual(BASE_FRAMES)

    useTerminalCanvasStore.setState({ mode: 'canvas', camera: { x: 9, y: 9, zoom: 2 } })
    const all = await reset({ target: 'all' })
    expect(canvasData(all)).toEqual({
      reset: true,
      target: 'all',
      panes: true,
      mode: true,
      camera: true
    })
    expect(resetLayout).toHaveBeenCalledTimes(2)
    expect(confirmModal).toHaveBeenCalledTimes(3)
    expect(useTerminalCanvasStore.getState().mode).toBe('split')
    expect(useTerminalCanvasStore.getState().camera).toEqual(IDENTITY_CAMERA)

    for (const target of ['everything', '', 7, null]) {
      const bad = await reset({ target })
      expect(bad.code).toBe('CAPABILITY_INVALID_PARAMS')
    }
    expect(resetLayout).toHaveBeenCalledTimes(2)
    // The gateway confirms per-call ops before parameter validation (pre-existing ordering);
    // invalid targets still mutate nothing.
    expect(confirmModal).toHaveBeenCalledTimes(3 + 4)

    useTerminalCanvasStore.setState({ scope: null })
    const unconnected = await reset({ target: 'canvas' })
    expect(unconnected.code).toBe('CAPABILITY_UNAVAILABLE')
    expect(resetLayout).toHaveBeenCalledTimes(2)
  })

  it('routes writes through plugin_host_authorize_renderer_op on desktop and fails closed', async () => {
    const authorize = vi.fn(async () => ({
      success: true as const,
      data: { authorized: true, op: 'se.workspace.layout.mode.set' }
    }))
    const invokeCommand = vi.fn(async (command: string) => {
      if (command === 'plugin_host_authorize_renderer_op') return authorize()
      return { success: false as const, code: 'UNKNOWN', error: `unexpected ${command}` }
    })

    const ok = await invoke(
      'se.workspace.layout.mode.set',
      { mode: 'split' },
      {
        isDesktop: () => true,
        invokeCommand: invokeCommand as never
      }
    )
    expect(ok.success).toBe(true)
    expect(invokeCommand).toHaveBeenCalledWith('plugin_host_authorize_renderer_op', {
      payload: { pluginId: TEST_SESSION.pluginId, op: 'se.workspace.layout.mode.set' }
    })

    invokeCommand.mockImplementation(async () => ({
      success: false as const,
      code: 'CAPABILITY_FORBIDDEN',
      error: 'denied by policy'
    }))
    const denied = await invoke(
      'se.workspace.layout.camera.set',
      { camera: IDENTITY_CAMERA },
      {
        isDesktop: () => true,
        invokeCommand: invokeCommand as never
      }
    )
    expect(denied.code).toBe('CAPABILITY_FORBIDDEN')
    expect(useTerminalCanvasStore.getState().camera).toEqual({ x: 120, y: -40, zoom: 1.25 })

    const web = await invoke(
      'se.workspace.layout.camera.set',
      { camera: IDENTITY_CAMERA },
      WEB_DEPS
    )
    expect(web.success).toBe(true)
    expect(invokeCommand).toHaveBeenCalledTimes(2)
  })

  it('keeps reset per-call: denied modal mutates nothing, approval mints and consumes a token', async () => {
    const issuedToken = 'canvas-confirm-token'
    const invokeCommand = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      const payload = (args?.payload ?? {}) as Record<string, unknown>
      if (command === 'plugin_host_authorize_renderer_op') {
        return payload.confirmationToken === issuedToken
          ? { success: true as const, data: { authorized: true } }
          : {
              success: false as const,
              code: 'CAPABILITY_CONFIRMATION_REQUIRED',
              error: JSON.stringify({ scope: 'pane tree', summary: 'Reset workspace layout' })
            }
      }
      if (command === 'plugin_host_confirm_capability') {
        return { success: true as const, data: { confirmationToken: issuedToken } }
      }
      return { success: false as const, code: 'UNKNOWN', error: `unexpected ${command}` }
    })
    const deps = { isDesktop: () => true, invokeCommand: invokeCommand as never }

    const denied = await invoke(
      'se.workspace.layout.reset',
      { target: 'canvas' },
      {
        ...deps,
        confirmModal: vi.fn(async () => false)
      }
    )
    expect(denied.code).toBe('CAPABILITY_CONFIRMATION_DENIED')
    expect(invokeCommand).toHaveBeenCalledTimes(1)
    expect(useTerminalCanvasStore.getState().mode).toBe('canvas')

    const approved = await invoke(
      'se.workspace.layout.reset',
      { target: 'canvas' },
      {
        ...deps,
        confirmModal: vi.fn(async () => true)
      }
    )
    expect(approved.success).toBe(true)
    expect(invokeCommand).toHaveBeenLastCalledWith('plugin_host_authorize_renderer_op', {
      payload: {
        pluginId: TEST_SESSION.pluginId,
        op: 'se.workspace.layout.reset',
        confirmationToken: issuedToken
      }
    })
    expect(useTerminalCanvasStore.getState().mode).toBe('split')
    expect(useTerminalCanvasStore.getState().camera).toEqual(IDENTITY_CAMERA)
  })

  it('fans out layout.changed only for canvas mode/scope transitions, never per camera/frame update', async () => {
    const received: HostEventPayload[] = []
    const controller = createHostGatewaySessionController(
      TEST_SESSION,
      (ev) => received.push(ev),
      WEB_DEPS
    )
    const sub = await controller.handle('host.subscribe', { topics: ['layout.*'] })
    expect(sub.success).toBe(true)
    const subscriptionId = (sub.data as { subscriptionId: string }).subscriptionId

    const canvas = useTerminalCanvasStore.getState()
    for (let i = 0; i < 25; i += 1) {
      canvas.setCamera({ x: i, y: i, zoom: 1 })
      canvas.updateFrames({ 'term-a': { x: i } })
    }
    canvas.select(['term-b'])
    expect(received).toHaveLength(0)

    useTerminalCanvasStore.getState().setMode('split')
    expect(received).toHaveLength(1)
    expect(received[0].topic).toBe('layout.changed')
    expect(received[0].payload).toEqual({
      revision: expect.any(Number),
      area: 'canvas',
      mode: 'split',
      scope: PROJECT_ID
    })

    useTerminalCanvasStore.getState().disconnect()
    expect(received).toHaveLength(2)
    expect(received[1].payload).toMatchObject({ area: 'canvas', scope: null })

    const unsub = await controller.handle('host.unsubscribe', { subscriptionId })
    expect(unsub.success).toBe(true)
    useTerminalCanvasStore.getState().setMode('canvas')
    expect(received).toHaveLength(2)

    controller.dispose()
    useTerminalCanvasStore.getState().setMode('split')
    expect(received).toHaveLength(2)
  })

  it('never calls host lifecycle actions (connect/disconnect/flush/select/raise) from the plugin path', async () => {
    await invoke('se.workspace.layout.canvas.get')
    await invoke('se.workspace.layout.mode.set', { mode: 'split' })
    await invoke('se.workspace.layout.camera.set', { camera: IDENTITY_CAMERA })
    await invoke('se.workspace.layout.frames.update', { frames: { 'term-a': { x: 5 } } })
    await invoke('se.workspace.layout.reset', { target: 'all' }, WEB_DEPS_CONFIRMED)

    const calls = useTerminalCanvasStore.getState().calls
    expect(calls).not.toContain('connect')
    expect(calls).not.toContain('disconnect')
    expect(calls).not.toContain('flush')
    expect(calls).not.toContain('select')
    expect(calls).toEqual(expect.arrayContaining(['mode:split', 'camera', 'frames']))
    expect(calls).toHaveLength(5)
  })
})
