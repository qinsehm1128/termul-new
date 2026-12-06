import type { RemotePublishMode } from '@shared/types/ipc.types'
import { Check, Copy, Download, Link2, QrCode, RefreshCw, RotateCcw } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useShallow } from 'zustand/react/shallow'
import { DeviceManagementPanel } from '@/components/DeviceManagementPanel'
import { RemoteAccessSettings } from '@/components/settings/RemoteAccessSettings'
import {
  firstMissingRemotePermission,
  RemoteDesktopSecurityToggles,
  RemoteDesktopSettings
} from '@/components/settings/RemoteDesktopSettings'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useDeferredBusy } from '@/hooks/use-deferred-busy'
import { requestConfirm } from '@/lib/in-app-confirm'
import { logFrontendError } from '@/lib/log-api'
import {
  REMOTE_ACCESS_SECTIONS,
  type RemoteAccessSection,
  remoteAccessHref
} from '@/lib/remote-access-navigation'
import { getCurrentAppVersion } from '@/lib/tauri-release-notes'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import {
  pairingOrigin,
  remoteChannelAvailability,
  useRemoteAccessModel
} from '@/stores/remote-access-model'

const labels: Record<RemoteAccessSection, string> = {
  connection: '连接',
  devices: '设备',
  screen: '屏幕',
  network: '网络',
  security: '安全'
}

const publishLabels: Record<RemotePublishMode, string> = {
  hybrid: '混合模式',
  lan: '局域网',
  tailnet: 'Tailscale',
  tunnel: '公网中继'
}

interface PublishModeCardOption {
  value: RemotePublishMode
  label: string
  description: string
  recommended?: boolean
}

const PUBLISH_MODE_OPTIONS: readonly PublishModeCardOption[] = [
  {
    value: 'hybrid',
    label: '混合模式',
    description: '局域网 / Tailscale / 公网自动择优',
    recommended: true
  },
  {
    value: 'lan',
    label: '局域网',
    description: '同 Wi-Fi 直连'
  },
  {
    value: 'tailnet',
    label: 'Tailscale',
    description: '组网直连'
  },
  {
    value: 'tunnel',
    label: '公网中继',
    description: '仅经中继/隧道'
  }
]

const cardClass = 'rounded-xl border border-border/70 bg-card/40'
const dividedCardClass = 'divide-y divide-border/60 rounded-xl border border-border/70 bg-card/40'
const rowClass = 'flex min-h-11 flex-wrap items-center justify-between gap-3 px-4 py-3'

