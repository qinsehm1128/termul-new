import { ChevronDown, Maximize2, Minimize2, RotateCcw, Terminal, X } from 'lucide-react'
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
import { create } from 'zustand'
import { QuickCommandsMenu } from '@/components/workspace/QuickCommandsMenu'
import { terminalApi } from '@/lib/api'
import { isMac } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { getDefaultCwdForProject } from '@/lib/worktree-context'
import { matchesShortcut, useKeyboardShortcutsStore } from '@/stores/keyboard-shortcuts-store'
import { useProjectStore } from '@/stores/project-store'

const ConnectedTerminal = lazy(() =>
  import('@/components/terminal/ConnectedTerminal').then((module) => ({
    default: module.ConnectedTerminal
  }))
)

export const FLOATING_TERMINAL_STORAGE_KEY = 'se:floating-terminal-drawer:v1'
export const DEFAULT_FLOATING_TERMINAL_HEIGHT = 320
export const MIN_FLOATING_TERMINAL_HEIGHT = 180

interface PersistedDrawerPrefs {
  heightPx: number
  maximized: boolean
}

function clampHeight(heightPx: number): number {
  const viewportHeight =
    typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 900
  const maxHeight = Math.max(MIN_FLOATING_TERMINAL_HEIGHT, Math.floor(viewportHeight * 0.85))
  if (!Number.isFinite(heightPx)) return DEFAULT_FLOATING_TERMINAL_HEIGHT
  return Math.min(maxHeight, Math.max(MIN_FLOATING_TERMINAL_HEIGHT, Math.round(heightPx)))
}

function loadDrawerPrefs(): PersistedDrawerPrefs {
  try {
    if (typeof localStorage === 'undefined') {
      return { heightPx: DEFAULT_FLOATING_TERMINAL_HEIGHT, maximized: false }
    }
    const raw = localStorage.getItem(FLOATING_TERMINAL_STORAGE_KEY)
    if (!raw) return { heightPx: DEFAULT_FLOATING_TERMINAL_HEIGHT, maximized: false }
    const parsed = JSON.parse(raw) as Partial<PersistedDrawerPrefs>
    return {
      heightPx: clampHeight(
        typeof parsed.heightPx === 'number' ? parsed.heightPx : DEFAULT_FLOATING_TERMINAL_HEIGHT
      ),
      maximized: Boolean(parsed.maximized)
    }
  } catch {
    return { heightPx: DEFAULT_FLOATING_TERMINAL_HEIGHT, maximized: false }
  }
}

function saveDrawerPrefs(prefs: PersistedDrawerPrefs): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(FLOATING_TERMINAL_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota/availability errors.
  }
}

export interface FloatingTerminalDrawerStoreState {
  isOpen: boolean
  open: () => void
  close: () => void
  toggle: () => void
  setOpen: (open: boolean) => void
}

export const useFloatingTerminalDrawerStore = create<FloatingTerminalDrawerStoreState>((set) => ({
  isOpen: false,
  open: () => set({ isOpen: true }),
  close: () => set({ isOpen: false }),
  toggle: () => set((state) => ({ isOpen: !state.isOpen })),
  setOpen: (isOpen) => set({ isOpen })
}))

export interface FloatingTerminalRenderProps {
  sessionKey: number
  cwd?: string
  projectId?: string
  isVisible: boolean
  onSpawned: (ptyId: string) => void
  onExit: () => void
}

export interface FloatingTerminalDrawerProps {
  /** Optional controlled open state; omits to use `useFloatingTerminalDrawerStore`. */
  isOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Optional default cwd override; defaults to active project/worktree cwd. */
  defaultCwd?: string
  /** Optional custom terminal surface renderer (useful for tests/previews). */
  renderTerminal?: (props: FloatingTerminalRenderProps) => React.ReactNode
  /** Set false to disable global Mod+Alt+A listener when host manages it externally. */
  listenToShortcut?: boolean
}

