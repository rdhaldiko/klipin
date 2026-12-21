/**
 * Klipin local render service.
 *
 * The Cloudflare Worker cannot run yt-dlp or ffmpeg, so this small local
 * service does the heavy work on the user's computer:
 *   1. yt-dlp downloads the source video (cached by video ID)
 *   2. render/track.py finds the main face (or main moving object)
 *   3. ffmpeg cuts each hook and crops it to 9:16 while following that path
 *
 * Run it with:  bun run render
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  RenderedClip,
  RenderJob,
  TrackedBy,
} from '../src/shared/types'
import { buildAss, type CaptionCue } from './captions'

const ROOT = path.resolve(import.meta.dir, '..')
const DATA_DIR = path.resolve(process.env.KLIPIN_DATA_DIR || path.join(ROOT, '.klipin-data'))
const SOURCE_DIR = path.join(DATA_DIR, 'source')
const JOBS_DIR = path.join(DATA_DIR, 'jobs')
const MODEL_PATH =
  process.env.YUNET_MODEL ||
  path.join(DATA_DIR, 'models', 'face_detection_yunet_2023mar.onnx')
const TRACK_SCRIPT = path.join(import.meta.dir, 'track.py')
const PYTHON = process.env.PYTHON || 'python'
const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const FFPROBE = process.env.FFPROBE || 'ffprobe'
const YTDLP = (process.env.YTDLP_CMD || `${PYTHON} -m yt_dlp`).split(/\s+/).filter(Boolean)
const YTDLP_COOKIES = process.env.YTDLP_COOKIES || ''
const PORT = Number(process.env.RENDER_PORT || 8788)
const HOST = process.env.RENDER_HOST || '127.0.0.1'
const MAX_HEIGHT = Number(process.env.RENDER_MAX_HEIGHT || 1080)
const OUT_W = 1080
const OUT_H = 1920
const TARGET_ASPECT = 9 / 16
const SAMPLE_FPS = 4
const KEY_FPS = 2

type HookInput = {
  rank: number
  start: number
  end: number
  title: string
  captions: CaptionCue[]
}
type JobRequest = { analysisId: string; videoId: string; hooks: HookInput[] }
type SourceInfo = { width: number; height: number; duration: number }
type TrackData = {
  axis: 'x' | 'y'
  points: [number, number][]
  trackedBy: TrackedBy
}
type RunOptions = {
  cwd?: string
  onStdout?: (line: string) => void
  onStderr?: (line: string) => void
}
type ProcResult = { code: number; stdout: string; stderr: string }

const jobs = new Map<string, RenderJob>()
const lastPersist = new Map<string, number>()
let queue: Promise<void> = Promise.resolve()

const json = (data: unknown, status = 200) => Response.json(data, { status })
const even = (value: number) => Math.max(2, 2 * Math.floor(value / 2))
const lastLine = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .pop() || ''

async function writeJobFile(job: RenderJob): Promise<void> {
  await mkdir(JOBS_DIR, { recursive: true })
  const target = path.join(JOBS_DIR, `${job.id}.json`)
  const temp = `${target}.tmp`
  await writeFile(temp, JSON.stringify(job, null, 2), 'utf8')
  await rename(temp, target)
}

async function touch(job: RenderJob, force = false): Promise<void> {
  const now = Date.now()
  job.updatedAt = now
  if (!force && now - (lastPersist.get(job.id) ?? 0) < 750) return
  lastPersist.set(job.id, now)
  await writeJobFile(job).catch((error) => {
    console.error(`[persist] ${job.id}: ${String(error)}`)
  })
}

async function run(cmd: string[], options: RunOptions = {}): Promise<ProcResult> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd ?? ROOT,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
  })
  const collect = async (
    stream: ReadableStream<Uint8Array>,
    onLine?: (line: string) => void,
  ) => {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let text = ''
    let pending = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = decoder.decode(value, { stream: true })
      text += chunk
      pending += chunk
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) onLine?.(line)
    }
    const rest = pending + decoder.decode()
    if (rest) onLine?.(rest)
    return text
  }
  const [stdout, stderr, code] = await Promise.all([
    collect(proc.stdout as ReadableStream<Uint8Array>, options.onStdout),
    collect(proc.stderr as ReadableStream<Uint8Array>, options.onStderr),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

function recomputeProgress(job: RenderJob): void {
  if (job.status === 'done' || job.status === 'failed') return
  if (job.status === 'rendering') {
    const total = job.clips.reduce((sum, clip) => sum + clip.progress, 0)
    job.progress = Math.min(99, Math.round(30 + (70 * total) / Math.max(1, job.clips.length)))
  }
}

async function probeSource(file: string): Promise<SourceInfo> {
  const result = await run([
    FFPROBE,
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height:format=duration',
    '-of',
    'json',
    file,
  ])
  if (result.code !== 0)
    throw new Error(`ffprobe gagal: ${lastLine(result.stderr) || 'berkas tidak terbaca'}`)
  let parsed: {
    streams?: { width?: number; height?: number }[]
    format?: { duration?: string }
  }
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error('ffprobe mengembalikan data yang tidak terbaca.')
  }
  const width = Number(parsed.streams?.[0]?.width ?? 0)
  const height = Number(parsed.streams?.[0]?.height ?? 0)
  const duration = Number(parsed.format?.duration ?? 0)
  if (width <= 0 || height <= 0 || !Number.isFinite(duration))
    throw new Error('Ukuran atau durasi video sumber tidak terbaca.')
  return { width, height, duration }
}

function downloadErrorMessage(stderr: string): string {
  const line = lastLine(stderr) || 'yt-dlp gagal mengunduh video.'
  if (/sign in to confirm|not a bot|login required/i.test(line))
    return `${line.replace(/^ERROR:\s*/i, '')} — YouTube meminta verifikasi login. Pasang cookies lewat variabel YTDLP_COOKIES lalu coba lagi.`
  return line.replace(/^ERROR:\s*/i, '').slice(0, 400)
}

async function ensureSource(job: RenderJob): Promise<string> {
  await mkdir(SOURCE_DIR, { recursive: true })
  const target = path.join(SOURCE_DIR, `${job.videoId}.mp4`)
  const existing = Bun.file(target)
  if (await existing.exists()) return target

  const tempDir = path.join(SOURCE_DIR, `.tmp-${job.id}`)
  const url = `https://www.youtube.com/watch?v=${job.videoId}`
  // Prefer H.264 + AAC MP4: it is the most reliable combination and avoids
  // AV1 URLs that YouTube sometimes rejects with HTTP 403. The second
  // selector is a muxed fallback for videos without separate streams.
  const selectors = [
    `bv*[height<=${MAX_HEIGHT}][vcodec^=avc1][ext=mp4]+ba[ext=m4a]/b[height<=${MAX_HEIGHT}][vcodec^=avc1][ext=mp4]/bv*[height<=${MAX_HEIGHT}][ext=mp4]+ba[ext=m4a]/b[height<=${MAX_HEIGHT}]/b`,
    `b[height<=${MAX_HEIGHT}][ext=mp4]/b[height<=${MAX_HEIGHT}]/b`,
  ]
  let result: ProcResult | null = null
  for (const selector of selectors) {
    await rm(tempDir, { recursive: true, force: true })
    await mkdir(tempDir, { recursive: true })
    job.progress = 1
    result = await run(
      [
        ...YTDLP,
        '--no-playlist',
        '--no-warnings',
        '--newline',
        '-f',
        selector,
        '--merge-output-format',
        'mp4',
        ...(YTDLP_COOKIES ? ['--cookies', YTDLP_COOKIES] : []),
        '-o',
        path.join(tempDir, 'video.%(ext)s'),
        url,
      ],
      {
        onStdout: (line) => {
          const match = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line)
          if (match) {
            job.progress = Math.min(29, Math.max(1, Math.round(Number(match[1]) * 0.29)))
            void touch(job)
          }
        },
      },
    )
    if (result.code === 0) break
  }
  if (!result || result.code !== 0) {
    await rm(tempDir, { recursive: true, force: true })
    throw new Error(
      downloadErrorMessage(result?.stderr || result?.stdout || ''),
    )
  }
  let files: string[] = []
  try {
    files = await readdir(tempDir)
  } catch {
    files = []
  }
  const videoFile = files.find((name) => /^video\.mp4$/i.test(name))
  if (!videoFile) {
    await rm(tempDir, { recursive: true, force: true })
    throw new Error('yt-dlp selesai, tetapi berkas video tidak ditemukan.')
  }
  await rm(target, { force: true })
  await rename(path.join(tempDir, videoFile), target)
  await rm(tempDir, { recursive: true, force: true })
  return target
}

