/**
 * Unified Renderer Capability Router & Live Event Fan-Out for Plugin WebViews.
 *
 * Bridges `window.se.host.{capabilities, invoke, subscribe}` from `bridge.ts`:
 * - Group A & B capabilities route to the Rust gateway (`plugin_host_invoke`).
 * - Group C renderer-owned capabilities authorize via `plugin_host_authorize_renderer_op`
 *   (and enforce the same local fail-closed policy when offline/in tests) before
 *   executing against live Zustand stores.
 * - `per-call` capabilities trigger the in-app `requestConfirm()` modal so the
 *   main window can mint a single-use `confirmationToken` via
 *   `plugin_host_confirm_capability`.
 * - Live renderer store subscriptions fan out revision/ID metadata events (never
 *   secrets, claims, or transcripts) to subscribed plugin WebView sessions.
 * - Terminal canvas (split/canvas dual layout) ops are scoped to the active project,
 *   validated against the `TerminalCanvasState` contract before touching the store, and
 *   never fan out per-frame camera/geometry mutations.
 */

import type { IpcDataDecoder, IpcResult } from '@shared/types/ipc.types'
import type { RailDividerId, RailItemId } from '@shared/types/navigation.types'
import type { JsonValue } from '@shared/types/plugin-web.types'
import { requestConfirm } from '@/lib/in-app-confirm'
import { invokeDecodedIpcResult } from '@/lib/invoke-decoded-ipc-result'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import {
  applyColorTheme,
  COLOR_THEME_LIST,
  getCustomColorThemes,
  getEffectiveThemeId
} from '@/lib/themes'
import { useAgentHookStateStore } from '@/stores/agent-hook-state-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { selectOrderedAttentionItems, useAttentionStore } from '@/stores/attention-store'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { useContextBarSettingsStore } from '@/stores/context-bar-settings-store'
import { useKeyboardShortcutsStore } from '@/stores/keyboard-shortcuts-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { useProjectStore } from '@/stores/project-store'
import { useSidebarStore } from '@/stores/sidebar-store'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import type { Project, ProjectColor } from '@/types/project'
import type { AppSettings, AppSettingsUpdate, ContextBarSettings } from '@/types/settings'
import type { CanvasCamera, CanvasFrame, TerminalCanvasState } from '@/types/terminal-canvas'
import {
  MAX_CANVAS_ZOOM,
  MIN_CANVAS_ZOOM,
  MIN_FRAME_HEIGHT,
  MIN_FRAME_WIDTH
} from '@/types/terminal-canvas'
import {
  getSpatialCanvasAdapter,
  type SpatialCanvasEvent,
  type SpatialCanvasFrame,
  type SpatialCanvasSnapshot
} from './spatial-canvas-adapter'
import { collectTheme } from './theme'

export type HostGatewayMethod =
  | 'host.capabilities'
  | 'host.invoke'
  | 'host.subscribe'
  | 'host.unsubscribe'

export interface HostGatewaySession {
  pluginId: string
  viewId: string
  sessionId: string
  generation: string
}

export interface HostCapabilityDescriptor {
  op: string
  group: 'A' | 'B' | 'C'
  class: 'R' | 'W' | 'SEC'
  scope: string
  confirm: 'none' | 'grant' | 'per-call'
  exposure: 'OPEN' | 'OPEN-REDACTED' | 'SECRET-EXCLUDED' | 'INTERNAL'
  backend: 'rust' | 'renderer' | 'event'
}

export interface HostEventPayload {
  subscriptionId: string
  sequence: number
  topic: string
  timestampMs: number
  payload: JsonValue
}

export interface HostGatewayDependencies {
  isDesktop?: () => boolean
  invokeCommand?: <T = JsonValue>(
    command: string,
    args?: Record<string, unknown>
  ) => Promise<IpcResult<T>>
  confirmModal?: typeof requestConfirm
  eventController?: HostEventSubscriptionManager
}

export const HOST_WHITELISTED_EVENT_PREFIXES = [
  'terminal.',
  'git.',
  'agentHooks.',
  'acp.',
  'conversation.',
  'project.',
  'theme.',
  'layout.',
  'attention.',
  'ports.',
  'plugins.',
  'settings.',
  'shortcuts.'
] as const

const SECRET_KEY_PATTERNS = [
  'token',
  'secret',
  'password',
  'apikey',
  'api_key',
  'privatekey',
  'private_key',
  'passphrase',
  'authorization',
  'bearer',
  'waketarget',
  'wake_target',
  'cookie',
  'credential',
  'askpass',
  'pairingcode',
  'pairing_code',
  'claim'
] as const

const PART_C_ALIASES: Readonly<Record<string, string>> = {
  'projects.list': 'se.projects.list',
  'projects.active': 'se.projects.active',
  'projects.create': 'se.projects.create',
  'projects.update': 'se.projects.update',
  'projects.delete': 'se.projects.delete',
  'projects.archive': 'se.projects.archive',
  'projects.restore': 'se.projects.restore',
  'projects.select': 'se.projects.select',
  'projects.move_to_group': 'se.projects.moveToGroup',
  'projects.reorder': 'se.projects.reorder',
  'projects.groups.add': 'se.projects.groups.add',
  'projects.groups.rename': 'se.projects.groups.rename',
  'projects.groups.remove': 'se.projects.groups.remove',
  'projects.groups.reorder': 'se.projects.groups.reorder',
  'settings.get': 'se.settings.get',
  'settings.set': 'se.settings.set',
  'settings.reset': 'se.settings.reset',
  'theme.get': 'se.theme.get',
  'theme.list': 'se.theme.list',
  'theme.set': 'se.theme.set',
  'shortcuts.list': 'se.shortcuts.list',
  'shortcuts.set': 'se.shortcuts.set',
  'shortcuts.reset': 'se.shortcuts.reset',
  'shortcuts.scheme.apply': 'se.shortcuts.scheme.apply',
  'ui.rail.get/set': 'se.ui.rail.get',
  'ui.rail.move': 'se.ui.rail.move',
  'ui.rail.pin': 'se.ui.rail.pin',
  'ui.rail.dividers': 'se.ui.rail.dividers',
  'ui.sidebar.visibility': 'se.ui.sidebar.visibility',
  'ui.context_bar.set': 'se.ui.contextBar.set',
  'workspace.layout': 'se.workspace.layout',
  'workspace.layout.reset': 'se.workspace.layout.reset',
  'workspace.layout.canvas.get': 'se.workspace.layout.canvas.get',
  'workspace.layout.mode.set': 'se.workspace.layout.mode.set',
  'workspace.layout.camera.set': 'se.workspace.layout.camera.set',
  'workspace.layout.frames.update': 'se.workspace.layout.frames.update',
  'workspace.tab.close': 'se.workspace.tab.close',
  'terminal.open/select': 'se.terminal.ui.select',
  'terminal.close/reopen': 'se.terminal.ui.close',
  'secure_storage.get': 'se.secureStorage.get',
  'secure_storage.set': 'se.secureStorage.set',
  'secure_storage.delete': 'se.secureStorage.delete',
  'webview_storage_handoff.capture': 'se.webviewStorageHandoff.capture',
  'webview_storage_handoff.pending': 'se.webviewStorageHandoff.pending'
}

