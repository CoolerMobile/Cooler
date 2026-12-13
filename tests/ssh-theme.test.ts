import { describe, expect, test } from "bun:test"
import { lineSpans, TerminalEmulator } from "@/lib/ssh/terminal"
import {
  createRowEncoder,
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
    const table = encoder.styles()
    expect(encoder.encode(first)).toBe(encoded)

    encoder.encode(second)
    expect(encoder.styles()).toBe(table)

    encoder.encode(lineSpans(terminal.snapshot().lines[0], 0))
    expect(encoder.styles()).not.toBe(table)
  })
})
