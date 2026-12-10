# Vibes: building around how card art feels

A **vibe** is a few words ("sexy", "cozy tavern", "creepy", "goth") that every card's artwork is
scored against. A deck's look can use one vibe (`aesthetic.vibe`), alone or with printing looks and
art tags (docs/aesthetic.md). Vibes are saved and reusable: Decks › More › **Vibes**.

## How it works

CLIP (a model trained on pictures with their captions) puts pictures and text in the same space, so
"sexy" can be compared with every artwork.

- **Model:** CLIP ViT-B/32 trained on LAION-2B (open_clip `laion2b_s34b_b79k`). Of the three
  models compared on 4,000 card artworks (DataComp B/32, DataComp B/16, LAION-2B B/32), it found
  revealing / attractive art best (the DataComp models were trained on filtered data and are weaker
  there), was as good on "creepy", "vampire" and "cozy", and is the cheapest to run.
- **Artworks:** every Commander-legal paper artwork (about 48,500 illustration IDs, Scryfall's
  `unique_artwork`, art crops) is embedded **offline** by `scripts/vibes/build-index.py` into
  `vibe-data/art-vibes.bin` (int8, about 26 MB). The server loads it once and compares a vibe with
  all of them in well under a second. Full 512 numbers are kept: shrinking them (PCA to 256)
  changed a fifth of the top 100.
- **Text:** the phrase goes through CLIP's text encoder **in plain TypeScript**
  (`src/lib/vibes/clip-text.ts`, int8 weights in `vibe-data/clip-text-*.bin`, tokenizer merges in
  `vibe-data/clip-bpe.txt.gz`), once when the vibe is made or reworded (about a second), and the
  result is stored in `vibes.embedding`. Its output matches PyTorch's to 0.995–0.9998 (cosine);
  the top 100 artworks agree 91–100%.
- **Wordings:** the phrase is averaged over a few wordings ("{}", "fantasy art, {}", "a {} fantasy
  illustration", "{} artwork"), which keeps lettering and odd crops out of the top. Slang CLIP
  doesn't know is said plainly first ("thirst", "thirst trap" → "sexy, seductive and attractive").
- **Thumbs:** thumbs up and down on the Vibe page move the vibe towards the liked artworks and away from the
  others (Rocchio feedback, `src/lib/vibes/score.ts`). Each signal is a z-score over all artworks, so
  they mix on one scale; more thumbs count for more. A liked artwork always fits, a disliked never.
- **Fit (0..1):** by rank over all artworks: top 2% → 1, top 6% → 0.5 (counts as in the look),
  top 15% → 0. A copy's fit is its artwork's; a card's is its best artwork's. With printing looks too,
  the printing must have the look and the artwork the vibe.

## Upkeep

New sets bring artworks the index doesn't know; they fit no vibe until they're added. That happens
by itself: `.github/workflows/vibe-index.yml` runs every Saturday (02:00 UTC), and can be started by
hand from GitHub › Actions › *Vibe artwork index* › *Run workflow* after a big release. It installs
CLIP (CPU only), keeps the model weights in the Actions cache, runs the script below and commits
`vibe-data/art-vibes.bin` to `main` only when artworks were added or dropped; that commit deploys.

By hand:

    pip install torch==2.15.0 torchvision==0.29.2 --index-url https://download.pytorch.org/whl/cpu
    pip install -r scripts/vibes/requirements.txt
    # weights: https://huggingface.co/laion/CLIP-ViT-B-32-laion2B-s34B-b79K (open_clip_model.safetensors)
    python -I scripts/vibes/build-index.py --model path/to/open_clip_model.safetensors --cache ~/vibe-cache

It downloads Scryfall's `unique_artwork` file, fetches only the art crops not in the current index,
embeds them and adds them at the end of `vibe-data/art-vibes.bin` (old rows keep their place, so
git stores each update cheaply). A few minutes after a set; about half an hour from nothing on 4
cores. Prints "no change" and leaves the file alone when there's nothing new.

The text model files only change with the model: `scripts/vibes/export-text-model.py`. The index
and the text model must come from the same model.

## Hosting

On Vercel neither the artwork index nor the text model is packed into the server functions (with
the index in every function, the free plan's 10 GB of function storage filled in a day): they're
static files in `public/server-data/`, and the server fetches each once per instance and keeps it
(`src/lib/data-files.ts`, see docs/hosting.md "Function storage"). Running it yourself, they're read
from `vibe-data/` as before. Nothing about vibes is stored per artwork in the database: a vibe is
one row (its phrase, embedding and thumbs).