/** Local authoritative Group C renderer descriptors for offline/fallback validation. */
export const RENDERER_GROUP_C_CATALOG: readonly HostCapabilityDescriptor[] = [
  {
    op: 'se.projects.list',
    group: 'C',
    class: 'R',
    scope: 'project list',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.active',
    group: 'C',
    class: 'R',
    scope: 'active selection',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.create',
    group: 'C',
    class: 'W',
    scope: 'project list',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.update',
    group: 'C',
    class: 'W',
    scope: 'one project',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.delete',
    group: 'C',
    class: 'W',
    scope: 'one project',
    confirm: 'per-call',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.archive',
    group: 'C',
    class: 'W',
    scope: 'one project',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.restore',
    group: 'C',
    class: 'W',
    scope: 'one project',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.select',
    group: 'C',
    class: 'W',
    scope: 'active selection',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.moveToGroup',
    group: 'C',
    class: 'W',
    scope: 'project + group',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.reorder',
    group: 'C',
    class: 'W',
    scope: 'project list',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.groups.add',
    group: 'C',
    class: 'W',
    scope: 'groups',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.groups.rename',
    group: 'C',
    class: 'W',
    scope: 'one group',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.groups.remove',
    group: 'C',
    class: 'W',
    scope: 'one group',
    confirm: 'per-call',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.projects.groups.reorder',
    group: 'C',
    class: 'W',
    scope: 'groups',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.settings.get',
    group: 'C',
    class: 'R',
    scope: 'settings/app doc',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.settings.set',
    group: 'C',
    class: 'W',
    scope: 'settings/app doc',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.settings.reset',
    group: 'C',
    class: 'W',
    scope: 'settings/app doc',
    confirm: 'per-call',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.theme.get',
    group: 'C',
    class: 'R',
    scope: 'theme selection',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.theme.list',
    group: 'C',
    class: 'R',
    scope: 'theme catalog',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.theme.set',
    group: 'C',
    class: 'W',
    scope: 'theme selection',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.shortcuts.list',
    group: 'C',
    class: 'R',
    scope: 'shortcuts doc',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.shortcuts.set',
    group: 'C',
    class: 'W',
    scope: 'shortcuts doc',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.shortcuts.reset',
    group: 'C',
    class: 'W',
    scope: 'shortcuts doc',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.shortcuts.scheme.apply',
    group: 'C',
    class: 'W',
    scope: 'shortcuts doc',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.rail.get',
    group: 'C',
    class: 'R',
    scope: 'rail layout doc',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.rail.set',
    group: 'C',
    class: 'W',
    scope: 'rail layout doc',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.rail.move',
    group: 'C',
    class: 'W',
    scope: 'rail layout',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.rail.pin',
    group: 'C',
    class: 'W',
    scope: 'rail layout',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.rail.dividers',
    group: 'C',
    class: 'W',
    scope: 'rail layout',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.sidebar.get',
    group: 'C',
    class: 'R',
    scope: 'session UI',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.sidebar.set',
    group: 'C',
    class: 'W',
    scope: 'session UI',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.sidebar.visibility',
    group: 'C',
    class: 'W',
    scope: 'session UI',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.contextBar.get',
    group: 'C',
    class: 'R',
    scope: 'context bar settings',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.ui.contextBar.set',
    group: 'C',
    class: 'W',
    scope: 'context bar settings',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.workspace.layout',
    group: 'C',
    class: 'R',
    scope: 'pane tree',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.workspace.layout.reset',
    group: 'C',
    class: 'W',
    scope: 'active project panes / canvas',
    confirm: 'per-call',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.workspace.layout.canvas.get',
    group: 'C',
    class: 'R',
    scope: 'active project canvas',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.workspace.layout.mode.set',
    group: 'C',
    class: 'W',
    scope: 'active project canvas',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.workspace.layout.camera.set',
    group: 'C',
    class: 'W',
    scope: 'active project canvas',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.workspace.layout.frames.update',
    group: 'C',
    class: 'W',
    scope: 'active project canvas',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.workspace.tabs.list',
    group: 'C',
    class: 'R',
    scope: 'pane tree',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.workspace.tab.close',
    group: 'C',
    class: 'W',
    scope: 'one pane tab',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.workspace.tab.activate',
    group: 'C',
    class: 'W',
    scope: 'one pane tab',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.browser.tabs.list',
    group: 'C',
    class: 'R',
    scope: 'browser tabs',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.attention.list',
    group: 'C',
    class: 'R',
    scope: 'attention queue',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.attention.markRead',
    group: 'C',
    class: 'W',
    scope: 'attention queue',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.attention.markAllRead',
    group: 'C',
    class: 'W',
    scope: 'attention queue',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.attention.dismiss',
    group: 'C',
    class: 'W',
    scope: 'attention queue',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.attention.clearDone',
    group: 'C',
    class: 'W',
    scope: 'attention queue',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.commandPalette.list',
    group: 'C',
    class: 'R',
    scope: 'command palette',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.commandPalette.execute',
    group: 'C',
    class: 'W',
    scope: 'command palette',
    confirm: 'grant',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.terminal.ui.list',
    group: 'C',
    class: 'R',
    scope: 'terminal list',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.terminal.ui.select',
    group: 'C',
    class: 'W',
    scope: 'terminal list',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.terminal.ui.close',
    group: 'C',
    class: 'W',
    scope: 'one terminal view',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  },
  {
    op: 'se.terminal.ui.reopen',
    group: 'C',
    class: 'W',
    scope: 'one terminal view',
    confirm: 'none',
    exposure: 'OPEN',
    backend: 'renderer'
  }
] as const

const RENDERER_GROUP_C_BY_OP = new Map<string, HostCapabilityDescriptor>(
  RENDERER_GROUP_C_CATALOG.map((entry) => [entry.op, entry])
)

/** Whitelisted non-secret app setting keys patchable via `se.settings.set`. */
const ALLOWED_SETTINGS_KEYS = new Set<keyof AppSettings>([
  'colorTheme',
  'appearanceMode',
  'terminalColorTheme',
  'terminalFontFamily',
  'terminalSymbolFontFamily',
  'terminalFontSize',
  'terminalBufferSize',
  'terminalRenderer',
  'terminalScreenReaderMode',
  'terminalImages',
  'defaultProjectColor',
  'sidebarVisible',
  'fileExplorerVisible',
  'uiZoomLevel',
  'sidebarFontSize',
  'uiContrast',
  'floatingBallVisible',
  'floatingBallGlow',
  'uiLanguage',
  'editorAutoSave',
  'editorAutoSaveDelayMs',
  'terminalUrlOpenMode',
  'externalFileDefaultProjectId',
  'externalFileOpenTarget',
  'terminalFileOpenTarget'
])

const ALLOWED_CONTEXT_BAR_KEYS = new Set<keyof ContextBarSettings>([
  'showGitBranch',
  'showGitStatus',
  'showWorkingDirectory',
  'showExitCode'
])

// --- Terminal canvas (split/canvas dual layout) trusted-input limits ---

/** Plugin-facing reset target for the canvas camera: identity world transform. */
const DEFAULT_CANVAS_CAMERA: CanvasCamera = { x: 0, y: 0, zoom: 1 }
/** Frame ids are renderer terminal ids / group ids, never PTY ids or claims. */
const CANVAS_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const MAX_CANVAS_FRAME_PATCHES = 64
/** Keeps a plugin from pushing the camera or a frame toward Infinity. */
const MAX_CANVAS_COORDINATE = 10_000_000
const MAX_CANVAS_FRAME_EXTENT = 16_384
const MAX_CANVAS_FRAME_Z = 1_000_000
const CANVAS_MODES: ReadonlySet<string> = new Set(['split', 'canvas'])
const CANVAS_RESET_TARGETS: ReadonlySet<string> = new Set(['panes', 'canvas', 'all'])
const CANVAS_CAMERA_KEYS: ReadonlySet<string> = new Set(['x', 'y', 'zoom'])
const CANVAS_FRAME_KEYS: ReadonlySet<string> = new Set([
  'x',
  'y',
  'width',
  'height',
  'z',
  'groupId'
])

/** Mirrors the host limits so plugins can validate before writing. */
export const CANVAS_PLUGIN_LIMITS = Object.freeze({
  minZoom: MIN_CANVAS_ZOOM,
  maxZoom: MAX_CANVAS_ZOOM,
  minFrameWidth: MIN_FRAME_WIDTH,
  minFrameHeight: MIN_FRAME_HEIGHT,
  maxFrameExtent: MAX_CANVAS_FRAME_EXTENT,
  maxFrameZ: MAX_CANVAS_FRAME_Z,
  maxCoordinate: MAX_CANVAS_COORDINATE,
  maxFramePatchesPerCall: MAX_CANVAS_FRAME_PATCHES
})

type CanvasValidation<T> = { ok: true; value: T } | { ok: false; error: string }

function canvasInvalidParams(error: string): IpcResult<never> {
  return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error }
}

function canvasId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    CANVAS_ID_PATTERN.test(value) &&
    !(value in Object.prototype) &&
    value !== 'prototype'
  )
}

/** Never expose a global store scope or treat a groupId as proof of ownership. */
function canvasView() {
  const canvas = useTerminalCanvasStore.getState()
  const adapter = getSpatialCanvasAdapter()
  const active = useProjectStore.getState().activeProjectId
  const projectId = canvasId(active) ? active : ''
  const layout = adapter?.getState()
  const project =
    layout && Object.hasOwn(layout.projects, projectId) ? layout.projects[projectId] : null
  const connected =
    !!projectId &&
    (adapter
      ? canvas.scope === adapter.scope &&
        !!project &&
        [project.x, project.y, project.width, project.height].every(Number.isFinite)
      : canvas.scope === projectId)
  const scope = adapter
    ? connected
      ? projectId
      : null
    : canvasId(canvas.scope)
      ? canvas.scope
      : null
  const container =
    connected && project
      ? { x: project.x, y: project.y, width: project.width, height: project.height }
      : null
  const owns = (id: string) =>
    connected &&
    canvasId(id) &&
    Object.hasOwn(canvas.frames, id) &&
    (!adapter || (!!layout && Object.hasOwn(layout.owners, id) && layout.owners[id] === projectId))
  return { canvas, adapter, projectId, scope, container, connected, owns }
}

/** Allowlist projection: geometry only, never member/claim/transcript fields. */
function canvasFrameDto(frame: CanvasFrame): SpatialCanvasFrame {
  return {
    x: frame.x,
    y: frame.y,
    width: frame.width,
    height: frame.height,
    z: frame.z,
    groupId: canvasId(frame.groupId) ? frame.groupId : null
  }
}

