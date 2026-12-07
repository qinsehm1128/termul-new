import { openPath, openUrl } from '@tauri-apps/plugin-opener'
import { i18n } from '@/i18n'
import * as apiModule from '@/lib/api'
import * as terminalUrlNav from '@/lib/browser/terminal-url-navigation'
import { copyText } from '@/lib/copy-text'
import type { FilePathResolutionContext } from '@/lib/file-path-links'
import * as filePathLinks from '@/lib/file-path-links'
import { logFrontendError } from '@/lib/log-api'
import { isMac } from '@/lib/platform'
import { isTauriContext } from '@/lib/tauri-runtime'
import * as terminalUrlLinks from '@/lib/terminal-url-links'
import {
  type OpenInAppDefinition,
  type TerminalLinkBehaviorPrefs,
  useOpenInAppsStore
} from '@/stores/open-in-apps-store'

function safeSanitizeUrlToken(value: string): string {
  if (typeof terminalUrlLinks.sanitizeTerminalUrlToken === 'function') {
    return terminalUrlLinks.sanitizeTerminalUrlToken(value)
  }
  return value.trim().replace(/[.,;:!?)\]]+$/, '')
}

function safeIsSupportedUrl(value: string): boolean {
  if (typeof terminalUrlLinks.isSupportedTerminalUrl === 'function') {
    return terminalUrlLinks.isSupportedTerminalUrl(value)
  }
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function safeTrimWrappedPath(value: string): string {
  if (typeof filePathLinks.trimWrappedPath === 'function') {
    return filePathLinks.trimWrappedPath(value)
  }
  return value.trim().replace(/^['"`([<]+|['"`)\]>,.;:!?]+$/g, '')
}

function safeExtractPathCandidate(value: string): string {
  if (typeof filePathLinks.extractPathCandidate === 'function') {
    return filePathLinks.extractPathCandidate(value)
  }
  return safeTrimWrappedPath(value)
}

export type LinkTargetKind = 'url' | 'file' | 'directory'

export interface ResolvedUrlLinkTarget {
  kind: 'url'
  raw: string
  url: string
  displayLabel: string
  isLocalhost: boolean
}

export interface ResolvedPathLinkTarget {
  kind: 'file' | 'directory'
  raw: string
  path: string
  resolvedPath?: string
  line?: number
  column?: number
  displayLabel: string
  hasTrailingSlash: boolean
  sshHost?: string
}

export type ResolvedLinkTarget = ResolvedUrlLinkTarget | ResolvedPathLinkTarget

export type LinkActionId =
  | 'open-in-app-browser'
  | 'open-in-system-browser'
  | 'open-in-editor'
  | 'open-with-system-default'
  | 'reveal-in-finder'
  | 'open-in-app'
  | 'copy-link'
  | 'copy-path'

export interface LinkActionDescriptor {
  id: LinkActionId
  label: string
  app?: OpenInAppDefinition
  desktopOnly?: boolean
  shortcutHint?: string
}

export interface LinkExecutionResult {
  ok: boolean
  error?: string
  copied?: boolean
}

export type TerminalLinkClickDecision =
  | 'popover'
  | 'open-in-app-browser'
  | 'open-in-system-browser'
  | 'open-in-default-url'
  | 'open-in-editor'
  | 'open-in-external'
  | 'open-with-system-default'
  | 'reveal-in-finder'
  | 'copy'
  | 'pass-to-terminal'

const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'])
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>{}"'`]+/g

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/')
}

function isAbsoluteFilePath(value: string): boolean {
  const normalized = normalizeSlashes(value)
  return (
    normalized.startsWith('/') || normalized.startsWith('//') || /^[A-Za-z]:\//.test(normalized)
  )
}

function joinPathSafe(base: string, relative: string): string {
  const cleanBase = normalizeSlashes(base).replace(/\/+$/, '')
  const cleanRel = normalizeSlashes(relative).replace(/^\.\//, '').replace(/^\/+/, '')
  const parts = `${cleanBase}/${cleanRel}`.split('/')
  const resolved: string[] = []
  const isUnc = cleanBase.startsWith('//')
  const hasLeadingSlash = cleanBase.startsWith('/')

  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (resolved.length > (isUnc ? 2 : 0)) {
        resolved.pop()
      }
      continue
    }
    resolved.push(part)
  }

  if (isUnc) return `//${resolved.join('/')}`
  if (/^[A-Za-z]:/.test(cleanBase)) return resolved.join('/')
  return hasLeadingSlash ? `/${resolved.join('/')}` : resolved.join('/')
}

/**
 * Parse trailing `:line`, `:line:col`, `(line,col)`, or `#L12` / `#L12C4` position suffixes
 * from a path token without mutating Windows drive prefixes (`C:\...`).
 */
export function parsePathPosition(rawPath: string): {
  path: string
  line?: number
  column?: number
} {
  const trimmed = safeTrimWrappedPath(rawPath)
  const colonMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(trimmed)
  if (colonMatch?.[1] && !/^[A-Za-z]$/.test(colonMatch[1])) {
    const line = Number.parseInt(colonMatch[2], 10)
    const column = colonMatch[3] ? Number.parseInt(colonMatch[3], 10) : undefined
    return {
      path: colonMatch[1],
      line: Number.isFinite(line) && line > 0 ? line : undefined,
      column: column !== undefined && Number.isFinite(column) && column > 0 ? column : undefined
    }
  }

  const parenMatch = /^(.*?)\((\d+)(?:,\s*(\d+))?\)$/.exec(trimmed)
  if (parenMatch?.[1]) {
    const line = Number.parseInt(parenMatch[2], 10)
    const column = parenMatch[3] ? Number.parseInt(parenMatch[3], 10) : undefined
    return {
      path: parenMatch[1],
      line: Number.isFinite(line) && line > 0 ? line : undefined,
      column: column !== undefined && Number.isFinite(column) && column > 0 ? column : undefined
    }
  }

  const hashMatch = /^(.*?)#L(\d+)(?:C(\d+))?$/i.exec(trimmed)
  if (hashMatch?.[1]) {
    const line = Number.parseInt(hashMatch[2], 10)
    const column = hashMatch[3] ? Number.parseInt(hashMatch[3], 10) : undefined
    return {
      path: hashMatch[1],
      line: Number.isFinite(line) && line > 0 ? line : undefined,
      column: column !== undefined && Number.isFinite(column) && column > 0 ? column : undefined
    }
  }

  return { path: trimmed }
}

function fileUriToLocalPath(uri: string): string | null {
  try {
    const parsed = new URL(uri)
    if (parsed.protocol !== 'file:') return null
    let decoded = decodeURIComponent(parsed.pathname)
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      decoded = decoded.slice(1)
    }
    return decoded || null
  } catch {
    return null
  }
}

