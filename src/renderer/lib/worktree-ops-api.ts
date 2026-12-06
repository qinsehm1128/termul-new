/**
 * Dual-transport (Tauri IPC + Web HTTP) facade for the Wave 1A/1B Worktree Ops
 * Suite, Global Memory Search, System Hotkeys, and Hook Permission Inference.
 *
 * Mirrors `src-tauri/src/web/worktree_ops_api.rs` and
 * `src-tauri/src/agent_hooks/commands.rs` (`agent_hooks_infer_permission_answered_cmd`)
 * one-for-one using the repository's `isTauriContext()` + `IpcResult<T>`
 * adapter-boundary pattern (`worktree-api.ts`, `agent-hooks-api.ts`, `log-api.ts`).
 */

import type { HookStateDto } from '@shared/types/agent-hooks.types'
import type { IpcResult } from '@shared/types/ipc.types'
import type {
  MemoryCompactionRecord,
  MemoryIndexSearchArgs,
  MemorySearchHit,
  MemorySearchResponse
} from '@shared/types/memory-index.types'
import { invoke } from '@tauri-apps/api/core'
import { logFrontendError } from './log-api'
import { memoryIndexApi } from './memory-index-api'
import { remoteAccessHeaders } from './remote-access-credential'
import { isTauriContext } from './tauri-runtime'

// ---------------------------------------------------------------------------
// Frontend-owned DTO types aligned 1:1 with Wave 1A/1B Rust serde shapes
// ---------------------------------------------------------------------------

// P1-1: Worktree local port scanner (`worktree::ports`)
export interface ListeningPort {
  port: number
  pid: number
  processName: string
  cwd?: string
  worktreePath?: string
  url: string
  protocol: 'http' | 'https' | 'tcp' | string
}

export interface KillPortResult {
  pid: number
  port: number
  killed: boolean
  signal: string
}

export interface PortProbeResult {
  port: number
  reachable: boolean
  protocol: string
  url: string
  httpStatus?: number
  latencyMs: number
}

// P1-2: Declarative `.se-manager.yaml` / `orca.yaml` config & SHA-256 trust (`worktree::config`)
export interface WorktreeScripts {
  setup?: string
  initialize?: string
  refresh?: string
  archive?: string
}

export interface WorktreePathsConfig {
  sharedDirectories: string[]
  include: string[]
}

export interface WorktreeCommand {
  name: string
  command: string
  port?: number
}

export type SetupAgentStartupPolicy = 'start-immediately' | 'wait-for-setup'

export interface WorktreeProjectConfig {
  scripts: WorktreeScripts
  worktree: WorktreePathsConfig
  defaultTabs: string[]
  commands: WorktreeCommand[]
  setupAgentStartupPolicy: SetupAgentStartupPolicy
}

export interface LoadedWorktreeConfig {
  sourceFile: string
  sourcePath: string
  sha256: string
  config: WorktreeProjectConfig
  hasExecutableScripts: boolean
}

export type TrustStatus = 'no-scripts' | 'trusted' | 'untrusted' | 'changed'

export interface TrustEvaluation {
  status: TrustStatus
  sha256: string
  previouslyTrusted: boolean
  sourceFile: string
}

export interface RepoTrustRecord {
  repoPath: string
  approvedSha256: string
  previousContentHashes: string[]
  updatedAt: string
}

export interface ConfigLoadResponse {
  loaded: LoadedWorktreeConfig | null
  trust: TrustEvaluation | null
}

// P1-9: Worktree cleanup scanner (`worktree::cleanup`)
export type CleanupReason = 'merged' | 'stale' | 'merged-and-stale'

export interface CleanupScanOptions {
  baseBranch?: string
  staleDays?: number
  includeActive?: boolean
}

export interface CleanupCandidate {
  name: string
  path: string
  branch: string
  headCommit: string
  isMerged: boolean
  isClean: boolean
  dirtyChanges: number
  idleDays: number
  reason?: CleanupReason
  safeToRemove: boolean
}

export interface CleanupScanReport {
  baseBranch: string
  staleDays: number
  totalWorktrees: number
  candidates: CleanupCandidate[]
}

export interface CleanupExecutionResult {
  worktreePath: string
  branch?: string
  removed: boolean
  branchDeleted: boolean
  error?: string
}

// P1-6: Incremental Claude / Codex usage scanner (`usage`)
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  estimatedCostUsd: number
  messageCount: number
}

export interface DailyUsageBucket {
  date: string
  provider: string
  usage: TokenUsage
}

