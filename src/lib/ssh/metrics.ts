import type { MetricPoint, ServerMetrics, ServerMetricType } from "@/lib/types/coolify"

// coolify separates sentinel responses with an ascii record separator
const RECORD_SEPARATOR = "\x1e"

// the sampler exits on its own after this long, so a lost channel never leaves it running
const SAMPLER_LIFETIME_SECONDS = 60 * 60

/** a host sample read from /proc */
export type LiveSample = {
  /** server time, in unix ms */
  time: number
  /** cpu usage in percent, null on the first sample */
  cpu: number | null
  memory: number | null
  disk: number | null
  diskMount: string | null
  /** bytes per second, null on the first sample */
  rx: number | null
  tx: number | null
  load1: number | null
  load5: number | null
  load15: number | null
}

/** why sentinel history could not be read */
export type SentinelHistoryIssue = "missing" | "permission" | "failed"

/**
 * wrap a script so any login shell runs it with sh
 *
 * the script travels base64 encoded, so quoting rules of bash, zsh or fish
 * never apply to it
 *
 * @param script posix shell script
 *
 * @returns command for an exec channel
 */
export const shellScript = (script: string): string => {
  const bytes = new TextEncoder().encode(script)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)

  return `printf %s ${btoa(binary)} | base64 -d | sh`
}

/**
 * read sentinel's metric history through docker, like coolify does
 *
 * sentinel already holds its api token in its environment, so the token
 * never has to reach the phone. the start of the range is computed on the
 * server, so a skewed phone clock does not shift it
 *
 * @param types metric types to read
 * @param minutes history before now
 *
 * @returns command for an exec channel
 */
export const sentinelHistoryCommand = (
  types: readonly ServerMetricType[],
  minutes: number
): string => {
  const range = Math.max(1, Math.ceil(minutes))

  // longer ranges are averaged into buckets like the web dashboard asks for
  const bucket = range > 60 ? `&bucket_ms=${Math.ceil(range / 1_000) * 60_000}` : ""
  const requests = types
    .map(
      (type) =>
        `curl -sS --max-time 5 -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8888/api/${type}/history?from=$FROM${bucket}"; printf "\\036"`
    )
    .join("; ")

  return shellScript(
    [
      `DOCKER=docker`,
      `[ "$(id -u)" = 0 ] || DOCKER="sudo -n docker"`,
      `FROM=$(date -u -d "@$(( $(date +%s) - ${range * 60} ))" +%Y-%m-%dT%H:%M:%SZ)`,
      `exec $DOCKER exec -e FROM="$FROM" coolify-sentinel sh -c '${requests}'`,
    ].join("\n")
  )
}

/**
 * classify a failed history command
 *
 * @param stderr error output
 *
 * @returns issue
 */
export const sentinelHistoryIssue = (stderr: string): SentinelHistoryIssue => {
  const message = stderr.toLowerCase()
  if (message.includes("no such container") || message.includes("is not running"))
    return "missing"
  if (message.includes("password is required") || message.includes("permission denied"))
    return "permission"
  return "failed"
}

