// Typed environment. Reads process.env on every call, so tests can stub variables per case.
export type Config = {
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  maxNetworkRetries: number;
  publicBaseUrl: string | undefined;
};

export class ConfigError extends Error {
  readonly missing: string[];

  constructor(missing: string[]) {
    super(`Missing or invalid configuration: ${missing.join(", ")}`);
    this.name = "ConfigError";
    this.missing = missing;
  }
}

export const REQUIRED_ENV = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"] as const;

export function config(): Config {
  const env = process.env;
  const missing: string[] = REQUIRED_ENV.filter((name) => !env[name]);
  // The Stripe SDK retries 429s and connection errors itself; 2 is its default. Tests set 0.
  const retries = env.STRIPE_MAX_NETWORK_RETRIES ? Number(env.STRIPE_MAX_NETWORK_RETRIES) : 2;
  if (!Number.isInteger(retries) || retries < 0) missing.push("STRIPE_MAX_NETWORK_RETRIES");
  if (missing.length > 0) throw new ConfigError(missing);
  return {
    stripeSecretKey: env.STRIPE_SECRET_KEY!,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET!,
    maxNetworkRetries: retries,
    publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/+$/, "") || undefined,
  };
}

// Spec §7: the demo page creates real Checkout Sessions, so it needs DEMO=on and a test-mode secret key.
export function demoEnabled(): boolean {
  return process.env.DEMO === "on" && (process.env.STRIPE_SECRET_KEY ?? "").startsWith("sk_test_");
}
