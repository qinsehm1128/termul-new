import type { IpcResult } from '@shared/types/ipc.types'
import {
  type DownloadProgress,
  legacyUpdateComponentPolicy,
  type PendingUpdatePlan,
  parseUpdateComponentPolicy,
  type UpdateInfo,
  UpdaterErrorCodes,
  type UpdateState
} from '@shared/types/updater.types'
import { getVersion } from '@tauri-apps/api/app'
import { Channel, invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { check, type Update } from '@tauri-apps/plugin-updater'
import { runtimeT } from '@/i18n/runtime'
import { restartApp } from './app-restart'
import { logFrontendError } from './log-api'
import { setAppVersion } from './tauri-backup-api'
import { keepPreviousVersion, setCurrentVersion } from './tauri-rollback-api'
import {
  createPendingUpdatePlan,
  forceComponentPolicy,
  loadPendingUpdatePlan,
  savePendingUpdatePlan
} from './tauri-update-plan-api'

const IS_CANARY_BUILD = import.meta.env.VITE_SE_CANARY === '1'
const CANARY_UPDATE_MANIFEST_URL =
  'https://github.com/qinsehm1128/termul-new/releases/download/canary/latest-canary.json'
const CANARY_RELEASE_PAGE_URL = 'https://github.com/qinsehm1128/termul-new/releases/tag/canary'
// Stable signed-manifest alias published alongside `latest-stable.json` so the
// Tauri updater plugin's build-time `endpoints` config (which cannot be
// overridden per check from the renderer) keeps resolving for stable users.
const STABLE_UPDATE_MANIFEST_URL = IS_CANARY_BUILD
  ? CANARY_UPDATE_MANIFEST_URL
  : 'https://github.com/qinsehm1128/termul-new/releases/latest/download/latest.json'
const UPSTREAM_LATEST_RELEASE_URL = IS_CANARY_BUILD
  ? 'https://api.github.com/repos/qinsehm1128/termul-new/releases/tags/canary'
  : 'https://api.github.com/repos/qinsehm1128/termul-new/releases/latest'
const AUR_UPDATE_CHECK_TIMEOUT_MS = 8000

/**
 * Release channel selection for the desktop updater. The persisted preference
 * selects which per-channel manifest the facade consults. Stable reuses the
 * signed `@tauri-apps/plugin-updater` `check()` flow (the plugin's endpoint
 * resolves to the stable manifest alias); Insider/Nightly fetch their manifest
 * JSON directly and offer the update via manual download, because the Tauri
 * updater plugin cannot take a runtime endpoint URL from the renderer.
 */
export type UpdateChannel = 'stable' | 'insider' | 'nightly'

export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'stable'

// The fetch source of truth is `server_update::UpdateChannel::manifest_url()`
// (src-tauri/src/server_update.rs); this constant is now only the error-message
// + release-page source. Keep them in sync when editing.
const CHANNEL_MANIFEST_URLS: Record<UpdateChannel, string> = {
  stable: IS_CANARY_BUILD
    ? CANARY_UPDATE_MANIFEST_URL
    : 'https://github.com/qinsehm1128/termul-new/releases/latest/download/latest-stable.json',
  insider:
    'https://github.com/qinsehm1128/termul-new/releases/download/insider/latest-insider.json',
  nightly: 'https://github.com/qinsehm1128/termul-new/releases/download/nightly/latest-nightly.json'
}

const CHANNEL_RELEASE_PAGE_URLS: Record<UpdateChannel, string> = {
  stable: IS_CANARY_BUILD
    ? CANARY_RELEASE_PAGE_URL
    : 'https://github.com/qinsehm1128/termul-new/releases/latest',
  insider: 'https://github.com/qinsehm1128/termul-new/releases/tag/insider',
  nightly: 'https://github.com/qinsehm1128/termul-new/releases/tag/nightly'
}

export function getChannelManifestUrl(channel: UpdateChannel): string {
  return CHANNEL_MANIFEST_URLS[channel]
}

export function getChannelReleasePageUrl(channel: UpdateChannel): string {
  return CHANNEL_RELEASE_PAGE_URLS[channel]
}

export function normalizeUpdateChannel(value: string | null | undefined): UpdateChannel {
  if (value === 'insider' || value === 'nightly') return value
  return DEFAULT_UPDATE_CHANNEL
}

export type UpdateMode = 'tauri' | 'aur'

const UPDATE_MODE: UpdateMode = import.meta.env.VITE_SE_UPDATE_MODE === 'aur' ? 'aur' : 'tauri'

/**
 * Default mode uses Tauri's signed updater manifest and self-update flow.
 * AUR mode only checks upstream GitHub Releases and asks users to update with yay.
 */

let pendingTauriUpdate: Update | null = null
let downloadedUpdate: Update | null = null
let pendingAurUpdate: UpdateInfo | null = null
let manualUpdateInfo: UpdateInfo | null = null
let autoUpdateEnabled = true
let lastCheckedAt: string | null = null
let downloadedVersion: string | null = null
let preparedUpdateVersion: string | null = null
let pendingComponentPolicy: UpdateInfo['componentPolicy']
let isManualUpdateMode = false

export interface TauriUpdaterEventHandlers {
  onUpdateAvailable?: (update: Update) => void
  onDownloadProgress?: (progress: DownloadProgress) => void
  onUpdateDownloaded?: (update: Update) => void
  onError?: (error: string) => void
}

export function getUpdateMode(): UpdateMode {
  return UPDATE_MODE
}

export function isAurUpdateMode(): boolean {
  return UPDATE_MODE === 'aur'
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message
  }

  if (typeof error === 'string' && error.trim()) {
    return error
  }

  try {
    const serialized = JSON.stringify(error)
    if (serialized && serialized !== '{}') {
      return serialized
    }
  } catch {
    // Ignore serialization failures and use the fallback below.
  }

  return fallback
}

