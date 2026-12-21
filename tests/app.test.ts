import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Miniflare } from 'miniflare'
import { SAMPLE_VIDEO_URL } from '../src/shared/sample'
import type { Analysis, AnalysisSummary, RenderJob } from '../src/shared/types'
import { createApp } from '../src/worker/app'
import { currentUser, type Env } from '../src/worker/auth'
import { hookTarget } from '../src/worker/hooks'

const runtime = new Miniflare({
  workers: [
    {
      config: {
        name: 'test-db',
        compatibilityDate: '2026-11-11',
        manifest: {
          mainModule: 'index.js',
          modules: {
            'index.js': {
              type: 'esm',
              contents:
                'export default { fetch() { return new Response("test") } }',
            },
          },
        },
        env: { DB: { type: 'd1', name: 'clipper-test' } },
      },
    },
  ],
  port: 0,
})
let env: Env
beforeAll(async () => {
  const db = await runtime.getD1Database('DB')
  env = {
    DB: db as unknown as D1Database,
    APP_ORIGIN: 'https://app.example.test',
    ASSETS: {
      fetch: async () => new Response('public page'),
    } as unknown as Fetcher,
  }
}, 20_000)
afterAll(() => runtime.dispose())

// This identity seam exists only in the app factory. The Worker entrypoint
// never reads these test headers and always calls the real auth SDK.
const app = createApp(async (request) => {
  const sub = request.headers.get('test-user')
  return sub ? { sub } : null
})
const call = (
  path: string,
  user?: string,
  method = 'GET',
  body?: unknown,
  origin: string | null = env.APP_ORIGIN!,
  envOverride: Env = env,
) =>
  app.request(
    `https://app.example.test${path}`,
    {
      method,
      headers: {
        ...(user ? { 'test-user': user } : {}),
        ...(origin ? { Origin: origin } : {}),
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    envOverride,
  )

const PASTED_VTT = `WEBVTT

00:00:02.000 --> 00:00:06.000
Why do most people fail at saving money?

00:00:06.000 --> 00:00:11.000
The secret is simple: you need to pay yourself first and never touch that account.

00:00:11.000 --> 00:00:16.000
Here is the truth about money that nobody tells you at school.
`

describe('access control', () => {
  test('unauthenticated data routes refuse access and public assets remain public', async () => {
    for (const [path, method] of [
      ['/api/analyze', 'POST'],
      ['/api/analyses', 'GET'],
      ['/api/analyses/absent', 'GET'],
      ['/api/analyses/absent', 'DELETE'],
    ]) {
      const response = await call(path!, undefined, method, { url: SAMPLE_VIDEO_URL })
      expect(response.status).toBe(401)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    }
    expect(await (await call('/')).text()).toBe('public page')
    expect((await call('/api/health')).status).toBe(200)
  })

  test('rejects foreign and absent origins, malformed input and oversized bodies', async () => {
    expect(
      (
        await call(
          '/api/analyze',
          'alice',
          'POST',
          { url: SAMPLE_VIDEO_URL },
          'https://foreign.example',
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await call(
          '/api/analyze',
          'alice',
          'POST',
          { url: SAMPLE_VIDEO_URL },
          null,
        )
      ).status,
    ).toBe(403)
    for (const body of [
      { url: 'https://example.com/watch?v=abcdefghijk' },
      { url: 'bukan url' },
      { url: 123 },
      { url: SAMPLE_VIDEO_URL, transcript: 5 },
      { url: SAMPLE_VIDEO_URL, transcript: 'x'.repeat(400_001) },
      { url: SAMPLE_VIDEO_URL, extra: true },
      [],
      null,
    ]) {
      expect((await call('/api/analyze', 'alice', 'POST', body)).status).toBe(400)
    }
    const malformed = await app.request(
      'https://app.example.test/api/analyze',
      {
        method: 'POST',
        headers: {
          'test-user': 'alice',
          Origin: env.APP_ORIGIN!,
          'Content-Type': 'application/json',
        },
        body: 'not JSON',
      },
      env,
    )
    expect(malformed.status).toBe(400)
    expect(
      (
        await call('/api/analyze', 'alice', 'POST', {
          url: SAMPLE_VIDEO_URL,
          transcript: 'x'.repeat(1_200_000),
        })
      ).status,
    ).toBe(413)
  })
})

describe('analysis', () => {
  let sampleId: string

  test('sample podcast: transcript, hooks with scores and one clip per hook', async () => {
    const response = await call('/api/analyze', 'alice', 'POST', {
      url: SAMPLE_VIDEO_URL,
    })
    expect(response.status).toBe(201)
    const { analysis } = (await response.json()) as { analysis: Analysis }
    sampleId = analysis.id
    expect(analysis.source).toBe('sample')
    expect(analysis.video.id).toBe('XeN6eGO6FVQ')
    expect(analysis.video.title.toLowerCase()).toContain('dopamine')
    expect(analysis.video.duration).toBeGreaterThan(6000)
    expect(analysis.transcript.length).toBeGreaterThan(100)
    expect(analysis.transcript[0]!.start).toBeGreaterThanOrEqual(0)

    const expected = hookTarget(analysis.video.duration)
    expect(expected).toBe(12)
    expect(analysis.hooks).toHaveLength(expected)
    analysis.hooks.forEach((hook, index) => {
      expect(hook.rank).toBe(index + 1)
      expect(hook.score).toBeGreaterThanOrEqual(0)
      expect(hook.score).toBeLessThanOrEqual(100)
      expect(hook.start).toBeGreaterThanOrEqual(0)
      expect(hook.end).toBeLessThanOrEqual(analysis.video.duration)
      expect(hook.duration).toBeGreaterThan(10)
      expect(hook.title.length).toBeGreaterThan(5)
      expect(hook.quote.length).toBeGreaterThan(20)
      expect(hook.signals.length).toBeGreaterThan(0)
      expect(hook.keywords.length).toBeGreaterThan(0)
      if (index > 0)
        expect(analysis.hooks[index - 1]!.score).toBeGreaterThanOrEqual(hook.score)
    })

    const listed = (await (
      await call('/api/analyses', 'alice')
    ).json()) as { analyses: AnalysisSummary[] }
    expect(listed.analyses).toHaveLength(1)
    expect(listed.analyses[0]).toMatchObject({
      id: sampleId,
      hookCount: expected,
      topScore: analysis.hooks[0]!.score,
      source: 'sample',
    })

    const reopened = (await (
      await call(`/api/analyses/${sampleId}`, 'alice')
    ).json()) as { analysis: Analysis }
    expect(reopened.analysis.hooks).toEqual(analysis.hooks)
    expect(reopened.analysis.transcript.length).toBe(analysis.transcript.length)
  })

  test('analyses are isolated by the authenticated owner', async () => {
    expect(
      ((await (await call('/api/analyses', 'bob')).json()) as { analyses: unknown[] })
        .analyses,
    ).toHaveLength(0)
    expect((await call(`/api/analyses/${sampleId}`, 'bob')).status).toBe(404)
    expect((await call(`/api/analyses/${sampleId}`, 'bob', 'DELETE')).status).toBe(404)
  })

  test('pasted VTT transcript is parsed with timestamps', async () => {
    const response = await call('/api/analyze', 'bob', 'POST', {
      url: SAMPLE_VIDEO_URL,
      transcript: PASTED_VTT,
    })
    expect(response.status).toBe(201)
    const { analysis } = (await response.json()) as { analysis: Analysis }
    expect(analysis.source).toBe('pasted')
    expect(analysis.transcript[0]!.start).toBeCloseTo(2, 1)
    expect(analysis.hooks.length).toBeGreaterThanOrEqual(1)
    expect(analysis.hooks[0]!.score).toBeGreaterThan(50)
    expect(analysis.hooks[0]!.quote).toContain('Why do most people fail')

    const tooShort = await call('/api/analyze', 'bob', 'POST', {
      url: SAMPLE_VIDEO_URL,
      transcript: 'Terlalu pendek.',
    })
    expect(tooShort.status).toBe(400)
  })

  test('delete removes only the owner analysis', async () => {
    expect((await call(`/api/analyses/${sampleId}`, 'alice', 'DELETE')).status).toBe(200)
    expect(
      ((await (await call('/api/analyses', 'alice')).json()) as { analyses: unknown[] })
        .analyses,
    ).toHaveLength(0)
    expect((await call(`/api/analyses/${sampleId}`, 'alice')).status).toBe(404)
  })
})

describe('9:16 render proxy', () => {
  test('starts, polls and streams clips through the local render service with owner checks', async () => {
    const created = await call('/api/analyze', 'alice', 'POST', {
      url: SAMPLE_VIDEO_URL,
    })
    expect(created.status).toBe(201)
    const { analysis } = (await created.json()) as { analysis: Analysis }
    const renderEnv: Env = { ...env, RENDER_SERVICE_URL: 'http://render.test' }
    const originalFetch = globalThis.fetch
    const seen: { url: string; method: string; body?: string; range?: string | null }[] = []
    const job: RenderJob = {
      id: 'job-1',
      analysisId: analysis.id,
      videoId: analysis.video.id,
      status: 'done',
      phase: 'Selesai',
      progress: 100,
      clips: analysis.hooks.map((hook) => ({
        rank: hook.rank,
        title: hook.title,
        start: hook.start,
        end: hook.end,
        status: hook.rank === 1 ? 'done' : 'failed',
        phase: hook.rank === 1 ? 'Selesai' : 'Gagal',
        progress: 100,
        ...(hook.rank === 1
          ? {
              file: '/jobs/job-1/clips/1',
              width: 1080,
              height: 1920,
              duration: 30,
              trackedBy: 'face' as const,
            }
          : { error: 'ffmpeg gagal' }),
      })),
      createdAt: 1,
      updatedAt: 2,
      completedAt: 2,
    }
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      if (!url.startsWith('http://render.test')) return originalFetch(input, init)
      const headers = new Headers(init?.headers)
      seen.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
        range: headers.get('range'),
      })
      if (url.endsWith('/jobs') && init?.method === 'POST')
        return Response.json(
          {
            job: {
              ...job,
              status: 'queued',
              phase: 'Menunggu giliran',
              progress: 0,
              clips: job.clips.map((clip) => ({
                ...clip,
                status: 'queued',
                phase: 'Menunggu giliran',
                progress: 0,
                file: undefined,
              })),
            },
          },
          { status: 202 },
        )
      if (url.includes('/jobs/latest')) return Response.json({ job })
      if (url.endsWith('/jobs/job-1/clips/1'))
        return new Response('mp4-bytes', {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': '9' },
        })
      return Response.json({ error: 'not found' }, { status: 404 })
    }) as typeof fetch
    try {
      expect(
        (
          await call(`/api/analyses/${analysis.id}/render`, 'bob', 'POST', undefined, env.APP_ORIGIN, renderEnv)
        ).status,
      ).toBe(404)
      expect(
        (await call(`/api/analyses/${analysis.id}/render`, undefined, 'POST', undefined, env.APP_ORIGIN, renderEnv)).status,
      ).toBe(401)
      expect(
        (
          await call(`/api/analyses/${analysis.id}/render/clips/1`, 'bob', 'GET', undefined, env.APP_ORIGIN, renderEnv)
        ).status,
      ).toBe(404)

      const started = await call(
        `/api/analyses/${analysis.id}/render`,
        'alice',
        'POST',
        undefined,
        env.APP_ORIGIN,
        renderEnv,
      )
      expect(started.status).toBe(202)
      const startedBody = (await started.json()) as { job: RenderJob }
      expect(startedBody.job.clips).toHaveLength(analysis.hooks.length)
      expect(startedBody.job.status).toBe('queued')
      expect(startedBody.job.clips[0]!.file).toBeUndefined()

      const postCall = seen.find((item) => item.method === 'POST')!
      const sent = JSON.parse(postCall.body!) as {
        analysisId: string
        videoId: string
        hooks: unknown[]
      }
      expect(sent.analysisId).toBe(analysis.id)
      expect(sent.videoId).toBe(analysis.video.id)
      expect(sent.hooks).toHaveLength(analysis.hooks.length)

      const latest = await call(
        `/api/analyses/${analysis.id}/render`,
        'alice',
        'GET',
        undefined,
        env.APP_ORIGIN,
        renderEnv,
      )
      expect(latest.status).toBe(200)
      const latestBody = (await latest.json()) as { job: RenderJob }
      expect(latestBody.job.clips[0]!.file).toBe(
        `/api/analyses/${analysis.id}/render/clips/1?v=2`,
      )
      expect(latestBody.job.clips[0]!.file).not.toContain('/jobs/')

      const clip = await app.request(
        `https://app.example.test/api/analyses/${analysis.id}/render/clips/1`,
        { headers: { 'test-user': 'alice', Range: 'bytes=0-3' } },
        renderEnv,
      )
      expect(clip.status).toBe(200)
      expect(clip.headers.get('Content-Type')).toBe('video/mp4')
      expect(await clip.text()).toBe('mp4-bytes')
      expect(seen.some((item) => item.range === 'bytes=0-3')).toBe(true)

      expect(
        (
          await call(`/api/analyses/${analysis.id}/render/clips/2`, 'alice', 'GET', undefined, env.APP_ORIGIN, renderEnv)
        ).status,
      ).toBe(404)
    } finally {
      globalThis.fetch = originalFetch
    }

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      if (url.startsWith('http://render.test')) throw new TypeError('connect ECONNREFUSED')
      return originalFetch(input, init)
    }) as typeof fetch
    try {
      const offline = await call(
        `/api/analyses/${analysis.id}/render`,
        'alice',
        'POST',
        undefined,
        env.APP_ORIGIN,
        renderEnv,
      )
      expect(offline.status).toBe(503)
      const body = (await offline.json()) as { code?: string; error?: string }
      expect(body.code).toBe('RENDER_UNAVAILABLE')
      expect(body.error).toContain('bun run render')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

test('missing database reports setup and local preview identity never activates on hosted origins', async () => {
  const noDb = await app.request(
    'https://app.example.test/api/analyses',
    { headers: { 'test-user': 'alice' } },
    { ...env, DB: undefined },
  )
  expect(noDb.status).toBe(503)
  expect(
    await currentUser(new Request('https://app.example.test/'), {} as Env),
  ).toBeNull()
  expect(
    await currentUser(new Request('http://localhost:5000/'), {
      APP_ORIGIN: 'https://app.example.test',
    } as Env),
  ).toBeNull()
  expect(
    await currentUser(new Request('http://localhost:5000/'), {} as Env),
  ).toMatchObject({ sub: 'local-preview' })
})
