import { describe, expect, it, vi } from "vitest";
import { REQUIRED_ENV } from "../src/lib/config.ts";

// neon.ts reads process.env when it's evaluated, so each case sets the environment and imports it fresh.
async function loadConfig() {
  vi.resetModules();
  return (await import("../neon.ts")).default;
}

const STORED = [...REQUIRED_ENV, "STRIPE_WEBHOOK_SECRET", "PUBLIC_BASE_URL", "DEMO"];

function clearDeployEnv() {
  for (const key of [...STORED, "LOG_LEVEL", "TRIGGERS"]) vi.stubEnv(key, undefined);
}

describe("neon.ts", () => {
  it("a deploy without secrets in its environment leaves the stored ones as they are", async () => {
    clearDeployEnv();
    const env = (await loadConfig()).functions!.app!.env as Record<string, unknown>;
    for (const key of STORED) expect(env[key], key).toEqual({ value: undefined, required: false, onUndefined: "skip" });
    expect(env.LOG_LEVEL).toBe("info");
    expect(Object.keys(env).sort()).toEqual([...STORED, "LOG_LEVEL"].sort());
  });

  it("passes a value through when the deploy has one", async () => {
    clearDeployEnv();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_from_deploy");
    const env = (await loadConfig()).functions!.app!.env as Record<string, { value?: string }>;
    expect(env.STRIPE_SECRET_KEY!.value).toBe("sk_test_from_deploy");
  });

  it("declares the sweep and reconcile triggers, on by default", async () => {
    clearDeployEnv();
    const { triggers } = await loadConfig();
    expect(triggers).toMatchObject({
      sweep: { type: "schedule", function: "app", cron: "*/5 * * * *", functionPath: "/jobs/sweep", enabled: true },
      reconcile: { type: "schedule", function: "app", cron: "0 3 * * *", functionPath: "/jobs/reconcile", enabled: true },
    });
  });

  it("TRIGGERS=off turns both off", async () => {
    clearDeployEnv();
    vi.stubEnv("TRIGGERS", "off");
    const { triggers } = await loadConfig();
    expect(triggers!.sweep!.enabled).toBe(false);
    expect(triggers!.reconcile!.enabled).toBe(false);
  });
});
