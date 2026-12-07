import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initializeI18n } from '@/i18n'
import {
  BUILTIN_OPEN_IN_APPS,
  DEFAULT_TERMINAL_LINK_BEHAVIOR_PREFS,
  useOpenInAppsStore
} from '@/stores/open-in-apps-store'

const mocks = vi.hoisted(() => ({
  openPath: vi.fn(),
  openUrl: vi.fn(),
  openTerminalUrl: vi.fn(),
  openTerminalUrlInDedicatedBrowser: vi.fn(),
  openFilePathFromTerminal: vi.fn(),
  resolveFilePathCandidate: vi.fn(),
  getFileInfo: vi.fn(),
  revealInFileManager: vi.fn(),
  openWithExternalApp: vi.fn(),
  openUrlWithSystemBrowser: vi.fn(),
  copyText: vi.fn(),
  isTauriContext: vi.fn(() => true)
}))

vi.mock('@tauri-apps/plugin-opener', () => ({
  openPath: mocks.openPath,
  openUrl: mocks.openUrl
}))

vi.mock('@/lib/api', () => ({
  filesystemApi: {
    getFileInfo: mocks.getFileInfo
  },
  openerApi: {
    revealInFileManager: mocks.revealInFileManager,
    openWithExternalApp: mocks.openWithExternalApp,
    openUrlWithSystemBrowser: mocks.openUrlWithSystemBrowser
  }
}))

vi.mock('@/lib/browser/terminal-url-navigation', () => ({
  openTerminalUrl: mocks.openTerminalUrl,
  openTerminalUrlInDedicatedBrowser: mocks.openTerminalUrlInDedicatedBrowser
}))

vi.mock('@/lib/file-path-links', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/file-path-links')>()
  return {
    ...actual,
    openFilePathFromTerminal: mocks.openFilePathFromTerminal,
    resolveFilePathCandidate: mocks.resolveFilePathCandidate
  }
})

vi.mock('@/lib/copy-text', () => ({
  copyText: mocks.copyText
}))

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: mocks.isTauriContext
}))

vi.mock('@/lib/log-api', () => ({
  logFrontendError: vi.fn()
}))

import {
  buildRemoteOpenUri,
  executeLinkAction,
  extractLinksFromText,
  getLinkActionsForTarget,
  openPathInExternalApp,
  parseLinkTarget,
  parsePathPosition,
  resolveLinkTargetOnDisk,
  resolveTerminalClickDecision
} from './link-actions'

