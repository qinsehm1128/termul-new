import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Terminal } from '@/types/project'
import {
  useProjectsWithActivity,
  useProjectsWithBlockedAgents,
  useTerminalStore
} from './terminal-store'

const terminal = (id: string, projectId: string, extra: Partial<Terminal> = {}): Terminal =>
  ({ id, projectId, name: id, shell: 'bash', ...extra }) as Terminal

beforeEach(() => {
  useTerminalStore.setState({ terminals: [] })
})

describe('project status selectors', () => {
  it('treats a working agent as project activity even without fresh output', () => {
    useTerminalStore.setState({
      terminals: [
        terminal('t1', 'p1', {
          ptyId: 'pty',
          kind: 'agent',
          agentId: 'claude-code',
          agentState: 'working',
          hasActivity: false
        })
      ]
    })
    const { result } = renderHook(() => useProjectsWithActivity())
    expect(result.current).toEqual(['p1'])
  })

  it('ignores output in a project whose agent reported idle', () => {
    useTerminalStore.setState({
      terminals: [
        terminal('t1', 'p1', {
          ptyId: 'pty',
          kind: 'agent',
          agentId: 'claude-code',
          agentState: 'idle',
          hasActivity: true
        })
      ]
    })
    const { result } = renderHook(() => useProjectsWithActivity())
    expect(result.current).toEqual([])
  })

  it('falls back to output activity for terminals without agent state', () => {
    useTerminalStore.setState({
      terminals: [terminal('t1', 'p1', { ptyId: 'pty', hasActivity: true })]
    })
    const { result } = renderHook(() => useProjectsWithActivity())
    expect(result.current).toEqual(['p1'])
  })

  it('reports projects whose agent is blocked', () => {
    useTerminalStore.setState({
      terminals: [
        terminal('t1', 'p1', { ptyId: 'pty', kind: 'agent', agentState: 'blocked' }),
        terminal('t2', 'p2', { ptyId: 'pty', kind: 'agent', agentState: 'working' })
      ]
    })
    const { result } = renderHook(() => useProjectsWithBlockedAgents())
    expect([...result.current]).toEqual(['p1'])
  })

  it('updates when a terminal changes state', () => {
    useTerminalStore.setState({
      terminals: [terminal('t1', 'p1', { ptyId: 'pty', kind: 'agent', agentState: 'idle' })]
    })
    const { result } = renderHook(() => useProjectsWithActivity())
    expect(result.current).toEqual([])
    act(() => useTerminalStore.getState().setTerminalAgentState('t1', 'working'))
    expect(result.current).toEqual(['p1'])
  })
})
