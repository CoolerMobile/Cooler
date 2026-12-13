/** a palette index from 0 to 255, a `#rrggbb` color, or null for the default */
export type TerminalColor = number | string | null

/** how a cell is drawn, instances are shared so equal styles compare by reference */
export type TerminalStyle = Readonly<{
  fg: TerminalColor
  bg: TerminalColor
  bold: boolean
  dim: boolean
  italic: boolean
  underline: boolean
  inverse: boolean
}>

export type TerminalCell = { char: string; style: TerminalStyle }

/** one row, `version` changes whenever its cells do */
export type TerminalLine = {
  id: number
  version: number
  cells: TerminalCell[]
  /** whether the text continues on the next line because it ran out of columns */
  wrapped: boolean
}

/** a run of cells sharing a style */
export type TerminalSpan = {
  text: string
  style: TerminalStyle
  cursor: boolean
  /** whether the span is part of a text selection */
  selected: boolean
}

/** a cell, kept by line id so it stays on its text as output scrolls */
export type TerminalPoint = { lineId: number; col: number }

/** a selection between two cells, both included, in either order */
export type TerminalSelection = { anchor: TerminalPoint; focus: TerminalPoint }

/** selected columns of a line, `end` excluded */
export type TerminalRange = { start: number; end: number }

export type TerminalSnapshot = {
  /** scrollback followed by the screen, the alternate screen has no scrollback */
  lines: TerminalLine[]
  /** cursor position within `lines` */
  cursor: { line: number; col: number }
  cursorVisible: boolean
  /** whether a full screen program, such as htop or vim, owns the screen */
  alternateScreen: boolean
  version: number
}

const DEFAULT_SCROLLBACK = 1_000
const TAB_WIDTH = 8

// lines the scrollback may grow past its limit before it is trimmed
const SCROLLBACK_SLACK = 256

const styles = new Map<string, TerminalStyle>()

// interned styles and their ascii cells kept at most, truecolor output would grow them for good
const MAX_INTERNED_STYLES = 4_096
const MAX_ASCII_CELL_ROWS = 512

/** what makes two styles the same */
const styleKey = (style: TerminalStyle): string =>
  [
    style.fg,
    style.bg,
    style.bold ? 1 : 0,
    style.dim ? 1 : 0,
    style.italic ? 1 : 0,
    style.underline ? 1 : 0,
    style.inverse ? 1 : 0,
  ].join("|")

/**
 * shared style instance for a set of attributes
 *
 * @param style attributes
 *
 * @returns interned style
 */
const intern = (style: TerminalStyle): TerminalStyle => {
  const key = styleKey(style)

  let shared = styles.get(key)
  if (!shared) {
    // starting over only costs sharing, cells keep the styles they already hold
    if (styles.size >= MAX_INTERNED_STYLES) {
      styles.clear()
      styles.set(styleKey(DEFAULT_STYLE), DEFAULT_STYLE)
    }
    shared = Object.freeze({ ...style })
    styles.set(key, shared)
  }
  return shared
}

export const DEFAULT_STYLE = intern({
  fg: null,
  bg: null,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  inverse: false,
})

/** shared ascii cells, per style and character code */
const asciiCells = new Map<TerminalStyle, TerminalCell[]>()

const hex = (value: number) =>
  Math.max(0, Math.min(255, value)).toString(16).padStart(2, "0")

type Screen = { lines: TerminalLine[] }
type Cursor = { x: number; y: number; style: TerminalStyle }

/**
 * a small vt100 and xterm compatible terminal
 *
 * covers what shells and common full screen tools use: colors, cursor
 * movement, erasing, scroll regions, the alternate screen and cursor key
 * modes. characters are treated as one column wide
 */
export class TerminalEmulator {
  cols: number
  rows: number
  /** cursor keys send `ESC O` sequences instead of `ESC [`, set by programs such as vim */
  applicationCursorKeys = false
  /** pasted text should be wrapped in bracketed paste markers */
  bracketedPaste = false
  cursorVisible = true
  version = 0

  private readonly maxScrollback: number
  private readonly onReply?: (data: string) => void
  private lineId = 0
  private scrollback: TerminalLine[] = []
  private main: Screen
  private alternate: Screen | null = null
  private x = 0
  private y = 0
  private style = DEFAULT_STYLE
  private wrapPending = false
  private autowrap = true
  private scrollTop = 0
  private scrollBottom: number
  private saved: Cursor | null = null
  private savedMain: Cursor | null = null

