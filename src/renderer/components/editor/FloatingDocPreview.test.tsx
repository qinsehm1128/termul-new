import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { type EditorFileState, useEditorStore } from '@/stores/editor-store'
import { resetFloatingDocStoreForTests, useFloatingDocStore } from '@/stores/floating-doc-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import { FloatingDocPreview } from './FloatingDocPreview'

const mocks = vi.hoisted(() => ({
  desktop: false,
  isMac: true,
  reveal: vi.fn(),
  openFileInBrowser: vi.fn(),
  clipboard: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  logError: vi.fn().mockResolvedValue(undefined),
  terminate: vi.fn().mockResolvedValue({ success: true }),
  getAvailableShells: vi.fn().mockResolvedValue({
    success: true,
    data: {
      default: { name: 'zsh', path: '/bin/zsh' },
      available: [
        { name: 'zsh', path: '/bin/zsh' },
        { name: 'bash', path: '/bin/bash' }
      ]
    }
  }),
  terminalMountCount: 0,
  terminalUnmountCount: 0
}))

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => mocks.desktop
}))
vi.mock('@/lib/terminal-api', () => ({
  terminalApi: {
    terminate: mocks.terminate
  }
}))
vi.mock('@/lib/shell-api', () => ({
  shellApi: {
    getAvailableShells: mocks.getAvailableShells
  }
}))
vi.mock('@/components/terminal/ConnectedTerminal', async () => {
  const React = await import('react')
  return {
    ConnectedTerminal: ({
      spawnOptions,
      isVisible,
      onSpawned
    }: {
      spawnOptions?: { cwd?: string; projectId?: string; shell?: string }
      isVisible?: boolean
      onSpawned?: (ptyId: string) => void
    }) => {
      React.useEffect(() => {
        mocks.terminalMountCount += 1
        onSpawned?.(`pty-${mocks.terminalMountCount}`)
        return () => {
          mocks.terminalUnmountCount += 1
        }
      }, [])
      return (
        <div
          data-testid="mock-floating-terminal"
          data-cwd={spawnOptions?.cwd ?? ''}
          data-shell={spawnOptions?.shell ?? ''}
          data-visible={String(Boolean(isVisible))}
        />
      )
    }
  }
})
vi.mock('@/lib/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform')>()
  return {
    ...actual,
    get isMac() {
      return mocks.isMac
    }
  }
})
vi.mock('@/lib/tauri-opener-api', () => ({
  openerApi: {
    revealInFileManager: mocks.reveal,
    openWithExternalApp: vi.fn(),
    openUrlWithSystemBrowser: vi.fn(),
    openFileInBrowser: mocks.openFileInBrowser
  }
}))
vi.mock('@/lib/clipboard-api', () => ({
  clipboardApi: {
    writeText: mocks.clipboard,
    readText: vi.fn(),
    hasImage: vi.fn()
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: mocks.logError }))
vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: vi.fn(),
    info: vi.fn()
  }
}))

vi.mock('./CodeEditor', () => ({
  CodeEditor: ({ content }: { content: string }) => <pre data-testid="code-editor">{content}</pre>
}))

vi.mock('./MarkdownEditor', () => ({
  MarkdownEditor: ({ content }: { content: string }) => (
    <div data-testid="markdown-editor">{content}</div>
  )
}))

vi.mock('./FilePreview', () => ({
  FilePreview: ({ kind }: { kind: string }) => <div data-testid={`file-preview-${kind}`} />
}))

vi.mock('./HtmlPreview', () => ({
  HtmlPreview: ({ src, srcDoc, name }: { src?: string; srcDoc?: string; name: string }) => (
    <div data-testid="html-preview" data-src={src ?? ''} data-srcdoc={srcDoc ?? ''} title={name} />
  )
}))

const originalSaveFile = useEditorStore.getState().saveFile

function fileState(filePath: string, overrides: Partial<EditorFileState> = {}): EditorFileState {
  return {
    filePath,
    content: '',
    originalContent: '',
    isDirty: false,
    language: '',
    lastModified: 1,
    viewMode: 'code',
    cursorPosition: { line: 1, col: 1 },
    scrollTop: 0,
    operationStatus: 'idle',
    ...overrides
  }
}

