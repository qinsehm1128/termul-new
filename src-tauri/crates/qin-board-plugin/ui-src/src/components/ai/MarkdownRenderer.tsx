import { Check, Copy } from 'lucide-react'
import React, { createContext, memo, useCallback, useContext, useMemo, useState } from 'react'
import { type Components, Streamdown } from 'streamdown'
import { parseFileRef } from '@qb/core/files'
import { highlightReactNode } from './HighlightText'

/** Opens a workspace file preview; provided by the chat view, absent elsewhere. */
export const FileLinkContext = createContext<((path: string, line: number | null) => void) | null>(null)

function InlineCode({ children, className, ...rest }: React.ComponentProps<'code'> & Record<string, unknown>) {
  const open = useContext(FileLinkContext)
  const text = typeof children === 'string' ? children : extractCodeText(children as React.ReactNode)
  const ref = open ? parseFileRef(text) : null
  delete (rest as Record<string, unknown>).node
  if (!open || !ref) {
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    )
  }
  return (
    <code
      role="button"
      tabIndex={0}
      title="预览文件"
      onClick={() => open(ref.path, ref.line)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          open(ref.path, ref.line)
        }
      }}
      className={`${className || ''} cursor-pointer underline decoration-primary/40 decoration-dotted underline-offset-2 hover:text-primary hover:decoration-primary`}
    >
      {children}
    </code>
  )
}

function extractCodeText(node: React.ReactNode): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractCodeText).join('')
  if (React.isValidElement(node)) {
    return extractCodeText((node.props as { children?: React.ReactNode }).children)
  }
  return ''
}

function CodeBlock({ children }: { children?: React.ReactNode }) {
  const [copied, setCopied] = useState(false)

  const { lang, raw } = useMemo(() => {
    let language = ''
    if (React.isValidElement(children)) {
      const cls = String((children.props as { className?: string }).className || '')
      const m = /language-([^\s]+)/.exec(cls)
      if (m) language = m[1]
    }
    return { lang: language, raw: extractCodeText(children).replace(/\n$/, '') }
  }, [children])

  const onCopy = useCallback(() => {
    if (!raw) return
    void navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    })
  }, [raw])

  return (
    <div className="my-2.5 overflow-hidden rounded-lg border border-border/80 bg-[color-mix(in_srgb,var(--qb-page)_82%,var(--qb-surface))]">
      <div className="flex items-center justify-between border-b border-border/60 bg-secondary/40 px-3 py-1 text-[11px] text-muted-foreground">
        <span className="font-mono uppercase tracking-wide">{lang || 'code'}</span>
        <button
          type="button"
          onClick={onCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          title="复制代码"
          aria-label="复制代码"
        >
          {copied ? <Check className="size-3 text-[var(--qb-run)]" /> : <Copy className="size-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3 text-[12px] leading-relaxed">{children}</pre>
    </div>
  )
}

const STREAMDOWN_COMPONENTS: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  inlineCode: InlineCode as Components['inlineCode'],
  a: ({ href, children, ...props }) => (
    <a href={href} target="_blank" rel="noreferrer noopener" {...props}>
      {children}
    </a>
  )
}

function buildHighlightedComponents(query: string, active?: boolean): Components {
  const wrap =
    <K extends keyof React.JSX.IntrinsicElements>(Tag: K) =>
    ({ children, node: _node, ...props }: any) => {
      const El = Tag as any
      return <El {...props}>{highlightReactNode(children, query, active)}</El>
    }
  return {
    pre: ({ children }) => <CodeBlock>{highlightReactNode(children, query, active)}</CodeBlock>,
    inlineCode: (({ children, ...props }: any) => (
      <InlineCode {...props}>{highlightReactNode(children, query, active)}</InlineCode>
    )) as Components['inlineCode'],
    a: ({ href, children, node: _node, ...props }: any) => (
      <a href={href} target="_blank" rel="noreferrer noopener" {...props}>
        {highlightReactNode(children, query, active)}
      </a>
    ),
    p: wrap('p'),
    li: wrap('li'),
    td: wrap('td'),
    th: wrap('th'),
    blockquote: wrap('blockquote'),
    h1: wrap('h1'),
    h2: wrap('h2'),
    h3: wrap('h3'),
    h4: wrap('h4'),
    h5: wrap('h5'),
    h6: wrap('h6'),
    strong: wrap('strong'),
    em: wrap('em'),
    del: wrap('del')
  }
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  streaming,
  highlightQuery,
  activeHighlight
}: {
  content: string
  streaming?: boolean
  highlightQuery?: string
  activeHighlight?: boolean
}) {
  const trimmedQuery = !streaming && highlightQuery ? highlightQuery.trim() : ''
  const components = useMemo(
    () => (trimmedQuery ? buildHighlightedComponents(trimmedQuery, activeHighlight) : STREAMDOWN_COMPONENTS),
    [trimmedQuery, activeHighlight]
  )

  return (
    <div className="qb-markdown">
      <Streamdown isAnimating={!!streaming} components={components}>
        {content}
      </Streamdown>
      {streaming ? (
        <span
          className="ml-0.5 inline-block h-[13px] w-[6px] translate-y-[2px] rounded-[2px] bg-primary/80 animate-pulse"
          aria-hidden="true"
        />
      ) : null}
    </div>
  )
})