function canvasFramesDto(
  view: ReturnType<typeof canvasView>,
  ids = Object.keys(view.canvas.frames).sort()
): Record<string, SpatialCanvasFrame> {
  const out: Record<string, SpatialCanvasFrame> = {}
  for (const id of ids) {
    if (!view.owns(id)) continue
    const frame = view.canvas.frames[id]
    if ([frame.x, frame.y, frame.width, frame.height, frame.z].every(Number.isFinite))
      out[id] = canvasFrameDto(frame)
  }
  return out
}

function canvasCameraDto(camera: CanvasCamera): SpatialCanvasSnapshot['camera'] {
  if (![camera.x, camera.y, camera.zoom].every(Number.isFinite)) return { ...DEFAULT_CANVAS_CAMERA }
  return { x: camera.x, y: camera.y, zoom: camera.zoom }
}

function validateCanvasCamera(value: unknown): CanvasValidation<CanvasCamera> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'camera must be an object {x, y, zoom}' }
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!CANVAS_CAMERA_KEYS.has(key)) {
      return { ok: false, error: `Unknown camera key "${key}"` }
    }
  }
  const x = asNumber(record.x)
  const y = asNumber(record.y)
  const zoom = asNumber(record.zoom)
  if (x === undefined || y === undefined || zoom === undefined) {
    return { ok: false, error: 'camera x, y and zoom must be finite numbers' }
  }
  if (Math.abs(x) > MAX_CANVAS_COORDINATE || Math.abs(y) > MAX_CANVAS_COORDINATE) {
    return {
      ok: false,
      error: `camera x/y must stay within ±${MAX_CANVAS_COORDINATE} CSS px`
    }
  }
  if (zoom < MIN_CANVAS_ZOOM || zoom > MAX_CANVAS_ZOOM) {
    return {
      ok: false,
      error: `camera zoom must be within [${MIN_CANVAS_ZOOM}, ${MAX_CANVAS_ZOOM}]`
    }
  }
  return { ok: true, value: { x, y, zoom } }
}

function validateCanvasFramePatch(value: unknown): CanvasValidation<Partial<CanvasFrame>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'frame patch must be an object' }
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 0) {
    return { ok: false, error: 'frame patch must not be empty' }
  }
  const patch: Record<string, number | string> = Object.create(null)
  for (const key of keys) {
    if (!CANVAS_FRAME_KEYS.has(key)) {
      return { ok: false, error: `Unknown frame key "${key}"` }
    }
    const val = record[key]
    if (key === 'groupId') {
      if (!canvasId(val)) {
        return { ok: false, error: 'frame groupId must be a 1-128 char identifier' }
      }
      patch.groupId = val
      continue
    }
    const num = asNumber(val)
    if (num === undefined) {
      return { ok: false, error: `frame ${key} must be a finite number` }
    }
    if (key === 'z') {
      if (!Number.isInteger(num) || num < 0 || num > MAX_CANVAS_FRAME_Z) {
        return { ok: false, error: `frame z must be an integer in [0, ${MAX_CANVAS_FRAME_Z}]` }
      }
    } else if (key === 'x' || key === 'y') {
      if (Math.abs(num) > MAX_CANVAS_COORDINATE) {
        return {
          ok: false,
          error: `frame ${key} must stay within ±${MAX_CANVAS_COORDINATE} CSS px`
        }
      }
    } else {
      const min = key === 'width' ? MIN_FRAME_WIDTH : MIN_FRAME_HEIGHT
      if (num < min || num > MAX_CANVAS_FRAME_EXTENT) {
        return {
          ok: false,
          error: `frame ${key} must be within [${min}, ${MAX_CANVAS_FRAME_EXTENT}] CSS px`
        }
      }
    }
    patch[key] = num
  }
  return { ok: true, value: patch as Partial<CanvasFrame> }
}

interface CanvasScopeError {
  code: 'CAPABILITY_INVALID_PARAMS' | 'CAPABILITY_FORBIDDEN' | 'CAPABILITY_UNAVAILABLE'
  error: string
}

function canvasScopeFailure(error: CanvasScopeError): IpcResult<never> {
  return { success: false, code: error.code, error: error.error }
}

/**
 * A shared connection must have a frame for the active project.
 * A caller may assert the project it believes is active; any other project is forbidden.
 */
function canvasScopeRejection(
  params: Record<string, JsonValue>,
  options: { requireConnection: boolean }
): CanvasScopeError | null {
  const view = canvasView()
  const activeProjectId = view.projectId
  const requested = params.projectId
  if (requested !== undefined) {
    if (!canvasId(requested)) {
      return {
        code: 'CAPABILITY_INVALID_PARAMS',
        error: 'projectId must be a string when provided'
      }
    }
    if (requested !== activeProjectId) {
      return {
        code: 'CAPABILITY_FORBIDDEN',
        error: 'Terminal canvas is scoped to the active project'
      }
    }
  }
  if (!activeProjectId) {
    return {
      code: 'CAPABILITY_UNAVAILABLE',
      error: 'No active project for the terminal canvas'
    }
  }
  if (!view.connected && (options.requireConnection || view.canvas.scope !== null)) {
    return {
      code: 'CAPABILITY_UNAVAILABLE',
      error: 'Terminal canvas is not connected for the active project'
    }
  }
  return null
}

function updateProjectContainer(params: Record<string, JsonValue>): IpcResult<JsonValue> {
  const { adapter, projectId, container } = canvasView()
  const unavailable = {
    success: false,
    code: 'CAPABILITY_UNAVAILABLE',
    error: 'Project container unavailable'
  } as const
  if (!adapter || !container) return unavailable
  const action = params.move !== undefined ? 'move' : 'arrange'
  if (Object.keys(params).some((key) => key !== 'projectId' && key !== action))
    return canvasInvalidParams('Provide exactly one of frames, move or arrange')
  try {
    if (action === 'move') {
      const delta = asRecord(params.move)
      const x = asNumber(delta.x)
      const y = asNumber(delta.y)
      if (
        Object.keys(delta).length !== 2 ||
        x === undefined ||
        y === undefined ||
        [x, y, container.x + x, container.y + y].some((n) => Math.abs(n) > MAX_CANVAS_COORDINATE)
      )
        return canvasInvalidParams('Invalid project move delta')
      adapter.moveProject(projectId, { x, y })
    } else {
      if (params.arrange !== true) return canvasInvalidParams('arrange must be true')
      adapter.arrangeProjects(projectId)
    }
    const next = canvasView()
    if (next.adapter !== adapter || next.projectId !== projectId || !next.container)
      return unavailable
    return { success: true, data: { scope: projectId, container: next.container } }
  } catch {
    void logFrontendError({
      level: 'warn',
      source: 'plugin-api',
      message: `Canvas ${action} failed`
    })
    return unavailable
  }
}

const passthroughDecoder: IpcDataDecoder<JsonValue> = (value) => value as JsonValue

function asRecord(value: unknown): Record<string, JsonValue> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

export function normalizeCapabilityOp(op: string): string {
  const trimmed = op.trim()
  return PART_C_ALIASES[trimmed] ?? trimmed
}

export function isSecretExcludedOp(op: string): boolean {
  const lower = normalizeCapabilityOp(op).toLowerCase()
  return (
    lower.startsWith('se.credentials.') ||
    lower.startsWith('credentials.') ||
    lower.startsWith('se.securestorage.') ||
    lower.startsWith('secure_storage.') ||
    lower.startsWith('se.webviewstoragehandoff.') ||
    lower.startsWith('webview_storage_handoff.') ||
    lower.endsWith('.getsecret') ||
    lower.endsWith('.setsecret') ||
    lower.endsWith('.setchannelkey') ||
    lower.endsWith('.pairingcode') ||
    lower.endsWith('.rotateclaim') ||
    lower.endsWith('.createaskpass') ||
    lower.endsWith('.rotatecredential') ||
    lower === 'se.remote.desktop.unlock'
  )
}

export function isWhitelistedEventTopic(topicPattern: string): boolean {
  const trimmed = topicPattern.trim()
  if (!trimmed || trimmed.length > 128 || trimmed === '*') return false
  if (!/^[A-Za-z0-9._*-]+$/.test(trimmed)) return false
  return HOST_WHITELISTED_EVENT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

function topicMatches(pattern: string, topic: string): boolean {
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -2)
    return topic === prefix || topic.startsWith(`${prefix}.`)
  }
  return pattern === topic
}

/** Recursively strips any secret fields before payloads reach a plugin WebView. */
export function redactRendererPayload(value: JsonValue): JsonValue {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => redactRendererPayload(item))
  const out: Record<string, JsonValue> = {}
  for (const [key, val] of Object.entries(value)) {
    const lower = key.toLowerCase()
    if (lower === 'headers' || lower === 'env' || lower === 'envvars') {
      const present =
        val !== null &&
        typeof val === 'object' &&
        (Array.isArray(val) ? val.length > 0 : Object.keys(val).length > 0)
      out[lower === 'headers' ? 'hasHeaders' : 'hasEnv'] = present
      continue
    }
    const isBoolFlag =
      lower.startsWith('has') || lower === 'configured' || lower === 'authenticated'
    if (!isBoolFlag && SECRET_KEY_PATTERNS.some((pattern) => lower.includes(pattern))) {
      const flagName =
        lower.includes('apikey') || lower.includes('api_key')
          ? 'hasApiKey'
          : lower.includes('token') || lower.includes('bearer')
            ? 'hasToken'
            : lower.includes('password')
              ? 'hasPassword'
              : 'hasSecret'
      out[flagName] = Boolean(val)
      continue
    }
    out[key] = redactRendererPayload(val)
  }
  return out
}

