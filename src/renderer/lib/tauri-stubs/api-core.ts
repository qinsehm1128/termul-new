import { tauriUnavailable } from './unavailable'

export type InvokeArgs = Record<string, unknown> | undefined

export async function invoke(_cmd: string, _args?: InvokeArgs): Promise<never> {
  return tauriUnavailable('Tauri invoke')
}

/**
 * Mirrors the real `transformCallback`: registers a callback with the Tauri
 * bridge and returns its identifier. In the web build the bridge is absent, so
 * this throws the same desktop-only rejection the other APIs use.
 */
export function transformCallback(_callback: (response: unknown) => void, _once = false): number {
  return tauriUnavailable('Tauri transformCallback') as unknown as number
}

/** Web builds keep local paths unchanged because they do not use Tauri assets. */
export function convertFileSrc(filePath: string, _protocol = 'asset'): string {
  return filePath
}

/** Minimal Channel shim — PTY/binary channel surface used by tauri-terminal-api. */
export class Channel<T = unknown> {
  onmessage: ((data: T) => void) | null = null
}
