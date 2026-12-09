import { useAppTheme } from "@/components/custom/theme"
import { useFlipPrivacy } from "@/lib/hooks/security/flip-privacy"
import { onForegroundNotification, type ForegroundNotification } from "@/lib/notifications/foreground"
import { HIDDEN_TITLE, HIDDEN_VALUE, notificationSeverity } from "@/lib/notifications/presentation"
import { router } from "expo-router"
import { useEffect, useRef } from "react"
import { toast, Toaster } from "sonner-native"

/**
 * show a foreground notification as a toast
 *
 * @param notification received notification
 * @param hidden whether sensitive values are hidden
 */
const showNotificationToast = (notification: ForegroundNotification, hidden: boolean) => {
  const severity = notificationSeverity({
    title: notification.title,
    body: notification.body,
    data: notification.data,
  })
  const title = hidden ? HIDDEN_TITLE : (notification.title ?? "New Notification")
  const description = hidden ? HIDDEN_VALUE : notification.body

  // tapping opens the archived notification
  const { id } = notification
  const onPress =
    id === undefined
      ? undefined
      : () => {
          toast.dismiss(toastId)
          router.push({ pathname: "/(screens)/notifications/[id]", params: { id: String(id) } })
        }

  const options = { description, onPress }
  const toastId =
    severity === "success"
      ? toast.success(title, options)
      : severity === "warning"
        ? toast.warning(title, options)
        : severity === "error"
          ? toast.error(title, options)
          : toast.info(title, options)
}

/**
 * in-app toasts for notifications received while the app is open
 *
 * has to be mounted inside the privacy provider and the router
 */
export function NotificationToaster() {
  const { colorScheme } = useAppTheme()
  const { isHidden } = useFlipPrivacy()

  // read at delivery time, without resubscribing on every flip
  const hidden = useRef(isHidden)
  useEffect(() => {
    hidden.current = isHidden
  }, [isHidden])

  useEffect(
    () => onForegroundNotification((notification) => showNotificationToast(notification, hidden.current)),
    []
  )

  return <Toaster theme={colorScheme} swipeDirections={["top", "left", "right"]} />
}
