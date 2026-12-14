export type ConnectionState =
  | 'idle'
  | 'endpoint'
  | 'connecting'
  | 'open'
  | 'backoff'
  | 'failed'
  | 'disposed'

export type PermissionMode = 'auto' | 'ask'

export type ReasoningEffort =
  | 'default'
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

export interface BoardSession {
  session_id: string
  title?: string | null
  working_dir?: string | null
  kind: 'root' | 'teammate' | string
  parent_session_id?: string | null
  friendly_name?: string | null
  role?: string | null
  state: string
  live: boolean
  attached_clients?: number
  streaming_since_ms?: number | null
  last_active_ms?: number | null
  model?: string | null
  current_task?: string | null
  todo_done?: number
  todo_total?: number
  output_tail?: string | null
  is_headless?: boolean
  managed_headless?: boolean
  is_commander?: boolean
  permission_mode?: string | null
  proactive_unread_count?: number
  proactive_unread_p0?: number
  last_proactive_tier?: string | null
}

export interface BoardReply {
  generated_at_ms?: number
  sessions: BoardSession[]
}

export interface TodoItem {
  id?: string
  content: string
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled' | string
  priority?: string | null
  assigned_to?: string | null
  parent?: string | null
  group?: string | null
  blocked_by?: string[]
}

export type OrgNodeTier = 'L0_Commander' | 'L1_Officer' | 'L2_Subagent' | 'Manual_Terminal'
export type OrgNodeState = 'streaming' | 'idle' | 'waiting_approval' | 'blocked' | 'sleeping'
export type AutoAttachTier =
  | 'SilentCold'
  | 'AutoObserve'
  | 'AutoAssist'
  | 'AutoManaged'
  | 'UserDetached'

export type OrgUnitKind = 'headquarters' | 'repo' | 'adhoc'
export type OrgNodeOrigin = 'human' | 'commander' | 'subagent'
export type OrgNodeDriver = 'human' | 'commander_managed' | 'unit_lead'

export interface OrgTopologyUnit {
  unit_key: string
  label: string
  kind: OrgUnitKind | string
  repo_root?: string
  lead_session_id?: string
  active_count: number
  total_count: number
}

export interface OrgTopologyNode {
  session_id: string
  parent_session_id: string | null
  tier: OrgNodeTier | string
  state: OrgNodeState | string
  title: string | null
  role: string | null
  model: string | null
  cwd: string | null
  todos_done: number
  todos_total: number
  active_task: string | null
  elapsed_ms: number | null
  budget_pct: number | null
  escalation_tier?: AutoAttachTier | string | null
  shared_dirty_contention: boolean
  attached_clients: number
  output_tail: string | null
  unit_key?: string
  origin?: OrgNodeOrigin | string
  spawned_by?: string
  driver?: OrgNodeDriver | string
}

export type OrgEdgeKind =
  | 'delegate'
  | 'parent_child'
  | 'task_lifetime'
  | 'cross_window_req'
  | 'repo_lease'
  | 'proactive_watch'
  | 'blackboard_member'

export interface OrgTopologyEdge {
  edge_id: string
  kind: OrgEdgeKind | string
  from_sid: string
  to_sid: string
  seq: number
  state: string
  meta: Record<string, unknown>
}

export type OrgActionKind = 'permission' | 'child_permission' | 'child_budget' | 'ask'

export interface OrgActionQueueItem {
  action_id: string
  kind: OrgActionKind | string
  session_id: string
  parent_session_id: string | null
  summary: string
  tool_name: string | null
  requested_tool_steps?: number
  requested_stall_minutes?: number
  requested_budget?: { tool_steps?: number; stall_minutes?: number }
  questions?: AskQuestionItem[]
  created_at_ms: number
}

export interface OrgTopologySnapshotFrame {
  ev: 'org_topology_snapshot'
  rev: number
  generated_at_ms: number
  units?: OrgTopologyUnit[]
  nodes: OrgTopologyNode[]
  edges: OrgTopologyEdge[]
  action_queue: OrgActionQueueItem[]
}

export interface OrgTopologyDeltaFrame {
  ev: 'org_topology_delta'
  rev: number
  base_rev: number
  generated_at_ms: number
  upsert_units?: OrgTopologyUnit[]
  remove_unit_keys?: string[]
  upsert_nodes?: OrgTopologyNode[]
  remove_node_ids?: string[]
  upsert_edges?: OrgTopologyEdge[]
  remove_edge_ids?: string[]
  upsert_actions?: OrgActionQueueItem[]
  remove_action_ids?: string[]
}

export type OrgActionDecision = 'approve' | 'deny' | 'answer' | 'steer' | 'abort'

export interface ResolveOrgActionRequest {
  action_id: string
  kind: OrgActionKind | string
  session_id: string
  decision: OrgActionDecision | string
  scope?: 'once' | 'run' | string
  tool_steps?: number
  stall_minutes?: number
  reason?: string
  message?: string
}

