"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui";
import type { Pod } from "@/lib/deck/games";
import {
  changeCasts,
  changeCommanderDamage,
  changeLife,
  changePoison,
  COMMANDER_LETHAL,
  commanderTax,
  gameEnd,
  gameNote,
  type Holder,
  holdings,
  type LifeGame,
  namedPlayers,
  newGame,
  nextTurn,
  outReason,
  randomFirst,
  renamePlayer,
  seatOf,
  setHolder,
  suggestedResult,
  tileName,
} from "@/lib/deck/life";
import { NAME_MAX } from "@/lib/deck/pod";
import { gameSummary, type GameSummary } from "@/lib/deck/table";
import { showDeckToast } from "./DeckRowActions";
import { GameSummaryView } from "./GameSummary";
import { logGameFromDevice } from "./log-game";
import { PodFields, podToSend, useFriends } from "./PodFields";
import { Sheet } from "./Sheet";

/**
 * The life counter for a game with this deck: a tile per player (life, with taps for ±1 and ±5),
 * commander damage and poison behind each tile's "Damage" button, and a turn count. The game is kept
 * in this browser, so a reload or a locked phone doesn't lose it. "Log this game" saves it to the
 * deck's game log with the players, turns and a note of how you ended, who was at the table when
 * you note it, and how everyone finished; the summary of that (who won, who went out when, commander
 * damage) then takes the counter's place until the next game. With no signal the game is kept on
 * this phone and sent later (src/lib/offline/outbox.ts).
 * Who went first, the monarch and the initiative sit on one line under the tiles; commander tax is in
 * each player's Damage sheet.
 */

const HOLDER: Record<Holder, { label: string; mark: string; sub: string }> = {
  first: { label: "First", mark: "First", sub: "Who took the first turn. Your seat in the game log comes from this." },
  monarch: { label: "Monarch", mark: "Monarch", sub: "Draws a card at the end of their turn. Combat damage to them takes it." },
  initiative: { label: "Initiative", mark: "Initiative", sub: "Ventures into the Undercity. Combat damage to them takes it." },
};

const KEY = (deckId: number) => `life-counter.${deckId}`;

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const STEP = "inline-flex min-h-14 min-w-14 items-center justify-center rounded-xl border border-line text-xl font-semibold hover:bg-background disabled:opacity-40";
const SMALL = "inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-line px-2 text-sm font-medium hover:bg-background";

