# Stripe → Neon sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An open-source template repo that mirrors Stripe customers, products, prices and subscriptions into a
Neon database, with Stripe as the source of truth: webhooks say what changed, a worker reads the object from Stripe
and upserts it.

**Architecture:** One Neon Function (Hono). `POST /stripe/webhook` verifies the signature and records the event in an
outbox table (`stripe.sync_events`), answers 200, and processes it in `waitUntil`: claim the row, take a per-object
advisory lock, fetch the object from Stripe, upsert typed columns plus `raw jsonb`. Two schedule triggers: `sweep`
(every 5 minutes) retries due and stuck events; `reconcile` (nightly) replays Stripe's Events API to fill gaps. A
backfill script lists everything. A test-mode-only demo page shows rows arriving after a Checkout.

**Tech Stack:** Node 24 (type stripping, no build), TypeScript 7, Hono 4.13, Drizzle ORM 0.45 + `pg`, `stripe` 23.2.0
(API version `2026-11-18.endive`), `@neon/functions` / `@neon/config`, Vitest 4 + msw 2, Neon CLI 9.6.

**Spec:** `docs/superpowers/specs/2026-12-02-stripe-neon-sync-design.md` (read it before Task 1).

**Repo:** `~/src/me/stripe-neon-sync` (already `git init`ed on `main`, holding the spec). Every path below is relative
to it, and every command runs from it.

## Global Constraints

- Node `>=24.2` (`import.meta.main`); the Neon runtime is `nodejs24`. TypeScript runs through Node's type stripping:
  no `enum`, no `namespace`, no constructor parameter properties; local imports end in `.ts`.
- Every table the sync owns is in the Postgres schema `stripe`, apart from the application's `public` (owner,
  2026-12-02). Drizzle's own migration journal stays in Drizzle's default `drizzle` schema.
- Stripe is the source of truth. The webhook keeps only the event's `id`, `type`, `created` and the object's ID; the
  worker reads the object from Stripe. Nothing is written from a webhook payload.
- `stripe` is pinned exactly at `23.2.0` and the API version at `2026-11-18.endive`; they upgrade together.
- Mirror rows are never hard-deleted: `deleted_at` is set. That includes subscription items that leave a subscription.
- No foreign keys between mirror tables.
- Every upsert is monotonic: `ON CONFLICT (id) DO UPDATE … WHERE <table>.synced_at < excluded.synced_at`.
- Backoff after a failed attempt: 1 min, 5 min, 30 min, 2 h, 12 h, then 12 h. Dead after the 8th attempt, or at once on
  a permanent error. A `processing` row claimed more than 10 minutes ago is stuck. A sweep claims at most 25 rows and
  starts none after 10 minutes.
- Triggers: `sweep` `*/5 * * * *` → `/jobs/sweep`; `reconcile` `0 3 * * *` → `/jobs/reconcile`. `TRIGGERS=off`
  at deploy time disables both.
- Jobs accept only Neon trigger deliveries: `x-neon-trigger-invocation-id` present (else 401) and a valid
  `parseTriggerDelivery` (else 400).
- The demo answers only when `DEMO=on` **and** `STRIPE_SECRET_KEY` starts with `sk_test_`; otherwise 404.
- Logs are JSON lines on **stdout** only (Neon logs stderr as ERROR).
- Secrets never go in the repo or in a chat. `.env.test` and `.env.local` are gitignored, mode 600, written by the
  owner or by `scripts/neon-env.sh` (which prints none of them).
- MIT license. Nothing is pushed to GitHub until the owner picks the org and repo name.

## Review Focus

1. **A replayed webhook** (valid signature, timestamp older than Stripe's 300 s tolerance) must get 400, not be
   recorded. Test: Task 8, "rejects a replayed delivery".
2. **HTML in Stripe-provided strings** (a product named `<script>…`) must be escaped on the demo page. Test: Task 11,
   "escapes product names".
3. **A subscription item that is removed and later re-added** must come back with `deleted_at = null`. Test: Task 5,
   "a re-added item is live again".
4. **The demo being disabled must not shadow other routes** (a sub-app middleware mounted at `/` would run in front
   of everything). Test: Task 11, "a disabled demo leaves the webhook and jobs alone".
5. **A reconcile that fails mid-listing** (Stripe 500) must not advance the cursor, so the next run covers the gap.
   Test: Task 9, "a failed listing leaves the cursor where it was".

---

## File map

```
package.json, package-lock.json, tsconfig.json, vitest.config.ts, drizzle.config.ts, neon.ts
.gitignore, .npmrc, .nvmrc, .env.example, LICENSE, README.md
.github/workflows/ci.yml
drizzle/0000_stripe_baseline.sql, drizzle/meta/*            generated
src/
  index.ts                      the Hono app (default export) and its error handler
  background.ts                 background(label, work): waitUntil wrapper that never rejects
  lib/config.ts                 typed env: config(), demoEnabled(), REQUIRED_ENV, ConfigError
  lib/log.ts                    JSON-lines logger on stdout
  db/client.ts                  pg pool + Drizzle
  db/stripe-schema.ts           every table in the `stripe` schema
  sync/stripe.ts                the configured Stripe client, pinned API version, Web Crypto provider
  sync/errors.ts                classify(), isResourceMissing(), describeError(), PermanentError
  sync/objects/types.ts         SyncedObject interface, Tx, Deleted, Page
  sync/objects/shared.ts        at(), idOf(), newer(), fetchOrDeleted(), pages()
  sync/objects/customers.ts     customerObject
  sync/objects/products.ts      productObject
  sync/objects/prices.ts        priceObject
  sync/objects/subscriptions.ts subscriptionObject (writes subscription_items too)
  sync/objects/index.ts         registry, objectRef(), entryForObjectType(), handledEventTypes()
  sync/backoff.ts               delayAfterFailure(), MAX_ATTEMPTS
  sync/outbox.ts                stripe.sync_events: record / claim / claimDue / mark*
  sync/lock.ts                  lockObject(): pg_advisory_xact_lock per object
  sync/worker.ts                syncObject(), runClaimed(), processEvent(), sweepDue()
  sync/reconcile.ts             reconcile() over /v1/events, cursor in stripe.sync_state
  sync/backfill.ts              backfill(): list and upsert every registered type
  routes/webhook.ts             POST /stripe/webhook
  routes/jobs.ts                POST /jobs/sweep, POST /jobs/reconcile
  routes/demo.ts                GET /, POST /demo/checkout, GET /demo/status, GET /demo/status.json
scripts/
  neon-env.sh                   writes DATABASE_URL* into .env.test or .env.local from the linked Neon project
  migrate.ts                    applies drizzle/ (test branch unless --any-branch)
  dev.sh                        npm run dev: stripe listen + neon dev
  event-types.ts                prints the handled event types, comma-separated
  seed.ts                       npm run seed: test-mode products and prices
  backfill.ts                   npm run backfill
test/
  setup.ts, background.ts, msw.ts, db.ts, pool.ts, fixtures.ts, triggers.ts
  lockfile.test.ts, harness.test.ts, neon-config.test.ts
  lib/config.test.ts, db/schema.test.ts
  sync/stripe.test.ts, sync/objects.test.ts, sync/subscriptions.test.ts, sync/outbox.test.ts,
  sync/worker.test.ts, sync/reconcile.test.ts, sync/backfill.test.ts
  routes/webhook.test.ts, routes/jobs.test.ts, routes/demo.test.ts
  scripts/seed.test.ts
```

---

### Task 1: Scaffold, config, DB client and test harness

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `.npmrc`, `.nvmrc`, `LICENSE`
- Create: `src/lib/config.ts`, `src/lib/log.ts`, `src/db/client.ts`, `src/db/stripe-schema.ts` (stub)
- Create: `scripts/neon-env.sh`
- Create: `test/setup.ts`, `test/background.ts`, `test/msw.ts`, `test/db.ts`, `test/pool.ts`
- Test: `test/lib/config.test.ts`, `test/harness.test.ts`, `test/lockfile.test.ts`

**Interfaces:**
- Produces:
  - `config(): Config` where `Config = { stripeSecretKey: string; stripeWebhookSecret: string; maxNetworkRetries: number; publicBaseUrl: string | undefined }`; throws `ConfigError` (`.missing: string[]`).
  - `REQUIRED_ENV = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"] as const`; `demoEnabled(): boolean`.
  - `log.debug|info|warn|error(msg: string, fields?: Record<string, unknown>): void`.
  - `connectionString(raw: string): string`, `getPool(): pg.Pool`, `db(): NodePgDatabase<typeof schema>`.
  - `stripeSchema` (Drizzle `pgSchema("stripe")`), extended in Task 2.
  - Test helpers: `server`, `calls: Call[]`, `resetCalls()`, `stripeRoute(verb, path, reply)`, `stripeError(status, type, code?, message?)`; `track()`, `settle()`; `assertTestDatabase(url, endpointId)`; `failPoolCheckouts(): () => void`.

- [ ] **Step 1: Owner step: link a Neon project and create the `test` and `dev` branches**

These create resources in the owner's Neon account, so the owner runs them (in Claude Code, prefix each with `!`).
Stop and ask the owner to run:

```sh
cd ~/src/me/stripe-neon-sync
neon link --project-name stripe-neon-sync --region-id aws-us-east-2
neon branches create --name test
neon branches create --name dev
neon link --branch dev
```

`test` is for Vitest (its tables are truncated between tests); `dev` is for `npm run dev`. Continue once both exist
(`neon branches list` shows them).

- [ ] **Step 2: Write the project files**

`package.json`:

```json
{
  "name": "stripe-neon-sync",
  "version": "0.0.0",
  "private": true,
  "description": "Keep a Neon Postgres database in sync with Stripe: webhooks, an outbox, and a worker that reads Stripe as the source of truth.",
  "license": "MIT",
  "type": "module",
  "engines": {
    "node": ">=24.2"
  },
  "scripts": {
    "dev": "./scripts/dev.sh",
    "test": "vitest run",
    "typecheck": "tsc --noEmit",
    "db:generate": "drizzle-kit generate",
    "db:migrate": "node --env-file-if-exists=.env.test scripts/migrate.ts",
    "db:migrate:dev": "node --env-file=.env.local scripts/migrate.ts --any-branch",
    "seed": "node --env-file=.env.local scripts/seed.ts",
    "backfill": "node --env-file=.env.local scripts/backfill.ts"
  }
}
```

`tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2024",
    "lib": ["ES2024"],
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src", "test", "scripts", "neon.ts", "vitest.config.ts", "drizzle.config.ts"]
}
```

`.gitignore`:

```
node_modules/
.env*
!.env.example
.neon
*.log
.claude/settings.local.json
```

`.npmrc` (the lockfile must record public npm URLs even when a developer's npm points at a company proxy):

```
replace-registry-host=always
```

`.nvmrc`:

```
24
```

`LICENSE`: the standard MIT license text, first line `MIT License`, then `Copyright (c) 2026 Bryan Clark`.

- [ ] **Step 3: Install dependencies**

```sh
npm install --save-exact stripe@23.2.0 hono@4.13.14
npm install @neon/functions@^0.11.0 drizzle-orm@^0.45.4 pg@^8.23.1
npm install --save-dev @neon/config@1.14.0 @types/node@^24.19.2 @types/pg@^8.23.1 drizzle-kit@^0.31.11 msw@^2.15.0 typescript@^7.0.2 vitest@^4.1.12
```

Expected: `package-lock.json` created; `node_modules/stripe/esm/apiVersion.js` contains `'2026-11-18.endive'`.

- [ ] **Step 4: Write `src/lib/config.ts`, `src/lib/log.ts`, `src/db/stripe-schema.ts`, `src/db/client.ts`**

`src/lib/config.ts`:

```ts
// Typed environment. Reads process.env on every call, so tests can stub variables per case.
export type Config = {
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  maxNetworkRetries: number;
  publicBaseUrl: string | undefined;
};

export class ConfigError extends Error {
  readonly missing: string[];

  constructor(missing: string[]) {
    super(`Missing or invalid configuration: ${missing.join(", ")}`);
    this.name = "ConfigError";
    this.missing = missing;
  }
}

export const REQUIRED_ENV = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"] as const;

export function config(): Config {
  const env = process.env;
  const missing: string[] = REQUIRED_ENV.filter((name) => !env[name]);
  // The Stripe SDK retries 429s and connection errors itself; 2 is its default. Tests set 0.
  const retries = env.STRIPE_MAX_NETWORK_RETRIES ? Number(env.STRIPE_MAX_NETWORK_RETRIES) : 2;
  if (!Number.isInteger(retries) || retries < 0) missing.push("STRIPE_MAX_NETWORK_RETRIES");
  if (missing.length > 0) throw new ConfigError(missing);
  return {
    stripeSecretKey: env.STRIPE_SECRET_KEY!,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET!,
    maxNetworkRetries: retries,
    publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/+$/, "") || undefined,
  };
}

// Spec §7: the demo page creates real Checkout Sessions, so it needs DEMO=on and a test-mode secret key.
export function demoEnabled(): boolean {
  return process.env.DEMO === "on" && (process.env.STRIPE_SECRET_KEY ?? "").startsWith("sk_test_");
}
```

`src/lib/log.ts`:

```ts
// JSON lines on stdout. Neon records stderr as ERROR, so nothing goes there.
type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, unknown>;

const ORDER: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function emit(level: Level, msg: string, fields: Fields = {}): void {
  const threshold = ORDER[process.env.LOG_LEVEL || "info"] ?? ORDER.info!;
  if (ORDER[level]! < threshold) return;
  process.stdout.write(`${JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields })}\n`);
}

export const log = {
  debug: (msg: string, fields?: Fields) => emit("debug", msg, fields),
  info: (msg: string, fields?: Fields) => emit("info", msg, fields),
  warn: (msg: string, fields?: Fields) => emit("warn", msg, fields),
  error: (msg: string, fields?: Fields) => emit("error", msg, fields),
};
```

`src/db/stripe-schema.ts` (Task 2 adds the tables):

```ts
import { pgSchema } from "drizzle-orm/pg-core";

// Every table the sync owns lives in the Postgres schema "stripe", apart from the app's "public" (spec §3.1).
export const stripeSchema = pgSchema("stripe");
```

`src/db/client.ts`:

```ts
import { attachDatabasePool } from "@neon/functions";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./stripe-schema.ts";

// pg 8.x warns about sslmode=require on stderr, and Neon logs stderr as ERROR, so say what we mean.
export function connectionString(raw: string): string {
  const url = new URL(raw);
  url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}

let pool: pg.Pool | undefined;
let database: NodePgDatabase<typeof schema> | undefined;

// One pool per isolate on the pooled DATABASE_URL that Neon injects, created on first use. max 5: a worker holds a
// connection while it fetches from Stripe (spec §4.2). attachDatabasePool keeps an idle disconnect from crashing the
// isolate; outside Neon it only adds an error listener.
export function getPool(): pg.Pool {
  if (!pool) {
    const raw = process.env.DATABASE_URL;
    if (!raw) throw new Error("DATABASE_URL is not set");
    pool = new pg.Pool({ connectionString: connectionString(raw), max: 5, connectionTimeoutMillis: 5000 });
    attachDatabasePool(pool);
  }
  return pool;
}

export function db(): NodePgDatabase<typeof schema> {
  database ??= drizzle({ client: getPool(), schema });
  return database;
}
```

- [ ] **Step 5: Write `scripts/neon-env.sh` and, as the owner, write `.env.test`**

`scripts/neon-env.sh` (then `chmod +x scripts/neon-env.sh`):

```bash
#!/usr/bin/env bash
# Writes the linked Neon project's connection strings into an env file, mode 600, printing no secrets.
#   scripts/neon-env.sh test   → .env.test  (branch "test", plus TEST_DB_ENDPOINT_ID for the truncate guard)
#   scripts/neon-env.sh dev    → .env.local (branch "dev"; other lines in the file are kept)
set -euo pipefail
cd "$(dirname "$0")/.."
target="${1:-}"
case "$target" in
  test) file=.env.test ;;
  dev) file=.env.local ;;
  *) echo "usage: scripts/neon-env.sh test|dev" >&2; exit 2 ;;
esac
pooled=$(neon connection-string "$target" --pooled)
direct=$(neon connection-string "$target")
endpoint=$(node -e 'console.log(new URL(process.argv[1]).hostname.split(".")[0])' "$direct")
umask 077
touch "$file"
chmod 600 "$file"
kept=$(mktemp)
grep -v -E '^(DATABASE_URL|DATABASE_URL_UNPOOLED|TEST_DB_ENDPOINT_ID)=' "$file" > "$kept" || true
{
  cat "$kept"
  printf 'DATABASE_URL=%s\nDATABASE_URL_UNPOOLED=%s\n' "$pooled" "$direct"
  if [[ "$target" == test ]]; then printf 'TEST_DB_ENDPOINT_ID=%s\n' "$endpoint"; fi
} > "$file"
rm -f "$kept"
echo "wrote $file for branch $target (endpoint $endpoint)"
```

