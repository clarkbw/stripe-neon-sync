import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../src/db/client.ts";
import { customers, syncEvents } from "../../../src/sync/schema.ts";
import { app } from "../../../src/index.ts";
import { settle } from "../../background.ts";
import { resetDb } from "../../db.ts";
import { customer, event, signedWebhook, thinEvent } from "../../fixtures.ts";
import { calls, server, stripeRoute } from "../../msw.ts";
import { failPoolCheckouts } from "../../pool.ts";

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

  it("answers 500 when STRIPE_WEBHOOK_SECRET isn't set, so Stripe keeps the event until it is", async () => {
    const body = payload();
    const signature = await signedWebhook(body);
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    expect((await post(body, signature)).status).toBe(500);
    expect(await eventCount()).toBe(0);
  });
});

describe("POST /stripe/webhook with thin events", () => {
  it("syncs a thin v1 event from its related object", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer({ email: "thin@example.com" })));
    const body = JSON.stringify(thinEvent("v1.customer.updated", "cus_test1"));
    const res = await post(body, await signedWebhook(body));
    expect(res.status).toBe(200);
    await settle();
    const [row] = await db().select().from(customers);
    expect(row).toMatchObject({ id: "cus_test1", email: "thin@example.com", lastEventId: "evt_thin1" });
    const [ev] = await db().select().from(syncEvents);
    expect(ev).toMatchObject({ id: "evt_thin1", type: "customer.updated", objectType: "customer", status: "done" });
    expect(ev!.created).toEqual(new Date("2026-12-03T12:00:00.000Z"));
  });

  it("rejects a thin event with a bad signature", async () => {
    const body = JSON.stringify(thinEvent("v1.customer.updated", "cus_test1"));
    expect((await post(body, await signedWebhook(body, { secret: "whsec_someone_else" }))).status).toBe(400);
    expect(await eventCount()).toBe(0);
  });

  it("answers 200 to a thin event it doesn't sync, and stores nothing", async () => {
    const body = JSON.stringify(thinEvent("v2.core.account.updated", "acct_1"));
    expect((await post(body, await signedWebhook(body))).status).toBe(200);
    expect(await eventCount()).toBe(0);
  });
});

describe("POST /stripe/webhook under a burst", () => {
  it("runs at most 3 syncs at once, so a new webhook still gets a connection and answers quickly", async () => {
    let inFlight = 0;
    let peak = 0;
    server.use(
      stripeRoute("get", "/v1/customers/:id", async (request) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        inFlight--;
        return customer({ id: new URL(request.url).pathname.split("/").pop()! });
      }),
    );
    for (let i = 0; i < 10; i++) {
      const body = payload(event("customer.updated", { id: `cus_${i}`, object: "customer" }, { id: `evt_burst_${i}` }));
      expect((await post(body, await signedWebhook(body))).status).toBe(200);
    }
    // Ten syncs are now waiting on a slow Stripe. One more webhook arrives.
    const late = payload(event("customer.updated", { id: "cus_late", object: "customer" }, { id: "evt_late" }));
    const signature = await signedWebhook(late);
    const started = Date.now();
    expect((await post(late, signature)).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1000);
    await settle();
    expect(peak).toBeLessThanOrEqual(3);
    expect(await eventCount()).toBe(11);
    expect(await db().select().from(customers)).toHaveLength(11);
  }, 30_000);
});
