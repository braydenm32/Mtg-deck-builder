# Start here (for anyone changing this code, people or agents)

**MTG Deck Tutor** is a personal web app for one person, Brayden, a hobbyist Magic player who plays **Commander only**. It keeps his card collection (CSV import, phone scanner, typed adds) and knows which box or binder each card is in, then builds Commander decks around a commander and a theme **from cards he owns first**, using Scryfall, EDHREC and Commander Spellbook data. It runs on Vercel (Tokyo) with a Turso free-plan database, installed on his phone as an app; he also uses it on a laptop. [`README.md`](README.md) covers what it does and how to run it.

## Before you merge

Threads merge their own pull requests once CI is green, so CI is the only check. **Merge only on green; never merge on red, and never skip, weaken or delete a test to get green.** If something you didn't change fails, say so and fix or report it. CI (`.github/workflows/ci.yml`) runs lint, typecheck, `npm test`, the migration-order check, a Vercel-style build (`LEAN_FUNCTIONS=1`), the function-size limit and `npm run smoke` (every page and GET route against a seeded database, no network). Run the same before you push.

## Design (Brayden is emphatic about this)

- Don't change the theming, and keep the core of the app as it is: new things fit in beside what exists. No new colours, fonts, shadows or styles. Colours come only from the tokens in `src/app/globals.css` and must work in **both themes**: the dark default ("Commandery") and Kitchen Table (cookie `theme`, `src/lib/theme.ts`).
- Reuse what's there: `Sheet` (`src/components/deck/Sheet.tsx`), `Badge`, `Panel`, `Skeleton` and `money` (`src/components/ui.tsx`), the toast (`showDeckToast` and one `<DeckToast />` per page, in `src/components/shell/Toast.tsx`), `NeedRow` on Today (`src/app/(today)/page.tsx`), `Segmented`, `BulkSelect`, `TopBar inPage`.
- Read [`docs/design/5-build-brief.md`](docs/design/5-build-brief.md): the CALM and IN-APP checklists apply to every UI change (its closing Rules section was for the Phase 4 restyle only). The gradient goes only on a screen's one main button. Chips over paragraphs. One new line beats a new panel. Nothing that nags. Tap targets 44 px or more. Phone first (390 px wide), and it must work on a laptop.
- Words: plain, calm, sentence case, for a card player, not a programmer. No exclamation marks, no jargon: the UI says "copies", "card", "update", never "stack", "oracle id", "sync".

## Structure

- Every `page.tsx` needs one entry in `PAGES` in `src/lib/nav.ts` (`tests/nav.test.ts` fails otherwise). A page with a `[param]` also needs a line in `PARAMS` in `scripts/smoke-pages.mts`, and a new GET route a line in `API_GETS` (or `API_SKIPPED` with a reason) there; the smoke test says so when one is missing.
- Paths that must work without signing in go in `isPublic` in `src/middleware.ts`. Almost nothing should.
- `route.ts` files export only handlers and route config. Validate input with zod `safeParse` on `await req.json().catch(() => null)` and answer errors as `{ error }`.
- Errors and status codes: throw `NotFoundError` or `BadRequestError` from `src/lib/errors.ts` and answer with `errorResponse`. The device's outbox drops an edit the server answers 400 or 404 but keeps and retries one that got a 500 (`outcomeOf` in `src/lib/offline/deck-edits.ts`), so a route that turns every failure into 404 loses edits made offline. Both outboxes give up on an edit after `MAX_SERVER_TRIES` server errors and list it as not saved.
- A route that adds copies, sells or changes a stack runs through `once()` (`src/lib/idempotency.ts`): the device sends an `Idempotency-Key`, and the same key sent again (the answer was lost on the way back) gets the first answer without doing the work twice. Put the `claim` it hands you in the same batch or transaction as the write.

## Speed and hosting limits ([`docs/hosting.md`](docs/hosting.md), [`docs/speed.md`](docs/speed.md))