  private state: "ground" | "escape" | "csi" | "osc" | "charset" = "ground"
  /** first half of a utf16 pair whose second half is in the next write */
  private pendingHigh = ""
  private sequence = ""
  private oscEscape = false

  /**
   * @param cols columns
   * @param rows rows
   * @param options scrollback size and a callback for replies to status queries
   */
  constructor(
    cols: number,
    rows: number,
    {
      scrollback = DEFAULT_SCROLLBACK,
      onReply,
    }: { scrollback?: number; onReply?: (data: string) => void } = {}
  ) {
    this.cols = Math.max(1, Math.floor(cols))
    this.rows = Math.max(1, Math.floor(rows))
    this.maxScrollback = scrollback
    this.onReply = onReply
    this.scrollBottom = this.rows - 1
    this.main = { lines: Array.from({ length: this.rows }, () => this.blankLine()) }
  }

  private get screen(): Screen {
    return this.alternate ?? this.main
  }

  /** blank cells take the current background, like xterm */
  private get eraseStyle(): TerminalStyle {
    return this.style.bg === null
      ? DEFAULT_STYLE
      : intern({ ...DEFAULT_STYLE, bg: this.style.bg })
  }

  /**
   * a cell for a character and style
   *
   * cells are never changed in place, only replaced, so ascii cells are shared
   * per style instead of allocated per character
   */
  private cellFor(char: string, style: TerminalStyle): TerminalCell {
    const code = char.length === 1 ? char.charCodeAt(0) : 128
    if (code >= 128) return { char, style }

    let row = asciiCells.get(style)
    if (!row) {
      if (asciiCells.size >= MAX_ASCII_CELL_ROWS) asciiCells.clear()
      row = new Array(128)
      asciiCells.set(style, row)
    }
    return (row[code] ??= Object.freeze({ char, style }))
  }

  private blankCell(style = DEFAULT_STYLE): TerminalCell {
    return this.cellFor(" ", style)
  }

  private blankLine(style = DEFAULT_STYLE): TerminalLine {
    return {
      id: ++this.lineId,
      version: 0,
      cells: new Array<TerminalCell>(this.cols).fill(this.blankCell(style)),
      wrapped: false,
    }
  }

  private touch(line: TerminalLine) {
    line.version++
    this.version++
  }

  /**
   * feed output from the remote side
   *
   * @param data decoded text, escape sequences may span calls
   */
  write(data: string) {
    // a utf16 pair split between writes is joined again, it is one character
    let text = this.pendingHigh ? this.pendingHigh + data : data
    this.pendingHigh = ""
    const last = text.charCodeAt(text.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) {
      this.pendingHigh = text[text.length - 1]
      text = text.slice(0, -1)
    }
    if (!text) return

    try {
      this.apply(text)
    } catch (error) {
      // a sequence the emulator mishandles drops the rest of its chunk, it never takes the app down
      console.warn("[ssh] terminal output could not be applied:", error)
      this.recover()
    }
  }

  /**
   * forget the modes a previous shell left behind, keeping its output
   *
   * a shell that dropped inside vim or another full screen program leaves the
   * alternate screen, a scroll region and key modes behind, which a new login
   * shell must not inherit
   */
  startSession() {
    // leaving the alternate screen puts the cursor back where the main screen had it
    if (this.alternate) this.setAlternateScreen(false, true)
    this.style = DEFAULT_STYLE
    this.scrollTop = 0
    this.scrollBottom = this.rows - 1
    this.applicationCursorKeys = false
    this.bracketedPaste = false
    this.cursorVisible = true
    this.autowrap = true
    this.wrapPending = false
    this.saved = null
    this.savedMain = null
    this.state = "ground"
    this.sequence = ""
    this.oscEscape = false
    this.pendingHigh = ""
    this.version++
  }

  /** start over in a known state after output could not be applied */
  private recover() {
    this.state = "ground"
    this.sequence = ""
    this.oscEscape = false
    this.x = Math.min(Math.max(0, this.x), this.cols - 1)
    this.y = Math.min(Math.max(0, this.y), this.rows - 1)
    this.version++
  }