function resolveBestEffortPath(
  cleanPath: string,
  context?: FilePathResolutionContext
): string | undefined {
  if (!cleanPath) return undefined
  if (isAbsoluteFilePath(cleanPath)) return normalizeSlashes(cleanPath)
  const base = context?.cwd ?? context?.workspaceCwd ?? context?.projectRoot
  if (!base) return undefined
  return joinPathSafe(base, cleanPath)
}

function formatDisplayPath(path: string, line?: number, column?: number): string {
  if (!line) return path
  return column ? `${path}:${line}:${column}` : `${path}:${line}`
}

/**
 * Parse a raw URL, `file://` URI, or local/SSH file or directory token into a unified
 * `ResolvedLinkTarget`. Supports `path:line:col` and trailing `/` directory hints.
 */
export function parseLinkTarget(
  raw: string,
  options?: {
    context?: FilePathResolutionContext
    sshHost?: string
    kindHint?: LinkTargetKind
  }
): ResolvedLinkTarget | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const cleanedUrl = safeSanitizeUrlToken(trimmed)
  if (options?.kindHint === 'url' || safeIsSupportedUrl(cleanedUrl)) {
    if (!safeIsSupportedUrl(cleanedUrl)) return null
    try {
      const parsed = new URL(cleanedUrl)
      return {
        kind: 'url',
        raw: trimmed,
        url: cleanedUrl,
        displayLabel: cleanedUrl,
        isLocalhost: LOCALHOST_HOSTNAMES.has(parsed.hostname.toLowerCase())
      }
    } catch {
      return null
    }
  }

  let candidateInput = trimmed
  if (/^file:\/\//i.test(cleanedUrl)) {
    const localFromFileUri = fileUriToLocalPath(cleanedUrl)
    if (!localFromFileUri) return null
    candidateInput = localFromFileUri
  }

  const parsedPos = parsePathPosition(candidateInput)
  const rawPathPart = parsedPos.path.trim()
  if (!rawPathPart) return null

  const hasTrailingSlash =
    rawPathPart.length > 1 && (rawPathPart.endsWith('/') || rawPathPart.endsWith('\\'))
  const strippedPath = hasTrailingSlash ? rawPathPart.replace(/[\\/]+$/, '') : rawPathPart
  const normalizedCandidate = safeExtractPathCandidate(strippedPath) || strippedPath

  if (!normalizedCandidate) return null

  const kind: 'file' | 'directory' =
    options?.kindHint === 'directory' || (hasTrailingSlash && !parsedPos.line)
      ? 'directory'
      : 'file'

  const resolvedPath = resolveBestEffortPath(normalizedCandidate, options?.context)

  return {
    kind,
    raw: trimmed,
    path: normalizedCandidate,
    resolvedPath,
    line: kind === 'file' ? parsedPos.line : undefined,
    column: kind === 'file' ? parsedPos.column : undefined,
    displayLabel:
      kind === 'directory'
        ? `${normalizedCandidate}/`
        : formatDisplayPath(normalizedCandidate, parsedPos.line, parsedPos.column),
    hasTrailingSlash,
    sshHost: options?.sshHost
  }
}

