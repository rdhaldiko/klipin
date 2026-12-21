import type { TranscriptSegment } from '../shared/types'

/** A raw caption cue. Times are in seconds. */
export type Cue = { start: number; end: number; text: string }

const WORDS_PER_MINUTE = 150

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code.startsWith('#')) {
      const hex = code[1]?.toLowerCase() === 'x'
      const value = hex
        ? Number.parseInt(code.slice(2), 16)
        : Number.parseInt(code.slice(1), 10)
      return Number.isFinite(value) ? String.fromCodePoint(value) : match
    }
    const named: Record<string, string> = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
      nbsp: ' ',
    }
    return named[code.toLowerCase()] ?? match
  })
}

/** Strips markup and returns plain text. */
export function cleanCueText(text: string): string {
  return decodeEntities(text.replace(/<[^>]*>/g, ' '))
    .replace(/[\u200b\ufeff]/g, '')
    .replace(/>>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** True when the text looks like speech and not like a caption marker. */
export function isSpeechText(text: string): boolean {
  if (!text) return false
  if (/^[[(].*[\])]$/.test(text)) return false
  if (/^[♪♫#*\s]+$/.test(text)) return false
  return /[\p{L}\p{N}]/u.test(text)
}

/** Parses "hh:mm:ss.mmm", "mm:ss.mmm" or "mm:ss" into seconds. */
export function parseTimestamp(value: string): number | null {
  const match = value
    .trim()
    .match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/)
  if (!match) return null
  const hours = Number(match[1] ?? 0)
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  const millis = Number((match[4] ?? '0').padEnd(3, '0'))
  if (minutes > 59 || seconds > 59) return null
  return hours * 3600 + minutes * 60 + seconds + millis / 1000
}

/** Parses WebVTT and SubRip (SRT) captions. */
export function parseWebVtt(text: string): Cue[] {
  const cues: Cue[] = []
  const blocks = text.replace(/\r/g, '').split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const timing = lines.findIndex((line) => line.includes('-->'))
    if (timing < 0) continue
    const [rawStart, rawRest] = lines[timing]!.split('-->')
    if (rawStart === undefined || rawRest === undefined) continue
    const start = parseTimestamp(rawStart)
    const end = parseTimestamp(rawRest.trim().split(/\s+/)[0] ?? '')
    if (start === null || end === null) continue
    const body = cleanCueText(
      lines
        .slice(timing + 1)
        .join(' ')
        .replace(/<[\d:.]+>/g, ' '),
    )
    if (!isSpeechText(body)) continue
    cues.push({ start, end: Math.max(end, start + 0.4), text: body })
  }
  return cues
}

/**
 * Parses YouTube timedtext XML: `<text start="1.2" dur="3.4">...</text>`
 * and timedtext format 3 (`<p t="119" d="5281"><s>Hi</s></p>`).
 */
export function parseTimedTextXml(text: string): Cue[] {
  const cues: Cue[] = []
  if (/<p\s+t="/.test(text)) {
    for (const match of text.matchAll(/<p\s+([^>]*)>([\s\S]*?)<\/p>/g)) {
      const attrs = match[1] ?? ''
      const rawStart = attrs.match(/\bt="(\d+)"/)?.[1]
      if (rawStart === undefined) continue
      const rawDuration = attrs.match(/\bd="(\d+)"/)?.[1]
      const start = Number(rawStart) / 1000
      const duration = Number(rawDuration ?? 0) / 1000
      const body = cleanCueText((match[2] ?? '').replace(/<[^>]*>/g, ''))
      if (!Number.isFinite(start) || !isSpeechText(body)) continue
      cues.push({ start, end: start + Math.max(duration, 0.4), text: body })
    }
    if (cues.length) return cues
  }
  const pattern = /<text start="([\d.]+)"(?: dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g
  for (const match of text.matchAll(pattern)) {
    const start = Number(match[1])
    const duration = Number(match[2] ?? 0)
    const body = cleanCueText(match[3] ?? '')
    if (!Number.isFinite(start) || !isSpeechText(body)) continue
    cues.push({ start, end: start + Math.max(duration, 0.4), text: body })
  }
  return cues
}

type Json3Event = {
  tStartMs?: number
  dDurationMs?: number
  segs?: { utf8?: string }[]
}

/** Parses YouTube timedtext JSON (`fmt=json3`). */
export function parseJson3(text: string): Cue[] {
  let data: { events?: Json3Event[] }
  try {
    data = JSON.parse(text) as { events?: Json3Event[] }
  } catch {
    return []
  }
  if (!Array.isArray(data.events)) return []
  const cues: Cue[] = []
  for (const event of data.events) {
    if (typeof event.tStartMs !== 'number') continue
    const raw = (event.segs ?? []).map((seg) => seg.utf8 ?? '').join('')
    const body = cleanCueText(raw.replace(/\n/g, ' '))
    if (!isSpeechText(body)) continue
    const start = event.tStartMs / 1000
    const end = start + Math.max((event.dDurationMs ?? 0) / 1000, 0.4)
    cues.push({ start, end, text: body })
  }
  return cues
}

/** Parses lines that start with a timestamp: `[0:12] text` or `0:12 text`. */
export function parseLineTranscript(text: string): Cue[] {
  const cues: Cue[] = []
  let current: Cue | null = null
  for (const rawLine of text.replace(/\r/g, '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const match = line.match(/^\[?((?:\d+:)?\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)\]?\s*(?:-->|:|\)|\])?\s*(.*)$/)
    const start = match ? parseTimestamp(match[1]!) : null
    if (match && start !== null) {
      const body = cleanCueText(match[2] ?? '')
      if (current) cues.push(current)
      current = { start, end: start + 5, text: body }
    } else if (current) {
      current.text = cleanCueText(`${current.text} ${line}`)
    } else {
      // Text before the first timestamp: keep as a cue that starts at zero.
      current = { start: 0, end: 5, text: cleanCueText(line) }
    }
  }
  if (current) cues.push(current)
  const result = cues.filter((cue) => isSpeechText(cue.text))
  for (let i = 0; i < result.length; i++) {
    const next = result[i + 1]
    const cue = result[i]!
    cue.end =
      next && next.start > cue.start
        ? Math.max(next.start, cue.start + 0.4)
        : cue.start + Math.max(2, cue.text.split(/\s+/).length / (WORDS_PER_MINUTE / 60))
  }
  return result
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\r/g, '')
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?…])\s+/))
    .map((sentence) => cleanCueText(sentence))
    .filter(isSpeechText)
}