  private apply(data: string) {
    const length = data.length
    let index = 0
    while (index < length) {
      const code = data.charCodeAt(index)

      // runs of printable ascii, by far the most common output, skip the per character state machine
      if (this.state === "ground" && code >= 0x20 && code < 0x7f) {
        let end = index + 1
        while (end < length) {
          const next = data.charCodeAt(end)
          if (next < 0x20 || next >= 0x7f) break
          end++
        }
        this.printRun(data, index, end)
        index = end
        continue
      }

      // one character, keeping surrogate pairs together
      const pair = code >= 0xd800 && code <= 0xdbff && index + 1 < length
      const char = pair ? data.slice(index, index + 2) : data[index]
      index += pair ? 2 : 1

      switch (this.state) {
        case "ground":
          this.ground(char)
          break
        case "escape":
          this.escape(char)
          break
        case "csi":
          this.csi(char)
          break
        case "osc":
          this.osc(char)
          break
        case "charset":
          this.state = "ground"
          break
      }
    }
  }

  /**
   * change the terminal size, cutting or padding rows without reflowing them
   *
   * @param cols columns
   * @param rows rows
   */
  resize(cols: number, rows: number) {
    const nextCols = Math.max(1, Math.floor(cols))
    const nextRows = Math.max(1, Math.floor(rows))
    if (nextCols === this.cols && nextRows === this.rows) return

    for (const screen of [this.main, this.alternate]) {
      if (!screen) continue

      for (const line of screen.lines) {
        if (line.cells.length > nextCols) line.cells.length = nextCols
        while (line.cells.length < nextCols) line.cells.push(this.blankCell())
        this.touch(line)
      }

      // the main screen's cursor is saved while a full screen program runs
      const active = screen === this.screen
      const saved = !active && screen === this.main ? this.savedMain : null
      let cursorRow = active ? this.y : (saved?.y ?? screen.lines.length - 1)

      // drop blank rows below the cursor first, then move rows above it into the scrollback
      while (screen.lines.length > nextRows) {
        const lastBlank = screen.lines.at(-1)!.cells.every((cell) => cell.char === " ")
        if (cursorRow < screen.lines.length - 1 && lastBlank) {
          screen.lines.pop()
        } else {
          const removed = screen.lines.shift()!
          if (screen === this.main) this.pushScrollback(removed)
          cursorRow = Math.max(0, cursorRow - 1)
        }
      }

      // growing brings rows back from the scrollback, so shrinking and growing again loses nothing
      while (screen.lines.length < nextRows) {
        const restored = screen === this.main ? this.scrollback.pop() : undefined
        if (restored) {
          while (restored.cells.length > nextCols) restored.cells.pop()
          while (restored.cells.length < nextCols) restored.cells.push(this.blankCell())
          this.touch(restored)
          screen.lines.unshift(restored)
          cursorRow++
        } else {
          screen.lines.push(this.blankLine())
        }
      }

      if (active) this.y = cursorRow
      else if (saved) saved.y = cursorRow
    }

    this.cols = nextCols
    this.rows = nextRows

    this.x = Math.min(this.x, nextCols - 1)
    this.y = Math.min(this.y, nextRows - 1)
    this.scrollTop = 0
    this.scrollBottom = nextRows - 1
    this.wrapPending = false
    this.version++
  }

  /**
   * current content to draw
   *
   * @returns lines, cursor and version
   */
  snapshot(): TerminalSnapshot {
    const history = this.alternate
      ? []
      : this.scrollback.length > this.maxScrollback
        ? this.scrollback.slice(-this.maxScrollback)
        : this.scrollback
    return {
      lines: [...history, ...this.screen.lines],
      cursor: { line: history.length + this.y, col: this.x },
      cursorVisible: this.cursorVisible,
      alternateScreen: this.alternate !== null,
      version: this.version,
    }
  }

  private pushScrollback(line: TerminalLine) {
    this.scrollback.push(line)
    // trimmed in batches, trimming one line at a time copies the whole buffer for every line of a flood
    if (this.scrollback.length > this.maxScrollback + SCROLLBACK_SLACK) {
      this.scrollback.splice(0, this.scrollback.length - this.maxScrollback)
    }
  }

