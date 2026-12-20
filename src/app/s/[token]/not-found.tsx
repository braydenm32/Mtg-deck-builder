import { Panel } from "@/components/ui";

/** A deck link that's wrong or was turned off: said to the friend who opened it, not to the app's owner. */
export default function SharedDeckNotFound() {
  return (
    <Panel className="max-w-xl space-y-2 p-5">
      <p className="font-medium">This deck isn&apos;t shared any more.</p>
      <p className="text-sm text-muted">The link was turned off or mistyped. Ask whoever sent it for a new one.</p>
    </Panel>
  );
}
