import {
  AppWindow,
  Code2,
  Copy,
  FileCode2,
  FolderOpen,
  Globe,
  MessageSquarePlus,
  Reply,
  RotateCcw
} from 'lucide-react'
import { type ReactNode, useCallback, useRef, useState } from 'react'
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
import { copyText } from '@/lib/copy-text'
import type { FilePathResolutionContext } from '@/lib/file-path-links'
import {
  executeLinkAction,
  extractLinksFromText,
  parseLinkTarget,
  type ResolvedLinkTarget
} from '@/lib/link-actions'
import { isMac } from '@/lib/platform'
import { isTauriContext } from '@/lib/tauri-runtime'
import { filePathFromHref } from './chat-markdown-file-links'

export interface ChatMessageContextMenuProps {
  messageId: string
  messageText: string
  /** Optional filesystem context for opening detected file links. */
  filePathContext?: FilePathResolutionContext
  /** Optional SSH host for remote file opening. */
  sshHost?: string
  /** Append a quoted selection into the chat composer. */
  onAddSelectionToChat?: (selectedText: string) => void
  /** Seed the composer with a reply referencing this message. */
  onReply?: (text: string) => void
  /** Rewind the session back to this message (undefined disables the item with a reason). */
  onRewindToHere?: (messageId: string) => void
  /** Inline reason shown when Rewind is disabled. */
  rewindDisabledReason?: string
  children: ReactNode
}

interface SnapshotState {
  selectedText: string
  detectedLink: ResolvedLinkTarget | null
  codeBlockText: string | null
}

const EMPTY_SNAPSHOT: SnapshotState = {
  selectedText: '',
  detectedLink: null,
  codeBlockText: null
}

function captureMessageContext(
  event: React.MouseEvent,
  messageText: string,
  filePathContext?: FilePathResolutionContext,
  sshHost?: string
): SnapshotState {
  const selectedText =
    typeof window !== 'undefined' && typeof window.getSelection === 'function'
      ? (window.getSelection()?.toString().trim() ?? '')
      : ''

  let detectedLink: ResolvedLinkTarget | null = null
  const target = event.target

  if (target instanceof Element) {
    const anchor = target.closest('a[href]')
    if (anchor instanceof HTMLAnchorElement) {
      const rawHref = anchor.getAttribute('href') ?? anchor.href
      const fromFileHref = filePathFromHref(rawHref)
      detectedLink = parseLinkTarget(fromFileHref ?? rawHref, {
        context: filePathContext,
        sshHost
      })
    }
  }

  if (!detectedLink && selectedText) {
    detectedLink =
      extractLinksFromText(selectedText, {
        context: filePathContext,
        sshHost,
        maxLinks: 1
      })[0] ?? null
  }

  if (!detectedLink && messageText) {
    detectedLink =
      extractLinksFromText(messageText, {
        context: filePathContext,
        sshHost,
        maxLinks: 1
      })[0] ?? null
  }

  let codeBlockText: string | null = null
  if (target instanceof Element) {
    const codeEl = target.closest('pre, code')
    const rawCode = codeEl?.textContent?.trim()
    if (rawCode) {
      codeBlockText = rawCode
    }
  }

  return {
    selectedText,
    detectedLink,
    codeBlockText
  }
}

/**
 * Right-click context menu for chat message bubbles.
 *
 * Exposes selection-to-chat, detected URL/file/directory actions (Built-in Browser,
 * System Browser, Built-in Editor, Reveal in Finder, Open in…), Copy code, Copy
 * message, Reply, and Rewind to here (with an inline `contain-inline-size`
 * disabled reason when unavailable).
 */
