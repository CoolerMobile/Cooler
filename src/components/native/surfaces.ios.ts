import { PlatformColor, type ColorValue } from "react-native"

export type NativeSurfaces = {
  background: ColorValue
  card: ColorValue
  text: ColorValue
  secondaryText: ColorValue
}

/**
 * colors matching native forms, for react native content shown beside them
 *
 * @returns {NativeSurfaces} grouped background, card and text colors
 */
export function useNativeSurfaces(): NativeSurfaces {
  return {
    background: PlatformColor("systemGroupedBackground"),
    card: PlatformColor("secondarySystemGroupedBackground"),
    text: PlatformColor("label"),
    secondaryText: PlatformColor("secondaryLabel"),
  }
}
