import type { Hook, HookSignal, TranscriptSegment } from '../shared/types'

export const MIN_CLIP_SECONDS = 16
export const MAX_CLIP_SECONDS = 60

const BASE_POINTS = 18

/** Number of hooks (and clips) for a video, based on its duration. */
export function hookTarget(duration: number): number {
  if (duration < 180) return 1
  if (duration < 480) return 3
  return Math.min(12, Math.max(3, Math.round(duration / 420)))
}

type Trigger = { pattern: RegExp; points: number; label: string }

const TRIGGERS: Trigger[] = [
  { pattern: /\bthe secret (to|of|is)\b/i, points: 12, label: 'Frasa pemicu: "the secret"' },
  { pattern: /\bhere'?s (the thing|why|what|how)\b/i, points: 10, label: 'Frasa pemicu: "here\'s why"' },
  { pattern: /\b(nobody|no one) (tells|talks|wants to tell) you\b/i, points: 12, label: 'Frasa pemicu: "nobody tells you"' },
  { pattern: /\bthe truth (is|about)\b/i, points: 10, label: 'Frasa pemicu: "the truth is"' },
  { pattern: /\bthe (real|biggest|number one) (reason|problem|mistake|secret)\b/i, points: 10, label: 'Frasa pemicu: alasan/masalah utama' },
  { pattern: /\bmost people (don'?t|do not|think|never|get|fail|quit)\b/i, points: 10, label: 'Frasa pemicu: "most people"' },
  { pattern: /\b(stop|quit) (doing|watching|eating|drinking|trying|chasing)\b/i, points: 8, label: 'Frasa pemicu: "stop doing"' },
  { pattern: /\byou (need to|have to|should) (hear|know|stop|start|do|understand)\b/i, points: 6, label: 'Ajakan langsung ke penonton' },
  { pattern: /\bwhat if\b/i, points: 8, label: 'Frasa pemicu: "what if"' },
  { pattern: /\b(imagine|picture) (this|if|a|that)\b/i, points: 6, label: 'Frasa pemicu: "imagine"' },
  { pattern: /\b(it )?turns out\b/i, points: 6, label: 'Frasa pemicu: "turns out"' },
  { pattern: /\bthis is (why|how|the)\b/i, points: 6, label: 'Frasa pemicu: "this is why"' },
  { pattern: /\b(never|always) (do|trust|believe|say|take|buy|give|tell|use|eat)\b/i, points: 6, label: 'Frasa absolut: never/always' },
  { pattern: /\brahasia(nya)?\b/i, points: 10, label: 'Frasa pemicu: "rahasia"' },
  { pattern: /\b(sebenarnya|ternyata|faktanya|padahal)\b/i, points: 8, label: 'Frasa pemicu: sebenarnya/ternyata' },
  { pattern: /\bjangan pernah\b/i, points: 10, label: 'Frasa pemicu: "jangan pernah"' },
  { pattern: /\bkebanyakan orang\b/i, points: 10, label: 'Frasa pemicu: "kebanyakan orang"' },
  { pattern: /\b(kenapa|mengapa) (banyak|orang|kamu|kita|kebanyakan)\b/i, points: 6, label: 'Frasa pemicu: pertanyaan "kenapa"' },
]

const QUESTION_START =
  /^(what|why|how|who|when|where|do|does|did|have|has|had|are|is|was|were|can|could|would|should|will|if|kenapa|mengapa|gimana|bagaimana|apa|apakah|siapa|kapan|di ?mana|bisakah|boleh|kamu pernah|kalian pernah|pernah|tahukah|tau gak|tahu gak)\b/i

const BAD_START =
  /^(and|but|so|because|or|which|that|then|also|plus|okay|ok|right|yeah|yep|yes|huh|see|well|now|you know|i mean|look|sure|got it|tapi|dan|jadi|karena|atau|yang|terus|lalu|makanya|nah|ya|oke)\b/i

/** Short tag questions like "Okay?" or "Right?" that are not real questions. */
const FILLER_QUESTION =
  /^(okay|ok|right|yeah|yep|yes|huh|see|got it|sure|make sense|you know|understand|alright|fine|correct)\s*\?+$/i

const CTA =
  /\b(you should|you have to|you need to|try (this|it)|do (this|it)|never|always|must|coba|lakukan|jangan|harus|wajib|sebaiknya)\b/i

const NUMBER_DATA =
  /(\b\d+(?:[.,]\d+)?\s?(?:%|persen|percent|juta|miliar|triliun|ribu|million|billion|thousand|kali|tahun|bulan|minggu|hari|jam|menit|detik|years?|months?|weeks?|days?|hours?|minutes?|seconds?|dollars?|bucks?|points?|steps?|people|orang)\b)|(\$\s?\d)|(\bRp\.?\s?\d)/i

const EMOTION_WORDS = [
  'secret', 'shocking', 'crazy', 'insane', 'unbelievable', 'fear', 'terrified', 'scared',
  'love', 'hate', 'never', 'always', 'everyone', 'nobody', 'worst', 'best', 'danger',
  'dangerous', 'mistake', 'fail', 'failure', 'success', 'money', 'rich', 'poor', 'free',
  'proof', 'truth', 'lie', 'brain', 'dopamine', 'addiction', 'addicted', 'habit', 'pain',
  'trauma', 'cancer', 'death', 'sex', 'power', 'control', 'hack', 'trick', 'shame',
  'anxiety', 'depression', 'focus', 'motivation', 'rahasia', 'gila', 'bahaya', 'takut',
  'cinta', 'benci', 'gagal', 'sukses', 'uang', 'gratis', 'bukti', 'bohong', 'otak',
  'kecanduan', 'kebiasaan', 'sakit', 'mati', 'kekuatan', 'kontrol', 'salah', 'terbaik',
  'terburuk', 'jangan', 'selalu', 'semua',
]

const STOPWORDS = new Set(
  `the a an and or but so of to in on at for with from by is are was were be been being am
  do does did have has had i you he she it we they me him her us them my your his its our
  their this that these those there here what which who whom whose when where why how not
  no yes if then than as about into over after before up down out off again just can could
  will would should may might must really very like know think going get got one two also
  because while all any some more most other such only own same too s t don doesn didn isn
  aren wasn weren won wouldn couldn shouldn ll re ve ya gak ga nggak dan yang di ke dari ini
  itu atau tapi tetapi karena jadi juga sudah udah akan sedang lagi aku saya kamu kita kami
  mereka dia nya pun sih dong deh kok kan untuk dengan pada dalam oleh sebagai bahwa bisa
  ada tidak bukan kalau kalo sama aja saja banget sangat lebih paling harus mau ingin bilang
  tahu tau lihat liat buat bikin things thing way ways lot lots kind sort uh huh okay ok
  well now today actually basically literally really right yeah`
    .split(/\s+/)
    .filter((word) => word.length > 0),
)

type Candidate = {
  start: number
  end: number
  text: string
  score: number
  signals: HookSignal[]
  keywords: string[]
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value))

const SENTENCE_END = /[.!?…]["'”’)\]]?$/

/** True when the text finishes a sentence (ends with . ! ? …). */
function endsSentence(text: string): boolean {
  return SENTENCE_END.test(text.trim())
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?…])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean)
}

