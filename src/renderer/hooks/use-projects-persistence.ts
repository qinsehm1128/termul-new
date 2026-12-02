import { resolveTerminalScreenEngine } from '@shared/types/terminal-screen.types'
import { useCallback, useEffect, useRef } from 'react'
import { getAcpTransport } from '@/lib/acp-transport'
import { persistenceApi, secureStorageApi, syncProjects, worktreeApi } from '@/lib/api'
import { normalizeProjectPath } from '@/lib/editor-workspace-paths'
import { listen, type UnlistenFn } from '@/lib/tauri-event'
import { isTauriContext } from '@/lib/tauri-runtime'
import { randomUUID } from '@/lib/uuid'
import { webServerProjects } from '@/lib/web-server-api'
import { useMcpStore } from '@/stores/mcp-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import type { EnvVariable, Project, ProjectColor, ProjectGroup, Worktree } from '@/types/project'
import { isWorktreeSeManaged } from '@/types/project'
import type {
  PersistedProject,
  PersistedProjectData,
  PersistedProjectGroup,
  PersistedWorktree
} from '../../shared/types/persistence.types'
import { PersistenceKeys } from '../../shared/types/persistence.types'
import type { ProjectGroupSummary, ProjectSummary } from '../../shared/types/web-projects.types'

/** Host-driven project mutation pushed by the MCP workspace tools. */
export type McpWorkspaceProjectMutatedEvent =
  | {
      action: 'import'
      project: { id: string; name: string; path: string; color?: string }
      groupId?: string | null
      activate?: boolean
    }
  | { action: 'remove'; projectId: string }

const REDACTED_VALUE = '[REDACTED]'
type EnvVariableSnapshot = Pick<EnvVariable, 'key' | 'value' | 'isSecret'>
type ProjectSnapshot = Pick<Project, 'id'> & { envVars?: EnvVariableSnapshot[] }

/**
 * Generate secure storage key for a project environment variable
 */
function getSecureStorageKey(projectId: string, envKey: string): string {
  return `project:${projectId}:env:${envKey}`
}

function isSecretEnvVar(envVar: Pick<EnvVariableSnapshot, 'isSecret'>): boolean {
  return envVar.isSecret === true
}

async function deleteSecretEntry(projectId: string, envKey: string): Promise<void> {
  const storageKey = getSecureStorageKey(projectId, envKey)
  const deleteResult = await secureStorageApi.deleteSecret(storageKey)

  if (!deleteResult.success) {
    console.warn(`Failed to delete secret ${envKey} for project ${projectId}:`, deleteResult.error)
  }
}

async function cleanupObsoleteSecrets(
  projectId: string,
  previousEnvVars: EnvVariableSnapshot[] | undefined,
  nextEnvVars: EnvVariable[] | undefined
): Promise<void> {
  if (!previousEnvVars || previousEnvVars.length === 0) {
    return
  }

  const nextSecretKeys = new Set(
    (nextEnvVars ?? []).filter((envVar) => isSecretEnvVar(envVar)).map((envVar) => envVar.key)
  )

  for (const previousEnvVar of previousEnvVars) {
    if (!isSecretEnvVar(previousEnvVar)) {
      continue
    }

    if (nextSecretKeys.has(previousEnvVar.key)) {
      continue
    }

    await deleteSecretEntry(projectId, previousEnvVar.key)
  }
}

async function cleanupRemovedProjects(
  previousProjects: ProjectSnapshot[],
  nextProjects: Project[]
): Promise<void> {
  const nextProjectIds = new Set(nextProjects.map((project) => project.id))

  for (const previousProject of previousProjects) {
    if (nextProjectIds.has(previousProject.id)) {
      continue
    }

    await deleteSecrets(previousProject.id, previousProject.envVars)
  }
}

async function getPersistedProjectsSnapshot(): Promise<PersistedProject[]> {
  const result = await persistenceApi.read<PersistedProjectData>(PersistenceKeys.projects)

  if (!result.success || !result.data) {
    return []
  }

  return result.data.projects
}

/**
 * Store secret environment variables in secure storage
 * Returns the env vars with secrets redacted for persistence
 */
