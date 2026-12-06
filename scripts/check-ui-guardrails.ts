import { readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative, resolve, sep } from 'node:path'

export type UiGuardrailRule =
  | 'no-raw-tailwind-color'
  | 'no-arbitrary-micro-font'
  | 'no-zustand-whole-store-destructure'

export interface UiGuardrailFinding {
  rule: UiGuardrailRule
  file: string
  line: number
  match: string
  message: string
}

const RAW_TAILWIND_COLOR_RE =
  /(?<![\w-])(?:(?:hover|focus|focus-visible|active|dark|group-hover|disabled|data-\[[^\]]+\]):)*(?:bg|text|border|ring|fill|stroke|from|via|to|divide|outline|decoration)-(?:red|green|blue|yellow|amber|orange|emerald|teal|cyan|sky|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-(?:50|100|200|300|400|500|600|700|800|900|950)(?:\/\d+)?(?![\w-])/g

const ARBITRARY_MICRO_FONT_RE = /(?<![\w-])text-\[(?:[0-9]|1[0-3])(?:\.\d+)?px\](?![\w-])/g

const ZUSTAND_WHOLE_STORE_DESTRUCTURE_RE =
  /\b(?:const|let|var)\s*\{[^}]+\}\s*=\s*use[A-Z][A-Za-z0-9]*Store\s*\(\s*\)/g

/**
 * Legacy baseline finding caps per renderer file (ratchet-down only).
 * New files default to 0; existing files fail if their count exceeds this cap.
 */
