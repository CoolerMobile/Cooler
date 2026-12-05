import type { BridgeEventSeverity } from "@/lib/cooler-cloud/bridge"
import type { StoredNotification } from "@/lib/storage/notifications"

const SEVERITIES: BridgeEventSeverity[] = ["info", "success", "warning", "error"]

/** data keys used internally, never shown to the user */
const INTERNAL_KEYS = new Set(["__coolerNotificationId", "presented"])

const ERROR_PATTERN = /\b(fail(ed|ure)?|error|unreachable|crash(ed)?|down)\b/i
const WARNING_PATTERN = /\b(warn(ing)?|exited|stopped|restart(ed|s)?|unhealthy|cancell?ed|high|limit)\b/i
const SUCCESS_PATTERN = /\b(succe(ss|eded|ssfully)|deployed|recovered|healthy|live|finished|completed)\b/i

export const SEVERITY_LABELS: Record<BridgeEventSeverity, string> = {
  info: "Info",
  success: "Success",
  warning: "Warning",
  error: "Failure",
}

export const SOURCE_LABELS: Record<StoredNotification["source"], string> = {
  local: "Local",
  webhook: "Remote",
}

export const DELIVERY_LABELS: Record<StoredNotification["delivery"], string> = {
  received: "Delivered",
  generated: "Scheduled",
  dropped: "Silenced by Quiet Hours",
  failed: "Not Delivered",
}

/**
 * severity of a stored notification
 *
 * newer entries carry it in their data, older ones fall back to the
 * deployment status and then to the wording of the notification
 *
 * @param notification stored notification
 *
 * @returns {BridgeEventSeverity} severity
 */
export const notificationSeverity = (notification: StoredNotification): BridgeEventSeverity => {
  const data = notification.data ?? {}

  if (SEVERITIES.includes(data.severity as BridgeEventSeverity)) return data.severity as BridgeEventSeverity

  if (data.status === "success") return "success"
  if (data.status === "failed") return "error"
  if (data.status === "cancelled") return "warning"

  const text = `${notification.title ?? ""} ${notification.body ?? ""}`
  if (ERROR_PATTERN.test(text)) return "error"
  if (WARNING_PATTERN.test(text)) return "warning"
  if (SUCCESS_PATTERN.test(text)) return "success"

  return "info"
}

/**
 * when a notification happened
 *
 * @param notification stored notification
 *
 * @returns {Date | null} delivery or save date, null when unparseable
 */
export const notificationDate = (notification: StoredNotification) => {
  const date = new Date(notification.deliveredAt ?? notification.savedAt)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * readable event type, such as "Deployment Failed" for "coolify.deployment_failed"
 *
 * @param type raw event type
 *
 * @returns {string} label
 */
export const eventTypeLabel = (type: string) =>
  type
    .replace(/^coolify\./, "")
    .split(/[._\s-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")

/**
 * payload entries worth showing, with values as strings
 *
 * @param notification stored notification
 *
 * @returns {{ key: string, value: string }[]} entries
 */
export const notificationPayload = (notification: StoredNotification) =>
  Object.entries(notification.data ?? {})
    .filter(([key, value]) => !INTERNAL_KEYS.has(key) && value !== null && value !== undefined)
    .map(([key, value]) => ({
      key,
      value: typeof value === "string" ? value : (JSON.stringify(value) ?? String(value)),
    }))