async function storeSecretsAndRedact(
  projectId: string,
  envVars: EnvVariable[] | undefined
): Promise<EnvVariable[] | undefined> {
  if (!envVars || envVars.length === 0) {
    return envVars
  }

  const result: EnvVariable[] = []

  for (const envVar of envVars) {
    if (envVar.isSecret) {
      if (envVar.value === REDACTED_VALUE) {
        result.push(envVar)
        continue
      }

      // Store in secure storage
      const storageKey = getSecureStorageKey(projectId, envVar.key)
      const storeResult = await secureStorageApi.setSecret(storageKey, envVar.value)

      if (!storeResult.success) {
        // Abort the save instead of writing the raw secret to disk. Throwing
        // keeps the recoverable plaintext value in the in-memory store while
        // ensuring neither the secret nor a misleading [REDACTED] placeholder
        // is persisted when the keychain write fails.
        throw new Error(
          `Failed to store secret ${envVar.key} for project ${projectId}: ${
            storeResult.error ?? 'unknown error'
          }`
        )
      }

      // Add redacted version to result
      result.push({
        ...envVar,
        value: REDACTED_VALUE,
        isSecret: true
      })
    } else {
      // Non-secret, keep as-is
      result.push(envVar)
    }
  }

  return result
}

/**
 * Load secret environment variables from secure storage
 * Replaces redacted values with actual secrets
 */
async function loadSecrets(
  projectId: string,
  envVars: EnvVariable[] | undefined
): Promise<EnvVariable[] | undefined> {
  if (!envVars || envVars.length === 0) {
    return envVars
  }

  const result: EnvVariable[] = []

  for (const envVar of envVars) {
    if (envVar.isSecret && envVar.value === REDACTED_VALUE) {
      // Load from secure storage
      const storageKey = getSecureStorageKey(projectId, envVar.key)
      const getResult = await secureStorageApi.getSecret(storageKey)

      if (getResult.success) {
        result.push({
          key: envVar.key,
          value: getResult.data,
          isSecret: true
        })
      } else {
        // Secret not found or error - keep redacted
        console.warn(
          `Failed to load secret ${envVar.key} for project ${projectId}:`,
          getResult.error
        )
        result.push(envVar)
      }
    } else {
      // Non-secret or already has value, keep as-is
      result.push(envVar)
    }
  }

  return result
}

/**
 * Delete secret environment variables from secure storage
 */
async function deleteSecrets(projectId: string, envVars: EnvVariable[] | undefined): Promise<void> {
  if (!envVars || envVars.length === 0) {
    return
  }

  for (const envVar of envVars) {
    if (envVar.isSecret) {
      await deleteSecretEntry(projectId, envVar.key)
    }
  }
}

function toPersistedWorktree(worktree: Worktree): PersistedWorktree {
  return {
    id: worktree.id,
    name: worktree.name,
    branch: worktree.branch,
    path: worktree.path,
    createdAt: worktree.createdAt
  }
}

function fromPersistedWorktree(persisted: PersistedWorktree): Worktree {
  return {
    id: persisted.id,
    name: persisted.name,
    branch: persisted.branch,
    path: persisted.path,
    createdAt: persisted.createdAt
  }
}

async function toPersistedProject(
  project: Project,
  previousEnvVars?: EnvVariableSnapshot[]
): Promise<PersistedProject> {
  await cleanupObsoleteSecrets(project.id, previousEnvVars, project.envVars)
  const redactedEnvVars = await storeSecretsAndRedact(project.id, project.envVars)

  return {
    id: project.id,
    name: project.name,
    color: project.color,
    path: project.path,
    isArchived: project.isArchived,
    gitBranch: project.gitBranch,
    defaultShell: project.defaultShell,
    terminalScreenEngine: resolveTerminalScreenEngine(project),
    envVars: redactedEnvVars,
    worktrees: project.worktrees?.map(toPersistedWorktree),
    activeWorktreeId: project.activeWorktreeId,
    isGitRepo: project.isGitRepo
  }
}

async function persistProjectsSnapshot(
  projects: Project[],
  activeProjectId: string,
  writeProjects: (key: string, data: PersistedProjectData) => Promise<unknown>,
  previousProjects?: ProjectSnapshot[],
  groups?: ProjectGroup[],
  activeGroupId?: string | null
): Promise<void> {
  const previousProjectsSnapshot = previousProjects ?? (await getPersistedProjectsSnapshot())
  await cleanupRemovedProjects(previousProjectsSnapshot, projects)

  const previousEnvVarsByProjectId = new Map(
    previousProjectsSnapshot.map((project) => [project.id, project.envVars])
  )
  const persistedProjects = await Promise.all(
    projects.map((project) =>
      toPersistedProject(project, previousEnvVarsByProjectId.get(project.id))
    )
  )
  const data: PersistedProjectData = {
    projects: persistedProjects,
    groups: groups as PersistedProjectGroup[],
    activeProjectId,
    activeGroupId: activeGroupId ?? null,
    updatedAt: new Date().toISOString()
  }

  await writeProjects(PersistenceKeys.projects, data)
}

