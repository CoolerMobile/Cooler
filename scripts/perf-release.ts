import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/**
 * release build terminal performance runs
 *
 * builds a release app that writes `[ssh-perf]` samples to
 * `Documents/ssh-perf.jsonl` in its container (see src/lib/ssh/perf.ts), pulls
 * that file off the phone and splits it into the benchmark phases recorded on
 * the server by /tmp/cooler-bench/run.sh
 *
 *   COOLER_PERF_DEVICE=<udid> bun scripts/perf-release.ts build
 *   COOLER_PERF_DEVICE=<udid> bun scripts/perf-release.ts pull [destination.jsonl]
 *   bun scripts/perf-release.ts analyze <samples.jsonl...> [--markers markers.log] [--offset ms]
 *
 * `xcrun devicectl list devices` shows the udid of a connected phone
 */

const root = join(import.meta.dir, "..")

/**
 * phone the release build is installed on
 *
 * @returns {string} udid from `COOLER_PERF_DEVICE`, exits when it is missing
 */
const device = (): string => {
  const udid = process.env.COOLER_PERF_DEVICE?.trim()
  if (udid) return udid
  console.error("Set COOLER_PERF_DEVICE to the phone's UDID (see `xcrun devicectl list devices`).")
  process.exit(1)
}
/** app bundle id, the container to read from */
export const BUNDLE_ID = "app.getcooler.Cooler"
/** perf log path relative to the app data container */
export const PERF_PATH = "Documents/ssh-perf.jsonl"
/** rotated perf log, written once the main one passes 5 MB */
export const PERF_ROTATED_PATH = "Documents/ssh-perf.1.jsonl"

/** one second of terminal counters, as written by src/lib/ssh/perf.ts */
export type Sample = {
  at: number
  events: number
  kb: number
  writeMs: number
  frames: number
  snapshotMs: number
  prepared: number
  prepareAvgMs: number
  prepareMaxMs: number
  cpuPct?: number | null
  memMb?: number
  thermal?: number
}

/** header written whenever a shell starts sampling */
export type Session = {
  type: "session"
  at: number
  build?: string
  os?: string
  osVersion?: string
  model?: string | null
  appVersion?: string | null
}

/** benchmark phase as recorded in markers.log */
export type Phase = { name: string; start: number; end: number }

/** per phase numbers printed in the table */
export type Summary = {
  name: string
  durationMs: number
  samples: number
  cpuAvg: number | null
  cpuMax: number | null
  memStart: number | null
  memMax: number | null
  memEnd: number | null
  mb: number
  events: number
  frames: number
  emulatorMs: number
  prepareAvgMs: number
  prepareMaxMs: number
  mbPerSecond: number | null
  thermalMax: number | null
}

/**
 * read phases from the server markers log
 *
 * @param text markers.log contents, lines like `start idle <ms>` and `end idle <ms>`
 *
 * @returns {Phase[]} phases with both ends recorded, in the order they started
 */
export const parseMarkers = (text: string): Phase[] => {
  const found = new Map<string, { start?: number; end?: number }>()
  for (const line of text.split("\n")) {
    const [kind, name, at] = line.trim().split(/\s+/)
    if ((kind !== "start" && kind !== "end") || !name || !at) continue
    const value = Number(at)
    if (!Number.isFinite(value)) continue
    const phase = found.get(name) ?? {}
    phase[kind] ??= value
    found.set(name, phase)
  }

  const phases: Phase[] = []
  for (const [name, { start, end }] of found) {
    if (start !== undefined && end !== undefined) phases.push({ name, start, end })
  }
  return phases
}

/**
 * read samples and session headers
 *
 * takes the release json lines file as well as a metro log, where each sample
 * sits after an `[ssh-perf]` prefix
 *
 * @param text file contents
 *
 * @returns {{ samples: Sample[], sessions: Session[] }} samples sorted by time
 */
