import { describe, expect, test } from "bun:test"
import {
  formatTable,
  parseMarkers,
  parseSamples,
  phaseSamples,
  summarize,
  summarizeRun,
  type Sample,
} from "../scripts/perf-release"

/**
 * build a sample with quiet defaults
 *
 * @param at time it was logged
 * @param extra fields to override
 *
 * @returns {Sample} sample
 */
const sample = (at: number, extra: Partial<Sample> = {}): Sample => ({
  at,
  events: 0,
  kb: 0,
  writeMs: 0,
  frames: 0,
  snapshotMs: 0,
  prepared: 0,
  prepareAvgMs: 0,
  prepareMaxMs: 0,
  ...extra,
})

const MARKERS = [
  "start idle 1000",
  "end idle 4000",
  "start flood 4000",
  "end flood 6000",
  "start broken 7000",
  "done 7000",
].join("\n")

describe("perf release analysis", () => {
  test("reads complete phases from the markers log", () => {
    expect(parseMarkers(MARKERS)).toEqual([
      { name: "idle", start: 1000, end: 4000 },
      { name: "flood", start: 4000, end: 6000 },
    ])
  })

  test("reads json lines and metro log lines alike", () => {
    const text = [
      JSON.stringify({ type: "session", at: 10, build: "release", os: "ios" }),
      JSON.stringify(sample(3000, { kb: 1 })),
      "not json",
      `LOG  [ssh-perf] ${JSON.stringify(sample(2000, { kb: 2 }))}`,
      "",
    ].join("\n")
    const { samples, sessions } = parseSamples(text)

    expect(sessions).toHaveLength(1)
    expect(sessions[0].build).toBe("release")
    expect(samples.map((row) => row.at)).toEqual([2000, 3000])
  })

  test("assigns each sample to the second before it was logged", () => {
    const samples = [sample(1400), sample(1600), sample(4400), sample(4600)]
    const [idle, flood] = parseMarkers(MARKERS)

    expect(phaseSamples(samples, idle).map((row) => row.at)).toEqual([1600, 4400])
    expect(phaseSamples(samples, flood).map((row) => row.at)).toEqual([4600])
    // phone clock behind the server by a second
    expect(phaseSamples(samples, flood, 1000).map((row) => row.at)).toEqual([4400, 4600])
  })

  test("summarizes a phase", () => {
    const rows = [
      sample(5000, {
        kb: 512,
        events: 10,
        frames: 30,
        writeMs: 4,
        prepared: 30,
        prepareAvgMs: 1,
        prepareMaxMs: 3,
        cpuPct: null,
        memMb: 100,
        thermal: 0,
      }),
      sample(6000, {
        kb: 1536,
        events: 30,
        frames: 10,
        writeMs: 6,
        prepared: 10,
        prepareAvgMs: 5,
        prepareMaxMs: 9,
        cpuPct: 40,
        memMb: 120,
        thermal: 1,
      }),
    ]
    const summary = summarize("flood", rows, 2000)

    expect(summary).toEqual({
      name: "flood",
      durationMs: 2000,
      samples: 2,
      cpuAvg: 40,
      cpuMax: 40,
      memStart: 100,
      memMax: 120,
      memEnd: 120,
      mb: 2,
      events: 40,
      frames: 40,
      emulatorMs: 10,
      prepareAvgMs: 2,
      prepareMaxMs: 9,
      mbPerSecond: 1,
      thermalMax: 1,
    })
  })

  test("skips throughput for idle and adds a total row", () => {
    const samples = [sample(2000, { kb: 1024 }), sample(5000, { kb: 2048 })]
    const summaries = summarizeRun(samples, parseMarkers(MARKERS))

    expect(summaries.map((row) => row.name)).toEqual(["idle", "flood", "total"])
    expect(summaries[0].mbPerSecond).toBeNull()
    expect(summaries[1].mbPerSecond).toBe(1)
    expect(summaries[2].mb).toBe(3)
    expect(summarize("empty", [], 1000).cpuAvg).toBeNull()

    const table = formatTable(summaries).split("\n")
    expect(table).toHaveLength(5)
    expect(table[0]).toStartWith("phase")
  })
})
