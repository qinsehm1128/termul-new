import { PanelRight, Terminal as TerminalIcon } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMatch, useNavigate } from 'react-router-dom'
import { SpringSlidingPill, TERMINAL_STATUS_DOT_CLASS } from '@/components/ui/motion-primitives'
import { useConversationStore } from '@/features/agent-session/stores/conversation-store'
import { buildConversationTerminalNames } from '@/lib/conversation-terminal-names'
import { openBoardTerminal } from '@/lib/terminal-board-navigation'
import {
  groupTerminalsByProject,
  type SwitcherProjectEntry,
  scopeTerminals,
  TERMINAL_BAR_SCOPES,
  type TerminalBarScope,
  type TerminalSwitcherContext
} from '@/lib/terminal-switcher'
import { cn } from '@/lib/utils'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { isConversationScopedTerminal } from '@/types/project'

/**
 * A one-line project switcher above the pane area.
 *
 * It lives here and not in either rail because the left rail already owns the
 * project list and the right rail already stacks the CLI panel, the file tree
 * and the SSH explorer — the strip above the panes is the only place that
 * competes with neither.
 *
 * One chip per project, not per terminal. The tab bar directly below already
 * lists the current project's terminals, so a terminal-granular strip here
 * duplicated it and, when terminals are named after their project, rendered
 * visibly identical neighbouring chips. Terminal granularity lives in the tab
 * bar (within a project) and the quick switcher (across projects).
 */
interface TerminalSwitcherBarProps {
  isListOpen?: boolean
  onToggleList?: () => void
  layoutSwitch?: React.ReactNode
}

