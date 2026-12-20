import { getDb } from "@/db/client";
import { AddCardForm } from "@/components/AddCardForm";
import { knownLocations } from "@/lib/collection/locations";

export default async function AddPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const [{ q }, places] = await Promise.all([searchParams, getDb().then(knownLocations)]);
  return (
    <div className="max-w-5xl space-y-4">
      {/* The boxes and binders you have are offered as you type where a card lives. */}
      <AddCardForm initialQuery={q ?? ""} places={places.map((p) => p.location)} />
    </div>
  );
}
