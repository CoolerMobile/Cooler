import { describe, expect, test } from "bun:test"
import { runBenchmarks } from "../scripts/bench-terminal"

/**
 * budgets for the terminal pipeline
 *
 * measured here on a desktop engine, hermes on a phone runs this kind of code
 * roughly 10 to 20 times slower. each budget keeps per frame work inside one
 * 60hz frame (16.7ms) on a phone even at that factor, with headroom
 */
const BUDGETS = {
  tuiFrameMs: 0.8,
  frameFullRedrawMs: 0.8,
  frameAfterKeystrokeMs: 0.25,
  bulkMbPerSecond: 5,
}

describe("terminal performance", () => {
  test("stays within its frame budgets", () => {
    // best of three, so a busy machine does not fail the run
    const runs = [runBenchmarks(), runBenchmarks(), runBenchmarks()]
    const best = {
      tuiFrameMs: Math.min(...runs.map((run) => run.tuiFrameMs)),
      frameFullRedrawMs: Math.min(...runs.map((run) => run.frameFullRedrawMs)),
      frameAfterKeystrokeMs: Math.min(...runs.map((run) => run.frameAfterKeystrokeMs)),
      bulkMbPerSecond: Math.max(...runs.map((run) => run.bulkMbPerSecond)),
    }

    expect(best.tuiFrameMs).toBeLessThan(BUDGETS.tuiFrameMs)
    expect(best.frameFullRedrawMs).toBeLessThan(BUDGETS.frameFullRedrawMs)
    expect(best.frameAfterKeystrokeMs).toBeLessThan(BUDGETS.frameAfterKeystrokeMs)
    expect(best.bulkMbPerSecond).toBeGreaterThan(BUDGETS.bulkMbPerSecond)
  })
})