export const parseSamples = (text: string) => {
  const samples: Sample[] = []
  const sessions: Session[] = []

  for (const line of text.split("\n")) {
    let json = line.trim()
    const prefix = json.indexOf("[ssh-perf] ")
    if (prefix !== -1) {
      const match = /\[ssh-perf\] (\{.*?\})(?:"|\\n|$)/.exec(json)
      if (!match) continue
      json = match[1].replaceAll('\\"', '"')
    }
    if (!json.startsWith("{")) continue

    let row: Record<string, unknown>
    try {
      row = JSON.parse(json)
    } catch {
      continue
    }
    if (typeof row.at !== "number") continue
    if (row.type === "session") sessions.push(row as Session)
    else if (typeof row.events === "number") samples.push(row as Sample)
  }

  samples.sort((a, b) => a.at - b.at)
  return { samples, sessions }
}

/**
 * samples that belong to a phase
 *
 * each sample covers the second before it was logged, so its midpoint is used
 *
 * @param samples all samples
 * @param phase phase to select
 * @param offset ms added to phone times to line them up with server times
 *
 * @returns {Sample[]} samples inside the phase
 */
export const phaseSamples = (samples: Sample[], phase: Phase, offset = 0): Sample[] =>
  samples.filter((sample) => {
    const middle = sample.at + offset - 500
    return middle >= phase.start && middle <= phase.end
  })

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

/**
 * summarize one phase
 *
 * @param name phase name
 * @param rows samples inside the phase
 * @param durationMs phase length measured on the server
 * @param withRate whether to report throughput, off for idle phases
 *
 * @returns {Summary} phase numbers
 */
export const summarize = (
  name: string,
  rows: Sample[],
  durationMs: number,
  withRate = true
): Summary => {
  const cpu = rows.map((row) => row.cpuPct).filter((value) => typeof value === "number")
  const mem = rows.map((row) => row.memMb).filter((value) => typeof value === "number")
  const thermal = rows
    .map((row) => row.thermal)
    .filter((value) => typeof value === "number")
  const prepared = sum(rows.map((row) => row.prepared))
  const mb = sum(rows.map((row) => row.kb)) / 1024

  return {
    name,
    durationMs,
    samples: rows.length,
    cpuAvg: cpu.length ? sum(cpu) / cpu.length : null,
    cpuMax: cpu.length ? Math.max(...cpu) : null,
    memStart: mem.length ? mem[0] : null,
    memMax: mem.length ? Math.max(...mem) : null,
    memEnd: mem.length ? mem[mem.length - 1] : null,
    mb,
    events: sum(rows.map((row) => row.events)),
    frames: sum(rows.map((row) => row.frames)),
    emulatorMs: sum(rows.map((row) => row.writeMs)),
    // weighted by frames, a busy second counts more than a quiet one
    prepareAvgMs: prepared
      ? sum(rows.map((row) => row.prepareAvgMs * row.prepared)) / prepared
      : 0,
    prepareMaxMs: rows.length ? Math.max(...rows.map((row) => row.prepareMaxMs)) : 0,
    mbPerSecond: withRate && durationMs > 0 ? mb / (durationMs / 1_000) : null,
    thermalMax: thermal.length ? Math.max(...thermal) : null,
  }
}

/**
 * summarize every phase plus the whole run
 *
 * @param samples all samples
 * @param phases phases from the markers log
 * @param offset ms added to phone times to line them up with server times
 *
 * @returns {Summary[]} one summary per phase, then `total`
 */
export const summarizeRun = (
  samples: Sample[],
  phases: Phase[],
  offset = 0
): Summary[] => {
  const summaries = phases.map((phase) =>
    summarize(
      phase.name,
      phaseSamples(samples, phase, offset),
      phase.end - phase.start,
      phase.name !== "idle"
    )
  )
  if (phases.length > 0) {
    const total: Phase = {
      name: "total",
      start: Math.min(...phases.map((phase) => phase.start)),
      end: Math.max(...phases.map((phase) => phase.end)),
    }
    summaries.push(
      summarize(
        "total",
        phaseSamples(samples, total, offset),
        total.end - total.start,
        false
      )
    )
  }
  return summaries
}

const fixed = (value: number | null, digits = 1) =>
  value === null ? "-" : value.toFixed(digits)

/**
 * render summaries as an aligned text table
 *
 * @param summaries phase summaries
 *
 * @returns {string} table
 */
export const formatTable = (summaries: Summary[]): string => {
  const header = [
    "phase",
    "dur s",
    "samples",
    "cpu avg %",
    "cpu max %",
    "mem start",
    "mem max",
    "mem end",
    "MB",
    "events",
    "frames",
    "emu ms",
    "prep avg",
    "prep max",
    "MB/s",
    "thermal",
  ]
  const rows = summaries.map((summary) => [
    summary.name,
    (summary.durationMs / 1_000).toFixed(1),
    String(summary.samples),
    fixed(summary.cpuAvg),
    fixed(summary.cpuMax),
    fixed(summary.memStart),
    fixed(summary.memMax),
    fixed(summary.memEnd),
    summary.mb.toFixed(2),
    String(summary.events),
    String(summary.frames),
    summary.emulatorMs.toFixed(1),
    summary.prepareAvgMs.toFixed(2),
    summary.prepareMaxMs.toFixed(2),
    fixed(summary.mbPerSecond, 2),
    summary.thermalMax === null ? "-" : String(summary.thermalMax),
  ])

  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column].length))
  )
  const line = (cells: string[]) =>
    cells
      .map((cell, column) =>
        column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column])
      )
      .join("  ")
  return [
    line(header),
    line(widths.map((width) => "-".repeat(width))),
    ...rows.map(line),
  ].join("\n")
}

/**
 * run a command from the repo root with its output shown
 *
 * @param command command and arguments
 * @param env extra environment
 *
 * @returns {boolean} whether it succeeded
 */
const run = (command: string[], env: Record<string, string> = {}): boolean => {
  console.info(
    `$ ${Object.entries(env)
      .map(([key, value]) => `${key}=${value} `)
      .join("")}${command.join(" ")}`
  )
  return Bun.spawnSync(command, {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "inherit",
    stderr: "inherit",
  }).success
}

/** metro transform cache, shared by every bundle built on this machine */
const metroCache = join(tmpdir(), "metro-cache")

