import { useEffect } from 'react'
import { toast } from '@/hooks/use-toast'
import { focusPaneSurface } from '@/lib/pane-navigation'
import { sendDesktopNotification } from '@/lib/tauri-notification-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { getCurrentWindow } from '@/lib/tauri-window'
import { type AgentHookRuntimeState, useAgentHookStateStore } from '@/stores/agent-hook-state-store'
import {
  type AttentionItem,
  type AttentionSoundPrefs,
  isAttentionItemMuted,
  isUrgentAttentionKind,
  selectUnreadAttentionCount,
  useAttentionStore
} from '@/stores/attention-store'
import {
  canShortcutRunInContext,
  matchesShortcut,
  shouldAppHandleTerminalShortcut,
  useKeyboardShortcutsStore
} from '@/stores/keyboard-shortcuts-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { findPaneContainingTab, useWorkspaceStore } from '@/stores/workspace-store'

export const JUMP_TO_NEXT_ATTENTION_EVENT = 'se:jump-to-next-attention'

type WebAudioContextCtor = new () => AudioContext

let sharedAudioContext: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const ctor =
    (window as unknown as { AudioContext?: WebAudioContextCtor }).AudioContext ??
    (window as unknown as { webkitAudioContext?: WebAudioContextCtor }).webkitAudioContext
  if (!ctor) return null
  if (!sharedAudioContext) {
    try {
      sharedAudioContext = new ctor()
    } catch {
      return null
    }
  }
  return sharedAudioContext
}

/** @internal Testing helper to reset cached AudioContext between tests. */
export function _resetAttentionAudioContextForTesting(): void {
  sharedAudioContext = null
}

/**
 * Check whether the application window is actively visible AND focused.
 * Respects both `document.visibilityState` and `document.hasFocus()`.
 */
export function isWindowFocusedAndVisible(): boolean {
  if (typeof document === 'undefined') return false
  if (document.visibilityState === 'hidden') return false
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false
  return true
}

/**
 * Play a subtle, synthesized WebAudio tone for an attention event.
 * Uses soft sine envelopes scaled by `prefs.volume` so notifications never startle.
 */
export function playAttentionSound(
  category: 'approval' | 'done',
  prefs: AttentionSoundPrefs
): boolean {
  if (!prefs.enabled || prefs.volume <= 0) return false
  const toneChoice = category === 'approval' ? prefs.approvalSound : prefs.doneSound
  if (toneChoice === 'none') return false

  const ctx = getAudioContext()
  if (!ctx) return false

  try {
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void ctx.resume().catch(() => undefined)
    }

    const now = ctx.currentTime
    const peakGain = Math.min(0.22, Math.max(0.01, prefs.volume * 0.16))

    const scheduleNote = (freq: number, startOffset: number, duration: number, gainScale = 1) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(freq, now + startOffset)
      gain.gain.setValueAtTime(0.0001, now + startOffset)
      gain.gain.exponentialRampToValueAtTime(
        Math.max(0.0002, peakGain * gainScale),
        now + startOffset + 0.015
      )
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + startOffset)
      osc.stop(now + startOffset + duration + 0.01)
    }

    if (category === 'approval') {
      if (toneChoice === 'ping') {
        scheduleNote(880, 0, 0.18)
      } else if (toneChoice === 'bell') {
        scheduleNote(784, 0, 0.22)
        scheduleNote(1046.5, 0.09, 0.26, 0.85)
      } else {
        // 'chime': warm two-note ascending fifth
        scheduleNote(587.33, 0, 0.16)
        scheduleNote(880, 0.08, 0.24, 0.9)
      }
    } else if (toneChoice === 'chime') {
      scheduleNote(523.25, 0, 0.14, 0.8)
      scheduleNote(659.25, 0.07, 0.18, 0.75)
    } else {
      // 'soft': single gentle completion note
      scheduleNote(523.25, 0, 0.16, 0.7)
    }

    return true
  } catch {
    return false
  }
}

