import { memo, useMemo } from 'react'
import { cn } from '@/lib/utils'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import type { AppSettings } from '@/types/settings'
import { formatMaterialIconSvg, getMaterialIconSvg } from './material-icon-catalog'
import type { MaterialIconResolveInput } from './material-icon-resolver'

interface MaterialFileIconProps extends MaterialIconResolveInput {
  size?: number
  className?: string
  /**
   * Optional appearance mode passed from an ancestor (e.g. `FileExplorer`) so
   * individual file icons never attach hundreds of Zustand store subscriptions.
   * Falls back to a non-subscribing snapshot read when omitted.
   */
  appearanceMode?: AppSettings['appearanceMode']
}

const MAX_ICON_URI_CACHE_SIZE = 512
const iconUriCache = new Map<string, string>()

function getCachedIconUri(
  input: MaterialIconResolveInput,
  appearanceMode: AppSettings['appearanceMode'],
  size: number
): string | null {
  const cacheKey = `${appearanceMode}|${size}|${input.isDirectory ? (input.isExpanded ? 'do' : 'dc') : 'f'}|${input.depth ?? ''}|${input.extension ?? ''}|${input.name}`
  const cached = iconUriCache.get(cacheKey)
  if (cached !== undefined) {
    return cached
  }

  const svg = getMaterialIconSvg(input, appearanceMode)
  if (!svg) return null

  const formatted = formatMaterialIconSvg(svg, size)
  const uri = `data:image/svg+xml,${encodeURIComponent(formatted)}`
  if (iconUriCache.size >= MAX_ICON_URI_CACHE_SIZE) {
    iconUriCache.clear()
  }
  iconUriCache.set(cacheKey, uri)
  return uri
}

export const MaterialFileIcon = memo(function MaterialFileIcon({
  name,
  extension,
  isDirectory,
  isExpanded,
  depth,
  size = 14,
  className,
  appearanceMode
}: MaterialFileIconProps): React.JSX.Element | null {
  const resolvedAppearanceMode =
    appearanceMode ?? useAppSettingsStore.getState().settings.appearanceMode

  const iconSrc = useMemo(
    () =>
      getCachedIconUri(
        { name, extension, isDirectory, isExpanded, depth },
        resolvedAppearanceMode,
        size
      ),
    [resolvedAppearanceMode, depth, extension, isDirectory, isExpanded, name, size]
  )

  if (!iconSrc) {
    return null
  }

  return (
    <img
      src={iconSrc}
      alt=""
      aria-hidden
      width={size}
      height={size}
      className={cn('inline-flex flex-shrink-0', className)}
      draggable={false}
    />
  )
})
