import { useAppTheme } from "@/components/custom/theme"
import type { NativeSurfaces } from "@/components/native/surfaces.ios"
import { ACCENT, BACKGROUND } from "@/lib/theme"
import { getMaterialColors } from "@expo/ui/jetpack-compose"

export type { NativeSurfaces } from "@/components/native/surfaces.ios"

/**
 * colors matching native forms, for react native content shown beside them
 *
 * uses the same seeded material palette as the form hosts
 *
 * @returns {NativeSurfaces} grouped background, card and text colors
 */
export function useNativeSurfaces(): NativeSurfaces {
  const { colorScheme } = useAppTheme()
  const colors = getMaterialColors({ scheme: colorScheme, seedColor: ACCENT[colorScheme] })

  return {
    background: BACKGROUND[colorScheme],
    card: colors.surfaceContainer,
    text: colors.onSurface,
    secondaryText: colors.onSurfaceVariant,
  }
}
