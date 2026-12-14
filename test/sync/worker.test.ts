import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, getPool } from "../../src/db/client.ts";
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

describe("synced_at", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("comes from the database's clock, not the app's", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer()));
    await record();
    // An isolate whose clock runs a day fast.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 86_400_000 });
    await processEvent("evt_1");
    vi.useRealTimers();
    const { rows } = await getPool().query<{ now: Date }>("select now()");
    const skew = Math.abs((await customerRow())!.syncedAt.getTime() - rows[0]!.now.getTime());
    expect(skew).toBeLessThan(60_000);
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

  it("claims nothing once its time budget is spent, so waiting events lose no attempt", async () => {
    await record("evt_a");
    await record("evt_b");
    expect(await sweepDue({ budgetMs: -1 })).toEqual({ claimed: 0, processed: 0 });
    for (const id of ["evt_a", "evt_b"]) expect(await eventRow(id)).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("claims one event at a time, up to its limit; the rest stay queued untouched", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer()));
    for (const id of ["evt_a", "evt_b", "evt_c"]) await record(id);
    expect(await sweepDue({ limit: 2 })).toEqual({ claimed: 2, processed: 2 });
    const rows = await db().select().from(syncEvents);
    expect(rows.filter((r) => r.status === "done")).toHaveLength(2);
    expect(rows.filter((r) => r.status === "pending" && r.attempts === 0)).toHaveLength(1);
  });
});
