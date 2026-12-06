import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { resumePlanMock, resumeSpawnMock, terminalResumeMock, terminalSpawnMock, terminalTerminateMock, logErrorMock } =
  vi.hoisted(() => ({
    resumePlanMock: vi.fn(),
    resumeSpawnMock: vi.fn(),
    terminalResumeMock: vi.fn(),
    terminalSpawnMock: vi.fn(),
    terminalTerminateMock: vi.fn(),
    logErrorMock: vi.fn()
  }))

vi.mock('@/lib/agent-hooks-api', () => ({
  agentHooksApi: {
    resumePlan: resumePlanMock,
    resumeSpawn: resumeSpawnMock
  }
}))

vi.mock('@/lib/log-api', () => ({ logFrontendError: logErrorMock }))

vi.mock('@/lib/terminal-api', () => ({
  terminalApi: {
    resume: terminalResumeMock,
    spawn: terminalSpawnMock,
    terminate: terminalTerminateMock,
    closeView: vi.fn().mockResolvedValue({ success: true, data: undefined }),
    watch: vi.fn()
  }
}))

vi.mock('@/hooks/use-mobile-web-shell', () => ({
  useMobileWebShell: () => false
}))

vi.mock('@/hooks/use-pane-dnd', () => ({
  usePaneDnd: () => ({ isDragging: false, previewTarget: null })
}))

vi.mock('@/components/workspace/WorkspaceTabBar', () => ({
  WorkspaceTabBar: () => <div data-testid="tabbar-stub" />
}))
vi.mock('@/components/workspace/DropZoneOverlay', () => ({
  DropZoneOverlay: () => null
}))
vi.mock('@/components/terminal/ConnectedTerminal', () => ({
  ConnectedTerminal: ({ terminalId }: { terminalId?: string }) => (
    <div data-testid="connected-terminal-stub">{terminalId}</div>
  )
}))
vi.mock('@/components/terminal/TerminalAgentSurface', () => ({
  TerminalAgentSurface: ({ children }: { children: (visible: boolean) => React.JSX.Element }) =>
    children(true)
}))

import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { terminalTabId, useWorkspaceStore } from '@/stores/workspace-store'
import type { LeafNode } from '@/types/workspace.types'
import { PaneContent } from './PaneContent'

