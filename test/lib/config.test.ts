import { describe, expect, it, vi } from "vitest";
import { config, ConfigError, demoEnabled, isTestKey, webhookSecret } from "../../src/lib/config.ts";

describe("config", () => {
  it("reads the Stripe keys and defaults network retries to 2", () => {
    vi.stubEnv("STRIPE_MAX_NETWORK_RETRIES", "");
    expect(config()).toEqual({
      stripeSecretKey: "sk_test_dummy",
      maxNetworkRetries: 2,
      publicBaseUrl: undefined,
    });
  });

  it("needs only the secret key, so scripts run without a webhook secret", () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    expect(config().stripeSecretKey).toBe("sk_test_dummy");
  });

  it("webhookSecret() names the webhook secret when it's missing", () => {
    expect(webhookSecret()).toBe("whsec_test_secret");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    expect(() => webhookSecret()).toThrow(/STRIPE_WEBHOOK_SECRET/);
  });

  it("names every missing variable", () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    const err = (() => {
      try {
        config();
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).missing).toEqual(["STRIPE_SECRET_KEY"]);
  });

  it("rejects a STRIPE_MAX_NETWORK_RETRIES that isn't a whole number", () => {
    vi.stubEnv("STRIPE_MAX_NETWORK_RETRIES", "two");
    expect(() => config()).toThrow(/STRIPE_MAX_NETWORK_RETRIES/);
  });

  it("drops a trailing slash from PUBLIC_BASE_URL", () => {
    vi.stubEnv("PUBLIC_BASE_URL", "https://example.test/");
    expect(config().publicBaseUrl).toBe("https://example.test");
  });
});

describe("demoEnabled", () => {
  it.each([
    ["on", "sk_test_x", true],
    ["on", "rk_test_x", true],
    ["on", "sk_live_x", false],
    ["on", "rk_live_x", false],
    ["", "sk_test_x", false],
    ["yes", "sk_test_x", false],
  ])("DEMO=%j with %s → %s", (demo, key, expected) => {
    vi.stubEnv("DEMO", demo);
    vi.stubEnv("STRIPE_SECRET_KEY", key);
    expect(demoEnabled()).toBe(expected);
  });
});

describe("isTestKey", () => {
  // Stripe now mints restricted keys (rk_) by default, and organization keys (sk_org_); the mode is in the prefix.
  it.each(["sk_test_x", "rk_test_x", "sk_org_test_x", "rk_org_test_x"])("%s is a test-mode key", (key) => {
    expect(isTestKey(key)).toBe(true);
  });

  it.each(["sk_live_x", "rk_live_x", "sk_org_live_x", "pk_test_x", "whsec_x", "", "test_sk_x", "sk_testx"])("%j is not", (key) => {
    expect(isTestKey(key)).toBe(false);
  });
});
