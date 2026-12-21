import type { Analysis, RenderJob } from '../shared/types'
import type { Env } from './auth'

const DEFAULT_RENDER_URL = 'http://127.0.0.1:8788'

export class RenderError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'RenderError'
    this.status = status
    this.code = code
  }
}

export function renderServiceUrl(env: Env): string {
  return (env.RENDER_SERVICE_URL || DEFAULT_RENDER_URL).replace(/\/+$/, '')
}

export function renderUnavailable(): RenderError {
  return new RenderError(
    503,
    'RENDER_UNAVAILABLE',
    'Layanan render lokal tidak berjalan. Jalankan "bun run render" di terminal, lalu coba lagi.',
  )
}

async function callRender(
  env: Env,
  path: string,
  init?: RequestInit,
  timeoutMs = 10_000,
): Promise<Response> {
  try {
    return await fetch(`${renderServiceUrl(env)}${path}`, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw renderUnavailable()
  }
}

async function readError(response: Response, fallback: string): Promise<RenderError> {
  const body = (await response.json().catch(() => null)) as { error?: string } | null
  return new RenderError(
    response.status >= 400 && response.status < 600 ? response.status : 502,
    'RENDER_FAILED',
    body?.error || fallback,
  )
}

/** Adds same-origin download URLs and drops the render service's own URLs. */
export function presentJob(job: RenderJob, analysisId: string): RenderJob {
  const version = job.completedAt ?? job.updatedAt
  return {
    ...job,
    analysisId,
    clips: job.clips.map((clip) =>
      clip.status === 'done'
        ? {
            ...clip,
            file: `/api/analyses/${encodeURIComponent(analysisId)}/render/clips/${clip.rank}?v=${version}`,
          }
        : clip,
    ),
  }
}

export async function startRenderJob(
  env: Env,
  analysis: Analysis,
): Promise<RenderJob> {
  const payload = {
    analysisId: analysis.id,
    videoId: analysis.video.id,
    hooks: analysis.hooks.map((hook) => ({
      rank: hook.rank,
      start: hook.start,
      end: hook.end,
      title: hook.title,
      // Transcript segments that fall inside this hook become burned-in captions.
      captions: analysis.transcript
        .filter((segment) => segment.end > hook.start && segment.start < hook.end)
        .map((segment) => ({
          start: Math.max(segment.start, hook.start),
          end: Math.min(segment.end, hook.end),
          text: segment.text,
        })),
    })),
  }
  const response = await callRender(env, '/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!response.ok)
    throw await readError(response, 'Gagal memulai render klip.')
  const body = (await response.json()) as { job?: RenderJob }
  if (!body.job)
    throw new RenderError(502, 'RENDER_FAILED', 'Layanan render tidak mengembalikan job.')
  return presentJob(body.job, analysis.id)
}

export async function getLatestRenderJob(
  env: Env,
  analysisId: string,
): Promise<RenderJob | null> {
  const response = await callRender(
    env,
    `/jobs/latest?analysisId=${encodeURIComponent(analysisId)}`,
  )
  if (!response.ok)
    throw await readError(response, 'Gagal membaca status render.')
  const body = (await response.json()) as { job?: RenderJob | null }
  return body.job ? presentJob(body.job, analysisId) : null
}

export async function getRenderedClip(
  env: Env,
  analysisId: string,
  rank: number,
  range: string | null,
): Promise<Response> {
  const job = await getLatestRenderJob(env, analysisId)
  if (!job)
    throw new RenderError(404, 'CLIP_NOT_FOUND', 'Klip belum dirender.')
  const clip = job.clips.find((item) => item.rank === rank)
  if (!clip || clip.status !== 'done')
    throw new RenderError(404, 'CLIP_NOT_FOUND', 'Klip 9:16 belum selesai dirender.')

  let response: Response
  try {
    response = await fetch(
      `${renderServiceUrl(env)}/jobs/${encodeURIComponent(job.id)}/clips/${rank}`,
      {
        headers: range ? { Range: range } : undefined,
        signal: AbortSignal.timeout(120_000),
      },
    )
  } catch {
    throw renderUnavailable()
  }
  if (!response.ok || !response.body)
    throw new RenderError(502, 'RENDER_FAILED', 'Berkas klip tidak bisa dibaca dari layanan render.')

  const headers = new Headers()
  headers.set('Content-Type', response.headers.get('Content-Type') || 'video/mp4')
  headers.set('Cache-Control', 'private, no-store')
  headers.set('Accept-Ranges', 'bytes')
  headers.set(
    'Content-Disposition',
    `inline; filename="klip-${rank}-${job.videoId}.mp4"`,
  )
  for (const name of ['Content-Length', 'Content-Range']) {
    const value = response.headers.get(name)
    if (value) headers.set(name, value)
  }
  return new Response(response.body, { status: response.status, headers })
}
