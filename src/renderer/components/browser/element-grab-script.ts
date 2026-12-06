import { isTauriContext } from '@/lib/tauri-runtime'
import type { Annotation } from '@/stores/annotation-store'

/**
 * Exact 16 computed CSS properties captured during Browser Design Mode (P2-1).
 */
export const ELEMENT_GRAB_STYLE_KEYS = [
  'display',
  'position',
  'width',
  'height',
  'margin',
  'padding',
  'color',
  'backgroundColor',
  'border',
  'borderRadius',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'textAlign',
  'zIndex'
] as const

export type ElementGrabStyleKey = (typeof ELEMENT_GRAB_STYLE_KEYS)[number]
export type ElementGrabComputedStyles = Record<ElementGrabStyleKey, string>

export interface ReactFiberInfo {
  componentName: string
  sourcePath: string | null
  lineNumber: number | null
  columnNumber: number | null
}

export interface ElementBoundingRect {
  x: number
  y: number
  width: number
  height: number
}

export interface GrabbedElementPayload {
  tagName: string
  selector: string
  selectorConfidence: 'unique-id' | 'unique-class' | 'fallback'
  textContent: string
  outerHTML: string
  outerHtmlTruncated: boolean
  ariaRole: string | null
  ariaLabel: string | null
  reactFiber: ReactFiberInfo | null
  computedStyles: ElementGrabComputedStyles
  boundingBox: ElementBoundingRect
  attributes: Record<string, string>
  screenshotDataUrl?: string | null
}

export interface ElementGrabBridgeMessage {
  type:
    | 'termul:element-grab:select'
    | 'termul:element-grab:multi-select'
    | 'termul:element-grab:copy-structure'
    | 'termul:element-grab:copy-screenshot'
  browserTabId?: string
  elements: GrabbedElementPayload[]
}

export const ELEMENT_GRAB_EVENT_NAME = 'termul:browser-element-grab'

const MAX_OUTER_HTML_LENGTH = 1600
const MAX_TEXT_LENGTH = 1200
const MAX_SELECTOR_LENGTH = 500
const MAX_STYLE_VALUE_LENGTH = 200
const MAX_FIBER_HOPS = 40

const SAFE_ATTR_ALLOWLIST = new Set([
  'id',
  'class',
  'name',
  'role',
  'type',
  'aria-label',
  'aria-describedby',
  'data-testid'
])

function stripControlChars(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of untrusted DOM text
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
}

function truncateText(value: string, maxLength: number): { value: string; truncated: boolean } {
  if (value.length <= maxLength) {
    return { value, truncated: false }
  }
  return {
    value: `${value.slice(0, Math.max(0, maxLength - 1))}…`,
    truncated: true
  }
}

function toFiniteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

interface FiberLike {
  type?: unknown
  elementType?: unknown
  return?: FiberLike | null
  _debugSource?: {
    fileName?: unknown
    lineNumber?: unknown
    columnNumber?: unknown
  } | null
  _debugOwner?: FiberLike | null
}

function resolveFiberDisplayName(fiberType: unknown): string | null {
  if (!fiberType || typeof fiberType === 'string') return null
  if (typeof fiberType === 'function') {
    const fn = fiberType as { displayName?: unknown; name?: unknown }
    if (typeof fn.displayName === 'string' && fn.displayName.trim()) return fn.displayName.trim()
    if (typeof fn.name === 'string' && fn.name.trim()) return fn.name.trim()
    return null
  }
  if (typeof fiberType === 'object') {
    const obj = fiberType as {
      displayName?: unknown
      render?: { displayName?: unknown; name?: unknown }
      type?: unknown
    }
    if (typeof obj.displayName === 'string' && obj.displayName.trim()) {
      return obj.displayName.trim()
    }
    if (obj.render) {
      return resolveFiberDisplayName(obj.render)
    }
    if (obj.type) {
      return resolveFiberDisplayName(obj.type)
    }
  }
  return null
}

