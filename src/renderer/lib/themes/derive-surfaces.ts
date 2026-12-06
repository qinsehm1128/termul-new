import { darkenHex, lightenHex, relativeLuminance } from './color-utils'
import type { ThemeAppearance, ThemePalette } from './types'

export interface DerivedSurfaces {
  card: string
  popover: string
  secondary: string
  muted: string
  border: string
  sidebar: string
}

/**
 * Derive 3-tier surface elevation from the base canvas (`palette.neutral`):
 * - Tier 0 (recessed chrome): `sidebar` / rail / status-bar (~2.5–3% step from canvas)
 * - Tier 1 (base canvas): `palette.neutral`
 * - Tier 2 (elevated surfaces): `card` and `popover` (always lighter than `sidebar` in light mode)
 */
export function deriveSurfaces(
  palette: ThemePalette,
  appearance: ThemeAppearance
): DerivedSurfaces {
  if (appearance === 'light') {
    const isNearPureWhite = relativeLuminance(palette.neutral) > 0.98
    return {
      // Tier 2 elevated surfaces: keep lighter than the recessed sidebar (never inverted darker).
      card: isNearPureWhite ? darkenHex(palette.neutral, 0.012) : lightenHex(palette.neutral, 0.45),
      popover: isNearPureWhite ? '#ffffff' : lightenHex(palette.neutral, 0.9),
      secondary: darkenHex(palette.neutral, 0.045),
      muted: darkenHex(palette.neutral, 0.065),
      border: darkenHex(palette.neutral, 0.1),
      // Tier 0 recessed sidebar / rail / status-bar (~3% darker than base canvas)
      sidebar: darkenHex(palette.neutral, isNearPureWhite ? 0.035 : 0.032)
    }
  }

  return {
    // Tier 2 elevated surfaces
    card: lightenHex(palette.neutral, 0.03),
    popover: lightenHex(palette.neutral, 0.05),
    secondary: lightenHex(palette.neutral, 0.058),
    muted: lightenHex(palette.neutral, 0.08),
    border: lightenHex(palette.neutral, 0.1),
    // Tier 0 recessed sidebar / rail / status-bar (~2.5% darker than base canvas)
    sidebar: darkenHex(palette.neutral, 0.22)
  }
}
