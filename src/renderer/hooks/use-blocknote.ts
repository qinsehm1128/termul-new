import { codeBlockOptions } from '@blocknote/code-block'
import {
  BlockNoteEditor,
  BlockNoteSchema,
  createCodeBlockSpec,
  createExtension,
  defaultBlockSpecs
} from '@blocknote/core'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { mermaidBlockSpec } from '@/components/editor/mermaid-block-spec'
import type { TocHeading } from '@/hooks/use-toc-headings'
import { requestSaveEditorFile } from '@/lib/editor-save'
import { isTauriContext, resolveTauriAssetPath } from '@/lib/tauri-runtime'

function convertMermaidBlocks(
  blocks: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return blocks.map((block) => {
    if (
      block.type === 'codeBlock' &&
      (block.props as Record<string, string> | undefined)?.language === 'mermaid'
    ) {
      const source = Array.isArray(block.content)
        ? block.content
            .map((c: Record<string, unknown>) => {
              if (c.type === 'text') return String(c.text ?? '')
              if (c.type === 'hardBreak') return '\n'
              return ''
            })
            .join('')
        : ''
      return {
        ...block,
        type: 'mermaid',
        props: { source },
        content: undefined
      }
    }
    if (Array.isArray(block.children) && block.children.length > 0) {
      return {
        ...block,
        children: convertMermaidBlocks(block.children as Array<Record<string, unknown>>)
      }
    }
    return block
  })
}

type MarkdownImageReference = { index: number; url: string }

export function extractMarkdownImageReferences(markdown: string): string[] {
  const references: MarkdownImageReference[] = []
  const markdownImage = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))/g
  const htmlImage = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi

  for (const match of markdown.matchAll(markdownImage)) {
    const url = match[1] ?? match[2]
    if (url) references.push({ index: match.index ?? 0, url })
  }
  for (const match of markdown.matchAll(htmlImage)) {
    const url = match[1] ?? match[2] ?? match[3]
    if (url) references.push({ index: match.index ?? 0, url })
  }

  return references.sort((a, b) => a.index - b.index).map(({ url }) => url)
}

export function restoreMarkdownImageUrls(
  blocks: Array<Record<string, unknown>>,
  references: string[],
  cursor = { value: 0 }
): Array<Record<string, unknown>> {
  return blocks.map((block) => {
    let restored = block
    if (block.type === 'image' && references[cursor.value]) {
      restored = {
        ...restored,
        props: {
          ...(block.props as Record<string, unknown> | undefined),
          url: references[cursor.value]
        }
      }
      cursor.value += 1
    }
    if (Array.isArray(restored.children) && restored.children.length > 0) {
      restored = {
        ...restored,
        children: restoreMarkdownImageUrls(
          restored.children as Array<Record<string, unknown>>,
          references,
          cursor
        )
      }
    }
    return restored
  })
}

function isExternalImageUrl(url: string): boolean {
  return /^(?:https?:|data:|blob:|asset:|tauri:)/i.test(url)
}

function localPathFromFileUrl(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'file:') return null
    const path = decodeURIComponent(parsed.pathname)
    return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path
  } catch {
    return null
  }
}

export async function resolveImageFileUrl(url: string, markdownPath: string): Promise<string> {
  if (!isTauriContext() || !url || isExternalImageUrl(url)) return url

  const fileUrlPath = localPathFromFileUrl(url)
  const localPath = fileUrlPath ?? url
  return resolveTauriAssetPath(localPath, markdownPath)
}

interface UseBlockNoteOptions {
  filePath: string
  initialMarkdown: string
  onChange: (markdown: string) => void
}

interface UseBlockNoteResult {
  editor: BlockNoteEditor<any, any, any>
  replaceContent: (markdown: string) => void
  flushPendingContent: () => Promise<void>
  /** Capture current body markdown without calling onChange (clears debounce). */
  capturePendingContent: () => Promise<string | null>
  getHeadings: () => TocHeading[]
  subscribeDocumentChange: (listener: () => void) => () => void
  getDocumentVersion: () => number
  scrollToBlock: (blockId: string) => void
}

