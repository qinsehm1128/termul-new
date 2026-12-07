import {
  Activity,
  ExternalLink,
  Globe,
  Network,
  RefreshCw,
  SquareTerminal,
  Trash2
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { useDeferredBusy } from '@/hooks/use-deferred-busy'
import { openerApi } from '@/lib/api'
import { openTerminalUrlInDedicatedBrowser } from '@/lib/browser/terminal-url-navigation'
import { requestConfirm } from '@/lib/in-app-confirm'
import { cn } from '@/lib/utils'
import { type ListeningPort, type PortProbeResult, worktreeOpsApi } from '@/lib/worktree-ops-api'
import { useProjectStore } from '@/stores/project-store'

export const OPEN_PORTS_PANEL_EVENT = 'se:open-ports-panel'

export interface WorktreePortsPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

function labelForPath(path: string | undefined, fallback: string): string {
  if (!path) return fallback
  const trimmed = path.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/**
 * Compact worktree localhost ports drawer (P1-1):
 * - Scans listening localhost ports for the active project & its worktrees
 * - Uses `useDeferredBusy(busy, 200)` so fast scans produce zero flicker
 * - One-click open in Built-in Browser or System Browser
 * - On-demand HTTP/TCP probe status pill + safe Kill Port with confirmation
 */
export function WorktreePortsPanel({
  open,
  onOpenChange
}: WorktreePortsPanelProps): React.JSX.Element {
  const { t } = useTranslation('workspace')
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const storeProjects = useProjectStore((state) => state.projects)
  const projects = useMemo(() => storeProjects ?? [], [storeProjects])

  const activeProject = useMemo(
    () => projects.find((project) => project.id === activeProjectId),
    [projects, activeProjectId]
  )

  const worktreePaths = useMemo(() => {
    const paths = new Set<string>()
    if (activeProject) {
      if (activeProject.path) paths.add(activeProject.path)
      for (const worktree of activeProject.worktrees ?? []) {
        if (worktree.path) paths.add(worktree.path)
      }
    } else {
      for (const project of projects) {
        if (project.isArchived) continue
        if (project.path) paths.add(project.path)
        for (const worktree of project.worktrees ?? []) {
          if (worktree.path) paths.add(worktree.path)
        }
      }
    }
    return [...paths]
  }, [activeProject, projects])

  const [ports, setPorts] = useState<ListeningPort[]>([])
  const [scanning, setScanning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [probesByPort, setProbesByPort] = useState<Record<number, PortProbeResult>>({})
  const [probingPort, setProbingPort] = useState<number | null>(null)
  const [killingKey, setKillingKey] = useState<string | null>(null)

  const showScanBusy = useDeferredBusy(scanning, 200)

  const refreshPorts = useCallback(async () => {
    setScanning(true)
    setError(null)
    try {
      const result = await worktreeOpsApi.scanPorts(worktreePaths)
      if (!result.success) {
        setError(result.error ?? t('ports.errors.scanFailed'))
        return
      }
      setPorts(result.data ?? [])
    } finally {
      setScanning(false)
    }
  }, [worktreePaths, t])

  useEffect(() => {
    if (!open) return
    void refreshPorts()
  }, [open, refreshPorts])

  const handleOpenBuiltIn = useCallback(
    async (url: string) => {
      try {
        await openTerminalUrlInDedicatedBrowser(url)
        onOpenChange(false)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t('ports.errors.openBuiltInFailed'))
      }
    },
    [onOpenChange, t]
  )

  const handleOpenSystem = useCallback(
    async (url: string) => {
      const result = await openerApi.openUrlWithSystemBrowser(url)
      if (!result.success) {
        toast.error(result.error ?? t('ports.errors.openSystemFailed'))
      }
    },
    [t]
  )

  const handleProbe = useCallback(
    async (port: number) => {
      setProbingPort(port)
      try {
        const result = await worktreeOpsApi.probePort(port)
        if (!result.success) {
          toast.error(result.error || t('ports.errors.probeFailed', { port }))
          return
        }
        if (!result.data) {
          toast.error(t('ports.errors.probeFailed', { port }))
          return
        }
        const probe = result.data
        setProbesByPort((prev) => ({ ...prev, [port]: probe }))
      } finally {
        setProbingPort((current) => (current === port ? null : current))
      }
    },
    [t]
  )

  const handleKill = useCallback(
    async (entry: ListeningPort) => {
      const confirmed = await requestConfirm({
        title: t('ports.killConfirmTitle', { port: entry.port }),
        message: t('ports.killConfirmMessage', {
          processName: entry.processName,
          pid: entry.pid,
          port: entry.port
        }),
        confirmLabel: t('ports.killConfirmLabel'),
        cancelLabel: t('ports.cancel'),
        variant: 'danger'
      })
      if (!confirmed) return

      const rowKey = `${entry.pid}:${entry.port}`
      setKillingKey(rowKey)
      try {
        const result = await worktreeOpsApi.killPort(entry.pid, entry.port)
        if (!result.success) {
          toast.error(result.error || t('ports.errors.killFailed', { pid: entry.pid }))
          return
        }
        if (!result.data?.killed) {
          toast.error(t('ports.errors.killFailed', { pid: entry.pid }))
          return
        }
        toast.success(
          t('ports.terminatedToast', { processName: entry.processName, port: entry.port })
        )
        await refreshPorts()
      } finally {
        setKillingKey((current) => (current === rowKey ? null : current))
      }
    },
    [refreshPorts, t]
  )

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-[min(92vw,520px)] flex-col gap-3 p-4 sm:max-w-lg"
        data-testid="worktree-ports-panel"
      >
        <SheetHeader className="flex-row items-center justify-between space-y-0 pr-8">
          <div className="flex items-center gap-2 min-w-0">
            <Network className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <SheetTitle className="truncate text-sm font-semibold">{t('ports.title')}</SheetTitle>
            <span className="font-mono text-2xs tabular-nums text-muted-foreground">
              {ports.length}
            </span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={scanning}
            onClick={() => void refreshPorts()}
            aria-label={t('ports.refreshAria')}
          >
            <RefreshCw
              className={cn('size-3.5', showScanBusy && 'animate-spin')}
              aria-hidden="true"
            />
            {showScanBusy ? t('ports.scanning') : t('ports.refresh')}
          </Button>
        </SheetHeader>

        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="truncate">
            {activeProject
              ? t('ports.projectScope', { name: activeProject.name, count: worktreePaths.length })
              : t('ports.allProjectsScope', { count: worktreePaths.length })}
          </span>
          <span className="font-mono text-2xs tabular-nums text-muted-foreground">localhost</span>
        </div>

        {error ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto">
          {ports.length === 0 ? (
            <div className="flex h-36 flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border/70 px-4 text-center">
              <SquareTerminal className="size-5 text-muted-foreground/60" aria-hidden="true" />
              <p className="text-xs font-medium text-muted-foreground">{t('ports.empty')}</p>
            </div>
          ) : (
            <ul className="divide-y divide-border/60 rounded-lg border border-border/70 bg-card">
              {ports.map((entry) => {
                const probe = probesByPort[entry.port]
                const rowKey = `${entry.pid}:${entry.port}`
                const isProbing = probingPort === entry.port
                const isKilling = killingKey === rowKey
                const worktreeLabel = labelForPath(
                  entry.worktreePath ?? entry.cwd,
                  activeProject?.name ?? t('ports.workspaceFallback')
                )

                return (
                  <li
                    key={rowKey}
                    data-testid={`worktree-port-row-${entry.port}`}
                    className="flex flex-col gap-2 px-4 py-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                          :{entry.port}
                        </span>
                        <span className="truncate text-xs font-medium text-foreground">
                          {entry.processName}
                        </span>
                        <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                          PID {entry.pid}
                        </span>
                      </div>

                      {probe ? (
                        <span
                          data-testid={`port-probe-pill-${entry.port}`}
                          className={cn(
                            'inline-flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums font-medium',
                            probe.reachable ? 'text-connection' : 'text-warning'
                          )}
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'size-1.5 rounded-full',
                              probe.reachable ? 'bg-connection' : 'bg-warning'
                            )}
                          />
                          {probe.reachable
                            ? probe.httpStatus
                              ? `${probe.httpStatus} · ${probe.latencyMs}ms`
                              : t('ports.reachable', { latencyMs: probe.latencyMs })
                            : t('ports.unreachable')}
                        </span>
                      ) : (
                        <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                          {entry.protocol}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
                        <span className="truncate font-medium text-foreground/80">
                          {worktreeLabel}
                        </span>
                        <span className="truncate font-mono text-muted-foreground">
                          {entry.url}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="default"
                          size="sm"
                          onClick={() => void handleOpenBuiltIn(entry.url)}
                          aria-label={t('ports.openInBuiltInAria', { port: entry.port })}
                        >
                          <Globe className="size-3.5" aria-hidden="true" />
                          {t('ports.open')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={isProbing}
                          onClick={() => void handleProbe(entry.port)}
                          title={t('ports.probeAria', { port: entry.port })}
                          aria-label={t('ports.probeAria', { port: entry.port })}
                        >
                          <Activity className="size-3.5" aria-hidden="true" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => void handleOpenSystem(entry.url)}
                          title={t('ports.openInSystemAria', { port: entry.port })}
                          aria-label={t('ports.openInSystemAria', { port: entry.port })}
                        >
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          disabled={isKilling}
                          onClick={() => void handleKill(entry)}
                          title={t('ports.killAria', { port: entry.port })}
                          aria-label={t('ports.killAria', { port: entry.port })}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