async function fromPersistedProject(persisted: PersistedProject): Promise<Project> {
  const loadedEnvVars = await loadSecrets(persisted.id, persisted.envVars)

  return {
    id: persisted.id,
    name: persisted.name,
    color: persisted.color as ProjectColor,
    path: persisted.path,
    isArchived: persisted.isArchived,
    gitBranch: persisted.gitBranch,
    defaultShell: persisted.defaultShell,
    terminalScreenEngine: resolveTerminalScreenEngine(persisted),
    envVars: loadedEnvVars,
    worktrees: persisted.worktrees?.map(fromPersistedWorktree),
    activeWorktreeId: persisted.activeWorktreeId,
    isGitRepo: persisted.isGitRepo
  }
}

/**
 * Reconcile worktrees for a single project against `git worktree list --porcelain`.
 * Adds worktrees that git knows about but we don't; removes stale entries.
 * All actions are logged with [WorktreeReconciler] prefix for debugging.
 */
async function reconcileProjectWorktrees(project: Project): Promise<void> {
  if (!project.path) return

  const result = await worktreeApi.list(project.path)
  if (!result.success) {
    // Not a git repo or git not available
    if (result.code === 'NOT_A_GIT_REPO' || result.code === 'GIT_NOT_FOUND') {
      useProjectStore.getState().updateProject(project.id, { isGitRepo: false })
      console.debug(`[WorktreeReconciler] Not a git repo or git not found: ${project.name}`)
    }
    return
  }

  // Mark project as a git repo
  useProjectStore.getState().updateProject(project.id, { isGitRepo: true })

  const gitWorktrees = result.data
  if (!gitWorktrees) return

  const storedWorktrees = project.worktrees ?? []
  const storedByPath = new Map(storedWorktrees.map((w) => [w.path, w]))
  const gitByPath = new Map(gitWorktrees.map((w) => [w.path, w]))

  let changed = false
  const updatedWorktrees = [...storedWorktrees]

  // Git has worktree not in store → add it
  for (const gitWt of gitWorktrees) {
    if (!storedByPath.has(gitWt.path)) {
      const isSeManaged = isWorktreeSeManaged(gitWt)
      updatedWorktrees.push({
        id: randomUUID(),
        name: gitWt.name,
        branch: gitWt.branch,
        path: gitWt.path,
        createdAt: new Date().toISOString()
      })
      console.debug(
        `[WorktreeReconciler] Added worktree: ${gitWt.name} at ${gitWt.path} (managed: ${isSeManaged})`
      )
      changed = true
    }
  }

  // Store has worktree git doesn't show → remove stale entry
  // But only remove if we can verify (the path no longer exists or git doesn't list it)
  const staleIds: string[] = []
  for (const storedWt of storedWorktrees) {
    if (!gitByPath.has(storedWt.path)) {
      staleIds.push(storedWt.id)
      console.debug(
        `[WorktreeReconciler] Removing stale worktree: ${storedWt.name} (not in git worktree list)`
      )
      changed = true
    }
  }

  if (changed) {
    const finalList = updatedWorktrees.filter((w) => !staleIds.includes(w.id))

    // Reconcile activeWorktreeId: if the active worktree was pruned, reset it
    const currentProject = useProjectStore.getState().projects.find((p) => p.id === project.id)
    const activeId = currentProject?.activeWorktreeId
    const newActiveId = activeId && staleIds.includes(activeId) ? null : activeId

    useProjectStore.getState().updateProject(project.id, {
      worktrees: finalList,
      activeWorktreeId: newActiveId
    })
  }
}

/**
 * Force-reconcile worktrees for a specific project after create/remove operations.
 * Always re-lists from git to ensure consistency.
 */
export async function reconcileProjectWorktreesNow(projectId: string): Promise<void> {
  const project = useProjectStore.getState().projects.find((p) => p.id === projectId)
  if (project) {
    await reconcileProjectWorktrees(project)
  }
}

