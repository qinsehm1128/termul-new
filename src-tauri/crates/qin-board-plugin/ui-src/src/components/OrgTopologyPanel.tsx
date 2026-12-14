import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeftRight,
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Crown,
  Eye,
  EyeOff,
  FolderGit2,
  HelpCircle,
  History,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  Terminal,
  User,
  Wallet,
  X
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildOrgGraphLayout,
  computeFitViewport,
  computeHighlightedChain,
  type OrgGraphDirection,
  type OrgGraphEdge,
  type OrgGraphNode,
  type OrgGraphUnitBox,
  type OrgNodeFilter,
  type OrgViewport
} from '@qb/core/org-graph-layout'
import {
  actionRequestedBudget,
  autoAttachBadgeMeta,
  formatAgingBadge,
  formatElapsedMs,
  nodeDisplayName,
  nodeDriverBadgeMeta,
  type OrgTopologyState
} from '@qb/core/org-store'
import type {
  OrgActionQueueItem,
  ResolveOrgActionRequest,
  TodoItem
} from '@qb/core/types'
import { cn, errorMessage } from '@qb/core/utils'

const MIN_ZOOM = 0.35
const MAX_ZOOM = 1.85
const ZOOM_STEP = 1.18

function clampZoom(scale: number): number {
  return Number(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale)).toFixed(3))
}

function nodeDotClass(state: string): string {
  switch (state) {
    case 'streaming':
      return 'bg-[var(--qb-run)] qb-dot-pulse'
    case 'waiting_approval':
      return 'bg-destructive'
    case 'blocked':
      return 'bg-[var(--qb-wait)]'
    case 'sleeping':
      return 'bg-[var(--qb-idle)] opacity-60'
    default:
      return 'bg-[var(--qb-idle)]'
  }
}

function tierTag(tier: string, layer: number): string {
  if (tier === 'Manual_Terminal') return '终端'
  if (layer >= 3) return `L${layer} 子代理`
  switch (tier) {
    case 'L0_Commander':
      return 'L0 总控'
    case 'L1_Officer':
      return 'L1 窗口'
    case 'L2_Subagent':
      return layer >= 2 ? `L${layer} 子代理` : 'L2 子代理'
    default:
      return '终端'
  }
}

function driverBadgeClass(tone: 'lead' | 'managed' | 'human'): string {
  switch (tone) {
    case 'lead':
      return 'border-primary/45 bg-primary/15 text-primary font-semibold'
    case 'managed':
      return 'border-[color-mix(in_srgb,var(--qb-run)_42%,transparent)] bg-[color-mix(in_srgb,var(--qb-run)_14%,transparent)] text-[var(--qb-run)] font-medium'
    case 'human':
      return 'border-border/80 bg-secondary/80 text-foreground/85'
  }
}

