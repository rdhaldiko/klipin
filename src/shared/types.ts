export type Session = {
  user: { sub: string; name?: string; email?: string } | null
  mode: 'local' | 'freebuff' | 'setup'
  database: boolean
}

export type TranscriptSegment = {
  /** Start time in seconds. */
  start: number
  /** End time in seconds. */
  end: number
  text: string
}

export type VideoInfo = {
  id: string
  url: string
  title: string
  author: string
  thumbnail: string
  /** Duration in seconds. */
  duration: number
}

export type HookSignal = {
  label: string
  points: number
}

export type Hook = {
  /** 1 = highest interest score. */
  rank: number
  title: string
  quote: string
  /** Clip start in seconds. */
  start: number
  /** Clip end in seconds. */
  end: number
  duration: number
  /** Interest score, 0 to 100. */
  score: number
  signals: HookSignal[]
  keywords: string[]
}

export type AnalysisSource = 'youtube' | 'sample' | 'pasted'

export type Analysis = {
  id: string
  video: VideoInfo
  source: AnalysisSource
  transcript: TranscriptSegment[]
  /** One hook = one clip. Sorted by score, highest first. */
  hooks: Hook[]
  createdAt: number
}

export type AnalysisSummary = {
  id: string
  video: Pick<VideoInfo, 'id' | 'title' | 'author' | 'thumbnail' | 'duration'>
  source: AnalysisSource
  hookCount: number
  topScore: number
  createdAt: number
}

export type RenderStatus =
  | 'queued'
  | 'downloading'
  | 'rendering'
  | 'done'
  | 'failed'

export type TrackedBy = 'face' | 'motion' | 'center'

export type RenderedClip = {
  rank: number
  title: string
  start: number
  end: number
  status: 'queued' | 'rendering' | 'done' | 'failed'
  /** What the clip is doing right now, in Indonesian. */
  phase: string
  /** Progress of this clip, 0 to 100. */
  progress: number
  /** Same-origin URL of the MP4 when the clip is done. */
  file?: string
  width?: number
  height?: number
  duration?: number
  trackedBy?: TrackedBy
  error?: string
}

export type RenderJob = {
  id: string
  analysisId: string
  videoId: string
  status: RenderStatus
  /** Overall phase, in Indonesian. */
  phase: string
  /** Overall progress, 0 to 100. */
  progress: number
  source?: { width: number; height: number; duration: number; cached: boolean }
  clips: RenderedClip[]
  error?: string
  createdAt: number
  updatedAt: number
  completedAt?: number
}
