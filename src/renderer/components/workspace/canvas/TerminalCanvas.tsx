import { Columns2, LayoutDashboard } from 'lucide-react'
import { createContext, type ReactNode, useContext, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { logFrontendError } from '@/lib/log-api'
import { clearClosedCanvasMembers, useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import { type CanvasMember, MIN_FRAME_HEIGHT, MIN_FRAME_WIDTH } from '@/types/terminal-canvas'
import type { PaneNode } from '@/types/workspace.types'
import { CanvasViewport } from './CanvasViewport'
import { focusCamera, viewportSize } from './viewport-geometry'
import './TerminalCanvas.css'

const canvas = useTerminalCanvasStore.getState
const CanvasEnabled = createContext(false)

export function useCanvasEnabled() {
  return useContext(CanvasEnabled)
}

export function TerminalLayoutSwitch() {
  const { t } = useTranslation('terminal')
  const mode = useTerminalCanvasStore((s) => (s.scope ? s.mode : null))
  if (!mode) return null
  return (
    <div className="ml-auto flex shrink-0 gap-0.5 rounded-md bg-muted/55 p-0.5">
      {(['split', 'canvas'] as const).map((value) => {
        const Icon = value === 'split' ? Columns2 : LayoutDashboard
        const label = t(`canvas.${value}`)
        return (
          <button
            key={value}
            type="button"
            data-canvas-mode={value}
            aria-pressed={mode === value}
            title={label}
            aria-label={label}
            className="flex h-6 items-center gap-1 rounded px-2 text-2xs text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => canvas().setMode(value)}
          >
            <Icon className="size-3.5" />
            <span className="hidden lg:inline">{label}</span>
          </button>
        )
      })}
    </div>
  )
}

export function activateCanvasTerminal(id: string) {
  const workspace = useWorkspaceStore.getState()
  for (const pane of getAllLeafPanes(workspace.root)) {
    const tab = pane.tabs.find((t) => t.type === 'terminal' && t.terminalId === id)
    if (!tab) continue
    workspace.setActiveTab(pane.id, tab.id)
    const store = useTerminalStore.getState()
    if (store.activeTerminalId !== id) store.selectTerminal(id)
    return
  }
  void logFrontendError({
    level: 'warn',
    source: 'terminal-canvas',
    message: 'activation ignored: missing workspace tab'
  })
}

interface TerminalCanvasProps {
  scope: string | null
  root: PaneNode
  onAdd: (paneId: string) => void
  children: ReactNode
}

/** The same pane tree owns the PTYs in both modes. Only the card shells observe the camera. */
export function TerminalCanvas({ scope, root, onAdd, children }: TerminalCanvasProps) {
  const host = useRef<HTMLDivElement>(null)
  const activePaneId = useWorkspaceStore((s) => s.activePaneId)
  const suspended = useWorkspaceStore((s) => Boolean(s.fullscreenPaneId || s.agentLauncherPaneId))
  const requested = useTerminalCanvasStore(
    (s) => !!scope && scope === s.scope && s.mode === 'canvas'
  )
  const panes = useMemo(() => (root.type === 'leaf' ? [root] : getAllLeafPanes(root)), [root])
  const activePane = panes.find((pane) => pane.id === activePaneId)
  const tab = activePane?.tabs.find((item) => item.id === activePane.activeTabId)
  const activeId = tab?.type === 'terminal' ? tab.terminalId : null
  const slots = useMemo(() => {
    const result = new Map<string, string>()
    for (const pane of panes) {
      for (const item of pane.tabs) {
        if (item.type === 'terminal') result.set(item.terminalId, pane.id)
      }
    }
    return result
  }, [panes])
  // A busy terminal publishes new record objects. Only project, renderer,
  // PTY and durable card identities affect membership. Never retain output.
  const selectMembers = useMemo(() => {
    let previous: CanvasMember[] = []
    return ({ terminals }: ReturnType<typeof useTerminalStore.getState>) => {
      const next: CanvasMember[] = []
      for (const term of terminals) {
        if (!slots.has(term.id)) continue
        const { id, projectId, ptyId } = term
        const canvasId = term.canvasId ?? id
        const last = previous[next.length]
        next.push(
          last?.id === id &&
            last.ptyId === ptyId &&
            last.canvasId === canvasId &&
            last.projectId === projectId
            ? last
            : { id, projectId, ptyId, canvasId }
        )
      }
      if (previous.length !== next.length || next.some((entry, i) => entry !== previous[i]))
        previous = next
      return previous
    }
  }, [slots])
  const members = useTerminalStore(selectMembers)
  // Neither an explicit switch nor a late restore may hide the active editor.
  // A genuinely empty workspace, however, can create its first card here.
  const blocked = suspended || (tab !== undefined && tab.type !== 'terminal')
  const enabled = requested && !blocked && (members.length > 0 || !slots.size)

  useLayoutEffect(() => {
    if (!scope) return
    return () => canvas().disconnect()
  }, [scope])

  useLayoutEffect(() => {
    const element = host.current
    if (!scope || !element) return
    const connectFromSplit = () => {
      const origin = element.getBoundingClientRect()
      const rects = new Map<string, DOMRect>()
      for (const pane of element.querySelectorAll<HTMLElement>('[data-pane-id]')) {
        rects.set(pane.dataset.paneId!, pane.getBoundingClientRect())
      }
      canvas().connect(
        scope,
        members.map((member) => {
          const rect = rects.get(slots.get(member.id)!)
          if (!rect?.width || !rect.height) return member
          return {
            ...member,
            seed: {
              x: rect.left - origin.left,
              y: rect.top - origin.top,
              width: Math.max(MIN_FRAME_WIDTH, rect.width),
              height: Math.max(
                MIN_FRAME_HEIGHT,
                Math.min(rect.height, origin.bottom - rect.top - 56)
              ),
              z: 0
            }
          }
        })
      )
    }
    // Initial scope restore can apply a saved mode asynchronously. Later split
    // edits only need a fresh measurement at the transition itself.
    if (!requested && canvas().scope !== scope) connectFromSplit()
    else canvas().connect(scope, members)
    // Synchronous, before React flattens the split slots. Also covers commands
    // and plugin switches after a sidebar resize, without a permanent observer.
    if (!requested)
      return useTerminalCanvasStore.subscribe((state, previous) => {
        if (state.scope === scope && state.mode === 'canvas' && previous.mode === 'split')
          connectFromSplit()
      })
  }, [scope, requested, members, slots])

  const previous = useRef({ scope, enabled, activeId, tabId: tab?.id, slots })
  useLayoutEffect(() => {
    const last = previous.current
    previous.current = { scope, enabled, activeId, tabId: tab?.id, slots }
    // An empty terminal *store* can just mean a restore is in flight. Only a
    // change to the actual workspace tree can confirm the last tab went away.
    const closedLast = last.scope === scope && last.slots.size > 0 && slots.size === 0
    if (scope && closedLast) clearClosedCanvasMembers(scope)
    if (!requested) return
    const activatedNonTerminal = !activeId && last.tabId !== tab?.id
    if (blocked || (last.enabled && (activatedNonTerminal || closedLast))) {
      canvas().setMode('split')
      return
    }
    if (!enabled || !activeId || !host.current) return
    const { frames, camera, raise, setCamera } = canvas()
    const frame = frames[activeId]
    if (!frame) return
    if (!last.enabled || last.activeId !== activeId) raise(activeId)
    // A newly opened or keyboard-selected tab may be outside the current view.
    if (last.enabled && last.activeId !== activeId) {
      const size = viewportSize(host.current)
      const x = camera.x + frame.x * camera.zoom
      const y = camera.y + frame.y * camera.zoom
      const outOfView =
        x + frame.width * camera.zoom <= 0 || x >= size.width || y < 0 || y >= size.height
      if (!last.slots.has(activeId) || (camera.zoom === 1 && outOfView)) {
        setCamera(focusCamera(frame, size))
      }
    }
  }, [scope, requested, enabled, blocked, activeId, tab?.id, slots])

  return (
    <div ref={host} className="h-full w-full">
      <CanvasEnabled.Provider value={enabled}>
        <CanvasViewport
          enabled={enabled}
          activeId={activeId}
          onActivate={activateCanvasTerminal}
          onAdd={() => onAdd(activePaneId)}
        >
          {children}
        </CanvasViewport>
      </CanvasEnabled.Provider>
    </div>
  )
}
