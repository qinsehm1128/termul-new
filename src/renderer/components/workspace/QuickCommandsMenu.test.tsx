import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initializeI18n } from '@/i18n'
import { useProjectStore } from '@/stores/project-store'
import { useQuickCommandsStore } from '@/stores/quick-commands-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { QuickCommandsMenu } from './QuickCommandsMenu'

const { mockTerminalWrite, mockToastError } = vi.hoisted(() => ({
  mockTerminalWrite: vi.fn(() => Promise.resolve({ success: true })),
  mockToastError: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  terminalApi: {
    write: mockTerminalWrite
  }
}))

vi.mock('sonner', () => ({
  toast: { error: mockToastError }
}))

describe('QuickCommandsMenu', () => {
  beforeEach(() => {
    mockTerminalWrite.mockClear()
    mockToastError.mockClear()
    localStorage.clear()
    useQuickCommandsStore.getState().reset()
    useProjectStore.setState({
      projects: [{ id: 'proj-1', name: 'Alpha', color: 'blue', path: '/work/alpha' }],
      activeProjectId: 'proj-1'
    })
    useTerminalStore.setState({
      terminals: [
        { id: 'term-1', name: 'Shell', projectId: 'proj-1', shell: 'zsh', ptyId: 'pty-1' }
      ],
      activeTerminalId: 'term-1'
    })
  })

  it('lists project and global commands and executes into active terminal with appendEnter', async () => {
    const projectCmd = useQuickCommandsStore.getState().addCommand({
      label: 'Run Tests',
      command: 'bun test',
      scope: 'project',
      projectId: 'proj-1',
      appendEnter: true
    })
    const globalCmd = useQuickCommandsStore.getState().addCommand({
      label: 'Check Port',
      command: 'lsof -i :',
      scope: 'global',
      appendEnter: false
    })
    expect(projectCmd).not.toBeNull()
    expect(globalCmd).not.toBeNull()

    render(<QuickCommandsMenu mode="panel" />)

    expect(screen.getByText('Project')).toBeInTheDocument()
    expect(screen.getByText('Global')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Run Tests'))
    await waitFor(() => expect(mockTerminalWrite).toHaveBeenCalledWith('pty-1', 'bun test\r'))

    fireEvent.click(screen.getByText('Check Port'))
    await waitFor(() => expect(mockTerminalWrite).toHaveBeenCalledWith('pty-1', 'lsof -i :'))
  })

  it('toggles appendEnter inline without running the command', async () => {
    const cmd = useQuickCommandsStore.getState().addCommand({
      label: 'Status',
      command: 'git status',
      scope: 'global',
      appendEnter: true
    })
    expect(cmd).not.toBeNull()

    render(<QuickCommandsMenu mode="panel" />)

    const toggleBtn = screen.getByLabelText('Toggle auto-enter for Status')
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(toggleBtn)
    expect(mockTerminalWrite).not.toHaveBeenCalled()
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(screen.getByText('Status'))
    await waitFor(() => expect(mockTerminalWrite).toHaveBeenCalledWith('pty-1', 'git status'))
  })

  it('supports adding, editing, and deleting commands inline', () => {
    render(<QuickCommandsMenu mode="panel" />)

    // Empty state offers starter chips
    expect(screen.getByText('Git Status')).toBeInTheDocument()

    // Add custom command
    fireEvent.click(screen.getByText('Add'))
    fireEvent.change(screen.getByLabelText('Command label'), { target: { value: 'Build' } })
    fireEvent.change(screen.getByLabelText('Shell command'), { target: { value: 'bun run build' } })
    fireEvent.click(screen.getByLabelText('Save command'))

    expect(screen.getByText('Build')).toBeInTheDocument()
    expect(screen.getByText('bun run build')).toBeInTheDocument()

    // Edit command
    fireEvent.click(screen.getByLabelText('Edit Build'))
    fireEvent.change(screen.getByLabelText('Shell command'), {
      target: { value: 'bun run typecheck' }
    })
    fireEvent.click(screen.getByLabelText('Save command'))
    expect(screen.getByText('bun run typecheck')).toBeInTheDocument()

    // Delete command
    fireEvent.click(screen.getByLabelText('Delete Build'))
    expect(screen.queryByText('Build')).not.toBeInTheDocument()
  })

  it('uses explicit terminalPtyId when provided (e.g. from FloatingTerminalDrawer)', async () => {
    useQuickCommandsStore.getState().addCommand({
      label: 'Pwd',
      command: 'pwd',
      scope: 'global',
      appendEnter: true
    })

    render(<QuickCommandsMenu mode="panel" terminalPtyId="pty-drawer" />)
    fireEvent.click(screen.getByText('Pwd'))
    await waitFor(() => expect(mockTerminalWrite).toHaveBeenCalledWith('pty-drawer', 'pwd\r'))
  })

  it('localizes chrome and built-in starter labels in zh-CN', async () => {
    await initializeI18n('zh-CN')
    render(<QuickCommandsMenu mode="panel" />)

    expect(screen.getByText('快捷命令')).toBeInTheDocument()
    expect(screen.getByText('添加')).toBeInTheDocument()
    expect(screen.getByText('暂无快捷命令')).toBeInTheDocument()
    expect(screen.getByText('查看 Git 状态')).toBeInTheDocument()
    expect(screen.getByText('查看 Git 变更统计')).toBeInTheDocument()
    expect(screen.getByText('查询占用端口')).toBeInTheDocument()
  })
})
