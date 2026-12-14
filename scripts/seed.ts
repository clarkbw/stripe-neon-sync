// npm run seed: two monthly plans in the Stripe test-mode account, found again by lookup key, so a rerun creates
// nothing. Their product.created and price.created webhooks are what bring them into Neon.
import { config, isTestKey } from "../src/lib/config.ts";
import { stripe } from "../src/sync/stripe.ts";

export const PLANS = [
  { name: "Starter", lookupKey: "starter_monthly", unitAmount: 500 },
  { name: "Pro", lookupKey: "pro_monthly", unitAmount: 1500 },
] as const;

const TAG = "stripe-neon-sync";

export async function seed(): Promise<string[]> {
  if (!isTestKey(config().stripeSecretKey)) throw new Error("seed only runs with a test-mode key (sk_test_… or rk_test_…)");
  const s = stripe();
  const existing = await s.prices.list({ lookup_keys: PLANS.map((p) => p.lookupKey), limit: 100 });
  const have = new Set(existing.data.map((p) => p.lookup_key));
  const created: string[] = [];
  for (const plan of PLANS) {
    if (have.has(plan.lookupKey)) continue;
    const product = await s.products.create({ name: plan.name, metadata: { template: TAG } });
    const price = await s.prices.create({
      product: product.id,
      currency: "usd",
      unit_amount: plan.unitAmount,
      recurring: { interval: "month" },
      lookup_key: plan.lookupKey,
      metadata: { template: TAG },
    });
    created.push(price.id);
  }
  return created;
}

if (import.meta.main) {
  const created = await seed();
  console.log(created.length ? `created ${created.join(", ")}` : "the plans already exist");
}