function projectSummaryDto(project: Project): Record<string, JsonValue> {
  return {
    id: project.id,
    name: project.name,
    color: project.color,
    path: project.path ?? null,
    isActive: project.isActive ?? false,
    isArchived: project.isArchived ?? false,
    defaultShell: project.defaultShell ?? null,
    hasEnvVars: Boolean(project.envVars && project.envVars.length > 0),
    worktreeCount: project.worktrees?.length ?? 0
  }
}

function defaultInvokeCommand<T = JsonValue>(
  command: string,
  args?: Record<string, unknown>
): Promise<IpcResult<T>> {
  return invokeDecodedIpcResult<T>(command, passthroughDecoder as IpcDataDecoder<T>, args)
}

function parseChallengeSummary(
  op: string,
  pluginId: string,
  rawError?: string
): { scope: string; summary: string } {
  if (rawError) {
    try {
      const parsed = JSON.parse(rawError) as { scope?: string; summary?: string }
      if (typeof parsed.summary === 'string' && parsed.summary.length > 0) {
        return {
          scope: typeof parsed.scope === 'string' ? parsed.scope : 'host',
          summary: parsed.summary
        }
      }
    } catch {
      /* Fall back to formatted challenge summary below. */
    }
  }
  return {
    scope: RENDERER_GROUP_C_BY_OP.get(op)?.scope ?? 'host',
    summary: `Plugin "${pluginId}" requests permission to run "${op}".`
  }
}

// ============================================================================
// Group C Renderer Execution Engine
// ============================================================================

