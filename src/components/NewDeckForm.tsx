"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ColorPips, Skeleton } from "./ui";
import { ChevronIcon, PRIMARY, SECONDARY, fmt } from "./decks/bits";
import { ColourPicker } from "./ColourPicker";
import { colourName } from "@/lib/cards/colours";
import { colorsParam } from "@/lib/cards/normalize";
import { LookPicker } from "./deck/LookSettings";
import { aestheticLabel, DEFAULT_STRENGTH, hasAesthetic, type Aesthetic } from "@/lib/aesthetic/settings";
import { lookHref, lookToParams } from "@/lib/aesthetic/params";
import type { PartnerKind, PartnerOption, PartnerOptions } from "@/lib/deck/partners";

export type CommanderOption = {
  oracleId: string;
  name: string;
  colorIdentity: string;
  imageSmall?: string | null;
};
type Theme = { slug: string; label: string; count?: number };

/** Owned commanders listed before "Show all". */
const OWNED_SHOWN = 8;
/** EDHREC themes shown as chips; the rest go in the "Another theme" menu. */
const EDHREC_SHOWN = 10;

/** What the second commander is called, by what the first allows. */
const PARTNER_NOUN: Record<Exclude<PartnerKind, "none">, string> = {
  partner: "Partner",
  background: "Background",
  doctor: "Doctor",
  companion: "Doctor’s companion",
};

/** "tokens+angels" (a mix from Find a commander) reads "Tokens & Angels". */
const prettySlug = (slug: string) =>
  slug
    .split("+")
    .map((part) =>
      part
        .split("-")
        .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
        .join(" "),
    )
    .join(" & ");

/**
 * The New deck flow: 1 · commander, 2 · theme, 3 · build. Each step keeps what you chose when an
 * earlier one changes: picking another commander keeps the theme and options, and the search text
 * stays. The commander and theme also live in the address, so a reload or Back keeps them.
 */
