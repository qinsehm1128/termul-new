import type { ResumeSpawnResult } from '@shared/types/agent-hooks.types'
import type { ConversationId } from '@shared/types/conversation.types'
import type {
  RecoveryActionName,
  RecoveryItemV1,
  ResolveRecoveryItemRequest
} from '@shared/types/conversation-recovery.types'
import type {
  EditorResourceDescriptor,
  SessionWorkspacePaneNode,
  SessionWorkspaceResourceDescriptor,
  SessionWorkspaceV1,
  TerminalResourceDescriptor
} from '@shared/types/session-workspace.types'
import { useEffect } from 'react'
import {
  getCurrentConversation,
  useConversationStore
} from '@/features/agent-session/stores/conversation-store'
import { isTerminalRestoreInProgress } from '@/hooks/useTerminalAutoSave'
import { agentHooksApi } from '@/lib/agent-hooks-api'
import { logFrontendError } from '@/lib/log-api'
import { sessionWorkspaceApi } from '@/lib/session-workspace-api'
import { randomUUID } from '@/lib/uuid'
import { getAgentHookRuntimeState } from '@/stores/agent-hook-state-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useEditorStore } from '@/stores/editor-store'
import { useProjectStore } from '@/stores/project-store'
import { useSessionWorkspaceSyncStore } from '@/stores/session-workspace-sync-store'
import { useTerminalStore } from '@/stores/terminal-store'
import type { WorkspaceTab } from '@/stores/workspace-store'
import {
  editorTabId,
  retireTerminalRecord,
  terminalTabId,
  useWorkspaceStore
} from '@/stores/workspace-store'
import type { LeafNode, PaneNode, SplitNode } from '@/types/workspace.types'

const WRITE_DEBOUNCE_MS = 500
const alwaysCurrent = (): boolean => true
let updateIdentity: string | null = null

export type SessionWorkspaceActivationGuard = () => boolean

function rendererIdentity(): string {
  updateIdentity ??= `renderer-${randomUUID()}`
  return updateIdentity
}

export function getActiveConversationId(): ConversationId | null {
  return useConversationStore.getState().activeConversationId
}

function serializeTopology(
  node: PaneNode,
  conversationId: ConversationId
): SessionWorkspacePaneNode {
  if (node.type === 'split') {
    return {
      type: 'split',
      id: node.id,
      direction: node.direction,
      children: node.children.map((child) => serializeTopology(child, conversationId)),
      sizes: node.sizes
    }
  }
  const terminalIds: string[] = []
  const editorIds: string[] = []
  const terminals = useTerminalStore.getState().terminals
  for (const tab of node.tabs) {
    if (tab.type === 'terminal') {
      const terminal = terminals.find((candidate) => candidate.id === tab.terminalId)
      if (terminal?.conversationId === conversationId) terminalIds.push(tab.terminalId)
    }
    if (tab.type === 'editor') editorIds.push(editorTabId(tab.filePath))
  }
  return {
    type: 'leaf',
    id: node.id,
    terminalIds,
    editorIds,
    activeTabId: node.activeTabId
  }
}

function collectReferencedIds(
  node: SessionWorkspacePaneNode,
  terminals: Set<string>,
  editors: Set<string>
): void {
  if (node.type === 'split') {
    for (const child of node.children) collectReferencedIds(child, terminals, editors)
    return
  }
  for (const id of node.terminalIds) terminals.add(id)
  for (const id of node.editorIds) editors.add(id)
}