/**
 * Build the redacted `ProjectSummary[]` wire shape for the web/remote mirror
 * (Epic-4 bridge) from the renderer `Project` store. No env-var values cross
 * the wire — redact-by-omission. Shared by the auto-save live-push path + the
 * `RemoteAccessPopover` server-start seed.
 *
 * In desktop-hosted mode the desktop's `activeProjectId` IS the host default
 * (the desktop user is the host operator), so the per-entry flag is
 * `isDefault` (the host default), not `isActive` (which is per-client and the
 * host cannot know). The param is named `defaultProjectId` because the value
 * the desktop renderer tracks (its active selection) is pushed as the default
 * for new web clients — the caller passes `state.activeProjectId` as the
 * `defaultProjectId` (P12: the param name now matches its wire semantics).
 */
export function toProjectSummaries(
  projects: Project[],
  defaultProjectId: string
): ProjectSummary[] {
  // Derive the host default from each project's stored `isDefault` flag — NOT
  // from `defaultProjectId`. At the autosave call site `defaultProjectId` is
  // `state.activeProjectId`, but the active (per-connection) project and the
  // host default are distinct: `handleSetDefault` flips the stored flags while
  // `activeProjectId` still points at the switch target. Deriving from
  // `activeProjectId` here would re-broadcast the active project as the host
  // default and clobber an explicit `set_default_project`. Fall back to
  // `defaultProjectId` only when no project carries a stored flag (legacy
  // snapshots / initial load where the flag was never set).
  const hasStoredDefault = projects.some((p) => p.isDefault === true)
  return projects.map((p) => ({
    id: p.id,
    name: p.name,
    color: p.color,
    path: p.path ?? null,
    terminalScreenEngine: resolveTerminalScreenEngine(p),
    isArchived: p.isArchived ?? false,
    isDefault: hasStoredDefault ? p.isDefault === true : p.id === defaultProjectId
  }))
}

/**
 * Map a web/remote `ProjectSummary` (the in-memory registry's wire shape) to
 * the renderer `Project`. The mirror carries NO env-var values (redact-by-
 * omission — secrets live in secure storage; plain env is omitted for the
 * interim), so `envVars` is empty and worktree reconciliation is skipped (the
 * browser cannot shell out to git anyway). `color` is a valid `ProjectColor`
 * token string the desktop sent, cast through.
 *
 * Maps `summary.isDefault` (host default) → `Project.isDefault`. Does NOT map
 * an `isActive` — the host no longer sends one (it cannot know a client's
 * per-connection active selection). `Project.isActive` stays per-client and is
 * stamped locally by `selectProject`.
 */
function summaryToProject(summary: ProjectSummary): Project {
  return {
    id: summary.id,
    name: summary.name,
    color: summary.color as ProjectColor,
    path: summary.path ?? undefined,
    isArchived: summary.isArchived,
    isDefault: summary.isDefault,
    terminalScreenEngine: resolveTerminalScreenEngine(summary),
    liveTerminalCount: summary.liveTerminalCount ?? 0,
    envVars: [],
    worktrees: [],
    activeWorktreeId: null
  }
}

function summaryToProjectGroup(
  summary: ProjectGroupSummary,
  previousGroup?: ProjectGroup
): ProjectGroup {
  return {
    id: summary.id,
    name: summary.name,
    projectIds: summary.projectIds,
    preferredProjectId: summary.preferredProjectId ?? undefined,
    color: summary.color ? (summary.color as ProjectColor) : undefined,
    isCollapsed: previousGroup?.isCollapsed ?? false
  }
}

export function toProjectGroupSummaries(groups: ProjectGroup[]): ProjectGroupSummary[] {
  return groups.map((group) => ({
    id: group.id,
    name: group.name,
    projectIds: group.projectIds,
    color: group.color ?? null,
    preferredProjectId: group.preferredProjectId ?? null
  }))
}

