import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import {
  buildSupportedAcpAgents,
  pickDefaultSupportedAgent
} from '@/lib/agents/supported-acp-agents'
import { useAcpAgents } from './use-acp-agents'

const {
  mockLoadAgentConfigs,
  mockPrewarmAgent,
  mockSaveAgentConfig,
  mockSetSelectedAgentConfigId,
  mockRetargetWarmPool,
  mockPersistRead,
  mockResolveSupported,
  mockDisposePreviousLoad,
  stateRef,
  projectRef,
  settingsRef
} = vi.hoisted(() => ({
  mockLoadAgentConfigs: vi.fn(),
  mockPrewarmAgent: vi.fn(),
  mockSaveAgentConfig: vi.fn(),
  mockSetSelectedAgentConfigId: vi.fn(),
  mockRetargetWarmPool: vi.fn(),
  mockPersistRead: vi.fn(),
  mockResolveSupported: vi.fn(),
  mockDisposePreviousLoad: vi.fn(),
  stateRef: { current: { agentConfigs: [] as StoredAgentConfig[] } },
  projectRef: { current: { activeProjectId: 'proj-1' as string } },
  settingsRef: { current: { acpPrewarm: true } }
}))

vi.mock('@tauri-apps/plugin-os', () => ({
  platform: vi.fn(() => 'windows'),
  arch: vi.fn(() => 'x86_64')
}))

vi.mock('@/lib/api', () => ({
  persistenceApi: { read: mockPersistRead }
}))

vi.mock('@/lib/worktree-context', () => ({
  getDefaultCwdForProject: (projectId: string) => `/work/${projectId}`
}))

vi.mock('@/lib/acp-api', () => ({
  acpApi: {
    probeRuntime: vi.fn(async () => ({ npx: true, uvx: true }))
  }
}))

vi.mock('@/lib/agents/supported-acp-agents', async () => {
  const actual = await vi.importActual<typeof import('@/lib/agents/supported-acp-agents')>(
    '@/lib/agents/supported-acp-agents'
  )
  return {
    ...actual,
    resolveSupportedAcpAgents: async (configs: readonly StoredAgentConfig[]) => {
      mockResolveSupported(configs)
      return actual.buildSupportedAcpAgents(configs, 'windows-x86_64', undefined, {
        npx: true,
        uvx: true
      })
    }
  }
})

vi.mock('@/stores/project-store', () => {
  const getState = () => ({ activeProjectId: projectRef.current.activeProjectId })
  const useProjectStore = (sel?: (s: ReturnType<typeof getState>) => unknown) =>
    sel ? sel(getState()) : getState()
  useProjectStore.getState = getState
  return { useProjectStore }
})

vi.mock('@/stores/app-settings-store', () => ({
  useAcpPrewarm: () => settingsRef.current.acpPrewarm
}))

vi.mock('@/features/agent-session/stores/backend-ephemeral-sessions', () => ({
  disposeBackendEphemeralSessionsFromPreviousLoad: mockDisposePreviousLoad
}))

vi.mock('@/features/agent-session/stores/acp-store', () => {
  const getState = () => ({
    agentConfigs: stateRef.current.agentConfigs,
    loadAgentConfigs: mockLoadAgentConfigs,
    saveAgentConfig: mockSaveAgentConfig,
    prewarmAgent: mockPrewarmAgent,
    setSelectedAgentConfigId: mockSetSelectedAgentConfigId,
    retargetWarmPool: mockRetargetWarmPool
  })
  const useAcpStore = (sel?: (s: ReturnType<typeof getState>) => unknown) =>
    sel ? sel(getState()) : getState()
  useAcpStore.getState = getState
  return { useAcpStore }
})

function config(id: string): StoredAgentConfig {
  return { id, name: id, command: 'npx', args: [], env: {}, templateId: id }
}

