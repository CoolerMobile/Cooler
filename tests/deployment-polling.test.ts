import { describe, expect, test } from "bun:test"
import { retryAfterMs } from "@/lib/coolify/rate-limit"
import {
  ACTIVE_POLL_INTERVAL_MS,
  IDLE_POLL_INTERVAL_MS,
  MAX_POLL_BACKOFF_MS,
  MAX_POLL_RETRY_AFTER_MS,
  STALE_ACTIVE_DEPLOYMENT_MS,
  deploymentPollBackoff,
  errorRetryAfterMs,
  needsFastDeploymentPolling,
  nextDeploymentPollDelay,
  settleDeploymentRequests,
} from "@/lib/deployments/polling"
import type { Deployment, DeploymentStatus } from "@/lib/types/deployment"

const NOW = 1_800_000_000_000

const deployment = (id: string, status: DeploymentStatus, updatedAt = NOW): Deployment => ({
  id,
  uuid: id.split(":")[1] ?? id,
  connectionId: id.split(":")[0] ?? "server",
  resourceUuid: null,
  resourceName: "app",
  projectName: null,
  environmentName: null,
  serverName: "server",
  status,
  commit: null,
  commitMessage: null,
  trigger: "manual",
  createdAt: updatedAt,
  updatedAt,
  logs: "",
  logsAvailable: false,
  isRollback: false,
})

/** shaped like an ofetch FetchError */
const httpError = (status: number, headers: Record<string, string> = {}) =>
  Object.assign(Error(`http ${status}`), { status, response: { headers: new Headers(headers) } })

describe("needsFastDeploymentPolling", () => {
  test("stays idle when nothing is live or watched", () => {
    const deployments = [deployment("s:a", "success"), deployment("s:b", "failed")]
    expect(needsFastDeploymentPolling(deployments, [], NOW)).toBe(false)
    expect(needsFastDeploymentPolling([], [], NOW)).toBe(false)
  })

  test("speeds up for queued and running deployments", () => {
    expect(needsFastDeploymentPolling([deployment("s:a", "queued")], [], NOW)).toBe(true)
    expect(needsFastDeploymentPolling([deployment("s:a", "running")], [], NOW)).toBe(true)
  })

  test("ignores deployments stuck in progress", () => {
    const stuck = deployment("s:a", "running", NOW - STALE_ACTIVE_DEPLOYMENT_MS)
    expect(needsFastDeploymentPolling([stuck], [], NOW)).toBe(false)
    expect(needsFastDeploymentPolling([stuck], [stuck.id], NOW)).toBe(false)
  })

  test("speeds up for watched deployments that are recent or not loaded yet", () => {
    expect(needsFastDeploymentPolling([], ["s:unknown"], NOW)).toBe(true)
    expect(needsFastDeploymentPolling([deployment("s:a", "success")], ["s:a"], NOW)).toBe(true)
  })
})

describe("nextDeploymentPollDelay", () => {
  test("uses the fast cadence only when urgent", () => {
    expect(nextDeploymentPollDelay({ isUrgent: true, failureCount: 0, retryAfterMs: null })).toBe(
      ACTIVE_POLL_INTERVAL_MS
    )
    expect(nextDeploymentPollDelay({ isUrgent: false, failureCount: 0, retryAfterMs: null })).toBe(
      IDLE_POLL_INTERVAL_MS
    )
  })

  test("backs off exponentially up to the cap", () => {
    const delays = [1, 2, 3, 4, 10].map((failureCount) =>
      nextDeploymentPollDelay({ isUrgent: true, failureCount, retryAfterMs: null })
    )
    expect(delays).toEqual([15_000, 30_000, 60_000, 120_000, MAX_POLL_BACKOFF_MS])
  })

  test("never polls faster than the idle cadence when idle", () => {
    expect(nextDeploymentPollDelay({ isUrgent: false, failureCount: 1, retryAfterMs: null })).toBe(
      IDLE_POLL_INTERVAL_MS
    )
  })

  test("honors a longer retry-after", () => {
    expect(nextDeploymentPollDelay({ isUrgent: true, failureCount: 1, retryAfterMs: 90_000 })).toBe(90_000)
    expect(nextDeploymentPollDelay({ isUrgent: true, failureCount: 1, retryAfterMs: 24 * 60 * 60_000 })).toBe(
      MAX_POLL_RETRY_AFTER_MS
    )
  })
})

