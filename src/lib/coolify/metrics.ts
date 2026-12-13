import type { ServerData } from "@/lib/hooks/servers/connection"
import { coolifyGet } from "@/lib/coolify/request"
import type {
  MetricPoint,
  MetricStats,
  ServerMetricKey,
  ServerMetrics,
  ServerMetricType,
  ServerUsage,
} from "@/lib/types/coolify"
import { FetchError } from "ofetch"

// coolify reads every metric type from sentinel over ssh, one after another
const REQUEST_TIMEOUT_MS = 30_000

// coolify falls back to a one minute window when it sends no retry hint
const DEFAULT_RETRY_AFTER_MS = 60_000

/** every metric type the web dashboard charts, in its order */
export const SERVER_METRIC_TYPES: readonly ServerMetricType[] = [
  "cpu",
  "memory",
  "disk",
  "network",
  "load",
]

/** types every sentinel version serves, the rest arrived later */
export const CORE_SERVER_METRIC_TYPES: readonly ServerMetricType[] = ["cpu", "memory"]

/** mounts that can hold the root disk, in coolify's order of preference */
const ROOT_MOUNTS = ["/", "/app/db", "/data/coolify", "/data"]

export type ServerMetricsErrorKind =
  | "unsupported"
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "invalid"
  | "rate-limited"
  | "sentinel"
  | "server"
  | "timeout"
  | "network"
  | "data"

/** a failed metrics request, with a short message that never contains urls or tokens */
export class ServerMetricsError extends Error {
  constructor(
    readonly kind: ServerMetricsErrorKind,
    message: string,
    readonly retryAfterMs: number | null = null
  ) {
    super(message)
    this.name = "ServerMetricsError"
  }
}

/** sentinel settings of a server, as far as the metrics hook needs them */
export type SentinelSettings = {
  isMetricsEnabled: boolean
  refreshRateSeconds: number | null
  historyDays: number | null
}

/**
 * an empty metric history
 *
 * @returns metrics with every type missing
 */
export const emptyServerMetrics = (): ServerMetrics => ({
  cpu: null,
  memory: null,
  disk: null,
  network: null,
  load: null,
})

/**
 * drop unknown and repeated types, keeping the dashboard order
 *
 * @param types requested types
 *
 * @returns known types, never empty
 */
