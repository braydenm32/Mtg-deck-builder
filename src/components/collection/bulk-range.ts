/**
 * Range select for the Collection's Select mode (BulkSelect): shift-click on a laptop, or "Tick to
 * here" on a phone, ticks every card from the last one tapped to this one, both included.
 */

/** The cards from `from` to `to` in list order (either way round), or just `to` when `from` isn't on the page. */
export function rangeBetween(order: readonly string[], from: string | null, to: string): string[] {
  const a = from === null ? -1 : order.indexOf(from);
  const b = order.indexOf(to);
  if (b < 0) return [];
  if (a < 0) return [to];
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** The ticked set after ticking a range: everything already ticked, plus the range. */
export function tickRange(picked: ReadonlySet<string>, order: readonly string[], from: string | null, to: string): Set<string> {
  const next = new Set(picked);
  for (const id of rangeBetween(order, from, to)) next.add(id);
  return next;
}
