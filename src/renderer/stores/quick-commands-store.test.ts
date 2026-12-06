import { beforeEach, describe, expect, it } from 'vitest'
import {
  formatQuickCommandPayload,
  QUICK_COMMANDS_STORAGE_KEY,
  selectQuickCommandsForProject,
  useQuickCommandsStore
} from './quick-commands-store'

describe('quick-commands-store', () => {
  beforeEach(() => {
    localStorage.clear()
    useQuickCommandsStore.getState().reset()
  })

  it('adds global and project commands with appendEnter toggle and formats PTY payload', () => {
    const store = useQuickCommandsStore.getState()
    expect(store.addCommand({ label: '', command: 'ls' })).toBeNull()
    expect(
      store.addCommand({ label: 'Project only', command: 'pnpm test', scope: 'project' })
    ).toBeNull()

    const globalCmd = store.addCommand({
      label: 'Git Status',
      command: 'git status',
      scope: 'global'
    })!
    const projectCmd = store.addCommand({
      label: 'Run Tests',
      command: 'bun test',
      projectId: 'proj-1',
      appendEnter: false
    })!

    expect(globalCmd.appendEnter).toBe(true)
    expect(formatQuickCommandPayload(globalCmd)).toBe('git status\r')
    expect(formatQuickCommandPayload(projectCmd)).toBe('bun test')

    store.toggleAppendEnter(projectCmd.id)
    const updated = useQuickCommandsStore.getState().commands.find((c) => c.id === projectCmd.id)!
    expect(updated.appendEnter).toBe(true)
    expect(formatQuickCommandPayload(updated)).toBe('bun test\r')

    const partitioned = selectQuickCommandsForProject(
      useQuickCommandsStore.getState().commands,
      'proj-1'
    )
    expect(partitioned.project.map((c) => c.id)).toEqual([projectCmd.id])
    expect(partitioned.global.map((c) => c.id)).toEqual([globalCmd.id])
    expect(partitioned.all.map((c) => c.id)).toEqual([projectCmd.id, globalCmd.id])
  })

  it('reorders within a scope without disturbing other scopes', () => {
    const store = useQuickCommandsStore.getState()
    const g1 = store.addCommand({ label: 'G1', command: 'echo 1', scope: 'global' })!
    const p1 = store.addCommand({ label: 'P1', command: 'echo p1', projectId: 'p1' })!
    const g2 = store.addCommand({ label: 'G2', command: 'echo 2', scope: 'global' })!

    store.reorderCommands('global', 0, 1)
    const globals = selectQuickCommandsForProject(
      useQuickCommandsStore.getState().commands,
      'p1'
    ).global
    expect(globals.map((c) => c.id)).toEqual([g2.id, g1.id])
    expect(
      selectQuickCommandsForProject(useQuickCommandsStore.getState().commands, 'p1').project[0].id
    ).toBe(p1.id)
  })

  it('imports project commands idempotently from config and persists to localStorage', () => {
    const store = useQuickCommandsStore.getState()
    const added1 = store.importFromConfig('proj-1', [
      { label: 'Dev Server', command: 'bun run dev' },
      { label: 'Typecheck', command: 'bun run typecheck', appendEnter: true }
    ])
    expect(added1).toBe(2)

    const added2 = useQuickCommandsStore.getState().importFromConfig('proj-1', [
      { label: 'dev server', command: 'bun run dev' },
      { label: 'Build', command: 'bun run build' }
    ])
    expect(added2).toBe(1)

    const saved = JSON.parse(localStorage.getItem(QUICK_COMMANDS_STORAGE_KEY) || '[]')
    expect(saved).toHaveLength(3)

    useQuickCommandsStore.getState().clearProjectCommands('proj-1')
    expect(useQuickCommandsStore.getState().commands).toHaveLength(0)
  })
})
