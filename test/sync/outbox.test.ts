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
