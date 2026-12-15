import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import i18n from 'i18next'
import { useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { initReactI18next } from 'react-i18next'
import { TerminalCanvas, TerminalLayoutSwitch } from '@/components/workspace/canvas/TerminalCanvas'
import { TerminalCanvasCard } from '@/components/workspace/canvas/TerminalCanvasCard'
import terminal from '@/locales/en/terminal.json'
import { useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { count, io, root, terminals } from './fixture'
import { assert, frame, type Listeners, queueWheel, resources } from './probes'

const state = useTerminalCanvasStore.getState
const live = new Map<string, Terminal>()
const metrics = { mounts: 0, disposals: 0, parsed: 0, renders: 0 }
function Output({ id }: { id: string }) {
  const host = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const term = new Terminal({ cols: 24, rows: 6, fontSize: 11, scrollback: 64 })
    term.open(host.current!)
    term.onRender(() => metrics.renders++)
    live.set(id, term)
    metrics.mounts++
    return () => {
      term.dispose()
      metrics.disposals++
      live.delete(id)
    }
  }, [id])
  return <div ref={host} data-output={id} />
}

function Workspace() {
  return (
    <div className="flex h-full flex-col">
      <TerminalLayoutSwitch />
      <div className="min-h-0 flex-1">
        <TerminalCanvas scope="fixture" root={root} onAdd={() => {}}>
          <div
            data-canvas-shell=""
            className="grid h-full"
            style={{
              gridTemplateColumns: `repeat(${innerWidth <= 640 ? 2 : count === 32 ? 8 : 4}, minmax(0,1fr))`,
              gridAutoRows: '1fr'
            }}
          >
            {terminals.map((item, i) => (
              <div
                key={item.id}
                data-canvas-shell=""
                data-pane-id={item.id}
                className="relative min-h-0 overflow-hidden"
              >
                <TerminalCanvasCard
                  terminal={item}
                  visible
                  active={i === 0}
                  closing={false}
                  onClose={() => {}}
                >
                  {() => <Output id={item.id} />}
                </TerminalCanvasCard>
              </div>
            ))}
          </div>
        </TerminalCanvas>
      </div>
    </div>
  )
}

function one(selector: string) {
  const node = document.querySelector<HTMLElement>(selector)
  assert(node, `missing ${selector}`)
  return node
}
function click(selector: string) {
  flushSync(() => one(selector).click())
}
function tool(label: string) {
  click(`[role="toolbar"] [aria-label="${label}"]`)
}
const mode = (value: string) => click(`[data-canvas-mode="${value}"]`)

// Deterministic, backpressured stream: every terminal gets one numbered ANSI
// line at each zoom step and in split, even when hidden by an overview.
async function output(sequence: number) {
  await Promise.all(
    [...live].map(
      ([id, term]) =>
        new Promise<void>((resolve) => {
          term.write(`\x1b[36m${id}\x1b[0m line ${sequence}\r\n`, () => {
            metrics.parsed++
            resolve()
          })
        })
    )
  )
  await frame()
}
function checkText(sequence: number) {
  for (const [id, term] of live) {
    const text = `${id} line ${sequence}`
    const buffer = term.buffer.active
    const line = buffer.getLine(buffer.baseY + buffer.cursorY - 1)
    assert(line?.translateToString(true) === text, `bad buffer: ${text}`)
    assert(
      term.element
        ?.querySelector('.xterm-rows')
        ?.textContent?.replaceAll('\xa0', ' ')
        .includes(text),
      `not rendered: ${text}`
    )
  }
}

