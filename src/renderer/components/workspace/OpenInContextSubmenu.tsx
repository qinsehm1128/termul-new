import { Code2, ExternalLink, FolderOpen, Terminal } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import * as ContextMenuPrimitives from '@/components/ui/context-menu'
import { ContextMenuItem, ContextMenuSeparator } from '@/components/ui/context-menu'
import { copyText } from '@/lib/copy-text'
import {
  getEligibleOpenInApps,
  getRevealInFileManagerLabel,
  openPathInExternalApp
} from '@/lib/link-actions'
import { isTauriContext } from '@/lib/tauri-runtime'
import {
  type OpenInAppDefinition,
  resolveOpenInApps,
  useOpenInAppsStore
} from '@/stores/open-in-apps-store'

export interface OpenInContextSubmenuProps {
  /** Local or remote file/directory path to open. */
  path: string
  /** Set true when `path` is a directory so terminal apps (Ghostty/iTerm) are offered. */
  isDirectory?: boolean
  /** Optional SSH host identifier; filters apps to SSH-capable remote URI editors. */
  sshHost?: string
  /** Optional 1-based line number for editor jumps. */
  line?: number
  /** Optional 1-based column number for editor jumps. */
  column?: number
  /** Whether to include Finder / File Manager at the top of the submenu (default true). */
  includeFinder?: boolean
  /** Optional custom trigger label (default "Open in…"). */
  label?: string
  /** When true on web without SSH, shows a Copy Path fallback instead of hiding. */
  showWebFallback?: boolean
  /** Invoked after an item is selected. */
  onOpened?: (appId: string) => void
}

function AppKindIcon({ app }: { app: OpenInAppDefinition }): React.JSX.Element {
  if (app.kind === 'file-manager' || app.id === 'finder') {
    return <FolderOpen className="mr-2 h-4 w-4" />
  }
  if (app.kind === 'terminal') {
    return <Terminal className="mr-2 h-4 w-4" />
  }
  if (app.kind === 'editor') {
    return <Code2 className="mr-2 h-4 w-4" />
  }
  return <ExternalLink className="mr-2 h-4 w-4" />
}

/**
 * Unified "Open in…" context submenu supporting Finder / Cursor / VS Code / Zed /
 * Ghostty / iTerm and user-configured custom apps. SSH-aware and Tauri/Web safe.
 */
export function OpenInContextSubmenu({
  path,
  isDirectory = false,
  sshHost,
  line,
  column,
  includeFinder = true,
  label,
  showWebFallback = false,
  onOpened
}: OpenInContextSubmenuProps): React.JSX.Element | null {
  const { t } = useTranslation('common')
  const resolvedLabel = label ?? t('linkActions.openIn')
  const disabledBuiltinIds = useOpenInAppsStore((state) => state.disabledBuiltinIds)
  const customApps = useOpenInAppsStore((state) => state.customApps)
  const installedById = useOpenInAppsStore((state) => state.installedById)

  const isDesktop = isTauriContext()
  const hasSshHost = Boolean(sshHost?.trim())

  const apps = useMemo(() => {
    const resolved = resolveOpenInApps(disabledBuiltinIds, customApps).filter(
      (app) => !(app.isBuiltIn && installedById[app.id] === false)
    )
    return getEligibleOpenInApps(resolved, {
      isDirectory,
      sshHost,
      includeFinder
    })
  }, [disabledBuiltinIds, customApps, installedById, isDirectory, sshHost, includeFinder])

  // Defensive guard for unit-test environments that stub only flat ContextMenu items.
  const hasSubPrimitives =
    Object.hasOwn(ContextMenuPrimitives, 'ContextMenuSub') &&
    Object.hasOwn(ContextMenuPrimitives, 'ContextMenuSubTrigger') &&
    Object.hasOwn(ContextMenuPrimitives, 'ContextMenuSubContent')
  if (!hasSubPrimitives) {
    return null
  }
  const { ContextMenuSub, ContextMenuSubTrigger, ContextMenuSubContent } = ContextMenuPrimitives

  if (!path.trim()) return null

  // On web without SSH remote URIs, hide native desktop app launchers by default.
  if (!isDesktop && !hasSshHost) {
    if (!showWebFallback) return null
    return (
      <ContextMenuItem
        onSelect={() => {
          void copyText(path).then((ok) => {
            if (ok) toast.success(t('linkActions.pathCopied'))
          })
          onOpened?.('copy-path')
        }}
      >
        <ExternalLink className="mr-2 h-4 w-4" />
        {t('linkActions.copyPath')}
      </ContextMenuItem>
    )
  }

  if (apps.length === 0) return null

  const finderApp = apps.find((app) => app.id === 'finder' || app.kind === 'file-manager')
  const otherApps = apps.filter((app) => app !== finderApp)

  const handleOpen = (app: OpenInAppDefinition) => {
    void openPathInExternalApp(app, path, { sshHost, line, column }).then((result) => {
      if (!result.ok && result.error) {
        toast.error(result.error)
      }
      onOpened?.(app.id)
    })
  }

  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger className="cursor-pointer">
        <ExternalLink className="mr-2 h-4 w-4" />
        {resolvedLabel}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="w-48">
        {finderApp && (
          <>
            <ContextMenuItem className="cursor-pointer" onSelect={() => handleOpen(finderApp)}>
              <AppKindIcon app={finderApp} />
              {getRevealInFileManagerLabel()}
            </ContextMenuItem>
            {otherApps.length > 0 && <ContextMenuSeparator />}
          </>
        )}
        {otherApps.map((app) => (
          <ContextMenuItem key={app.id} className="cursor-pointer" onSelect={() => handleOpen(app)}>
            <AppKindIcon app={app} />
            <span className="truncate">
              {hasSshHost ? t('linkActions.appSshSuffix', { app: app.name }) : app.name}
            </span>
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  )
}
