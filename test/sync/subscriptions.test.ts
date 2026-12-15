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

  it("pages through subscription items until there are none left", async () => {
    server.use(
      stripeRoute("get", "/v1/subscriptions/:id", subscription({}, [si("si_a")], true)),
      stripeRoute("get", "/v1/subscription_items", (request) =>
        new URL(request.url).searchParams.get("starting_after") === "si_b" ? list([si("si_c")]) : list([si("si_a"), si("si_b")], true),
      ),
    );
    const fetched = (await subscriptionObject.fetch("sub_test1")) as Stripe.Subscription;
    expect(fetched.items.data.map((i) => i.id)).toEqual(["si_a", "si_b", "si_c"]);
    const itemCalls = calls.filter((c) => c.path === "/v1/subscription_items");
    expect(itemCalls).toHaveLength(2);
    expect(itemCalls[1]!.query.get("starting_after")).toBe("si_b");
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
