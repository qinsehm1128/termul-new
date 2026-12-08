import * as Dialog from '@radix-ui/react-dialog'
import { Bell, FolderOpen, Send, Settings2, ShieldAlert, Sparkles, X, Zap } from 'lucide-react'
import React, { useEffect, useRef, useState } from 'react'
import type { NotificationPrefs } from '@qb/core/notifications'
import {
  computePetGazeTarget,
  isVectorPetStyle,
  PET_STATES,
  PET_STYLES,
  petGifUrl,
  petStateMeta,
  petStyleMeta,
  ZERO_PET_GAZE,
  type PetGazePose,
  type PetPrefs,
  type PetState
} from '@qb/core/pet'
import type { CommanderConfig, ModelRouteInfo, ReasoningEffort } from '@qb/core/types'
import { cn } from '@qb/core/utils'
import { EffortPicker, ModelPicker } from './ai/ModelEffortControls'
import { VectorPetSprite } from './VectorPetSprite'

type SettingsTab = 'general' | 'notifications' | 'pet'

function ToggleRow({
  label,
  checked,
  disabled,
  onChange
}: {
  label: string
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-background/45 px-3 py-2 text-left text-[12.5px] transition-colors hover:bg-secondary/45 disabled:opacity-45',
        checked && 'border-primary/40 bg-primary/8'
      )}
    >
      <span className="font-medium text-foreground">{label}</span>
      <span
        className={cn(
          'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
          checked ? 'bg-primary' : 'bg-secondary'
        )}
      >
        <span
          className={cn(
            'inline-block size-3.5 rounded-full bg-white shadow transition-transform',
            checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
          )}
        />
      </span>
    </button>
  )
}

