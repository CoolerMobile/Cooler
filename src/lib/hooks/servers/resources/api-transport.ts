import type { ServerData } from "@/lib/hooks/servers/connection"
import {
  CORE_SERVER_METRIC_TYPES,
  emptyServerMetrics,
  hasServerMetrics,
  hasTypeSamples,
  mergeServerMetrics,
  requestSentinelSettings,
  requestServerMetrics,
  ServerMetricsError,
  serverUsage,
  toServerMetricsError,
  type SentinelSettings,
} from "@/lib/coolify/metrics"
import { useDataStore } from "@/lib/stores/data"
import type { Instance, ServerMetricType } from "@/lib/types/coolify"
import {
  failureDelay,
  jittered,
  MAX_FAILURE_DELAY_MS,
  MINUTE_MS,
  type FeedContext,
  type MetricsTransport,
} from "./shared"

// the web dashboard refreshes ranges up to an hour every 5 seconds and longer ones every minute
const LIVE_REFRESH_MS = 5_000
const SLOW_REFRESH_MS = 60_000
const LIVE_WINDOW_LIMIT_MINUTES = 60

// coolify caches each sentinel read for 10 seconds, so polling faster only adds load
const MIN_REFRESH_MS = 5_000

const HYDRATION_RETRY_MS = 1_000
const DISABLED_RECHECK_MS = 60_000
const SENTINEL_SETTINGS_TTL_MS = 30_000
const OPTIONAL_TYPES_RETRY_MS = 10 * MINUTE_MS
const UNSUPPORTED_RECHECK_MS = 30 * MINUTE_MS

// the shortest wait after a 429, whatever its retry hint says
const MIN_RATE_LIMIT_DELAY_MS = 10_000

const UNSUPPORTED_MESSAGE = "Live metrics need SSH access or Coolify 4.8 or newer."

type Target = { connection: ServerData; instance: Instance }

// shared across feeds, keyed by connection or instance id
const unsupportedUntil = new Map<string, number>()
const rateLimitedUntil = new Map<string, number>()
const optionalTypesUnavailableUntil = new Map<string, number>()
const sentinelSettingsCache = new Map<
  string,
  { settings: SentinelSettings; checkedAt: number }
>()

/**
 * polls `GET /api/v1/servers/{uuid}/metrics`, available from coolify 4.8
 *
 * after the first response only the minutes since the last success are
 * requested and merged into the window
 */
export class ApiMetricsTransport implements MetricsTransport {
  readonly source = "api"
  private readonly intervalMs: number
  private timer: ReturnType<typeof setTimeout> | undefined
  private controller: AbortController | null = null
  private inflight: Promise<boolean> | null = null
  /** device time the last successful request started at */
  private lastSuccessAt: number | null = null
  private failureCount = 0
  private running = false
  /** bumped on every start and stop, a request from an older run never stands in for a newer one */
  private generation = 0
  private inflightGeneration = -1

  constructor(private readonly feed: FeedContext) {
    const { windowMinutes, refreshIntervalMs } = feed.config
    this.intervalMs = Math.max(
      MIN_REFRESH_MS,
      refreshIntervalMs ??
        (windowMinutes <= LIVE_WINDOW_LIMIT_MINUTES ? LIVE_REFRESH_MS : SLOW_REFRESH_MS)
    )
  }

  start() {
    this.generation++
    this.running = true
    this.feed.setState({ source: "api", refreshIntervalMs: this.intervalMs })

    // reuse samples that are still fresh instead of requesting them again
    const age = this.lastSuccessAt === null ? Infinity : Date.now() - this.lastSuccessAt
    this.schedule(Math.max(0, this.intervalMs - age), false)
  }

  stop() {
    this.generation++
    this.running = false
    this.clearTimer()
    this.controller?.abort()
  }

