import { CheckCircle2, ExternalLink, QrCode, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { openPrivacyPane, type PermissionId } from '@/lib/macos-permissions-api'
import {
  getRemoteAccessCredentialRevision,
  subscribeRemoteAccessCredentialChanges
} from '@/lib/remote-access-credential'
import { remoteAccessHref } from '@/lib/remote-access-navigation'
import {
  type RemoteDesktopSettings as DesktopSettings,
  REMOTE_DESKTOP_OPT_INS,
  type RemoteDesktopOptIn,
  type RemoteDesktopSettingsUpdate
} from '@/lib/remote-desktop-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { useRemoteAccessModel } from '@/stores/remote-access-model'

export const REMOTE_PERMISSION_RETRY_MS = 1000
export const REMOTE_PERMISSION_RETRY_LIMIT_MS = 30_000

type PermissionKey = 'screenRecording' | 'accessibility'

const permissionLabels: Record<PermissionKey, string> = {
  screenRecording: '屏幕录制',
  accessibility: '辅助功能'
}

const permissionMissingHint: Record<PermissionKey, string> = {
  screenRecording: '未授权时只能保持连接，无法查看画面。',
  accessibility: '未授权时仅可观看，无法控制鼠标和键盘。'
}

/**
 * First permission a paired device still needs, in the order the Screen
 * section asks for them: Screen Recording whenever anything is shared, then
 * Accessibility only while control is armed. `null` when nothing is missing.
 * Shared so the pairing QR gate and the Screen section cannot disagree.
 */
export function firstMissingRemotePermission(
  settings: DesktopSettings | null
): PermissionKey | null {
  if (!settings?.supported) return null
  if ((settings.viewEnabled || settings.controlEnabled) && !settings.permissions.screenRecording) {
    return 'screenRecording'
  }
  if (settings.controlEnabled && !settings.permissions.accessibility) return 'accessibility'
  return null
}

interface OptInRow {
  key: RemoteDesktopOptIn
  title: string
  description: string
  canEnable?: (settings: DesktopSettings) => boolean
}

const optInRows: readonly OptInRow[] = [
  {
    key: 'disconnectLockAllowed',
    title: '断线即锁屏',
    description:
      '需辅助功能权限和设备选择锁屏策略；意外断线等待 60 秒，重连或有人正在使用 Mac 时不锁屏。',
    canEnable: (settings) => settings.permissions.accessibility
  },
  {
    key: 'allowWakeOnLan',
    title: '允许同一网络唤醒',
    description: '仅同一局域网内的配对设备能唤醒睡眠中的 Mac，公网中继不支持。'
  },
  {
    key: 'allowRemoteUnlock',
    title: '允许远程解锁',
    description: 'macOS 不允许第三方应用远程解锁；只能关闭旧设置。',
    canEnable: () => false
  },
  {
    key: 'allowAudio',
    title: '转发 Mac 声音',
    description: '仅当 Mac 和协商后的会话均支持音频时才转发声音，不录制或保存。'
  },
  {
    key: 'allowVirtualDisplay',
    title: '使用虚拟显示器',
    description: '仅当 Mac 和协商后的会话均支持虚拟显示器时，才创建独立屏幕。'
  }
]

const dividedCardClass = 'divide-y divide-border/60 rounded-xl border border-border/70 bg-card/40'
const rowClass = 'flex min-h-11 items-center justify-between gap-4 px-4 py-3'
const optInRowClass = 'flex min-h-11 items-start justify-between gap-4 px-4 py-3'
const copyClass = 'text-xs leading-relaxed text-muted-foreground'

/** Only a boolean the host actually sent counts as a set opt-in. */
const optInValue = (settings: DesktopSettings | null, key: RemoteDesktopOptIn): boolean =>
  settings?.[key] === true

/**
 * Opt-ins the host exposes. A host that predates a key omits it from the
 * payload; the row is then hidden rather than shown as a switch that would be
 * silently dropped or rejected (`deny_unknown_fields`) on save.
 */
export function remoteDesktopOptInsPresent(settings: DesktopSettings | null): RemoteDesktopOptIn[] {
  if (!settings) return []
  return REMOTE_DESKTOP_OPT_INS.filter((key) => settings[key] !== undefined)
}

function SaveError({ message }: { message: string | null }): React.JSX.Element | null {
  if (!message) return null
  return (
    <p role="alert" className="text-xs text-destructive">
      {message}
    </p>
  )
}

/**
 * A refresh failed while a previous snapshot is still on screen. The cached
 * switches stay visible, but the operator must learn the values may be stale
 * (e.g. a cleared opt-in) and get a way to retry.
 */
function StaleSnapshotNotice({
  refreshing,
  onRetry
}: {
  refreshing: boolean
  onRetry: () => void
}): React.JSX.Element {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      <span>无法刷新远程桌面设置，当前显示的可能是旧值。</span>
      <Button type="button" variant="outline" size="xs" disabled={refreshing} onClick={onRetry}>
        重试
      </Button>
    </div>
  )
}

