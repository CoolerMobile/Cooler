package app.getcooler.ssh

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.views.ExpoView

/** one terminal row from javascript */
class TerminalLineRecord : Record {
  @Field val text: String = ""

  /** runs of the row as triples: cells, utf16 length, style index */
  @Field val runs: List<Int> = emptyList()
}


/** a style ready to draw */
private data class ResolvedStyle(
  val foreground: Int,
  val background: Int?,
  val typeface: Typeface,
  val underline: Boolean
)

/**
 * parse a hex color
 *
 * @param hex `#rrggbb` or `#rrggbbaa`
 *
 * @returns argb color, null when malformed
 */
private fun parseColor(hex: String?): Int? {
  if (hex == null || !hex.startsWith("#")) return null
  val digits = hex.substring(1)
  val value = digits.toLongOrNull(16) ?: return null
  return when (digits.length) {
    6 -> (0xff000000 or value).toInt()
    // css order is rrggbbaa, android wants aarrggbb
    8 -> (((value and 0xff) shl 24) or (value ushr 8)).toInt()
    else -> null
  }
}

/**
 * draws terminal rows in one pass
 *
 * replaces one react native text view per row with a single view that draws
 * its rows on a canvas. the view spans every row javascript knows of, only the
 * rows near the visible area are sent and drawn where they sit. cells sit on a
 * fixed grid, so columns never drift
 */
@SuppressLint("ViewConstructor")
class TerminalRowsView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val density = resources.displayMetrics.density
  private var lines: List<TerminalLineRecord> = emptyList()
  private var styles: List<ResolvedStyle> = emptyList()
  private var lineHeightPx = 16f * density
  private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { typeface = Typeface.MONOSPACE }
  private val fillPaint = Paint()
  private var cellWidth = 0f
  /** index of the first drawn row among every row */
  private var firstRow = 0
  /** space between the view's edges and its rows */
  private var insetPx = 0f
  private val fallbackStyle =
    ResolvedStyle(Color.rgb(226, 232, 240), null, Typeface.MONOSPACE, false)

  init {
    setWillNotDraw(false)
    setFontSize(12.0)
    // touches belong to the gestures around the view
    isClickable = false
    isFocusable = false
  }

  fun setLines(value: List<TerminalLineRecord>) {
    lines = value
    invalidate()
  }

  /**
   * read the style table
   *
   * @param palette one `fg|bg|flags` entry per style, flags add 1 bold, 2 italic, 4 underline
   */
  fun setPalette(palette: List<String>) {
    styles = palette.map { entry ->
      val parts = entry.split("|")
      val flags = parts.getOrNull(2)?.toIntOrNull() ?: 0
      val bold = flags and 1 != 0
      val italic = flags and 2 != 0
      val style = when {
        bold && italic -> Typeface.BOLD_ITALIC
        bold -> Typeface.BOLD
        italic -> Typeface.ITALIC
        else -> Typeface.NORMAL
      }
      ResolvedStyle(
        foreground = parseColor(parts.getOrNull(0)) ?: Color.rgb(226, 232, 240),
        background = parseColor(parts.getOrNull(1)?.takeIf { it.isNotEmpty() }),
        typeface = Typeface.create(Typeface.MONOSPACE, style),
        underline = flags and 4 != 0
      )
    }
    invalidate()
  }

  fun setFontSize(size: Double) {
    textPaint.textSize = size.toFloat() * density
    cellWidth = textPaint.measureText("M")
    invalidate()
  }

  fun setLineHeight(height: Double) {
    lineHeightPx = height.toFloat() * density
    invalidate()
  }

  fun setFirstRow(row: Int) {
    firstRow = maxOf(0, row)
    invalidate()
  }

  fun setInset(inset: Double) {
    insetPx = inset.toFloat() * density
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)

    val metrics = textPaint.fontMetrics
    val baselineOffset = (lineHeightPx - (metrics.descent - metrics.ascent)) / 2 - metrics.ascent

    lines.forEachIndexed { row, line ->
      val top = insetPx + (firstRow + row) * lineHeightPx
      var column = 0
      var offset = 0
      var index = 0
      while (index + 2 < line.runs.size) {
        val cells = line.runs[index]
        val length = line.runs[index + 1]
        val styleIndex = line.runs[index + 2]
        index += 3

        if (cells > 0 && offset + length <= line.text.length) {
          // without a style table yet, rows still draw in the default color
          val style = styles.getOrNull(styleIndex) ?: fallbackStyle
          val x = insetPx + column * cellWidth
          val width = cells * cellWidth

          style.background?.let {
            fillPaint.color = it
            canvas.drawRect(x, top, x + width, top + lineHeightPx, fillPaint)
          }

          val blank = line.text.substring(offset, offset + length).isBlank()
          if (!blank || style.underline) {
            textPaint.color = style.foreground
            textPaint.typeface = style.typeface
            textPaint.isUnderlineText = style.underline
            canvas.drawText(line.text, offset, offset + length, x, top + baselineOffset, textPaint)
          }
        }

        column += cells
        offset += length
      }
    }
  }
}
