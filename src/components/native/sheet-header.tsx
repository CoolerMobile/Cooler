import { NativeHost, useStatusColors } from "@/components/native/host"
import { Button, Column, Row, Spacer, Text } from "@expo/ui"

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
        <Column spacing={2}>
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