const SERIES_FIELDS: Record<"cpu" | "memory", string> = {
  cpu: "percent",
  memory: "usedPercent",
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * map sentinel rows to samples
 *
 * @param rows sentinel history rows
 * @param field value field
 *
 * @returns samples ordered by time
 */
const rowsToSeries = (rows: Record<string, unknown>[], field: string): MetricPoint[] =>
  rows
    .flatMap<MetricPoint>((row) => {
      const time = Number(row.time)
      const value = Number(row[field] ?? 0)
      if (!Number.isFinite(time) || time <= 0 || !Number.isFinite(value)) return []
      return [[time < 1e12 ? time * 1_000 : time, value]]
    })
    .sort((a, b) => a[0] - b[0])

/**
 * parse the output of `sentinelHistoryCommand`
 *
 * a type sentinel answered with an error, e.g. an older sentinel without
 * disk metrics, is left out
 *
 * @param output command stdout
 * @param types requested types, in command order
 *
 * @returns history of the types sentinel served
 */
export const parseSentinelHistory = (
  output: string,
  types: readonly ServerMetricType[]
): Partial<ServerMetrics> => {
  const responses = output.split(RECORD_SEPARATOR)
  const metrics: Partial<ServerMetrics> = {}

  types.forEach((type, index) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(responses[index]?.trim() ?? "")
    } catch {
      return
    }
    if (!Array.isArray(parsed)) return

    const rows = parsed.filter(isRecord)
    if (type === "cpu" || type === "memory")
      metrics[type] = rowsToSeries(rows, SERIES_FIELDS[type])
    if (type === "network") {
      metrics.network = {
        rx: rowsToSeries(rows, "rxBytesPerSec"),
        tx: rowsToSeries(rows, "txBytesPerSec"),
      }
    }
    if (type === "load") {
      metrics.load = {
        load1: rowsToSeries(rows, "load1"),
        load5: rowsToSeries(rows, "load5"),
        load15: rowsToSeries(rows, "load15"),
      }
    }
    if (type === "disk") {
      const byMount = new Map<string, Record<string, unknown>[]>()
      for (const row of rows) {
        const mount = typeof row.mount === "string" ? row.mount : ""
        // appended in place, a long window can hold tens of thousands of rows
        const mountRows = byMount.get(mount)
        if (mountRows) mountRows.push(row)
        else byMount.set(mount, [row])
      }
      metrics.disk = Object.fromEntries(
        [...byMount].map(([mount, mountRows]) => [
          mount || "/",
          rowsToSeries(mountRows, "usedPercent"),
        ])
      )
    }
  })

  return metrics
}

/**
 * stream host usage straight from /proc
 *
 * each sample is a block from `T` to `E`. virtual interfaces of docker and
 * common cni plugins are left out, so container traffic is not counted twice
 *
 * @param intervalSeconds time between samples
 *
 * @returns command for an exec channel
 */
export const liveSamplerCommand = (intervalSeconds: number): string => {
  const interval = Math.max(1, Math.round(intervalSeconds))
  const iterations = Math.ceil(SAMPLER_LIFETIME_SECONDS / interval)

  return shellScript(
    [
      `trap 'exit 0' HUP PIPE TERM`,
      `i=0`,
      `while [ "$i" -lt ${iterations} ]; do`,
      `  printf 'T %s\\n' "$(date +%s)"`,
      `  head -n 1 /proc/stat`,
      `  grep -E '^(MemTotal|MemAvailable):' /proc/meminfo`,
      `  printf 'L %s\\n' "$(cut -d ' ' -f 1-3 /proc/loadavg)"`,
      `  awk 'NR > 2 { sub(/:/, " "); if ($1 != "lo" && $1 !~ /^(veth|docker|br-|virbr|cni|flannel|cali|tun|wg)/) { rx += $2; tx += $10 } } END { printf "N %.0f %.0f\\n", rx, tx }' /proc/net/dev`,
      `  df -P / | awk 'NR == 2 { sub(/%/, "", $5); printf "D %s %s\\n", $5, $6 }'`,
      `  echo E`,
      `  i=$((i + 1))`,
      `  sleep ${interval}`,
      `done`,
    ].join("\n")
  )
}

type RawSample = {
  time: number
  cpuTotal: number | null
  cpuIdle: number | null
  memTotal: number | null
  memAvailable: number | null
  load: [number, number, number] | null
  rx: number | null
  tx: number | null
  disk: number | null
  diskMount: string | null
}

const emptyRaw = (time: number): RawSample => ({
  time,
  cpuTotal: null,
  cpuIdle: null,
  memTotal: null,
  memAvailable: null,
  load: null,
  rx: null,
  tx: null,
  disk: null,
  diskMount: null,
})

const round = (value: number) => Math.round(value * 100) / 100