describe('useAcpAgents', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stateRef.current.agentConfigs = []
    projectRef.current.activeProjectId = 'proj-1'
    settingsRef.current.acpPrewarm = true
    mockDisposePreviousLoad.mockResolvedValue(undefined)
    mockLoadAgentConfigs.mockResolvedValue(undefined)
    mockPersistRead.mockResolvedValue({ success: true, data: undefined })
    mockSaveAgentConfig.mockImplementation(async (entry: StoredAgentConfig) => {
      stateRef.current.agentConfigs = [...stateRef.current.agentConfigs, entry]
    })
  })

  it('loads agent configs on mount', async () => {
    renderHook(() => useAcpAgents())
    await waitFor(() => expect(mockLoadAgentConfigs).toHaveBeenCalledTimes(1))
  })

  it('never prewarms or retargets a warm pool on startup, even with acpPrewarm enabled', async () => {
    settingsRef.current.acpPrewarm = true
    const cfg = pickDefaultSupportedAgent(buildSupportedAcpAgents([], 'windows-x86_64'))?.config
    expect(cfg).toBeDefined()

    renderHook(() => useAcpAgents())
    await waitFor(() => expect(mockSetSelectedAgentConfigId).toHaveBeenCalledWith(cfg?.id))
    await new Promise((resolve) => setTimeout(resolve, 600))

    expect(mockPrewarmAgent).not.toHaveBeenCalled()
    expect(mockRetargetWarmPool).not.toHaveBeenCalled()
  })

  it('never prewarms or retargets on project switch, even with acpPrewarm enabled', async () => {
    mockLoadAgentConfigs.mockImplementation(async () => {
      stateRef.current.agentConfigs = [config('acp-registry:claude-acp')]
    })
    const { rerender } = renderHook(() => useAcpAgents())
    await waitFor(() => expect(mockSetSelectedAgentConfigId).toHaveBeenCalled())

    projectRef.current.activeProjectId = 'proj-2'
    rerender()
    await waitFor(() => expect(mockResolveSupported).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 600))

    expect(mockPrewarmAgent).not.toHaveBeenCalled()
    expect(mockRetargetWarmPool).not.toHaveBeenCalled()
  })

  it('disposes the ephemeral sessions a previous load left', async () => {
    renderHook(() => useAcpAgents())

    await waitFor(() => expect(mockDisposePreviousLoad).toHaveBeenCalled())
  })

  it('publishes only the selected ready agent after configs load', async () => {
    mockLoadAgentConfigs.mockImplementation(async () => {
      stateRef.current.agentConfigs = [
        config('acp-registry:claude-acp'),
        config('acp-registry:gemini')
      ]
    })
    mockPersistRead.mockResolvedValue({
      success: true,
      data: { agentId: 'acp-registry:gemini', mode: 'acp' }
    })

    renderHook(() => useAcpAgents())

    await waitFor(() => {
      expect(mockSetSelectedAgentConfigId).toHaveBeenCalledWith('acp-registry:gemini')
    })
    expect(mockSetSelectedAgentConfigId).toHaveBeenCalledTimes(1)
    expect(mockPrewarmAgent).not.toHaveBeenCalled()
    expect(mockRetargetWarmPool).not.toHaveBeenCalled()
  })

  it('publishes the default supported agent when no selection is persisted', async () => {
    const defaultAgent = pickDefaultSupportedAgent(
      buildSupportedAcpAgents([], 'windows-x86_64', undefined, {
        npx: true,
        uvx: true
      })
    )
    expect(defaultAgent).toBeDefined()

    renderHook(() => useAcpAgents())

    await waitFor(() => {
      expect(mockSetSelectedAgentConfigId).toHaveBeenCalledWith(defaultAgent?.configId)
    })
    expect(mockSaveAgentConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        id: defaultAgent?.configId,
        templateId: defaultAgent?.id
      })
    )
    expect(mockPrewarmAgent).not.toHaveBeenCalled()
  })

  it('clears the selection when no active project cwd is available', async () => {
    projectRef.current.activeProjectId = ''
    mockLoadAgentConfigs.mockImplementation(async () => {
      stateRef.current.agentConfigs = [config('a')]
    })

    renderHook(() => useAcpAgents())

    await waitFor(() => expect(mockLoadAgentConfigs).toHaveBeenCalled())
    expect(mockSetSelectedAgentConfigId).toHaveBeenCalledWith(null)
    expect(mockPrewarmAgent).not.toHaveBeenCalled()
  })

  it('follows a new agent selection on project switch without spawning anything', async () => {
    mockLoadAgentConfigs.mockImplementation(async () => {
      stateRef.current.agentConfigs = [
        config('acp-registry:claude-acp'),
        config('acp-registry:gemini')
      ]
    })
    mockPersistRead.mockResolvedValue({
      success: true,
      data: { agentId: 'acp-registry:gemini', mode: 'acp' }
    })

    const { rerender } = renderHook(() => useAcpAgents())
    await waitFor(() => {
      expect(mockSetSelectedAgentConfigId).toHaveBeenCalledWith('acp-registry:gemini')
    })

    mockPersistRead.mockResolvedValue({
      success: true,
      data: { agentId: 'acp-registry:claude-acp', mode: 'acp' }
    })
    projectRef.current.activeProjectId = 'proj-2'
    rerender()

    await waitFor(() => {
      expect(mockSetSelectedAgentConfigId).toHaveBeenLastCalledWith('acp-registry:claude-acp')
    })
    expect(mockPrewarmAgent).not.toHaveBeenCalled()
    expect(mockRetargetWarmPool).not.toHaveBeenCalled()
    // Re-reading the user's choice must not cost another catalog round-trip.
    expect(mockResolveSupported).toHaveBeenCalledTimes(1)
  })

  it('does not publish a stale selection after the project switches mid-resolution', async () => {
    projectRef.current.activeProjectId = 'proj-1'
    mockLoadAgentConfigs.mockImplementation(async () => {
      stateRef.current.agentConfigs = [config('acp-registry:claude-acp')]
    })
    let resolvePersistRead!: () => void
    let reads = 0
    mockPersistRead.mockImplementation(() => {
      reads += 1
      if (reads === 1) {
        return new Promise<{ success: boolean; data: unknown }>((resolve) => {
          resolvePersistRead = () => resolve({ success: true, data: undefined })
        })
      }
      return Promise.resolve({ success: true, data: undefined })
    })

    const { rerender } = renderHook(() => useAcpAgents())
    await waitFor(() => expect(mockPersistRead).toHaveBeenCalledTimes(1))

    projectRef.current.activeProjectId = 'proj-2'
    rerender()
    await waitFor(() => {
      expect(mockSetSelectedAgentConfigId).toHaveBeenCalledWith(expect.any(String))
    })
    const countAfterLiveRun = mockSetSelectedAgentConfigId.mock.calls.length
    resolvePersistRead()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockSetSelectedAgentConfigId.mock.calls.length).toBe(countAfterLiveRun)
    expect(mockPrewarmAgent).not.toHaveBeenCalled()
    expect(mockRetargetWarmPool).not.toHaveBeenCalled()
  })
})