export const BASELINE_FILE_CAPS: Readonly<Record<string, number>> = {
  'src/renderer/components/ActivityRail.tsx': 2,
  'src/renderer/components/browser/AnnotationExportModal.tsx': 4,
  'src/renderer/components/browser/AnnotationPanel.tsx': 21,
  'src/renderer/components/ChatRoute.tsx': 1,
  'src/renderer/components/CloneProgressToast.tsx': 3,
  'src/renderer/components/ConflictResolutionPanel.tsx': 11,
  'src/renderer/components/DeviceManagementPanel.tsx': 2,
  'src/renderer/components/editor/FloatingDocPreview.tsx': 4,
  'src/renderer/components/editor/MermaidBlock.tsx': 8,
  'src/renderer/components/git/GitDiffView.tsx': 11,
  'src/renderer/components/git/GitHistoryPanel.tsx': 4,
  'src/renderer/components/git/GitPanel.tsx': 15,
  'src/renderer/components/GitBranchPicker.tsx': 3,
  'src/renderer/components/KeybindingSchemePicker.tsx': 2,
  'src/renderer/components/lists/list-row.tsx': 2,
  'src/renderer/components/migration/BrandMigrationBanner.tsx': 4,
  'src/renderer/components/mobile/MobileChatShell.tsx': 2,
  'src/renderer/components/mobile/MobileFileExplorer.tsx': 2,
  'src/renderer/components/RemoteDesktopBanner.tsx': 2,
  'src/renderer/components/settings/AcpAgentsSettings.tsx': 5,
  'src/renderer/components/settings/AgentHookSessionsPanel.tsx': 3,
  'src/renderer/components/settings/CoreRuntimeSettings.tsx': 11,
  'src/renderer/components/settings/DataMigrationSettings.tsx': 15,
  'src/renderer/components/settings/MacosPermissionsSettings.tsx': 12,
  'src/renderer/components/settings/McpCommandDenyEditor.tsx': 1,
  'src/renderer/components/settings/McpGatewayPanel.tsx': 8,
  'src/renderer/components/settings/McpHostAccessPanel.tsx': 1,
  'src/renderer/components/settings/McpServersSettings.tsx': 7,
  'src/renderer/components/settings/McpSshAccessCard.tsx': 4,
  'src/renderer/components/settings/McpWorkspaceAccess.tsx': 1,
  'src/renderer/components/settings/RemoteAccessCenter.tsx': 7,
  'src/renderer/components/settings/RemoteAccessSettings.tsx': 6,
  'src/renderer/components/settings/RemoteDesktopSettings.tsx': 6,
  'src/renderer/components/settings/UpdateComponentDiff.tsx': 2,
  'src/renderer/components/ShortcutRecorder.tsx': 10,
  'src/renderer/components/ssh/PortForwardPanel.tsx': 2,
  'src/renderer/components/ssh/SSHFileExplorer.tsx': 1,
  'src/renderer/components/ssh/SSHPanel.tsx': 8,
  'src/renderer/components/ssh/SSHStatusBadge.tsx': 9,
  'src/renderer/components/TauriTitleBar.tsx': 2,
  'src/renderer/components/terminal-board/BoardTerminalPreview.tsx': 1,
  'src/renderer/components/terminal-board/BoardTerminalRow.tsx': 3,
  'src/renderer/components/terminal/TerminalAgentSurface.tsx': 1,
  'src/renderer/components/TerminalView.tsx': 3,
  'src/renderer/components/ui/toast.tsx': 3,
  'src/renderer/components/workspace/EditorTab.tsx': 2,
  'src/renderer/components/workspace/LastSessionNotice.tsx': 1,
  'src/renderer/components/workspace/tab-marks.tsx': 1,
  'src/renderer/components/workspace/TerminalQuickSwitcher.tsx': 2,
  'src/renderer/components/workspace/WorkspaceConflictBanner.tsx': 4,
  'src/renderer/features/agent-session/agents/CustomAcpAgentDialog.tsx': 4,
  'src/renderer/features/agent-session/chat/PermissionPolicyBadge.tsx': 4,
  'src/renderer/features/agent-session/chat/ScheduledTaskDraftCard.tsx': 5,
  'src/renderer/features/agent-session/conversation/ConversationHostStatus.tsx': 2,
  'src/renderer/features/agent-session/conversation/ConversationRecoveryPanel.tsx': 7,
  'src/renderer/features/agent-session/conversation/ConversationRoute.tsx': 1,
  'src/renderer/lib/colors.ts': 4,
  'src/renderer/pages/AiChannelsPage.tsx': 2,
  'src/renderer/pages/AppPreferences.tsx': 23,
  'src/renderer/pages/ProjectSettings.tsx': 4,
  'src/renderer/pages/ScheduledTasks.tsx': 8,
  'src/renderer/pages/Skills.tsx': 8,
  'src/renderer/pages/WorkspaceSnapshots.tsx': 9,
  'src/renderer/plugins-lite/PluginsLiteApp.tsx': 1
}

function normalizePath(filePath: string): string {
  return filePath.split(sep).join('/')
}

function isCommentOnlyLine(line: string): boolean {
  const trimmed = line.trim()
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('*/')
  )
}

export function scanSourceForUiGuardrails(file: string, source: string): UiGuardrailFinding[] {
  const findings: UiGuardrailFinding[] = []
  const normalizedFile = normalizePath(file)
  const lines = source.split(/\r?\n/)

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]
    if (!lineText || isCommentOnlyLine(lineText) || lineText.includes('ui-guardrail-ignore')) {
      continue
    }
    const lineNum = idx + 1

    RAW_TAILWIND_COLOR_RE.lastIndex = 0
    for (const m of lineText.matchAll(RAW_TAILWIND_COLOR_RE)) {
      findings.push({
        rule: 'no-raw-tailwind-color',
        file: normalizedFile,
        line: lineNum,
        match: m[0],
        message: `Raw Tailwind palette class "${m[0]}" leaks theme polarity; use semantic design tokens.`
      })
    }

    ARBITRARY_MICRO_FONT_RE.lastIndex = 0
    for (const m of lineText.matchAll(ARBITRARY_MICRO_FONT_RE)) {
      findings.push({
        rule: 'no-arbitrary-micro-font',
        file: normalizedFile,
        line: lineNum,
        match: m[0],
        message: `Arbitrary micro font size "${m[0]}"; use semantic typography utilities (text-2xs, text-xs, text-sm).`
      })
    }

    ZUSTAND_WHOLE_STORE_DESTRUCTURE_RE.lastIndex = 0
    for (const m of lineText.matchAll(ZUSTAND_WHOLE_STORE_DESTRUCTURE_RE)) {
      findings.push({
        rule: 'no-zustand-whole-store-destructure',
        file: normalizedFile,
        line: lineNum,
        match: m[0],
        message:
          'Whole-store Zustand destructuring subscribes to every field; pass a narrow selector `(s) => s.field`.'
      })
    }
  }

  return findings
}

