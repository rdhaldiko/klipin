import { describe, expect, test } from 'bun:test'
import type { TranscriptSegment } from '../src/shared/types'
import { detectHooks, hookTarget } from '../src/worker/hooks'
import {
  normalizeCues,
  parsePastedTranscript,
  parseWebVtt,
} from '../src/worker/transcript'

const clip = (start: number, end: number, text: string): TranscriptSegment => ({
  start,
  end,
  text,
})

describe('hook detection', () => {
  test('hook count grows with video duration', () => {
    expect(hookTarget(120)).toBe(1)
    expect(hookTarget(400)).toBe(3)
    expect(hookTarget(1800)).toBe(4)
    expect(hookTarget(3600)).toBe(9)
    expect(hookTarget(7200)).toBe(12)
    expect(hookTarget(4 * 3600)).toBe(12)
  })

  test('scores every hook, ranks them and makes one clip per hook', () => {
    const segments: TranscriptSegment[] = []
    for (let i = 0; i < 60; i++) {
      const start = i * 20
      let text = `Now let us continue the calm explanation about daily routines and how people keep going with them over time.`
      if (i === 20)
        text =
          'Why do most people fail at building habits? The secret is dopamine. You need to know this: 90% of people quit after 21 days.'
      if (i === 42)
        text =
          'What if the real reason you feel tired is not your sleep? Here is the truth about dopamine and focus that nobody tells you.'
      segments.push(clip(start, start + 18, text))
    }
    const duration = 1200 // 20 minutes
    const hooks = detectHooks(segments, duration)
    expect(hooks).toHaveLength(hookTarget(duration))
    expect(hooks.length).toBeGreaterThan(1)
    hooks.forEach((hook, index) => {
      expect(hook.rank).toBe(index + 1)
      expect(hook.score).toBeGreaterThanOrEqual(0)
      expect(hook.score).toBeLessThanOrEqual(100)
      expect(hook.start).toBeGreaterThanOrEqual(0)
      expect(hook.end).toBeLessThanOrEqual(duration)
      expect(hook.end).toBeGreaterThan(hook.start)
      expect(hook.duration).toBeCloseTo(hook.end - hook.start, 1)
      expect(hook.quote.length).toBeGreaterThan(10)
      expect(hook.title.length).toBeGreaterThan(0)
      expect(hook.signals.length).toBeGreaterThan(0)
      expect(hook.signals.reduce((sum, s) => sum + s.points, 0)).toBe(
        Math.min(100, Math.max(0, hook.score)),
      )
    })
    for (let i = 1; i < hooks.length; i++)
      expect(hooks[i - 1]!.score).toBeGreaterThanOrEqual(hooks[i]!.score)
    // The two obvious hooks must be found and score higher than the filler.
    const best = hooks[0]!
    expect(best.score).toBeGreaterThan(60)
    expect(hooks.some((hook) => hook.start <= 400 && hook.end >= 418)).toBe(true)
    expect(hooks.some((hook) => hook.start <= 840 && hook.end >= 858)).toBe(true)
  })

  test('returns no hooks for an empty transcript', () => {
    expect(detectHooks([], 600)).toEqual([])
  })

  test('clip ends on a finished sentence and skips a mid-sentence start', () => {
    const segments: TranscriptSegment[] = [
      clip(0, 4, 'Kita mulai dari awal.'),
      clip(4, 8, 'dan ini masih sambungan kalimat yang'),
      clip(8, 12, 'Why do most people fail at building habits?'),
      clip(12, 16, 'The secret is dopamine and most people'),
      clip(16, 20, 'never change because they do not'),
      clip(20, 24, 'understand how habits really work.'),
      clip(24, 28, 'and then they give up after'),
      clip(28, 32, 'a few weeks of trying'),
      clip(32, 36, 'Next sentence closes here.'),
    ]
    for (let i = 9; i < 150; i++) {
      const start = i * 4
      segments.push(
        clip(start, start + 4, 'The weather was calm and the day went on as usual.'),
      )
    }
    const hooks = detectHooks(segments, 600)
    const hook = hooks.find((item) => item.quote.includes('Why do most people fail'))
    expect(hook).toBeDefined()
    // The 22-second window stopped at 32, in the middle of a sentence; the
    // clip must continue to 36 where the sentence is finished.
    expect(hook!.start).toBe(8)
    expect(hook!.end).toBe(36)
    expect(hook!.quote.endsWith('Next sentence closes here.')).toBe(true)
    // No hook starts with a conjunction from the middle of a sentence.
    for (const item of hooks) expect(item.quote.startsWith('dan ')).toBe(false)
  })
})

describe('transcript parsing', () => {
  test('parses WebVTT with timestamps and skips caption markers', () => {
    const cues = parseWebVtt(`WEBVTT

00:00:01.000 --> 00:00:04.500
Why do most people fail?

00:00:04.500 --> 00:00:07.000
[Music]

00:00:07.000 --> 00:00:11.000
Here is the truth about saving money &amp; time.
`)
    expect(cues).toHaveLength(2)
    expect(cues[0]).toMatchObject({ start: 1, end: 4.5 })
    expect(cues[1]!.text).toBe('Here is the truth about saving money & time.')
  })

  test('normalizes cues into segments and merges nearby captions', () => {
    const segments = normalizeCues([
      clip(2, 3, 'where we discuss science'),
      clip(3, 4.5, 'and science-based tools'),
      clip(4.5, 7, 'for everyday life.'),
      clip(20, 23, 'A second sentence starts much later in the video.'),
    ])
    expect(segments).toHaveLength(2)
    expect(segments[0]).toEqual({
      start: 2,
      end: 7,
      text: 'where we discuss science and science-based tools for everyday life.',
    })
  })

  test('pasted plain text gets estimated timestamps', () => {
    const cues = parsePastedTranscript(
      'This is the first sentence of the transcript. Here is another sentence with a question? And a final line closes the whole thing.',
      600,
    )
    expect(cues.length).toBeGreaterThanOrEqual(2)
    expect(cues[0]!.start).toBe(0)
    expect(cues[cues.length - 1]!.end).toBeCloseTo(600, 0)
  })
})
