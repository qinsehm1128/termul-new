import { Columns2, LayoutDashboard } from 'lucide-react'
import {
  createContext,
  lazy,
  type ReactNode,
  Suspense,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef
} from 'react'
import { useTranslation } from 'react-i18next'
import { shallow } from 'zustand/shallow'
import { logFrontendError } from '@/lib/log-api'
import { isTerminalRunning } from '@/lib/terminal-board'
import { clearClosedCanvasMembers, useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceManifestSyncStore } from '@/stores/workspace-manifest-sync-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import type { SpatialMember } from '@/types/spatial-canvas'
import { type CanvasMember, MIN_FRAME_HEIGHT, MIN_FRAME_WIDTH } from '@/types/terminal-canvas'
import type { PaneNode } from '@/types/workspace.types'
import { CanvasViewport } from './CanvasViewport'
import { SpatialContext, SpatialProjectActivationContext } from './SpatialContext'
import {
  isSpatialTerminal,
  type SpatialHostConfig,
  spatialId,
  useSpatialMembers
} from './spatial-host'
import { TerminalCanvasCard } from './TerminalCanvasCard'
import { focusCamera, viewportSize } from './viewport-geometry'
import './TerminalCanvas.css'

const canvas = useTerminalCanvasStore.getState
const CanvasEnabled = createContext(false)
const MAX_SEED_SIZE = 4096

/**
 * Pane-sized card frames for the global canvas. A member whose pane is mounted
 * keeps the size it has in the split layout; any other member falls back to the
 * canvas viewport, so a fresh or restored card is never a fraction of the
 * terminal it hosts. Existing frames are never rewritten from a seed.
 */
export function withPaneSeeds(
  element: HTMLElement | null,
  global: boolean,
  slots: Map<string, string>,
  members: SpatialMember[]
): SpatialMember[] {
  if (!global || !element || !members.length) return members
  const origin = element.getBoundingClientRect()
  const measured = new Map<string, { width: number; height: number }>()
  for (const pane of element.querySelectorAll<HTMLElement>('[data-pane-id]')) {
    const rect = pane.getBoundingClientRect()
    if (!rect.width || !rect.height) continue
    measured.set(pane.dataset.paneId!, {
      width: Math.max(MIN_FRAME_WIDTH, Math.round(rect.width)),
      height: Math.max(
        MIN_FRAME_HEIGHT,
        Math.round(Math.min(rect.height, origin.bottom - rect.top - 56))
      )
    })
  }
  const size = viewportSize(element)
  const fallback =
    size.width && size.height
      ? {
          width: Math.min(MAX_SEED_SIZE, Math.max(MIN_FRAME_WIDTH, Math.round(size.width))),
          height: Math.min(MAX_SEED_SIZE, Math.max(MIN_FRAME_HEIGHT, Math.round(size.height)))
        }
      : undefined
  return members.map((member) => {
    if (member.seed) return member
    const seed = measured.get(slots.get(member.id) ?? '') ?? fallback
    if (!seed) return member
    return { ...member, seed: { x: 0, y: 0, width: seed.width, height: seed.height, z: 0 } }
  })
}

const ConnectedTerminal = lazy(() =>
  import('@/components/terminal/ConnectedTerminal').then((m) => ({ default: m.ConnectedTerminal }))
)

/** Only a live PTY not represented by a split slot can have a preview here. */
function ProjectPreview({
  id,
  onClose
}: {
  id: string
  onClose?: SpatialHostConfig['onCloseTerminal']
}) {
  const terminal = useTerminalStore((s) => s.terminals.find((item) => item.id === id))
  if (!terminal?.ptyId || !isSpatialTerminal(terminal) || !isTerminalRunning(terminal)) return null
  return (
    <TerminalCanvasCard
      {...{ spatial: true }}
      terminal={terminal}
      active={false}
      visible={false}
      closing={!onClose}
      onClose={() => onClose?.(id, `term-${id}`)}
    >
      {() => (
        <Suspense fallback={null}>
          <ConnectedTerminal
            terminalId={terminal.ptyId}
            storeTerminalId={id}
            autoSpawn={false}
            autoFocus={false}
            isVisible={false}
            canvasPreview
            className="h-full w-full"
          />
        </Suspense>
      )}
    </TerminalCanvasCard>
  )
}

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
  spatial?: SpatialHostConfig
  children: ReactNode
}

