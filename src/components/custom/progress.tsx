import { isAppleDevice } from "@/lib/utils"
import { LinearProgressIndicator } from "@expo/ui/jetpack-compose"
import { ProgressView } from "@expo/ui/swift-ui"
import { progressViewStyle, tint } from "@expo/ui/swift-ui/modifiers"

type Props = {
  current?: number
  variant?: "linear" | "circular" | "automatic"
  color?: string
}

/**
 * native progress bar for both ios and android
 *
 * @param current current progress value
 * @param variant linear or circular
 * @param color custom color for the bar
 */
export const ProgressBar = ({ current, variant, color }: Props) => {
  switch (isAppleDevice()) {
    // ios progressview
    case true:
      return (
        <ProgressView
          value={current}
          modifiers={[progressViewStyle(variant ?? "linear"), tint(color ?? "text-accent")]}
        />
      )

    // android progress bar
    case false:
      return (
        <LinearProgressIndicator
          progress={current}
          modifiers={[progressViewStyle(variant ?? "linear"), tint(color ?? "text-accent")]}
        />
      )

    // fallback
    default:
      return null
  }
}
