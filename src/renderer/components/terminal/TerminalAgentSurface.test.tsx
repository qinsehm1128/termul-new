import type { AgentChatSnapshot } from '@shared/types/agent-chat.types'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initializeI18n } from '../../i18n'
import { useAgentHookStateStore } from '../../stores/agent-hook-state-store'
import { useWorktreePromptQueueStore } from '../../stores/worktree-prompt-queue-store'
import { dispatchTerminalAgentViewAction, TerminalAgentSurface } from './TerminalAgentSurface'

const mocks = vi.hoisted(() => ({
  snapshot: null as AgentChatSnapshot | null,
  error: null as string | null,
  refresh: vi.fn(),
  loadOlder: vi.fn(),
  loadingOlder: false,
  browsingOlder: false,
  returnLatest: vi.fn(),
  send: vi.fn(),
  control: vi.fn(),
  terminalWrite: vi.fn(),
  inferPermissionAnswered: vi.fn(),
  addAgentChatTab: vi.fn(),
  mount: vi.fn(),
  unmount: vi.fn(),
  chatThrows: false,
  terminals: [] as Array<Record<string, unknown>>,
  acpSessions: {} as Record<string, Record<string, unknown>>
}))
vi.mock('../../hooks/use-terminal-agent-chat', () => ({
  useTerminalAgentChat: () => ({
    snapshot: mocks.snapshot,
    error: mocks.error,
    loadOlder: mocks.loadOlder,
    loadingOlder: mocks.loadingOlder,
    browsingOlder: mocks.browsingOlder,
    returnLatest: mocks.returnLatest,
    refresh: mocks.refresh
  })
}))
vi.mock('../../lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('../../lib/agent-chat-api', () => ({
  agentChatApi: { send: mocks.send, control: mocks.control }
}))
vi.mock('../../lib/api', () => ({
  terminalApi: { write: mocks.terminalWrite }
}))
vi.mock('../../lib/worktree-ops-api', () => ({
  worktreeOpsApi: { inferPermissionAnswered: mocks.inferPermissionAnswered }
}))
vi.mock('../../stores/workspace-store', () => ({
  useWorkspaceStore: {
    getState: () => ({ addAgentChatTab: mocks.addAgentChatTab })
  }
}))
vi.mock('../../stores/terminal-store', () => ({
  useTerminalStore: (select: (state: unknown) => unknown) => select({ terminals: mocks.terminals })
}))
vi.mock('../../features/agent-session/stores/acp-store', () => ({
  useAcpStore: (select: (state: unknown) => unknown) => select({ sessions: mocks.acpSessions })
}))
vi.mock('../../features/agent-session/chat/ChatMessageList', () => ({
  ChatMessageList: ({ items }: { items: unknown[] }) => {
    if (mocks.chatThrows) throw new Error('chat render failed')
    return <div data-testid="shared-timeline" data-count={items.length} />
  }
}))
function Pty({ visible }: { visible: boolean }) {
  useEffect(() => {
    mocks.mount()
    return () => mocks.unmount()
  }, [])
  return (
    <div data-testid="pty" data-visible={String(visible)}>
      PTY stays alive
    </div>
  )
}
let nextId = 0
function surface(id = `tab-${++nextId}`) {
  return (
    <TerminalAgentSurface terminalId={id} ptyId="host-pty" isVisible>
      {(visible) => <Pty visible={visible} />}
    </TerminalAgentSurface>
  )
}
function openChat() {
  fireEvent.click(screen.getByRole('button', { name: 'Chat', exact: true }))
}

beforeEach(() => {
  mocks.snapshot = {
    terminal_id: 'host-pty',
    session_id: 's1',
    agent: 'qin-code',
    cursor: 1,
    messages: [],
    tool_calls: [],
    reset: false,
    deliveries: [],
    state: 'ready',
    hook_state: 'idle'
  }
  mocks.error = null
  mocks.loadingOlder = false
  mocks.browsingOlder = false
  mocks.returnLatest.mockReset().mockResolvedValue(undefined)
  mocks.loadOlder.mockReset().mockResolvedValue(undefined)
  for (const mock of [
    mocks.refresh,
    mocks.send,
    mocks.control,
    mocks.terminalWrite,
    mocks.inferPermissionAnswered,
    mocks.addAgentChatTab,
    mocks.mount,
    mocks.unmount
  ])
    mock.mockReset()
  mocks.refresh.mockResolvedValue(undefined)
  mocks.send.mockResolvedValue({})
  mocks.control.mockResolvedValue({})
  mocks.terminalWrite.mockResolvedValue({ success: true })
  mocks.inferPermissionAnswered.mockResolvedValue({
    success: true,
    data: { transitioned: true, state: null }
  })
  mocks.chatThrows = false
  mocks.terminals = [{ id: 'agent-tab', ptyId: 'host-pty', kind: 'agent', agentId: 'qin-code' }]
  mocks.acpSessions = {}
  useAgentHookStateStore.getState().reset()
  useWorktreePromptQueueStore.getState().reset()
  localStorage.clear()
})
afterEach(cleanup)

