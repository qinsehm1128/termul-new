import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Bot,
  BrainCircuit,
  Globe,
  History,
  Keyboard,
  Layers,
  LifeBuoy,
  Monitor,
  Palette,
  Pin,
  Puzzle,
  RotateCw,
  Save,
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
import { pluginApi } from '@/features/plugins/plugin-api'
import { getPluginViewIcon } from '@/features/plugins/view-icons'
import { usePinnedCommandIds, useTogglePinnedCommand } from '@/hooks/use-pinned-commands'
import { useRecentCommandIds, useSaveRecentCommand } from '@/hooks/use-recent-commands'
import { recoverTerminals, reloadAndRecover } from '@/hooks/use-terminal-recovery'
import { getColorClasses } from '@/lib/colors'
import { logFrontendError } from '@/lib/log-api'
import { navigateToPath } from '@/lib/router-navigate'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { usePluginsStore } from '@/stores/plugins-store'
import type { Project, ProjectColor } from '@/types/project'

type CommandShortcutId =
  | 'newTerminal'
  | 'agentLauncher'
  | 'launchAgent'
  | 'newBrowserTab'
  | 'commandHistory'
  | 'colorThemePicker'
  | 'toggleCliSessionPanel'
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
  sshProfiles?: Array<{ id: string; name: string; host: string; username: string }>
  getShortcutLabel?: (id: CommandShortcutId) => string | undefined
  getProjectShortcutLabel?: (index: number) => string | undefined
}

type CommandCategory = 'workspace' | 'navigation' | 'projects' | 'tools'

const COMMAND_CATEGORY_ORDER: CommandCategory[] = ['projects', 'workspace', 'navigation', 'tools']

interface CommandDef {
  id: string
  category: CommandCategory
  icon: React.ReactNode
  label: string
  description?: string
  keywords?: string[]
  shortcut?: string
  execute: () => void
  projectColor?: ProjectColor
}

