import { bigint, boolean, index, integer, jsonb, pgSchema, text, timestamp } from "drizzle-orm/pg-core";

// Every table the sync owns lives in the Postgres schema "stripe", apart from the app's "public" (spec §3.1).
// Apps read the mirror tables and never write to this schema.
export const stripeSchema = pgSchema("stripe");

const tstz = (name: string) => timestamp(name, { withTimezone: true });
const metadata = () => jsonb("metadata").$type<Record<string, string>>().notNull();

// Spec §5: every mirror table keeps the whole Stripe object in raw, when it was read (synced_at, which only ever
// moves forward), a soft delete, and the event that last wrote it (null for a backfill).
const mirrored = () => ({
  raw: jsonb("raw").notNull(),
  syncedAt: tstz("synced_at").notNull(),
  deletedAt: tstz("deleted_at"),
  lastEventId: text("last_event_id"),
});

// No foreign keys between mirror tables: a price can sync before its product (spec §5). Indexes cover the joins.

export const customers = stripeSchema.table(
  "customers",
  {
    id: text("id").primaryKey(),
    email: text("email"),
    name: text("name"),
    metadata: metadata(),
    created: tstz("created").notNull(),
    ...mirrored(),
  },
  (t) => [index("customers_email_idx").on(t.email)],
);

export const products = stripeSchema.table("products", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  active: boolean("active").notNull(),
  metadata: metadata(),
  created: tstz("created").notNull(),
  ...mirrored(),
});

export const prices = stripeSchema.table(
  "prices",
  {
    id: text("id").primaryKey(),
    product: text("product").notNull(),
    active: boolean("active").notNull(),
    currency: text("currency").notNull(),
    // Minor units (cents). null for a custom-amount price.
    unitAmount: bigint("unit_amount", { mode: "number" }),
    type: text("type").notNull(),
    recurringInterval: text("recurring_interval"),
    recurringIntervalCount: integer("recurring_interval_count"),
    lookupKey: text("lookup_key"),
    metadata: metadata(),
    created: tstz("created").notNull(),
    ...mirrored(),
  },
  (t) => [index("prices_product_idx").on(t.product), index("prices_lookup_key_idx").on(t.lookupKey)],
);

export const subscriptions = stripeSchema.table(
  "subscriptions",
  {
    id: text("id").primaryKey(),
    customer: text("customer").notNull(),
    status: text("status").notNull(),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull(),
    canceledAt: tstz("canceled_at"),
    endedAt: tstz("ended_at"),
    trialEnd: tstz("trial_end"),
    metadata: metadata(),
    created: tstz("created").notNull(),
    ...mirrored(),
  },
  (t) => [index("subscriptions_customer_idx").on(t.customer), index("subscriptions_status_idx").on(t.status)],
);

// Billing periods live on items in recent Stripe API versions (spec §5).
export const subscriptionItems = stripeSchema.table(
  "subscription_items",
  {
    id: text("id").primaryKey(),
    subscription: text("subscription").notNull(),
    price: text("price").notNull(),
    quantity: integer("quantity"),
    currentPeriodStart: tstz("current_period_start").notNull(),
    currentPeriodEnd: tstz("current_period_end").notNull(),
    ...mirrored(),
  },
  (t) => [
    index("subscription_items_subscription_idx").on(t.subscription),
    index("subscription_items_price_idx").on(t.price),
  ],
);

export type EventSource = "webhook" | "reconcile";
export type EventStatus = "pending" | "processing" | "done" | "failed" | "dead";

// The outbox (spec §4.1). One row per Stripe event ID, so a redelivery is a no-op.
export const syncEvents = stripeSchema.table(
  "sync_events",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    objectType: text("object_type").notNull(),
    objectId: text("object_id").notNull(),
    source: text("source").$type<EventSource>().notNull(),
    status: text("status").$type<EventStatus>().notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: tstz("next_attempt_at").notNull(),
    claimedAt: tstz("claimed_at"),
    processedAt: tstz("processed_at"),
    lastError: text("last_error"),
    // When Stripe created the event.
    created: tstz("created").notNull(),
    receivedAt: tstz("received_at").notNull().defaultNow(),
  },
  (t) => [index("sync_events_due_idx").on(t.status, t.nextAttemptAt)],
);

// Small key/value state: the reconcile cursor (spec §4.5).
export const syncState = stripeSchema.table("sync_state", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});
