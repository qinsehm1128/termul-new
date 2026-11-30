import { Check, Copy } from 'lucide-react'
import React, { memo, useCallback, useMemo, useState } from 'react'
import { type Components, Streamdown } from 'streamdown'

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
  a: ({ href, children, ...props }) => (
    <a href={href} target="_blank" rel="noreferrer noopener" {...props}>
      {children}
    </a>
  )
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  streaming
}: {
  content: string
  streaming?: boolean
}) {
  return (
    <div className="qb-markdown">
      <Streamdown isAnimating={!!streaming} components={STREAMDOWN_COMPONENTS}>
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