/**
 * turn sampler output into usage samples
 *
 * cpu and network rates need two samples, so the first sample leaves them null
 *
 * @param onSample called for every complete sample
 *
 * @returns line consumer
 */
export const createLiveSampleParser = (onSample: (sample: LiveSample) => void) => {
  let current: RawSample | null = null
  let previous: RawSample | null = null

  const complete = (raw: RawSample) => {
    const elapsedSeconds = previous ? (raw.time - previous.time) / 1_000 : 0
    const rate = (now: number | null, before: number | null | undefined) =>
      now !== null && before != null && elapsedSeconds > 0 && now >= before
        ? Math.round((now - before) / elapsedSeconds)
        : null

    let cpu: number | null = null
    if (
      previous?.cpuTotal != null &&
      previous.cpuIdle != null &&
      raw.cpuTotal !== null &&
      raw.cpuIdle !== null
    ) {
      const total = raw.cpuTotal - previous.cpuTotal
      const idle = raw.cpuIdle - previous.cpuIdle
      if (total > 0)
        cpu = round(Math.min(100, Math.max(0, ((total - idle) / total) * 100)))
    }

    onSample({
      time: raw.time,
      cpu,
      memory:
        raw.memTotal && raw.memAvailable !== null
          ? round(((raw.memTotal - raw.memAvailable) / raw.memTotal) * 100)
          : null,
      disk: raw.disk,
      diskMount: raw.diskMount,
      rx: rate(raw.rx, previous?.rx),
      tx: rate(raw.tx, previous?.tx),
      load1: raw.load?.[0] ?? null,
      load5: raw.load?.[1] ?? null,
      load15: raw.load?.[2] ?? null,
    })
    previous = raw
  }

  return (line: string) => {
    const [tag, ...fields] = line.trim().split(/\s+/)
    const numbers = fields.map(Number)

    if (tag === "T") {
      const seconds = numbers[0]
      current = Number.isFinite(seconds) && seconds > 0 ? emptyRaw(seconds * 1_000) : null
      return
    }
    if (!current) return

    switch (tag) {
      case "cpu": {
        // user nice system idle iowait irq softirq steal, guest time is already part of user
        const counters = numbers
          .slice(0, 8)
          .map((value) => (Number.isFinite(value) ? value : 0))
        current.cpuTotal = counters.reduce((sum, value) => sum + value, 0)
        current.cpuIdle = (counters[3] ?? 0) + (counters[4] ?? 0)
        break
      }
      case "MemTotal:":
        current.memTotal = Number.isFinite(numbers[0]) ? numbers[0] : null
        break
      case "MemAvailable:":
        current.memAvailable = Number.isFinite(numbers[0]) ? numbers[0] : null
        break
      case "L":
        if (numbers.length >= 3 && numbers.every(Number.isFinite)) {
          current.load = [numbers[0], numbers[1], numbers[2]]
        }
        break
      case "N":
        current.rx = Number.isFinite(numbers[0]) ? numbers[0] : null
        current.tx = Number.isFinite(numbers[1]) ? numbers[1] : null
        break
      case "D":
        current.disk = Number.isFinite(numbers[0]) ? numbers[0] : null
        current.diskMount = fields[1] ?? null
        break
      case "E":
        complete(current)
        current = null
        break
    }
  }
}

/**
 * a live sample as a metrics update
 *
 * @param sample live sample
 * @param types requested types
 *
 * @returns history update holding the sample
 */
export const liveSampleMetrics = (
  sample: LiveSample,
  types: readonly ServerMetricType[]
): Partial<ServerMetrics> => {
  const point = (value: number | null): MetricPoint[] =>
    value === null ? [] : [[sample.time, value]]
  const metrics: Partial<ServerMetrics> = {}

  if (types.includes("cpu") && sample.cpu !== null) metrics.cpu = point(sample.cpu)
  if (types.includes("memory") && sample.memory !== null)
    metrics.memory = point(sample.memory)
  if (types.includes("disk") && sample.disk !== null)
    metrics.disk = { [sample.diskMount ?? "/"]: point(sample.disk) }
  if (types.includes("network") && sample.rx !== null && sample.tx !== null) {
    metrics.network = { rx: point(sample.rx), tx: point(sample.tx) }
  }
  if (types.includes("load") && sample.load1 !== null) {
    metrics.load = {
      load1: point(sample.load1),
      load5: point(sample.load5),
      load15: point(sample.load15),
    }
  }

  return metrics
}

