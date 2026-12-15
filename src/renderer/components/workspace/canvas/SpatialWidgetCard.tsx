import { Bot, FileText, GitBranch, Globe, Grip, History, X } from 'lucide-react'
import { type ReactNode, useContext, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/shallow'
import { pathBasename } from '@/components/lists'
import { cn } from '@/lib/utils'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { useSpatialLayoutStore } from '@/stores/spatial-layout'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import type { WorkspaceTab } from '@/stores/workspace-store'
import { SpatialContext, SpatialProjectActivationContext } from './SpatialContext'
import { activateCanvasWidget, widgetId } from './spatial-widget'

/** Inactive split tabs stay mounted but must not intercept clicks on the active tab beneath. */
const INACTIVE_TAB_PANE_CLASS = 'w-full h-full absolute inset-0 invisible pointer-events-none'

export type WidgetTab = Exclude<WorkspaceTab, { type: 'terminal' }>

const WIDGET_ICONS = {
  editor: FileText,
  browser: Globe,
  git: GitBranch,
  'git-history': History,
  'agent-chat': Bot
} as const

interface SpatialWidgetCardProps {
  tab: WidgetTab
  paneId: string
  /** Split mode: this tab is the active tab of its pane. */
  visible: boolean
  /** This pane is active and the tab is its active tab. */
  active: boolean
  onClose: () => void
  /** Render prop: the host subtree is never re-parented when the mode changes. */
  children: (visible: boolean) => ReactNode
}

/** Same label as the tab strip, so a widget is recognisable in both modes. */
function useWidgetTitle(tab: WidgetTab): string {
  const { t } = useTranslation('workspace')
  const browserTab = useBrowserSessionStore((state) =>
    tab.type === 'browser' ? state.getTab(tab.browserTabId) : undefined
  )
  switch (tab.type) {
    case 'editor':
      return pathBasename(tab.filePath)
    case 'browser': {
      if (!browserTab) return t('tabs.browser')
      if (browserTab.title.trim()) return browserTab.title.trim()
      if (browserTab.url) {
        try {
          const parsed = new URL(browserTab.url)
          return parsed.host || parsed.hostname || browserTab.url
        } catch {
          return browserTab.url.replace(/^https?:\/\//, '').split('/')[0] || t('tabs.browser')
        }
      }
      return t('tabs.browser')
    }
    case 'git':
      return t('tabs.gitChanges')
    case 'git-history':
      return t('tabs.gitHistory')
    case 'agent-chat':
      return t('tabs.agentChat')
  }
}

/**
 * A non-terminal tab shown in place on the project-container canvas.
 *
 * Outside the canvas it is the plain split-pane wrapper it always was. Inside
 * (`SpatialContext`) the very same element becomes a canvas card addressed by
 * `widgetId(tab)`: a direct child of the pane's `[data-canvas-shell]`, placed
 * in world coordinates exactly like the terminal cards, with a draggable title
 * (`[data-canvas-drag]`) and a bottom-right resize handle (`[data-canvas-resize]`)
 * that the viewport gestures already recognise. The real host stays mounted in
 * both modes — the body is never a summary — so drafts, scroll and focus are
 * kept, and closing routes through the tab's existing close path.
 */
export function SpatialWidgetCard({
  tab,
  paneId,
  visible,
  active,
  onClose,
  children
}: SpatialWidgetCardProps): React.JSX.Element {
  const spatial = useContext(SpatialContext)
  const activateProject = useContext(SpatialProjectActivationContext)
  const { t } = useTranslation('terminal')
  const title = useWidgetTitle(tab)
  const Icon = WIDGET_ICONS[tab.type]
  const id = widgetId(tab)
  const owner = useSpatialLayoutStore((s) => (spatial ? s.owners[id] : undefined))
  // Only crossing a presentation threshold needs React. During a pan or a
  // pinch the shell moves without reconciling the host, the icon or the title.
  const shell = useRef<HTMLDivElement>(null)
  const [native, frame, selected] = useTerminalCanvasStore(
    useShallow(
      (s) =>
        [
          !spatial || s.camera.zoom === 1,
          spatial ? s.frames[id] : null,
          spatial && s.selected.includes(id)
        ] as const
    )
  )
  useLayoutEffect(() => {
    const element = shell.current
    if (!spatial || !frame || !element) return
    const position = ({ x, y, zoom }: { x: number; y: number; zoom: number }) => {
      element.style.transform = `translate(${x + frame.x * zoom}px, ${y + frame.y * zoom}px) scale(${zoom})`
    }
    position(useTerminalCanvasStore.getState().camera)
    const unsubscribe = useTerminalCanvasStore.subscribe((next, previous) => {
      if (next.camera !== previous.camera) position(next.camera)
    })
    return () => {
      unsubscribe()
      element.style.removeProperty('transform')
    }
  }, [spatial, frame])
  // Until the host has placed a frame the card is invisible; the host inside
  // is only told it is hidden, never unmounted or replaced by a preview.
  const interactive = spatial ? !!frame : visible
  const body = useMemo(() => children(interactive), [children, interactive])

  function acknowledge() {
    if (active) return
    if (owner) activateProject?.(owner)
    activateCanvasWidget(paneId, tab.id)
  }

  function acknowledgeTitle(event: React.SyntheticEvent) {
    // The close button is a control of its own; pressing it must not activate.
    if ((event.target as Element).closest('button')) return
    acknowledge()
  }

  return (
    <div
      ref={shell}
      data-canvas-id={spatial ? id : undefined}
      data-canvas-widget={spatial ? tab.type : undefined}
      data-native-scale={spatial && native ? '' : undefined}
      className={cn(
        spatial
          ? 'flex flex-col overflow-hidden rounded-lg bg-background shadow-lg ring-1 ring-border'
          : 'h-full w-full',
        spatial && !frame && 'invisible',
        spatial && (active || selected) && 'ring-2 ring-primary',
        !spatial && !visible && INACTIVE_TAB_PANE_CLASS
      )}
      style={frame ? { width: frame.width, height: frame.height, zIndex: frame.z } : undefined}
    >
      {spatial && (
        <div
          data-canvas-drag=""
          onPointerDownCapture={acknowledgeTitle}
          onMouseDownCapture={acknowledgeTitle}
          className="flex h-8 shrink-0 touch-none select-none items-center gap-2 border-b border-border bg-sidebar px-2 text-xs cursor-grab active:cursor-grabbing"
        >
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="flex-1 truncate">{title}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('canvas.closeCard', { name: title })}
            className="grid size-6 place-items-center rounded hover:bg-muted"
          >
            <X className="size-4" />
          </button>
        </div>
      )}
      <div
        data-canvas-body=""
        // Capture only, and never prevented: the press reaches the editor,
        // webview or form control so native focus is kept.
        onPointerDownCapture={spatial ? acknowledge : undefined}
        onMouseDownCapture={spatial && !active ? acknowledge : undefined}
        className={spatial ? 'relative min-h-0 flex-1 overflow-hidden' : 'h-full w-full'}
      >
        {body}
      </div>
      {spatial && (
        <div
          data-canvas-resize=""
          className="absolute bottom-0 right-0 z-30 grid size-5 touch-none cursor-nwse-resize place-items-center rounded-tl bg-sidebar/90 text-muted-foreground"
        >
          <Grip className="size-3.5" />
        </div>
      )}
    </div>
  )
}
