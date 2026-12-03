import { AlertTriangle, Check, Code2, Copy, Eye, Loader2, Maximize2, RefreshCw } from 'lucide-react'
import React, { useCallback, useContext, useEffect, useRef, useState } from 'react'
import {
  type BoardAppearance,
  buildMermaidConfig,
  detectAppearance,
  normalizeMermaidSvg,
  serializeMermaidRender
} from '@qb/core/mermaid'
import { HighlightText } from './HighlightText'
import { MediaLightboxContext } from './MediaLightbox'

type MermaidApi = {
  initialize: (config: Record<string, unknown>) => void
  render: (id: string, text: string, container?: Element) => Promise<{ svg: string }>
}

let mermaidLoader: Promise<MermaidApi> | null = null

async function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid')
      .then((mod) => (mod.default || mod) as unknown as MermaidApi)
      .catch((err) => {
        mermaidLoader = null
        throw err
      })
  }
  return mermaidLoader
}

let diagramSeq = 0

function useAppearance(): BoardAppearance {
  const [appearance, setAppearance] = useState<BoardAppearance>(() => detectAppearance())

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const sync = () => setAppearance(detectAppearance())
    sync()
    const obs = new MutationObserver(sync)
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-appearance', 'data-se-theme']
    })
    return () => obs.disconnect()
  }, [])

  return appearance
}

export interface MermaidDiagramProps {
  code: string
  streaming?: boolean
  highlightQuery?: string
  activeHighlight?: boolean
  /** Injectable renderer for unit tests without a browser SVG layout engine. */
  renderDiagram?: (code: string, appearance: BoardAppearance) => Promise<string>
}