function createUpdaterCheckError(error: unknown, sourceUrl: string): Error {
  const details = getErrorMessage(
    error,
    runtimeT('shell', 'updates.errors.unknownUpdater', 'Unknown updater error')
  )
  return new Error(
    runtimeT(
      'shell',
      'updates.errors.checkSourceFailed',
      'Failed to check for updates from {{sourceUrl}}: {{details}}',
      { sourceUrl, details }
    )
  )
}

async function syncRecoveryVersionMetadata(): Promise<string> {
  const currentVersion = await getVersion()
  await Promise.all([setAppVersion(currentVersion), setCurrentVersion(currentVersion)])
  return currentVersion
}

async function prepareUpdateRecovery(): Promise<IpcResult<void>> {
  let currentVersion: string

  try {
    currentVersion = await syncRecoveryVersionMetadata()
  } catch (error) {
    return {
      success: false,
      error: runtimeT(
        'shell',
        'updates.errors.currentVersionFailed',
        'Failed to determine current app version: {{details}}',
        {
          details: getErrorMessage(
            error,
            runtimeT('shell', 'updates.errors.unknown', 'Unknown error')
          )
        }
      ),
      code: UpdaterErrorCodes.INSTALL_FAILED
    }
  }

  // No copy of userData is taken here. Nothing in the app could ever restore
  // one, yet it copied the whole profile (4 GB measured, three kept) before
  // every download, and a full disk failed the update outright. Migrations
  // that rewrite data keep their own records.

  const preserveResult = await keepPreviousVersion(currentVersion)
  if (!preserveResult.success) {
    return {
      success: false,
      error:
        preserveResult.error ??
        runtimeT(
          'shell',
          'updates.errors.preserveVersionFailed',
          'Failed to preserve current version before update'
        ),
      code: UpdaterErrorCodes.INSTALL_FAILED
    }
  }

  return { success: true, data: undefined }
}

export function isUpdateAvailable(update: Update | null): update is Update {
  return Boolean(update)
}