/**
 * Resolve a path link target against disk so a path without a trailing slash that
 * actually points to a directory upgrades cleanly to `kind: 'directory'`.
 */
export async function resolveLinkTargetOnDisk(
  target: ResolvedLinkTarget,
  context?: FilePathResolutionContext
): Promise<ResolvedLinkTarget> {
  if (target.kind === 'url' || target.sshHost) return target

  if (context && typeof filePathLinks.resolveFilePathCandidate === 'function') {
    const fileRes = await filePathLinks.resolveFilePathCandidate(target.raw, context)
    if (fileRes.ok) {
      return {
        ...target,
        kind: 'file',
        resolvedPath: fileRes.path
      }
    }
  }

  const probePath = target.resolvedPath ?? resolveBestEffortPath(target.path, context)
  if (!probePath) return target

  try {
    const info = await apiModule.filesystemApi?.getFileInfo?.(probePath)
    if (info?.success) {
      const kind = info.data.type === 'directory' ? 'directory' : 'file'
      return {
        ...target,
        kind,
        resolvedPath: probePath,
        displayLabel:
          kind === 'directory'
            ? `${target.path.replace(/\/+$/, '')}/`
            : formatDisplayPath(target.path, target.line, target.column)
      }
    }
  } catch {
    // Keep best-effort target if stat fails.
  }

  return {
    ...target,
    resolvedPath: probePath
  }
}

/** Build an SSH-aware remote editor URI (Cursor / VS Code / Zed) for a remote path. */
export function buildRemoteOpenUri(
  app: OpenInAppDefinition,
  targetPath: string,
  sshHost: string,
  position?: { line?: number; column?: number }
): string | null {
  const scheme = app.remoteUriScheme?.trim()
  if (!scheme || !sshHost.trim()) return null

  const normalized = normalizeSlashes(targetPath)
  const leadingPath = normalized.startsWith('/') ? normalized : `/${normalized}`
  const suffix = position?.line
    ? `:${position.line}${position.column ? `:${position.column}` : ''}`
    : ''

  if (scheme === 'cursor' || scheme === 'vscode') {
    return `${scheme}://vscode-remote/ssh-remote+${encodeURIComponent(sshHost.trim())}${leadingPath}${suffix}`
  }

  if (scheme === 'zed') {
    return `zed://ssh/${encodeURIComponent(sshHost.trim())}${leadingPath}${suffix}`
  }

  return `${scheme}://ssh/${encodeURIComponent(sshHost.trim())}${leadingPath}${suffix}`
}

export function getRevealInFileManagerLabel(): string {
  return isMac
    ? i18n.t('linkActions.revealInFinder', { ns: 'common' })
    : i18n.t('linkActions.showInFileManager', { ns: 'common' })
}

/**
 * Filter configured external apps for the given context (SSH vs local, file vs directory).
 */