function walkRendererFiles(dir: string, rootDir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '__tests__') {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkRendererFiles(full, rootDir, out)
      continue
    }
    const ext = extname(entry.name)
    if (ext !== '.ts' && ext !== '.tsx') continue
    if (
      entry.name.endsWith('.test.ts') ||
      entry.name.endsWith('.test.tsx') ||
      entry.name.endsWith('.spec.ts') ||
      entry.name.endsWith('.spec.tsx') ||
      entry.name.endsWith('.d.ts') ||
      entry.name.endsWith('.stories.tsx')
    ) {
      continue
    }
    out.push(normalizePath(relative(rootDir, full)))
  }
}

export function runUiGuardrails(options?: {
  rootDir?: string
  files?: string[]
  strict?: boolean
}): {
  filesScanned: number
  allFindings: UiGuardrailFinding[]
  violations: UiGuardrailFinding[]
  grandfatheredCount: number
  countsByFile: Record<string, number>
} {
  const rootDir = resolve(options?.rootDir ?? process.cwd())
  const files: string[] = []
  if (options?.files && options.files.length > 0) {
    for (const file of options.files) {
      files.push(normalizePath(file))
    }
  } else {
    walkRendererFiles(join(rootDir, 'src/renderer'), rootDir, files)
    files.sort()
  }

  const allFindings: UiGuardrailFinding[] = []
  const violations: UiGuardrailFinding[] = []
  const countsByFile: Record<string, number> = {}
  let grandfatheredCount = 0

  for (const relPath of files) {
    const absPath = resolve(rootDir, relPath)
    const source = readFileSync(absPath, 'utf8')
    const fileFindings = scanSourceForUiGuardrails(relPath, source)
    if (fileFindings.length === 0) continue

    allFindings.push(...fileFindings)
    countsByFile[relPath] = fileFindings.length

    const cap = options?.strict ? 0 : (BASELINE_FILE_CAPS[relPath] ?? 0)
    if (fileFindings.length > cap) {
      violations.push(...fileFindings.slice(cap))
      grandfatheredCount += cap
    } else {
      grandfatheredCount += fileFindings.length
    }
  }

  return {
    filesScanned: files.length,
    allFindings,
    violations,
    grandfatheredCount,
    countsByFile
  }
}

function main(): void {
  const args = process.argv.slice(2)
  const strict = args.includes('--strict')
  const printBaseline = args.includes('--print-baseline')
  const filesIdx = args.indexOf('--files')
  const explicitFiles =
    filesIdx >= 0 ? args.slice(filesIdx + 1).filter((arg) => !arg.startsWith('--')) : undefined

  const result = runUiGuardrails({
    files: explicitFiles,
    strict: strict || Boolean(explicitFiles && explicitFiles.length > 0)
  })

  if (printBaseline) {
    const sorted = Object.fromEntries(
      Object.entries(result.countsByFile).sort(([a], [b]) => a.localeCompare(b))
    )
    console.log(JSON.stringify(sorted, null, 2))
    return
  }

  if (result.violations.length > 0) {
    console.error(
      `[check-ui-guardrails] Found ${result.violations.length} UI guardrail violation(s) across ${result.filesScanned} file(s):`
    )
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`)
    }
    process.exitCode = 1
    return
  }

  console.log(
    `[check-ui-guardrails] OK — scanned ${result.filesScanned} renderer files (0 new violations, ${result.grandfatheredCount} baseline grandfathered).`
  )
}

if (import.meta.main) {
  main()
}
