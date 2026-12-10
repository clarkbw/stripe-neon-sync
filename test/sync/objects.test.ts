import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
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

  it("warns when Stripe has no such object, since a key for another account looks exactly like this", async () => {
    vi.stubEnv("LOG_LEVEL", "warn");
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      server.use(stripeRoute("get", "/v1/products/:id", stripeError(404, "invalid_request_error", "resource_missing")));
      await productObject.fetch("prod_test1");
    } finally {
      spy.mockRestore();
    }
    const warning = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.level === "warn");
    expect(warning).toMatchObject({ id: "prod_test1" });
    expect(String(warning!.msg)).toMatch(/STRIPE_SECRET_KEY/);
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
