import {
  eventTypeLabel,
  notificationDate,
  notificationPayload,
  notificationSeverity,
} from "@/lib/notifications/presentation"
import type { StoredNotification } from "@/lib/storage/notifications"
import { describe, expect, test } from "bun:test"

const notification = (overrides: Partial<StoredNotification> = {}): StoredNotification => ({
  id: 1,
  savedAt: "2026-12-01T10:00:00.000Z",
  title: "Notification",
  body: "Something happened",
  source: "webhook",
  delivery: "received",
  ...overrides,
})

describe("notificationSeverity", () => {
  test("prefers the stored severity", () => {
    expect(
      notificationSeverity(notification({ title: "Deployment failed", data: { severity: "success" } }))
    ).toBe("success")
  })

  test("maps a stored deployment status", () => {
    expect(notificationSeverity(notification({ data: { status: "failed" } }))).toBe("error")
    expect(notificationSeverity(notification({ data: { status: "cancelled" } }))).toBe("warning")
  })

  test("infers older entries from their wording", () => {
    expect(notificationSeverity(notification({ title: "Backup failed" }))).toBe("error")
    expect(notificationSeverity(notification({ title: "Container exited" }))).toBe("warning")
    expect(notificationSeverity(notification({ title: "storefront deployed" }))).toBe("success")
    expect(
      notificationSeverity(notification({ body: "The deployment finished with status: cancelled." }))
    ).toBe("warning")
  })

  test("falls back to info", () => {
    expect(notificationSeverity(notification({ title: "New Coolify event", body: "Open Cooler" }))).toBe(
      "info"
    )
  })

  test("ignores an unknown stored severity", () => {
    expect(notificationSeverity(notification({ title: "Backup failed", data: { severity: "loud" } }))).toBe(
      "error"
    )
  })
})

describe("notificationDate", () => {
  test("prefers the delivery time", () => {
    expect(notificationDate(notification({ deliveredAt: "2026-12-02T10:00:00.000Z" }))?.toISOString()).toBe(
      "2026-12-02T10:00:00.000Z"
    )
  })

  test("returns null for an unparseable date", () => {
    expect(notificationDate(notification({ savedAt: "nope" }))).toBeNull()
  })
})

describe("eventTypeLabel", () => {
  test("turns an event type into words", () => {
    expect(eventTypeLabel("coolify.deployment_failed")).toBe("Deployment Failed")
    expect(eventTypeLabel("status_changed")).toBe("Status Changed")
  })
})

describe("notificationPayload", () => {
  test("drops internal and empty keys and stringifies values", () => {
    expect(
      notificationPayload(
        notification({
          data: { __coolerNotificationId: 4, presented: true, empty: null, name: "api", meta: { a: 1 } },
        })
      )
    ).toEqual([
      { key: "name", value: "api" },
      { key: "meta", value: '{"a":1}' },
    ])
  })
})
