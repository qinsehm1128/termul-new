import type { DirectoryEntry } from '@shared/types/filesystem.types'
import {
  ClipboardPaste,
  Copy,
  Edit2,
  ExternalLink,
  FilePlus,
  Files,
  FolderOpen,
  FolderPlus,
  Scissors,
  Send,
  Terminal,
  Trash2
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator
} from '@/components/ui/context-menu'
import { OpenInContextSubmenu } from '@/components/workspace/OpenInContextSubmenu'
import { terminalApi } from '@/lib/api'
import { copyText } from '@/lib/copy-text'
import { isTauriContext } from '@/lib/tauri-runtime'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

interface FileTreeContextMenuContentProps {
  entry: DirectoryEntry
  onNewFile: (dirPath: string) => void
  onNewFolder: (dirPath: string) => void
  onRename: (entry: DirectoryEntry) => void
  onDelete: (entry: DirectoryEntry) => void
  onCopyPath: (path: string) => void
  onCopy: () => void
  onCut: () => void
  onPaste: (destinationPath: string) => void
  onDuplicate: () => void
  onOpenInTerminal: (dirPath: string) => void
  onOpenWithExternal: (filePath: string) => void
  onShowInFileManager: (path: string) => void
  /** Optional handler to inject `@filepath` into the active agent or terminal. */
  onSendToAgent?: (filePath: string) => void
  /** Optional SSH host when browsing a remote workspace. */
  sshHost?: string
  selectedCount?: number
  hasClipboardContent?: boolean
}

function sendFilePathToActiveTarget(filePath: string): void {
  const mention = `@${filePath} `
  const workspaceState = useWorkspaceStore.getState?.()
  const activeTab = workspaceState?.getActiveTab?.()
  const terminals = useTerminalStore.getState?.()?.terminals ?? []

  // Prefer the active terminal tab, then any active agent terminal, then the first running terminal.
  const activeTerminal =
    (activeTab?.type === 'terminal'
      ? terminals.find(
          (term) => term.id === activeTab.terminalId || term.ptyId === activeTab.terminalId
        )
      : undefined) ??
    terminals.find((term) => term.kind === 'agent' && Boolean(term.ptyId)) ??
    terminals.find((term) => Boolean(term.ptyId))

  if (activeTerminal?.ptyId) {
    void terminalApi.write(activeTerminal.ptyId, mention)
    toast.success?.(`Sent @${filePath.split(/[\\/]/).pop() ?? filePath} to terminal`)
    return
  }

  void copyText(mention.trim()).then((ok) => {
    if (ok) toast.success?.('Copied @filepath to clipboard')
  })
}

/**
 * Declarative Radix `<ContextMenuContent>` for a file-tree node.
 *
 * Rendered inside a `<ContextMenu><ContextMenuTrigger asChild>{node}</ContextMenuTrigger>`
 * wrapper in `FileExplorer`; the trigger opens the menu at the pointer and Radix
 * owns positioning/keyboard nav/Escape. Items use the canonical `onSelect` API
 * and the `mr-2 h-4 w-4` icon convention. Desktop-only reveal/external-open
 * items are gated by `isTauriContext()` (absent on web, not just disabled) so
 * the FileExplorer parity invariants stay green.
 */