  private ground(char: string) {
    switch (char) {
      case "\x1b":
        this.state = "escape"
        return
      case "\r":
        this.x = 0
        this.wrapPending = false
        return
      case "\n":
      case "\x0b":
      case "\x0c":
        this.lineFeed()
        return
      case "\b":
        this.x = Math.max(0, this.x - 1)
        this.wrapPending = false
        return
      case "\t":
        this.x = Math.min(this.cols - 1, (Math.floor(this.x / TAB_WIDTH) + 1) * TAB_WIDTH)
        return
    }

    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return
    this.print(char)
  }

  /**
   * print a run of printable ascii
   *
   * the same as printing each character, with the line marked changed once
   * instead of per character
   */
  private printRun(data: string, start: number, end: number) {
    let line = this.screen.lines[this.y]
    for (let index = start; index < end; index++) {
      if (this.wrapPending && this.autowrap) {
        // copied text joins soft wrapped lines back together
        line.wrapped = true
        this.touch(line)
        this.x = 0
        this.lineFeed()
        line = this.screen.lines[this.y]
      }
      this.wrapPending = false

      line.cells[this.x] = this.cellFor(data[index], this.style)
      if (this.x === this.cols - 1) this.wrapPending = true
      else this.x++
    }
    this.touch(line)
  }

  private print(char: string) {
    if (this.wrapPending && this.autowrap) {
      // copied text joins soft wrapped lines back together
      this.screen.lines[this.y].wrapped = true
      this.x = 0
      this.lineFeed()
    }
    this.wrapPending = false

    const line = this.screen.lines[this.y]
    line.cells[this.x] = this.cellFor(char, this.style)
    this.touch(line)

    if (this.x === this.cols - 1) this.wrapPending = true
    else this.x++
  }

  private lineFeed() {
    this.wrapPending = false
    if (this.y === this.scrollBottom) this.scrollUp(1)
    else if (this.y < this.rows - 1) this.y++
  }

  private reverseIndex() {
    this.wrapPending = false
    if (this.y === this.scrollTop) this.scrollDown(1)
    else if (this.y > 0) this.y--
  }

  private scrollUp(count: number, top = this.scrollTop, bottom = this.scrollBottom) {
    const lines = this.screen.lines
    for (let index = 0; index < Math.min(count, bottom - top + 1); index++) {
      const [removed] = lines.splice(top, 1)
      if (this.screen === this.main && top === 0) this.pushScrollback(removed)
      lines.splice(bottom, 0, this.blankLine(this.eraseStyle))
    }
    this.version++
  }

  private scrollDown(count: number, top = this.scrollTop, bottom = this.scrollBottom) {
    const lines = this.screen.lines
    for (let index = 0; index < Math.min(count, bottom - top + 1); index++) {
      lines.splice(bottom, 1)
      lines.splice(top, 0, this.blankLine(this.eraseStyle))
    }
    this.version++
  }

  private escape(char: string) {
    this.state = "ground"
    switch (char) {
      case "[":
        this.state = "csi"
        this.sequence = ""
        break
      case "]":
        this.state = "osc"
        this.oscEscape = false
        break
      case "(":
      case ")":
      case "*":
      case "+":
        this.state = "charset"
        break
      case "7":
        this.saved = { x: this.x, y: this.y, style: this.style }
        break
      case "8":
        this.restoreCursor(this.saved)
        break
      case "D":
        this.lineFeed()
        break
      case "E":
        this.x = 0
        this.lineFeed()
        break
      case "M":
        this.reverseIndex()
        break
      case "c":
        this.reset()
        break
    }
  }

  private osc(char: string) {
    // titles and similar commands end with bel or `ESC \`, they are not shown
    if (char === "\x07" || (this.oscEscape && char === "\\")) {
      this.state = "ground"
    } else {
      this.oscEscape = char === "\x1b"
    }
  }

  private csi(char: string) {
    const code = char.charCodeAt(0)
    if (code >= 0x20 && code <= 0x3f) {
      this.sequence += char
      return
    }

    this.state = "ground"
    if (code >= 0x40 && code <= 0x7e) this.execute(char, this.sequence)
  }

  private restoreCursor(cursor: Cursor | null) {
    this.x = Math.min(cursor?.x ?? 0, this.cols - 1)
    this.y = Math.min(cursor?.y ?? 0, this.rows - 1)
    this.style = cursor?.style ?? DEFAULT_STYLE
    this.wrapPending = false
  }

