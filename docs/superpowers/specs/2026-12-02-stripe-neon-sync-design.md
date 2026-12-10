# Stripe → Neon sync: design

Date: 2026-12-02 · Status: draft for owner review

## 1. Goal

An open-source template repo that keeps a Neon Postgres database in sync with Stripe. Stripe is the source of truth:
webhooks say *that* something changed; a worker reads the current object from the Stripe API and upserts it.

Audiences:

- **Developers adding Stripe to a Neon app**: clone it, run it in five minutes, copy `src/sync` into their app.
- **Promotion**: a demo you can show in a short video (test checkout → rows appear in Neon) and a blog post.
- **Existing apps**: an app adding paid plans copies the sync module in, alongside its own tables.

Success: a new user goes from clone to a test-mode subscription synced into their Neon branch with `npm run dev` and
the Stripe CLI; an existing app adopts it without changing the module.

### Non-goals (v1)

- Invoices, checkout sessions, payment intents, charges, refunds. The object registry (§4.3) is how they get added later.
- An npm package. Template first; extract a package only once two projects using it show what is shared.
- Live- and test-mode data in one database. One mode per Neon branch (§6).
- Writing to Stripe from the database (no two-way sync).

## 2. Prior art

Supabase's `stripe-sync-engine` mirrors Stripe into Postgres with fully typed columns. This template differs on
purpose: it is small enough to read in one sitting, Neon-native (Functions, schedule triggers, branches), uses a
hybrid typed + `raw jsonb` schema, and always fetches the latest object instead of applying payload snapshots.

## 3. Architecture

One Neon Function, `app` (Node 24): Hono, Drizzle, `pg`, and the official `stripe` Node SDK with a pinned API
version (whichever the SDK pins at implementation time, recorded in the README). The SDK uses
`Stripe.createFetchHttpClient()` and `Stripe.createSubtleCryptoProvider()`.

```
src/
  index.ts              Hono app; mounts routes
  routes/
    webhook.ts          POST /stripe/webhook
    jobs.ts             POST /jobs/sweep, POST /jobs/reconcile (schedule triggers)
    demo.ts             GET /, POST /demo/checkout, GET /demo/status, GET /demo/status.json
  sync/
    outbox.ts           record / claim / complete / fail / claimDue for stripe.sync_events
    backoff.ts          the retry schedule
    lock.ts             the per-object advisory lock
    worker.ts           processEvent: claim → lock → fetch → upsert → complete; sweepDue
    objects/            the registry: one file per object type, plus index.ts, types.ts, shared.ts
    reconcile.ts        replay /v1/events since the cursor
    backfill.ts         list and upsert every registered type
    errors.ts           retryable vs permanent
    stripe.ts           the configured Stripe client
  db/
    client.ts
    stripe-schema.ts    Drizzle definitions for every table in the `stripe` schema
scripts/
  backfill.ts           npm run backfill
  seed.ts               npm run seed: test-mode products and prices
  dev.sh                npm run dev: local function + stripe listen
  migrate.ts            apply drizzle/ migrations
  neon-env.sh           write a branch's connection strings into .env.test / .env.local
  event-types.ts        print the handled event types
drizzle/                migrations
neon.ts                 function, env and triggers (@neon/config)
```

The shape is webhook → outbox → background worker → sweeper.

### 3.1 Everything in the `stripe` schema

The sync is a managed component, so every table it owns lives in the Postgres schema `stripe`, apart from the
application's `public`: the mirror tables and the bookkeeping (`stripe.sync_events`, `stripe.sync_state`). Apps read
the mirror tables and never write to the `stripe` schema.

### 3.2 Triggers

| trigger | cron | path | purpose |
|---|---|---|---|
| `sweep` | `*/5 * * * *` | `/jobs/sweep` | retry due and stuck events |
| `reconcile` | `0 3 * * *` | `/jobs/reconcile` | replay missed events from the Events API |

Both are on by default. A dev deploy turns both off (env `TRIGGERS=off`).

## 4. Data flow

### 4.1 Webhook: `POST /stripe/webhook`

1. Read the raw body as text; verify with `stripe.webhooks.constructEventAsync(body, signature, STRIPE_WEBHOOK_SECRET)`.
   Missing or bad signature → 400.
   A thin event notification (`object: "v2.core.event"`) is verified with `parseEventNotificationAsync` instead; its
   `v1.<type>` names the snapshot type and `related_object.id` the object, which is all the worker needs. An unset
   `STRIPE_WEBHOOK_SECRET` → 500, so Stripe keeps the event; nothing else requires it.
2. Look up `event.type` in the registry. Not handled → 200, nothing stored, logged at debug.
3. `INSERT INTO stripe.sync_events (id, type, object_type, object_id, source, status, attempts, next_attempt_at)
   VALUES (event.id, …, 'webhook', 'pending', 0, now()) ON CONFLICT (id) DO NOTHING`. `object_type` and
   `object_id` come from `event.data.object.object` and `.id`, mapped through the registry (e.g.
   `customer.subscription.updated` → `subscription`).