- Turso free plan in Tokyo: every query is a round trip from Australia (~120 ms) and rows read are billed (500M a month, then the database is blocked). No per-request full scans of `cards` (~39k rows) or `printings` (~111k). Decks load through `deckViews()` in `src/lib/deck/store.ts` (`getDeck` for one, `listDecks` for all: a few queries for any number of decks); never call `getDeck` in a loop. Prefer one `db.batch` to several statements; run independent reads together (`Promise.all`).
- A page never waits on EDHREC, Spellbook or the exchange rate when a cached answer exists: use `refreshInBackground()` / `inBackground()` (`src/lib/background.ts`).
- Pages you just saw are reused for 30 seconds (`staleTimes` in `next.config.ts`). A change made with `fetch` to `/api/*` clears them by itself (`src/components/shell/fresh-after-writes.ts`); a POST that changes nothing must be listed in its `READ_ONLY`, and a change made any other way must call `router.refresh()`.
- The service worker saves pages again only when `/api/offline/version` changes. That version moves through database triggers (`drizzle/0025_versions.sql`), so **a new table whose rows show on Today, Decks, Collection or a deck's tabs needs its own triggers** (a custom migration, like 0025), or saved pages go stale.
- Vercel Hobby: 300 s a request, 4.5 MB request bodies, read-only disk, each cron schedule at most once a day. Long jobs work in runs that save a checkpoint and carry on (the card download: `src/lib/cards/refresh.ts` and `sync.ts`).
- Nothing over a few MB goes into a server function: big files the server reads go through `src/lib/data-files.ts`, and files read by path need `outputFileTracingIncludes` in `next.config.ts`. Check with `LEAN_FUNCTIONS=1 npm run build && npm run size:functions` (in a git worktree whose `node_modules` is a link, the sizes come out too small). Time pages with `npm run bench:pages` (needs a build and `data/mtg.db`).

## Offline ([`docs/speed.md`](docs/speed.md), stages 2 and 3)

- Deck edits from the UI go through the device's outbox, `queueDeckEdit` (`src/lib/offline/outbox.ts`); collection stack edits go through `sendOrQueue` (`src/lib/offline/collection-outbox.ts`). A stack edit sends `seen`, the stack's `updated_at` as the page last saw it; the server answers 409 to a count, tag or price change when the stack has changed since (another device), and the page shows what is saved instead of overwriting it.
- Changing the server's deck-edit rules (`addDeckCard`, `updateDeckCard`, `removeDeckCard`, `placeCopies` in `src/lib/deck/store.ts`) or the deck view's fields means changing `applyDeckEdits` (`src/lib/offline/deck-model.ts`) the same way; `tests/offline-deck-model.test.ts` compares the two.
- The deck tab views (`OverviewView`, `CardsView`, `MissingView`, `UpgradesView` in `src/components/deck/`) are also drawn on the device (`src/components/offline/DeviceTabs.tsx`), so they and what they import must stay free of server-only code.
- The service worker (`public/sw.js`) saves only pages whose HTML has `class="app-shell"`. Bump its `VERSION` only when saved pages or code would otherwise be wrong.

## Data

