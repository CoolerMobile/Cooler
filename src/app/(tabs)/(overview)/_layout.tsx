import { useAppTheme } from "@/components/custom/theme"
import { NAV_THEME } from "@/lib/theme"
import { isAppleDevice } from "@/lib/utils"
import { Stack } from "expo-router"

export default function OverviewLayout() {
  const { colorScheme } = useAppTheme()
  const theme = NAV_THEME[colorScheme]

  return (
    <Stack
      screenOptions={{
        contentStyle: { backgroundColor: theme.colors.background },
        headerShadowVisible: false,
      }}>
      <Stack.Screen
        name="index"
        options={{
          title: "Cooler",
          headerTransparent: isAppleDevice(),
        }}
      />
    </Stack>
  )
}
