/** bun scripts/terminal-canvas-repro/spatial-check.ts (macOS, private headless Chrome) */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import tailwind from '@tailwindcss/postcss'
import postcss from 'postcss'
import { chrome } from './chrome'

const work = mkdtempSync(path.join(process.env.QIN_CODE_SCRATCH_DIR ?? tmpdir(), 'spatial-canvas-'))
console.log('artifacts:', work)
const rounds = 30
const audit = {
  browser: '',
  simulated:
    'In-memory project layout, terminal metadata, file body, ANSI stream, Ctrl+wheel. CDP mouse, production React, canvas components and DOM xterm.',
  limits:
    'Not the workspace host, ConnectedTerminal, PTY, real editor, WebGL, WebKit or touch. Timings include frame waits. Heap sizes are diagnostic.',
  results: [] as unknown[]
}

// Match check.ts without importing its executable entrypoint. Keep host stores
// and persistence off the page; load TerminalCanvas.css explicitly in the fixture.
async function bundle() {
  const from = path.resolve(import.meta.dir, '../../src/renderer/index.css')
  const styles = await postcss([tailwind({ base: path.dirname(from) })]).process(
    await Bun.file(from).text(),
    { from }
  )
  const result = await Bun.build({
    entrypoints: [path.join(import.meta.dir, 'spatial-harness.tsx')],
    target: 'browser',
    format: 'iife',
    jsx: { development: false },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'spatial-memory-only',
        setup(build) {
          build.onResolve({ filter: /^@shared\/brand$/ }, () => ({
            path: path.resolve(import.meta.dir, '../../src/shared/brand.ts')
          }))
          build.onResolve({ filter: /^\.\/TerminalCanvas$/ }, () => ({
            path: path.join(import.meta.dir, 'spatial-enabled.ts')
          }))
          build.onResolve(
            {
              filter:
                /^(?:@\/lib\/(?:persistence-api|log-api)|\.\/log-api|@\/stores\/terminal-store)$/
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
  assert(js && css?.includes('data-canvas-enabled') && css.includes('.xterm'), 'missing JS or CSS')
  return `document.head.appendChild(document.createElement('style')).textContent=${JSON.stringify(styles.css + css)};
    document.body.dataset.count='2'; document.body.appendChild(document.createElement('div')).id='root';
    ${js}\n;void 0`
}

async function scenario(
  browser: ReturnType<typeof chrome>,
  script: string,
  width: number,
  height: number
) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
  const send = (method: string, params = {}) => browser.send(method, params, sessionId)
  async function evaluate(expression: string) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      includeCommandLineAPI: true,
      objectGroup: 'spatial',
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
  async function mouse({ x, y }: { x: number; y: number }, dx = 0, dy = 0) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    const left = { button: 'left', clickCount: 1 }
    await send('Input.dispatchMouseEvent', { ...left, type: 'mousePressed', buttons: 1, x, y })
    if (dx || dy)
      await send('Input.dispatchMouseEvent', {
        ...left,
        type: 'mouseMoved',
        buttons: 1,
        x: x + dx,
        y: y + dy
      })
    await send('Input.dispatchMouseEvent', { ...left, type: 'mouseReleased', x: x + dx, y: y + dy })
    await evaluate('window.settle()')
  }
  async function capture(stage: string) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    const bytes = Buffer.from(data, 'base64')
    assert(
      bytes.length > 1000 && bytes.readUInt32BE(16) === width && bytes.readUInt32BE(20) === height,
      'invalid screenshot'
    )
    const filename = `${width}x${height}-${stage}.png`
    await Bun.write(path.join(work, filename), bytes)
    return { filename, ink: stage === '25' ? await evaluate(`window.paint('${data}')`) : undefined }
  }
  await send('Runtime.enable')
  await send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false
  })
  await evaluate(script)
  const before = await memory()
  const { start } = await evaluate('window.run(getEventListeners)')
  assert(Math.abs(start.zoom - 0.25) < 1e-6)
  const clicks: unknown[] = []
  async function click(target: string, active: string) {
    await mouse(await evaluate(`window.point('${target}')`))
    const camera = await evaluate(`window.checkActive('${active}')`)
    assert.deepEqual(camera, start, `camera moved: ${target}`)
    clicks.push({ target, active, camera })
  }
  await click('beacon', 'beacon')
  await click('atlas', 'atlas')
  await click('menu', 'atlas')
  await click('file', 'index.ts')
  await evaluate(
    `Promise.allSettled((document.querySelector('[role=menu]')?.getAnimations() ?? []).map(a => a.finished)).then(() => undefined)`
  )
  await click('add', 'shell')
  await click('index.ts', 'index.ts')
  await mouse(await evaluate("window.point('drag')"), 12, 8)
  await click('atlas', 'atlas')
  const run = await evaluate(`window.stress(${rounds})`)
  assert.deepEqual(run.creates, [
    { projectId: 'b', action: 'file' },
    { projectId: 'a', action: 'terminal' }
  ])
  assert.equal(run.moves.length, 1)
  assert.equal(run.moves[0].projectId, 'b')
  assert(
    Math.abs(run.moves[0].delta.x - 48) < 1e-5 && Math.abs(run.moves[0].delta.y - 32) < 1e-5,
    'wrong world delta'
  )
  assert(
    run.rounds === rounds &&
      run.regions.length === 4 &&
      run.parsed === rounds * 3 + 2 &&
      run.renders >= run.parsed,
    'missing live output'
  )
  const screenshots = [await capture('25')]
  const hits = []
  for (const [value, mode] of [
    [0.5, 'zoom'],
    [0.75, 'zoom'],
    [1, 'zoom'],
    [1.5, 'zoom'],
    [1, 'reset'],
    [1, 'detach'],
    [0.5, 'reattach']
  ] as const) {
    if (mode === 'reset') await mouse(await evaluate("window.point('reset')"))
    const col = 15,
      row = 6
    const point = await evaluate(`window.cell(${value},'${mode}',${col},${row})`)
    await mouse(point)
    assert.deepEqual(
      await evaluate("window.checkActive('atlas')"),
      point.camera,
      `SGR camera moved: ${mode}`
    )
    const reports = await evaluate('window.reports')
    const expected = `atlas\x1b[<0;${col};${row}`
    assert.deepEqual(
      reports,
      [`${expected}M`, `${expected}m`],
      `SGR at ${value} ${mode}: ${JSON.stringify(reports)}`
    )
    hits.push({ value, mode, point, col, row, reports })
    if (mode === 'reset') screenshots.push(await capture('reset'))
  }
  const mounted = await memory()
  await evaluate(
    `window.refs = [...document.querySelectorAll('[data-canvas-viewport], [data-spatial-project], [data-canvas-id], .xterm, [data-file]')].map(node => new WeakRef(node)); void 0`
  )
  const cleanup = await evaluate('window.teardown()')
  await evaluate(
    'delete window.teardown; delete window.cell; delete window.stress; document.querySelector("#root").remove()'
  )
  await send('Runtime.releaseObjectGroup', { objectGroup: 'spatial' })
  await send('Runtime.discardConsoleEntries')
  await send('HeapProfiler.collectGarbage')
  await Bun.sleep(600)
  const after = await memory()
  const survivors = await evaluate(
    '({tracked:window.refs.length,alive:window.refs.filter(r=>r.deref()).length})'
  )
  assert.deepEqual(survivors, { tracked: 11, alive: 0 })
  audit.results.push({
    width,
    height,
    start,
    clicks,
    run,
    hits,
    screenshots,
    cleanup,
    memory: { before, mounted, after, survivors }
  })
  await browser.send('Target.closeTarget', { targetId })
  console.log(
    'PASS',
    `${width}x${height}`,
    JSON.stringify({ rounds, ms: run.ms, hits: hits.length, cleanup, survivors })
  )
}

async function main() {
  const script = await bundle()
  const browser = chrome(work)
  try {
    audit.browser = (await browser.send('Browser.getVersion')).product
    await scenario(browser, script, 390, 844)
    await scenario(browser, script, 1600, 960)
  } finally {
    await browser.close()
  }
}

const output = path.join(work, 'dom-audit.json')
try {
  await main()
  await Bun.write(output, JSON.stringify({ ...audit, pass: true }, null, 2))
} catch (error) {
  await Bun.write(output, JSON.stringify({ ...audit, pass: false, error: String(error) }, null, 2))
  throw error
}
