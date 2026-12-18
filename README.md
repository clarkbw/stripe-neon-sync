# Stripe → Neon sync

Keep a [Neon](https://neon.com) Postgres database in sync with Stripe. Webhooks tell the sync *that* something
changed; a worker reads the object from the Stripe API and writes what Stripe says now. Stripe stays the source of
truth, so duplicate, late and out-of-order webhooks can't corrupt your tables.

It mirrors customers, products, prices, subscriptions and subscription items into a `stripe` schema, apart from your
app's tables, and runs as one [Neon Function](https://neon.com/docs/functions) next to the database.

## How it works

```
Stripe ──webhook──▶ POST /stripe/webhook ──▶ stripe.sync_events (outbox) ──200──▶ Stripe
                                                     │
                                          waitUntil  ▼
                         lock the object ─▶ GET it from Stripe ─▶ upsert stripe.<table>
                                                     ▲
             sweep (every 5 min): retry failed and stuck events
             reconcile (nightly): replay /v1/events since the last run, record anything missed
             npm run backfill: list everything, for a first install or a rebuild
```

- **Outbox.** The webhook verifies Stripe's signature, records the event (one row per `evt_` ID, so redeliveries are
  no-ops) and answers 200 before doing any work. If the database is down it answers 500 and Stripe retries.
- **Fetch the latest.** The worker ignores the payload's copy of the object. Under a per-object
  `pg_advisory_xact_lock` it reads the object from Stripe and upserts it; every upsert only replaces an older read.
- **Retries.** Stripe 429s, 5xx and database errors back off 1 min, 5 min, 30 min, 2 h, then 12 h; the eighth
  failure is final (`status = 'dead'`, logged at error). Bad keys and other permanent errors are dead at once.
- **Deletes are soft.** A deleted customer or product keeps its row with `deleted_at` set.
- **Tables.** Typed columns for what apps query, plus the whole object in `raw jsonb`. No foreign keys: a price can
  arrive before its product.

| table | typed columns |
|---|---|
| `stripe.customers` | `id, email, name, metadata, created` |
| `stripe.products` | `id, name, active, metadata, created` |
| `stripe.prices` | `id, product, active, currency, unit_amount, type, recurring_interval, recurring_interval_count, lookup_key, metadata, created` |
| `stripe.subscriptions` | `id, customer, status, cancel_at_period_end, canceled_at, ended_at, trial_end, metadata, created` |
| `stripe.subscription_items` | `id, subscription, price, quantity, current_period_start, current_period_end` |

Each also has `raw`, `synced_at`, `deleted_at` and `last_event_id`. `stripe.sync_events` is the outbox and
`stripe.sync_state` holds the reconcile cursor.

## Quickstart (test mode, about five minutes)

