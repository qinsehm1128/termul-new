import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useConversationHostBootstrapStore } from '@/hooks/use-conversation-host-bootstrap'
import { ConversationHostStatus } from './ConversationHostStatus'

const embedded = vi.hoisted(() => ({ current: false }))
vi.mock('@/lib/remote-access-credential', () => ({
  isEmbeddedPluginHost: () => embedded.current
}))

const baseStatus = {
  hostKind: 'desktop' as const,
  migrationPhase: 'finalized' as const,
  readerPrecedence: 'conversationV2Only' as const,
  recoveryItemCount: 0,
  recoveryItems: []
}

beforeEach(() => {
  embedded.current = false
  useConversationHostBootstrapStore.getState().reset()
})

describe('ConversationHostStatus', () => {
  it('never pins the starting banner over the embedded iOS plugin page', () => {
    // Embedded mode never runs the host bootstrap, so the store stays loading.
    embedded.current = true
    render(<ConversationHostStatus />)
    expect(screen.queryByTestId('conversation-host-status')).toBeNull()
  })

  for (const state of ['ready', 'migrating', 'hybrid', 'recovery', 'error'] as const) {
    it(`renders the accessible ${state} state with its stable code`, () => {
      const code = `CONVERSATION_HOST_${state.toUpperCase()}`
      useConversationHostBootstrapStore.getState().setReady(
        {
          ...baseStatus,
          state,
          code,
          recoveryItemCount: state === 'recovery' ? 2 : 0
        },
        []
      )
      render(<ConversationHostStatus />)
      const region = screen.getByRole('status')
      expect(region).toHaveAttribute('data-state', state)
      expect(region).toHaveTextContent(code)
      expect(region.className).toContain('max-w-[calc(100vw-1rem)]')
    })
  }
})
