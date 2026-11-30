export interface Refresher {
  trigger: (reason?: string) => Promise<{ ok: boolean; error?: unknown }>
  sync: (reason?: string) => void
  dispose: () => void
  readonly busy: boolean
}

export function createRefresher(opts: {
  load: (reason?: string) => Promise<void>
  intervalMs?: number
  isActive: () => boolean
  onChange?: (info: { busy: boolean }) => void
}): Refresher {
  const intervalMs = opts.intervalMs ?? 10000
  let inFlight: Promise<{ ok: boolean; error?: unknown }> | null = null
  let queued: { promise: Promise<{ ok: boolean; error?: unknown }>; resolve: (r: { ok: boolean; error?: unknown }) => void } | null = null
  let timer: number | null = null
  let wasActive = false
  let disposed = false

  function stopTimer() {
    if (timer != null) {
      window.clearTimeout(timer)
      timer = null
    }
  }

  function schedule() {
    stopTimer()
    if (disposed || !opts.isActive()) return
    timer = window.setTimeout(() => {
      timer = null
      if (!disposed && opts.isActive()) void trigger('timer')
    }, intervalMs)
  }

  function run(reason: string): Promise<{ ok: boolean; error?: unknown }> {
    stopTimer()
    const p = Promise.resolve()
      .then(() => opts.load(reason))
      .then(
        () => ({ ok: true }),
        (error) => ({ ok: false, error })
      )
      .then((result) => {
        inFlight = null
        if (disposed) return result
        if (queued) {
          const next = queued
          queued = null
          void run('coalesced').then(next.resolve)
        } else {
          opts.onChange?.({ busy: false })
          schedule()
        }
        return result
      })
    inFlight = p
    opts.onChange?.({ busy: true })
    return p
  }

  function trigger(reason = 'manual') {
    if (disposed) return Promise.resolve({ ok: false, error: new Error('disposed') })
    if (inFlight) {
      if (!queued) {
        let resolve!: (r: { ok: boolean; error?: unknown }) => void
        const promise = new Promise<{ ok: boolean; error?: unknown }>((r) => {
          resolve = r
        })
        queued = { promise, resolve }
      }
      return queued.promise
    }
    return run(reason)
  }

  function sync(reason = 'sync') {
    if (disposed) return
    const active = opts.isActive()
    if (active && !wasActive) {
      wasActive = true
      void trigger(reason)
    } else if (!active && wasActive) {
      wasActive = false
      stopTimer()
    } else if (active && !inFlight && timer == null) {
      schedule()
    }
  }

  return {
    trigger,
    sync,
    dispose() {
      disposed = true
      stopTimer()
      if (queued) {
        queued.resolve({ ok: false, error: new Error('disposed') })
        queued = null
      }
    },
    get busy() {
      return inFlight != null
    }
  }
}
