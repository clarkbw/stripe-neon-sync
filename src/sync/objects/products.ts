import { and, eq, lt } from "drizzle-orm";
import type Stripe from "stripe";
import { products } from "../../db/stripe-schema.ts";
import { stripe } from "../stripe.ts";
import { at, fetchOrDeleted, newer, pages } from "./shared.ts";
import type { SyncedObject } from "./types.ts";

export const productObject: SyncedObject<Stripe.Product> = {
  objectType: "product",
  eventTypes: ["product.created", "product.updated", "product.deleted"],

  // A deleted product answers 404 resource_missing.
  fetch: (id) => fetchOrDeleted(id, () => stripe().products.retrieve(id)),

  // No `active` filter: archived products are mirrored too.
  listPages: () => pages((startingAfter) => stripe().products.list({ limit: 100, starting_after: startingAfter })),

  async upsert(tx, p, fetchedAt, eventId) {
    const row = {
      id: p.id,
      name: p.name,
      active: p.active,
      metadata: p.metadata,
      created: at(p.created),
      raw: p,
      syncedAt: fetchedAt,
      deletedAt: null,
      lastEventId: eventId,
    };
    const written = await tx
      .insert(products)
      .values(row)
      .onConflictDoUpdate({ target: products.id, set: row, setWhere: newer(products.syncedAt) })
      .returning({ id: products.id });
    return written.length === 1;
  },

  async markDeleted(tx, id, fetchedAt, eventId) {
    await tx
      .update(products)
      .set({ deletedAt: fetchedAt, syncedAt: fetchedAt, lastEventId: eventId })
      .where(and(eq(products.id, id), lt(products.syncedAt, fetchedAt)));
  },
};
