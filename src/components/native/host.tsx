import { useAppTheme } from "@/components/custom/theme"
import { ACCENT, STATUS_COLORS } from "@/lib/theme"
import { Host, type UniversalHostProps } from "@expo/ui"

/**
 * native ui host, themed with the app color scheme and accent
 *
 * every @expo/ui component has to live inside one of these
 */
export function NativeHost({ children, ...props }: UniversalHostProps) {
  const { colorScheme } = useAppTheme()

  return (
    <Host colorScheme={colorScheme} seedColor={ACCENT[colorScheme]} {...props}>
      {children}
    </Host>
  )
}

/**
 * current app accent color
 */
export function useAccent() {
  const { colorScheme } = useAppTheme()
  return ACCENT[colorScheme]
}

/**
 * status colors for the current color scheme
 */
export function useStatusColors() {
  const { colorScheme } = useAppTheme()
  return STATUS_COLORS[colorScheme]
}