4. Insert fails → 500, so Stripe retries (it does, for up to three days).
5. 200, then `waitUntil(processEvent(id))` when the row is new.

### 4.2 Worker: `processEvent`

1. Claim: `UPDATE stripe.sync_events SET status='processing', attempts=attempts+1, claimed_at=now()
   WHERE id=$1 AND status IN ('pending','failed') RETURNING *`. No row → another worker has it; stop.
2. In one transaction:
   1. `SELECT pg_advisory_xact_lock(hashtextextended('stripe:' || object_id, 0))`. Transaction-scoped, so it works
      through Neon's pooled (PgBouncer transaction-mode) connection. It serialises fetch + upsert per object, so a
      later fetch can never be overwritten by an earlier one.
   2. `fetchedAt = now()`; fetch the object from Stripe through the registry.
   3. Upsert typed columns + `raw` + `synced_at = fetchedAt` + `last_event_id`.
   4. Deleted object (`deleted: true`) or a `resource_missing` 404 → set `deleted_at = now()`, keep the row.
3. Mark the event `done` (`processed_at = now()`, `last_error = null`).

### 4.3 The object registry (`src/sync/objects/`)

Each entry:

```ts
type SyncedObject<T> = {
  objectType: string;                 // 'customer'
  eventTypes: string[];               // ['customer.created', 'customer.updated', 'customer.deleted']
  fetch(id: string): Promise<T | Deleted>;
  listPages(): AsyncIterable<{ fetchedAt: Date; data: T[] }>;  // for backfill; fetchedAt = when the page was requested
  upsert(tx: Tx, obj: T, fetchedAt: Date, eventId: string | null): Promise<boolean>;  // true when it wrote
  markDeleted(tx: Tx, id: string, fetchedAt: Date, eventId: string | null): Promise<void>;
};
```

v1 entries:

| object | events | fetch | list |
|---|---|---|---|
| `customer` | `customer.created/updated/deleted` | `customers.retrieve` | `customers.list` |
| `product` | `product.created/updated/deleted` | `products.retrieve` | `products.list` (active and inactive) |
| `price` | `price.created/updated/deleted` | `prices.retrieve` | `prices.list` (active and inactive) |
| `subscription` | `customer.subscription.*` (created, updated, deleted, paused, resumed, trial_will_end, pending_update_applied, pending_update_expired) | `subscriptions.retrieve` | `subscriptions.list({ status: 'all' })` |

Subscription items are written by the subscription upsert, never on their own, and only when the subscription write
itself won: page through `items` when `has_more`, upsert each, and set `deleted_at` on that subscription's live items
that are not in the fetched set (soft delete, like every other row; a re-added item is live again).

Adding an object type = a table in `stripe-schema.ts`, a migration, a file in `src/sync/objects/` and a line in its
`registry`. Nothing else changes.

### 4.4 Errors and retries

- Retryable: Stripe 429 / 5xx / connection errors, Postgres errors. → `status='failed'`, `last_error`, and
  `next_attempt_at` after 1m, 5m, 30m, 2h, 12h, then 12h.
- After the 8th attempt, or on a non-retryable error (Stripe 401/403, invalid request other than `resource_missing`,
  a registry miss) → `status='dead'`, logged at error. Dead events are kept for inspection.
- Sweep (`/jobs/sweep`): `claimDue` takes up to 25 rows that are `pending` or `failed` and due (a `pending` row is left behind when the isolate dies before `waitUntil` runs), or `processing` with
  `claimed_at` older than 10 minutes; processes them one at a time within a 10-minute budget.

### 4.5 Reconcile: `/jobs/reconcile`

1. Read `stripe.sync_state['events_cursor']` (a timestamp). None → now − 3 days.
2. `events.list({ created: { gte: cursor − 1h }, types: <all handled types> })`, auto-paginated. The hour of overlap
   is deliberate: the `ON CONFLICT` makes re-seen events free. The Events API keeps 30 days.
3. Insert each with `source='reconcile'`.
4. Save the run's start time as the cursor, only after every page was listed and recorded, so a failed run is simply
   repeated by the next one.
5. Process the newly recorded rows within a 10-minute budget; rows left over are due, so the sweep takes them.

### 4.6 Backfill: `npm run backfill`

For each registry entry, `listPages()` and upsert each object under its advisory lock with `fetchedAt` = when its
page was requested. A list response is a fresh read from Stripe, so no per-object fetch is needed.

### 4.7 Monotonic upserts

Every upsert is `INSERT … ON CONFLICT (id) DO UPDATE … WHERE stripe.<table>.synced_at < excluded.synced_at`. With the
advisory lock this is redundant for the worker, but it stops a backfill page fetched before a webhook was processed
from overwriting the newer row.

## 5. Tables

Every mirror table also has `raw jsonb not null`, `synced_at timestamptz not null`, `deleted_at timestamptz`,
`last_event_id text`. Timestamps from Stripe (Unix seconds) are stored as `timestamptz`; amounts as `bigint`
minor units; `metadata` as `jsonb`.