function executeRendererCapability(
  canonicalOp: string,
  params: Record<string, JsonValue>
): IpcResult<JsonValue> {
  switch (canonicalOp) {
    // --- Projects ---
    case 'se.projects.list': {
      const state = useProjectStore.getState()
      return {
        success: true,
        data: {
          activeProjectId: state.activeProjectId,
          activeGroupId: state.activeGroupId,
          projects: state.projects.map(projectSummaryDto),
          groups: state.groups.map((g) => ({
            id: g.id,
            name: g.name,
            projectIds: [...g.projectIds],
            color: g.color ?? null,
            preferredProjectId: g.preferredProjectId ?? null
          }))
        }
      }
    }
    case 'se.projects.active': {
      const state = useProjectStore.getState()
      const active = state.projects.find((p) => p.id === state.activeProjectId)
      return {
        success: true,
        data: {
          activeProjectId: state.activeProjectId,
          project: active ? projectSummaryDto(active) : null
        }
      }
    }
    case 'se.projects.create': {
      const name = asString(params.name)
      if (!name) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing project name' }
      }
      const color = (asString(params.color) ?? 'blue') as ProjectColor
      const path = asString(params.path)
      const defaultShell = asString(params.defaultShell)
      const created = useProjectStore.getState().addProject(name, color, path, defaultShell)
      return { success: true, data: projectSummaryDto(created) }
    }
    case 'se.projects.update': {
      const id = asString(params.id) ?? asString(params.projectId)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing project id' }
      }
      const updates: Partial<Project> = {}
      const name = asString(params.name)
      if (name) updates.name = name
      const color = asString(params.color)
      if (color) updates.color = color as ProjectColor
      const defaultShell = asString(params.defaultShell)
      if (defaultShell) updates.defaultShell = defaultShell
      useProjectStore.getState().updateProject(id, updates)
      const updated = useProjectStore.getState().projects.find((p) => p.id === id)
      return {
        success: true,
        data: updated ? projectSummaryDto(updated) : { id, updated: false }
      }
    }
    case 'se.projects.delete': {
      const id = asString(params.id) ?? asString(params.projectId)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing project id' }
      }
      useProjectStore.getState().deleteProject(id)
      return { success: true, data: { id, deleted: true } }
    }
    case 'se.projects.archive': {
      const id = asString(params.id) ?? asString(params.projectId)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing project id' }
      }
      useProjectStore.getState().archiveProject(id)
      return { success: true, data: { id, archived: true } }
    }
    case 'se.projects.restore': {
      const id = asString(params.id) ?? asString(params.projectId)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing project id' }
      }
      useProjectStore.getState().restoreProject(id)
      return { success: true, data: { id, restored: true } }
    }
    case 'se.projects.select': {
      const id = asString(params.id) ?? asString(params.projectId)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing project id' }
      }
      useProjectStore.getState().selectProject(id)
      return {
        success: true,
        data: { activeProjectId: useProjectStore.getState().activeProjectId }
      }
    }
    case 'se.projects.moveToGroup': {
      const projectId = asString(params.projectId) ?? asString(params.id)
      if (!projectId) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing projectId' }
      }
      const targetGroupId = params.groupId === null ? null : (asString(params.groupId) ?? null)
      const index = asNumber(params.index)
      useProjectStore.getState().moveProjectToGroup(projectId, targetGroupId, index)
      return { success: true, data: { projectId, groupId: targetGroupId } }
    }
    case 'se.projects.reorder': {
      const ids = asStringArray(params.projectIds ?? params.ids)
      useProjectStore.getState().reorderProjects(ids)
      return { success: true, data: { count: ids.length } }
    }
    case 'se.projects.groups.add': {
      const name = asString(params.name)
      if (!name) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing group name' }
      }
      const id = useProjectStore.getState().addGroup(name)
      return { success: true, data: { id, name } }
    }
    case 'se.projects.groups.rename': {
      const id = asString(params.id) ?? asString(params.groupId)
      const name = asString(params.name)
      if (!id || !name) {
        return {
          success: false,
          code: 'CAPABILITY_INVALID_PARAMS',
          error: 'Missing group id or name'
        }
      }
      useProjectStore.getState().renameGroup(id, name)
      return { success: true, data: { id, name } }
    }
    case 'se.projects.groups.remove': {
      const id = asString(params.id) ?? asString(params.groupId)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing group id' }
      }
      const deleteProjects = asBoolean(params.deleteProjects) ?? false
      useProjectStore.getState().removeGroup(id, deleteProjects)
      return { success: true, data: { id, removed: true } }
    }
    case 'se.projects.groups.reorder': {
      const groupIds = asStringArray(params.groupIds)
      if (groupIds.length > 0) {
        useProjectStore.getState().reorderGroups(groupIds)
      }
      const groupId = asString(params.groupId)
      const projectIds = asStringArray(params.projectIds)
      if (groupId && projectIds.length > 0) {
        useProjectStore.getState().reorderProjectInGroup(groupId, projectIds)
      }
      return { success: true, data: { ok: true } }
    }

    // --- Settings ---
    case 'se.settings.get': {
      const settings = useAppSettingsStore.getState().settings
      return { success: true, data: settings as unknown as JsonValue }
    }
    case 'se.settings.set': {
      const rawPatch =
        params.updates && typeof params.updates === 'object' && !Array.isArray(params.updates)
          ? (params.updates as Record<string, JsonValue>)
          : params
      const patch: Partial<AppSettingsUpdate> = {}
      const appliedKeys: string[] = []
      for (const [key, value] of Object.entries(rawPatch)) {
        if (ALLOWED_SETTINGS_KEYS.has(key as keyof AppSettings)) {
          ;(patch as Record<string, unknown>)[key] = value
          appliedKeys.push(key)
        }
      }
      if (appliedKeys.length === 0) {
        return {
          success: false,
          code: 'CAPABILITY_INVALID_PARAMS',
          error: 'No allowed setting keys provided'
        }
      }
      useAppSettingsStore.getState().updateSettings(patch)
      return {
        success: true,
        data: {
          updatedKeys: appliedKeys,
          settings: useAppSettingsStore.getState().settings as unknown as JsonValue
        }
      }
    }
    case 'se.settings.reset': {
      useAppSettingsStore.getState().resetToDefaults()
      return {
        success: true,
        data: useAppSettingsStore.getState().settings as unknown as JsonValue
      }
    }

    // --- Theme ---
    case 'se.theme.get': {
      const settings = useAppSettingsStore.getState().settings
      const effectiveThemeId = getEffectiveThemeId(settings.colorTheme, settings.appearanceMode)
      return {
        success: true,
        data: {
          colorTheme: settings.colorTheme,
          appearanceMode: settings.appearanceMode,
          effectiveThemeId,
          terminalColorTheme: settings.terminalColorTheme ?? null,
          snapshot:
            typeof document !== 'undefined' ? (collectTheme(1) as unknown as JsonValue) : null
        }
      }
    }
    case 'se.theme.list': {
      const custom = getCustomColorThemes().map((t) => ({
        id: t.id,
        name: t.name,
        appearance: t.appearance,
        custom: true
      }))
      const builtIn = COLOR_THEME_LIST.map((t) => ({
        id: t.id,
        name: t.name,
        appearance: t.appearance,
        custom: false
      }))
      return { success: true, data: { themes: [...builtIn, ...custom] } }
    }
    case 'se.theme.set': {
      const themeId = asString(params.themeId) ?? asString(params.colorTheme)
      const appearanceMode = asString(params.appearanceMode) as
        | AppSettings['appearanceMode']
        | undefined
      const updates: AppSettingsUpdate = {}
      if (themeId) updates.colorTheme = themeId
      if (appearanceMode && ['light', 'dark', 'system'].includes(appearanceMode)) {
        updates.appearanceMode = appearanceMode
      }
      if (Object.keys(updates).length === 0) {
        return {
          success: false,
          code: 'CAPABILITY_INVALID_PARAMS',
          error: 'Missing themeId or appearanceMode'
        }
      }
      useAppSettingsStore.getState().updateSettings(updates)
      const next = useAppSettingsStore.getState().settings
      const effectiveThemeId = getEffectiveThemeId(next.colorTheme, next.appearanceMode)
      if (typeof document !== 'undefined') {
        applyColorTheme(effectiveThemeId)
      }
      return {
        success: true,
        data: {
          colorTheme: next.colorTheme,
          appearanceMode: next.appearanceMode,
          effectiveThemeId
        }
      }
    }

    // --- Shortcuts ---
    case 'se.shortcuts.list': {
      const state = useKeyboardShortcutsStore.getState()
      return {
        success: true,
        data: {
          schemeId: state.schemeId,
          terminalShortcutPolicy: state.terminalShortcutPolicy,
          shortcuts: state.shortcuts as unknown as JsonValue
        }
      }
    }
    case 'se.shortcuts.set': {
      const id = asString(params.id) ?? asString(params.actionId)
      const customKey = typeof params.customKey === 'string' ? params.customKey : undefined
      if (!id || customKey === undefined) {
        return {
          success: false,
          code: 'CAPABILITY_INVALID_PARAMS',
          error: 'Missing shortcut id or customKey'
        }
      }
      useKeyboardShortcutsStore.getState().updateShortcut(id, customKey)
      return { success: true, data: { id, customKey } }
    }
    case 'se.shortcuts.reset': {
      const id = asString(params.id) ?? asString(params.actionId)
      if (id) {
        useKeyboardShortcutsStore.getState().resetShortcut(id)
        return { success: true, data: { reset: id } }
      }
      useKeyboardShortcutsStore.getState().resetAllShortcuts()
      return { success: true, data: { reset: 'all' } }
    }
    case 'se.shortcuts.scheme.apply': {
      const schemeId = asString(params.schemeId)
      if (!schemeId) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing schemeId' }
      }
      useKeyboardShortcutsStore.getState().applyScheme(schemeId)
      return {
        success: true,
        data: { schemeId: useKeyboardShortcutsStore.getState().schemeId }
      }
    }

    // --- Layout / Rail / Sidebar / Context Bar / Workspace ---
    case 'se.ui.sidebar.get':
      return { success: true, data: { visible: useSidebarStore.getState().isVisible } }
    case 'se.ui.sidebar.set':
    case 'se.ui.sidebar.visibility': {
      const visible = asBoolean(params.visible)
      if (visible === undefined) {
        useSidebarStore.getState().toggleVisibility()
      } else {
        useSidebarStore.getState().setVisible(visible)
      }
      return { success: true, data: { visible: useSidebarStore.getState().isVisible } }
    }
    case 'se.ui.rail.get':
      return {
        success: true,
        data: useNavigationStore.getState().layout as unknown as JsonValue
      }
    case 'se.ui.rail.set': {
      const hydrated = useNavigationStore.getState().hydrateLayout(params.layout ?? params)
      return { success: true, data: hydrated as unknown as JsonValue }
    }
    case 'se.ui.rail.move': {
      const id = asString(params.id) as RailItemId | undefined
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing rail item id' }
      }
      const delta = asNumber(params.delta)
      const index = asNumber(params.index)
      const feedback =
        delta === -1 || delta === 1
          ? useNavigationStore.getState().moveItemBy(id, delta)
          : index !== undefined
            ? useNavigationStore.getState().moveItemToIndex(id, index)
            : null
      if (!feedback) {
        return {
          success: false,
          code: 'CAPABILITY_INVALID_PARAMS',
          error: 'Provide delta (-1|1) or index'
        }
      }
      return { success: true, data: feedback as unknown as JsonValue }
    }
    case 'se.ui.rail.pin': {
      const id = asString(params.id) as RailItemId | undefined
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing rail item id' }
      }
      const feedback = useNavigationStore.getState().pinUtility(id)
      return { success: true, data: feedback as unknown as JsonValue }
    }
    case 'se.ui.rail.dividers': {
      const action = asString(params.action) ?? 'toggle'
      const nav = useNavigationStore.getState()
      if (action === 'insert') {
        const idx = asNumber(params.beforeEntryIndex) ?? 0
        nav.insertDivider(idx)
      } else if (action === 'remove') {
        const id = asString(params.id) as RailDividerId | undefined
        if (!id) {
          return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing divider id' }
        }
        nav.removeDivider(id)
      } else {
        const id = asString(params.id) as RailDividerId | undefined
        if (!id) {
          return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing divider id' }
        }
        nav.toggleDivider(id)
      }
      return { success: true, data: useNavigationStore.getState().layout as unknown as JsonValue }
    }
    case 'se.ui.contextBar.get':
      return {
        success: true,
        data: useContextBarSettingsStore.getState().settings as unknown as JsonValue
      }
    case 'se.ui.contextBar.set': {
      const element = asString(params.element) as keyof ContextBarSettings | undefined
      const store = useContextBarSettingsStore.getState()
      if (element && ALLOWED_CONTEXT_BAR_KEYS.has(element)) {
        const enabled = asBoolean(params.enabled)
        if (enabled === undefined) {
          store.toggleElement(element)
        } else {
          store.setSettings({ ...store.settings, [element]: enabled })
        }
      } else {
        const next = { ...store.settings }
        let changed = false
        for (const key of ALLOWED_CONTEXT_BAR_KEYS) {
          const val = asBoolean(params[key])
          if (val !== undefined) {
            next[key] = val
            changed = true
          }
        }
        if (!changed) {
          return {
            success: false,
            code: 'CAPABILITY_INVALID_PARAMS',
            error: 'Missing valid context bar field'
          }
        }
        store.setSettings(next)
      }
      return {
        success: true,
        data: useContextBarSettingsStore.getState().settings as unknown as JsonValue
      }
    }
    case 'se.workspace.layout': {
      const ws = useWorkspaceStore.getState()
      return {
        success: true,
        data: {
          activePaneId: ws.activePaneId,
          fullscreenPaneId: ws.fullscreenPaneId,
          panes: getAllLeafPanes(ws.root).map((pane) => ({
            id: pane.id,
            activeTabId: pane.activeTabId,
            tabCount: pane.tabs.length,
            tabs: pane.tabs as unknown as JsonValue
          }))
        }
      }
    }
    case 'se.workspace.layout.reset': {
      const target = params.target === undefined ? 'panes' : params.target
      if (typeof target !== 'string' || !CANVAS_RESET_TARGETS.has(target)) {
        return canvasInvalidParams('target must be one of panes, canvas, all')
      }
      const rejected = canvasScopeRejection(params, { requireConnection: target !== 'panes' })
      if (rejected) return canvasScopeFailure(rejected)
      const reset = { panes: false, mode: false, camera: false }
      if (target === 'panes' || target === 'all') {
        useWorkspaceStore.getState().resetLayout()
        reset.panes = true
      }
      if (target === 'canvas' || target === 'all') {
        // Window geometry is never destroyed by a reset: live terminals keep their frames.
        const canvas = useTerminalCanvasStore.getState()
        canvas.setMode('split')
        canvas.setCamera({ ...DEFAULT_CANVAS_CAMERA })
        reset.mode = true
        reset.camera = true
      }
      return { success: true, data: { reset: true, target, ...reset } }
    }
    case 'se.workspace.layout.canvas.get': {
      const rejected = canvasScopeRejection(params, { requireConnection: false })
      // Reads stay callable without a connected canvas (frames/selected come back empty).
      if (rejected && rejected.code !== 'CAPABILITY_UNAVAILABLE') {
        return canvasScopeFailure(rejected)
      }
      const view = canvasView()
      const { canvas, connected, scope, projectId: activeProjectId } = view
      const frames = connected ? canvasFramesDto(view) : {}
      return {
        success: true,
        data: {
          scope,
          activeProjectId,
          ...(view.adapter ? { container: view.container } : {}),
          connected,
          mode: canvas.mode,
          camera: canvasCameraDto(connected ? canvas.camera : DEFAULT_CANVAS_CAMERA),
          frames,
          selected: canvas.selected.filter((id) => canvasId(id) && Object.hasOwn(frames, id)),
          frameCount: Object.keys(frames).length,
          limits: CANVAS_PLUGIN_LIMITS
        } satisfies SpatialCanvasSnapshot
      }
    }
    case 'se.workspace.layout.mode.set': {
      const mode = params.mode
      if (typeof mode !== 'string' || !CANVAS_MODES.has(mode)) {
        return canvasInvalidParams('mode must be "split" or "canvas"')
      }
      // Switching the layout mode does not require a connected canvas (the host connects
      // on demand), but it must never target a canvas scoped to another project.
      const rejected = canvasScopeRejection(params, { requireConnection: false })
      if (rejected) return canvasScopeFailure(rejected)
      useTerminalCanvasStore.getState().setMode(mode as TerminalCanvasState['mode'])
      const next = canvasView()
      return { success: true, data: { mode: next.canvas.mode, scope: next.scope } }
    }
    case 'se.workspace.layout.camera.set': {
      const camera = validateCanvasCamera(params.camera)
      if (!camera.ok) return canvasInvalidParams(camera.error)
      const rejected = canvasScopeRejection(params, { requireConnection: true })
      if (rejected) return canvasScopeFailure(rejected)
      useTerminalCanvasStore.getState().setCamera(camera.value)
      return {
        success: true,
        data: {
          camera: canvasCameraDto(useTerminalCanvasStore.getState().camera),
          scope: canvasView().scope
        }
      }
    }
    case 'se.workspace.layout.frames.update': {
      if (params.move !== undefined || params.arrange !== undefined) {
        const rejected = canvasScopeRejection(params, { requireConnection: true })
        if (rejected) return canvasScopeFailure(rejected)
        return updateProjectContainer(params)
      }
      const patchesParam = params.frames
      if (!patchesParam || typeof patchesParam !== 'object' || Array.isArray(patchesParam)) {
        return canvasInvalidParams('frames must be an object keyed by frame id')
      }
      const ids = Object.keys(patchesParam)
      if (ids.length === 0) {
        return canvasInvalidParams('frames must contain at least one patch')
      }
      if (ids.length > MAX_CANVAS_FRAME_PATCHES) {
        return canvasInvalidParams(
          `frames accepts at most ${MAX_CANVAS_FRAME_PATCHES} patches per call`
        )
      }
      const patches: Record<string, Partial<CanvasFrame>> = Object.create(null)
      for (const id of ids) {
        if (!canvasId(id)) {
          return canvasInvalidParams('Invalid frame id')
        }
        const patch = validateCanvasFramePatch(patchesParam[id])
        if (!patch.ok) return canvasInvalidParams(patch.error)
        patches[id] = patch.value
      }
      const rejected = canvasScopeRejection(params, { requireConnection: true })
      if (rejected) return canvasScopeFailure(rejected)
      const view = canvasView()
      if (!ids.every(view.owns)) {
        return canvasInvalidParams('frames may only patch frames that exist in the active canvas')
      }
      useTerminalCanvasStore.getState().updateFrames(patches)
      const next = canvasView()
      if (next.projectId !== view.projectId || next.adapter !== view.adapter)
        return canvasScopeFailure({
          code: 'CAPABILITY_UNAVAILABLE',
          error: 'Canvas changed during update'
        })
      return { success: true, data: { scope: next.scope, frames: canvasFramesDto(next, ids) } }
    }
    case 'se.workspace.tabs.list': {
      const ws = useWorkspaceStore.getState()
      const spatial = getSpatialCanvasAdapter()
      const spatialView = spatial ? canvasView() : null
      if (spatial && !spatialView?.connected) {
        return { success: true, data: { activePaneId: null, tabs: [] } }
      }
      const tabs = getAllLeafPanes(ws.root).flatMap((pane) =>
        pane.tabs.map((tab) => ({
          paneId: pane.id,
          active: pane.activeTabId === tab.id,
          tab: tab as unknown as JsonValue
        }))
      )
      const visibleTabs = spatialView
        ? tabs.filter(({ tab }) => {
            const raw = tab as unknown as { type?: string; id?: string; terminalId?: string }
            const cardId = raw.type === 'terminal' ? raw.terminalId : `widget:${raw.id ?? ''}`
            return typeof cardId === 'string' && spatialView.owns(cardId)
          })
        : tabs
      const activePaneId = visibleTabs.some((entry) => entry.paneId === ws.activePaneId)
        ? ws.activePaneId
        : null
      return { success: true, data: { activePaneId, tabs: visibleTabs } }
    }
    case 'se.workspace.tab.close': {
      const tabId = asString(params.tabId)
      const ws = useWorkspaceStore.getState()
      const paneId = asString(params.paneId) ?? ws.activePaneId
      if (!tabId) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing tabId' }
      }
      const closed = ws.closeTab(paneId, tabId)
      return {
        success: true,
        data: { closed: closed ? (closed as unknown as JsonValue) : null }
      }
    }
    case 'se.workspace.tab.activate': {
      const tabId = asString(params.tabId)
      const ws = useWorkspaceStore.getState()
      const paneId = asString(params.paneId) ?? ws.activePaneId
      if (!tabId) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing tabId' }
      }
      ws.setActiveTab(paneId, tabId)
      ws.setActivePane(paneId)
      return { success: true, data: { paneId, tabId } }
    }

    // --- Browser tabs ---
    case 'se.browser.tabs.list': {
      const tabs = Array.from(useBrowserSessionStore.getState().tabs.values()).map((tab) => ({
        id: tab.id,
        url: tab.url,
        title: tab.title,
        loading: tab.loading,
        canGoBack: tab.canGoBack,
        canGoForward: tab.canGoForward
      }))
      return { success: true, data: { tabs } }
    }

    // --- Terminal UI list/select/close/reopen (strictly strips `claim` & transcripts!) ---
    case 'se.terminal.ui.list': {
      const state = useTerminalStore.getState()
      const terminals = state.terminals.map((t) => ({
        id: t.id,
        name: t.name,
        projectId: t.projectId ?? null,
        cwd: t.cwd ?? null,
        gitBranch: t.gitBranch ?? null,
        lastExitCode: t.lastExitCode ?? null,
        healthStatus: t.healthStatus ?? null,
        agentState: t.agentState ?? null,
        isHidden: t.isHidden ?? false
      }))
      return {
        success: true,
        data: { activeTerminalId: state.activeTerminalId, terminals }
      }
    }
    case 'se.terminal.ui.select': {
      const id = asString(params.terminalId) ?? asString(params.id)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing terminalId' }
      }
      useTerminalStore.getState().selectTerminal(id)
      return {
        success: true,
        data: { activeTerminalId: useTerminalStore.getState().activeTerminalId }
      }
    }
    case 'se.terminal.ui.close': {
      const id = asString(params.terminalId) ?? asString(params.id)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing terminalId' }
      }
      void useTerminalStore.getState().closeTerminalView(id)
      return { success: true, data: { terminalId: id, closedView: true } }
    }
    case 'se.terminal.ui.reopen': {
      const id = asString(params.terminalId) ?? asString(params.id)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing terminalId' }
      }
      useTerminalStore.getState().reopenTerminalView(id)
      return { success: true, data: { terminalId: id, reopenedView: true } }
    }

    // --- Attention Queue ---
    case 'se.attention.list': {
      const state = useAttentionStore.getState()
      const includeRead = asBoolean(params.includeRead) ?? false
      const includeMuted = asBoolean(params.includeMuted) ?? false
      const ordered = selectOrderedAttentionItems(state.items, state.mutedScopeIds, {
        includeRead,
        includeMuted
      })
      return {
        success: true,
        data: {
          items: ordered as unknown as JsonValue,
          total: ordered.length
        }
      }
    }
    case 'se.attention.markRead': {
      const id = asString(params.id)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing attention id' }
      }
      useAttentionStore.getState().markRead(id)
      return { success: true, data: { id, read: true } }
    }
    case 'se.attention.markAllRead': {
      useAttentionStore.getState().markAllRead()
      return { success: true, data: { markedAllRead: true } }
    }
    case 'se.attention.dismiss': {
      const id = asString(params.id)
      if (!id) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing attention id' }
      }
      useAttentionStore.getState().dismissItem(id)
      return { success: true, data: { id, dismissed: true } }
    }
    case 'se.attention.clearDone': {
      useAttentionStore.getState().clearDone()
      return { success: true, data: { cleared: true } }
    }

    // --- Command Palette ---
    case 'se.commandPalette.list': {
      const shortcuts = useKeyboardShortcutsStore.getState().shortcuts
      const commands = Object.values(shortcuts).map((entry) => ({
        id: entry.id,
        label: entry.label,
        description: entry.description ?? null,
        shortcut: entry.customKey ?? entry.defaultKey
      }))
      return { success: true, data: { commands } }
    }
    case 'se.commandPalette.execute': {
      const commandId = asString(params.commandId) ?? asString(params.id)
      if (!commandId) {
        return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing commandId' }
      }
      if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('se:plugin-command-palette-execute', {
            detail: { commandId }
          })
        )
      }
      return { success: true, data: { commandId, dispatched: true } }
    }

    default:
      return {
        success: false,
        code: 'CAPABILITY_UNKNOWN',
        error: `Unsupported renderer capability "${canonicalOp}"`
      }
  }
}

