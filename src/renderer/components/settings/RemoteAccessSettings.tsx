import type {
  SeRelayDeployResult,
  SshConfigHost,
  TunnelConfigUpdate,
  TunnelConfigView,
  TunnelProviderKind
} from '@shared/types/ipc.types'
import { Check, ChevronDown, Search, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { tunnelConfigApi } from '@/lib/api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { useSSHStore } from '@/stores/ssh-store'

const PROVIDERS: TunnelProviderKind[] = [
  'seRelay',
  'cloudflareQuick',
  'cloudflareNamed',
  'frp',
  'sshReverse'
]

const EMPTY_VIEW: TunnelConfigView = {
  provider: 'cloudflareQuick',
  cloudflareNamedHostname: null,
  cloudflareNamedLocalPort: null,
  cloudflareNamedTokenSet: false,
  frpServerAddr: null,
  frpServerPort: null,
  frpCustomDomain: null,
  frpRemotePort: null,
  frpPublicHttps: false,
  frpTokenSet: false,
  sshHost: null,
  sshPort: null,
  sshUser: null,
  sshRemotePort: null,
  sshPublicHostname: null,
  sshIdentityFile: null,
  sshPublicHttps: false,
  sshPrivateKeySet: false,
  sshPasswordSet: false,
  seRelaySshProfileId: null,
  seRelayPort: null,
  seRelayPublicHostname: null,
  seRelaySpkiSha256: null,
  seRelayDeployedVersion: null,
  seRelaySecretSet: false
}

export function RemoteAccessSettings(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const desktop = isTauriContext()
  const sshProfiles = useSSHStore((state) => state.profiles)
  const loadSshProfiles = useSSHStore((state) => state.loadProfiles)
  const [view, setView] = useState<TunnelConfigView>(EMPTY_VIEW)
  const [hostname, setHostname] = useState('')
  const [namedPort, setNamedPort] = useState('')
  const [namedToken, setNamedToken] = useState('')
  const [frpAddr, setFrpAddr] = useState('')
  const [frpPort, setFrpPort] = useState('')
  const [frpDomain, setFrpDomain] = useState('')
  const [frpRemotePort, setFrpRemotePort] = useState('')
  const [frpToken, setFrpToken] = useState('')
  const [sshHosts, setSshHosts] = useState<SshConfigHost[]>([])
  const [sshConfigName, setSshConfigName] = useState('')
  const [sshHost, setSshHost] = useState('')
  const [sshPort, setSshPort] = useState('')
  const [sshUser, setSshUser] = useState('')
  const [sshRemotePort, setSshRemotePort] = useState('')
  const [sshPublicHostname, setSshPublicHostname] = useState('')
  const [sshIdentityFile, setSshIdentityFile] = useState('')
  const [sshPrivateKey, setSshPrivateKey] = useState('')
  const [sshPassword, setSshPassword] = useState('')
  const [seRelayProfileId, setSeRelayProfileId] = useState('')
  const [seRelayPort, setSeRelayPort] = useState('8443')
  const [seRelayPublicHostname, setSeRelayPublicHostname] = useState('')
  const [deploying, setDeploying] = useState(false)
  const [deployResult, setDeployResult] = useState<SeRelayDeployResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)

  const applyView = useCallback((next: TunnelConfigView) => {
    setView(next)
    setHostname(next.cloudflareNamedHostname ?? '')
    setNamedPort(next.cloudflareNamedLocalPort ? String(next.cloudflareNamedLocalPort) : '')
    setFrpAddr(next.frpServerAddr ?? '')
    setFrpPort(next.frpServerPort ? String(next.frpServerPort) : '')
    setFrpDomain(next.frpCustomDomain ?? '')
    setFrpRemotePort(next.frpRemotePort ? String(next.frpRemotePort) : '')
    setSshHost(next.sshHost ?? '')
    setSshPort(next.sshPort ? String(next.sshPort) : '')
    setSshUser(next.sshUser ?? '')
    setSshRemotePort(next.sshRemotePort ? String(next.sshRemotePort) : '')
    setSshPublicHostname(next.sshPublicHostname ?? '')
    setSshIdentityFile(next.sshIdentityFile ?? '')
    setSeRelayProfileId(next.seRelaySshProfileId ?? '')
    setSeRelayPort(next.seRelayPort ? String(next.seRelayPort) : '8443')
    setSeRelayPublicHostname(next.seRelayPublicHostname ?? '')
    setNamedToken('')
    setFrpToken('')
    setSshPrivateKey('')
    setSshPassword('')
  }, [])

  useEffect(() => {
    if (!desktop) {
      setLoaded(true)
      return
    }
    let cancelled = false
    void loadSshProfiles().catch(() => {})
    void Promise.all([tunnelConfigApi.get(), tunnelConfigApi.listSshHosts()]).then(
      ([configResult, hostsResult]) => {
        if (cancelled) return
        if (configResult.success) applyView(configResult.data)
        else toast.error(configResult.error ?? t('remoteAccess.loadFailed'))
        if (hostsResult.success) setSshHosts(hostsResult.data)
        setLoaded(true)
      }
    )
    return () => {
      cancelled = true
    }
  }, [applyView, desktop, loadSshProfiles, t])

  const persist = async (update: TunnelConfigUpdate, silent = false): Promise<boolean> => {
    if (!desktop) return false
    setBusy(true)
    try {
      const result = await tunnelConfigApi.set(update)
      if (result.success) {
        applyView(result.data)
        if (!silent) toast.success(t('remoteAccess.saved'))
        return true
      }
      toast.error(result.error ?? t('remoteAccess.saveFailed'))
      return false
    } finally {
      setBusy(false)
    }
  }

  const detailsUpdate = (): TunnelConfigUpdate => ({
    provider: view.provider,
    cloudflareNamedHostname: hostname,
    cloudflareNamedLocalPort: namedPort ? Number(namedPort) : null,
    frpServerAddr: frpAddr,
    frpServerPort: frpPort ? Number(frpPort) : null,
    frpCustomDomain: frpDomain,
    frpRemotePort: frpRemotePort ? Number(frpRemotePort) : null,
    frpPublicHttps: false,
    sshHost,
    sshPort: sshPort ? Number(sshPort) : null,
    sshUser,
    sshRemotePort: sshRemotePort ? Number(sshRemotePort) : null,
    sshPublicHostname,
    sshIdentityFile,
    sshPublicHttps: false,
    seRelaySshProfileId: seRelayProfileId || null,
    seRelayPort: seRelayPort ? Number(seRelayPort) : 8443,
    seRelayPublicHostname: seRelayPublicHostname || null
  })

  const saveProvider = (provider: TunnelProviderKind): void => {
    setDeployResult(null)
    void persist({ ...detailsUpdate(), provider })
  }

  const saveDetails = (): void => {
    void persist({
      ...detailsUpdate(),
      cloudflareNamedToken: namedToken.trim() ? namedToken.trim() : undefined,
      frpToken: frpToken.trim() ? frpToken.trim() : undefined,
      sshPrivateKey: sshPrivateKey.trim() ? sshPrivateKey.trim() : undefined,
      sshPassword: sshPassword.trim() ? sshPassword.trim() : undefined
    })
  }

  const saveAndDeploySeRelay = async (): Promise<void> => {
    const saved = await persist(
      {
        ...detailsUpdate(),
        provider: 'seRelay',
        sshPrivateKey: sshPrivateKey.trim() ? sshPrivateKey.trim() : undefined,
        sshPassword: sshPassword.trim() ? sshPassword.trim() : undefined
      },
      true
    )
    if (!saved) return
    setDeploying(true)
    try {
      const result = await tunnelConfigApi.deploySeRelay()
      if (result.success) {
        setDeployResult(result.data)
        const refreshed = await tunnelConfigApi.get()
        if (refreshed.success) applyView(refreshed.data)
        toast.success(
          t('remoteAccess.seRelayDeployed', {
            version: result.data.version,
            host: result.data.host,
            port: result.data.port
          })
        )
      } else {
        toast.error(result.error ?? t('remoteAccess.seRelayDeployFailed'))
      }
    } finally {
      setDeploying(false)
    }
  }

  const probeSeRelay = async (): Promise<void> => {
    setDeploying(true)
    try {
      const result = await tunnelConfigApi.probeSeRelay()
      if (result.success) {
        setDeployResult(result.data)
      } else {
        toast.error(result.error ?? t('remoteAccess.seRelayDeployFailed'))
      }
    } finally {
      setDeploying(false)
    }
  }

  const applySavedSshProfile = (profileId: string): void => {
    setSeRelayProfileId(profileId)
    const profile = sshProfiles.find((item) => item.id === profileId)
    if (!profile) return
    setSshConfigName('')
    setSshHost(profile.host)
    setSshPort(String(profile.port))
    setSshUser(profile.username)
    setSshIdentityFile(profile.privateKeyPath ?? '')
    if (!seRelayPort) setSeRelayPort('8443')
  }

  const applySshConfigHost = (name: string): void => {
    setSshConfigName(name)
    setSeRelayProfileId('')
    const profile = sshHosts.find((host) => host.name === name)
    if (!profile) return
    setSshHost(profile.host)
    setSshPort(String(profile.port))
    setSshUser(profile.username)
    setSshIdentityFile(profile.privateKeyPath ?? '')
    if (view.provider === 'seRelay') {
      if (!seRelayPort) setSeRelayPort('8443')
    } else if (!sshRemotePort) {
      setSshRemotePort('18787')
    }
  }

  const sshHostOptions = useMemo<SshPickerOption[]>(
    () =>
      sshHosts.map((host) => ({
        value: host.name,
        name: host.name,
        host: host.host,
        port: host.port,
        username: host.username
      })),
    [sshHosts]
  )

  const sshProfileOptions = useMemo<SshPickerOption[]>(
    () =>
      sshProfiles.map((profile) => ({
        value: profile.id,
        name: profile.name,
        host: profile.host,
        port: profile.port,
        username: profile.username
      })),
    [sshProfiles]
  )

  if (!desktop) {
    return <p className="text-sm text-muted-foreground">{t('remoteAccess.desktopOnly')}</p>
  }

  if (!loaded) {
    return <p className="text-sm text-muted-foreground">{t('remoteAccess.loading')}</p>
  }

  return (
    <div className="space-y-5">
      <div>
        <label
          className="block text-sm font-medium text-secondary-foreground mb-2"
          htmlFor="tunnel-provider"
        >
          {t('remoteAccess.provider')}
        </label>
        <select
          id="tunnel-provider"
          value={view.provider}
          disabled={busy}
          onChange={(event) => saveProvider(event.target.value as TunnelProviderKind)}
          className="w-full bg-secondary/50 border border-border rounded-lg px-3 py-2 text-sm text-foreground focus:ring-2 focus:ring-primary focus:border-transparent outline-none"
        >
          {PROVIDERS.map((provider) => (
            <option key={provider} value={provider}>
              {t(`remoteAccess.providers.${provider}`)}
            </option>
          ))}
        </select>
        <p className="text-xs text-muted-foreground mt-1">
          {t(`remoteAccess.hints.${view.provider}`)}
        </p>
      </div>

      {view.provider === 'cloudflareNamed' && (
        <div className="space-y-3">
          <Field
            id="cf-hostname"
            label={t('remoteAccess.namedHostname')}
            hint={t('remoteAccess.namedHostnameHint')}
            value={hostname}
            onChange={setHostname}
            placeholder="se.example.com"
          />
          <Field
            id="cf-local-port"
            label={t('remoteAccess.namedLocalPort')}
            hint={t('remoteAccess.namedLocalPortHint')}
            value={namedPort}
            onChange={setNamedPort}
            placeholder="18787"
            inputMode="numeric"
          />
          <Field
            id="cf-token"
            label={t('remoteAccess.namedToken')}
            hint={
              view.cloudflareNamedTokenSet
                ? t('remoteAccess.tokenSet')
                : t('remoteAccess.namedTokenHint')
            }
            value={namedToken}
            onChange={setNamedToken}
            type="password"
            autoComplete="off"
          />
        </div>
      )}

      {view.provider === 'frp' && (
        <div className="space-y-3">
          <Field
            id="frp-addr"
            label={t('remoteAccess.frpServerAddr')}
            hint={t('remoteAccess.frpServerAddrHint')}
            value={frpAddr}
            onChange={setFrpAddr}
            placeholder="vps.example.com"
          />
          <Field
            id="frp-port"
            label={t('remoteAccess.frpServerPort')}
            hint={t('remoteAccess.frpServerPortHint')}
            value={frpPort}
            onChange={setFrpPort}
            placeholder="7000"
            inputMode="numeric"
          />
          <Field
            id="frp-domain"
            label={t('remoteAccess.frpCustomDomain')}
            hint={t('remoteAccess.frpCustomDomainHint')}
            value={frpDomain}
            onChange={setFrpDomain}
            placeholder="se.example.com"
          />
          <Field
            id="frp-remote-port"
            label={t('remoteAccess.frpRemotePort')}
            hint={t('remoteAccess.frpRemotePortHint')}
            value={frpRemotePort}
            onChange={setFrpRemotePort}
            placeholder="18787"
            inputMode="numeric"
          />
          <Field
            id="frp-token"
            label={t('remoteAccess.frpToken')}
            hint={view.frpTokenSet ? t('remoteAccess.tokenSet') : t('remoteAccess.frpTokenHint')}
            value={frpToken}
            onChange={setFrpToken}
            type="password"
            autoComplete="off"
          />
        </div>
      )}

      {view.provider === 'sshReverse' && (
        <div className="space-y-3">
          {sshHostOptions.length > 0 && (
            <SearchableSshPicker
              id="ssh-config-host"
              label={t('remoteAccess.sshConfigHost')}
              hint={t('remoteAccess.sshConfigHostHint')}
              value={sshConfigName}
              emptyLabel={t('remoteAccess.sshConfigHostNone')}
              searchPlaceholder={t('remoteAccess.sshSearchPlaceholder')}
              noMatchesLabel={t('remoteAccess.sshSearchNoMatches')}
              clearSearchLabel={t('remoteAccess.sshSearchClear')}
              disabled={busy}
              options={sshHostOptions}
              onChange={applySshConfigHost}
            />
          )}
          <Field
            id="ssh-host"
            label={t('remoteAccess.sshHost')}
            hint={t('remoteAccess.sshHostHint')}
            value={sshHost}
            onChange={setSshHost}
            placeholder="vps.example.com"
          />
          <Field
            id="ssh-port"
            label={t('remoteAccess.sshPort')}
            hint={t('remoteAccess.sshPortHint')}
            value={sshPort}
            onChange={setSshPort}
            placeholder="22"
            inputMode="numeric"
          />
          <Field
            id="ssh-user"
            label={t('remoteAccess.sshUser')}
            hint={t('remoteAccess.sshUserHint')}
            value={sshUser}
            onChange={setSshUser}
            placeholder="ubuntu"
          />
          <Field
            id="ssh-password"
            label={t('remoteAccess.sshPassword')}
            hint={
              view.sshPasswordSet ? t('remoteAccess.tokenSet') : t('remoteAccess.sshPasswordHint')
            }
            value={sshPassword}
            onChange={setSshPassword}
            type="password"
            autoComplete="off"
          />
          <Field
            id="ssh-remote-port"
            label={t('remoteAccess.sshRemotePort')}
            hint={t('remoteAccess.sshRemotePortHint')}
            value={sshRemotePort}
            onChange={setSshRemotePort}
            placeholder="18787"
            inputMode="numeric"
          />
          <Field
            id="ssh-public-hostname"
            label={t('remoteAccess.sshPublicHostname')}
            hint={t('remoteAccess.sshPublicHostnameHint')}
            value={sshPublicHostname}
            onChange={setSshPublicHostname}
            placeholder="vps.example.com:18787"
          />
          <Field
            id="ssh-identity-file"
            label={t('remoteAccess.sshIdentityFile')}
            hint={t('remoteAccess.sshIdentityFileHint')}
            value={sshIdentityFile}
            onChange={setSshIdentityFile}
            placeholder="~/.ssh/id_ed25519"
          />
          <Field
            id="ssh-private-key"
            label={t('remoteAccess.sshPrivateKey')}
            hint={
              view.sshPrivateKeySet
                ? t('remoteAccess.tokenSet')
                : t('remoteAccess.sshPrivateKeyHint')
            }
            value={sshPrivateKey}
            onChange={setSshPrivateKey}
            type="password"
            autoComplete="off"
          />
        </div>
      )}

      {view.provider === 'seRelay' && (
        <div className="space-y-3">
          {sshProfileOptions.length > 0 && (
            <SearchableSshPicker
              id="se-relay-ssh-profile"
              label={t('remoteAccess.seRelaySavedProfile')}
              value={seRelayProfileId}
              emptyLabel={t('remoteAccess.seRelaySavedProfileNone')}
              searchPlaceholder={t('remoteAccess.sshSearchPlaceholder')}
              noMatchesLabel={t('remoteAccess.sshSearchNoMatches')}
              clearSearchLabel={t('remoteAccess.sshSearchClear')}
              disabled={busy || deploying}
              options={sshProfileOptions}
              onChange={applySavedSshProfile}
            />
          )}
          {sshHostOptions.length > 0 && (
            <SearchableSshPicker
              id="se-relay-ssh-config-host"
              label={t('remoteAccess.sshConfigHost')}
              value={sshConfigName}
              emptyLabel={t('remoteAccess.sshConfigHostNone')}
              searchPlaceholder={t('remoteAccess.sshSearchPlaceholder')}
              noMatchesLabel={t('remoteAccess.sshSearchNoMatches')}
              clearSearchLabel={t('remoteAccess.sshSearchClear')}
              disabled={busy || deploying}
              options={sshHostOptions}
              onChange={applySshConfigHost}
            />
          )}
          <Field
            id="se-relay-ssh-host"
            label={t('remoteAccess.sshHost')}
            hint={t('remoteAccess.sshHostHint')}
            value={sshHost}
            onChange={setSshHost}
            placeholder="vps.example.com"
          />
          <div className="grid grid-cols-2 gap-3">
            <Field
              id="se-relay-ssh-port"
              label={t('remoteAccess.sshPort')}
              hint={t('remoteAccess.sshPortHint')}
              value={sshPort}
              onChange={setSshPort}
              placeholder="22"
              inputMode="numeric"
            />
            <Field
              id="se-relay-port"
              label={t('remoteAccess.seRelayPort')}
              hint={t('remoteAccess.seRelayPortHint')}
              value={seRelayPort}
              onChange={setSeRelayPort}
              placeholder="8443"
              inputMode="numeric"
            />
          </div>
          <Field
            id="se-relay-ssh-user"
            label={t('remoteAccess.sshUser')}
            hint={t('remoteAccess.sshUserHint')}
            value={sshUser}
            onChange={setSshUser}
            placeholder="root"
          />
          <Field
            id="se-relay-public-hostname"
            label={t('remoteAccess.sshPublicHostname')}
            hint={t('remoteAccess.sshPublicHostnameHint')}
            value={seRelayPublicHostname}
            onChange={setSeRelayPublicHostname}
            placeholder="relay.example.com"
          />
          <Field
            id="se-relay-ssh-identity"
            label={t('remoteAccess.sshIdentityFile')}
            hint={t('remoteAccess.sshIdentityFileHint')}
            value={sshIdentityFile}
            onChange={setSshIdentityFile}
            placeholder="~/.ssh/id_ed25519"
          />
          <Field
            id="se-relay-ssh-password"
            label={t('remoteAccess.sshPassword')}
            hint={
              view.sshPasswordSet ? t('remoteAccess.tokenSet') : t('remoteAccess.sshPasswordHint')
            }
            value={sshPassword}
            onChange={setSshPassword}
            type="password"
            autoComplete="off"
          />
          <Field
            id="se-relay-ssh-private-key"
            label={t('remoteAccess.sshPrivateKey')}
            hint={
              view.sshPrivateKeySet
                ? t('remoteAccess.tokenSet')
                : t('remoteAccess.sshPrivateKeyHint')
            }
            value={sshPrivateKey}
            onChange={setSshPrivateKey}
            type="password"
            autoComplete="off"
          />
          {(deployResult || view.seRelayDeployedVersion) && (
            <div className="rounded-md border border-border bg-muted/30 p-3 text-xs space-y-1">
              <div className="font-medium text-foreground">
                {deployResult
                  ? t('remoteAccess.seRelayDeployed', {
                      version: deployResult.version,
                      host: deployResult.host,
                      port: deployResult.port
                    })
                  : `se-relay ${view.seRelayDeployedVersion}`}
              </div>
              {deployResult && (
                <div className="flex flex-wrap gap-2 text-[11px]">
                  <span
                    className={
                      deployResult.udpQuicReachable ? 'text-emerald-500' : 'text-amber-500'
                    }
                  >
                    {deployResult.udpQuicReachable
                      ? t('remoteAccess.seRelayUdpReady')
                      : t('remoteAccess.seRelayUdpBlocked')}
                  </span>
                  <span
                    className={
                      deployResult.tcpHttpReachable ? 'text-emerald-500' : 'text-destructive'
                    }
                  >
                    {deployResult.tcpHttpReachable
                      ? t('remoteAccess.seRelayTcpReady')
                      : t('remoteAccess.seRelayTcpBlocked')}
                  </span>
                </div>
              )}
              {deployResult?.diagnostic && (
                <p className="text-muted-foreground break-words">{deployResult.diagnostic}</p>
              )}
            </div>
          )}
        </div>
      )}

      {view.provider === 'seRelay' ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || deploying}
            onClick={() => void saveAndDeploySeRelay()}
            className="inline-flex items-center justify-center rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {deploying
              ? t('remoteAccess.seRelayDeploying')
              : t('remoteAccess.seRelaySaveAndDeploy')}
          </button>
          <button
            type="button"
            disabled={busy || deploying}
            onClick={() => void probeSeRelay()}
            className="inline-flex items-center justify-center rounded-md border border-border bg-secondary px-3 py-1.5 text-xs hover:bg-secondary/80 disabled:opacity-50"
          >
            {t('remoteAccess.seRelayProbe')}
          </button>
        </div>
      ) : view.provider !== 'cloudflareQuick' ? (
        <button
          type="button"
          disabled={busy}
          onClick={saveDetails}
          className="inline-flex items-center justify-center rounded-md border border-border bg-secondary px-3 py-1.5 text-xs hover:bg-secondary/80 disabled:opacity-50"
        >
          {t('remoteAccess.save')}
        </button>
      ) : null}
    </div>
  )
}

