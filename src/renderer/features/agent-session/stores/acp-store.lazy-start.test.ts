import { beforeEach, describe, expect, it, vi } from 'vitest'

const { conversationApiMock } = vi.hoisted(() => ({
  conversationApiMock: {
    listConversations: vi.fn(),
    openConversation: vi.fn().mockResolvedValue({
      success: false,
      code: 'TEST_CONVERSATION_OPEN',
      error: 'test boundary'
    }),
    resolveRecovery: vi.fn(),
    getCurrentBinding: vi.fn().mockResolvedValue({
      success: true,
      data: { conversationId: null, binding: null }
    })
  }
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), warning: vi.fn() }
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => true),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/lib/conversation-api', () => ({ conversationApi: conversationApiMock }))
vi.mock('@/lib/acp-agents-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-agents-persistence')>()
  return {
    ...actual,
    loadAgentConfigs: vi.fn(async () => []),
    saveAgentConfigs: vi.fn(async () => {})
  }
})
vi.mock('@/lib/acp-history-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    loadSessionIndex: vi.fn(async () => []),
    saveSessionIndex: vi.fn(async () => {}),
    saveSessionPayload: vi.fn(async () => {}),
    queueSessionPayloadSave: vi.fn(async () => {}),
    queueSessionPayloadDelete: vi.fn(async () => {}),
    loadSessionPayload: vi.fn(async (id: string) => actual.getCachedSessionPayload(id) ?? null),
    deleteSessionPayload: vi.fn(async () => {})
  }
})
vi.mock('@/lib/acp-mcp-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-mcp-persistence')>()
  return {
    ...actual,
    loadMcpServers: vi.fn(async () => []),
    saveMcpServers: vi.fn(async () => {}),
    syncMcpRegistryToProjectBestEffort: vi.fn(async () => {})
  }
})
vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: {
    getState: () => ({
      addAgentChatTab: vi.fn(),
      remapAgentChatSession: vi.fn()
    })
  }
}))
vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: vi.fn(),
  getTabFocusedSessionId: vi.fn(() => null)
}))
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      read: vi.fn().mockResolvedValue({ success: false }),
      write: vi.fn().mockResolvedValue({ success: true }),
      writeDebounced: vi.fn().mockResolvedValue({ success: true })
    }
  }
})

import { invoke } from '@tauri-apps/api/core'
import {
  _clearPayloadCacheForTesting,
  setCachedSessionPayload
} from '@/lib/acp-history-persistence'
import { _resetAcpTransportForTests } from '@/lib/acp-transport'
import {
  _resetAcpAuthForTesting,
  _resetCoalesceForTesting,
  _resetEphemeralSessionIdsForTesting,
  _resetInFlightHistoryOpensForTesting,
  _resetInFlightPreparedForTesting,
  type ChatMessage,
  useAcpStore
} from './acp-store'

const FRESH = {
  agents: {},
  agentStatus: {},
  agentConfigs: [],
  configToLiveAgent: {},
  warmingConfigs: {},
  preparedSessions: {},
  preparingChatKeys: {},
  prepareChatErrors: {},
  agentOptionsCache: {},
  sessionIndex: [],
  openingHistoryIds: {},
  historyBackfill: {},
  restoringChatIds: {},
  launchingSessionIds: {},
  discoveredSessions: {},
  discoveringKeys: {},
  discoveredReopenContexts: {},
  mcpServers: [],
  sessions: {},
  activeSessionId: null,
  sessionUsage: {},
  messages: {},
  toolCalls: {},
  plans: {},
  commands: {},
  pendingPermissions: {},
  pendingQuestions: {},
  promptQueues: {},
  suppressQueueFlush: {},
  transportReconnecting: false,
  connectionDegraded: false,
  queuedProjectSwitchId: null
}

function seedHistoryPayload(sessionId: string): void {
  const messages: ChatMessage[] = [
    {
      id: 'old-user',
      role: 'user',
      blocks: [{ type: 'text', text: 'old question' }],
      streaming: false,
      timestamp: 1,
      seq: 1
    },
    {
      id: 'old-agent',
      role: 'agent',
      blocks: [{ type: 'text', text: 'old answer' }],
      streaming: false,
      timestamp: 2,
      seq: 2
    }
  ]
  setCachedSessionPayload(sessionId, {
    metadata: {
      id: sessionId,
      agentId: 'stale-agent',
      agentConfigId: 'cfg-1',
      title: 'Dormant history',
      cwd: '/work',
      projectId: 'p1',
      createdAt: 1,
      lastActivityAt: 2,
      messageCount: messages.length,
      lastSeq: 2,
      status: 'closed'
    },
    messages
  })
}

