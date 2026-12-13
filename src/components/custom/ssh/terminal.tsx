import type { TerminalSource } from "@/lib/hooks/servers/ssh-shell"
import {
  createSpanCache,
  selectAll as selectAllLines,
  selectionRanges,
  selectionText,
  TERMINAL_KEYS,
  terminalScrollOffset,
  type TerminalLine,
  type TerminalPoint,
  type TerminalSelection,
  type TerminalSpan,
  type TerminalStyle,
} from "@/lib/ssh/terminal"
import { perfEnabled, recordPrepare } from "@/lib/ssh/perf"
import { createRowEncoder, spanColors, TERMINAL_THEME } from "@/lib/ssh/theme"
import { TerminalRowsNative } from "@/modules/cooler-ssh"
import * as Clipboard from "expo-clipboard"
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type TextLayoutEventData,
  type TextStyle,
} from "react-native"
import { Gesture, GestureDetector, ScrollView } from "react-native-gesture-handler"
import Animated, { FadeInUp, FadeOutUp } from "react-native-reanimated"

const MONOSPACE = Platform.select({ ios: "Menlo", default: "monospace" })
const FONT_SIZE = 12
const LINE_HEIGHT = 16
const PADDING = 10

// characters measured at once, fewer than fit on the narrowest phone
const MEASURE_SAMPLE = "M".repeat(20)

// lines that can be scrolled through, only those near the visible area are drawn
const MAX_RENDERED_LINES = 1_000

// lines drawn beyond the visible area, so short scrolls never show blank rows
const WINDOW_MARGIN_LINES = 30

// how close to the end counts as following new output
const FOLLOW_THRESHOLD = 48

// how long a press must hold before it starts a selection
const SELECT_DELAY_MS = 350

// extra room around a selection handle that still grabs it
const HANDLE_SIZE = 14
const HANDLE_HIT_SLOP = 16

const HANDLE_COLOR = "#60A5FA"

// height of the selection actions at the top of the terminal
const ACTIONS_HEIGHT = 44

// ios selects through the system's own text interaction in the native rows, elsewhere the terminal selects
const NATIVE_SELECTION = Platform.OS === "ios" && TerminalRowsNative !== null

const NO_RANGE: number[] = []

/**
 * text style of a span
 *
 * plain spans share one object per terminal style, so rows that redraw do
 * not allocate styles for unchanged colors
 */
const styleCache = new Map<TerminalStyle, TextStyle>()

const spanStyle = (
  style: TerminalStyle,
  cursor: boolean,
  selected: boolean
): TextStyle => {
  if (!cursor && !selected) {
    const cached = styleCache.get(style)
    if (cached) return cached
  }

  const colors = spanColors(style, cursor, selected)
  const textStyle: TextStyle = {
    color: colors.fg,
    backgroundColor: colors.bg ?? undefined,
    fontWeight: colors.bold ? "bold" : undefined,
    fontStyle: colors.italic ? "italic" : undefined,
    textDecorationLine: colors.underline ? "underline" : undefined,
  }
  if (!cursor && !selected) styleCache.set(style, textStyle)
  return textStyle
}

/**
 * one terminal row
 *
 * takes spans rather than the line, lines change in place and memoizing on
 * them, as the react compiler does, would keep drawing stale text
 */
const Row = memo(function Row({ spans }: { spans: TerminalSpan[] }) {
  // a single style needs no nested text, halving the native views of plain output
  if (spans.length === 1) {
    const [span] = spans
    return (
      <Text
        numberOfLines={1}
        ellipsizeMode="clip"
        style={[styles.row, spanStyle(span.style, span.cursor, span.selected)]}>
        {span.text}
      </Text>
    )
  }

  return (
    <Text numberOfLines={1} ellipsizeMode="clip" style={styles.row}>
      {spans.map((span, index) => (
        <Text key={index} style={spanStyle(span.style, span.cursor, span.selected)}>
          {span.text}
        </Text>
      ))}
    </Text>
  )
})

export type TerminalViewHandle = {
  /** show the keyboard */
  focus: () => void
  /** hide the keyboard */
  blur: () => void
  /** select all output in the terminal */
  selectAll: () => void
}

