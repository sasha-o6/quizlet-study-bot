import { prisma } from './prisma'

const BOT_TOKEN = process.env.BOT_TOKEN || ''

type TBatchWord = { id: number; term: string; definition: string }

/**
 * Picks one random set that still has unlearned words and returns up to
 * `batchSize` random unlearned words from it (fewer if the set has fewer).
 * Keep in sync with src/services/notification.service.ts.
 */
export function pickWordsFromRandomSet<TWord extends TBatchWord>(
  sets: { id: number; words: TWord[] }[],
  learnedWordIds: Set<number>,
  batchSize: number
): TWord[] {
  const candidates = sets
    .map((s) => s.words.filter((w) => !learnedWordIds.has(w.id)))
    .filter((words) => words.length > 0)

  if (candidates.length === 0) return []

  const words = [...candidates[Math.floor(Math.random() * candidates.length)]]

  // Fisher–Yates shuffle, then take the first batchSize words
  for (let i = words.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[words[i], words[j]] = [words[j], words[i]]
  }

  return words.slice(0, Math.max(0, batchSize))
}

/**
 * Send a random word batch to a user via Telegram Bot API.
 * Lightweight version for the backend (no grammy dependency).
 * Mirrors NotificationService.sendBatch logic.
 */
export async function sendWordBatch(dbUserId: number): Promise<void> {
  if (!BOT_TOKEN) {
    console.error('[sendWordBatch] BOT_TOKEN not set')
    return
  }

  const user = await prisma.user.findUnique({
    where: { id: dbUserId },
    include: {
      sets: { include: { words: true } },
      savedSets: { include: { words: true } },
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

  // Combine and deduplicate sets
  const allSets = [...user.sets, ...user.savedSets]
  const uniqueSets = new Map<number, (typeof allSets)[0]>()
  allSets.forEach((s) => uniqueSets.set(s.id, s))

  const selected = pickWordsFromRandomSet(
    Array.from(uniqueSets.values()),
    learnedWordIds,
    user.wordsPerBatch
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