// ============================================================================
// Live Renderer Store Event Subscription Fan-Out
// ============================================================================

interface SessionSubscription {
  subscriptionId: string
  pluginId: string
  topics: string[]
  onEvent: (event: HostEventPayload) => void
}

export class HostEventSubscriptionManager {
  private readonly subscriptions = new Map<string, SessionSubscription>()
  private readonly unsubscribers: Array<() => void> = []
  private sequence = 0
  private revisions = {
    project: 0,
    settings: 0,
    theme: 0,
    shortcuts: 0,
    layout: 0,
    terminal: 0,
    attention: 0,
    agentHooks: 0
  }
  private started = false

  subscribe(
    pluginId: string,
    topics: string[],
    onEvent: (event: HostEventPayload) => void
  ): IpcResult<{ subscriptionId: string; topics: string[]; currentSequence: number }> {
    if (!pluginId.trim()) {
      return { success: false, code: 'CAPABILITY_INVALID_PARAMS', error: 'Missing pluginId' }
    }
    if (topics.length === 0 || topics.length > 32) {
      return {
        success: false,
        code: 'CAPABILITY_INVALID_PARAMS',
        error: 'topics must contain between 1 and 32 entries'
      }
    }
    const normalized: string[] = []
    for (const raw of topics) {
      const trimmed = raw.trim()
      if (!isWhitelistedEventTopic(trimmed)) {
        return {
          success: false,
          code: 'CAPABILITY_FORBIDDEN',
          error: `Event topic "${trimmed}" is not whitelisted`
        }
      }
      if (!normalized.includes(trimmed)) normalized.push(trimmed)
    }

    this.ensureStoreListeners()
    const subscriptionId = `sub-${++this.sequence}-${Math.random().toString(36).slice(2, 10)}`
    this.subscriptions.set(subscriptionId, {
      subscriptionId,
      pluginId,
      topics: normalized,
      onEvent
    })

    return {
      success: true,
      data: {
        subscriptionId,
        topics: normalized,
        currentSequence: this.sequence
      }
    }
  }