function ConnectionSettings(): React.JSX.Element {
  const status = useRemoteAccessModel((s) => s.status)
  const mode = useRemoteAccessModel((s) => s.publishMode)
  const busy = useRemoteAccessModel((s) => s.serviceBusy)
  const error = useRemoteAccessModel((s) => s.serviceError ?? s.restoreError)
  const settings = useRemoteAccessModel((s) => s.settings)
  const settingsError = useRemoteAccessModel((s) => s.settingsError)
  const pairing = useRemoteAccessModel((s) => s.pairing)
  const pairingBusy = useRemoteAccessModel((s) => s.pairingBusy || s.revokingAll)
  const showPairingBusy = useDeferredBusy(pairingBusy, 200)
  const pairingError = useRemoteAccessModel((s) => s.pairingError)
  const [copiedLink, setCopiedLink] = useState(false)
  const [showManualLink, setShowManualLink] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const origin = pairingOrigin(status, mode)
  const missingPermission = firstMissingRemotePermission(settings)
  const accessUrl =
    !missingPermission &&
    origin &&
    pairing?.origin === origin &&
    pairing.expiresAt * 1000 > Date.now()
      ? `${origin}/#pair=${encodeURIComponent(pairing.code)}`
      : null
  const availability = remoteChannelAvailability(status)
  const channels = [
    { key: 'lan', label: '局域网', active: availability.lan },
    { key: 'tailnet', label: 'Tailscale', active: availability.tailnet },
    { key: 'tunnel', label: '公网中继', active: availability.relay }
  ] as const

  useEffect(() => {
    const { refresh, clearPairing } = useRemoteAccessModel.getState()
    void refresh('connection')
    void refresh('settings')
    const onFocus = () => void refresh('focus')
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      clearPairing()
      if (copyTimer.current) clearTimeout(copyTimer.current)
    }
  }, [])

  const toggleService = async (enabled: boolean) => {
    if (
      enabled &&
      !(await requestConfirm({
        title: '开启远程服务？',
        message: `此 Mac 将通过「${publishLabels[mode] ?? mode}」接受已授权设备的远程连接。`,
        confirmLabel: '开启服务'
      }))
    )
      return
    await useRemoteAccessModel.getState().setServiceEnabled(enabled)
  }

  const changeMode = async (next: RemotePublishMode) => {
    if (next === mode) return
    if (
      status?.running &&
      !(await requestConfirm({
        title: '切换访问方式？',
        message: '服务将重启，当前远程连接会断开。',
        confirmLabel: '切换'
      }))
    )
      return
    await useRemoteAccessModel.getState().setPublishMode(next)
  }

  const copyAccessUrl = async () => {
    if (!accessUrl) return
    try {
      await navigator.clipboard?.writeText(accessUrl)
      setCopiedLink(true)
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopiedLink(false), 2000)
    } catch {
      setShowManualLink(true)
    }
  }

  return (
    <div className="space-y-3">
      <div className={dividedCardClass}>
        <div className={rowClass}>
          <label htmlFor="remote-service-enabled" className="text-sm font-medium text-foreground">
            远程服务
          </label>
          <div className="flex items-center gap-3">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 text-xs',
                status?.running ? 'text-emerald-400' : 'text-muted-foreground'
              )}
            >
              {status && (
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-1.5 rounded-full',
                    status.running ? 'bg-emerald-400' : 'bg-muted-foreground/40'
                  )}
                />
              )}
              {status ? (status.running ? '运行中' : '未开启') : '—'}
            </span>
            <Switch
              id="remote-service-enabled"
              checked={status?.running ?? false}
              disabled={busy || !status}
              onCheckedChange={(enabled) => void toggleService(enabled)}
            />
          </div>
        </div>

        <div className="space-y-2.5 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <span id="remote-publish-mode-label" className="text-sm font-medium text-foreground">
              访问方式
            </span>
            <span className="text-2xs text-muted-foreground">
              当前：{publishLabels[mode] ?? mode}
            </span>
          </div>
          <fieldset
            aria-labelledby="remote-publish-mode-label"
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
          >
            {PUBLISH_MODE_OPTIONS.map((option) => {
              const active = mode === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  disabled={busy || !status}
                  onClick={() => void changeMode(option.value)}
                  className={cn(
                    'flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
                    active
                      ? 'border-primary/50 bg-primary/10 text-foreground'
                      : 'border-border/60 bg-secondary/20 text-foreground hover:border-border hover:bg-secondary/40'
                  )}
                >
                  <span className="flex items-center gap-1.5 text-xs font-medium">
                    <span>{option.label}</span>
                    {option.recommended && (
                      <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary">
                        推荐
                      </span>
                    )}
                  </span>
                  <span className="text-2xs leading-snug text-muted-foreground">
                    {option.description}
                  </span>
                </button>
              )
            })}
          </fieldset>
        </div>

        {status?.running && (
          <div className={rowClass}>
            <span className="text-xs font-medium text-muted-foreground">通道状态</span>
            <ul className="flex flex-wrap items-center gap-1.5" aria-label="通道状态">
              {channels.map((channel) => (
                <li
                  key={channel.key}
                  data-channel={channel.key}
                  data-active={channel.active ? 'true' : 'false'}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-medium',
                    channel.active
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                      : 'border-border/60 bg-secondary/30 text-muted-foreground'
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-1.5 rounded-full',
                      channel.active ? 'bg-emerald-400' : 'bg-muted-foreground/40'
                    )}
                  />
                  {channel.label}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      {!status && !busy && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void useRemoteAccessModel.getState().refresh('connection')}
        >
          重试
        </Button>
      )}

      {status?.running && (
        <div className={cn(cardClass, 'space-y-3 p-4')}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="flex items-center gap-2 text-sm font-medium text-foreground">
              <QrCode className="size-4 text-primary" aria-hidden="true" />
              配对二维码
            </h4>
            {!missingPermission && origin && settings && (
              <Button
                type="button"
                variant={accessUrl ? 'outline' : 'default'}
                size="sm"
                disabled={busy || pairingBusy}
                onClick={() => void useRemoteAccessModel.getState().issuePairing()}
              >
                {accessUrl && (
                  <RefreshCw className={cn(showPairingBusy && 'animate-spin')} aria-hidden="true" />
                )}
                {showPairingBusy ? '生成中…' : accessUrl ? '刷新配对码' : '生成一次性配对码'}
              </Button>
            )}
          </div>

          {missingPermission ? (
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-muted-foreground">
                需先授予屏幕权限，才能生成配对二维码。
              </p>
              <Button variant="outline" size="sm" asChild>
                <Link to={remoteAccessHref('screen')} replace state={{ remoteTabSwitch: true }}>
                  先授予屏幕权限
                </Link>
              </Button>
            </div>
          ) : settingsError && !settings ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void useRemoteAccessModel.getState().refresh('settings')}
            >
              重试权限检查
            </Button>
          ) : !origin ? (
            <p role="status" className="text-xs text-muted-foreground">
              {publishLabels[mode] ?? mode}地址暂不可用
            </p>
          ) : (
            settings &&
            accessUrl && (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <div className="w-fit shrink-0 rounded-xl bg-white p-2.5 shadow-sm">
                  <QRCodeSVG value={accessUrl} size={148} level="M" title="一次性配对二维码" />
                </div>
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void copyAccessUrl()}
                    >
                      {copiedLink ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                      {copiedLink ? '已复制' : '复制链接'}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-expanded={showManualLink}
                      onClick={() => setShowManualLink((prev) => !prev)}
                    >
                      <Link2 aria-hidden="true" />
                      {showManualLink ? '收起手动链接' : '手动配对'}
                    </Button>
                  </div>
                  {showManualLink && (
                    <input
                      readOnly
                      aria-label="一次性配对链接"
                      value={accessUrl}
                      className="h-8 w-full rounded-md border border-input/80 bg-background px-2.5 font-mono text-xs text-foreground outline-none focus-visible:border-ring/70 focus-visible:ring-1 focus-visible:ring-ring/35"
                      onFocus={(event) => event.currentTarget.select()}
                    />
                  )}
                </div>
              </div>
            )
          )}

          {pairingError && (
            <p role="alert" className="text-xs text-destructive">
              配对码生成失败
            </p>
          )}
        </div>
      )}
    </div>
  )
}

