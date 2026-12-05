import {
  Bot,
  Brain,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Folder,
  Play,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Sparkles,
  Zap
} from 'lucide-react'
import React, { useMemo, useState } from 'react'
import {
  type BoardCard,
  type BoardDir,
  type BoardGroup,
  type BoardModel,
  cleanSummaryText,
  partitionSubAgents,
  sessionDisplayInfo,
  sessionPresence,
  type SubItem
} from '@qb/core/board-model'
import type { BoardSession, CommanderConfig } from '@qb/core/types'
import { cn, relTime, stateInfo } from '@qb/core/utils'
import { CopyResumeButton } from './CopyResumeButton'

function StatusDot({ tone }: { tone: 'run' | 'wait' | 'done' | 'fail' | 'idle' }) {
  return (
    <span
      className={cn(
        'inline-block size-2 shrink-0 rounded-full',
        tone === 'run' && 'bg-[var(--qb-run)] qb-dot-pulse',
        tone === 'wait' && 'bg-[var(--qb-wait)]',
        tone === 'done' && 'bg-primary/80',
        tone === 'fail' && 'bg-destructive',
        tone === 'idle' && 'bg-[var(--qb-idle)]'
      )}
      aria-hidden="true"
    />
  )
}

function PresenceBadge({ session }: { session: BoardSession }) {
  const p = sessionPresence(session)
  return (
    <span
      className={cn(
        'shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
        p.kind === 'attached' || p.kind === 'live'
          ? 'bg-[color-mix(in_srgb,var(--qb-run)_14%,transparent)] text-[var(--qb-run)]'
          : p.kind === 'headless'
            ? 'bg-[color-mix(in_srgb,var(--qb-wait)_15%,transparent)] text-[var(--qb-wait)]'
            : 'bg-secondary/60 text-muted-foreground/80'
      )}
    >
      {p.label}
    </span>
  )
}

function ProgressPill({ session }: { session: BoardSession }) {
  const total = Number(session.todo_total) || 0
  if (total <= 0) return null
  const done = Math.min(total, Math.max(0, Number(session.todo_done) || 0))
  const pct = Math.round((done / total) * 100)
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-mono text-muted-foreground">
      <span className="h-1.5 w-12 overflow-hidden rounded-full bg-secondary">
        <span className="block h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
      </span>
      <span>
        {done}/{total}
      </span>
    </span>
  )
}