/** The same pane tree owns the PTYs in both modes. Only the card shells observe the camera. */
export function TerminalCanvas({ scope, root, onAdd, spatial, children }: TerminalCanvasProps) {
  const global = !!spatial
  const restoring = useWorkspaceManifestSyncStore((s) =>
    Boolean(
      global &&
        scope &&
        (spatial?.restoring ??
          (s.manifestRestoreInProgressByProject[scope] ||
            (s.restoredWorkspaceScope !== null && s.restoredWorkspaceScope !== scope)))
    )
  )
  const host = useRef<HTMLDivElement>(null)
  const activePaneId = useWorkspaceStore((s) => s.activePaneId)
  const suspended = useWorkspaceStore((s) => Boolean(s.fullscreenPaneId || s.agentLauncherPaneId))
  const requested = useTerminalCanvasStore(
    (s) => !!scope && (global ? !!s.scope : scope === s.scope) && s.mode === 'canvas'
  )
  const panes = useMemo(() => (root.type === 'leaf' ? [root] : getAllLeafPanes(root)), [root])
  const activePane = panes.find((pane) => pane.id === activePaneId)
  const tab = activePane?.tabs.find((item) => item.id === activePane.activeTabId)
  const activeId = tab && (global || tab.type === 'terminal') ? spatialId(tab) : null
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
    let previous: (CanvasMember & { kind?: SpatialMember['kind'] })[] = []
    return ({ terminals }: ReturnType<typeof useTerminalStore.getState>) => {
      const next: typeof previous = []
      // Reserve pane PTYs first, even when a stale alias precedes them in the store.
      const occupied = new Set<string>()
      if (global)
        for (const item of terminals) {
          if (item.ptyId && slots.has(item.id)) occupied.add(item.ptyId)
        }
      for (const term of terminals) {
        const { id, projectId, ptyId } = term
        if (global && !isSpatialTerminal(term)) continue
        if (!slots.has(id)) {
          if (!global || !ptyId || !isTerminalRunning(term) || occupied.has(ptyId)) continue
          occupied.add(ptyId)
        }
        const kind = global ? (term.kind === 'agent' ? 'agent' : 'terminal') : undefined
        const canvasId = term.canvasId ?? id
        const last = previous[next.length]
        next.push(
          last?.id === id &&
            last.ptyId === ptyId &&
            last.kind === kind &&
            last.canvasId === canvasId &&
            last.projectId === projectId
            ? last
            : { id, projectId, ptyId, canvasId, ...(kind && { kind }) }
        )
      }
      if (previous.length !== next.length || next.some((entry, i) => entry !== previous[i]))
        previous = next
      return previous
    }
  }, [slots, global])
  const members = useTerminalStore(selectMembers)
  const snapshot = useSpatialMembers(scope, spatial, panes, members, restoring)
  // Inline adapters can change identity with every project or camera update.
  // Only leaving the spatial workspace is a real disconnect.
  const connection = useRef(spatial)
  useLayoutEffect(() => {
    connection.current = spatial
  }, [spatial])
  const localScope = global ? null : scope
  const connected = global && !!scope
  const lastConnection = useRef<typeof snapshot>(null)
  useLayoutEffect(() => {
    if (!connected) return
    return () => {
      lastConnection.current = null
      connection.current?.disconnect()
    }
  }, [connected])
  useLayoutEffect(() => {
    if (!snapshot || !scope) return
    const last = lastConnection.current
    // A parent that maps project descriptors inline must not feed its own
    // layout notifications back into connect indefinitely.
    if (
      last &&
      last.scope === scope &&
      last.projects.length === snapshot.projects.length &&
      last.members.length === snapshot.members.length &&
      snapshot.projects.every((project, i) => shallow(project, last.projects[i])) &&
      snapshot.members.every((member, i) => shallow(member, last.members[i]))
    )
      return
    lastConnection.current = snapshot
    connection.current?.connect(
      scope,
      snapshot.projects,
      withPaneSeeds(host.current, global, slots, snapshot.members)
    )
  }, [scope, snapshot, global, slots])
  // Neither an explicit switch nor a late restore may hide the active editor.
  // A genuinely empty workspace, however, can create its first card here.
  const blocked = suspended || (tab !== undefined && tab.type !== 'terminal')
  const enabled =
    requested &&
    (global ? !suspended && !restoring : !blocked && (members.length > 0 || !slots.size))

  useLayoutEffect(() => {
    if (!localScope) return
    return () => canvas().disconnect()
  }, [localScope])

  useLayoutEffect(() => {
    const element = host.current
    if (global || !scope || !element) return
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
  }, [global, scope, requested, members, slots])

  const knownCards = useRef<Set<string>>(new Set())
  const previous = useRef({ scope, enabled, activeId, tabId: tab?.id, slots })
  useLayoutEffect(() => {
    const last = previous.current
    previous.current = { scope, enabled, activeId, tabId: tab?.id, slots }
    if (global) {
      if (!enabled || !activeId || !host.current) return
      const { camera, frames, raise, setCamera } = canvas()
      const frame = frames[activeId]
      if (!frame || (last.enabled && last.activeId === activeId && last.scope === scope)) return
      raise(activeId)
      const known = knownCards.current
      // The frames present when the canvas first enables already match the
      // restored camera; only cards that appear later count as newly opened.
      if (!last.enabled) {
        for (const id of Object.keys(frames)) known.add(id)
        return
      }
      const opened = !known.has(activeId)
      for (const id of Object.keys(frames)) known.add(id)
      const size = viewportSize(host.current)
      if (!size.width) return
      const { zoom } = camera
      const center = {
        zoom,
        x: Math.max(0, (size.width - frame.width * zoom) / 2) - frame.x * zoom,
        y: Math.max(0, (size.height - frame.height * zoom) / 2) - frame.y * zoom
      }
      // A card that just opened (file, browser, git, …) is brought into view and
      // focused; selecting an existing card only reframes it when it is off screen.
      if (opened) {
        setCamera(center)
        return
      }
      const x = camera.x + frame.x * zoom
      const y = camera.y + frame.y * zoom
      if (
        x + frame.width * zoom <= 0 ||
        x >= size.width ||
        y + frame.height * zoom <= 0 ||
        y >= size.height
      ) {
        setCamera(center)
      }
      return
    }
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
  }, [global, scope, requested, enabled, blocked, activeId, tab?.id, slots])

  // Never insert a destination tab into the outgoing project's persisted tree.
  const pending = useRef<{ origin: string | null; target: SpatialMember } | null>(null)
  useLayoutEffect(() => {
    const request = pending.current
    if (!request || restoring) return
    // Re-renders of the source tree are not completion of the switch.
    if (enabled && request.origin === scope) return
    pending.current = null
    const pick = request.target
    if (
      !enabled ||
      pick.projectId !== scope ||
      !snapshot?.members.some((m) => m.id === pick.id && m.projectId === scope)
    )
      return
    if (!slots.has(pick.id))
      useWorkspaceStore.getState().ensureTerminalTab(pick.id, undefined, true)
    activateCanvasTerminal(pick.id)
  }, [scope, snapshot, restoring, slots, enabled])

  function activate(id: string) {
    if (!spatial || !enabled) return
    const member = snapshot?.members.find((entry) => entry.id === id)
    if (!member) return
    pending.current = null
    const workspace = useWorkspaceStore.getState()
    if (member.kind === 'terminal' || member.kind === 'agent') {
      const term = useTerminalStore.getState().terminals.find((entry) => entry.id === id)
      if (!term || !isSpatialTerminal(term) || term.projectId !== member.projectId) {
        void logFrontendError({
          level: 'warn',
          source: 'terminal-canvas',
          message: 'activation ignored: project terminal is no longer available'
        })
        return
      }
      if (member.projectId !== scope) pending.current = { origin: scope, target: member }
      if (slots.has(id)) activateCanvasTerminal(id)
      else if (member.projectId === scope) {
        workspace.ensureTerminalTab(id, undefined, true)
        activateCanvasTerminal(id)
      } else useTerminalStore.getState().selectTerminal(id)
    } else {
      for (const pane of panes) {
        const item = pane.tabs.find((entry) => spatialId(entry) === id)
        if (!item) continue
        if (item.type === 'agent-chat') {
          // setActiveTab also routes to /c/. Keep this conversation in its card.
          workspace.setActivePane(pane.id)
          workspace.addTabToPane(pane.id, item)
        } else workspace.setActiveTab(pane.id, item.id)
        break
      }
    }
    if (scope !== member.projectId) spatial.onActivate(member.projectId)
  }
  const activateCard = spatial ? activate : activateCanvasTerminal
  const tools = spatial && {
    spatial: true,
    onArrange: spatial.onArrange,
    projectBounds: spatial.projectBounds
  }
  return (
    <div
      ref={host}
      className={restoring ? 'invisible h-full w-full pointer-events-none' : 'h-full w-full'}
      aria-busy={restoring || undefined}
    >
      <CanvasEnabled.Provider value={enabled}>
        <SpatialContext.Provider value={global}>
          <SpatialProjectActivationContext.Provider value={spatial?.onActivate ?? null}>
            <CanvasViewport
              {...tools}
              enabled={enabled}
              activeId={activeId}
              onActivate={activateCard}
              onAdd={() =>
                spatial && scope ? spatial.onCreate(scope, 'terminal') : onAdd(activePaneId)
              }
            >
              {enabled && spatial?.renderProjects()}
              {children}
              {enabled &&
                spatial &&
                members.map(
                  ({ id }) =>
                    !slots.has(id) && (
                      <ProjectPreview key={id} id={id} onClose={spatial.onCloseTerminal} />
                    )
                )}
            </CanvasViewport>
          </SpatialProjectActivationContext.Provider>
        </SpatialContext.Provider>
      </CanvasEnabled.Provider>
    </div>
  )
}