export function ChatMessageContextMenu({
  messageId,
  messageText,
  filePathContext,
  sshHost,
  onAddSelectionToChat,
  onReply,
  onRewindToHere,
  rewindDisabledReason,
  children
}: ChatMessageContextMenuProps): React.JSX.Element {
  const { t } = useTranslation('chat')
  const effectiveRewindDisabledReason = rewindDisabledReason ?? t('contextMenu.rewindNotSupported')
  const snapshotRef = useRef<SnapshotState>(EMPTY_SNAPSHOT)
  const [snapshot, setSnapshot] = useState<SnapshotState>(EMPTY_SNAPSHOT)

  const handleContextMenu = useCallback(
    (event: React.MouseEvent) => {
      snapshotRef.current = captureMessageContext(event, messageText, filePathContext, sshHost)
      setSnapshot(snapshotRef.current)
    },
    [messageText, filePathContext, sshHost]
  )

  const handleOpenChange = useCallback((open: boolean) => {
    if (open) {
      setSnapshot(snapshotRef.current)
    }
  }, [])

  const runLinkAction = useCallback(
    (actionId: Parameters<typeof executeLinkAction>[0], target: ResolvedLinkTarget) => {
      void executeLinkAction(actionId, target, {
        context: filePathContext,
        sshHost
      }).then((result) => {
        if (!result.ok && result.error) {
          toast.error(result.error)
        } else if (result.copied) {
          toast.success?.(
            target.kind === 'url' ? t('contextMenu.linkCopied') : t('contextMenu.pathCopied')
          )
        }
      })
    },
    [filePathContext, sshHost, t]
  )

  const { selectedText, detectedLink, codeBlockText } = snapshot
  const isDesktop = isTauriContext()
  const rewindDisabled = !onRewindToHere

  const handleAddSelection = () => {
    if (!selectedText) return
    const quoted = selectedText
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
    if (onAddSelectionToChat) {
      onAddSelectionToChat(quoted)
      return
    }
    if (onReply) {
      onReply(`${quoted}\n\n`)
      return
    }
    void copyText(quoted).then((ok) => {
      if (ok) toast.success?.(t('contextMenu.selectionQuoted'))
    })
  }

  const handleReply = () => {
    const excerpt = (selectedText || messageText).trim()
    if (!excerpt) return
    const quoted = excerpt
      .split('\n')
      .slice(0, 6)
      .map((line) => `> ${line}`)
      .join('\n')
    if (onReply) {
      onReply(`${quoted}\n\n`)
      return
    }
    void copyText(quoted).then((ok) => {
      if (ok) toast.success?.(t('contextMenu.replyQuoteCopied'))
    })
  }

  return (
    <ContextMenu onOpenChange={handleOpenChange}>
      <ContextMenuTrigger asChild>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: Radix ContextMenuTrigger attaches contextmenu handling to this layout-transparent wrapper. */}
        <div className="contents" onContextMenu={handleContextMenu}>
          {children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-60">
        {selectedText && (
          <>
            <ContextMenuItem onSelect={handleAddSelection}>
              <MessageSquarePlus className="mr-2 h-4 w-4" />
              {t('contextMenu.addSelectionToChat')}
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}

        {detectedLink?.kind === 'url' && (
          <>
            <ContextMenuItem onSelect={() => runLinkAction('open-in-app-browser', detectedLink)}>
              <AppWindow className="mr-2 h-4 w-4" />
              {t('contextMenu.openInBuiltInBrowser')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => runLinkAction('open-in-system-browser', detectedLink)}>
              <Globe className="mr-2 h-4 w-4" />
              {t('contextMenu.openInSystemBrowser')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => runLinkAction('copy-link', detectedLink)}>
              <Copy className="mr-2 h-4 w-4" />
              {t('contextMenu.copyLink')}
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}

        {detectedLink && detectedLink.kind !== 'url' && (
          <>
            {detectedLink.kind === 'file' && (
              <ContextMenuItem onSelect={() => runLinkAction('open-in-editor', detectedLink)}>
                <FileCode2 className="mr-2 h-4 w-4" />
                {t('contextMenu.openInBuiltInEditor')}
              </ContextMenuItem>
            )}
            {isDesktop && !sshHost && (
              <ContextMenuItem onSelect={() => runLinkAction('reveal-in-finder', detectedLink)}>
                <FolderOpen className="mr-2 h-4 w-4" />
                {isMac ? t('contextMenu.revealInFinder') : t('contextMenu.showInFileManager')}
              </ContextMenuItem>
            )}
            <OpenInContextSubmenu
              path={detectedLink.resolvedPath ?? detectedLink.path}
              isDirectory={detectedLink.kind === 'directory'}
              sshHost={sshHost}
              line={detectedLink.line}
              column={detectedLink.column}
              includeFinder={false}
            />
            <ContextMenuItem onSelect={() => runLinkAction('copy-path', detectedLink)}>
              <Copy className="mr-2 h-4 w-4" />
              {t('contextMenu.copyPath')}
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}

        {codeBlockText && (
          <ContextMenuItem
            onSelect={() => {
              void copyText(codeBlockText).then((ok) => {
                if (ok) toast.success?.(t('contextMenu.codeCopied'))
              })
            }}
          >
            <Code2 className="mr-2 h-4 w-4" />
            {t('contextMenu.copyCode')}
          </ContextMenuItem>
        )}

        <ContextMenuItem
          disabled={!messageText.trim()}
          onSelect={() => {
            void copyText(messageText).then((ok) => {
              if (ok) toast.success?.(t('contextMenu.messageCopied'))
            })
          }}
        >
          <Copy className="mr-2 h-4 w-4" />
          {t('contextMenu.copyMessage')}
        </ContextMenuItem>

        <ContextMenuItem disabled={!messageText.trim()} onSelect={handleReply}>
          <Reply className="mr-2 h-4 w-4" />
          {t('contextMenu.reply')}
        </ContextMenuItem>

        <ContextMenuSeparator />

        <ContextMenuItem
          disabled={rewindDisabled}
          onSelect={() => onRewindToHere?.(messageId)}
          className="flex items-center justify-between gap-2"
        >
          <span className="flex shrink-0 items-center">
            <RotateCcw className="mr-2 h-4 w-4" />
            {t('contextMenu.rewindToHere')}
          </span>
          {rewindDisabled && (
            <span
              className="min-w-0 flex-1 truncate text-right text-2xs text-muted-foreground contain-inline-size"
              title={effectiveRewindDisabledReason}
            >
              {effectiveRewindDisabledReason}
            </span>
          )}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
