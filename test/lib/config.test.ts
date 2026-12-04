import { describe, expect, it, vi } from "vitest";
import { config, ConfigError, demoEnabled } from "../../src/lib/config.ts";

describe("config", () => {
  it("reads the Stripe keys and defaults network retries to 2", () => {
    vi.stubEnv("STRIPE_MAX_NETWORK_RETRIES", "");
    expect(config()).toEqual({
      stripeSecretKey: "sk_test_dummy",
      stripeWebhookSecret: "whsec_test_secret",
      maxNetworkRetries: 2,
      publicBaseUrl: undefined,
    });
  });

  it("names every missing variable", () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    const err = (() => {
      try {
        config();
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).missing).toEqual(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]);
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
    ["on", "sk_live_x", false],
    ["on", "rk_test_x", false],
    ["", "sk_test_x", false],
    ["yes", "sk_test_x", false],
  ])("DEMO=%j with %s → %s", (demo, key, expected) => {
    vi.stubEnv("DEMO", demo);
    vi.stubEnv("STRIPE_SECRET_KEY", key);
    expect(demoEnabled()).toBe(expected);
  });
});