Owner step: run `! scripts/neon-env.sh test` and `! scripts/neon-env.sh dev`. Expected output:
`wrote .env.test for branch test (endpoint ep-…)`. Check `ls -l .env.test` shows `-rw-------`.

- [ ] **Step 6: Write the test harness**

`vitest.config.ts`:

```ts
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { defineConfig } from "vitest/config";

// .env.test (mode 600, gitignored, written by scripts/neon-env.sh test) holds the test branch's DATABASE_URL,
// DATABASE_URL_UNPOOLED and TEST_DB_ENDPOINT_ID. Everything else is a dummy literal: Stripe is mocked with msw.
const envFile = fileURLToPath(new URL(".env.test", import.meta.url));
const fromFile = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    fileParallelism: false,
    // Node 25+ prints a localStorage warning when msw probes for Web Storage; nothing here uses it.
    execArgv: ["--no-experimental-webstorage"],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    env: {
      TZ: "UTC",
      LOG_LEVEL: "silent",
      STRIPE_SECRET_KEY: "sk_test_dummy",
      STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
      STRIPE_MAX_NETWORK_RETRIES: "0",
      // Blank (= unset) so a developer's shell can't leak a real value into the tests.
      DEMO: "",
      PUBLIC_BASE_URL: "",
      TRIGGERS: "",
      ...fromFile,
    },
  },
});
```

`test/background.ts`:

```ts
// Every promise handed to the mocked waitUntil (test/setup.ts) lands here.
const pending = new Set<Promise<void>>();

export function track(promise: Promise<unknown>): void {
  const settled: Promise<void> = promise.then(
    () => undefined,
    () => undefined,
  );
  pending.add(settled);
  void settled.finally(() => pending.delete(settled));
}

// Awaits all background work, including work queued by background work, until none is left.
export async function settle(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}
```

`test/msw.ts`:

```ts
import { http, HttpResponse, type HttpHandler } from "msw";
import { setupServer } from "msw/node";

export type Call = { method: string; path: string; query: URLSearchParams; body: string; headers: Headers };

// Every Stripe request a handler below answered, in arrival order. Reset after each test (test/setup.ts).
export const calls: Call[] = [];

export function resetCalls(): void {
  calls.length = 0;
}

export const server = setupServer();

type Reply = Response | object | ((request: Request) => Response | object | Promise<Response | object>);

// GET/POST/DELETE https://api.stripe.com<path>, in msw path syntax (e.g. "/v1/customers/:id"). An object is sent as
// JSON; a function gets the Request and may return a Response (for an error status or a delay).
export function stripeRoute(verb: "get" | "post" | "delete", path: string, reply: Reply): HttpHandler {
  return http[verb](`https://api.stripe.com${path}`, async ({ request }) => {
    const url = new URL(request.url);
    calls.push({
      method: verb.toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      body: await request.clone().text(),
      headers: request.headers,
    });
    const value = typeof reply === "function" ? await reply(request) : reply;
    return value instanceof Response ? value.clone() : HttpResponse.json(value as Record<string, unknown>);
  });
}

// A Stripe API error body, as the SDK expects it.
export function stripeError(status: number, type: string, code?: string, message = "test error"): Response {
  return HttpResponse.json({ error: { type, code, message } }, { status });
}
```

(`value.clone()`: a test can hand the same `Response` to a route that answers more than once.)

`test/setup.ts`:

```ts
import { afterAll, afterEach, vi } from "vitest";
import { settle } from "./background.ts";
import { resetCalls, server } from "./msw.ts";

// waitUntil promises are collected so tests can `await settle()`; attachDatabasePool is a no-op spy.
// parseTriggerDelivery lives in "@neon/functions/triggers", which is not mocked, so it stays real.
vi.mock("@neon/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@neon/functions")>();
  const { track } = await import("./background.ts");
  return {
    ...actual,
    waitUntil: vi.fn((promise: Promise<unknown>) => track(promise)),
    attachDatabasePool: vi.fn(),
  };
});

// Listen before any test module runs, so the Stripe client's fetch goes through msw.
server.listen({ onUnhandledRequest: "error" });

afterEach(async () => {
  await settle();
  server.resetHandlers();
  resetCalls();
  vi.unstubAllEnvs();
});

afterAll(() => {
  server.close();
});
```

`test/db.ts` (Task 2 adds `resetDb`, Task 4 adds `mirror`):

```ts
// resetDb() truncates; it must only ever run against the test branch's endpoint.
export function assertTestDatabase(url: string | undefined, endpointId: string | undefined): void {
  if (!endpointId) throw new Error("TEST_DB_ENDPOINT_ID is not set; refusing to truncate");
  if (!url || !new URL(url).hostname.includes(endpointId)) {
    throw new Error(`DATABASE_URL is not the test endpoint ${endpointId}; refusing to truncate`);
  }
}
```

`test/pool.ts`:

```ts
import { vi } from "vitest";
import { getPool } from "../src/db/client.ts";

// Makes every pool checkout fail, as when the compute can't be reached. pg.Pool.query checks out through
// connect(callback), and transactions through connect(), so both forms fail. Returns the restore function.
export function failPoolCheckouts(): () => void {
  const spy = vi.spyOn(getPool(), "connect").mockImplementation(((cb?: (err: Error) => void) => {
    const err = new Error("connect ECONNREFUSED");
    if (cb) return cb(err);
    return Promise.reject(err);
  }) as never);
  return () => spy.mockRestore();
}
```

- [ ] **Step 7: Write the failing tests**

`test/lib/config.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";
import { config, ConfigError, demoEnabled } from "../../src/lib/config.ts";

describe("config", () => {
  it("reads the Stripe keys and defaults network retries to 2", () => {
    vi.stubEnv("STRIPE_MAX_NETWORK_RETRIES", "");
    expect(config()).toEqual({
      stripeSecretKey: "sk_test_dummy",
      stripeWebhookSecret: "whsec_test_secret",
      maxNetworkRetries: 2,
      publicBaseUrl: undefined,
    });
  });

  it("names every missing variable", () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    const err = (() => {
      try {
        config();
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).missing).toEqual(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]);
  });

  it("rejects a STRIPE_MAX_NETWORK_RETRIES that isn't a whole number", () => {
    vi.stubEnv("STRIPE_MAX_NETWORK_RETRIES", "two");
    expect(() => config()).toThrow(/STRIPE_MAX_NETWORK_RETRIES/);
  });

  it("drops a trailing slash from PUBLIC_BASE_URL", () => {
    vi.stubEnv("PUBLIC_BASE_URL", "https://example.test/");
    expect(config().publicBaseUrl).toBe("https://example.test");
  });
});

describe("demoEnabled", () => {
  it.each([
    ["on", "sk_test_x", true],
    ["on", "sk_live_x", false],
    ["on", "rk_test_x", false],
    ["", "sk_test_x", false],
    ["yes", "sk_test_x", false],
  ])("DEMO=%j with %s → %s", (demo, key, expected) => {
    vi.stubEnv("DEMO", demo);
    vi.stubEnv("STRIPE_SECRET_KEY", key);
    expect(demoEnabled()).toBe(expected);
  });
});
```

`test/harness.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { getPool } from "../src/db/client.ts";
import { assertTestDatabase } from "./db.ts";

describe("the test harness", () => {
  it("reaches the test branch", async () => {
    const { rows } = await getPool().query<{ one: number }>("select 1 as one");
    expect(rows[0]!.one).toBe(1);
  });

  it("refuses to truncate anything but the test endpoint", () => {
    const url = "postgres://tester@ep-test-456-pooler.us-east-2.aws.neon.tech/neondb";
    expect(() => assertTestDatabase(url, "ep-other-123")).toThrow(/refusing/);
    expect(() => assertTestDatabase(url, undefined)).toThrow(/TEST_DB_ENDPOINT_ID/);
    expect(() => assertTestDatabase(undefined, "ep-test-456")).toThrow(/refusing/);
    expect(() => assertTestDatabase(url, "ep-test-456")).not.toThrow();
  });
});
```

`test/lockfile.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// .npmrc's replace-registry-host keeps a developer's npm proxy out of the lockfile; this catches it if it doesn't.
it("the lockfile records only public npm registry URLs", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
    packages: Record<string, { resolved?: string }>;
  };
  const elsewhere = Object.entries(lock.packages)
    .filter(([, p]) => p.resolved !== undefined && !p.resolved.startsWith("https://registry.npmjs.org/"))
    .map(([name, p]) => `${name} → ${p.resolved}`);
  expect(elsewhere).toEqual([]);
});
```

- [ ] **Step 8: Run the tests and the typecheck**

Run: `npm test && npm run typecheck`
Expected: PASS (3 files). If `harness.test.ts` fails with `DATABASE_URL is not set`, `.env.test` is missing: back to
Step 5. If `lockfile.test.ts` fails, delete `package-lock.json` and `node_modules`, check `.npmrc`, and rerun Step 3.

- [ ] **Step 9: Commit**

```bash
git add -A
git commit -m "chore: scaffold the template: config, DB client, test harness

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 2: The `stripe` schema, its migration, and the migrate script

**Files:**
- Modify: `src/db/stripe-schema.ts`
- Create: `drizzle.config.ts`, `scripts/migrate.ts`, `drizzle/0000_stripe_baseline.sql` (generated), `drizzle/meta/*` (generated)
- Modify: `test/db.ts` (add `resetDb`)
- Test: `test/db/schema.test.ts`

**Interfaces:**
- Consumes: `stripeSchema`, `getPool()`, `connectionString()` (Task 1).
- Produces (Drizzle tables, camelCase TS names → snake_case columns):
  - `customers`: `id, email, name, metadata, created` + mirror columns
  - `products`: `id, name, active, metadata, created` + mirror columns
  - `prices`: `id, product, active, currency, unitAmount, type, recurringInterval, recurringIntervalCount, lookupKey, metadata, created` + mirror columns
  - `subscriptions`: `id, customer, status, cancelAtPeriodEnd, canceledAt, endedAt, trialEnd, metadata, created` + mirror columns
  - `subscriptionItems`: `id, subscription, price, quantity, currentPeriodStart, currentPeriodEnd` + mirror columns
  - mirror columns on each: `raw, syncedAt, deletedAt, lastEventId`
  - `syncEvents`: `id, type, objectType, objectId, source, status, attempts, nextAttemptAt, claimedAt, processedAt, lastError, created, receivedAt`
  - `syncState`: `key, value, updatedAt`
  - `type EventSource = "webhook" | "reconcile"`, `type EventStatus = "pending" | "processing" | "done" | "failed" | "dead"`
  - `resetDb(): Promise<void>` in `test/db.ts`; `assertMigrationTarget(url, testEndpointId, anyBranch)` in `scripts/migrate.ts`.

- [ ] **Step 1: Write the failing test**

`test/db/schema.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { getPool } from "../../src/db/client.ts";

async function rows<T>(text: string, values: unknown[] = []): Promise<T[]> {
  return (await getPool().query(text, values)).rows as T[];
}

describe("the stripe schema", () => {
  it("holds every table the sync owns", async () => {
    const tables = await rows<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'stripe' order by table_name",
    );
    expect(tables.map((t) => t.table_name)).toEqual([
      "customers",
      "prices",
      "products",
      "subscription_items",
      "subscriptions",
      "sync_events",
      "sync_state",
    ]);
  });

  it.each(["customers", "products", "prices", "subscriptions", "subscription_items"])(
    "%s has the mirror columns",
    async (table) => {
      const cols = await rows<{ column_name: string; is_nullable: string }>(
        "select column_name, is_nullable from information_schema.columns where table_schema = 'stripe' and table_name = $1",
        [table],
      );
      expect(Object.fromEntries(cols.map((c) => [c.column_name, c.is_nullable]))).toMatchObject({
        id: "NO",
        raw: "NO",
        synced_at: "NO",
        deleted_at: "YES",
        last_event_id: "YES",
      });
    },
  );

  it("has no foreign keys", async () => {
    const fks = await rows(
      "select conname from pg_constraint c join pg_namespace n on n.oid = c.connamespace where n.nspname = 'stripe' and c.contype = 'f'",
    );
    expect(fks).toEqual([]);
  });

  it("indexes sync_events for the sweep", async () => {
    const idx = await rows<{ indexdef: string }>(
      "select indexdef from pg_indexes where schemaname = 'stripe' and indexname = 'sync_events_due_idx'",
    );
    expect(idx[0]?.indexdef).toContain("(status, next_attempt_at)");
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/db/schema.test.ts`
Expected: FAIL: the first case gets `[]`.

- [ ] **Step 3: Write the schema**

`src/db/stripe-schema.ts`:

```ts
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
```

- [ ] **Step 4: Write `drizzle.config.ts` and generate the migration**

`drizzle.config.ts`:

```ts
import { defineConfig } from "drizzle-kit";

// generate and check work offline. The migration journal stays in Drizzle's own "drizzle" schema.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/stripe-schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL_UNPOOLED ?? "" },
});
```

Run: `npx drizzle-kit generate --name stripe_baseline`
Expected: `drizzle/0000_stripe_baseline.sql` starting with `CREATE SCHEMA "stripe";` and containing
`CREATE TABLE "stripe"."customers"` … `CREATE INDEX "sync_events_due_idx" ON "stripe"."sync_events" USING btree ("status","next_attempt_at");`
and no `REFERENCES`. Read it through once.

- [ ] **Step 5: Write `scripts/migrate.ts` and migrate the test branch**

`scripts/migrate.ts`:

```ts
// Applies drizzle/ migrations over the direct (unpooled) URL.
//   npm run db:migrate          the test branch, from .env.test; refuses any other endpoint
//   npm run db:migrate:dev      the dev branch, from .env.local (--any-branch)
//   DATABASE_URL_UNPOOLED=… node scripts/migrate.ts --any-branch    any branch, e.g. main before a deploy
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { connectionString } from "../src/db/client.ts";

export function assertMigrationTarget(url: string | undefined, testEndpointId: string | undefined, anyBranch: boolean): void {
  if (!url) throw new Error("DATABASE_URL_UNPOOLED is not set");
  if (anyBranch) return;
  if (!testEndpointId) throw new Error("TEST_DB_ENDPOINT_ID is not set; pass --any-branch to migrate another branch");
  if (new URL(url).hostname.split(".")[0] !== testEndpointId) {
    throw new Error(`refusing to migrate: DATABASE_URL_UNPOOLED is not the test endpoint ${testEndpointId} (pass --any-branch)`);
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { "any-branch": { type: "boolean", default: false } } });
  const url = process.env.DATABASE_URL_UNPOOLED;
  assertMigrationTarget(url, process.env.TEST_DB_ENDPOINT_ID, values["any-branch"]);
  const client = new pg.Client({ connectionString: connectionString(url!) });
  await client.connect();
  try {
    await migrate(drizzle({ client }), { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
    console.log("migrations applied");
  } finally {
    await client.end();
  }
}
```

Run: `npm run db:migrate && npm run db:migrate:dev`
Expected: `migrations applied` twice.

- [ ] **Step 6: Add `resetDb` to `test/db.ts`**

Append to `test/db.ts`:

```ts
import { getTableName } from "drizzle-orm";
import { getPool } from "../src/db/client.ts";
import {
  customers,
  prices,
  products,
  subscriptionItems,
  subscriptions,
  syncEvents,
  syncState,
} from "../src/db/stripe-schema.ts";

const TABLES = [customers, products, prices, subscriptions, subscriptionItems, syncEvents, syncState].map(
  (table) => `stripe."${getTableName(table)}"`,
);

export async function resetDb(): Promise<void> {
  assertTestDatabase(process.env.DATABASE_URL, process.env.TEST_DB_ENDPOINT_ID);
  await getPool().query(`TRUNCATE ${TABLES.join(", ")}`);
}
```

(Move the imports to the top of the file.)

- [ ] **Step 7: Run the tests**

Run: `npm test && npm run typecheck && npx drizzle-kit check`
Expected: PASS; `drizzle-kit check` reports everything's fine.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat: the stripe schema: mirror tables, outbox, sync state

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 3: The Stripe client, error classes, and test fixtures

**Files:**
- Create: `src/sync/stripe.ts`, `src/sync/errors.ts`, `test/fixtures.ts`
- Test: `test/sync/stripe.test.ts`

**Interfaces:**
- Consumes: `config()` (Task 1).
- Produces:
  - `STRIPE_API_VERSION = "2026-11-18.endive"`; `stripe(): Stripe` (cached per key + retries); `cryptoProvider` (Web Crypto, for webhook signatures).
  - `type FailureClass = "retryable" | "permanent"`; `classify(err: unknown): FailureClass`; `isResourceMissing(err: unknown): boolean`; `describeError(err: unknown): string`; `class PermanentError extends Error`.
  - Fixtures: `T0`, `customer(o?)`, `product(o?)`, `price(o?)`, `subscriptionItem(o?)`, `subscription(o?, items?, itemsHasMore?)`, `list(data, hasMore?)`, `event(type, object, o?)`, `signedWebhook(payload, { secret?, timestamp? })`.

