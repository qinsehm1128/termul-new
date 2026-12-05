/**
 * Safe POSIX bare shell token: alphanumerics plus common path punctuation,
 * excluding leading `-`, whitespace, quotes, `$`, backticks, glob/pipe/redirect chars.
 */
const SAFE_BARE_SHELL_TOKEN_RE = /^[A-Za-z0-9_./:@%+=][A-Za-z0-9_./:@%+=-]*$/

/**
 * Formats an argument for POSIX shells (`sh`/`zsh`/`bash`):
 * - Returns bare text when it contains no whitespace or shell metacharacters.
 * - Otherwise wraps in single quotes with POSIX `'\''` escaping for embedded `'`.
 */
export function quotePosixShellArg(value: string): string {
  if (value.length > 0 && SAFE_BARE_SHELL_TOKEN_RE.test(value)) {
    return value
  }
  return `'${value.replace(/'/g, "'\\''")}'`
}

/**
 * Builds a copy-pasteable shell command to resume a `qin-code` session in a terminal:
 * - With non-empty `working_dir`: `cd <escaped_dir> && qin-code --resume <session_id>`
 * - Without `working_dir`: `qin-code --resume <session_id>`
 */
export function buildResumeShellCommand(session: {
  session_id: string
  working_dir?: string | null
}): string {
  const sid = typeof session?.session_id === 'string' ? session.session_id.trim() : ''
  if (!sid) return ''
  const resumeCmd = `qin-code --resume ${quotePosixShellArg(sid)}`
  const dir = typeof session?.working_dir === 'string' ? session.working_dir.trim() : ''
  if (!dir) return resumeCmd
  return `cd ${quotePosixShellArg(dir)} && ${resumeCmd}`
}

/**
 * Copies `text` to the system clipboard.
 * Uses `navigator.clipboard.writeText` when available and falls back to a temporary
 * off-screen `<textarea>` + `document.execCommand('copy')` for sandboxed Tauri/WebView iframes.
 */
export async function copyTextToClipboard(
  text: string,
  env?: {
    clipboard?: { writeText?: (value: string) => Promise<void> } | null
    doc?: Document | null
  }
): Promise<boolean> {
  if (!text) return false
  const clipboard =
    env && 'clipboard' in env
      ? env.clipboard
      : typeof navigator !== 'undefined'
        ? navigator.clipboard
        : null

  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback (common in sandboxed WKWebView/Tauri iframes).
    }
  }

  const doc = env && 'doc' in env ? env.doc : typeof document !== 'undefined' ? document : null
  if (!doc || typeof doc.createElement !== 'function' || !doc.body) {
    return false
  }

  const textarea = doc.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.left = '-9999px'
  textarea.style.opacity = '0'
  doc.body.appendChild(textarea)
  try {
    textarea.focus?.()
    textarea.select?.()
    textarea.setSelectionRange?.(0, text.length)
    return typeof doc.execCommand === 'function' ? Boolean(doc.execCommand('copy')) : false
  } catch {
    return false
  } finally {
    try {
      doc.body.removeChild(textarea)
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Shared click helper for resume-command copy buttons: stops event propagation so
 * clicking inside a session card never triggers card navigation, copies the command,
 * and reports success via optional callbacks.
 */
export async function triggerCopyResumeCommand(
  event: { stopPropagation?: () => void; preventDefault?: () => void } | null | undefined,
  session: { session_id: string; working_dir?: string | null },
  opts?: {
    copy?: (text: string) => Promise<boolean>
    onCopied?: (command: string) => void
    onNotice?: (message: string) => void
  }
): Promise<{ ok: boolean; command: string }> {
  event?.stopPropagation?.()
  event?.preventDefault?.()
  const command = buildResumeShellCommand(session)
  if (!command) return { ok: false, command: '' }
  const copyFn = opts?.copy ?? copyTextToClipboard
  const ok = await copyFn(command)
  if (ok) {
    opts?.onCopied?.(command)
    opts?.onNotice?.('已复制恢复命令')
  }
  return { ok, command }
}
