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

export type StateTone = 'run' | 'wait' | 'done' | 'fail' | 'idle'

export function normalizeStateKey(state?: string | null): string {
  if (typeof state !== 'string') return ''
  return state.trim().toLowerCase().replace(/[\s-]+/g, '_')
}

export function stateInfo(state?: string | null): { tone: StateTone; label: string } {
  const raw = typeof state === 'string' ? state.trim() : ''
  const key = normalizeStateKey(raw)
  switch (key) {
    case 'streaming':
    case 'generating':
    case 'running':
    case 'processing':
    case 'thinking':
    case 'active':
    case 'in_progress':
    case 'working':
    case 'busy':
      return { tone: 'run', label: '运行中' }
    case 'background':
    case 'background_running':
    case 'bg':
    case 'bg_running':
      return { tone: 'wait', label: '后台运行' }
    case 'tool_running':
    case 'running_tool':
      return { tone: 'wait', label: '执行工具' }
    case 'waiting_permission':
    case 'permission':
    case 'awaiting_permission':
      return { tone: 'wait', label: '待审批' }
    case 'waiting_ask':
    case 'awaiting_ask':
    case 'ask':
      return { tone: 'wait', label: '待回答' }
    case 'waiting':
    case 'awaiting':
      return { tone: 'wait', label: '等待中' }
    case 'blocked':
      return { tone: 'wait', label: '阻塞中' }
    case 'queued':
    case 'spawned':
    case 'pending':
    case 'waiting_capacity':
      return { tone: 'wait', label: '排队中' }
    case 'running_stale':
    case 'stalled':
      return { tone: 'wait', label: '停滞等待' }
    case 'retrying':
    case 'rate_limited':
      return { tone: 'wait', label: '限流重试' }
    case 'compacting':
      return { tone: 'wait', label: '压缩中' }
    case 'reloading':
      return { tone: 'wait', label: '重载中' }
    case 'ready':
      return { tone: 'done', label: '就绪' }
    case 'completed':
    case 'done':
    case 'compacted':
    case 'reloaded':
      return { tone: 'done', label: '已完成' }
    case 'crashed':
      return { tone: 'fail', label: '异常崩溃' }
    case 'failed':
    case 'error':
      return { tone: 'fail', label: '失败' }
    case 'stopped':
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
      return { tone: 'idle', label: '已停止' }
    case 'closed':
      return { tone: 'idle', label: '已关闭' }
    case 'detached':
    case 'suspended':
    case 'paused':
      return { tone: 'idle', label: '后台挂起' }
    case '':
    case 'idle':
    case 'attached':
      return { tone: 'idle', label: '空闲' }
    default:
      if (key.includes('background') || key.startsWith('bg_')) {
        return { tone: 'wait', label: '后台运行' }
      }
      if (key.includes('wait') || key.includes('queue') || key.includes('retry') || key.includes('stall')) {
        return { tone: 'wait', label: raw }
      }
      if (key.includes('run') || key.includes('stream') || key.includes('generat') || key.includes('process')) {
        return { tone: 'run', label: raw }
      }
      if (key.includes('fail') || key.includes('err') || key.includes('crash')) {
        return { tone: 'fail', label: raw }
      }
      return { tone: 'idle', label: raw }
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
