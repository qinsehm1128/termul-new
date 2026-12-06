import {
  AlertTriangle,
  Check,
  Download,
  FileQuestion,
  Folder,
  LifeBuoy,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Server
} from 'lucide-react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useShallow } from 'zustand/shallow'
import { ContextBarSettingsPopover } from '@/components/ContextBarSettingsPopover'
import { GitBranchPicker } from '@/components/GitBranchPicker'
import { RemoteAccessPopover } from '@/components/RemoteAccessPopover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { OPEN_PORTS_PANEL_EVENT } from '@/components/workspace/WorktreePortsPanel'
import { PluginStatusItems } from '@/features/plugins/PluginStatusItems'
import { formatPath, useHomeDirectory } from '@/hooks/use-cwd'
import { useTerminalRecovery } from '@/hooks/use-terminal-recovery'
import { clipboardApi } from '@/lib/api'
import { getColorClasses } from '@/lib/colors'
import { navigateToPath } from '@/lib/router-navigate'
import { presentPendingUpdate, translateUpdateCopy } from '@/lib/updater-status'
import { cn } from '@/lib/utils'
import {
  useShowExitCode,
  useShowGitBranch,
  useShowGitStatus,
  useShowWorkingDirectory
} from '@/stores/context-bar-settings-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { usePendingUpdatePlan, useUpdateDownloaded, useUpdateVersion } from '@/stores/updater-store'
import type { Project } from '@/types/project'

export const OPEN_GIT_CHANGES_EVENT = 'se:open-git-changes'

interface StatusBarProps {
  project: Project | undefined
}

const interactivePillClass =
  'flex h-5 cursor-pointer items-center gap-1 rounded-sm px-1.5 text-status-bar-foreground transition-[color,background-color] duration-150 ease-[var(--ease-out)] hover:bg-foreground/[0.045] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'