/**
 * build and install the release app with the perf log enabled
 *
 * metro does not key its cache on `EXPO_PUBLIC_*` values, so a cached perf.ts
 * would silently drop the flag, and a flagged one would leak the file sink into
 * the next store build. the bundle is built with a reset cache and the cache is
 * wiped again afterwards
 */
const build = () => {
  // extensions need a development profile before expo run can sign them
  if (!run(["bun", "scripts/provision-ios.ts"])) process.exit(1)
  let ok = false
  try {
    ok = run(
      ["bunx", "expo", "run:ios", "--configuration", "Release", "--device", device()],
      // read by react-native-xcode.sh when xcode bundles the js
      { EXPO_PUBLIC_SSH_PERF: "1", EXTRA_PACKAGER_ARGS: "--reset-cache" }
    )
  } finally {
    rmSync(metroCache, { recursive: true, force: true })
    console.info(`Cleared ${metroCache} so later builds do not reuse the flagged bundle.`)
  }
  if (!ok) process.exit(1)
  console.info(`\nSamples are written to ${PERF_PATH} in the ${BUNDLE_ID} container.`)
  console.info("Run the benchmark, then: bun scripts/perf-release.ts pull")
}

/**
 * copy a file out of the app container
 *
 * @param source path inside the container
 * @param destination local path
 *
 * @returns {boolean} whether it was copied
 */
const copyFromDevice = (source: string, destination: string): boolean => {
  mkdirSync(dirname(destination), { recursive: true })
  return run([
    "xcrun",
    "devicectl",
    "device",
    "copy",
    "from",
    "--device",
    device(),
    "--domain-type",
    "appDataContainer",
    "--domain-identifier",
    BUNDLE_ID,
    "--source",
    source,
    "--destination",
    destination,
  ])
}

/**
 * pull the perf log, and the rotated one when present
 *
 * @param destination local path, defaults to artifacts/perf
 */
const pull = (destination?: string) => {
  const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19)
  const target = destination ?? join(root, "artifacts", "perf", `ssh-perf-${stamp}.jsonl`)
  if (!copyFromDevice(PERF_PATH, target)) process.exit(1)

  const rotated = target.replace(/\.jsonl$/, "") + ".1.jsonl"
  if (!copyFromDevice(PERF_ROTATED_PATH, rotated)) {
    console.info("No rotated log on the device, that is fine.")
  }
  console.info(`\nPulled to ${target}`)
  console.info(`Analyze with: bun scripts/perf-release.ts analyze ${target}`)
}

/**
 * print the per phase table
 *
 * @param args sample files, `--markers <path>` and `--offset <ms>`
 */
const analyze = (args: string[]) => {
  const files: string[] = []
  let markersPath: string | undefined
  let offset = 0
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--markers") markersPath = args[++index]
    else if (args[index] === "--offset") offset = Number(args[++index])
    else files.push(args[index])
  }
  if (files.length === 0 || !Number.isFinite(offset)) {
    console.error(
      "Usage: bun scripts/perf-release.ts analyze <samples.jsonl...> [--markers markers.log] [--offset ms]"
    )
    process.exit(1)
  }

  let markers: string
  if (markersPath) {
    markers = readFileSync(markersPath, "utf8")
  } else {
    // read only, the benchmark server runs production databases
    const result = Bun.spawnSync(
      ["ssh", "-o", "BatchMode=yes", "vps", "cat", "/tmp/cooler-bench/markers.log"],
      { stdout: "pipe", stderr: "pipe" }
    )
    if (!result.success) {
      console.error(
        `Could not read markers from the vps: ${result.stderr.toString().trim()}`
      )
      process.exit(1)
    }
    markers = result.stdout.toString()
  }

  const missing = files.filter((file) => !existsSync(file))
  if (missing.length > 0) {
    console.error(`Missing: ${missing.join(", ")}`)
    process.exit(1)
  }

  const { samples, sessions } = parseSamples(
    files.map((file) => readFileSync(file, "utf8")).join("\n")
  )
  const phases = parseMarkers(markers)
  if (phases.length === 0) {
    console.error("No complete phases in the markers log.")
    process.exit(1)
  }

  const first = Math.min(...phases.map((phase) => phase.start))
  const last = Math.max(...phases.map((phase) => phase.end))
  const around = samples.filter(
    (sample) =>
      sample.at + offset >= first - 60_000 && sample.at + offset <= last + 30_000
  )
  const session = sessions.filter((entry) => entry.at + offset <= last).at(-1)

  if (session) {
    console.info(
      `session ${new Date(session.at).toISOString()}  build ${session.build ?? "?"}  ${session.os ?? "?"} ${session.osVersion ?? ""}  ${session.model ?? ""}  app ${session.appVersion ?? "?"}`
    )
  }
  console.info(`${samples.length} samples in file, ${around.length} around the run\n`)
  console.info(formatTable(summarizeRun(samples, phases, offset)))
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  if (command === "build") build()
  else if (command === "pull") pull(args[0])
  else if (command === "analyze") analyze(args)
  else {
    console.error("Usage: bun scripts/perf-release.ts <build|pull|analyze> [...]")
    process.exit(1)
  }
}
