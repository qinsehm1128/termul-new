import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectStore } from '@/stores/project-store'
import { WorktreePortsPanel } from './WorktreePortsPanel'

const mocks = vi.hoisted(() => ({
  scanPorts: vi.fn(),
  killPort: vi.fn(),
  probePort: vi.fn(),
  openBuiltIn: vi.fn(),
  openSystem: vi.fn(),
  confirm: vi.fn()
}))

vi.mock('@/lib/worktree-ops-api', () => ({
  worktreeOpsApi: {
    scanPorts: (...args: unknown[]) => mocks.scanPorts(...args),
    killPort: (...args: unknown[]) => mocks.killPort(...args),
    probePort: (...args: unknown[]) => mocks.probePort(...args)
  }
}))

vi.mock('@/lib/browser/terminal-url-navigation', () => ({
  openTerminalUrlInDedicatedBrowser: (...args: unknown[]) => mocks.openBuiltIn(...args)
}))

vi.mock('@/lib/api', () => ({
  openerApi: {
    openUrlWithSystemBrowser: (...args: unknown[]) => mocks.openSystem(...args)
  }
}))

vi.mock('@/lib/in-app-confirm', () => ({
  requestConfirm: (...args: unknown[]) => mocks.confirm(...args)
}))

describe('WorktreePortsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.openBuiltIn.mockResolvedValue(undefined)
    mocks.openSystem.mockResolvedValue({ success: true, data: undefined })
    mocks.scanPorts.mockResolvedValue({
      success: true,
      data: [
        {
          port: 3000,
          pid: 4123,
          processName: 'vite',
          cwd: '/repo/demo-wt',
          worktreePath: '/repo/demo-wt',
          url: 'http://localhost:3000',
          protocol: 'http'
        }
      ]
    })
    mocks.probePort.mockResolvedValue({
      success: true,
      data: {
        port: 3000,
        reachable: true,
        protocol: 'http',
        url: 'http://localhost:3000',
        httpStatus: 200,
        latencyMs: 14
      }
    })
    mocks.killPort.mockResolvedValue({
      success: true,
      data: { pid: 4123, port: 3000, killed: true, signal: 'SIGTERM' }
    })

    useProjectStore.setState({
      activeProjectId: 'proj-1',
      projects: [
        {
          id: 'proj-1',
          name: 'Demo',
          path: '/repo/demo',
          color: 'blue',
          worktrees: [
            {
              id: 'wt-1',
              name: 'demo-wt',
              path: '/repo/demo-wt',
              branch: 'feat/ports',
              isMain: false
            }
          ]
        } as never
      ]
    })
  })

  afterEach(() => {
    cleanup()
    useProjectStore.setState({ activeProjectId: null, projects: [] })
  })

  it('scans active project and worktree paths on open and renders detected ports', async () => {
    const onOpenChange = vi.fn()
    render(<WorktreePortsPanel open={true} onOpenChange={onOpenChange} />)

    await waitFor(() => {
      expect(mocks.scanPorts).toHaveBeenCalledWith(['/repo/demo', '/repo/demo-wt'])
    })

    expect(await screen.findByTestId('worktree-port-row-3000')).toBeInTheDocument()
    expect(screen.getByText(':3000')).toBeInTheDocument()
    expect(screen.getByText('vite')).toBeInTheDocument()
    expect(screen.getByText('demo-wt')).toBeInTheDocument()
  })

  it('opens a detected port in built-in browser or system browser', async () => {
    const onOpenChange = vi.fn()
    render(<WorktreePortsPanel open={true} onOpenChange={onOpenChange} />)

    await screen.findByTestId('worktree-port-row-3000')

    fireEvent.click(screen.getByRole('button', { name: 'Open port 3000 in system browser' }))
    await waitFor(() => {
      expect(mocks.openSystem).toHaveBeenCalledWith('http://localhost:3000')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Open port 3000 in built-in browser' }))
    await waitFor(() => {
      expect(mocks.openBuiltIn).toHaveBeenCalledWith('http://localhost:3000')
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })
  })

  it('probes a port and displays the reachable HTTP status pill', async () => {
    render(<WorktreePortsPanel open={true} onOpenChange={vi.fn()} />)
    await screen.findByTestId('worktree-port-row-3000')

    fireEvent.click(screen.getByRole('button', { name: 'Probe port 3000' }))
    await waitFor(() => {
      expect(mocks.probePort).toHaveBeenCalledWith(3000)
    })

    expect(await screen.findByTestId('port-probe-pill-3000')).toHaveTextContent('200 · 14ms')
  })

  it('requires explicit confirmation before killing a listening process', async () => {
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    render(<WorktreePortsPanel open={true} onOpenChange={vi.fn()} />)
    await screen.findByTestId('worktree-port-row-3000')

    const killBtn = screen.getByRole('button', { name: 'Kill port 3000' })
    fireEvent.click(killBtn)
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    expect(mocks.killPort).not.toHaveBeenCalled()

    fireEvent.click(killBtn)
    await waitFor(() => {
      expect(mocks.killPort).toHaveBeenCalledWith(4123, 3000)
    })
    expect(mocks.scanPorts).toHaveBeenCalledTimes(2)
  })
})
