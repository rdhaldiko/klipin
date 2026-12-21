import type { VideoInfo } from '../shared/types'
import { SAMPLE_TRANSCRIPT } from './sampleTranscript'
import {
  cleanCueText,
  isSpeechText,
  normalizeCues,
  parseJson3,
  parseTimedTextXml,
  parseWebVtt,
  type Cue,
} from './transcript'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * Mobile clients reach the InnerTube player API even when YouTube blocks
 * the watch page for this IP ("Sign in to confirm you're not a bot").
 */
const INNERTUBE_CLIENTS = [
  {
    id: '3',
    clientVersion: '20.10.38',
    userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip',
    context: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      androidSdkVersion: 30,
      hl: 'en',
      gl: 'US',
    },
  },
  {
    id: '5',
    clientVersion: '20.10.4',
    userAgent:
      'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    context: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceModel: 'iPhone16,2',
      hl: 'en',
      gl: 'US',
    },
  },
]

export type TranscriptErrorCode = 'NO_TRANSCRIPT' | 'FETCH_FAILED'

export class TranscriptError extends Error {
  code: TranscriptErrorCode
  constructor(code: TranscriptErrorCode, message: string) {
    super(message)
    this.name = 'TranscriptError'
    this.code = code
  }
}

type CaptionTrack = {
  baseUrl: string
  languageCode?: string
  kind?: string
  name?: { simpleText?: string; runs?: { text?: string }[] }
}

type CaptionTracklist = {
  captionTracks?: CaptionTrack[]
  audioTracks?: {
    captionTrackIndices?: number[]
    audioTrackId?: string
  }[]
  defaultAudioTrackIndex?: number
}

type PlayerResponse = {
  playabilityStatus?: { status?: string; reason?: string }
  videoDetails?: {
    title?: string
    author?: string
    lengthSeconds?: string
  }
  captions?: {
    playerCaptionsTracklistRenderer?: CaptionTracklist
  }
}