  unsubscribe(pluginId: string, subscriptionId: string): boolean {
    const existing = this.subscriptions.get(subscriptionId)
    if (!existing || existing.pluginId !== pluginId) return false
    this.subscriptions.delete(subscriptionId)
    if (this.subscriptions.size === 0) {
      this.teardownStoreListeners()
    }
    return true
  }

  publish(topic: string, payload: JsonValue): number {
    if (!isWhitelistedEventTopic(topic)) return this.sequence
    const safePayload = redactRendererPayload(payload)
    const seq = ++this.sequence
    const timestampMs = Date.now()
    for (const sub of this.subscriptions.values()) {
      if (sub.topics.some((pattern) => topicMatches(pattern, topic))) {
        try {
          sub.onEvent({
            subscriptionId: sub.subscriptionId,
            sequence: seq,
            topic,
            timestampMs,
            payload: safePayload
          })
        } catch {
          /* Never allow one broken subscriber callback to break others. */
        }
      }
    }
    return seq
  }

  disposePlugin(pluginId: string): void {
    for (const [id, sub] of this.subscriptions.entries()) {
      if (sub.pluginId === pluginId) this.subscriptions.delete(id)
    }
    if (this.subscriptions.size === 0) {
      this.teardownStoreListeners()
    }
  }

  dispose(): void {
    this.subscriptions.clear()
    this.teardownStoreListeners()
  }

  private ensureStoreListeners(): void {
    if (this.started) return
    this.started = true

    this.unsubscribers.push(
      useProjectStore.subscribe((state, prev) => {
        if (state.activeProjectId !== prev.activeProjectId) {
          this.publish('project.active.changed', {
            revision: ++this.revisions.project,
            projectId: state.activeProjectId
          })
        }
        if (state.projects !== prev.projects || state.groups !== prev.groups) {
          this.publish('project.changed', {
            revision: ++this.revisions.project,
            projectCount: state.projects.length,
            groupCount: state.groups.length
          })
        }
      }),
      useTerminalStore.subscribe((state, prev) => {
        if (
          state.activeTerminalId !== prev.activeTerminalId ||
          state.terminals.length !== prev.terminals.length
        ) {
          this.publish('terminal.changed', {
            revision: ++this.revisions.terminal,
            activeTerminalId: state.activeTerminalId,
            terminalCount: state.terminals.length
          })
        }
      }),
      useAttentionStore.subscribe((state, prev) => {
        if (state.items !== prev.items || state.mutedScopeIds !== prev.mutedScopeIds) {
          const ordered = selectOrderedAttentionItems(state.items, state.mutedScopeIds)
          this.publish('attention.changed', {
            revision: ++this.revisions.attention,
            unreadCount: ordered.length,
            itemIds: ordered.map((item) => item.id)
          })
        }
      }),
      useAgentHookStateStore.subscribe((state, prev) => {
        if (state.currentRevision !== prev.currentRevision) {
          this.publish('agentHooks.stateChanged', {
            revision: ++this.revisions.agentHooks,
            hostRevision: state.currentRevision,
            terminalIds: Object.values(state.states).map((s) => s.terminal_id)
          })
        }
      }),
      useWorkspaceStore.subscribe((state, prev) => {
        if (state.root !== prev.root || state.activePaneId !== prev.activePaneId) {
          this.publish('layout.changed', {
            revision: ++this.revisions.layout,
            area: 'workspace',
            activePaneId: state.activePaneId
          })
        }
      }),
      // Camera/frame drags mutate the canvas store many times per second: only mode and
      // scope transitions are fanned out, never per-frame geometry.
      useTerminalCanvasStore.subscribe((state, prev) => {
        if (state.mode !== prev.mode || state.scope !== prev.scope) {
          this.publish('layout.changed', {
            revision: ++this.revisions.layout,
            area: 'canvas',
            mode: state.mode,
            scope: canvasView().scope
          } satisfies SpatialCanvasEvent)
        }
      }),
      useSidebarStore.subscribe((state, prev) => {
        if (state.isVisible !== prev.isVisible) {
          this.publish('layout.changed', {
            revision: ++this.revisions.layout,
            area: 'sidebar',
            visible: state.isVisible
          })
        }
      }),
      useNavigationStore.subscribe((state, prev) => {
        if (state.layout.revision !== prev.layout.revision) {
          this.publish('layout.changed', {
            revision: ++this.revisions.layout,
            area: 'rail',
            railRevision: state.layout.revision
          })
        }
      }),
      useAppSettingsStore.subscribe((state, prev) => {
        if (state.settings !== prev.settings) {
          const changedKeys = Object.keys(state.settings).filter(
            (key) =>
              state.settings[key as keyof AppSettings] !== prev.settings[key as keyof AppSettings]
          )
          if (changedKeys.length > 0) {
            this.publish('settings.changed', {
              revision: ++this.revisions.settings,
              keys: changedKeys
            })
          }
          if (
            state.settings.colorTheme !== prev.settings.colorTheme ||
            state.settings.appearanceMode !== prev.settings.appearanceMode
          ) {
            this.publish('theme.changed', {
              revision: ++this.revisions.theme,
              themeId: state.settings.colorTheme,
              mode: state.settings.appearanceMode
            })
          }
        }
      }),
      useKeyboardShortcutsStore.subscribe((state, prev) => {
        if (state.shortcuts !== prev.shortcuts || state.schemeId !== prev.schemeId) {
          this.publish('shortcuts.changed', {
            revision: ++this.revisions.shortcuts,
            schemeId: state.schemeId
          })
        }
      })
    )
  }

  private teardownStoreListeners(): void {
    if (!this.started) return
    this.started = false
    while (this.unsubscribers.length > 0) {
      const stop = this.unsubscribers.pop()
      stop?.()
    }
  }
}

const defaultEventManager = new HostEventSubscriptionManager()

// ============================================================================
// Main Entry Point for `bridge.ts`
// ============================================================================