function centerTrack(info: SourceInfo, duration: number): TrackData {
  return {
    axis: info.width / info.height > TARGET_ASPECT ? 'x' : 'y',
    points: [
      [0, 0.5],
      [duration, 0.5],
    ],
    trackedBy: 'center',
  }
}

function buildOffsetExpr(
  points: [number, number][],
  dim: number,
  cropDim: number,
): string {
  const maxOffset = Math.max(0, dim - cropDim)
  const offset = (center: number) =>
    Math.min(maxOffset, Math.max(0, center * dim - cropDim / 2))
  const sorted = [...points].sort((a, b) => a[0] - b[0])
  const last = sorted[sorted.length - 1]!
  let expr = offset(last[1]).toFixed(1)
  for (let index = sorted.length - 2; index >= 0; index--) {
    const [t0, c0] = sorted[index]!
    const [t1, c1] = sorted[index + 1]!
    if (t1 - t0 <= 0.0001) continue
    const o0 = offset(c0)
    const o1 = offset(c1)
    const segment = `${o0.toFixed(1)}+(${(o1 - o0).toFixed(1)})*(t-${t0.toFixed(3)})/${(t1 - t0).toFixed(3)}`
    expr = `if(lt(t,${t1.toFixed(3)}),${segment},${expr})`
  }
  return expr
}

