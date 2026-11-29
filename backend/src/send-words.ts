import { prisma } from './prisma'
import { mergeUserSets } from './user-sets'

const BOT_TOKEN = process.env.BOT_TOKEN || ''

type TBatchWord = { id: number; term: string; definition: string }

/** A set's weight halves every RECENCY_HALF_LIFE_DAYS since the user added it... */
const RECENCY_HALF_LIFE_DAYS = 14
/** ...but never drops below this, so old sets still come up (≈10x less often than brand-new ones). */
const MIN_SET_WEIGHT = 0.1
const DAY_MS = 24 * 60 * 60 * 1000

/** Recency weight of a set: 1 for a set added just now, 0.5 after 14 days, ..., at least MIN_SET_WEIGHT. */
export function setRecencyWeight(addedAt: Date, now: Date = new Date()): number {
  const ageDays = Math.max(0, (now.getTime() - addedAt.getTime()) / DAY_MS)
  return Math.max(MIN_SET_WEIGHT, Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS))
}

/**
 * Picks one set that still has unlearned words — recently added sets are more likely
 * (see setRecencyWeight) — and returns up to `batchSize` random unlearned words from it
 * (fewer if the set has fewer).
 * If `preferredSetIds` is given (e.g. sets that were just added), the set is
 * picked among those; falls back to all sets if none of them has unlearned words.
 * Keep in sync with src/services/notification.service.ts.
 */
export function pickWordsFromRandomSet<TWord extends TBatchWord>(
  sets: { id: number; addedAt: Date; words: TWord[] }[],
  learnedWordIds: Set<number>,
  batchSize: number,
  preferredSetIds?: number[],
  now: Date = new Date()
): TWord[] {
  const toCandidates = (pool: { id: number; addedAt: Date; words: TWord[] }[]) =>
    pool
      .map((s) => ({ weight: setRecencyWeight(s.addedAt, now), words: s.words.filter((w) => !learnedWordIds.has(w.id)) }))
      .filter((c) => c.words.length > 0)

  let candidates: { weight: number; words: TWord[] }[] = []
  if (preferredSetIds && preferredSetIds.length > 0) {
    const preferred = new Set(preferredSetIds)
    candidates = toCandidates(sets.filter((s) => preferred.has(s.id)))
  }
  if (candidates.length === 0) candidates = toCandidates(sets)

  const last = candidates[candidates.length - 1]
  if (!last) return []

  // Weighted random choice of the set
  const totalWeight = candidates.reduce((acc, c) => acc + c.weight, 0)
  let r = Math.random() * totalWeight
  let chosen = last
  for (const c of candidates) {
    r -= c.weight
    if (r < 0) {
      chosen = c
      break
    }
  }

  const words = [...chosen.words]

  // Fisher–Yates shuffle, then take the first batchSize words
  for (let i = words.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[words[i], words[j]] = [words[j]!, words[i]!]
  }

  return words.slice(0, Math.max(0, batchSize))
}

/**
 * Send a random word batch to a user via Telegram Bot API.
 * Lightweight version for the backend (no grammy dependency).
 * Mirrors NotificationService.sendBatch logic.
 * @param preferredSetIds pick the batch from one of these sets (e.g. just added); falls back to all sets
 */
export async function sendWordBatch(dbUserId: number, preferredSetIds?: number[]): Promise<void> {
  if (!BOT_TOKEN) {
    console.error('[sendWordBatch] BOT_TOKEN not set')
    return
  }

  const user = await prisma.user.findUnique({
    where: { id: dbUserId },
    include: {
      sets: { include: { words: true } },
      savedSets: { include: { set: { include: { words: true } } } },
    },
  })

  if (!user) return

  // Get learned word IDs
  const reviews = await prisma.wordReview.findMany({
    where: { userId: dbUserId },
    select: { wordId: true, isLearned: true },
  })
  const learnedWordIds = new Set(
    reviews.filter((r) => r.isLearned).map((r) => r.wordId)
  )

  // Combine own + saved sets (de-duplicated, with the date the user added each one)
  const selected = pickWordsFromRandomSet(
    mergeUserSets(user.sets, user.savedSets),
    learnedWordIds,
    user.wordsPerBatch,
    preferredSetIds
  )

  if (selected.length === 0) return

  // Build message + inline keyboard
  let message = ''
  const keyboard: { text: string; callback_data: string }[][] = []

  selected.forEach((w, i) => {
    const num = i + 1
    message += `${num}. *${w.term}* - ${w.definition}\n`
    keyboard.push([{ text: `[${num}]`, callback_data: `learn:${w.id}` }])
  })

  message += `\n\n Tap the number below to mark a word as learned.`

  // Send via Telegram Bot API
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: Number(user.telegramId),
        text: message,
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [keyboard.map((row) => row[0])] },
      }),
    })
  } catch (e) {
    console.error(`[sendWordBatch] Failed to send to ${user.telegramId}:`, e)
  }
}
