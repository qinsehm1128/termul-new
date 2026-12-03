import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { FileLinkContext, FileRevealContext, MarkdownRenderer } from '../../components/ai/MarkdownRenderer'
import { MermaidDiagram } from '../../components/ai/MermaidDiagram'
import { createChatModel } from '../chat-model'
import { createFilesApi, splitTextWithFileRefs } from '../files'
import {
  buildMermaidConfig,
  isDirectImageUrl,
  isMermaidLanguage,
  isWorkspaceImagePath,
  normalizeMermaidSvg,
  serializeMermaidRender
} from '../mermaid'

describe('mermaid helpers & theme config', () => {
  it('recognizes mermaid and mmd fence languages case-insensitively', () => {
    expect(isMermaidLanguage('mermaid')).toBe(true)
    expect(isMermaidLanguage('MERMAID')).toBe(true)
    expect(isMermaidLanguage(' mmd ')).toBe(true)
    expect(isMermaidLanguage('typescript')).toBe(false)
    expect(isMermaidLanguage('')).toBe(false)
  })

  it('builds strict, CJK-ready Mermaid configs for both dark and light themes', () => {
    const dark = buildMermaidConfig('dark') as any
    const light = buildMermaidConfig('light') as any

    expect(dark.securityLevel).toBe('strict')
    expect(dark.suppressErrorRendering).toBe(true)
    expect(dark.themeVariables.darkMode).toBe(true)
    expect(dark.fontFamily).toContain('PingFang SC')
    expect(dark.flowchart.htmlLabels).toBe(false)

    expect(light.securityLevel).toBe('strict')
    expect(light.themeVariables.darkMode).toBe(false)
    expect(light.themeVariables.primaryTextColor).not.toBe(dark.themeVariables.primaryTextColor)
  })

  it('normalizes Mermaid SVG dimensions from viewBox so WKWebView never collapses width=100%', () => {
    const raw = '<svg id="m1" width="100%" viewBox="0 0 420.4 260.2" style="max-width: 420.4px;"><g/></svg>'
    const norm = normalizeMermaidSvg(raw)
    expect(norm).toContain('width="421"')
    expect(norm).toContain('height="261"')
    expect(norm).toContain('max-width:100%;height:auto;')
  })

  it('routes ```mermaid, inline code file paths and plain-text local paths through MarkdownRenderer', () => {
    const md = [
      '请看 `/Users/qs/demo/a.ts:12` 以及 /Users/qs/demo/report.md。',
      '',
      '外链：[文档](https://example.com/docs)',
      '',
      '```mermaid',
      'flowchart TD',
      '  A[开始] --> B[结束]',
      '```'
    ].join('\n')
    const desktopHtml = renderToStaticMarkup(
      React.createElement(
        FileRevealContext.Provider,
        { value: () => {} },
        React.createElement(
          FileLinkContext.Provider,
          { value: () => {} },
          React.createElement(MarkdownRenderer, { content: md })
        )
      )
    )
    // Both inline-code and plain-text paths render interactive FileChips with Preview, Finder & Copy
    expect(desktopHtml).toContain('title="预览本地文件"')
    expect(desktopHtml).toContain('title="在 Finder 中显示"')
    expect(desktopHtml).toContain('title="复制路径"')
    expect(desktopHtml).toContain('/Users/qs/demo/report.md')
    // Mermaid fence enters lazy Mermaid fallback (not generic CodeBlockCard)
    expect(desktopHtml).toContain('加载图表引擎…')
    // External link rendered properly
    expect(desktopHtml).toContain('href="https://example.com/docs"')

    // Remote/iOS client (FileRevealContext = null) hides desktop-only Finder button
    const remoteHtml = renderToStaticMarkup(
      React.createElement(
        FileLinkContext.Provider,
        { value: () => {} },
        React.createElement(MarkdownRenderer, { content: '查看 `/Users/qs/demo/a.ts:12`' })
      )
    )
    expect(remoteHtml).toContain('title="预览本地文件"')
    expect(remoteHtml).not.toContain('title="在 Finder 中显示"')
  })

  it('serializes concurrent renders and recovers after a render error', async () => {
    const events: string[] = []
    let active = 0
    let maxActive = 0

    const p1 = serializeMermaidRender(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      events.push('start-1')
      await new Promise((r) => setTimeout(r, 15))
      events.push('end-1')
      active -= 1
      return 'svg-1'
    })

    const p2 = serializeMermaidRender(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      events.push('start-2')
      active -= 1
      throw new Error('syntax error')
    })

    const p3 = serializeMermaidRender(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      events.push('start-3')
      active -= 1
      return 'svg-3'
    })

    await expect(p1).resolves.toBe('svg-1')
    await expect(p2).rejects.toThrow('syntax error')
    await expect(p3).resolves.toBe('svg-3')
    expect(maxActive).toBe(1)
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'start-3'])
  })

  it('renders source preview without invoking mermaid while streaming', () => {
    const html = renderToStaticMarkup(
      React.createElement(MermaidDiagram, {
        code: 'flowchart TD\n  A[开始] --> B{是否通过}',
        streaming: true
      })
    )
    expect(html).toContain('mermaid')
    expect(html).toContain('生成中…')
    expect(html).toContain('开始')
  })
})

