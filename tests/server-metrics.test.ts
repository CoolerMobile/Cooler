import { describe, expect, test } from "bun:test"
import {
  emptyServerMetrics,
  hasServerMetrics,
  mergeServerMetrics,
  metricSeries,
  metricStats,
  normalizeMetricTypes,
  parseServerMetrics,
  rootMount,
  SERVER_METRIC_TYPES,
  serverUsage,
  toServerMetricsError,
} from "@/lib/coolify/metrics"
import { DemoEngine, DemoRequestError } from "@/lib/demo/engine"
import type { MetricPoint, ServerMetrics } from "@/lib/types/coolify"
import { FetchError } from "ofetch"

const MINUTE_MS = 60_000
const T = Date.parse("2026-11-25T12:00:00.000Z")

const points = (...values: [offsetSeconds: number, value: number][]): MetricPoint[] =>
  values.map(([offset, value]) => [T + offset * 1_000, value])

const fetchError = (
  status: number,
  data?: unknown,
  headers: Record<string, string> = {}
) =>
  Object.assign(new FetchError("request failed"), {
    status,
    data,
    response: new Response(null, { status, headers }),
  })

describe("parseServerMetrics", () => {
  test("reads every dashboard type and sorts samples", () => {
    const parsed = parseServerMetrics(
      {
        cpu: [
          [T + 10_000, 20],
          [T, 10],
        ],
        memory: [[T, 55.5]],
        disk: { "/": [[T, 41.2]], "/boot": [[T, 12]] },
        network: { rx: [[T, 1_000]], tx: [[T, 500]] },
        load: { load1: [[T, 0.5]], load5: [[T, 0.4]], load15: [[T, 0.3]] },
      },
      SERVER_METRIC_TYPES
    )

    expect(parsed.cpu).toEqual(points([0, 10], [10, 20]))
    expect(parsed.memory).toEqual(points([0, 55.5]))
    expect(parsed.disk).toEqual({ "/": points([0, 41.2]), "/boot": points([0, 12]) })
    expect(parsed.network).toEqual({ rx: points([0, 1_000]), tx: points([0, 500]) })
    expect(parsed.load?.load15).toEqual(points([0, 0.3]))
  })

  test("keeps null types apart from empty ones and skips bad samples", () => {
    const parsed = parseServerMetrics(
      { cpu: null, memory: [[T, "bad"], [T / 1_000, 30], "nope"] },
      ["cpu", "memory", "disk"]
    )

    expect(parsed.cpu).toBeNull()
    expect(parsed.memory).toEqual(points([0, 30]))
    expect(parsed.disk).toBeNull()
    expect("network" in parsed).toBe(false)
  })

  test("rejects a body that is not an object", () => {
    expect(() => parseServerMetrics([], ["cpu"])).toThrow("invalid metrics data")
  })
})

describe("mergeServerMetrics", () => {
  test("appends new samples, replaces repeated ones and trims the window", () => {
    const previous: ServerMetrics = {
      ...emptyServerMetrics(),
      cpu: points([0, 10], [60, 20], [120, 30]),
    }
    const merged = mergeServerMetrics(
      previous,
      { cpu: points([120, 35], [180, 40]) },
      2 * MINUTE_MS
    )

    expect(merged.cpu).toEqual(points([60, 20], [120, 35], [180, 40]))
  })

  test("keeps disk mounts a response did not include", () => {
    const previous: ServerMetrics = {
      ...emptyServerMetrics(),
      disk: { "/": points([0, 40]) },
    }

    expect(mergeServerMetrics(previous, { disk: {} }, MINUTE_MS).disk).toEqual({
      "/": points([0, 40]),
    })
    expect(
      mergeServerMetrics(previous, { disk: { "/boot": points([10, 5]) } }, MINUTE_MS).disk
    ).toEqual({
      "/": points([0, 40]),
      "/boot": points([10, 5]),
    })
  })

  test("keeps previous samples for types that came back null", () => {
    const previous: ServerMetrics = {
      ...emptyServerMetrics(),
      memory: points([0, 50]),
      network: { rx: points([0, 1]), tx: points([0, 2]) },
    }
    const merged = mergeServerMetrics(
      previous,
      { cpu: points([10, 5]), memory: null, network: null },
      MINUTE_MS
    )

    expect(merged.cpu).toEqual(points([10, 5]))
    expect(merged.memory).toEqual(points([0, 50]))
    expect(merged.network).toEqual({ rx: points([0, 1]), tx: points([0, 2]) })
  })
})

