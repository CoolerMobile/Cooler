import type { TerminalColor, TerminalSpan, TerminalStyle } from "@/lib/ssh/terminal"

/** terminals stay dark in both themes, so the ansi palette keeps its contrast */
export const TERMINAL_THEME = {
  background: "#0B1220",
  foreground: "#E2E8F0",
  cursor: "#E2E8F0",
  selection: "#60A5FA73",
  palette: [
    "#1E293B",
    "#F87171",
    "#4ADE80",
    "#FACC15",
    "#60A5FA",
    "#C084FC",
    "#22D3EE",
    "#CBD5E1",
    "#475569",
    "#FCA5A5",
    "#86EFAC",
    "#FDE047",
    "#93C5FD",
    "#D8B4FE",
    "#67E8F9",
    "#F8FAFC",
  ],
}

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255]
const toHex = (value: number) => value.toString(16).padStart(2, "0")

/**
 * resolve a terminal color
 *
 * @param color palette index, hex color or null
 * @param fallback color for null
 *
 * @returns `#rrggbb` color
 */
export const resolveColor = (color: TerminalColor, fallback: string): string => {
  if (color === null) return fallback
  if (typeof color === "string") return color
  if (color < 16) return TERMINAL_THEME.palette[color]
  if (color < 232) {
    const index = color - 16
    const levels = [Math.floor(index / 36), Math.floor(index / 6) % 6, index % 6]
    return `#${levels.map((level) => toHex(CUBE_LEVELS[level])).join("")}`
  }
  return `#${toHex(8 + (color - 232) * 10).repeat(3)}`
}

/** colors and attributes of a span, resolved for drawing */
export type SpanColors = {
  /** `#rrggbb`, or `#rrggbbaa` when dimmed */
  fg: string
  /** `#rrggbb` or `#rrggbbaa`, null for none */
  bg: string | null
  bold: boolean
  italic: boolean
  underline: boolean
}

/**
 * colors a span is drawn with
 *
 * bold base colors use their bright variant, inverse and the cursor swap
 * foreground and background, a selection replaces the background
 *
 * @param style terminal style
 * @param cursor whether the cursor sits on the span
 * @param selected whether the span is selected
 *
 * @returns resolved colors
 */
export const spanColors = (
  style: TerminalStyle,
  cursor: boolean,
  selected: boolean
): SpanColors => {
  let foreground = resolveColor(
    typeof style.fg === "number" && style.bold && style.fg < 8 ? style.fg + 8 : style.fg,
    TERMINAL_THEME.foreground
  )
  let background: string | null = style.bg === null ? null : resolveColor(style.bg, "")
  if (style.inverse !== cursor) {
    const swapped = foreground
    foreground = background ?? TERMINAL_THEME.background
    background = cursor ? TERMINAL_THEME.cursor : swapped
  }
  if (selected) background = TERMINAL_THEME.selection

  return {
    fg: style.dim ? `${foreground.slice(0, 7)}99` : foreground,
    bg: background,
    bold: style.bold,
    italic: style.italic,
    underline: style.underline,
  }
}

/** a row as the native renderer takes it */
export type EncodedRow = {
  text: string
  /** triples of cells, utf16 length and style index */
  runs: number[]
}

/**
 * encodes rows for the native renderer
 *
 * styles are registered once and referenced by index, encoded rows are
 * cached by their spans, which only change when a row does
 *
 * @returns encoder holding the style table
 */
export const createRowEncoder = () => {
  const indexes = new Map<TerminalStyle, Map<number, number>>()
  let styles: SpanColors[] = []
  const rows = new WeakMap<TerminalSpan[], EncodedRow>()

  const styleIndex = (span: TerminalSpan): number => {
    const flags = (span.cursor ? 1 : 0) | (span.selected ? 2 : 0)
    let byFlags = indexes.get(span.style)
    if (!byFlags) {
      byFlags = new Map()
      indexes.set(span.style, byFlags)
    }

    let index = byFlags.get(flags)
    if (index === undefined) {
      index = styles.length
      // a new array, so the native view sees the table changed
      styles = [...styles, spanColors(span.style, span.cursor, span.selected)]
      byFlags.set(flags, index)
    }
    return index
  }

  /**
   * a row for the native renderer
   *
   * @param spans the row's spans
   *
   * @returns encoded row
   */
  const encode = (spans: TerminalSpan[]): EncodedRow => {
    const cached = rows.get(spans)
    if (cached) return cached

    let text = ""
    const runs: number[] = []
    for (const span of spans) {
      // a cell holds one character, which takes two utf16 units outside the basic plane
      let cells = span.text.length
      for (let index = 0; index < span.text.length; index++) {
        const code = span.text.charCodeAt(index)
        if (code >= 0xd800 && code <= 0xdbff) cells--
      }
      text += span.text
      runs.push(cells, span.text.length, styleIndex(span))
    }

    const row = { text, runs }
    rows.set(spans, row)
    return row
  }

  let palette: string[] = []
  let paletteSize = 0

  return {
    encode,
    /** the style table, a new array whenever a style is added */
    styles: () => styles,
    /**
     * the style table as the native renderer takes it, one `fg|bg|flags` entry per
     * style, where flags add 1 for bold, 2 for italic and 4 for underline
     *
     * plain strings, since expo drops a prop whose records fail to convert
     */
    palette: () => {
      if (paletteSize !== styles.length) {
        palette = styles.map(
          (style) =>
            `${style.fg}|${style.bg ?? ""}|${(style.bold ? 1 : 0) | (style.italic ? 2 : 0) | (style.underline ? 4 : 0)}`
        )
        paletteSize = styles.length
      }
      return palette
    },
  }
}