async function run(listeners: Listeners, rounds: number) {
  await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { terminal } } })
  const react = createRoot(one('#root'))
  const baseline = resources(listeners)
  flushSync(() => react.render(<Workspace />))
  const viewport = one('[data-canvas-viewport]')
  const snapshot = () => resources(listeners, viewport)
  await output(0)
  await frame()
  checkText(0)
  const originals = [...live].map(([id, term]) => ({
    id,
    element: term.element,
    body: term.element?.closest('[data-canvas-body]')
  }))
  const split = snapshot()
  assert(split.intersection >= count && !split.pending, `split ${JSON.stringify(split)}`)
  function checkDOM(canvas: boolean) {
    assert(
      viewport === one('[data-canvas-viewport]') &&
        viewport.hasAttribute('data-canvas-enabled') === canvas,
      'viewport replaced or wrong mode'
    )
    assert(
      document.querySelectorAll('[data-canvas-id]').length === (canvas ? count : 0),
      'wrong card count'
    )
    assert(
      metrics.mounts === count &&
        live.size === count &&
        document.querySelectorAll('.xterm').length === count,
      'xterm count changed'
    )
    for (const { id, element, body } of originals) {
      assert(
        element?.isConnected && element === live.get(id)?.element && body?.contains(element),
        `${id} replaced`
      )
      if (canvas)
        assert(
          body.closest<HTMLElement>('[data-canvas-id]')?.dataset.canvasId === id,
          `wrong card ${id}`
        )
    }
  }
  checkDOM(false)
  const times: number[] = []
  let canvasResources: ReturnType<typeof snapshot> | undefined
  for (let n = 1; n <= rounds; n++) {
    const start = performance.now()
    mode('canvas')
    checkDOM(true)
    const active = snapshot()
    canvasResources ??= active
    assert(
      active.viewport > split.viewport &&
        active.window > split.window &&
        active.resize === split.resize + Number(innerWidth > 640) &&
        JSON.stringify(active) === JSON.stringify(canvasResources),
      `round ${n} canvas: ${JSON.stringify(active)}`
    )
    queueWheel(viewport, -20)
    await output(3 * n - 2)
    assert(state().camera.zoom > 1 && one('[data-canvas-body]').inert, `round ${n}: zoom in`)
    queueWheel(viewport, 40)
    await output(3 * n - 1)
    assert(state().camera.zoom < 1 && one('[data-canvas-body]').inert, `round ${n}: zoom out`)
    tool(terminal.canvas.resetZoom)
    assert(
      state().camera.zoom === 1 && !one('[data-canvas-body]').inert,
      'native zoom not restored'
    )
    const cancelled = queueWheel(viewport, 15)
    mode('split')
    cancelled()
    checkDOM(false)
    await output(3 * n)
    // A newly intersecting xterm can queue a follow-up redraw.
    await frame()
    await frame()
    const current = snapshot()
    assert(
      state().camera.zoom === 1 && JSON.stringify(current) === JSON.stringify(split),
      `round ${n} split: ${JSON.stringify(current)} expected ${JSON.stringify(split)}`
    )
    times.push(performance.now() - start)
  }
  await frame()
  checkText(3 * rounds)
  assert(
    metrics.parsed === count * (3 * rounds + 1) && metrics.renders >= count * 2,
    'insufficient output'
  )
  times.sort((a, b) => a - b)
  Object.assign(window, {
    overview: async () => {
      mode('canvas')
      tool(terminal.canvas.arrange)
      await frame()
      await frame()
      checkDOM(true)
      const cards = [...document.querySelectorAll<HTMLElement>('[data-canvas-id]')].map((card) => {
        const { x, y, width, height } = card.getBoundingClientRect()
        assert(
          getComputedStyle(card).position === 'absolute' &&
            width > 0 &&
            height > 0 &&
            x < innerWidth &&
            y < innerHeight &&
            x + width > 0 &&
            y + height > 0,
          'card outside overview or CSS missing'
        )
        return { x, y, width, height }
      })
      const bar = one('[role="toolbar"]')
      const rect = bar.getBoundingClientRect()
      assert(
        rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
        'toolbar outside screen'
      )
      return {
        cards,
        zoom: state().camera.zoom,
        toolbar: { width: rect.width, scrollWidth: bar.scrollWidth }
      }
    },
    teardown: async () => {
      const cancelled = queueWheel(viewport, 15)
      react.unmount()
      cancelled()
      await frame()
      await frame()
      const after = snapshot()
      assert(
        !state().scope &&
          !Object.keys(state().frames).length &&
          !live.size &&
          metrics.disposals === count &&
          !one('#root').childElementCount &&
          !viewport.isConnected,
        'incomplete unmount'
      )
      assert(io.reads === 1 && io.writes > 0, 'unexpected store lifecycle')
      assert(
        JSON.stringify(after) === JSON.stringify(baseline),
        `unmount ${JSON.stringify(after)} baseline ${JSON.stringify(baseline)}`
      )
      return { after, io, ...metrics }
    }
  })
  return {
    count,
    rounds: times.length,
    baseline,
    split,
    canvasResources,
    cycleMs: {
      median: times[Math.floor(rounds / 2)],
      p95: times[Math.ceil(rounds * 0.95) - 1],
      max: times.at(-1)
    }
  }
}
Object.assign(window, { run })

/** Control: plain React + xterm, no canvas host, card, viewport or store. */
async function control() {
  const host = document.createElement('div')
  one('#root').appendChild(host)
  const ref = { cards: [] as WeakRef<Element>[] }
  const react = createRoot(host)
  const tree = (
    <>
      {terminals.map((item) => (
        <div key={item.id} data-control-card="">
          <Output id={`control-${item.id}`} />
        </div>
      ))}
    </>
  )
  await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { terminal } } })
  flushSync(() => react.render(tree))
  for (const node of host.querySelectorAll('[data-control-card]')) ref.cards.push(new WeakRef(node))
  const parsedBefore = metrics.parsed
  await output(0)
  checkText(0)
  const rendered = metrics.parsed - parsedBefore
  flushSync(() => react.unmount())
  await frame()
  await frame()
  Object.assign(window, {
    controlAlive: () => ref.cards.filter((card) => card.deref()).length
  })
  return {
    tracked: ref.cards.length,
    rendered,
    disposed: live.size === 0
  }
}
Object.assign(window, { control })