function extractComponentPolicyFromRawJson(
  update: Update
): UpdateInfo['componentPolicy'] | undefined {
  const rawManifest = update.rawJson as ChannelManifest | undefined
  const rawPolicy = rawManifest?.termul?.componentPolicy
  if (rawPolicy === undefined) return undefined
  return parseUpdateComponentPolicy(rawPolicy, update.version)
}

export function mapTauriUpdateToInfo(update: Update): UpdateInfo {
  let componentPolicy: UpdateInfo['componentPolicy']
  try {
    componentPolicy =
      extractComponentPolicyFromRawJson(update) ?? legacyUpdateComponentPolicy(update.version)
  } catch {
    componentPolicy = legacyUpdateComponentPolicy(update.version)
  }
  return {
    version: update.version,
    releaseDate: update.date ?? new Date().toISOString(),
    releaseNotes: update.body ?? undefined,
    componentPolicy,
    isSecurityUpdate: false
  }
}

/**
 * Progress from the Rust `updater_download` command. Rust coalesces network
 * chunks to a few messages per second and reports the running total, so the
 * renderer and the main thread are not flooded while the package downloads.
 */
export type UpdaterDownloadEvent =
  | { event: 'Started'; data: { contentLength: number | null } }
  | { event: 'Progress'; data: { downloaded: number; contentLength: number | null } }
  | { event: 'Finished' }

function mapDownloadEventToProgress(
  event: UpdaterDownloadEvent,
  totalBytes: number
): { progress: DownloadProgress; totalBytes: number } {
  if (event.event === 'Started') {
    const total = event.data.contentLength ?? totalBytes
    return {
      progress: { bytesPerSecond: 0, percent: 0, transferred: 0, total },
      totalBytes: total
    }
  }

  if (event.event === 'Progress') {
    const total = event.data.contentLength ?? totalBytes
    const percent = total > 0 ? Math.min(100, (event.data.downloaded / total) * 100) : 0
    return {
      progress: { bytesPerSecond: 0, percent, transferred: event.data.downloaded, total },
      totalBytes: total
    }
  }

  return {
    progress: { bytesPerSecond: 0, percent: 100, transferred: totalBytes, total: totalBytes },
    totalBytes
  }
}

interface GitHubRelease {
  tag_name?: string
  name?: string
  body?: string
  html_url?: string
  published_at?: string
}

interface ParsedSemver {
  core: number[]
  prerelease: string[]
}

/**
 * Parse a normalized version into core numeric components (padded to 3) and a
 * dot-separated prerelease identifier list (empty when the version is a release).
 * The first `-` separates the prerelease from the core; build metadata (`+`)
 * is stripped upstream by `normalizeVersion`.
 */
function parseSemver(version: string): ParsedSemver {
  const dashIndex = version.indexOf('-')
  const coreStr = dashIndex === -1 ? version : version.slice(0, dashIndex)
  const preStr = dashIndex === -1 ? '' : version.slice(dashIndex + 1)
  const core = coreStr.split('.').map((part) => Number.parseInt(part, 10) || 0)
  while (core.length < 3) core.push(0)
  const prerelease = preStr ? preStr.split('.') : []
  return { core, prerelease }
}

function isNumericIdentifier(value: string): boolean {
  return value.length > 0 && /^\d+$/.test(value)
}

/**
 * Compare two prerelease identifier lists per SemVer 2.0 precedence:
 * numeric identifiers compare numerically and always precede alphanumeric ones;
 * alphanumeric identifiers compare lexically (ASCII); a smaller identifier
 * count precedes a larger one when all preceding identifiers are equal.
 */
function comparePrerelease(a: string[], b: string[]): number {
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const ai = a[index]
    const bi = b[index]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    const aNum = isNumericIdentifier(ai)
    const bNum = isNumericIdentifier(bi)
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10)
      if (diff !== 0) return diff
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1
    } else if (ai < bi) {
      return -1
    } else if (ai > bi) {
      return 1
    }
  }
  return 0
}

/**
 * Normalize a version string for comparison: trim, strip the leading `v`, and
 * drop build metadata (`+...`). The prerelease segment (`-rc.1`, `-nightly.*`)
 * is preserved so SemVer prerelease precedence is honored across channels.
 */
