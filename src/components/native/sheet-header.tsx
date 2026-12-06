import { NativeHost, useStatusColors } from "@/components/native/host"
import { Button, Column, Row, Spacer, Text } from "@expo/ui"
import { weight } from "@expo/ui/jetpack-compose/modifiers"
import { Platform } from "react-native"

export type NativeSheetHeaderProps = {
  title: string
  subtitle?: string
  /** shows a done button when set */
  onDone?: () => void
}

/**
 * native title, subtitle and done button for sheets holding react native content
 */
export function NativeSheetHeader({ title, subtitle, onDone }: NativeSheetHeaderProps) {
  const statusColors = useStatusColors()

  return (
    <NativeHost matchContents={{ vertical: true }} style={{ width: "100%" }}>
      <Row alignment="center" spacing={12}>
        {/* compose measures unweighted children first, so the weight keeps room for done */}
        <Column spacing={2} modifiers={Platform.OS === "android" ? [weight(1)] : undefined}>
          <Text textStyle={{ fontSize: 20, fontWeight: "700" }}>{title}</Text>
          {subtitle ? (
            <Text textStyle={{ fontSize: 13, color: statusColors.neutral }}>{subtitle}</Text>
          ) : null}
        </Column>
        <Spacer flexible />
        {onDone ? <Button label="Done" variant="text" onPress={onDone} /> : null}
      </Row>
    </NativeHost>
  )
}
