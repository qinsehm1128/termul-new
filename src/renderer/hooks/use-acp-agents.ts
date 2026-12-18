import type { LastSelectedAgent } from '@shared/types/persistence.types'
import { PersistenceKeys } from '@shared/types/persistence.types'
import { useEffect, useRef } from 'react'
import { useAcpStore } from '@/features/agent-session/stores/acp-store'
import { disposeBackendEphemeralSessionsFromPreviousLoad } from '@/features/agent-session/stores/backend-ephemeral-sessions'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import {
  pickDefaultSupportedAgent,
  resolveSupportedAcpAgents
} from '@/lib/agents/supported-acp-agents'
import { persistenceApi } from '@/lib/api'
import { getDefaultCwdForProject } from '@/lib/worktree-context'
import { useProjectStore } from '@/stores/project-store'

/**
 * The supported-agent catalog, memoised against the configs it was built from.
 *
 * `resolveSupportedAcpAgents` is a host round-trip over every registry agent —
 * the part that made switching projects expensive. It depends only on
 * `agentConfigs`, so caching it against that array's identity is safe: saving a
 * config replaces the array and invalidates the entry on its own.
 */
type AgentCatalogCache = {
  configs: StoredAgentConfig[]
  agents: ReturnType<typeof resolveSupportedAcpAgents>
}

/**
 * Pick the agent to warm: the last-selected ready supported ACP agent, falling
 * back to the default ready entry.
 *
 * Nothing here depends on the active project, but it does depend on the user's
 * current choice. The whole result used to be memoised for the app's lifetime,
 * which meant picking a different agent in the launcher — which writes
 * `lastSelectedAgent` (`AgentLauncher.tsx`) — was silently undone by the next
 * project switch: the stale id was republished through
 * `setSelectedAgentConfigId` and a process was warmed for the wrong agent. Only
 * the catalog is cached now; the choice is re-read every run.
 *
 * Returns the config id to warm, or `null` when nothing is ready.
 */
async function resolveAgentConfigIdToWarm(
  configsLoaded: Promise<void>,
  saveAgentConfig: (config: StoredAgentConfig) => Promise<void>,
  catalog: { current: AgentCatalogCache | null }
): Promise<string | null> {
  await configsLoaded
  const { agentConfigs } = useAcpStore.getState()
  if (catalog.current?.configs !== agentConfigs) {
    catalog.current = { configs: agentConfigs, agents: resolveSupportedAcpAgents(agentConfigs) }
  }
  const supportedAgents = await catalog.current.agents
  const persisted = await persistenceApi.read<unknown>(PersistenceKeys.lastSelectedAgent)
  const saved = persisted.success ? (persisted.data as Partial<LastSelectedAgent> | null) : null
  const selected =
    saved?.mode === 'acp' && typeof saved.agentId === 'string'
      ? supportedAgents.find(
          (entry) => entry.configId === saved.agentId && entry.status === 'ready'
        )
      : null
  const entry = selected ?? pickDefaultSupportedAgent(supportedAgents)
  if (!entry?.config) return null
  if (!agentConfigs.some((config) => config.id === entry.config?.id)) {
    await saveAgentConfig(entry.config)
  }
  return entry.config.id
}

/**
 * Load persisted ACP agent configs once at app mount, then resolve the
 * last-selected ready supported ACP agent (falling back to the default ready
 * entry) and publish it as the selected agent. This hook only loads config and
 * catalog metadata — it never spawns or prewarms an agent on startup or project
 * switch; agents start strictly on demand when the user sends a message.
 *
 * It also disposes the ephemeral sessions a previous load of the renderer left
 * in the ACP Core.
 */
export function useAcpAgents(): void {
  const loadAgentConfigs = useAcpStore((s) => s.loadAgentConfigs)
  const saveAgentConfig = useAcpStore((s) => s.saveAgentConfig)
  const setSelectedAgentConfigId = useAcpStore((s) => s.setSelectedAgentConfigId)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const configsLoadedRef = useRef<Promise<void> | null>(null)
  const catalogRef = useRef<AgentCatalogCache | null>(null)

  useEffect(() => {
    // Loading persisted configs is not project-dependent and must happen even
    // with no project selected — other surfaces read `agentConfigs` regardless.
    // Kept ahead of the cwd check for that reason, and memoised so a switch no
    // longer re-reads them.
    configsLoadedRef.current ??= loadAgentConfigs()
    const configsLoaded = configsLoadedRef.current
    void disposeBackendEphemeralSessionsFromPreviousLoad()

    const cwd = activeProjectId ? getDefaultCwdForProject(activeProjectId) : ''
    if (cwd.trim().length === 0) {
      setSelectedAgentConfigId(null)
      return
    }

    let cancelled = false

    // Resolved lazily rather than at mount so a run with no active project
    // still never touches the catalog. The expensive half is memoised inside
    // `catalogRef`; the user's current choice is re-read here every run.
    void resolveAgentConfigIdToWarm(configsLoaded, saveAgentConfig, catalogRef)
      .catch(() => null)
      .then((configId) => {
        if (configId === null) {
          // Nothing was ready. Drop the catalog so the next switch looks again —
          // an agent installed mid-session should still be picked up.
          catalogRef.current = null
          if (!cancelled) setSelectedAgentConfigId(null)
          return
        }
        if (cancelled) return
        // Selection is pure UI state; no agent process is started here.
        setSelectedAgentConfigId(configId)
      })

    return () => {
      cancelled = true
    }
  }, [loadAgentConfigs, saveAgentConfig, setSelectedAgentConfigId, activeProjectId])
}
