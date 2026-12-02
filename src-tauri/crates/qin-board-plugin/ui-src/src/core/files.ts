import type { Transport } from './transport'

export interface DirEntry {
  name: string
  path: string
  dir: boolean
  size?: number | null
  locked?: boolean
}

export interface DirListing {
  path: string
  entries: DirEntry[]
  truncated: boolean
}

export type FilePreview =
  | { kind: 'text'; path: string; size: number; truncated: boolean; content: string }
  | { kind: 'image'; path: string; size: number; data_url: string }
  | { kind: 'binary'; path: string; size: number; reason?: string }

export interface SearchHit {
  path: string
  dir: boolean
}

export interface GitFile {
  path: string
  code: string
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflict' | string
  staged: boolean
  locked?: boolean
}

export type GitStatus = { repo: false } | { repo: true; branch: string | null; files: GitFile[] }

export type GitDiff =
  | { kind: 'diff'; path: string; diff: string; truncated: boolean }
  | { kind: 'untracked'; path: string }

export interface FilesApi {
  listDir: (root: string, path?: string) => Promise<DirListing>
  readFile: (root: string, path: string) => Promise<FilePreview>
  searchFiles: (root: string, query: string) => Promise<{ results: SearchHit[]; truncated: boolean }>
  gitStatus: (root: string) => Promise<GitStatus>
  gitDiff: (root: string, path: string) => Promise<GitDiff>
}

export function createFilesApi(transport: Pick<Transport, 'files'>): FilesApi {
  return {
    listDir: (root, path = '') => transport.files('list_dir', { root, path }),
    readFile: (root, path) => transport.files('read_file', { root, path }),
    searchFiles: (root, query) => transport.files('search_files', { root, query }, 30000),
    gitStatus: (root) => transport.files('git_status', { root }),
    gitDiff: (root, path) => transport.files('git_diff', { root, path })
  }
}

const PATH_EXT =
  /\.(?:[cm]?[jt]sx?|json5?|rs|toml|ya?ml|md|mdx|txt|css|scss|less|html?|vue|svelte|py|go|java|kt|kts|swift|m|mm|h|hpp|c|cc|cpp|rb|php|sh|bash|zsh|fish|sql|xml|plist|gradle|lock|ini|cfg|conf|env\.example|proto|graphql|gql|dart|lua|ex|exs|zig|nix|tf|svg|png|jpe?g|gif|webp|csv|log)$/i

/**
 * Recognises inline-code / tool-argument strings that name a workspace file,
 * e.g. `src/App.tsx`, `./a.rs:42`, `/abs/path/file.ts:10:3`. Returns the path
 * with any `:line[:col]` suffix split off, or null for ordinary code.
 */
export function parseFileRef(raw: string): { path: string; line: number | null } | null {
  const text = raw.trim()
  if (!text || text.length > 400 || /\s/.test(text) || /^[a-z]+:\/\//i.test(text)) return null
  const m = /^(.*?)(?::(\d+))?(?::\d+)?$/.exec(text)
  if (!m) return null
  const path = m[1]
  if (!path || path.endsWith('/')) return null
  const base = path.split('/').pop() || ''
  const looksLikeFile = PATH_EXT.test(base) || /^(?:Makefile|Dockerfile|AGENTS\.md|README|LICENSE)$/i.test(base)
  if (!looksLikeFile) return null
  if (!path.includes('/') && !/^[\w.-]+\.[\w]+$/.test(path)) return null
  return { path, line: m[2] ? Number(m[2]) : null }
}

/** Maps an absolute path under `root` to a root-relative one; leaves other paths untouched. */
export function relativeToRoot(root: string | null | undefined, path: string): string {
  if (!root) return path
  const base = root.replace(/\/+$/, '')
  if (path === base) return ''
  if (path.startsWith(`${base}/`)) return path.slice(base.length + 1)
  return path.replace(/^\.\//, '')
}

export function formatBytes(size: number | null | undefined): string {
  if (size == null || !Number.isFinite(size)) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

const LANG_BY_EXT: Record<string, string> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'jsx',
  mjs: 'javascript',
  cjs: 'javascript',
  rs: 'rust',
  py: 'python',
  go: 'go',
  swift: 'swift',
  json: 'json',
  toml: 'toml',
  yml: 'yaml',
  yaml: 'yaml',
  md: 'markdown',
  css: 'css',
  html: 'html',
  sh: 'bash',
  sql: 'sql',
  vue: 'vue'
}

export function languageOf(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() || ''
  return LANG_BY_EXT[ext] || ext || 'text'
}
