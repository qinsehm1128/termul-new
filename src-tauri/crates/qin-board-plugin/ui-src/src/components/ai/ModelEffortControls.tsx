import * as Popover from '@radix-ui/react-popover'
import { Brain, Check, ChevronDown, Cpu, Search, ShieldAlert, Zap } from 'lucide-react'
import React, { useMemo, useState } from 'react'
import {
  buildModelPickerOptions,
  formatModelTriggerLabel,
  isModelOptionActive
} from '@qb/core/model-routes'
import { EFFORT_LEVELS } from '@qb/core/slash'
import type { ModelRouteInfo, PermissionMode } from '@qb/core/types'
import { cn } from '@qb/core/utils'

export function ModelPicker({
  models,
  routes,
  current,
  currentProvider,
  disabled,
  placeholder = '默认模型',
  allowDefaultOption = false,
  onSelect
}: {
  models: string[]
  routes?: ModelRouteInfo[]
  current: string | null
  currentProvider?: string | null
  disabled?: boolean
  placeholder?: string
  allowDefaultOption?: boolean
  onSelect: (model: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')

  const allItems = useMemo(
    () =>
      buildModelPickerOptions({
        models,
        routes,
        current,
        currentProvider
      }),
    [models, routes, current, currentProvider]
  )

  const items = useMemo(
    () =>
      buildModelPickerOptions({
        models,
        routes,
        current,
        currentProvider,
        query
      }),
    [models, routes, current, currentProvider, query]
  )

  const triggerLabel = useMemo(
    () =>
      formatModelTriggerLabel({
        current,
        currentProvider,
        routes,
        placeholder
      }),
    [current, currentProvider, routes, placeholder]
  )

  const trimmedQuery = query.trim()
  const exactMatch = items.some((it) => it.specifier === trimmedQuery || it.model === trimmedQuery)

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery('')
      }}
    >
      <Popover.Trigger asChild>
        <button
          type="button"
          disabled={disabled}
          className={cn(
            'inline-flex max-w-[260px] items-center gap-1.5 rounded-lg border border-border/70 bg-secondary/50 px-2.5 py-1 text-[12px] text-foreground transition-colors hover:bg-secondary disabled:opacity-45'
          )}
          title={triggerLabel}
          aria-label="选择模型"
        >
          <Cpu className="size-3.5 shrink-0 text-primary" />
          <span className="truncate font-mono text-[11.5px]">{triggerLabel}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={6}
          className="z-50 w-80 overflow-hidden rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-xl"
        >
          <div className="flex items-center gap-2 border-b border-border/60 px-2 pb-1.5">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索或输入模型 ID…"
              className="w-full bg-transparent text-[12px] text-foreground outline-none placeholder:text-muted-foreground"
              autoFocus
            />
          </div>
          <div className="mt-1 max-h-64 overflow-y-auto">
            {allowDefaultOption ? (
              <button
                type="button"
                onClick={() => {
                  onSelect(null)
                  setOpen(false)
                }}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] hover:bg-secondary/70',
                  !current && 'bg-primary/10 text-primary'
                )}
              >
                <span>跟随守护进程默认</span>
                {!current ? <Check className="size-3.5 shrink-0" /> : null}
              </button>
            ) : null}
            {items.map((it) => {
              const active = isModelOptionActive(it, current, currentProvider, allItems)
              return (
                <button
                  key={it.key}
                  type="button"
                  onClick={() => {
                    onSelect(it.specifier)
                    setOpen(false)
                  }}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-secondary/70',
                    active && 'bg-primary/12 text-primary'
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-[11.5px]">{it.model}</span>
                    {it.providerLabel ? (
                      <span className="block truncate text-[10.5px] text-muted-foreground">
                        {it.providerLabel}
                        {it.route?.detail ? ` · ${it.route.detail}` : ''}
                      </span>
                    ) : null}
                  </span>
                  {active ? <Check className="size-3.5 shrink-0" /> : null}
                </button>
              )
            })}
            {trimmedQuery && !exactMatch ? (
              <button
                type="button"
                onClick={() => {
                  onSelect(trimmedQuery)
                  setOpen(false)
                }}
                className="flex w-full items-center justify-between gap-2 rounded-lg border-t border-border/50 px-2.5 py-1.5 text-left text-[12px] text-primary hover:bg-secondary/70"
              >
                <span className="truncate font-mono">使用自定义：{trimmedQuery}</span>
              </button>
            ) : null}
            {!items.length && !trimmedQuery ? (
              <div className="px-2.5 py-4 text-center text-[11.5px] text-muted-foreground">
                暂无可选模型，可直接输入模型 ID 回车应用
              </div>
            ) : null}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