export function buildSessionWorkspace(conversationId: ConversationId): SessionWorkspaceV1 {
  const workspaceState = useWorkspaceStore.getState()
  const topology = serializeTopology(workspaceState.root, conversationId)
  const referencedTerminals = new Set<string>()
  const referencedEditors = new Set<string>()
  collectReferencedIds(topology, referencedTerminals, referencedEditors)
  const resources: SessionWorkspaceResourceDescriptor[] = []

  for (const terminal of useTerminalStore.getState().terminals) {
    if (terminal.conversationId !== conversationId || !terminal.ptyId) continue
    // A record the user has closed AND whose resume was refused is a dead end:
    // it renders nothing and cannot be revived. Keeping it in the manifest makes
    // `reconcileTerminalResources` re-materialize the tab on the next sync, so
    // closing it never sticks — that is where the phantom "Restored terminal"
    // comes from. A hidden record that is still healthy stays: it is a live PTY
    // the user can reopen.
    if (terminal.isHidden && terminal.healthStatus === 'disconnected') continue
    const agentDescriptor = terminal.agentSession?.descriptor_ref
      ? {
          descriptorId: terminal.agentSession.descriptor_ref.descriptor_id,
          generation: terminal.agentSession.descriptor_ref.generation
        }
      : terminal.agentDescriptor
    const descriptor: TerminalResourceDescriptor = {
      kind: 'terminal',
      terminalId: terminal.ptyId,
      terminalRecordId: terminal.id,
      conversationId,
      ...(agentDescriptor ? { agentDescriptor } : {})
    }
    resources.push(descriptor)
  }

  for (const [filePath] of useEditorStore.getState().openFiles) {
    const editorId = editorTabId(filePath)
    if (!referencedEditors.has(editorId)) continue
    const descriptor: EditorResourceDescriptor = { kind: 'editor', editorId, filePath }
    resources.push(descriptor)
  }

  return {
    schemaVersion: 1,
    conversationId,
    revision: 0,
    updatedAtUtc: '',
    updateIdentity: rendererIdentity(),
    topology,
    activePaneId: workspaceState.activePaneId,
    resources,
    projectionState: { status: 'native' }
  }
}

function rebuildTopology(
  node: SessionWorkspacePaneNode,
  terminals: ReadonlyMap<string, TerminalResourceDescriptor>,
  editors: ReadonlyMap<string, EditorResourceDescriptor>,
  conversationId: ConversationId
): PaneNode {
  if (node.type === 'split') {
    const split: SplitNode = {
      type: 'split',
      id: node.id,
      direction: node.direction,
      children: node.children.map((child) =>
        rebuildTopology(child, terminals, editors, conversationId)
      ),
      sizes: node.sizes
    }
    return split
  }
  const tabs: WorkspaceTab[] = []
  const liveTerminals = useTerminalStore.getState().terminals
  for (const terminalId of node.terminalIds) {
    const descriptor = terminals.get(terminalId)
    const live = liveTerminals.find((terminal) => terminal.id === terminalId)
    const liveConversationId = live?.conversationId
    if (
      !descriptor ||
      descriptor.conversationId !== conversationId ||
      liveConversationId !== conversationId
    ) {
      continue
    }
    tabs.push({ type: 'terminal', id: terminalTabId(terminalId), terminalId })
  }
  for (const editorId of node.editorIds) {
    const descriptor = editors.get(editorId)
    if (!descriptor) continue
    tabs.push({
      type: 'editor',
      id: editorTabId(descriptor.filePath),
      filePath: descriptor.filePath
    })
  }
  const activeTabId =
    node.activeTabId && tabs.some((tab) => tab.id === node.activeTabId)
      ? node.activeTabId
      : (tabs[0]?.id ?? null)
  const leaf: LeafNode = { type: 'leaf', id: node.id, tabs, activeTabId }
  return leaf
}

function firstLeafId(node: PaneNode): string | null {
  if (node.type === 'leaf') return node.id
  for (const child of node.children) {
    const id = firstLeafId(child)
    if (id) return id
  }
  return null
}

function findLeafId(node: PaneNode, id: string): boolean {
  if (node.type === 'leaf') return node.id === id
  return node.children.some((child) => findLeafId(child, id))
}

function projectIdForConversation(conversationId: ConversationId): string {
  const conversation = getCurrentConversation(useConversationStore.getState(), conversationId)
  if (conversation?.projectAttachment?.projectId) return conversation.projectAttachment.projectId
  if (conversation && conversation.executionTarget.kind !== 'workspace') {
    return conversation.executionTarget.projectId
  }
  return useProjectStore.getState().activeProjectId
}

// Sharing a promise avoids duplicate client plans during concurrent reconciles.
// The host's durable descriptor/generation claim remains the authorization and
// cross-window/cross-instance idempotency boundary.
const pendingAgentResumes = new Map<string, Promise<ResumeSpawnResult>>()

