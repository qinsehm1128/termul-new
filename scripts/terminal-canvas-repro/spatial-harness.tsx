import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import i18n from 'i18next'
import { useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { initReactI18next } from 'react-i18next'
import { CanvasViewport } from '@/components/workspace/canvas/CanvasViewport'
import { ProjectFrames } from '@/components/workspace/canvas/ProjectFrames'
import { attachCanvasCoordinates } from '@/components/workspace/canvas/spatial-input'
import '@/components/workspace/canvas/TerminalCanvas.css'
import { TerminalCanvasCard } from '@/components/workspace/canvas/TerminalCanvasCard'
import terminal from '@/locales/en/terminal.json'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import type { ProjectFramesProps, SpatialLayout, SpatialPoint } from '@/types/spatial-canvas'
import { assert, frame, type Listeners, queueWheel, resources } from './probes'

const state = useTerminalCanvasStore.getState
const projects = [
  { id: 'a', name: 'Atlas', color: 'blue' },
  { id: 'b', name: 'Beacon', color: 'green' }
]
const layout: SpatialLayout = {
  projects: {
    a: { x: 0, y: 0, width: 576, height: 336 },
    b: { x: 640, y: 0, width: 576, height: 336 }
  },
  owners: { atlas: 'a', beacon: 'b' }
}
const moves: { projectId: string; delta: SpatialPoint }[] = []
const creates: { projectId: string; action: string }[] = []
const live = new Map<string, { term: Terminal; detach: () => void }>()
const metrics = { mounts: 0, disposals: 0, renders: 0, parsed: 0 }
const fileText = 'export const project = "Beacon"'
const reports: string[] = []

function Output({ id }: { id: string }) {
  const host = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const term = new Terminal({
      cols: 48,
      rows: 10,
      fontSize: 16,
      scrollback: 32,
      cursorBlink: false
    })
    term.open(host.current!)
    const entry = { term, detach: attachCanvasCoordinates(term) }
    live.set(id, entry)
    metrics.mounts++
    term.onRender(() => metrics.renders++)
    term.onData((data) => reports.push(id + data))
    term.write('\x1b[?1000h\x1b[?1006h')
    return () => {
      entry.detach()
      term.dispose()
      live.delete(id)
      metrics.disposals++
    }
  }, [id])
  return <div ref={host} />
}

// Simulate ownership, placement and the file editor, not the camera or gestures.
function Workspace() {
  const [active, setActive] = useState('atlas')
  const [project, setProject] = useState('a')
  const [bounds, setBounds] = useState(layout.projects)
  function activate(id: string) {
    setActive(id)
    setProject(layout.owners[id])
  }
  const move: ProjectFramesProps['onMove'] = (projectId, delta) => {
    moves.push({ projectId, delta })
    const translate = (rect: SpatialPoint) => ({ x: rect.x + delta.x, y: rect.y + delta.y })
    const current = bounds[projectId]
    setBounds({ ...bounds, [projectId]: { ...current, ...translate(current) } })
    state().updateFrames(
      Object.fromEntries(
        Object.entries(state().frames)
          .filter(([id]) => layout.owners[id] === projectId)
          .map(([id, rect]) => [id, translate(rect)])
      )
    )
  }
  const create: ProjectFramesProps['onCreate'] = (projectId, action) => {
    creates.push({ projectId, action })
    const id = action === 'file' ? 'index.ts' : 'shell'
    const rect = bounds[projectId]
    layout.owners[id] = projectId
    setBounds({ ...bounds, [projectId]: { ...rect, height: 608 } })
    useTerminalCanvasStore.setState({
      frames: {
        ...state().frames,
        [id]: { x: rect.x + 24, y: rect.y + 336, width: 528, height: 248, z: 4 }
      }
    })
    activate(id)
  }
  return (
    <CanvasViewport
      enabled
      spatial
      activeId={active}
      onActivate={activate}
      onAdd={() => {}}
      projectBounds={bounds}
    >
      <ProjectFrames
        projects={projects}
        activeProjectId={project}
        layout={{ projects: bounds, owners: layout.owners }}
        onActivate={setProject}
        onCreate={create}
        onMove={move}
        onArrange={() => {}}
        onFocus={() => {}}
        onOpenProject={() => {}}
      />
      {Object.entries(layout.owners).map(([id, projectId]) => (
        <TerminalCanvasCard
          key={id}
          spatial
          visible
          active={id === active}
          closing={false}
          onClose={() => {}}
          terminal={{ id, projectId, name: id, shell: 'fixture', ptyId: `fixture-${id}` }}
        >
          {() =>
            id === 'index.ts' ? (
              <pre
                data-file=""
                style={{ color: 'cyan', background: '#111', height: '100%', fontSize: 20 }}
              >
                {fileText}
              </pre>
            ) : (
              <Output id={id} />
            )
          }
        </TerminalCanvasCard>
      ))}
    </CanvasViewport>
  )
}

