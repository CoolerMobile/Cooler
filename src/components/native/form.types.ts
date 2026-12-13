import type { NativeIconName } from "@/components/native/icons"
import type { ReactElement, ReactNode } from "react"
import type { ViewProps } from "react-native"

export type FormProps = {
  children?: ReactNode
  /** pull to refresh handler, the returned promise drives the indicator */
  onRefresh?: () => Promise<void>
}

/**
 * native sheet holding a form, presented by swiftui or compose so the form
 * never sits inside react native content
 */
export type FormSheetProps = {
  children?: ReactNode
  open: boolean
  onDismiss: () => void
  /** sheet title, an inline navigation title on ios and a headline on android */
  title?: string
  /** sheet height as a fraction of the screen, ios only, android sizes to content */
  fraction?: number
}

export type FormSectionProps = {
  children?: ReactNode
  title?: string
  footer?: string
}

type RowBase = {
  icon?: NativeIconName
  /** overrides the accent tint of the icon */
  iconColor?: string
  title?: string
  subtitle?: ReactNode
  disabled?: boolean
}

/**
 * secondary row action, a swipe action on ios and a trailing icon button on android
 */
export type FormRowAction = {
  title?: string
  icon: NativeIconName
  role?: "default" | "destructive"
  onPress: () => void
}

export type FormRowProps = RowBase & {
  actions?: FormRowAction[]
  /** secondary trailing text, such as a count */
  value?: string | number
  /** colors the trailing value */
  valueColor?: string
  /** small secondary icon after the value */
  trailingIcon?: NativeIconName
  onPress?: () => void
  /** disclosure indicator, ios only, defaults to true when pressable */
  chevron?: boolean
  /** max lines for the subtitle */
  subtitleLines?: number
  /** lets the subtitle be copied, text selection on ios and a copy button on android */
  copyable?: boolean
  /** native content below the title and subtitle, such as a usage bar */
  children?: ReactNode
}

export type FormToggleProps = RowBase & {
  value: boolean
  onValueChange: (value: boolean) => void
}

export type FormPickerOption<T extends string> = { label: string; value: T }

export type FormPickerProps<T extends string> = RowBase & {
  value: T
  options: FormPickerOption<T>[]
  onValueChange: (value: T) => void
}

export type FormTimeProps = RowBase & {
  value: Date
  onValueChange: (value: Date) => void
}

/**
 * segmented control, placed directly in the form rather than in a section
 */
export type FormSegmentedProps<T extends string> = {
  value: T
  options: FormPickerOption<T>[]
  onValueChange: (value: T) => void
}

export type FormProgressProps = {
  title: string
  subtitle?: string
  /** progress from 0 to 1 */
  value: number
  /** trailing text, such as a percentage */
  label?: string
}

/**
 * empty state, placed directly in the form rather than in a section
 */
export type FormEmptyProps = {
  icon: NativeIconName
  title: string
  description?: string
}

/**
 * loading state, placed directly in the form rather than in a section
 */
export type FormLoadingProps = {
  title: string
}

/**
 * inline text field row, uncontrolled so typing stays native
 */
export type FormTextFieldProps = {
  placeholder?: string
  defaultValue?: string
  onChangeText: (text: string) => void
  onSubmit?: (text: string) => void
  autoCapitalize?: "none" | "sentences" | "words" | "characters"
  autoCorrect?: boolean
  secure?: boolean
  keyboardType?: "default" | "url" | "email-address"
  returnKeyType?: "done" | "next" | "go"
}

export type FormButtonProps = {
  icon?: NativeIconName
  title: string
  onPress: () => void
  role?: "default" | "destructive"
  disabled?: boolean
}

/**
 * react native content hosted in a form row, for views with no native
 * counterpart such as a camera preview
 */
export type FormHostedProps = {
  children: ReactElement
  /** row content height */
  height: number
}

/**
 * react native view in a form row, sized to its content and styled with
 * className like any other view
 */
export type FormViewProps = ViewProps
