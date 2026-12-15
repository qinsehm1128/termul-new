import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetTerminalCanvasStore, useTerminalCanvasStore } from '@/stores/terminal-canvas-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { LeafNode } from '@/types/workspace.types'
import { TerminalCanvas, TerminalLayoutSwitch } from './TerminalCanvas'
import { TerminalCanvasCard } from './TerminalCanvasCard'

const read = vi.hoisted(() => vi.fn())
vi.mock('@/lib/persistence-api', () => ({
  persistenceApi: { read, write: async () => ({ success: true }) }
}))

const canvas = useTerminalCanvasStore.getState
const terminals = ['a', 'b'].map((id) => ({
  id,
  projectId: 'p',
  name: id,
  shell: 'sh',
  ptyId: `pty-${id}`
}))
const pane: LeafNode = {
  id: 'leaf',
  type: 'leaf',
  activeTabId: 'a',
  tabs: [
    { type: 'terminal', id: 'a', terminalId: 'a' },
    { type: 'terminal', id: 'b', terminalId: 'b' },
    { type: 'editor', id: 'doc', filePath: '/example.ts' }
  ]
}

function Fixture({ root }: { root: LeafNode }) {
  return (
    <>
      <TerminalLayoutSwitch />
      <TerminalCanvas scope="p" root={root} onAdd={vi.fn()}>
        <div data-canvas-shell="">
          {terminals.map((terminal) => (
            <TerminalCanvasCard
              key={terminal.id}
              terminal={terminal}
              active={terminal.id === root.activeTabId}
              visible={terminal.id === root.activeTabId}
              closing={false}
              onClose={vi.fn()}
            >
              {() => <textarea aria-label={terminal.id} />}
            </TerminalCanvasCard>
          ))}
        </div>
      </TerminalCanvas>
    </>
  )
}

beforeEach(() => {
  resetTerminalCanvasStore()
  useTerminalStore.setState({ terminals, activeTerminalId: 'a' })
  useWorkspaceStore.setState({ root: pane, activePaneId: pane.id })
  read.mockResolvedValue({ success: false, code: 'KEY_NOT_FOUND' })
})

describe('terminal canvas interaction boundaries', () => {
  it('does not cover a previously active editor when restoring or explicitly switching layouts', async () => {
    read.mockResolvedValue({ success: true, data: { version: 1, mode: 'canvas', frames: {} } })
    const root = { ...pane, activeTabId: 'doc' }
    useWorkspaceStore.setState({ root })
    const view = render(<Fixture root={root} />)
    await act(async () => {})
    expect(canvas().mode).toBe('split')
    fireEvent.click(view.container.querySelector('[data-canvas-mode="canvas"]')!)
    expect(canvas().mode).toBe('split')
    expect(view.container.querySelector('[data-canvas-enabled]')).toBeNull()
  })

  it('keeps inactive inputs inert at 100%, clears the last selection and removes camera subscriptions', async () => {
    const view = render(<Fixture root={pane} />)
    await act(async () => {})
    act(() => canvas().setMode('canvas'))
    const shell = view.container.querySelector<HTMLElement>('[data-canvas-id="b"]')!
    expect(shell.querySelector<HTMLElement>('[data-canvas-body]')!.inert).toBe(true)
    fireEvent.click(shell.querySelector('button.cursor-text')!)
    await waitFor(() => expect(useTerminalStore.getState().activeTerminalId).toBe('b'))
    act(() => canvas().select(['b']))
    view.rerender(<Fixture root={{ ...pane, activeTabId: null, tabs: [] }} />)
    expect(canvas().frames).toEqual({})
    expect(canvas().selected).toEqual([])
    expect(canvas().mode).toBe('split')
    view.unmount()
    act(() => canvas().setCamera({ x: 777, y: 444, zoom: 1 }))
    expect(shell.style.transform).toBe('')
  })
})
