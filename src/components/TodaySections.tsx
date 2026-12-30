"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { HOME_SECTIONS, homeShows, type HomeChoice, type HomeSection } from "@/lib/today/sections";

/**
 * Today's sections under "Needs you", each with a switch: the same quiet panel and switches as the
 * prices setting. Each change saves straight away. "Needs you" itself has no switch.
 */
export function TodaySections({ initial }: { initial: HomeChoice | undefined }) {
  const router = useRouter();
  const [choice, setChoice] = useState<HomeChoice>(initial ?? {});
  const [status, setStatus] = useState<string>();

  async function set(key: HomeSection, on: boolean) {
    const prev = choice;
    setChoice({ ...choice, [key]: on });
    setStatus(undefined);
    const res = await fetch("/api/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ today: { [key]: on } }) }).catch(() => undefined);
    if (!res?.ok) {
      setChoice(prev);
      setStatus("That didn’t save. Try again.");
      return;
    }
    setStatus("Saved.");
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <fieldset className="overflow-hidden rounded-2xl border border-line bg-panel">
        <legend className="sr-only">Today</legend>
        <p className="px-4 pt-4 text-[13px] font-medium text-muted" aria-hidden>
          Today
        </p>
        {HOME_SECTIONS.map((s) => (
          <label key={s.key} className="flex min-h-16 cursor-pointer items-center justify-between gap-4 px-4 py-3">
            <span className="min-w-0">
              <span className="block">{s.label}</span>
              <span className="block text-[13px] text-muted">{s.help}</span>
            </span>
            <input
              type="checkbox"
              role="switch"
              checked={homeShows(choice, s.key)}
              onChange={(e) => set(s.key, e.target.checked)}
              className="relative h-7 w-12 shrink-0 cursor-pointer appearance-none rounded-full border border-line bg-(--panel-2) transition-colors before:absolute before:left-[3px] before:top-[3px] before:h-5 before:w-5 before:rounded-full before:bg-muted before:transition-transform checked:border-transparent checked:bg-accent checked:before:translate-x-5 checked:before:bg-white"
            />
          </label>
        ))}
      </fieldset>
      <p className="min-h-5 px-1 text-[13px] text-muted" role="status">
        {status ?? "What Today shows under “Needs you”."}
      </p>
    </div>
  );
}
