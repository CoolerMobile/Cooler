import type { BridgeEventSeverity } from "@/lib/cooler-cloud/bridge"
import type { StoredNotification } from "@/lib/storage/notifications"
import type { Resource } from "@/lib/types/coolify"
import type { Deployment } from "@/lib/types/deployment"

const SEVERITIES: BridgeEventSeverity[] = ["info", "success", "warning", "error"]

/** data keys used internally, never shown to the user */
const INTERNAL_KEYS = new Set(["__coolerNotificationId", "presented"])

const ERROR_PATTERN = /\b(fail(ed|ure)?|error|unreachable|crash(ed)?|down)\b/i
const WARNING_PATTERN = /\b(warn(ing)?|exited|stopped|restart(ed|s)?|unhealthy|cancell?ed|high|limit)\b/i
const SUCCESS_PATTERN = /\b(succe(ss|eded|ssfully)|deployed|recovered|healthy|live|finished|completed)\b/i

/** stand-ins shown while sensitive values are hidden */
export const HIDDEN_TITLE = "Hidden Notification"
export { HIDDEN_VALUE } from "@/lib/privacy"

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
export const notificationSeverity = (
  notification: Pick<StoredNotification, "data" | "title" | "body">
): BridgeEventSeverity => {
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
 * order notifications by the time each row shows, with the id as a tie-breaker
 *
 * undated entries always sit at the end
 *
 * @param order newest or oldest first
 *
 * @returns {(a: StoredNotification, b: StoredNotification) => number} comparator
 */
export const compareByDisplayTime =
  (order: "ascending" | "descending") => (a: StoredNotification, b: StoredNotification) => {
    const aTime = notificationDate(a)?.getTime()
    const bTime = notificationDate(b)?.getTime()

    if (aTime === undefined || bTime === undefined) {
      if (aTime !== bTime) return aTime === undefined ? 1 : -1
    } else if (aTime !== bTime) {
      return order === "ascending" ? aTime - bTime : bTime - aTime
    }

    return order === "ascending" ? a.id - b.id : b.id - a.id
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

const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined)

/**
 * deployment a notification refers to
 *
 * a scoped deployment id is matched exclusively, a bare uuid only links
 * when it identifies a single deployment on the notification's connection
 *
 * @param data notification data
 * @param deployments known deployments
 *
 * @returns {Deployment | undefined} deployment, undefined when it cannot be established
 */
export const findRelatedDeployment = (data: Record<string, unknown>, deployments: Deployment[]) => {
  const deploymentId = text(data.deploymentId)
  if (deploymentId) return deployments.find((deployment) => deployment.id === deploymentId)

  const deploymentUuid = text(data.deploymentUuid)
  if (!deploymentUuid) return undefined

  const connectionId = text(data.connectionId)
  const matches = deployments.filter(
    (deployment) =>
      deployment.uuid === deploymentUuid && (!connectionId || deployment.connectionId === connectionId)
  )
  return matches.length === 1 ? matches[0] : undefined
}

/**
 * resource a notification refers to
 *
 * only links when the uuid identifies a single resource on the
 * notification's connection
 *
 * @param data notification data
 * @param resources known resources
 *
 * @returns {Resource | undefined} resource, undefined when it cannot be established
 */
export const findRelatedResource = (data: Record<string, unknown>, resources: Resource[]) => {
  const resourceUuid = text(data.resourceUuid)
  if (!resourceUuid) return undefined

  const connectionId = text(data.connectionId)
  const matches = resources.filter(
    (resource) => resource.uuid === resourceUuid && (!connectionId || resource.connectionId === connectionId)
  )
  return matches.length === 1 ? matches[0] : undefined
}
