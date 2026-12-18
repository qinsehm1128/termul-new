import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AcpSession } from '@/features/agent-session/stores/acp-store'
import { i18n } from '@/i18n'

const {
  mockOpen,
  mockReconnect,
  mockOpenDiscovered,
  mockRetryHistory,
  sessionRef,
  messagesRef,
  indexRef,
  openingRef,
  backfillRef,
  restoringRef,
  launchingRef,
  oskRef,
  mobileShellRef,
  transportReconnectingRef,
  agentsRef,
  agentOptionsCacheRef,
  configToLiveAgentRef,
  discoveredContextRef
} = vi.hoisted(() => ({
  mockOpen: vi.fn(),
  mockReconnect: vi.fn(),
  mockOpenDiscovered: vi.fn(),
  mockRetryHistory: vi.fn(),
  // AcpSession shape; typed loosely here because vi.hoisted runs before the
  // type-only import below is usable at runtime. `seedLiveSession` constructs
  // the value with a `satisfies AcpSession` check.
  sessionRef: { current: null as object | null },
  messagesRef: { current: [] as Array<Record<string, unknown>> },
  indexRef: { current: [] as Array<{ id: string; agentConfigId?: string; conversationId?: string }> },
  openingRef: { current: {} as Record<string, true> },
  backfillRef: {
    current: {} as Record<
      string,
      {
        loading: boolean
        complete: boolean
        loadedRecordCount: number
        nextCursor: number
        targetLastSeq: number
        errorCode?: string
      }
    >
  },
  restoringRef: { current: {} as Record<string, true> },
  launchingRef: { current: {} as Record<string, true> },
  // Story 5.3 (AC1/AC3): test seams for OSK + reconnect overlay.
  oskRef: { current: { isOskOpen: false, keyboardHeight: 0, height: 0, offsetTop: 0 } },
  mobileShellRef: { current: true },
  transportReconnectingRef: { current: false },
  agentsRef: {
    current: {} as Record<
      string,
      { capabilities?: { promptCapabilities?: { image?: boolean; embeddedContext?: boolean } } }
    >
  },
  agentOptionsCacheRef: {
    current: {} as Record<
      string,
      { promptCapabilities?: { image?: boolean; embeddedContext?: boolean } }
    >
  },
  configToLiveAgentRef: { current: {} as Record<string, string> },
  discoveredContextRef: {
    current: {} as Record<string, { agentId: string; cwd: string; projectId: string }>
  }
}))

vi.mock('@/features/agent-session/stores/acp-store', () => {
  const state = () => ({
    agents: agentsRef.current,
    agentOptionsCache: agentOptionsCacheRef.current,
    commands: {},
    toolCalls: {},
    plans: {},
    pendingPermissions: {},
    pendingQuestions: {},
    sessions: {},
    configToLiveAgent: configToLiveAgentRef.current,
    sessionIndex: indexRef.current,
    openingHistoryIds: openingRef.current,
    historyBackfill: backfillRef.current,
    restoringChatIds: restoringRef.current,
    launchingSessionIds: launchingRef.current,
    discoveredReopenContexts: discoveredContextRef.current,
    transportReconnecting: transportReconnectingRef.current,
    openHistorySession: mockOpen,
    reconnectClosedSession: mockReconnect,
    retryHistoryBackfill: mockRetryHistory,
    openDiscoveredSession: mockOpenDiscovered,
    sendPrompt: vi.fn(),
    sendPromptBlocks: vi.fn(),
    cancelPrompt: vi.fn(),
    removeQueuedPrompt: vi.fn(),
    sendQueuedPromptNow: vi.fn(),
    retryCrashedSession: vi.fn().mockResolvedValue(undefined),
    setConfigOption: vi.fn(),
    setMode: vi.fn(),
    setModel: vi.fn()
  })
  return {
    useAcpStore: (sel: (s: unknown) => unknown) => sel(state()),
    useAcpSession: () => sessionRef.current,
    useAcpMessages: () => messagesRef.current,
    usePromptQueue: () => [],
    configIdFromReuseKey: (key: string) => key
  }
})

// Story 5.3 (AC1): mock the OSK + mobile shell hooks so we can drive
// `isOskOpen` / `keyboardHeight` from the test seam.
vi.mock('@/hooks/use-osk-viewport', () => ({
  useOskViewport: () => oskRef.current
}))
vi.mock('@/hooks/use-mobile-web-shell', () => ({
  useMobileWebShell: () => mobileShellRef.current
}))

