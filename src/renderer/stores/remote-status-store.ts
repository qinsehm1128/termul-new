import type { RemoteStatus } from '@shared/types/ipc.types'
import { useRemoteAccessModel } from './remote-access-model'

/** Compatibility selectors for the shared host status owner. */
export const useRemoteStatusStore: typeof useRemoteAccessModel = useRemoteAccessModel
export const useRemoteStatus = (): RemoteStatus | null => useRemoteAccessModel((s) => s.status)
export const useRemoteRestoreError = (): string | null =>
  useRemoteAccessModel((s) => s.restoreError)