export function EffortPicker({
  current,
  disabled,
  allowDefaultOption = false,
  onSelect
}: {
  current: string | null
  disabled?: boolean
  allowDefaultOption?: boolean
  onSelect: (effort: string) => void
}) {
  const [open, setOpen] = useState(false)
  const label = useMemo(() => {
    if (!current || current === 'default') return '思考：默认'
    const found = EFFORT_LEVELS.find((e) => e.value === current)
    return found ? `思考：${found.label}` : `思考：${current}`
  }, [current])

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          disabled={disabled}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-secondary/50 px-2.5 py-1 text-[12px] text-foreground transition-colors hover:bg-secondary disabled:opacity-45"
          title="推理思考强度"
          aria-label="选择思考强度"
        >
          <Brain className="size-3.5 shrink-0 text-primary" />
          <span>{label}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={6}
          className="z-50 w-52 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-xl"
        >
          {allowDefaultOption ? (
            <button
              type="button"
              onClick={() => {
                onSelect('default')
                setOpen(false)
              }}
              className={cn(
                'flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] hover:bg-secondary/70',
                (!current || current === 'default') && 'bg-primary/12 text-primary'
              )}
            >
              <span>默认</span>
              {!current || current === 'default' ? <Check className="size-3.5" /> : null}
            </button>
          ) : null}
          {EFFORT_LEVELS.map((lv) => {
            const active = current === lv.value
            return (
              <button
                key={lv.value}
                type="button"
                onClick={() => {
                  onSelect(lv.value)
                  setOpen(false)
                }}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] hover:bg-secondary/70',
                  active && 'bg-primary/12 text-primary'
                )}
              >
                <span className="flex items-center gap-2">
                  <span className="font-medium">{lv.label}</span>
                  <span className="text-[11px] text-muted-foreground">{lv.desc}</span>
                </span>
                {active ? <Check className="size-3.5 shrink-0" /> : null}
              </button>
            )
          })}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

export function PermissionToggle({
  mode,
  disabled,
  onToggle
}: {
  mode: PermissionMode
  disabled?: boolean
  onToggle: (next: PermissionMode) => void
}) {
  const isAuto = mode === 'auto'
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onToggle(isAuto ? 'ask' : 'auto')}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] transition-colors disabled:opacity-45',
        isAuto
          ? 'border-[color-mix(in_srgb,var(--qb-run)_40%,transparent)] bg-[color-mix(in_srgb,var(--qb-run)_12%,transparent)] text-[var(--qb-run)] hover:bg-[color-mix(in_srgb,var(--qb-run)_18%,transparent)]'
          : 'border-[color-mix(in_srgb,var(--qb-wait)_45%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_12%,transparent)] text-[var(--qb-wait)] hover:bg-[color-mix(in_srgb,var(--qb-wait)_18%,transparent)]'
      )}
      title={isAuto ? '当前：自动免审批（点击切换为需审批）' : '当前：需审批确认（点击切换为自动免审批）'}
      aria-label="切换权限模式"
    >
      {isAuto ? <Zap className="size-3.5 shrink-0" /> : <ShieldAlert className="size-3.5 shrink-0" />}
      <span>{isAuto ? '自动执行' : '需审批'}</span>
    </button>
  )
}