export interface ProjectUsageBucket {
  projectPath: string
  provider: string
  usage: TokenUsage
}

export interface UsageScanReport {
  totals: TokenUsage
  byProvider: Record<string, TokenUsage>
  daily: DailyUsageBucket[]
  byProject: ProjectUsageBucket[]
  filesScanned: number
  filesSkippedUnchanged: number
  bytesRead: number
  scannedAt: string
}

// P1-6: Multi-account profiles & rotation (`agent_accounts`)
export type AgentProvider = 'claude' | 'codex'
export type AccountAuthMode = 'oauth' | 'api-key'

export interface AgentAccountProfile {
  id: string
  provider: AgentProvider
  name: string
  configDir: string
  authMode: AccountAuthMode
  rateLimitedUntil?: number
  email?: string
  notes?: string
  createdAt: string
}

export interface AccountListSnapshot {
  accounts: AgentAccountProfile[]
  activeByProvider: Record<string, string>
}

export interface AddAccountInput {
  provider: AgentProvider
  name: string
  configDir?: string
  authMode?: AccountAuthMode
  email?: string
  notes?: string
}

// P1-9: Environment Doctor (`doctor`)
export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'skip'

export interface DoctorCheck {
  id: string
  category: string
  label: string
  status: DoctorStatus
  detail: string
  remediation?: string
}

export interface DoctorSummary {
  total: number
  passed: number
  warnings: number
  failed: number
  skipped: number
  healthy: boolean
}

export interface DoctorReport {
  checks: DoctorCheck[]
  summary: DoctorSummary
  generatedAt: string
}

export interface DoctorOptions {
  projectPath?: string
  appDataDir?: string
  skipHooks?: boolean
}

// P2-4: Lightweight `gh` CLI GitHub bridge & work-item URL parser (`github`)
export type WorkItemProvider = 'github' | 'gitlab' | 'linear' | 'jira'
export type WorkItemKind = 'issue' | 'pull-request' | 'merge-request'

export interface ParsedWorkItem {
  provider: WorkItemProvider
  kind: WorkItemKind
  id: string
  repo?: string
  titleSlug?: string
  suggestedBranch: string
  suggestedWorktree: string
  url: string
}

export interface GhAvailability {
  installed: boolean
  authenticated: boolean
  version?: string
  reason?: string
}

export interface WorkItemMetadata {
  provider: WorkItemProvider
  kind: WorkItemKind
  id: string
  title: string
  state: string
  url: string
  branch?: string
  baseBranch?: string
  suggestedBranch: string
  suggestedWorktree: string
  labels: string[]
  isDraft: boolean
}

export interface CiCheckSummary {
  total: number
  passed: number
  failed: number
  pending: number
  conclusion: 'success' | 'failure' | 'pending' | 'none' | string
}

export interface BranchPrStatus {
  number: number
  title: string
  url: string
  state: string
  isDraft: boolean
  headBranch: string
  baseBranch: string
  mergeable: string
  mergeStateStatus: string
  autoMergeEnabled: boolean
  ci: CiCheckSummary
}

export interface AutoMergeResult {
  enabled: boolean
  usedMergeQueueFallback: boolean
  message: string
}

export interface GhBridgeResponse<T> {
  available: boolean
  data?: T
  error?: string
}

// P2-5: macOS Symbolic Hotkeys conflict scanner (`system_hotkeys`)
export interface SystemHotkeyConflict {
  id: number
  action: string
  chord: string
  enabled: boolean
  source: string
}

// P2-4: Global Memory Search (`POST /api/memory/search`)
export interface GlobalMemorySearchRequest {
  projectRoot?: string
  query: string
  limit?: number
  agents?: string[]
  includeUnscoped?: boolean
  includeStale?: boolean
}

export interface GlobalMemorySearchHit extends MemorySearchHit {
  projectRoot: string
  projectKey: string
}

export interface GlobalMemorySearchResponse {
  query: string
  projectsSearched: number
  compactions: MemoryCompactionRecord[]
  hits: GlobalMemorySearchHit[]
  staleHitsOmitted: number
}

// P0-1: Hook permission-answered inference (`agent_hooks::commands`)
export interface InferPermissionAnsweredRequest {
  instance_id?: string
  terminal_id: string
  session_id?: string
  baseline_timestamp?: number
  is_explicit_yes: boolean
  sole_awaited_permission: boolean
  is_mcp_elicitation?: boolean
}

export interface InferPermissionAnsweredResponse {
  transitioned: boolean
  state: HookStateDto | null
}

