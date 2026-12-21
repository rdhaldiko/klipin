import type {
  Analysis,
  AnalysisSource,
  AnalysisSummary,
} from '../shared/types'

const schema = [
  `CREATE TABLE IF NOT EXISTS analyses (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    video_id TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    thumbnail TEXT NOT NULL,
    duration INTEGER NOT NULL,
    source TEXT NOT NULL,
    hook_count INTEGER NOT NULL,
    top_score INTEGER NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS analyses_owner_created ON analyses(owner_sub, created_at DESC, id DESC)`,
]

const ready = new WeakMap<D1Database, Promise<void>>()
export function ensureSchema(db: D1Database): Promise<void> {
  let pending = ready.get(db)
  if (!pending) {
    pending = db
      .batch(schema.map((sql) => db.prepare(sql)))
      .then(() => undefined)
      .catch((error) => {
        ready.delete(db)
        throw error
      })
    ready.set(db, pending)
  }
  return pending
}

export type AnalysisRow = {
  id: string
  video_id: string
  title: string
  author: string
  thumbnail: string
  duration: number
  source: string
  hook_count: number
  top_score: number
  data: string
  created_at: number
}

export const mapSummary = (row: AnalysisRow): AnalysisSummary => ({
  id: row.id,
  video: {
    id: row.video_id,
    title: row.title,
    author: row.author,
    thumbnail: row.thumbnail,
    duration: row.duration,
  },
  source: row.source as AnalysisSource,
  hookCount: row.hook_count,
  topScore: row.top_score,
  createdAt: row.created_at,
})

export const mapAnalysis = (row: AnalysisRow): Analysis =>
  JSON.parse(row.data) as Analysis
