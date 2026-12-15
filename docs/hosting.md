# Hosting MTG Deck Tutor on Vercel

This puts the app on a private web address (like `mtg-deck-tutor.vercel.app`) that you open on your phone or computer and install from there. Nothing to install on your computer, and every change merged into `main` goes live by itself.

**What it uses**

- **Vercel** (free Hobby plan): runs the app over HTTPS, which the phone camera scanner needs.
- **Turso** (free plan): a hosted SQLite database for your collection, decks and the card data. Added from inside Vercel.
- **A password** you choose (`APP_PASSWORD`), so only you can open your collection.

Both free plans are enough for one person. Turso's free plan allows 500 million rows read and 10 million rows written a month; the app is built to stay well under that (see [Limits](#limits)).

## Set it up (about 10 minutes)

1. **Import the repository.** Go to [vercel.com/new](https://vercel.com/new) and choose **Continue with GitHub**. Find **mtg-deck-builder** in the list and press **Import**. (If it isn't listed, choose *Adjust GitHub App Permissions* and give Vercel access to that repository.)
2. **Choose your password.** On the next screen, open **Environment Variables**. For *Key* type `APP_PASSWORD`, for *Value* type the password you want, and press **Add**. Then press **Deploy**. When it finishes, opening the site says it needs a database. That's the next step.
3. **Add the database.** In your new Vercel project, open the **Storage** tab and press **Create Database**. Pick **Turso**, accept its terms and the **Free** plan, choose the **Tokyo** region (closest to Australia, and where the app runs), and create it. When Vercel asks which projects to connect it to, keep this project and all environments ticked.
4. **Redeploy** so the app sees the database: open **Deployments**, press **⋯** on the top one, then **Redeploy**.
5. **Open the app.** Press **Visit** (or open the address shown on the project page), enter your password, and the first visit downloads Scryfall's card data by itself (a minute or two). Then import your Mythic Tools CSV as usual.

### Install it

- **iPhone (Safari):** Share → **Add to Home Screen**.
- **Android (Chrome):** ⋮ menu → **Install app** (or *Add to Home screen*).
- **Computer (Chrome or Edge):** the install icon at the right of the address bar.

Each device asks for the password once, then stays unlocked for a year. An app installed on an iPhone home screen keeps its own sign-in, so it asks once more the first time you open it from there. To lock a device again: **Settings › Sign out on this device**.

## Good to know

- **Updates go live by themselves.** Every merge into `main` deploys in a minute or two.
- **Card data refreshes itself.** Every night (23:00 UTC, about 9–10am in eastern Australia, an hour after Scryfall publishes, then again at 01:00 and 03:00 so a download that takes more than one run finishes the same day) Vercel's scheduler calls `/api/cron/cards`, which reads Scryfall's set list and downloads the cards when a new set shows up (its first previews), on a set's release day, or when the data is a week old. The same call checks the Commander banned list and Game Changers (a few small Scryfall requests, `src/lib/cards/format-lists.ts`) once a day and writes only the cards whose status changed, so a Wizards announcement shows up the next morning instead of with the weekly download. Quiet days cost a few small requests and no database writes. Opening Today still refreshes week-old data too, and has an *Update card data* button if it's ever more than two weeks old. `CRON_SECRET` (see [notifications](notifications.md)) locks this call to the scheduler too.
- **New artwork for vibes** is added by a GitHub Action every Saturday ([vibes](vibes.md#upkeep)); its commit deploys like any other.
- **Changing the password:** Vercel › Settings › Environment Variables › edit `APP_PASSWORD`, then redeploy. Every device has to unlock again with the new one.
- **Without a password or a database** the site stays locked and says which one is missing, rather than showing your collection to anyone.

### If Turso isn't in Vercel's Storage list

Create the database at [turso.tech](https://turso.tech) instead (sign in with GitHub, create a database in **Tokyo**, then create a token for it). In Vercel › Settings › Environment Variables, add `DATABASE_URL` (the `libsql://…` address) and `DATABASE_AUTH_TOKEN` (the token), then redeploy.

## Limits

- **Turso free plan:** if any monthly limit is passed the database is blocked until the month ends (or you upgrade to Developer, US$4.99/month). The app avoids the heavy reads: name search and the scanner keep card names in memory, Today's catalogue counts are stored after each sync, and each weekly card refresh writes about 200,000 rows. A 10,000-card import is about 20,000 writes.
- **Vercel Hobby:** each request can run for up to 5 minutes, which covers a 10,000-row import (about a minute against Turso) but not always the whole card download against Turso. So a card download goes in runs: each downloads for about three minutes, notes how far it got (`sync:resume` in `meta`), and the next run carries on from there. The *Update card data* button starts the next run by itself and shows how far it's got; otherwise the next Today visit (or the daily card check) does. A run that was cut off is noticed when its heartbeat (`sync:running`) is three minutes old. Uploads are capped at 4.5 MB, so the scanner shrinks bigger photos before sending them. The scan page's fast scanning files (about 37 MB made at build time into `public/scan-data/`, of which a phone fetches about 29 MB) are plain static files: each phone downloads them once and keeps them, so they cost no function time and no database reads.
- **Function storage (10 GB on Hobby):** every deployment (each push to `main` and each pull request commit) keeps a copy of every server function until it's deleted (30 days by default, sooner when over the limit; the last 3 are always kept). So nothing big may be packed into functions. The vibes artwork index, CLIP's text model and the scanner's picture index (about 110 MB) are left out on Vercel (`next.config.ts`): `scripts/server-data.mjs` puts them in `public/server-data/<hash>/` (production builds only) and the server fetches each once per instance from production, else from the exact commit on GitHub (the repository is public), checks its hash and keeps it in memory and `/tmp` (`src/lib/data-files.ts`). The database's native engine and the browser copies of the OCR engine are left out too. A function file read by path needs `outputFileTracingIncludes`; anything over a few MB should go this way instead. `LEAN_FUNCTIONS=1 npm run build` builds the Vercel way locally, then `npm run size:functions` shows what each function carries: about 3 MB per page and 45 MB for the scanner (it was 40 MB and 150 MB, with vibes routes at 105 MB).
- **Speed:** the app runs in Vercel's Tokyo region (`vercel.json`) next to a Tokyo Turso database. If the database is somewhere else every query crosses an ocean, so pages get slow; create it in Tokyo, or change `regions` in `vercel.json` to match where it is.

## Running it yourself instead

Anywhere that runs Node 22 works: `npm ci && npm run build && npm start` with `APP_PASSWORD` set, and `DATABASE_URL` pointing at a file on a persistent disk (`file:/data/mtg.db`) or at Turso. `NEXT_OUTPUT=standalone npm run build` produces a self-contained server in `.next/standalone` for Docker-style hosts.

| Variable | Needed | What it does |
|---|---|---|
| `APP_PASSWORD` | On any hosted copy | The password. Without it the app is unlocked locally and locked shut on Vercel. |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | On Vercel | Set by Vercel's Turso integration. |
| `DATABASE_URL`, `DATABASE_AUTH_TOKEN` | Optional | Any libSQL database (`libsql://…`) or file (`file:…`); wins over the Turso pair. |
| `AUTH_SECRET` | Optional | Extra secret mixed into the session signature; changing it signs every device out. |

## Two-step sign-in (optional)

Settings › Two-step sign-in makes a key for your authenticator app (iPhone Passwords, Google
Authenticator, 1Password...) and checks a code from it. Then add the key in Vercel as
`TOTP_SECRET` and redeploy: unlocking then asks for the password and a six-digit code, and every
device signs in again once. To turn it off (a lost phone, say), delete `TOTP_SECRET` and redeploy.
Code: `src/lib/totp.ts`, `src/app/unlock/route.ts`.