async function confirmAndMintToken(
  session: HostGatewaySession,
  canonicalOp: string,
  challengeRawError: string | undefined,
  desktop: boolean,
  invokeCommand: <T = JsonValue>(
    command: string,
    args?: Record<string, unknown>
  ) => Promise<IpcResult<T>>,
  confirmModal: typeof requestConfirm
): Promise<IpcResult<string>> {
  const { scope, summary } = parseChallengeSummary(canonicalOp, session.pluginId, challengeRawError)
  const confirmed = await confirmModal({
    title: `Confirm plugin action: ${canonicalOp}`,
    message: `${summary}\n\nPlugin: ${session.pluginId}\nScope: ${scope}`,
    confirmLabel: 'Allow once',
    cancelLabel: 'Deny',
    variant: 'danger'
  })
  if (!confirmed) {
    return {
      success: false,
      code: 'CAPABILITY_CONFIRMATION_DENIED',
      error: `User denied confirmation for "${canonicalOp}"`
    }
  }
  if (!desktop) {
    return { success: true, data: `renderer-confirmed:${session.pluginId}:${canonicalOp}` }
  }
  const grant = await invokeCommand<{ confirmationToken?: string }>(
    'plugin_host_confirm_capability',
    {
      payload: {
        pluginId: session.pluginId,
        op: canonicalOp
      }
    }
  )
  if (!grant.success) {
    return {
      success: false,
      code: grant.code ?? 'CAPABILITY_CONFIRMATION_FAILED',
      error: grant.error ?? 'Failed to mint confirmation token'
    }
  }
  if (!grant.data?.confirmationToken) {
    return {
      success: false,
      code: 'CAPABILITY_CONFIRMATION_FAILED',
      error: 'Failed to mint confirmation token'
    }
  }
  return { success: true, data: grant.data.confirmationToken }
}

/**
 * Unified gateway handler called by `bridge.ts` for `host.capabilities`,
 * `host.invoke`, `host.subscribe`, and `host.unsubscribe`.
 */
export async function handleHostGatewayRequest(
  method: HostGatewayMethod,
  params: JsonValue,
  session: HostGatewaySession,
  deps: HostGatewayDependencies = {},
  onEvent?: (event: HostEventPayload) => void
): Promise<IpcResult<JsonValue>> {
  const desktop = (deps.isDesktop ?? isTauriContext)()
  const invokeCommand = deps.invokeCommand ?? defaultInvokeCommand
  const confirmModal = deps.confirmModal ?? requestConfirm
  const eventManager = deps.eventController ?? defaultEventManager
  const input = asRecord(params)

  switch (method) {
    case 'host.capabilities': {
      const group = asString(input.group)
      if (desktop) {
        const remote = await invokeCommand<JsonValue>('plugin_host_capabilities', {
          ...(group ? { group } : {})
        })
        if (remote.success) return remote
      }
      const filtered = RENDERER_GROUP_C_CATALOG.filter((cap) => !group || cap.group === group)
      return {
        success: true,
        data: {
          revision: getSpatialCanvasAdapter() ? '2026-12-15.canvas.v2' : '2026-12-15.canvas.v1',
          capabilities: filtered as unknown as JsonValue,
          eventTopics: [...HOST_WHITELISTED_EVENT_PREFIXES]
        }
      }
    }

    case 'host.invoke': {
      const rawOp = asString(input.op)
      if (!rawOp) {
        return {
          success: false,
          code: 'CAPABILITY_INVALID_PARAMS',
          error: 'Missing required `op` parameter'
        }
      }
      const canonicalOp = normalizeCapabilityOp(rawOp)
      if (isSecretExcludedOp(canonicalOp)) {
        return {
          success: false,
          code: 'CAPABILITY_SECRET_EXCLUDED',
          error: `Capability "${canonicalOp}" is secret-excluded and cannot be invoked`
        }
      }

      const opParams = asRecord(input.params)
      const rendererDescriptor = RENDERER_GROUP_C_BY_OP.get(canonicalOp)

      // Route Group C renderer-owned capabilities through authorization + store execution.
      if (rendererDescriptor) {
        // Bind implicit project scope before an asynchronous authorization/confirmation.
        const canvasOp = canonicalOp.startsWith('se.workspace.layout.')
        const activeProject = canvasOp ? useProjectStore.getState().activeProjectId : undefined
        const spatial = canvasOp ? getSpatialCanvasAdapter() : undefined
        let confirmationToken: string | undefined
        if (desktop) {
          let auth = await invokeCommand<JsonValue>('plugin_host_authorize_renderer_op', {
            payload: {
              pluginId: session.pluginId,
              op: canonicalOp
            }
          })
          if (!auth.success && auth.code === 'CAPABILITY_CONFIRMATION_REQUIRED') {
            const minted = await confirmAndMintToken(
              session,
              canonicalOp,
              auth.error,
              desktop,
              invokeCommand,
              confirmModal
            )
            if (!minted.success) return minted
            confirmationToken = minted.data
            auth = await invokeCommand<JsonValue>('plugin_host_authorize_renderer_op', {
              payload: {
                pluginId: session.pluginId,
                op: canonicalOp,
                confirmationToken
              }
            })
          }
          if (!auth.success) return auth
          if (canvasOp && asRecord(auth.data).authorized !== true) {
            return {
              success: false,
              code: 'CAPABILITY_FORBIDDEN',
              error: 'Renderer operation not authorized'
            }
          }
        } else if (rendererDescriptor.confirm === 'per-call') {
          const minted = await confirmAndMintToken(
            session,
            canonicalOp,
            undefined,
            false,
            invokeCommand,
            confirmModal
          )
          if (!minted.success) return minted
        }

        if (
          canvasOp &&
          (activeProject !== useProjectStore.getState().activeProjectId ||
            spatial !== getSpatialCanvasAdapter())
        ) {
          return {
            success: false,
            code: 'CAPABILITY_FORBIDDEN',
            error: 'Canvas context changed during authorization'
          }
        }
        const result = executeRendererCapability(canonicalOp, opParams)
        if (!result.success) return result
        return {
          success: true,
          data: {
            op: canonicalOp,
            exposure: rendererDescriptor.exposure,
            data:
              rendererDescriptor.exposure === 'OPEN-REDACTED'
                ? redactRendererPayload(result.data ?? null)
                : (result.data ?? null)
          }
        }
      }

      // Route Group A & B capabilities to the Rust gateway.
      if (!desktop) {
        return {
          success: false,
          code: 'PLUGIN_NOT_SUPPORTED',
          error: `Host capability "${canonicalOp}" requires the desktop Rust runtime`
        }
      }

      const authorizedRoots = useProjectStore
        .getState()
        .projects.filter((p) => !p.isArchived && typeof p.path === 'string' && p.path.length > 0)
        .map((p) => p.path as string)

      const firstAttempt = await invokeCommand<JsonValue>('plugin_host_invoke', {
        payload: {
          pluginId: session.pluginId,
          op: canonicalOp,
          params: opParams,
          authorizedRoots
        }
      })

      if (!firstAttempt.success && firstAttempt.code === 'CAPABILITY_CONFIRMATION_REQUIRED') {
        const minted = await confirmAndMintToken(
          session,
          canonicalOp,
          firstAttempt.error,
          desktop,
          invokeCommand,
          confirmModal
        )
        if (!minted.success) return minted
        return invokeCommand<JsonValue>('plugin_host_invoke', {
          payload: {
            pluginId: session.pluginId,
            op: canonicalOp,
            params: opParams,
            confirmationToken: minted.data,
            authorizedRoots
          }
        })
      }

      return firstAttempt
    }

    case 'host.subscribe': {
      const topics = asStringArray(input.topics)
      const localSub = eventManager.subscribe(
        session.pluginId,
        topics,
        onEvent ?? (() => undefined)
      )
      if (!localSub.success) return localSub

      // Mirror subscription on the Rust event bus when desktop runtime is active.
      if (desktop) {
        const remote = await invokeCommand<JsonValue>('plugin_host_subscribe_events', {
          payload: { pluginId: session.pluginId, topics }
        })
        if (!remote.success && remote.code === 'CAPABILITY_FORBIDDEN') {
          eventManager.unsubscribe(session.pluginId, localSub.data!.subscriptionId)
          return remote
        }
      }

      return {
        success: true,
        data: localSub.data as unknown as JsonValue
      }
    }

    case 'host.unsubscribe': {
      const subscriptionId = asString(input.subscriptionId)
      if (!subscriptionId) {
        return {
          success: false,
          code: 'CAPABILITY_INVALID_PARAMS',
          error: 'Missing subscriptionId'
        }
      }
      const removed = eventManager.unsubscribe(session.pluginId, subscriptionId)
      return { success: true, data: { subscriptionId, unsubscribed: removed } }
    }
  }
}

/**
 * Convenience per-WebView session controller for `bridge.ts`.
 * Automatically disposes all store subscriptions when the WebView unmounts.
 */
export function createHostGatewaySessionController(
  session: HostGatewaySession,
  onEvent: (event: HostEventPayload) => void,
  deps: Omit<HostGatewayDependencies, 'eventController'> = {}
): {
  handle: (method: HostGatewayMethod, params: JsonValue) => Promise<IpcResult<JsonValue>>
  dispose: () => void
} {
  const manager = new HostEventSubscriptionManager()
  return {
    handle: (method, params) =>
      handleHostGatewayRequest(
        method,
        params,
        session,
        { ...deps, eventController: manager },
        onEvent
      ),
    dispose: () => {
      manager.dispose()
    }
  }
}
