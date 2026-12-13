import {
  emptyServerMetrics,
  hasServerMetrics,
  mergeServerMetrics,
  metricSeries,
  metricStats,
  normalizeMetricTypes,
  SERVER_METRIC_TYPES,
} from "@/lib/coolify/metrics"
import { isSshAvailable } from "@/lib/ssh/client"
import { onSshCredentialChange } from "@/lib/ssh/credentials"
import { sshDestination } from "@/lib/ssh/address"
import { useSshHydration, useSshStore } from "@/lib/stores/ssh"
import type {
  MetricPoint,
  MetricStats,
  ServerMetricKey,
  ServerMetrics,
  ServerMetricType,
} from "@/lib/types/coolify"
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { AppState, type AppStateStatus, type NativeEventSubscription } from "react-native"
import { ApiMetricsTransport } from "./api-transport"
import {
  createState,
  MINUTE_MS,
  type FeedConfig,
  type FeedContext,
  type MetricsTransport,
  type ServerResourcesSource,
  type ServerResourcesState,
} from "./shared"
import { SshMetricsTransport } from "./ssh-transport"

export type { ServerHardware } from "@/lib/ssh/metrics"
export type {
  ServerResourcesSource,
  ServerResourcesState,
  ServerResourcesStatus,
} from "./shared"

// the web dashboard opens on a five minute range
const DEFAULT_WINDOW_MINUTES = 5

const IDLE_FEED_TTL_MS = 10 * MINUTE_MS

// how long a new origin's loading and errors are held back while the previous samples stay on show
const FRESH_ORIGIN_GRACE_MS = 90_000

// an ssh target that could not supply usage is retried after this long, opening the screen again does not
const UNUSABLE_TARGET_COOLDOWN_MS = 5 * MINUTE_MS

export type ServerResourcesOptions = {
  /** starts or pauses live updates without unmounting the consumer */
  enabled?: boolean
  /** metric types to follow, defaults to every type the web dashboard charts */
  types?: readonly ServerMetricType[]
  /** minutes of history to keep, defaults to five like the web dashboard */
  windowMinutes?: number
  /**
   * time between updates
   *
   * defaults to 2 seconds over ssh (at least 1) and to the web dashboard's
   * cadence over the coolify api (at least 5)
   */
  refreshIntervalMs?: number
}

const IDLE_STATE = createState()

const clampWindow = (minutes: number): number =>
  Number.isFinite(minutes) ? Math.max(1, Math.round(minutes)) : DEFAULT_WINDOW_MINUTES

/**
 * where a server's ssh credential points
 *
 * samples and hardware read from one target are never mixed with another's
 *
 * @param instanceId scoped coolify server id
 *
 * @returns target key, null without a credential
 */
const sshTarget = (instanceId: string): string | null => {
  const credential = useSshStore.getState().credentials[instanceId]
  return credential ? sshDestination(credential) : null
}

/**
 * samples another feed already holds, with where they came from
 *
 * `origin` is `ssh:<destination>` or `api`, null before anything was read
 */
type FeedSeed = { metrics: ServerMetrics; origin: string | null }

/**
 * one live metrics stream for a server
 *
 * every consumer with the same options shares a feed, so a screen with a card
 * and a chart still uses a single connection or request per refresh
 */
class ServerResourcesFeed {
  private state: ServerResourcesState
  private readonly listeners = new Set<() => void>()
  private readonly context: FeedContext
  private transport: MetricsTransport | null = null
  private retainCount = 0
  private appIsActive = AppState.currentState === "active"
  private appStateSubscription: NativeEventSubscription | null = null
  private unsubscribeCredentials: (() => void) | null = null
  private unsubscribeHydration: (() => void) | null = null
  private lastUsedAt = Date.now()
  /**
   * where the current samples and hardware came from, `ssh:<destination>` or `api`
   *
   * an ssh address the user typed is not known to be the machine coolify
   * reports on, so samples of one origin never mix with another's
   */
  private dataOrigin: string | null = null
  /** ssh target that could not supply usage, the coolify api stands in until it changes */
  private unusable: { target: string; until: number } | null = null
  private sshRetryTimer: ReturnType<typeof setTimeout> | null = null
  /** samples on show came from the previous origin, the new one starts its history from nothing */
  private freshOrigin = false
  private freshSince = 0