  private reset() {
    this.alternate = null
    this.scrollback = []
    this.main = { lines: Array.from({ length: this.rows }, () => this.blankLine()) }
    this.x = 0
    this.y = 0
    this.style = DEFAULT_STYLE
    this.scrollTop = 0
    this.scrollBottom = this.rows - 1
    this.applicationCursorKeys = false
    this.bracketedPaste = false
    this.cursorVisible = true
    this.autowrap = true
    this.version++
  }

  private eraseCells(line: TerminalLine, from: number, to: number) {
    const style = this.eraseStyle
    for (let col = Math.max(0, from); col < Math.min(this.cols, to); col++)
      line.cells[col] = this.blankCell(style)
    if (from <= 0 && to >= this.cols) line.wrapped = false
    this.touch(line)
  }

  private execute(final: string, sequence: string) {
    const prefix = /^[?>=<]/.test(sequence) ? sequence[0] : ""
    const params = (prefix ? sequence.slice(1) : sequence).split(";").map((part) => {
      const value = parseInt(part.split(":")[0], 10)
      return Number.isFinite(value) ? value : null
    })
    const param = (index: number, fallback: number) => params[index] ?? fallback
    const count = Math.max(1, param(0, 1))
    const lines = this.screen.lines

    if (final !== "m") this.wrapPending = false

    if (prefix === "?") {
      if (final === "h" || final === "l") this.setPrivateModes(params, final === "h")
      return
    }
    if (prefix) return

    switch (final) {
      case "A":
        this.y = Math.max(this.y >= this.scrollTop ? this.scrollTop : 0, this.y - count)
        break
      case "B":
        this.y = Math.min(
          this.y <= this.scrollBottom ? this.scrollBottom : this.rows - 1,
          this.y + count
        )
        break
      case "C":
        this.x = Math.min(this.cols - 1, this.x + count)
        break
      case "D":
        this.x = Math.max(0, this.x - count)
        break
      case "E":
        this.x = 0
        this.y = Math.min(this.rows - 1, this.y + count)
        break
      case "F":
        this.x = 0
        this.y = Math.max(0, this.y - count)
        break
      case "G":
      case "`":
        this.x = Math.min(this.cols - 1, Math.max(0, param(0, 1) - 1))
        break
      case "H":
      case "f":
        this.y = Math.min(this.rows - 1, Math.max(0, param(0, 1) - 1))
        this.x = Math.min(this.cols - 1, Math.max(0, param(1, 1) - 1))
        break
      case "d":
        this.y = Math.min(this.rows - 1, Math.max(0, param(0, 1) - 1))
        break
      case "J": {
        const mode = param(0, 0)
        if (mode === 0) {
          this.eraseCells(lines[this.y], this.x, this.cols)
          for (let row = this.y + 1; row < this.rows; row++)
            this.eraseCells(lines[row], 0, this.cols)
        } else if (mode === 1) {
          for (let row = 0; row < this.y; row++) this.eraseCells(lines[row], 0, this.cols)
          this.eraseCells(lines[this.y], 0, this.x + 1)
        } else {
          for (const line of lines) this.eraseCells(line, 0, this.cols)
          if (mode === 3) this.scrollback = []
        }
        break
      }
      case "K": {
        const mode = param(0, 0)
        const line = lines[this.y]
        if (mode === 0) this.eraseCells(line, this.x, this.cols)
        else if (mode === 1) this.eraseCells(line, 0, this.x + 1)
        else this.eraseCells(line, 0, this.cols)
        break
      }
      case "L":
        if (this.y >= this.scrollTop && this.y <= this.scrollBottom)
          this.scrollDown(count, this.y, this.scrollBottom)
        break
      case "M":
        if (this.y >= this.scrollTop && this.y <= this.scrollBottom)
          this.scrollUp(count, this.y, this.scrollBottom)
        break
      case "P": {
        const line = lines[this.y]
        line.cells.splice(this.x, Math.min(count, this.cols - this.x))
        while (line.cells.length < this.cols)
          line.cells.push(this.blankCell(this.eraseStyle))
        this.touch(line)
        break
      }
      case "@": {
        const line = lines[this.y]
        // the count comes from the server, more than the rest of the row would build a huge array
        const inserted = Math.min(count, this.cols - this.x)
        line.cells.splice(
          this.x,
          0,
          ...Array.from({ length: inserted }, () => this.blankCell(this.eraseStyle))
        )
        line.cells.length = this.cols
        this.touch(line)
        break
      }
      case "X":
        this.eraseCells(lines[this.y], this.x, this.x + count)
        break
      case "S":
        this.scrollUp(count)
        break
      case "T":
        this.scrollDown(count)
        break
      case "m":
        this.setStyle(params)
        break
      case "r": {
        const top = Math.max(0, param(0, 1) - 1)
        const bottom = Math.min(this.rows - 1, param(1, this.rows) - 1)
        if (top < bottom) {
          this.scrollTop = top
          this.scrollBottom = bottom
        }
        this.x = 0
        this.y = 0
        break
      }
      case "s":
        this.saved = { x: this.x, y: this.y, style: this.style }
        break
      case "u":
        this.restoreCursor(this.saved)
        break
      case "n":
        if (param(0, 0) === 6) this.onReply?.(`\x1b[${this.y + 1};${this.x + 1}R`)
        else if (param(0, 0) === 5) this.onReply?.("\x1b[0n")
        break
      case "c":
        this.onReply?.("\x1b[?1;2c")
        break
    }
  }