/** what a host is built from, null where it could not be read */
export type ServerHardware = {
  /** processor model without vendor marks, such as `AMD EPYC 7763` */
  cpuModel: string | null
  /** logical cores online */
  cpuCores: number | null
  /** memory the kernel manages, in bytes */
  memoryBytes: number | null
  /** machine architecture, such as `x86_64` or `aarch64` */
  architecture: string | null
}

/**
 * read the host's hardware once
 *
 * arm hosts often leave the model out of /proc/cpuinfo, lscpu fills it in
 *
 * @returns command for an exec channel
 */
export const hardwareCommand = (): string =>
  shellScript(
    [
      `printf 'C %s\\n' "$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null)"`,
      `grep -m 1 -E '^(model name|cpu model)[[:space:]]*:' /proc/cpuinfo 2>/dev/null | sed 's/^[^:]*:[[:space:]]*/M /'`,
      `command -v lscpu >/dev/null 2>&1 && lscpu 2>/dev/null | grep -m 1 '^Model name:' | sed 's/^Model name:[[:space:]]*/m /'`,
      `grep -m 1 '^MemTotal:' /proc/meminfo 2>/dev/null`,
      `printf 'A %s\\n' "$(uname -m 2>/dev/null)"`,
    ].join("\n")
  )

/**
 * shorten a processor model to what a person reads
 *
 * trademark marks, clock speeds, core counts and generic words are dropped,
 * `AMD EPYC 7763 64-Core Processor` becomes `AMD EPYC 7763`
 *
 * @param model model as the kernel reports it
 *
 * @returns short model, null when nothing meaningful is left
 */
export const cleanCpuModel = (model: string): string | null => {
  const cleaned = model
    // trademark marks and qemu notes such as `(Skylake, IBRS)`
    .replace(/\([^)]*\)/g, "")
    .replace(/@\s*[\d.]+\s*[GM]Hz/gi, "")
    .replace(/\b\d+-Core\b/gi, "")
    .replace(/\bwith Radeon.*$/i, "")
    .replace(/\b(CPU|Processor)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim()
  return cleaned || null
}

/**
 * read the output of `hardwareCommand`
 *
 * @param output command output
 *
 * @returns hardware, null fields where a value was missing
 */
export const parseHardware = (output: string): ServerHardware => {
  let cpuInfoModel: string | null = null
  let lscpuModel: string | null = null
  const hardware: ServerHardware = {
    cpuModel: null,
    cpuCores: null,
    memoryBytes: null,
    architecture: null,
  }

  for (const line of output.split("\n")) {
    const [tag, ...rest] = line.trim().split(/\s+/)
    const value = rest.join(" ")
    if (!value) continue

    switch (tag) {
      case "C": {
        const cores = Number(value)
        if (Number.isInteger(cores) && cores > 0) hardware.cpuCores = cores
        break
      }
      case "M":
        cpuInfoModel ??= cleanCpuModel(value)
        break
      case "m":
        lscpuModel ??= cleanCpuModel(value)
        break
      case "MemTotal:": {
        const kilobytes = Number(rest[0])
        if (Number.isFinite(kilobytes) && kilobytes > 0)
          hardware.memoryBytes = kilobytes * 1_024
        break
      }
      case "A":
        hardware.architecture = value
        break
    }
  }

  // cpuinfo has no model on most arm hosts, lscpu names their cores instead
  hardware.cpuModel = cpuInfoModel ?? lscpuModel
  return hardware
}
