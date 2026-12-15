import { motion, useReducedMotion } from 'framer-motion'
import {
  Bell,
  Bot,
  BrainCircuit,
  FileCode2,
  GitBranch,
  Globe,
  History,
  Keyboard,
  Layers,
  LifeBuoy,
  Loader2,
  Map as MapIcon,
  MessageSquare,
  Monitor,
  Network,
  Palette,
  PanelBottom,
  Pin,
  Plus,
  Puzzle,
  RotateCw,
  Save,
  Search,
  Settings,
  SlidersHorizontal,
  SquareTerminal,
  Terminal
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut
} from '@/components/ui/command'
import { useFloatingTerminalDrawerStore } from '@/components/workspace/FloatingTerminalDrawer'
import { OPEN_PORTS_PANEL_EVENT } from '@/components/workspace/WorktreePortsPanel'
import { useConversationStore } from '@/features/agent-session/stores/conversation-store'
import { pluginApi } from '@/features/plugins/plugin-api'
import { getPluginViewIcon } from '@/features/plugins/view-icons'
import { usePinnedCommandIds, useTogglePinnedCommand } from '@/hooks/use-pinned-commands'
import { useRecentCommandIds, useSaveRecentCommand } from '@/hooks/use-recent-commands'
import { recoverTerminals, reloadAndRecover } from '@/hooks/use-terminal-recovery'
import { dispatchWorktreeEvent, WORKTREE_EVENTS } from '@/hooks/use-worktree-shortcuts'
import { openTerminalUrlInDedicatedBrowser } from '@/lib/browser/terminal-url-navigation'
import { getColorClasses } from '@/lib/colors'
import { logFrontendError } from '@/lib/log-api'
import { isMac, isPlatformModifier } from '@/lib/platform'
import { navigateToPath } from '@/lib/router-navigate'
import { fuzzyScore } from '@/lib/settings-search'
import { isTauriContext } from '@/lib/tauri-runtime'
import { type TerminalBoardStatusKey, terminalBoardStatus } from '@/lib/terminal-board'
import { openBoardTerminal } from '@/lib/terminal-board-navigation'
import { orderByRecency } from '@/lib/terminal-switcher'
import { cn } from '@/lib/utils'
import { type GlobalMemorySearchHit, worktreeOpsApi } from '@/lib/worktree-ops-api'
import { isUrgentAttentionKind, useAttentionStore } from '@/stores/attention-store'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { usePluginsStore } from '@/stores/plugins-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import {
  isQuickTerminal,
  type Project,
  type ProjectColor,
  type Terminal as TerminalRecord
} from '@/types/project'

export const CLOSE_LINGER_MS = 300
const MEMORY_SEARCH_DEBOUNCE_MS = 180
const MEMORY_SEARCH_MIN_CHARS = 2

type CommandShortcutId =
  | 'newTerminal'
  | 'agentLauncher'
  | 'launchAgent'
  | 'newBrowserTab'
  | 'commandHistory'
  | 'colorThemePicker'
  | 'toggleCliSessionPanel'
  | 'toggleFloatingTerminal'
  | 'saveSnapshot'
  | 'openProjectSettings'
  | 'openAppPreferences'
  | 'openAiChannels'
  | 'openQuickTerminals'
  | 'openTerminalBoard'
  | 'openPlugins'
  | 'openShortcutMenu'
  | 'recoverTerminals'
  | 'reloadAndRecover'

interface CommandPaletteProps {
  isOpen: boolean
  onClose: () => void
  projects: Project[]
  onSwitchProject: (id: string) => void
  onAddTerminal?: () => void
  onShowAgentLauncher?: () => void
  onLaunchAgent?: () => void
  onSaveSnapshot?: () => void
  onNewBrowserTab?: () => void
  onOpenProjectSettings?: () => void
  onOpenAppPreferences?: () => void
  onOpenCommandHistory?: () => void
  onOpenShortcutMenu?: () => void
  onOpenThemePicker?: () => void
  onToggleCliSessionPanel?: () => void
  onSSHConnect?: (profileId: string) => void
  onCreateWorktree?: (name: string, projectId: string) => void
  onSelectMemoryHit?: (hit: GlobalMemorySearchHit) => void
  sshProfiles?: Array<{ id: string; name: string; host: string; username: string }>
  getShortcutLabel?: (id: CommandShortcutId) => string | undefined
  getProjectShortcutLabel?: (index: number) => string | undefined
}

export type CommandCategory =
  | 'quickActions'
  | 'terminals'
  | 'projects'
  | 'worktrees'
  | 'tabs'
  | 'workspace'
  | 'navigation'
  | 'tools'
  | 'settings'
  | 'memory'

const DEFAULT_CATEGORY_ORDER: CommandCategory[] = [
  'quickActions',
  'terminals',
  'projects',
  'worktrees',
  'tabs',
  'workspace',
  'navigation',
  'tools',
  'settings',
  'memory'
]

const STATUS_DOT_CLASS: Record<TerminalBoardStatusKey, string> = {
  live: 'bg-success',
  hidden: 'bg-muted-foreground/60',
  exited: 'bg-muted-foreground/60',
  disconnected: 'bg-destructive',
  attention: 'bg-warning'
}

export type MatchQualityClass =
  | 'exact'
  | 'prefix'
  | 'word-boundary'
  | 'substring'
  | 'fuzzy'
  | 'none'

const QUALITY_RANK: Record<MatchQualityClass, number> = {
  exact: 5,
  prefix: 4,
  'word-boundary': 3,
  substring: 2,
  fuzzy: 1,
  none: 0
}

export interface CommandDef {
  id: string
  category: CommandCategory
  icon: React.ReactNode
  label: string
  description?: string
  keywords?: string[]
  shortcut?: string
  execute: () => void
  projectColor?: ProjectColor
  /** Optional status indicator dot tone for live terminals. */
  statusTone?: TerminalBoardStatusKey
  /** True when the item demands immediate user attention. */
  hasAttention?: boolean
  /** Disable pin action for ephemeral items (URL quick action, fallback, FTS hits). */
  pinnable?: boolean
  /** Force display even when query doesn't text-match (used for URL action / FTS / fallback). */
  alwaysMatch?: boolean
}

export interface ScoredCommand {
  cmd: CommandDef
  qualityClass: MatchQualityClass
  qualityRank: number
  score: number
}

export interface RankedSection {
  category: CommandCategory
  heading: string
  qualityClass: MatchQualityClass
  qualityRank: number
  topScore: number
  commands: CommandDef[]
}

/** Detect an HTTP(S) or localhost URL pasted into the Command Palette. */
export function parsePastedUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  if (/^https?:\/\/[^\s/$.?#].\S*$/i.test(trimmed)) {
    return trimmed
  }
  if (/^(?:localhost|127\.0\.0\.1)(?::\d+)(?:\/\S*)?$/i.test(trimmed)) {
    return `http://${trimmed}`
  }
  return null
}