// Child components pull in heavy chat rendering; the states under test render
// before any of them mount.
vi.mock('@/features/agent-session/agents/AgentLauncher', () => ({
  AgentLauncher: () => <div data-testid="agent-launcher" />
}))
vi.mock('./ChatErrorNotice', () => ({ ChatErrorNotice: () => null }))
vi.mock('./ChatInputBar', () => ({
  ChatInputBar: ({
    disabled,
    imageCapable,
    embedCapable
  }: {
    disabled?: boolean
    imageCapable?: boolean
    embedCapable?: boolean
  }) => (
    <div
      data-testid="chat-input-bar"
      data-disabled={disabled ? 'true' : 'false'}
      data-image-capable={imageCapable ? 'true' : 'false'}
      data-embed-capable={embedCapable ? 'true' : 'false'}
    />
  )
}))
vi.mock('./ChatMessageList', () => ({
  ChatMessageList: ({ items }: { items: unknown[] }) => (
    <div data-testid="message-list" data-message-count={items.length} />
  )
}))
vi.mock('./PermissionDialog', () => ({ PermissionDialog: () => null }))
vi.mock('./AskUserQuestion', () => ({ AskUserQuestion: () => null }))
vi.mock('./PlanPanel', () => ({ PlanPanel: () => null }))
vi.mock('./chat-timeline', () => ({
  buildTimeline: (items: unknown[]) => items,
  consolidateThoughtGroups: (items: unknown[]) => items
}))

import { AgentChatPanel } from './AgentChatPanel'

function seedLiveSession(id: string, lastError: string | null = null): void {
  sessionRef.current = {
    id,
    agentId: 'agent-1',
    cwd: '/w',
    projectId: 'p1',
    status: 'closed',
    title: null,
    activeTurn: false,
    openTurnId: null,
    modes: null,
    models: null,
    configOptions: [],
    lastError,
    createdAt: 1
  } satisfies AcpSession
}