  private setPrivateModes(modes: (number | null)[], enabled: boolean) {
    for (const mode of modes) {
      switch (mode) {
        case 1:
          this.applicationCursorKeys = enabled
          break
        case 7:
          this.autowrap = enabled
          break
        case 25:
          this.cursorVisible = enabled
          this.version++
          break
        case 2004:
          this.bracketedPaste = enabled
          break
        case 47:
        case 1047:
        case 1049:
          this.setAlternateScreen(enabled, mode === 1049)
          break
      }
    }
  }

  private setAlternateScreen(enabled: boolean, saveCursor: boolean) {
    if (enabled === (this.alternate !== null)) return

    if (enabled) {
      if (saveCursor) this.savedMain = { x: this.x, y: this.y, style: this.style }
      this.alternate = {
        lines: Array.from({ length: this.rows }, () => this.blankLine()),
      }
    } else {
      this.alternate = null
      if (saveCursor) this.restoreCursor(this.savedMain)
    }

    this.scrollTop = 0
    this.scrollBottom = this.rows - 1
    this.version++
  }

  private setStyle(params: (number | null)[]) {
    let next = { ...this.style }
    const values = params.length === 0 ? [0] : params

    for (let index = 0; index < values.length; index++) {
      const value = values[index] ?? 0

      if (value === 38 || value === 48) {
        const kind = values[index + 1]
        let color: TerminalColor | undefined
        if (kind === 5) {
          // only the 256 color palette exists, anything else leaves the color as it was
          const palette = values[index + 2] ?? 0
          if (Number.isInteger(palette) && palette >= 0 && palette <= 255) color = palette
          index += 2
        } else if (kind === 2) {
          color = `#${hex(values[index + 2] ?? 0)}${hex(values[index + 3] ?? 0)}${hex(values[index + 4] ?? 0)}`
          index += 4
        }
        if (color !== undefined)
          next = value === 38 ? { ...next, fg: color } : { ...next, bg: color }
        continue
      }

      if (value === 0) next = { ...DEFAULT_STYLE }
      else if (value === 1) next.bold = true
      else if (value === 2) next.dim = true
      else if (value === 3) next.italic = true
      else if (value === 4) next.underline = true
      else if (value === 7) next.inverse = true
      else if (value === 22) next = { ...next, bold: false, dim: false }
      else if (value === 23) next.italic = false
      else if (value === 24) next.underline = false
      else if (value === 27) next.inverse = false
      else if (value >= 30 && value <= 37) next.fg = value - 30
      else if (value === 39) next.fg = null
      else if (value >= 40 && value <= 47) next.bg = value - 40
      else if (value === 49) next.bg = null
      else if (value >= 90 && value <= 97) next.fg = value - 90 + 8
      else if (value >= 100 && value <= 107) next.bg = value - 100 + 8
    }

    this.style = intern(next)
  }
}

/**
 * group a line into runs of equal style, ready to draw
 *
 * @param line terminal line
 * @param cursorCol column to mark as the cursor, null for none
 *
 * @returns spans in column order
 */