function buildFilter(track: TrackData, info: SourceInfo, assFile?: string): string {
  const axis: 'x' | 'y' = info.width / info.height > TARGET_ASPECT ? 'x' : 'y'
  const dense = track.points.filter(
    (point) =>
      Array.isArray(point) &&
      point.length === 2 &&
      Number.isFinite(point[0]) &&
      Number.isFinite(point[1]),
  ) as [number, number][]
  const points: [number, number][] =
    dense.length >= 2 ? dense : centerTrack(info, 1).points
  let cropW = info.width
  let cropH = info.height
  if (axis === 'x') {
    cropW = Math.min(even(info.width), even(Math.round(info.height * TARGET_ASPECT)))
  } else {
    cropH = Math.min(even(info.height), even(Math.round(info.width / TARGET_ASPECT)))
  }
  let crop: string
  if (axis === 'x') {
    const expr = buildOffsetExpr(points, info.width, cropW)
    crop = `crop=w=${cropW}:h=${cropH}:x='${expr}':y=0`
  } else {
    const expr = buildOffsetExpr(points, info.height, cropH)
    crop = `crop=w=${cropW}:h=${cropH}:x=0:y='${expr}'`
  }
  const burn = assFile ? `,ass=filename=${assFile}` : ''
  return `[0:v]${crop},scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${OUT_W}:${OUT_H},setsar=1${burn}[v]`
}

async function cleanupFiles(files: string[]): Promise<void> {
  await Promise.all(files.map((file) => rm(file, { force: true }).catch(() => undefined)))
}