export const normalizeMetricTypes = (types: readonly string[]): ServerMetricType[] => {
  const known = SERVER_METRIC_TYPES.filter((type) => types.includes(type))
  return known.length > 0 ? known : [...CORE_SERVER_METRIC_TYPES]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * read one series, skipping malformed samples
 *
 * sentinel reports unix ms, but second precision is accepted as well
 *
 * @param value raw series
 *
 * @returns samples ordered by time, or null when the value is not a series
 */
const readSeries = (value: unknown): MetricPoint[] | null => {
  if (!Array.isArray(value)) return null

  const points: MetricPoint[] = []
  for (const sample of value) {
    if (!Array.isArray(sample) || sample.length < 2) continue

    const time = Number(sample[0])
    const metric = Number(sample[1])
    if (!Number.isFinite(time) || !Number.isFinite(metric) || time <= 0) continue

    points.push([time < 1e12 ? time * 1_000 : time, metric])
  }

  return points.sort((a, b) => a[0] - b[0])
}

/**
 * read a group of named series
 *
 * @param value raw group
 * @param keys series names
 *
 * @returns the group, or null unless every series is present
 */
const readGroup = <K extends string>(
  value: unknown,
  keys: readonly K[]
): Record<K, MetricPoint[]> | null => {
  if (!isRecord(value)) return null

  const group = {} as Record<K, MetricPoint[]>
  for (const key of keys) {
    const series = readSeries(value[key])
    if (!series) return null
    group[key] = series
  }

  return group
}

/**
 * read the disk series of every mount
 *
 * @param value raw disk metrics
 *
 * @returns series keyed by mount, or null when missing
 */
const readDisk = (value: unknown): Record<string, MetricPoint[]> | null => {
  if (!isRecord(value)) return null

  const disk: Record<string, MetricPoint[]> = {}
  for (const [mount, raw] of Object.entries(value)) {
    const series = readSeries(raw)
    if (series && mount) disk[mount] = series
  }

  return disk
}

/**
 * parse a `GET /servers/{uuid}/metrics` response
 *
 * coolify answers null for a type when metrics are disabled or sentinel
 * could not be reached, so a null type is kept apart from an empty one
 *
 * @param value response body
 * @param types requested types
 *
 * @returns only the requested types
 */
export const parseServerMetrics = (
  value: unknown,
  types: readonly ServerMetricType[]
): Partial<ServerMetrics> => {
  if (!isRecord(value))
    throw new ServerMetricsError("data", "Coolify returned invalid metrics data.")

  const metrics: Partial<ServerMetrics> = {}
  for (const type of types) {
    const raw = value[type]
    if (type === "cpu" || type === "memory") metrics[type] = readSeries(raw)
    if (type === "disk") metrics.disk = readDisk(raw)
    if (type === "network") metrics.network = readGroup(raw, ["rx", "tx"])
    if (type === "load") metrics.load = readGroup(raw, ["load1", "load5", "load15"])
  }

  return metrics
}

/**
 * merge two series, newer samples win on the same timestamp
 *
 * the window is measured from the newest sample, so a skewed device clock
 * never trims away fresh data
 *
 * @param previous known samples
 * @param next received samples
 * @param windowMs history to keep
 *
 * @returns merged samples ordered by time
 */
export const mergeSeries = (
  previous: MetricPoint[] | undefined,
  next: MetricPoint[],
  windowMs: number
): MetricPoint[] => {
  const byTime = new Map<number, number>()
  for (const [time, metric] of previous ?? []) byTime.set(time, metric)
  for (const [time, metric] of next) byTime.set(time, metric)

  const merged = [...byTime].sort((a, b) => a[0] - b[0]) as MetricPoint[]
  const newest = merged.at(-1)?.[0]
  if (newest === undefined) return merged

  const oldest = newest - windowMs
  const firstKept = merged.findIndex(([time]) => time >= oldest)
  return firstKept <= 0 ? merged : merged.slice(firstKept)
}

/**
 * merge two groups of series key by key
 *
 * keys missing from the response keep their samples, sentinel only samples
 * disk every few minutes, so a response can hold no mounts at all
 */
const mergeGroup = <K extends string>(
  previous: Record<K, MetricPoint[]> | null,
  next: Record<K, MetricPoint[]>,
  windowMs: number
): Record<K, MetricPoint[]> => {
  const merged = {} as Record<K, MetricPoint[]>
  const keys = new Set([...Object.keys(previous ?? {}), ...Object.keys(next)] as K[])
  for (const key of keys)
    merged[key] = mergeSeries(previous?.[key], next[key] ?? [], windowMs)

  return merged
}

const trimGroup = <K extends string>(
  group: Record<K, MetricPoint[]> | null,
  windowMs: number
): Record<K, MetricPoint[]> | null => (group ? mergeGroup(null, group, windowMs) : null)

/**
 * fold a fresh response into the known history
 *
 * types that came back null keep their previous samples, since coolify also
 * answers null while sentinel is briefly unreachable
 *
 * @param previous known history
 * @param next parsed response
 * @param windowMs history to keep
 *
 * @returns merged history
 */
export const mergeServerMetrics = (
  previous: ServerMetrics,
  next: Partial<ServerMetrics>,
  windowMs: number
): ServerMetrics => ({
  cpu: next.cpu
    ? mergeSeries(previous.cpu ?? undefined, next.cpu, windowMs)
    : previous.cpu && mergeSeries(undefined, previous.cpu, windowMs),
  memory: next.memory
    ? mergeSeries(previous.memory ?? undefined, next.memory, windowMs)
    : previous.memory && mergeSeries(undefined, previous.memory, windowMs),
  disk: next.disk
    ? mergeGroup(previous.disk, next.disk, windowMs)
    : trimGroup(previous.disk, windowMs),
  network: next.network
    ? mergeGroup(previous.network, next.network, windowMs)
    : trimGroup(previous.network, windowMs),
  load: next.load
    ? mergeGroup(previous.load, next.load, windowMs)
    : trimGroup(previous.load, windowMs),
})

/**
 * mount that holds the root disk
 *
 * @param disk disk series keyed by mount
 *
 * @returns mount path, or null without disk data
 */
export const rootMount = (disk: ServerMetrics["disk"]): string | null => {
  if (!disk) return null

  const mounts = Object.keys(disk)
  return ROOT_MOUNTS.find((mount) => mounts.includes(mount)) ?? mounts.sort()[0] ?? null
}

/**
 * one flattened series out of the history
 *
 * @param metrics history
 * @param key series name, disk reads the root mount
 *
 * @returns samples, empty when unknown
 */
export const metricSeries = (
  metrics: ServerMetrics,
  key: ServerMetricKey
): MetricPoint[] => {
  switch (key) {
    case "cpu":
    case "memory":
      return metrics[key] ?? []
    case "disk": {
      const mount = rootMount(metrics.disk)
      return (mount && metrics.disk?.[mount]) || []
    }
    case "networkRx":
      return metrics.network?.rx ?? []
    case "networkTx":
      return metrics.network?.tx ?? []
    case "load1":
    case "load5":
    case "load15":
      return metrics.load?.[key] ?? []
  }
}

/**
 * whether a response holds samples of a type, an empty list is no data
 *
 * @param metrics metrics as received
 * @param type metric type
 *
 * @returns true with at least one sample of the type
 */
export const hasTypeSamples = (
  metrics: Partial<ServerMetrics>,
  type: ServerMetricType
): boolean => {
  switch (type) {
    case "cpu":
    case "memory":
      return (metrics[type]?.length ?? 0) > 0
    case "disk":
      return Object.values(metrics.disk ?? {}).some((series) => series.length > 0)
    case "network":
      return (metrics.network?.rx.length ?? 0) + (metrics.network?.tx.length ?? 0) > 0
    case "load":
      return Object.values(metrics.load ?? {}).some((series) => series.length > 0)
  }
}

/**
 * whether any series holds a sample
 *
 * @param metrics history
 *
 * @returns true with at least one sample
 */
export const hasServerMetrics = (metrics: ServerMetrics): boolean =>
  (["cpu", "memory", "disk", "networkRx", "networkTx", "load1"] as const).some(
    (key) => metricSeries(metrics, key).length > 0
  )

/**
 * summarize a series
 *
 * @param series samples ordered by time
 * @param sinceMs only count samples this recent, relative to the newest one
 *
 * @returns stats, or null without samples
 */
export const metricStats = (
  series: MetricPoint[],
  sinceMs?: number
): MetricStats | null => {
  const newest = series.at(-1)
  if (!newest) return null

  const oldest = sinceMs === undefined ? -Infinity : newest[0] - sinceMs
  let min = Infinity
  let max = -Infinity
  let sum = 0
  let count = 0
  for (const [time, metric] of series) {
    if (time < oldest) continue
    min = Math.min(min, metric)
    max = Math.max(max, metric)
    sum += metric
    count++
  }

  return { latest: newest[1], min, max, average: sum / count, count }
}

/**
 * latest value of every series
 *
 * @param metrics history
 *
 * @returns current usage
 */
export const serverUsage = (metrics: ServerMetrics): ServerUsage => {
  const keys: ServerMetricKey[] = [
    "cpu",
    "memory",
    "disk",
    "networkRx",
    "networkTx",
    "load1",
    "load5",
    "load15",
  ]
  const usage = { diskMount: rootMount(metrics.disk), sampledAt: null } as ServerUsage

  for (const key of keys) {
    const newest = metricSeries(metrics, key).at(-1)
    usage[key] = newest?.[1] ?? null
    if (newest && (usage.sampledAt === null || newest[0] > usage.sampledAt))
      usage.sampledAt = newest[0]
  }

  return usage
}

const retryAfterMs = (headers: Headers | undefined, now = Date.now()): number | null => {
  const retryAfter = headers?.get("retry-after")
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000

    const retryAt = Date.parse(retryAfter)
    if (Number.isFinite(retryAt)) return Math.max(0, retryAt - now)
  }

  const resetAtSeconds = Number(headers?.get("x-ratelimit-reset"))
  return Number.isFinite(resetAtSeconds) && resetAtSeconds > 0
    ? Math.max(0, resetAtSeconds * 1_000 - now)
    : null
}

