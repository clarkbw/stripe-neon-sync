// Typed environment. Reads process.env on every call, so tests can stub variables per case.
export type Config = {
  stripeSecretKey: string;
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

// What every caller needs. The webhook secret is only the webhook route's (webhookSecret()), so the scripts and an
// adopting app's own code run without one.
export const REQUIRED_ENV = ["STRIPE_SECRET_KEY"] as const;

export function config(): Config {
  const env = process.env;
  const missing: string[] = REQUIRED_ENV.filter((name) => !env[name]);
  // The Stripe SDK retries 429s and connection errors itself; 2 is its default. Tests set 0.
  const retries = env.STRIPE_MAX_NETWORK_RETRIES ? Number(env.STRIPE_MAX_NETWORK_RETRIES) : 2;
  if (!Number.isInteger(retries) || retries < 0) missing.push("STRIPE_MAX_NETWORK_RETRIES");
  if (missing.length > 0) throw new ConfigError(missing);
  return {
    stripeSecretKey: env.STRIPE_SECRET_KEY!,
    maxNetworkRetries: retries,
    publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/+$/, "") || undefined,
  };
}

// The webhook endpoint's signing secret. Missing → ConfigError → 500, so Stripe keeps retrying until it's set.
export function webhookSecret(): string {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new ConfigError(["STRIPE_WEBHOOK_SECRET"]);
  return secret;
}

// A secret key's mode is in its prefix: full-access sk_, restricted rk_ (what Stripe now mints by default), and
// organization keys with _org_. Test-mode (sandbox) keys say _test_, live ones _live_.
export function isTestKey(key: string): boolean {
  return /^(sk|rk)_(org_)?test_/.test(key);
}

// Spec §7: the demo page creates real Checkout Sessions, so it needs DEMO=on and a test-mode secret key.
export function demoEnabled(): boolean {
  return process.env.DEMO === "on" && isTestKey(process.env.STRIPE_SECRET_KEY ?? "");
}