function useSettingsRefresh(desktop: boolean) {
  const refresh = useRemoteAccessModel((s) => s.refresh)
  const credentialRevision = useSyncExternalStore(
    subscribeRemoteAccessCredentialChanges,
    getRemoteAccessCredentialRevision
  )
  const admissionRevision = desktop ? 0 : credentialRevision

  // biome-ignore lint/correctness/useExhaustiveDependencies: Admission changes must revalidate the model; request completion must not.
  useEffect(() => {
    void refresh('settings')
  }, [refresh, admissionRevision])

  useEffect(() => {
    const onFocus = () => void refresh('focus')
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  return refresh
}

function OptInToggle({
  row,
  checked,
  disabled,
  onChange
}: {
  row: OptInRow
  checked: boolean
  disabled: boolean
  onChange: (value: boolean) => void
}): React.JSX.Element {
  const id = `remote-desktop-optin-${row.key}`
  return (
    <div className={optInRowClass}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <label htmlFor={id} className="text-sm font-medium text-foreground">
          {row.title}
        </label>
        <p id={`${id}-description`} className={copyClass}>
          {row.description}
        </p>
      </div>
      <Switch
        id={id}
        className="mt-0.5 shrink-0"
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        aria-label={row.title}
        aria-describedby={`${id}-description`}
      />
    </div>
  )
}

/** Security-section opt-ins for the local operator, via either transport. */
export function RemoteDesktopSecurityToggles(): React.JSX.Element {
  const desktop = isTauriContext()
  const settings = useRemoteAccessModel((s) => s.settings)
  const settingsError = useRemoteAccessModel((s) => s.settingsError)
  const saving = useRemoteAccessModel((s) => s.savingSettings)
  const refreshing = useRemoteAccessModel((s) => s.refreshing)
  const refresh = useSettingsRefresh(desktop)
  const updateSettings = useRemoteAccessModel((s) => s.updateSettings)
  const [saveError, setSaveError] = useState<string | null>(null)

  const change = async (key: RemoteDesktopOptIn, value: boolean) => {
    setSaveError(null)
    try {
      await updateSettings({ [key]: value })
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      setSaveError(
        message === 'SCREEN_UNSUPPORTED'
          ? '这台设备不支持这项能力，无法开启；关闭仍可保存。'
          : '无法保存远程桌面设置，请重试'
      )
    }
  }

  if (settings && !settings.supported) {
    return <p className="text-sm text-muted-foreground">此设备不支持远程桌面</p>
  }

  if (!settings) {
    return (
      <div className="space-y-2 rounded-xl border border-border/70 bg-card/40 p-4">
        <p role="status" className="text-xs text-muted-foreground">
          {settingsError ? '无法读取远程桌面安全设置' : '正在读取远程桌面安全设置…'}
        </p>
        {settingsError && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={refreshing}
            onClick={() => void refresh('settings')}
          >
            重试
          </Button>
        )}
      </div>
    )
  }

  const present = remoteDesktopOptInsPresent(settings)

  return (
    <section className="space-y-3" aria-label="远程桌面安全选项">
      {settingsError && (
        <StaleSnapshotNotice refreshing={refreshing} onRetry={() => void refresh('settings')} />
      )}
      {present.length === 0 ? (
        <p className="text-sm text-muted-foreground">此设备没有可配置的远程桌面安全选项</p>
      ) : (
        <div className={dividedCardClass}>
          {optInRows
            .filter((row) => present.includes(row.key))
            .map((row) => {
              const checked = optInValue(settings, row.key)
              // Prerequisites apply only when enabling. Always allow clearing consent.
              // Background refreshes never disable already-loaded switches.
              const disabled = saving || (!checked && row.canEnable?.(settings) === false)
              return (
                <OptInToggle
                  key={row.key}
                  row={row}
                  checked={checked}
                  disabled={disabled}
                  onChange={(value) => void change(row.key, value)}
                />
              )
            })}
        </div>
      )}
      <SaveError message={saveError} />
    </section>
  )
}

/**
 * Screen section: host permissions in a fixed order (Screen Recording →
 * Accessibility, only while control is on). Checks run on focus or on demand;
 * the native app also polls for up to 30s while waiting for a grant.
 */
export function RemoteDesktopSettings(): React.JSX.Element {
  const desktop = isTauriContext()
  const settings = useRemoteAccessModel((s) => s.settings)
  const settingsError = useRemoteAccessModel((s) => s.settingsError)
  const saving = useRemoteAccessModel((s) => s.savingSettings)
  const refreshing = useRemoteAccessModel((s) => s.refreshing)
  const refresh = useSettingsRefresh(desktop)
  const updateSettings = useRemoteAccessModel((s) => s.updateSettings)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [permissionError, setPermissionError] = useState<string | null>(null)
  const [manualChecking, setManualChecking] = useState(false)
  // Retry window: opened when a required permission is missing, closed by the
  // 30s cap, by all grants being present, or by unmount. State (not a ref) so
  // the status line changes the moment the window closes.
  const [retryStatus, setRetryStatus] = useState<'idle' | 'active' | 'expired'>('idle')
  const retryDeadline = useRef<number | null>(null)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const required: PermissionKey[] = []
  if (settings?.supported && (settings.viewEnabled || settings.controlEnabled)) {
    required.push('screenRecording')
    if (settings.controlEnabled) required.push('accessibility')
  }
  // Both the retry window and the row list key off the same permission facts
  // as firstMissingRemotePermission, so the QR link and this section agree.
  const missing = firstMissingRemotePermission(settings)

  const stopRetry = useCallback(() => {
    clearTimeout(retryTimer.current)
    retryTimer.current = undefined
    retryDeadline.current = null
    setRetryStatus('idle')
  }, [])

  /** Re-arm the next 1s tick while the window is open; close it at the 30s cap. */
  const scheduleRetry = useCallback(() => {
    clearTimeout(retryTimer.current)
    retryTimer.current = undefined
    const deadline = retryDeadline.current
    if (deadline === null) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      retryDeadline.current = null
      setRetryStatus('expired')
      return
    }
    retryTimer.current = setTimeout(
      () => {
        if (Date.now() < deadline) void refresh('permissions')
        scheduleRetry()
      },
      Math.min(remaining, REMOTE_PERMISSION_RETRY_MS)
    )
  }, [refresh])

  const startRetryWindow = useCallback(() => {
    if (!desktop) return
    retryDeadline.current = Date.now() + REMOTE_PERMISSION_RETRY_LIMIT_MS
    setRetryStatus('active')
    scheduleRetry()
  }, [desktop, scheduleRetry])

  // Browser clients can check on focus or on demand without polling the host.
  useEffect(() => {
    if (!desktop || !missing) return
    startRetryWindow()
    return stopRetry
  }, [desktop, missing, startRetryWindow, stopRetry])

  const change = async (patch: Partial<RemoteDesktopSettingsUpdate>) => {
    setSaveError(null)
    try {
      await updateSettings(patch)
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      setSaveError(
        message === 'SCREEN_UNSUPPORTED'
          ? '这台设备不支持这项能力，无法开启；关闭仍可保存。'
          : '无法保存远程桌面设置，请重试'
      )
    }
  }

  const openPermission = async (id: PermissionId) => {
    setPermissionError(null)
    try {
      await openPrivacyPane(id)
    } catch {
      setPermissionError('无法打开系统设置。请手动打开「系统设置 → 隐私与安全性」检查权限')
    }
  }

  const checkPermissionsNow = async () => {
    setManualChecking(true)
    if (missing) startRetryWindow()
    try {
      await refresh('settings')
    } finally {
      setManualChecking(false)
    }
  }

  if (settings && !settings.supported) {
    return (
      <section className="space-y-3" aria-label="远程桌面">
        <p className="text-xs text-muted-foreground">此设备不支持远程桌面</p>
      </section>
    )
  }

  if (!settings) {
    return (
      <section
        className="space-y-2 rounded-xl border border-border/70 bg-card/40 p-4"
        aria-label="远程桌面"
      >
        {settingsError ? (
          <>
            <p role="alert" className="text-xs text-destructive">
              无法读取远程桌面设置。请重试
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing}
              onClick={() => void refresh('settings')}
            >
              重试
            </Button>
          </>
        ) : (
          <p role="status" className="text-xs text-muted-foreground">
            正在读取远程桌面设置…
          </p>
        )}
      </section>
    )
  }

  return (
    <section className="space-y-3" aria-label="远程桌面">
      {settingsError && (
        <StaleSnapshotNotice refreshing={refreshing} onRetry={() => void refresh('settings')} />
      )}
      <div className={dividedCardClass}>
        <div className={rowClass}>
          <label htmlFor="remote-desktop-view" className="text-sm font-medium text-foreground">
            允许查看桌面
          </label>
          <Switch
            id="remote-desktop-view"
            checked={settings.viewEnabled}
            disabled={saving}
            onCheckedChange={(value) => void change({ viewEnabled: value })}
            aria-label="允许查看桌面"
          />
        </div>
        <div className={rowClass}>
          <label htmlFor="remote-desktop-control" className="text-sm font-medium text-foreground">
            允许控制鼠标键盘
          </label>
          <Switch
            id="remote-desktop-control"
            checked={settings.controlEnabled}
            // The host forces control off when viewing is off; do not offer a
            // switch that pretends it could arm input against a disabled screen.
            disabled={saving || !settings.viewEnabled}
            onCheckedChange={(value) => void change({ controlEnabled: value })}
            aria-label="允许控制鼠标键盘"
          />
        </div>
      </div>

      {required.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border/70 bg-card/40">
          <div className="flex items-center justify-between gap-3 border-b border-border/60 px-4 py-2.5">
            <h4 className="text-xs font-medium text-muted-foreground">系统权限</h4>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={manualChecking}
              onClick={() => void checkPermissionsNow()}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn('size-3', manualChecking && 'animate-spin')}
              />
              {manualChecking ? '检查中…' : '手动检查权限'}
            </Button>
          </div>
          <div className="divide-y divide-border/60">
            {required.map((id) => {
              const granted = settings.permissions[id]
              const name = permissionLabels[id]
              return (
                <div key={id} className={rowClass}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{name}</span>
                      <span
                        data-testid={`${id}-state`}
                        className={cn(
                          'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium ring-1 ring-inset',
                          granted
                            ? 'bg-emerald-500/10 text-emerald-400 ring-emerald-500/25'
                            : 'bg-amber-500/10 text-amber-400 ring-amber-500/25'
                        )}
                      >
                        {granted && <CheckCircle2 className="size-3" aria-hidden="true" />}
                        {granted ? '已授权' : '未授权'}
                      </span>
                    </div>
                    {!granted && <p className={copyClass}>{permissionMissingHint[id]}</p>}
                  </div>
                  {desktop && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="shrink-0"
                      onClick={() => void openPermission(id)}
                      title={`在系统设置中检查${name}权限`}
                      aria-label={`打开${name}系统设置`}
                    >
                      <ExternalLink aria-hidden="true" />
                      系统设置
                    </Button>
                  )}
                </div>
              )
            })}
          </div>
          {((!desktop && missing) ||
            (desktop && missing && retryStatus !== 'idle') ||
            permissionError) && (
            <div className="space-y-1.5 border-t border-border/60 bg-secondary/20 px-4 py-2.5">
              {!desktop && missing && (
                <p className={copyClass}>请在主机的 macOS 上授权后再检查。</p>
              )}
              {desktop && missing && retryStatus !== 'idle' && (
                <p role="status" className={copyClass} data-testid="permission-retry-status">
                  {retryStatus === 'active'
                    ? '正在等待授权，每秒自动检查，最多 30 秒。'
                    : '自动检查已停止。若已授权但仍显示未授权，请在 macOS「隐私与安全性」中移除并重新添加此应用，然后重启应用。'}
                </p>
              )}
              {permissionError && (
                <p role="alert" className="text-xs text-destructive">
                  {permissionError}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {desktop && (
        <div>
          <Button variant="outline" size="sm" asChild>
            <Link to={remoteAccessHref('connection')} replace state={{ remoteTabSwitch: true }}>
              <QrCode aria-hidden="true" />
              生成配对二维码
            </Link>
          </Button>
        </div>
      )}

      <SaveError message={saveError} />
    </section>
  )
}