function one(selector: string) {
  const element = document.querySelector<HTMLElement>(selector)
  assert(element, `missing ${selector}`)
  return element
}
const card = (id: string) => `[data-canvas-id="${id}"]`
const project = (id: string) => `[data-spatial-project="${id}"]`
const labels = terminal.canvas
async function settle() {
  await frame()
  await frame()
}

async function point(target: string) {
  await settle()
  const selectors: Record<string, string> = {
    drag: `${project('b')} [aria-pressed]`,
    add: `${project('a')} [aria-label="${labels.projectTerminal}"]`,
    menu: `${project('b')} [aria-label="${labels.projectMore}"]`,
    reset: `[role=toolbar] [aria-label="${labels.resetZoom}"]`
  }
  const element =
    target === 'file'
      ? [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(
          (node) => node.textContent === labels.projectFile
        )
      : one(selectors[target] ?? `${card(target)} [data-canvas-focus]`)
  assert(element, `missing ${target}`)
  const rect = element.getBoundingClientRect()
  const x = Math.round(rect.left + rect.width / 2)
  const y = Math.round(rect.top + rect.height / 2)
  assert(element.contains(document.elementFromPoint(x, y)), `obscured ${target} ${x},${y}`)
  return { x, y }
}

function checkActive(id: string) {
  const body = one(`${card(id)} [data-canvas-body]`)
  assert(
    !body.inert && !document.querySelector(`${card(id)} [data-canvas-focus]`),
    `inactive ${id}`
  )
  assert(
    document.querySelectorAll('[data-canvas-body]:not([inert])').length === 1,
    'multiple active bodies'
  )
  return state().camera
}

async function output(n: number) {
  await Promise.all(
    [...live].map(
      ([id, { term }]) =>
        new Promise<void>((done) => {
          term.write(`\x1b[H\x1b[38;2;0;255;255m${id} build sequence ${n} complete\x1b[0m`, () => {
            metrics.parsed++
            done()
          })
        })
    )
  )
  await settle()
  const regions = []
  for (const [id, owner] of Object.entries(layout.owners)) {
    const term = live.get(id)?.term
    const content = one(`${card(id)} ${term ? '.xterm-rows' : '[data-file]'}`)
    const expected = term ? `${id} build sequence ${n} complete` : fileText
    if (term)
      assert(term.buffer.active.getLine(0)?.translateToString(true) === expected, `buffer ${id}`)
    const outer = one(project(owner)).getBoundingClientRect()
    const rect = one(card(id)).getBoundingClientRect()
    const { x, y, width, height } = content.getBoundingClientRect()
    assert(
      Math.abs(rect.width - state().frames[id].width * 0.25) < 0.01 &&
        Math.abs(rect.height - state().frames[id].height * 0.25) < 0.01 &&
        rect.left >= outer.left &&
        rect.top >= outer.top &&
        rect.right <= outer.right &&
        rect.bottom <= outer.bottom,
      `incorrect scale or outside ${owner}: ${id}`
    )
    assert(
      width > 0 &&
        height > 0 &&
        x >= 0 &&
        y >= 0 &&
        x + width <= innerWidth &&
        y + height <= innerHeight &&
        content.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
          contentVisibilityAuto: true
        }) &&
        content.textContent?.replaceAll('\xa0', ' ').includes(expected),
      `invisible ${expected}: ${x},${y} ${width}x${height}`
    )
    regions.push({ id, x, y, width, height, expected })
  }
  return regions
}