export function StatusBar({ project }: StatusBarProps): React.JSX.Element {
  const { t } = useTranslation('shell')
  const projectColor = project ? getColorClasses(project.color) : null
  const activeTerminal = useTerminalStore(
    useShallow((state) => {
      const candidate = state.terminals?.find((terminal) => terminal.id === state.activeTerminalId)
      return {
        cwd: candidate?.cwd,
        gitBranch: candidate?.gitBranch,
        gitStatus: candidate?.gitStatus,
        lastExitCode: candidate?.lastExitCode
      }
    })
  )
  const homeDir = useHomeDirectory()
  const { recover, recovering } = useTerminalRecovery()

  // Context bar visibility settings
  const showGitBranch = useShowGitBranch()
  const showGitStatus = useShowGitStatus()
  const showWorkingDirectory = useShowWorkingDirectory()
  const showExitCode = useShowExitCode()

  // Updater state
  const updateDownloaded = useUpdateDownloaded()
  const updateVersion = useUpdateVersion()
  const pendingUpdatePlan = usePendingUpdatePlan()
  const pendingUpdate = presentPendingUpdate(pendingUpdatePlan, translateUpdateCopy)

  // Display terminal CWD if available, otherwise fall back to project path
  const displayPath = activeTerminal.cwd || project?.path
  const formattedPath = displayPath ? formatPath(displayPath, homeDir) : undefined

  // Display terminal git branch if available, otherwise fall back to project gitBranch
  const gitBranch = activeTerminal.gitBranch ?? project?.gitBranch

  // Git status from active terminal
  const gitStatus = activeTerminal.gitStatus

  // Last command exit code from active terminal
  const lastExitCode = activeTerminal.lastExitCode

  const handleCopyCwd = useCallback(() => {
    if (!displayPath) return
    void clipboardApi.writeText(displayPath).then(() => {
      toast.success(t('statusBar.pathCopied', { defaultValue: 'Path copied' }))
    })
  }, [displayPath, t])

  const handleOpenGitChanges = useCallback(() => {
    window.dispatchEvent(new CustomEvent(OPEN_GIT_CHANGES_EVENT))
  }, [])

  const handleOpenPortsPanel = useCallback(() => {
    window.dispatchEvent(new CustomEvent(OPEN_PORTS_PANEL_EVENT, { detail: { open: true } }))
  }, [])

  const handleOpenUpdates = useCallback(() => {
    navigateToPath('/preferences?section=updates')
  }, [])

  return (
    <div className="relative z-50 flex h-6 flex-shrink-0 select-none items-center border-t border-border bg-status-bar px-1.5 font-sans text-2xs text-status-bar-foreground shadow-[inset_0_1px_0_hsl(var(--foreground)/0.018)]">
      {/* Left side */}
      <div className="flex min-w-0 items-center gap-1">
        {project && (
          <>
            <StatusItem
              icon={
                <span className="flex items-center gap-1.5">
                  <span
                    className={cn('size-1.5 rounded-[1px]', projectColor?.bg)}
                    data-project-color={project.color}
                    aria-hidden="true"
                  />
                  <Server size={14} />
                </span>
              }
            >
              {project.name.toLowerCase().replace(/\s+/g, '-')}
            </StatusItem>

            {showGitBranch && displayPath && (
              <GitBranchPicker
                repoPath={displayPath}
                currentBranch={gitBranch}
                projectId={project.id}
                ahead={gitStatus?.ahead}
                behind={gitStatus?.behind}
              />
            )}

            {showGitStatus && gitStatus?.hasChanges && (
              <GitStatusIndicator
                modified={gitStatus.modified}
                staged={gitStatus.staged}
                untracked={gitStatus.untracked}
                onClick={handleOpenGitChanges}
              />
            )}

            {showWorkingDirectory && formattedPath && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={handleCopyCwd}
                    className={cn(interactivePillClass, 'opacity-85')}
                    aria-label={t('statusBar.copyWorkingDirectory', {
                      defaultValue: 'Copy working directory'
                    })}
                  >
                    <Folder size={14} className="mr-0.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{formattedPath}</span>
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-md break-all">
                  {displayPath}
                </TooltipContent>
              </Tooltip>
            )}
          </>
        )}
      </div>

      <div className="flex min-w-0 flex-1 justify-end overflow-hidden">
        <div className="min-w-0 max-w-[30vw] overflow-hidden">
          <PluginStatusItems projectId={project?.id} />
        </div>
      </div>

      {/* Built-in controls never shrink to make room for plugin status items. */}
      <div className="flex shrink-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={handleOpenPortsPanel}
              aria-label={t('statusBar.ports', { defaultValue: 'Worktree Ports' })}
              data-testid="status-bar-ports-button"
              className={interactivePillClass}
            >
              <Network size={13} aria-hidden="true" />
              <span>{t('statusBar.portsShort', { defaultValue: 'Ports' })}</span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="top">
            {t('statusBar.portsTooltip', { defaultValue: 'Inspect listening worktree ports' })}
          </TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={t('recovery.button')}
              disabled={recovering}
              onClick={recover}
              className="flex h-5 cursor-pointer items-center rounded-sm px-1.5 text-muted-foreground transition-[color,background-color] duration-150 ease-[var(--ease-out)] hover:bg-foreground/[0.045] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60"
            >
              <LifeBuoy size={14} className={recovering ? 'animate-spin' : undefined} />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-xs">
            {t('recovery.tooltip')}
          </TooltipContent>
        </Tooltip>
        <RemoteAccessPopover />

        {showExitCode && lastExitCode !== null && lastExitCode !== undefined && (
          <Tooltip>
            <TooltipTrigger asChild>
              <div>
                <StatusItem>
                  <span
                    className={cn(
                      'w-2 h-2 rounded-full mr-2',
                      lastExitCode === 0 ? 'bg-success' : 'bg-destructive'
                    )}
                  />
                  <span className="tabular-nums">
                    {t('statusBar.exit', { code: lastExitCode })}
                  </span>
                </StatusItem>
              </div>
            </TooltipTrigger>
            <TooltipContent side="top">
              {lastExitCode === 0
                ? t('statusBar.lastCommandSucceeded')
                : t('statusBar.lastCommandFailed', { code: lastExitCode })}
            </TooltipContent>
          </Tooltip>
        )}

        {pendingUpdate ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <div
                className="flex items-center"
                role="status"
                aria-label={pendingUpdate.label}
                data-update-plan-status={pendingUpdate.status}
              >
                <button
                  type="button"
                  onClick={handleOpenUpdates}
                  aria-label={pendingUpdate.label}
                  className={cn(
                    interactivePillClass,
                    pendingUpdate.tone === 'danger'
                      ? 'text-destructive'
                      : pendingUpdate.tone === 'warning'
                        ? 'text-warning'
                        : pendingUpdate.tone === 'success'
                          ? 'text-success'
                          : 'text-muted-foreground'
                  )}
                >
                  {pendingUpdate.status === 'completed' ? (
                    <Check size={14} aria-hidden="true" />
                  ) : pendingUpdate.status === 'reconciling' ? (
                    <RefreshCw size={14} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <AlertTriangle size={14} aria-hidden="true" />
                  )}
                  <span>{t('statusBar.update', { defaultValue: 'Update' })}</span>
                </button>
              </div>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-sm">
              {pendingUpdate.label}
            </TooltipContent>
          </Tooltip>
        ) : updateDownloaded ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={handleOpenUpdates}
                data-testid="status-bar-update-ready"
                aria-label={t('statusBar.updateReady', { version: updateVersion })}
                className={cn(interactivePillClass, 'text-success')}
              >
                <Download size={14} aria-hidden="true" />
                <span className="tabular-nums">
                  {updateVersion
                    ? `v${updateVersion}`
                    : t('statusBar.update', { defaultValue: 'Update' })}
                </span>
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">
              {t('statusBar.updateReady', { version: updateVersion })}
            </TooltipContent>
          </Tooltip>
        ) : null}

        <ContextBarSettingsPopover />
      </div>
    </div>
  )
}