const validationMessage = (data: unknown): string | null => {
  if (!isRecord(data) || !isRecord(data.errors)) return null

  const first = Object.values(data.errors).flat()[0]
  return typeof first === "string" ? first.trim().slice(0, 240) : null
}

/**
 * turn any request failure into a metrics error
 *
 * @param error thrown value
 *
 * @returns classified error
 */
export const toServerMetricsError = (error: unknown): ServerMetricsError => {
  if (error instanceof ServerMetricsError) return error

  // fetch errors and demo errors both carry the http status
  const status =
    isRecord(error) || error instanceof Error
      ? (error as { status?: unknown }).status
      : undefined
  const data = error instanceof FetchError ? error.data : undefined

  if (typeof status === "number") {
    // coolify's catch-all route answers unknown paths, which means it predates the endpoint
    if (status === 404 && isRecord(data) && "docs" in data) {
      return new ServerMetricsError(
        "unsupported",
        "Live metrics need Coolify 4.8 or newer."
      )
    }
    if (status === 401)
      return new ServerMetricsError(
        "unauthorized",
        "The Coolify API token is no longer valid."
      )
    if (status === 403) {
      return new ServerMetricsError(
        "forbidden",
        "The Coolify API token cannot read this server's metrics."
      )
    }
    if (status === 404)
      return new ServerMetricsError("not-found", "Coolify could not find this server.")
    if (status === 422) {
      return new ServerMetricsError(
        "invalid",
        validationMessage(data) ?? "Coolify rejected the requested metrics range."
      )
    }
    if (status === 429) {
      const delay =
        (error instanceof FetchError ? retryAfterMs(error.response?.headers) : null) ??
        DEFAULT_RETRY_AFTER_MS
      return new ServerMetricsError(
        "rate-limited",
        "Coolify is rate limiting requests.",
        delay
      )
    }
    if (status === 502)
      return new ServerMetricsError("sentinel", "Sentinel did not return metrics.")
    if (status >= 500)
      return new ServerMetricsError("server", "Coolify could not load metrics right now.")
  }

  const message = error instanceof Error ? error.message.toLowerCase() : ""
  return message.includes("timeout") || message.includes("aborted")
    ? new ServerMetricsError("timeout", "The metrics request timed out.")
    : new ServerMetricsError("network", "Could not reach the Coolify API.")
}

