import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useOpenInAppsStore } from '@/stores/open-in-apps-store'
import { OpenInContextSubmenu } from './OpenInContextSubmenu'

const mocks = vi.hoisted(() => ({
  isTauriContext: vi.fn(() => true),
  openPathInExternalApp: vi.fn().mockResolvedValue({ ok: true }),
  copyText: vi.fn().mockResolvedValue(true)
}))

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: mocks.isTauriContext
}))

vi.mock('@/lib/link-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/link-actions')>()
  return {
    ...actual,
    openPathInExternalApp: mocks.openPathInExternalApp
  }
})

vi.mock('@/lib/copy-text', () => ({
  copyText: mocks.copyText
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() }
}))

vi.mock('@/components/ui/context-menu', () => ({
  ContextMenuSub: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="submenu">{children}</div>
  ),
  ContextMenuSubTrigger: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="submenu-trigger">{children}</div>
  ),
  ContextMenuSubContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="submenu-content">{children}</div>
  ),
  ContextMenuItem: ({
    children,
    onSelect
  }: {
    children: React.ReactNode
    onSelect?: () => void
  }) => (
    <button type="button" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  ContextMenuSeparator: () => <hr />
}))

describe('OpenInContextSubmenu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useOpenInAppsStore.getState().reset()
    mocks.isTauriContext.mockReturnValue(true)
  })

  it('lists Finder, editors, and terminal apps for directories on desktop', () => {
    render(<OpenInContextSubmenu path="/repo/src" isDirectory />)

    expect(screen.getByText(/Finder|File Manager/)).toBeInTheDocument()
    expect(screen.getByText('Cursor')).toBeInTheDocument()
    expect(screen.getByText('VS Code')).toBeInTheDocument()
    expect(screen.getByText('Zed')).toBeInTheDocument()
    expect(screen.getByText('Ghostty')).toBeInTheDocument()
    expect(screen.getByText('iTerm')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Cursor'))
    expect(mocks.openPathInExternalApp).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cursor' }),
      '/repo/src',
      expect.objectContaining({ sshHost: undefined })
    )
  })

  it('omits terminal apps when targeting a file and includes custom apps', () => {
    useOpenInAppsStore.getState().addCustomApp({
      name: 'Sublime',
      command: 'subl',
      kind: 'editor'
    })

    render(<OpenInContextSubmenu path="/repo/src/App.tsx" isDirectory={false} />)

    expect(screen.getByText('Cursor')).toBeInTheDocument()
    expect(screen.getByText('Sublime')).toBeInTheDocument()
    expect(screen.queryByText('Ghostty')).not.toBeInTheDocument()
    expect(screen.queryByText('iTerm')).not.toBeInTheDocument()
  })

  it('filters to SSH-capable editors when sshHost is provided even on web', () => {
    mocks.isTauriContext.mockReturnValue(false)
    render(<OpenInContextSubmenu path="/srv/app" isDirectory sshHost="prod-box" />)

    expect(screen.getByText('Cursor (SSH)')).toBeInTheDocument()
    expect(screen.getByText('VS Code (SSH)')).toBeInTheDocument()
    expect(screen.getByText('Zed (SSH)')).toBeInTheDocument()
    expect(screen.queryByText('Ghostty')).not.toBeInTheDocument()
  })

  it('hides local desktop launchers on web by default and offers Copy Path when showWebFallback is set', () => {
    mocks.isTauriContext.mockReturnValue(false)
    const { container, rerender } = render(<OpenInContextSubmenu path="/repo/src" isDirectory />)
    expect(container.firstChild).toBeNull()

    rerender(<OpenInContextSubmenu path="/repo/src" isDirectory showWebFallback />)
    fireEvent.click(screen.getByText('Copy Path'))
    expect(mocks.copyText).toHaveBeenCalledWith('/repo/src')
  })
})