  constructor(
    readonly config: FeedConfig,
    seed?: FeedSeed
  ) {
    const windowMs = config.windowMinutes * MINUTE_MS
    this.state = seed
      ? createState(mergeServerMetrics(emptyServerMetrics(), seed.metrics, windowMs))
      : IDLE_STATE
    // seeded samples keep their origin, so a different one still starts over
    this.dataOrigin = seed?.origin ?? null
    this.context = {
      config,
      windowMs,
      // a new origin's transport never builds on the previous origin's samples
      getState: () =>
        this.freshOrigin ? { ...this.state, metrics: emptyServerMetrics() } : this.state,
      setState: (patch) => this.setState(patch),
      isActive: () => this.isActive,
      fallBack: () => this.fallBack(),
    }
  }

  /** whether nothing has used this feed for a while */
  get isExpired(): boolean {
    return (
      this.retainCount === 0 &&
      this.listeners.size === 0 &&
      Date.now() - this.lastUsedAt > IDLE_FEED_TTL_MS
    )
  }

  private get isActive(): boolean {
    return this.retainCount > 0 && this.appIsActive
  }

  getState = (): ServerResourcesState => this.state

  /**
   * follow state changes
   *
   * @param listener called on every change
   *
   * @returns unsubscribe
   */
  watch = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
      this.lastUsedAt = Date.now()
    }
  }

  /**
   * keep the feed live until released
   *
   * @returns release
   */
  retain = (): (() => void) => {
    this.retainCount++
    if (this.retainCount === 1) this.start()

    let released = false
    return () => {
      if (released) return
      released = true
      this.retainCount--
      this.lastUsedAt = Date.now()
      if (this.retainCount === 0) this.stop()
    }
  }

  /**
   * fetch fresh samples now, also while paused
   *
   * @returns whether fresh samples were received
   */
  refresh = (): Promise<boolean> => {
    const previous = this.transport
    const transport = this.currentTransport()
    // a refresh that switched sources keeps an active feed live with the new one
    if (transport !== previous && this.isActive) transport.start()
    return transport.refresh()
  }

  private setState(patch: Partial<ServerResourcesState>) {
    // the new origin's first samples replace what was on show
    if (patch.metrics) this.freshOrigin = false

    // while the previous samples stay on show, the new origin's loading and errors wait a while
    let applied = patch
    if (this.freshOrigin && Date.now() - this.freshSince < FRESH_ORIGIN_GRACE_MS) {
      const { status: _status, error: _error, errorCode: _errorCode, ...rest } = patch
      applied = rest
    }
    this.state = { ...this.state, ...applied }
    for (const listener of this.listeners) listener()
  }

  /** ssh when the server has a usable credential and the build can use it, the coolify api otherwise */
  private preferredSource(): ServerResourcesSource {
    const target = sshTarget(this.config.instanceId)
    if (
      !isSshAvailable() ||
      target === null ||
      (this.unusable?.target === target && Date.now() < this.unusable.until)
    )
      return "api"
    return "ssh"
  }

  /** stop using ssh for the current target, it cannot supply usage */
  private fallBack() {
    const target = sshTarget(this.config.instanceId)
    if (!target || this.transport?.source !== "ssh") return

    this.unusable = { target, until: Date.now() + UNUSABLE_TARGET_COOLDOWN_MS }
    this.transport.stop()
    this.transport = null
    this.resume()
  }

  /** give ssh another chance once its cool down passes, the api transport never asks */
  private armSshRetry() {
    if (this.sshRetryTimer || !this.unusable || !this.isActive) return
    if (Date.now() >= this.unusable.until) return
    const wait = Math.max(0, this.unusable.until - Date.now())
    this.sshRetryTimer = setTimeout(() => {
      this.sshRetryTimer = null
      if (!this.isActive) return
      this.transport?.stop()
      this.transport = null
      this.resume()
    }, wait)
  }

  private clearSshRetry() {
    if (this.sshRetryTimer) clearTimeout(this.sshRetryTimer)
    this.sshRetryTimer = null
  }

  /**
   * what the feed holds, so another feed can start from it
   *
   * @returns samples with their origin, nothing while the samples on show belong to a previous origin
   */
  seed(): FeedSeed | undefined {
    if (this.freshOrigin || !hasServerMetrics(this.state.metrics)) return undefined
    return { metrics: this.state.metrics, origin: this.dataOrigin }
  }

  /**
   * the transport for the current credential, replacing one of the wrong kind
   * or one kept from a different origin
   */
  private currentTransport(): MetricsTransport {
    const source = this.preferredSource()
    const origin = source === "ssh" ? `ssh:${sshTarget(this.config.instanceId)}` : "api"
    // samples and hardware of another origin may belong to another machine
    const originChanged = this.dataOrigin !== null && this.dataOrigin !== origin
    if (this.transport?.source === source && !originChanged) return this.transport

    // the previous origin's samples stay on show until the new one has its own, its hardware does not
    if (originChanged) {
      this.freshOrigin = true
      this.freshSince = Date.now()
      this.state = { ...this.state, hardware: null }
    }
    this.dataOrigin = origin

    this.transport?.stop()
    this.transport =
      source === "ssh"
        ? new SshMetricsTransport(this.context)
        : new ApiMetricsTransport(this.context)
    this.setState({ source, error: null, errorCode: null, historyIssue: null })
    return this.transport
  }

  private start() {
    this.appIsActive = AppState.currentState === "active"
    this.appStateSubscription = AppState.addEventListener("change", this.onAppStateChange)
    // switch source when ssh is set up, changed or removed while the feed runs
    this.unsubscribeCredentials = onSshCredentialChange((instanceId) => {
      if (instanceId !== this.config.instanceId) return
      // a changed credential gets another chance right away
      this.unusable = null
      this.clearSshRetry()
      this.transport?.stop()
      this.transport = null
      if (this.isActive) this.resume()
    })

    this.resume()
  }

  private stop() {
    this.transport?.stop()
    this.clearSshRetry()
    this.appStateSubscription?.remove()
    this.appStateSubscription = null
    this.unsubscribeCredentials?.()
    this.unsubscribeCredentials = null
    this.unsubscribeHydration?.()
    this.unsubscribeHydration = null
  }

  /** start the transport once the ssh credentials have loaded, they decide which one runs */
  private resume() {
    if (!this.isActive) return

    // a failed load leaves no credential, so the coolify api runs
    if (useSshHydration.getState().status === "loading") {
      this.unsubscribeHydration ??= useSshHydration.subscribe(({ status }) => {
        if (status === "loading") return
        this.unsubscribeHydration?.()
        this.unsubscribeHydration = null
        this.resume()
      })
      return
    }

    this.currentTransport().start()
    this.armSshRetry()
  }

  private onAppStateChange = (nextState: AppStateStatus) => {
    const wasActive = this.appIsActive
    this.appIsActive = nextState === "active"

    if (!this.appIsActive) {
      this.transport?.stop()
      // no wake ups in the background, resuming arms it again
      this.clearSshRetry()
    } else if (!wasActive) this.resume()
  }
}

