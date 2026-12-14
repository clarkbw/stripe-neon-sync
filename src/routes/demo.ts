import { and, asc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import { db } from "../db/client.ts";
import { customers, prices, products, subscriptionItems, subscriptions } from "../db/stripe-schema.ts";
import { config, demoEnabled } from "../lib/config.ts";
import { isResourceMissing } from "../sync/errors.ts";
import { idOf } from "../sync/objects/shared.ts";
import { stripe } from "../sync/stripe.ts";

// Spec §7. Each handler checks demoEnabled() itself: this sub-app is mounted at "/", so a middleware here would run
// in front of the webhook and the jobs too.
export const demo = new Hono();

const STYLE = `body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5}
.plan{display:flex;justify-content:space-between;align-items:center;border:1px solid #ccc;border-radius:8px;padding:1rem;margin:.5rem 0}
pre{background:#f5f5f5;padding:1rem;border-radius:8px;overflow:auto}`;

// Polls status.json once a second until the subscription and its items are in Neon (or two minutes pass).
// It writes with textContent, so nothing from the response is parsed as HTML.
const POLL = `const id = new URLSearchParams(location.search).get("session_id");
const out = document.getElementById("rows");
let tries = 0;
async function poll() {
  const res = await fetch("/demo/status.json?session_id=" + encodeURIComponent(id ?? ""));
  const data = await res.json();
  out.textContent = JSON.stringify(data, null, 2);
  if (!(data.subscription && data.items && data.items.length) && ++tries < 120) setTimeout(poll, 1000);
}
poll();`;

function page(title: string, body: unknown) {
  return html`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${raw(STYLE)}</style></head>
<body><main>${body}</main></body>
</html>`;
}

// Stripe amounts are in the currency's minor unit: cents for USD, whole yen for JPY. Intl knows how many decimals
// each currency has.
export function formatAmount(unitAmount: number | null, currency: string): string {
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() });
  const decimals = format.resolvedOptions().maximumFractionDigits ?? 2;
  return format.format((unitAmount ?? 0) / 10 ** decimals);
}

// The prices the page offers, and so the only ones checkout accepts: active, recurring, on an active product.
const offered = () =>
  and(eq(prices.active, true), eq(prices.type, "recurring"), isNull(prices.deletedAt), eq(products.active, true), isNull(products.deletedAt));

demo.get("/", async (c) => {
  if (!demoEnabled()) return c.notFound();
  const plans = await db()
    .select({ id: prices.id, name: products.name, unitAmount: prices.unitAmount, currency: prices.currency, interval: prices.recurringInterval })
    .from(prices)
    .innerJoin(products, eq(products.id, prices.product))
    .where(offered())
    .orderBy(asc(prices.unitAmount));
  return c.html(
    page(
      "Stripe → Neon sync",
      html`<h1>Stripe → Neon sync</h1>
<p>These plans are read from <code>stripe.prices</code> in Neon, not from Stripe. Subscribe with the test card
4242 4242 4242 4242, any future date and any CVC, then watch the rows arrive.</p>
${plans.length === 0 ? html`<p>No plans yet. Run <code>npm run seed</code>, or <code>npm run backfill</code> if the account already has prices.</p>` : ""}
${plans.map(
  (p) => html`<form class="plan" method="post" action="/demo/checkout">
<span><strong>${p.name}</strong> ${formatAmount(p.unitAmount, p.currency)} / ${p.interval}</span>
<input type="hidden" name="price" value="${p.id}"><button>Subscribe</button>
</form>`,
)}`,
    ),
  );
});

demo.post("/demo/checkout", async (c) => {
  if (!demoEnabled()) return c.notFound();
  const form = await c.req.parseBody();
  const priceId = typeof form.price === "string" ? form.price : "";
  // Only a price the page shows, so the form can't be pointed at any price in the account.
  const [known] = await db()
    .select({ id: prices.id })
    .from(prices)
    .innerJoin(products, eq(products.id, prices.product))
    .where(and(eq(prices.id, priceId), offered()));
  if (!known) return c.text("unknown price", 400);
  const base = config().publicBaseUrl ?? new URL(c.req.url).origin;
  const session = await stripe().checkout.sessions.create({
    mode: "subscription",
    line_items: [{ price: known.id, quantity: 1 }],
    success_url: `${base}/demo/status?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/`,
  });
  if (!session.url) throw new Error(`checkout session ${session.id} has no url`);
  return c.redirect(session.url, 303);
});

demo.get("/demo/status", (c) => {
  if (!demoEnabled()) return c.notFound();
  return c.html(
    page(
      "Rows in Neon",
      html`<h1>Rows in Neon</h1>
<p>Stripe's webhooks are arriving and the worker is reading each object from Stripe. These rows come from the
<code>stripe</code> schema, refreshed every second.</p>
<pre id="rows">waiting…</pre>
<p><a href="/">Back to the plans</a></p>
<script>${raw(POLL)}</script>`,
    ),
  );
});

demo.get("/demo/status.json", async (c) => {
  if (!demoEnabled()) return c.notFound();
  const sessionId = c.req.query("session_id");
  if (!sessionId) return c.json({ error: "session_id is required" }, 400);
  const session = await stripe()
    .checkout.sessions.retrieve(sessionId)
    .catch((err: unknown) => {
      if (isResourceMissing(err)) return null;
      throw err;
    });
  if (!session) return c.json({ error: "no such checkout session" }, 404);
  const customerId = session.customer ? idOf(session.customer) : null;
  const subscriptionId = session.subscription ? idOf(session.subscription) : null;
  const [customer] = customerId
    ? await db()
        .select({ id: customers.id, email: customers.email, syncedAt: customers.syncedAt, lastEventId: customers.lastEventId })
        .from(customers)
        .where(eq(customers.id, customerId))
    : [];
  const [subscription] = subscriptionId
    ? await db()
        .select({ id: subscriptions.id, status: subscriptions.status, syncedAt: subscriptions.syncedAt, lastEventId: subscriptions.lastEventId })
        .from(subscriptions)
        .where(eq(subscriptions.id, subscriptionId))
    : [];
  const items = subscriptionId
    ? await db()
        .select({ id: subscriptionItems.id, price: subscriptionItems.price, currentPeriodEnd: subscriptionItems.currentPeriodEnd, syncedAt: subscriptionItems.syncedAt })
        .from(subscriptionItems)
        .where(and(eq(subscriptionItems.subscription, subscriptionId), isNull(subscriptionItems.deletedAt)))
        .orderBy(asc(subscriptionItems.id))
    : [];
  return c.json({ customer: customer ?? null, subscription: subscription ?? null, items });
});