describe("usage helpers", () => {
  const metrics: ServerMetrics = {
    cpu: points([0, 10], [10, 30], [20, 20]),
    memory: points([20, 61]),
    disk: { "/boot": points([20, 5]), "/": points([20, 44]) },
    network: { rx: points([20, 900]), tx: points([30, 300]) },
    load: { load1: points([20, 1.5]), load5: points([20, 1]), load15: points([20, 0.5]) },
  }

  test("prefers the root mount for disk", () => {
    expect(rootMount(metrics.disk)).toBe("/")
    expect(rootMount({ "/mnt/b": [], "/mnt/a": [] })).toBe("/mnt/a")
    expect(rootMount(null)).toBeNull()
    expect(metricSeries(metrics, "disk")).toEqual(points([20, 44]))
  })

  test("reports the newest value of every series", () => {
    expect(serverUsage(metrics)).toEqual({
      cpu: 20,
      memory: 61,
      disk: 44,
      diskMount: "/",
      networkRx: 900,
      networkTx: 300,
      load1: 1.5,
      load5: 1,
      load15: 0.5,
      sampledAt: T + 30_000,
    })
    expect(serverUsage(emptyServerMetrics()).cpu).toBeNull()
  })

  test("summarizes a series, optionally over recent history only", () => {
    expect(metricStats(metrics.cpu!)).toEqual({
      latest: 20,
      min: 10,
      max: 30,
      average: 20,
      count: 3,
    })
    expect(metricStats(metrics.cpu!, 10_000)).toEqual({
      latest: 20,
      min: 20,
      max: 30,
      average: 25,
      count: 2,
    })
    expect(metricStats([])).toBeNull()
  })

  test("detects whether any samples exist", () => {
    expect(hasServerMetrics(metrics)).toBe(true)
    expect(hasServerMetrics({ ...emptyServerMetrics(), cpu: [] })).toBe(false)
  })

  test("normalizes requested types into dashboard order", () => {
    expect(normalizeMetricTypes(["load", "cpu", "cpu", "nope"])).toEqual(["cpu", "load"])
    expect(normalizeMetricTypes([])).toEqual(["cpu", "memory"])
  })
})

describe("toServerMetricsError", () => {
  test("treats coolify's catch-all 404 as an instance without the endpoint", () => {
    const error = toServerMetricsError(
      fetchError(404, { message: "Not found.", docs: "https://coolify.io/docs" })
    )
    expect(error.kind).toBe("unsupported")
  })

  test("keeps a missing server apart from a missing endpoint", () => {
    expect(
      toServerMetricsError(fetchError(404, { message: "Server not found." })).kind
    ).toBe("not-found")
    expect(
      toServerMetricsError(new DemoRequestError(404, "Server not found.")).kind
    ).toBe("not-found")
  })

  test("reads the retry hint of a rate limit", () => {
    const error = toServerMetricsError(
      fetchError(429, undefined, { "retry-after": "12" })
    )
    expect(error.kind).toBe("rate-limited")
    expect(error.retryAfterMs).toBe(12_000)
  })

  test("surfaces validation messages and sentinel failures", () => {
    const invalid = toServerMetricsError(
      fetchError(422, { errors: { minutes: ["Too long."] } })
    )
    expect(invalid.kind).toBe("invalid")
    expect(invalid.message).toBe("Too long.")
    expect(toServerMetricsError(fetchError(502)).kind).toBe("sentinel")
    expect(toServerMetricsError(new Error("fetch failed")).kind).toBe("network")
  })
})

describe("demo metrics", () => {
  const PRODUCTION = "demo-production"
  const APP_SERVER = "k8w4s0cg8ok4c0w8kgss4wcc"
  let now = T
  const engine = new DemoEngine({ now: () => now })
  const get = (path: string) => engine.coolify(PRODUCTION, { path })

  test("serves the metrics endpoint in the shape coolify uses", () => {
    const parsed = parseServerMetrics(
      get(`servers/${APP_SERVER}/metrics?minutes=5&types=cpu,memory,disk,network,load`),
      SERVER_METRIC_TYPES
    )

    expect(parsed.cpu).toHaveLength(31)
    expect(parsed.cpu!.at(-1)![0]).toBe(T)
    expect(parsed.disk && Object.keys(parsed.disk)).toEqual(["/"])
    expect(parsed.network?.rx).toHaveLength(31)
    expect(parsed.load?.load1).toHaveLength(31)
    for (const [, value] of parsed.cpu!) expect(value).toBeGreaterThan(0)
  })

  test("keeps older samples stable as time moves on", () => {
    const before = parseServerMetrics(get(`servers/${APP_SERVER}/metrics?minutes=1`), [
      "cpu",
    ]).cpu!
    now += 20_000
    const after = parseServerMetrics(get(`servers/${APP_SERVER}/metrics?minutes=1`), [
      "cpu",
    ]).cpu!

    expect(after.at(-1)![0]).toBe(now)
    expect(after).toContainEqual(before.at(-1)!)
  })

  test("validates like coolify", () => {
    expect(() => get(`servers/${APP_SERVER}/metrics?minutes=0`)).toThrow(DemoRequestError)
    expect(() => get(`servers/${APP_SERVER}/metrics?types=gpu`)).toThrow(DemoRequestError)
    expect(() => get("servers/unknown/metrics")).toThrow("Server not found.")
  })

  test("reports metrics as enabled", () => {
    expect(get(`servers/${APP_SERVER}/sentinel`)).toMatchObject({
      is_metrics_enabled: true,
    })
  })
})