export function getEligibleOpenInApps(
  apps: readonly OpenInAppDefinition[],
  options?: {
    isDirectory?: boolean
    sshHost?: string
    includeFinder?: boolean
  }
): OpenInAppDefinition[] {
  const isDirectory = options?.isDirectory ?? false
  const sshHost = options?.sshHost?.trim()
  const includeFinder = options?.includeFinder ?? true

  return apps.filter((app) => {
    if (!app.enabled) return false
    if (sshHost) {
      return Boolean(app.remoteUriScheme)
    }
    if (!includeFinder && (app.id === 'finder' || app.kind === 'file-manager')) {
      return false
    }
    // Terminal apps only make sense for directories (or parent folders); keep editors/custom for both.
    if (!isDirectory && app.kind === 'terminal') {
      return false
    }
    return true
  })
}

/**
 * Compute the ordered list of actions available for a URL, file, or directory target.
 */
export function getLinkActionsForTarget(
  target: ResolvedLinkTarget,
  options?: {
    isDesktop?: boolean
    apps?: readonly OpenInAppDefinition[]
    sshHost?: string
  }
): LinkActionDescriptor[] {
  const isDesktop = options?.isDesktop ?? isTauriContext()
  const sshHost = options?.sshHost ?? (target.kind !== 'url' ? target.sshHost : undefined)

  if (target.kind === 'url') {
    return [
      {
        id: 'open-in-app-browser',
        label: i18n.t('linkActions.openInBuiltInBrowser', { ns: 'common' })
      },
      {
        id: 'open-in-system-browser',
        label: i18n.t('linkActions.openInSystemBrowser', { ns: 'common' })
      },
      { id: 'copy-link', label: i18n.t('linkActions.copyLink', { ns: 'common' }) }
    ]
  }

  const actions: LinkActionDescriptor[] = []
  if (target.kind === 'file') {
    actions.push({
      id: 'open-in-editor',
      label: i18n.t('linkActions.openInBuiltInEditor', { ns: 'common' })
    })
  }

  if (isDesktop && !sshHost) {
    if (target.kind === 'directory') {
      actions.push({
        id: 'reveal-in-finder',
        label: getRevealInFileManagerLabel(),
        desktopOnly: true
      })
      actions.push({
        id: 'open-with-system-default',
        label: i18n.t('linkActions.openWithSystemDefault', { ns: 'common' }),
        desktopOnly: true
      })
    } else {
      actions.push({
        id: 'open-with-system-default',
        label: i18n.t('linkActions.openWithSystemDefault', { ns: 'common' }),
        desktopOnly: true
      })
      actions.push({
        id: 'reveal-in-finder',
        label: getRevealInFileManagerLabel(),
        desktopOnly: true
      })
    }
  }

  const configuredApps = options?.apps ?? useOpenInAppsStore.getState().getVisibleApps()
  const externalApps = getEligibleOpenInApps(configuredApps, {
    isDirectory: target.kind === 'directory',
    sshHost,
    includeFinder: false
  })

  if (isDesktop || sshHost) {
    for (const app of externalApps) {
      actions.push({
        id: 'open-in-app',
        label: sshHost
          ? i18n.t('linkActions.openInAppSsh', { ns: 'common', app: app.name })
          : i18n.t('linkActions.openInApp', { ns: 'common', app: app.name }),
        app,
        desktopOnly: !sshHost
      })
    }
  }

  actions.push({ id: 'copy-path', label: i18n.t('linkActions.copyPath', { ns: 'common' }) })
  return actions
}

/**
 * Open a local or SSH path using a configured external application (Finder, Cursor,
 * VS Code, Zed, Ghostty, iTerm, or custom app), with graceful web fallback.
 */