async function resumeOwnedAgent(
  resource: TerminalResourceDescriptor,
  conversationId: ConversationId
): Promise<ResumeSpawnResult | null> {
  const reference = resource.agentDescriptor
  const projectId = projectIdForConversation(conversationId)
  if (
    !reference ||
    !projectId ||
    resource.conversationId !== conversationId ||
    !useAppSettingsStore.getState().settings.resumeAgentSessionsOnRestore
  )
    return null
  const runtime = getAgentHookRuntimeState(resource.terminalId)
  if (
    runtime &&
    (runtime.state === 'ended' ||
      !['confirmed', 'interrupted'].includes(runtime.restore_state) ||
      runtime.identity.source !== 'hook')
  )
    return null
  const facade = agentHooksApi
  const key = `${reference.descriptorId}:${reference.generation}`
  const existing = pendingAgentResumes.get(key)
  if (existing) return existing
  const operation = (async () => {
    // The host re-checks hook confirmation, ownership, ended/stale state,
    // settings and PTY liveness. A saved reference alone grants no trust.
    const plan = await facade.resumePlan!({
      descriptor_id: reference.descriptorId,
      project_id: projectId,
      expected_generation: reference.generation
    })
    return facade.resumeSpawn!({
      plan_id: plan.plan_id,
      descriptor_id: reference.descriptorId,
      expected_generation: reference.generation
    })
  })()
  pendingAgentResumes.set(key, operation)
  try {
    return await operation
  } finally {
    pendingAgentResumes.delete(key)
  }
}

async function reconcileTerminalResources(
  conversationId: ConversationId,
  workspace: SessionWorkspaceV1,
  isCurrent: SessionWorkspaceActivationGuard
): Promise<boolean> {
  if (!isCurrent()) return false
  const descriptors = new Map<string, TerminalResourceDescriptor>()
  for (const resource of workspace.resources) {
    if (
      resource.kind === 'terminal' &&
      resource.conversationId === conversationId &&
      !descriptors.has(resource.terminalId)
    ) {
      descriptors.set(resource.terminalId, resource)
    }
  }

  const terminalStore = useTerminalStore.getState()
  const projectId = projectIdForConversation(conversationId)
  for (const descriptor of descriptors.values()) {
    if (!isCurrent()) return false
    // Materialize the passive record before requesting replay so the global
    // detached-output listener can capture bytes delivered during resume.
    terminalStore.hydrateTerminalResource(descriptor, undefined, projectId)
    if (descriptor.agentDescriptor) {
      useTerminalStore.setState((state) => ({
        terminals: state.terminals.map((record) =>
          record.id === (descriptor.terminalRecordId ?? descriptor.terminalId)
            ? { ...record, agentDescriptor: descriptor.agentDescriptor }
            : record
        )
      }))
    }
  }

  await Promise.all(
    Array.from(descriptors.values(), async (descriptor) => {
      if (!isCurrent()) return
      const recordId = descriptor.terminalRecordId ?? descriptor.terminalId
      const result = await useTerminalStore.getState().resumeTerminalResource(recordId)
      if (!result.success) {
        void logFrontendError({
          level: 'warn',
          source: 'session-workspace-sync.terminal-resume',
          message: `code=${result.code} conversationId=${conversationId} terminalId=${descriptor.terminalId}`
        })
        // `TERMINAL_GONE` can never be retried — the manifest reference
        // outlived its PTY, which is what every app exit leaves behind. Retire
        // record and tab together so the next manifest write stops carrying it
        // and the dead tab does not come back on the following launch.
        //
        // Deliberately AHEAD of the staleness guard: a gone PTY is a global
        // fact, not an activation-scoped one. Dropping it because the user
        // switched Conversations during the resume round-trip leaves the record
        // in the global store, where `syncTerminalTabs` materializes it as a
        // dead tab in whatever project is active next and `persistState` can
        // write that zombie into the saved layout. The guard below still covers
        // everything that IS activation-scoped.
        if (result.code === 'TERMINAL_GONE') {
          let replacement: ResumeSpawnResult | null = null
          if (isCurrent()) {
            try {
              replacement = await resumeOwnedAgent(descriptor, conversationId)
            } catch (error) {
              // The host rejects ended/stale/unconfirmed/non-owned identities.
              // No client retry loop and no fallback to layout-supplied argv.
              void logFrontendError({
                level: 'warn',
                source: 'session-workspace-sync.agent-resume',
                message: `agent resume refused conversationId=${conversationId} reason=${error instanceof Error ? error.message : String(error)}`
              })
            }
          }
          if (replacement) {
            // Project switches never cancel or kill a host-owned replacement.
            // Rebind the passive record and index together, even if the view
            // changed while the host was responding.
            descriptor.terminalRecordId ??= recordId
            descriptor.terminalId = replacement.pty_id
            descriptor.agentDescriptor = {
              descriptorId: descriptor.agentDescriptor!.descriptorId,
              generation: replacement.generation
            }
            const current = useTerminalStore.getState()
            current.hydrateTerminalResource(descriptor, undefined, projectId)
            useTerminalStore.setState((state) => ({
              terminals: state.terminals.map((terminal) =>
                terminal.id === recordId
                  ? { ...terminal, agentDescriptor: descriptor.agentDescriptor }
                  : terminal
              )
            }))
            const record = useTerminalStore.getState().terminals.find((t) => t.id === recordId)
            if (record?.agentSession) {
              useTerminalStore.getState().setTerminalAgentSession(recordId, {
                ...record.agentSession,
                descriptor_ref: {
                  descriptor_id: descriptor.agentDescriptor.descriptorId,
                  generation: replacement.generation
                }
              })
            }
            const rebound = await useTerminalStore.getState().resumeTerminalResource(recordId)
            if (!rebound.success) {
              void logFrontendError({
                level: 'warn',
                source: 'session-workspace-sync.agent-resume',
                message: `rebound resume failed code=${rebound.code} conversationId=${conversationId} terminalId=${replacement.pty_id}`
              })
            }
          } else retireTerminalRecord(recordId)
        }
      }
      if (!isCurrent()) return
    })
  )
  return isCurrent()
}