function SubAgentRow({
  sub,
  now,
  muted,
  onOpen,
  onNotice
}: {
  sub: SubItem
  now: number
  muted: boolean
  onOpen: (s: BoardSession) => void
  onNotice?: (message: string) => void
}) {
  const subInfo = stateInfo(sub.session.state)
  const display = sessionDisplayInfo(sub.session)
  const showStatePill = subInfo.tone === 'run' || subInfo.tone === 'wait' || subInfo.tone === 'fail'

  return (
    <div
      style={{ paddingLeft: `${14 + (sub.depth - 1) * 12}px` }}
      className={cn(
        'flex w-full items-center gap-1 pr-2 transition-colors hover:bg-secondary/35',
        muted && 'text-muted-foreground'
      )}
    >
      <button
        type="button"
        onClick={() => onOpen(sub.session)}
        className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-1 text-left text-[12px]"
      >
        <StatusDot tone={subInfo.tone} />
        <Bot className="size-3 shrink-0 text-muted-foreground/75" />
        <span className={cn('max-w-[200px] shrink-0 truncate font-medium', muted ? 'text-foreground/80' : 'text-foreground')}>
          {display.title}
        </span>
        {showStatePill ? (
          <span
            className={cn(
              'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
              subInfo.tone === 'run'
                ? 'bg-[color-mix(in_srgb,var(--qb-run)_14%,transparent)] text-[var(--qb-run)]'
                : subInfo.tone === 'wait'
                  ? 'bg-[color-mix(in_srgb,var(--qb-wait)_15%,transparent)] text-[var(--qb-wait)]'
                  : 'bg-destructive/15 text-destructive'
            )}
          >
            {subInfo.label}
          </span>
        ) : null}
        {sub.session.role && !muted ? (
          <span className="hidden shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline">
            {sub.session.role}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground/85">{display.subtitle}</span>
        <span className="shrink-0 text-[10.5px] text-muted-foreground/80">{relTime(sub.session.last_active_ms, now)}</span>
      </button>
      <CopyResumeButton session={sub.session} onNotice={onNotice} size="xs" />
    </div>
  )
}

function SessionCard({
  card,
  now,
  onOpen,
  onNotice
}: {
  card: BoardCard
  now: number
  onOpen: (s: BoardSession) => void
  onNotice?: (message: string) => void
}) {
  const [historyExpanded, setHistoryExpanded] = useState(false)
  const s = card.root
  const info = stateInfo(s.state)
  const display = useMemo(() => sessionDisplayInfo(s, card.subs), [s, card.subs])
  const { active: activeSubs, history: historySubs, failedHistory } = useMemo(
    () => partitionSubAgents(card.subs),
    [card.subs]
  )
  const isOffline = !s.live
  const showStatePill = info.tone === 'run' || info.tone === 'wait' || info.tone === 'fail' || info.tone === 'done'

  return (
    <article
      className={cn(
        'overflow-hidden rounded-xl border transition-colors',
        card.active
          ? 'border-primary/45 bg-card shadow-[0_1px_8px_color-mix(in_srgb,var(--qb-accent)_8%,transparent)]'
          : isOffline
            ? 'border-border/45 bg-card/45 hover:border-border/75 hover:bg-card/70'
            : 'border-border/80 bg-card hover:border-border'
      )}
    >
      <div className="flex items-center gap-1 pr-2 transition-colors hover:bg-secondary/20">
        <button
          type="button"
          onClick={() => onOpen(s)}
          className="flex min-w-0 flex-1 flex-col gap-1 py-2.5 pl-3.5 pr-1 text-left"
        >
          <div className="flex items-center gap-2">
            <StatusDot tone={info.tone} />
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-[13px] font-medium',
                isOffline ? 'text-foreground/80' : 'text-foreground'
              )}
              title={`${display.title}\n${s.session_id}`}
            >
              {display.title}
            </span>
            {showStatePill ? (
              <span
                className={cn(
                  'shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                  info.tone === 'run'
                    ? 'bg-[color-mix(in_srgb,var(--qb-run)_14%,transparent)] text-[var(--qb-run)]'
                    : info.tone === 'wait'
                      ? 'bg-[color-mix(in_srgb,var(--qb-wait)_15%,transparent)] text-[var(--qb-wait)]'
                      : info.tone === 'fail'
                        ? 'bg-destructive/15 text-destructive'
                        : 'bg-primary/12 text-primary'
                )}
              >
                {info.label}
              </span>
            ) : null}
            <PresenceBadge session={s} />
            {s.kind === 'teammate' ? (
              <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[10.5px] text-muted-foreground">
                子代理
              </span>
            ) : null}
            {s.model ? (
              <span className="hidden max-w-[140px] shrink-0 truncate font-mono text-[11px] text-muted-foreground/85 sm:inline">
                {s.model}
              </span>
            ) : null}
            <span className="shrink-0 text-[11px] text-muted-foreground/80">{relTime(s.last_active_ms, now)}</span>
          </div>

          {display.subtitle || (s.todo_total || 0) > 0 ? (
            <div className="flex items-center justify-between gap-3 pl-4">
              <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground/85">{display.subtitle}</span>
              <ProgressPill session={s} />
            </div>
          ) : null}
        </button>
        <CopyResumeButton session={s} onNotice={onNotice} size="xs" />
      </div>

      {activeSubs.length > 0 || historySubs.length > 0 ? (
        <div className="divide-y divide-border/35 border-t border-border/45 bg-background/25">
          {activeSubs.map((sub) => (
            <SubAgentRow key={sub.session.session_id} sub={sub} now={now} muted={false} onOpen={onOpen} onNotice={onNotice} />
          ))}

          {historySubs.length > 0 ? (
            <div>
              <button
                type="button"
                aria-expanded={historyExpanded}
                onClick={() => setHistoryExpanded((v) => !v)}
                className="flex w-full items-center gap-1.5 px-3.5 py-1.5 text-left text-[11.5px] text-muted-foreground transition-colors hover:bg-secondary/30 hover:text-foreground"
              >
                {historyExpanded ? (
                  <ChevronDown className="size-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0" />
                )}
                <Bot className="size-3 shrink-0 opacity-75" />
                <span>
                  {historyExpanded
                    ? `收起 ${historySubs.length} 个历史子代理`
                    : `已折叠 ${historySubs.length} 个历史子代理`}
                </span>
                {failedHistory > 0 ? (
                  <span className="rounded-full bg-destructive/15 px-1.5 py-0.2 text-[10px] font-medium text-destructive">
                    {failedHistory} 失败
                  </span>
                ) : null}
              </button>
              {historyExpanded ? (
                <div className="divide-y divide-border/30 border-t border-border/35 bg-background/20">
                  {historySubs.map((sub) => (
                    <SubAgentRow key={sub.session.session_id} sub={sub} now={now} muted onOpen={onOpen} onNotice={onNotice} />
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  )
}

function GroupSection({
  group,
  now,
  onOpenSession,
  onNotice
}: {
  group: BoardGroup
  now: number
  onOpenSession: (s: BoardSession) => void
  onNotice?: (message: string) => void
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-baseline gap-2 px-0.5">
        <h2
          className={cn(
            'truncate text-[12.5px] font-semibold',
            group.isProject ? 'text-primary' : group.isTemp ? 'text-muted-foreground' : 'text-foreground'
          )}
        >
          {group.displayLabel}
        </h2>
        {!group.isTemp && group.path ? (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground/75">{group.path}</span>
        ) : null}
      </div>
      <div className="space-y-2">
        {group.cards.map((c) => (
          <SessionCard key={c.root.session_id} card={c} now={now} onOpen={onOpenSession} onNotice={onNotice} />
        ))}
      </div>
    </section>
  )
}

function SidebarDirButton({
  dir,
  selected,
  onSelect
}: {
  dir: BoardDir
  selected: boolean
  onSelect: (path: string) => void
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(dir.path)}
      title={dir.path || '未知目录'}
      className={cn(
        'flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors',
        selected
          ? 'bg-primary/14 font-medium text-primary'
          : 'text-muted-foreground hover:bg-secondary/50 hover:text-foreground'
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {dir.isTemp ? (
          <Clock className="size-3 shrink-0 opacity-70" />
        ) : (
          <Folder className={cn('size-3.5 shrink-0', dir.isProject && 'text-primary')} />
        )}
        <span className="truncate">{dir.displayLabel}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
        {dir.active > 0 ? <span className="text-[var(--qb-run)]">{dir.active}</span> : null}
        <span>{dir.total}</span>
      </span>
    </button>
  )
}

export function BoardView({
  model,
  problem,
  commanderConfig,
  commanderLaunching,
  onSelectDir,
  onOpenSession,
  onOpenCommander,
  onOpenCommanderSettings,
  onRestartService,
  onRetry,
  onNotice
}: {
  model: BoardModel | null
  problem: { kind: string; text?: string | null } | null
  commanderConfig: CommanderConfig
  commanderLaunching: boolean
  onSelectDir: (dir: string | null) => void
  onOpenSession: (s: BoardSession) => void
  onOpenCommander: (existing: BoardSession | null) => void
  onOpenCommanderSettings: () => void
  onRestartService: () => void
  onRetry: () => void
  onNotice?: (message: string) => void
}) {
  const [tempSidebarOpen, setTempSidebarOpen] = useState(false)
  const [tempGroupsOpen, setTempGroupsOpen] = useState(false)
  const now = Date.now()

  const { namedDirs, tempDirs, tempActiveCount, selectedIsTemp } = useMemo(() => {
    if (!model) {
      return { namedDirs: [] as BoardDir[], tempDirs: [] as BoardDir[], tempActiveCount: 0, selectedIsTemp: false }
    }
    const named: BoardDir[] = []
    const temp: BoardDir[] = []
    let tempActive = 0
    for (const d of model.dirs) {
      if (d.isTemp) {
        temp.push(d)
        tempActive += d.active
      } else {
        named.push(d)
      }
    }
    const selIsTemp = model.selected != null && temp.some((d) => d.path === model.selected)
    return { namedDirs: named, tempDirs: temp, tempActiveCount: tempActive, selectedIsTemp: selIsTemp }
  }, [model])

  const { primaryGroups, collapsedTempGroups, collapsedTempCards } = useMemo(() => {
    if (!model) {
      return {
        primaryGroups: [] as BoardGroup[],
        collapsedTempGroups: [] as BoardGroup[],
        collapsedTempCards: 0
      }
    }
    // When user explicitly selected a directory, show it directly without collapsing.
    if (model.selected != null) {
      return { primaryGroups: model.groups, collapsedTempGroups: [] as BoardGroup[], collapsedTempCards: 0 }
    }
    const primary: BoardGroup[] = []
    const collapsed: BoardGroup[] = []
    let collapsedCards = 0
    for (const g of model.groups) {
      const hasActive = g.cards.some((c) => c.active)
      if (g.isTemp && !hasActive) {
        collapsed.push(g)
        collapsedCards += g.cards.length
      } else {
        primary.push(g)
      }
    }
    return { primaryGroups: primary, collapsedTempGroups: collapsed, collapsedTempCards: collapsedCards }
  }, [model])

  const renderProblem = (p: { kind: string; text?: string | null }) => (
    <div className="mx-auto my-8 flex max-w-md flex-col items-center gap-3 rounded-2xl border border-border/70 bg-card/70 px-6 py-8 text-center">
      <div className="text-[14px] font-semibold text-foreground">
        {p.kind === 'down'
          ? '连不上看板服务'
          : p.kind === 'qin'
            ? 'qin-code 未运行'
            : p.kind === 'upgrade'
              ? '需要升级 qin-code（API ≥ 1.3）'
              : p.kind === 'connecting'
                ? p.text || '连接中…'
                : p.text || '服务异常'}
      </div>
      {p.text && p.kind !== 'connecting' && p.kind !== 'standalone' && p.kind !== 'revoked' ? (
        <div className="text-[12px] text-muted-foreground">{p.text}</div>
      ) : null}
      {p.kind === 'down' || p.kind === 'qin' ? (
        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary/60 px-3 py-1.5 text-[12px] hover:bg-secondary"
          >
            <RefreshCw className="size-3.5" />
            <span>重试</span>
          </button>
          <button
            type="button"
            onClick={onRestartService}
            className="rounded-lg bg-primary px-3 py-1.5 text-[12px] font-medium text-primary-foreground hover:opacity-90"
          >
            重启服务
          </button>
        </div>
      ) : null}
    </div>
  )

  if (!model) {
    if (!problem || problem.kind === 'connecting') {
      return (
        <main className="flex flex-1 flex-col overflow-auto px-4 py-4 sm:px-6" aria-busy="true" aria-label="正在加载会话看板">
          <div className="mx-auto w-full max-w-4xl space-y-4">
            <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
              <span className="inline-block size-2 rounded-full bg-[var(--qb-wait)] animate-pulse" />
              <span>{problem?.text || '正在连接看板…'}</span>
            </div>
            <div className="h-24 animate-pulse rounded-2xl border border-border/50 bg-card/65" />
            <div className="space-y-2.5">
              <div className="h-4 w-28 animate-pulse rounded bg-secondary/60" />
              <div className="h-20 animate-pulse rounded-xl border border-border/40 bg-card/45" />
              <div className="h-20 animate-pulse rounded-xl border border-border/40 bg-card/45" />
            </div>
          </div>
        </main>
      )
    }
    return (
      <main className="flex flex-1 items-center justify-center overflow-auto p-6">
        {renderProblem(problem)}
      </main>
    )
  }

  const cmd = model.commander
  const cmdInfo = cmd ? stateInfo(cmd.root.state) : null
  const cmdTask = cleanSummaryText(cmd?.root.current_task, 90)
  const shownModel = cmd?.root.model || commanderConfig.model
  const shownPerm = cmd?.root.permission_mode === 'ask' || commanderConfig.permissionMode === 'ask' ? 'ask' : 'auto'
  const showTempInSidebar = tempSidebarOpen || selectedIsTemp || tempActiveCount > 0

  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
      {/* Mobile: horizontal directory switcher showing named projects first + collapsible temp dirs. */}
      <div
        aria-label="项目目录"
        role="group"
        className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-border/60 bg-card/30 px-3 py-2 md:hidden"
      >
        <button
          type="button"
          onClick={() => onSelectDir(null)}
          className={cn(
            'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 text-[12px] transition-colors',
            model.selected == null
              ? 'border-primary/40 bg-primary/14 font-medium text-primary'
              : 'border-border/70 text-muted-foreground hover:text-foreground'
          )}
        >
          <span>全部工作区</span>
          {model.totals.active > 0 ? (
            <span className="font-mono text-[11px] text-[var(--qb-run)]">{model.totals.active}</span>
          ) : null}
          <span className="font-mono text-[11px]">{model.totals.total}</span>
        </button>

        {namedDirs.map((d) => {
          const selected = model.selected === d.path
          return (
            <button
              key={d.path || '__unknown__'}
              type="button"
              onClick={() => onSelectDir(d.path)}
              title={d.path || '未知目录'}
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 text-[12px] transition-colors',
                selected
                  ? 'border-primary/40 bg-primary/14 font-medium text-primary'
                  : 'border-border/70 text-muted-foreground hover:text-foreground'
              )}
            >
              <Folder className={cn('size-3 shrink-0', d.isProject && 'text-primary')} />
              <span>{d.displayLabel}</span>
              {d.active > 0 ? (
                <span className="font-mono text-[11px] text-[var(--qb-run)]">{d.active}</span>
              ) : null}
              <span className="font-mono text-[11px]">{d.total}</span>
            </button>
          )
        })}

        {tempDirs.length > 0 ? (
          <button
            type="button"
            onClick={() => setTempSidebarOpen((v) => !v)}
            className={cn(
              'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-[12px] transition-colors',
              showTempInSidebar
                ? 'border-border bg-secondary/70 text-foreground'
                : 'border-border/60 text-muted-foreground hover:text-foreground'
            )}
          >
            <Clock className="size-3 shrink-0" />
            <span>临时 {tempDirs.length}</span>
          </button>
        ) : null}

        {showTempInSidebar
          ? tempDirs.map((d) => {
              const selected = model.selected === d.path
              return (
                <button
                  key={d.path}
                  type="button"
                  onClick={() => onSelectDir(d.path)}
                  title={d.path}
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 text-[12px] transition-colors',
                    selected
                      ? 'border-primary/40 bg-primary/14 font-medium text-primary'
                      : 'border-border/60 text-muted-foreground hover:text-foreground'
                  )}
                >
                  <span>{d.displayLabel}</span>
                  <span className="font-mono text-[11px]">{d.total}</span>
                </button>
              )
            })
          : null}
      </div>

      {/* Desktop sidebar: named projects pinned at top, bare UUID temp workspaces grouped below. */}
      <nav
        aria-label="项目目录"
        className="hidden w-56 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border/60 bg-card/30 p-2.5 md:flex"
      >
        <button
          type="button"
          onClick={() => onSelectDir(null)}
          className={cn(
            'flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors',
            model.selected == null
              ? 'bg-primary/14 font-medium text-primary'
              : 'text-muted-foreground hover:bg-secondary/50 hover:text-foreground'
          )}
        >
          <span className="truncate">全部工作区</span>
          <span className="flex items-center gap-1.5 font-mono text-[11px]">
            {model.totals.active > 0 ? <span className="text-[var(--qb-run)]">{model.totals.active}</span> : null}
            <span>{model.totals.total}</span>
          </span>
        </button>

        {namedDirs.map((d) => (
          <SidebarDirButton
            key={d.path || '__unknown__'}
            dir={d}
            selected={model.selected === d.path}
            onSelect={onSelectDir}
          />
        ))}

        {tempDirs.length > 0 ? (
          <div className="mt-2 border-t border-border/50 pt-2">
            <button
              type="button"
              aria-expanded={showTempInSidebar}
              onClick={() => setTempSidebarOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-secondary/40 hover:text-foreground"
            >
              <span className="flex items-center gap-1.5 truncate">
                {showTempInSidebar ? (
                  <ChevronDown className="size-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0" />
                )}
                <span className="truncate">临时会话</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
                {tempActiveCount > 0 ? <span className="text-[var(--qb-run)]">{tempActiveCount}</span> : null}
                <span>{tempDirs.length}</span>
              </span>
            </button>

            {showTempInSidebar ? (
              <div className="mt-1 flex flex-col gap-0.5 pl-1">
                {tempDirs.map((d) => (
                  <SidebarDirButton
                    key={d.path}
                    dir={d}
                    selected={model.selected === d.path}
                    onSelect={onSelectDir}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </nav>

      <div className="min-w-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mx-auto max-w-4xl space-y-5">
          {problem && problem.kind !== 'connecting' ? renderProblem(problem) : null}

          {/* Pinned Hub Commander Hero Card */}
          <section aria-label="主总控">
            <div className="overflow-hidden rounded-2xl border border-primary/35 bg-[color-mix(in_srgb,var(--qb-accent)_6%,var(--qb-surface))] shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <button
                  type="button"
                  onClick={() => onOpenCommander(cmd ? cmd.root : null)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                    <Sparkles className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {cmdInfo ? <StatusDot tone={cmdInfo.tone} /> : null}
                      <span className="truncate text-[14px] font-semibold text-foreground">
                        {cmd?.root.title || commanderConfig.title || 'Hub Commander'}
                      </span>
                      <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10.5px] font-semibold text-primary">
                        主总控
                      </span>
                      {cmd ? <PresenceBadge session={cmd.root} /> : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1 font-mono">
                        <Cpu className="size-3 text-primary/80" />
                        {shownModel || '默认模型'}
                      </span>
                      {commanderConfig.reasoningEffort !== 'default' ? (
                        <span className="inline-flex items-center gap-1">
                          <Brain className="size-3 text-primary/80" />
                          {commanderConfig.reasoningEffort}
                        </span>
                      ) : null}
                      <span
                        className={cn(
                          'inline-flex items-center gap-1',
                          shownPerm === 'auto' ? 'text-[var(--qb-run)]' : 'text-[var(--qb-wait)]'
                        )}
                      >
                        {shownPerm === 'auto' ? <Zap className="size-3" /> : <ShieldAlert className="size-3" />}
                        {shownPerm === 'auto' ? '自动执行' : '需审批'}
                      </span>
                      {cmdTask ? <span className="truncate text-foreground/80">· {cmdTask}</span> : null}
                    </div>
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-2">
                  {cmd ? <CopyResumeButton session={cmd.root} onNotice={onNotice} size="md" /> : null}
                  <button
                    type="button"
                    onClick={onOpenCommanderSettings}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-background/60 px-2.5 text-[12px] text-foreground transition-colors hover:bg-secondary"
                    title="配置主总控模型、思考强度与权限模式"
                  >
                    <Settings2 className="size-3.5 text-muted-foreground" />
                    <span>配置</span>
                  </button>
                  <button
                    type="button"
                    disabled={commanderLaunching}
                    onClick={() => onOpenCommander(cmd ? cmd.root : null)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    <Play className="size-3.5 fill-current" />
                    <span>{commanderLaunching ? '启动中…' : cmd ? '进入总控' : '启动总控'}</span>
                  </button>
                </div>
              </div>
            </div>
          </section>

          {model.empty ? (
            <div className="py-12 text-center text-[13px] text-muted-foreground">
              {model.empty === 'none' ? '暂无其他会话' : '没有匹配的会话'}
            </div>
          ) : null}

          {primaryGroups.map((g) => (
            <GroupSection key={g.path || '__unknown__'} group={g} now={now} onOpenSession={onOpenSession} onNotice={onNotice} />
          ))}

          {collapsedTempGroups.length > 0 ? (
            <section className="space-y-3 border-t border-border/50 pt-3">
              <button
                type="button"
                aria-expanded={tempGroupsOpen}
                onClick={() => setTempGroupsOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 rounded-xl border border-border/55 bg-card/35 px-3.5 py-2 text-left text-[12px] text-muted-foreground transition-colors hover:border-border hover:bg-card/65 hover:text-foreground"
              >
                <span className="flex items-center gap-1.5">
                  {tempGroupsOpen ? (
                    <ChevronDown className="size-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="size-3.5 shrink-0" />
                  )}
                  <Clock className="size-3.5 shrink-0 opacity-75" />
                  <span>
                    {tempGroupsOpen ? '收起临时工作区' : `临时工作区（${collapsedTempGroups.length} 个目录 · ${collapsedTempCards} 个会话）`}
                  </span>
                </span>
              </button>

              {tempGroupsOpen ? (
                <div className="space-y-4">
                  {collapsedTempGroups.map((g) => (
                    <GroupSection key={g.path} group={g} now={now} onOpenSession={onOpenSession} onNotice={onNotice} />
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>
    </main>
  )
}