/**
 * Sync the macOS/desktop Dock badge count via the Tauri window API.
 * Safe no-op on web or runtimes without `setBadgeCount`.
 */
export async function syncDockBadge(count: number, enabled: boolean): Promise<void> {
  if (!isTauriContext()) return
  try {
    const win = getCurrentWindow() as { setBadgeCount?: (count?: number) => Promise<void> }
    if (typeof win.setBadgeCount !== 'function') return
    await win.setBadgeCount(enabled && count > 0 ? count : undefined)
  } catch {
    // Best-effort badge sync; unsupported platforms or window states are ignored.
  }
}

/**
 * Check whether OS notifications are explicitly blocked/unavailable in the current runtime.
 */
export function isOsNotificationBlocked(): boolean {
  if (isTauriContext()) return false
  if (typeof Notification === 'undefined') return true
  return Notification.permission === 'denied'
}

/**
 * Dispatch an OS notification for an attention item, falling back to an in-app toast
 * when OS notifications are blocked and `soundPrefs.inAppToastFallback` is enabled.
 */
export async function notifyAttentionWithFallback(
  item: AttentionItem,
  options?: { projectName?: string; osBlocked?: boolean }
): Promise<void> {
  const { mutedScopeIds, soundPrefs } = useAttentionStore.getState()
  if (isAttentionItemMuted(item, mutedScopeIds)) return

  const project = useProjectStore.getState().projects.find((p) => p.id === item.projectId)
  const heading = options?.projectName ?? project?.name ?? 'Se'
  const body = item.detail ? `${item.title} — ${item.detail}` : item.title
  const blocked = options?.osBlocked ?? isOsNotificationBlocked()

  if (blocked) {
    if (soundPrefs.inAppToastFallback) {
      toast({
        title: heading,
        description: body,
        variant: item.kind === 'error' ? 'destructive' : 'default'
      })
    }
    return
  }

  await sendDesktopNotification(heading, body)
}

/**
 * Jump directly to an attention item's project, worktree, and terminal pane,
 * focusing the surface and marking non-approval items read.
 */
export function jumpToAttentionItem(item: AttentionItem): boolean {
  const projectStore = useProjectStore.getState()
  if (item.projectId && projectStore.projects.some((p) => p.id === item.projectId)) {
    projectStore.selectProject(item.projectId)
    if (item.worktreeId) {
      projectStore.setActiveWorktree(item.projectId, item.worktreeId)
    }
  }

  if (item.terminalId) {
    const terminalStore = useTerminalStore.getState()
    const workspaceStore = useWorkspaceStore.getState()
    const terminalExists = terminalStore.terminals.some((t) => t.id === item.terminalId)
    if (terminalExists) {
      terminalStore.selectTerminal(item.terminalId)
      terminalStore.setTerminalNeedsAttention(item.terminalId, false)
    }

    const tabId = `term-${item.terminalId}`
    const existingPane = findPaneContainingTab(workspaceStore.root, tabId)
    if (existingPane) {
      workspaceStore.setActiveTab(existingPane.id, tabId)
      workspaceStore.setActivePane(existingPane.id)
      focusPaneSurface(existingPane.id)
    } else if (terminalExists) {
      workspaceStore.ensureTerminalTab(item.terminalId, undefined, true)
      const nextPane = findPaneContainingTab(useWorkspaceStore.getState().root, tabId)
      if (nextPane) {
        focusPaneSurface(nextPane.id)
      }
    }
  }

  // Pending approvals stay unread until explicitly answered/dismissed.
  if (item.kind !== 'approval') {
    useAttentionStore.getState().markRead(item.id)
  }

  return true
}

/**
 * Jump to the next unread, unmuted attention target (prioritizing approvals >
 * questions > errors > exited > done) and cycle on repeated invocations.
 */