describe('markdown image source classification', () => {
  it('classifies direct URLs and workspace image paths safely', () => {
    expect(isDirectImageUrl('https://example.com/a.png')).toBe(true)
    expect(isDirectImageUrl('http://127.0.0.1:8080/x.webp')).toBe(true)
    expect(isDirectImageUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true)
    expect(isDirectImageUrl('blob:https://example.com/123')).toBe(true)
    expect(isDirectImageUrl('javascript:alert(1)')).toBe(false)

    expect(isWorkspaceImagePath('./shots/demo.png')).toBe(true)
    expect(isWorkspaceImagePath('assets/flow.svg?v=1')).toBe(true)
    expect(isWorkspaceImagePath('/Users/qs/project/shot.jpg')).toBe(true)
    expect(isWorkspaceImagePath('https://example.com/a.png')).toBe(false)
    expect(isWorkspaceImagePath('src/App.tsx')).toBe(false)
    expect(isWorkspaceImagePath('javascript:alert(1).png')).toBe(false)
  })
})

describe('history image anchoring & anti-pollution in chat-model', () => {
  it('attaches kind=user_prompt and kind=tool_call RenderedImages accurately and drops unanchored/compacted ones', () => {
    const model = createChatModel()
    model.loadHistory(
      [
        { role: 'user', content: '[window-turn-complete] ape [session:s1] · outcome=completed · turn=1\nTask: done' },
        { role: 'user', content: '看下这张截图' },
        { role: 'assistant', content: '我来检查工具输出', tool_calls: ['call_shot'] },
        { role: 'tool', content: 'ok', tool_data: { id: 'call_shot', name: 'screenshot', input: '{}' } },
        { role: 'assistant', content: '处理完成了' },
        { role: 'user', content: '第二轮纯文字问题' },
        { role: 'assistant', content: '这是最新纯文字回复' }
      ],
      {
        images: [
          {
            media_type: 'image/png',
            data: 'AAAA',
            label: 'user-shot.png',
            // ordinal 0 was the folded system-injected user message, so '看下这张截图' is ordinal 1
            anchor: { kind: 'user_prompt', ordinal: 1 }
          },
          {
            media_type: 'image/jpeg',
            data: 'BBBB',
            label: 'tool-shot.jpg',
            anchor: { kind: 'tool_call', id: 'call_shot' }
          },
          {
            media_type: 'image/webp',
            data: 'COMPACTED_OLD_1',
            label: 'old-compacted.webp',
            anchor: { kind: 'tool_call', id: 'call_compacted_away' }
          },
          {
            media_type: 'image/webp',
            data: 'UNANCHORED_OLD_2',
            label: 'unanchored.webp',
            anchor: null
          }
        ]
      }
    )

    const items = model.snapshot().items
    const firstUser = items.find((it) => it.kind === 'user' && it.text === '看下这张截图')
    expect(firstUser?.kind === 'user' && firstUser.images).toEqual([
      { name: 'user-shot.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' }
    ])

    const afterToolAssistant = items.find((it) => it.kind === 'assistant' && it.text === '处理完成了')
    expect(afterToolAssistant?.kind === 'assistant' && afterToolAssistant.images).toEqual([
      { name: 'tool-shot.jpg', mediaType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,BBBB' }
    ])

    // Latest pure-text assistant reply MUST NOT receive compacted or unanchored historical images
    const lastAssistant = items.find((it) => it.kind === 'assistant' && it.text === '这是最新纯文字回复')
    expect(lastAssistant?.kind === 'assistant' && lastAssistant.images).toBeUndefined()
  })

  it('prevents full side_pane_images snapshots from polluting a streaming text-only reply while attaching new live tool images', () => {
    const model = createChatModel()
    model.loadHistory(
      [
        { role: 'user', content: '历史截图' },
        { role: 'assistant', content: '看到了' }
      ],
      {
        images: [
          {
            media_type: 'image/png',
            data: 'HIST_IMG',
            label: 'old.png',
            anchor: { kind: 'user_prompt', ordinal: 0 }
          }
        ]
      }
    )

    // New text-only turn starts streaming
    model.addUser('纯文字提问')
    model.apply({ ev: 'text_delta', text: '这是新的纯文字回复' })

    // Server sends a side_pane_images snapshot containing historical/unanchored images
    const changed = model.apply({
      ev: 'side_pane_images',
      images: [
        { media_type: 'image/png', data: 'HIST_IMG', label: 'old.png', anchor: { kind: 'user_prompt', ordinal: 0 } },
        { media_type: 'image/png', data: 'ORPHAN_IMG', label: 'orphan.png', anchor: null },
        { media_type: 'image/png', data: 'MISSING_TOOL_IMG', label: 'old-tool.png', anchor: { kind: 'tool_call', id: 'gone' } }
      ]
    })
    expect(changed).toBe(false)

    const streamingAssistant = model.snapshot().items.find(
      (it) => it.kind === 'assistant' && it.text === '这是新的纯文字回复'
    )
    expect(streamingAssistant?.kind === 'assistant' && streamingAssistant.images).toBeUndefined()

    // Live tool in the current turn produces a brand-new image -> attaches right after that tool and deduplicates
    model.apply({ ev: 'tool_start', call_id: 'live_shot_1', name: 'read' })
    model.apply({ ev: 'tool_done', call_id: 'live_shot_1', name: 'read', output: 'ok' })
    expect(
      model.apply({
        ev: 'side_pane_images',
        images: [
          {
            media_type: 'image/png',
            data: 'LIVE_NEW_IMG',
            label: 'fresh.png',
            anchor: { kind: 'tool_call', id: 'live_shot_1' }
          }
        ]
      })
    ).toBe(true)
    // Duplicate delivery of the exact same live image is ignored
    expect(
      model.apply({
        ev: 'side_pane_images',
        images: [
          {
            media_type: 'image/png',
            data: 'LIVE_NEW_IMG',
            label: 'fresh.png',
            anchor: { kind: 'tool_call', id: 'live_shot_1' }
          }
        ]
      })
    ).toBe(false)

    const liveImgs = model
      .snapshot()
      .items.filter((it) => it.kind === 'assistant' && it.images?.some((img) => img.name === 'fresh.png'))
    expect(liveImgs).toHaveLength(1)
  })

  it('inserts an inline assistant image item when ToolCall is not followed by assistant text', () => {
    const model = createChatModel()
    model.loadHistory(
      [
        { role: 'user', content: '截个图' },
        { role: 'assistant', content: '', tool_calls: ['c1'] },
        { role: 'tool', content: 'done', tool_data: { id: 'c1', name: 'capture', input: '{}' } }
      ],
      {
        images: [
          {
            media_type: 'image/png',
            data: 'DDDD',
            label: 'capture.png',
            anchor: { kind: 'tool_call', id: 'c1' }
          }
        ]
      }
    )

    const items = model.snapshot().items
    const imgAssistant = items.find((it) => it.kind === 'assistant' && it.images?.length)
    expect(imgAssistant?.kind === 'assistant' && imgAssistant.images?.[0]).toEqual({
      name: 'capture.png',
      mediaType: 'image/png',
      dataUrl: 'data:image/png;base64,DDDD'
    })
  })
})

describe('plain-text local path parsing & host file/url APIs', () => {
  it('extracts absolute, tilde and relative file paths while ignoring URLs, versions and trailing punctuation', () => {
    const segs = splitTextWithFileRefs(
      '版本 v0.15.88 与 0.2.12，结果见 /Users/qs/Desktop/report.xlsx、~/notes/plan.md:18，以及 src/core/files.ts:42。不要误伤 https://example.com/a/b.ts 或 a/b。'
    )
    const files = segs.filter((s) => s.kind === 'file')
    expect(files).toEqual([
      { kind: 'file', text: '/Users/qs/Desktop/report.xlsx', path: '/Users/qs/Desktop/report.xlsx', line: null },
      { kind: 'file', text: '~/notes/plan.md:18', path: '~/notes/plan.md', line: 18 },
      { kind: 'file', text: 'src/core/files.ts:42', path: 'src/core/files.ts', line: 42 }
    ])
  })

  it('forwards openUrl, filePreview, revealFile and openFile over transport.files', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const api = createFilesApi({
      files: async (method, params) => {
        calls.push({ method, params })
        return { ok: true }
      }
    })
    await api.openUrl('https://example.com')
    await api.filePreview('/Users/qs/a.md', '/repo')
    await api.revealFile('/Users/qs/a.md', '/repo')
    await api.openFile('/Users/qs/a.pdf', null)
    expect(calls).toEqual([
      { method: 'open_url', params: { url: 'https://example.com' } },
      { method: 'file_preview', params: { root: '/repo', path: '/Users/qs/a.md' } },
      { method: 'reveal_file', params: { root: '/repo', path: '/Users/qs/a.md' } },
      { method: 'open_file', params: { path: '/Users/qs/a.pdf' } }
    ])
  })
})