export interface OrgActionResolvedFrame {
  ev: 'org_action_resolved'
  action_id: string
  ok: boolean
  detail?: string
}

export interface ModelRouteInfo {
  model: string
  provider: string
  api_method?: string
  available: boolean
  detail?: string
}

export interface RuntimeInfo {
  session_id?: string
  provider?: string | null
  model?: string | null
  reasoning_effort?: string | null
  permission_mode?: string | null
  routes: ModelRouteInfo[]
}

export interface ModelsCatalog {
  models: string[]
  current?: string | null
  routes: ModelRouteInfo[]
}

export interface CommanderConfig {
  title: string
  model: string | null
  reasoningEffort: ReasoningEffort
  permissionMode: PermissionMode
  workingDir: string | null
}

export type PanelTab = 'org' | 'outline' | 'bookmarks' | 'todo' | 'files' | 'changes'

export const PANEL_MIN_WIDTH = 240
export const PANEL_MAX_WIDTH = 760

export interface BoardPrefs {
  dir: string | null
  filter: 'active' | 'all'
  todoOpen: boolean
  commander: CommanderConfig
  /** Last Hub Commander session the user opened; pinned on the board. */
  commanderId: string | null
  notifications: {
    enabled: boolean
    p0: boolean
    turnDone: boolean
    bgTask: boolean
    digest: boolean
    minTurnSecs: number
  }
  pet: {
    enabled: boolean
    style:
      | 'pixel-cat'
      | 'mini-mecha'
      | 'shiba-butler'
      | 'neon-orb'
      | 'cyber-fox'
      | 'kungfu-panda'
      | 'astro-bunny'
      | 'baby-dragon'
      | 'pixel-penguin'
      | 'phantom-spirit'
    showBubble: boolean
    gazeTracking: boolean
  }
  panelTab: PanelTab
  panelWidth: number
  chatWidth: ChatWidth
}

export type ChatWidth = 'normal' | 'wide' | 'full'

export type BookmarkRole = 'user' | 'assistant' | 'data' | 'activity' | 'notice'

export interface MessageBookmark {
  msgKey: string
  role: BookmarkRole
  preview: string
  label?: string
  timestamp?: string | null
  bookmarkedAt: number
}

export type BookmarksBySession = Record<string, MessageBookmark[]>

export interface SlashCatalogItem {
  kind: 'command' | 'skill'
  name: string
  description?: string
  source?: string
  aliases?: string[]
  agent?: string
}

export interface SlashEntry {
  kind: 'model' | 'effort' | 'permission' | 'action' | 'command' | 'skill'
  key: string
  title: string
  sub?: string
  badge?: string
  active?: boolean
  insert?: string
  value?: string
  action?: string
}

export interface SlashSection {
  title: string
  items: SlashEntry[]
}

export interface PermissionRequestItem {
  request_id: string
  tool_name: string
  description: string
}

export interface AskQuestionItem {
  key: string
  question: string
  options: string[]
  multi: boolean
}

export interface AskRequestItem {
  request_id: string
  tool_call_id?: string | null
  questions: AskQuestionItem[]
}

export interface AskAnswerPayload {
  key: string
  answers: string[]
  images?: Array<{ media_type: string; data: string }>
}

export interface BackgroundTaskItem {
  taskId: string
  label: string
  summary: string
  percent?: number | null
}

export interface UsageTotals {
  input: number
  output: number
  cacheRead?: number
}

export interface ImageAttachment {
  id: string
  name: string
  mediaType: string
  base64: string
  previewUrl: string
  size: number
}

export interface FileAttachment {
  id: string
  name: string
  mimeType: string
  size: number
  textContent: string
}

export interface SendPayload {
  text: string
  images?: Array<[string, string]>
  attachments?: Array<{ name: string; previewUrl?: string; kind: 'image' | 'file'; size?: number }>
  mode?: 'send' | 'queue' | 'urgent'
}

export interface ExternalDraft {
  seq: number
  text: string
  append?: boolean
  images?: ImageAttachment[]
}

export interface ChatImageRef {
  name?: string
  mediaType: string
  dataUrl: string
}

