import { create } from 'zustand'

export interface QueuedWorktreeAttachment {
  id: string
  name: string
  mimeType: string
  /** Local path, staged remote attachment token, or data URL. */
  pathOrUrl: string
  sizeBytes?: number
}

export type QueuedWorktreePromptStatus = 'queued' | 'sending' | 'failed'

export interface QueuedWorktreePrompt {
  id: string
  /** Worktree identifier (worktreePath, worktreeId, or pending creation key). */
  worktreeKey: string
  text: string
  attachments: QueuedWorktreeAttachment[]
  agentId?: string
  status: QueuedWorktreePromptStatus
  lastError?: string
  createdAt: number
  updatedAt: number
}

export interface WorktreePromptDraft {
  text: string
  attachments: QueuedWorktreeAttachment[]
  updatedAt: number
}

export const WORKTREE_PROMPT_QUEUE_STORAGE_KEY = 'se:worktree-prompt-queue:v1'

interface PersistedQueueState {
  queues: Record<string, QueuedWorktreePrompt[]>
  drafts: Record<string, WorktreePromptDraft>
}

let seq = 0
function createPromptId(): string {
  seq += 1
  return `wtq-${Date.now()}-${seq}`
}

function loadPersistedState(): PersistedQueueState {
  try {
    if (typeof localStorage === 'undefined') return { queues: {}, drafts: {} }
    const raw = localStorage.getItem(WORKTREE_PROMPT_QUEUE_STORAGE_KEY)
    if (!raw) return { queues: {}, drafts: {} }
    const parsed = JSON.parse(raw) as Partial<PersistedQueueState>
    const queues: Record<string, QueuedWorktreePrompt[]> = {}
    if (parsed.queues && typeof parsed.queues === 'object') {
      for (const [key, list] of Object.entries(parsed.queues)) {
        if (!Array.isArray(list)) continue
        // Recover any items that were mid-flight when the app closed.
        queues[key] = list.map((item) => ({
          ...item,
          status: item.status === 'sending' ? 'queued' : item.status
        }))
      }
    }
    const drafts: Record<string, WorktreePromptDraft> =
      parsed.drafts && typeof parsed.drafts === 'object' ? parsed.drafts : {}
    return { queues, drafts }
  } catch {
    return { queues: {}, drafts: {} }
  }
}

function persistState(state: PersistedQueueState): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(WORKTREE_PROMPT_QUEUE_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage quota/availability failures.
  }
}

export interface EnqueueWorktreePromptInput {
  text: string
  attachments?: QueuedWorktreeAttachment[]
  agentId?: string
}

export interface WorktreePromptQueueState {
  queues: Record<string, QueuedWorktreePrompt[]>
  drafts: Record<string, WorktreePromptDraft>
  enqueue: (worktreeKey: string, input: EnqueueWorktreePromptInput) => QueuedWorktreePrompt | null
  updatePrompt: (
    worktreeKey: string,
    promptId: string,
    patch: { text?: string; attachments?: QueuedWorktreeAttachment[]; agentId?: string }
  ) => void
  removePrompt: (worktreeKey: string, promptId: string) => void
  reorderPrompt: (worktreeKey: string, fromIndex: number, toIndex: number) => void
  /** Transfer queued prompts and draft from a temporary creation key to the final worktree key. */
  rebindWorktreeKey: (pendingKey: string, resolvedKey: string) => void
  /** Mark the first queued prompt as `sending` so a drain worker can dispatch it once. */
  claimNext: (worktreeKey: string) => QueuedWorktreePrompt | null
  /** Remove a successfully delivered prompt. */
  acknowledgeSent: (worktreeKey: string, promptId: string) => void
  /**
   * Handle a delivery failure. By default hands text + attachments back into
   * `drafts[worktreeKey]` so user input is never lost; pass `keepInQueue: true`
   * to retain the card in `'failed'` state for manual retry.
   */
  failAndHandBack: (
    worktreeKey: string,
    promptId: string,
    error: string,
    options?: { keepInQueue?: boolean }
  ) => void
  retryPrompt: (worktreeKey: string, promptId: string) => void
  setDraft: (worktreeKey: string, text: string, attachments?: QueuedWorktreeAttachment[]) => void
  consumeDraft: (worktreeKey: string) => WorktreePromptDraft | null
  clearWorktree: (worktreeKey: string) => void
  reset: () => void
}