/** Score a command against a query and return its dynamic `qualityClass` + numeric score. */
export function evaluateCommandMatch(
  query: string,
  cmd: Pick<CommandDef, 'label' | 'description' | 'keywords' | 'category' | 'alwaysMatch'>,
  categoryLabel: string
): { qualityClass: MatchQualityClass; qualityRank: number; score: number } {
  const q = query.trim().toLowerCase()
  if (!q) {
    return { qualityClass: 'exact', qualityRank: QUALITY_RANK.exact, score: 0 }
  }
  if (cmd.alwaysMatch) {
    return { qualityClass: 'exact', qualityRank: QUALITY_RANK.exact, score: 100 }
  }

  const label = cmd.label.toLowerCase()
  if (label === q) {
    return { qualityClass: 'exact', qualityRank: QUALITY_RANK.exact, score: 100 }
  }
  if (label.startsWith(q)) {
    return { qualityClass: 'prefix', qualityRank: QUALITY_RANK.prefix, score: 85 }
  }

  const words = label.split(/[\s\-_/:.]+/)
  if (words.some((word) => word.startsWith(q))) {
    return { qualityClass: 'word-boundary', qualityRank: QUALITY_RANK['word-boundary'], score: 70 }
  }

  if (label.includes(q)) {
    return { qualityClass: 'substring', qualityRank: QUALITY_RANK.substring, score: 55 }
  }

  const keywordMatches = (cmd.keywords ?? []).map((kw) => kw.toLowerCase())
  if (keywordMatches.some((kw) => kw === q)) {
    return { qualityClass: 'word-boundary', qualityRank: QUALITY_RANK['word-boundary'], score: 65 }
  }
  if (keywordMatches.some((kw) => kw.startsWith(q))) {
    return { qualityClass: 'substring', qualityRank: QUALITY_RANK.substring, score: 50 }
  }

  const secondary = [cmd.description ?? '', categoryLabel, cmd.category, ...keywordMatches]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()

  if (secondary.includes(q)) {
    return { qualityClass: 'substring', qualityRank: QUALITY_RANK.substring, score: 42 }
  }

  const labelFuzzy = fuzzyScore(q, label)
  if (labelFuzzy !== null) {
    return { qualityClass: 'fuzzy', qualityRank: QUALITY_RANK.fuzzy, score: 25 + labelFuzzy }
  }

  const secondaryFuzzy = fuzzyScore(q, secondary)
  if (secondaryFuzzy !== null) {
    return { qualityClass: 'fuzzy', qualityRank: QUALITY_RANK.fuzzy, score: 10 + secondaryFuzzy }
  }

  return { qualityClass: 'none', qualityRank: QUALITY_RANK.none, score: -1 }
}

/**
 * Dynamic `qualityClass` section leadership:
 * When searching, the category containing the highest-quality match floats to the top
 * instead of staying locked in a rigid fixed order.
 */
export function rankSectionsByQuality(
  commands: readonly CommandDef[],
  query: string,
  getCategoryLabel: (category: CommandCategory) => string
): RankedSection[] {
  const trimmed = query.trim()
  const byCategory = new Map<CommandCategory, ScoredCommand[]>()

  for (const cmd of commands) {
    const categoryLabel = getCategoryLabel(cmd.category)
    const match = evaluateCommandMatch(trimmed, cmd, categoryLabel)
    if (trimmed && match.qualityClass === 'none') continue
    const list = byCategory.get(cmd.category) ?? []
    list.push({ cmd, ...match })
    byCategory.set(cmd.category, list)
  }

  const sections: RankedSection[] = []
  for (const [category, scoredList] of byCategory.entries()) {
    if (scoredList.length === 0) continue
    if (trimmed) {
      scoredList.sort((a, b) => {
        if (b.qualityRank !== a.qualityRank) return b.qualityRank - a.qualityRank
        if (b.score !== a.score) return b.score - a.score
        return 0
      })
    }
    const leader = scoredList[0]
    sections.push({
      category,
      heading: getCategoryLabel(category),
      qualityClass: leader.qualityClass,
      qualityRank: leader.qualityRank,
      topScore: leader.score,
      commands: scoredList.map((entry) => entry.cmd)
    })
  }

  sections.sort((a, b) => {
    // Quick actions (e.g. Open pasted URL) always lead when present.
    if (a.category === 'quickActions') return -1
    if (b.category === 'quickActions') return 1

    if (trimmed) {
      if (b.qualityRank !== a.qualityRank) return b.qualityRank - a.qualityRank
      if (b.topScore !== a.topScore) return b.topScore - a.topScore
    }
    return DEFAULT_CATEGORY_ORDER.indexOf(a.category) - DEFAULT_CATEGORY_ORDER.indexOf(b.category)
  })

  return sections
}

function getSearchableValue(cmd: CommandDef, categoryLabel: string): string {
  return [cmd.id, cmd.label, cmd.description, cmd.category, categoryLabel, ...(cmd.keywords ?? [])]
    .filter(Boolean)
    .join(' ')
}

function pathTail(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? filePath
}

const SETTINGS_DEEP_LINKS = [
  {
    id: 'settings-terminal',
    section: 'shell',
    labelKey: 'commandPalette.settingsLinks.terminal.label',
    descriptionKey: 'commandPalette.settingsLinks.terminal.description',
    keywords: ['settings', 'terminal', 'shell', 'font', 'scrollback', 'renderer', '设置', '终端']
  },
  {
    id: 'settings-appearance',
    section: 'appearance',
    labelKey: 'commandPalette.settingsLinks.appearance.label',
    descriptionKey: 'commandPalette.settingsLinks.appearance.description',
    keywords: [
      'settings',
      'appearance',
      'theme',
      'dark',
      'light',
      'zoom',
      'language',
      '设置',
      '外观'
    ]
  },
  {
    id: 'settings-shortcuts',
    section: 'shortcuts',
    labelKey: 'commandPalette.settingsLinks.shortcuts.label',
    descriptionKey: 'commandPalette.settingsLinks.shortcuts.description',
    keywords: ['settings', 'shortcuts', 'keybindings', 'hotkeys', 'vim', 'emacs', '设置', '快捷键']
  },
  {
    id: 'settings-agent-hooks',
    section: 'agent-hooks',
    labelKey: 'commandPalette.settingsLinks.agentHooks.label',
    descriptionKey: 'commandPalette.settingsLinks.agentHooks.description',
    keywords: ['settings', 'agent', 'hooks', 'claude', 'codex', 'attention', '设置', '代理']
  },
  {
    id: 'settings-open-in-links',
    section: 'open-in-links',
    labelKey: 'commandPalette.settingsLinks.openInLinks.label',
    descriptionKey: 'commandPalette.settingsLinks.openInLinks.description',
    keywords: ['settings', 'open in', 'links', 'url', 'editor', 'browser', '设置', '链接', '外部']
  },
  {
    id: 'settings-workspace-ops',
    section: 'workspace-ops',
    labelKey: 'commandPalette.settingsLinks.workspaceOps.label',
    descriptionKey: 'commandPalette.settingsLinks.workspaceOps.description',
    keywords: [
      'settings',
      'workspace',
      'ops',
      'usage',
      'doctor',
      'cleanup',
      'github',
      '设置',
      '用量',
      '运维'
    ]
  },
  {
    id: 'settings-remote-access',
    section: 'remote-access',
    labelKey: 'commandPalette.settingsLinks.remoteAccess.label',
    descriptionKey: 'commandPalette.settingsLinks.remoteAccess.description',
    keywords: ['settings', 'remote', 'access', 'devices', 'mobile', 'lan', '设置', '远程']
  },
  {
    id: 'settings-updates',
    section: 'updates',
    labelKey: 'commandPalette.settingsLinks.updates.label',
    descriptionKey: 'commandPalette.settingsLinks.updates.description',
    keywords: ['settings', 'updates', 'version', 'release', 'upgrade', '设置', '更新']
  }
] as const