function isRealQuestion(sentence: string): boolean {
  return (
    /\?["'”’)\]]?$/.test(sentence) &&
    !FILLER_QUESTION.test(sentence) &&
    sentence.split(/\s+/).length >= 3
  )
}

function stripFiller(sentence: string): string {
  return sentence
    .replace(
      /^(okay|ok|right|yeah|yep|yes|well|so|and|but|now|alright|you know|i mean|look|tapi|dan|jadi|nah|ya|oke)[,.?!\s]+/i,
      '',
    )
    .replace(
      /^(okay|ok|right|yeah|well|so|and|but|you know|i mean)[,.?!\s]+/i,
      '',
    )
    .replace(/^["'“”‘’\-–—\s]+/, '')
    .trim()
}

function hasEmotionWord(text: string): boolean {
  const lower = text.toLowerCase()
  return EMOTION_WORDS.some((word) =>
    new RegExp(`\\b${word}\\b`, 'i').test(lower),
  )
}

function scoreWindow(
  text: string,
  start: number,
  end: number,
  videoDuration: number,
): { score: number; signals: HookSignal[] } {
  const signals: HookSignal[] = [{ label: 'Skor dasar', points: BASE_POINTS }]
  const add = (label: string, points: number) => {
    if (points !== 0) signals.push({ label, points })
  }
  const trimmed = text.trim()
  const length = end - start

  // Strong opening: a real question in the first sentence.
  const sentences = splitSentences(trimmed)
  const firstSentence = sentences[0] ?? trimmed
  const firstWords = trimmed.split(/\s+/).slice(0, 9).join(' ')
  const firstLine = trimmed.slice(0, 120)
  const startsWithQuestion = isRealQuestion(firstSentence)
  if (startsWithQuestion) add('Pertanyaan pembuka', 14)
  const extraQuestions = Math.min(
    sentences.slice(1).filter(isRealQuestion).length,
    2,
  )
  if (extraQuestions > 0)
    add(`Pertanyaan di dalam klip (${extraQuestions}×)`, extraQuestions * 4)

  let triggerPoints = 0
  const triggerLabels: string[] = []
  for (const trigger of TRIGGERS) {
    if (trigger.pattern.test(trimmed)) {
      triggerPoints += trigger.points
      triggerLabels.push(trigger.label)
    }
  }
  triggerPoints = Math.min(triggerPoints, 20)
  if (triggerPoints > 0)
    add(triggerLabels.length === 1 ? triggerLabels[0]! : `Frasa pemicu (${triggerLabels.length})`, triggerPoints)

  // Data and numbers.
  if (NUMBER_DATA.test(trimmed)) add('Ada angka atau data', 10)
  else if (/\b\d{2,}\b/.test(trimmed)) add('Ada angka spesifik', 5)

  // Emotion words.
  const lower = trimmed.toLowerCase()
  const found = new Set<string>()
  for (const word of EMOTION_WORDS) {
    if (new RegExp(`\\b${word}\\b`, 'i').test(lower)) found.add(word)
  }
  if (found.size > 0) add('Kata kuat atau emosional', Math.min(found.size * 3, 12))

  // Complete sentences.
  const badStart = /^[a-z]/.test(trimmed) || BAD_START.test(trimmed)
  const goodEnd = endsSentence(trimmed)
  if (badStart) add('Awal terpotong atau kata pengisi', -10)
  if (!goodEnd) add('Akhir kalimat terpotong', -6)
  if (!badStart && goodEnd) add('Kalimat utuh', 6)

  // Does the first line grab attention right away?
  if (
    /\d/.test(firstWords) ||
    (firstLine.includes('?') && !FILLER_QUESTION.test(firstSentence)) ||
    TRIGGERS.some((trigger) => trigger.pattern.test(firstLine)) ||
    hasEmotionWord(firstLine)
  )
    add('Pembuka langsung menarik', 6)

  // Clip length.
  if (length >= 20 && length <= 45) add('Durasi klip pas', 4)
  else if (length > 55) add('Klip terlalu panjang', -4)
  else if (length < 14) add('Klip terlalu pendek', -8)

  // Intro and outro are rarely good hooks.
  if (start < 12) add('Masih bagian pembuka video', -8)
  if (videoDuration > 0 && end > videoDuration - 8)
    add('Masih bagian penutup video', -8)

  if (CTA.test(trimmed)) add('Ada ajakan atau instruksi', 4)

  const total = signals.reduce((sum, signal) => sum + signal.points, 0)
  return { score: clamp(Math.round(total), 0, 100), signals }
}

function titleSentenceScore(sentence: string): number {
  let score = 0
  const words = sentence.split(/\s+/).length
  if (isRealQuestion(sentence) && words >= 5) score += 4
  if (TRIGGERS.some((trigger) => trigger.pattern.test(sentence))) score += 4
  if (NUMBER_DATA.test(sentence)) score += 2
  if (hasEmotionWord(sentence)) score += 2
  if (sentence.length >= 40 && sentence.length <= 150) score += 3
  else if (sentence.length < 25) score -= 3
  if (FILLER_QUESTION.test(sentence) || BAD_START.test(sentence)) score -= 5
  return score
}

function makeTitle(text: string): string {
  const sentences = splitSentences(text)
    .map(stripFiller)
    .filter((sentence) => sentence.length >= 20)
  let best = ''
  let bestScore = Number.NEGATIVE_INFINITY
  for (const sentence of sentences) {
    const sentenceScore = titleSentenceScore(sentence)
    // Earlier sentences win ties: they need less context from before the clip.
    if (sentenceScore > bestScore) {
      best = sentence
      bestScore = sentenceScore
    }
  }
  let title = (best || stripFiller(text))
    .replace(/["“”]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (title.length > 84) {
    const cut = title.slice(0, 81)
    const space = cut.lastIndexOf(' ')
    title = `${cut.slice(0, space > 20 ? space : 81).replace(/[,;:.\-–—\s]+$/, '')}…`
  }
  if (!title) return text.trim().slice(0, 80)
  return title.charAt(0).toUpperCase() + title.slice(1)
}

function topKeywords(text: string, limit = 5): string[] {
  const counts = new Map<string, { count: number; first: number }>()
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  words.forEach((raw, index) => {
    if (raw.length < 4 || STOPWORDS.has(raw) || /^\d+$/.test(raw)) return
    const entry = counts.get(raw)
    if (entry) entry.count += 1
    else counts.set(raw, { count: 1, first: index })
  })
  return [...counts.entries()]
    .sort(
      (a, b) =>
        b[1].count - a[1].count ||
        a[1].first - b[1].first ||
        a[0].localeCompare(b[0]),
    )
    .slice(0, limit)
    .map(([word]) => word)
}

function overlap(a: { start: number; end: number }, b: { start: number; end: number }) {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start))
}

/**
 * Finds the best hooks in a transcript and turns each hook into a clip range.
 * The number of hooks follows hookTarget(duration).
 */
export function detectHooks(
  segments: TranscriptSegment[],
  duration: number,
): Hook[] {
  const usable = segments.filter((segment) => segment.text.trim().length > 0)
  if (!usable.length) return []
  const total =
    duration > 0 ? duration : usable[usable.length - 1]!.end
  const candidates: Candidate[] = []

  for (let i = 0; i < usable.length; i++) {
    const first = usable[i]!
    let j = i
    let end = first.end

    // Grow the window to a natural clip length.
    while (j + 1 < usable.length && end - first.start < 22) {
      const next = usable[j + 1]!
      if (next.end - first.start > MAX_CLIP_SECONDS) break
      j += 1
      end = next.end
    }
    // Too short: extend with the next segments.
    while (j + 1 < usable.length && end - first.start < MIN_CLIP_SECONDS) {
      const next = usable[j + 1]!
      if (next.end - first.start > MAX_CLIP_SECONDS) break
      j += 1
      end = next.end
    }
    // Too long (very long segments): shrink from the end while possible.
    while (j > i && end - first.start > MAX_CLIP_SECONDS) {
      j -= 1
      end = usable[j]!.end
    }

    // End on a finished sentence. Extend to the nearest segment that ends
    // with . ! ? … when it still fits in the max clip length. If none fits,
    // fall back to the last finished sentence inside the window, so the clip
    // does not stop in the middle of a word or sentence.
    if (!endsSentence(usable[j]!.text)) {
      let sentenceEnd = -1
      for (let k = j + 1; k < usable.length; k++) {
        if (usable[k]!.end - first.start > MAX_CLIP_SECONDS) break
        if (endsSentence(usable[k]!.text)) {
          sentenceEnd = k
          break
        }
      }
      if (sentenceEnd > j) {
        j = sentenceEnd
        end = usable[j]!.end
      } else {
        for (let k = j; k > i; k--) {
          if (
            endsSentence(usable[k]!.text) &&
            usable[k]!.end - first.start >= MIN_CLIP_SECONDS * 0.6
          ) {
            j = k
            end = usable[j]!.end
            break
          }
        }
      }
    }

    // Do not start in the middle of a sentence: skip a leading fragment that
    // continues the previous segment, or that opens with a conjunction.
    while (i < j) {
      const text = usable[i]!.text.trim()
      const prev = i > 0 ? usable[i - 1]! : null
      const continuesPrev = Boolean(
        prev &&
          /^[a-z]/.test(text) &&
          usable[i]!.start - prev.end < 1.5 &&
          !endsSentence(prev.text),
      )
      const midSentence = continuesPrev || BAD_START.test(text)
      if (!midSentence) break
      if (usable[j]!.end - usable[i + 1]!.start < MIN_CLIP_SECONDS * 0.75) break
      i += 1
    }
    end = usable[j]!.end

    const text = usable
      .slice(i, j + 1)
      .map((segment) => segment.text.trim())
      .join(' ')
    if (text.split(/\s+/).length < 8) continue
    const start = usable[i]!.start
    const { score, signals } = scoreWindow(text, start, end, total)
    candidates.push({
      start: Math.round(start * 10) / 10,
      end: Math.round(end * 10) / 10,
      text,
      score,
      signals,
      keywords: topKeywords(text),
    })
  }

  if (!candidates.length) return []

  const target = hookTarget(total)
  const sorted = [...candidates].sort(
    (a, b) => b.score - a.score || a.start - b.start,
  )
  const picked: Candidate[] = []
  // First pass: almost no overlap. Later passes relax the rule for short videos.
  for (const threshold of [0.2, 0.45, 1]) {
    for (const candidate of sorted) {
      if (picked.length >= target) break
      if (picked.includes(candidate)) continue
      const tooClose = picked.some((other) => {
        const shared = overlap(other, candidate)
        const shorter = Math.min(
          other.end - other.start,
          candidate.end - candidate.start,
        )
        return shared > threshold * shorter
      })
      if (!tooClose) picked.push(candidate)
    }
    if (picked.length >= target) break
  }

  return picked
    .sort((a, b) => b.score - a.score || a.start - b.start)
    .map((candidate, index) => ({
      rank: index + 1,
      title: makeTitle(candidate.text),
      quote: candidate.text,
      start: candidate.start,
      end: candidate.end,
      duration: Math.round((candidate.end - candidate.start) * 10) / 10,
      score: candidate.score,
      signals: candidate.signals,
      keywords: candidate.keywords,
    }))
}
