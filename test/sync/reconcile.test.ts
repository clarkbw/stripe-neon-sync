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

  it("a listing that fails on a later page records the earlier pages and leaves the cursor alone", async () => {
    server.use(
      stripeRoute("get", "/v1/events", (request) =>
        new URL(request.url).searchParams.has("starting_after")
          ? stripeError(500, "api_error")
          : list([event("customer.updated", cus, { id: "evt_page1", created: NOW_S - 600 })], true),
      ),
    );
    await expect(reconcile({ now: NOW })).rejects.toThrow();
    expect(await eventRow("evt_page1")).toMatchObject({ source: "reconcile", status: "pending" });
    expect(await readCursor()).toBeNull();
    expect(calls.filter((c) => c.path === "/v1/events")).toHaveLength(2);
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
