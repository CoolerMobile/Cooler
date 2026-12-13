import Constants from "expo-constants"
import * as Device from "expo-device"
import { File, Paths } from "expo-file-system"
import { Platform } from "react-native"
import { CoolerSsh } from "@/modules/cooler-ssh"

/**
 * terminal performance counters, sampled once a second while output flows
 *
 * development builds log each sample to the console, prefixed with `[ssh-perf]`
 * and holding json, so they can be read back from the metro log
 *
 * release builds made with `EXPO_PUBLIC_SSH_PERF=1` append them as json lines to
 * `Documents/ssh-perf.jsonl` instead, see `scripts/perf-release.ts`
 *
 * with neither on every call returns right away
 */

type Counters = {
  /** native output events received */
  events: number
  /** characters of output received */
  chars: number
  /** ms spent applying output to the emulator */
  writeMs: number
  /** frames published to the view */
  frames: number
  /** ms spent taking snapshots */
  snapshotMs: number
  /** frames the view prepared, and ms spent on them */
  prepared: number
  prepareMs: number
  prepareMaxMs: number
}

const empty = (): Counters => ({
  events: 0,
  chars: 0,
  writeMs: 0,
  frames: 0,
  snapshotMs: 0,
  prepared: 0,
  prepareMs: 0,
  prepareMaxMs: 0,
})

const dev = typeof __DEV__ !== "undefined" && __DEV__

// inlined at build time, so the file sink is dropped from normal release bundles
const release = process.env.EXPO_PUBLIC_SSH_PERF === "1"

const enabled = dev || release

let counters = empty()
let timer: ReturnType<typeof setInterval> | null = null
let idleSeconds = 0

// connected shells, while any is open every second is logged, idle ones included
let sampling = 0
let lastProcess: { at: number; cpuMs: number } | null = null

/** app wide cpu share and memory since the last sample, when the native module reports them */
const processSample = () => {
  const stats = CoolerSsh?.getProcessStats?.()
  if (!stats) return {}

  const now = performance.now()
  const previous = lastProcess
  lastProcess = { at: now, cpuMs: stats.cpuMs }
  return {
    // above 100 means more than one core was busy
    cpuPct: previous
      ? round(((stats.cpuMs - previous.cpuMs) / (now - previous.at)) * 100)
      : null,
    memMb: round(stats.memoryBytes / 1024 / 1024),
    thermal: stats.thermalState,
  }
}

const round = (value: number) => Math.round(value * 100) / 100

/** samples kept in memory before they are appended to the file */
const FLUSH_EVERY = 5
/** file size that moves the log aside to `ssh-perf.1.jsonl` */
const MAX_FILE_BYTES = 5 * 1024 * 1024

/** json lines waiting to be written */
let pending: string[] = []
/** last session header, repeated at the top of a rotated file */
let header: string | null = null
/** set once a write fails, so a broken sink stops costing anything */
let sinkFailed = false

/** perf log inside the app documents directory */
const perfFile = () => new File(Paths.document, "ssh-perf.jsonl")

/** append pending lines to the perf file, rotating it once it grows too large */
const flush = () => {
  if (!release || sinkFailed || pending.length === 0) return
  const lines = pending
  pending = []

  try {
    const file = perfFile()
    if (file.exists && (file.size ?? 0) > MAX_FILE_BYTES) {
      file.moveSync(new File(Paths.document, "ssh-perf.1.jsonl"), { overwrite: true })
      if (header && lines[0] !== header) lines.unshift(header)
    }
    perfFile().write(`${lines.join("\n")}\n`, { append: true })
  } catch {
    sinkFailed = true
  }
}

/**
 * send a json line to the active sinks
 *
 * @param line serialized sample or header
 * @param now write it right away instead of batching
 */
const emit = (line: string, now = false) => {
  if (dev) console.log(`[ssh-perf] ${line}`)
  if (!release) return
  pending.push(line)
  if (now || pending.length >= FLUSH_EVERY) flush()
}

const report = () => {
  const current = counters
  counters = empty()

  const processStats = processSample()

  // stops on its own once output has been quiet for a few seconds, so idle sessions cost nothing
  if (sampling === 0 && current.events === 0 && current.prepared === 0) {
    if (++idleSeconds >= 3 && timer) {
      clearInterval(timer)
      timer = null
      flush()
    }
    return
  }
  idleSeconds = 0

  emit(
    JSON.stringify({
      at: Date.now(),
      events: current.events,
      kb: round(current.chars / 1024),
      writeMs: round(current.writeMs),
      frames: current.frames,
      snapshotMs: round(current.snapshotMs),
      prepared: current.prepared,
      prepareAvgMs: round(current.prepared ? current.prepareMs / current.prepared : 0),
      prepareMaxMs: round(current.prepareMaxMs),
      ...processStats,
    })
  )
}

const ensureTimer = () => {
  idleSeconds = 0
  timer ??= setInterval(report, 1_000)
}

/** record which build and device a run of samples came from */
const writeHeader = () => {
  if (!release) return
  header = JSON.stringify({
    type: "session",
    at: Date.now(),
    build: dev ? "dev" : "release",
    os: Platform.OS,
    osVersion: String(Platform.Version),
    model: Device.modelName ?? null,
    modelId: Device.modelId ?? null,
    appVersion: Constants.expoConfig?.version ?? null,
    hermes:
      typeof (globalThis as { HermesInternal?: unknown }).HermesInternal === "object",
  })
  emit(header, true)
}

/**
 * count a chunk of output applied to the emulator
 *
 * @param chars characters received
 * @param ms time spent applying them
 */
export const recordWrite = (chars: number, ms: number) => {
  if (!enabled) return
  ensureTimer()
  counters.events++
  counters.chars += chars
  counters.writeMs += ms
}

/**
 * count a published frame
 *
 * @param ms time spent taking the snapshot
 */
export const recordFrame = (ms: number) => {
  if (!enabled) return
  counters.frames++
  counters.snapshotMs += ms
}

/**
 * count a frame the view prepared for drawing
 *
 * @param ms time spent building its rows
 */
export const recordPrepare = (ms: number) => {
  if (!enabled) return
  ensureTimer()
  counters.prepared++
  counters.prepareMs += ms
  counters.prepareMaxMs = Math.max(counters.prepareMaxMs, ms)
}

/** whether counters are collected */
export const perfEnabled = enabled

/**
 * sample every second while a shell is connected, idle seconds included
 *
 * @returns stop, call it when the shell closes
 */
export const startSampling = (): (() => void) => {
  if (!enabled) return () => {}
  sampling++
  writeHeader()
  ensureTimer()

  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    sampling = Math.max(0, sampling - 1)
    flush()
  }
}
