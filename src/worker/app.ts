import { isSameOriginRequest } from '@freebuff/auth'
import type { FreebuffUser } from '@freebuff/auth'
import { Hono, type Context, type Handler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Analysis, AnalysisSource, VideoInfo } from '../shared/types'
import { appOrigin, currentUser, isLocalPreview, type Env } from './auth'
import { ensureSchema, mapAnalysis, mapSummary, type AnalysisRow } from './db'
import { detectHooks } from './hooks'
import {
  getLatestRenderJob,
  getRenderedClip,
  RenderError,
  startRenderJob,
} from './render'
import { SAMPLE_TRANSCRIPT } from './sampleTranscript'
import {
  normalizeCues,
  parsePastedTranscript,
  type Cue,
} from './transcript'
import {
  fetchVideoInfo,
  loadFromYouTube,
  parseVideoId,
  sampleCues,
  sampleVideoInfo,
  TranscriptError,
} from './youtube'

type AppContext = {
  Bindings: Env
  Variables: { user: FreebuffUser; db: D1Database }
}
type Authenticate = (request: Request, env: Env) => Promise<FreebuffUser | null>

const MAX_TRANSCRIPT_CHARS = 400_000

const SUMMARY_COLUMNS =
  'id, video_id, title, author, thumbnail, duration, source, hook_count, top_score, data, created_at'