const feeds = new Map<string, ServerResourcesFeed>()

/**
 * shared feed for a set of options
 *
 * a new window starts from the samples another feed of the same server
 * already holds, then loads the rest
 *
 * @param config feed options
 *
 * @returns feed
 */
const getFeed = (config: FeedConfig): ServerResourcesFeed => {
  for (const [key, feed] of feeds) if (feed.isExpired) feeds.delete(key)

  const key = [
    config.instanceId,
    config.types.join(","),
    config.windowMinutes,
    config.refreshIntervalMs ?? "",
  ].join("|")
  const existing = feeds.get(key)
  if (existing) return existing

  const sibling = [...feeds.values()].find(
    (feed) =>
      feed.config.instanceId === config.instanceId &&
      feed.config.types.join(",") === config.types.join(",") &&
      feed.seed() !== undefined
  )
  const feed = new ServerResourcesFeed(config, sibling?.seed())
  feeds.set(key, feed)
  return feed
}

const noopSubscribe = () => () => {}
const idleSnapshot = () => IDLE_STATE

/**
 * live resource usage of a coolify server
 *
 * with ssh set up for the server, the window is filled from sentinel's
 * history (the data behind the coolify dashboard charts) and then updated
 * every couple of seconds straight from the host. without ssh, coolify's
 * `GET /api/v1/servers/{uuid}/metrics` (coolify 4.8+) is polled at the
 * dashboard's cadence. updates only run while the app is in the foreground
 *
 * @param instanceId id of a coolify server from the data store
 * @param options types, window, cadence and whether updates run
 *
 * @returns metrics, latest usage, status and controls
 */
