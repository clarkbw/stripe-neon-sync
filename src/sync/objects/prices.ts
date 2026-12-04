import { and, eq, lt } from "drizzle-orm";
import type Stripe from "stripe";
import { prices } from "../../db/stripe-schema.ts";
import { stripe } from "../stripe.ts";
import { at, fetchOrDeleted, idOf, newer, pages } from "./shared.ts";
import type { SyncedObject } from "./types.ts";

export const priceObject: SyncedObject<Stripe.Price> = {
  objectType: "price",
  eventTypes: ["price.created", "price.updated", "price.deleted"],

  fetch: (id) => fetchOrDeleted(id, () => stripe().prices.retrieve(id)),

  // No `active` filter: archived prices are mirrored too.
  listPages: () => pages((startingAfter) => stripe().prices.list({ limit: 100, starting_after: startingAfter })),

  async upsert(tx, p, fetchedAt, eventId) {
    const row = {
      id: p.id,
      product: idOf(p.product),
      active: p.active,
      currency: p.currency,
      unitAmount: p.unit_amount,
      type: p.type,
      recurringInterval: p.recurring?.interval ?? null,
      recurringIntervalCount: p.recurring?.interval_count ?? null,
      lookupKey: p.lookup_key,
      metadata: p.metadata,
      created: at(p.created),
      raw: p,
      syncedAt: fetchedAt,
      deletedAt: null,
      lastEventId: eventId,
    };
    const written = await tx
      .insert(prices)
      .values(row)
      .onConflictDoUpdate({ target: prices.id, set: row, setWhere: newer(prices.syncedAt) })
      .returning({ id: prices.id });
    return written.length === 1;
  },

  async markDeleted(tx, id, fetchedAt, eventId) {
    await tx
      .update(prices)
      .set({ deletedAt: fetchedAt, syncedAt: fetchedAt, lastEventId: eventId })
      .where(and(eq(prices.id, id), lt(prices.syncedAt, fetchedAt)));
  },
};
