import { arrowKey, TERMINAL_KEYS, type TerminalArrow } from "@/lib/ssh/terminal"
import { useEffect, useRef, useState } from "react"
import { Platform, Pressable, StyleSheet, Text, useColorScheme, View } from "react-native"

const MONOSPACE = Platform.select({ ios: "Menlo", default: "monospace" })

// held arrows repeat like a hardware keyboard
const REPEAT_DELAY_MS = 400
const REPEAT_INTERVAL_MS = 80

// a release that never arrives must not repeat forever
const REPEAT_LIMIT_MS = 10_000

export type Modifier = "ctrl" | "alt"

type KeyBarProps = {
  /** active sticky modifiers, they apply to the next key */
  modifiers: Record<Modifier, boolean>
  onToggleModifier: (modifier: Modifier) => void
  /** called with the bytes a key sends */
  onKey: (data: string) => void
  /** arrow keys follow the terminal's cursor key mode, read when a key is pressed */
  applicationCursorKeys: () => boolean
  keyboardVisible: boolean
  onToggleKeyboard: () => void
  /** shown instead of input keys while no shell is open */
  onReconnect?: () => void
}

/** keycap colors that stay visible on either background */
const useKeyColors = () => {
  const dark = useColorScheme() === "dark"
  return {
    key: dark ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.08)",
    active: dark ? "#F8FAFC" : "#0F172A",
    label: dark ? "#F8FAFC" : "#0F172A",
    activeLabel: dark ? "#0F172A" : "#F8FAFC",
  }
}

/**
 * one keycap
 *
 * @param label key label
 * @param onPress called on tap, or repeatedly while held with `repeat`
 * @param active highlights sticky modifiers
 */
function Key({
  label,
  accessibilityLabel,
  onPress,
  repeat = false,
  active = false,
  grow = false,
  joined,
}: {
  label: string
  accessibilityLabel?: string
  onPress: () => void
  repeat?: boolean
  active?: boolean
  grow?: boolean
  /** squares the corners shared with neighbors in a cluster */
  joined?: "start" | "middle" | "end"
}) {
  const colors = useKeyColors()
  // tracked by hand, a style function on pressable is dropped by the nativewind jsx transform
  const [pressed, setPressed] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const heldRef = useRef(false)

  const stopRepeat = () => {
    heldRef.current = false
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
  }

  /**
   * repeat while held, one step at a time
   *
   * each step is scheduled only after the previous one ran, so a busy js
   * thread delays repeats instead of queueing a burst that keeps going after
   * the finger lifts
   */
  const startRepeat = () => {
    stopRepeat()
    heldRef.current = true
    const startedAt = Date.now()
    const step = () => {
      if (!heldRef.current || Date.now() - startedAt > REPEAT_LIMIT_MS)
        return stopRepeat()
      onPress()
      timerRef.current = setTimeout(step, REPEAT_INTERVAL_MS)
    }
    onPress()
    timerRef.current = setTimeout(step, REPEAT_DELAY_MS)
  }

  useEffect(() => stopRepeat, [])

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected: active }}
      onPress={repeat ? undefined : onPress}
      onPressIn={() => {
        setPressed(true)
        if (repeat) startRepeat()
      }}
      onPressOut={() => {
        setPressed(false)
        stopRepeat()
      }}
      style={[
        styles.key,
        grow && styles.grow,
        joined && styles.joined,
        (joined === "start" || joined === "middle") && styles.joinedEnd,
        (joined === "end" || joined === "middle") && styles.joinedStart,
        {
          backgroundColor: active ? colors.active : colors.key,
          opacity: pressed ? 0.55 : 1,
        },
      ]}>
      <Text style={[styles.label, { color: active ? colors.activeLabel : colors.label }]}>
        {label}
      </Text>
    </Pressable>
  )
}

/**
 * the keys a phone keyboard lacks, kept above the keyboard
 *
 * only the most used keys live here, the rest are in the tools menu. ctrl
 * is sticky and applies to the next key, typed or tapped
 */
export function KeyBar({
  modifiers,
  onToggleModifier,
  onKey,
  applicationCursorKeys,
  keyboardVisible,
  onToggleKeyboard,
  onReconnect,
}: KeyBarProps) {
  const arrow = (direction: TerminalArrow) => () =>
    onKey(arrowKey(direction, applicationCursorKeys()))

  return (
    <View style={styles.bar}>
      {onReconnect ? (
        <Key label="Reconnect" grow onPress={onReconnect} />
      ) : (
        <>
          <Key label="esc" onPress={() => onKey(TERMINAL_KEYS.escape)} />
          <Key label="tab" onPress={() => onKey(TERMINAL_KEYS.tab)} />
          <Key
            label="ctrl"
            active={modifiers.ctrl}
            onPress={() => onToggleModifier("ctrl")}
          />
          <Key label="^C" accessibilityLabel="Control C" onPress={() => onKey("\x03")} />
          <View style={styles.cluster}>
            <Key
              label="←"
              accessibilityLabel="Left"
              repeat
              joined="start"
              onPress={arrow("left")}
            />
            <Key
              label="↑"
              accessibilityLabel="Up"
              repeat
              joined="middle"
              onPress={arrow("up")}
            />
            <Key
              label="↓"
              accessibilityLabel="Down"
              repeat
              joined="middle"
              onPress={arrow("down")}
            />
            <Key
              label="→"
              accessibilityLabel="Right"
              repeat
              joined="end"
              onPress={arrow("right")}
            />
          </View>
        </>
      )}
      <Key
        label={keyboardVisible ? "⌄" : "⌨"}
        accessibilityLabel={keyboardVisible ? "Hide Keyboard" : "Show Keyboard"}
        onPress={onToggleKeyboard}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  // the arrows take the space left over, so the bar fits narrow phones
  cluster: {
    flex: 1,
    flexDirection: "row",
    gap: 1,
  },
  key: {
    minWidth: 38,
    height: 40,
    paddingHorizontal: 8,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  grow: {
    flex: 1,
  },
  joined: {
    flex: 1,
    minWidth: 28,
    paddingHorizontal: 0,
  },
  joinedStart: {
    borderTopLeftRadius: 4,
    borderBottomLeftRadius: 4,
  },
  joinedEnd: {
    borderTopRightRadius: 4,
    borderBottomRightRadius: 4,
  },
  label: {
    fontFamily: MONOSPACE,
    fontSize: 14,
    fontWeight: "600",
  },
})
