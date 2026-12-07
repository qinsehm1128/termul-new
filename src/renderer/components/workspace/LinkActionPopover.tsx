import {
  AppWindow,
  Code2,
  Copy,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Globe,
  Terminal
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { FilePathResolutionContext } from '@/lib/file-path-links'
import {
  executeLinkAction,
  getLinkActionsForTarget,
  type LinkActionDescriptor,
  type ResolvedLinkTarget
} from '@/lib/link-actions'
import { isTauriContext } from '@/lib/tauri-runtime'
import { resolveOpenInApps, useOpenInAppsStore } from '@/stores/open-in-apps-store'

export interface LinkActionPopoverAnchor {
  x: number
  y: number
}

export interface LinkActionPopoverProps {
  target: ResolvedLinkTarget | null
  anchor: LinkActionPopoverAnchor | null
  context?: FilePathResolutionContext
  sshHost?: string
  onClose: () => void
  onRestoreFocus?: () => void
}

const POPOVER_ESTIMATED_WIDTH = 264
const POPOVER_ESTIMATED_HEIGHT = 260
const VIEWPORT_MARGIN = 12

function ActionIcon({ action }: { action: LinkActionDescriptor }): React.JSX.Element {
  switch (action.id) {
    case 'open-in-app-browser':
      return <AppWindow className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    case 'open-in-system-browser':
      return <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    case 'open-in-editor':
      return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    case 'open-with-system-default':
      return <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    case 'reveal-in-finder':
      return <FolderOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    case 'open-in-app':
      if (action.app?.kind === 'terminal') {
        return <Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      }
      if (action.app?.kind === 'editor') {
        return <Code2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      }
      return <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    case 'copy-link':
    case 'copy-path':
      return <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  }
}

/**
 * Unified floating action popover for URLs, files, and directory links.
 * Closes cleanly on Escape, outside click, or action completion and restores
 * caller (e.g. terminal) focus.
 */
export function LinkActionPopover({
  target,
  anchor,
  context,
  sshHost,
  onClose,
  onRestoreFocus
}: LinkActionPopoverProps): React.JSX.Element | null {
  const { t, i18n } = useTranslation('common')
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const disabledBuiltinIds = useOpenInAppsStore((state) => state.disabledBuiltinIds)
  const customApps = useOpenInAppsStore((state) => state.customApps)
  const installedById = useOpenInAppsStore((state) => state.installedById)

  const dismiss = useCallback(() => {
    onClose()
    if (onRestoreFocus) {
      requestAnimationFrame(() => {
        onRestoreFocus()
      })
    }
  }, [onClose, onRestoreFocus])

  const actions = useMemo(() => {
    void i18n.language
    if (!target) return []
    const visibleApps = resolveOpenInApps(disabledBuiltinIds, customApps).filter(
      (app) => app.enabled && !(app.isBuiltIn && installedById[app.id] === false)
    )
    return getLinkActionsForTarget(target, {
      isDesktop: isTauriContext(),
      apps: visibleApps,
      sshHost
    })
  }, [target, disabledBuiltinIds, customApps, installedById, sshHost, i18n.language])

  useEffect(() => {
    if (!target || !anchor) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismiss()
      }
    }

    const handlePointerDown = (event: PointerEvent) => {
      const node = popoverRef.current
      if (node && event.target instanceof Node && node.contains(event.target)) {
        return
      }
      dismiss()
    }

    window.addEventListener('keydown', handleKeyDown, true)
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      document.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [target, anchor, dismiss])

  if (!target || !anchor || typeof document === 'undefined') {
    return null
  }

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(anchor.x, vw - POPOVER_ESTIMATED_WIDTH - VIEWPORT_MARGIN)
  )
  const top = Math.max(
    VIEWPORT_MARGIN,
    Math.min(anchor.y + 8, vh - POPOVER_ESTIMATED_HEIGHT - VIEWPORT_MARGIN)
  )

  const handleSelectAction = (action: LinkActionDescriptor) => {
    void executeLinkAction(action.id, target, {
      context,
      app: action.app,
      sshHost
    }).then((result) => {
      if (!result.ok && result.error) {
        toast.error(result.error)
      } else if (result.copied) {
        toast.success?.(
          target.kind === 'url' ? t('linkActions.linkCopied') : t('linkActions.pathCopied')
        )
      }
    })
    dismiss()
  }

  const content = (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('linkActions.ariaLabel')}
      data-link-action-popover="true"
      className="fixed z-50 w-64 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
      style={{ left, top }}
    >
      <div className="border-b border-border px-2 py-1.5">
        <p
          className="truncate font-mono text-2xs text-muted-foreground"
          title={target.displayLabel}
        >
          {target.displayLabel}
        </p>
      </div>
      <div className="flex flex-col py-1" role="menu">
        {actions.map((action) => (
          <button
            key={action.app ? `${action.id}:${action.app.id}` : action.id}
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-popover-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none"
            onClick={() => handleSelectAction(action)}
          >
            <ActionIcon action={action} />
            <span className="min-w-0 flex-1 truncate">{action.label}</span>
          </button>
        ))}
      </div>
    </div>
  )

  return createPortal(content, document.body)
}