export const lineSpans = (
  line: TerminalLine,
  cursorCol: number | null = null,
  selected: TerminalRange | null = null
): TerminalSpan[] => {
  const spans: TerminalSpan[] = []
  line.cells.forEach((cell, col) => {
    const cursor = col === cursorCol
    const inSelection = selected !== null && col >= selected.start && col < selected.end
    const last = spans.at(-1)
    if (
      last &&
      last.style === cell.style &&
      last.selected === inSelection &&
      !last.cursor &&
      !cursor
    )
      last.text += cell.char
    else spans.push({ text: cell.char, style: cell.style, cursor, selected: inSelection })
  })
  return spans
}

/**
 * the text of a line without trailing blanks
 *
 * @param line terminal line
 *
 * @returns plain text
 */
export const lineText = (line: TerminalLine): string =>
  line.cells
    .map((cell) => cell.char)
    .join("")
    .trimEnd()

/** what keys send to the remote side */
export const TERMINAL_KEYS = {
  escape: "\x1b",
  tab: "\t",
  enter: "\r",
  backspace: "\x7f",
  home: "\x1b[H",
  end: "\x1b[F",
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
} as const

export type TerminalArrow = "up" | "down" | "right" | "left"

/**
 * the sequence an arrow key sends
 *
 * @param arrow direction
 * @param application whether the terminal is in application cursor mode
 *
 * @returns escape sequence
 */
export const arrowKey = (arrow: TerminalArrow, application: boolean): string =>
  `\x1b${application ? "O" : "["}${{ up: "A", down: "B", right: "C", left: "D" }[arrow]}`

/**
 * pasted text, safe to send to a shell
 *
 * escape characters (and their single byte form) are dropped, so pasted text
 * can never end a bracketed paste early or send terminal commands. line
 * breaks become the enter a terminal sends
 *
 * @param text clipboard text
 *
 * @returns text to send
 */
export const sanitizePaste = (text: string): string =>
  text.replace(/[\x1b\x9b]/g, "").replace(/\r?\n/g, "\r")

/**
 * apply sticky modifiers to typed text
 *
 * ctrl maps letters and a few symbols to their control characters, alt
 * prefixes the text with escape
 *
 * @param text typed text
 * @param modifiers active modifiers
 *
 * @returns text to send
 */
export const withModifiers = (
  text: string,
  { ctrl = false, alt = false }: { ctrl?: boolean; alt?: boolean }
) => {
  let output = text
  if (ctrl && text.length === 1) {
    const code = text.toUpperCase().charCodeAt(0)
    if (code >= 0x40 && code <= 0x5f) output = String.fromCharCode(code - 0x40)
    else if (text === " " || text === "2") output = "\x00"
    else if (text === "?") output = "\x7f"
  }
  return alt ? `\x1b${output}` : output
}

/**
 * scroll offset that keeps the screen fixed and the cursor visible
 *
 * the screen sits at the bottom of the content, so the resting offset shows
 * it exactly. when the bottom of the view is covered, as by the keyboard, the
 * view pans only as far as needed to keep the cursor row above the cover
 *
 * @param layout content geometry in points
 *
 * @returns content offset to scroll to
 */
export const terminalScrollOffset = ({
  lineCount,
  cursorLine,
  lineHeight,
  padding,
  viewportHeight,
  obscuredHeight,
}: {
  /** lines drawn, scrollback followed by the screen */
  lineCount: number
  /** cursor index within the drawn lines */
  cursorLine: number
  lineHeight: number
  /** padding above and below the lines */
  padding: number
  viewportHeight: number
  /** height covered at the bottom of the view */
  obscuredHeight: number
}): number => {
  const rest = Math.max(0, padding * 2 + lineCount * lineHeight - viewportHeight)
  const cursorBottom = padding + (cursorLine + 1) * lineHeight
  const needed = cursorBottom + padding - (viewportHeight - obscuredHeight)
  return Math.min(rest + obscuredHeight, Math.max(rest, needed))
}

/**
 * spans per line, rebuilt only when a line changes
 *
 * lines are mutated in place, so rendering must not key anything on the line
 * object. each changed line yields a new array, unchanged lines keep theirs,
 * which lets memoized rows skip work safely
 *
 * @returns lookup taking a line and the cursor column on it
 */
