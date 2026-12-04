import type Stripe from "stripe";
import { cryptoProvider, STRIPE_API_VERSION, stripe } from "../src/sync/stripe.ts";

// Stripe-shaped objects with only the fields the sync reads, plus a few for realism. Stripe timestamps are Unix seconds.
export const T0 = 1_764_000_000; // 2025-11-24T16:00:00Z
const DAY = 86_400;

export function customer(o: Partial<Stripe.Customer> = {}): Stripe.Customer {
  return {
    id: "cus_test1",
    object: "customer",
    email: "ada@example.com",
    name: "Ada Lovelace",
    metadata: {},
    created: T0,
    livemode: false,
    ...o,
  } as unknown as Stripe.Customer;
}

export function product(o: Partial<Stripe.Product> = {}): Stripe.Product {
  return { id: "prod_test1", object: "product", name: "Pro", active: true, metadata: {}, created: T0, livemode: false, ...o } as unknown as Stripe.Product;
}

export function price(o: Partial<Stripe.Price> = {}): Stripe.Price {
  return {
    id: "price_test1",
    object: "price",
    product: "prod_test1",
    active: true,
    currency: "usd",
    unit_amount: 900,
    type: "recurring",
    recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
    lookup_key: "pro_monthly",
    metadata: {},
    created: T0,
    livemode: false,
    ...o,
  } as unknown as Stripe.Price;
}

export function subscriptionItem(o: Partial<Stripe.SubscriptionItem> = {}): Stripe.SubscriptionItem {
  return {
    id: "si_test1",
    object: "subscription_item",
    subscription: "sub_test1",
    price: price(),
    quantity: 1,
    current_period_start: T0,
    current_period_end: T0 + 30 * DAY,
    created: T0,
    metadata: {},
    ...o,
  } as unknown as Stripe.SubscriptionItem;
}

export function subscription(
  o: Partial<Stripe.Subscription> = {},
  items: Stripe.SubscriptionItem[] = [subscriptionItem()],
  itemsHasMore = false,
): Stripe.Subscription {
  return {
    id: "sub_test1",
    object: "subscription",
    customer: "cus_test1",
    status: "active",
    cancel_at_period_end: false,
    canceled_at: null,
    ended_at: null,
    trial_end: null,
    metadata: {},
    created: T0,
    livemode: false,
    items: { object: "list", data: items, has_more: itemsHasMore, url: "/v1/subscription_items?subscription=sub_test1" },
    ...o,
  } as unknown as Stripe.Subscription;
}

export function list<T>(data: T[], hasMore = false): { object: "list"; data: T[]; has_more: boolean; url: string } {
  return { object: "list", data, has_more: hasMore, url: "/v1/test" };
}

export function event(type: string, object: { id?: string; object?: string }, o: Partial<Stripe.Event> = {}): Stripe.Event {
  return {
    id: "evt_test1",
    object: "event",
    type,
    created: T0,
    api_version: STRIPE_API_VERSION,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    data: { object },
    ...o,
  } as unknown as Stripe.Event;
}

// A thin event notification (an event destination with the "Thin" payload): only the related object's ID.
export function thinEvent(type: string, relatedId: string, o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "evt_thin1",
    object: "v2.core.event",
    type,
    created: "2026-12-03T12:00:00.000Z",
    livemode: false,
    related_object: { id: relatedId, type: type.split(".")[1], url: `/v1/${type.split(".")[1]}s/${relatedId}` },
    ...o,
  };
}

// A Stripe-Signature header for `payload`, as Stripe would send it.
export function signedWebhook(payload: string, opts: { secret?: string; timestamp?: number } = {}): Promise<string> {
  return stripe().webhooks.generateTestHeaderStringAsync({
    payload,
    secret: opts.secret ?? process.env.STRIPE_WEBHOOK_SECRET!,
    timestamp: opts.timestamp,
    cryptoProvider,
  });
}
