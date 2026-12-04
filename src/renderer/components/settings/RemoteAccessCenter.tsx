import type { RemotePublishMode } from '@shared/types/ipc.types'
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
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
import { pairingOrigin, useRemoteAccessModel } from '@/stores/remote-access-model'

const labels: Record<RemoteAccessSection, string> = {
  connection: '连接',
  devices: '设备',
  screen: '屏幕',
  network: '网络',
  security: '安全'
}
const publishLabels: Record<RemotePublishMode, string> = {
  lan: '局域网',
  tailnet: 'Tailscale',
  tunnel: '公网'
}
const rowClass = 'flex min-h-11 flex-wrap items-center justify-between gap-2 px-4 py-2'

function ConnectionSettings(): React.JSX.Element {
  const status = useRemoteAccessModel((s) => s.status)
  const mode = useRemoteAccessModel((s) => s.publishMode)
  const busy = useRemoteAccessModel((s) => s.serviceBusy)
  const error = useRemoteAccessModel((s) => s.serviceError ?? s.restoreError)
  const settings = useRemoteAccessModel((s) => s.settings)
  const settingsError = useRemoteAccessModel((s) => s.settingsError)
  const pairing = useRemoteAccessModel((s) => s.pairing)
  const pairingBusy = useRemoteAccessModel((s) => s.pairingBusy || s.revokingAll)
  const pairingError = useRemoteAccessModel((s) => s.pairingError)
  const origin = pairingOrigin(status, mode)
  const missingPermission = firstMissingRemotePermission(settings)
  const accessUrl =
    !missingPermission &&
    origin &&
    pairing?.origin === origin &&
    pairing.expiresAt * 1000 > Date.now()
      ? `${origin}/#pair=${encodeURIComponent(pairing.code)}`
      : null

  useEffect(() => {
    const { refresh, clearPairing } = useRemoteAccessModel.getState()
    void refresh('connection')
    void refresh('settings')
    const onFocus = () => void refresh('focus')
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      clearPairing()
    }
  }, [])

  const toggleService = async (enabled: boolean) => {
    if (
      enabled &&
      !(await requestConfirm({
        title: '开启远程服务？',
        message: `此 Mac 将通过「${publishLabels[mode]}」接受已授权设备的远程连接。`,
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

  return (
    <div className="space-y-3">
      <div className="divide-y divide-border rounded-2xl border border-border bg-secondary/15">
        <div className={rowClass}>
          <label htmlFor="remote-service-enabled" className="text-sm">
            远程服务
          </label>
          <div className="flex items-center gap-3">
            <span
              className={cn('text-xs text-muted-foreground', status?.running && 'text-connection')}
            >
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
        <div className={rowClass}>
          <label htmlFor="remote-publish-mode" className="text-sm">
            访问方式
          </label>
          <select
            id="remote-publish-mode"
            value={mode}
            disabled={busy || !status}
            className="min-h-9 rounded-md border border-input bg-background px-2 text-sm"
            onChange={(event) => void changeMode(event.target.value as RemotePublishMode)}
          >
            {Object.entries(publishLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!status && !busy && (
        <Button
          variant="outline"
          onClick={() => void useRemoteAccessModel.getState().refresh('connection')}
        >
          重试
        </Button>
      )}
      {status?.running && (
        <div className="space-y-2 rounded-2xl border border-border p-4">
          <h4 className="text-sm font-medium">配对二维码</h4>
          {missingPermission ? (
            <Link className="text-sm text-primary underline" to={remoteAccessHref('screen')}>
              先授予屏幕权限
            </Link>
          ) : settingsError && !settings ? (
            <Button
              variant="outline"
              onClick={() => void useRemoteAccessModel.getState().refresh('settings')}
            >
              重试权限检查
            </Button>
          ) : !origin ? (
            <p role="status" className="text-sm text-muted-foreground">
              {publishLabels[mode]}地址暂不可用
            </p>
          ) : (
            settings && (
              <>
                {accessUrl && (
                  <>
                    <div className="w-fit rounded-md bg-white p-2">
                      <QRCodeSVG value={accessUrl} size={160} level="M" title="一次性配对二维码" />
                    </div>
                    <details className="min-w-0 text-xs text-muted-foreground">
                      <summary className="w-fit cursor-pointer py-2">手动配对</summary>
                      <input
                        readOnly
                        aria-label="一次性配对链接"
                        value={accessUrl}
                        className="w-full rounded-md border border-input bg-background px-2 py-1 font-mono"
                        onFocus={(event) => event.currentTarget.select()}
                      />
                    </details>
                  </>
                )}
                {pairingError && (
                  <p role="alert" className="text-sm text-destructive">
                    配对码生成失败
                  </p>
                )}
                <Button
                  variant={accessUrl ? 'outline' : 'default'}
                  disabled={busy || pairingBusy}
                  onClick={() => void useRemoteAccessModel.getState().issuePairing()}
                >
                  {pairingBusy ? '生成中…' : accessUrl ? '刷新配对码' : '生成一次性配对码'}
                </Button>
              </>
            )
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
  return <DeviceManagementPanel {...props} />
}

function NativeSecurityActions(): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const revoking = useRemoteAccessModel((s) => s.revokingAll)
  const [exporting, setExporting] = useState(false)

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
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={revoking} onClick={() => void resetPairing()}>
          重置配对
        </Button>
        <Button variant="outline" disabled={exporting} onClick={() => void exportDiagnostics()}>
          导出脱敏诊断
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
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
  const heading = useRef<HTMLHeadingElement>(null)
  const local = isTauriContext()
  const sections = local ? REMOTE_ACCESS_SECTIONS : (['screen', 'security'] as const)
  const section = sections.some((item) => item === requestedSection) ? requestedSection : 'screen'

  useEffect(() => {
    if (requestKey === undefined) return
    // Run after the outer SettingsLayout scroll to the remote-access category.
    const frame = requestAnimationFrame(() => {
      heading.current?.scrollIntoView?.({ block: 'start' })
      heading.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [requestKey])

  return (
    <div className="min-w-0 space-y-4">
      <nav aria-label="远程访问设置" className="flex flex-wrap gap-1">
        {sections.map((item) => (
          <Link
            key={item}
            to={remoteAccessHref(item)}
            aria-current={item === section ? 'page' : undefined}
            className={cn(
              'inline-flex min-h-11 items-center rounded-full border border-border px-3 text-sm focus-visible:ring-1 focus-visible:ring-ring',
              item === section
                ? 'bg-secondary text-foreground'
                : 'text-muted-foreground hover:bg-secondary/60'
            )}
          >
            {labels[item]}
          </Link>
        ))}
      </nav>
      <section aria-labelledby={`remote-access-${section}`} className="space-y-3">
        <h3
          ref={heading}
          id={`remote-access-${section}`}
          tabIndex={-1}
          className="scroll-mt-4 text-sm font-medium focus-visible:outline-primary"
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
