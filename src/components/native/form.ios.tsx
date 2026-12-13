import { useAppLocked } from "@/components/custom/app-lock"
import { NativeHost } from "@/components/native/host"
import { nativeIcon, type NativeIconName } from "@/components/native/icons"
import type {
  FormHostedProps,
  FormButtonProps,
  FormEmptyProps,
  FormLoadingProps,
  FormPickerProps,
  FormProgressProps,
  FormProps,
  FormRowProps,
  FormSectionProps,
  FormSegmentedProps,
  FormSheetProps,
  FormTextFieldProps,
  FormTimeProps,
  FormToggleProps,
  FormViewProps,
} from "@/components/native/form.types"
import { RNHostView, TextInput } from "@expo/ui"
import {
  BottomSheet,
  Button,
  ContentUnavailableView,
  DatePicker,
  Form as SwiftForm,
  Group,
  HStack,
  Image,
  Label,
  NavigationStack,
  Picker,
  ProgressView,
  Section as SwiftSection,
  Spacer,
  SwipeActions,
  Text,
  Toggle,
  VStack,
} from "@expo/ui/swift-ui"
import {
  disabled as disabledModifier,
  font,
  foregroundStyle,
  frame,
  labelsHidden,
  lineLimit,
  textSelection,
  listRowBackground,
  listRowInsets,
  monospacedDigit,
  navigationBarTitleDisplayMode,
  navigationTitle,
  padding,
  pickerStyle,
  presentationDetents,
  presentationDragIndicator,
  refreshable,
  tag,
  tint,
} from "@expo/ui/swift-ui/modifiers"
import type { ReactNode } from "react"
import { PlatformColor, View } from "react-native"
import type { SFSymbol } from "sf-symbols-typescript"

export type * from "@/components/native/form.types"

const symbol = (icon: NativeIconName) => nativeIcon(icon) as SFSymbol

/**
 * absolute label colors, hierarchical styles would pick up the button tint
 */
const primary = foregroundStyle({ type: "color", color: PlatformColor("label") })
const secondary = foregroundStyle({ type: "color", color: PlatformColor("secondaryLabel") })
const tertiary = foregroundStyle({ type: "color", color: PlatformColor("tertiaryLabel") })

/**
 * whether a node is plain text
 *
 * @param node node to check
 *
 * @returns {boolean} plain text
 */
const isText = (node: ReactNode): node is string | number =>
  typeof node === "string" || typeof node === "number"

const disabledModifiers = (disabled?: boolean) => (disabled ? [disabledModifier(true)] : undefined)

/**
 * native grouped form, backed by a swiftui form
 */
function Form({ children, onRefresh }: FormProps) {
  return (
    <NativeHost style={{ flex: 1 }}>
      <SwiftForm modifiers={onRefresh ? [refreshable(onRefresh)] : undefined}>{children}</SwiftForm>
    </NativeHost>
  )
}

/**
 * native sheet with a form as its content
 *
 * sheets are presented above the app lock cover, so they hide while the app
 * is locked and come back once it unlocks
 */
function Sheet({ children, open, onDismiss, title, fraction = 0.5 }: FormSheetProps) {
  const locked = useAppLocked()
  const presentation = [presentationDetents([{ fraction }]), presentationDragIndicator("visible")]

  return (
    <NativeHost style={{ position: "absolute" }} pointerEvents="none">
      <BottomSheet
        isPresented={open && !locked}
        onIsPresentedChange={(presented) => {
          // hiding for the lock is not a dismissal, the sheet stays open underneath
          if (!presented && !locked) onDismiss()
        }}
        fitToContents={false}>
        {/* a titled sheet gets a navigation bar, so the title sits centered like any system sheet */}
        {title ? (
          <NavigationStack modifiers={presentation}>
            <SwiftForm modifiers={[navigationTitle(title), navigationBarTitleDisplayMode("inline")]}>
              {children}
            </SwiftForm>
          </NavigationStack>
        ) : (
          <Group modifiers={presentation}>
            <SwiftForm>{children}</SwiftForm>
          </Group>
        )}
      </BottomSheet>
    </NativeHost>
  )
}

/**
 * form section with an optional header and footer
 */