  refresh(): Promise<boolean> {
    // a request stop aborted never schedules the next tick, so a resumed run starts its own
    if (!this.inflight || this.inflightGeneration !== this.generation) {
      const run: Promise<boolean> = this.run().finally(() => {
        if (this.inflight === run) this.inflight = null
      })
      this.inflight = run
      this.inflightGeneration = this.generation
    }

    return this.inflight
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  private schedule(delayMs: number, jitter = true) {
    if (!this.running || !this.feed.isActive()) return

    this.clearTimer()
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        void this.refresh()
      },
      jitter ? jittered(delayMs) : delayMs
    )
  }

  private resolveTarget(): Target | null {
    const { instances, servers } = useDataStore.getState()
    const instance = instances.find((item) => item.id === this.feed.config.instanceId)
    const connection =
      instance && servers.find((server) => server.id === instance.connectionId)

    return instance && connection ? { instance, connection } : null
  }

  /** requested types, minus newer ones the server's sentinel failed to serve */
  private requestTypes(): ServerMetricType[] {
    const { instanceId, types } = this.feed.config
    const optionalUnavailable =
      (optionalTypesUnavailableUntil.get(instanceId) ?? 0) > Date.now()
    return optionalUnavailable
      ? types.filter((type) => CORE_SERVER_METRIC_TYPES.includes(type))
      : types
  }

  /**
   * minutes of history to request
   *
   * after the first response only the time since the last success is asked
   * for, with a minute of slack for samples sentinel writes late
   */
  private requestMinutes(now: number): number {
    const { windowMinutes } = this.feed.config
    if (this.lastSuccessAt === null) return windowMinutes

    const elapsedMinutes = Math.ceil((now - this.lastSuccessAt) / MINUTE_MS) + 1
    return Math.min(windowMinutes, Math.max(1, elapsedMinutes))
  }

  private hasData(): boolean {
    return hasServerMetrics(this.feed.getState().metrics)
  }

  private async run(): Promise<boolean> {
    this.clearTimer()

    if (!useDataStore.getState().hasHydrated) {
      this.schedule(HYDRATION_RETRY_MS, false)
      return false
    }

    const target = this.resolveTarget()
    if (!target) {
      this.feed.setState({
        status: "error",
        error: "This server is no longer available.",
        errorCode: "not-found",
        isRefreshing: false,
      })
      return false
    }

    const { connection, instance } = target
    const now = Date.now()
    if ((unsupportedUntil.get(connection.id) ?? 0) > now) {
      this.feed.setState({
        status: "unsupported",
        error: UNSUPPORTED_MESSAGE,
        errorCode: "unsupported",
        isRefreshing: false,
      })
      return false
    }

    const rateLimitedFor = (rateLimitedUntil.get(connection.id) ?? 0) - now
    if (rateLimitedFor > 0) {
      this.schedule(rateLimitedFor, false)
      return false
    }

    const types = this.requestTypes()
    const controller = new AbortController()
    this.controller = controller
    const state = this.feed.getState()
    this.feed.setState({
      isRefreshing: true,
      status: this.hasData() || state.status === "disabled" ? state.status : "loading",
    })

    try {
      const next = await requestServerMetrics(connection, instance.uuid, {
        minutes: this.requestMinutes(now),
        types,
        signal: controller.signal,
      })
      if (controller.signal.aborted) return false

      // coolify answers null for every type both when metrics are off and when sentinel is unreachable
      if (!types.some((type) => next[type]))
        return await this.handleMissingMetrics(target, controller.signal)

      // empty lists are no new usage, the samples on show only count as last known
      const received = types.filter((type) => hasTypeSamples(next, type))
      if (received.length === 0) {
        const hasData = this.hasData()
        this.feed.setState({
          status: hasData ? "stale" : "loading",
          error: hasData ? "Coolify sent no new samples." : null,
          errorCode: null,
          isRefreshing: false,
          unavailableTypes: [...this.feed.config.types],
        })
        this.schedule(this.intervalMs)
        return false
      }

      const metrics = mergeServerMetrics(
        this.feed.getState().metrics,
        next,
        this.feed.windowMs
      )
      this.lastSuccessAt = now
      this.failureCount = 0
      this.feed.setState({
        metrics,
        usage: serverUsage(metrics),
        status: "live",
        error: null,
        errorCode: null,
        updatedAt: Date.now(),
        isRefreshing: false,
        unavailableTypes: this.feed.config.types.filter(
          (type) => !received.includes(type)
        ),
      })
      this.schedule(this.intervalMs)
      return true
    } catch (error) {
      if (controller.signal.aborted) return false
      return await this.handleError(toServerMetricsError(error), target, types)
    } finally {
      // a newer run may already be in flight, its state is left alone
      const superseded = this.controller !== controller && this.controller !== null
      if (this.controller === controller) this.controller = null
      const current = this.feed.getState()
      if (controller.signal.aborted && !superseded && current.isRefreshing) {
        this.feed.setState({
          isRefreshing: false,
          status: current.status === "loading" ? "idle" : current.status,
        })
      }
    }
  }

  private async sentinelSettings(
    { connection, instance }: Target,
    signal: AbortSignal
  ): Promise<SentinelSettings> {
    const { instanceId } = this.feed.config
    const cached = sentinelSettingsCache.get(instanceId)
    if (cached && Date.now() - cached.checkedAt < SENTINEL_SETTINGS_TTL_MS)
      return cached.settings

    const settings = await requestSentinelSettings(connection, instance.uuid, signal)
    sentinelSettingsCache.set(instanceId, { settings, checkedAt: Date.now() })
    return settings
  }

  private async handleMissingMetrics(
    target: Target,
    signal: AbortSignal
  ): Promise<boolean> {
    let settings: SentinelSettings | null = null
    try {
      settings = await this.sentinelSettings(target, signal)
    } catch (error) {
      if (signal.aborted) return false
      // a rate limit applies to the whole connection, anything else only leaves the settings unknown
      const classified = toServerMetricsError(error)
      if (classified.kind === "rate-limited")
        return this.rateLimited(classified, target.connection)
    }
    if (signal.aborted) return false

    if (settings?.isMetricsEnabled === false) {
      const metrics = emptyServerMetrics()
      this.lastSuccessAt = null
      this.failureCount = 0
      this.feed.setState({
        metrics,
        usage: serverUsage(metrics),
        status: "disabled",
        error: "Metrics are turned off for this server in Coolify.",
        errorCode: null,
        updatedAt: null,
        isRefreshing: false,
      })
      this.schedule(DISABLED_RECHECK_MS)
      return false
    }

    return this.fail(
      new ServerMetricsError(
        "sentinel",
        "Coolify cannot reach Sentinel on this server right now."
      )
    )
  }

  private async handleError(
    error: ServerMetricsError,
    { connection }: Target,
    types: ServerMetricType[]
  ): Promise<boolean> {
    const now = Date.now()

    switch (error.kind) {
      case "unsupported":
        unsupportedUntil.set(connection.id, now + UNSUPPORTED_RECHECK_MS)
        this.feed.setState({
          status: "unsupported",
          error: UNSUPPORTED_MESSAGE,
          errorCode: "unsupported",
          isRefreshing: false,
        })
        return false

      case "sentinel":
        // coolify fails the whole request when an older sentinel lacks disk, network or load
        if (types.some((type) => !CORE_SERVER_METRIC_TYPES.includes(type))) {
          optionalTypesUnavailableUntil.set(
            this.feed.config.instanceId,
            now + OPTIONAL_TYPES_RETRY_MS
          )
          return this.run()
        }
        return this.fail(error)

      case "rate-limited":
        return this.rateLimited(error, connection)

      // retrying cannot fix these, a manual refresh can still try again
      case "unauthorized":
      case "forbidden":
      case "not-found":
      case "invalid":
        this.feed.setState({
          status: this.hasData() ? "stale" : "error",
          error: error.message,
          errorCode: error.kind,
          isRefreshing: false,
        })
        return false

      default:
        return this.fail(error)
    }
  }

  /**
   * hold every feed of the connection until coolify allows requests again
   *
   * a zero or expired hint still waits a moment, so a server that keeps
   * answering 429 is never polled at network speed
   *
   * @param error rate limit error with its retry hint
   * @param connection connection that was limited
   */
  private rateLimited(error: ServerMetricsError, connection: ServerData): false {
    const delay = Math.max(
      MIN_RATE_LIMIT_DELAY_MS,
      error.retryAfterMs ?? MAX_FAILURE_DELAY_MS
    )
    rateLimitedUntil.set(
      connection.id,
      Math.max(rateLimitedUntil.get(connection.id) ?? 0, Date.now() + delay)
    )
    return this.fail(error, delay)
  }

  private fail(error: ServerMetricsError, delayMs?: number): false {
    this.failureCount++
    this.feed.setState({
      status: this.hasData() ? "stale" : "error",
      error: error.message,
      errorCode: error.kind,
      isRefreshing: false,
    })
    this.schedule(delayMs ?? failureDelay(this.failureCount), delayMs === undefined)
    return false
  }
}