export function MermaidDiagram({
  code,
  streaming,
  highlightQuery,
  activeHighlight,
  renderDiagram
}: MermaidDiagramProps) {
  const openLightbox = useContext(MediaLightboxContext)
  const appearance = useAppearance()
  const [svg, setSvg] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [rendering, setRendering] = useState(false)
  const [viewMode, setViewMode] = useState<'diagram' | 'source'>('diagram')
  const [copied, setCopied] = useState(false)
  const [retrySeq, setRetrySeq] = useState(0)
  const renderGenRef = useRef(0)

  const trimmed = code.trim()
  const queryMatchesCode = !!(highlightQuery?.trim() && trimmed.toLowerCase().includes(highlightQuery.trim().toLowerCase()))

  // When an active search jump specifically hits text inside this Mermaid source, switch to source to show highlight.
  useEffect(() => {
    if (activeHighlight && queryMatchesCode) {
      setViewMode('source')
    }
  }, [activeHighlight, queryMatchesCode])

  useEffect(() => {
    if (streaming || !trimmed) {
      setRendering(false)
      return
    }
    const myGen = ++renderGenRef.current
    setRendering(true)
    setError(null)

    const execute = async (): Promise<string> => {
      if (renderDiagram) return renderDiagram(trimmed, appearance)
      return serializeMermaidRender(async () => {
        const api = await loadMermaid()
        api.initialize(buildMermaidConfig(appearance))
        const id = `qb-mmd-${++diagramSeq}`
        let scratchHost: HTMLDivElement | undefined
        if (typeof document !== 'undefined' && document.body) {
          scratchHost = document.createElement('div')
          scratchHost.setAttribute('aria-hidden', 'true')
          scratchHost.style.cssText =
            'position:fixed;left:-99999px;top:-99999px;width:1200px;visibility:hidden;pointer-events:none;'
          document.body.appendChild(scratchHost)
        }
        try {
          const out = await api.render(id, trimmed, scratchHost)
          return normalizeMermaidSvg(out.svg)
        } finally {
          scratchHost?.remove()
          if (typeof document !== 'undefined') {
            document.getElementById(`d${id}`)?.remove()
            document.getElementById(id)?.remove()
          }
        }
      })
    }

    let cancelled = false
    void execute()
      .then((renderedSvg) => {
        if (cancelled || myGen !== renderGenRef.current) return
        setSvg(renderedSvg)
        setError(null)
        setRendering(false)
      })
      .catch((err: unknown) => {
        if (cancelled || myGen !== renderGenRef.current) return
        const msg = err instanceof Error ? err.message : String(err || '语法错误')
        console.warn('qin-board: mermaid render failed', msg)
        setSvg('')
        setError(msg.split('\n')[0]?.slice(0, 140) || '语法解析失败')
        setRendering(false)
      })

    return () => {
      cancelled = true
    }
  }, [trimmed, streaming, appearance, retrySeq, renderDiagram])

  const onCopy = useCallback(() => {
    if (!trimmed) return
    void navigator.clipboard?.writeText(trimmed).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    })
  }, [trimmed])

  const showSource = streaming || viewMode === 'source' || (!!error && !svg)
  const canOpenLightbox = !showSource && !!svg && !!openLightbox

  const headerBtn =
    'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground'

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-border/80 bg-[color-mix(in_srgb,var(--qb-page)_82%,var(--qb-surface))]">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-secondary/40 px-3 py-1 text-[11px] text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="font-mono uppercase tracking-wide">mermaid</span>
          {streaming ? (
            <span className="inline-flex items-center gap-1 text-[10.5px] text-primary">
              <Loader2 className="size-3 animate-spin" />
              <span>生成中…</span>
            </span>
          ) : rendering ? (
            <Loader2 className="size-3 animate-spin text-primary" aria-label="正在渲染图表" />
          ) : error ? (
            <span className="inline-flex items-center gap-1 truncate text-[10.5px] text-[var(--qb-wait)]" title={error}>
              <AlertTriangle className="size-3 shrink-0" />
              <span className="truncate">解析失败</span>
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!streaming && (svg || error) ? (
            <button
              type="button"
              onClick={() => setViewMode((m) => (m === 'diagram' ? 'source' : 'diagram'))}
              className={headerBtn}
              title={showSource ? '查看图表' : '查看源码'}
              aria-label={showSource ? '查看图表' : '查看源码'}
            >
              {showSource ? <Eye className="size-3" /> : <Code2 className="size-3" />}
              <span>{showSource ? '图表' : '源码'}</span>
            </button>
          ) : null}

          {error && !streaming ? (
            <button
              type="button"
              onClick={() => {
                setViewMode('diagram')
                setRetrySeq((n) => n + 1)
              }}
              className={headerBtn}
              title="重新渲染"
              aria-label="重新渲染"
            >
              <RefreshCw className="size-3" />
            </button>
          ) : null}

          {canOpenLightbox ? (
            <button
              type="button"
              onClick={() => openLightbox({ kind: 'svg', svg, title: 'Mermaid 流程图' })}
              className={headerBtn}
              title="放大查看"
              aria-label="放大查看"
            >
              <Maximize2 className="size-3" />
              <span className="hidden sm:inline">放大</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={onCopy}
            className={headerBtn}
            title="复制 Mermaid 源码"
            aria-label="复制 Mermaid 源码"
          >
            {copied ? <Check className="size-3 text-[var(--qb-run)]" /> : <Copy className="size-3" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      {showSource ? (
        <div className="space-y-1">
          {error ? (
            <div className="border-b border-border/40 bg-[color-mix(in_srgb,var(--qb-wait)_10%,transparent)] px-3 py-1.5 text-[11px] text-muted-foreground">
              流程图渲染失败，已自动展示源码：{error}
            </div>
          ) : null}
          <pre className="overflow-x-auto p-3 text-[12px] leading-relaxed">
            <code>
              <HighlightText text={trimmed} query={highlightQuery} active={activeHighlight} />
            </code>
          </pre>
        </div>
      ) : svg ? (
        <div
          role={openLightbox ? 'button' : undefined}
          tabIndex={openLightbox ? 0 : undefined}
          onClick={openLightbox ? () => openLightbox({ kind: 'svg', svg, title: 'Mermaid 流程图' }) : undefined}
          onKeyDown={
            openLightbox
              ? (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    openLightbox({ kind: 'svg', svg, title: 'Mermaid 流程图' })
                  }
                }
              : undefined
          }
          title={openLightbox ? '点击放大查看' : undefined}
          className={
            openLightbox
              ? 'qb-mermaid-svg w-full cursor-zoom-in overflow-x-auto bg-card/45 p-3 transition-colors hover:bg-card/70'
              : 'qb-mermaid-svg w-full overflow-x-auto bg-card/45 p-3'
          }
          // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG produced by trusted mermaid runtime with securityLevel=strict
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-muted-foreground">
          <Loader2 className="size-4 animate-spin text-primary" />
          <span>正在渲染图表…</span>
        </div>
      )}
    </div>
  )
}

export default MermaidDiagram