export function LifeCounter({ deckId, commander, friends }: { deckId: number; commander: string; friends?: string[] }) {
  const router = useRouter();
  const [game, setGame] = useState<LifeGame>();
  const [loaded, setLoaded] = useState(false);
  const [count, setCount] = useState(4);
  const [damageFor, setDamageFor] = useState<number>();
  const [ending, setEnding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [holderFor, setHolderFor] = useState<Holder>();
  const [pod, setPod] = useState<Pod>({});
  // The tile being named, and what's typed for it so far.
  const [naming, setNaming] = useState<{ i: number; name: string }>();
  const offered = useFriends(friends);
  // The game just logged: its summary shows until the next game starts.
  const [over, setOver] = useState<{ summary: GameSummary; waiting: boolean }>();

  // A game in progress comes back after a reload (read after the first render, so it matches the server's).
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(KEY(deckId));
      if (raw) setGame(JSON.parse(raw) as LifeGame);
    } catch {
      // No storage: the game just won't survive a reload.
    }
    setLoaded(true);
  }, [deckId]);
  useEffect(() => {
    if (!loaded) return;
    try {
      if (game) window.localStorage.setItem(KEY(deckId), JSON.stringify(game));
      else window.localStorage.removeItem(KEY(deckId));
    } catch {
      // Ignore: see above.
    }
  }, [deckId, game, loaded]);

  // Keep the screen on while a game is being counted, where the browser allows it.
  useEffect(() => {
    if (!game) return;
    let lock: { release: () => Promise<void> } | undefined;
    const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } };
    nav.wakeLock?.request("screen").then(
      (l) => (lock = l),
      () => undefined,
    );
    return () => void lock?.release().catch(() => undefined);
  }, [game]);

  function endGame() {
    // The seat comes from who went first, and the people from the names on the tiles.
    setPod((p) => {
      const named = game ? namedPlayers(game) : [];
      return { ...p, seat: p.seat ?? (game ? seatOf(game) : undefined), ...(p.who || !named.some(Boolean) ? {} : { who: named }) };
    });
    setEnding(true);
  }

  function saveName() {
    if (!game || !naming) return;
    setGame(renamePlayer(game, naming.i, naming.name));
    setNaming(undefined);
  }

  async function log(result: "win" | "loss" | "draw") {
    if (!game) return;
    setBusy(true);
    // How everyone finished goes with the game; the commanders keep their tiles (a blank isn't closed up).
    const logged = {
      result,
      playedAt: today(),
      players: game.players.length,
      turns: game.turn,
      notes: gameNote(game).slice(0, 500),
      pod: { ...podToSend(pod), end: gameEnd(game, [undefined, ...(pod.opponents ?? [])], [undefined, ...(pod.who ?? [])]) },
    };
    const sent = await logGameFromDevice(deckId, logged);
    setBusy(false);
    if (sent.status === "failed") return showDeckToast({ message: sent.message, error: true });
    const summary = gameSummary(logged);
    setEnding(false);
    setGame(undefined);
    setPod({});
    showDeckToast({ message: sent.message });
    // The summary takes the counter's place. With no signal the game waits on this phone (listed above the tabs).
    if (summary) setOver({ summary, waiting: sent.status !== "sent" });
    else if (sent.status === "sent") router.push(`/decks/${deckId}/games`);
  }

  if (!loaded) return <div className="h-64 rounded-2xl border border-line bg-panel" aria-busy />;

  if (!game && over) {
    return (
      <section className="mx-auto max-w-md space-y-4 rounded-2xl border border-line bg-panel p-5" aria-labelledby="over-h">
        <div>
          <p className="text-sm text-muted">Game over</p>
          <h2 id="over-h" className="font-[family-name:var(--font-sora)] text-2xl font-bold">
            {over.summary.headline}
          </h2>
        </div>
        <GameSummaryView summary={over.summary} />
        <button type="button" className="h-12 w-full rounded-xl bg-accent px-4 text-base font-semibold text-accent-fg" onClick={() => setOver(undefined)}>
          Play again
        </button>
        {over.waiting ? (
          <p className="text-center text-sm text-muted">It goes in the game log when you&rsquo;re back online.</p>
        ) : (
          <Link href={`/decks/${deckId}/games`} className="flex min-h-11 items-center justify-center text-sm text-muted hover:text-foreground">
            This deck&rsquo;s game log
          </Link>
        )}
      </section>
    );
  }

  if (!game) {
    return (
      <section className="mx-auto max-w-md space-y-4 rounded-2xl border border-line bg-panel p-5" aria-labelledby="life-h">
        <h2 id="life-h" className="text-xl font-semibold">
          New game
        </h2>
        <p className="text-sm text-muted">Everyone starts on 40. You&rsquo;re the first player, playing {commander}. Tap a player&rsquo;s name to say who they are. When it&rsquo;s over, log it to this deck&rsquo;s games in one tap.</p>
        <fieldset className="space-y-1">
          <legend className="text-sm font-medium">Players</legend>
          <div className="flex gap-2">
            {[2, 3, 4, 5, 6].map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={count === n}
                onClick={() => setCount(n)}
                className={`inline-flex min-h-11 flex-1 items-center justify-center rounded-xl border text-sm font-semibold ${count === n ? "border-accent bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-foreground" : "border-line text-muted"}`}
              >
                {n}
              </button>
            ))}
          </div>
        </fieldset>
        <button type="button" className="h-12 w-full rounded-xl bg-accent px-4 text-base font-semibold text-accent-fg" onClick={() => setGame(newGame(count))}>
          Start the game
        </button>
        <Link href={`/decks/game-night?d=${deckId}`} className="flex min-h-11 items-center justify-center text-sm text-muted hover:text-foreground">
          Tokens and counters to bring
        </Link>
      </section>
    );
  }

  const suggested = suggestedResult(game);
  const target = damageFor === undefined ? undefined : game.players[damageFor];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-panel p-2 pl-4">
        <span className="font-semibold tabular-nums">Turn {game.turn}</span>
        <span className="flex gap-2">
          <button type="button" className={SMALL} onClick={() => setGame(nextTurn(game, -1))} aria-label="Back a turn" disabled={game.turn <= 1}>
            −
          </button>
          <button type="button" className={`${SMALL} px-3`} onClick={() => setGame(nextTurn(game))}>
            Next turn
          </button>
        </span>
      </div>

      <ul className={`grid gap-3 ${game.players.length > 2 ? "grid-cols-2" : "grid-cols-1 sm:grid-cols-2"} lg:grid-cols-3`}>
        {game.players.map((p, i) => {
          const out = outReason(p);
          const cmd = p.commander.reduce((n, d) => n + d, 0);
          const tax = commanderTax(p);
          const marks = holdings(game, i);
          return (
            <li key={i} className={`space-y-2 rounded-2xl border bg-panel p-3 ${i === 0 ? "border-accent" : "border-line"} ${out ? "opacity-60" : ""}`}>
              <div className="flex items-baseline justify-between gap-2">
                {i === 0 ? (
                  <span className="truncate text-sm font-semibold">{p.name}</span>
                ) : (
                  // A tall tap area without making the tile taller.
                  <button
                    type="button"
                    className="-my-3 inline-flex min-h-11 min-w-0 items-center text-left text-sm font-semibold"
                    aria-label={`${p.name}: say who this is`}
                    aria-haspopup="dialog"
                    onClick={() => setNaming({ i, name: p.name === tileName(i) ? "" : p.name })}
                  >
                    <span className="truncate">{p.name}</span>
                  </button>
                )}
                {out && <span className="shrink-0 rounded-md bg-danger-bg px-1.5 py-0.5 text-[11px] font-semibold text-danger">Out</span>}
              </div>
              {marks.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {marks.map((m) => (
                    <Badge key={m} tone={m === "first" ? "muted" : "accent"}>
                      {HOLDER[m].mark}
                    </Badge>
                  ))}
                </div>
              )}
              <p className={`text-center font-[family-name:var(--font-sora)] text-5xl font-bold tabular-nums ${i === 0 ? "grad-text" : ""}`} aria-live="polite" aria-label={`${p.name}: ${p.life} life`}>
                {p.life}
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" className={STEP} onClick={() => setGame(changeLife(game, i, -1))} aria-label={`Lose 1 life (${p.name})`}>
                  −
                </button>
                <button type="button" className={STEP} onClick={() => setGame(changeLife(game, i, 1))} aria-label={`Gain 1 life (${p.name})`}>
                  +
                </button>
                <button type="button" className={SMALL} onClick={() => setGame(changeLife(game, i, -5))} aria-label={`Lose 5 life (${p.name})`}>
                  −5
                </button>
                <button type="button" className={SMALL} onClick={() => setGame(changeLife(game, i, 5))} aria-label={`Gain 5 life (${p.name})`}>
                  +5
                </button>
              </div>
              <button
                type="button"
                className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border border-line px-3 text-sm font-medium hover:bg-background"
                onClick={() => setDamageFor(i)}
              >
                <span>Damage</span>
                <span className="text-xs text-muted tabular-nums">
                  {[cmd > 0 ? `${cmd} cmdr` : "", p.poison > 0 ? `${p.poison} poison` : "", tax > 0 ? `tax ${tax}` : ""].filter(Boolean).join(" · ") || "None"}
                </span>
              </button>
              {out && <p className="text-center text-xs text-muted">{out}</p>}
            </li>
          );
        })}
      </ul>

      <div className="grid grid-cols-3 gap-2 sm:max-w-md" role="group" aria-label="Who holds what">
        {(["first", "monarch", "initiative"] as const).map((h) => {
          const who = game[h];
          return (
            <button
              key={h}
              type="button"
              onClick={() => setHolderFor(h)}
              className={`flex min-h-12 min-w-0 flex-col items-center justify-center rounded-xl border px-2 text-sm ${who !== undefined ? "border-accent text-foreground" : "border-line text-muted"}`}
            >
              <span className="font-medium">{HOLDER[h].label}</span>
              {who !== undefined && <span className="max-w-full truncate text-xs text-muted">{game.players[who]?.name}</span>}
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" className="h-12 flex-1 rounded-xl bg-accent px-4 text-base font-semibold text-accent-fg sm:flex-none" onClick={endGame}>
          Log this game
        </button>
        <button
          type="button"
          className="inline-flex min-h-11 items-center px-3 text-sm text-muted hover:text-foreground"
          onClick={() => {
            setGame(undefined);
            showDeckToast({ message: "Game cleared without logging it" });
          }}
        >
          Clear without logging
        </button>
      </div>

      {target && damageFor !== undefined && (
        <Sheet title={`Damage to ${target.name}`} sub={`From each commander (out at ${COMMANDER_LETHAL} from one), and poison. Commander damage comes off life too.`} onClose={() => setDamageFor(undefined)}>
          <ul className="divide-y divide-line px-3">
            {game.players.map((from, j) =>
              j === damageFor ? null : (
                <li key={j} className="flex min-h-14 items-center gap-3">
                  <span className="min-w-0 flex-1 truncate text-sm">{j === 0 ? "Your commander" : `${from.name}’s commander`}</span>
                  <button type="button" className={SMALL} onClick={() => setGame(changeCommanderDamage(game, damageFor, j, -1))} aria-label={`1 less damage from ${from.name}`}>
                    −
                  </button>
                  <span className={`w-8 text-center font-semibold tabular-nums ${(target.commander[j] ?? 0) >= COMMANDER_LETHAL ? "text-danger" : ""}`}>{target.commander[j] ?? 0}</span>
                  <button type="button" className={SMALL} onClick={() => setGame(changeCommanderDamage(game, damageFor, j, 1))} aria-label={`1 more damage from ${from.name}`}>
                    +
                  </button>
                </li>
              ),
            )}
            <li className="flex min-h-14 items-center gap-3">
              <span className="min-w-0 flex-1 text-sm">Poison</span>
              <button type="button" className={SMALL} onClick={() => setGame(changePoison(game, damageFor, -1))} aria-label="1 less poison">
                −
              </button>
              <span className="w-8 text-center font-semibold tabular-nums">{target.poison}</span>
              <button type="button" className={SMALL} onClick={() => setGame(changePoison(game, damageFor, 1))} aria-label="1 more poison">
                +
              </button>
            </li>
            <li className="flex min-h-14 items-center gap-3">
              <span className="min-w-0 flex-1 text-sm">
                Commander tax
                <span className="block text-xs text-muted">{commanderTax(target) ? `Costs {${commanderTax(target)}} more next time` : "Add 2 each time it’s cast again"}</span>
              </span>
              <button type="button" className={SMALL} onClick={() => setGame(changeCasts(game, damageFor, -1))} aria-label="2 less commander tax">
                −
              </button>
              <span className="w-8 text-center font-semibold tabular-nums">{commanderTax(target)}</span>
              <button type="button" className={SMALL} onClick={() => setGame(changeCasts(game, damageFor, 1))} aria-label="2 more commander tax">
                +
              </button>
            </li>
          </ul>
        </Sheet>
      )}

      {holderFor && (
        <Sheet title={holderFor === "first" ? "Who goes first" : HOLDER[holderFor].label} sub={HOLDER[holderFor].sub} onClose={() => setHolderFor(undefined)}>
          <ul className="divide-y divide-line px-3">
            {holderFor === "first" && (
              <li>
                <button
                  type="button"
                  className="flex min-h-12 w-full items-center text-left text-sm font-semibold text-accent"
                  onClick={() => {
                    const next = randomFirst(game);
                    setGame(next);
                    setHolderFor(undefined);
                    showDeckToast({ message: `${next.players[next.first!].name} ${next.first === 0 ? "go" : "goes"} first` });
                  }}
                >
                  Pick at random
                </button>
              </li>
            )}
            {[...game.players.map((p, i) => ({ name: p.name, i })), { name: "Nobody", i: undefined }].map(({ name, i }) => (
              <li key={name}>
                <button
                  type="button"
                  aria-pressed={game[holderFor] === i}
                  className="flex min-h-12 w-full items-center justify-between gap-3 text-left text-sm"
                  onClick={() => {
                    setGame(setHolder(game, holderFor, i));
                    setHolderFor(undefined);
                  }}
                >
                  <span className={i === undefined ? "text-muted" : ""}>{name}</span>
                  {game[holderFor] === i && <Badge tone="accent">{i === undefined ? "Now" : "Has it"}</Badge>}
                </button>
              </li>
            ))}
          </ul>
        </Sheet>
      )}

      {naming && (
        <Sheet title={`Who is ${tileName(naming.i)}?`} sub="Their name goes on the tile and with the game, so your record against them builds up under Friends." onClose={() => setNaming(undefined)}>
          <form
            className="space-y-3 px-3 pb-2"
            onSubmit={(e) => {
              e.preventDefault();
              saveName();
            }}
          >
            <input
              className="h-12 w-full rounded-xl border border-line bg-panel px-3 text-base"
              placeholder="Their name"
              aria-label="Their name"
              value={naming.name}
              onChange={(e) => setNaming({ ...naming, name: e.target.value })}
              maxLength={NAME_MAX}
              autoComplete="off"
              autoFocus
            />
            {offered.length > 0 && (
              <ul className="flex flex-wrap gap-2" aria-label="People you've played with">
                {offered.slice(0, 8).map((n) => (
                  <li key={n}>
                    <button
                      type="button"
                      className="inline-flex min-h-11 items-center rounded-full border border-line bg-panel px-4 text-sm hover:border-accent"
                      onClick={() => {
                        setGame(renamePlayer(game, naming.i, n));
                        setNaming(undefined);
                      }}
                    >
                      {n}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <button type="submit" className="inline-flex min-h-12 w-full items-center justify-center rounded-xl border border-line text-sm font-semibold hover:bg-background">
              {naming.name.trim() ? "Save" : `Leave as ${tileName(naming.i)}`}
            </button>
          </form>
        </Sheet>
      )}

      {ending && (
        <Sheet title="Log this game" sub={`${game.players.length} players, turn ${game.turn}. ${gameNote(game).replace(" (Life counter)", "")}`} onClose={() => setEnding(false)}>
          <details className="group mx-3 mb-3 rounded-xl border border-line">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-sm [&::-webkit-details-marker]:hidden">
              <span className="shrink-0 font-medium">Who was at the table</span>
              <span className="truncate text-muted">{podSummary(pod) || "Optional"}</span>
            </summary>
            <div className="px-3 pb-3">
              <PodFields players={game.players.length} pod={pod} onChange={setPod} names={game.players.map((_, i) => tileName(i))} friends={friends} />
            </div>
          </details>
          <div className="grid grid-cols-3 gap-2 px-3 pb-2">
            {(["win", "loss", "draw"] as const).map((r) => (
              <button
                key={r}
                type="button"
                disabled={busy}
                onClick={() => void log(r)}
                className={`inline-flex min-h-12 items-center justify-center rounded-xl border text-sm font-semibold disabled:opacity-50 ${suggested === r ? "border-accent bg-[color-mix(in_srgb,var(--accent)_16%,transparent)]" : "border-line"}`}
              >
                {r === "win" ? "I won" : r === "loss" ? "I lost" : "Draw"}
              </button>
            ))}
          </div>
        </Sheet>
      )}
    </div>
  );
}

/** "Seat 2 · Sam, Alex · 3 commanders", for the folded pod line. */
function podSummary(pod: Pod): string {
  const named = (pod.opponents ?? []).filter((o) => o.trim()).length;
  const people = (pod.who ?? []).map((w) => w.trim()).filter(Boolean);
  return [pod.seat ? `Seat ${pod.seat}` : "", people.join(", "), named ? `${named} ${named === 1 ? "commander" : "commanders"}` : ""].filter(Boolean).join(" · ");
}
