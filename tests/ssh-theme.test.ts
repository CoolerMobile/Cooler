import { describe, expect, test } from "bun:test"
import { lineSpans, TerminalEmulator } from "@/lib/ssh/terminal"
import {
  createRowEncoder,
  MAX_ENCODED_STYLES,
  resolveColor,
  spanColors,
  TERMINAL_THEME,
} from "@/lib/ssh/theme"

const styleOf = (sequence: string) => {
  const terminal = new TerminalEmulator(4, 1)
  terminal.write(`${sequence}x`)
  return terminal.snapshot().lines[0].cells[0].style
}

describe("resolveColor", () => {
  test("maps the palette, the color cube and the gray ramp", () => {
    expect(resolveColor(1, "")).toBe(TERMINAL_THEME.palette[1])
    expect(resolveColor(196, "")).toBe("#ff0000")
    expect(resolveColor(232, "")).toBe("#080808")
    expect(resolveColor("#123456", "")).toBe("#123456")
    expect(resolveColor(null, "#abcdef")).toBe("#abcdef")
  })
})

describe("spanColors", () => {
  test("brightens bold base colors and dims with alpha", () => {
    expect(spanColors(styleOf("\x1b[1;31m"), false, false).fg).toBe(
      TERMINAL_THEME.palette[9]
    )
    expect(spanColors(styleOf("\x1b[2;31m"), false, false).fg).toBe(
      `${TERMINAL_THEME.palette[1]}99`
    )
  })

  test("swaps colors for inverse and the cursor, and marks selections", () => {
    const plain = styleOf("")
    expect(spanColors(styleOf("\x1b[7m"), false, false)).toMatchObject({
      fg: TERMINAL_THEME.background,
      bg: TERMINAL_THEME.foreground,
    })
    expect(spanColors(plain, true, false).bg).toBe(TERMINAL_THEME.cursor)
    expect(spanColors(plain, false, true).bg).toBe(TERMINAL_THEME.selection)
    expect(spanColors(plain, false, false).bg).toBeNull()
  })
})

describe("createRowEncoder", () => {
  test("encodes runs as cells, utf16 length and a shared style index", () => {
    const terminal = new TerminalEmulator(8, 1)
    terminal.write("ab\x1b[31m😀c")
    const encoder = createRowEncoder()
    const spans = lineSpans(terminal.snapshot().lines[0])
    const row = encoder.encode(spans)

    expect(row.text).toBe("ab😀c    ")
    // plain "ab", red "😀c" (one cell of two utf16 units plus one), plain padding
    expect(row.runs).toEqual([2, 2, 0, 2, 3, 1, 4, 4, 0])
    expect(encoder.styles()).toHaveLength(2)
  })

  test("reuses encoded rows and only grows the style table for new styles", () => {
    const terminal = new TerminalEmulator(4, 2)
    terminal.write("ab\r\ncd")
    const encoder = createRowEncoder()
    const [first, second] = terminal.snapshot().lines.map((line) => lineSpans(line))

    const encoded = encoder.encode(first)
    const palette = encoder.palette()
    expect(encoder.encode(first)).toBe(encoded)

    encoder.encode(second)
    expect(encoder.palette()).toBe(palette)

    encoder.encode(lineSpans(terminal.snapshot().lines[0], 0))
    const grown = encoder.palette()
    expect(grown).not.toBe(palette)
    expect(grown).toHaveLength(palette.length + 1)
    expect(grown.slice(0, palette.length)).toEqual(palette)
  })

  test("starts the style table over at a frame once it passes its limit", () => {
    const encoder = createRowEncoder()
    const terminal = new TerminalEmulator(4, 1)
    const rowWithColor = (red: number) => {
      terminal.write(`\x1b[2J\x1b[H\x1b[38;2;${red % 256};${Math.floor(red / 256)};0mx`)
      return lineSpans(terminal.snapshot().lines[0])
    }

    for (let red = 0; red <= MAX_ENCODED_STYLES; red++) encoder.encode(rowWithColor(red))
    expect(encoder.styles().length).toBeGreaterThan(MAX_ENCODED_STYLES)

    // within a frame nothing moves, the next frame starts a fresh table
    encoder.startFrame()
    expect(encoder.styles()).toHaveLength(0)
    const row = encoder.encode(rowWithColor(7))
    const palette = encoder.palette()
    expect(palette).toHaveLength(encoder.styles().length)
    for (let index = 2; index < row.runs.length; index += 3)
      expect(row.runs[index]).toBeLessThan(palette.length)
  })
})

describe("indexed colors", () => {
  test("ignores palette indexes outside 0 to 255", () => {
    const terminal = new TerminalEmulator(8, 1)
    terminal.write("\x1b[38;5;-1ma\x1b[48;5;300mb")
    const [first, second] = terminal.snapshot().lines[0].cells
    expect(first.style.fg).toBeNull()
    expect(second.style.bg).toBeNull()
  })

  test("resolves any number without throwing", () => {
    expect(resolveColor(-1, "#000000")).toBe("#000000")
    expect(resolveColor(256, "#000000")).toBe("#000000")
    expect(resolveColor(1.5, "#000000")).toBe("#000000")
    expect(resolveColor(196, "#000000")).toBe("#ff0000")
    expect(() =>
      spanColors({ ...styleOf("\x1b[2m"), fg: -1 }, false, false)
    ).not.toThrow()
  })
})