- [ ] **Step 1: Write the fixtures**

`test/fixtures.ts`:

```ts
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

// A Stripe-Signature header for `payload`, as Stripe would send it.
export function signedWebhook(payload: string, opts: { secret?: string; timestamp?: number } = {}): Promise<string> {
  return stripe().webhooks.generateTestHeaderStringAsync({
    payload,
    secret: opts.secret ?? process.env.STRIPE_WEBHOOK_SECRET!,
    timestamp: opts.timestamp,
    cryptoProvider,
  });
}
```

- [ ] **Step 2: Write the failing test**

`test/sync/stripe.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { classify, describeError, isResourceMissing, PermanentError } from "../../src/sync/errors.ts";
import { STRIPE_API_VERSION, stripe } from "../../src/sync/stripe.ts";
import { customer } from "../fixtures.ts";
import { calls, server, stripeError, stripeRoute } from "../msw.ts";

// The error the SDK throws when Stripe answers `response`.
async function failure(response: Response): Promise<unknown> {
  server.use(stripeRoute("get", "/v1/customers/:id", response));
  return stripe()
    .customers.retrieve("cus_test1")
    .then(
      () => {
        throw new Error("expected the request to fail");
      },
      (err: unknown) => err,
    );
}

describe("the Stripe client", () => {
  it("pins the API version and sends requests through fetch", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer()));
    const c = await stripe().customers.retrieve("cus_test1");
    expect(c.id).toBe("cus_test1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/v1/customers/cus_test1");
    expect(calls[0]!.headers.get("stripe-version")).toBe(STRIPE_API_VERSION);
  });
});

describe("classify", () => {
  it.each([
    [429, "rate_limit_error", undefined, "retryable"],
    [500, "api_error", undefined, "retryable"],
    [503, "api_error", undefined, "retryable"],
    [401, "authentication_error", undefined, "permanent"],
    [403, "invalid_request_error", undefined, "permanent"],
    [400, "invalid_request_error", "parameter_invalid_empty", "permanent"],
  ] as const)("HTTP %i (%s, %s) is %s", async (status, type, code, expected) => {
    expect(classify(await failure(stripeError(status, type, code)))).toBe(expected);
  });

  it("retries errors that aren't Stripe's, such as Postgres or the network", () => {
    expect(classify(new Error("Connection terminated unexpectedly"))).toBe("retryable");
  });

  it("never retries a PermanentError", () => {
    expect(classify(new PermanentError("no registry entry for invoice"))).toBe("permanent");
  });
});

describe("isResourceMissing", () => {
  it("is true for a resource_missing 404 and false for other errors", async () => {
    expect(isResourceMissing(await failure(stripeError(404, "invalid_request_error", "resource_missing")))).toBe(true);
    expect(isResourceMissing(await failure(stripeError(400, "invalid_request_error", "parameter_missing")))).toBe(false);
    expect(isResourceMissing(new Error("resource_missing"))).toBe(false);
  });
});

describe("describeError", () => {
  it("is one bounded line", () => {
    expect(describeError(new PermanentError("x"))).toBe("PermanentError: x");
    expect(describeError("plain")).toBe("plain");
    expect(describeError(new Error("a".repeat(600))).length).toBeLessThanOrEqual(501);
  });
});
```

- [ ] **Step 3: Run it to verify it fails**

Run: `npx vitest run test/sync/stripe.test.ts`
Expected: FAIL: cannot find `../../src/sync/errors.ts`.

- [ ] **Step 4: Write the client and errors**

`src/sync/stripe.ts`:

```ts
import Stripe from "stripe";
import { config } from "../lib/config.ts";

// Pinned on purpose: object shapes change between API versions (subscription periods moved to items, for example).
// Upgrade it together with the stripe package, and set the webhook endpoints to the same version.
export const STRIPE_API_VERSION = "2026-11-18.endive";

let cached: { key: string; client: Stripe } | undefined;

// The fetch client works on Neon Functions and is what msw intercepts in tests. Rebuilt only when the key or the
// retry setting changes (tests stub them).
export function stripe(): Stripe {
  const c = config();
  const key = `${c.stripeSecretKey}|${c.maxNetworkRetries}`;
  if (cached?.key !== key) {
    cached = {
      key,
      client: new Stripe(c.stripeSecretKey, {
        apiVersion: STRIPE_API_VERSION,
        httpClient: Stripe.createFetchHttpClient(),
        maxNetworkRetries: c.maxNetworkRetries,
        appInfo: { name: "stripe-neon-sync" },
      }),
    };
  }
  return cached.client;
}

// Web Crypto, for verifying webhook signatures without Node's crypto module.
export const cryptoProvider = Stripe.createSubtleCryptoProvider();
```

If `tsc` rejects the `apiVersion` literal, the installed SDK pins a different version: use the string in
`node_modules/stripe/esm/apiVersion.js` and update the Global Constraints line and the README.

`src/sync/errors.ts`:

```ts
import Stripe from "stripe";

export type FailureClass = "retryable" | "permanent";

// An error no retry can fix, such as an event for an object type the registry doesn't know.
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}

const E = Stripe.errors;

// Spec §4.4. Stripe 429, 5xx and connection errors are retried, other Stripe errors (401, 403, invalid requests)
// are not. Anything that isn't Stripe's (Postgres, the network) is retried.
export function classify(err: unknown): FailureClass {
  if (err instanceof PermanentError) return "permanent";
  if (err instanceof E.StripeRateLimitError || err instanceof E.StripeConnectionError || err instanceof E.StripeAPIError) {
    return "retryable";
  }
  if (err instanceof E.StripeError) return (err.statusCode ?? 0) >= 500 ? "retryable" : "permanent";
  return "retryable";
}

// A 404 for the object itself: it was deleted (products, for example, are not retrievable once deleted).
export function isResourceMissing(err: unknown): boolean {
  return err instanceof E.StripeInvalidRequestError && err.code === "resource_missing";
}

// One line for logs and sync_events.last_error. Never throws.
export function describeError(err: unknown): string {
  try {
    const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  } catch {
    return "unprintable error";
  }
}
```

- [ ] **Step 5: Run the tests**

Run: `npx vitest run test/sync/stripe.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat: the Stripe client, pinned to 2026-11-18.endive, and error classes

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 4: The object registry: customers, products, prices

**Files:**
- Create: `src/sync/objects/types.ts`, `src/sync/objects/shared.ts`, `src/sync/objects/customers.ts`, `src/sync/objects/products.ts`, `src/sync/objects/prices.ts`, `src/sync/objects/index.ts`
- Modify: `test/db.ts` (add `mirror`)
- Test: `test/sync/objects.test.ts`

**Interfaces:**
- Consumes: tables (Task 2); `stripe()`, `isResourceMissing()` (Task 3).
- Produces:
  - `type Db = ReturnType<typeof db>`; `type Tx` (a Drizzle transaction); `type Deleted = { deleted: true; id: string }`; `type Page<T> = { fetchedAt: Date; data: T[] }`; `isDeleted(x): x is Deleted`.
  - `interface SyncedObject<T extends { id: string }> { objectType: string; eventTypes: readonly string[]; fetch(id): Promise<T | Deleted>; listPages(): AsyncIterable<Page<T>>; upsert(tx, obj: T, fetchedAt: Date, eventId: string | null): Promise<boolean>; markDeleted(tx, id, fetchedAt, eventId): Promise<void> }`. `upsert` returns `true` when it wrote the row.
  - `at(seconds): Date`, `atOrNull(seconds | null | undefined): Date | null`, `idOf(string | { id }): string`, `newer(column): SQL`, `fetchOrDeleted(id, retrieve)`, `pages(fetchPage)`.
  - `customerObject`, `productObject`, `priceObject`.
  - `registry`, `entryForObjectType(objectType)`, `handledEventTypes(): string[]`, `objectRef(event): ObjectRef | null`, `type ObjectRef = { objectType: string; objectId: string }`.
  - Test helper `mirror(entry, obj, syncedAt?)`.

- [ ] **Step 1: Write the types and shared helpers**

`src/sync/objects/types.ts`:

```ts
import type { db } from "../../db/client.ts";

export type Db = ReturnType<typeof db>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// What fetch returns for an object Stripe reports deleted, or no longer has (404 resource_missing).
export type Deleted = { deleted: true; id: string };

// One page of a list, with when it was requested (spec §4.6: a backfill row is only as new as its page).
export type Page<T> = { fetchedAt: Date; data: T[] };

// One Stripe object type the sync mirrors (spec §4.3). Declared as methods so that a SyncedObject<Stripe.Customer>
// fits in a list of SyncedObject<{ id: string }>.
export interface SyncedObject<T extends { id: string }> {
  readonly objectType: string;
  readonly eventTypes: readonly string[];
  fetch(id: string): Promise<T | Deleted>;
  listPages(): AsyncIterable<Page<T>>;
  // Writes the row unless the stored one was read later. true when it wrote.
  upsert(tx: Tx, object: T, fetchedAt: Date, eventId: string | null): Promise<boolean>;
  markDeleted(tx: Tx, id: string, fetchedAt: Date, eventId: string | null): Promise<void>;
}

export function isDeleted(x: unknown): x is Deleted {
  return typeof x === "object" && x !== null && (x as { deleted?: unknown }).deleted === true;
}
```

`src/sync/objects/shared.ts`:

```ts
import { sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { isResourceMissing } from "../errors.ts";
import type { Deleted, Page } from "./types.ts";

// Stripe timestamps are Unix seconds.
export const at = (seconds: number): Date => new Date(seconds * 1000);
export const atOrNull = (seconds: number | null | undefined): Date | null => (seconds == null ? null : at(seconds));

// An expandable field: an ID, or the object when it was expanded.
export const idOf = (value: string | { id: string }): string => (typeof value === "string" ? value : value.id);

// The WHERE of ON CONFLICT … DO UPDATE: only a later read replaces a row (spec §4.7).
export const newer = (syncedAt: PgColumn): SQL => sql`${syncedAt} < excluded.synced_at`;

// retrieve() for one object; a 404 resource_missing means it's gone.
export async function fetchOrDeleted<T>(id: string, retrieve: () => Promise<T | Deleted>): Promise<T | Deleted> {
  try {
    return await retrieve();
  } catch (err) {
    if (isResourceMissing(err)) return { deleted: true, id };
    throw err;
  }
}

// Walks a Stripe list endpoint page by page, noting when each page was requested.
export async function* pages<T extends { id: string }>(
  fetchPage: (startingAfter: string | undefined) => Promise<{ data: T[]; has_more: boolean }>,
): AsyncIterable<Page<T>> {
  let startingAfter: string | undefined;
  for (;;) {
    const fetchedAt = new Date();
    const page = await fetchPage(startingAfter);
    yield { fetchedAt, data: page.data };
    if (!page.has_more || page.data.length === 0) return;
    startingAfter = page.data[page.data.length - 1]!.id;
  }
}
```

- [ ] **Step 2: Write the failing test**

Add to `test/db.ts` (imports at the top):

```ts
import { db } from "../src/db/client.ts";
import type { SyncedObject } from "../src/sync/objects/types.ts";

// Writes `object` the way the worker would, read at `syncedAt`.
export async function mirror<T extends { id: string }>(entry: SyncedObject<T>, object: T, syncedAt = new Date()): Promise<void> {
  await db().transaction(async (tx) => {
    await entry.upsert(tx, object, syncedAt, null);
  });
}
```

`test/sync/objects.test.ts`:

```ts
import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { customers, prices } from "../../src/db/stripe-schema.ts";
import { customerObject } from "../../src/sync/objects/customers.ts";
import { entryForObjectType, handledEventTypes, objectRef } from "../../src/sync/objects/index.ts";
import { priceObject } from "../../src/sync/objects/prices.ts";
import { productObject } from "../../src/sync/objects/products.ts";
import { isDeleted } from "../../src/sync/objects/types.ts";
import { mirror, resetDb } from "../db.ts";
import { customer, list, price, product, T0 } from "../fixtures.ts";
import { calls, server, stripeError, stripeRoute } from "../msw.ts";

beforeEach(resetDb);

const customerRow = async (id = "cus_test1") => (await db().select().from(customers).where(eq(customers.id, id)))[0];
const priceRow = async (id = "price_test1") => (await db().select().from(prices).where(eq(prices.id, id)))[0];
const T10 = new Date("2026-12-03T10:00:00Z");
const T09 = new Date("2026-12-03T09:00:00Z");
const T11 = new Date("2026-12-03T11:00:00Z");

describe("customers", () => {
  it("fetches a customer and mirrors its typed columns and the whole object", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer({ metadata: { user_id: "u_1" } })));
    const fetched = await customerObject.fetch("cus_test1");
    expect(isDeleted(fetched)).toBe(false);
    const wrote = await db().transaction((tx) => customerObject.upsert(tx, fetched as Stripe.Customer, T10, "evt_1"));
    expect(wrote).toBe(true);
    const row = await customerRow();
    expect(row).toMatchObject({
      email: "ada@example.com",
      name: "Ada Lovelace",
      metadata: { user_id: "u_1" },
      created: new Date(T0 * 1000),
      syncedAt: T10,
      deletedAt: null,
      lastEventId: "evt_1",
    });
    expect(row!.raw).toEqual(customer({ metadata: { user_id: "u_1" } }));
  });

  it("an older read never replaces a newer row", async () => {
    await mirror(customerObject, customer({ email: "new@example.com" }), T10);
    const wrote = await db().transaction((tx) => customerObject.upsert(tx, customer({ email: "old@example.com" }), T09, null));
    expect(wrote).toBe(false);
    expect((await customerRow())!.email).toBe("new@example.com");
  });

  it("a deleted customer comes back as Deleted, and markDeleted keeps the row", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", { id: "cus_test1", object: "customer", deleted: true }));
    expect(isDeleted(await customerObject.fetch("cus_test1"))).toBe(true);
    await mirror(customerObject, customer(), T10);
    await db().transaction((tx) => customerObject.markDeleted(tx, "cus_test1", T11, "evt_del"));
    expect(await customerRow()).toMatchObject({ email: "ada@example.com", deletedAt: T11, syncedAt: T11, lastEventId: "evt_del" });
  });
});

describe("products", () => {
  it("a product Stripe no longer has (404 resource_missing) is Deleted", async () => {
    server.use(stripeRoute("get", "/v1/products/:id", stripeError(404, "invalid_request_error", "resource_missing")));
    expect(await productObject.fetch("prod_test1")).toEqual({ deleted: true, id: "prod_test1" });
  });

  it("lists active and inactive products page by page", async () => {
    let n = 0;
    server.use(
      stripeRoute("get", "/v1/products", () =>
        ++n === 1 ? list([product({ id: "prod_a" }), product({ id: "prod_b" })], true) : list([product({ id: "prod_c" })]),
      ),
    );
    const seen: string[][] = [];
    for await (const page of productObject.listPages()) seen.push(page.data.map((p) => p.id));
    expect(seen).toEqual([["prod_a", "prod_b"], ["prod_c"]]);
    expect(calls[0]!.query.has("active")).toBe(false);
    expect(calls[1]!.query.get("starting_after")).toBe("prod_b");
  });
});

describe("prices", () => {
  it("mirrors a recurring price, with an expanded product reduced to its ID", async () => {
    await mirror(priceObject, price({ product: product() }), T10);
    expect(await priceRow()).toMatchObject({
      product: "prod_test1",
      active: true,
      currency: "usd",
      unitAmount: 900,
      type: "recurring",
      recurringInterval: "month",
      recurringIntervalCount: 1,
      lookupKey: "pro_monthly",
    });
  });

  it("mirrors a one-time price with no recurring columns", async () => {
    await mirror(priceObject, price({ type: "one_time", recurring: null, lookup_key: null }), T10);
    expect(await priceRow()).toMatchObject({ type: "one_time", recurringInterval: null, recurringIntervalCount: null, lookupKey: null });
  });
});

describe("the registry", () => {
  it("maps an event to the object it's about", () => {
    expect(objectRef({ type: "customer.updated", data: { object: { id: "cus_1", object: "customer" } } })).toEqual({
      objectType: "customer",
      objectId: "cus_1",
    });
    expect(objectRef({ type: "price.created", data: { object: { id: "price_1" } } })).toEqual({ objectType: "price", objectId: "price_1" });
  });

  it("ignores event types it doesn't handle, and objects without an ID", () => {
    expect(objectRef({ type: "invoice.paid", data: { object: { id: "in_1" } } })).toBeNull();
    expect(objectRef({ type: "customer.updated", data: { object: {} } })).toBeNull();
  });

  it("lists every handled event type and finds entries by object type", () => {
    expect(handledEventTypes()).toEqual(
      expect.arrayContaining([
        "customer.created", "customer.updated", "customer.deleted",
        "product.created", "product.updated", "product.deleted",
        "price.created", "price.updated", "price.deleted",
      ]),
    );
    expect(entryForObjectType("product")).toBe(productObject);
    expect(entryForObjectType("invoice")).toBeUndefined();
  });
});
```

- [ ] **Step 3: Run it to verify it fails**

Run: `npx vitest run test/sync/objects.test.ts`
Expected: FAIL: cannot find `../../src/sync/objects/customers.ts`.

- [ ] **Step 4: Write the three entries and the registry**

`src/sync/objects/customers.ts`:

```ts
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
```

`src/sync/objects/products.ts`:

```ts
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
```

`src/sync/objects/prices.ts`:

```ts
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
```

`src/sync/objects/index.ts`:

```ts
import { customerObject } from "./customers.ts";
import { priceObject } from "./prices.ts";
import { productObject } from "./products.ts";
import type { SyncedObject } from "./types.ts";