| table | typed columns | indexes |
|---|---|---|
| `stripe.customers` | `id` pk, `email`, `name`, `metadata`, `created` | `email` |
| `stripe.products` | `id` pk, `name`, `active`, `metadata`, `created` | |
| `stripe.prices` | `id` pk, `product`, `active`, `currency`, `unit_amount`, `type`, `recurring_interval`, `recurring_interval_count`, `lookup_key`, `metadata`, `created` | `product`, `lookup_key` |
| `stripe.subscriptions` | `id` pk, `customer`, `status`, `cancel_at_period_end`, `canceled_at`, `ended_at`, `trial_end`, `metadata`, `created` | `customer`, `status` |
| `stripe.subscription_items` | `id` pk, `subscription`, `price`, `quantity`, `current_period_start`, `current_period_end` | `subscription`, `price` |

- No foreign keys between mirror tables: a price can sync before its product, and a constraint would turn that
  ordering into failures. Indexes cover the joins.
- Period dates are on `subscription_items`, where recent Stripe API versions put them.

Bookkeeping:

| table | columns |
|---|---|
| `stripe.sync_events` | `id` text pk (evt_…), `type`, `object_type`, `object_id`, `source` ('webhook' \| 'reconcile'), `status` ('pending' \| 'processing' \| 'done' \| 'failed' \| 'dead'), `attempts`, `next_attempt_at`, `claimed_at`, `processed_at`, `last_error`, `received_at`. Index on `(status, next_attempt_at)`. |
| `stripe.sync_state` | `key` text pk, `value` jsonb, `updated_at` |

The README includes the "is this user on a paid plan?" query: join the app's user (via `customers.metadata.user_id`
or the app's own column) to `subscriptions` where `status in ('active','trialing')` and `deleted_at is null`.

## 6. Configuration and environments

Env on the function (never in the repo): `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `DATABASE_URL`, `DEMO`
(`on`/off), `LOG_LEVEL`.

- One Stripe mode per Neon branch: a test-mode key on dev branches, the live key on `main`. No `livemode` column.
- Each branch's function has its own webhook endpoint and secret in Stripe.

## 7. Demo page

Hono's `html` tagged template (escapes interpolations), no JSX and no frontend build. Mounted only when `DEMO=on` **and** `STRIPE_SECRET_KEY` starts with `sk_test_`;
otherwise the routes return 404.

- `GET /`: active recurring prices read from `stripe.prices` (the page itself shows the sync), each with Subscribe.
- `POST /demo/checkout`: creates a Checkout Session (`mode: 'subscription'`), redirects to Stripe.
- `GET /demo/status?session_id=…`: polls `/demo/status.json` every second, showing the customer, subscription and
  item rows as they arrive, with `synced_at` and the event that wrote them.

## 8. Jobs auth

Require the `x-neon-trigger-invocation-id` header (Neon strips client-supplied `X-Neon-*` headers) and a
valid `parseTriggerDelivery` from `@neon/functions/triggers`; otherwise 401 / 400.

## 9. Local development

- Neon branches: `dev` for `npm run dev`, `test` for Vitest (its tables are truncated between tests).
- `npm run dev`: the function locally (`neon dev`, port 8787) against the linked `dev` branch, plus
  `stripe listen --forward-to localhost:8787/stripe/webhook`; the script writes the CLI's `whsec_` into
  `.env.local` without printing it.
- `npm run seed`: test-mode products and prices tagged `metadata.template = 'stripe-neon-sync'`; idempotent by
  lookup key.
- `npm run backfill`; `stripe trigger customer.subscription.created` exercises the whole path.

## 10. Testing

Vitest. Integration tests run against a real Neon branch (CI: an expiring child branch per run); Stripe is mocked with
msw intercepting the SDK's fetch client, using recorded test-mode fixtures. No live Stripe in CI; the Stripe CLI smoke
check is documented.

Required cases:

1. Bad or missing signature → 400, no row.
2. The same event twice → one `sync_events` row, one upsert.
3. Events out of order → the table holds the latest fetched state.
4. Unhandled event type → 200, no row.
5. Stripe 429 → `failed` with backoff; the sweep later completes it.
6. Eighth failure → `dead`.
7. Deleted customer / missing product → `deleted_at` set, row kept.
8. Subscription with more than one page of items → item set replaced exactly.
9. Reconcile inserts and processes an event the webhook missed; re-running is a no-op.
10. A backfill page older than the current row doesn't overwrite it.
11. Demo routes 404 with a live key or `DEMO` unset.
12. Jobs without the trigger header → 401.

## 11. Repo and docs

- MIT license. The GitHub org and repo name are decided before the first push.
- README: five-minute quickstart, architecture diagram, how retries and reconcile work, adding an object type, using it
  in your app (copy `src/sync`, `src/db/stripe-schema.ts`, the migration), costs and limits (one Stripe read per
  event; Stripe's live-mode read limit is 100/s).
- CI: GitHub Actions running typecheck and tests against an expiring Neon branch.