export const createSpanCache = () => {
  const cache = new Map<
    number,
    {
      version: number
      cursorCol: number | null
      selection: string
      spans: TerminalSpan[]
    }
  >()

  const spansFor = (
    line: TerminalLine,
    cursorCol: number | null,
    selected: TerminalRange | null = null
  ): TerminalSpan[] => {
    const selection = selected ? `${selected.start}:${selected.end}` : ""
    const cached = cache.get(line.id)
    if (
      cached &&
      cached.version === line.version &&
      cached.cursorCol === cursorCol &&
      cached.selection === selection
    )
      return cached.spans

    const spans = lineSpans(line, cursorCol, selected)
    cache.set(line.id, { version: line.version, cursorCol, selection, spans })
    return spans
  }

  /**
   * forget lines that are no longer drawn
   *
   * @param ids ids of the drawn lines
   */
  const prune = (ids: Set<number>) => {
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id)
  }

  return { spansFor, prune }
}

/**
 * plain text of terminal lines, ready to copy
 *
 * soft wrapped lines are joined, trailing blanks and blank lines at the end
 * are dropped
 *
 * @param lines lines to copy, in order
 *
 * @returns text
 */
export const terminalText = (lines: TerminalLine[]): string => {
  let text = ""
  lines.forEach((line, index) => {
    text += line.wrapped ? line.cells.map((cell) => cell.char).join("") : lineText(line)
    if (!line.wrapped && index < lines.length - 1) text += "\n"
  })
  return text.replace(/\s+$/, "")
}

/**
 * selected columns of every line a selection touches
 *
 * @param lines drawn lines, in order
 * @param selection selection to resolve
 *
 * @returns ranges keyed by line id, empty once a selected line scrolled out of the buffer
 */
export const selectionRanges = (
  lines: TerminalLine[],
  selection: TerminalSelection | null
): Map<number, TerminalRange> => {
  const ranges = new Map<number, TerminalRange>()
  if (!selection) return ranges

  const index = (point: TerminalPoint) =>
    lines.findIndex((line) => line.id === point.lineId)
  const anchorIndex = index(selection.anchor)
  const focusIndex = index(selection.focus)
  if (anchorIndex < 0 || focusIndex < 0) return ranges

  const anchorFirst =
    anchorIndex < focusIndex ||
    (anchorIndex === focusIndex && selection.anchor.col <= selection.focus.col)
  const [startIndex, startCol, endIndex, endCol] = anchorFirst
    ? [anchorIndex, selection.anchor.col, focusIndex, selection.focus.col]
    : [focusIndex, selection.focus.col, anchorIndex, selection.anchor.col]

  for (let lineIndex = startIndex; lineIndex <= endIndex; lineIndex++) {
    const line = lines[lineIndex]
    ranges.set(line.id, {
      start: lineIndex === startIndex ? startCol : 0,
      end: lineIndex === endIndex ? endCol + 1 : line.cells.length,
    })
  }
  return ranges
}

/**
 * text of a selection, ready to copy
 *
 * soft wrapped lines are joined and trailing blanks of each line dropped
 *
 * @param lines drawn lines, in order
 * @param selection selection to copy
 *
 * @returns selected text
 */
export const selectionText = (
  lines: TerminalLine[],
  selection: TerminalSelection | null
): string => {
  const ranges = selectionRanges(lines, selection)
  const parts: string[] = []
  let previousWrapped = false

  for (const line of lines) {
    const range = ranges.get(line.id)
    if (!range) continue

    const text = line.cells
      .slice(range.start, range.end)
      .map((cell) => cell.char)
      .join("")
    const continues = line.wrapped && range.end >= line.cells.length
    if (parts.length > 0 && !previousWrapped) parts.push("\n")
    parts.push(continues ? text : text.trimEnd())
    previousWrapped = continues
  }
  return parts.join("")
}

/**
 * a selection covering every drawn line
 *
 * @param lines drawn lines, in order
 *
 * @returns selection, or null without lines
 */
export const selectAll = (lines: TerminalLine[]): TerminalSelection | null => {
  const first = lines[0]
  const last = lines.at(-1)
  if (!first || !last) return null
  return {
    anchor: { lineId: first.id, col: 0 },
    focus: { lineId: last.id, col: Math.max(0, last.cells.length - 1) },
  }
}
