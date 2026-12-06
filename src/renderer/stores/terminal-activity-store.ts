import { create } from 'zustand'

export interface TerminalActivityState {
  activeById: Record<string, boolean>
  setTerminalActive: (id: string, hasActivity: boolean) => void
  removeTerminalActivity: (id: string) => void
  resetTerminalActivity: () => void
}

/**
 * Isolated store for live terminal activity indicators.
 *
 * Updates are strictly edge-triggered: `set()` is ONLY invoked when
 * `Boolean(activeById[id])` actually flips between `false` and `true`,
 * eliminating the 1-second heartbeat fan-out across `useTerminalStore`.
 */
export const useTerminalActivityStore = create<TerminalActivityState>((set, get) => ({
  activeById: {},

  setTerminalActive: (id: string, hasActivity: boolean): void => {
    const current = Boolean(get().activeById[id])
    if (current === hasActivity) {
      return
    }
    set((state) => {
      if (Boolean(state.activeById[id]) === hasActivity) {
        return state
      }
      return {
        activeById: {
          ...state.activeById,
          [id]: hasActivity
        }
      }
    })
  },

  removeTerminalActivity: (id: string): void => {
    if (!(id in get().activeById)) {
      return
    }
    set((state) => {
      if (!(id in state.activeById)) {
        return state
      }
      const next = { ...state.activeById }
      delete next[id]
      return { activeById: next }
    })
  },

  resetTerminalActivity: (): void => {
    if (Object.keys(get().activeById).length === 0) {
      return
    }
    set({ activeById: {} })
  }
}))

export function useTerminalHasActivity(id: string): boolean {
  return useTerminalActivityStore((state) => Boolean(state.activeById[id]))
}