async function renderClip(
  job: RenderJob,
  source: string,
  info: SourceInfo,
  hook: HookInput,
): Promise<void> {
  const clip = job.clips.find((item) => item.rank === hook.rank)
  if (!clip) return
  const jobDir = path.join(JOBS_DIR, job.id)
  await mkdir(jobDir, { recursive: true })
  const safeStart = Math.max(0, Math.min(hook.start, info.duration - 0.2))
  const safeEnd = Math.max(safeStart + 0.2, Math.min(hook.end, info.duration))
  const duration = safeEnd - safeStart
  const outPath = path.join(jobDir, `clip-${hook.rank}.mp4`)
  const tmpOut = path.join(jobDir, `clip-${hook.rank}.part`)
  const trackPath = path.join(jobDir, `clip-${hook.rank}.track.json`)
  const filterPath = path.join(jobDir, `clip-${hook.rank}.filter.txt`)
  const assName = `clip-${hook.rank}.ass`
  const assPath = path.join(jobDir, assName)

  clip.status = 'rendering'
  clip.phase = 'Melacak wajah'
  clip.progress = 2
  await touch(job, true)

  const tracking = await run(
    [
      PYTHON,
      TRACK_SCRIPT,
      '--input',
      source,
      '--start',
      safeStart.toFixed(3),
      '--end',
      safeEnd.toFixed(3),
      '--out',
      trackPath,
      '--model',
      MODEL_PATH,
      '--sample-fps',
      String(SAMPLE_FPS),
      '--key-fps',
      String(KEY_FPS),
    ],
    {
      onStdout: (line) => {
        const match = /^PROGRESS (\d+)/.exec(line.trim())
        if (match) {
          clip.progress = 2 + Number(match[1]) * 0.28
          void touch(job)
        }
      },
    },
  )
  let track: TrackData | null = null
  if (tracking.code === 0) {
    try {
      const parsed = JSON.parse(await readFile(trackPath, 'utf8')) as Partial<TrackData>
      if (Array.isArray(parsed.points) && parsed.points.length >= 2) {
        track = {
          axis: parsed.axis === 'y' ? 'y' : 'x',
          points: parsed.points,
          trackedBy:
            parsed.trackedBy === 'face' || parsed.trackedBy === 'motion'
              ? parsed.trackedBy
              : 'center',
        }
      }
    } catch {
      track = null
    }
  }
  if (!track) {
    if (tracking.code !== 0)
      console.error(
        `[track] ${job.videoId} #${hook.rank}: ${tracking.stderr.trim().slice(-600)}`,
      )
    track = centerTrack(info, duration)
  }

  clip.phase = 'Merender video 9:16'
  clip.progress = 32
  await touch(job, true)

  // Burn captions from the transcript into the clip. The ASS file lives next
  // to the clip and the ffmpeg filter refers to it by name (cwd = jobDir), so
  // Windows drive letters never need escaping inside the filter.
  const ass = buildAss(hook.captions, safeStart, duration)
  if (ass) await writeFile(assPath, ass, 'utf8')
  else await rm(assPath, { force: true })
  await writeFile(filterPath, buildFilter(track, info, ass ? assName : undefined), 'utf8')
  await rm(tmpOut, { force: true })
  let lastProgressPush = 0
  const ffmpeg = await run(
    [
      FFMPEG,
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostats',
      '-y',
      '-ss',
      safeStart.toFixed(3),
      '-i',
      source,
      '-t',
      duration.toFixed(3),
      '-/filter_complex',
      filterPath,
      '-map',
      '[v]',
      '-map',
      '0:a:0?',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      '-f',
      'mp4',
      tmpOut,
    ],
    {
      cwd: jobDir,
      onStdout: (line) => {
        const match = /^out_time_(?:us|ms)=(\d+)/.exec(line.trim())
        if (!match) return
        const microseconds = Number(match[1])
        const fraction = Math.min(1, microseconds / 1_000_000 / duration)
        clip.progress = Math.max(clip.progress, 32 + fraction * 67)
        const now = Date.now()
        if (now - lastProgressPush > 300) {
          lastProgressPush = now
          void touch(job)
        }
      },
    },
  )
  await cleanupFiles([trackPath, filterPath, assPath])
  if (ffmpeg.code !== 0) {
    await rm(tmpOut, { force: true })
    throw new Error(`ffmpeg gagal: ${lastLine(ffmpeg.stderr) || `kode keluar ${ffmpeg.code}`}`)
  }
  await rename(tmpOut, outPath)
  clip.status = 'done'
  clip.phase = 'Selesai'
  clip.progress = 100
  clip.file = `/jobs/${job.id}/clips/${hook.rank}`
  clip.width = OUT_W
  clip.height = OUT_H
  clip.duration = Math.round(duration * 10) / 10
  clip.trackedBy = track.trackedBy
  clip.error = undefined
  recomputeProgress(job)
  await touch(job, true)
}

async function processJob(job: RenderJob, hooks: HookInput[]): Promise<void> {
  try {
    job.status = 'downloading'
    job.phase = 'Mengunduh video sumber'
    job.progress = 1
    await touch(job, true)
    const source = await ensureSource(job)
    const info = await probeSource(source)
    job.source = { ...info, cached: true }

    const hooksByRank = new Map(hooks.map((hook) => [hook.rank, hook]))
    job.status = 'rendering'
    job.phase = 'Merender klip 9:16'
    job.progress = 30
    await touch(job, true)

    for (const clip of job.clips) {
      const hook = hooksByRank.get(clip.rank)
      if (!hook) continue
      try {
        await renderClip(job, source, info, hook)
      } catch (error) {
        clip.status = 'failed'
        clip.phase = 'Gagal'
        clip.error =
          error instanceof Error ? error.message : 'Klip gagal dirender.'
        clip.progress = 100
        await touch(job, true)
      }
      recomputeProgress(job)
      await touch(job, true)
    }

    const done = job.clips.filter((clip) => clip.status === 'done').length
    if (done > 0) {
      job.status = 'done'
      job.progress = 100
      job.completedAt = Date.now()
      job.phase =
        done === job.clips.length
          ? 'Selesai'
          : `Selesai, ${job.clips.length - done} klip gagal`
      job.error = undefined
    } else {
      job.status = 'failed'
      job.phase = 'Gagal'
      job.progress = 100
      job.error =
        job.clips.find((clip) => clip.error)?.error ||
        'Semua klip gagal dirender.'
      job.completedAt = Date.now()
    }
  } catch (error) {
    job.status = 'failed'
    job.phase = 'Gagal'
    job.progress = 100
    job.error = error instanceof Error ? error.message : 'Render gagal.'
    job.completedAt = Date.now()
    for (const clip of job.clips) {
      if (clip.status !== 'done') {
        clip.status = 'failed'
        clip.phase = 'Gagal'
        clip.error = clip.error || job.error
      }
    }
  }
  await touch(job, true)
}

