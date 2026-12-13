import { describe, expect, test } from "bun:test"
import {
  arrowKey,
  createSpanCache,
  DEFAULT_STYLE,
  lineSpans,
  lineText,
  sanitizePaste,
  TerminalEmulator,
  terminalScrollOffset,
  terminalText,
  selectAll,
  selectionRanges,
  selectionText,
  withModifiers,
} from "@/lib/ssh/terminal"

const screenText = (terminal: TerminalEmulator) => {
  const { lines } = terminal.snapshot()
  return lines.slice(-terminal.rows).map(lineText)
}

const cursor = (terminal: TerminalEmulator) => {
  const { cursor: position, lines } = terminal.snapshot()
  return { row: position.line - (lines.length - terminal.rows), col: position.col }
}

describe("TerminalEmulator", () => {
  test("prints text, handles carriage returns, line feeds and backspace", () => {
    const terminal = new TerminalEmulator(20, 3)
    terminal.write("hello\r\nworld\bD")

    expect(screenText(terminal)).toEqual(["hello", "worlD", ""])
    expect(cursor(terminal)).toEqual({ row: 1, col: 5 })
  })

  test("wraps long lines and scrolls into the scrollback", () => {
    const terminal = new TerminalEmulator(4, 2)
    terminal.write("abcdefgh\r\nij")

    expect(screenText(terminal)).toEqual(["efgh", "ij"])
    expect(terminal.snapshot().lines.map(lineText)).toEqual(["abcd", "efgh", "ij"])
  })

  test("keeps the scrollback bounded", () => {
    const terminal = new TerminalEmulator(10, 2, { scrollback: 3 })
    for (let line = 0; line < 10; line++) terminal.write(`${line}\r\n`)

    expect(terminal.snapshot().lines).toHaveLength(5)
  })

  test("handles split escape sequences", () => {
    const terminal = new TerminalEmulator(10, 2)
    terminal.write("a\x1b")
    terminal.write("[3")
    terminal.write("1mb")

    const [plain, red] = lineSpans(terminal.snapshot().lines[0])
    expect(plain).toMatchObject({ text: "a", style: DEFAULT_STYLE })
    expect(red.text.trimEnd()).toBe("b")
    expect(red.style.fg).toBe(1)
  })

  test("parses sgr colors and attributes", () => {
    const terminal = new TerminalEmulator(10, 1)
    terminal.write("\x1b[1;4;38;5;208;48;2;10;20;30mX\x1b[0mY")

    const [x, y] = terminal.snapshot().lines[0].cells
    expect(x.style).toMatchObject({ bold: true, underline: true, fg: 208, bg: "#0a141e" })
    expect(y.style).toBe(DEFAULT_STYLE)
  })

  test("moves the cursor and erases", () => {
    const terminal = new TerminalEmulator(10, 3)
    terminal.write("1111111111\r\n2222222222\r\n3333333333")
    terminal.write("\x1b[2;3H\x1b[K")

    expect(screenText(terminal)).toEqual(["1111111111", "22", "3333333333"])

    terminal.write("\x1b[1J")
    expect(screenText(terminal)).toEqual(["", "", "3333333333"])

    terminal.write("\x1b[2J\x1b[Hok")
    expect(screenText(terminal)).toEqual(["ok", "", ""])
  })

  test("inserts and deletes characters and lines", () => {
    const terminal = new TerminalEmulator(6, 3)
    terminal.write("abcdef\x1b[1;3H\x1b[2P")
    expect(screenText(terminal)[0]).toBe("abef")

    terminal.write("\x1b[1;2H\x1b[1@")
    expect(screenText(terminal)[0]).toBe("a bef")

    terminal.write("\r\nline2\x1b[1;1H\x1b[1L")
    expect(screenText(terminal)).toEqual(["", "a bef", "line2"])

    terminal.write("\x1b[1M")
    expect(screenText(terminal)).toEqual(["a bef", "line2", ""])
  })

  test("scrolls only inside the scroll region", () => {
    const terminal = new TerminalEmulator(5, 4)
    terminal.write("head\r\nr1\r\nr2\r\nfoot")
    terminal.write("\x1b[2;3r\x1b[3;1H\nr3")

    expect(screenText(terminal)).toEqual(["head", "r2", "r3", "foot"])
    expect(terminal.snapshot().lines).toHaveLength(4)
  })

  test("switches to the alternate screen and back", () => {
    const terminal = new TerminalEmulator(10, 2)
    terminal.write("shell $ ")
    terminal.write("\x1b[?1049h\x1b[Hvim")

    expect(screenText(terminal)).toEqual(["vim", ""])

    terminal.write("\x1b[?1049l")
    expect(screenText(terminal)).toEqual(["shell $", ""])
    expect(cursor(terminal)).toEqual({ row: 0, col: 8 })
  })

  test("tracks cursor key mode, cursor visibility and bracketed paste", () => {
    const terminal = new TerminalEmulator(10, 2)
    terminal.write("\x1b[?1h\x1b[?25l\x1b[?2004h")

    expect(terminal.applicationCursorKeys).toBe(true)
    expect(terminal.cursorVisible).toBe(false)
    expect(terminal.bracketedPaste).toBe(true)
  })

  test("ignores window titles", () => {
    const terminal = new TerminalEmulator(10, 1)
    terminal.write("\x1b]0;user@host: ~\x07$ \x1b]2;title\x1b\\x")

    expect(screenText(terminal)).toEqual(["$ x"])
  })

  test("answers cursor position queries", () => {
    const replies: string[] = []
    const terminal = new TerminalEmulator(10, 5, {
      onReply: (data) => replies.push(data),
    })
    terminal.write("\x1b[3;4H\x1b[6n")

    expect(replies).toEqual(["\x1b[3;4R"])
  })

  test("resizes without losing the cursor row", () => {
    const terminal = new TerminalEmulator(10, 4)
    terminal.write("a\r\nb\r\nc\r\nprompt")
    terminal.resize(5, 2)

    expect(screenText(terminal)).toEqual(["c", "promp"])
    expect(cursor(terminal).row).toBe(1)
  })

  test("brings rows back from the scrollback when growing again", () => {
    const terminal = new TerminalEmulator(10, 4)
    terminal.write("a\r\nb\r\nc\r\n$ ")
    terminal.resize(10, 2)
    expect(screenText(terminal)).toEqual(["c", "$"])

    terminal.resize(10, 4)
    expect(screenText(terminal)).toEqual(["a", "b", "c", "$"])
    expect(cursor(terminal)).toEqual({ row: 3, col: 2 })
  })

  test("resizing a full screen program leaves the shell intact after it exits", () => {
    const terminal = new TerminalEmulator(10, 4)
    terminal.write("a\r\nb\r\nc\r\n$ ")
    terminal.write("\x1b[?1049h\x1b[Htui")
    expect(terminal.snapshot().alternateScreen).toBe(true)

    // the keyboard opens and the program gets a smaller terminal
    terminal.resize(10, 2)
    terminal.write("\x1b[H\x1b[2Jsmall")
    expect(screenText(terminal)).toEqual(["small", ""])

    // it exits with the keyboard still open, then the keyboard closes
    terminal.write("\x1b[?1049l")
    expect(terminal.snapshot().alternateScreen).toBe(false)
    terminal.resize(10, 4)
    expect(screenText(terminal)).toEqual(["a", "b", "c", "$"])
    expect(cursor(terminal)).toEqual({ row: 3, col: 2 })
  })

  test("bumps line versions only for changed lines", () => {
    const terminal = new TerminalEmulator(10, 2)
    const [first, second] = terminal.snapshot().lines
    const before = second.version
    terminal.write("x")

    expect(first.version).toBeGreaterThan(0)
    expect(second.version).toBe(before)
  })
})