export function useProjectsLoader(): void {
  const setProjects = useProjectStore((state) => state.setProjects)

  useEffect(() => {
    // Web/remote mode: mirror the desktop's project list from the in-memory
    // `ProjectRegistry` via `GET /projects`. The browser's stubbed plugin-store
    // returns nothing, so without this branch the sidebar renders empty. The
    // mirror is read-only — `useProjectsAutoSave` is disabled in web mode. The
    // desktop broadcasts `projects_changed` on store mutation; refetch on it.
    //
    // Epic 7 (cross-client continuity): on the INITIAL load (store not yet
    // `isLoaded`) the client seeds `activeProjectId` from the host's
    // `defaultProjectId`. On subsequent `projects_changed` refetches it
    // preserves its OWN `activeProjectId` (no silent retarget when another
    // client switches). If the current project was deleted by the host, it
    // falls back to `defaultProjectId` (or the first project).
    if (!isTauriContext()) {
      let unsub: (() => void) | undefined
      // Guard against completing a fetch after unmount (skip the stale
      // setProjects so a remounted store is not clobbered).
      let cancelled = false
      const fetchMirror = async (): Promise<void> => {
        const result = await webServerProjects.list()
        if (cancelled || !result.success || !result.data) return
        const projects = result.data.projects.map(summaryToProject)
        const currentState = useProjectStore.getState()
        const previousGroupsById = new Map(currentState.groups.map((group) => [group.id, group]))
        const groups = (result.data.groups ?? []).map((group) =>
          summaryToProjectGroup(group, previousGroupsById.get(group.id))
        )
        const defaultId = result.data.defaultProjectId
        // P2: validate the host default references a project still in the
        // list (the host may have deleted the default project). Fall back to
        // the first project when the default is null or dangling.
        const validDefault =
          defaultId && projects.some((p) => p.id === defaultId)
            ? defaultId
            : (projects[0]?.id ?? '')
        if (!currentState.isLoaded) {
          // Initial load: seed activeProjectId from the host default.
          setProjects(projects, validDefault, groups, null)
        } else {
          // Subsequent refetch: preserve the client's own activeProjectId.
          // If it's no longer in the list (host deleted it), fall back to the
          // default (or the first project if the default is also gone).
          const currentActive = currentState.activeProjectId
          const stillExists = !!currentActive && projects.some((p) => p.id === currentActive)
          setProjects(
            projects,
            stillExists ? currentActive : validDefault,
            groups,
            currentState.activeGroupId
          )
        }
      }
      void fetchMirror()
      try {
        unsub = getAcpTransport().onEvent('acp:projects_changed', () => {
          void fetchMirror()
        })
      } catch (err) {
        console.debug('[projects] projects_changed listener unavailable', err)
      }
      return () => {
        cancelled = true
        unsub?.()
      }
    }

    async function load(): Promise<void> {
      const result = await persistenceApi.read<PersistedProjectData>(PersistenceKeys.projects)
      if (result.success && result.data) {
        // Load projects with secrets from secure storage
        const projects = await Promise.all(result.data.projects.map(fromPersistedProject))
        // Validate activeProjectId exists in projects
        const validActiveId = projects.some((p) => p.id === result.data.activeProjectId)
          ? result.data.activeProjectId
          : projects.length > 0
            ? projects[0].id
            : ''
        setProjects(
          projects,
          validActiveId,
          result.data.groups as ProjectGroup[],
          result.data.activeGroupId ?? null
        )

        // Reconcile all projects against git in parallel after loading
        for (const project of projects) {
          if (project.path) {
            reconcileProjectWorktrees(project).catch((err) =>
              console.debug('[WorktreeReconciler] Reconciliation error:', err)
            )
          }
        }
      } else {
        // No saved projects - start with empty state
        setProjects([])
      }
    }
    load()
  }, [setProjects])
}

/**
 * Whether two project lists differ in anything the persisted snapshot records.
 *
 * Deliberately excludes `isActive`: that flag is the per-client focus stamp
 * `markActiveProject` writes, and `PersistedProject` does not carry it. Compared
 * index-wise rather than by id so a reorder — which the persisted order records
 * — still counts as structural.
 */
export function hasStructuralProjectChange(next: Project[], prev: Project[]): boolean {
  if (next === prev) return false
  if (next.length !== prev.length) return true

  return next.some((project, index) => {
    const previous = prev[index]
    if (previous === undefined) return true
    // `markActiveProject` preserves identity for every project whose flag did
    // not move, so an unchanged reference settles it without field compares.
    if (previous === project) return false
    return (
      project.id !== previous.id ||
      project.name !== previous.name ||
      project.color !== previous.color ||
      project.path !== previous.path ||
      project.isArchived !== previous.isArchived ||
      project.isDefault !== previous.isDefault ||
      project.gitBranch !== previous.gitBranch ||
      project.defaultShell !== previous.defaultShell ||
      resolveTerminalScreenEngine(project) !== resolveTerminalScreenEngine(previous) ||
      project.isGitRepo !== previous.isGitRepo ||
      project.activeWorktreeId !== previous.activeWorktreeId ||
      JSON.stringify(project.envVars ?? []) !== JSON.stringify(previous.envVars ?? []) ||
      JSON.stringify(project.worktrees ?? []) !== JSON.stringify(previous.worktrees ?? [])
    )
  })
}