function UnitContainerBox({
  box,
  onToggleAdhoc
}: {
  box: OrgGraphUnitBox
  onToggleAdhoc?: () => void
}) {
  const isHq = box.kind === 'headquarters'
  const isAdhoc = box.kind === 'adhoc'
  const hasLead = Boolean(box.leadSessionId)

  return (
    <div
      data-testid={`org-unit-${box.unitKey}`}
      data-unit-kind={box.kind}
      data-collapsed={box.collapsed ? 'true' : 'false'}
      style={{
        left: box.x,
        top: box.y,
        width: box.width,
        height: box.height
      }}
      className={cn(
        'pointer-events-none absolute rounded-2xl border transition-colors',
        isHq
          ? 'border-primary/40 bg-primary/[0.045] shadow-xs'
          : isAdhoc
            ? 'border-dashed border-border/75 bg-secondary/25'
            : 'border-border/75 bg-card/45 shadow-xs'
      )}
    >
      <div
        className={cn(
          'flex h-[40px] items-center justify-between gap-2 px-3',
          !box.collapsed && 'border-b border-border/45'
        )}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {isHq ? (
            <Building2 className="size-3.5 shrink-0 text-primary" />
          ) : isAdhoc ? (
            <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <FolderGit2 className="size-3.5 shrink-0 text-primary/85" />
          )}
          <span className="truncate text-[12px] font-semibold tracking-tight text-foreground">
            {box.label}
          </span>
          {!isHq && !isAdhoc && hasLead ? (
            <span
              data-testid={`org-unit-lead-${box.unitKey}`}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-primary/35 bg-primary/12 px-1.5 py-0.2 text-[9.5px] font-medium text-primary"
            >
              <Crown className="size-2.5" />
              <span>主窗</span>
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            data-testid={`org-unit-count-${box.unitKey}`}
            className={cn(
              'rounded-full px-1.5 py-0.2 font-mono text-[10px] tabular-nums',
              box.activeCount > 0
                ? 'bg-[color-mix(in_srgb,var(--qb-run)_16%,transparent)] font-semibold text-[var(--qb-run)]'
                : 'bg-secondary/80 text-muted-foreground'
            )}
          >
            {box.activeCount}/{box.totalCount}
          </span>
          {isAdhoc && onToggleAdhoc ? (
            <button
              type="button"
              data-testid="org-adhoc-toggle"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={onToggleAdhoc}
              className="pointer-events-auto inline-flex h-5 items-center gap-0.5 rounded-md border border-border/70 bg-background/80 px-1.5 text-[10px] text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              {box.collapsed ? (
                <>
                  <ChevronRight className="size-3" />
                  <span>展开</span>
                </>
              ) : (
                <>
                  <ChevronDown className="size-3" />
                  <span>收起</span>
                </>
              )}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

function autoAttachClass(tone: string): string {
  switch (tone) {
    case 'run':
      return 'border-[color-mix(in_srgb,var(--qb-run)_40%,transparent)] bg-[color-mix(in_srgb,var(--qb-run)_12%,transparent)] text-[var(--qb-run)]'
    case 'warn':
      return 'border-[color-mix(in_srgb,var(--qb-wait)_45%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_12%,transparent)] text-[var(--qb-wait)]'
    case 'info':
      return 'border-primary/35 bg-primary/10 text-primary'
    case 'detached':
      return 'border-border/80 bg-secondary/70 text-muted-foreground'
    default:
      return 'border-border/60 bg-background/50 text-muted-foreground'
  }
}

function edgeStroke(edge: OrgGraphEdge): {
  stroke: string
  dash?: string
  width: number
  marker: string
  animated: boolean
} {
  if (edge.blocked) {
    return {
      stroke: 'var(--qb-danger)',
      dash: edge.kind === 'cross_window' ? '6 4' : undefined,
      width: 2.2,
      marker: 'url(#qb-arrow-blocked)',
      animated: false
    }
  }
  if (edge.kind === 'cross_window') {
    return {
      stroke: 'var(--qb-accent)',
      dash: '6 4',
      width: 1.8,
      marker: 'url(#qb-arrow-cross)',
      animated: edge.active
    }
  }
  if (edge.kind === 'blackboard') {
    return {
      stroke: 'color-mix(in srgb, var(--qb-accent) 82%, var(--qb-ink))',
      dash: '2 4',
      width: 1.7,
      marker: 'url(#qb-arrow-blackboard)',
      animated: edge.active
    }
  }
  if (edge.kind === 'watch') {
    return {
      stroke: 'var(--qb-wait)',
      dash: '4 4',
      width: 1.4,
      marker: 'url(#qb-arrow-watch)',
      animated: false
    }
  }
  if (edge.active) {
    return {
      stroke: 'var(--qb-run)',
      width: 2,
      marker: 'url(#qb-arrow-active)',
      animated: true
    }
  }
  return {
    stroke: 'color-mix(in srgb, var(--qb-muted) 58%, transparent)',
    width: 1.5,
    marker: 'url(#qb-arrow-dispatch)',
    animated: false
  }
}

/** Shared 1-click approval / budget / ask card (reused by NodeInspectDrawer & pending tray). */
export function OrgActionCard({
  item,
  nodeName,
  nowMs,
  resolving,
  onResolve,
  onInspectNode
}: {
  item: OrgActionQueueItem
  nodeName: string
  nowMs: number
  resolving: boolean
  onResolve: (req: ResolveOrgActionRequest) => Promise<void>
  onInspectNode: (sessionId: string) => void
}) {
  const budget = actionRequestedBudget(item)
  const aging = formatAgingBadge(item.created_at_ms, nowMs)
  const [answerText, setAnswerText] = useState('')
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string>>({})
  const [toolSteps, setToolSteps] = useState(budget.toolSteps ?? 20)
  const [stallMinutes, setStallMinutes] = useState(budget.stallMinutes ?? 10)

  const kindLabel =
    item.kind === 'child_budget'
      ? '预算申请'
      : item.kind === 'ask'
        ? '等待回答'
        : item.kind === 'child_permission'
          ? '子代理审批'
          : '权限审批'

  const KindIcon =
    item.kind === 'child_budget' ? Wallet : item.kind === 'ask' ? HelpCircle : ShieldAlert

  const submitAsk = () => {
    const parts: string[] = []
    if (item.questions?.length) {
      for (const q of item.questions) {
        const picked = selectedOptions[q.key]
        if (picked) parts.push(`${q.key}: ${picked}`)
      }
    }
    if (answerText.trim()) parts.push(answerText.trim())
    const message = parts.join('\n').trim()
    if (!message || resolving) return
    void onResolve({
      action_id: item.action_id,
      kind: item.kind,
      session_id: item.session_id,
      decision: 'answer',
      message
    })
  }

  return (
    <div
      data-testid={`org-action-${item.action_id}`}
      className={cn(
        'rounded-xl border bg-background/85 p-2.5 shadow-xs',
        aging.tone === 'urgent'
          ? 'border-destructive/60 bg-destructive/5'
          : aging.tone === 'warm'
            ? 'border-[color-mix(in_srgb,var(--qb-wait)_55%,transparent)]'
            : 'border-border/80'
      )}
    >
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => onInspectNode(item.session_id)}
          className="flex min-w-0 items-center gap-1.5 text-left hover:text-primary"
          title={`查看节点 ${nodeName}`}
        >
          <KindIcon
            className={cn(
              'size-3.5 shrink-0',
              item.kind === 'ask'
                ? 'text-primary'
                : aging.tone === 'urgent'
                  ? 'text-destructive'
                  : 'text-[var(--qb-wait)]'
            )}
          />
          <span className="truncate text-[12px] font-semibold text-foreground">{nodeName}</span>
          <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {kindLabel}
          </span>
        </button>
        <span
          className={cn(
            'shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px]',
            aging.tone === 'urgent'
              ? 'bg-destructive/15 font-semibold text-destructive'
              : aging.tone === 'warm'
                ? 'bg-[color-mix(in_srgb,var(--qb-wait)_18%,transparent)] text-[var(--qb-wait)]'
                : 'text-muted-foreground'
          )}
        >
          {aging.label}
        </span>
      </div>

      {item.tool_name ? (
        <div className="mt-1 font-mono text-[11px] font-medium text-primary">{item.tool_name}</div>
      ) : null}
      {item.summary ? (
        <div className="mt-0.5 break-words text-[11.5px] leading-snug text-foreground/90">{item.summary}</div>
      ) : null}

      {item.kind === 'child_budget' ? (
        <div className="mt-2 space-y-2">
          <div className="flex items-center gap-2 text-[11px]">
            <label className="inline-flex items-center gap-1 text-muted-foreground">
              <span>步数</span>
              <input
                type="number"
                min={1}
                max={200}
                value={toolSteps}
                disabled={resolving}
                onChange={(e) => setToolSteps(Math.max(1, Number(e.target.value) || 1))}
                className="h-6 w-14 rounded-md border border-border bg-card px-1.5 font-mono text-[11px] text-foreground outline-none focus:border-primary/60"
              />
            </label>
            <label className="inline-flex items-center gap-1 text-muted-foreground">
              <span>分钟</span>
              <input
                type="number"
                min={1}
                max={120}
                value={stallMinutes}
                disabled={resolving}
                onChange={(e) => setStallMinutes(Math.max(1, Number(e.target.value) || 1))}
                className="h-6 w-14 rounded-md border border-border bg-card px-1.5 font-mono text-[11px] text-foreground outline-none focus:border-primary/60"
              />
            </label>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={resolving}
              onClick={() =>
                void onResolve({
                  action_id: item.action_id,
                  kind: item.kind,
                  session_id: item.session_id,
                  decision: 'approve',
                  tool_steps: toolSteps,
                  stall_minutes: stallMinutes
                })
              }
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-primary px-2 py-1 text-[11.5px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {resolving ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
              <span>批准预算</span>
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() =>
                void onResolve({
                  action_id: item.action_id,
                  kind: item.kind,
                  session_id: item.session_id,
                  decision: 'deny'
                })
              }
              className="inline-flex items-center justify-center gap-1 rounded-lg border border-border bg-secondary/60 px-2.5 py-1 text-[11.5px] text-foreground hover:bg-secondary disabled:opacity-50"
            >
              <X className="size-3" />
              <span>拒绝</span>
            </button>
          </div>
        </div>
      ) : item.kind === 'ask' ? (
        <div className="mt-2 space-y-1.5">
          {item.questions?.map((q) => (
            <div key={q.key} className="space-y-1">
              <div className="text-[11px] font-medium text-foreground">{q.question}</div>
              {q.options?.length ? (
                <div className="flex flex-wrap gap-1">
                  {q.options.map((opt) => {
                    const picked = selectedOptions[q.key] === opt
                    return (
                      <button
                        key={opt}
                        type="button"
                        disabled={resolving}
                        onClick={() =>
                          setSelectedOptions((prev) => ({
                            ...prev,
                            [q.key]: picked ? '' : opt
                          }))
                        }
                        className={cn(
                          'rounded-md border px-2 py-0.5 text-[11px] transition-colors',
                          picked
                            ? 'border-primary bg-primary/15 font-medium text-primary'
                            : 'border-border/70 bg-secondary/40 text-foreground hover:bg-secondary'
                        )}
                      >
                        {opt}
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          ))}
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              aria-label={`回复 ${nodeName}`}
              value={answerText}
              disabled={resolving}
              onChange={(e) => setAnswerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  submitAsk()
                }
              }}
              placeholder="输入回复…"
              className="h-7 min-w-0 flex-1 rounded-lg border border-border/80 bg-card px-2 text-[11.5px] text-foreground outline-none focus:border-primary/60"
            />
            <button
              type="button"
              disabled={resolving || (!answerText.trim() && !Object.values(selectedOptions).some(Boolean))}
              onClick={submitAsk}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-primary px-2.5 text-[11.5px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
            >
              {resolving ? <Loader2 className="size-3 animate-spin" /> : <Send className="size-3" />}
              <span>回复</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-2 flex items-center gap-1.5">
          <button
            type="button"
            disabled={resolving}
            onClick={() =>
              void onResolve({
                action_id: item.action_id,
                kind: item.kind,
                session_id: item.session_id,
                decision: 'approve',
                scope: 'once'
              })
            }
            className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-primary px-2 py-1 text-[11.5px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {resolving ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
            <span>批准</span>
          </button>
          <button
            type="button"
            disabled={resolving}
            onClick={() =>
              void onResolve({
                action_id: item.action_id,
                kind: item.kind,
                session_id: item.session_id,
                decision: 'approve',
                scope: 'run'
              })
            }
            className="inline-flex items-center justify-center rounded-lg border border-primary/40 bg-primary/10 px-2 py-1 text-[11px] font-medium text-primary hover:bg-primary/20 disabled:opacity-50"
          >
            本轮放行
          </button>
          <button
            type="button"
            disabled={resolving}
            onClick={() =>
              void onResolve({
                action_id: item.action_id,
                kind: item.kind,
                session_id: item.session_id,
                decision: 'deny'
              })
            }
            className="inline-flex items-center justify-center gap-1 rounded-lg border border-border bg-secondary/60 px-2 py-1 text-[11.5px] text-foreground hover:bg-secondary disabled:opacity-50"
          >
            <X className="size-3" />
            <span>拒绝</span>
          </button>
        </div>
      )}
    </div>
  )
}

function GraphNodeCard({
  gNode,
  isCurrentSession,
  isSelected,
  isHighlighted,
  isDimmed,
  onHover,
  onSelect
}: {
  gNode: OrgGraphNode
  isCurrentSession: boolean
  isSelected: boolean
  isHighlighted: boolean
  isDimmed: boolean
  onHover: (id: string | null) => void
  onSelect: (gNode: OrgGraphNode) => void
}) {
  if (gNode.kind === 'blackboard' && gNode.blackboard) {
    const bb = gNode.blackboard
    return (
      <div
        data-testid={`org-blackboard-node-${bb.boardKey}`}
        data-highlighted={isHighlighted ? 'true' : 'false'}
        data-dimmed={isDimmed ? 'true' : 'false'}
        onMouseEnter={() => onHover(gNode.id)}
        onMouseLeave={() => onHover(null)}
        style={{
          left: gNode.x,
          top: gNode.y,
          width: gNode.width,
          height: gNode.height
        }}
        className={cn(
          'absolute flex flex-col justify-between rounded-xl border border-dashed px-2.5 py-2 transition-[opacity,border-color,box-shadow,transform] duration-150 select-none',
          'border-primary/50 bg-card/90 shadow-sm backdrop-blur-xs',
          isHighlighted && 'border-primary ring-2 ring-primary/30 shadow-md',
          isDimmed && 'opacity-25'
        )}
      >
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1">
            <Radio className="size-3 shrink-0 text-primary" />
            <span className="truncate font-mono text-[11px] font-semibold text-foreground">
              {bb.boardKey}
            </span>
          </div>
          <span className="shrink-0 rounded bg-secondary px-1 py-0.2 font-mono text-[9.5px] text-muted-foreground">
            R{bb.round}/{bb.maxRounds}
          </span>
        </div>
        <div className="flex items-center justify-between text-[10px]">
          <span
            className={cn(
              'inline-flex items-center gap-0.5 rounded px-1 py-0.2 font-mono',
              bb.visibility === 'blind'
                ? 'bg-[color-mix(in_srgb,var(--qb-wait)_16%,transparent)] text-[var(--qb-wait)]'
                : 'bg-[color-mix(in_srgb,var(--qb-run)_16%,transparent)] text-[var(--qb-run)]'
            )}
          >
            {bb.visibility === 'blind' ? <EyeOff className="size-2.5" /> : <Eye className="size-2.5" />}
            <span>{bb.visibility}</span>
          </span>
          <span className="font-mono text-muted-foreground">{bb.members.length} 成员</span>
        </div>
      </div>
    )
  }

  const node = gNode.node!
  const isManual = node.tier === 'Manual_Terminal'
  const autoBadge = isManual ? autoAttachBadgeMeta(node.escalation_tier) : null
  const driverBadge = nodeDriverBadgeMeta(node.driver, gNode.isUnitLead)
  const pendingCount = gNode.pendingActions.length
  const elapsedText = formatElapsedMs(node.elapsed_ms)
  const showRepoChip = Boolean(gNode.repoLabel && gNode.repoLabel !== gNode.unitLabel)

  return (
    <button
      type="button"
      data-testid={`org-node-${node.session_id}`}
      data-node-tier={node.tier}
      data-node-layer={String(gNode.layer)}
      data-node-driver={node.driver || ''}
      data-highlighted={isHighlighted ? 'true' : 'false'}
      data-dimmed={isDimmed ? 'true' : 'false'}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseEnter={() => onHover(gNode.id)}
      onMouseLeave={() => onHover(null)}
      onClick={() => onSelect(gNode)}
      style={{
        left: gNode.x,
        top: gNode.y,
        width: gNode.width,
        height: gNode.height
      }}
      className={cn(
        'group absolute flex cursor-pointer flex-col justify-between rounded-xl border px-3 py-2 text-left transition-[opacity,border-color,box-shadow,transform] duration-150 select-none',
        'bg-card/95 shadow-sm backdrop-blur-xs hover:-translate-y-0.5 hover:shadow-md',
        gNode.blocked
          ? 'border-destructive/75 shadow-[0_0_16px_color-mix(in_srgb,var(--qb-danger)_24%,transparent)]'
          : gNode.active
            ? 'border-[color-mix(in_srgb,var(--qb-run)_60%,transparent)] shadow-[0_0_14px_color-mix(in_srgb,var(--qb-run)_18%,transparent)]'
            : gNode.isUnitLead
              ? 'border-primary/45 hover:border-primary'
              : 'border-border/80 hover:border-primary/50',
        (isSelected || isHighlighted) && 'ring-2 ring-primary/45 border-primary',
        isCurrentSession && !gNode.blocked && 'border-primary/70',
        isDimmed && 'opacity-25'
      )}
    >
      {/* Top row: status dot + title + pending / driver / tier badge */}
      <div className="flex items-center gap-1.5">
        <span className={cn('size-2.5 shrink-0 rounded-full', nodeDotClass(node.state))} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground group-hover:text-primary">
          {gNode.label}
        </span>
        {pendingCount > 0 ? (
          <span
            data-testid={`org-node-pending-${node.session_id}`}
            className="shrink-0 rounded-full bg-destructive px-1.5 py-0.5 font-mono text-[10px] font-semibold text-destructive-foreground"
          >
            {pendingCount} 待审
          </span>
        ) : driverBadge ? (
          <span
            data-testid={`org-driver-badge-${node.session_id}`}
            className={cn(
              'inline-flex shrink-0 items-center gap-0.5 rounded border px-1.5 py-0.5 text-[9.5px]',
              driverBadgeClass(driverBadge.tone)
            )}
          >
            {driverBadge.tone === 'lead' ? (
              <Crown className="size-2.5" />
            ) : driverBadge.tone === 'human' ? (
              <User className="size-2.5" />
            ) : null}
            <span>{driverBadge.label}</span>
          </span>
        ) : (
          <span
            data-testid={`org-node-badge-${node.session_id}`}
            className="shrink-0 rounded bg-secondary/85 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
          >
            {isManual ? (
              <span className="inline-flex items-center gap-0.5">
                <Terminal className="size-2.5" />
                <span>终端</span>
              </span>
            ) : (
              tierTag(node.tier, gNode.layer)
            )}
          </span>
        )}
      </div>

      {/* Middle row: active task / status */}
      <div className="truncate text-[11.5px] leading-snug text-muted-foreground">
        {node.active_task?.trim() || (node.role ? `角色 · ${node.role}` : node.state)}
      </div>

      {/* Bottom row: compact metadata chips */}
      <div className="flex items-center gap-1.5 overflow-hidden">
        {showRepoChip ? (
          <span className="inline-flex min-w-0 max-w-[96px] items-center gap-0.5 truncate rounded bg-secondary/75 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85">
            <FolderGit2 className="size-2.5 shrink-0 text-primary/80" />
            <span className="truncate">{gNode.repoLabel}</span>
          </span>
        ) : null}
        {autoBadge ? (
          <span
            data-testid={`org-auto-badge-${node.session_id}`}
            className={cn(
              'shrink-0 rounded border px-1 py-0.5 font-mono text-[9.5px]',
              autoAttachClass(autoBadge.tone)
            )}
          >
            {autoBadge.label}
          </span>
        ) : null}
        {node.shared_dirty_contention ? (
          <span
            data-testid={`org-dirty-${node.session_id}`}
            className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[color-mix(in_srgb,var(--qb-wait)_18%,transparent)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--qb-wait)]"
          >
            <AlertTriangle className="size-2.5" />
            <span>脏树</span>
          </span>
        ) : null}
        {typeof node.budget_pct === 'number' && Number.isFinite(node.budget_pct) ? (
          <span className="shrink-0 rounded bg-secondary/75 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
            {Math.round(node.budget_pct)}%
          </span>
        ) : null}
        {node.todos_total > 0 ? (
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
            {node.todos_done}/{node.todos_total}
          </span>
        ) : null}
        {elapsedText ? (
          <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground/85">
            {elapsedText}
          </span>
        ) : null}
      </div>
    </button>
  )
}

export function OrgTopologyPanel({
  state,
  activeSessionId,
  onResync,
  onResolveAction,
  onInspectNode,
  onLoadNodeTodos: _onLoadNodeTodos,
  onNotice
}: {
  state: OrgTopologyState
  activeSessionId?: string | null
  onResync: () => void
  onResolveAction: (req: ResolveOrgActionRequest) => Promise<void>
  onInspectNode: (sessionId: string) => void
  onLoadNodeTodos: (sessionId: string) => Promise<TodoItem[]>
  onNotice?: (message: string) => void
}) {
  const [filter, setFilter] = useState<OrgNodeFilter>('all')
  const [direction, setDirection] = useState<OrgGraphDirection>('TB')
  const [showHistory, setShowHistory] = useState(false)
  const [collapseAdhoc, setCollapseAdhoc] = useState(true)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [actionsExpanded, setActionsExpanded] = useState(false)
  const [clockNow, setClockNow] = useState(() => Date.now())

  const canvasRef = useRef<HTMLDivElement | null>(null)
  const [canvasSize, setCanvasSize] = useState({ width: 420, height: 420 })
  const [viewport, setViewport] = useState<OrgViewport>({ x: 12, y: 12, scale: 1 })
  const userPannedRef = useRef(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)
  const [dragging, setDragging] = useState(false)

  const hasActions = state.actionQueue.length > 0
  useEffect(() => {
    if (!hasActions) {
      setActionsExpanded(false)
      return
    }
    setClockNow(Date.now())
    const timer = window.setInterval(() => setClockNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [hasActions])

  // Track canvas size for responsive Fit View across mobile/narrow side panel and wide desktop
  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const measure = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setCanvasSize({ width: rect.width, height: rect.height })
      }
    }
    measure()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure)
      ro.observe(el)
      return () => ro.disconnect()
    }
    return undefined
  }, [])

  const layout = useMemo(
    () =>
      buildOrgGraphLayout(state.nodes, state.edges, state.actionQueue, {
        direction,
        filter,
        hideHistory: !showHistory && filter === 'all',
        activeSessionId,
        units: state.units,
        collapseAdhoc
      }),
    [
      state.nodes,
      state.edges,
      state.actionQueue,
      state.units,
      direction,
      filter,
      showHistory,
      collapseAdhoc,
      activeSessionId
    ]
  )

  const fitView = useCallback(() => {
    userPannedRef.current = false
    setViewport(
      computeFitViewport(layout.bounds, canvasSize.width, canvasSize.height, {
        focusBounds: layout.focusBounds
      })
    )
  }, [layout.bounds, layout.focusBounds, canvasSize.width, canvasSize.height])

  // Auto-fit whenever topology direction, filter, or first snapshot changes (unless user manually panned)
  useEffect(() => {
    if (userPannedRef.current) return
    setViewport(
      computeFitViewport(layout.bounds, canvasSize.width, canvasSize.height, {
        focusBounds: layout.focusBounds
      })
    )
  }, [layout.bounds, layout.focusBounds, canvasSize.width, canvasSize.height])

  const focusId = hoveredId ?? selectedId
  const highlighted = useMemo(
    () => computeHighlightedChain(focusId, layout.edges),
    [focusId, layout.edges]
  )
  const hasFocus = Boolean(focusId && layout.nodeById.has(focusId))

  const counts = useMemo(() => {
    let running = 0
    let blocked = 0
    for (const n of state.nodes) {
      if (n.state === 'streaming') running += 1
      if (n.state === 'blocked' || n.state === 'waiting_approval') blocked += 1
    }
    return { all: state.nodes.length, running, blocked }
  }, [state.nodes])

  const resolvingSet = useMemo(() => new Set(state.resolvingActionIds), [state.resolvingActionIds])
  const nodeNameMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const n of state.nodes) map.set(n.session_id, nodeDisplayName(n, n.session_id))
    return map
  }, [state.nodes])

  const handleResolve = useCallback(
    async (req: ResolveOrgActionRequest) => {
      try {
        await onResolveAction(req)
      } catch (err) {
        onNotice?.(`操作失败：${errorMessage(err)}`)
      }
    },
    [onResolveAction, onNotice]
  )

  const handleZoomBy = useCallback(
    (factor: number, pivot?: { x: number; y: number }) => {
      userPannedRef.current = true
      setViewport((prev) => {
        const nextScale = clampZoom(prev.scale * factor)
        if (nextScale === prev.scale) return prev
        const cx = pivot ? pivot.x : canvasSize.width / 2
        const cy = pivot ? pivot.y : canvasSize.height / 2
        const ratio = nextScale / prev.scale
        return {
          x: Math.round(cx - (cx - prev.x) * ratio),
          y: Math.round(cy - (cy - prev.y) * ratio),
          scale: nextScale
        }
      })
    },
    [canvasSize.width, canvasSize.height]
  )

  const handleCanvasWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      e.preventDefault()
      const rect = e.currentTarget.getBoundingClientRect()
      const pivot = { x: e.clientX - rect.left, y: e.clientY - rect.top }
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1
      handleZoomBy(factor, pivot)
    },
    [handleZoomBy]
  )

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: viewport.x,
        originY: viewport.y
      }
      setDragging(true)
      e.currentTarget.setPointerCapture?.(e.pointerId)
    },
    [viewport.x, viewport.y]
  )

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    userPannedRef.current = true
    const dx = e.clientX - drag.startX
    const dy = e.clientY - drag.startY
    setViewport((prev) => ({
      ...prev,
      x: Math.round(drag.originX + dx),
      y: Math.round(drag.originY + dy)
    }))
  }, [])

  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    setDragging(false)
    e.currentTarget.releasePointerCapture?.(e.pointerId)
  }, [])

  const handleSelectNode = useCallback(
    (gNode: OrgGraphNode) => {
      if (gNode.kind !== 'agent') return
      setSelectedId(gNode.id)
      onInspectNode(gNode.id)
    },
    [onInspectNode]
  )

  const handleDirectionToggle = useCallback(() => {
    userPannedRef.current = false
    setDirection((prev) => (prev === 'TB' ? 'LR' : 'TB'))
  }, [])

  const handleHistoryToggle = useCallback(() => {
    userPannedRef.current = false
    setShowHistory((prev) => !prev)
  }, [])

  const handleAdhocToggle = useCallback(() => {
    userPannedRef.current = false
    setCollapseAdhoc((prev) => !prev)
  }, [])

  const handleFilterChange = useCallback((next: OrgNodeFilter) => {
    userPannedRef.current = false
    setFilter(next)
  }, [])

  if (state.status === 'unsupported') {
    return (
      <div className="p-4 text-center text-[12px] text-muted-foreground">
        当前 qin-code 版本暂不支持实时组织拓扑协议
      </div>
    )
  }

  return (
    <div
      data-testid="org-topology-panel"
      className="flex h-full min-h-[360px] flex-1 flex-col overflow-hidden"
    >
      {/* Top Toolbar: filter pills + direction toggle + resync */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border/60 bg-card/55 px-2.5 py-2">
        <div
          className="inline-flex items-center rounded-lg border border-border/60 bg-background/60 p-0.5 text-[10.5px]"
          role="group"
          aria-label="节点筛选"
        >
          {(
            [
              ['all', `全部 ${counts.all}`],
              ['running', `活跃 ${counts.running}`],
              ['blocked', `阻塞 ${counts.blocked}`]
            ] as const
          ).map(([id, text]) => (
            <button
              key={id}
              type="button"
              data-testid={`org-filter-${id}`}
              aria-pressed={filter === id}
              onClick={() => handleFilterChange(id)}
              className={cn(
                'rounded-md px-2 py-0.5 font-medium transition-colors',
                filter === id
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {text}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1">
          {layout.hiddenHistoryCount > 0 || showHistory ? (
            <button
              type="button"
              data-testid="org-history-toggle"
              aria-pressed={showHistory}
              onClick={handleHistoryToggle}
              className={cn(
                'inline-flex h-6 items-center gap-1 rounded-md border px-1.5 text-[10.5px] transition-colors',
                showHistory
                  ? 'border-primary/45 bg-primary/15 text-primary'
                  : 'border-border/60 bg-background/60 text-muted-foreground hover:bg-secondary hover:text-foreground'
              )}
              title={showHistory ? '折叠已休眠历史子代理' : '展开全部历史子代理'}
            >
              <History className="size-3" />
              <span>{showHistory ? '隐藏历史' : `历史 +${layout.hiddenHistoryCount}`}</span>
            </button>
          ) : null}
          <button
            type="button"
            data-testid="org-direction-toggle"
            onClick={handleDirectionToggle}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-border/60 bg-background/60 px-1.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            title={direction === 'TB' ? '切换为左右链路排布' : '切换为上下分层排布'}
          >
            {direction === 'TB' ? (
              <ArrowDownUp className="size-3" />
            ) : (
              <ArrowLeftRight className="size-3" />
            )}
            <span>{direction === 'TB' ? '纵向' : '横向'}</span>
          </button>
          <button
            type="button"
            onClick={onResync}
            className="inline-flex size-6 items-center justify-center rounded-md border border-border/60 bg-background/60 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            title="刷新拓扑"
            aria-label="刷新拓扑"
          >
            <RefreshCw
              className={cn(
                'size-3',
                (state.status === 'subscribing' || state.status === 'resyncing') && 'animate-spin'
              )}
            />
          </button>
        </div>
      </div>

      {/* Compact P0 Pending Approvals Banner + Expandable Drawer (never blocks graph by default) */}
      {state.actionQueue.length > 0 ? (
        <div
          data-testid="org-action-queue"
          className="shrink-0 border-b border-destructive/35 bg-destructive/8"
        >
          <button
            type="button"
            data-testid="org-action-queue-toggle"
            onClick={() => setActionsExpanded((v) => !v)}
            className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11.5px] font-medium text-destructive transition-colors hover:bg-destructive/12"
          >
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block size-2 rounded-full bg-destructive" />
              <span>待我拍板</span>
              <span className="rounded-full bg-destructive px-1.5 py-0.2 font-mono text-[10px] text-destructive-foreground">
                {state.actionQueue.length}
              </span>
            </span>
            {actionsExpanded ? (
              <ChevronDown className="size-3.5" />
            ) : (
              <ChevronRight className="size-3.5" />
            )}
          </button>
          {actionsExpanded ? (
            <div className="max-h-60 space-y-2 overflow-y-auto border-t border-destructive/20 p-2">
              {state.actionQueue.map((item) => (
                <OrgActionCard
                  key={item.action_id}
                  item={item}
                  nodeName={nodeNameMap.get(item.session_id) || item.session_id}
                  nowMs={clockNow}
                  resolving={resolvingSet.has(item.action_id)}
                  onResolve={handleResolve}
                  onInspectNode={onInspectNode}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {state.error ? (
        <div className="shrink-0 border-b border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
          {state.error}
        </div>
      ) : null}

      {/* Interactive Node-Edge Topology Graph Canvas */}
      <div
        ref={canvasRef}
        data-testid="org-topology-canvas"
        onWheel={handleCanvasWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onClick={(e) => {
          if (e.target === e.currentTarget) setSelectedId(null)
        }}
        className={cn(
          'qb-topo-grid relative min-h-0 flex-1 overflow-hidden touch-none select-none',
          dragging ? 'cursor-grabbing' : 'cursor-grab'
        )}
      >
        {layout.nodes.length === 0 && layout.unitBoxes.length === 0 ? (
          <div className="flex h-full items-center justify-center p-4 text-[12px] text-muted-foreground">
            {state.status === 'subscribing' ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="size-3.5 animate-spin text-primary" />
                <span>连接组织拓扑…</span>
              </span>
            ) : filter === 'all' ? (
              '暂无活跃拓扑节点'
            ) : (
              '当前筛选无匹配节点'
            )}
          </div>
        ) : (
          <div
            data-testid="org-topology-stage"
            className="pointer-events-none absolute left-0 top-0 origin-top-left"
            style={{
              width: Math.max(layout.bounds.maxX + 80, 600),
              height: Math.max(layout.bounds.maxY + 80, 480),
              transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale})`
            }}
          >
            {/* Unit Container Boxes Layer (behind edges and cards) */}
            {layout.unitBoxes.length > 0 ? (
              <div data-testid="org-topology-units" className="pointer-events-none absolute inset-0">
                {layout.unitBoxes.map((box) => (
                  <UnitContainerBox
                    key={box.unitKey}
                    box={box}
                    onToggleAdhoc={box.kind === 'adhoc' ? handleAdhocToggle : undefined}
                  />
                ))}
              </div>
            ) : null}

            {/* Directed SVG Edges Layer */}
            <svg
              data-testid="org-topology-edges"
              className="pointer-events-none absolute left-0 top-0 overflow-visible"
              width={Math.max(layout.bounds.maxX + 80, 600)}
              height={Math.max(layout.bounds.maxY + 80, 480)}
              aria-hidden="true"
            >
              <defs>
                {(
                  [
                    ['qb-arrow-dispatch', 'color-mix(in srgb, var(--qb-muted) 68%, transparent)'],
                    ['qb-arrow-active', 'var(--qb-run)'],
                    ['qb-arrow-cross', 'var(--qb-accent)'],
                    ['qb-arrow-blackboard', 'var(--qb-accent)'],
                    ['qb-arrow-watch', 'var(--qb-wait)'],
                    ['qb-arrow-blocked', 'var(--qb-danger)']
                  ] as const
                ).map(([id, fill]) => (
                  <marker
                    key={id}
                    id={id}
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth="6.5"
                    markerHeight="6.5"
                    orient="auto-start-reverse"
                  >
                    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill={fill} />
                  </marker>
                ))}
              </defs>

              {layout.edges.map((edge) => {
                const style = edgeStroke(edge)
                const isEdgeHighlighted = hasFocus && highlighted.edgeIds.has(edge.id)
                const isEdgeDimmed = hasFocus && !isEdgeHighlighted
                return (
                  <g
                    key={edge.id}
                    data-testid={`org-edge-${edge.id}`}
                    data-edge-kind={edge.kind}
                    data-highlighted={isEdgeHighlighted ? 'true' : 'false'}
                    data-dimmed={isEdgeDimmed ? 'true' : 'false'}
                    style={{
                      opacity: isEdgeDimmed ? 0.18 : 1,
                      transition: 'opacity 150ms ease'
                    }}
                  >
                    {/* Soft glow backing for active or highlighted edges */}
                    {style.animated || edge.blocked || isEdgeHighlighted ? (
                      <path
                        d={edge.path}
                        fill="none"
                        stroke={style.stroke}
                        strokeWidth={style.width + 3}
                        strokeOpacity={edge.blocked ? 0.24 : 0.18}
                        strokeLinecap="round"
                      />
                    ) : null}
                    <path
                      d={edge.path}
                      fill="none"
                      stroke={style.stroke}
                      strokeWidth={isEdgeHighlighted ? style.width + 0.7 : style.width}
                      strokeDasharray={style.animated && !style.dash ? '8 4' : style.dash}
                      strokeLinecap="round"
                      markerEnd={style.marker}
                      className={style.animated ? 'qb-edge-flow' : undefined}
                    />
                    {edge.label ? (
                      <g transform={`translate(${edge.labelX.toFixed(1)}, ${edge.labelY.toFixed(1)})`}>
                        <rect
                          x={-16}
                          y={-9}
                          width={32}
                          height={18}
                          rx={6}
                          fill="var(--qb-surface)"
                          stroke={style.stroke}
                          strokeWidth={1}
                          strokeOpacity={0.75}
                        />
                        <text
                          textAnchor="middle"
                          dominantBaseline="central"
                          fontSize="9.5"
                          fontFamily="ui-monospace, SFMono-Regular, monospace"
                          fill="var(--qb-ink)"
                        >
                          {edge.label}
                        </text>
                      </g>
                    ) : null}
                  </g>
                )
              })}
            </svg>

            {/* Interactive HTML Node Cards Layer */}
            <div data-testid="org-topology-nodes" className="pointer-events-auto absolute inset-0">
              {layout.nodes.map((gNode) => {
                const isNodeHighlighted = hasFocus && highlighted.nodeIds.has(gNode.id)
                const isNodeDimmed = hasFocus && !isNodeHighlighted
                return (
                  <GraphNodeCard
                    key={gNode.id}
                    gNode={gNode}
                    isCurrentSession={gNode.id === activeSessionId}
                    isSelected={gNode.id === selectedId}
                    isHighlighted={isNodeHighlighted}
                    isDimmed={isNodeDimmed}
                    onHover={setHoveredId}
                    onSelect={handleSelectNode}
                  />
                )
              })}
            </div>
          </div>
        )}

        {/* Bottom-left minimalist legend */}
        <div
          data-testid="org-topology-legend"
          onPointerDown={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute bottom-2 left-2 flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-card/85 px-2 py-1 text-[10px] text-muted-foreground shadow-sm backdrop-blur-xs"
        >
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 rounded-full bg-[var(--qb-run)]" />
            <span>活跃</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 border-t border-dashed border-primary" />
            <span>跨窗</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 border-t border-dotted border-primary" />
            <span>黑板</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-0.5 w-3 rounded-full bg-destructive" />
            <span>阻塞</span>
          </span>
        </div>

        {/* Bottom-right Zoom & Fit View controls */}
        <div
          data-testid="org-topology-controls"
          onPointerDown={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute bottom-2 right-2 inline-flex items-center gap-0.5 rounded-lg border border-border/60 bg-card/85 p-0.5 text-[10.5px] text-muted-foreground shadow-sm backdrop-blur-xs"
        >
          <button
            type="button"
            data-testid="org-zoom-out"
            onClick={() => handleZoomBy(1 / ZOOM_STEP)}
            className="inline-flex size-6 items-center justify-center rounded-md hover:bg-secondary hover:text-foreground"
            title="缩小"
            aria-label="缩小画布"
          >
            <Minus className="size-3" />
          </button>
          <span
            data-testid="org-zoom-readout"
            className="w-10 text-center font-mono text-[10px] tabular-nums text-foreground"
          >
            {Math.round(viewport.scale * 100)}%
          </span>
          <button
            type="button"
            data-testid="org-zoom-in"
            onClick={() => handleZoomBy(ZOOM_STEP)}
            className="inline-flex size-6 items-center justify-center rounded-md hover:bg-secondary hover:text-foreground"
            title="放大"
            aria-label="放大画布"
          >
            <Plus className="size-3" />
          </button>
          <div className="mx-0.5 h-3.5 w-px bg-border/60" />
          <button
            type="button"
            data-testid="org-fit-view"
            onClick={fitView}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[10px] hover:bg-secondary hover:text-foreground"
            title="自适应居中"
            aria-label="自适应居中"
          >
            <Maximize2 className="size-3" />
            <span>居中</span>
          </button>
        </div>
      </div>
    </div>
  )
}
