import { useEffect } from 'react'
import { isTauriContext } from '@/lib/tauri-runtime'
import { useRemoteAccessModel } from '@/stores/remote-access-model'

/** Owns startup restore and polling for the desktop-hosted service. */
export function useRemoteProjects(): void {
  useEffect(() => {
    if (!isTauriContext()) return
    const { restoreService, refresh } = useRemoteAccessModel.getState()
    void restoreService()
    const statusTimer = setInterval(() => void refresh('service'), 3000)
    return () => clearInterval(statusTimer)
  }, [])
}
