import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Annotation } from '@/stores/annotation-store'
import {
  buildAgentPromptFromAnnotations,
  buildElementGrabGuestScript,
  captureElementScreenshot,
  clearElementGrabMetadata,
  ELEMENT_GRAB_STYLE_KEYS,
  extractAriaInfo,
  extractComputedStyles,
  extractGrabbedElementPayload,
  extractReactFiberInfo,
  formatGrabbedElementForAgent,
  getElementGrabMetadata,
  installElementGrabController,
  registerElementGrabMetadata,
  sanitizeGrabbedElementPayload,
  sanitizeOuterHtmlSnippet,
  walkDomTarget
} from './element-grab-script'

describe('element-grab-script (P0-4 + P2-1)', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    clearElementGrabMetadata()
  })

  it('extracts React Fiber component name and source path via __reactFiber$ and __reactInternalInstance$', () => {
    const btn = document.createElement('button')
    function SubmitButton() {
      return null
    }
    Object.defineProperty(btn, '__reactFiber$test123', {
      value: {
        type: 'button',
        _debugSource: {
          fileName: 'src/components/SubmitButton.tsx',
          lineNumber: 42,
          columnNumber: 9
        },
        return: {
          type: SubmitButton,
          return: null
        }
      },
      enumerable: true
    })

    const info = extractReactFiberInfo(btn)
    expect(info).toEqual({
      componentName: 'SubmitButton',
      sourcePath: 'src/components/SubmitButton.tsx',
      lineNumber: 42,
      columnNumber: 9
    })

    const legacyEl = document.createElement('div')
    const Card = { displayName: 'PricingCard' }
    Object.defineProperty(legacyEl, '__reactInternalInstance$legacy', {
      value: {
        type: 'div',
        return: {
          type: Card,
          _debugSource: { fileName: 'src/PricingCard.tsx', lineNumber: 12, columnNumber: 4 }
        }
      },
      enumerable: true
    })
    expect(extractReactFiberInfo(legacyEl)).toEqual({
      componentName: 'PricingCard',
      sourcePath: 'src/PricingCard.tsx',
      lineNumber: 12,
      columnNumber: 4
    })
  })

  it('extracts all 16 key computedStyles properties', () => {
    expect(ELEMENT_GRAB_STYLE_KEYS).toHaveLength(16)
    expect(ELEMENT_GRAB_STYLE_KEYS).toEqual([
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
    ])

    const div = document.createElement('div')
    div.style.display = 'flex'
    div.style.position = 'relative'
    div.style.padding = '8px'
    div.style.zIndex = '20'
    document.body.appendChild(div)

    const styles = extractComputedStyles(div, window)
    expect(Object.keys(styles)).toEqual([...ELEMENT_GRAB_STYLE_KEYS])
    expect(styles.display).toBe('flex')
    expect(styles.position).toBe('relative')
    expect(styles.padding).toBe('8px')
    expect(styles.zIndex).toBe('20')
  })

  it('sanitizes outerHTML by stripping scripts, inline event handlers, javascript URIs, and input values', () => {
    const dirty =
      '<div onclick="alert(1)"><script>steal()</script><a href="javascript:evil()">Go</a><input type="password" value="secret123" /></div>'
    const { html, truncated } = sanitizeOuterHtmlSnippet(dirty)

    expect(truncated).toBe(false)
    expect(html).not.toContain('<script')
    expect(html).not.toContain('steal()')
    expect(html).not.toContain('onclick')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('secret123')
    expect(html).toContain('value="[redacted]"')

    const longRes = sanitizeOuterHtmlSnippet(`<div>${'a'.repeat(500)}</div>`, 40)
    expect(longRes.truncated).toBe(true)
    expect(longRes.html.length).toBeLessThanOrEqual(40)
  })

  it('extracts ARIA role, aria-label, and aria-labelledby text', () => {
    const heading = document.createElement('h2')
    heading.id = 'panel-heading'
    heading.textContent = 'Billing Summary'
    const section = document.createElement('section')
    section.setAttribute('role', 'region')
    section.setAttribute('aria-labelledby', 'panel-heading')
    document.body.append(heading, section)

    expect(extractAriaInfo(section)).toEqual({
      role: 'region',
      label: 'Billing Summary'
    })
  })

  it('walks DOM parent, child, and siblings with walkDomTarget', () => {
    document.body.innerHTML = `
      <div id="root">
        <span id="first">One</span>
        <span id="second">Two</span>
        <span id="third">Three</span>
      </div>
    `
    const root = document.getElementById('root')!
    const first = document.getElementById('first')!
    const second = document.getElementById('second')!
    const third = document.getElementById('third')!

    expect(walkDomTarget(root, 'child')).toBe(first)
    expect(walkDomTarget(first, 'next')).toBe(second)
    expect(walkDomTarget(second, 'next')).toBe(third)
    expect(walkDomTarget(second, 'prev')).toBe(first)
    expect(walkDomTarget(second, 'parent')).toBe(root)
  })

  it('supports Shift/Cmd multi-select, arrow DOM walk, and hover c/s shortcuts in controller', () => {
    document.body.innerHTML = `
      <section id="card">
        <button id="btn-a" aria-label="Save">Save</button>
        <button id="btn-b" aria-label="Cancel">Cancel</button>
      </section>
    `
    const card = document.getElementById('card')!
    const btnA = document.getElementById('btn-a')!
    const btnB = document.getElementById('btn-b')!

    const onHoverChange = vi.fn()
    const onSelect = vi.fn()
    const onCopyStructure = vi.fn()
    const onCopyScreenshot = vi.fn()
    const onCancel = vi.fn()

    const cleanup = installElementGrabController(document, window, {
      onHoverChange,
      onSelect,
      onCopyStructure,
      onCopyScreenshot,
      onCancel
    })

    // Hover btnA, then ArrowRight -> btnB, then ArrowUp -> card, then ArrowDown -> btnA
    btnA.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
    expect(onHoverChange).toHaveBeenLastCalledWith(btnA)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(onHoverChange).toHaveBeenLastCalledWith(btnB)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    expect(onHoverChange).toHaveBeenLastCalledWith(card)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(onHoverChange).toHaveBeenLastCalledWith(btnA)

    // Hover shortcut 'c' copies structure
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }))
    expect(onCopyStructure).toHaveBeenCalledTimes(1)
    expect(onCopyStructure.mock.calls[0][1]).toContain('#btn-a')

    // Hover shortcut 's' copies element screenshot
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }))
    expect(onCopyScreenshot).toHaveBeenCalledTimes(1)
    expect(onCopyScreenshot.mock.calls[0][0].selector).toBe('#btn-a')

    // Shift/Cmd multi-select toggles multiple elements
    btnA.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    expect(onSelect).toHaveBeenLastCalledWith(
      [expect.objectContaining({ selector: '#btn-a' })],
      true
    )

    btnB.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
    expect(onSelect).toHaveBeenLastCalledWith(
      [
        expect.objectContaining({ selector: '#btn-a' }),
        expect.objectContaining({ selector: '#btn-b' })
      ],
      true
    )

    // Escape cancels
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(onCancel).toHaveBeenCalledTimes(1)

    cleanup()
  })

  it('builds valid injectable guest script and gracefully falls back on screenshot capture in web', async () => {
    const script = buildElementGrabGuestScript({ browserTabId: 'tab-9' })
    expect(script).toContain('__reactFiber$')
    expect(script).toContain('__reactInternalInstance$')
    expect(script).toContain('__termulRemoveElementGrab')
    // Must parse as valid JavaScript
    expect(() => new Function(script)).not.toThrow()

    const fallbackShot = await captureElementScreenshot({ x: 10, y: 20, width: 100, height: 50 })
    expect(fallbackShot).toBeNull()

    const zeroBoundsShot = await captureElementScreenshot({ x: 0, y: 0, width: 0, height: 0 })
    expect(zeroBoundsShot).toBeNull()
  })

  it('registers sanitized metadata and enriches agent prompt from annotations', () => {
    const el = document.createElement('button')
    el.id = 'cta'
    el.setAttribute('aria-label', 'Deploy now')
    el.textContent = 'Deploy'
    document.body.appendChild(el)

    const payload = extractGrabbedElementPayload(el, window)
    const sanitized = sanitizeGrabbedElementPayload({
      ...payload,
      outerHTML: '<button id="cta" onclick="bad()">Deploy</button>'
    })
    registerElementGrabMetadata('ann-1', sanitized)
    expect(getElementGrabMetadata('ann-1')?.outerHTML).not.toContain('onclick')

    const formatted = formatGrabbedElementForAgent(sanitized)
    expect(formatted).toContain('#cta')
    expect(formatted).toContain('aria-label="Deploy now"')

    const annotation = {
      id: 'ann-1',
      browserTabId: 'tab-1',
      url: 'https://example.com',
      normalizedUrl: 'https://example.com',
      pageTitle: 'Example',
      type: 'element',
      geometry: {
        type: 'element',
        tagName: 'button',
        selector: '#cta',
        selectorConfidence: 'unique-id',
        attributes: {},
        textContent: 'Deploy',
        textTruncated: false,
        boundingBox: { x: 0, y: 0, width: 80, height: 32 }
      },
      intent: 'fix',
      severity: 'blocking',
      description: 'Make CTA wider',
      viewportWidth: 1280,
      viewportHeight: 800,
      schemaVersion: 1,
      createdAt: 1,
      updatedAt: 1
    } satisfies Annotation

    const enriched = buildAgentPromptFromAnnotations([annotation], '# Example\n1. Make CTA wider')
    expect(enriched).toContain('## Design Mode Element Details')
    expect(enriched).toContain('### Element:')
  })
})
