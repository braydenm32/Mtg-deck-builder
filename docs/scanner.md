# Card scanner

_Built 2026-11-15. Scope: scan a card with a phone camera (or photos), recognise the exact printing, add it to the app's own collection._

## Approaches considered

| Approach | Verdict |
|---|---|
| **OCR of the name + collector line, then Scryfall data** | ✅ Chosen. Works offline against our own card database, needs no training data, and the collector line ("086/269 R · AKH • EN" on 2015-2022 cards, "R 0189 · FRA • EN" since 2023) names the exact printing. |
| **Image matching only** (perceptual hash of the photo vs every printing's image) | Tried (16 Nov): plain hashes (pHash, colour layout) name only 11 of 20 real photos even against 6,000 printings. Too weak on their own. |
| **Picture first, text for the edition** (image network embedding + an index of every printing) | ✅ Added 16 Nov, the way scanner apps such as Mythic Tools work (artwork, then set symbol / collector number for the exact printing). An ImageNet MobileNetV3-Small turns the art into 576 numbers; against all ~111k printings it names 16 of 20 real photos outright, much faster than reading. Reprints with the same art can't be told apart by picture, so the collector line still decides the edition. See "Recognising by picture". |
| **Training our own model** (card detector, or an embedding tuned for foil sheen and glare) | Not yet. A learned whitening on synthetic foil/glare copies gained about one photo in 20; real fine-tuning needs a GPU-sized job. The index format takes a new network without code changes. |
| **Vision LLM** (send the photo to a model) | Not now: costs per scan and needs an API key. Easy to add later as another recogniser for cards OCR can't read. |
| **Commercial scanner apps' databases** | Not available to us, and the point is to not depend on other apps. |

## Pipeline

1. **Find the card** (`geometry.ts`, in the browser): the page draws a card-shaped guide. Every ~200 ms it looks for the card's four edges near the guide: brightness steps along each side, a small Hough vote for straight lines, and the *outermost* well-supported line wins (inside a card there are other long straight edges: border to frame, frame to art box). The card is flattened to 630×880 with a perspective warp and recognised on the phone (see "On the phone"); where that isn't available, it captures once the corners hold still for ~0.6 s and sends that JPEG.
   - **Anywhere in a photo** (`locate.ts`): uploaded photos, and camera frames where the card isn't in the guide, are searched whole. The table is modelled from the frame's edges as a smooth brightness surface (so uneven light doesn't count), pixels that differ in brightness, colour or detail are marked, small gaps closed, and each blob is scored on card shape, solidity and size. Paper notes and fingers lose on shape. The edges are then fitted in a crop around the winning blob (taking the line *nearest* the blob's outline, since it already traces the card), and the blob's own rotated rectangle is used if the fit disagrees.
   - **Things touching the card** (9 Dec): a fingertip, a note under the card or lint on the cloth joins the card's blob and skews its rectangle. When the blob isn't a clean card shape (score under 0.75), its *solid body* is also measured (`solidRect`: the blob is rotated to a few angles and the longest run of full-depth rows and columns kept, which drops protrusions). Both readings go through the edge fit and the larger fitted card wins, because the solid body of a black-bordered card on dark cloth is often just the frame inside its border; an unfitted solid body is only trusted when it scores as a card.
   - **Held in the hand** (`detectHeld` in `capture.ts`): the guide fit is kept when its outline has a card's proportions (within 5%); otherwise the whole-frame search is tried and the better-shaped outline taken, leaning towards whichever agrees with the last frame so the outline doesn't flip between two readings of a card that isn't moving.
2. **Recognise the picture** (`artnet.ts`, `artindex.ts`, see below). When one card clearly wins, its name is settled: skip to step 4 and read only the collector line (stopping at the first read that names one printing and the language), then step 6. A picture-only match is added without asking only when the collector line or the title agrees, or the picture is very clear; otherwise the card is read as below and the picture's guess kept unless the title clearly says another card.
3. **Read the name** (`identify.ts`): OCR the title band as a block of lines using the per-pixel *minimum* of R, G, B (keeps light names on coloured bars readable), and if that isn't a confident match, the tight title bar as one line using luma. Then upside down if both fail.
   **Match the name** (`names.ts`): every line is aligned against all ~39k card names with an edit distance that's cheap for junk after the name (mana symbols), costlier for junk before it, and lenient on OCR's usual swaps (l/I/1, O/0, rn/m). Double-faced cards match on either face.
4. **Read the collector line** (`collector.ts`): OCR bottom-left, parse number, set total, rarity, set code and language, fixing letters read as digits. If it doesn't parse, two slightly shifted regions are tried and what each got right is merged. A set code that doesn't exist is retried as its look-alikes ("C91" → C21, "WADR" → WAR), and "ID"/"IP" read as "JP". If set + number resolve to a printing, that's used to confirm or overrule a shaky name read; when the title can't confirm it (a Japanese card), the picture has to.
5. **Older cards** (no set code, 1993-2014 frames): the copyright line along the bottom ends in "78/143" and carries the print year. Cards numbered 78 in sets whose numbering runs to about 143, printed within a year of it, are the candidates; the readable title picks one, or else the picture does (art-weighted hash plus a coarse colour layout, so it works for foreign-language cards too). If the title and the number disagree, whichever card looks more like the photo wins.
6. **Pick the printing**: every printing of that card is scored by collector-line agreement plus how much its picture looks like the photo. With the picture index that's the art similarity (printings within 0.06 of the best count as the same art, so scan-to-scan colour differences don't pick the edition; since 20 Dec printings that share Scryfall's artwork id share their best similarity outright, because each frame crops the art box a little differently and the index's order among them is noise; the copyright line's number and year count for older cards); only when same-art printings still tie, and for cards read without the index, the photo's perceptual hashes (whole card and art box) are to Scryfall's image of that printing, with a slight preference for regular printings over The List, promos and Secret Lair copies of the same art. The whole card's colour layout also counts, which separates same-art reprints with different borders (Unlimited's white border vs a modern frame).
   **Look-alike printings** (20 Dec, `editionCheck`): before a card is added without asking, the printing picked must be told apart from every other printing of the card with the same artwork, by something other than the picture. For each one, any of: the collector line (or an older card's number) reads as this printing's and not the other's (0.45 or more apart in collector score: a set code or a number the other doesn't share); a modern collector line with this printing's set code was read and the other printing is older than such lines (Conspiracy's Lace with Moonglove against Lorwyn's); on an older card, the copyright line's year fits this printing and not the other (Fourth Edition's "1995" against Fifth's 1997), unless the picture matched the other clearly better (by 0.1), because one misread digit names another year (Legends' Lady Orca read its "1994" as "1998", Anthologies' year); or, on the server, Scryfall's pictures of the two differ (frame, border colour: look distance 12 or more, `lookDistance`) and the photo is clearly nearer this one (by 6 or more). Otherwise the scan asks which printing it is (`ask: "edition"`), with the likely one picked. The List's copies and promo copies (prerelease, promo pack) print the original's set code and number (`printedLine`): only a small mark bottom left or a stamp on the art differs, which nothing here reads, so a card that has one always asks (`ask: "list"` or `"promo"`), with the regular printing first, on the phone as well as on the server. A card that reads as another language isn't asked about its List copy (the List is English only). The recogniser always reports these as a question. Whether the person is actually asked is a Scan setting, "Ask about promo and List copies" (`askTwins`, off by default): off, the Scan page adds the regular printing, which the recogniser lists first, as the scanner did before, so scanning doesn't stop for about one modern card in ten; on, it asks. Edition questions (`ask: "edition"`) always ask. (`ASK_ABOUT_TWINS` in `identify.ts` can stop the recogniser raising the List or promo question at all.)
   **Two readings, two cards** (20 Dec): when the title reads clearly as one card and the collector line as another (one misread digit: "158" for "155" names Implement of Improvement instead of Implement of Combustion), the line no longer wins because the two names share words. The picture decides which card it is, and the card is added without asking only when the picture clearly shows it; otherwise the scan asks.
7. **Language**: as printed on the collector line; else English if the title reads as the English name; else unknown (the card was identified, but its title isn't English). Any non-English code is checked against the title first: if the title reads as the English name (0.7 or better), the code was misread ("SLP • EN" once read as Spanish) and the card asks instead of saving the wrong language. The card database only holds English printings, so a Japanese card is saved as its English printing with `lang: "ja"`.
8. **Decide**: "matched" when the name is confident (or the collector line plus the picture vouch for it), one printing clearly wins, the language is known, and the photo looks like that card; "uncertain" otherwise; "not-found" when nothing is readable.

Full recognition runs on the server (`POST /api/scan`): the phone uploads one ~100 KB JPEG, and the same code is what the tests and `scan:eval` measure. Since 9 Dec the phone settles most cards itself first and only sends the hard ones (next section). By hand, a card whose edges aren't at the guide (held smaller, bigger or to one side) is also taken when a whole card-shaped outline at least 30% of the frame's height is found anywhere, and a little hand tremor (3% of the guide's width per frame) still counts as holding still. Tesseract.js and its English model are installed from npm, so nothing is fetched from a CDN at runtime.

## On the phone (fast scanning, 9 Dec)

Why: Brayden's main complaint was speed ("Mythic Tools is MUCH faster"). Profiled end to end, a scan took 2.5-4 s per card, and little of it was recognition: ~0.6-1 s waiting for the card to hold still, then an upload, a cold server function and a database round trip in Tokyo, and the next card had to wait for the save.

- **What runs on the phone** (`src/components/scanner/device.ts`): the art network and picture index in a Web Worker (`art.worker.ts`), Tesseract.js in its own worker, and a compact list of what each indexed printing is (`src/scanner/devicecards.ts`, `scanner-data/art-cards.bin`, 4.2 MB: name, set, number, rarity, year, finishes and whether the artwork was printed only once, for the index's 110,978 printings, in the index's order). No card database is needed on the phone.
- **Files** (`src/components/scanner/scan-data.ts`): `scripts/scan-assets.mjs` (runs before `npm run dev` and `npm run build`) copies the network, index, card list and Tesseract's worker, WebAssembly core and English data into `public/scan-data/`, each file in a folder named after its own contents (the reader's files in one named after theirs), and writes `manifest.json`. The phone fetches them once (about 22 MB, plus about 7 MB for the reader), keeps them in the `tutor-data-v1` cache, and after an update fetches only the files that changed (usually the 4 MB card list; for the index see "Rebuilding"); the service worker serves the reader's files from the same cache, so it also works offline. Nothing is downloaded while the browser's data saver is on. Settings shows one line of status (`deviceNote`).
- **Getting them early** (20 Dec): the download starts when the Scan page opens, not once the camera is live, and, on Wi-Fi, a few seconds after any page of the app has settled (`OfflineSupport`; "Wi-Fi" is the browser saying `wifi` or `ethernet`, or only that the connection is fast; iPhones say nothing, so there it waits for the Scan page). Files come in 2 MB pieces (HTTP ranges), each kept as it arrives, so a download cut short carries on where it stopped. A scan never waits for it: until the files are there, the server reads every card.
- **Kept warm** (20 Dec): the recogniser starts once and stays ready for 3 minutes after leaving the Scan page, so Scan → Collection → Scan doesn't load 22 MB from the cache and start both workers again. While the workers start, the card list's lookups are built, and once they're up one blank picture match and one read are done, so the first real card doesn't pay for them. The list of every card name (for the title read below) is built a second later.
- **The quick path** (`identifyQuick` in `identify.ts`) answers only when it is certain, with the same rules the server uses for adding without asking, or stricter. It never settles on the picture alone. When the picture is sure:
  - **Modern cards** (a look-alike printing from Magic 2015 on): the collector line must read and name one of that card's same-art printings and the language. One crop of the collector line and one retry, about 150-400 ms in all. On the first look at a card the first crop is read while the picture is being matched (they run in different workers).
  - **Older cards** (20 Dec, `quickOldFrame`): the edition is settled when the printing the picture matches has artwork no other printing has (`uniqueArt`: one printing per Scryfall illustration id in the card database, bit 7 of the card list's flags) and beats the card's other printings by 0.1, or when the copyright line's number and year ("© 1993-2003 … 78/143") fit exactly one of the card's printings and that one looks like the photo (a ★ foil twin or a List copy with the same number means it isn't settled). Shared artwork whose look-alikes all came out before Exodus (June 1998, the first set with numbers) isn't read at all: nothing on the card tells those printings apart, so it goes to the server straight away. The bottom-left corner is read first: a modern collector line there (a reprint newer than the card list) leaves it to the server. The language must come from the title reading as the English name (0.7 or better); a foreign or unreadable title goes to the server, which asks.
  - When the picture isn't sure (20 Dec, `quickByTitle`, the first two steady looks at a card only): the title is read against every card name in the card list, and the card is settled only when it reads as one card (0.8 or better), the collector line names a printing of that same card in English, and the picture backs it (one of that card's printings among the closest pictures, at 0.4 or better). Glare can hide the art completely: then only a title of 0.9 or better will do, and no other printing of the card in that set may be one misread digit away, and the rarity letter must agree.
  - A card with a List or promo copy that prints the same line, or one whose edition nothing read tells from a same-art reprint (above, "Look-alike printings"), isn't added: the phone asks right away which printing it is (the server could tell no more), with the regular printing picked, so it costs a tap but no wait.
  - Everything else comes back with a reason: `picture` (not sure), `unread` (line didn't read; `blank` when nothing like a line was there), `old-frame` (an older card it couldn't settle), `disagrees` (the line names something else, or a foreign code on an English title).
- **Looks** (`Scanner.tsx`): there is no wait for stillness. The first look starts once the card is calm for two frames or four frames after it appears, and up to three looks run within 1.5 s, each on a fresh frame. After a look that knew the picture but not the line, the next look assumes the outline was the frame inside a black border and grows it (`growQuad`).
- **To the server** when the phone can't settle it: straight away for `disagrees`, after two looks for old-frame or blank cards, otherwise after three looks or 1.5 s. It sends its best frame (the one whose picture matched best, else the sharpest steady one), and only when the card is steady or its picture was known, so a card being waved about doesn't produce junk suggestions. The server function is warmed when the page opens (`GET /api/scan`).
- **Saving** happens in the background, so the next card can be read while the last one saves. The phone's list has no prices; `POST /api/scan/printings` fetches them (and the full printing rows) by Scryfall id afterwards.
- **One card, one scan**: each card in view is an "appearance"; a new one starts when the view empties or the scene changes a lot (`sceneThumb`/`sceneChange`, light changes and nudges don't count). An appearance is added at most once, however many looks or answers it gets.
- Without the files (old browser, data saver, download failed) everything works as before through the server.
- `localStorage["scanner.debug"] = "1"` logs each look, its reason and timing to the console.

Measured in headless Chromium on the build machine (`scripts/scanner/live-timing.mts`: fake camera at 1080×1920 playing eleven of Brayden's photos, each sliding in blurred and then held with hand tremor; time from the card appearing to "Saving" or to a question). 20 Dec, three passes per build, the old and new builds run one after the other on the same machine, which is shared and noisy:

| Card | 9 Dec build | 20 Dec build |
|---|---|---|
| Scouring Swarm, Frodo, Glint-Sleeve Siphoner (modern frame) | 0.78-1.59 s, on the phone | 0.64-1.13 s, on the phone |
| Spark Double (Japanese) | 1.18-1.71 s, server asks | 1.30-1.45 s, server asks |
| Nazgûl Battle-Mace (foil, glare over the art) | 3.0-3.8 s, server asks | 1.14-1.19 s on the phone (2 of 3); once 3.9 s, server asks |
| Gandalf of the Secret Fire (foil, glare) | 2.7-3.3 s, server (asked 2 of 3) | 1.19-2.26 s, on the phone (3 of 3) |
| Exhibition Tidecaller (foil, title unreadable) | 3.5-4.6 s, server asks | 4.3-4.6 s, server asks (the title read costs a little) |
| Blind Obedience (2013 frame, copyright line) | 2.35-2.55 s, server | 1.03-1.18 s, on the phone |
| Ashnod's Cylix (1994, artwork in one printing) | 1.48-1.61 s, server (asked 2 of 3) | 1.63 s on the phone once; 2.2-2.7 s server otherwise |
| Icy Manipulator (Unlimited, artwork shared with Alpha to Fourth) | 2.57-3.04 s, server | 2.66-2.94 s, server |
| Worship (Urza's Saga, black border on dark cloth) | 1.58-2.06 s, server asks | 1.95-2.24 s, server asks |

Earlier passes the same day gave the same picture. The phone is ready about 2.2-2.4 s after the Scan page opens, or 1.6 s when the files were fetched before. Nothing here was measured on a real phone; a phone's processor is slower than that machine's, so expect 0.5-1 s on modern cards and proportionally more elsewhere.

The look-alike rules (20 Dec evening, "Accuracy" below), timed the same way: the morning's build, then the evening's, three passes each, one after the other on the same shared machine. Time per card didn't get worse; the change is in how some cards end:

| Card | 20 Dec morning | 20 Dec evening |
|---|---|---|
| Scouring Swarm, Frodo (modern frame) | 0.56-1.42 s, on the phone | 0.63-1.14 s, on the phone |
| Glint-Sleeve Siphoner (has a promo copy) | 0.99-1.37 s, added on the phone | 0.81-1.22 s, asks on the phone which printing |
| Spark Double (Japanese) | 1.23-1.43 s, server asks | 1.22-1.85 s, server asks |
| Nazgûl Battle-Mace (foil, glare) | 1.01-1.34 s on the phone (2 of 3); once 6.0 s, server asks | 1.25-2.56 s on the phone (2 of 3); once 5.6 s, server asks |
| Gandalf of the Secret Fire (foil, glare) | 1.68 s on the phone once; 3.5-3.7 s, server asks | 1.30-1.35 s on the phone (2 of 3); once 4.3 s, server |
| Exhibition Tidecaller (foil) | 3.7-5.6 s, server asks | 4.0-5.3 s, server asks |
| Blind Obedience (2013 frame) | 1.14-1.29 s, on the phone | 0.96-1.32 s, on the phone |
| Ashnod's Cylix (1994) | 1.55 s on the phone once; 1.8-1.9 s, server asks | 1.11 s on the phone once; 2.2-2.3 s, server (added once) |
| Icy Manipulator (Unlimited) | 2.8-3.0 s, server (asked 2 of 3) | 2.0-3.5 s, server asks (3 of 3: Alpha to Fourth Edition share the art) |
| Worship (Urza's Saga) | 2.4-5.0 s, server asks | 1.7-2.8 s, server asks |

Again, nothing was measured on a real phone.

## Recognising by picture

Why: reading the title takes two or more OCR passes (four upside down), foils, worn or foreign titles defeat it, and ranking printings by picture meant downloading up to 40 Scryfall images per scan. A picture-first scan makes one network pass and one search, then reads only the collector line.

- **Network** (`src/scanner/artnet.ts`, weights `scanner-data/art-net.bin`, 1.8 MB): Keras's MobileNetV3-Small with ImageNet weights (Apache 2.0), no top, average-pooled to 576 numbers, at 160x128. Batch norm is folded into the convolutions and weights stored as float16 by `scripts/scanner/export-art-net.py`. It runs in plain TypeScript, no native code or WebAssembly, so the same code runs on the server, in Node scripts and on the phone: about 45-75 ms per card on one core. A test checks it against the Keras original (`tests/fixtures/art-net-ref.json`).
- **Input**: the art box (`ART_REGION`) of the flattened card, resized to 160x128. Index images are Scryfall's small (146x204) scans, the photo's card is cropped at full size (better: 16 of 20 real photos named instead of 15).
- **Index** (`src/scanner/artindex.ts`, `scanner-data/art-index.bin`, 16 MB): every printing in the card database with a picture (110,801 on 16 Nov, 110,978 since the first weekly update on 20 Dec). Each is square-rooted, centred, whitened and cut to 128 principal components, then stored as int8 with its Scryfall id. Search is a straight dot product over all of them (~30 ms).
- **Sure**: the best card (printings grouped by front face, so an art-series "X // X" isn't a rival) scores at least 0.5 cosine and beats every other card by 0.1. Then the collector line is read for the edition and language. On 3,000 blurred, glared, colour-cast and foil-tinted copies of random printings, about 1 in 100 "sure" answers named the wrong card, so a picture-only answer is added without asking only when the collector line agrees (set or number), the title reads as the card, or it's very clear (0.65 and 0.15 ahead: about 1 in 900 wrong on those copies). If the collector line names another card, it's read in full.
- **Not sure**: read as before, with the picture as a second opinion: a shaky title read that is also one of the five closest pictures counts as a good read, and the picture replaces the image downloads when ranking printings.
- **Upside down**: tried only when upright isn't sure, and only a sure match counts that way up.
- **Rebuilding** (`npm run scan:index`, with `NODE_USE_ENV_PROXY=1` behind a proxy): downloads any missing small images to `data/art-thumbs/` (1.7 GB from scratch), embeds new printings in worker threads (features cached in `data/art-features.bin`), recomputes the whitening and writes the index. About 30 minutes from scratch on 4 cores, a minute or two after a new set. It then rewrites the phone's card list (`npm run scan:cards` does that step alone); the two files are a pair, which a test checks. Printings newer than the index are still found by reading them.
- **Weekly update** (20 Dec, `.github/workflows/scanner-index.yml`, Saturdays): downloads the card data, then `npm run scan:index -- --append` adds only the printings the index doesn't have yet, made with the index's own whitening (mean, projection and scale kept), so nothing else changes; then `npm run scan:cards` and the tests, and it commits only what changed. The rows added since the whitening was computed are also kept on their own in `scanner-data/art-added.bin` (144 bytes a printing; header `whitening`), and the manifest lists it with the new index's `builtAt` and checksum: a phone holding any earlier index of that whitening rebuilds the new one from it (`mergeArtIndex`, byte for byte, checked with SHA-256) instead of downloading 16 MB again. On 20 Dec it added the 177 printings released since 16 Nov (26 kB of rows) in 9 s; the card download takes about half a minute. A full rebuild (without `--append`) computes a new whitening, empties `art-added.bin`, and costs every phone the whole index again: keep it for a new network or a big drift. The card list is stamped with the index's time, so an unchanged one is byte for byte the same.
- Without `scanner-data/art-index.bin` (or with a broken one) the scanner logs a warning and reads every card as before.

## Saving to the collection

- Sure matches are added straight away with the sticky finish/condition/location, and an "Added X · Undo" toast. Undo uses `POST /api/scan/undo`, which lowers that stack by one.
- **Finish** (`src/scanner/finish.ts`): about half of all printings are made in only one finish (foil-only Secret Lairs and collector-booster cards, non-foil-only older sets). For those the printing settles it, whatever the Foil toggle says, and the toast says so ("only made in foil"). Otherwise the toggle decides, or, on **Auto**, the camera (below). A sure match is only held for review when the toggle's finish isn't made for that printing and the printing comes in more than one (e.g. Etched on, but only non-foil and foil exist).
- Unsure scans queue below the camera with the card image, a printing picker, a "Wrong card?" name search, the finish and the language (which must be picked when the scanner couldn't tell). Adding from there counts as confirmed (`printingConfidence: "exact"`), unless the chosen finish doesn't exist for that printing, in which case it's saved as `"guessed"`.
- The session tray lists everything added this visit (kept in the tab's session storage, so Back doesn't lose it) with Fix and Remove. Cards waiting to check are kept on the device (see "More than adding").

## More than adding (Dec 2026)

- **Cards you already own** (Scan settings, "Cards I own"): each card scanned is looked up (copies, where they are, decks holding one), moved to the chosen box, or pulled into a deck. Nothing is added. `GET /api/scan/owned` looks up; `POST /api/scan/owned` moves (`moveScannedCopy`: the copy picked is a real card before a proxy, then the printing and finish scanned, one no deck is using, then the language, never one already in the box; through `moveItem`, so decks keep their copies) or pulls (`pullScannedCopy`, as "Scan into a deck" without the add), through `once()` and the collection outbox (`src/lib/collection/scan-owned.ts`). Undo: a move of one copy back, or the deck row out. The same sure-match rules decide what's done without asking; an unsure scan asks as before ("Move SLP #12").
- **Choosing the box**: the place is a picker of your boxes and binders with "A new box or binder…" (a name that differs only in capitals or spaces is taken as the box you have). `/scan?loc=<box>` sets it; a box's page in Collection links there ("Scan cards into this box"), and so do its label's QR code and NFC tag, which open that page.
- **Cues**: the Scan page loads once what your decks are missing (as the deck pages count it) and the want list (`loadScanCues`, src/lib/collection/scan-needs.ts). Each scan looks the card up on the phone, with no request per card: its line says "Elas il-Kor needs it" or "On your want list", and the sound is a rising pair instead of the chime. A copy at or above US$30 (the deck builder's "far too expensive" line) shows "Worth …" and plays three rising notes once its price is known (the phone's card list has none, so that's after the price lookup that already follows each scan). All under the existing "Sound and buzz" setting; prices hidden means no valuable cue.
- **To check survives closing the app**: unsure scans and their pictures are kept in IndexedDB beside the offline scans (`src/lib/offline/scan-store.ts`, store `review`) and come back when Scan opens, marked "(from last time)", with Clear (and Undo).

## Foil from the camera (finish setting "Auto")

`src/scanner/foil.ts`. A still photo can't tell foil from ink, but a moving card can: as it tilts, foil's rainbow sheen sweeps across it and the *colour* of each spot changes, while glare on a non-foil card only makes spots brighter and paler. The live loop keeps a small flattened 60x84 view of the card every frame (`FoilWatcher`, at most 16 views, dropping the most repetitive); when a scan comes back for a printing made in more than one finish, the views are judged:

1. Line each view up with the others (shift and a few % of scale: hand-held edge fits wobble).
2. Even out exposure and white balance per channel, measured on the dimmer half of the pixels (glare only brightens).
3. In linear light, take each 4x4 cell's chromaticity and how far it moved from the cell's median over all views in a way glare (scaling towards grey) can't explain. Skip dark, clipped, much darker (a finger) and detail-mismatched (something in front) cells, and take off the shift shared by the surrounding 7x7 cells (the phone's tone curve shifts whole regions).
4. "foil" when, in its top-quarter view, at least 6% of cells changed colour; "non-foil" only when nothing changed at all (not even the phone's shifts) across at least 6 views while the light moved; "unsure" otherwise.

By hand: if it's unsure when the scan returns, the camera says "Tilt the card a little" and keeps watching for up to 2.5 s. Still unsure: the card waits in "to check" with only "Is it foil?" to answer.

Tuning: Brayden's 5 tilt videos (16 Nov, room light, hand-held; in the project files, `scan-real/tilt/`): of the 3 foils, 2 were called foil and the subtlest one asked; both non-foils asked. None were wrong. On simulated footage (tests) it never calls a non-foil foil or a foil non-foil. It asks often: Auto is opt-in, and the default stays the Foil toggle.

## Scanning tower

`src/scanner/tower.ts`, setting "Scanning tower". For a 3D-printed tower where the phone looks straight down, each card slides in at about 15 degrees about 70 mm from the camera, drops to about 155 mm and lies on the pile until the next lands on it.

- No guide: the top card is found anywhere in the frame (tracked near where it was last frame, else searched for).
- `TowerTracker` reads a card once it has lain still for 3 frames *after the pile changed* (different content, a big move, or the card gone for 2+ frames). So an identical copy landing on its twin is still read, and one missed detection doesn't read the same card twice.
- Cards are numbered as they land (#1, #2, ...). Unsure ones don't stop scanning: they queue in "to check" with "Card 7 in the tower", so they can be found in the pile.
- Reads can overlap (the next card can land while one is still being read); saves are queued one at a time.
- Foil: the slide and drop give only a few clean views, so on Auto, when it's unsure, it flashes the phone's torch for a moment on the landed card (moving the light instead of the card), where the browser can switch the torch (Chrome on Android). The torch can also be kept on with the Torch button.
- Checked on a simulated tower video in Chromium (fake camera): 3 cards per pass read once each, including the identical copy. Not yet run on the real tower.

## Accuracy

`npm run scan:eval [clean|normal|hard] [count]` downloads a fixed varied sample of 120 cards from Scryfall once, fakes phone photos (tilt, perspective, scale, table backgrounds, uneven light, colour cast, noise, blur, JPEG), and runs the full recogniser against your local database.

| Profile | Right card | Exact printing | Added without asking | Wrong printing among those |
|---|---|---|---|---|
| normal (1080p), 9 Dec | 98.3% | 98.3% | 90.8% | 0 |
| hard (720p, more blur/tilt), 9 Dec | 100% | 98.3% | 80.8% | 0 |

The 9 Dec changes left these as they were, except one normal-profile card that now asks because its language code was misread (109 added instead of 110).

`-- --device` also tries the phone's quick path first (with the phone's card list and name list), as the scan page does, and counts what it settled; `-- --old` uses a second sample of 150 older cards (70 from 2003-2014 frames, 45 from 1997-2003, 35 from 1993-1997, in `data/scan-eval-old`). The 9 Dec sample wasn't kept, so 20 Dec numbers are on a fresh sample of 120, before and after that day's changes:

| Sample, profile | Right card | Exact printing | Added without asking | Wrong among those | Settled on the phone (9 Dec → 20 Dec) |
|---|---|---|---|---|---|
| 120 varied, normal | 118 | 116 | 112 | 1 | 84 → 95, the same 1 wrong |
| 120 varied, hard | 119 | 111 | 92 | 2 | 11 → 20, none wrong |
| 150 older, normal | 148 | 146 | 112 → 113 | 1 | 0 → 60, none wrong |
| 150 older, hard | 149 | 145 | 99 | 1 | 0 → 48, none wrong |

Until 20 Dec the fresh samples showed wrong adds that had been there since 9 Dec (Jace, Vryn's Prodigy from The List added as the Magic Origins card; Lace with Moonglove from Conspiracy added as Lorwyn's; Implement of Combustion added as Implement of Improvement; Blinkmoth Nexus from Modern Masters added as Double Masters'; Bird Maiden from Fourth Edition added as Fifth's). The causes, and what changed (pipeline step 6 above, "Look-alike printings" and "Two readings, two cards"):
- **The List and promo copies** print the original's set code and number. Nothing read tells them apart, and the picture matched whichever Scryfall scan happened to be closer. They now always ask, the regular printing picked (`ask: "list"` / `"promo"`).
- **Same art in another frame** (Lace, Blinkmoth Nexus): the picture index's similarity differs between frames by more than between photos (Lorwyn's crop scored 0.82, Conspiracy's 0.68, for a photo of the Conspiracy card), so the wrong frame won. Printings with the same artwork now share their best similarity, and the edition must be settled by the line, the year or a clear difference in how the whole card looks (`editionCheck`), or the scan asks.
- **One misread digit** (Implement, "158" for "155"): a collector line naming another card overruled a clearly read title whenever the two names were alike. Now the picture decides between them, and a card is added only when it clearly shows one.
- **Identical old reprints** (Bird Maiden, Fourth and Fifth Edition: same art, frame and border) were picked by noise in the perceptual hash. Only the copyright year tells them apart: the scan goes by it when it reads (and the picture doesn't argue), and asks when it doesn't.
- Found along the way: Mana Abundance (Mystery Booster 2's playtest card keeps the first card's copyright year, 2019; the year now counts only for cards from before collector lines), Goblin Wardriver (Mirrodin Besieged added as its List copy), Fecund Greenshell (the extended-art copy shares the artwork), Lady Orca (Legends' "1994" read as "1998", Anthologies' year).

**Samples you can run again** (20 Dec): `npm run scan:eval -- normal --device --sample=varied-a` reads `scripts/scanner/samples/varied-a.json` (or draws a fresh one from Scryfall and saves it there under that name), and each card's fake photo comes from its own seed (`--seed=`, default 42), so the same command gives the same photos whatever else is in the sample. `--out=file.jsonl` writes one line per card (what it was, what was read, what it asked); `--fetch` only downloads the pictures. Saved: three varied samples of 120 (`varied-a/b/c`), three older ones of 150 (`old-a/b/c`), and targeted sets written from the local card database by `npx tsx scripts/scanner/eval-sets.mts`: `twins` (20 cards with their List copies), `promo-twins` (12 with a promo copy that prints the same line), `near-names` (15 pairs of cards in one set whose names differ by a word, a few numbers apart), `same-art` (30 cards whose artwork is in several printings), `mixed-frame` (20 with the same art in an old and a modern frame), `old-core` (30 Alpha to Fifth Edition reprints), and `seen-wrong` (the five above and their twins).

20 Dec, before (the code as of that morning) and after, `--device`, seed 42; "asked about a look-alike" counts the scans that ask which printing because of a List copy, a promo copy or a reprint with the same art:

| Sample, profile | Cards | Exact printing | Added without asking | Wrong among those | Settled on the phone | Asked about a look-alike (after) |
|---|---|---|---|---|---|---|
| varied-a-normal | 120 | 116 → 115 | 111 → 87 | 1 → 0 | 91 → 73 | 32 |
| varied-b-normal | 120 | 113 → 113 | 107 → 91 | 4 → 0 | 89 → 75 | 23 |
| varied-c-normal | 120 | 116 → 116 | 111 → 89 | 3 → 0 | 96 → 77 | 30 |
| varied-a-hard | 120 | 112 → 115 | 91 → 68 | 2 → 0 | 14 → 11 | 48 |
| varied-b-hard | 120 | 110 → 109 | 85 → 69 | 1 → 0 | 14 → 12 | 39 |
| varied-c-hard | 120 | 113 → 113 | 86 → 66 | 0 → 0 | 13 → 12 | 48 |
| old-a-normal | 150 | 145 → 144 | 121 → 96 | 0 → 0 | 58 → 58 | 36 |
| old-b-normal | 150 | 142 → 144 | 100 → 89 | 0 → 0 | 50 → 50 | 37 |
| old-c-normal | 150 | 147 → 144 | 112 → 89 | 0 → 0 | 47 → 47 | 38 |
| old-a-hard | 150 | 144 → 139 | 90 → 63 | 0 → 0 | 40 → 40 | 55 |
| old-b-hard | 150 | 144 → 143 | 79 → 54 | 1 → 0 | 35 → 35 | 62 |
| old-c-hard | 150 | 146 → 146 | 96 → 77 | 2 → 0 | 48 → 48 | 55 |
| old-core-normal | 30 | 26 → 27 | 15 → 6 | 1 → 0 | 0 → 0 | 18 |
| old-core-hard | 30 | 26 → 26 | 11 → 5 | 1 → 0 | 0 → 0 | 13 |

Targeted sets:

| Sample, profile | Cards | Exact printing | Added without asking | Wrong among those | Settled on the phone | Asked about a look-alike (after) |
|---|---|---|---|---|---|---|
| twins-normal | 40 | 21 → 21 | 26 → 0 | 11 → 0 | 17 → 0 | 39 |
| twins-hard | 40 | 19 → 19 | 7 → 0 | 2 → 0 | 2 → 0 | 36 |
| promo-twins-normal | 24 | 13 → 12 | 23 → 2 | 10 → 0 | 21 → 2 | 22 |
| promo-twins-hard | 24 | 14 → 12 | 15 → 0 | 7 → 0 | 5 → 0 | 24 |
| near-names-normal | 30 | 30 → 30 | 23 → 20 | 0 → 0 | 11 → 11 | 6 |
| near-names-hard | 30 | 29 → 29 | 14 → 11 | 0 → 0 | 0 → 0 | 12 |
| same-art-normal | 30 | 30 → 30 | 30 → 28 | 0 → 0 | 27 → 25 | 2 |
| same-art-hard | 30 | 30 → 30 | 24 → 20 | 0 → 0 | 4 → 4 | 9 |
| mixed-frame-normal | 20 | 20 → 20 | 19 → 15 | 0 → 0 | 8 → 8 | 5 |
| mixed-frame-hard | 20 | 18 → 17 | 14 → 10 | 0 → 0 | 1 → 1 | 10 |

**No wrong card added without asking in any after run** (1,988 simulated scans over both profiles, and the 40 runs of Brayden's photos below). Every correct add that now asks does so because of a look-alike printing, none for another reason, and the printing it picks first is the right one in about 88% of those on the fresh samples (441 of 503) (a card that is itself the List or promo copy needs the second tap). The cost, per 120 modern cards (normal profile): 4-7 List questions, 7-14 promo questions and 1-4 edition questions that used to be (correct) adds; on older cards, mostly edition questions (2-12 per 150 normal, 10-19 hard). The old code added no promo copy wrongly on the fresh samples (it did on 10 of the targeted set's 24): random cards are rarely promos, while most rares and mythics from the last ten years have a prerelease or promo-pack copy, so many regular cards ask. If Brayden would rather have those added as the regular printing (and fix the odd promo by hand), `ASK_ABOUT_TWINS.promo = false` in `identify.ts` does it; the same for `list`.

Weak spots: 1993-1997 frames (old fonts, low-contrast title bars), battles (printed sideways), and printings nothing read can tell apart (The List, promos, white-bordered core set reprints), which now ask.

### Real photos

`npm run scan:real [dir]` runs a folder of real photos plus an `expected.json` through the same path as "Scan from photos". Brayden's first set (16 Nov 2026): 20 unsleeved cards on dark cloth, the card filling about half the frame and off-centre, paper "FOIL!" notes under some, 7 foils, 6 Japanese and 1 Chinese, frames from Unlimited to 2025. A copy lives in the project files (`scan-real/`).

| | Before tuning | Reading only (15 Nov) | Picture first (16 Nov) | Finder fixes (9 Dec) |
|---|---|---|---|---|
| Right card | 7/20 | 19/20 | 19/20 | 20/20 |
| Exact printing | 3/20 | 19/20 | 19/20 | 20/20 |
| Language right | 14/20 (and saved as English regardless) | 17/20 (the other 3 ask) | 17/20 | 16/20 (the other 4 ask) |
| Added without asking | 0/20 | 14/20, none wrong | 15/20, none wrong | 16/20, none wrong (printing or language) |
| Named by picture alone | | | 16/20 | 17/20 |
| Median time per photo (laptop, OCR included) | | 1.6 s | 0.8 s | 0.75 s |

Until 9 Dec the one miss was a photo with a blurred finger over the card, which the solid-body finder now gets. The three the picture can't name are heavy-glare foils; reading finds them. The morning of 20 Dec left these numbers as they were. The look-alike rules that evening (above) turn four of the 16 adds into a question, all right and all with the right printing picked first: Spark Double (Japanese), Glint-Sleeve Siphoner, Exhibition Tidecaller and Jin-Gitaxias (Japanese) each have a promo copy that prints the same line. 20/20 exact, 12 added, none wrong.

`npm run scan:real -- --live` puts each photo through the live camera's path instead (the card scaled to the guide, found by `detectHeld`), and `--live --device` tries the phone's quick path first, as the scan page does: 19/20 exact, 15 added, none wrong, no card missed by the finder (the live finder used to miss 3 and get 13 exact), 12 of 20 settled on the phone (10 until 20 Dec; Blind Obedience now by its copyright line, Nazgûl Battle-Mace by its title). With the look-alike rules (20 Dec, evening): 19/20 exact, 12 added, none wrong, 10 settled on the phone; Glint-Sleeve Siphoner and Spark Double now ask on the phone about their promo copies. Through the app's API a picture-first scan takes 0.3-0.5 s of server time, with no image downloads and no card-name list to load (`npm run scan:real -- --no-art` for the old way).

Brayden's hand-held tilt videos (`scan-real/tilt/`, cards being tilted on purpose, so harder than scanning): Thrakkus the Butcher (foil) named by picture on most frames; Cloudshredder Sliver on frames held flatter (similarity just at the bar when tilted); Megantic Sliver (a foil prerelease promo) only by reading. Foil isn't detected from a single photo; see "Foil from the camera" for the moving-card check.

## Binder pages (Dec 2026, off by default)

Scan settings → "Binder pages" turns on "Scan a binder page" under the camera (adding cards only, not "Cards I own"). One photo of a 9-pocket page (or 12 or 4) → every card is found, flattened and read, and shown as a grid to check. Nothing is added until "Add N cards".

- **Finding the pockets** (`src/scanner/page.ts`). The single-card finder (`detectCard`, a line fit near a guide) doesn't carry over: on a page, cards float in their pockets so their edges don't line up across the page, the lines inside a card (frame, text box) repeat at the same pitch as the pockets, and a black border on a black page has no edge at all. Edge-based grid fits latched onto those inner lines. What works is finding each card as a *busy* blob (text, art and frame lines are busy; backing, seams and sleeves aren't), after taking off a soft glare veil, then numbering the blobs into columns and rows and fitting the grid through their centres (a homography from 4 or more, a turned and scaled grid from fewer). Pockets with no blob (empty, or washed out by glare) come from the grid. Each card is cut out at its blob's centre at the grid's card size and flattened with the same `warpQuad`. A page photographed with the phone turned a quarter turn is found too; a page upside down is told by the reader turning most cards over (`upright` in `page-scan.ts`).
- **Reading** (`src/scanner/page-scan.ts`): each pocket goes through `identifyCard` unchanged. A pocket with little detail is empty and left out. Then the page's own, stricter rules: *sure* (ticked) only when the reader would add it without asking *and* no look-alike printing could be it: a same-number twin (prerelease "s", promo "p", The List's "SET-123") or a so-so picture match (under 0.6) that the collector line didn't back while the card has other printings. Those are ticked as **printing guessed** and saved as a guessed printing. Not sure of the card, or of its language: it asks, with the same review sheet as a single card. In a page photo a card is under 900 px tall, so its collector line is often too small to read.
- **Adding** (`src/components/scanner/PageScan.tsx`): the ticked cards go one at a time through the scanner's own add (collection outbox with idempotency keys, want-list ticking, deck cues, into the box from Scan settings); one Undo takes the page back out. Auto finish can't see foil in a still photo, so cards go in non-foil unless only made in foil; tap a card to change it.
- `POST /api/scan/page?pockets=9|12|4` (photo in, pockets with a small picture each out; changes nothing).

**Measured on composed pages, not on photos of a real binder.** `scripts/scanner/page-sample.mts` builds pages from real card scans (from `cards.scryfall.io`): pockets with seams and welds, black, dark, blue or light backing, clear, black or matte sleeves on some, cards loose in their pockets, some empty pockets or card backs, then "photographs" them at 2250 × 3000 with perspective (up to 12%), a turn of up to 7°, uneven light, a colour cast, a glare band on three in four, noise, blur and JPEG. `npx tsx scripts/scanner/page-eval.mts` measures them. The page rules above were tuned on the first set; the second (`--seed=7`, with quarter-turned photos) was made afterwards and not tuned on.

| 20 Dec | Tuning set, 36 pages | Held-out set, 24 pages |
|---|---|---|
| Pockets found | 31 of 36 pages | 19 of 24 pages |
| Cards on the pages | 291 (and 27 empty pockets) | 189 (and 23 empty) |
| Cards found | 258 (89%) | 156 (83%) |
| Right card / right printing | 244 / 204 | 141 / 106 |
| Ticked as sure | 131 (45%): **0 wrong card, 0 wrong printing** | 70 (37%): **0 wrong card, 0 wrong printing** |
| Ticked, printing guessed | 78: 0 wrong card, 30 another printing | 45: 0 wrong card, 21 another printing |
| Asks | 49 (best guess right on 35) | 41 (26) |
| Empty pockets | 22 of 27 left out, none ticked | 15 of 23 left out, none ticked |
| Server time per page (shared 4-core machine) | median 6.6 s, slowest 9.5 s | median 5.9 s, slowest 13.2 s |

Before the page's own rules, 3 of 140 sure cards were another printing (a Commander Masters reprint for Modern Horizons 2, a showcase for its borderless twin, a The List copy). Pages where no grid was found: light backing with a page small in the photo, black sleeves on a black page (only the text boxes show), 2 × 2 pages, and too few cards seen in more than one row and column.

Why it's off by default: it hasn't seen a real binder photo; on composed pages under half the cards come ticked as sure and about one page in six isn't found; a 9-card page takes 6-10 s to read. Nothing wrong was ticked as sure, so it's safe to try.

To check it for real, photograph (whole page in the photo, held by hand at a slight angle, as you would): 5 or 6 nine-pocket pages of unsleeved cards in a black page, the same in a clear page, 3 pages of clear-sleeved and 3 of black-sleeved cards, 2 with glare from a lamp across them, 2 with 2 or 3 empty pockets, 1 with the phone turned sideways, and a 12-pocket and a 4-pocket page if you have them. With a list of what's in each pocket, they can go through `page-eval.mts`'s numbers.

## Next

- Time it on a real phone (`scripts/scanner/live-timing.mts make` turns photos into a fake-camera video, `run` times a build against it in headless Chromium; a phone needs the same by hand with `scanner.debug`). Cards scanned offline are already saved: a card the phone recognised waits in the collection outbox (`src/lib/offline/collection-outbox.ts`), and a picture it couldn't settle waits on the device (`src/lib/offline/scan-store.ts`) and is read once the app can be reached.
- Skipping the text read for every card whose artwork exists in one printing (about a quarter of printings, half of a typical collection's copies) was judged on 20 Dec and not built as such: the read is also how the phone learns the language, and 7 of Brayden's 20 photos aren't English. Older cards do it safely (the title must read as English). "Add now and check the language afterwards" would show some foreign cards as added in English for a moment, which counts as a wrong add.
- Older cards with shared artwork from before Exodus (Alpha to Fourth Edition, Chronicles, Ice Age reprints) can only be told apart by border colour and the copyright year, so the phone leaves them to the server. A border-colour check could settle some of them; not tried.
- Fewer look-alike questions. The List's mark (a small planeswalker symbol bottom left) and a promo's stamp could be looked for: a template match on Scryfall's scans (20 Dec, not built) scored the mark 0.84-0.89 on most List copies but 0.62-0.64 on some, and up to 0.84 on originals with the hard profile, so it can't decide on its own; real photos of List copies would show whether it can on a phone. Prerelease promos are foil only, so when the camera's foil check says non-foil the prerelease copy could be ruled out (not done: the check runs only on moving cards, with Auto).
- A network tuned for cards (foil sheen, glare, sleeves) instead of ImageNet's.
- Tune on sleeved cards (glare off the sleeve, a second edge around the card). Untested: about 20 photos of sleeved cards (matte and glossy, some foil) taken like `scan-real/`, run through `scan:real -- --live --device`, would show where it stands.
- Tune the foil check on more footage, and on the real tower (with and without the torch).
- Read the ★ on the collector line (foil promos), which OCR can't yet tell from •.
- Read non-English cards' names (the collector line, the number and the picture are used for them today).
- Optional vision-model fallback for cards OCR can't read.
- Binder pages: check on real photos (see "Binder pages"), then decide whether to turn it on. Pages on a light backing, black sleeves on black pages, and reading pockets two at a time (the reader has one text worker) are the next things to try.
