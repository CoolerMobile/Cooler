import CoreText
import ExpoModulesCore
import UIKit

/// one terminal row from javascript
struct TerminalLineRecord: Record {
  @Field var text: String = ""
  /// runs of the row as triples: cells, utf16 length, style index
  @Field var runs: [Int] = []
}

/// a style ready to draw
private struct ResolvedStyle {
  let foreground: CGColor
  let background: CGColor?
  let bold: Bool
  let italic: Bool
  let underline: Bool
}

private let defaultForeground = CGColor(srgbRed: 0.89, green: 0.91, blue: 0.94, alpha: 1)

/**
 * parse a hex color
 *
 * @param hex `#rrggbb` or `#rrggbbaa`
 *
 * @returns color, nil when malformed
 */
private func parseColor(_ hex: String?) -> CGColor? {
  guard let hex, hex.hasPrefix("#") else { return nil }
  let digits = hex.dropFirst()
  guard digits.count == 6 || digits.count == 8, let value = UInt64(digits, radix: 16) else { return nil }

  let hasAlpha = digits.count == 8
  let red = CGFloat((value >> (hasAlpha ? 24 : 16)) & 0xff) / 255
  let green = CGFloat((value >> (hasAlpha ? 16 : 8)) & 0xff) / 255
  let blue = CGFloat((value >> (hasAlpha ? 8 : 0)) & 0xff) / 255
  let alpha = hasAlpha ? CGFloat(value & 0xff) / 255 : 1
  return CGColor(srgbRed: red, green: green, blue: blue, alpha: alpha)
}

/// the monospaced fonts rows are drawn with, per size
private final class TerminalFonts {
  let regular: CTFont
  let bold: CTFont
  let italic: CTFont
  let boldItalic: CTFont
  /// advance of one cell
  let cellWidth: CGFloat
  let ascent: CGFloat
  let descent: CGFloat

  init(size: CGFloat) {
    regular = CTFontCreateWithName("Menlo-Regular" as CFString, size, nil)
    bold = CTFontCreateWithName("Menlo-Bold" as CFString, size, nil)
    italic = CTFontCreateWithName("Menlo-Italic" as CFString, size, nil)
    boldItalic = CTFontCreateWithName("Menlo-BoldItalic" as CFString, size, nil)
    ascent = CTFontGetAscent(regular)
    descent = CTFontGetDescent(regular)

    var character: UniChar = 0x4d // M
    var glyph: CGGlyph = 0
    var advance = CGSize.zero
    CTFontGetGlyphsForCharacters(regular, &character, &glyph, 1)
    CTFontGetAdvancesForGlyphs(regular, .horizontal, &glyph, &advance, 1)
    cellWidth = advance.width
  }

  func font(bold: Bool, italic: Bool) -> CTFont {
    switch (bold, italic) {
    case (true, true): return boldItalic
    case (true, false): return self.bold
    case (false, true): return self.italic
    default: return regular
    }
  }
}

/// a boundary between two cells, rows count from the first line javascript has
final class TerminalTextPosition: UITextPosition {
  let row: Int
  let col: Int

  init(row: Int, col: Int) {
    self.row = row
    self.col = col
  }

  /// whether this boundary comes before another
  func precedes(_ other: TerminalTextPosition) -> Bool {
    row < other.row || (row == other.row && col < other.col)
  }
}

/// cells between two boundaries, always in reading order
final class TerminalTextRange: UITextRange {
  let from: TerminalTextPosition
  let to: TerminalTextPosition

  init(_ first: TerminalTextPosition, _ second: TerminalTextPosition) {
    let ordered = second.precedes(first)
    from = ordered ? second : first
    to = ordered ? first : second
  }

  override var start: UITextPosition { from }
  override var end: UITextPosition { to }
  override var isEmpty: Bool { from.row == to.row && from.col == to.col }
}

/// the part of one row a selection covers
private final class TerminalSelectionRect: UITextSelectionRect {
  private let frame: CGRect
  private let startsHere: Bool
  private let endsHere: Bool