function getSearchableValue(cmd: CommandDef, categoryLabel: string): string {
  return [cmd.label, cmd.description, cmd.category, categoryLabel, ...(cmd.keywords ?? [])]
    .filter(Boolean)
    .join(' ')
}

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
  sshProfiles,
  getShortcutLabel,
  getProjectShortcutLabel
}: CommandPaletteProps): React.JSX.Element {
  const { t } = useTranslation('shell')
  const { t: tPlugins } = useTranslation('plugins')
  const plugins = usePluginsStore((state) => state.plugins)
  const pluginsConnected = usePluginsStore((state) => state.connected)
  const reducedMotion = useReducedMotion() ?? false
  const [query, setQuery] = useState('')
  const recentCommandIds = useRecentCommandIds()
  const saveRecentCommand = useSaveRecentCommand()
  const pinnedCommandIds = usePinnedCommandIds()
  const togglePinnedCommand = useTogglePinnedCommand()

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

  const commands: CommandDef[] = useMemo(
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
      plugins,
      pluginsConnected,
      executePluginCommand
    ]
  )

  const { pinnedCommands, recentCommands, commandsByCategory } = useMemo(() => {
    const commandById = new Map(commands.map((cmd) => [cmd.id, cmd]))

    const pinned: CommandDef[] = []
    for (const id of pinnedCommandIds) {
      const cmd = commandById.get(id)
      if (cmd) {
        pinned.push(cmd)
      }
    }

    const recent: CommandDef[] = []
    const recentIds = new Set(recentCommandIds)

    for (const cmd of commands) {
      if (recentIds.has(cmd.id)) {
        recent.push(cmd)
      }
    }

    recent.sort((a, b) => recentCommandIds.indexOf(a.id) - recentCommandIds.indexOf(b.id))

    const grouped = COMMAND_CATEGORY_ORDER.map((category) => ({
      category,
      commands: commands.filter((cmd) => cmd.category === category)
    })).filter((group) => group.commands.length > 0)

    return {
      pinnedCommands: pinned,
      recentCommands: recent,
      commandsByCategory: grouped
    }
  }, [commands, pinnedCommandIds, recentCommandIds])

  const pinnedIdSet = useMemo(() => new Set(pinnedCommandIds), [pinnedCommandIds])

  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (isOpen) {
      setQuery('')
      // Explicitly blur active element first so terminal doesn't hold focus,
      // then focus the command palette input after the overlay renders.
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()
      }
      setTimeout(() => inputRef.current?.focus(), 0)
    }
  }, [isOpen])

  const executeCommand = useCallback(
    async (cmd: CommandDef) => {
      try {
        await saveRecentCommand(cmd.id)
      } catch (error) {
        console.warn('Failed to save recent command', error)
      }

      onClose()
      cmd.execute()
    },
    [saveRecentCommand, onClose]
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

  // Handle Escape key - use capture phase to intercept before cmdk handles it
  useEffect(() => {
    if (!isOpen) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [isOpen, onClose])

  const renderCommandItem = (cmd: CommandDef, keyPrefix?: string): React.JSX.Element => {
    const isPinned = pinnedIdSet.has(cmd.id)
    return (
      <CommandItem
        key={keyPrefix ? `${keyPrefix}:${cmd.id}` : cmd.id}
        value={
          keyPrefix
            ? `${keyPrefix}:${getSearchableValue(
                cmd,
                t(`commandPalette.categories.${cmd.category}`)
              )}`
            : getSearchableValue(cmd, t(`commandPalette.categories.${cmd.category}`))
        }
        onSelect={() => executeCommand(cmd)}
        className="group flex items-center justify-between gap-3 px-2.5 py-1.5 cursor-pointer rounded-md data-[selected='true']:bg-background data-[selected=true]:text-foreground"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={cn(
              'flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-secondary/70 text-muted-foreground group-data-[selected=true]:text-foreground',
              cmd.projectColor && getColorClasses(cmd.projectColor).bg
            )}
          >
            {cmd.icon}
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium leading-5">{cmd.label}</span>
            {cmd.description && (
              <span className="truncate text-xs leading-4 text-muted-foreground">
                {cmd.description}
              </span>
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {cmd.shortcut && (
            <CommandShortcut className="rounded-sm border border-border/80 bg-secondary/50 px-1.5 py-0.5 font-mono text-3xs tracking-normal text-muted-foreground">
              {cmd.shortcut}
            </CommandShortcut>
          )}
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
        </div>
      </CommandItem>
    )
  }

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[60] flex flex-col items-center bg-black/70 pt-[7vh] backdrop-blur-[2px]"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, y: reducedMotion ? 0 : -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: reducedMotion ? 0 : -6 }}
            transition={{ duration: reducedMotion ? 0 : 0.15 }}
            className="w-full max-w-[100vw] overflow-hidden rounded-md border border-border/80 bg-popover shadow-[0_18px_60px_hsl(var(--background)/0.7),inset_0_1px_0_0_hsl(var(--foreground)/0.05)] md:max-w-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <Command
              className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-3xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wider [&_[cmdk-group-heading]]:text-muted-foreground"
              shouldFilter={true}
            >
              <CommandInput
                ref={inputRef}
                placeholder={t('commandPalette.searchPlaceholder')}
                value={query}
                onValueChange={setQuery}
                className="h-9 py-1.5 text-sm"
              />
              <CommandList className="max-h-[52vh] px-1 py-1">
                <CommandEmpty>{t('commandPalette.empty')}</CommandEmpty>

                {pinnedCommands.length > 0 && query === '' && (
                  <CommandGroup heading={t('commandPalette.pinned')}>
                    {pinnedCommands.map((cmd) => renderCommandItem(cmd, 'pinned'))}
                  </CommandGroup>
                )}

                {recentCommands.length > 0 && query === '' && (
                  <CommandGroup heading={t('commandPalette.recent')}>
                    {recentCommands.map((cmd) => renderCommandItem(cmd, 'recent'))}
                  </CommandGroup>
                )}

                {commandsByCategory.map(({ category, commands: categoryCommands }) => (
                  <CommandGroup key={category} heading={t(`commandPalette.categories.${category}`)}>
                    {categoryCommands.map((cmd) => renderCommandItem(cmd))}
                  </CommandGroup>
                ))}
              </CommandList>

              <div className="label-group flex items-center justify-end gap-3 border-t border-border/70 bg-secondary/20 px-3 py-1.5 text-muted-foreground">
                <span className="flex items-center gap-3">
                  <span className="flex items-center">
                    <kbd className="mr-1 rounded-sm border border-border/80 bg-secondary/50 px-1 py-px font-mono text-3xs text-foreground/80">
                      ↑↓
                    </kbd>
                    {t('commandPalette.navigate')}
                  </span>
                  <span className="flex items-center">
                    <kbd className="mr-1 rounded-sm border border-border/80 bg-secondary/50 px-1 py-px font-mono text-3xs text-foreground/80">
                      ↵
                    </kbd>
                    {t('commandPalette.select')}
                  </span>
                  <span className="flex items-center">
                    <kbd className="mr-1 rounded-sm border border-border/80 bg-secondary/50 px-1 py-px font-mono text-3xs text-foreground/80">
                      Esc
                    </kbd>
                    {t('commandPalette.close')}
                  </span>
                </span>
              </div>
            </Command>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