function seed(path: string, overrides: Partial<EditorFileState> = {}): void {
  useEditorStore.setState((state) => {
    const openFiles = new Map(state.openFiles)
    openFiles.set(path, fileState(path, overrides))
    return { openFiles, activeFilePath: path }
  })
}

function openInPreview(path: string, overrides: Partial<EditorFileState> = {}): void {
  seed(path, overrides)
  const state = useFloatingDocStore.getState()
  useFloatingDocStore.setState({
    docPaths: [...state.docPaths, path],
    activePath: path,
    activeItem: { kind: 'doc', path },
    mode: 'floating'
  })
}

function editorTabPaths(): string[] {
  return getAllLeafPanes(useWorkspaceStore.getState().root).flatMap((leaf) =>
    leaf.tabs.flatMap((tab) => (tab.type === 'editor' ? [tab.filePath] : []))
  )
}

beforeEach(() => {
  resetFloatingDocStoreForTests()
  useEditorStore.setState({ openFiles: new Map(), activeFilePath: null })
  useEditorStore.setState({ saveFile: vi.fn(async () => true) })
  useProjectStore.setState({
    projects: [
      {
        id: 'proj-1',
        name: 'demo-app',
        path: '/repo/demo-app',
        color: 'blue',
        createdAt: new Date(1)
      }
    ],
    activeProjectId: 'proj-1'
  })
  useTerminalStore.setState({ terminals: [], activeTerminalId: null })
  mocks.desktop = false
  mocks.isMac = true
  mocks.reveal.mockReset().mockResolvedValue({ success: true })
  mocks.openFileInBrowser.mockReset().mockResolvedValue({ success: true })
  mocks.clipboard.mockReset().mockResolvedValue({ success: true })
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
  mocks.logError.mockClear()
  mocks.terminate.mockClear()
  mocks.terminalMountCount = 0
  mocks.terminalUnmountCount = 0
})

afterEach(() => {
  cleanup()
  useEditorStore.setState({ saveFile: originalSaveFile })
  useFloatingDocStore.setState({ mode: 'collapsed' })
  useAppSettingsStore.getState().resetToDefaults()
})