describe('link-actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useOpenInAppsStore.getState().reset()
    mocks.isTauriContext.mockReturnValue(true)
    mocks.copyText.mockResolvedValue(true)
    mocks.openTerminalUrlInDedicatedBrowser.mockResolvedValue(undefined)
    mocks.openTerminalUrl.mockResolvedValue(undefined)
    mocks.openFilePathFromTerminal.mockResolvedValue({ ok: true })
    mocks.resolveFilePathCandidate.mockResolvedValue({ ok: false, reason: 'not-found' })
    mocks.revealInFileManager.mockResolvedValue({ success: true, data: undefined })
    mocks.openWithExternalApp.mockResolvedValue({ success: true, data: undefined })
    mocks.openUrlWithSystemBrowser.mockResolvedValue({ success: true, data: undefined })
    mocks.openPath.mockResolvedValue(undefined)
    mocks.openUrl.mockResolvedValue(undefined)
  })

  it('parses URLs and detects localhost targets', () => {
    const local = parseLinkTarget('http://localhost:5173/dashboard)')
    expect(local).toEqual({
      kind: 'url',
      raw: 'http://localhost:5173/dashboard)',
      url: 'http://localhost:5173/dashboard',
      displayLabel: 'http://localhost:5173/dashboard',
      isLocalhost: true
    })

    const external = parseLinkTarget('https://example.com/docs.')
    expect(external).toMatchObject({
      kind: 'url',
      url: 'https://example.com/docs',
      isLocalhost: false
    })
  })

  it('parses file paths with :line:col, (line,col), and #LlineCcol positions', () => {
    expect(parsePathPosition('src/App.tsx:42:7')).toEqual({
      path: 'src/App.tsx',
      line: 42,
      column: 7
    })
    expect(parsePathPosition('src/App.tsx(18,3)')).toEqual({
      path: 'src/App.tsx',
      line: 18,
      column: 3
    })
    expect(parsePathPosition('src/App.tsx#L99C2')).toEqual({
      path: 'src/App.tsx',
      line: 99,
      column: 2
    })

    const parsed = parseLinkTarget('src/renderer/App.tsx:12:4', {
      context: { cwd: '/repo' }
    })
    expect(parsed).toMatchObject({
      kind: 'file',
      path: 'src/renderer/App.tsx',
      resolvedPath: '/repo/src/renderer/App.tsx',
      line: 12,
      column: 4,
      displayLabel: 'src/renderer/App.tsx:12:4'
    })
  })

  it('treats trailing slash tokens as directory hints', () => {
    const dir = parseLinkTarget('src/components/', { context: { cwd: '/repo' } })
    expect(dir).toMatchObject({
      kind: 'directory',
      path: 'src/components',
      resolvedPath: '/repo/src/components',
      hasTrailingSlash: true,
      displayLabel: 'src/components/'
    })
  })

  it('upgrades a path without trailing slash to directory when disk stat confirms directory', async () => {
    mocks.getFileInfo.mockResolvedValue({ success: true, data: { type: 'directory' } })
    const initial = parseLinkTarget('src/components', { context: { cwd: '/repo' } })!
    expect(initial.kind).toBe('file')

    const resolved = await resolveLinkTargetOnDisk(initial, { cwd: '/repo' })
    expect(resolved.kind).toBe('directory')
    if (resolved.kind !== 'url') {
      expect(resolved.resolvedPath).toBe('/repo/src/components')
    }
  })

  it('builds SSH remote editor URIs for Cursor, VS Code, and Zed', () => {
    const cursor = BUILTIN_OPEN_IN_APPS.find((a) => a.id === 'cursor')!
    const vscode = BUILTIN_OPEN_IN_APPS.find((a) => a.id === 'vscode')!
    const zed = BUILTIN_OPEN_IN_APPS.find((a) => a.id === 'zed')!

    expect(buildRemoteOpenUri(cursor, '/srv/app/main.ts', 'devbox', { line: 10, column: 2 })).toBe(
      'cursor://vscode-remote/ssh-remote+devbox/srv/app/main.ts:10:2'
    )
    expect(buildRemoteOpenUri(vscode, '/srv/app', 'devbox')).toBe(
      'vscode://vscode-remote/ssh-remote+devbox/srv/app'
    )
    expect(buildRemoteOpenUri(zed, '/srv/app/main.rs', 'devbox', { line: 5 })).toBe(
      'zed://ssh/devbox/srv/app/main.rs:5'
    )
  })

  it('gates desktop-only file actions cleanly between Tauri and Web', () => {
    const fileTarget = parseLinkTarget('/repo/index.ts')!
    const desktopIds = getLinkActionsForTarget(fileTarget, {
      isDesktop: true,
      apps: BUILTIN_OPEN_IN_APPS
    }).map((a) => a.id)
    expect(desktopIds).toContain('open-in-editor')
    expect(desktopIds).toContain('open-with-system-default')
    expect(desktopIds).toContain('reveal-in-finder')
    expect(desktopIds).toContain('open-in-app')
    expect(desktopIds).toContain('copy-path')

    const webIds = getLinkActionsForTarget(fileTarget, {
      isDesktop: false,
      apps: BUILTIN_OPEN_IN_APPS
    }).map((a) => a.id)
    expect(webIds).toEqual(['open-in-editor', 'copy-path'])
  })

  it('routes terminal clicks honoring prefs, middle-click, Cmd+Click, and Cmd+Shift+Click', () => {
    const prefs = { ...DEFAULT_TERMINAL_LINK_BEHAVIOR_PREFS }

    // Plain click URL → popover (default)
    expect(
      resolveTerminalClickDecision({
        kind: 'url',
        event: { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false },
        prefs
      })
    ).toBe('popover')

    // Cmd+Click URL → direct default URL open
    expect(
      resolveTerminalClickDecision({
        kind: 'url',
        event: { button: 0, ctrlKey: false, metaKey: true, shiftKey: false, altKey: false },
        prefs
      })
    ).toBe('open-in-default-url')

    // Cmd+Shift+Click URL → system browser
    expect(
      resolveTerminalClickDecision({
        kind: 'url',
        event: { button: 0, ctrlKey: false, metaKey: true, shiftKey: true, altKey: false },
        prefs
      })
    ).toBe('open-in-system-browser')

    // Middle-click URL → system browser (default)
    expect(
      resolveTerminalClickDecision({
        kind: 'url',
        event: { button: 1, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false },
        prefs
      })
    ).toBe('open-in-system-browser')

    // Plain click file with default open-in-editor → pass-to-terminal (preserves selection)
    expect(
      resolveTerminalClickDecision({
        kind: 'file',
        event: { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false },
        prefs
      })
    ).toBe('pass-to-terminal')

    // Cmd+Click file → open-in-editor
    expect(
      resolveTerminalClickDecision({
        kind: 'file',
        event: { button: 0, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        prefs
      })
    ).toBe('open-in-editor')

    // Cmd+Shift+Click file → system default
    expect(
      resolveTerminalClickDecision({
        kind: 'file',
        event: { button: 0, ctrlKey: true, metaKey: false, shiftKey: true, altKey: false },
        prefs
      })
    ).toBe('open-with-system-default')

    // Directory Cmd+Click → popover
    expect(
      resolveTerminalClickDecision({
        kind: 'directory',
        event: { button: 0, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        prefs
      })
    ).toBe('popover')
  })

  it('executes URL, editor, Finder, and external app actions cleanly', async () => {
    const urlTarget = parseLinkTarget('https://example.com')!
    expect(await executeLinkAction('open-in-app-browser', urlTarget)).toEqual({ ok: true })
    expect(mocks.openTerminalUrlInDedicatedBrowser).toHaveBeenCalledWith('https://example.com')

    expect(await executeLinkAction('open-in-system-browser', urlTarget)).toEqual({ ok: true })
    expect(mocks.openUrlWithSystemBrowser).toHaveBeenCalledWith('https://example.com')

    expect(await executeLinkAction('copy-link', urlTarget)).toEqual({ ok: true, copied: true })
    expect(mocks.copyText).toHaveBeenCalledWith('https://example.com')

    const fileTarget = parseLinkTarget('src/App.tsx:10', { context: { cwd: '/repo' } })!
    expect(
      await executeLinkAction('open-in-editor', fileTarget, { context: { cwd: '/repo' } })
    ).toEqual({ ok: true })
    expect(mocks.openFilePathFromTerminal).toHaveBeenCalledWith('src/App.tsx:10', { cwd: '/repo' })

    expect(await executeLinkAction('reveal-in-finder', fileTarget)).toEqual({ ok: true })
    expect(mocks.revealInFileManager).toHaveBeenCalledWith('/repo/src/App.tsx')

    const cursor = BUILTIN_OPEN_IN_APPS.find((a) => a.id === 'cursor')!
    expect(await openPathInExternalApp(cursor, '/repo/src/App.tsx')).toEqual({ ok: true })
    expect(mocks.openPath).toHaveBeenCalledWith('/repo/src/App.tsx', expect.any(String))
  })

  it('extracts URLs, files, and trailing-slash directories from prose text', () => {
    const found = extractLinksFromText(
      'See https://example.com/a and src/components/ plus src/App.tsx:8'
    )
    expect(found.map((item) => item.kind)).toEqual(['url', 'directory', 'file'])
  })

  it('localizes link action labels in zh-CN', async () => {
    await initializeI18n('zh-CN')
    const urlActions = getLinkActionsForTarget(parseLinkTarget('https://example.com')!)
    expect(urlActions.map((a) => a.label)).toEqual([
      '在内置浏览器中打开',
      '在系统浏览器中打开',
      '复制链接'
    ])

    const fileActions = getLinkActionsForTarget(parseLinkTarget('/repo/index.ts')!, {
      isDesktop: true,
      apps: BUILTIN_OPEN_IN_APPS
    })
    expect(fileActions.map((a) => a.label)).toContain('在内置编辑器中打开')
    expect(fileActions.map((a) => a.label)).toContain('用系统默认程序打开')
    expect(fileActions.map((a) => a.label)).toContain('复制路径')
  })
})
