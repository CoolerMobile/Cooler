import { NativeHost } from "@/components/native/host"
import { Switch as NativeSwitch } from "@expo/ui"

type SwitchProps = {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
}

/**
 * native switch, a swiftui toggle on ios and a material switch on android
 *
 * standalone, for use outside of a native form
 */
function Switch({ checked, onCheckedChange, disabled }: SwitchProps) {
  return (
    <NativeHost matchContents>
      <NativeSwitch value={checked} onValueChange={onCheckedChange} disabled={disabled} />
    </NativeHost>
  )
}

export { Switch }
