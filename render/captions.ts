/**
 * Builds ASS subtitle files that ffmpeg burns into the 9:16 clips.
 *
 * Captions are made to stay inside the frame:
 *   - PlayRes matches the output size (1080x1920).
 *   - Text wraps by hand into lines that fit between the side margins.
 *   - Font size shrinks for long lines, then text splits into more cues.
 *   - Alignment is bottom-center with a safe bottom margin (MarginV).
 */

export type CaptionCue = {
  start: number
  end: number
  text: string
}

export const CAPTION_WIDTH = 1080
export const CAPTION_HEIGHT = 1920
export const CAPTION_MARGIN_LR = 90
export const CAPTION_MARGIN_V = 380
/** 1080 - 2 * 90 minus a small safety gap. */
export const CAPTION_MAX_WIDTH = CAPTION_WIDTH - 2 * CAPTION_MARGIN_LR - 20
const MAX_LINES = 3
const SIZES = [64, 58, 52, 46, 42, 38]
const MIN_SPLIT_SIZE = 42

type Layout = {
  start: number
  end: number
  size: number
  lines: string[]
}

function charWidth(ch: string): number {
  if (ch === ' ') return 0.28
  if ("ilI.,:;'|!()[]".includes(ch)) return 0.3
  if ('fjrt'.includes(ch)) return 0.38
  if ('mwMW'.includes(ch)) return 0.9
  if (ch >= 'A' && ch <= 'Z') return 0.7
  return 0.56
}

export function textWidth(text: string, size: number): number {
  let sum = 0
  for (const ch of text) sum += charWidth(ch)
  return sum * size
}

export function wrapText(
  text: string,
  size: number,
  maxWidth = CAPTION_MAX_WIDTH,
): string[] {
  const words = text.split(' ').filter(Boolean)
  const lines: string[] = []
  let line = ''
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word
    if (line && textWidth(candidate, size) > maxWidth) {
      lines.push(line)
      line = word
    } else {
      line = candidate
    }
  }
  if (line) lines.push(line)
  return lines
}

function cleanText(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
}

function layoutCue(cue: CaptionCue, clipStart: number, clipDuration: number): Layout[] {
  const start = Math.max(0, cue.start - clipStart)
  const end = Math.min(clipDuration, cue.end - clipStart)
  if (!(end > start + 0.05)) return []
  const text = cleanText(cue.text)
  if (!text) return []

  for (const size of SIZES) {
    const lines = wrapText(text, size)
    const limit = size >= 52 ? 2 : MAX_LINES
    if (lines.length <= limit) return [{ start, end, size, lines }]
  }

  // Even the smallest single-block size is too long: split into chunks and
  // share the cue duration by character count.
  const size = MIN_SPLIT_SIZE
  const chunks: string[] = []
  let current = ''
  for (const word of text.split(' ')) {
    const candidate = current ? `${current} ${word}` : word
    if (current && wrapText(candidate, size).length > MAX_LINES) {
      chunks.push(current)
      current = word
    } else {
      current = candidate
    }
  }
  if (current) chunks.push(current)

  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0) || 1
  const layouts: Layout[] = []
  let cursor = start
  for (const chunk of chunks) {
    const span = (end - start) * (chunk.length / total)
    layouts.push({ start: cursor, end: cursor + span, size, lines: wrapText(chunk, size) })
    cursor += span
  }
  return layouts
}

function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100))
  const h = Math.floor(cs / 360000)
  const m = Math.floor((cs % 360000) / 6000)
  const s = Math.floor((cs % 6000) / 100)
  const c = cs % 100
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`
}

/** Returns null when there is nothing to burn in. */
export function buildAss(
  cues: CaptionCue[],
  clipStart: number,
  clipDuration: number,
): string | null {
  if (!Number.isFinite(clipDuration) || clipDuration <= 0) return null
  const layouts = cues
    .flatMap((cue) => layoutCue(cue, clipStart, clipDuration))
    .sort((a, b) => a.start - b.start || a.end - b.end)

  // Clamp overlap so two captions never stack on each other.
  const clean: Layout[] = []
  for (let index = 0; index < layouts.length; index++) {
    const current = layouts[index]!
    const next = layouts[index + 1]
    if (next && current.end > next.start) current.end = next.start
    if (current.end - current.start < 0.05) continue
    clean.push(current)
  }
  if (!clean.length) return null

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${CAPTION_WIDTH}`,
    `PlayResY: ${CAPTION_HEIGHT}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,Arial,64,&H00FFFFFF,&H000000FF,&H00141414,&H99000000,-1,0,0,0,100,100,0,0,1,5,2,2,${CAPTION_MARGIN_LR},${CAPTION_MARGIN_LR},${CAPTION_MARGIN_V},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]
  const events = clean.map(
    (layout) =>
      `Dialogue: 0,${assTime(layout.start)},${assTime(layout.end)},Caption,,0,0,0,,{\\fs${layout.size}}${layout.lines.join('\\N')}`,
  )
  return [...header, ...events, ''].join('\n')
}
