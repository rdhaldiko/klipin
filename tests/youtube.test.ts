import { describe, expect, test } from 'bun:test'
import { detectOriginalLanguage, orderedTracks } from '../src/worker/youtube'

const track = (languageCode: string, kind: string) => ({
  baseUrl: `https://example.test/${languageCode}`,
  languageCode,
  kind,
})

describe('caption language selection', () => {
  test('Indonesian podcast: original audio language wins over English translation', () => {
    // Shape taken from YouTube player for PkIZoV0G_DQ: English ASR listed
    // first, but the default audio track points at caption index 1 (id).
    const tracklist = {
      captionTracks: [track('en', 'asr'), track('id', 'asr')],
      audioTracks: [{ captionTrackIndices: [1, 0], audioTrackId: 'id.4' }],
      defaultAudioTrackIndex: 0,
    }
    const original = detectOriginalLanguage(tracklist)
    expect(original).toBe('id')
    const ordered = orderedTracks(tracklist.captionTracks, original)
    expect(ordered.map((item) => item.languageCode)).toEqual(['id', 'en'])
  })

  test('manual captions in the original language come before auto-generated ones', () => {
    const tracks = [track('id', 'asr'), track('en', 'asr'), track('id', ''), track('en', '')]
    const ordered = orderedTracks(tracks, 'id')
    expect(ordered.slice(0, 2).map((item) => `${item.languageCode}:${item.kind}`)).toEqual([
      'id:',
      'en:',
    ])
    expect(ordered[2]!.languageCode).toBe('id')
  })

  test('falls back to audioTrackId prefix and handles legacy code "in"', () => {
    expect(
      detectOriginalLanguage({
        captionTracks: [track('en', 'asr')],
        audioTracks: [{ audioTrackId: 'in.4' }],
      }),
    ).toBe('id')
    expect(detectOriginalLanguage(undefined)).toBeNull()
  })
})
