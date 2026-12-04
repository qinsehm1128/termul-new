import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRemoteAccessModel } from '@/stores/remote-access-model'
import { RemoteAccessPopover } from './RemoteAccessPopover'

vi.mock('@/hooks/use-ssh-translation', () => ({ useSshTranslation: () => () => 'Remote access' }))
vi.mock('@/lib/tauri-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tauri-runtime')>()),
  isTauriContext: () => true
}))

afterEach(() => {
  cleanup()
  useRemoteAccessModel.setState({ status: null, restoreError: null })
})

describe('RemoteAccessPopover', () => {
  it('shows read-only status and exactly two links into preferences', async () => {
    useRemoteAccessModel.setState({ restoreError: 'internal failure detail' })
    render(<RemoteAccessPopover />)
    fireEvent.click(screen.getByRole('button', { name: 'Remote access' }))
    const popover = within(await screen.findByRole('dialog'))
    expect(popover.getByRole('status')).toHaveTextContent('远程服务恢复失败')
    expect(popover.getAllByRole('link')).toHaveLength(2)
    expect(popover.getByRole('link', { name: '连接' })).toHaveAttribute(
      'href',
      '#/preferences?section=remote-access&remoteSection=connection'
    )
    expect(popover.getByRole('link', { name: '设备' })).toHaveAttribute(
      'href',
      '#/preferences?section=remote-access&remoteSection=devices'
    )
    expect(popover.queryByRole('button')).toBeNull()
    expect(popover.queryByRole('switch')).toBeNull()
    expect(popover.queryByText('internal failure detail')).toBeNull()
  })
})