export type ChatItem =
  | {
      id: number
      rev: number
      kind: 'user'
      text: string
      timestamp?: string | null
      pending?: boolean
      soft?: boolean
      softState?: 'queued' | 'injected' | 'stopped'
      urgent?: boolean
      role?: string | null
      historyIndex?: number | null
      enqueuedHistoryUsers?: number
      images?: ChatImageRef[]
      wireImages?: Array<[string, string]>
      files?: Array<{ name: string; size?: number }>
    }
  | {
      id: number
      rev: number
      kind: 'assistant'
      text: string
      timestamp?: string | null
      streaming: boolean
      historyIndex?: number | null
      images?: ChatImageRef[]
    }
  | {
      id: number
      rev: number
      kind: 'reasoning'
      text: string
      timestamp?: string | null
      done: boolean
      secs: number | null
      open: boolean
    }
  | {
      id: number
      rev: number
      kind: 'tool'
      callId: string | null
      name: string
      input: string
      output: string | null
      error: string | null
      duration: string | null
      timestamp?: string | null
      status: 'pending' | 'running' | 'done' | 'error' | 'stopped'
      open: boolean
    }
  | {
      id: number
      rev: number
      kind: 'data'
      subtype: string
      label: string
      summary: string
      badge: string
      meta: string
      detail: string
      timestamp?: string | null
      open: boolean
      backgroundTrigger?: 'silent_eligible' | 'blocking'
    }
  | {
      id: number
      rev: number
      kind: 'notice'
      text: string
      timestamp?: string | null
      tone: 'info' | 'muted' | 'error'
    }

export type FloatingWindowAnchor =
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'bottom-center'
  | 'center'

export interface FloatingHitRect {
  x: number
  y: number
  width: number
  height: number
}

export interface FloatingPopupMenuItem {
  kind?: 'item' | 'separator' | 'submenu'
  id?: string
  label?: string
  enabled?: boolean
  checked?: boolean
  items?: FloatingPopupMenuItem[]
}

export interface FloatingWindowCursor {
  /** Global logical cursor X. */
  x: number
  /** Global logical cursor Y. */
  y: number
  /** Floating window top-left logical X. */
  windowX: number
  /** Floating window top-left logical Y. */
  windowY: number
  windowWidth: number
  windowHeight: number
  /** Cursor X relative to floating window center (positive = right). */
  dx: number
  /** Cursor Y relative to floating window center (positive = down). */
  dy: number
  /** hypot(dx, dy). */
  distance: number
  /** atan2(dy, dx) in radians. */
  angle: number
  inside: boolean
}

export interface SeHostWindowBridge {
  openFloating?: (params?: {
    id?: string
    entry?: string
    width?: number
    height?: number
    x?: number
    y?: number
    transparent?: boolean
    alwaysOnTop?: boolean
    clickThrough?: boolean
    [key: string]: unknown
  }) => Promise<unknown>
  closeFloating?: (params?: { id?: string; [key: string]: unknown }) => Promise<unknown>
  focusMain?: (params?: { viewId?: string; sessionId?: string; [key: string]: unknown }) => Promise<unknown>
  setIgnoreCursorEvents?: (ignore: boolean, id?: string) => Promise<unknown>
  /**
   * Ask the host to begin a native window drag for the current pointer gesture.
   * Optional: hosts that predate the call simply omit it and the pet falls back
   * to a no-op (never throws).
   */
  startDragging?: (id?: string) => Promise<unknown>
  getPosition?: (id?: string) => Promise<{ x: number; y: number }>
  setPosition?: (params: { x: number; y: number; id?: string }) => Promise<unknown>
  setBounds?: (params: {
    width: number
    height: number
    x?: number
    y?: number
    anchor?: FloatingWindowAnchor
    id?: string
  }) => Promise<{ x: number; y: number; width: number; height: number }>
  setHitRects?: (rects: FloatingHitRect[], id?: string) => Promise<{ count: number }>
  popupMenu?: (
    items: FloatingPopupMenuItem[],
    options?: { x?: number; y?: number; id?: string }
  ) => Promise<{ selected: boolean; actionId?: string | null }>
  /** Read-only global cursor geometry relative to the floating window (host v0.19.5+). */
  getCursor?: (id?: string) => Promise<FloatingWindowCursor>
}

export interface SeHostBridge {
  ready: Promise<void>
  host?: { embedded?: boolean; platform?: string }
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<any>
  theme: {
    get: () => Promise<{ appearance?: 'dark' | 'light' } | null>
    onChange: (cb: (theme: { appearance?: 'dark' | 'light' } | null) => void) => () => void
  }
  storage: {
    get: (req: { requestId: string; scope: string; key: string }) => Promise<{
      revision?: number
      value?: unknown
    } | null>
    set: (req: {
      requestId: string
      scope: string
      key: string
      value: unknown
      expectedRevision: number
    }) => Promise<{ revision?: number } | null>
  }
  context: {
    snapshot: (req: { scope: string }) => Promise<{
      context?: { activeProject?: { path?: string } | null } | null
    } | null>
    onEvent: (id: string, cb: () => void) => () => void
  }
  feedback?: {
    notify?: (params: Record<string, unknown>) => Promise<unknown>
    notification?: {
      upsert: (params: Record<string, unknown>) => Promise<unknown>
      close?: (params: { id: string }) => Promise<unknown>
    }
  }
  /** Optional host floating window API (when supported by Se host). */
  window?: SeHostWindowBridge
  onInvalidate: (cb: (ev: { code?: string } | null) => void) => () => void
  onResyncRequired: (cb: () => void) => () => void
}

declare global {
  interface Window {
    se?: SeHostBridge
  }
}