describe("lineSpans", () => {
  test("splits out the cursor cell", () => {
    const terminal = new TerminalEmulator(5, 1)
    terminal.write("abc")

    expect(
      lineSpans(terminal.snapshot().lines[0], 1).map(({ text, cursor }) => [text, cursor])
    ).toEqual([
      ["a", false],
      ["b", true],
      ["c  ", false],
    ])
  })
})

describe("keys", () => {
  test("follows the cursor key mode", () => {
    expect(arrowKey("up", false)).toBe("\x1b[A")
    expect(arrowKey("left", true)).toBe("\x1bOD")
  })

  test("applies sticky modifiers", () => {
    expect(withModifiers("c", { ctrl: true })).toBe("\x03")
    expect(withModifiers("[", { ctrl: true })).toBe("\x1b")
    expect(withModifiers("b", { alt: true })).toBe("\x1bb")
    expect(withModifiers("x", {})).toBe("x")
  })
})

describe("terminalScrollOffset", () => {
  const base = { lineHeight: 10, padding: 5, viewportHeight: 110 }

  test("rests on the screen when nothing covers the view", () => {
    // 100 scrollback lines and a 10 row screen, the screen fills the view exactly
    expect(
      terminalScrollOffset({
        ...base,
        lineCount: 110,
        cursorLine: 109,
        obscuredHeight: 0,
      })
    ).toBe(1_000)
    expect(
      terminalScrollOffset({ ...base, lineCount: 10, cursorLine: 3, obscuredHeight: 0 })
    ).toBe(0)
  })

  test("pans just enough to keep the cursor above the keyboard", () => {
    // cursor on the last row, 40 points covered
    expect(
      terminalScrollOffset({ ...base, lineCount: 10, cursorLine: 9, obscuredHeight: 40 })
    ).toBe(40)
    // cursor near the top, nothing needs to move
    expect(
      terminalScrollOffset({ ...base, lineCount: 10, cursorLine: 2, obscuredHeight: 40 })
    ).toBe(0)
    // cursor in the middle, pans part of the way
    expect(
      terminalScrollOffset({ ...base, lineCount: 10, cursorLine: 6, obscuredHeight: 40 })
    ).toBe(10)
  })
})

