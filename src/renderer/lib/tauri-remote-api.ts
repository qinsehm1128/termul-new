import type {
  IpcResult,
  RemoteAccessIntent,
  RemoteBindMode,
  RemoteServerApi,
  RemoteStatus,
  SeRelayDeployResult,
  SshConfigHost,
  TunnelConfigApi,
  TunnelConfigUpdate,
  TunnelConfigView
} from '@shared/types/ipc.types'
import type { ProjectGroupSummary, ProjectSummary } from '@shared/types/web-projects.types'
import type { PersistedSessionSummary } from '@shared/types/web-protocol.types'
import { type InvokeArgs, invoke } from '@tauri-apps/api/core'
import type { StoredMcpServer } from './acp-mcp-persistence'

/**
 * Tauri IPC adapter for the desktop-hosted shared-live web server.
 *
 * The Rust commands (`remote_server_start` / `_stop` / `_status` in
 * `src-tauri/src/commands.rs`) already wrap their results in `IpcResult`, so
 * this adapter must NOT wrap them again — it just forwards the typed result.
 *
 * The server shares the desktop's live ACP agent sessions with a browser/phone
 * over the LAN; the phone connects directly to a session via the WS URL. Auth /
 * token-gating land in Epic 2.
 */

const IPC_COMMANDS = {
  START: 'remote_server_start',
  STOP: 'remote_server_stop',
  STATUS: 'remote_server_status',
  INTENT_GET: 'remote_access_intent_get',
  INTENT_SET: 'remote_access_intent_set',
  ROTATE: 'remote_server_rotate_credential'
} as const

/**
 * Invoke a Tauri command that already returns `IpcResult<T>` from Rust.
 * Wraps only transport-level failures (invoke throwing) into an IpcResult.
 */
async function invokeIpc<T>(command: string, args?: InvokeArgs): Promise<IpcResult<T>> {
  try {
    return await invoke<IpcResult<T>>(command, args)
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      code: 'INVOKE_ERROR'
    }
  }
}

export const tunnelConfigApi: TunnelConfigApi = {
  async get(): Promise<IpcResult<TunnelConfigView>> {
    return invokeIpc<TunnelConfigView>('tunnel_config_get')
  },
  async set(update: TunnelConfigUpdate): Promise<IpcResult<TunnelConfigView>> {
    return invokeIpc<TunnelConfigView>('tunnel_config_set', { update })
  },
  async listSshHosts(): Promise<IpcResult<SshConfigHost[]>> {
    return invokeIpc<SshConfigHost[]>('tunnel_ssh_config_hosts')
  },
  async deploySeRelay(): Promise<IpcResult<SeRelayDeployResult>> {
    return invokeIpc<SeRelayDeployResult>('se_relay_deploy')
  },
  async probeSeRelay(): Promise<IpcResult<SeRelayDeployResult>> {
    return invokeIpc<SeRelayDeployResult>('se_relay_probe')
  }
}

export const remoteServerApi: RemoteServerApi = {
  /** Start the embedded server on the chosen bind mode (OS-assigned port). */
  async start(options?: { bindMode?: RemoteBindMode }): Promise<IpcResult<RemoteStatus>> {
    const bindMode = options?.bindMode
    return invokeIpc<RemoteStatus>(IPC_COMMANDS.START, bindMode ? { bindMode } : undefined)
  },

  /** Stop the embedded server and disconnect all web clients. */
  async stop(): Promise<IpcResult<RemoteStatus>> {
    return invokeIpc<RemoteStatus>(IPC_COMMANDS.STOP)
  },

  /** Query whether the server is running and its current url/port. */
  async status(): Promise<IpcResult<RemoteStatus>> {
    return invokeIpc<RemoteStatus>(IPC_COMMANDS.STATUS)
  },

  async intent(): Promise<IpcResult<RemoteAccessIntent>> {
    return invokeIpc<RemoteAccessIntent>(IPC_COMMANDS.INTENT_GET)
  },

  async setIntent(update: Partial<RemoteAccessIntent>): Promise<IpcResult<RemoteAccessIntent>> {
    return invokeIpc<RemoteAccessIntent>(IPC_COMMANDS.INTENT_SET, { update })
  },

  async rotateCredential(): Promise<IpcResult<RemoteStatus>> {
    return invokeIpc<RemoteStatus>(IPC_COMMANDS.ROTATE)
  }
}

