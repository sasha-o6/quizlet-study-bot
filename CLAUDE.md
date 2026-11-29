# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Telegram bot + Telegram Mini App (TMA) for learning vocabulary scraped from Quizlet. Full architecture write-up (mermaid diagrams, deploy steps, API list): `DOCUMENTATION.md`. Coding conventions: `.cursorrules` (summarized below).

## Layout: three separate packages, two runtimes, one database

| Dir | Docker service | Runtime | Stack | Install / run |
|---|---|---|---|---|
| `/` (`src/`) | `app` | Node 20, CommonJS | grammY bot, `cron`, Prisma 5.22 | `npm install`, `npm run dev` (ts-node), `npm run build` (tsc → `dist/`) |
| `backend/` | `backend` (:3000) | Bun | Hono API, Prisma 5.10.2, cheerio | `bun install`, `bun src/index.ts` |
| `frontend/` | `frontend` (:5173→80) | Vite build → nginx | Preact, Tailwind 3, `@twa-dev/sdk` | `npm install`, `npm run dev`, `npm run build` (`tsc -b && vite build`) |

- The **only** Prisma schema is `prisma/schema.prisma` at the repo root. Both `app` and `backend` generate their client from it (`backend/Dockerfile` copies `prisma/` in). After a schema change: add a migration under `prisma/migrations/`, run `npx prisma generate` at root, and remind the user to migrate. Migrations are applied by `app` on startup (`npm start` runs `prisma migrate deploy`), not by `backend`.
- The two Prisma versions differ (5.22 root vs 5.10.2 backend) — keep that in mind if generated-client behavior differs between services.
- `backend/CLAUDE.md` is Bun boilerplate (Bun over Node, no Vite, etc.). It applies to `backend/` only; `frontend/` intentionally uses Vite and the root bot uses Node/ts-node.

## Commands

```bash
docker compose up --build -d     # whole stack: app, backend, frontend, db, cloudflared
npm run db:backup                # pg_dump → backups/latest.sql (via docker compose)
npm run db:restore               # restore from backups/latest.sql
npx prisma generate              # regenerate client after schema edits
npx prisma migrate deploy
```

- There is **no test suite** and no test runner configured. `npm run lint` references eslint, which is not installed and has no config.
- `test-prisma.ts` at root is an ad-hoc script for poking the DB, not a test.
- `db` mounts `backups/latest.sql` as its init script, so a fresh `pg_data/` is seeded from the latest backup.

## How the pieces interact

