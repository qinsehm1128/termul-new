import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SplitPaneLanding } from './SplitPaneLanding'

describe('SplitPaneLanding', () => {
  it('auto-focuses the search input and launches default agent on Enter', () => {
    const onLaunchAgent = vi.fn()
    const onNewTerminal = vi.fn()
    const onOpenBrowser = vi.fn()
    const onQuickOpenFile = vi.fn()

    render(
      <SplitPaneLanding
        paneId="pane-1"
        defaultAgentName="Claude Code"
        onLaunchAgent={onLaunchAgent}
        onNewTerminal={onNewTerminal}
        onOpenBrowser={onOpenBrowser}
        onQuickOpenFile={onQuickOpenFile}
      />
    )

    const input = screen.getByTestId('split-pane-landing-input')
    expect(document.activeElement).toBe(input)

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onLaunchAgent).toHaveBeenCalledTimes(1)
    expect(onNewTerminal).not.toHaveBeenCalled()
  })

  it('supports arrow-key navigation, filtering, and single-click actions', () => {
    const onLaunchAgent = vi.fn()
    const onNewTerminal = vi.fn()
    const onOpenBrowser = vi.fn()
    const onQuickOpenFile = vi.fn()

    render(
      <SplitPaneLanding
        paneId="pane-2"
        onLaunchAgent={onLaunchAgent}
        onNewTerminal={onNewTerminal}
        onOpenBrowser={onOpenBrowser}
        onQuickOpenFile={onQuickOpenFile}
      />
    )

    const input = screen.getByTestId('split-pane-landing-input')

    // ArrowDown moves selection from Agent (0) -> New Terminal (1)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onNewTerminal).toHaveBeenCalledTimes(1)

    // Filter to browser and click
    fireEvent.change(input, { target: { value: 'browser' } })
    expect(screen.getByTestId('split-pane-action-browser')).toBeInTheDocument()
    expect(screen.queryByTestId('split-pane-action-terminal')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('split-pane-action-browser'))
    expect(onOpenBrowser).toHaveBeenCalledTimes(1)

    // Clear with Escape and click Quick Open File
    fireEvent.keyDown(input, { key: 'Escape' })
    fireEvent.click(screen.getByTestId('split-pane-action-quick-open'))
    expect(onQuickOpenFile).toHaveBeenCalledTimes(1)
  })
})