You need Node 24, the [Neon CLI](https://neon.com/docs/reference/neon-cli) and the
[Stripe CLI](https://docs.stripe.com/stripe-cli), both logged in.

```sh
npm ci
neon link --project-name stripe-neon-sync --region-id aws-us-east-2   # add --org-id <id> for an org-scoped key
neon branches create --name test > /dev/null   # it prints a connection string; keep it out of your scrollback
neon branches create --name dev > /dev/null
neon link --branch dev
scripts/neon-env.sh test         # .env.test, for npm test
cp .env.example .env.local && chmod 600 .env.local
scripts/neon-env.sh dev          # adds the dev branch's DATABASE_URL to .env.local
```

Put a test-mode key in `.env.local` as `STRIPE_SECRET_KEY`: the sandbox's `sk_test_…` key, or a restricted
`rk_test_…` key with the permissions in [Stripe keys](#stripe-keys). Then:

```sh
npm run db:migrate:dev   # create the stripe schema on dev
npm run dev              # the function on :8787, with `stripe listen` forwarding webhooks
```

`npm run dev` forwards events from the account `STRIPE_SECRET_KEY` belongs to. In a second terminal:

```sh
npm run seed             # two test-mode plans; their webhooks bring them into Neon
```

Open http://localhost:8787, subscribe with card `4242 4242 4242 4242`, and watch the customer, subscription and items
appear. If the account already had prices before `npm run dev` started, `npm run backfill` brings those in. To fire
events by hand, use the same key: `STRIPE_API_KEY=<your test key> stripe trigger customer.subscription.created`.

## Stripe keys

The key's mode is in its prefix: `sk_test_` / `rk_test_` (sandbox) or `sk_live_` / `rk_live_` (live). `sk_` keys have
full access; `rk_` keys are restricted to the permissions you pick, which is what Stripe now creates by default.
The demo, `npm run seed` and `npm run dev` accept only test-mode keys, and refuse a live one.

What each part of the template calls, as permissions in the Dashboard's "Create secret key" flow
([reference](https://docs.stripe.com/keys/permissions-reference)):

| Used by | Permissions |
|---|---|
| The sync: webhook worker, sweep, reconcile, backfill | Read: `customer_read`, `product_read`, `plan_read` (prices), `subscription_read`, `event_read` |
| `npm run seed` | Write: `product_write`, `plan_write` |
| The demo page | Write: `checkout_session_write` |

In production, give the function a restricted live key with only the sync's read permissions: it never writes to
Stripe. For local development, the sandbox's own `sk_test_` key is simplest. `stripe listen` and `stripe trigger`
run as that key (`npm run dev` passes it as `STRIPE_API_KEY`), and `stripe trigger` creates customers, payment
methods and subscriptions. If they refuse a restricted key, use the `sk_test_` key.

## Use it in your app

Query the mirror like any table. Is this user on a paid plan?

```sql
select s.id, s.status, i.current_period_end
from stripe.customers c
join stripe.subscriptions s on s.customer = c.id
join stripe.subscription_items i on i.subscription = s.id and i.deleted_at is null
where c.metadata->>'user_id' = $1
  and s.status in ('active', 'trialing')
  and s.deleted_at is null;
```

Set `metadata.user_id` when you create the Stripe customer (or keep a `stripe_customer_id` column on your users).

To bring the sync into an existing Neon Function app:

1. Copy `src/sync/` into your app, and edit `src/sync/host.ts` to export your app's `db()`, `log`, `background()`
   and Stripe settings. Nothing else in `src/sync/` imports from outside it.
2. Mount `webhook` (`src/sync/routes/webhook.ts`) at `/stripe` and `jobs` (`src/sync/routes/jobs.ts`) wherever your
   jobs live, and add the two triggers from `neon.ts` with those paths.
3. Create the `stripe` schema with your app's own migrations, not by copying `drizzle/` (that would replace your
   migration journal):
   - with drizzle-kit, add `src/sync/schema.ts` to `schema` in your `drizzle.config.ts` and run `drizzle-kit generate`;
   - otherwise, apply `drizzle/0000_stripe_baseline.sql` as your next migration.

Your app's own tables stay in `public`.

## Add an object type

Invoices, say:

1. A table in `src/sync/schema.ts` with typed columns and `...mirrored()`; `npm run db:generate`.
2. `src/sync/objects/invoices.ts`: a `SyncedObject<Stripe.Invoice>` with its `eventTypes`, `fetch`, `listPages`,
   `upsert` and `markDeleted` (copy `prices.ts`).
3. Add it to `registry` in `src/sync/objects/index.ts`.
4. Add its event types to your Stripe webhook endpoint (`node scripts/event-types.ts` prints the list).

## Deploy

```sh
DATABASE_URL_UNPOOLED=$(neon connection-string main) node scripts/migrate.ts --any-branch
cp .env.example .env.deploy-main && chmod 600 .env.deploy-main   # then: a read-only rk_live_ key (Stripe keys), and DEMO= (empty)
neon deploy --config neon.ts --branch main --env .env.deploy-main --no-env-pull -y
neon functions get app --branch main     # the invocation URL
```

In the Stripe Dashboard (Developers → Webhooks), add an endpoint at `<invocation URL>/stripe/webhook` with the
events `node scripts/event-types.ts` prints and API version `2026-11-18.endive`. Either payload style works: a
snapshot endpoint, or an event destination with the thin payload (`v1.customer.updated` and so on; the sync only
ever needs the object's ID). Put its signing secret in `.env.deploy-main` as `STRIPE_WEBHOOK_SECRET` and deploy
again. Then mirror what's already there, with the key read from the file rather than typed into your shell history:

```sh
DATABASE_URL=$(neon connection-string main --pooled) node --env-file=.env.deploy-main scripts/backfill.ts
```

A deploy to another branch with `TRIGGERS=off` turns the sweep and reconcile off there.

## When events die

An event is `dead` after eight failed attempts, or at once on an error no retry can fix. The usual cause is the key:
rotated, revoked, or a restricted key missing a read permission. Every event in that window dies, and the objects it
touched stay stale until they change again. Once the key is fixed, either re-run the backfill, or put the dead
events back in the queue for the next sweep:

```sql
select id, type, object_id, attempts, last_error from stripe.sync_events where status = 'dead' order by received_at;

update stripe.sync_events set status = 'failed', attempts = 0, next_attempt_at = now() where status = 'dead';
```

A worker log line `Stripe has no such object` for objects you know exist means `STRIPE_SECRET_KEY` belongs to a
different account or sandbox than the one sending the webhooks.

## Test

```sh
npm run db:migrate   # the test branch: once, and after each new migration
npm test             # Vitest against the `test` branch; Stripe is mocked with msw
npm run typecheck
```

CI does the same against an expiring child of `test`, given the secret `NEON_API_KEY` and the variable
`NEON_PROJECT_ID`. Pull requests from forks don't get the secret, so they run the typecheck and skip the tests.

## Costs and limits

- One Stripe API read per event (more for a subscription with over 100 items). Stripe's default live-mode limit is
  100 read requests a second, far above what webhooks generate for most accounts.
- A worker holds a database connection while it waits for Stripe; the pool has 5 per isolate.
- The Events API keeps 30 days of events, so reconcile can repair a gap of up to 30 days; beyond that, run the backfill.
- `stripe` is pinned at 23.2.0 with API version `2026-11-18.endive`. Upgrade both together, and the webhook
  endpoint's version with them.

## License

MIT