const initial = loadPersistedState()

export const useWorktreePromptQueueStore = create<WorktreePromptQueueState>((set, get) => {
  const commit = (
    updater: (state: WorktreePromptQueueState) => Partial<PersistedQueueState> | null
  ) => {
    set((state) => {
      const patch = updater(state)
      if (!patch) return state
      const nextQueues = patch.queues ?? state.queues
      const nextDrafts = patch.drafts ?? state.drafts
      persistState({ queues: nextQueues, drafts: nextDrafts })
      return { queues: nextQueues, drafts: nextDrafts }
    })
  }

  return {
    queues: initial.queues,
    drafts: initial.drafts,

    enqueue: (worktreeKey, input) => {
      const text = input.text.trim()
      const attachments = input.attachments ? [...input.attachments] : []
      if (!worktreeKey || (text.length === 0 && attachments.length === 0)) {
        return null
      }
      const now = Date.now()
      const item: QueuedWorktreePrompt = {
        id: createPromptId(),
        worktreeKey,
        text: input.text,
        attachments,
        agentId: input.agentId,
        status: 'queued',
        createdAt: now,
        updatedAt: now
      }
      commit((state) => ({
        queues: {
          ...state.queues,
          [worktreeKey]: [...(state.queues[worktreeKey] ?? []), item]
        }
      }))
      return item
    },

    updatePrompt: (worktreeKey, promptId, patch) => {
      commit((state) => {
        const list = state.queues[worktreeKey]
        if (!list) return null
        let changed = false
        const updated = list.map((item) => {
          if (item.id !== promptId) return item
          changed = true
          return {
            ...item,
            text: patch.text !== undefined ? patch.text : item.text,
            attachments:
              patch.attachments !== undefined ? [...patch.attachments] : item.attachments,
            agentId: patch.agentId !== undefined ? patch.agentId : item.agentId,
            updatedAt: Date.now()
          }
        })
        if (!changed) return null
        return { queues: { ...state.queues, [worktreeKey]: updated } }
      })
    },

    removePrompt: (worktreeKey, promptId) => {
      commit((state) => {
        const list = state.queues[worktreeKey]
        if (!list) return null
        const filtered = list.filter((item) => item.id !== promptId)
        if (filtered.length === list.length) return null
        const queues = { ...state.queues }
        if (filtered.length === 0) delete queues[worktreeKey]
        else queues[worktreeKey] = filtered
        return { queues }
      })
    },

    reorderPrompt: (worktreeKey, fromIndex, toIndex) => {
      commit((state) => {
        const list = state.queues[worktreeKey]
        if (!list || list.length < 2) return null
        if (
          fromIndex === toIndex ||
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= list.length ||
          toIndex >= list.length
        ) {
          return null
        }
        const next = [...list]
        const [moved] = next.splice(fromIndex, 1)
        next.splice(toIndex, 0, moved)
        return { queues: { ...state.queues, [worktreeKey]: next } }
      })
    },

    rebindWorktreeKey: (pendingKey, resolvedKey) => {
      if (!pendingKey || !resolvedKey || pendingKey === resolvedKey) return
      commit((state) => {
        const pendingList = state.queues[pendingKey]
        const pendingDraft = state.drafts[pendingKey]
        if (!pendingList && !pendingDraft) return null

        const queues = { ...state.queues }
        if (pendingList) {
          delete queues[pendingKey]
          const rebound = pendingList.map((item) => ({ ...item, worktreeKey: resolvedKey }))
          queues[resolvedKey] = [...(queues[resolvedKey] ?? []), ...rebound]
        }

        const drafts = { ...state.drafts }
        if (pendingDraft) {
          delete drafts[pendingKey]
          if (!drafts[resolvedKey]) {
            drafts[resolvedKey] = pendingDraft
          }
        }

        return { queues, drafts }
      })
    },

    claimNext: (worktreeKey) => {
      const list = get().queues[worktreeKey]
      if (!list || list.length === 0) return null
      // Serialize delivery per worktree: never claim a second item while one is in-flight.
      if (list.some((item) => item.status === 'sending')) return null
      const target = list.find((item) => item.status === 'queued')
      if (!target) return null
      const claimed: QueuedWorktreePrompt = {
        ...target,
        status: 'sending',
        lastError: undefined,
        updatedAt: Date.now()
      }
      commit((state) => ({
        queues: {
          ...state.queues,
          [worktreeKey]: (state.queues[worktreeKey] ?? []).map((item) =>
            item.id === target.id ? claimed : item
          )
        }
      }))
      return claimed
    },

    acknowledgeSent: (worktreeKey, promptId) => {
      get().removePrompt(worktreeKey, promptId)
    },

    failAndHandBack: (worktreeKey, promptId, error, options) => {
      commit((state) => {
        const list = state.queues[worktreeKey]
        if (!list) return null
        const target = list.find((item) => item.id === promptId)
        if (!target) return null

        if (options?.keepInQueue) {
          return {
            queues: {
              ...state.queues,
              [worktreeKey]: list.map((item) =>
                item.id === promptId
                  ? { ...item, status: 'failed', lastError: error, updatedAt: Date.now() }
                  : item
              )
            }
          }
        }

        const remaining = list.filter((item) => item.id !== promptId)
        const queues = { ...state.queues }
        if (remaining.length === 0) delete queues[worktreeKey]
        else queues[worktreeKey] = remaining

        const existingDraft = state.drafts[worktreeKey]
        const mergedText = existingDraft?.text
          ? `${target.text}\n\n${existingDraft.text}`
          : target.text
        const mergedAttachments = [...target.attachments, ...(existingDraft?.attachments ?? [])]

        return {
          queues,
          drafts: {
            ...state.drafts,
            [worktreeKey]: {
              text: mergedText,
              attachments: mergedAttachments,
              updatedAt: Date.now()
            }
          }
        }
      })
    },

    retryPrompt: (worktreeKey, promptId) => {
      commit((state) => {
        const list = state.queues[worktreeKey]
        if (!list) return null
        let changed = false
        const updated = list.map((item) => {
          if (item.id !== promptId) return item
          changed = true
          return {
            ...item,
            status: 'queued' as const,
            lastError: undefined,
            updatedAt: Date.now()
          }
        })
        if (!changed) return null
        return { queues: { ...state.queues, [worktreeKey]: updated } }
      })
    },

    setDraft: (worktreeKey, text, attachments = []) => {
      commit((state) => {
        const drafts = { ...state.drafts }
        if (!text.trim() && attachments.length === 0) {
          if (!(worktreeKey in drafts)) return null
          delete drafts[worktreeKey]
          return { drafts }
        }
        drafts[worktreeKey] = {
          text,
          attachments: [...attachments],
          updatedAt: Date.now()
        }
        return { drafts }
      })
    },

    consumeDraft: (worktreeKey) => {
      const draft = get().drafts[worktreeKey] ?? null
      if (!draft) return null
      commit((state) => {
        const drafts = { ...state.drafts }
        delete drafts[worktreeKey]
        return { drafts }
      })
      return draft
    },

    clearWorktree: (worktreeKey) => {
      commit((state) => {
        if (!(worktreeKey in state.queues) && !(worktreeKey in state.drafts)) return null
        const queues = { ...state.queues }
        const drafts = { ...state.drafts }
        delete queues[worktreeKey]
        delete drafts[worktreeKey]
        return { queues, drafts }
      })
    },

    reset: () => {
      persistState({ queues: {}, drafts: {} })
      set({ queues: {}, drafts: {} })
    }
  }
})