function parseRequest(body: unknown): JobRequest | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const record = body as Record<string, unknown>
  if (
    typeof record.analysisId !== 'string' ||
    !record.analysisId.trim() ||
    record.analysisId.length > 100
  )
    return null
  if (typeof record.videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(record.videoId))
    return null
  if (!Array.isArray(record.hooks) || record.hooks.length < 1 || record.hooks.length > 24)
    return null
  const hooks: HookInput[] = []
  for (const raw of record.hooks) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const hook = raw as Record<string, unknown>
    const rank = Number(hook.rank)
    const start = Number(hook.start)
    const end = Number(hook.end)
    const title = typeof hook.title === 'string' ? hook.title.slice(0, 300) : ''
    const captions: CaptionCue[] = []
    if (hook.captions !== undefined) {
      if (!Array.isArray(hook.captions) || hook.captions.length > 600) return null
      for (const rawCue of hook.captions) {
        if (!rawCue || typeof rawCue !== 'object' || Array.isArray(rawCue)) return null
        const cue = rawCue as Record<string, unknown>
        const cueStart = Number(cue.start)
        const cueEnd = Number(cue.end)
        const text = typeof cue.text === 'string' ? cue.text.trim().slice(0, 500) : ''
        if (!Number.isFinite(cueStart) || !Number.isFinite(cueEnd) || cueEnd <= cueStart) continue
        if (!text) continue
        captions.push({ start: cueStart, end: cueEnd, text })
      }
    }
    if (
      !Number.isInteger(rank) ||
      rank < 1 ||
      rank > 100 ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end <= start ||
      end - start > 300
    )
      return null
    hooks.push({ rank, start, end, title, captions })
  }
  return { analysisId: record.analysisId.trim(), videoId: record.videoId, hooks }
}

function latestJobFor(analysisId: string): RenderJob | null {
  let latest: RenderJob | null = null
  for (const job of jobs.values()) {
    if (job.analysisId !== analysisId) continue
    if (!latest || job.createdAt > latest.createdAt) latest = job
  }
  return latest
}

async function serveClipFile(request: Request, job: RenderJob, rank: number): Promise<Response> {
  const clip = job.clips.find((item) => item.rank === rank)
  if (!clip || clip.status !== 'done') return json({ error: 'Klip tidak ditemukan.' }, 404)
  const filePath = path.join(JOBS_DIR, job.id, `clip-${rank}.mp4`)
  const file = Bun.file(filePath)
  if (!(await file.exists())) return json({ error: 'Berkas klip tidak ditemukan.' }, 404)
  const size = file.size
  const headers: Record<string, string> = {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `inline; filename="klip-${rank}-${job.videoId}.mp4"`,
  }
  const range = request.headers.get('range')
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
    if (match) {
      const start = match[1] ? Number(match[1]) : 0
      const end = match[2]
        ? Math.min(size - 1, Number(match[2]))
        : size - 1
      if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < size) {
        return new Response(file.slice(start, end + 1), {
          status: 206,
          headers: {
            ...headers,
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${size}`,
          },
        })
      }
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${size}` },
      })
    }
  }
  return new Response(file, {
    headers: { ...headers, 'Content-Length': String(size) },
  })
}

