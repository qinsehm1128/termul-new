// Instrument only this disposable page. Delegate to the native implementations;
// don't keep strong references to observed DOM nodes or listener functions.
const observed = { resize: 0, intersection: 0 }
function monitor(proto: ResizeObserver | IntersectionObserver, kind: keyof typeof observed) {
  const counts = new WeakMap<object, Set<Element>>()
  const { observe, unobserve, disconnect } = proto
  proto.observe = function (target: Element, options?: ResizeObserverOptions) {
    observe.call(this, target, options)
    const targets = counts.get(this) ?? new Set()
    if (!targets.has(target)) observed[kind]++
    counts.set(this, targets.add(target))
  }
  proto.unobserve = function (target: Element) {
    unobserve.call(this, target)
    if (counts.get(this)?.delete(target)) observed[kind]--
  }
  proto.disconnect = function () {
    disconnect.call(this)
    observed[kind] -= counts.get(this)?.size ?? 0
    counts.delete(this)
  }
}
monitor(ResizeObserver.prototype, 'resize')
monitor(IntersectionObserver.prototype, 'intersection')

const pending = new Set<number>()
const request = window.requestAnimationFrame.bind(window)
const cancel = window.cancelAnimationFrame.bind(window)
window.requestAnimationFrame = (callback) => {
  const id = request((time) => {
    pending.delete(id)
    callback(time)
  })
  pending.add(id)
  return id
}
window.cancelAnimationFrame = (id) => {
  pending.delete(id)
  cancel(id)
}
export const frame = () => new Promise<number>((resolve) => request(resolve))

// Chrome's own listener census sees both explicit removeEventListener and
// AbortSignal cleanup. React delegates most listeners to #root, not the viewport.
export type Listeners = (target: EventTarget) => Record<string, unknown[]>
export function resources(listeners: Listeners, viewport?: HTMLElement) {
  const total = (target: EventTarget) =>
    Object.values(listeners(target)).reduce((sum, items) => sum + items.length, 0)
  return {
    ...observed,
    pending: pending.size,
    viewport: viewport ? total(viewport) : 0,
    window: total(window),
    document: total(document)
  }
}

export function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}
export function queueWheel(viewport: HTMLElement, deltaY: number) {
  const before = new Set(pending)
  for (let i = 0; i < 3; i++) {
    const event = new WheelEvent('wheel', { deltaY, ctrlKey: true, cancelable: true })
    viewport.dispatchEvent(event)
    assert(event.defaultPrevented, 'viewport missed wheel')
  }
  const added = [...pending].filter((id) => !before.has(id))
  assert(added.length === 1, `expected one coalesced frame, got ${added.length}`)
  return () => assert(!pending.has(added[0]), 'wheel frame not cancelled on teardown')
}