describe('terminal agent surface', () => {
  it('switches views without remounting/unmounting PTY, and restores its visibility', () => {
    render(surface())
    const pty = screen.getByTestId('pty')
    openChat()
    expect(pty).not.toBeVisible()
    expect(pty).toHaveAttribute('data-visible', 'false')
    // Keeps its layout box (visibility, not display:none) so xterm's cell
    // metrics survive the round trip.
    const holder = pty.parentElement as HTMLElement
    expect(holder).not.toHaveAttribute('hidden')
    expect(holder.style.display).not.toBe('none')
    expect(holder.style.visibility).toBe('hidden')
    expect(mocks.mount).toHaveBeenCalledTimes(1)
    expect(mocks.unmount).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Terminal', exact: true }))
    expect(screen.getByTestId('pty')).toBe(pty)
    expect(pty).toBeVisible()
    expect(pty).toHaveAttribute('data-visible', 'true')
    expect(mocks.unmount).not.toHaveBeenCalled()
  })
  it('contains a conversation render error so the terminal survives', () => {
    mocks.chatThrows = true
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(surface())
    const pty = screen.getByTestId('pty')
    openChat()
    expect(screen.getByText('chat render failed')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Terminal', exact: true }))
    expect(screen.getByTestId('pty')).toBe(pty)
    expect(pty).toBeVisible()
    expect(mocks.unmount).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('remembers view per terminal tab rather than leaking across tabs', () => {
    const first = `remember-${++nextId}`
    const mounted = render(surface(first))
    openChat()
    mounted.unmount()
    const restored = render(surface(first))
    expect(screen.getByRole('button', { name: 'Chat', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    restored.unmount()
    render(surface())
    expect(screen.getByRole('button', { name: 'Terminal', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })
  it('offers older-history loading only while a disk cursor exists and disables duplicate requests', () => {
    mocks.snapshot!.older_cursor = 10
    const view = surface()
    const mounted = render(view)
    openChat()
    fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }))
    expect(mocks.loadOlder).toHaveBeenCalledOnce()
    mocks.browsingOlder = true
    mounted.rerender(surface(view.props.terminalId))
    fireEvent.click(screen.getByRole('button', { name: 'Return to latest messages' }))
    expect(mocks.returnLatest).toHaveBeenCalledOnce()
    mocks.loadingOlder = true
    mounted.rerender(surface(view.props.terminalId))
    expect(screen.getByRole('button', { name: 'Loading…' })).toBeDisabled()
    mocks.snapshot!.older_cursor = null
    mounted.rerender(surface(view.props.terminalId))
    expect(screen.queryByRole('button', { name: 'Load older messages' })).not.toBeInTheDocument()
  })
  it('sends exactly once while pending, preserves multiline text and refreshes delivery state', async () => {
    let resolve: (() => void) | undefined
    mocks.send.mockImplementation(
      () =>
        new Promise<void>((done) => {
          resolve = done
        })
    )
    render(surface())
    openChat()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'one\ntwo' } })
    const send = screen.getByRole('button', { name: 'Send', exact: true })
    fireEvent.click(send)
    fireEvent.click(send)
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith('host-pty', 'one\ntwo')
    await act(async () => resolve?.())
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(mocks.refresh).toHaveBeenCalledOnce()
  })
  it('exposes interrupt/stop explicitly through the host control contract', async () => {
    render(surface())
    openChat()
    fireEvent.click(screen.getByRole('button', { name: 'Interrupt (Esc)' }))
    await waitFor(() => expect(mocks.control).toHaveBeenCalledWith('host-pty', 'interrupt'))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Force Stop (Ctrl-C)' })).toBeEnabled()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Force Stop (Ctrl-C)' }))
    await waitFor(() => expect(mocks.control).toHaveBeenCalledWith('host-pty', 'stop'))
  })
  it('renders queue and unconfirmed badges without retrying delivery', () => {
    mocks.snapshot!.deliveries = [
      { id: 'q', text: 'queued text', status: 'queued' },
      { id: 'u', text: 'uncertain text', status: 'unconfirmed' }
    ]
    render(surface())
    openChat()
    expect(screen.getByText('Queued')).toBeInTheDocument()
    expect(screen.getByText('Unconfirmed')).toBeInTheDocument()
    expect(screen.getByText('Will not retry automatically')).toBeInTheDocument()
    expect(mocks.send).not.toHaveBeenCalled()
  })
  it('offers an explicit cold queued override only with the server flag and reuses the receipt', () => {
    mocks.snapshot!.can_force_send = true
    mocks.snapshot!.hook_state = 'unknown'
    mocks.snapshot!.deliveries = [
      { id: 'cold', text: 'original queued raw prompt', status: 'queued' }
    ]
    mocks.send.mockReturnValue(new Promise(() => {}))
    render(surface())
    openChat()
    const action = screen.getByRole('button', { name: 'Send now' })
    fireEvent.click(action)
    fireEvent.click(action)
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expect.any(String), '', {
      force: true,
      delivery_id: 'cold'
    })
    expect(action).toBeDisabled()
    expect(screen.getByText('original queued raw prompt')).toBeInTheDocument()
    expect(screen.getByTestId('shared-timeline')).toHaveAttribute('data-count', '0')
  })

  it.each([
    { flag: undefined, hook: 'unknown', status: 'queued', pending: false },
    { flag: false, hook: 'unknown', status: 'queued', pending: false },
    { flag: true, hook: 'busy', status: 'queued', pending: false },
    { flag: true, hook: 'running', status: 'queued', pending: false },
    { flag: true, hook: 'unknown', status: 'queued', pending: true },
    { flag: true, hook: 'unknown', status: 'pending', pending: false },
    { flag: true, hook: 'unknown', status: 'delivered', pending: false },
    { flag: true, hook: 'unknown', status: 'unconfirmed', pending: false }
  ] as const)('hides force send for unavailable/busy/nonqueued state: %j', ({
    flag,
    hook,
    status,
    pending
  }) => {
    mocks.snapshot!.can_force_send = flag
    mocks.snapshot!.hook_state = hook
    mocks.snapshot!.deliveries = [
      { id: 'receipt', text: 'queued', status },
      ...(pending ? [{ id: 'pending', text: 'in flight', status: 'pending' as const }] : [])
    ]
    render(surface())
    openChat()
    expect(screen.queryByRole('button', { name: 'Send now' })).not.toBeInTheDocument()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('shows a recoverable degradation state and disables unsafe sends, keeping terminal accessible', () => {
    mocks.snapshot = { ...mocks.snapshot!, state: 'degraded', reason: 'unsupported record' }
    render(surface())
    openChat()
    expect(screen.getByRole('status')).toHaveTextContent('unsupported record')
    expect(screen.getByRole('textbox')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Terminal', exact: true })).toBeEnabled()
  })
  it('shows uncertain failed sends and does not automatically retry', async () => {
    mocks.send.mockRejectedValue(new Error('network lost'))
    render(surface())
    openChat()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }))
    expect(await screen.findByRole('alert')).toHaveTextContent('do not resend')
    expect(mocks.send).toHaveBeenCalledTimes(1)
  })

  it('renders inline hook permission approval bar and clears waiting state via PTY + inferPermissionAnswered', async () => {
    useAgentHookStateStore.getState().applySync({
      kind: 'snapshot',
      instance_id: 'inst-1',
      current_revision: 1,
      states: [
        {
          instance_id: 'inst-1',
          terminal_id: 'host-pty',
          session_id: 's1',
          agent: 'claude',
          state: 'needs_approval',
          revision: 1,
          updated_at: 1000,
          tool_name: 'Bash'
        } as never
      ],
      tombstones: []
    })

    render(surface())
    openChat()

    expect(screen.getByTestId('hook-permission-approval-bar')).toBeInTheDocument()
    expect(screen.queryByText('审批请在终端中处理')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Approve (Yes)' }))

    await waitFor(() => {
      expect(mocks.terminalWrite).toHaveBeenCalledWith('host-pty', 'y\r')
      expect(mocks.inferPermissionAnswered).toHaveBeenCalledWith(
        expect.objectContaining({
          instance_id: 'inst-1',
          terminal_id: 'host-pty',
          is_explicit_yes: true,
          sole_awaited_permission: true
        })
      )
    })
    await waitFor(() => {
      expect(screen.queryByTestId('hook-permission-approval-bar')).not.toBeInTheDocument()
    })
  })

  it('hides the view switcher bar on plain non-agent shell terminals for full vertical canvas', () => {
    mocks.terminals = [{ id: 'plain-shell', ptyId: 'shell-pty', kind: 'shell' }]
    render(
      <TerminalAgentSurface terminalId="plain-shell" ptyId="shell-pty" isVisible>
        {(visible) => <Pty visible={visible} />}
      </TerminalAgentSurface>
    )
    expect(screen.queryByRole('button', { name: 'Terminal', exact: true })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Chat', exact: true })).not.toBeInTheDocument()
    expect(screen.getByTestId('pty')).toHaveAttribute('data-visible', 'true')
  })

  it('toggles only the targeted terminal on TERMINAL_AGENT_VIEW_EVENT and supports split without remounting PTY', () => {
    mocks.terminals = [
      { id: 'pane-a', ptyId: 'pty-a', kind: 'agent', agentId: 'claude-code' },
      { id: 'pane-b', ptyId: 'pty-b', kind: 'agent', agentId: 'codex' }
    ]
    render(
      <>
        <TerminalAgentSurface terminalId="pane-a" ptyId="pty-a" isVisible>
          {(visible) => <div data-testid="pty-a" data-visible={String(visible)} />}
        </TerminalAgentSurface>
        <TerminalAgentSurface terminalId="pane-b" ptyId="pty-b" isVisible>
          {(visible) => <div data-testid="pty-b" data-visible={String(visible)} />}
        </TerminalAgentSurface>
      </>
    )

    // Raw keydown must NOT flip all visible split panes simultaneously.
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true, altKey: true })
    expect(screen.getByTestId('pty-a')).toHaveAttribute('data-visible', 'true')
    expect(screen.getByTestId('pty-b')).toHaveAttribute('data-visible', 'true')

    // Targeted event flips ONLY pane-a.
    act(() => {
      dispatchTerminalAgentViewAction({ terminalId: 'pane-a', action: 'toggle' })
    })
    expect(screen.getByTestId('pty-a')).toHaveAttribute('data-visible', 'false')
    expect(screen.getByTestId('pty-b')).toHaveAttribute('data-visible', 'true')

    // Split mode keeps both terminal and chat mounted side-by-side.
    act(() => {
      dispatchTerminalAgentViewAction({ terminalId: 'pane-a', action: 'split' })
    })
    expect(screen.getByTestId('terminal-agent-split-chat')).toBeInTheDocument()
    expect(screen.getByTestId('pty-a')).toHaveAttribute('data-visible', 'true')
  })

  it('supports editable local queued prompts and disables Adopt when CLI session has no live ACP session', () => {
    render(surface())
    openChat()

    // Enqueue and edit a queued prompt
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'initial queued task' } })
    fireEvent.click(screen.getByRole('button', { name: 'Queue' }))
    expect(screen.getByTestId('editable-queued-prompts')).toBeInTheDocument()
    expect(screen.getByText('initial queued task')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }))
    fireEvent.change(screen.getByLabelText('Edit queued message'), {
      target: { value: 'updated queued task' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByText('updated queued task')).toBeInTheDocument()

    // Raw CLI session without a matching ACP session disables Adopt instead of opening a broken tab
    const adoptBtn = screen.getByRole('button', { name: 'Adopt into Native Chat' })
    expect(adoptBtn).toBeDisabled()
    expect(adoptBtn).toHaveAttribute('title', expect.stringContaining('native ACP'))
    fireEvent.click(adoptBtn)
    expect(mocks.addAgentChatTab).not.toHaveBeenCalled()
  })

  it('adopts into native chat tab when a verified live ACP session exists', () => {
    mocks.acpSessions = {
      s1: { id: 's1', status: 'active' }
    }
    render(surface())
    openChat()

    const adoptBtn = screen.getByRole('button', { name: 'Adopt into Native Chat' })
    expect(adoptBtn).toBeEnabled()
    fireEvent.click(adoptBtn)
    expect(mocks.addAgentChatTab).toHaveBeenCalledWith('s1')
  })

  it('renders Simplified Chinese labels when locale is zh-CN', async () => {
    await initializeI18n('zh-CN')
    mocks.snapshot!.deliveries = [{ id: 'q', text: 'queued text', status: 'queued' }]
    useAgentHookStateStore.getState().applySync({
      kind: 'snapshot',
      instance_id: 'inst-1',
      current_revision: 1,
      states: [
        {
          instance_id: 'inst-1',
          terminal_id: 'host-pty',
          session_id: 's1',
          agent: 'claude',
          state: 'needs_approval',
          revision: 1,
          updated_at: 1000,
          tool_name: 'Bash'
        } as never
      ],
      tombstones: []
    })

    render(surface())
    expect(screen.getByRole('button', { name: '终端', exact: true })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '分屏', exact: true })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '对话', exact: true }))

    expect(screen.getByRole('button', { name: '接入原生对话' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '批准 (Yes)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '始终允许' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '拒绝' })).toBeInTheDocument()
    expect(screen.getByText('排队中')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '发送', exact: true })).toBeInTheDocument()
  })
})
