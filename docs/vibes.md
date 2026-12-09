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

New sets bring artworks the index doesn't know; they fit no vibe until the index is rebuilt:

    pip install open_clip_torch torch pillow numpy
    # weights: https://huggingface.co/laion/CLIP-ViT-B-32-laion2B-s34B-b79K (open_clip_model.safetensors)
    python -I scripts/vibes/build-index.py --model path/to/open_clip_model.safetensors --cache ~/vibe-cache

It downloads Scryfall's `unique_artwork` file, fetches only the art crops not in the current index,
embeds them and rewrites `vibe-data/art-vibes.bin` (a few minutes after a set; about half an hour
from nothing on 4 cores). Commit the new file.

The text model files only change with the model: `scripts/vibes/export-text-model.py`. The index
and the text model must come from the same model.

## Hosting

`next.config.ts` ships `vibe-data/art-vibes.bin` with every server function (the builder, deck
pages and the Vibes pages score with it) and the text model only with `/api/vibes`. Nothing about
vibes is stored per artwork in the database: a vibe is one row (its phrase, embedding and thumbs).