export async function openPathInExternalApp(
  app: OpenInAppDefinition,
  targetPath: string,
  options?: {
    sshHost?: string
    line?: number
    column?: number
  }
): Promise<LinkExecutionResult> {
  const sshHost = options?.sshHost?.trim()

  if (sshHost) {
    const uri = buildRemoteOpenUri(app, targetPath, sshHost, {
      line: options?.line,
      column: options?.column
    })
    if (!uri) {
      return {
        ok: false,
        error: i18n.t('linkActions.errors.sshUnsupported', { ns: 'common', app: app.name })
      }
    }
    try {
      if (isTauriContext()) {
        await openUrl(uri)
        return { ok: true }
      }
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(uri, '_blank', 'noopener')
        return { ok: true }
      }
      return {
        ok: false,
        error: i18n.t('linkActions.errors.remoteUriUnavailable', { ns: 'common' })
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  if (!isTauriContext()) {
    return {
      ok: false,
      error: i18n.t('linkActions.errors.desktopOnly', { ns: 'common', app: app.name })
    }
  }

  if (app.id === 'finder' || app.kind === 'file-manager') {
    const revealed = await apiModule.openerApi?.revealInFileManager?.(targetPath)
    if (!revealed) {
      return {
        ok: false,
        error: i18n.t('linkActions.errors.fileManagerUnavailable', { ns: 'common' })
      }
    }
    return revealed.success ? { ok: true } : { ok: false, error: revealed.error }
  }

  const openWith = isMac ? (app.macApp ?? app.command) : app.command
  try {
    await openPath(targetPath, openWith)
    return { ok: true }
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: 'link-actions',
      message: `openPath with "${openWith}" failed; retrying with command/default`
    })
    if (openWith !== app.command) {
      try {
        await openPath(targetPath, app.command)
        return { ok: true }
      } catch {
        // Fall through to error return below.
      }
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * Execute a unified link action on a URL, file, or directory target.
 */
export async function executeLinkAction(
  actionId: LinkActionId,
  target: ResolvedLinkTarget,
  options?: {
    context?: FilePathResolutionContext
    app?: OpenInAppDefinition
    sshHost?: string
  }
): Promise<LinkExecutionResult> {
  if (actionId === 'copy-link' || actionId === 'copy-path') {
    const value = target.kind === 'url' ? target.url : (target.resolvedPath ?? target.path)
    const copied = await copyText(value)
    return copied
      ? { ok: true, copied: true }
      : { ok: false, error: i18n.t('linkActions.errors.copyFailed', { ns: 'common' }) }
  }

  if (target.kind === 'url') {
    if (actionId === 'open-in-app-browser') {
      try {
        if (typeof terminalUrlNav.openTerminalUrlInDedicatedBrowser === 'function') {
          await terminalUrlNav.openTerminalUrlInDedicatedBrowser(target.url)
        } else {
          await terminalUrlNav.openTerminalUrl(target.url)
        }
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    if (actionId === 'open-in-system-browser') {
      const result = await apiModule.openerApi?.openUrlWithSystemBrowser?.(target.url)
      if (!result) {
        return {
          ok: false,
          error: i18n.t('linkActions.errors.systemBrowserUnavailable', { ns: 'common' })
        }
      }
      return result.success ? { ok: true } : { ok: false, error: result.error }
    }
    return {
      ok: false,
      error: i18n.t('linkActions.errors.unsupportedUrlAction', { ns: 'common', action: actionId })
    }
  }

  const sshHost = options?.sshHost ?? target.sshHost
  const resolvedTargetPath =
    target.resolvedPath ?? resolveBestEffortPath(target.path, options?.context) ?? target.path

  if (actionId === 'open-in-editor') {
    const res = await filePathLinks.openFilePathFromTerminal(target.raw, options?.context ?? {})
    return res.ok ? { ok: true } : { ok: false, error: res.message }
  }

  if (actionId === 'reveal-in-finder') {
    const res = await apiModule.openerApi?.revealInFileManager?.(resolvedTargetPath)
    if (!res) {
      return {
        ok: false,
        error: i18n.t('linkActions.errors.fileManagerUnavailable', { ns: 'common' })
      }
    }
    return res.success ? { ok: true } : { ok: false, error: res.error }
  }

  if (actionId === 'open-with-system-default') {
    const res = await apiModule.openerApi?.openWithExternalApp?.(resolvedTargetPath)
    if (!res) {
      return {
        ok: false,
        error: i18n.t('linkActions.errors.externalOpenerUnavailable', { ns: 'common' })
      }
    }
    return res.success ? { ok: true } : { ok: false, error: res.error }
  }

  if (actionId === 'open-in-app') {
    const app =
      options?.app ??
      useOpenInAppsStore
        .getState()
        .getVisibleApps()
        .find((item) => item.id === useOpenInAppsStore.getState().defaultAppId) ??
      useOpenInAppsStore.getState().getVisibleApps()[0]
    if (!app) {
      return {
        ok: false,
        error: i18n.t('linkActions.errors.noExternalApp', { ns: 'common' })
      }
    }
    return openPathInExternalApp(app, resolvedTargetPath, {
      sshHost,
      line: target.line,
      column: target.column
    })
  }

  return {
    ok: false,
    error: i18n.t('linkActions.errors.unsupportedAction', { ns: 'common', action: actionId })
  }
}

/**
 * Pure click-routing decision for terminal links honoring `TerminalLinkBehaviorPrefs`,
 * middle-click behavior, `Cmd/Ctrl+Click`, and `Cmd/Ctrl+Shift+Click`.
 */
export function resolveTerminalClickDecision(params: {
  kind: LinkTargetKind
  event: Pick<MouseEvent, 'button' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>
  prefs: TerminalLinkBehaviorPrefs
}): TerminalLinkClickDecision {
  const { kind, event, prefs } = params
  const hasPrimaryMod = Boolean(event.ctrlKey || event.metaKey)

  // Middle-click on URLs.
  if (event.button === 1) {
    if (kind !== 'url') return 'pass-to-terminal'
    switch (prefs.middleClickUrl) {
      case 'none':
        return 'pass-to-terminal'
      case 'open-in-app-browser':
        return 'open-in-app-browser'
      case 'open-in-system-browser':
        return 'open-in-system-browser'
      case 'copy':
        return 'copy'
      case 'popover':
        return 'popover'
    }
  }

  // Cmd/Ctrl+Shift+Click → system default application/browser.
  if (hasPrimaryMod && event.shiftKey && prefs.cmdShiftClickOpensSystem) {
    return kind === 'url' ? 'open-in-system-browser' : 'open-with-system-default'
  }

  // Cmd/Ctrl+Click → direct action.
  if (hasPrimaryMod) {
    if (kind === 'url') return 'open-in-default-url'
    if (kind === 'directory') return 'popover'
    switch (prefs.leftClickFile) {
      case 'popover':
        return 'popover'
      case 'open-in-editor':
        return 'open-in-editor'
      case 'open-in-external':
        return 'open-in-external'
      case 'reveal-in-finder':
        return 'reveal-in-finder'
      case 'pass-to-terminal':
        return 'pass-to-terminal'
    }
  }

  // Plain left-click (no Cmd/Ctrl).
  if (event.button === 0) {
    if (kind === 'url') {
      return prefs.leftClickUrl
    }
    // Keep plain left-click free for text selection / TUI clicks unless user explicitly asks for popover.
    return prefs.leftClickFile === 'popover' ? 'popover' : 'pass-to-terminal'
  }

  return 'pass-to-terminal'
}

/**
 * Extract detected URLs and file/directory path links from arbitrary prose or selection text.
 */
export function extractLinksFromText(
  text: string,
  options?: { context?: FilePathResolutionContext; sshHost?: string; maxLinks?: number }
): ResolvedLinkTarget[] {
  const trimmed = text.trim()
  if (!trimmed) return []

  const maxLinks = options?.maxLinks ?? 6
  const results: ResolvedLinkTarget[] = []
  const seen = new Set<string>()

  const pushTarget = (target: ResolvedLinkTarget | null) => {
    if (!target || results.length >= maxLinks) return
    const key =
      target.kind === 'url'
        ? `url:${target.url}`
        : `${target.kind}:${target.path}:${target.line ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    results.push(target)
  }

  URL_IN_TEXT_RE.lastIndex = 0
  for (const match of trimmed.matchAll(URL_IN_TEXT_RE)) {
    const cleaned = safeSanitizeUrlToken(match[0])
    if (safeIsSupportedUrl(cleaned)) {
      pushTarget(parseLinkTarget(cleaned, options))
    }
  }

  // Also detect directory tokens ending with `/` (e.g. `src/components/` or `/Users/foo/bar/`).
  const dirMatches = trimmed.matchAll(
    /(?:^|[\s(`"'[（【])((?:\.{0,2}\/|~\/|[A-Za-z]:[\\/]|[\w.-]+\/)[\w./\\-]*\/)/g
  )
  for (const match of dirMatches) {
    const token = match[1]
    if (!token || token.startsWith('//') || /^https?:\/\//i.test(token)) continue
    pushTarget(parseLinkTarget(token, { ...options, kindHint: 'directory' }))
  }

  const pathMatches =
    typeof filePathLinks.findFilePathMatches === 'function'
      ? filePathLinks.findFilePathMatches(trimmed)
      : []
  for (const match of pathMatches) {
    pushTarget(parseLinkTarget(match.text, options))
  }

  return results
}
