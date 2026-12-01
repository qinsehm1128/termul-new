import {
  Bot,
  Brain,
  Cpu,
  Folder,
  Play,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Sparkles,
  Zap
} from 'lucide-react'
import React from 'react'
import { type BoardCard, type BoardModel, sessionPresence } from '@qb/core/board-model'
import type { BoardSession, CommanderConfig } from '@qb/core/types'
import { basename, cn, relTime, shortId, stateInfo } from '@qb/core/utils'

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
            : 'bg-secondary/75 text-muted-foreground'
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

function SessionCard({
  card,
  now,
  onOpen
}: {
  card: BoardCard
  now: number
  onOpen: (s: BoardSession) => void
}) {
  const s = card.root
  const info = stateInfo(s.state)
  const taskAsTitle = !s.title && s.kind !== 'teammate' && !!s.current_task
  const title = s.title || (s.kind === 'teammate' ? s.friendly_name || '子代理' : s.current_task || '未命名会话')
  const taskText = taskAsTitle ? '' : s.current_task || ''

  return (
    <article
      className={cn(
        'overflow-hidden rounded-xl border border-border/75 bg-card transition-colors hover:border-border',
        card.active && 'border-primary/40'
      )}
    >
      <button
        type="button"
        onClick={() => onOpen(s)}
        className="flex w-full flex-col gap-1.5 px-3.5 py-3 text-left transition-colors hover:bg-secondary/25"
      >
        <div className="flex items-center gap-2">
          <StatusDot tone={info.tone} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground" title={`${title}\n${s.session_id}`}>
            {title}
          </span>
          {info.tone !== 'idle' || (s.state && s.state !== 'idle') ? (
            <span
              className={cn(
                'shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                info.tone === 'run'
                  ? 'bg-[color-mix(in_srgb,var(--qb-run)_14%,transparent)] text-[var(--qb-run)]'
                  : info.tone === 'wait'
                    ? 'bg-[color-mix(in_srgb,var(--qb-wait)_15%,transparent)] text-[var(--qb-wait)]'
                    : info.tone === 'fail'
                      ? 'bg-destructive/15 text-destructive'
                      : info.tone === 'done'
                        ? 'bg-primary/12 text-primary'
                        : 'bg-secondary/75 text-muted-foreground'
              )}
            >
              {info.label}
            </span>
          ) : null}
          <PresenceBadge session={s} />
          {s.kind === 'teammate' ? (
            <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[10.5px] text-muted-foreground">子代理</span>
          ) : null}
          {s.model ? (
            <span className="hidden max-w-[140px] shrink-0 truncate font-mono text-[11px] text-muted-foreground sm:inline">
              {s.model}
            </span>
          ) : null}
          <span className="shrink-0 text-[11px] text-muted-foreground">{relTime(s.last_active_ms, now)}</span>
        </div>

        {taskText || (s.todo_total || 0) > 0 ? (
          <div className="flex items-center justify-between gap-3 pl-4">
            <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{taskText}</span>
            <ProgressPill session={s} />
          </div>
        ) : null}
      </button>

      {card.subs.length > 0 ? (
        <div className="border-t border-border/50 bg-background/30 divide-y divide-border/40">
          {card.subs.map((sub) => {
            const subInfo = stateInfo(sub.session.state)
            const name = sub.session.friendly_name || sub.session.title || shortId(sub.session.session_id)
            return (
              <button
                key={sub.session.session_id}
                type="button"
                onClick={() => onOpen(sub.session)}
                style={{ paddingLeft: `${14 + (sub.depth - 1) * 14}px` }}
                className="flex w-full flex-col gap-0.5 py-2 pr-3 text-left text-[12px] transition-colors hover:bg-secondary/30"
              >
                <div className="flex items-center gap-2">
                  <StatusDot tone={subInfo.tone} />
                  <Bot className="size-3 shrink-0 text-muted-foreground" />
                  <span className="font-medium text-foreground">{name}</span>
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-1.5 py-0.5 text-[10px]',
                      subInfo.tone === 'run'
                        ? 'bg-[color-mix(in_srgb,var(--qb-run)_14%,transparent)] text-[var(--qb-run)]'
                        : subInfo.tone === 'wait'
                          ? 'bg-[color-mix(in_srgb,var(--qb-wait)_15%,transparent)] text-[var(--qb-wait)]'
                          : subInfo.tone === 'fail'
                            ? 'bg-destructive/15 text-destructive'
                            : 'bg-secondary text-muted-foreground'
                    )}
                  >
                    {subInfo.label}
                  </span>
                  {sub.session.role ? (
                    <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {sub.session.role}
                    </span>
                  ) : null}
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{sub.session.current_task || ''}</span>
                  <span className="shrink-0 text-[10.5px] text-muted-foreground">{relTime(sub.session.last_active_ms, now)}</span>
                </div>
                {sub.session.output_tail ? (
                  <div className="truncate pl-5 font-mono text-[11px] text-muted-foreground/80">
                    {sub.session.output_tail}
                  </div>
                ) : null}
              </button>
            )
          })}
        </div>
      ) : null}
    </article>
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
  onRetry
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
}) {
  const now = Date.now()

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
    return (
      <main className="flex flex-1 items-center justify-center overflow-auto p-6">
        {renderProblem(problem || { kind: 'connecting', text: '连接中…' })}
      </main>
    )
  }

  const cmd = model.commander
  const cmdInfo = cmd ? stateInfo(cmd.root.state) : null
  const shownModel = cmd?.root.model || commanderConfig.model
  const shownPerm = cmd?.root.permission_mode === 'ask' || commanderConfig.permissionMode === 'ask' ? 'ask' : 'auto'

  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
      {/* Mobile: the directory switcher stays reachable as a horizontal strip. */}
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
        {model.dirs.map((d) => {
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
              <span>{d.path ? basename(d.path) : '未知目录'}</span>
              {d.active > 0 ? (
                <span className="font-mono text-[11px] text-[var(--qb-run)]">{d.active}</span>
              ) : null}
              <span className="font-mono text-[11px]">{d.total}</span>
            </button>
          )
        })}
      </div>

      <nav aria-label="项目目录" className="hidden w-52 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border/60 bg-card/30 p-2.5 md:flex">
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

        {model.dirs.map((d) => {
          const selected = model.selected === d.path
          return (
            <button
              key={d.path || '__unknown__'}
              type="button"
              onClick={() => onSelectDir(d.path)}
              title={d.path || '未知目录'}
              className={cn(
                'flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors',
                selected
                  ? 'bg-primary/14 font-medium text-primary'
                  : 'text-muted-foreground hover:bg-secondary/50 hover:text-foreground'
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <Folder className={cn('size-3.5 shrink-0', d.isProject && 'text-primary')} />
                <span className="truncate">{d.path ? basename(d.path) : '未知目录'}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
                {d.active > 0 ? <span className="text-[var(--qb-run)]">{d.active}</span> : null}
                <span>{d.total}</span>
              </span>
            </button>
          )
        })}
      </nav>

      <div className="min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-7">
        <div className="mx-auto max-w-4xl space-y-6">
          {problem && problem.kind !== 'connecting' ? renderProblem(problem) : null}

          {/* Pinned Hub Commander Hero Card */}
          <section aria-label="主总控">
            <div className="overflow-hidden rounded-2xl border border-primary/35 bg-[color-mix(in_srgb,var(--qb-accent)_6%,var(--qb-surface))] shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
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
                      {cmd?.root.current_task ? (
                        <span className="truncate text-foreground/80">· {cmd.root.current_task}</span>
                      ) : null}
                    </div>
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-2">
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

          {model.groups.map((g) => (
            <section key={g.path || '__unknown__'} className="space-y-2.5">
              <div className="flex items-baseline gap-2.5 px-0.5">
                <h2 className={cn('text-[13px] font-semibold', g.isProject ? 'text-primary' : 'text-foreground')}>
                  {g.path ? basename(g.path) : '未知目录'}
                </h2>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
                  {g.path}
                </span>
              </div>
              <div className="space-y-2">
                {g.cards.map((c) => (
                  <SessionCard key={c.root.session_id} card={c} now={now} onOpen={onOpenSession} />
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </main>
  )
}
