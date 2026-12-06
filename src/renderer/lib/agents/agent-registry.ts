/**
 * ADR-004.3: Agent Registry — per-agent launch metadata for the
 * terminal-native CLI agent launcher.
 *
 * Each agent has a different "interactive TUI + seed prompt" invocation
 * (`claude "P"`, `codex "P"`, `gemini -i "P"`, `opencode --prompt "P"`). This is
 * APP-OWNED launch metadata that the ACP Registry does not provide — the ACP
 * Registry only publishes the agent's ACP-server invocation (JSON-RPC over
 * stdio), which would dump raw JSON-RPC into the terminal if launched. See
 * ADR-004.6: `registryId` links a built-in to its ACP Registry entry purely for
 * identity reuse (icon, display name, description); it is NEVER used to derive
 * the launch command. The `command`/`baseArgs`/`promptMode` fields here are
 * authoritative for the TUI route.
 *
 * Icons are bundled from the ACP Registry CDN at build time (16x16 monochrome
 * `currentColor` per the registry FORMAT spec) so the default experience is
 * fully offline. `acp-registry-catalog.ts` will only ever borrow an icon
 * already present here — never a remote URL.
 */

import ampIcon from '@/assets/agent-icons/acp/amp-acp.svg?raw'
import clineIcon from '@/assets/agent-icons/acp/cline.svg?raw'
import copilotIcon from '@/assets/agent-icons/acp/github-copilot-cli.svg?raw'
import gooseIcon from '@/assets/agent-icons/acp/goose.svg?raw'
import grokIcon from '@/assets/agent-icons/acp/grok-build.svg?raw'
import kimiIcon from '@/assets/agent-icons/acp/kimi.svg?raw'
import qwenCodeIcon from '@/assets/agent-icons/acp/qwen-code.svg?raw'
import claudeCodeIcon from '@/assets/agent-icons/claude-code.svg?raw'
import codeIcon from '@/assets/agent-icons/code.svg?raw'
import codexIcon from '@/assets/agent-icons/codex.svg?raw'
import cursorIcon from '@/assets/agent-icons/cursor.svg?raw'
import geminiIcon from '@/assets/agent-icons/gemini-cli.svg?raw'
import opencodeIcon from '@/assets/agent-icons/opencode.svg?raw'
import piIcon from '@/assets/agent-icons/pi.svg?raw'
import sparklesIcon from '@/assets/agent-icons/sparkles.svg?raw'
import terminalIcon from '@/assets/agent-icons/terminal.svg?raw'

/**
 * How the user's prompt is supplied to the agent's argv.
 *  - 'positional': prompt is appended as the final argv element
 *  - 'flag':       prompt follows `promptFlag` (e.g. `['-i', prompt]`)
 *  - 'none':       agent launched with no seed prompt (prompt ignored; the user
 *                  types it after the TUI boots)
 */
export type AgentPromptMode = 'positional' | 'flag' | 'none'

/** How a scanned vendor session is resumed on the CLI TUI. */
export type AgentResumeKind = 'flag' | 'subcommand' | 'file-flag'

export interface AgentResumeMode {
  kind: AgentResumeKind
  /** `--resume`, `resume`, or `--session`. */
  token: string
}

export interface TerminalAgentDefinition {
  /** Stable launch-table id, e.g. 'claude-code'. */
  id: string
  /** Display name, e.g. 'Claude Code'. */
  name: string
  /** Resolvable binary name or absolute path, e.g. 'claude'. */
  command: string
  /** Static args always prepended before the prompt (e.g. gemini's '-i'). */
  baseArgs: string[]
  /** How the user's prompt is supplied to the agent. */
  promptMode: AgentPromptMode
  /** Required when `promptMode === 'flag'`; the flag the prompt follows. */
  promptFlag?: string
  /**
   * Optional env requirements. Values may reference an existing env var with a
   * leading `$` (e.g. `{ ANTHROPIC_API_KEY: '$ANTHROPIC_API_KEY' }`), resolved
   * at launch time against the process/project env.
   */
  env?: Record<string, string>
  /** Resolved icon SVG markup (bundled inline so currentColor inherits). */
  icon?: string
  /** Optional link to an ACP Registry entry for identity reuse (ADR-004.6). */
  registryId?: string
  /** True for app-shipped definitions; false for user-defined agents. */
  isBuiltIn: boolean
  /** Present on built-ins that can resume a scanned vendor session. */
  resumeMode?: AgentResumeMode
}

/**
 * Pure builder: turn a definition + prompt into a `{ program, args }` pair.
 *
 * No side effects, trivially unit-testable. The prompt is returned as a discrete
 * argv element — it is the caller's contract (and the Rust spawn path's) to pass
 * `args` without shell interpolation. A blank/whitespace-only prompt is treated
 * as "no prompt" so the agent simply boots its TUI.
 */