  init(frame: CGRect, startsHere: Bool, endsHere: Bool) {
    self.frame = frame
    self.startsHere = startsHere
    self.endsHere = endsHere
  }

  override var rect: CGRect { frame }
  override var writingDirection: NSWritingDirection { .leftToRight }
  override var containsStart: Bool { startsHere }
  override var containsEnd: Bool { endsHere }
  override var isVertical: Bool { false }
}

/**
 * draws terminal rows and lets them be selected like any system text
 *
 * the view spans every row javascript knows of, but only the rows near the
 * visible area are sent and drawn, in a canvas placed where they sit. cells
 * sit on a fixed grid, so columns never drift
 *
 * selection is the system's own text interaction, with its handles, loupe and
 * highlight. its edit menu stays hidden, the terminal shows its own actions
 */
public final class TerminalRowsView: ExpoView, UITextInput {
  private let canvas = TerminalCanvas()
  private let textInteraction = UITextInteraction(for: .nonEditable)

  /// the selection after the user changed it, as `range` start row, start col, end row, end col
  let onSelectionChange = EventDispatcher()
  /// a tap that did not select, the terminal takes it as a request to type
  let onTap = EventDispatcher()

  /// index of the first drawn row among every row
  private var firstRow = 0
  /// rows the view spans, drawn or not
  private var rowCount = 0
  /// columns of a row
  private var columns = 80
  /// columns every row is treated as having, at least `columns`
  private var width = 80
  /// space between the view's edges and its rows
  private var inset: CGFloat = 0

  private var selection: TerminalTextRange?
  /// the selection javascript sent, applied once every prop of the update is in
  private var pendingSelection: [Int]?
  /// selections sent to javascript that it has not echoed back yet, oldest first
  private var unechoed: [[Int]] = [[]]
  /// cells of drawn rows, built when the system reads their text
  private var cellCache: [Int: [String]] = [:]
  /// keeps the keyboard away while this view holds the selection
  private let noKeyboard = UIView(frame: .zero)

  public weak var inputDelegate: UITextInputDelegate?
  public lazy var tokenizer: UITextInputTokenizer = UITextInputStringTokenizer(textInput: self)
  public var markedTextStyle: [NSAttributedString.Key: Any]?

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    // the selection handles reach past the first and last rows
    clipsToBounds = false
    addSubview(canvas)

    textInteraction.textInput = self
    addInteraction(textInteraction)

