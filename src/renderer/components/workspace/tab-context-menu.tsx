import {
  ArrowLeftToLine,
  ArrowRightToLine,
  Columns2,
  Copy,
  CopyX,
  Edit2,
  FolderOpen,
  MessageSquare,
  Skull,
  X,
  XCircle
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { OpenInContextSubmenu } from '@/components/workspace/OpenInContextSubmenu'
import { openerApi } from '@/lib/api'
import { getRevealInFileManagerLabel } from '@/lib/link-actions'
import { isTauriContext } from '@/lib/tauri-runtime'

/**
 * Shared context-menu wrapper for every workspace tab kind.
 *
 * Each tab surface wraps its tab element in `<TabContextMenu kind="…">`; the
 * `kind` selects the declarative item set rendered inside a single Radix
 * `<ContextMenuContent>`. This dedupes the 7 bespoke `{x,y}` tab menus into
 * one source of truth so every tab shares identical chrome, keyboard
 * navigation, viewport-aware positioning, and touch long-press parity.
 *
 * Per spec: tab menus carry NO shortcut labels (shortcuts are a general-menu
 * concern) — icons use the canonical `mr-2 h-4 w-4` left-of-label convention.
 */
export type TabContextMenuKind =
  | 'terminal'
  | 'editor'
  | 'browser'
  | 'git'
  | 'git-history'
  | 'agent-chat'

/**
 * The bulk-close actions are scoped to the tab *kind* whose menu was opened —
 * "Close all" on a terminal tab closes terminals, not the editor sitting beside
 * it in the same pane.
 *
 * A pane's tab list is mixed, unlike a browser's, so the literal reading of
 * these labels would let one click on a terminal tab kill an unsaved editor or
 * a browser session the user never had in mind. Same-kind scoping is the only
 * reading where nothing is destroyed by surprise, and it is what the existing
 * editor "Close all" already did before these were added.
 */
export interface TabBulkCloseHandlers {
  /** Close every same-kind tab to the left of this one. */
  onCloseLeft?: () => void
  /** Close every same-kind tab to the right of this one. */
  onCloseRight?: () => void
  /** Close every other same-kind tab in this pane. */
  onCloseOthers?: () => void
  /** Close every same-kind tab in this pane. */
  onCloseAll?: () => void
}

interface TabContextMenuProps extends TabBulkCloseHandlers {
  extraItems?: React.ReactNode
  kind: TabContextMenuKind
  /** Primary close action (every kind). */
  onClose: () => void
  /** Terminal rename. */
  onRename?: () => void
  /** Terminal kill (destructive styling). */
  onKill?: () => void
  /** Editor: copy the file path. */
  onCopyPath?: () => void
  /** Optional file path (editor) or cwd (terminal) for Reveal in Finder / Open in… */
  path?: string
  /** Optional SSH host for remote Open in… URI opening. */
  sshHost?: string
  /** Terminal tab backed by an agent CLI session. */
  isAgentTerminal?: boolean
  /** Optional callback to toggle Terminal / Chat view on an agent terminal tab. */
  onToggleTerminalChat?: () => void
  /** Optional callback to open Terminal + Chat side-by-side split view. */
  onSplitSideBySide?: () => void
  /** Optional custom reveal handler (defaults to `openerApi.revealInFileManager(path)`). */
  onRevealInFinder?: () => void
  /** Disable close/kill while a close is already in flight (terminal). */
  isClosing?: boolean
  /** The tab element to wrap (`asChild` trigger). */
  children: ReactNode
}

export function TabContextMenu({
  kind,
  extraItems,
  onClose,
  onRename,
  onKill,
  onCloseLeft,
  onCloseRight,
  onCloseOthers,
  onCloseAll,
  onCopyPath,
  path,
  sshHost,
  isAgentTerminal = false,
  onToggleTerminalChat,
  onSplitSideBySide,
  onRevealInFinder,
  isClosing = false,
  children
}: TabContextMenuProps): React.JSX.Element {
  const { t } = useTranslation('workspace')
  const closeDisabled = isClosing
  const isDesktop = isTauriContext()
  const hasPath = Boolean(path?.trim())
  const canReveal = hasPath && isDesktop && !sshHost

  const handleReveal = () => {
    if (onRevealInFinder) {
      onRevealInFinder()
      return
    }
    if (!path) return
    void openerApi.revealInFileManager(path).then((result) => {
      if (!result.success && result.error) {
        toast.error(result.error)
      }
    })
  }

  const showAgentViewActions =
    kind === 'terminal' && Boolean(isAgentTerminal || onToggleTerminalChat || onSplitSideBySide)

  /**
   * The bulk block, identical for every kind that has one.
   *
   * `undefined` for an action means "there is nothing on that side" — the tab
   * bar decides, because only it knows the tab's position. A disabled item
   * would be equally honest but adds four permanently-greyed rows to the menu
   * of the first and last tab, which is most of the time.
   */
  const bulkItems = (onCloseLeft || onCloseRight || onCloseOthers || onCloseAll) && (
    <>
      <ContextMenuSeparator />
      {onCloseLeft && (
        <ContextMenuItem onSelect={onCloseLeft}>
          <ArrowLeftToLine className="mr-2 h-4 w-4" /> {t('tabs.closeLeft')}
        </ContextMenuItem>
      )}
      {onCloseRight && (
        <ContextMenuItem onSelect={onCloseRight}>
          <ArrowRightToLine className="mr-2 h-4 w-4" /> {t('tabs.closeRight')}
        </ContextMenuItem>
      )}
      {onCloseOthers && (
        <ContextMenuItem onSelect={onCloseOthers}>
          <CopyX className="mr-2 h-4 w-4" /> {t('tabs.closeOthers')}
        </ContextMenuItem>
      )}
      {onCloseAll && (
        <ContextMenuItem onSelect={onCloseAll}>
          <XCircle className="mr-2 h-4 w-4" /> {t('tabs.closeAll')}
        </ContextMenuItem>
      )}
    </>
  )

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        {kind === 'terminal' && (
          <>
            {onRename && (
              <ContextMenuItem onSelect={onRename}>
                <Edit2 className="mr-2 h-4 w-4" /> {t('tabs.rename')}
              </ContextMenuItem>
            )}
            {showAgentViewActions && (
              <>
                <ContextMenuSeparator />
                {onToggleTerminalChat && (
                  <ContextMenuItem onSelect={onToggleTerminalChat}>
                    <MessageSquare className="mr-2 h-4 w-4" /> {t('tabs.toggleTerminalChat')}
                  </ContextMenuItem>
                )}
                {onSplitSideBySide && (
                  <ContextMenuItem onSelect={onSplitSideBySide}>
                    <Columns2 className="mr-2 h-4 w-4" /> {t('tabs.splitSideBySide')}
                  </ContextMenuItem>
                )}
              </>
            )}
            {hasPath && (canReveal || Boolean(sshHost)) && (
              <>
                <ContextMenuSeparator />
                {canReveal && (
                  <ContextMenuItem onSelect={handleReveal}>
                    <FolderOpen className="mr-2 h-4 w-4" /> {getRevealInFileManagerLabel()}
                  </ContextMenuItem>
                )}
                <OpenInContextSubmenu
                  path={path!}
                  isDirectory
                  sshHost={sshHost}
                  includeFinder={false}
                />
              </>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={onClose} disabled={closeDisabled}>
              <X className="mr-2 h-4 w-4" /> {t('tabs.close')}
            </ContextMenuItem>
            {onKill && (
              <ContextMenuItem variant="destructive" onSelect={onKill} disabled={closeDisabled}>
                <Skull className="mr-2 h-4 w-4" /> {t('tabs.killProcess')}
              </ContextMenuItem>
            )}
            {bulkItems}
          </>
        )}

        {kind === 'editor' && (
          <>
            <ContextMenuItem onSelect={onClose}>
              <X className="mr-2 h-4 w-4" /> {t('tabs.close')}
            </ContextMenuItem>
            {bulkItems}
            {(onCopyPath || (hasPath && (canReveal || Boolean(sshHost)))) && (
              <>
                <ContextMenuSeparator />
                {onCopyPath && (
                  <ContextMenuItem onSelect={onCopyPath}>
                    <Copy className="mr-2 h-4 w-4" /> {t('tabs.copyPath')}
                  </ContextMenuItem>
                )}
                {canReveal && (
                  <ContextMenuItem onSelect={handleReveal}>
                    <FolderOpen className="mr-2 h-4 w-4" /> {getRevealInFileManagerLabel()}
                  </ContextMenuItem>
                )}
                {hasPath && (
                  <OpenInContextSubmenu path={path!} sshHost={sshHost} includeFinder={false} />
                )}
              </>
            )}
          </>
        )}

        {(kind === 'browser' ||
          kind === 'git' ||
          kind === 'git-history' ||
          kind === 'agent-chat') && (
          <ContextMenuItem onSelect={onClose}>
            <X className="mr-2 h-4 w-4" /> {t('tabs.close')}
          </ContextMenuItem>
        )}
        {extraItems}
      </ContextMenuContent>
    </ContextMenu>
  )
}
