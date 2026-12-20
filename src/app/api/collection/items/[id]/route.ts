import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { errorResponse } from "@/lib/errors";
import { once } from "@/lib/idempotency";
import { changeCopies } from "@/lib/collection/correct";
import { getItem, moveCopies, removeItem, setItemTags, setPurchasePrice, setQuantity } from "@/lib/collection/service";
import { updateItemSchema } from "@/lib/collection/schemas";

export const runtime = "nodejs";

type Params = { params: Promise<{ id: string }> };

async function itemId(params: Params["params"]) {
  const id = Number.parseInt((await params).id, 10);
  return Number.isFinite(id) ? id : undefined;
}

/**
 * PATCH /api/collection/items/:id
 * - { "quantity": 3 } sets the stack's size (0 removes it: -> { id, removed, decks }, the decks that lost a copy)
 * - { "location": "Binder 2", "moveQuantity"?: 1 } moves copies (all by default); returns the stack
 *   they're in now, with `from`: the stack they left (null when it's gone, or the same stack), and
 *   `joined` when they joined a stack already there: its updatedAt before they did
 * - { "tags": [...] } and { "purchasePrice": 4.5 } set those; each returns the stack
 * - { "change": { printingId?, finish?, condition?, lang?, proxy? }, "count"?: 1 } corrects what the
 *   copies are (all by default), merging them into an identical stack; returns the stack they're in,
 *   with `from` (as a move), `changed` (copies) and `before` (what they were, for Undo)
 * A count, tags, price or correction may carry `seen`, the stack's updatedAt as the device last saw it: when the
 * stack has changed since (on another device), the change is turned down with 409 and the stack as
 * it is now (even when it happens to match: "one more" on an old count isn't what the other device
 * did). A lost answer is no problem: sent again with the same Idempotency-Key
 * header, any of these answers as before and does nothing more.
 */
export async function PATCH(req: Request, { params }: Params) {
  const id = await itemId(params);
  const parsed = updateItemSchema.safeParse(await req.json().catch(() => null));
  if (!id || !parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const change = parsed.data;
  try {
    const db = await getDb();
    return await once(req, db, async (claim) => {
      const item = await getItem(db, id);
      if (!item) return NextResponse.json({ error: "Not found" }, { status: 404 });
      if ("location" in change) {
        const moved = await moveCopies(db, id, change.location, change.moveQuantity, claim);
        if (!moved) return NextResponse.json({ error: "Not found" }, { status: 404 });
        const { to, joined } = moved;
        const [dest, from] = await Promise.all([getItem(db, to), to === id ? undefined : getItem(db, id)]);
        return NextResponse.json({ ...dest, from: from ?? null, ...(joined !== undefined ? { joined } : {}) });
      }
      if (change.seen !== undefined && (item.updatedAt ?? "") !== change.seen) {
        return NextResponse.json({ error: "It was changed on another device.", item }, { status: 409 });
      }
      if ("change" in change) {
        // `before`: what the copies were, so Undo can send the change back to the stack they're in now.
        const r = await changeCopies(db, id, change.change, change.count, claim);
        const [dest, from] = await Promise.all([getItem(db, r.to), r.from ? getItem(db, r.from) : undefined]);
        return NextResponse.json({ ...dest, from: from ?? null, changed: r.changed, decks: r.decks, before: r.before });
      }
      if ("tags" in change) {
        await setItemTags(db, id, change.tags, claim);
        return NextResponse.json(await getItem(db, id));
      }
      if ("purchasePrice" in change) {
        await setPurchasePrice(db, id, change.purchasePrice, claim);
        return NextResponse.json(await getItem(db, id));
      }
      // `decks`: the decks that lost a copy and were dealt again (Undo gives them the copy back).
      const decks = await setQuantity(db, id, change.quantity, claim);
      return NextResponse.json((await getItem(db, id)) ?? { id, removed: true, decks });
    });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(_req: Request, { params }: Params) {
  const id = await itemId(params);
  if (!id) return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  try {
    const db = await getDb();
    await removeItem(db, id);
    return new NextResponse(null, { status: 204 });
  } catch (e) {
    return errorResponse(e);
  }
}