type TerminalViewProps = {
  /** terminal frames, the view subscribes so output never rerenders its parent */
  source: TerminalSource
  /** called with the columns and rows that fit, whenever they change */
  onResize: (size: { cols: number; rows: number }) => void
  /** called with typed text, already mapped to terminal input */
  onInput: (data: string) => void
  /** called when the keyboard opens or closes */
  onFocusChange?: (focused: boolean) => void
  /**
   * height covered at the bottom, as by the keyboard
   *
   * the shell keeps its size and only pans, full screen programs are sized to
   * fit above it
   */
  obscuredHeight?: number
}

type Handle = "anchor" | "focus"

/**
 * terminal output with keyboard input and text selection
 *
 * typing goes through a hidden text input that is cleared after every
 * change, so each keystroke reaches the shell instead of being edited locally.
 * a long press starts selecting, dragging the handles adjusts the selection
 */
export const TerminalView = forwardRef<TerminalViewHandle, TerminalViewProps>(
  function TerminalView(
    { source, onResize, onInput, onFocusChange, obscuredHeight = 0 },
    ref
  ) {
    const snapshot = useSyncExternalStore(source.subscribe, source.getSnapshot)
    const inputRef = useRef<TextInput>(null)
    const [focused, setFocused] = useState(false)
    const [charWidth, setCharWidth] = useState<number | null>(null)
    const [frame, setFrame] = useState<{ width: number; height: number } | null>(null)
    const [selection, setSelection] = useState<TerminalSelection | null>(null)
    const [copied, setCopied] = useState(false)
    const lastSizeRef = useRef<string | null>(null)
    const scrollRef = useRef<ScrollView>(null)
    const followsRef = useRef(true)

    // drawn lines, the newest scrollback followed by the screen
    const first = snapshot ? Math.max(0, snapshot.lines.length - MAX_RENDERED_LINES) : 0
    const drawn = useMemo<TerminalLine[]>(
      () => (snapshot ? snapshot.lines.slice(first) : []),
      [first, snapshot]
    )
    const drawnRef = useRef(drawn)
    drawnRef.current = drawn
    const selectionRef = useRef(selection)
    selectionRef.current = selection

    const reportSize = useCallback(
      (width: number, height: number, measuredCharWidth: number) => {
        const cols = Math.max(20, Math.floor((width - PADDING * 2) / measuredCharWidth))
        const rows = Math.max(5, Math.floor((height - PADDING * 2) / LINE_HEIGHT))
        const key = `${cols}x${rows}`
        if (key === lastSizeRef.current) return

        lastSizeRef.current = key
        onResize({ cols, rows })
      },
      [onResize]
    )

    const onFrameLayout = ({ nativeEvent }: LayoutChangeEvent) => {
      const { width, height } = nativeEvent.layout
      setFrame({ width, height })
    }

    // the shell keeps its size while the keyboard is open, full screen programs fit above it instead
    const alternateScreen = snapshot?.alternateScreen ?? false
    useEffect(() => {
      if (!frame || !charWidth) return
      reportSize(
        frame.width,
        frame.height - (alternateScreen ? obscuredHeight : 0),
        charWidth
      )
    }, [alternateScreen, charWidth, frame, obscuredHeight, reportSize])

    // the laid out line width is the glyph advance, unlike the view frame
    const onMeasureText = ({
      nativeEvent,
    }: NativeSyntheticEvent<TextLayoutEventData>) => {
      const width = nativeEvent.lines[0]?.width
      if (width) setCharWidth(width / MEASURE_SAMPLE.length)
    }

    const lineCount = drawn.length
    const cursorLine = snapshot ? snapshot.cursor.line - first : 0
    const target = frame
      ? terminalScrollOffset({
          lineCount,
          cursorLine,
          lineHeight: LINE_HEIGHT,
          padding: PADDING,
          viewportHeight: frame.height,
          obscuredHeight,
        })
      : 0
    const targetRef = useRef(target)
    targetRef.current = target

    // true while a finger drags the view or it is still coasting
    const interactingRef = useRef(false)

    const follow = () =>
      scrollRef.current?.scrollTo({ y: targetRef.current, animated: false })

    // follows output until the user scrolls back or selects, never during a drag
    useEffect(() => {
      if (followsRef.current && !interactingRef.current && !selectionRef.current) follow()
    }, [target, snapshot?.version])

    /** after a scroll settles, follow again only if it ended at the live screen */
    const settle = (offset: number) => {
      interactingRef.current = false
      followsRef.current = offset >= targetRef.current - FOLLOW_THRESHOLD
    }

    // where the user scrolled to, only read while not following the output
    const [viewOffset, setViewOffset] = useState(0)

    const onScroll = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!followsRef.current || interactingRef.current)
        setViewOffset(nativeEvent.contentOffset.y)
    }

    const onScrollBeginDrag = () => {
      // the drawn window starts where the view rests, not at a stale offset
      setViewOffset(targetRef.current)
      interactingRef.current = true
      followsRef.current = false
    }

    // settles when the finger lifts, a fling that coasts on marks itself busy again until it stops
    const onScrollEndDrag = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) =>
      settle(nativeEvent.contentOffset.y)

    const onMomentumScrollBegin = () => {
      interactingRef.current = true
    }

    const onMomentumScrollEnd = ({
      nativeEvent,
    }: NativeSyntheticEvent<NativeScrollEvent>) => settle(nativeEvent.contentOffset.y)

    /**
     * the cell under a point of the scroll content
     *
     * @param x content x
     * @param y content y
     *
     * @returns cell, or null without lines
     */
    const pointAt = (x: number, y: number): TerminalPoint | null => {
      const lines = drawnRef.current
      if (lines.length === 0 || !charWidth) return null
      const row = Math.min(
        lines.length - 1,
        Math.max(0, Math.floor((y - PADDING) / LINE_HEIGHT))
      )
      const line = lines[row]
      const col = Math.min(
        line.cells.length - 1,
        Math.max(0, Math.floor((x - PADDING) / charWidth))
      )
      return { lineId: line.id, col }
    }

    /** where a selection endpoint is drawn, in content coordinates */
    const handlePosition = (point: TerminalPoint, edge: "start" | "end") => {
      const row = drawnRef.current.findIndex((line) => line.id === point.lineId)
      if (row < 0 || !charWidth) return null
      return {
        x: PADDING + (edge === "start" ? point.col : point.col + 1) * charWidth,
        y: PADDING + (edge === "start" ? row : row + 1) * LINE_HEIGHT,
      }
    }

    /** the endpoint that comes first in the text, and the one that comes last */
    const orderedEnds = (current: TerminalSelection) => {
      const lines = drawnRef.current
      const index = (point: TerminalPoint) =>
        lines.findIndex((line) => line.id === point.lineId)
      const anchorFirst =
        index(current.anchor) < index(current.focus) ||
        (index(current.anchor) === index(current.focus) &&
          current.anchor.col <= current.focus.col)
      return anchorFirst
        ? { start: "anchor" as Handle, end: "focus" as Handle }
        : { start: "focus" as Handle, end: "anchor" as Handle }
    }

    const clearSelection = () => {
      setSelection(null)
      setCopied(false)
    }

    useImperativeHandle(ref, () => ({
      focus: () => inputRef.current?.focus(),
      blur: () => inputRef.current?.blur(),
      selectAll: () => setSelection(selectAllLines(drawnRef.current)),
    }))

    /**
     * take a selection the user made in the native rows
     *
     * @param range start row, start col, end row and end col (exclusive) among the drawn lines, empty for none
     */
    const onNativeSelection = ({ nativeEvent }: { nativeEvent: { range: number[] } }) => {
      const [startRow, startCol, endRow, endCol] = nativeEvent.range
      const lines = drawnRef.current
      const start = lines[startRow]
      const end = lines[endRow]
      if (nativeEvent.range.length !== 4 || !start || !end) {
        clearSelection()
        return
      }

      followsRef.current = false
      setCopied(false)
      setSelection({
        anchor: { lineId: start.id, col: Math.min(startCol, start.cells.length - 1) },
        focus: {
          lineId: end.id,
          col: Math.max(0, Math.min(endCol, end.cells.length) - 1),
        },
      })
    }

    const copySelection = async () => {
      await Clipboard.setStringAsync(
        selectionText(drawnRef.current, selectionRef.current)
      )
      setCopied(true)
      setTimeout(clearSelection, 700)
    }

    /**
     * a drag gesture for one selection handle
     *
     * each handle has its own view and gesture, so nothing needs manual
     * activation, which reanimated only allows from worklets
     *
     * @param edge which end of the selection the handle sits on
     */
    const handleGesture = (edge: "start" | "end") => {
      let origin: { x: number; y: number } | null = null
      let handle: Handle | null = null
      return Gesture.Pan()
        .runOnJS(true)
        .minDistance(0)
        .onBegin(() => {
          const current = selectionRef.current
          if (!current) return
          const ends = orderedEnds(current)
          handle = edge === "start" ? ends.start : ends.end
          const position = handlePosition(current[handle], edge)
          // aims at the cell the handle marks, not the handle's own center
          origin = position && {
            x: position.x + (edge === "start" ? 1 : -1) * (charWidth ?? 0) * 0.5,
            y: position.y + (edge === "start" ? 1 : -1) * LINE_HEIGHT * 0.5,
          }
        })
        .onUpdate(({ translationX, translationY }) => {
          if (!origin || !handle) return
          const point = pointAt(origin.x + translationX, origin.y + translationY)
          const moving = handle
          if (point)
            setSelection((current) =>
              current ? { ...current, [moving]: point } : current
            )
        })
        .onFinalize(() => {
          origin = null
          handle = null
        })
    }

    const startHandleGesture = useMemo(() => handleGesture("start"), [charWidth])
    const endHandleGesture = useMemo(() => handleGesture("end"), [charWidth])

    const gesture = useMemo(() => {
      // long press then drag selects, like native text
      const select = Gesture.Pan()
        .runOnJS(true)
        .activateAfterLongPress(SELECT_DELAY_MS)
        .onStart(({ x, y }) => {
          const point = pointAt(x, y)
          if (!point) return
          followsRef.current = false
          inputRef.current?.blur()
          setCopied(false)
          setSelection({ anchor: point, focus: point })
        })
        .onUpdate(({ x, y }) => {
          const point = pointAt(x, y)
          if (point)
            setSelection((current) => (current ? { ...current, focus: point } : current))
        })

      // a tap types into the terminal, or ends a selection
      const tap = Gesture.Tap()
        .runOnJS(true)
        .onEnd((_, success) => {
          if (!success) return
          if (selectionRef.current) clearSelection()
          else inputRef.current?.focus()
        })

      // the native rows take both on ios
      return Gesture.Exclusive(
        select.enabled(!NATIVE_SELECTION),
        tap.enabled(!NATIVE_SELECTION)
      )
    }, [charWidth])

    const spanCacheRef = useRef<ReturnType<typeof createSpanCache> | null>(null)
    spanCacheRef.current ??= createSpanCache()
    const encoderRef = useRef<ReturnType<typeof createRowEncoder> | null>(null)
    encoderRef.current ??= createRowEncoder()

    const ranges = useMemo(() => selectionRanges(drawn, selection), [drawn, selection])

    // the selection as the native rows take it, start row, start col, end row and end col (exclusive)
    const nativeRange = useMemo(() => {
      if (!NATIVE_SELECTION || !selection) return NO_RANGE
      const index = (point: TerminalPoint) =>
        drawn.findIndex((line) => line.id === point.lineId)
      const anchor = index(selection.anchor)
      const focus = index(selection.focus)
      if (anchor < 0 || focus < 0) return NO_RANGE

      const anchorFirst =
        anchor < focus ||
        (anchor === focus && selection.anchor.col <= selection.focus.col)
      return anchorFirst
        ? [anchor, selection.anchor.col, focus, selection.focus.col + 1]
        : [focus, selection.focus.col, anchor, selection.anchor.col + 1]
    }, [drawn, selection])

    // only lines near the visible area are drawn, spacers keep every offset where it would be
    const visibleOffset =
      followsRef.current && !interactingRef.current ? target : viewOffset
    const viewportLines = frame ? Math.ceil(frame.height / LINE_HEIGHT) : 60
    const windowStart = Math.max(
      0,
      Math.min(
        lineCount,
        Math.floor((visibleOffset - PADDING) / LINE_HEIGHT) - WINDOW_MARGIN_LINES
      )
    )
    const windowEnd = Math.min(
      lineCount,
      Math.max(
        windowStart,
        Math.ceil((visibleOffset - PADDING) / LINE_HEIGHT) + viewportLines
      ) + WINDOW_MARGIN_LINES
    )

    const rows = useMemo(() => {
      if (!snapshot) return null
      const startedAt = perfEnabled ? performance.now() : 0
      const cache = spanCacheRef.current!
      const encoder = encoderRef.current!
      // the style table may start over here, before any row of this frame is encoded
      encoder.startFrame()
      const showCursor = focused && snapshot.cursorVisible && !selection
      const visible = drawn.slice(windowStart, windowEnd)
      cache.prune(new Set(visible.map((line) => line.id)))

      const spans = visible.map((line, offset) =>
        cache.spansFor(
          line,
          showCursor && first + windowStart + offset === snapshot.cursor.line
            ? snapshot.cursor.col
            : null,
          // the system draws a native selection itself
          NATIVE_SELECTION ? null : (ranges.get(line.id) ?? null)
        )
      )

      // one native view spans every line and draws the visible ones, the fallback is a text view per row
      const result = TerminalRowsNative ? (
        <TerminalRowsNative
          pointerEvents={NATIVE_SELECTION ? "auto" : "none"}
          style={StyleSheet.absoluteFill}
          lines={spans.map(encoder.encode)}
          palette={encoder.palette()}
          fontSize={FONT_SIZE}
          lineHeight={LINE_HEIGHT}
          firstRow={windowStart}
          rowCount={drawn.length}
          columns={drawn.at(-1)?.cells.length ?? 80}
          inset={PADDING}
          selection={NATIVE_SELECTION ? nativeRange : undefined}
          onSelectionChange={NATIVE_SELECTION ? onNativeSelection : undefined}
          onTap={NATIVE_SELECTION ? () => inputRef.current?.focus() : undefined}
        />
      ) : (
        <>
          <View style={{ height: windowStart * LINE_HEIGHT }} />
          {spans.map((rowSpans, offset) => (
            <Row key={visible[offset].id} spans={rowSpans} />
          ))}
          <View style={{ height: (lineCount - windowEnd) * LINE_HEIGHT }} />
        </>
      )
      if (perfEnabled) recordPrepare(performance.now() - startedAt)
      return result
    }, [
      drawn,
      first,
      focused,
      lineCount,
      nativeRange,
      ranges,
      selection,
      snapshot,
      windowEnd,
      windowStart,
    ])

    // a selection whose text scrolled out of the buffer ends
    useEffect(() => {
      if (selection && ranges.size === 0) clearSelection()
    }, [ranges, selection])

    // lines scrolled under the selection actions come back once they close
    useEffect(() => {
      if (NATIVE_SELECTION && !selection && viewOffset < 0)
        scrollRef.current?.scrollTo({ y: 0, animated: true })
    }, [selection])

    const ends = selection && !NATIVE_SELECTION ? orderedEnds(selection) : null
    const startHandle =
      selection && ends ? handlePosition(selection[ends.start], "start") : null
    const endHandle =
      selection && ends ? handlePosition(selection[ends.end], "end") : null

    return (
      <View style={styles.frame} onLayout={onFrameLayout}>
        <Text style={[styles.row, styles.measure]} onTextLayout={onMeasureText}>
          {MEASURE_SAMPLE}
        </Text>

        <ScrollView
          ref={scrollRef}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="always"
          showsVerticalScrollIndicator={false}
          // the view sits below a transparent header, ios must not inset its content for it
          contentInsetAdjustmentBehavior="never"
          automaticallyAdjustContentInsets={false}
          automaticallyAdjustKeyboardInsets={false}
          onScroll={onScroll}
          onScrollBeginDrag={onScrollBeginDrag}
          onScrollEndDrag={onScrollEndDrag}
          onMomentumScrollBegin={onMomentumScrollBegin}
          onMomentumScrollEnd={onMomentumScrollEnd}
          scrollEventThrottle={100}
          // ios lets the lines under the selection actions scroll into view, the actions never hide them
          contentInset={{ top: selection ? ACTIONS_HEIGHT : 0 }}
          onContentSizeChange={() => {
            if (followsRef.current && !interactingRef.current && !selectionRef.current)
              follow()
          }}>
          <GestureDetector gesture={gesture}>
            <View
              collapsable={false}
              style={[styles.content, { paddingBottom: PADDING + obscuredHeight }]}>
              {rows}
              {/* the native rows lie over the lines' full height */}
              {TerminalRowsNative ? (
                <View style={{ height: lineCount * LINE_HEIGHT }} />
              ) : null}
              {startHandle ? (
                <GestureDetector gesture={startHandleGesture}>
                  <View
                    hitSlop={HANDLE_HIT_SLOP}
                    style={[
                      styles.handle,
                      {
                        left: startHandle.x - HANDLE_SIZE / 2,
                        top: startHandle.y - HANDLE_SIZE,
                      },
                    ]}
                  />
                </GestureDetector>
              ) : null}
              {endHandle ? (
                <GestureDetector gesture={endHandleGesture}>
                  <View
                    hitSlop={HANDLE_HIT_SLOP}
                    style={[
                      styles.handle,
                      { left: endHandle.x - HANDLE_SIZE / 2, top: endHandle.y },
                    ]}
                  />
                </GestureDetector>
              ) : null}
            </View>
          </GestureDetector>
        </ScrollView>

        {selection ? (
          <Animated.View
            entering={FadeInUp.duration(180)}
            exiting={FadeOutUp.duration(150)}
            style={styles.actions}>
            <View style={styles.actionGroup}>
              <Pressable
                accessibilityRole="button"
                hitSlop={8}
                onPress={() => void copySelection()}>
                <Text style={[styles.action, styles.primaryAction]}>
                  {copied ? "Copied" : "Copy"}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                hitSlop={8}
                onPress={() => setSelection(selectAllLines(drawnRef.current))}>
                <Text style={styles.action}>Select All</Text>
              </Pressable>
            </View>
            <Pressable accessibilityRole="button" hitSlop={8} onPress={clearSelection}>
              <Text style={styles.action}>Done</Text>
            </Pressable>
          </Animated.View>
        ) : null}

        <TextInput
          ref={inputRef}
          value=""
          style={styles.input}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          spellCheck={false}
          textContentType="none"
          importantForAutofill="no"
          // visible-password turns off suggestions on android keyboards
          keyboardType={Platform.OS === "android" ? "visible-password" : "ascii-capable"}
          keyboardAppearance="dark"
          smartInsertDelete={false}
          submitBehavior="submit"
          caretHidden
          contextMenuHidden
          onFocus={() => {
            setFocused(true)
            onFocusChange?.(true)
          }}
          onBlur={() => {
            setFocused(false)
            onFocusChange?.(false)
          }}
          onChangeText={(text) =>
            text && onInput(text.replace(/\n/g, TERMINAL_KEYS.enter))
          }
          onKeyPress={({ nativeEvent }) =>
            nativeEvent.key === "Backspace" && onInput(TERMINAL_KEYS.backspace)
          }
          onSubmitEditing={() => onInput(TERMINAL_KEYS.enter)}
        />
      </View>
    )
  }
)

