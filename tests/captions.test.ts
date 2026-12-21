import { describe, expect, test } from 'bun:test'
import {
  buildAss,
  CAPTION_MAX_WIDTH,
  textWidth,
  wrapText,
} from '../render/captions'

describe('clip captions', () => {
  test('wrapped lines fit inside the safe width', () => {
    const text =
      'Jadi pertanyaan yang paling sering muncul adalah bagaimana cara kita menjaga fokus dan motivasi setiap hari'
    const lines = wrapText(text, 58)
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join(' ')).toBe(text)
    for (const line of lines) {
      expect(textWidth(line, 58)).toBeLessThanOrEqual(CAPTION_MAX_WIDTH)
    }
  })

  test('long cue shrinks, then splits into several captions inside the clip', () => {
    const long = Array.from(
      { length: 40 },
      (_, index) => `kata${index} ini adalah bagian dari kalimat yang cukup panjang`,
    ).join(' ')
    const ass = buildAss(
      [
        { start: 100, end: 112, text: long },
        { start: 112, end: 114, text: 'Kalimat penutup.' },
      ],
      95,
      15,
    )
    expect(ass).not.toBeNull()
    const events = ass!
      .split('\n')
      .filter((line) => line.startsWith('Dialogue:'))
    expect(events.length).toBeGreaterThan(2)
    for (const event of events) {
      const text = event.split(',,').pop()!
      expect(text.replace(/^\{[^}]*\}/, '').split('\\N').length).toBeLessThanOrEqual(3)
    }
    // Times are relative to the clip start, inside 0..15 seconds.
    const first = events[0]!
    expect(first).toContain('0:00:05.00')
    expect(ass).toContain('PlayResX: 1080')
    expect(ass).toContain('PlayResY: 1920')
    expect(ass).toContain('MarginV, Encoding')
  })

  test('overlapping cues are clamped and empty input gives no file', () => {
    expect(buildAss([], 0, 10)).toBeNull()
    const ass = buildAss(
      [
        { start: 0, end: 5, text: 'Pertama' },
        { start: 3, end: 8, text: 'Kedua' },
      ],
      0,
      10,
    )!
    const events = ass.split('\n').filter((line) => line.startsWith('Dialogue:'))
    expect(events).toHaveLength(2)
    expect(events[0]).toContain('0:00:00.00,0:00:03.00')
    expect(events[1]).toContain('0:00:03.00,0:00:08.00')
  })
})
