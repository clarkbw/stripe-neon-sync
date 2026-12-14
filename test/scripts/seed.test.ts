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

  it("runs without a webhook secret, as the quickstart's .env.local has none yet", async () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    server.use(stripeRoute("get", "/v1/prices", list([price({ lookup_key: PLANS[0]!.lookupKey }), price({ lookup_key: PLANS[1]!.lookupKey })])));
    expect(await seed()).toEqual([]);
  });

  it("runs with a restricted test-mode key", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "rk_test_dummy");
    server.use(stripeRoute("get", "/v1/prices", list([price({ lookup_key: PLANS[0]!.lookupKey }), price({ lookup_key: PLANS[1]!.lookupKey })])));
    expect(await seed()).toEqual([]);
  });

  it.each(["sk_live_dummy", "rk_live_dummy"])("refuses a live key (%s) before calling Stripe", async (key) => {
    vi.stubEnv("STRIPE_SECRET_KEY", key);
    await expect(seed()).rejects.toThrow(/test-mode/);
    expect(calls).toHaveLength(0);
  });
});
