import {
  emptyServerMetrics,
  hasServerMetrics,
  mergeServerMetrics,
  rootMount,
  serverUsage,
} from "@/lib/coolify/metrics"
import { openSshSession, type SshSession, type SshStream } from "@/lib/ssh/client"
import { SshError, toSshError, type SshErrorKind } from "@/lib/ssh/errors"
import {
  createLiveSampleParser,
  hardwareCommand,
  liveSampleMetrics,
  liveSamplerCommand,
  parseHardware,
  parseSentinelHistory,
  sentinelHistoryCommand,
  sentinelHistoryIssue,
  type LiveSample,
} from "@/lib/ssh/metrics"
import {
  failureDelay,
  jittered,
  MINUTE_MS,
  type FeedContext,
  type MetricsTransport,
} from "./shared"

// samples come straight from /proc, so short intervals are cheap
const DEFAULT_SAMPLE_INTERVAL_MS = 2_000
const MIN_SAMPLE_INTERVAL_MS = 1_000

// sentinel history is read through docker, which can be slow on a busy host
const HISTORY_TIMEOUT_MS = 30_000

const HARDWARE_TIMEOUT_MS = 10_000

// failures in a row, with nothing loaded yet, before the coolify api stands in
const FAILURES_BEFORE_FALLBACK = 2

// retrying cannot fix these until the user changes the credential
const PERMANENT_FAILURES: readonly SshErrorKind[] = [
  "ERR_SSH_AUTH",
  "ERR_SSH_KEY",
  "ERR_SSH_HOST_KEY_MISMATCH",
  "ERR_SSH_NOT_CONFIGURED",
  "ERR_SSH_UNAVAILABLE",
]

/**
 * live metrics over ssh
 *
 * the window is first filled from sentinel's history, read through docker
 * like the coolify dashboard does, then a small sampler streams host usage
 * from /proc over one channel. after a reconnect only the gap is read from
 * sentinel again
 */
export class SshMetricsTransport implements MetricsTransport {
  readonly source = "ssh"
  private readonly intervalMs: number
  private session: SshSession | null = null
  private stream: SshStream | null = null
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  /** bumped on every start and stop, so work from an older run is dropped */
  private generation = 0
  private failureCount = 0
  /** device time of the last received sample */
  private lastSampleAt: number | null = null
  /** mount sentinel reports the root disk under, live samples are filed under it too */
  private diskMount: string | null = null

  constructor(private readonly feed: FeedContext) {
    this.intervalMs = Math.max(
      MIN_SAMPLE_INTERVAL_MS,
      feed.config.refreshIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS
    )
  }

  start() {
    this.clearRetry()
    const generation = ++this.generation
    this.feed.setState({ source: "ssh", refreshIntervalMs: this.intervalMs })
    void this.connect(generation)
  }

  stop() {
    this.generation++
    this.clearRetry()
    this.closeChannels()

    const state = this.feed.getState()
    if (state.isRefreshing) {
      this.feed.setState({
        isRefreshing: false,
        status: state.status === "loading" ? "idle" : state.status,
      })
    }
  }

  async refresh(): Promise<boolean> {
    let session = this.session
    let borrowed = false
    try {
      if (!session) {
        session = await openSshSession(this.feed.config.instanceId)
        borrowed = true
      }
      return await this.loadHistory(session, this.generation)
    } catch (error) {
      const failure = toSshError(error)
      this.feed.setState({ error: failure.message, errorCode: failure.code })
      return false
    } finally {
      if (borrowed) session?.release()
    }
  }

  private clearRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  private closeChannels() {
    this.stream?.stop()
    this.stream = null
    this.session?.release()
    this.session = null
  }

  private hasData(): boolean {
    return hasServerMetrics(this.feed.getState().metrics)
  }

  private async connect(generation: number) {
    const state = this.feed.getState()
    this.feed.setState({
      isRefreshing: true,
      status: this.hasData() ? state.status : "loading",
    })

    try {
      const session = await openSshSession(this.feed.config.instanceId)
      if (generation !== this.generation) {
        session.release()
        return
      }
      this.session = session

      // hardware never changes while the app runs, it is read once beside the history
      if (!this.feed.getState().hardware) void this.loadHardware(session, generation)

      await this.loadHistory(session, generation)
      if (generation !== this.generation) return

      const parse = createLiveSampleParser((sample) => this.onSample(sample, generation))
      const stream = await session.stream(liveSamplerCommand(this.intervalMs / 1_000), {
        onLine: parse,
        onEnd: (exitCode) => this.onStreamEnd(generation, exitCode),
      })
      if (generation !== this.generation) {
        stream.stop()
        return
      }
      this.stream = stream
    } catch (error) {
      if (generation === this.generation) this.fail(toSshError(error))
    }
  }

