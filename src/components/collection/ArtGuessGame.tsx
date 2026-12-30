"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui";
import type { ArtGuess } from "@/lib/collection/guess";

/*
 * Name the card: the art, four names, one tap. The day's own card counts towards "right on N of your
 * last M days", kept on this device (so it works with no signal and writes nothing to the server);
 * rounds after it are for playing on. Coming back to the day's card shows how you answered.
 */

const KEY = "name-the-card.days";
/** Days kept on the device, and the days the line under the card counts. */
const KEPT = 60;
const COUNTED = 7;

type Day = { picked: string; right: boolean };

function readDays(): Record<string, Day> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? "{}") as Record<string, Day>;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

const LINK = "inline-flex min-h-11 shrink-0 items-center justify-center rounded-lg border border-line px-3.5 text-sm font-medium hover:bg-background";

export function ArtGuessGame({ guess, dayLabel }: { guess: ArtGuess; dayLabel: string }) {
  const daily = guess.round === 0;
  const [picked, setPicked] = useState<string>();
  const [days, setDays] = useState<Record<string, Day>>({});

  // How the day's card was answered on this device, if it has been (read after the first render, so it matches the server's).
  useEffect(() => {
    const kept = readDays();
    setDays(kept);
    if (daily && kept[guess.day]) setPicked(kept[guess.day].picked);
  }, [daily, guess.day]);

  function pick(name: string) {
    if (picked) return;
    setPicked(name);
    if (!daily) return;
    const next = Object.fromEntries(
      Object.entries({ ...readDays(), [guess.day]: { picked: name, right: name === guess.name } })
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, KEPT),
    );
    setDays(next);
    try {
      window.localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // No storage: today's answer just isn't remembered.
    }
  }

  const right = picked === guess.name;
  const lately = Object.entries(days)
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, COUNTED);
  const wins = lately.filter(([, d]) => d.right).length;

  return (
    <div className="mx-auto max-w-md space-y-4">
      <div>
        <h2 className="font-[family-name:var(--font-sora)] text-xl font-bold">Which of your cards is this?</h2>
        <p className="text-sm text-muted">{daily ? `Today’s card · ${dayLabel}` : "One more, for fun. Only the day’s card counts."}</p>
      </div>

      <div className="relative aspect-[4/3] w-full overflow-hidden rounded-2xl border border-line bg-skeleton">
        <Image src={guess.art} alt="The art of one of your cards" fill priority sizes="(min-width: 640px) 448px, 100vw" className="object-cover" />
      </div>

      <ul className="space-y-2" aria-label="Names to choose from">
        {guess.choices.map((name) => (
          <li key={name}>
            <button
              type="button"
              onClick={() => pick(name)}
              disabled={!!picked}
              aria-pressed={picked === name}
              className={`flex min-h-12 w-full items-center justify-between gap-3 rounded-xl border bg-panel px-4 py-2 text-left text-base font-medium ${
                picked && name === guess.name ? "border-accent" : "border-line"
              } ${picked && name !== guess.name && name !== picked ? "opacity-60" : ""} ${picked ? "" : "hover:bg-background"}`}
            >
              <span className="min-w-0">{name}</span>
              {picked && name === guess.name && <Badge tone="ok">That&rsquo;s it</Badge>}
              {picked && name === picked && name !== guess.name && <Badge tone="danger">Your pick</Badge>}
            </button>
          </li>
        ))}
      </ul>

      <div aria-live="polite">
        {picked && (
          <div className="flex gap-3 rounded-2xl border border-line bg-panel p-3">
            <Link href={`/collection/${guess.oracleId}`} aria-label={guess.name} className="relative aspect-[488/680] w-24 shrink-0 overflow-hidden rounded-[4.5%] bg-skeleton">
              <Image src={guess.image} alt="" fill sizes="96px" className="object-cover" />
            </Link>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <p className="font-medium">{right ? `Yes, ${guess.name}.` : `It’s ${guess.name}.`}</p>
              <p className="text-sm text-muted tabular-nums">
                {daily ? "A new card tomorrow." : "Today’s card is the one that counts."}
                {daily && lately.length > 1 ? ` Right on ${wins} of your last ${lately.length} days.` : ""}
              </p>
              <div className="mt-auto flex flex-wrap gap-2">
                <Link href={`/collection/guess?n=${guess.round + 1}`} className={LINK}>
                  {daily ? "Play another" : "Another"}
                </Link>
                {!daily && (
                  <Link href="/collection/guess" className="inline-flex min-h-11 items-center px-1 text-sm text-muted hover:text-foreground">
                    Today&rsquo;s card
                  </Link>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
