import {
  compareByDisplayTime,
  eventTypeLabel,
  findRelatedDeployment,
  findRelatedResource,
  notificationDate,
  notificationPayload,
  notificationSeverity,
} from "@/lib/notifications/presentation"
import type { StoredNotification } from "@/lib/storage/notifications"
import type { Resource } from "@/lib/types/coolify"
import type { Deployment } from "@/lib/types/deployment"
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

describe("compareByDisplayTime", () => {
  const early = notification({ id: 2, savedAt: "2026-12-01T08:00:00.000Z" })
  const late = notification({
    id: 1,
    savedAt: "2026-12-01T07:00:00.000Z",
    deliveredAt: "2026-12-01T09:00:00.000Z",
  })
  const tie = notification({ id: 3, savedAt: "2026-12-01T08:00:00.000Z" })
  const undated = notification({ id: 4, savedAt: "nope" })

  test("orders by the displayed time rather than the id", () => {
    const ids = (order: "ascending" | "descending") =>
      [early, late, tie, undated].sort(compareByDisplayTime(order)).map(({ id }) => id)

    expect(ids("descending")).toEqual([1, 3, 2, 4])
    expect(ids("ascending")).toEqual([2, 3, 1, 4])
  })
})

describe("findRelatedDeployment", () => {
  const deployment = (id: string, connectionId: string) =>
    ({ id: `${connectionId}:${id}`, uuid: id, connectionId }) as Deployment
  const deployments = [deployment("u1", "a"), deployment("u1", "b"), deployment("u2", "a")]

  test("matches a scoped id exclusively", () => {
    expect(findRelatedDeployment({ deploymentId: "b:u1", deploymentUuid: "u1" }, deployments)?.id).toBe(
      "b:u1"
    )
    expect(findRelatedDeployment({ deploymentId: "c:u1", deploymentUuid: "u1" }, deployments)).toBeUndefined()
  })

  test("only falls back to a uuid that identifies one deployment", () => {
    expect(findRelatedDeployment({ deploymentUuid: "u2" }, deployments)?.id).toBe("a:u2")
    expect(findRelatedDeployment({ deploymentUuid: "u1" }, deployments)).toBeUndefined()
    expect(findRelatedDeployment({ deploymentUuid: "u1", connectionId: "b" }, deployments)?.id).toBe("b:u1")
  })
})

describe("findRelatedResource", () => {
  const resource = (uuid: string, connectionId: string) =>
    ({ id: `${connectionId}:${uuid}`, uuid, connectionId }) as Resource
  const resources = [resource("r1", "a"), resource("r1", "b"), resource("r2", "a")]

  test("scopes the uuid to the notification's connection", () => {
    expect(findRelatedResource({ resourceUuid: "r1", connectionId: "b" }, resources)?.id).toBe("b:r1")
  })

  test("omits ambiguous or unknown resources", () => {
    expect(findRelatedResource({ resourceUuid: "r1" }, resources)).toBeUndefined()
    expect(findRelatedResource({ resourceUuid: "r3" }, resources)).toBeUndefined()
    expect(findRelatedResource({ resourceUuid: "r2" }, resources)?.id).toBe("a:r2")
  })
})