/** Accepts a full YouTube URL or an 11-character video ID. */
export function parseVideoId(input: string): string | null {
  const value = input.trim()
  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value
  if (!value || value.length > 500) return null
  let url: URL
  try {
    url = new URL(/^[a-z]+:\/\//i.test(value) ? value : `https://${value}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '')
  let id: string | null = null
  if (host === 'youtu.be') {
    id = url.pathname.split('/')[1] ?? null
  } else if (
    host === 'youtube.com' ||
    host === 'youtube-nocookie.com' ||
    host.endsWith('.youtube.com')
  ) {
    if (url.pathname === '/watch') id = url.searchParams.get('v')
    else {
      const match = url.pathname.match(
        /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/,
      )
      if (match) id = match[1] ?? null
    }
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null
}

export function sampleVideoInfo(): VideoInfo {
  return {
    id: SAMPLE_TRANSCRIPT.videoId,
    url: `https://www.youtube.com/watch?v=${SAMPLE_TRANSCRIPT.videoId}`,
    title: SAMPLE_TRANSCRIPT.title,
    author: SAMPLE_TRANSCRIPT.author,
    thumbnail: thumbnailFor(SAMPLE_TRANSCRIPT.videoId),
    duration: SAMPLE_TRANSCRIPT.durationSec,
  }
}

export function sampleCues(): Cue[] {
  return SAMPLE_TRANSCRIPT.segments.map(([startMs, endMs, text]) => ({
    start: startMs / 1000,
    end: endMs / 1000,
    text,
  }))
}

function thumbnailFor(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
}

/** Returns the JSON object that starts at the first "{" at or after `from`. */
function sliceObject(text: string, from: number): string | null {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = from; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return text.slice(from, i + 1)
    }
  }
  return null
}

function extractAssignedJson(html: string, marker: string): unknown {
  const at = html.indexOf(marker)
  if (at < 0) return null
  const brace = html.indexOf('{', at + marker.length)
  if (brace < 0) return null
  const raw = sliceObject(html, brace)
  if (!raw) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

async function fetchWatchPage(videoId: string): Promise<{
  html: string
  player: PlayerResponse | null
  cookies: string | null
}> {
  const response = await fetch(
    `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en&has_verified=1`,
    {
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: 'CONSENT=YES+cb.20220419-08-p0.en+FX+111; SOCS=CAI',
      },
      signal: AbortSignal.timeout(15000),
    },
  )
  if (!response.ok)
    throw new Error(`YouTube watch page returned ${response.status}`)
  const html = await response.text()
  const cookies = (response.headers.getSetCookie?.() ?? [])
    .map((cookie) => cookie.split(';')[0])
    .filter(Boolean)
    .join('; ')
  const player = extractAssignedJson(
    html,
    'ytInitialPlayerResponse',
  ) as PlayerResponse | null
  return { html, player, cookies: cookies || null }
}

function normalizeLanguage(code: string): string {
  const lang = code.toLowerCase().split(/[-_]/)[0] ?? ''
  return lang === 'in' ? 'id' : lang
}

/**
 * Finds the spoken language of the default audio track. YouTube returns one
 * ASR track per language for multi-language videos, and translated tracks can
 * come first (for example English for an Indonesian podcast). The first
 * caption index of the default audio track, or the audioTrackId prefix
 * (such as "id.4"), points at the original language.
 */
export function detectOriginalLanguage(tracklist: CaptionTracklist | undefined): string | null {
  if (!tracklist) return null
  const tracks = tracklist.captionTracks ?? []
  const audio = tracklist.audioTracks ?? []
  const preferred = audio[tracklist.defaultAudioTrackIndex ?? 0] ?? audio[0]
  const firstIndex = preferred?.captionTrackIndices?.[0]
  if (typeof firstIndex === 'number') {
    const code = tracks[firstIndex]?.languageCode
    if (code) return normalizeLanguage(code)
  }
  const fromId = preferred?.audioTrackId?.split('.')[0]
  if (fromId) {
    const lang = normalizeLanguage(fromId)
    if (lang) return lang
  }
  return null
}

/**
 * Orders caption tracks: the original spoken language first (manual captions
 * before auto-generated), then other languages as fallback.
 */
export function orderedTracks(
  tracks: CaptionTrack[],
  originalLanguage: string | null = null,
): CaptionTrack[] {
  const manual = tracks.filter((track) => track.kind !== 'asr')
  const auto = tracks.filter((track) => track.kind === 'asr')
  const score = (track: CaptionTrack) => {
    const lang = normalizeLanguage(track.languageCode ?? '')
    if (originalLanguage) return lang === originalLanguage ? 0 : 1
    if (lang === 'id') return 0
    if (lang === 'en') return 1
    return 2
  }
  const byScore = (a: CaptionTrack, b: CaptionTrack) => score(a) - score(b)
  return [...manual.sort(byScore), ...auto.sort(byScore)]
}

function tracklistOf(player: PlayerResponse | null): CaptionTracklist | undefined {
  return player?.captions?.playerCaptionsTracklistRenderer
}

async function cuesFromTrack(
  track: CaptionTrack,
  userAgent = UA,
): Promise<Cue[]> {
  for (const format of ['json3', 'vtt', 'srv3']) {
    try {
      const separator = track.baseUrl.includes('?') ? '&' : '?'
      const response = await fetch(
        `${track.baseUrl}${separator}fmt=${format}`,
        {
          headers: { 'User-Agent': userAgent, Referer: 'https://www.youtube.com/' },
          signal: AbortSignal.timeout(15000),
        },
      )
      if (!response.ok) continue
      const body = await response.text()
      if (body.trim().length < 20) continue
      const trimmed = body.trimStart()
      const cues = trimmed.startsWith('{')
        ? parseJson3(body)
        : trimmed.includes('-->')
          ? parseWebVtt(body)
          : parseTimedTextXml(body)
      if (cues.length) return cues
    } catch {
      // Try the next format.
    }
  }
  return []
}

/** Fetches the player response through the mobile InnerTube clients. */
async function fetchInnerTubePlayer(videoId: string): Promise<{
  player: PlayerResponse
  userAgent: string
} | null> {
  for (const client of INNERTUBE_CLIENTS) {
    try {
      const response = await fetch(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': client.userAgent,
            'X-Youtube-Client-Name': client.id,
            'X-Youtube-Client-Version': client.clientVersion,
          },
          body: JSON.stringify({
            context: { client: client.context },
            videoId,
          }),
          signal: AbortSignal.timeout(15000),
        },
      )
      if (!response.ok) continue
      const player = (await response.json()) as PlayerResponse
      const hasTracks = Boolean(
        player?.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length,
      )
      if (hasTracks || player?.playabilityStatus?.status === 'OK')
        return { player, userAgent: client.userAgent }
    } catch {
      // Try the next client.
    }
  }
  return null
}