/** Plain text without timestamps: spread sentences over the duration at 150 wpm. */
export function plainTextToCues(text: string, duration?: number): Cue[] {
  const sentences = splitSentences(text)
  if (!sentences.length) return []
  const cues: Cue[] = []
  let cursor = 0
  for (const sentence of sentences) {
    const words = sentence.split(/\s+/).length
    const length = Math.max(1.2, words / (WORDS_PER_MINUTE / 60))
    cues.push({ start: cursor, end: cursor + length, text: sentence })
    cursor += length
  }
  const total = cursor
  if (duration && duration > total) {
    const scale = duration / total
    for (const cue of cues) {
      cue.start *= scale
      cue.end *= scale
    }
  }
  return cues
}

/** Parses pasted transcript text: WebVTT, SRT, timestamped lines or plain text. */
export function parsePastedTranscript(
  input: string,
  duration?: number,
): Cue[] {
  const raw = input.trim()
  if (!raw) return []
  if (/^WEBVTT/i.test(raw) || raw.includes('-->')) return parseWebVtt(raw)
  const lineCues = parseLineTranscript(raw)
  if (lineCues.length >= 2) return lineCues
  return plainTextToCues(raw, duration)
}

const round2 = (value: number) => Math.round(value * 100) / 100

/**
 * Cleans, sorts and merges cues into readable transcript segments
 * of about 6 to 18 seconds each.
 */
export function normalizeCues(
  cues: Cue[],
  duration?: number,
): TranscriptSegment[] {
  const sorted = cues
    .map((cue) => ({
      start: Math.max(0, cue.start),
      end: Math.max(cue.start + 0.4, cue.end),
      text: cleanCueText(cue.text),
    }))
    .filter((cue) => isSpeechText(cue.text))
    .filter((cue) => !duration || duration <= 0 || cue.start < duration + 2)
    .sort((a, b) => a.start - b.start)

  const deduped: Cue[] = []
  for (const cue of sorted) {
    const previous = deduped[deduped.length - 1]
    if (previous && previous.text.toLowerCase() === cue.text.toLowerCase())
      continue
    // Rolling captions repeat the previous line inside the next cue.
    if (previous && cue.start < previous.end && cue.text.startsWith(previous.text))
      continue
    deduped.push({ ...cue })
  }

  const segments: TranscriptSegment[] = []
  let current: Cue | null = null
  const flush = () => {
    if (!current) return
    const text = current.text.replace(/\s+/g, ' ').trim()
    if (isSpeechText(text))
      segments.push({
        start: round2(current.start),
        end: round2(current.end),
        text,
      })
    current = null
  }
  for (const cue of deduped) {
    if (!current) {
      current = { ...cue }
      continue
    }
    const gap = cue.start - current.end
    const currentDuration = current.end - current.start
    const nextDuration = cue.end - current.start
    const endsSentence = /[.!?…]["'”’)\]]?$/.test(current.text)
    const shouldSplit =
      gap > 1.5 ||
      (currentDuration >= 6 && endsSentence) ||
      nextDuration > 18 ||
      current.text.length + cue.text.length > 230
    if (shouldSplit) {
      flush()
      current = { ...cue }
    } else {
      current.text = `${current.text} ${cue.text}`
      current.end = Math.max(current.end, cue.end)
    }
  }
  flush()
  return segments
}