function loadConversationWorkspace(
  conversationId: ConversationId,
  workspace: SessionWorkspaceV1,
  isCurrent: SessionWorkspaceActivationGuard
): boolean {
  if (!isCurrent()) return false
  const terminals = new Map<string, TerminalResourceDescriptor>()
  const editors = new Map<string, EditorResourceDescriptor>()
  for (const resource of workspace.resources) {
    if (resource.kind === 'terminal') {
      terminals.set(resource.terminalRecordId ?? resource.terminalId, resource)
    } else editors.set(resource.editorId, resource)
  }
  let root: PaneNode = workspace.topology
    ? rebuildTopology(workspace.topology, terminals, editors, conversationId)
    : { type: 'leaf', id: randomUUID(), tabs: [], activeTabId: null }
  let firstPaneId = firstLeafId(root)
  if (!firstPaneId) {
    firstPaneId = randomUUID()
    root = { type: 'leaf', id: firstPaneId, tabs: [], activeTabId: null }
  }
  const activePaneId =
    workspace.activePaneId && findLeafId(root, workspace.activePaneId)
      ? workspace.activePaneId
      : firstPaneId
  if (!isCurrent()) return false
  useWorkspaceStore.setState({ root, activePaneId })
  const editorStore = useEditorStore.getState()
  for (const editor of editors.values()) {
    if (!isCurrent()) return false
    if (!editorStore.openFiles.has(editor.filePath)) {
      void editorStore.openFile(editor.filePath).catch(() => undefined)
    }
  }
  return true
}