describe("deploymentPollBackoff", () => {
  test("a clean poll does not back off", () => {
    expect(deploymentPollBackoff({ errors: [], failedAll: false }, NOW)).toEqual({
      failed: false,
      retryAfterMs: null,
    })
  })

  test("a partial non rate limit failure does not back off", () => {
    expect(
      deploymentPollBackoff({ errors: [httpError(404), httpError(500)], failedAll: false }, NOW)
    ).toEqual({ failed: false, retryAfterMs: null })
  })

  test("every connection failing backs off", () => {
    expect(deploymentPollBackoff({ errors: [Error("offline")], failedAll: true }, NOW).failed).toBe(true)
  })

  test("a rate limit backs off with the longest retry-after", () => {
    const errors = [httpError(429, { "retry-after": "30" }), httpError(429, { "retry-after": "45" })]
    expect(deploymentPollBackoff({ errors, failedAll: false }, NOW)).toEqual({
      failed: true,
      retryAfterMs: 45_000,
    })
  })

  test("a rate limit without headers still backs off", () => {
    expect(deploymentPollBackoff({ errors: [httpError(429)], failedAll: false }, NOW)).toEqual({
      failed: true,
      retryAfterMs: null,
    })
  })
})

describe("settleDeploymentRequests", () => {
  /** a promise settled by hand */
  const deferred = <T>() => {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  test("a fast required failure still waits for a late rate limit", async () => {
    const required = deferred<string>()
    const history = deferred<string>()
    const failures: unknown[] = []
    let settled = false

    const load = settleDeploymentRequests(required.promise, [history.promise], "fallback", failures)
    const outcome = load.then(
      () => null,
      (error: unknown) => error
    )
    void outcome.then(() => {
      settled = true
    })

    const serverError = httpError(500)
    required.reject(serverError)
    await Bun.sleep(0)
    expect(settled).toBe(false)

    history.reject(httpError(429, { "retry-after": "120" }))
    expect(await outcome).toBe(serverError)
    expect(failures).toHaveLength(1)

    const errors = [...failures, serverError]
    expect(deploymentPollBackoff({ errors, failedAll: true }, NOW)).toEqual({
      failed: true,
      retryAfterMs: 120_000,
    })
    expect(nextDeploymentPollDelay({ isUrgent: false, failureCount: 1, retryAfterMs: 120_000 })).toBe(120_000)
  })

  test("best effort failures fall back in order", async () => {
    const failures: unknown[] = []
    const result = await settleDeploymentRequests(
      Promise.resolve("active"),
      [Promise.resolve("a"), Promise.reject(httpError(404)), Promise.resolve("c")],
      "fallback",
      failures
    )

    expect(result).toEqual(["active", ["a", "fallback", "c"]])
    expect(failures).toHaveLength(1)
  })
})

describe("retry-after parsing", () => {
  test("reads seconds, http dates and rate limit resets", () => {
    expect(retryAfterMs(new Headers({ "retry-after": "12" }), NOW)).toBe(12_000)
    expect(retryAfterMs(new Headers({ "retry-after": new Date(NOW + 5_000).toUTCString() }), NOW)).toBe(5_000)
    expect(retryAfterMs(new Headers({ "x-ratelimit-reset": String(NOW / 1_000 + 20) }), NOW)).toBe(20_000)
    expect(retryAfterMs(new Headers(), NOW)).toBeNull()
  })

  test("only rate limited errors carry a delay", () => {
    expect(errorRetryAfterMs(httpError(429, { "retry-after": "3" }), NOW)).toBe(3_000)
    expect(errorRetryAfterMs(httpError(503, { "retry-after": "3" }), NOW)).toBeNull()
    expect(errorRetryAfterMs(Error("plain"), NOW)).toBeNull()
  })
})