export function normalizeVersion(version: string): string {
  const trimmed = version.trim().replace(/^v/i, '')
  return trimmed.split('+')[0] ?? trimmed
}

/**
 * Compare two versions with full SemVer 2.0 prerelease precedence.
 *
 * Core version components (major.minor.patch) are compared numerically first.
 * A release version (no prerelease) is always greater than one with a
 * prerelease (`0.5.0` > `0.5.0-rc.1`), and prerelease identifiers are compared
 * per SemVer rules. This guarantees `0.0.0-nightly.*` (core `0.0.0` + prerelease)
 * is less than any real release, so a nightly user that later switches to
 * Stable is always offered the stable build.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(normalizeVersion(a))
  const pb = parseSemver(normalizeVersion(b))

  for (let index = 0; index < 3; index += 1) {
    const diff = pa.core[index] - pb.core[index]
    if (diff !== 0) return diff
  }

  const aHasPre = pa.prerelease.length > 0
  const bHasPre = pb.prerelease.length > 0
  if (!aHasPre && bHasPre) return 1
  if (aHasPre && !bHasPre) return -1
  if (aHasPre && bHasPre) return comparePrerelease(pa.prerelease, pb.prerelease)
  return 0
}

function mapGitHubReleaseToInfo(release: GitHubRelease): UpdateInfo {
  const version = normalizeVersion(release.tag_name ?? release.name ?? '')
  return {
    version,
    releaseDate: release.published_at ?? new Date().toISOString(),
    releaseNotes: release.body ?? undefined,
    componentPolicy: legacyUpdateComponentPolicy(version),
    isSecurityUpdate: false,
    downloadUrl: release.html_url
  }
}

async function checkAurUpdate(): Promise<UpdateInfo | null> {
  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => {
    controller.abort()
  }, AUR_UPDATE_CHECK_TIMEOUT_MS)

  const [currentVersion, response] = await Promise.all([
    getVersion(),
    fetch(UPSTREAM_LATEST_RELEASE_URL, {
      headers: {
        Accept: 'application/vnd.github+json'
      },
      signal: controller.signal
    })
  ]).finally(() => {
    window.clearTimeout(timeoutId)
  })

  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status}`)
  }

  const release = (await response.json()) as GitHubRelease
  const latestVersion = normalizeVersion(release.tag_name ?? release.name ?? '')

  if (!latestVersion) {
    throw new Error('Latest release has no version tag')
  }

  return compareVersions(latestVersion, currentVersion) > 0 ? mapGitHubReleaseToInfo(release) : null
}

interface ChannelManifest {
  version?: string
  notes?: string
  pub_date?: string
  termul?: {
    componentPolicy?: unknown
  }
  platforms?: Record<string, unknown>
}

async function fetchChannelManifest(channel: UpdateChannel): Promise<ChannelManifest> {
  const result = await invoke<IpcResult<unknown>>('updater_fetch_channel_manifest', { channel })
  if (!result.success) {
    throw new Error(result.error)
  }
  const body = result.data
  if (typeof body !== 'object' || body === null) {
    throw new Error('Channel manifest is not a JSON object')
  }
  const manifest = body as ChannelManifest
  if (manifest.version !== undefined && typeof manifest.version !== 'string') {
    throw new Error('Channel manifest `version` is not a string')
  }
  return manifest
}

async function getStableComponentPolicy(update: Update): Promise<UpdateInfo['componentPolicy']> {
  // Prefer the signed manifest already fetched by `@tauri-apps/plugin-updater`
  // `check()` instead of issuing a second GitHub HTTP request that can fail
  // transiently and silently degrade `pluginCore` to `legacy` / `unsupported`.
  const inlinePolicy = extractComponentPolicyFromRawJson(update)
  if (inlinePolicy) {
    return inlinePolicy
  }

  let manifest: ChannelManifest
  try {
    manifest = await fetchChannelManifest('stable')
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: 'updater.componentPolicy',
      message: `code=LEGACY_POLICY_FALLBACK reason=channel_manifest_fetch_failed version=${update.version} detail=${getErrorMessage(error, 'unknown')}`
    })
    return legacyUpdateComponentPolicy(update.version)
  }

  const manifestVersion = normalizeVersion(manifest.version ?? '')
  if (manifestVersion !== update.version) {
    void logFrontendError({
      level: 'warn',
      source: 'updater.componentPolicy',
      message: `code=LEGACY_POLICY_FALLBACK reason=version_mismatch expected=${update.version} actual=${manifestVersion || 'empty'}`
    })
    return legacyUpdateComponentPolicy(update.version)
  }

  return parseUpdateComponentPolicy(manifest.termul?.componentPolicy, update.version)
}

/**
 * Insider/Nightly check: fetch the per-channel manifest, compare against the
 * current app version with SemVer prerelease precedence, and offer the update
 * via manual download. The Tauri updater plugin cannot take a runtime endpoint
 * URL from the renderer, so non-stable channels offer a manual download of the
 * channel's GitHub release page instead of the signed in-app install.
 *
 * On manifest fetch failure (404 / network) the call throws so the store
 * surfaces the error and the periodic retry re-attempts next cycle.
 */