/**
 * Push the desktop renderer's current project list into the in-memory
 * `ProjectRegistry` (Epic-4 bridge) so the web/remote client can read it via
 * `GET /projects`. The payload also carries redacted project-group navigation
 * metadata; UI-only collapse state stays client-local. No env-var values cross
 * the wire — `ProjectSummary` redacts by omission. Call on server-start success
 * + on every project-store mutation while the server runs (a no-op when the
 * server is stopped just returns ok).
 *
 * In desktop-hosted mode the desktop's `activeProjectId` IS the host default
 * (the desktop user is the host operator), so it is pushed as
 * `defaultProjectId`. The web client seeds its initial `activeProjectId` from
 * it on the first `GET /projects` but preserves its own selection on
 * subsequent refetches.
 */
export async function syncProjects(
  projects: ProjectSummary[],
  defaultProjectId: string | null,
  groups: ProjectGroupSummary[] = []
): Promise<IpcResult<void>> {
  return invokeIpc<void>('remote_sync_projects', {
    payload: { projects, groups, defaultProjectId }
  })
}

/**
 * Explicitly set the host's default project (Epic 7 — cross-client workspace
 * continuity). Distinct from a per-connection `switch_project`: this changes
 * the host default that new web clients start with. Validates the project is
 * switchable, updates `registry.set_default_project`, and broadcasts
 * `projects_changed` to all connected web clients. Mirrors the
 * `set_default_project` WS request + the `POST /projects/default` HTTP route
 * (transport parity). Lets the desktop set a default DIFFERENT from its own
 * active project (the desktop's active IS pushed as the default via
 * `syncProjects`, but this command is the explicit override).
 */
export async function setHostDefaultProject(projectId: string): Promise<IpcResult<void>> {
  return invokeIpc<void>('set_host_default_project', { projectId })
}

/**
 * Write the active project's canonical MCP control-plane document.
 * The Rust `remote_sync_mcp_registry` command resolves the active project root
 * via the shared `ProjectRegistry` and persists a versioned object to
 * `.se-manager/mcp-servers.json`. Legacy arrays are accepted as input and
 * rewritten as the canonical document.
 *
 * Returns `IpcResult<void>` (never throws — invoke errors map to
 * `{ success: false, code: 'INVOKE_ERROR' }`). Project-switch callers may treat
 * a failure as non-fatal; the settings save path treats it as the write itself.
 */
export async function syncMcpRegistryToProject(
  registry: StoredMcpServer[] | Record<string, unknown>
): Promise<IpcResult<void>> {
  return invokeIpc<void>('remote_sync_mcp_registry', { registry })
}

/**
 * Read the active project's canonical MCP control-plane document.
 * Missing files return `MCP_REGISTRY_NOT_FOUND` so callers can fall back to the
 * one-time `acp/mcp-servers` migration reader. Never creates or rewrites the file.
 */
export async function loadMcpRegistryFromProject(): Promise<IpcResult<unknown>> {
  return invokeIpc<unknown>('remote_load_mcp_registry')
}

/**
 * Push the desktop renderer's chat-history index + payloads into the in-memory
 * `ChatHistoryCache` (Epic-4 bridge) so the web/remote client can read them via
 * `list_persisted_sessions` + `get_session_payload`. No secrets, permission
 * tickets, or auth data cross the wire. Call on server-start success + on every
 * session-index/payload mutation while the server runs (a no-op when the
 * server is stopped just returns ok).
 *
 * `index` is optional: the `useAcpHistorySync` hook owns the index push (it
 * reacts to every `sessionIndex` change); `persistSession` pushes ONLY its
 * payload (index omitted) so the index reaches the server exactly once per
 * mutation, not twice. When provided, `index` is the wire
 * `PersistedSessionSummary[]` shape (convert the renderer's
 * `SessionIndexEntry[]` via `toPersistedSessionSummaries` before pushing).
 * `payloads` is optional — push lazily (only sessions the renderer has in
 * memory); omitted on an index-only sync.
 */
export async function syncChatHistory(
  index?: PersistedSessionSummary[],
  payloads?: Record<string, unknown>,
  revision?: number
): Promise<IpcResult<void>> {
  return invokeIpc<void>('remote_sync_chat_history', {
    payload: {
      index: index ?? null,
      payloads: payloads ?? null,
      revision: revision ?? null
    }
  })
}
