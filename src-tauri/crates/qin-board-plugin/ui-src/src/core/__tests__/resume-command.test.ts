import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { BoardView } from '../../components/BoardView'
import { CopyResumeButton } from '../../components/CopyResumeButton'
import { buildModel, DEFAULT_COMMANDER_CONFIG } from '../board-model'
import {
  buildResumeShellCommand,
  copyTextToClipboard,
  quotePosixShellArg,
  triggerCopyResumeCommand
} from '../resume-command'

describe('buildResumeShellCommand & POSIX shell quoting', () => {
  it('emits bare cd && qin-code --resume for normal paths without whitespace or shell metacharacters', () => {
    expect(
      buildResumeShellCommand({
        session_id: 'session_mouse_1796120944886_fa32bcd4',
        working_dir: '/Users/qs/project/ns/ruby/ns_auth'
      })
    ).toBe('cd /Users/qs/project/ns/ruby/ns_auth && qin-code --resume session_mouse_1796120944886_fa32bcd4')

    expect(
      buildResumeShellCommand({
        session_id: 'ses-1',
        working_dir: '  /Users/qs/project/my-repo_v2.1  '
      })
    ).toBe('cd /Users/qs/project/my-repo_v2.1 && qin-code --resume ses-1')
  })

  it('safely single-quotes paths containing spaces, single quotes, $, or shell metacharacters', () => {
    expect(
      buildResumeShellCommand({
        session_id: 'ses_app',
        working_dir: '/Users/qs/Library/Application Support/Se Manager'
      })
    ).toBe("cd '/Users/qs/Library/Application Support/Se Manager' && qin-code --resume ses_app")

    expect(
      buildResumeShellCommand({
        session_id: 'ses_quote',
        working_dir: "/Users/qs/it's $HOME; rm -rf /"
      })
    ).toBe("cd '/Users/qs/it'\\''s $HOME; rm -rf /' && qin-code --resume ses_quote")

    expect(quotePosixShellArg('-leading-dash')).toBe("'-leading-dash'")
    expect(quotePosixShellArg('plain/path_1')).toBe('plain/path_1')
  })

  it('falls back to qin-code --resume <session_id> when working_dir is missing or blank', () => {
    expect(buildResumeShellCommand({ session_id: 'ses_only' })).toBe('qin-code --resume ses_only')
    expect(buildResumeShellCommand({ session_id: 'ses_null', working_dir: null })).toBe('qin-code --resume ses_null')
    expect(buildResumeShellCommand({ session_id: 'ses_ws', working_dir: '   ' })).toBe('qin-code --resume ses_ws')
    expect(buildResumeShellCommand({ session_id: '  ', working_dir: '/tmp' })).toBe('')
  })
})

describe('copyTextToClipboard & non-bubbling CopyResumeButton', () => {
  it('uses navigator.clipboard.writeText first and falls back to execCommand(copy) when unavailable or rejected', async () => {
    const writeText = vi.fn(async () => {})
    expect(await copyTextToClipboard('cd /a && qin-code --resume s1', { clipboard: { writeText }, doc: null })).toBe(true)
    expect(writeText).toHaveBeenCalledWith('cd /a && qin-code --resume s1')

    // When clipboard API rejects (common in Tauri/WKWebView iframe), falls back to textarea + execCommand('copy')
    const appendChild = vi.fn()
    const removeChild = vi.fn()
    const focus = vi.fn()
    const select = vi.fn()
    const setSelectionRange = vi.fn()
    const setAttribute = vi.fn()
    const execCommand = vi.fn(() => true)
    const fakeTextarea = {
      value: '',
      style: {} as Record<string, string>,
      setAttribute,
      focus,
      select,
      setSelectionRange
    }
    const fakeDoc = {
      createElement: vi.fn(() => fakeTextarea),
      body: { appendChild, removeChild },
      execCommand
    } as unknown as Document

    const ok = await copyTextToClipboard('cd /a && qin-code --resume s2', {
      clipboard: {
        writeText: async () => {
          throw new Error('NotAllowedError')
        }
      },
      doc: fakeDoc
    })
    expect(ok).toBe(true)
    expect(fakeTextarea.value).toBe('cd /a && qin-code --resume s2')
    expect(appendChild).toHaveBeenCalledWith(fakeTextarea)
    expect(select).toHaveBeenCalledTimes(1)
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(removeChild).toHaveBeenCalledWith(fakeTextarea)
  })

  it('triggers copy with stopPropagation + preventDefault so parent card clicks never fire', async () => {
    const stopPropagation = vi.fn()
    const preventDefault = vi.fn()
    const copy = vi.fn(async () => true)
    const onCopied = vi.fn()
    const onNotice = vi.fn()

    const res = await triggerCopyResumeCommand(
      { stopPropagation, preventDefault },
      { session_id: 'session_abc', working_dir: '/Users/qs/my app' },
      { copy, onCopied, onNotice }
    )

    expect(stopPropagation).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(copy).toHaveBeenCalledWith("cd '/Users/qs/my app' && qin-code --resume session_abc")
    expect(onCopied).toHaveBeenCalledWith("cd '/Users/qs/my app' && qin-code --resume session_abc")
    expect(onNotice).toHaveBeenCalledWith('已复制恢复命令')
    expect(res).toEqual({ ok: true, command: "cd '/Users/qs/my app' && qin-code --resume session_abc" })
  })

  it('renders minimalist copy button with aria-label and tooltip on CopyResumeButton and BoardView cards', () => {
    const btnHtml = renderToStaticMarkup(
      React.createElement(CopyResumeButton, {
        session: { session_id: 'ses_1', working_dir: '/Users/qs/repo' }
      })
    )
    expect(btnHtml).toContain('aria-label="复制终端恢复命令"')
    expect(btnHtml).toContain('title="复制终端恢复命令：cd /Users/qs/repo &amp;&amp; qin-code --resume ses_1"')

    const model = buildModel(
      [
        {
          session_id: 'ses_cmd',
          kind: 'root',
          role: 'hub-commander',
          is_commander: true,
          working_dir: '/Users/qs/.qin-code/hub',
          title: 'Hub Commander',
          state: 'idle',
          live: true
        },
        {
          session_id: 'ses_offline',
          kind: 'root',
          working_dir: '/Users/qs/project/ns/ruby/ns_auth',
          title: 'Offline Session',
          state: 'idle',
          live: false
        }
      ],
      { filter: 'all' }
    )

    const boardHtml = renderToStaticMarkup(
      React.createElement(BoardView, {
        model,
        problem: null,
        commanderConfig: DEFAULT_COMMANDER_CONFIG,
        commanderLaunching: false,
        onSelectDir: () => {},
        onOpenSession: () => {},
        onOpenCommander: () => {},
        onOpenCommanderSettings: () => {},
        onRestartService: () => {},
        onRetry: () => {}
      })
    )
    expect(boardHtml).toContain('cd /Users/qs/.qin-code/hub &amp;&amp; qin-code --resume ses_cmd')
    expect(boardHtml).toContain('cd /Users/qs/project/ns/ruby/ns_auth &amp;&amp; qin-code --resume ses_offline')
  })
})
