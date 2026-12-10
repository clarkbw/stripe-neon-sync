import { defineConfig } from "@neon/config/v1";
import { REQUIRED_ENV } from "./src/lib/config.ts";

// Secrets live on the function, never in CI. Each is declared with onUndefined: "skip":
//   - a deploy without the value (a CI deploy) leaves the stored one as it is;
//   - a deploy with --env <file> sets it.
// DATABASE_URL isn't declared: Neon injects the branch's own.
const stored = (value: string | undefined) => ({ value, required: false, onUndefined: "skip" }) as const;

// Spec §3.2. TRIGGERS=off (a dev deploy) turns both off; every deploy enforces the state.
const triggersOn = process.env.TRIGGERS !== "off";

export default defineConfig({
  functions: {
    app: {
      name: "Stripe → Neon sync",
      source: "./src/index.ts",
      env: {
        ...Object.fromEntries([...REQUIRED_ENV, "STRIPE_WEBHOOK_SECRET", "PUBLIC_BASE_URL", "DEMO"].map((key) => [key, stored(process.env[key])])),
        LOG_LEVEL: process.env.LOG_LEVEL || "info",
      },
      dev: { port: 8787 },
    },
  },
  triggers: {
    sweep: { type: "schedule", function: "app", cron: "*/5 * * * *", functionPath: "/jobs/sweep", enabled: triggersOn },
    reconcile: { type: "schedule", function: "app", cron: "0 3 * * *", functionPath: "/jobs/reconcile", enabled: triggersOn },
  },
});
