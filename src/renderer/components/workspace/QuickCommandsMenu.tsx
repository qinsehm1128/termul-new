import { Check, CornerDownLeft, Pencil, Play, Plus, Trash2, X, Zap } from 'lucide-react'
import { type FormEvent, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { terminalApi } from '@/lib/api'
import { cn } from '@/lib/utils'
import { useProjectStore } from '@/stores/project-store'
import {
  BUILTIN_QUICK_COMMAND_LABEL_KEYS,
  formatQuickCommandPayload,
  type QuickCommand,
  type QuickCommandScope,
  SUGGESTED_QUICK_COMMANDS,
  selectQuickCommandsForProject,
  useQuickCommandsStore
} from '@/stores/quick-commands-store'
import { useTerminalStore } from '@/stores/terminal-store'

export interface QuickCommandsMenuProps {
  /** Override active project id used to scope project commands. */
  projectId?: string | null
  /** Explicit target PTY id (e.g. from FloatingTerminalDrawer). Falls back to active workspace terminal. */
  terminalPtyId?: string | null
  /** Optional custom handler invoked with the formatted wire payload. */
  onRunCommand?: (payload: string, command: QuickCommand) => void | Promise<void>
  /** Render inline panel content instead of a popover trigger + overlay. */
  mode?: 'popover' | 'panel'
  /** Optional custom trigger element when `mode="popover"`. */
  trigger?: React.ReactNode
  /** Controlled open state when `mode="popover"`. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  align?: 'start' | 'center' | 'end'
  className?: string
}

interface EditorDraft {
  editingId: string | null
  label: string
  command: string
  scope: QuickCommandScope
  appendEnter: boolean
}

function emptyDraft(hasProject: boolean): EditorDraft {
  return {
    editingId: null,
    label: '',
    command: '',
    scope: hasProject ? 'project' : 'global',
    appendEnter: true
  }
}

export function QuickCommandsMenu({
  projectId,
  terminalPtyId,
  onRunCommand,
  mode = 'popover',
  trigger,
  open: controlledOpen,
  onOpenChange,
  align = 'end',
  className
}: QuickCommandsMenuProps): React.JSX.Element {
  const { t } = useTranslation('workspace')
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const effectiveProjectId = projectId !== undefined ? projectId : activeProjectId

  const commands = useQuickCommandsStore((state) => state.commands)
  const addCommand = useQuickCommandsStore((state) => state.addCommand)
  const updateCommand = useQuickCommandsStore((state) => state.updateCommand)
  const toggleAppendEnter = useQuickCommandsStore((state) => state.toggleAppendEnter)
  const removeCommand = useQuickCommandsStore((state) => state.removeCommand)

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isOpen = controlledOpen ?? uncontrolledOpen
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next)
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange]
  )

  const [draft, setDraft] = useState<EditorDraft | null>(null)

  const scoped = useMemo(
    () => selectQuickCommandsForProject(commands, effectiveProjectId),
    [commands, effectiveProjectId]
  )

  const resolveTargetPtyId = useCallback((): string | null => {
    if (terminalPtyId) return terminalPtyId
    const state = useTerminalStore.getState()
    const active = state.terminals.find((item) => item.id === state.activeTerminalId)
    return active?.ptyId ?? null
  }, [terminalPtyId])

  const handleRun = useCallback(
    async (cmd: QuickCommand) => {
      const payload = formatQuickCommandPayload(cmd)
      if (onRunCommand) {
        await onRunCommand(payload, cmd)
        if (mode === 'popover') setOpen(false)
        return
      }
      const targetPtyId = resolveTargetPtyId()
      if (!targetPtyId) {
        toast.error(t('quickCommands.noActiveTerminal'))
        return
      }
      try {
        const result = await terminalApi.write(targetPtyId, payload)
        if (result && !result.success) {
          toast.error(result.error || t('quickCommands.sendFailed'))
          return
        }
        if (mode === 'popover') setOpen(false)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('quickCommands.sendFailed'))
      }
    },
    [mode, onRunCommand, resolveTargetPtyId, setOpen, t]
  )

  const handleOpenAdd = useCallback(() => {
    setDraft(emptyDraft(Boolean(effectiveProjectId)))
  }, [effectiveProjectId])

  const handleOpenEdit = useCallback((cmd: QuickCommand) => {
    setDraft({
      editingId: cmd.id,
      label: cmd.label,
      command: cmd.command,
      scope: cmd.scope,
      appendEnter: cmd.appendEnter
    })
  }, [])

  const handleSubmitDraft = useCallback(
    (event: FormEvent) => {
      event.preventDefault()
      if (!draft) return
      const label = draft.label.trim()
      const command = draft.command.trim()
      if (!label || !command) return

      const scope: QuickCommandScope =
        draft.scope === 'project' && effectiveProjectId ? 'project' : 'global'

      if (draft.editingId) {
        updateCommand(draft.editingId, {
          label,
          command,
          scope,
          projectId: scope === 'project' ? (effectiveProjectId ?? undefined) : undefined,
          appendEnter: draft.appendEnter
        })
      } else {
        addCommand({
          label,
          command,
          scope,
          projectId: scope === 'project' ? (effectiveProjectId ?? undefined) : undefined,
          appendEnter: draft.appendEnter
        })
      }
      setDraft(null)
    },
    [addCommand, draft, effectiveProjectId, updateCommand]
  )

  const getDisplayLabel = useCallback(
    (rawLabel: string): string => {
      const key = BUILTIN_QUICK_COMMAND_LABEL_KEYS[rawLabel]
      return key ? t(key) : rawLabel
    },
    [t]
  )

  const renderCommandRow = (cmd: QuickCommand): React.JSX.Element => {
    const displayLabel = getDisplayLabel(cmd.label)
    return (
      <div
        key={cmd.id}
        className="group flex items-center gap-1 rounded-md px-1.5 py-1 transition-colors hover:bg-secondary/70"
        data-testid={`quick-command-row-${cmd.id}`}
      >
        <button
          type="button"
          onClick={() => void handleRun(cmd)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-ring rounded-sm"
          title={cmd.command}
        >
          <Play size={11} className="shrink-0 text-muted-foreground group-hover:text-primary" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium text-foreground">
              {displayLabel}
            </span>
            <span className="block truncate font-mono text-3xs text-muted-foreground">
              {cmd.command}
            </span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => toggleAppendEnter(cmd.id)}
          aria-pressed={cmd.appendEnter}
          aria-label={t('quickCommands.toggleAutoEnterAria', { label: displayLabel })}
          title={cmd.appendEnter ? t('quickCommands.autoEnterOn') : t('quickCommands.autoEnterOff')}
          className={cn(
            'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border text-3xs transition-colors',
            cmd.appendEnter
              ? 'border-primary/40 bg-primary/15 text-primary'
              : 'border-border/70 bg-secondary/40 text-muted-foreground hover:text-foreground'
          )}
        >
          <CornerDownLeft size={11} aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={() => handleOpenEdit(cmd)}
          aria-label={t('quickCommands.editAria', { label: displayLabel })}
          title={t('quickCommands.edit')}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground focus:opacity-100 group-hover:opacity-100"
        >
          <Pencil size={11} aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={() => removeCommand(cmd.id)}
          aria-label={t('quickCommands.deleteAria', { label: displayLabel })}
          title={t('quickCommands.delete')}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/15 hover:text-destructive focus:opacity-100 group-hover:opacity-100"
        >
          <Trash2 size={11} aria-hidden="true" />
        </button>
      </div>
    )
  }

  const panelBody = (
    <div className={cn('flex flex-col gap-2', className)} data-testid="quick-commands-menu">
      <div className="flex items-center justify-between border-b border-border/70 pb-1.5">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Zap size={12} className="text-primary" aria-hidden="true" />
          {t('quickCommands.title')}
        </span>
        {!draft && (
          <button
            type="button"
            onClick={handleOpenAdd}
            className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            <Plus size={12} aria-hidden="true" />
            {t('quickCommands.add')}
          </button>
        )}
      </div>

      {draft && (
        <form
          onSubmit={handleSubmitDraft}
          className="space-y-2 rounded-md border border-border/80 bg-secondary/35 p-2"
          data-testid="quick-command-form"
        >
          <input
            type="text"
            value={draft.label}
            onChange={(e) => setDraft({ ...draft, label: e.target.value })}
            placeholder={t('quickCommands.labelPlaceholder')}
            aria-label={t('quickCommands.labelAria')}
            className="h-7 w-full rounded border border-input bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:ring-1 focus-visible:ring-ring"
          />
          <input
            type="text"
            value={draft.command}
            onChange={(e) => setDraft({ ...draft, command: e.target.value })}
            placeholder={t('quickCommands.commandPlaceholder')}
            aria-label={t('quickCommands.commandAria')}
            className="h-7 w-full rounded border border-input bg-background px-2 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:ring-1 focus-visible:ring-ring"
          />
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {effectiveProjectId && (
                <div className="inline-flex rounded border border-border/80 bg-background p-0.5 text-3xs">
                  <button
                    type="button"
                    onClick={() => setDraft({ ...draft, scope: 'project' })}
                    aria-pressed={draft.scope === 'project'}
                    className={cn(
                      'rounded px-1.5 py-0.5 transition-colors',
                      draft.scope === 'project'
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {t('quickCommands.scopeProject')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDraft({ ...draft, scope: 'global' })}
                    aria-pressed={draft.scope === 'global'}
                    className={cn(
                      'rounded px-1.5 py-0.5 transition-colors',
                      draft.scope === 'global'
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {t('quickCommands.scopeGlobal')}
                  </button>
                </div>
              )}
              <label className="flex cursor-pointer items-center gap-1 text-2xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={draft.appendEnter}
                  onChange={(e) => setDraft({ ...draft, appendEnter: e.target.checked })}
                  className="rounded border-border"
                />
                <span>↵</span>
              </label>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setDraft(null)}
                aria-label={t('quickCommands.cancel')}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <X size={12} aria-hidden="true" />
              </button>
              <button
                type="submit"
                disabled={!draft.label.trim() || !draft.command.trim()}
                aria-label={t('quickCommands.saveAria')}
                className="inline-flex h-6 items-center gap-1 rounded bg-primary px-2 text-2xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Check size={11} aria-hidden="true" />
                {t('quickCommands.save')}
              </button>
            </div>
          </div>
        </form>
      )}

      <div className="max-h-64 space-y-2 overflow-y-auto">
        {scoped.project.length > 0 && (
          <div>
            <div className="px-1.5 pb-0.5 text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('quickCommands.scopeProject')}
            </div>
            <div className="space-y-0.5">{scoped.project.map(renderCommandRow)}</div>
          </div>
        )}

        {scoped.global.length > 0 && (
          <div>
            <div className="px-1.5 pb-0.5 text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('quickCommands.scopeGlobal')}
            </div>
            <div className="space-y-0.5">{scoped.global.map(renderCommandRow)}</div>
          </div>
        )}

        {scoped.all.length === 0 && !draft && (
          <div className="space-y-2 py-2 text-center">
            <div className="text-xs text-muted-foreground">{t('quickCommands.empty')}</div>
            <div className="flex flex-wrap justify-center gap-1">
              {SUGGESTED_QUICK_COMMANDS.map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  onClick={() => addCommand(starter)}
                  className="inline-flex items-center gap-1 rounded border border-border/80 bg-secondary/40 px-2 py-0.5 text-2xs text-foreground transition-colors hover:bg-secondary"
                >
                  <Plus size={10} aria-hidden="true" />
                  {getDisplayLabel(starter.label)}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )

  if (mode === 'panel') {
    return panelBody
  }

  return (
    <Popover open={isOpen} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {trigger ?? (
          <button
            type="button"
            aria-label={t('quickCommands.title')}
            title={t('quickCommands.title')}
            className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-2xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Zap size={12} aria-hidden="true" />
            <span>{t('quickCommands.trigger')}</span>
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent align={align} className="w-80 p-2.5">
        {panelBody}
      </PopoverContent>
    </Popover>
  )
}