function extractDebugSource(fiber: FiberLike | null | undefined): {
  sourcePath: string | null
  lineNumber: number | null
  columnNumber: number | null
} {
  let cursor: FiberLike | null | undefined = fiber
  let hops = 0
  while (cursor && hops < 12) {
    const src = cursor._debugSource
    if (src && typeof src.fileName === 'string' && src.fileName.trim()) {
      return {
        sourcePath: stripControlChars(src.fileName.trim()),
        lineNumber:
          typeof src.lineNumber === 'number' && Number.isFinite(src.lineNumber)
            ? src.lineNumber
            : null,
        columnNumber:
          typeof src.columnNumber === 'number' && Number.isFinite(src.columnNumber)
            ? src.columnNumber
            : null
      }
    }
    cursor = cursor._debugOwner ?? cursor.return
    hops += 1
  }
  return { sourcePath: null, lineNumber: null, columnNumber: null }
}

/**
 * Extract nearest user React component name and source location via
 * `__reactFiber$` or `__reactInternalInstance$` attached to a DOM element.
 */
export function extractReactFiberInfo(element: Element | null | undefined): ReactFiberInfo | null {
  if (!element) return null
  const record = element as unknown as Record<string, unknown>
  const fiberKey = Object.keys(record).find(
    (key) => key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')
  )
  if (!fiberKey) return null

  const rootFiber = record[fiberKey] as FiberLike | null | undefined
  if (!rootFiber || typeof rootFiber !== 'object') return null

  // Prefer _debugSource on the host fiber first if present, else walk owner/return chain.
  const hostSource = extractDebugSource(rootFiber)
  let cursor: FiberLike | null | undefined = rootFiber
  let hops = 0
  while (cursor && hops < MAX_FIBER_HOPS) {
    const name = resolveFiberDisplayName(cursor.type) ?? resolveFiberDisplayName(cursor.elementType)
    if (name && !name.startsWith('_')) {
      const fiberSource = extractDebugSource(cursor)
      return {
        componentName: stripControlChars(name),
        sourcePath: hostSource.sourcePath ?? fiberSource.sourcePath,
        lineNumber: hostSource.lineNumber ?? fiberSource.lineNumber,
        columnNumber: hostSource.columnNumber ?? fiberSource.columnNumber
      }
    }
    cursor = cursor.return
    hops += 1
  }

  if (hostSource.sourcePath) {
    return {
      componentName: 'AnonymousComponent',
      ...hostSource
    }
  }
  return null
}

/**
 * Extract the 16 key computed style properties from a live DOM element.
 */
export function extractComputedStyles(
  element: Element,
  win: Window = window
): ElementGrabComputedStyles {
  const computed = win.getComputedStyle(element)
  const styles = {} as ElementGrabComputedStyles
  for (const key of ELEMENT_GRAB_STYLE_KEYS) {
    const raw = computed[key] ?? ''
    styles[key] = truncateText(stripControlChars(String(raw)), MAX_STYLE_VALUE_LENGTH).value
  }
  return styles
}

/**
 * Sanitize an `outerHTML` snippet before sending it to an agent:
 * removes `<script>`, `<style>`, `<iframe>`, inline `on*` handlers,
 * `javascript:` URIs, sensitive input values, and truncates safely.
 */
