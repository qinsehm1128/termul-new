import type { HookStateDto } from '@shared/types/agent-hooks.types'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockSendDesktopNotification, mockToast, mockIsTauriContext, mockSetBadgeCount } =
  vi.hoisted(() => ({
    mockSendDesktopNotification: vi.fn().mockResolvedValue(undefined),
    mockToast: vi.fn(),
    mockIsTauriContext: vi.fn(() => false),
    mockSetBadgeCount: vi.fn().mockResolvedValue(undefined)
  }))

vi.mock('@/lib/tauri-notification-api', () => ({
  sendDesktopNotification: mockSendDesktopNotification
}))

vi.mock('@/hooks/use-toast', () => ({
  toast: mockToast
}))

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: mockIsTauriContext
}))

vi.mock('@/lib/tauri-window', () => ({
  getCurrentWindow: () => ({
    setBadgeCount: mockSetBadgeCount
  })
}))

import { useAgentHookStateStore } from '@/stores/agent-hook-state-store'
import { DEFAULT_ATTENTION_SOUND_PREFS, useAttentionStore } from '@/stores/attention-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import {
  _resetAttentionAudioContextForTesting,
  jumpToNextAttention,
  notifyAttentionWithFallback,
  playAttentionSound,
  syncDockBadge,
  useAttentionBridge
} from './use-attention-bridge'

function makeHookState(
  overrides: Partial<HookStateDto> & { state: HookStateDto['state'] }
): HookStateDto {
  return {
    instance_id: 'inst-1',
    terminal_id: 'term-1',
    generation: 1,
    adapter_install_id: 'claude-code',
    agent_session_id: 'sess-1',
    project_id: 'proj-1',
    restore_state: 'confirmed',
    revision: 1,
    identity: {
      adapter_id: 'claude-code',
      agent_session_id: 'sess-1',
      transcript_path: null,
      cwd: '/repo',
      source: 'hook',
      descriptor_id: null,
      resume_argv: null
    },
    ...overrides
  }
}