async function boot(): Promise<void> {
  await mkdir(SOURCE_DIR, { recursive: true })
  await mkdir(JOBS_DIR, { recursive: true })
  let names: string[] = []
  try {
    names = await readdir(JOBS_DIR)
  } catch {
    names = []
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const job = JSON.parse(await readFile(path.join(JOBS_DIR, name), 'utf8')) as RenderJob
      if (!job || typeof job.id !== 'string' || !Array.isArray(job.clips)) continue
      if (['queued', 'downloading', 'rendering'].includes(job.status)) {
        job.status = 'failed'
        job.phase = 'Gagal'
        job.progress = 100
        job.error = 'Layanan render dimulai ulang saat proses berjalan. Silakan render ulang.'
        job.updatedAt = Date.now()
        for (const clip of job.clips) {
          if (clip.status !== 'done') {
            clip.status = 'failed'
            clip.phase = 'Gagal'
            clip.error = clip.error || 'Layanan render dimulai ulang.'
          }
        }
        await writeJobFile(job)
      }
      jobs.set(job.id, job)
    } catch {
      // Ignore unreadable job files.
    }
  }
}

await boot()

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  async fetch(request) {
    const url = new URL(request.url)
    const pathname = url.pathname
    try {
      if (request.method === 'GET' && pathname === '/health') {
        const [ffmpeg, ytdlp, tracker] = await Promise.all([
          run([FFMPEG, '-version']),
          run([...YTDLP, '--version']),
          run([PYTHON, '-c', 'import cv2; print(cv2.__version__)']),
        ])
        return json({
          ok: ffmpeg.code === 0 && ytdlp.code === 0 && tracker.code === 0,
          ffmpeg: ffmpeg.code === 0,
          ytDlp: ytdlp.code === 0,
          opencv: tracker.code === 0,
          trackerScript: TRACK_SCRIPT,
          dataDir: DATA_DIR,
        })
      }

      if (request.method === 'POST' && pathname === '/jobs') {
        const parsed = parseRequest(await request.json().catch(() => null))
        if (!parsed) return json({ error: 'Permintaan render tidak valid.' }, 400)
        const active = [...jobs.values()].find(
          (job) =>
            job.analysisId === parsed.analysisId &&
            ['queued', 'downloading', 'rendering'].includes(job.status),
        )
        if (active) return json({ job: active }, 200)

        const now = Date.now()
        const job: RenderJob = {
          id: crypto.randomUUID(),
          analysisId: parsed.analysisId,
          videoId: parsed.videoId,
          status: 'queued',
          phase: 'Menunggu giliran',
          progress: 0,
          clips: parsed.hooks.map(
            (hook): RenderedClip => ({
              rank: hook.rank,
              title: hook.title,
              start: hook.start,
              end: hook.end,
              status: 'queued',
              phase: 'Menunggu giliran',
              progress: 0,
            }),
          ),
          createdAt: now,
          updatedAt: now,
        }
        jobs.set(job.id, job)
        await writeJobFile(job)
        queue = queue
          .then(() => processJob(job, parsed.hooks))
          .catch((error) => console.error(`[job] ${job.id}: ${String(error)}`))
        return json({ job }, 202)
      }

      if (request.method === 'GET' && pathname === '/jobs/latest') {
        const analysisId = url.searchParams.get('analysisId') || ''
        return json({ job: latestJobFor(analysisId) })
      }

      const clipMatch = /^\/jobs\/([^/]+)\/clips\/(\d+)$/.exec(pathname)
      if (request.method === 'GET' && clipMatch) {
        const job = jobs.get(decodeURIComponent(clipMatch[1]!))
        if (!job) return json({ error: 'Job tidak ditemukan.' }, 404)
        return await serveClipFile(request, job, Number(clipMatch[2]))
      }

      const jobMatch = /^\/jobs\/([^/]+)$/.exec(pathname)
      if (request.method === 'GET' && jobMatch) {
        const job = jobs.get(decodeURIComponent(jobMatch[1]!))
        return job ? json({ job }) : json({ error: 'Job tidak ditemukan.' }, 404)
      }

      return json({ error: 'Endpoint tidak ditemukan.' }, 404)
    } catch (error) {
      console.error(`[server] ${String(error)}`)
      return json({ error: 'Terjadi kesalahan di layanan render.' }, 500)
    }
  },
})

console.log(`Klipin render service listening on http://${HOST}:${server.port}`)
console.log(`Data folder: ${DATA_DIR}`)
console.log(`Tracker: ${TRACK_SCRIPT} (python: ${PYTHON}, ffmpeg: ${FFMPEG}, yt-dlp: ${YTDLP.join(' ')})`)