export function sanitizeOuterHtmlSnippet(
  rawHtml: string,
  maxLength: number = MAX_OUTER_HTML_LENGTH
): { html: string; truncated: boolean } {
  let cleaned = stripControlChars(String(rawHtml ?? ''))
  // Strip executable / embedded tags and their bodies
  cleaned = cleaned.replace(/<(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  cleaned = cleaned.replace(/<(script|style|iframe|object|embed)\b[^>]*\/?>/gi, '')
  // Strip inline event handler attributes (onclick="...", onload='...', etc.)
  cleaned = cleaned.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  // Neutralize javascript: and data:text/html URIs in href/src/action
  cleaned = cleaned.replace(
    /\s+(href|src|action|xlink:href)\s*=\s*(["'])\s*(?:javascript:|data:text\/html)[^"']*\2/gi,
    ' $1=""'
  )
  // Redact explicit value attributes on inputs to prevent credential leaks
  cleaned = cleaned.replace(
    /(<input\b[^>]*?)\s+value\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
    '$1 value="[redacted]"'
  )
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim()
  const truncatedResult = truncateText(cleaned, maxLength)
  return { html: truncatedResult.value, truncated: truncatedResult.truncated }
}

/**
 * Extract ARIA role and accessible label from an element.
 */
export function extractAriaInfo(element: Element): { role: string | null; label: string | null } {
  const rawRole = element.getAttribute('role')
  const role = rawRole?.trim() ? stripControlChars(rawRole.trim()) : null

  const rawLabel = element.getAttribute('aria-label')
  if (rawLabel?.trim()) {
    return { role, label: stripControlChars(rawLabel.trim()) }
  }

  const labelledBy = element.getAttribute('aria-labelledby')
  if (labelledBy?.trim() && element.ownerDocument) {
    const parts = labelledBy
      .trim()
      .split(/\s+/)
      .map((id) => element.ownerDocument.getElementById(id)?.textContent?.trim() ?? '')
      .filter(Boolean)
    if (parts.length > 0) {
      return { role, label: stripControlChars(parts.join(' ')) }
    }
  }

  return { role, label: null }
}

function buildElementSelector(element: Element): {
  selector: string
  confidence: 'unique-id' | 'unique-class' | 'fallback'
} {
  const doc = element.ownerDocument
  const tag = element.tagName.toLowerCase()
  const id = element.getAttribute('id')
  if (id?.trim()) {
    const escaped = id.trim().replace(/([^\w-])/g, '\\$1')
    const sel = `#${escaped}`
    try {
      if (doc && doc.querySelectorAll(sel).length === 1) {
        return { selector: sel, confidence: 'unique-id' }
      }
    } catch {
      // Fallback below
    }
  }

  const testId = element.getAttribute('data-testid')
  if (testId?.trim()) {
    const sel = `${tag}[data-testid="${testId.trim().replace(/"/g, '\\"')}"]`
    try {
      if (doc && doc.querySelectorAll(sel).length === 1) {
        return { selector: sel, confidence: 'unique-class' }
      }
    } catch {
      // Fallback below
    }
  }

  const classList = Array.from(element.classList).filter(Boolean).slice(0, 3)
  if (classList.length > 0) {
    const sel = `${tag}.${classList.map((c) => c.replace(/([^\w-])/g, '\\$1')).join('.')}`
    try {
      if (doc && doc.querySelectorAll(sel).length === 1) {
        return { selector: sel, confidence: 'unique-class' }
      }
    } catch {
      // Fallback below
    }
  }

  // Fallback path from nearest ancestor with id or root
  const segments: string[] = []
  let cursor: Element | null = element
  let depth = 0
  while (cursor && depth < 5 && cursor.tagName.toLowerCase() !== 'html') {
    const cTag = cursor.tagName.toLowerCase()
    const cId = cursor.getAttribute('id')
    if (cId?.trim()) {
      segments.unshift(`#${cId.trim()}`)
      break
    }
    const parent: Element | null = cursor.parentElement
    if (parent) {
      const siblings = Array.from(parent.children).filter(
        (child) => child.tagName === cursor?.tagName
      )
      if (siblings.length > 1) {
        const index = siblings.indexOf(cursor) + 1
        segments.unshift(`${cTag}:nth-of-type(${index})`)
      } else {
        segments.unshift(cTag)
      }
    } else {
      segments.unshift(cTag)
    }
    cursor = parent
    depth += 1
  }

  return {
    selector: truncateText(segments.join(' > ') || tag, MAX_SELECTOR_LENGTH).value,
    confidence: 'fallback'
  }
}

/**
 * Extract a complete, sanitized `GrabbedElementPayload` from a live DOM element.
 */
export function extractGrabbedElementPayload(
  element: Element,
  win: Window = window
): GrabbedElementPayload {
  const { selector, confidence } = buildElementSelector(element)
  const aria = extractAriaInfo(element)
  const fiber = extractReactFiberInfo(element)
  const styles = extractComputedStyles(element, win)
  const rect = element.getBoundingClientRect()
  const isSensitive =
    element.tagName.toLowerCase() === 'input' ||
    element.tagName.toLowerCase() === 'textarea' ||
    element.closest('[contenteditable]') !== null

  const rawText = isSensitive ? '' : (element.textContent ?? '').replace(/\s+/g, ' ').trim()
  const textResult = truncateText(stripControlChars(rawText), MAX_TEXT_LENGTH)
  const htmlResult = sanitizeOuterHtmlSnippet(element.outerHTML ?? '')

  const attributes: Record<string, string> = {}
  for (const attr of Array.from(element.attributes)) {
    if (SAFE_ATTR_ALLOWLIST.has(attr.name)) {
      attributes[attr.name] = truncateText(stripControlChars(attr.value), 300).value
    }
  }

  return sanitizeGrabbedElementPayload({
    tagName: element.tagName.toLowerCase(),
    selector,
    selectorConfidence: confidence,
    textContent: textResult.value,
    outerHTML: htmlResult.html,
    outerHtmlTruncated: htmlResult.truncated,
    ariaRole: aria.role,
    ariaLabel: aria.label,
    reactFiber: fiber,
    computedStyles: styles,
    boundingBox: {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height
    },
    attributes
  })
}

/**
 * Sanitize an untrusted guest payload arriving across an IPC / postMessage bridge.
 */
export function sanitizeGrabbedElementPayload(
  payload: Partial<GrabbedElementPayload>
): GrabbedElementPayload {
  const computedStyles = {} as ElementGrabComputedStyles
  const rawStyles = payload.computedStyles ?? ({} as Partial<ElementGrabComputedStyles>)
  for (const key of ELEMENT_GRAB_STYLE_KEYS) {
    const val = rawStyles[key]
    computedStyles[key] = truncateText(
      stripControlChars(typeof val === 'string' ? val : ''),
      MAX_STYLE_VALUE_LENGTH
    ).value
  }

  const sanitizedHtml = sanitizeOuterHtmlSnippet(payload.outerHTML ?? '')
  const sanitizedText = truncateText(stripControlChars(payload.textContent ?? ''), MAX_TEXT_LENGTH)
  const sanitizedSelector = truncateText(
    stripControlChars(payload.selector ?? ''),
    MAX_SELECTOR_LENGTH
  )

  const attributes: Record<string, string> = {}
  if (payload.attributes && typeof payload.attributes === 'object') {
    for (const [k, v] of Object.entries(payload.attributes)) {
      if (SAFE_ATTR_ALLOWLIST.has(k)) {
        attributes[k] = truncateText(stripControlChars(String(v ?? '')), 300).value
      }
    }
  }

  const reactFiber: ReactFiberInfo | null =
    payload.reactFiber && typeof payload.reactFiber.componentName === 'string'
      ? {
          componentName: stripControlChars(payload.reactFiber.componentName).trim(),
          sourcePath:
            typeof payload.reactFiber.sourcePath === 'string' &&
            payload.reactFiber.sourcePath.trim()
              ? stripControlChars(payload.reactFiber.sourcePath.trim())
              : null,
          lineNumber:
            typeof payload.reactFiber.lineNumber === 'number' &&
            Number.isFinite(payload.reactFiber.lineNumber)
              ? payload.reactFiber.lineNumber
              : null,
          columnNumber:
            typeof payload.reactFiber.columnNumber === 'number' &&
            Number.isFinite(payload.reactFiber.columnNumber)
              ? payload.reactFiber.columnNumber
              : null
        }
      : null

  const confidence =
    payload.selectorConfidence === 'unique-id' || payload.selectorConfidence === 'unique-class'
      ? payload.selectorConfidence
      : 'fallback'

  const screenshotDataUrl =
    typeof payload.screenshotDataUrl === 'string' &&
    payload.screenshotDataUrl.startsWith('data:image/png;base64,')
      ? payload.screenshotDataUrl
      : null

  return {
    tagName: stripControlChars(payload.tagName ?? 'div').toLowerCase() || 'div',
    selector: sanitizedSelector.value,
    selectorConfidence: confidence,
    textContent: sanitizedText.value,
    outerHTML: sanitizedHtml.html,
    outerHtmlTruncated: Boolean(payload.outerHtmlTruncated || sanitizedHtml.truncated),
    ariaRole:
      typeof payload.ariaRole === 'string' && payload.ariaRole.trim()
        ? stripControlChars(payload.ariaRole.trim())
        : null,
    ariaLabel:
      typeof payload.ariaLabel === 'string' && payload.ariaLabel.trim()
        ? stripControlChars(payload.ariaLabel.trim())
        : null,
    reactFiber,
    computedStyles,
    boundingBox: {
      x: toFiniteNumber(payload.boundingBox?.x),
      y: toFiniteNumber(payload.boundingBox?.y),
      width: Math.max(0, toFiniteNumber(payload.boundingBox?.width)),
      height: Math.max(0, toFiniteNumber(payload.boundingBox?.height))
    },
    attributes,
    screenshotDataUrl
  }
}

/**
 * Keyboard DOM walk helper (ArrowUp parent, ArrowDown first child,
 * ArrowLeft previous sibling, ArrowRight next sibling).
 */
export function walkDomTarget(
  current: Element | null,
  direction: 'parent' | 'child' | 'prev' | 'next',
  isIgnored?: (el: Element) => boolean
): Element | null {
  if (!current) return null
  const ignore = (el: Element): boolean =>
    el.tagName.toLowerCase() === 'html' || Boolean(isIgnored?.(el))

  if (direction === 'parent') {
    let cursor = current.parentElement
    while (cursor && ignore(cursor)) {
      cursor = cursor.parentElement
    }
    return cursor
  }

  if (direction === 'child') {
    let cursor = current.firstElementChild
    while (cursor && ignore(cursor)) {
      cursor = cursor.nextElementSibling
    }
    return cursor
  }

  if (direction === 'prev') {
    let cursor = current.previousElementSibling
    while (cursor && ignore(cursor)) {
      cursor = cursor.previousElementSibling
    }
    return cursor
  }

  let cursor = current.nextElementSibling
  while (cursor && ignore(cursor)) {
    cursor = cursor.nextElementSibling
  }
  return cursor
}

/**
 * Format a grabbed element payload into a concise, agent-ready Markdown block.
 */
export function formatGrabbedElementForAgent(
  payload: GrabbedElementPayload,
  options?: { screenshotDataUrl?: string | null }
): string {
  const lines: string[] = []
  const componentHeader = payload.reactFiber
    ? `<${payload.reactFiber.componentName} /> (\`<${payload.tagName}>\`)`
    : `\`<${payload.tagName}>\``
  lines.push(`### Element: ${componentHeader}`)
  lines.push(`- **Selector:** \`${payload.selector}\` (${payload.selectorConfidence})`)

  if (payload.reactFiber?.sourcePath) {
    const loc =
      payload.reactFiber.lineNumber !== null
        ? `${payload.reactFiber.sourcePath}:${payload.reactFiber.lineNumber}${
            payload.reactFiber.columnNumber !== null ? `:${payload.reactFiber.columnNumber}` : ''
          }`
        : payload.reactFiber.sourcePath
    lines.push(`- **React Source:** \`${loc}\``)
  }

  if (payload.ariaRole || payload.ariaLabel) {
    const ariaParts = [
      payload.ariaRole ? `role="${payload.ariaRole}"` : null,
      payload.ariaLabel ? `aria-label="${payload.ariaLabel}"` : null
    ].filter(Boolean)
    lines.push(`- **ARIA:** ${ariaParts.join(', ')}`)
  }

  lines.push(
    `- **Bounds:** x=${Math.round(payload.boundingBox.x)}, y=${Math.round(payload.boundingBox.y)}, w=${Math.round(payload.boundingBox.width)}, h=${Math.round(payload.boundingBox.height)}`
  )

  const nonEmptyStyles = ELEMENT_GRAB_STYLE_KEYS.map((key) => [key, payload.computedStyles[key]])
    .filter(([, val]) => Boolean(val?.trim()))
    .map(([key, val]) => `${key}: ${val}`)
  if (nonEmptyStyles.length > 0) {
    lines.push(`- **Computed Styles (16):** \`${nonEmptyStyles.join('; ')}\``)
  }

  if (payload.outerHTML) {
    lines.push('- **HTML Snippet:**')
    lines.push('```html')
    lines.push(payload.outerHTML)
    lines.push('```')
  }

  const shot = options?.screenshotDataUrl ?? payload.screenshotDataUrl
  if (shot) {
    lines.push('- **Element Screenshot:** captured (cropped PNG attached)')
  }

  return lines.join('\n')
}

export interface ElementGrabControllerCallbacks {
  onHoverChange?: (element: Element | null) => void
  onSelect?: (elements: GrabbedElementPayload[], isMultiSelect: boolean) => void
  onCopyStructure?: (payload: GrabbedElementPayload, formatted: string) => void
  onCopyScreenshot?: (payload: GrabbedElementPayload) => void
  onCancel?: () => void
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  const tag = target.tagName.toLowerCase()
  return (
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    target.closest('[contenteditable="true"]') !== null
  )
}

/**
 * Interactive Browser Design Mode DOM controller (used in unit tests and
 * same-origin/web previews). Supports:
 * - Hover tracking
 * - Shift / Cmd(Meta) / Ctrl multi-select
 * - ArrowUp / ArrowDown / ArrowLeft / ArrowRight DOM traversal
 * - Hover shortcuts `c` (copy structure) and `s` (copy element screenshot)
 * - Enter to commit selection, Escape to clear/cancel
 */
export function installElementGrabController(
  doc: Document,
  win: Window,
  callbacks: ElementGrabControllerCallbacks
): () => void {
  const OVERLAY_ATTR = 'data-termul-grab-overlay'
  const isIgnored = (el: Element): boolean => el.hasAttribute(OVERLAY_ATTR)

  let hoveredElement: Element | null = null
  const multiSelected = new Set<Element>()

  const setHovered = (next: Element | null) => {
    if (hoveredElement === next) return
    hoveredElement = next
    callbacks.onHoverChange?.(next)
  }

  const emitSelection = (elements: Element[], isMulti: boolean) => {
    const payloads = elements.map((el) => extractGrabbedElementPayload(el, win))
    callbacks.onSelect?.(payloads, isMulti)
  }

  const handleMouseMove = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target || isIgnored(target)) return
    setHovered(target)
  }

  const handleClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target || isIgnored(target)) return
    event.preventDefault()
    event.stopPropagation()

    setHovered(target)
    const isMulti = event.shiftKey || event.metaKey || event.ctrlKey
    if (isMulti) {
      if (multiSelected.has(target)) {
        multiSelected.delete(target)
      } else {
        multiSelected.add(target)
      }
      emitSelection(Array.from(multiSelected), true)
    } else {
      multiSelected.clear()
      multiSelected.add(target)
      emitSelection([target], false)
    }
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (isEditableTarget(event.target)) return

    if (event.key === 'Escape') {
      event.preventDefault()
      multiSelected.clear()
      setHovered(null)
      callbacks.onCancel?.()
      return
    }

    if (!hoveredElement) return

    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const next = walkDomTarget(hoveredElement, 'parent', isIgnored)
      if (next) setHovered(next)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = walkDomTarget(hoveredElement, 'child', isIgnored)
      if (next) setHovered(next)
      return
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      const next = walkDomTarget(hoveredElement, 'prev', isIgnored)
      if (next) setHovered(next)
      return
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      const next = walkDomTarget(hoveredElement, 'next', isIgnored)
      if (next) setHovered(next)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const isMulti = event.shiftKey || event.metaKey || event.ctrlKey
      if (isMulti) {
        multiSelected.add(hoveredElement)
        emitSelection(Array.from(multiSelected), true)
      } else {
        multiSelected.clear()
        multiSelected.add(hoveredElement)
        emitSelection([hoveredElement], false)
      }
      return
    }

    const lower = event.key.toLowerCase()
    if (!event.metaKey && !event.ctrlKey && !event.altKey && lower === 'c') {
      event.preventDefault()
      const payload = extractGrabbedElementPayload(hoveredElement, win)
      const formatted = formatGrabbedElementForAgent(payload)
      callbacks.onCopyStructure?.(payload, formatted)
      return
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && lower === 's') {
      event.preventDefault()
      const payload = extractGrabbedElementPayload(hoveredElement, win)
      callbacks.onCopyScreenshot?.(payload)
    }
  }

  doc.addEventListener('mousemove', handleMouseMove, true)
  doc.addEventListener('click', handleClick, true)
  doc.addEventListener('keydown', handleKeyDown, true)

  return () => {
    doc.removeEventListener('mousemove', handleMouseMove, true)
    doc.removeEventListener('click', handleClick, true)
    doc.removeEventListener('keydown', handleKeyDown, true)
    multiSelected.clear()
    hoveredElement = null
  }
}