// Count cyan glyph pixels only inside body rectangles, never titles or rings.
async function paint(data: string) {
  const image = new Image()
  image.src = `data:image/png;base64,${data}`
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.width
  canvas.height = image.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(image, 0, 0)
  return Object.keys(layout.owners).map((id) => {
    const { x, y, width } = one(
      `${card(id)} ${live.has(id) ? '.xterm-rows' : '[data-file]'}`
    ).getBoundingClientRect()
    const pixels = ctx.getImageData(Math.ceil(x), Math.ceil(y), Math.floor(width) - 1, 8).data
    let ink = 0
    for (let i = 0; i < pixels.length; i += 4) {
      if (Math.min(pixels[i + 1], pixels[i + 2]) > pixels[i] + 35) ink++
    }
    assert(ink > 12, `no painted text ${id}: ${ink}`)
    return { id, ink }
  })
}

async function run(listeners: Listeners) {
  await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { terminal } } })
  const react = createRoot(one('#root'))
  const baseline = resources(listeners)
  useTerminalCanvasStore.setState({
    mode: 'canvas',
    frames: {
      atlas: { x: 24, y: 64, width: 528, height: 248, z: 1 },
      beacon: { x: 664, y: 64, width: 528, height: 248, z: 2 }
    }
  })
  flushSync(() => react.render(<Workspace />))
  const viewport = one('[data-canvas-viewport]')
  const snapshot = () => resources(listeners, viewport)
  const origin = { x: innerWidth > 640 ? 120 : 24, y: 96 }
  state().setCamera({ ...origin, zoom: 1 })
  await settle()
  const zoom = async (value: number) => {
    queueWheel(viewport, Math.log(state().camera.zoom / value) * 100)
    await settle()
    assert(Math.abs(state().camera.zoom - value) < 1e-6, `wheel ${value}: ${state().camera.zoom}`)
  }
  await zoom(0.25)
  await output(0)
  Object.assign(window, {
    stress: async (rounds: number) => {
      const mounted = snapshot()
      assert(
        mounted.intersection >= 3 && mounted.viewport > 0 && mounted.pending === 0,
        `missing observers ${JSON.stringify(mounted)}`
      )
      const start = performance.now()
      let regions: Awaited<ReturnType<typeof output>> = []
      for (let n = 1; n <= rounds; n++) {
        await zoom(1)
        await zoom(0.25)
        regions = await output(n)
        assert(metrics.mounts === 3 && live.size === 3 && !metrics.disposals, 'xterm churn')
        const current = snapshot()
        assert(
          JSON.stringify(mounted) === JSON.stringify(current),
          `resources ${JSON.stringify({ mounted, current })}`
        )
      }
      return { rounds, ms: performance.now() - start, mounted, regions, creates, moves, ...metrics }
    },
    cell: async (value: number, mode: string, col: number, row: number) => {
      const entry = live.get('atlas')!
      if (mode === 'detach') entry.detach()
      if (mode === 'reattach') entry.detach = attachCanvasCoordinates(entry.term)
      if (mode !== 'reset') await zoom(value)
      await settle()
      const camera = checkActive('atlas')
      assert(Math.abs(camera.zoom - value) < 1e-6, `unexpected zoom ${camera.zoom}`)
      const rect = one(`${card('atlas')} .xterm-screen`).getBoundingClientRect()
      const x = Math.round(rect.x + (rect.width * (col - 0.5)) / entry.term.cols)
      const y = Math.round(rect.y + (rect.height * (row - 0.5)) / entry.term.rows)
      assert(entry.term.element?.contains(document.elementFromPoint(x, y)), 'missed xterm screen')
      reports.length = 0
      return { x, y, camera }
    },
    teardown: async () => {
      const cancelled = queueWheel(viewport, 15)
      react.unmount()
      cancelled()
      state().disconnect()
      await settle()
      const after = snapshot()
      assert(
        !live.size &&
          !one('#root').childElementCount &&
          !viewport.isConnected &&
          metrics.disposals === 3,
        'unmount'
      )
      assert(
        JSON.stringify(after) === JSON.stringify(baseline),
        `cleanup ${JSON.stringify({ baseline, after })}`
      )
      return { baseline, after, ...metrics }
    }
  })
  return { start: state().camera, baseline }
}
Object.assign(window, { run, point, checkActive, reports, paint, settle })