describe('useAttentionBridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetAttentionAudioContextForTesting()
    mockIsTauriContext.mockReturnValue(false)
    useAttentionStore.getState().reset()
    useAgentHookStateStore.getState().reset()
    useProjectStore.setState({
      projects: [
        { id: 'proj-1', name: 'Repo One', color: 'blue', path: '/repo' },
        { id: 'proj-2', name: 'Repo Two', color: 'green', path: '/repo2' }
      ],
      activeProjectId: 'proj-1'
    })
    useTerminalStore.setState({
      terminals: [
        { id: 'term-1', name: 'Claude 1', projectId: 'proj-1', shell: 'zsh' },
        { id: 'term-2', name: 'Claude 2', projectId: 'proj-2', shell: 'zsh' }
      ],
      activeTerminalId: 'term-1'
    })
    useWorkspaceStore.getState().resetLayout()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    _resetAttentionAudioContextForTesting()
    useAttentionStore.getState().reset()
    useAgentHookStateStore.getState().reset()
  })

  it('bridges needs_approval and busy->idle(ready) hook transitions into attention-store', () => {
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    renderHook(() => useAttentionBridge())

    // Transition to needs_approval
    act(() => {
      useAgentHookStateStore.getState().applySync({
        kind: 'snapshot',
        instance_id: 'inst-1',
        current_revision: 1,
        states: [
          makeHookState({
            terminal_id: 'term-2',
            project_id: 'proj-2',
            state: 'needs_approval',
            revision: 1
          })
        ],
        tombstones: []
      })
    })

    const approvalItem = useAttentionStore.getState().items['approval:term-2']
    expect(approvalItem).toBeDefined()
    expect(approvalItem.pinned).toBe(true)
    expect(approvalItem.read).toBe(false)

    // Transition to busy clears pending approval
    act(() => {
      useAgentHookStateStore.getState().applySync({
        kind: 'delta',
        instance_id: 'inst-1',
        current_revision: 2,
        states: [
          makeHookState({ terminal_id: 'term-2', project_id: 'proj-2', state: 'busy', revision: 2 })
        ],
        tombstones: []
      })
    })
    expect(useAttentionStore.getState().items['approval:term-2']).toBeUndefined()

    // Transition busy -> idle(ready=true) inserts done item
    act(() => {
      useAgentHookStateStore.getState().applySync({
        kind: 'delta',
        instance_id: 'inst-1',
        current_revision: 3,
        states: [
          makeHookState({
            terminal_id: 'term-2',
            project_id: 'proj-2',
            state: 'idle',
            ready: true,
            revision: 3
          })
        ],
        tombstones: []
      })
    })
    expect(useAttentionStore.getState().items['done:term-2']).toBeDefined()
    expect(useAttentionStore.getState().items['done:term-2'].read).toBe(false)
    hasFocusSpy.mockRestore()
  })

  it('auto-clears read-on-screen items only when document is visible and focused', () => {
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    useAttentionStore.getState().upsertItem({
      id: 'done:term-1',
      kind: 'done',
      projectId: 'proj-1',
      terminalId: 'term-1',
      title: 'Claude 1'
    })

    renderHook(() => useAttentionBridge())
    // Window unfocused: must NOT clear yet
    expect(useAttentionStore.getState().items['done:term-1'].read).toBe(false)

    // Window regains focus: auto-clears active terminal's non-approval item
    hasFocusSpy.mockReturnValue(true)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(useAttentionStore.getState().items['done:term-1'].read).toBe(true)
    hasFocusSpy.mockRestore()
  })

  it('plays synthesized WebAudio tone when sound is enabled and respects mute/volume', () => {
    const startMock = vi.fn()
    const stopMock = vi.fn()
    const setValueAtTime = vi.fn()
    const exponentialRampToValueAtTime = vi.fn()

    class FakeAudioContext {
      currentTime = 0
      state = 'running'
      destination = {}
      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime },
          connect: vi.fn(),
          start: startMock,
          stop: stopMock
        }
      }
      createGain() {
        return {
          gain: { setValueAtTime, exponentialRampToValueAtTime },
          connect: vi.fn()
        }
      }
    }

    vi.stubGlobal('AudioContext', FakeAudioContext)

    expect(playAttentionSound('approval', DEFAULT_ATTENTION_SOUND_PREFS)).toBe(true)
    expect(startMock).toHaveBeenCalledTimes(2)

    expect(playAttentionSound('done', { ...DEFAULT_ATTENTION_SOUND_PREFS, enabled: false })).toBe(
      false
    )

    vi.unstubAllGlobals()
  })

  it('syncs macOS Dock badge via Tauri window API when in Tauri context', async () => {
    mockIsTauriContext.mockReturnValue(true)

    await syncDockBadge(3, true)
    expect(mockSetBadgeCount).toHaveBeenCalledWith(3)

    await syncDockBadge(0, true)
    expect(mockSetBadgeCount).toHaveBeenLastCalledWith(undefined)

    await syncDockBadge(5, false)
    expect(mockSetBadgeCount).toHaveBeenLastCalledWith(undefined)
  })

  it('falls back to an in-app toast when OS notifications are blocked', async () => {
    const item = useAttentionStore.getState().upsertItem({
      id: 'approval:term-2',
      kind: 'approval',
      projectId: 'proj-2',
      terminalId: 'term-2',
      title: 'Claude 2',
      detail: 'Approval needed: Bash'
    })

    await notifyAttentionWithFallback(item, { osBlocked: true })
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Repo Two',
        description: 'Claude 2 — Approval needed: Bash'
      })
    )
    expect(mockSendDesktopNotification).not.toHaveBeenCalled()
  })

  it('jumps to the highest-priority unread attention item via jumpToNextAttention()', () => {
    useAttentionStore.getState().upsertItem({
      id: 'done:term-1',
      kind: 'done',
      projectId: 'proj-1',
      terminalId: 'term-1',
      title: 'Claude 1',
      createdAt: 10
    })
    useAttentionStore.getState().upsertItem({
      id: 'approval:term-2',
      kind: 'approval',
      projectId: 'proj-2',
      terminalId: 'term-2',
      title: 'Claude 2',
      createdAt: 20
    })

    const target = jumpToNextAttention()
    expect(target?.id).toBe('approval:term-2')
    expect(useProjectStore.getState().activeProjectId).toBe('proj-2')
    expect(useTerminalStore.getState().activeTerminalId).toBe('term-2')
  })
})
