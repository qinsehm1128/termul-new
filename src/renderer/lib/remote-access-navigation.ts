export const REMOTE_ACCESS_SECTIONS = [
  'connection',
  'devices',
  'screen',
  'network',
  'security'
] as const
export type RemoteAccessSection = (typeof REMOTE_ACCESS_SECTIONS)[number]

export function normalizeRemoteAccessSection(value: string | null): RemoteAccessSection {
  return REMOTE_ACCESS_SECTIONS.find((section) => section === value) ?? 'connection'
}

export function remoteAccessHref(section: RemoteAccessSection): string {
  return `/preferences?section=remote-access&remoteSection=${section}`
}
