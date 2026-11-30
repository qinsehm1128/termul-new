import * as Dialog from '@radix-ui/react-dialog'
import { FolderOpen, Settings2, ShieldAlert, X, Zap } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import type { CommanderConfig, ModelRouteInfo, ReasoningEffort } from '@qb/core/types'
import { cn } from '@qb/core/utils'
import { EffortPicker, ModelPicker } from './ai/ModelEffortControls'

export function CommanderSettingsDialog({
  open,
  onOpenChange,
  config,
  models,
  routes,
  hasLiveCommander,
  activeProjectPath,
  onSave
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  config: CommanderConfig
  models: string[]
  routes: ModelRouteInfo[]
  hasLiveCommander: boolean
  activeProjectPath: string | null
  onSave: (next: CommanderConfig) => Promise<void> | void
}) {
  const [draft, setDraft] = useState<CommanderConfig>(config)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (open) setDraft(config)
  }, [open, config])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    try {
      await onSave({
        ...draft,
        title: draft.title.trim() || 'Hub Commander',
        workingDir: draft.workingDir?.trim() || null
      })
      onOpenChange(false)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px]" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[min(460px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border bg-popover p-5 text-popover-foreground shadow-2xl">
          <div className="flex items-center justify-between pb-3 border-b border-border/60">
            <Dialog.Title className="flex items-center gap-2 text-[14.5px] font-semibold">
              <Settings2 className="size-4 text-primary" />
              <span>主总控配置</span>
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
                aria-label="关闭"
              >
                <X className="size-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={submit} className="mt-4 space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="cmd-title" className="block text-[12px] font-medium text-foreground">
                总控名称
              </label>
              <input
                id="cmd-title"
                value={draft.title}
                onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
                placeholder="Hub Commander"
                className="w-full rounded-lg border border-border bg-background/60 px-3 py-1.5 text-[12.5px] text-foreground outline-none focus:border-primary"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className="block text-[12px] font-medium text-foreground">模型</span>
                <ModelPicker
                  models={models}
                  routes={routes}
                  current={draft.model}
                  allowDefaultOption
                  placeholder="跟随守护进程默认"
                  onSelect={(model) => setDraft((d) => ({ ...d, model }))}
                />
              </div>
              <div className="space-y-1.5">
                <span className="block text-[12px] font-medium text-foreground">思考强度</span>
                <EffortPicker
                  current={draft.reasoningEffort}
                  allowDefaultOption
                  onSelect={(effort) => setDraft((d) => ({ ...d, reasoningEffort: effort as ReasoningEffort }))}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="block text-[12px] font-medium text-foreground">子窗口权限策略</span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setDraft((d) => ({ ...d, permissionMode: 'auto' }))}
                  className={cn(
                    'flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-[12.5px] font-medium transition-colors',
                    draft.permissionMode === 'auto'
                      ? 'border-[color-mix(in_srgb,var(--qb-run)_55%,transparent)] bg-[color-mix(in_srgb,var(--qb-run)_14%,transparent)] text-[var(--qb-run)]'
                      : 'border-border bg-background/40 text-muted-foreground hover:text-foreground'
                  )}
                >
                  <Zap className="size-3.5" />
                  <span>自动免审批</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDraft((d) => ({ ...d, permissionMode: 'ask' }))}
                  className={cn(
                    'flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-[12.5px] font-medium transition-colors',
                    draft.permissionMode === 'ask'
                      ? 'border-[color-mix(in_srgb,var(--qb-wait)_55%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_14%,transparent)] text-[var(--qb-wait)]'
                      : 'border-border bg-background/40 text-muted-foreground hover:text-foreground'
                  )}
                >
                  <ShieldAlert className="size-3.5" />
                  <span>需人工审批</span>
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="cmd-dir" className="flex items-center gap-1.5 text-[12px] font-medium text-foreground">
                <FolderOpen className="size-3.5 text-muted-foreground" />
                <span>默认工作目录</span>
              </label>
              <input
                id="cmd-dir"
                value={draft.workingDir || ''}
                onChange={(e) => setDraft((d) => ({ ...d, workingDir: e.target.value || null }))}
                placeholder={activeProjectPath || '留空跟随当前 Se 项目'}
                className="w-full rounded-lg border border-border bg-background/60 px-3 py-1.5 font-mono text-[12px] text-foreground outline-none focus:border-primary"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-border/60">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="rounded-lg border border-border bg-secondary/50 px-3 py-1.5 text-[12px] text-foreground hover:bg-secondary"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-primary px-3.5 py-1.5 text-[12px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                {saving ? '保存中…' : hasLiveCommander ? '保存并应用' : '保存配置'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