export function useBlockNote(options: UseBlockNoteOptions): UseBlockNoteResult {
  const onChangeRef = useRef(options.onChange)
  const filePathRef = useRef(options.filePath)
  const initialMarkdownRef = useRef(options.initialMarkdown)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Guard to suppress onChange during programmatic replaceBlocks calls
  const isReplacingRef = useRef(false)
  // Incrementing token to discard stale replace results
  const replaceTokenRef = useRef(0)
  const documentListenersRef = useRef(new Set<() => void>())
  const documentVersionRef = useRef(0)

  const subscribeDocumentChange = useCallback((listener: () => void) => {
    documentListenersRef.current.add(listener)
    return () => {
      documentListenersRef.current.delete(listener)
    }
  }, [])

  const getDocumentVersion = useCallback(() => documentVersionRef.current, [])

  const notifyDocumentChange = useCallback(() => {
    documentVersionRef.current += 1
    for (const listener of documentListenersRef.current) listener()
  }, [])

  onChangeRef.current = options.onChange
  filePathRef.current = options.filePath

  const saveShortcutExtension = useMemo(
    () =>
      createExtension(() => ({
        key: 'seSaveShortcut',
        keyboardShortcuts: {
          'Mod-s': () => {
            void requestSaveEditorFile(filePathRef.current)
            return true
          }
        }
      }))(),
    []
  )

  const editor = useMemo(() => {
    const schema = BlockNoteSchema.create({
      blockSpecs: {
        ...defaultBlockSpecs,
        codeBlock: createCodeBlockSpec(codeBlockOptions),
        mermaid: mermaidBlockSpec()
      }
    })
    return BlockNoteEditor.create({
      schema,
      extensions: [saveShortcutExtension],
      resolveFileUrl: (url) => resolveImageFileUrl(url, filePathRef.current)
    })
  }, [saveShortcutExtension])

  // Reclaim the ProseMirror view when the editor instance changes or the hook
  // unmounts. Without `destroy()` the DOM observers, plugins, and full markdown
  // document stay reachable after the editor closes.
  useEffect(() => {
    const tiptap = (editor as unknown as { _tiptapEditor?: { destroy?: () => void } })._tiptapEditor
    return () => {
      try {
        tiptap?.destroy?.()
      } catch {
        // Best-effort teardown: a partially-constructed editor may not be destructible.
      }
    }
  }, [editor])

  const runReplace = useCallback(
    async (markdown: string, token: number): Promise<void> => {
      try {
        isReplacingRef.current = true
        const blocks = await editor.tryParseMarkdownToBlocks(markdown)
        if (token !== replaceTokenRef.current) return
        const parsedBlocks = blocks as Array<Record<string, unknown>>
        const processedBlocks = restoreMarkdownImageUrls(
          convertMermaidBlocks(parsedBlocks),
          extractMarkdownImageReferences(markdown)
        )
        if (token !== replaceTokenRef.current) return
        editor.replaceBlocks(editor.document, processedBlocks)
        notifyDocumentChange()
      } catch {
        // Failed to parse markdown
      } finally {
        if (token === replaceTokenRef.current) {
          requestAnimationFrame(() => {
            isReplacingRef.current = false
          })
        }
      }
    },
    [editor, notifyDocumentChange]
  )

  // Load initial markdown content
  // biome-ignore lint/correctness/useExhaustiveDependencies: editor identity is stable; deps track content only
  useEffect(() => {
    const token = ++replaceTokenRef.current
    void runReplace(initialMarkdownRef.current, token)
  }, [editor, runReplace])

  // Set up change listener
  useEffect(() => {
    const unsubscribe = editor.onChange(async () => {
      // Skip onChange events triggered by programmatic content replacement
      if (isReplacingRef.current) return

      notifyDocumentChange()
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }
      debounceTimerRef.current = setTimeout(async () => {
        if (isReplacingRef.current) return
        try {
          const markdown = await editor.blocksToMarkdownLossy(editor.document)
          onChangeRef.current(markdown)
        } catch {
          // Failed to convert to markdown
        }
      }, 300)
    })

    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }
      if (typeof unsubscribe === 'function') {
        unsubscribe()
      }
      documentListenersRef.current.clear()
    }
  }, [editor, notifyDocumentChange])

  const replaceContent = useCallback(
    async (markdown: string) => {
      const token = ++replaceTokenRef.current
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }
      await runReplace(markdown, token)
    },
    [runReplace]
  )

  const capturePendingContent = useCallback(async (): Promise<string | null> => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    if (isReplacingRef.current) return null
    try {
      return await editor.blocksToMarkdownLossy(editor.document)
    } catch {
      return null
    }
  }, [editor])

  const flushPendingContent = useCallback(async (): Promise<void> => {
    const markdown = await capturePendingContent()
    if (markdown === null) return
    onChangeRef.current(markdown)
  }, [capturePendingContent])

  const getHeadings = useCallback((): TocHeading[] => {
    return editor.document.flatMap((block) => {
      if (block.type !== 'heading') {
        return []
      }

      const level = typeof block.props.level === 'number' ? block.props.level : 1
      const text = block.content
        .flatMap((inlineContent) => {
          if (inlineContent.type === 'text') {
            return [inlineContent.text]
          }

          return []
        })
        .join('')
        .trim()

      if (!text) {
        return []
      }

      return [
        {
          id: block.id,
          blockId: block.id,
          level,
          text
        }
      ]
    })
  }, [editor])

  const scrollToBlock = useCallback(
    (blockId: string): void => {
      const targetElement = editor.domElement?.querySelector<HTMLElement>(
        `[data-node-type="blockContainer"][data-id="${CSS.escape(blockId)}"]`
      )

      if (!targetElement) {
        return
      }

      try {
        editor.setTextCursorPosition(blockId, 'start')
        editor.focus()

        requestAnimationFrame(() => {
          try {
            targetElement.scrollIntoView({
              block: 'start',
              behavior: 'smooth'
            })
          } catch {
            console.error('Failed to scroll TOC heading into view')
          }
        })
      } catch {
        console.error('Failed to focus TOC heading block')
      }
    },
    [editor]
  )

  return {
    editor,
    replaceContent,
    flushPendingContent,
    capturePendingContent,
    getHeadings,
    subscribeDocumentChange,
    getDocumentVersion,
    scrollToBlock
  }
}
