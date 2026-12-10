import { useAppLocked } from "@/components/custom/app-lock"
import { useAppTheme } from "@/components/custom/theme"
import { useFlipPrivacy } from "@/lib/hooks/security/flip-privacy"
import { onForegroundNotification, type ForegroundNotification } from "@/lib/notifications/foreground"
import { HIDDEN_TITLE, HIDDEN_VALUE, notificationSeverity } from "@/lib/notifications/presentation"
import { router } from "expo-router"
import { useEffect, useRef } from "react"
import { toast, Toaster } from "sonner-native"

type ToastId = string | number

type ToastPrivacy = {
  // sensitive values are hidden
  hidden: boolean
  // the app lock cover is shown
  locked: boolean
}

/**
 * show a foreground notification as a toast, or update one already on screen
 *
 * @param notification received notification
 * @param privacy privacy state to render with
 * @param onClose called once the toast is gone
 * @param id existing toast to update
 *
 * @returns {ToastId} toast id
 */
const showNotificationToast = (
  notification: ForegroundNotification,
  privacy: ToastPrivacy,
  onClose: (id: ToastId) => void,
  id?: ToastId
) => {
  const masked = privacy.hidden || privacy.locked
  const severity = notificationSeverity({
    title: notification.title,
    body: notification.body,
    data: notification.data,
  })
  const title = masked ? HIDDEN_TITLE : (notification.title ?? "New Notification")
  const description = masked ? HIDDEN_VALUE : notification.body

  // tapping opens the archived notification, never from behind the cover
  const archiveId = notification.id
  const onPress =
    archiveId === undefined || privacy.locked
      ? undefined
      : () => {
          toast.dismiss(toastId)
          router.push({ pathname: "/(screens)/notifications/[id]", params: { id: String(archiveId) } })
        }

  const options = { id, description, onPress, onDismiss: onClose, onAutoClose: onClose }
  const toastId =
    severity === "success"
      ? toast.success(title, options)
      : severity === "warning"
        ? toast.warning(title, options)
        : severity === "error"
          ? toast.error(title, options)
          : toast.info(title, options)

  return toastId
}

/**
 * in-app toasts for notifications received while the app is open
 *
 * toasts sit above the app lock cover on ios, so they are masked while
 * locked or hidden, and dismissed as soon as the cover is shown
 *
 * has to be mounted inside the app lock, the privacy provider and the router
 */
export function NotificationToaster() {
  const { colorScheme } = useAppTheme()
  const { isHidden } = useFlipPrivacy()
  const locked = useAppLocked()

  // notification toasts on screen
  const active = useRef(new Map<ToastId, ForegroundNotification>())
  const forget = useRef((id: ToastId) => {
    active.current.delete(id)
  })

  // read at delivery time, without resubscribing on every change
  const privacy = useRef<ToastPrivacy>({ hidden: isHidden, locked })

  useEffect(() => {
    privacy.current = { hidden: isHidden, locked }

    // nothing may stay readable above the cover
    if (locked) {
      for (const id of active.current.keys()) toast.dismiss(id)
      active.current.clear()
      return
    }

    // toasts shown before values were hidden are masked in place
    if (isHidden) {
      for (const [id, notification] of active.current) {
        showNotificationToast(notification, privacy.current, forget.current, id)
      }
    }
  }, [isHidden, locked])

  useEffect(
    () =>
      onForegroundNotification((notification) => {
        const id = showNotificationToast(notification, privacy.current, forget.current)
        active.current.set(id, notification)
      }),
    []
  )

  return <Toaster theme={colorScheme} swipeDirections={["top", "left", "right"]} />
}