export function jumpToNextAttention(): AttentionItem | null {
  const currentTerminalId = useTerminalStore.getState().activeTerminalId || null
  const target = useAttentionStore.getState().getNextAttentionTarget(currentTerminalId)
  if (!target) return null
  jumpToAttentionItem(target)
  return target
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable
}

function buildHookAttentionLabel(
  hookState: AgentHookRuntimeState,
  terminalName: string | undefined
): { title: string; detail?: string } {
  const baseTitle = terminalName ?? hookState.identity.adapter_id ?? 'Agent'
  if (hookState.state === 'needs_approval') {
    return {
      title: baseTitle,
      detail: hookState.tool_name ? `Approval needed: ${hookState.tool_name}` : 'Approval needed'
    }
  }
  if (hookState.state === 'blocked') {
    return { title: baseTitle, detail: 'Waiting for input' }
  }
  if (hookState.state === 'error') {
    return { title: baseTitle, detail: 'Agent error' }
  }
  return { title: baseTitle, detail: 'Completed' }
}

// ---------------------------------------------------------------------------
// Ref-counted module-level singleton subscription engine
// ---------------------------------------------------------------------------

let bridgeRefCount = 0
let bridgeTeardown: (() => void) | null = null

function startAttentionBridgeSingleton(): () => void {
  let prevHookStates: Record<string, AgentHookRuntimeState> = {}
  let lastBadgeCount: number | null = null
  let lastBadgeEnabled: boolean | null = null

  // 1. Bridge agent-hook runtime state transitions into attention-store
  const processHookStates = (hookStates: Record<string, AgentHookRuntimeState>): void => {
    const prev = prevHookStates
    const attention = useAttentionStore.getState()
    const terminals = useTerminalStore.getState().terminals
    const terminalsById = new Map(terminals.map((t) => [t.id, t]))
    const currentActiveTerminalId = useTerminalStore.getState().activeTerminalId
    const windowVisibleAndFocused = isWindowFocusedAndVisible()

    for (const [key, nextState] of Object.entries(hookStates)) {
      const prevState = prev[key]
      const stateChanged =
        !prevState ||
        prevState.state !== nextState.state ||
        prevState.ready !== nextState.ready ||
        prevState.tool_name !== nextState.tool_name

      if (!stateChanged) continue

      const terminal = terminalsById.get(nextState.terminal_id)
      const projectId = nextState.project_id || terminal?.projectId || ''
      const worktreeId = terminal?.worktreeId
      const worktreePath = terminal?.cwd ?? nextState.identity.cwd ?? undefined
      const { title, detail } = buildHookAttentionLabel(nextState, terminal?.name)
      const isViewingThisTerminal =
        Boolean(currentActiveTerminalId) &&
        currentActiveTerminalId === nextState.terminal_id &&
        windowVisibleAndFocused

      if (nextState.state === 'needs_approval') {
        const upserted = attention.upsertItem({
          kind: 'approval',
          projectId,
          terminalId: nextState.terminal_id,
          sessionId: nextState.agent_session_id,
          worktreeId,
          worktreePath,
          title,
          detail,
          toolName: nextState.tool_name,
          agentId: nextState.identity.adapter_id,
          pinned: true,
          read: false
        })
        if (!isAttentionItemMuted(upserted, attention.mutedScopeIds)) {
          playAttentionSound('approval', attention.soundPrefs)
          if (!isViewingThisTerminal) {
            void notifyAttentionWithFallback(upserted)
          }
        }
      } else if (nextState.state === 'blocked') {
        const upserted = attention.upsertItem({
          kind: 'question',
          projectId,
          terminalId: nextState.terminal_id,
          sessionId: nextState.agent_session_id,
          worktreeId,
          worktreePath,
          title,
          detail,
          agentId: nextState.identity.adapter_id,
          pinned: true,
          read: false
        })
        if (!isAttentionItemMuted(upserted, attention.mutedScopeIds)) {
          playAttentionSound('approval', attention.soundPrefs)
          if (!isViewingThisTerminal) {
            void notifyAttentionWithFallback(upserted)
          }
        }
      } else if (nextState.state === 'error') {
        attention.removeByTerminal(nextState.terminal_id, ['approval', 'question'])
        const upserted = attention.upsertItem({
          kind: 'error',
          projectId,
          terminalId: nextState.terminal_id,
          sessionId: nextState.agent_session_id,
          worktreeId,
          worktreePath,
          title,
          detail,
          agentId: nextState.identity.adapter_id,
          read: isViewingThisTerminal
        })
        if (!isViewingThisTerminal && !isAttentionItemMuted(upserted, attention.mutedScopeIds)) {
          playAttentionSound('done', attention.soundPrefs)
          void notifyAttentionWithFallback(upserted)
        }
      } else if (nextState.state === 'busy') {
        // Agent resumed work — clear any prior pending approvals/questions/done for this terminal.
        attention.removeByTerminal(nextState.terminal_id, ['approval', 'question', 'done'])
      } else if (nextState.state === 'idle' && nextState.ready) {
        attention.removeByTerminal(nextState.terminal_id, ['approval', 'question'])
        if (prevState?.state === 'busy' || prevState?.state === 'needs_approval') {
          const upserted = attention.upsertItem({
            kind: 'done',
            projectId,
            terminalId: nextState.terminal_id,
            sessionId: nextState.agent_session_id,
            worktreeId,
            worktreePath,
            title,
            detail,
            agentId: nextState.identity.adapter_id,
            read: isViewingThisTerminal
          })
          if (!isViewingThisTerminal && !isAttentionItemMuted(upserted, attention.mutedScopeIds)) {
            playAttentionSound('done', attention.soundPrefs)
            void notifyAttentionWithFallback(upserted)
          }
        }
      } else if (nextState.state === 'ended') {
        attention.removeByTerminal(nextState.terminal_id, ['approval', 'question'])
      }
    }

    // Clear approval/question entries for hook sessions that were tombstoned/removed
    for (const [key, prevState] of Object.entries(prev)) {
      if (!(key in hookStates)) {
        attention.removeByTerminal(prevState.terminal_id, ['approval', 'question'])
      }
    }

    prevHookStates = hookStates
  }

  // 2. Read-on-screen auto-clear when active terminal is visible & window focused
  const clearActiveIfOnScreen = (terminalId: string): void => {
    if (!terminalId) return
    if (!isWindowFocusedAndVisible()) return
    useAttentionStore.getState().markTerminalRead(terminalId)
    const terminal = useTerminalStore.getState().terminals.find((t) => t.id === terminalId)
    if (terminal?.needsAttention) {
      useTerminalStore.getState().setTerminalNeedsAttention(terminalId, false)
    }
  }

  const handleVisibilityOrFocus = (): void => {
    clearActiveIfOnScreen(useTerminalStore.getState().activeTerminalId)
  }

  // 3. Sync macOS Dock badge count with unread unmuted attention items
  const syncDockBadgeFromStore = (): void => {
    const { items, mutedScopeIds, soundPrefs } = useAttentionStore.getState()
    const unreadCount = selectUnreadAttentionCount(items, mutedScopeIds)
    const enabled = soundPrefs.dockBadgeEnabled
    if (unreadCount === lastBadgeCount && enabled === lastBadgeEnabled) {
      return
    }
    lastBadgeCount = unreadCount
    lastBadgeEnabled = enabled
    void syncDockBadge(unreadCount, enabled)
  }

  // 4. Listen for Mod+Shift+U (`jumpToNextAttention`) shortcut & custom event
  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented) return
    const shortcutStore = useKeyboardShortcutsStore.getState()
    const shortcut = shortcutStore.shortcuts.jumpToNextAttention
    const activeKey = shortcut?.customKey ?? shortcut?.defaultKey
    if (!activeKey || !matchesShortcut(event, activeKey)) return

    const inTextField = isEditableEventTarget(event.target)
    if (!canShortcutRunInContext(shortcut, { inTextField })) return
    if (
      !shouldAppHandleTerminalShortcut('jumpToNextAttention', shortcutStore.terminalShortcutPolicy)
    ) {
      return
    }

    const target = jumpToNextAttention()
    if (target) {
      event.preventDefault()
    }
  }

  const handleCustomJump = (): void => {
    jumpToNextAttention()
  }

  // Initial sync on first mount
  processHookStates(useAgentHookStateStore.getState().states)
  clearActiveIfOnScreen(useTerminalStore.getState().activeTerminalId)
  syncDockBadgeFromStore()

  // Store subscriptions (imperative — zero React re-renders in callers!)
  const unsubHookStates = useAgentHookStateStore.subscribe((state, prev) => {
    if (state.states !== prev.states) {
      processHookStates(state.states)
    }
  })

  const unsubTerminal = useTerminalStore.subscribe((state, prev) => {
    if (state.activeTerminalId !== prev.activeTerminalId) {
      clearActiveIfOnScreen(state.activeTerminalId)
    }
  })

  const unsubAttention = useAttentionStore.subscribe((state, prev) => {
    if (
      state.items !== prev.items ||
      state.mutedScopeIds !== prev.mutedScopeIds ||
      state.soundPrefs.dockBadgeEnabled !== prev.soundPrefs.dockBadgeEnabled
    ) {
      syncDockBadgeFromStore()
    }
  })

  window.addEventListener('focus', handleVisibilityOrFocus)
  document.addEventListener('visibilitychange', handleVisibilityOrFocus)
  window.addEventListener('keydown', handleKeyDown)
  window.addEventListener(JUMP_TO_NEXT_ATTENTION_EVENT, handleCustomJump)

  return () => {
    unsubHookStates()
    unsubTerminal()
    unsubAttention()
    window.removeEventListener('focus', handleVisibilityOrFocus)
    document.removeEventListener('visibilitychange', handleVisibilityOrFocus)
    window.removeEventListener('keydown', handleKeyDown)
    window.removeEventListener(JUMP_TO_NEXT_ATTENTION_EVENT, handleCustomJump)
  }
}