function Section({ children, title, footer }: FormSectionProps) {
  return (
    <SwiftSection title={title} footer={footer ? <Text>{footer}</Text> : undefined}>
      {children}
    </SwiftSection>
  )
}

/**
 * row label, an optional icon beside a title, subtitle and inner content
 */
function RowLabel({
  icon,
  iconColor,
  title,
  subtitle,
  subtitleLines,
  copyable,
  children,
}: Pick<
  FormRowProps,
  "icon" | "iconColor" | "title" | "subtitle" | "subtitleLines" | "copyable" | "children"
>) {
  const text = (
    <VStack alignment="leading" spacing={2}>
      <Text modifiers={[primary]}>{title}</Text>
      {/* only plain text fits in a swiftui text, anything else is rendered as is */}
      {!subtitle ? null : isText(subtitle) ? (
        <Text
          modifiers={[
            font({ textStyle: "subheadline" }),
            secondary,
            ...(subtitleLines ? [lineLimit(subtitleLines)] : []),
            ...(copyable ? [textSelection(true)] : []),
          ]}>
          {subtitle}
        </Text>
      ) : (
        subtitle
      )}
      {/* inner content sits under the text, aligned with the title like the android supporting content */}
      {children ? (
        <VStack alignment="leading" spacing={6} modifiers={[padding({ top: 6 })]}>
          {children}
        </VStack>
      ) : null}
    </VStack>
  )

  if (!icon) return text

  // expo image defaults to a fixed 24pt font, body matches the systemImage label icon
  return iconColor ? (
    <Label
      icon={<Image systemName={symbol(icon)} color={iconColor} modifiers={[font({ textStyle: "body" })]} />}>
      {text}
    </Label>
  ) : (
    <Label systemImage={symbol(icon)}>{text}</Label>
  )
}

/**
 * tappable or static row, with an optional trailing value and swipe actions
 */
function Row({ actions, ...props }: FormRowProps) {
  if (!actions?.length) return <RowContent {...props} />

  return (
    <SwipeActions>
      <RowContent {...props} />
      {/* destructive is only a tint, the destructive role makes swiftui drop the row before the action reaches js */}
      <SwipeActions.Actions edge="trailing">
        {actions.map((action) => (
          <Button
            key={action.title}
            label={action.title}
            systemImage={symbol(action.icon)}
            onPress={action.onPress}
            modifiers={action.role === "destructive" ? [tint(PlatformColor("systemRed"))] : undefined}
          />
        ))}
      </SwipeActions.Actions>
    </SwipeActions>
  )
}

/**
 * row body, a label with its trailing value and chevron
 */
function RowContent({
  value,
  valueColor,
  trailingIcon,
  onPress,
  chevron,
  disabled,
  ...label
}: Omit<FormRowProps, "actions">) {
  const showChevron = chevron ?? Boolean(onPress)
  const content = (
    <HStack spacing={8}>
      <RowLabel {...label} />
      <Spacer />
      {value !== undefined ? (
        <Text modifiers={[valueColor ? foregroundStyle(valueColor) : secondary, monospacedDigit()]}>
          {String(value)}
        </Text>
      ) : null}
      {trailingIcon ? (
        <Image systemName={symbol(trailingIcon)} modifiers={[font({ textStyle: "footnote" }), secondary]} />
      ) : null}
      {showChevron ? (
        <Image
          systemName="chevron.right"
          modifiers={[font({ textStyle: "footnote", weight: "semibold" }), tertiary]}
        />
      ) : null}
    </HStack>
  )

  if (!onPress) return content

  return (
    <Button onPress={onPress} modifiers={disabledModifiers(disabled)}>
      {content}
    </Button>
  )
}

/**
 * row with a trailing switch
 */
function ToggleRow({ value, onValueChange, disabled, ...label }: FormToggleProps) {
  return (
    <Toggle isOn={value} onIsOnChange={onValueChange} modifiers={disabledModifiers(disabled)}>
      <RowLabel {...label} />
    </Toggle>
  )
}

/**
 * row with a trailing menu picker
 */
function PickerRow<T extends string>({
  value,
  options,
  onValueChange,
  disabled,
  ...label
}: FormPickerProps<T>) {
  return (
    <Picker
      label={<RowLabel {...label} />}
      selection={value}
      onSelectionChange={(selection) => onValueChange(selection as T)}
      modifiers={[pickerStyle("menu"), ...(disabledModifiers(disabled) ?? [])]}>
      {options.map((option) => (
        <Text key={option.value} modifiers={[tag(option.value)]}>
          {option.label}
        </Text>
      ))}
    </Picker>
  )
}