/**
 * Build a self-contained injectable guest JavaScript bundle for Browser Design Mode.
 * Runs cleanly inside a webview guest page with zero external dependencies.
 */
export function buildElementGrabGuestScript(options?: {
  browserTabId?: string
  eventName?: string
}): string {
  const tabIdJson = JSON.stringify(options?.browserTabId ?? '')
  const eventNameJson = JSON.stringify(options?.eventName ?? ELEMENT_GRAB_EVENT_NAME)
  const styleKeysJson = JSON.stringify(ELEMENT_GRAB_STYLE_KEYS)

  return `(function(){
  if (typeof window.__termulRemoveElementGrab === 'function') {
    try { window.__termulRemoveElementGrab(); } catch (e) {}
  }
  var TAB_ID = ${tabIdJson};
  var EVENT_NAME = ${eventNameJson};
  var STYLE_KEYS = ${styleKeysJson};
  var OVERLAY_ATTR = 'data-termul-grab-overlay';
  var hovered = null;
  var selectedSet = new Set();

  function isIgnored(el) {
    return !el || el.tagName === 'HTML' || el.hasAttribute(OVERLAY_ATTR);
  }
  function resolveFiberName(t) {
    if (!t || typeof t === 'string') return null;
    if (typeof t === 'function') return t.displayName || t.name || null;
    if (typeof t === 'object') return t.displayName || (t.render && resolveFiberName(t.render)) || (t.type && resolveFiberName(t.type)) || null;
    return null;
  }
  function extractFiber(el) {
    var keys = Object.keys(el);
    var k = keys.find(function(x){ return x.indexOf('__reactFiber$') === 0 || x.indexOf('__reactInternalInstance$') === 0; });
    if (!k) return null;
    var f = el[k], hops = 0;
    while (f && hops < 40) {
      var name = resolveFiberName(f.type) || resolveFiberName(f.elementType);
      if (name && name.charAt(0) !== '_') {
        var src = f._debugSource || (f._debugOwner && f._debugOwner._debugSource);
        return {
          componentName: name,
          sourcePath: src && src.fileName ? String(src.fileName) : null,
          lineNumber: src && typeof src.lineNumber === 'number' ? src.lineNumber : null,
          columnNumber: src && typeof src.columnNumber === 'number' ? src.columnNumber : null
        };
      }
      f = f.return;
      hops++;
    }
    return null;
  }
  function extractStyles(el) {
    var cs = window.getComputedStyle(el);
    var out = {};
    for (var i = 0; i < STYLE_KEYS.length; i++) {
      var key = STYLE_KEYS[i];
      out[key] = String(cs[key] || '').slice(0, 200);
    }
    return out;
  }
  function snapshot(el) {
    var r = el.getBoundingClientRect();
    var tag = el.tagName.toLowerCase();
    var selector = el.id ? '#' + el.id : (el.classList.length ? tag + '.' + Array.from(el.classList).slice(0, 3).join('.') : tag);
    return {
      tagName: tag,
      selector: selector,
      selectorConfidence: el.id ? 'unique-id' : (el.classList.length ? 'unique-class' : 'fallback'),
      textContent: String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 1200),
      outerHTML: String(el.outerHTML || '').slice(0, 1600),
      outerHtmlTruncated: String(el.outerHTML || '').length > 1600,
      ariaRole: el.getAttribute('role'),
      ariaLabel: el.getAttribute('aria-label'),
      reactFiber: extractFiber(el),
      computedStyles: extractStyles(el),
      boundingBox: { x: r.x, y: r.y, width: r.width, height: r.height },
      attributes: {}
    };
  }
  function emit(type, els) {
    var detail = { type: type, browserTabId: TAB_ID, elements: els.map(snapshot) };
    try { window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: detail })); } catch (e) {}
    try { window.parent && window.parent !== window && window.parent.postMessage(detail, '*'); } catch (e) {}
  }
  function onMove(e) {
    if (e.target instanceof Element && !isIgnored(e.target)) hovered = e.target;
  }
  function onClick(e) {
    if (!(e.target instanceof Element) || isIgnored(e.target)) return;
    e.preventDefault(); e.stopPropagation();
    hovered = e.target;
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      if (selectedSet.has(hovered)) selectedSet.delete(hovered); else selectedSet.add(hovered);
      emit('termul:element-grab:multi-select', Array.from(selectedSet));
    } else {
      selectedSet.clear(); selectedSet.add(hovered);
      emit('termul:element-grab:select', [hovered]);
    }
  }
  function onKey(e) {
    if (!hovered) return;
    if (e.key === 'ArrowUp' && hovered.parentElement && !isIgnored(hovered.parentElement)) { e.preventDefault(); hovered = hovered.parentElement; }
    else if (e.key === 'ArrowDown' && hovered.firstElementChild && !isIgnored(hovered.firstElementChild)) { e.preventDefault(); hovered = hovered.firstElementChild; }
    else if (e.key === 'ArrowLeft' && hovered.previousElementSibling && !isIgnored(hovered.previousElementSibling)) { e.preventDefault(); hovered = hovered.previousElementSibling; }
    else if (e.key === 'ArrowRight' && hovered.nextElementSibling && !isIgnored(hovered.nextElementSibling)) { e.preventDefault(); hovered = hovered.nextElementSibling; }
    else if (!e.metaKey && !e.ctrlKey && e.key.toLowerCase() === 'c') { e.preventDefault(); emit('termul:element-grab:copy-structure', [hovered]); }
    else if (!e.metaKey && !e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); emit('termul:element-grab:copy-screenshot', [hovered]); }
  }
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  window.__termulRemoveElementGrab = function() {
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    selectedSet.clear();
    hovered = null;
    delete window.__termulRemoveElementGrab;
  };
})();`
}