/** Allowlist fields; never serialize the model, raw logs, or host-supplied error text. */
export function remoteAccessDiagnostics(version: string | null) {
  const {
    status,
    publishMode,
    settings,
    desktopState,
    devices,
    tunnel,
    serviceError,
    restoreError,
    settingsError,
    devicesError,
    tunnelError
  } = useRemoteAccessModel.getState()
  const provider = tunnel?.provider ?? status?.tunnelProvider
  const errors = [
    serviceError && 'SERVICE_CHANGE_FAILED',
    restoreError && 'SERVICE_RESTORE_FAILED',
    settingsError && 'SCREEN_SETTINGS_UNAVAILABLE',
    devicesError && 'DEVICE_LIST_UNAVAILABLE',
    tunnelError && 'NETWORK_SETTINGS_UNAVAILABLE'
  ].filter(Boolean)
  const count = (value?: number) =>
    Number.isSafeInteger(value) && value !== undefined && value >= 0 ? Math.min(value, 10000) : null
  return {
    schemaVersion: 1,
    appVersion:
      version && /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][\da-z.-]{1,32})?$/i.test(version)
        ? version
        : null,
    serviceRunning: status?.running ?? null,
    publishMode: Object.hasOwn(publishLabels, publishMode) ? publishMode : null,
    provider:
      provider &&
      ['seRelay', 'cloudflareQuick', 'cloudflareNamed', 'frp', 'sshReverse'].includes(provider)
        ? provider
        : null,
    screenRecording: settings?.permissions.screenRecording ?? null,
    accessibility: settings?.permissions.accessibility ?? null,
    viewers: count(desktopState?.viewers),
    controllers: count(desktopState?.controllers),
    pairedDevices: count(devices?.devices.filter((device) => device.revokedAt === null).length),
    errors
  }
}

function DevicesSettings(): React.JSX.Element {
  const props = useRemoteAccessModel(
    useShallow((s) => ({
      devices: s.devices,
      audit: s.audit,
      devicesError: s.devicesError,
      refreshing: s.refreshingDevices,
      refresh: s.refresh,
      invalidateDevices: s.invalidateDevices,
      revokeAll: s.revokeAll
    }))
  )
  const { refresh } = props
  const showRefreshingDevices = useDeferredBusy(props.refreshing, 200)
  useEffect(() => {
    const poll = () => {
      if (!document.hidden) void refresh('devices')
    }
    void refresh('devices')
    const timer = setInterval(poll, 3000)
    window.addEventListener('focus', poll)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', poll)
    }
  }, [refresh])
  return <DeviceManagementPanel {...props} refreshing={showRefreshingDevices} />
}