    // a double tap selects a word, so a single tap waits until it cannot be one
    let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap))
    for gesture in textInteraction.gesturesForFailureRequirements {
      if let other = gesture as? UITapGestureRecognizer, other.numberOfTapsRequired > 1 {
        tap.require(toFail: other)
      }
    }
    addGestureRecognizer(tap)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    placeCanvas()
  }

  // MARK: props

  func setLines(_ lines: [TerminalLineRecord]) {
    canvas.lines = lines
    cellCache.removeAll()
    canvas.setNeedsDisplay()
  }

  func setPalette(_ palette: [String]) {
    canvas.setPalette(palette)
  }

  func setFontSize(_ size: CGFloat) {
    canvas.setFontSize(size)
  }

  func setLineHeight(_ height: CGFloat) {
    canvas.lineHeight = height
    canvas.setNeedsDisplay()
  }

  func setFirstRow(_ row: Int) {
    firstRow = max(0, row)
  }

  func setRowCount(_ count: Int) {
    rowCount = max(0, count)
  }

  func setColumns(_ count: Int) {
    columns = max(1, count)
  }

  func setInset(_ value: CGFloat) {
    inset = value
  }

  /**
   * take the selection javascript holds
   *
   * @param value start row, start col, end row, end col, empty for none
   */
  func setSelection(_ value: [Int]) {
    pendingSelection = value
  }

  /// settle what depends on several props together
  func didUpdateProps() {
    let widest = canvas.lines.map { line in
      stride(from: 0, to: line.runs.count - 2, by: 3).reduce(0) { $0 + line.runs[$1] }
    }.max() ?? 0
    width = max(columns, widest)
    cellCache.removeAll()
    placeCanvas()

    if let value = pendingSelection {
      pendingSelection = nil
      applySelection(value)
    }
  }

  private func placeCanvas() {
    let lineHeight = canvas.lineHeight
    canvas.frame = CGRect(
      x: inset,
      y: inset + CGFloat(firstRow) * lineHeight,
      width: max(0, bounds.width - inset * 2),
      height: CGFloat(canvas.lines.count) * lineHeight
    )
  }

  // MARK: selection

  @objc private func handleTap() {
    if selection != nil {
      replaceSelection(nil)
      reportSelection()
    } else {
      onTap([:])
    }
  }

  /// as start row, start col, end row, end col, an end at the start of a row moves to the end of the one before
  private func encode(_ range: TerminalTextRange?) -> [Int] {
    guard let range, !range.isEmpty else { return [] }
    var endRow = range.to.row
    var endCol = range.to.col
    if endCol == 0, endRow > range.from.row {
      endRow -= 1
      endCol = width
    }
    return [range.from.row, range.from.col, endRow, endCol]
  }

  private func reportSelection() {
    let value = encode(selection)
    if unechoed.last == value { return }
    unechoed.append(value)
    onSelectionChange(["range": value])
  }

  /**
   * apply a selection from javascript, unless it echoes one this view sent
   *
   * echoes arrive in order, so everything sent before a matching echo is
   * settled too
   */
  private func applySelection(_ value: [Int]) {
    if let index = unechoed.firstIndex(of: value) {
      unechoed.removeFirst(index)
      return
    }
    unechoed = [value]
    if value == encode(selection) { return }

    guard value.count == 4, rowCount > 0 else {
      replaceSelection(nil)
      if isFirstResponder { _ = resignFirstResponder() }
      return
    }
    let start = clamp(TerminalTextPosition(row: value[0], col: value[1]))
    let end = clamp(TerminalTextPosition(row: value[2], col: value[3]))
    // the system only draws a selection for the first responder
    if !isFirstResponder { _ = becomeFirstResponder() }
    replaceSelection(TerminalTextRange(start, end))
  }

  /// change the selection from outside the text interaction, so it redraws
  private func replaceSelection(_ range: TerminalTextRange?) {
    inputDelegate?.selectionWillChange(self)
    selection = range.flatMap { $0.isEmpty ? nil : $0 }
    inputDelegate?.selectionDidChange(self)
  }

  public override var canBecomeFirstResponder: Bool { true }

  public override var inputView: UIView? { noKeyboard }

  public override func resignFirstResponder() -> Bool {
    let resigned = super.resignFirstResponder()
    // typing elsewhere ends the selection
    if resigned, selection != nil {
      replaceSelection(nil)
      reportSelection()
    }
    return resigned
  }

  // the terminal shows its own actions instead of the edit menu
  public override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    false
  }

  @available(iOS 16.0, *)
  public func editMenu(for textRange: UITextRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
    UIMenu(children: [])
  }

  // MARK: positions

  private var lineHeight: CGFloat { canvas.lineHeight }
  private var cellWidth: CGFloat { canvas.cellWidth }

  /// a row and its line break, as offsets count them
  private var rowStride: Int { width + 1 }

  private var endPosition: TerminalTextPosition {
    rowCount > 0 ? TerminalTextPosition(row: rowCount - 1, col: width) : TerminalTextPosition(row: 0, col: 0)
  }

  private func linear(_ position: TerminalTextPosition) -> Int {
    position.row * rowStride + position.col
  }

  private func position(at offset: Int) -> TerminalTextPosition? {
    guard offset >= 0, offset <= linear(endPosition) else { return nil }
    return TerminalTextPosition(row: offset / rowStride, col: offset % rowStride)
  }

  private func clamp(_ position: TerminalTextPosition) -> TerminalTextPosition {
    guard rowCount > 0 else { return TerminalTextPosition(row: 0, col: 0) }
    return TerminalTextPosition(
      row: min(rowCount - 1, max(0, position.row)),
      col: min(width, max(0, position.col))
    )
  }

  /**
   * the cells of a row, one utf16 unit each so offsets and text always agree
   *
   * rows that are not drawn read as blank
   *
   * @param row row among every row
   *
   * @returns exactly `width` cells
   */
  private func cells(ofRow row: Int) -> [String] {
    if let cached = cellCache[row] { return cached }
    var result: [String] = []
    result.reserveCapacity(width)

    let index = row - firstRow
    if index >= 0, index < canvas.lines.count {
      let line = canvas.lines[index]
      let text = line.text as NSString
      var offset = 0
      var run = 0
      while run + 2 < line.runs.count {
        let cells = line.runs[run]
        let length = line.runs[run + 1]
        run += 3
        guard cells > 0, offset + length <= text.length else { break }
        let segment = text.substring(with: NSRange(location: offset, length: length))
        offset += length

        // wide characters leave a blank continuation cell, anything wider than one unit becomes a placeholder
        var characters = segment.map { $0.utf16.count == 1 ? String($0) : "\u{FFFC}" }
        if characters.count > cells { characters.removeLast(characters.count - cells) }
        result.append(contentsOf: characters)
        result.append(contentsOf: repeatElement(" ", count: cells - characters.count))
      }
    }
    if result.count > width { result.removeLast(result.count - width) }
    result.append(contentsOf: repeatElement(" ", count: width - result.count))
    cellCache[row] = result
    return result
  }

  public var beginningOfDocument: UITextPosition { TerminalTextPosition(row: 0, col: 0) }

  public var endOfDocument: UITextPosition { endPosition }

  public var hasText: Bool { rowCount > 0 }

  public var selectedTextRange: UITextRange? {
    get { selection }
    set {
      selection = (newValue as? TerminalTextRange).flatMap { $0.isEmpty ? nil : $0 }
      reportSelection()
    }
  }

  public var markedTextRange: UITextRange? { nil }

  public func text(in range: UITextRange) -> String? {
    guard let range = range as? TerminalTextRange, rowCount > 0 else { return "" }
    let from = clamp(range.from)
    let to = clamp(range.to)
    var rows: [String] = []
    for row in from.row...to.row {
      let cells = cells(ofRow: row)
      let start = row == from.row ? from.col : 0
      let end = row == to.row ? to.col : width
      rows.append(start < end ? cells[start..<end].joined() : "")
    }
    return rows.joined(separator: "\n")
  }

  public func textRange(from fromPosition: UITextPosition, to toPosition: UITextPosition) -> UITextRange? {
    guard let from = fromPosition as? TerminalTextPosition, let to = toPosition as? TerminalTextPosition else {
      return nil
    }
    return TerminalTextRange(from, to)
  }

  public func position(from position: UITextPosition, offset: Int) -> UITextPosition? {
    guard let position = position as? TerminalTextPosition else { return nil }
    return self.position(at: linear(position) + offset)
  }

  public func position(
    from position: UITextPosition,
    in direction: UITextLayoutDirection,
    offset: Int
  ) -> UITextPosition? {
    guard let position = position as? TerminalTextPosition else { return nil }
    switch direction {
    case .right: return self.position(at: linear(position) + offset)
    case .left: return self.position(at: linear(position) - offset)
    case .up: return clamp(TerminalTextPosition(row: position.row - offset, col: position.col))
    case .down: return clamp(TerminalTextPosition(row: position.row + offset, col: position.col))
    @unknown default: return nil
    }
  }

  public func compare(_ position: UITextPosition, to other: UITextPosition) -> ComparisonResult {
    guard let position = position as? TerminalTextPosition, let other = other as? TerminalTextPosition else {
      return .orderedSame
    }
    if position.precedes(other) { return .orderedAscending }
    if other.precedes(position) { return .orderedDescending }
    return .orderedSame
  }

  public func offset(from: UITextPosition, to toPosition: UITextPosition) -> Int {
    guard let from = from as? TerminalTextPosition, let to = toPosition as? TerminalTextPosition else { return 0 }
    return linear(to) - linear(from)
  }

  public func position(within range: UITextRange, farthestIn direction: UITextLayoutDirection) -> UITextPosition? {
    direction == .left || direction == .up ? range.start : range.end
  }

  public func characterRange(
    byExtending position: UITextPosition,
    in direction: UITextLayoutDirection
  ) -> UITextRange? {
    guard let position = position as? TerminalTextPosition else { return nil }
    let backwards = direction == .left || direction == .up
    guard let other = self.position(at: linear(position) + (backwards ? -1 : 1)) else { return nil }
    return TerminalTextRange(position, other)
  }

  public func baseWritingDirection(
    for position: UITextPosition,
    in direction: UITextStorageDirection
  ) -> NSWritingDirection {
    .leftToRight
  }

  public func setBaseWritingDirection(_ writingDirection: NSWritingDirection, for range: UITextRange) {}

  // MARK: geometry

  public func firstRect(for range: UITextRange) -> CGRect {
    selectionRects(for: range).first?.rect ?? .null
  }

  public func caretRect(for position: UITextPosition) -> CGRect {
    guard let position = position as? TerminalTextPosition else { return .null }
    return CGRect(
      x: inset + CGFloat(position.col) * cellWidth,
      y: inset + CGFloat(position.row) * lineHeight,
      width: 2,
      height: lineHeight
    )
  }

  public func selectionRects(for range: UITextRange) -> [UITextSelectionRect] {
    guard let range = range as? TerminalTextRange, rowCount > 0 else { return [] }
    let from = clamp(range.from)
    let to = clamp(range.to)
    return (from.row...to.row).map { row in
      let start = row == from.row ? from.col : 0
      let end = row == to.row ? to.col : width
      return TerminalSelectionRect(
        frame: CGRect(
          x: inset + CGFloat(start) * cellWidth,
          y: inset + CGFloat(row) * lineHeight,
          width: CGFloat(max(0, end - start)) * cellWidth,
          height: lineHeight
        ),
        startsHere: row == from.row,
        endsHere: row == to.row
      )
    }
  }

  public func closestPosition(to point: CGPoint) -> UITextPosition? {
    guard cellWidth > 0, lineHeight > 0 else { return beginningOfDocument }
    return clamp(TerminalTextPosition(
      row: Int(((point.y - inset) / lineHeight).rounded(.down)),
      col: Int(((point.x - inset) / cellWidth).rounded())
    ))
  }

  public func closestPosition(to point: CGPoint, within range: UITextRange) -> UITextPosition? {
    guard let range = range as? TerminalTextRange,
      let position = closestPosition(to: point) as? TerminalTextPosition
    else { return nil }
    if position.precedes(range.from) { return range.from }
    if range.to.precedes(position) { return range.to }
    return position
  }

  public func characterRange(at point: CGPoint) -> UITextRange? {
    guard cellWidth > 0, lineHeight > 0, rowCount > 0 else { return nil }
    let start = clamp(TerminalTextPosition(
      row: Int(((point.y - inset) / lineHeight).rounded(.down)),
      col: Int(((point.x - inset) / cellWidth).rounded(.down))
    ))
    return TerminalTextRange(start, clamp(TerminalTextPosition(row: start.row, col: start.col + 1)))
  }

  // MARK: editing, the rows are read only

  public func replace(_ range: UITextRange, withText text: String) {}

  public func setMarkedText(_ markedText: String?, selectedRange: NSRange) {}

  public func unmarkText() {}

  public func insertText(_ text: String) {}

  public func deleteBackward() {}
}