function acquireAttentionBridge(): () => void {
  bridgeRefCount += 1
  if (bridgeRefCount === 1) {
    bridgeTeardown = startAttentionBridgeSingleton()
  }

  let released = false
  return () => {
    if (released) return
    released = true
    bridgeRefCount = Math.max(0, bridgeRefCount - 1)
    if (bridgeRefCount === 0 && bridgeTeardown) {
      const teardown = bridgeTeardown
      bridgeTeardown = null
      teardown()
    }
  }
}

const STABLE_ATTENTION_BRIDGE_HANDLE = {
  jumpToNextAttention
} as const

/**
 * Central Attention Bridge hook (P0-5):
 * 1. Mirrors `useAgentHookStateStore` state transitions into `useAttentionStore`
 * 2. Auto-clears read-on-screen items when the target terminal is active & window focused
 * 3. Plays subtle synthesized WebAudio tones for approval / done events
 * 4. Syncs macOS Dock badge via Tauri window API
 * 5. Listens for `jumpToNextAttention` shortcut (`Mod+Shift+U`) & custom event
 *
 * Powered by a ref-counted module-level singleton using imperative Zustand
 * subscriptions so mounting this hook NEVER causes React re-renders in the
 * host layout and duplicate mounts never duplicate side effects.
 */
export function useAttentionBridge(): {
  jumpToNextAttention: () => AttentionItem | null
} {
  useEffect(() => acquireAttentionBridge(), [])
  return STABLE_ATTENTION_BRIDGE_HANDLE
}

/**
 * Compute whether a given attention item requires urgent user action.
 */
export function isUrgentAttentionItem(item: AttentionItem): boolean {
  return item.pinned || isUrgentAttentionKind(item.kind)
}
