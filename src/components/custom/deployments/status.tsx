import type { DeploymentStatus } from "@/lib/types/deployment"
import { useEffect, useRef } from "react"
import { Animated, Easing, View } from "react-native"

export const STATUS_LABELS: Record<DeploymentStatus, string> = {
  queued: "Queued",
  running: "Deploying",
  success: "Success",
  failed: "Failed",
  cancelled: "Cancelled",
}

export function ActiveIndicator({ size = 18 }: { size?: number }) {
  const opacity = useRef(new Animated.Value(0.35)).current
  const scale = useRef(new Animated.Value(0.82)).current

  useEffect(() => {
    const animation = Animated.loop(
      Animated.parallel([
        Animated.sequence([
          Animated.timing(opacity, {
            toValue: 1,
            duration: 750,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
          Animated.timing(opacity, {
            toValue: 0.35,
            duration: 750,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
        ]),
        Animated.sequence([
          Animated.timing(scale, {
            toValue: 1,
            duration: 750,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
          Animated.timing(scale, {
            toValue: 0.82,
            duration: 750,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
        ]),
      ])
    )
    animation.start()
    return () => animation.stop()
  }, [opacity, scale])

  return (
    <Animated.View
      accessibilityElementsHidden
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        opacity,
        transform: [{ scale }],
      }}
      className="items-center justify-center bg-teal-600 dark:bg-pink-500">
      <View className="h-1.5 w-1.5 rounded-full bg-white" />
    </Animated.View>
  )
}