- **Request path for the Mini App:** Telegram → Cloudflare tunnel (`cloudflared`) → nginx in `frontend` container → serves static UI at `/` and proxies `/api/*` to `backend:3000`. The frontend therefore always calls **relative** `/api/...` URLs; don't introduce an API base-URL env var.
- **TMA auth** (`backend/src/telegram-auth.ts` + middleware in `backend/src/index.ts`): the frontend sends `WebApp.initData` in `X-Telegram-Init-Data`; backend validates HMAC-SHA256 against `BOT_TOKEN`. HMAC is only enforced when `NODE_ENV=production` (set in `backend/Dockerfile`). In non-production, a request with **no** init data is authenticated as the **first user in the DB** — this is the local-dev path. Users must exist already (created by the bot's `/start`); the API never creates users.
- **Scraping:** all Quizlet fetches go through the BrightData Scraper API (`BRIGHTDATA_API_URL/KEY/ZONE`), not direct HTTP. HTML is parsed with cheerio (JSON-LD / page data). `POST /api/scrape` streams progress lines for folders (`hono/streaming`, `[RESULT] {...}` / `[ERROR] ...` markers that `frontend/src/app.tsx` parses).
- **Notifications:** `src/services/notification.service.ts` runs a cron (every 7 min; every 1 min when `NODE_ENV=development`), checks each active user's `quietDays`, quiet hours/minutes in the user's `timezone` (ranges may wrap midnight), and `nextNotificationTime`, then sends a word batch.
- **Batch selection** (`pickWordsFromRandomSet`, duplicated in `notification.service.ts` and `backend/src/send-words.ts`): pick **one** set among the user's sets (`sets ∪ savedSets`) that still have unlearned words, then up to `wordsPerBatch` random unlearned words from that set only (fewer if the set has fewer left). Words from different sets are never mixed in one message. The set is chosen by **recency weight** (`setRecencyWeight`): `max(0.1, 0.5^(ageDays / 14))`, where age counts from when *this user* added the set (`addedAt`, see data model). So a set added today is ~2x as likely as a 2-week-old one and ~10x as likely as one older than ~2 months; set size doesn't matter. Tunables: `RECENCY_HALF_LIFE_DAYS`, `MIN_SET_WEIGHT` (in both copies).
- **First batch after adding** (bot `/add`, backend `POST /api/scrape`): the scrape functions return the DB `setId` (set) / `addedSetIds` (folder), which are passed as `preferredSetIds` to `sendBatch` / `sendWordBatch`, so the first message comes from the just-added set (for a folder, a random one of its newly added sets). Falls back to all sets if those have no unlearned words.
- **"Mark as learned" buttons** use callback data `learn:<wordId>`, handled in `src/bot.ts` (`callback_query:data`). Messages sent by the backend use the same format, so the bot process handles their callbacks too.

## Duplicated logic — change both sides

The bot and the backend each have their own copy of the same business logic (they don't share code across runtimes):

| Concern | Bot (`src/`) | Backend (`backend/src/`) |
|---|---|---|
| Quizlet set/folder scraping + DB upsert | `services/quizlet.service.ts` (`QuizletSyncService` class) | `quizlet.ts` (`scrapeSet`, `scrapeFolder` functions) |
| BrightData fetch | `services/scraper.service.ts` | `scraper.ts` |
| Sending a word batch + `pickWordsFromRandomSet` | `NotificationService.sendBatch` (grammY) | `send-words.ts` (raw Bot API `fetch`) — sent right after a successful scrape |
| Merging `sets` + `savedSets` with `addedAt` (`mergeUserSets`) | `services/user-sets.ts` | `user-sets.ts` |
| Prisma client | `services/prisma.service.ts` | `prisma.ts` |

When fixing scraping, learned-word filtering, set/savedSets de-duplication, batch selection, or message format, apply the change in both places or they will drift.

## Data model notes (`prisma/schema.prisma`)

- A `Set` has one creator (`User.sets`, relation `SetCreator`) and many savers via the explicit join model `SavedSet` (`userId`, `setId`, `addedAt`; `User.savedSets` / `Set.savedBy` are `SavedSet[]`, so include the set as `savedSets: { include: { set: ... } }`). A user's study pool is `sets ∪ savedSets`, de-duplicated by set id — always build it with `mergeUserSets`, which also attaches `addedAt` (`SavedSet.addedAt`, or `Set.createdAt` for own sets; the latest wins). `quizletId` is globally unique, so adding an already-known set should create a `SavedSet` row rather than fail on the unique constraint.
- Write `SavedSet` with `prisma.savedSet.upsert({ where: { userId_setId }, update: {}, create })` (empty `update` keeps the original `addedAt` on re-scrape) or `savedBy: { create: { userId } }` on a set the user hasn't saved yet. Rows migrated from the old implicit `_UserSavedSets` table got `addedAt = Set.createdAt` (real add dates weren't stored).
- Learned state is per user in `WordReview` (`@@unique([userId, wordId])`); a word with no review row counts as unlearned. `Word` is unique on `[setId, term]`.

## Conventions (from `.cursorrules`)

- TypeScript `strict`; `import type` for types; interfaces prefixed `I`, type aliases prefixed `T`; `const` objects instead of `enum`; `ALL_CAPS` constants.
- Bot command handlers stay thin and delegate to `src/services/`. Hono routes grouped by resource, middleware via `app.use()`, typed context (`Hono<{ Variables: TVariables }>`).
- Don't change `package.json` scripts unless asked.

## Environment

Env vars are listed in `.env.example` and wired per service in `docker-compose.yml` (`BOT_TOKEN`, `WEBAPP_URL`, `POSTGRES_*`, `DB_PORT`, `BRIGHTDATA_*`, `CLOUDFLARED_TOKEN`, `TZ` default `Europe/Kyiv`). Dev vs prod is switched by editing the `.env` (ngrok URL for `WEBAPP_URL` in dev, Cloudflare tunnel domain in prod) — see `DOCUMENTATION.md`.
