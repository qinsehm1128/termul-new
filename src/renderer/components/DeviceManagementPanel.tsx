import {
  REMOTE_DEVICE_SCOPES,
  type RemoteDevice,
  type RemoteDeviceAuditEntry,
  type RemoteDeviceList,
  type RemoteDevicePathObservation,
  type RemoteDeviceScope
} from '@shared/remote-devices'
import { History, QrCode, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { remoteAccessHref } from '@/lib/remote-access-navigation'
import { remoteDevicesApi } from '@/lib/remote-devices-api'
import { cn } from '@/lib/utils'
import { useProjectStore } from '@/stores/project-store'

const scopeLabels: Record<RemoteDeviceScope, string> = {
  view: '查看',
  'terminal.input': '终端输入',
  'terminal.create': '新建终端',
  'agent.run': '运行 Agent',
  'files.write': '修改文件',
  'git.write': 'Git 写入',
  'screen.view': '查看屏幕',
  'screen.control': '控制屏幕',
  'plugins.use': '使用插件'
}
const auditLabels: Record<string, string> = {
  device_pair: '设备配对',
  device_revoke: '撤销配对',
  device_disconnect: '断开连接',
  scope_denied: '权限拒绝'
}
const timeLabel = (at: number): string => new Date(at * 1000).toLocaleString()
const pathFreshnessMs = 10_000
const pathLabels: Record<RemoteDevicePathObservation['kind'], string> = {
  lan: 'LAN',
  tailnet: 'Tailnet',
  p2p: 'P2P',
  relay: 'Relay',
  unknown: '未知'
}
const pathBadgeClass =
  'rounded-full border border-border/70 bg-secondary/50 px-2 py-0.5 font-mono text-2xs text-muted-foreground'

function DevicePathBadges({
  observation
}: {
  observation?: RemoteDevicePathObservation
}): React.JSX.Element {
  const [, setClock] = useState(0)
  const now = Date.now()
  const expiresAt =
    observation?.active === true &&
    Number.isSafeInteger(observation.observedAtMs) &&
    observation.observedAtMs > 0 &&
    observation.observedAtMs <= now &&
    now - observation.observedAtMs < pathFreshnessMs
      ? observation.observedAtMs + pathFreshnessMs
      : null
  useEffect(() => {
    if (expiresAt === null) return
    const timer = setTimeout(() => setClock(Date.now()), Math.max(0, expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [expiresAt])

  const kind =
    expiresAt !== null && observation && Object.hasOwn(pathLabels, observation.kind)
      ? observation.kind
      : undefined
  const { rttUs, sampleSource } = observation ?? {}
  // A relay probe is its own measurement; host-to-relay QUIC RTT is not a substitute.
  const hasMatchingSource =
    kind === 'relay'
      ? sampleSource === 'relayProbe'
      : kind !== undefined && (sampleSource === 'quic' || sampleSource === 'pathProbe')
  const rtt =
    hasMatchingSource && rttUs !== undefined && Number.isSafeInteger(rttUs) && rttUs > 0
      ? `${rttUs < 1_000 ? '<1' : Math.round(rttUs / 1_000)} ms`
      : null
  return (
    <div className="flex flex-wrap gap-1.5">
      <span className={pathBadgeClass}>路径 · {pathLabels[kind ?? 'unknown']}</span>
      <span className={pathBadgeClass}>
        {rtt && kind === 'relay' ? '中继探针 RTT' : 'RTT'} · {rtt ?? '—'}
      </span>
    </div>
  )
}

function DeviceRow({
  device,
  busy,
  run
}: {
  device: RemoteDevice
  busy: boolean
  run: (operation: () => Promise<void>) => Promise<void>
}): React.JSX.Element {
  const [name, setName] = useState(device.name)
  useEffect(() => setName(device.name), [device.name])
  const revoked = device.revokedAt != null
  const editable = !busy && !revoked && !device.legacy
  const online = !revoked && device.connectionCount > 0
  return (
    <li
      className="space-y-2.5 rounded-xl border border-border/70 bg-card/40 px-4 py-3"
      aria-label={device.name}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-sm font-medium text-foreground" title={device.platform}>
          {device.name}
        </span>
        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-1.5 text-2xs',
            online ? 'text-emerald-400' : 'text-muted-foreground'
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              'size-1.5 rounded-full',
              online ? 'bg-emerald-400' : 'bg-muted-foreground/40'
            )}
          />
          {revoked
            ? '已撤销'
            : device.connectionCount > 0
              ? `在线 · ${device.connectionCount} 个连接`
              : '离线'}
        </span>
      </div>
      <DevicePathBadges observation={revoked ? undefined : device.pathObservation} />
      {device.legacy && (
        <div className="text-2xs text-destructive" role="note">
          旧版主机凭据 · 不可单独撤销
        </div>
      )}
      <details className="text-xs">
        <summary className="w-fit cursor-pointer text-muted-foreground hover:text-foreground">
          设备与权限
        </summary>
        <div className="mt-2.5 space-y-2.5 rounded-lg border border-border/60 bg-secondary/20 p-3">
          <div className="text-2xs text-muted-foreground">
            {device.platform} · 最近活跃 {timeLabel(device.lastSeen)}
          </div>
          <div className="text-2xs text-muted-foreground">配对于 {timeLabel(device.createdAt)}</div>
          {!device.legacy && (
            <form
              className="flex gap-1.5"
              onSubmit={(event) => {
                event.preventDefault()
                if (editable && name.trim())
                  void run(() => remoteDevicesApi.rename(device.id, name.trim()))
              }}
            >
              <input
                aria-label={`${device.name} 名称`}
                className="h-7 min-w-0 flex-1 rounded-md border border-input/80 bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring/70 focus-visible:ring-1 focus-visible:ring-ring/35"
                value={name}
                disabled={!editable}
                maxLength={128}
                onChange={(event) => setName(event.target.value)}
              />
              <Button
                type="submit"
                variant="outline"
                size="sm"
                disabled={!editable || !name.trim() || name.trim() === device.name}
              >
                保存
              </Button>
            </form>
          )}
          <fieldset
            disabled={!editable}
            className="grid grid-cols-2 gap-2 text-2xs"
            aria-label={`${device.name} 权限`}
          >
            {REMOTE_DEVICE_SCOPES.map((scope) => (
              <label key={scope} className="flex items-center gap-1.5 text-foreground">
                <input
                  type="checkbox"
                  checked={device.scopes.includes(scope)}
                  onChange={(event) => {
                    const scopes = event.target.checked
                      ? [...device.scopes, scope]
                      : device.scopes.filter((item) => item !== scope)
                    void run(() => remoteDevicesApi.setPermissions(device.id, scopes))
                  }}
                />
                {scopeLabels[scope]}
              </label>
            ))}
          </fieldset>
          {!device.legacy && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!editable}
              title="授予全部设备权限，不含主机管理"
              onClick={() => void run(() => remoteDevicesApi.grantAll(device.id))}
            >
              全部授权
            </Button>
          )}
        </div>
      </details>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy || revoked || device.connectionCount === 0}
          title="仅关闭当前连接，设备可重新连接"
          onClick={() => void run(() => remoteDevicesApi.disconnect(device.id))}
        >
          断开连接
        </Button>
        {!device.legacy && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            disabled={busy || revoked}
            title="撤销凭据，设备必须重新配对"
            onClick={() => void run(() => remoteDevicesApi.revoke(device.id))}
          >
            撤销配对
          </Button>
        )}
      </div>
    </li>
  )
}