async function checkChannelUpdate(channel: UpdateChannel): Promise<UpdateInfo | null> {
  let manifest: ChannelManifest
  try {
    manifest = await fetchChannelManifest(channel)
  } catch (error) {
    lastCheckedAt = new Date().toISOString()
    throw createUpdaterCheckError(error, getChannelManifestUrl(channel))
  }

  const latestVersion = normalizeVersion(manifest.version ?? '')
  let updateInfo: UpdateInfo | null = null

  if (latestVersion) {
    const currentVersion = await getVersion()
    if (compareVersions(latestVersion, currentVersion) > 0) {
      updateInfo = {
        version: latestVersion,
        // Use the manifest's actual pub_date; do NOT fabricate a "now"
        // timestamp for a stale/undated manifest (it would masquerade as
        // just-published). Omit when the manifest lacks pub_date.
        releaseDate: manifest.pub_date,
        releaseNotes: manifest.notes ?? undefined,
        componentPolicy: parseUpdateComponentPolicy(
          manifest.termul?.componentPolicy,
          latestVersion
        ),
        isSecurityUpdate: false,
        downloadUrl: getChannelReleasePageUrl(channel)
      }
    }
  }

  pendingTauriUpdate = null
  pendingComponentPolicy = updateInfo?.componentPolicy
  isManualUpdateMode = updateInfo !== null
  manualUpdateInfo = updateInfo
  downloadedVersion = null
  preparedUpdateVersion = null
  lastCheckedAt = new Date().toISOString()
  return updateInfo
}