describe('acp-store lazy ACP start', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(invoke).mockReset()
    _clearPayloadCacheForTesting()
    _resetAcpTransportForTests()
    _resetInFlightHistoryOpensForTesting()
    _resetAcpAuthForTesting()
    _resetInFlightPreparedForTesting()
    _resetCoalesceForTesting()
    _resetEphemeralSessionIdsForTesting()
    useAcpStore.setState(FRESH)
    useAcpStore.setState({
      agentConfigs: [{ id: 'cfg-1', name: 'Agent', command: 'agent', args: [], env: {} }]
    })
  })

  it('opens a history session read-only with zero spawn/resume/load/new RPCs', async () => {
    const sessionId = 's-history'
    seedHistoryPayload(sessionId)
    // Even with a connected live agent that supports load/resume, browsing
    // history must not attach/resume anything.
    useAcpStore.setState({
      configToLiveAgent: { 'cfg-1\0/work': 'agent-live' },
      agents: {
        'agent-live': {
          id: 'agent-live',
          capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
          authMethods: []
        }
      },
      agentStatus: { 'agent-live': 'connected' }
    })

    await useAcpStore.getState().openHistorySession(sessionId)

    expect(invoke).not.toHaveBeenCalled()
    const state = useAcpStore.getState()
    expect(state.messages[sessionId].map((message) => message.id)).toEqual([
      'old-user',
      'old-agent'
    ])
    expect(state.sessions[sessionId].status).toBe('closed')
  })

  it('starts and attaches the live agent only when requireLive is explicit', async () => {
    const sessionId = 's-history-live'
    seedHistoryPayload(sessionId)
    let spawnCalls = 0
    const loadCalls: string[] = []
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_spawn_agent') {
        spawnCalls += 1
        return {
          agentId: 'agent-lazy',
          capabilities: { loadSession: true },
          authMethods: [],
          stableNamespace: 'config:cfg-1'
        }
      }
      if (command === 'acp_load_session') {
        loadCalls.push(command)
        return undefined
      }
      throw new Error(`unexpected invoke command: ${command}`)
    })

    await useAcpStore.getState().openHistorySession(sessionId, { requireLive: true })

    expect(spawnCalls).toBe(1)
    expect(loadCalls).toHaveLength(1)
    expect(invoke).toHaveBeenCalledWith('acp_spawn_agent', expect.anything())
    expect(invoke).toHaveBeenCalledWith('acp_load_session', {
      agentId: 'agent-lazy',
      sessionId,
      cwd: '/work',
      conversationId: null,
      mcpServers: []
    })
    expect(invoke).not.toHaveBeenCalledWith('acp_new_session', expect.anything())
    expect(useAcpStore.getState().sessions[sessionId].status).toBe('active')
    expect(useAcpStore.getState().sessions[sessionId].agentId).toBe('agent-lazy')
  })

  it('sending the first message in a dormant history session wakes exactly one live agent then sends', async () => {
    const sessionId = 's-history-send'
    seedHistoryPayload(sessionId)
    // Browsing first: zero agent work.
    await useAcpStore.getState().openHistorySession(sessionId)
    expect(invoke).not.toHaveBeenCalled()

    let spawnCalls = 0
    let loadCalls = 0
    const sentPrompts: Array<Record<string, unknown>> = []
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'acp_spawn_agent') {
        spawnCalls += 1
        return {
          agentId: 'agent-lazy',
          capabilities: { loadSession: true },
          authMethods: [],
          stableNamespace: 'config:cfg-1'
        }
      }
      if (command === 'acp_load_session') {
        loadCalls += 1
        return undefined
      }
      if (command === 'acp_send_prompt') {
        sentPrompts.push(args as Record<string, unknown>)
        return 'end_turn'
      }
      throw new Error(`unexpected invoke command: ${command}`)
    })

    await useAcpStore.getState().sendPrompt(sessionId, 'first live message')

    expect(spawnCalls).toBe(1)
    expect(loadCalls).toBe(1)
    expect(sentPrompts).toEqual([
      {
        agentId: 'agent-lazy',
        sessionId,
        text: 'first live message'
      }
    ])
    const state = useAcpStore.getState()
    expect(state.sessions[sessionId].status).toBe('active')
    expect(state.sessions[sessionId].agentId).toBe('agent-lazy')
    expect(
      state.messages[sessionId].some(
        (message) =>
          message.role === 'user' &&
          message.blocks.some((block) => block.type === 'text' && block.text === 'first live message')
      )
    ).toBe(true)
  })
})
