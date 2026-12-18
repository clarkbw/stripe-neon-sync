import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../src/index.ts";
import { customerObject } from "../../src/sync/objects/customers.ts";
import { priceObject } from "../../src/sync/objects/prices.ts";
import { productObject } from "../../src/sync/objects/products.ts";
import { subscriptionObject } from "../../src/sync/objects/subscriptions.ts";
import { demo, formatAmount } from "../../src/routes/demo.ts";
import { jobs } from "../../src/sync/routes/jobs.ts";
import { webhook } from "../../src/sync/routes/webhook.ts";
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

  it.each(ROUTES.flatMap(([path, init]) => ["sk_live_dummy", "rk_live_dummy"].map((key) => [path, init, key] as const)))("%s is 404 with a live key (%s), even with DEMO=on", async (path, init, key) => {
    vi.stubEnv("DEMO", "on");
    vi.stubEnv("STRIPE_SECRET_KEY", key);
    expect((await app.request(path, init)).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("a disabled demo leaves the webhook and jobs alone, even when it's mounted first", async () => {
    // index.ts mounts the demo last; mounting it first is what would expose a catch-all middleware in it.
    const demoFirst = new Hono().route("/", demo).route("/stripe", webhook).route("/jobs", jobs);
    expect((await demoFirst.request("/stripe/webhook", { method: "POST", body: "{}" })).status).toBe(400);
    expect((await demoFirst.request("/jobs/sweep", { method: "POST" })).status).toBe(401);
    expect((await app.request("/stripe/webhook", { method: "POST", body: "{}" })).status).toBe(400);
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

  it("opens with a restricted test-mode key", async () => {
    vi.stubEnv("DEMO", "on");
    vi.stubEnv("STRIPE_SECRET_KEY", "rk_test_dummy");
    expect((await app.request("/")).status).toBe(200);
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

  it("refuses a one-time price, which the page doesn't offer", async () => {
    on();
    await mirror(productObject, product());
    await mirror(priceObject, price({ id: "price_once", type: "one_time", recurring: null }));
    expect((await checkout("price_once")).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("refuses a price whose product is archived", async () => {
    on();
    await mirror(productObject, product({ active: false }));
    await mirror(priceObject, price());
    expect((await checkout("price_test1")).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("creates a subscription Checkout Session and redirects to it", async () => {
    on();
    await mirror(productObject, product());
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
    await mirror(productObject, product());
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

  it("knows a zero-decimal currency's minor unit is the whole unit", () => {
    expect(formatAmount(500, "jpy")).toBe("¥500");
    expect(formatAmount(12000, "krw")).toBe("₩12,000");
  });
});