export async function checkForUpdates(
  channel: UpdateChannel = DEFAULT_UPDATE_CHANNEL
): Promise<UpdateInfo | null> {
  // AUR mode is orthogonal to the channel preference: AUR users update via yay,
  // so the channel selection does not redirect their check.
  if (isAurUpdateMode()) {
    try {
      const update = await checkAurUpdate()
      pendingAurUpdate = update
      pendingComponentPolicy = update?.componentPolicy
      lastCheckedAt = new Date().toISOString()
      return update
    } catch (error) {
      lastCheckedAt = new Date().toISOString()
      throw createUpdaterCheckError(error, UPSTREAM_LATEST_RELEASE_URL)
    }
  }

  // Insider / Nightly consult their per-channel manifest and offer manual
  // download (the signed `check()` flow is stable-only by plugin limitation).
  if (channel !== DEFAULT_UPDATE_CHANNEL) {
    return checkChannelUpdate(channel)
  }

  // Stable: reuse the signed `@tauri-apps/plugin-updater` `check()` flow so the
  // existing signed download/install path and its backward compatibility are
  // preserved (the plugin endpoint resolves to the stable manifest alias).
  try {
    const update = await check()
    pendingTauriUpdate = update
    pendingComponentPolicy = update ? await getStableComponentPolicy(update) : undefined
    isManualUpdateMode = false
    manualUpdateInfo = null
    downloadedVersion = update && downloadedVersion === update.version ? downloadedVersion : null
    // Preserve the already-downloaded Update instance (and its in-memory bytes)
    // when a periodic re-check returns the same version; otherwise drop it so a
    // newer version is re-downloaded before install.
    downloadedUpdate =
      update && downloadedUpdate && downloadedUpdate.version === update.version
        ? downloadedUpdate
        : null
    preparedUpdateVersion =
      update && preparedUpdateVersion === update.version ? preparedUpdateVersion : null
    lastCheckedAt = new Date().toISOString()
    if (!update) return null
    return {
      ...mapTauriUpdateToInfo(update),
      componentPolicy: pendingComponentPolicy
    }
  } catch (error) {
    lastCheckedAt = new Date().toISOString()

    const errorMsg = getErrorMessage(error, '')
    const isManifestMissing =
      errorMsg.includes('valid release JSON') ||
      errorMsg.includes('Could not fetch') ||
      errorMsg.includes('404')
    if (isManifestMissing) {
      try {
        const fallback = await checkGitHubFallback()
        if (fallback) {
          isManualUpdateMode = true
          manualUpdateInfo = fallback
          pendingComponentPolicy = fallback?.componentPolicy
          pendingTauriUpdate = null
          return fallback
        }
        return null
      } catch (fallbackError) {
        throw createUpdaterCheckError(fallbackError, UPSTREAM_LATEST_RELEASE_URL)
      }
    }

    throw createUpdaterCheckError(error, STABLE_UPDATE_MANIFEST_URL)
  }
}

