import { cookies } from "next/headers";
import { CardsView } from "@/components/deck/CardsView";
import { chooseView, VIEWS } from "@/lib/view-pref";
import { cardGroups, groupLabel, groupOf, GROUPS } from "@/components/deck/card-groups";
import { loadDeck } from "../data";

export default async function DeckCards({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ group?: string; view?: string }> }) {
  const { id } = await params;
  const [sp, jar] = await Promise.all([searchParams, cookies()]);
  // Rows or piles: as the address says, else as this device last showed a deck.
  const view = chooseView("deck", sp.view, jar.get(VIEWS.deck.cookie)?.value);
  const group = groupOf(sp.group);
  const v = await loadDeck(id);
  const sorted = cardGroups(v, group);
  return <CardsView v={v} groups={[...GROUPS]} group={group} keys={sorted} label={(k) => groupLabel(k, group)} view={view} />;
}
