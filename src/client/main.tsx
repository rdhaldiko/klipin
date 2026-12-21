import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SAMPLE_VIDEO_URL } from '../shared/sample'
import type {
  Analysis,
  AnalysisSource,
  AnalysisSummary,
  Hook,
  RenderedClip,
  RenderJob,
  Session,
  TrackedBy,
  TranscriptSegment,
  VideoInfo,
} from '../shared/types'
import './style.css'

class ApiError extends Error {
  code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.code = code
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = (await response.json().catch(() => {
    throw new Error('Server tidak bisa dihubungi. Silakan coba lagi.')
  })) as T & { error?: string; code?: string }
  if (!response.ok)
    throw new ApiError(
      body.error || 'Permintaan gagal. Silakan coba lagi.',
      body.code,
    )
  return body
}

const pad = (value: number) => String(value).padStart(2, '0')

/** 12:05 or 1:02:05 */
function fmtTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(rest)}`
    : `${minutes}:${pad(rest)}`
}

function srtTime(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000))
  const hours = Math.floor(totalMs / 3_600_000)
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000)
  const secs = Math.floor((totalMs % 60_000) / 1000)
  const ms = totalMs % 1000
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)},${String(ms).padStart(3, '0')}`
}

function buildSrt(
  segments: TranscriptSegment[],
  start: number,
  end: number,
): string {
  return (
    segments
      .filter((segment) => segment.end > start && segment.start < end)
      .map((segment, index) => {
        const from = Math.max(segment.start, start)
        const to = Math.min(segment.end, end)
        return `${index + 1}\n${srtTime(from)} --> ${srtTime(to)}\n${segment.text}\n`
      })
      .join('\n') || '1\n00:00:00,000 --> 00:00:01,000\n(Tidak ada teks)\n'
  )
}

function downloadText(name: string, content: string, type: string) {
  const blobUrl = URL.createObjectURL(new Blob([content], { type }))
  const link = document.createElement('a')
  link.href = blobUrl
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(blobUrl)
}

function toSummary(analysis: Analysis): AnalysisSummary {
  return {
    id: analysis.id,
    video: {
      id: analysis.video.id,
      title: analysis.video.title,
      author: analysis.video.author,
      thumbnail: analysis.video.thumbnail,
      duration: analysis.video.duration,
    },
    source: analysis.source,
    hookCount: analysis.hooks.length,
    topScore: analysis.hooks[0]?.score ?? 0,
    createdAt: analysis.createdAt,
  }
}

const SOURCE_LABEL: Record<AnalysisSource, string> = {
  youtube: 'Transcript YouTube',
  sample: 'Contoh podcast bawaan',
  pasted: 'Transcript tempelan',
}

function scoreClass(score: number): string {
  if (score >= 60) return 'high'
  if (score >= 45) return 'mid'
  return 'low'
}

function ScoreBadge({ score }: { score: number }) {
  return (
    <div
      className={`score ${scoreClass(score)}`}
      aria-label={`Skor interest ${score} dari 100`}
    >
      <div className="score-number">
        <strong>{score}</strong>
        <span>/100</span>
      </div>
      <div className="score-bar" aria-hidden="true">
        <i style={{ width: `${Math.max(4, Math.min(100, score))}%` }} />
      </div>
      <span className="score-caption">Skor interest</span>
    </div>
  )
}

function Thumb({
  video,
  className,
  alt,
}: {
  video: Pick<VideoInfo, 'id' | 'title'>
  className?: string
  alt?: string
}) {
  const [failed, setFailed] = useState(false)
  if (failed)
    return (
      <div className={`${className ?? ''} thumb-fallback`} aria-hidden="true">
        ▶
      </div>
    )
  return (
    <img
      className={className}
      src={`https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`}
      alt={alt ?? `Thumbnail ${video.title}`}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  )
}

const TRACK_LABEL: Record<TrackedBy, string> = {
  face: 'Kamera mengikuti wajah',
  motion: 'Kamera mengikuti objek bergerak',
  center: 'Kamera di tengah',
}

