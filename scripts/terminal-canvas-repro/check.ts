/**
 * bun scripts/terminal-canvas-repro/check.ts (macOS)
 * No app server or user browser. Each case runs in a fresh page of a private
 * headless Chrome, with the production React build, renderer CSS and DOM xterm.
 * Artifacts go under QIN_CODE_SCRATCH_DIR when set, else the system temp dir.
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import tailwind from '@tailwindcss/postcss'
import postcss from 'postcss'
import { chrome } from './chrome'

const work = mkdtempSync(
  path.join(process.env.QIN_CODE_SCRATCH_DIR ?? tmpdir(), 'terminal-canvas-')
)
console.log('artifacts:', work)
const results: unknown[] = []
const audit = {
  simulated:
    'Grid of one-tab panes, workspace/terminal stores, IPC, numbered ANSI output and synthetic wheels.',
  limits:
    'Not ConnectedTerminal, PTY, WebGL, WebKit, mobile input or disk persistence. Timings include frame waits and probes. Post-GC heap/DOM counters are diagnostic, not a leak verdict.',
  browser: '',
  results
}
const rounds = 100
const cases = [
  { count: 8, width: 390, height: 844 },
  ...[8, 16, 32].map((count) => ({ count, width: 1600, height: 960 }))
]

async function bundle() {
  const from = path.resolve(import.meta.dir, '../../src/renderer/index.css')
  const styles = await postcss([tailwind({ base: path.dirname(from) })]).process(
    await Bun.file(from).text(),
    { from }
  )
  const result = await Bun.build({
    entrypoints: [path.join(import.meta.dir, 'harness.tsx')],
    target: 'browser',
    format: 'iife',
    jsx: { development: false },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'memory-only',
        setup(build) {
          build.onResolve({ filter: /^@shared\/brand$/ }, () => ({
            path: path.resolve(import.meta.dir, '../../src/shared/brand.ts')
          }))
          build.onResolve(
            {
              filter:
                /^(?:@\/lib\/(?:persistence-api|log-api)|\.\/log-api|@\/stores\/(?:workspace-store|terminal-store))$/
            },
            () => ({ path: path.join(import.meta.dir, 'fixture.ts') })
          )
        }
      }
    ]
  })
  assert(result.success, result.logs.join('\n'))
  const js = await result.outputs.find((o) => o.path.endsWith('.js'))?.text()
  const css = await result.outputs.find((o) => o.path.endsWith('.css'))?.text()
  assert(
    js && css?.includes('data-canvas-enabled') && css.includes('.xterm'),
    'missing fixture JS or CSS'
  )
  return { js, css: styles.css + css }
}

async function main() {
  const { js, css } = await bundle()
  const browser = chrome(work)
  try {
    audit.browser = (await browser.send('Browser.getVersion')).product
    for (const { count, width, height } of cases) {
      const name = `${count}-${width}x${height}`
      console.log('running', name)
      const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
      const send = (method: string, params = {}) => browser.send(method, params, sessionId)
      async function evaluate(expression: string) {
        const { result, exceptionDetails } = await send('Runtime.evaluate', {
          expression,
          includeCommandLineAPI: true,
          objectGroup: 'fixture',
          awaitPromise: true,
          returnByValue: true
        })
        if (exceptionDetails)
          throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
        return result.value
      }
      async function memory() {
        await send('HeapProfiler.collectGarbage')
        const { usedSize } = await send('Runtime.getHeapUsage')
        return { heapBytes: usedSize, ...(await send('Memory.getDOMCounters')) }
      }
      async function capture(mode: string) {
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        const bytes = Buffer.from(data, 'base64')
        assert(
          bytes.length > 1000 &&
            bytes.readUInt32BE(16) === width &&
            bytes.readUInt32BE(20) === height,
          'missing or wrong screenshot'
        )
        const filename = `${name}-${mode}.png`
        await Bun.write(path.join(work, filename), bytes)
        return filename
      }
      await send('Runtime.enable')
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false
      })
      await evaluate(`document.head.appendChild(document.createElement('style')).textContent = ${JSON.stringify(css)};
        document.body.dataset.count = '${count}'; document.body.appendChild(document.createElement('div')).id='root';
        ${js}\n;void 0`)
      const before = await memory()
      const run = await evaluate(`window.run(getEventListeners, ${rounds})`)
      assert(
        run?.count === count && run.rounds === rounds && run.cycleMs.median > 0,
        'empty stress run'
      )
      const split = await capture('split')
      const overview = await evaluate('window.overview()')
      assert(overview?.cards.length === count, 'empty overview')
      const canvas = await capture('canvas')
      // Keep only weak references across teardown. In particular, don't leave
      // the harness closures (which deliberately retain every original) alive.
      await evaluate(`window.refs = Object.fromEntries(
        Object.entries({ viewport: '[data-canvas-viewport]', cards: '[data-canvas-id]', terminals: '.xterm' })
          .map(([name, selector]) => [name, Array.from(document.querySelectorAll(selector), node => new WeakRef(node))])
      ); void 0`)
      const mounted = await memory()
      const cleanup = await evaluate('window.teardown()')
      assert(
        cleanup?.disposals === count && cleanup.after.pending === 0,
        'missing cleanup evidence'
      )
      // Control, run inside the real bundle: mount and unmount the same tree
      // with no canvas code (plain React + xterm only) and keep weak refs.
      const control = await evaluate('window.control()')
      await evaluate(
        `delete window.overview; delete window.teardown; document.querySelector('#root').remove()`
      )
      // Drop the inspector's handles before counting detached DOM.
      await send('Runtime.releaseObjectGroup', { objectGroup: 'fixture' })
      await send('Runtime.discardConsoleEntries')
      // Allow passive cleanup, Chrome's pending paint and the store's 500ms
      // debounce window to elapse before collecting again.
      await send('HeapProfiler.collectGarbage')
      await Bun.sleep(600)
      const after = await memory()
      const controlAlive = await evaluate('window.controlAlive()')
      await evaluate('delete window.controlAlive; delete window.control; void 0')
      await send('HeapProfiler.collectGarbage')
      const controlResult = { ...control, alive: controlAlive }
      const survivors =
        await evaluate(`Object.fromEntries(Object.entries(window.refs).map(([key, refs]) =>
        [key, {tracked: refs.length, alive: refs.filter(ref => ref.deref()).length}]))`)
      assert(
        survivors?.viewport.tracked === 1 &&
          survivors.cards.tracked === count &&
          survivors.terminals.tracked === count,
        'empty GC probe'
      )
      assert(
        control?.tracked === count && control.disposed && control.rendered === count,
        'control did not run'
      )
      if (survivors.viewport.alive || survivors.cards.alive || survivors.terminals.alive) {
        console.warn(
          'GC diagnostic: detached elements still reachable',
          name,
          survivors,
          'control',
          controlResult
        )
      }
      results.push({
        name,
        ...run,
        overview,
        cleanup,
        memory: { before, mounted, after, survivors },
        control: controlResult,
        screenshots: [split, canvas]
      })
      await browser.send('Target.closeTarget', { targetId })
      console.log(
        'PASS',
        name,
        run.rounds,
        'cycles',
        JSON.stringify({ cycleMs: run.cycleMs, ...cleanup, survivors, control: controlResult })
      )
    }
    assert(results.length === cases.length && results.length > 0, 'missing scenarios')
  } finally {
    await browser.close()
  }
}

try {
  await main()
  await Bun.write(
    path.join(work, 'dom-audit.json'),
    JSON.stringify({ ...audit, pass: true }, null, 2)
  )
} catch (error) {
  await Bun.write(
    path.join(work, 'dom-audit.json'),
    JSON.stringify({ ...audit, pass: false, error: String(error) }, null, 2)
  )
  throw error
}
