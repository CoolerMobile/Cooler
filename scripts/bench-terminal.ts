import {
  createSpanCache,
  selectionRanges,
  TerminalEmulator,
  type TerminalSnapshot,
} from "@/lib/ssh/terminal"
import { createRowEncoder } from "@/lib/ssh/theme"

/**
 * terminal pipeline benchmarks
 *
 * measures what the ssh screen does for each chunk of output and each drawn
 * frame, so regressions show up before they reach a phone's battery
 *
 * run with `bun scripts/bench-terminal.ts`
 */

const COLS = 45
const ROWS = 40
// drawn lines, matches the terminal view
const DRAWN = 400

/** a full screen frame like htop or lazydocker draws, colored and cursor positioned */
export const tuiFrame = (frame: number): string => {
  let out = "\x1b[H"
  for (let row = 1; row <= ROWS; row++) {
    const selected = row === 5 + (frame % 30)
    out += `\x1b[${row};1H${selected ? "\x1b[30;46m" : "\x1b[0m"}`
    out += `\x1b[36m${String(frame * 7 + row).padStart(6)}\x1b[39m root  `
    out += `\x1b[32m${((frame * row) % 100).toFixed(1).padStart(5)}%\x1b[0m `
    out += "process-name-"
      .concat(String(row))
      .padEnd(COLS - 22)
      .slice(0, COLS - 22)
    out += "\x1b[K"
  }
  return out
}

/** a block of plain log lines, like cat or a build */
export const logLines = (count: number): string => {
  let out = ""
  for (let line = 0; line < count; line++) {
    out += `2026-12-13T12:00:${String(line % 60).padStart(2, "0")}Z info request ${line} served in ${line % 97}ms\r\n`
  }
  return out
}

/** caches the terminal view keeps across frames */
export type FrameCaches = {
  spans: ReturnType<typeof createSpanCache>
  rows: ReturnType<typeof createRowEncoder>
}

/** fresh caches, shared by the frames of one benchmark */
export const frameCaches = (): FrameCaches => ({
  spans: createSpanCache(),
  rows: createRowEncoder(),
})

/**
 * what the terminal view prepares for each frame: drawn lines, spans, selection
 * and the rows and style table the native renderer takes
 *
 * @param snapshot terminal snapshot
 * @param caches caches shared across frames
 *
 * @returns number of runs produced, so the work is not optimized away
 */
export const prepareFrame = (snapshot: TerminalSnapshot, caches: FrameCaches): number => {
  const first = Math.max(0, snapshot.lines.length - DRAWN)
  const drawn = snapshot.lines.slice(first)
  caches.spans.prune(new Set(drawn.map((line) => line.id)))
  caches.rows.startFrame()
  const ranges = selectionRanges(drawn, null)
  let runs = 0
  drawn.forEach((line, offset) => {
    const spans = caches.spans.spansFor(
      line,
      first + offset === snapshot.cursor.line ? snapshot.cursor.col : null,
      ranges.get(line.id) ?? null
    )
    runs += caches.rows.encode(spans).runs.length
  })
  return runs + caches.rows.palette().length
}

/**
 * time a block of work
 *
 * @param run work to time
 *
 * @returns elapsed milliseconds
 */
const time = (run: () => void): number => {
  const start = performance.now()
  run()
  return performance.now() - start
}

export type BenchResult = {
  /** average ms to apply one full screen tui frame */
  tuiFrameMs: number
  /** megabytes of plain output applied per second */
  bulkMbPerSecond: number
  /** average ms to prepare a frame after a one line change, with full scrollback */
  frameAfterKeystrokeMs: number
  /** average ms to prepare a frame where every drawn line changed */
  frameFullRedrawMs: number
}

/**
 * run every benchmark once
 *
 * @returns timings
 */
export const runBenchmarks = (): BenchResult => {
  // full screen redraws, as when holding an arrow key in htop
  const tui = new TerminalEmulator(COLS, ROWS)
  tui.write("\x1b[?1049h")
  const frames = Array.from({ length: 500 }, (_, index) => tuiFrame(index))
  for (const frame of frames.slice(0, 50)) tui.write(frame)
  const tuiMs = time(() => {
    for (const frame of frames) tui.write(frame)
  })

  // bulk output, applied in ssh sized chunks
  const bulk = new TerminalEmulator(COLS, ROWS)
  const text = logLines(40_000)
  const chunk = 16 * 1024
  const bulkMs = time(() => {
    for (let index = 0; index < text.length; index += chunk)
      bulk.write(text.slice(index, index + chunk))
  })

  // a shell with full scrollback where one keystroke changed the prompt line
  const shell = new TerminalEmulator(COLS, ROWS)
  shell.write(logLines(1_200))
  const shellCache = frameCaches()
  prepareFrame(shell.snapshot(), shellCache)
  const keystrokes = 500
  const keystrokeMs = time(() => {
    for (let index = 0; index < keystrokes; index++) {
      shell.write("x")
      prepareFrame(shell.snapshot(), shellCache)
    }
  })

  // a tui where every drawn line changes each frame
  const redraw = new TerminalEmulator(COLS, ROWS)
  redraw.write("\x1b[?1049h")
  const redrawCache = frameCaches()
  const redraws = 300
  const redrawMs = time(() => {
    for (let index = 0; index < redraws; index++) {
      redraw.write(frames[index])
      prepareFrame(redraw.snapshot(), redrawCache)
    }
  })

  return {
    tuiFrameMs: tuiMs / frames.length,
    bulkMbPerSecond: text.length / 1024 / 1024 / (bulkMs / 1_000),
    frameAfterKeystrokeMs: keystrokeMs / keystrokes,
    frameFullRedrawMs: redrawMs / redraws,
  }
}

if (import.meta.main) {
  const result = runBenchmarks()
  console.info("terminal benchmarks")
  console.info(`  tui frame applied        ${result.tuiFrameMs.toFixed(3)} ms`)
  console.info(`  bulk output              ${result.bulkMbPerSecond.toFixed(1)} MB/s`)
  console.info(`  frame after a keystroke  ${result.frameAfterKeystrokeMs.toFixed(3)} ms`)
  console.info(`  frame after full redraw  ${result.frameFullRedrawMs.toFixed(3)} ms`)
}
