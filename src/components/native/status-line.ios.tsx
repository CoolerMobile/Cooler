import { NativeHost } from "@/components/native/host"
import { ProgressView, Text, VStack } from "@expo/ui/swift-ui"
import { font, foregroundStyle, frame, lineLimit } from "@expo/ui/swift-ui/modifiers"
import { PlatformColor } from "react-native"

export type NativeStatusLineProps = {
  text: string
  /** timeout or progress from 0 to 1, shown as a bar when set */
  progress?: number
}

/**
 * native caption with an optional progress bar
 */
export function NativeStatusLine({ text, progress }: NativeStatusLineProps) {
  return (
    <NativeHost matchContents={{ vertical: true }} style={{ width: "100%" }}>
      <VStack
        alignment="leading"
        spacing={6}
        modifiers={[frame({ maxWidth: Infinity, alignment: "leading" })]}>
        <Text
          modifiers={[
            font({ textStyle: "footnote" }),
            foregroundStyle({ type: "color", color: PlatformColor("secondaryLabel") }),
            lineLimit(1),
          ]}>
          {text}
        </Text>
        {progress !== undefined ? <ProgressView value={Math.min(Math.max(progress, 0), 1)} /> : null}
      </VStack>
    </NativeHost>
  )
}
