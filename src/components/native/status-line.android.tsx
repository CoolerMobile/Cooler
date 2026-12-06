import { NativeHost } from "@/components/native/host"
import type { NativeStatusLineProps } from "@/components/native/status-line.ios"
import { Column, LinearProgressIndicator, Text, useMaterialColors } from "@expo/ui/jetpack-compose"
import { fillMaxWidth } from "@expo/ui/jetpack-compose/modifiers"

export type { NativeStatusLineProps } from "@/components/native/status-line.ios"

/**
 * native caption with an optional progress bar
 */
export function NativeStatusLine(props: NativeStatusLineProps) {
  return (
    <NativeHost matchContents={{ vertical: true }} style={{ width: "100%" }}>
      <StatusLineContent {...props} />
    </NativeHost>
  )
}

/**
 * status line body, split out so it can read the host palette
 */
function StatusLineContent({ text, progress }: NativeStatusLineProps) {
  const colors = useMaterialColors()

  return (
    <Column verticalArrangement={{ spacedBy: 6 }} modifiers={[fillMaxWidth()]}>
      <Text
        color={colors.onSurfaceVariant}
        maxLines={1}
        overflow="ellipsis"
        style={{ typography: "bodySmall" }}>
        {text}
      </Text>
      {progress !== undefined ? (
        <LinearProgressIndicator progress={Math.min(Math.max(progress, 0), 1)} modifiers={[fillMaxWidth()]} />
      ) : null}
    </Column>
  )
}
