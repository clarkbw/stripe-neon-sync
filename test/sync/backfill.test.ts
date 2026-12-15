import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, getPool } from "../../src/db/client.ts";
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

  it("stamps each page with the database's clock, not the app's", async () => {
    stripeHas();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 86_400_000 });
    try {
      await backfill();
    } finally {
      vi.useRealTimers();
    }
    const { rows } = await getPool().query<{ now: Date }>("select now()");
    const [row] = await db().select().from(customers).where(eq(customers.id, "cus_a"));
    expect(Math.abs(row!.syncedAt.getTime() - rows[0]!.now.getTime())).toBeLessThan(60_000);
  });
});