/**
 * Whether two group lists differ in anything but focus.
 *
 * Excludes `preferredProjectId` for the same reason `hasStructuralProjectChange`
 * excludes `isActive`: selecting a project retargets its group's preference, so
 * treating that as structural would classify every switch as an edit.
 */
export function hasStructuralGroupChange(next: ProjectGroup[], prev: ProjectGroup[]): boolean {
  if (next === prev) return false
  if (next.length !== prev.length) return true

  return next.some((group, index) => {
    const previous = prev[index]
    if (previous === undefined) return true
    if (previous === group) return false
    return (
      group.id !== previous.id ||
      group.name !== previous.name ||
      group.color !== previous.color ||
      group.isCollapsed !== previous.isCollapsed ||
      group.projectIds.length !== previous.projectIds.length ||
      group.projectIds.some((id, position) => id !== previous.projectIds[position])
    )
  })
}

/**
 * How long a focus-only change waits before it serialises.
 *
 * `persistProjectsSnapshot` rebuilds a persisted record for every project —
 * reconciling secure-storage entries for any that carry secret env vars — so
 * running it once per click was the dominant cost of switching tabs. The
 * persisted bytes are identical either way; only the discarded intermediate
 * snapshots are gone.
 *
 * Structural changes are NOT coalesced: deferring an add or remove would leave
 * a window where the persisted snapshot describes a project set that never
 * existed.
 */
const FOCUS_ONLY_COALESCE_MS = 500

/**
 * Flushers for focus-only changes still inside their coalesce window.
 *
 * A set, not a single slot: with one slot, whichever instance unmounted last
 * decided whether the close path had a handler at all — mount A, mount B,
 * unmount B, and A's pending snapshot had nobody left to flush it. Membership
 * has no ordering, so no unmount can speak for an instance that is still there.
 */
const pendingFocusSnapshotFlushes = new Set<() => Promise<void>>()

/**
 * Persist a coalesced focus-only change before the app closes.
 *
 * The close path flushes *queued* writes, and a change still inside its
 * coalesce window has not produced one — `persistProjectsSnapshot` has not run
 * yet. Without this the last project you selected within
 * `FOCUS_ONLY_COALESCE_MS` of quitting was simply gone. Await this before
 * `flushPendingWrites`, or the write it queues misses that flush too.
 *
 * No-op when nothing is pending, so the close path can always call it.
 */
export async function flushPendingProjectsSnapshot(): Promise<void> {
  await Promise.all([...pendingFocusSnapshotFlushes].map((flush) => flush()))
}

/**
 * Reconcile a host-driven MCP mutation into the renderer project store.
 *
 * The host is authoritative for these IDs: an imported project keeps the exact
 * host-assigned id (and is ignored when its id or normalized path is already
 * present), so the persisted snapshot and the host mirror never describe two
 * projects for one directory. Removal is the store's own idempotent delete.
 */
export function applyMcpWorkspaceProjectMutation(event: McpWorkspaceProjectMutatedEvent): void {
  const state = useProjectStore.getState()

  if (event.action === 'remove') {
    state.deleteProject(event.projectId)
    return
  }

  const path = normalizeProjectPath(event.project.path)
  const exists = state.projects.some(
    (project) =>
      project.id === event.project.id ||
      (!!path && normalizeProjectPath(project.path ?? '') === path)
  )
  if (exists) return

  const project: Project = {
    id: event.project.id,
    name: event.project.name,
    color: (event.project.color as ProjectColor | undefined) ?? 'blue',
    path: event.project.path,
    isArchived: false,
    gitBranch: 'main',
    envVars: [],
    worktrees: [],
    activeWorktreeId: null
  }
  const groupId = event.groupId ?? null
  const groups =
    groupId && state.groups.some((group) => group.id === groupId)
      ? state.groups.map((group) =>
          group.id === groupId
            ? {
                ...group,
                projectIds: [...group.projectIds, project.id],
                ...(event.activate === true ? { preferredProjectId: project.id } : {})
              }
            : group
        )
      : state.groups

  state.setProjects(
    [...state.projects, project],
    event.activate === true ? project.id : state.activeProjectId,
    groups,
    state.activeGroupId
  )
}

/**
 * Hook to auto-save projects when the store changes
 * Subscribes to project store changes and triggers debounced writes
 */
