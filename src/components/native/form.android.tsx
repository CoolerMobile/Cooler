import { useAppLocked } from "@/components/custom/app-lock"
import { useAppTheme } from "@/components/custom/theme"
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
  FormRowAction,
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
import * as Clipboard from "expo-clipboard"
import {
  Box,
  CircularProgressIndicator,
  Column,
  DropdownMenu,
  DropdownMenuItem,
  Icon,
  IconButton,
  LazyColumn,
  LinearProgressIndicator,
  ListItem,
  ModalBottomSheet,
  type ModalBottomSheetRef,
  PullToRefreshBox,
  Row as ComposeRow,
  SegmentedButton,
  SingleChoiceSegmentedButtonRow,
  Switch,
  Text,
  TimePickerDialog,
  useMaterialColors,
} from "@expo/ui/jetpack-compose"
import {
  alpha,
  background,
  clickable,
  clip,
  fillMaxSize,
  fillMaxWidth,
  padding,
  Shapes,
  verticalScroll,
} from "@expo/ui/jetpack-compose/modifiers"
import { BACKGROUND } from "@/lib/theme"
import {
  Children,
  cloneElement,
  Fragment,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import { View, type ImageSourcePropType } from "react-native"

export type * from "@/components/native/form.types"

type Position = "only" | "leading" | "middle" | "trailing"

const FULL_RADIUS = 20
const SMALL_RADIUS = 4

const source = (icon: NativeIconName) => nativeIcon(icon) as ImageSourcePropType

/**
 * corner radii for a row, given its place in the section
 *
 * @param position row position
 *
 * @returns {object} radii
 */
const cornerRadii = (position: Position) => {
  const top = position === "only" || position === "leading" ? FULL_RADIUS : SMALL_RADIUS
  const bottom = position === "only" || position === "trailing" ? FULL_RADIUS : SMALL_RADIUS
  return { topStart: top, topEnd: top, bottomStart: bottom, bottomEnd: bottom }
}

/**
 * whether a node is plain text
 *
 * @param node node to check
 *
 * @returns {boolean} plain text
 */
const isText = (node: ReactNode): node is string | number =>
  typeof node === "string" || typeof node === "number"

const positionOf = (index: number, total: number): Position =>
  total === 1 ? "only" : index === 0 ? "leading" : index === total - 1 ? "trailing" : "middle"

/**
 * native grouped form, a material 3 settings style lazy column
 */
function Form({ children, onRefresh }: FormProps) {
  return (
    <NativeHost style={{ flex: 1 }}>
      <FormContent onRefresh={onRefresh}>{children}</FormContent>
    </NativeHost>
  )
}

/**
 * form body, on the app background so it lines up with the stack header
 */
function FormContent({ children, onRefresh }: FormProps) {
  const { colorScheme } = useAppTheme()
  const [refreshing, setRefreshing] = useState(false)

  const list = (
    <LazyColumn
      verticalArrangement={{ spacedBy: 24 }}
      contentPadding={{ start: 16, end: 16, top: 16, bottom: 16 }}
      modifiers={[fillMaxSize(), background(BACKGROUND[colorScheme])]}>
      {children}
    </LazyColumn>
  )

  if (!onRefresh) return list

  return (
    <PullToRefreshBox
      isRefreshing={refreshing}
      onRefresh={() => {
        setRefreshing(true)
        void onRefresh().finally(() => setRefreshing(false))
      }}
      modifiers={[fillMaxSize()]}>
      {list}
    </PullToRefreshBox>
  )
}

/**
 * material modal bottom sheet with a form as its content
 *
 * stays mounted until the hide animation finishes, and reopening during
 * that animation presents a fresh sheet
 *
 * sheets are drawn above the app lock cover, so they hide while the app
 * is locked and come back once it unlocks
 */
function Sheet({ children, open, onDismiss, title }: FormSheetProps) {
  const colors = useMaterialColors()
  const locked = useAppLocked()
  const visible = open && !locked
  const sheetRef = useRef<ModalBottomSheetRef>(null)
  const [mounted, setMounted] = useState(visible)
  const [instance, setInstance] = useState(0)
  const hiding = useRef(false)

  useEffect(() => {
    if (visible) {
      // a sheet still animating out cannot present again, so swap in a fresh one
      if (hiding.current) {
        hiding.current = false
        setInstance((current) => current + 1)
      }
      setMounted(true)
      return
    }

    const sheet = sheetRef.current
    if (!sheet) return

    hiding.current = true
    let cancelled = false
    void sheet.hide().then(() => {
      if (cancelled) return
      hiding.current = false
      setMounted(false)
    })
    return () => {
      cancelled = true
    }
  }, [visible])

  if (!mounted) return null

  return (
    <NativeHost style={{ position: "absolute" }} pointerEvents="none">
      <ModalBottomSheet
        key={instance}
        ref={sheetRef}
        onDismissRequest={() => {
          // hiding for the lock is not a dismissal, the sheet stays open underneath
          if (!locked) onDismiss()
        }}
        showDragHandle
        skipPartiallyExpanded>
        <Column
          verticalArrangement={{ spacedBy: 24 }}
          modifiers={[fillMaxWidth(), verticalScroll(), padding(16, 0, 16, 24)]}>
          {/* headline lines up with the 24dp sheet inset, like material sheets */}
          {title ? (
            <Column modifiers={[padding(8, 0, 8, 0)]}>
              <Text color={colors.onSurface} style={{ typography: "titleLarge" }}>
                {title}
              </Text>
            </Column>
          ) : null}
          {children}
        </Column>
      </ModalBottomSheet>
    </NativeHost>
  )
}

/**
 * section rows, with fragments unwrapped so each row is clipped on its own
 *
 * rows inside a fragment are rekeyed under the fragment key so rows from
 * different fragments never share a key
 *
 * @param children section children
 * @param prefix enclosing fragment keys
 *
 * @returns {ReactElement[]} rows
 */
const flattenRows = (children: ReactNode, prefix = ""): ReactElement[] =>
  Children.toArray(children).flatMap((child) => {
    if (!isValidElement(child)) return []
    const key = `${prefix}${child.key ?? ""}`

    return child.type === Fragment
      ? flattenRows((child.props as { children?: ReactNode }).children, `${key}/`)
      : [prefix ? cloneElement(child, { key }) : child]
  })

/**
 * form section, rows are clipped into a connected group
 */
function Section({ children, title, footer }: FormSectionProps) {
  const colors = useMaterialColors()
  const rows = flattenRows(children)

  return (
    <Column verticalArrangement={{ spacedBy: 4 }} modifiers={[fillMaxWidth()]}>
      {title ? (
        <Column modifiers={[padding(16, 0, 16, 8)]}>
          <Text color={colors.primary} style={{ typography: "titleSmall" }}>
            {title}
          </Text>
        </Column>
      ) : null}
      {rows.length > 0 ? (
        <Column verticalArrangement={{ spacedBy: 2 }} modifiers={[fillMaxWidth()]}>
          {rows.map((row, index) => (
            <Box
              key={row.key ?? index}
              modifiers={[
                fillMaxWidth(),
                clip(Shapes.RoundedCorner(cornerRadii(positionOf(index, rows.length)))),
              ]}>
              {row}
            </Box>
          ))}
        </Column>
      ) : null}
      {footer ? (
        <Column modifiers={[padding(16, 4, 16, 0)]}>
          <Text color={colors.onSurfaceVariant} style={{ typography: "bodySmall" }}>
            {footer}
          </Text>
        </Column>
      ) : null}
    </Column>
  )
}

/**
 * shared list item shell for every row type
 */
function RowShell({
  icon,
  iconColor,
  title,
  subtitle,
  subtitleLines,
  disabled,
  onPress,
  titleColor,
  trailing,
  children,
}: Omit<FormRowProps, "value" | "valueColor" | "chevron"> & { titleColor?: string; trailing?: ReactNode }) {
  const colors = useMaterialColors()
  // only plain text fits in a compose text, anything else is rendered as is
  const subtitleText = !subtitle ? null : isText(subtitle) ? (
    <Text maxLines={subtitleLines} overflow={subtitleLines ? "ellipsis" : undefined}>
      {subtitle}
    </Text>
  ) : (
    subtitle
  )

  return (
    <ListItem
      colors={{ containerColor: colors.surfaceContainer }}
      modifiers={[
        fillMaxWidth(),
        ...(onPress && !disabled ? [clickable(onPress)] : []),
        ...(disabled ? [alpha(0.38)] : []),
      ]}>
      <ListItem.HeadlineContent>
        <Text color={titleColor}>{title}</Text>
      </ListItem.HeadlineContent>
      {children ? (
        // inner content sits under the subtitle, like the progress row bar
        <ListItem.SupportingContent>
          <Column verticalArrangement={{ spacedBy: 8 }} modifiers={[fillMaxWidth()]}>
            {subtitleText}
            <Column verticalArrangement={{ spacedBy: 8 }} modifiers={[fillMaxWidth(), padding(0, 4, 0, 0)]}>
              {children}
            </Column>
          </Column>
        </ListItem.SupportingContent>
      ) : subtitleText ? (
        <ListItem.SupportingContent>{subtitleText}</ListItem.SupportingContent>
      ) : null}
      {icon ? (
        <ListItem.LeadingContent>
          <Icon source={source(icon)} size={24} tint={iconColor ?? colors.primary} />
        </ListItem.LeadingContent>
      ) : null}
      {trailing ? <ListItem.TrailingContent>{trailing}</ListItem.TrailingContent> : null}
    </ListItem>
  )
}

/**
 * tappable or static row, with an optional trailing value
 *
 * android rows skip the ios disclosure chevron and show actions as icon buttons
 */
function Row({
  value,
  valueColor,
  trailingIcon,
  actions: rowActions,
  chevron: _chevron,
  copyable,
  ...props
}: FormRowProps) {
  const colors = useMaterialColors()
  // compose text cannot be selected, so copyable subtitles get a copy button
  const subtitle = props.subtitle
  const actions: FormRowAction[] | undefined =
    copyable && subtitle && isText(subtitle)
      ? [
          ...(rowActions ?? []),
          {
            title: `Copy ${props.title}`,
            icon: "copy",
            onPress: () => {
              // only copy if string
              if (typeof subtitle === "string") {
                Clipboard.setStringAsync(String(subtitle))
              }
            },
          },
        ]
      : rowActions
  const hasActions = Boolean(actions?.length)

  return (
    <RowShell
      {...props}
      trailing={
        value !== undefined || trailingIcon || hasActions ? (
          <ComposeRow verticalAlignment="center" horizontalArrangement={{ spacedBy: 8 }}>
            {value !== undefined ? (
              <Text color={valueColor ?? colors.onSurfaceVariant} style={{ typography: "titleMedium" }}>
                {String(value)}
              </Text>
            ) : null}
            {trailingIcon ? (
              <Icon source={source(trailingIcon)} size={18} tint={colors.onSurfaceVariant} />
            ) : null}
            {actions?.map((action) => (
              <IconButton key={action.title} onClick={action.onPress}>
                <Icon
                  source={source(action.icon)}
                  size={24}
                  tint={action.role === "destructive" ? colors.error : colors.onSurfaceVariant}
                  contentDescription={action.title}
                />
              </IconButton>
            ))}
          </ComposeRow>
        ) : undefined
      }
    />
  )
}

/**
 * row with a trailing switch, the whole row toggles it
 */
function ToggleRow({ value, onValueChange, disabled, ...props }: FormToggleProps) {
  return (
    <RowShell
      {...props}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      trailing={<Switch value={value} enabled={!disabled} onCheckedChange={onValueChange} />}
    />
  )
}

/**
 * row that opens a dropdown of options, showing the current one
 */
function PickerRow<T extends string>({
  value,
  options,
  onValueChange,
  disabled,
  ...props
}: FormPickerProps<T>) {
  const [expanded, setExpanded] = useState(false)
  const selected = options.find((option) => option.value === value)

  return (
    <DropdownMenu expanded={expanded} onDismissRequest={() => setExpanded(false)}>
      <DropdownMenu.Trigger>
        <Row
          {...props}
          disabled={disabled}
          subtitle={selected?.label ?? props.subtitle}
          onPress={() => setExpanded(true)}
        />
      </DropdownMenu.Trigger>
      <DropdownMenu.Items>
        {options.map((option) => (
          <DropdownMenuItem
            key={option.value}
            onClick={() => {
              setExpanded(false)
              if (option.value !== value) onValueChange(option.value)
            }}>
            <DropdownMenuItem.Text>
              <Text style={{ fontWeight: option.value === value ? "bold" : "normal" }}>{option.label}</Text>
            </DropdownMenuItem.Text>
          </DropdownMenuItem>
        ))}
      </DropdownMenu.Items>
    </DropdownMenu>
  )
}

/**
 * row that opens the material time picker dialog
 */
function TimeRow({ value, onValueChange, ...props }: FormTimeProps) {
  const [open, setOpen] = useState(false)

  return (
    <>
      <Row
        {...props}
        value={value.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <TimePickerDialog
          initialDate={value.toISOString()}
          onDateSelected={(date) => {
            setOpen(false)
            onValueChange(date)
          }}
          onDismissRequest={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}

/**
 * material segmented buttons, outside of any section
 */
function Segmented<T extends string>({ value, options, onValueChange }: FormSegmentedProps<T>) {
  return (
    <SingleChoiceSegmentedButtonRow modifiers={[fillMaxWidth()]}>
      {options.map((option) => (
        <SegmentedButton
          key={option.value}
          selected={option.value === value}
          onClick={() => onValueChange(option.value)}>
          <SegmentedButton.Label>
            <Text>{option.label}</Text>
          </SegmentedButton.Label>
        </SegmentedButton>
      ))}
    </SingleChoiceSegmentedButtonRow>
  )
}

/**
 * row with a linear progress bar
 */
function ProgressRow({ title, subtitle, value, label }: FormProgressProps) {
  const colors = useMaterialColors()

  return (
    <ListItem colors={{ containerColor: colors.surfaceContainer }} modifiers={[fillMaxWidth()]}>
      <ListItem.HeadlineContent>
        <Text>{title}</Text>
      </ListItem.HeadlineContent>
      <ListItem.SupportingContent>
        <Column verticalArrangement={{ spacedBy: 8 }} modifiers={[fillMaxWidth(), padding(0, 8, 0, 0)]}>
          <LinearProgressIndicator progress={Math.min(Math.max(value, 0), 1)} modifiers={[fillMaxWidth()]} />
          {subtitle ? <Text>{subtitle}</Text> : null}
        </Column>
      </ListItem.SupportingContent>
      {label ? (
        <ListItem.TrailingContent>
          <Text color={colors.onSurfaceVariant} style={{ typography: "titleMedium" }}>
            {label}
          </Text>
        </ListItem.TrailingContent>
      ) : null}
    </ListItem>
  )
}

/**
 * centered empty state
 */
function Empty({ icon, title, description }: FormEmptyProps) {
  const colors = useMaterialColors()

  return (
    <Column
      horizontalAlignment="center"
      verticalArrangement={{ spacedBy: 8 }}
      modifiers={[fillMaxWidth(), padding(32, 48, 32, 48)]}>
      <Icon source={source(icon)} size={48} tint={colors.onSurfaceVariant} />
      <Text color={colors.onSurface} style={{ typography: "titleMedium", textAlign: "center" }}>
        {title}
      </Text>
      {description ? (
        <Text color={colors.onSurfaceVariant} style={{ typography: "bodyMedium", textAlign: "center" }}>
          {description}
        </Text>
      ) : null}
    </Column>
  )
}

/**
 * centered loading state
 */
function Loading({ title }: FormLoadingProps) {
  const colors = useMaterialColors()

  return (
    <Column
      horizontalAlignment="center"
      verticalArrangement={{ spacedBy: 12 }}
      modifiers={[fillMaxWidth(), padding(32, 48, 32, 48)]}>
      <CircularProgressIndicator />
      <Text color={colors.onSurfaceVariant} style={{ typography: "bodyMedium" }}>
        {title}
      </Text>
    </Column>
  )
}

/**
 * inline text field row
 */
function TextFieldRow({ secure, onSubmit, ...props }: FormTextFieldProps) {
  const colors = useMaterialColors()

  return (
    <ListItem colors={{ containerColor: colors.surfaceContainer }} modifiers={[fillMaxWidth()]}>
      <ListItem.HeadlineContent>
        <TextInput
          {...props}
          secureTextEntry={secure}
          onSubmitEditing={onSubmit}
          textStyle={{ color: colors.onSurface, fontSize: 16 }}
          placeholderTextColor={colors.onSurfaceVariant}
          cursorColor={colors.primary}
          modifiers={[fillMaxWidth()]}
        />
      </ListItem.HeadlineContent>
    </ListItem>
  )
}

/**
 * tinted action row
 */
function ButtonRow({ icon, title, onPress, role = "default", disabled }: FormButtonProps) {
  const colors = useMaterialColors()
  const tint = role === "destructive" ? colors.error : colors.primary

  return (
    <RowShell
      icon={icon}
      iconColor={tint}
      title={title}
      titleColor={tint}
      onPress={onPress}
      disabled={disabled}
    />
  )
}

/**
 * react native content hosted in a form row
 */
function HostedRow({ children, height }: FormHostedProps) {
  const colors = useMaterialColors()

  return (
    <Box modifiers={[fillMaxWidth(), background(colors.surfaceContainer), padding(16, 12, 16, 12)]}>
      <RNHostView matchContents={{ vertical: true }}>
        <View style={{ height, width: "100%", overflow: "hidden", borderRadius: 12 }}>{children}</View>
      </RNHostView>
    </Box>
  )
}

/**
 * react native view in a form row, sized to its content
 */
function ViewRow({ style, ...props }: FormViewProps) {
  const colors = useMaterialColors()

  return (
    <Box modifiers={[fillMaxWidth(), background(colors.surfaceContainer), padding(16, 12, 16, 12)]}>
      <RNHostView matchContents={{ vertical: true }}>
        <View {...props} style={[{ width: "100%" }, style]} />
      </RNHostView>
    </Box>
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
