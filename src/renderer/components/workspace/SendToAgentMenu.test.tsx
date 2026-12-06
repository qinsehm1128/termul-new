import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockSendPrompt,
  mockTerminalWrite,
  mockPersistRead,
  mockPersistWrite,
  mockToastSuccess,
  mockToastError,
  acpState,
  terminalState,
  hookState,
  projectState
} = vi.hoisted(() => {
  const mockSendPrompt = vi.fn()
  const mockTerminalWrite = vi.fn()
  const mockPersistRead = vi.fn()
  const mockPersistWrite = vi.fn()
  const mockToastSuccess = vi.fn()
  const mockToastError = vi.fn()
  return {
    mockSendPrompt,
    mockTerminalWrite,
    mockPersistRead,
    mockPersistWrite,
    mockToastSuccess,
    mockToastError,
    acpState: {
      sessions: {} as Record<string, Record<string, unknown>>,
      pendingPermissions: {} as Record<string, Record<string, unknown>>,
      pendingQuestions: {} as Record<string, Record<string, unknown>>,
      sendPrompt: mockSendPrompt
    },
    terminalState: {
      terminals: [] as Record<string, unknown>[]
    },
    hookState: {
      states: {} as Record<string, Record<string, unknown>>
    },
    projectState: {
      projects: [{ id: 'proj-1', name: 'Termul', color: 'purple', path: '/repo' }],
      activeProjectId: 'proj-1'
    }
  }
})

// Stub Radix DropdownMenu so menu items render inline and fire onSelect synchronously in jsdom.
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => (
    <div role="menu">{children}</div>
  ),
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled
  }: {
    children: React.ReactNode
    onSelect?: () => void
    disabled?: boolean
  }) => (
    <button type="button" role="menuitem" disabled={disabled} onClick={() => onSelect?.()}>
      {children}
    </button>
  )
}))

vi.mock('sonner', () => ({
  toast: { success: mockToastSuccess, error: mockToastError }
}))

vi.mock('@/features/agent-session/stores/acp-store', () => ({
  useAcpStore: Object.assign(
    (selector: (state: typeof acpState) => unknown) => selector(acpState),
    { getState: () => acpState }
  ),
  useAcpMessages: () => [],
  useSessionAgentIdentity: () => ({ name: 'Claude', templateId: 'claude-code' }),
  useSessionUsage: () => null
}))

vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: Object.assign(
    (selector: (state: typeof terminalState) => unknown) => selector(terminalState),
    { getState: () => terminalState }
  ),
  useConversationTerminals: () => []
}))

vi.mock('@/stores/agent-hook-state-store', () => ({
  useAgentHookStateStore: Object.assign(
    (selector: (state: typeof hookState) => unknown) => selector(hookState),
    { getState: () => hookState }
  )
}))

vi.mock('@/stores/project-store', () => ({
  useProjectStore: Object.assign(
    (selector: (state: typeof projectState) => unknown) => selector(projectState),
    { getState: () => projectState }
  )
}))

vi.mock('@/lib/terminal-api', () => ({
  terminalApi: { write: mockTerminalWrite }
}))

vi.mock('@/lib/persistence-api', () => ({
  persistenceApi: {
    read: mockPersistRead,
    write: mockPersistWrite,
    writeDebounced: mockPersistWrite,
    delete: vi.fn().mockResolvedValue({ success: true })
  }
}))

vi.mock('@/lib/api', () => ({
  persistenceApi: {
    read: mockPersistRead,
    write: mockPersistWrite,
    writeDebounced: mockPersistWrite,
    delete: vi.fn().mockResolvedValue({ success: true })
  }
}))

import { TooltipProvider } from '@/components/ui/tooltip'
import { ChatInputBar } from '@/features/agent-session/chat/ChatInputBar'
import {
  getComposerValue,
  setComposerValue
} from '@/features/agent-session/chat/composer/chat-composer-test-helpers'

import {
  AGENT_DRAFT_APPEND_EVENT,
  AGENT_STATUS_DOT_CLASS,
  collectAgentTargets,
  SendToAgentMenu
} from './SendToAgentMenu'

