// Private, NUL-delimited DevTools pipe. No debugging port, profile lookup,
// discovery or connection to a running browser. Commands are strictly serial.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'

const binary = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
export function chrome(work: string) {
  const profile = mkdtempSync(path.join(work, 'profile-'))
  const child = spawn(
    binary,
    [
      '--headless',
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-sync',
      '--use-mock-keychain',
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }
  )
  const input = child.stdio[3]!
  const output = child.stdio[4]!
  let id = 0
  let text = ''
  let pending: ReturnType<typeof Promise.withResolvers<any>> | undefined
  let failure: Error | undefined
  function fail(error: Error) {
    failure ??= error
    pending?.reject(error)
  }
  child.on('error', fail)
  child.on('exit', (code) => fail(new Error(`Chrome exited (${code})`)))
  input.on('error', fail)
  output.on('error', fail)
  output.setEncoding('utf8')
  output.on('data', (chunk) => {
    text += chunk
    let end = text.indexOf('\0')
    while (end >= 0) {
      const msg = JSON.parse(text.slice(0, end))
      text = text.slice(end + 1)
      end = text.indexOf('\0')
      if (msg.method === 'Runtime.exceptionThrown')
        fail(
          new Error(
            msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text
          )
        )
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error')
        fail(new Error(`console.error: ${msg.params.args[0]?.value}`))
      if (msg.id !== id) continue
      if (msg.error) fail(new Error(msg.error.message))
      else pending?.resolve(msg.result)
    }
  })
  async function send(method: string, params = {}, sessionId?: string) {
    if (failure) throw failure
    const result = Promise.withResolvers<any>()
    pending = result
    const timeout = setTimeout(() => fail(new Error(`timeout: ${method}`)), 60000)
    try {
      input.write(`${JSON.stringify({ id: ++id, method, params, sessionId })}\0`)
      return await result.promise
    } finally {
      clearTimeout(timeout)
      pending = undefined
    }
  }
  async function close() {
    if (child.pid && child.exitCode === null && !child.signalCode) {
      const stopped = once(child, 'exit')
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
      await stopped
      clearTimeout(timer)
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
  return { send, close }
}
