import { and, eq, isNull, lt, notInArray } from "drizzle-orm";
import type Stripe from "stripe";
import { subscriptionItems, subscriptions } from "../../db/stripe-schema.ts";
import { stripe } from "../stripe.ts";
import { at, atOrNull, fetchOrDeleted, idOf, newer, pages } from "./shared.ts";
import type { SyncedObject, Tx } from "./types.ts";

// A subscription embeds one page of items; when there are more, read them all, so the item set is complete.
async function withAllItems(sub: Stripe.Subscription): Promise<Stripe.Subscription> {
  if (!sub.items.has_more) return sub;
  const data: Stripe.SubscriptionItem[] = [];
  for await (const item of stripe().subscriptionItems.list({ subscription: sub.id, limit: 100 })) data.push(item);
  return { ...sub, items: { ...sub.items, data, has_more: false } };
}

async function upsertItems(tx: Tx, sub: Stripe.Subscription, fetchedAt: Date, eventId: string | null): Promise<void> {
  for (const item of sub.items.data) {
    const row = {
      id: item.id,
      subscription: sub.id,
      price: item.price.id,
      quantity: item.quantity ?? null,
      currentPeriodStart: at(item.current_period_start),
      currentPeriodEnd: at(item.current_period_end),
      raw: item,
      syncedAt: fetchedAt,
      deletedAt: null,
      lastEventId: eventId,
    };
    await tx
      .insert(subscriptionItems)
      .values(row)
      .onConflictDoUpdate({ target: subscriptionItems.id, set: row, setWhere: newer(subscriptionItems.syncedAt) });
  }
  // Items no longer on the subscription are soft-deleted, like every other row (spec §4.3).
  const ids = sub.items.data.map((item) => item.id);
  await tx
    .update(subscriptionItems)
    .set({ deletedAt: fetchedAt, syncedAt: fetchedAt, lastEventId: eventId })
    .where(
      and(
        eq(subscriptionItems.subscription, sub.id),
        isNull(subscriptionItems.deletedAt),
        ids.length > 0 ? notInArray(subscriptionItems.id, ids) : undefined,
      ),
    );
}

export const subscriptionObject: SyncedObject<Stripe.Subscription> = {
  objectType: "subscription",
  eventTypes: [
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
    "customer.subscription.paused",
    "customer.subscription.resumed",
    "customer.subscription.trial_will_end",
    "customer.subscription.pending_update_applied",
    "customer.subscription.pending_update_expired",
  ],

  // A canceled subscription is still retrievable; customer.subscription.deleted just means status "canceled".
  fetch: (id) => fetchOrDeleted(id, async () => withAllItems(await stripe().subscriptions.retrieve(id))),

  async *listPages() {
    const all = pages((startingAfter) => stripe().subscriptions.list({ status: "all", limit: 100, starting_after: startingAfter }));
    for await (const page of all) {
      const data: Stripe.Subscription[] = [];
      for (const sub of page.data) data.push(await withAllItems(sub));
      yield { fetchedAt: page.fetchedAt, data };
    }
  },

  async upsert(tx, s, fetchedAt, eventId) {
    const row = {
      id: s.id,
      customer: idOf(s.customer),
      status: s.status,
      cancelAtPeriodEnd: s.cancel_at_period_end,
      canceledAt: atOrNull(s.canceled_at),
      endedAt: atOrNull(s.ended_at),
      trialEnd: atOrNull(s.trial_end),
      metadata: s.metadata,
      created: at(s.created),
      raw: s,
      syncedAt: fetchedAt,
      deletedAt: null,
      lastEventId: eventId,
    };
    const written = await tx
      .insert(subscriptions)
      .values(row)
      .onConflictDoUpdate({ target: subscriptions.id, set: row, setWhere: newer(subscriptions.syncedAt) })
      .returning({ id: subscriptions.id });
    // The items are only as new as the subscription read they came with.
    if (written.length === 0) return false;
    await upsertItems(tx, s, fetchedAt, eventId);
    return true;
  },

  async markDeleted(tx, id, fetchedAt, eventId) {
    const gone = { deletedAt: fetchedAt, syncedAt: fetchedAt, lastEventId: eventId };
    await tx.update(subscriptions).set(gone).where(and(eq(subscriptions.id, id), lt(subscriptions.syncedAt, fetchedAt)));
    await tx
      .update(subscriptionItems)
      .set(gone)
      .where(and(eq(subscriptionItems.subscription, id), isNull(subscriptionItems.deletedAt)));
  },
};