interface StatusItemProps {
  icon?: React.ReactNode
  children?: React.ReactNode
  className?: string
}

function StatusItem({ icon, children, className }: StatusItemProps): React.JSX.Element {
  return (
    <div className={cn('flex h-5 items-center rounded-sm px-1.5', className)}>
      {icon && <span className="mr-1.5">{icon}</span>}
      {children}
    </div>
  )
}

interface GitStatusIndicatorProps {
  modified: number
  staged: number
  untracked: number
  onClick: () => void
}

function GitStatusIndicator({
  modified,
  staged,
  untracked,
  onClick
}: GitStatusIndicatorProps): React.JSX.Element | null {
  const { t } = useTranslation('shell')
  const items: React.ReactNode[] = []

  if (modified > 0) {
    items.push(
      <Tooltip key="modified">
        <TooltipTrigger asChild>
          <span className="flex items-center tabular-nums text-warning">
            <Pencil size={12} className="mr-0.5" />
            {modified}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">{t('statusBar.modified', { count: modified })}</TooltipContent>
      </Tooltip>
    )
  }

  if (staged > 0) {
    items.push(
      <Tooltip key="staged">
        <TooltipTrigger asChild>
          <span className="flex items-center tabular-nums text-success">
            <Plus size={12} className="mr-0.5" />
            {staged}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">{t('statusBar.staged', { count: staged })}</TooltipContent>
      </Tooltip>
    )
  }

  if (untracked > 0) {
    items.push(
      <Tooltip key="untracked">
        <TooltipTrigger asChild>
          <span className="flex items-center tabular-nums text-muted-foreground">
            <FileQuestion size={12} className="mr-0.5" />
            {untracked}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">{t('statusBar.untracked', { count: untracked })}</TooltipContent>
      </Tooltip>
    )
  }

  if (items.length === 0) return null

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t('statusBar.openGitChanges', { defaultValue: 'Open Git Changes' })}
      className="flex h-5 cursor-pointer items-center gap-2 rounded-sm px-1.5 transition-[color,background-color] duration-150 ease-[var(--ease-out)] hover:bg-foreground/[0.045] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {items}
    </button>
  )
}