export const useServerResources = (
  instanceId: string | undefined,
  {
    enabled = true,
    types = SERVER_METRIC_TYPES,
    windowMinutes = DEFAULT_WINDOW_MINUTES,
    refreshIntervalMs,
  }: ServerResourcesOptions = {}
) => {
  const [activeWindow, setActiveWindow] = useState(() => clampWindow(windowMinutes))
  const [isPaused, setIsPaused] = useState(false)

  useEffect(() => setActiveWindow(clampWindow(windowMinutes)), [windowMinutes])

  const typesKey = normalizeMetricTypes(types).join(",")
  const interval = refreshIntervalMs ?? null

  const feed = useMemo(
    () =>
      instanceId
        ? getFeed({
            instanceId,
            types: typesKey.split(",") as ServerMetricType[],
            windowMinutes: activeWindow,
            refreshIntervalMs: interval,
          })
        : null,
    [instanceId, interval, typesKey, activeWindow]
  )

  const state = useSyncExternalStore(
    feed?.watch ?? noopSubscribe,
    feed?.getState ?? idleSnapshot
  )
  const isActive = feed !== null && enabled && !isPaused

  useEffect(() => (feed && isActive ? feed.retain() : undefined), [feed, isActive])

  /**
   * fetch fresh samples now, also while paused
   *
   * @returns whether fresh samples were received
   */
  const refresh = useCallback(
    (): Promise<boolean> => feed?.refresh() ?? Promise.resolve(false),
    [feed]
  )

  /** stop live updates, keeping the samples */
  const pause = useCallback(() => setIsPaused(true), [])

  /** restart live updates */
  const resume = useCallback(() => setIsPaused(false), [])

  /**
   * change how much history is kept
   *
   * @param minutes window length, at least one minute
   */
  const setWindowMinutes = useCallback(
    (minutes: number) => setActiveWindow(clampWindow(minutes)),
    []
  )

  /**
   * one series within the window, ready to chart
   *
   * @param key series name, disk reads the root mount
   *
   * @returns samples ordered by time
   */
  const series = useCallback(
    (key: ServerMetricKey): MetricPoint[] => metricSeries(state.metrics, key),
    [state.metrics]
  )

  /**
   * latest, min, max and average of a series
   *
   * @param key series name
   * @param sinceMs only count this much recent history, defaults to the whole window
   *
   * @returns stats, or null without samples
   */
  const stats = useCallback(
    (key: ServerMetricKey, sinceMs?: number): MetricStats | null =>
      metricStats(metricSeries(state.metrics, key), sinceMs),
    [state.metrics]
  )

  return {
    ...state,
    windowMinutes: activeWindow,
    isLoading: state.status === "loading",
    isLive: isActive && state.status === "live",
    isPaused,
    refresh,
    pause,
    resume,
    setWindowMinutes,
    series,
    stats,
  }
}