describe("createSpanCache", () => {
  test("returns new spans after a line changes in place, like clear does", () => {
    const terminal = new TerminalEmulator(10, 2)
    const cache = createSpanCache()
    terminal.write("old text")
    const line = terminal.snapshot().lines[0]
    const before = cache.spansFor(line, null)

    expect(cache.spansFor(line, null)).toBe(before)

    terminal.write("\x1b[H\x1b[2J")
    const after = cache.spansFor(terminal.snapshot().lines[0], null)
    expect(terminal.snapshot().lines[0]).toBe(line)
    expect(after).not.toBe(before)
    expect(
      after
        .map((span) => span.text)
        .join("")
        .trim()
    ).toBe("")
  })

  test("rebuilds when the cursor moves onto a line", () => {
    const terminal = new TerminalEmulator(10, 1)
    const cache = createSpanCache()
    const line = terminal.snapshot().lines[0]

    expect(cache.spansFor(line, 2)).not.toBe(cache.spansFor(line, null))
  })
})

describe("terminalText", () => {
  test("joins soft wrapped lines and keeps real line breaks", () => {
    const terminal = new TerminalEmulator(5, 4)
    terminal.write("abcdefgh\r\nend\r\n")

    expect(terminalText(terminal.snapshot().lines)).toBe("abcdefgh\nend")
  })

  test("forgets a wrap once the line is cleared", () => {
    const terminal = new TerminalEmulator(5, 3)
    terminal.write("abcdefgh\x1b[1;1H\x1b[2Kxy")

    expect(terminalText(terminal.snapshot().lines)).toBe("xy\nfgh")
  })
})

describe("selection", () => {
  const setup = () => {
    const terminal = new TerminalEmulator(6, 4)
    terminal.write("hello\r\nabcdefghij\r\nend")
    return { terminal, lines: terminal.snapshot().lines }
  }

  test("resolves ranges in either drag direction", () => {
    const { lines } = setup()
    const forward = {
      anchor: { lineId: lines[0].id, col: 1 },
      focus: { lineId: lines[1].id, col: 2 },
    }
    const backward = { anchor: forward.focus, focus: forward.anchor }

    const expected = new Map([
      [lines[0].id, { start: 1, end: 6 }],
      [lines[1].id, { start: 0, end: 3 }],
    ])
    expect(selectionRanges(lines, forward)).toEqual(expected)
    expect(selectionRanges(lines, backward)).toEqual(expected)
  })

  test("copies text, joining soft wraps and trimming line ends", () => {
    const { lines } = setup()
    const selection = {
      anchor: { lineId: lines[0].id, col: 1 },
      focus: { lineId: lines[3].id, col: 1 },
    }

    expect(selectionText(lines, selection)).toBe("ello\nabcdefghij\nen")
  })

  test("follows its text as output scrolls, and drops once the text is gone", () => {
    const terminal = new TerminalEmulator(6, 2, { scrollback: 1 })
    terminal.write("one\r\ntwo")
    const [first] = terminal.snapshot().lines
    const selection = {
      anchor: { lineId: first.id, col: 0 },
      focus: { lineId: first.id, col: 2 },
    }

    terminal.write("\r\nthree")
    expect(selectionText(terminal.snapshot().lines, selection)).toBe("one")

    terminal.write("\r\nfour\r\nfive")
    expect(selectionText(terminal.snapshot().lines, selection)).toBe("")
  })

  test("selects everything and marks selected spans", () => {
    const { lines } = setup()
    expect(selectionText(lines, selectAll(lines))).toBe("hello\nabcdefghij\nend")

    const spans = lineSpans(lines[0], null, { start: 1, end: 3 })
    expect(spans.map(({ text, selected }) => [text, selected])).toEqual([
      ["h", false],
      ["el", true],
      ["lo ", false],
    ])
  })
})

