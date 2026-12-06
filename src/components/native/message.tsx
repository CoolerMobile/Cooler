import { NativeHost, useStatusColors } from "@/components/native/host"
import { NativeIcons, type NativeIconName } from "@/components/native/icons"
import { Button, Column, Icon, Text } from "@expo/ui"

export type NativeMessageProps = {
  icon: NativeIconName
  title: string
  description?: string
  action?: {
    title: string
    onPress: () => void
    disabled?: boolean
  }
}

/**
 * centered native message with an optional action, for full screen states
 * outside of a form
 */
export function NativeMessage({ icon, title, description, action }: NativeMessageProps) {
  const statusColors = useStatusColors()

  return (
    <NativeHost matchContents={{ vertical: true }} style={{ width: "100%" }}>
      <Column alignment="center" spacing={12}>
        <Icon name={NativeIcons[icon]} size={44} color={statusColors.neutral} />
        <Text textStyle={{ fontSize: 22, fontWeight: "700", textAlign: "center" }}>{title}</Text>
        {description ? (
          <Text textStyle={{ fontSize: 15, color: statusColors.neutral, textAlign: "center" }}>
            {description}
          </Text>
        ) : null}
        {action ? <Button label={action.title} disabled={action.disabled} onPress={action.onPress} /> : null}
      </Column>
    </NativeHost>
  )
}