const styles = StyleSheet.create({
  frame: {
    flex: 1,
    overflow: "hidden",
    borderRadius: 26,
    backgroundColor: TERMINAL_THEME.background,
  },
  // the content fills the view, so taps below the last line still focus the terminal
  scrollContent: {
    flexGrow: 1,
  },
  content: {
    flexGrow: 1,
    padding: PADDING,
  },
  row: {
    height: LINE_HEIGHT,
    lineHeight: LINE_HEIGHT,
    fontFamily: MONOSPACE,
    fontSize: FONT_SIZE,
    color: TERMINAL_THEME.foreground,
  },
  // wide enough that the sample never wraps, so its first line holds every glyph
  measure: {
    position: "absolute",
    width: 1_000,
    height: LINE_HEIGHT,
    opacity: 0,
  },
  handle: {
    position: "absolute",
    width: HANDLE_SIZE,
    height: HANDLE_SIZE,
    borderRadius: HANDLE_SIZE / 2,
    backgroundColor: HANDLE_COLOR,
  },
  // spans the top of the terminal, clear of its rounded corners
  actions: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: ACTIONS_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 22,
    backgroundColor: "#1E293B",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#334155",
  },
  actionGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 20,
  },
  action: {
    fontSize: 15,
    fontWeight: "600",
    color: TERMINAL_THEME.foreground,
  },
  primaryAction: {
    color: HANDLE_COLOR,
  },
  input: {
    position: "absolute",
    width: 1,
    height: 1,
    opacity: 0,
  },
})