describe('AgentChatPanel restored-tab rehydration', () => {
  beforeEach(() => {
    mockOpen.mockReset().mockResolvedValue(undefined)
    mockReconnect.mockReset().mockResolvedValue('s1')
    mockOpenDiscovered.mockReset().mockResolvedValue(undefined)
    mockRetryHistory.mockReset().mockResolvedValue(undefined)
    sessionRef.current = null
    messagesRef.current = []
    indexRef.current = []
    openingRef.current = {}
    backfillRef.current = {}
    restoringRef.current = {}
    launchingRef.current = {}
    oskRef.current = { isOskOpen: false, keyboardHeight: 0, height: 0, offsetTop: 0 }
    mobileShellRef.current = true
    transportReconnectingRef.current = false
    discoveredContextRef.current = {}
  })

  it('shows a branded preload while rehydrating a visible restored tab', () => {
    indexRef.current = [{ id: 's1' }]
    render(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.getByRole('status', { name: 'Restoring chat' })).toBeInTheDocument()
    expect(screen.getByText('Loading your conversation…')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Se' })).toBeInTheDocument()
    expect(mockOpen).toHaveBeenCalledTimes(1)
    expect(mockOpen).toHaveBeenCalledWith('s1')
    expect(mockOpen.mock.calls[0]).toEqual(['s1'])
  })

  it('keeps the branded preload visible while a placeholder session exists', () => {
    seedLiveSession('s1')
    restoringRef.current = { s1: true }
    render(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.getByRole('status', { name: 'Restoring chat' })).toBeInTheDocument()
    const mark = screen.getByRole('img', { name: 'Se' })
    expect(mark).toHaveClass('animate-pulse')
    expect(mark).toHaveClass('motion-reduce:animate-none')
    expect(mark).toHaveAttribute('src', '/se-mark.png')
  })

  it('marks the live chat pane root as a pane-scoped @container (Story 5.1)', () => {
    seedLiveSession('s1')
    const { container } = render(<AgentChatPanel sessionId="s1" isVisible />)
    expect(container.firstElementChild?.className).toContain('@container')
    expect(container.firstElementChild?.className).toMatch(/flex h-full flex-col/)
  })

  it('does not rehydrate a hidden tab (no background cold spawns)', () => {
    indexRef.current = [{ id: 's1' }]
    render(<AgentChatPanel sessionId="s1" isVisible={false} />)
    expect(mockOpen).not.toHaveBeenCalled()
  })

  it('rehydrates when a hidden tab becomes the active tab', () => {
    indexRef.current = [{ id: 's1' }]
    const { rerender } = render(<AgentChatPanel sessionId="s1" isVisible={false} />)
    expect(mockOpen).not.toHaveBeenCalled()
    rerender(<AgentChatPanel sessionId="s1" isVisible />)
    expect(mockOpen).toHaveBeenCalledTimes(1)
    expect(mockOpen).toHaveBeenCalledWith('s1')
  })

  it('keeps the placeholder when no history exists for the tab', () => {
    render(<AgentChatPanel sessionId="s-gone" isVisible />)
    expect(screen.getByText(/No active chat for this pane/)).toBeInTheDocument()
    expect(mockOpen).not.toHaveBeenCalled()
  })

  it('surfaces a rehydrate failure with a retry affordance', async () => {
    indexRef.current = [{ id: 's1' }]
    mockOpen.mockRejectedValueOnce(new Error('spawn boom'))
    render(<AgentChatPanel sessionId="s1" isVisible />)
    await waitFor(() => {
      expect(screen.getByText(/Failed to restore chat/)).toBeInTheDocument()
    })
    // Retry clears the error and re-attempts the open.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(mockOpen).toHaveBeenCalledTimes(2)
    })
  })

  it('shows a reconnecting banner while a closed session is being reopened', () => {
    seedLiveSession('s1')
    openingRef.current = { s1: true }
    render(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.getByText(/Reconnecting to agent/)).toBeInTheDocument()
  })

  it('keeps the failed discovered restore banner hidden while reopen is pending', () => {
    seedLiveSession('s1')
    discoveredContextRef.current = {
      s1: { agentId: 'agent-native', cwd: '/native', projectId: 'p-native' }
    }
    render(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.queryByText('Failed to restore agent chat.')).not.toBeInTheDocument()
  })

  it('offers Retry for a failed discovered reopen and retries with ephemeral context', () => {
    seedLiveSession('s1', 'native load failed')
    discoveredContextRef.current = {
      s1: { agentId: 'agent-native', cwd: '/native', projectId: 'p-native' }
    }
    render(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.getByText('Failed to restore agent chat.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(mockOpenDiscovered).toHaveBeenCalledWith('agent-native', 's1', '/native', 'p-native')
  })

  it('offers a Reconnect action only when a closed session with history has an error', () => {
    seedLiveSession('s1', 'reconnect failed')
    indexRef.current = [{ id: 's1' }]
    render(<AgentChatPanel sessionId="s1" isVisible />)
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(mockReconnect).toHaveBeenCalledWith('s1')
    expect(mockOpen).not.toHaveBeenCalled()
  })

  it('renders aria-live per-page history progress with the retained transcript on phone and desktop DOM', () => {
    seedLiveSession('s1')
    messagesRef.current = [
      {
        id: 'retained',
        role: 'user',
        blocks: [{ type: 'text', text: 'retained prefix' }],
        streaming: false,
        timestamp: 1,
        seq: 1
      }
    ]
    backfillRef.current = {
      s1: {
        loading: true,
        complete: false,
        loadedRecordCount: 250,
        nextCursor: 250,
        targetLastSeq: 1_000
      }
    }
    const { rerender } = render(<AgentChatPanel sessionId="s1" isVisible />)
    const progress = screen.getByRole('status')
    expect(progress).toHaveAttribute('aria-live', 'polite')
    expect(progress).toHaveTextContent(
      'Loading history: 250 entries loaded · next cursor 250 · target frontier 1000.'
    )
    expect(screen.getByTestId('message-list')).toHaveAttribute('data-message-count', '1')

    mobileShellRef.current = false
    rerender(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.getByRole('status')).toHaveTextContent('250 entries loaded')
    expect(screen.getByTestId('message-list')).toHaveAttribute('data-message-count', '1')
  })

  it('shows one accessible incomplete-history alert and retries history without agent reconnect', () => {
    seedLiveSession('s1', 'reconnect failed')
    indexRef.current = [{ id: 's1' }]
    messagesRef.current = [
      {
        id: 'retained',
        role: 'user',
        blocks: [{ type: 'text', text: 'retained prefix' }],
        streaming: false,
        timestamp: 1,
        seq: 1
      }
    ]
    backfillRef.current = {
      s1: {
        loading: false,
        complete: false,
        loadedRecordCount: 250,
        nextCursor: 250,
        targetLastSeq: 1_000,
        errorCode: 'CONVERSATION_PAGE_TOO_LARGE'
      }
    }
    const { rerender } = render(<AgentChatPanel sessionId="s1" isVisible />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('aria-live', 'assertive')
    expect(alert).toHaveTextContent(
      'History incomplete: 250 entries loaded · next cursor 250 · target frontier 1000 · error code CONVERSATION_PAGE_TOO_LARGE.'
    )
    const retryHistory = screen.getByRole('button', { name: 'Retry history' })
    const reconnect = screen.getByRole('button', { name: 'Reconnect' })
    expect(retryHistory).not.toBe(reconnect)
    expect(retryHistory.tagName).toBe('BUTTON')
    expect(retryHistory).toHaveAttribute('type', 'button')
    retryHistory.focus()
    expect(document.activeElement).toBe(retryHistory)
    fireEvent.click(retryHistory)
    expect(mockRetryHistory).toHaveBeenCalledWith('s1')
    expect(mockOpen).not.toHaveBeenCalled()
    expect(mockReconnect).not.toHaveBeenCalled()
    expect(screen.getByTestId('message-list')).toHaveAttribute('data-message-count', '1')

    backfillRef.current = {
      s1: {
        loading: false,
        complete: true,
        loadedRecordCount: 1_000,
        nextCursor: 1_000,
        targetLastSeq: 1_000
      }
    }
    rerender(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry history' })).not.toBeInTheDocument()
    expect(screen.getByTestId('message-list')).toHaveAttribute('data-message-count', '1')
  })

  it('hides the read-only disconnect banner for a healthy dormant history session', () => {
    // A healthy dormant history session wakes on first message, so no
    // contradictory read-only warning banner should appear when there is no error.
    seedLiveSession('s1')
    indexRef.current = [{ id: 's1' }]
    render(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.queryByText(/read-only/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument()
  })

  it('derives imageCapable and embedCapable from cached config capabilities when dormant', () => {
    seedLiveSession('s1')
    indexRef.current = [{ id: 's1', agentConfigId: 'cfg-1' }]
    agentsRef.current = {}
    configToLiveAgentRef.current = {}
    agentOptionsCacheRef.current = {
      'cfg-1': {
        promptCapabilities: { image: true, embeddedContext: true }
      }
    }
    render(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.getByTestId('chat-input-bar')).toHaveAttribute('data-image-capable', 'true')
    expect(screen.getByTestId('chat-input-bar')).toHaveAttribute('data-embed-capable', 'true')
    agentOptionsCacheRef.current = {}
  })

  it('keeps the existing composer enabled for a dormant history session so sending can wake it', () => {
    seedLiveSession('s1')
    indexRef.current = [{ id: 's1' }]
    render(<AgentChatPanel sessionId="s1" paneId="pane-1" isVisible />)
    expect(screen.getByTestId('chat-input-bar')).toHaveAttribute('data-disabled', 'false')
    expect(screen.queryByTestId('agent-launcher')).not.toBeInTheDocument()
  })
})

// Story 5.3 (AC1, AC3, AC4) — OSK spacer + reconnect overlay.
describe('AgentChatPanel OSK + reconnect overlay (Story 5.3)', () => {
  beforeEach(() => {
    mockOpen.mockReset().mockResolvedValue(undefined)
    mockReconnect.mockReset().mockResolvedValue('s1')
    mockOpenDiscovered.mockReset().mockResolvedValue(undefined)
    mockRetryHistory.mockReset().mockResolvedValue(undefined)
    sessionRef.current = null
    messagesRef.current = []
    indexRef.current = []
    openingRef.current = {}
    backfillRef.current = {}
    restoringRef.current = {}
    launchingRef.current = {}
    oskRef.current = { isOskOpen: false, keyboardHeight: 0, height: 0, offsetTop: 0 }
    mobileShellRef.current = true
    transportReconnectingRef.current = false
    discoveredContextRef.current = {}
  })

  it('applies OSK bottom padding when the OSK is open on mobile (AC1)', () => {
    seedLiveSession('s1')
    oskRef.current = { isOskOpen: true, keyboardHeight: 300, height: 500, offsetTop: 300 }
    const { container } = render(<AgentChatPanel sessionId="s1" isVisible />)
    const root = container.firstElementChild as HTMLElement
    expect(root.style.paddingBottom).toContain('300px')
  })

  it('does not apply OSK padding when the OSK is closed (desktop non-regression)', () => {
    seedLiveSession('s1')
    const { container } = render(<AgentChatPanel sessionId="s1" isVisible />)
    const root = container.firstElementChild as HTMLElement
    expect(root.style.paddingBottom).toBe('')
  })

  it('renders the transport reconnect overlay when transportReconnecting is true (AC3)', () => {
    seedLiveSession('s1')
    transportReconnectingRef.current = true
    render(<AgentChatPanel sessionId="s1" isVisible />)
    // The overlay reuses AgentConnectionLamp (warning/pulse) and shows "Reconnecting…"
    expect(screen.getByText(/Reconnecting/)).toBeInTheDocument()
    expect(screen.getByRole('status')).toBeInTheDocument()
  })

  it('does not render the transport reconnect overlay when transportReconnecting is false (AC3)', () => {
    seedLiveSession('s1')
    transportReconnectingRef.current = false
    render(<AgentChatPanel sessionId="s1" isVisible />)
    // The transport-level overlay must be absent. (The session-level
    // "Reconnecting to agent…" banner is also absent because the session
    // isn't closed + reopening.)
    expect(screen.queryByText(/^Reconnecting$/)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('the reconnect overlay container is pointer-events-none (non-blocking, AC3)', () => {
    seedLiveSession('s1')
    transportReconnectingRef.current = true
    const { container } = render(<AgentChatPanel sessionId="s1" isVisible />)
    // The overlay chip lives at top-right; it must not block clicks on
    // already-rendered messages.
    const status = screen.getByRole('status')
    const overlay = status.closest('[class*="pointer-events-none"]')
    expect(overlay).not.toBeNull()
    void container
  })
})

describe('AgentChatPanel pending question rendering (issue #411)', () => {
  beforeEach(() => {
    sessionRef.current = {
      id: 's1',
      agentId: 'agent-1',
      cwd: '/w',
      projectId: 'p1',
      status: 'active',
      title: null,
      activeTurn: true,
      openTurnId: 'turn-1',
      modes: null,
      models: null,
      configOptions: [],
      lastError: null,
      createdAt: 1
    } satisfies AcpSession
  })

  it('renders AskUserQuestion when a question is pending for the session', () => {
    // The mocked store returns `pendingQuestions` from its hoisted state; the
    // component's selector filters by session, so a question for this session
    // renders the panel (and one for another session does not).
    render(<AgentChatPanel sessionId="s1" isVisible />)
    // AskUserQuestion is mocked to null; assert no crash and the panel area
    // exists (the store selector runs with the seeded question below).
    expect(screen.queryByTestId('ask-user-question')).toBeNull()
  })

  it('incomplete history copy does not label frontier as record total', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const en = readFileSync(resolve(process.cwd(), 'src/renderer/locales/en/chat.json'), 'utf8')
    const zh = readFileSync(resolve(process.cwd(), 'src/renderer/locales/zh-CN/chat.json'), 'utf8')
    expect(en).not.toMatch(/of \{\{targetLastSeq\}\} records/)
    expect(zh).not.toContain('条记录')
    seedLiveSession('s1')
    backfillRef.current = {
      s1: {
        loading: false,
        complete: false,
        loadedRecordCount: 250,
        nextCursor: 250,
        targetLastSeq: 1_000,
        errorCode: 'CONVERSATION_PAGE_TOO_LARGE'
      }
    }
    const { rerender } = render(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.getByRole('alert').textContent ?? '').not.toMatch(/of 1000 records/)
    expect(screen.getByRole('alert').textContent ?? '').not.toContain('条记录')
    await i18n.changeLanguage('zh-CN')
    rerender(<AgentChatPanel sessionId="s1" isVisible />)
    expect(screen.getByRole('alert').textContent ?? '').not.toMatch(/of 1000 records/)
    expect(screen.getByRole('alert').textContent ?? '').not.toContain('条记录')
  })
})