describe("hostile output", () => {
  test("a huge insert count only fills the rest of the row", () => {
    const terminal = new TerminalEmulator(10, 2)
    terminal.write("abcdef\x1b[1;3H\x1b[99999999@")
    const line = terminal.snapshot().lines[0]
    expect(line.cells).toHaveLength(10)
    expect(line.cells.map((cell) => cell.char).join("")).toBe("ab        ")
  })

  test("output after a bad sequence still applies", () => {
    const terminal = new TerminalEmulator(10, 2)
    terminal.write("\x1b[99999999@")
    terminal.write("ok")
    expect(
      terminal
        .snapshot()
        .lines[0].cells.map((cell) => cell.char)
        .join("")
        .trim()
    ).toBe("ok")
  })

  test("thousands of truecolor styles keep rendering", () => {
    const terminal = new TerminalEmulator(20, 2)
    for (let index = 0; index < 6_000; index++)
      terminal.write(`\x1b[H\x1b[38;2;${index % 256};${Math.floor(index / 256)};1mx`)
    const cell = terminal.snapshot().lines[0].cells[0]
    expect(cell.char).toBe("x")
    expect(cell.style.fg).toBe("#6f1701")
  })
})

describe("sanitizePaste", () => {
  test("drops escapes so a paste cannot end early or send commands", () => {
    expect(sanitizePaste("echo hi\x1b[201~; rm -rf ~\n")).toBe("echo hi[201~; rm -rf ~\r")
    expect(sanitizePaste("a\x9bb")).toBe("ab")
  })

  test("sends line breaks as enter", () => {
    expect(sanitizePaste("one\r\ntwo\nthree")).toBe("one\rtwo\rthree")
  })
})

describe("characters split between writes", () => {
  test("a utf16 pair split across two writes stays one character", () => {
    const terminal = new TerminalEmulator(10, 2)
    terminal.write("ab\ud83d")
    terminal.write("\ude00cd")
    const cells = terminal.snapshot().lines[0].cells
    expect(cells.slice(0, 5).map((cell) => cell.char)).toEqual(["a", "b", "😀", "c", "d"])
  })
})

describe("a new shell session", () => {
  test("leaves the modes of a shell that dropped inside a full screen program", () => {
    const terminal = new TerminalEmulator(20, 6)
    terminal.write("$ ls\r\nold output\r\n")
    // vim style: alternate screen, scroll region, app cursor keys, bracketed paste, color
    terminal.write("\x1b[?1049h\x1b[2;4r\x1b[?1h\x1b[?2004h\x1b[?25l\x1b[31m")

    terminal.startSession()
    terminal.write("new")

    const snapshot = terminal.snapshot()
    expect(snapshot.alternateScreen).toBe(false)
    expect(snapshot.cursorVisible).toBe(true)
    expect(terminal.applicationCursorKeys).toBe(false)
    expect(terminal.bracketedPaste).toBe(false)
    const text = snapshot.lines.map((line) => lineText(line))
    // the old output stays, new output is not confined to the old scroll region
    expect(text).toContain("old output")
    const newLine = snapshot.lines.find((line) => lineText(line).startsWith("new"))
    expect(newLine?.cells[0].style.fg).toBeNull()
  })
})
