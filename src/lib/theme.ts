import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  DarkTheme,
  DefaultTheme,
  type Theme,
} from "expo-router/react-navigation";

export type ColorSchemePreference = "light" | "dark" | "system";

const COLOR_SCHEME_STORAGE_KEY = "pocket-serpent.color-scheme";

export const THEME = {
  light: {
    background: "hsl(0 0% 100%)",
    foreground: "hsl(0 0% 3.9%)",
    card: "hsl(0 0% 100%)",
    cardForeground: "hsl(0 0% 3.9%)",
    popover: "hsl(0 0% 100%)",
    popoverForeground: "hsl(0 0% 3.9%)",
    primary: "hsl(0 0% 9%)",
    primaryForeground: "hsl(0 0% 98%)",
    secondary: "hsl(0 0% 96.1%)",
    secondaryForeground: "hsl(0 0% 9%)",
    muted: "hsl(0 0% 96.1%)",
    mutedForeground: "hsl(0 0% 45.1%)",
    accent: "hsl(0 0% 96.1%)",
    accentForeground: "hsl(0 0% 9%)",
    destructive: "hsl(0 84.2% 60.2%)",
    border: "hsl(0 0% 89.8%)",
    input: "hsl(0 0% 89.8%)",
    ring: "hsl(0 0% 63%)",
    radius: "0.625rem",
    chart1: "hsl(12 76% 61%)",
    chart2: "hsl(173 58% 39%)",
    chart3: "hsl(197 37% 24%)",
    chart4: "hsl(43 74% 66%)",
    chart5: "hsl(27 87% 67%)",
  },
  dark: {
    background: "hsl(0 0% 3.9%)",
    foreground: "hsl(0 0% 98%)",
    card: "hsl(0 0% 3.9%)",
    cardForeground: "hsl(0 0% 98%)",
    popover: "hsl(0 0% 3.9%)",
    popoverForeground: "hsl(0 0% 98%)",
    primary: "hsl(0 0% 98%)",
    primaryForeground: "hsl(0 0% 9%)",
    secondary: "hsl(0 0% 14.9%)",
    secondaryForeground: "hsl(0 0% 98%)",
    muted: "hsl(0 0% 14.9%)",
    mutedForeground: "hsl(0 0% 63.9%)",
    accent: "hsl(0 0% 14.9%)",
    accentForeground: "hsl(0 0% 98%)",
    destructive: "hsl(0 70.9% 59.4%)",
    border: "hsl(0 0% 14.9%)",
    input: "hsl(0 0% 14.9%)",
    ring: "hsl(300 0% 45%)",
    radius: "0.625rem",
    chart1: "hsl(220 70% 50%)",
    chart2: "hsl(160 60% 45%)",
    chart3: "hsl(30 80% 55%)",
    chart4: "hsl(280 65% 60%)",
    chart5: "hsl(340 75% 55%)",
  },
};

/**
 * app accent color, used to tint native controls
 */
export const ACCENT: Record<"light" | "dark", string> = {
  light: "#008080",
  dark: "#e91e63",
};

/**
 * screen background as hex, for native views that can't read the css variables
 */
export const BACKGROUND: Record<"light" | "dark", string> = {
  light: "#ffffff",
  dark: "#0a0a0a",
};

/**
 * status colors for native views, matching the emerald, amber and red tailwind shades
 */
export const STATUS_COLORS: Record<
  "light" | "dark",
  Record<"success" | "warning" | "danger" | "neutral", string>
> = {
  light: { success: "#059669", warning: "#d97706", danger: "#dc2626", neutral: "#737373" },
  dark: { success: "#34d399", warning: "#fbbf24", danger: "#f87171", neutral: "#a3a3a3" },
};

export const NAV_THEME: Record<"light" | "dark", Theme> = {
  light: {
    ...DefaultTheme,
    colors: {
      background: THEME.light.background,
      border: THEME.light.border,
      card: THEME.light.card,
      notification: THEME.light.destructive,
      primary: THEME.light.primary,
      text: THEME.light.foreground,
    },
  },
  dark: {
    ...DarkTheme,
    colors: {
      background: THEME.dark.background,
      border: THEME.dark.border,
      card: THEME.dark.card,
      notification: THEME.dark.destructive,
      primary: THEME.dark.primary,
      text: THEME.dark.foreground,
    },
  },
};

export async function getSavedColorScheme(): Promise<
  ColorSchemePreference | undefined
> {
  try {
    const colorScheme = await AsyncStorage.getItem(COLOR_SCHEME_STORAGE_KEY);

    return colorScheme === "light" ||
      colorScheme === "dark" ||
      colorScheme === "system"
      ? colorScheme
      : undefined;
  } catch {
    return undefined;
  }
}

export async function saveColorScheme(
  colorScheme: ColorSchemePreference,
): Promise<void> {
  await AsyncStorage.setItem(COLOR_SCHEME_STORAGE_KEY, colorScheme);
}
