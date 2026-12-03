import { Check, Copy, ImageOff, Loader2 } from 'lucide-react'
import React, { createContext, memo, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { type Components, Streamdown } from 'streamdown'
import { type FilesApi, parseFileRef, relativeToRoot } from '@qb/core/files'
import { isDirectImageUrl, isMermaidLanguage, isWorkspaceImagePath } from '@qb/core/mermaid'
import { highlightReactNode } from './HighlightText'
import { MediaLightboxContext } from './MediaLightbox'

/** Opens a workspace file preview; provided by the chat view, absent elsewhere. */
export const FileLinkContext = createContext<((path: string, line: number | null) => void) | null>(null)

/** Provides read-only workspace access for Markdown inline images using local/relative paths. */
export const WorkspaceImageContext = createContext<{ root: string | null; api: FilesApi | null }>({
  root: null,
  api: null
})

const MarkdownMetaContext = createContext<{
  streaming?: boolean
  highlightQuery?: string
  activeHighlight?: boolean
}>({})

const LazyMermaidDiagram = React.lazy(() => import('./MermaidDiagram'))

function MermaidFallback({ code }: { code: string }) {
  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-border/80 bg-[color-mix(in_srgb,var(--qb-page)_82%,var(--qb-surface))]">
      <div className="flex items-center gap-2 border-b border-border/60 bg-secondary/40 px-3 py-1 text-[11px] text-muted-foreground">
        <span className="font-mono uppercase tracking-wide">mermaid</span>
        <Loader2 className="size-3 animate-spin text-primary" />
        <span>加载图表引擎…</span>
      </div>
      <pre className="max-h-48 overflow-auto p-3 text-[11.5px] leading-relaxed text-muted-foreground">{code}</pre>
    </div>
  )
}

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
  const meta = useContext(MarkdownMetaContext)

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

  if (isMermaidLanguage(lang)) {
    return (
      <React.Suspense fallback={<MermaidFallback code={raw} />}>
        <LazyMermaidDiagram
          code={raw}
          streaming={meta.streaming}
          highlightQuery={meta.highlightQuery}
          activeHighlight={meta.activeHighlight}
        />
      </React.Suspense>
    )
  }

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

function MarkdownImage({
  src,
  alt,
  title
}: React.ComponentProps<'img'> & Record<string, unknown>) {
  const openLightbox = useContext(MediaLightboxContext)
  const { root, api } = useContext(WorkspaceImageContext)
  const rawSrc = typeof src === 'string' ? src.trim() : ''
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(() =>
    isDirectImageUrl(rawSrc) ? rawSrc : null
  )
  const [failed, setFailed] = useState(false)
  const [loadingLocal, setLoadingLocal] = useState(false)

  useEffect(() => {
    setFailed(false)
    if (!rawSrc) {
      setResolvedSrc(null)
      setLoadingLocal(false)
      return
    }
    if (isDirectImageUrl(rawSrc)) {
      setResolvedSrc(rawSrc)
      setLoadingLocal(false)
      return
    }
    if (isWorkspaceImagePath(rawSrc) && root && api) {
      let cancelled = false
      setLoadingLocal(true)
      setResolvedSrc(null)
      const rel = relativeToRoot(root, rawSrc.split(/[?#]/)[0])
      api
        .readFile(root, rel)
        .then((res) => {
          if (cancelled) return
          if (res.kind === 'image' && res.data_url) {
            setResolvedSrc(res.data_url)
          } else {
            setFailed(true)
          }
          setLoadingLocal(false)
        })
        .catch(() => {
          if (cancelled) return
          setFailed(true)
          setLoadingLocal(false)
        })
      return () => {
        cancelled = true
      }
    }
    setResolvedSrc(rawSrc)
    setLoadingLocal(false)
  }, [rawSrc, root, api])

  if (loadingLocal) {
    return (
      <span className="my-2 inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5 text-[11.5px] text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin text-primary" />
        <span>{alt || '加载图片…'}</span>
      </span>
    )
  }

  if (failed || !resolvedSrc) {
    return (
      <span className="my-2 inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-secondary/45 px-2.5 py-1.5 text-[11.5px] text-muted-foreground">
        <ImageOff className="size-3.5 shrink-0" />
        <span className="truncate">{alt || rawSrc || '图片无法加载'}</span>
      </span>
    )
  }

  return (
    <img
      src={resolvedSrc}
      alt={alt || ''}
      title={title || (openLightbox ? '点击放大查看' : alt)}
      loading="lazy"
      onError={() => setFailed(true)}
      onClick={
        openLightbox
          ? () => openLightbox({ kind: 'image', src: resolvedSrc, alt: alt || title || undefined })
          : undefined
      }
      className={
        openLightbox
          ? 'my-2 block max-h-80 max-w-full cursor-zoom-in rounded-xl border border-border/60 bg-background/40 object-contain transition-opacity hover:opacity-95'
          : 'my-2 block max-h-80 max-w-full rounded-xl border border-border/60 bg-background/40 object-contain'
      }
    />
  )
}

const STREAMDOWN_COMPONENTS: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  inlineCode: InlineCode as Components['inlineCode'],
  img: MarkdownImage as Components['img'],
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
    img: MarkdownImage as Components['img'],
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
  const meta = useMemo(
    () => ({ streaming, highlightQuery: trimmedQuery, activeHighlight }),
    [streaming, trimmedQuery, activeHighlight]
  )

  return (
    <MarkdownMetaContext.Provider value={meta}>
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
    </MarkdownMetaContext.Provider>
  )
})