// ---------------------------------------------------------------------------
// Dual-transport helpers
// ---------------------------------------------------------------------------

function serverBase(): string {
  if (isTauriContext()) return ''
  if (typeof window === 'undefined' || !window.location) return ''
  return window.location.origin
}

function isIpcResultShape<T>(value: unknown): value is IpcResult<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'success' in value &&
    typeof (value as { success: unknown }).success === 'boolean'
  )
}

function reportBoundaryFailure(operation: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  void logFrontendError({
    level: 'warn',
    source: 'worktree-ops-api',
    message: `${operation}: ${message}`
  })
}

async function invokeOrHttp<T>(
  operation: string,
  tauriCommand: string,
  tauriArgs: Record<string, unknown>,
  webRequest: { method: 'GET' | 'POST'; path: string; body?: unknown }
): Promise<IpcResult<T>> {
  if (isTauriContext()) {
    try {
      const raw = await invoke<unknown>(tauriCommand, tauriArgs)
      if (isIpcResultShape<T>(raw)) return raw
      return { success: true, data: raw as T }
    } catch (error) {
      reportBoundaryFailure(operation, error)
      return {
        success: false,
        code: 'IPC_ERROR',
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  try {
    const hasBody = webRequest.method === 'POST' && webRequest.body !== undefined
    const res = await fetch(`${serverBase()}${webRequest.path}`, {
      method: webRequest.method,
      headers: Object.fromEntries(
        remoteAccessHeaders(hasBody ? { 'content-type': 'application/json' } : {})
      ),
      ...(hasBody ? { body: JSON.stringify(webRequest.body) } : {})
    })
    if (!res.ok) {
      const detail = `HTTP ${res.status} ${res.statusText}`
      try {
        const body = (await res.json()) as { error?: unknown; code?: unknown }
        if (typeof body.error === 'string') {
          return {
            success: false,
            code: typeof body.code === 'string' ? body.code : 'NETWORK_ERROR',
            error: body.error
          }
        }
      } catch {
        // Non-JSON error body; keep status text.
      }
      return { success: false, code: 'NETWORK_ERROR', error: detail }
    }

    const parsed: unknown = await res.json()
    if (isIpcResultShape<T>(parsed)) return parsed
    return { success: true, data: parsed as T }
  } catch (error) {
    reportBoundaryFailure(operation, error)
    return {
      success: false,
      code: 'NETWORK_ERROR',
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

// ---------------------------------------------------------------------------
// Public Facade
// ---------------------------------------------------------------------------

export const worktreeOpsApi = {
  // ---- P1-1: Worktree local port discovery ----
  scanPorts: (worktreePaths: string[]): Promise<IpcResult<ListeningPort[]>> =>
    invokeOrHttp<ListeningPort[]>(
      'scanPorts',
      'worktree_ports_scan',
      { worktreePaths },
      { method: 'POST', path: '/worktree/ports/scan', body: { worktreePaths } }
    ),

  killPort: (pid: number, port: number): Promise<IpcResult<KillPortResult>> =>
    invokeOrHttp<KillPortResult>(
      'killPort',
      'worktree_ports_kill',
      { pid, port },
      { method: 'POST', path: '/worktree/ports/kill', body: { pid, port } }
    ),

  probePort: (port: number): Promise<IpcResult<PortProbeResult>> =>
    invokeOrHttp<PortProbeResult>(
      'probePort',
      'worktree_ports_probe',
      { port },
      { method: 'POST', path: '/worktree/ports/probe', body: { port } }
    ),

  // ---- P1-2: Declarative `.se-manager.yaml` config & SHA-256 trust ----
  loadWorktreeConfig: (projectPath: string): Promise<IpcResult<ConfigLoadResponse>> =>
    invokeOrHttp<ConfigLoadResponse>(
      'loadWorktreeConfig',
      'worktree_config_load',
      { projectPath },
      { method: 'POST', path: '/worktree/config/load', body: { projectPath } }
    ),

  approveWorktreeConfigTrust: (
    projectPath: string,
    sha256: string
  ): Promise<IpcResult<RepoTrustRecord>> =>
    invokeOrHttp<RepoTrustRecord>(
      'approveWorktreeConfigTrust',
      'worktree_config_trust',
      { projectPath, sha256 },
      { method: 'POST', path: '/worktree/config/trust', body: { projectPath, sha256 } }
    ),

  revokeWorktreeConfigTrust: (projectPath: string): Promise<IpcResult<boolean>> =>
    invokeOrHttp<boolean>(
      'revokeWorktreeConfigTrust',
      'worktree_config_revoke',
      { projectPath },
      { method: 'POST', path: '/worktree/config/revoke', body: { projectPath } }
    ),

  buildWorktreeConfigEnv: (
    rootPath: string,
    worktreePath: string,
    workspaceName: string
  ): Promise<IpcResult<Record<string, string>>> =>
    invokeOrHttp<Record<string, string>>(
      'buildWorktreeConfigEnv',
      'worktree_config_env',
      { rootPath, worktreePath, workspaceName },
      {
        method: 'POST',
        path: '/worktree/config/env',
        body: { rootPath, worktreePath, workspaceName }
      }
    ),

  // ---- P1-9: Background worktree cleanup ----
  scanWorktreeCleanup: (
    projectPath: string,
    options?: CleanupScanOptions
  ): Promise<IpcResult<CleanupScanReport>> =>
    invokeOrHttp<CleanupScanReport>(
      'scanWorktreeCleanup',
      'worktree_cleanup_scan',
      { projectPath, ...(options ?? {}) },
      { method: 'POST', path: '/worktree/cleanup/scan', body: { projectPath, ...(options ?? {}) } }
    ),

  executeWorktreeCleanup: (
    projectPath: string,
    worktreePaths: string[],
    options?: { force?: boolean; deleteBranches?: boolean }
  ): Promise<IpcResult<CleanupExecutionResult[]>> =>
    invokeOrHttp<CleanupExecutionResult[]>(
      'executeWorktreeCleanup',
      'worktree_cleanup_execute',
      {
        projectPath,
        worktreePaths,
        force: options?.force ?? false,
        deleteBranches: options?.deleteBranches ?? false
      },
      {
        method: 'POST',
        path: '/worktree/cleanup/execute',
        body: {
          projectPath,
          worktreePaths,
          force: options?.force ?? false,
          deleteBranches: options?.deleteBranches ?? false
        }
      }
    ),

  // ---- P1-6: Incremental Claude / Codex usage scanner ----
  scanUsage: (sinceDate?: string): Promise<IpcResult<UsageScanReport>> =>
    invokeOrHttp<UsageScanReport>(
      'scanUsage',
      'usage_scan',
      { sinceDate: sinceDate ?? null },
      { method: 'POST', path: '/usage/scan', body: { sinceDate } }
    ),

  // ---- P1-6: Multi-account management & rate-limit rotation ----
  listAgentAccounts: (provider?: AgentProvider): Promise<IpcResult<AccountListSnapshot>> =>
    invokeOrHttp<AccountListSnapshot>(
      'listAgentAccounts',
      'agent_accounts_list',
      { provider: provider ?? null },
      {
        method: 'GET',
        path: provider
          ? `/agent-accounts?provider=${encodeURIComponent(provider)}`
          : '/agent-accounts'
      }
    ),

  addAgentAccount: (input: AddAccountInput): Promise<IpcResult<AgentAccountProfile>> =>
    invokeOrHttp<AgentAccountProfile>(
      'addAgentAccount',
      'agent_accounts_add',
      { input },
      { method: 'POST', path: '/agent-accounts', body: input }
    ),

  removeAgentAccount: (accountId: string): Promise<IpcResult<boolean>> =>
    invokeOrHttp<boolean>(
      'removeAgentAccount',
      'agent_accounts_remove',
      { accountId },
      { method: 'POST', path: '/agent-accounts/remove', body: { accountId } }
    ),

  setActiveAgentAccount: (
    provider: AgentProvider,
    accountId: string
  ): Promise<IpcResult<AccountListSnapshot>> =>
    invokeOrHttp<AccountListSnapshot>(
      'setActiveAgentAccount',
      'agent_accounts_set_active',
      { provider, accountId },
      { method: 'POST', path: '/agent-accounts/active', body: { provider, accountId } }
    ),

  markAgentAccountRateLimited: (
    accountId: string,
    cooldownSecs: number
  ): Promise<IpcResult<AgentAccountProfile>> =>
    invokeOrHttp<AgentAccountProfile>(
      'markAgentAccountRateLimited',
      'agent_accounts_mark_rate_limited',
      { accountId, cooldownSecs },
      { method: 'POST', path: '/agent-accounts/rate-limit', body: { accountId, cooldownSecs } }
    ),

  rotateAgentAccount: (provider: AgentProvider): Promise<IpcResult<AgentAccountProfile | null>> =>
    invokeOrHttp<AgentAccountProfile | null>(
      'rotateAgentAccount',
      'agent_accounts_rotate',
      { provider },
      { method: 'POST', path: '/agent-accounts/rotate', body: { provider } }
    ),

  // ---- P1-9: Environment Doctor ----
  runDoctor: (options?: DoctorOptions): Promise<IpcResult<DoctorReport>> =>
    invokeOrHttp<DoctorReport>(
      'runDoctor',
      'doctor_run',
      { options: options ?? {} },
      { method: 'POST', path: '/doctor/run', body: options ?? {} }
    ),

  // ---- P2-4: Lightweight `gh` CLI GitHub bridge & work-item URL parser ----
  getGithubAvailability: (): Promise<IpcResult<GhAvailability>> =>
    invokeOrHttp<GhAvailability>(
      'getGithubAvailability',
      'github_status',
      {},
      { method: 'GET', path: '/github/status' }
    ),

  parseWorkItemUrl: (url: string): Promise<IpcResult<ParsedWorkItem | null>> =>
    invokeOrHttp<ParsedWorkItem | null>(
      'parseWorkItemUrl',
      'github_parse_url',
      { url },
      { method: 'POST', path: '/github/parse-url', body: { url } }
    ),

  fetchWorkItemMetadata: (
    url: string,
    projectPath?: string
  ): Promise<IpcResult<GhBridgeResponse<WorkItemMetadata>>> =>
    invokeOrHttp<GhBridgeResponse<WorkItemMetadata>>(
      'fetchWorkItemMetadata',
      'github_work_item',
      { url, projectPath: projectPath ?? null },
      { method: 'POST', path: '/github/work-item', body: { url, projectPath } }
    ),

  getBranchPrStatus: (
    projectPath: string,
    branch?: string
  ): Promise<IpcResult<GhBridgeResponse<BranchPrStatus>>> =>
    invokeOrHttp<GhBridgeResponse<BranchPrStatus>>(
      'getBranchPrStatus',
      'github_pr_status',
      { projectPath, branch: branch ?? null },
      { method: 'POST', path: '/github/pr-status', body: { projectPath, branch } }
    ),

  togglePrAutoMerge: (params: {
    projectPath: string
    prNumber?: number
    enable: boolean
    method?: 'squash' | 'merge' | 'rebase'
  }): Promise<IpcResult<GhBridgeResponse<AutoMergeResult>>> =>
    invokeOrHttp<GhBridgeResponse<AutoMergeResult>>(
      'togglePrAutoMerge',
      'github_auto_merge',
      params,
      { method: 'POST', path: '/github/auto-merge', body: params }
    ),

  // ---- P2-4: Memory search (single-project via memoryIndexApi + global cross-project search) ----
  searchProjectMemory: async (
    args: MemoryIndexSearchArgs
  ): Promise<IpcResult<MemorySearchResponse>> => {
    try {
      const data = await memoryIndexApi.search(args)
      return { success: true, data }
    } catch (error) {
      reportBoundaryFailure('searchProjectMemory', error)
      return {
        success: false,
        code: 'MEMORY_SEARCH_ERROR',
        error: error instanceof Error ? error.message : String(error)
      }
    }
  },

  searchGlobalMemory: (
    request: GlobalMemorySearchRequest
  ): Promise<IpcResult<GlobalMemorySearchResponse>> =>
    invokeOrHttp<GlobalMemorySearchResponse>(
      'searchGlobalMemory',
      'memory_global_search',
      { request },
      { method: 'POST', path: '/api/memory/search', body: request }
    ),

  // ---- P2-5: macOS AppleSymbolicHotKeys scanner ----
  scanSystemHotkeys: (): Promise<IpcResult<SystemHotkeyConflict[]>> =>
    invokeOrHttp<SystemHotkeyConflict[]>(
      'scanSystemHotkeys',
      'system_hotkeys_scan',
      {},
      { method: 'GET', path: '/system/hotkeys' }
    ),

  // ---- P0-1: Immediate hook permission-answered inference ----
  inferPermissionAnswered: (
    request: InferPermissionAnsweredRequest
  ): Promise<IpcResult<InferPermissionAnsweredResponse>> =>
    invokeOrHttp<InferPermissionAnsweredResponse>(
      'inferPermissionAnswered',
      'agent_hooks_infer_permission_answered_cmd',
      { request },
      {
        method: 'POST',
        path: '/api/agent-hooks/infer-permission-answered',
        body: request
      }
    )
}