export function FloatingTerminalDrawer({
  isOpen: controlledOpen,
  onOpenChange,
  defaultCwd,
  renderTerminal,
  listenToShortcut = true
}: FloatingTerminalDrawerProps): React.JSX.Element | null {
  const { t } = useTranslation('workspace')
  const storeIsOpen = useFloatingTerminalDrawerStore((state) => state.isOpen)
  const storeSetOpen = useFloatingTerminalDrawerStore((state) => state.setOpen)

  const isOpen = controlledOpen ?? storeIsOpen
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        storeSetOpen(next)
      }
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange, storeSetOpen]
  )

  const toggleShortcut = useKeyboardShortcutsStore(
    (state) => state.shortcuts.toggleFloatingTerminal
  )
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const activeProject = useProjectStore((state) =>
    state.activeProjectId
      ? state.projects.find((project) => project.id === state.activeProjectId)
      : undefined
  )

  const [prefs, setPrefs] = useState<PersistedDrawerPrefs>(() => loadDrawerPrefs())
  const [hasMountedTerminal, setHasMountedTerminal] = useState(isOpen)
  const [sessionKey, setSessionKey] = useState(1)
  const [drawerPtyId, setDrawerPtyId] = useState<string | null>(null)
  const [exited, setExited] = useState(false)
  const [isDragging, setIsDragging] = useState(false)

  const sectionRef = useRef<HTMLElement | null>(null)
  const dragStartYRef = useRef(0)
  const dragStartHeightRef = useRef(prefs.heightPx)
  const latestHeightRef = useRef(prefs.heightPx)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  if (!isDragging) {
    latestHeightRef.current = prefs.heightPx
  }

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
      dragCleanupRef.current = null
    }
  }, [])

  useEffect(() => {
    if (isOpen) {
      setHasMountedTerminal(true)
    }
  }, [isOpen])

  // Global shortcut listener (default Mod+Alt+A) — zero route navigation disruption.
  useEffect(() => {
    if (!listenToShortcut) return
    const binding =
      toggleShortcut?.customKey ??
      toggleShortcut?.defaultKey ??
      (isMac ? 'cmd+alt+a' : 'ctrl+alt+a')
    if (!binding) return

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (matchesShortcut(event, binding)) {
        event.preventDefault()
        event.stopPropagation()
        setOpen(!isOpen)
      }
    }

    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [isOpen, listenToShortcut, setOpen, toggleShortcut])

  const resolvedCwd = useMemo(() => {
    if (defaultCwd) return defaultCwd
    if (activeProjectId) {
      return getDefaultCwdForProject(activeProjectId) || activeProject?.path || undefined
    }
    return undefined
  }, [activeProject?.path, activeProjectId, defaultCwd])

  const updatePrefs = useCallback(
    (updater: (current: PersistedDrawerPrefs) => PersistedDrawerPrefs) => {
      setPrefs((current) => {
        const next = updater(current)
        saveDrawerPrefs(next)
        return next
      })
    },
    []
  )

  const handleToggleMaximize = useCallback(() => {
    updatePrefs((current) => ({ ...current, maximized: !current.maximized }))
  }, [updatePrefs])

  const handleCollapse = useCallback(() => {
    setOpen(false)
  }, [setOpen])

  const handleCloseAndReset = useCallback(() => {
    const activePty = drawerPtyId
    setOpen(false)
    setDrawerPtyId(null)
    setExited(false)
    setHasMountedTerminal(false)
    setSessionKey((prev) => prev + 1)
    if (activePty) {
      void terminalApi.terminate(activePty).catch(() => undefined)
    }
  }, [drawerPtyId, setOpen])

  const handleRestart = useCallback(() => {
    setDrawerPtyId(null)
    setExited(false)
    setSessionKey((prev) => prev + 1)
  }, [])

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (prefs.maximized) return
      event.preventDefault()
      dragCleanupRef.current?.()
      setIsDragging(true)
      dragStartYRef.current = event.clientY
      dragStartHeightRef.current = latestHeightRef.current

      const handlePointerMove = (moveEvent: PointerEvent): void => {
        const delta = dragStartYRef.current - moveEvent.clientY
        const nextHeight = clampHeight(dragStartHeightRef.current + delta)
        latestHeightRef.current = nextHeight
        if (sectionRef.current) {
          sectionRef.current.style.height = `${nextHeight}px`
        }
      }

      const cleanupListeners = (): void => {
        window.removeEventListener('pointermove', handlePointerMove)
        window.removeEventListener('pointerup', handlePointerUp)
        window.removeEventListener('pointercancel', handlePointerUp)
      }

      const handlePointerUp = (): void => {
        cleanupListeners()
        dragCleanupRef.current = null
        setIsDragging(false)
        const committedHeight = latestHeightRef.current
        updatePrefs((current) => ({ ...current, heightPx: committedHeight, maximized: false }))
      }

      dragCleanupRef.current = cleanupListeners
      window.addEventListener('pointermove', handlePointerMove)
      window.addEventListener('pointerup', handlePointerUp)
      window.addEventListener('pointercancel', handlePointerUp)
    },
    [prefs.maximized, updatePrefs]
  )

  if (!hasMountedTerminal && !isOpen) {
    return null
  }

  const drawerStyle = prefs.maximized
    ? { height: 'calc(100vh - 2.5rem)' }
    : { height: `${prefs.heightPx}px` }

  return (
    <section
      ref={sectionRef}
      aria-label={t('quickTerminal.title')}
      aria-hidden={!isOpen}
      data-testid="floating-terminal-drawer"
      data-state={isOpen ? 'open' : 'collapsed'}
      data-maximized={prefs.maximized ? 'true' : 'false'}
      style={drawerStyle}
      className={cn(
        'fixed inset-x-0 bottom-0 z-50 flex flex-col border-t border-border bg-background text-foreground shadow-[0_-12px_40px_hsl(var(--background)/0.65)] will-change-transform transition-[transform,opacity] duration-150 ease-out',
        isOpen
          ? '[transform:translate3d(0,0,0)] opacity-100'
          : 'pointer-events-none invisible [transform:translate3d(0,100%,0)] opacity-0',
        isDragging && 'select-none transition-none'
      )}
    >
      {/* Top resize grip */}
      {!prefs.maximized && (
        <button
          type="button"
          aria-label={t('quickTerminal.resizeAria')}
          onPointerDown={handleResizePointerDown}
          onKeyDown={(event) => {
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              updatePrefs((current) => ({
                ...current,
                heightPx: clampHeight(current.heightPx + 24)
              }))
            } else if (event.key === 'ArrowDown') {
              event.preventDefault()
              updatePrefs((current) => ({
                ...current,
                heightPx: clampHeight(current.heightPx - 24)
              }))
            }
          }}
          className="flex h-2 w-full cursor-row-resize items-center justify-center border-0 bg-transparent hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span className="h-0.5 w-10 rounded-full bg-border" aria-hidden="true" />
        </button>
      )}

      {/* Compact drawer header */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-sidebar px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="shrink-0 text-xs font-semibold text-foreground">
            {t('quickTerminal.title')}
          </span>
          {resolvedCwd && (
            <span
              className="truncate rounded bg-secondary/60 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
              title={resolvedCwd}
            >
              {resolvedCwd}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <QuickCommandsMenu projectId={activeProjectId} terminalPtyId={drawerPtyId} align="end" />

          <button
            type="button"
            onClick={handleToggleMaximize}
            aria-label={
              prefs.maximized ? t('quickTerminal.restoreAria') : t('quickTerminal.maximizeAria')
            }
            title={prefs.maximized ? t('quickTerminal.restore') : t('quickTerminal.maximize')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {prefs.maximized ? (
              <Minimize2 size={13} aria-hidden="true" />
            ) : (
              <Maximize2 size={13} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={handleCollapse}
            aria-label={t('quickTerminal.collapseAria')}
            title={t('quickTerminal.collapse')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={handleCloseAndReset}
            aria-label={t('quickTerminal.closeAria')}
            title={t('quickTerminal.close')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Terminal body */}
      <div className="relative min-h-0 flex-1 bg-background">
        {renderTerminal ? (
          renderTerminal({
            sessionKey,
            cwd: resolvedCwd,
            projectId: activeProjectId ?? undefined,
            isVisible: isOpen,
            onSpawned: (ptyId) => {
              setDrawerPtyId(ptyId)
              setExited(false)
            },
            onExit: () => setExited(true)
          })
        ) : (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                {t('quickTerminal.startingShell')}
              </div>
            }
          >
            <ConnectedTerminal
              key={sessionKey}
              autoSpawn
              spawnOptions={{
                cwd: resolvedCwd,
                projectId: activeProjectId ?? undefined
              }}
              isVisible={isOpen}
              autoFocus={isOpen}
              supportsAgentView={false}
              onRestart={handleRestart}
              onSpawned={(ptyId) => {
                setDrawerPtyId(ptyId)
                setExited(false)
              }}
              onExit={() => setExited(true)}
            />
          </Suspense>
        )}

        {exited && (
          <div className="absolute inset-x-0 bottom-0 flex items-center justify-between border-t border-border bg-card/95 px-3 py-1.5 text-xs">
            <span className="text-muted-foreground">{t('quickTerminal.shellExited')}</span>
            <button
              type="button"
              onClick={handleRestart}
              className="inline-flex h-6 items-center gap-1 rounded bg-secondary px-2 text-2xs font-medium text-foreground hover:bg-secondary/80"
            >
              <RotateCcw size={11} aria-hidden="true" />
              {t('quickTerminal.restart')}
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
