import { useAppTheme } from "@/components/custom/theme"
import { NAV_THEME } from "@/lib/theme"
import { Stack } from "expo-router"
import { Platform } from "react-native"

export default function SettingsLayout() {
  const { colorScheme } = useAppTheme()
  const theme = NAV_THEME[colorScheme]

  // screen
  return (
    <Stack
      screenOptions={{
        contentStyle: { backgroundColor: theme.colors.background },
        headerShadowVisible: false,
      }}>
      <Stack.Screen
        name="settings"
        options={{
          title: "Cooler",
          headerTransparent: Platform.OS === "ios",
        }}
      />
    </Stack>
  )
}