describe('SendToAgentMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    acpState.sessions = {
      'sess-working': {
        id: 'sess-working',
        agentId: 'agent-1',
        cwd: '/repo',
        projectId: 'proj-1',
        status: 'active',
        title: 'Claude Refactor',
        activeTurn: true,
        openTurnId: 't1',
        modes: null,
        configOptions: [],
        lastError: null,
        createdAt: 1
      },
      'sess-waiting': {
        id: 'sess-waiting',
        agentId: 'agent-2',
        cwd: '/repo',
        projectId: 'proj-1',
        status: 'active',
        title: 'Codex Review',
        activeTurn: false,
        openTurnId: null,
        modes: null,
        configOptions: [],
        lastError: null,
        createdAt: 2
      },
      'sess-other-project': {
        id: 'sess-other-project',
        agentId: 'agent-3',
        cwd: '/other',
        projectId: 'proj-2',
        status: 'active',
        title: 'Other Repo Chat',
        activeTurn: false,
        openTurnId: null,
        modes: null,
        configOptions: [],
        lastError: null,
        createdAt: 3
      },
      'sess-closed': {
        id: 'sess-closed',
        agentId: 'agent-4',
        cwd: '/repo',
        projectId: 'proj-1',
        status: 'closed',
        title: 'Closed Chat',
        activeTurn: false,
        openTurnId: null,
        modes: null,
        configOptions: [],
        lastError: null,
        createdAt: 4
      }
    }
    acpState.pendingPermissions = {
      'perm-1': { requestId: 'perm-1', agentId: 'agent-2', sessionId: 'sess-waiting', options: [] }
    }
    acpState.pendingQuestions = {}

    terminalState.terminals = [
      {
        id: 'term-plain',
        ptyId: 'pty-plain',
        name: 'zsh',
        projectId: 'proj-1',
        shell: 'zsh',
        cwd: '/repo',
        healthStatus: 'running'
      },
      {
        id: 'term-hook',
        ptyId: 'pty-hook',
        name: 'claude-cli',
        projectId: 'proj-1',
        shell: 'zsh',
        cwd: '/repo',
        healthStatus: 'running'
      },
      {
        id: 'term-exited',
        ptyId: 'pty-exited',
        name: 'dead-shell',
        projectId: 'proj-1',
        shell: 'zsh',
        cwd: '/repo',
        healthStatus: 'exited'
      }
    ]
    hookState.states = {
      'inst\0term-hook': {
        instance_id: 'inst',
        terminal_id: 'term-hook',
        project_id: 'proj-1',
        state: 'error',
        ready: true,
        restore_state: 'confirmed',
        revision: 1,
        identity: { adapter_id: 'claude-code', agent_session_id: 'abc' }
      }
    }

    mockSendPrompt.mockResolvedValue(undefined)
    mockTerminalWrite.mockResolvedValue({ success: true, data: undefined })
    mockPersistRead.mockResolvedValue({ success: true, data: '' })
    mockPersistWrite.mockResolvedValue({ success: true, data: undefined })
  })

  it('scopes targets to the active project/worktree and prioritizes hook-tracked terminals', () => {
    const result = collectAgentTargets({
      sessions: acpState.sessions as never,
      pendingPermissions: acpState.pendingPermissions as never,
      pendingQuestions: acpState.pendingQuestions as never,
      terminals: terminalState.terminals as never,
      hookStates: hookState.states as never,
      projectId: 'proj-1',
      cwd: '/repo'
    })

    expect(result.chats.map((c) => c.label)).toEqual(['Claude Refactor', 'Codex Review'])
    expect(result.chats.find((c) => c.sessionId === 'sess-working')?.status).toBe('working')
    expect(result.chats.find((c) => c.sessionId === 'sess-waiting')?.status).toBe('waiting')

    expect(result.terminals.map((t) => t.label)).toEqual(['claude-cli', 'zsh'])
    expect(result.terminals[0].hookTracked).toBe(true)
    expect(result.terminals[0].status).toBe('error')
    expect(result.terminals[1].status).toBe('idle')
  })

  it('uses semantic design token classes without animate-pulse for all 4 live status dot states', () => {
    expect(AGENT_STATUS_DOT_CLASS.working).toContain('bg-primary')
    expect(AGENT_STATUS_DOT_CLASS.working).not.toContain('animate-pulse')
    expect(AGENT_STATUS_DOT_CLASS.waiting).toContain('bg-warning')
    expect(AGENT_STATUS_DOT_CLASS.idle).toContain('bg-success')
    expect(AGENT_STATUS_DOT_CLASS.error).toContain('bg-destructive')
  })

  it('sends immediately to an Agent Chat and clears delivered notes once resolved', async () => {
    const onDelivered = vi.fn()
    render(
      <SendToAgentMenu itemCount={2} payload="Review notes payload" onDelivered={onDelivered} />
    )

    expect(screen.getByRole('button', { name: 'Send 2 notes' })).toBeEnabled()
    fireEvent.click(screen.getByRole('menuitem', { name: /Claude Refactor/i }))

    await waitFor(() => {
      expect(mockSendPrompt).toHaveBeenCalledWith('sess-working', 'Review notes payload')
    })
    expect(onDelivered).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'send',
        payload: 'Review notes payload',
        target: expect.objectContaining({ sessionId: 'sess-working' })
      })
    )
  })

  it('supports Add to draft mode for both Agent Chats and Terminals', async () => {
    mockPersistRead.mockResolvedValue({ success: true, data: 'Existing draft' })
    const draftEvents: CustomEvent[] = []
    const listener = (e: Event) => draftEvents.push(e as CustomEvent)
    window.addEventListener(AGENT_DRAFT_APPEND_EVENT, listener)

    try {
      const onDelivered = vi.fn()
      render(<SendToAgentMenu itemCount={1} payload="Attached context" onDelivered={onDelivered} />)

      fireEvent.click(screen.getByRole('button', { name: 'Add to draft' }))
      fireEvent.click(screen.getByRole('menuitem', { name: /Codex Review/i }))

      await waitFor(() => {
        expect(mockPersistWrite).toHaveBeenCalledWith(
          'chat-draft/proj-1/sess-waiting',
          'Existing draft\n\nAttached context'
        )
      })
      expect(mockSendPrompt).not.toHaveBeenCalled()
      expect(draftEvents).toHaveLength(1)
      expect(onDelivered).toHaveBeenCalledTimes(1)

      // Terminal in draft mode writes without carriage return
      fireEvent.click(screen.getByRole('menuitem', { name: /zsh/i }))
      await waitFor(() => {
        expect(mockTerminalWrite).toHaveBeenCalledWith('pty-plain', 'Attached context')
      })
    } finally {
      window.removeEventListener(AGENT_DRAFT_APPEND_EVENT, listener)
    }
  })

  it('writes with trailing CR when sending now to a terminal', async () => {
    render(<SendToAgentMenu itemCount={1} payload="@src/app.ts" />)

    fireEvent.click(screen.getByRole('menuitem', { name: /claude-cli/i }))
    await waitFor(() => {
      expect(mockTerminalWrite).toHaveBeenCalledWith('pty-hook', '@src/app.ts\r')
    })
  })

  it('holds items in-flight to prevent duplicate sends and does not clear on failure', async () => {
    let rejectPrompt!: (err: Error) => void
    mockSendPrompt.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectPrompt = reject
        })
    )
    const onDelivered = vi.fn()
    render(<SendToAgentMenu itemCount={2} payload="Notes" onDelivered={onDelivered} />)

    const chatItem = screen.getByRole('menuitem', { name: /Claude Refactor/i })
    fireEvent.click(chatItem)
    // Second click while in-flight must be ignored
    fireEvent.click(chatItem)

    expect(mockSendPrompt).toHaveBeenCalledTimes(1)
    expect(onDelivered).not.toHaveBeenCalled()

    await act(async () => {
      rejectPrompt(new Error('network error'))
    })

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('network error')
    })
    expect(onDelivered).not.toHaveBeenCalled()
  })

  it('renders optional scope switch and forwards scope changes', () => {
    const onScopeChange = vi.fn()
    render(
      <SendToAgentMenu
        itemCount={3}
        payload="notes"
        scopes={[
          { id: 'file', label: 'This file', count: 1 },
          { id: 'all', label: 'All unsent notes', count: 3 }
        ]}
        activeScope="file"
        onScopeChange={onScopeChange}
      />
    )

    const allScopeBtn = screen.getByRole('button', { name: 'All unsent notes (3)' })
    fireEvent.click(allScopeBtn)
    expect(onScopeChange).toHaveBeenCalledWith('all')
  })

  it('appends review notes into an already-mounted ChatInputBar without losing live unsent text', async () => {
    mockPersistRead.mockResolvedValue({ success: true, data: '' })
    const session = {
      id: 'sess-waiting',
      agentId: 'agent-2',
      conversationId: 'conv-1',
      cwd: '/repo',
      projectId: 'proj-1',
      status: 'active' as const,
      title: 'Codex Review',
      activeTurn: false,
      openTurnId: null,
      modes: null,
      configOptions: [],
      lastError: null,
      createdAt: 2
    }

    render(
      <TooltipProvider>
        <ChatInputBar
          session={session}
          busy={false}
          disabled={false}
          onSend={vi.fn()}
          onSendBlocks={vi.fn()}
          onCancel={vi.fn()}
          commands={[]}
          configOptions={[]}
          modes={null}
          onSetConfig={vi.fn()}
          onSetMode={vi.fn()}
          onSetModel={vi.fn()}
        />
        <SendToAgentMenu itemCount={1} payload="Review note: fix null check" />
      </TooltipProvider>
    )

    // Wait for initial draft hydration, then type live unsent text into the mounted composer.
    await waitFor(() => {
      expect(mockPersistRead).toHaveBeenCalledWith('chat-draft/proj-1/sess-waiting')
    })
    act(() => {
      setComposerValue('Live unsent context')
    })
    expect(getComposerValue()).toBe('Live unsent context')

    // Click "Add to draft" -> target the mounted session.
    fireEvent.click(screen.getByRole('button', { name: 'Add to draft' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Codex Review/i }))

    await waitFor(() => {
      expect(getComposerValue()).toBe('Live unsent context\n\nReview note: fix null check')
    })
    expect(mockPersistWrite).toHaveBeenCalledWith(
      'chat-draft/proj-1/sess-waiting',
      'Live unsent context\n\nReview note: fix null check'
    )
  })
})