/// the plain view the drawn rows are painted into
private final class TerminalCanvas: UIView {
  var lines: [TerminalLineRecord] = []
  private var styles: [ResolvedStyle] = []
  private var fonts = TerminalFonts(size: 12)
  private var fontSize: CGFloat = 12
  var lineHeight: CGFloat = 16

  var cellWidth: CGFloat { fonts.cellWidth }

  override init(frame: CGRect) {
    super.init(frame: frame)
    isOpaque = false
    backgroundColor = .clear
    contentMode = .redraw
    isUserInteractionEnabled = false
  }

  required init?(coder: NSCoder) {
    fatalError("not used")
  }

  /**
   * read the style table
   *
   * @param palette one `fg|bg|flags` entry per style, flags add 1 bold, 2 italic, 4 underline
   */
  func setPalette(_ palette: [String]) {
    styles = palette.map { entry in
      let parts = entry.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
      let flags = parts.count > 2 ? Int(parts[2]) ?? 0 : 0
      return ResolvedStyle(
        foreground: parseColor(parts.first) ?? defaultForeground,
        background: parts.count > 1 ? parseColor(parts[1]) : nil,
        bold: flags & 1 != 0,
        italic: flags & 2 != 0,
        underline: flags & 4 != 0
      )
    }
    setNeedsDisplay()
  }

