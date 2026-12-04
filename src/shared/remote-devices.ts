/** Grantable remote-device scopes. Host management is never a device permission. */
export const REMOTE_DEVICE_SCOPES = [
  'view',
  'terminal.input',
  'terminal.create',
  'agent.run',
  'files.write',
  'git.write',
  'screen.view',
  'screen.control',
  'plugins.use'
] as const

export type RemoteDeviceScope = (typeof REMOTE_DEVICE_SCOPES)[number]

/** A host-observed desktop path, not a candidate or publish mode. */
export interface RemoteDevicePathObservation {
  kind: 'lan' | 'tailnet' | 'p2p' | 'relay' | 'unknown'
  rttUs?: number
  sampleSource?: 'quic' | 'pathProbe' | 'relayProbe'
  observedAtMs: number
  active: boolean
}

/** Device record timestamps are UNIX seconds; pathObservation uses milliseconds. */
export interface RemoteDevice {
  id: string
  name: string
  platform: string
  createdAt: number
  lastSeen: number
  scopes: RemoteDeviceScope[]
  revokedAt: number | null
  legacy: boolean
  projectId?: string | null
  connectionCount: number
  pathObservation?: RemoteDevicePathObservation
}

export interface RemoteDeviceList {
  devices: RemoteDevice[]
  revision: number
}

export interface RemoteDeviceAuditEntry {
  at: number
  event: string
  deviceId: string
  capability?: string | null
}

export interface RemotePairingCode {
  code: string
  expiresAt: number
}