// Every object type the sync mirrors, in backfill order. Adding one (README, "Add an object type"): a table in
// src/db/stripe-schema.ts, a migration, a file in this folder, and a line here.
export const registry: readonly SyncedObject<{ id: string }>[] = [customerObject, productObject, priceObject];

const byObjectType = new Map(registry.map((entry) => [entry.objectType, entry]));
const byEventType = new Map(registry.flatMap((entry) => entry.eventTypes.map((type) => [type, entry] as const)));

export type ObjectRef = { objectType: string; objectId: string };

export function entryForObjectType(objectType: string): SyncedObject<{ id: string }> | undefined {
  return byObjectType.get(objectType);
}

export function handledEventTypes(): string[] {
  return registry.flatMap((entry) => [...entry.eventTypes]);
}

// The object an event is about, or null when the type isn't handled or the event carries no object ID. Only the
// ID is read: the worker fetches the object itself (spec §4.2).
export function objectRef(event: { type: string; data: { object: unknown } }): ObjectRef | null {
  const entry = byEventType.get(event.type);
  if (!entry) return null;
  const id = (event.data.object as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || id === "") return null;
  return { objectType: entry.objectType, objectId: id };
}
```

- [ ] **Step 5: Run the tests**

Run: `npx vitest run test/sync/objects.test.ts && npm run typecheck`
Expected: PASS. If the `raw` assertion fails with an extra `lastResponse` key, the SDK's response metadata is
enumerable: store `JSON.parse(JSON.stringify(c))` minus `lastResponse` via a `plain(obj)` helper in `shared.ts` and
use it for every `raw:` (and say so in a comment).

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat: the object registry: customers, products and prices

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 5: Subscriptions and their items

**Files:**
- Create: `src/sync/objects/subscriptions.ts`
- Modify: `src/sync/objects/index.ts` (add to `registry`)
- Test: `test/sync/subscriptions.test.ts`

**Interfaces:**
- Consumes: Task 4's types and helpers.
- Produces: `subscriptionObject: SyncedObject<Stripe.Subscription>`; its `fetch` and `listPages` always return every
  item (paging `/v1/subscription_items` when `items.has_more`); its `upsert` writes the subscription and, only if that
  write won, its items, soft-deleting the subscription's live items that aren't in the fetched set.

- [ ] **Step 1: Write the failing test**

`test/sync/subscriptions.test.ts`:

```ts
import { asc, eq } from "drizzle-orm";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { subscriptionItems, subscriptions } from "../../src/db/stripe-schema.ts";
import { objectRef, registry } from "../../src/sync/objects/index.ts";
import { subscriptionObject } from "../../src/sync/objects/subscriptions.ts";
import { mirror, resetDb } from "../db.ts";
import { customer, list, price, subscription, subscriptionItem, T0 } from "../fixtures.ts";
import { calls, server, stripeRoute } from "../msw.ts";

beforeEach(resetDb);

const T1 = new Date("2026-12-03T10:00:00Z");
const T2 = new Date("2026-12-03T11:00:00Z");
const T3 = new Date("2026-12-03T12:00:00Z");

const items = () => db().select().from(subscriptionItems).orderBy(asc(subscriptionItems.id));
const liveItemIds = async () => (await items()).filter((i) => i.deletedAt === null).map((i) => i.id);
const si = (id: string) => subscriptionItem({ id });

describe("subscriptions", () => {
  it("mirrors the subscription and its items", async () => {
    await mirror(
      subscriptionObject,
      subscription({ customer: customer() }, [si("si_a"), subscriptionItem({ id: "si_b", price: price({ id: "price_b" }), quantity: 2 })]),
      T1,
    );
    const [sub] = await db().select().from(subscriptions).where(eq(subscriptions.id, "sub_test1"));
    expect(sub).toMatchObject({ customer: "cus_test1", status: "active", cancelAtPeriodEnd: false, canceledAt: null, syncedAt: T1 });
    const rows = await items();
    expect(rows.map((i) => i.id)).toEqual(["si_a", "si_b"]);
    expect(rows[1]).toMatchObject({
      subscription: "sub_test1",
      price: "price_b",
      quantity: 2,
      currentPeriodStart: new Date(T0 * 1000),
      currentPeriodEnd: new Date((T0 + 30 * 86_400) * 1000),
      deletedAt: null,
    });
  });

  it("fetches every item when the subscription has more than one page of them", async () => {
    server.use(
      stripeRoute("get", "/v1/subscriptions/:id", subscription({}, [si("si_a")], true)),
      stripeRoute("get", "/v1/subscription_items", list([si("si_a"), si("si_b"), si("si_c")])),
    );
    const fetched = (await subscriptionObject.fetch("sub_test1")) as Stripe.Subscription;
    expect(fetched.items.data.map((i) => i.id)).toEqual(["si_a", "si_b", "si_c"]);
    expect(calls[1]!.query.get("subscription")).toBe("sub_test1");
  });

  it("replaces the item set exactly: items no longer on the subscription are soft-deleted", async () => {
    await mirror(subscriptionObject, subscription({}, [si("si_a"), si("si_old")]), T1);
    await mirror(subscriptionObject, subscription({}, [si("si_a"), si("si_b")]), T2);
    expect(await liveItemIds()).toEqual(["si_a", "si_b"]);
    const old = (await items()).find((i) => i.id === "si_old");
    expect(old).toMatchObject({ deletedAt: T2, syncedAt: T2 });
  });

  it("a re-added item is live again", async () => {
    await mirror(subscriptionObject, subscription({}, [si("si_a")]), T1);
    await mirror(subscriptionObject, subscription({}, []), T2);
    expect(await liveItemIds()).toEqual([]);
    await mirror(subscriptionObject, subscription({}, [si("si_a")]), T3);
    expect(await liveItemIds()).toEqual(["si_a"]);
  });

  it("an older read leaves the subscription and its items alone", async () => {
    await mirror(subscriptionObject, subscription({ status: "past_due" }, [si("si_a"), si("si_b")]), T2);
    const wrote = await db().transaction((tx) => subscriptionObject.upsert(tx, subscription({}, [si("si_a")]), T1, null));
    expect(wrote).toBe(false);
    expect(await liveItemIds()).toEqual(["si_a", "si_b"]);
    const [sub] = await db().select().from(subscriptions);
    expect(sub!.status).toBe("past_due");
  });

  it("lists subscriptions of every status", async () => {
    server.use(stripeRoute("get", "/v1/subscriptions", list([subscription()])));
    const seen: string[] = [];
    for await (const page of subscriptionObject.listPages()) seen.push(...page.data.map((s) => s.id));
    expect(seen).toEqual(["sub_test1"]);
    expect(calls[0]!.query.get("status")).toBe("all");
  });

  it("is in the registry, after prices", () => {
    expect(registry.map((e) => e.objectType)).toEqual(["customer", "product", "price", "subscription"]);
    expect(objectRef({ type: "customer.subscription.updated", data: { object: { id: "sub_1" } } })).toEqual({
      objectType: "subscription",
      objectId: "sub_1",
    });
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/sync/subscriptions.test.ts`
Expected: FAIL: cannot find `../../src/sync/objects/subscriptions.ts`.

- [ ] **Step 3: Write the entry and register it**

`src/sync/objects/subscriptions.ts`:

```ts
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
```

In `src/sync/objects/index.ts`, import `subscriptionObject` from `./subscriptions.ts` and change the registry line to:

```ts
export const registry: readonly SyncedObject<{ id: string }>[] = [customerObject, productObject, priceObject, subscriptionObject];
```

- [ ] **Step 4: Run the tests**

Run: `npx vitest run test/sync && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat: subscriptions and their items, with the item set replaced exactly

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 6: The outbox and its backoff

**Files:**
- Create: `src/sync/backoff.ts`, `src/sync/outbox.ts`
- Test: `test/sync/outbox.test.ts`

**Interfaces:**
- Consumes: `syncEvents` (Task 2), `log` (Task 1).
- Produces:
  - `BACKOFF_MS`, `MAX_ATTEMPTS = 8`, `delayAfterFailure(attempts: number): number | null` (null = dead).
  - `type SyncEvent = typeof syncEvents.$inferSelect`; `type NewSyncEvent = { id: string; type: string; objectType: string; objectId: string; source: EventSource; created: Date }`.
  - `recordEvent(e: NewSyncEvent): Promise<boolean>` (true when new); `claimEvent(id: string): Promise<SyncEvent | null>`; `claimDue(limit?: number): Promise<SyncEvent[]>`; `markDone(id)`, `markFailed(id, error: string, nextAttemptAt: Date)`, `markDead(id, error: string)`, all `Promise<void>`; `STALE_CLAIM_MINUTES = 10`.

- [ ] **Step 1: Write the failing test**

`test/sync/outbox.test.ts`:

```ts
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { syncEvents } from "../../src/db/stripe-schema.ts";
import { delayAfterFailure, MAX_ATTEMPTS } from "../../src/sync/backoff.ts";
import {
  claimDue,
  claimEvent,
  markDead,
  markDone,
  markFailed,
  type NewSyncEvent,
  recordEvent,
} from "../../src/sync/outbox.ts";
import { resetDb } from "../db.ts";
import { T0 } from "../fixtures.ts";

beforeEach(resetDb);

const MIN = 60_000;
const ev = (id = "evt_1", o: Partial<NewSyncEvent> = {}): NewSyncEvent => ({
  id,
  type: "customer.updated",
  objectType: "customer",
  objectId: "cus_test1",
  source: "webhook",
  created: new Date(T0 * 1000),
  ...o,
});
const row = async (id: string) => (await db().select().from(syncEvents).where(eq(syncEvents.id, id)))[0];
const set = (id: string, values: Partial<typeof syncEvents.$inferInsert>) =>
  db().update(syncEvents).set(values).where(eq(syncEvents.id, id));

describe("recordEvent", () => {
  it("records a new event as pending and due, and a redelivery as nothing", async () => {
    expect(await recordEvent(ev())).toBe(true);
    expect(await recordEvent(ev())).toBe(false);
    const rows = await db().select().from(syncEvents);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "pending", attempts: 0, source: "webhook", objectId: "cus_test1" });
    expect(rows[0]!.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + MIN);
  });
});

describe("claimEvent", () => {
  it("claims a pending event once", async () => {
    await recordEvent(ev());
    const claimed = await claimEvent("evt_1");
    expect(claimed).toMatchObject({ status: "processing", attempts: 1 });
    expect(claimed!.claimedAt).toBeInstanceOf(Date);
    expect(await claimEvent("evt_1")).toBeNull();
  });
});

describe("claimDue", () => {
  it("claims due pending and failed events and stuck processing ones, nothing else", async () => {
    for (const id of ["evt_pending", "evt_failed_due", "evt_failed_later", "evt_stuck", "evt_running", "evt_done", "evt_dead"]) {
      await recordEvent(ev(id));
    }
    await set("evt_failed_due", { status: "failed", nextAttemptAt: new Date(Date.now() - MIN) });
    await set("evt_failed_later", { status: "failed", nextAttemptAt: new Date(Date.now() + 5 * MIN) });
    await set("evt_stuck", { status: "processing", claimedAt: new Date(Date.now() - 11 * MIN) });
    await set("evt_running", { status: "processing", claimedAt: new Date() });
    await set("evt_done", { status: "done" });
    await set("evt_dead", { status: "dead" });
    const claimed = await claimDue(25);
    expect(claimed.map((e) => e.id).sort()).toEqual(["evt_failed_due", "evt_pending", "evt_stuck"]);
    expect(claimed.every((e) => e.status === "processing" && e.attempts === 1)).toBe(true);
  });

  it("claims at most `limit` events", async () => {
    for (const id of ["evt_a", "evt_b", "evt_c"]) await recordEvent(ev(id));
    expect(await claimDue(2)).toHaveLength(2);
  });
});

describe("finishing", () => {
  it("markDone clears the error", async () => {
    await recordEvent(ev());
    await set("evt_1", { lastError: "earlier failure" });
    await markDone("evt_1");
    expect(await row("evt_1")).toMatchObject({ status: "done", lastError: null });
    expect((await row("evt_1"))!.processedAt).toBeInstanceOf(Date);
  });

  it("markFailed records the error and when to try again", async () => {
    await recordEvent(ev());
    const next = new Date(Date.now() + 5 * MIN);
    await markFailed("evt_1", "StripeRateLimitError: slow down", next);
    expect(await row("evt_1")).toMatchObject({ status: "failed", lastError: "StripeRateLimitError: slow down", nextAttemptAt: next });
  });

  it("markDead keeps the row and its error", async () => {
    await recordEvent(ev());
    await markDead("evt_1", "StripeAuthenticationError: bad key");
    expect(await row("evt_1")).toMatchObject({ status: "dead", lastError: "StripeAuthenticationError: bad key" });
  });
});

describe("delayAfterFailure", () => {
  it.each([
    [1, MIN],
    [2, 5 * MIN],
    [3, 30 * MIN],
    [4, 120 * MIN],
    [5, 720 * MIN],
    [6, 720 * MIN],
    [7, 720 * MIN],
    [8, null],
    [9, null],
  ])("after attempt %i waits %s ms", (attempts, expected) => {
    expect(delayAfterFailure(attempts)).toBe(expected);
  });

  it("gives up after 8 attempts", () => {
    expect(MAX_ATTEMPTS).toBe(8);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/sync/outbox.test.ts`
Expected: FAIL: cannot find `../../src/sync/backoff.ts`.

- [ ] **Step 3: Write backoff and the outbox**

`src/sync/backoff.ts`:

```ts
const MIN = 60_000;

// Spec §4.4: the wait after each failed attempt; the last one repeats until MAX_ATTEMPTS.
export const BACKOFF_MS = [1 * MIN, 5 * MIN, 30 * MIN, 120 * MIN, 720 * MIN] as const;
export const MAX_ATTEMPTS = 8;

// The wait before the next attempt, given how many attempts have run (including the one that just failed).
// null: that was the last one; the event is dead.
export function delayAfterFailure(attempts: number): number | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  return BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1]!;
}
```

`src/sync/outbox.ts`:

```ts
import { and, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import { type EventSource, syncEvents } from "../db/stripe-schema.ts";
import { log } from "../lib/log.ts";

export type SyncEvent = typeof syncEvents.$inferSelect;
export type NewSyncEvent = {
  id: string;
  type: string;
  objectType: string;
  objectId: string;
  source: EventSource;
  created: Date;
};

// A processing row claimed longer ago than this is stuck: its isolate died (spec §4.4).
export const STALE_CLAIM_MINUTES = 10;

// true when the event is new. A redelivery of the same evt_ ID is a no-op (spec §4.1). The row is due at once,
// so the sweep picks it up if the isolate dies before waitUntil runs.
export async function recordEvent(e: NewSyncEvent): Promise<boolean> {
  const rows = await db()
    .insert(syncEvents)
    .values({ ...e, status: "pending", attempts: 0, nextAttemptAt: sql`now()` })
    .onConflictDoNothing({ target: syncEvents.id })
    .returning({ id: syncEvents.id });
  return rows.length === 1;
}

// null: another worker has it, or it's finished.
export async function claimEvent(id: string): Promise<SyncEvent | null> {
  const rows = await db()
    .update(syncEvents)
    .set({ status: "processing", attempts: sql`${syncEvents.attempts} + 1`, claimedAt: sql`now()` })
    .where(and(eq(syncEvents.id, id), inArray(syncEvents.status, ["pending", "failed"])))
    .returning();
  return rows[0] ?? null;
}

// The sweep's claim, as one statement:
//   UPDATE stripe.sync_events SET status = 'processing', attempts = attempts + 1, claimed_at = now()
//   WHERE id IN (SELECT id FROM stripe.sync_events
//                WHERE (status IN ('pending','failed') AND next_attempt_at <= now())
//                   OR (status = 'processing' AND claimed_at < now() - interval '10 minutes')
//                ORDER BY next_attempt_at LIMIT $limit FOR UPDATE SKIP LOCKED)
//   RETURNING *
export async function claimDue(limit = 25): Promise<SyncEvent[]> {
  const due = db()
    .select({ id: syncEvents.id })
    .from(syncEvents)
    .where(
      or(
        and(inArray(syncEvents.status, ["pending", "failed"]), lte(syncEvents.nextAttemptAt, sql`now()`)),
        and(
          eq(syncEvents.status, "processing"),
          lt(syncEvents.claimedAt, sql.raw(`now() - interval '${STALE_CLAIM_MINUTES} minutes'`)),
        ),
      ),
    )
    .orderBy(syncEvents.nextAttemptAt)
    .limit(limit)
    .for("update", { skipLocked: true });
  return db()
    .update(syncEvents)
    .set({ status: "processing", attempts: sql`${syncEvents.attempts} + 1`, claimedAt: sql`now()` })
    .where(inArray(syncEvents.id, due))
    .returning();
}

export async function markDone(id: string): Promise<void> {
  await db().update(syncEvents).set({ status: "done", processedAt: sql`now()`, lastError: null }).where(eq(syncEvents.id, id));
}

export async function markFailed(id: string, error: string, nextAttemptAt: Date): Promise<void> {
  await db().update(syncEvents).set({ status: "failed", lastError: error, nextAttemptAt }).where(eq(syncEvents.id, id));
}

// Dead events stay for inspection; this log line is what an alert hooks into.
export async function markDead(id: string, error: string): Promise<void> {
  const rows = await db()
    .update(syncEvents)
    .set({ status: "dead", lastError: error, processedAt: sql`now()` })
    .where(eq(syncEvents.id, id))
    .returning({ type: syncEvents.type, objectId: syncEvents.objectId, attempts: syncEvents.attempts });
  const row = rows[0];
  log.error("event dead", { id, type: row?.type, objectId: row?.objectId, attempts: row?.attempts, error });
}
```

- [ ] **Step 4: Run the tests**

Run: `npx vitest run test/sync/outbox.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat: the outbox: record, claim, sweep claims, and backoff

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 7: The worker: lock, fetch, upsert, finish

**Files:**
- Create: `src/sync/lock.ts`, `src/sync/worker.ts`
- Test: `test/sync/worker.test.ts`

**Interfaces:**
- Consumes: registry (Tasks 4–5), outbox + backoff (Task 6), errors (Task 3).
- Produces:
  - `lockObject(tx: Tx, objectId: string): Promise<void>`.
  - `syncObject(objectType: string, objectId: string, eventId: string | null): Promise<void>` (throws on failure).
  - `runClaimed(event: SyncEvent): Promise<void>` (never throws for sync failures; records the outcome).
  - `processEvent(id: string): Promise<void>` (claim, then `runClaimed`).
  - `sweepDue(opts?: { limit?: number; budgetMs?: number }): Promise<{ claimed: number; processed: number }>`.

- [ ] **Step 1: Write the failing test**

`test/sync/worker.test.ts`:

```ts
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { customers, syncEvents } from "../../src/db/stripe-schema.ts";
import { customerObject } from "../../src/sync/objects/customers.ts";
import { recordEvent } from "../../src/sync/outbox.ts";
import { processEvent, sweepDue } from "../../src/sync/worker.ts";
import { mirror, resetDb } from "../db.ts";
import { customer, T0 } from "../fixtures.ts";
import { calls, server, stripeError, stripeRoute } from "../msw.ts";

beforeEach(resetDb);

const MIN = 60_000;
const record = (id = "evt_1", objectType = "customer") =>
  recordEvent({ id, type: `${objectType}.updated`, objectType, objectId: "cus_test1", source: "webhook", created: new Date(T0 * 1000) });
const eventRow = async (id = "evt_1") => (await db().select().from(syncEvents).where(eq(syncEvents.id, id)))[0]!;
const customerRow = async () => (await db().select().from(customers).where(eq(customers.id, "cus_test1")))[0];
const set = (id: string, values: Partial<typeof syncEvents.$inferInsert>) =>
  db().update(syncEvents).set(values).where(eq(syncEvents.id, id));

describe("processEvent", () => {
  it("reads the object from Stripe, mirrors it, and marks the event done", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer({ email: "latest@example.com" })));
    await record();
    await processEvent("evt_1");
    expect(await customerRow()).toMatchObject({ email: "latest@example.com", lastEventId: "evt_1" });
    expect(await eventRow()).toMatchObject({ status: "done", attempts: 1, lastError: null });
  });

  it("an event processed twice reads Stripe once", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer()));
    await record();
    await processEvent("evt_1");
    await processEvent("evt_1");
    expect(calls).toHaveLength(1);
  });

  it("two events for one object run one after the other, and the row ends on the later read", async () => {
    const spans: { start: number; end: number }[] = [];
    let n = 0;
    server.use(
      stripeRoute("get", "/v1/customers/:id", async () => {
        const mine = ++n;
        const start = Date.now();
        if (mine === 1) await new Promise((resolve) => setTimeout(resolve, 300));
        spans.push({ start, end: Date.now() });
        return customer({ email: mine === 1 ? "v1@example.com" : "v2@example.com" });
      }),
    );
    await record("evt_a");
    await record("evt_b");
    const first = processEvent("evt_a");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await Promise.all([first, processEvent("evt_b")]);
    expect(spans).toHaveLength(2);
    // The advisory lock: the second fetch starts only after the first has finished.
    expect(spans[1]!.start).toBeGreaterThanOrEqual(spans[0]!.end);
    expect((await customerRow())!.email).toBe("v2@example.com");
  });

  it("a Stripe 429 fails the event with a minute's backoff, and a later sweep completes it", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", stripeError(429, "rate_limit_error", undefined, "Too many requests")));
    await record();
    const before = Date.now();
    await processEvent("evt_1");
    const failed = await eventRow();
    expect(failed).toMatchObject({ status: "failed", attempts: 1 });
    expect(failed.lastError).toContain("Too many requests");
    expect(failed.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + MIN);
    expect(failed.nextAttemptAt.getTime()).toBeLessThan(Date.now() + MIN + 5_000);

    await set("evt_1", { nextAttemptAt: new Date(Date.now() - MIN) });
    server.use(stripeRoute("get", "/v1/customers/:id", customer()));
    expect(await sweepDue()).toEqual({ claimed: 1, processed: 1 });
    expect(await eventRow()).toMatchObject({ status: "done", attempts: 2, lastError: null });
  });

  it("the eighth failed attempt is the last", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", stripeError(500, "api_error")));
    await record();
    await set("evt_1", { status: "failed", attempts: 7, nextAttemptAt: new Date(Date.now() - MIN) });
    await sweepDue();
    expect(await eventRow()).toMatchObject({ status: "dead", attempts: 8 });
  });

  it("an authentication error is dead at once", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", stripeError(401, "authentication_error")));
    await record();
    await processEvent("evt_1");
    expect(await eventRow()).toMatchObject({ status: "dead", attempts: 1 });
  });

  it("a deleted customer is soft-deleted and the event done", async () => {
    await mirror(customerObject, customer(), new Date(Date.now() - 60 * MIN));
    server.use(stripeRoute("get", "/v1/customers/:id", { id: "cus_test1", object: "customer", deleted: true }));
    await record();
    await processEvent("evt_1");
    const row = await customerRow();
    expect(row!.email).toBe("ada@example.com");
    expect(row!.deletedAt).toBeInstanceOf(Date);
    expect(await eventRow()).toMatchObject({ status: "done" });
  });

  it("an event for an object type the registry doesn't know is dead, without calling Stripe", async () => {
    await record("evt_1", "invoice");
    await processEvent("evt_1");
    const row = await eventRow();
    expect(row.status).toBe("dead");
    expect(row.lastError).toContain("no registry entry");
    expect(calls).toHaveLength(0);
  });
});