  /**
   * fill the window from sentinel, or only the gap since the last sample
   *
   * a missing or unreachable sentinel is not an error, live samples still flow
   */
  private async loadHistory(session: SshSession, generation: number): Promise<boolean> {
    const { types, windowMinutes } = this.feed.config
    const minutes =
      this.lastSampleAt === null
        ? windowMinutes
        : Math.min(
            windowMinutes,
            Math.max(1, Math.ceil((Date.now() - this.lastSampleAt) / MINUTE_MS) + 1)
          )

    let output: string
    try {
      const result = await session.exec(sentinelHistoryCommand(types, minutes), {
        timeoutMs: HISTORY_TIMEOUT_MS,
      })
      if (generation !== this.generation) return false
      if (result.exitCode !== 0 && !result.stdout.trim()) {
        this.feed.setState({ historyIssue: sentinelHistoryIssue(result.stderr) })
        return false
      }
      output = result.stdout
    } catch (error) {
      if (generation !== this.generation) return false
      // a dropped connection is handled by the live stream, the history is optional
      if (toSshError(error).code === "ERR_SSH_SESSION") throw error
      this.feed.setState({ historyIssue: "failed" })
      return false
    }

    // sentinel answers with empty lists before it collected anything, which is no history yet
    const history = parseSentinelHistory(output, types)
    if (!hasServerMetrics({ ...emptyServerMetrics(), ...history })) {
      this.feed.setState({ historyIssue: "failed" })
      return false
    }

    this.diskMount = rootMount(history.disk ?? null) ?? this.diskMount
    const metrics = mergeServerMetrics(
      this.feed.getState().metrics,
      history,
      this.feed.windowMs
    )
    this.feed.setState({
      metrics,
      usage: serverUsage(metrics),
      status: "live",
      error: null,
      errorCode: null,
      historyIssue: null,
      updatedAt: Date.now(),
      isRefreshing: false,
    })
    return true
  }

  /**
   * read the host's processor and memory, a failure only leaves them unknown
   *
   * @param session open session
   * @param generation run the read belongs to
   */
  private async loadHardware(session: SshSession, generation: number) {
    try {
      const result = await session.exec(hardwareCommand(), {
        timeoutMs: HARDWARE_TIMEOUT_MS,
      })
      if (generation !== this.generation) return
      const hardware = parseHardware(result.stdout)
      if (hardware.cpuCores !== null || hardware.memoryBytes !== null)
        this.feed.setState({ hardware })
    } catch {
      // usage still flows without it
    }
  }

  private onSample(sample: LiveSample, generation: number) {
    if (generation !== this.generation) return

    const types = this.feed.config.types
    const update = liveSampleMetrics(
      { ...sample, diskMount: this.diskMount ?? sample.diskMount },
      types
    )
    // a first block only sets the baseline for rates, it carries no requested value yet
    if (!hasServerMetrics({ ...emptyServerMetrics(), ...update })) return

    const metrics = mergeServerMetrics(
      this.feed.getState().metrics,
      update,
      this.feed.windowMs
    )
    this.lastSampleAt = Date.now()
    this.failureCount = 0
    this.feed.setState({
      metrics,
      usage: serverUsage(metrics),
      status: "live",
      error: null,
      errorCode: null,
      updatedAt: this.lastSampleAt,
      isRefreshing: false,
      unavailableTypes: [],
    })
  }

  private onStreamEnd(generation: number, exitCode: number | null) {
    if (generation !== this.generation) return
    this.stream = null

    // the sampler exits cleanly after its lifetime, carry on with a fresh one
    if (exitCode === 0) {
      this.closeChannels()
      this.start()
      return
    }

    this.fail(new SshError("ERR_SSH_SESSION", "Live updates over SSH stopped."))
  }

  private fail(error: SshError) {
    this.failureCount++
    this.closeChannels()
    this.feed.setState({
      status: this.hasData() ? "stale" : "error",
      error: error.message,
      errorCode: error.code,
      isRefreshing: false,
    })

    if (!this.feed.isActive()) return

    // ssh that cannot supply usage hands over to the coolify api, the credential stays saved
    if (
      PERMANENT_FAILURES.includes(error.code) ||
      (!this.hasData() && this.failureCount >= FAILURES_BEFORE_FALLBACK)
    ) {
      this.feed.fallBack()
      return
    }

    const generation = this.generation
    this.retryTimer = setTimeout(
      () => {
        if (generation === this.generation && this.feed.isActive()) this.start()
      },
      jittered(failureDelay(this.failureCount))
    )
  }
}
