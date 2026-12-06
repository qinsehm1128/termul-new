import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseLinkTarget } from '@/lib/link-actions'
import { useOpenInAppsStore } from '@/stores/open-in-apps-store'
import { LinkActionPopover } from './LinkActionPopover'

const mocks = vi.hoisted(() => ({
  isTauriContext: vi.fn(() => true),
  executeLinkAction: vi.fn().mockResolvedValue({ ok: true })
}))

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: mocks.isTauriContext
}))

vi.mock('@/lib/link-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/link-actions')>()
  return {
    ...actual,
    executeLinkAction: mocks.executeLinkAction
  }
})

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() }
}))

describe('LinkActionPopover', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useOpenInAppsStore.getState().reset()
    mocks.isTauriContext.mockReturnValue(true)
    mocks.executeLinkAction.mockResolvedValue({ ok: true })
  })

  it('renders URL actions and executes selected action then closes', () => {
    const onClose = vi.fn()
    const onRestoreFocus = vi.fn()
    const target = parseLinkTarget('https://example.com/docs')!

    render(
      <LinkActionPopover
        target={target}
        anchor={{ x: 100, y: 100 }}
        onClose={onClose}
        onRestoreFocus={onRestoreFocus}
      />
    )

    expect(screen.getByText('Open in Built-in Browser')).toBeInTheDocument()
    expect(screen.getByText('Open in System Browser')).toBeInTheDocument()
    expect(screen.getByText('Copy Link')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Open in Built-in Browser'))
    expect(mocks.executeLinkAction).toHaveBeenCalledWith(
      'open-in-app-browser',
      target,
      expect.any(Object)
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('renders file & directory actions including Reveal in Finder and external apps', () => {
    const fileTarget = parseLinkTarget('src/App.tsx:24:2', { context: { cwd: '/repo' } })!

    const { rerender } = render(
      <LinkActionPopover target={fileTarget} anchor={{ x: 50, y: 50 }} onClose={vi.fn()} />
    )

    expect(screen.getByText('Open in Built-in Editor')).toBeInTheDocument()
    expect(screen.getByText('Open with System Default')).toBeInTheDocument()
    expect(screen.getByText(/Reveal in Finder|Show in File Manager/)).toBeInTheDocument()
    expect(screen.getByText('Open in Cursor')).toBeInTheDocument()
    expect(screen.getByText('Copy Path')).toBeInTheDocument()

    const dirTarget = parseLinkTarget('src/components/', { context: { cwd: '/repo' } })!
    rerender(<LinkActionPopover target={dirTarget} anchor={{ x: 50, y: 50 }} onClose={vi.fn()} />)
    expect(screen.queryByText('Open in Built-in Editor')).not.toBeInTheDocument()
    expect(screen.getByText('Open in Ghostty')).toBeInTheDocument()
  })

  it('closes on Escape and restores terminal focus', () => {
    const onClose = vi.fn()
    const onRestoreFocus = vi.fn()
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0)
      return 1
    })

    render(
      <LinkActionPopover
        target={parseLinkTarget('https://example.com')!}
        anchor={{ x: 100, y: 100 }}
        onClose={onClose}
        onRestoreFocus={onRestoreFocus}
      />
    )

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onRestoreFocus).toHaveBeenCalledTimes(1)
    rafSpy.mockRestore()
  })
})