describe("sweepDue", () => {
  it("abandons an event claimed more than eight times without finishing", async () => {
    await record();
    await set("evt_1", { status: "processing", attempts: 8, claimedAt: new Date(Date.now() - 11 * MIN) });
    await sweepDue();
    const row = await eventRow();
    expect(row.status).toBe("dead");
    expect(row.lastError).toContain("abandoned");
    expect(calls).toHaveLength(0);
  });

  it("starts nothing once its time budget is spent; the claimed rows wait for the next sweep", async () => {
    await record("evt_a");
    await record("evt_b");
    expect(await sweepDue({ budgetMs: -1 })).toEqual({ claimed: 2, processed: 0 });
    expect((await eventRow("evt_a")).status).toBe("processing");
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/sync/worker.test.ts`
Expected: FAIL: cannot find `../../src/sync/worker.ts`.

- [ ] **Step 3: Write the lock and the worker**

`src/sync/lock.ts`:

```ts
import { sql } from "drizzle-orm";
import type { Tx } from "./objects/types.ts";

// Serialises fetch + upsert per Stripe object (spec §4.2), so a later fetch is never overwritten by an earlier one.
// Transaction-scoped: it works through Neon's pooled (PgBouncer transaction mode) connection and is released at
// COMMIT or ROLLBACK.
export async function lockObject(tx: Tx, objectId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`stripe:${objectId}`}::text, 0))`);
}
```

`src/sync/worker.ts`:

```ts
import { db } from "../db/client.ts";
import { log } from "../lib/log.ts";
import { delayAfterFailure, MAX_ATTEMPTS } from "./backoff.ts";
import { classify, describeError, PermanentError } from "./errors.ts";
import { lockObject } from "./lock.ts";
import { entryForObjectType } from "./objects/index.ts";
import { isDeleted } from "./objects/types.ts";
import { claimDue, claimEvent, markDead, markDone, markFailed, type SyncEvent } from "./outbox.ts";

// Spec §4.2: under the object's lock, read it from Stripe and write what Stripe says now. The connection is held
// while Stripe answers; that's why the pool has 5 connections and the sweep runs one event at a time.
export async function syncObject(objectType: string, objectId: string, eventId: string | null): Promise<void> {
  const entry = entryForObjectType(objectType);
  if (!entry) throw new PermanentError(`no registry entry for object type ${objectType}`);
  await db().transaction(async (tx) => {
    await lockObject(tx, objectId);
    const fetchedAt = new Date();
    const object = await entry.fetch(objectId);
    if (isDeleted(object)) await entry.markDeleted(tx, objectId, fetchedAt, eventId);
    else await entry.upsert(tx, object, fetchedAt, eventId);
  });
}

// One attempt at a claimed event, then its outcome (spec §4.4). Throws only if recording the outcome fails.
export async function runClaimed(event: SyncEvent): Promise<void> {
  // Each claim counts an attempt. More claims than MAX_ATTEMPTS means earlier ones never finished: stop.
  if (event.attempts > MAX_ATTEMPTS) {
    return markDead(event.id, `abandoned: claimed ${event.attempts} times without finishing`);
  }
  try {
    await syncObject(event.objectType, event.objectId, event.id);
    await markDone(event.id);
  } catch (err) {
    const error = describeError(err);
    const delay = classify(err) === "permanent" ? null : delayAfterFailure(event.attempts);
    if (delay === null) return markDead(event.id, error);
    log.warn("sync attempt failed", { id: event.id, objectId: event.objectId, attempts: event.attempts, error });
    await markFailed(event.id, error, new Date(Date.now() + delay));
  }
}

// The webhook's and reconcile's path: claim the event, then one attempt.
export async function processEvent(id: string): Promise<void> {
  const event = await claimEvent(id);
  if (event) await runClaimed(event);
}

// The sweep trigger's path (spec §4.4). Rows claimed but not started stay `processing` and are reclaimed once stuck.
export async function sweepDue(opts: { limit?: number; budgetMs?: number } = {}): Promise<{ claimed: number; processed: number }> {
  const limit = opts.limit ?? 25;
  const budgetMs = opts.budgetMs ?? 10 * 60_000;
  const started = Date.now();
  const due = await claimDue(limit);
  let processed = 0;
  for (const event of due) {
    if (Date.now() - started > budgetMs) {
      log.warn("sweep: time budget spent", { claimed: due.length, processed });
      break;
    }
    await runClaimed(event);
    processed++;
  }
  return { claimed: due.length, processed };
}
```

- [ ] **Step 4: Run the tests**

Run: `npx vitest run test/sync && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat: the worker: per-object lock, fetch the latest, upsert, finish

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 8: The webhook route and the app

**Files:**
- Create: `src/background.ts`, `src/routes/webhook.ts`, `src/index.ts`
- Test: `test/routes/webhook.test.ts`

**Interfaces:**
- Consumes: `stripe()`, `cryptoProvider` (Task 3); `objectRef` (Task 4); `at` (Task 4); `recordEvent` (Task 6); `processEvent` (Task 7).
- Produces: `background(label: string, work: () => Promise<unknown>): void`; `webhook` (Hono sub-app, `POST /webhook`); `app` (Hono, default export) with `/stripe` mounted. Tasks 9 and 11 mount more routes.

- [ ] **Step 1: Write the failing test**

`test/routes/webhook.test.ts`:

```ts
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { customers, syncEvents } from "../../src/db/stripe-schema.ts";
import { app } from "../../src/index.ts";
import { settle } from "../background.ts";
import { resetDb } from "../db.ts";
import { customer, event, signedWebhook } from "../fixtures.ts";
import { calls, server, stripeRoute } from "../msw.ts";
import { failPoolCheckouts } from "../pool.ts";

beforeEach(resetDb);

const post = (body: string, signature?: string) =>
  app.request("/stripe/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", ...(signature ? { "stripe-signature": signature } : {}) },
    body,
  });
const payload = (e = event("customer.updated", { id: "cus_test1", object: "customer" })) => JSON.stringify(e);
const eventCount = async () => (await db().select().from(syncEvents)).length;

