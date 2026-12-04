import { and, eq, lt } from "drizzle-orm";
import type Stripe from "stripe";
import { customers } from "../../db/stripe-schema.ts";
import { stripe } from "../stripe.ts";
import { at, fetchOrDeleted, newer, pages } from "./shared.ts";
import type { SyncedObject } from "./types.ts";

export const customerObject: SyncedObject<Stripe.Customer> = {
  objectType: "customer",
  eventTypes: ["customer.created", "customer.updated", "customer.deleted"],

  // A deleted customer is still retrievable, as { id, object, deleted: true }.
  fetch: (id) => fetchOrDeleted(id, () => stripe().customers.retrieve(id)),

  listPages: () => pages((startingAfter) => stripe().customers.list({ limit: 100, starting_after: startingAfter })),

  async upsert(tx, c, fetchedAt, eventId) {
    const row = {
      id: c.id,
      email: c.email ?? null,
      name: c.name ?? null,
      metadata: c.metadata,
      created: at(c.created),
      raw: c,
      syncedAt: fetchedAt,
      deletedAt: null,
      lastEventId: eventId,
    };
    const written = await tx
      .insert(customers)
      .values(row)
      .onConflictDoUpdate({ target: customers.id, set: row, setWhere: newer(customers.syncedAt) })
      .returning({ id: customers.id });
    return written.length === 1;
  },

  async markDeleted(tx, id, fetchedAt, eventId) {
    await tx
      .update(customers)
      .set({ deletedAt: fetchedAt, syncedAt: fetchedAt, lastEventId: eventId })
      .where(and(eq(customers.id, id), lt(customers.syncedAt, fetchedAt)));
  },
};