/**
 * read the metric history sentinel collected for a server
 *
 * @param server saved coolify connection
 * @param serverUuid coolify server uuid
 * @param options minutes before now, types and abort signal
 *
 * @returns the requested types
 */
export const requestServerMetrics = async (
  server: ServerData,
  serverUuid: string,
  {
    minutes,
    types,
    signal,
  }: { minutes: number; types: readonly ServerMetricType[]; signal?: AbortSignal }
): Promise<Partial<ServerMetrics>> => {
  const query = new URLSearchParams({
    minutes: String(Math.max(1, Math.ceil(minutes))),
    types: types.join(","),
  })

  try {
    const response = await coolifyGet<unknown>(
      server,
      `servers/${encodeURIComponent(serverUuid)}/metrics?${query}`,
      { signal, timeoutMs: REQUEST_TIMEOUT_MS }
    )
    return parseServerMetrics(response, types)
  } catch (error) {
    throw toServerMetricsError(error)
  }
}

/**
 * read whether metrics are enabled for a server
 *
 * @param server saved coolify connection
 * @param serverUuid coolify server uuid
 * @param signal abort signal
 *
 * @returns sentinel settings
 */
export const requestSentinelSettings = async (
  server: ServerData,
  serverUuid: string,
  signal?: AbortSignal
): Promise<SentinelSettings> => {
  let response: unknown
  try {
    response = await coolifyGet<unknown>(
      server,
      `servers/${encodeURIComponent(serverUuid)}/sentinel`,
      {
        signal,
      }
    )
  } catch (error) {
    throw toServerMetricsError(error)
  }

  if (!isRecord(response) || typeof response.is_metrics_enabled !== "boolean") {
    throw new ServerMetricsError("data", "Coolify returned invalid Sentinel settings.")
  }

  const positive = (value: unknown) =>
    typeof value === "number" && value > 0 ? value : null
  return {
    isMetricsEnabled: response.is_metrics_enabled,
    refreshRateSeconds: positive(response.sentinel_metrics_refresh_rate_seconds),
    historyDays: positive(response.sentinel_metrics_history_days),
  }
}
