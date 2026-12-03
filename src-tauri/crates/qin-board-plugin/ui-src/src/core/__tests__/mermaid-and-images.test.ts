import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MermaidDiagram } from '../../components/ai/MermaidDiagram'
import { createChatModel } from '../chat-model'
import {
  buildMermaidConfig,
  isDirectImageUrl,
  isMermaidLanguage,
  isWorkspaceImagePath,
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
    expect(dark.flowchart.htmlLabels).toBe(true)

    expect(light.securityLevel).toBe('strict')
    expect(light.themeVariables.darkMode).toBe(false)
    expect(light.themeVariables.primaryTextColor).not.toBe(dark.themeVariables.primaryTextColor)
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

describe('history image anchoring in chat-model', () => {
  it('attaches UserPrompt, ToolCall and unanchored RenderedImages to their exact messages', () => {
    const model = createChatModel()
    model.loadHistory(
      [
        { role: 'user', content: '看下这张截图' },
        { role: 'assistant', content: '我来检查工具输出', tool_calls: ['call_shot'] },
        { role: 'tool', content: 'ok', tool_data: { id: 'call_shot', name: 'screenshot', input: '{}' } },
        { role: 'assistant', content: '处理完成了' },
        { role: 'user', content: '第二轮问题' },
        { role: 'assistant', content: '这是最终结果' }
      ],
      {
        images: [
          {
            media_type: 'image/png',
            data: 'AAAA',
            label: 'user-shot.png',
            anchor: { UserPrompt: { ordinal: 0 } }
          },
          {
            media_type: 'image/jpeg',
            data: 'BBBB',
            label: 'tool-shot.jpg',
            anchor: { ToolCall: { id: 'call_shot' } }
          },
          {
            media_type: 'image/webp',
            data: 'CCCC',
            label: 'tail.webp',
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

    const lastAssistant = items.find((it) => it.kind === 'assistant' && it.text === '这是最终结果')
    expect(lastAssistant?.kind === 'assistant' && lastAssistant.images).toEqual([
      { name: 'tail.webp', mediaType: 'image/webp', dataUrl: 'data:image/webp;base64,CCCC' }
    ])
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
            anchor: { tool_call: { id: 'c1' } }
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
