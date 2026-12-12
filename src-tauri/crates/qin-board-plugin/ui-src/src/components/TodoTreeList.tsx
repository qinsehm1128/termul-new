import { CheckCircle2, ChevronDown, ChevronRight, Circle, Loader2, XCircle } from 'lucide-react'
import React, { useMemo, useState } from 'react'
import { buildTodoTree, type TodoTreeNode } from '@qb/core/org-store'
import type { TodoItem } from '@qb/core/types'
import { cn } from '@qb/core/utils'

function TodoStatusIcon({ status }: { status: string }) {
  if (status === 'in_progress') {
    return <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-[var(--qb-run)]" />
  }
  if (status === 'completed') {
    return <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-primary" />
  }
  if (status === 'cancelled') {
    return <XCircle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
  }
  return <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
}

function TodoBranch({
  node,
  collapsed,
  onToggle,
  compact
}: {
  node: TodoTreeNode
  collapsed: Record<string, boolean>
  onToggle: (key: string) => void
  compact: boolean
}) {
  const hasChildren = node.children.length > 0
  const isCollapsed = !!collapsed[node.key]
  const doneKids = hasChildren ? node.children.filter((c) => c.item.status === 'completed').length : 0

  return (
    <li className="space-y-1">
      <div
        className={cn(
          'flex items-start gap-1.5 rounded-lg border border-border/50 bg-background/40 leading-snug',
          compact ? 'px-2 py-1 text-[11.5px]' : 'px-2.5 py-2 text-[12px]',
          node.item.status === 'completed' && 'opacity-65 line-through',
          node.item.status === 'in_progress' && 'border-primary/45 bg-primary/5'
        )}
        style={{ marginLeft: node.depth > 0 ? `${Math.min(node.depth, 4) * 14}px` : undefined }}
      >
        {hasChildren ? (
          <button
            type="button"
            onClick={() => onToggle(node.key)}
            className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? '展开子任务' : '折叠子任务'}
          >
            {isCollapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
          </button>
        ) : (
          <span className="mt-0.5 inline-block w-1 shrink-0" />
        )}
        <TodoStatusIcon status={node.item.status} />
        <div className="min-w-0 flex-1">
          <span className="break-words">{node.item.content}</span>
          {node.item.blocked_by && node.item.blocked_by.length > 0 ? (
            <span className="ml-1.5 rounded bg-[color-mix(in_srgb,var(--qb-wait)_16%,transparent)] px-1 py-0.5 font-mono text-[10px] text-[var(--qb-wait)] no-underline">
              等待 {node.item.blocked_by.join(',')}
            </span>
          ) : null}
        </div>
        {hasChildren ? (
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground no-underline">
            {doneKids}/{node.children.length}
          </span>
        ) : null}
      </div>
      {hasChildren && !isCollapsed ? (
        <ol className="space-y-1">
          {node.children.map((child) => (
            <TodoBranch
              key={child.key}
              node={child}
              collapsed={collapsed}
              onToggle={onToggle}
              compact={compact}
            />
          ))}
        </ol>
      ) : null}
    </li>
  )
}

export function TodoTreeList({
  todos,
  error,
  compact = false,
  showProgress = true,
  emptyText = '暂无任务项'
}: {
  todos: TodoItem[] | null
  error?: string | null
  compact?: boolean
  showProgress?: boolean
  emptyText?: string
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const tree = useMemo(() => buildTodoTree(todos), [todos])
  const total = todos?.length ?? 0
  const done = useMemo(() => (todos || []).filter((t) => t.status === 'completed').length, [todos])
  const pct = total > 0 ? Math.round((done / total) * 100) : 0

  const toggle = (key: string) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  if (error) return <div className="p-2.5 text-[12px] text-destructive">{error}</div>
  if (!total) {
    return (
      <div className={cn('text-center text-[11.5px] text-muted-foreground', compact ? 'py-3' : 'py-10')}>
        {emptyText}
      </div>
    )
  }

  return (
    <div className={cn(compact ? 'space-y-1.5' : 'space-y-2.5 p-3')}>
      {showProgress ? (
        <div className="flex items-center gap-2">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary">
            <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
          </div>
          <span className="font-mono text-[11px] text-muted-foreground">
            {done}/{total}
          </span>
        </div>
      ) : null}
      <ol className={cn(compact ? 'space-y-1' : 'space-y-2')}>
        {tree.map((node) => (
          <TodoBranch key={node.key} node={node} collapsed={collapsed} onToggle={toggle} compact={compact} />
        ))}
      </ol>
    </div>
  )
}