describe("POST /stripe/webhook", () => {
  it("rejects a delivery without a signature", async () => {
    const res = await post(payload());
    expect(res.status).toBe(400);
    expect(await eventCount()).toBe(0);
  });

  it("rejects a delivery signed with another secret", async () => {
    const body = payload();
    const res = await post(body, await signedWebhook(body, { secret: "whsec_someone_else" }));
    expect(res.status).toBe(400);
    expect(await eventCount()).toBe(0);
  });

  it("rejects a body that isn't the one that was signed", async () => {
    const signature = await signedWebhook(payload());
    const res = await post(payload(event("customer.updated", { id: "cus_other", object: "customer" })), signature);
    expect(res.status).toBe(400);
  });

  it("rejects a replayed delivery", async () => {
    const body = payload();
    const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
    const res = await post(body, await signedWebhook(body, { timestamp: tenMinutesAgo }));
    expect(res.status).toBe(400);
    expect(await eventCount()).toBe(0);
  });

  it("records the event, answers 200, then mirrors the object from Stripe", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer({ email: "from-stripe@example.com" })));
    // The payload's copy says something else; it is never used.
    const body = payload(event("customer.updated", { id: "cus_test1", object: "customer", email: "stale@example.com" } as never));
    const res = await post(body, await signedWebhook(body));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    await settle();
    const [row] = await db().select().from(customers);
    expect(row).toMatchObject({ id: "cus_test1", email: "from-stripe@example.com", lastEventId: "evt_test1" });
    const [ev] = await db().select().from(syncEvents);
    expect(ev).toMatchObject({ id: "evt_test1", type: "customer.updated", objectType: "customer", source: "webhook", status: "done" });
  });

  it("a redelivered event is recorded and read once", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer()));
    const body = payload();
    expect((await post(body, await signedWebhook(body))).status).toBe(200);
    await settle();
    expect((await post(body, await signedWebhook(body))).status).toBe(200);
    await settle();
    expect(await eventCount()).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("answers 200 to an event type it doesn't handle, and stores nothing", async () => {
    const body = payload(event("invoice.paid", { id: "in_1", object: "invoice" }));
    const res = await post(body, await signedWebhook(body));
    expect(res.status).toBe(200);
    await settle();
    expect(await eventCount()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("answers 200 to an event without an object ID, and stores nothing", async () => {
    const body = payload(event("customer.updated", { object: "customer" }));
    const res = await post(body, await signedWebhook(body));
    expect(res.status).toBe(200);
    expect(await eventCount()).toBe(0);
  });

  it("answers 500 when the database can't be reached, so Stripe retries", async () => {
    const body = payload();
    const signature = await signedWebhook(body);
    const restore = failPoolCheckouts();
    try {
      expect((await post(body, signature)).status).toBe(500);
    } finally {
      restore();
    }
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/routes/webhook.test.ts`
Expected: FAIL: cannot find `../../src/index.ts`.

- [ ] **Step 3: Write `background`, the route, and the app**

`src/background.ts`:

```ts
import { waitUntil } from "@neon/functions";
import { log } from "./lib/log.ts";
import { describeError } from "./sync/errors.ts";

// Runs `work` after the response. Logs a failure instead of rejecting, so the promise handed to waitUntil never
// rejects. Off Neon (local dev, scripts) waitUntil does nothing and the work simply runs.
export function background(label: string, work: () => Promise<unknown>): void {
  waitUntil(
    (async () => {
      try {
        await work();
      } catch (err) {
        log.error(`${label} failed`, { error: describeError(err) });
      }
    })(),
  );
}
```

`src/routes/webhook.ts`:

```ts
import { Hono } from "hono";
import Stripe from "stripe";
import { background } from "../background.ts";
import { config } from "../lib/config.ts";
import { log } from "../lib/log.ts";
import { objectRef } from "../sync/objects/index.ts";
import { at } from "../sync/objects/shared.ts";
import { recordEvent } from "../sync/outbox.ts";
import { cryptoProvider, stripe } from "../sync/stripe.ts";
import { processEvent } from "../sync/worker.ts";

export const webhook = new Hono();

// Spec §4.1.
webhook.post("/webhook", async (c) => {
  const signature = c.req.header("stripe-signature");
  if (!signature) return c.text("missing Stripe-Signature", 400);
  // The signature covers the exact bytes Stripe sent, so verify the raw text, never re-serialised JSON.
  const body = await c.req.text();
  let event: Stripe.Event;
  try {
    // The default tolerance (300 s) also rejects replays of an old delivery.
    event = await stripe().webhooks.constructEventAsync(body, signature, config().stripeWebhookSecret, undefined, cryptoProvider);
  } catch (err) {
    if (err instanceof Stripe.errors.StripeSignatureVerificationError) return c.text("invalid signature", 400);
    throw err;
  }

  const ref = objectRef(event);
  if (!ref) {
    log.debug("event ignored", { id: event.id, type: event.type });
    return c.json({ received: true });
  }
  // Only the event's identity and the object's ID are kept: the worker reads the object from Stripe (spec §4.2).
  // A failed insert throws, and the 500 makes Stripe deliver again.
  const isNew = await recordEvent({ id: event.id, type: event.type, ...ref, source: "webhook", created: at(event.created) });
  if (isNew) background(`event ${event.id}`, () => processEvent(event.id));
  return c.json({ received: true });
});
```

`src/index.ts`:

```ts
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ConfigError } from "./lib/config.ts";
import { log } from "./lib/log.ts";
import { webhook } from "./routes/webhook.ts";
import { describeError } from "./sync/errors.ts";

export const app = new Hono();

// A thrown error is logged as one sanitised line on stdout and answered with a bare 500. Hono's default would write
// the raw error to stderr.
app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  log.error("unhandled error", {
    method: c.req.method,
    path: c.req.path,
    error: describeError(err),
    ...(err instanceof ConfigError ? { missing: err.missing } : {}),
  });
  return c.text("Internal Server Error", 500);
});

app.route("/stripe", webhook);

export default app;
```

- [ ] **Step 4: Run the tests**

Run: `npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat: POST /stripe/webhook: verify, record, answer, sync in the background

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 9: Reconcile and the trigger routes

**Files:**
- Create: `src/sync/reconcile.ts`, `src/routes/jobs.ts`, `test/triggers.ts`
- Modify: `src/index.ts` (mount `/jobs`)
- Test: `test/sync/reconcile.test.ts`, `test/routes/jobs.test.ts`

**Interfaces:**
- Consumes: registry (`handledEventTypes`, `objectRef`), outbox (`recordEvent`), worker (`processEvent`, `sweepDue`), `syncState`.
- Produces:
  - `OVERLAP_S = 3600`, `FIRST_LOOKBACK_S = 3 * 86400`, `CURSOR_KEY = "events_cursor"`.
  - `reconcile(opts?: { now?: Date; budgetMs?: number }): Promise<{ seen: number; recorded: number; processed: number; cursor: string }>`.
  - `readCursor(): Promise<Date | null>`, `writeCursor(at: Date): Promise<void>`, `chunk<T>(items: T[], size: number): T[][]`.
  - `jobs` (Hono sub-app: `POST /sweep`, `POST /reconcile`).
  - Test helpers `delivery(name?)`, `trigger(path, d?, headers?)`.

- [ ] **Step 1: Write the failing tests**

`test/triggers.ts`:

```ts
import { app } from "../src/index.ts";

// A schedule-trigger delivery, as Neon sends it (@neon/functions parseTriggerDelivery's format).
export function delivery(name = "sweep") {
  const invocationId = `inv-${crypto.randomUUID()}`;
  return {
    invocationId,
    body: { version: 1, invocation_id: invocationId, trigger: { type: "schedule", id: `trigger-${name}`, name }, data: { scheduled_at: new Date().toISOString() } },
  };
}

export function trigger(path: string, d = delivery(), headers: Record<string, string> = { "x-neon-trigger-invocation-id": d.invocationId }) {
  return app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(d.body) });
}
```

`test/sync/reconcile.test.ts`:

```ts
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { customers, syncEvents } from "../../src/db/stripe-schema.ts";
import { handledEventTypes } from "../../src/sync/objects/index.ts";
import { recordEvent } from "../../src/sync/outbox.ts";
import { chunk, readCursor, reconcile } from "../../src/sync/reconcile.ts";
import { resetDb } from "../db.ts";
import { customer, event, list } from "../fixtures.ts";
import { calls, resetCalls, server, stripeError, stripeRoute } from "../msw.ts";

beforeEach(resetDb);

const NOW = new Date("2026-12-03T12:00:00Z");
const NOW_S = NOW.getTime() / 1000;
const LATER = new Date(NOW.getTime() + 86_400_000);
const cus = { id: "cus_test1", object: "customer" };
const eventRow = async (id: string) => (await db().select().from(syncEvents).where(eq(syncEvents.id, id)))[0];
const listCall = () => calls.find((c) => c.path === "/v1/events")!;

function stripeHas(...events: ReturnType<typeof event>[]) {
  server.use(stripeRoute("get", "/v1/events", list(events)), stripeRoute("get", "/v1/customers/:id", customer()));
}

describe("reconcile", () => {
  it("on its first run looks back three days, records and processes missed events, and saves the run's start", async () => {
    await recordEvent({ id: "evt_seen", type: "customer.updated", objectType: "customer", objectId: "cus_test1", source: "webhook", created: NOW });
    await db().update(syncEvents).set({ status: "done" }).where(eq(syncEvents.id, "evt_seen"));
    stripeHas(
      event("customer.updated", cus, { id: "evt_missed", created: NOW_S - 600 }),
      event("customer.updated", cus, { id: "evt_seen", created: NOW_S - 900 }),
      event("invoice.paid", { id: "in_1", object: "invoice" }, { id: "evt_other", created: NOW_S - 60 }),
    );
    expect(await reconcile({ now: NOW })).toEqual({ seen: 3, recorded: 1, processed: 1, cursor: NOW.toISOString() });
    expect(listCall().query.get("created[gte]")).toBe(String(NOW_S - 3 * 86_400));
    const types = [...listCall().query.keys()].filter((k) => k.startsWith("types"));
    expect(types).toHaveLength(handledEventTypes().length);
    expect(await eventRow("evt_missed")).toMatchObject({ source: "reconcile", status: "done" });
    expect(await eventRow("evt_other")).toBeUndefined();
    expect(await db().select().from(customers).where(eq(customers.id, "cus_test1"))).toHaveLength(1);
    expect(await readCursor()).toEqual(NOW);
  });

  it("then starts an hour before its cursor, and events it already has cost nothing", async () => {
    stripeHas(event("customer.updated", cus, { id: "evt_missed", created: NOW_S - 600 }));
    await reconcile({ now: NOW });
    resetCalls();
    expect(await reconcile({ now: LATER })).toMatchObject({ recorded: 0, processed: 0, cursor: LATER.toISOString() });
    expect(listCall().query.get("created[gte]")).toBe(String(NOW_S - 3600));
    expect(calls.filter((c) => c.path.startsWith("/v1/customers"))).toHaveLength(0);
  });

  it("a failed listing leaves the cursor where it was", async () => {
    stripeHas();
    await reconcile({ now: NOW });
    server.use(stripeRoute("get", "/v1/events", stripeError(500, "api_error")));
    await expect(reconcile({ now: LATER })).rejects.toThrow();
    expect(await readCursor()).toEqual(NOW);
  });

  it("leaves recorded events for the sweep once its time budget is spent", async () => {
    stripeHas(event("customer.updated", cus, { id: "evt_missed", created: NOW_S - 600 }));
    expect(await reconcile({ now: NOW, budgetMs: -1 })).toMatchObject({ recorded: 1, processed: 0 });
    expect(await eventRow("evt_missed")).toMatchObject({ status: "pending" });
  });
});

describe("chunk", () => {
  it("splits a list into groups of at most `size` (Stripe takes up to 20 event types per request)", () => {
    const items = Array.from({ length: 25 }, (_, i) => i);
    expect(chunk(items, 20).map((c) => c.length)).toEqual([20, 5]);
    expect(chunk([], 20)).toEqual([]);
  });
});
```

`test/routes/jobs.test.ts`:

```ts
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { syncEvents } from "../../src/db/stripe-schema.ts";
import { recordEvent } from "../../src/sync/outbox.ts";
import { readCursor } from "../../src/sync/reconcile.ts";
import { resetDb } from "../db.ts";
import { customer, list, T0 } from "../fixtures.ts";
import { server, stripeError, stripeRoute } from "../msw.ts";
import { delivery, trigger } from "../triggers.ts";

beforeEach(resetDb);

describe.each(["/jobs/sweep", "/jobs/reconcile"])("%s", (path) => {
  it("refuses a request that isn't a trigger delivery", async () => {
    expect((await trigger(path, delivery(), {})).status).toBe(401);
  });

  it("refuses a delivery whose invocation ID doesn't match", async () => {
    expect((await trigger(path, delivery(), { "x-neon-trigger-invocation-id": "someone-else" })).status).toBe(400);
  });
});

describe("POST /jobs/sweep", () => {
  it("processes due events", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer()));
    await recordEvent({ id: "evt_1", type: "customer.updated", objectType: "customer", objectId: "cus_test1", source: "webhook", created: new Date(T0 * 1000) });
    const res = await trigger("/jobs/sweep");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ claimed: 1, processed: 1 });
    const [row] = await db().select().from(syncEvents).where(eq(syncEvents.id, "evt_1"));
    expect(row!.status).toBe("done");
  });
});

describe("POST /jobs/reconcile", () => {
  it("runs a reconcile and reports it", async () => {
    server.use(stripeRoute("get", "/v1/events", list([])));
    const res = await trigger("/jobs/reconcile", delivery("reconcile"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ seen: 0, recorded: 0, processed: 0 });
    expect(await readCursor()).toBeInstanceOf(Date);
  });

  it("answers 500 when Stripe fails, so Neon delivers again, and keeps no cursor", async () => {
    server.use(stripeRoute("get", "/v1/events", stripeError(500, "api_error")));
    expect((await trigger("/jobs/reconcile", delivery("reconcile"))).status).toBe(500);
    expect(await readCursor()).toBeNull();
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run test/sync/reconcile.test.ts test/routes/jobs.test.ts`
Expected: FAIL: cannot find `../../src/sync/reconcile.ts`.

- [ ] **Step 3: Write reconcile, the jobs routes, and mount them**

`src/sync/reconcile.ts`:

```ts
import { eq } from "drizzle-orm";
import { db } from "../db/client.ts";
import { syncState } from "../db/stripe-schema.ts";
import { handledEventTypes, objectRef } from "./objects/index.ts";
import { at } from "./objects/shared.ts";
import { recordEvent } from "./outbox.ts";
import { stripe } from "./stripe.ts";
import { processEvent } from "./worker.ts";

export const CURSOR_KEY = "events_cursor";
// Each run re-reads the hour before its cursor: the Events API can list an event late, and re-seen events are free.
export const OVERLAP_S = 3600;
// With no cursor yet. The Events API keeps 30 days; the backfill is what covers a first install.
export const FIRST_LOOKBACK_S = 3 * 86_400;
// Stripe accepts up to 20 values for `types`.
const TYPES_PER_REQUEST = 20;

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function readCursor(): Promise<Date | null> {
  const [row] = await db().select().from(syncState).where(eq(syncState.key, CURSOR_KEY));
  const value = row?.value as { at?: string } | undefined;
  return value?.at ? new Date(value.at) : null;
}

export async function writeCursor(cursor: Date): Promise<void> {
  const value = { at: cursor.toISOString() };
  await db()
    .insert(syncState)
    .values({ key: CURSOR_KEY, value })
    .onConflictDoUpdate({ target: syncState.key, set: { value, updatedAt: new Date() } });
}

// Spec §4.5: replay the Events API since the cursor, record any event the outbox doesn't have, and process those.
// The cursor becomes the run's start time, written only after every page was listed and recorded, so a failed run
// is simply repeated by the next one.
export async function reconcile(opts: { now?: Date; budgetMs?: number } = {}): Promise<{
  seen: number;
  recorded: number;
  processed: number;
  cursor: string;
}> {
  const now = opts.now ?? new Date();
  const budgetMs = opts.budgetMs ?? 10 * 60_000;
  const started = Date.now();
  const cursor = await readCursor();
  const since = cursor
    ? Math.floor(cursor.getTime() / 1000) - OVERLAP_S
    : Math.floor(now.getTime() / 1000) - FIRST_LOOKBACK_S;

  let seen = 0;
  const recorded: string[] = [];
  for (const types of chunk(handledEventTypes(), TYPES_PER_REQUEST)) {
    for await (const event of stripe().events.list({ created: { gte: since }, types, limit: 100 })) {
      seen++;
      const ref = objectRef(event);
      if (!ref) continue;
      const isNew = await recordEvent({ id: event.id, type: event.type, ...ref, source: "reconcile", created: at(event.created) });
      if (isNew) recorded.push(event.id);
    }
  }
  await writeCursor(now);

  // Recorded rows are due at once, so whatever doesn't fit in the budget the sweep picks up.
  let processed = 0;
  for (const id of recorded) {
    if (Date.now() - started > budgetMs) break;
    await processEvent(id);
    processed++;
  }
  return { seen, recorded: recorded.length, processed, cursor: now.toISOString() };
}
```

`src/routes/jobs.ts`:

```ts
import { parseTriggerDelivery } from "@neon/functions/triggers";
import { Hono } from "hono";
import { reconcile } from "../sync/reconcile.ts";
import { sweepDue } from "../sync/worker.ts";

// Spec §8. Neon strips client-supplied X-Neon-* headers at its edge, so the header's presence proves a trigger
// delivery; parseTriggerDelivery checks the body matches it. A thrown error answers 500 and Neon delivers again.
export const jobs = new Hono();

async function rejectUnlessTrigger(request: Request): Promise<Response | null> {
  if (!request.headers.get("x-neon-trigger-invocation-id")?.trim()) {
    return new Response("not a trigger delivery", { status: 401 });
  }
  const delivery = await parseTriggerDelivery(request);
  if (!delivery.ok) return Response.json({ error: delivery.error }, { status: 400 });
  return null;
}

jobs.post("/sweep", async (c) => {
  const rejected = await rejectUnlessTrigger(c.req.raw);
  if (rejected) return rejected;
  return c.json(await sweepDue());
});

jobs.post("/reconcile", async (c) => {
  const rejected = await rejectUnlessTrigger(c.req.raw);
  if (rejected) return rejected;
  return c.json(await reconcile());
});
```

In `src/index.ts`, add `import { jobs } from "./routes/jobs.ts";` and, after the webhook line:

```ts
app.route("/jobs", jobs);
```

- [ ] **Step 4: Run the tests**

Run: `npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat: reconcile from the Events API, and the sweep and reconcile trigger routes

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 10: Backfill

**Files:**
- Create: `src/sync/backfill.ts`, `scripts/backfill.ts`
- Test: `test/sync/backfill.test.ts`

**Interfaces:**
- Consumes: `registry` (Tasks 4–5), `lockObject` (Task 7), `db()`, `getPool()`.
- Produces: `backfill(onPage?: (objectType: string, count: number) => void): Promise<Record<string, number>>`; `npm run backfill`.

- [ ] **Step 1: Write the failing test**

`test/sync/backfill.test.ts`:

```ts
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/client.ts";
import { customers, prices, products, subscriptionItems, subscriptions } from "../../src/db/stripe-schema.ts";
import { backfill } from "../../src/sync/backfill.ts";
import { customerObject } from "../../src/sync/objects/customers.ts";
import { mirror, resetDb } from "../db.ts";
import { customer, list, price, product, subscription } from "../fixtures.ts";
import { calls, server, stripeRoute } from "../msw.ts";

beforeEach(resetDb);

function stripeHas(customerList = [customer({ id: "cus_a" }), customer({ id: "cus_b" })]) {
  server.use(
    stripeRoute("get", "/v1/customers", list(customerList)),
    stripeRoute("get", "/v1/products", list([product()])),
    stripeRoute("get", "/v1/prices", list([price()])),
    stripeRoute("get", "/v1/subscriptions", list([subscription()])),
  );
}

describe("backfill", () => {
  it("lists every registered type and mirrors it", async () => {
    stripeHas();
    expect(await backfill()).toEqual({ customer: 2, product: 1, price: 1, subscription: 1 });
    expect(await db().select().from(customers)).toHaveLength(2);
    expect(await db().select().from(products)).toHaveLength(1);
    expect(await db().select().from(prices)).toHaveLength(1);
    expect(await db().select().from(subscriptions)).toHaveLength(1);
    expect(await db().select().from(subscriptionItems)).toHaveLength(1);
    const [row] = await db().select().from(customers).where(eq(customers.id, "cus_a"));
    expect(row!.lastEventId).toBeNull();
    expect(calls.find((c) => c.path === "/v1/subscriptions")!.query.get("status")).toBe("all");
  });

  it("never overwrites a row written after its page was read", async () => {
    await mirror(customerObject, customer({ id: "cus_a", email: "webhook@example.com" }), new Date(Date.now() + 60_000));
    stripeHas([customer({ id: "cus_a", email: "list@example.com" })]);
    await backfill();
    const [row] = await db().select().from(customers).where(eq(customers.id, "cus_a"));
    expect(row!.email).toBe("webhook@example.com");
  });

  it("reports progress after each page", async () => {
    stripeHas();
    const progress: [string, number][] = [];
    await backfill((type, n) => progress.push([type, n]));
    expect(progress).toEqual([
      ["customer", 2],
      ["product", 1],
      ["price", 1],
      ["subscription", 1],
    ]);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/sync/backfill.test.ts`
Expected: FAIL: cannot find `../../src/sync/backfill.ts`.

- [ ] **Step 3: Write backfill and its script**

`src/sync/backfill.ts`:

```ts
import { db } from "../db/client.ts";
import { lockObject } from "./lock.ts";
import { registry } from "./objects/index.ts";

// Spec §4.6: list every registered type and mirror it. A list response is a fresh read from Stripe, so no
// per-object fetch. Each row is only as new as the moment its page was requested, so a webhook processed while
// the backfill runs is never overwritten (the upsert's synced_at guard).
export async function backfill(onPage?: (objectType: string, count: number) => void): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const entry of registry) {
    let count = 0;
    for await (const page of entry.listPages()) {
      for (const object of page.data) {
        await db().transaction(async (tx) => {
          await lockObject(tx, object.id);
          await entry.upsert(tx, object, page.fetchedAt, null);
        });
        count++;
      }
      onPage?.(entry.objectType, count);
    }
    counts[entry.objectType] = count;
  }
  return counts;
}
```

`scripts/backfill.ts`:

```ts
// npm run backfill: mirror everything in the Stripe account into the branch in .env.local.
// For another branch: DATABASE_URL=… STRIPE_SECRET_KEY=… node scripts/backfill.ts
import { getPool } from "../src/db/client.ts";
import { backfill } from "../src/sync/backfill.ts";

if (import.meta.main) {
  try {
    const counts = await backfill((type, n) => console.log(`${type}: ${n}`));
    console.log("backfill done", counts);
  } finally {
    await getPool().end();
  }
}
```

- [ ] **Step 4: Run the tests**

Run: `npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat: backfill: list and mirror every registered object type

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 11: The demo page

**Files:**
- Create: `src/routes/demo.ts`
- Modify: `src/index.ts` (mount the demo at `/`)
- Test: `test/routes/demo.test.ts`

**Interfaces:**
- Consumes: `demoEnabled()`, `config()` (Task 1); tables (Task 2); `stripe()`, `isResourceMissing()` (Task 3); `idOf` (Task 4).
- Produces: `demo` (Hono sub-app); `formatAmount(unitAmount: number | null, currency: string): string`.

- [ ] **Step 1: Write the failing test**

`test/routes/demo.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../src/index.ts";
import { customerObject } from "../../src/sync/objects/customers.ts";
import { priceObject } from "../../src/sync/objects/prices.ts";
import { productObject } from "../../src/sync/objects/products.ts";
import { subscriptionObject } from "../../src/sync/objects/subscriptions.ts";
import { formatAmount } from "../../src/routes/demo.ts";
import { mirror, resetDb } from "../db.ts";
import { customer, price, product, subscription } from "../fixtures.ts";
import { calls, server, stripeError, stripeRoute } from "../msw.ts";

beforeEach(resetDb);

const on = () => {
  vi.stubEnv("DEMO", "on");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_dummy");
};
const checkout = (priceId: string) =>
  app.request("http://localhost:8787/demo/checkout", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ price: priceId }).toString(),
  });
const ROUTES: [string, RequestInit][] = [
  ["/", {}],
  ["/demo/status?session_id=cs_1", {}],
  ["/demo/status.json?session_id=cs_1", {}],
  ["/demo/checkout", { method: "POST", body: "price=price_test1", headers: { "content-type": "application/x-www-form-urlencoded" } }],
];

describe("when the demo is off", () => {
  it.each(ROUTES)("%s is 404 with DEMO unset", async (path, init) => {
    expect((await app.request(path, init)).status).toBe(404);
  });

  it.each(ROUTES)("%s is 404 with a live key, even with DEMO=on", async (path, init) => {
    vi.stubEnv("DEMO", "on");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_dummy");
    expect((await app.request(path, init)).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("a disabled demo leaves the webhook and jobs alone", async () => {
    expect((await app.request("/stripe/webhook", { method: "POST", body: "{}" })).status).toBe(400);
    expect((await app.request("/jobs/sweep", { method: "POST" })).status).toBe(401);
  });
});

describe("GET /", () => {
  it("lists active recurring prices read from Neon", async () => {
    on();
    await mirror(productObject, product({ name: "Pro" }));
    await mirror(priceObject, price());
    await mirror(priceObject, price({ id: "price_archived", active: false }));
    await mirror(priceObject, price({ id: "price_once", type: "one_time", recurring: null }));
    const res = await app.request("/");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Pro");
    expect(body).toContain("$9.00 / month");
    expect(body).toContain('value="price_test1"');
    expect(body).not.toContain("price_archived");
    expect(body).not.toContain("price_once");
    expect(calls).toHaveLength(0);
  });

  it("escapes product names", async () => {
    on();
    await mirror(productObject, product({ name: "<script>alert(1)</script>" }));
    await mirror(priceObject, price());
    const body = await (await app.request("/")).text();
    expect(body).not.toContain("<script>alert(1)");
    expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("says how to get plans when there are none", async () => {
    on();
    expect(await (await app.request("/")).text()).toContain("npm run seed");
  });
});

describe("POST /demo/checkout", () => {
  it("refuses a price the mirror doesn't show, without calling Stripe", async () => {
    on();
    expect((await checkout("price_unknown")).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("creates a subscription Checkout Session and redirects to it", async () => {
    on();
    await mirror(priceObject, price());
    server.use(stripeRoute("post", "/v1/checkout/sessions", { id: "cs_test1", object: "checkout.session", url: "https://checkout.stripe.com/c/pay/cs_test1" }));
    const res = await checkout("price_test1");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_test1");
    const form = new URLSearchParams(calls[0]!.body);
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("line_items[0][price]")).toBe("price_test1");
    expect(form.get("success_url")).toBe("http://localhost:8787/demo/status?session_id={CHECKOUT_SESSION_ID}");
  });

  it("uses PUBLIC_BASE_URL for the return URLs when it's set", async () => {
    on();
    vi.stubEnv("PUBLIC_BASE_URL", "https://sync.example.com/");
    await mirror(priceObject, price());
    server.use(stripeRoute("post", "/v1/checkout/sessions", { id: "cs_test1", object: "checkout.session", url: "https://checkout.stripe.com/x" }));
    await checkout("price_test1");
    expect(new URLSearchParams(calls[0]!.body).get("cancel_url")).toBe("https://sync.example.com/");
  });
});

describe("GET /demo/status.json", () => {
  it("shows the session's customer, subscription and items as Neon has them", async () => {
    on();
    await mirror(customerObject, customer());
    await mirror(subscriptionObject, subscription());
    server.use(stripeRoute("get", "/v1/checkout/sessions/:id", { id: "cs_test1", object: "checkout.session", customer: "cus_test1", subscription: "sub_test1" }));
    const res = await app.request("/demo/status.json?session_id=cs_test1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { customer: { id: string }; subscription: { status: string }; items: { id: string }[] };
    expect(body.customer.id).toBe("cus_test1");
    expect(body.subscription.status).toBe("active");
    expect(body.items.map((i) => i.id)).toEqual(["si_test1"]);
  });

  it("shows nulls until the webhooks have arrived", async () => {
    on();
    server.use(stripeRoute("get", "/v1/checkout/sessions/:id", { id: "cs_test1", object: "checkout.session", customer: "cus_test1", subscription: "sub_test1" }));
    expect(await (await app.request("/demo/status.json?session_id=cs_test1")).json()).toEqual({ customer: null, subscription: null, items: [] });
  });

  it("is 400 without a session_id and 404 for a session Stripe doesn't have", async () => {
    on();
    expect((await app.request("/demo/status.json")).status).toBe(400);
    server.use(stripeRoute("get", "/v1/checkout/sessions/:id", stripeError(404, "invalid_request_error", "resource_missing")));
    expect((await app.request("/demo/status.json?session_id=cs_nope")).status).toBe(404);
  });
});

describe("formatAmount", () => {
  it("formats minor units in the price's currency", () => {
    expect(formatAmount(900, "usd")).toBe("$9.00");
    expect(formatAmount(1500, "eur")).toBe("€15.00");
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/routes/demo.test.ts`
Expected: FAIL: cannot find `../../src/routes/demo.ts`.

- [ ] **Step 3: Write the demo and mount it**

`src/routes/demo.ts`:

```ts
import { and, asc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import { db } from "../db/client.ts";
import { customers, prices, products, subscriptionItems, subscriptions } from "../db/stripe-schema.ts";
import { config, demoEnabled } from "../lib/config.ts";
import { isResourceMissing } from "../sync/errors.ts";
import { idOf } from "../sync/objects/shared.ts";
import { stripe } from "../sync/stripe.ts";

// Spec §7. Each handler checks demoEnabled() itself: this sub-app is mounted at "/", so a middleware here would run
// in front of the webhook and the jobs too.
export const demo = new Hono();

const STYLE = `body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5}
.plan{display:flex;justify-content:space-between;align-items:center;border:1px solid #ccc;border-radius:8px;padding:1rem;margin:.5rem 0}
pre{background:#f5f5f5;padding:1rem;border-radius:8px;overflow:auto}`;

// Polls status.json once a second until the subscription and its items are in Neon (or two minutes pass).
// It writes with textContent, so nothing from the response is parsed as HTML.
const POLL = `const id = new URLSearchParams(location.search).get("session_id");
const out = document.getElementById("rows");
let tries = 0;
async function poll() {
  const res = await fetch("/demo/status.json?session_id=" + encodeURIComponent(id ?? ""));
  const data = await res.json();
  out.textContent = JSON.stringify(data, null, 2);
  if (!(data.subscription && data.items && data.items.length) && ++tries < 120) setTimeout(poll, 1000);
}
poll();`;

function page(title: string, body: unknown) {
  return html`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${raw(STYLE)}</style></head>
<body><main>${body}</main></body>
</html>`;
}

export function formatAmount(unitAmount: number | null, currency: string): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format((unitAmount ?? 0) / 100);
}

demo.get("/", async (c) => {
  if (!demoEnabled()) return c.notFound();
  const plans = await db()
    .select({ id: prices.id, name: products.name, unitAmount: prices.unitAmount, currency: prices.currency, interval: prices.recurringInterval })
    .from(prices)
    .innerJoin(products, eq(products.id, prices.product))
    .where(and(eq(prices.active, true), eq(prices.type, "recurring"), isNull(prices.deletedAt), eq(products.active, true), isNull(products.deletedAt)))
    .orderBy(asc(prices.unitAmount));
  return c.html(
    page(
      "Stripe → Neon sync",
      html`<h1>Stripe → Neon sync</h1>
<p>These plans are read from <code>stripe.prices</code> in Neon, not from Stripe. Subscribe with the test card
4242 4242 4242 4242, any future date and any CVC, then watch the rows arrive.</p>
${plans.length === 0 ? html`<p>No plans yet. Run <code>npm run seed</code>, or <code>npm run backfill</code> if the account already has prices.</p>` : ""}
${plans.map(
  (p) => html`<form class="plan" method="post" action="/demo/checkout">
<span><strong>${p.name}</strong> ${formatAmount(p.unitAmount, p.currency)} / ${p.interval}</span>
<input type="hidden" name="price" value="${p.id}"><button>Subscribe</button>
</form>`,
)}`,
    ),
  );
});

demo.post("/demo/checkout", async (c) => {
  if (!demoEnabled()) return c.notFound();
  const form = await c.req.parseBody();
  const priceId = typeof form.price === "string" ? form.price : "";
  // Only a price the page shows, so the form can't be pointed at any price in the account.
  const [known] = await db()
    .select({ id: prices.id })
    .from(prices)
    .where(and(eq(prices.id, priceId), eq(prices.active, true), isNull(prices.deletedAt)));
  if (!known) return c.text("unknown price", 400);
  const base = config().publicBaseUrl ?? new URL(c.req.url).origin;
  const session = await stripe().checkout.sessions.create({
    mode: "subscription",
    line_items: [{ price: known.id, quantity: 1 }],
    success_url: `${base}/demo/status?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/`,
  });
  if (!session.url) throw new Error(`checkout session ${session.id} has no url`);
  return c.redirect(session.url, 303);
});

demo.get("/demo/status", (c) => {
  if (!demoEnabled()) return c.notFound();
  return c.html(
    page(
      "Rows in Neon",
      html`<h1>Rows in Neon</h1>
<p>Stripe's webhooks are arriving and the worker is reading each object from Stripe. These rows come from the
<code>stripe</code> schema, refreshed every second.</p>
<pre id="rows">waiting…</pre>
<p><a href="/">Back to the plans</a></p>
<script>${raw(POLL)}</script>`,
    ),
  );
});

demo.get("/demo/status.json", async (c) => {
  if (!demoEnabled()) return c.notFound();
  const sessionId = c.req.query("session_id");
  if (!sessionId) return c.json({ error: "session_id is required" }, 400);
  const session = await stripe()
    .checkout.sessions.retrieve(sessionId)
    .catch((err: unknown) => {
      if (isResourceMissing(err)) return null;
      throw err;
    });
  if (!session) return c.json({ error: "no such checkout session" }, 404);
  const customerId = session.customer ? idOf(session.customer) : null;
  const subscriptionId = session.subscription ? idOf(session.subscription) : null;
  const [customer] = customerId
    ? await db()
        .select({ id: customers.id, email: customers.email, syncedAt: customers.syncedAt, lastEventId: customers.lastEventId })
        .from(customers)
        .where(eq(customers.id, customerId))
    : [];
  const [subscription] = subscriptionId
    ? await db()
        .select({ id: subscriptions.id, status: subscriptions.status, syncedAt: subscriptions.syncedAt, lastEventId: subscriptions.lastEventId })
        .from(subscriptions)
        .where(eq(subscriptions.id, subscriptionId))
    : [];
  const items = subscriptionId
    ? await db()
        .select({ id: subscriptionItems.id, price: subscriptionItems.price, currentPeriodEnd: subscriptionItems.currentPeriodEnd, syncedAt: subscriptionItems.syncedAt })
        .from(subscriptionItems)
        .where(and(eq(subscriptionItems.subscription, subscriptionId), isNull(subscriptionItems.deletedAt)))
        .orderBy(asc(subscriptionItems.id))
    : [];
  return c.json({ customer: customer ?? null, subscription: subscription ?? null, items });
});
```

In `src/index.ts`, add `import { demo } from "./routes/demo.ts";` and, after the jobs line:

```ts
// Last: its routes answer 404 unless the demo is on (spec §7).
app.route("/", demo);
```

- [ ] **Step 4: Run the tests**

Run: `npm test && npm run typecheck`
Expected: PASS. If `formatAmount(1500, "eur")` yields `€15.00` with a different space character on your Node's ICU,
compare with `.replace(/\s/g, " ")` rather than weakening the assertion.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat: the test-mode demo page: plans from Neon, Checkout, rows arriving

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 12: Neon config, the seed, and the local dev loop

**Files:**
- Create: `neon.ts`, `scripts/seed.ts`, `scripts/event-types.ts`, `scripts/dev.sh`, `.env.example`
- Test: `test/neon-config.test.ts`, `test/scripts/seed.test.ts`

**Interfaces:**
- Consumes: `REQUIRED_ENV`, `config()`, `stripe()`, `handledEventTypes()`.
- Produces: `neon.ts` default export (function `app`, triggers `sweep` and `reconcile`); `seed(): Promise<string[]>` (IDs of prices created) and `PLANS`; `npm run dev`, `npm run seed`.

- [ ] **Step 1: Write the failing tests**

`test/neon-config.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";
import { REQUIRED_ENV } from "../src/lib/config.ts";

// neon.ts reads process.env when it's evaluated, so each case sets the environment and imports it fresh.
async function loadConfig() {
  vi.resetModules();
  return (await import("../neon.ts")).default;
}

const STORED = [...REQUIRED_ENV, "PUBLIC_BASE_URL", "DEMO"];

function clearDeployEnv() {
  for (const key of [...STORED, "LOG_LEVEL", "TRIGGERS"]) vi.stubEnv(key, undefined);
}

describe("neon.ts", () => {
  it("a deploy without secrets in its environment leaves the stored ones as they are", async () => {
    clearDeployEnv();
    const env = (await loadConfig()).functions!.app!.env as Record<string, unknown>;
    for (const key of STORED) expect(env[key], key).toEqual({ value: undefined, required: false, onUndefined: "skip" });
    expect(env.LOG_LEVEL).toBe("info");
    expect(Object.keys(env).sort()).toEqual([...STORED, "LOG_LEVEL"].sort());
  });

  it("passes a value through when the deploy has one", async () => {
    clearDeployEnv();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_from_deploy");
    const env = (await loadConfig()).functions!.app!.env as Record<string, { value?: string }>;
    expect(env.STRIPE_SECRET_KEY!.value).toBe("sk_test_from_deploy");
  });

  it("declares the sweep and reconcile triggers, on by default", async () => {
    clearDeployEnv();
    const { triggers } = await loadConfig();
    expect(triggers).toMatchObject({
      sweep: { type: "schedule", function: "app", cron: "*/5 * * * *", functionPath: "/jobs/sweep", enabled: true },
      reconcile: { type: "schedule", function: "app", cron: "0 3 * * *", functionPath: "/jobs/reconcile", enabled: true },
    });
  });

  it("TRIGGERS=off turns both off", async () => {
    clearDeployEnv();
    vi.stubEnv("TRIGGERS", "off");
    const { triggers } = await loadConfig();
    expect(triggers!.sweep!.enabled).toBe(false);
    expect(triggers!.reconcile!.enabled).toBe(false);
  });
});
```

`test/scripts/seed.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";
import { PLANS, seed } from "../../scripts/seed.ts";
import { list, price } from "../fixtures.ts";
import { calls, server, stripeRoute } from "../msw.ts";

describe("seed", () => {
  it("creates only the plans whose lookup key isn't in the account yet", async () => {
    let n = 0;
    server.use(
      stripeRoute("get", "/v1/prices", list([price({ lookup_key: PLANS[0]!.lookupKey })])),
      stripeRoute("post", "/v1/products", { id: "prod_new", object: "product" }),
      stripeRoute("post", "/v1/prices", () => ({ id: `price_new_${++n}`, object: "price" })),
    );
    expect(await seed()).toEqual(["price_new_1"]);
    const productForm = new URLSearchParams(calls.find((c) => c.method === "POST" && c.path === "/v1/products")!.body);
    expect(productForm.get("name")).toBe(PLANS[1]!.name);
    expect(productForm.get("metadata[template]")).toBe("stripe-neon-sync");
    const priceForm = new URLSearchParams(calls.find((c) => c.method === "POST" && c.path === "/v1/prices")!.body);
    expect(priceForm.get("lookup_key")).toBe(PLANS[1]!.lookupKey);
    expect(priceForm.get("recurring[interval]")).toBe("month");
  });

  it("refuses a live key before calling Stripe", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_dummy");
    await expect(seed()).rejects.toThrow(/test-mode/);
    expect(calls).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run test/neon-config.test.ts test/scripts/seed.test.ts`
Expected: FAIL: cannot find `../neon.ts`.

- [ ] **Step 3: Write `neon.ts`, the seed and the event-types script**

`neon.ts`:

```ts
import { defineConfig } from "@neon/config/v1";
import { REQUIRED_ENV } from "./src/lib/config.ts";

// Secrets live on the function, never in CI. Each is declared with onUndefined: "skip":
//   - a deploy without the value (a CI deploy) leaves the stored one as it is;
//   - a deploy with --env <file> sets it.
// DATABASE_URL isn't declared: Neon injects the branch's own.
const stored = (value: string | undefined) => ({ value, required: false, onUndefined: "skip" }) as const;

// Spec §3.2. TRIGGERS=off (a dev deploy) turns both off; every deploy enforces the state.
const triggersOn = process.env.TRIGGERS !== "off";

export default defineConfig({
  functions: {
    app: {
      name: "Stripe → Neon sync",
      source: "./src/index.ts",
      env: {
        ...Object.fromEntries([...REQUIRED_ENV, "PUBLIC_BASE_URL", "DEMO"].map((key) => [key, stored(process.env[key])])),
        LOG_LEVEL: process.env.LOG_LEVEL || "info",
      },
      dev: { port: 8787 },
    },
  },
  triggers: {
    sweep: { type: "schedule", function: "app", cron: "*/5 * * * *", functionPath: "/jobs/sweep", enabled: triggersOn },
    reconcile: { type: "schedule", function: "app", cron: "0 3 * * *", functionPath: "/jobs/reconcile", enabled: triggersOn },
  },
});
```

`scripts/seed.ts`:

```ts
// npm run seed: two monthly plans in the Stripe test-mode account, found again by lookup key, so a rerun creates
// nothing. Their product.created and price.created webhooks are what bring them into Neon.
import { config } from "../src/lib/config.ts";
import { stripe } from "../src/sync/stripe.ts";

export const PLANS = [
  { name: "Starter", lookupKey: "starter_monthly", unitAmount: 500 },
  { name: "Pro", lookupKey: "pro_monthly", unitAmount: 1500 },
] as const;

const TAG = "stripe-neon-sync";

export async function seed(): Promise<string[]> {
  if (!config().stripeSecretKey.startsWith("sk_test_")) throw new Error("seed only runs with a test-mode key (sk_test_…)");
  const s = stripe();
  const existing = await s.prices.list({ lookup_keys: PLANS.map((p) => p.lookupKey), limit: 100 });
  const have = new Set(existing.data.map((p) => p.lookup_key));
  const created: string[] = [];
  for (const plan of PLANS) {
    if (have.has(plan.lookupKey)) continue;
    const product = await s.products.create({ name: plan.name, metadata: { template: TAG } });
    const price = await s.prices.create({
      product: product.id,
      currency: "usd",
      unit_amount: plan.unitAmount,
      recurring: { interval: "month" },
      lookup_key: plan.lookupKey,
      metadata: { template: TAG },
    });
    created.push(price.id);
  }
  return created;
}

if (import.meta.main) {
  const created = await seed();
  console.log(created.length ? `created ${created.join(", ")}` : "the plans already exist");
}
```

`scripts/event-types.ts`:

```ts
// Prints the event types the sync handles, comma-separated: for `stripe listen --events` and the Dashboard.
import { handledEventTypes } from "../src/sync/objects/index.ts";

if (import.meta.main) console.log(handledEventTypes().join(","));
```

- [ ] **Step 4: Run the tests**

Run: `npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Write `scripts/dev.sh` and `.env.example`**

`scripts/dev.sh` (then `chmod +x scripts/dev.sh`):

```bash
#!/usr/bin/env bash
# npm run dev: the function on localhost:8787 against the linked Neon branch, with Stripe test-mode webhooks
# forwarded to it by the Stripe CLI. The CLI's signing secret goes straight into .env.local; it is never printed.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f .env.local ]] || { echo "Create .env.local first: cp .env.example .env.local (see README)." >&2; exit 1; }
command -v stripe > /dev/null || { echo "Install the Stripe CLI: https://docs.stripe.com/stripe-cli" >&2; exit 1; }
command -v neon > /dev/null || { echo "Install the Neon CLI: npm install -g neon" >&2; exit 1; }

secret=$(stripe listen --print-secret)
kept=$(mktemp)
grep -v '^STRIPE_WEBHOOK_SECRET=' .env.local > "$kept" || true
{ cat "$kept"; printf 'STRIPE_WEBHOOK_SECRET=%s\n' "$secret"; } > .env.local
rm -f "$kept"

stripe listen --events "$(node scripts/event-types.ts)" --forward-to localhost:8787/stripe/webhook &
listener=$!
trap 'kill "$listener" 2> /dev/null || true' EXIT

# neon dev loads .env.local and injects the linked branch's DATABASE_URL.
neon dev
```

`.env.example`:

```sh
# Copy to .env.local, chmod 600, fill in. Never commit .env.local.
# A test-mode secret key: Stripe Dashboard → Developers → API keys.
STRIPE_SECRET_KEY=
# npm run dev writes this from `stripe listen`. For a deployed function: the webhook endpoint's signing secret.
STRIPE_WEBHOOK_SECRET=
# The demo page (only ever with a sk_test_ key).
DEMO=on
# Optional: the function's public origin, for the demo's Checkout return URLs.
PUBLIC_BASE_URL=
# scripts/neon-env.sh dev writes these (for npm run seed, backfill and db:migrate:dev).
DATABASE_URL=
DATABASE_URL_UNPOOLED=
```

- [ ] **Step 6: Owner step: try the local loop end to end**

The owner adds a test-mode `STRIPE_SECRET_KEY` to `.env.local` in their own editor, then runs:

```sh
npm run seed
npm run dev
```

In another terminal: `stripe trigger customer.subscription.created`. Expected: the `neon dev` output shows
`POST /stripe/webhook 200` lines; `psql "$DATABASE_URL" -c 'select id, status, synced_at from stripe.subscriptions'`
(with `.env.local` sourced) shows the subscription; http://localhost:8787 lists Starter and Pro, and a test checkout
ends on the status page showing the rows. Note anything that didn't work; fix it before committing.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat: neon.ts with sweep and reconcile triggers, seed, and the local dev loop

Co-authored-by: Isaac <no-reply@databricks.com>"
```

---

### Task 13: CI, README, and the spec's final shape

**Files:**
- Create: `.github/workflows/ci.yml`, `README.md`
- Modify: `docs/superpowers/specs/2026-12-02-stripe-neon-sync-design.md` (only if implementation changed something;
  the plan's deviations are already applied)

**Interfaces:**
- Consumes: everything above.
- Produces: CI on push and pull request; the README a newcomer follows.

- [ ] **Step 1: Write the workflow**

`.github/workflows/ci.yml`:

```yaml
name: CI
# Typecheck, then the tests against an expiring child of the Neon branch `test`, which the workflow migrates first.
# Needs the repository secret NEON_API_KEY and the variable NEON_PROJECT_ID.
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    # The Free plan caps a project at 10 branches: one test branch at a time, and expires_at cleans up after a crash.
    concurrency:
      group: neon-ci-branch
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npm run typecheck
      - run: npm install -g neon@9.6.0
      - name: An hour's life for the test branch
        run: echo "EXPIRES_AT=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_ENV"
      - id: branch
        uses: neondatabase/create-branch-action@v6
        with:
          project_id: ${{ vars.NEON_PROJECT_ID }}
          api_key: ${{ secrets.NEON_API_KEY }}
          parent_branch: test
          branch_name: ci-run-${{ github.run_id }}-${{ github.run_attempt }}
          expires_at: ${{ env.EXPIRES_AT }}
          ssl: verify-full
      - name: Migrate the test branch, then run the tests
        # The action's URL outputs aren't masked, so the URLs are fetched and masked inside the step.
        env:
          NEON_API_KEY: ${{ secrets.NEON_API_KEY }}
          NEON_PROJECT_ID: ${{ vars.NEON_PROJECT_ID }}
          BRANCH_ID: ${{ steps.branch.outputs.branch_id }}
        run: |
          DATABASE_URL_UNPOOLED=$(neon connection-string "$BRANCH_ID" --project-id "$NEON_PROJECT_ID")
          DATABASE_URL=$(neon connection-string "$BRANCH_ID" --project-id "$NEON_PROJECT_ID" --pooled)
          password=$(node -e 'console.log(decodeURIComponent(new URL(process.argv[1]).password))' "$DATABASE_URL_UNPOOLED")
          echo "::add-mask::$password"
          echo "::add-mask::$DATABASE_URL_UNPOOLED"
          echo "::add-mask::$DATABASE_URL"
          host=$(node -e 'console.log(new URL(process.argv[1]).hostname)' "$DATABASE_URL_UNPOOLED")
          export DATABASE_URL DATABASE_URL_UNPOOLED TEST_DB_ENDPOINT_ID="${host%%.*}"
          npm run db:migrate
          npm test
      - name: Delete the test branch
        if: always() && steps.branch.outputs.branch_id != ''
        env:
          NEON_API_KEY: ${{ secrets.NEON_API_KEY }}
          NEON_PROJECT_ID: ${{ vars.NEON_PROJECT_ID }}
          BRANCH_ID: ${{ steps.branch.outputs.branch_id }}
        run: neon branches delete "$BRANCH_ID" --project-id "$NEON_PROJECT_ID"
```

Validate the YAML locally: `npx --yes yaml@2 valid < .github/workflows/ci.yml`
Expected: no output (valid). The workflow itself first runs when the repo is pushed, which waits for the
owner's decision on where it lives.

- [ ] **Step 2: Write the README**

`README.md`:

````markdown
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
neon link --project-name stripe-neon-sync --region-id aws-us-east-2
neon branches create --name test
neon branches create --name dev
neon link --branch dev
scripts/neon-env.sh test         # .env.test, for npm test
cp .env.example .env.local && chmod 600 .env.local
scripts/neon-env.sh dev          # adds the dev branch's DATABASE_URL to .env.local
```

Put a test-mode secret key (`sk_test_…`) in `.env.local` as `STRIPE_SECRET_KEY`, then:

```sh
npm run db:migrate:dev   # create the stripe schema on dev
npm run seed             # two test-mode plans
npm run dev              # the function on :8787, with `stripe listen` forwarding webhooks
```

Open http://localhost:8787, subscribe with card `4242 4242 4242 4242`, and watch the customer, subscription and items
appear. Or, in another terminal: `stripe trigger customer.subscription.created`.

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

To bring the sync into an existing Neon Function app, copy `src/sync/`, `src/db/stripe-schema.ts`,
`src/background.ts`, `src/lib/` and `drizzle/`; mount `webhook` and `jobs` from `src/routes/`; add the two triggers
from `neon.ts`. Your app's own tables stay in `public`.

## Add an object type

Invoices, say:

1. A table in `src/db/stripe-schema.ts` with typed columns and `...mirrored()`; `npm run db:generate`.
2. `src/sync/objects/invoices.ts`: a `SyncedObject<Stripe.Invoice>` with its `eventTypes`, `fetch`, `listPages`,
   `upsert` and `markDeleted` (copy `prices.ts`).
3. Add it to `registry` in `src/sync/objects/index.ts`.
4. Add its event types to your Stripe webhook endpoint (`node scripts/event-types.ts` prints the list).

## Deploy

```sh
DATABASE_URL_UNPOOLED=$(neon connection-string main) node scripts/migrate.ts --any-branch
cp .env.example .env.deploy-main && chmod 600 .env.deploy-main   # live keys; DEMO left empty
neon deploy --config neon.ts --branch main --env .env.deploy-main --no-env-pull -y
neon functions get app --branch main     # the invocation URL
```

In the Stripe Dashboard (Developers → Webhooks), add an endpoint at `<invocation URL>/stripe/webhook` with the
events `node scripts/event-types.ts` prints and API version `2026-11-18.endive`. Put its signing secret in
`.env.deploy-main` as `STRIPE_WEBHOOK_SECRET` and deploy again. Then mirror what's already there:

```sh
DATABASE_URL=$(neon connection-string main --pooled) STRIPE_SECRET_KEY=… node scripts/backfill.ts
```

A deploy to another branch with `TRIGGERS=off` turns the sweep and reconcile off there.

## Test

```sh
npm run db:migrate   # the test branch: once, and after each new migration
npm test             # Vitest against the `test` branch; Stripe is mocked with msw
npm run typecheck
```

CI does the same against an expiring child of `test`, given the secret `NEON_API_KEY` and the variable
`NEON_PROJECT_ID`.

## Costs and limits

- One Stripe API read per event (more for a subscription with over 100 items). Stripe's default live-mode limit is
  100 read requests a second, far above what webhooks generate for most accounts.
- A worker holds a database connection while it waits for Stripe; the pool has 5 per isolate.
- The Events API keeps 30 days of events, so reconcile can repair a gap of up to 30 days; beyond that, run the backfill.
- `stripe` is pinned at 23.2.0 with API version `2026-11-18.endive`. Upgrade both together, and the webhook
  endpoint's version with them.

## License

MIT
````

- [ ] **Step 3: Check the spec still matches the code**

Read the spec once against the code. The plan already changed it in these places: `src/sync/objects/` is a folder
with `listPages()` and `upsert()` returning a boolean; subscription items leaving a subscription are soft-deleted;
the reconcile cursor is the run's start time; the demo uses `hono/html`, not JSX; the Neon branches are `test` and
`dev`. Edit the spec only for further drift found during implementation, and list each change in the commit message.

- [ ] **Step 4: Run everything**

Run: `npm test && npm run typecheck && npx drizzle-kit check`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "docs: README, CI workflow

Co-authored-by: Isaac <no-reply@databricks.com>"
```