function NativeSecurityActions(): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const revoking = useRemoteAccessModel((s) => s.revokingAll)
  const [exporting, setExporting] = useState(false)
  const showRevokingBusy = useDeferredBusy(revoking, 200)
  const showExportingBusy = useDeferredBusy(exporting, 200)

  const resetPairing = async () => {
    if (
      !(await requestConfirm({
        title: '重置远程配对？',
        message: '所有设备将被撤销并断开，未使用的配对码将作废。设备必须重新配对。',
        confirmLabel: '重置配对',
        variant: 'danger'
      }))
    )
      return
    setError(null)
    try {
      await useRemoteAccessModel.getState().revokeAll()
    } catch {
      setError('重置配对失败，请重试')
    }
  }

  const exportDiagnostics = async () => {
    setExporting(true)
    setError(null)
    try {
      await useRemoteAccessModel.getState().refresh('manual')
      const version = await getCurrentAppVersion().catch(() => null)
      const blob = new Blob([JSON.stringify(remoteAccessDiagnostics(version), null, 2)], {
        type: 'application/json'
      })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = 'remote-access-diagnostics.json'
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      void logFrontendError({
        source: 'remote-access-center',
        level: 'warn',
        message: 'diagnostics export: completed'
      })
    } catch {
      void logFrontendError({
        source: 'remote-access-center',
        message: 'diagnostics export: failed'
      })
      setError('无法导出诊断')
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="space-y-2">
      <div className={cn(cardClass, 'flex flex-wrap items-center gap-2 px-4 py-3')}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={revoking}
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
          onClick={() => void resetPairing()}
        >
          <RotateCcw className={cn(showRevokingBusy && 'animate-spin')} aria-hidden="true" />
          {showRevokingBusy ? '重置中…' : '重置配对'}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={exporting}
          onClick={() => void exportDiagnostics()}
        >
          <Download className={cn(showExportingBusy && 'animate-pulse')} aria-hidden="true" />
          {showExportingBusy ? '导出中…' : '导出脱敏诊断'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

export function RemoteAccessCenter({
  section: requestedSection,
  requestKey
}: {
  section: RemoteAccessSection
  requestKey?: string
}): React.JSX.Element {
  const navigate = useNavigate()
  const heading = useRef<HTMLHeadingElement>(null)
  const local = isTauriContext()
  const sections = local ? REMOTE_ACCESS_SECTIONS : (['screen', 'security'] as const)
  const [activeSection, setActiveSection] = useState<RemoteAccessSection>(requestedSection)
  const [prevRequestedSection, setPrevRequestedSection] =
    useState<RemoteAccessSection>(requestedSection)

  if (requestedSection !== prevRequestedSection) {
    setPrevRequestedSection(requestedSection)
    setActiveSection(requestedSection)
  }

  const section = sections.some((item) => item === activeSection) ? activeSection : 'screen'

  useEffect(() => {
    if (requestKey === undefined) return
    // Run after the outer SettingsLayout scroll when arriving via an external deep link.
    const frame = requestAnimationFrame(() => {
      heading.current?.scrollIntoView?.({ block: 'start' })
      heading.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [requestKey])

  return (
    <div className="min-w-0 space-y-4">
      <nav
        aria-label="远程访问设置"
        className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border/60 bg-secondary/40 p-1"
      >
        {sections.map((item) => (
          <Link
            key={item}
            to={remoteAccessHref(item)}
            replace
            state={{ remoteTabSwitch: true }}
            aria-current={item === section ? 'page' : undefined}
            onClick={(event) => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.altKey ||
                event.ctrlKey ||
                event.shiftKey
              ) {
                return
              }
              event.preventDefault()
              setActiveSection(item)
              navigate(remoteAccessHref(item), { replace: true, state: { remoteTabSwitch: true } })
            }}
            className={cn(
              'inline-flex h-8 items-center rounded-md px-3.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              item === section
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {labels[item]}
          </Link>
        ))}
      </nav>
      <section aria-labelledby={`remote-access-${section}`} className="relative space-y-3">
        <h3
          ref={heading}
          id={`remote-access-${section}`}
          tabIndex={-1}
          className="sr-only scroll-mt-4"
        >
          {labels[section]}
        </h3>
        {section === 'connection' ? (
          <ConnectionSettings />
        ) : section === 'devices' ? (
          <DevicesSettings />
        ) : section === 'screen' ? (
          <RemoteDesktopSettings />
        ) : section === 'network' ? (
          <RemoteAccessSettings />
        ) : (
          <>
            <RemoteDesktopSecurityToggles />
            {local && <NativeSecurityActions />}
          </>
        )}
      </section>
    </div>
  )
}