export async function loadSessionWorkspace(
  conversationId: ConversationId,
  isCurrent: SessionWorkspaceActivationGuard = alwaysCurrent
): Promise<boolean> {
  if (!isCurrent()) return false
  const store = useSessionWorkspaceSyncStore.getState()
  store.setRestoreInProgress(conversationId, true)
  try {
    const result = await sessionWorkspaceApi.getWorkspace(conversationId)
    if (!isCurrent()) return false
    if (!result.success) {
      void logFrontendError({
        source: 'session-workspace-sync',
        message: `workspace load failed code=${result.code} conversationId=${conversationId}`
      })
      return false
    }
    const outcome = result.data
    const outcomeConversationId =
      outcome.status === 'loaded' ? outcome.workspace.conversationId : outcome.conversationId
    if (outcomeConversationId !== conversationId) {
      void logFrontendError({
        level: 'error',
        source: 'session-workspace-sync',
        message: `conversationId=${conversationId} code=CONVERSATION_WORKSPACE_IDENTITY_MISMATCH`
      })
      return false
    }
    store.setLoadOutcome(conversationId, outcome)
    if (outcome.status === 'loaded') {
      const reconciled = await reconcileTerminalResources(
        conversationId,
        outcome.workspace,
        isCurrent
      )
      if (!isCurrent() || !reconciled) return false
      if (!loadConversationWorkspace(conversationId, outcome.workspace, isCurrent)) return false
      store.setBasedRevision(conversationId, outcome.workspace.revision)
      // A conflict means "your base revision is stale". Having just re-read the
      // host's workspace and adopted its revision, it no longer is — and
      // leaving the flag set is not harmless: `performSessionWorkspaceWrite`
      // skips outright while a conflict is recorded, so every later write for
      // this Conversation is silently dropped. Its topology then freezes
      // forever, which makes each open find no terminal, spawn another one, and
      // bump the revision again. The banner was the only escape.
      store.setConflict(conversationId, null)
      store.setRecoveryItems(conversationId, [])
      return true
    }
    if (!isCurrent()) return false
    store.setBasedRevision(conversationId, null)
    store.setRecoveryItems(
      conversationId,
      outcome.status === 'recoveryRequired' ? outcome.recoveryItems : []
    )
    return false
  } finally {
    if (isCurrent()) store.setRestoreInProgress(conversationId, false)
  }
}

/**
 * Take the host's current workspace revision without touching the pane tree.
 *
 * The host bumps the revision itself when it registers a terminal as a
 * Conversation resource — `mutate_terminal_ref` writes with the identity
 * `host:terminalResource` (src-tauri/src/conversation/session_workspace.rs:484).
 * That write is the direct consequence of a spawn the renderer just asked for,
 * so letting the next auto-save collide with it shows the user a "workspace
 * changed elsewhere" banner for their own click.
 *
 * Adopting the revision is lossless because that host write only ever edits
 * `resources`, and {@link buildSessionWorkspace} rebuilds `resources` from the
 * terminal store on the next write — with `terminalRecordId` filled in, which
 * the host's own entry lacks. The tree is deliberately not reloaded: the tab
 * for the new terminal exists only in the renderer at this point, and the
 * host's copy of the topology is the pre-spawn one.
 */
export async function adoptHostWorkspaceRevision(conversationId: ConversationId): Promise<boolean> {
  const result = await sessionWorkspaceApi.getWorkspace(conversationId)
  if (!result.success || result.data.status !== 'loaded') return false
  const store = useSessionWorkspaceSyncStore.getState()
  // The user can switch Conversations during the round-trip; adopting a
  // revision for one that is no longer active would arm the next write with a
  // revision from the wrong workspace.
  if (store.activeConversationId !== conversationId) return false
  store.setBasedRevision(conversationId, result.data.workspace.revision)
  // Clear a conflict only when the host itself made the last write. A genuine
  // "changed elsewhere" — another window, another device — carries a
  // `renderer-*` identity and must keep its banner, because that edit is one
  // the user has not seen.
  if (result.data.workspace.updateIdentity?.startsWith('host:')) {
    store.setConflict(conversationId, null)
  }
  return true
}

export type SessionWorkspaceWriteResult =
  | 'updated'
  | 'conflict'
  | 'recoveryRequired'
  | 'failed'
  | 'skipped'

export async function performSessionWorkspaceWrite(
  conversationId: ConversationId
): Promise<SessionWorkspaceWriteResult> {
  const store = useSessionWorkspaceSyncStore.getState()
  if (
    !conversationId ||
    getActiveConversationId() !== conversationId ||
    store.activeConversationId !== conversationId ||
    store.isRestoreInProgress(conversationId) ||
    isTerminalRestoreInProgress() ||
    store.getConflict(conversationId)
  ) {
    return 'skipped'
  }
  const result = await sessionWorkspaceApi.writeWorkspace(
    conversationId,
    store.getBasedRevision(conversationId),
    buildSessionWorkspace(conversationId)
  )
  if (!result.success) {
    void logFrontendError({
      source: 'session-workspace-sync',
      message: `workspace write failed code=${result.code} conversationId=${conversationId}`
    })
    return 'failed'
  }
  if (result.data.status === 'updated') {
    store.setBasedRevision(conversationId, result.data.revision)
    return 'updated'
  }
  if (result.data.status === 'conflict') {
    store.setConflict(conversationId, {
      conversationId,
      currentRevision: result.data.currentRevision,
      currentUpdatedAtUtc: result.data.currentUpdatedAtUtc,
      currentUpdateIdentity: result.data.currentUpdateIdentity
    })
    return 'conflict'
  }
  store.setRecoveryItems(conversationId, result.data.recoveryItems)
  return 'recoveryRequired'
}

