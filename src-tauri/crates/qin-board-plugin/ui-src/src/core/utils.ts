import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

export function basename(p?: string | null): string {
  if (!p) return ''
  const trimmed = p.replace(/[\\/]+$/, '')
  if (!trimmed) return p
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx === -1 ? trimmed : trimmed.slice(idx + 1)
}

export function shortId(id?: string | null): string {
  if (!id) return ''
  return id.length <= 12 ? id : id.slice(0, 10)
}

export function relTime(ms?: number | null, now = Date.now()): string {
  if (!ms || !Number.isFinite(ms)) return ''
  const diff = Math.max(0, Math.floor((now - ms) / 1000))
  if (diff < 10) return '刚刚'
  if (diff < 60) return `${diff}秒前`
  const min = Math.floor(diff / 60)
  if (min < 60) return `${min}分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}小时前`
  const day = Math.floor(hr / 24)
  if (day < 30) return `${day}天前`
  return new Date(ms).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

export function formatTokens(n?: number | null): string {
  if (!n || !Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

export function stateInfo(state?: string | null): { tone: 'run' | 'wait' | 'done' | 'fail' | 'idle'; label: string } {
  switch (state) {
    case 'streaming':
    case 'generating':
    case 'running':
      return { tone: 'run', label: '运行中' }
    case 'waiting':
    case 'tool_running':
      return { tone: 'wait', label: '等待中' }
    case 'completed':
    case 'done':
      return { tone: 'done', label: '已完成' }
    case 'failed':
    case 'error':
      return { tone: 'fail', label: '失败' }
    case 'stopped':
      return { tone: 'idle', label: '已停止' }
    default:
      return { tone: 'idle', label: '空闲' }
  }
}

export function errorMessage(error: unknown): string {
  if (!error) return '未知错误'
  if (typeof error === 'string') return error
  if (typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return String(error)
}

export function truncate(text?: string | null, max = 160): string {
  const s = String(text ?? '')
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`
}