describe('FloatingDocPreview', () => {
  it('renders an always-available floating ball even when no document is open, and opens a project terminal on click', async () => {
    render(<FloatingDocPreview />)
    const ball = screen.getByTestId('floating-doc-ball')
    expect(ball).toBeInTheDocument()

    fireEvent.click(ball)

    expect(useFloatingDocStore.getState().mode).toBe('floating')
    expect(useFloatingDocStore.getState().terminalTabs).toHaveLength(1)
    expect(useFloatingDocStore.getState().terminalTabs[0]).toMatchObject({
      cwd: '/repo/demo-app',
      projectId: 'proj-1'
    })
    await waitFor(() => {
      expect(screen.getByTestId('mock-floating-terminal')).toHaveAttribute(
        'data-cwd',
        '/repo/demo-app'
      )
    })
  })

  it('allows dragging the floating window header freely and resizing from the corner grip', () => {
    openInPreview('/repo/readme.md', { language: 'markdown' })
    useFloatingDocStore.setState({
      rect: { x: 100, y: 120, width: 640, height: 480 }
    })

    render(<FloatingDocPreview />)
    const header = screen.getByTestId('floating-doc-header')

    fireEvent.pointerDown(header, { button: 0, clientX: 150, clientY: 140 })
    fireEvent.pointerMove(window, { clientX: 250, clientY: 210 })
    fireEvent.pointerUp(window, { clientX: 250, clientY: 210 })

    expect(useFloatingDocStore.getState().rect).toMatchObject({
      x: 200,
      y: 190,
      width: 640,
      height: 480
    })

    const grip = screen.getByTestId('floating-doc-resize-se')
    fireEvent.pointerDown(grip, { button: 0, clientX: 840, clientY: 670 })
    fireEvent.pointerMove(window, { clientX: 900, clientY: 720 })
    fireEvent.pointerUp(window, { clientX: 900, clientY: 720 })

    expect(useFloatingDocStore.getState().rect.width).toBe(700)
    expect(useFloatingDocStore.getState().rect.height).toBe(530)
  })

  it('preserves live floating terminal sessions across collapse to ball and expand', async () => {
    render(<FloatingDocPreview />)
    fireEvent.click(screen.getByTestId('floating-doc-ball'))

    await waitFor(() => {
      expect(mocks.terminalMountCount).toBe(1)
    })
    expect(mocks.terminalUnmountCount).toBe(0)

    // Collapse back to the floating ball — terminal must NOT unmount or terminate!
    fireEvent.click(screen.getByLabelText('Collapse to floating ball'))
    expect(useFloatingDocStore.getState().mode).toBe('collapsed')
    expect(screen.getByTestId('floating-doc-ball')).toBeInTheDocument()
    expect(mocks.terminalUnmountCount).toBe(0)
    expect(mocks.terminate).not.toHaveBeenCalled()

    // Expand again — exact same mounted terminal instance stays alive!
    fireEvent.click(screen.getByTestId('floating-doc-ball'))
    expect(useFloatingDocStore.getState().mode).toBe('floating')
    expect(mocks.terminalMountCount).toBe(1)
    expect(mocks.terminalUnmountCount).toBe(0)

    // Explicitly closing the terminal tab terminates its PTY and returns to the ball.
    const closeBtns = screen.getAllByLabelText('Close')
    fireEvent.click(closeBtns[0])
    expect(useFloatingDocStore.getState().terminalTabs).toHaveLength(0)
    expect(useFloatingDocStore.getState().mode).toBe('collapsed')
    expect(mocks.terminate).toHaveBeenCalledWith('pty-1')
  })

  it('collapses to a ball and expands on activation', () => {
    openInPreview('/repo/readme.md', { language: 'markdown' })
    useFloatingDocStore.setState({ mode: 'collapsed', ballPosition: { x: 20, y: 30 } })

    render(<FloatingDocPreview />)
    const ball = screen.getByTestId('floating-doc-ball')
    expect(ball).toBeInTheDocument()
    expect(ball).toHaveTextContent('1')

    fireEvent.click(ball)
    expect(useFloatingDocStore.getState().mode).toBe('floating')
  })

  it('videos the document tabs and switches the active one', () => {
    openInPreview('/repo/a.md', { language: 'markdown' })
    openInPreview('/repo/b.md', { language: 'markdown' })
    useFloatingDocStore.setState({ activePath: '/repo/b.md' })

    render(<FloatingDocPreview />)

    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      expect.stringContaining('a.md'),
      expect.stringContaining('b.md')
    ])

    fireEvent.click(tabs[0])
    expect(useFloatingDocStore.getState().activePath).toBe('/repo/a.md')
  })

  it('renders unsaved HTML from the buffer with an injected base href and supports opening HTML in browser', async () => {
    openInPreview('/repo/page.html', {
      content: '<html><head></head><body><h1>draft</h1><img src="./pic.png"></body></html>',
      isDirty: true
    })

    render(<FloatingDocPreview />)

    const preview = screen.getByTestId('html-preview')
    expect(preview.getAttribute('data-srcdoc')).toContain('<base href=')
    expect(preview.getAttribute('data-srcdoc')).toContain('<h1>draft</h1>')

    fireEvent.click(screen.getByTestId('floating-open-in-browser-btn'))
    await waitFor(() => expect(mocks.openFileInBrowser).toHaveBeenCalledWith('/repo/page.html'))
  })

  it('loads saved HTML via slash-preserving preview URL so relative images and scripts resolve', () => {
    mocks.desktop = true
    openInPreview('/repo/demo/index.html', {
      content: '<html><body><img src="./logo.png"></body></html>',
      isDirty: false,
      lastModified: 99
    })

    render(<FloatingDocPreview />)

    const preview = screen.getByTestId('html-preview')
    expect(preview).toHaveAttribute('data-src', 'se-preview://localhost/repo/demo/index.html?v=99')
    expect(preview).toHaveAttribute('data-srcdoc', '')
  })

  it('marks a dirty tab and asks before discarding it', () => {
    openInPreview('/repo/notes.md', { content: '# draft', isDirty: true })

    render(<FloatingDocPreview />)
    expect(screen.getByLabelText('Unsaved')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Close'))
    expect(screen.getByTestId('floating-doc-confirm')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Discard and close' }))

    expect(useFloatingDocStore.getState().docPaths).toEqual([])
    expect(useEditorStore.getState().openFiles.has('/repo/notes.md')).toBe(false)
    expect(useEditorStore.getState().saveFile).not.toHaveBeenCalled()
  })

  it('keeps the dirty document open when save-and-close fails', async () => {
    openInPreview('/repo/notes.md', { content: '# draft', isDirty: true })
    vi.mocked(useEditorStore.getState().saveFile).mockResolvedValueOnce(false)

    render(<FloatingDocPreview />)
    fireEvent.click(screen.getByLabelText('Close'))
    fireEvent.click(screen.getByRole('button', { name: 'Save and close' }))

    await waitFor(() => {
      expect(useEditorStore.getState().saveFile).toHaveBeenCalledWith('/repo/notes.md')
    })
    expect(useFloatingDocStore.getState().docPaths).toEqual(['/repo/notes.md'])
  })

  it('closes both dirty and clean documents on close-all confirm', async () => {
    openInPreview('/repo/dirty.md', { content: '# draft', isDirty: true })
    openInPreview('/repo/clean.md', { content: '# clean', isDirty: false })

    render(<FloatingDocPreview />)
    fireEvent.click(screen.getByLabelText('Close all'))
    expect(screen.getByTestId('floating-doc-confirm')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Discard and close' }))

    await waitFor(() => {
      expect(useFloatingDocStore.getState().docPaths).toEqual([])
    })
    expect(useEditorStore.getState().openFiles.has('/repo/dirty.md')).toBe(false)
    expect(useEditorStore.getState().openFiles.has('/repo/clean.md')).toBe(false)
  })

  it('saves a dirty document before closing it', async () => {
    openInPreview('/repo/notes.md', { content: '# draft', isDirty: true })

    render(<FloatingDocPreview />)
    fireEvent.click(screen.getByLabelText('Close'))
    fireEvent.click(screen.getByRole('button', { name: 'Save and close' }))

    expect(useEditorStore.getState().saveFile).toHaveBeenCalledWith('/repo/notes.md')
    await waitFor(() => {
      expect(useFloatingDocStore.getState().docPaths).toEqual([])
    })
  })

  it('leaves fullscreen with Escape', () => {
    openInPreview('/repo/notes.md', { language: 'markdown' })
    useFloatingDocStore.setState({ mode: 'fullscreen' })

    render(<FloatingDocPreview />)
    expect(screen.getByLabelText('Exit fullscreen')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useFloatingDocStore.getState().mode).toBe('floating')
  })

  it('moves the active document into a workspace tab', () => {
    openInPreview('/repo/notes.md', { language: 'markdown' })

    render(<FloatingDocPreview />)
    fireEvent.click(screen.getByLabelText('Open in workspace'))

    expect(editorTabPaths()).toContain('/repo/notes.md')
    expect(useFloatingDocStore.getState().docPaths).toEqual([])
  })

  it('collapses from the window back to the ball', () => {
    openInPreview('/repo/notes.md', { language: 'markdown' })

    render(<FloatingDocPreview />)
    fireEvent.click(screen.getByLabelText('Collapse to floating ball'))

    expect(useFloatingDocStore.getState().mode).toBe('collapsed')
    expect(screen.getByTestId('floating-doc-ball')).toBeInTheDocument()
  })

  it('copies the active document path in the browser edition', async () => {
    openInPreview('/repo/notes.md', { language: 'markdown' })

    render(<FloatingDocPreview />)
    expect(screen.queryByRole('button', { name: 'Show in Finder' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Copy Path' }))

    await waitFor(() => expect(mocks.clipboard).toHaveBeenCalledWith('/repo/notes.md'))
    expect(mocks.reveal).not.toHaveBeenCalled()
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Path copied'))
  })

  it('reveals the active document and follows tab switches without losing dirty edits', async () => {
    mocks.desktop = true
    openInPreview('/repo/a.md', { content: '# draft a', isDirty: true, language: 'markdown' })
    openInPreview('/repo/b.md', { content: '# b', language: 'markdown' })
    useFloatingDocStore.setState({ activePath: '/repo/b.md' })

    render(<FloatingDocPreview />)

    fireEvent.click(screen.getByRole('button', { name: 'Show in Finder' }))
    await waitFor(() => expect(mocks.reveal).toHaveBeenLastCalledWith('/repo/b.md'))
    expect(screen.getByTestId('markdown-editor')).toHaveTextContent('# b')

    fireEvent.click(screen.getAllByRole('tab')[0])

    await waitFor(() => expect(useFloatingDocStore.getState().activePath).toBe('/repo/a.md'))
    expect(screen.getByTestId('markdown-editor')).toHaveTextContent('# draft a')
    expect(screen.getByLabelText('Unsaved')).toBeInTheDocument()
    expect(useEditorStore.getState().openFiles.get('/repo/a.md')).toMatchObject({
      content: '# draft a',
      isDirty: true
    })

    fireEvent.click(screen.getByRole('button', { name: 'Show in Finder' }))
    await waitFor(() => expect(mocks.reveal).toHaveBeenLastCalledWith('/repo/a.md'))
    expect(mocks.reveal).toHaveBeenCalledTimes(2)
  })

  it('reports a reveal failure from the floating window with a safe toast and code log', async () => {
    mocks.desktop = true
    mocks.reveal.mockResolvedValueOnce({
      success: false,
      error: 'ENOENT: /Users/qs/private/secret.md'
    })
    openInPreview('/repo/notes.md', { language: 'markdown' })

    render(<FloatingDocPreview />)
    fireEvent.click(screen.getByRole('button', { name: 'Show in Finder' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Could not show the original file in the file manager'
      )
    )
    expect(mocks.logError).toHaveBeenCalledWith({
      level: 'warn',
      source: 'editor.file-location',
      message: expect.stringContaining('operation=reveal code=FILE_LOCATION_FAILED')
    })
    expect(JSON.stringify(mocks.logError.mock.calls)).not.toContain('/Users/qs/private/secret.md')
  })

  it('renders a brighter glowing ball and keeps it anchored to its edge across startup resize', () => {
    const originalWidth = window.innerWidth
    const originalHeight = window.innerHeight
    const setViewport = (width: number, height: number): void => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
    }
    try {
      setViewport(1728, 1080)
      useFloatingDocStore.getState().setBallPosition({ x: 1676, y: 820 })

      // Simulate restart at smaller 1200x800 startup viewport.
      setViewport(1200, 800)
      useFloatingDocStore.getState().reconcileViewport()
      render(<FloatingDocPreview />)

      const ball = screen.getByTestId('floating-doc-ball')
      expect(ball.className).toContain('border-primary')
      expect(ball.className).toContain('text-primary')

      // Window expands back to 1728x1080 — ball must return to the right edge, not stay mid-screen.
      act(() => {
        setViewport(1728, 1080)
        window.dispatchEvent(new Event('resize'))
      })
      const root = screen.getByTestId('floating-doc-root')
      expect(root.style.left).toBe('1676px')
    } finally {
      setViewport(originalWidth, originalHeight)
    }
  })

  it('respects floatingBallVisible and floatingBallGlow preferences in real time', () => {
    useAppSettingsStore.getState().updateSetting('floatingBallGlow', 0)
    const { rerender } = render(<FloatingDocPreview />)
    expect(screen.getByTestId('floating-doc-ball')).toHaveAttribute('data-glow-level', '0')
    expect(screen.queryByTestId('floating-doc-ball-halo')).not.toBeInTheDocument()

    act(() => {
      useAppSettingsStore.getState().updateSetting('floatingBallGlow', 100)
    })
    rerender(<FloatingDocPreview />)
    expect(screen.getByTestId('floating-doc-ball')).toHaveAttribute('data-glow-level', '100')
    expect(screen.getByTestId('floating-doc-ball-halo')).toBeInTheDocument()

    act(() => {
      useAppSettingsStore.getState().updateSetting('floatingBallVisible', false)
    })
    rerender(<FloatingDocPreview />)
    expect(screen.queryByTestId('floating-doc-ball')).not.toBeInTheDocument()
  })
})