export function CommanderSettingsDialog({
  open,
  onOpenChange,
  config,
  notifications,
  pet,
  models,
  routes,
  hasLiveCommander,
  activeProjectPath,
  onSave,
  onSaveNotifications,
  onSavePet,
  onTestNotification
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  config: CommanderConfig
  notifications: NotificationPrefs
  pet: PetPrefs
  models: string[]
  routes: ModelRouteInfo[]
  hasLiveCommander: boolean
  activeProjectPath: string | null
  onSave: (next: CommanderConfig) => Promise<void> | void
  onSaveNotifications: (next: NotificationPrefs) => void
  onSavePet: (next: PetPrefs) => void
  onTestNotification: () => Promise<void> | void
}) {
  const [tab, setTab] = useState<SettingsTab>('general')
  const [draft, setDraft] = useState<CommanderConfig>(config)
  const [notifDraft, setNotifDraft] = useState<NotificationPrefs>(notifications)
  const [petDraft, setPetDraft] = useState<PetPrefs>(pet)
  const [previewState, setPreviewState] = useState<PetState>('idle')
  const [previewGaze, setPreviewGaze] = useState<PetGazePose>(ZERO_PET_GAZE)
  const [saving, setSaving] = useState(false)
  const [testingNotif, setTestingNotif] = useState(false)
  const previewPetRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (open) {
      setDraft(config)
      setNotifDraft(notifications)
      setPetDraft(pet)
      setPreviewState('idle')
      setPreviewGaze(ZERO_PET_GAZE)
    }
  }, [open, config, notifications, pet])

  useEffect(() => {
    if (!petDraft.gazeTracking) {
      setPreviewGaze(ZERO_PET_GAZE)
    }
  }, [petDraft.gazeTracking])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    try {
      onSaveNotifications(notifDraft)
      onSavePet(petDraft)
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

  const triggerTest = async () => {
    setTestingNotif(true)
    try {
      await onTestNotification()
    } finally {
      setTestingNotif(false)
    }
  }

  const activeStyle = petStyleMeta(petDraft.style)
  const activeStateInfo = petStateMeta(previewState)

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px]" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[min(88vh,640px)] w-[min(520px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-2xl border border-border bg-popover p-5 text-popover-foreground shadow-2xl">
          <div className="flex shrink-0 items-center justify-between border-b border-border/60 pb-3">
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

          {/* Section Tabs */}
          <div className="mt-3 flex shrink-0 items-center gap-1 rounded-xl border border-border/60 bg-background/45 p-1" role="tablist">
            {(
              [
                { id: 'general', label: '常规', icon: <Settings2 className="size-3.5" /> },
                { id: 'notifications', label: '系统通知', icon: <Bell className="size-3.5" /> },
                { id: 'pet', label: '桌面宠物', icon: <Sparkles className="size-3.5" /> }
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={cn(
                  'inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors',
                  tab === t.id ? 'bg-secondary text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t.icon}
                <span>{t.label}</span>
              </button>
            ))}
          </div>

          <form onSubmit={submit} className="mt-4 flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-0.5">
              {tab === 'general' ? (
                <>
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
                </>
              ) : tab === 'notifications' ? (
                <div className="space-y-2.5">
                  <ToggleRow
                    label="开启系统通知"
                    checked={notifDraft.enabled}
                    onChange={(enabled) => setNotifDraft((d) => ({ ...d, enabled }))}
                  />

                  <div className={cn('space-y-2 pt-1', !notifDraft.enabled && 'pointer-events-none opacity-50')}>
                    <ToggleRow
                      label="P0 审批 / 交互提问 / 紧急巡检"
                      checked={notifDraft.p0}
                      disabled={!notifDraft.enabled}
                      onChange={(p0) => setNotifDraft((d) => ({ ...d, p0 }))}
                    />
                    <ToggleRow
                      label={`总控长回合回复完成（≥ ${notifDraft.minTurnSecs}s）`}
                      checked={notifDraft.turnDone}
                      disabled={!notifDraft.enabled}
                      onChange={(turnDone) => setNotifDraft((d) => ({ ...d, turnDone }))}
                    />
                    <ToggleRow
                      label="后台任务完成 / 异常"
                      checked={notifDraft.bgTask}
                      disabled={!notifDraft.enabled}
                      onChange={(bgTask) => setNotifDraft((d) => ({ ...d, bgTask }))}
                    />
                    <ToggleRow
                      label="常规主动摘要（Digest）"
                      checked={notifDraft.digest}
                      disabled={!notifDraft.enabled}
                      onChange={(digest) => setNotifDraft((d) => ({ ...d, digest }))}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-2">
                    <label htmlFor="notif-min-secs" className="text-[12px] text-muted-foreground">
                      长回合阈值（秒）
                    </label>
                    <input
                      id="notif-min-secs"
                      type="number"
                      min={0}
                      max={300}
                      value={notifDraft.minTurnSecs}
                      disabled={!notifDraft.enabled || !notifDraft.turnDone}
                      onChange={(e) =>
                        setNotifDraft((d) => ({
                          ...d,
                          minTurnSecs: Math.max(0, Math.min(300, Number(e.target.value) || 0))
                        }))
                      }
                      className="h-7 w-20 rounded-lg border border-border bg-background/60 px-2 text-right font-mono text-[12px] text-foreground outline-none focus:border-primary disabled:opacity-45"
                    />
                  </div>

                  <div className="pt-1">
                    <button
                      type="button"
                      disabled={testingNotif}
                      onClick={() => void triggerTest()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-secondary/55 px-3 text-[12px] text-foreground transition-colors hover:bg-secondary disabled:opacity-50"
                    >
                      <Send className="size-3.5 text-primary" />
                      <span>{testingNotif ? '发送中…' : '发送测试通知'}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <ToggleRow
                      label="开启总控桌宠"
                      checked={petDraft.enabled}
                      onChange={(enabled) => setPetDraft((d) => ({ ...d, enabled }))}
                    />
                    <ToggleRow
                      label="状态气泡提醒"
                      checked={petDraft.showBubble}
                      disabled={!petDraft.enabled}
                      onChange={(showBubble) => setPetDraft((d) => ({ ...d, showBubble }))}
                    />
                  </div>
                  <ToggleRow
                    label="视线追踪鼠标"
                    checked={petDraft.gazeTracking}
                    disabled={!petDraft.enabled}
                    onChange={(gazeTracking) => setPetDraft((d) => ({ ...d, gazeTracking }))}
                  />

                  {/* Live Animated Preview Stage (hover anywhere on stage to preview gaze tracking) */}
                  <div
                    onPointerMove={(e) => {
                      if (!petDraft.gazeTracking || !previewPetRef.current) return
                      const rect = previewPetRef.current.getBoundingClientRect()
                      const cx = rect.left + rect.width / 2
                      const cy = rect.top + rect.height / 2
                      setPreviewGaze(
                        computePetGazeTarget({
                          dx: e.clientX - cx,
                          dy: e.clientY - cy,
                          maxRadius: 160,
                          deadzone: 4
                        })
                      )
                    }}
                    onPointerLeave={() => setPreviewGaze(ZERO_PET_GAZE)}
                    className="flex flex-col items-center gap-2 rounded-2xl border border-border/70 bg-background/55 px-3 py-3.5"
                  >
                    {petDraft.showBubble ? (
                      <div
                        className={cn(
                          'rounded-full border px-2.5 py-0.5 text-[11px]',
                          previewState === 'alert'
                            ? 'border-[color-mix(in_srgb,var(--qb-wait)_60%,transparent)] bg-[color-mix(in_srgb,var(--qb-wait)_16%,transparent)] text-[var(--qb-wait)]'
                            : 'border-border/70 bg-card text-muted-foreground'
                        )}
                      >
                        {activeStateInfo.bubbleHint}
                      </div>
                    ) : null}
                    <div
                      ref={previewPetRef}
                      className="flex size-[104px] items-center justify-center transition-transform duration-75"
                      style={
                        petDraft.gazeTracking &&
                        (Math.abs(previewGaze.tiltX) > 0.01 || Math.abs(previewGaze.tiltY) > 0.01)
                          ? {
                              transform: `perspective(280px) translate3d(${previewGaze.shiftX.toFixed(2)}px, ${previewGaze.shiftY.toFixed(2)}px, 0) rotateY(${previewGaze.tiltY.toFixed(2)}deg) rotateX(${previewGaze.tiltX.toFixed(2)}deg)`
                            }
                          : undefined
                      }
                    >
                      {isVectorPetStyle(petDraft.style) ? (
                        <VectorPetSprite
                          key={`${petDraft.style}-${previewState}`}
                          style={petDraft.style}
                          state={previewState}
                          pupilX={petDraft.gazeTracking ? previewGaze.pupilX : 0}
                          pupilY={petDraft.gazeTracking ? previewGaze.pupilY : 0}
                          className="h-full w-full"
                        />
                      ) : (
                        <img
                          key={`${petDraft.style}-${previewState}`}
                          src={petGifUrl(petDraft.style, previewState)}
                          alt={`${activeStyle.name} - ${activeStateInfo.label}`}
                          className="h-full w-full object-contain drop-shadow-[0_6px_12px_rgba(0,0,0,0.35)]"
                          style={activeStyle.pixelated ? { imageRendering: 'pixelated' } : undefined}
                        />
                      )}
                    </div>
                    {/* 5-State Interactive Test Bar */}
                    <div className="flex flex-wrap justify-center gap-1" role="group" aria-label="测试桌宠状态">
                      {PET_STATES.map((st) => (
                        <button
                          key={st.id}
                          type="button"
                          aria-pressed={previewState === st.id}
                          onClick={() => setPreviewState(st.id)}
                          className={cn(
                            'rounded-lg border px-2 py-1 text-[11px] transition-colors',
                            previewState === st.id
                              ? 'border-primary/50 bg-primary/15 font-medium text-primary'
                              : 'border-border/60 bg-card/60 text-muted-foreground hover:text-foreground'
                          )}
                        >
                          {st.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 10 Styles Switcher (5 GIF + 5 HD Vector Animated) */}
                  <div className="grid grid-cols-5 gap-1.5" role="radiogroup" aria-label="选择桌宠风格">
                    {PET_STYLES.map((st) => {
                      const selected = petDraft.style === st.id
                      return (
                        <button
                          key={st.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => setPetDraft((d) => ({ ...d, style: st.id }))}
                          title={`${st.name} · ${st.tagline}`}
                          className={cn(
                            'flex flex-col items-center gap-1 rounded-xl border p-1.5 text-center transition-colors',
                            selected
                              ? 'border-primary/60 bg-primary/12 text-foreground'
                              : 'border-border/60 bg-background/40 text-muted-foreground hover:bg-secondary/50 hover:text-foreground'
                          )}
                        >
                          {isVectorPetStyle(st.id) ? (
                            <span className="size-11 shrink-0">
                              <VectorPetSprite
                                style={st.id}
                                state="idle"
                                pupilX={petDraft.gazeTracking ? previewGaze.pupilX : 0}
                                pupilY={petDraft.gazeTracking ? previewGaze.pupilY : 0}
                              />
                            </span>
                          ) : (
                            <img
                              src={petGifUrl(st.id, 'idle')}
                              alt={st.name}
                              className="size-11 object-contain"
                              style={st.pixelated ? { imageRendering: 'pixelated' } : undefined}
                            />
                          )}
                          <span className="w-full truncate text-[10.5px] font-medium">{st.name}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="mt-4 flex shrink-0 items-center justify-end gap-2 border-t border-border/60 pt-3">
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