- Decks and physical copies: a deck card that holds a copy points at its stack (`deck_cards.collection_item_id`); `placeCopies` deals copies so one copy is never in two decks. **Code that deletes or shrinks a stack must release deck claims** in the same write (`holdersOfStack`/`mustRelease`/`unlinkStatements`, then `redeal`, in `src/lib/collection/deck-claims.ts`).
- Migrations: change `src/db/schema.ts`, run `npm run db:generate`, never hand-edit the SQL or the journal. **After rebasing onto a newer main, delete your migration and generate it again**: the migrator silently skips a migration older than the last one applied (`npm run check:migrations -- --base origin/main` checks; CI runs it). Every table is either in `BACKUP_TABLES` or in `NOT_IN_BACKUP` with its reason (`src/lib/backup.ts`; `tests/backup.test.ts` fails otherwise): a table holding Brayden's own data goes into the backup.
- `collection_items.updated_at` is set by the schema on every insert and update; raw SQL that changes a stack must set it too. Undoing an import only touches stacks whose `updated_at` is still the import's own stamp (`planUndo` in `src/lib/collection/import.ts`).
- A Vercel preview never opens the live database: `src/db/env.ts` gives it only `PREVIEW_DATABASE_URL`. Read database addresses through that file, not `process.env`.
- Money: every price is stored in USD and shown with `formatMoney` (`src/lib/money.ts`, `money` in `components/ui`). The rate comes from `src/lib/prices/currency.ts`. Dates: the server formats with `src/lib/format.ts` (time zone `APP_TIMEZONE`, default Sydney); a "today" the user picks comes from the device's local date.
- `meta` (key/value) keys: `settings` (app settings), `bulk:oracle_cards:updated_at` / `bulk:default_cards:updated_at` / `bulk:default_cards:version` (card data loaded), `sync:resume` (download checkpoint), `sync:running` (its lock and heartbeat), `sync:error`, `sync:digital`, `bulk:art_tags:updated_at` / `art-tags:catalog` / `art-tags:failed`, `catalog:counts`, `format-lists`, `scryfall:sets`, `rulings:<oracle id>`, `precons:list`, `prices:done` / `prices:cursor` / `prices:running` / `prices:movers` (daily price run), `fx:USD:AUD` (rate), `push:vapid` / `push:subs` / `push:test`, `bulk-undo` (last bulk edit), `trade:last` (the last trade made from the trade calculator, for its Undo), `repair:deck-links-1` (one-off repair done), `backup:last` (when and how the last backup was taken), `deck:deleted` (the last deleted deck, kept 24 hours for Undo), `unlock:ip:<hash>` / `unlock:all` / `unlock:day:<date>` (wrong-password counts), `cards:version` (moved by `noteCardsChanged()` after any write to the cards), `version:collection` / `version:data` (moved by the database's triggers, drizzle/0025, on any write to copies and card prices or to decks and other data: `src/lib/versions.ts`), `collection:summary` (the whole collection's totals under `version:collection`). Pick a new prefix for a new key. Read `meta` with `readMeta` (`src/lib/meta.ts`): reads asked for together go as one query.

## Tests

Every data or logic change gets a Vitest test that fails before and passes after. `tests/helpers.ts` has `tempDb()` and `seededDb()`; `tests/deck-fixtures.ts` has real cards for deck logic. Tests make no network calls (pass a `fetchImpl`). Never compare a hard-coded date with the real clock: pass `now` in. While working run `npx vitest run tests/<file>`; before pushing, the CI list above.

**Deck builds:** after any change to what the builder picks (`src/lib/deck/build.ts`, `lands.ts`, `themes.ts`, upgrade pairing), compare before and after on several commanders (land and ramp counts, colour sources, bracket by the app's own check, two-card combos, filler): `tests/deck-build-quality.test.ts` holds the bars, `scripts/eval-themes.mts` checks theme fit against EDHREC. A build keeps its notes with the deck (`settings.lastBuild`).

**Scanner:** after any change to recognition (`src/scanner/`, its thresholds or indexes) re-run `npm run scan:eval` and `npm run scan:real -- --live --device` (Brayden's photos in `data/scan-real`, not in the repo) and compare with [`docs/scanner.md`](docs/scanner.md). Cards added without asking must stay at **zero wrong**.

## Where things are

- `src/app/`: pages and `api/` routes. `src/components/`: `shell/` (frame, menu, toast), `deck/`, `decks/`, `collection/`, `add/`, `cards/`, `scanner/`, `offline/`, `share/`, `ui.tsx`.
- `src/lib/`: `cards/` (card data, lookups), `collection/` (stacks, places, wants, import, deck claims), `deck/` (builder, store, analysis; deck types in `loaded.ts`), `offline/` (outboxes, device deck model), `prices/`, `aesthetic/` (looks, art tags), `vibes/` (CLIP), `edhrec/`, `spellbook/`, `scryfall/`, `ingest/` (CSV and text), `nav.ts`, `money.ts`, `format.ts`, `errors.ts`, `background.ts`.
- `src/scanner/` card recognition; `src/db/` schema and client; `drizzle/` migrations; `public/sw.js`; `scripts/` (CI checks, benchmarks, index builders); `tests/`; `docs/` (one file per area, `design/` for the design system).
- The December 2026 audit (findings by area, with code locations) is in the project's shared files at `/mnt/project-files/audit-2026-12/`.