export function NewDeckForm({
  owned,
  initial,
  builtInThemes,
}: {
  owned: CommanderOption[];
  initial?: {
    commander?: CommanderOption;
    partner?: CommanderOption;
    theme?: string;
    look?: Aesthetic;
  };
  builtInThemes: Theme[];
}) {
  const router = useRouter();
  const [commander, setCommanderOnly] = useState<CommanderOption | undefined>(initial?.commander);
  /** A second commander (Partner, a Background, a Doctor and companion), when the first allows one. */
  const [partner, setPartner] = useState<CommanderOption | undefined>(initial?.partner);
  /** What the commander allows as a second, and the cards that can be it; loading while `for` isn't the commander. */
  const [pairs, setPairs] = useState<PartnerOptions & { for: string }>();
  const [pairing, setPairing] = useState(false);
  const [pq, setPq] = useState("");
  const [pairHits, setPairHits] = useState<{
    q: string;
    cards: PartnerOption[];
  }>({ q: "", cards: [] });
  /** Another commander: the second one was chosen for the old one, so it goes. */
  function setCommander(o: CommanderOption | undefined) {
    setCommanderOnly(o);
    setPartner(undefined);
    setPairing(false);
    setPq("");
  }
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<{ q: string; cards: CommanderOption[] }>({
    q: "",
    cards: [],
  });
  const [showAllOwned, setShowAllOwned] = useState(false);
  /** The deck's colours, if you've picked them: only commanders with exactly this identity are listed. */
  const [colours, setColours] = useState<string | undefined>();
  /** EDHREC's themes for one commander; loading while `for` isn't the chosen commander. */
  const [edh, setEdh] = useState<{
    for: string;
    themes: Theme[];
    failed: boolean;
  }>();
  const [theme, setTheme] = useState(initial?.theme ?? "");
  const buildButton = useRef<HTMLButtonElement>(null);
  /** A theme you pick brings the Build button into view (below the fold on a phone); no glide with reduced motion. */
  function pickTheme(slug: string) {
    setTheme(slug);
    requestAnimationFrame(() => {
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      buildButton.current?.scrollIntoView({
        block: "nearest",
        behavior: still ? "auto" : "smooth",
      });
    });
  }
  const [buy, setBuy] = useState(true);
  const [status, setStatus] = useState<"building" | "idea">("idea");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** An optional look on top of the theme (full art, borderless, an artist). */
  const [look, setLook] = useState<Aesthetic>(initial?.look ?? { looks: [], strength: DEFAULT_STRENGTH });
  /** Started from a look (Start from a look): the look leads, and the theme is optional. */
  const lookFirst = !!initial?.look;
  const [artists, setArtists] = useState<{ name: string; copies: number }[]>();

  const needle = q.trim();
  useEffect(() => {
    if (commander || needle.length < 2) return;
    let live = true;
    const t = setTimeout(async () => {
      const res = await fetch(`/api/cards/search?commander=1&q=${encodeURIComponent(needle)}`).catch(() => undefined);
      if (live && res?.ok) setHits({ q: needle, cards: (await res.json()).cards });
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [needle, commander]);

  // EDHREC's themes for the commander, or for the pair once there's a second.
  const themesFor = commander ? `${commander.oracleId}${partner ? `+${partner.oracleId}` : ""}` : "";
  useEffect(() => {
    if (!commander) return;
    let live = true;
    const pairParam = partner ? `&partner=${encodeURIComponent(partner.oracleId)}` : "";
    fetch(`/api/decks/themes?commander=${encodeURIComponent(commander.oracleId)}${pairParam}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(
        (body: { themes: Theme[] }) =>
          live &&
          setEdh({
            for: themesFor,
            themes: body.themes.filter((t) => t.count),
            failed: false,
          }),
      )
      .catch(() => live && setEdh({ for: themesFor, themes: [], failed: true }));
    return () => {
      live = false;
    };
  }, [commander, partner, themesFor]);

  // Whether the commander can have a second, and your cards that can be it.
  useEffect(() => {
    if (!commander) return;
    let live = true;
    fetch(`/api/decks/partners?commander=${encodeURIComponent(commander.oracleId)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((body: PartnerOptions) => live && setPairs({ ...body, for: commander.oracleId }))
      .catch(() => live && setPairs({ kind: "none", cards: [], for: commander.oracleId }));
    return () => {
      live = false;
    };
  }, [commander]);

  const pneedle = pq.trim();
  useEffect(() => {
    if (!commander || !pairing || pneedle.length < 2) return;
    let live = true;
    const t = setTimeout(async () => {
      const res = await fetch(`/api/decks/partners?commander=${encodeURIComponent(commander.oracleId)}&q=${encodeURIComponent(pneedle)}`).catch(() => undefined);
      if (live && res?.ok)
        setPairHits({
          q: pneedle,
          cards: ((await res.json()) as PartnerOptions).cards,
        });
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [pneedle, commander, pairing]);

  // Keep the choices in the address (no reload), so a refresh or Back lands on the same form.
  useEffect(() => {
    const p = new URLSearchParams();
    if (commander) p.set("commander", commander.oracleId);
    if (partner) p.set("partner", partner.oracleId);
    if (theme) p.set("theme", theme);
    lookToParams(hasAesthetic(look) ? look : undefined, p);
    const qs = p.toString();
    window.history.replaceState(window.history.state, "", qs ? `?${qs}` : window.location.pathname);
  }, [commander, partner, theme, look]);

  async function build() {
    if (!commander) return;
    setBusy(true);
    setError(undefined);
    const res = await fetch("/api/decks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        commanderOracleId: commander.oracleId,
        ...(partner ? { partnerOracleId: partner.oracleId } : {}),
        theme: theme || null,
        status,
        settings: {
          suggestUnowned: buy,
          ...(hasAesthetic(look) ? { aesthetic: look } : {}),
        },
      }),
    }).catch(() => undefined);
    if (!res?.ok) {
      setBusy(false);
      return setError("Couldn’t build that deck. Your choices are still here. Try again.");
    }
    const { id } = await res.json();
    router.push(`/decks/${id}`);
  }

  /* ---------- step 1: commander ---------- */
  const lower = needle.toLowerCase();
  const fitsColours = (o: CommanderOption) => colours === undefined || o.colorIdentity === colours;
  const ownedMatches = owned.filter((o) => (!lower || o.name.toLowerCase().includes(lower)) && fitsColours(o));
  const ownedShown = showAllOwned ? ownedMatches : ownedMatches.slice(0, OWNED_SHOWN);
  const ownedIds = new Set(owned.map((o) => o.oracleId));
  const others = needle.length >= 2 && hits.q === needle ? hits.cards.filter((h) => !ownedIds.has(h.oracleId) && fitsColours(h)) : [];

  /* ---------- step 2: theme ---------- */
  const themesLoading = !!commander && edh?.for !== themesFor;
  const edhThemes = commander && edh?.for === themesFor ? edh.themes : [];
  const leaders = commander ? (partner ? `${commander.name} and ${partner.name}` : commander.name) : "";
  const chips: Theme[] = edhThemes.slice(0, EDHREC_SHOWN);
  const menu: Theme[] = [...edhThemes.slice(EDHREC_SHOWN), ...builtInThemes.filter((b) => !edhThemes.some((t) => t.slug === b.slug))];
  // A theme chosen earlier (or from Find a commander) that this commander's list doesn't have still shows.
  if (theme && !themesLoading && !chips.some((t) => t.slug === theme) && !menu.some((t) => t.slug === theme)) {
    chips.push({ slug: theme, label: prettySlug(theme) });
  }
  const themeName = theme ? ([...chips, ...menu].find((t) => t.slug === theme)?.label ?? prettySlug(theme)) : "No theme";

  return (
    <div className="space-y-6">
      {/* ---------------- 1 · Commander ---------------- */}
      <section aria-labelledby="step-commander" className="space-y-3">
        <StepTitle n={1} id="step-commander" done={!!commander}>
          Commander
        </StepTitle>
        {commander ? (
          <>
            <div className="flex items-center gap-3 rounded-xl border border-accent/50 bg-panel p-3">
              <Thumb src={commander.imageSmall} width="w-12" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="truncate font-medium">{commander.name}</p>
                <p className="flex items-center gap-2 text-sm text-muted">
                  {ownedIds.has(commander.oracleId) ? "You own it" : "Not in your collection"}
                  <ColorPips identity={commander.colorIdentity} />
                </p>
              </div>
              <button type="button" className={SECONDARY} onClick={() => setCommander(undefined)}>
                Change
              </button>
            </div>
            {pairs?.for === commander.oracleId && pairs.kind !== "none" && (
              <SecondCommander
                kind={pairs.kind}
                named={pairs.named}
                partner={partner}
                owned={pairs.cards}
                open={pairing}
                q={pq}
                hits={pneedle.length >= 2 && pairHits.q === pneedle ? pairHits.cards : undefined}
                onOpen={() => setPairing(true)}
                onQuery={setPq}
                onPick={(o) => {
                  setPartner(o);
                  setPairing(false);
                  setPq("");
                }}
                onRemove={() => setPartner(undefined)}
              />
            )}
          </>
        ) : (
          <div className="space-y-3">
            <ColourPicker label="Deck colours" value={colours} onChange={setColours} />
            <input
              type="search"
              className="h-12 w-full rounded-xl border border-line bg-panel px-4 text-base"
              placeholder="Search for a commander…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              aria-label="Search for a commander"
              autoComplete="off"
            />
            {ownedMatches.length > 0 ? (
              <div className="space-y-2">
                <p className="text-sm text-muted">{lower ? "Commanders you own that match" : "Commanders you own"}</p>
                <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
                  {ownedShown.map((o) => (
                    <li key={o.oracleId}>
                      <CommanderRow option={o} onPick={() => setCommander(o)} />
                    </li>
                  ))}
                </ul>
                {ownedMatches.length > ownedShown.length && (
                  <button type="button" className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground" onClick={() => setShowAllOwned(true)}>
                    Show all {fmt(ownedMatches.length)}
                    <ChevronIcon className="rotate-90" />
                  </button>
                )}
              </div>
            ) : (
              !lower &&
              (owned.length === 0 ? (
                <p className="text-sm text-muted">You don’t own a card that can lead a deck yet. Search for any commander, or find one by theme.</p>
              ) : (
                colours !== undefined && <p className="text-sm text-muted">You don’t own a commander in {colourName(colours)}. Search for one, or see popular ones below.</p>
              ))
            )}
            {others.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm text-muted">Not in your collection: you’d need to buy or proxy the commander</p>
                <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
                  {others.map((o) => (
                    <li key={o.oracleId}>
                      <CommanderRow option={o} onPick={() => setCommander(o)} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {lower.length >= 2 && hits.q === needle && ownedMatches.length === 0 && others.length === 0 && <p className="text-sm text-muted">No commander matches “{needle}”.</p>}
            <Link
              href={colours === undefined ? "/decks/commanders" : `/decks/commanders?colors=${colorsParam(colours)}`}
              className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground"
            >
              {colours === undefined ? "Not sure? Find a commander by theme" : `See popular ${colourName(colours)} commanders, and pick a theme`}
              <ChevronIcon />
            </Link>
            <Link
              href={lookHref("/decks/look", hasAesthetic(look) ? look : undefined, {
                colors: colours === undefined ? undefined : colorsParam(colours),
              })}
              className="flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground"
            >
              {hasAesthetic(look) ? `Find commanders that suit the look: ${aestheticLabel(look)}` : "Or start from a look: commanders whose art suits a vibe, an artist, full art"}
              <ChevronIcon />
            </Link>
          </div>
        )}
      </section>

      {/* ---------------- 2 · Theme ---------------- */}
      <section aria-labelledby="step-theme" className={`space-y-3 ${commander ? "" : "opacity-50"}`}>
        <StepTitle n={2} id="step-theme" done={!!commander}>
          {lookFirst ? "Theme (optional)" : "Theme"}
        </StepTitle>
        {!commander ? (
          <p className="text-sm text-muted">Pick a commander first. Its most popular themes on EDHREC show up here.</p>
        ) : (
          <fieldset className="min-w-0 space-y-3">
            <legend className="sr-only">Theme for {leaders}</legend>
            {lookFirst && (
              <p className="text-sm text-muted">
                The deck is built around its look ({aestheticLabel(look) || "none yet"}). A theme is optional: “No theme” plays the strongest cards in the look.
              </p>
            )}
            {themesLoading ? (
              <div className="space-y-2" aria-busy="true">
                <p className="text-sm text-muted">Looking up {partner ? "the pair" : commander.name}’s themes on EDHREC…</p>
                <div className="flex flex-wrap gap-2">
                  {Array.from({ length: 5 }, (_, i) => (
                    <Skeleton key={i} className="h-11 w-28 rounded-full" />
                  ))}
                </div>
              </div>
            ) : (
              <>
                {edhThemes.length === 0 && (
                  <p className="text-sm text-muted">
                    {edh?.failed ? "EDHREC’s themes couldn’t be loaded right now." : `EDHREC has no themes for ${leaders}, or can’t be reached right now.`} The themes below work
                    from the cards’ rules text.
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <ThemeChip slug="" label="No theme" detail="strongest cards" checked={theme === ""} onPick={pickTheme} />
                  {chips.map((t) => (
                    <ThemeChip key={t.slug} slug={t.slug} label={t.label} detail={t.count ? `${fmt(t.count)} decks` : undefined} checked={theme === t.slug} onPick={pickTheme} />
                  ))}
                </div>
                {edhThemes.length > 0 && <p className="text-xs text-muted">Counts are EDHREC decks with this commander and theme.</p>}
                {menu.length > 0 && (
                  <label className="block space-y-1">
                    <span className="text-sm text-muted">Another theme</span>
                    <select
                      className="h-12 w-full rounded-xl border border-line bg-panel px-3 text-base"
                      value={menu.some((t) => t.slug === theme) ? theme : ""}
                      onChange={(e) => pickTheme(e.target.value)}
                    >
                      <option value="">Choose…</option>
                      {menu.map((t) => (
                        <option key={t.slug} value={t.slug}>
                          {t.label}
                          {t.count ? ` (${fmt(t.count)} decks)` : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <details
                  className="group rounded-xl border border-line bg-panel"
                  open={hasAesthetic(look) || undefined}
                  onToggle={(e) => {
                    if (!(e.currentTarget as HTMLDetailsElement).open || artists) return;
                    fetch("/api/aesthetic/artists")
                      .then((r) => (r.ok ? r.json() : { artists: [] }))
                      .then((b: { artists: { name: string; copies: number }[] }) => setArtists(b.artists))
                      .catch(() => setArtists([]));
                  }}
                >
                  <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 text-sm">
                    <span className="font-medium">{lookFirst ? "Look" : "Add a look"}</span>
                    <span className="min-w-0 flex-1 truncate text-muted">
                      {hasAesthetic(look) ? aestheticLabel(look) : "optional: full art, an artist, what the art shows, a vibe"}
                    </span>
                    <ChevronIcon className="transition-transform group-open:rotate-90" />
                  </summary>
                  <div className="border-t border-line p-3">
                    <LookPicker value={look} onChange={setLook} artists={artists ?? []} idPrefix="new-look" />
                  </div>
                </details>
              </>
            )}
          </fieldset>
        )}
      </section>

      {/* ---------------- 3 · Build ---------------- */}
      <section aria-labelledby="step-build" className={`space-y-3 ${commander ? "" : "opacity-50"}`}>
        <StepTitle n={3} id="step-build" done={false}>
          Build
        </StepTitle>
        <fieldset className="grid gap-2 sm:grid-cols-2" disabled={!commander}>
          <legend className="sr-only">Save it as</legend>
          <StatusOption value="idea" checked={status === "idea"} onPick={setStatus} title="Save as an idea" detail="Holds none of your copies, so your other decks keep them." />
          <StatusOption
            value="building"
            checked={status === "building"}
            onPick={setStatus}
            title="Start building"
            detail="Holds the copies it uses, so no other deck counts them as free."
          />
        </fieldset>
        <label className="flex min-h-11 items-center gap-3 rounded-xl border border-line bg-panel px-3 py-2 text-sm">
          <input type="checkbox" className="h-5 w-5 shrink-0 accent-[var(--accent)]" checked={buy} onChange={(e) => setBuy(e.target.checked)} disabled={!commander} />
          Suggest cards to buy or proxy when my collection is short
        </label>
        {commander && (
          <p className="text-sm text-muted">
            {leaders} · {themeName}
            {hasAesthetic(look) ? ` · ${aestheticLabel(look)}` : ""} · {status === "idea" ? "saved as an idea" : "building"}
          </p>
        )}
        <button
          ref={buildButton}
          type="button"
          className={`${PRIMARY} min-h-12 w-full scroll-mb-28 rounded-xl text-base sm:w-auto sm:px-6`}
          disabled={!commander || busy}
          onClick={build}
        >
          {busy ? "Building… this takes a few seconds" : "Build deck"}
        </button>
        {error && (
          <p className="text-sm text-danger" role="alert">
            {error}
          </p>
        )}
      </section>
    </div>
  );
}

/**
 * The optional second commander, under the first: one quiet line to add it, then your cards that can
 * be it (and the one a "Partner with" names) with a search for any other. The deck's colours are both
 * commanders' together.
 */
function SecondCommander({
  kind,
  named,
  partner,
  owned,
  open,
  q,
  hits,
  onOpen,
  onQuery,
  onPick,
  onRemove,
}: {
  kind: Exclude<PartnerKind, "none">;
  named?: string;
  partner?: CommanderOption;
  owned: PartnerOption[];
  open: boolean;
  q: string;
  hits?: PartnerOption[];
  onOpen: () => void;
  onQuery: (q: string) => void;
  onPick: (o: PartnerOption) => void;
  onRemove: () => void;
}) {
  const noun = PARTNER_NOUN[kind];
  if (partner) {
    const mine = owned.find((o) => o.oracleId === partner.oracleId)?.owned;
    return (
      <div className="flex items-center gap-3 rounded-xl border border-accent/50 bg-panel p-3">
        <Thumb src={partner.imageSmall} width="w-12" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="truncate font-medium">{partner.name}</p>
          <p className="flex items-center gap-2 text-sm text-muted">
            {noun}
            {mine === undefined ? "" : mine ? " · you own it" : " · not in your collection"}
            <ColorPips identity={partner.colorIdentity} />
          </p>
        </div>
        <button type="button" className={SECONDARY} onClick={onRemove}>
          Remove
        </button>
      </div>
    );
  }
  if (!open) {
    return (
      <button type="button" className="inline-flex min-h-11 items-center gap-1 text-sm text-muted hover:text-foreground" onClick={onOpen}>
        {named ? `Add ${named}` : `Add a ${noun.toLowerCase()}`} (optional)
        <ChevronIcon />
      </button>
    );
  }
  const list = hits ?? owned;
  return (
    <div className="space-y-2">
      <p className="text-sm text-muted">
        {hits ? `${noun}s that match` : owned.some((o) => o.owned) ? `${noun}s you own that fit` : `You don’t own a ${noun.toLowerCase()} that fits. Search for one.`}
      </p>
      {list.length > 0 && (
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
          {list.map((o) => (
            <li key={o.oracleId}>
              <CommanderRow option={o} onPick={() => onPick(o)} note={o.owned ? undefined : "Not owned"} />
            </li>
          ))}
        </ul>
      )}
      <input
        type="search"
        className="h-12 w-full rounded-xl border border-line bg-panel px-4 text-base"
        placeholder={`Search for a ${noun.toLowerCase()}…`}
        value={q}
        onChange={(e) => onQuery(e.target.value)}
        aria-label={`Search for a ${noun.toLowerCase()}`}
        autoComplete="off"
      />
      {hits && hits.length === 0 && (
        <p className="text-sm text-muted">
          No {noun.toLowerCase()} for this commander matches “{q.trim()}”.
        </p>
      )}
    </div>
  );
}

function StepTitle({ n, id, done, children }: { n: number; id: string; done: boolean; children: React.ReactNode }) {
  return (
    <h2 id={id} className="flex items-center gap-2 text-lg font-semibold">
      <span aria-hidden className={`inline-grid h-7 w-7 place-items-center rounded-full text-sm tabular-nums ${done ? "bg-ok-bg text-ok" : "border border-line text-muted"}`}>
        {n}
      </span>
      {children}
    </h2>
  );
}

function Thumb({ src, width }: { src?: string | null; width: string }) {
  return (
    <span className={`relative aspect-[488/680] shrink-0 overflow-hidden rounded-[4.5%] bg-skeleton ${width}`}>
      {src && <Image src={src} alt="" fill sizes="48px" className="object-cover" />}
    </span>
  );
}

function CommanderRow({ option: o, onPick, note }: { option: CommanderOption; onPick: () => void; note?: string }) {
  return (
    <button type="button" className="flex min-h-14 w-full items-center gap-3 px-3 py-1.5 text-left hover:bg-background" onClick={onPick}>
      <Thumb src={o.imageSmall} width="w-8" />
      <span className="min-w-0 flex-1 truncate">{o.name}</span>
      {note && <span className="shrink-0 text-xs text-muted">{note}</span>}
      <ColorPips identity={o.colorIdentity} />
      <ChevronIcon />
    </button>
  );
}

function ThemeChip({ slug, label, detail, checked, onPick }: { slug: string; label: string; detail?: string; checked: boolean; onPick: (slug: string) => void }) {
  return (
    <label
      className={`inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full border px-4 text-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${
        checked ? "border-accent bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] font-medium" : "border-line hover:bg-background"
      }`}
    >
      <input type="radio" name="theme" value={slug} checked={checked} onChange={() => onPick(slug)} className="sr-only" />
      {label}
      {detail && <span className="text-xs font-normal text-muted tabular-nums">{detail}</span>}
    </label>
  );
}

function StatusOption({
  value,
  checked,
  onPick,
  title,
  detail,
}: {
  value: "idea" | "building";
  checked: boolean;
  onPick: (v: "idea" | "building") => void;
  title: string;
  detail: string;
}) {
  return (
    <label
      className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border bg-panel p-3 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${
        checked ? "border-accent" : "border-line"
      }`}
    >
      <input type="radio" name="status" value={value} checked={checked} onChange={() => onPick(value)} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--accent)]" />
      <span className="space-y-0.5">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs text-muted">{detail}</span>
      </span>
    </label>
  );
}