export function useProjectsAutoSave(): void {
  const hasInitialized = useRef(false)

  useEffect(() => {
    // Web/remote mode: the project list is a read-only mirror of the desktop's
    // store; never persist from the browser (the stubbed plugin-store would
    // silently drop writes, and edits belong on the desktop anyway).
    if (!isTauriContext()) return

    let coalesceTimer: ReturnType<typeof setTimeout> | null = null
    let pendingPreviousProjects: ProjectSnapshot[] | null = null

    /**
     * Serialise and write the snapshot from the CURRENT store state.
     *
     * Reads the store at call time rather than closing over the change event,
     * so a coalesced flush persists the latest selection rather than whichever
     * intermediate one happened to schedule it. `previousProjects` still comes
     * from the start of the window — that is what secret cleanup must diff
     * against.
     */
    const flushSnapshot = (previousProjects: ProjectSnapshot[]): Promise<void> => {
      const current = useProjectStore.getState()
      return persistProjectsSnapshot(
        current.projects,
        current.activeProjectId,
        persistenceApi.writeDebounced,
        previousProjects,
        current.groups,
        current.activeGroupId
      ).catch((err: unknown) => {
        console.error('Failed to auto-save projects:', err)
      })
    }

    /** Run a queued focus-only flush now, if one is waiting. */
    const flushCoalescedNow = async (): Promise<void> => {
      if (!coalesceTimer) return
      clearTimeout(coalesceTimer)
      coalesceTimer = null
      const previous = pendingPreviousProjects ?? []
      pendingPreviousProjects = null
      await flushSnapshot(previous)
    }
    pendingFocusSnapshotFlushes.add(flushCoalescedNow)

    // The desktop store remains the source of truth. Keep the existing host
    // registry mirror ready for local MCP callers even with remote access off.
    // Only summaries cross this boundary; environment values stay renderer-local.
    const syncHostMirror = (
      state: ReturnType<typeof useProjectStore.getState>,
      projectSwitched = false
    ): void => {
      void syncProjects(
        toProjectSummaries(state.projects, state.activeProjectId),
        state.activeProjectId || null,
        toProjectGroupSummaries(state.groups)
      )
        .then((result) => {
          if (!result.success) {
            console.warn('[projects] host sync unsuccessful:', result.error)
          }
          // Reload only after the host has accepted the new default; otherwise
          // the project-scoped MCP mirror would target the previous project.
          if (projectSwitched && result.success) {
            void useMcpStore.getState().load()
          }
        })
        .catch((err: unknown) => {
          console.debug('[projects] host sync failed', err)
        })
    }

    // A loader can have completed before this effect subscribes (including
    // remounts). Seed the same host mirror without writing another truth file.
    const initialState = useProjectStore.getState()
    if (initialState.isLoaded) syncHostMirror(initialState)

    // Subscribe to project store changes
    const unsubscribe = useProjectStore.subscribe((state, prevState) => {
      // Skip auto-saving if the store is not yet loaded
      if (!state.isLoaded) {
        return
      }

      if (
        !prevState.isLoaded ||
        state.projects !== prevState.projects ||
        state.groups !== prevState.groups ||
        state.activeProjectId !== prevState.activeProjectId ||
        state.activeGroupId !== prevState.activeGroupId
      ) {
        const projectSwitched =
          prevState.isLoaded &&
          hasInitialized.current &&
          (state.activeProjectId !== prevState.activeProjectId ||
            state.projects.find((p) => p.isDefault === true)?.id !==
              prevState.projects.find((p) => p.isDefault === true)?.id)
        syncHostMirror(state, projectSwitched)
      }

      // If we just transitioned to loaded, mark it initialized and skip saving
      if (!prevState.isLoaded) {
        hasInitialized.current = true
        return
      }

      // Skip the first state change (only if we haven't initialized yet, e.g. in tests where isLoaded starts as true)
      if (!hasInitialized.current) {
        hasInitialized.current = true
        return
      }

      // Only save if projects, groups, activeProjectId or activeGroupId changed
      if (
        state.projects === prevState.projects &&
        state.groups === prevState.groups &&
        state.activeProjectId === prevState.activeProjectId &&
        state.activeGroupId === prevState.activeGroupId
      ) {
        return
      }

      // `selectProject` restamps `isActive` and retargets the group preference,
      // so the store reference always moves on a switch. Ask what actually
      // changed rather than trusting the reference: a focus-only change still
      // belongs in the snapshot, but not at the price of rebuilding a persisted
      // record for every project on every click.
      const structural =
        hasStructuralProjectChange(state.projects, prevState.projects) ||
        hasStructuralGroupChange(state.groups, prevState.groups)

      if (structural) {
        // An edit to the set itself — write now, and let this write subsume
        // whatever a focus change had queued.
        if (coalesceTimer) {
          clearTimeout(coalesceTimer)
          coalesceTimer = null
        }
        const previous = pendingPreviousProjects ?? prevState.projects
        pendingPreviousProjects = null
        void flushSnapshot(previous)
      } else {
        pendingPreviousProjects ??= prevState.projects
        if (!coalesceTimer) {
          coalesceTimer = setTimeout(() => {
            coalesceTimer = null
            const previous = pendingPreviousProjects ?? []
            pendingPreviousProjects = null
            void flushSnapshot(previous)
          }, FOCUS_ONLY_COALESCE_MS)
        }
      }
    })

    // Host-driven MCP project mutations. The desktop host owns the project
    // registry for workspace tools; mirror its import/remove into this store so
    // autosave persists the change without a random-id conflict. `listen()`
    // resolves asynchronously, so an unmount that wins the race disposes the
    // late subscription instead of leaking it.
    let cancelled = false
    let unlisten: UnlistenFn | undefined
    try {
      void listen<McpWorkspaceProjectMutatedEvent>('se:mcp-workspace-project-mutated', (event) => {
        if (cancelled) return
        applyMcpWorkspaceProjectMutation(event.payload)
      })
        .then((dispose) => {
          if (cancelled) dispose()
          else unlisten = dispose
        })
        .catch((err: unknown) => {
          console.debug('[projects] MCP workspace mutation listener unavailable', err)
        })
    } catch (err) {
      console.debug('[projects] MCP workspace mutation listener unavailable', err)
    }

    return () => {
      cancelled = true
      unlisten?.()
      unsubscribe()
      // Withdraw only this instance's flusher; the others stay registered.
      pendingFocusSnapshotFlushes.delete(flushCoalescedNow)
      if (coalesceTimer) {
        clearTimeout(coalesceTimer)
        coalesceTimer = null
      }
      // Not flushed here: unmount races app close, and this component's unmount
      // is not a reliable moment to write. The close path calls
      // `flushPendingProjectsSnapshot` before its write flush instead — it used
      // to say the close path "already" covered this, which was not true: that
      // path flushes queued writes, and a coalesced change has queued none.
      pendingPreviousProjects = null
    }
  }, [])
}