export async function resolveSessionWorkspaceConflict(
  conversationId: ConversationId,
  action: 'reload' | 'overwrite' | 'dismiss'
): Promise<void> {
  const store = useSessionWorkspaceSyncStore.getState()
  const conflict = store.getConflict(conversationId)
  if (!conflict) return
  if (action === 'reload') {
    store.setConflict(conversationId, null)
    await loadSessionWorkspace(conversationId)
    return
  }
  store.setBasedRevision(conversationId, conflict.currentRevision)
  store.setConflict(conversationId, null)
  if (action === 'overwrite') {
    const outcome = await performSessionWorkspaceWrite(conversationId)
    if (outcome === 'failed' || outcome === 'skipped') {
      store.setConflict(conversationId, conflict)
    }
  }
}

export async function resolveSessionWorkspaceRecovery(
  conversationId: ConversationId,
  item: RecoveryItemV1,
  action: RecoveryActionName
): Promise<void> {
  const common = { recoveryId: item.recoveryId, expectedRevision: item.revision }
  let request: ResolveRecoveryItemRequest
  switch (action) {
    case 'inspect':
      request = { ...common, action, payload: {} }
      break
    case 'associateConversation':
      request = {
        ...common,
        action,
        idempotencyKey: randomUUID(),
        payload: { conversationId }
      }
      break
    case 'startEmptyWorkspace':
      request = {
        ...common,
        action,
        idempotencyKey: randomUUID(),
        payload: {
          conversationId,
          expectedWorkspaceRevision: useSessionWorkspaceSyncStore
            .getState()
            .getBasedRevision(conversationId)
        }
      }
      break
    case 'dismissPreservedSource':
      request = {
        ...common,
        action,
        idempotencyKey: randomUUID(),
        payload: { reasonCode: 'deferLegacyProjection' }
      }
      break
  }
  const result = await sessionWorkspaceApi.resolveRecovery(request)
  if (!result.success) {
    void logFrontendError({
      source: 'session-workspace-sync',
      message: `recovery action failed code=${result.code} conversationId=${conversationId} recoveryId=${item.recoveryId} action=${action}`
    })
    return
  }
  const updated: RecoveryItemV1 = {
    ...item,
    status: result.data.status,
    revision: result.data.recoveryRevision
  }
  const store = useSessionWorkspaceSyncStore.getState()
  store.setRecoveryItems(
    conversationId,
    store
      .getRecoveryItems(conversationId)
      .map((existing) => (existing.recoveryId === item.recoveryId ? updated : existing))
  )
  if (result.data.workspaceChanged) await loadSessionWorkspace(conversationId)
}

export function useSessionWorkspaceBootstrap(): void {
  const conversationId = useConversationStore((state) => state.activeConversationId)
  useEffect(() => {
    useSessionWorkspaceSyncStore.getState().setActiveConversationId(conversationId)
  }, [conversationId])
}

export function useSessionWorkspaceSync(conversationId: ConversationId | null): void {
  useEffect(() => {
    if (!conversationId) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = (): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        void performSessionWorkspaceWrite(conversationId)
      }, WRITE_DEBOUNCE_MS)
    }
    const unsubscribeWorkspace = useWorkspaceStore.subscribe((state, previous) => {
      if (state.root !== previous.root || state.activePaneId !== previous.activePaneId) schedule()
    })
    const unsubscribeEditor = useEditorStore.subscribe((state, previous) => {
      if (state.openFiles !== previous.openFiles) schedule()
    })
    const unsubscribeTerminal = useTerminalStore.subscribe((state, previous) => {
      if (state.terminals !== previous.terminals) schedule()
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsubscribeWorkspace()
      unsubscribeEditor()
      unsubscribeTerminal()
    }
  }, [conversationId])
}