export function CommandPalette({
  isOpen,
  onClose,
  projects,
  onSwitchProject,
  onAddTerminal,
  onShowAgentLauncher,
  onLaunchAgent,
  onSaveSnapshot,
  onNewBrowserTab,
  onOpenProjectSettings,
  onOpenAppPreferences,
  onOpenCommandHistory,
  onOpenShortcutMenu,
  onOpenThemePicker,
  onToggleCliSessionPanel,
  onSSHConnect,
  onCreateWorktree,
  onSelectMemoryHit,
  sshProfiles,
  getShortcutLabel,
  getProjectShortcutLabel
}: CommandPaletteProps): React.JSX.Element {
  const { t } = useTranslation('shell')
  const { t: tPlugins } = useTranslation('plugins')
  const { t: tTerminal } = useTranslation('terminal')

  const plugins = usePluginsStore((state) => state.plugins)
  const pluginsConnected = usePluginsStore((state) => state.connected)
  const terminals = useTerminalStore((state) => state.terminals)
  const recentTerminalIds = useTerminalStore((state) => state.recentTerminalIds)
  const activeTerminalId = useTerminalStore((state) => state.activeTerminalId)
  const attentionItems = useAttentionStore((state) => state.items)
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const canvasMode = useTerminalCanvasStore((state) =>
    state.scope && state.scope === activeProjectId ? state.mode : null
  )
  const workspaceRoot = useWorkspaceStore((state) => state.root)
  const browserTabs = useBrowserSessionStore((state) => state.tabs)
  const conversationSummaries = useConversationStore((state) => state.summariesById)

  const reducedMotion = useReducedMotion() ?? false
  const [query, setQuery] = useState('')
  const [isHydrated, setIsHydrated] = useState(false)
  const [isRendered, setIsRendered] = useState(isOpen)
  const [memoryHits, setMemoryHits] = useState<GlobalMemorySearchHit[]>([])
  const [memoryLoading, setMemoryLoading] = useState(false)

  const recentCommandIds = useRecentCommandIds()
  const saveRecentCommand = useSaveRecentCommand()
  const pinnedCommandIds = usePinnedCommandIds()
  const togglePinnedCommand = useTogglePinnedCommand()

  const inputRef = useRef<HTMLInputElement>(null)
  const closeLingerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const memoryRequestSeqRef = useRef(0)

  // 300ms close linger guard: keep warm DOM for 300ms on close before clearing query/unmounting.
  useEffect(() => {
    if (isOpen) {
      if (closeLingerTimerRef.current !== null) {
        clearTimeout(closeLingerTimerRef.current)
        closeLingerTimerRef.current = null
      }
      setIsRendered(true)
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()
      }
      const focusTimer = setTimeout(() => inputRef.current?.focus(), 0)
      return () => clearTimeout(focusTimer)
    }

    if (isRendered) {
      closeLingerTimerRef.current = setTimeout(() => {
        closeLingerTimerRef.current = null
        setIsRendered(false)
        setQuery('')
        setMemoryHits([])
        setMemoryLoading(false)
      }, CLOSE_LINGER_MS)
    }

    return () => {
      if (closeLingerTimerRef.current !== null) {
        clearTimeout(closeLingerTimerRef.current)
        closeLingerTimerRef.current = null
      }
    }
  }, [isOpen, isRendered])

  // First-paint skeleton defer via requestAnimationFrame for heavy secondary sections.
  useEffect(() => {
    if (!isOpen) {
      setIsHydrated(false)
      return
    }
    let cancelled = false
    const frameId = requestAnimationFrame(() => {
      if (!cancelled) setIsHydrated(true)
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frameId)
    }
  }, [isOpen])

  // Live debounced Global Memory FTS search when query length >= 2.
  const pastedUrl = useMemo(() => parsePastedUrl(query), [query])

  useEffect(() => {
    const trimmed = query.trim()
    if (!isOpen || trimmed.length < MEMORY_SEARCH_MIN_CHARS || pastedUrl) {
      memoryRequestSeqRef.current += 1
      setMemoryHits([])
      setMemoryLoading(false)
      return
    }

    const requestSeq = ++memoryRequestSeqRef.current
    setMemoryLoading(true)
    const timer = setTimeout(() => {
      void worktreeOpsApi
        .searchGlobalMemory({ query: trimmed, limit: 8 })
        .then((result) => {
          if (memoryRequestSeqRef.current !== requestSeq) return
          if (result.success && result.data) {
            setMemoryHits(result.data.hits)
          } else {
            setMemoryHits([])
          }
          setMemoryLoading(false)
        })
        .catch(() => {
          if (memoryRequestSeqRef.current !== requestSeq) return
          setMemoryHits([])
          setMemoryLoading(false)
        })
    }, MEMORY_SEARCH_DEBOUNCE_MS)

    return () => clearTimeout(timer)
  }, [isOpen, pastedUrl, query])

  const executePluginCommand = useCallback(
    async (pluginId: string, commandId: string) => {
      const state = usePluginsStore.getState()
      const plugin = state.plugins.find((candidate) => candidate.id === pluginId)
      if (
        !isTauriContext() ||
        !state.connected ||
        plugin?.state !== 'active' ||
        !plugin.generation ||
        !plugin.manifest.contributes.commands.some((command) => command.id === commandId)
      ) {
        return
      }

      const reportFailure = () => {
        toast.error(tPlugins('errors.generic'))
        // Do not log plugin-controlled error text or command arguments.
        void logFrontendError({
          source: 'CommandPalette:plugins',
          message: 'Plugin command execution failed'
        })
      }
      try {
        const result = await pluginApi.executeCommand({
          id: plugin.id,
          generation: plugin.generation,
          commandId,
          args: null
        })
        if (!result.success) reportFailure()
      } catch {
        reportFailure()
      }
    },
    [tPlugins]
  )

  const getCategoryLabel = useCallback(
    (category: CommandCategory): string => {
      switch (category) {
        case 'quickActions':
          return t('commandPalette.categories.quickActions', 'Quick Actions')
        case 'terminals':
          return t('commandPalette.categories.terminals', 'Terminals')
        case 'projects':
          return t('commandPalette.categories.projects', 'Projects')
        case 'worktrees':
          return t('commandPalette.categories.worktrees', 'Worktrees')
        case 'tabs':
          return t('commandPalette.categories.tabs', 'Open Tabs')
        case 'workspace':
          return t('commandPalette.categories.workspace', 'Workspace')
        case 'navigation':
          return t('commandPalette.categories.navigation', 'Navigation')
        case 'tools':
          return t('commandPalette.categories.tools', 'Tools')
        case 'settings':
          return t('commandPalette.categories.settings', 'Settings')
        case 'memory':
          return t('commandPalette.categories.memory', 'Memory')
      }
    },
    [t]
  )

  const urgentTerminalIds = useMemo(() => {
    const set = new Set<string>()
    for (const item of Object.values(attentionItems)) {
      if (!item.read && isUrgentAttentionKind(item.kind) && item.terminalId) {
        set.add(item.terminalId)
      }
    }
    return set
  }, [attentionItems])

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const project of projects) {
      map.set(project.id, project.name)
    }
    return map
  }, [projects])

  // Active Terminals merged directly into CommandPalette sorted by MRU + live attention indicator
  const terminalCommands: CommandDef[] = useMemo(() => {
    if (terminals.length === 0) return []
    const ordered = orderByRecency(terminals, recentTerminalIds)
    return ordered.map((terminal: TerminalRecord) => {
      const hasAttention = Boolean(terminal.needsAttention || urgentTerminalIds.has(terminal.id))
      const statusTone: TerminalBoardStatusKey = hasAttention
        ? 'attention'
        : terminalBoardStatus(terminal)
      const owner = isQuickTerminal(terminal)
        ? t('commandPalette.quickTerminalBadge')
        : ((terminal.projectId ? projectNameById.get(terminal.projectId) : undefined) ??
          t('commandPalette.terminalFallback'))
      const currentSuffix = terminal.id === activeTerminalId ? t('commandPalette.activeSuffix') : ''

      return {
        id: `terminal:${terminal.id}`,
        category: 'terminals' as const,
        icon: <Terminal aria-hidden="true" size={15} />,
        label: terminal.name,
        description: `${owner}${terminal.cwd ? ` · ${pathTail(terminal.cwd)}` : ''}${currentSuffix}`,
        keywords: ['terminal', 'shell', 'pty', terminal.name, owner, terminal.cwd ?? ''].filter(
          Boolean
        ),
        statusTone,
        hasAttention,
        pinnable: false,
        execute: () => {
          openBoardTerminal({
            projectId: terminal.projectId ?? null,
            terminalId: terminal.id,
            navigate: navigateToPath
          })
          if (!isQuickTerminal(terminal)) {
            useTerminalStore.getState().selectTerminal(terminal.id)
          }
        }
      }
    })
  }, [activeTerminalId, projectNameById, recentTerminalIds, t, terminals, urgentTerminalIds])

  // Core static & project commands (always immediately ready on first paint)
  const coreCommands: CommandDef[] = useMemo(
    () => [
      ...(onAddTerminal
        ? [
            {
              id: 'new-terminal',
              category: 'workspace' as const,
              icon: <Terminal aria-hidden="true" size={16} />,
              label: t('commandPalette.newTerminal'),
              description: t('commandPalette.newTerminalDescription'),
              keywords: ['shell', 'console', 'pty', 'workspace'],
              shortcut: getShortcutLabel?.('newTerminal'),
              execute: onAddTerminal
            }
          ]
        : []),
      ...(canvasMode
        ? [
            {
              id: 'toggle-terminal-canvas',
              category: 'workspace' as const,
              icon: <MapIcon aria-hidden="true" size={16} />,
              label: tTerminal(
                canvasMode === 'split' ? 'canvas.switchToCanvas' : 'canvas.switchToSplit'
              ),
              keywords: [
                'terminal',
                'layout',
                'split',
                'infinite canvas',
                '终端',
                '布局',
                '分屏',
                '无限画布'
              ],
              execute: () => {
                // Saving the recent command can outlive the connected workspace.
                const canvas = useTerminalCanvasStore.getState()
                if (
                  canvas.scope !== activeProjectId ||
                  useProjectStore.getState().activeProjectId !== activeProjectId
                ) {
                  void logFrontendError({
                    level: 'warn',
                    source: 'CommandPalette:canvas',
                    message: 'Skipped terminal layout switch after workspace changed'
                  })
                  return
                }
                canvas.setMode(canvasMode === 'split' ? 'canvas' : 'split')
              }
            }
          ]
        : []),
      {
        id: 'toggle-floating-terminal',
        category: 'workspace' as const,
        icon: <PanelBottom aria-hidden="true" size={16} />,
        label: t('commandPalette.floatingTerminal', 'Toggle Quick Terminal Drawer'),
        description: t(
          'commandPalette.floatingTerminalDescription',
          'Open or collapse the floating quick terminal overlay'
        ),
        keywords: ['floating', 'drawer', 'quick', 'terminal', 'overlay', 'scratch'],
        shortcut: getShortcutLabel?.('toggleFloatingTerminal'),
        execute: () => useFloatingTerminalDrawerStore.getState().toggle()
      },
      ...(onShowAgentLauncher
        ? [
            {
              id: 'show-agent-launcher',
              category: 'workspace' as const,
              icon: <Bot aria-hidden="true" size={16} />,
              label: t('commandPalette.agentLauncher'),
              description: t('commandPalette.agentLauncherDescription'),
              keywords: ['agent', 'ai', 'claude', 'codex', 'prompt', 'launcher'],
              shortcut: getShortcutLabel?.('agentLauncher'),
              execute: onShowAgentLauncher
            }
          ]
        : []),
      ...(onLaunchAgent
        ? [
            {
              id: 'launch-agent',
              category: 'workspace' as const,
              icon: <Bot aria-hidden="true" size={16} />,
              label: t('commandPalette.launchAgent'),
              description: t('commandPalette.launchAgentDescription'),
              keywords: ['agent', 'ai', 'claude', 'codex', 'gemini', 'cursor', 'opencode', 'cli'],
              shortcut: getShortcutLabel?.('launchAgent'),
              execute: onLaunchAgent
            }
          ]
        : []),
      ...(onNewBrowserTab
        ? [
            {
              id: 'new-browser-tab',
              category: 'workspace' as const,
              icon: <Globe aria-hidden="true" size={16} />,
              label: t('commandPalette.newBrowserTab'),
              description: t('commandPalette.newBrowserTabDescription'),
              keywords: ['web', 'url', 'workspace'],
              shortcut: getShortcutLabel?.('newBrowserTab'),
              execute: onNewBrowserTab
            }
          ]
        : []),
      ...(onSaveSnapshot
        ? [
            {
              id: 'save-snapshot',
              category: 'workspace' as const,
              icon: <Save aria-hidden="true" size={16} />,
              label: t('commandPalette.saveSnapshot'),
              description: t('commandPalette.saveSnapshotDescription'),
              keywords: ['snapshot', 'checkpoint', 'layout', 'save'],
              shortcut: getShortcutLabel?.('saveSnapshot'),
              execute: onSaveSnapshot
            }
          ]
        : []),
      ...(onOpenProjectSettings
        ? [
            {
              id: 'open-project-settings',
              category: 'navigation' as const,
              icon: <Settings aria-hidden="true" size={16} />,
              label: t('commandPalette.projectSettings'),
              description: t('commandPalette.projectSettingsDescription'),
              keywords: ['settings', 'project', 'configure', 'config'],
              shortcut: getShortcutLabel?.('openProjectSettings'),
              execute: onOpenProjectSettings
            }
          ]
        : []),
      ...(onOpenAppPreferences
        ? [
            {
              id: 'open-app-preferences',
              category: 'navigation' as const,
              icon: <SlidersHorizontal aria-hidden="true" size={16} />,
              label: t('commandPalette.appPreferences'),
              description: t('commandPalette.appPreferencesDescription'),
              keywords: ['preferences', 'prefs', 'settings', 'app', 'global'],
              shortcut: getShortcutLabel?.('openAppPreferences'),
              execute: onOpenAppPreferences
            }
          ]
        : []),
      {
        id: 'open-ai-channels',
        category: 'navigation' as const,
        icon: <BrainCircuit aria-hidden="true" size={16} />,
        label: t('activityRail.aiChannels'),
        description: t('shortcuts.items.aiChannels.description'),
        keywords: ['ai', 'channels', 'provider', 'model', 'fallback'],
        shortcut: getShortcutLabel?.('openAiChannels'),
        execute: () => navigateToPath('/ai-channels')
      },
      {
        id: 'open-quick-terminals',
        category: 'navigation' as const,
        icon: <Terminal aria-hidden="true" size={16} />,
        label: t('commandPalette.quickTerminals'),
        description: t('commandPalette.quickTerminalsDescription'),
        keywords: ['quick', 'terminal', 'shell', 'folder', '快捷终端'],
        shortcut: getShortcutLabel?.('openQuickTerminals'),
        execute: () => navigateToPath('/quick-terminals')
      },
      {
        id: 'open-terminal-board',
        category: 'navigation' as const,
        icon: <SquareTerminal aria-hidden="true" size={16} />,
        label: t('commandPalette.terminalBoard'),
        description: t('commandPalette.terminalBoardDescription'),
        keywords: ['terminal', 'board', 'pty', 'group', 'project'],
        shortcut: getShortcutLabel?.('openTerminalBoard'),
        execute: () => navigateToPath('/terminals')
      },
      {
        id: 'open-plugins',
        category: 'navigation' as const,
        icon: <Puzzle aria-hidden="true" size={16} />,
        label: tPlugins('manager.title'),
        keywords: ['plugins', 'extensions'],
        shortcut: getShortcutLabel?.('openPlugins'),
        execute: () => navigateToPath('/plugins')
      },
      ...(isTauriContext() && pluginsConnected
        ? plugins
            .filter((plugin) => plugin.state === 'active' && plugin.generation)
            .flatMap((plugin) =>
              plugin.manifest.contributes.commands.map((command) => ({
                id: `plugin:${plugin.id}:${command.id}`,
                category: 'tools' as const,
                icon: <Puzzle aria-hidden="true" size={16} />,
                label: command.title,
                description: command.description ?? plugin.manifest.name,
                keywords: ['plugin', plugin.id, plugin.manifest.name, command.id],
                execute: () => {
                  void executePluginCommand(plugin.id, command.id)
                }
              }))
            )
        : []),
      ...(isTauriContext() && pluginsConnected
        ? plugins
            .filter((plugin) => plugin.state === 'active' && plugin.desiredEnabled)
            .flatMap((plugin) =>
              plugin.manifest.contributes.views.map((view) => {
                const Icon = getPluginViewIcon(view.icon)
                return {
                  id: `plugin-view:${plugin.id}:${view.id}`,
                  category: 'navigation' as const,
                  icon: <Icon aria-hidden="true" size={16} />,
                  label: `${plugin.manifest.name}: ${view.title}`,
                  description: plugin.manifest.name,
                  keywords: ['plugin', 'view', plugin.id, view.id, view.title],
                  execute: () =>
                    navigateToPath(
                      `/plugins/${encodeURIComponent(plugin.id)}/views/${encodeURIComponent(view.id)}`
                    )
                }
              })
            )
        : []),
      ...projects.map((project, index) => ({
        id: `project-${project.id}`,
        category: 'projects' as const,
        icon: (
          <Layers aria-hidden="true" size={16} className={getColorClasses(project.color).text} />
        ),
        label: project.name,
        description: project.path ?? t('commandPalette.switchProject'),
        keywords: ['project', 'switch', project.name, project.path].filter(
          (keyword): keyword is string => Boolean(keyword)
        ),
        shortcut: index < 9 ? getProjectShortcutLabel?.(index) : undefined,
        execute: () => onSwitchProject(project.id),
        projectColor: project.color
      })),
      ...(onOpenCommandHistory
        ? [
            {
              id: 'open-command-history',
              category: 'tools' as const,
              icon: <History aria-hidden="true" size={16} />,
              label: t('commandPalette.commandHistory'),
              description: t('commandPalette.commandHistoryDescription'),
              keywords: ['history', 'recent', 'terminal', 'commands', 'shell'],
              shortcut: getShortcutLabel?.('commandHistory'),
              execute: onOpenCommandHistory
            }
          ]
        : []),
      ...(onToggleCliSessionPanel
        ? [
            {
              id: 'toggle-cli-session-panel',
              category: 'workspace' as const,
              icon: <History aria-hidden="true" size={16} />,
              label: t('commandPalette.toggleCliSessions'),
              description: t('commandPalette.toggleCliSessionsDescription'),
              keywords: ['cli', 'session', 'vault', 'resume', 'claude', 'codex', 'history'],
              shortcut: getShortcutLabel?.('toggleCliSessionPanel'),
              execute: onToggleCliSessionPanel
            }
          ]
        : []),
      ...(onOpenThemePicker
        ? [
            {
              id: 'change-color-theme',
              category: 'tools' as const,
              icon: <Palette aria-hidden="true" size={16} />,
              label: t('commandPalette.colorTheme'),
              description: t('commandPalette.colorThemeDescription'),
              keywords: ['theme', 'color', 'appearance', 'palette', 'dark', 'dracula', 'nord'],
              shortcut: getShortcutLabel?.('colorThemePicker'),
              execute: onOpenThemePicker
            }
          ]
        : []),
      ...(onOpenShortcutMenu
        ? [
            {
              id: 'open-shortcut-menu',
              category: 'tools' as const,
              icon: <Keyboard aria-hidden="true" size={16} />,
              label: t('commandPalette.shortcutMenu'),
              description: t('commandPalette.shortcutMenuDescription'),
              keywords: ['keyboard', 'shortcuts', 'hotkeys', 'keys'],
              shortcut: getShortcutLabel?.('openShortcutMenu'),
              execute: onOpenShortcutMenu
            }
          ]
        : []),
      ...(isTauriContext() && onSSHConnect && sshProfiles
        ? sshProfiles.map((profile) => ({
            id: `ssh-${profile.id}`,
            category: 'tools' as const,
            icon: <Monitor aria-hidden="true" size={16} />,
            label: t('commandPalette.sshLabel', { name: profile.name }),
            description: t('commandPalette.sshDescription', {
              username: profile.username,
              host: profile.host
            }),
            keywords: ['ssh', 'remote', 'connect', profile.name, profile.host, profile.username],
            execute: () => onSSHConnect(profile.id)
          }))
        : []),
      {
        id: 'open-worktree-ports',
        category: 'tools' as const,
        icon: <Network aria-hidden="true" size={16} />,
        label: t('commandPalette.openWorktreePorts', 'Open Worktree Ports'),
        description: t(
          'commandPalette.openWorktreePortsDescription',
          'Inspect and manage listening localhost ports across worktrees'
        ),
        keywords: ['ports', 'localhost', 'worktree', 'server', 'dev', 'http', 'kill'],
        execute: () =>
          window.dispatchEvent(new CustomEvent(OPEN_PORTS_PANEL_EVENT, { detail: { open: true } }))
      },
      {
        id: 'recover-terminals',
        category: 'tools' as const,
        icon: <LifeBuoy aria-hidden="true" size={16} />,
        label: t('recovery.commandRecover'),
        description: t('recovery.commandRecoverDescription'),
        keywords: ['recover', 'restore', 'reconnect', 'tabs', 'terminal', '恢复', '重连'],
        shortcut: getShortcutLabel?.('recoverTerminals'),
        execute: () => void recoverTerminals()
      },
      {
        id: 'reload-and-recover',
        category: 'tools' as const,
        icon: <RotateCw aria-hidden="true" size={16} />,
        label: t('recovery.commandReload'),
        description: t('recovery.commandReloadDescription'),
        keywords: ['reload', 'refresh', 'restore', 'terminal', '重载', '刷新'],
        shortcut: getShortcutLabel?.('reloadAndRecover'),
        execute: reloadAndRecover
      }
    ],
    [
      projects,
      activeProjectId,
      canvasMode,
      onSwitchProject,
      onAddTerminal,
      onShowAgentLauncher,
      onLaunchAgent,
      onSaveSnapshot,
      onNewBrowserTab,
      onOpenProjectSettings,
      onOpenAppPreferences,
      onOpenCommandHistory,
      onOpenShortcutMenu,
      onOpenThemePicker,
      onToggleCliSessionPanel,
      onSSHConnect,
      sshProfiles,
      getShortcutLabel,
      getProjectShortcutLabel,
      t,
      tPlugins,
      tTerminal,
      plugins,
      pluginsConnected,
      executePluginCommand
    ]
  )

  // Secondary dynamic sections deferred past first paint via requestAnimationFrame
  const openTabCommands: CommandDef[] = useMemo(() => {
    if (!isHydrated) return []
    const items: CommandDef[] = []
    const seen = new Set<string>()
    for (const leaf of getAllLeafPanes(workspaceRoot)) {
      for (const tab of leaf.tabs) {
        if (seen.has(tab.id)) continue
        seen.add(tab.id)

        if (tab.type === 'editor') {
          const filename = pathTail(tab.filePath)
          items.push({
            id: `tab:${tab.id}`,
            category: 'tabs',
            icon: <FileCode2 aria-hidden="true" size={15} />,
            label: filename,
            description: tab.filePath,
            keywords: ['tab', 'editor', 'file', filename, tab.filePath],
            pinnable: false,
            execute: () => {
              const ws = useWorkspaceStore.getState()
              ws.setActivePane(leaf.id)
              ws.setActiveTab(leaf.id, tab.id)
              navigateToPath('/')
            }
          })
        } else if (tab.type === 'browser') {
          const browserTab = browserTabs.get(tab.browserTabId)
          const title = browserTab?.title || browserTab?.url || t('commandPalette.browserFallback')
          items.push({
            id: `tab:${tab.id}`,
            category: 'tabs',
            icon: <Globe aria-hidden="true" size={15} />,
            label: title,
            description: browserTab?.url ?? t('commandPalette.builtInBrowser'),
            keywords: ['tab', 'browser', 'web', title, browserTab?.url ?? ''].filter(Boolean),
            pinnable: false,
            execute: () => {
              const ws = useWorkspaceStore.getState()
              ws.setActivePane(leaf.id)
              ws.setActiveTab(leaf.id, tab.id)
              navigateToPath('/')
            }
          })
        } else if (tab.type === 'agent-chat') {
          const convId = tab.conversationId
          const summary = convId ? conversationSummaries[convId] : undefined
          const title =
            summary?.title ||
            (convId
              ? t('commandPalette.chatIdFallback', { id: convId.slice(0, 8) })
              : t('commandPalette.agentChatFallback'))
          items.push({
            id: `tab:${tab.id}`,
            category: 'tabs',
            icon: <MessageSquare aria-hidden="true" size={15} />,
            label: title,
            description: t('commandPalette.agentChatTabDescription'),
            keywords: ['tab', 'chat', 'agent', 'conversation', title],
            pinnable: false,
            execute: () => {
              const ws = useWorkspaceStore.getState()
              ws.setActivePane(leaf.id)
              ws.setActiveTab(leaf.id, tab.id)
              if (convId) {
                navigateToPath(`/c/${encodeURIComponent(convId)}`)
              } else {
                navigateToPath('/')
              }
            }
          })
        } else if (tab.type === 'git' || tab.type === 'git-history') {
          const folder = pathTail(tab.cwd)
          items.push({
            id: `tab:${tab.id}`,
            category: 'tabs',
            icon: <GitBranch aria-hidden="true" size={15} />,
            label:
              tab.type === 'git-history'
                ? t('commandPalette.gitHistoryTab', { folder })
                : t('commandPalette.gitTab', { folder }),
            description: tab.cwd,
            keywords: ['tab', 'git', 'diff', 'history', folder, tab.cwd],
            pinnable: false,
            execute: () => {
              const ws = useWorkspaceStore.getState()
              ws.setActivePane(leaf.id)
              ws.setActiveTab(leaf.id, tab.id)
              navigateToPath('/')
            }
          })
        }
      }
    }
    return items
  }, [browserTabs, conversationSummaries, isHydrated, t, workspaceRoot])

  const worktreeCommands: CommandDef[] = useMemo(() => {
    if (!isHydrated) return []
    const items: CommandDef[] = []
    for (const project of projects) {
      for (const worktree of project.worktrees ?? []) {
        items.push({
          id: `worktree:${project.id}:${worktree.id}`,
          category: 'worktrees',
          icon: <GitBranch aria-hidden="true" size={15} />,
          label: worktree.name,
          description: `${project.name} · ${worktree.branch}`,
          keywords: ['worktree', 'branch', worktree.name, worktree.branch, project.name],
          pinnable: false,
          execute: () => {
            onSwitchProject(project.id)
            useProjectStore.getState().setActiveWorktree(project.id, worktree.id)
            navigateToPath('/')
          }
        })
      }
    }
    return items
  }, [isHydrated, onSwitchProject, projects])

  const settingsDeepLinkCommands: CommandDef[] = useMemo(() => {
    if (!isHydrated) return []
    return SETTINGS_DEEP_LINKS.map((link) => ({
      id: link.id,
      category: 'settings' as const,
      icon: <SlidersHorizontal aria-hidden="true" size={15} />,
      label: t(link.labelKey),
      description: t(link.descriptionKey),
      keywords: [...link.keywords],
      pinnable: false,
      execute: () => navigateToPath(`/preferences?section=${encodeURIComponent(link.section)}`)
    }))
  }, [isHydrated, t])

  const quickActionCommands: CommandDef[] = useMemo(() => {
    if (!pastedUrl) return []
    return [
      {
        id: 'quick:open-url-browser',
        category: 'quickActions',
        icon: <Globe aria-hidden="true" size={15} />,
        label: t('commandPalette.openInBrowser', 'Open in Built-in Browser'),
        description: pastedUrl,
        keywords: ['url', 'open', 'browser', pastedUrl],
        pinnable: false,
        alwaysMatch: true,
        execute: () => {
          void openTerminalUrlInDedicatedBrowser(pastedUrl)
        }
      }
    ]
  }, [pastedUrl, t])

  const memoryCommands: CommandDef[] = useMemo(() => {
    if (memoryHits.length === 0) return []
    return memoryHits.map((hit) => {
      const snippet = hit.text.replace(/\s+/g, ' ').trim().slice(0, 120)
      const repoName = pathTail(hit.projectRoot || hit.source.filePath)
      return {
        id: `memory:${hit.messageKey}`,
        category: 'memory' as const,
        icon: <Search aria-hidden="true" size={15} />,
        label: hit.sessionTitle || `${hit.vendor} · ${repoName}`,
        description: `${repoName} · ${snippet}`,
        keywords: ['memory', 'fts', hit.vendor, repoName],
        pinnable: false,
        alwaysMatch: true,
        execute: () => {
          if (onSelectMemoryHit) {
            onSelectMemoryHit(hit)
            return
          }
          const matchedProject = projects.find(
            (project) =>
              project.path &&
              hit.projectRoot &&
              (hit.projectRoot === project.path || hit.projectRoot.startsWith(`${project.path}/`))
          )
          if (matchedProject) {
            onSwitchProject(matchedProject.id)
          }
          onToggleCliSessionPanel?.()
        }
      }
    })
  }, [memoryHits, onSelectMemoryHit, onSwitchProject, onToggleCliSessionPanel, projects])

  const targetGitProject = useMemo(() => {
    const active = projects.find((project) => project.id === activeProjectId && project.isGitRepo)
    if (active) return active
    return projects.find((project) => project.isGitRepo) ?? null
  }, [activeProjectId, projects])

  const baseCommands = useMemo(
    () => [
      ...quickActionCommands,
      ...terminalCommands,
      ...coreCommands,
      ...worktreeCommands,
      ...openTabCommands,
      ...settingsDeepLinkCommands,
      ...memoryCommands
    ],
    [
      coreCommands,
      memoryCommands,
      openTabCommands,
      quickActionCommands,
      settingsDeepLinkCommands,
      terminalCommands,
      worktreeCommands
    ]
  )

  const trimmedQuery = query.trim()

  const rankedSections = useMemo(() => {
    const sections = rankSectionsByQuality(baseCommands, trimmedQuery, getCategoryLabel)

    // Fallback: "Create worktree <query>" when searching, not a URL, and no worktree matched.
    if (trimmedQuery.length > 0 && !pastedUrl && targetGitProject) {
      const hasWorktreeMatch = sections.some((section) => section.category === 'worktrees')
      if (!hasWorktreeMatch) {
        const fallbackCmd: CommandDef = {
          id: `fallback:create-worktree:${trimmedQuery}`,
          category: 'worktrees',
          icon: <Plus aria-hidden="true" size={15} />,
          label: t('commandPalette.createWorktreeFallback', { name: trimmedQuery }),
          description: targetGitProject.name,
          keywords: ['worktree', 'create', 'branch', trimmedQuery],
          pinnable: false,
          alwaysMatch: true,
          execute: () => {
            if (onCreateWorktree) {
              onCreateWorktree(trimmedQuery, targetGitProject.id)
            } else {
              dispatchWorktreeEvent(WORKTREE_EVENTS.OPEN_CREATE_MODAL, {
                projectId: targetGitProject.id,
                initialName: trimmedQuery
              })
            }
          }
        }
        sections.push({
          category: 'worktrees',
          heading: getCategoryLabel('worktrees'),
          qualityClass: 'fuzzy',
          qualityRank: QUALITY_RANK.fuzzy,
          topScore: 1,
          commands: [fallbackCmd]
        })
      }
    }

    return sections
  }, [
    baseCommands,
    getCategoryLabel,
    onCreateWorktree,
    pastedUrl,
    t,
    targetGitProject,
    trimmedQuery
  ])

  const { pinnedCommands, recentCommands } = useMemo(() => {
    const commandById = new Map(coreCommands.map((cmd) => [cmd.id, cmd]))

    const pinned: CommandDef[] = []
    for (const id of pinnedCommandIds) {
      const cmd = commandById.get(id)
      if (cmd) pinned.push(cmd)
    }

    const recent: CommandDef[] = []
    const recentIds = new Set(recentCommandIds)
    for (const cmd of coreCommands) {
      if (recentIds.has(cmd.id)) recent.push(cmd)
    }
    recent.sort((a, b) => recentCommandIds.indexOf(a.id) - recentCommandIds.indexOf(b.id))

    return { pinnedCommands: pinned, recentCommands: recent }
  }, [coreCommands, pinnedCommandIds, recentCommandIds])

  const pinnedIdSet = useMemo(() => new Set(pinnedCommandIds), [pinnedCommandIds])

  // Flat list of rendered items in exact display order for Mod+1..9 quick select.
  const visibleOrderedItems = useMemo(() => {
    const list: Array<{ renderKey: string; cmd: CommandDef }> = []
    if (trimmedQuery === '') {
      for (const cmd of pinnedCommands) {
        list.push({ renderKey: `pinned:${cmd.id}`, cmd })
      }
      for (const cmd of recentCommands) {
        list.push({ renderKey: `recent:${cmd.id}`, cmd })
      }
    }
    for (const section of rankedSections) {
      for (const cmd of section.commands) {
        list.push({ renderKey: cmd.id, cmd })
      }
    }
    return list
  }, [pinnedCommands, rankedSections, recentCommands, trimmedQuery])

  const quickIndexByKey = useMemo(() => {
    const map = new Map<string, number>()
    for (let idx = 0; idx < Math.min(9, visibleOrderedItems.length); idx += 1) {
      map.set(visibleOrderedItems[idx].renderKey, idx + 1)
    }
    return map
  }, [visibleOrderedItems])

  const executeCommand = useCallback(
    async (cmd: CommandDef) => {
      if (!isOpen) return
      if (cmd.pinnable !== false) {
        try {
          await saveRecentCommand(cmd.id)
        } catch (error) {
          console.warn('Failed to save recent command', error)
        }
      }

      onClose()
      cmd.execute()
    },
    [isOpen, onClose, saveRecentCommand]
  )

  const togglePin = useCallback(
    async (commandId: string) => {
      try {
        await togglePinnedCommand(commandId)
      } catch (error) {
        console.warn('Failed to toggle pinned command', error)
      }
    },
    [togglePinnedCommand]
  )

  // Handle Escape and Mod+1..9 quick select in capture phase.
  useEffect(() => {
    if (!isOpen) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        return
      }

      if (isPlatformModifier(e) && !e.shiftKey && !e.altKey && e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1
        const target = visibleOrderedItems[idx]
        if (target) {
          e.preventDefault()
          e.stopPropagation()
          void executeCommand(target.cmd)
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [executeCommand, isOpen, onClose, visibleOrderedItems])

  const renderCommandItem = (cmd: CommandDef, keyPrefix?: string): React.JSX.Element => {
    const renderKey = keyPrefix ? `${keyPrefix}:${cmd.id}` : cmd.id
    const isPinned = pinnedIdSet.has(cmd.id)
    const quickIndex = quickIndexByKey.get(renderKey)
    const canPin = cmd.pinnable !== false

    return (
      <CommandItem
        key={renderKey}
        value={
          keyPrefix
            ? `${keyPrefix}:${getSearchableValue(cmd, getCategoryLabel(cmd.category))}`
            : getSearchableValue(cmd, getCategoryLabel(cmd.category))
        }
        onSelect={() => void executeCommand(cmd)}
        className="group flex cursor-pointer items-center justify-between gap-3 rounded-md px-2.5 py-1.5 data-[selected='true']:bg-background data-[selected=true]:text-foreground"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={cn(
              'relative flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-secondary/70 text-muted-foreground group-data-[selected=true]:text-foreground',
              cmd.projectColor && getColorClasses(cmd.projectColor).bg
            )}
          >
            {cmd.icon}
            {cmd.statusTone && (
              <span
                className={cn(
                  'absolute -bottom-0.5 -right-0.5 size-2 rounded-full ring-2 ring-popover',
                  STATUS_DOT_CLASS[cmd.statusTone]
                )}
                aria-hidden="true"
              />
            )}
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="flex items-center gap-1.5 truncate text-sm font-medium leading-5">
              <span className="truncate">{cmd.label}</span>
              {cmd.hasAttention && (
                <span
                  className="inline-flex shrink-0 items-center gap-0.5 rounded bg-warning/20 px-1 py-px text-3xs font-medium text-warning"
                  data-testid={`attention-badge-${cmd.id}`}
                >
                  <Bell size={10} aria-hidden="true" />
                  {t('commandPalette.needsYou')}
                </span>
              )}
            </span>
            {cmd.description && (
              <span className="truncate text-xs leading-4 text-muted-foreground">
                {cmd.description}
              </span>
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {quickIndex !== undefined && (
            <kbd
              data-quick-index={quickIndex}
              title={isMac ? `⌘${quickIndex}` : `Ctrl+${quickIndex}`}
              className="rounded-sm border border-border/70 bg-secondary/40 px-1 py-px font-mono text-3xs text-muted-foreground"
            >
              {isMac ? `⌘${quickIndex}` : `^${quickIndex}`}
            </kbd>
          )}
          {cmd.shortcut && (
            <CommandShortcut className="rounded-sm border border-border/80 bg-secondary/50 px-1.5 py-0.5 font-mono text-3xs tracking-normal text-muted-foreground">
              {cmd.shortcut}
            </CommandShortcut>
          )}
          {canPin && (
            <button
              type="button"
              aria-label={t('commandPalette.pinCommand', {
                action: isPinned ? t('commandPalette.unpin') : t('commandPalette.pin'),
                label: cmd.label
              })}
              aria-pressed={isPinned}
              title={isPinned ? t('commandPalette.unpin') : t('commandPalette.pin')}
              onMouseDown={(e) => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                void togglePin(cmd.id)
              }}
              className={cn(
                'flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-secondary hover:text-foreground group-data-[selected=true]:text-foreground',
                isPinned
                  ? 'text-foreground opacity-100'
                  : 'opacity-0 group-data-[selected=true]:opacity-100 group-hover:opacity-100'
              )}
            >
              <Pin aria-hidden="true" size={13} className={cn(isPinned && 'fill-current')} />
            </button>
          )}
        </div>
      </CommandItem>
    )
  }

  const hasResults = visibleOrderedItems.length > 0

  if (!isRendered) {
    return <></>
  }

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: isOpen ? 1 : 0 }}
      transition={{ duration: reducedMotion ? 0 : 0.15 }}
      data-lingering={!isOpen ? 'true' : undefined}
      className={cn(
        'fixed inset-0 z-[60] flex flex-col items-center bg-black/60 pt-[7vh]',
        !isOpen && 'pointer-events-none'
      )}
      onClick={() => {
        if (isOpen) onClose()
      }}
    >
      <motion.div
        initial={{ opacity: 0, y: reducedMotion ? 0 : -6 }}
        animate={{ opacity: isOpen ? 1 : 0, y: isOpen ? 0 : reducedMotion ? 0 : -6 }}
        transition={{ duration: reducedMotion ? 0 : 0.15 }}
        className="w-full max-w-[100vw] overflow-hidden rounded-lg border border-border/70 bg-popover ring-1 ring-border/70 shadow-2xl md:max-w-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <Command
          className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-3xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wider [&_[cmdk-group-heading]]:text-muted-foreground"
          shouldFilter={false}
        >
          <CommandInput
            ref={inputRef}
            placeholder={t('commandPalette.searchPlaceholder')}
            value={query}
            onValueChange={setQuery}
            className="h-9 py-1.5 text-sm"
          />
          <CommandList className="max-h-[52vh] px-1 py-1">
            {!hasResults && !memoryLoading && (
              <CommandEmpty>{t('commandPalette.empty')}</CommandEmpty>
            )}

            {pinnedCommands.length > 0 && trimmedQuery === '' && (
              <CommandGroup heading={t('commandPalette.pinned')}>
                {pinnedCommands.map((cmd) => renderCommandItem(cmd, 'pinned'))}
              </CommandGroup>
            )}

            {recentCommands.length > 0 && trimmedQuery === '' && (
              <CommandGroup heading={t('commandPalette.recent')}>
                {recentCommands.map((cmd) => renderCommandItem(cmd, 'recent'))}
              </CommandGroup>
            )}

            {rankedSections.map((section) => (
              <CommandGroup
                key={section.category}
                heading={section.heading}
                data-quality-class={section.qualityClass}
              >
                {section.commands.map((cmd) => renderCommandItem(cmd))}
              </CommandGroup>
            ))}

            {!isHydrated && (
              <div
                data-testid="command-palette-skeleton"
                className="flex items-center gap-2 px-3 py-2 text-2xs text-muted-foreground"
                aria-hidden="true"
              >
                <span className="h-3 w-3 animate-pulse rounded bg-secondary" />
                <span className="h-2.5 w-28 animate-pulse rounded bg-secondary" />
              </div>
            )}

            {memoryLoading && (
              <div
                data-testid="command-palette-memory-loading"
                className="flex items-center gap-2 px-3 py-2 text-2xs text-muted-foreground"
              >
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                <span>{t('commandPalette.searchingMemory')}</span>
              </div>
            )}
          </CommandList>

          <div className="label-group flex items-center justify-end gap-3 border-t border-border/70 bg-secondary/20 px-3 py-1.5 text-muted-foreground">
            <span className="flex items-center gap-3">
              <span className="flex items-center">
                <kbd className="mr-1 rounded-sm border border-border/80 bg-secondary/50 px-1 py-px font-mono text-3xs tabular-nums text-foreground/80">
                  ↑↓
                </kbd>
                {t('commandPalette.navigate')}
              </span>
              <span className="flex items-center">
                <kbd className="mr-1 rounded-sm border border-border/80 bg-secondary/50 px-1 py-px font-mono text-3xs tabular-nums text-foreground/80">
                  ↵
                </kbd>
                {t('commandPalette.select')}
              </span>
              <span className="flex items-center">
                <kbd className="mr-1 rounded-sm border border-border/80 bg-secondary/50 px-1 py-px font-mono text-3xs tabular-nums text-foreground/80">
                  {isMac ? '⌘1–9' : '^1–9'}
                </kbd>
                {t('commandPalette.quick', 'Quick')}
              </span>
              <span className="flex items-center">
                <kbd className="mr-1 rounded-sm border border-border/80 bg-secondary/50 px-1 py-px font-mono text-3xs tabular-nums text-foreground/80">
                  Esc
                </kbd>
                {t('commandPalette.close')}
              </span>
            </span>
          </div>
        </Command>
      </motion.div>
    </motion.div>
  )
}
