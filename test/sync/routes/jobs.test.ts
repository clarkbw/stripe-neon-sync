import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../../src/db/client.ts";
import { syncEvents } from "../../../src/sync/schema.ts";
import { recordEvent } from "../../../src/sync/outbox.ts";
import { readCursor } from "../../../src/sync/reconcile.ts";
import { resetDb } from "../../db.ts";
import { customer, list, T0 } from "../../fixtures.ts";
import { server, stripeError, stripeRoute } from "../../msw.ts";
import { delivery, trigger } from "../../triggers.ts";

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