/**
 * Attempt to capture a cropped element screenshot as a PNG data URL.
 * Uses a provided canvas/video/desktop capture callback when available;
 * gracefully falls back to `null` on web or when capture is unavailable.
 */
export async function captureElementScreenshot(
  boundingBox: ElementBoundingRect,
  options?: {
    captureViewportDataUrl?: () => Promise<string | null>
    devicePixelRatio?: number
  }
): Promise<string | null> {
  if (boundingBox.width <= 0 || boundingBox.height <= 0) {
    return null
  }
  if (!options?.captureViewportDataUrl) {
    // Graceful fallback on web / environments without a viewport capture provider.
    if (!isTauriContext()) return null
    return null
  }

  try {
    const fullDataUrl = await options.captureViewportDataUrl()
    if (!fullDataUrl || typeof document === 'undefined') return null
    const dpr =
      options.devicePixelRatio ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1)

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = () => reject(new Error('Failed to decode viewport capture'))
      image.src = fullDataUrl
    })

    const canvas = document.createElement('canvas')
    const sx = Math.max(0, Math.round(boundingBox.x * dpr))
    const sy = Math.max(0, Math.round(boundingBox.y * dpr))
    const sw = Math.max(1, Math.round(boundingBox.width * dpr))
    const sh = Math.max(1, Math.round(boundingBox.height * dpr))
    canvas.width = sw
    canvas.height = sh
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh)
    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}