export function buildAgentArgv(
  def: TerminalAgentDefinition,
  prompt: string | undefined
): { program: string; args: string[] } {
  const args = [...def.baseArgs]
  const hasPrompt = typeof prompt === 'string' && prompt.trim().length > 0

  if (hasPrompt && def.promptMode === 'positional') {
    args.push(prompt as string)
  } else if (hasPrompt && def.promptMode === 'flag' && def.promptFlag) {
    args.push(def.promptFlag, prompt as string)
  }

  return { program: def.command, args }
}

/**
 * Built-in agent definitions, seeded from the validated CLI conventions in
 * ADR-004. These are the INTERACTIVE TUI invocations, deliberately distinct from
 * each agent's ACP-server invocation.
 *
 * Notes captured from the ADR's validation table:
 *  - Claude Code / Codex / Cursor use a positional prompt.
 *  - Gemini uses `-i/--prompt-interactive` (NOT `-p`, which is non-interactive).
 *  - OpenCode's positional arg is a PROJECT PATH, so the prompt must use
 *    `--prompt`.
 *  - pi also uses a positional prompt (the first non-flag argument seeds the
 *    TUI with a starting prompt).
 */
export const BUILT_IN_AGENTS: readonly TerminalAgentDefinition[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    command: 'claude',
    baseArgs: [],
    promptMode: 'positional',
    registryId: 'claude-acp',
    icon: claudeCodeIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  },
  {
    id: 'claude-agent-teams',
    name: 'Claude Agent Teams',
    command: 'claude',
    baseArgs: [],
    promptMode: 'positional',
    env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' },
    registryId: 'claude-acp',
    icon: claudeCodeIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  },
  {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    baseArgs: [],
    promptMode: 'positional',
    registryId: 'codex-acp',
    icon: codexIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'subcommand', token: 'resume' }
  },
  {
    id: 'cursor',
    name: 'Cursor',
    command: 'cursor-agent',
    baseArgs: [],
    promptMode: 'positional',
    registryId: 'cursor',
    icon: cursorIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    command: 'gemini',
    baseArgs: [],
    promptMode: 'flag',
    promptFlag: '-i',
    registryId: 'gemini',
    icon: geminiIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    baseArgs: [],
    promptMode: 'flag',
    promptFlag: '--prompt',
    registryId: 'opencode',
    icon: opencodeIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--session' }
  },
  {
    id: 'pi',
    name: 'pi',
    command: 'pi',
    baseArgs: [],
    // pi accepts a positional seed prompt (the first non-flag argument is
    // loaded as the initial prompt in the TUI). Confirmed via pi --help:
    // "<prompt>" optional — seed the conversation with a starting prompt.
    promptMode: 'positional',
    registryId: 'pi-acp',
    icon: piIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'file-flag', token: '--session' }
  },
  {
    id: 'aider',
    name: 'Aider',
    command: 'aider',
    baseArgs: [],
    promptMode: 'flag',
    promptFlag: '--message',
    icon: codeIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--restore-chat-history' }
  },
  {
    id: 'goose',
    name: 'Goose',
    command: 'goose',
    baseArgs: ['session'],
    promptMode: 'none',
    registryId: 'goose',
    icon: gooseIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  },
  {
    id: 'amp',
    name: 'Amp',
    command: 'amp',
    baseArgs: [],
    promptMode: 'positional',
    registryId: 'amp-acp',
    icon: ampIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'subcommand', token: 'threads' }
  },
  {
    id: 'cline',
    name: 'Cline',
    command: 'cline',
    baseArgs: [],
    promptMode: 'positional',
    registryId: 'cline',
    icon: clineIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  },
  {
    id: 'kimi',
    name: 'Kimi',
    command: 'kimi',
    baseArgs: [],
    promptMode: 'flag',
    promptFlag: '--prompt',
    registryId: 'kimi',
    icon: kimiIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--continue' }
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    command: 'qwen',
    baseArgs: [],
    promptMode: 'flag',
    promptFlag: '-i',
    registryId: 'qwen-code',
    icon: qwenCodeIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  },
  {
    id: 'copilot-cli',
    name: 'Copilot CLI',
    command: 'copilot',
    baseArgs: [],
    promptMode: 'flag',
    promptFlag: '-i',
    registryId: 'github-copilot-cli',
    icon: copilotIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  },
  {
    id: 'crush',
    name: 'Crush',
    command: 'crush',
    baseArgs: [],
    promptMode: 'positional',
    icon: terminalIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--continue' }
  },
  {
    id: 'kiro',
    name: 'Kiro',
    command: 'kiro-cli',
    baseArgs: ['chat'],
    promptMode: 'positional',
    icon: sparklesIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  },
  {
    id: 'grok',
    name: 'Grok',
    command: 'grok',
    baseArgs: [],
    promptMode: 'positional',
    registryId: 'grok-build',
    icon: grokIcon as string,
    isBuiltIn: true,
    resumeMode: { kind: 'flag', token: '--resume' }
  }
] as const

/** Look up a built-in agent definition by its launch-table id. */
export function getBuiltInAgent(id: string): TerminalAgentDefinition | undefined {
  return BUILT_IN_AGENTS.find((a) => a.id === id)
}
