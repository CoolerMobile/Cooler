import type { ServerMetricsErrorKind } from "@/lib/coolify/metrics"
import { emptyServerMetrics, serverUsage } from "@/lib/coolify/metrics"
import type { SshErrorKind } from "@/lib/ssh/errors"
import type { SentinelHistoryIssue, ServerHardware } from "@/lib/ssh/metrics"
import type { ServerMetrics, ServerMetricType, ServerUsage } from "@/lib/types/coolify"

export const MINUTE_MS = 60_000

const FAILURE_DELAYS_MS = [10_000, 20_000, 30_000] as const
export const MAX_FAILURE_DELAY_MS = 60_000
const JITTER_RATIO = 0.1

/**
 * where a server's live metrics stand
 *
 * - `idle` nothing requested yet
 * - `loading` first request in flight
 * - `live` the latest request succeeded
 * - `stale` older samples are shown, the latest request failed
 * - `disabled` metrics are turned off for the server in coolify
 * - `unsupported` neither ssh nor the coolify metrics api are available
 * - `error` nothing could be loaded
 */
export type ServerResourcesStatus =
  "idle" | "loading" | "live" | "stale" | "disabled" | "unsupported" | "error"

/** where samples come from */
export type ServerResourcesSource = "ssh" | "api"

export type ServerResourcesState = {
  /** metric history within the window */
  metrics: ServerMetrics
  /** newest value of every series */
  usage: ServerUsage
  status: ServerResourcesStatus
  source: ServerResourcesSource | null
  /** short, user facing reason for a failed request */
  error: string | null
  /** machine readable reason for a failed request */
  errorCode: ServerMetricsErrorKind | SshErrorKind | null
  /** over ssh, why sentinel history could not be read, live samples still flow */
  historyIssue: SentinelHistoryIssue | null
  /** device time of the last successful update */
  updatedAt: number | null
  /** time between updates of the active source */
  refreshIntervalMs: number | null
  isRefreshing: boolean
  /** requested types this server does not provide */
  unavailableTypes: ServerMetricType[]
  /** processor and memory of the host, only read over ssh */
  hardware: ServerHardware | null
}

export type FeedConfig = {
  instanceId: string
  types: ServerMetricType[]
  windowMinutes: number
  /** requested cadence, null for the source's default */
  refreshIntervalMs: number | null
}

/** what a transport may read and change on its feed */
export type FeedContext = {
  readonly config: FeedConfig
  readonly windowMs: number
  getState: () => ServerResourcesState
  setState: (patch: Partial<ServerResourcesState>) => void
  /** whether updates should keep running */
  isActive: () => boolean
  /** the transport cannot supply usage for this server, another source takes over */
  fallBack: () => void
}

/** a way of receiving samples for a feed */
export interface MetricsTransport {
  readonly source: ServerResourcesSource
  /** begin live updates */
  start(): void
  /** stop live updates and cancel anything in flight */
  stop(): void
  /** fetch fresh samples once, also while stopped */
  refresh(): Promise<boolean>
}

export const createState = (metrics = emptyServerMetrics()): ServerResourcesState => ({
  metrics,
  usage: serverUsage(metrics),
  status: "idle",
  source: null,
  error: null,
  errorCode: null,
  historyIssue: null,
  updatedAt: null,
  refreshIntervalMs: null,
  isRefreshing: false,
  unavailableTypes: [],
  hardware: null,
})

/**
 * add up to 10% of jitter so many clients never poll in lockstep
 *
 * @param delayMs base delay
 *
 * @returns jittered delay
 */
export const jittered = (delayMs: number): number =>
  Math.round(delayMs * (1 + (Math.random() * 2 - 1) * JITTER_RATIO))

/**
 * backoff after consecutive failures
 *
 * @param failureCount failures in a row
 *
 * @returns delay before the next attempt
 */
export const failureDelay = (failureCount: number): number =>
  FAILURE_DELAYS_MS[failureCount - 1] ?? MAX_FAILURE_DELAY_MS