/** Fallback: YouTube's own "show transcript" panel endpoint. */
async function cuesViaTranscriptPanel(
  html: string,
  videoId: string,
  cookies: string | null,
): Promise<Cue[]> {
  const params = html.match(/"getTranscriptEndpoint":\{"params":"([^"]+)"/)?.[1]
  const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1]
  const version = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1]
  const visitor = html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1]
  if (!params || !key || !version) return []
  try {
    const response = await fetch(
      `https://www.youtube.com/youtubei/v1/get_transcript?prettyPrint=false&key=${key}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UA,
          'X-Youtube-Client-Name': '1',
          'X-Youtube-Client-Version': version,
          ...(visitor ? { 'X-Goog-Visitor-Id': visitor } : {}),
          ...(cookies ? { Cookie: cookies } : {}),
          Origin: 'https://www.youtube.com',
          Referer: `https://www.youtube.com/watch?v=${videoId}`,
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: version,
              hl: 'en',
              gl: 'US',
              ...(visitor ? { visitorData: visitor } : {}),
            },
          },
          params,
        }),
        signal: AbortSignal.timeout(15000),
      },
    )
    if (!response.ok) return []
    const data = (await response.json()) as unknown
    const cues: Cue[] = []
    const walk = (node: unknown) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const item of node) walk(item)
        return
      }
      const record = node as Record<string, unknown>
      const segment = record.transcriptSegmentRenderer as
        | {
            startMs?: string
            endMs?: string
            snippet?: { runs?: { text?: string }[] }
          }
        | undefined
      if (segment && typeof segment.startMs === 'string') {
        const start = Number(segment.startMs) / 1000
        const end = Number(segment.endMs ?? segment.startMs) / 1000
        const text = cleanCueText(
          (segment.snippet?.runs ?? []).map((run) => run.text ?? '').join(''),
        )
        if (Number.isFinite(start) && isSpeechText(text))
          cues.push({ start, end: Math.max(end, start + 0.4), text })
      }
      for (const value of Object.values(record)) walk(value)
    }
    walk(data)
    return cues
  } catch {
    return []
  }
}

async function fetchOEmbed(
  videoId: string,
): Promise<{ title?: string; author?: string } | null> {
  try {
    const response = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      { signal: AbortSignal.timeout(8000) },
    )
    if (!response.ok) return null
    const data = (await response.json()) as {
      title?: string
      author_name?: string
    }
    return { title: data.title, author: data.author_name }
  } catch {
    return null
  }
}

/** Best-effort video metadata for pasted transcripts. */
export async function fetchVideoInfo(videoId: string): Promise<VideoInfo> {
  if (videoId === SAMPLE_TRANSCRIPT.videoId) return sampleVideoInfo()
  let title: string | undefined
  let author: string | undefined
  let duration = 0
  try {
    const { player } = await fetchWatchPage(videoId)
    title = player?.videoDetails?.title
    author = player?.videoDetails?.author
    duration = Number(player?.videoDetails?.lengthSeconds ?? 0) || 0
  } catch {
    // Fall through to InnerTube and oEmbed.
  }
  if (!title || !author || !duration) {
    const mobile = await fetchInnerTubePlayer(videoId)
    const details = mobile?.player.videoDetails
    title = title || details?.title
    author = author || details?.author
    duration = duration || (Number(details?.lengthSeconds ?? 0) || 0)
  }
  if (!title || !author) {
    const oembed = await fetchOEmbed(videoId)
    title = title ?? oembed?.title
    author = author ?? oembed?.author
  }
  return {
    id: videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: title?.trim() || `Video YouTube ${videoId}`,
    author: author?.trim() || 'YouTube',
    thumbnail: thumbnailFor(videoId),
    duration,
  }
}