export const TerminalSwitcherBar = memo(function TerminalSwitcherBar({
  isListOpen = false,
  onToggleList,
  layoutSwitch
}: TerminalSwitcherBarProps = {}): React.JSX.Element | null {
  const { t } = useTranslation('terminal')
  const navigate = useNavigate()

  const terminals = useTerminalStore((state) => state.terminals)
  const activeTerminalId = useTerminalStore((state) => state.activeTerminalId)
  const recentTerminalIds = useTerminalStore((state) => state.recentTerminalIds)
  const conversationSummaries = useConversationStore((state) => state.summariesById)
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const activeGroupId = useProjectStore((state) => state.activeGroupId)
  const groups = useProjectStore((state) => state.groups)
  const projects = useProjectStore((state) => state.projects)
  // On the quick terminal page the open quick terminal is what is on screen,
  // whatever the workspace's active terminal still is.
  const quickTerminalPage = useMatch('/quick-terminals/:quickTerminalId?')

  // Membership, not navigation mode. `activeGroupId` tracks the sidebar's
  // group *scope*, which `selectProject` deliberately exits — so clicking any
  // project, even a sibling in the same group, switches it off. Keying the step
  // off that alone left it permanently unlit for anyone who works by clicking
  // projects. The group a user is "in" is the one owning the current project.
  const activeGroup = useMemo(
    () =>
      groups.find((group) => group.id === activeGroupId) ??
      groups.find((group) => group.projectIds.includes(activeProjectId)) ??
      null,
    [groups, activeGroupId, activeProjectId]
  )

  const [scope, setScope] = useState<TerminalBarScope>('all')

  // Clicking a group in the sidebar is itself the request to see that group's
  // terminals, so the row follows the selection rather than making the user
  // re-pick the scope. Only a *change* flips it, so a manual scope choice
  // survives unrelated re-renders.
  const lastGroupIdRef = useRef(activeGroupId)
  useEffect(() => {
    if (activeGroupId && activeGroupId !== lastGroupIdRef.current) setScope('group')
    lastGroupIdRef.current = activeGroupId
  }, [activeGroupId])

  const untitledConversationLabel = t('switcher.untitledConversation', {
    defaultValue: 'Untitled conversation'
  })
  const unassignedLabel = t('switcher.unassigned')

  const conversationNames = useMemo(
    () =>
      buildConversationTerminalNames(terminals, conversationSummaries, untitledConversationLabel),
    [terminals, conversationSummaries, untitledConversationLabel]
  )
  // `group` stops being selectable when no group is selected; fall back rather
  // than blank the row.
  const effectiveScope: TerminalBarScope = scope === 'group' && !activeGroup ? 'all' : scope
  const visible = useMemo(() => {
    const context: TerminalSwitcherContext = { terminals, activeProjectId, activeGroup }
    return groupTerminalsByProject(
      scopeTerminals(effectiveScope, context),
      projects,
      recentTerminalIds,
      unassignedLabel,
      conversationNames
    )
  }, [
    terminals,
    activeProjectId,
    activeGroup,
    effectiveScope,
    projects,
    recentTerminalIds,
    unassignedLabel,
    conversationNames
  ])

  // Both steps are always on screen, with `group` disabled until a group is
  // selected. Hiding it instead made the control look absent rather than
  // inapplicable — the same reason the whole bar is no longer hidden below two
  // terminals: one terminal still needs a visible way to reach the list.
  // The quick terminal page keeps it even then: opening the first terminal
  // there would otherwise push the bar in and shrink the shell it just sized.
  if (terminals.length === 0 && !quickTerminalPage) {
    return layoutSwitch ? <div className="flex shrink-0 bg-sidebar px-2">{layoutSwitch}</div> : null
  }

  const activeTerminal = terminals.find((terminal) => terminal.id === activeTerminalId)
  const activeProjectOfTerminal = activeTerminal?.projectId
  const activeTerminalIsConversationScoped = Boolean(
    activeTerminal && isConversationScopedTerminal(activeTerminal)
  )

  const openEntry = (entry: SwitcherProjectEntry): void => {
    // No Conversation branch here: `openBoardTerminal` reads ownership off the
    // terminal record, so every surface routes the same way.
    openBoardTerminal({
      projectId: entry.projectId ?? null,
      terminalId: entry.targetTerminalId,
      navigate
    })
    // A quick terminal is shown by its page, not as the workspace's active
    // terminal. Selecting it would leave the project's tab bar, branch picker
    // and saved layout pointing at a terminal the project does not own.
    if (entry.kind !== 'quick') {
      useTerminalStore.getState().selectTerminal(entry.targetTerminalId)
    }
  }

  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border/70 bg-sidebar px-2">
      <fieldset
        className="relative flex min-w-0 max-w-[60%] shrink-0 items-center gap-0.5 overflow-x-auto scrollbar-hide rounded-md border-0 bg-muted/55 p-0.5 shadow-[inset_0_0_0_1px_hsl(var(--border)/0.45)]"
        aria-label={t('switcher.scopeLabel')}
      >
        {TERMINAL_BAR_SCOPES.map((candidate) => {
          const selectable = candidate !== 'group' || Boolean(activeGroup)
          const selected = candidate === effectiveScope
          return (
            <button
              key={candidate}
              type="button"
              onClick={() => setScope(candidate)}
              disabled={!selectable}
              title={selectable ? undefined : t('switcher.scopeUnavailable')}
              aria-pressed={selected}
              className={cn(
                'relative isolate rounded-[5px] px-2 py-0.5 text-2xs font-medium transition-colors duration-150',
                !selectable
                  ? 'cursor-not-allowed text-muted-foreground/40'
                  : selected
                    ? 'text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {selected && selectable && (
                <SpringSlidingPill
                  layoutId="terminal-switcher-scope"
                  className="-z-10 bg-background shadow-[0_1px_2px_hsl(var(--background)/0.4),0_0_0_1px_hsl(var(--border)/0.75)]"
                />
              )}
              {t(`switcher.scope.${candidate}`)}
            </button>
          )
        })}
      </fieldset>

      <div className="h-3.5 w-px shrink-0 bg-border/60" aria-hidden="true" />

      {visible.length === 0 ? (
        <span className="truncate text-2xs text-muted-foreground">{t('switcher.empty')}</span>
      ) : (
        <div
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-hide"
          role="tablist"
          aria-label={t('switcher.listLabel')}
        >
          {visible.map((entry) => {
            const isActive = quickTerminalPage
              ? entry.kind === 'quick' &&
                entry.quickTerminalId === quickTerminalPage.params.quickTerminalId
              : entry.kind === 'conversation'
                ? activeTerminalIsConversationScoped
                : entry.kind === 'project' && entry.projectId === activeProjectOfTerminal
            return (
              <button
                key={
                  entry.kind === 'quick'
                    ? `quick:${entry.quickTerminalId}`
                    : entry.kind === 'conversation'
                      ? '__conversations__'
                      : (entry.projectId ?? '__unassigned__')
                }
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => openEntry(entry)}
                // `terminals`, not `count`: i18next reads `count` as a plural
                // selector and would look for keys we do not define.
                title={t(
                  entry.kind === 'quick'
                    ? 'switcher.quickTerminalTitle'
                    : entry.kind === 'conversation'
                      ? 'switcher.conversationTitle'
                      : 'switcher.projectTitle',
                  {
                    project: entry.name,
                    terminals: entry.terminals.length
                  }
                )}
                className={cn(
                  'relative inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-2xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  isActive
                    ? 'bg-secondary text-foreground shadow-[inset_0_0_0_1px_hsl(var(--border)/0.85)]'
                    : 'text-muted-foreground hover:bg-secondary/50 hover:text-foreground'
                )}
              >
                <span
                  className={cn(
                    'size-1.5 shrink-0 rounded-full',
                    TERMINAL_STATUS_DOT_CLASS[entry.status]
                  )}
                  aria-hidden="true"
                />
                {entry.kind === 'quick' ? (
                  <TerminalIcon className="size-3 shrink-0" aria-hidden="true" />
                ) : null}
                <span className="max-w-32 truncate">{entry.name}</span>
                <span
                  className="shrink-0 rounded bg-background/50 px-1 py-px font-mono text-3xs tabular-nums text-muted-foreground"
                  aria-hidden="true"
                >
                  {entry.terminals.length}
                </span>
              </button>
            )
          })}
        </div>
      )}
      {layoutSwitch}
      {onToggleList && (
        <button
          type="button"
          className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted aria-pressed:bg-secondary aria-pressed:text-foreground"
          aria-pressed={isListOpen}
          aria-label={t(isListOpen ? 'switcher.hideList' : 'switcher.showList')}
          title={t(isListOpen ? 'switcher.hideList' : 'switcher.showList')}
          onClick={onToggleList}
        >
          <PanelRight className="size-3.5" />
        </button>
      )}
    </div>
  )
})
