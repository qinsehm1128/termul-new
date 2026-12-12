import type { ShellInfo } from '@shared/types/ipc.types'
import {
  ChevronDown,
  Code2,
  ExternalLink,
  Eye,
  FileText,
  Globe,
  GripVertical,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RotateCcw,
  Save,
  Terminal,
  X
} from 'lucide-react'
import {
  lazy,
  type PointerEvent as ReactPointerEvent,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  getPreviewKind,
  htmlPreviewUrl,
  injectHtmlBaseHref,
  isDiskPreview,
  previewSourceUrl,
  svgDataUrl
} from '@/lib/file-preview'
import { logFrontendError } from '@/lib/log-api'
import { shellApi } from '@/lib/shell-api'
import { openerApi } from '@/lib/tauri-opener-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { getDefaultCwdForProject } from '@/lib/worktree-context'
import { useFloatingBallGlow, useFloatingBallVisible } from '@/stores/app-settings-store'
import { type EditorFileState, useEditorStore } from '@/stores/editor-store'
import {
  clampBallPosition,
  clampFloatingRect,
  FLOATING_BALL_MARGIN,
  FLOATING_BALL_SIZE,
  type FloatingDocPoint,
  type FloatingDocRect,
  type FloatingTerminalTab,
  useFloatingDocStore
} from '@/stores/floating-doc-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import { isProjectScopedTerminal } from '@/types/project'
import { CodeEditor } from './CodeEditor'
import { FileLocationButton } from './FileLocationButton'
import { FilePreview } from './FilePreview'
import { HtmlPreview } from './HtmlPreview'
import { MarkdownEditor } from './MarkdownEditor'

const ConnectedTerminal = lazy(() =>
  import('@/components/terminal/ConnectedTerminal').then((module) => ({
    default: module.ConnectedTerminal
  }))
)

/** How a previewable document is shown: rendered output or its source text. */
type RenderMode = 'rendered' | 'source'

type PendingClose = { kind: 'one'; path: string } | { kind: 'all' }

type ResizeEdge = 'e' | 's' | 'se'

function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path)
}

function isHtmlPath(path: string): boolean {
  // `getPreviewKind` reports null for HTML outside Tauri (no asset protocol),
  // so the preview window decides from the extension instead.
  return /\.(html?|xhtml)$/i.test(path) || getPreviewKind(path) === 'html'
}

function isSvgPath(path: string): boolean {
  return getPreviewKind(path) === 'svg'
}

function hasRenderableView(path: string): boolean {
  return isMarkdownPath(path) || isHtmlPath(path) || isSvgPath(path)
}

function defaultRenderMode(path: string): RenderMode {
  return hasRenderableView(path) ? 'rendered' : 'source'
}

function defaultBallPoint(): FloatingDocPoint {
  if (typeof window === 'undefined') return { x: FLOATING_BALL_MARGIN, y: FLOATING_BALL_MARGIN }
  return clampBallPosition({
    x: window.innerWidth - FLOATING_BALL_SIZE - FLOATING_BALL_MARGIN * 2,
    y: window.innerHeight - FLOATING_BALL_SIZE - FLOATING_BALL_MARGIN * 4
  })
}

/** Snap to the nearest horizontal edge so a dropped ball never crowds content. */
function snapToEdge(point: FloatingDocPoint): FloatingDocPoint {
  if (typeof window === 'undefined') return point
  const clamped = clampBallPosition(point)
  const center = window.innerWidth / 2
  return snapHorizontally(clamped, center, window.innerWidth)
}

function snapHorizontally(
  point: FloatingDocPoint,
  center: number,
  viewportWidth: number
): FloatingDocPoint {
  const snap = point.x + FLOATING_BALL_SIZE / 2 < center
  return clampBallPosition({
    x: snap ? FLOATING_BALL_MARGIN : viewportWidth - FLOATING_BALL_SIZE - FLOATING_BALL_MARGIN,
    y: point.y
  })
}

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(
    target.closest('button, a, input, select, textarea, [role="tab"], [data-no-drag="true"]')
  )
}

function BallBadge({ count, dirty }: { count: number; dirty: boolean }): React.JSX.Element {
  return (
    <>
      {count > 0 ? (
        <span className="absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 text-3xs font-semibold leading-none text-primary-foreground shadow">
          {count > 9 ? '9+' : count}
        </span>
      ) : null}
      {dirty ? (
        <span className="absolute -left-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-warning shadow" />
      ) : null}
    </>
  )
}