interface SshPickerOption {
  value: string
  name: string
  host: string
  port: number
  username: string
}

function matchesSshOption(option: SshPickerOption, rawQuery: string): boolean {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const haystack =
    `${option.name} ${option.host} ${option.username} ${option.username}@${option.host}:${option.port} ${option.host}:${option.port}`.toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

function SearchableSshPicker({
  id,
  label,
  hint,
  value,
  emptyLabel,
  searchPlaceholder,
  noMatchesLabel,
  clearSearchLabel,
  disabled,
  options,
  onChange
}: {
  id: string
  label: string
  hint?: string
  value: string
  emptyLabel: string
  searchPlaceholder: string
  noMatchesLabel: string
  clearSearchLabel: string
  disabled?: boolean
  options: SshPickerOption[]
  onChange: (value: string) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const selected = useMemo(
    () => options.find((option) => option.value === value) ?? null,
    [options, value]
  )

  const filtered = useMemo(
    () => options.filter((option) => matchesSshOption(option, query)),
    [options, query]
  )

  useEffect(() => {
    if (!open) {
      setQuery('')
      setActiveIndex(0)
      return
    }
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [open])

  const clampedIndex =
    filtered.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), filtered.length - 1)

  const selectOption = (nextValue: string): void => {
    onChange(nextValue)
    setOpen(false)
  }

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filtered.length)
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length)
      }
    } else if (event.key === 'Enter') {
      if (clampedIndex >= 0 && filtered[clampedIndex]) {
        event.preventDefault()
        selectOption(filtered[clampedIndex].value)
      }
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
    }
  }

  return (
    <div>
      <label className="block text-sm font-medium text-secondary-foreground mb-2" htmlFor={id}>
        {label}
      </label>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            id={id}
            type="button"
            role="combobox"
            aria-expanded={open}
            aria-haspopup="listbox"
            disabled={disabled}
            className="w-full flex items-center justify-between gap-2 bg-secondary/50 border border-border rounded-lg px-3 py-2 text-sm text-left text-foreground hover:bg-secondary/70 focus:ring-2 focus:ring-primary focus:border-transparent outline-none disabled:opacity-50"
          >
            <span className={cn('truncate', !selected && 'text-muted-foreground')}>
              {selected
                ? `${selected.name} (${selected.username}@${selected.host}:${selected.port})`
                : emptyLabel}
            </span>
            <ChevronDown size={14} className="shrink-0 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-[var(--radix-popover-trigger-width)] p-0">
          <div className="p-2 border-b border-border">
            <div className="relative">
              <Search
                size={13}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
              />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setActiveIndex(0)
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="w-full bg-secondary border border-border rounded pl-8 pr-7 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary outline-none placeholder:text-muted-foreground"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('')
                    setActiveIndex(0)
                    searchInputRef.current?.focus()
                  }}
                  aria-label={clearSearchLabel}
                  title={clearSearchLabel}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>

          <div role="listbox" aria-label={label} className="max-h-60 overflow-y-auto py-1">
            {value && !query.trim() && (
              <button
                type="button"
                role="option"
                aria-selected={false}
                onClick={() => selectOption('')}
                className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-left text-muted-foreground hover:bg-accent/60 hover:text-foreground transition-colors border-b border-border/50 mb-0.5"
              >
                <span className="truncate">{emptyLabel}</span>
              </button>
            )}
            {filtered.length === 0 ? (
              <div className="px-3 py-4 text-xs text-muted-foreground text-center">
                {noMatchesLabel}
              </div>
            ) : (
              filtered.map((option, index) => {
                const isSelected = option.value === value
                const isActive = index === clampedIndex
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => selectOption(option.value)}
                    className={cn(
                      'w-full flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-left transition-colors',
                      isSelected
                        ? 'bg-accent text-foreground'
                        : isActive
                          ? 'bg-accent/60 text-foreground'
                          : 'text-foreground hover:bg-accent/60'
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{option.name}</div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {option.username}@{option.host}:{option.port}
                      </div>
                    </div>
                    {isSelected && <Check size={13} className="shrink-0 text-primary" />}
                  </button>
                )
              })
            )}
          </div>
        </PopoverContent>
      </Popover>
      {hint && <p className="text-xs text-muted-foreground mt-1">{hint}</p>}
    </div>
  )
}

function Field({
  id,
  label,
  hint,
  value,
  onChange,
  placeholder,
  type = 'text',
  inputMode,
  autoComplete
}: {
  id: string
  label: string
  hint: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  type?: string
  inputMode?: React.HTMLAttributes<HTMLInputElement>['inputMode']
  autoComplete?: string
}): React.JSX.Element {
  return (
    <div>
      <label className="block text-sm font-medium text-secondary-foreground mb-2" htmlFor={id}>
        {label}
      </label>
      <Input
        id={id}
        type={type}
        inputMode={inputMode}
        autoComplete={autoComplete}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
      <p className="text-xs text-muted-foreground mt-1">{hint}</p>
    </div>
  )
}