// Lightweight in-memory enrichment registry mapping annotation IDs to rich
// Design Mode grab payloads without mutating the out-of-scope annotation store schema.
const elementGrabMetadataByAnnotationId = new Map<string, GrabbedElementPayload>()

export function registerElementGrabMetadata(
  annotationId: string,
  payload: GrabbedElementPayload
): void {
  elementGrabMetadataByAnnotationId.set(annotationId, sanitizeGrabbedElementPayload(payload))
}

export function getElementGrabMetadata(annotationId: string): GrabbedElementPayload | undefined {
  return elementGrabMetadataByAnnotationId.get(annotationId)
}

export function clearElementGrabMetadata(annotationIds?: string[]): void {
  if (!annotationIds) {
    elementGrabMetadataByAnnotationId.clear()
    return
  }
  for (const id of annotationIds) {
    elementGrabMetadataByAnnotationId.delete(id)
  }
}

/**
 * Format annotations + any registered Design Mode grab metadata (React Fiber,
 * 16 computed styles, sanitized outerHTML, ARIA, cropped screenshot) into an
 * agent-ready Markdown prompt.
 */
export function buildAgentPromptFromAnnotations(
  annotations: Annotation[],
  baseMarkdown: string
): string {
  const enrichedBlocks: string[] = []
  for (const annotation of annotations) {
    const meta = elementGrabMetadataByAnnotationId.get(annotation.id)
    if (meta) {
      enrichedBlocks.push(formatGrabbedElementForAgent(meta))
    }
  }
  if (enrichedBlocks.length === 0) {
    return baseMarkdown
  }
  return `${baseMarkdown.trimEnd()}\n\n## Design Mode Element Details\n\n${enrichedBlocks.join('\n\n')}`
}