/**
 * Fetches the transcript of a public YouTube video straight from YouTube.
 * Tries the caption tracks first, then the transcript panel endpoint.
 */
export async function loadFromYouTube(videoId: string): Promise<{
  video: VideoInfo
  cues: Cue[]
}> {
  let html = ''
  let player: PlayerResponse | null = null
  let cookies: string | null = null
  let watchOk = false
  try {
    ;({ html, player, cookies } = await fetchWatchPage(videoId))
    watchOk = true
  } catch {
    // The watch page can be blocked; the mobile player API still works.
  }

  let captionUserAgent = UA
  const watchTracks = orderedTracks(
    player?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [],
    detectOriginalLanguage(tracklistOf(player)),
  )

  if (!watchOk) {
    const mobile = await fetchInnerTubePlayer(videoId)
    if (mobile) {
      player = mobile.player
      captionUserAgent = mobile.userAgent
    } else {
      throw new TranscriptError(
        'FETCH_FAILED',
        'Tidak bisa menghubungi YouTube untuk mengambil transcript. Periksa koneksi, coba lagi, atau tempel transcript manual.',
      )
    }
  }

  let tracks = watchTracks
  const status = player?.playabilityStatus?.status
  const reason = player?.playabilityStatus?.reason

  if (status && ['ERROR', 'UNPLAYABLE'].includes(status) && !tracks.length)
    throw new TranscriptError(
      'NO_TRANSCRIPT',
      `Video ini tidak bisa dibaca (${reason || status}). Pastikan videonya publik dan punya caption.`,
    )

  let cues: Cue[] = []
  for (const track of tracks) {
    cues = await cuesFromTrack(track, captionUserAgent)
    if (cues.length) break
  }

  // The watch page is often served without captions for datacenter IPs.
  // The mobile InnerTube player still returns the caption tracks.
  if (!cues.length) {
    const mobile = await fetchInnerTubePlayer(videoId)
    if (mobile) {
      player = mobile.player
      captionUserAgent = mobile.userAgent
      tracks = orderedTracks(
        mobile.player.captions?.playerCaptionsTracklistRenderer?.captionTracks ??
          [],
        detectOriginalLanguage(tracklistOf(mobile.player)),
      )
      for (const track of tracks) {
        cues = await cuesFromTrack(track, captionUserAgent)
        if (cues.length) break
      }
    }
  }
  if (!cues.length && html)
    cues = await cuesViaTranscriptPanel(html, videoId, cookies)
  if (!cues.length)
    throw new TranscriptError(
      'NO_TRANSCRIPT',
      'Transcript video ini tidak tersedia atau ditolak YouTube. Coba video lain, atau tempel transcript manual di bawah.',
    )

  const details = player?.videoDetails
  let title = details?.title
  let author = details?.author
  if (!title || !author) {
    const oembed = await fetchOEmbed(videoId)
    title = title ?? oembed?.title
    author = author ?? oembed?.author
  }
  const durationFromPlayer = Number(details?.lengthSeconds ?? 0) || 0
  const segments = normalizeCues(cues, durationFromPlayer || undefined)
  if (!segments.length)
    throw new TranscriptError('NO_TRANSCRIPT', 'Transcript video ini kosong.')
  const duration =
    durationFromPlayer || Math.round(segments[segments.length - 1]!.end)

  return {
    video: {
      id: videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: title?.trim() || `Video YouTube ${videoId}`,
      author: author?.trim() || 'YouTube',
      thumbnail: thumbnailFor(videoId),
      duration,
    },
    cues,
  }
}