  func setFontSize(_ size: CGFloat) {
    guard size > 0, size != fontSize else { return }
    fontSize = size
    fonts = TerminalFonts(size: size)
    setNeedsDisplay()
  }

  override func draw(_ rect: CGRect) {
    guard let context = UIGraphicsGetCurrentContext() else { return }
    // without a style table yet, rows still draw in the default color
    let fallback = ResolvedStyle(
      foreground: defaultForeground,
      background: nil,
      bold: false,
      italic: false,
      underline: false
    )

    // core text draws upwards from a baseline, so the context is flipped once
    context.textMatrix = .identity
    context.translateBy(x: 0, y: bounds.height)
    context.scaleBy(x: 1, y: -1)

    let baselineOffset = (lineHeight - fonts.ascent - fonts.descent) / 2 + fonts.ascent
    let firstRow = max(0, Int(rect.minY / lineHeight))
    let lastRow = min(lines.count - 1, Int(rect.maxY / lineHeight))
    guard firstRow <= lastRow else { return }

    for row in firstRow...lastRow {
      let line = lines[row]
      let text = line.text as NSString
      let top = CGFloat(row) * lineHeight
      let rowBottom = bounds.height - top - lineHeight
      let baseline = bounds.height - top - baselineOffset

      var column = 0
      var offset = 0
      var index = 0
      while index + 2 < line.runs.count {
        let cells = line.runs[index]
        let length = line.runs[index + 1]
        let styleIndex = line.runs[index + 2]
        index += 3
        defer {
          column += cells
          offset += length
        }

        guard cells > 0, offset + length <= text.length else { continue }

        let style = styleIndex >= 0 && styleIndex < styles.count ? styles[styleIndex] : fallback
        let x = CGFloat(column) * fonts.cellWidth
        let width = CGFloat(cells) * fonts.cellWidth

        if let background = style.background {
          context.setFillColor(background)
          context.fill(CGRect(x: x, y: rowBottom, width: width, height: lineHeight))
        }

        let segment = text.substring(with: NSRange(location: offset, length: length))
        if segment.trimmingCharacters(in: .whitespaces).isEmpty && !style.underline { continue }

        let attributes: [NSAttributedString.Key: Any] = [
          NSAttributedString.Key(kCTFontAttributeName as String): fonts.font(bold: style.bold, italic: style.italic),
          NSAttributedString.Key(kCTForegroundColorAttributeName as String): style.foreground,
        ]
        let ctLine = CTLineCreateWithAttributedString(NSAttributedString(string: segment, attributes: attributes))
        context.textPosition = CGPoint(x: x, y: baseline)
        CTLineDraw(ctLine, context)

        if style.underline {
          context.setFillColor(style.foreground)
          context.fill(CGRect(x: x, y: baseline - 1.5, width: width, height: 1))
        }
      }
    }
  }
}