interface DeviceManagementPanelProps {
  devices: RemoteDeviceList | null
  audit: RemoteDeviceAuditEntry[] | null
  devicesError: boolean
  refreshing: boolean
  refresh: (reason: 'devices' | 'manual') => Promise<void>
  invalidateDevices: () => Promise<void>
  revokeAll: () => Promise<void>
}

/** Rendered by the Remote Access Center for local operators only. */
export function DeviceManagementPanel({
  devices: list,
  audit,
  devicesError,
  refreshing,
  refresh,
  invalidateDevices,
  revokeAll
}: DeviceManagementPanelProps): React.JSX.Element {
  const projectId = useProjectStore((state) => state.activeProjectId)
  const [allProjects, setAllProjects] = useState(false)
  const [busy, setBusy] = useState(false)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showAudit, setShowAudit] = useState(false)
  const pendingMutation = useRef(false)
  const run = async (operation: () => Promise<void>): Promise<void> => {
    if (pendingMutation.current) return
    pendingMutation.current = true
    setBusy(true)
    setError(null)
    try {
      await operation()
    } catch {
      setError('设备操作失败，请重试')
    } finally {
      pendingMutation.current = false
      setBusy(false)
    }
  }
  const runDeviceMutation = (operation: () => Promise<void>): Promise<void> =>
    run(async () => {
      await operation()
      await invalidateDevices()
    })
  const handleManualRefresh = async () => {
    setManualRefreshing(true)
    try {
      await refresh('manual')
    } finally {
      setManualRefreshing(false)
    }
  }
  const devices = list?.devices ?? []
  const visible = devices.filter(
    (device) => allProjects || projectId == null || device.projectId === projectId
  )
  return (
    <section className="space-y-3" aria-label="设备管理">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/40 px-4 py-2.5">
        <Button variant="outline" size="sm" asChild>
          <Link to={remoteAccessHref('connection')} replace state={{ remoteTabSwitch: true }}>
            <QrCode aria-hidden="true" />
            前往连接设置配对设备
          </Link>
        </Button>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            aria-label="全部设备"
            checked={allProjects}
            onChange={(event) => setAllProjects(event.target.checked)}
          />
          全部设备 ({devices.length})
        </label>
      </div>
      {error && (
        <div role="alert" className="text-xs text-destructive">
          {error}
        </div>
      )}
      {devicesError && (
        <div role="alert" className="text-xs text-destructive">
          设备列表加载失败，请刷新重试
        </div>
      )}
      {list === null ? (
        !devicesError && (
          <div
            role="status"
            className="rounded-xl border border-border/70 bg-card/40 px-4 py-6 text-center text-xs text-muted-foreground"
          >
            加载中…
          </div>
        )
      ) : visible.length === 0 ? (
        <div className="rounded-xl border border-border/70 bg-card/40 px-4 py-6 text-center text-xs text-muted-foreground">
          暂无设备
        </div>
      ) : (
        <ul className="space-y-2.5">
          {visible.map((device) => (
            <DeviceRow
              key={device.id}
              device={device}
              busy={busy || devicesError}
              run={runDeviceMutation}
            />
          ))}
        </ul>
      )}
      <AlertDialog>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || manualRefreshing}
            onClick={() => void handleManualRefresh()}
          >
            <RefreshCw aria-hidden="true" className={cn(manualRefreshing && 'animate-spin')} />
            刷新设备
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={showAudit}
            onClick={() => {
              setShowAudit(!showAudit)
              if (!showAudit) void refresh('devices')
            }}
          >
            <History aria-hidden="true" />
            {showAudit ? '收起记录' : '操作记录'}
          </Button>
          <AlertDialogTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="ml-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busy}
            >
              <Trash2 aria-hidden="true" />
              撤销所有设备配对
            </Button>
          </AlertDialogTrigger>
        </div>
        <AlertDialogContent>
          <AlertDialogTitle>撤销所有设备配对？</AlertDialogTitle>
          <AlertDialogDescription>
            此操作会撤销这台主机上所有项目的设备配对和旧版主机凭据，使尚未使用的配对码立即失效，并断开现有连接。所有设备都必须重新配对。
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => void run(revokeAll)}
            >
              撤销全部并断开
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {showAudit &&
        (audit?.length ? (
          <ul
            aria-label="操作记录"
            className="max-h-48 space-y-1 overflow-y-auto rounded-xl border border-border/70 bg-card/40 px-4 py-3 text-xs text-muted-foreground"
          >
            {audit
              .slice()
              .reverse()
              .map((entry, index) => (
                <li key={`${entry.at}-${index}`}>
                  {timeLabel(entry.at)} · {auditLabels[entry.event] ?? entry.event} ·{' '}
                  {devices.find((device) => device.id === entry.deviceId)?.name ?? entry.deviceId}
                  {entry.capability ? ` · ${entry.capability}` : ''}
                </li>
              ))}
          </ul>
        ) : (
          <div role="status" className="text-xs text-muted-foreground">
            {audit ? '暂无操作记录' : refreshing ? '正在加载操作记录…' : '操作记录暂不可用'}
          </div>
        ))}
    </section>
  )
}