export function FloatingDocPreview(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const docPaths = useFloatingDocStore((state) => state.docPaths)
  const activePath = useFloatingDocStore((state) => state.activePath)
  const terminalTabs = useFloatingDocStore((state) => state.terminalTabs)
  const activeItem = useFloatingDocStore((state) => state.activeItem)
  const mode = useFloatingDocStore((state) => state.mode)
  const ballPosition = useFloatingDocStore((state) => state.ballPosition)
  const viewportVersion = useFloatingDocStore((state) => state.viewportVersion)
  const rect = useFloatingDocStore((state) => state.rect)
  const floatingBallVisible = useFloatingBallVisible()
  const floatingBallGlow = useFloatingBallGlow()
  const openFiles = useEditorStore((state) => state.openFiles)

  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const activeProject = useProjectStore((state) =>
    state.activeProjectId
      ? state.projects.find((project) => project.id === state.activeProjectId)
      : undefined
  )
  const allTerminals = useTerminalStore((state) => state.terminals)

  const [renderModes, setRenderModes] = useState<Record<string, RenderMode>>({})
  const [pendingClose, setPendingClose] = useState<PendingClose | null>(null)
  const [dragPoint, setDragPoint] = useState<FloatingDocPoint | null>(null)
  const [liveRect, setLiveRect] = useState<FloatingDocRect | null>(null)
  const [ballMenuOpen, setBallMenuOpen] = useState(false)
  const [ballMenuPoint, setBallMenuPoint] = useState<FloatingDocPoint>({ x: 0, y: 0 })
  const [availableShells, setAvailableShells] = useState<ShellInfo[]>([])
  const shellsLoadedRef = useRef(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const suppressClickRef = useRef(false)
  const ballDragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    moved: boolean
  } | null>(null)
  const windowGestureCleanupRef = useRef<(() => void) | null>(null)

  const closeDocument = useFloatingDocStore((state) => state.closeDocument)
  const pruneMissingDocuments = useFloatingDocStore((state) => state.pruneMissingDocuments)
  const closeAllItems = useFloatingDocStore((state) => state.closeAllItems)
  const setActiveDoc = useFloatingDocStore((state) => state.setActiveDoc)
  const openTerminal = useFloatingDocStore((state) => state.openTerminal)
  const setActiveTerminal = useFloatingDocStore((state) => state.setActiveTerminal)
  const setTerminalPtyId = useFloatingDocStore((state) => state.setTerminalPtyId)
  const setTerminalExited = useFloatingDocStore((state) => state.setTerminalExited)
  const restartTerminal = useFloatingDocStore((state) => state.restartTerminal)
  const closeTerminal = useFloatingDocStore((state) => state.closeTerminal)
  const setMode = useFloatingDocStore((state) => state.setMode)
  const toggleFullscreen = useFloatingDocStore((state) => state.toggleFullscreen)
  const setBallPosition = useFloatingDocStore((state) => state.setBallPosition)
  const reconcileViewport = useFloatingDocStore((state) => state.reconcileViewport)
  const setRect = useFloatingDocStore((state) => state.setRect)
  const resetRect = useFloatingDocStore((state) => state.resetRect)
  const moveToWorkspaceTab = useFloatingDocStore((state) => state.moveToWorkspaceTab)
  const saveFile = useEditorStore((state) => state.saveFile)

  const resolvedActiveDocPath =
    activeItem?.kind === 'doc'
      ? activeItem.path
      : activeItem === null && activePath && docPaths.includes(activePath)
        ? activePath
        : null
  const resolvedActiveTerminalId = activeItem?.kind === 'terminal' ? activeItem.id : null

  const activeFile = resolvedActiveDocPath ? openFiles.get(resolvedActiveDocPath) : undefined
  const activeRenderMode: RenderMode = resolvedActiveDocPath
    ? (renderModes[resolvedActiveDocPath] ?? defaultRenderMode(resolvedActiveDocPath))
    : 'source'
  const dirtyCount = useMemo(
    () => docPaths.filter((path) => openFiles.get(path)?.isDirty).length,
    [docPaths, openFiles]
  )
  const totalCount = docPaths.length + terminalTabs.length

  const resolvedProjectCwd = useMemo(() => {
    if (activeProjectId) {
      return getDefaultCwdForProject(activeProjectId) || activeProject?.path || undefined
    }
    return undefined
  }, [activeProject?.path, activeProjectId])

  const projectTerminals = useMemo(() => {
    if (!activeProjectId) return []
    return allTerminals.filter((term) => isProjectScopedTerminal(term, activeProjectId))
  }, [activeProjectId, allTerminals])

  const loadAvailableShells = useCallback(() => {
    if (shellsLoadedRef.current) return
    shellsLoadedRef.current = true
    void shellApi
      .getAvailableShells()
      .then((res) => {
        if (res.success && res.data?.available?.length) {
          setAvailableShells(res.data.available)
        }
      })
      .catch((error) => {
        void logFrontendError({
          level: 'warn',
          source: 'floating-doc-preview',
          message: `detect_shells failed: ${error instanceof Error ? error.message : String(error)}`
        })
      })
  }, [])

  const spawnProjectTerminal = useCallback(
    (overrides?: { cwd?: string; shell?: string; title?: string }) => {
      const cwd = overrides?.cwd ?? resolvedProjectCwd
      const baseName =
        overrides?.title ??
        (overrides?.shell
          ? fileNameOf(overrides.shell)
          : activeProject?.name || t('floatingDoc.newTerminal'))
      openTerminal({
        title: baseName,
        cwd,
        projectId: activeProjectId ?? undefined,
        shell: overrides?.shell
      })
    },
    [activeProject?.name, activeProjectId, openTerminal, resolvedProjectCwd, t]
  )

  const focusWorkspaceTerminal = useCallback(
    (terminalId: string) => {
      const workspace = useWorkspaceStore.getState()
      const leaves = getAllLeafPanes(workspace.root)
      for (const leaf of leaves) {
        const match = leaf.tabs.find(
          (tab) => tab.type === 'terminal' && tab.terminalId === terminalId
        )
        if (match) {
          workspace.setActivePane(leaf.id)
          workspace.setActiveTab(leaf.id, match.id)
          break
        }
      }
      useTerminalStore.getState().selectTerminal(terminalId)
      setMode('collapsed')
    },
    [setMode]
  )

  const handleOpenInBrowser = useCallback(
    async (filePath: string) => {
      const result = await openerApi.openFileInBrowser(filePath)
      if (!result.success) {
        void logFrontendError({
          level: 'warn',
          source: 'floating-doc-preview',
          message: `operation=open_in_browser code=${result.code ?? 'OPEN_BROWSER_ERROR'}`
        })
        toast.error(t('floatingDoc.openInBrowserFailed', { path: fileNameOf(filePath) }))
      }
    },
    [t]
  )

  const handleActivateBall = useCallback(() => {
    if (totalCount === 0) {
      spawnProjectTerminal()
      return
    }
    setMode('floating')
  }, [setMode, spawnProjectTerminal, totalCount])

  const requestClose = useCallback(
    (path: string) => {
      if (openFiles.get(path)?.isDirty) {
        setPendingClose({ kind: 'one', path })
        return
      }
      closeDocument(path)
    },
    [closeDocument, openFiles]
  )

  const requestCloseAll = useCallback(() => {
    if (dirtyCount > 0) {
      // The confirm bar lives in the window, never behind the ball.
      setMode('floating')
      setPendingClose({ kind: 'all' })
      return
    }
    closeAllItems()
  }, [closeAllItems, dirtyCount, setMode])

  const finishPendingClose = useCallback(
    async (save: boolean) => {
      const pending = pendingClose
      setPendingClose(null)
      if (!pending) return
      const paths = pending.kind === 'one' ? [pending.path] : [...docPaths]
      for (const path of paths) {
        const isDirty = Boolean(useEditorStore.getState().openFiles.get(path)?.isDirty)
        if (save && isDirty) {
          const ok = await saveFile(path)
          if (!ok) {
            toast.error(t('floatingDoc.saveFailed', { path }))
            continue
          }
        }
        closeDocument(path, { discard: !save && isDirty })
      }
      if (pending.kind === 'all') {
        const remainingTerminals = [...useFloatingDocStore.getState().terminalTabs]
        for (const tab of remainingTerminals) {
          closeTerminal(tab.id)
        }
      }
    },
    [closeDocument, closeTerminal, docPaths, pendingClose, saveFile, t]
  )

  useEffect(() => {
    if (docPaths.some((path) => !openFiles.has(path))) {
      pruneMissingDocuments()
    }
  }, [docPaths, openFiles, pruneMissingDocuments])

  useEffect(() => {
    return () => {
      windowGestureCleanupRef.current?.()
      windowGestureCleanupRef.current = null
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleResize = (): void => {
      reconcileViewport()
    }
    // Sync once after mount in case Tauri restored window bounds after store init.
    reconcileViewport()
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [reconcileViewport])

  // Cmd/Ctrl+S saves the previewed document while focus is inside the window.
  useEffect(() => {
    if (mode === 'collapsed' || !resolvedActiveDocPath) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      const root = rootRef.current
      if (!root?.contains(document.activeElement)) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void saveFile(resolvedActiveDocPath)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [mode, resolvedActiveDocPath, saveFile])

  // Escape dismisses the confirm bar first, then leaves full screen.
  useEffect(() => {
    if (mode === 'collapsed' && !pendingClose) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (pendingClose) {
        setPendingClose(null)
        return
      }
      if (mode === 'fullscreen') setMode('floating')
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [mode, pendingClose, setMode])

  const handleBallPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return
      const origin = ballPosition ?? defaultBallPoint()
      ballDragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: origin.x,
        originY: origin.y,
        moved: false
      }
      suppressClickRef.current = false
      event.currentTarget.setPointerCapture?.(event.pointerId)
    },
    [ballPosition]
  )

  const handleBallPointerMove = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = ballDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < 4) return
    drag.moved = true
    suppressClickRef.current = true
    setDragPoint(clampBallPosition({ x: drag.originX + dx, y: drag.originY + dy }))
  }, [])

  const handleBallPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const drag = ballDragRef.current
      ballDragRef.current = null
      event.currentTarget.releasePointerCapture?.(event.pointerId)
      if (!drag) return
      if (drag.moved) {
        const dropped = dragPoint ?? { x: drag.originX, y: drag.originY }
        setBallPosition(snapToEdge(dropped))
        setDragPoint(null)
        return
      }
      setDragPoint(null)
      handleActivateBall()
    },
    [dragPoint, handleActivateBall, setBallPosition]
  )

  const handleBallPointerCancel = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = ballDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    ballDragRef.current = null
    suppressClickRef.current = false
    setDragPoint(null)
    event.currentTarget.releasePointerCapture?.(event.pointerId)
  }, [])

  const handleWindowDragStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (mode !== 'floating' || event.button !== 0) return
      if (isInteractiveDragTarget(event.target)) return
      event.preventDefault()
      windowGestureCleanupRef.current?.()

      const startX = event.clientX
      const startY = event.clientY
      const origin = useFloatingDocStore.getState().rect
      let latest: FloatingDocRect = origin

      const handleMove = (moveEvent: PointerEvent): void => {
        latest = clampFloatingRect({
          ...origin,
          x: origin.x + (moveEvent.clientX - startX),
          y: origin.y + (moveEvent.clientY - startY)
        })
        setLiveRect(latest)
      }

      const cleanup = (): void => {
        window.removeEventListener('pointermove', handleMove)
        window.removeEventListener('pointerup', handleUp)
        window.removeEventListener('pointercancel', handleUp)
        windowGestureCleanupRef.current = null
      }

      const handleUp = (): void => {
        cleanup()
        setLiveRect(null)
        setRect(latest)
      }

      windowGestureCleanupRef.current = cleanup
      window.addEventListener('pointermove', handleMove)
      window.addEventListener('pointerup', handleUp)
      window.addEventListener('pointercancel', handleUp)
    },
    [mode, setRect]
  )

  const handleWindowResizeStart = useCallback(
    (edge: ResizeEdge) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (mode !== 'floating' || event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      windowGestureCleanupRef.current?.()

      const startX = event.clientX
      const startY = event.clientY
      const origin = useFloatingDocStore.getState().rect
      let latest: FloatingDocRect = origin

      const handleMove = (moveEvent: PointerEvent): void => {
        const dx = moveEvent.clientX - startX
        const dy = moveEvent.clientY - startY
        latest = clampFloatingRect({
          x: origin.x,
          y: origin.y,
          width: edge === 's' ? origin.width : origin.width + dx,
          height: edge === 'e' ? origin.height : origin.height + dy
        })
        setLiveRect(latest)
      }

      const cleanup = (): void => {
        window.removeEventListener('pointermove', handleMove)
        window.removeEventListener('pointerup', handleUp)
        window.removeEventListener('pointercancel', handleUp)
        windowGestureCleanupRef.current = null
      }

      const handleUp = (): void => {
        cleanup()
        setLiveRect(null)
        setRect(latest)
      }

      windowGestureCleanupRef.current = cleanup
      window.addEventListener('pointermove', handleMove)
      window.addEventListener('pointerup', handleUp)
      window.addEventListener('pointercancel', handleUp)
    },
    [mode, setRect]
  )

  const activeName = resolvedActiveDocPath
    ? fileNameOf(resolvedActiveDocPath)
    : resolvedActiveTerminalId
      ? (terminalTabs.find((tab) => tab.id === resolvedActiveTerminalId)?.title ?? '')
      : ''

  const isCollapsed = mode === 'collapsed'
  const isFullscreen = mode === 'fullscreen'
  const shouldShowBall = isCollapsed && (floatingBallVisible || totalCount > 0)
  const shouldMountWindow = !isCollapsed || terminalTabs.length > 0
  const glowRatio = Math.min(1, Math.max(0, floatingBallGlow / 100))
  const ballHaloOpacity = Number((glowRatio * 0.42).toFixed(3))
  const ballGlowShadow =
    glowRatio > 0
      ? `0 0 ${Math.round(10 + glowRatio * 18)}px hsl(var(--primary) / ${(0.18 + glowRatio * 0.54).toFixed(2)}), 0 4px 14px hsl(var(--background) / 0.65), inset 0 1px 1px hsl(var(--primary-foreground) / ${(0.16 + glowRatio * 0.34).toFixed(2)})`
      : '0 4px 14px hsl(var(--background) / 0.65), inset 0 1px 1px hsl(var(--primary-foreground) / 0.14)'
  const ballSurfaceBackground = `radial-gradient(circle at 30% 25%, hsl(var(--primary) / ${(0.12 + glowRatio * 0.36).toFixed(2)}), hsl(var(--card) / 0.96) 72%)`
  const ballBorderColor = `hsl(var(--primary) / ${(0.35 + glowRatio * 0.55).toFixed(2)})`
  const iconGlowFilter =
    glowRatio > 0
      ? `drop-shadow(0 0 ${Math.round(3 + glowRatio * 6)}px hsl(var(--primary) / ${(0.25 + glowRatio * 0.55).toFixed(2)}))`
      : undefined
  const effectiveRect = liveRect ?? rect
  // Reading viewportVersion ensures an undragged default ball re-evaluates on window resize.
  const ballPoint =
    viewportVersion >= 0
      ? (dragPoint ?? ballPosition ?? defaultBallPoint())
      : (dragPoint ?? ballPosition ?? defaultBallPoint())

  const ballAriaLabel =
    totalCount > 0
      ? t('floatingDoc.ballAria', { count: totalCount, name: activeName })
      : t('floatingDoc.ballEmptyAria')
  const ballTitle = totalCount > 0 ? activeName : t('floatingDoc.ballEmptyTitle')

  const windowClass = isCollapsed
    ? 'pointer-events-none invisible fixed -left-[9999px] top-0 flex h-[360px] w-[640px] flex-col overflow-hidden'
    : isFullscreen
      ? 'fixed inset-0 z-50 flex flex-col bg-background'
      : 'fixed z-50 flex flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl'

  const windowStyle =
    isCollapsed || isFullscreen
      ? undefined
      : {
          left: effectiveRect.x,
          top: effectiveRect.y,
          width: `min(${effectiveRect.width}px, calc(100vw - 1rem))`,
          height: `min(${effectiveRect.height}px, calc(100vh - 1rem))`
        }

  return (
    <>
      {shouldShowBall ? (
        <div
          ref={!shouldMountWindow ? rootRef : undefined}
          data-testid="floating-doc-root"
          className="fixed z-50"
          style={{ left: ballPoint.x, top: ballPoint.y }}
          onContextMenu={(event) => {
            event.preventDefault()
            event.stopPropagation()
            setBallMenuPoint({ x: event.clientX, y: event.clientY })
            setBallMenuOpen(true)
          }}
        >
          <div className="group relative">
            {glowRatio > 0 ? (
              <span
                aria-hidden="true"
                data-testid="floating-doc-ball-halo"
                className="pointer-events-none absolute -inset-1 -z-10 rounded-full bg-primary blur-md transition-opacity duration-200"
                style={{ opacity: ballHaloOpacity }}
              />
            ) : null}
            <button
              type="button"
              data-testid="floating-doc-ball"
              data-glow-level={floatingBallGlow}
              aria-label={ballAriaLabel}
              title={ballTitle}
              onPointerDown={handleBallPointerDown}
              onPointerMove={handleBallPointerMove}
              onPointerUp={handleBallPointerUp}
              onPointerCancel={handleBallPointerCancel}
              onClick={() => {
                // Keyboard and assistive activation arrive as a click; a drag that
                // just ended must not also expand the window.
                if (suppressClickRef.current) {
                  suppressClickRef.current = false
                  return
                }
                if (!ballDragRef.current) handleActivateBall()
              }}
              onDoubleClick={() => handleActivateBall()}
              className="relative flex h-11 w-11 cursor-grab touch-none items-center justify-center rounded-full border border-primary/65 bg-card/95 text-primary ring-1 ring-primary/30 transition-[transform,box-shadow,border-color] duration-200 hover:scale-105 hover:border-primary active:cursor-grabbing"
              style={{
                width: FLOATING_BALL_SIZE,
                height: FLOATING_BALL_SIZE,
                backgroundImage: ballSurfaceBackground,
                borderColor: ballBorderColor,
                boxShadow: ballGlowShadow
              }}
            >
              {resolvedActiveDocPath ? (
                <FileText size={19} strokeWidth={2.2} style={{ filter: iconGlowFilter }} />
              ) : (
                <Terminal size={19} strokeWidth={2.2} style={{ filter: iconGlowFilter }} />
              )}
              <BallBadge count={totalCount} dirty={dirtyCount > 0} />
            </button>
            {totalCount > 0 ? (
              <button
                type="button"
                aria-label={t('floatingDoc.closeAll')}
                title={t('floatingDoc.closeAll')}
                onClick={requestCloseAll}
                className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground opacity-0 shadow transition-opacity hover:text-foreground group-hover:opacity-100"
              >
                <X size={11} />
              </button>
            ) : null}
          </div>

          <DropdownMenu open={ballMenuOpen} onOpenChange={setBallMenuOpen} modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-hidden="true"
                tabIndex={-1}
                className="pointer-events-none fixed h-px w-px opacity-0"
                style={{ left: ballMenuPoint.x, top: ballMenuPoint.y }}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent sideOffset={4} align="start">
              <DropdownMenuItem onSelect={() => spawnProjectTerminal()}>
                <Terminal size={14} className="mr-2" />
                {t('floatingDoc.newTerminal')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => resetRect()}>
                <RotateCcw size={14} className="mr-2" />
                {t('floatingDoc.resetBounds')}
              </DropdownMenuItem>
              {totalCount > 0 ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => requestCloseAll()}>
                    <X size={14} className="mr-2" />
                    {t('floatingDoc.closeAll')}
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : null}

      {shouldMountWindow ? (
        <div
          ref={rootRef}
          role={isCollapsed ? undefined : 'dialog'}
          aria-hidden={isCollapsed || undefined}
          aria-label={isCollapsed ? undefined : t('floatingDoc.title', 'Floating Utility Window')}
          data-testid={isCollapsed ? 'floating-doc-hidden-host' : 'floating-doc-root'}
          tabIndex={isCollapsed ? -1 : -1}
          className={windowClass}
          style={windowStyle}
          onMouseDown={() => {
            if (isCollapsed) return
            // Move keyboard focus into the window so the save shortcut applies.
            if (!rootRef.current?.contains(document.activeElement)) {
              rootRef.current?.focus()
            }
          }}
        >
          <div
            data-testid="floating-doc-header"
            onPointerDown={handleWindowDragStart}
            onDoubleClick={(event) => {
              if (isInteractiveDragTarget(event.target)) return
              toggleFullscreen()
            }}
            className={cn(
              'flex shrink-0 select-none items-center gap-1.5 border-b border-border/70 bg-sidebar px-2 py-1.5',
              mode === 'floating' && 'cursor-grab active:cursor-grabbing'
            )}
          >
            {mode === 'floating' ? (
              <span
                aria-hidden="true"
                title={t('floatingDoc.dragHandleAria')}
                className="flex shrink-0 items-center text-muted-foreground/60"
              >
                <GripVertical size={14} />
              </span>
            ) : null}

            <div
              data-testid="floating-doc-tabs"
              className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
              role="tablist"
              aria-label={t('floatingDoc.tabsAria')}
            >
              {docPaths.map((path) => {
                const file = openFiles.get(path)
                const selected = resolvedActiveDocPath === path
                return (
                  <div
                    key={path}
                    role="tab"
                    aria-selected={selected}
                    tabIndex={0}
                    onClick={() => setActiveDoc(path)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        setActiveDoc(path)
                      }
                    }}
                    className={cn(
                      'group flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors',
                      selected
                        ? 'bg-sidebar-accent text-foreground'
                        : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground'
                    )}
                    title={path}
                  >
                    <FileText size={12} className="shrink-0 opacity-75" aria-hidden="true" />
                    <span className="max-w-[10rem] truncate">{fileNameOf(path)}</span>
                    {file?.isDirty ? (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-warning"
                        role="img"
                        aria-label={t('floatingDoc.unsavedDot')}
                        title={t('floatingDoc.unsavedDot')}
                      />
                    ) : null}
                    <button
                      type="button"
                      aria-label={t('floatingDoc.close')}
                      title={t('floatingDoc.close')}
                      onClick={(event) => {
                        event.stopPropagation()
                        requestClose(path)
                      }}
                      className="rounded p-0.5 text-muted-foreground opacity-60 hover:bg-background/70 hover:text-foreground group-hover:opacity-100"
                    >
                      <X size={12} />
                    </button>
                  </div>
                )
              })}

              {terminalTabs.map((tab) => {
                const selected = resolvedActiveTerminalId === tab.id
                return (
                  <div
                    key={tab.id}
                    role="tab"
                    aria-selected={selected}
                    tabIndex={0}
                    onClick={() => setActiveTerminal(tab.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        setActiveTerminal(tab.id)
                      }
                    }}
                    className={cn(
                      'group flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors',
                      selected
                        ? 'bg-sidebar-accent text-foreground'
                        : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground'
                    )}
                    title={tab.cwd ? `${tab.title} (${tab.cwd})` : tab.title}
                  >
                    <Terminal size={12} className="shrink-0 opacity-75" aria-hidden="true" />
                    <span className="max-w-[9rem] truncate">{tab.title}</span>
                    <button
                      type="button"
                      aria-label={t('floatingDoc.close')}
                      title={t('floatingDoc.close')}
                      onClick={(event) => {
                        event.stopPropagation()
                        closeTerminal(tab.id)
                      }}
                      className="rounded p-0.5 text-muted-foreground opacity-60 hover:bg-background/70 hover:text-foreground group-hover:opacity-100"
                    >
                      <X size={12} />
                    </button>
                  </div>
                )
              })}

              <div className="flex shrink-0 items-center" data-no-drag="true">
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="floating-new-terminal-btn"
                  className="h-7 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  aria-label={t('floatingDoc.newTerminal')}
                  title={t('floatingDoc.newTerminal')}
                  onClick={() => spawnProjectTerminal()}
                >
                  <Plus size={14} />
                </Button>
                <DropdownMenu
                  onOpenChange={(open) => {
                    if (open) loadAvailableShells()
                  }}
                >
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="floating-terminal-picker-btn"
                      className="h-7 px-1 text-xs text-muted-foreground hover:text-foreground"
                      aria-label={t('floatingDoc.terminalPicker')}
                      title={t('floatingDoc.terminalPicker')}
                    >
                      <ChevronDown size={13} />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="min-w-56">
                    <DropdownMenuLabel className="text-2xs font-medium text-muted-foreground">
                      {t('floatingDoc.availableShells')}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => spawnProjectTerminal()}>
                      <Terminal size={13} className="mr-2 shrink-0" />
                      <span className="truncate">{t('floatingDoc.newTerminal')}</span>
                    </DropdownMenuItem>
                    {availableShells.map((shell) => (
                      <DropdownMenuItem
                        key={shell.path}
                        onSelect={() =>
                          spawnProjectTerminal({
                            shell: shell.path,
                            title: shell.name
                          })
                        }
                      >
                        <Terminal size={13} className="mr-2 shrink-0 opacity-70" />
                        <span className="truncate">
                          {t('floatingDoc.newTerminalWithShell', { shell: shell.name })}
                        </span>
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-2xs font-medium text-muted-foreground">
                      {t('floatingDoc.projectTerminals')}
                    </DropdownMenuLabel>
                    {projectTerminals.length === 0 ? (
                      <DropdownMenuItem disabled className="text-xs text-muted-foreground">
                        {t('floatingDoc.noProjectTerminals')}
                      </DropdownMenuItem>
                    ) : (
                      projectTerminals.map((term) => (
                        <DropdownMenuItem
                          key={term.id}
                          onSelect={() => focusWorkspaceTerminal(term.id)}
                          className="flex items-center justify-between gap-2"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Terminal size={13} className="shrink-0 opacity-75" />
                            <span className="truncate">{term.name}</span>
                          </span>
                          <button
                            type="button"
                            aria-label={t('floatingDoc.openSiblingTerminal')}
                            title={t('floatingDoc.openSiblingTerminal')}
                            onClick={(event) => {
                              event.preventDefault()
                              event.stopPropagation()
                              spawnProjectTerminal({
                                cwd: term.cwd || resolvedProjectCwd,
                                title: term.name
                              })
                            }}
                            className="rounded p-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
                          >
                            <Plus size={12} />
                          </button>
                        </DropdownMenuItem>
                      ))
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-0.5" data-no-drag="true">
              {resolvedActiveDocPath && <FileLocationButton filePath={resolvedActiveDocPath} />}
              {resolvedActiveDocPath &&
              (isHtmlPath(resolvedActiveDocPath) ||
                isSvgPath(resolvedActiveDocPath) ||
                isDiskPreview(getPreviewKind(resolvedActiveDocPath))) ? (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="floating-open-in-browser-btn"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                  aria-label={t('floatingDoc.openInBrowser')}
                  title={t('floatingDoc.openInBrowser')}
                  onClick={() => void handleOpenInBrowser(resolvedActiveDocPath)}
                >
                  <Globe size={14} />
                </Button>
              ) : null}
              {resolvedActiveDocPath && hasRenderableView(resolvedActiveDocPath) ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn(
                    'h-7 px-2 text-xs text-muted-foreground hover:text-foreground',
                    activeRenderMode === 'rendered' && 'bg-sidebar-accent text-foreground'
                  )}
                  aria-label={
                    activeRenderMode === 'rendered'
                      ? t('floatingDoc.source')
                      : t('floatingDoc.rendered')
                  }
                  title={
                    activeRenderMode === 'rendered'
                      ? t('floatingDoc.source')
                      : t('floatingDoc.rendered')
                  }
                  onClick={() =>
                    resolvedActiveDocPath &&
                    setRenderModes((current) => ({
                      ...current,
                      [resolvedActiveDocPath]:
                        activeRenderMode === 'rendered' ? 'source' : 'rendered'
                    }))
                  }
                >
                  {activeRenderMode === 'rendered' ? <Code2 size={14} /> : <Eye size={14} />}
                </Button>
              ) : null}

              {resolvedActiveDocPath ? (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    className={cn(
                      'h-7 px-2 text-xs hover:text-foreground',
                      activeFile?.isDirty ? 'text-warning' : 'text-muted-foreground'
                    )}
                    disabled={!activeFile?.isDirty}
                    aria-label={t('floatingDoc.save')}
                    title={t('floatingDoc.save')}
                    onClick={() => void saveFile(resolvedActiveDocPath)}
                  >
                    <Save size={14} />
                  </Button>

                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                    aria-label={t('floatingDoc.openInWorkspace')}
                    title={t('floatingDoc.openInWorkspace')}
                    onClick={() => moveToWorkspaceTab(resolvedActiveDocPath)}
                  >
                    <ExternalLink size={14} />
                  </Button>
                </>
              ) : null}

              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                aria-label={
                  isFullscreen ? t('floatingDoc.exitFullscreen') : t('floatingDoc.fullscreen')
                }
                title={isFullscreen ? t('floatingDoc.exitFullscreen') : t('floatingDoc.fullscreen')}
                onClick={toggleFullscreen}
              >
                {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </Button>

              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                aria-label={t('floatingDoc.collapse')}
                title={t('floatingDoc.collapse')}
                onClick={() => setMode('collapsed')}
              >
                <Minus size={14} />
              </Button>

              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                aria-label={t('floatingDoc.closeAll')}
                title={t('floatingDoc.closeAll')}
                onClick={requestCloseAll}
              >
                <X size={14} />
              </Button>
            </div>
          </div>

          <div
            data-testid="floating-doc-content"
            className="relative min-h-0 flex-1 overflow-hidden"
          >
            {resolvedActiveDocPath && activeFile ? (
              <DocumentBody
                key={`${resolvedActiveDocPath}:${activeRenderMode}`}
                filePath={resolvedActiveDocPath}
                file={activeFile}
                renderMode={activeRenderMode}
              />
            ) : resolvedActiveDocPath ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                {t('editor.loading')}
              </div>
            ) : null}

            {terminalTabs.map((tab) => {
              const visible = !isCollapsed && resolvedActiveTerminalId === tab.id
              return (
                <FloatingTerminalBody
                  key={tab.id}
                  tab={tab}
                  visible={visible}
                  onSpawned={(ptyId) => setTerminalPtyId(tab.id, ptyId)}
                  onExit={() => setTerminalExited(tab.id, true)}
                  onRestart={() => restartTerminal(tab.id)}
                />
              )
            })}

            {!isCollapsed && totalCount === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-6">
                <Button size="sm" onClick={() => spawnProjectTerminal()}>
                  <Terminal size={14} className="mr-1.5" />
                  {t('floatingDoc.newTerminal')}
                </Button>
              </div>
            ) : null}
          </div>

          {pendingClose ? (
            <div
              role="alertdialog"
              aria-label={t('floatingDoc.unsavedWarning')}
              data-testid="floating-doc-confirm"
              className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/70 bg-secondary/40 px-3 py-2 text-xs"
            >
              <span className="mr-auto text-muted-foreground">
                {t('floatingDoc.unsavedWarning')}
              </span>
              <Button
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={() => void finishPendingClose(true)}
              >
                {t('floatingDoc.saveAndClose')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => void finishPendingClose(false)}
              >
                {t('floatingDoc.discardAndClose')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2.5 text-xs"
                onClick={() => setPendingClose(null)}
              >
                {t('floatingDoc.cancel')}
              </Button>
            </div>
          ) : null}

          {mode === 'floating' ? (
            <>
              <div
                aria-hidden="true"
                onPointerDown={handleWindowResizeStart('e')}
                className="absolute bottom-3 right-0 top-10 w-1.5 cursor-ew-resize"
              />
              <div
                aria-hidden="true"
                onPointerDown={handleWindowResizeStart('s')}
                className="absolute bottom-0 left-3 right-3 h-1.5 cursor-ns-resize"
              />
              <div
                data-testid="floating-doc-resize-se"
                role="separator"
                aria-label={t('floatingDoc.resizeAria')}
                onPointerDown={handleWindowResizeStart('se')}
                className="absolute bottom-0 right-0 h-3.5 w-3.5 cursor-nwse-resize"
              />
            </>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

function FloatingTerminalBody({
  tab,
  visible,
  onSpawned,
  onExit,
  onRestart
}: {
  tab: FloatingTerminalTab
  visible: boolean
  onSpawned: (ptyId: string) => void
  onExit: () => void
  onRestart: () => void
}): React.JSX.Element {
  const { t } = useTranslation('settings')
  return (
    <div
      data-testid={`floating-terminal-pane-${tab.id}`}
      className={cn(
        'absolute inset-0 bg-background',
        visible ? 'z-10 block' : 'pointer-events-none invisible -z-10'
      )}
    >
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            {t('floatingDoc.startingTerminal')}
          </div>
        }
      >
        <ConnectedTerminal
          key={tab.sessionKey}
          autoSpawn
          spawnOptions={{
            cwd: tab.cwd,
            projectId: tab.projectId,
            shell: tab.shell
          }}
          isVisible={visible}
          autoFocus={visible}
          supportsAgentView={false}
          onRestart={onRestart}
          onSpawned={onSpawned}
          onExit={onExit}
        />
      </Suspense>

      {tab.exited && visible ? (
        <div className="absolute inset-x-0 bottom-0 flex items-center justify-between border-t border-border bg-card/95 px-3 py-1.5 text-xs">
          <span className="text-muted-foreground">{t('floatingDoc.terminalExited')}</span>
          <Button size="sm" variant="secondary" className="h-6 px-2 text-2xs" onClick={onRestart}>
            <RotateCcw size={11} className="mr-1" aria-hidden="true" />
            {t('floatingDoc.restartTerminal')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function DocumentBody({
  filePath,
  file,
  renderMode
}: {
  filePath: string
  file: EditorFileState
  renderMode: RenderMode
}): React.JSX.Element {
  const updateContent = useEditorStore((state) => state.updateContent)
  const updateCursorPosition = useEditorStore((state) => state.updateCursorPosition)
  const updateScrollTop = useEditorStore((state) => state.updateScrollTop)
  const previewKind = getPreviewKind(filePath)

  if (isDiskPreview(previewKind) && previewKind) {
    return previewKind === 'image' ? (
      <FilePreview kind={previewKind} filePath={filePath} version={file.lastModified} />
    ) : (
      <FilePreview
        kind={previewKind}
        src={previewSourceUrl(filePath, file.lastModified)}
        filePath={filePath}
      />
    )
  }

  const name = fileNameOf(filePath)
  const onChange = (content: string): void => updateContent(filePath, content)

  if (renderMode === 'rendered') {
    if (isMarkdownPath(filePath)) {
      return (
        <MarkdownEditor filePath={filePath} content={file.content} isVisible onChange={onChange} />
      )
    }
    if (isHtmlPath(filePath)) {
      const inline = file.isDirty
      return (
        <HtmlPreview
          {...(inline
            ? { srcDoc: injectHtmlBaseHref(file.content, filePath) }
            : { src: htmlPreviewUrl(filePath, file.lastModified) })}
          name={name}
          unsaved={file.isDirty}
        />
      )
    }
    if (isSvgPath(filePath)) {
      return <FilePreview kind="svg" src={svgDataUrl(file.content)} filePath={filePath} />
    }
  }

  return (
    <CodeEditor
      filePath={filePath}
      content={file.content}
      language={file.language}
      isVisible
      onChange={onChange}
      onCursorChange={(line, col) => updateCursorPosition(filePath, line, col)}
      onScrollChange={(scrollTop) => updateScrollTop(filePath, scrollTop)}
    />
  )
}