function ClipCard({
  hook,
  video,
  transcript,
  rendered,
  onError,
}: {
  hook: Hook
  video: VideoInfo
  transcript: TranscriptSegment[]
  rendered?: RenderedClip
  onError: (message: string) => void
}) {
  const [playing, setPlaying] = useState(false)
  const [showSignals, setShowSignals] = useState(false)
  const [copied, setCopied] = useState(false)
  const frameRef = useRef<HTMLDivElement>(null)

  const start = Math.floor(hook.start)
  const end = Math.ceil(hook.end)
  const isRenderDone =
    rendered?.status === 'done' && typeof rendered.file === 'string'
  const isRenderRunning =
    rendered?.status === 'rendering' || rendered?.status === 'queued'
  const embedUrl = `https://www.youtube-nocookie.com/embed/${video.id}?start=${start}&end=${end}&autoplay=1&rel=0&modestbranding=1`
  const watchUrl = `https://www.youtube.com/watch?v=${video.id}&t=${start}s`

  async function copyScript() {
    const text = `"${hook.quote}"\n\nHook #${hook.rank} · skor interest ${hook.score}/100\nClip: ${fmtTime(hook.start)} – ${fmtTime(hook.end)} (${Math.round(hook.duration)} dtk)\n${watchUrl}`
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      onError('Gagal menyalin. Browser menolak akses clipboard.')
    }
  }

  function playClip() {
    setPlaying(true)
    window.setTimeout(() => {
      frameRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }, 60)
  }

  return (
    <article className={`clip-card ${hook.rank === 1 ? 'featured' : ''}`}>
      <div className="clip-top">
        <span className="rank-badge">Hook #{hook.rank}</span>
        <ScoreBadge score={hook.score} />
      </div>

      <div className="clip-player" ref={frameRef}>
        {isRenderDone ? (
          <div className="clip-rendered">
            <video
              className="clip-rendered-video"
              controls
              playsInline
              preload="metadata"
              src={rendered.file}
            />
            <span className="clip-portrait-tag">
              9:16 · {rendered.width ?? 1080}×{rendered.height ?? 1920}
            </span>
          </div>
        ) : rendered && isRenderRunning ? (
          <div className="clip-rendering" role="status">
            <span className="spinner" aria-hidden="true" />
            <div className="clip-rendering-info">
              <strong>{rendered.phase || 'Menunggu giliran'}</strong>
              <span>
                Klip{' '}
                {Math.max(0, Math.min(100, Math.round(rendered.progress)))}%
              </span>
            </div>
            <div className="progress-track" aria-hidden="true">
              <i
                style={{
                  width: `${Math.max(2, Math.min(100, rendered.progress))}%`,
                }}
              />
            </div>
          </div>
        ) : playing ? (
          <div className="clip-frame">
            <iframe
              src={embedUrl}
              title={`Klip ${hook.rank}: ${hook.title}`}
              allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
              allowFullScreen
            />
          </div>
        ) : (
          <>
            <button
              type="button"
              className="clip-thumb"
              onClick={playClip}
              aria-label={`Putar klip ${hook.rank} dari ${fmtTime(hook.start)} sampai ${fmtTime(hook.end)}`}
            >
              <Thumb video={video} className="clip-thumb-img" alt="" />
              <span className="clip-play" aria-hidden="true">
                ▶
              </span>
              <span className="clip-range">
                Putar klip · {fmtTime(hook.start)} – {fmtTime(hook.end)} ·{' '}
                {Math.round(hook.duration)} dtk
              </span>
            </button>
            {rendered?.status === 'failed' && (
              <p className="clip-render-error">
                Render 9:16 gagal:{' '}
                {rendered.error || 'kesalahan tidak diketahui.'}
              </p>
            )}
          </>
        )}
      </div>

      <div className="clip-body">
        {isRenderDone && (
          <span className="render-meta">
            Video 9:16 siap · {TRACK_LABEL[rendered.trackedBy ?? 'center']}
          </span>
        )}
        <h3>{hook.title}</h3>
        <blockquote>“{hook.quote}”</blockquote>

        {hook.keywords.length > 0 && (
          <ul className="chips" aria-label="Kata kunci">
            {hook.keywords.map((keyword) => (
              <li key={keyword}>{keyword}</li>
            ))}
          </ul>
        )}

        <div className="signals">
          <button
            type="button"
            className="text-btn"
            aria-expanded={showSignals}
            onClick={() => setShowSignals((value) => !value)}
          >
            {showSignals ? 'Sembunyikan rincian skor' : 'Lihat rincian skor'}
            <span aria-hidden="true">{showSignals ? ' ▴' : ' ▾'}</span>
          </button>
          {showSignals && (
            <ul className="signals-list">
              {hook.signals.map((signal, index) => (
                <li key={`${signal.label}-${index}`}>
                  <span>{signal.label}</span>
                  <b className={signal.points < 0 ? 'minus' : ''}>
                    {signal.points > 0 ? '+' : ''}
                    {signal.points}
                  </b>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="clip-actions">
          {isRenderDone && (
            <a
              className="btn-download"
              href={rendered.file}
              download={`klip-${hook.rank}-${video.id}.mp4`}
            >
              Unduh .mp4 (9:16)
            </a>
          )}
          <button type="button" onClick={() => void copyScript()}>
            {copied ? 'Tersalin ✓' : 'Salin naskah'}
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={() =>
              downloadText(
                `clip-${hook.rank}-${video.id}-${start}s.srt`,
                buildSrt(transcript, hook.start, hook.end),
                'application/x-subrip',
              )
            }
          >
            Unduh .srt
          </button>
          <a
            className="btn-ghost link-btn"
            href={watchUrl}
            target="_blank"
            rel="noreferrer"
          >
            Buka di YouTube ↗
          </a>
        </div>
      </div>
    </article>
  )
}

function HistoryList({
  items,
  busy,
  onOpen,
  onRemove,
}: {
  items: AnalysisSummary[]
  busy: boolean
  onOpen: (id: string) => void
  onRemove: (id: string) => void
}) {
  if (!items.length)
    return (
      <p className="empty-history">
        Belum ada riwayat. Analisis video pertamamu akan tersimpan di sini.
      </p>
    )
  return (
    <ul className="history-list">
      {items.map((item) => (
        <li key={item.id} className="history-item">
          <button
            type="button"
            className="history-open"
            disabled={busy}
            onClick={() => onOpen(item.id)}
          >
            <Thumb video={item.video} className="history-thumb" alt="" />
            <span className="history-info">
              <strong>{item.video.title}</strong>
              <span>
                {item.video.author} · {fmtTime(item.video.duration)} ·{' '}
                {item.hookCount} hook · skor tertinggi {item.topScore}
              </span>
            </span>
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={`Hapus analisis ${item.video.title}`}
            disabled={busy}
            onClick={() => onRemove(item.id)}
          >
            ✕
          </button>
        </li>
      ))}
    </ul>
  )
}

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [analyses, setAnalyses] = useState<AnalysisSummary[]>([])
  const [active, setActive] = useState<Analysis | null>(null)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState<'' | 'analyze' | 'open' | 'delete'>('')
  const [error, setError] = useState('')
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const [onlyHooks, setOnlyHooks] = useState(false)
  const [renderJob, setRenderJob] = useState<RenderJob | null>(null)
  const [renderError, setRenderError] = useState('')
  const [renderBusy, setRenderBusy] = useState(false)
  const renderActive =
    renderJob?.status === 'queued' ||
    renderJob?.status === 'downloading' ||
    renderJob?.status === 'rendering'

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const current = await request<Session>('/api/session')
        if (!live) return
        setSession(current)
        if (current.user && current.database) {
          const result = await request<{ analyses: AnalysisSummary[] }>(
            '/api/analyses',
          )
          if (live) setAnalyses(result.analyses)
        }
      } catch (e) {
        if (live)
          setError(
            e instanceof Error ? e.message : 'Gagal memuat aplikasi.',
          )
      } finally {
        if (live) setLoaded(true)
      }
    })()
    return () => {
      live = false
    }
  }, [])

  const enabled = Boolean(loaded && session?.user && session.database)

  // Load the latest 9:16 render for the open analysis, and poll while it runs.
  useEffect(() => {
    if (!active) return
    const analysisId = active.id
    let live = true
    setRenderJob(null)
    setRenderError('')
    void (async () => {
      try {
        const result = await request<{ job: RenderJob | null }>(
          `/api/analyses/${analysisId}/render`,
        )
        if (live && result.job) setRenderJob(result.job)
      } catch {
        // The local render service is optional; errors show up on demand.
      }
    })()
    return () => {
      live = false
    }
  }, [active?.id])

  useEffect(() => {
    if (!active || !renderActive) return
    const analysisId = active.id
    let live = true
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const result = await request<{ job: RenderJob | null }>(
            `/api/analyses/${analysisId}/render`,
          )
          if (live && result.job) setRenderJob(result.job)
        } catch {
          // Keep the last known state and try again on the next tick.
        }
      })()
    }, 1500)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [active?.id, renderActive])

  async function startRender() {
    if (!active || renderBusy || renderActive) return
    setRenderBusy(true)
    setRenderError('')
    try {
      const result = await request<{ job: RenderJob }>(
        `/api/analyses/${active.id}/render`,
        { method: 'POST' },
      )
      setRenderJob(result.job)
    } catch (e) {
      setRenderError(
        e instanceof Error ? e.message : 'Gagal memulai render klip.',
      )
    } finally {
      setRenderBusy(false)
    }
  }

  async function analyze(urlOverride?: string, transcript?: string) {
    const target = (urlOverride ?? url).trim()
    if (!target) {
      setError('Masukkan URL video YouTube dulu.')
      return
    }
    if (transcript !== undefined && !transcript.trim()) {
      setError('Tempel transcript terlebih dahulu.')
      return
    }
    if (!enabled || busy) return
    setBusy('analyze')
    setError('')
    try {
      const result = await request<{ analysis: Analysis }>('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: target,
          ...(transcript !== undefined ? { transcript } : {}),
        }),
      })
      const analysis = result.analysis
      setActive(analysis)
      setRenderJob(null)
      setRenderError('')
      setShowHistory(false)
      setOnlyHooks(false)
      setPasteOpen(false)
      setPasteText('')
      setAnalyses((previous) =>
        [toSummary(analysis), ...previous.filter((x) => x.id !== analysis.id)].slice(
          0,
          30,
        ),
      )
      window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (e) {
      const apiError = e instanceof ApiError ? e : null
      setError(e instanceof Error ? e.message : 'Analisis gagal.')
      if (
        !transcript &&
        (apiError?.code === 'NO_TRANSCRIPT' ||
          apiError?.code === 'FETCH_FAILED')
      )
        setPasteOpen(true)
    } finally {
      setBusy('')
    }
  }

  async function openAnalysis(id: string) {
    if (busy) return
    setBusy('open')
    setError('')
    try {
      const result = await request<{ analysis: Analysis }>(
        `/api/analyses/${id}`,
      )
      setActive(result.analysis)
      setRenderJob(null)
      setRenderError('')
      setShowHistory(false)
      setOnlyHooks(false)
      window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal membuka analisis.')
    } finally {
      setBusy('')
    }
  }

  async function removeAnalysis(id: string) {
    if (busy) return
    setBusy('delete')
    setError('')
    try {
      await request(`/api/analyses/${id}`, { method: 'DELETE' })
      setAnalyses((previous) => previous.filter((item) => item.id !== id))
      if (active?.id === id) setActive(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal menghapus analisis.')
    } finally {
      setBusy('')
    }
  }

  function trySample() {
    setUrl(SAMPLE_VIDEO_URL)
    void analyze(SAMPLE_VIDEO_URL)
  }

  function backToStart() {
    setActive(null)
    setRenderJob(null)
    setRenderError('')
    setShowHistory(false)
    setError('')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const hookBySegment = useMemo(() => {
    const map = new Map<number, Hook>()
    if (!active) return map
    active.transcript.forEach((segment, index) => {
      const middle = (segment.start + segment.end) / 2
      const hook = active.hooks.find(
        (item) => middle >= item.start && middle < item.end,
      )
      if (hook) map.set(index, hook)
    })
    return map
  }, [active])

  const hookSegmentCount = hookBySegment.size

  const jobForActive =
    renderJob && active && renderJob.analysisId === active.id
      ? renderJob
      : null
  const renderByRank = useMemo(() => {
    const map = new Map<number, RenderedClip>()
    if (!jobForActive) return map
    for (const clip of jobForActive.clips) map.set(clip.rank, clip)
    return map
  }, [jobForActive])
  const renderedDone = jobForActive
    ? jobForActive.clips.filter((clip) => clip.status === 'done').length
    : 0

  return (
    <main>
      <header className="topbar">
        <button type="button" className="brand" onClick={backToStart}>
          <span className="brand-mark" aria-hidden="true">
            ▶
          </span>
          <span className="brand-name">Klipin</span>
          <span className="brand-sub">YouTube Clipper</span>
        </button>
        <div className="account">
          {session?.mode === 'local' ? (
            <span className="badge">Pratinjau lokal</span>
          ) : session?.user ? (
            <>
              <span className="account-name">
                {session.user.name || session.user.email || 'Sudah masuk'}
              </span>
              <form method="post" action="/auth/freebuff/signout">
                <button className="btn-ghost small">Keluar</button>
              </form>
            </>
          ) : session?.mode === 'freebuff' ? (
            <a
              className="btn-primary small"
              href="/auth/freebuff/signin?returnTo=%2F"
            >
              Masuk dengan Freebuff
            </a>
          ) : null}
        </div>
      </header>

      {!loaded ? (
        <p className="loading">Memuat…</p>
      ) : (
        <>
          {session?.mode === 'local' && (
            <p className="notice">
              Ini pratinjau lokal. Saat dipublikasikan, analisis tersimpan di
              akun Freebuff-mu.
            </p>
          )}
          {session && !enabled && (
            <p className="notice">
              {session.mode === 'setup' || !session.database
                ? 'Aplikasi ini belum selesai disiapkan. Silakan coba lagi nanti.'
                : 'Masuk dengan Freebuff untuk mulai membuat klip.'}
            </p>
          )}

          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}

          {!active ? (
            <>
              <section className="hero">
                <span className="eyebrow">Hook · Skor interest · Klip</span>
                <h1>
                  Satu podcast.
                  <br />
                  Banyak klip.
                </h1>
                <p className="hero-lead">
                  Tempel URL video YouTube. Klipin mengambil transcript beserta
                  timeline-nya, mencari hook paling menarik dengan skor
                  interest, lalu menjadikan tiap hook satu klip.
                </p>
                <form
                  className="analyze-form"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void analyze()
                  }}
                >
                  <label className="sr-only" htmlFor="video-url">
                    URL video YouTube
                  </label>
                  <input
                    id="video-url"
                    type="text"
                    inputMode="url"
                    autoComplete="off"
                    placeholder="https://www.youtube.com/watch?v=..."
                    value={url}
                    disabled={!enabled || busy !== ''}
                    onChange={(event) => setUrl(event.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn-primary"
                    disabled={!enabled || busy !== '' || !url.trim()}
                  >
                    {busy === 'analyze' && !pasteText ? 'Menganalisis…' : 'Analisis video'}
                  </button>
                </form>
                <div className="hero-links">
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={!enabled || busy !== ''}
                    onClick={trySample}
                  >
                    ✦ Coba contoh podcast
                  </button>
                  <button
                    type="button"
                    className="text-btn"
                    onClick={() => setPasteOpen((value) => !value)}
                  >
                    {pasteOpen
                      ? 'Tutup transcript manual'
                      : 'Transcript tidak terambil? Tempel manual'}
                  </button>
                </div>

                {busy === 'analyze' && (
                  <div className="progress" role="status">
                    <span className="spinner" aria-hidden="true" />
                    <span>
                      Mengambil transcript, mencari hook, dan menyusun klip…
                      Video panjang bisa memakan waktu belasan detik.
                    </span>
                  </div>
                )}

                {pasteOpen && (
                  <form
                    className="paste-panel"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void analyze(url, pasteText)
                    }}
                  >
                    <label htmlFor="paste-transcript">
                      Tempel transcript dengan timestamp (format SRT, WebVTT,
                      atau baris seperti <code>[00:12] teks</code>). Teks tanpa
                      timestamp juga bisa: waktunya diperkirakan otomatis.
                    </label>
                    <textarea
                      id="paste-transcript"
                      value={pasteText}
                      disabled={busy !== ''}
                      onChange={(event) => setPasteText(event.target.value)}
                      placeholder={
                        '00:00:12.000 --> 00:00:18.000\nKenapa kebanyakan orang gagal membangun kebiasaan?\n'
                      }
                    />
                    <div className="paste-actions">
                      <span>{pasteText.length.toLocaleString('id-ID')} karakter</span>
                      <button
                        type="submit"
                        className="btn-primary"
                        disabled={
                          !enabled || busy !== '' || !pasteText.trim() || !url.trim()
                        }
                      >
                        {busy === 'analyze' ? 'Menganalisis…' : 'Analisis transcript'}
                      </button>
                    </div>
                  </form>
                )}
              </section>

              <section className="history">
                <div className="section-heading">
                  <h2>Riwayat analisis</h2>
                  <span>{analyses.length}</span>
                </div>
                <HistoryList
                  items={analyses}
                  busy={busy !== ''}
                  onOpen={(id) => void openAnalysis(id)}
                  onRemove={(id) => void removeAnalysis(id)}
                />
              </section>
            </>
          ) : (
            <div className="results">
              <div className="result-bar">
                <button type="button" className="btn-ghost" onClick={backToStart}>
                  ← Video lain
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  aria-expanded={showHistory}
                  onClick={() => setShowHistory((value) => !value)}
                >
                  Riwayat ({analyses.length}) {showHistory ? '▴' : '▾'}
                </button>
              </div>

              {showHistory && (
                <section className="history inline-history">
                  <HistoryList
                    items={analyses}
                    busy={busy !== ''}
                    onOpen={(id) => void openAnalysis(id)}
                    onRemove={(id) => void removeAnalysis(id)}
                  />
                </section>
              )}

              <section className="video-card">
                <Thumb video={active.video} className="video-thumb" />
                <div className="video-info">
                  <span className="source-badge">
                    {SOURCE_LABEL[active.source]}
                  </span>
                  <h1>{active.video.title}</h1>
                  <p className="video-author">
                    {active.video.author} · {fmtTime(active.video.duration)} ·{' '}
                    {active.transcript.length} segmen transcript
                  </p>
                  <dl className="stats">
                    <div>
                      <dt>{active.hooks.length}</dt>
                      <dd>hook ditemukan</dd>
                    </div>
                    <div>
                      <dt>{active.hooks.length}</dt>
                      <dd>klip dibuat</dd>
                    </div>
                    <div>
                      <dt>{active.hooks[0]?.score ?? 0}</dt>
                      <dd>skor tertinggi</dd>
                    </div>
                    <div>
                      <dt>{fmtTime(active.video.duration)}</dt>
                      <dd>durasi video</dd>
                    </div>
                  </dl>
                </div>
              </section>

              <section className="clips-section">
                <div className="section-heading">
                  <div>
                    <h2>
                      Hook &amp; klip{' '}
                      <span className="count-pill">{active.hooks.length}</span>
                    </h2>
                    <p className="section-sub">
                      Diurutkan dari skor interest tertinggi. Satu hook menjadi
                      satu klip. Buat versi 9:16 (MP4) di bawah, atau putar
                      segmen YouTube aslinya.
                    </p>
                  </div>
                </div>

                <div className="render-bar">
                  <div className="render-info">
                    <strong>Klip video 9:16 (MP4)</strong>
                    <span>
                      Video diunduh dengan yt-dlp, dipotong dengan ffmpeg, lalu
                      dibingkai 9:16 mengikuti wajah atau objek utama.
                    </span>
                  </div>
                  <div className="render-control">
                    {jobForActive && (
                      <span className="render-status">
                        {jobForActive.phase}
                        {renderActive
                          ? ` · ${Math.round(jobForActive.progress)}%`
                          : ''}
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={renderBusy || renderActive}
                      onClick={() => void startRender()}
                    >
                      {renderBusy
                        ? 'Memulai…'
                        : renderActive
                          ? 'Merender…'
                          : jobForActive?.status === 'done'
                            ? 'Render ulang 9:16'
                            : 'Buat semua klip 9:16'}
                    </button>
                  </div>
                  {jobForActive && renderActive && (
                    <div
                      className="progress-track render-bar-track"
                      aria-hidden="true"
                    >
                      <i
                        style={{
                          width: `${Math.max(2, Math.min(100, jobForActive.progress))}%`,
                        }}
                      />
                    </div>
                  )}
                  {jobForActive?.status === 'done' && (
                    <p className="render-summary">
                      {renderedDone} dari {jobForActive.clips.length} klip 9:16
                      siap. Putar atau unduh lewat kartu klip di bawah.
                    </p>
                  )}
                  {jobForActive?.status === 'failed' && jobForActive.error && (
                    <p className="render-summary render-failed">
                      Render gagal: {jobForActive.error}
                    </p>
                  )}
                </div>
                {renderError && (
                  <p role="alert" className="error render-error">
                    {renderError}
                  </p>
                )}

                <div className="clip-grid">
                  {active.hooks.map((hook) => (
                    <ClipCard
                      key={hook.rank}
                      hook={hook}
                      video={active.video}
                      transcript={active.transcript}
                      rendered={renderByRank.get(hook.rank)}
                      onError={setError}
                    />
                  ))}
                </div>
              </section>

              <section className="transcript-section">
                <div className="section-heading">
                  <div>
                    <h2>Transcript &amp; timeline</h2>
                    <p className="section-sub">
                      {hookSegmentCount} dari {active.transcript.length} segmen
                      berada di dalam klip hook.
                    </p>
                  </div>
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={onlyHooks}
                      onChange={(event) => setOnlyHooks(event.target.checked)}
                    />
                    <span>Hanya bagian hook</span>
                  </label>
                </div>
                <ol className="timeline">
                  {active.transcript.map((segment, index) => {
                    const hook = hookBySegment.get(index)
                    if (onlyHooks && !hook) return null
                    return (
                      <li
                        key={`${segment.start}-${index}`}
                        className={hook ? 'in-hook' : ''}
                      >
                        <span className="ts">{fmtTime(segment.start)}</span>
                        <p>{segment.text}</p>
                        {hook && (
                          <span
                            className={`hook-tag ${scoreClass(hook.score)}`}
                            title={`Hook ini menjadi klip ${fmtTime(hook.start)} – ${fmtTime(hook.end)}`}
                          >
                            Hook #{hook.rank} · {hook.score}
                          </span>
                        )}
                      </li>
                    )
                  })}
                </ol>
              </section>
            </div>
          )}
        </>
      )}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
