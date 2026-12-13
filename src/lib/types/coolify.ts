/** A resource status reported by Coolify. */
export type ResourceStatus = "running" | "stopped" | "failed" | "unknown"

/** A named container-runtime log stream returned by Coolify. */
export type ResourceLog = {
  /** The resource name, or the sub-resource name for a multi-container service. */
  source: string
  /** The raw log output returned by Coolify. */
  content: string
}

/**
 * A deployed resource whose reported state contributes to the overview health.
 */
export type Resource = {
  id: string
  uuid: string
  name: string
  type: string
  /** The saved Coolify connection this resource was discovered through. */
  connectionId: string
  instanceId: string
  /** The Coolify project and environment that own this resource. */
  projectId: string | null
  projectUuid: string | null
  projectName: string | null
  environmentName: string | null
  /** The unmodified status returned by Coolify. */
  rawStatus: string
  /** Whether the resource can currently be reached by its instance. */
  isReachable: boolean
  status: ResourceStatus
  /** Current container-runtime logs. Services expose one entry per sub-resource. */
  logs: ResourceLog[]
  /** The time the latest log request succeeded, or null when logs are unavailable. */
  logsUpdatedAt: number | null
}

export type ResourceLogsRouteParams = Pick<
  Resource,
  "id" | "uuid" | "name" | "type" | "connectionId" | "instanceId"
>

/**
 * coolify instance
 */
export type Instance = {
  id: string
  uuid: string
  name: string
  description: string
  /** The saved Coolify connection that manages this deployment target. */
  connectionId: string
  isReachable: boolean
}

/** a server metric type collected by sentinel */
export type ServerMetricType = "cpu" | "memory" | "disk" | "network" | "load"

/** a single sentinel sample as [unix ms timestamp, value] */
export type MetricPoint = [timestamp: number, value: number]

/**
 * server metric history as exposed by coolify
 *
 * every series is ordered by time, null means the type was not received
 */
export type ServerMetrics = {
  /** cpu usage in percent */
  cpu: MetricPoint[] | null
  /** memory usage in percent */
  memory: MetricPoint[] | null
  /** disk usage in percent, keyed by mount path */
  disk: Record<string, MetricPoint[]> | null
  /** received and sent bytes per second */
  network: { rx: MetricPoint[]; tx: MetricPoint[] } | null
  /** load averages over 1, 5 and 15 minutes */
  load: { load1: MetricPoint[]; load5: MetricPoint[]; load15: MetricPoint[] } | null
}

/** a single flattened server metric series */
export type ServerMetricKey =
  "cpu" | "memory" | "disk" | "networkRx" | "networkTx" | "load1" | "load5" | "load15"

/** latest server usage, null where a value is unknown */
export type ServerUsage = Record<ServerMetricKey, number | null> & {
  /** mount path the disk value belongs to */
  diskMount: string | null
  /** newest sample time, in unix ms */
  sampledAt: number | null
}

/** summary of a metric series */
export type MetricStats = {
  latest: number
  min: number
  max: number
  average: number
  /** number of samples summarized */
  count: number
}

export enum HealthStatus {
  /** every reachable resource is running and healthy */
  HEALTHY = "Healthy",

  /** infrastructure is reachable, but some resources need attention */
  DEGRADED = "Degraded",

  /** a Coolify connection or deployment target is unreachable */
  UNHEALTHY = "Unhealthy",

  /** not enough information retrieved to decide on a proper status */
  UNKNOWN = "Unknown",
}