/** Tests inject identities; production always uses the Freebuff SDK. */
export function createApp(authenticate: Authenticate = currentUser) {
  const app = new Hono<AppContext>()
  app.get('/api/health', (c) => c.json({ ok: true }))
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    await next()
  })
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) =>
        c.json({ error: 'Permintaan terlalu besar.' }, 413),
    }),
  )
  app.get('/api/session', async (c) =>
    c.json({
      user: await authenticate(c.req.raw, c.env),
      mode: isLocalPreview(c.req.raw, c.env)
        ? 'local'
        : c.env.FREEBUFF_CLIENT_ID && c.env.APP_ORIGIN
          ? 'freebuff'
          : 'setup',
      database: Boolean(c.env.DB),
    }),
  )

  const requireUser: Handler<AppContext> = async (c, next) => {
    const user = await authenticate(c.req.raw, c.env)
    if (!user) return c.json({ error: 'Silakan masuk terlebih dahulu.' }, 401)
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      const origin = appOrigin(c.req.raw, c.env)
      if (!origin || !isSameOriginRequest(c.req.raw, origin))
        return c.json({ error: 'Permintaan lintas situs ditolak.' }, 403)
    }
    if (!c.env.DB)
      return c.json(
        {
          error:
            'Aplikasi ini belum selesai disiapkan. Silakan coba lagi nanti.',
        },
        503,
      )
    await ensureSchema(c.env.DB)
    c.set('user', user)
    c.set('db', c.env.DB)
    await next()
  }
  for (const path of [
    '/api/analyze',
    '/api/analyses',
    '/api/analyses/*',
  ])
    app.use(path, requireUser)

  app.post('/api/analyze', async (c) => {
    const body: unknown = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Permintaan tidak valid.' }, 400)
    const record = body as Record<string, unknown>
    const allowed = Object.keys(record).every(
      (key) => key === 'url' || key === 'transcript',
    )
    if (!allowed)
      return c.json({ error: 'Permintaan tidak valid.' }, 400)
    if (typeof record.url !== 'string')
      return c.json(
        {
          error:
            'Masukkan URL YouTube yang valid. Contoh: https://www.youtube.com/watch?v=...',
        },
        400,
      )
    const videoId = parseVideoId(record.url)
    if (!videoId)
      return c.json(
        {
          error:
            'URL YouTube tidak dikenali. Contoh: https://www.youtube.com/watch?v=...',
        },
        400,
      )
    if (
      record.transcript !== undefined &&
      (typeof record.transcript !== 'string' ||
        record.transcript.length > MAX_TRANSCRIPT_CHARS)
    )
      return c.json(
        { error: 'Transcript terlalu panjang (maksimal 400.000 karakter).' },
        400,
      )

    let video: VideoInfo
    let cues: Cue[]
    let source: AnalysisSource
    let knownDuration = 0

    if (typeof record.transcript === 'string' && record.transcript.trim()) {
      // User-pasted transcript (WebVTT, SRT, timestamped lines or plain text).
      video =
        videoId === SAMPLE_TRANSCRIPT.videoId
          ? sampleVideoInfo()
          : await fetchVideoInfo(videoId)
      knownDuration = video.duration
      cues = parsePastedTranscript(record.transcript, knownDuration || undefined)
      source = 'pasted'
    } else if (videoId === SAMPLE_TRANSCRIPT.videoId) {
      video = sampleVideoInfo()
      knownDuration = video.duration
      cues = sampleCues()
      source = 'sample'
    } else {
      try {
        const loaded = await loadFromYouTube(videoId)
        video = loaded.video
        knownDuration = loaded.video.duration
        cues = loaded.cues
        source = 'youtube'
      } catch (error) {
        if (error instanceof TranscriptError)
          return c.json({ error: error.message, code: error.code }, 422)
        return c.json(
          {
            error:
              'Gagal menganalisis video ini. Silakan coba lagi atau tempel transcript manual.',
            code: 'FETCH_FAILED',
          },
          422,
        )
      }
    }

    const segments = normalizeCues(cues, knownDuration || undefined)
    const wordCount = segments.reduce(
      (total, segment) => total + segment.text.split(/\s+/).length,
      0,
    )
    if (segments.length < 1 || wordCount < 25)
      return c.json(
        {
          error:
            'Transcript terlalu pendek untuk dicari hook-nya. Pastikan transcript berisi paling sedikit beberapa kalimat.',
        },
        400,
      )

    const lastEnd = segments[segments.length - 1]!.end
    const duration = Math.round(Math.max(knownDuration, lastEnd))
    const hooks = detectHooks(segments, duration)
    if (!hooks.length)
      return c.json(
        { error: 'Tidak ada hook yang bisa dibuat dari transcript ini.' },
        400,
      )

    const now = Date.now()
    const analysis: Analysis = {
      id: crypto.randomUUID(),
      video: {
        ...video,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        duration,
      },
      source,
      transcript: segments,
      hooks,
      createdAt: now,
    }

    await c
      .get('db')
      .prepare(
        `INSERT INTO analyses (id, owner_sub, video_id, title, author, thumbnail, duration, source, hook_count, top_score, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        analysis.id,
        c.get('user').sub,
        analysis.video.id,
        analysis.video.title,
        analysis.video.author,
        analysis.video.thumbnail,
        analysis.video.duration,
        analysis.source,
        analysis.hooks.length,
        analysis.hooks[0]!.score,
        JSON.stringify(analysis),
        now,
      )
      .run()
    return c.json({ analysis }, 201)
  })

  app.get('/api/analyses', async (c) => {
    const result = await c
      .get('db')
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM analyses WHERE owner_sub = ? ORDER BY created_at DESC, id DESC LIMIT 30`,
      )
      .bind(c.get('user').sub)
      .all<AnalysisRow>()
    return c.json({ analyses: result.results.map(mapSummary) })
  })

  app.get('/api/analyses/:id', async (c) => {
    const row = await c
      .get('db')
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM analyses WHERE id = ? AND owner_sub = ?`,
      )
      .bind(c.req.param('id'), c.get('user').sub)
      .first<AnalysisRow>()
    return row
      ? c.json({ analysis: mapAnalysis(row) })
      : c.json({ error: 'Analisis tidak ditemukan.' }, 404)
  })

  app.delete('/api/analyses/:id', async (c) => {
    const removed = await c
      .get('db')
      .prepare('DELETE FROM analyses WHERE id = ? AND owner_sub = ? RETURNING id')
      .bind(c.req.param('id'), c.get('user').sub)
      .first()
    return removed
      ? c.json({ ok: true })
      : c.json({ error: 'Analisis tidak ditemukan.' }, 404)
  })

  const loadOwnedAnalysis = async (c: Context<AppContext>, id: string) => {
    const row = await c
      .get('db')
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM analyses WHERE id = ? AND owner_sub = ?`,
      )
      .bind(id, c.get('user').sub)
      .first<AnalysisRow>()
    return row ? mapAnalysis(row) : null
  }
  const renderErrorResponse = (c: Context<AppContext>, error: unknown) => {
    if (!(error instanceof RenderError)) throw error
    const status =
      error.status === 400
        ? 400
        : error.status === 404
          ? 404
          : error.status === 503
            ? 503
            : 502
    return c.json({ error: error.message, code: error.code }, status)
  }

  app.post('/api/analyses/:id/render', async (c) => {
    const analysis = await loadOwnedAnalysis(c, c.req.param('id'))
    if (!analysis) return c.json({ error: 'Analisis tidak ditemukan.' }, 404)
    try {
      const job = await startRenderJob(c.env, analysis)
      return c.json({ job }, 202)
    } catch (error) {
      return renderErrorResponse(c, error)
    }
  })

  app.get('/api/analyses/:id/render', async (c) => {
    const analysis = await loadOwnedAnalysis(c, c.req.param('id'))
    if (!analysis) return c.json({ error: 'Analisis tidak ditemukan.' }, 404)
    try {
      const job = await getLatestRenderJob(c.env, analysis.id)
      return c.json({ job })
    } catch (error) {
      return renderErrorResponse(c, error)
    }
  })

  app.get('/api/analyses/:id/render/clips/:rank', async (c) => {
    const analysis = await loadOwnedAnalysis(c, c.req.param('id'))
    if (!analysis) return c.json({ error: 'Analisis tidak ditemukan.' }, 404)
    const rank = Number(c.req.param('rank'))
    if (!Number.isInteger(rank) || rank < 1 || rank > 100)
      return c.json({ error: 'Nomor klip tidak valid.' }, 400)
    try {
      return await getRenderedClip(
        c.env,
        analysis.id,
        rank,
        c.req.header('range') ?? null,
      )
    } catch (error) {
      return renderErrorResponse(c, error)
    }
  })

  app.notFound((c) =>
    c.req.path === '/api' || c.req.path.startsWith('/api/')
      ? c.json({ error: 'Endpoint tidak ditemukan.' }, 404)
      : c.env.ASSETS.fetch(c.req.raw),
  )
  app.onError((_error, c) =>
    c.json(
      { error: 'Terjadi kesalahan. Silakan coba lagi.' },
      500,
    ),
  )
  return app
}
