import { canPresentInApp, onForegroundNotification, presentInApp } from "@/lib/notifications/foreground"
import { describe, expect, test } from "bun:test"

describe("foreground notifications", () => {
  test("fall back to the system when nothing presents them", () => {
    expect(canPresentInApp()).toBe(false)
    expect(presentInApp({ title: "Deployment Failed" })).toBe(false)
  })

  test("reach every mounted presenter until it unsubscribes", () => {
    const received: string[] = []
    const unsubscribe = onForegroundNotification((notification) => received.push(notification.title ?? ""))

    expect(canPresentInApp()).toBe(true)
    expect(presentInApp({ id: 1, title: "Deployment Failed" })).toBe(true)
    expect(received).toEqual(["Deployment Failed"])

    unsubscribe()
    expect(canPresentInApp()).toBe(false)
    expect(presentInApp({ title: "Backup Finished" })).toBe(false)
    expect(received).toEqual(["Deployment Failed"])
  })

  test("keep presenting when one presenter throws", () => {
    const received: number[] = []
    const failing = onForegroundNotification(() => {
      throw new Error("boom")
    })
    const working = onForegroundNotification((notification) => received.push(notification.id ?? 0))

    const error = console.error
    console.error = () => undefined
    try {
      expect(presentInApp({ id: 7 })).toBe(true)
    } finally {
      console.error = error
      failing()
      working()
    }

    expect(received).toEqual([7])
  })

  test("fall back to the system when every presenter throws", () => {
    const failing = onForegroundNotification(() => {
      throw new Error("boom")
    })

    const error = console.error
    console.error = () => undefined
    try {
      expect(canPresentInApp()).toBe(true)
      expect(presentInApp({ id: 8 })).toBe(false)
    } finally {
      console.error = error
      failing()
    }
  })
})