export function FileTreeContextMenuContent({
  entry,
  onNewFile,
  onNewFolder,
  onRename,
  onDelete,
  onCopyPath,
  onCopy,
  onCut,
  onPaste,
  onDuplicate,
  onOpenInTerminal,
  onOpenWithExternal,
  onShowInFileManager,
  onSendToAgent,
  sshHost,
  selectedCount = 1,
  hasClipboardContent = false
}: FileTreeContextMenuContentProps): React.JSX.Element {
  const { t } = useTranslation('projects')
  const isDir = entry.type === 'directory'
  const selectionLabel =
    selectedCount > 1 ? t('fileContext.selectedSuffix', { count: selectedCount }) : ''

  const handleSendToAgent = () => {
    if (onSendToAgent) {
      onSendToAgent(entry.path)
      return
    }
    sendFilePathToActiveTarget(entry.path)
  }

  return (
    <ContextMenuContent className="w-60">
      {/* New File/Folder (directories only) */}
      {isDir && (
        <>
          <ContextMenuItem onSelect={() => onNewFile(entry.path)}>
            <FilePlus className="mr-2 h-4 w-4" /> {t('fileContext.newFile')}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => onNewFolder(entry.path)}>
            <FolderPlus className="mr-2 h-4 w-4" /> {t('fileContext.newFolder')}
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}

      {/* Clipboard operations */}
      <ContextMenuItem onSelect={onCopy}>
        <Copy className="mr-2 h-4 w-4" /> {t('fileContext.copy')}
        {selectionLabel}
      </ContextMenuItem>
      <ContextMenuItem onSelect={onCut}>
        <Scissors className="mr-2 h-4 w-4" /> {t('fileContext.cut')}
        {selectionLabel}
      </ContextMenuItem>

      {/* Paste (only when clipboard has content and we're on a directory) */}
      {hasClipboardContent && isDir && (
        <ContextMenuItem onSelect={() => onPaste(entry.path)}>
          <ClipboardPaste className="mr-2 h-4 w-4" /> {t('fileContext.paste')}
        </ContextMenuItem>
      )}

      <ContextMenuItem onSelect={onDuplicate}>
        <Files className="mr-2 h-4 w-4" /> {t('fileContext.duplicate')}
        {selectionLabel}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => onRename(entry)} disabled={selectedCount > 1}>
        <Edit2 className="mr-2 h-4 w-4" />
        {selectedCount > 1 ? t('fileContext.renameSingleItem') : t('fileContext.rename')}
      </ContextMenuItem>
      <ContextMenuItem variant="destructive" onSelect={() => onDelete(entry)}>
        <Trash2 className="mr-2 h-4 w-4" /> {t('fileContext.delete')}
        {selectionLabel}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => onCopyPath(entry.path)}>
        <Copy className="mr-2 h-4 w-4" /> {t('fileContext.copyPath')}
      </ContextMenuItem>
      <ContextMenuItem onSelect={handleSendToAgent}>
        <Send className="mr-2 h-4 w-4" /> Send @filepath to Active Agent / Terminal
      </ContextMenuItem>

      {/* External operations — separator only when at least one following
          item is visible (Open in Terminal on any platform, SSH Open-in, or the
          desktop-only reveal/open-external items). */}
      {(isDir || isTauriContext() || Boolean(sshHost)) && <ContextMenuSeparator />}

      {/* Open in Terminal (directories only — works on web too, server PTY) */}
      {isDir && (
        <ContextMenuItem onSelect={() => onOpenInTerminal(entry.path)}>
          <Terminal className="mr-2 h-4 w-4" /> {t('fileContext.openInTerminal')}
        </ContextMenuItem>
      )}

      {/* Open with External App (files only, desktop-only — no browser equivalent) */}
      {isTauriContext() && !isDir && (
        <ContextMenuItem onSelect={() => onOpenWithExternal(entry.path)}>
          <ExternalLink className="mr-2 h-4 w-4" /> {t('fileContext.openWithExternal')}
        </ContextMenuItem>
      )}

      {/* Show in File Manager / Reveal in Finder (desktop-only — no browser equivalent) */}
      {isTauriContext() && (
        <ContextMenuItem onSelect={() => onShowInFileManager(entry.path)}>
          <FolderOpen className="mr-2 h-4 w-4" /> {t('fileContext.showInFileManager')}
        </ContextMenuItem>
      )}

      {/* Unified Open In external apps submenu (Finder excluded here since shown above) */}
      <OpenInContextSubmenu
        path={entry.path}
        isDirectory={isDir}
        sshHost={sshHost}
        includeFinder={false}
      />
    </ContextMenuContent>
  )
}
