import Stripe from "stripe";
import { stripeConfig } from "./host.ts";

// Pinned on purpose: object shapes change between API versions (subscription periods moved to items, for example).
// Upgrade it together with the stripe package, and set the webhook endpoints to the same version.
export const STRIPE_API_VERSION = "2026-11-18.endive";

let cached: { key: string; client: Stripe } | undefined;

// The fetch client works on Neon Functions and is what msw intercepts in tests. Rebuilt only when the key or the
// retry setting changes (tests stub them).
export function stripe(): Stripe {
  const c = stripeConfig();
  const key = `${c.stripeSecretKey}|${c.maxNetworkRetries}`;
  if (cached?.key !== key) {
    cached = {
      key,
      client: new Stripe(c.stripeSecretKey, {
        apiVersion: STRIPE_API_VERSION,
        httpClient: Stripe.createFetchHttpClient(),
        maxNetworkRetries: c.maxNetworkRetries,
        appInfo: { name: "stripe-neon-sync" },
      }),
    };
  }
  return cached.client;
}

// Web Crypto, for verifying webhook signatures without Node's crypto module.
export const cryptoProvider = Stripe.createSubtleCryptoProvider();