/**
 * row with a trailing compact time picker
 */
function TimeRow({ value, onValueChange, disabled, ...label }: FormTimeProps) {
  return (
    <DatePicker
      selection={value}
      displayedComponents={["hourAndMinute"]}
      onDateChange={onValueChange}
      modifiers={disabledModifiers(disabled)}>
      <RowLabel {...label} />
    </DatePicker>
  )
}

/**
 * segmented control on a clear row, outside of any section
 */
function Segmented<T extends string>({ value, options, onValueChange }: FormSegmentedProps<T>) {
  return (
    <SwiftSection>
      <Picker
        selection={value}
        onSelectionChange={(selection) => onValueChange(selection as T)}
        modifiers={[
          pickerStyle("segmented"),
          labelsHidden(),
          listRowBackground("clear"),
          listRowInsets({ top: 0, leading: 0, bottom: 0, trailing: 0 }),
        ]}>
        {options.map((option) => (
          <Text key={option.value} modifiers={[tag(option.value)]}>
            {option.label}
          </Text>
        ))}
      </Picker>
    </SwiftSection>
  )
}

/**
 * row with a linear progress bar
 */
function ProgressRow({ title, subtitle, value, label }: FormProgressProps) {
  return (
    <VStack alignment="leading" spacing={6}>
      <HStack>
        <Text modifiers={[primary]}>{title}</Text>
        <Spacer />
        {label ? <Text modifiers={[secondary, monospacedDigit()]}>{label}</Text> : null}
      </HStack>
      <ProgressView value={Math.min(Math.max(value, 0), 1)} />
      {subtitle ? <Text modifiers={[font({ textStyle: "footnote" }), secondary]}>{subtitle}</Text> : null}
    </VStack>
  )
}

/**
 * native empty state
 */
function Empty({ icon, title, description }: FormEmptyProps) {
  return (
    <SwiftSection>
      <ContentUnavailableView
        title={title}
        systemImage={symbol(icon)}
        description={description}
        modifiers={[listRowBackground("clear")]}
      />
    </SwiftSection>
  )
}

/**
 * native loading state
 */
function Loading({ title }: FormLoadingProps) {
  return (
    <SwiftSection>
      <ProgressView modifiers={[frame({ maxWidth: Infinity }), listRowBackground("clear")]}>
        <Text modifiers={[secondary]}>{title}</Text>
      </ProgressView>
    </SwiftSection>
  )
}

/**
 * inline text field row
 */
function TextFieldRow({ secure, onSubmit, ...props }: FormTextFieldProps) {
  return <TextInput {...props} secureTextEntry={secure} onSubmitEditing={onSubmit} />
}

/**
 * tinted action row
 */
function ButtonRow({ icon, title, onPress, role = "default", disabled }: FormButtonProps) {
  return (
    <Button
      label={title}
      systemImage={icon ? symbol(icon) : undefined}
      role={role}
      onPress={onPress}
      modifiers={disabledModifiers(disabled)}
    />
  )
}

/**
 * react native content hosted in a form row
 */
function HostedRow({ children, height }: FormHostedProps) {
  return (
    <RNHostView matchContents={{ vertical: true }}>
      <View style={{ height, width: "100%", overflow: "hidden", borderRadius: 12 }}>{children}</View>
    </RNHostView>
  )
}

/**
 * react native view in a form row, sized to its content
 */
function ViewRow({ style, ...props }: FormViewProps) {
  return (
    <RNHostView matchContents={{ vertical: true }}>
      <View {...props} style={[{ width: "100%" }, style]} />
    </RNHostView>
  )
}

export const NativeForm = Object.assign(Form, {
  Sheet,
  Section,
  Row,
  Toggle: ToggleRow,
  Picker: PickerRow,
  Time: TimeRow,
  TextField: TextFieldRow,
  Button: ButtonRow,
  Hosted: HostedRow,
  View: ViewRow,
  Segmented,
  Progress: ProgressRow,
  Empty,
  Loading,
})