export function usePersistProjects(): () => Promise<void> {
  return useCallback(async () => {
    const { projects, activeProjectId, activeGroupId, groups } = useProjectStore.getState()
    await persistProjectsSnapshot(
      projects,
      activeProjectId,
      persistenceApi.writeDebounced,
      undefined,
      groups,
      activeGroupId
    )
  }, [])
}

export function usePersistProjectsImmediate(): () => Promise<void> {
  return useCallback(async () => {
    const { projects, activeProjectId, activeGroupId, groups } = useProjectStore.getState()
    await persistProjectsSnapshot(
      projects,
      activeProjectId,
      persistenceApi.write,
      undefined,
      groups,
      activeGroupId
    )
  }, [])
}

export function useDeleteProjectWithCascade(): (id: string) => Promise<void> {
  return useCallback(async (id: string) => {
    // Get project before deletion to clean up secrets
    const project = useProjectStore.getState().projects.find((p) => p.id === id)

    // Delete secrets from secure storage
    if (project) {
      await deleteSecrets(project.id, project.envVars)
    }

    // Project attribution is secondary to Conversation ownership. Deleting a
    // project therefore hides its terminal views but never terminates or drops
    // Conversation-scoped PTYs, claims, or passive workspace refs.
    useTerminalStore.getState().cleanupProjectTerminals(id)

    // Delete the project from the store
    useProjectStore.getState().deleteProject(id)

    // Cascade delete renderer-local project state only. The preserved legacy workspace manifest
    // is immutable migration evidence and is never deleted by a normal project operation.
    await Promise.all([
      persistenceApi.delete(PersistenceKeys.terminals(id)),
      persistenceApi.delete(PersistenceKeys.snapshots(id))
    ])

    // Persist the updated projects list
    const { projects, activeProjectId, activeGroupId, groups } = useProjectStore.getState()
    const persistedProjects = await Promise.all(
      projects.map((project) => toPersistedProject(project))
    )
    const data: PersistedProjectData = {
      projects: persistedProjects,
      groups: groups as PersistedProjectGroup[],
      activeProjectId,
      activeGroupId,
      updatedAt: new Date().toISOString()
    }
    await persistenceApi.write(PersistenceKeys.projects, data)
  }, [])
}
