import React from 'react'
import { splitHighlightSegments } from '@qb/core/chat-nav'

export function HighlightText({
  text,
  query,
  active
}: {
  text: string
  query?: string
  active?: boolean
}) {
  if (!query || !query.trim() || !text) return <>{text}</>
  const segs = splitHighlightSegments(text, query)
  if (segs.length === 1 && !segs[0].hit) return <>{text}</>
  const cls = active ? 'qb-search-hit qb-search-hit-active' : 'qb-search-hit'
  return (
    <>
      {segs.map((seg, idx) =>
        seg.hit ? (
          <mark key={idx} className={cls}>
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        )
      )}
    </>
  )
}

/** Recursively wraps matching text inside React children without mutating the DOM. */
export function highlightReactNode(
  node: React.ReactNode,
  query?: string,
  active?: boolean
): React.ReactNode {
  if (!query || !query.trim() || node == null || typeof node === 'boolean') return node
  if (typeof node === 'string') {
    const segs = splitHighlightSegments(node, query)
    if (segs.length === 1 && !segs[0].hit) return node
    const cls = active ? 'qb-search-hit qb-search-hit-active' : 'qb-search-hit'
    return segs.map((seg, idx) =>
      seg.hit ? (
        <mark key={idx} className={cls}>
          {seg.text}
        </mark>
      ) : (
        <React.Fragment key={idx}>{seg.text}</React.Fragment>
      )
    )
  }
  if (Array.isArray(node)) {
    return node.map((child, idx) => {
      const next = highlightReactNode(child, query, active)
      if (next === child) return child
      return <React.Fragment key={idx}>{next}</React.Fragment>
    })
  }
  if (React.isValidElement(node)) {
    const props = node.props as { children?: React.ReactNode }
    if (props && props.children != null) {
      const nextChildren = highlightReactNode(props.children, query, active)
      if (nextChildren !== props.children) {
        return React.cloneElement(node, undefined, nextChildren)
      }
    }
  }
  return node
}