async function checkGitHubFallback(): Promise<UpdateInfo | null> {
  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => {
    controller.abort()
  }, AUR_UPDATE_CHECK_TIMEOUT_MS)

  const [currentVersion, response] = await Promise.all([
    getVersion(),
    fetch(UPSTREAM_LATEST_RELEASE_URL, {
      headers: {
        Accept: 'application/vnd.github+json'
      },
      signal: controller.signal
    })
  ]).finally(() => {
    window.clearTimeout(timeoutId)
  })

  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status}`)
  }

  const release = (await response.json()) as GitHubRelease
  const latestVersion = normalizeVersion(release.tag_name ?? release.name ?? '')

  if (!latestVersion) {
    throw new Error('Latest release has no version tag')
  }

  return compareVersions(latestVersion, currentVersion) > 0 ? mapGitHubReleaseToInfo(release) : null
}

export async function downloadUpdate(
  onProgress?: (progress: DownloadProgress) => void
): Promise<IpcResult<void>> {
  if (isAurUpdateMode()) {
    if (!pendingAurUpdate) {
      return {
        success: false,
        error: runtimeT(
          'shell',
          'updates.errors.noUpdateAvailable',
          'No update available to download'
        ),
        code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
      }
    }

    return {
      success: false,
      error: runtimeT(
        'shell',
        'updates.errors.aurSelfUpdate',
        'AUR build cannot self-update. Update with: {{command}}',
        { command: 'yay -S termul-manager' }
      ),
      code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
    }
  }

  if (isManualUpdateMode && manualUpdateInfo) {
    await openUrl(manualUpdateInfo.downloadUrl ?? UPSTREAM_LATEST_RELEASE_URL)
    return { success: true, data: undefined }
  }

  if (!pendingTauriUpdate) {
    return {
      success: false,
      error: runtimeT(
        'shell',
        'updates.errors.noUpdateAvailable',
        'No update available to download'
      ),
      code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
    }
  }

  // Capture the handle before any await: a concurrent periodic checkForUpdates()
  // can reassign the module-scoped pendingTauriUpdate mid-download, which would
  // otherwise make the post-await assignments point at the wrong Update.
  const updateHandle = pendingTauriUpdate

  try {
    const updateVersion = updateHandle.version

    if (preparedUpdateVersion !== updateVersion) {
      const preparationResult = await prepareUpdateRecovery()
      if (!preparationResult.success) {
        return preparationResult
      }
      preparedUpdateVersion = updateVersion
    }

    let totalBytes = 0

    if (onProgress) {
      onProgress({
        bytesPerSecond: 0,
        percent: 0,
        transferred: 0,
        total: 0
      })
    }

    // Download in Rust: the plugin's JS API sends one IPC message per network
    // chunk (thousands for a full package), which froze the window until the
    // download finished. Rust keeps the bytes and throttles progress.
    const channel = new Channel<UpdaterDownloadEvent>()
    channel.onmessage = (event) => {
      if (!onProgress) return
      const mapped = mapDownloadEventToProgress(event, totalBytes)
      totalBytes = mapped.totalBytes
      onProgress(mapped.progress)
    }
    const result = await invoke<IpcResult<void>>('updater_download', {
      version: updateVersion,
      onEvent: channel
    })
    if (!result.success) {
      return {
        success: false,
        error:
          result.error ??
          runtimeT('shell', 'updates.errors.downloadFailed', 'Failed to download update'),
        code: result.code ?? UpdaterErrorCodes.DOWNLOAD_FAILED
      }
    }

    downloadedUpdate = updateHandle
    downloadedVersion = updateVersion

    return { success: true, data: undefined }
  } catch (error) {
    return {
      success: false,
      error: getErrorMessage(
        error,
        runtimeT('shell', 'updates.errors.downloadFailed', 'Failed to download update')
      ),
      code: UpdaterErrorCodes.DOWNLOAD_FAILED
    }
  }
}

export async function installAndRestart(
  options: { force?: boolean } = {}
): Promise<IpcResult<void>> {
  if (isAurUpdateMode()) {
    return {
      success: false,
      error: runtimeT(
        'shell',
        'updates.errors.aurSelfInstall',
        'AUR build cannot self-install updates. Update with: {{command}}',
        { command: 'yay -S termul-manager' }
      ),
      code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
    }
  }

  if (isManualUpdateMode && manualUpdateInfo) {
    await openUrl(manualUpdateInfo.downloadUrl ?? UPSTREAM_LATEST_RELEASE_URL)
    return { success: true, data: undefined }
  }

  if (
    !pendingTauriUpdate ||
    downloadedVersion !== pendingTauriUpdate.version ||
    !downloadedUpdate
  ) {
    return {
      success: false,
      error: runtimeT(
        'shell',
        'updates.errors.noDownloadedUpdate',
        'No downloaded update ready to install'
      ),
      code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
    }
  }

  let pendingPlanForFailure: PendingUpdatePlan | null = null
  try {
    const declaredPolicy =
      pendingComponentPolicy ?? legacyUpdateComponentPolicy(pendingTauriUpdate.version)
    const componentPolicy = options.force ? forceComponentPolicy(declaredPolicy) : declaredPolicy
    if (options.force) {
      void logFrontendError({
        level: 'warn',
        source: 'updater.installAndRestart',
        message: `code=FORCED_CORE_REPLACEMENT version=${pendingTauriUpdate.version}`
      })
    }
    const plan = createPendingUpdatePlan(pendingTauriUpdate.version, componentPolicy)
    pendingPlanForFailure = plan
    const planResult = await savePendingUpdatePlan(plan)
    if (!planResult.success) {
      return {
        success: false,
        error: planResult.error ?? 'Failed to persist update plan',
        code: 'UPDATE_PLAN_ERROR'
      }
    }

    // Apply the already-downloaded package, then restart into the new version.
    // Split from download so the app is never force-restarted during download.
    // The install (archive extraction and bundle swap) runs on a Rust worker
    // thread, so the window stays responsive while it works.
    const installResult = await invoke<IpcResult<void>>('updater_install', {
      version: pendingTauriUpdate.version
    })
    if (!installResult.success) {
      throw new Error(
        installResult.error ??
          runtimeT(
            'shell',
            'updates.errors.installRestartFailed',
            'Failed to install and restart after update'
          )
      )
    }
    await restartApp()
    return { success: true, data: undefined }
  } catch (error) {
    if (pendingPlanForFailure) {
      await savePendingUpdatePlan({
        ...pendingPlanForFailure,
        status: 'failed',
        lastError: getErrorMessage(error, 'Update installation failed')
      })
    }
    return {
      success: false,
      error: getErrorMessage(
        error,
        runtimeT(
          'shell',
          'updates.errors.installRestartFailed',
          'Failed to install and restart after update'
        )
      ),
      code: UpdaterErrorCodes.INSTALL_FAILED
    }
  }
}

export async function getUpdaterState(): Promise<IpcResult<UpdateState>> {
  const pendingPlan = await loadPendingUpdatePlan()
  const updateAvailable = isAurUpdateMode()
    ? pendingAurUpdate !== null
    : pendingTauriUpdate !== null || isManualUpdateMode
  const version = isAurUpdateMode()
    ? (pendingAurUpdate?.version ?? null)
    : (pendingTauriUpdate?.version ?? manualUpdateInfo?.version ?? null)
  const downloaded = isAurUpdateMode()
    ? false
    : !isManualUpdateMode &&
      pendingTauriUpdate !== null &&
      downloadedVersion === pendingTauriUpdate.version

  return {
    success: true,
    data: {
      updateAvailable,
      downloaded,
      version,
      isChecking: false,
      isDownloading: false,
      downloadProgress: null,
      error: null,
      lastChecked: lastCheckedAt,
      componentPolicy:
        pendingComponentPolicy ??
        (pendingPlan.success ? pendingPlan.data?.componentPolicy : undefined),
      pendingUpdatePlan: pendingPlan.success ? pendingPlan.data : null,
      isManualUpdateMode: !isAurUpdateMode() && isManualUpdateMode
    }
  }
}

export async function setAutoUpdateEnabled(enabled: boolean): Promise<IpcResult<void>> {
  autoUpdateEnabled = enabled
  return { success: true, data: undefined }
}

export async function getAutoUpdateEnabled(): Promise<IpcResult<boolean>> {
  return { success: true, data: autoUpdateEnabled }
}

export function registerUpdateEventHandlers(handlers: TauriUpdaterEventHandlers): () => void {
  void syncRecoveryVersionMetadata().catch((error) => {
    handlers.onError?.(
      runtimeT(
        'shell',
        'updates.errors.recoveryMetadataFailed',
        'Failed to initialize updater recovery metadata: {{details}}',
        {
          details: getErrorMessage(
            error,
            runtimeT('shell', 'updates.errors.unknown', 'Unknown error')
          )
        }
      )
    )
  })

  return () => {
    // no-op cleanup
  }
}

export async function clearPendingUpdate(): Promise<void> {
  pendingTauriUpdate = null
  downloadedUpdate = null
  pendingAurUpdate = null
  manualUpdateInfo = null
  downloadedVersion = null
  preparedUpdateVersion = null
  pendingComponentPolicy = undefined
  isManualUpdateMode = false
}

export function _resetUpdaterStateForTesting(): void {
  pendingTauriUpdate = null
  downloadedUpdate = null
  pendingAurUpdate = null
  manualUpdateInfo = null
  downloadedVersion = null
  preparedUpdateVersion = null
  pendingComponentPolicy = undefined
  lastCheckedAt = null
  autoUpdateEnabled = true
  isManualUpdateMode = false
}

/**
 * True when `version` is the pending signed update and its package is already
 * downloaded in this session, so a re-check of the same version must keep the
 * "downloaded" state instead of asking the user to download again.
 */
export function isUpdateDownloaded(version: string | null | undefined): boolean {
  if (!version || isAurUpdateMode() || isManualUpdateMode) return false
  return (
    pendingTauriUpdate !== null &&
    pendingTauriUpdate.version === version &&
    downloadedVersion === version &&
    downloadedUpdate !== null
  )
}

export function isInManualUpdateMode(): boolean {
  return !isAurUpdateMode() && isManualUpdateMode
}