describe('PaneContent — disconnected/missing cards close & recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProjectStore.setState({ activeProjectId: 'proj-1' })
    useTerminalStore.setState({
      terminals: [],
      activeTerminalId: '',
      ptyIdIndex: new Map(),
      cleanupRecoveries: {}
    })
    useWorkspaceStore.getState().resetLayout()
    terminalTerminateMock.mockResolvedValue({ success: false, code: 'TERMINAL_GONE', error: 'gone' })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('closes the ONLY disconnected terminal tab in 1 click via the card Close terminal button', () => {
    const pane: LeafNode = {
      type: 'leaf',
      id: 'pane-only',
      activeTabId: terminalTabId('disc-only'),
      tabs: [{ type: 'terminal', id: terminalTabId('disc-only'), terminalId: 'disc-only' }]
    }
    useWorkspaceStore.setState({ root: pane, activePaneId: 'pane-only' })
    useTerminalStore.setState({
      terminals: [
        {
          id: 'disc-only',
          name: 'Shell',
          projectId: 'proj-1',
          shell: 'zsh',
          cwd: '/work',
          ptyId: 'pty-dead',
          healthStatus: 'disconnected',
          output: []
        }
      ],
      activeTerminalId: 'disc-only',
      ptyIdIndex: new Map([['pty-dead', 'disc-only']])
    })

    render(
      <MemoryRouter>
        <PaneContent pane={pane} />
      </MemoryRouter>
    )

    const closeBtn = screen.getByRole('button', { name: /close terminal|关闭终端/i })
    fireEvent.click(closeBtn)

    expect(useTerminalStore.getState().terminals).toEqual([])
    const root = useWorkspaceStore.getState().root
    expect(root.type === 'leaf' && root.tabs).toEqual([])
  })

  it('shows a Close terminal button on the missing-record card and removes the orphan tab', () => {
    const pane: LeafNode = {
      type: 'leaf',
      id: 'pane-orphan',
      activeTabId: terminalTabId('missing-rec'),
      tabs: [{ type: 'terminal', id: terminalTabId('missing-rec'), terminalId: 'missing-rec' }]
    }
    useWorkspaceStore.setState({ root: pane, activePaneId: 'pane-orphan' })

    render(
      <MemoryRouter>
        <PaneContent pane={pane} />
      </MemoryRouter>
    )

    const closeBtn = screen.getByRole('button', { name: /close terminal|关闭终端/i })
    fireEvent.click(closeBtn)

    const root = useWorkspaceStore.getState().root
    expect(root.type === 'leaf' && root.tabs).toEqual([])
  })

  it('retries a disconnected hook-backed terminal on TERMINAL_GONE via host resumePlan + resumeSpawn', async () => {
    const pane: LeafNode = {
      type: 'leaf',
      id: 'pane-hook',
      activeTabId: terminalTabId('hook-term'),
      tabs: [{ type: 'terminal', id: terminalTabId('hook-term'), terminalId: 'hook-term' }]
    }
    useWorkspaceStore.setState({ root: pane, activePaneId: 'pane-hook' })
    useTerminalStore.setState({
      terminals: [
        {
          id: 'hook-term',
          name: 'Claude',
          projectId: 'proj-1',
          conversationId: '018f7a1c-1b4d-7c8a-9f01-0123456789ab',
          shell: 'zsh',
          cwd: '/work',
          ptyId: 'pty-old',
          healthStatus: 'disconnected',
          agentDescriptor: { descriptorId: 'desc-1', generation: 2 },
          output: []
        }
      ],
      activeTerminalId: 'hook-term',
      ptyIdIndex: new Map([['pty-old', 'hook-term']])
    })

    terminalResumeMock
      .mockResolvedValueOnce({ success: false, code: 'TERMINAL_GONE', error: 'gone' })
      .mockResolvedValueOnce({
        success: true,
        data: {
          terminal: {
            id: 'pty-resumed',
            shell: 'zsh',
            cwd: '/work',
            pid: 99,
            cols: 80,
            rows: 24,
            latestSeq: 0,
            gap: false
          },
          claim: 'resumed-claim'
        }
      })
    resumePlanMock.mockResolvedValueOnce({ plan_id: 'plan-hook' })
    resumeSpawnMock.mockResolvedValueOnce({
      pty_id: 'pty-resumed',
      generation: 3,
      attempt_id: 'att-1',
      pending_confirmation: true,
      restore_state: 'pending_confirmation'
    })

    render(
      <MemoryRouter>
        <PaneContent pane={pane} />
      </MemoryRouter>
    )

    fireEvent.click(screen.getByRole('button', { name: /retry|重试/i }))

    await waitFor(() => {
      const updated = useTerminalStore.getState().terminals.find((t) => t.id === 'hook-term')
      expect(updated?.ptyId).toBe('pty-resumed')
      expect(updated?.healthStatus).toBe('running')
      expect(updated?.agentDescriptor).toEqual({ descriptorId: 'desc-1', generation: 3 })
    })
    expect(resumePlanMock).toHaveBeenCalledWith({
      descriptor_id: 'desc-1',
      project_id: 'proj-1',
      expected_generation: 2
    })
    expect(resumeSpawnMock).toHaveBeenCalledWith({
      plan_id: 'plan-hook',
      descriptor_id: 'desc-1',
      expected_generation: 2
    })
    expect(terminalSpawnMock).not.toHaveBeenCalled()
  })

  it('respawns a plain shell terminal in place when retry finds the old PTY gone', async () => {
    const pane: LeafNode = {
      type: 'leaf',
      id: 'pane-shell',
      activeTabId: terminalTabId('shell-term'),
      tabs: [{ type: 'terminal', id: terminalTabId('shell-term'), terminalId: 'shell-term' }]
    }
    useWorkspaceStore.setState({ root: pane, activePaneId: 'pane-shell' })
    useTerminalStore.setState({
      terminals: [
        {
          id: 'shell-term',
          name: 'Shell',
          projectId: 'proj-1',
          shell: 'zsh',
          cwd: '/work/app',
          ptyId: 'pty-dead-shell',
          healthStatus: 'disconnected',
          output: []
        }
      ],
      activeTerminalId: 'shell-term',
      ptyIdIndex: new Map([['pty-dead-shell', 'shell-term']])
    })

    terminalResumeMock.mockResolvedValueOnce({
      success: false,
      code: 'TERMINAL_GONE',
      error: 'gone'
    })
    terminalSpawnMock.mockResolvedValueOnce({
      success: true,
      data: { id: 'pty-respawned', claim: 'new-claim', shell: 'zsh', cwd: '/work/app' }
    })

    render(
      <MemoryRouter>
        <PaneContent pane={pane} />
      </MemoryRouter>
    )

    fireEvent.click(screen.getByRole('button', { name: /retry|重试/i }))

    await waitFor(() => {
      const updated = useTerminalStore.getState().terminals.find((t) => t.id === 'shell-term')
      expect(updated?.ptyId).toBe('pty-respawned')
      expect(updated?.healthStatus).toBe('running')
    })
    expect(terminalSpawnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        shell: 'zsh',
        cwd: '/work/app'
      })
    )
    expect(resumePlanMock).not.toHaveBeenCalled()
  })
})
