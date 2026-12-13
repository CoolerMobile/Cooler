import { useEffect, useState } from "react"
import { Dimensions, Keyboard, Platform, type KeyboardEvent } from "react-native"

/**
 * how far the software keyboard covers the window
 *
 * measured against the window, so it stays zero when android resizes the
 * window for the keyboard and matches the keyboard height when it does not,
 * as with edge to edge
 *
 * @returns covered height in points
 */
export const useKeyboardOverlap = (): number => {
  const [overlap, setOverlap] = useState(0)

  useEffect(() => {
    const update = ({ endCoordinates }: KeyboardEvent) =>
      setOverlap(Math.max(0, Dimensions.get("window").height - endCoordinates.screenY))
    const hide = () => setOverlap(0)

    // ios reports frame changes ahead of the animation, android only once shown
    const subscriptions =
      Platform.OS === "ios"
        ? [
            Keyboard.addListener("keyboardWillChangeFrame", update),
            Keyboard.addListener("keyboardWillHide", hide),
          ]
        : [
            Keyboard.addListener("keyboardDidShow", update),
            Keyboard.addListener("keyboardDidHide", hide),
          ]

    return () => subscriptions.forEach((subscription) => subscription.remove())
  }, [])

  return overlap
}
